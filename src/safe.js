/**
 * Guards for containers that a hostile payload can shape: proxies, accessors,
 * frozen objects, class instances, stray `toJSON` hooks and index traps.
 *
 * Nothing here knows about OpenCode request shapes. The walk in `targets.js`
 * decides *what* to mask; these helpers decide *whether a container can be
 * walked in place at all*. They are separated so that question has exactly one
 * answer instead of five slightly different ones.
 */

import { types } from "node:util"

import { copyArray, isProxy } from "./util.js"

/**
 * Recursion bound for the fail-closed walk. Real requests are shallow; this only
 * guards against a hostile deeply-nested object exhausting the stack.
 */
export const MAX_DEPTH = 64

/**
 * Describe an object whose *identity is one scalar*, not a bag of fields.
 *
 * A boxed primitive (`new String("…")`) and a byte container (`Buffer`,
 * `Uint8Array`, `DataView`, `ArrayBuffer`) are objects, but their enumerable
 * properties are just character or byte **indices**. Walking them key by key is
 * therefore both lossy and unsafe: `Object.keys(new String("secret"))` is
 * `["0","1",…]`, so a key-by-key copy turns a secret into a row of individual
 * characters that no text rule can ever match again, and the concatenation of
 * those characters is the original secret. The same holds for a `Buffer`, whose
 * bytes decode straight back to it.
 *
 * This is the one case where the right answer is to look at the scalar the
 * object wraps instead of its properties, so the caller needs to know *which*
 * kind it got:
 *
 *   { kind: "text", text }  a boxed `String`; `text` still has to be masked
 *   { kind: "binary" }      bytes; there is no text form to mask, only a drop
 *   { kind: "primitive", value }  a boxed number/boolean, already unwrapped
 *   { kind: "drop" }        a symbol or bigint wrapper; no JSON form at all
 *   null                    anything else, including an array
 *
 * `primitive` carries the value because unwrapping it is part of the same
 * problem: an overridden `valueOf()` can return a string (or an object holding
 * one), so the unwrap goes through the builtin and is type-checked here rather
 * than left to the caller.
 *
 * Detected through internal slots (`util.types`), never through a prototype or
 * a `Symbol.toStringTag`, both of which a plain object can fake. A `Proxy` cannot
 * be inspected at all — `types` answers `false` for one — so it is left to the
 * generic copy path; see the limitation noted in `AGENTS.md`.
 */
export function describeOpaqueScalar(value) {
  if (!value || typeof value !== "object") return null
  // `Array.isArray` throws on a revoked Proxy. That value cannot be inspected at
  // all, so it fails closed like any other opaque object rather than aborting the
  // whole request.
  let isArray
  try {
    isArray = Array.isArray(value)
  } catch {
    return { kind: "binary" }
  }
  if (isArray) return null
  // Byte containers first: a `Buffer` is also a `Uint8Array`, and neither
  // `isBoxedPrimitive` nor a text pass applies to them.
  if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return { kind: "binary" }
  if (types.isStringObject(value)) {
    // `isStringObject` proves the internal slot exists, so the builtin cannot
    // throw here; calling it through `String.prototype` also ignores an
    // overridden `valueOf` on a subclass and any `Symbol.toPrimitive` trap.
    return { kind: "text", text: String.prototype.valueOf.call(value) }
  }
  if (types.isNumberObject(value)) return { kind: "primitive", value: Number.prototype.valueOf.call(value) }
  if (types.isBooleanObject(value)) return { kind: "primitive", value: Boolean.prototype.valueOf.call(value) }
  // A symbol wrapper serializes to nothing and a bigint wrapper makes
  // `JSON.stringify` throw. Neither has a JSON form to preserve, so both are
  // dropped rather than unwrapped: returning the bigint itself would move the
  // failure from "the value disappears" to "the whole request cannot serialize",
  // which is the outage this walk exists to avoid.
  if (types.isSymbolObject(value) || types.isBigIntObject(value)) return { kind: "drop" }
  return null
}

/**
 * True when a **Proxy** carries index keys, which means its target is probably a
 * boxed `String` or a byte container and walking it key by key would split a
 * secret into single characters or bytes.
 *
 * Every other property of a Proxy can be faked, so this deliberately trusts only
 * the one fact that cannot: `util.types.isProxy` is decided by the engine and is
 * true no matter what the traps answer. The prototype can be lied about, `length`
 * can be lied about, and `ownKeys` can invent an extra field to break a
 * "keys are all indices" check — so the test is not "is this a sequence", it is
 * "is this a Proxy that has any index key at all". A Proxy over an ordinary
 * config object has no index keys and is walked normally; a Proxy over a secret
 * has index keys and fails closed.
 *
 * A plain (non-Proxy) object with numeric keys is *not* affected: its values are
 * real strings that `redactText` masks individually, which is why the sequence
 * checks above can stay identity-based.
 */
export function isProxiedSequence(value) {
  if (!value || typeof value !== "object") return false
  if (!isProxy(value)) return false
  // An array Proxy is walked by the array branch, which masks its elements one by
  // one; replacing it with the marker would drop clean data. `Array.isArray` sees
  // through a Proxy, and a revoked one throws — that case is already handled as
  // an opaque value, so answering `false` here is safe.
  try {
    if (Array.isArray(value)) return false
  } catch {
    return false
  }
  let keys
  try {
    keys = Object.keys(value)
  } catch {
    // Uninspectable through a trap: nothing to walk, so nothing to leak.
    return false
  }
  for (const key of keys) {
    // Canonical decimals only: `"00"`, `"-1"` and `"1.5"` are ordinary names.
    if (String(Number(key)) === key && Number(key) >= 0) return true
  }
  return false
}

/**
 * True for a value `redactDeep` can walk in place: a plain object or an array. */
export function isPlainContainer(value) {
  if (Array.isArray(value)) return true
  if (!value || typeof value !== "object") return false
  let proto
  try {
    proto = Object.getPrototypeOf(value)
  } catch {
    // A Proxy can throw here. Treat it as non-plain so the copy path, which
    // guards every property read, handles it.
    return false
  }
  return proto === Object.prototype || proto === null
}

/**
 * True when any own property of a container is an accessor.
 *
 * A getter may return a fresh object on every read. That breaks the in-place
 * walk twice over: `containsNonPlain` would inspect one value and `redactDeep`
 * would read a different one, and whatever `redactDeep` masked into the getter's
 * return value is discarded. So an accessor always forces the copy path, which
 * reads each property once and stores the masked result.
 */
function hasAccessorProperty(value) {
  let descriptors
  try {
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    // Uninspectable (e.g. a Proxy throwing in `getOwnPropertyDescriptors`).
    return true
  }
  for (const descriptor of Object.values(descriptors)) {
    if (descriptor.get || descriptor.set) return true
  }
  return false
}

/**
 * True when an accessor is reachable only through the prototype chain.
 *
 * `hasAccessorProperty` inspects own descriptors, but a class getter lives on
 * `ClassName.prototype`: `Object.keys` never lists it and `JSON.stringify`
 * still serializes whatever it returns, so the payload walk cannot mask it. An
 * own data property **shadows** the inherited accessor, which is why the test
 * is `hasOwnProperty` and not "some descriptor has a getter".
 *
 * Every probe is guarded: a proxy in the chain can throw on `getPrototypeOf` or
 * `getOwnPropertyDescriptors`, and an uninspectable chain hides its contents.
 */
function hasInheritedAccessor(value) {
  let proto
  try {
    proto = Object.getPrototypeOf(value)
  } catch {
    return true
  }
  while (proto && proto !== Object.prototype && proto !== null) {
    let descriptors
    try {
      descriptors = Object.getOwnPropertyDescriptors(proto)
    } catch {
      return true
    }
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key]
      if (!descriptor.get && !descriptor.set) continue
      // An own data property shadows the inherited accessor; own accessors are
      // already rejected by `hasAccessorProperty`, so this read decides.
      if (!Object.prototype.hasOwnProperty.call(value, key)) return true
    }
    try {
      proto = Object.getPrototypeOf(proto)
    } catch {
      return true
    }
  }
  return false
}

/**
 * True when serializing `value` would call a custom `toJSON` (own or inherited).
 *
 * A masked copy can drop the function, but an in-place walk cannot: `JSON.stringify`
 * would then call the original `toJSON` and put the unmasked value on the wire.
 * So anything with one is routed to the copy path, which never carries callables.
 */
export function hasToJSON(value) {
  try {
    return typeof value.toJSON === "function"
  } catch {
    return true
  }
}

/**
 * True when `value` is a function.
 *
 * Spelled out as a helper because a plain function is invisible to JSON while a
 * function carrying its own `toJSON` is serialized through it. Every branch that
 * accepts "a string or an object" must reject callables explicitly instead of
 * letting them fall through to a walk that only visits data properties.
 */
export function isCallable(value) {
  return typeof value === "function"
}

/**
 * Remove a `toJSON` hook from a structural container that is walked in place
 * (the request, a message, or an array of parts).
 *
 * These containers are not payload: the walk descends into their fields, so a
 * `toJSON` on one is a serialization hook that would emit the original secret
 * and bypass every mask applied below. Deleting the **own** property is enough
 * for anything built as plain data and keeps the container's identity, which
 * matters because the caller keeps using the same object.
 *
 * Returns the container callers should keep using. When only an inherited hook
 * is present it cannot be deleted without changing the prototype, so the caller
 * gets a shallow copy to write back where it can; the copy carries no hook.
 */
export function stripToJSON(container) {
  if (!container || typeof container !== "object") return container
  if (!hasToJSON(container)) return container
  try {
    delete container.toJSON
    if (!hasToJSON(container)) return container
  } catch {
    // Frozen or non-configurable: fall through.
  }
  // An inherited hook cannot be deleted, but an own property shadows it. A
  // `toJSON` that is not a function is never called by `JSON.stringify`.
  try {
    container.toJSON = undefined
    if (!hasToJSON(container)) return container
  } catch {
    // Frozen or non-extensible: fall through to the copy.
  }
  try {
    // A plain index copy: `[...container]` would call a user-supplied iterator,
    // and `slice()` honours `Symbol.species`, which keeps an Array subclass and
    // its inherited `toJSON` hook. Neither is acceptable here.
    const copy = Array.isArray(container) ? copyArray(container) : { ...container }
    // The copy exists precisely because the hook could not be removed in place.
    // A spread/copyArray carries own enumerable fields, so an own `toJSON` that
    // a frozen original rejected would ride along into the copy and be called at
    // serialization time. Drop it here as well; the copy is mutable, so this
    // always succeeds.
    try {
      delete copy.toJSON
    } catch {
      // A non-configurable own property on this copy: shadow it instead.
    }
    if (hasToJSON(copy)) copy.toJSON = undefined
    return copy
  } catch {
    return container
  }
}

/**
 * True when a container holds a non-plain object (or a getter, or a Proxy)
 * somewhere in its tree.
 *
 * `redactDeep` can only rewrite values **in place**, so it cannot replace a
 * class instance found inside an otherwise plain array (it would have to swap
 * the element), and it cannot mask a getter whose value is regenerated on every
 * read. Any such container must instead go through the copy-producing
 * `maskUnknownValue`, which returns fresh values for exactly that reason.
 */
export function containsNonPlain(value, seen = new Set(), depth = 0) {
  if (!value || typeof value !== "object") return false
  // A Proxy can report a plain prototype and plain data descriptors while its
  // `get` trap returns a fresh secret on every read; nothing written "into" it
  // survives. `isProxy` is the only reliable detector (Node's `util.types`).
  if (isProxy(value)) return true
  if (!isPlainContainer(value)) return true
  if (depth > MAX_DEPTH) return true
  // A frozen container cannot be written in place, so `redactDeep` would throw
  // mid-walk and the hook would fail with part of the payload already exposed.
  // Route it to the copy path, which returns a fresh masked value. `isFrozen`
  // runs `[[IsExtensible]]` and `[[GetOwnProperty]]`, which a hostile object can
  // make throw, so the probe is guarded.
  try {
    if (Object.isFrozen(value)) return true
  } catch {
    return true
  }
  if (seen.has(value)) return false
  seen.add(value)
  if (hasAccessorProperty(value)) return true
  if (hasToJSON(value)) return true
  let entries
  try {
    entries = Array.isArray(value) ? value : Object.values(value)
  } catch {
    // Uninspectable (e.g. a throwing getter): treat it as needing the copy path.
    return true
  }
  for (const item of entries) {
    // A function-valued property is not data: `redactDeep` skips it, so a
    // `toJSON` would go on returning the original secret during serialization.
    // The copy path drops functions instead.
    if (typeof item === "function") return true
    if (containsNonPlain(item, seen, depth + 1)) return true
  }
  return false
}

/**
 * Assign `value` into `container[index]`, or return a copy when the container is
 * frozen. Returns the container callers should keep using.
 */
export function assignIndex(container, index, value) {
  if (!container || container[index] === value) return container
  try {
    container[index] = value
    return container
  } catch {
    // Same reasoning as `stripToJSON`: an index copy keeps the result a plain
    // array, while `slice()` would mint an Array subclass through
    // `Symbol.species` and keep any inherited hook.
    const copy = Array.isArray(container) ? copyArray(container) : { ...container }
    copy[index] = value
    return copy
  }
}

/**
 * Assign `value` into `object[key]`, or return a copy when the object is frozen.
 * Returns the object callers should keep using.
 */
export function assignField(object, key, value) {
  if (!object || typeof object !== "object" || object[key] === value) return object
  try {
    object[key] = value
    return object
  } catch {
    try {
      return { ...object, [key]: value }
    } catch {
      return object
    }
  }
}

/**
 * Read a field of a part without letting a hostile getter escape the hook.
 * Returns `{ ok: false }` when the read throws.
 */
export function tryRead(object, key) {
  try {
    return { ok: true, value: object[key] }
  } catch {
    return { ok: false }
  }
}

/**
 * True when the payload walk cannot see or mask everything in `value`.
 *
 * The walk only reads own enumerable data properties. Two things escape it:
 * an accessor (its value is regenerated on every read, and an inherited one is
 * not in `Object.keys` at all), and a serialization hook or a callable, which
 * `JSON.stringify` would still use. For those shapes "the walk produced an
 * equivalent copy" does not mean "nothing to hide" — the walk never looked.
 *
 * A plain class instance with only data fields hides nothing, so a clean one is
 * left alone instead of being forced through an install that a sealed property
 * would turn into an outage.
 */
export function hidesFromWalk(value, seen = new Set(), depth = 0) {
  if (!value || typeof value !== "object") return false
  if (depth > MAX_DEPTH) return true
  if (seen.has(value)) return false
  seen.add(value)
  // A hook, an own accessor or an inherited one all produce a value the payload
  // walk never reads, so "the walk produced an equivalent copy" would be a lie.
  if (hasToJSON(value)) return true
  if (hasAccessorProperty(value)) return true
  if (hasInheritedAccessor(value)) return true
  let keys
  try {
    keys = Object.keys(value)
  } catch {
    return true
  }
  for (const key of keys) {
    let item
    try {
      item = value[key]
    } catch {
      return true
    }
    if (typeof item === "function") return true
    if (hidesFromWalk(item, seen, depth + 1)) return true
  }
  return false
}
