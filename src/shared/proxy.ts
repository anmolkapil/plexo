import type { ProxyConfig, ProxyType } from './types'

type Endpoint = Omit<Pick<ProxyConfig, 'type' | 'host' | 'port' | 'username'>, 'type'> & {
  type: string
}

const VALID_PROXY_TYPES: readonly ProxyType[] = ['http', 'https', 'socks4', 'socks5']

/** A proxy from anywhere untrusted — the window, a download's saved manifest — as a connection
 * could use it, or undefined when it isn't one. Nothing a connection needs is guessed at: a
 * blank host stays blank (the connection will say so), and a password is kept only as given. */
export function sanitizeProxyConfig(value: unknown): ProxyConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const given = value as Record<string, unknown>
  const enabled = typeof given.enabled === 'boolean' ? given.enabled : false
  const type =
    typeof given.type === 'string' && (VALID_PROXY_TYPES as readonly string[]).includes(given.type)
      ? (given.type as ProxyType)
      : 'http'
  const host = typeof given.host === 'string' ? given.host.trim() : ''
  const port =
    typeof given.port === 'number' &&
    Number.isInteger(given.port) &&
    given.port >= 1 &&
    given.port <= 65535
      ? given.port
      : 8080
  const username =
    typeof given.username === 'string' && given.username.length > 0 ? given.username : undefined
  const password =
    typeof given.password === 'string' && given.password.length > 0 ? given.password : undefined
  return {
    enabled,
    type,
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {})
  }
}

/** A host as typed, compared: an IPv6 address with or without its brackets, any case. */
function comparableHost(host: string): string {
  return host
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
}

/** Whether a saved proxy password may go to `next`: only to the proxy and account it was saved
 * for, as with the news server's (see UsenetServerDialog's keepsPassword). A changed type, host,
 * port or username has to have it typed again. */
export function sameProxyEndpoint(saved: Endpoint, next: Endpoint): boolean {
  return (
    saved.type === next.type &&
    comparableHost(saved.host) === comparableHost(next.host) &&
    saved.port === next.port &&
    (saved.username?.trim() || undefined) === (next.username?.trim() || undefined)
  )
}
