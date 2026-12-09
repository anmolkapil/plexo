import type {
  LinkAnalysisResult,
  LinkIndicator,
  LinkIndicatorCategory,
  RiskLevel
} from '@shared/linkAnalysis'
import { cn } from 'cn'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  ExternalLink,
  FileText,
  Globe,
  Info,
  Lock,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  XCircle
} from 'lucide-react'
import { useState } from 'react'
import { formatBytes } from '../utils/format'
import { Button } from './ui/button'

const RISK_CONFIG: Record<
  RiskLevel,
  {
    icon: typeof ShieldCheck
    label: string
    color: string
    bg: string
    border: string
    barColor: string
  }
> = {
  safe: {
    icon: ShieldCheck,
    label: 'Safe',
    color: 'text-emerald-600 dark:text-emerald-400',
    bg: 'bg-emerald-500/10',
    border: 'border-emerald-500/30',
    barColor: 'bg-emerald-500'
  },
  low: {
    icon: Shield,
    label: 'Low Risk',
    color: 'text-blue-600 dark:text-blue-400',
    bg: 'bg-blue-500/10',
    border: 'border-blue-500/30',
    barColor: 'bg-blue-500'
  },
  medium: {
    icon: ShieldAlert,
    label: 'Medium Risk',
    color: 'text-amber-600 dark:text-amber-400',
    bg: 'bg-amber-500/10',
    border: 'border-amber-500/30',
    barColor: 'bg-amber-500'
  },
  high: {
    icon: ShieldX,
    label: 'High Risk',
    color: 'text-orange-600 dark:text-orange-400',
    bg: 'bg-orange-500/10',
    border: 'border-orange-500/30',
    barColor: 'bg-orange-500'
  },
  critical: {
    icon: XCircle,
    label: 'Critical',
    color: 'text-red-600 dark:text-red-400',
    bg: 'bg-red-500/10',
    border: 'border-red-500/30',
    barColor: 'bg-red-500'
  }
}

const CATEGORY_LABELS: Record<LinkIndicatorCategory, string> = {
  'url-structure': 'URL',
  reputation: 'REP',
  tls: 'TLS',
  dns: 'DNS',
  redirects: 'REDIR',
  'http-metadata': 'HTTP',
  'domain-intel': 'RDAP'
}

const RISK_ORDER: RiskLevel[] = ['critical', 'high', 'medium', 'low', 'safe']

function MetadataGrid({
  rows
}: {
  rows: Array<{ label: string; value: React.ReactNode }>
}): React.JSX.Element {
  return (
    <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1 pl-5 text-[10.5px]">
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <div className="font-mono text-muted-foreground">{row.label}</div>
          <div className="min-w-0 truncate font-mono font-medium text-foreground">{row.value}</div>
        </div>
      ))}
    </div>
  )
}

function SectionCard({
  icon: Icon,
  iconClassName,
  title,
  children
}: {
  icon: typeof Globe
  iconClassName?: string
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-background/60 p-2.5">
      <div className="flex items-center gap-2">
        <Icon className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground', iconClassName)} />
        <span className="text-[11px] font-semibold text-foreground">{title}</span>
      </div>
      {children}
    </div>
  )
}

function RiskBadge({ risk }: { risk: RiskLevel }): React.JSX.Element {
  const config = RISK_CONFIG[risk]
  const Icon = config.icon
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wider uppercase',
        config.bg,
        config.border,
        config.color
      )}
    >
      <Icon className="h-3 w-3" />
      {config.label}
    </span>
  )
}

function IndicatorRow({ indicator }: { indicator: LinkIndicator }): React.JSX.Element {
  const config = RISK_CONFIG[indicator.risk]
  const Icon = config.icon
  const [expanded, setExpanded] = useState(false)
  return (
    <button
      type="button"
      onClick={() => setExpanded(!expanded)}
      aria-expanded={expanded}
      className={cn(
        'flex w-full flex-col gap-1 rounded-lg border bg-background/60 px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-secondary)]',
        config.border
      )}
    >
      <div className="flex items-center gap-2">
        <Icon className={cn('h-3.5 w-3.5 shrink-0', config.color)} />
        <span className="rounded border border-border px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
          {CATEGORY_LABELS[indicator.category]}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground">
          {indicator.label}
        </span>
        <RiskBadge risk={indicator.risk} />
        {expanded ? (
          <ChevronUp className="h-3 w-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        )}
      </div>
      {expanded && (
        <p className="pl-5 text-[10.5px] leading-relaxed text-muted-foreground">
          {indicator.detail}
        </p>
      )}
    </button>
  )
}

function UrlMetadataSection({ result }: { result: LinkAnalysisResult }): React.JSX.Element {
  const { urlMetadata: meta } = result
  const rows: Array<{ label: string; value: React.ReactNode }> = [
    { label: 'Scheme', value: meta.scheme.toUpperCase() },
    { label: 'Host', value: meta.hostname },
    { label: 'Domain', value: meta.registrableDomain || '—' }
  ]
  if (meta.unicodeHostname) rows.push({ label: 'IDN Decoded', value: meta.unicodeHostname })
  if (meta.tld) rows.push({ label: 'TLD', value: meta.tld })
  if (meta.fileName) rows.push({ label: 'URL File', value: meta.fileName })
  if (meta.doubleExtension) {
    rows.push({
      label: 'Double Ext',
      value: <span className="text-red-500">{meta.doubleExtension}</span>
    })
  } else if (meta.fileExtension) {
    rows.push({ label: 'Extension', value: meta.fileExtension })
  }
  if (meta.queryParamCount > 0) {
    rows.push({
      label: 'Query Params',
      value: `${meta.queryParamCount}${meta.hasTrackingParams ? ' (tracking present)' : ''}`
    })
  }
  return (
    <SectionCard icon={FileText} title="URL & File Metadata">
      <MetadataGrid rows={rows} />
    </SectionCard>
  )
}

function HttpMetadataSection({ result }: { result: LinkAnalysisResult }): React.JSX.Element | null {
  const http = result.httpMetadata
  if (!http) return null
  const rows: Array<{ label: string; value: React.ReactNode }> = [
    { label: 'HTTP Status', value: http.statusCode ?? '—' }
  ]
  if (http.server) rows.push({ label: 'Server', value: http.server })
  if (http.cdnProvider) rows.push({ label: 'CDN / Edge', value: http.cdnProvider })
  if (http.contentType) rows.push({ label: 'Content-Type', value: http.contentType })
  if (http.contentLength !== null) {
    rows.push({
      label: 'Content-Length',
      value: `${formatBytes(http.contentLength)} (${http.contentLength} B)`
    })
  }
  if (http.fileName) rows.push({ label: 'Header File', value: http.fileName })
  if (http.etag) rows.push({ label: 'ETag', value: http.etag })
  if (http.lastModified) rows.push({ label: 'Last-Modified', value: http.lastModified })
  if (http.poweredBy) rows.push({ label: 'Powered-By', value: http.poweredBy })

  const sec = http.securityHeaders
  const enabledHeaders = [
    sec.hsts && 'HSTS',
    sec.csp && 'CSP',
    sec.xContentTypeOptions && 'nosniff',
    sec.xFrameOptions && 'XFO'
  ].filter(Boolean) as string[]
  rows.push({
    label: 'Sec Headers',
    value: enabledHeaders.length > 0 ? enabledHeaders.join(', ') : 'None advertised'
  })

  return (
    <SectionCard icon={Server} title="HTTP & Server Metadata">
      <MetadataGrid rows={rows} />
    </SectionCard>
  )
}

function SslSection({ result }: { result: LinkAnalysisResult }): React.JSX.Element | null {
  if (!result.ssl) return null
  const { ssl } = result
  const isValid = ssl.daysRemaining >= 0 && !ssl.selfSigned && ssl.trusted
  const rows: Array<{ label: string; value: React.ReactNode }> = [
    { label: 'Issuer', value: ssl.issuer },
    { label: 'Subject', value: ssl.subject },
    { label: 'Protocol', value: ssl.protocol },
    {
      label: 'Trust',
      value: (
        <span className={isValid ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'}>
          {ssl.trusted
            ? 'Trusted CA'
            : ssl.selfSigned
              ? 'Self-signed'
              : (ssl.authorizationError ?? 'Untrusted')}
        </span>
      )
    },
    {
      label: 'Expires',
      value: (
        <span
          className={
            ssl.daysRemaining < 0
              ? 'text-red-500'
              : ssl.daysRemaining < 30
                ? 'text-amber-500'
                : 'text-foreground'
          }
        >
          {ssl.daysRemaining < 0
            ? `Expired ${Math.abs(ssl.daysRemaining)}d ago`
            : `${ssl.daysRemaining}d remaining`}
        </span>
      )
    }
  ]
  if (ssl.subjectAltNames.length > 0) {
    rows.push({ label: 'SANs', value: ssl.subjectAltNames.slice(0, 4).join(', ') })
  }
  if (ssl.fingerprint256) {
    rows.push({ label: 'SHA-256', value: ssl.fingerprint256.slice(0, 29) + '…' })
  }

  return (
    <SectionCard
      icon={Lock}
      iconClassName={isValid ? 'text-emerald-500' : 'text-amber-500'}
      title="SSL / TLS Certificate"
    >
      <MetadataGrid rows={rows} />
    </SectionCard>
  )
}

function DnsSection({ result }: { result: LinkAnalysisResult }): React.JSX.Element | null {
  const { dns, resolvedIps } = result
  if (
    resolvedIps.length === 0 &&
    dns.nameservers.length === 0 &&
    dns.cnames.length === 0 &&
    dns.mxRecords.length === 0
  ) {
    return null
  }

  const rows: Array<{ label: string; value: React.ReactNode }> = []
  if (resolvedIps.length > 0) rows.push({ label: 'Resolved IPs', value: resolvedIps.join(', ') })
  if (dns.reverseHostnames.length > 0) {
    rows.push({ label: 'Reverse PTR', value: dns.reverseHostnames.join(', ') })
  }
  if (dns.cnames.length > 0) rows.push({ label: 'CNAME', value: dns.cnames.join(', ') })
  if (dns.nameservers.length > 0) {
    rows.push({ label: 'Nameservers', value: dns.nameservers.slice(0, 3).join(', ') })
  }
  if (dns.mxRecords.length > 0) {
    rows.push({
      label: 'Mail (MX)',
      value: dns.mxRecords
        .slice(0, 2)
        .map((m) => m.exchange)
        .join(', ')
    })
  }
  if (dns.nameservers.length > 0 || dns.mxRecords.length > 0) {
    rows.push({
      label: 'Email Auth',
      value: `SPF: ${dns.spfPresent ? 'Yes' : 'No'} · DMARC: ${dns.dmarcPresent ? 'Yes' : 'No'}`
    })
  }

  return (
    <SectionCard icon={Globe} title="DNS & Network Intelligence">
      <MetadataGrid rows={rows} />
    </SectionCard>
  )
}

function DomainIntelSection({ result }: { result: LinkAnalysisResult }): React.JSX.Element | null {
  const intel = result.domainIntel
  if (!intel) return null
  const rows: Array<{ label: string; value: React.ReactNode }> = [
    { label: 'Domain', value: intel.registrableDomain }
  ]
  if (intel.registrar) rows.push({ label: 'Registrar', value: intel.registrar })
  if (intel.domainAgeDays !== null) {
    rows.push({
      label: 'Domain Age',
      value: `${intel.domainAgeDays}d (${intel.createdDate?.slice(0, 10) ?? 'unknown'})`
    })
  }
  if (intel.expiryDate) rows.push({ label: 'Registry Exp', value: intel.expiryDate.slice(0, 10) })
  if (intel.status.length > 0) {
    rows.push({ label: 'EPP Status', value: intel.status.slice(0, 2).join(', ') })
  }

  return (
    <SectionCard icon={Database} title="Domain Intel (RDAP)">
      <MetadataGrid rows={rows} />
    </SectionCard>
  )
}

function RedirectSection({ result }: { result: LinkAnalysisResult }): React.JSX.Element | null {
  const redirectHops = result.redirects.filter(
    (hop) => hop.statusCode >= 300 && hop.statusCode < 400
  )
  if (redirectHops.length === 0 && result.finalUrl === result.url) return null
  return (
    <SectionCard
      icon={ExternalLink}
      title={`Redirect Chain (${redirectHops.length} hop${redirectHops.length !== 1 ? 's' : ''})`}
    >
      <div className="flex flex-col gap-0.5 pl-5">
        {result.redirects.map((hop, i) => (
          <div key={`${hop.url}-${i}`} className="flex items-center gap-2 text-[10px]">
            <span
              className={cn(
                'w-7 shrink-0 rounded px-1 py-0.5 text-center font-mono font-semibold',
                hop.statusCode >= 300 && hop.statusCode < 400
                  ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                  : hop.statusCode >= 200 && hop.statusCode < 300
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : 'bg-red-500/15 text-red-600 dark:text-red-400'
              )}
            >
              {hop.statusCode || 'ERR'}
            </span>
            <span className="truncate font-mono text-muted-foreground">{hop.url}</span>
          </div>
        ))}
        {result.finalUrl !== result.url && (
          <div className="mt-1 truncate font-mono text-[10px] text-foreground">
            Final: {result.finalUrl}
          </div>
        )}
      </div>
    </SectionCard>
  )
}

function RiskBar({ risk }: { risk: RiskLevel }): React.JSX.Element {
  const levels: RiskLevel[] = ['safe', 'low', 'medium', 'high', 'critical']
  const active = levels.indexOf(risk)
  return (
    <div className="flex h-1.5 w-16 shrink-0 gap-0.5">
      {levels.map((level, i) => (
        <div
          key={level}
          className={cn(
            'flex-1 rounded-full transition-all duration-300',
            i <= active ? RISK_CONFIG[risk].barColor : 'bg-muted-foreground/15'
          )}
        />
      ))}
    </div>
  )
}

interface LinkAnalysisPanelProps {
  result: LinkAnalysisResult
  defaultExpanded?: boolean
  onRunOnlineCheck?: () => void
}

export function LinkAnalysisPanel({
  result,
  defaultExpanded = false,
  onRunOnlineCheck
}: LinkAnalysisPanelProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(
    defaultExpanded || result.overallRisk === 'high' || result.overallRisk === 'critical'
  )
  const config = RISK_CONFIG[result.overallRisk]
  const Icon = config.icon

  const sortedIndicators = [...result.indicators].sort(
    (a, b) => RISK_ORDER.indexOf(a.risk) - RISK_ORDER.indexOf(b.risk)
  )

  const safeCount = result.indicators.filter((i) => i.risk === 'safe').length
  const warningCount = result.indicators.filter(
    (i) => i.risk === 'medium' || i.risk === 'low'
  ).length
  const dangerCount = result.indicators.filter(
    (i) => i.risk === 'high' || i.risk === 'critical'
  ).length

  const isOfflineOnly = !result.checks.dns && !result.checks.rdap
  const canQueryOnline =
    isOfflineOnly &&
    Boolean(onRunOnlineCheck) &&
    (result.urlMetadata.scheme === 'http' || result.urlMetadata.scheme === 'https')

  const summaryBits = [
    result.ssl ? `${result.ssl.protocol}` : result.urlMetadata.scheme.toUpperCase(),
    result.httpMetadata?.cdnProvider ?? result.httpMetadata?.server ?? null,
    isOfflineOnly ? 'Offline check' : null
  ].filter(Boolean)

  return (
    <div
      data-testid="link-analysis-panel"
      data-risk={result.overallRisk}
      className={cn(
        'flex flex-col rounded-[9px] border transition-all duration-300',
        config.border,
        config.bg
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        className="flex items-center gap-2.5 px-3 py-2 text-left"
      >
        <Icon className={cn('h-4 w-4 shrink-0', config.color)} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className={cn('truncate text-[11.5px] font-semibold', config.color)}>
            Link Analysis: {config.label}
          </span>
          <span className="shrink-0 rounded border border-border/60 px-1.5 py-0.5 font-mono text-[9.5px] text-foreground">
            {result.riskScore}/100
          </span>
          <RiskBar risk={result.overallRisk} />
          {summaryBits.length > 0 && (
            <span className="hidden truncate font-mono text-[10px] text-muted-foreground sm:inline">
              {summaryBits.join(' · ')}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {dangerCount > 0 && (
            <span className="flex items-center gap-0.5 font-mono text-[10px] font-medium text-red-500">
              <AlertTriangle className="h-3 w-3" /> {dangerCount}
            </span>
          )}
          {warningCount > 0 && (
            <span className="flex items-center gap-0.5 font-mono text-[10px] font-medium text-amber-500">
              <Info className="h-3 w-3" /> {warningCount}
            </span>
          )}
          {safeCount > 0 && (
            <span className="flex items-center gap-0.5 font-mono text-[10px] font-medium text-emerald-500">
              <CheckCircle2 className="h-3 w-3" /> {safeCount}
            </span>
          )}
          <span className="font-mono text-[9.5px] text-muted-foreground">
            {result.durationMs}ms
          </span>
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="flex max-h-56 flex-col gap-2 overflow-y-auto border-t border-border/50 px-3 pt-2 pb-3">
          {sortedIndicators.length > 0 && (
            <div className="flex flex-col gap-1">
              {sortedIndicators.map((indicator, index) => (
                <IndicatorRow key={`${indicator.id}-${index}`} indicator={indicator} />
              ))}
            </div>
          )}

          <UrlMetadataSection result={result} />
          <HttpMetadataSection result={result} />
          <SslSection result={result} />
          <DnsSection result={result} />
          <DomainIntelSection result={result} />
          <RedirectSection result={result} />
          {canQueryOnline && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-2.5 py-2 text-[10.5px]">
              <span className="text-muted-foreground">
                DNS records and rdap.org domain age weren’t queried to keep links private.
              </span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                className="shrink-0"
                onClick={onRunOnlineCheck}
              >
                Check DNS &amp; RDAP
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
