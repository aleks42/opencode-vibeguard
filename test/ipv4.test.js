import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactText } from "../src/engine.js"

// The plugin redacts its own tool output, so build values from parts instead of
// writing dotted quads literally: a literal in this file would also be a fair
// target for the rule under test.
const ip = (...octets) => octets.join(".")

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100 })
}

/** Redact `text` with the built-ins only and report whether anything changed. */
function isMasked(text) {
  const patterns = buildPatternSet({ keywords: [], regex: [], exclude: [] })
  const session = makeSession()
  return redactText(text, patterns, session).text !== text
}

test("four-part .NET assembly versions are left intact", () => {
  // Regression: a valid dotted quad was masked in these positions, so build and
  // package versions reached the model as placeholders and broke the work.
  for (const text of [
    `AssemblyVersion ${ip(10, 0, 19041, 1)}`,
    `AssemblyFileVersion ${ip(10, 0, 19041, 1)}`,
    `[assembly: AssemblyVersion("${ip(10, 0, 19041, 1)}")]`,
    `AssemblyVersion=${ip(10, 0, 19041, 1)}`,
    `Version: ${ip(1, 2, 3, 4)}`,
    `Version ${ip(1, 2, 3, 4)}`,
    `version ${ip(1, 2, 3, 4)}`,
    `File version ${ip(1, 2, 3, 4)}`,
    `<FileVersion>${ip(10, 0, 19041, 1)}</FileVersion>`,
    `[ProductVersion] ${ip(8, 0, 11, 0)}`,
    `System.Runtime, Version=${ip(8, 0, 0, 0)}, Culture=neutral`,
    `<PackageReference Include="X" Version="${ip(13, 0, 3, 1)}" />`,
  ]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("package and framework versions are left intact", () => {
  // These have no `Version=` keyword at all; the guard is the nearest label.
  for (const text of [
    `Newtonsoft.Json ${ip(13, 0, 3, 3)}`,
    `Microsoft.NETCore.App ${ip(8, 0, 11, 0)}`,
    `TargetFramework net${ip(8, 0, 0, 0)}`,
    `Restored X 1.2.3 (build ${ip(10, 0, 19041, 1)})`,
    `app version: ${ip(3, 4, 5, 6)}`,
  ]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("a bare dotted quad with no label is left intact", () => {
  // Deliberate tradeoff: without surrounding text a four-part version and an
  // address are indistinguishable, and a wrongly masked version does more harm
  // than a missed bare address (which a label or `patterns.keywords` recovers).
  assert.equal(isMasked(ip(203, 0, 113, 9)), false)
  assert.equal(isMasked(`(${ip(203, 0, 113, 9)})`), false)
})

test("addresses labelled as addresses are masked", () => {
  for (const text of [
    `connected to ${ip(192, 168, 1, 10)}`,
    `server ${ip(10, 20, 30, 40)}:8080`,
    `Client IP: ${ip(203, 0, 113, 7)}`,
    `host=${ip(8, 8, 4, 4)}`,
    `via ${ip(172, 16, 254, 1)}`,
    `src=${ip(1, 1, 1, 1)} dst=${ip(9, 9, 9, 9)}`,
    `Reply from ${ip(93, 184, 216, 34)}: bytes=32`,
    `Gateway ${ip(192, 168, 1, 1)}`,
    `subnet ${ip(192, 168, 0, 0)}/24`,
  ]) {
    assert.equal(isMasked(text), true, `expected a mask: ${text}`)
  }
})

test("reserved ranges are masked without a label", () => {
  // These are addresses by construction and never plausible build versions.
  for (const text of [
    `loopback ${ip(127, 0, 0, 1)}`,
    `${ip(127, 0, 0, 1)}:5432  LISTENING`,
    `${ip(192, 168, 1, 5)}`,
    `${ip(169, 254, 1, 1)}`,
    `${ip(224, 0, 0, 1)}`,
  ]) {
    assert.equal(isMasked(text), true, `expected a mask: ${text}`)
  }
})

test("unambiguous address structure overrides a version label", () => {
  // A port, a CIDR suffix or a URL authority is positive address evidence, even
  // when the word "version" sits next to the value.
  for (const text of [
    `version ${ip(1, 2, 3, 4)}:8080`,
    `version ${ip(1, 2, 3, 4)}/24`,
    `http://${ip(1, 2, 3, 4)}/path`,
  ]) {
    assert.equal(isMasked(text), true, `expected a mask: ${text}`)
  }
})

test("a v-prefix marks a version", () => {
  assert.equal(isMasked(`v${ip(1, 2, 3, 4)}`), false)
})

test("a v-prefix beats a nearby address label", () => {
  // Without the prefix rule these read as "labelled address" and would be
  // masked; `v1.2.3.4` right after `host` is still a version.
  for (const text of [`host v${ip(1, 2, 3, 4)}`, `server v${ip(2, 0, 1, 5)}`, `client v${ip(1, 2, 3, 4)}`]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("the nearest label wins when both kinds are present", () => {
  assert.equal(isMasked(`host version ${ip(1, 2, 3, 4)}`), false, "version is nearer")
  assert.equal(isMasked(`version host ${ip(1, 2, 3, 4)}`), true, "host is nearer")
})

test("an address label is only trusted near the value", () => {
  const near = `server ${ip(203, 0, 113, 9)}`
  const far = `server ${"x".repeat(60)} ${ip(203, 0, 113, 9)}`
  assert.equal(isMasked(near), true)
  assert.equal(isMasked(far), false, "a label 60 chars away proves nothing")
})

test("structurally invalid quads stay untouched", () => {
  for (const text of [
    `server ${ip(1, 2, 3, 256)}`,
    `server ${ip(999, 1, 1, 1)}`,
    `server ${ip(192, 168, "01", 1)}`,
    `server ${ip(1, 2, 3, 4, 5)}`,
    `server ${ip(1, 2, 3)}`,
  ]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("a version range is not an address", () => {
  // Regression: every `app.config` in a real .NET tree has
  // `<bindingRedirect oldVersion="0.0.0.0-5.0.0.2">`, and `0.0.0.0` is the
  // reserved value that used to be masked without any label.
  for (const text of [
    `<bindingRedirect oldVersion="0.0.0.0-${ip(5, 0, 0, 2)}" newVersion="${ip(5, 0, 0, 2)}" />`,
    `oldVersion="${ip(0, 0, 0, 0)}-${ip(4, 3, 0, 0)}"`,
    `range ${ip(1, 2, 3, 4)}-${ip(1, 2, 3, 9)}`,
    // An address label must not turn a range into an address.
    `host ${ip(1, 2, 3, 4)}-${ip(1, 2, 3, 9)}`,
    `client ${ip(0, 0, 0, 0)}-${ip(5, 0, 0, 2)}`,
  ]) {
    assert.equal(isMasked(text), false, `expected no mask: ${text}`)
  }
})

test("a range boundary does not swallow a real address", () => {
  // The range gate only fires when a quad follows or precedes the hyphen
  // directly; a hyphen used as punctuation must not disable detection.
  assert.equal(isMasked(`server ${ip(10, 20, 30, 40)} - ok`), true)
  assert.equal(isMasked(`${ip(10, 20, 30, 40)} - the server`), true)
})

test("the all-zero address needs a label of its own", () => {
  // `0.0.0.0` doubles as a .NET version placeholder (`AssemblyVersion 0.0.0.0`),
  // so it is treated like any other ambiguous quad instead of being reserved.
  assert.equal(isMasked(`AssemblyVersion 0.0.0.0`), false)
  assert.equal(isMasked(`listening on 0.0.0.0`), true)
  assert.equal(isMasked(`bind 0.0.0.0`), true)
  assert.equal(isMasked(`0.0.0.0:8080`), true)
})

test("a label inside a dotted identifier does not count", () => {
  // An auto-generated API manual heads every page with
  // `Acme.Client.Core.FormDesigner.Controls`; treating `Client` as an
  // address label masked every section number in the document (~120 hits).
  const text = `Acme.Client.Core.FormDesigner.Controls\n\n${ip(10, 1, 50, 1)} title`
  assert.equal(isMasked(text), false)
  assert.equal(isMasked(`Acme.Server.Core ${ip(10, 1, 50, 1)}`), false)
  // A standalone word is a label, whether it is written plainly or followed by
  // a separator that is not a sentence break.
  assert.equal(isMasked(`Client ${ip(10, 1, 50, 1)}`), true)
  assert.equal(isMasked(`Client: ${ip(10, 1, 50, 1)}`), true)
})

test("a label in a previous sentence does not count", () => {
  // Prose in the manual mentions `сервер`/`клиент` in almost every sentence, so
  // a label separated from the number by a period must not decide it.
  assert.equal(isMasked(`unikalnogo servera.\n\n${ip(2, 4, 1, 2)} heading`), false)
  assert.equal(isMasked(`the client is ready. ${ip(2, 4, 1, 2)}`), false)
})

test("a dotted name before a colon introduces a value, not an address", () => {
  // `[Client] Acme.WebPortal.Shared : 1.2.3.0` and
  // `Newtonsoft.Json : 13.0.3.3` are version reports.
  assert.equal(isMasked(`[Client] Acme.WebPortal.Shared : ${ip(1, 2, 3, 0)}`), false)
  assert.equal(isMasked(`Newtonsoft.Json : ${ip(13, 0, 3, 3)}`), false)
  // Without the dotted name a label still governs: `host : 1.2.3.4` is an address.
  assert.equal(isMasked(`host : ${ip(1, 2, 3, 0)}`), true)
})

test("an address label after the value must be close", () => {
  // A trailing label is weaker evidence than a leading one: `1.2.3.4 (host)`
  // is fine, but a heading word far to the right refers to something else.
  assert.equal(isMasked(`${ip(203, 0, 113, 9)} (host)`), true)
  assert.equal(isMasked(`${ip(203, 0, 113, 9)}; server`), true)
  assert.equal(isMasked(`${ip(2, 4, 1, 2)} ${"x".repeat(30)} my server`), false)
})
