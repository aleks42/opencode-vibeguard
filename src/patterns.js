import { escapeRegex, sanitizeCategory } from "./util.js"

/**
 * Lightweight compatibility for Go-style `(?i)` / `(?m)` leading flags
 * (only handles consecutive occurrences at the start).
 * @param {string} pattern
 * @param {string} flags
 */
function peelInlineFlags(pattern, flags) {
  let p = String(pattern ?? "")
  let f = String(flags ?? "")

  for (;;) {
    if (p.startsWith("(?i)")) {
      p = p.slice(4)
      if (!f.includes("i")) f += "i"
      continue
    }
    if (p.startsWith("(?m)")) {
      p = p.slice(4)
      if (!f.includes("m")) f += "m"
      continue
    }
    break
  }

  return { pattern: p, flags: f }
}

function onlyDigits(input) {
  return String(input ?? "").replace(/\D/g, "")
}

/**
 * SNILS (Russian individual insurance account) validation: 11 digits, format `xxx-xxx-xxx xx`.
 * Handles checksum < 100, 100/101, and > 101 (mod 101, result 100 becomes 0).
 */
export function snils(input) {
  const d = onlyDigits(input)
  if (d.length !== 11) return false

  const check = Number(d.slice(9, 11))
  let sum = 0
  for (let i = 0; i < 9; i++) sum += Number(d[i]) * (9 - i)

  let expected
  if (sum < 100) expected = sum
  else if (sum === 100 || sum === 101) expected = 0
  else {
    expected = sum % 101
    if (expected === 100) expected = 0
  }

  return expected === check
}

function weightedSum(digits, weights) {
  let sum = 0
  for (let i = 0; i < weights.length; i++) sum += Number(digits[i]) * weights[i]
  return sum
}

/** 10-digit INN (Russian corporate tax ID). Enabled in iteration 2 with context. */
export function inn10(input) {
  const d = onlyDigits(input)
  if (d.length !== 10) return false
  const n = weightedSum(d, [2, 4, 10, 3, 5, 9, 4, 6, 8]) % 11 % 10
  return n === Number(d[9])
}

/** 12-digit INN (Russian personal tax ID) with two check digits. */
export function inn12(input) {
  const d = onlyDigits(input)
  if (d.length !== 12) return false
  const n11 = weightedSum(d, [7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) % 11 % 10
  if (n11 !== Number(d[10])) return false
  const n12 = weightedSum(d, [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) % 11 % 10
  return n12 === Number(d[11])
}

/**
 * IBAN validation: strip spaces, move the first 4 chars to the end, map letters
 * to digits (A=10..Z=35), then mod 97 == 1. Uses char-by-char modulo to avoid
 * big-integer dependencies.
 */
export function mod97(input) {
  const s = String(input ?? "").replace(/\s+/g, "").toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false

  const rearranged = s.slice(4) + s.slice(0, 4)
  let rem = 0
  for (const ch of rearranged) {
    const code = ch >= "0" && ch <= "9" ? ch : String(ch.charCodeAt(0) - 55)
    for (const digit of code) rem = (rem * 10 + Number(digit)) % 97
  }
  return rem === 1
}

/** Brazilian CPF validation: two check digits, rejecting all-identical digits. */
export function cpf(input) {
  const d = onlyDigits(input)
  if (d.length !== 11) return false
  if (/^(\d)\1{10}$/.test(d)) return false

  const digit = (len) => {
    const r = (weightedSum(d, Array.from({ length: len }, (_, i) => len + 1 - i)) * 10) % 11
    return r === 10 ? 0 : r
  }

  return digit(9) === Number(d[9]) && digit(10) === Number(d[10])
}

/** Brazilian CNPJ validation: two check digits, rejecting all-identical digits. */
export function cnpj(input) {
  const d = onlyDigits(input)
  if (d.length !== 14) return false
  if (/^(\d)\1{13}$/.test(d)) return false

  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
  const w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
  const digit = (weights) => {
    const r = weightedSum(d, weights) % 11
    return r < 2 ? 0 : 11 - r
  }

  return digit(w1) === Number(d[12]) && digit(w2) === Number(d[13])
}

/** Russian OGRN validation: first 12 digits mod 11, last digit is the remainder mod 10. */
export function ogrn13(input) {
  const d = onlyDigits(input)
  if (d.length !== 13) return false
  const n = Number(d.slice(0, 12)) % 11 % 10
  return n === Number(d[12])
}

/** Russian OGRNIP validation: first 14 digits mod 13, last digit is the remainder mod 10. */
export function ogrnip15(input) {
  const d = onlyDigits(input)
  if (d.length !== 15) return false
  const n = Number(d.slice(0, 14)) % 13 % 10
  return n === Number(d[14])
}

/** Polish PESEL validation: weighted checksum over the first 10 digits. */
export function pesel(input) {
  const d = onlyDigits(input)
  if (d.length !== 11) return false
  const sum = weightedSum(d, [1, 3, 7, 9, 1, 3, 7, 9, 1, 3])
  return (10 - (sum % 10)) % 10 === Number(d[10])
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
]
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
]

/** Indian Aadhaar validation via the Verhoeff checksum (12 digits). */
export function verhoeff(input) {
  const d = onlyDigits(input)
  if (d.length !== 12) return false
  let c = 0
  const digits = d.split("").reverse().map(Number)
  for (let i = 0; i < digits.length; i++) c = VERHOEFF_D[c][VERHOEFF_P[i % 8][digits[i]]]
  return c === 0
}

/** US SSN structural validation: reject invalid area/group/serial ranges (no checksum exists). */
export function usSsn(input) {
  const m = String(input ?? "").trim().match(/^(\d{3})-(\d{2})-(\d{4})$/)
  if (!m) return false
  const area = Number(m[1])
  if (area === 0 || area === 666 || area >= 900) return false
  if (m[2] === "00" || m[3] === "0000") return false
  return true
}

/** Russian KPP structural shape: 4 digits, 2 alphanumerics, 3 digits. */
export function kpp(input) {
  return /^\d{4}[A-Z0-9]{2}\d{3}$/.test(String(input ?? "").trim().toUpperCase())
}

/**
 * International phone (leading `+`): only phone-ish characters, 8-15 digits
 * (E.164 range), and the first digit after `+` must not be 0.
 */
export function intlPhone(input) {
  const s = String(input ?? "")
  if (!/^\+[\d\s().-]+$/.test(s)) return false
  const d = onlyDigits(s)
  if (d.length < 8 || d.length > 15) return false
  return d[0] !== "0"
}

/**
 * A calendar date is not a phone number, whatever a nearby label says: in a
 * price list the `тел.` column header sits within the context window of the
 * date column, and a grouped rule accepts `12.12.2026` as an 8-digit number.
 *
 * Covers `dd.mm.yyyy`, `dd/mm/yy`, `dd-mm-yyyy` and ISO `yyyy-mm-dd`. The parts
 * must be plausible, not merely numeric: `12.34.56` is no calendar date and is
 * left to the phone rule. Month lengths and leap years are not checked — a
 * value that passes this gate is not a phone either way.
 */
export function isDateShape(input) {
  const s = String(input ?? "").trim()
  const dmy = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/.exec(s)
  if (dmy) {
    const day = Number(dmy[1])
    const month = Number(dmy[2])
    return day >= 1 && day <= 31 && month >= 1 && month <= 12
  }
  const iso = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(s)
  if (iso) {
    const month = Number(iso[2])
    const day = Number(iso[3])
    return month >= 1 && month <= 12 && day >= 1 && day <= 31
  }
  return false
}

/**
 * A decimal amount is money, not a phone. A real number never carries a decimal
 * fraction: its separators split digit groups (`8 900 123 45 67`,
 * `8.900.123.45.67`), while a dot or a comma followed by one or two digits is a
 * decimal point/comma (`37.01`, `12 345.67`, `1 234 567,89`). A price grouped
 * with dots (`1.234.567`) is not listed: that shape is a dotted phone with a
 * 3-digit tail as well, and guessing wrong there costs a missed number.
 */
export function isMoneyShape(input) {
  const s = String(input ?? "").trim()
  // A single amount: `37.01`, `1 234.56`.
  if (/^\d+[.,]\d{1,2}$/.test(s) || /^\d{1,3}(?:\s\d{3})+[.,]\d{1,2}$/.test(s)) return true
  // A price table row: several decimal amounts separated by whitespace, as in
  // `37.01 206.50 3.70` or `13.31 66.56 1.33 16.64`. Without this the grouped
  // phone rule reads the run as one 9-15 digit number and masks the first price
  // of a row whenever a phone-ish label sits nearby.
  return /^\d+[.,]\d{1,2}(?:\s+\d+[.,]\d{1,2})+$/.test(s)
}

/**
 * National phone (no `+`): only phone-ish characters, 7-15 digits. This is a
 * loose shape check; precision comes from the requirement of a nearby label.
 * Dates and grouped decimal amounts are rejected here rather than at the label
 * gate: the label can be legitimate (`тел.` next to a date column) and only the
 * value shape can tell that the number is not a phone.
 */
export function nationalPhone(input) {
  const s = String(input ?? "")
  if (!/^[\d\s().-]+$/.test(s)) return false
  if (isDateShape(s) || isMoneyShape(s)) return false
  const d = onlyDigits(s)
  return d.length >= 7 && d.length <= 15
}

/** Luhn (mod 10) checksum over the digits of the input. */
export function luhn(input) {
  const d = onlyDigits(input)
  if (!d) return false
  let sum = 0
  let double = false
  for (let i = d.length - 1; i >= 0; i--) {
    let n = Number(d[i])
    if (double) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    double = !double
  }
  return sum % 10 === 0
}

/**
 * Issuer identification number (IIN) prefix check for payment cards. Keeps the
 * common international schemes plus Russian Mir. This is prefix-only; allowed
 * lengths are enforced by `card` (so e.g. a 15-digit IMEI starting with `49`
 * is not mistaken for a Visa).
 */
export function cardIin(input) {
  const d = onlyDigits(input)
  if (d.length < 13) return false
  const p1 = Number(d[0])
  const p2 = Number(d.slice(0, 2))
  const p3 = Number(d.slice(0, 3))
  const p4 = Number(d.slice(0, 4))
  if (p1 === 4) return true // Visa
  if (p4 >= 2200 && p4 <= 2204) return true // Mir
  if (p2 >= 51 && p2 <= 55) return true // MasterCard
  if (p4 >= 2221 && p4 <= 2720) return true // MasterCard
  if (p2 === 34 || p2 === 37) return true // American Express
  if (p4 >= 3528 && p4 <= 3589) return true // JCB
  if (p3 >= 300 && p3 <= 305) return true // Diners Club
  if (p2 === 36 || p2 === 38 || p2 === 39) return true // Diners Club
  if (d.startsWith("6011") || p2 === 65 || (p3 >= 644 && p3 <= 649)) return true // Discover
  return false
}

/** Allowed PAN lengths per scheme, so 15-digit IMEIs do not pass as cards. */
function cardLengthOk(d) {
  const p1 = Number(d[0])
  const p2 = Number(d.slice(0, 2))
  const p4 = Number(d.slice(0, 4))
  const len = d.length
  if (p1 === 4) return len === 13 || len === 16 || len === 19 // Visa
  if (p4 >= 2200 && p4 <= 2204) return len >= 16 && len <= 19 // Mir
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return len === 16 // MasterCard
  if (p2 === 34 || p2 === 37) return len === 15 // American Express
  if (p4 >= 3528 && p4 <= 3589) return len >= 16 && len <= 19 // JCB
  if ((p2 >= 36 && p2 <= 39) || (Number(d.slice(0, 3)) >= 300 && Number(d.slice(0, 3)) <= 305)) {
    return len >= 14 && len <= 19 // Diners Club
  }
  return len >= 16 && len <= 19 // Discover
}

/** Payment card: Luhn checksum, known IIN prefix and a scheme-valid length. */
export function card(input) {
  const d = onlyDigits(input)
  if (d.length < 13 || d.length > 19) return false
  if (!luhn(d)) return false
  if (!cardIin(d)) return false
  return cardLengthOk(d)
}

/** IMEI: 15 digits with a Luhn checksum. */
export function imei(input) {
  const d = onlyDigits(input)
  return d.length === 15 && luhn(d)
}

/**
 * IPv4 structural validation: exactly four decimal octets, each 0-255 and
 * written without leading zeros (so four-part version numbers with an
 * out-of-range or overlong component are rejected).
 */
export function ipv4(input) {
  const parts = String(input ?? "").trim().split(".")
  if (parts.length !== 4) return false
  return parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)
}

/**
 * IPv6 structural validation: at most one `::`, each explicit group is 1-4 hex
 * digits, at least two colons, optional `%zone` suffix. Embedded IPv4
 * (`::ffff:192.0.2.1`) is intentionally not supported.
 */
export function ipv6(input) {
  let s = String(input ?? "").trim()
  const pct = s.indexOf("%")
  if (pct !== -1) s = s.slice(0, pct)
  if (!s) return false
  if ((s.match(/:/g) ?? []).length < 2) return false
  if (s.indexOf("::") !== s.lastIndexOf("::")) return false

  const hasDouble = s.includes("::")
  let head = s
  let tail = ""
  if (hasDouble) [head, tail] = s.split("::")

  const headParts = head === "" ? [] : head.split(":")
  const tailParts = tail === "" ? [] : tail.split(":")
  const parts = [...headParts, ...tailParts]
  if (parts.some((p) => !/^[0-9A-Fa-f]{1,4}$/.test(p))) return false
  return hasDouble ? parts.length <= 7 : parts.length === 8
}

/**
 * Label gate builders for context-aware rules. Latin labels get word boundaries
 * so `INN` does not match inside e.g. `beginning`; native (Cyrillic) labels are
 * plain substrings matched case-insensitively by the engine.
 * NOTE: Cyrillic is allowed here only as label string literals.
 */
function labelContext(latin, native) {
  const parts = []
  for (const word of latin ?? []) {
    parts.push(new RegExp(`(?<![A-Za-z])${word}(?![A-Za-z])`, "i"))
  }
  for (const word of native ?? []) parts.push(word)
  return parts
}

/** Normalize a rule `context` into an array of strings/RegExps, or undefined. */
function normalizeContext(context) {
  if (!context) return undefined
  const items = Array.isArray(context) ? context : [context]
  const out = items.filter((x) => x instanceof RegExp || (typeof x === "string" && x.trim()))
  return out.length > 0 ? out : undefined
}

const INN_CONTEXT = labelContext(["INN"], ["ИНН"])
const SNILS_CONTEXT = labelContext(["SNILS"], ["СНИЛС"])
const OGRN_CONTEXT = labelContext(["OGRN"], ["ОГРН"])
const OGRNIP_CONTEXT = labelContext(["OGRNIP"], ["ОГРНИП"])
const PESEL_CONTEXT = labelContext(["PESEL"], [])
const AADHAAR_CONTEXT = labelContext(["Aadhaar", "UIDAI"], [])
const SSN_CONTEXT = labelContext(["SSN", "social security"], [])
const KPP_CONTEXT = labelContext(["KPP"], ["КПП"])
const PASSPORT_CONTEXT = labelContext(["passport"], ["паспорт", "серия"])
// `phone` is also listed as a plain substring so camelCase labels such as
// `mobilePhone` / `workPhone` match (the word-boundary Latin regex would not).
//
// Cyrillic labels get a left word boundary only. Russian inflects the word
// (`телефону`, `мобильного`), so a right boundary would reject the normal form,
// but without the left one `тел` matches inside `ознакомительные`,
// `представитель` and `свидетель` — and a price list saying "Цены
// ознакомительные" then turns every number in that sentence into a phone.
const PHONE_CONTEXT = [
  ...labelContext(["phone", "tel", "mobile", "cell", "call"], []),
  /(?<![А-ЯЁа-яё])(?:тел|моб|сотов)/i,
  /phone/i,
]
const BANK_ACCOUNT_CONTEXT = labelContext(["account"], ["р/с", "расчетный", "расчётный", "лицевой", "номер счета", "номер счёта"])
const OMS_CONTEXT = labelContext(["OMS", "medical insurance", "insurance policy"], ["полис", "омс", "медицинск"])
const FOREIGN_PASSPORT_CONTEXT = labelContext(["foreign passport"], ["загранпаспорт", "заграничный", "паспорт гражданина"])
const DRIVER_LICENSE_CONTEXT = labelContext(["driver", "driving license", "driving licence"], ["водительск", "вод. удост", "удостоверение водителя"])
/**
 * Evidence that a dotted quad is an address rather than a four-part version.
 *
 * A .NET four-part version (`13.0.3.3`, `8.0.11.0`) is a structurally valid IPv4
 * address, so the octet check alone cannot separate the two: `Newtonsoft.Json
 * 13.0.3.3` and `host 10.1.2.3` have the same shape. Precision therefore comes
 * from the surrounding text, and the default is deliberately "leave it intact":
 * a wrongly masked version breaks builds and tooling, while a missed bare
 * address is recoverable by labelling it (`ip`, `server`, `host`, ...) or
 * adding it to `patterns.keywords`.
 *
 * Precedence:
 * 1. Unambiguous address structure wins: `host:port`, a CIDR suffix, a URL
 *    authority, or a reserved range that is never a version.
 * 2. An unambiguous version prefix (`v1.2.3.4`) wins over any label.
 * 3. Otherwise the nearest label decides; no label at all is not enough.
 */
const IPV4_VERSION_LABELS = [
  // No leading boundary on purpose: `version` must also match inside
  // `AssemblyVersion` / `FileVersion` / `ProductVersion`, which `labelContext`
  // boundaries would reject because they are glued to a preceding word.
  /version/i,
  ...labelContext(
    ["build", "release", "revision", "assembly", "package", "nuget", "semver", "copyright", "targetframework"],
    ["версия", "сборк", "пакет"],
  ),
]

const IPV4_ADDRESS_LABELS = labelContext(
  [
    "ip", "ipv4", "ipv6", "address", "addr", "host", "hostname", "server", "client",
    "remote", "local", "gateway", "dns", "subnet", "netmask", "mask", "endpoint",
    "peer", "src", "dst", "connect", "connected", "connecting", "connection",
    "ping", "traceroute", "nslookup", "curl", "wget", "netstat", "ssh", "telnet",
    "firewall", "proxy", "reply",
    // Wildcard-bind wording: `0.0.0.0` is otherwise indistinguishable from the
    // .NET version placeholder, so these decide it (see `isReservedIpv4`).
    "listen", "listening", "bind", "binds", "broadcast", "wildcard",
  ],
  ["адрес", "айпи", "шлюз", "подсеть", "маска", "сервер", "клиент", "хост", "подключени", "соединени", "пинг"],
)

/**
 * True when the token at `index` is a segment of a dotted identifier
 * (`Acme.Client.Core`), not a standalone word.
 *
 * Labels are plain words, so a namespace segment must not count. In one
 * auto-generated API manual the heading of every page contains
 * `Acme.Client.Core.FormDesigner.Controls`, and the word `Client` there sits
 * within 40 chars of the numbered section title, so it would turn every version
 * number in the document into an "address".
 *
 * A sentence period does not count: `host.` is followed by a space, while a
 * namespace dot is followed by an identifier character.
 * @param {string} text
 * @param {number} index start of the candidate label
 * @param {number} length length of the candidate label
 */
function insideDottedName(text, index, length) {
  const isName = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch)
  const left = text[index - 1] === "." && isName(text[index - 2])
  const right = text[index + length] === "." && isName(text[index + length + 1])
  return left || right
}

/**
 * A sentence break between a label and a value means the label does not belong
 * to that value: in prose (`... уникального сервера.\n\n8.18.4.1`) the nearest
 * word of the previous sentence would otherwise "label" every number in a
 * document. Labels apply within one phrase, so `host 1.2.3.4` and `IP: 1.2.3.4`
 * still count, while a period or a newline in between stops the match.
 */
const SENTENCE_BREAK = /(?:[.!?](?=\s))|\n/

/**
 * Distance in characters from the match to the nearest label on one side of it,
 * or Infinity when there is none. A smaller distance means stronger evidence.
 * Labels inside a dotted identifier are ignored (see `insideDottedName`), and so
 * are labels cut off from the value by a sentence break.
 * @param {string} text window strictly before or strictly after the match
 * @param {Array<string|RegExp>} labels
 * @param {"before"|"after"} side which end of the window touches the match
 */
function nearestLabelDistance(text, labels, side) {
  if (!text) return Infinity
  const lower = text.toLowerCase()
  let best = Infinity
  const consider = (index, length) => {
    if (insideDottedName(text, index, length)) return
    const gap = side === "before" ? text.slice(index + length) : text.slice(0, index)
    if (SENTENCE_BREAK.test(gap)) return
    const distance = side === "before" ? text.length - (index + length) : index
    if (distance < best) best = distance
  }
  for (const item of labels) {
    if (item instanceof RegExp) {
      const flags = item.flags.includes("g") ? item.flags : `${item.flags}g`
      for (const m of text.matchAll(new RegExp(item.source, flags))) consider(m.index, m[0].length)
      continue
    }
    const needle = String(item).toLowerCase()
    if (!needle) continue
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) consider(at, needle.length)
  }
  return best
}

/**
 * Evidence that a colon-run is an IPv6 address rather than a program construct.
 *
 * The bare compression marker (`::`) passes the structural validator on its own,
 * because the all-zero address may be written exactly that way. In code it is
 * almost never an address: it opens an MSBuild comment (`Include=":: do not
 * edit"`, which leaves the whole `.targets` file invalid once masked), separates
 * a C++/C# scope (`std::string`), or splits a YAML/JSON/`mysql://` token. A label
 * check is not enough here — in `<AcmeVarsLine Include=":: Acme Client and
 * SDK"/>` the word `Client` after the marker would pass as an address label.
 *
 * Hence the rule is positive and narrow: a real address always carries at least
 * one hex digit (`2001:db8::5`, `::1`, `fe80::`), so a value with
 * none is accepted only when something structural proves it (brackets, a CIDR
 * suffix, a URL authority). The one casualty is the all-zero address written as
 * `::`, which carries no information to protect anyway. A port suffix is not
 * listed because it can never be the deciding factor: `::1:8080` is matched
 * whole, hex digits included, so the digit test already accepts it.
 *
 * @param {{ text: string, start: number, end: number, original: string }} match
 */
function confirmIpv6({ text, start, end, original }) {
  const before = text.slice(Math.max(0, start - 64), start)
  const after = text.slice(end, Math.min(text.length, end + 64))

  // Unambiguous address structure.
  if (before.endsWith("[") && after.startsWith("]")) return true
  const cidr = /^\/(\d{1,3})(?!\d)/.exec(after)
  if (cidr && Number(cidr[1]) <= 128) return true
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s/]*$/i.test(before)) return true

  // Any hex digit makes it a real address; without one it is a separator.
  return /[0-9A-Fa-f]/.test(String(original))
}

/**
 * Ranges that are addresses by construction and never four-part versions.
 * `10.0.0.0/8` is intentionally absent: with .NET 10 released, `10.x.y.z` is a
 * plausible assembly version, so it needs a label just like a bare public
 * address.
 *
 * The all-zero and all-ones values are absent for a different reason: .NET uses
 * `0.0.0.0` as a version placeholder (`AssemblyVersion 0.0.0.0`,
 * `<bindingRedirect oldVersion="0.0.0.0-5.0.0.2">`), so it is only an address
 * when a label says so. It also carries no information worth protecting, which
 * is the same call made for the IPv6 all-zero shorthand.
 * @param {string} value
 */
function isReservedIpv4(value) {
  const [a, b] = String(value).split(".").map((part) => Number(part))
  if (a === 127) return true // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true // link-local 169.254.0.0/16
  if (a === 192 && b === 168) return true // private 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // private 172.16.0.0/12
  if (a >= 224 && a <= 239) return true // multicast 224.0.0.0/4
  if (a === 100 && b >= 64 && b <= 127) return true // carrier-grade NAT 100.64.0.0/10
  return false
}

/**
 * Positive gate for the `ipv4` rule: true only when the value is confidently an
 * address (see `IPV4_VERSION_LABELS` above for the reasoning).
 * @param {{ text: string, start: number, end: number, original: string }} match
 */
function confirmIpv4({ text, start, end, original }) {
  const before = text.slice(Math.max(0, start - 64), start)
  const after = text.slice(end, Math.min(text.length, end + 64))

  // 0. A version range (`oldVersion="0.0.0.0-5.0.0.2"`) is not an address on
  // either side. Checked first because `0.0.0.0` is the lower bound of nearly
  // every `bindingRedirect`, and its own label gate would otherwise decide it.
  const quad = String.raw`\d{1,3}(?:\.\d{1,3}){3}`
  if (new RegExp(String.raw`^-${quad}(?![\d.])`).test(after)) return false
  if (new RegExp(String.raw`(?<![\d.])${quad}-$`).test(before)) return false

  // 1. Unambiguous address structure.
  const port = /^:(\d{1,5})(?!\d)/.exec(after)
  if (port) {
    const value = Number(port[1])
    if (value >= 1 && value <= 65535) return true
  }
  const cidr = /^\/(\d{1,2})(?![\d.])/.exec(after)
  if (cidr && Number(cidr[1]) <= 32) return true
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s/]*$/i.test(before)) return true
  if (isReservedIpv4(original)) return true

  // 2. Unambiguous version structure.
  if (/(?<![A-Za-z0-9_])[vV]$/.test(before)) return false
  // A dotted identifier introduced by a colon is a value being named, not an
  // address: `[Client] Acme.WebPortal.Shared : 1.2.3.0`, `Package : 1.2.3.4`.
  if (/[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)+[\s,]*:[\s,]*$/.test(before)) return false

  // 3. Nearest label decides; a tie goes to "version" (the safer answer).
  // A label before the value is the normal shape (`host 10.0.0.1`); one after it
  // is weaker (`10.0.0.1 (host)`), and in prose a heading word can sit far to the
  // right without referring to the value at all, so only a close one counts.
  const versionDistance = Math.min(
    nearestLabelDistance(before, IPV4_VERSION_LABELS, "before"),
    nearestLabelDistance(after, IPV4_VERSION_LABELS, "after"),
  )
  const afterAddress = nearestLabelDistance(after, IPV4_ADDRESS_LABELS, "after")
  const addressDistance = Math.min(
    nearestLabelDistance(before, IPV4_ADDRESS_LABELS, "before"),
    afterAddress <= 16 ? afterAddress : Infinity,
  )
  if (addressDistance === Infinity) return false
  return addressDistance < versionDistance && addressDistance <= 40
}

/**
 * Built-in rules: ported from VibeGuard's builtin rules (with JS compatibility
 * adjustments). The goal is "low config cost + broad coverage", not 100% precision.
 * `validate` is used for checksum types; the regex is intentionally loose and
 * precision comes from the validator.
 * `context` is an optional label gate (array of strings/RegExps); a match is kept
 * only when one of them appears within `context_window` chars around it.
 * A value may be a single rule object or an array of rules (multiple lengths/formats per type).
 */
const BUILTIN = new Map([
  [
    "email",
    {
      pattern: String.raw`[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}`,
      flags: "i",
      category: "EMAIL",
    },
  ],
  [
    "china_id",
    {
      pattern: String.raw`(?<!\d)\d{17}[\dXx](?!\d)`,
      flags: "",
      category: "CHINA_ID",
    },
  ],
  [
    "uuid",
    {
      pattern: String.raw`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}`,
      flags: "",
      category: "UUID",
    },
  ],
  [
    "ipv4",
    {
      // Boundaries keep dotted version numbers (`a.b.c.d24`) and partial matches
      // inside longer numeric/dotted runs from being redacted; the validator
      // enforces the 0-255 octet range and rejects leading zeros.
      pattern: String.raw`(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])`,
      flags: "",
      category: "IPV4",
      validate: ipv4,
      // A four-part .NET version is a valid dotted quad, so the decision moves
      // to the surrounding text: mask only with positive evidence of an address.
      confirm: confirmIpv4,
    },
  ],
  [
    "mac",
    {
      pattern: String.raw`(?:[0-9a-f]{2}:){5}[0-9a-f]{2}`,
      flags: "i",
      category: "MAC",
    },
  ],
  [
    "snils",
    [
      {
        // Formatted `xxx-xxx-xxx xx` is distinctive enough to need no label.
        pattern: String.raw`\d{3}-\d{3}-\d{3} \d{2}`,
        flags: "",
        category: "SNILS",
        validate: snils,
      },
      {
        // Unformatted 11 digits also occur (`"snils":"12345678964"`), but the
        // shape is too generic (phone/PESEL-like), so a nearby label is required;
        // precision still comes from the checksum.
        pattern: String.raw`(?<!\d)\d{11}(?!\d)`,
        flags: "",
        category: "SNILS",
        validate: snils,
        context: SNILS_CONTEXT,
      },
    ],
  ],
  [
    "inn",
    [
      // 12-digit INN is precise on its own (two check digits), no context needed.
      {
        pattern: String.raw`(?<!\d)\d{12}(?!\d)`,
        flags: "",
        category: "INN",
        validate: inn12,
      },
      // 10-digit INN has a single check digit, so it requires a nearby label.
      {
        pattern: String.raw`(?<!\d)\d{10}(?!\d)`,
        flags: "",
        category: "INN",
        validate: inn10,
        context: INN_CONTEXT,
      },
    ],
  ],
  [
    "iban",
    {
      pattern: String.raw`(?<![A-Z0-9])[A-Z]{2}\d{2}[A-Z0-9]{11,30}(?![A-Z0-9])`,
      flags: "",
      category: "IBAN",
      validate: mod97,
    },
  ],
  [
    "cpf",
    {
      pattern: String.raw`\d{3}\.\d{3}\.\d{3}-\d{2}`,
      flags: "",
      category: "CPF",
      validate: cpf,
    },
  ],
  [
    "cnpj",
    {
      pattern: String.raw`\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}`,
      flags: "",
      category: "CNPJ",
      validate: cnpj,
    },
  ],
  [
    "ogrn",
    {
      pattern: String.raw`(?<!\d)\d{13}(?!\d)`,
      flags: "",
      category: "OGRN",
      validate: ogrn13,
      context: OGRN_CONTEXT,
    },
  ],
  [
    "ogrnip",
    {
      pattern: String.raw`(?<!\d)\d{15}(?!\d)`,
      flags: "",
      category: "OGRNIP",
      validate: ogrnip15,
      context: OGRNIP_CONTEXT,
    },
  ],
  [
    "pesel",
    {
      pattern: String.raw`(?<!\d)\d{11}(?!\d)`,
      flags: "",
      category: "PESEL",
      validate: pesel,
      context: PESEL_CONTEXT,
    },
  ],
  [
    "aadhaar",
    {
      pattern: String.raw`(?<!\d)\d{12}(?!\d)`,
      flags: "",
      category: "AADHAAR",
      validate: verhoeff,
      context: AADHAAR_CONTEXT,
    },
  ],
  [
    "ssn",
    {
      pattern: String.raw`(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)`,
      flags: "",
      category: "SSN",
      validate: usSsn,
      context: SSN_CONTEXT,
    },
  ],
  [
    "kpp",
    {
      pattern: String.raw`(?<![A-Z0-9])\d{4}[A-Z0-9]{2}\d{3}(?![A-Z0-9])`,
      flags: "",
      category: "KPP",
      validate: kpp,
      context: KPP_CONTEXT,
    },
  ],
  [
    "passport_ru",
    {
      // Passport has no checksum and a very generic shape, so the label is the
      // only gate. Handles `2202 123456` and `22 02 123456`.
      pattern: String.raw`(?<!\d)\d{2}\s?\d{2}\s?\d{6}(?!\d)`,
      flags: "",
      category: "PASSPORT_RU",
      context: PASSPORT_CONTEXT,
    },
  ],
  [
    "credentials",
    {
      // `Authorization: Basic/Bearer/Digest <token>`: the header itself is the
      // gate, so scheme plus a token-ish run is enough. A bare `Basic abcdef`
      // (no header) is intentionally left alone.
      pattern: String.raw`(?<=Authorization:\s{0,20}(?:Basic|Bearer|Digest)\s+)[A-Za-z0-9+/=._~-]{8,}`,
      flags: "i",
      category: "CREDENTIALS",
    },
  ],
  [
    "phone",
    [
      {
        // International format: the leading `+` is a strong signal, so no label
        // is required. Handles `+7 999 123-45-67`, `+1 (555) 123-4567`.
        pattern: String.raw`(?<![\d+])\+\d(?:[\s().\-]*\d){6,14}(?![\d])`,
        flags: "",
        category: "PHONE",
        validate: intlPhone,
      },
      {
        // National format without country code: the shape is too generic to
        // trust on its own, so a nearby label is required. Handles
        // `8 900 123 45 67`, `(495) 123-45-67`, `020 7946 0958`.
        // The second lookbehind stops it from re-matching the tail of a number
        // already covered by the international rule.
        pattern: String.raw`(?<![\d+])(?<!\+[\d\s().-]{0,20})(?:\(\d{2,4}\)|\d{2,4})(?:[\s.()-]+\d{2,4}){1,3}(?![\d])`,
        flags: "",
        category: "PHONE",
        validate: nationalPhone,
        context: PHONE_CONTEXT,
      },
      {
        // Raw national number without separators (`89001234567`): the shape is
        // too generic to trust on its own, so the label gate and validator do
        // the work. Handles `mobilePhone: "89001234567"` (camelCase labels
        // included). The second lookbehind stops a match on the tail of an
        // international number `+7...`.
        pattern: String.raw`(?<![\d+])(?<!\+[\d\s().-]{0,20})(?:7|8)\d{10}(?![\d])`,
        flags: "",
        category: "PHONE",
        validate: nationalPhone,
        context: PHONE_CONTEXT,
      },
      {
        // Pure 10-digit national number (`8924187722`): the shape is too
        // generic to trust on its own, so the label gate and validator do the
        // work. Boundaries keep it from matching inside longer digit runs, so
        // an 11-digit prefixed number is still covered by the rule above.
        pattern: String.raw`(?<![\d+])(?<!\+[\d\s().-]{0,20})\d{10}(?![\d])`,
        flags: "",
        category: "PHONE",
        validate: nationalPhone,
        context: PHONE_CONTEXT,
      },
    ],
  ],
  [
    "card",
    {
      // Broad 13-19 digit run with optional single separators; precision comes
      // from the Luhn checksum plus a known IIN prefix (see `card`).
      pattern: String.raw`(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)`,
      flags: "",
      category: "CARD",
      validate: card,
    },
  ],
  [
    "imei",
    {
      pattern: String.raw`(?<!\d)\d{15}(?!\d)`,
      flags: "",
      category: "IMEI",
      validate: imei,
    },
  ],
  [
    "ipv6",
    {
      pattern: String.raw`(?<![\w:.])(?=[\da-fA-F:]*:[\da-fA-F:]*:)[\da-fA-F:]+(?:%[0-9A-Za-z]+)?(?![\w:.])`,
      flags: "",
      category: "IPV6",
      validate: ipv6,
      // `::` is a structurally valid address (the all-zero shorthand), but
      // in code and prose it opens a comment or a scope; require evidence.
      confirm: confirmIpv6,
    },
  ],
  [
    "bank_account",
    {
      // 20-digit Russian settlement account has no standalone checksum (the
      // control digit requires the BIK), so a nearby label is the only gate.
      pattern: String.raw`(?<!\d)\d{20}(?!\d)`,
      flags: "",
      category: "BANK_ACCOUNT",
      context: BANK_ACCOUNT_CONTEXT,
    },
  ],
  [
    "oms",
    {
      // New 16-digit compulsory medical insurance policy (ENP). No confirmed
      // public checksum, so it stays structural and label-gated.
      pattern: String.raw`(?<!\d)\d{16}(?!\d)`,
      flags: "",
      category: "OMS",
      context: OMS_CONTEXT,
    },
  ],
  [
    "foreign_passport",
    {
      // Russian foreign passport: 2 digits + 7 digits. Overlaps the 4+6
      // domestic shape in length, so it relies on its own labels.
      pattern: String.raw`(?<!\d)\d{2}\s?\d{7}(?!\d)`,
      flags: "",
      category: "FOREIGN_PASSPORT",
      context: FOREIGN_PASSPORT_CONTEXT,
    },
  ],
  [
    "driver_license",
    {
      // Russian driving licence: 2+2+6 digits. Same shape as `passport_ru`, so
      // only the context label disambiguates.
      pattern: String.raw`(?<!\d)\d{2}\s?\d{2}\s?\d{6}(?!\d)`,
      flags: "",
      category: "DRIVER_LICENSE",
      context: DRIVER_LICENSE_CONTEXT,
    },
  ],
  [
    "organization",
    [
      {
        // Russian organization name: a legal-form abbreviation followed by a
        // quoted name. The legal form itself is the gate, so no context label is
        // needed. The whole string (form + name) is masked. The lookbehind blocks
        // a shorter form from matching inside a longer one (e.g. `АО` in `ПАО`),
        // and the longest forms are listed first for the same reason.
        pattern: String.raw`(?<![А-ЯЁа-яё])(?:ФГБНУ|ФГБОУ|ФГУП|ФГБУ|ФГАУ|ГУП|МУП|ГБУ|МБУ|ГКУ|ОГУ|ФКУ|АНО|НКО|РОО|НИИ|НПО|ТСЖ|СНТ|ДНТ|ЧОУ|ООО|ОАО|ЗАО|ПАО|ОДО|КБ|ЧУ|ПК|ГК|АО|ИП)\s*[«"„“']\s*[^»"“”'\n]{2,120}?[»"“”']`,
        flags: "i",
        category: "ORG_NAME",
      },
      {
        // `в/ч 12345`, `в\ч №12345`, `войсковая часть 12345`, with an optional letter suffix.
        pattern: String.raw`(?<![А-ЯЁа-яё])(?:в/ч|в\\ч|войсковая\s+часть)\s*№?\s*\d{3,6}(?:-[А-ЯЁа-яё])?`,
        flags: "i",
        category: "ORG_NAME",
      },
      {
        // Latin (US/EU) organization name: a legal-form abbreviation followed by
        // a quoted name (`LLC "Acme"`, `GmbH „Firma“`). The quote anchors the
        // match, so the broad form set is safe here, including ambiguous short
        // forms that are excluded from the trailing rule below. Case-sensitive.
        pattern: String.raw`(?<![A-Za-z0-9])(?:Company|Corporation|PLLC|LLP|LLC|PLC|LP|Ltd|Inc|Corp|Co|PC|KGaA|GmbH|OHG|UG|KG|AG|SARL|SASU|SAS|SNC|SRL|SpA|A/S|ApS|AB|AS|Oy|B\.V\.|N\.V\.|S\.L\.|S\.A\.|e\.V\.|eV)\.?\s*[«"„“']\s*[^»"“”'\n]{2,120}?[»"“”']`,
        flags: "",
        category: "ORG_NAME",
      },
      {
        // Latin organization name: an initial-capital name followed by a legal
        // form (`Acme Inc.`, `Total S.A.`, `Siemens GmbH`). Only unambiguous forms
        // are allowed here; ambiguous short forms (SA, AS, AB, SE, PC, Co, Oy) and
        // common words (Company) would otherwise mask ordinary text. Case-sensitive,
        // a determiner lookahead drops `The Company`, and the trailing boundary
        // rejects `Acme Co-founder`.
        pattern: String.raw`(?<![A-Za-z0-9])(?!(?:The|This|That|Our|Your|Their|Its|My|A|An)\s)(?:[A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,3})\s+(?:Corporation|PLLC|GmbH|KGaA|SARL|SASU|SRL|SpA|OHG|ApS|S\.A\.|S\.L\.|B\.V\.|N\.V\.|A/S|e\.V\.|LLC|LLP|PLC|Ltd|Inc|Corp)\.?(?![A-Za-z0-9-])`,
        flags: "",
        category: "ORG_NAME",
      },
    ],
  ],
])

export function buildPatternSet(patterns) {
  const raw = patterns && typeof patterns === "object" ? patterns : {}

  const keywords = Array.isArray(raw.keywords) ? raw.keywords : []
  const regex = Array.isArray(raw.regex) ? raw.regex : []
  const exclude = Array.isArray(raw.exclude) ? raw.exclude : []

  const keywordRules = keywords
    .map((x) => {
      if (!x || typeof x !== "object") return null
      const value = String(x.value ?? "").trim()
      if (!value) return null
      const category = sanitizeCategory(x.category)
      return { value, category }
    })
    .filter(Boolean)

  const regexRules = []

  for (const x of regex) {
    if (!x || typeof x !== "object") continue
    const pattern = String(x.pattern ?? "").trim()
    if (!pattern) continue
    const category = sanitizeCategory(x.category)
    const flags = typeof x.flags === "string" ? x.flags : ""
    const peeled = peelInlineFlags(pattern, flags)
    regexRules.push({ pattern: peeled.pattern, flags: peeled.flags, category })
  }

  // All built-ins are always active; there is no config selection. The `builtin`
  // config key is intentionally ignored.
  for (const def of BUILTIN.values()) {
    const items = Array.isArray(def) ? def : [def]
    for (const rule of items) {
      const context = normalizeContext(rule.context)
      const denyContext = normalizeContext(rule.denyContext)
      regexRules.push({
        pattern: rule.pattern,
        flags: rule.flags,
        category: rule.category,
        validate: typeof rule.validate === "function" ? rule.validate : undefined,
        context,
        denyContext,
        confirm: typeof rule.confirm === "function" ? rule.confirm : undefined,
        // Context-gated rules win when two rules compete for the same span.
        priority: context ? 1 : 0,
      })
    }
  }

  const excludeMatchers = exclude
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .map((entry) => {
      // Literal, case-insensitive substring with alphanumeric/dot/dash boundaries:
      // `example.com` skips `user@example.com` but not `myexample.com`, and
      // `127.0.0.1` skips the IP but not `127.0.0.10` or a placeholder tail.
      const escaped = escapeRegex(entry)
      try {
        return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`, "i")
      } catch {
        // A malformed exclude entry must not disable the whole pattern set.
        return null
      }
    })
    .filter(Boolean)

  const contextWindow =
    Number.isFinite(raw.context_window) && Number(raw.context_window) >= 0 ? Number(raw.context_window) : 30

  return {
    keywords: keywordRules,
    regex: regexRules,
    exclude: excludeMatchers,
    contextWindow,
  }
}

