/**
 * Masking for the `media` content part and its `Media.Asset`.
 *
 * The asset is a class instance whose `toJSON()` is the wire shape, so it cannot
 * be rebuilt like an unknown part: only the schema's functional leaves are kept
 * and every other field is masked (see `redactMediaShape`). The project enforces
 * one rule everywhere else — callables become `null`, strings go through
 * `redactText`, objects through `redactValue` — and this module applies it to the
 * asset's non-schema fields.
 *
 * `redactMediaPart` returns the (possibly copied) part and leaves the part's
 * remaining fields to the caller: the shared remaining-fields loop lives in
 * `targets.js`, and importing it here would close a cycle.
 */

import { redactText } from "./engine.js"
import { maskKeys } from "./deep.js"
import { redactValue } from "./unknown.js"
import { isProxy } from "./util.js"
import {
  MAX_DEPTH,
  assignField,
  hasToJSON,
  isCallable,
  isPlainContainer,
  stripToJSON,
  tryRead,
} from "./safe.js"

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
export function redactMediaPart(part, patterns, session, tracker, at) {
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

  return out
}
