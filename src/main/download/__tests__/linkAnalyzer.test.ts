/**
 * Deterministic unit and integration tests for the OSINT link analyzer.
 * Uses local Node HTTP/HTTPS servers and injectable DNS/RDAP endpoints so every
 * assertion runs offline without flaky external network calls or silent catch blocks.
 */

import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { URL } from 'node:url'

import {
  DANGEROUS_EXTENSIONS,
  DECOY_EXTENSIONS,
  PROTECTED_BRANDS,
  SUSPICIOUS_TLDS,
  TRUSTED_HOSTS,
  URL_SHORTENERS,
  type LinkIndicator,
  type UrlMetadata
} from '../../../shared/linkAnalysis'
import {
  analyzeLink,
  analyzeUrlStructure,
  computeRiskScore,
  extractRawAuthorityHost,
  extractTld,
  highestRisk,
  isIpHost,
  isObfuscatedIpNotation,
  isPrivateOrReservedIp,
  isTrustedHost,
  parseUrlMetadata,
  registrableDomain,
  type DnsResolver
} from '../linkAnalyzer'

// ─── minimal X.509 DER self-signed cert builder (zero external OpenSSL binary) ───

function encodeDerLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len])
  const bytes: number[] = []
  let temp = len
  while (temp > 0) {
    bytes.unshift(temp & 0xff)
    temp >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLen(content.length), content])
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derOid(bytes: number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes))
}

function derInt(buf: Buffer): Buffer {
  const padded = buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf
  return derTag(0x02, padded)
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]))
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0')
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const min = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${min}${ss}Z`, 'ascii'))
}

function createSelfSignedCertPem(options: {
  cn: string
  notBefore: Date
  notAfter: Date
  sanDns?: string
}): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer

  // OID 2.5.4.3 (commonName) + UTF8String CN
  const name = derSeq(
    derSet(derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(options.cn, 'utf8'))))
  )
  // sha256WithRSAEncryption: 1.2.840.113549.1.1.11
  const sigAlg = derSeq(
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    Buffer.from([0x05, 0x00])
  )
  const validity = derSeq(derUtcTime(options.notBefore), derUtcTime(options.notAfter))

  const tbsItems: Buffer[] = [
    derTag(0xa0, derInt(Buffer.from([0x02]))), // version v3
    derInt(Buffer.from([0x01])),
    sigAlg,
    name,
    validity,
    name,
    spkiDer
  ]

  if (options.sanDns) {
    // SAN OID 2.5.29.17
    const sanExtValue = derSeq(derTag(0x82, Buffer.from(options.sanDns, 'ascii')))
    const sanExt = derSeq(derOid([0x55, 0x1d, 0x11]), derTag(0x04, sanExtValue))
    tbsItems.push(derTag(0xa3, derSeq(sanExt)))
  }

  const tbs = derSeq(...tbsItems)
  const signer = createSign('RSA-SHA256')
  signer.update(tbs)
  const signature = signer.sign(privateKey)
  const certDer = derSeq(tbs, sigAlg, derBitString(signature))
  const certB64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n')

  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${certB64}\n-----END CERTIFICATE-----\n`
  }
}

// ─── test helpers ───────────────────────────────────────────────────────────────

function makeMockDns(overrides: Partial<DnsResolver> = {}): DnsResolver {
  return {
    lookup: async () => ['93.184.216.34'],
    resolve4: async () => ['93.184.216.34'],
    resolve6: async () => [],
    resolveCname: async () => [],
    resolveNs: async () => ['ns1.example.com', 'ns2.example.com'],
    resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
    resolveTxt: async (name) =>
      name.startsWith('_dmarc.') ? [['v=DMARC1; p=reject']] : [['v=spf1 -all']],
    reverse: async () => ['host.example.com'],
    ...overrides
  }
}

function listenHttp(server: HttpServer): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        port,
        close: () => new Promise<void>((done) => server.close(() => done()))
      })
    })
  })
}

// ─── tests ──────────────────────────────────────────────────────────────────────

describe('linkAnalysis constants', () => {
  it('contains expected suspicious TLDs, shorteners, trusted hosts, brands, and extensions', () => {
    assert.ok(SUSPICIOUS_TLDS.has('.tk'))
    assert.ok(SUSPICIOUS_TLDS.has('.zip'))
    assert.ok(!SUSPICIOUS_TLDS.has('.com'))
    assert.ok(TRUSTED_HOSTS.has('github.com'))
    assert.ok(TRUSTED_HOSTS.has('download.microsoft.com'))
    assert.ok(URL_SHORTENERS.has('bit.ly'))
    assert.ok(PROTECTED_BRANDS.some((b) => b.brand === 'paypal'))
    assert.ok(DANGEROUS_EXTENSIONS.has('.exe'))
    assert.ok(DECOY_EXTENSIONS.has('.pdf'))
  })
})

describe('pure URL and IP helpers', () => {
  it('identifies IP hosts and obfuscated IP notations', () => {
    assert.ok(isIpHost('192.168.1.1'))
    assert.ok(isIpHost('[::1]'))
    assert.ok(!isIpHost('github.com'))

    assert.equal(extractRawAuthorityHost('http://2130706433/payload.bin'), '2130706433')
    assert.equal(extractRawAuthorityHost('https://user@0x7f.0.0.1:8080/a'), '0x7f.0.0.1')

    assert.ok(isObfuscatedIpNotation('2130706433', '127.0.0.1'))
    assert.ok(isObfuscatedIpNotation('0x7f000001', '127.0.0.1'))
    assert.ok(isObfuscatedIpNotation('0177.0.0.1', '127.0.0.1'))
    assert.ok(!isObfuscatedIpNotation('127.0.0.1', '127.0.0.1'))
  })

  it('classifies private/reserved IPv4 and IPv6 ranges accurately', () => {
    assert.ok(isPrivateOrReservedIp('127.0.0.1'))
    assert.ok(isPrivateOrReservedIp('10.24.1.5'))
    assert.ok(isPrivateOrReservedIp('172.16.0.1'))
    assert.ok(isPrivateOrReservedIp('172.31.255.254'))
    assert.ok(isPrivateOrReservedIp('192.168.1.100'))
    assert.ok(isPrivateOrReservedIp('169.254.169.254'))
    assert.ok(isPrivateOrReservedIp('100.64.1.1'))
    assert.ok(isPrivateOrReservedIp('::1'))
    assert.ok(isPrivateOrReservedIp('fc00::1'))
    assert.ok(isPrivateOrReservedIp('fe80::1'))
    assert.ok(isPrivateOrReservedIp('::ffff:127.0.0.1'))

    assert.ok(!isPrivateOrReservedIp('8.8.8.8'))
    assert.ok(!isPrivateOrReservedIp('172.32.0.1'))
    assert.ok(!isPrivateOrReservedIp('192.169.1.1'))
    assert.ok(!isPrivateOrReservedIp('93.184.216.34'))
  })

  it('extracts TLDs, registrable domains, and trusted hosts', () => {
    assert.equal(extractTld('phish.tk'), '.tk')
    assert.equal(extractTld('127.0.0.1'), '')
    assert.equal(registrableDomain('login.paypal.com.evil.co.uk'), 'evil.co.uk')
    assert.equal(registrableDomain('dl.google.com'), 'google.com')
    assert.ok(isTrustedHost('objects.githubusercontent.com'))
    assert.ok(!isTrustedHost('github.com.evil.com'))
  })

  it('computes highestRisk and bounded risk scores', () => {
    assert.equal(highestRisk(['safe', 'medium', 'low']), 'medium')
    assert.equal(highestRisk(['high', 'critical']), 'critical')
    assert.equal(
      computeRiskScore([
        { id: 'trusted', category: 'reputation', label: 't', detail: 'd', risk: 'safe' }
      ]),
      0
    )
    assert.equal(
      computeRiskScore([
        { id: 'c', category: 'url-structure', label: 'c', detail: 'd', risk: 'critical' },
        { id: 'h', category: 'tls', label: 'h', detail: 'd', risk: 'high' }
      ]),
      100
    )
  })
})

describe('URL structure heuristics and anti-false-positive rules', () => {
  const analyzeStruct = (raw: string): { meta: UrlMetadata; indicators: LinkIndicator[] } => {
    const parsed = new URL(raw)
    const meta = parseUrlMetadata(parsed, raw)
    return { meta, indicators: analyzeUrlStructure(parsed, raw, meta) }
  }

  it('does NOT false-positive on trusted hosts or spaces in filenames', () => {
    const google = analyzeStruct('https://dl.google.com/chrome/ChromeSetup.exe')
    assert.ok(google.indicators.some((i) => i.id === 'trusted-host' && i.risk === 'safe'))
    assert.ok(!google.indicators.some((i) => i.id === 'brand-impersonation'))
    assert.ok(!google.indicators.some((i) => i.id === 'phishing-lure-keyword'))
    assert.ok(google.indicators.some((i) => i.id === 'dangerous-extension' && i.risk === 'low'))

    const ms = analyzeStruct('https://download.microsoft.com/My%20File%20v2.zip')
    assert.ok(!ms.indicators.some((i) => i.id === 'brand-impersonation'))
    assert.ok(!ms.indicators.some((i) => i.id === 'url-encoding-obfuscation'))
  })

  it('detects phishing brand impersonation, typosquatting, and lure keywords', () => {
    const phish = analyzeStruct('https://paypal-verify.evil.tk/login')
    assert.ok(phish.indicators.some((i) => i.id === 'suspicious-tld' && i.risk === 'medium'))
    assert.ok(phish.indicators.some((i) => i.id === 'brand-impersonation' && i.risk === 'high'))
    assert.ok(phish.indicators.some((i) => i.id === 'phishing-lure-keyword' && i.risk === 'medium'))

    const leet = analyzeStruct('https://paypa1-secure.example.com/update')
    assert.ok(leet.indicators.some((i) => i.id === 'brand-impersonation' && i.risk === 'high'))

    const typo = analyzeStruct('https://githuh.com/archive.zip')
    assert.ok(typo.indicators.some((i) => i.id === 'brand-impersonation' && i.risk === 'high'))
  })

  it('detects IDN homographs, double extensions, userinfo, obfuscated IPs, and open redirects', () => {
    const mixedIdn = analyzeStruct('https://xn--pple-43d.com/file.dmg')
    assert.ok(mixedIdn.meta.unicodeHostname)
    assert.ok(mixedIdn.indicators.some((i) => i.id === 'idn-homograph' && i.risk === 'high'))

    const doubleExt = analyzeStruct('https://example.org/files/invoice.pdf.exe')
    assert.equal(doubleExt.meta.doubleExtension, '.pdf.exe')
    assert.ok(
      doubleExt.indicators.some((i) => i.id === 'double-extension' && i.risk === 'critical')
    )

    const userinfo = analyzeStruct('https://microsoft.com@evil.org/setup.zip')
    assert.ok(userinfo.indicators.some((i) => i.id === 'userinfo-trick' && i.risk === 'critical'))

    const obfuscated = analyzeStruct('http://2130706433/payload.bin')
    assert.ok(obfuscated.meta.isObfuscatedIp)
    assert.ok(obfuscated.indicators.some((i) => i.id === 'obfuscated-ip' && i.risk === 'critical'))

    const openRedirect = analyzeStruct('https://example.org/go?next=https://evil.org/drop.exe')
    assert.ok(openRedirect.indicators.some((i) => i.id === 'open-redirect-param'))
  })

  it('rejects non-HTTP(S) schemes cleanly without network calls', async () => {
    const jsResult = await analyzeLink('javascript:alert(1)')
    assert.equal(jsResult.overallRisk, 'critical')
    assert.equal(jsResult.riskScore, 95)
    assert.ok(jsResult.indicators.some((i) => i.id === 'unsafe-scheme'))
  })
})

describe('full analyzeLink integration against local HTTP, TLS, DNS, and RDAP', () => {
  it('traces cross-domain redirects, falls back from HEAD 405 to GET Range, extracts HTTP metadata, and catches filename spoofing', async () => {
    const targetServer = createHttpServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(405).end()
        return
      }
      res.writeHead(206, {
        Server: 'cloudflare',
        'CF-Ray': '8abc1234-DEL',
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="malware.exe"',
        'Content-Length': '1',
        'Content-Range': 'bytes 0-0/2048',
        ETag: '"v42"',
        'Strict-Transport-Security': 'max-age=31536000',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end('X')
    })
    const target = await listenHttp(targetServer)

    const redirectServer = createHttpServer((_req, res) => {
      res.writeHead(302, { Location: `http://localhost:${target.port}/files/invoice.pdf` })
      res.end()
    })
    const origin = await listenHttp(redirectServer)

    try {
      const result = await analyzeLink(`http://127.0.0.1:${origin.port}/files/invoice.pdf`, {
        enableRdap: false
      })

      assert.equal(result.redirects.length, 2)
      assert.equal(result.redirects[0].statusCode, 302)
      assert.equal(result.redirects[1].statusCode, 206)
      assert.equal(result.finalUrl, `http://localhost:${target.port}/files/invoice.pdf`)
      assert.equal(result.overallRisk, 'critical')
      assert.ok(result.indicators.some((i) => i.id === 'header-extension-spoofing'))
      assert.ok(result.indicators.some((i) => i.id === 'cross-domain-redirect'))
      assert.equal(result.httpMetadata?.cdnProvider, 'Cloudflare')
      assert.equal(result.httpMetadata?.fileName, 'malware.exe')
      assert.equal(result.httpMetadata?.securityHeaders.hsts, true)
      assert.equal(result.httpMetadata?.securityHeaders.xContentTypeOptions, true)
    } finally {
      await Promise.all([origin.close(), target.close()])
    }
  })

  it('detects HTML response masquerading as a binary download', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': '512'
      })
      res.end('<html>login</html>')
    })
    const { port, close } = await listenHttp(server)

    try {
      const result = await analyzeLink(`http://127.0.0.1:${port}/downloads/update.zip`, {
        enableRdap: false
      })
      assert.ok(
        result.indicators.some((i) => i.id === 'content-type-mismatch' && i.risk === 'medium')
      )
      assert.equal(result.httpMetadata?.contentType, 'text/html; charset=utf-8')
    } finally {
      await close()
    }
  })

  it('detects redirect loops and dangerous non-HTTP redirect schemes', async () => {
    const server = createHttpServer((req, res) => {
      if (req.url === '/loop-a') {
        res.writeHead(302, { Location: '/loop-b' }).end()
      } else if (req.url === '/loop-b') {
        res.writeHead(302, { Location: '/loop-a' }).end()
      } else {
        res.writeHead(302, { Location: 'file:///C:/Windows/System32/cmd.exe' }).end()
      }
    })
    const { port, close } = await listenHttp(server)

    try {
      const loopResult = await analyzeLink(`http://127.0.0.1:${port}/loop-a`, { enableRdap: false })
      assert.ok(loopResult.indicators.some((i) => i.id === 'redirect-loop' && i.risk === 'high'))

      const schemeResult = await analyzeLink(`http://127.0.0.1:${port}/bad-redir`, {
        enableRdap: false
      })
      assert.equal(schemeResult.overallRisk, 'critical')
      assert.ok(schemeResult.indicators.some((i) => i.id === 'unsafe-redirect-scheme'))
    } finally {
      await close()
    }
  })

  it('inspects live TLS certificates including self-signed and expired certs', async () => {
    const now = Date.now()
    const selfSignedPair = createSelfSignedCertPem({
      cn: 'localhost',
      notBefore: new Date(now - 86_400_000),
      notAfter: new Date(now + 30 * 86_400_000),
      sanDns: 'localhost'
    })
    const expiredPair = createSelfSignedCertPem({
      cn: 'expired.test',
      notBefore: new Date(now - 60 * 86_400_000),
      notAfter: new Date(now - 5 * 86_400_000),
      sanDns: 'localhost'
    })

    const validTlsServer = createHttpsServer(selfSignedPair, (_req, res) => {
      res.writeHead(200, { 'Content-Length': '10' }).end()
    })
    const expiredTlsServer = createHttpsServer(expiredPair, (_req, res) => {
      res.writeHead(200, { 'Content-Length': '10' }).end()
    })

    const [s1, s2] = await Promise.all([
      listenHttp(validTlsServer as unknown as HttpServer),
      listenHttp(expiredTlsServer as unknown as HttpServer)
    ])

    try {
      const selfSignedRes = await analyzeLink(`https://127.0.0.1:${s1.port}/app.bin`, {
        enableRdap: false
      })
      assert.ok(selfSignedRes.ssl, 'should extract SslInfo from local TLS server')
      assert.equal(selfSignedRes.ssl?.selfSigned, true)
      assert.ok(selfSignedRes.ssl?.fingerprint256)
      assert.ok(selfSignedRes.ssl?.subjectAltNames.includes('localhost'))
      assert.ok(
        selfSignedRes.indicators.some((i) => i.id === 'self-signed-cert' && i.risk === 'high')
      )

      const expiredRes = await analyzeLink(`https://127.0.0.1:${s2.port}/app.bin`, {
        enableRdap: false
      })
      assert.ok(expiredRes.ssl)
      assert.ok((expiredRes.ssl?.daysRemaining ?? 0) < 0)
      assert.ok(expiredRes.indicators.some((i) => i.id === 'expired-cert' && i.risk === 'high'))
    } finally {
      await Promise.all([s1.close(), s2.close()])
    }
  })

  it('detects HTTPS -> HTTP protocol downgrade across redirects', async () => {
    const httpTarget = createHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '5' }).end()
    })
    const target = await listenHttp(httpTarget)

    const certPair = createSelfSignedCertPem({
      cn: 'localhost',
      notBefore: new Date(Date.now() - 86_400_000),
      notAfter: new Date(Date.now() + 86_400_000)
    })
    const httpsOrigin = createHttpsServer(certPair, (_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.port}/payload.bin` }).end()
    })
    const origin = await listenHttp(httpsOrigin as unknown as HttpServer)

    try {
      const result = await analyzeLink(`https://127.0.0.1:${origin.port}/start`, {
        enableRdap: false
      })
      assert.ok(result.indicators.some((i) => i.id === 'protocol-downgrade' && i.risk === 'high'))
    } finally {
      await Promise.all([origin.close(), target.close()])
    }
  })

  it('collects DNS OSINT metadata and detects DNS failures, CNAME suspicious TLDs, and internal IPs', async () => {
    const ssrfDns = makeMockDns({
      lookup: async () => ['172.16.10.5'],
      resolve4: async () => ['172.16.10.5'],
      resolveCname: async () => ['cdn-drop.evil.tk']
    })

    const ssrfResult = await analyzeLink('https://assets.example.org/file.bin', {
      timeoutMs: 300,
      enableRdap: false,
      dnsResolver: ssrfDns
    })
    assert.deepEqual(ssrfResult.resolvedIps, ['172.16.10.5'])
    assert.equal(ssrfResult.dns.spfPresent, true)
    assert.equal(ssrfResult.dns.dmarcPresent, true)
    assert.deepEqual(ssrfResult.dns.nameservers, ['ns1.example.com', 'ns2.example.com'])
    assert.ok(ssrfResult.indicators.some((i) => i.id === 'private-ip' && i.risk === 'high'))
    assert.ok(ssrfResult.indicators.some((i) => i.id === 'suspicious-cname' && i.risk === 'medium'))

    const failingDns = makeMockDns({
      lookup: async () => [],
      resolve4: async () => [],
      resolve6: async () => [],
      resolveCname: async () => [],
      resolveNs: async () => [],
      resolveMx: async () => [],
      resolveTxt: async () => []
    })
    const failedResult = await analyzeLink('https://nonexistent.example.org/file.bin', {
      timeoutMs: 300,
      enableRdap: false,
      dnsResolver: failingDns
    })
    assert.ok(failedResult.indicators.some((i) => i.id === 'dns-failure' && i.risk === 'high'))
  })

  it('extracts RDAP domain age and flags newly registered domains', async () => {
    const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString()
    const rdapServer = createHttpServer((req, res) => {
      if (req.url === '/domain/fresh-phish.org') {
        res.writeHead(200, { 'Content-Type': 'application/rdap+json' }).end(
          JSON.stringify({
            status: ['client transfer prohibited'],
            events: [
              { eventAction: 'registration', eventDate: fiveDaysAgo },
              { eventAction: 'expiration', eventDate: '2027-12-01T00:00:00Z' }
            ],
            entities: [
              {
                roles: ['registrar'],
                vcardArray: ['vcard', [['fn', {}, 'text', 'Test Registrar LLC']]]
              }
            ]
          })
        )
        return
      }
      res.writeHead(404).end()
    })
    const rdap = await listenHttp(rdapServer)

    try {
      const result = await analyzeLink('https://fresh-phish.org/file.bin', {
        timeoutMs: 300,
        enableRdap: true,
        rdapEndpoint: `http://127.0.0.1:${rdap.port}/domain`,
        dnsResolver: makeMockDns()
      })
      assert.equal(result.domainIntel?.registrar, 'Test Registrar LLC')
      assert.equal(result.domainIntel?.domainAgeDays, 5)
      assert.ok(
        result.indicators.some((i) => i.id === 'newly-registered-domain' && i.risk === 'high')
      )
    } finally {
      await rdap.close()
    }
  })

  it('catches filename spoofing and double extensions revealed only after a redirect', async () => {
    const server = createHttpServer((req, res) => {
      if (req.url === '/go') {
        res.writeHead(302, { Location: '/files/statement.pdf' }).end()
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="trojan.exe"',
        'Content-Length': '128'
      })
      res.end()
    })
    const { port, close } = await listenHttp(server)

    try {
      const result = await analyzeLink(`http://127.0.0.1:${port}/go`, { enableRdap: false })
      assert.equal(result.overallRisk, 'critical')
      assert.ok(result.indicators.some((i) => i.id === 'header-extension-spoofing'))
    } finally {
      await close()
    }
  })

  it('respects skipHttpFetch by performing URL, DNS, and RDAP checks without hitting origin HTTP/TLS', async () => {
    let hitCount = 0
    const server = createHttpServer((_req, res) => {
      hitCount += 1
      res.writeHead(200).end()
    })
    const { port, close } = await listenHttp(server)

    try {
      const result = await analyzeLink(`http://127.0.0.1:${port}/single-use/invoice.pdf.exe`, {
        skipHttpFetch: true,
        enableRdap: false
      })
      assert.equal(hitCount, 0)
      assert.equal(result.httpMetadata, null)
      assert.equal(result.redirects.length, 0)
      assert.equal(result.overallRisk, 'critical')
      assert.ok(result.indicators.some((i) => i.id === 'double-extension'))
    } finally {
      await close()
    }
  })
})
