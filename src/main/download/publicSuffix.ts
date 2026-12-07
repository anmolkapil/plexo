/**
 * Offline Mozilla Public Suffix List (PSL) domain parser.
 * Distinguishes ICANN multi-level suffixes (e.g. .co.uk, .com.au) from private
 * multi-tenant hosting suffixes (e.g. github.io, pages.dev, vercel.app, s3.amazonaws.com)
 * so subdomains like evil.github.io keep their own registrable domain instead of
 * inheriting the hosting platform's domain age or trust.
 */

export interface DomainSuffixInfo {
  /** Effective public suffix matched (e.g. 'co.uk', 'github.io', 'com'). */
  publicSuffix: string
  /** Effective registrable domain (eTLD+1), or the clean host if IP / public suffix itself. */
  registrableDomain: string
  /** True when the matched suffix is a private / shared hosting suffix rather than an ICANN TLD. */
  isPrivateSuffix: boolean
}

const ICANN_SUFFIXES = new Set([
  // United Kingdom
  'ac.uk',
  'co.uk',
  'gov.uk',
  'ltd.uk',
  'me.uk',
  'net.uk',
  'nhs.uk',
  'org.uk',
  'plc.uk',
  'police.uk',
  'sch.uk',
  // Australia & New Zealand
  'asn.au',
  'com.au',
  'edu.au',
  'gov.au',
  'id.au',
  'net.au',
  'org.au',
  'ac.nz',
  'co.nz',
  'cri.nz',
  'geek.nz',
  'gen.nz',
  'govt.nz',
  'health.nz',
  'iwi.nz',
  'maori.nz',
  'mil.nz',
  'net.nz',
  'org.nz',
  'parliament.nz',
  'school.nz',
  // Japan
  'ac.jp',
  'ad.jp',
  'co.jp',
  'ed.jp',
  'go.jp',
  'gr.jp',
  'lg.jp',
  'ne.jp',
  'or.jp',
  // India
  'ac.in',
  'co.in',
  'edu.in',
  'ernet.in',
  'firm.in',
  'gen.in',
  'gov.in',
  'ind.in',
  'mil.in',
  'net.in',
  'nic.in',
  'org.in',
  'res.in',
  // China, Hong Kong, Taiwan, Singapore, Korea
  'ac.cn',
  'com.cn',
  'edu.cn',
  'gov.cn',
  'mil.cn',
  'net.cn',
  'org.cn',
  'com.hk',
  'edu.hk',
  'gov.hk',
  'idv.hk',
  'net.hk',
  'org.hk',
  'club.tw',
  'com.tw',
  'ebiz.tw',
  'edu.tw',
  'game.tw',
  'gov.tw',
  'idv.tw',
  'mil.tw',
  'net.tw',
  'org.tw',
  'com.sg',
  'edu.sg',
  'gov.sg',
  'net.sg',
  'org.sg',
  'per.sg',
  'ac.kr',
  'co.kr',
  'es.kr',
  'go.kr',
  'hs.kr',
  'kg.kr',
  'mil.kr',
  'ms.kr',
  'ne.kr',
  'or.kr',
  'pe.kr',
  're.kr',
  'sc.kr',
  // Europe
  'asso.fr',
  'gouv.fr',
  'nom.fr',
  'presse.fr',
  'tm.fr',
  'com.es',
  'edu.es',
  'gob.es',
  'nom.es',
  'org.es',
  'co.at',
  'gv.at',
  'or.at',
  'ac.be',
  'co.nl',
  'com.pt',
  'edu.pt',
  'gov.pt',
  'net.pt',
  'org.pt',
  'com.pl',
  'edu.pl',
  'gov.pl',
  'info.pl',
  'net.pl',
  'org.pl',
  'waw.pl',
  'com.ua',
  'edu.ua',
  'gov.ua',
  'in.ua',
  'kiev.ua',
  'net.ua',
  'org.ua',
  'co.ru',
  'com.ru',
  'net.ru',
  'org.ru',
  'pp.ru',
  'com.tr',
  'edu.tr',
  'gen.tr',
  'gov.tr',
  'k12.tr',
  'net.tr',
  'org.tr',
  'web.tr',
  'bel.tr',
  'pol.tr',
  'edu.it',
  'gov.it',
  'co.gr',
  'com.gr',
  'edu.gr',
  'gov.gr',
  'net.gr',
  'org.gr',
  'co.ro',
  'com.ro',
  'org.ro',
  'co.hu',
  'edu.hu',
  'org.hu',
  'eu.org',
  // Americas
  'ab.ca',
  'bc.ca',
  'gc.ca',
  'mb.ca',
  'nb.ca',
  'nf.ca',
  'nl.ca',
  'ns.ca',
  'nt.ca',
  'nu.ca',
  'on.ca',
  'pe.ca',
  'qc.ca',
  'sk.ca',
  'yk.ca',
  'adm.br',
  'adv.br',
  'agr.br',
  'art.br',
  'blog.br',
  'com.br',
  'dev.br',
  'edu.br',
  'eng.br',
  'gov.br',
  'ind.br',
  'inf.br',
  'med.br',
  'mil.br',
  'net.br',
  'org.br',
  'psi.br',
  'tur.br',
  'com.mx',
  'edu.mx',
  'gob.mx',
  'net.mx',
  'org.mx',
  'com.ar',
  'edu.ar',
  'gob.ar',
  'net.ar',
  'org.ar',
  'com.co',
  'edu.co',
  'gov.co',
  'net.co',
  'nom.co',
  'org.co',
  'com.pe',
  'edu.pe',
  'gob.pe',
  'net.pe',
  'org.pe',
  'com.ve',
  'edu.ve',
  'gob.ve',
  'org.ve',
  // Asia-Pacific, Middle East, Africa
  'ac.id',
  'biz.id',
  'co.id',
  'go.id',
  'my.id',
  'or.id',
  'sch.id',
  'web.id',
  'ac.th',
  'co.th',
  'go.th',
  'in.th',
  'mi.th',
  'net.th',
  'or.th',
  'com.vn',
  'edu.vn',
  'gov.vn',
  'net.vn',
  'org.vn',
  'com.my',
  'edu.my',
  'gov.my',
  'net.my',
  'org.my',
  'com.ph',
  'edu.ph',
  'gov.ph',
  'net.ph',
  'org.ph',
  'com.pk',
  'edu.pk',
  'gov.pk',
  'net.pk',
  'org.pk',
  'ac.il',
  'co.il',
  'gov.il',
  'idf.il',
  'muni.il',
  'net.il',
  'org.il',
  'com.sa',
  'edu.sa',
  'gov.sa',
  'net.sa',
  'org.sa',
  'co.ae',
  'gov.ae',
  'net.ae',
  'org.ae',
  'com.eg',
  'edu.eg',
  'gov.eg',
  'net.eg',
  'org.eg',
  'ac.za',
  'co.za',
  'edu.za',
  'gov.za',
  'net.za',
  'org.za',
  'ac.ke',
  'co.ke',
  'go.ke',
  'ne.ke',
  'or.ke',
  'com.ng',
  'edu.ng',
  'gov.ng',
  'org.ng',
  // Wildcard ccTLDs in Mozilla PSL
  '*.bd',
  '*.bn',
  '*.ck',
  '*.er',
  '*.et',
  '*.fj',
  '*.fk',
  '*.jm',
  '*.kh',
  '*.mm',
  '*.np',
  '*.pg',
  '*.ye',
  '*.zm',
  '*.zw'
])

const EXCEPTION_SUFFIXES = new Set(['www.ck'])

/**
 * Private multi-tenant hosting, CDN, cloud bucket, and dynamic-DNS suffixes from the PSL
 * PRIVATE DOMAINS section. Subdomains under these operate independently of the parent platform.
 */
const PRIVATE_SUFFIXES = new Set([
  // Git & static hosting
  'github.io',
  'githubusercontent.com',
  'gitlab.io',
  'bitbucket.io',
  'pages.dev',
  'workers.dev',
  'r2.dev',
  'trycloudflare.com',
  'vercel.app',
  'now.sh',
  'netlify.app',
  'netlify.com',
  'surge.sh',
  'itch.io',
  'neocities.org',
  'carrd.co',
  'notion.site',
  'framer.app',
  'webflow.io',
  'wixsite.com',
  // PaaS & app hosting
  'herokuapp.com',
  'herokudns.com',
  'fly.dev',
  'onrender.com',
  'railway.app',
  'glitch.me',
  'repl.co',
  'replit.dev',
  'replit.app',
  // Google / Firebase / Blogger
  'firebaseapp.com',
  'web.app',
  'appspot.com',
  'run.app',
  'cloudfunctions.net',
  'storage.googleapis.com',
  'blogspot.com',
  'blogspot.co.uk',
  'blogspot.de',
  'blogspot.fr',
  'blogspot.jp',
  'blogspot.in',
  'blogspot.com.br',
  'blogspot.com.au',
  'blogspot.ca',
  'wordpress.com',
  // AWS & Azure & CDNs
  'cloudfront.net',
  's3.amazonaws.com',
  '*.s3.amazonaws.com',
  'azurewebsites.net',
  'azureedge.net',
  'azurefd.net',
  'blob.core.windows.net',
  'cloudapp.azure.com',
  'b-cdn.net',
  'fastly.net',
  'akamaized.net',
  // Tunnels & Dynamic DNS
  'ngrok.io',
  'ngrok-free.app',
  'ngrok.app',
  'duckdns.org',
  'no-ip.org',
  'no-ip.biz',
  'ddns.net',
  'hopto.org',
  'zapto.org',
  // CentralNic / shared registry second-level private domains
  'uk.com',
  'us.com',
  'eu.com',
  'de.com',
  'cn.com',
  'jpn.com',
  'br.com',
  'ru.com',
  'sa.com',
  'gb.com',
  'za.com',
  'qc.com',
  'uk.net',
  'se.net',
  'gb.net'
])

function isAwsRegionalS3Suffix(labels: string[], startIndex: number): boolean {
  const rest = labels.slice(startIndex)
  // s3.<region>.amazonaws.com or s3-website.<region>.amazonaws.com or s3-website-<region>.amazonaws.com
  if (
    rest.length === 4 &&
    (rest[0] === 's3' || rest[0] === 's3-website') &&
    rest[2] === 'amazonaws' &&
    rest[3] === 'com'
  ) {
    return true
  }
  if (
    rest.length === 3 &&
    /^s3[-.][a-z0-9-]+$/.test(rest[0]) &&
    rest[1] === 'amazonaws' &&
    rest[2] === 'com'
  ) {
    return true
  }
  return false
}

function isIpv4OrBracketedIp(clean: string): boolean {
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean) ||
    (clean.startsWith('[') && clean.includes(':')) ||
    clean.includes(':')
  )
}

/**
 * Resolves the effective public suffix and registrable domain (eTLD+1) using PSL semantics
 * (longest-match among exact, wildcard, and exception rules).
 */
export function parseDomainInfo(hostname: string): DomainSuffixInfo {
  const clean = hostname.toLowerCase().replace(/\.$/, '')
  if (!clean || isIpv4OrBracketedIp(clean)) {
    return { publicSuffix: '', registrableDomain: clean, isPrivateSuffix: false }
  }

  const labels = clean.split('.').filter((part) => part.length > 0)
  if (labels.length <= 1) {
    return { publicSuffix: clean, registrableDomain: clean, isPrivateSuffix: false }
  }

  let bestLength = 1
  let bestPrivate = false

  for (let i = 0; i < labels.length; i++) {
    const candidate = labels.slice(i).join('.')
    const len = labels.length - i

    if (EXCEPTION_SUFFIXES.has(candidate)) {
      const effectiveLen = Math.max(1, len - 1)
      const publicSuffix = labels.slice(-effectiveLen).join('.')
      const regLen = Math.min(labels.length, effectiveLen + 1)
      return {
        publicSuffix,
        registrableDomain: labels.slice(-regLen).join('.'),
        isPrivateSuffix: false
      }
    }

    if (PRIVATE_SUFFIXES.has(candidate) || isAwsRegionalS3Suffix(labels, i)) {
      if (len >= bestLength) {
        bestLength = len
        bestPrivate = true
      }
      continue
    }

    if (ICANN_SUFFIXES.has(candidate)) {
      if (len > bestLength) {
        bestLength = len
        bestPrivate = false
      }
      continue
    }

    if (i + 1 < labels.length) {
      const wildcard = `*.${labels.slice(i + 1).join('.')}`
      if (PRIVATE_SUFFIXES.has(wildcard)) {
        if (len >= bestLength) {
          bestLength = len
          bestPrivate = true
        }
        continue
      }
      if (ICANN_SUFFIXES.has(wildcard) && len > bestLength) {
        bestLength = len
        bestPrivate = false
      }
    }
  }

  const publicSuffix = labels.slice(-bestLength).join('.')
  // If hostname itself IS a private suffix (e.g. 'github.io'), treat it as the base domain rather
  // than marking the platform's root domain as a private tenant subdomain.
  const isSuffixOnly = labels.length <= bestLength
  const regLength = isSuffixOnly ? labels.length : bestLength + 1
  return {
    publicSuffix,
    registrableDomain: labels.slice(-regLength).join('.'),
    isPrivateSuffix: !isSuffixOnly && bestPrivate
  }
}
