import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../../lib/index.js'
import { loadDsh } from './dsh-resolver.mjs'

const { Context } = await loadDsh('@deepseek-ai/cordis')
const { createScope } = await loadDsh('@deepseek-ai/dsh-scope')
const { default: SessionData } = await loadDsh('@deepseek-ai/dsh-session-data-persisted')
const { default: SessionProjections } = await loadDsh('@deepseek-ai/dsh-session-projection')
const { default: SystemPrompt } = await loadDsh('@deepseek-ai/dsh-system-prompt')
const { default: ToolRuntime } = await loadDsh('@deepseek-ai/dsh-tools')
const nativeRegistry = await loadDsh('@deepseek-ai/dsh-tool-registry-native')

/**
 * Build a plain registry definition with a JSON Schema.
 * @param {string} name - tool name.
 * @param {string} description - description.
 * @param {object} parameters - JSON Schema.
 * @param {(args: object) => unknown} execute - body.
 * @returns {object} tool definition.
 */
function tool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    execute: async (args) => execute(args),
  }
}

/**
 * Register tools inside one context so the registration lands in that scope.
 * @param {object} ctx - context with a tools service.
 * @param {object[]} definitions - definitions.
 * @returns {Promise<Array<() => void>>} registration disposers.
 */
function registerIn(ctx, definitions) {
  return new Promise((resolve, reject) => {
    try {
      ctx.inject(['tools'], (injected) => {
        try {
          const disposers = []
          for (const definition of definitions) {
            const dispose = injected.tools.register(definition)
            if (typeof dispose === 'function') disposers.push(dispose)
          }
          resolve(disposers)
        } catch (error) {
          reject(error)
        }
      })
    } catch (error) {
      reject(error)
    }
  })
}

/**
 * Compose the real services and one native agent scope.
 * @returns {Promise<{root: object, tools: object, systemPrompt: object, agent: object}>} harness.
 */
async function createHarness() {
  const root = new Context()
  await root.plugin(SessionData, {})
  await root.plugin(SessionProjections, {})
  await root.plugin(SystemPrompt, {})
  await root.plugin(ToolRuntime, {})
  await root.plugin({ name: nativeRegistry.name, apply: nativeRegistry.apply, inject: nativeRegistry.inject }, {})
  const tools = root.get('tools')
  const systemPrompt = root.get('systemPrompt')

  const toolDisposers = await registerIn(root, [
    tool(
      'mcp__fake__echo',
      'Echo text back to the caller.',
      {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      (args) => ({ echo: args.text }),
    ),
    tool('read', 'Read a file.', { type: 'object', additionalProperties: true }, () => ({ ok: true })),
  ])

  systemPrompt.section({ name: 'mcp:fake', order: 3100, text: 'fake MCP server' })
  systemPrompt.section({ name: 'mcp-resource-servers', order: 3101, text: 'MCP resources' })
  systemPrompt.section({ name: 'tool:read', order: 1100, text: 'read tool' })

  const agent = { id: 'verify-agent' }
  const agentScope = createScope(root, agent)
  agent.ctx = agentScope.ctx
  apply(root, { prefix: 'mcp__' })
  root.emit('agent/created', { agent })
  await new Promise((resolve) => setImmediate(resolve))
  return { root, tools, systemPrompt, agent, toolDisposers }
}

/**
 * Execute one model-shaped tool call through the real 0.3.0 batch API.
 * @param {object} tools - tool registry.
 * @param {object} agent - calling agent.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @param {string} callId - call identity.
 * @returns {Promise<object>} the first normalized result.
 */
async function callTool(tools, agent, name, args, callId) {
  const outcome = await tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    agent,
  })
  return outcome.results[0]?.result
}

test('real loader hides MCP, keeps proxy tools, and executes through mcp_call', async () => {
  const { tools, systemPrompt, agent } = await createHarness()
  const assembly = await systemPrompt.assemble({ scope: agent, agent })

  assert.deepEqual(assembly.tools.map((entry) => entry.name).sort(), [
    'mcp_call',
    'mcp_describe',
    'mcp_list',
    'mcp_search',
    'read',
  ])
  const sectionNames = assembly.sections.map((entry) => entry.name)
  assert.ok(sectionNames.includes('mcp-resource-servers'))
  assert.ok(sectionNames.includes('preset:mcp-proxy'))
  assert.ok(sectionNames.includes('tool:read'))
  assert.equal(sectionNames.includes('mcp:fake'), false)

  const direct = await callTool(tools, agent, 'mcp__fake__echo', { text: 'blocked' }, 'direct-call')
  assert.equal(direct.isError, true)
  assert.match(String(direct.error?.message ?? ''), /hidden/)

  const listed = await callTool(tools, agent, 'mcp_list', {}, 'list-call')
  assert.equal(listed.isError, false)
  assert.equal(listed.value.total, 1)
  assert.deepEqual(listed.value.servers, ['fake'])
  assert.equal('tools' in listed.value, false)

  const searched = await callTool(tools, agent, 'mcp_search', { query: 'echo' }, 'search-call')
  assert.equal(searched.isError, false)
  assert.equal(searched.value.total, 1)
  assert.equal(searched.value.tools[0].name, 'mcp__fake__echo')
  assert.equal(searched.value.tools[0].description, 'Echo text back to the caller.')

  const described = await callTool(tools, agent, 'mcp_describe', { name: 'mcp__fake__echo' }, 'describe-call')
  assert.equal(described.isError, false)
  assert.equal(described.value.found, true)
  assert.equal(described.value.parameters.required[0], 'text')

  const called = await callTool(
    tools,
    agent,
    'mcp_call',
    { name: 'mcp__fake__echo', arguments: { text: 'hello' } },
    'proxy-call',
  )
  assert.equal(called.isError, false)
  assert.deepEqual(called.value, {
    ok: true,
    name: 'mcp__fake__echo',
    result: { echo: 'hello' },
  })
})

test('real loader tracks MCP tools appearing and disappearing', async () => {
  const { root, tools, systemPrompt, agent, toolDisposers } = await createHarness()
  const mcpDispose = toolDisposers[0]

  mcpDispose()
  await new Promise((resolve) => setImmediate(resolve))
  let assembly = await systemPrompt.assemble({ scope: agent, agent })
  assert.equal(assembly.tools.some((entry) => entry.name === 'mcp_list'), false)
  assert.equal(tools.get('mcp_list', agent), undefined)
  assert.equal(assembly.sections.some((entry) => entry.name === 'preset:mcp-proxy'), false)

  const lateDisposers = await registerIn(root, [
    tool('mcp__late__ping', 'Ping a late MCP server.', { type: 'object', additionalProperties: true }, () => ({ pong: true })),
  ])
  await new Promise((resolve) => setImmediate(resolve))
  assembly = await systemPrompt.assemble({ scope: agent, agent })
  assert.ok(assembly.tools.some((entry) => entry.name === 'mcp_list'))
  assert.ok(assembly.sections.some((entry) => entry.name === 'preset:mcp-proxy'))

  const listed = await callTool(tools, agent, 'mcp_list', {}, 'late-list')
  assert.equal(listed.isError, false)
  assert.deepEqual(listed.value.servers, ['late'])

  lateDisposers[0]()
  await new Promise((resolve) => setImmediate(resolve))
  assembly = await systemPrompt.assemble({ scope: agent, agent })
  assert.equal(assembly.tools.some((entry) => entry.name === 'mcp_list'), false)
  assert.equal(assembly.sections.some((entry) => entry.name === 'preset:mcp-proxy'), false)
})

test('real loader skips a codemode-shaped agent', async () => {
  const { root, tools } = await createHarness()
  const codeAgent = { id: 'codemode-agent' }
  const codeAgentScope = createScope(root, codeAgent)
  codeAgent.ctx = codeAgentScope.ctx
  await registerIn(codeAgentScope.ctx, [
    tool('code_run', 'Fixture code transport.', { type: 'object', additionalProperties: false, properties: {} }, () => ({ ok: true })),
  ])
  root.emit('agent/created', { agent: codeAgent })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(tools.get('mcp_list', codeAgent), undefined)
  assert.equal(tools.get('mcp_call', codeAgent), undefined)
})

test('many agent scopes share one change gate instead of echoing restrictions', async () => {
  const { root } = await createHarness()
  let changes = 0
  const limit = 2000
  const stop = root.on('tools/change', () => {
    changes += 1
    if (changes > limit) throw new Error(`tools/change storm exceeded ${limit} synchronous events`)
  })

  try {
    for (let index = 0; index < 10; index += 1) {
      const agent = { id: `storm-agent-${index}` }
      const scoped = createScope(root, agent)
      agent.ctx = scoped.ctx
      root.emit('agent/created', { agent })
    }
  } finally {
    stop?.()
  }

  assert.ok(changes < 200, `expected one bounded change batch per Agent, observed ${changes} events`)
})

test('an agent-scoped zero-tool root on turn 1 does not strip MCP restrictions on turn 2', async () => {
  const { tools, systemPrompt, agent } = await createHarness()
  const agentTools = agent.ctx.get('tools')

  let firstTurn = true
  const sources = []
  const filteringRoot = {
    register() { return () => {} },
    include(source) {
      sources.push(source)
      return () => {}
    },
    get(name, scope) {
      if (firstTurn) return undefined
      for (const source of sources) {
        const found = source.get(name, scope)
        if (found !== undefined) return found
      }
      return undefined
    },
    getAll(scope) {
      if (firstTurn) return []
      return sources.flatMap((source) => source.getAll(scope))
    },
  }

  // Installing the zero-tool root triggers tools/change synchronously while getAll(agent) is [].
  agentTools.setRoot(filteringRoot)
  let assembly = await systemPrompt.assemble({ scope: agent, agent })
  assert.deepEqual(assembly.tools, [])

  // Re-opening the filter on turn 2 without emitting another tools/change must still keep MCP hidden.
  firstTurn = false
  assembly = await systemPrompt.assemble({ scope: agent, agent })
  assert.deepEqual(assembly.tools.map((entry) => entry.name).sort(), [
    'mcp_call',
    'mcp_describe',
    'mcp_list',
    'mcp_search',
    'read',
  ])
  assert.ok(assembly.sections.some((entry) => entry.name === 'preset:mcp-proxy'))

  const called = await callTool(
    tools,
    agent,
    'mcp_call',
    { name: 'mcp__fake__echo', arguments: { text: 'turn2-ok' } },
    'turn2-proxy-call',
  )
  assert.equal(called.isError, false)
  assert.deepEqual(called.value, {
    ok: true,
    name: 'mcp__fake__echo',
    result: { echo: 'turn2-ok' },
  })
})
