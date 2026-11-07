import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../../lib/index.js'

/**
 * One global definition shared by every scoped registry.
 * @param {string} name - tool name.
 * @returns {object} tool definition.
 */
function tool(name) {
  return {
    name,
    description: name,
    parameters: { type: 'object', additionalProperties: true },
  }
}

/**
 * Build one agent-scoped registry over shared global definitions.
 * @param {Map<string, object>} global - definitions visible to every agent.
 * @param {() => void} emit - synchronous tools/change notification.
 * @returns {object} registry fixture.
 */
function createScopedTools(global, emit) {
  const own = new Map()
  const denied = new Set()

  const all = () => [...global.values(), ...own.values()]

  return {
    definitions() {
      return all()
    },
    schemas() {
      return all()
        .filter((definition) => !denied.has(definition.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }))
    },
    get(name) {
      return denied.has(name) ? undefined : (own.get(name) ?? global.get(name))
    },
    register(definition) {
      if (global.has(definition.name) || own.has(definition.name)) {
        throw new Error(`duplicate tool: ${definition.name}`)
      }
      own.set(definition.name, definition)
      emit()
      return () => {
        own.delete(definition.name)
        emit()
      }
    },
    restrict(filter) {
      const names = filter?.deny ?? []
      for (const name of names) {
        if (!global.has(name)) throw new Error(`unknown tool: ${name}`)
        denied.add(name)
      }
      emit()
      return () => {
        for (const name of names) denied.delete(name)
        emit()
      }
    },
    guard() {
      return () => {}
    },
    async execute() {
      return { results: [{ result: { isError: false, value: {} } }] }
    },
  }
}

/**
 * Create one fake host and agent factory sharing a tools/change bus.
 * @param {object[]} initial - global tool definitions.
 * @returns {object} harness.
 */
function createHarness(initial) {
  const global = new Map(initial.map((definition) => [definition.name, definition]))
  const hostListeners = new Map()
  const changeListeners = new Set()
  let changes = 0

  const emitChange = () => {
    changes += 1
    if (changes > 2000) {
      // Stop a regressed implementation from monopolizing the test process;
      // the assertion afterwards reports the actual event count.
      changeListeners.clear()
      return
    }
    for (const listener of [...changeListeners]) listener()
  }

  const top = {
    logger: { info() {}, warn() {} },
    on(event, listener) {
      const bucket = event === 'tools/change' ? changeListeners : (hostListeners.get(event) ?? new Set())
      bucket.add(listener)
      if (event !== 'tools/change') hostListeners.set(event, bucket)
      return () => bucket.delete(listener)
    },
    effect(callback) {
      return callback()
    },
    get() {
      return undefined
    },
  }

  /**
   * Create one agent scope.
   * @param {string} id - agent id.
   * @returns {object} agent fixture.
   */
  function agent(id) {
    const tools = createScopedTools(global, emitChange)
    const listeners = new Map()
    return {
      id,
      ctx: {
        tools,
        systemPrompt: {
          section() {
            return () => {}
          },
        },
        on(event, listener) {
          if (event === 'tools/change') {
            changeListeners.add(listener)
            return () => changeListeners.delete(listener)
          }
          const bucket = listeners.get(event) ?? new Set()
          bucket.add(listener)
          listeners.set(event, bucket)
          return () => bucket.delete(listener)
        },
      },
    }
  }

  return {
    top,
    agent,
    emit(event, payload) {
      for (const listener of [...(hostListeners.get(event) ?? [])]) listener(payload)
    },
    get changes() {
      return changes
    },
  }
}

test('many agent scopes do not amplify tools/change into a refresh storm', () => {
  const harness = createHarness([
    tool('mcp__alpha__echo'),
    tool('mcp__beta__add'),
    tool('read'),
  ])
  apply(harness.top, { prefix: 'mcp__' })

  for (let index = 0; index < 10; index += 1) {
    harness.emit('agent/created', { agent: harness.agent(`storm-agent-${index}`) })
  }

  assert.ok(harness.changes < 200, `expected a bounded number of change events, observed ${harness.changes}`)
})
