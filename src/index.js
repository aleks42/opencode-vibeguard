import { loadConfig } from "./config.js"
import { buildPatternSet } from "./patterns.js"
import { PlaceholderSession } from "./session.js"
import { SessionStore } from "./session-store.js"
import { createLogger } from "./log.js"
import { redactRequest, restoreToolInput } from "./targets.js"

/**
 * OpenCode V2 entrypoint for VibeGuard secret masking.
 *
 * Outbound direction (redaction) runs on every request that carries the
 * transcript, so the provider never receives real secrets:
 *   - `session.hook("context")`     — the agent loop
 *   - `session.hook("compaction")`  — history summarization
 *   - `session.hook("generate")`    — auxiliary generation
 *   - `session.hook("title")`       — session titles
 *
 * Inbound direction (restoration) runs before a tool is executed locally, so the
 * tool receives real values while the transcript keeps only placeholders:
 *   - `tool.hook("execute.before")`
 *
 * Placeholders are recognised case-insensitively: a model routinely retypes one
 * (most often lowercased, e.g. inside a Windows path), and that used to defeat
 * restoration entirely.
 *
 * Known limitation: OpenCode 2.x exposes no hook that rewrites the assistant's
 * visible response text before it is shown (`experimental.text.complete` from V1
 * has no V2 equivalent). The nearest seam is `session.hook("http.response")`,
 * which can rewrite the provider stream, but it runs *before* the turn is
 * persisted, so restored text would land in the session transcript in cleartext.
 * Also observed on 2.4.4: `ctx.aisdk.hook("language")` registers but does not
 * fire for `aisdk:` providers, and the response stream is cancelled rather than
 * flushed, so a trailing buffer cannot be drained in `flush()`.
 * Therefore placeholders stay visible in the chat, and are only substituted back
 * locally for tool arguments.
 *
 * NOTE: to reduce the risk of misuse, this plugin is a no-op when no config file
 * is found or `enabled=false`.
 */

/** Hook kinds that carry the transcript and therefore need redaction. */
const REDACT_HOOKS = ["context", "compaction", "generate", "title"]

/** `categories` in a stable, readable order: `EMAIL:2,INN:1`. */
function formatCategories(categories) {
  return [...categories.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
    .map(([name, count]) => `${name}:${count}`)
    .join(",")
}

function bumpCategory(categories, category) {
  categories.set(category, (categories.get(category) ?? 0) + 1)
}

export default {
  id: "vibeguard",
  async setup(ctx) {
    const config = await loadConfig(ctx?.location?.directory)

    if (!config.enabled) return

    const patterns = buildPatternSet(config.patterns)
    const sessions = new Map()
    const savedRevisions = new Map()
    const logger = createLogger({
      enabled: config.log.enabled,
      level: config.log.level,
      file: config.log.file,
      retentionDays: config.log.retentionDays,
    })

    const store = config.persist.enabled
      ? new SessionStore({
          retentionDays: config.persist.retentionDays,
          onError: (action, error) =>
            logger.info("session_store_error", { action, error: String(error?.message ?? error) }),
        })
      : null
    if (store) store.cleanup()

    logger.info("initialized", {
      config: config.loadedFrom || "unknown",
      log_level: logger.level,
      log: logger.path,
      session_store: store ? store.dir : undefined,
      api: "v2",
    })

    const getSession = (sessionID) => {
      const key = String(sessionID ?? "")
      if (!key) return null
      const existing = sessions.get(key)
      if (existing) return existing

      const snapshot = store ? store.load(key) : null
      const created = snapshot
        ? PlaceholderSession.fromSnapshot(snapshot, {
            prefix: config.prefix,
            ttlMs: config.ttlMs,
            maxMappings: config.maxMappings,
          })
        : new PlaceholderSession({
            prefix: config.prefix,
            ttlMs: config.ttlMs,
            maxMappings: config.maxMappings,
          })
      if (snapshot) {
        logger.info("session_restored", { session: key, mappings: created.forward.size })
      }
      sessions.set(key, created)
      savedRevisions.set(key, created.revision)
      return created
    }

    /**
     * Persist mapping changes at the end of a hook; an unchanged session only
     * refreshes its file mtime so retention keeps it alive.
     */
    const persistSession = (sessionID, session) => {
      if (!store || !session) return
      const key = String(sessionID ?? "")
      if (!key) return
      if (session.revision !== (savedRevisions.get(key) ?? 0)) {
        if (store.save(key, session.toSnapshot())) savedRevisions.set(key, session.revision)
        return
      }
      store.touch(key)
    }

    const onRequest = async (event) => {
      const sessionID = event?.sessionID
      const session = getSession(sessionID)
      if (!session) return

      session.cleanup()

      const summary = { redacted: 0, categories: new Map() }
      const track = (source, base) => (match) => {
        summary.redacted++
        bumpCategory(summary.categories, match.category)
        logger.debug("match", {
          session: sessionID,
          category: match.category,
          mapping: [match.original, match.placeholder],
          source,
          ...base,
          ...(match.field ? { field: match.field } : {}),
          offset: match.start,
          len: match.end - match.start,
        })
      }

      redactRequest(event, patterns, session, track)

      if (summary.redacted > 0) {
        logger.info("redacted", {
          session: sessionID,
          redacted: summary.redacted,
          categories: formatCategories(summary.categories),
        })
      }

      persistSession(sessionID, session)
    }

    await Promise.all(REDACT_HOOKS.map((name) => ctx.session.hook(name, onRequest)))

    await ctx.tool.hook("execute.before", async (event) => {
      const session = getSession(event?.sessionID)
      if (!session) return
      session.cleanup()

      const tool = event?.tool ?? "tool"
      const summary = { restored: 0, categories: new Map() }
      const track = (restored) => {
        summary.restored++
        bumpCategory(summary.categories, restored.category)
        logger.debug("restore", {
          session: event?.sessionID,
          category: restored.category,
          mapping: [restored.placeholder, restored.original],
          source: `tool:${tool}`,
          field: restored.field,
          offset: restored.start,
          len: restored.end - restored.start,
        })
      }

      event.input = restoreToolInput(event.input, session, track)

      if (summary.restored > 0) {
        logger.info("restored", {
          session: event?.sessionID,
          restored: summary.restored,
          source: `tool:${tool}`,
          categories: formatCategories(summary.categories),
        })
      }

      persistSession(event?.sessionID, session)
    })
  },
}
