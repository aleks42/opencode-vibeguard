[![license](https://img.shields.io/github/license/inkdust2021/opencode-vibeguard)](LICENSE)

# opencode-vibeguard

Inspired by [VibeGuard](https://github.com/inkdust2021/VibeGuard).

![Screenshot](./screenshot.png)

An OpenCode plugin (V2 plugin API) that:

- Replaces configured sensitive strings with placeholders **before requests are sent to the LLM provider** (the provider never sees plaintext)
- Restores placeholders **before tool execution** (e.g. `bash` / `write` / `edit`) so local tools run with real values

Note: OpenCode tool calls are stored in the DB with the **real executed args/output**. Before each request, this plugin also redacts **historical tool inputs/outputs** to prevent plaintext from being sent upstream in later turns.

Requires OpenCode **2.x**. OpenCode V1 is not supported: V2 does not execute V1
plugin implementations, and the V1 hooks this plugin used no longer exist.

Known limitation: OpenCode 2.x has **no** hook that rewrites the assistant's
visible response text before it is shown (V1's `experimental.text.complete` has
no V2 equivalent), so placeholders stay visible in the chat. The nearest seam is
`session.hook("http.response")`, which can rewrite the provider stream — but it
runs *before* the turn is persisted, so restored text would land in the session
transcript in cleartext. Tool-argument restoration is unaffected: the model can
use a placeholder verbatim in a tool call, and the real value is substituted
locally at execution time. Placeholders are matched **case-insensitively**, so a
placeholder the model retyped (most often lowercased, e.g. in a Windows path) is
still restored.

Placeholder format (aligned with VibeGuard):

- Prefix: `__VG_`
- Shape: `__VG_<CATEGORY>_<hash12>__` or `__VG_<CATEGORY>_<hash12>_<N>__`
- `hash12` is the first 12 hex chars of `HMAC-SHA256(session-random secret, original)`, stable within a session and irreversible to the provider
- Matching ignores case; restoration and the "do not re-redact" guard both accept any casing
- A rule that *overlaps* a placeholder (an email whose local part is a placeholder, a `Bearer` token glued to one) masks only the free parts, so the placeholder still restores. Two placeholders left side by side are recognised as two tokens, not one.

## Coverage and limitations

- In the assistant's visible response a placeholder stays visible: OpenCode 2.x has no inbound text hook to restore it (see the limitation above). It is only substituted back locally when the model uses it in a tool call.
- National phone numbers (no `+`) are redacted only when a nearby label (e.g. `phone`, `tel`, `mobile`) is present; an unlabelled national number is left intact. Grouped numbers (`8 900 123 45 67`), raw `7`/`8` + 10-digit numbers and pure 10-digit national numbers (`8924187722`) are all covered, and camelCase labels such as `mobilePhone` count. International `+` numbers need no label. Cyrillic labels get a left word boundary, so `тел` no longer matches inside `ознакомительные`/`представитель`, and dates (`12.12.2026`) and grouped decimal amounts (`12 345.67`) are rejected by the validator even next to a real `тел.` label.
- Checksum-based types (`snils`, `inn`, `iban`, `cpf`, `cnpj`, `ogrn`, `ogrnip`, `pesel`, `aadhaar`, `card`, `imei`) redact only values that pass their checksum; made-up or invalid numbers are left untouched. SNILS is matched both formatted (no label) and as raw 11 digits (label required).
- IBAN is matched only in contiguous form (e.g. `GB82WEST12345698765432`); a space-separated IBAN is **not** redacted.
- `passport_ru` and `driver_license` share the same `2+2+6` digit shape and are distinguished solely by their context label.
- Context-gated types (`inn` 10-digit, `snils` raw, `ogrn`, `ogrnip`, `pesel`, `aadhaar`, `ssn`, `kpp`, `passport_ru`, `foreign_passport`, `driver_license`, `oms`, `bank_account`, and national `phone`) require a label within `patterns.context_window` characters (default `30`).
- `organization` masks a legal-form abbreviation followed by a **quoted** name (e.g. `ООО "Ромашка"`, `АО «Газпром»`, `НИИ «Прикладной физики»`, `ГК «Ростех»`, `LLC "Acme"`, `GmbH „Firma“`) as a whole, plus (`в/ч 12345`). For Latin forms it also masks an unquoted name followed by an unambiguous form (`Acme Inc.`, `Total S.A.`, `Siemens GmbH`); ambiguous short forms (`SA`, `AS`, `AB`, `SE`, `PC`, `Co`, `Oy`) and common words (`Company`) are matched only when quoted. Unquoted Russian names (`ООО Ромашка`, `ИП Иванов`) and bare forms without a name are left intact.
- `credentials` matches the token after an `Authorization: Basic`/`Bearer`/`Digest` header; a bare `Basic <token>` without the header is left intact.
- Placeholders are stable only within a single session; each session gets its own random HMAC secret, so the same value maps to a different placeholder in every session and cannot be restored after a restart.
- Masking is fail-closed for anything the plugin does not recognise: an extra field on a known part, a `text` that is not a string, a `tool-result` whose `result` is a string or an unknown shape, a class instance, a `Proxy`, a custom `toJSON`, a callable, or a property with a getter is masked (via a copied value) rather than passed through. Protocol identity fields (`id`, `name`, `type`, `mime`, `providerID`, …) are kept as-is at the part root **while they are scalars**; a container parked under one of those keys is payload and is masked like any other object.
- Object **keys** are masked as well as values: a tool call can carry a customer id as `input["<id>"]`, and an unknown part can carry a secret field name. Keys go through the same rules and are restored before a local tool runs, so the tool sees the real key; `IDENTIFIER_KEYS` keep their name at the part/message root. When a masked key would land on an existing placeholder name, the duplicate is dropped (the masked name wins, which keeps the secret out) and the pre-existing entry keeps its value.
- A frozen container is never mutated: the masked value becomes a mutable copy, and that copy is written back one level at a time (`content` → message → `messages` → `request`). The original frozen objects keep their plaintext, but the request that is sent carries the masked copy. This is the shape Immer produces, so it is the normal path for OpenCode state. The copy never carries a `toJSON` hook: a frozen original that rejected its removal would otherwise put the hook — and the original secret it returns — back into the shallow copy. Renaming a key is also copy-on-write, and the copy is memoised per walk: the same sealed/frozen object referenced twice in one payload is masked at every position, not just the first. A **cyclic** payload is closed in the same walk: after the graph is walked, every reference that still points at a copied original is rewritten to the copy, so a direct (`a.self = a`) or indirect (`a.b.back = a`) cycle cannot reach the plaintext through the original.
- One case cannot be covered: if the `request` object itself is frozen together with `system` and `messages`, there is nowhere to write the masked copies, so those stay as-is. No exception is thrown; everything that can be written is still masked.
- The tool catalogue (`tools`: `Record<toolName, { description, input }>`, where `input` is the tool's JSON Schema) is masked as well, because the model reads every tool description and schema before it decides what to call. This is the one payload whose **key names are a contract**: a tool is dispatched by its name and its schema `properties` names are the argument names a tool call is validated against, so only string *values* are masked (`description`, `title`, `examples`, `enum`, `default`) while names are kept byte-exact. Structural schema **values** are exempt too, and the exemption is decided by the value shape, not the key name — so a tool that happens to be called `type` or `required` is still masked: `type`, `format`, `pattern`, `$ref`, `$schema`, `$id` when they are strings, `required` when it is a string array, `dependentRequired` when it is a name-to-names map. Masking a `required` entry while `properties` keeps the property name would produce a self-contradicting schema and the provider would reject every tool call. Inside a **data-valued** keyword (`default`, `const`, `examples`, `enum`, `example`) the contract ends and object keys are payload again, so a secret used as a key there is masked. A placeholder that lands in an `enum`/`default` value is restored in the tool arguments like any other; the one residual case is a client that applies a masked `default` on its own without the model echoing it, which would hand the tool a placeholder — masking is still the right side to fail on, because the alternative is sending the secret.

  One deliberate exception: a secret that *is* the value of a structural keyword (`pattern`, `format`, `$ref`, `$id`, `$schema`, `type`) is **not** masked, because masking it would break the tool — a masked `pattern` no longer constrains, a masked `$ref` stops resolving. This is the same precision-over-recall choice the address rules make: a broken tool is worse than a stripped regex, and a secret that only appears as a schema constraint is not the common case. `required`/`dependentRequired` entries are structure for the same reason (they must match the preserved `properties` names). Everything else inside the catalogue — every `description`, `title`, `examples`, `enum` and `default` value — is masked.
- A `media` part is masked **against the real `Media.Asset` schema**, and the split is the point. `filename` is a human-readable label, so it is masked like any other string. The asset itself is a class instance whose schema (verified against the opencode binary) is `source | mediaType | kind | info | expiresAt | providerMetadata | headers | middleware`, and its `toJSON()` projects exactly `{ source, info, providerMetadata }`. opencode converts the part into a provider `file` part and either downloads the URL locally (`materialize()`) or lets the provider fetch it, with no restore stage in between. So the leaves that are functional travel verbatim: `source` (`type`/`data`/`url`/`provider`/`id`/`mediaType`/`expiresAt`), `info` (`width`/`height`/`durationSeconds`/`sampleRate`/`channels`/`encoding`/`format`), `mediaType`, `kind`, `expiresAt`, `providerMetadata`, and the **local-only** `headers`/`middleware` of a `url` download (they are not in `toJSON`, so they never reach the provider, and a nulled `middleware` would break the download). Every other field — at the asset's top level **and inside `source`/`info`**, which are masked as closed sub-objects — is masked exactly as on any other part type. What reaches the provider is the **serialized** shape (the `toJSON()` projection, or the own fields when there is none), so a class instance that cannot be rewritten is judged by that projection: an extra field or key name it never emits is harmless and the attachment survives, while a secret it **does** emit — as a value or as a key name, at any level — makes the asset be dropped (`null`) rather than sent unmasked. A real, unmodified asset never hits that path. Consequence, stated rather than hidden: a client name that appears **only** inside an attachment URL, a download header, a provider file reference or a `providerMetadata` token still reaches the provider (or the download), because that value is what makes the attachment load. Masking it needs a contract review and an opt-in flag, not a blind rewrite. This is a deliberate trade against breaking every attachment.
- Request-level **provider settings** are masked too: `options`, `providerOptions` and `metadata` (values and keys, at any depth). `options` is `Record<string, unknown>` by contract, so it is not a closed numeric shape — a header value or a provider override can carry a key. The transcript is masked first and the payload walk runs last, because a payload field may reference the request itself (`options.parent = request`); the installed copy then sees the masked `system`/`messages` instead of the originals. The rest of the root is left alone: `sessionID`, `model`, `agent` and `kind` stay byte-exact because opencode routes on them — masking `sessionID` would break the plugin's own session map and masking `model` would point the request at a provider that does not exist. That exemption is safe because those fields are identity by contract — plain scalars and a plain `{ providerID, id }` object — so there is no accessor for a secret to hide behind; a non-plain value under one of those names is outside the contract. On a writable root the mask is installed and then **read back**: `defineProperty` is tried first (the only write that shadows an inherited accessor), then a plain assignment, then `delete`; each attempt ends in the same structural read-back, so a `Proxy` trap or a copying `get` that reports success without storing the value cannot pass. If the field still reads as plaintext after all three, the hook throws rather than send it — unless it is a clean value the walk merely could not rewrite in place (a class instance with only data fields, a sealed object). Forcing an install that a non-writable property would reject turns a valid request into an outage, so a structurally unchanged value is left alone; the throw is reserved for a value that actually hides something from the walk (an accessor anywhere on its prototype chain, a serialization hook, a callable). "Unchanged" is never concluded from an in-place walk that mutated the object a getter just returned. The installed copy itself also counts as proof, which matters for a payload that references the request root: that copy legitimately contains a non-plain `model`, and a structural check alone would reject it forever and delete the field. The read-back only trusts a **plain** value: a class instance can hide a secret in a prototype getter that `JSON.stringify` never calls but a direct read returns, so a non-plain read-back is routed to the install path instead of being accepted as already masked. A frozen root is the same documented limitation as above: it degrades silently instead of failing the call, because turning every sealed request into an outage is worse than the narrowed gap. The read-back is a single observation, so a deliberately stateful getter (returning `undefined` on the first read, plaintext later) is outside the threat model — like any object that lies to its own reader. A non-enumerable own data field is not a wire leak either: `JSON.stringify` never serializes it, so a secret there cannot reach the provider even though a direct read still returns it.
- A property read that throws (a getter on a hostile or accessor-backed payload) never escapes the hook: `request.system`, `request.messages`, `message.content` and array indices are read under `try/catch`, so one bad field cannot stop the masking of the rest. Writes are guarded the same way: masking a field of a frozen message or part does not throw, it produces a masked copy instead (a frozen plain object nested in a message field is routed to the copy path before it is walked).
- Symbol-keyed and non-enumerable **data** properties are not walked (the walk uses `Object.keys`). This is not a wire leak: `JSON.stringify` and `structuredClone` ignore both, so such a value never reaches the provider. It would matter only if a transport walked the object with `Reflect.ownKeys`. A non-enumerable `toJSON` is different — `JSON.stringify` *does* call it — and is caught by the `toJSON` checks, which route the container through the copy path.

## Guiding the model to work with placeholders

The plugin keeps plaintext away from the provider, but a model can still waste
turns trying to recover a value behind a `__VG_*__` placeholder (reading `.env`,
echoing variables, decoding tokens, or asking you to reveal the value). Add a
short instruction file so the model treats placeholders as opaque literals and
uses them verbatim.

1. Add this text to the global AGENTS.md or somewhere else:

```markdown
## Sensitive-value placeholders

Tokens shaped `__VG_<CATEGORY>_<hash12>__` (for example
`john.doe@corp.org`) are redaction placeholders created by the
opencode-vibeguard plugin. Treat them as opaque, valid literals:

- Never decode, restore, reverse, or otherwise try to learn the value behind a
  placeholder (no decoding tricks, reverse lookups, checksum probing, or brute
  force).
- Never read files, environment variables, or process memory hoping to find the
  real value, and do not ask the user to reveal it.
- Use placeholders verbatim wherever a value is needed (code, commands, file
  contents, answers) — **exactly as written, preserving upper/lower case**. The
  plugin substitutes the real value locally at tool-execution time when that is
  actually required.
- If a task seems to need the real value, proceed with the placeholder and
  explain what you would do with it.
```

2. Restart opencode so the new instructions load (config is read once at
   startup and is not hot-reloaded).

Optional hardening: deny commands that would dump secrets, e.g.
`"permission": { "bash": { "cat .env*": "deny", "printenv*": "deny", "*": "allow" } }`.
`permission.bash` matches command text, so this is a guardrail, not a
security boundary.

## Install / Use (local dev)

1. Put this plugin directory where OpenCode can discover it. Automatically
   discovered locations are `<config dir>/plugins/` (global) and
   `<project>/.opencode/plugins/` (project):

```text
~/.config/opencode/
└── plugins/
    └── opencode-vibeguard/
        ├── index.js
        ├── package.json
        └── src/
```

2. **Config:** no `plugins` entry is needed for a discovered directory. Adding one
   on top of discovery raises
   `Plugin with id "vibeguard" is already registered`.

   To point at a directory elsewhere, configure it explicitly — V2 only accepts a
   **directory**, not a file (a file target is discarded with
   `configured plugin path must be a directory`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["file:///C:/path/to/opencode-vibeguard"]
}
```

3. Put `vibeguard.config.json` in your project root (copy from `vibeguard.config.json.example`).

> Safety note: to avoid unexpected modifications, the plugin becomes a no-op if the config file is missing or `enabled=false`.

## Configuration

Config lookup order (first match wins):

1. Path specified by env var `OPENCODE_VIBEGUARD_CONFIG`
2. Project root: `./vibeguard.config.json`
3. Project `.opencode` dir: `./.opencode/vibeguard.config.json`
4. Global dir: `~/.config/opencode/vibeguard.config.json`

See `vibeguard.config.json.example` for an example.

The config is read **once, when the plugin is set up** (`loadConfig()` in
`src/index.js`), and is not hot-reloaded. Editing `vibeguard.config.json`
while opencode is running does not change the rules in memory: a keyword or
regex added after startup keeps passing through to the provider unmasked until
the plugin is reloaded (`opencode service restart`, or a plugin reload that
runs `setup()` again). The plugin log records each load as an `initialized`
line; if that timestamp is older than the last edit to the config file, the
running process is still using the previous rules.

`session.ttl` (default `1h`) is an **idle** timeout: a mapping is dropped once it
has gone unused for that long, so an actively reused value never expires
mid-session. `session.max_mappings` (default `100000`) caps the per-session
mapping table; when it is full, the least recently used entry is evicted.

### Persistence across restarts

By default, session secrets and placeholder mappings live only in memory, so a
restart of opencode makes placeholders from older transcript messages
unrestorable. Set `session.persist.enabled` to keep them across restarts
(useful when you close opencode overnight or after a long pause):

```json
{
  "session": {
    "persist": {
      "enabled": true,
      "retention_days": 14
    }
  }
}
```

`persist` may also be `true` as a shorthand for `{ "enabled": true }` with the
default retention. What is stored per session:

- the session HMAC secret, so the same real values produce the same placeholders
  after a restart;
- the `placeholder -> original` mappings, so placeholders still restore even if
  the original disappeared from the transcript (e.g. after compaction).

Files live in one known directory under the opencode data dir:

```
<opencode data dir>/vibeguard/sessions/<hash>.json
```

(`<opencode data dir>` is `XDG_DATA_HOME` if set, otherwise
`~/.local/share`, plus `opencode`; the plugin log is in `<opencode data dir>/log`.)
The files contain the real values in plaintext and are created with owner-only
permissions, so treat that directory like the opencode database itself. Delete
the directory to remove all persisted sessions.

`retention_days` (default `14`) deletes sessions unused for longer than that,
checked at startup and at most once a day while opencode runs; an active session
refreshes its timestamp on every hook. `0` keeps them forever. Files for sessions
older than the retention are removed automatically; temp files used for atomic
writes are cleaned up as well. Set `persist.enabled` to `false` (the default) to
keep everything in memory only.

### Custom regex

`patterns.regex` is a list of `{ "pattern": "...", "category": "..." }` entries (optional `"flags"` adds JS regex flags; Go-style leading `(?i)`/`(?m)` is also supported). The example config ships an OpenAI key rule as two patterns: a precise one anchored on the `T3BlbkFJ` marker (base64 of `OpenAI`) covering legacy, `proj`, `svcacct`, `service` and `admin` keys, plus a broad fallback for marker-less `sk-` keys of 20+ characters. Both use lookarounds, so an `sk-` that is merely part of a word (`task-`, `risk-`, `disk-`) is not matched.

### Built-in patterns

All of the following built-ins are always active:

| Name | Matches | Validation | Context label required |
| --- | --- | --- | --- |
| `email` | email addresses | - | no |
| `credentials` | `Authorization: Basic/Bearer/Digest <token>` values | - | no (header is the gate) |
| `phone` | phone numbers (`+` international without label; national grouped, raw `7`/`8` + 10 digits, or pure 10 digits with label) | structural | national only |
| `china_id` | Chinese ID numbers | - | no |
| `uuid` | UUIDs | - | no |
| `ipv4` | IPv4 addresses | structural (octets 0-255) + address evidence | no (needs an address label unless the value is structurally unambiguous) |
| `mac` | MAC addresses | - | no |
| `snils` | Russian SNILS (formatted `xxx-xxx-xxx xx`, or raw 11 digits with label) | checksum | raw 11-digit only |
| `inn` | Russian INN (10- and 12-digit) | checksum | 10-digit only |
| `iban` | IBAN (any country) | mod-97 | no |
| `cpf` | Brazilian CPF | checksum | no |
| `cnpj` | Brazilian CNPJ | checksum | no |
| `ogrn` | Russian OGRN | checksum | yes |
| `ogrnip` | Russian OGRNIP | checksum | yes |
| `pesel` | Polish PESEL | checksum | yes |
| `aadhaar` | Indian Aadhaar | Verhoeff | yes |
| `ssn` | US SSN | structural | yes |
| `kpp` | Russian KPP | structural | yes |
| `passport_ru` | Russian passport number | label only | yes |
| `foreign_passport` | Russian foreign passport number | label only | yes |
| `driver_license` | Russian driving licence number | label only | yes |
| `oms` | Russian compulsory medical insurance policy (16-digit ENP) | label only | yes |
| `bank_account` | Russian 20-digit settlement account | label only (BIK-dependent checksum) | yes |
| `organization` | Organization names (`ООО "Ромашка"`, `АО «Газпром»`, `LLC "Acme"`, `Acme Inc.`, `Total S.A.`) and (`в/ч 12345`) | - | no (the legal form is the gate) |
| `card` | Payment cards (Visa/MasterCard/Mir/Amex/JCB/Diners/Discover) | Luhn + IIN | no |
| `imei` | IMEI device identifiers | Luhn | no |
| `ipv6` | IPv6 addresses | structural + one hex digit (or a bracket/CIDR/URL) | no |

Checksum types use intentionally broad regexes; precision comes from the validator, so only values passing the checksum are redacted. Types marked "context label required" additionally need one of their labels (e.g. `INN`, `OGRN`, `passport`) to appear within `patterns.context_window` characters of the match (default `30`, override with `patterns.context_window`). When two rules match the same span, the context-gated rule wins.

`ipv4` is validated structurally: four octets, each in the `0-255` range and written without leading zeros. It also has boundaries, so it never matches inside a longer numeric or dotted run (e.g. `a.b.c.d24`). A four-part .NET assembly version (`13.0.3.3`, `8.0.11.0`) is a *structurally valid* address, so the octets alone cannot separate the two and precision comes from the surrounding text. The rule masks a quad only with positive evidence:

- **Unambiguous address structure** — a `host:port` suffix, a `/24`-style CIDR suffix, a URL authority (`http://1.2.3.4/…`), or a reserved range that is never a version: loopback `127/8`, link-local `169.254/16`, private `192.168/16` and `172.16-31/12`, multicast `224-239/4`, CGNAT `100.64-127/10`.
- **Address label** — `ip`, `address`, `host`, `server`, `client`, `gateway`, `subnet`, `src`/`dst`, `ping`, `netstat`, `listen`/`bind`, … near the value. A label only counts when it is in the same phrase: a sentence break (`.` or a newline) between the label and the value stops it, and a word that is merely a segment of a dotted identifier (`Acme.**Client**.Core`) is not a label.
- Everything else is **left intact**: `AssemblyVersion 10.0.19041.1`, `Version=…`, `FileVersion`, `ProductVersion`, `Newtonsoft.Json 13.0.3.3`, `Microsoft.NETCore.App 8.0.11.0`, `v1.2.3.4`, a bare `13.0.3.3` with no label at all, and any version range (`oldVersion="0.0.0.0-5.0.0.2"`).

`0.0.0.0` and `255.255.255.255` are *not* in the reserved list: .NET uses `0.0.0.0` as a version placeholder (`AssemblyVersion 0.0.0.0`, and it is the lower bound of nearly every `bindingRedirect` in an `app.config`), so it needs a label like any other ambiguous quad. `listening on 0.0.0.0` is masked; `AssemblyVersion 0.0.0.0` is not.

This is a deliberate tradeoff: a wrongly masked version breaks builds and tooling, whereas a missed bare address can be recovered by labelling it or adding it to `patterns.keywords`. A version label nearby (e.g. `version`) beats a farther address label, and an address label beats nothing.

`ipv6` has the same problem from the other side: the bare compression marker (`::`) is a structurally valid IPv6 address (the all-zero shorthand), so in code and prose it was masked wherever it appeared — an MSBuild comment (`<AcmeVarsLine Include=":: Acme Client and SDK"/>`) turned a generated `.targets` file into invalid XML, and scope operators (`std::string`), YAML separators and log timestamps were hit too. The rule therefore requires **at least one hex digit** in the value, which every real compressed address has (`::1`, `fe80::`, `2001:db8::5`). A value with no hex digit is still masked when the structure proves it: a bracketed literal (`[::]`), a CIDR suffix (`::/64`), or a URL authority (`http://::/`). An address *label* is deliberately not accepted as evidence here — `Client` follows the marker in that MSBuild line, so a label gate would re-introduce the bug. The all-zero address written as a bare `::` is left intact; it carries no information worth protecting.

### Exclusions

`patterns.exclude` is a list of literals that must never be redacted (e.g. `example.com`, `localhost`, `127.0.0.1`, `0.0.0.0`). Each entry is matched as a case-insensitive substring with word-ish boundaries, so the literal only matches when it is not flanked by `[A-Za-z0-9_.-]`. This means `example.com` skips `user@example.com` but not `user@myexample.com`, and `127.0.0.1` skips the address itself but not `127.0.0.11`.

## Tests

```bash
cd opencode-vibeguard
npm test
```

## Logging

The plugin writes its own log file next to `opencode.log`, named with the local
date and rotated daily:

```
<opencode data dir>/opencode/log/vibeguard-<YYYY-MM-DD>.log
```

The opencode data dir is the same one opencode itself uses: `XDG_DATA_HOME` if
set, otherwise `~/.local/share` (on Windows that is
`C:\Users\<you>\.local\share\opencode\log`). Plugin logs are always a separate
file; `opencode.log` is never touched.

Logging is configured only in `vibeguard.config.json` (`log` section):

```json
{
  "log": {
    "enabled": true,
    "level": "info",
    "file": null,
    "retention_days": 90
  }
}
```

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Turn the file log on/off. |
| `level` | `"info"` | `"info"` writes one summary line per hook call (and only when something changed). `"debug"` additionally writes one line per match/restore, including the real match as a `left -> right` pair. |
| `file` | `null` | Absolute path override. When set, daily rotation and retention are disabled. |
| `retention_days` | `90` | Delete the plugin's own `vibeguard-*.log` files older than this many days. `0` keeps them forever. Other files (including `opencode.log`) are never deleted. |

At `level: "info"` lines contain only metadata: category, placeholder, position,
and a best-effort source hint (`source=tool-result`, `source=tool:read`, `source=system`, etc).
`source` and `session` are always reported last. For `bash` only the tool name is
recorded (the command is not logged); free-form tool payloads are never logged.

**At `level: "debug"` the real value is logged** as a bare `left -> right` pair
on match/restore lines: on a redaction match the real value is on the left and
its placeholder on the right, while a restore logs the reverse
(`placeholder -> real value`). A debug log file therefore contains secrets/PII in
plaintext and should be handled accordingly.

Example lines:

```
2026-09-26T12:34:56.789Z INFO redacted redacted=5 categories=EMAIL:3,OPENAI_KEY:2 session=ses_x
2026-09-26T12:34:56.789Z DEBUG match category=EMAIL john.doe@corp.org -> __VG_EMAIL_c5c54cb4e629__ at=messages[2].content[1].result.value tool=read offset=1234 len=16 source=tool-result session=ses_x
```

When no config file is found or `enabled=false`, the plugin is a no-op and writes
no logs at all. Note: `at` is the position in the outgoing request and `tool` the
tool name — for `bash` only the name is recorded, and free-form payloads are never
logged.
