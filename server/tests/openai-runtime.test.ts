import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compactMessages, OpenAiTurnRuntime } from '../src/core/agent/openai.js'
import { evaluateToolPolicy } from '../src/core/agent/gate.js'
import type { ExecutorTurnPacket, MainTurnPacket, TurnRuntimeInput } from '../src/core/agent/types.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

function completion(content: string | null, toolCalls?: unknown[], usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
      usage,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function runtime(responses: Response[], overrides: Partial<ConstructorParameters<typeof OpenAiTurnRuntime>[0]> = {}) {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
    const response = responses.shift()
    if (!response) throw new Error('unexpected fetch')
    return response
  }) as typeof fetch
  return {
    calls,
    runtime: new OpenAiTurnRuntime({
      baseUrl: 'https://llm.example/v1',
      apiKey: 'test-key',
      model: 'test-model',
      temperature: 0,
      maxOutputTokens: 1000,
      maxSteps: 5,
      inputCostPer1M: 1,
      outputCostPer1M: 2,
      fetchImpl,
      ...overrides,
    }),
  }
}

function executorInput(workspace: string, events: unknown[]): TurnRuntimeInput {
  return {
    role: 'executor',
    projectId: 'project',
    sessionId: 'session',
    turnId: 'turn',
    ticketId: 'ticket',
    workspace,
    prompt: 'EXECUTOR SYSTEM PROMPT',
    packet: { role: 'executor' } as ExecutorTurnPacket,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    env: {},
    onEvent: async (event) => {
      events.push(event)
    },
  }
}

describe('OpenAI-compatible runtime', () => {
  it('parses a Main Session decisions response and tracks usage cost', async () => {
    const { runtime: agent, calls } = runtime([
      completion('```json\n{"decisions":[{"triggerId":"trigger-1","action":"ignore","reason":"not a request"}]}\n```'),
    ])
    const result = await agent.run({
      role: 'main',
      projectId: 'project',
      sessionId: 'session',
      turnId: 'turn',
      prompt: 'MAIN SYSTEM PROMPT',
      packet: { role: 'main' } as MainTurnPacket,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      env: {},
      onEvent: async () => {},
    })
    expect(result.output).toEqual({ decisions: [{ triggerId: 'trigger-1', action: 'ignore', reason: 'not a request' }] })
    expect(result.tokens).toBe(15)
    expect(result.cost).toBeCloseTo((10 / 1_000_000) * 1 + (5 / 1_000_000) * 2)
    expect(calls[0]?.url).toBe('https://llm.example/v1/chat/completions')
    expect(calls[0]?.body.model).toBe('test-model')
  })

  it('executes workspace tools and returns a final Executor report', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const events: unknown[] = []
    const { runtime: agent, calls } = runtime([
      completion(null, [
        {
          id: 'call-1',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({ path: 'src/hello.txt', content: 'hello from the executor' }),
          },
        },
      ]),
      completion(JSON.stringify({ status: 'ready', summary: 'created the file' })),
    ])
    const result = await agent.run(executorInput(dir, events))
    expect(result.output).toEqual({ status: 'ready', summary: 'created the file' })
    expect(await readFile(path.join(dir, 'src/hello.txt'), 'utf8')).toBe('hello from the executor')
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool_call', message: 'write_file' }),
        expect.objectContaining({ type: 'tool_result', message: 'write_file' }),
      ]),
    )
    const secondMessages = calls[1]?.body.messages as { role: string; content: string }[]
    expect(secondMessages.some((message) => message.role === 'tool' && message.content.includes('"bytes"'))).toBe(true)
  })

  it('runs a workspace command through the sanitized shell environment', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const { runtime: agent, calls } = runtime([
      completion(null, [
        {
          id: 'call-1',
          type: 'function',
          function: {
            name: 'run_command',
            arguments: JSON.stringify({ command: 'node -e "console.log(123)"' }),
          },
        },
      ]),
      completion(JSON.stringify({ status: 'ready', summary: 'command passed' })),
    ])
    const result = await agent.run(executorInput(dir, []))
    expect(result.output).toMatchObject({ status: 'ready' })
    const secondMessages = calls[1]?.body.messages as { role: string; content: string }[]
    expect(secondMessages.some((message) => message.role === 'tool' && message.content.includes('123'))).toBe(true)
  })

  it('rejects tool paths outside the workspace without crashing the turn', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const { runtime: agent, calls } = runtime([
      completion(null, [
        {
          id: 'call-1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: '../../secret.txt' }) },
        },
      ]),
      completion(JSON.stringify({ status: 'blocked', summary: 'cannot read outside workspace' })),
    ])
    const result = await agent.run(executorInput(dir, []))
    expect(result.output).toMatchObject({ status: 'blocked' })
    const secondMessages = calls[1]?.body.messages as { role: string; content: string }[]
    expect(secondMessages.some((message) => message.role === 'tool' && message.content.includes('escapes the workspace'))).toBe(true)
  })

  it('fails clearly when the model never returns a report', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const { runtime: agent } = runtime([])
    await expect(agent.run(executorInput(dir, []))).rejects.toThrow('unexpected fetch')
  })

  it('supports glob_files, grep_files, line-ranged read_file, edit_file, and thought events', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src/app.ts'), ['line 1', 'const target = 1', 'const keep = 2', 'line 4'].join('\n'), 'utf8')
    const events: Array<{ type: string; message?: string }> = []

    const { runtime: agent, calls } = runtime([
      completion('Locating target file first.', [
        { id: 'c1', type: 'function', function: { name: 'glob_files', arguments: JSON.stringify({ pattern: 'src/*.ts' }) } },
        { id: 'c2', type: 'function', function: { name: 'grep_files', arguments: JSON.stringify({ pattern: 'target' }) } },
        { id: 'c3', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.ts', start_line: 2, end_line: 3 }) } },
        { id: 'c4', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/app.ts', target: 'const target = 1', replacement: 'const target = 42' }) } },
      ]),
      completion(JSON.stringify({ status: 'ready', summary: 'edited src/app.ts' })),
    ])

    const result = await agent.run(executorInput(dir, events))
    expect(result.output).toEqual({ status: 'ready', summary: 'edited src/app.ts' })
    expect(await readFile(path.join(dir, 'src/app.ts'), 'utf8')).toContain('const target = 42')
    expect(events.some((e) => e.type === 'thought' && e.message?.includes('Locating target file'))).toBe(true)

    const toolMsgs = (calls[1]?.body.messages as { role: string; content: string }[]).filter((m) => m.role === 'tool').map((m) => m.content)
    expect(toolMsgs.some((c) => c.includes('"src/app.ts"'))).toBe(true)
    expect(toolMsgs.some((c) => c.includes('"line":2'))).toBe(true)
    expect(toolMsgs.some((c) => c.includes('"start_line":2') && !c.includes('line 1'))).toBe(true)
    expect(toolMsgs.some((c) => c.includes('"replacements":1'))).toBe(true)
  })

  it('applies per-bot modelConfig overrides and retries transient 429 errors', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const { runtime: agent, calls } = runtime([
      new Response('rate limited', { status: 429 }),
      completion(JSON.stringify({ status: 'ready', summary: 'ok after retry' })),
    ])
    const input = executorInput(dir, [])
    input.modelConfig = {
      baseUrl: 'https://custom-bot-llm.example/v1',
      model: 'custom-coder-model',
      temperature: 0.3,
    }
    const result = await agent.run(input)
    expect(result.output).toMatchObject({ status: 'ready', summary: 'ok after retry' })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toBe('https://custom-bot-llm.example/v1/chat/completions')
    expect(calls[1]?.body.model).toBe('custom-coder-model')
  })

  it('compacts oversized older tool outputs while preserving recent turns and preserves backward-compat allowedTools', () => {
    const big = 'x'.repeat(5000)
    const msgs = Array.from({ length: 14 }, (_, i) => ({
      role: (i === 0 ? 'system' : i === 1 ? 'user' : i % 2 === 0 ? 'assistant' : 'tool') as 'system' | 'user' | 'assistant' | 'tool',
      content: i % 2 === 1 && i > 1 ? big : `msg-${i}`,
    }))
    const compacted = compactMessages(msgs, 10_000)
    expect(compacted[3]?.content).toContain('[compacted tool output: 5000 chars]')
    expect(compacted[13]?.content).toBe(big)

    expect(evaluateToolPolicy({ allowedTools: ['read_file', 'write_file'] }, 'edit_file', {}).decision).toBe('allow')
    expect(evaluateToolPolicy({ allowedTools: ['read_file'] }, 'grep_files', {}).decision).toBe('allow')
    expect(evaluateToolPolicy({ allowedTools: ['read_file'] }, 'glob_files', {}).decision).toBe('allow')
  })

  it('injects a 3-step warning and makes a final no-tools wrap-up call when maxSteps >= 5 is reached', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const toolStep = (id: string) =>
      completion(null, [{ id, type: 'function', function: { name: 'list_files', arguments: JSON.stringify({ path: '.' }) } }])
    const { runtime: agent, calls } = runtime([
      toolStep('c1'),
      toolStep('c2'),
      toolStep('c3'),
      toolStep('c4'),
      toolStep('c5'),
      completion(JSON.stringify({ status: 'progress', summary: 'wrapped up after step budget' })),
    ])

    const input = executorInput(dir, [])
    input.modelConfig = { maxSteps: 5 }
    const result = await agent.run(input)

    expect(result.output).toEqual({ status: 'progress', summary: 'wrapped up after step budget' })
    expect(calls).toHaveLength(6)
    const step3Messages = calls[2]?.body.messages as Array<{ role: string; content: string }>
    expect(step3Messages.some((m) => m.role === 'user' && m.content.includes('仅剩 3 步'))).toBe(true)
    const wrapUpCall = calls[5]?.body
    expect(wrapUpCall).toBeDefined()
    expect(wrapUpCall?.tools).toBeUndefined()
    expect(
      (wrapUpCall?.messages as Array<{ role: string; content: string }>).some(
        (m) => m.role === 'user' && m.content.includes('已达到工具调用步数上限'),
      ),
    ).toBe(true)
  })

  it('preserves pendingHandoff and forwards approval comment across checkpoint resume', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const { runtime: agent1 } = runtime([
      completion(null, [
        {
          id: 'h1',
          type: 'function',
          function: {
            name: 'handoff',
            arguments: JSON.stringify({ to_bot_slug: 'pm', summary: 'research ready', context: 'see docs/RESEARCH.md' }),
          },
        },
        {
          id: 'r1',
          type: 'function',
          function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo ok' }) },
        },
      ]),
    ])

    const input1 = executorInput(dir, [])
    input1.toolPolicy = { allowedTools: ['handoff', 'run_command'], rules: { run_command: 'confirm' } }
    const waiting = await agent1.run(input1)
    const approvalReq = (waiting.output as { approvalRequest?: { checkpoint: unknown } }).approvalRequest
    expect(approvalReq).toBeDefined()
    const checkpoint = approvalReq!.checkpoint as {
      pendingHandoff?: { toBotSlug: string; summary: string; context: string }
    }
    expect(checkpoint.pendingHandoff).toEqual({
      toBotSlug: 'pm',
      summary: 'research ready',
      context: 'see docs/RESEARCH.md',
    })

    const { runtime: agent2, calls: resumeCalls } = runtime([
      completion(JSON.stringify({ status: 'ready', summary: 'resumed with handoff' })),
    ])
    const input2 = executorInput(dir, [])
    input2.toolPolicy = input1.toolPolicy
    input2.resumeFrom = {
      checkpoint: approvalReq!.checkpoint as NonNullable<typeof input2.resumeFrom>['checkpoint'],
      decision: 'approved',
      comment: '请直接结束',
    }
    const resumed = await agent2.run(input2)
    expect((resumed.output as { handoff?: unknown }).handoff).toEqual({
      toBotSlug: 'pm',
      summary: 'research ready',
      context: 'see docs/RESEARCH.md',
    })
    const resumedMsgs = resumeCalls[0]?.body.messages as Array<{ role: string; content: string }>
    expect(resumedMsgs.some((m) => m.role === 'user' && m.content.includes('请直接结束'))).toBe(true)
  })

  it('recovers when reasoning exhausts max_tokens (finish_reason=length) with empty content', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'openai-runtime-'))
    dirs.push(dir)
    const { runtime: agent, calls } = runtime([
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
      completion(JSON.stringify({ status: 'ready', summary: 'recovered after length cutoff' })),
    ])

    const input = executorInput(dir, [])
    input.modelConfig = { maxOutputTokens: 4096, maxSteps: 5 }
    const result = await agent.run(input)

    expect(result.output).toEqual({ status: 'ready', summary: 'recovered after length cutoff' })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.body.max_tokens).toBe(4096)
    expect(calls[1]?.body.max_tokens).toBe(16384)
    expect(
      (calls[1]?.body.messages as Array<{ role: string; content: string }>).some(
        (m) => m.role === 'user' && m.content.includes('输出长度上限'),
      ),
    ).toBe(true)
  })
})
