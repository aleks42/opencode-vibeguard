import { redactText } from "./engine.js"
import { redactDeep, restoreDeep } from "./deep.js"
import { restoreText } from "./restore.js"

/**
 * OpenCode V2 request shapes (see `@opencode/ai` `schema/messages`):
 *
 *   SessionRequest = { sessionID, model, system: SystemPart[], messages: Message[], options }
 *   SystemPart     = { type: "text", text }
 *   Message        = { id?, role, content: ContentPart[] }
 *   ContentPart    = text | media | tool-call | tool-result | reasoning | compaction | effort
 *
 * Only text-bearing fields are walked. `media` carries binary/URL assets and is
 * deliberately skipped; `effort` holds reasoning-effort enums only.
 */

/** Wrap a match collector so every match is reported with a field path. */
function collect(onMatch, field) {
  if (typeof onMatch !== "function") return undefined
  return (match) => onMatch({ ...match, field })
}

/** Redact a possibly-string, possibly-object value in place (strings are returned). */
function redactValue(value, patterns, session, onMatch, pathPrefix) {
  if (typeof value === "string") {
    if (!value) return value
    return redactText(value, patterns, session, collect(onMatch, pathPrefix)).text
  }
  if (value && typeof value === "object") redactDeep(value, patterns, session, onMatch, pathPrefix)
  return value
}

/** `system[i].text` */
function redactSystem(system, patterns, session, track) {
  if (!Array.isArray(system)) return
  for (let i = 0; i < system.length; i++) {
    const part = system[i]
    if (!part || part.type !== "text") continue
    if (typeof part.text !== "string" || !part.text) continue
    part.text = redactText(part.text, patterns, session, track("system", { at: `system[${i}]` })).text
  }
}

/** `tool-result.result.value`: `json`/`text`/`error` payloads, or per-entry fields of `content`. */
function redactToolResult(result, patterns, session, onMatch, pathPrefix) {
  if (!result || typeof result !== "object") return
  const value = result.value
  if (result.type === "content") {
    if (!Array.isArray(value)) return
    for (let i = 0; i < value.length; i++) {
      const entry = value[i]
      if (!entry || typeof entry !== "object") continue
      for (const key of ["text", "uri", "name"]) {
        if (typeof entry[key] !== "string" || !entry[key]) continue
        entry[key] = redactText(entry[key], patterns, session, collect(onMatch, `${pathPrefix}[${i}].${key}`)).text
      }
    }
    return
  }
  result.value = redactValue(value, patterns, session, onMatch, pathPrefix)
}

/** Redact one `ContentPart` in place; returns the part to store back. */
function redactPart(part, patterns, session, track, at) {
  if (!part || typeof part !== "object") return part

  switch (part.type) {
    case "text":
    case "reasoning":
      if (typeof part.text === "string" && part.text) {
        part.text = redactText(part.text, patterns, session, track(part.type, { at })).text
      }
      return part

    // Provider context checkpoint: replayed into later requests, so it can carry
    // values that were plaintext when the summary was produced.
    case "compaction":
      if (typeof part.text === "string" && part.text) {
        part.text = redactText(part.text, patterns, session, track("compaction", { at })).text
      }
      return part

    // Tool-call args as the model asked for them. Real values were restored
    // locally before execution, so they must be masked again on every request.
    case "tool-call":
      part.input = redactValue(part.input, patterns, session, track("tool-call", { at, tool: part.name }), `${at}.input`)
      return part

    case "tool-result":
      redactToolResult(part.result, patterns, session, track("tool-result", { at, tool: part.name }), `${at}.result.value`)
      return part

    // `media` (binary/URL asset) and `effort` (enum) hold no free-form text.
    default:
      return part
  }
}

/**
 * Redact every text-bearing field of a V2 session request in place.
 * Accepts `SessionRequest` / `SessionContext` / `SessionCompaction` / `SessionTitle`.
 */
export function redactRequest(request, patterns, session, track) {
  if (!request || typeof request !== "object") return
  redactSystem(request.system, patterns, session, track)

  const messages = request.messages
  if (!Array.isArray(messages)) return

  for (let i = 0; i < messages.length; i++) {
    const content = messages[i]?.content
    if (!Array.isArray(content)) continue
    const at = `messages[${i}]`
    for (let j = 0; j < content.length; j++) {
      const replaced = redactPart(content[j], patterns, session, track, `${at}.content[${j}]`)
      if (replaced !== content[j]) content[j] = replaced
    }
  }
}

/**
 * Restore placeholders in tool arguments before local execution.
 * Only strings and containers thereof are walked.
 * @returns the value to use downstream: the same object for object inputs, a new string for string inputs
 */
export function restoreToolInput(input, session, onRestore) {
  if (typeof input === "string") return input ? restoreText(input, session, onRestore) : input
  if (input && typeof input === "object") restoreDeep(input, session, onRestore)
  return input
}
