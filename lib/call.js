/**
 * One guarded MCP invocation through the public tool registry.
 *
 * The MCP tool is still registered; this module never mutates or bypasses the
 * registry pipeline. It marks the call as a nested dispatch with both the
 * caller's opaque `parent` token and a proxy-only async-local context, which
 * lets the guard distinguish an agent's direct `mcp__*` call from one made by
 * `mcp_call`.
 *
 * @module @lolkda/dsh-mcp-proxy/call
 */

import { isMcpName } from './catalog.js'

/** Monotonic local suffix; it only has to be unique within this process. */
let sequence = 0

/**
 * Convert one registry content array into model-readable text.
 * v1 deliberately does not forward image blocks; it reports that they were
 * omitted instead of silently dropping them.
 * @param {unknown} content - registry content blocks.
 * @returns {string} text projection.
 */
function contentToText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block?.type === 'image') {
      parts.push('[image content omitted]')
    }
  }
  return parts.join('\n')
}

/**
 * Build a structured failure without throwing through the tool boundary.
 * @param {string} name - requested tool name.
 * @param {string} message - human-readable reason.
 * @returns {{ok: false, name: string, error: {message: string}}} failure envelope.
 */
function failure(name, message) {
  return {
    ok: false,
    name,
    error: { message },
  }
}

/**
 * Execute one MCP tool as a nested registry call.
 *
 * DSH 0.2.2 changed `tools.execute()` from one `ToolExecutionInput` to a
 * `ToolBatchInput`. The input below carries both shapes so the proxy remains
 * testable against both contracts; the batch API reads `calls`, while older
 * executors read the top-level `callId`/`name`/`arguments` fields.
 *
 * @param {object} options - call options.
 * @param {object} options.tools - tool registry service.
 * @param {object} options.agent - calling agent.
 * @param {object} options.exec - outer `mcp_call` execution.
 * @param {string} options.name - exact MCP tool name.
 * @param {unknown} options.argumentsValue - raw MCP arguments.
 * @param {string} options.prefix - configured MCP prefix.
 * @param {object} [options.runtime] - per-agent disclosure runtime.
 * @returns {Promise<{ok: true, name: string, result: unknown} | {ok: false, name: string, error: {message: string}}>} result envelope.
 */
export async function callMcpTool({ tools, agent, exec, name, argumentsValue, prefix, runtime }) {
  const requested = typeof name === 'string' ? name.trim() : ''
  if (!isMcpName(requested, prefix)) {
    return failure(requested, `Tool names must start with "${prefix}".`)
  }
  if (argumentsValue !== undefined && (argumentsValue === null || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue))) {
    return failure(requested, '`arguments` must be a JSON object.')
  }

  let definition
  try {
    definition = runtime?.get?.(requested) ?? tools?.get?.(requested, agent) ?? tools?.get?.(requested)
  } catch (error) {
    return failure(requested, `Could not resolve the MCP tool: ${String(error?.message ?? error)}`)
  }
  if (definition === undefined) {
    return failure(requested, 'No MCP tool with that exact name is visible. Use mcp_search first.')
  }

  let schema
  try {
    schema = runtime?.schemas?.().find((entry) => entry?.name === requested)
      ?? tools?.schemas?.(agent)?.find((entry) => entry?.name === requested)
  } catch {
    schema = undefined
  }
  if (schema === undefined) {
    schema = {
      name: definition.name,
      description: definition.description ?? '',
      parameters: definition.parameters ?? { type: 'object', additionalProperties: true },
    }
  }

  const signal = exec?.signal ?? new AbortController().signal
  const callId = `${String(exec?.callId ?? 'mcp')}:mcp:${++sequence}`
  const args = argumentsValue ?? {}
  const input = runtime === undefined
    ? {
        // Pre-0.2.2 single-call contract.
        callId,
        ...(exec?.rootCallId === undefined ? {} : { rootCallId: exec.rootCallId }),
        name: requested,
        schema,
        arguments: args,
        ...(agent === undefined ? {} : { agent }),
        ...(exec?.token === undefined ? {} : { parent: exec.token }),
        signal,
      }
    : {
        // DSH 0.2.2 batch contract.
        calls: [{ id: callId, name: requested, arguments: JSON.stringify(args) }],
        ...(agent === undefined ? {} : { agent }),
        signal,
      }

  try {
    const invoke = () => tools.execute(input)
    const outcome = runtime === undefined
      ? await invoke()
      : await runtime.withNested(() => runtime.withVisible(invoke))
    const result = Array.isArray(outcome?.results)
      ? (outcome.results[0]?.result ?? outcome.results[0])
      : outcome
    if (result === undefined) {
      return failure(requested, 'MCP tool execution returned no result.')
    }
    if (result.isError === true) {
      return failure(requested, result.error?.message ?? 'MCP tool execution failed.')
    }
    const value = result.value === undefined
      ? contentToText(result.content)
      : result.value
    return { ok: true, name: requested, result: value }
  } catch (error) {
    return failure(requested, `MCP tool execution failed: ${String(error?.message ?? error)}`)
  }
}
