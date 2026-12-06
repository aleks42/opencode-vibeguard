/**
 * Masking and installing the request-level fields (`tools`, `options`,
 * `providerOptions`, `metadata`).
 *
 * These fields are not the transcript: `redactRequest` hands the transcript to
 * its own branches and then calls `redactRequestFields` from a `finally`, so a
 * malformed `messages` cannot skip them. The work is a different problem from
 * the part walk — a payload value may be a copy that has to be installed on a
 * root that may be frozen or getter-backed — so it lives in its own module.
 */

import { relinkCopies } from "./deep.js"
import { redactText } from "./engine.js"
import { MAX_DEPTH, containsNonPlain, hasToJSON, hidesFromWalk, isCallable } from "./safe.js"
import { redactValue } from "./unknown.js"

/**
 * Request-level fields that carry provider settings or tool metadata rather than
 * transcript text.
 *
 * `options` is `Record<string, unknown>` by contract, `providerOptions` is handed
 * to the provider SDK, and `metadata` is free-form: none of them is a closed
 * numeric shape, so a header value, a provider override carrying a key, or a
 * tagged customer id can sit in any of them. `tools` is the tool catalogue the
 * model reads before it decides what to call (`Record<name, { description,
 * input }>`, where `input` is the tool's JSON Schema). All four are masked like
 * any other payload, while the rest of the request root is either the transcript
 * (`system`, `messages`, handled by the branches below) or protocol identity
 * (`sessionID`, `model`, `agent`, `kind`) that opencode routes on and that must
 * stay byte-exact.
 *
 * Order is not significant, and it is not what keeps a back-reference safe. A
 * payload field can hold a reference to the request root (`options.parent =
 * request`), and a copy taken of the root does read `request.tools` at that
 * moment. If `tools` is masked into a copy of its own later, the copy holds the
 * original object; `relinkCopies` repairs that pointer once every field is
 * installed, so the outcome does not depend on which field is walked first
 * (verified with `tools` first and last against frozen payloads).
 */
const REQUEST_PAYLOAD_KEYS = ["tools", "options", "providerOptions", "metadata"]

/**
 * Request-root fields that must survive a walk that reaches back to the root.
 *
 * A payload field can hold a reference to the request itself (`options.parent =
 * request`) or a cycle that passes through it. `redactValue` mutates plain
 * containers in place, so such a walk would mask `sessionID` and `model` — and a
 * masked `model` points the request at a provider that does not exist. The walk
 * is scoped by an `ignore` predicate (`deep.js`), so the root's identity keys are
 * skipped wherever the walk meets them. `system`/`messages` are handled by their
 * own branches and are not `options`-shaped payload, so they are skipped too.
 * `tools` is in the payload list, but it is masked by its own key-preserving
 * branch; a payload cycle reaching back to the root must not walk it with key
 * masking on (a renamed tool name breaks dispatch), so it is skipped here as
 * well.
 */
const REQUEST_ROOT_PROTECTED = new Set([
  "sessionID",
  "model",
  "agent",
  "kind",
  "system",
  "messages",
  "tools",
])

/**
 * Mask the request-level provider settings the transcript branches never see.
 *
 * Masks in place when the value is a plain writable container. A copy is
 * installed when the walk had to produce one (a frozen or sealed container, a
 * getter-backed value), so a request that is writable still ships masked.
 *
 * Every write is verified: `request[key] = masked` can be rejected (a frozen
 * root) or silently ignored (an accessor with a getter and no setter on the
 * root, which keeps returning the fresh plaintext object on every read — a real
 * leak). When the install does not take, the field is **deleted** if the root is
 * configurable, so the provider never receives the plaintext; if even that is
 * rejected, the hook fails closed by throwing, which opencode reports instead of
 * sending the request.
 */
export function redactRequestFields(request, patterns, session, tracker) {
  // Protect the routing identity only on the request root itself. Keying off the
  // name alone would exempt a payload field called `kind` or `result` at any
  // depth (`options.kind = "<secret>"`), which is data and must be masked.
  const ignore = (container, key) => container === request && REQUEST_ROOT_PROTECTED.has(key)
  // Payload fields that had to be replaced by a masked copy. A payload value can
  // reach the request root, and the copy taken of it then holds the field as it
  // is right now; the whole graph is repaired once every field is installed.
  const replaced = new Map()
  for (const key of REQUEST_PAYLOAD_KEYS) {
    // A getter-backed field (own or inherited) regenerates its value on every
    // read, and a proxy `get` can return a fresh copy. Masking such an object in
    // place is not durable: `request[key]` would hand the plaintext back. The
    // install path and the read-back check after the walk handle that, so the
    // walk itself does not need to know which kind of field it is.
    let item
    try {
      item = request[key]
    } catch {
      // A throwing getter: the value is unreadable, and `JSON.stringify` would
      // throw on it too, so it cannot reach the wire. Keep masking the others.
      continue
    }
    if (item === undefined || item === null) continue
    let masked
    if (isCallable(item)) {
      // A plain function vanishes from JSON, but one carrying its own `toJSON`
      // is serialized through it and would re-expose the original value.
      masked = null
    } else if (typeof item === "string") {
      if (!item) continue
      masked = redactText(item, patterns, session, tracker("request", { at: key })).text
    } else if (typeof item === "object") {
      // `tools` is the one payload whose key names are a contract with the
      // model: a tool is dispatched by its name and its `input` JSON Schema
      // names the arguments a tool call is validated against. Its string values
      // (descriptions, titles, enum entries, defaults) are still masked, but a
      // rename would break the call, so this walk keeps every key verbatim.
      masked = redactValue(
        item,
        patterns,
        session,
        tracker("request", { at: key }),
        key,
        ignore,
        key === "tools",
      )
    } else {
      continue
    }
    // The field is not necessarily what it looks like. A proxy `get` can hand
    // back a fresh copy on every read, in which case an in-place mask lands in a
    // throwaway object while the provider still reads the plaintext. The truth is
    // what the field returns *now*, so it is read back and installed whenever the
    // mask did not actually land. A getter-backed field regenerates its value, so
    // this check is what sends it to the install path too.
    if (readBackMasked(request, key, masked)) continue
    // A clean payload that the walk could not rewrite in place (a class instance
    // or a sealed value) is not improved by an install it cannot perform, and
    // throwing would turn a valid request into an outage for nothing. A value
    // that hides something from the walk (an accessor anywhere on its prototype
    // chain, a serialization hook, a callable) always goes to the install path,
    // and so does `masked === item`: that means the walk mutated an object it
    // does not own (the value a getter just returned), which the read-back has
    // already rejected.
    if (masked !== item && !hidesFromWalk(item) && isEquivalentPayload(masked, item)) continue
    if (!installRequestField(request, key, masked)) {
      // The field could not be written, so it still answers on every read. The one
      // question that decides between "a leak" and "nothing to do" is whether the
      // *wire form* of the field holds something the engine would mask, so the field
      // is serialized as it stands and probed. Structure and match counts are both
      // wrong here: the mask legitimately differs from a clean original (it drops a
      // `toJSON` hook, it rewrites a `Date` through its own serialization), so a
      // structural check calls ordinary sealed traffic a leak; while the walk's own
      // match count sees nothing when the secret exists only in the serialization (a
      // `toJSON` hook, or a callable carrying one).
      let wire
      try {
        wire = JSON.stringify(request[key])
      } catch {
        // Unserializable: `JSON.stringify` of the whole request would fail too, so
        // this field cannot reach the provider. Keep the other fields.
        continue
      }
      // Probe with a scratch session: this field is about to be abandoned, so the
      // matches must not mint placeholders in the live one (they would sit in the
      // mapping until TTL/LRU eviction, and eviction can push out a mapping that is
      // actually in use). Only the match count is read here.
      const probeSession = {
        prefix: typeof session?.prefix === "string" && session.prefix ? session.prefix : "__VG_",
        getOrCreatePlaceholder: () => "",
      }
      if (wire !== undefined && redactText(wire, patterns, probeSession, () => {}).matches.length > 0) {
        // A secret would ship verbatim (the root and `options`/`tools` frozen at
        // once, a getter handing out a fresh plaintext copy, or a `toJSON` that
        // emits one). Fail closed: a failed request is recoverable, a leaked one is
        // not. A field that serializes clean — a class instance with clean data, a
        // `Date`, a hook that re-emits the same clean object — degrades silently,
        // since throwing merely because opencode hands over sealed state would turn
        // every such request into an outage for no security gain.
        throw new Error(`vibeguard: could not mask request field "${key}"`)
      }
      continue
    }
    // Only an installed copy leaves the original alive: the in-place walk mutates
    // the object every reference already sees, so there is nothing to repair.
    if (masked !== item && item && typeof item === "object") replaced.set(item, masked)
  }
  // `REQUEST_ROOT_PROTECTED` keeps `tools` out of the payload walk, so a payload
  // value that reaches the request root (`tools.doit.input.parent = request`) is
  // copied with `tools` still bound to the **original** object. If that field is
  // then masked into a copy of its own — a frozen catalogue, a class-backed
  // asset — the back-reference inside the copy keeps the plaintext the copy was
  // meant to replace (`JSON.stringify` throws on the cycle, but a cycle-tolerant
  // serializer writes `"[Circular]"` and still ships everything before it). The
  // repair is the same graph rewrite `deep.js` performs for a copied container,
  // and it has to run after every field is installed, because a reference is only
  // stale once its target has been replaced.
  if (replaced.size > 0) relinkCopies(request, replaced)
}

/**
 * Structural equality for a payload value, cycle-safe and depth-bounded.
 *
 * Used to tell "a masked copy was produced" (frozen or non-plain input always
 * yields a new object) from "the copy actually hides something". Comparison stops
 * at `MAX_DEPTH` and reports `false` there, so an over-deep value takes the
 * install path rather than being declared clean.
 */
function isEquivalentPayload(a, b, depth = 0, seen = new Map()) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null || typeof a !== "object") {
    // NaN is the only primitive that is not `===` to itself; both sides NaN is equal.
    return Number.isNaN(a) && Number.isNaN(b)
  }
  if (depth > MAX_DEPTH) return false
  const paired = seen.get(a)
  if (paired === b) return true
  seen.set(a, b)

  // A serialization hook is not part of `Object.keys`, and the masked copy never
  // carries one (`maskUnknownValue` drops it). Two objects that differ only in a
  // hidden `toJSON` therefore are NOT equivalent: the original would re-serialize
  // the plaintext on the way out, so it must be installed over. A non-enumerable
  // hook is invisible to `Object.keys` but is called by `JSON.stringify`, which
  // makes it the exact way around a value-equality check.
  try {
    if (hasToJSON(a) !== hasToJSON(b)) return false
  } catch {
    return false
  }

  let aIsArray, bIsArray
  try {
    aIsArray = Array.isArray(a)
    bIsArray = Array.isArray(b)
  } catch {
    return false
  }
  if (aIsArray !== bIsArray) return false

  let aKeys, bKeys
  try {
    aKeys = Object.keys(a)
    bKeys = Object.keys(b)
  } catch {
    return false
  }
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    let av, bv
    try {
      av = a[key]
      bv = b[key]
    } catch {
      return false
    }
    if (!isEquivalentPayload(av, bv, depth + 1, seen)) return false
  }
  return true
}

/**
 * Install a masked value on the request root, verifying that the write took.
 *
 * A plain assignment is not proof: on an accessor with a getter and no setter
 * (or a non-writable data property) in strict mode it throws, and in sloppy
 * settings it is silently ignored. Reading the field back is the only reliable
 * check, and a mismatch means the original is still live on the wire.
 *
 * Returns whether the masked value is now what the field reads back. The caller
 * decides what a failure means: only it knows whether there was anything to mask.
 */
function installRequestField(request, key, masked) {
  // A plain assignment is not enough on its own: on a getter without a setter
  // (own or inherited) it throws in strict mode, and a `delete` that "succeeds"
  // because there is no OWN property leaves an inherited getter answering with
  // the plaintext. Defining an own data property is the only write that both
  // shadows an inherited accessor and replaces a configurable own one, so it is
  // tried first. Every strategy ends in the same read-back check below, because
  // the boolean `delete` returns is not proof that the value is gone.
  // Preserve the original enumerability so the serialized shape does not change:
  // an own enumerable field stays enumerable, and a field that was inherited (or
  // absent) stays out of `JSON.stringify`, exactly as before. The masked value is
  // then still what a direct `request[key]` read returns.
  let enumerable = false
  try {
    const own = Object.getOwnPropertyDescriptor(request, key)
    enumerable = Boolean(own && own.enumerable)
  } catch {
    enumerable = true
  }
  try {
    Object.defineProperty(request, key, {
      value: masked,
      writable: true,
      enumerable,
      configurable: true,
    })
    if (readBackMasked(request, key, masked)) return true
  } catch {
    // Non-configurable, a frozen root or a hostile trap: try the next strategy.
  }
  try {
    request[key] = masked
    if (readBackMasked(request, key, masked)) return true
  } catch {
    // A getter without a setter or a non-writable property: fall through.
  }
  try {
    // Removing the field is fail-closed: the provider gets no value at all
    // instead of the plaintext.
    delete request[key]
  } catch {
    // Non-configurable: nothing can be removed either.
  }
  if (readBackMasked(request, key, masked)) return true
  return false
}

/**
 * True when the field now reads back as masked (or absent).
 *
 * This is the authoritative check, and it is why the walk cannot decide on its
 * own that "nothing was masked": a proxy `get` can return a fresh copy on every
 * read, so a mask applied in place lands in a throwaway object while the next
 * read still returns the plaintext. Only what the field returns *now* matters.
 *
 * Identity is not enough: a getter returns a fresh object on every read, so an
 * unchanged field looks like a different object each time. Equality is therefore
 * structural. An absent field (`undefined`) cannot leak anything and counts as
 * installed — that is the fail-closed delete outcome.
 *
 * Structural equality only describes own enumerable data. A class instance can
 * keep a secret in a prototype getter (`JSON.stringify` never sees it, a direct
 * read does), and a frozen or accessor-backed value cannot have been produced by
 * the in-place walk at all. In those cases the comparison would say "already
 * masked" while a direct read still returns the plaintext, so the value is
 * treated as not installed and routed to the install path, which builds a plain
 * masked copy.
 */
function readBackMasked(object, key, masked) {
  let now
  try {
    now = object[key]
  } catch {
    return false
  }
  if (now === undefined) return true
  // The installed value itself is the strongest possible evidence: it is the
  // masked copy this hook built, so it has no prototype getter and no
  // serialization hook of its own. This matters when the copy legitimately
  // contains a non-plain *protected reference* (a payload field pointing back at
  // the request root, whose `model` is a class instance): the structural checks
  // below would reject that copy forever, and the field would be deleted as if
  // nothing had been installed.
  if (now === masked) return true
  let plain
  try {
    plain = !containsNonPlain(now)
  } catch {
    plain = false
  }
  if (!plain) return false
  return isEquivalentPayload(now, masked)
}
