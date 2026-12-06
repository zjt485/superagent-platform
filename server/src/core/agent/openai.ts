import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { BotModelConfig, McpServerRow } from '../../db/schema.js'
import { McpClient, mcpQualifiedToolName } from '../mcp/client.js'
import type { TurnRuntime, TurnRuntimeInput, TurnRuntimeResult } from './types.js'
import { buildApprovalPreview, evaluateToolPolicy } from './gate.js'

type JsonObject = Record<string, unknown>

interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: ChatToolCall[]
  tool_call_id?: string
}

interface ChatCompletion {
  choices?: { message?: ChatMessage; finish_reason?: string }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
}

export interface OpenAiRuntimeOptions {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxOutputTokens: number
  maxSteps: number
  inputCostPer1M: number
  outputCostPer1M: number
  fetchImpl?: typeof fetch
  toolTimeoutMs?: number
}

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 file inside the workspace. Supports optional 1-indexed start_line and end_line.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          start_line: { type: 'number', description: 'Optional 1-indexed start line (inclusive)' },
          end_line: { type: 'number', description: 'Optional 1-indexed end line (inclusive)' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace exact target text inside an existing UTF-8 workspace file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          target: { type: 'string', description: 'Exact existing text to replace (must match whitespace)' },
          replacement: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match' },
        },
        required: ['path', 'target', 'replacement'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or replace a UTF-8 file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_files',
      description: 'Search text or regex across workspace files, returning relative file paths, line numbers, and matching lines.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Substring or regex pattern to search for' },
          path: { type: 'string', description: 'Optional subdirectory or file relative to workspace, defaults to .' },
          is_regex: { type: 'boolean', description: 'Treat pattern as a regular expression (defaults to false)' },
          max_matches: { type: 'number', description: 'Maximum matches to return (default 40, max 80)' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob_files',
      description: 'Find workspace files matching a glob pattern such as **/*.ts or src/**/*.tsx.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern (*, **, ?), defaults to **/*' },
          path: { type: 'string', description: 'Optional subdirectory relative to workspace, defaults to .' },
          limit: { type: 'number', description: 'Maximum file paths to return (default 100, max 200)' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories inside a workspace directory.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Workspace-relative directory, defaults to .' } },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a local build/test command in the workspace. Never use it to push branches, create PRs, or modify git remotes.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command, run with the workspace as cwd' },
          timeout_ms: { type: 'number', description: 'Optional timeout, max 120000ms' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'handoff',
      description: 'Hand off the next stage of work to another teammate Bot in the same project/room (e.g. @pm, @engineer, @qa).',
      parameters: {
        type: 'object',
        properties: {
          to_bot_slug: { type: 'string', description: 'Target teammate bot slug (without @)' },
          summary: { type: 'string', description: 'Brief handoff summary visible in the room' },
          context: { type: 'string', description: 'Detailed findings, specs, or instructions for the next bot' },
          expected_output: { type: 'string', description: 'What deliverable is expected from the next bot' },
        },
        required: ['to_bot_slug', 'summary', 'context'],
        additionalProperties: false,
      },
    },
  },
] as const

const BROWSER_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'browser_open',
      description: 'Open an HTTP/HTTPS URL in the Bot browser and inspect its title and content excerpt.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'HTTP or HTTPS URL to open' } },
        required: ['url'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_click',
      description: 'Click an element or link on the current page by CSS selector or link text.',
      parameters: {
        type: 'object',
        properties: { selector: { type: 'string', description: 'CSS selector or visible link text' } },
        required: ['selector'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_type',
      description: 'Type text into an input element matched by a CSS selector on the current page.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector for the input element' },
          text: { type: 'string', description: 'Text to fill into the input' },
        },
        required: ['selector', 'text'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_extract',
      description: 'Extract readable text and links from the current browser page or a specific selector.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'Optional CSS selector or HTML tag' },
          max_chars: { type: 'number', description: 'Max characters to return (default 6000)' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_screenshot',
      description: 'Capture a screenshot of the current browser page and attach it as an artifact visible in the Live Inspector.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short caption for the screenshot' },
          full_page: { type: 'boolean', description: 'Whether to capture the full scrollable page' },
        },
        additionalProperties: false,
      },
    },
  },
] as const

interface ResolvedMcpTool {
  server: McpServerRow
  toolName: string
  canonicalName: string
}

function buildToolCatalog(input: TurnRuntimeInput): {
  tools: unknown[]
  mcpIndex: Map<string, ResolvedMcpTool>
} {
  const tools: unknown[] = [...TOOL_DEFINITIONS]
  if (input.browser) {
    tools.push(...BROWSER_TOOL_DEFINITIONS)
  }
  const mcpIndex = new Map<string, ResolvedMcpTool>()
  for (const server of input.mcpServers ?? []) {
    if (!server.enabled) continue
    for (const descriptor of server.cachedTools ?? []) {
      const safeServer = server.name.replace(/[^a-zA-Z0-9_-]/g, '_')
      const safeTool = descriptor.name.replace(/[^a-zA-Z0-9_-]/g, '_')
      const llmName = `mcp__${safeServer}__${safeTool}`.slice(0, 64)
      const canonicalName = mcpQualifiedToolName(server.name, descriptor.name)
      const entry: ResolvedMcpTool = { server, toolName: descriptor.name, canonicalName }
      mcpIndex.set(llmName, entry)
      mcpIndex.set(canonicalName, entry)
      tools.push({
        type: 'function',
        function: {
          name: llmName,
          description: `[MCP ${server.name}] ${descriptor.description ?? descriptor.name}`,
          parameters: descriptor.inputSchema ?? { type: 'object', properties: {} },
        },
      })
    }
  }
  return { tools, mcpIndex }
}

const MAX_FILE_BYTES = 200_000
const MAX_TOOL_OUTPUT = 20_000
const MAX_LIST_ENTRIES = 200
const MAX_SEARCH_FILE_BYTES = 512 * 1024
const COMPACT_CONTEXT_CHARS = 120_000
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.superagent', 'dist', '.agent-home', '.agent-tmp'])

function normalizeRel(workspace: string, target: string): string {
  const rel = path.relative(workspace, target).replace(/\\/g, '/')
  return rel || '.'
}

function globToRegex(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '') || '**/*'
  let regex = '^'
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') {
      regex += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch!)) {
      regex += `\\${ch}`
    } else {
      regex += ch
    }
  }
  regex += '$'
  return new RegExp(regex, 'i')
}

async function walkWorkspaceFiles(workspace: string, startTarget: string, maxFiles = 2000): Promise<string[]> {
  const results: string[] = []
  const st = await stat(startTarget).catch(() => null)
  if (!st) return results
  if (st.isFile()) return [startTarget]

  const queue: string[] = [startTarget]
  while (queue.length > 0 && results.length < maxFiles) {
    const current = queue.shift()!
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        queue.push(full)
      } else if (entry.isFile()) {
        results.push(full)
        if (results.length >= maxFiles) break
      }
    }
  }
  return results
}

interface EffectiveModelSettings {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxOutputTokens: number
  maxSteps: number
}

function resolveModelSettings(defaults: OpenAiRuntimeOptions, override?: BotModelConfig): EffectiveModelSettings {
  const apiKeyFromRef =
    override?.apiKeyRef && process.env[override.apiKeyRef] ? String(process.env[override.apiKeyRef]).trim() : ''
  return {
    baseUrl: override?.baseUrl?.trim() || defaults.baseUrl,
    apiKey: apiKeyFromRef || defaults.apiKey,
    model: override?.model?.trim() || defaults.model,
    temperature: override?.temperature ?? defaults.temperature,
    maxOutputTokens: override?.maxOutputTokens ?? defaults.maxOutputTokens,
    maxSteps: Math.max(1, Math.min(override?.maxSteps ?? defaults.maxSteps, 100)),
  }
}

export function compactMessages(messages: ChatMessage[], maxTotalChars = COMPACT_CONTEXT_CHARS): ChatMessage[] {
  const totalChars = messages.reduce((sum, msg) => sum + (msg.content?.length ?? 0), 0)
  if (totalChars <= maxTotalChars || messages.length <= 10) return messages

  const keepTailStart = Math.max(2, messages.length - 8)
  return messages.map((msg, index) => {
    if (index < 2 || index >= keepTailStart) return msg
    if (msg.role === 'tool' && msg.content && msg.content.length > 1200) {
      const head = msg.content.slice(0, 400)
      const tail = msg.content.slice(-300)
      return {
        ...msg,
        content: `[compacted tool output: ${msg.content.length} chars]\n${head}\n...\n${tail}`,
      }
    }
    return msg
  })
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'))
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function extractJson(content: string): JsonObject {
  let text = content.trim().replace(/^\uFEFF/, '')
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first < 0 || last <= first) throw new Error('model did not return a JSON object')
  const parsed = JSON.parse(text.slice(first, last + 1)) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('model JSON is not an object')
  return parsed as JsonObject
}

function unwrapOutput(value: JsonObject): unknown {
  return value.output && typeof value.output === 'object' && !Array.isArray(value.output) ? value.output : value
}

function safeRelative(root: string, value: unknown): string {
  const relative = typeof value === 'string' && value.trim() ? value.trim() : '.'
  const resolved = path.resolve(root, relative)
  const normalizedRoot = path.resolve(root)
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error('path escapes the workspace')
  }
  return resolved
}

function safeEnv(workspace: string): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'CI']
  const home = path.join(workspace, '.agent-home')
  return {
    ...Object.fromEntries(allowed.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: path.join(workspace, '.agent-tmp'),
    TMP: path.join(workspace, '.agent-tmp'),
  }
}

function forbidCommand(command: string): void {
  if (/\bgit\b[^\n;&|]*\s+push(\s|$)/i.test(command)) {
    throw new Error('git push is not allowed from the executor; the platform delivers the PR')
  }
  if (/(^|\s)gh\s+pr(\s|$)/i.test(command)) throw new Error('gh pr is not allowed from the executor')
  if (/\bgit\b[^\n;&|]*\s+remote\s+(add|set-url|remove)(\s|$)/i.test(command)) {
    throw new Error('changing git remotes is not allowed')
  }
}

function summaryFor(name: string, args: JsonObject): JsonObject {
  if (name === 'write_file') {
    return { path: args.path, bytes: typeof args.content === 'string' ? Buffer.byteLength(args.content) : 0 }
  }
  if (name === 'edit_file') {
    return {
      path: args.path,
      targetLen: typeof args.target === 'string' ? args.target.length : 0,
      replacementLen: typeof args.replacement === 'string' ? args.replacement.length : 0,
    }
  }
  if (name === 'grep_files' || name === 'glob_files') {
    return { pattern: args.pattern, ...(args.path ? { path: args.path } : {}) }
  }
  return { ...args, ...(typeof args.command === 'string' ? { command: args.command.slice(0, 500) } : {}) }
}

function commandResult(code: number | null, stdout: string, stderr: string): string {
  return JSON.stringify({
    exit_code: code,
    stdout: stdout.slice(-MAX_TOOL_OUTPUT),
    stderr: stderr.slice(-MAX_TOOL_OUTPUT),
    ...(stdout.length > MAX_TOOL_OUTPUT ? { stdout_truncated: true } : {}),
    ...(stderr.length > MAX_TOOL_OUTPUT ? { stderr_truncated: true } : {}),
  })
}

/**
 * Direct OpenAI-compatible runtime. Primary runtime for the unified core
 * engine: the model executes a workspace tool loop while the platform retains
 * control over policy gates, git delivery and event streaming.
 */
export class OpenAiTurnRuntime implements TurnRuntime {
  readonly name = 'openai'
  private readonly fetchImpl: typeof fetch
  private readonly toolTimeoutMs: number

  constructor(private readonly options: OpenAiRuntimeOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.toolTimeoutMs = options.toolTimeoutMs ?? 120_000
  }

  async run(input: TurnRuntimeInput): Promise<TurnRuntimeResult> {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    input.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), input.timeoutMs)
    let tokens = 0
    let cost = 0
    const account = (usage: ChatCompletion['usage']) => {
      const prompt = Number(usage?.prompt_tokens ?? 0)
      const completion = Number(usage?.completion_tokens ?? 0)
      tokens += Number(usage?.total_tokens ?? prompt + completion)
      cost += (prompt / 1_000_000) * this.options.inputCostPer1M
      cost += (completion / 1_000_000) * this.options.outputCostPer1M
    }
    try {
      if (input.role === 'executor') {
        const output = await this.runExecutor(input, controller.signal, account)
        return { output, tokens, cost }
      }
      const output = await this.runMain(input, controller.signal, account)
      return { output, tokens, cost }
    } finally {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', onAbort)
    }
  }

  private async runMain(
    input: TurnRuntimeInput,
    signal: AbortSignal,
    account: (usage: ChatCompletion['usage']) => void,
  ): Promise<unknown> {
    const settings = resolveModelSettings(this.options, input.modelConfig)
    const completion = await this.chat(
      [
        { role: 'system', content: input.prompt },
        {
          role: 'user',
          content:
            '这是直连模型运行：不要写 .superagent/result.json，直接在你的最终消息中返回 decisions JSON 对象。只返回 JSON。',
        },
      ],
      undefined,
      signal,
      settings,
    )
    account(completion.usage)
    const content = completion.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) throw new Error('model returned an empty Main Session response')
    const parsed = extractJson(content)
    if (!parsed.decisions && parsed.output && typeof parsed.output === 'object') {
      return parsed.output
    }
    return parsed
  }

  private async runExecutor(
    input: TurnRuntimeInput,
    signal: AbortSignal,
    account: (usage: ChatCompletion['usage']) => void,
  ): Promise<unknown> {
    if (!input.workspace) throw new Error('executor runtime requires a workspace')
    let messages: ChatMessage[] = [
      { role: 'system', content: input.prompt },
      {
        role: 'user',
        content:
          '这是直连模型运行。使用工具在工作区内完成实现和验证；不要 push、不要创建 PR。完成后直接返回报告 JSON 对象（status/summary/...），不要写 .superagent/result.json，也不要包 output 字段。',
      },
    ]

    const { tools, mcpIndex } = buildToolCatalog(input)

    if (input.resumeFrom) {
      const { checkpoint, decision, comment } = input.resumeFrom
      messages = [...(checkpoint.messages as ChatMessage[])]
      const pending = checkpoint.pendingToolCall
      await input.onEvent({
        type: 'approval_resolved',
        message: `${pending.name}: ${decision}`,
        payload: { toolName: pending.name, decision, comment: comment ?? null },
      })
      if (decision === 'approved') {
        const result = await this.executeTool(pending.name, pending.arguments, input, mcpIndex)
        messages.push({ role: 'tool', tool_call_id: pending.id, content: result })
      } else {
        messages.push({
          role: 'tool',
          tool_call_id: pending.id,
          content: JSON.stringify({
            approved: false,
            decision,
            comment: comment || '人工拒绝执行此高风险操作，请根据反馈调整方案。',
          }),
        })
      }
    }

    const settings = resolveModelSettings(this.options, input.modelConfig)
    let pendingHandoff: { toBotSlug: string; summary: string; context: string; expectedOutput?: string } | null = null
    for (let step = 0; step < settings.maxSteps; step += 1) {
      const completion = await this.chat(compactMessages(messages), tools, signal, settings)
      account(completion.usage)
      const message = completion.choices?.[0]?.message
      if (!message) throw new Error('model returned an empty Executor response')
      const toolCalls = message.tool_calls ?? []
      if (toolCalls.length > 0) {
        if (typeof message.content === 'string' && message.content.trim()) {
          await input.onEvent({ type: 'thought', message: message.content.trim().slice(0, 1000) })
        }
        messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: toolCalls })
        for (const call of toolCalls) {
          let parsedArgs: JsonObject = {}
          try {
            const raw = JSON.parse(call.function.arguments || '{}') as unknown
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsedArgs = raw as JsonObject
          } catch {
            // let executeTool report invalid arguments
          }

          const mcpTarget = mcpIndex.get(call.function.name)
          const gate = evaluateToolPolicy(
            input.toolPolicy,
            call.function.name,
            parsedArgs,
            mcpTarget
              ? { mcpDefaultPolicy: mcpTarget.server.defaultToolPolicy, canonicalName: mcpTarget.canonicalName }
              : {},
          )
          const displayToolName = mcpTarget?.canonicalName ?? call.function.name
          if (gate.decision === 'deny') {
            await input.onEvent({ type: 'tool_denied', message: `${displayToolName}: ${gate.reason}` })
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({ error: `blocked by tool policy: ${gate.reason}` }),
            })
            continue
          }
          if (gate.decision === 'confirm') {
            const preview = buildApprovalPreview(displayToolName, parsedArgs, gate.riskLevel)
            await input.onEvent({
              type: 'approval_requested',
              message: preview.title,
              payload: { toolName: displayToolName, riskLevel: gate.riskLevel },
            })
            return {
              status: 'waiting',
              summary: `操作「${preview.title}」需要人工审批后继续执行。`,
              approvalRequest: {
                toolName: displayToolName,
                toolCallId: call.id,
                riskLevel: preview.riskLevel,
                title: preview.title,
                preview: preview.preview,
                toolArgs: parsedArgs,
                checkpoint: {
                  messages,
                  pendingToolCall: {
                    id: call.id,
                    name: call.function.name,
                    arguments: call.function.arguments,
                    args: parsedArgs,
                  },
                },
              },
            }
          }

          if (call.function.name === 'handoff') {
            try {
              const toBotSlug = typeof parsedArgs.to_bot_slug === 'string' ? parsedArgs.to_bot_slug.replace(/^@/, '').trim() : ''
              const summary = typeof parsedArgs.summary === 'string' ? parsedArgs.summary.trim() : ''
              const context = typeof parsedArgs.context === 'string' ? parsedArgs.context.trim() : summary
              const expectedOutput = typeof parsedArgs.expected_output === 'string' ? parsedArgs.expected_output.trim() : undefined
              if (!toBotSlug || !summary) throw new Error('to_bot_slug and summary are required')
              pendingHandoff = { toBotSlug, summary, context, ...(expectedOutput ? { expectedOutput } : {}) }
              await input.onEvent({ type: 'handoff', message: `handoff -> @${toBotSlug}`, payload: pendingHandoff })
              messages.push({
                role: 'tool',
                tool_call_id: call.id,
                content: JSON.stringify({ queued: true, to_bot_slug: toBotSlug }),
              })
            } catch (error) {
              messages.push({
                role: 'tool',
                tool_call_id: call.id,
                content: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
              })
            }
            continue
          }
          const result = await this.executeTool(call.function.name, call.function.arguments, input, mcpIndex)
          messages.push({ role: 'tool', tool_call_id: call.id, content: result })
        }
        continue
      }
      const content = message.content
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('model returned neither tool calls nor a final report')
      }
      const parsed = extractJson(content)
      const output = unwrapOutput(parsed)
      if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('executor report is not an object')
      if (typeof (output as JsonObject).status !== 'string') throw new Error('executor report is missing status')
      if (pendingHandoff && !(output as JsonObject).handoff) {
        return { ...(output as JsonObject), handoff: pendingHandoff }
      }
      return output
    }
    throw new Error(`executor exceeded the tool step limit (${settings.maxSteps})`)
  }

  private async chat(
    messages: ChatMessage[],
    tools: unknown,
    signal: AbortSignal,
    settings: EffectiveModelSettings,
  ): Promise<ChatCompletion> {
    const body = {
      model: settings.model,
      messages,
      temperature: settings.temperature,
      max_tokens: settings.maxOutputTokens,
      ...(tools ? { tools, tool_choice: 'auto' } : {}),
    }
    const maxAttempts = 3
    let lastError: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const response = await this.fetchImpl(this.endpoint(settings.baseUrl), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${settings.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal,
        })
        if (response.ok) {
          return (await response.json()) as ChatCompletion
        }
        const text = await response.text().catch(() => '')
        const retryable = [429, 500, 502, 503, 504].includes(response.status)
        if (!retryable || attempt === maxAttempts - 1 || signal.aborted) {
          throw new Error(`LLM request failed with HTTP ${response.status}: ${text.slice(0, 500)}`)
        }
        lastError = new Error(`HTTP ${response.status}`)
      } catch (error) {
        if (signal.aborted) throw error
        const isTransient =
          error instanceof TypeError ||
          (error instanceof Error && /^HTTP (429|500|502|503|504)$/.test(error.message))
        if (!isTransient || attempt === maxAttempts - 1) throw error
        lastError = error
      }
      await sleepAbortable(1000 * 2 ** attempt, signal)
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  private endpoint(baseUrl = this.options.baseUrl): string {
    const base = baseUrl.replace(/\/+$/, '')
    return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  }

  private async executeTool(
    name: string,
    rawArguments: string,
    input: TurnRuntimeInput,
    mcpIndex: Map<string, ResolvedMcpTool>,
  ): Promise<string> {
    let args: JsonObject
    try {
      const parsed = JSON.parse(rawArguments || '{}') as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('arguments must be an object')
      args = parsed as JsonObject
    } catch (error) {
      return JSON.stringify({ error: `invalid tool arguments: ${error instanceof Error ? error.message : String(error)}` })
    }
    const workspace = path.resolve(input.workspace as string)
    const mcpTarget = mcpIndex.get(name)
    const eventName = mcpTarget?.canonicalName ?? name
    await input.onEvent({ type: 'tool_call', message: eventName, payload: summaryFor(eventName, args) })
    try {
      let output: string
      if (name === 'read_file') {
        const target = safeRelative(workspace, args.path)
        const content = await readFile(target, 'utf8')
        const rel = normalizeRel(workspace, target)
        const lines = content.split(/\r?\n/)
        const hasRange = args.start_line !== undefined || args.end_line !== undefined
        if (hasRange) {
          const startLine = Math.max(1, Number(args.start_line ?? 1) || 1)
          const endLine = Math.min(lines.length, Number(args.end_line ?? Math.min(lines.length, startLine + 249)) || startLine + 249)
          const slice = lines.slice(startLine - 1, Math.max(startLine - 1, endLine)).join('\n')
          output = JSON.stringify({
            path: rel,
            total_lines: lines.length,
            start_line: startLine,
            end_line: Math.max(startLine - 1, endLine),
            content: slice.slice(0, MAX_FILE_BYTES),
            truncated: Buffer.byteLength(slice) > MAX_FILE_BYTES,
          })
        } else {
          output = JSON.stringify({
            path: rel,
            total_lines: lines.length,
            content: content.slice(0, MAX_FILE_BYTES),
            truncated: Buffer.byteLength(content) > MAX_FILE_BYTES,
          })
        }
      } else if (name === 'edit_file') {
        const target = safeRelative(workspace, args.path)
        const relative = normalizeRel(workspace, target)
        if (relative.split('/')[0] === '.git' || relative.split('/')[0] === '.superagent') {
          throw new Error('editing .git or .superagent is not allowed')
        }
        const targetText = typeof args.target === 'string' ? args.target : ''
        const replacement = typeof args.replacement === 'string' ? args.replacement : ''
        if (!targetText) throw new Error('target must be a non-empty string')
        const replaceAll = args.replace_all === true
        const current = await readFile(target, 'utf8')
        const occurrences = current.split(targetText).length - 1
        if (occurrences === 0) {
          throw new Error(`target text not found in ${relative}`)
        }
        if (occurrences > 1 && !replaceAll) {
          throw new Error(`target matched ${occurrences} locations in ${relative}; provide more context or set replace_all: true`)
        }
        const nextContent = replaceAll ? current.split(targetText).join(replacement) : current.replace(targetText, replacement)
        if (Buffer.byteLength(nextContent) > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`)
        await writeFile(target, nextContent, 'utf8')
        output = JSON.stringify({ path: relative, replacements: replaceAll ? occurrences : 1, bytes: Buffer.byteLength(nextContent) })
      } else if (name === 'write_file') {
        const target = safeRelative(workspace, args.path)
        const relative = normalizeRel(workspace, target)
        if (relative.split('/')[0] === '.git' || relative.split('/')[0] === '.superagent') {
          throw new Error('writing .git or .superagent is not allowed')
        }
        const content = typeof args.content === 'string' ? args.content : ''
        if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error(`file is larger than ${MAX_FILE_BYTES} bytes`)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, content, 'utf8')
        output = JSON.stringify({ path: relative, bytes: Buffer.byteLength(content) })
      } else if (name === 'grep_files') {
        const pattern = typeof args.pattern === 'string' ? args.pattern : ''
        if (!pattern) throw new Error('pattern is required')
        const isRegex = args.is_regex === true
        const regex = isRegex ? new RegExp(pattern, 'g') : null
        const maxMatches = Math.min(Math.max(Number(args.max_matches ?? 40) || 40, 1), 80)
        const rootTarget = safeRelative(workspace, args.path ?? '.')
        const files = await walkWorkspaceFiles(workspace, rootTarget)
        const matches: Array<{ path: string; line: number; text: string }> = []
        let truncated = false
        for (const file of files) {
          if (matches.length >= maxMatches) {
            truncated = true
            break
          }
          const info = await stat(file).catch(() => null)
          if (!info || info.size > MAX_SEARCH_FILE_BYTES) continue
          const buf = await readFile(file).catch(() => null)
          if (!buf || buf.includes(0)) continue
          const lines = buf.toString('utf8').split(/\r?\n/)
          const rel = normalizeRel(workspace, file)
          for (let i = 0; i < lines.length; i += 1) {
            const lineText = lines[i]!
            let hit = false
            if (regex) {
              regex.lastIndex = 0
              hit = regex.test(lineText)
            } else {
              hit = lineText.includes(pattern)
            }
            if (hit) {
              matches.push({ path: rel, line: i + 1, text: lineText.slice(0, 300) })
              if (matches.length >= maxMatches) {
                truncated = true
                break
              }
            }
          }
        }
        output = JSON.stringify({ pattern, matches, truncated })
      } else if (name === 'glob_files') {
        const pattern = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : '**/*'
        const limit = Math.min(Math.max(Number(args.limit ?? 100) || 100, 1), 200)
        const rootTarget = safeRelative(workspace, args.path ?? '.')
        const matcher = globToRegex(pattern)
        const files = await walkWorkspaceFiles(workspace, rootTarget, 4000)
        const matched: string[] = []
        let truncated = false
        for (const file of files) {
          const rel = path.relative(rootTarget, file).replace(/\\/g, '/')
          const wsRel = normalizeRel(workspace, file)
          if (matcher.test(rel) || matcher.test(wsRel)) {
            matched.push(wsRel)
            if (matched.length >= limit) {
              truncated = true
              break
            }
          }
        }
        output = JSON.stringify({ path: normalizeRel(workspace, rootTarget), pattern, files: matched, truncated })
      } else if (name === 'list_files') {
        const target = safeRelative(workspace, args.path ?? '.')
        const entries = await readdir(target, { withFileTypes: true })
        const visible = entries
          .filter((entry) => !IGNORED_DIRS.has(entry.name))
          .slice(0, MAX_LIST_ENTRIES)
          .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }))
        output = JSON.stringify({ path: normalizeRel(workspace, target), entries: visible })
      } else if (name === 'run_command') {
        const command = typeof args.command === 'string' ? args.command.trim() : ''
        if (!command) throw new Error('command is required')
        forbidCommand(command)
        const timeout = Math.min(
          Math.max(Number(args.timeout_ms ?? 120_000), 1000),
          Math.min(120_000, this.toolTimeoutMs),
        )
        if (input.sandbox) {
          const res = await input.sandbox.execStream({
            botId: input.sandboxBotId ?? 'default',
            workspacePath: workspace,
            command,
            timeoutMs: timeout,
            ...(input.sandboxConfig ? { sandboxConfig: input.sandboxConfig } : {}),
            signal: input.signal,
            onChunk: async (stream, chunk) => {
              await input.onEvent({
                type: 'terminal_chunk',
                message: chunk.slice(0, 1000),
                payload: { stream, chunk: chunk.slice(0, 2000), command: command.slice(0, 200) },
              })
            },
          })
          output = commandResult(res.exitCode, res.stdout, res.stderr)
        } else {
          output = await this.runCommand(workspace, command, timeout)
        }
      } else if (name === 'browser_open') {
        if (!input.browser) throw new Error('browser tools are disabled for this bot')
        const url = typeof args.url === 'string' ? args.url.trim() : ''
        if (!url) throw new Error('url is required')
        output = JSON.stringify(await input.browser.open(url))
      } else if (name === 'browser_click') {
        if (!input.browser) throw new Error('browser tools are disabled for this bot')
        const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
        output = JSON.stringify(await input.browser.click(selector))
      } else if (name === 'browser_type') {
        if (!input.browser) throw new Error('browser tools are disabled for this bot')
        const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
        const text = typeof args.text === 'string' ? args.text : ''
        output = JSON.stringify(await input.browser.type(selector, text))
      } else if (name === 'browser_extract') {
        if (!input.browser) throw new Error('browser tools are disabled for this bot')
        const selector = typeof args.selector === 'string' ? args.selector : undefined
        const maxChars = typeof args.max_chars === 'number' ? args.max_chars : 6000
        output = JSON.stringify(await input.browser.extract(selector, maxChars))
      } else if (name === 'browser_screenshot') {
        if (!input.browser) throw new Error('browser tools are disabled for this bot')
        const title = typeof args.title === 'string' ? args.title : undefined
        const fullPage = typeof args.full_page === 'boolean' ? args.full_page : false
        output = JSON.stringify(await input.browser.screenshot({ ...(title ? { title } : {}), fullPage }))
      } else if (mcpTarget) {
        const client = input.mcpClient ?? new McpClient()
        const result = await client.callTool(
          {
            id: mcpTarget.server.id,
            name: mcpTarget.server.name,
            transport: mcpTarget.server.transport,
            endpointOrCmd: mcpTarget.server.endpointOrCmd,
            args: mcpTarget.server.args,
            envRefs: mcpTarget.server.envRefs,
            defaultToolPolicy: mcpTarget.server.defaultToolPolicy,
          },
          mcpTarget.toolName,
          args,
          input.signal,
        )
        output = JSON.stringify(result).slice(0, MAX_TOOL_OUTPUT)
      } else {
        throw new Error(`unknown tool: ${name}`)
      }
      await input.onEvent({ type: 'tool_result', message: eventName, payload: { ok: true } })
      return output
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await input.onEvent({ type: 'tool_result', message: eventName, payload: { ok: false, error: message.slice(0, 500) } })
      return JSON.stringify({ error: message.slice(0, 1000) })
    }
  }

  private async runCommand(workspace: string, command: string, timeoutMs: number): Promise<string> {
    await mkdir(path.join(workspace, '.agent-home', 'AppData', 'Roaming'), { recursive: true })
    await mkdir(path.join(workspace, '.agent-home', 'AppData', 'Local'), { recursive: true })
    await mkdir(path.join(workspace, '.agent-tmp'), { recursive: true })
    return new Promise((resolve) => {
      const child = spawn(command, {
        cwd: workspace,
        shell: true,
        env: safeEnv(workspace),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (code: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(commandResult(code, stdout, stderr))
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (stdout.length > MAX_TOOL_OUTPUT * 2) stdout = stdout.slice(-MAX_TOOL_OUTPUT * 2)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
        if (stderr.length > MAX_TOOL_OUTPUT * 2) stderr = stderr.slice(-MAX_TOOL_OUTPUT * 2)
      })
      child.on('error', (error) => {
        stderr += `\n${error.message}`
        finish(null)
      })
      child.on('close', (code) => finish(code))
      const timer = setTimeout(() => {
        stderr += `\ncommand timed out after ${timeoutMs}ms`
        child.kill('SIGKILL')
        finish(null)
      }, timeoutMs)
    })
  }
}
