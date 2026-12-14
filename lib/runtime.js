/**
 * Per-agent MCP disclosure state for DSH 0.3.0+.
 *
 * Tool declarations are provider-owned: an assembly waterfall cannot remove
 * tool schemas from the request. The supported mechanism is `tools.restrict()`,
 * which applies an agent-scoped deny mask to inherited global tools while
 * leaving agent-scoped registrations untouched, paired with `tools.getAll()`
 * to snapshot visible definitions from the selected root registry.
 *
 * The proxy must both hide MCP tools and keep calling them through `mcp_call`.
 * This module therefore keeps a snapshot of the MCP definitions while the mask
 * is temporarily lifted, and exposes two short operations:
 *
 * - `catalog` feeds discovery calls without touching the restricted agent view;
 * - `withVisible()` lifts only this proxy's mask for a nested registry call and
 *   restores it in `finally`.
 *
 * The nested call is exclusive (`mcp_call` is not concurrency-safe), so the
 * short visibility window cannot overlap another model call from the same
 * agent. A `tools/change` listener refreshes the snapshot for dynamic MCP
 * server/tool registration, disconnection, and prefix changes.
 *
 * @module @lolkda/dsh-mcp-proxy/runtime
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import { isMcpName } from './catalog.js'

/** Marks a tool execution that originated inside `mcp_call`. */
const nestedDispatch = new AsyncLocalStorage()

/**
 * Create a synchronous reentrancy gate shared by every runtime of one plugin.
 *
 * `tools/change` carries no origin, so a `tools.restrict()` write notifies every
 * agent-scoped listener, including listeners owned by this plugin. A per-runtime
 * guard only suppresses the writer's own echo; other Agent runtimes still
 * refresh their masks and emit more changes, which can amplify one event into a
 * synchronous storm. A shared depth lets the whole plugin ignore its own
 * restriction writes while still reacting to external registry changes.
 * @returns {{active: boolean, run: (operation: () => unknown) => unknown}} gate.
 */
export function createToolsChangeGate() {
  let depth = 0
  return {
    get active() {
      return depth > 0
    },
    run(operation) {
      depth += 1
      try {
        return operation()
      } finally {
        depth -= 1
      }
    },
  }
}

/**
 * Whether the current asynchronous execution is an `mcp_call` nested dispatch.
 * Guards run synchronously inside the nested `tools.execute()` call, so the
 * async-local marker is preserved without exposing a forgeable execution token.
 * @returns {boolean} whether this is a proxy-owned nested call.
 */
export function isNestedDispatch() {
  return nestedDispatch.getStore() === true
}

/**
 * Project one full tool definition onto the model-facing schema fields used by
 * the discovery tools.
 * @param {object} definition - registered tool definition.
 * @returns {{name: string, description: string, parameters: object}} schema.
 */
function schemaOf(definition) {
  return {
    name: definition.name,
    description: typeof definition.description === 'string' ? definition.description : '',
    parameters: definition.parameters ?? { type: 'object', additionalProperties: true },
  }
}

/**
 * Create the disclosure state for one agent.
 * @param {object} options - runtime options.
 * @param {object} options.tools - agent-scoped tool registry.
 * @param {object} options.agent - owning agent.
 * @param {{prefix: string}} options.options - live plugin options.
 * @param {(level: string, message: string) => void} options.log - diagnostic logger.
 * @param {() => void} [options.onChange] - called after the MCP snapshot changes.
 * @param {{active: boolean, run: (operation: () => unknown) => unknown}} [changeGate] - gate shared by all runtimes of this plugin.
 * @returns {object} per-agent runtime.
 */
export function createMcpRuntime({
  tools,
  agent,
  options,
  log,
  onChange,
  changeGate = createToolsChangeGate(),
}) {
  /** All currently registered MCP definitions known to this agent. */
  const definitions = new Map()
  /** Disposers for the deny masks this proxy installed. */
  let restrictions = []
  /** >0 while this proxy has temporarily lifted its own masks. */
  let visibleDepth = 0
  /** A real registry change happened while the snapshot was being refreshed. */
  let pending = false
  let refreshing = false
  let disposed = false

  /** Discovery tools read this snapshot instead of the restricted agent view. */
  const catalog = {
    schemas(_scope) {
      return [...definitions.values()].map(schemaOf)
    },
  }

  /**
   * Read all definitions visible to this agent. The caller must have lifted this
   * proxy's own masks; other plugins' restrictions remain in force.
   *
   * When an agent-scoped root registry (for example a first-turn zero-tool
   * filter) temporarily masks every tool to an empty list, fall back to the
   * unscoped root (`tools.getAll()`) so inherited MCP tools keep their deny
   * masks and proxy tools instead of being misclassified as disconnected.
   * @returns {object[]} registered definitions.
   */
  function readDefinitions() {
    try {
      if (typeof tools.getAll === 'function') {
        const list = tools.getAll(agent)
        if (Array.isArray(list)) {
          if (list.length > 0) return list
          try {
            const globalList = tools.getAll()
            if (Array.isArray(globalList) && globalList.length > 0) return globalList
          } catch {
            /* unscoped root may be absent in standalone harnesses */
          }
          return list
        }
      }
      if (typeof tools.definitions === 'function') {
        const list = tools.definitions(agent)
        if (Array.isArray(list)) return list
      }
      const schemas = typeof tools.schemas === 'function' ? tools.schemas(agent) : []
      if (!Array.isArray(schemas)) return []
      return schemas.map((schema) => {
        try {
          return tools.get?.(schema.name, agent) ?? schema
        } catch {
          return schema
        }
      })
    } catch (error) {
      log('warn', `mcp-proxy: could not read agent tools: ${String(error?.message ?? error)}`)
      return []
    }
  }

  /** Drop every deny mask installed by this proxy. */
  function disposeRestrictions() {
    changeGate.run(() => {
      for (const dispose of restrictions.splice(0)) {
        try {
          dispose?.()
        } catch {
          /* registry teardown must not fail the proxy */
        }
      }
    })
  }

  /** Install one deny mask covering every currently known MCP tool. */
  function applyRestrictions() {
    const names = [...definitions.keys()].filter((name) => isMcpName(name, options.prefix))
    if (names.length === 0) return

    changeGate.run(() => {
      try {
        const dispose = tools.restrict({ deny: names })
        if (typeof dispose === 'function') restrictions.push(dispose)
        return
      } catch {
        // A preset- or agent-scoped MCP tool is outside `restrict()`'s mask.
        // Fall back per name so every inherited tool that can be hidden is.
      }
      for (const name of names) {
        try {
          const dispose = tools.restrict({ deny: [name] })
          if (typeof dispose === 'function') restrictions.push(dispose)
        } catch {
          /* Agent-scoped registrations are intentionally exempt from masks. */
        }
      }
    })
  }

  /** Lift this proxy's deny masks; nested calls restore them in `finally`. */
  function unlock() {
    if (visibleDepth++ === 0) disposeRestrictions()
  }

  /** Restore this proxy's deny masks after a visibility window. */
  function relock() {
    try {
      if (visibleDepth === 1) applyRestrictions()
    } finally {
      visibleDepth -= 1
    }
    if (visibleDepth === 0 && pending && !disposed) {
      pending = false
      refresh()
    }
  }

  /**
   * Rebuild the MCP snapshot from the current unrestricted registry view.
   * This runs synchronously; the temporary visibility window is not observable
   * by a model step because no assembly can start during a tool execution.
   * @returns {void}
   */
  function refresh() {
    if (disposed) return
    if (visibleDepth > 0 || refreshing) {
      pending = true
      return
    }

    refreshing = true
    try {
      unlock()
      try {
        const next = new Map()
        for (const definition of readDefinitions()) {
          if (isMcpName(definition?.name, options.prefix)) next.set(definition.name, definition)
        }
        definitions.clear()
        for (const [name, definition] of next) definitions.set(name, definition)
      } finally {
        relock()
      }
      onChange?.()
    } catch (error) {
      log('warn', `mcp-proxy: could not refresh MCP tools: ${String(error?.message ?? error)}`)
    } finally {
      refreshing = false
    }

    if (pending && !disposed) {
      pending = false
      refresh()
    }
  }

  /** Handle one registry change without reacting to this proxy's own masks. */
  function handleToolsChange() {
    if (disposed || changeGate.active || refreshing) return
    if (visibleDepth > 0) {
      pending = true
      return
    }
    refresh()
  }

  /**
   * Run one operation while this proxy's masks are lifted. Used only by
   * `mcp_call`; the outer tool is exclusive, so no sibling model call can race.
   * @param {() => Promise<unknown> | unknown} operation - operation to run.
   * @returns {Promise<unknown>} operation result.
   */
  async function withVisible(operation) {
    unlock()
    try {
      return await operation()
    } finally {
      relock()
    }
  }

  /**
   * Run one operation in the proxy-owned nested dispatch context.
   * @param {() => Promise<unknown> | unknown} operation - operation to run.
   * @returns {Promise<unknown>} operation result.
   */
  function withNested(operation) {
    return nestedDispatch.run(true, operation)
  }

  return {
    catalog,
    refresh,
    handleToolsChange,
    withVisible,
    withNested,
    /** @returns {boolean} whether any MCP tool is currently registered. */
    hasTools: () => definitions.size > 0,
    /** @param {string} name - exact MCP tool name. @returns {object | undefined} definition. */
    get: (name) => definitions.get(name),
    /** @returns {object[]} current MCP schemas. */
    schemas: () => catalog.schemas(agent),
    dispose() {
      disposed = true
      disposeRestrictions()
      definitions.clear()
    },
  }
}
