import { parseContentDispositionFilename } from './contentDisposition'

/** Shared HTTP header lookup and download filename extraction for probe and linkAnalyzer. */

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
