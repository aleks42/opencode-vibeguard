import { restoreText } from "./restore.js"
import { redactText } from "./engine.js"

function isPlainObject(value) {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function childPath(base, key) {
  return base ? `${base}.${key}` : String(key)
}

function indexPath(base, index) {
  return `${base}[${index}]`
}

/**
 * Copy an array without consulting `Symbol.iterator` or `Symbol.species`.
 *
 * `[...node]` calls a user-supplied iterator (which may throw and fail the whole
 * tool call), and `node.slice()` mints the result through `Symbol.species`, so an
 * `Array` subclass would come back with the same prototype. A plain index loop
 * does neither.
 */
function copyArray(node) {
  const length = Number(node.length) || 0
  const out = new Array(length)
  for (let i = 0; i < length; i++) {
    try {
      out[i] = node[i]
    } catch {
      // An index trap that throws: leave a hole rather than abort.
    }
  }
  return out
}

/**
 * Point back-references at the masked copies.
 *
 * A cyclic payload (`a.self = a`, or `a.b.back = a`) that had to be copied keeps
 * `copy.self === original` / `b.back === original`, so the masked copy is safe on
 * the wire but the graph still reaches the plaintext through the cycle. Every
 * position of the original that was walked in place already maps to the copy
 * through `copies`; this pass rewrites the remaining references.
 *
 * A reference held by a container that rejects the write is left alone: such a
 * cyclic payload cannot be serialized to the provider (`JSON.stringify` throws on
 * any cycle), so it never reaches the wire.
 */
function relinkCopies(root, copies) {
  const seen = new Set()
  const visit = (node) => {
    if (!node || typeof node !== "object" || seen.has(node)) return
    seen.add(node)
    let keys
    try {
      keys = Object.keys(node)
    } catch {
      return
    }
    for (const key of keys) {
      let value
      try {
        value = node[key]
      } catch {
        continue
      }
      if (value && typeof value === "object") {
        const copy = copies.get(value)
        if (copy !== undefined && copy !== value) {
          try {
            node[key] = copy
            visit(copy)
            continue
          } catch {
            // A sealed container that holds the back-reference: nothing can be
            // written, and the cycle itself keeps it off the wire.
          }
        }
      }
      visit(value)
    }
  }
  visit(root)
  return root
}

/**
 * Rename one own enumerable key, keeping its value.
 *
 * A rename is assign + `delete`, so it cannot go through the usual in-place
 * `set` helper: the old name has to disappear. A frozen or non-extensible
 * container rejects the write, so it is copied instead (prototype preserved).
 * When the new name already exists the value is dropped: the masked name wins,
 * because keeping the original key would keep the secret.
 *
 * Returns the container callers should use.
 */
function renameKey(container, key, nextKey, value) {
  // Assign before deleting: if the write is rejected, the original key is still
  // there and the copy path below fixes both in one step. Deleting first would
  // lose the value when the assignment then throws.
  try {
    if (!Object.prototype.hasOwnProperty.call(container, nextKey)) container[nextKey] = value
    delete container[key]
    return container
  } catch {
    // Frozen/sealed or otherwise unwritable: fall through to the copy path.
  }
  let copy
  try {
    if (Array.isArray(container)) {
      copy = copyArray(container)
    } else {
      const proto = Object.getPrototypeOf(container)
      copy = proto === Object.prototype || proto === null ? { ...container } : Object.assign(Object.create(proto), container)
    }
  } catch {
    return container
  }
  try {
    delete copy[key]
  } catch {
    // Non-configurable even on the copy: nothing more can be done, and the
    // remaining keys are still processed.
  }
  if (!Object.prototype.hasOwnProperty.call(copy, nextKey)) copy[nextKey] = value
  return copy
}

function maskKeyName(key, patterns, session, onMatch) {
  if (typeof key !== "string" || !key) return key
  return redactText(key, patterns, session, onMatch).text
}

/**
 * Mask secret-shaped substrings inside object *keys*.
 *
 * A key is data too: a tool call can carry a customer id as
 * `args["<id>"]`, and an unknown part can carry any field name. Keys go through
 * the same `redactText` rules, exclusions and placeholder reuse as values, and
 * `restoreKeys` reverses this exactly.
 *
 * `collect` is an optional `(field) => collector` factory, matching the value
 * walk. `skip` is an optional `(key, value) => boolean` predicate for keys that
 * are protocol identity at this level (kept verbatim only while the value is a
 * scalar). Returns `node` when nothing changed, otherwise the container with the
 * renamed keys (a mutable copy when a rename is rejected).
 */
export function maskKeys(node, patterns, session, collect, pathPrefix = "", skip) {
  if (!node || typeof node !== "object") return node
  let keys
  try {
    keys = Object.keys(node)
  } catch {
    return node
  }
  let out = node
  for (const key of keys) {
    let value
    try {
      value = out[key]
    } catch {
      continue
    }
    if (typeof skip === "function" && skip(key, value)) continue
    const path = childPath(pathPrefix, key)
    const nextKey = maskKeyName(key, patterns, session, collect ? collect(path) : undefined)
    if (nextKey === key) continue
    out = renameKey(out, key, nextKey, value)
  }
  return out
}

/**
 * Restore placeholders inside object keys. Symmetric with `maskKeys`.
 *
 * @returns the container callers should use (a copy when it had to be renamed
 * and the original rejected the write)
 */
function restoreKeys(node, session, onRestore, pathPrefix = "") {
  if (!node || typeof node !== "object") return node
  let keys
  try {
    keys = Object.keys(node)
  } catch {
    return node
  }
  let out = node
  for (const key of keys) {
    let value
    try {
      value = out[key]
    } catch {
      continue
    }
    const path = childPath(pathPrefix, key)
    const nextKey = restoreText(key, session, typeof onRestore === "function" ? (restored) => onRestore({ ...restored, field: path }) : undefined)
    if (nextKey === key) continue
    out = renameKey(out, key, nextKey, value)
  }
  return out
}

/**
 * Deep-walk a tool-args object and restore placeholders to original values in
 * every string.
 * - Only walks Array / PlainObject
 * - Uses a WeakSet to avoid blowing the stack on cyclic references
 * - Copies on write: V2 hands tool arguments over frozen (immer) and an
 *   accessor-only property has no setter, so writing in place would throw and
 *   fail the whole tool call. A container is copied only when a value in it
 *   actually changes, so an untouched input keeps its identity.
 * @param {unknown} value
 * @param {{ prefix: string, lookup(ph: string): string | undefined }} session
 * @param {(restored: { category: string, placeholder: string, start: number, end: number, field: string, original: string }) => void} [onRestore] optional restore collector (for DEBUG logging)
 * @param {string} [pathPrefix] label prepended to every reported field path
 * @returns the restored value: the same object when nothing changed, otherwise a copy
 */
export function restoreDeep(value, session, onRestore, pathPrefix = "") {
  const seen = new WeakSet()
  // Restored copies produced for frozen containers, so a frozen object referenced
  // more than once is restored everywhere instead of only at its first position.
  const copies = new WeakMap()
  const collect = (field) =>
    typeof onRestore === "function" ? (restored) => onRestore({ ...restored, field }) : undefined

  const walk = (node, nodePath) => {
    if (!node || typeof node !== "object") return node
    if (seen.has(node)) return copies.get(node) ?? node
    seen.add(node)

    // A revoked Proxy throws on `Array.isArray` (and on most introspection), so
    // every probe is guarded: a hostile argument must not fail the whole tool call.
    let isArray = false
    try {
      isArray = Array.isArray(node)
    } catch {
      copies.set(node, node)
      return node
    }

    let out = node
    // Spread for arrays/plain objects; `Object.create(proto)` for anything else
    // so a frozen class instance keeps its prototype (and therefore its methods)
    // when it has to be copied. `slice` is avoided: it honours `Symbol.species`.
    const copy = () => {
      if (isArray) return (out = copyArray(node))
      const proto = Object.getPrototypeOf(node)
      if (proto === Object.prototype || proto === null) return (out = { ...node })
      const created = Object.create(proto)
      return (out = Object.assign(created, node))
    }
    const set = (key, value) => {
      if (out !== node) {
        out[key] = value
        return
      }
      try {
        node[key] = value
      } catch {
        copy()[key] = value
      }
    }

    const visit = (key, child, path) => {
      const next = typeof child === "string" ? restoreText(child, session, collect(path)) : walk(child, path)
      if (next !== child) set(key, next)
    }

    if (isArray) {
      for (let i = 0; i < node.length; i++) {
        const v = node[i]
        const path = indexPath(nodePath, i)
        if (typeof v === "string" || (v && typeof v === "object")) visit(i, v, path)
      }
      copies.set(node, out)
      return out
    }

    // A tool may hand a class instance to `execute.before`; its own enumerable
    // fields can hold a placeholder, and skipping the walk would run the tool on
    // the placeholder instead of the real value. `Object.keys` on a Date/Map/Set
    // is empty, so nothing else changes shape.
    let keys
    try {
      keys = Object.keys(node)
    } catch {
      copies.set(node, node)
      return node
    }

    for (const key of keys) {
      let v
      try {
        v = node[key]
      } catch {
        // A getter that throws is not ours to evaluate; leave it untouched.
        continue
      }
      const path = childPath(nodePath, key)
      if (typeof v === "string" || (v && typeof v === "object")) visit(key, v, path)
    }

    // Keys are restored last: the value walk may have produced a copy, and the
    // rename has to land in whichever container is current. `maskKeys` masked a
    // key that carried a secret, so a tool would otherwise receive a placeholder
    // as an argument name.
    out = restoreKeys(out, session, onRestore, nodePath)

    copies.set(node, out)
    return out
  }

  return walk(value, pathPrefix)
}

/**
 * Deep-walk an object and replace sensitive content in every string with
 * placeholders (in place).
 * - Only walks Array / PlainObject
 * - Uses a WeakSet to avoid blowing the stack on cyclic references
 * @param {unknown} value
 * @param {{ keywords: Array<{value:string,category:string}>, regex: Array<{pattern:string,flags:string,category:string}>, exclude: Array<RegExp> }} patterns
 * @param {{ getOrCreatePlaceholder(original: string, category: string): string }} session
 * @param {(match: { category: string, placeholder: string, start: number, end: number, field: string, original: string }) => void} [onMatch] optional match collector (for DEBUG logging)
 * @param {string} [pathPrefix] label prepended to every reported field path
 */
export function redactDeep(value, patterns, session, onMatch, pathPrefix = "", ignore) {
  const seen = new WeakSet()
  // Masked copies produced for containers that reject a key rename. Tracked so a
  // container referenced twice (a shared config object in tool args) is masked at
  // its second position too, instead of handing the original back.
  const copies = new WeakMap()
  const collect = (field) =>
    typeof onMatch === "function" ? (match) => onMatch({ ...match, field }) : undefined

  const walk = (node, nodePath) => {
    if (!node || typeof node !== "object") return node
    if (seen.has(node)) return copies.get(node) ?? node
    seen.add(node)

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const v = node[i]
        const path = indexPath(nodePath, i)
        if (typeof v === "string") {
          node[i] = redactText(v, patterns, session, collect(path)).text
        } else if (v && typeof v === "object") {
          // A nested container may come back as a masked copy (a sealed or frozen
          // one rejects a key rename), so the result must be written back;
          // discarding it would leave the original secret in place.
          const next = walk(v, path)
          if (next !== v) node[i] = next
        }
      }
      return node
    }

    if (!isPlainObject(node)) return node

    for (const key of Object.keys(node)) {
      const v = node[key]
      const path = childPath(nodePath, key)
      // A field the caller protects (protocol identity reached through a
      // back-reference to the request root) is neither masked nor renamed.
      if (typeof ignore === "function" && ignore(node, key, v)) continue
      if (typeof v === "string") {
        node[key] = redactText(v, patterns, session, collect(path)).text
      } else if (v && typeof v === "object") {
        const next = walk(v, path)
        if (next !== v) node[key] = next
      }
    }

    // A secret can be an object *key* as well as a value (`args["<customer
    // id>"]`). The walk above only rewrites values, so keys are masked last.
    // `maskKeys` deletes and re-assigns, which a plain writable object accepts;
    // if a hostile container rejects it, the copy it returns is propagated.
    const out = maskKeys(
      node,
      patterns,
      session,
      collect,
      nodePath,
      typeof ignore === "function" ? (key, item) => ignore(node, key, item) : undefined,
    )
    if (out !== node) copies.set(node, out)
    return out
  }

  const masked = walk(value, pathPrefix)
  // A cycle through a copied container still points at the original, which keeps
  // the plaintext key. Rewrite those back-references once the whole graph has
  // been walked (a copy may only be produced after the reference was visited).
  return relinkCopies(masked, copies)
}
