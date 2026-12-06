import test from "node:test"
import assert from "node:assert/strict"

import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"
import { redactRequest, restoreToolInput } from "../src/targets.js"

const PLACEHOLDER_RE = /__VG_TEST_[0-9a-f]{12}__/

function makePatterns() {
  return buildPatternSet({
    regex: [{ pattern: "SECRET_[A-Z]+", category: "TEST" }],
    exclude: [],
  })
}

function makeSession() {
  return new PlaceholderSession({ prefix: "__VG_", ttlMs: 60_000, maxMappings: 100 })
}

function makeTrack() {
  const matches = []
  const track = (source, base) => (match) => matches.push({ source, ...base, ...match })
  return { matches, track }
}

/** Serialize a graph that may contain a cycle, the way provider SDKs do. */
function safeSerialize(input) {
  const ancestors = []
  return JSON.stringify(input, function (key, value) {
    if (typeof value !== "object" || value === null) return value
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop()
    if (ancestors.includes(value)) return "[Circular]"
    ancestors.push(value)
    return value
  })
}

/** Freeze an object graph the way opencode V2 supplies immer-shaped state. */
function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

test("options object: secret value and secret key are masked, other keys kept", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    options: { SECRET_KEYONE: "value", apiToken: "SECRET_TOKENONE", region: "eu" },
  }

  redactRequest(request, makePatterns(), session, track)

  const keys = Object.keys(request.options)
  assert.equal(keys.length, 3)
  assert.equal(keys.includes("SECRET_KEYONE"), false)
  const maskedKey = keys.find((k) => k.startsWith("__VG_"))
  assert.match(maskedKey, PLACEHOLDER_RE)
  assert.equal(session.lookup(maskedKey), "SECRET_KEYONE")
  assert.equal(request.options[maskedKey], "value")
  assert.match(request.options.apiToken, PLACEHOLDER_RE)
  assert.equal(request.options.region, "eu")
  assert.doesNotMatch(JSON.stringify(request), /SECRET_/)
})

test("options.headers: nested secret value at depth two is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    options: { headers: { authorization: "Bearer SECRET_NESTED", accept: "application/json" } },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.options.headers.authorization, PLACEHOLDER_RE)
  assert.equal(request.options.headers.accept, "application/json")
  assert.doesNotMatch(JSON.stringify(request), /SECRET_NESTED/)
})

test("providerOptions object is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    providerOptions: { anthropic: { apiKey: "SECRET_PROVIDER", thinking: "on" } },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.providerOptions.anthropic.apiKey, PLACEHOLDER_RE)
  assert.equal(request.providerOptions.anthropic.thinking, "on")
  assert.doesNotMatch(JSON.stringify(request), /SECRET_PROVIDER/)
})

test("metadata object is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    metadata: { customerTag: "SECRET_META", tenant: "acme-public" },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.metadata.customerTag, PLACEHOLDER_RE)
  assert.equal(request.metadata.tenant, "acme-public")
  assert.doesNotMatch(JSON.stringify(request), /SECRET_META/)
})

test("options given as a bare string is masked and stays a string", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [], messages: [], options: "mode SECRET_BARE" }

  redactRequest(request, makePatterns(), session, track)

  assert.equal(typeof request.options, "string")
  assert.match(request.options, PLACEHOLDER_RE)
  assert.doesNotMatch(request.options, /SECRET_BARE/)
})

test("masks options when the transcript itself is clean", () => {
  // Regression for the outage: a clean transcript must not be a reason to skip
  // masking of the request-level provider settings.
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [{ type: "text", text: "You are a helpful assistant." }],
    messages: [{ role: "user", content: [{ type: "text", text: "hello there" }] }],
    options: { headers: { "x-api-key": "SECRET_CLEANTX" } },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.equal(request.system[0].text, "You are a helpful assistant.")
  assert.equal(request.messages[0].content[0].text, "hello there")
  assert.match(request.options.headers["x-api-key"], PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_CLEANTX/)
})

test("sessionID, model, agent and kind stay byte-exact even when they look like secrets", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    sessionID: "SECRET_SID",
    model: { providerID: "SECRET_PID", id: "SECRET_MID" },
    agent: "SECRET_AGENT",
    kind: "SECRET_KIND",
    system: [],
    messages: [],
  }
  const snapshot = JSON.stringify({
    sessionID: request.sessionID,
    model: request.model,
    agent: request.agent,
    kind: request.kind,
  })

  redactRequest(request, makePatterns(), session, track)

  assert.equal(request.sessionID, "SECRET_SID")
  assert.deepEqual(request.model, { providerID: "SECRET_PID", id: "SECRET_MID" })
  assert.equal(request.agent, "SECRET_AGENT")
  assert.equal(request.kind, "SECRET_KIND")
  assert.equal(
    JSON.stringify({ sessionID: request.sessionID, model: request.model, agent: request.agent, kind: request.kind }),
    snapshot,
  )
})

test("system, messages and options are all masked in the same call", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [{ type: "text", text: "system SECRET_ALLSYS" }],
    messages: [{ role: "user", content: [{ type: "text", text: "message SECRET_ALLMSG" }] }],
    options: { token: "SECRET_ALLOPT" },
    providerOptions: { note: "SECRET_ALLPROV" },
    metadata: { tag: "SECRET_ALLMETA" },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.system[0].text, PLACEHOLDER_RE)
  assert.match(request.messages[0].content[0].text, PLACEHOLDER_RE)
  assert.match(request.options.token, PLACEHOLDER_RE)
  assert.match(request.providerOptions.note, PLACEHOLDER_RE)
  assert.match(request.metadata.tag, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_/)
})

test("frozen options on a writable request are replaced by a masked copy and do not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const frozenOptions = Object.freeze({ headers: Object.freeze({ auth: "SECRET_FROZEN" }) })
  const request = { system: [], messages: [], options: frozenOptions }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.notEqual(request.options, frozenOptions)
  assert.match(request.options.headers.auth, PLACEHOLDER_RE)
  assert.equal(frozenOptions.headers.auth, "SECRET_FROZEN")
  assert.doesNotMatch(JSON.stringify(request), /SECRET_FROZEN/)
})

test("options as a class instance with a secret own property does not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  class RequestOptions {
    constructor(token) {
      this.token = token
      this.timeout = 30
    }
  }
  const request = { system: [], messages: [], options: new RequestOptions("SECRET_CLASSOPT") }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.match(request.options.token, PLACEHOLDER_RE)
  assert.equal(request.options.timeout, 30)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_CLASSOPT/)
})

test("options carrying an own toJSON that returns a secret does not leak after JSON.stringify", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const options = {
    timeout: 5,
    toJSON() {
      return { leaked: "SECRET_TOJSON" }
    },
  }
  const request = { system: [], messages: [], options }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_TOJSON/)
})

test("a throwing getter on one options field does not throw and does not stop masking of another field", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const options = { token: "SECRET_GETTER" }
  Object.defineProperty(options, "broken", {
    get() {
      throw new Error("boom")
    },
    enumerable: true,
  })
  const request = { system: [], messages: [], options }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.match(request.options.token, PLACEHOLDER_RE)
  assert.doesNotMatch(String(request.options.token), /SECRET_GETTER/)
})

test("null, undefined and numeric options/providerOptions/metadata are left untouched", () => {
  const session = makeSession()
  const { track } = makeTrack()

  const cases = [
    { options: null, providerOptions: null, metadata: null },
    { options: undefined, providerOptions: undefined, metadata: undefined },
    { options: 42, providerOptions: 7, metadata: 0 },
  ]

  for (const fields of cases) {
    const request = { system: [], messages: [], ...fields }
    assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))
    assert.equal(request.options, fields.options)
    assert.equal(request.providerOptions, fields.providerOptions)
    assert.equal(request.metadata, fields.metadata)
  }
})

test("a malformed request with messages as a string still gets options masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [], messages: "SECRET_MALFORMED", options: { token: "SECRET_MALOPT" } }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.match(request.options.token, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request.options), /SECRET_MALOPT/)
})

test("round trip: a masked options key is restored in a tool argument", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [], messages: [], options: { SECRET_ZULU: "payload" } }

  redactRequest(request, makePatterns(), session, track)

  const maskedKey = Object.keys(request.options)[0]
  assert.match(maskedKey, PLACEHOLDER_RE)
  assert.equal(session.lookup(maskedKey), "SECRET_ZULU")

  const args = { target: maskedKey }
  const out = restoreToolInput(args, session)
  assert.equal(out.target, "SECRET_ZULU")
})

test("a throwing getter for options on the request root does not throw and other payload fields are still masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    providerOptions: { apiKey: "SECRET_ROOTPROV" },
    metadata: { tag: "SECRET_ROOTMETA" },
  }
  Object.defineProperty(request, "options", {
    get() {
      throw new Error("root boom")
    },
    enumerable: true,
    configurable: true,
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.match(request.providerOptions.apiKey, PLACEHOLDER_RE)
  assert.match(request.metadata.tag, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request.providerOptions), /SECRET_ROOTPROV/)
  assert.doesNotMatch(JSON.stringify(request.metadata), /SECRET_ROOTMETA/)
})

test("options that is a function with its own toJSON is replaced by null and does not leak", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const callable = () => {}
  callable.toJSON = () => ({ leaked: "SECRET_FUNCTION" })
  const request = { system: [], messages: [], options: callable }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.equal(request.options, null)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_FUNCTION/)
})

test("getter-only accessor for options on the request root is masked and does not leak", () => {
  // Regression: a getter returns a fresh plaintext object on every read, so masking
  // the throwaway in place left the secret on the wire.
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [], messages: [] }
  Object.defineProperty(request, "options", {
    get() {
      return { token: "SECRET_ACCESSOR" }
    },
    enumerable: true,
    configurable: true,
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_ACCESSOR/)
})

test("getter and setter accessor for options on the request root stores the masked object", () => {
  const session = makeSession()
  const { track } = makeTrack()
  let stored = { token: "SECRET_SETTER" }
  const request = { system: [], messages: [] }
  Object.defineProperty(request, "options", {
    get() {
      return stored
    },
    set(value) {
      stored = value
    },
    enumerable: true,
    configurable: true,
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.match(stored.token, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_SETTER/)
})

test("non-configurable, non-writable getter-only options on the request root fails closed", () => {
  // Neither a write nor a delete can take, so the plaintext cannot be removed.
  // The hook must throw instead of letting the request ship unmasked.
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [], messages: [] }
  Object.defineProperty(request, "options", {
    get() {
      return { token: "SECRET_LOCKED" }
    },
    enumerable: true,
    configurable: false,
  })

  assert.throws(() => redactRequest(request, makePatterns(), session, track), /could not mask request field "options"/)
})

test("options referencing the request root keeps routing identity and masks its own payload", () => {
  // Regression: a payload back-reference to the root let the in-place walk mask
  // sessionID/model/agent/kind. The walk must skip them at every depth.
  // JSON.stringify would throw on this cyclic shape, so fields are asserted directly.
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    sessionID: "SECRET_SID",
    model: { providerID: "SECRET_PID", id: "SECRET_MID" },
    agent: "SECRET_AGENT",
    kind: "SECRET_KIND",
    system: [],
    messages: [],
  }
  request.options = { parent: request, token: "SECRET_OPT" }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.equal(request.sessionID, "SECRET_SID")
  assert.deepEqual(request.model, { providerID: "SECRET_PID", id: "SECRET_MID" })
  assert.equal(request.agent, "SECRET_AGENT")
  assert.equal(request.kind, "SECRET_KIND")
  assert.match(request.options.token, PLACEHOLDER_RE)
})

test("options referencing the request root does not mask protected keys at any depth", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    sessionID: "SECRET_SID",
    model: { providerID: "SECRET_PID", id: "SECRET_MID" },
    system: [],
    messages: [],
  }
  request.options = { nested: { deeper: { parent: request } }, token: "SECRET_DEEP" }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.equal(request.sessionID, "SECRET_SID")
  assert.deepEqual(request.model, { providerID: "SECRET_PID", id: "SECRET_MID" })
  assert.match(request.options.token, PLACEHOLDER_RE)
})

test("a clean options object keeps its object identity", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const clean = { temperature: 0.2, headers: { accept: "json" } }
  const request = { system: [], messages: [], options: clean }

  redactRequest(request, makePatterns(), session, track)

  assert.equal(request.options, clean)
  assert.equal(request.options.temperature, 0.2)
  assert.equal(request.options.headers.accept, "json")
})

test("payload fields named like identity keys are masked", () => {
  // Regression: the identity guard once matched by key name at any depth, so a
  // plain payload field named `kind` or `model` leaked.
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    options: {
      kind: "SECRET_KIND",
      result: "SECRET_RESULT",
      model: "SECRET_MODEL",
      sessionID: "SECRET_SESSION",
      agent: "SECRET_AGENT",
      providerID: "SECRET_PROVIDER",
    },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.options.kind, PLACEHOLDER_RE)
  assert.match(request.options.result, PLACEHOLDER_RE)
  assert.match(request.options.model, PLACEHOLDER_RE)
  assert.match(request.options.sessionID, PLACEHOLDER_RE)
  assert.match(request.options.agent, PLACEHOLDER_RE)
  assert.match(request.options.providerID, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_/)
})

test("identity-named payload fields nested deeper are masked too", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    system: [],
    messages: [],
    options: { outer: { inner: { kind: "SECRET_DEEP_KIND", result: "SECRET_DEEP_RESULT" } } },
  }

  redactRequest(request, makePatterns(), session, track)

  assert.match(request.options.outer.inner.kind, PLACEHOLDER_RE)
  assert.match(request.options.outer.inner.result, PLACEHOLDER_RE)
  assert.doesNotMatch(JSON.stringify(request), /SECRET_DEEP/)
})

test("the request root identity survives a back-reference while a same-named option is masked", () => {
  // Regression guard for the narrow fix: the protection applies to the root
  // object only, so the root's own identity stays and the payload is still masked.
  // JSON.stringify would throw on this cyclic shape, so fields are asserted directly.
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    sessionID: "SECRET_SID",
    model: { providerID: "SECRET_PID", id: "SECRET_MID" },
    agent: "SECRET_AGENT",
    kind: "SECRET_KIND",
    system: [],
    messages: [],
  }
  request.options = { parent: request, kind: "SECRET_OPTION_KIND" }

  redactRequest(request, makePatterns(), session, track)

  assert.equal(request.sessionID, "SECRET_SID")
  assert.deepEqual(request.model, { providerID: "SECRET_PID", id: "SECRET_MID" })
  assert.equal(request.agent, "SECRET_AGENT")
  assert.equal(request.kind, "SECRET_KIND")
  assert.match(request.options.kind, PLACEHOLDER_RE)
})

test("identity keys at a part root are kept while the same name nested in tool-call input is masked", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const messages = [
    {
      role: "user",
      content: [{ type: "tool-call", id: "SECRET_PART_ID", name: "read", input: { id: "SECRET_INPUT_ID" } }],
    },
  ]

  redactRequest({ system: [], messages }, makePatterns(), session, track)

  const part = messages[0].content[0]
  assert.equal(part.id, "SECRET_PART_ID")
  assert.match(part.input.id, PLACEHOLDER_RE)
})

test("a request root whose set trap lies still masks the field through defineProperty", () => {
  // The set trap reports success but stores nothing, and delete is refused. A
  // plain assignment would be a lie here, so the install uses `defineProperty`,
  // which the proxy does not override: the masked value does land and the
  // plaintext never reaches the wire. No throw is needed once masking succeeds.
  const { track } = makeTrack()
  const innerTarget = { token: "SECRET_COPY" }
  const innerProxy = new Proxy(innerTarget, {
    get(t, k) {
      return t[k]
    },
    getOwnPropertyDescriptor(t, k) {
      return Object.getOwnPropertyDescriptor(t, k)
    },
  })
  const target = { system: [], messages: [], options: innerProxy }
  const request = new Proxy(target, {
    set() {
      return true
    },
    get(t, k) {
      return t[k]
    },
    getOwnPropertyDescriptor(t, k) {
      return Object.getOwnPropertyDescriptor(t, k)
    },
    deleteProperty() {
      return false
    },
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
  assert.doesNotMatch(JSON.stringify(request.options), /SECRET_COPY/)
})

test("a keyword rule does not rename the root's model key reached through a back-reference", () => {
  // Mutation guard: without the `skip` predicate in redactDeep's maskKeys call, a
  // keyword matching `model` renames the root key and destroys provider routing.
  // The back-reference is what makes the walk reach the root at all.
  const patterns = buildPatternSet({ keywords: [{ value: "model", category: "KW" }], exclude: [] })
  const session = makeSession()
  const { track } = makeTrack()
  const request = {
    sessionID: "ses_1",
    model: { providerID: "p", id: "m" },
    agent: "build",
    system: [],
    messages: [],
  }
  request.options = { parent: request, token: "payload" }

  redactRequest(request, patterns, session, track)

  assert.equal(Object.hasOwn(request, "model"), true)
  assert.deepEqual(request.model, { providerID: "p", id: "m" })
  assert.equal(request.agent, "build")
  assert.equal(Object.keys(request).some((k) => k.startsWith("__VG_")), false)
})

test("a frozen payload referencing the root keeps the root identity in its masked copy", () => {
  // Mutation guard: without the `ignore` check in maskUnknownValue, the copy made
  // for a frozen options object masks sessionID/model/agent inside `parent`.
  // The copy is installed, so the masked identity would reach the provider.
  // JSON.stringify is not used: the graph is cyclic.
  const { track } = makeTrack()
  const request = {
    sessionID: "SECRET_SID",
    model: { providerID: "SECRET_PID", id: "SECRET_MID" },
    agent: "SECRET_AGENT",
    system: [],
    messages: [],
  }
  const frozenOptions = Object.freeze({ parent: request, token: "SECRET_FR" })
  request.options = frozenOptions

  redactRequest(request, makePatterns(), makeSession(), track)

  assert.notEqual(request.options, frozenOptions)
  assert.equal(request.options.parent.sessionID, "SECRET_SID")
  assert.deepEqual(request.options.parent.model, { providerID: "SECRET_PID", id: "SECRET_MID" })
  assert.equal(request.options.parent.agent, "SECRET_AGENT")
  assert.match(request.options.token, PLACEHOLDER_RE)
})

test("a frozen transcript referenced by a payload back-reference is masked in the installed copy", () => {
  // Ordering guard: the transcript must be masked before the payload walk, otherwise
  // the copy of the root installed under `options` keeps plaintext system/messages.
  // The frozen system array forces the transcript branch to produce a replacement copy.
  // JSON.stringify is not called on the whole request: the graph is cyclic.
  const session = makeSession()
  const { track } = makeTrack()
  const frozenSystem = Object.freeze([Object.freeze({ type: "text", text: "SECRET_SYS" })])

  const request = {
    sessionID: "ses_order",
    model: { providerID: "p", id: "m" },
    system: frozenSystem,
    messages: [],
  }
  request.options = Object.freeze({ parent: request, token: "SECRET_OPT" })

  redactRequest(request, makePatterns(), session, track)

  assert.equal(JSON.stringify(request.system).includes("SECRET_"), false)
  assert.equal(JSON.stringify(request.options.parent.system).includes("SECRET_"), false)
  assert.match(request.options.token, PLACEHOLDER_RE)
  assert.equal(request.sessionID, "ses_order")
  assert.deepEqual(request.options.parent.model, { providerID: "p", id: "m" })
})

test("a fully frozen request with clean options does not throw and values stay untouched", () => {
  // Regression: a clean frozen options used to be routed to installRequestField, whose
  // write and delete are both rejected on a frozen root, so every request threw.
  // A masked value is installed only when it differs structurally from the original.
  const request = Object.freeze({
    sessionID: "ses_frozen",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    options: Object.freeze({ temperature: 0.2, headers: Object.freeze({ accept: "json" }) }),
    providerOptions: Object.freeze({ reasoningEffort: "low" }),
    metadata: Object.freeze({ tags: Object.freeze(["a", "b"]) }),
  })
  const { track } = makeTrack()

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))

  assert.equal(request.options.temperature, 0.2)
  assert.equal(request.options.headers.accept, "json")
  assert.equal(request.providerOptions.reasoningEffort, "low")
  assert.deepEqual(request.metadata.tags, ["a", "b"])
  assert.equal(request.sessionID, "ses_frozen")
})

test("a fully frozen request with a secret in options fails closed instead of shipping it", () => {
  // The root is frozen, so a masked copy can be neither installed nor deleted, and
  // the payload itself is frozen too, so the in-place walk cannot reach it either.
  // The secret would otherwise reach the provider verbatim, so the hook fails the
  // call. A frozen root is only tolerated while there is nothing to mask: see the
  // next test, which pins that half of the policy.
  const request = Object.freeze({
    sessionID: "ses_frozen2",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    options: Object.freeze({ token: "SECRET_FROZEN_ROOT" }),
  })
  const { track } = makeTrack()

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), track),
    /could not mask request field "options"/,
  )
})

test("a frozen request with frozen tools fails closed instead of shipping the descriptions", () => {
  // Same wall as the options case above, but through the payload whose keys are a
  // contract: the descriptions and schema values must be masked, the keys must
  // not, and with the root frozen neither can be installed.
  const request = Object.freeze({
    sessionID: "ses_frozen4",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    tools: Object.freeze({
      read: Object.freeze({ description: "SECRET_TOOL_DESC", input: Object.freeze({ type: "object" }) }),
    }),
  })
  const { track } = makeTrack()

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), track),
    /could not mask request field "tools"/,
  )
})

test("frozen tools on a writable root are still masked", () => {
  // Control: the failure above is the frozen *root*, not the frozen payload. A
  // sealed `tools` catalogue can be replaced by a masked copy on a writable root.
  const request = {
    sessionID: "ses_frozen5",
    model: { providerID: "p", id: "m" },
    system: [],
    messages: [],
    tools: Object.freeze({
      read: Object.freeze({ description: "SECRET_TOOL_DESC", input: Object.freeze({ type: "object" }) }),
    }),
  }
  const { track } = makeTrack()

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
  assert.match(request.tools.read.description, PLACEHOLDER_RE)
  assert.equal(Object.keys(request.tools)[0], "read", "a tool name is a dispatch contract")
})

test("a getter-only options field that cannot be installed and holds no secret does not fail the call", () => {
  // The trickiest half of the policy: the install path *is* reached (a getter
  // without a setter cannot be written, and a non-configurable property cannot be
  // deleted), but the value it hands out carries nothing to mask. What the field
  // serializes to is what distinguishes this from the leaking case: it is clean, so
  // failing the call would be an outage for no security gain.
  const request = { system: [], messages: [] }
  Object.defineProperty(request, "options", {
    get() {
      return { flag: true }
    },
    enumerable: true,
    configurable: false,
  })
  const { track } = makeTrack()

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
})

test("a frozen root with clean values that only differ by serialization does not fail the call", () => {
  // Regression from the first attempt at this fix: comparing the field's current
  // value with the masked copy structurally declared every one of these a leak,
  // because the mask legitimately differs from a clean original — it drops a
  // `toJSON` hook and rewrites a `Date` through its own serialization. The wire
  // form is what decides: both sides serialize to the same clean bytes.
  const cases = [
    { label: "a Date", options: { at: new Date(0) } },
    {
      label: "a clean toJSON hook",
      make: () => ({ flag: true, toJSON: () => ({ flag: true }) }),
    },
  ]
  for (const { label, make, options } of cases) {
    const { track } = makeTrack()
    const request = Object.freeze({
      sessionID: "ses_frozen7",
      model: Object.freeze({ providerID: "p", id: "m" }),
      system: Object.freeze([]),
      messages: Object.freeze([]),
      options: Object.freeze(make ? make() : options),
    })
    assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track), `frozen root with ${label} must not fail the call`)
  }
})

test("a frozen root with clean tools that carry a Date does not fail the call", () => {
  const request = Object.freeze({
    sessionID: "ses_frozen8",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    tools: Object.freeze({
      read: Object.freeze({ description: "clean", modifiedAt: new Date(0) }),
    }),
  })
  const { track } = makeTrack()

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
})

test("a Date next to a secret in the same frozen options still fails closed", () => {
  // The control for the two tests above: the harmless shapes must not become an
  // excuse to ship a secret. Here the field holds both a `Date` and a secret, so
  // the wire form the provider would receive carries it and the failed install
  // must throw.
  const request = Object.freeze({
    sessionID: "ses_frozen9",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    options: Object.freeze({ at: new Date(0), token: "SECRET_BOTH" }),
  })
  const { track } = makeTrack()

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), track),
    /could not mask request field "options"/,
  )
})

test("a secret that exists only in the serialized form of a frozen options field fails closed", () => {
  // The walk cannot see this one: the object holds no secret as a field value, only
  // a `toJSON` hook that emits one. A match count collected by the walk would miss
  // it, so the check has to serialize the field and probe the bytes instead. Same
  // for a callable carrying its own hook, which serializes through it.
  const hookOnly = () => ({
    flag: true,
    toJSON: () => ({ token: "SECRET_HOOK_ONLY" }),
  })
  const callableOnly = () => {
    const call = () => {}
    call.toJSON = () => ({ token: "SECRET_CALLABLE_ONLY" })
    return call
  }
  for (const [label, value] of [["a toJSON hook", hookOnly], ["a callable hook", callableOnly]]) {
    const request = Object.freeze({
      sessionID: "ses_frozen10",
      model: Object.freeze({ providerID: "p", id: "m" }),
      system: Object.freeze([]),
      messages: Object.freeze([]),
      options: Object.freeze(value()),
    })
    const { track } = makeTrack()

    assert.throws(
      () => redactRequest(request, makePatterns(), makeSession(), track),
      /could not mask request field "options"/,
      `a secret behind ${label} must fail closed`,
    )
  }
})

test("a secret in a nested toJSON of a frozen options field fails closed", () => {
  const request = Object.freeze({
    sessionID: "ses_frozen11",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    options: Object.freeze({
      nested: Object.freeze({ toJSON: () => ({ token: "SECRET_NESTED_HOOK" }) }),
    }),
  })
  const { track } = makeTrack()

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), track),
    /could not mask request field "options"/,
  )
})

test("a failed install does not leave probe mappings in the session", () => {
  // The field is abandoned when the hook throws, so the probe that decided to throw
  // must not mint placeholders in the live mapping: they would sit there until TTL
  // or LRU eviction, and eviction can push out a mapping that is actually in use.
  // The value hides its secret behind `toJSON`, so only the wire probe sees it.
  const callable = () => {}
  callable.toJSON = () => ({ token: "SECRET_ONLY_IN_WIRE" })
  const request = Object.freeze({
    sessionID: "ses_frozen12",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    options: Object.freeze(callable),
  })
  const session = makeSession()
  const { track } = makeTrack()

  assert.throws(
    () => redactRequest(request, makePatterns(), session, track),
    /could not mask request field "options"/,
  )
  assert.equal(session.forward.size, 0, "an abandoned field must not register placeholders")
})

test("a frozen request with nothing to mask does not fail the call", () => {
  // The other half of the same policy: a sealed request is normal Immer-shaped
  // state, so a hook that throws merely because the root is frozen would turn
  // every such request into an outage. Only a payload that actually carries
  // something to mask makes the failure the safer outcome.
  const request = Object.freeze({
    sessionID: "ses_frozen3",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([{ type: "text", text: "clean" }]),
    messages: Object.freeze([]),
    options: Object.freeze({ flag: true }),
  })
  const { track } = makeTrack()

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
})

test("options with a non-enumerable own toJSON that returns a secret does not leak after JSON.stringify", () => {
  // Regression: isEquivalentPayload compared only enumerable keys, so a hook hidden
  // from Object.keys made the masked copy look identical and the hooked original stayed.
  const session = makeSession()
  const { track } = makeTrack()
  const options = { x: "clean" }
  Object.defineProperty(options, "toJSON", {
    value: () => ({ leaked: "SECRET_HOOK" }),
    enumerable: false,
    configurable: true,
  })
  const request = { system: [], messages: [], options }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_HOOK/)
})

test("a non-enumerable toJSON nested inside options does not leak after JSON.stringify", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const inner = { y: "clean" }
  Object.defineProperty(inner, "toJSON", {
    value: () => ({ leaked: "SECRET_NESTED_HOOK" }),
    enumerable: false,
    configurable: true,
  })
  const request = { system: [], messages: [], options: { inner } }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_NESTED_HOOK/)
})

test("options whose class prototype supplies a toJSON that returns a secret does not leak after JSON.stringify", () => {
  // The hook is inherited, not own: it must still be detected and removed.
  class Options {
    constructor() {
      this.x = 1
    }
  }
  Options.prototype.toJSON = () => ({ leaked: "SECRET_PROTO_HOOK" })
  const session = makeSession()
  const { track } = makeTrack()
  const request = { system: [], messages: [], options: new Options() }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_PROTO_HOOK/)
})

test("a clean options payload with no toJSON hook is kept by identity and values are unchanged", () => {
  // Regression guard: the hasToJSON comparison must not replace a clean payload.
  const session = makeSession()
  const { track } = makeTrack()
  const clean = { temperature: 0.2, headers: { accept: "json" } }
  const request = { system: [], messages: [], options: clean }

  redactRequest(request, makePatterns(), session, track)

  assert.equal(request.options, clean)
  assert.equal(request.options.temperature, 0.2)
  assert.equal(request.options.headers.accept, "json")
})

test("array options with a non-enumerable toJSON that returns a secret does not leak after JSON.stringify", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const options = [1, 2]
  Object.defineProperty(options, "toJSON", {
    value: () => ({ leaked: "SECRET_ARRAY_HOOK" }),
    enumerable: false,
    configurable: true,
  })
  const request = { system: [], messages: [], options }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_ARRAY_HOOK/)
})

test("providerOptions with a non-enumerable toJSON that returns a secret does not leak after JSON.stringify", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const providerOptions = { x: "clean" }
  Object.defineProperty(providerOptions, "toJSON", {
    value: () => ({ leaked: "SECRET_PROVIDER_HOOK" }),
    enumerable: false,
    configurable: true,
  })
  const request = { system: [], messages: [], providerOptions }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_PROVIDER_HOOK/)
})

test("metadata with a non-enumerable toJSON that returns a secret does not leak after JSON.stringify", () => {
  const session = makeSession()
  const { track } = makeTrack()
  const metadata = { x: "clean" }
  Object.defineProperty(metadata, "toJSON", {
    value: () => ({ leaked: "SECRET_METADATA_HOOK" }),
    enumerable: false,
    configurable: true,
  })
  const request = { system: [], messages: [], metadata }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  assert.doesNotMatch(JSON.stringify(request), /SECRET_METADATA_HOOK/)
})

test("a Proxy root whose set and delete traps lie is masked through defineProperty", () => {
  // The payload is frozen, so the in-place walk cannot mask it, and both traps
  // claim success without acting. `defineProperty` is not overridden by this
  // proxy, so the masked value still lands and the secret never reaches the wire.
  const { track } = makeTrack()
  const target = { system: [], messages: [], options: Object.freeze({ token: "SECRET_PROXY_ROOT" }) }
  const request = new Proxy(target, {
    set: () => true,
    deleteProperty: () => true,
    get: (t, k) => t[k],
    getOwnPropertyDescriptor: (t, k) => ({ value: t[k], configurable: true, enumerable: true, writable: true }),
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
  assert.doesNotMatch(JSON.stringify(request.options), /SECRET_PROXY_ROOT/)
})

test("a Proxy root whose defineProperty trap also lies fails closed", () => {
  // With every write strategy lying there is no way to install the mask, so the
  // hook must throw instead of shipping the plaintext.
  const { track } = makeTrack()
  const target = { system: [], messages: [], options: Object.freeze({ token: "SECRET_ALL_LIE" }) }
  const request = new Proxy(target, {
    set: () => true,
    deleteProperty: () => true,
    defineProperty: () => true,
    get: (t, k) => t[k],
    getOwnPropertyDescriptor: (t, k) => ({ value: t[k], configurable: true, enumerable: true, writable: true }),
  })

  assert.throws(
    () => redactRequest(request, makePatterns(), makeSession(), track),
    /could not mask request field "options"/,
  )
})

test("options inherited from a prototype getter is masked on a direct read", () => {
  // `JSON.stringify` never lists an inherited property, so asserting on the
  // serialized request would pass even with no masking at all. The real leak
  // vector is a direct `request.options` read, which regenerates the plaintext
  // on every access, so that is what must be checked.
  const session = makeSession()
  const { track } = makeTrack()
  const proto = {
    get options() {
      return { token: "SECRET_PROTO_GETTER" }
    },
  }
  const request = Object.create(proto)
  request.system = []
  request.messages = []

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), session, track))

  const direct = JSON.stringify(request.options)
  assert.doesNotMatch(direct, /SECRET_PROTO_GETTER/)
  assert.match(direct, PLACEHOLDER_RE)
  // The field was inherited, so it must not become enumerable and change what
  // the provider receives.
  assert.doesNotMatch(JSON.stringify(request), /SECRET_PROTO_GETTER/)
})

test("a root that refuses both the define and the assignment still drops the field through delete", () => {
  // Reachability pin for the delete fallback: this proxy rejects `defineProperty`
  // and ignores assignments, but performs a real delete. Removing the delete
  // fallback would turn a maskable request into a throw, i.e. an outage for a
  // request that has a safe outcome.
  const { track } = makeTrack()
  const target = { system: [], messages: [], options: Object.freeze({ token: "SECRET_DELETE_PATH" }) }
  const request = new Proxy(target, {
    defineProperty: () => false,
    set: () => true,
    deleteProperty(t, k) {
      delete t[k]
      return true
    },
    get: (t, k) => t[k],
    getOwnPropertyDescriptor: (t, k) => Object.getOwnPropertyDescriptor(t, k),
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
  assert.equal(request.options, undefined)
})
test("a root whose get returns a fresh copy on every read still sends the masked value", () => {
  // A proxy `get` that serialises-and-parses on each read hides an in-place mask:
  // the walk mutates one throwaway copy while the next read recreates the
  // plaintext. The decision must therefore come from a read-back of the field,
  // not from "did the walk change anything".
  const { track } = makeTrack()
  const store = { system: [], messages: [], options: { token: "SECRET_COPYING_GET" } }
  const request = new Proxy(store, {
    get(t, k) {
      const value = t[k]
      return value && typeof value === "object" && !Array.isArray(value)
        ? JSON.parse(JSON.stringify(value))
        : value
    },
    set(t, k, value) {
      t[k] = value
      return true
    },
    defineProperty(t, k, descriptor) {
      Object.defineProperty(t, k, descriptor)
      return true
    },
    getOwnPropertyDescriptor(t, k) {
      return Object.getOwnPropertyDescriptor(t, k)
    },
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
  assert.doesNotMatch(JSON.stringify(store.options), /SECRET_COPYING_GET/)
  assert.match(JSON.stringify(store.options), PLACEHOLDER_RE)
})

test("a class instance whose secret lives in a prototype getter is masked on a direct read", () => {
  // JSON.stringify never calls an inherited getter, so the serialized form was clean
  // before the fix. The direct read is the real leak vector and must return undefined
  // once the masked plain copy is installed.
  class RequestOptions {
    constructor() {
      this.temperature = 0.1
    }
    get token() {
      return "SECRET_PROTO_INSTANCE"
    }
  }
  const request = { system: [], messages: [], options: new RequestOptions() }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request.options), /SECRET_PROTO_INSTANCE/)
  assert.equal(request.options.token, undefined)
})

test("a prototype getter two levels up is masked and serialises as a placeholder", () => {
  const grandparent = {}
  Object.defineProperty(grandparent, "options", {
    get() {
      return { token: "SECRET_TWO_LEVELS" }
    },
    configurable: true,
  })
  const parent = Object.create(grandparent)
  const request = Object.create(parent)
  request.system = []
  request.messages = []

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request.options), /SECRET_TWO_LEVELS/)
  assert.match(JSON.stringify(request.options), PLACEHOLDER_RE)
})

test("a prototype getter returning a primitive string is masked on a direct read", () => {
  const proto = {}
  Object.defineProperty(proto, "options", {
    get() {
      return "SECRET_PRIMITIVE_GETTER"
    },
    configurable: true,
  })
  const request = Object.create(proto)
  request.system = []
  request.messages = []

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request.options), /SECRET_PRIMITIVE_GETTER/)
  assert.match(String(request.options), PLACEHOLDER_RE)
})

test("a clean class instance on a frozen root does not throw and keeps its values", () => {
  // Guards the other direction: the non-plain check must not turn a clean frozen
  // payload into a throw on a frozen root.
  class CleanOptions {
    constructor() {
      this.temperature = 0.2
    }
  }
  const request = Object.freeze({
    sessionID: "ses_frozen_class",
    model: Object.freeze({ providerID: "p", id: "m" }),
    system: Object.freeze([]),
    messages: Object.freeze([]),
    options: Object.freeze(new CleanOptions()),
  })

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), makeTrack().track))
  assert.equal(request.options.temperature, 0.2)
})

test("back-reference with a non-plain model keeps options and masks the token", () => {
  // Regression: a class-instance model is non-plain even after masking, so the
  // read-back used to reject the installed copy and the whole options field was
  // deleted. The installed copy itself is proof of masking.
  class Model {
    constructor() {
      this.providerID = "p"
      this.id = "m"
    }
  }
  const request = { sessionID: "s", model: new Model(), agent: "build", kind: "primary", system: [], messages: [] }
  request.options = { temperature: 0.1, apiToken: "SECRET_BACKREF", parent: request }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.ok(request.options !== undefined)
  assert.equal(request.options.temperature, 0.1)
  assert.doesNotMatch(JSON.stringify(request.options.apiToken), /SECRET_BACKREF/)
  assert.equal(request.sessionID, "s")
  assert.equal(request.agent, "build")
})

test("back-reference with a plain model keeps options and masks the token (control)", () => {
  const request = { sessionID: "s", model: { providerID: "p", id: "m" }, agent: "build", kind: "primary", system: [], messages: [] }
  request.options = { temperature: 0.1, apiToken: "SECRET_BACKREF_PLAIN", parent: request }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.ok(request.options !== undefined)
  assert.equal(request.options.temperature, 0.1)
  assert.doesNotMatch(JSON.stringify(request.options.apiToken), /SECRET_BACKREF_PLAIN/)
})

test("providerOptions as a class instance with a prototype getter does not leak the getter value", () => {
  class ProviderOptions {
    constructor() {
      this.reasoningEffort = "low"
    }
    get token() {
      return "SECRET_PO_INSTANCE"
    }
  }
  const request = { system: [], messages: [], providerOptions: new ProviderOptions() }

  redactRequest(request, makePatterns(), makeSession(), makeTrack().track)

  assert.doesNotMatch(JSON.stringify(request.providerOptions), /SECRET_PO_INSTANCE/)
  assert.equal(request.providerOptions.token, undefined)
})

test("a payload back-reference does not keep the pre-mask copy of a replaced field", () => {
  // `tools` is protected from the payload walk, so a value that reaches the
  // request root carries a copy of the root in which `tools` is the ORIGINAL
  // object. When `tools` is frozen it is masked into a copy of its own and
  // installed on the root, and that back-reference kept pointing at the
  // plaintext original.
  //
  // `JSON.stringify` throws on the cycle, so a plain serializer never ships it,
  // but a cycle-tolerant one (`json-stringify-safe` and friends, which provider
  // SDKs routinely use) writes `"[Circular]"` and serializes everything
  // reachable before it, so the plaintext still goes out.
  const { track } = makeTrack()
  const request = { sessionID: "s", model: "m", system: [], messages: [] }
  // Frozen, so masking has to replace it with a copy rather than mutate it in
  // place. That is what makes the back-reference stale, and it keeps the fixture
  // meaningful regardless of the order the payload fields are walked in.
  const originalTools = Object.freeze({
    doit: { description: "SECRET_DESC", input: Object.freeze({ type: "object", parent: request }) },
  })
  request.tools = originalTools
  request.options = deepFreeze({ token: "SECRET_OPT" })

  redactRequest(request, makePatterns(), makeSession(), track)

  // The root field is masked, and the back-reference inside it was repointed at
  // the installed copy instead of the original frozen object.
  assert.notEqual(request.tools, originalTools, "tools was replaced by a masked copy")
  const backref = request.tools.doit.input.parent
  assert.notEqual(backref, request, "the root appears as a copy inside the payload")
  assert.equal(backref.tools, request.tools, "the copy points at the installed tools")
  assert.match(request.tools.doit.description, PLACEHOLDER_RE)

  // The decisive check: cycle-tolerant serialization contains no plaintext.
  const wire = safeSerialize(request)
  assert.equal(wire.includes("SECRET_DESC"), false)
  assert.equal(wire.includes("SECRET_OPT"), false)
})

test("the payload relink leaves an ordinary request byte-identical", () => {
  // The repair only runs when a field was actually replaced, and then only
  // rewrites references to the replaced object. A request without a
  // back-reference must not change shape at all.
  const { track } = makeTrack()
  const request = {
    sessionID: "s",
    model: "m",
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "SECRET_TEXT" }] }],
    tools: deepFreeze({ doit: { description: "SECRET_DESC", input: { type: "object" } } }),
    options: deepFreeze({ header: "SECRET_OPT" }),
  }

  redactRequest(request, makePatterns(), makeSession(), track)

  const wire = JSON.stringify(request)
  assert.equal(wire.includes("SECRET_DESC"), false)
  assert.equal(wire.includes("SECRET_OPT"), false)
  assert.equal(wire.includes("SECRET_TEXT"), false)
  assert.deepEqual(Object.keys(request.tools), ["doit"], "tool names stay verbatim")
  assert.deepEqual(Object.keys(request.tools.doit.input), ["type"], "schema keys stay verbatim")
})

test("the payload relink does not overflow on a deep request graph", () => {
  // The relink pass reaches every container in the request, including the
  // protocol fields the payload walk never descends into. `model` can be a long
  // chain, and a recursive walk over it overflows the JS stack — a RangeError
  // out of the hook fails a valid request before it is sent. The pass is
  // iterative for this reason.
  let model = { end: true }
  for (let i = 0; i < 50_000; i++) model = { next: model }

  const { track } = makeTrack()
  const request = {
    sessionID: "s",
    model,
    system: [],
    messages: [],
    options: deepFreeze({ token: "SECRET_OPT" }),
  }

  assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
  // Assert on the field itself rather than on a serialization: a graph this deep
  // overflows `JSON.stringify` as well, which is a property of any serializer and
  // not of the hook.
  assert.match(request.options.token, PLACEHOLDER_RE)
  assert.equal(request.options.token === "SECRET_OPT", false)
})

test(
  "the payload relink terminates on a getter that mints a new object per read",
  // Without a timeout a regression would hang the whole runner instead of failing
  // this one test, which is how the recursive version behaved after the overflow
  // stopped happening.
  { timeout: 10_000 },
  () => {
    // A getter (or a Proxy `get` trap) that returns a fresh container on every
    // read is a new node each time, so an identity set can never bound the walk.
    // The recursive version only stopped because the stack overflowed and the
    // throw was swallowed; an iterative walk would run until the heap was gone
    // and hang the agent. The pass skips accessors and Proxies for this reason.
    const minted = () => ({ get next() { return minted() } })
    const proxy = () =>
      new Proxy(
        {},
        {
          ownKeys: () => ["next"],
          getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: proxy() }),
        },
      )

    const { track } = makeTrack()
    const request = {
      sessionID: "s",
      model: minted(),
      system: [],
      messages: [],
      options: deepFreeze({ token: "SECRET_OPT" }),
    }

    assert.doesNotThrow(() => redactRequest(request, makePatterns(), makeSession(), track))
    assert.match(request.options.token, PLACEHOLDER_RE)

    // The same shape behind a Proxy, in a payload field. The Proxy is dropped
    // rather than walked, so the request stays serializable and the frozen
    // `options` is still masked.
    const proxied = { sessionID: "s", model: "m", system: [], messages: [], metadata: proxy() }
    proxied.options = deepFreeze({ token: "SECRET_OPT" })
    assert.doesNotThrow(() => redactRequest(proxied, makePatterns(), makeSession(), makeTrack().track))
    assert.match(proxied.options.token, PLACEHOLDER_RE)
  },
)
