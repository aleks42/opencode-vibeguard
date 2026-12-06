import test from "node:test"
import assert from "node:assert/strict"

import {
  MAX_DEPTH,
  assignField,
  assignIndex,
  containsNonPlain,
  hasToJSON,
  hidesFromWalk,
  isCallable,
  isPlainContainer,
  stripToJSON,
  tryRead,
} from "../src/safe.js"

// These guards decide whether a container can be walked in place, and a wrong
// answer is a leak rather than a crash: a getter regenerates its value on every
// read, a `toJSON` emits whatever it likes, and a Proxy can lie about both. They
// are pinned directly here so a regression names the guard that broke, instead
// of surfacing as a confusing failure inside the request walk.

test("isPlainContainer accepts plain objects and arrays, rejects the rest", () => {
  assert.equal(isPlainContainer({}), true)
  assert.equal(isPlainContainer(Object.create(null)), true)
  assert.equal(isPlainContainer([]), true)
  assert.equal(isPlainContainer(new Date()), false)
  assert.equal(isPlainContainer(new Map()), false)
  assert.equal(isPlainContainer("text"), false)
  assert.equal(isPlainContainer(null), false)
  assert.equal(isPlainContainer(undefined), false)
})

test("isPlainContainer treats a container whose prototype read throws as non-plain", () => {
  const hostile = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("trap")
      },
    },
  )
  assert.equal(isPlainContainer(hostile), false)
})

test("hasToJSON is true for a data field and for a throwing read", () => {
  assert.equal(hasToJSON({ toJSON() {} }), true)
  assert.equal(hasToJSON({ toJSON: "not a function" }), false)
  assert.equal(hasToJSON({}), false)

  const throwing = {
    get toJSON() {
      throw new Error("trap")
    },
  }
  // A read that throws cannot prove the hook is absent, so it must be assumed.
  assert.equal(hasToJSON(throwing), true)
})

test("isCallable is true only for functions", () => {
  assert.equal(isCallable(() => {}), true)
  assert.equal(isCallable(function named() {}), true)
  assert.equal(isCallable({}), false)
  assert.equal(isCallable("function"), false)
  assert.equal(isCallable(null), false)
})

test("stripToJSON deletes an own hook in place and keeps the container identity", () => {
  const container = { secret: "x", toJSON() { return "hijacked" } }
  const result = stripToJSON(container)

  assert.equal(result, container, "a writable container is edited in place")
  assert.equal(hasToJSON(container), false)
  assert.equal(JSON.stringify(container), '{"secret":"x"}')
})

test("stripToJSON shadows an inherited hook on a frozen container", () => {
  const proto = { toJSON() { return "hijacked" } }
  const container = Object.create(proto)
  Object.defineProperty(container, "secret", { value: "x", enumerable: true })
  Object.freeze(container)

  const result = stripToJSON(container)

  assert.notEqual(result, container, "a frozen container has to be replaced")
  assert.equal(hasToJSON(result), false)
  assert.equal(JSON.stringify(result), '{"secret":"x"}')
  assert.equal(hasToJSON(container), true, "the frozen original keeps its inherited hook")
})

test("stripToJSON shadows an inherited hook on an extensible container in place", () => {
  // `delete` cannot remove an inherited property, but an own `undefined` shadows
  // it, and that keeps the container identity the caller relies on.
  const proto = { toJSON() { return "hijacked" } }
  const container = Object.create(proto)
  Object.defineProperty(container, "secret", { value: "x", enumerable: true, writable: true })

  const result = stripToJSON(container)

  assert.equal(result, container, "an extensible container is edited in place")
  assert.equal(hasToJSON(container), false)
  assert.equal(JSON.stringify(container), '{"secret":"x"}')
})

test("stripToJSON copies a frozen container whose own hook cannot be deleted", () => {
  const container = Object.freeze({
    secret: "x",
    toJSON() {
      return "hijacked"
    },
  })

  const result = stripToJSON(container)

  assert.notEqual(result, container, "the frozen original cannot be edited")
  assert.equal(hasToJSON(result), false)
  assert.equal(JSON.stringify(result), '{"secret":"x"}')
})

test("stripToJSON returns a non-object untouched", () => {
  assert.equal(stripToJSON("text"), "text")
  assert.equal(stripToJSON(null), null)
  assert.equal(stripToJSON(undefined), undefined)
})

test("stripToJSON cannot strip a hook it is not allowed to remove, and says so", () => {
  // Every escape hatch is closed: the own hook cannot be deleted or shadowed,
  // and the copy cannot be built because reading an enumerable field throws.
  // Returning the original is a fail-open, not a silent success — the caller
  // gets back an object that still hasToJSON, so it can notice instead of
  // assuming the hook is gone.
  const container = {}
  Object.defineProperty(container, "toJSON", {
    value() {
      return "hijacked"
    },
    enumerable: false,
    configurable: false,
    writable: false,
  })
  Object.defineProperty(container, "boom", {
    get() {
      throw new Error("trap")
    },
    enumerable: true,
    configurable: false,
  })
  Object.freeze(container)

  const result = stripToJSON(container)

  assert.equal(result, container, "there is nothing left to return")
  assert.equal(hasToJSON(result), true, "the hook is still live, so the caller must not trust it")
})

test("hidesFromWalk survives an object whose keys stop being enumerable mid-walk", () => {
  // A stateful Proxy: `Object.keys` works once and then throws. The guard reads
  // the keys more than once (own descriptors, then `Object.keys`), so the second
  // read is the one that throws. Answering "hides something" is the safe answer.
  let calls = 0
  const target = { secret: "x" }
  const stateful = new Proxy(target, {
    ownKeys(t) {
      calls++
      if (calls > 1) throw new Error("trap")
      return Reflect.ownKeys(t)
    },
    getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor,
    get: Reflect.get,
    getPrototypeOf: Reflect.getPrototypeOf,
  })

  assert.equal(hidesFromWalk(stateful), true)
})

test("containsNonPlain reports a getter, a class instance and a frozen container", () => {
  assert.equal(containsNonPlain({ plain: [1, 2, "three"] }), false)
  assert.equal(
    containsNonPlain({
      get computed() {
        return "fresh"
      },
    }),
    true,
  )
  class Model {
    constructor() {
      this.id = 1
    }
  }
  assert.equal(containsNonPlain({ nested: new Model() }), true)
  assert.equal(containsNonPlain({ frozen: Object.freeze({ a: 1 }) }), true)
  assert.equal(containsNonPlain({ hook: { toJSON() {} } }), true)
  assert.equal(containsNonPlain({ fn: () => "x" }), true)
})

test("containsNonPlain reports a Proxy and tolerates a cycle", () => {
  assert.equal(containsNonPlain(new Proxy({}, {})), true)

  const cyclic = { name: "loop" }
  cyclic.self = cyclic
  assert.equal(containsNonPlain(cyclic), false)
})

test("containsNonPlain stops at MAX_DEPTH instead of recursing forever", () => {
  let deep = { leaf: "value" }
  for (let i = 0; i <= MAX_DEPTH + 2; i++) deep = { nested: deep }
  assert.equal(containsNonPlain(deep), true)
})

test("assignIndex writes in place and keeps the array identity", () => {
  const array = ["a", "b"]
  const result = assignIndex(array, 0, "masked")

  assert.equal(result, array)
  assert.deepEqual(array, ["masked", "b"])
})

test("assignIndex copies a frozen array instead of throwing", () => {
  const array = Object.freeze(["a", "b"])
  const result = assignIndex(array, 1, "masked")

  assert.notEqual(result, array)
  assert.deepEqual(result, ["a", "masked"])
  assert.deepEqual(array, ["a", "b"], "the original is untouched")
})

test("assignField writes in place and keeps the object identity", () => {
  const object = { field: "a" }
  const result = assignField(object, "field", "masked")

  assert.equal(result, object)
  assert.equal(object.field, "masked")
})

test("assignField copies a frozen object instead of throwing", () => {
  const object = Object.freeze({ field: "a" })
  const result = assignField(object, "field", "masked")

  assert.notEqual(result, object)
  assert.equal(result.field, "masked")
  assert.equal(object.field, "a", "the original is untouched")
})

test("assignField is a no-op when the value is already there or the target is not an object", () => {
  const object = { field: "same" }
  assert.equal(assignField(object, "field", "same"), object)
  assert.equal(assignField(null, "field", "x"), null)
  assert.equal(assignField("text", "field", "x"), "text")
})

test("tryRead returns the value, and reports failure instead of throwing", () => {
  assert.deepEqual(tryRead({ field: "value" }, "field"), { ok: true, value: "value" })

  const throwing = {
    get field() {
      throw new Error("trap")
    },
  }
  assert.deepEqual(tryRead(throwing, "field"), { ok: false })
})

test("hidesFromWalk sees nothing to hide in plain data", () => {
  assert.equal(hidesFromWalk({ a: 1, b: ["two", { c: 3 }] }), false)
  assert.equal(hidesFromWalk("text"), false)
  assert.equal(hidesFromWalk(null), false)
})

test("hidesFromWalk reports what the payload walk cannot reach", () => {
  // An accessor is regenerated on every read.
  assert.equal(
    hidesFromWalk({
      get computed() {
        return "fresh"
      },
    }),
    true,
  )
  // A `toJSON` is used by serialization even though `Object.keys` never shows it.
  assert.equal(hidesFromWalk({ toJSON() {} }), true)
  // A callable is dropped by the walk but serialized through its own `toJSON`.
  assert.equal(hidesFromWalk({ fn: () => "x" }), true)
})

test("hidesFromWalk reports an inherited accessor that a data field does not shadow", () => {
  const proto = {
    get secret() {
      return "real"
    },
  }
  const inherited = Object.create(proto)
  assert.equal(hidesFromWalk(inherited), true)

  const shadowed = Object.create(proto)
  Object.defineProperty(shadowed, "secret", { value: "plain data", enumerable: true, writable: true })
  assert.equal(hidesFromWalk(shadowed), false)
})

test("hidesFromWalk does not loop on a cycle", () => {
  const cyclic = { name: "loop" }
  cyclic.self = cyclic
  assert.equal(hidesFromWalk(cyclic), false)
})

test("hidesFromWalk treats an uninspectable object as hiding its contents", () => {
  // Each trap below breaks one probe the walk relies on. A throw cannot prove
  // the object is clean, so the guard must answer "hides something".
  const cases = {
    "own keys throw": new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap")
        },
      },
    ),
    "descriptor read throws": new Proxy(
      { secret: "x" },
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap")
        },
      },
    ),
    "prototype read throws": new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("trap")
        },
      },
    ),
    "property read throws": new Proxy(
      { secret: "x" },
      {
        get(_target, key) {
          if (key === "toJSON") return undefined
          throw new Error("trap")
        },
      },
    ),
  }
  for (const [label, value] of Object.entries(cases)) {
    assert.equal(hidesFromWalk(value), true, label)
  }
})

test("assignField falls back to the original when even the copy cannot be built", () => {
  const hostile = new Proxy(
    {},
    {
      set() {
        throw new TypeError("read only")
      },
      ownKeys() {
        throw new TypeError("cannot enumerate")
      },
      getOwnPropertyDescriptor() {
        throw new TypeError("cannot inspect")
      },
    },
  )
  assert.equal(assignField(hostile, "field", "masked"), hostile)
})

test("hidesFromWalk treats an uninspectable prototype in the chain as hiding", () => {
  // A prototype whose descriptor read throws.
  const opaquePrototype = new Proxy({}, {
    ownKeys() {
      throw new Error("trap")
    },
  })
  assert.equal(hidesFromWalk(Object.create(opaquePrototype)), true, "descriptors throw")

  // A prototype whose own prototype read throws.
  const opaqueChain = new Proxy({}, {
    getPrototypeOf() {
      throw new Error("trap")
    },
  })
  assert.equal(hidesFromWalk(Object.create(opaqueChain)), true, "prototype read throws")
})
