import { loadConfig } from "./config.js"
import { buildPatternSet } from "./patterns.js"
import { PlaceholderSession } from "./session.js"
import { createLogger } from "./log.js"
import { redactRequest, restoreToolInput } from "./targets.js"

/**
 * OpenCode plugin entrypoint (V2 plugin API).
 *
 * Outbound direction (redaction) runs on every request that carries the
 * transcript, so the provider never receives real secrets:
 * - `session.hook("context")`    — the agent loop
 * - `session.hook("compaction")` — history summarization
 * - `session.hook("generate")`   — auxiliary generation
 * - `session.hook("title")`      — session titles
 *
 * Inbound direction (restoration) runs before a tool is executed locally, so the
 * tool receives real values while the transcript keeps only placeholders:
 * - `tool.hook("execute.before")`
 *
 * V2 registers each transcript hook kind explicitly; there is no single
 * "all requests" hook, and the request payload is redacted in place.
 *
 * NOTE: V2 has no equivalent of V1's `experimental.text.complete`, so
 * placeholders are not restored in the assistant's visible response text.
 *
 * NOTE: to reduce the risk of misuse, this plugin is a no-op when no config file
 * is found or `enabled=false`.
 */

/** Hook kinds that carry the transcript and therefore need redaction. */
const REDACT_HOOKS = ["context", "compaction", "generate", "title"]

function formatCategories(categories) {
  return [...categories.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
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
    const logger = createLogger({
      enabled: config.log.enabled,
      level: config.log.level,
      file: config.log.file,
      retentionDays: config.log.retentionDays,
    })

    logger.info("initialized", {
      config: config.loadedFrom || "unknown",
      log_level: logger.level,
      log: logger.path,
      api: "v2",
    })

    const getSession = (sessionID) => {
      const key = String(sessionID ?? "")
      if (!key) return null
      const existing = sessions.get(key)
      if (existing) return existing
      const created = new PlaceholderSession({
        prefix: config.prefix,
        ttlMs: config.ttlMs,
        maxMappings: config.maxMappings,
      })
      sessions.set(key, created)
      return created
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
    })
  },
}
