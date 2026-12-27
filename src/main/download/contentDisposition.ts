/**
 * Decode a single RFC 2047 encoded-word (=?charset?B|Q???=), or return the
 * input unchanged when it is not one / cannot be decoded safely. Mail gateways
 * still put these in Content-Disposition filename= values.
 */
export function decodeRfc2047Word(value: string): string {
  const match = /^=\?([^?]+)\?([bBqQ])\?([^?]*)\?=$/.exec(value.trim())
  if (!match) return value
  const charset = match[1]
  const encoding = match[2].toUpperCase()
  const text = match[3]
  let bytes: Buffer
  if (encoding === 'B') {
    // Buffer.from(base64) silently drops invalid input; require a clean alphabet
    // and that re-encoding the decoded bytes matches (padding-insensitive).
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return value
    bytes = Buffer.from(text, 'base64')
    if (bytes.length === 0 && text.replace(/=+$/, '').length > 0) return value
    const reencoded = bytes.toString('base64').replace(/=+$/, '')
    const stripped = text.replace(/=+$/, '')
    if (reencoded !== stripped) return value
  } else {
    // Q-encoding: _ is space; =XX is a byte. Reject bare '=' that is not =XX.
    if (/=(?![0-9A-Fa-f]{2})/.test(text)) return value
    const expanded = text
      .replace(/_/g, ' ')
      .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    bytes = Buffer.from([...expanded].map((c) => c.charCodeAt(0) & 0xff))
  }
  try {
    // fatal: unsupported charsets and undecodable bytes must not invent text.
    return new TextDecoder(charset, { fatal: true }).decode(bytes)
  } catch {
    return value
  }
}

function isEncodedWord(part: string): boolean {
  return /^=\?[^?]+\?[bBqQ]\?[^?]*\?=$/.test(part)
}

/**
 * If the whole filename is one encoded-word, or a sequence of them separated
 * by whitespace (RFC 2047 ?6.2), decode them. Whitespace is discarded only
 * between adjacent encoded-words; mixed plaintext keeps its spaces. When any
 * encoded-word fails to decode, the original filename is returned unchanged.
 */
export function decodeRfc2047Filename(name: string): string {
  const trimmed = name.trim()
  if (!/=\?[^?]+\?[bBqQ]\?[^?]*\?=/.test(trimmed)) return name
  const parts = trimmed.split(/(\s+)/)
  const out: string[] = []
  let sawEncoded = false
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (/^\s+$/.test(part)) {
      const prev = parts[i - 1]
      const next = parts[i + 1]
      // RFC 2047 ?6.2: linear whitespace between adjacent encoded-words is ignored.
      if (prev && next && isEncodedWord(prev) && isEncodedWord(next)) continue
      out.push(part)
      continue
    }
    if (isEncodedWord(part)) {
      const decoded = decodeRfc2047Word(part)
      if (decoded === part) return name // decode failed ? keep the original spelling
      sawEncoded = true
      out.push(decoded)
      continue
    }
    out.push(part)
  }
  return sawEncoded ? out.join('') : name
}

export function parseContentDispositionFilename(disposition: string): string | null {
  // Read complete parameters, including quoted extension values, so a name inside
  // another parameter cannot shadow filename. HTTP permits spaces/tabs around '='. An unquoted
  // value runs to the next ';', as browsers read it: servers send filename=my report.pdf.
  const parameters = new Map<string, { raw: string; quoted: boolean }>()
  // Some servers send literal spaces in filename* instead of %20.
  const extendedPattern = /^([a-zA-Z0-9_-]+)'[^']*'([^;]+)$/
  let firstQuotedFilename: string | undefined
  const parameter =
    /(?:^|;)[ \t]*([!#$%&'*+.^_`|~0-9a-z-]+)[ \t]*=[ \t]*(("(?:[^"\\]|\\.)*")|([^; \t](?:[^;]*[^; \t])?))/gi
  for (const match of disposition.matchAll(parameter)) {
    const key = match[1].toLowerCase()
    const quoted = match[3] !== undefined
    // Keep the previous decoder's recovery order for duplicate parameters.
    if (key === 'filename' && quoted && firstQuotedFilename === undefined) {
      firstQuotedFilename = match[2]
    }
    if (key === 'filename*' && (quoted || !extendedPattern.test(match[2]))) continue
    if (!parameters.has(key)) {
      parameters.set(key, { raw: match[2], quoted })
    }
  }

  // RFC 6266 / RFC 5987: filename* takes precedence over filename
  // format: filename*=charset'language'encoded-value
  const extended = parameters.get('filename*')
  const extMatch = extended ? extendedPattern.exec(extended.raw) : null
  let rawExtended: string | null = null
  if (extMatch?.[2]) {
    // RFC 5987 requires both UTF-8 and ISO-8859-1. decodeURIComponent only reads UTF-8, so a
    // Latin-1 byte like %A3 (?) would throw and leave the raw escapes as the name.
    if (/^iso-8859-1$/i.test(extMatch[1])) {
      return extMatch[2].replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16))
      )
    }
    try {
      return decodeURIComponent(extMatch[2])
    } catch {
      // Undecodable: let a usable filename= win; keep the raw value as a last resort.
      rawExtended = extMatch[2]
    }
  }

  // Quoted string: preserves semicolons inside quotes, e.g. filename="report; final.pdf"
  const filename = parameters.get('filename')
  const quotedMatch =
    firstQuotedFilename === undefined
      ? null
      : [firstQuotedFilename, firstQuotedFilename.slice(1, -1)]
  if (quotedMatch?.[1]) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, '$1')
    let decoded: string
    try {
      decoded = decodeURIComponent(unescaped)
    } catch {
      decoded = unescaped
    }
    return decodeRfc2047Filename(decoded)
  }

  // Unquoted token fallback. A quoted one that got here was empty: the quotes aren't a name.
  const tokenMatch = filename && !filename.quoted ? [filename.raw, filename.raw] : null
  if (tokenMatch?.[1]) {
    let decoded: string
    try {
      decoded = decodeURIComponent(tokenMatch[1])
    } catch {
      decoded = tokenMatch[1]
    }
    return decodeRfc2047Filename(decoded)
  }

  return rawExtended
}
