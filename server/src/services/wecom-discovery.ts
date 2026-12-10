import { and, eq } from 'drizzle-orm'
import type { AppContext } from '../app/context.js'
import type { Database } from '../db/client.js'
import { channels, identities, projectMembers, projects } from '../db/schema.js'
import { newId } from '../domain/ids.js'
import { ensureDesktopOwner, updateDesktopSettings } from './desktop.js'

export interface DiscoveredWecomChat {
  chatId: string
  senderExternalId: string
  lastMessage: string
  seenAt: string
}

const MAX_DISCOVERED_CHATS = 20

export class WecomDiscoveryStore {
  private readonly chats = new Map<string, DiscoveredWecomChat>()

  record(entry: DiscoveredWecomChat): void {
    const chatId = entry.chatId.trim()
    if (!chatId || chatId.startsWith('p2p:')) return
    if (this.chats.has(chatId)) {
      this.chats.delete(chatId)
    } else if (this.chats.size >= MAX_DISCOVERED_CHATS) {
      const oldestKey = this.chats.keys().next().value
      if (oldestKey) this.chats.delete(oldestKey)
    }
    this.chats.set(chatId, { ...entry, chatId })
  }

  remove(chatId: string): void {
    this.chats.delete(chatId.trim())
  }

  async listUnbound(db: Database): Promise<DiscoveredWecomChat[]> {
    if (this.chats.size === 0) return []
    const activeChannels = await db
      .select({ externalChatId: channels.externalChatId })
      .from(channels)
      .where(and(eq(channels.provider, 'wecom'), eq(channels.status, 'active')))
    const bound = new Set(activeChannels.map((row) => row.externalChatId))
    const items: DiscoveredWecomChat[] = []
    for (const chat of this.chats.values()) {
      if (bound.has(chat.chatId)) {
        this.chats.delete(chat.chatId)
      } else {
        items.push(chat)
      }
    }
    return items.sort((a, b) => b.seenAt.localeCompare(a.seenAt))
  }
}

export function createWecomDiscoveryStore(): WecomDiscoveryStore {
  return new WecomDiscoveryStore()
}

export async function autoClaimDesktopOwnerWecomId(ctx: AppContext, externalUserId: string): Promise<boolean> {
  const userIdExternal = externalUserId.trim()
  if (!ctx.config.DESKTOP_MODE || !userIdExternal || ctx.config.WECOM_OWNER_USER_ID?.trim()) {
    return false
  }

  const [desktopIdentity] = await ctx.db
    .select({ userId: identities.userId })
    .from(identities)
    .where(and(eq(identities.provider, 'desktop'), eq(identities.externalId, 'local-owner')))
    .limit(1)

  const desktopUser = desktopIdentity
    ? { id: desktopIdentity.userId, name: 'Desktop Owner' }
    : await ensureDesktopOwner(ctx)

  const [existingOwnerWecom] = await ctx.db
    .select({ externalId: identities.externalId })
    .from(identities)
    .where(and(eq(identities.userId, desktopUser.id), eq(identities.provider, 'wecom')))
    .limit(1)
  if (existingOwnerWecom) return false

  const [existingClaimed] = await ctx.db
    .select({ userId: identities.userId })
    .from(identities)
    .where(and(eq(identities.provider, 'wecom'), eq(identities.externalId, userIdExternal)))
    .limit(1)
  if (existingClaimed && existingClaimed.userId !== desktopUser.id) {
    return false
  }

  await ctx.db
    .insert(identities)
    .values({
      id: newId(),
      userId: desktopUser.id,
      provider: 'wecom',
      externalId: userIdExternal,
      displayName: desktopUser.name,
      createdAt: ctx.now(),
    })
    .onConflictDoNothing()

  ctx.config.WECOM_OWNER_USER_ID = userIdExternal
  if (ctx.config.NODE_ENV !== 'test' || Boolean(process.env.SUPERAGENT_ENV_FILE)) {
    await updateDesktopSettings(ctx, { WECOM_OWNER_USER_ID: userIdExternal }).catch((error) => {
      ctx.log.warn({ err: error }, 'failed to persist auto-claimed WECOM_OWNER_USER_ID')
    })
  }

  const allProjects = await ctx.db.select({ id: projects.id }).from(projects)
  for (const proj of allProjects) {
    await ctx.db
      .insert(projectMembers)
      .values({
        id: newId(),
        projectId: proj.id,
        userId: desktopUser.id,
        role: 'owner',
        joinedAt: ctx.now(),
      })
      .onConflictDoNothing()
  }

  ctx.log.info({ wecomUserId: userIdExternal, userId: desktopUser.id }, 'auto-claimed desktop owner WeCom identity')
  return true
}
