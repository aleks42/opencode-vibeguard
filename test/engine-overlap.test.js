import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession, getPlaceholderRegex } from "../src/session.js"
import { restoreText } from "../src/restore.js"
import { restoreToolInput } from "../src/targets.js"
import { redactText } from "../src/engine.js"

/**
 * Placeholder spans that a rule matches *across*.
 *
 * A redacted value can end up glued to text that, together with it, looks like
 * something another rule wants to mask: a placeholder immediately followed by
 * `@corp.org` reads as an email address, and a placeholder inside an
 * `Authorization: Bearer` line reads as a credential. Such a match used to
 * swallow the whole placeholder, which orphaned it: `restoreText` no longer
 * found it in the mapping, so the tool received the literal token.
 *
 * The fix is in two parts and both are required:
 *   - `engine.js` seeds its covered set with the placeholder spans, so a rule
 *     that crosses a placeholder masks only the free parts;
 *   - `getPlaceholderRegex` matches the category lazily, so two placeholders left
 *     side by side are still two spans rather than one unrecognisable run.
 */

const AT = String.fromCharCode(64)
/** Built from parts: a literal address in this file would be redacted on read. */
const EMAIL = `john.doe${AT}corp.org`
const TOKEN_RE = /__vg_[a-z0-9_]+_[a-f0-9]{12}__/gi

function makeSession(options = {}) {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100, ...options })
}

function makePatterns() {
  return buildPatternSet({ keywords: [], regex: [], exclude: [] })
}

/** Redact then restore, the way the plugin actually runs, and report leftovers. */
function roundTrip(input, session = makeSession()) {
  const { text: redacted } = redactText(input, makePatterns(), session)
  const restored = restoreText(redacted, session)
  return { redacted, restored, leftover: (restored.match(TOKEN_RE) ?? []).length }
}

test("a placeholder followed by an email tail is not swallowed", () => {
  // The reported failure: `__vg_client_<hash>__.bcl` arrived at the tool as a
  // literal, and the lookup that followed found nothing.
  const session = makeSession()
  const token = session.getOrCreatePlaceholder(EMAIL, "EMAIL")

  const { redacted, restored, leftover } = roundTrip(`${token}${AT}corp.org`, session)

  assert.ok(redacted.includes(token), "the placeholder must survive masking")
  assert.equal(leftover, 0, "the tool must not receive a literal placeholder")
  assert.ok(restored.includes(EMAIL), "the real value must reach the tool")
})

test("only the free part around a placeholder is masked", () => {
  // The token stays; the `@corp.org` tail is still a secret shape worth masking.
  const session = makeSession()
  const token = session.getOrCreatePlaceholder(EMAIL, "EMAIL")

  const { redacted } = roundTrip(`${token}${AT}corp.org`, session)

  assert.ok(redacted.startsWith(token), "the placeholder keeps its position")
  assert.ok(redacted.length > token.length, "the tail is still redacted, not dropped")
  assert.doesNotMatch(redacted.slice(token.length), /corp\.org/)
})

test("a placeholder inside an Authorization header survives", () => {
  // The credential rule matches the whole token-ish run after `Bearer`, so a
  // bare placeholder is already skipped as "entirely inside". A trailing run of
  // token characters is what makes the match wider than the placeholder — that
  // is the case the seeding has to handle.
  const session = makeSession()
  const token = session.getOrCreatePlaceholder("s3cr3t-token-value", "CREDENTIALS")

  const { redacted, restored, leftover } = roundTrip(`Authorization: Bearer ${token}abcdef`, session)

  assert.ok(redacted.includes(token), "the placeholder must survive masking")
  assert.equal(leftover, 0)
  assert.ok(restored.includes("s3cr3t-token-value"))
})

test("a real value glued to a placeholder is still masked", () => {
  // The seeding must not open a hole: a genuinely sensitive value next to a
  // placeholder still has to be redacted in full.
  const session = makeSession()
  const token = session.getOrCreatePlaceholder("placeholder-value", "CLIENT")

  for (const input of [`${EMAIL} ${token}`, `${token} ${EMAIL}`]) {
    const { text: redacted } = redactText(input, makePatterns(), makeSession())

    assert.doesNotMatch(redacted, /john\.doe/, "the local part must not leak")
    assert.doesNotMatch(redacted, /corp\.org/, "the domain must not leak")
  }
})

test("two placeholder spans left adjacent are matched separately", () => {
  // Regression guard for the second half of the fix: with a greedy category the
  // two tokens read as one 52-character run, which no mapping contains.
  const first = "__VG_CLIENT_c13ff49cdbcf__"
  const second = "__VG_CLIENT_aa11bb22cc33__"

  const spans = [...`${first}${second}`.matchAll(getPlaceholderRegex("__VG_"))].map((m) => m[0])

  assert.deepEqual(spans, [first, second])
})

test("adjacent placeholders both restore", () => {
  const session = makeSession()
  const first = session.getOrCreatePlaceholder("value-one", "CLIENT")
  const second = session.getOrCreatePlaceholder("value-two", "CLIENT")

  assert.equal(restoreText(`${first}${second}`, session), "value-onevalue-two")
})

test("the tool receives real values for the failing shapes", () => {
  // End to end through the same entry point `tool.execute.before` uses.
  const cases = {
    "path tail": (token) => `C:\\src\\${token}.bcl`,
    "email tail": (token) => `${token}${AT}corp.org`,
    "bearer header": (token) => `Authorization: Bearer ${token}`,
    "bearer with tail": (token) => `Authorization: Bearer ${token}abcdef`,
  }

  for (const [label, build] of Object.entries(cases)) {
    const session = makeSession()
    const token = session.getOrCreatePlaceholder(EMAIL, "EMAIL")
    const input = build(token)

    const { text: redacted } = redactText(input, makePatterns(), session)
    const restored = restoreToolInput({ value: redacted }, session).value

    assert.equal((restored.match(TOKEN_RE) ?? []).length, 0, `${label}: no literal token may reach the tool`)
  }
})

test("a placeholder with an _N suffix is restored inside crossing text", () => {
  // Collision path: the base hash is taken by another value, so the placeholder
  // carries `_2`. The lazy category must not mistake the suffix for the hash.
  const session = makeSession()
  const base = session.generatePlaceholder("Acme", "CLIENT")
  session.register(base, "another-value", Date.now())
  const suffixed = session.getOrCreatePlaceholder("Acme", "CLIENT")

  assert.ok(suffixed.endsWith("_2__"))

  const { restored, leftover } = roundTrip(`${suffixed}${AT}corp.org`, session)

  assert.equal(leftover, 0)
  assert.ok(restored.includes("Acme"))
})

test("a placeholder that is not in the mapping is still left alone", () => {
  // The seeding must not invent values for unknown tokens.
  const session = makeSession()
  const unknown = "__VG_CLIENT_c13ff49cdbcf__"

  const { restored } = roundTrip(`C:\\src\\${unknown}.bcl`, session)

  assert.equal(restored, `C:\\src\\${unknown}.bcl`)
})

test("ordinary text next to a placeholder is untouched", () => {
  // No rule crosses the span here, so masking must behave exactly as before.
  const session = makeSession()
  const token = session.getOrCreatePlaceholder("Acme", "CLIENT")

  for (const input of [
    `see ${token} here`,
    `C:\\src\\${token}.bcl`,
    `version 13.0.3.3 with ${token}`,
  ]) {
    const { text: redacted } = redactText(input, makePatterns(), session)
    assert.equal(redacted, input)
  }
})
