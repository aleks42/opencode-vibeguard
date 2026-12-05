import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession, getPlaceholderRegex } from "../src/session.js"
import { restoreText } from "../src/restore.js"
import { restoreToolInput } from "../src/targets.js"
import { redactText } from "../src/engine.js"

/**
 * Case-insensitive placeholder handling.
 *
 * Regression: a model routinely retypes a placeholder in another case — most
 * often lowercased, because a Windows path such as `__vg_client_<hash>__.bcl`
 * reads naturally that way. Restoration used a case-sensitive regex, so the
 * tool received the literal placeholder and the operation failed (a 404 on a
 * folder name). The same regex guards `redactText` from re-redacting its own
 * output, so a lowercased placeholder could additionally be masked a second
 * time and lose its mapping.
 */

function makeSession(options = {}) {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100, ...options })
}

/** A placeholder that is deliberately NOT in the session mapping. */
function synthetic(prefix = "__VG_", category = "CLIENT", hash = "c13ff49cdbcf") {
  return `${prefix}${category}_${hash}__`
}

/** The variants a model is known to produce: lowercased, mixed case, hash uppercased. */
function caseVariants(placeholder) {
  return {
    exact: placeholder,
    lower: placeholder.toLowerCase(),
    // Capitalize the category only, leaving the hash alone.
    mixedCategory: placeholder.replace(/(_)([A-Z_]+)(_[a-f0-9]{12}__)/, (m, a, b, c) => `${a}${b[0]}${b.slice(1).toLowerCase()}${c}`),
    upperHash: placeholder.replace(/[a-f0-9]{12}/, (h) => h.toUpperCase()),
  }
}

test("getPlaceholderRegex matches a placeholder in any case", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")

  for (const [label, variant] of Object.entries(caseVariants(placeholder))) {
    const matches = [...`x ${variant} y`.matchAll(getPlaceholderRegex("__VG_"))]
    assert.equal(matches.length, 1, `${label}: expected exactly one match`)
    assert.equal(matches[0][0], variant, `${label}: must match the whole token`)
  }
})

test("restoreText restores a placeholder retyped in another case", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")

  for (const [label, variant] of Object.entries(caseVariants(placeholder))) {
    assert.equal(restoreText(`use ${variant} now`, session), "use SECRET_OSCAR now", label)
  }
})

test("restoreToolInput restores a lowercased placeholder inside nested args", () => {
  // The actual failure mode: a lowercased placeholder embedded in a path, so
  // the tool ran against a folder whose name was the placeholder literal.
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("Acme", "CLIENT")
  const args = {
    path: `C:\\src\\${placeholder.toLowerCase()}.bcl`,
    nested: { list: [placeholder.toLowerCase()] },
  }

  const out = restoreToolInput(args, session)

  assert.equal(out.path, "C:\\src\\Acme.bcl")
  assert.equal(out.nested.list[0], "Acme")
})

test("restoring a retyped placeholder reports the canonical category", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")
  const restored = []

  restoreText(placeholder.toLowerCase(), session, (r) => restored.push(r))

  assert.equal(restored.length, 1)
  assert.equal(restored[0].category, "TEST")
  assert.equal(restored[0].original, "SECRET_OSCAR")
})

test("a retyped placeholder is not re-redacted by a later rule", () => {
  // engine.js uses the same regex to skip spans that already are placeholders.
  // With a case-sensitive guard, the `credentials` rule would wrap a lowercased
  // placeholder inside a Bearer header into a second placeholder, so the tool
  // would receive an unmapped token.
  const patterns = buildPatternSet({ keywords: [], regex: [], exclude: [] })
  const session = makeSession()
  const placeholder = synthetic()
  const text = `Authorization: Bearer ${placeholder.toLowerCase()}`

  const { text: out, matches } = redactText(text, patterns, session)

  assert.equal(out, text, "the placeholder must survive unchanged")
  assert.equal(matches.length, 0)
})

test("lookup resolves a case-folded placeholder but not an unrelated one", () => {
  const session = makeSession()
  const placeholder = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")

  assert.equal(session.lookup(placeholder), "SECRET_OSCAR")
  assert.equal(session.lookup(placeholder.toLowerCase()), "SECRET_OSCAR")
  assert.equal(session.lookup(synthetic()), undefined, "an unknown placeholder stays unknown")
})

test("a case-folded mapping is dropped once the entry is evicted by TTL", () => {
  const session = makeSession({ ttlMs: 1 })
  const placeholder = session.getOrCreatePlaceholder("SECRET_OSCAR", "TEST")

  session.cleanup(Date.now() + 1000)

  assert.equal(session.lookup(placeholder), undefined)
  assert.equal(session.lookup(placeholder.toLowerCase()), undefined, "the folded index must not leak")
  // The folded index is an index, not a second copy of the mapping: it must be
  // pruned alongside the others or it grows without bound over a long session.
  assert.equal(session.normalized.size, 0)
  assert.equal(session.forward.size, 0)
  assert.equal(session.created.size, 0)
  assert.equal(session.reverse.size, 0)
})

test("the folded index does not outlive a mapping replaced by eviction", () => {
  // maxMappings=1 forces the oldest entry out when a second value is masked.
  const session = makeSession({ maxMappings: 1 })
  const first = session.getOrCreatePlaceholder("SECRET_FIRST", "TEST")
  const second = session.getOrCreatePlaceholder("SECRET_SECOND", "TEST")

  assert.equal(session.lookup(first.toLowerCase()), undefined)
  assert.equal(session.lookup(second.toLowerCase()), "SECRET_SECOND")
  // Nothing accumulates: one live mapping means one entry in every index.
  assert.equal(session.normalized.size, 1)
  assert.equal(session.forward.size, 1)
})

test("a colliding placeholder keeps its _N suffix restorable in any case", () => {
  // Simulate a hash12 collision by pre-registering the base against another
  // original; the suffixed form must stay resolvable case-insensitively.
  const session = makeSession()
  const base = session.generatePlaceholder("Acme", "CLIENT")
  session.register(base, "SOMETHING_ELSE", Date.now())

  const suffixed = session.getOrCreatePlaceholder("Acme", "CLIENT")

  assert.ok(suffixed.endsWith("_2__"), "a collision must produce the _2 suffix")
  assert.equal(session.lookup(suffixed), "Acme")
  assert.equal(session.lookup(suffixed.toLowerCase()), "Acme")
})
