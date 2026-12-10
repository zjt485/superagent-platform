import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { parseBody, queryOf, requireUser, uuidParam } from '../../http/helpers.js'
import { rateLimited } from '../../errors.js'
import { requireProjectAccess } from '../../services/access.js'
import { createRoom, listRoomMessages, listRooms, postRoomMessage, updateRoom } from '../../services/rooms.js'
import { defaultEventBus } from '../../services/events.js'

const createRoomSchema = z.object({
  kind: z.enum(['group', 'dm', 'routine_feed']).default('group'),
  name: z.string().trim().max(120).optional(),
  topic: z.string().max(400).nullable().optional(),
  botIds: z.array(z.string().uuid()).optional(),
  defaultBotId: z.string().uuid().nullable().optional(),
  maxHandoffHops: z.number().int().min(1).max(20).optional(),
})

const updateRoomSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  topic: z.string().max(400).nullable().optional(),
  maxHandoffHops: z.number().int().min(1).max(20).optional(),
  botIds: z.array(z.string().uuid()).optional(),
  status: z.enum(['active', 'archived']).optional(),
})

const postMessageSchema = z.object({
  content: z.string().trim().min(1).max(20_000),
  threadKey: z.string().trim().max(200).optional(),
  targetBotSlug: z.string().trim().max(40).optional(),
})

const MAX_SSE_PER_USER = 5
const MAX_SSE_PER_INSTANCE = 1000

export function registerRoomRoutes(app: FastifyInstance, ctx: AppContext): void {
  const activeStreams = new Set<() => void>()
  const userStreamCounts = new Map<string, number>()

  app.addHook('onClose', async () => {
    for (const closeStream of [...activeStreams]) {
      closeStream()
    }
  })
  app.get('/v1/projects/:id/rooms', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin)
    return { items: await listRooms(ctx, projectId, user.id) }
  })

  app.post('/v1/projects/:id/rooms', async (request, reply) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    const body = parseBody(createRoomSchema, request)
    const room = await createRoom(ctx, projectId, user, body)
    reply.code(201)
    return { room }
  })

  app.patch('/v1/projects/:id/rooms/:roomId', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    const body = parseBody(updateRoomSchema, request)
    const room = await updateRoom(ctx, projectId, uuidParam(request, 'roomId'), user, body)
    return { room }
  })

  app.get('/v1/projects/:id/rooms/:roomId/messages', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin)
    const limit = z.coerce.number().int().min(1).max(200).catch(100).parse(queryOf(request).limit ?? 100)
    return { items: await listRoomMessages(ctx, projectId, uuidParam(request, 'roomId'), user, limit) }
  })

  app.post('/v1/projects/:id/rooms/:roomId/messages', async (request, reply) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    const body = parseBody(postMessageSchema, request)
    const result = await postRoomMessage(ctx, projectId, uuidParam(request, 'roomId'), user, body)
    reply.code(201)
    return result
  })

  /** Real-time Server-Sent Events stream for Rooms, Bot status, Turn logs, Approvals, and Routines. */
  app.get('/v1/projects/:id/events/stream', async (request, reply) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin)

    const currentUserStreams = userStreamCounts.get(user.id) ?? 0
    if (activeStreams.size >= MAX_SSE_PER_INSTANCE || currentUserStreams >= MAX_SSE_PER_USER) {
      throw rateLimited('实时事件连接数已达上限，请关闭多余标签页后重试')
    }

    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    })

    let closed = false
    userStreamCounts.set(user.id, currentUserStreams + 1)

    const bus = ctx.events ?? defaultEventBus
    let unsubscribe: () => void = () => {}
    let heartbeat: ReturnType<typeof setInterval> | null = null

    const cleanup = () => {
      if (closed) return
      closed = true
      activeStreams.delete(cleanup)
      const count = (userStreamCounts.get(user.id) ?? 1) - 1
      if (count <= 0) userStreamCounts.delete(user.id)
      else userStreamCounts.set(user.id, count)
      if (heartbeat !== null) {
        clearInterval(heartbeat)
        heartbeat = null
      }
      unsubscribe()
      if (!raw.destroyed && !raw.writableEnded) {
        try {
          raw.end()
        } catch {
          // ignore
        }
      }
    }

    const safeWrite = (chunk: string) => {
      if (closed || raw.destroyed || raw.writableEnded) {
        cleanup()
        return
      }
      try {
        raw.write(chunk)
      } catch {
        cleanup()
      }
    }

    activeStreams.add(cleanup)
    raw.on('error', cleanup)
    request.raw.on('close', cleanup)

    safeWrite(`event: connected\ndata: ${JSON.stringify({ projectId, timestamp: new Date().toISOString() })}\n\n`)

    unsubscribe = bus.subscribe(projectId, (event) => {
      const safeType = String(event.type).replace(/[\r\n]/g, '')
      safeWrite(`event: ${safeType}\ndata: ${JSON.stringify(event)}\n\n`)
    })
    heartbeat = setInterval(() => {
      safeWrite(`: ping ${Date.now()}\n\n`)
    }, 20_000)
  })
}
