import assert from 'node:assert/strict'
import test from 'node:test'

import { createMcpRuntime, createToolsChangeGate, isNestedDispatch } from '../../lib/runtime.js'

/**
 * Create a minimal registry with the 0.3.0 root-registry restriction surface.
 * @param {object[]} initial - registered definitions.
 * @param {() => void} [onMutation] - called synchronously after a restriction changes.
 * @returns {object} fake registry.
 */
function createTools(initial, onMutation = () => {}) {
  const definitions = new Map(initial.map((definition) => [definition.name, definition]))
  const denied = new Set()
  return {
    getAll() {
      return [...definitions.values()].filter((definition) => !denied.has(definition.name))
    },
    get(name) {
      return denied.has(name) ? undefined : definitions.get(name)
    },
    restrict(filter) {
      const names = filter?.deny ?? []
      for (const name of names) {
        denied.add(name)
      }
      onMutation()
      return () => {
        for (const name of names) denied.delete(name)
        onMutation()
      }
    },
    add(definition) {
      definitions.set(definition.name, definition)
    },
    remove(name) {
      definitions.delete(name)
    },
    denied,
  }
}

/** @returns {object} one MCP tool definition. */
function mcpEcho() {
  return {
    name: 'mcp__alpha__echo',
    description: 'Echo text back.',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  }
}

/** @returns {object} one standard tool definition. */
function readTool() {
  return {
    name: 'read',
    description: 'Read a file.',
    parameters: { type: 'object' },
  }
}

test('runtime hides MCP from the agent view but keeps a callable discovery snapshot', async () => {
  const tools = createTools([mcpEcho(), readTool()])
  let changes = 0
  const runtime = createMcpRuntime({
    tools,
    agent: { id: 'agent-1' },
    options: { prefix: 'mcp__' },
    log() {},
    onChange() { changes += 1 },
  })

  runtime.refresh()
  assert.equal(runtime.hasTools(), true)
  assert.deepEqual(runtime.schemas().map((schema) => schema.name), ['mcp__alpha__echo'])
  assert.equal(tools.denied.has('mcp__alpha__echo'), true)
  assert.equal(tools.get('mcp__alpha__echo'), undefined)
  assert.equal(tools.get('read')?.name, 'read')
  assert.equal(changes, 1)

  const result = await runtime.withVisible(() => tools.get('mcp__alpha__echo')?.name)
  assert.equal(result, 'mcp__alpha__echo')
  assert.equal(tools.denied.has('mcp__alpha__echo'), true)
})

test('runtime refreshes its snapshot when MCP tools are added or removed', () => {
  const tools = createTools([mcpEcho()])
  const runtime = createMcpRuntime({
    tools,
    agent: { id: 'agent-1' },
    options: { prefix: 'mcp__' },
    log() {},
  })

  runtime.refresh()
  tools.add({
    name: 'mcp__beta__add',
    description: 'Add numbers.',
    parameters: { type: 'object' },
  })
  runtime.handleToolsChange()
  assert.deepEqual(runtime.schemas().map((schema) => schema.name).sort(), [
    'mcp__alpha__echo',
    'mcp__beta__add',
  ])
  assert.equal(tools.denied.size, 2)

  tools.remove('mcp__alpha__echo')
  runtime.handleToolsChange()
  assert.deepEqual(runtime.schemas().map((schema) => schema.name), ['mcp__beta__add'])
  assert.equal(tools.denied.has('mcp__alpha__echo'), false)

  runtime.dispose()
  assert.equal(tools.denied.size, 0)
  assert.equal(runtime.hasTools(), false)
})

test('nested dispatch marker is scoped to the calling async chain', async () => {
  assert.equal(isNestedDispatch(), false)
  const runtime = createMcpRuntime({
    tools: createTools([]),
    agent: { id: 'agent-1' },
    options: { prefix: 'mcp__' },
    log() {},
  })
  assert.equal(await runtime.withNested(async () => isNestedDispatch()), true)
  assert.equal(isNestedDispatch(), false)
})

test('a shared change gate suppresses cross-agent restriction echoes', () => {
  const gate = createToolsChangeGate()
  const runtimes = []
  let refreshes = 0

  const addRuntime = () => {
    const tools = createTools([mcpEcho(), readTool()], () => {
      for (const runtime of [...runtimes]) runtime.handleToolsChange()
    })
    const runtime = createMcpRuntime({
      tools,
      agent: { id: `agent-${runtimes.length}` },
      options: { prefix: 'mcp__' },
      log() {},
      changeGate: gate,
      onChange() { refreshes += 1 },
    })
    runtimes.push(runtime)
    runtime.refresh()
    return runtime
  }

  for (let index = 0; index < 6; index += 1) addRuntime()

  assert.equal(refreshes, 6)
  for (const runtime of runtimes) {
    assert.equal(runtime.hasTools(), true)
    assert.deepEqual(runtime.schemas().map((schema) => schema.name), ['mcp__alpha__echo'])
  }
})

test('runtime preserves MCP masks when an agent-scoped root temporarily masks all tools to empty', () => {
  const definitions = new Map([
    ['mcp__alpha__echo', mcpEcho()],
    ['read', readTool()],
  ])
  const denied = new Set()
  let zeroToolTurn = false
  const tools = {
    getAll(scope) {
      if (scope !== undefined && zeroToolTurn) return []
      return [...definitions.values()].filter((definition) => scope === undefined || !denied.has(definition.name))
    },
    get(name, scope) {
      if (scope !== undefined && (zeroToolTurn || denied.has(name))) return undefined
      return definitions.get(name)
    },
    restrict(filter) {
      const names = filter?.deny ?? []
      for (const name of names) denied.add(name)
      return () => {
        for (const name of names) denied.delete(name)
      }
    },
  }

  const runtime = createMcpRuntime({
    tools,
    agent: { id: 'agent-zero-turn' },
    options: { prefix: 'mcp__' },
    log() {},
  })

  runtime.refresh()
  assert.equal(runtime.hasTools(), true)
  assert.equal(denied.has('mcp__alpha__echo'), true)

  // Simulate an agent-scoped setRoot() turning all tools off during turn 1.
  zeroToolTurn = true
  runtime.handleToolsChange()
  assert.equal(runtime.hasTools(), true)
  assert.equal(denied.has('mcp__alpha__echo'), true)

  // When turn 2 re-opens the filter (even without a second tools/change), MCP stays hidden.
  zeroToolTurn = false
  assert.deepEqual(tools.getAll({ id: 'agent-zero-turn' }).map((d) => d.name), ['read'])
})
