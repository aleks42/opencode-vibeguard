import { redactText } from "./engine.js"
import { maskKeys, restoreDeep } from "./deep.js"
import { restoreText } from "./restore.js"
import { isProxy } from "./util.js"
import {
  MAX_DEPTH,
  assignField,
  assignIndex,
  hasToJSON,
  isCallable,
  isPlainContainer,
  stripToJSON,
  tryRead,
} from "./safe.js"
import { IDENTIFIER_KEYS, maskUnknownValue, redactUnknownPart, redactValue, toTracker, withField } from "./unknown.js"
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
  return maskUnknownValue(system, patterns, session, tracker, "system", new Map(), 0, false)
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
    return maskUnknownValue(result, patterns, session, toTracker(onMatch), pathPrefix, new Map(), 0, false)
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
  return maskUnknownValue(result, patterns, session, toTracker(onMatch), pathPrefix, new Map(), 0, false)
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
 * Mask every field of a known part other than the ones its branch already
 * handled.
 *
 * A known part type is not a promise that its shape is closed: a tool or a
 * future V2 revision can add a string field to `text`, `tool-call` or
 * `compaction`, and leaving it untouched would export it in cleartext.
 *
 * `IDENTIFIER_KEYS` are protocol identity, but only while the value really is a
 * scalar: a container parked under `id`/`name`/`mime` is payload, not identity,
 * and is masked like any other object. That mirrors the rule `maskUnknownValue`
 * already applies to unknown parts.
 *
 * Masks in place when possible. A frozen part rejects the write, so the masked
 * fields are collected into a copy and returned; the caller writes it back one
 * level up. Never throws, so a frozen part keeps the rest of the request masked.
 */
function redactRemainingFields(part, handled, patterns, session, tracker, at) {
  let out = part
  const write = (key, value) => {
    out = assignField(out, key, value)
  }
  for (const key of Object.keys(part)) {
    if (handled.has(key)) continue
    if (key === "toJSON") continue
    const item = part[key]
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
      const masked = redactText(item, patterns, session, tracker("unknown", { at: `${at}.${key}` })).text
      if (masked !== item) write(key, masked)
    } else if (item && typeof item === "object") {
      const masked = redactValue(item, patterns, session, tracker("unknown", { at: `${at}.${key}` }), `${at}.${key}`)
      if (masked !== item) write(key, masked)
    }
  }
  // Field names are payload as well. Protocol identity stays verbatim only while
  // its value is a scalar, the same rule the values obey above. Handled fields
  // (`text`/`input`/`result`) and `toJSON` keep their name unconditionally: the
  // branch has already masked their value, and renaming the main field would
  // break the part shape.
  return maskKeys(
    out,
    patterns,
    session,
    (field) => tracker("unknown", { at: field }),
    at,
    (key, item) =>
      handled.has(key) ||
      key === "toJSON" ||
      (IDENTIFIER_KEYS.has(key) && (item === null || typeof item !== "object")),
  )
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

/**
 * Functional leaves of a `Media.Asset`.
 *
 * Verified against the opencode binary: `class gR { source; mediaType; kind;
 * info; expiresAt; providerMetadata; headers; middleware }`, and its `toJSON()`
 * serializes exactly `{ source, info, providerMetadata }`. Three consequences
 * drive the policy below:
 *
 * - `mediaType`/`kind` select the encoder and `expiresAt` decides whether the
 *   asset is still valid, so opencode reads them.
 * - `headers`/`middleware` are the HTTP request opencode uses to download a
 *   `url` source. They are **not** in `toJSON()`, so they never reach the
 *   provider — keeping them verbatim leaks nothing, and masking them (or nulling
 *   the `middleware` function) breaks the download.
 * - `providerMetadata` is a provider-issued token echoed back on the next call.
 *   It is the same kind of opaque value as `source.ref.id`, and a provider file
 *   id is routinely a UUID — which the `uuid` rule would mask — so rewriting it
 *   makes the provider reject the attachment.
 *
 * `source` and `info` are closed sub-objects: they are masked through
 * `MEDIA_ASSET_NESTED` rather than kept whole, so a key outside their schema is
 * payload.
 */
const MEDIA_ASSET_FUNCTIONAL = new Set([
  "mediaType",
  "kind",
  "expiresAt",
  "providerMetadata",
  "headers",
  "middleware",
])

/**
 * Leaves of `Media.Source` (union of `bytes`/`base64`/`url`/`ref`).
 *
 * `type` selects the variant, `data` is the encoded file, `url` is the locator,
 * `provider`/`id` is the provider's reference, `mediaType`/`expiresAt` describe
 * the fetch. Masking any of them makes the attachment unresolvable or the fetch
 * fail, and there is no restore stage before the provider. Unlike the asset's
 * own `headers`/`middleware`, a `source` travels through `Media.Asset.toJSON()`
 * verbatim, so **only** the schema keys are kept here: a stray field on `source`
 * would otherwise reach the provider.
 */
const MEDIA_SOURCE_KEYS = new Set(["type", "data", "url", "provider", "id", "mediaType", "expiresAt"])

/**
 * Leaves of `Media.Info`: dimensions, duration and the encoder's own labels.
 * They are numbers and short format names (`png`, `mp4`), so masking them would
 * only corrupt provider metadata; `redactText` would leave a benign label
 * byte-identical anyway.
 */
const MEDIA_INFO_KEYS = new Set([
  "width",
  "height",
  "durationSeconds",
  "sampleRate",
  "channels",
  "encoding",
  "format",
])

/** Closed sub-objects of a `Media.Asset` and the leaves each one keeps. */
const MEDIA_ASSET_NESTED = new Map([
  ["source", MEDIA_SOURCE_KEYS],
  ["info", MEDIA_INFO_KEYS],
])

/**
 * Sentinel: the asset carries a secret in a slot that cannot be rewritten
 * without destroying it, so the caller must fail closed instead of sending it.
 */
const MEDIA_ASSET_UNMASKABLE = Symbol("vibeguard.mediaUnmaskable")

/**
 * Mask the keys of a closed media schema (`Media.Asset`, `Media.Source`,
 * `Media.Info`).
 *
 * `keep` is the schema's own key set — functional values that travel verbatim.
 * `nested` maps a key to the leaf set of a closed sub-object that is masked the
 * same way. Every other key — one added by a future revision, or a stray value
 * attached to the object — is payload and is masked like on any other
 * container: callables become `null`, strings go through `redactText`, objects
 * through `redactValue`. For a plain container the key names are masked too.
 *
 * `blocked` reports a secret that could not be removed. A class instance (the
 * real `Media.Asset`) cannot be replaced by a copy, because `{ ...asset }`
 * carries neither the prototype's private fields nor the `#e`/`#t` caches that
 * `bytes()`/`inline()`/`toJSON()` read, so the copy throws on first use. When
 * such an instance rejects a write that was actually needed, the secret is still
 * there and the caller has to fail closed.
 */
function redactMediaShape(node, keep, nested, patterns, session, tracker, at) {
  if (!node || typeof node !== "object") return { value: node, blocked: false }
  if (isProxy(node)) {
    // A Proxy can hand back a fresh value on every read, so an in-place mask is
    // not durable. It is never a real asset, so masking a copy is fine.
    return { value: redactValue(node, patterns, session, tracker("media", { at }), at), blocked: false }
  }

  const plain = isPlainContainer(node)
  // A plain container is copied when it rejects a write; a class instance is not.
  // Strip a serialization hook up front: an own non-enumerable `toJSON` is
  // invisible to `Object.keys` but `JSON.stringify` still calls it.
  let out = plain ? stripToJSON(node) : node
  let copied = out !== node
  let blocked = false

  let keys
  try {
    keys = Object.keys(out)
  } catch {
    return { value: out, blocked: false }
  }

  const assign = (key, value) => {
    try {
      out[key] = value
      return
    } catch {
      // Unwritable: fall through.
    }
    if (!plain) {
      // A class instance: a copy would lose the private fields that make it
      // work, so a needed write we cannot perform is a leak we cannot close.
      blocked = true
      return
    }
    if (!copied) {
      out = stripToJSON({ ...out })
      copied = true
    }
    try {
      out[key] = value
    } catch {
      blocked = true
    }
  }

  for (const key of keys) {
    if (keep.has(key)) continue
    let item
    try {
      item = out[key]
    } catch {
      continue
    }
    const childKeep = nested ? nested.get(key) : undefined
    let masked = item
    if (childKeep && item && typeof item === "object" && !isCallable(item)) {
      const child = redactMediaShape(item, childKeep, null, patterns, session, tracker, `${at}.${key}`)
      if (child.blocked) blocked = true
      masked = child.value
    } else if (isCallable(item)) {
      masked = null
    } else if (typeof item === "string" && item) {
      masked = redactText(item, patterns, session, tracker("media", { at: `${at}.${key}` })).text
    } else if (item && typeof item === "object") {
      masked = redactValue(item, patterns, session, tracker("media", { at: `${at}.${key}` }), `${at}.${key}`)
    }
    if (masked !== item) assign(key, masked)
  }

  // A plain object is not the real shape (the real one is a class instance), so
  // it is untrusted: its key names are payload too. A rename is assign + delete,
  // so `maskKeys` returns a copy when the container rejects it — that copy must
  // be kept, never discarded.
  if (plain) {
    out = maskKeys(
      out,
      patterns,
      session,
      (field) => tracker("media", { at: field }),
      at,
      (key) => keep.has(key) || (nested ? nested.has(key) : false),
    )
  }
  return { value: out, blocked }
}

/**
 * Assets whose `toJSON()` projection has already been verified.
 *
 * Calling `toJSON()` on a `bytes` source runs a full base64 encode, and the hook
 * fires several times per turn, so the verdict is memoised per asset instance.
 * This is a single observation, not a proof: an asset that emits a secret only on
 * the second call (or grows a non-enumerable `toJSON` after the first) is outside
 * the threat model — the same way a deliberately stateful getter is, and for the
 * same reason. Reading twice would only move the boundary rather than remove it,
 * because `toJSON()` can always be stateful.
 */
const MEDIA_PROJECTION_VERIFIED = new WeakSet()

/**
 * True when a `toJSON()` projection carries something the policy would mask:
 * a key outside the schema, or — under any key — a string the rules would
 * change. Both are wire data, and both are unmaskable here because `toJSON()`
 * builds a fresh object on every call.
 *
 * Only the non-schema parts are scanned. A schema leaf (`providerMetadata`,
 * `source.url`, `info.width`, …) is a documented opaque value, and scanning it
 * would run the rules over base64 file content; a false positive there would
 * drop a legitimate attachment. Key **names** are scanned at every level,
 * because a projection that emits `SECRET_TOP: "clean"` leaks the secret in the
 * name even though every value is benign.
 */
function mediaProjectionLeaks(asset, patterns, session) {
  let projected
  try {
    projected = asset.toJSON()
  } catch {
    return true
  }
  if (!projected || typeof projected !== "object" || Array.isArray(projected)) return true
  // `source`/`info` live in `MEDIA_ASSET_NESTED` (with their own leaf sets), not
  // in the flat functional set, so the top-level allow-list is the union — a
  // nested key must not be treated as a stray one.
  return projectionCarriesSecret(
    projected,
    new Set([...MEDIA_ASSET_FUNCTIONAL, ...MEDIA_ASSET_NESTED.keys()]),
    MEDIA_ASSET_NESTED,
    patterns,
    session,
    0,
  )
}

/** True when `text` is not what the masking rules would emit for it. */
function maskChanges(text, patterns, session) {
  if (typeof text !== "string" || text === "") return false
  return redactText(text, patterns, session).text !== text
}

/**
 * Walk a projection: `allowed` are the schema keys at this level, `nested` maps a
 * key to the leaf set of a closed sub-object. A key outside `allowed` is a leak
 * when its **name** or anything under it would be masked; a value under an
 * allowed leaf is not inspected.
 */
function projectionCarriesSecret(container, allowed, nested, patterns, session, depth) {
  if (depth > MAX_DEPTH) return true
  let keys
  try {
    keys = Object.keys(container)
  } catch {
    return true
  }
  for (const key of keys) {
    const kept = allowed.has(key)
    // A key the schema does not define is payload: `weakMap`-style data, or a
    // name that is itself the secret. Either way it is on the wire.
    if (!kept && maskChanges(key, patterns, session)) return true
    let value
    try {
      value = container[key]
    } catch {
      return true
    }
    const childKeep = kept && nested ? nested.get(key) : undefined
    if (childKeep) {
      // A closed sub-object (`source`, `info`). A well-formed object is walked
      // against its leaf set; anything else — a bare string, a callable — is
      // malformed payload in a schema slot and is scanned like a stray value.
      // `null`/`undefined` is scanned too, but carries nothing to mask.
      if (value && typeof value === "object" && !isCallable(value)) {
        if (projectionCarriesSecret(value, childKeep, null, patterns, session, depth + 1)) return true
        continue
      }
      if (valueCarriesSecret(value, patterns, session, depth + 1)) return true
      continue
    }
    if (kept) continue
    if (valueCarriesSecret(value, patterns, session, depth + 1)) return true
  }
  return false
}

/** True when any string under `value` (or any object key) would be masked. */
function valueCarriesSecret(value, patterns, session, depth) {
  if (depth > MAX_DEPTH) return true
  if (maskChanges(value, patterns, session)) return true
  if (!value || typeof value !== "object" || isCallable(value)) return false
  if (isProxy(value)) return true
  let keys
  try {
    keys = Object.keys(value)
  } catch {
    return true
  }
  for (const key of keys) {
    if (maskChanges(key, patterns, session)) return true
    let item
    try {
      item = value[key]
    } catch {
      return true
    }
    if (valueCarriesSecret(item, patterns, session, depth + 1)) return true
  }
  return false
}

/**
 * Mask a `Media.Asset`, keeping its functional leaves.
 *
 * What reaches the provider is the asset's **serialized** shape: `toJSON()` when
 * it has one (the real `Media.Asset` does), the own enumerable fields otherwise.
 * That distinction decides what a write the object rejects actually means:
 *
 * - No `toJSON` (a plain container, a data-only class): the own fields *are* the
 *   wire shape, so a secret that could not be masked would be sent — fail closed.
 * - With `toJSON` (the real asset): the projection is what is sent. An own field
 *   the projection never reads (a stray extra on a frozen instance) cannot leak,
 *   so the asset is kept and the attachment survives. A secret the projection
 *   *does* emit cannot be masked without destroying the class, so that case fails
 *   closed instead.
 *
 * Returns the asset to install (the original, or a masked copy for a plain
 * container that rejected a write), or `MEDIA_ASSET_UNMASKABLE`.
 */
function redactMediaAsset(asset, patterns, session, tracker, at) {
  if (!asset || typeof asset !== "object") return asset
  const serialized = !isPlainContainer(asset) && hasToJSON(asset)
  const { value, blocked } = redactMediaShape(
    asset,
    MEDIA_ASSET_FUNCTIONAL,
    MEDIA_ASSET_NESTED,
    patterns,
    session,
    tracker,
    at,
  )
  if (blocked && !serialized) return MEDIA_ASSET_UNMASKABLE
  if (serialized) {
    // The copy path (a Proxy, a hostile container) returns a plain object that
    // has no `toJSON` left; its own fields are then the wire shape and are
    // already masked, so there is no projection left to verify.
    if (!hasToJSON(value)) return value
    if (MEDIA_PROJECTION_VERIFIED.has(value)) return value
    if (mediaProjectionLeaks(value, patterns, session)) return MEDIA_ASSET_UNMASKABLE
    MEDIA_PROJECTION_VERIFIED.add(value)
  }
  return value
}

/**
 * Mask a `media` part.
 *
 * Real shape (opencode `AI.Content.Media`): `{ type, media: Media.Asset,
 * filename?, cache?, providerMetadata? }`. The asset is a class instance, not
 * a plain object: `Media.Source` is a union (`bytes` | `base64` | `url` |
 * `ref`), opencode turns it into a provider `file` part, and for a `url` source
 * it either downloads the bytes locally (`materialize()`, on an `inlineMedia`
 * route) or hands the URL to the provider to fetch. The locator is therefore
 * **functional**: replacing it with a placeholder makes the download or the
 * provider fetch fail, and there is no restore stage between this hook and the
 * provider.
 *
 * The policy is "mask the label, keep the schema's functional leaves, mask every
 * other field at every level":
 *
 * - `filename` is a human-readable label and is masked.
 * - The asset is masked through `redactMediaShape`, which keeps only the leaves
 *   in `MEDIA_ASSET_FUNCTIONAL` / `MEDIA_SOURCE_KEYS` / `MEDIA_INFO_KEYS` and
 *   masks everything else, including a key added inside `source` or `info`.
 * - A class instance is judged by what its `toJSON()` **emits** (the wire shape).
 *   A field it never emits cannot leak, so the attachment survives; a secret it
 *   does emit — as a value or as a key name, at any level — cannot be masked in
 *   place, so the asset is dropped (`null`) instead of sent unmasked. A class
 *   with no `toJSON` is judged on its own fields. A real, unmodified asset never
 *   hits that path: it projects exactly the schema.
 * - Every other field of the part is masked like on any other part type.
 *
 * Writes go through `assignField`, so a frozen part yields a shallow copy that
 * still references the original asset instead of throwing and falling back to
 * the unknown-part rebuild (which would destroy the class and break the
 * attachment). A throwing getter on a field is skipped, not allowed to escape.
 */
function redactMediaPart(part, patterns, session, tracker, at) {
  let out = part

  const filename = tryRead(part, "filename")
  if (filename.ok) {
    const value = filename.value
    if (isCallable(value)) {
      out = assignField(out, "filename", null)
    } else if (typeof value === "string") {
      if (value) {
        const masked = redactText(value, patterns, session, tracker("media", { at })).text
        if (masked !== value) out = assignField(out, "filename", masked)
      }
    } else if (value && typeof value === "object") {
      const masked = redactValue(value, patterns, session, tracker("media", { at: `${at}.filename` }), `${at}.filename`)
      if (masked !== value) out = assignField(out, "filename", masked)
    }
  }

  const asset = tryRead(part, "media")
  if (asset.ok) {
    const value = asset.value
    if (isCallable(value)) {
      out = assignField(out, "media", null)
    } else if (typeof value === "string" && value) {
      // A valid asset is never a string, so this is malformed payload.
      out = assignField(out, "media", redactText(value, patterns, session, tracker("media", { at })).text)
    } else if (value && typeof value === "object") {
      // The asset's functional leaves stay verbatim; every other field is masked
      // (see `redactMediaAsset`). A plain-object asset can come back as a copy
      // (a rename or a rejected write), and that copy must be installed —
      // discarding it is exactly the leak the copy was meant to close.
      const masked = redactMediaAsset(value, patterns, session, tracker, `${at}.media`)
      if (masked === MEDIA_ASSET_UNMASKABLE) {
        // A class instance that rejected a needed write cannot be rewritten
        // without losing the private fields it runs on, and sending it as-is
        // would leak. Drop the asset rather than the secret: the attachment
        // fails to load, which the user can see, instead of a client name
        // reaching the provider silently.
        out = assignField(out, "media", null)
      } else if (masked !== value) {
        out = assignField(out, "media", masked)
      }
    }
  }

  return redactRemainingFields(out, HANDLED_BY_MEDIA, patterns, session, tracker, at)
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
    // every unknown field is masked (see `redactMediaPart`).
    case "media":
      return redactMediaPart(part, patterns, session, tracker, at)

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
  let out = message
  const write = (key, value) => {
    out = assignField(out, key, value)
  }
  for (const key of Object.keys(message)) {
    if (key === "content" || key === "toJSON") continue
    const item = message[key]
    if (isCallable(item)) {
      write(key, null)
      continue
    }
    if (IDENTIFIER_KEYS.has(key) && (item === null || typeof item !== "object")) continue
    if (typeof item === "string") {
      if (!item) continue
      const masked = redactText(item, patterns, session, tracker("message", { at: `${at}.${key}` })).text
      if (masked !== item) write(key, masked)
    } else if (item && typeof item === "object") {
      const masked = redactValue(item, patterns, session, tracker("message", { at: `${at}.${key}` }), `${at}.${key}`)
      if (masked !== item) write(key, masked)
    }
  }
  // A message key is payload too (`providerMetadata`, `error`, or any field a
  // newer revision adds). Identity keys are kept while their value is scalar,
  // and `content`/`toJSON` keep their name unconditionally: `content` is the
  // message body the branch above already masked, so renaming it would drop the
  // whole message from the wire shape.
  return maskKeys(
    out,
    patterns,
    session,
    (field) => tracker("message", { at: field }),
    at,
    (key, item) =>
      key === "content" ||
      key === "toJSON" ||
      (IDENTIFIER_KEYS.has(key) && (item === null || typeof item !== "object")),
  )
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
 * Redact every text-bearing field of a V2 session request in place.
 * @param {{ system?: unknown, messages?: unknown }} request
 */
export function redactRequest(request, patterns, session, tracker) {
  if (!request || typeof request !== "object") return
  if (hasToJSON(request)) {
    // The request itself is serialized wholesale: a hook here emits whatever it
    // likes, bypassing both `system` and `messages`. It cannot be replaced (the
    // caller keeps the object), so the hook is removed in place.
    stripToJSON(request)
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
    const masked = maskUnknownValue(messages, patterns, session, tracker, "messages", new Map(), 0, false)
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
