/**
 * OSINT-style link analyzer: inspects a URL for phishing, malicious, or suspicious traits
 * and extracts network/protocol metadata before Plexo commits to downloading from it.
 * Runs entirely in the main process using Node.js built-ins + public RDAP — no API keys required.
 */

import {
  lookup as dnsLookup,
  resolve4 as dnsResolve4,
  resolve6 as dnsResolve6,
  resolveCname as dnsResolveCname,
  resolveMx as dnsResolveMx,
  resolveNs as dnsResolveNs,
  resolveTxt as dnsResolveTxt,
  reverse as dnsReverse
} from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { domainToUnicode, URL } from 'node:url'

import {
  DANGEROUS_EXTENSIONS,
  DECOY_EXTENSIONS,
  PHISHING_LURE_KEYWORDS,
  PROTECTED_BRANDS,
  SUSPICIOUS_TLDS,
  TRACKING_QUERY_PARAMS,
  TRUSTED_HOSTS,
  URL_SHORTENERS,
  type DnsMetadata,
  type DomainIntelMetadata,
  type HttpMetadata,
  type LinkAnalysisResult,
  type LinkIndicator,
  type RedirectHop,
  type RiskLevel,
  type SslInfo,
  type UrlMetadata
} from '../../shared/linkAnalysis'
import { parseContentDispositionFilename } from './contentDisposition'
import { fileNameFromHeaders, headerValue, type HttpHeaders } from './httpHeaders'

const MAX_REDIRECTS = 10
const DEFAULT_TIMEOUT_MS = 8_000
const DNS_TIMEOUT_MS = 4_000
const RDAP_TIMEOUT_MS = 3_500

const RISK_ORDER: readonly RiskLevel[] = ['safe', 'low', 'medium', 'high', 'critical']
const RISK_BASE_WEIGHT: Record<RiskLevel, number> = {
  safe: 0,
  low: 10,
  medium: 30,
  high: 60,
  critical: 90
}
const RISK_BONUS_WEIGHT: Record<RiskLevel, number> = {
  safe: 0,
  low: 4,
  medium: 10,
  high: 15,
  critical: 10
}

const BINARY_DOWNLOAD_EXTENSIONS = new Set([
  ...DANGEROUS_EXTENSIONS,
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.xz',
  '.bz2',
  '.7z',
  '.rar',
  '.iso',
  '.img',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
  '.appimage',
  '.pdf',
  '.bin'
])

const OPEN_REDIRECT_PARAM_NAMES = new Set([
  'redirect',
  'redirect_uri',
  'redirect_url',
  'url',
  'next',
  'dest',
  'destination',
  'target',
  'return',
  'return_to',
  'continue',
  'goto'
])

export interface DnsResolver {
  lookup(hostname: string): Promise<string[]>
  resolve4(hostname: string): Promise<string[]>
  resolve6(hostname: string): Promise<string[]>
  resolveCname(hostname: string): Promise<string[]>
  resolveNs(domain: string): Promise<string[]>
  resolveMx(domain: string): Promise<Array<{ exchange: string; priority: number }>>
  resolveTxt(name: string): Promise<string[][]>
  reverse(ip: string): Promise<string[]>
}

export interface LinkAnalysisOptions {
  timeoutMs?: number
  enableRdap?: boolean
  rdapEndpoint?: string
  dnsResolver?: DnsResolver
  skipHttpFetch?: boolean
}

const defaultDnsResolver: DnsResolver = {
  async lookup(hostname: string): Promise<string[]> {
    const results = await dnsLookup(hostname, { all: true })
    return results.map((entry) => entry.address)
  },
  resolve4: (hostname) => dnsResolve4(hostname),
  resolve6: (hostname) => dnsResolve6(hostname),
  resolveCname: (hostname) => dnsResolveCname(hostname),
  resolveNs: (domain) => dnsResolveNs(domain),
  resolveMx: (domain) => dnsResolveMx(domain),
  resolveTxt: (name) => dnsResolveTxt(name),
  reverse: (ip) => dnsReverse(ip)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(fallback)
      }
    )
  })
}

export function highestRisk(levels: RiskLevel[]): RiskLevel {
  let max = 0
  for (const level of levels) {
    const idx = RISK_ORDER.indexOf(level)
    if (idx > max) max = idx
  }
  return RISK_ORDER[max]
}

export function computeRiskScore(indicators: LinkIndicator[]): number {
  const nonSafe = indicators.filter((ind) => ind.risk !== 'safe')
  if (nonSafe.length === 0) return 0

  const highest = highestRisk(nonSafe.map((ind) => ind.risk))
  let score = RISK_BASE_WEIGHT[highest]
  let skippedHighest = false
  for (const ind of nonSafe) {
    if (!skippedHighest && ind.risk === highest) {
      skippedHighest = true
      continue
    }
    score += RISK_BONUS_WEIGHT[ind.risk]
  }
  return Math.max(0, Math.min(100, score))
}

/** Extracts the raw authority host substring before Node's URL normalizes IPv4 integer/hex forms. */
export function extractRawAuthorityHost(rawUrl: string): string {
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(rawUrl.trim())
  if (!schemeMatch) return ''
  const authority = schemeMatch[1]
  const withoutUserinfo = authority.includes('@')
    ? authority.slice(authority.lastIndexOf('@') + 1)
    : authority
  if (withoutUserinfo.startsWith('[')) {
    const closeBracket = withoutUserinfo.indexOf(']')
    return closeBracket >= 0 ? withoutUserinfo.slice(0, closeBracket + 1) : withoutUserinfo
  }
  const colonIdx = withoutUserinfo.indexOf(':')
  return colonIdx >= 0 ? withoutUserinfo.slice(0, colonIdx) : withoutUserinfo
}

export function isIpHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '')
  return (
    /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(bare) || (hostname.startsWith('[') && bare.includes(':'))
  )
}

export function isObfuscatedIpNotation(rawHost: string, normalizedHostname: string): boolean {
  if (!rawHost || !isIpHost(normalizedHostname)) return false
  const cleanRaw = rawHost.toLowerCase().replace(/^\[|\]$/g, '')
  if (cleanRaw === normalizedHostname.toLowerCase()) return false
  return (
    /^\d+$/.test(cleanRaw) || // Decimal integer IP (e.g. 2130706433)
    /0x[0-9a-f]+/i.test(cleanRaw) || // Hex IP (e.g. 0x7f000001 or 0x7f.0.0.1)
    cleanRaw.split('.').some((octet) => /^0\d+$/.test(octet)) // Octal octet (e.g. 0177.0.0.1)
  )
}

export function extractTld(hostname: string): string {
  if (!hostname || isIpHost(hostname)) return ''
  const parts = hostname.replace(/\.$/, '').split('.')
  return parts.length >= 2 ? `.${parts[parts.length - 1]}` : ''
}

/** Returns the effective registrable domain (last two labels, or three for co.uk-style suffixes). */
export function registrableDomain(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/\.$/, '')
  if (!clean || isIpHost(clean)) return clean
  const parts = clean.split('.')
  if (parts.length <= 2) return clean
  const secondLast = parts[parts.length - 2]
  if (['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'].includes(secondLast) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return parts.slice(-2).join('.')
}

export function isTrustedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  for (const trusted of TRUSTED_HOSTS) {
    if (lower === trusted || lower.endsWith(`.${trusted}`)) return true
  }
  return false
}

export function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.test') ||
    isPrivateOrReservedIp(lower)
  )
}

function parseIpv4Octets(ip: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null
}

/** Covers loopback, RFC1918 private, link-local (169.254/16), CGNAT (100.64/10), and IPv6 local. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/, '')
  const v4 = parseIpv4Octets(ip)
  if (v4) {
    const [a, b] = v4
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (ip === '::1' || ip === '::') return true
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true // Unique local IPv6 (fc00::/7)
  if (
    ip.startsWith('fe8') ||
    ip.startsWith('fe9') ||
    ip.startsWith('fea') ||
    ip.startsWith('feb')
  ) {
    return true // Link-local IPv6 (fe80::/10)
  }
  return false
}

function extractFileExtensions(name: string | null): {
  ext: string | null
  doubleExt: string | null
} {
  if (!name) return { ext: null, doubleExt: null }
  const lower = name.toLowerCase()
  const lastDot = lower.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === lower.length - 1) return { ext: null, doubleExt: null }

  const ext = lower.slice(lastDot)
  const beforeExt = lower.slice(0, lastDot)
  const prevDot = beforeExt.lastIndexOf('.')
  if (prevDot > 0) {
    const prevExt = beforeExt.slice(prevDot)
    if (DECOY_EXTENSIONS.has(prevExt) && DANGEROUS_EXTENSIONS.has(ext)) {
      return { ext, doubleExt: `${prevExt}${ext}` }
    }
  }
  return { ext, doubleExt: null }
}

function fileNameFromUrl(url: URL): string | null {
  let pathname = url.pathname
  try {
    pathname = decodeURIComponent(pathname)
  } catch {
    // Keep raw pathname when percent-encoding is malformed
  }
  const base = pathname.split('/').filter(Boolean).pop()
  return base && base.length > 0 ? base : null
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 2) return 99
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const curr = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  return prev[b.length]
}

function normalizeLeet(input: string): string {
  return input
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'l')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/rn/g, 'm')
}

function findBrandImpersonation(
  hostname: string,
  domain: string
): { brand: string; mode: 'impersonation' | 'typosquatting' } | null {
  if (isTrustedHost(hostname) || isIpHost(hostname)) return null

  const normalizedHost = normalizeLeet(hostname)
  const mainLabel = domain.split('.')[0] ?? ''
  const normalizedMainLabel = normalizeLeet(mainLabel)

  for (const entry of PROTECTED_BRANDS) {
    if (entry.legitimateDomains.some((legit) => domain === legit)) {
      continue
    }

    if (hostname.includes(entry.brand) || normalizedHost.includes(entry.brand)) {
      return { brand: entry.brand, mode: 'impersonation' }
    }

    if (entry.brand.length >= 5 && mainLabel.length >= 4) {
      if (
        levenshteinDistance(mainLabel, entry.brand) === 1 ||
        levenshteinDistance(normalizedMainLabel, entry.brand) <= 1
      ) {
        return { brand: entry.brand, mode: 'typosquatting' }
      }
    }
  }
  return null
}

function hasMixedUnicodeScripts(text: string): boolean {
  const hasLatin = /[A-Za-z]/.test(text)
  const hasCyrillic = /[\u0400-\u04FF]/.test(text)
  const hasGreek = /[\u0370-\u03FF]/.test(text)
  return hasLatin && (hasCyrillic || hasGreek)
}

export function parseUrlMetadata(url: URL, rawUrl: string): UrlMetadata {
  const hostname = url.hostname.toLowerCase()
  const rawAuthorityHost = extractRawAuthorityHost(rawUrl)
  const unicode = domainToUnicode(hostname)
  const unicodeHostname = unicode && unicode !== hostname ? unicode : null
  const fileName = fileNameFromUrl(url)
  const { ext, doubleExt } = extractFileExtensions(fileName)

  let hasTrackingParams = false
  let queryParamCount = 0
  for (const key of url.searchParams.keys()) {
    queryParamCount += 1
    const lowerKey = key.toLowerCase()
    if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) {
      hasTrackingParams = true
    }
  }

  return {
    scheme: url.protocol.replace(/:$/, '').toLowerCase(),
    hostname,
    unicodeHostname,
    registrableDomain: registrableDomain(hostname),
    tld: extractTld(hostname),
    port: url.port || null,
    fileName,
    fileExtension: ext,
    doubleExtension: doubleExt,
    queryParamCount,
    hasTrackingParams,
    hasCredentials: Boolean(url.username || url.password),
    isIpAddress: isIpHost(hostname),
    isObfuscatedIp: isObfuscatedIpNotation(rawAuthorityHost, hostname),
    isShortener: URL_SHORTENERS.has(hostname),
    isTrustedHost: isTrustedHost(hostname)
  }
}

export function analyzeUrlStructure(url: URL, rawUrl: string, meta: UrlMetadata): LinkIndicator[] {
  const indicators: LinkIndicator[] = []
  const hostname = meta.hostname

  if (meta.isObfuscatedIp) {
    indicators.push({
      id: 'obfuscated-ip',
      category: 'url-structure',
      label: 'Obfuscated IP address in URL',
      detail: `The URL encodes an IP address (${hostname}) using decimal, hexadecimal, or octal notation — a deliberate obfuscation technique used to bypass naive URL filters.`,
      risk: 'critical'
    })
  } else if (meta.isIpAddress) {
    const localIp = isPrivateOrReservedIp(hostname)
    indicators.push({
      id: 'ip-host',
      category: 'url-structure',
      label: localIp ? 'Local/private IP address as hostname' : 'Public IP address as hostname',
      detail: localIp
        ? `The URL targets a local or private IP (${hostname}). Safe for local servers, but verify you expect an internal target.`
        : 'The URL uses a raw public IP address instead of a domain name. Attackers frequently serve payloads from bare IPs to evade domain reputation filtering.',
      risk: localIp ? 'low' : 'high'
    })
  }

  if (meta.hasCredentials) {
    indicators.push({
      id: 'userinfo-trick',
      category: 'url-structure',
      label: 'URL contains embedded credentials / userinfo',
      detail:
        'The URL contains a username or password before "@". Attackers abuse this to make a link look like https://trusted.com@evil.example while actually connecting to evil.example.',
      risk: 'critical'
    })
  }

  if (hostname.split('.').some((label) => label.startsWith('xn--')) || meta.unicodeHostname) {
    const mixed = meta.unicodeHostname ? hasMixedUnicodeScripts(meta.unicodeHostname) : false
    indicators.push({
      id: 'idn-homograph',
      category: 'url-structure',
      label: mixed ? 'IDN mixed-script homograph domain' : 'Internationalized (Punycode) domain',
      detail: `Hostname "${hostname}" decodes to "${meta.unicodeHostname ?? hostname}". ${
        mixed
          ? 'It mixes multiple Unicode scripts (e.g. Cyrillic + Latin), a strong sign of a homograph spoofing attack.'
          : 'Verify the decoded domain name carefully, as lookalike Unicode characters can mimic trusted domains.'
      }`,
      risk: mixed ? 'high' : 'medium'
    })
  }

  if (SUSPICIOUS_TLDS.has(meta.tld)) {
    indicators.push({
      id: 'suspicious-tld',
      category: 'reputation',
      label: `High-risk TLD: ${meta.tld}`,
      detail: `The domain uses "${meta.tld}", a top-level domain heavily abused in phishing and disposable malware hosting (or confusable with file extensions like .zip/.mov).`,
      risk: 'medium'
    })
  }

  const labels = hostname.split('.')
  if (!meta.isIpAddress && labels.length > 4) {
    indicators.push({
      id: 'excessive-subdomains',
      category: 'url-structure',
      label: `Deep subdomain nesting (${labels.length} levels)`,
      detail:
        'Excessive subdomains are often used to embed a legitimate domain name on the left while the real domain sits on the right.',
      risk: 'medium'
    })
  }

  if (hostname.length > 50) {
    indicators.push({
      id: 'long-hostname',
      category: 'url-structure',
      label: `Unusually long hostname (${hostname.length} chars)`,
      detail:
        'Long hostnames push the true registrable domain out of sight in address bars and previews.',
      risk: 'low'
    })
  }

  if (meta.port && !['80', '443'].includes(meta.port) && !isLocalHostname(hostname)) {
    indicators.push({
      id: 'non-standard-port',
      category: 'url-structure',
      label: `Non-standard port: ${meta.port}`,
      detail:
        'The URL targets a non-standard port, which is unusual for public file distributions and sometimes used to evade filters.',
      risk: 'low'
    })
  }

  if (url.protocol === 'http:' && !isLocalHostname(hostname)) {
    indicators.push({
      id: 'no-tls',
      category: 'tls',
      label: 'Unencrypted connection (HTTP)',
      detail:
        'This URL uses plain HTTP without TLS encryption. An attacker on the network path can inspect or tamper with the downloaded file.',
      risk: 'medium'
    })
  }

  const brandMatch = findBrandImpersonation(hostname, meta.registrableDomain)
  if (brandMatch) {
    indicators.push({
      id: 'brand-impersonation',
      category: 'reputation',
      label:
        brandMatch.mode === 'typosquatting'
          ? `Possible typosquatting of "${brandMatch.brand}"`
          : `Possible brand impersonation ("${brandMatch.brand}")`,
      detail: `The hostname references or closely mimics "${brandMatch.brand}" while its registrable domain is "${meta.registrableDomain}", not an official ${brandMatch.brand} domain.`,
      risk: 'high'
    })
  }

  if (!meta.isTrustedHost && PHISHING_LURE_KEYWORDS.test(url.toString())) {
    indicators.push({
      id: 'phishing-lure-keyword',
      category: 'reputation',
      label: 'Credential-lure keyword in URL',
      detail:
        'The URL contains terms commonly seen in phishing/credential-harvesting campaigns (e.g. login, verify, suspend, webscr) on an untrusted host.',
      risk: 'medium'
    })
  }

  if (/%25[0-9a-f]{2}|(?:%[0-9a-f]{2}){6,}/i.test(rawUrl) || /%40/.test(rawUrl)) {
    indicators.push({
      id: 'url-encoding-obfuscation',
      category: 'url-structure',
      label: 'Suspicious percent-encoding in URL',
      detail:
        'The URL uses double percent-encoding, an encoded @ symbol (%40), or heavy escaping often used to obscure payloads or evade inspection.',
      risk: 'medium'
    })
  }

  for (const [key, value] of url.searchParams.entries()) {
    if (OPEN_REDIRECT_PARAM_NAMES.has(key.toLowerCase()) && /^https?:\/\//i.test(value)) {
      try {
        const embedded = new URL(value)
        if (registrableDomain(embedded.hostname) !== meta.registrableDomain) {
          indicators.push({
            id: 'open-redirect-param',
            category: 'redirects',
            label: `External redirect parameter "${key}"`,
            detail: `Query parameter "${key}" embeds a URL on a different domain (${embedded.hostname}), an open-redirect pattern often abused in phishing links.`,
            risk: 'medium'
          })
          break
        }
      } catch {
        // Ignore non-URL query value
      }
    }
  }

  if (meta.isShortener) {
    indicators.push({
      id: 'url-shortener',
      category: 'redirects',
      label: 'URL shortener hides final destination',
      detail:
        'This link goes through a URL shortening service. Inspect the resolved final URL and redirect chain before downloading.',
      risk: 'medium'
    })
  }

  if (meta.isTrustedHost) {
    indicators.push({
      id: 'trusted-host',
      category: 'reputation',
      label: 'Known trusted download host',
      detail: `Domain "${hostname}" is on Plexo's curated list of reputable software distribution hosts and CDNs.`,
      risk: 'safe'
    })
  }

  if (meta.doubleExtension) {
    indicators.push({
      id: 'double-extension',
      category: 'url-structure',
      label: `Masqueraded double file extension (${meta.doubleExtension})`,
      detail:
        'The filename combines a benign decoy extension (e.g. .pdf/.jpg) with an executable extension — a classic malware disguise.',
      risk: 'critical'
    })
  } else if (meta.fileExtension && DANGEROUS_EXTENSIONS.has(meta.fileExtension)) {
    const trustedHttps = meta.isTrustedHost && url.protocol === 'https:'
    indicators.push({
      id: 'dangerous-extension',
      category: 'url-structure',
      label: `Executable/script file type (${meta.fileExtension})`,
      detail: trustedHttps
        ? `The target file ends in "${meta.fileExtension}" (executable/script), served from a known trusted host over HTTPS.`
        : `The download target ends in "${meta.fileExtension}", an executable or script format. Only proceed if you trust the publisher.`,
      risk: trustedHttps ? 'low' : 'medium'
    })
  }

  return indicators
}

// ─── SSL / TLS inspection ─────────────────────────────────────────────────────

function parseAltNames(rawAltName: string | undefined): string[] {
  if (!rawAltName) return []
  return rawAltName
    .split(',')
    .map((entry) => entry.trim().replace(/^(?:DNS|IP Address):/i, ''))
    .filter(Boolean)
}

function buildSslInfoFromSocket(socket: TLSSocket): SslInfo | null {
  try {
    const cert = socket.getPeerCertificate()
    if (!cert || !cert.subject) return null
    const validTo = new Date(cert.valid_to)
    const daysRemaining = Number.isNaN(validTo.getTime())
      ? 0
      : Math.floor((validTo.getTime() - Date.now()) / (1000 * 60 * 60 * 24))
    const pickFirst = (value: string | string[] | undefined): string | undefined =>
      Array.isArray(value) ? value[0] : value
    const issuerCN = pickFirst(cert.issuer?.CN) || pickFirst(cert.issuer?.O) || 'Unknown'
    const subjectCN = pickFirst(cert.subject?.CN) || pickFirst(cert.subject?.O) || 'Unknown'
    const authError = socket.authorizationError ? String(socket.authorizationError) : null
    const selfSigned =
      issuerCN === subjectCN || Boolean(authError && /SELF_SIGNED_CERT/i.test(authError))

    return {
      issuer: issuerCN,
      subject: subjectCN,
      subjectAltNames: parseAltNames(cert.subjectaltname),
      validFrom: cert.valid_from,
      validTo: cert.valid_to,
      daysRemaining,
      selfSigned,
      trusted: socket.authorized,
      authorizationError: authError,
      protocol: socket.getProtocol() || 'unknown',
      fingerprint256: cert.fingerprint256 || null
    }
  } catch {
    return null
  }
}

function inspectSsl(url: URL, timeoutMs: number): Promise<SslInfo | null> {
  if (url.protocol !== 'https:') return Promise.resolve(null)
  return new Promise((resolve) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const req = httpsRequest(
      {
        method: 'HEAD',
        hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}` || '/',
        servername: isIpHost(url.hostname) ? undefined : hostname,
        headers: { 'User-Agent': 'Plexo/1.0 LinkAnalyzer' },
        rejectUnauthorized: false // Needed so we can inspect expired/self-signed certs
      },
      (res) => {
        const info = buildSslInfoFromSocket(res.socket as TLSSocket)
        res.destroy()
        resolve(info)
      }
    )
    req.on('error', () => resolve(null))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      resolve(null)
    })
    req.end()
  })
}

// ─── HTTP metadata + redirect chain tracing ──────────────────────────────────

function detectCdnProvider(headers: HttpHeaders): string | null {
  if (headerValue(headers, 'cf-ray')) return 'Cloudflare'
  if (headerValue(headers, 'x-amz-cf-id')) return 'AWS CloudFront'
  if (headerValue(headers, 'x-amz-request-id')) return 'AWS S3'
  if (headerValue(headers, 'x-github-request-id')) return 'GitHub CDN'
  if (headerValue(headers, 'x-vercel-id')) return 'Vercel'
  if (headerValue(headers, 'x-azure-ref')) return 'Azure Front Door'
  if (headerValue(headers, 'x-fastly-request-id')) return 'Fastly'
  const server = (headerValue(headers, 'server') ?? '').toLowerCase()
  if (server.includes('cloudflare')) return 'Cloudflare'
  if (server.includes('cloudfront')) return 'AWS CloudFront'
  if (server.includes('akamai')) return 'Akamai'
  return null
}

function extractHttpMetadata(
  statusCode: number,
  headers: HttpHeaders,
  finalUrl: URL
): HttpMetadata {
  const rawLen = headerValue(headers, 'content-length')
  const parsedLen = rawLen !== undefined && /^\d+$/.test(rawLen) ? Number(rawLen) : null
  const contentDisposition = headerValue(headers, 'content-disposition') ?? null
  const fileName = contentDisposition
    ? (parseContentDispositionFilename(contentDisposition) ??
      fileNameFromHeaders(headers, finalUrl))
    : fileNameFromHeaders(headers, finalUrl)

  return {
    statusCode,
    server: headerValue(headers, 'server') ?? null,
    contentType: headerValue(headers, 'content-type') ?? null,
    contentLength: parsedLen,
    contentDisposition,
    fileName,
    etag: headerValue(headers, 'etag') ?? null,
    lastModified: headerValue(headers, 'last-modified') ?? null,
    poweredBy: headerValue(headers, 'x-powered-by') ?? null,
    cdnProvider: detectCdnProvider(headers),
    securityHeaders: {
      hsts: Boolean(headerValue(headers, 'strict-transport-security')),
      csp: Boolean(headerValue(headers, 'content-security-policy')),
      xContentTypeOptions:
        (headerValue(headers, 'x-content-type-options') ?? '').toLowerCase() === 'nosniff',
      xFrameOptions: Boolean(headerValue(headers, 'x-frame-options'))
    }
  }
}

interface HttpTraceResult {
  hops: RedirectHop[]
  finalUrl: URL
  httpMetadata: HttpMetadata | null
  sslFromTrace: SslInfo | null
  redirectLoop: boolean
  unsafeRedirectScheme: string | null
  traceError: string | null
}

function sendSingleProbe(
  current: URL,
  method: 'HEAD' | 'GET',
  timeoutMs: number
): Promise<{ statusCode: number; headers: HttpHeaders; ssl: SslInfo | null }> {
  return new Promise((resolve, reject) => {
    const hostname = current.hostname.replace(/^\[|\]$/g, '')
    const headers: Record<string, string> = { 'User-Agent': 'Plexo/1.0 LinkAnalyzer' }
    if (method === 'GET') headers['Range'] = 'bytes=0-0'

    const options = {
      method,
      hostname,
      port: current.port || undefined,
      path: `${current.pathname}${current.search}`,
      headers
    }

    const req =
      current.protocol === 'https:'
        ? httpsRequest({ ...options, rejectUnauthorized: false }, (res) => {
            const ssl = buildSslInfoFromSocket(res.socket as TLSSocket)
            res.destroy()
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers as HttpHeaders,
              ssl
            })
          })
        : httpRequest(options, (res) => {
            res.destroy()
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers as HttpHeaders,
              ssl: null
            })
          })

    req.on('error', reject)
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out connecting to ${current.hostname}`))
    })
    req.end()
  })
}

async function traceRedirectsAndHeaders(
  rawUrl: string,
  timeoutMs: number
): Promise<HttpTraceResult> {
  const hops: RedirectHop[] = []
  const visited = new Set<string>()
  let current = new URL(rawUrl)
  let lastSsl: SslInfo | null = null

  for (let depth = 0; depth <= MAX_REDIRECTS; depth += 1) {
    visited.add(current.toString())
    try {
      let response = await sendSingleProbe(current, 'HEAD', timeoutMs)
      if (response.statusCode === 405 || response.statusCode === 501) {
        response = await sendSingleProbe(current, 'GET', timeoutMs)
      }
      if (response.ssl) lastSsl = response.ssl

      const code = response.statusCode
      hops.push({ url: current.toString(), statusCode: code })

      const location = headerValue(response.headers, 'location')
      if (code >= 300 && code < 400 && location) {
        let next: URL
        try {
          next = new URL(location, current)
        } catch {
          return {
            hops,
            finalUrl: current,
            httpMetadata: extractHttpMetadata(code, response.headers, current),
            sslFromTrace: lastSsl,
            redirectLoop: false,
            unsafeRedirectScheme: null,
            traceError: null
          }
        }

        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          return {
            hops,
            finalUrl: current,
            httpMetadata: extractHttpMetadata(code, response.headers, current),
            sslFromTrace: lastSsl,
            redirectLoop: false,
            unsafeRedirectScheme: next.protocol.replace(/:$/, ''),
            traceError: null
          }
        }

        if (visited.has(next.toString())) {
          return {
            hops,
            finalUrl: next,
            httpMetadata: null,
            sslFromTrace: lastSsl,
            redirectLoop: true,
            unsafeRedirectScheme: null,
            traceError: null
          }
        }

        current = next
        continue
      }

      return {
        hops,
        finalUrl: current,
        httpMetadata: extractHttpMetadata(code, response.headers, current),
        sslFromTrace: lastSsl,
        redirectLoop: false,
        unsafeRedirectScheme: null,
        traceError: null
      }
    } catch (error) {
      hops.push({ url: current.toString(), statusCode: 0 })
      return {
        hops,
        finalUrl: current,
        httpMetadata: null,
        sslFromTrace: lastSsl,
        redirectLoop: false,
        unsafeRedirectScheme: null,
        traceError: error instanceof Error ? error.message : String(error)
      }
    }
  }

  return {
    hops,
    finalUrl: current,
    httpMetadata: null,
    sslFromTrace: lastSsl,
    redirectLoop: false,
    unsafeRedirectScheme: null,
    traceError: 'Exceeded maximum redirect hops'
  }
}

function analyzeRedirects(trace: HttpTraceResult, originalUrl: URL): LinkIndicator[] {
  const indicators: LinkIndicator[] = []
  const { hops } = trace

  if (trace.unsafeRedirectScheme) {
    indicators.push({
      id: 'unsafe-redirect-scheme',
      category: 'redirects',
      label: `Dangerous redirect to "${trace.unsafeRedirectScheme}:" scheme`,
      detail: `The server attempted to redirect an HTTP(S) download link to "${trace.unsafeRedirectScheme}:", which is blocked for security.`,
      risk: 'critical'
    })
  }

  if (trace.redirectLoop) {
    indicators.push({
      id: 'redirect-loop',
      category: 'redirects',
      label: 'Redirect loop detected',
      detail: 'The link redirects back onto a previously visited URL.',
      risk: 'high'
    })
  }

  const redirectCount = hops.filter((hop) => hop.statusCode >= 300 && hop.statusCode < 400).length
  if (redirectCount > 3) {
    indicators.push({
      id: 'excessive-redirects',
      category: 'redirects',
      label: `Long redirect chain (${redirectCount} hops)`,
      detail:
        'An unusually long redirect chain can indicate traffic laundering or URL obfuscation before delivering the payload.',
      risk: 'medium'
    })
  }

  const origDomain = registrableDomain(originalUrl.hostname)
  const finalDomain = registrableDomain(trace.finalUrl.hostname)
  if (origDomain && finalDomain && finalDomain !== origDomain) {
    const finalTrusted = isTrustedHost(trace.finalUrl.hostname)
    indicators.push({
      id: 'cross-domain-redirect',
      category: 'redirects',
      label: `Redirects to another domain (${finalDomain})`,
      detail: finalTrusted
        ? `The link redirects from "${origDomain}" to trusted CDN/host "${trace.finalUrl.hostname}".`
        : `The final destination domain "${trace.finalUrl.hostname}" differs from the initial domain "${originalUrl.hostname}". Verify this redirect target is expected.`,
      risk: finalTrusted ? 'low' : 'medium'
    })
  }

  if (!isLocalHostname(originalUrl.hostname) && isPrivateOrReservedIp(trace.finalUrl.hostname)) {
    indicators.push({
      id: 'ssrf-redirect',
      category: 'redirects',
      label: 'Public link redirects to private/local IP',
      detail: `External URL "${originalUrl.hostname}" redirected to internal address "${trace.finalUrl.hostname}", matching SSRF behavior.`,
      risk: 'critical'
    })
  }

  for (let i = 1; i < hops.length; i++) {
    try {
      const prev = new URL(hops[i - 1].url)
      const curr = new URL(hops[i].url)
      if (prev.protocol === 'https:' && curr.protocol === 'http:') {
        indicators.push({
          id: 'protocol-downgrade',
          category: 'redirects',
          label: 'HTTPS -> HTTP protocol downgrade',
          detail:
            'A redirect in the chain downgraded an encrypted HTTPS link to unencrypted HTTP, exposing the download to tampering.',
          risk: 'high'
        })
        break
      }
    } catch {
      // Ignore malformed hop URL
    }
  }

  return indicators
}

function analyzeHttpMetadata(
  httpMetadata: HttpMetadata | null,
  urlMeta: UrlMetadata,
  finalUrlMeta: UrlMetadata,
  traceError: string | null
): LinkIndicator[] {
  const indicators: LinkIndicator[] = []
  if (!httpMetadata) {
    if (traceError) {
      indicators.push({
        id: 'endpoint-unreachable',
        category: 'http-metadata',
        label: 'Endpoint unreachable during metadata check',
        detail: `Could not fetch HTTP response metadata: ${traceError}`,
        risk: 'low'
      })
    }
    return indicators
  }

  if (httpMetadata.statusCode !== null && httpMetadata.statusCode >= 400) {
    indicators.push({
      id: 'http-error-status',
      category: 'http-metadata',
      label: `Server returned HTTP ${httpMetadata.statusCode}`,
      detail: `The target endpoint responded with error status ${httpMetadata.statusCode} instead of a downloadable resource.`,
      risk: 'low'
    })
  }

  const effectiveUrlMeta = finalUrlMeta.fileExtension ? finalUrlMeta : urlMeta

  if (httpMetadata.contentDisposition) {
    const dispositionName = parseContentDispositionFilename(httpMetadata.contentDisposition)
    const { ext: dispExt, doubleExt: dispDouble } = extractFileExtensions(dispositionName)
    if (dispDouble) {
      indicators.push({
        id: 'double-extension',
        category: 'http-metadata',
        label: `Content-Disposition uses double extension (${dispDouble})`,
        detail: `Server-supplied filename "${dispositionName}" disguises an executable with a benign extension.`,
        risk: 'critical'
      })
    } else if (
      effectiveUrlMeta.fileExtension &&
      DECOY_EXTENSIONS.has(effectiveUrlMeta.fileExtension) &&
      dispExt &&
      DANGEROUS_EXTENSIONS.has(dispExt)
    ) {
      indicators.push({
        id: 'header-extension-spoofing',
        category: 'http-metadata',
        label: `Filename mismatch: URL says ${effectiveUrlMeta.fileExtension}, header serves ${dispExt}`,
        detail: `The URL pretends to be "${effectiveUrlMeta.fileName}", while the server's Content-Disposition forces "${dispositionName}". This is a deceptive download trick.`,
        risk: 'critical'
      })
    } else if (
      dispExt &&
      DANGEROUS_EXTENSIONS.has(dispExt) &&
      effectiveUrlMeta.fileExtension !== dispExt
    ) {
      indicators.push({
        id: 'dangerous-extension',
        category: 'http-metadata',
        label: `Server offers executable filename (${dispositionName})`,
        detail: `The Content-Disposition header specifies an executable/script file "${dispositionName}".`,
        risk: 'medium'
      })
    }
  }

  const contentTypeLower = (httpMetadata.contentType ?? '').toLowerCase()
  const isHtmlResponse =
    contentTypeLower.includes('text/html') || contentTypeLower.includes('application/xhtml+xml')
  if (
    isHtmlResponse &&
    effectiveUrlMeta.fileExtension &&
    BINARY_DOWNLOAD_EXTENSIONS.has(effectiveUrlMeta.fileExtension)
  ) {
    indicators.push({
      id: 'content-type-mismatch',
      category: 'http-metadata',
      label: `HTML page served instead of ${effectiveUrlMeta.fileExtension} file`,
      detail: `The URL ends with "${effectiveUrlMeta.fileExtension}", but the server returned "${httpMetadata.contentType}". This often indicates a landing/login page, paywall, or phishing trap rather than a direct file.`,
      risk: 'medium'
    })
  }

  return indicators
}

function analyzeSsl(ssl: SslInfo | null, url: URL): LinkIndicator[] {
  if (url.protocol !== 'https:') return []
  const indicators: LinkIndicator[] = []

  if (!ssl) {
    indicators.push({
      id: 'ssl-inspection-failed',
      category: 'tls',
      label: 'SSL/TLS certificate inspection unavailable',
      detail:
        'Could not inspect the TLS certificate (the endpoint may be offline, blocking HEAD requests, or using a non-TLS listener).',
      risk: 'low'
    })
    return indicators
  }

  if (ssl.selfSigned) {
    indicators.push({
      id: 'self-signed-cert',
      category: 'tls',
      label: 'Self-signed SSL certificate',
      detail:
        'The server presented a self-signed certificate not chained to a trusted Certificate Authority.',
      risk: 'high'
    })
  }

  if (ssl.daysRemaining < 0) {
    indicators.push({
      id: 'expired-cert',
      category: 'tls',
      label: `Expired SSL certificate (${Math.abs(ssl.daysRemaining)}d ago)`,
      detail: `The certificate expired on ${ssl.validTo}. Downloads over expired certificates are unsafe.`,
      risk: 'high'
    })
  } else if (ssl.daysRemaining < 7) {
    indicators.push({
      id: 'expiring-soon-cert',
      category: 'tls',
      label: `SSL certificate expires in ${ssl.daysRemaining} day(s)`,
      detail: `Certificate validity ends on ${ssl.validTo}.`,
      risk: 'low'
    })
  }

  if (ssl.authorizationError && /ALTNAME/i.test(ssl.authorizationError)) {
    indicators.push({
      id: 'hostname-mismatch-cert',
      category: 'tls',
      label: 'SSL certificate hostname mismatch',
      detail: `The certificate subject/SANs do not match "${url.hostname}" (${ssl.authorizationError}).`,
      risk: 'high'
    })
  } else if (!ssl.trusted && !ssl.selfSigned && ssl.daysRemaining >= 0) {
    indicators.push({
      id: 'untrusted-cert',
      category: 'tls',
      label: 'Untrusted SSL certificate chain',
      detail: `Certificate verification failed (${ssl.authorizationError ?? 'unknown CA'}).`,
      risk: 'medium'
    })
  }

  if (ssl.protocol === 'TLSv1' || ssl.protocol === 'TLSv1.1') {
    indicators.push({
      id: 'weak-tls-protocol',
      category: 'tls',
      label: `Deprecated TLS protocol (${ssl.protocol})`,
      detail: `${ssl.protocol} is obsolete and insecure; modern servers negotiate TLSv1.2 or TLSv1.3.`,
      risk: 'medium'
    })
  }

  if (ssl.daysRemaining >= 0 && !ssl.selfSigned && ssl.trusted) {
    indicators.push({
      id: 'valid-cert',
      category: 'tls',
      label: `Valid TLS certificate (${ssl.issuer})`,
      detail: `Trusted ${ssl.protocol} certificate issued by "${ssl.issuer}" (${ssl.daysRemaining} days remaining).`,
      risk: 'safe'
    })
  }

  return indicators
}

// ─── DNS OSINT ────────────────────────────────────────────────────────────────

async function collectDnsMetadata(
  hostname: string,
  domain: string,
  resolver: DnsResolver
): Promise<{ ips: string[]; dns: DnsMetadata }> {
  const bare = hostname.replace(/^\[|\]$/g, '')
  if (isIpHost(hostname)) {
    const isV6 = bare.includes(':')
    const reverseHostnames = isPrivateOrReservedIp(bare)
      ? []
      : await withTimeout(resolver.reverse(bare), DNS_TIMEOUT_MS, [])
    return {
      ips: [bare],
      dns: {
        ipv4: isV6 ? [] : [bare],
        ipv6: isV6 ? [bare] : [],
        cnames: [],
        nameservers: [],
        mxRecords: [],
        spfPresent: false,
        dmarcPresent: false,
        reverseHostnames
      }
    }
  }

  const localOnly = isLocalHostname(hostname)
  const lookupPromise = withTimeout(resolver.lookup(hostname), DNS_TIMEOUT_MS, [])

  if (localOnly) {
    const ips = await lookupPromise
    return {
      ips,
      dns: {
        ipv4: ips.filter((ip) => !ip.includes(':')),
        ipv6: ips.filter((ip) => ip.includes(':')),
        cnames: [],
        nameservers: [],
        mxRecords: [],
        spfPresent: false,
        dmarcPresent: false,
        reverseHostnames: []
      }
    }
  }

  const [lookupIps, ipv4, ipv6, cnames, nameservers, mxRecords, txtRecords, dmarcRecords] =
    await Promise.all([
      lookupPromise,
      withTimeout(resolver.resolve4(hostname), DNS_TIMEOUT_MS, []),
      withTimeout(resolver.resolve6(hostname), DNS_TIMEOUT_MS, []),
      withTimeout(resolver.resolveCname(hostname), DNS_TIMEOUT_MS, []),
      withTimeout(resolver.resolveNs(domain), DNS_TIMEOUT_MS, []),
      withTimeout(resolver.resolveMx(domain), DNS_TIMEOUT_MS, []),
      withTimeout(resolver.resolveTxt(domain), DNS_TIMEOUT_MS, []),
      withTimeout(resolver.resolveTxt(`_dmarc.${domain}`), DNS_TIMEOUT_MS, [])
    ])

  const allIps = Array.from(new Set([...lookupIps, ...ipv4, ...ipv6]))
  const primaryPublicIp = allIps.find((ip) => !isPrivateOrReservedIp(ip))
  const reverseHostnames = primaryPublicIp
    ? await withTimeout(resolver.reverse(primaryPublicIp), DNS_TIMEOUT_MS, [])
    : []

  const flattenedTxt = txtRecords.map((chunks) => chunks.join('').toLowerCase())
  const flattenedDmarc = dmarcRecords.map((chunks) => chunks.join('').toLowerCase())

  return {
    ips: allIps,
    dns: {
      ipv4: Array.from(new Set(ipv4.length ? ipv4 : allIps.filter((ip) => !ip.includes(':')))),
      ipv6: Array.from(new Set(ipv6.length ? ipv6 : allIps.filter((ip) => ip.includes(':')))),
      cnames,
      nameservers,
      mxRecords: [...mxRecords].sort((a, b) => a.priority - b.priority),
      spfPresent: flattenedTxt.some((entry) => entry.includes('v=spf1')),
      dmarcPresent: flattenedDmarc.some((entry) => entry.includes('v=dmarc1')),
      reverseHostnames
    }
  }
}

function analyzeDns(ips: string[], dns: DnsMetadata, hostname: string): LinkIndicator[] {
  const indicators: LinkIndicator[] = []

  if (ips.length === 0) {
    indicators.push({
      id: 'dns-failure',
      category: 'dns',
      label: 'DNS resolution failed',
      detail: `Could not resolve "${hostname}" to any IP address.`,
      risk: 'high'
    })
    return indicators
  }

  if (!isIpHost(hostname)) {
    const privateIps = ips.filter((ip) => isPrivateOrReservedIp(ip))
    if (privateIps.length > 0 && !isLocalHostname(hostname)) {
      indicators.push({
        id: 'private-ip',
        category: 'dns',
        label: 'Domain resolves to private/internal IP',
        detail: `"${hostname}" resolves to internal/loopback IP(s) (${privateIps.join(', ')}), which can indicate DNS rebinding or an SSRF target.`,
        risk: 'high'
      })
    }
  }

  for (const cname of dns.cnames) {
    const tld = extractTld(cname)
    if (SUSPICIOUS_TLDS.has(tld)) {
      indicators.push({
        id: 'suspicious-cname',
        category: 'dns',
        label: `CNAME points to suspicious TLD (${cname})`,
        detail: `DNS CNAME delegates "${hostname}" to "${cname}".`,
        risk: 'medium'
      })
      break
    }
  }

  return indicators
}

// ─── RDAP Domain Intelligence OSINT ──────────────────────────────────────────

interface RdapResponse {
  status?: string[]
  events?: Array<{ eventAction?: string; eventDate?: string }>
  entities?: Array<{ roles?: string[]; vcardArray?: [string, unknown[][]] }>
}

function extractRegistrarName(rdap: RdapResponse): string | null {
  for (const entity of rdap.entities ?? []) {
    if (!entity.roles?.includes('registrar')) continue
    const properties = entity.vcardArray?.[1]
    if (!Array.isArray(properties)) continue
    for (const prop of properties) {
      if (Array.isArray(prop) && prop[0] === 'fn' && typeof prop[3] === 'string') {
        return prop[3]
      }
    }
  }
  return null
}

async function fetchJsonWithTimeout(url: URL, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const requester = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = requester(
      {
        method: 'GET',
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        headers: {
          Accept: 'application/rdap+json, application/json',
          'User-Agent': 'Plexo/1.0 LinkAnalyzer'
        }
      },
      (res) => {
        if ((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400 && res.headers.location) {
          res.resume()
          try {
            const next = new URL(res.headers.location, url)
            if (next.protocol === 'http:' || next.protocol === 'https:') {
              fetchJsonWithTimeout(next, timeoutMs).then(resolve, reject)
              return
            }
          } catch {
            // Fall through to reject
          }
          reject(new Error('Invalid RDAP redirect'))
          return
        }
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume()
          reject(new Error(`RDAP HTTP ${res.statusCode}`))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > 512 * 1024) {
            res.destroy()
            reject(new Error('RDAP payload too large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (err) {
            reject(err)
          }
        })
      }
    )
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('RDAP timed out'))
    })
    req.end()
  })
}

async function fetchDomainIntel(
  domain: string,
  options: LinkAnalysisOptions
): Promise<DomainIntelMetadata | null> {
  if (options.enableRdap === false) return null
  if (!domain || isIpHost(domain) || isLocalHostname(domain)) return null

  const base = (options.rdapEndpoint ?? 'https://rdap.org/domain').replace(/\/+$/, '')
  try {
    const parsed = (await fetchJsonWithTimeout(
      new URL(`${base}/${encodeURIComponent(domain)}`),
      Math.min(options.timeoutMs ?? RDAP_TIMEOUT_MS, RDAP_TIMEOUT_MS)
    )) as RdapResponse

    const findEvent = (action: string): string | null =>
      parsed.events?.find((ev) => ev.eventAction?.toLowerCase() === action)?.eventDate ?? null

    const createdDate = findEvent('registration')
    const updatedDate = findEvent('last changed') ?? findEvent('last update of rdap database')
    const expiryDate = findEvent('expiration')

    let domainAgeDays: number | null = null
    if (createdDate) {
      const createdMs = Date.parse(createdDate)
      if (!Number.isNaN(createdMs)) {
        domainAgeDays = Math.max(0, Math.floor((Date.now() - createdMs) / (1000 * 60 * 60 * 24)))
      }
    }

    return {
      registrableDomain: domain,
      registrar: extractRegistrarName(parsed),
      createdDate,
      updatedDate,
      expiryDate,
      domainAgeDays,
      status: Array.isArray(parsed.status) ? parsed.status.slice(0, 6) : []
    }
  } catch {
    return null
  }
}

function analyzeDomainIntel(intel: DomainIntelMetadata | null): LinkIndicator[] {
  if (!intel || intel.domainAgeDays === null) return []
  const indicators: LinkIndicator[] = []

  if (intel.domainAgeDays < 14) {
    indicators.push({
      id: 'newly-registered-domain',
      category: 'domain-intel',
      label: `Newly registered domain (${intel.domainAgeDays}d old)`,
      detail: `Domain "${intel.registrableDomain}" was registered only ${intel.domainAgeDays} day(s) ago${
        intel.registrar ? ` via ${intel.registrar}` : ''
      }. Newly created domains are heavily correlated with phishing and malware drops.`,
      risk: 'high'
    })
  } else if (intel.domainAgeDays < 90) {
    indicators.push({
      id: 'young-domain',
      category: 'domain-intel',
      label: `Recently registered domain (${intel.domainAgeDays}d old)`,
      detail: `Domain "${intel.registrableDomain}" is under 90 days old${
        intel.registrar ? ` (registrar: ${intel.registrar})` : ''
      }.`,
      risk: 'medium'
    })
  } else if (intel.domainAgeDays >= 365) {
    const years = Math.floor(intel.domainAgeDays / 365)
    indicators.push({
      id: 'established-domain',
      category: 'domain-intel',
      label: `Established domain (${years}+ year${years > 1 ? 's' : ''} old)`,
      detail: `Registered on ${intel.createdDate?.slice(0, 10) ?? 'unknown date'}${
        intel.registrar ? ` via ${intel.registrar}` : ''
      }.`,
      risk: 'safe'
    })
  }

  return indicators
}

// ─── public API ───────────────────────────────────────────────────────────────

function emptyDnsMetadata(): DnsMetadata {
  return {
    ipv4: [],
    ipv6: [],
    cnames: [],
    nameservers: [],
    mxRecords: [],
    spfPresent: false,
    dmarcPresent: false,
    reverseHostnames: []
  }
}

export async function analyzeLink(
  rawUrl: string,
  options: LinkAnalysisOptions = {}
): Promise<LinkAnalysisResult> {
  const startTime = Date.now()
  const trimmed = rawUrl.trim()
  const url = new URL(trimmed)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const resolver = options.dnsResolver ?? defaultDnsResolver

  const urlMetadata = parseUrlMetadata(url, trimmed)

  // Block / flag non-HTTP(S) schemes immediately without touching network
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    const indicator: LinkIndicator = {
      id: 'unsafe-scheme',
      category: 'url-structure',
      label: `Unsupported / dangerous scheme "${urlMetadata.scheme}:"`,
      detail: `Plexo only downloads over http: or https:. Schemes like "${urlMetadata.scheme}:" can trigger scripts or local file access.`,
      risk: 'critical'
    }
    return {
      url: trimmed,
      overallRisk: 'critical',
      riskScore: 95,
      indicators: [indicator],
      redirects: [],
      ssl: null,
      resolvedIps: [],
      urlMetadata,
      dns: emptyDnsMetadata(),
      httpMetadata: null,
      domainIntel: null,
      finalUrl: trimmed,
      analyzedAt: new Date().toISOString(),
      durationMs: Date.now() - startTime
    }
  }

  const emptyTrace: HttpTraceResult = {
    hops: [],
    finalUrl: url,
    httpMetadata: null,
    sslFromTrace: null,
    redirectLoop: false,
    unsafeRedirectScheme: null,
    traceError: null
  }

  const [traceOutcome, dnsOutcome, rdapOutcome] = await Promise.all([
    options.skipHttpFetch
      ? Promise.resolve(emptyTrace)
      : traceRedirectsAndHeaders(trimmed, timeoutMs),
    collectDnsMetadata(url.hostname, urlMetadata.registrableDomain, resolver),
    fetchDomainIntel(urlMetadata.registrableDomain, options)
  ])

  let sslInfo: SslInfo | null = traceOutcome.sslFromTrace
  if (!options.skipHttpFetch && !sslInfo && traceOutcome.finalUrl.protocol === 'https:') {
    sslInfo = await inspectSsl(traceOutcome.finalUrl, timeoutMs)
  }

  const finalUrlStr = traceOutcome.finalUrl.toString()
  const finalUrlMetadata =
    finalUrlStr !== trimmed ? parseUrlMetadata(traceOutcome.finalUrl, finalUrlStr) : urlMetadata

  const initialStructIndicators = analyzeUrlStructure(url, trimmed, urlMetadata)
  const finalStructIndicators =
    finalUrlStr !== trimmed
      ? analyzeUrlStructure(traceOutcome.finalUrl, finalUrlStr, finalUrlMetadata)
      : []

  const combinedRawIndicators: LinkIndicator[] = [
    ...initialStructIndicators,
    ...finalStructIndicators.filter(
      (ind) => !initialStructIndicators.some((existing) => existing.id === ind.id)
    ),
    ...analyzeRedirects(traceOutcome, url),
    ...analyzeHttpMetadata(
      traceOutcome.httpMetadata,
      urlMetadata,
      finalUrlMetadata,
      traceOutcome.traceError
    ),
    ...(options.skipHttpFetch ? [] : analyzeSsl(sslInfo, traceOutcome.finalUrl)),
    ...analyzeDns(dnsOutcome.ips, dnsOutcome.dns, url.hostname),
    ...analyzeDomainIntel(rdapOutcome)
  ]
  const indicators = combinedRawIndicators

  const overallRisk =
    indicators.length > 0 ? highestRisk(indicators.map((indicator) => indicator.risk)) : 'safe'

  return {
    url: trimmed,
    overallRisk,
    riskScore: computeRiskScore(indicators),
    indicators,
    redirects: traceOutcome.hops,
    ssl: sslInfo,
    resolvedIps: dnsOutcome.ips,
    urlMetadata,
    dns: dnsOutcome.dns,
    httpMetadata: traceOutcome.httpMetadata,
    domainIntel: rdapOutcome,
    finalUrl: traceOutcome.finalUrl.toString(),
    analyzedAt: new Date().toISOString(),
    durationMs: Date.now() - startTime
  }
}
