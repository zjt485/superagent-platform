import { lookup } from 'node:dns/promises'
import net from 'node:net'

export interface SafeUrlOptions {
  allowPrivate?: boolean
  skipDnsLookup?: boolean
}

export interface SafeFetchOptions extends SafeUrlOptions {
  maxRedirects?: number
}

export interface SafeFetchInit extends RequestInit {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    value = (value << 8) | num
  }
  return value >>> 0
}

function isBlockedIpv4(ip: string): boolean {
  const n = parseIpv4(ip)
  if (n === null) return true
  const a = (n >>> 24) & 0xff
  const b = (n >>> 16) & 0xff
  if (a === 0) return true // 0.0.0.0/8 unspecified
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a >= 224) return true // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false
}

function expandIpv6(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%')
  const ip = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw
  const halves = ip.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4(token)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }

  const left = parseSide(halves[0] ?? '')
  if (!left) return null
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parseSide(halves[1] ?? '')
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip)
  if (!groups) return true
  const isAllZero = groups.every((g) => g === 0)
  if (isAllZero) return true // :: unspecified
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
  if (isLoopback) return true // ::1 loopback

  // IPv4-mapped IPv6 ::ffff:a.b.c.d (0:0:0:0:0:ffff:xxxx:yyyy)
  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  if (isIpv4Mapped) {
    const hi = groups[6]!
    const lo = groups[7]!
    const ipv4 = `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`
    return isBlockedIpv4(ipv4)
  }

  // IPv4-compatible ::a.b.c.d
  const isIpv4Compat =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  if (isIpv4Compat) {
    const hi = groups[6]!
    const lo = groups[7]!
    const ipv4 = `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`
    return isBlockedIpv4(ipv4)
  }

  const first = groups[0]!
  if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true // ff00::/8 multicast
  return false
}

export function isBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').trim()
  const family = net.isIP(clean)
  if (family === 4) return isBlockedIpv4(clean)
  if (family === 6) return isBlockedIpv6(clean)
  return true
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.replace(/\.+$/, '').toLowerCase()
  if (!normalized) return true
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized === '0.0.0.0'
  ) {
    return true
  }
  return false
}

/**
 * Validates that a URL uses http/https without embedded credentials and, unless
 * `allowPrivate` is true, does not resolve to loopback, RFC1918, link-local,
 * CGNAT, ULA, or metadata addresses.
 */
export async function assertSafeHttpUrl(rawUrl: string, options: SafeUrlOptions = {}): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`invalid URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported URL scheme: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL must not contain embedded credentials')
  }
  if (options.allowPrivate) return parsed

  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isBlockedHostname(cleanHost)) {
    throw new Error(`blocked private/local host: ${parsed.hostname}`)
  }

  const ipFamily = net.isIP(cleanHost)
  if (ipFamily !== 0) {
    if (isBlockedIp(cleanHost)) {
      throw new Error(`blocked private/reserved IP: ${cleanHost}`)
    }
    return parsed
  }

  if (!options.skipDnsLookup) {
    const records = await lookup(cleanHost, { all: true })
    if (records.length === 0) {
      throw new Error(`DNS lookup returned no addresses for ${cleanHost}`)
    }
    for (const record of records) {
      if (isBlockedIp(record.address)) {
        throw new Error(`blocked DNS resolution for ${cleanHost} -> ${record.address}`)
      }
    }
  }

  return parsed
}

/**
 * Reads a fetch Response as UTF-8 text while enforcing a hard byte limit.
 */
export async function readTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get('content-length')
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`response body exceeds ${maxBytes} bytes limit`)
    }
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new Error(`response body exceeds ${maxBytes} bytes limit`)
    }
    return buf.toString('utf8')
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const chunks: string[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`response body exceeds ${maxBytes} bytes limit`)
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join('')
  } finally {
    reader.releaseLock()
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Performs an SSRF-safe outbound HTTP request with timeout and validated
 * manual redirect handling (up to `maxRedirects`, default 5).
 */
export async function safeFetch(
  rawUrl: string | URL,
  init: SafeFetchInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const { fetchImpl = globalThis.fetch, timeoutMs = 20_000, signal: userSignal, ...restInit } = init
  const maxRedirects = options.maxRedirects ?? 5

  let currentUrl = (await assertSafeHttpUrl(String(rawUrl), options)).toString()
  let method = (restInit.method ?? 'GET').toUpperCase()
  let body = restInit.body

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = userSignal ? AbortSignal.any([userSignal, timeoutSignal]) : timeoutSignal

    const response = await fetchImpl(currentUrl, {
      ...restInit,
      method,
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
      signal,
    })

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response
    }

    const location = response.headers.get('location')
    await response.body?.cancel().catch(() => {})
    if (!location) {
      return response
    }
    if (hop === maxRedirects) {
      throw new Error(`too many redirects (>${maxRedirects})`)
    }

    const nextUrl = new URL(location, currentUrl).toString()
    currentUrl = (await assertSafeHttpUrl(nextUrl, options)).toString()

    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
  }

  throw new Error(`too many redirects (>${maxRedirects})`)
}
