import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactRequest } from "../src/targets.js"

/**
 * `redactRequest` reports every match through a **tracker**:
 * `(source, base) => (match) => void`, exactly the shape `src/index.js` passes.
 * A plain **collector** (`(match) => void`) is a different type — handed to a
 * walk that expects a tracker, it is called with `(source, base)` and its return
 * value is discarded, so the value is masked but never logged.
 *
 * These tests pin the contract from the caller's side: for every masking branch,
 * the tracker must be invoked once per match. A branch that accepts a tracker but
 * drops it fails here instead of leaking silently into the audit log.
 */
function makePatterns() {
  return buildPatternSet({
    regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }],
    exclude: [],
  })
}

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100 })
}

function makeTracker() {
  const matches = []
  const tracker = (source, base) => (match) => matches.push({ source, ...(base ?? {}), ...match })
  return { matches, tracker }
}

/** Run `redactRequest` and return the collected matches plus the masked request. */
function redact(request) {
  const { matches, tracker } = makeTracker()
  redactRequest(request, makePatterns(), makeSession(), tracker)
  return { matches, request }
}

const SECRET = "SECRET_ALPHA"

test("control: a string text part is masked and logged once", () => {
  const { matches } = redact({
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: `key ${SECRET}` }] }],
  })

  assert.equal(matches.length, 1)
  assert.equal(matches[0].original, SECRET)
})

test("control: a string system part is masked and logged once", () => {
  const { matches } = redact({
    system: [{ type: "text", text: `key ${SECRET}` }],
    messages: [],
  })

  assert.equal(matches.length, 1)
})

test("system given as an object (malformed shape) is masked and logged", () => {
  const { matches, request } = redact({ system: { text: `key ${SECRET}` }, messages: [] })

  assert.match(JSON.stringify(request.system), /__VG_TEST_[0-9a-f]{12}__/)
  assert.equal(matches.length, 1, "the fail-closed system walk must report its match")
  assert.equal(matches[0].original, SECRET)
  assert.equal(matches[0].category, "TEST")
})

test("messages given as an object (malformed shape) is masked and logged", () => {
  const { matches, request } = redact({ system: [], messages: { note: `key ${SECRET}` } })

  assert.match(JSON.stringify(request.messages), /__VG_TEST_[0-9a-f]{12}__/)
  assert.equal(matches.length, 1, "the fail-closed messages walk must report its match")
  assert.equal(matches[0].original, SECRET)
  assert.equal(matches[0].category, "TEST")
})

test("a text part whose text is an object is masked and logged", () => {
  const { matches } = redact({
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: { deep: SECRET } }] }],
  })

  assert.equal(matches.length, 1, "a non-string text field must still be reported")
  assert.equal(matches[0].original, SECRET)
})

test("a reasoning part whose text is an object is masked and logged", () => {
  const { matches } = redact({
    system: [],
    messages: [{ role: "assistant", content: [{ type: "reasoning", text: { deep: SECRET } }] }],
  })

  assert.equal(matches.length, 1)
})

test("a compaction part whose text is an object is masked and logged", () => {
  const { matches } = redact({
    system: [],
    messages: [{ role: "assistant", content: [{ type: "compaction", text: { deep: SECRET } }] }],
  })

  assert.equal(matches.length, 1)
})

test("an unhandled object field on a tool-call part is masked and logged", () => {
  const { matches, request } = redact({
    system: [],
    messages: [
      { role: "assistant", content: [{ type: "tool-call", name: "bash", input: {}, extra: { deep: SECRET } }] },
    ],
  })

  assert.match(JSON.stringify(request.messages), /__VG_TEST_[0-9a-f]{12}__/)
  assert.equal(matches.length, 1, "an extra object field must be reported")
  assert.equal(matches[0].original, SECRET)
})

test("an unhandled object field on a tool-result part is masked and logged", () => {
  const { matches } = redact({
    system: [],
    messages: [
      {
        role: "assistant",
        content: [
          { type: "tool-result", name: "bash", result: { type: "text", value: "ok" }, extra: { deep: SECRET } },
        ],
      },
    ],
  })

  assert.equal(matches.length, 1)
})

test("an unhandled object field on a media part is masked and logged", () => {
  const { matches } = redact({
    system: [],
    messages: [
      {
        role: "user",
        content: [
          { type: "media", media: { source: { type: "url", url: "https://example.test/a.png" } }, extra: { deep: SECRET } },
        ],
      },
    ],
  })

  assert.equal(matches.length, 1)
})

test("an unhandled object field on a message is masked and logged", () => {
  const { matches, request } = redact({
    system: [],
    messages: [{ role: "user", content: [], extra: { deep: SECRET } }],
  })

  assert.match(JSON.stringify(request.messages), /__VG_TEST_[0-9a-f]{12}__/)
  assert.equal(matches.length, 1, "an extra object field on a message must be reported")
})

test("an unknown part type is masked and logged", () => {
  const { matches } = redact({
    system: [],
    messages: [{ role: "user", content: [{ type: "mystery", deep: SECRET }] }],
  })

  assert.equal(matches.length, 1)
})

test("a reported match carries its location", () => {
  // A part-level branch passes the location through the tracker's `base` as `at`
  // (`src/index.js` spreads `base` straight into the DEBUG line); the deep walks
  // pass it per match as `field`. Either way a match is never location-less.
  const { matches } = redact({
    system: [{ type: "text", text: `key ${SECRET}` }],
    messages: [],
  })

  assert.equal(matches[0].at, "system[0]")
})

test("a match found by the deep walk carries the full field path", () => {
  // The object-shaped branches delegate to `maskUnknownValue`, which reports the
  // location per match as `field` instead of per call site as `at`. Both shapes
  // must reach the DEBUG line with enough context to find the value again.
  const { matches } = redact({
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: { deep: SECRET } }] }],
  })

  assert.equal(matches.length, 1)
  assert.equal(matches[0].field, "messages[0].content[0].text.deep")
})
