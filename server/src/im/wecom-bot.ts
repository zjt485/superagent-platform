import AiBot, { generateReqId, type MixedMessage, type TextMessage, type VoiceMessage, type WsFrame } from '@wecom/aibot-node-sdk'
import type { AppContext } from '../app/context.js'
import type { InboundEvent } from '../domain/message.js'
import { ingestInboundEvent } from '../services/intake.js'
import { autoClaimDesktopOwnerWecomId } from '../services/wecom-discovery.js'
import { hasWecomBot } from '../config.js'

export interface WecomBotStatus {
  configured: boolean
  botName: string
  wsConnected: boolean
  lastConnectedAt: string | null
  lastError: string | null
}

export interface WecomBotHandle {
  sender: {
    provider: 'wecom'
    send(input: { chatId: string; text: string }): Promise<{ messageId?: string }>
  }
  getStatus(): WecomBotStatus
  stop(): Promise<void>
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textOf(frame: WsFrame): string {
  const body = frame.body as TextMessage | MixedMessage | VoiceMessage | undefined
  if (!body) return ''
  if (body.msgtype === 'text') return body.text?.content ?? ''
  if (body.msgtype === 'voice') return body.voice?.content ?? ''
  if (body.msgtype === 'mixed') {
    return (body.mixed?.msg_item ?? [])
      .map((item) => (item.msgtype === 'text' ? item.text?.content ?? '' : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

export function wecomBotTargetId(chatId: string): string {
  return chatId.startsWith('p2p:') ? chatId.slice(4) : chatId
}

export function botEventFromFrame(frame: WsFrame, botName: string): InboundEvent | null {
  const body = frame.body as TextMessage | MixedMessage | VoiceMessage | undefined
  const rawText = textOf(frame).trim()
  const content = botName
    ? rawText.replace(new RegExp(`[@＠]?${escapeRegExp(botName)}`, 'g'), ' ').replace(/\s+/g, ' ').trim()
    : rawText
  if (!body?.msgid || !content) return null
  const chatId = body.chatid ?? `p2p:${body.from.userid}`
  return {
    provider: 'wecom',
    deliveryId: body.msgid,
    eventType: 'aibot_msg_callback',
    messages: [
      {
        provider: 'wecom',
        providerMessageId: body.msgid,
        externalChatId: chatId,
        threadKey: chatId,
        sender: { externalId: body.from.userid, isBot: false },
        text: content,
        mentionBot: true,
        raw: body,
      },
    ],
    raw: body,
  }
}

/**
 * WeCom 智能机器人 long connection. Self-built appchat groups can only send;
 * this is the official receive path for group @ mentions. The bot must be
 * added to the group once by its owner (WeCom has no API to do that).
 */
export function startWecomBot(ctx: AppContext): WecomBotHandle | null {
  if (!hasWecomBot(ctx.config)) return null

  const client = new AiBot.WSClient({
    botId: ctx.config.WECOM_BOT_ID as string,
    secret: ctx.config.WECOM_BOT_SECRET as string,
    ...(ctx.config.WECOM_BOT_WS_URL ? { wsUrl: ctx.config.WECOM_BOT_WS_URL } : {}),
    maxReconnectAttempts: -1,
    logger: {
      debug: (message, ...args) => ctx.log.debug({ args }, message),
      info: (message, ...args) => ctx.log.info({ args }, message),
      warn: (message, ...args) => ctx.log.warn({ args }, message),
      error: (message, ...args) => ctx.log.error({ args }, message),
    },
  })

  let wsConnected = false
  let lastConnectedAt: string | null = null
  let lastError: string | null = null
  const lastGuideReplyAt = new Map<string, number>()

  const shouldSendGuideReply = (chatId: string, cooldownMs: number): boolean => {
    const now = Date.now()
    const prev = lastGuideReplyAt.get(chatId)
    if (prev && now - prev < cooldownMs) return false
    lastGuideReplyAt.set(chatId, now)
    if (lastGuideReplyAt.size > 200) {
      const oldest = lastGuideReplyAt.keys().next().value
      if (oldest) lastGuideReplyAt.delete(oldest)
    }
    return true
  }

  client.on('authenticated', () => {
    wsConnected = true
    lastConnectedAt = new Date().toISOString()
    lastError = null
    ctx.log.info('wecom smart robot authenticated')
  })
  client.on('disconnected', (reason) => {
    wsConnected = false
    lastError = typeof reason === 'string' ? reason : 'disconnected'
    ctx.log.warn({ reason }, 'wecom smart robot disconnected')
  })
  client.on('error', (error) => {
    wsConnected = false
    lastError = error instanceof Error ? error.message : String(error)
    ctx.log.error({ err: error }, 'wecom smart robot error')
  })

  client.on('event.enter_chat', (frame) => {
    void (async () => {
      const userid = frame.body?.from?.userid?.trim()
      if (userid && ctx.config.DESKTOP_MODE) {
        await autoClaimDesktopOwnerWecomId(ctx, userid).catch((error) =>
          ctx.log.warn({ err: error }, 'auto-claim on enter_chat failed'),
        )
      }
      await client
        .replyWelcome(frame, {
          msgtype: 'text',
          text: {
            content:
              '你好！已连接到本地 Superagent 桌面工作台。你可以把我拉进任意项目群并 @我 说一句话，即可在桌面端一键绑定项目。',
          },
        })
        .catch(() => {})
    })()
  })

  const handle = (frame: WsFrame): void => {
    void (async () => {
      const event = botEventFromFrame(frame, ctx.config.WECOM_BOT_NAME)
      if (!event) return
      const first = event.messages[0]
      if (ctx.config.DESKTOP_MODE && first?.sender.externalId) {
        await autoClaimDesktopOwnerWecomId(ctx, first.sender.externalId).catch(() => false)
      }
      const results = await ingestInboundEvent(ctx, event)
      if (results[0]?.reason === 'not_project_chat' && first) {
        if (!first.externalChatId.startsWith('p2p:')) {
          ctx.wecomDiscovery?.record({
            chatId: first.externalChatId,
            senderExternalId: first.sender.externalId,
            lastMessage: first.text.slice(0, 120),
            seenAt: new Date().toISOString(),
          })
          if (shouldSendGuideReply(first.externalChatId, 5 * 60_000)) {
            await client
              .sendMessage(wecomBotTargetId(first.externalChatId), {
                msgtype: 'markdown',
                markdown: {
                  content:
                    '👋 我已加入本群！请打开电脑上的 **Superagent 桌面端**，点击「一键绑定此群」选择对应项目即可开始协作。',
                },
              })
              .catch(() => {})
          }
        } else if (shouldSendGuideReply(first.externalChatId, 2 * 60_000)) {
          await client
            .sendMessage(wecomBotTargetId(first.externalChatId), {
              msgtype: 'markdown',
              markdown: {
                content:
                  '👋 已收到消息并完成企业负责人关联！请把我拉进项目群并 @我 说一句话，然后就能在桌面端一键绑定该项目群。',
              },
            })
            .catch(() => {})
        }
      }
      ctx.log.info(
        {
          msgId: event.deliveryId,
          chatId: first?.externalChatId,
          senderId: first?.sender.externalId,
          text: first?.text.slice(0, 120),
          results,
        },
        'wecom bot message ingested',
      )
    })().catch((error) => ctx.log.error({ err: error }, 'wecom bot message handling failed'))
  }

  client.on('message.text', handle)
  client.on('message.mixed', handle)
  client.on('message.voice', handle)
  client.connect()

  return {
    sender: {
      provider: 'wecom',
      async send(input) {
        const targetId = wecomBotTargetId(input.chatId)
        await client.sendMessage(targetId, {
          msgtype: 'markdown',
          markdown: { content: input.text.slice(0, 4096) },
        })
        return { messageId: generateReqId('superagent') }
      },
    },
    getStatus(): WecomBotStatus {
      return {
        configured: true,
        botName: ctx.config.WECOM_BOT_NAME,
        wsConnected,
        lastConnectedAt,
        lastError,
      }
    },
    async stop() {
      wsConnected = false
      client.disconnect()
    },
  }
}
