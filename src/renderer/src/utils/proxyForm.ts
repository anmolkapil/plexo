import { sameProxyEndpoint } from '@shared/proxy'
import type { ProxyConfig, ProxyType } from '@shared/types'

export const PROXY_TYPES: { id: ProxyType; label: string }[] = [
  { id: 'http', label: 'HTTP' },
  { id: 'https', label: 'HTTPS' },
  { id: 'socks5', label: 'SOCKS5' },
  { id: 'socks4', label: 'SOCKS4' }
]

/** A proxy form's fields as they're being typed: the port as typed, and the password only as
 * typed — a saved one never comes here (see ProxyConfig.hasPassword). */
export interface ProxyDraft {
  enabled: boolean
  type: ProxyType
  host: string
  port: string
  username: string
  /** Typed over the saved one, '' meaning keep it — unless clearPassword says otherwise. */
  password: string
  clearPassword: boolean
}

/** A draft from a saved proxy, as a form starts with it: everything but the password. */
export function draftFromProxy(proxy: ProxyConfig | undefined): ProxyDraft {
  return {
    enabled: Boolean(proxy?.enabled),
    type: proxy?.type ?? 'http',
    host: proxy?.host ?? '',
    port: proxy?.port ? String(proxy.port) : '',
    username: proxy?.username ?? '',
    password: '',
    clearPassword: false
  }
}

/** The draft's port as a connection would use it: what's typed, or the protocol's usual one. */
export function parsedProxyPort(port: string, type: ProxyType): number {
  const parsed = parseInt(port.trim(), 10)
  const fallback = type.startsWith('socks') ? 1080 : 8080
  return !isNaN(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback
}

/** The draft as it would be saved: the endpoint plus a password only as typed — none keeps the
 * saved one, '' clears it (main settles which, see main/settings.ts). */
export function proxyFromDraft(draft: ProxyDraft): ProxyConfig | undefined {
  const host = draft.host.trim()
  const username = draft.username.trim() || undefined
  if (!draft.enabled && host.length === 0) return undefined
  return {
    enabled: draft.enabled,
    type: draft.type,
    host,
    port: parsedProxyPort(draft.port, draft.type),
    username,
    password: draft.password !== '' ? draft.password : draft.clearPassword ? '' : undefined
  }
}

/** Whether a saved password still belongs to what the form shows: only for the same proxy and
 * username (see sameProxyEndpoint). */
export function formKeepsPassword(saved: ProxyConfig, draft: ProxyDraft): boolean {
  return sameProxyEndpoint(saved, {
    type: draft.type,
    host: draft.host.trim(),
    port: parsedProxyPort(draft.port, draft.type),
    username: draft.username.trim() || undefined
  })
}
