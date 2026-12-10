import { spawn } from 'node:child_process'
import type { McpToolDescriptor } from '../../db/schema.js'
import { assertSafeHttpUrl, readTextWithLimit, safeFetch } from '../../security/net.js'

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024
const MCP_SECRET_REF_RE = /^MCP_SECRET_[A-Z0-9_]+$/
const SCRUBBED_STDIO_ENV_KEYS = ['PATH', 'LANG', 'HOME', 'SystemRoot', 'COMSPEC', 'ComSpec', 'PATHEXT', 'LC_ALL'] as const

export interface McpServerTarget {
  id: string
  name: string
  transport: 'stdio' | 'streamable_http' | 'sse'
  endpointOrCmd: string
  args: string[]
  envRefs: Record<string, string>
  defaultToolPolicy?: string
}

export interface McpClientOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

interface JsonRpcResponse {
  jsonrpc?: string
  id?: string | number
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

export function resolveEnvRefs(envRefs: Record<string, string>, hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [targetKey, sourceRef] of Object.entries(envRefs ?? {})) {
    if (!MCP_SECRET_REF_RE.test(sourceRef)) {
      throw new Error(`invalid MCP envRef "${sourceRef}": must match MCP_SECRET_[A-Z0-9_]+`)
    }
    const value = hostEnv[sourceRef]
    if (value !== undefined) out[targetKey] = value
  }
  return out
}

function buildScrubbedStdioEnv(hostEnv: NodeJS.ProcessEnv, resolvedEnv: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {}
  for (const key of SCRUBBED_STDIO_ENV_KEYS) {
    const val = hostEnv[key]
    if (val !== undefined) base[key] = val
  }
  return { ...base, ...resolvedEnv }
}

function parseSseOrJson(text: string): JsonRpcResponse {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('empty MCP response')
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as JsonRpcResponse
  }
  // Parse Server-Sent Events `data:` frames (Streamable HTTP / SSE MCP servers).
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  for (let i = dataLines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(dataLines[i]!) as JsonRpcResponse
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // try previous frame
    }
  }
  throw new Error(`unable to parse MCP response: ${trimmed.slice(0, 200)}`)
}

/**
 * Lightweight MCP (Model Context Protocol) JSON-RPC 2.0 client supporting
 * Streamable HTTP / SSE endpoints and local stdio MCP server processes.
 */
export class McpClient {
  private readonly fetchImpl: typeof fetch
  private readonly customFetch: boolean
  private readonly timeoutMs: number
  private readonly hostEnv: NodeJS.ProcessEnv

  constructor(options: McpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.customFetch = Boolean(options.fetchImpl)
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.hostEnv = options.env ?? process.env
  }

  async discoverTools(server: McpServerTarget, signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const result = await this.rpc(server, 'tools/list', {}, signal)
    const rawTools = (result as { tools?: unknown[] } | null)?.tools
    if (!Array.isArray(rawTools)) return []
    const descriptors: McpToolDescriptor[] = []
    for (const item of rawTools) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      if (typeof record.name !== 'string' || !record.name.trim()) continue
      descriptors.push({
        name: record.name.trim(),
        ...(typeof record.description === 'string' ? { description: record.description } : {}),
        ...(record.inputSchema && typeof record.inputSchema === 'object'
          ? { inputSchema: record.inputSchema as Record<string, unknown> }
          : {}),
      })
    }
    return descriptors
  }

  async callTool(
    server: McpServerTarget,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.rpc(server, 'tools/call', { name: toolName, arguments: args }, signal)
  }

  private async rpc(
    server: McpServerTarget,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (server.transport === 'stdio') {
      return this.rpcStdio(server, method, params, signal)
    }
    return this.rpcHttp(server, method, params, signal)
  }

  private async rpcHttp(
    server: McpServerTarget,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await assertSafeHttpUrl(server.endpointOrCmd, { skipDnsLookup: this.customFetch })
    const resolvedEnv = resolveEnvRefs(server.envRefs, this.hostEnv)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    for (const [key, value] of Object.entries(resolvedEnv)) {
      if (key.toLowerCase() === 'authorization') {
        headers.authorization = value
      } else if (key.toUpperCase().startsWith('HEADER_')) {
        headers[key.slice(7).replace(/_/g, '-').toLowerCase()] = value
      }
    }

    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const initRes = await safeFetch(
        server.endpointOrCmd,
        {
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'superagent-platform', version: '0.2.0' },
            },
          }),
          signal: controller.signal,
        },
        { skipDnsLookup: this.customFetch },
      )
      const sessionId = initRes.headers.get('mcp-session-id')
      if (sessionId) headers['mcp-session-id'] = sessionId
      // Consume init response body without failing if server ignores initialize.
      await readTextWithLimit(initRes, MAX_MCP_BODY_BYTES).catch(() => {})

      const callRes = await safeFetch(
        server.endpointOrCmd,
        {
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
          signal: controller.signal,
        },
        { skipDnsLookup: this.customFetch },
      )
      const bodyText = await readTextWithLimit(callRes, MAX_MCP_BODY_BYTES)
      if (!callRes.ok) {
        throw new Error(`MCP HTTP ${callRes.status}: ${bodyText.slice(0, 300)}`)
      }
      const parsed = parseSseOrJson(bodyText)
      if (parsed.error) {
        throw new Error(`MCP error (${parsed.error.code ?? -1}): ${parsed.error.message ?? 'unknown'}`)
      }
      return parsed.result ?? {}
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async rpcStdio(
    server: McpServerTarget,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const resolvedEnv = resolveEnvRefs(server.envRefs, this.hostEnv)
    return new Promise((resolve, reject) => {
      const child = spawn(server.endpointOrCmd, server.args ?? [], {
        env: buildScrubbedStdioEnv(this.hostEnv, resolvedEnv),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let buffer = ''
      let stderr = ''
      let settled = false
      let initialized = false
      let killTimer: ReturnType<typeof setTimeout> | null = null

      const terminateChild = () => {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        if (killTimer === null) {
          killTimer = setTimeout(() => {
            if (!child.killed) {
              try {
                child.kill('SIGKILL')
              } catch {
                // ignore
              }
            }
          }, 2000)
          killTimer.unref()
        }
      }

      const finish = (err: Error | null, value?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        terminateChild()
        if (err) reject(err)
        else resolve(value)
      }

      const onAbort = () => finish(new Error('MCP stdio request aborted'))
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const timer = setTimeout(() => {
        finish(new Error(`MCP stdio timed out after ${this.timeoutMs}ms${stderr ? `: ${stderr.slice(0, 200)}` : ''}`))
      }, this.timeoutMs)

      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
        if (Buffer.byteLength(stderr) > MAX_MCP_BODY_BYTES) {
          finish(new Error('MCP stdio stderr exceeded 4MB limit'))
        }
      })

      child.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        if (Buffer.byteLength(buffer) > MAX_MCP_BODY_BYTES) {
          finish(new Error('MCP stdio stdout exceeded 4MB limit'))
          return
        }
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) continue
          try {
            const msg = JSON.parse(trimmed) as JsonRpcResponse
            if (msg.id === 1 && !initialized) {
              initialized = true
              if (msg.error) {
                finish(new Error(`MCP initialize failed (${msg.error.code ?? -1}): ${msg.error.message ?? 'unknown'}`))
                return
              }
              const notifPayload = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
              const callPayload = JSON.stringify({ jsonrpc: '2.0', id: 2, method, params })
              child.stdin?.write(`${notifPayload}\n${callPayload}\n`)
              continue
            }
            if (msg.id === 2) {
              if (msg.error) {
                finish(new Error(`MCP error (${msg.error.code ?? -1}): ${msg.error.message ?? 'unknown'}`))
              } else {
                finish(null, msg.result ?? {})
              }
              return
            }
          } catch {
            // ignore non-JSON stdout lines
          }
        }
      })

      child.on('error', (error) => finish(error))
      child.on('close', (code) => {
        if (killTimer !== null) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (!settled) {
          finish(new Error(`MCP stdio exited with code ${code}${stderr ? `: ${stderr.slice(0, 200)}` : ''}`))
        }
      })

      const initPayload = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'superagent-platform', version: '0.2.0' },
        },
      })
      child.stdin?.write(`${initPayload}\n`)
    })
  }
}

export function mcpQualifiedToolName(serverName: string, toolName: string): string {
  const safeServer = serverName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_')
  return `mcp:${safeServer}:${toolName}`
}
