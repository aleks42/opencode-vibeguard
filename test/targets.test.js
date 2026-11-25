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

test("redacts text and reasoning content parts, keeps media/effort intact", () => {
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
 * The plugin must either redact the part or skip it on purpose (media/effort).
 * A new free-form part type must not pass through silently: the fail-closed
 * `default` branch redacts unknown string fields. If V2 adds or renames a part
 * type, review this list and `SKIP_PART_TYPES` in `src/targets.js` together.
 */
const KNOWN_REDACTED_PARTS = ["text", "tool-call", "tool-result", "reasoning", "compaction"]
const KNOWN_SKIPPED_PARTS = ["media", "effort"]

test("V2 ContentPart union: every known type is either redacted or a deliberate skip", () => {
  for (const type of [...KNOWN_REDACTED_PARTS, ...KNOWN_SKIPPED_PARTS]) {
    const part = makePart(type)
    assert.ok(part, `missing fixture for ContentPart type: ${type}`)
  }
  assert.deepEqual(
    [...KNOWN_REDACTED_PARTS, ...KNOWN_SKIPPED_PARTS].sort(),
    ["compaction", "effort", "media", "reasoning", "text", "tool-call", "tool-result"],
  )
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

test("known non-text parts are left untouched", () => {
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
