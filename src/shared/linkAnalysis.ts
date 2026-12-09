/** Types and constants for OSINT-based pre-download link analysis and metadata extraction. */

export type RiskLevel = 'safe' | 'low' | 'medium' | 'high' | 'critical'

export type LinkIndicatorCategory =
  'url-structure' | 'reputation' | 'tls' | 'dns' | 'redirects' | 'http-metadata' | 'domain-intel'

export interface LinkIndicator {
  /** Short machine-readable key, e.g. 'ip-host', 'suspicious-tld'. */
  id: string
  /** Which OSINT layer produced this indicator. */
  category: LinkIndicatorCategory
  /** Human-readable label shown in the UI. */
  label: string
  /** Longer explanation of what was checked and why the result matters. */
  detail: string
  risk: RiskLevel
}

export interface RedirectHop {
  url: string
  statusCode: number
}

export interface SslInfo {
  issuer: string
  subject: string
  subjectAltNames: string[]
  validFrom: string
  validTo: string
  /** Days until the certificate expires (negative when expired). */
  daysRemaining: number
  /** True when the cert is self-signed (issuer === subject or self-signed TLS auth error). */
  selfSigned: boolean
  /** True when Node's TLS root trust store + hostname verification passed. */
  trusted: boolean
  /** Authorization failure reason from Node's TLS stack, if any. */
  authorizationError: string | null
  protocol: string
  /** SHA-256 certificate fingerprint when provided by TLS socket. */
  fingerprint256: string | null
}

export interface HttpMetadata {
  statusCode: number | null
  server: string | null
  contentType: string | null
  contentLength: number | null
  contentDisposition: string | null
  fileName: string | null
  etag: string | null
  lastModified: string | null
  poweredBy: string | null
  cdnProvider: string | null
  securityHeaders: {
    hsts: boolean
    csp: boolean
    xContentTypeOptions: boolean
    xFrameOptions: boolean
  }
}

export interface DnsMetadata {
  ipv4: string[]
  ipv6: string[]
  cnames: string[]
  nameservers: string[]
  mxRecords: Array<{ exchange: string; priority: number }>
  spfPresent: boolean
  dmarcPresent: boolean
  reverseHostnames: string[]
}

export interface DomainIntelMetadata {
  registrableDomain: string
  registrar: string | null
  createdDate: string | null
  updatedDate: string | null
  expiryDate: string | null
  domainAgeDays: number | null
  status: string[]
}

export interface UrlMetadata {
  scheme: string
  hostname: string
  unicodeHostname: string | null
  registrableDomain: string
  tld: string
  port: string | null
  isPrivateSuffix?: boolean
  fileName: string | null
  fileExtension: string | null
  doubleExtension: string | null
  queryParamCount: number
  hasTrackingParams: boolean
  hasCredentials: boolean
  isIpAddress: boolean
  isObfuscatedIp: boolean
  isShortener: boolean
  isTrustedHost: boolean
}

export interface LinkChecksPerformed {
  url: boolean
  headers: boolean
  tls: boolean
  dns: boolean
  rdap: boolean
}

export interface ProbeLinkMetadata {
  finalUrl: string
  redirects: RedirectHop[]
  httpMetadata: HttpMetadata | null
  ssl: SslInfo | null
}

export interface LinkAnalysisOptions {
  /** Reuse headers, redirects, and TLS summary already collected by probeUrl. */
  probe?: ProbeLinkMetadata
  /** Opt-in: query DNS records (A, AAAA, CNAME, NS, MX, TXT, _dmarc, PTR). Default: false. */
  enableDns?: boolean
  /** Opt-in: query public RDAP (e.g. rdap.org) for domain registration age. Default: false. */
  enableRdap?: boolean
  /** Opt-in: issue origin HEAD/GET + TLS requests when `probe` is absent. Default: false. */
  enableHttpFetch?: boolean
  /** Deprecated compatibility option: HTTP probes now default to false unless enableHttpFetch is true. */
  skipHttpFetch?: boolean
}

export interface LinkAnalysisResult {
  /** The URL that was analyzed. */
  url: string
  /** Overall risk assessment (worst individual risk level). */
  overallRisk: RiskLevel
  /** Normalized 0-100 risk score derived from indicators. */
  riskScore: number
  /** Which analysis layers ran (offline URL/probe checks vs opt-in network queries). */
  checks: LinkChecksPerformed
  /** Individual checks, each with its category, risk level, and explanation. */
  indicators: LinkIndicator[]
  /** Full redirect chain followed during analysis. */
  redirects: RedirectHop[]
  /** SSL/TLS certificate details — null for non-HTTPS or when inspection failed. */
  ssl: SslInfo | null
  /** Resolved IP address(es) for the hostname. */
  resolvedIps: string[]
  /** Structural metadata parsed from the URL itself. */
  urlMetadata: UrlMetadata
  /** DNS intelligence beyond basic A lookup (NS, MX, CNAME, SPF, DMARC, PTR). */
  dns: DnsMetadata
  /** HTTP metadata extracted from the final endpoint headers, or null if unreachable. */
  httpMetadata: HttpMetadata | null
  /** Public domain registration intelligence via RDAP, or null when local/unavailable. */
  domainIntel: DomainIntelMetadata | null
  /** The final URL after following all redirects. */
  finalUrl: string
  /** ISO timestamp of when this analysis was performed. */
  analyzedAt: string
  /** How long the analysis took, in milliseconds. */
  durationMs: number
}

/** Suspicious TLDs frequently associated with phishing or disposable domains. */
export const SUSPICIOUS_TLDS = new Set([
  '.tk',
  '.ml',
  '.ga',
  '.cf',
  '.gq', // Freenom free TLDs
  '.buzz',
  '.top',
  '.xyz',
  '.club', // Cheap / bulk-registered
  '.work',
  '.click',
  '.link',
  '.surf',
  '.rest',
  '.fit',
  '.loan',
  '.win',
  '.racing',
  '.review',
  '.stream',
  '.date',
  '.download',
  '.bid',
  '.trade',
  '.party',
  '.science',
  '.cricket',
  '.accountant',
  '.faith',
  '.men',
  '.zip',
  '.mov' // Confusable with file extensions
])

/** Well-known, high-trust domains for file hosting / CDNs. */
export const TRUSTED_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
  'releases.ubuntu.com',
  'cdimage.ubuntu.com',
  'dl.google.com',
  'storage.googleapis.com',
  'download.microsoft.com',
  'aka.ms',
  'cdn.kernel.org',
  'mirrors.kernel.org',
  'ftp.gnu.org',
  'mirror.ctan.org',
  'download.mozilla.org',
  'archive.mozilla.org',
  'sourceforge.net',
  'downloads.sourceforge.net',
  'dl.fedoraproject.org',
  'download.opensuse.org',
  'archive.apache.org',
  'downloads.apache.org',
  'pypi.org',
  'files.pythonhosted.org',
  'registry.npmjs.org',
  'npmjs.com',
  'crates.io',
  'static.crates.io',
  'rubygems.org',
  'repo1.maven.org',
  'archive.org'
])

/** Known URL-shortening services — they obscure the true destination. */
export const URL_SHORTENERS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'ow.ly',
  'is.gd',
  'v.gd',
  'buff.ly',
  'rb.gy',
  'cutt.ly',
  'shorturl.at',
  'tiny.cc',
  'surl.li',
  'qr.ae',
  'rebrand.ly'
])

/** High-value target brands paired with their legitimate registrable domains. */
export const PROTECTED_BRANDS: ReadonlyArray<{
  brand: string
  legitimateDomains: readonly string[]
}> = [
  { brand: 'paypal', legitimateDomains: ['paypal.com', 'paypalobjects.com'] },
  {
    brand: 'microsoft',
    legitimateDomains: [
      'microsoft.com',
      'live.com',
      'outlook.com',
      'office.com',
      'office365.com',
      'azure.com',
      'windowsupdate.com',
      'visualstudio.com',
      'aka.ms',
      'msn.com'
    ]
  },
  { brand: 'apple', legitimateDomains: ['apple.com', 'icloud.com', 'mzstatic.com'] },
  {
    brand: 'google',
    legitimateDomains: [
      'google.com',
      'googleapis.com',
      'gstatic.com',
      'googleusercontent.com',
      'youtube.com',
      'android.com',
      'chrome.com'
    ]
  },
  {
    brand: 'amazon',
    legitimateDomains: ['amazon.com', 'amazonaws.com', 'cloudfront.net', 'media-amazon.com']
  },
  { brand: 'netflix', legitimateDomains: ['netflix.com', 'nflxvideo.net'] },
  { brand: 'facebook', legitimateDomains: ['facebook.com', 'fbcdn.net', 'meta.com'] },
  {
    brand: 'github',
    legitimateDomains: ['github.com', 'githubusercontent.com', 'github.io', 'githubassets.com']
  },
  {
    brand: 'steam',
    legitimateDomains: ['steampowered.com', 'steamcommunity.com', 'steamstatic.com']
  },
  { brand: 'discord', legitimateDomains: ['discord.com', 'discordapp.com', 'discord.gg'] },
  { brand: 'adobe', legitimateDomains: ['adobe.com', 'adobelogin.com'] },
  { brand: 'dropbox', legitimateDomains: ['dropbox.com', 'dropboxusercontent.com'] },
  { brand: 'coinbase', legitimateDomains: ['coinbase.com'] },
  { brand: 'binance', legitimateDomains: ['binance.com', 'binance.us'] },
  { brand: 'chase', legitimateDomains: ['chase.com', 'jpmorganchase.com'] },
  { brand: 'wellsfargo', legitimateDomains: ['wellsfargo.com'] },
  { brand: 'dhl', legitimateDomains: ['dhl.com'] },
  { brand: 'fedex', legitimateDomains: ['fedex.com'] }
]

/** Tracking query parameter names / prefixes stripped or flagged for OSINT transparency. */
export const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'yclid'
])

/** Credential-lure keywords used in phishing hostnames/paths on untrusted domains. */
export const PHISHING_LURE_KEYWORDS =
  /(?:^|[-_./])(?:login|signin|sign-in|verify|verification|account-update|suspend|suspended|webscr|wallet-connect|security-check|unlock-account|confirm-identity)(?:$|[-_./?])/i

/**
 * Patterns often seen in suspicious URLs (kept narrow to avoid false positives on
 * normal filenames with spaces or brand paths on trusted domains).
 */
export const SUSPICIOUS_URL_PATTERNS = [
  PHISHING_LURE_KEYWORDS,
  /@/, // Userinfo trick: https://good.com@evil.com
  /[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/, // Raw IP in URL
  /%25[0-9a-f]{2}|(?:%[0-9a-f]{2}){6,}/i, // Double or excessive percent-encoding
  /\.exe$|\.scr$|\.bat$|\.cmd$|\.msi$|\.ps1$|\.vbs$/i // Dangerous extensions
]

/** Potentially dangerous executable or script file extensions. */
export const DANGEROUS_EXTENSIONS = new Set([
  '.exe',
  '.scr',
  '.bat',
  '.cmd',
  '.msi',
  '.ps1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.lnk',
  '.cpl',
  '.pif'
])

/** Benign document/media/archive extensions often used as lures in double-extension malware. */
export const DECOY_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.rtf',
  '.csv',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.mp4',
  '.mp3',
  '.zip',
  '.rar',
  '.7z'
])
