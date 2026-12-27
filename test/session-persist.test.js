import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { loadConfig } from "../src/config.js"
import plugin from "../src/index.js"

/** Config used by the enabled plugin tests: one custom rule, logging off. */
function persistConfig(overrides = {}) {
  return {
    enabled: true,
    log: { enabled: false },
    session: { persist: { enabled: true, retention_days: 14 } },
    patterns: { regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }], exclude: [] },
    ...overrides,
  }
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

function saveEnv(names) {
  const saved = {}
  for (const name of names) saved[name] = process.env[name]
  return saved
}

function restoreEnv(saved) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function rmQuietly(dir) {
  if (dir) rmSync(dir, { recursive: true, force: true })
}

/**
 * Run `fn` against a fresh temp project dir plus a separate temp data dir
 * (`XDG_DATA_HOME`). HOME/USERPROFILE point at the empty project dir, so the
 * global config lookup can never find the real config, and
 * `OPENCODE_VIBEGUARD_CONFIG` is unset so it cannot override the file under
 * test. The project config is written as `<dir>/vibeguard.config.json`.
 */
async function withPersistProject({ config, writeConfig = true }, fn) {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), "vibeguard-persist-project-"))
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), "vibeguard-persist-data-"))
  const saved = saveEnv(["OPENCODE_VIBEGUARD_CONFIG", "HOME", "USERPROFILE", "XDG_DATA_HOME"])
  delete process.env.OPENCODE_VIBEGUARD_CONFIG
  process.env.HOME = projectDir
  process.env.USERPROFILE = projectDir
  process.env.XDG_DATA_HOME = dataRoot
  try {
    if (writeConfig) {
      writeFileSync(path.join(projectDir, "vibeguard.config.json"), JSON.stringify(config), "utf8")
    }
    return await fn({ projectDir, dataRoot })
  } finally {
    restoreEnv(saved)
    rmQuietly(projectDir)
    rmQuietly(dataRoot)
  }
}

/** Recursively list every file under `root` (empty when the tree is absent). */
function listFiles(root) {
  if (!existsSync(root)) return []
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) found.push(full)
    }
  }
  walk(root)
  return found.sort()
}

// ---------------------------------------------------------------------------
// loadConfig: session.persist normalization
// ---------------------------------------------------------------------------

const PERSIST_CASES = [
  { name: "persist is absent", session: { ttl: "1h" }, expected: { enabled: false, retentionDays: 14 } },
  { name: "persist is false", session: { persist: false }, expected: { enabled: false, retentionDays: 14 } },
  { name: "persist is true", session: { persist: true }, expected: { enabled: true, retentionDays: 14 } },
  {
    name: "persist object with enabled true and retention_days 7",
    session: { persist: { enabled: true, retention_days: 7 } },
    expected: { enabled: true, retentionDays: 7 },
  },
  {
    name: "persist object with enabled true and retention_days 0 (keep forever)",
    session: { persist: { enabled: true, retention_days: 0 } },
    expected: { enabled: true, retentionDays: 0 },
  },
  {
    name: "persist object without enabled stays disabled but keeps a valid retention",
    session: { persist: { retention_days: 30 } },
    expected: { enabled: false, retentionDays: 30 },
  },
  {
    name: "persist object with enabled false stays disabled",
    session: { persist: { enabled: false, retention_days: 3 } },
    expected: { enabled: false, retentionDays: 3 },
  },
  {
    name: "persist object with a negative retention falls back to 14",
    session: { persist: { enabled: true, retention_days: -5 } },
    expected: { enabled: true, retentionDays: 14 },
  },
  {
    name: "persist object with a non-numeric retention falls back to 14",
    session: { persist: { enabled: true, retention_days: "30" } },
    expected: { enabled: true, retentionDays: 14 },
  },
  {
    name: "persist object with a fractional retention keeps it",
    session: { persist: { enabled: true, retention_days: 2.5 } },
    expected: { enabled: true, retentionDays: 2.5 },
  },
  { name: "session is absent", session: undefined, expected: { enabled: false, retentionDays: 14 } },
  { name: "session is null", session: null, expected: { enabled: false, retentionDays: 14 } },
  { name: "session is a string", session: "persist", expected: { enabled: false, retentionDays: 14 } },
]

for (const { name, session, expected } of PERSIST_CASES) {
  test(`loadConfig persist normalization: ${name}`, async () => {
    await withPersistProject(
      { config: { enabled: true, session, log: { enabled: false } } },
      async ({ projectDir }) => {
        // Act
        const config = await loadConfig(projectDir)

        // Assert
        assert.deepEqual(config.persist, expected)
        assert.equal(config.enabled, true)
        assert.equal(config.loadedFrom, path.join(projectDir, "vibeguard.config.json"))
      },
    )
  })
}

test("loadConfig yields the disabled persist defaults when there is no config file", async () => {
  await withPersistProject({ config: null, writeConfig: false }, async ({ projectDir }) => {
    const config = await loadConfig(projectDir)
    assert.equal(config.enabled, false)
    assert.deepEqual(config.persist, { enabled: false, retentionDays: 14 })
    assert.equal(config.loadedFrom, "")
  })
})

// ---------------------------------------------------------------------------
// Plugin end-to-end: persistence across a simulated restart
// ---------------------------------------------------------------------------

test("persisted session restores an old placeholder after a restart and stays stable", async () => {
  await withPersistProject({ config: persistConfig() }, async ({ projectDir, dataRoot }) => {
    const storeDir = path.join(dataRoot, "opencode", "vibeguard", "sessions")

    // --- Process #1: redact, capture the placeholder, verify it persisted.
    const ctx1 = makeContext(projectDir)
    await plugin.setup(ctx1)
    assert.equal(ctx1.calls.length, 5)

    const contextEvent = {
      sessionID: "ses_persist_1",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "key SECRET_ALPHA please" }] }],
    }
    await ctx1.sessionHooks.get("context")(contextEvent)

    const masked = contextEvent.messages[0].content[0].text
    const placeholderMatch = masked.match(/__VG_TEST_[0-9a-f]{12}__/)
    assert.ok(placeholderMatch, `expected a placeholder in: ${masked}`)
    assert.doesNotMatch(masked, /SECRET_ALPHA/)
    const placeholder = placeholderMatch[0]

    // The mapping (and the secret that minted it) reached disk, atomically.
    const filesAfterFirstRun = listFiles(storeDir)
    assert.equal(filesAfterFirstRun.length, 1, `expected one session file, got: ${filesAfterFirstRun}`)
    assert.match(path.basename(filesAfterFirstRun[0]), /^[0-9a-f]{32}\.json$/)
    const record = JSON.parse(readFileSync(filesAfterFirstRun[0], "utf8"))
    assert.equal(record.version, 1)
    assert.equal(record.session_id, "ses_persist_1")
    assert.match(record.secret, /^[0-9a-f]{64}$/)
    assert.deepEqual(record.mappings, [{ placeholder, original: "SECRET_ALPHA" }])

    // --- Process #2 (simulated restart): fresh plugin instance, same data dir.
    const ctx2 = makeContext(projectDir)
    await plugin.setup(ctx2)

    // (a) Compacted transcript: the placeholder arrives with no original anywhere.
    const toolEvent = {
      tool: "bash",
      sessionID: "ses_persist_1",
      agent: "build",
      messageID: "msg_2",
      id: "call_2",
      input: { command: `echo ${placeholder}` },
    }
    await ctx2.toolHooks.get("execute.before")(toolEvent)
    assert.equal(toolEvent.input.command, "echo SECRET_ALPHA")

    // (b) A fresh request carrying the same real value re-mints the SAME placeholder.
    const afterRestart = {
      sessionID: "ses_persist_1",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "again SECRET_ALPHA now" }] }],
    }
    await ctx2.sessionHooks.get("context")(afterRestart)
    const maskedAfterRestart = afterRestart.messages[0].content[0].text
    assert.equal(maskedAfterRestart.match(/__VG_TEST_[0-9a-f]{12}__/)[0], placeholder)
    assert.doesNotMatch(maskedAfterRestart, /SECRET_ALPHA/)

    // (c) A brand-new secret still redacts under a different placeholder.
    const fresh = {
      sessionID: "ses_persist_1",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "other SECRET_BRAVO" }] }],
    }
    await ctx2.sessionHooks.get("context")(fresh)
    const maskedFresh = fresh.messages[0].content[0].text
    const freshPlaceholder = maskedFresh.match(/__VG_TEST_[0-9a-f]{12}__/)
    assert.ok(freshPlaceholder, `expected a placeholder in: ${maskedFresh}`)
    assert.notEqual(freshPlaceholder[0], placeholder)
    assert.doesNotMatch(maskedFresh, /SECRET_BRAVO/)

    // (d) …and that new mapping is persisted too (revision change -> save).
    const recordAfter = JSON.parse(readFileSync(listFiles(storeDir)[0], "utf8"))
    assert.equal(recordAfter.secret, record.secret)
    assert.equal(recordAfter.mappings.length, 2)
    assert.ok(
      recordAfter.mappings.some(
        (m) => m.placeholder === freshPlaceholder[0] && m.original === "SECRET_BRAVO",
      ),
      `expected the new mapping on disk, got: ${JSON.stringify(recordAfter.mappings)}`,
    )

    // (e) …so a third process restores the never-seen-in-this-process placeholder.
    const ctx3 = makeContext(projectDir)
    await plugin.setup(ctx3)
    const toolEvent3 = {
      tool: "bash",
      sessionID: "ses_persist_1",
      agent: "build",
      messageID: "msg_3",
      id: "call_3",
      input: { command: `echo ${freshPlaceholder[0]}` },
    }
    await ctx3.toolHooks.get("execute.before")(toolEvent3)
    assert.equal(toolEvent3.input.command, "echo SECRET_BRAVO")

    // No temp files are ever left behind.
    assert.equal(
      listFiles(storeDir).filter((f) => f.endsWith(".tmp")).length,
      0,
      "atomic writes must not leave .tmp files",
    )
    assert.equal(listFiles(storeDir).length, 1)
  })
})

test("persist disabled writes no files to the data directory", async () => {
  for (const [name, config] of [
    ["persist absent", persistConfig({ session: { ttl: "1h" } })],
    ["persist false", persistConfig({ session: { persist: false } })],
  ]) {
    await withPersistProject({ config }, async ({ projectDir, dataRoot }) => {
      const ctx = makeContext(projectDir)
      await plugin.setup(ctx)

      // The plugin still redacts and restores, just in memory only.
      const contextEvent = {
        sessionID: "ses_ephemeral",
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "key SECRET_ALPHA" }] }],
      }
      await ctx.sessionHooks.get("context")(contextEvent)
      const masked = contextEvent.messages[0].content[0].text
      assert.doesNotMatch(masked, /SECRET_ALPHA/, name)
      assert.match(masked, /__VG_TEST_[0-9a-f]{12}__/, name)

      const placeholder = masked.match(/__VG_TEST_[0-9a-f]{12}__/)
      assert.ok(placeholder, name)
      const toolEvent = {
        tool: "bash",
        sessionID: "ses_ephemeral",
        agent: "build",
        messageID: "msg_1",
        id: "call_1",
        input: { command: `echo ${placeholder[0]}` },
      }
      await ctx.toolHooks.get("execute.before")(toolEvent)
      assert.equal(toolEvent.input.command, "echo SECRET_ALPHA", name)

      // Nothing reached the (temp) opencode data dir: no store, no log files.
      assert.deepEqual(listFiles(dataRoot), [], `${name}: expected no files under the temp data dir`)
      assert.equal(existsSync(path.join(dataRoot, "opencode", "vibeguard", "sessions")), false, name)

      // A "restarted" instance therefore cannot restore the placeholder.
      const ctx2 = makeContext(projectDir)
      await plugin.setup(ctx2)
      const toolEvent2 = {
        tool: "bash",
        sessionID: "ses_ephemeral",
        agent: "build",
        messageID: "msg_2",
        id: "call_2",
        input: { command: `echo ${placeholder[0]}` },
      }
      await ctx2.toolHooks.get("execute.before")(toolEvent2)
      assert.equal(toolEvent2.input.command, `echo ${placeholder[0]}`, name)
    })
  }
})

test("persist true persists with the default retention", async () => {
  await withPersistProject(
    { config: persistConfig({ session: { persist: true } }) },
    async ({ projectDir, dataRoot }) => {
      const storeDir = path.join(dataRoot, "opencode", "vibeguard", "sessions")

      const ctx1 = makeContext(projectDir)
      await plugin.setup(ctx1)
      const contextEvent = {
        sessionID: "ses_persist_true",
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "key SECRET_ALPHA" }] }],
      }
      await ctx1.sessionHooks.get("context")(contextEvent)
      const placeholder = contextEvent.messages[0].content[0].text.match(/__VG_TEST_[0-9a-f]{12}__/)
      assert.ok(placeholder)
      assert.equal(listFiles(storeDir).length, 1)

      const ctx2 = makeContext(projectDir)
      await plugin.setup(ctx2)
      const toolEvent = {
        tool: "bash",
        sessionID: "ses_persist_true",
        agent: "build",
        messageID: "msg_1",
        id: "call_1",
        input: { command: `echo ${placeholder[0]}` },
      }
      await ctx2.toolHooks.get("execute.before")(toolEvent)
      assert.equal(toolEvent.input.command, "echo SECRET_ALPHA")
    },
  )
})

test("a restored placeholder used only through tool restore is kept alive past the load TTL", async () => {
  await withPersistProject(
    { config: persistConfig({ session: { ttl: "1h", persist: { enabled: true, retention_days: 14 } } }) },
    async ({ projectDir }) => {
      const realNow = Date.now
      try {
        // Process #1 mints and persists the mapping.
        Date.now = () => 1_000_000
        const ctx1 = makeContext(projectDir)
        await plugin.setup(ctx1)
        const contextEvent = {
          sessionID: "ses_ttl_restore",
          system: [],
          messages: [{ role: "user", content: [{ type: "text", text: "key SECRET_ALPHA" }] }],
        }
        await ctx1.sessionHooks.get("context")(contextEvent)
        const placeholder = contextEvent.messages[0].content[0].text.match(/__VG_TEST_[0-9a-f]{12}__/)[0]

        // Process #2 restores at T and uses the placeholder via a tool call at T+30m.
        const ctx2 = makeContext(projectDir)
        await plugin.setup(ctx2)
        Date.now = () => 1_000_000 + 30 * 60 * 1000
        const toolAt30 = {
          tool: "bash",
          sessionID: "ses_ttl_restore",
          agent: "build",
          messageID: "msg_2",
          id: "call_2",
          input: { command: `echo ${placeholder}` },
        }
        await ctx2.toolHooks.get("execute.before")(toolAt30)
        assert.equal(toolAt30.input.command, "echo SECRET_ALPHA")

        // T+61m is past ttl since load, but only 31m since the successful restore:
        // the mapping must still be alive and restorable.
        Date.now = () => 1_000_000 + 61 * 60 * 1000
        const toolAt61 = {
          tool: "bash",
          sessionID: "ses_ttl_restore",
          agent: "build",
          messageID: "msg_3",
          id: "call_3",
          input: { command: `echo ${placeholder}` },
        }
        await ctx2.toolHooks.get("execute.before")(toolAt61)
        assert.equal(toolAt61.input.command, "echo SECRET_ALPHA")

        // A third process still finds the mapping on disk.
        const ctx3 = makeContext(projectDir)
        await plugin.setup(ctx3)
        const toolAt61b = {
          tool: "bash",
          sessionID: "ses_ttl_restore",
          agent: "build",
          messageID: "msg_4",
          id: "call_4",
          input: { command: `echo ${placeholder}` },
        }
        await ctx3.toolHooks.get("execute.before")(toolAt61b)
        assert.equal(toolAt61b.input.command, "echo SECRET_ALPHA")
      } finally {
        Date.now = realNow
      }
    },
  )
})
