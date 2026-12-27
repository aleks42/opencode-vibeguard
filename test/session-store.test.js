import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_RETENTION_DAYS, SessionStore, resolveSessionStoreDir } from "../src/session-store.js"
import { PlaceholderSession } from "../src/session.js"

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

/** Run `fn` against a fresh temp directory, always removing it afterwards. */
function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibeguard-store-"))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function collectErrors() {
  const errors = []
  return { errors, onError: (action, error) => errors.push({ action, error }) }
}

function makeSnapshot(overrides = {}) {
  return {
    secret: "a".repeat(64),
    mappings: [{ placeholder: "__VG_TEST_aaaaaaaaaaaa__", original: "SECRET_ALPHA" }],
    ...overrides,
  }
}

function setMtime(file, ms) {
  const when = new Date(ms)
  utimesSync(file, when, when)
}

function makeSession(overrides = {}) {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100, ...overrides })
}

const SNAPSHOT_OPTS = { prefix: "__VG_", ttlMs: 60_000, maxMappings: 100 }

function secretBytes(pair) {
  return Buffer.from(pair.repeat(32), "hex")
}

// ---------------------------------------------------------------------------
// SessionStore: save / load
// ---------------------------------------------------------------------------

test("save/load round-trip preserves the record and writes no temp files", () => {
  withTempDir((root) => {
    // Arrange
    const now = Date.now()
    const { errors, onError } = collectErrors()
    const store = new SessionStore({ dir: path.join(root, "sessions"), now: () => now, onError })
    const snapshot = makeSnapshot()

    // Act
    assert.equal(store.save("ses_alpha", snapshot), true)
    const loaded = store.load("ses_alpha")

    // Assert
    const expected = {
      version: 1,
      session_id: "ses_alpha",
      secret: snapshot.secret,
      mappings: snapshot.mappings,
      saved_at: now,
    }
    assert.deepEqual(loaded, expected)
    assert.deepEqual(JSON.parse(readFileSync(store.pathFor("ses_alpha"), "utf8")), expected)
    assert.deepEqual(readdirSync(store.dir), [path.basename(store.pathFor("ses_alpha"))])
    assert.deepEqual(errors, [])
  })
})

test("a second save overwrites the first and still leaves no temp files", () => {
  withTempDir((root) => {
    // Arrange
    const store = new SessionStore({ dir: path.join(root, "sessions") })
    store.save("ses_alpha", makeSnapshot())

    // Act
    const second = makeSnapshot({
      secret: "b".repeat(64),
      mappings: [{ placeholder: "__VG_TEST_bbbbbbbbbbbb__", original: "SECRET_BRAVO" }],
    })
    assert.equal(store.save("ses_alpha", second), true)

    // Assert
    assert.deepEqual(readdirSync(store.dir), [path.basename(store.pathFor("ses_alpha"))])
    const loaded = store.load("ses_alpha")
    assert.equal(loaded.secret, "b".repeat(64))
    assert.deepEqual(loaded.mappings, second.mappings)
  })
})

test("load of a missing session returns null and reports no error", () => {
  withTempDir((root) => {
    // Arrange
    const { errors, onError } = collectErrors()
    const dir = path.join(root, "sessions")
    const store = new SessionStore({ dir, onError })

    // Act + Assert
    assert.equal(store.load("ses_missing"), null)
    assert.equal(store.load(""), null)
    assert.equal(store.load(undefined), null)
    assert.deepEqual(errors, [])

    // Invalid saves are refused without creating anything.
    assert.equal(store.save("", makeSnapshot()), false)
    assert.equal(store.save("ses_alpha", null), false)
    assert.equal(store.save("ses_alpha", "not-an-object"), false)
    assert.equal(existsSync(dir), false)
  })
})

test("corrupt JSON is reported, removed and treated as missing", () => {
  withTempDir((root) => {
    // Arrange
    const { errors, onError } = collectErrors()
    const store = new SessionStore({ dir: path.join(root, "sessions"), onError })
    store.save("ses_alpha", makeSnapshot())
    const file = store.pathFor("ses_alpha")
    writeFileSync(file, "{ not json", "utf8")

    // Act
    const loaded = store.load("ses_alpha")

    // Assert
    assert.equal(loaded, null)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].action, "parse")
    assert.ok(errors[0].error instanceof Error)
    assert.equal(existsSync(file), false, "corrupt file must be removed")

    // A second load is now a plain miss: still null, no further error.
    assert.equal(store.load("ses_alpha"), null)
    assert.equal(errors.length, 1)
  })
})

const INVALID_RECORDS = [
  {
    name: "wrong version",
    record: { version: 2, session_id: "ses_alpha", secret: "a".repeat(64), mappings: [] },
  },
  {
    name: "mismatched session_id",
    record: { version: 1, session_id: "ses_other", secret: "a".repeat(64), mappings: [] },
  },
  {
    name: "non-string secret",
    record: { version: 1, session_id: "ses_alpha", secret: 42, mappings: [] },
  },
  {
    name: "mappings that is not an array",
    record: { version: 1, session_id: "ses_alpha", secret: "a".repeat(64), mappings: {} },
  },
  { name: "a null record", record: null },
]

for (const { name, record } of INVALID_RECORDS) {
  test(`load rejects a record with ${name}`, () => {
    withTempDir((root) => {
      // Arrange
      const { errors, onError } = collectErrors()
      const store = new SessionStore({ dir: path.join(root, "sessions"), onError })
      mkdirSync(store.dir, { recursive: true })
      const file = store.pathFor("ses_alpha")
      writeFileSync(file, JSON.stringify(record), "utf8")

      // Act + Assert
      assert.equal(store.load("ses_alpha"), null)
      assert.equal(errors.length, 1)
      assert.equal(errors[0].action, "validate")
      assert.ok(errors[0].error instanceof Error)
      assert.equal(existsSync(file), false, "invalid record must be removed like corrupt JSON")
    })
  })
}

test("save and load never throw when the store directory is unusable", () => {
  withTempDir((root) => {
    // Arrange: the "directory" sits below a regular file, so mkdir/write fail.
    const blocker = path.join(root, "blocker")
    writeFileSync(blocker, "x", "utf8")
    const { errors, onError } = collectErrors()
    const store = new SessionStore({ dir: path.join(blocker, "sessions"), onError })

    // Act + Assert
    let saved
    assert.doesNotThrow(() => {
      saved = store.save("ses_alpha", makeSnapshot())
    })
    assert.equal(saved, false)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].action, "save")

    // Load must not throw either. Reading through a regular file fails with
    // ENOENT on Windows (ENOTDIR elsewhere), both of which the store treats
    // as "missing", so no further error is asserted here.
    assert.doesNotThrow(() => {
      assert.equal(store.load("ses_alpha"), null)
    })
    assert.ok(errors.length >= 1)
    assert.equal(errors[0].action, "save")
  })
})

// ---------------------------------------------------------------------------
// SessionStore: pathFor / resolveSessionStoreDir / constructor
// ---------------------------------------------------------------------------

test("pathFor is stable and traversal-safe", () => {
  withTempDir((root) => {
    const store = new SessionStore({ dir: path.join(root, "sessions") })

    const evil = store.pathFor("../../evil/../ses_x")
    assert.equal(path.dirname(evil), store.dir)
    assert.match(path.basename(evil), /^[0-9a-f]{32}\.json$/)
    assert.ok(!path.basename(evil).includes(".."))

    // Same id -> same file, different id -> different file, ids are stringified.
    assert.equal(evil, store.pathFor("../../evil/../ses_x"))
    assert.notEqual(store.pathFor("ses_1"), store.pathFor("ses_2"))
    assert.equal(store.pathFor(123), store.pathFor("123"))
    assert.ok(store.pathFor("ses_1").startsWith(store.dir + path.sep))
  })
})

test("resolveSessionStoreDir uses XDG_DATA_HOME when set", () => {
  withTempDir((root) => {
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    try {
      assert.equal(resolveSessionStoreDir(), path.join(root, "opencode", "vibeguard", "sessions"))
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
    }
  })
})

test("resolveSessionStoreDir falls back to the home directory when XDG_DATA_HOME is blank", () => {
  withTempDir((home) => {
    const previousXdg = process.env.XDG_DATA_HOME
    const previousHome = process.env.HOME
    const previousUserProfile = process.env.USERPROFILE
    process.env.XDG_DATA_HOME = "   "
    process.env.HOME = home
    process.env.USERPROFILE = home
    try {
      assert.equal(
        resolveSessionStoreDir(),
        path.join(home, ".local", "share", "opencode", "vibeguard", "sessions"),
      )
    } finally {
      if (previousXdg === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previousXdg
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = previousUserProfile
    }
  })
})

test("constructor sanitizes retentionDays, defaulting to DEFAULT_RETENTION_DAYS", () => {
  withTempDir((root) => {
    assert.equal(DEFAULT_RETENTION_DAYS, 14)
    const cases = [
      [undefined, 14],
      [0, 0],
      [7, 7],
      [3.5, 3.5],
      [-1, 14],
      [NaN, 14],
      [Infinity, 14],
      ["7", 14],
      [null, 14],
    ]
    for (const [value, expected] of cases) {
      const store = new SessionStore({ dir: root, retentionDays: value })
      assert.equal(store.retentionDays, expected, `retentionDays=${String(value)}`)
    }
    assert.equal(new SessionStore({ dir: root }).retentionDays, 14)
  })
})

// ---------------------------------------------------------------------------
// SessionStore: cleanup / retention / touch
// ---------------------------------------------------------------------------

test("cleanup removes expired session files and keeps recent and unrelated entries", () => {
  withTempDir((root) => {
    // Arrange
    const now = Date.now()
    const dir = path.join(root, "sessions")
    mkdirSync(dir, { recursive: true })
    const writeAged = (name, ageMs) => {
      const file = path.join(dir, name)
      writeFileSync(file, "{}", "utf8")
      setMtime(file, now - ageMs)
      return file
    }
    const expired = writeAged("expired.json", 15 * DAY_MS)
    const justExpired = writeAged("just-expired.json", 14 * DAY_MS + HOUR_MS)
    const almostExpired = writeAged("almost.json", 14 * DAY_MS - HOUR_MS)
    const recent = writeAged("recent.json", DAY_MS)
    const unrelated = writeAged("notes.txt", 30 * DAY_MS)
    const folder = path.join(dir, "folder.json")
    mkdirSync(folder)

    const { errors, onError } = collectErrors()
    const store = new SessionStore({ dir, retentionDays: 14, now: () => now, onError })

    // Act
    store.cleanup()

    // Assert
    assert.equal(existsSync(expired), false)
    assert.equal(existsSync(justExpired), false)
    assert.equal(existsSync(almostExpired), true)
    assert.equal(existsSync(recent), true)
    assert.equal(existsSync(unrelated), true)
    assert.equal(existsSync(folder), true, "directories are never removed")
    assert.deepEqual(errors, [])
  })
})

test("cleanup with retentionDays 0 keeps session files forever", () => {
  withTempDir((root) => {
    // Arrange
    const now = Date.now()
    const dir = path.join(root, "sessions")
    mkdirSync(dir, { recursive: true })
    const ancient = path.join(dir, "ancient.json")
    writeFileSync(ancient, "{}", "utf8")
    setMtime(ancient, now - 365 * DAY_MS)

    const store = new SessionStore({ dir, retentionDays: 0, now: () => now })

    // Act
    store.cleanup()

    // Assert
    assert.equal(existsSync(ancient), true)
  })
})

test("cleanup removes stale temp files but keeps fresh ones", () => {
  withTempDir((root) => {
    // Arrange
    const now = Date.now()
    const dir = path.join(root, "sessions")
    mkdirSync(dir, { recursive: true })
    const staleTmp = path.join(dir, "orphan.json.4242.deadbeef.tmp")
    const freshTmp = path.join(dir, "live.json.4242.cafebabe.tmp")
    writeFileSync(staleTmp, "partial", "utf8")
    writeFileSync(freshTmp, "partial", "utf8")
    setMtime(staleTmp, now - 2 * HOUR_MS)
    setMtime(freshTmp, now)

    const store = new SessionStore({ dir, retentionDays: 14, now: () => now })

    // Act
    store.cleanup()

    // Assert
    assert.equal(existsSync(staleTmp), false)
    assert.equal(existsSync(freshTmp), true)
  })
})

test("maybeCleanup runs cleanup at most once a day", () => {
  withTempDir((root) => {
    // Arrange
    let clock = Date.now()
    const dir = path.join(root, "sessions")
    mkdirSync(dir, { recursive: true })
    const store = new SessionStore({ dir, retentionDays: 14, now: () => clock })
    store.cleanup()
    assert.equal(store.lastCleanupAt, clock)

    // An already-expired file appears after the cleanup above.
    const expired = path.join(dir, "expired.json")
    writeFileSync(expired, "{}", "utf8")
    setMtime(expired, clock - 20 * DAY_MS)

    // Act: 12h later maybeCleanup is throttled and must not touch the file.
    clock += 12 * HOUR_MS
    store.maybeCleanup()
    assert.equal(existsSync(expired), true)

    // Act: past the one-day mark cleanup runs again and removes it.
    clock += 13 * HOUR_MS
    store.maybeCleanup()

    // Assert
    assert.equal(existsSync(expired), false)
  })
})

test("touch refreshes the mtime so retention keeps an active session", () => {
  withTempDir((root) => {
    // Arrange
    const now = Date.now()
    const store = new SessionStore({ dir: path.join(root, "sessions"), now: () => now })
    store.save("ses_alpha", makeSnapshot())
    const file = store.pathFor("ses_alpha")
    const backdated = now - 30 * DAY_MS
    setMtime(file, backdated)
    assert.ok(Math.abs(statSync(file).mtimeMs - backdated) < 5000)

    // Act
    store.touch("ses_alpha")

    // Assert
    const mtime = statSync(file).mtimeMs
    assert.ok(mtime > backdated + DAY_MS, "mtime must move forward")
    assert.ok(mtime >= now - 5000 && mtime <= now + 5000, `mtime ${mtime} should be ~now ${now}`)
    assert.equal(existsSync(file), true)
  })
})

test("touch of a missing session neither throws nor creates a file", () => {
  withTempDir((root) => {
    const store = new SessionStore({ dir: path.join(root, "sessions") })
    assert.doesNotThrow(() => store.touch("ses_missing"))
    assert.equal(existsSync(store.pathFor("ses_missing")), false)
  })
})

test("load refreshes the mtime as session activity", () => {
  withTempDir((root) => {
    // Arrange
    const now = Date.now()
    const store = new SessionStore({ dir: path.join(root, "sessions"), now: () => now })
    store.save("ses_alpha", makeSnapshot())
    const file = store.pathFor("ses_alpha")
    const backdated = now - 30 * DAY_MS
    setMtime(file, backdated)

    // Act
    const loaded = store.load("ses_alpha")

    // Assert
    assert.notEqual(loaded, null)
    assert.equal(loaded.session_id, "ses_alpha")
    const mtime = statSync(file).mtimeMs
    assert.ok(mtime > backdated + DAY_MS, "load must refresh the mtime")
    assert.ok(mtime >= now - 5000 && mtime <= now + 5000, `mtime ${mtime} should be ~now ${now}`)
  })
})

// ---------------------------------------------------------------------------
// PlaceholderSession: toSnapshot / fromSnapshot / revision
// ---------------------------------------------------------------------------

test("toSnapshot serializes the secret as hex and the mappings as pairs", () => {
  // Arrange
  const session = makeSession({ secret: secretBytes("11") })
  const p1 = session.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
  const p2 = session.getOrCreatePlaceholder("SECRET_BRAVO", "TEST")

  // Act
  const snapshot = session.toSnapshot()

  // Assert
  assert.match(snapshot.secret, /^[0-9a-f]{64}$/)
  assert.equal(snapshot.secret, "11".repeat(32))
  assert.deepEqual(snapshot.mappings, [
    { placeholder: p1, original: "SECRET_ALPHA" },
    { placeholder: p2, original: "SECRET_BRAVO" },
  ])

  // The snapshot is a copy: tampering with it must not reach the live session.
  snapshot.mappings[0].original = "SECRET_TAMPERED"
  snapshot.mappings.push({ placeholder: "__VG_TEST_ffffffffffff__", original: "SECRET_EXTRA" })
  assert.equal(session.lookup(p1), "SECRET_ALPHA")
  assert.equal(session.forward.size, 2)

  // An empty session snapshots to an empty mapping list with a valid secret.
  const empty = makeSession().toSnapshot()
  assert.match(empty.secret, /^[0-9a-f]{64}$/)
  assert.deepEqual(empty.mappings, [])
})

test("the same secret yields the same placeholders after a snapshot restart", () => {
  // Arrange
  const original = makeSession({ secret: secretBytes("22") })
  const pAlpha = original.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
  const pBravo = original.getOrCreatePlaceholder("SECRET_BRAVO", "TEST")
  // Round-trip through JSON, exactly as the on-disk store does.
  const snapshot = JSON.parse(JSON.stringify(original.toSnapshot()))

  // Act
  const restored = PlaceholderSession.fromSnapshot(snapshot, SNAPSHOT_OPTS)

  // Assert
  assert.equal(restored.toSnapshot().secret, snapshot.secret)
  assert.equal(restored.getOrCreatePlaceholder("SECRET_ALPHA", "TEST"), pAlpha)
  assert.equal(restored.getOrCreatePlaceholder("SECRET_BRAVO", "TEST"), pBravo)
})

test("different secrets yield different placeholders for the same value", () => {
  // Arrange
  const a = makeSession({ secret: secretBytes("11") })
  const b = makeSession({ secret: secretBytes("22") })

  // Act
  const pa = a.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
  const pb = b.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")

  // Assert
  assert.match(pa, /^__VG_TEST_[0-9a-f]{12}__$/)
  assert.match(pb, /^__VG_TEST_[0-9a-f]{12}__$/)
  assert.notEqual(pa, pb)
})

test("a restored session resolves a placeholder from the snapshot alone (compaction case)", () => {
  // Arrange: the original session saw the secret once; afterwards only the
  // snapshot survives. The rebuilt session never sees the original in any text.
  const original = makeSession({ secret: secretBytes("33") })
  const placeholder = original.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
  const snapshot = original.toSnapshot()

  // Act
  const restored = PlaceholderSession.fromSnapshot(snapshot, SNAPSHOT_OPTS)

  // Assert
  assert.equal(restored.lookup(placeholder), "SECRET_ALPHA")
  assert.equal(restored.lookupReverse("SECRET_ALPHA"), placeholder)
  // The case-folded index is rebuilt too.
  assert.equal(restored.lookup(placeholder.toLowerCase()), "SECRET_ALPHA")
  assert.equal(restored.forward.size, 1)
  assert.equal(restored.revision, 1)
})

test("an invalid snapshot secret falls back to a random secret but mappings still load", () => {
  const mappings = [{ placeholder: "__VG_TEST_aaaaaaaaaaaa__", original: "SECRET_ALPHA" }]
  for (const invalid of ["not-hex", "abcd", "g".repeat(64), ""]) {
    // Act
    const restored = PlaceholderSession.fromSnapshot({ secret: invalid, mappings }, SNAPSHOT_OPTS)

    // Assert
    assert.equal(restored.lookup("__VG_TEST_aaaaaaaaaaaa__"), "SECRET_ALPHA", `secret=${invalid}`)
    const secret = restored.toSnapshot().secret
    assert.match(secret, /^[0-9a-f]{64}$/)
    if (invalid) assert.notEqual(secret, invalid)
    assert.deepEqual(restored.toSnapshot().mappings, mappings)
  }
})

test("an uppercase 64-hex snapshot secret is accepted as the same secret", () => {
  // Arrange
  const original = makeSession({ secret: secretBytes("44") })
  const snapshot = original.toSnapshot()
  const expected = original.getOrCreatePlaceholder("SECRET_NEW", "TEST")

  // Act
  const restored = PlaceholderSession.fromSnapshot(
    { secret: snapshot.secret.toUpperCase(), mappings: snapshot.mappings },
    SNAPSHOT_OPTS,
  )

  // Assert
  assert.equal(restored.toSnapshot().secret, snapshot.secret)
  assert.equal(restored.getOrCreatePlaceholder("SECRET_NEW", "TEST"), expected)
})

test("fromSnapshot skips invalid and duplicate entries, first one wins", () => {
  // Arrange
  const p1 = "__VG_TEST_111111111111__"
  const p2 = "__VG_TEST_222222222222__"
  const snapshot = {
    secret: "aa".repeat(32),
    mappings: [
      null,
      "junk",
      {},
      { placeholder: "", original: "SECRET_X" },
      { placeholder: "__VG_TEST_333333333333__", original: "" },
      { placeholder: 42, original: "SECRET_Y" },
      { placeholder: p1, original: "SECRET_ONE" },
      { placeholder: p1, original: "SECRET_DUP_PLACEHOLDER" },
      { placeholder: p2, original: "SECRET_ONE" },
      { placeholder: p2, original: "SECRET_TWO" },
    ],
  }

  // Act
  const restored = PlaceholderSession.fromSnapshot(snapshot, SNAPSHOT_OPTS)

  // Assert
  assert.equal(restored.forward.size, 2)
  assert.equal(restored.revision, 2)
  assert.equal(restored.lookup(p1), "SECRET_ONE")
  assert.equal(restored.lookup(p2), "SECRET_TWO")
  assert.equal(restored.lookupReverse("SECRET_TWO"), p2)
  assert.equal(restored.lookupReverse("SECRET_DUP_PLACEHOLDER"), undefined)
  assert.equal(restored.lookupReverse("SECRET_X"), undefined)
})

test("fromSnapshot tolerates a missing snapshot or missing mappings", () => {
  for (const input of [null, undefined, {}, { mappings: "nope" }, { mappings: null }]) {
    const restored = PlaceholderSession.fromSnapshot(input, SNAPSHOT_OPTS)
    assert.equal(restored.forward.size, 0)
    assert.match(restored.toSnapshot().secret, /^[0-9a-f]{64}$/)
  }

  // A valid secret is preserved even without mappings.
  const restored = PlaceholderSession.fromSnapshot({ secret: "aa".repeat(32) }, SNAPSHOT_OPTS)
  assert.equal(restored.toSnapshot().secret, "aa".repeat(32))
  assert.deepEqual(restored.toSnapshot().mappings, [])
})

test("fromSnapshot respects the maxMappings cap, keeping the earliest entries", () => {
  // Arrange
  const snapshot = {
    secret: "aa".repeat(32),
    mappings: [
      { placeholder: "__VG_TEST_111111111111__", original: "SECRET_ONE" },
      { placeholder: "__VG_TEST_222222222222__", original: "SECRET_TWO" },
      { placeholder: "__VG_TEST_333333333333__", original: "SECRET_THREE" },
    ],
  }

  // Act
  const restored = PlaceholderSession.fromSnapshot(snapshot, { ...SNAPSHOT_OPTS, maxMappings: 2 })

  // Assert
  assert.equal(restored.forward.size, 2)
  assert.equal(restored.revision, 2)
  assert.equal(restored.lookup("__VG_TEST_111111111111__"), "SECRET_ONE")
  assert.equal(restored.lookup("__VG_TEST_222222222222__"), "SECRET_TWO")
  assert.equal(restored.lookup("__VG_TEST_333333333333__"), undefined)
  assert.equal(restored.lookupReverse("SECRET_THREE"), undefined)
})

test("revision increments on register and forget, but not on reuse", () => {
  // Arrange
  const session = makeSession()
  assert.equal(session.revision, 0)

  // Act + Assert: registering a new mapping bumps the revision.
  const p1 = session.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
  assert.equal(session.revision, 1)

  // Reusing an existing mapping refreshes its TTL without bumping.
  assert.equal(session.getOrCreatePlaceholder("SECRET_ALPHA", "TEST"), p1)
  assert.equal(session.revision, 1)

  const p2 = session.getOrCreatePlaceholder("SECRET_BRAVO", "TEST")
  assert.equal(session.revision, 2)

  session.forget(p1)
  assert.equal(session.revision, 3)
  assert.equal(session.lookup(p1), undefined)

  session.forget(p2)
  assert.equal(session.revision, 4)
  assert.equal(session.forward.size, 0)
})

test("revision increments when cleanup evicts an expired mapping", () => {
  const session = makeSession({ ttlMs: 1000 })
  const realNow = Date.now
  try {
    Date.now = () => 1000
    const placeholder = session.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
    assert.equal(session.revision, 1)

    // Act: 2001 - 1000 = 1001 > ttl, so the mapping is evicted via forget.
    session.cleanup(2001)

    // Assert
    assert.equal(session.lookup(placeholder), undefined)
    assert.equal(session.revision, 2)
  } finally {
    Date.now = realNow
  }
})

test("fromSnapshot stamps restored mappings as used now, refreshing their idle TTL", () => {
  // Arrange
  const original = makeSession({ secret: secretBytes("55") })
  const placeholder = original.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
  const snapshot = original.toSnapshot()

  // Act
  const before = Date.now()
  const restored = PlaceholderSession.fromSnapshot(snapshot, { ...SNAPSHOT_OPTS, ttlMs: 1000 })
  const after = Date.now()

  // Assert
  const usedAt = restored.created.get(placeholder)
  assert.ok(usedAt >= before && usedAt <= after, `last-used ${usedAt} should be ~now`)

  restored.cleanup(usedAt)
  assert.equal(restored.lookup(placeholder), "SECRET_ALPHA")

  restored.cleanup(usedAt + 1001)
  assert.equal(restored.lookup(placeholder), undefined)
})
