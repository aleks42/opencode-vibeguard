import test from "node:test"
import assert from "node:assert/strict"
import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactRequest, restoreToolInput } from "../src/targets.js"

/**
 * restoreDeep walks the own enumerable fields of any object, not only plain
 * ones. Before the fix a class instance holding a placeholder was returned as
 * is, so the tool ran on the placeholder instead of the real value.
 */

function makePatterns() {
  return buildPatternSet({ regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] })
}

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 0, maxMappings: 1000 })
}

/** Produce a real placeholder for SECRET_UNION by running the redactor once. */
function makePlaceholder(patterns, session) {
  const part = { type: "tool-call", id: "c1", name: "bash", input: { command: "SECRET_UNION" } }
  redactRequest({ system: [], messages: [{ role: "assistant", content: [part] }] }, patterns, session, () => {})
  return part.input.command
}

class Args {
  constructor(command) {
    this.command = command
  }
  run() {
    return "alive"
  }
}

test("restores a placeholder inside a frozen class instance without mutating it", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))
  const frozen = Object.freeze(new Args(ph))

  // Act
  const out = restoreToolInput(frozen, session)

  // Assert
  assert.equal(out.command, "SECRET_UNION")
  assert.ok(out instanceof Args)
  assert.equal(out.run(), "alive")
  assert.equal(frozen.command, ph)
})

test("restores a placeholder inside an unfrozen class instance in place", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))
  const original = new Args(ph)

  // Act
  const out = restoreToolInput(original, session)

  // Assert
  assert.equal(out, original)
  assert.equal(out.command, "SECRET_UNION")
  assert.ok(out instanceof Args)
  assert.equal(out.run(), "alive")
})

test("restores a class instance nested inside a plain object and array", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))

  // Act
  const out = restoreToolInput({ list: [new Args(ph)] }, session)

  // Assert
  assert.equal(out.list[0].command, "SECRET_UNION")
  assert.ok(out.list[0] instanceof Args)
})

test("keeps identity for plain objects, including untouched frozen ones", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))
  const plain = { command: ph, n: 1 }
  const clean = Object.freeze({ command: "nothing" })

  // Act
  const out = restoreToolInput(plain, session)
  const outClean = restoreToolInput(clean, session)

  // Assert
  assert.equal(out, plain)
  assert.equal(plain.command, "SECRET_UNION")
  assert.equal(outClean, clean)
  assert.equal(outClean.command, "nothing")
})

test("leaves Date and Map values intact and returns the same objects", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))
  const date = new Date(0)
  const map = new Map([["k", ph]])

  // Act
  const outDate = restoreToolInput({ d: date }, session).d
  const outMap = restoreToolInput(map, session)

  // Assert
  assert.equal(outDate, date)
  assert.equal(outDate.getTime(), 0)
  assert.equal(outMap, map)
  assert.equal(outMap.get("k"), ph)
})

test("skips a throwing getter without failing the restore of other fields", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))
  const obj = { ok: ph }
  Object.defineProperty(obj, "x", {
    get() {
      throw new Error("boom")
    },
    enumerable: true,
  })

  // Act
  let out
  assert.doesNotThrow(() => {
    out = restoreToolInput(obj, session)
  })

  // Assert
  assert.equal(out.ok, "SECRET_UNION")
})

test("a revoked Proxy does not throw and is returned unchanged", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))
  const { proxy, revoke } = Proxy.revocable({ command: ph }, {})
  revoke()

  // Act
  // Array.isArray(revokedProxy) throws a TypeError, so restoreDeep wraps the probe
  // in try/catch: a hostile argument must not fail the whole tool call.
  let out
  assert.doesNotThrow(() => {
    out = restoreToolInput(proxy, session)
  })

  // Assert
  assert.equal(out, proxy)

  // Control: a live Proxy over the same shape is still restored.
  const target = { command: ph }
  let live
  assert.doesNotThrow(() => {
    live = restoreToolInput(new Proxy(target, {}), session)
  })
  assert.equal(live.command, "SECRET_UNION")
})

test("a Proxy whose ownKeys probe throws does not fail the restore", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))

  // `Object.keys` calls `[[OwnPropertyKeys]]`, and on this Proxy that traps
  // through a throwing `getOwnPropertyDescriptor`. Without the guard in
  // restoreDeep the exception would fail the whole tool call.
  const hostile = new Proxy({ a: ph }, {
    getOwnPropertyDescriptor() {
      throw new Error("desc boom")
    },
  })

  // Act
  let out
  assert.doesNotThrow(() => {
    out = restoreToolInput({ x: hostile }, session)
  })

  // Assert
  assert.equal(out.x, hostile)

  // Control: an ordinary sibling next to the hostile Proxy is still restored.
  let out2
  assert.doesNotThrow(() => {
    out2 = restoreToolInput({ x: hostile, ok: ph }, session)
  })
  assert.equal(out2.ok, "SECRET_UNION")
})

test("a frozen Array subclass is copied to a plain array without calling its iterator", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = makePlaceholder(patterns, session)
  assert.ok(ph.startsWith("__VG_"))

  class BadArray extends Array {
    [Symbol.iterator]() {
      throw new Error("iterator must not be called")
    }
  }
  const source = Object.freeze(BadArray.from([ph, "plain"]))

  // Act
  let out
  assert.doesNotThrow(() => {
    out = restoreToolInput(source, session)
  })

  // Assert
  assert.equal(out[0], "SECRET_UNION")
  assert.equal(out[1], "plain")
  assert.equal(out.length, 2)
  assert.equal(Array.isArray(out), true)
  assert.equal(out.constructor, Array)

  // Symbol.species: slice() would return a Hooked instance and keep its toJSON;
  // the index copy in copyArray does not.
  class Hooked extends Array {
    static get [Symbol.species]() {
      return Hooked
    }
    toJSON() {
      return "SECRET_UNION"
    }
  }
  const speciesSource = Object.freeze(Hooked.from([ph]))

  let outSpecies
  assert.doesNotThrow(() => {
    outSpecies = restoreToolInput(speciesSource, session)
  })

  assert.equal(outSpecies[0], "SECRET_UNION")
  assert.equal(outSpecies.constructor, Array)
})
