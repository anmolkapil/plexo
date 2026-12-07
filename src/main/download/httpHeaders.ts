import type { TLSSocket } from 'node:tls'
import type { HttpMetadata, SslInfo } from '../../shared/linkAnalysis'
import { parseContentDispositionFilename } from './contentDisposition'

/** Shared HTTP header lookup, metadata extraction, and TLS info helpers for probe and linkAnalyzer. */

export type HttpHeaders = Record<string, string | string[] | undefined>

export function headerValue(headers: HttpHeaders, name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

export function fileNameFromHeaders(headers: HttpHeaders, url: URL): string {
  const disposition = headerValue(headers, 'content-disposition')
  if (disposition) {
    const parsed = parseContentDispositionFilename(disposition)
    if (parsed) return parsed
  }
  // Only the last segment is decoded: a malformed %-escape in a folder doesn't keep the file's
  // name escaped, and an escaped slash stays part of the name.
  let base = url.pathname.split('/').filter(Boolean).pop()
  try {
    if (base) base = decodeURIComponent(base)
  } catch {
    // A malformed %-escape: the raw name still names the file well enough.
  }
  return base && base.length > 0 ? base : 'download'
}

export function detectCdnProvider(headers: HttpHeaders): string | null {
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

export function extractHttpMetadata(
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

function parseAltNames(rawAltName: string | undefined): string[] {
  if (!rawAltName) return []
  return rawAltName
    .split(',')
    .map((entry) => entry.trim().replace(/^(?:DNS|IP Address):/i, ''))
    .filter(Boolean)
}

export function buildSslInfoFromSocket(socket: TLSSocket | null | undefined): SslInfo | null {
  try {
    if (!socket || typeof socket.getPeerCertificate !== 'function') return null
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
