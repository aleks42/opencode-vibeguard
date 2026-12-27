import { existsSync } from "node:fs"
import * as fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/** `ttl` units, in milliseconds. The parsing regex is derived from these keys. */
const DURATION_UNITS_MS = { ms: 1, s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }

// Longest key first, so `ms` is tried before `m`/`s`. Deriving the alternation
// from the table keeps the two from drifting, and the sort makes the order
// independent of how the table happens to be written.
const DURATION_RE = new RegExp(
  `^(\\d+(?:\\.\\d+)?)(${Object.keys(DURATION_UNITS_MS)
    .sort((a, b) => b.length - a.length)
    .join("|")})$`,
)

/** Default `ttl` when the config says nothing or says something unparseable: 1 hour. */
const DEFAULT_TTL_MS = 60 * 60 * 1000

/** Default retention for persisted sessions, in days (`0` = keep forever). */
const DEFAULT_PERSIST_RETENTION_DAYS = 14

function parseDurationMs(input) {
  const raw = String(input ?? "").trim()
  if (!raw) return DEFAULT_TTL_MS

  const m = raw.match(DURATION_RE)
  if (!m) return DEFAULT_TTL_MS

  const value = Number(m[1])
  if (!Number.isFinite(value) || value < 0) return DEFAULT_TTL_MS

  return value * DURATION_UNITS_MS[m[2]]
}

function readJson(filepath) {
  return fs
    .readFile(filepath, "utf8")
    .then((s) => JSON.parse(s))
    .catch(() => null)
}

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {}

  const enabled = Boolean(cfg.enabled)
  const prefix = typeof cfg.placeholder_prefix === "string" && cfg.placeholder_prefix ? cfg.placeholder_prefix : "__VG_"

  const session = cfg.session && typeof cfg.session === "object" ? cfg.session : {}
  const ttlMs = parseDurationMs(session.ttl ?? "1h")
  const maxMappings =
    Number.isFinite(session.max_mappings) && Number(session.max_mappings) > 0 ? Number(session.max_mappings) : 100000

  // `session.persist` accepts `true` (enabled with default retention) or an
  // object `{ enabled, retention_days }`. Off by default: persistence writes
  // plaintext mappings to disk, so it is an explicit opt-in.
  const persistRaw = session.persist
  const persistCfg = persistRaw && typeof persistRaw === "object" ? persistRaw : {}
  const persistEnabled =
    persistRaw === true || Boolean(persistRaw && typeof persistRaw === "object" && persistCfg.enabled === true)
  const persistRetentionDays =
    Number.isFinite(persistCfg.retention_days) && Number(persistCfg.retention_days) >= 0
      ? Number(persistCfg.retention_days)
      : DEFAULT_PERSIST_RETENTION_DAYS
  const persist = {
    enabled: persistEnabled,
    retentionDays: persistRetentionDays,
  }

  const patterns = cfg.patterns && typeof cfg.patterns === "object" ? cfg.patterns : {}

  const logCfg = cfg.log && typeof cfg.log === "object" ? cfg.log : {}
  const log = {
    enabled: logCfg.enabled === undefined ? true : Boolean(logCfg.enabled),
    level: logCfg.level === "debug" ? "debug" : "info",
    file: typeof logCfg.file === "string" && logCfg.file ? logCfg.file : null,
    retentionDays:
      Number.isFinite(logCfg.retention_days) && Number(logCfg.retention_days) >= 0
        ? Number(logCfg.retention_days)
        : 90,
  }

  return {
    enabled,
    prefix,
    ttlMs,
    maxMappings,
    persist,
    patterns,
    log,
  }
}

/** Config file candidates, in lookup order. Only `loadConfig` needs this. */
function getConfigCandidates(directory) {
  const dir = String(directory ?? process.cwd())
  const home = os.homedir()
  const globalConfig = path.join(home, ".config", "opencode", "vibeguard.config.json")
  const projectRoot = path.join(dir, "vibeguard.config.json")
  const projectLocal = path.join(dir, ".opencode", "vibeguard.config.json")

  const env = process.env.OPENCODE_VIBEGUARD_CONFIG
  if (env) return [path.resolve(dir, env), projectRoot, projectLocal, globalConfig]

  return [projectRoot, projectLocal, globalConfig]
}

/**
 * Load plugin config:
 * - Missing or unparseable config: returns enabled=false (plugin is a no-op)
 * - Lightweight validation only, to avoid extra dependencies
 */
export async function loadConfig(directory) {
  const candidates = getConfigCandidates(directory)
  for (const file of candidates) {
    if (!file) continue
    if (!existsSync(file)) continue
    const raw = await readJson(file)
    if (!raw) continue
    const cfg = normalizeConfig(raw)
    return { ...cfg, loadedFrom: file }
  }
  const cfg = normalizeConfig({ enabled: false })
  return { ...cfg, loadedFrom: "" }
}
