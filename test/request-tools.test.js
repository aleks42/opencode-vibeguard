import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactRequest, restoreToolInput } from "../src/targets.js"

const PLACEHOLDER_RE = /__VG_TEST_[0-9a-f]{12}__/

function makePatterns() {
  return buildPatternSet({
    regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }],
    exclude: [],
  })
}

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100 })
}

function makeTrack() {
  const matches = []
  const track = (source, base) => (match) => matches.push({ source, ...base, ...match })
  return { matches, track }
}

/** Freeze an object graph the way opencode V2 supplies immer-shaped state. */
function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function makeRequest(tools) {
  return {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    system: [],
    messages: [],
    agent: "build",
    tools,
  }
}

test("a tool description in the Record<name, {description, input}> shape is masked and clean text stays", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({
    read: { description: "Reads a file. Token SECRET_DESC is used. Returns text.", input: { type: "object" } },
  })

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.tools.read.description, PLACEHOLDER_RE)
  assert.match(request.tools.read.description, /^Reads a file\. Token __VG_TEST_[0-9a-f]{12}__ is used\. Returns text\.$/)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_DESC/)
})

test("tool names (keys of tools) are preserved verbatim even when a rule matches them", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({
    SECRET_TOOLNAME: { description: "does work", input: { type: "object" } },
  })

  redactRequest(request, makePatterns(), session, track)

  assert.equal(Object.keys(request.tools).length, 1)
  assert.equal(Object.hasOwn(request.tools, "SECRET_TOOLNAME"), true)
  assert.equal(request.tools.SECRET_TOOLNAME.description, "does work")
})

test("JSON Schema properties keys are preserved while description, title, default and enum values are masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({
    run: {
      description: "runs",
      input: {
        type: "object",
        properties: {
          SECRET_ARG: {
            type: "string",
            title: "SECRET_TITLE",
            description: "argument SECRET_ARGDESC",
            default: "SECRET_DEF",
            enum: ["SECRET_E1", "ok"],
          },
        },
      },
    },
  })

  redactRequest(request, makePatterns(), session, track)

  const prop = request.tools.run.input.properties
  assert.deepEqual(Object.keys(prop), ["SECRET_ARG"])
  assert.match(prop.SECRET_ARG.title, PLACEHOLDER_RE)
  assert.match(prop.SECRET_ARG.description, PLACEHOLDER_RE)
  assert.match(prop.SECRET_ARG.default, PLACEHOLDER_RE)
  assert.match(prop.SECRET_ARG.enum[0], PLACEHOLDER_RE)
  assert.equal(prop.SECRET_ARG.enum[1], "ok")
  // The property name is a contract with the model and is preserved on purpose,
  // so the leak check covers the schema values only.
  assert.doesNotMatch(JSON.stringify(prop.SECRET_ARG), /SECRET_(TITLE|ARGDESC|DEF|E1)/)
})

test("required entries are left untouched and stay consistent with the preserved properties keys", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({
    run: {
      description: "runs",
      input: {
        type: "object",
        properties: { SECRET_ARG: { type: "string" } },
        required: ["SECRET_ARG"],
      },
    },
  })

  redactRequest(request, makePatterns(), session, track)

  const schema = request.tools.run.input
  assert.deepEqual(schema.required, ["SECRET_ARG"])
  assert.equal(Object.hasOwn(schema.properties, schema.required[0]), true)
})

test("schema structure values (pattern, format, $ref, $id, required, dependentRequired) are deliberately not masked because masking them would break the tool", () => {
  // Tradeoff, decided on purpose: structure wins over masking here. These values
  // are JSON Schema structure, not free text. A masked `pattern` stops constraining
  // what it was written to constrain, a masked `$ref` stops resolving, a masked
  // `format` stops being a format. Precision over recall: the same choice the repo
  // makes for `ipv4`/`ipv6`, where a wrong mask corrupts the output more than a
  // missed secret does. A secret written into structure is the accepted cost.
  const session = makeSession()
  const { track } = makeTrack()
  const dependentRequired = { SECRET_A: ["SECRET_B"] }
  const request = makeRequest({
    run: {
      description: "runs",
      input: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $id: "SECRET_ID",
        type: "object",
        dependentRequired,
        properties: {
          ref: { $ref: "#/$defs/SECRET_ITEM" },
          mail: { type: "string", format: "email", pattern: "^SECRET_[A-Z]+$" },
        },
      },
    },
  })

  redactRequest(request, makePatterns(), session, track)

  const schema = request.tools.run.input
  assert.deepEqual(schema.dependentRequired, { SECRET_A: ["SECRET_B"] })
  assert.equal(schema.properties.ref.$ref, "#/$defs/SECRET_ITEM")
  assert.equal(schema.properties.mail.type, "string")
  assert.equal(schema.properties.mail.format, "email")
  assert.equal(schema.properties.mail.pattern, "^SECRET_[A-Z]+$")
  assert.equal(schema.$id, "SECRET_ID")
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
})

test("a description nested inside properties.x.items is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({
    batch: {
      description: "batch",
      input: {
        type: "object",
        properties: {
          x: { type: "array", items: { type: "object", description: "item SECRET_ITEMDESC" } },
        },
      },
    },
  })

  redactRequest(request, makePatterns(), session, track)

  const items = request.tools.batch.input.properties.x.items
  assert.equal(items.type, "object")
  assert.match(items.description, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_ITEMDESC/)
})

test("frozen tools do not throw and the masked copy keeps tool names and schema property names", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const tools = deepFreeze({
    SECRET_FROZENTOOL: {
      description: "frozen SECRET_FROZDESC",
      input: { type: "object", properties: { SECRET_FROZARG: { type: "string", description: "arg" } } },
    },
  })
  const request = makeRequest(tools)

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.equal(Object.hasOwn(request.tools, "SECRET_FROZENTOOL"), true)
  const tool = request.tools.SECRET_FROZENTOOL
  assert.match(tool.description, PLACEHOLDER_RE)
  assert.deepEqual(Object.keys(tool.input.properties), ["SECRET_FROZARG"])
  assert.equal(tool.input.properties.SECRET_FROZARG.description, "arg")
  assert.equal(tools.SECRET_FROZENTOOL.description, "frozen SECRET_FROZDESC")
})

test("tools containing a class instance descriptor is masked without leaking", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class Desc {
    constructor(d) {
      this.description = d
    }
  }
  const request = makeRequest({ calc: new Desc("class SECRET_CLASSDESC") })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.match(request.tools.calc.description, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_CLASSDESC/)
})

test("tools carrying its own non-enumerable toJSON that returns a secret does not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const tools = { calc: { description: "clean" } }
  Object.defineProperty(tools, "toJSON", {
    value: () => ({ leaked: "SECRET_TOOLS_HOOK" }),
    enumerable: false,
    configurable: true,
  })
  const request = makeRequest(tools)

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_TOOLS_HOOK/)
})

test("a nested options.tools is not the tool catalogue and its keys are masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest(undefined)
  request.options = { tools: { SECRET_OPTKEY: "value" } }

  redactRequest(request, makePatterns(), session, track)

  const keys = Object.keys(request.options.tools)
  assert.equal(keys.length, 1)
  assert.match(keys[0], PLACEHOLDER_RE)
  assert.equal(request.options.tools[keys[0]], "value")
  assert.doesNotMatch(JSON.stringify(request), /SECRET_OPTKEY/)
})

test("tools set to null, undefined, a number or an empty string is left untouched and does not throw", () => {
  const session = makeSession()
  const { track } = makeTrack()

  for (const value of [null, undefined, 42, ""]) {
    const request = makeRequest(value)
    assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))
    assert.equal(request.tools, value)
  }
})

test("a request whose tools contain no secret keeps the identity of tools and of its descriptors", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const descriptor = { description: "clean description", input: { type: "object", properties: { path: { type: "string" } } } }
  const tools = { read: descriptor }
  const request = makeRequest(tools)

  redactRequest(request, makePatterns(), session, track)

  assert.equal(request.tools, tools)
  assert.equal(request.tools.read, descriptor)
  assert.equal(request.tools.read.description, "clean description")
})

test("options.parent = request cycle: no throw, routing fields stay exact and tool descriptions are masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({ read: { description: "reads SECRET_CYCLEDESC", input: { type: "object" } } })
  request.options = { parent: request, token: "SECRET_CYCLEOPT" }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.equal(request.sessionID, "s")
  assert.deepEqual(request.model, { providerID: "p", id: "m" })
  assert.match(request.tools.read.description, PLACEHOLDER_RE)
  assert.match(request.options.token, PLACEHOLDER_RE)
})

test("a placeholder masked in a tool schema enum or default round-trips back to the original", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = makeRequest({
    run: {
      description: "runs",
      input: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["SECRET_ENUMVAL", "ok"], default: "SECRET_DEFVAL" },
        },
      },
    },
  })

  redactRequest(request, makePatterns(), session, track)

  const mode = request.tools.run.input.properties.mode
  assert.match(mode.enum[0], PLACEHOLDER_RE)
  assert.match(mode.default, PLACEHOLDER_RE)

  const restoredEnum = restoreToolInput({ value: mode.enum[0] }, session)
  const restoredDefault = restoreToolInput({ value: mode.default }, session)
  assert.equal(restoredEnum.value, "SECRET_ENUMVAL")
  assert.equal(restoredDefault.value, "SECRET_DEFVAL")
})

test("tools is still masked when the request root itself is frozen", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const tools = { read: { description: "reads SECRET_FROZROOT", input: { type: "object" } } }
  const request = Object.freeze({
    sessionID: "ses_root_frozen",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    agent: "build",
    tools,
  })

  // The root cannot be written, so the hook degrades silently instead of throwing.
  // The tools object itself is mutable and is masked in place.
  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.equal(request.sessionID, "ses_root_frozen")
  assert.match(tools.read.description, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(tools), /SECRET_FROZROOT/)
})

function makeDataKeywordSchema() {
  // Every data keyword carries a SECRET_ in its object KEYS and its VALUES. The
  // structural keyword names (type/format/$ref) are used as data inside them.
  // The genuine structure outside the data keywords (type, required, real_arg,
  // real.format, real.pattern) must survive.
  return {
    type: "object",
    required: ["real_arg"],
    properties: {
      real_arg: { type: "string" },
      p: {
        type: "object",
        default: { SECRET_KEY: 1, type: "SECRET_DEF" },
        const: { SECRET_CKEY: 1 },
        examples: [{ SECRET_EKEY: 1, format: "SECRET_FMT" }],
        enum: [{ SECRET_ENUMKEY: 1, $ref: "SECRET_REF" }],
      },
      real: { type: "string", format: "date", pattern: "^x$" },
    },
  }
}

test("structural keyword names used as data inside default/const/examples/enum are masked on both the writable and the frozen path", () => {
  // Regression: inside a data-valued keyword the structural-value exemption was not
  // turned off, so a secret used as a value of a keyword name was left on the
  // writable path (the frozen path was already correct). Object keys inside the
  // same keywords are payload too and must be masked.
  const writable = makeRequest({ run: { description: "runs", input: makeDataKeywordSchema() } })
  const frozen = makeRequest(deepFreeze({ run: { description: "runs", input: makeDataKeywordSchema() } }))

  for (const [label, request] of [["writable", writable], ["frozen", frozen]]) {
    const session = makeSession()
    const { track } = makeTrack()

    assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track), label)

    // Real leak check: every SECRET_ in the property subtree is data, keys and values alike.
    const p = request.tools.run.input.properties.p
    assert.doesNotMatch(JSON.stringify(p), /SECRET_/, label)
    assert.doesNotMatch(JSON.stringify(request.tools.run.input.properties), /SECRET_/, label)

    // Data keywords hold placeholders, both as keys and as values.
    assert.match(JSON.stringify(p.default), PLACEHOLDER_RE, label)
    assert.equal(Object.keys(p.default).length, 2, label)
    assert.equal(Object.keys(p.const).length, 1, label)
    assert.equal(Object.keys(p.examples[0]).length, 2, label)
    assert.equal(Object.keys(p.enum[0]).length, 2, label)
    assert.match(Object.keys(p.const)[0], PLACEHOLDER_RE, label)

    // Structure outside the data keywords is untouched.
    assert.equal(request.tools.run.input.type, "object", label)
    assert.deepEqual(request.tools.run.input.required, ["real_arg"], label)
    assert.equal(Object.hasOwn(request.tools.run.input.properties, "real_arg"), true, label)
    assert.equal(request.tools.run.input.properties.real.type, "string", label)
    assert.equal(request.tools.run.input.properties.real.format, "date", label)
    assert.equal(request.tools.run.input.properties.real.pattern, "^x$", label)
  }
})

test("a frozen tool catalogue reached through a frozen options.parent cycle does not leak", () => {
  // The cycle is reached through a frozen options holder, and the catalogue is frozen
  // too. JSON.stringify is not called on the request (it is circular and would throw).
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    sessionID: "ses_cycle_frozen",
    model: { providerID: "p", id: "m" },
    system: [],
    messages: [],
    agent: "build",
  }
  request.tools = deepFreeze({
    read: { description: "reads SECRET_CYCLE_TOOL", input: { type: "object", properties: { path: { type: "string" } } } },
  })
  request.options = Object.freeze({ parent: request })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request.tools), /SECRET_CYCLE_TOOL/)
  const viaParent = request.options.parent.tools
  assert.doesNotMatch(JSON.stringify(viaParent), /SECRET_CYCLE_TOOL/)
  assert.match(viaParent.read.description, PLACEHOLDER_RE)
  assert.equal(request.sessionID, "ses_cycle_frozen")
  assert.deepEqual(request.model, { providerID: "p", id: "m" })
})

test("a tool named after a data keyword keeps its schema names and a malformed string descriptor is still masked", () => {
  // A tool called `example`/`enum` is a tool name, not a data keyword: depth gates
  // keep its schema property names byte-exact while its description is masked.
  const session = makeSession()
  const { track } = makeTrack()
  const named = makeRequest({
    example: {
      description: "SECRET_DESC",
      input: { type: "object", properties: { SECRET_ARG: { type: "string" } } },
    },
    enum: {
      description: "SECRET_DESC2",
      input: { type: "object", properties: { SECRET_ARG2: { type: "string" } } },
    },
  })

  redactRequest(named, makePatterns(), session, track)

  assert.equal(Object.hasOwn(named.tools.example.input.properties, "SECRET_ARG"), true)
  assert.equal(Object.hasOwn(named.tools.enum.input.properties, "SECRET_ARG2"), true)
  assert.match(named.tools.example.description, PLACEHOLDER_RE)
  assert.match(named.tools.enum.description, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(named.tools), /SECRET_DESC/)

  // Malformed catalogue entries: a string `type` and an array `required` at the
  // catalogue root are descriptors, not schema keywords, so they must be masked.
  const malformed = makeRequest({ type: "SECRET_DESC", required: ["SECRET_A"] })

  redactRequest(malformed, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(malformed.tools), /SECRET_/)
})
