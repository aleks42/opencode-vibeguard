/**
 * Small primitives shared by more than one module.
 *
 * These live in one place because a divergent copy of any of them is a real
 * bug, not a style problem: `copyArray` exists to dodge `Symbol.iterator` and
 * `Symbol.species`, `sanitizeCategory` decides the placeholder a mapping is
 * keyed by (the generator and the restorer must agree), and `escapeRegex` feeds
 * into `RegExp` constructors in the redaction guard and in restoration.
 */

import { types } from "node:util"

/**
 * `util.types.isProxy` — the only reliable Proxy detector in Node. A Proxy trap
 * can throw on any read, so a container that answers true here must never be
 * walked in place.
 */
export const isProxy = types.isProxy

/**
 * Normalize a category name into the `[A-Z0-9_]` alphabet used inside a
 * placeholder. The same function must run where a placeholder is minted
 * (`session.js`) and where a rule declares its category (`patterns.js`),
 * otherwise a mapping could never be found again.
 */
export function sanitizeCategory(input) {
  const raw = String(input ?? "").trim()
  if (!raw) return "TEXT"
  const upper = raw.toUpperCase()
  // Every character outside the alphabet maps to `_` and the runs collapse, so a
  // non-empty input always yields at least one `_`: there is no empty result to
  // fall back from.
  return upper.replace(/[^A-Z0-9_]/g, "_").replace(/_+/g, "_")
}

/** Escape a literal so it can be embedded in a `RegExp` source. */
export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Copy an array without consulting `Symbol.iterator` or `Symbol.species`.
 *
 * `[...node]` calls a user-supplied iterator (which may throw, failing the whole
 * tool call) and `node.slice()` mints the result through `Symbol.species`, so an
 * `Array` subclass would come back with the same prototype — and the same
 * `toJSON` hook that has to be dropped. A plain index loop does neither.
 *
 * Precondition: a real array, whose `length` is a non-configurable own property.
 * A Proxy over an array can answer `length` with a negative or fractional value,
 * and `new Array()` would then throw `RangeError`. Callers route a Proxy to the
 * copy path before reaching here, and a proxy trap cannot lie about `length`
 * while still satisfying the Proxy invariant, so the case is not reachable from
 * a request payload.
 */
export function copyArray(node) {
  const length = Number(node.length) || 0
  const out = new Array(length)
  for (let i = 0; i < length; i++) {
    try {
      out[i] = node[i]
    } catch {
      // An index trap that throws: leave a hole rather than abort.
    }
  }
  return out
}
