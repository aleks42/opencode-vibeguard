import { getPlaceholderRegex } from "./session.js"

function subtractCovered(start, end, covered) {
  if (start >= end) return []
  const out = []
  let cur = start
  for (const c of covered) {
    if (c.end <= cur) continue
    if (c.start >= end) break
    if (c.start > cur) out.push({ start: cur, end: Math.min(c.start, end) })
    if (c.end >= end) {
      cur = end
      break
    }
    cur = Math.max(cur, c.end)
  }
  if (cur < end) out.push({ start: cur, end })
  return out
}

function insertCovered(covered, span) {
  if (span.start >= span.end) return covered
  let i = 0
  for (; i < covered.length; i++) {
    if (covered[i].start > span.start) break
  }
  covered.splice(i, 0, span)
  if (covered.length <= 1) return covered

  const merged = []
  for (const c of covered) {
    const last = merged.at(-1)
    if (!last) {
      merged.push(c)
      continue
    }
    if (c.start <= last.end) {
      if (c.end > last.end) last.end = c.end
      continue
    }
    merged.push(c)
  }
  return merged
}

/**
 * True when the matched value is excluded (any matcher, literal with boundaries).
 * @param {Array<RegExp>} exclude
 * @param {string} value
 */
function isExcluded(exclude, value) {
  for (const re of exclude) {
    if (re.test(value)) return true
  }
  return false
}

/**
 * True when any context gate (string or RegExp) matches the window text.
 * @param {Array<string|RegExp>} context
 * @param {string} window
 */
function matchesContext(context, window) {
  for (const item of context) {
    if (item instanceof RegExp) {
      if (item.test(window)) return true
      continue
    }
    if (window.toLowerCase().includes(String(item).toLowerCase())) return true
  }
  return false
}

/**
 * Redact the input text and return the redacted text plus match info.
 * Design matches VibeGuard's redact engine: handles overlapping matches so that
 * placeholders are never split apart.
 * @param {string} input
 * @param {{ keywords: Array<{value:string,category:string}>, regex: Array<{pattern:string,flags:string,category:string,validate?:(v:string)=>boolean,context?:Array<string|RegExp>,denyContext?:Array<string|RegExp>,confirm?:(m:{text:string,start:number,end:number,original:string})=>boolean,priority?:number}>, exclude: Array<RegExp>, contextWindow?: number }} patterns
 * @param {{ prefix?: string, getOrCreatePlaceholder(original: string, category: string): string }} session
 * @param {(match: { category: string, placeholder: string, start: number, end: number, original: string }) => void} [onMatch] optional match collector; `original` is the real replaced value (for DEBUG logging)
 */
export function redactText(input, patterns, session, onMatch) {
  const text = String(input ?? "")
  if (!text) return { text, matches: [] }

  const windowSize = Number.isFinite(patterns.contextWindow) ? patterns.contextWindow : 30
  const found = []

  // Never redact a value that already is a VibeGuard placeholder. Otherwise a
  // generic rule such as `credentials` (which matches any token-ish run after an
  // Authorization header, including `__VG_*__`) would re-wrap its own output and
  // break restoration. Two guards cooperate:
  //   - a candidate lying entirely inside a placeholder span is dropped outright;
  //   - a candidate that only *overlaps* a span (email, credentials) is split in
  //     planning, so the placeholder survives byte-for-byte and the free parts
  //     around it are still masked.
  const prefix = typeof session?.prefix === "string" && session.prefix ? session.prefix : "__VG_"
  const placeholderSpans = []
  for (const m of text.matchAll(getPlaceholderRegex(prefix))) {
    const start = m.index ?? -1
    if (start < 0) continue
    placeholderSpans.push({ start, end: start + m[0].length })
  }
  const isInsidePlaceholder = (start, end) =>
    placeholderSpans.some((span) => span.start <= start && end <= span.end)

  for (const rule of patterns.keywords) {
    const needle = rule.value
    if (!needle) continue
    let idx = 0
    for (;;) {
      const pos = text.indexOf(needle, idx)
      if (pos === -1) break
      const start = pos
      const end = pos + needle.length
      const original = text.slice(start, end)
      idx = end
      if (isInsidePlaceholder(start, end)) continue
      if (isExcluded(patterns.exclude, original)) continue
      found.push({ start, end, original, category: rule.category })
    }
  }

  for (const rule of patterns.regex) {
    const baseFlags = String(rule.flags ?? "")
    const flags = baseFlags.includes("g") ? baseFlags : `${baseFlags}g`
    let re
    try {
      re = new RegExp(rule.pattern, flags)
    } catch {
      // A malformed user-supplied pattern must not disable masking by every
      // other rule; skip just this one.
      continue
    }
    for (const m of text.matchAll(re)) {
      if (!m[0]) continue
      const start = m.index ?? -1
      if (start < 0) continue
      const end = start + m[0].length
      const original = text.slice(start, end)
      if (isInsidePlaceholder(start, end)) continue
      if (isExcluded(patterns.exclude, original)) continue
      // Checksum types: regex is loose, precision comes from validate (types
      // without a checksum simply omit this field)
      if (rule.validate && !rule.validate(original)) continue
      // Context-gated types: require a label within the window around the match;
      // negative gates (`denyContext`) drop the match when a label appears in the
      // text immediately before it (used e.g. to suppress `Version="a.b.c.d"`).
      // `confirm` gets the whole text plus the match span, so it can weigh the
      // labels on both sides (used by ipv4 to tell an address from a version).
      if (rule.confirm) {
        if (!rule.confirm({ text, start, end, original })) continue
      } else if (rule.context || rule.denyContext) {
        let from = Math.max(0, start - windowSize)
        // A raw character window can cut a word in half and thereby invent a
        // label that is not there. In `selectel/qwen3-27b   37.01 206.50` the
        // window starts two characters into `selectel`, so it begins with
        // `tel/` and the `(?<![A-Za-z])tel` phone label matches a fragment of
        // the model name. Walk left to a non-word boundary so a lookbehind sees
        // the same neighbour it would see in the full text.
        if (from > 0 && /[A-Za-z0-9_]/.test(text[from - 1])) {
          while (from > 0 && /[A-Za-z0-9_]/.test(text[from - 1])) from--
        }
        if (rule.context) {
          const to = Math.min(text.length, end + windowSize)
          const window = `${text.slice(from, start)}\n${text.slice(end, to)}`
          if (!matchesContext(rule.context, window)) continue
        }
        if (rule.denyContext && matchesContext(rule.denyContext, text.slice(from, start))) continue
      }
      found.push({ start, end, original, category: rule.category, priority: rule.priority ?? 0 })
    }
  }

  if (found.length === 0) return { text, matches: [] }

  // Right-most first; on equal start, longer first, so a large left-side match
  // gets torn apart. Ties between rules on the same span go to the higher
  // priority (context-gated) rule.
  found.sort((a, b) => {
    if (a.start !== b.start) return b.start - a.start
    if (a.end !== b.end) return b.end - a.end
    return (b.priority ?? 0) - (a.priority ?? 0)
  })

  const planned = []
  // Seed the covered set with the placeholder spans. A rule matching *across* a
  // placeholder (an email address ending in `@corp.org` right after a token, a
  // Bearer token glued to one) must mask only the free parts: swallowing the
  // placeholder would orphan it, so `restoreText` would leave a literal token in
  // the tool's arguments. Spans come from `matchAll` in ascending order, which is
  // the invariant `subtractCovered` already relies on.
  let covered = placeholderSpans.map((span) => ({ start: span.start, end: span.end }))
  for (const m of found) {
    const segments = subtractCovered(m.start, m.end, covered)
    for (const seg of segments) {
      if (seg.start < 0 || seg.end > text.length || seg.start >= seg.end) continue
      planned.push({
        start: seg.start,
        end: seg.end,
        original: text.slice(seg.start, seg.end),
        category: m.category,
      })
      covered = insertCovered(covered, seg)
    }
  }

  planned.sort((a, b) => b.start - a.start)

  let out = text
  for (const m of planned) {
    const placeholder = session.getOrCreatePlaceholder(m.original, m.category)
    out = out.slice(0, m.start) + placeholder + out.slice(m.end)
    m.placeholder = placeholder
    if (typeof onMatch === "function") {
      onMatch({ category: m.category, placeholder, start: m.start, end: m.end, original: m.original })
    }
  }

  return { text: out, matches: planned }
}

