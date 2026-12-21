import { DEFAULT_DOWNLOAD_SCHEDULE, scheduleTime, validSchedule } from '@shared/downloadSchedule'
import { sameProxyEndpoint } from '@shared/proxy'
import { PrivacyPage } from './ReportingPreference'
import { UpdatesPage } from './UpdateIndicator'
import { ScheduleFields } from './ScheduleFields'
import { DATA_LIMIT_PERIODS, dataUsageLabel, nextDataReset } from '@shared/dataLimits'
import {
  DEFAULT_SLOW_MODE_SPEED,
  DOWNLOADS_AT_ONCE,
  type AppSettings,
  type DataLimitPeriod,
  type NetworkPreference,
  type UsenetServer
} from '@shared/types'
import { ChevronDown, Minus, Plus } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AVAILABLE_LOCALES, changeRendererLanguage } from '../i18n'
import { useNetworkUsage } from '../hooks/useNetworks'
import { useNetworkVisuals } from '../hooks/useNetworkVisuals'
import { useAppStore, withoutPassword } from '../store/useAppStore'
import { describeError, formatBytes, formatDataUsage, toDisplayPath } from '../utils/format'
import { useFormatSpeedLimit } from '../hooks/useFormatSpeed'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction
} from './ui/alert-dialog'
import { Alert, AlertDescription } from './ui/alert'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from './ui/dropdown-menu'
import { Input } from './ui/input'
import { Switch } from './ui/switch'
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group'
import { UsenetServerDialog } from './UsenetServerDialog'
import {
  draftFromProxy,
  parsedProxyPort,
  proxyFromDraft,
  type ProxyDraft
} from '../utils/proxyForm'
import { ProxyFields } from './ProxyFields'

/** The page key for Usenet, beside networks' interface ids. */
const USENET_PAGE = 'usenet'

const PROXY_PAGE = 'proxy'

/** What the dialog edits: a copy taken when it opens, written back only on Save. */
type Draft = Pick<
  ReturnType<typeof useAppStore.getState>,
  | 'speedLimit'
  | 'slowMode'
  | 'slowModeSpeed'
  | 'downloadsAtOnce'
  | 'networkPreferences'
  | 'downloadSchedule'
  | 'defaultDestinationDir'
  | 'openAtLogin'
  | 'startMinimized'
  | 'language'
  | 'downloadProxy'
>

/** All downloads as a fresh install has them. */
const GENERAL_DEFAULTS = {
  downloadSchedule: undefined,
  speedLimit: undefined,
  slowMode: false,
  slowModeSpeed: DEFAULT_SLOW_MODE_SPEED,
  downloadsAtOnce: DOWNLOADS_AT_ONCE.default,
  defaultDestinationDir: undefined
} satisfies Partial<Draft>

const MB = 1024 ** 2
const GB = 1024 ** 3

/** A speed is typed in the unit picked in the footer; anything under one is a decimal. */
const SPEED_UNITS = {
  bytes: { label: 'MB/s', bytes: MB },
  bits: { label: 'Mbps', bytes: 1000 ** 2 / 8 }
}

const sectionClass = 'flex flex-col gap-2.5 border-t-[0.5px] border-border py-3'
const headingClass = 'font-sans text-[14px] leading-none font-semibold'
const hintClass = 'text-[12.5px] leading-snug text-[var(--text-secondary)]'
const navLabelClass =
  'px-2.5 pt-3 pb-1.5 font-mono text-[10px] tracking-[0.18em] text-muted-foreground uppercase'

/** A number of `unit`s typed in, as bytes; anything that isn't a positive number is ignored. */
function NumberInput({
  bytes,
  unit,
  unitBytes,
  label,
  disabled = false,
  onChange
}: {
  bytes: number
  unit: string
  unitBytes: number
  label: string
  disabled?: boolean
  onChange: (bytes: number) => void
}): React.JSX.Element {
  // Keep the draft as typed; changing units remounts it using the same byte value. Rounded, as
  // bytes saved in one unit rarely come out whole in another (20 MB/s is 167.77216 Mbps) — but
  // under one by significant digits, not decimals: 1 KB/s is 0.000977 MB/s, and two decimals read
  // that as a 0 MB/s limit that still applies.
  const [text, setText] = useState(() => {
    const value = bytes / unitBytes
    return String(Number(value >= 1 ? value.toFixed(2) : value.toPrecision(3)))
  })
  return (
    <span className="flex items-center gap-2">
      <Input
        aria-label={label}
        inputMode="decimal"
        disabled={disabled}
        value={text}
        onChange={(event) => {
          setText(event.target.value)
          const value = Number(event.target.value)
          const converted = Math.round(value * unitBytes)
          if (Number.isSafeInteger(converted) && converted > 0) onChange(converted)
        }}
        className="w-20 text-right font-mono tabular-nums"
      />
      <span className="font-mono text-[12px] text-muted-foreground">{unit}</span>
    </span>
  )
}

function SpeedInput({
  bytes,
  label,
  disabled = false,
  onChange
}: {
  bytes: number
  label: string
  disabled?: boolean
  onChange: (bytes: number) => void
}): React.JSX.Element {
  const unit = SPEED_UNITS[useAppStore((store) => store.speedUnit)]
  return (
    <NumberInput
      key={unit.label}
      bytes={bytes}
      unit={unit.label}
      unitBytes={unit.bytes}
      label={`${label}, in ${unit.label}`}
      disabled={disabled}
      onChange={onChange}
    />
  )
}

/** No limit, or an editable limit: a speed when no unit is given. Turning it off retains the
 * last value while open. */
function LimitChoice({
  label,
  value,
  fallback,
  unit,
  unitBytes,
  onChange,
  children
}: {
  children?: React.ReactNode
  label: string
  value: number | undefined
  fallback: number
  unit?: string
  unitBytes?: number
  onChange: (bytes: number | undefined) => void
}): React.JSX.Element {
  const name = useId()
  const [lastValue, setLastValue] = useState(value ?? fallback)
  const enabled = value !== undefined
  const changeValue = (bytes: number): void => {
    setLastValue(bytes)
    onChange(bytes)
  }
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-col gap-2">
      <label className="flex w-fit items-center gap-2.5 text-[13px]">
        <input
          type="radio"
          name={name}
          checked={!enabled}
          onChange={() => {
            if (value !== undefined) setLastValue(value)
            onChange(undefined)
          }}
          className="size-4 accent-[var(--color-accent)]"
        />
        No limit
      </label>
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="flex items-center gap-2.5 text-[13px]">
          <input
            type="radio"
            name={name}
            checked={enabled}
            onChange={() => onChange(lastValue)}
            className="size-4 accent-[var(--color-accent)]"
          />
          Limit to
        </label>
        {unit === undefined || unitBytes === undefined ? (
          <SpeedInput
            key={enabled ? 'on' : 'off'}
            bytes={value ?? lastValue}
            label={label}
            disabled={!enabled}
            onChange={changeValue}
          />
        ) : (
          <NumberInput
            key={enabled ? 'on' : 'off'}
            bytes={value ?? lastValue}
            unit={unit}
            unitBytes={unitBytes}
            label={`${label}, in ${unit}`}
            disabled={!enabled}
            onChange={changeValue}
          />
        )}
        {children}
      </div>
    </div>
  )
}

function GeneralPage({
  running,
  draft,
  change
}: {
  running: number
  draft: Draft
  change: (patch: Partial<Draft>) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const homeDir = useAppStore((store) => store.homeDir)
  const downloadsDir = useAppStore((store) => store.downloadsDir)
  const destinationDir = useAppStore((store) => store.destinationDir)
  const effectiveDestinationDir = draft.defaultDestinationDir ?? (destinationDir || downloadsDir)
  const usesSystemDefault =
    draft.defaultDestinationDir === undefined && effectiveDestinationDir === downloadsDir
  const [missingPath, setMissingPath] = useState<string | null>(null)
  const pinnedFolderMissing = Boolean(
    draft.defaultDestinationDir && missingPath === draft.defaultDestinationDir
  )

  useEffect(() => {
    const dir = draft.defaultDestinationDir
    if (!dir) return
    let disposed = false
    void window.plexo
      .freeSpace(dir)
      .then((bytes) => {
        if (!disposed) setMissingPath(bytes === null ? dir : null)
      })
      .catch(() => {
        if (!disposed) setMissingPath(dir)
      })
    return () => {
      disposed = true
    }
  }, [draft.defaultDestinationDir])
  const {
    speedLimit,
    slowMode,
    slowModeSpeed,
    downloadsAtOnce,
    openAtLogin,
    startMinimized,
    language
  } = draft
  const selectedLocale =
    AVAILABLE_LOCALES.find((locale) => locale.code === language) ?? AVAILABLE_LOCALES[0]
  const [confirmReset, setConfirmReset] = useState(false)
  const atDefaults = Object.entries(GENERAL_DEFAULTS).every(
    ([key, value]) => draft[key as keyof typeof GENERAL_DEFAULTS] === value
  )

  return (
    <>
      <div className="flex flex-col gap-1 pb-3">
        <h3 className="font-sans text-[18px] leading-none font-semibold">All downloads</h3>
        <div className="font-mono text-[12px] text-muted-foreground">
          {running === 0 ? 'No active downloads' : `${running} downloading right now`}
        </div>
      </div>

      <section className={sectionClass}>
        <h4 className={headingClass}>Default download folder</h4>
        <p className={hintClass}>
          New downloads start here rather than remembering one-off folder changes.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1 truncate font-mono text-[12.5px]">
            {toDisplayPath(effectiveDestinationDir, homeDir)}
            {usesSystemDefault && (
              <span className="ml-2 font-sans text-[11px] text-muted-foreground">
                (system default)
              </span>
            )}
            {pinnedFolderMissing && (
              <span className="ml-2 font-sans text-[11px] text-[var(--color-danger)]">
                (folder missing — falls back to system default)
              </span>
            )}
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={async () => {
              const chosen = await window.plexo.chooseDestinationFolder(effectiveDestinationDir)
              if (chosen) change({ defaultDestinationDir: chosen })
            }}
          >
            Change
          </Button>
          {draft.defaultDestinationDir !== undefined && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => change({ defaultDestinationDir: undefined })}
            >
              Reset to default
            </Button>
          )}
        </div>
      </section>

      <section className={sectionClass}>
        <h4 className={headingClass}>Total speed</h4>
        <p className={hintClass}>Limits the combined download speed across all networks.</p>
        <LimitChoice
          label="Total speed"
          value={speedLimit}
          fallback={20 * MB}
          onChange={(speedLimit) => change({ speedLimit })}
        />
      </section>

      <section className={sectionClass}>
        <h4 className={headingClass}>Slow mode</h4>
        <p className={hintClass}>
          Replaces the total speed limit while enabled. Useful during calls or streaming.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <SpeedInput
            bytes={slowModeSpeed}
            label="Slow mode speed"
            onChange={(slowModeSpeed) => change({ slowModeSpeed })}
          />
          <label className="ml-auto flex items-center gap-2 text-[13px]">
            Enabled
            <Switch checked={slowMode} onCheckedChange={(slowMode) => change({ slowMode })} />
          </label>
        </div>
      </section>

      <section className={sectionClass}>
        <h4 className={headingClass}>Downloads at once</h4>
        <p className={hintClass}>Other downloads wait in the queue and start automatically.</p>
        <div className="flex items-center gap-3 text-[13.5px]">
          <div className="flex items-center rounded-lg border border-input">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Decrease simultaneous downloads"
              disabled={downloadsAtOnce <= DOWNLOADS_AT_ONCE.min}
              onClick={() => change({ downloadsAtOnce: downloadsAtOnce - 1 })}
            >
              <Minus />
            </Button>
            <output
              aria-label="Downloads at once"
              className="w-8 text-center font-mono tabular-nums"
            >
              {downloadsAtOnce}
            </output>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Increase simultaneous downloads"
              disabled={downloadsAtOnce >= DOWNLOADS_AT_ONCE.max}
              onClick={() => change({ downloadsAtOnce: downloadsAtOnce + 1 })}
            >
              <Plus />
            </Button>
          </div>
          at the same time
        </div>
      </section>
      <ScheduleFields
        schedule={draft.downloadSchedule ?? DEFAULT_DOWNLOAD_SCHEDULE}
        onChange={(downloadSchedule) => change({ downloadSchedule })}
      />
      <section className={sectionClass}>
        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h4 className={headingClass}>Launch on startup</h4>
            <p className={hintClass}>Automatically start Plexo when your computer turns on.</p>
          </div>
          <Switch
            checked={openAtLogin}
            onCheckedChange={(openAtLogin) => change({ openAtLogin })}
            aria-label="Launch on startup"
          />
        </div>
      </section>

      <section className={sectionClass}>
        <div className="flex items-center justify-between gap-4">
          <div className={openAtLogin ? 'flex flex-col gap-1' : 'flex flex-col gap-1 opacity-60'}>
            <h4 className={headingClass}>Start minimized</h4>
            <p className={hintClass}>
              When launched at startup, open Plexo in the system tray without showing the main
              window.
            </p>
          </div>
          <Switch
            checked={openAtLogin && startMinimized}
            disabled={!openAtLogin}
            onCheckedChange={(startMinimized) => change({ startMinimized })}
            aria-label="Start minimized"
          />
        </div>
      </section>
      <section className={sectionClass}>
        <h4 className={headingClass}>{t('settings.language.title')}</h4>
        <p className={hintClass}>{t('settings.language.hint')}</p>
        <div className="flex items-center">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={t('settings.language.title')}
                >
                  <span>{selectedLocale?.name ?? language}</span>
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                </Button>
              }
            />
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup
                value={language}
                onValueChange={(nextLanguage) => change({ language: nextLanguage })}
              >
                {AVAILABLE_LOCALES.map((locale) => (
                  <DropdownMenuRadioItem key={locale.code} value={locale.code}>
                    {locale.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </section>
      <div className="flex flex-wrap items-center gap-2 border-t-[0.5px] border-border pt-3">
        <Button
          variant="secondary"
          size="sm"
          disabled={atDefaults}
          onClick={() => setConfirmReset(true)}
        >
          Reset to defaults
        </Button>
      </div>
      <AlertDialog open={confirmReset} onOpenChange={setConfirmReset}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset all downloads to defaults?</AlertDialogTitle>
            <AlertDialogDescription>
              This resets total speed, slow mode, downloads at once, default download folder and the
              download schedule. Network limits stay unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => change(GENERAL_DEFAULTS)}>
              Reset to defaults
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function NetworkPage({
  id,
  name,
  used,
  onUsageReset,
  preference,
  change
}: {
  id: string
  name: string
  used: number
  onUsageReset: () => void
  preference: NetworkPreference | undefined
  change: (patch: NetworkPreference) => void
}): React.JSX.Element {
  const dataLimit = preference?.dataLimit
  const period = preference?.dataLimitPeriod ?? 'month'
  const [reset, setReset] = useState<'usage' | 'limits' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirmReset = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      if (reset === 'usage') {
        await window.plexo.resetNetworkUsage(id)
        onUsageReset()
      } else change({ speedLimit: undefined, dataLimit: undefined })
      setReset(null)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  return (
    <>
      <div className="flex flex-col gap-1 pb-3">
        <h3 className="font-sans text-[18px] leading-none font-semibold">{name}</h3>
        <div className="font-mono text-[12px] text-muted-foreground">
          {formatBytes(used)} used by Plexo {dataUsageLabel(period)}
        </div>
      </div>

      <section className={sectionClass}>
        <h4 className={headingClass}>Speed</h4>
        <p className={hintClass}>Limits the combined download speed on {name}.</p>
        <LimitChoice
          label={`${name} speed`}
          value={preference?.speedLimit}
          fallback={10 * MB}
          onChange={(speedLimit) => change({ speedLimit })}
        />
      </section>

      <section className={sectionClass}>
        <h4 className={headingClass}>Data limit</h4>
        <p className={hintClass}>
          Stops downloads on {name} at the limit. Uploads and other apps don’t count.
        </p>
        <LimitChoice
          label={`${name} data limit`}
          value={dataLimit}
          fallback={5 * GB}
          unit="GB"
          unitBytes={GB}
          onChange={(limit) => change({ dataLimit: limit })}
        >
          <span className="text-[12px] text-muted-foreground">per</span>
          <ToggleGroup
            aria-label={`${name} data limit period`}
            value={[period]}
            disabled={dataLimit === undefined}
            onValueChange={(values) => {
              const next = values[0]
              if (next === 'day' || next === 'week' || next === 'month') {
                change({ dataLimitPeriod: next })
              }
            }}
            size="sm"
            spacing={0.5}
            className="bg-secondary p-0.5"
          >
            {DATA_LIMIT_PERIODS.map((entry) => (
              <ToggleGroupItem key={entry.value} value={entry.value}>
                {entry.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </LimitChoice>
        {dataLimit !== undefined && (
          <>
            <UsageBar used={used} limit={dataLimit} period={period} />
            <p className="text-[11.5px] text-muted-foreground">
              Resets{' '}
              {period === 'day'
                ? 'tomorrow at midnight'
                : `on ${nextDataReset(period, now).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}`}
              . {period === 'week' && 'Weeks start Monday. '}Raise the limit or reset data usage to
              keep using this network sooner.
            </p>
          </>
        )}
      </section>
      <div className="flex flex-wrap items-center gap-2 border-t-[0.5px] border-border pt-3">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || used === 0}
          onClick={() => setReset('usage')}
        >
          Reset data usage
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || (preference?.speedLimit === undefined && dataLimit === undefined)}
          onClick={() => setReset('limits')}
        >
          Remove limits
        </Button>
      </div>
      <AlertDialog open={reset !== null} onOpenChange={(open) => !open && !busy && setReset(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {reset === 'usage' ? `Reset data usage for ${name}?` : `Remove limits for ${name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {reset === 'usage'
                ? `This resets ${name}’s usage ${dataUsageLabel(period)} to zero. Its configured limits and usage for other periods stay unchanged. Downloads can use this network again if its data limit was reached.`
                : `This removes ${name}’s speed and data limits. Its recorded data usage stays unchanged. The total speed limit and slow mode still apply.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                void confirmReset()
              }}
            >
              {reset === 'usage' ? 'Reset data usage' : 'Remove limits'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function ProxyPage({
  form,
  edit
}: {
  form: ProxyDraft
  edit: (patch: Partial<ProxyDraft>) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const saved = useAppStore((store) => store.downloadProxy)
  const connected = form.enabled && form.host.trim().length > 0
  return (
    <>
      <div className="flex flex-col gap-1 pb-3">
        <h3 className="font-sans text-[18px] leading-none font-semibold">Download proxy</h3>
        <div className="font-mono text-[12px] text-muted-foreground">
          {connected
            ? `${form.type.toUpperCase()} ${form.host.trim()}:${parsedProxyPort(form.port, form.type)}`
            : 'Off'}
        </div>
      </div>

      <section className={sectionClass}>
        <div className="flex items-center justify-between">
          <h4 className={headingClass}>Proxy server</h4>
          <label className="ml-auto flex items-center gap-2 text-[13px]">
            Enabled
            <Switch checked={form.enabled} onCheckedChange={(enabled) => edit({ enabled })} />
          </label>
        </div>
        <p className={hintClass}>
          {t('settings.proxy.hint', {
            defaultValue:
              'HTTP and Usenet downloads use the per-download proxy first, then the global proxy, then the selected network’s proxy, or connect directly if none is configured. Link checks, torrents, and Telegram do not use the download proxy.'
          })}
        </p>
        {form.enabled && <ProxyFields id="download" draft={form} set={edit} saved={saved} />}
      </section>
    </>
  )
}

function UsenetPage({
  server,
  enabled,
  onEnabledChange,
  onServerSaved
}: {
  /** As saved; null when there's none, undefined until loaded. */
  server: UsenetServer | null | undefined
  enabled: boolean
  onEnabledChange: (enabled: boolean) => void
  onServerSaved: (server: UsenetServer) => void
}): React.JSX.Element {
  const [editing, setEditing] = useState<'server' | 'backup' | null>(null)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const removeBackup = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      onServerSaved(await window.plexo.saveUsenetBackup(null))
      setRemoving(false)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="flex flex-col gap-1 pb-3">
        <h3 className="font-sans text-[18px] leading-none font-semibold">Usenet</h3>
        <div className="font-mono text-[12px] text-muted-foreground">
          {server ? server.host : 'No news server set up'}
        </div>
      </div>

      <section className={sectionClass}>
        <h4 className={headingClass}>Usenet downloads</h4>
        <p className={hintClass}>
          {server === null
            ? 'NZB links and files download from your news server, once it’s set up.'
            : 'NZB links and files download from your news server. When off, an NZB link downloads as a plain file.'}
        </p>
        <label className="flex w-fit items-center gap-2 text-[13px]">
          Enabled
          <Switch
            aria-label="Usenet downloads"
            checked={enabled}
            // Kept with the server: nothing to switch until there is one.
            disabled={!server}
            onCheckedChange={onEnabledChange}
          />
        </label>
      </section>

      <section className={sectionClass}>
        <h4 className={headingClass}>News server</h4>
        <p className={hintClass}>
          Where NZB downloads come from, as your Usenet provider gives it. Changes to the server are
          saved in its own window, right away.
        </p>
        {server && <ServerRows server={server} />}
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={server === undefined}
            onClick={() => setEditing('server')}
          >
            {server ? 'Change server' : 'Set up server'}
          </Button>
        </div>
      </section>

      <section className={sectionClass}>
        <h4 className={headingClass}>Backup server</h4>
        <p className={hintClass}>
          Optional, from another provider: articles your news server doesn’t have are fetched from
          it. It’s only connected to once one is missing.
        </p>
        {server?.backup && <ServerRows server={server.backup} />}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            // It backs up the news server: nothing to back up until there is one.
            disabled={!server}
            onClick={() => setEditing('backup')}
          >
            {server?.backup ? 'Change backup server' : 'Set up backup server'}
          </Button>
          {server?.backup && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              // A failure from a remove that was then cancelled is old news.
              onClick={() => {
                setError(null)
                setRemoving(true)
              }}
            >
              Remove
            </Button>
          )}
        </div>
      </section>
      <UsenetServerDialog
        open={editing === 'server'}
        server={server ?? null}
        onOpenChange={(open) => setEditing(open ? 'server' : null)}
        onSaved={onServerSaved}
      />
      <UsenetServerDialog
        backup
        open={editing === 'backup'}
        server={server?.backup ?? null}
        onOpenChange={(open) => setEditing(open ? 'backup' : null)}
        onSaved={onServerSaved}
      />
      <AlertDialog open={removing} onOpenChange={(open) => !open && !busy && setRemoving(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the backup server?</AlertDialogTitle>
            <AlertDialogDescription>
              Articles your news server doesn’t have will count as missing. Its settings and
              password are forgotten.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                void removeBackup()
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** A news server's settings, as saved. */
function ServerRows({
  server
}: {
  server: Omit<UsenetServer, 'enabled' | 'backup'>
}): React.JSX.Element {
  const rows: [string, string][] = [
    ['Server', `${server.host}:${server.port}`],
    ['SSL', server.tls ? 'On' : 'Off'],
    ['Username', server.username || 'None'],
    ['Connections', String(server.connections)]
  ]
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-[var(--text-secondary)]">{label}</dt>
          <dd className="truncate font-mono">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** "5.00 of 5 GB this month", with a bar that turns red once the limit is reached. */
function UsageBar({
  used,
  limit,
  period = 'month'
}: {
  used: number
  limit: number
  period?: DataLimitPeriod
}): React.JSX.Element {
  const reached = used >= limit
  const color = reached ? 'var(--color-danger)' : 'var(--color-wifi)'
  return (
    <div className="flex items-center gap-3">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full"
          style={{ width: `${Math.min(100, (used / limit) * 100)}%`, background: color }}
        />
      </div>
      <div
        className={`font-mono text-[11.5px] whitespace-nowrap ${reached ? 'text-[var(--color-danger)]' : 'text-muted-foreground'}`}
      >
        {formatBytes(used)} of {formatBytes(limit)} {dataUsageLabel(period)}
      </div>
    </div>
  )
}

/** One line under a network's name: its limits, or that it has reached one. */
function describeLimits(
  preference: NetworkPreference | undefined,
  used: number,
  formatSpeedLimit: (bytesPerSec: number) => string
): string[] {
  if (preference?.dataLimit !== undefined && used >= preference.dataLimit) {
    return ['Data limit reached']
  }
  // A line each, said as the networks menu says them, so the two never read differently.
  const lines = [
    preference?.speedLimit !== undefined && `Limit ${formatSpeedLimit(preference.speedLimit)}`,
    preference?.dataLimit !== undefined && formatDataUsage(used, preference.dataLimit)
  ].filter((line): line is string => typeof line === 'string')
  return lines.length > 0 ? lines : ['No limit']
}

/** Speed & data limits: every download's together, Usenet's, and each network's. Nothing changes
 * until Save; Cancel (or Escape) leaves everything as it was. Resetting data usage and the news
 * server are the exceptions: each is saved once confirmed in its own dialog. */
export function LimitsDialog({
  showSchedule = false,
  open,
  onOpenChange,
  page,
  onPageChange
}: {
  showSchedule?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The network shown, by interface id; USENET_PAGE for Usenet, null for General. */
  page: string | null
  onPageChange: (page: string | null) => void
}): React.JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={onOpenChange}>
      <DialogContent
        ref={contentRef}
        initialFocus={
          showSchedule
            ? () => {
                contentRef.current
                  ?.querySelector<HTMLElement>('[aria-label="Download schedule"]')
                  ?.scrollIntoView({ block: 'start' })
                return (
                  contentRef.current?.querySelector<HTMLElement>(
                    '[aria-label="Enable download schedule"]'
                  ) ?? false
                )
              }
            : undefined
        }
        showCloseButton={false}
        className="flex h-[min(520px,calc(100%-2rem))] max-w-[680px] flex-col gap-0 p-0 sm:max-w-[680px]"
      >
        {/* Mounted only while open, so each opening starts a fresh draft. */}
        <LimitsEditor page={page} onPageChange={onPageChange} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function LimitsEditor({
  page,
  onPageChange,
  onClose
}: {
  page: string | null
  onPageChange: (page: string | null) => void
  onClose: () => void
}): React.JSX.Element {
  const formatSpeedLimit = useFormatSpeedLimit()
  const interfaces = useAppStore((store) => store.interfaces)
  const [draft, setDraft] = useState<Draft>(() => {
    const {
      speedLimit,
      slowMode,
      slowModeSpeed,
      downloadsAtOnce,
      networkPreferences,
      downloadSchedule,
      defaultDestinationDir,
      openAtLogin,
      startMinimized,
      language,
      downloadProxy
    } = useAppStore.getState()
    return {
      speedLimit,
      slowMode,
      slowModeSpeed,
      downloadsAtOnce,
      networkPreferences,
      downloadSchedule,
      defaultDestinationDir,
      openAtLogin,
      startMinimized,
      language,
      downloadProxy
    }
  })
  const [proxyForm, setProxyForm] = useState<ProxyDraft>(() => draftFromProxy(draft.downloadProxy))
  const editProxy = (patch: Partial<ProxyDraft>): void => {
    const next = { ...proxyForm, ...patch }
    setProxyForm(next)
    setDraft((previous) => ({ ...previous, downloadProxy: proxyFromDraft(next) }))
  }
  const change = (patch: Partial<Draft>): void =>
    setDraft((previous) => ({ ...previous, ...patch }))
  const changeNetwork = (id: string, patch: NetworkPreference): void =>
    setDraft((previous) => ({
      ...previous,
      networkPreferences: {
        ...previous.networkPreferences,
        [id]: { ...previous.networkPreferences[id], ...patch }
      }
    }))
  const [usenet, setUsenet] = useState<UsenetServer | null | undefined>(undefined)
  // The switch as drafted; the server's own until changed.
  const [usenetEnabled, setUsenetEnabled] = useState<boolean | undefined>(undefined)
  const shownUsenetEnabled = usenetEnabled ?? usenet?.enabled ?? true
  useEffect(() => {
    void window.plexo
      .usenetServer()
      .then(setUsenet)
      .catch(() => setUsenet(null))
  }, [])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const valid = draft.downloadSchedule === undefined || validSchedule(draft.downloadSchedule)
  // Save one patch so the schedule and limits take effect together. Failed saves keep the draft.
  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    const store = useAppStore.getState()
    const patch: AppSettings = {}
    let downloadProxyChanged = false
    if (draft.downloadProxy !== store.downloadProxy) {
      downloadProxyChanged = true
      patch.downloadProxy = draft.downloadProxy
    }
    if (draft.speedLimit !== store.speedLimit) patch.speedLimit = draft.speedLimit
    if (draft.slowMode !== store.slowMode) patch.slowMode = draft.slowMode
    if (draft.slowModeSpeed !== store.slowModeSpeed) patch.slowModeSpeed = draft.slowModeSpeed
    if (draft.downloadsAtOnce !== store.downloadsAtOnce)
      patch.downloadsAtOnce = draft.downloadsAtOnce
    if (draft.downloadSchedule !== store.downloadSchedule)
      patch.downloadSchedule = draft.downloadSchedule
    if (draft.defaultDestinationDir !== store.defaultDestinationDir) {
      patch.defaultDestinationDir = draft.defaultDestinationDir
      patch.destinationDir = draft.defaultDestinationDir ?? store.downloadsDir
    }
    if (draft.openAtLogin !== store.openAtLogin) patch.openAtLogin = draft.openAtLogin
    if (draft.startMinimized !== store.startMinimized) patch.startMinimized = draft.startMinimized
    if (draft.language !== store.language) patch.language = draft.language
    for (const [id, preference] of Object.entries(draft.networkPreferences)) {
      if (preference !== store.networkPreferences[id]) {
        patch.networkPreferences ??= { ...store.networkPreferences }
        patch.networkPreferences[id] = preference
      }
    }
    try {
      await window.plexo.updateSettings(patch)
      if (patch.language) await changeRendererLanguage(patch.language)
      useAppStore.setState({
        ...patch,
        ...(downloadProxyChanged && {
          downloadProxy: draft.downloadProxy
            ? withoutPassword(
                draft.downloadProxy,
                store.downloadProxy?.hasPassword === true &&
                  sameProxyEndpoint(store.downloadProxy, draft.downloadProxy)
              )
            : undefined
        })
      })
      // Last, as switching off stops running NZBs: not done when the rest failed to save.
      if (usenet && usenetEnabled !== undefined && usenetEnabled !== usenet.enabled) {
        // The server as it is, every field kept. No password given: the saved one stays.
        setUsenet(await window.plexo.saveUsenetServer({ ...usenet, enabled: usenetEnabled }))
      }
      onClose()
    } catch (cause) {
      setError(describeError(cause))
      setSaving(false)
    }
  }
  const { speedLimit, slowMode, networkPreferences: preferences } = draft
  const running = useAppStore(
    (store) =>
      Object.values(store.downloads).filter((download) => download.status === 'downloading').length
  )
  const networkVisual = useNetworkVisuals()
  const [usageRevision, setUsageRevision] = useState(0)
  const usage = useNetworkUsage(true, usageRevision)
  const shown = interfaces.find((iface) => iface.id === page)

  const navItem = (
    key: string | null,
    dot: string,
    name: string,
    detail: string[],
    warn = false
  ): React.JSX.Element => (
    <button
      key={key ?? 'general'}
      type="button"
      aria-current={page === key ? 'page' : undefined}
      onClick={() => onPageChange(key)}
      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-primary/10"
    >
      <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: dot }} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-[13.5px] font-medium">{name}</span>
        {/* A line per fact, each cut off rather than wrapped: the sidebar is narrow. */}
        {detail.map((line) => (
          <span
            key={line}
            className={`truncate font-mono text-[11px] ${warn ? 'text-[var(--color-danger)]' : 'text-muted-foreground'}`}
          >
            {line}
          </span>
        ))}
      </span>
    </button>
  )

  return (
    <>
      <div className="flex items-center border-b-[0.5px] border-border px-4 py-3">
        <DialogTitle className="text-[16px] font-semibold">Settings</DialogTitle>
      </div>
      <div className="flex min-h-0 flex-1">
        <nav className="flex w-[190px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r-[0.5px] border-border p-2">
          <div className={navLabelClass}>General</div>
          {navItem(null, 'var(--text-secondary)', 'All downloads', [
            slowMode
              ? 'Slow mode on'
              : speedLimit
                ? `Limit ${formatSpeedLimit(speedLimit)}`
                : 'No limit',
            ...(draft.downloadSchedule?.enabled
              ? [
                  `${scheduleTime(draft.downloadSchedule.startMinute)}–${scheduleTime(draft.downloadSchedule.endMinute)}`
                ]
              : [])
          ])}
          {navItem(PROXY_PAGE, 'var(--text-secondary)', 'Proxy', [
            draft.downloadProxy?.enabled && draft.downloadProxy.host
              ? `${draft.downloadProxy.type.toUpperCase()} ${draft.downloadProxy.host}:${draft.downloadProxy.port}`
              : 'Off'
          ])}
          {navItem(
            USENET_PAGE,
            'var(--text-secondary)',
            'Usenet',
            // Still loading: no line rather than a guess.
            usenet === undefined
              ? []
              : [usenet === null ? 'No server' : shownUsenetEnabled ? 'On' : 'Off']
          )}
          {navItem('privacy', 'var(--text-secondary)', 'Privacy', [])}
          {navItem('updates', 'var(--text-secondary)', 'Updates', [])}
          <div className={navLabelClass}>Networks</div>
          {interfaces.map((iface) => {
            const visual = networkVisual(iface.id, iface.kind, iface.displayName)
            const detail = describeLimits(
              preferences[iface.id],
              usage[iface.id] ?? 0,
              formatSpeedLimit
            )
            return navItem(
              iface.id,
              visual.solid,
              visual.name,
              detail,
              detail[0] === 'Data limit reached'
            )
          })}
        </nav>
        <fieldset disabled={saving} className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-3">
          {page === 'privacy' ? (
            <PrivacyPage />
          ) : page === 'updates' ? (
            <UpdatesPage />
          ) : page === USENET_PAGE ? (
            <UsenetPage
              server={usenet}
              enabled={shownUsenetEnabled}
              onEnabledChange={setUsenetEnabled}
              onServerSaved={setUsenet}
            />
          ) : page === PROXY_PAGE ? (
            <ProxyPage form={proxyForm} edit={editProxy} />
          ) : shown ? (
            <NetworkPage
              key={shown.id}
              id={shown.id}
              name={networkVisual(shown.id, shown.kind, shown.displayName).name}
              used={usage[shown.id] ?? 0}
              onUsageReset={() => setUsageRevision((value) => value + 1)}
              preference={preferences[shown.id]}
              change={(patch) => changeNetwork(shown.id, patch)}
            />
          ) : (
            <GeneralPage running={running} draft={draft} change={change} />
          )}
        </fieldset>
      </div>
      {(!valid || error) && (
        <div className="px-4 pb-2">
          <Alert variant="destructive">
            <AlertDescription>
              {error ?? 'Check schedule times, repeat days and end date.'}
            </AlertDescription>
          </Alert>
        </div>
      )}
      <div className="flex items-center justify-end gap-2 border-t-[0.5px] border-border px-4 py-2">
        <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
          Cancel
        </Button>
        <Button type="button" disabled={!valid || saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </>
  )
}
