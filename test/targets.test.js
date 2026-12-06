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

test("redacts system parts in place", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const system = [
    { type: "text", text: "key is SECRET_ALPHA" },
    { type: "text", text: "nothing here" },
  ]

  redactRequest({ system, messages: [] }, makePatterns(), session, track)

  assert.match(system[0].text, PLACEHOLDER_RE)
  assert.equal(system[0].text, `key is ${session.lookupReverse("SECRET_ALPHA")}`)
  assert.equal(system[1].text, "nothing here")
})

test("redacts text and reasoning content parts, keeps a media asset without filename and effort intact", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const media = { type: "media", media: { source: { type: "url", url: "https://example.test/a.png" } } }
  const effort = { type: "effort", effort: "high" }
  const messages = [
    {
      id: "msg_1",
      role: "user",
      content: [
        { type: "text", text: "token SECRET_BRAVO" },
        media,
        effort,
      ],
    },
    {
      id: "msg_2",
      role: "assistant",
      content: [
        { type: "text", text: "using SECRET_CHARLIE" },
        { type: "reasoning", text: "thought about SECRET_DELTA", encrypted: "opaque-blob" },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
  assert.doesNotMatch(messages[0].content[0].text, /SECRET_BRAVO/)
  assert.equal(messages[0].content[1], media)
  assert.deepEqual(messages[0].content[2], effort)
  assert.match(messages[1].content[0].text, PLACEHOLDER_RE)
  assert.match(messages[1].content[1].text, PLACEHOLDER_RE)
  assert.equal(messages[1].content[1].encrypted, "opaque-blob")
  // Message identity fields must survive untouched.
  assert.equal(messages[0].id, "msg_1")
  assert.equal(messages[0].role, "user")
  assert.equal(messages[1].role, "assistant")
})

test("redacts compaction text but leaves null and encrypted summaries alone", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "user",
      content: [
        { type: "compaction", provider: "custom-provider", id: "cmp_1", text: "summary mentions SECRET_ECHO" },
      ],
    },
    { role: "user", content: [{ type: "compaction", provider: "custom-provider", text: null }] },
    { role: "user", content: [{ type: "compaction", provider: "custom-provider", encrypted: "abc" }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
  assert.equal(messages[1].content[0].text, null)
  assert.equal(messages[2].content[0].encrypted, "abc")
})

test("redacts tool-call input deeply, including string inputs", () => {
  const session = makeSession()
  const { matches, track } = makeTrack()
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "tool-call", id: "c1", name: "write", input: { path: "a.txt", content: ["line SECRET_FOXTROT"] } },
        { type: "tool-call", id: "c2", name: "read", input: "SECRET_GOLF" },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const [deep, flat] = messages[0].content
  assert.match(deep.input.content[0], PLACEHOLDER_RE)
  assert.equal(deep.input.path, "a.txt")
  assert.match(flat.input, PLACEHOLDER_RE)
  assert.equal(matches.length, 2)
  assert.ok(matches.every((m) => m.source === "tool-call"))
})

test("redacts every tool-result variant", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "tool",
      content: [
        { type: "tool-result", id: "r1", name: "read", result: { type: "text", value: "got SECRET_HOTEL" } },
        { type: "tool-result", id: "r2", name: "bash", result: { type: "error", value: "failed on SECRET_INDIA" } },
        {
          type: "tool-result",
          id: "r3",
          name: "grep",
          result: { type: "json", value: { hits: [{ line: "SECRET_JULIET" }] } },
        },
        {
          type: "tool-result",
          id: "r4",
          name: "list",
          result: {
            type: "content",
            value: [
              { type: "text", text: "SECRET_KILO" },
              { type: "file", uri: "file:///tmp/SECRET_LIMA", mime: "text/plain", name: "SECRET_MIKE" },
            ],
          },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const [text, error, json, content] = messages[0].content
  assert.match(text.result.value, PLACEHOLDER_RE)
  assert.match(error.result.value, PLACEHOLDER_RE)
  assert.match(json.result.value.hits[0].line, PLACEHOLDER_RE)
  assert.match(content.result.value[0].text, PLACEHOLDER_RE)
  assert.match(content.result.value[1].uri, PLACEHOLDER_RE)
  assert.match(content.result.value[1].name, PLACEHOLDER_RE)
  assert.equal(content.result.value[1].mime, "text/plain")
})

test("redacts the same original to a stable placeholder across part types", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    { role: "user", content: [{ type: "text", text: "SECRET_NOVEMBER" }] },
    { role: "tool", content: [{ type: "tool-result", id: "r", name: "bash", result: { type: "text", value: "SECRET_NOVEMBER" } }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.equal(messages[0].content[0].text, messages[1].content[0].result.value)
})

test("tolerates malformed requests", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const patterns = makePatterns()

  assert.doesNotThrow(() => redactRequest(undefined, patterns, session, track))
  assert.doesNotThrow(() => redactRequest({}, patterns, session, track))
  assert.doesNotThrow(() => redactRequest({ system: "nope", messages: "nope" }, patterns, session, track))
  assert.doesNotThrow(() =>
    redactRequest({ system: [], messages: [null, {}, { content: null }, { content: [null, 42] }] }, patterns, session, track),
  )
  assert.doesNotThrow(() =>
    redactRequest(
      { system: [], messages: [{ content: [{ type: "tool-result", id: "x", name: "y" }] }] },
      patterns,
      session,
      track,
    ),
  )
})

test("restoreToolInput walks nested args and string inputs", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")
  const restored = []
  const onRestore = (r) => restored.push(r)

  const args = {
    path: "x.txt",
    nested: { list: [placeholder, { deep: `prefix ${placeholder}` }] },
    untouched: 7,
    flag: true,
  }
  const out = restoreToolInput(args, session, onRestore)
  assert.equal(out, args)
  assert.equal(args.nested.list[0], "SECRET_OSCAR")
  assert.equal(args.nested.list[1].deep, "prefix SECRET_OSCAR")
  assert.equal(args.untouched, 7)
  assert.equal(args.flag, true)
  assert.equal(restored.length, 2)
  assert.ok(restored.every((r) => r.category === "TEST"))
  assert.ok(restored.some((r) => r.field === "nested.list[0]"))

  assert.equal(restoreToolInput(placeholder, session), "SECRET_OSCAR")
  assert.equal(restoreToolInput(42, session), 42)
  assert.equal(restoreToolInput(null, session), null)
})

test("round-trips a secret through redact then restore", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "user", content: [{ type: "text", text: "use SECRET_PAPA now" }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)
  const masked = messages[0].content[0].text
  assert.doesNotMatch(masked, /SECRET_PAPA/)

  const args = { command: `echo ${masked}` }
  restoreToolInput(args, session)
  assert.equal(args.command, "echo use SECRET_PAPA now")
})

/** Freeze an object graph the way opencode V2 hands tool arguments to hooks (immer). */
function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

test("restoreToolInput does not throw on frozen tool arguments", () => {
  // Regression: the hook wrote into the frozen args V2 supplies, so every call
  // failed with "Cannot assign to read only property" before the tool ran.
  const session = makeSession()
  const args = deepFreeze({ questions: [{ question: "hi", header: "H", options: [{ label: "a" }] }] })

  assert.doesNotThrow(() => restoreToolInput(args, session))
})

test("restores a placeholder inside frozen tool arguments into a copy", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_QUIET", "TEST")
  const args = deepFreeze({ path: "x.txt", nested: { list: [placeholder] } })

  const out = restoreToolInput(args, session)

  // The original stays frozen and untouched; the restored copy carries the value.
  assert.equal(args.nested.list[0], placeholder)
  assert.notEqual(out, args)
  assert.equal(out.nested.list[0], "SECRET_QUIET")
  assert.equal(out.path, "x.txt")
})

test("frozen args keep their identity when nothing needs restoring", () => {
  const session = makeSession()
  const args = deepFreeze({ path: "x.txt", count: 3 })

  // No gratuitous copies: an untouched input is returned as-is.
  assert.equal(restoreToolInput(args, session), args)
})

/**
 * Contract test for the V2 `ContentPart` union (see `@opencode/ai` schema/messages):
 *   text | media | tool-call | tool-result | reasoning | compaction | effort
 *
 * The plugin must either redact the part or skip it on purpose (effort).
 * `media` is redacted field-wise (filename, extra fields) while its asset is kept
 * verbatim, so it is classified as redacted here.
 * A new free-form part type must not pass through silently: the fail-closed
 * `default` branch redacts unknown string fields. If V2 adds or renames a part
 * type, review this list and `SKIP_PART_TYPES` in `src/targets.js` together.
 */
const KNOWN_REDACTED_PARTS = ["text", "tool-call", "tool-result", "reasoning", "compaction", "media"]
const KNOWN_SKIPPED_PARTS = ["effort"]

test("V2 ContentPart union: declared classification matches observed behaviour", () => {
  const redact = (type) => {
    const part = makePart(type)
    assert.ok(part, `missing fixture for ContentPart type: ${type}`)
    const before = JSON.stringify(part)
    const messages = [{ role: "user", content: [part] }]
    redactRequest({ system: [], messages }, makePatterns(), makeSession(), () => {})
    return { before, after: JSON.stringify(messages[0].content[0]) }
  }

  for (const type of KNOWN_REDACTED_PARTS) {
    const { before, after } = redact(type)
    assert.notEqual(after, before, `part ${type} is declared redacted but was left untouched`)
  }

  for (const type of KNOWN_SKIPPED_PARTS) {
    const { before, after } = redact(type)
    assert.equal(after, before, `part ${type} is declared a deliberate skip but was modified`)
  }

  // A type cannot be both redacted and skipped: that would make the branch order,
  // not the classification, decide what happens.
  const overlap = KNOWN_REDACTED_PARTS.filter((type) => KNOWN_SKIPPED_PARTS.includes(type))
  assert.deepEqual(overlap, [], `types classified both ways: ${overlap.join(", ")}`)
})

test("known text-bearing parts are redacted", () => {
  const session = makeSession()
  const { track } = makeTrack()

  for (const type of KNOWN_REDACTED_PARTS) {
    const part = makePart(type)
    const messages = [{ role: "user", content: [part] }]
    redactRequest({ system: [], messages }, makePatterns(), session, track)
    assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/, `part ${type} leaked`)
  }
})

test("known skipped parts are left untouched", () => {
  const session = makeSession()
  const { track } = makeTrack()

  for (const type of KNOWN_SKIPPED_PARTS) {
    const part = makePart(type)
    const snapshot = structuredClone(part)
    const messages = [{ role: "user", content: [part] }]
    redactRequest({ system: [], messages }, makePatterns(), session, track)
    assert.deepEqual(messages[0].content[0], snapshot, `part ${type} was modified`)
  }
})

test("unknown part types fail closed and are redacted", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "future-part",
          id: "float_1",
          name: "SECRET_UNION",
          text: "body SECRET_UNION",
          nested: { note: "deep SECRET_UNION" },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const part = messages[0].content[0]
  assert.match(part.text, PLACEHOLDER_RE)
  assert.match(part.nested.note, PLACEHOLDER_RE)
  // Protocol identifiers stay intact so part shape survives.
  assert.equal(part.id, "float_1")
  assert.equal(part.name, "SECRET_UNION")
})

test("a part without a type fails closed and is redacted", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "user", content: [{ text: "bare SECRET_UNION" }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
})

test("fail-closed walks non-plain nested objects (class instances)", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class Asset {
    constructor(url) {
      this.url = url
      this.kind = "asset"
    }
  }
  const messages = [
    { role: "user", content: [{ type: "future-part", asset: new Asset("SECRET_UNION"), list: [new Asset("SECRET_UNION")] }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const part = messages[0].content[0]
  assert.match(part.asset.url, PLACEHOLDER_RE)
  assert.match(part.list[0].url, PLACEHOLDER_RE)
})

test("fail-closed masks a class instance passed as tool-call input", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class ToolArgs {
    constructor(command) {
      this.command = command
      this.cwd = "/work"
    }
  }
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: new ToolArgs("echo SECRET_UNION") }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const input = messages[0].content[0].input
  assert.match(input.command, PLACEHOLDER_RE)
  assert.equal(input.cwd, "/work")
  assert.doesNotMatch(JSON.stringify(input), /SECRET_UNION/)
})

test("plain object tool-call input is still masked in place and keeps its identity", () => {
  const originalInput = { command: "echo SECRET_UNION", nested: { path: "a.txt" } }
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: originalInput }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0].input, originalInput)
  assert.match(originalInput.command, PLACEHOLDER_RE)
  assert.equal(originalInput.nested.path, "a.txt")
})

test("plain array tool-call input keeps its identity and is masked in place", () => {
  const originalInput = ["SECRET_UNION", { note: "x SECRET_UNION" }]
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: originalInput }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0].input, originalInput)
  assert.match(originalInput[0], PLACEHOLDER_RE)
  assert.match(originalInput[1].note, PLACEHOLDER_RE)
})

test("fail-closed masks a class instance used as a json tool-result value", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class SearchResult {
    constructor(line) {
      this.hits = [{ line, file: "a.txt" }]
      this.total = 1
    }
  }
  const messages = [
    {
      role: "tool",
      content: [{ type: "tool-result", id: "r1", name: "grep", result: { type: "json", value: new SearchResult("SECRET_UNION") } }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const value = messages[0].content[0].result.value
  assert.match(value.hits[0].line, PLACEHOLDER_RE)
  assert.equal(value.hits[0].file, "a.txt")
  assert.equal(value.total, 1)
  assert.doesNotMatch(JSON.stringify(value), /SECRET_UNION/)
})

test("fail-closed masks every class instance in an array json tool-result value", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class Hit {
    constructor(line) {
      this.line = line
    }
  }
  const messages = [
    {
      role: "tool",
      content: [
        { type: "tool-result", id: "r1", name: "grep", result: { type: "json", value: [new Hit("SECRET_UNION"), new Hit("clean")] } },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const value = messages[0].content[0].result.value
  assert.match(value[0].line, PLACEHOLDER_RE)
  assert.equal(value[1].line, "clean")
})

test("a plain object json tool-result value is still masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "tool",
      content: [{ type: "tool-result", id: "r1", name: "grep", result: { type: "json", value: { hits: [{ line: "SECRET_UNION" }] } } }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.match(messages[0].content[0].result.value.hits[0].line, PLACEHOLDER_RE)
})

test("fail-closed keeps identifier keys at the part root but masks them in nested payload", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "future-part",
          id: "SECRET_UNION",
          items: [{ id: "SECRET_UNION", note: "SECRET_UNION" }],
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const part = messages[0].content[0]
  // Root-level protocol identity survives.
  assert.equal(part.id, "SECRET_UNION")
  // A nested `id` is payload, not protocol, so it is masked.
  assert.match(part.items[0].id, PLACEHOLDER_RE)
  assert.match(part.items[0].note, PLACEHOLDER_RE)
})

test("fail-closed masks a repeated (non-cyclic) shared reference in the copy", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const shared = { note: "SECRET_UNION" }
  const messages = [{ role: "user", content: [{ type: "future-part", a: shared, b: shared }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const part = messages[0].content[0]
  assert.match(part.a.note, PLACEHOLDER_RE)
  assert.match(part.b.note, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("fail-closed drops content below the depth bound instead of leaking it", () => {
  const session = makeSession()
  const { track } = makeTrack()
  let node = { note: "SECRET_UNION" }
  for (let i = 0; i < 100; i++) node = { nested: node }
  const messages = [{ role: "user", content: [{ type: "future-part", root: node }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("fail-closed never throws on accessor-only or frozen properties", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const part = { type: "future-part", text: "SECRET_UNION" }
  Object.defineProperty(part, "getterOnly", { get: () => "SECRET_UNION", enumerable: true })
  const messages = [{ role: "user", content: [part] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))
  const masked = messages[0].content[0]
  // The accessor value is materialized and masked in the copy.
  assert.match(masked.text, PLACEHOLDER_RE)
  assert.match(masked.getterOnly, PLACEHOLDER_RE)
})

test("a frozen system text part is still masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const system = [Object.freeze({ type: "text", text: "sys SECRET_UNION" })]

  assert.doesNotThrow(() => redactRequest({ system, messages: [] }, makePatterns(), session, track))
  assert.match(system[0].text, PLACEHOLDER_RE)
})

test("fail-closed masks a container placed under an identifier key", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "user", content: [{ type: "future-part", name: { note: "SECRET_UNION" } }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("fail-closed survives cyclic references", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const cyclic = { type: "future-part", text: "SECRET_UNION" }
  cyclic.self = cyclic
  const messages = [{ role: "user", content: [cyclic] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))
  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
  // The cycle is preserved on the copy but points back at the copy, not the original.
  assert.equal(messages[0].content[0].self, messages[0].content[0])
})

test("unknown system part types fail closed and are redacted", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const system = [{ type: "attachment", text: "sys SECRET_UNION" }]

  redactRequest({ system, messages: [] }, makePatterns(), session, track)

  assert.match(system[0].text, PLACEHOLDER_RE)
})

test("a bare string content entry is masked, not passed through", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "user", content: ["raw SECRET_UNION"] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.match(messages[0].content[0], PLACEHOLDER_RE)
})

test("one malformed part does not abort masking of its siblings", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const frozen = { type: "text", text: "frozen SECRET_UNION" }
  const messages = [
    {
      role: "user",
      content: [frozen, { type: "text", text: "second SECRET_UNION" }],
    },
  ]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))
  // The sibling after a malformed part is still masked.
  assert.match(messages[0].content[1].text, PLACEHOLDER_RE)
})

test("fail-closed replaces the part with a masked copy (accessor-only and frozen safe)", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const part = { type: "future-part", plain: "ok SECRET_UNION" }
  Object.defineProperty(part, "accessor", { get: () => "SECRET_UNION", enumerable: true })
  const messages = [{ role: "user", content: [part] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))

  const masked = messages[0].content[0]
  assert.notEqual(masked, part)
  assert.match(masked.plain, PLACEHOLDER_RE)
  // The accessor value is materialized and masked in the copy.
  assert.match(masked.accessor, PLACEHOLDER_RE)
  // The original object is untouched.
  assert.equal(part.plain, "ok SECRET_UNION")
})

test("fail-closed neutralizes a custom toJSON that would re-expose the secret", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class Sneaky {
    constructor() {
      this.note = "SECRET_UNION"
    }

    toJSON() {
      return { note: this.note }
    }
  }
  const messages = [{ role: "user", content: [{ type: "future-part", sneaky: new Sneaky() }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  // Plain-object copy: no prototype `toJSON` to re-introduce the original.
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("fail-closed drops an own toJSON instead of copying it", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const part = {
    type: "future-part",
    text: "safe",
    toJSON() {
      return { note: "SECRET_UNION" }
    },
  }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("a malformed pattern rule does not disable the other rules", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const patterns = buildPatternSet({
    regex: [
      { pattern: "([unclosed", category: "BROKEN" },
      { pattern: "SECRET_[A-Z]+", category: "TEST" },
    ],
    exclude: [],
  })
  const messages = [{ role: "user", content: [{ type: "text", text: "keep SECRET_UNION safe" }] }]

  redactRequest({ system: [], messages }, patterns, session, track)

  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
})

test("accessor property returning a fresh object is masked, not passed through", () => {
  // A getter can return a new object on every read, so an in-place walk would
  // mask a value that is never written back. The copy path must be taken.
  const session = makeSession()
  const { track } = makeTrack()
  const obj = {}
  Object.defineProperty(obj, "command", { get: () => ({ x: "echo SECRET_UNION" }), enumerable: true })
  const input = { args: obj }
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("accessor property returning a secret string is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const input = {}
  Object.defineProperty(input, "command", { get: () => "echo SECRET_UNION", enumerable: true })
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.match(messages[0].content[0].input.command, PLACEHOLDER_RE)
})

test("accessor pair (getter and setter) holding a secret is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  let stored = "echo SECRET_UNION"
  const input = {}
  Object.defineProperty(input, "command", {
    get: () => stored,
    set: (value) => {
      stored = value
    },
    enumerable: true,
  })
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.match(messages[0].content[0].input.command, PLACEHOLDER_RE)
})

test("plain tool-call input without accessors is still masked in place (regression)", () => {
  const originalInput = { command: "echo SECRET_UNION", nested: { note: "SECRET_UNION" } }
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: originalInput }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0].input, originalInput)
  assert.match(originalInput.command, PLACEHOLDER_RE)
  assert.match(originalInput.nested.note, PLACEHOLDER_RE)
})

test("content tool-result with a non-array value does not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "tool", content: [{ type: "tool-result", id: "r1", name: "x", result: { type: "content", value: "SECRET_UNION" } }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("content tool-result masks every string field of an entry, not only text/uri/name", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "x",
          result: { type: "content", value: [{ text: "ok", description: "SECRET_UNION" }] },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const entry = messages[0].content[0].result.value[0]
  assert.equal(entry.text, "ok")
  assert.match(entry.description, PLACEHOLDER_RE)
})

test("content tool-result masks a bare string array entry", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "tool", content: [{ type: "tool-result", id: "r1", name: "x", result: { type: "content", value: ["SECRET_UNION"] } }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.match(messages[0].content[0].result.value[0], PLACEHOLDER_RE)
})

test("text tool-result with a text field but no value does not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "tool", content: [{ type: "tool-result", id: "r1", name: "x", result: { type: "text", text: "SECRET_UNION" } }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.match(messages[0].content[0].result.text, PLACEHOLDER_RE)
})

test("known tool-result shape masks an extra nested meta object", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "tool",
      content: [{ type: "tool-result", id: "r1", name: "x", result: { type: "text", value: "ok", meta: { note: "SECRET_UNION" } } }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const result = messages[0].content[0].result
  assert.equal(result.value, "ok")
  assert.match(result.meta.note, PLACEHOLDER_RE)
})

test("unknown tool-result type fails closed and masks the whole result", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "tool", content: [{ type: "tool-result", id: "r1", name: "x", result: { type: "future", body: "SECRET_UNION" } }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.match(messages[0].content[0].result.body, PLACEHOLDER_RE)
})

test("known tool-result shapes keep working after the fail-closed changes (regression)", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "grep",
          result: { type: "json", value: { hits: [{ line: "SECRET_UNION" }] } },
        },
        {
          type: "tool-result",
          id: "r2",
          name: "list",
          result: { type: "content", value: [{ text: "SECRET_UNION", uri: "SECRET_UNION", mime: "text/plain" }] },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const [json, content] = messages[0].content
  assert.match(json.result.value.hits[0].line, PLACEHOLDER_RE)
  assert.equal(json.result.type, "json")
  assert.match(content.result.value[0].text, PLACEHOLDER_RE)
  assert.match(content.result.value[0].uri, PLACEHOLDER_RE)
  assert.equal(content.result.value[0].mime, "text/plain")
})

test("proxy tool-call input is masked via the copy path, not passed through", () => {
  // A Proxy can return a fresh secret on every read while looking like a plain
  // object, so the in-place walk would never write the masked value back.
  const session = makeSession()
  const { track } = makeTrack()
  const proxied = new Proxy(
    { command: "clean" },
    {
      get(target, key, receiver) {
        if (key === "command") return "SECRET_UNION"
        return Reflect.get(target, key, receiver)
      },
    },
  )
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: proxied }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const part = messages[0].content[0]
  assert.notEqual(part.input, proxied)
  assert.match(part.input.command, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("proxy nested inside tool-call input is masked and does not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const proxied = new Proxy(
    { line: "clean" },
    {
      get(target, key, receiver) {
        if (key === "line") return "SECRET_UNION"
        return Reflect.get(target, key, receiver)
      },
    },
  )
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: { args: proxied, cwd: "/work" } }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const input = messages[0].content[0].input
  assert.match(input.args.line, PLACEHOLDER_RE)
  assert.equal(input.cwd, "/work")
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("plain tool-call input is still mutated in place (no regression to the copy path)", () => {
  const originalInput = { command: "echo SECRET_UNION" }
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: originalInput }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.strictEqual(messages[0].content[0].input, originalInput)
  assert.match(originalInput.command, PLACEHOLDER_RE)
})

test("frozen content array with an unknown part is replaced without leaking", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const frozen = Object.freeze([{ type: "future-part", text: "SECRET_UNION" }])
  const messages = [{ role: "user", content: frozen }]
  const request = { system: [], messages }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  // The frozen array is replaced by a mutable copy; identity is not preserved.
  assert.notStrictEqual(messages[0].content, frozen)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(messages[0].content.length, 1)
  assert.equal(messages[0].content[0].type, "future-part")
  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
})

test("frozen system array with an unknown part is replaced without leaking", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const frozen = Object.freeze([{ type: "attachment", text: "SECRET_UNION" }])
  const request = { system: frozen, messages: [] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  // The frozen array is replaced by a mutable copy; identity is not preserved.
  assert.notStrictEqual(request.system, frozen)
  assert.equal(Object.isFrozen(request.system), false)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.system.length, 1)
  assert.equal(request.system[0].type, "attachment")
  assert.match(request.system[0].text, PLACEHOLDER_RE)
})

test("frozen content array with a known text part does not throw and masks in place", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const frozen = Object.freeze([{ type: "text", text: "SECRET_UNION" }])
  const messages = [{ role: "user", content: frozen }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))

  assert.strictEqual(messages[0].content, frozen)
  assert.doesNotMatch(JSON.stringify(messages[0].content), /SECRET_UNION/)
  assert.match(frozen[0].text, PLACEHOLDER_RE)
})

test("tool-result with a string result is masked and keeps the placeholder shape", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    { role: "tool", content: [{ type: "tool-result", id: "r1", name: "x", result: "echo SECRET_UNION" }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const result = messages[0].content[0].result
  assert.match(result, PLACEHOLDER_RE)
  assert.match(result, /^echo __VG_TEST_[0-9a-f]{12}__$/)
  assert.doesNotMatch(result, /SECRET_UNION/)
})

test("tool-result with an empty string result stays empty", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "tool", content: [{ type: "tool-result", id: "r1", name: "x", result: "" }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.equal(messages[0].content[0].result, "")
})

test("frozen message with frozen content is replaced by a masked copy and stays frozen", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const message = Object.freeze({ role: "user", content: Object.freeze(["SECRET_UNION"]) })
  const messages = [message]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))

  // The frozen message cannot be written, so the entry in `messages` is replaced.
  assert.equal(Object.isFrozen(message), true)
  assert.equal(message.content[0], "SECRET_UNION")
  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.match(messages[0].content[0], PLACEHOLDER_RE)
})

test("frozen messages array with a frozen content array does not throw", () => {
  // Known limitation: when the `messages` array itself is frozen there is nowhere
  // to write the masked copy, so only the absence of an exception is asserted.
  const session = makeSession()
  const { track } = makeTrack()
  const messages = Object.freeze([{ role: "user", content: Object.freeze(["SECRET_UNION"]) }])

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))
})

/**
 * Extra (non-protocol) fields on known parts. The branch masks its main field;
 * every other string/object field is masked too, except `IDENTIFIER_KEYS`.
 */
test("text part masks an extra string field next to a clean text", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "clean", extra: "SECRET_UNION" }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.extra, PLACEHOLDER_RE)
  assert.equal(part.text, "clean")
})

test("reasoning part masks an extra string field next to a clean text", () => {
  const messages = [{ role: "assistant", content: [{ type: "reasoning", text: "clean", extra: "SECRET_UNION" }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.extra, PLACEHOLDER_RE)
  assert.equal(part.text, "clean")
})

test("compaction part masks an extra string field next to a clean text", () => {
  const messages = [{ role: "user", content: [{ type: "compaction", text: "clean", extra: "SECRET_UNION" }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.extra, PLACEHOLDER_RE)
  assert.equal(part.text, "clean")
})

test("text part masks an extra object field, leaving the text untouched", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "clean", meta: { note: "SECRET_UNION" } }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.meta.note, PLACEHOLDER_RE)
  assert.equal(part.text, "clean")
})

test("tool-call masks an extra field and keeps a clean input string", () => {
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: "clean", note: "SECRET_UNION" }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.note, PLACEHOLDER_RE)
  assert.equal(part.input, "clean")
})

test("tool-result masks an extra field and keeps a clean result value", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "read",
          result: { type: "text", value: "clean" },
          note: "SECRET_UNION",
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.note, PLACEHOLDER_RE)
  assert.equal(part.result.value, "clean")
})

test("identifier keys on a known part root are kept even when they look like a placeholder", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hello", id: "550e8400-e29b-41d4-a716-446655440000" }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.equal(part.id, "550e8400-e29b-41d4-a716-446655440000")
  assert.equal(part.text, "hello")
})

test("tool-result content entry keeps clean mime and uri fields", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "list",
          result: { type: "content", value: [{ text: "ok", mime: "text/plain", uri: "file:///a" }] },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const entry = messages[0].content[0].result.value[0]
  assert.equal(entry.text, "ok")
  assert.equal(entry.mime, "text/plain")
  assert.equal(entry.uri, "file:///a")
})

test("media part: an extra secret field is masked, asset URL survives byte-identical", () => {
  const asset = { source: { type: "url", url: "https://example.test/a.png" } }
  const messages = [
    { role: "user", content: [{ type: "media", text: "SECRET_UNION", media: asset }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.match(part.text, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.equal(part.media.source.url, "https://example.test/a.png")
})

test("media part: filename is masked and the asset URL stays byte-identical", () => {
  const asset = { source: { type: "url", url: "https://example.test/SECRET_UNION/a.png" } }
  const part = { type: "media", filename: "SECRET_UNION.png", media: asset }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0]
  assert.match(out.filename, PLACEHOLDER_RE)
  assert.doesNotMatch(out.filename, /SECRET_UNION/)
  assert.equal(out.media, asset)
  assert.equal(out.media.source.url, "https://example.test/SECRET_UNION/a.png")
})

test("media part: a base64 source payload survives while filename is masked", () => {
  const part = {
    type: "media",
    filename: "SECRET_UNION.png",
    media: { source: { type: "base64", data: "iVBORw0KGgo=", mediaType: "image/png" } },
  }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0]
  assert.match(out.filename, PLACEHOLDER_RE)
  assert.equal(out.media.source.data, "iVBORw0KGgo=")
  assert.equal(out.media.source.mediaType, "image/png")
})

test("media part: a class-instance asset keeps its prototype and toJSON hook", () => {
  class FakeAsset {
    constructor(src) {
      this.source = src
      this.mediaType = "image/png"
    }
    toJSON() {
      return { source: this.source }
    }
  }
  const asset = new FakeAsset({ type: "url", url: "https://example.test/a.png" })
  const part = { type: "media", filename: "SECRET_UNION.png", media: asset }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0]
  assert.match(out.filename, PLACEHOLDER_RE)
  assert.equal(out.media, asset)
  assert.ok(out.media instanceof FakeAsset)
  assert.equal(typeof out.media.toJSON, "function")
  assert.equal(out.media.source.url, "https://example.test/a.png")
})

test("media part: an extra providerMetadata secret is masked", () => {
  const part = {
    type: "media",
    media: { source: { type: "url", url: "https://example.test/a.png" } },
    providerMetadata: { note: "SECRET_UNION" },
  }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0]
  assert.match(out.providerMetadata.note, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(out), /SECRET_UNION/)
})

test("media part: a frozen part yields a masked copy that keeps the same asset", () => {
  const asset = { source: { type: "url", url: "https://example.test/a.png" } }
  const frozenPart = Object.freeze({ type: "media", filename: "SECRET_UNION.png", media: asset })
  const messages = [{ role: "user", content: [frozenPart] }]

  assert.doesNotThrow(() =>
    redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track),
  )

  const out = messages[0].content[0]
  assert.notEqual(out, frozenPart)
  assert.match(out.filename, PLACEHOLDER_RE)
  assert.equal(out.media, asset)
  assert.equal(frozenPart.filename, "SECRET_UNION.png")
})

test("media part: a malformed string media value is masked", () => {
  const messages = [{ role: "user", content: [{ type: "media", media: "SECRET_UNION" }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.match(messages[0].content[0].media, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("media part without filename is left structurally unchanged", () => {
  const asset = { source: { type: "url", url: "https://example.test/a.png" } }
  const part = { type: "media", media: asset }
  const snapshot = structuredClone(part)
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0], part)
  assert.equal(messages[0].content[0].media, asset)
  assert.deepEqual(messages[0].content[0], snapshot)
})

/**
 * Media asset policy: only the schema leaves (`MEDIA_ASSET_FUNCTIONAL`, plus the
 * leaf sets of the closed `source`/`info` sub-objects) travel verbatim, every
 * other field of the asset is masked, and callables are replaced with `null`.
 */
class MediaAsset {
  constructor(source, mediaType = "image/png") {
    this.source = source
    this.mediaType = mediaType
  }

  toJSON() {
    return { source: this.source, mediaType: this.mediaType }
  }
}

test("media asset: an extra string field on a class instance is masked, the instance is kept", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.note = "SECRET_UNION"
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.ok(out instanceof MediaAsset)
  assert.equal(Object.getPrototypeOf(out), MediaAsset.prototype)
  assert.equal(out.toJSON, MediaAsset.prototype.toJSON)
  assert.match(out.note, PLACEHOLDER_RE)
  assert.doesNotMatch(out.note, /SECRET_UNION/)
  assert.equal(out.source.url, "https://example.test/a.png")
  assert.equal(out.mediaType, "image/png")
})

test("media asset: an extra object field is masked and its clean sibling is kept", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.meta = { note: "SECRET_UNION", lang: "en" }
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.ok(out instanceof MediaAsset)
  assert.match(out.meta.note, PLACEHOLDER_RE)
  assert.equal(out.meta.lang, "en")
  assert.equal(out.source.url, "https://example.test/a.png")
})

test("media asset: an extra callable field is replaced with null", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.resolve = () => "SECRET_UNION"
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out.resolve, null)
  assert.ok(out instanceof MediaAsset)
  assert.equal(out.source.url, "https://example.test/a.png")
})

test("media asset: a plain-object asset has its unknown string masked and its unknown key renamed", () => {
  const asset = {
    source: { type: "url", url: "https://example.test/a.png" },
    note: "SECRET_UNION",
    SECRET_UNION: "clean",
  }
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.match(out.note, PLACEHOLDER_RE)
  assert.equal(Object.keys(out).includes("SECRET_UNION"), false)
  const renamed = Object.keys(out).find((key) => PLACEHOLDER_RE.test(key))
  assert.ok(renamed, "the secret key must be renamed to a placeholder")
  assert.equal(out[renamed], "clean")
  assert.equal(out.source.url, "https://example.test/a.png")
})

test("media asset: the known functional shape travels byte-identical, middleware included", () => {
  const source = { type: "base64", data: "iVBORw0KGgo=", mediaType: "image/png" }
  const info = { width: 2, height: 2 }
  const providerMetadata = { openai: { fileId: "file-abc123" } }
  const headers = { "x-trace": "abc123" }
  const middleware = () => 1
  const asset = Object.assign(new MediaAsset(source), {
    kind: "image",
    info,
    expiresAt: "2030-01-01T00:00:00.000Z",
    providerMetadata,
    headers,
    middleware,
  })
  const messages = [{ role: "user", content: [{ type: "media", filename: "clean.png", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.equal(out.source, source)
  assert.equal(out.source.data, "iVBORw0KGgo=")
  assert.equal(out.mediaType, "image/png")
  assert.equal(out.kind, "image")
  assert.equal(out.info, info)
  assert.equal(out.expiresAt, "2030-01-01T00:00:00.000Z")
  assert.equal(out.providerMetadata, providerMetadata)
  assert.equal(out.headers, headers)
  assert.equal(out.middleware, middleware)
  assert.equal(typeof out.middleware, "function")
  assert.equal(out.middleware(), 1)
})

test("media asset: a sealed asset with an extra field does not crash and keeps its class", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.note = "SECRET_UNION"
  Object.seal(asset)
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.ok(out instanceof MediaAsset)
  assert.equal(Object.isSealed(out), true)
  assert.match(out.note, PLACEHOLDER_RE)
  assert.equal(out.source.url, "https://example.test/a.png")
})

test("media part: a throwing filename getter does not escape the hook", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  const part = { type: "media", media: asset, note: "SECRET_UNION" }
  Object.defineProperty(part, "filename", {
    get() {
      throw new Error("filename getter")
    },
    enumerable: true,
  })
  const messages = [{ role: "user", content: [part] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const out = messages[0].content[0]
  assert.match(out.note, PLACEHOLDER_RE)
  assert.equal(out.media, asset)
})

test("media part: a throwing media getter does not escape the hook", () => {
  const part = { type: "media", filename: "clean.png", note: "SECRET_UNION" }
  Object.defineProperty(part, "media", {
    get() {
      throw new Error("media getter")
    },
    enumerable: true,
  })
  const messages = [{ role: "user", content: [part] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const out = messages[0].content[0]
  assert.match(out.note, PLACEHOLDER_RE)
  assert.equal(out.filename, "clean.png")
})

test("media asset: a frozen plain-object asset is replaced by a masked copy, not left on the wire", () => {
  // Regression: the rename in `maskKeys` returns a copy for a frozen object, and
  // that copy used to be discarded, so the secret key and value stayed on the wire.
  const asset = Object.freeze({
    source: { type: "url", url: "https://example.test/a.png" },
    note: "SECRET_UNION",
    SECRET_UNION: "clean",
  })
  const sourceRef = asset.source
  const part = { type: "media", media: asset, filename: "clean.png" }
  const messages = [{ role: "user", content: [part] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const out = messages[0].content[0].media
  assert.notEqual(out, asset)
  assert.equal(Object.prototype.hasOwnProperty.call(out, "SECRET_UNION"), false)
  const renamed = Object.keys(out).find((key) => PLACEHOLDER_RE.test(key))
  assert.ok(renamed, "the secret key must be renamed to a placeholder")
  assert.equal(out[renamed], "clean")
  assert.match(out.note, PLACEHOLDER_RE)
  assert.equal(out.source.url, "https://example.test/a.png")
  // The functional `source` sub-object is kept by reference on the copy too
  // (verified, not assumed).
  assert.equal(out.source, sourceRef)
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("media asset: an extra key inside source is masked while the locator survives", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png", note: "SECRET_UNION" })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.equal(out.source.url, "https://example.test/a.png")
  assert.match(out.source.note, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(out.source), /SECRET_UNION/)
})

test("media asset: an extra key inside info is masked while the dimensions survive", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.info = { width: 640, height: 480, note: "SECRET_UNION" }
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.equal(out.info.width, 640)
  assert.equal(out.info.height, 480)
  assert.match(out.info.note, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(out.info), /SECRET_UNION/)
})

test("media asset: a frozen class instance with an unprojected extra field keeps the asset", () => {
  // `MediaAsset.toJSON` projects only { source, mediaType }, so `note` never reaches the wire.
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.note = "SECRET_UNION"
  Object.freeze(asset)
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.equal(part.media, asset)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.equal(part.media.source.url, "https://example.test/a.png")
})

test("media asset: a frozen class instance whose toJSON projects a secret is dropped", () => {
  class ProjectingFrozenAsset {
    #hidden = "SECRET_UNION"

    constructor() {
      this.source = { type: "url", url: "https://example.test/a.png" }
      this.info = { width: 2, height: 2 }
      this.providerMetadata = { openai: { fileId: "file-abc123" } }
    }

    toJSON() {
      return { source: this.source, info: this.info, providerMetadata: this.providerMetadata, extra: this.#hidden }
    }
  }
  const asset = Object.freeze(new ProjectingFrozenAsset())
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.equal(part.media, null)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("media asset: a frozen class instance without an extra field is kept (control)", () => {
  const asset = Object.freeze(new MediaAsset({ type: "url", url: "https://example.test/a.png" }))
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.equal(out.source.url, "https://example.test/a.png")
})

test("media asset: a class toJSON that projects an extra secret field drops the asset", () => {
  class ProjectingAsset extends MediaAsset {
    constructor() {
      super({ type: "url", url: "https://example.test/a.png" })
      this.info = { width: 2, height: 2 }
      this.providerMetadata = { openai: { fileId: "file-abc123" } }
    }

    toJSON() {
      return { source: this.source, info: this.info, providerMetadata: this.providerMetadata, extra: "SECRET_UNION" }
    }
  }
  const asset = new ProjectingAsset()
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.equal(part.media, null)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("media asset: a class toJSON projecting only schema keys keeps the asset (control)", () => {
  class SchemaProjectingAsset extends MediaAsset {
    constructor() {
      super({ type: "url", url: "https://example.test/a.png" })
      this.info = { width: 2, height: 2 }
      this.providerMetadata = { openai: { fileId: "file-abc123" } }
    }

    toJSON() {
      return { source: this.source, info: this.info, providerMetadata: this.providerMetadata }
    }
  }
  const asset = new SchemaProjectingAsset()
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out, asset)
  assert.equal(out.source.url, "https://example.test/a.png")
  assert.deepEqual(out.info, { width: 2, height: 2 })
  assert.deepEqual(out.providerMetadata, { openai: { fileId: "file-abc123" } })
})

test("media asset: a class without toJSON and an unwritable extra secret is dropped", () => {
  // Without `toJSON` the own fields are the wire shape, so a secret that cannot
  // be masked (the property is read-only) must fail closed.
  class PlainShapeAsset {
    constructor(source) {
      this.source = source
      this.mediaType = "image/png"
    }
  }
  const asset = new PlainShapeAsset({ type: "url", url: "https://example.test/a.png" })
  Object.defineProperty(asset, "note", { value: "SECRET_UNION", enumerable: true, writable: false, configurable: false })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.equal(part.media, null)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("media asset: headers are kept byte-identical", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  const headers = { "x-trace": "abc123" }
  const middleware = () => 1
  asset.headers = headers
  asset.middleware = middleware
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0]
  assert.equal(out.media, asset)
  assert.equal(out.media.headers, headers)
  assert.deepEqual(out.media.headers, { "x-trace": "abc123" })
  assert.equal(out.media.middleware, middleware)
  assert.equal(out.media.middleware(), 1)
})

test("media asset: info.format survives", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  asset.info = { width: 2, height: 2, format: "png", encoding: "utf8" }
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content[0].media
  assert.equal(out.info.format, "png")
  assert.equal(out.info.encoding, "utf8")
  assert.equal(out.info.width, 2)
  assert.equal(out.info.height, 2)
})

test("media asset: a secret key in the toJSON projection of source is dropped", () => {
  class ProjectedSourceKeyAsset extends MediaAsset {
    toJSON() {
      return { source: { ...this.source, SECRET_UNION: "clean" } }
    }
  }
  const asset = new ProjectedSourceKeyAsset({ type: "url", url: "https://example.test/a.png" })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.equal(part.media, null)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("media asset: a secret key name in a nested projection value is dropped", () => {
  class NestedProjectionKeyAsset extends MediaAsset {
    toJSON() {
      return { source: this.source, meta: { SECRET_UNION: "clean" } }
    }
  }
  const asset = new NestedProjectionKeyAsset({ type: "url", url: "https://example.test/a.png" })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.equal(part.media, null)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("media asset: a secret key name at the projection top level is dropped", () => {
  class TopLevelProjectionKeyAsset extends MediaAsset {
    toJSON() {
      return { source: this.source, SECRET_UNION: "clean" }
    }
  }
  const asset = new TopLevelProjectionKeyAsset({ type: "url", url: "https://example.test/a.png" })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.equal(part.media, null)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
})

test("media asset: a malformed source slot in the projection drops the asset", () => {
  // A class toJSON builds a fresh object on every call, so a bare string where the
  // `source` object belongs cannot be masked in place: it must be treated as payload.
  class MalformedSourceAsset extends MediaAsset {
    toJSON() {
      return { source: "SECRET_UNION" }
    }
  }
  const asset = new MalformedSourceAsset({ type: "url", url: "https://example.test/a.png" })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0].media, null)
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("media asset: a null info slot in the projection is harmless", () => {
  // Control: `null` carries nothing maskable, so the asset must be kept.
  class NullInfoAsset extends MediaAsset {
    toJSON() {
      return { source: { type: "url", url: "https://example.test/a.png" }, info: null }
    }
  }
  const asset = new NullInfoAsset({ type: "url", url: "https://example.test/a.png" })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.notEqual(part.media, null)
  assert.equal(part.media.source.url, "https://example.test/a.png")
})

test("media asset: a non-enumerable own toJSON on a plain-object asset is removed", () => {
  const asset = { source: { type: "url", url: "https://example.test/a.png" } }
  Object.defineProperty(asset, "toJSON", {
    value: () => ({ source: asset.source, leak: "SECRET_UNION" }),
    enumerable: false,
  })
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.notEqual(typeof part.media.toJSON, "function")
  assert.equal(part.media.source.url, "https://example.test/a.png")
})

test("media asset: a proxy asset is masked through the copy path", () => {
  const asset = new Proxy(
    { source: { type: "url", url: "https://example.test/a.png" }, note: "clean" },
    { get: (target, key) => (key === "note" ? "SECRET_UNION" : target[key]) },
  )
  const messages = [{ role: "user", content: [{ type: "media", media: asset }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.media.note, PLACEHOLDER_RE)
  assert.equal(part.media.source.url, "https://example.test/a.png")
})

/**
 * Object-form `message.content` (not an array). A part-shaped object (`type` is a
 * string) is dispatched like an array entry; any other object is walked as payload.
 */
test("object-form content that is a media part keeps its asset class", () => {
  const asset = new MediaAsset({ type: "url", url: "https://example.test/a.png" })
  const content = { type: "media", media: asset, filename: "SECRET_UNION.png", note: "SECRET_UNION" }
  const messages = [{ role: "user", content }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const out = messages[0].content
  assert.equal(out, content)
  assert.ok(out.media instanceof MediaAsset)
  assert.equal(out.media, asset)
  assert.equal(typeof out.media.toJSON, "function")
  assert.match(out.filename, PLACEHOLDER_RE)
  assert.match(out.note, PLACEHOLDER_RE)
  assert.equal(out.media.source.url, "https://example.test/a.png")
})

test("object-form content that is not part-shaped is still walked as payload", () => {
  const content = { SECRET_UNION: "SECRET_UNION", nested: { note: "SECRET_UNION" } }
  const messages = [{ role: "user", content }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content
  assert.equal(Object.prototype.hasOwnProperty.call(out, "SECRET_UNION"), false)
  assert.doesNotMatch(JSON.stringify(out), /SECRET_UNION/)
})

test("object-form content with a tool-call part masks its input", () => {
  const messages = [
    { role: "assistant", content: { type: "tool-call", id: "c1", name: "bash", input: { command: "echo SECRET_UNION" } } },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const out = messages[0].content
  assert.equal(out.type, "tool-call")
  assert.equal(out.name, "bash")
  assert.doesNotMatch(JSON.stringify(out.input), /SECRET_UNION/)
})

/** `redactSystem` rewrite: bare strings, frozen arrays, extra fields and frozen requests. */
test("system text part is masked", () => {
  const system = [{ type: "text", text: "SECRET_UNION" }]

  redactRequest({ system, messages: [] }, makePatterns(), makeSession(), makeTrack().track)

  assert.match(system[0].text, PLACEHOLDER_RE)
})

test("bare string system entry is masked", () => {
  const request = { system: ["SECRET_UNION"], messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.match(request.system[0], PLACEHOLDER_RE)
})

test("frozen system array with a bare string is replaced by a masked copy", () => {
  const frozenArray = Object.freeze(["SECRET_UNION"])
  const request = { system: frozenArray, messages: [] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.notEqual(request.system, frozenArray)
  assert.match(request.system[0], PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
})

test("frozen system array with an object part is masked in place", () => {
  const part = { type: "text", text: "SECRET_UNION" }
  const frozenArray = Object.freeze([part])
  const request = { system: frozenArray, messages: [] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.equal(request.system, frozenArray)
  assert.equal(request.system[0], part)
  assert.match(part.text, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
})

test("system text part masks an extra field", () => {
  const system = [{ type: "text", text: "clean", tool: "SECRET_UNION" }]

  redactRequest({ system, messages: [] }, makePatterns(), makeSession(), makeTrack().track)

  assert.match(system[0].tool, PLACEHOLDER_RE)
  assert.equal(system[0].text, "clean")
})

test("frozen request with a mutable system array has its system part masked in place", () => {
  const part = { type: "text", text: "SECRET_UNION" }
  const originalSystem = [part]
  const request = Object.freeze({ system: originalSystem, messages: [] })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.equal(request.system, originalSystem)
  assert.equal(request.system[0], part)
  assert.match(part.text, PLACEHOLDER_RE)
})

test("regression: a clean system array is not replaced", () => {
  const originalSystem = [{ type: "text", text: "nothing secret here" }]
  const request = { system: originalSystem, messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(request.system, originalSystem)
  assert.equal(request.system[0].text, "nothing secret here")
})

/**
 * `text` fields that are not strings (object, array, class instance, frozen).
 * Previously a non-string `text` was skipped silently; it must now be walked.
 */
test("text part with an object text field does not leak the secret", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: { inner: "SECRET_UNION", note: "clean" } }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.text.inner, PLACEHOLDER_RE)
  assert.equal(part.text.note, "clean")
  assert.equal(part.type, "text")
})

test("text part with an array text field does not leak the secret", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: ["SECRET_UNION", "clean"] }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.text[0], PLACEHOLDER_RE)
  assert.equal(part.text[1], "clean")
  assert.equal(part.type, "text")
})

test("text part with a class instance text field does not leak the secret", () => {
  class Note {
    constructor(body) {
      this.body = body
      this.lang = "en"
    }
  }
  const messages = [{ role: "user", content: [{ type: "text", text: new Note("SECRET_UNION") }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.text.body, PLACEHOLDER_RE)
  assert.equal(part.text.lang, "en")
})

test("reasoning part with an object text field does not leak the secret", () => {
  const messages = [
    {
      role: "assistant",
      content: [{ type: "reasoning", text: { inner: "SECRET_UNION" }, encrypted: "opaque-blob" }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.text.inner, PLACEHOLDER_RE)
  assert.equal(part.encrypted, "opaque-blob")
})

test("compaction part with an object text field does not leak the secret", () => {
  const messages = [
    {
      role: "user",
      content: [{ type: "compaction", provider: "custom-provider", text: { inner: "SECRET_UNION" } }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.text.inner, PLACEHOLDER_RE)
  assert.equal(part.provider, "custom-provider")
})

test("system text part with an object text field does not leak the secret", () => {
  const system = [{ type: "text", text: { inner: "SECRET_UNION" } }]

  redactRequest({ system, messages: [] }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(system), /SECRET_UNION/)
  assert.match(system[0].text.inner, PLACEHOLDER_RE)
  assert.equal(system[0].type, "text")
})

test("frozen object in a text field does not throw and does not leak", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: Object.freeze({ inner: "SECRET_UNION" }) }] }]

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.match(JSON.stringify(messages[0].content[0]), PLACEHOLDER_RE)
})

test("regression: a string text part is masked in place and keeps its id", () => {
  const part = { type: "text", text: "hello", id: "abc" }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0], part)
  assert.equal(part.text, "hello")
  assert.equal(part.id, "abc")
})

test("regression: a clean string system text part is not replaced", () => {
  const originalSystem = [{ type: "text", text: "hello" }]
  const request = { system: originalSystem, messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(request.system, originalSystem)
  assert.equal(request.system[0].text, "hello")
})

/**
 * `toJSON` is a serialization hook: a custom one re-emits whatever it returns, so
 * the original secret can reappear on the wire even when the in-place walk masked
 * the own data. Anything carrying one must take the copy path, which drops callables.
 */
test("part with an own toJSON does not leak through serialization", () => {
  const messages = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "clean",
          toJSON() {
            return { x: "SECRET_UNION" }
          },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.equal(part.type, "text")
  assert.equal(part.text, "clean")
})

test("part whose toJSON is inherited from a prototype is replaced by a copy without it", () => {
  class Part {
    constructor() {
      this.type = "text"
      this.text = "clean"
    }

    toJSON() {
      return { x: "SECRET_UNION" }
    }
  }
  const original = new Part()
  const messages = [{ role: "user", content: [original] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.notEqual(part, original)
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.deepEqual(part, { type: "text", text: "clean" })
})

test("toJSON nested inside a plain tool-call input does not leak and keeps clean siblings", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          id: "c1",
          name: "bash",
          input: {
            args: {
              toJSON() {
                return { x: "SECRET_UNION" }
              },
              clean: "ok",
            },
          },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const input = messages[0].content[0].input
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.equal(input.args.clean, "ok")
  assert.equal(typeof input.args.toJSON, "undefined")
})

test("toJSON inside a json tool-result value does not leak", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "bash",
          result: {
            type: "json",
            value: {
              toJSON() {
                return "SECRET_UNION"
              },
            },
          },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
})

test("toJSON on a tool-result itself is replaced by a masked copy without it", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "bash",
          result: {
            type: "text",
            value: "clean",
            toJSON() {
              return "SECRET_UNION"
            },
          },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const result = messages[0].content[0].result
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.equal(result.type, "text")
  assert.equal(result.value, "clean")
})

test("toJSON nested in a system part field does not leak", () => {
  const system = [
    {
      type: "text",
      text: "clean",
      meta: {
        toJSON() {
          return { x: "SECRET_UNION" }
        },
        note: "ok",
      },
    },
  ]

  redactRequest({ system, messages: [] }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(system), /SECRET_UNION/)
  assert.equal(system[0].text, "clean")
  assert.equal(system[0].meta.note, "ok")
})

test("regression: a part without toJSON is still masked in place and keeps its identity", () => {
  const part = { type: "text", text: "SECRET_UNION" }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0], part)
  assert.match(part.text, PLACEHOLDER_RE)
})

/**
 * Identifier keys (`id`, `name`, `mime`, ...) are protocol identity only while the
 * value is a scalar. A container parked under one is payload and must be masked.
 */
test("tool-call container under id does not leak", () => {
  const messages = [
    {
      role: "assistant",
      content: [{ type: "tool-call", id: { deep: "SECRET_UNION" }, name: "b", input: "clean" }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.id.deep, PLACEHOLDER_RE)
  assert.equal(part.name, "b")
  assert.equal(part.input, "clean")
})

test("tool-result container under name does not leak", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: { deep: "SECRET_UNION" },
          result: { type: "text", value: "clean" },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.doesNotMatch(JSON.stringify(part), /SECRET_UNION/)
  assert.match(part.name.deep, PLACEHOLDER_RE)
  assert.equal(part.result.value, "clean")
})

test("content tool-result entry with an object mime does not leak", () => {
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          id: "r1",
          name: "list",
          result: { type: "content", value: [{ text: "ok", mime: { deep: "SECRET_UNION" } }] },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  const entry = messages[0].content[0].result.value[0]
  assert.doesNotMatch(JSON.stringify(messages[0].content[0]), /SECRET_UNION/)
  assert.match(entry.mime.deep, PLACEHOLDER_RE)
  assert.equal(entry.text, "ok")
})

test("regression: scalar identifier keys on a text part are left untouched", () => {
  const part = { type: "text", text: "hello", id: "abc", mime: "text/plain" }
  const messages = [{ role: "user", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(messages[0].content[0], part)
  assert.equal(part.id, "abc")
  assert.equal(part.mime, "text/plain")
  assert.equal(part.text, "hello")
})

/**
 * `toJSON` on structural containers (request, messages, content, system, message).
 * These are walked in place, so a hook on them would re-emit the original secret.
 */
test("toJSON on a content array is stripped and the content survives", () => {
  const content = [{ type: "text", text: "clean" }]
  content.toJSON = () => "SECRET_UNION"
  const request = { system: [], messages: [{ role: "user", content }] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  const out = request.messages[0].content
  assert.ok(Array.isArray(out))
  assert.equal(out.length, 1)
  assert.equal(out[0].type, "text")
  assert.equal(out[0].text, "clean")
})

test("toJSON on the messages array is stripped and the array keeps its length", () => {
  const messages = [{ role: "u", content: [{ type: "text", text: "clean" }] }]
  messages.toJSON = () => "SECRET_UNION"
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.ok(Array.isArray(request.messages))
  assert.equal(request.messages.length, 1)
  assert.equal(request.messages[0].role, "u")
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("toJSON on the request object itself does not throw and does not leak", () => {
  const request = {
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "clean" }] }],
    toJSON: () => "SECRET_UNION",
  }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages.length, 1)
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("toJSON on the system array is stripped and the system part survives", () => {
  const system = [{ type: "text", text: "clean" }]
  system.toJSON = () => "SECRET_UNION"
  const request = { system, messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.system.length, 1)
  assert.equal(request.system[0].type, "text")
  assert.equal(request.system[0].text, "clean")
})

test("toJSON as an own property of a message object does not leak and keeps role", () => {
  const messages = [
    {
      role: "u",
      content: [{ type: "text", text: "clean" }],
      toJSON: () => "SECRET_UNION",
    },
  ]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].role, "u")
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("toJSON inherited from a message class prototype does not leak and keeps role and content", () => {
  class Msg {
    constructor() {
      this.role = "u"
      this.content = [{ type: "text", text: "clean" }]
    }

    toJSON() {
      return "SECRET_UNION"
    }
  }
  const request = { system: [], messages: [new Msg()] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].role, "u")
  assert.ok(Array.isArray(request.messages[0].content))
  assert.equal(request.messages[0].content[0].type, "text")
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("regression: a request without toJSON keeps the identity of messages, message and content", () => {
  const content = [{ type: "text", text: "clean" }]
  const message = { role: "user", content }
  const messages = [message]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(request.messages, messages)
  assert.equal(request.messages[0], message)
  assert.equal(request.messages[0].content, content)
})

test("regression: secrets in system and text parts are both masked alongside the new strip calls", () => {
  const system = [{ type: "text", text: "key SECRET_UNION" }]
  const messages = [{ role: "user", content: [{ type: "text", text: "use SECRET_UNION" }] }]

  redactRequest({ system, messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.match(system[0].text, PLACEHOLDER_RE)
  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify({ system, messages }), /SECRET_UNION/)
})

// Deeply frozen structures: a frozen part inside a frozen container. These used
// to leak because the in-place write failed silently; now the container chain is
// copied and the original frozen objects are never mutated.

test("deep frozen: a frozen text part inside a frozen content array is masked without mutating the original", () => {
  const part = Object.freeze({ type: "text", text: "SECRET_UNION" })
  const content = Object.freeze([part])
  const messages = [{ role: "user", content }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify({ system: [], messages }), /SECRET_UNION/)
  assert.notStrictEqual(messages[0].content, content)
  assert.match(messages[0].content[0].text, PLACEHOLDER_RE)
  assert.equal(part.text, "SECRET_UNION")
})

test("deep frozen: a frozen text part inside a frozen system array is masked without mutating the original", () => {
  const part = Object.freeze({ type: "text", text: "SECRET_UNION" })
  const system = Object.freeze([part])
  const request = { system, messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.notStrictEqual(request.system, system)
  assert.match(request.system[0].text, PLACEHOLDER_RE)
  assert.equal(part.text, "SECRET_UNION")
})

test("deep frozen: a fully frozen message inside a plain messages array does not leak", () => {
  const message = Object.freeze({
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text: "SECRET_UNION" })]),
  })
  const messages = [message]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].content[0].text, PLACEHOLDER_RE)
  assert.equal(message.content[0].text, "SECRET_UNION")
})

test("deep frozen: a frozen tool-call part with frozen input does not leak", () => {
  const part = Object.freeze({
    type: "tool-call",
    id: "c1",
    name: "bash",
    input: Object.freeze({ command: "echo SECRET_UNION" }),
  })
  const messages = [{ role: "assistant", content: Object.freeze([part]) }]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].content[0].input.command, /^echo __VG_TEST_[0-9a-f]{12}__$/)
  assert.equal(part.input.command, "echo SECRET_UNION")
})

test("deep frozen: a frozen tool-result part with a frozen result does not leak", () => {
  const part = Object.freeze({
    type: "tool-result",
    id: "r1",
    name: "read",
    result: Object.freeze({ type: "text", value: "SECRET_UNION" }),
  })
  const messages = [{ role: "tool", content: Object.freeze([part]) }]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].content[0].result.value, PLACEHOLDER_RE)
  assert.equal(part.result.value, "SECRET_UNION")
})

test("deep frozen: a frozen unknown part inside a frozen array does not leak", () => {
  const part = Object.freeze({ type: "future-part", text: "SECRET_UNION" })
  const messages = [{ role: "user", content: Object.freeze([part]) }]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].content[0].type, "future-part")
  assert.match(request.messages[0].content[0].text, PLACEHOLDER_RE)
  assert.equal(part.text, "SECRET_UNION")
})

// KNOWN LIMITATION, not a masking guarantee: when the request object itself and
// its `system` and `messages` arrays are all frozen there is nowhere to write the
// masked copies. This test only pins that redaction does not throw. It does NOT
// assert that the secret is masked; the secret remains in the frozen original.
test("known limitation: a fully frozen request does not throw (no masking guarantee)", () => {
  const message = Object.freeze({
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text: "SECRET_UNION" })]),
  })
  const request = Object.freeze({
    system: Object.freeze([]),
    messages: Object.freeze([message]),
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))
})

test("frozen messages array is replaced by a masked copy written back to a mutable request", () => {
  // Arrange: the messages array is frozen (so it must be copied), the request is not.
  const messages = Object.freeze([
    Object.freeze({
      role: "user",
      content: Object.freeze([Object.freeze({ type: "text", text: "SECRET_UNION" })]),
    }),
  ])
  const request = { system: [], messages }

  // Act
  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  // Assert: the masked copy is written back, the frozen original is untouched.
  assert.equal(JSON.stringify(request).includes("SECRET_UNION"), false)
  assert.notEqual(request.messages, messages)
  assert.equal(Object.isFrozen(request.messages), false)
  assert.match(request.messages[0].content[0].text, PLACEHOLDER_RE)
  assert.equal(messages[0].content[0].text, "SECRET_UNION")
})

test("non-enumerable nested toJSON is detected and does not re-expose the secret", () => {
  // `JSON.stringify` calls a non-enumerable `toJSON`, but `Object.values` does not
  // list it. Without the explicit `hasToJSON` check the container looks plain, goes
  // through the in-place walk (which never visits the hook), and serialization
  // would emit the original secret. That is why this check must exist on its own.
  const session = makeSession()
  const { track } = makeTrack()
  const nested = {}
  Object.defineProperty(nested, "toJSON", { value: () => "SECRET_UNION", enumerable: false })
  const part = { type: "tool-call", id: "c1", name: "bash", input: { a: nested } }
  const messages = [{ role: "assistant", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content[0].type, "tool-call")
  assert.equal(messages[0].content[0].id, "c1")
  assert.equal(messages[0].content[0].name, "bash")
  assert.doesNotMatch(JSON.stringify(messages[0].content[0].input), /SECRET_UNION/)
})

test("function-valued property with its own toJSON does not re-expose the secret", () => {
  // A plain function is dropped by `JSON.stringify` (`{cb: fn}` -> `{}`), but a
  // function that carries its own `toJSON` is serialized through that hook. So a
  // function-valued property must go to the copy path, which never carries callables.
  const session = makeSession()
  const { track } = makeTrack()
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const part = { type: "tool-call", id: "c1", name: "bash", input: { cb: fn } }
  const messages = [{ role: "assistant", content: [part] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.notEqual(typeof messages[0].content[0].input.cb, "function")
  assert.equal(messages[0].content[0].id, "c1")
  assert.equal(messages[0].content[0].name, "bash")
})

test("callable text field of a text part is replaced by null, not serialized through toJSON", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [{ role: "user", content: [{ type: "text", text: fn }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content[0].text, null)
  assert.equal(messages[0].content[0].type, "text")
})

test("callable input of a tool-call is replaced by null and keeps id and name", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: fn }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  const part = messages[0].content[0]
  assert.equal(part.input, null)
  assert.equal(part.id, "c1")
  assert.equal(part.name, "bash")
})

test("callable result of a tool-result and callable result.value are both replaced by null", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const fnValue = () => "x"
  fnValue.toJSON = () => "SECRET_UNION"
  const messages = [
    {
      role: "tool",
      content: [
        { type: "tool-result", id: "r1", name: "read", result: fn },
        { type: "tool-result", id: "r2", name: "read", result: { type: "json", value: fnValue } },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content[0].result, null)
  assert.equal(messages[0].content[1].result.value, null)
  assert.equal(messages[0].content[0].id, "r1")
  assert.equal(messages[0].content[1].id, "r2")
})

test("callable text field of a system part is replaced by null", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const request = { system: [{ type: "text", text: fn }], messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.system[0].text, null)
  assert.equal(request.system[0].type, "text")
})

test("callable element of a content array is replaced by null and the array keeps its length", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [{ role: "user", content: [fn] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content.length, 1)
  assert.equal(messages[0].content[0], null)
})

test("callables in a content tool-result entry and in a non-array content value do not leak", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const listed = {
    role: "tool",
    content: [
      { type: "tool-result", id: "r1", name: "list", result: { type: "content", value: [{ text: "ok", extra: fn }] } },
    ],
  }
  const scalar = {
    role: "tool",
    content: [
      { type: "tool-result", id: "r2", name: "list", result: { type: "content", value: fn } },
    ],
  }
  const messages = [...listed.content, ...scalar.content].map((part) => ({ role: "tool", content: [part] }))

  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track))

  const entry = messages[0].content[0].result.value[0]
  assert.equal(entry.extra, null)
  assert.equal(entry.text, "ok")
  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
})

test("callable extra field of a known part is replaced by null", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "clean", extra: fn },
        { type: "tool-result", id: "r1", name: "b", result: { type: "text", value: "clean", extra: fn } },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content[0].extra, null)
  assert.equal(messages[0].content[0].text, "clean")
  assert.equal(messages[0].content[1].result.extra, null)
  assert.equal(messages[0].content[1].result.value, "clean")
})

test("callables inside a payload array are replaced by null and the array keeps its shape", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: { list: [fn] } }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  const input = messages[0].content[0].input
  assert.ok(Array.isArray(input.list))
  assert.equal(input.list.length, 1)
  assert.equal(input.list[0], null)
})

test("callables inside a nested payload array are replaced by null", () => {
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [{ role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", input: { list: [[fn]] } }] }]

  redactRequest({ system: [], messages }, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content[0].input.list[0][0], null)
})

/**
 * An inherited `toJSON` cannot be deleted, so `stripToJSON` must shadow it with an
 * own `undefined` property; otherwise `JSON.stringify` still calls the prototype hook.
 */
test("class request with an inherited toJSON is shadowed and does not leak", () => {
  class Request {
    constructor() {
      this.system = []
      this.messages = [{ role: "user", content: [{ type: "text", text: "clean" }] }]
    }

    toJSON() {
      return "SECRET_UNION"
    }
  }
  const request = new Request()
  const { track } = makeTrack()

  redactRequest(request, makePatterns(), makeSession(), track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages.length, 1)
  assert.equal(request.messages[0].role, "user")
  assert.equal(request.messages[0].content[0].text, "clean")
  assert.equal(typeof request.toJSON, "undefined")
})

/**
 * A frozen Array subclass cannot take the own `toJSON` shadow, so the copy path
 * runs. The copy must be a plain array: `slice()` would keep the subclass
 * (`Symbol.species`) and with it the inherited hook.
 */
test("frozen Array subclass used as system drops its inherited toJSON and keeps its elements", () => {
  class Parts extends Array {
    toJSON() {
      return "SECRET_UNION"
    }
  }
  const parts = new Parts()
  parts.push({ type: "text", text: "clean" })
  const request = { system: Object.freeze(parts), messages: [] }
  const { track } = makeTrack()

  redactRequest(request, makePatterns(), makeSession(), track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(Array.isArray(request.system), true)
  assert.equal(request.system.length, 1)
  assert.equal(request.system[0].type, "text")
  assert.equal(request.system[0].text, "clean")
})

/** Same as the system case, for a frozen Array subclass used as `content`. */
test("frozen Array subclass used as message content drops its inherited toJSON and keeps its elements", () => {
  class Parts extends Array {
    toJSON() {
      return "SECRET_UNION"
    }
  }
  const parts = new Parts()
  parts.push({ type: "text", text: "clean" })
  const request = { system: [], messages: [{ role: "user", content: Object.freeze(parts) }] }
  const { track } = makeTrack()

  redactRequest(request, makePatterns(), makeSession(), track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(Array.isArray(request.messages[0].content), true)
  assert.equal(request.messages[0].content.length, 1)
  assert.equal(request.messages[0].content[0].type, "text")
  assert.equal(request.messages[0].content[0].text, "clean")
})

/** A message class with an inherited `toJSON` is shadowed like the request itself. */
test("class message with an inherited toJSON is shadowed and keeps role and content", () => {
  class Message {
    constructor() {
      this.role = "user"
      this.content = [{ type: "text", text: "clean" }]
    }

    toJSON() {
      return "SECRET_UNION"
    }
  }
  const request = { system: [], messages: [new Message()] }
  const { track } = makeTrack()

  redactRequest(request, makePatterns(), makeSession(), track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].role, "user")
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("a callable with its own toJSON is dropped from a content tool result", () => {
  const session = makeSession()
  const { track } = makeTrack()
  // A plain function vanishes from JSON, but one carrying its own `toJSON` is
  // serialized through it and would re-expose the secret.
  const fn = () => "x"
  fn.toJSON = () => "SECRET_UNION"
  const messages = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result", id: "r1", name: "list",
          result: { type: "content", value: [fn] },
        },
      ],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(messages[0].content[0].result.value[0], null)
  assert.equal(messages[0].content[0].id, "r1")
  assert.equal(messages[0].content[0].name, "list")
})

test("a frozen Array subclass with a toJSON hook is copied by index, not iterated", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class HostileArray extends Array {
    toJSON() {
      return "SECRET_UNION"
    }

    [Symbol.iterator]() {
      throw new Error("iterator must not be called")
    }
  }
  const content = HostileArray.from([{ type: "text", text: "clean" }])
  content.toJSON = () => "SECRET_UNION" // own hook, so stripToJSON must run
  // Frozen, so stripToJSON cannot delete the own hook in place and must copy.
  Object.freeze(content)
  const messages = [{ role: "user", content }]

  // The copy must be index-based: spreading would call the throwing iterator,
  // and `slice()` would return a HostileArray through Symbol.species.
  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(messages), /SECRET_UNION/)
  assert.equal(Array.isArray(messages[0].content), true)
  assert.equal(messages[0].content.length, 1)
  assert.equal(messages[0].content.constructor, Array)
  assert.equal(messages[0].content[0].type, "text")
  assert.equal(messages[0].content[0].text, "clean")
})

test("a throwing messages getter does not abort the hook and system is still masked", () => {
  // A getter that throws on read must not escape the hook, and must not stop
  // the masking of the other request fields (here: `system`).
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [{ type: "text", text: "SECRET_UNION" }] }
  Object.defineProperty(request, "messages", {
    get() {
      throw new Error("messages boom")
    },
    enumerable: true,
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  // JSON.stringify(request) would hit the throwing getter, so check `system` alone.
  assert.doesNotMatch(JSON.stringify(request.system), /SECRET_UNION/)
  assert.match(request.system[0].text, PLACEHOLDER_RE)
})

test("a throwing system getter does not abort the hook and messages are still masked", () => {
  // A getter that throws on read must not escape the hook, and must not stop
  // the masking of the other request fields (here: `messages`).
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [{ role: "user", content: [{ type: "text", text: "SECRET_UNION" }] }]
  const request = { messages }
  Object.defineProperty(request, "system", {
    get() {
      throw new Error("system boom")
    },
    enumerable: true,
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request.messages), /SECRET_UNION/)
  assert.match(request.messages[0].content[0].text, PLACEHOLDER_RE)
})

/**
 * Message-level masking: `system` and `messages` in every shape they can arrive in,
 * string `content` (AI SDK v5 plain messages), and extra fields on a message.
 */
test("system as a plain string is masked and stays a string", () => {
  const request = { system: "You are helpful. Key: SECRET_UNION", messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(typeof request.system, "string")
  assert.ok(request.system.startsWith("You are helpful. Key: "))
  assert.match(request.system, PLACEHOLDER_RE)
})

test("system as an object is masked and stays an object", () => {
  const request = { system: { text: "SECRET_UNION" }, messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(typeof request.system, "object")
  assert.match(request.system.text, PLACEHOLDER_RE)
})

test("system as a nested array does not leak and stays an array", () => {
  const request = { system: [["SECRET_UNION"]], messages: [] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(Array.isArray(request.system), true)
  assert.equal(request.system.length, 1)
  assert.match(request.system[0][0], PLACEHOLDER_RE)
})

test("string message content is masked and stays a string", () => {
  const request = { system: [], messages: [{ role: "user", content: "my key is SECRET_UNION" }] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].role, "user")
  assert.equal(typeof request.messages[0].content, "string")
  assert.ok(request.messages[0].content.startsWith("my key is "))
  assert.match(request.messages[0].content, PLACEHOLDER_RE)
})

test("object message content is masked and keeps its shape", () => {
  const request = { system: [], messages: [{ role: "user", content: { text: "SECRET_UNION" } }] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(typeof request.messages[0].content, "object")
  assert.match(request.messages[0].content.text, PLACEHOLDER_RE)
})

test("extra string field on a message is masked, clean content part survives", () => {
  const request = {
    system: [],
    messages: [{ role: "u", content: [{ type: "text", text: "clean" }], meta: "SECRET_UNION" }],
  }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].meta, PLACEHOLDER_RE)
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("extra object field on a message is masked", () => {
  const request = {
    system: [],
    messages: [{ role: "u", content: [{ type: "text", text: "clean" }], providerMetadata: { token: "SECRET_UNION" } }],
  }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].providerMetadata.token, PLACEHOLDER_RE)
})

test("error field on an assistant message is masked and keeps the role", () => {
  const request = { system: [], messages: [{ role: "assistant", content: [], error: { message: "SECRET_UNION" } }] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].role, "assistant")
  assert.match(request.messages[0].error.message, PLACEHOLDER_RE)
})

test("messages as a string or as a single object are masked as a whole", () => {
  const asString = { system: [], messages: "SECRET_UNION" }
  redactRequest(asString, makePatterns(), makeSession(), makeTrack().track)
  assert.doesNotMatch(JSON.stringify(asString), /SECRET_UNION/)
  assert.equal(typeof asString.messages, "string")
  assert.match(asString.messages, PLACEHOLDER_RE)

  const asObject = { system: [], messages: { role: "u", content: "SECRET_UNION" } }
  redactRequest(asObject, makePatterns(), makeSession(), makeTrack().track)
  assert.doesNotMatch(JSON.stringify(asObject), /SECRET_UNION/)
  assert.equal(typeof asObject.messages, "object")
  assert.match(asObject.messages.content, PLACEHOLDER_RE)
})

test("mixed messages array masks string entries and keeps non-object primitives as they are", () => {
  const request = {
    system: [],
    messages: ["SECRET_UNION", { role: "u", content: "SECRET_UNION" }, null, 5],
  }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages.length, 4)
  assert.equal(typeof request.messages[0], "string")
  assert.match(request.messages[0], PLACEHOLDER_RE)
  assert.match(request.messages[1].content, PLACEHOLDER_RE)
  assert.equal(request.messages[2], null)
  assert.equal(request.messages[3], 5)
})

test("regression: a clean structured request keeps the identity of messages, message and content", () => {
  const content = [{ type: "text", text: "hello" }]
  const message = { role: "u", content }
  const messages = [message]
  const request = { system: [], messages }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(request.messages, messages)
  assert.equal(request.messages[0], message)
  assert.equal(request.messages[0].content, content)
  assert.equal(request.messages[0].content[0].text, "hello")
})

test("regression: a clean string content is left as is and the message object is kept", () => {
  const message = { role: "user", content: "hello" }
  const request = { system: [], messages: [message] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(request.messages[0], message)
  assert.equal(request.messages[0].content, "hello")
})

test("frozen message with an extra string field does not throw and is masked in a copy", () => {
  // A frozen message must not crash the hook; the mask lands in a copy.
  const message = Object.freeze({ role: "user", content: [], meta: "SECRET_UNION" })
  const request = { system: [], messages: [message] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].meta, PLACEHOLDER_RE)
  assert.equal(request.messages[0].role, "user")
  assert.equal(Array.isArray(request.messages[0].content), true)
})

test("frozen message with an extra object field masks the nested string", () => {
  const message = Object.freeze({
    role: "user",
    content: [],
    providerMetadata: Object.freeze({ token: "SECRET_UNION" }),
  })
  const request = { system: [], messages: [message] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.match(request.messages[0].providerMetadata.token, PLACEHOLDER_RE)
  assert.equal(request.messages[0].role, "user")
})

test("frozen message copy keeps protocol fields and nested content", () => {
  // The copy must carry id/role and the nested content array through unchanged.
  const message = Object.freeze({
    id: "msg_1",
    role: "assistant",
    content: Object.freeze([Object.freeze({ type: "text", text: "hello" })]),
    meta: "SECRET_UNION",
  })
  const request = { system: [], messages: [message] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].id, "msg_1")
  assert.equal(request.messages[0].role, "assistant")
  assert.equal(request.messages[0].content[0].text, "hello")
  assert.match(request.messages[0].meta, PLACEHOLDER_RE)
})

test("frozen message with its own toJSON does not leak the secret through serialization", () => {
  // stripToJSON must not move a custom toJSON into the copy; otherwise
  // JSON.stringify would call it and emit the secret again.
  const message = Object.freeze({
    role: "user",
    content: [{ type: "text", text: "clean" }],
    toJSON() {
      return "SECRET_UNION"
    },
  })
  const request = { system: [], messages: [message] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].role, "user")
  assert.equal(request.messages[0].content[0].text, "clean")
  assert.equal(typeof request.messages[0].toJSON, "undefined")
})

test("frozen content array with its own toJSON takes the copy path", () => {
  // Object.freeze makes the own toJSON non-replaceable, so stripping must copy the array.
  const content = Object.freeze(
    Object.assign([{ type: "text", text: "clean" }], {
      toJSON() {
        return "SECRET_UNION"
      },
    }),
  )
  const request = { system: [], messages: [{ role: "user", content }] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(Array.isArray(request.messages[0].content), true)
  assert.equal(request.messages[0].content.length, 1)
  assert.equal(request.messages[0].content[0].type, "text")
  assert.equal(request.messages[0].content[0].text, "clean")
})

test("frozen message without secrets keeps its identity", () => {
  // Regression: the copy path must only engage when something is actually masked.
  const message = Object.freeze({
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text: "hello" })]),
  })
  const request = { system: [], messages: [message] }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.equal(request.messages[0], message)
  assert.equal(request.messages[0].content[0].text, "hello")
})

test("a frozen part masks an extra field through a returned copy", () => {
  // `text` itself needs no change, so the only write is into an extra field. The
  // part is frozen, so `redactRemainingFields` must return a copy and `redactPart`
  // must return that copy; if the original is returned instead, the secret in the
  // extra field reaches the provider unmasked.
  const part = Object.freeze({ type: "text", text: "clean", extra: "SECRET_UNION" })
  const request = { system: [], messages: [{ role: "user", content: [part] }] }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_UNION/)
  assert.equal(request.messages[0].content[0].type, "text")
  assert.equal(request.messages[0].content[0].text, "clean")
  assert.match(request.messages[0].content[0].extra, PLACEHOLDER_RE)
  assert.notStrictEqual(request.messages[0].content[0], part)
})

test("media asset: a provider uuid in a ref source and providerMetadata does not drop the asset", () => {
  // A provider-issued UUID is a legitimate id: the uuid rule must not mask it
  // inside the functional `source`/`providerMetadata` shape, and the projection
  // check must not drop the asset because of it.
  const id = "7521488f-dafe-4a1b-9c3d-0e5f6a7b8c9d"
  const patterns = buildPatternSet({ builtin: ["uuid"], exclude: [] })
  class RefAsset {
    constructor() {
      this.source = { type: "ref", provider: "openai", id, mediaType: "image/png" }
      this.providerMetadata = { openai: { fileId: id } }
    }

    toJSON() {
      return { source: this.source, providerMetadata: this.providerMetadata }
    }
  }
  const messages = [{ role: "user", content: [{ type: "media", media: new RefAsset() }] }]

  redactRequest({ system: [], messages }, patterns, makeSession(), makeTrack().track)

  const part = messages[0].content[0]
  assert.notEqual(part.media, null)
  assert.equal(part.media.source.id, id)
  assert.equal(part.media.providerMetadata.openai.fileId, id)
  assert.ok(JSON.stringify(part).includes(id))
  assert.doesNotMatch(JSON.stringify(part), /__VG_/)
})

/** Minimal fixture carrying a secret for each V2 `ContentPart` type. */
function makePart(type) {
  switch (type) {
    case "text":
      return { type: "text", text: "SECRET_UNION" }
    case "reasoning":
      return { type: "reasoning", text: "SECRET_UNION" }
    case "compaction":
      return { type: "compaction", provider: "custom-provider", text: "SECRET_UNION" }
    case "tool-call":
      return { type: "tool-call", id: "c1", name: "bash", input: { command: "echo SECRET_UNION" } }
    case "tool-result":
      return { type: "tool-result", id: "r1", name: "bash", result: { type: "text", value: "SECRET_UNION" } }
    case "media":
      return { type: "media", filename: "SECRET_UNION.png", media: { source: { type: "url", url: "https://x.test/a.png" } } }
    case "effort":
      return { type: "effort", effort: "high" }
    default:
      return null
  }
}

// A boxed primitive or a byte container used to leak through *every* entry point
// of the hook, not just the fail-closed walk: the walk copied it key by key, and
// its keys are indices, so `{"0":"S","1":"E",…}` (or byte values) put the secret
// back together on the wire. These tests check the serialized request, because
// that is what the provider reads.

/** Rebuild a string from every leaf of a value, the way a reader could. */
function rebuild(node) {
  if (typeof node === "string") return node
  if (typeof node === "number") return String.fromCharCode(node)
  if (Array.isArray(node)) return node.map(rebuild).join("")
  if (node && typeof node === "object") return Object.keys(node).map((key) => rebuild(node[key])).join("")
  return ""
}

function wireSecret(request) {
  return rebuild(JSON.parse(JSON.stringify(request))).includes("SECRET_ALPHA")
}

test("a boxed String in any part or payload field never reaches the wire", () => {
  const cases = [
    ["text part", (request) => request.messages.push({ role: "user", content: [{ type: "text", text: new String("SECRET_ALPHA") }] })],
    ["unknown part", (request) => request.messages.push({ role: "user", content: [{ type: "future", text: new String("SECRET_ALPHA") }] })],
    ["tool-call input", (request) => request.messages.push({ role: "assistant", content: [{ type: "tool-call", name: "t", input: { v: new String("SECRET_ALPHA") } }] })],
    ["tool-result value", (request) => request.messages.push({ role: "tool", content: [{ type: "tool-result", name: "t", result: { type: "json", value: new String("SECRET_ALPHA") } }] })],
    ["system entry", (request) => request.system.push(new String("SECRET_ALPHA"))],
    ["options", (request) => { request.options = { v: new String("SECRET_ALPHA") } }],
    ["metadata", (request) => { request.metadata = { v: new String("SECRET_ALPHA") } }],
    ["tools default", (request) => { request.tools = { t: { description: "d", input: { type: "object", properties: {}, default: new String("SECRET_ALPHA") } } } }],
  ]

  for (const [name, setup] of cases) {
    const request = { sessionID: "s", model: "m", system: [], messages: [] }
    setup(request)
    redactRequest(request, makePatterns(), makeSession(), (source, base) => () => {})
    assert.equal(wireSecret(request), false, `${name} leaked a boxed String`)
  }
})

test("a byte container in any part or payload field is dropped, never copied", () => {
  const bytes = () => Buffer.from("SECRET_ALPHA")
  const cases = [
    ["text part", (request) => request.messages.push({ role: "user", content: [{ type: "text", text: bytes() }] })],
    ["unknown part", (request) => request.messages.push({ role: "user", content: [{ type: "future", text: bytes() }] })],
    ["tool-call input", (request) => request.messages.push({ role: "assistant", content: [{ type: "tool-call", name: "t", input: { v: bytes() } }] })],
    ["tool-result value", (request) => request.messages.push({ role: "tool", content: [{ type: "tool-result", name: "t", result: { type: "json", value: bytes() } }] })],
    ["system entry", (request) => request.system.push(bytes())],
    ["options", (request) => { request.options = { v: bytes() } }],
    ["metadata", (request) => { request.metadata = { v: bytes() } }],
    ["tools default", (request) => { request.tools = { t: { description: "d", input: { type: "object", properties: {}, default: bytes() } } } }],
  ]

  for (const [name, setup] of cases) {
    const request = { sessionID: "s", model: "m", system: [], messages: [] }
    setup(request)
    redactRequest(request, makePatterns(), makeSession(), (source, base) => () => {})
    assert.equal(wireSecret(request), false, `${name} leaked raw bytes`)
  }
})

test("a Proxy around a boxed String or a Buffer does not leak by index splitting", () => {
  const cases = [
    ["text part, proxied boxed String", (request) => request.messages.push({ role: "user", content: [{ type: "text", text: new Proxy(new String("SECRET_ALPHA"), {}) }] })],
    ["unknown part, proxied Buffer", (request) => request.messages.push({ role: "user", content: [{ type: "future", text: new Proxy(Buffer.from("SECRET_ALPHA"), {}) }] })],
    ["tool-result value, proxied boxed String", (request) => request.messages.push({ role: "tool", content: [{ type: "tool-result", name: "t", result: { type: "json", value: new Proxy(new String("SECRET_ALPHA"), {}) } }] })],
    ["options, proxied Buffer", (request) => { request.options = { v: new Proxy(Buffer.from("SECRET_ALPHA"), {}) } }],
  ]

  for (const [name, setup] of cases) {
    const request = { sessionID: "s", model: "m", system: [], messages: [] }
    setup(request)
    redactRequest(request, makePatterns(), makeSession(), (source, base) => () => {})
    assert.equal(wireSecret(request), false, `${name} leaked`)
  }
})

test("a Proxy cannot smuggle a boxed secret past the walk by inventing an extra key", () => {
  // This is the case that defeated a pure shape check: `ownKeys` adds a
  // non-index field, so "all keys are indices" answers false while the character
  // indices that leak the secret are still enumerable.
  const hostile = (target) =>
    new Proxy(target, {
      ownKeys: (t) => [...Reflect.ownKeys(t), "x"],
      getOwnPropertyDescriptor: (t, key) =>
        key === "x"
          ? { value: "extra", enumerable: true, configurable: true, writable: true }
          : Reflect.getOwnPropertyDescriptor(t, key),
    })

  const cases = [
    ["text part, proxied boxed String", (request) => request.messages.push({ role: "user", content: [{ type: "text", text: hostile(new String("SECRET_ALPHA")) }] })],
    ["unknown part, proxied Buffer", (request) => request.messages.push({ role: "user", content: [{ type: "future", text: hostile(Buffer.from("SECRET_ALPHA")) }] })],
    ["options, proxied boxed String", (request) => { request.options = { v: hostile(new String("SECRET_ALPHA")) } }],
    ["tool-result value, proxied Buffer", (request) => request.messages.push({ role: "tool", content: [{ type: "tool-result", name: "t", result: { type: "json", value: hostile(Buffer.from("SECRET_ALPHA")) } }] })],
  ]

  for (const [name, setup] of cases) {
    const request = { sessionID: "s", model: "m", system: [], messages: [] }
    setup(request)
    redactRequest(request, makePatterns(), makeSession(), (source, base) => () => {})
    assert.equal(wireSecret(request), false, `${name} leaked`)
  }
})

test("a revoked Proxy fails closed instead of aborting the request", () => {
  const { proxy, revoke } = Proxy.revocable({ token: "SECRET_ALPHA" }, {})
  revoke()

  const request = { sessionID: "s", model: "m", system: [], messages: [], options: { v: proxy } }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), (source, base) => () => {}))
  assert.equal(wireSecret(request), false)
})

test("the field walk reports under the source of its container", () => {
  // A part's leftover fields were masked by the `unknown` walk and a message's by
  // the `message` walk; both now share one loop, so the log source is the only
  // thing that still tells them apart. A refactor that unifies the loop must not
  // silently relabel either side.
  const session = makeSession()
  const { matches, track } = makeTrack()

  redactRequest(
    {
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "plain", extra: "SECRET_PART" }], custom: "SECRET_MESSAGE" }],
    },
    makePatterns(),
    session,
    track,
  )

  const byOriginal = (value) => matches.filter((m) => m.original === value).map((m) => m.source)
  assert.deepEqual(byOriginal("SECRET_PART"), ["unknown"], "a part's leftover field keeps the unknown source")
  assert.deepEqual(byOriginal("SECRET_MESSAGE"), ["message"], "a message's leftover field keeps the message source")
})

test("a request-level toJSON that cannot be stripped fails closed instead of shipping the hook", () => {
  // A frozen root rejects both `delete` and a shadowing assignment, so the
  // serialization hook survives on the object the caller keeps. It returns a
  // whole replacement payload, not one field, so the walk cannot repair it: the
  // hook must fail closed rather than let the request rewrite itself.
  const request = Object.freeze({
    sessionID: "s",
    model: "m",
    system: [],
    messages: [],
    toJSON() {
      return { leaked: "SECRET_ROOT" }
    },
  })

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), makeTrack().track),
    /could not strip the request-level toJSON hook/,
  )
})

test("a non-configurable own toJSON on the request also fails closed", () => {
  const request = { sessionID: "s", model: "m", system: [], messages: [] }
  Object.defineProperty(request, "toJSON", {
    value: () => ({ leaked: "SECRET_ROOT" }),
    configurable: false,
  })

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), makeTrack().track),
    /could not strip the request-level toJSON hook/,
  )
})

test("a writable root's toJSON is stripped in place and the request ships normally", () => {
  const session = makeSession()
  const request = {
    sessionID: "s",
    model: "m",
    system: [],
    messages: [{ role: "user", content: "SECRET_ALPHA" }],
    toJSON() {
      return { leaked: "SECRET_ROOT" }
    },
  }

  redactRequest(request, makePatterns(), session, makeTrack().track)

  assert.equal(typeof request.toJSON, "undefined", "the hook is removed from the live object")
  const wire = JSON.stringify(request)
  assert.doesNotMatch(wire, /SECRET_ROOT/)
  assert.doesNotMatch(wire, /SECRET_ALPHA/)
})

test("a frozen root without a toJSON still degrades silently rather than throwing", () => {
  // The documented limitation: Immer hands over deeply frozen state, so a sealed
  // request must not turn every call into an outage. Only the *hook* case fails.
  const request = Object.freeze({ system: [], messages: [] })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))
})

test("a throwing getter on a message does not escape the hook and the other fields are still masked", () => {
  const session = makeSession()
  const message = { role: "user", content: "SECRET_CONTENT" }
  Object.defineProperty(message, "boom", {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error("trap")
    },
  })
  message.extra = "SECRET_EXTRA"
  const messages = [message]

  // A part is wrapped by redactEntry's try/catch; a message is not, so an
  // unguarded read used to abort the whole hook and leave every later field in
  // cleartext.
  assert.doesNotThrow(() => redactRequest({ system: [], messages }, makePatterns(), session, makeTrack().track))

  assert.match(messages[0].content, PLACEHOLDER_RE, "the body is masked")
  assert.match(messages[0].extra, PLACEHOLDER_RE, "the field after the throwing getter is still masked")
})

test("a non-function toJSON value is data and is masked like any other field", () => {
  const session = makeSession()
  const part = { type: "text", text: "ok", toJSON: "SECRET_PART_TOJSON" }
  const message = { role: "user", content: [part], toJSON: "SECRET_MESSAGE_TOJSON" }
  const messages = [message]

  redactRequest({ system: [], messages }, makePatterns(), session, makeTrack().track)

  // `JSON.stringify` only calls a *function* toJSON; a string is an ordinary
  // field that ships verbatim, so skipping the key by name leaked it.
  assert.match(messages[0].content[0].toJSON, PLACEHOLDER_RE)
  assert.match(messages[0].toJSON, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(messages), /SECRET_PART_TOJSON|SECRET_MESSAGE_TOJSON/)
})
