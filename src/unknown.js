/**
 * Masking for the parts of a payload that have no known shape.
 *
 * A known part type can be walked in place, because its fields are known and a
 * plain object can be rewritten. An unknown part, a non-string `text` and every
 * tool payload cannot: they may be class-backed, frozen, accessor-only, cyclic
 * or carry their own `toJSON`, and none of those can be masked by mutation. This
 * module answers that case by building a fresh masked copy, and it is the only
 * place that does so.
 *
 * `redactValue` is the dispatcher: walk in place when that is safe, copy
 * otherwise. It lives here rather than in `targets.js` because the fallback it
 * dispatches to is `maskUnknownValue`, and two mutually recursive helpers
 * cannot sit in different modules without an import cycle.
 */

import { redactText } from "./engine.js"
import { maskKeys, redactDeep, isJsonDataValueKey, isSchemaStructureValue } from "./deep.js"
import { MAX_DEPTH, containsNonPlain, describeOpaqueScalar, isCallable, isProxiedSequence } from "./safe.js"

/**
 * Two callback shapes coexist here and are NOT interchangeable:
 *
 *   tracker   = (source, base) => collector   built by `src/index.js`, passed
 *                                             into `redactRequest`
 *   collector = (match) => void               expected by `redactText`,
 *                                             `redactDeep` and `maskKeys`
 *
 * Mixing them fails silently: a collector handed to a walk that expects a
 * tracker is *returned* by `tracker(source, base)` and then discarded, so the
 * value is masked but the match never reaches the log. That was a real defect
 * (see `test/match-collector.test.js`), so the conversions below are the only
 * places an adapter is allowed.
 */

/** Wrap a collector so every match is reported with a field path. */
export function withField(onMatch, field) {
  if (typeof onMatch !== "function") return undefined
  return (match) => onMatch({ ...match, field })
}

/**
 * Turn a collector into a tracker for the fail-closed walk, which asks for the
 * field path per match (`base.at`) instead of per call site.
 *
 * Never wrap a value that already is a tracker: the walk would treat the
 * collector it returns as the collector to call, and drop the match.
 */
export function toTracker(onMatch) {
  if (typeof onMatch !== "function") return undefined
  return (source, base) => (match) => onMatch({ ...match, field: base?.at })
}

/** Redact a possibly-string, possibly-object value (returns the replacement). */
export function redactValue(value, patterns, session, onMatch, pathPrefix, ignore, preserveKeys = false) {
  if (typeof value === "string") {
    if (!value) return value
    return redactText(value, patterns, session, withField(onMatch, pathPrefix)).text
  }
  if (isCallable(value)) {
    // A plain function disappears from JSON, but one carrying its own `toJSON`
    // is serialized through it and would re-expose the original secret. Payload
    // never carries callables, so drop it instead of guessing.
    return null
  }
  if (!value || typeof value !== "object") return value
  if (containsNonPlain(value)) {
    // `redactDeep` walks plain objects and arrays in place: mutating a custom
    // class could break the known parts that rely on it, and it cannot replace
    // an element it does not own. Anything non-plain (at any depth) is still
    // payload of a known part, so it must fail closed — return a masked copy
    // instead of passing the original through.
    return maskUnknownValue(value, { patterns, session, tracker: toTracker(onMatch), ignore, preserveKeys }, pathPrefix, false)
  }
  // `redactDeep` masks values in place and keys by copy-on-write; a hostile
  // container that rejects a key rename is returned as a masked copy.
  return redactDeep(value, { patterns, session, onMatch, ignore }, pathPrefix, preserveKeys)
}

/**
 * Field names that carry protocol identity rather than free-form text. Even
 * though `redactText` only ever replaces secret-shaped substrings (it never
 * rewrites a whole value), masking these could still break protocol semantics,
 * e.g. a `uuid`-shaped `id` or a tool `name`. Applied only to the **root** of a
 * part (the protocol level); a nested payload is data, so a nested `name`/`kind`
 * field is masked like any other string.
 */
export const IDENTIFIER_KEYS = new Set([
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
/**
 * Mask one already-extracted scalar string and report what was replaced.
 *
 * Shared by the plain-string branch and the boxed-`String` branch: the text is
 * the same, only where it came from differs. `tracker` reports per call site, a
 * caller may pass one that returns a no-op collector, so it is invoked only when
 * it exists.
 */
function maskScalarText(value, patterns, session, tracker, path) {
  const matched = []
  const masked = redactText(value, patterns, session, (m) => matched.push(m)).text
  if (masked !== value) {
    const collector = typeof tracker === "function" ? tracker("unknown", { at: path }) : undefined
    if (typeof collector === "function") for (const m of matched) collector(m)
  }
  return masked
}

/**
 * Public entry point for the fail-closed walk.
 *
 * The invariants of one walk — rules, session, tracker, the `ignore` predicate
 * and the key-preservation mode — travel together in `ctx` because they never
 * change between the root and any descendant. What does change per node stays
 * positional: the field path and `root` (whether this container is the part
 * root, where identifier keys are protocol identity).
 *
 * Replacing the old ten-parameter signature is the point: `cache` used to sit
 * eighth, between booleans, so `new Map()` was one misplaced argument away.
 */
export function maskUnknownValue(value, ctx, path, root) {
  return walkUnknown(value, ctx, path, new Map(), 0, root, Boolean(ctx.preserveKeys))
}

function walkUnknown(value, ctx, path, cache, depth, root, preserveKeys) {
  const { patterns, session, tracker, ignore } = ctx
  if (typeof value === "string") return maskScalarText(value, patterns, session, tracker, path)
  if (!value || typeof value !== "object") return value
  // Bound recursion: real requests are shallow; deeper content is dropped rather
  // than passed through unmasked.
  if (depth > MAX_DEPTH) return REDACTED_MARKER

  // A boxed primitive or a byte container has no fields worth walking: its
  // enumerable keys are just indices, so a key-by-key copy would split a secret
  // into characters (or bytes) and put it back together on the wire. Handle the
  // wrapped scalar instead — see `describeOpaqueScalar`.
  const opaque = describeOpaqueScalar(value)
  if (opaque) {
    if (opaque.kind === "text") return maskScalarText(opaque.text, patterns, session, tracker, path)
    if (opaque.kind === "binary") {
      // Bytes cannot be masked in place without destroying them and cannot be
      // proven clean either, so the value is dropped rather than sent.
      return REDACTED_MARKER
    }
    // `drop`: a symbol or bigint wrapper, which has no JSON form worth keeping.
    if (opaque.kind === "drop") return undefined
    // `primitive`: the classifier already unwrapped it through the builtin, so an
    // overridden `valueOf` cannot substitute a string here.
    return opaque.value
  }
  // A Proxy around a boxed String or a Buffer is invisible to `util.types` (no
  // internal slot of its own), so it reaches the key-by-key walk and would be
  // split into character/byte indices. `isProxy` cannot be faked and the traps
  // cannot hide the index keys, so this is the dependable check.
  if (isProxiedSequence(value)) return REDACTED_MARKER

  const cached = cache.get(value)
  if (cached !== undefined) return cached

  if (Array.isArray(value)) {
    const out = new Array(value.length)
    cache.set(value, out)
    for (let i = 0; i < value.length; i++) {
      let item
      try {
        item = value[i]
      } catch {
        out[i] = REDACTED_MARKER
        continue
      }
      // Drop callables the same way the object branch does: a plain function
      // disappears from JSON, but one carrying its own `toJSON` is serialized
      // through that hook and would put the original secret back on the wire.
      if (typeof item === "function") {
        out[i] = null
        continue
      }
      out[i] = walkUnknown(item, ctx, `${path}[${i}]`, cache, depth + 1, false, preserveKeys)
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
    // A key-preserved shape keeps its structural values too, decided by value
    // shape so a tool descriptor named `required` is not taken for a keyword.
    // `depth` counts containers below the catalogue: 0 is `tools` itself (keys
    // are tool names), 1 is a descriptor, 2+ is inside its schema.
    if (preserveKeys && depth >= 2 && isSchemaStructureValue(key, item)) {
      out[key] = item
      continue
    }
    // A field the caller protects (protocol identity reached through a
    // back-reference to the request root) is copied verbatim, name and value.
    if (typeof ignore === "function" && ignore(value, key, item)) {
      out[key] = item
      continue
    }
    const childPreserve = preserveKeys && !(depth >= 2 && isJsonDataValueKey(key, item))
    if (root && IDENTIFIER_KEYS.has(key)) {
      // Only a scalar identifier is protocol identity; a container under an
      // identifier key is payload and must still be masked.
      out[key] =
        typeof item === "string"
          ? item
          : walkUnknown(item, ctx, `${path}.${key}`, cache, depth + 1, false, childPreserve)
      continue
    }
    out[key] = walkUnknown(item, ctx, `${path}.${key}`, cache, depth + 1, false, childPreserve)
  }
  // Keys are payload here as well: an unknown part or a tool payload can carry a
  // secret as a field name. `IDENTIFIER_KEYS` stay verbatim only at the part
  // root, exactly like their scalar values. A `preserveKeys` walk owns a shape
  // whose names are a contract with the model (`tools`), so it keeps them all.
  if (preserveKeys) return out
  return maskKeys(
    out,
    patterns,
    session,
    (field) => tracker("unknown", { at: field }),
    path,
    (key, item) =>
      (typeof ignore === "function" && ignore(value, key, item)) ||
      (root ? IDENTIFIER_KEYS.has(key) && (item === null || typeof item !== "object") : false),
  )
}

/**
 * Fail-closed masking for a `ContentPart` type this plugin does not know.
 * Returns a masked copy (the caller replaces the original part with it).
 */
export function redactUnknownPart(part, patterns, session, tracker, at) {
  return maskUnknownValue(part, { patterns, session, tracker }, at, true)
}
