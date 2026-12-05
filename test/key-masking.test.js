import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactRequest, restoreToolInput } from "../src/targets.js"
import { maskKeys } from "../src/deep.js"

const makePatterns = () => buildPatternSet({ regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] })
const makeSession = () => new PlaceholderSession({ prefix: "__VG_", ttlMs: 0, maxMappings: 1000 })
const noop = () => () => {}

function deepFreeze(value) {
  for (const item of Object.values(value)) {
    if (item && typeof item === "object") deepFreeze(item)
  }
  return Object.freeze(value)
}

/** Build a request whose single tool-call carries `input`. */
function makeToolCallRequest(input) {
  return {
    system: [],
    messages: [{ role: "assistant", content: [{ type: "tool-call", id: "call_1", name: "read", input }] }],
  }
}

function assertNoSecret(value) {
  assert.doesNotMatch(JSON.stringify(value), /SECRET_/)
}

/** The single key of an object, asserted to be a masked placeholder. */
function onlyMaskedKey(object, session) {
  const keys = Object.keys(object)
  assert.equal(keys.length, 1)
  assert.equal(keys[0].startsWith("__VG_"), true)
  assert.equal(session.lookup(keys[0]) !== undefined, true)
  return keys[0]
}

// Key masking through redactRequest

test("masks a secret key of tool-call input", () => {
  // Arrange
  const session = makeSession()
  const request = makeToolCallRequest({ SECRET_UNION: 1 })

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const input = request.messages[0].content[0].input
  const key = onlyMaskedKey(input, session)
  assert.equal(session.lookup(key), "SECRET_UNION")
  assert.equal(input[key], 1)
  assertNoSecret(request)
})

test("masks a secret key nested in tool-call input, including inside an array", () => {
  // Arrange
  const session = makeSession()
  const request = makeToolCallRequest({ a: { SECRET_UNION: 1 } })
  const arrayRequest = makeToolCallRequest({ a: [{ SECRET_UNION: 1 }] })

  // Act
  redactRequest(request, makePatterns(), session, noop)
  redactRequest(arrayRequest, makePatterns(), session, noop)

  // Assert
  const nested = request.messages[0].content[0].input.a
  assert.equal(session.lookup(onlyMaskedKey(nested, session)), "SECRET_UNION")
  const inArray = arrayRequest.messages[0].content[0].input.a[0]
  assert.equal(session.lookup(onlyMaskedKey(inArray, session)), "SECRET_UNION")
  assertNoSecret(request)
  assertNoSecret(arrayRequest)
})

test("masks a secret key of an unknown part", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "assistant", content: [{ type: "future", SECRET_UNION: 1 }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const part = request.messages[0].content[0]
  assert.equal(part.type, "future")
  assert.equal(session.lookup(onlyMaskedKey(Object.fromEntries(Object.entries(part).filter(([k]) => k !== "type")), session)), "SECRET_UNION")
  assertNoSecret(request)
})

test("masks a secret key of a text value that is an object", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "assistant", content: [{ type: "text", text: { SECRET_UNION: 1 } }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const text = request.messages[0].content[0].text
  assert.equal(session.lookup(onlyMaskedKey(text, session)), "SECRET_UNION")
  assertNoSecret(request)
})

test("masks an extra secret key on a known part root", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "assistant", content: [{ type: "text", text: "clean", SECRET_UNION: 1 }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const part = request.messages[0].content[0]
  assert.equal(part.text, "clean")
  assert.equal(part.type, "text")
  assert.equal(part[Object.keys(part).find((k) => k.startsWith("__VG_"))], 1)
  assertNoSecret(request)
})

test("masks an extra secret key on a message", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "user", content: [], SECRET_UNION: 1 }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const message = request.messages[0]
  assert.equal(message.role, "user")
  assert.deepEqual(message.content, [])
  assert.equal(session.lookup(Object.keys(message).find((k) => k.startsWith("__VG_"))), "SECRET_UNION")
  assertNoSecret(request)
})

test("masks a secret key of a system part", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [{ type: "text", text: "clean", SECRET_UNION: 1 }], messages: [] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const part = request.system[0]
  assert.equal(part.type, "text")
  assert.equal(part.text, "clean")
  assert.equal(session.lookup(Object.keys(part).find((k) => k.startsWith("__VG_"))), "SECRET_UNION")
  assertNoSecret(request)
})

test("masks a secret key inside message providerMetadata", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "assistant", content: [], providerMetadata: { SECRET_UNION: 1 } }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const metadata = request.messages[0].providerMetadata
  assert.equal(session.lookup(onlyMaskedKey(metadata, session)), "SECRET_UNION")
  assertNoSecret(request)
})

test("masks secret keys in tool-result json, content entries and the result object", () => {
  // Arrange
  const session = makeSession()
  const jsonRequest = makeResultRequest({ type: "json", value: { SECRET_UNION: 1 } })
  const contentRequest = makeResultRequest({ type: "content", value: [{ type: "text", text: "clean", SECRET_UNION: 1 }] })
  const extraRequest = makeResultRequest({ type: "text", value: "x", SECRET_UNION: 1 })

  // Act
  redactRequest(jsonRequest, makePatterns(), session, noop)
  redactRequest(contentRequest, makePatterns(), session, noop)
  redactRequest(extraRequest, makePatterns(), session, noop)

  // Assert
  const jsonValue = jsonRequest.messages[0].content[0].result.value
  assert.equal(session.lookup(onlyMaskedKey(jsonValue, session)), "SECRET_UNION")
  const entry = contentRequest.messages[0].content[0].result.value[0]
  assert.equal(entry.text, "clean")
  assert.equal(session.lookup(Object.keys(entry).find((k) => k.startsWith("__VG_"))), "SECRET_UNION")
  const result = extraRequest.messages[0].content[0].result
  assert.equal(result.type, "text")
  assert.equal(result.value, "x")
  assert.equal(session.lookup(Object.keys(result).find((k) => k.startsWith("__VG_"))), "SECRET_UNION")
  assertNoSecret(jsonRequest)
  assertNoSecret(contentRequest)
  assertNoSecret(extraRequest)
})

function makeResultRequest(result) {
  return {
    system: [],
    messages: [{ role: "assistant", content: [{ type: "tool-result", id: "call_1", name: "read", result }] }],
  }
}

test("masks an extra string field on a content tool-result wrapper outside value", () => {
  // Arrange
  const session = makeSession()
  const result = { type: "content", value: [{ type: "text", text: "clean" }], extra: "SECRET_UNION" }
  const request = { system: [], messages: [{ role: "tool", content: [{ type: "tool-result", id: "r", name: "b", result }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  assert.equal(JSON.stringify(request).includes("SECRET_"), false)
  const masked = request.messages[0].content[0].result
  assert.equal(masked.type, "content")
  assert.equal(masked.value[0].text, "clean")
  assert.equal(session.lookup(masked.extra), "SECRET_UNION")
})

test("masks an extra secret key on a content tool-result wrapper and keeps the type discriminator", () => {
  // Arrange
  const session = makeSession()
  const result = { type: "content", value: [{ type: "text", text: "clean" }], SECRET_UNION: 1 }
  const request = { system: [], messages: [{ role: "tool", content: [{ type: "tool-result", id: "r", name: "b", result }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  assert.equal(JSON.stringify(request).includes("SECRET_"), false)
  const masked = request.messages[0].content[0].result
  assert.equal(masked.type, "content")
  const maskedKey = Object.keys(masked).find((k) => k.startsWith("__VG_"))
  assert.notEqual(maskedKey, undefined)
  assert.equal(session.lookup(maskedKey), "SECRET_UNION")
})

test("a frozen tool-call input with a key collision keeps exactly one masked key and leaves the original untouched", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = session.getOrCreatePlaceholder("SECRET_UNION", "TEST")
  const frozen = Object.freeze({ SECRET_UNION: 1, [ph]: 2 })
  const request = makeToolCallRequest(frozen)

  // Act
  redactRequest(request, patterns, session, noop)

  // Assert
  assert.equal(JSON.stringify(request).includes("SECRET_"), false)
  const input = request.messages[0].content[0].input
  const keys = Object.keys(input)
  assert.equal(keys.length, 1)
  assert.equal(keys[0].startsWith("__VG_"), true)
  assert.deepEqual(Object.keys(frozen).sort(), ["SECRET_UNION", ph].sort())
  assert.equal(frozen.SECRET_UNION, 1)
  assert.equal(frozen[ph], 2)
})

// Identity keys

test("keeps identity keys verbatim at the part root while their values are scalars", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "assistant", content: [{ type: "text", text: "x", id: "SECRET_UNION", name: "SECRET_UNION" }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const part = request.messages[0].content[0]
  assert.equal(part.type, "text")
  assert.equal(part.id, "SECRET_UNION")
  assert.equal(part.name, "SECRET_UNION")
})

test("masks a container parked under an identity key, since it is payload", () => {
  // Arrange
  const session = makeSession()
  const request = { system: [], messages: [{ role: "assistant", content: [{ type: "text", text: "x", id: { SECRET_UNION: 1 } }] }] }

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const part = request.messages[0].content[0]
  assert.equal(part.type, "text")
  assert.equal(part.text, "x")
  assert.equal(typeof part.id, "object")
  assert.equal(session.lookup(onlyMaskedKey(part.id, session)), "SECRET_UNION")
  assertNoSecret(request)
})

test("masks nested identity-named values and keys: nested names are not exempt", () => {
  // Arrange
  const session = makeSession()
  const request = makeToolCallRequest({ nested: { id: "SECRET_UNION", SECRET_ALPHA: 1 } })

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const nested = request.messages[0].content[0].input.nested
  assert.equal(nested.id.startsWith("__VG_"), true)
  assert.equal(session.lookup(nested.id), "SECRET_UNION")
  const keys = Object.keys(nested)
  assert.equal(keys.length, 2)
  assert.equal(keys.includes("id"), true)
  const maskedKey = keys.find((k) => k !== "id")
  assert.equal(session.lookup(maskedKey), "SECRET_ALPHA")
  assertNoSecret(request)
})

// Frozen and sealed containers

test("masks a secret key of a frozen tool-call input without throwing or mutating the original", () => {
  // Arrange
  const session = makeSession()
  const frozen = Object.freeze({ SECRET_UNION: 1 })
  const request = makeToolCallRequest(frozen)

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  assert.deepEqual(Object.keys(frozen), ["SECRET_UNION"])
  assert.equal(frozen.SECRET_UNION, 1)
  assertNoSecret(request)
})

for (const [name, make] of [
  ["Object.seal", (value) => Object.seal(value)],
  ["Object.preventExtensions", (value) => Object.preventExtensions(value)],
]) {
  test(`masks a secret key of a nested ${name} container and writes the copy back`, () => {
    // Arrange
    const session = makeSession()
    const request = makeToolCallRequest({ a: make({ SECRET_UNION: 1 }) })

    // Act
    redactRequest(request, makePatterns(), session, noop)

    // Assert
    const nested = request.messages[0].content[0].input.a
    assert.equal(session.lookup(onlyMaskedKey(nested, session)), "SECRET_UNION")
    assert.equal(nested[Object.keys(nested)[0]], 1)
    assertNoSecret(request)
  })

  test(`still masks a secret value inside a nested ${name} container`, () => {
    // Arrange
    const session = makeSession()
    const request = makeToolCallRequest({ a: make({ key: "SECRET_UNION" }) })

    // Act
    redactRequest(request, makePatterns(), session, noop)

    // Assert
    const nested = request.messages[0].content[0].input.a
    assert.equal(nested.key.startsWith("__VG_"), true)
    assert.equal(session.lookup(nested.key), "SECRET_UNION")
    assertNoSecret(request)
  })

  test(`masks every reference when the same ${name} object is shared inside one input`, () => {
    // Arrange
    const patterns = makePatterns()
    const session = makeSession()
    const shared = make({ SECRET_UNION: 1 })
    const request = makeToolCallRequest({ first: shared, second: shared, list: [shared] })

    // Act
    redactRequest(request, patterns, session, noop)

    // Assert
    assert.equal(JSON.stringify(request).includes("SECRET_"), false)
    const input = request.messages[0].content[0].input
    // Every position must point at a masked copy, not the original object.
    for (const node of [input.first, input.second, input.list[0]]) {
      assert.notEqual(node, shared)
      const keys = Object.keys(node)
      assert.equal(keys.length, 1)
      assert.equal(keys[0].startsWith("__VG_"), true)
      assert.equal(session.lookup(keys[0]), "SECRET_UNION")
    }
    // The original stays untouched.
    assert.deepEqual(Object.keys(shared), ["SECRET_UNION"])
  })

  test(`masks a secret key of a ${name} container deep inside arrays and objects`, () => {
    // Arrange
    const session = makeSession()
    const request = makeToolCallRequest({ a: { b: [make({ SECRET_UNION: 1 })] } })

    // Act
    redactRequest(request, makePatterns(), session, noop)

    // Assert
    const item = request.messages[0].content[0].input.a.b[0]
    assert.equal(session.lookup(onlyMaskedKey(item, session)), "SECRET_UNION")
    assertNoSecret(request)
  })
}

test("masks every reference when the same frozen object is shared inside one input", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const shared = Object.freeze({ SECRET_UNION: 1 })
  const request = makeToolCallRequest({ first: shared, second: shared, list: [shared] })

  // Act
  redactRequest(request, patterns, session, noop)

  // Assert
  assert.equal(JSON.stringify(request).includes("SECRET_"), false)
  const input = request.messages[0].content[0].input
  for (const node of [input.first, input.second, input.list[0]]) {
    assert.notEqual(node, shared)
    const keys = Object.keys(node)
    assert.equal(keys.length, 1)
    assert.equal(keys[0].startsWith("__VG_"), true)
    assert.equal(session.lookup(keys[0]), "SECRET_UNION")
  }
  assert.deepEqual(Object.keys(shared), ["SECRET_UNION"])
})

test("identity keys keep their name on the part and message roots even when a rule matches the name", () => {
  // Arrange
  const patterns = buildPatternSet({
    keywords: [
      { value: "name", category: "TEST" },
      { value: "role", category: "TEST" },
    ],
    exclude: [],
  })
  const request = {
    system: [],
    messages: [{ role: "assistant", content: [{ type: "text", text: "hello", name: "helper" }], name: "helper" }],
  }

  // Act
  redactRequest(request, patterns, makeSession(), noop)

  // Assert
  const message = request.messages[0]
  assert.equal(message.role, "assistant")
  assert.equal(Object.prototype.hasOwnProperty.call(message, "name"), true)
  const part = message.content[0]
  assert.equal(part.type, "text")
  assert.equal(Object.prototype.hasOwnProperty.call(part, "name"), true)
})

test("a name key in tool-call payload is masked even though the same key is identity at the root", () => {
  // Arrange
  const patterns = buildPatternSet({
    keywords: [{ value: "name", category: "TEST" }],
    exclude: [],
  })
  const session = makeSession()
  const request = makeToolCallRequest({ nested: { name: "helper" } })

  // Act
  redactRequest(request, patterns, session, noop)

  // Assert
  const nested = request.messages[0].content[0].input.nested
  assert.equal(Object.prototype.hasOwnProperty.call(nested, "name"), false)
  const maskedKey = Object.keys(nested).find((k) => k.startsWith("__VG_"))
  assert.notEqual(maskedKey, undefined)
})

test("a rename collision keeps the pre-existing placeholder value on the plain and the frozen path", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()
  const ph = session.getOrCreatePlaceholder("SECRET_UNION", "TEST")
  const plain = { SECRET_UNION: 1, [ph]: 2 }
  const frozen = Object.freeze({ SECRET_UNION: 1, [ph]: 2 })
  const plainRequest = makeToolCallRequest(plain)
  const frozenRequest = makeToolCallRequest(frozen)

  // Act
  redactRequest(plainRequest, patterns, session, noop)
  redactRequest(frozenRequest, patterns, session, noop)

  // Assert
  for (const request of [plainRequest, frozenRequest]) {
    assert.equal(JSON.stringify(request).includes("SECRET_"), false)
    const input = request.messages[0].content[0].input
    assert.deepEqual(Object.keys(input), [ph])
    assert.equal(input[ph], 2)
  }
  assert.deepEqual(Object.keys(frozen).sort(), ["SECRET_UNION", ph].sort())
  assert.equal(frozen.SECRET_UNION, 1)
  assert.equal(frozen[ph], 2)
})

test("an unknown part keeps its identity keys at the root even when a rule matches their names", () => {
  // Arrange
  const patterns = buildPatternSet({
    keywords: [
      { value: "name", category: "TEST" },
      { value: "type", category: "TEST" },
    ],
    exclude: [],
  })
  const request = {
    system: [],
    messages: [{ role: "user", content: [{ type: "future", name: "helper", kind: "x" }] }],
  }

  // Act
  redactRequest(request, patterns, makeSession(), noop)

  // Assert
  const part = request.messages[0].content[0]
  assert.equal(part.type, "future")
  assert.equal(Object.prototype.hasOwnProperty.call(part, "name"), true)
  assert.equal(Object.keys(part).includes("type"), true)
  assert.equal(Object.keys(part).includes("name"), true)
})

test("a name key in an unknown part payload is masked while identity keys at the root stay", () => {
  // Arrange
  const patterns = buildPatternSet({
    keywords: [{ value: "name", category: "TEST" }],
    exclude: [],
  })
  const request = {
    system: [],
    messages: [{ role: "user", content: [{ type: "future", name: "helper", payload: { name: "helper" } }] }],
  }

  // Act
  redactRequest(request, patterns, makeSession(), noop)

  // Assert
  const part = request.messages[0].content[0]
  assert.equal(part.type, "future")
  assert.equal(Object.prototype.hasOwnProperty.call(part, "name"), true)
  assert.equal(Object.prototype.hasOwnProperty.call(part.payload, "name"), false)
  assert.equal(Object.keys(part.payload).some((k) => k.startsWith("__VG_")), true)
})

test("a rename collision on a sealed payload keeps the pre-existing placeholder value", () => {
  // Arrange
  const session = makeSession()
  const ph = session.getOrCreatePlaceholder("SECRET_UNION", "TEST")
  const sealed = Object.seal({ SECRET_UNION: 1, [ph]: 2 })
  const request = makeToolCallRequest(sealed)

  // Act
  redactRequest(request, makePatterns(), session, noop)

  // Assert
  const input = request.messages[0].content[0].input
  const keys = Object.keys(input)
  assert.equal(keys.length, 1)
  assert.equal(keys[0].startsWith("__VG_"), true)
  assert.equal(input[ph], 2)
  assert.equal(JSON.stringify(request).includes("SECRET_"), false)
  assert.deepEqual(Object.keys(sealed), ["SECRET_UNION", ph])
})

test("a sealed content entry with a secret key is masked through the returned copy", () => {
  // Arrange
  const patterns = makePatterns()
  const session = makeSession()

  for (const seal of [Object.seal, Object.preventExtensions]) {
    const entry = seal({ type: "text", text: "v", SECRET_UNION: 1 })
    const request = {
      system: [],
      messages: [
        {
          role: "tool",
          content: [{ type: "tool-result", id: "r", name: "b", result: { type: "content", value: [entry] } }],
        },
      ],
    }

    // Act
    redactRequest(request, patterns, session, noop)

    // Assert
    const out = request.messages[0].content[0].result.value[0]
    assert.equal(JSON.stringify(out).includes("SECRET_"), false)
    assert.equal(out.type, "text")
    assert.equal(out.text, "v")
    const keys = Object.keys(out).filter((k) => k !== "type" && k !== "text")
    assert.equal(keys.length, 1)
    assert.equal(keys[0].startsWith("__VG_"), true)
    assert.equal(session.lookup(keys[0]), "SECRET_UNION")
    // The sealed original is untouched.
    assert.equal(entry.SECRET_UNION, 1)
  }
})

test("a cyclic payload that is copied does not point back at the original", () => {
  // Arrange
  const patterns = makePatterns()

  for (const seal of [Object.seal, Object.preventExtensions, Object.freeze]) {
    const session = makeSession()
    const original = { SECRET_UNION: 1 }
    original.self = original
    const input = seal(original)
    const request = makeToolCallRequest(input)

    // Act
    redactRequest(request, patterns, session, noop)

    // Assert
    const out = request.messages[0].content[0].input
    // The copy points at itself, not at the sealed original.
    assert.equal(out.self, out)
    // The masked key survived and the original key is gone from the copy.
    // `self` is an own key too, so the masked key is found by prefix, not by count.
    const key = Object.keys(out).find((k) => k.startsWith("__VG_"))
    assert.notEqual(key, undefined)
    assert.equal(session.lookup(key), "SECRET_UNION")
    assert.equal(out[key], 1)
    assert.equal(Object.prototype.hasOwnProperty.call(out, "SECRET_UNION"), false)
    // The sealed original is untouched.
    assert.equal(original.SECRET_UNION, 1)
    assert.equal(original.self, original)
    // No plaintext secret is reachable from the result graph.
    const seen = new Set()
    let found = false
    const walk = (node) => {
      if (!node || typeof node !== "object" || seen.has(node) || found) return
      seen.add(node)
      for (const k of Object.keys(node)) {
        if (k.includes("SECRET_")) {
          found = true
          return
        }
        const v = node[k]
        if (typeof v === "string" && v.includes("SECRET_")) {
          found = true
          return
        }
        walk(v)
      }
    }
    walk(out)
    assert.equal(found, false)
  }
})

test("an indirect cycle through a copied container does not reach the original", () => {
  // Arrange
  const patterns = makePatterns()

  for (const seal of [Object.seal, Object.preventExtensions, Object.freeze]) {
    const session = makeSession()
    // `a.b.back = a`: the cycle is not a direct self-reference, so a copy can be
    // reached from a container that was walked in place.
    const original = { SECRET_UNION: 1, inner: {} }
    original.inner.back = original
    const request = makeToolCallRequest(seal(original))

    // Act
    redactRequest(request, patterns, session, noop)

    // Assert
    const out = request.messages[0].content[0].input
    assert.equal(out.inner.back, out)
    assert.equal(Object.prototype.hasOwnProperty.call(out, "SECRET_UNION"), false)
    const key = Object.keys(out).find((k) => k.startsWith("__VG_"))
    assert.notEqual(key, undefined)
    assert.equal(session.lookup(key), "SECRET_UNION")
    // The sealed original keeps its own key. Its nested plain object is the one
    // the walk visited in place (plain containers are mutated by design), so its
    // `back` now points at the masked copy — which is the fix, not a leak.
    assert.equal(original.SECRET_UNION, 1)
    assert.equal(Object.prototype.hasOwnProperty.call(original, "SECRET_UNION"), true)
    const seen = new Set()
    let found = false
    const walk = (node) => {
      if (!node || typeof node !== "object" || seen.has(node) || found) return
      seen.add(node)
      for (const k of Object.keys(node)) {
        if (k.includes("SECRET_")) {
          found = true
          return
        }
        const v = node[k]
        if (typeof v === "string" && v.includes("SECRET_")) {
          found = true
          return
        }
        walk(v)
      }
    }
    walk(out)
    assert.equal(found, false)
  }
})

// Structural field names are never renamed, even when a rule matches the word.

const structurePatterns = () =>
  buildPatternSet({
    keywords: [
      { value: "content", category: "TEST" },
      { value: "text", category: "TEST" },
      { value: "input", category: "TEST" },
      { value: "result", category: "TEST" },
      { value: "value", category: "TEST" },
    ],
    exclude: [],
  })

test("the message body key content is never renamed by a rule", () => {
  // Arrange
  const request = { system: [], messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }

  // Act
  redactRequest(request, structurePatterns(), makeSession(), noop)

  // Assert
  const message = request.messages[0]
  assert.equal(Object.prototype.hasOwnProperty.call(message, "content"), true)
  assert.equal(Array.isArray(message.content), true)
  assert.equal(message.role, "user")
})

test("a known part's main field key is never renamed by a rule, while payload keys are masked", () => {
  // Arrange
  const request = {
    system: [],
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "tool-call", id: "c", name: "b", input: { a: 1, nested: { text: "x" } } }] },
      { role: "tool", content: [{ type: "tool-result", id: "r", name: "b", result: { type: "json", value: { k: 1 } } }] },
    ],
  }

  // Act
  redactRequest(request, structurePatterns(), makeSession(), noop)

  // Assert
  const textPart = request.messages[0].content[0]
  assert.equal(Object.prototype.hasOwnProperty.call(textPart, "text"), true)
  assert.equal(textPart.text, "hello")

  const callPart = request.messages[1].content[0]
  assert.equal(Object.prototype.hasOwnProperty.call(callPart, "input"), true)
  assert.equal(callPart.input.a, 1)
  // Counter-case: a payload key matching the same word is data and is masked.
  const nested = callPart.input.nested
  assert.equal(Object.prototype.hasOwnProperty.call(nested, "text"), false)
  assert.equal(Object.keys(nested).some((k) => k.startsWith("__VG_")), true)

  const resultPart = request.messages[2].content[0]
  assert.equal(Object.prototype.hasOwnProperty.call(resultPart, "result"), true)
})

test("a tool-result value key is never renamed by a rule", () => {
  // Arrange
  const request = makeResultRequest({ type: "json", value: { k: 1 } })

  // Act
  redactRequest(request, structurePatterns(), makeSession(), noop)

  // Assert
  const result = request.messages[0].content[0].result
  assert.equal(Object.prototype.hasOwnProperty.call(result, "value"), true)
  assert.equal(typeof result.value, "object")
  assert.equal(result.value.k, 1)
})

test("the type discriminator of a content tool-result entry keeps its value", () => {
  // Arrange
  const request = makeResultRequest({ type: "content", value: [{ type: "text", text: "v" }] })

  // Act
  redactRequest(request, structurePatterns(), makeSession(), noop)

  // Assert
  const entry = request.messages[0].content[0].result.value[0]
  assert.equal(entry.type, "text")
  assert.equal(entry.text, "v")
})

// Restore symmetry

test("round-trips a masked input with secret keys at top level, nested and in an array", () => {
  // Arrange
  const session = makeSession()
  const makeOriginal = () => ({ SECRET_UNION: 1, nested: { SECRET_ALPHA: "v" }, list: [{ SECRET_BETA: 2 }] })
  const request = makeToolCallRequest(makeOriginal())
  redactRequest(request, makePatterns(), session, noop)
  const masked = request.messages[0].content[0].input
  assertNoSecret(masked)

  // Act
  const restored = restoreToolInput(masked, session)

  // Assert
  assert.deepEqual(restored, makeOriginal())
})

test("restores a masked input that is sealed and frozen without throwing", () => {
  // Arrange
  const session = makeSession()
  const request = makeToolCallRequest({ SECRET_UNION: 1, a: Object.seal({ SECRET_ALPHA: 2 }) })
  redactRequest(request, makePatterns(), session, noop)
  const masked = deepFreeze(request.messages[0].content[0].input)

  // Act
  const restored = restoreToolInput(masked, session)

  // Assert
  assert.deepEqual(restored, { SECRET_UNION: 1, a: { SECRET_ALPHA: 2 } })
  assert.equal(Object.isFrozen(masked), true)
})

test("restoreToolInput returns the same object when nothing needs restoring", () => {
  // Arrange
  const session = makeSession()
  const input = { a: { b: 1 } }

  // Act
  const restored = restoreToolInput(input, session)

  // Assert
  assert.equal(restored, input)
})

test("restores a placeholder key typed in a different case", () => {
  // Arrange
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_UNION", "TEST")
  const retyped = placeholder.toLowerCase()
  assert.notEqual(retyped, placeholder)

  // Act
  const restored = restoreToolInput({ [retyped]: 1 }, session)

  // Assert
  assert.deepEqual(restored, { SECRET_UNION: 1 })
})

// maskKeys unit level

test("maskKeys returns the same object when no key needs masking", () => {
  // Arrange
  const session = makeSession()
  const original = { a: 1 }

  // Act
  const result = maskKeys(original, makePatterns(), session)

  // Assert
  assert.equal(result, original)
})

test("maskKeys keeps a key verbatim when skip returns true and masks it when false", () => {
  // Arrange
  const session = makeSession()
  const patterns = makePatterns()

  // Act
  const kept = maskKeys({ SECRET_UNION: 1, SECRET_ALPHA: 2 }, patterns, session, undefined, "", (key) => key === "SECRET_UNION")
  const masked = maskKeys({ SECRET_UNION: 1 }, patterns, session, undefined, "", () => false)

  // Assert
  assert.equal(kept.SECRET_UNION, 1)
  assert.equal(Object.keys(kept).some((k) => k.startsWith("__VG_")), true)
  assert.equal(Object.keys(kept).includes("SECRET_ALPHA"), false)
  assert.equal(Object.keys(masked).length, 1)
  assert.equal(Object.keys(masked)[0].startsWith("__VG_"), true)
  assert.equal(session.lookup(Object.keys(masked)[0]), "SECRET_UNION")
})

test("maskKeys on a rename collision keeps the masked name and drops the original key", () => {
  // Arrange
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_UNION", "TEST")
  const node = { [placeholder]: "first", SECRET_UNION: "second" }

  // Act
  const result = maskKeys(node, makePatterns(), session)

  // Assert
  assert.equal(Object.keys(result).length, 1)
  assert.equal(result[placeholder], "first")
  assertNoSecret(result)
})

test("maskKeys does not pollute Object.prototype with a __proto__ own key", () => {
  // Arrange
  const session = makeSession()
  const node = JSON.parse('{"__proto__":{"polluted":"yes"},"SECRET_UNION":1}')

  // Act
  const result = maskKeys(node, makePatterns(), session)

  // Assert
  assert.equal(Object.getPrototypeOf(result), Object.prototype)
  assert.equal({}.polluted, undefined)
  assert.equal(Object.prototype.polluted, undefined)
  assertNoSecret(result)
})
