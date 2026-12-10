import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AppContext } from '../context.js'
import { parseBody, pathParam, requireUser, uuidParam } from '../../http/helpers.js'
import { requireProjectAccess } from '../../services/access.js'
import { acceptInvite, createInvite, listInvites, previewInvite, revokeInvite } from '../../services/invites.js'
import { projectBundle } from '../../services/projects.js'
import { joinProjectGroup } from '../../services/group-join.js'

const createInviteSchema = z.object({
  role: z.enum(['maintainer', 'member', 'viewer']).default('member'),
  expiresInHours: z.number().int().min(1).max(720).default(72),
  maxUses: z.number().int().min(1).max(1000).default(50),
})

export function registerInviteRoutes(app: FastifyInstance, ctx: AppContext): void {
  const publicRateLimit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }

  app.get('/v1/invites/:token', publicRateLimit, async (request) => {
    const token = pathParam(request, 'token')
    const invite = await previewInvite(ctx, token)
    if (!invite.group) return { invite }
    return {
      invite: {
        ...invite,
        group: {
          provider: invite.group.provider,
          name: invite.group.name,
          autoJoin: invite.group.autoJoin,
        },
      },
    }
  })

  app.post('/v1/invites/:token/accept', publicRateLimit, async (request, reply) => {
    const user = requireUser(request)
    const token = pathParam(request, 'token')
    const result = await acceptInvite(ctx, token, user)
    // §4.2 step 5: try to add the new member to the bound group; if the
    // platform cannot do it, the response carries the group QR / invite link.
    const group = await joinProjectGroup(ctx, result.projectId, user)
    reply.code(result.alreadyMember ? 200 : 201)
    return {
      project: await projectBundle(ctx, result.projectId, user),
      role: result.role,
      alreadyMember: result.alreadyMember,
      group,
    }
  })

  app.get('/v1/projects/:id/invites', async (request) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'maintainer')
    return { items: await listInvites(ctx, projectId) }
  })

  app.post('/v1/projects/:id/invites', async (request, reply) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'owner')
    const body = parseBody(createInviteSchema, request)
    const { invite, token } = await createInvite(ctx, projectId, user, body)
    reply.code(201)
    return { invite, token }
  })

  app.delete('/v1/projects/:id/invites/:inviteId', async (request, reply) => {
    const user = requireUser(request)
    const projectId = uuidParam(request)
    await requireProjectAccess(ctx, projectId, user.id, user.isAdmin, 'owner')
    await revokeInvite(ctx, projectId, uuidParam(request, 'inviteId'), user)
    reply.code(204)
    return null
  })
}
