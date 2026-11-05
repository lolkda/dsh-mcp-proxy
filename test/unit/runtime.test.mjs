import assert from 'node:assert/strict'
import test from 'node:test'

import { createMcpRuntime, isNestedDispatch } from '../../lib/runtime.js'

/**
 * Create a minimal registry with the 0.2.2 restriction surface.
 * @param {object[]} initial - registered definitions.
 * @returns {object} fake registry.
 */
function createTools(initial) {
  const definitions = new Map(initial.map((definition) => [definition.name, definition]))
  const denied = new Set()
  return {
    definitions() {
      return [...definitions.values()]
    },
    schemas() {
      return [...definitions.values()]
        .filter((definition) => !denied.has(definition.name))
        .map(({ name, description, parameters }) => ({ name, description, parameters }))
    },
    get(name) {
      return denied.has(name) ? undefined : definitions.get(name)
    },
    restrict(filter) {
      const names = filter?.deny ?? []
      for (const name of names) {
        if (!definitions.has(name)) throw new Error(`unknown tool ${name}`)
        denied.add(name)
      }
      return () => {
        for (const name of names) denied.delete(name)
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
