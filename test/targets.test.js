import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactRequest, restoreToolInput } from "../src/targets.js"

const PLACEHOLDER_RE = /__VG_TEST_[a-f0-9]{12}__/

function makePatterns() {
  return buildPatternSet({ regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] })
}

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 0, maxMappings: 100 })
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

  assert.doesNotMatch(system[0].text, /SECRET_ALPHA/)
  assert.equal(system[0].text, `key is ${session.lookupReverse("SECRET_ALPHA")}`)
  assert.equal(system[1].text, "nothing here")
})

test("redacts text and reasoning, leaves media and effort intact", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const media = { type: "media", media: { source: { type: "url", url: "https://example.test/a.png" } } }
  const effort = { type: "effort", effort: "high" }
  const messages = [
    {
      id: "msg_1",
      role: "user",
      content: [{ type: "text", text: "token SECRET_BRAVO" }, media, effort],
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
  assert.equal(messages[0].content[1], media)
  assert.deepEqual(messages[0].content[2], effort)
  assert.match(messages[1].content[0].text, PLACEHOLDER_RE)
  assert.match(messages[1].content[1].text, PLACEHOLDER_RE)
  assert.equal(messages[1].content[1].encrypted, "opaque-blob")
  // Identity fields must survive untouched.
  assert.equal(messages[0].id, "msg_1")
  assert.equal(messages[0].role, "user")
  assert.equal(messages[1].role, "assistant")
})

test("redacts compaction text but leaves null and encrypted summaries alone", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    { role: "user", content: [{ type: "compaction", provider: "p", id: "c1", text: "summary: SECRET_ECHO" }] },
    { role: "user", content: [{ type: "compaction", provider: "p", text: null }] },
    { role: "user", content: [{ type: "compaction", provider: "p", encrypted: "abc" }] },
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

test("the same original keeps one placeholder across part types", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    { role: "user", content: [{ type: "text", text: "SECRET_NOVEMBER" }] },
    { role: "tool", content: [{ type: "tool-result", id: "r", name: "bash", result: { type: "text", value: "SECRET_NOVEMBER" } }] },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.equal(messages[0].content[0].text, messages[1].content[0].result.value)
})

test("never re-wraps an existing placeholder", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const existing = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")
  const messages = [{ role: "user", content: [{ type: "text", text: `already ${existing}` }] }]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  assert.equal(messages[0].content[0].text, `already ${existing}`)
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
    redactRequest({ system: [], messages: [{ content: [{ type: "tool-result", id: "x", name: "y" }] }] }, patterns, session, track),
  )
})

test("restoreToolInput walks nested args and string inputs", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_PAPA", "TEST")
  const restored = []
  const onRestore = (r) => restored.push(r)

  const args = { path: "x.txt", nested: { list: [placeholder, { deep: `pre ${placeholder}` }] }, count: 7, flag: true }
  const out = restoreToolInput(args, session, onRestore)

  assert.equal(out, args)
  assert.equal(args.nested.list[0], "SECRET_PAPA")
  assert.equal(args.nested.list[1].deep, "pre SECRET_PAPA")
  assert.equal(args.count, 7)
  assert.equal(args.flag, true)
  assert.equal(restored.length, 2)
  assert.ok(restored.every((r) => r.category === "TEST"))
  assert.ok(restored.some((r) => r.field === "nested.list[0]"))

  assert.equal(restoreToolInput(placeholder, session), "SECRET_PAPA")
  assert.equal(restoreToolInput(42, session), 42)
  assert.equal(restoreToolInput(null, session), null)
})

test("plugin end-to-end: redacts the transcript, restores real tool args", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibeguard-targets-"))
  const previousConfig = process.env.OPENCODE_VIBEGUARD_CONFIG
  try {
    writeFakePluginConfig(root)
    process.env.OPENCODE_VIBEGUARD_CONFIG = path.join(root, "vibeguard.config.json")

    const { default: plugin } = await import("../src/index.js")
    const ctx = makeContext(root)
    await plugin.setup(ctx)

    assert.deepEqual([...ctx.sessionHooks.keys()].sort(), ["compaction", "context", "generate", "title"])
    assert.deepEqual([...ctx.toolHooks.keys()], ["execute.before"])

    const event = {
      sessionID: "ses_e2e",
      system: [{ type: "text", text: "host SECRET_QUEBEC" }],
      messages: [{ role: "user", content: [{ type: "text", text: "prompt SECRET_ROMEO" }] }],
    }
    await ctx.sessionHooks.get("context")(event)

    const maskedSystem = event.system[0].text
    const maskedPrompt = event.messages[0].content[0].text
    assert.doesNotMatch(maskedSystem, /SECRET_QUEBEC/)
    assert.doesNotMatch(maskedPrompt, /SECRET_ROMEO/)

    const toolEvent = { tool: "bash", sessionID: "ses_e2e", input: { command: `echo ${maskedPrompt} / ${maskedSystem}` } }
    await ctx.toolHooks.get("execute.before")(toolEvent)

    assert.equal(toolEvent.input.command, "echo prompt SECRET_ROMEO / host SECRET_QUEBEC")
  } finally {
    if (previousConfig === undefined) delete process.env.OPENCODE_VIBEGUARD_CONFIG
    else process.env.OPENCODE_VIBEGUARD_CONFIG = previousConfig
    rmSync(root, { recursive: true, force: true })
  }
})

test("plugin end-to-end: per-session placeholder maps stay isolated", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibeguard-isolation-"))
  const previousConfig = process.env.OPENCODE_VIBEGUARD_CONFIG
  try {
    writeFakePluginConfig(root)
    process.env.OPENCODE_VIBEGUARD_CONFIG = path.join(root, "vibeguard.config.json")

    const { default: plugin } = await import("../src/index.js")
    const ctx = makeContext(root)
    await plugin.setup(ctx)
    const context = ctx.sessionHooks.get("context")
    const before = ctx.toolHooks.get("execute.before")

    const a = { sessionID: "ses_a", system: [], messages: [{ role: "user", content: [{ type: "text", text: "SECRET_SIERRA" }] }] }
    const b = { sessionID: "ses_b", system: [], messages: [{ role: "user", content: [{ type: "text", text: "SECRET_TANGO" }] }] }
    await context(a)
    await context(b)

    const maskedInA = a.messages[0].content[0].text

    const toolInB = { tool: "bash", sessionID: "ses_b", input: { command: maskedInA } }
    await before(toolInB)
    assert.equal(toolInB.input.command, maskedInA, "no mapping in session B")

    const toolInA = { tool: "bash", sessionID: "ses_a", input: { command: maskedInA } }
    await before(toolInA)
    assert.equal(toolInA.input.command, "SECRET_SIERRA")
  } finally {
    if (previousConfig === undefined) delete process.env.OPENCODE_VIBEGUARD_CONFIG
    else process.env.OPENCODE_VIBEGUARD_CONFIG = previousConfig
    rmSync(root, { recursive: true, force: true })
  }
})

test("plugin is inert without an enabled config", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibeguard-noop-"))
  const previousConfig = process.env.OPENCODE_VIBEGUARD_CONFIG
  try {
    writeFakePluginConfig(root, { enabled: false })
    process.env.OPENCODE_VIBEGUARD_CONFIG = path.join(root, "vibeguard.config.json")

    const { default: plugin } = await import("../src/index.js")
    const ctx = makeContext(root)
    await plugin.setup(ctx)

    assert.equal(ctx.sessionHooks.size, 0)
    assert.equal(ctx.toolHooks.size, 0)
  } finally {
    if (previousConfig === undefined) delete process.env.OPENCODE_VIBEGUARD_CONFIG
    else process.env.OPENCODE_VIBEGUARD_CONFIG = previousConfig
    rmSync(root, { recursive: true, force: true })
  }
})

function writeFakePluginConfig(root, extra = {}) {
  writeFileSync(
    path.join(root, "vibeguard.config.json"),
    JSON.stringify({
      enabled: true,
      log: { enabled: false },
      patterns: { regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] },
      ...extra,
    }),
    "utf8",
  )
}

function makeContext(directory) {
  const sessionHooks = new Map()
  const toolHooks = new Map()
  return {
    sessionHooks,
    toolHooks,
    location: { directory },
    session: { hook: async (name, callback) => void sessionHooks.set(name, callback) },
    tool: { hook: async (name, callback) => void toolHooks.set(name, callback) },
  }
}
