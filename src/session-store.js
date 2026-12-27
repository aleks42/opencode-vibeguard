import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

/** Default retention for persisted sessions, in days (`0` = keep forever). */
export const DEFAULT_RETENTION_DAYS = 14

const DAY_MS = 24 * 60 * 60 * 1000
const TMP_MAX_AGE_MS = 60 * 60 * 1000
const STORE_VERSION = 1

/**
 * Persisted sessions live next to the plugin log, in a single known directory:
 * `<opencode data dir>/vibeguard/sessions/`. `<opencode data dir>` uses the same
 * formula as `log.js` (`XDG_DATA_HOME || ~/.local/share` + `opencode`).
 */
export function resolveSessionStoreDir() {
  const env = process.env.XDG_DATA_HOME
  const base = env && env.trim() ? env : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "vibeguard", "sessions")
}

/** Stable, traversal-safe file name for a session id. */
function fileNameFor(sessionID) {
  return `${createHash("sha256").update(String(sessionID)).digest("hex").slice(0, 32)}.json`
}

/**
 * On-disk store for per-session secrets and placeholder mappings.
 *
 * One JSON file per session in `this.dir`. Writes are atomic (temp file in the
 * same directory + rename) and the temp file is removed on failure. `cleanup`
 * deletes session files older than `retentionDays` (measured by mtime, refreshed
 * on load/touch/save) and stale temp files.
 *
 * The store never throws: failures are reported through `onError` and the
 * caller keeps working in memory.
 */
export class SessionStore {
  /**
   * @param {{ dir?: string, retentionDays?: number, now?: () => number, onError?: (action: string, error: Error) => void }} [options]
   */
  constructor(options = {}) {
    this.dir = typeof options.dir === "string" && options.dir ? options.dir : resolveSessionStoreDir()
    this.retentionDays =
      Number.isFinite(options.retentionDays) && options.retentionDays >= 0
        ? Number(options.retentionDays)
        : DEFAULT_RETENTION_DAYS
    this.now = typeof options.now === "function" ? options.now : Date.now
    this.onError = typeof options.onError === "function" ? options.onError : null
    this.lastCleanupAt = 0
  }

  report(action, error) {
    if (!this.onError) return
    try {
      this.onError(action, error instanceof Error ? error : new Error(String(error)))
    } catch {
      // reporting must never break the store
    }
  }

  pathFor(sessionID) {
    return path.join(this.dir, fileNameFor(sessionID))
  }

  /**
   * Delete expired session files and orphaned temp files. Runs at setup and
   * lazily at most once a day from touch/save.
   */
  cleanup() {
    const now = this.now()
    this.lastCleanupAt = now

    let entries
    try {
      entries = readdirSync(this.dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue
      const full = path.join(this.dir, entry.name)
      let stats
      try {
        stats = statSync(full)
      } catch {
        continue
      }

      if (entry.name.endsWith(".tmp")) {
        if (now - stats.mtimeMs > TMP_MAX_AGE_MS) this.safeUnlink(full)
        continue
      }

      if (!entry.name.endsWith(".json")) continue
      if (this.retentionDays <= 0) continue
      if (now - stats.mtimeMs > this.retentionDays * DAY_MS) this.safeUnlink(full)
    }
  }

  maybeCleanup() {
    if (this.now() - this.lastCleanupAt >= DAY_MS) this.cleanup()
  }

  safeUnlink(file) {
    try {
      unlinkSync(file)
    } catch {
      // ignore
    }
  }

  /**
   * Load a session record. A missing file is normal (`null`); a corrupt file is
   * reported, removed, and treated as missing.
   * @param {string} sessionID
   * @returns {{ version: number, session_id: string, secret: string, mappings: Array<{placeholder: string, original: string}>, saved_at?: number } | null}
   */
  load(sessionID) {
    const key = String(sessionID ?? "")
    if (!key) return null
    const file = this.pathFor(key)

    let text
    try {
      text = readFileSync(file, "utf8")
    } catch (error) {
      if (error?.code !== "ENOENT") this.report("load", error)
      return null
    }

    let record
    try {
      record = JSON.parse(text)
    } catch (error) {
      this.report("parse", error)
      this.safeUnlink(file)
      return null
    }

    if (
      !record ||
      typeof record !== "object" ||
      record.version !== STORE_VERSION ||
      record.session_id !== key ||
      typeof record.secret !== "string" ||
      !Array.isArray(record.mappings)
    ) {
      this.report("validate", new Error("invalid session store record"))
      this.safeUnlink(file)
      return null
    }

    // Resuming a session counts as activity: refresh mtime for retention.
    this.touch(key)
    return record
  }

  /**
   * Persist a session snapshot atomically.
   * @param {string} sessionID
   * @param {{ secret: string, mappings: Array<{placeholder: string, original: string}> }} snapshot
   * @returns {boolean} true when the file was written
   */
  save(sessionID, snapshot) {
    const key = String(sessionID ?? "")
    if (!key || !snapshot || typeof snapshot !== "object") return false

    const file = this.pathFor(key)
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const record = {
        version: STORE_VERSION,
        session_id: key,
        secret: snapshot.secret,
        mappings: snapshot.mappings,
        saved_at: this.now(),
      }
      writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
      renameSync(tmp, file)
    } catch (error) {
      this.safeUnlink(tmp)
      this.report("save", error)
      return false
    }

    this.maybeCleanup()
    return true
  }

  /** Refresh the session file's mtime so retention keeps an active session. */
  touch(sessionID) {
    const key = String(sessionID ?? "")
    if (!key) return
    const file = this.pathFor(key)
    const when = new Date(this.now())
    try {
      utimesSync(file, when, when)
    } catch {
      // file does not exist yet (or is not writable): nothing to refresh
    }
    this.maybeCleanup()
  }
}
