import QRCode from 'qrcode'
import { AppError } from '../errors.js'

export interface WecomQrSession {
  scode: string
  authUrl: string
  qrDataUrl: string
  pageUrl: string
}

export type WecomQrPollResult =
  | { status: 'pending' }
  | { status: 'scanned' }
  | { status: 'expired' }
  | { status: 'success'; botId: string; secret: string }

export function getPlatCode(platform: string = process.platform): number {
  switch (platform) {
    case 'darwin':
      return 1
    case 'win32':
      return 2
    case 'linux':
      return 3
    default:
      return 0
  }
}

export async function generateWecomBotQr(
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WecomQrSession> {
  const url = `https://work.weixin.qq.com/ai/qc/generate?source=wecom-cli&plat=${getPlatCode()}`
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) {
    throw new AppError(502, 'internal', `获取企业微信扫码二维码失败（HTTP ${response.status}）`)
  }
  const payload = (await response.json().catch(() => null)) as {
    data?: { scode?: string; auth_url?: string }
  } | null
  const scode = payload?.data?.scode?.trim()
  const authUrl = payload?.data?.auth_url?.trim()
  if (!scode || !authUrl) {
    throw new AppError(502, 'internal', '企业微信二维码接口返回格式异常')
  }
  const qrDataUrl = await QRCode.toDataURL(authUrl, {
    margin: 2,
    width: 280,
    errorCorrectionLevel: 'M',
  })
  return {
    scode,
    authUrl,
    qrDataUrl,
    pageUrl: `https://work.weixin.qq.com/ai/qc/gen?source=wecom-cli&scode=${encodeURIComponent(scode)}`,
  }
}

export async function queryWecomBotQr(
  scode: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WecomQrPollResult> {
  const trimmed = scode.trim()
  if (!trimmed) {
    throw new AppError(400, 'bad_request', '缺少扫码会话 scode')
  }
  const url = `https://work.weixin.qq.com/ai/qc/query_result?scode=${encodeURIComponent(trimmed)}`
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) {
    throw new AppError(502, 'internal', `查询企业微信扫码状态失败（HTTP ${response.status}）`)
  }
  const payload = (await response.json().catch(() => null)) as {
    data?: {
      status?: string
      bot_info?: { botid?: string; secret?: string }
    }
  } | null
  const status = payload?.data?.status
  if (status === 'success') {
    const botId = payload?.data?.bot_info?.botid?.trim()
    const secret = payload?.data?.bot_info?.secret?.trim()
    if (!botId || !secret) {
      throw new AppError(502, 'internal', '扫码成功但未返回 Bot 凭据')
    }
    return { status: 'success', botId, secret }
  }
  if (status === 'expired' || status === 'timeout' || status === 'cancel') {
    return { status: 'expired' }
  }
  if (status === 'scanned' || status === 'confirming') {
    return { status: 'scanned' }
  }
  return { status: 'pending' }
}
