import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { parseBody, pathParam, requireUser, uuidParam } from '../../http/helpers.js'
import { requireProjectAccess } from '../../services/access.js'
import {
  acceptJoinLink,
  createManagedWecomGroup,
  getJoinLink,
  previewJoinLink,
} from '../../services/wecom-join.js'

const createWecomGroupSchema = z
  .object({
    ownerUserId: z.string().trim().min(1).max(128).optional(),
    memberUserIds: z.array(z.string().trim().min(1).max(128)).max(50).optional(),
  })
  .optional()
  .default({})

export function registerJoinRoutes(app: FastifyInstance, ctx: AppContext): void {
  /**
   * Creates the app-managed WeCom group for a project that already has a repo,
   * binds it as the project's channel, and returns the stable scan QR.
   */
  app.post('/v1/projects/:id/wecom-group', async (request, reply) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    const body = request.body === undefined ? {} : parseBody(createWecomGroupSchema, request)
    const setup = await createManagedWecomGroup(ctx, projectId, user, {
      ...(body.ownerUserId ? { ownerUserId: body.ownerUserId } : {}),
      ...(body.memberUserIds?.length ? { memberUserIds: body.memberUserIds } : {}),
    })
    reply.code(201)
    return {
      project: setup.project,
      channel: setup.channel,
      group: setup.group,
      join: setup.join,
    }
  })

  app.get('/v1/projects/:id/join-link', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'maintainer')
    return await getJoinLink(ctx, projectId, user)
  })

  const publicRateLimit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }

  app.get('/v1/join/:token', publicRateLimit, async (request) => {
    return await previewJoinLink(ctx, pathParam(request, 'token'))
  })

  app.post('/v1/join/:token/accept', publicRateLimit, async (request, reply) => {
    const user = requireUser(request)
    const result = await acceptJoinLink(ctx, pathParam(request, 'token'), user)
    reply.code(201)
    return result
  })
}
