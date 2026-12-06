import { redactText } from "./engine.js"
import { maskKeys, restoreDeep } from "./deep.js"
import { restoreText } from "./restore.js"
import { assignField, assignIndex, hasToJSON, isCallable, stripToJSON, tryRead } from "./safe.js"
import { IDENTIFIER_KEYS, maskUnknownValue, redactUnknownPart, redactValue, toTracker, withField } from "./unknown.js"
import { redactMediaPart } from "./media.js"
import { redactRequestFields } from "./request-root.js"

/**
 * OpenCode V2 request shapes (see `@opencode/ai` `schema/messages`):
 *
 *   SessionRequest = { sessionID, model, system: SystemPart[], messages: Message[], options }
 *   SystemPart     = { type: "text", text }
 *   Message        = { id?, role, content: ContentPart[] }
 *   ContentPart    = text | media | tool-call | tool-result | reasoning | compaction | effort
 *
 * Only text-bearing fields are walked. `media` carries a `Media.Asset` (a
 * functional locator the provider resolves, or the bytes themselves) next to a
 * human-readable `filename`: the label is masked and the asset is masked against
 * its own schema, keeping only the functional leaves (see the `media` branch).
 * `effort` holds reasoning-effort enums only.
 * Anything else is treated as text-bearing and masked by default (fail-closed),
 * so a future free-form part type cannot silently leak.
 */

/**
 * V2 `ContentPart` types that are known to hold no free-form text and are
 * deliberately skipped wholesale. Kept as an explicit set so that adding a
 * branch is a conscious act; `test/targets.test.js` pins this contract.
 * `media` is not here: it has a label field of its own and gets a branch.
 */
const SKIP_PART_TYPES = new Set(["effort"])

/**
 * Mask one entry that may be a bare string or a part.
 *
 * Returns the entry to use: the original when it could be masked in place, a
 * fresh masked copy when it could not (a frozen or hostile object).
 */
function redactEntry(entry, patterns, session, tracker, at) {
  if (typeof entry === "string") {
    return entry ? redactText(entry, patterns, session, tracker("unknown", { at })).text : entry
  }
  if (isCallable(entry)) return null
  if (!entry || typeof entry !== "object") return entry
  try {
    return redactPart(entry, patterns, session, tracker, at)
  } catch {
    // A frozen part (Immer freezes the whole state) rejects the in-place writes,
    // so fall back to a masked copy. This is why a deeply frozen part no longer
    // leaks: the copy path never writes into the original.
    return redactUnknownPart(entry, patterns, session, tracker, at)
  }
}

/**
 * `system` as a whole, fail-closed for a shape that is not an array.
 *
 * V2 types `system` as a part array, but a request reaching the hook is not
 * guaranteed to be well typed: an older shape or a future one may carry a bare
 * string or an object. Passing either through untouched would send it verbatim,
 * so a non-array `system` is masked the same way an unknown part is.
 *
 * Returns the value callers should use.
 */
function redactSystemValue(system, patterns, session, tracker) {
  if (system === undefined || system === null) return system
  if (Array.isArray(system)) return redactSystem(system, patterns, session, tracker)
  if (typeof system === "string") {
    return system ? redactText(system, patterns, session, tracker("system", { at: "system" })).text : system
  }
  if (typeof system !== "object") return system
  return maskUnknownValue(system, { patterns, session, tracker }, "system", false)
}

/**
 * `system[i].text`, fail-closed for an unrecognized system part.
 *
 * Returns the array that callers should use. A frozen array is replaced by a
 * mutable copy on the first write that needs one; entries that are frozen parts
 * are replaced by masked copies, so nothing is lost.
 */
function redactSystem(system, patterns, session, tracker) {
  if (!Array.isArray(system)) return system
  let list = system
  for (let i = 0; i < system.length; i++) {
    const at = `system[${i}]`
    let part
    try {
      part = system[i]
    } catch {
      continue
    }
    const masked = redactEntry(part, patterns, session, tracker, at)
    list = assignIndex(list, i, masked)
  }
  return list
}

/** `content` result entry fields that carry structure, not payload. */
const CONTENT_ENTRY_KEYS = new Set(["type", "text", "uri", "name", "mimeType", "mediaType"])

/** Known `tool-result` fields that carry structure: `type` is the discriminator, `value` the payload. */
const RESULT_SHAPE_KEYS = new Set(["type", "value"])

/**
 * `tool-result.result`: the payload lives in `value` for the known `json`/`text`/
 * `error` shapes, and in a list of `{ text, uri, name }` entries for `content`.
 *
 * Anything else is either malformed or a result shape this plugin does not know,
 * and must fail closed: the whole `result` is replaced with a masked copy so a
 * string in `value`, an unexpected extra field, or a shape without `value` at
 * all cannot pass through in cleartext.
 */
function redactToolResult(result, patterns, session, onMatch, pathPrefix) {
  if (typeof result === "string") {
    return result ? redactText(result, patterns, session, withField(onMatch, pathPrefix)).text : result
  }
  if (isCallable(result)) return null
  if (!result || typeof result !== "object") return result
  // `toJSON` bypasses the walk at serialization time.
  if (hasToJSON(result)) {
    return maskUnknownValue(result, { patterns, session, tracker: toTracker(onMatch) }, pathPrefix, false)
  }
  const value = result.value

  if (result.type === "content" && Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const entry = value[i]
      if (isCallable(entry)) {
        value[i] = null
        continue
      }
      if (!entry || typeof entry !== "object") {
        // A bare string entry is malformed but still carries text.
        if (typeof entry === "string" && entry) {
          value[i] = redactText(entry, patterns, session, withField(onMatch, `${pathPrefix}[${i}]`)).text
        }
        continue
      }
      // Mask every string field, not a fixed whitelist: an unexpected key is
      // still data from the tool and may hold the real value. `type` is the
      // entry discriminator, not payload: it decides how the entry is read, so
      // its value stays verbatim (a rule matching the word "text" must not turn
      // a text entry into an unknown one).
      for (const key of Object.keys(entry)) {
        const item = entry[key]
        if (typeof item === "string" && item) {
          if (key === "type") continue
          entry[key] = redactText(item, patterns, session, withField(onMatch, `${pathPrefix}[${i}].${key}`)).text
        } else if (isCallable(item)) {
          entry[key] = null
        } else if (item && typeof item === "object") {
          entry[key] = redactValue(item, patterns, session, onMatch, `${pathPrefix}[${i}].${key}`)
        }
      }
      // The key itself is data from the tool as well (`{ "<secret>": … }`).
      // The `content` entry shape is `{ type, text, uri?, name? }`: those field
      // names are structure, so a rule matching them must not rename them.
      value[i] = maskKeys(
        entry,
        patterns,
        session,
        (field) => withField(onMatch, field),
        `${pathPrefix}[${i}]`,
        (key) => CONTENT_ENTRY_KEYS.has(key),
      )
    }
    // The result wrapper may carry text outside `value` too, exactly like the
    // `json`/`text`/`error` shapes below.
    return redactResultExtras(result, patterns, session, onMatch, pathPrefix)
  }

  if (result.type === "json" || result.type === "text" || result.type === "error") {
    result.value = redactValue(value, patterns, session, onMatch, pathPrefix)
    return redactResultExtras(result, patterns, session, onMatch, pathPrefix)
  }

  // Unknown or malformed shape: mask the whole thing rather than guess.
  return maskUnknownValue(result, { patterns, session, tracker: toTracker(onMatch) }, pathPrefix, false)
}

/**
 * Mask every field of a known `tool-result` shape other than `type`/`value`.
 *
 * A known shape is not a closed shape: a `content` result can carry an extra
 * field, and an unknown key is still data from the tool. `type` is the
 * discriminator and keeps its name; everything else, including the key itself,
 * is masked.
 */
function redactResultExtras(result, patterns, session, onMatch, pathPrefix) {
  for (const key of Object.keys(result)) {
    if (key === "type" || key === "value") continue
    const item = result[key]
    if (typeof item === "string" && item) {
      result[key] = redactText(item, patterns, session, withField(onMatch, `${pathPrefix}.${key}`)).text
    } else if (isCallable(item)) {
      result[key] = null
    } else if (item && typeof item === "object") {
      result[key] = redactValue(item, patterns, session, onMatch, `${pathPrefix}.${key}`)
    }
  }
  return maskKeys(result, patterns, session, (field) => withField(onMatch, field), pathPrefix, (key) => RESULT_SHAPE_KEYS.has(key))
}

/**
 * Mask every field of a container other than the ones already handled, values
 * and key names alike.
 *
 * A part and a message are the same kind of value here: a known type is not a
 * promise that its shape is closed, so a tool or a future V2 revision can add a
 * string field to `text`, `tool-call`, `compaction` or a message body, and
 * leaving it untouched would export it in cleartext. Both callers differ only in
 * which fields their branch already masked (`handled`) and in the log `source`
 * the mask is reported under, so the walk lives here once.
 *
 * `IDENTIFIER_KEYS` are protocol identity, but only while the value really is a
 * scalar: a container parked under `id`/`name`/`mime` is payload, not identity,
 * and is masked like any other object. That mirrors the rule `maskUnknownValue`
 * already applies to unknown parts.
 *
 * Masks in place when possible. A frozen container rejects the write, so the
 * masked fields are collected into a copy and returned; the caller writes it back
 * one level up. Never throws, so a frozen part keeps the rest of the request
 * masked.
 *
 * Field names are payload as well. Handled fields and `toJSON` keep their name
 * unconditionally: the branch has already masked their value, and renaming the
 * main field would break the part or message shape.
 */
function maskRemainingFields(container, handled, source, patterns, session, tracker, at) {
  let out = container
  const write = (key, value) => {
    out = assignField(out, key, value)
  }
  for (const key of Object.keys(container)) {
    if (handled.has(key)) continue
    // A getter can throw on read. Guarding here matters most for a *message*: a
    // part is wrapped by `redactEntry`'s try/catch, a message is not, so an
    // unguarded read aborted the whole hook and left every later field plaintext.
    const read = tryRead(container, key)
    if (!read.ok) continue
    const item = read.value
    // `toJSON` is a serialization hook only while it is a function; `stripToJSON`
    // has already run, so a leftover callable is not data and keeps its name. A
    // **non-function** `toJSON` is ordinary data (`JSON.stringify` emits it as a
    // field), so it must be masked like any other value — skipping it shipped the
    // secret verbatim.
    if (key === "toJSON" && isCallable(item)) continue
    if (isCallable(item)) {
      // A callable is not data: a plain function vanishes from JSON, but one with
      // its own `toJSON` is serialized through it. Drop it rather than let it fall
      // through a walk that only visits data properties.
      write(key, null)
      continue
    }
    if (IDENTIFIER_KEYS.has(key) && (item === null || typeof item !== "object")) continue
    if (typeof item === "string") {
      if (!item) continue
      const masked = redactText(item, patterns, session, tracker(source, { at: `${at}.${key}` })).text
      if (masked !== item) write(key, masked)
    } else if (item && typeof item === "object") {
      const masked = redactValue(item, patterns, session, tracker(source, { at: `${at}.${key}` }), `${at}.${key}`)
      if (masked !== item) write(key, masked)
    }
  }
  return maskKeys(
    out,
    patterns,
    session,
    (field) => tracker(source, { at: field }),
    at,
    (key, item) =>
      handled.has(key) ||
      (key === "toJSON" && isCallable(item)) ||
      (IDENTIFIER_KEYS.has(key) && (item === null || typeof item !== "object")),
  )
}

/**
 * Mask the fields of a known part other than the ones its branch already handled
 * (`text`, `input`, `result`, `media`/`filename`, per `handled`).
 */
function redactRemainingFields(part, handled, patterns, session, tracker, at) {
  return maskRemainingFields(part, handled, "unknown", patterns, session, tracker, at)
}

/**
 * Mask a "main text" field that may be a string, or (in a malformed or future
 * payload) a container. A non-string value is still content, so it must be
 * walked instead of skipped.
 */
function redactTextField(part, key, type, patterns, session, tracker, at) {
  const value = part[key]
  if (typeof value === "string") {
    if (!value) return
    const masked = redactText(value, patterns, session, tracker(type, { at })).text
    // Assign only on a real change: a no-op write would throw on a frozen part
    // and force a needless copy.
    if (masked !== value) part[key] = masked
    return
  }
  if (isCallable(value)) {
    part[key] = null
    return
  }
  if (value && typeof value === "object") {
    const masked = redactValue(value, patterns, session, tracker(type, { at: `${at}.${key}` }), `${at}.${key}`)
    if (masked !== value) part[key] = masked
  }
}

/** Redact one `ContentPart` in place. Returns the (possibly replaced) part. */
function redactPart(part, patterns, session, tracker, at) {
  if (!part || typeof part !== "object") return part

  // A custom `toJSON` would re-emit whatever it likes (including the original
  // secret) when the request is serialized, so such a part is rebuilt as a
  // masked copy, which never carries callables.
  if (hasToJSON(part)) return redactUnknownPart(part, patterns, session, tracker, at)

  switch (part.type) {
    case "text":
    case "reasoning":
      redactTextField(part, "text", part.type, patterns, session, tracker, at)
      return redactRemainingFields(part, HANDLED_BY_TEXT_BRANCH, patterns, session, tracker, at)

    // Provider context checkpoint: replayed into later requests, so it can carry
    // values that were plaintext when the summary was produced.
    case "compaction":
      redactTextField(part, "text", "compaction", patterns, session, tracker, at)
      return redactRemainingFields(part, HANDLED_BY_TEXT_BRANCH, patterns, session, tracker, at)

    // Tool call args as the model asked them. The real values were restored
    // locally before execution, so they must be masked again on every request.
    case "tool-call": {
      const base = { at, tool: part.name }
      part.input = redactValue(part.input, patterns, session, tracker("tool-call", base), `${at}.input`)
      return redactRemainingFields(part, HANDLED_BY_TOOL_CALL, patterns, session, tracker, at)
    }

    case "tool-result": {
      const base = { at, tool: part.name }
      part.result = redactToolResult(part.result, patterns, session, tracker("tool-result", base), `${at}.result.value`)
      return redactRemainingFields(part, HANDLED_BY_TOOL_RESULT, patterns, session, tracker, at)
    }

    // `media`: the label is masked and the asset keeps its functional core while
    // every unknown field is masked (see `redactMediaPart`). The media policy owns
    // `media`/`filename`; everything else on the part is masked here, like on any
    // other part type.
    case "media":
      return redactRemainingFields(
        redactMediaPart(part, patterns, session, tracker, at),
        HANDLED_BY_MEDIA,
        patterns,
        session,
        tracker,
        at,
      )

    // `effort` (enum) holds no free-form text and is skipped deliberately. Any
    // other type is unknown to this plugin, so we fail closed and replace the
    // part with a masked copy.
    default: {
      if (typeof part.type === "string" && SKIP_PART_TYPES.has(part.type)) return part
      return redactUnknownPart(part, patterns, session, tracker, at)
    }
  }
}

/**
 * Mask a message's `content` field, whatever its shape.
 *
 * In the AI SDK v5 model-message union `content` is a **string** for a plain
 * system/user/assistant message and an array of parts for the rich form (a
 * system prompt itself arrives as `{ role: "system", content: "<text>" }`). Only
 * handling the array form would send every plain message verbatim, so each shape
 * is masked. Returns the content callers should use.
 */
function redactMessageContent(content, patterns, session, tracker, at) {
  if (typeof content === "string") {
    if (!content) return content
    return redactText(content, patterns, session, tracker("message", { at: `${at}.content` })).text
  }
  if (isCallable(content)) return null
  if (!content || typeof content !== "object") return content
  if (Array.isArray(content)) {
    let list = stripToJSON(content)
    for (let j = 0; j < list.length; j++) {
      let entry
      try {
        entry = list[j]
      } catch {
        continue
      }
      list = assignIndex(list, j, redactEntry(entry, patterns, session, tracker, `${at}.content[${j}]`))
    }
    return list
  }
  // An object form that is not a part array: still payload. A part-shaped object
  // (`type` is a string) is dispatched exactly like an array entry, so a `media`
  // part keeps its `Media.Asset` instead of being rebuilt into a plain copy that
  // no longer works. Any other object is walked as ordinary payload.
  const type = tryRead(content, "type")
  if (type.ok && typeof type.value === "string") {
    return redactEntry(content, patterns, session, tracker, `${at}.content`)
  }
  return redactValue(content, patterns, session, tracker("message", { at: `${at}.content` }), `${at}.content`)
}

/**
 * Mask the remaining fields of a message (everything but `content`).
 *
 * A message is the same kind of value as a part: `providerMetadata`, `error` and
 * any field added by a newer V2 revision can carry text. Scalar protocol
 * identity (`role`, `id`, ...) is kept, exactly as at the part root.
 *
 * Returns the message callers should keep using. A frozen message (Immer freezes
 * the whole state) rejects every write, so the masked fields are collected into a
 * copy instead of throwing out of the hook.
 */
function redactMessageFields(message, patterns, session, tracker, at) {
  // `content` is the body the caller already masked, so it keeps both its value
  // and its name; renaming it would drop the whole message from the wire shape.
  return maskRemainingFields(message, MESSAGE_HANDLED_FIELDS, "message", patterns, session, tracker, at)
}

/** Fields a `text`/`reasoning`/`compaction` branch has already masked itself. */
const HANDLED_BY_TEXT_BRANCH = new Set(["text"])
/** Fields a `tool-call` branch has already masked itself. */
const HANDLED_BY_TOOL_CALL = new Set(["input"])
/** Fields a `tool-result` branch has already masked itself. */
const HANDLED_BY_TOOL_RESULT = new Set(["result"])
/**
 * Fields a `media` branch has handled itself: `media` is the asset (walked by
 * `redactMediaAsset`, which keeps the schema's functional leaves and masks the
 * rest) and `filename` is the label the branch already masked. `type` needs no
 * entry: `IDENTIFIER_KEYS` already keeps every scalar discriminator verbatim.
 */
const HANDLED_BY_MEDIA = new Set(["media", "filename"])
/**
 * Fields a message branch has already masked itself. `content` is the body
 * `redactMessageContent` returned; the `handled` walk skips it by value and the
 * key mask keeps its name, so a renamed `content` cannot drop the message.
 */
const MESSAGE_HANDLED_FIELDS = new Set(["content"])

/**
 * Redact every text-bearing field of a V2 session request in place.
 * @param {{ system?: unknown, messages?: unknown }} request
 */
export function redactRequest(request, patterns, session, tracker) {
  if (!request || typeof request !== "object") return
  if (hasToJSON(request)) {
    // The request itself is serialized wholesale: a hook here emits whatever it
    // likes, bypassing both `system` and `messages`. It cannot be replaced (the
    // caller keeps the object), so the hook is removed in place.
    const stripped = stripToJSON(request)
    if (stripped !== request) {
      // `stripToJSON` had to return a copy, which means the hook could not be
      // removed from the live root: a frozen or non-configurable object with an
      // own `toJSON`, or a root inheriting one from its prototype. The caller
      // keeps the original, so the copy is lost and the next serialization still
      // runs the hook — which replaces the entire request with whatever it
      // returns. Unlike a single unmaskable field (`request-root.js` degrades
      // silently there), this is the whole payload, so fail closed: a failed
      // request is recoverable, a request the hook rewrote is not.
      throw new Error("vibeguard: could not strip the request-level toJSON hook")
    }
  }

  // The transcript goes first. A payload field can hold a reference to the
  // request root (`options.parent = request`), and the copy the payload walk
  // makes of that root keeps `system`/`messages` by reference — so masking the
  // payload first would leave the installed copy pointing at plaintext that the
  // transcript branches replace afterwards. Provider settings are masked in a
  // `finally`, so the early returns below (a malformed `messages`) cannot skip
  // them either.
  try {
    redactTranscript(request, patterns, session, tracker)
  } finally {
    redactRequestFields(request, patterns, session, tracker)
  }
}

/** Mask `system` and `messages` in place; called by `redactRequest`. */
function redactTranscript(request, patterns, session, tracker) {
  // Reading a property can throw (a getter on a hostile/accessor-backed payload).
  // Guard each read so one bad field cannot abort the masking of the rest.
  let system
  try {
    system = request.system
  } catch {
    system = undefined
  }
  const nextSystem = redactSystemValue(stripToJSON(system), patterns, session, tracker)
  if (nextSystem !== system) {
    try {
      request.system = nextSystem
    } catch {
      // Frozen request: the masked copy is lost, but nothing here can throw.
    }
  }

  let rawMessages
  try {
    rawMessages = request.messages
  } catch {
    rawMessages = undefined
  }
  let messages = stripToJSON(rawMessages)
  if (typeof messages === "string") {
    // Not a valid V2 shape, but still text on the wire.
    if (messages) {
      const masked = redactText(messages, patterns, session, tracker("message", { at: "messages" })).text
      try {
        request.messages = masked
      } catch {
        // Frozen request: nothing writable.
      }
    }
    return
  }
  if (messages && typeof messages === "object" && !Array.isArray(messages)) {
    const masked = maskUnknownValue(messages, { patterns, session, tracker }, "messages", false)
    try {
      request.messages = masked
    } catch {
      // Frozen request: nothing writable.
    }
    return
  }
  if (!Array.isArray(messages)) return

  for (let i = 0; i < messages.length; i++) {
    let message
    try {
      message = messages[i]
    } catch {
      continue
    }
    if (typeof message === "string") {
      // A bare string entry is malformed but still carries text.
      messages = assignIndex(messages, i, redactEntry(message, patterns, session, tracker, `messages[${i}]`))
      continue
    }
    if (!message || typeof message !== "object") continue
    const at = `messages[${i}]`

    // A message is structural: a `toJSON` hook would replace it wholesale when
    // the request is serialized.
    message = stripToJSON(message)

    let content
    try {
      content = message.content
    } catch {
      content = undefined
    }
    const maskedContent = redactMessageContent(content, patterns, session, tracker, at)
    if (maskedContent !== content) message = assignField(message, "content", maskedContent)
    message = redactMessageFields(message, patterns, session, tracker, at)

    messages = assignIndex(messages, i, message)
  }

  // Write the (possibly copied) array back so the caller keeps using it. This is
  // the only place a frozen chain of containers can be repaired: everything above
  // escalates its copy one level at a time.
  if (messages !== request.messages) {
    try {
      request.messages = messages
    } catch {
      // `request` itself is frozen. Nothing more can be done, and the caller
      // keeps its own reference; the entries were already masked where possible.
    }
  }
}

/**
 * Restore placeholders in tool arguments before local execution.
 * Mirrors the V1 behaviour: only strings and containers thereof are walked.
 * @returns the input to use downstream: a new string for string inputs, the same
 * object when nothing changed, or a restored copy when the input is frozen.
 */
export function restoreToolInput(input, session, onRestore) {
  if (typeof input === "string") return input ? restoreText(input, session, onRestore) : input
  if (input && typeof input === "object") return restoreDeep(input, session, onRestore)
  return input
}
