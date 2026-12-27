import { createHmac, randomBytes } from "node:crypto"

import { escapeRegex, sanitizeCategory } from "./util.js"

function toHexLower(buffer) {
  return Buffer.from(buffer).toString("hex")
}

/**
 * Per-session placeholder mapping manager:
 * - Generates placeholders: __VG_<CATEGORY>_<hash12>__ (aligned with VibeGuard)
 * - hash12: first 12 lowercase hex chars of HMAC-SHA256(session secret, original)
 * - Maintains placeholder <-> original bidirectional mappings for restoration before tool execution
 */
export class PlaceholderSession {
  /**
   * @param {{ prefix: string, ttlMs: number, maxMappings: number, secret?: Uint8Array }} options
   */
  constructor(options) {
    const prefix = String(options?.prefix ?? "__VG_")
    this.prefix = prefix
    this.ttlMs = Number.isFinite(options?.ttlMs) ? Number(options.ttlMs) : 60 * 60 * 1000
    this.maxMappings = Number.isFinite(options?.maxMappings) ? Number(options.maxMappings) : 100000
    this.secret = options?.secret ? Uint8Array.from(options.secret) : randomBytes(32)

    /** @type {Map<string,string>} placeholder -> original */
    this.forward = new Map()
    /** @type {Map<string,string>} original -> placeholder */
    this.reverse = new Map()
    /** @type {Map<string,number>} placeholder -> last used at (drives TTL and LRU eviction) */
    this.created = new Map()
    /** @type {Map<string,string>} lowercase placeholder -> canonical placeholder */
    this.normalized = new Map()
    /** Monotonic counter bumped on every mapping change, for persistence. */
    this.revision = 0
  }

  /**
   * Serialize the secret and the placeholder mappings for on-disk persistence.
   * Only the forward map is stored; the reverse/normalized indexes are rebuilt
   * on load. `lastUsedAt` is intentionally not stored: resuming a session
   * refreshes the idle TTL for its mappings.
   */
  toSnapshot() {
    return {
      secret: Buffer.from(this.secret).toString("hex"),
      mappings: [...this.forward.entries()].map(([placeholder, original]) => ({ placeholder, original })),
    }
  }

  /**
   * Rebuild a session from `toSnapshot()` output, reusing the saved secret so
   * deterministic placeholders stay stable across process restarts.
   * @param {{ secret?: string, mappings?: Array<{placeholder?: string, original?: string}> }} snapshot
   * @param {{ prefix?: string, ttlMs?: number, maxMappings?: number }} [options]
   */
  static fromSnapshot(snapshot, options = {}) {
    const rawSecret = snapshot && typeof snapshot.secret === "string" ? snapshot.secret.trim() : ""
    const secret = /^[0-9a-fA-F]{64}$/.test(rawSecret) ? Uint8Array.from(Buffer.from(rawSecret, "hex")) : undefined
    const session = new PlaceholderSession({ ...options, ...(secret ? { secret } : {}) })

    const mappings = Array.isArray(snapshot?.mappings) ? snapshot.mappings : []
    const now = Date.now()
    const max =
      Number.isFinite(session.maxMappings) && session.maxMappings > 0 ? session.maxMappings : Infinity
    for (const entry of mappings) {
      if (!entry || typeof entry !== "object") continue
      const placeholder = typeof entry.placeholder === "string" ? entry.placeholder : ""
      const original = typeof entry.original === "string" ? entry.original : ""
      if (!placeholder || !original) continue
      if (session.forward.has(placeholder) || session.reverse.has(original)) continue
      if (session.forward.size >= max) break
      session.register(placeholder, original, now)
    }
    return session
  }

  /**
   * Register one mapping in every index, including the case-folded one.
   * Category is stored uppercase and the hash lowercase, but a model may retype
   * a placeholder in any case (e.g. a Windows path such as
   * `__vg_client_<hash>__.bcl`), so lookups fall back to the folded key.
   * @param {string} placeholder
   * @param {string} original
   * @param {number} now
   */
  register(placeholder, original, now) {
    this.forward.set(placeholder, original)
    this.reverse.set(original, placeholder)
    this.created.set(placeholder, now)
    this.normalized.set(placeholder.toLowerCase(), placeholder)
    this.revision++
  }

  /**
   * Drop one mapping from every index.
   * @param {string} placeholder
   */
  forget(placeholder) {
    const original = this.forward.get(placeholder)
    this.forward.delete(placeholder)
    this.created.delete(placeholder)
    this.normalized.delete(placeholder.toLowerCase())
    if (original !== undefined && this.reverse.get(original) === placeholder) this.reverse.delete(original)
    this.revision++
  }

  /**
   * Drop mappings that have not been used for longer than `ttlMs`.
   * @param {number} [now]
   */
  cleanup(now = Date.now()) {
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) return
    for (const [placeholder, lastUsedAt] of this.created.entries()) {
      if (now - lastUsedAt <= this.ttlMs) continue
      this.forget(placeholder)
    }
  }

  /**
   * Drop the least recently used mapping. `created` holds the last-used time, so
   * this evicts the mapping that has gone longest without a hit.
   */
  evictOldest() {
    let oldestPlaceholder = ""
    let oldestTime = Infinity
    for (const [placeholder, lastUsedAt] of this.created.entries()) {
      if (lastUsedAt >= oldestTime) continue
      oldestTime = lastUsedAt
      oldestPlaceholder = placeholder
    }
    if (!oldestPlaceholder) return
    this.forget(oldestPlaceholder)
  }

  /**
   * Resolve a placeholder to its original value. An exact match wins; otherwise
   * the case-folded index is consulted, because the model may retype a
   * placeholder (`__vg_client_...`) although it was issued as `__VG_CLIENT_...`.
   * A successful lookup refreshes the idle TTL: a restored placeholder used
   * only through a tool call must stay alive as long as that call matches it.
   * @param {string} placeholder
   */
  lookup(placeholder) {
    const exact = this.forward.get(placeholder)
    if (exact !== undefined) {
      if (this.created.has(placeholder)) this.created.set(placeholder, Date.now())
      return exact
    }
    const canonical = this.normalized.get(String(placeholder ?? "").toLowerCase())
    if (canonical === undefined) return undefined
    const original = this.forward.get(canonical)
    if (original !== undefined && this.created.has(canonical)) this.created.set(canonical, Date.now())
    return original
  }

  lookupReverse(original) {
    return this.reverse.get(original)
  }

  /**
   * Aligned with VibeGuard: placeholder = `${prefix}${CATEGORY}_${hash12}__`
   * @param {string} original
   * @param {string} category
   */
  generatePlaceholder(original, category) {
    const cat = sanitizeCategory(category)
    const h = createHmac("sha256", this.secret)
    h.update(String(original))
    const sum = h.digest()
    const hash12 = toHexLower(sum).slice(0, 12)
    const base = `${this.prefix}${cat}_${hash12}`
    return `${base}__`
  }

  /**
   * Get or create a placeholder and register the mapping.
   * Goal: within a session, the same original always maps to the same placeholder.
   * @param {string} original
   * @param {string} category
   */
  getOrCreatePlaceholder(original, category) {
    const existing = this.lookupReverse(original)
    if (existing) {
      // Refresh the TTL: `ttlMs` means "idle time", so an actively reused
      // mapping must not be evicted by `cleanup` while it is still in use.
      // Written directly rather than via `register` to keep the other indexes
      // untouched.
      if (this.created.has(existing)) this.created.set(existing, Date.now())
      return existing
    }

    const now = Date.now()
    this.cleanup(now)

    if (Number.isFinite(this.maxMappings) && this.maxMappings > 0) {
      while (this.forward.size >= this.maxMappings) this.evictOldest()
    }

    const base = this.generatePlaceholder(original, category)
    const current = this.forward.get(base)
    if (current === undefined) {
      this.register(base, original, now)
      return base
    }

    if (current === original) {
      // Refresh TTL without losing the other indexes.
      this.register(base, original, now)
      return base
    }

    // Extremely unlikely: hash12 collision. Append an _N suffix to guarantee
    // uniqueness (same strategy as VibeGuard).
    const withoutSuffix = base.slice(0, -2) // strip the trailing "__"
    for (let i = 2; ; i++) {
      const candidate = `${withoutSuffix}_${i}__`
      const prev = this.forward.get(candidate)
      if (prev === undefined) {
        this.register(candidate, original, now)
        return candidate
      }
      if (prev === original) {
        this.register(candidate, original, now)
        return candidate
      }
    }
  }
}

export function getPlaceholderRegex(prefix) {
  const escaped = escapeRegex(prefix)
  // Pattern: __VG_CATEGORY_HASH12__ or __VG_CATEGORY_HASH12_N__
  // Case-insensitive: models routinely lowercase or capitalize parts of a
  // placeholder (e.g. a Windows path such as `__vg_client_<hash>__.bcl`). This
  // regex drives both restoration and the "do not re-redact a placeholder"
  // guard in engine.js, so the flag must be consistent for both.
  //
  // The category runs are LAZY on purpose. A redacted tail can leave a fresh
  // placeholder immediately next to an existing one (`__VG_EMAIL_<h1>__` +
  // `__VG_EMAIL_<h2>__`); a greedy category swallows both into one span that is
  // not in the mapping, so neither restores. Requiring the shortest category
  // that still ends in `_<hash12>__` cuts exactly at the boundary.
  return new RegExp(`${escaped}[A-Za-z0-9_]+?_[a-f0-9A-F]{12}(?:_\\d+)?__`, "gi")
}
