import { describe, expect, it } from 'vitest'

import { FallbackRouterModel } from '../../src/core/router/from-config.js'
import { LlmRouterModel } from '../../src/core/router/llm-model.js'
import { RuleBasedRouterModel, type RouterDecisionContext } from '../../src/core/router/model.js'

const context: RouterDecisionContext = {
  board: '## This batch\n- id=trigger-1: fix login',
  project: { id: 'p1', name: 'Demo', planApproval: 'auto', allowThreadReplies: true },
  tickets: [],
  batch: [{ id: 'trigger-1', senderName: 'Alice', text: 'fix login', at: '2026-11-22T00:00:00Z', address: 'mention' }],
}

function response(content: unknown, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('llm router model', () => {
  it('parses a JSON decision and sends the board to the model', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const model = new LlmRouterModel({
      baseUrl: 'https://llm.test/v1',
      apiKey: 'secret',
      model: 'test-model',
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) })
        return response({ summary: 'one task', items: [{ triggerId: 'trigger-1', action: 'new', title: 'Fix login', reason: 'task' }] })
      }) as typeof fetch,
    })
    const output = await model.decide(context)
    expect(output.items[0]?.action).toBe('new')
    expect(calls[0]?.url).toBe('https://llm.test/v1/chat/completions')
    expect(calls[0]?.body.model).toBe('test-model')
    expect(calls[0]?.body.messages[1].content).toContain('trigger-1')
  })

  it('retries once after invalid JSON', async () => {
    let calls = 0
    const model = new LlmRouterModel({
      baseUrl: 'https://llm.test/v1',
      apiKey: '',
      model: 'test-model',
      fetchImpl: (async () => {
        calls += 1
        return calls === 1 ? response('not json') : response({ summary: 'ok', items: [] })
      }) as typeof fetch,
    })
    const output = await model.decide(context)
    expect(output.summary).toBe('ok')
    expect(calls).toBe(2)
  })

  it('throws after repeated HTTP failures', async () => {
    const model = new LlmRouterModel({
      baseUrl: 'https://llm.test/v1',
      apiKey: '',
      model: 'test-model',
      fetchImpl: (async () => response({}, 500)) as typeof fetch,
    })
    await expect(model.decide(context)).rejects.toThrow('HTTP 500')
  })

  it('strips a fenced JSON code block', async () => {
    const model = new LlmRouterModel({
      baseUrl: 'https://llm.test/v1',
      apiKey: '',
      model: 'test-model',
      fetchImpl: (async () =>
        response('```json\n{"summary":"ok","items":[]}\n```')) as typeof fetch,
    })
    const output = await model.decide(context)
    expect(output.summary).toBe('ok')
  })

  it('includes error cause details when fetch rejects', async () => {
    const model = new LlmRouterModel({
      baseUrl: 'https://llm.test/v1',
      apiKey: '',
      model: 'test-model',
      maxAttempts: 2,
      fetchImpl: (async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        })
      }) as typeof fetch,
    })
    await expect(model.decide(context)).rejects.toThrow('fetch failed (ECONNRESET: socket hang up)')
  })

  it('falls back to RuleBasedRouterModel when LlmRouterModel fails', async () => {
    const primary = new LlmRouterModel({
      baseUrl: 'https://llm.test/v1',
      apiKey: '',
      model: 'test-model',
      maxAttempts: 1,
      fetchImpl: (async () => {
        throw new TypeError('fetch failed')
      }) as typeof fetch,
    })
    const fallbackRouter = new FallbackRouterModel(primary, new RuleBasedRouterModel())
    const output = await fallbackRouter.decide({
      board: '## This batch\n- id=t1: @bot111 @researcher 调研一下怎么做游戏引擎',
      project: { id: 'p1', name: 'project-x', planApproval: 'auto', allowThreadReplies: true },
      bots: [
        { id: 'b1', slug: 'researcher', name: '调研员', roleTitle: '需求与竞品研究' },
        { id: 'b2', slug: 'engineer', name: '全栈工程师', roleTitle: '编码与 PR 交付' },
      ],
      tickets: [],
      batch: [
        {
          id: 't1',
          senderName: '61528',
          text: '@bot111 @researcher 调研一下怎么做游戏引擎',
          at: '2026-12-08T04:26:33.922Z',
          address: 'mention',
        },
      ],
    })
    expect(output.items).toHaveLength(1)
    expect(output.items[0]?.action).toBe('new')
    expect(output.items[0]?.botSlug).toBe('researcher')
  })
})
