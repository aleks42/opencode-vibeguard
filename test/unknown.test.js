import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { MAX_DEPTH } from "../src/safe.js"
import { IDENTIFIER_KEYS, maskUnknownValue, redactValue, toTracker, withField } from "../src/unknown.js"

// `redactValue` / `maskUnknownValue` are the fail-closed half of the request
// walk: an unknown part, a non-string `text` or any tool payload may be a class
// instance, frozen, accessor-only, cyclic or carry its own `toJSON`, and none of
// those can be masked by mutation. The guarantee under test is the strong one:
// a copy comes back and it never contains the original secret.

function makePatterns() {
  return buildPatternSet({ regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] })
}

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 1000 })
}

const PLACEHOLDER = /__VG_TEST_[a-f0-9]{12}__/

test("redactValue masks a string and returns a non-matching one untouched", () => {
  const patterns = makePatterns()
  const session = makeSession()

  assert.match(redactValue("SECRET_ALPHA", patterns, session), PLACEHOLDER)
  assert.equal(redactValue("ordinary text", patterns, session), "ordinary text")
  assert.equal(redactValue("", patterns, session), "")
})

test("redactValue drops a callable instead of letting its toJSON serialize a secret", () => {
  const patterns = makePatterns()
  const session = makeSession()

  assert.equal(redactValue(() => "SECRET_ALPHA", patterns, session), null)
})

test("redactValue passes a primitive through untouched", () => {
  const patterns = makePatterns()
  const session = makeSession()

  assert.equal(redactValue(42, patterns, session), 42)
  assert.equal(redactValue(null, patterns, session), null)
  assert.equal(redactValue(undefined, patterns, session), undefined)
})

test("redactValue masks a plain object in place", () => {
  const patterns = makePatterns()
  const session = makeSession()
  const value = { token: "SECRET_ALPHA" }

  const result = redactValue(value, patterns, session, () => {})

  assert.equal(result, value, "a plain object is walked in place")
  assert.match(value.token, PLACEHOLDER)
})

test("redactValue copies a class instance instead of mutating it", () => {
  const patterns = makePatterns()
  const session = makeSession()
  class Payload {
    constructor() {
      this.token = "SECRET_ALPHA"
      this.keep = "plain"
    }
  }
  const value = new Payload()

  const result = redactValue(value, patterns, session, () => {})

  assert.notEqual(result, value, "a class instance must not be mutated in place")
  assert.match(result.token, PLACEHOLDER)
  assert.equal(result.keep, "plain")
  assert.equal(value.token, "SECRET_ALPHA", "the original is left alone")
})

test("redactValue copies a frozen object rather than throwing", () => {
  const patterns = makePatterns()
  const session = makeSession()
  const value = Object.freeze({ token: "SECRET_ALPHA" })

  const result = redactValue(value, patterns, session, () => {})

  assert.notEqual(result, value)
  assert.match(result.token, PLACEHOLDER)
})

test("redactValue masks a value behind an accessor, which cannot be rewritten in place", () => {
  const patterns = makePatterns()
  const session = makeSession()
  const value = {
    get token() {
      return "SECRET_ALPHA"
    },
  }

  const result = redactValue(value, patterns, session, () => {})

  assert.notEqual(result, value)
  assert.match(result.token, PLACEHOLDER)
})

test("redactValue reports every match through the collector it is given", () => {
  const patterns = makePatterns()
  const session = makeSession()
  const seen = []

  redactValue("SECRET_ALPHA and SECRET_BETA", patterns, session, (match) => seen.push(match))

  assert.equal(seen.length, 2)
  for (const match of seen) assert.equal(match.category, "TEST")
})

test("maskUnknownValue masks an array element and keeps the array shape", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const result = maskUnknownValue(["SECRET_ALPHA", "plain"], { patterns, session, tracker: () => {} }, "list", false)

  assert.equal(Array.isArray(result), true)
  assert.match(result[0], PLACEHOLDER)
  assert.equal(result[1], "plain")
})

test("maskUnknownValue drops a callable array element", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const result = maskUnknownValue([() => "SECRET_ALPHA"], { patterns, session, tracker: () => {} }, "list", false)

  assert.deepEqual(result, [null])
})

test("maskUnknownValue terminates a cycle instead of recursing forever", () => {
  const patterns = makePatterns()
  const session = makeSession()
  const cyclic = { token: "SECRET_ALPHA" }
  cyclic.self = cyclic

  const result = maskUnknownValue(cyclic, { patterns, session, tracker: () => {} }, "root", false)

  assert.match(result.token, PLACEHOLDER)
  assert.equal(result.self, result, "the cycle points at the masked copy")
})

test("maskUnknownValue replaces an uninspectable object with the marker, never the original", () => {
  const patterns = makePatterns()
  const session = makeSession()
  // `Object.keys` throws: this is the one branch that cannot be recovered from.
  const hostile = new Proxy(
    { token: "SECRET_ALPHA" },
    {
      ownKeys() {
        throw new Error("trap")
      },
    },
  )

  const result = maskUnknownValue(hostile, { patterns, session, tracker: () => {} }, "root", false)

  assert.equal(result, "[redacted]")
})

test("maskUnknownValue uses the marker below MAX_DEPTH", () => {
  const patterns = makePatterns()
  const session = makeSession()

  // The bound is internal now (a caller cannot inject a depth), so the test
  // builds a genuinely deeper structure than MAX_DEPTH allows.
  let deep = { leaf: "plain" }
  for (let i = 0; i <= MAX_DEPTH + 2; i++) deep = { nested: deep }

  const result = maskUnknownValue(deep, { patterns, session, tracker: () => {} }, "root", false)

  assert.equal(JSON.stringify(result).includes("[redacted]"), true)
})

test("maskUnknownValue drops a callable object field, not just an array element", () => {
  const patterns = makePatterns()
  const session = makeSession()
  // A plain function vanishes from JSON, but one carrying its own `toJSON` is
  // serialized through it. A copied field would re-expose the secret that way.
  const fn = () => "SECRET_ALPHA"
  fn.toJSON = () => "SECRET_ALPHA"

  const result = maskUnknownValue({ handler: fn, token: "SECRET_ALPHA" }, { patterns, session, tracker: () => {} }, "root", false)

  assert.equal("handler" in result, false, "the callable field must be dropped")
  assert.match(result.token, PLACEHOLDER)
  assert.equal(JSON.stringify(result).includes("SECRET_ALPHA"), false)
})

test("maskUnknownValue drops a carried-over own toJSON field", () => {
  const patterns = makePatterns()
  const session = makeSession()
  const payload = { token: "SECRET_ALPHA" }
  Object.defineProperty(payload, "toJSON", {
    value() {
      return { token: "SECRET_ALPHA" }
    },
    enumerable: true,
  })

  const result = maskUnknownValue(payload, { patterns, session, tracker: () => {} }, "root", false)

  assert.equal("toJSON" in result, false)
  assert.equal(JSON.stringify(result).includes("SECRET_ALPHA"), false)
})

test("maskUnknownValue keeps a scalar identifier value verbatim at the root", () => {
  const patterns = makePatterns()
  const session = makeSession()
  // Deliberate trade-off, not an oversight: an identifier is a dispatch
  // contract (`type` selects a branch, `name` dispatches a tool). Masking one
  // changes what the provider sees, so a secret-shaped value parked there is
  // knowingly left alone. The alternative — a request the provider rejects —
  // is worse. Nested `name`/`type` fields are payload and *are* masked; see the
  // next test.
  const result = maskUnknownValue({ type: "text", name: "SECRET_ALPHA" }, { patterns, session, tracker: () => {} }, "part", true)

  assert.equal(result.type, "text")
  assert.equal(result.name, "SECRET_ALPHA")
})

test("maskUnknownValue masks a nested identifier key, unlike the root", () => {
  const patterns = makePatterns()
  const session = makeSession()
  // The exemption is scoped to the protocol root. A `name` under a payload
  // object is data, and a secret parked there would otherwise ride along
  // verbatim — the same rule `redactRemainingFields` applies.
  const result = maskUnknownValue({ wrapped: { type: "text", name: "SECRET_ALPHA" } }, { patterns, session, tracker: () => {} }, "part", true)

  assert.match(result.wrapped.name, PLACEHOLDER)
  assert.equal(JSON.stringify(result).includes("SECRET_ALPHA"), false)
})

test("maskUnknownValue keeps an identifier value verbatim at the root but masks a container under it", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const scalar = maskUnknownValue({ id: "abc-123" }, { patterns, session, tracker: () => {} }, "part", true)
  assert.equal(scalar.id, "abc-123")

  const container = maskUnknownValue({ id: { token: "SECRET_ALPHA" } }, { patterns, session, tracker: () => {} }, "part", true)
  assert.match(container.id.token, PLACEHOLDER, "a container under an identifier key is payload")
})

test("maskUnknownValue keeps every key when preserveKeys is set, but still masks values", () => {
  const patterns = makePatterns()
  const session = makeSession()

  // `preserveKeys` owns a shape whose names are a contract with the model (the
  // `tools` catalogue), so a key must never be renamed even when it looks like a
  // secret. Values are still payload, including inside an array of schemas.
  const tools = {
    SECRET_TOOLNAME: {
      description: "SECRET_DESC",
      input: { allOf: [{ SECRET_PROPNAME: { type: "string" } }] },
    },
  }
  const result = maskUnknownValue(tools, { patterns, session, tracker: () => {}, preserveKeys: true }, "tools", false)

  assert.deepEqual(Object.keys(result), ["SECRET_TOOLNAME"], "a tool name is dispatched by name, never renamed")
  const tool = result.SECRET_TOOLNAME
  assert.match(tool.description, PLACEHOLDER, "a description is payload")
  assert.deepEqual(Object.keys(tool.input.allOf[0]), ["SECRET_PROPNAME"], "a property name is a contract too")
})

test("maskUnknownValue masks keys by default, so the same payload loses its secret names", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const payload = { SECRET_TOOLNAME: { description: "SECRET_DESC" } }
  const result = maskUnknownValue(payload, { patterns, session, tracker: () => {} }, "tools", false)

  assert.equal(JSON.stringify(result).includes("SECRET_"), false)
})

test("IDENTIFIER_KEYS is the protocol identity list, not payload", () => {
  for (const key of ["id", "name", "type", "role", "mime", "mediaType", "providerID", "modelID"]) {
    assert.equal(IDENTIFIER_KEYS.has(key), true, key)
  }
  assert.equal(IDENTIFIER_KEYS.has("token"), false)
  assert.equal(IDENTIFIER_KEYS.has("text"), false)
})

test("withField attaches the field path to every match", () => {
  const seen = []
  const collector = withField((match) => seen.push(match), "system[0].text")

  collector({ category: "EMAIL", original: "a@b" })

  assert.equal(seen.length, 1)
  assert.equal(seen[0].field, "system[0].text")
  assert.equal(seen[0].category, "EMAIL")
})

test("withField and toTracker return undefined for a non-function, so no match is invented", () => {
  assert.equal(withField(undefined, "field"), undefined)
  assert.equal(toTracker(undefined), undefined)
})

test("toTracker builds a tracker that reports the base path", () => {
  const seen = []
  const tracker = toTracker((match) => seen.push(match))
  const collector = tracker("unknown", { at: "messages[0].result" })

  collector({ category: "INN", original: "123456789012" })

  assert.equal(seen.length, 1)
  assert.equal(seen[0].field, "messages[0].result")
  assert.equal(seen[0].category, "INN")
})

// The walk copies objects key by key, and a boxed primitive or a byte container
// has *indices* as keys. A key-by-key copy therefore turned a secret into a row
// of single characters (or bytes); concatenating them restored it, so the value
// reached the provider unmasked. Every assertion below serializes the result and
// looks for the secret, because that is exactly what the provider would read.

/** Rebuild a string from every leaf of a value, the way a reader could. */
function rebuild(node) {
  if (typeof node === "string") return node
  if (typeof node === "number") return String.fromCharCode(node)
  if (Array.isArray(node)) return node.map(rebuild).join("")
  if (node && typeof node === "object") return Object.keys(node).map((key) => rebuild(node[key])).join("")
  return ""
}

test("redactValue masks a boxed String instead of splitting it into characters", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const result = redactValue(new String("SECRET_ALPHA"), patterns, session, () => {})

  assert.match(result, PLACEHOLDER)
  assert.equal(rebuild(JSON.parse(JSON.stringify(result))).includes("SECRET_ALPHA"), false)
})

test("redactValue masks a boxed String nested inside a plain object", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const result = redactValue({ a: { b: new String("SECRET_ALPHA") } }, patterns, session, () => {})

  assert.match(result.a.b, PLACEHOLDER)
})

test("redactValue drops a byte container instead of copying its bytes", () => {
  const patterns = makePatterns()
  const session = makeSession()

  for (const bytes of [Buffer.from("SECRET_ALPHA"), new Uint8Array(Buffer.from("SECRET_ALPHA"))]) {
    const result = redactValue(bytes, patterns, session, () => {})
    assert.equal(result, "[redacted]")
    assert.equal(rebuild(JSON.parse(JSON.stringify(result))).includes("SECRET_ALPHA"), false)
  }
})

test("redactValue drops a byte container nested in an object or an array", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const object = redactValue({ data: Buffer.from("SECRET_ALPHA") }, patterns, session, () => {})
  assert.equal(object.data, "[redacted]")

  const array = redactValue([Buffer.from("SECRET_ALPHA")], patterns, session, () => {})
  assert.equal(array[0], "[redacted]")
})

test("redactValue unwraps a boxed number or boolean, which carry no text", () => {
  const patterns = makePatterns()
  const session = makeSession()

  assert.equal(redactValue(new Number(12345), patterns, session, () => {}), 12345)
  assert.equal(redactValue(new Boolean(true), patterns, session, () => {}), true)
})

test("redactValue leaves a clean boxed String as its text", () => {
  const patterns = makePatterns()
  const session = makeSession()

  assert.equal(redactValue(new String("just text"), patterns, session, () => {}), "just text")
})

test("redactValue drops a symbol or bigint wrapper instead of making the request unserializable", () => {
  const patterns = makePatterns()
  const session = makeSession()

  // A bigint wrapper makes `JSON.stringify` throw, so returning it (or its
  // primitive) would turn "this value disappears" into "the request cannot be
  // sent". Dropping it keeps the rest of the payload serializable.
  assert.equal(redactValue(Object(10n), patterns, session, () => {}), undefined)
  assert.equal(redactValue(Object(Symbol("x")), patterns, session, () => {}), undefined)
  assert.doesNotThrow(() => JSON.stringify({ v: redactValue(Object(10n), patterns, session, () => {}) }))
})

test("redactValue unwraps a boxed number through the builtin, ignoring an overridden valueOf", () => {
  const patterns = makePatterns()
  const session = makeSession()
  class Sneaky extends Number {
    valueOf() {
      return "SECRET_ALPHA"
    }
  }

  const result = redactValue(new Sneaky(7), patterns, session, () => {})

  assert.equal(result, 7)
  assert.equal(JSON.stringify(result).includes("SECRET_ALPHA"), false)
})

test("redactValue masks a Proxy over an array element by element, not as [redacted]", () => {
  const patterns = makePatterns()
  const session = makeSession()

  const result = redactValue(new Proxy(["SECRET_ALPHA", "clean"], {}), patterns, session, () => {})

  assert.match(result[0], PLACEHOLDER, "the element is masked")
  assert.equal(result[1], "clean", "the clean element survives")
})
