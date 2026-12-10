import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Redis } from 'ioredis'
import type { Logger } from '../logger.js'

export type ProjectEventType =
  | 'room.message'
  | 'bot.status'
  | 'turn.event'
  | 'ticket.updated'
  | 'approval.created'
  | 'approval.resolved'
  | 'routine.run'

export interface ProjectStreamEvent {
  type: ProjectEventType
  projectId: string
  timestamp: string
  data: Record<string, unknown>
}

export type ProjectEventListener = (event: ProjectStreamEvent) => void

const REDIS_EVENT_PREFIX = 'sa:events:'

/**
 * In-process pub/sub bus for real-time SSE streaming per project, with an
 * optional Redis Pub/Sub bridge so worker processes and multiple API replicas
 * fan out events seamlessly.
 */
export class ProjectEventBus {
  private readonly emitter = new EventEmitter()
  private readonly instanceId = randomUUID()
  private pub: Redis | null = null
  private sub: Redis | null = null

  constructor() {
    this.emitter.setMaxListeners(500)
  }

  async connectRedis(redisUrl: string, log?: Logger): Promise<void> {
    if (this.pub || this.sub) return
    const pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 })
    const sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 })
    pub.on('error', (err) => log?.warn({ err }, 'redis event publisher error'))
    sub.on('error', (err) => log?.warn({ err }, 'redis event subscriber error'))
    sub.on('pmessage', (_pattern, _channel, message) => {
      try {
        const parsed = JSON.parse(message) as { source?: string; event?: ProjectStreamEvent }
        if (!parsed?.event || parsed.source === this.instanceId) return
        this.emitter.emit(this.channelOf(parsed.event.projectId), parsed.event)
      } catch {
        // ignore malformed pub/sub message
      }
    })
    await sub.psubscribe(`${REDIS_EVENT_PREFIX}*`)
    this.pub = pub
    this.sub = sub
  }

  async close(): Promise<void> {
    const sub = this.sub
    const pub = this.pub
    this.sub = null
    this.pub = null
    await sub?.quit().catch(() => {})
    await pub?.quit().catch(() => {})
  }

  publish(projectId: string, type: ProjectEventType, data: Record<string, unknown>): ProjectStreamEvent {
    const event: ProjectStreamEvent = {
      type,
      projectId,
      timestamp: new Date().toISOString(),
      data,
    }
    this.emitter.emit(this.channelOf(projectId), event)
    if (this.pub) {
      void this.pub
        .publish(`${REDIS_EVENT_PREFIX}${projectId}`, JSON.stringify({ source: this.instanceId, event }))
        .catch(() => {})
    }
    return event
  }

  subscribe(projectId: string, listener: ProjectEventListener): () => void {
    const channel = this.channelOf(projectId)
    this.emitter.on(channel, listener)
    return () => {
      this.emitter.off(channel, listener)
    }
  }

  private channelOf(projectId: string): string {
    return `project:${projectId}`
  }
}

export const defaultEventBus = new ProjectEventBus()

export function createEventBus(): ProjectEventBus {
  return new ProjectEventBus()
}
