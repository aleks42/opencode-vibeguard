import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import plugin from "../src/index.js"

/** Config used by the enabled tests: one custom rule, logging off. */
const ENABLED_CONFIG = {
  enabled: true,
  log: { enabled: false },
  patterns: { regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] },
}

/** Config used by the inert-config test. */
const DISABLED_CONFIG = {
  enabled: false,
  patterns: { regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] },
}

/** Minimal stand-in for the V2 plugin Context: records every registered hook. */
function makeContext(directory) {
  const sessionHooks = new Map()
  const toolHooks = new Map()
  const calls = []
  return {
    calls,
    sessionHooks,
    toolHooks,
    app: { version: "test", name: "opencode" },
    location: { directory },
    session: {
      hook: async (name, callback) => {
        calls.push(["session", name])
        sessionHooks.set(name, callback)
        return { dispose: async () => {} }
      },
    },
    tool: {
      hook: async (name, callback) => {
        calls.push(["tool", name])
        toolHooks.set(name, callback)
        return { dispose: async () => {} }
      },
    },
  }
}

/**
 * Run `fn` against a fresh temp project directory. When `config` is given it is
 * written as `<dir>/vibeguard.config.json`, which `loadConfig` picks up from
 * `ctx.location.directory`. Temp dirs (rather than checked-in fixtures) keep the
 * suite working from a clean checkout, where the bare `vibeguard.config.json`
 * rule in `.gitignore` would otherwise leave fixture configs untracked.
 */
async function withProject(config, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibeguard-plugin-"))
  // `OPENCODE_VIBEGUARD_CONFIG` is checked before the project file, so a value
  // inherited from the ambient environment would override the config under test.
  const previousEnv = process.env.OPENCODE_VIBEGUARD_CONFIG
  delete process.env.OPENCODE_VIBEGUARD_CONFIG
  try {
    if (config) writeFileSync(path.join(dir, "vibeguard.config.json"), JSON.stringify(config), "utf8")
    return await fn(dir)
  } finally {
    if (previousEnv === undefined) delete process.env.OPENCODE_VIBEGUARD_CONFIG
    else process.env.OPENCODE_VIBEGUARD_CONFIG = previousEnv
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Run `fn` with an empty home directory so the global config lookup
 * (`~/.config/opencode/vibeguard.config.json`) cannot find the real file.
 * Both `HOME` (POSIX) and `USERPROFILE` (Windows) are redirected.
 */
async function withEmptyHome(fn) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibeguard-home-"))
  const previousHome = process.env.HOME
  const previousUserProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    return await fn(home)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousUserProfile
    rmSync(home, { recursive: true, force: true })
  }
}

test("plugin exposes the expected identity", () => {
  assert.equal(plugin.id, "vibeguard")
  assert.equal(typeof plugin.setup, "function")
})

test("enabled config registers all redact hooks plus tool restore", async () => {
  await withProject(ENABLED_CONFIG, async (dir) => {
    const ctx = makeContext(dir)
    const cleanup = await plugin.setup(ctx)

    assert.equal(cleanup, undefined)
    assert.deepEqual([...ctx.sessionHooks.keys()].sort(), ["compaction", "context", "generate", "title"])
    assert.deepEqual([...ctx.toolHooks.keys()], ["execute.before"])
    assert.equal(ctx.calls.length, 5)
  })
})

test("disabled config leaves the plugin inert", async () => {
  await withProject(DISABLED_CONFIG, async (dir) => {
    const ctx = makeContext(dir)
    await plugin.setup(ctx)
    assert.equal(ctx.calls.length, 0)
  })
})

test("no config anywhere leaves the plugin inert", async () => {
  await withEmptyHome(async () => {
    await withProject(null, async (dir) => {
      const ctx = makeContext(dir)
      await plugin.setup(ctx)
      assert.equal(ctx.calls.length, 0)
    })
  })
})

test("context hook redacts the transcript and tool hook restores real args", async () => {
  await withProject(ENABLED_CONFIG, async (dir) => {
    const ctx = makeContext(dir)
    await plugin.setup(ctx)

    const contextEvent = {
      sessionID: "ses_test_1",
      system: [{ type: "text", text: "system SECRET_QUEBEC" }],
      messages: [{ role: "user", content: [{ type: "text", text: "prompt SECRET_ROMEO" }] }],
    }

    await ctx.sessionHooks.get("context")(contextEvent)

    const maskedSystem = contextEvent.system[0].text
    const maskedPrompt = contextEvent.messages[0].content[0].text
    assert.doesNotMatch(maskedSystem, /SECRET_QUEBEC/)
    assert.doesNotMatch(maskedPrompt, /SECRET_ROMEO/)
    assert.match(maskedSystem, /__VG_TEST_[0-9a-f]{12}__/)
    assert.match(maskedPrompt, /__VG_TEST_[0-9a-f]{12}__/)

    // A tool called with the masked args must receive the real values locally.
    const toolEvent = {
      tool: "bash",
      sessionID: "ses_test_1",
      agent: "build",
      messageID: "msg_1",
      id: "call_1",
      input: { command: `echo ${maskedPrompt} and ${maskedSystem}` },
    }
    await ctx.toolHooks.get("execute.before")(toolEvent)

    assert.equal(toolEvent.input.command, "echo prompt SECRET_ROMEO and system SECRET_QUEBEC")
  })
})

test("a retyped placeholder still reaches the tool as the real value", async () => {
  // End-to-end through the plugin's own hooks, reproducing the reported bug: the
  // model retypes the placeholder in lowercase while building a path, and before
  // the fix the tool received the literal placeholder (a 404 on the folder).
  await withProject(ENABLED_CONFIG, async (dir) => {
    const ctx = makeContext(dir)
    await plugin.setup(ctx)

    const contextEvent = {
      sessionID: "ses_retyped",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "open SECRET_UNIFORM" }] }],
    }
    await ctx.sessionHooks.get("context")(contextEvent)

    const placeholder = contextEvent.messages[0].content[0].text.match(/__VG_TEST_[0-9a-f]{12}__/)[0]
    const retyped = placeholder.toLowerCase()

    const toolEvent = {
      tool: "bash",
      sessionID: "ses_retyped",
      agent: "build",
      messageID: "msg_1",
      id: "call_1",
      input: { command: `ls ${retyped}.bcl` },
    }
    await ctx.toolHooks.get("execute.before")(toolEvent)

    assert.equal(toolEvent.input.command, "ls SECRET_UNIFORM.bcl")
    assert.doesNotMatch(toolEvent.input.command, /__vg_test_/i)
  })
})

test("per-session placeholder maps stay isolated", async () => {
  await withProject(ENABLED_CONFIG, async (dir) => {
    const ctx = makeContext(dir)
    await plugin.setup(ctx)
    const context = ctx.sessionHooks.get("context")

    const a = { sessionID: "ses_a", system: [], messages: [{ role: "user", content: [{ type: "text", text: "SECRET_SIERRA" }] }] }
    const b = { sessionID: "ses_b", system: [], messages: [{ role: "user", content: [{ type: "text", text: "SECRET_TANGO" }] }] }
    await context(a)
    await context(b)

    const maskedInA = a.messages[0].content[0].text
    const toolInB = { tool: "bash", sessionID: "ses_b", input: { command: maskedInA } }
    await ctx.toolHooks.get("execute.before")(toolInB)

    // Session B has no mapping for A's placeholder, so nothing is restored.
    assert.equal(toolInB.input.command, maskedInA)
    assert.match(toolInB.input.command, /__VG_TEST_/)

    // Session A does have it.
    const toolInA = { tool: "bash", sessionID: "ses_a", input: { command: maskedInA } }
    await ctx.toolHooks.get("execute.before")(toolInA)
    assert.equal(toolInA.input.command, "SECRET_SIERRA")
  })
})

test("every redact hook kind is wired to the same behaviour", async () => {
  await withProject(ENABLED_CONFIG, async (dir) => {
    const ctx = makeContext(dir)
    await plugin.setup(ctx)

    for (const kind of ["compaction", "generate", "title"]) {
      const event = {
        sessionID: `ses_${kind}`,
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: `via ${kind} SECRET_UNIFORM` }] }],
      }
      await ctx.sessionHooks.get(kind)(event)
      assert.doesNotMatch(event.messages[0].content[0].text, /SECRET_UNIFORM/, kind)
    }
  })
})
