import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactText } from "../src/engine.js"

// The plugin redacts its own file and tool output, so colons and addresses are
// assembled from parts: a literal in this file would be a target of the rule.
const C = String.fromCharCode(58) // one colon
const DC = C + C // the compression marker

function isMasked(text) {
  const patterns = buildPatternSet({ keywords: [], regex: [], exclude: [] })
  const session = new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100 })
  return redactText(text, patterns, session).text !== text
}

test("a bare compression marker is not an address", () => {
  // Regression: MSBuild `Include=":: ..."` lines were masked, which turns a
  // generated `.targets` file into invalid XML once it reaches the model.
  for (const text of [
    `<!-- ${DC} header -->`,
    `Include="${DC}"`,
    `<AcmeVarsLine Include="${DC} Acme Client and SDK"/>`,
    `    ${DC}`,
    `${DC} do not edit`,
  ]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("scope and separator colons are not addresses", () => {
  for (const text of [
    `std${DC}string`,
    `TObject${DC}Create`,
    `key${C} value`,
    `mysql${C}//user${C}pass`,
    `+05${C}30`,
    `a${DC}hover`,
    `at 12${C}34${C}56 today`,
    `at 12${C}34${C}56.789`,
    `{ "a"${C} 1 }`,
  ]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("real IPv6 addresses are masked", () => {
  for (const text of [
    `ip 0${DC}1`,
    `ip fe80${DC}1`,
    `ip ${["2001", "db8", "0", "0", "0", "0", "0", "1"].join(C)}`,
    `fe80${DC}1%eth0`,
  ]) {
    assert.equal(isMasked(text), true, `expected a mask: ${text}`)
  }
})

test("structural evidence masks even without hex digits or a label", () => {
  for (const text of [
    `connect [${DC}] here`, // bracketed literal
    `route ${DC}${"/"}64`, // CIDR suffix
    `http${C}//${DC}/x`, // URL authority
    `http${C}//[${DC}]/x`, // both
  ]) {
    assert.equal(isMasked(text), true, `expected a mask: ${text}`)
  }
})

test("an address label alone is not enough for a bare marker", () => {
  // `Client` sits right after the marker in the MSBuild line, so a label gate
  // would re-introduce the regression this rule exists to prevent.
  assert.equal(isMasked(`<AcmeVarsLine Include="${DC} Acme Client and SDK"/>`), false)
})
