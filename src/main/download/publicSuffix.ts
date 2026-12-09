import { parse } from 'tldts'

export interface DomainSuffixInfo {
  publicSuffix: string
  registrableDomain: string
  isPrivateSuffix: boolean
  isIcann: boolean
}

const EMPTY_DOMAIN_INFO: DomainSuffixInfo = {
  publicSuffix: '',
  registrableDomain: '',
  isPrivateSuffix: false,
  isIcann: false
}

const LOCAL_SPECIAL_SUFFIXES = ['.localhost', '.local', '.internal', '.test'] as const

function isValidLabelCharCode(code: number): boolean {
  if (code >= 0x80) return code !== 0xfeff
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2d
  )
}

function isLocalSpecialHostname(hostname: string): boolean {
  if (hostname === 'localhost') return true
  return LOCAL_SPECIAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
}

function hasValidHostnameLabels(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false
  const labels = hostname.split('.')
  if (labels.length === 0) return false
  return labels.every((label) => {
    if (label.length === 0 || label.length > 63) return false
    if (label.startsWith('-') || label.endsWith('-')) return false
    for (let i = 0; i < label.length; i++) {
      if (!isValidLabelCharCode(label.charCodeAt(i))) return false
    }
    return true
  })
}

/**
 * Resolves Public Suffix List (PSL) metadata for a single hostname locally
 * using the bundled tldts trie (both ICANN and private suffixes).
 */
export function parseDomainInfo(hostname: string): DomainSuffixInfo {
  const trimmed = hostname.trim()
  if (!trimmed || trimmed.startsWith('.') || trimmed.includes('..') || /[\s/?#@\\]/.test(trimmed)) {
    return EMPTY_DOMAIN_INFO
  }

  const withoutTrailingDot = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed
  if (!withoutTrailingDot) {
    return EMPTY_DOMAIN_INFO
  }

  // Reject host:port strings while still letting bare or bracketed IPv6 literals reach tldts.isIp.
  if (withoutTrailingDot.includes(':') && !withoutTrailingDot.startsWith('[')) {
    const colonCount = withoutTrailingDot.match(/:/g)?.length ?? 0
    if (colonCount < 2) {
      return EMPTY_DOMAIN_INFO
    }
  }

  const parsed = parse(withoutTrailingDot, {
    allowPrivateDomains: true
  })

  if (!parsed.hostname || parsed.isIp || isLocalSpecialHostname(parsed.hostname)) {
    return EMPTY_DOMAIN_INFO
  }

  if (!hasValidHostnameLabels(parsed.hostname)) {
    return EMPTY_DOMAIN_INFO
  }

  const registrableDomain = parsed.domain ?? ''
  const publicSuffix = parsed.publicSuffix ?? ''

  return {
    publicSuffix,
    registrableDomain,
    isPrivateSuffix: Boolean(registrableDomain && parsed.isPrivate),
    isIcann: Boolean(registrableDomain && parsed.isIcann)
  }
}
