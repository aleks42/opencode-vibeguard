import { redactText } from "./engine.js"
import { redactDeep, restoreDeep } from "./deep.js"
import { restoreText } from "./restore.js"

/**
 * OpenCode V2 request shapes (see `@opencode/ai` `schema/messages`):
 *
 *   SessionRequest = { sessionID, model, system: SystemPart[], messages: Message[], options }
 *   SystemPart     = { type: "text", text }
 *   Message        = { id?, role, content: ContentPart[] }
 *   ContentPart    = text | media | tool-call | tool-result | reasoning | compaction | effort
 *
 * Only text-bearing fields are walked. `media` carries binary/URL assets and is
 * deliberately skipped; `effort` holds reasoning-effort enums only. Anything
 * else is treated as text-bearing and masked by default (fail-closed), so a
 * future free-form part type cannot silently leak.
 */

/**
 * V2 `ContentPart` types that are known to hold no free-form text and are
 * deliberately skipped. Kept as an explicit set so that adding a branch is a
 * conscious act; `test/targets.test.js` pins this contract.
 */
const SKIP_PART_TYPES = new Set(["media", "effort"])

/**
 * Recursion bound for the fail-closed walk. Real requests are shallow; this only
 * guards against a hostile deeply-nested object exhausting the stack.
 */
const MAX_DEPTH = 64

/** Wrap a match collector so every match is reported with a field path. */
function collect(onMatch, field) {
  if (typeof onMatch !== "function") return undefined
  return (match) => onMatch({ ...match, field })
}

/** Redact a possibly-string, possibly-object value in place (returns the replacement for strings). */
function redactValue(value, patterns, session, onMatch, pathPrefix) {
  if (typeof value === "string") {
    if (!value) return value
    return redactText(value, patterns, session, collect(onMatch, pathPrefix)).text
  }
  if (value && typeof value === "object") redactDeep(value, patterns, session, onMatch, pathPrefix)
  return value
}

/** `system[i].text`, fail-closed for an unrecognized system part type. */
function redactSystem(system, patterns, session, track) {
  if (!Array.isArray(system)) return
  for (let i = 0; i < system.length; i++) {
    let part
    try {
      part = system[i]
    } catch {
      continue
    }
    if (!part || typeof part !== "object") continue
    const at = `system[${i}]`
    try {
      if (part.type === "text") {
        if (typeof part.text === "string" && part.text) {
          part.text = redactText(part.text, patterns, session, track("system", { at })).text
        }
        continue
      }
      // Unknown system part type: fail closed (replace with a masked copy).
      system[i] = redactUnknownPart(part, patterns, session, track, at)
    } catch {
      // A frozen/accessor-only known part, or a malformed one: fall back to the
      // fail-closed copy so the secret is still masked, and never abort the
      // remaining system parts.
      try {
        system[i] = redactUnknownPart(part, patterns, session, track, at)
      } catch {
        // nothing more we can safely do here
      }
    }
  }
}

/** `tool-result.result.value` for `json`/`text`/`error`, and each `text`/`uri`/`name` for `content`. */
function redactToolResult(result, patterns, session, onMatch, pathPrefix) {
  if (!result || typeof result !== "object") return
  const value = result.value
  if (result.type === "content") {
    if (!Array.isArray(value)) return
    for (let i = 0; i < value.length; i++) {
      const entry = value[i]
      if (!entry || typeof entry !== "object") continue
      for (const key of ["text", "uri", "name"]) {
        if (typeof entry[key] !== "string" || !entry[key]) continue
        entry[key] = redactText(entry[key], patterns, session, collect(onMatch, `${pathPrefix}[${i}].${key}`)).text
      }
    }
    return
  }
  result.value = redactValue(value, patterns, session, onMatch, pathPrefix)
}

/**
 * Field names that carry protocol identity rather than free-form text. Even
 * though `redactText` only ever replaces secret-shaped substrings (it never
 * rewrites a whole value), masking these could still break protocol semantics,
 * e.g. a `uuid`-shaped `id` or a tool `name`. Applied only to the **root** of a
 * part (the protocol level); a nested payload is data, so a nested `name`/`kind`
 * field is masked like any other string.
 */
const IDENTIFIER_KEYS = new Set([
  "id",
  "name",
  "type",
  "role",
  "provider",
  "namespace",
  "mime",
  "mediaType",
  "providerID",
  "modelID",
  "variant",
  "kind",
  "status",
])

/** Value substituted for content below `MAX_DEPTH`, or for an uninspectable object. */
const REDACTED_MARKER = "[redacted]"

/**
 * Build a fail-closed, masked copy of an unknown value.
 *
 * Unlike `redactDeep` (which deliberately walks only plain objects so it never
 * mutates the custom classes used by known parts), this returns a fresh value
 * and also descends into non-plain objects and arrays, because an unknown part
 * may be class-backed and must not silently leak. Returning a copy (rather than
 * mutating in place) closes three leaks at once: accessor-only and frozen
 * properties cannot be rewritten in place, and a custom `toJSON` would otherwise
 * re-introduce the original secret during serialization. `redactText` only
 * rewrites secret-shaped substrings, so non-matching values stay identical.
 *
 * `cache` maps each source object to the copy already produced for it, so
 * repeated (non-cyclic) references share one masked copy and cycles terminate
 * without ever returning the original. `MAX_DEPTH` and uninspectable objects
 * (e.g. a Proxy whose `ownKeys` throws) yield `REDACTED_MARKER` — never the
 * original — so the fail-closed guarantee holds for hostile inputs too.
 */
function maskUnknownValue(value, patterns, session, track, path, cache, depth, root) {
  if (typeof value === "string") {
    const matched = []
    const masked = redactText(value, patterns, session, (m) => matched.push(m)).text
    if (masked !== value) {
      const collector = track("unknown", { at: path })
      for (const m of matched) collector(m)
    }
    return masked
  }
  if (!value || typeof value !== "object") return value
  // Bound recursion: real requests are shallow; deeper content is dropped rather
  // than passed through unmasked.
  if (depth > MAX_DEPTH) return REDACTED_MARKER
  const cached = cache.get(value)
  if (cached !== undefined) return cached

  if (Array.isArray(value)) {
    const out = new Array(value.length)
    cache.set(value, out)
    for (let i = 0; i < value.length; i++) {
      out[i] = maskUnknownValue(value[i], patterns, session, track, `${path}[${i}]`, cache, depth + 1, false)
    }
    return out
  }

  const out = {}
  cache.set(value, out)
  let keys
  try {
    keys = Object.keys(value)
  } catch {
    // Uninspectable (e.g. Proxy throwing in ownKeys): drop it, never leak it.
    return REDACTED_MARKER
  }
  for (const key of keys) {
    // Never carry a callable: a copied own `toJSON` would re-serialize the
    // original secret, which is exactly what returning a copy is meant to stop.
    let item
    try {
      item = value[key]
    } catch {
      if (root && IDENTIFIER_KEYS.has(key)) out[key] = REDACTED_MARKER
      continue
    }
    if (key === "toJSON" || typeof item === "function") continue
    if (root && IDENTIFIER_KEYS.has(key)) {
      // Only a scalar identifier is protocol identity; a container under an
      // identifier key is payload and must still be masked.
      out[key] = typeof item === "string" ? item : maskUnknownValue(item, patterns, session, track, `${path}.${key}`, cache, depth + 1, false)
      continue
    }
    out[key] = maskUnknownValue(item, patterns, session, track, `${path}.${key}`, cache, depth + 1, false)
  }
  return out
}

/**
 * Fail-closed masking for a `ContentPart` type this plugin does not know.
 * Returns a masked copy (the caller replaces the original part with it).
 */
function redactUnknownPart(part, patterns, session, track, at) {
  return maskUnknownValue(part, patterns, session, track, at, new Map(), 0, true)
}

/** Redact one `ContentPart` in place. Returns the (possibly replaced) part. */
function redactPart(part, patterns, session, track, at) {
  if (!part || typeof part !== "object") return part

  switch (part.type) {
    case "text":
    case "reasoning":
      if (typeof part.text === "string" && part.text) {
        part.text = redactText(part.text, patterns, session, track(part.type, { at })).text
      }
      return part

    // Provider context checkpoint: replayed into later requests, so it can carry
    // values that were plaintext when the summary was produced.
    case "compaction":
      if (typeof part.text === "string" && part.text) {
        part.text = redactText(part.text, patterns, session, track("compaction", { at })).text
      }
      return part

    // Tool call args as the model asked them. The real values were restored
    // locally before execution, so they must be masked again on every request.
    case "tool-call": {
      const base = { at, tool: part.name }
      part.input = redactValue(part.input, patterns, session, track("tool-call", base), `${at}.input`)
      return part
    }

    case "tool-result": {
      const base = { at, tool: part.name }
      redactToolResult(part.result, patterns, session, track("tool-result", base), `${at}.result.value`)
      return part
    }

    // `media` (binary/URL asset) and `effort` (enum) hold no free-form text and
    // are skipped deliberately. Any other type is unknown to this plugin, so we
    // fail closed and replace the part with a masked copy.
    default: {
      if (typeof part.type === "string" && SKIP_PART_TYPES.has(part.type)) return part
      return redactUnknownPart(part, patterns, session, track, at)
    }
  }
}

/**
 * Redact every text-bearing field of a V2 session request in place.
 * @param {{ system?: unknown, messages?: unknown }} request
 */
export function redactRequest(request, patterns, session, track) {
  if (!request || typeof request !== "object") return
  redactSystem(request.system, patterns, session, track)

  const messages = request.messages
  if (!Array.isArray(messages)) return

  for (let i = 0; i < messages.length; i++) {
    let content
    try {
      content = messages[i]?.content
    } catch {
      continue
    }
    if (!Array.isArray(content)) continue
    const at = `messages[${i}]`
    for (let j = 0; j < content.length; j++) {
      const entry = content[j]
      const path = `${at}.content[${j}]`
      try {
        // A bare string entry is not a valid V2 ContentPart, but mask it rather
        // than pass text through unmasked.
        if (typeof entry === "string") {
          content[j] = redactText(entry, patterns, session, track("unknown", { at: path })).text
          continue
        }
        const replaced = redactPart(entry, patterns, session, track, path)
        if (replaced !== entry) content[j] = replaced
      } catch {
        // A frozen or malformed known part: fall back to the fail-closed copy so
        // the secret is still masked. If even that throws, leave the part as-is
        // rather than abort masking of the rest of the request.
        try {
          content[j] = redactUnknownPart(entry, patterns, session, track, path)
        } catch {
          // nothing more we can safely do here
        }
      }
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
