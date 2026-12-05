import test from "node:test"
import assert from "node:assert/strict"

import { PlaceholderSession } from "../src/session.js"

function makeSession(overrides = {}) {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100, ...overrides })
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("reusing a mapping returns the same placeholder and refreshes its last-used time", async () => {
  // Arrange
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("alice@example.test", "EMAIL")
  const firstUse = session.created.get(placeholder)
  await pause(20)

  // Act
  const again = session.getOrCreatePlaceholder("alice@example.test", "EMAIL")

  // Assert
  assert.equal(again, placeholder)
  assert.ok(session.created.get(placeholder) > firstUse, "last-used time must move forward on reuse")
})

test("cleanup keeps a mapping whose idle time is within ttl even if created longer ago", () => {
  // Arrange: created at t=1000, reused at t=1500, ttl=1000.
  const session = makeSession({ ttlMs: 1000 })
  const realNow = Date.now
  try {
    Date.now = () => 1000
    const placeholder = session.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")
    Date.now = () => 1500
    session.getOrCreatePlaceholder("SECRET_ALPHA", "TEST")

    // Act: t=2300 is 1300 after creation (> ttl) but only 800 after last use (<= ttl).
    session.cleanup(2300)

    // Assert
    assert.equal(session.lookup(placeholder), "SECRET_ALPHA")
  } finally {
    Date.now = realNow
  }
})

test("cleanup removes a mapping idle for longer than ttl", () => {
  // Arrange
  const session = makeSession({ ttlMs: 1000 })
  const realNow = Date.now
  try {
    Date.now = () => 1000
    const placeholder = session.getOrCreatePlaceholder("SECRET_BRAVO", "TEST")

    // Act: 2001 - 1000 = 1001 > ttl, so the mapping is stale.
    session.cleanup(2001)

    // Assert
    assert.equal(session.lookup(placeholder), undefined)
    assert.equal(session.lookupReverse("SECRET_BRAVO"), undefined)
  } finally {
    Date.now = realNow
  }
})

test("overflow evicts the least recently used mapping, not the oldest-created one", () => {
  // Arrange: capacity 2. Create A then B, then reuse A so B becomes least recently used.
  const session = makeSession({ maxMappings: 2, ttlMs: 60_000 })
  const realNow = Date.now
  try {
    Date.now = () => 1000
    const a = session.getOrCreatePlaceholder("SECRET_CHARLIE", "TEST")
    Date.now = () => 2000
    const b = session.getOrCreatePlaceholder("SECRET_DELTA", "TEST")
    Date.now = () => 3000
    session.getOrCreatePlaceholder("SECRET_CHARLIE", "TEST")

    // Act: a third mapping forces eviction.
    Date.now = () => 4000
    session.getOrCreatePlaceholder("SECRET_ECHO", "TEST")

    // Assert: B (least recently used) is gone; A (created first, but used recently) survives.
    assert.equal(session.lookup(b), undefined)
    assert.equal(session.lookup(a), "SECRET_CHARLIE")
    assert.equal(session.forward.size, 2)
  } finally {
    Date.now = realNow
  }
})
