import test from "node:test"
import assert from "node:assert/strict"

import { copyArray, escapeRegex, isProxy, sanitizeCategory } from "../src/util.js"

// These primitives are shared by several modules, and a divergent copy of any of
// them is a real bug rather than a style problem, so they are pinned directly
// here instead of only through the modules that use them.

test("sanitizeCategory upper-cases and maps anything outside [A-Z0-9_] to a single _", () => {
  assert.equal(sanitizeCategory("email"), "EMAIL")
  assert.equal(sanitizeCategory("Email"), "EMAIL")
  assert.equal(sanitizeCategory("a-b"), "A_B")
  assert.equal(sanitizeCategory("a  b"), "A_B")
  assert.equal(sanitizeCategory("a...b"), "A_B")
})

test("sanitizeCategory falls back to TEXT for an empty or blank input", () => {
  assert.equal(sanitizeCategory(""), "TEXT")
  assert.equal(sanitizeCategory("   "), "TEXT")
  assert.equal(sanitizeCategory(null), "TEXT")
  assert.equal(sanitizeCategory(undefined), "TEXT")
})

test("sanitizeCategory never returns an empty string", () => {
  // The replace maps every out-of-alphabet character to `_` and collapses runs,
  // so a non-empty input always yields at least one character. This pins the
  // invariant that made the old `if (!safe) return "TEXT"` branch unreachable.
  for (const input of ["!", "@#$", "\u0000", "\u0301", "ёжик", "👀", "_-_", "   !   "]) {
    assert.notEqual(sanitizeCategory(input), "")
  }
})

test("escapeRegex escapes every RegExp metacharacter", () => {
  assert.equal(escapeRegex("a.b"), String.raw`a\.b`)
  assert.equal(escapeRegex("a*b+c?"), String.raw`a\*b\+c\?`)
  assert.equal(escapeRegex("a^b$c"), String.raw`a\^b\$c`)
  assert.equal(escapeRegex("a{b}c"), String.raw`a\{b\}c`)
  assert.equal(escapeRegex("a(b)c"), String.raw`a\(b\)c`)
  assert.equal(escapeRegex("a|b"), String.raw`a\|b`)
  assert.equal(escapeRegex("a[b]c"), String.raw`a\[b\]c`)
  assert.equal(escapeRegex(String.raw`a\b`), String.raw`a\\b`)
})

test("escapeRegex leaves a plain literal and a placeholder prefix untouched", () => {
  assert.equal(escapeRegex("__VG_"), "__VG_")
  assert.equal(escapeRegex(""), "")
  assert.equal(escapeRegex("abc123"), "abc123")
})

test("escapeRegex returns a source that matches the literal it was given", () => {
  const samples = ["a.b", "x*y", "__VG_", "1+1=2", "path\\to", "a|b"]
  for (const sample of samples) {
    assert.equal(new RegExp(`^${escapeRegex(sample)}$`).test(sample), true, sample)
  }
})

test("copyArray copies values without sharing the array", () => {
  const source = [1, "two", { three: 3 }]
  const copy = copyArray(source)

  assert.deepEqual(copy, source)
  assert.notEqual(copy, source)
  assert.equal(copy[2], source[2], "elements are copied by reference, the array is not")
})

test("copyArray returns a plain Array even for an Array subclass", () => {
  class Hooked extends Array {
    toJSON() {
      return "hijacked"
    }
  }
  const source = new Hooked()
  source.push("secret")

  const copy = copyArray(source)

  assert.equal(Object.getPrototypeOf(copy), Array.prototype)
  assert.equal(copy.toJSON, undefined, "the copy must not inherit the hook")
  assert.deepEqual([...copy], ["secret"])
  assert.equal(JSON.stringify(copy), '["secret"]', "serialization must not go through the hook")
})

test("copyArray does not consult a user-supplied Symbol.iterator", () => {
  const source = [1, 2, 3]
  source[Symbol.iterator] = () => {
    throw new Error("iterator must not be called")
  }

  const copy = copyArray(source)

  assert.deepEqual([...Object.keys(copy)], ["0", "1", "2"])
  assert.equal(copy[0], 1)
  assert.equal(copy.length, 3)
})

test("copyArray leaves a hole when reading an index throws instead of aborting", () => {
  const source = [1, 2, 3]
  Object.defineProperty(source, 1, {
    enumerable: true,
    get() {
      throw new Error("index trap")
    },
  })

  const copy = copyArray(source)

  assert.equal(copy.length, 3)
  assert.equal(copy[0], 1)
  assert.equal(copy[2], 3)
  assert.equal(1 in copy, false, "the throwing index is left as a hole")
})

test("isProxy detects a Proxy and nothing else", () => {
  assert.equal(isProxy(new Proxy({}, {})), true)
  assert.equal(isProxy(new Proxy([], {})), true)
  assert.equal(isProxy({}), false)
  assert.equal(isProxy([]), false)
  assert.equal(isProxy(null), false)
  assert.equal(isProxy("text"), false)
})
