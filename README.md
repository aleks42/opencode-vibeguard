[![npm](https://img.shields.io/npm/v/opencode-vibeguard)](https://www.npmjs.com/package/opencode-vibeguard)
[![downloads](https://img.shields.io/npm/dm/opencode-vibeguard)](https://www.npmjs.com/package/opencode-vibeguard)
[![license](https://img.shields.io/github/license/inkdust2021/opencode-vibeguard)](LICENSE)
[![node](https://img.shields.io/node/v/opencode-vibeguard)](https://www.npmjs.com/package/opencode-vibeguard)

# opencode-vibeguard

Inspired by [VibeGuard](https://github.com/inkdust2021/VibeGuard).

![Screenshot](./screenshot.png)

An OpenCode plugin (V2 plugin API) that:

- Replaces configured sensitive strings with placeholders **before requests are sent to the LLM provider** (the provider never sees plaintext)
- Restores placeholders **before tool execution** (e.g. `bash` / `write` / `edit`) so local tools run with real values

Note: OpenCode tool calls are stored in the DB with the **real executed args/output**. Before each request, this plugin also redacts **historical tool inputs/outputs** to prevent plaintext from being sent upstream in later turns.

Requires OpenCode **2.x**. OpenCode V1 is not supported: V2 does not execute V1
plugin implementations, and the V1 hooks this plugin used no longer exist.

Known limitation vs. V1: V2 has **no** equivalent of V1's
`experimental.text.complete`, so placeholders are **not** restored in the
assistant's visible response text. Tool-argument restoration is unaffected. The
model can still use a placeholder verbatim in a tool call, and the real value is
substituted locally at execution time.

Placeholder format (aligned with VibeGuard):

- Prefix: `__VG_`
- Shape: `__VG_<CATEGORY>_<hash12>__` or `__VG_<CATEGORY>_<hash12>_<N>__`
- `hash12` is the first 12 hex chars of `HMAC-SHA256(session-random secret, original)`, stable within a session and irreversible to the provider

## Coverage and limitations

- In the assistant's visible response a placeholder stays visible: V2 has no inbound text hook to restore it (see the limitation above). It is only substituted back locally when the model uses it in a tool call.
- National phone numbers (no `+`) are redacted only when a nearby label (e.g. `phone`, `tel`, `mobile`) is present; an unlabelled national number is left intact. Grouped numbers (`8 900 123 45 67`), raw `7`/`8` + 10-digit numbers and pure 10-digit national numbers (`8924187722`) are all covered, and camelCase labels such as `mobilePhone` count. International `+` numbers need no label.
- Checksum-based types (`snils`, `inn`, `iban`, `cpf`, `cnpj`, `ogrn`, `ogrnip`, `pesel`, `aadhaar`, `card`, `imei`) redact only values that pass their checksum; made-up or invalid numbers are left untouched. SNILS is matched both formatted (no label) and as raw 11 digits (label required).
- IBAN is matched only in contiguous form (e.g. `GB82WEST12345698765432`); a space-separated IBAN is **not** redacted.
- `passport_ru` and `driver_license` share the same `2+2+6` digit shape and are distinguished solely by their context label.
- Context-gated types (`inn` 10-digit, `snils` raw, `ogrn`, `ogrnip`, `pesel`, `aadhaar`, `ssn`, `kpp`, `passport_ru`, `foreign_passport`, `driver_license`, `oms`, `bank_account`, and national `phone`) require a label within `patterns.context_window` characters (default `30`).
- `organization` masks a legal-form abbreviation followed by a **quoted** name (e.g. `ООО "Ромашка"`, `АО «Газпром»`, `НИИ «Прикладной физики»`, `ГК «Ростех»`, `LLC "Acme"`, `GmbH „Firma“`) as a whole, plus (`в/ч 12345`). For Latin forms it also masks an unquoted name followed by an unambiguous form (`Acme Inc.`, `Total S.A.`, `Siemens GmbH`); ambiguous short forms (`SA`, `AS`, `AB`, `SE`, `PC`, `Co`, `Oy`) and common words (`Company`) are matched only when quoted. Unquoted Russian names (`ООО Ромашка`, `ИП Иванов`) and bare forms without a name are left intact.
- `credentials` matches the token after an `Authorization: Basic`/`Bearer`/`Digest` header; a bare `Basic <token>` without the header is left intact.
- Placeholders are stable only within a single session; each session gets its own random HMAC secret, so the same value maps to a different placeholder in every session and cannot be restored after a restart.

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
  contents, answers). The plugin substitutes the real value locally at
  tool-execution time when that is actually required.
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

## Install / Use (npm)

Reference the package name in `opencode.json` (OpenCode will auto-install it on first use):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-vibeguard"]
}
```

You can also pin a version:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-vibeguard@0.2.0"]
}
```

Optional (manual) install via npm/pnpm/bun (useful for offline / reproducible setups):

```bash
npm i -D opencode-vibeguard
# or: pnpm add -D opencode-vibeguard
# or: bun add -d opencode-vibeguard
```

If you prefer to load from your local `node_modules`, use a `file://` plugin path
pointing at the **package directory** (not at `src/index.js`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["file://./node_modules/opencode-vibeguard"]
}
```

## Configuration

Config lookup order (first match wins):

1. Path specified by env var `OPENCODE_VIBEGUARD_CONFIG`
2. Project root: `./vibeguard.config.json`
3. Project `.opencode` dir: `./.opencode/vibeguard.config.json`
4. Global dir: `~/.config/opencode/vibeguard.config.json`

See `vibeguard.config.json.example` for an example.

### Custom regex

`patterns.regex` is a list of `{ "pattern": "...", "category": "..." }` entries applied before the builtins (Go-style leading `(?i)`/`(?m)` is supported). The example config ships an OpenAI key rule as two patterns: a precise one anchored on the `T3BlbkFJ` marker (base64 of `OpenAI`) covering legacy, `proj`, `svcacct`, `service` and `admin` keys, plus a broad fallback for marker-less `sk-` keys of 20+ characters. Both use lookarounds, so an `sk-` that is merely part of a word (`task-`, `risk-`, `disk-`) is not matched.

### Built-in patterns

All of the following built-ins are always active:

| Name | Matches | Validation | Context label required |
| --- | --- | --- | --- |
| `email` | email addresses | - | no |
| `credentials` | `Authorization: Basic/Bearer/Digest <token>` values | - | no (header is the gate) |
| `phone` | phone numbers (`+` international without label; national grouped, raw `7`/`8` + 10 digits, or pure 10 digits with label) | structural | national only |
| `china_id` | Chinese ID numbers | - | no |
| `uuid` | UUIDs | - | no |
| `ipv4` | IPv4 addresses | structural (octets 0-255) | no (suppressed next to version labels) |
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
| `ipv6` | IPv6 addresses | structural | no |

Checksum types use intentionally broad regexes; precision comes from the validator, so only values passing the checksum are redacted. Types marked "context label required" additionally need one of their labels (e.g. `INN`, `OGRN`, `passport`) to appear within `patterns.context_window` characters of the match (default `30`, override with `patterns.context_window`). When two rules match the same span, the context-gated rule wins.

`ipv4` is validated structurally: four octets, each in the `0-255` range and written without leading zeros. It also has boundaries, so it never matches inside a longer numeric or dotted run (e.g. `a.b.c.d24`), and a negative "version" gate suppresses values that are the right-hand side of a version attribute (`Version="a.b.c.d"`, `AssemblyVersion="a.b.c.d"`, `FileVersion = "a.b.c.d"`).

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
