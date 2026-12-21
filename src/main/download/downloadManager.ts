import { reportFailure } from '../reporting'
import { renameWithRetry, writeDurably } from '../jsonFile'
import { trashDownload } from './trashDownload'
import { describeError } from '../../shared/errors'
import { sanitizeProxyConfig } from '../../shared/proxy'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import type { BrowserWindow } from 'electron'
import { app, Notification, powerSaveBlocker, safeStorage, shell } from 'electron'
import { scheduleWindow } from '../../shared/downloadSchedule'
import { IpcChannels } from '../../shared/ipc-channels'
import { taskbarProgress, type TaskbarDownload } from '../../shared/taskbarProgress'
import {
  DOWNLOADS_AT_ONCE,
  SPEED_HISTORY_SECONDS,
  type AppSettings,
  type BrowserContext,
  type DownloadSchedule,
  type DownloadNetwork,
  type DownloadState,
  type DownloadStatus,
  type DownloadUnitState,
  type DownloadUpdate,
  type FinishedDownload,
  type HttpBlockState,
  type HttpDownloadNetwork,
  type HttpDownloadState,
  type NetworkInterfaceInfo,
  type NetworkPreferences,
  type NetworkStatus,
  type ProxyConfig,
  type HttpProbeResult,
  type NzbDownloadState,
  type NzbSegmentState,
  type StartDownloadRequest,
  type StartHttpDownloadRequest,
  type StartNzbDownloadRequest,
  type StartTelegramDownloadRequest,
  type StartTorrentDownloadRequest,
  type TelegramDownloadNetwork,
  type TelegramDownloadState,
  type TorrentDownloadNetwork,
  type TorrentDownloadState,
  type TorrentFileEntry,
  type TorrentInfo,
  type TorrentPieceState,
  type TorrentTrackersResult
} from '../../shared/types'
import { mergeTrackers, normalizeTrackerUrl } from '../../shared/torrentTrackers'
import { Limits } from '../network/limits'
import { tMain } from '../i18n'
import { loadSettings } from '../settings'
import type { TelegramServiceApi } from '../telegram/service'
import { addToHistory, findInHistory, removeFromHistory } from './history'
import { testKnobs } from '../testKnobs'
import { rewindBlocks } from './blockProgress'
import { DownloadFile } from './downloadFile'
import { compareSamples, HttpTransfer, pickedStreams, splittable } from './httpTransfer'
import { normalizeEtag } from './fileVersion'
import { ensureDirectory, pathExists, reserveDestinationPath } from './paths'
import { planBlocks, planDownload, planPieces } from './plan'
import {
  restoreBlocks,
  restorePieces,
  restoreSegments,
  saveBlocks,
  type SavedBlocks
} from './savedProgress'
import { chosenFiles, finishedFiles, wantedPieces } from './torrent/files'
import { probeUrl } from './probe'
import { browserContextFrom } from './browserContext'
import { describeTorrent, probedTorrentFile } from './torrent/metadata'
import { TorrentDestination } from './torrent/torrentDestination'
import { TorrentTransfer } from './torrent/torrentTransfer'
import { TelegramTransfer } from './telegramTransfer'
import { NzbDestination } from './nzb/nzbDestination'
import {
  parseNzb,
  planSegments,
  probedNzbFile,
  segmentArticles,
  type ParsedNzb
} from './nzb/nzbFile'
import { NzbTransfer } from './nzb/nzbTransfer'
import { formatGigabytes, postProcess, removeUnpacked } from './nzb/postProcess'
import { loadUsenetServer, USENET_OFF, usenetEnabled } from './nzb/usenetServer'
import {
  clearSpeeds,
  delay,
  Meters,
  recomputeAggregates,
  unwantedBytes,
  updateSpeeds,
  updateTimeLeft,
  type TransferHost,
  type HttpTransferTarget,
  type NzbTransferTarget,
  type TelegramTransferTarget,
  type TorrentTransferTarget
} from './transfer'
import type { NetworkMonitor } from '../network/interfaces'
import {
  compatibleInterfaces,
  NoCompatibleRouteError,
  resolveTargetWithin,
  targetHost,
  StreamConnection
} from '../network/routes'

interface RuntimeFields {
  publicationPath?: string
  publicationIdentity?: { dev: number; ino: number }
  checkpointFailed?: boolean
  missingRequiredProxy?: boolean
  proxyRequired?: boolean
  savedSealedProxy?: string
  runPromise?: Promise<void>
  cancelPromise?: Promise<void>
  scheduleStopping?: boolean
  publishing: boolean
  pushScheduled: boolean
  persistenceTimer?: NodeJS.Timeout
  /** A routine checkpoint waits its turn: it will save whatever has changed by then. */
  checkpointQueued?: boolean
  persistenceChain: Promise<void>
  removed: boolean
  /** Updates sent to the window so far (see DownloadUpdate). */
  sentUpdates: number
  /** Each block as the window was last sent it, by index — what tells a changed block apart. */
  sentUnits: (Pick<DownloadUnitState, 'status' | 'interfaceId' | 'bytesDownloaded'> & {
    provisionalBytes?: number
  })[]
  /** The network most recently switched off: what a resume switches back on if it finds none on.
   * Not persisted: after a restart, the first network present is used instead. */
  lastSwitchedOff?: string
  /** Paused by switching off its last network, rather than by Pause: switching one back on
   * resumes it. */
  pausedForNoNetwork?: boolean
  /** When the speeds last went into the history (see sampleSpeeds). */
  speedSampledAt: number
  /** The byte count, read once a second while downloading and carried over pauses: back to the
   * newest reading PEAK_SECONDS old (see samplePeak). */
  peakReadings: { time: number; bytes: number }[]
  /** Changes asked of a torrent's choice of files, counted: only the latest applies. */
  fileChoices: number
}

interface HttpDownloadRuntime extends RuntimeFields, HttpTransferTarget {
  kind: 'http'
  transfer: HttpTransfer
}

interface TorrentDownloadRuntime extends RuntimeFields, TorrentTransferTarget {
  kind: 'torrent'
  transfer: TorrentTransfer
}

interface TelegramDownloadRuntime extends RuntimeFields, TelegramTransferTarget {
  kind: 'telegram'
  transfer: TelegramTransfer
}

interface NzbDownloadRuntime extends RuntimeFields, NzbTransferTarget {
  kind: 'nzb'
  transfer: NzbTransfer
  /** While it repairs and unpacks: what stops the tool at work (see postProcess). */
  postProcessing?: AbortController
}

type DownloadRuntime =
  HttpDownloadRuntime | TorrentDownloadRuntime | TelegramDownloadRuntime | NzbDownloadRuntime

interface PersistedDownloadBase {
  savedAt: number
  partialPath: string
  publicationPath?: string
  publicationIdentity?: { dev: number; ino: number }
  requestPayload: StartDownloadRequest
  /** Kept apart from requestPayload, sealed (see sealBrowser). */
  browser?: string
  /** The request's own proxy, sealed the same way (see sealProxy). */
  sealedProxy?: string
  proxyRequired?: boolean
  customTrackers?: string[]
}

type PersistedState =
  | Omit<HttpDownloadState, 'blocks' | 'streams'>
  | Omit<TorrentDownloadState, 'pieces' | 'peers'>
  | Omit<TelegramDownloadState, 'blocks' | 'readers'>
  | Omit<NzbDownloadState, 'blocks' | 'streams'>

type PersistedDownload = PersistedDownloadBase & {
  version: 7
  state: PersistedState
  /** An NZB download's articles the server didn't have, by index (see NzbSegmentStatus). */
  missing?: number[]
} & SavedBlocks

/** Cookies are never written in the clear. Without a keychain (Linux falls back to a fixed key)
 * they aren't saved at all, and a download resumed after a restart goes without them. */
function sealBrowser(browser: BrowserContext): string | undefined {
  if (!safeStorage.isEncryptionAvailable()) return undefined
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
    return undefined
  }
  // The keychain can refuse; the download is still saved, it just won't keep the sign-in.
  try {
    return safeStorage.encryptString(JSON.stringify(browser)).toString('base64')
  } catch {
    return undefined
  }
}

function unsealBrowser(sealed: string): BrowserContext | undefined {
  try {
    return (
      browserContextFrom(JSON.parse(safeStorage.decryptString(Buffer.from(sealed, 'base64')))) ??
      undefined
    )
  } catch {
    return undefined
  }
}

function sealProxy(proxy: ProxyConfig): string | undefined {
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
      return undefined
    }
    return safeStorage.encryptString(JSON.stringify(proxy)).toString('base64')
  } catch {
    return undefined
  }
}

function unsealProxy(sealed: string): ProxyConfig | undefined {
  try {
    if (!safeStorage.isEncryptionAvailable()) return undefined
    return sanitizeProxyConfig(JSON.parse(safeStorage.decryptString(Buffer.from(sealed, 'base64'))))
  } catch {
    return undefined
  }
}

const MISSING_PROXY_ERROR =
  'This download’s proxy could not be restored. Unlock the system keychain and restart Plexo, or remove this download and start it again with its proxy.'

/** A finished download drops its cookies, and its own proxy with them: nothing will ask the
 * server for it again. */
function savedRequest(
  runtime: DownloadRuntime
): Pick<PersistedDownloadBase, 'requestPayload' | 'browser' | 'sealedProxy' | 'proxyRequired'> {
  const finished = runtime.state.status === 'completed'
  if (!finished && (runtime.kind === 'http' || runtime.kind === 'nzb')) {
    const proxy = runtime.requestPayload.proxy
    if (proxy) runtime.savedSealedProxy = sealProxy(proxy) ?? runtime.savedSealedProxy
  }
  if (runtime.kind === 'http' && (runtime.requestPayload.browser || runtime.requestPayload.proxy)) {
    const { browser, proxy, ...requestPayload } = runtime.requestPayload
    return {
      requestPayload,
      ...(browser && { browser: finished ? undefined : sealBrowser(browser) }),
      ...(!finished && {
        sealedProxy: runtime.savedSealedProxy,
        proxyRequired: proxy?.enabled || runtime.proxyRequired || undefined
      })
    }
  }
  if (runtime.kind === 'nzb' && runtime.requestPayload.proxy) {
    const { proxy, ...requestPayload } = runtime.requestPayload
    return {
      requestPayload,
      sealedProxy: finished ? undefined : runtime.savedSealedProxy,
      proxyRequired: !finished && proxy.enabled ? true : undefined
    }
  }
  return {
    requestPayload: runtime.requestPayload,
    sealedProxy: finished ? undefined : runtime.savedSealedProxy,
    proxyRequired: !finished && runtime.proxyRequired ? true : undefined
  }
}

// Bounds every case where a forced link replacement needs to overwrite the frontier against
// partial or boundary-corrupted data: 4 blocks (32 MiB on 8 MiB-block downloads) plus partial blocks.
const FORCE_RELINK_REWIND_BLOCKS = 4

const UI_UPDATE_MS = 200
/** How often a running download takes stock (see run). */
const TICK_MS = 500
// Syncing a growing file can briefly monopolize a slow destination drive. Keep recovery
// checkpoints independent of UI updates; pause and publication still force an immediate sync.
const CHECKPOINT_INTERVAL_MS = 15_000

// The peak is the best speed held this many seconds: longer than a start's burst (an ISP's burst
// allowance, every connection ramping up at once), which isn't the line's speed.
const PEAK_SECONDS = 5

/** Adds each network's speed to the download's history, and 0 for one no longer listed. A
 * network seen for the first time starts at 0 too, so every series is as long as the others and
 * lines up with them. */
function sampleSpeeds(state: DownloadState): void {
  const history = (state.speedHistory ??= {})
  const length = Object.values(history)[0]?.length ?? 0
  for (const network of state.networks) {
    history[network.id] ??= new Array<number>(length).fill(0)
  }
  for (const [id, series] of Object.entries(history)) {
    series.push(state.networks.find((network) => network.id === id)?.speedBytesPerSec ?? 0)
    if (series.length > SPEED_HISTORY_SECONDS) series.shift()
  }
}

/** Raises the peak to the last PEAK_SECONDS of downloading, read from the bytes themselves: what
 * AVG is made of, so the peak can't read below it (an average is never above its best stretch).
 * Read off the speed meters instead, it missed the opening burst AVG counts, and early on read
 * lower. The first stretch starts with the download, so a burst is in it, spread over the seconds,
 * not a speed. Readings run on across a pause (see run), so short runs between pauses count too. */
function samplePeak(runtime: DownloadRuntime, now: number): void {
  const { state } = runtime
  const readings = runtime.peakReadings
  readings.push({ time: now, bytes: state.bytesDownloaded })
  // Back to the newest reading at least PEAK_SECONDS old, by time rather than by count: a run that
  // stops between ticks adds a reading, and counted, a short stretch passed for a full one.
  while (readings.length > 1 && readings[1].time <= now - PEAK_SECONDS * 1000) readings.shift()
  const first = readings[0]
  if (now - first.time < PEAK_SECONDS * 1000) return
  const held = (state.bytesDownloaded - first.bytes) / ((now - first.time) / 1000)
  // Stretches are only read where a reading falls, so the download's first or last few seconds
  // can go unread as one — and when those were its fastest, every stretch read is slower than the
  // average. Its best 5 seconds can't be, though: past PEAK_SECONDS of downloading, the average
  // (as AVG works it out) is a floor the peak truly clears.
  const downloading = (now - state.startedAt - (state.totalPausedMs ?? 0)) / 1000
  const average = downloading >= PEAK_SECONDS ? state.bytesDownloaded / downloading : 0
  state.peakSpeedBytesPerSec = Math.max(state.peakSpeedBytesPerSec ?? 0, held, average)
}

function newHttpNetwork(iface: NetworkInterfaceInfo, enabled: boolean): HttpDownloadNetwork {
  return {
    transfer: 'http',
    id: iface.id,
    label: iface.displayName,
    kind: iface.kind,
    enabled,
    status: enabled ? 'on' : 'off',
    bytesDownloaded: 0,
    speedBytesPerSec: 0,
    retries: 0
  }
}

function newTorrentNetwork(iface: NetworkInterfaceInfo, enabled: boolean): TorrentDownloadNetwork {
  return {
    ...newHttpNetwork(iface, enabled),
    transfer: 'torrent',
    bytesUploaded: 0,
    uploadSpeedBytesPerSec: 0
  }
}

function newTelegramNetwork(
  iface: NetworkInterfaceInfo,
  enabled: boolean
): TelegramDownloadNetwork {
  return {
    ...newHttpNetwork(iface, enabled),
    transfer: 'telegram'
  }
}

/** A block that needs nothing more: in, skipped, or missing from the news server (see
 * TorrentPieceStatus, NzbSegmentStatus). */
const isDone = (unit: DownloadUnitState): boolean =>
  unit.status === 'completed' || unit.status === 'skipped' || unit.status === 'missing'

const unitsOf = (runtime: DownloadRuntime): DownloadUnitState[] =>
  runtime.kind === 'torrent' ? runtime.pieces : runtime.blocks

/** An NZB download's own files in its folder: its NZB's, and what unpacking added. */
function nzbOwnedFiles(state: Pick<NzbDownloadState, 'nzbFiles' | 'postProcess'>): string[] {
  return [...state.nzbFiles.map((file) => file.name), ...(state.postProcess?.unpackedFiles ?? [])]
}

/** An NZB download's missing articles, counted into its state: per file, and their bytes. */
function countMissing(state: NzbDownloadState, articles: { file: number }[]): void {
  state.missingBytes = 0
  for (const file of state.nzbFiles) file.missing = 0
  for (const block of state.blocks) {
    if (block.status !== 'missing') continue
    state.missingBytes += block.rangeEnd! - block.rangeStart + 1
    state.nzbFiles[articles[block.index].file].missing += 1
  }
}

/** A torrent download's files as its state shows them, given those `chosen` (null: every one). */
function choiceOf(chosen: Set<number> | null, total: number): TorrentDownloadState['files'] {
  const selected = chosen ? [...chosen].sort((a, b) => a - b) : undefined
  return { chosen: selected?.length ?? total, total, selected }
}

/** Sets each piece of `torrent` by whether a `chosen` file (null: every one) needs it: skipped
 * when none does, waiting again when one does. A piece that's in stays in, needed or not. The
 * skipped pieces' bytes, all together. As a download starts, comes back, or its choice changes. */
function choosePieces(
  pieces: TorrentPieceState[],
  torrent: TorrentInfo,
  chosen: Set<number> | null
): number {
  const wanted = chosen && wantedPieces(torrent.files, torrent.pieceLength, chosen)
  let skipped = 0
  for (const piece of pieces) {
    if (piece.status === 'completed' || piece.rangeEnd === null) continue
    if (!wanted || wanted[piece.index]) {
      if (piece.status === 'skipped') piece.status = 'pending'
      continue
    }
    piece.status = 'skipped'
    piece.provisionalBytes = 0
    skipped += piece.rangeEnd - piece.rangeStart + 1
  }
  return skipped
}

/** The files not `chosen`, as the torrent names them. */
function unchosenPaths(torrent: TorrentInfo, chosen: Set<number> | null): string[] {
  return chosen
    ? torrent.files.filter((_, index) => !chosen.has(index)).map((file) => file.path)
    : []
}

const isNotFound = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** A manifest this version writes, for the download in folder `id`. */
function isCurrentManifest(value: unknown, id: string): value is PersistedDownload {
  const manifest = value as Partial<PersistedDownload> | null
  return manifest?.version === 7 && manifest.state?.id === id
}

/** A manifest another version of Plexo wrote: whole, but not one this version reads. */
function isOtherVersion(value: unknown): boolean {
  const version = (value as { version?: unknown } | null)?.version
  return typeof version === 'number' && version !== 7
}

/**
 * Where a saved download that can't be restored kept its partial data beside its destination:
 * only what is unmistakably Plexo's, so that a damaged manifest can never point it at a real file.
 * - A `<name>.plexo` staging file, or a torrent's `<name>.plexo/` staging folder.
 * - rc.1–rc.9 (manifest version 2) claimed the final name itself as an empty file, until the
 *   download's parts were joined into it: taken while it is still empty and the download
 *   unfinished, never once it holds anything.
 */
async function partialLeftovers(persisted: unknown): Promise<string[]> {
  const manifest = persisted as {
    version?: unknown
    partialPath?: unknown
    state?: { status?: unknown; destinationPath?: unknown }
  } | null
  const leftovers: string[] = []
  const partial = manifest?.partialPath
  if (typeof partial === 'string' && isAbsolute(partial)) {
    if (partial.endsWith('.plexo')) leftovers.push(partial)
    else if (dirname(partial).endsWith('.plexo')) leftovers.push(dirname(partial))
  }
  const placeholder = manifest?.state?.destinationPath
  if (
    manifest?.version === 2 &&
    manifest.state?.status !== 'completed' &&
    typeof placeholder === 'string' &&
    isAbsolute(placeholder)
  ) {
    const found = await lstat(placeholder).catch(() => null)
    if (found?.isFile() && found.size === 0) leftovers.push(placeholder)
  }
  return leftovers
}

/** `value` when it's a web link, the only kind a download's link is refreshed from. */
function webLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return /^https?:$/.test(new URL(value).protocol) ? value : undefined
  } catch {
    return undefined
  }
}

/** The staging file is on the destination volume and becomes the final file by rename. */
async function ensureDiskSpace(destinationDir: string, requiredBytes: number): Promise<void> {
  if (requiredBytes <= 0) return // unknown size — nothing to check against
  const stats = await statfs(destinationDir)
  const availableBytes = stats.bavail * stats.bsize
  if (availableBytes < requiredBytes) {
    throw new Error(
      `Not enough disk space: this download needs ${formatGigabytes(requiredBytes)} but only ${formatGigabytes(availableBytes)} is free`
    )
  }
}

export class DownloadManager {
  private runtimes = new Map<string, DownloadRuntime>()
  /** Downloads whose new link is being checked: two at once could both pass and both resume. */
  private relinking = new Set<string>()
  /** Downloads that were paused during this session (not restored as paused on startup). */
  private pausedInSession = new Set<string>()
  private readonly initialization: Promise<void>
  private suspending = false
  private scheduleLoaded = false
  private downloadSchedule?: DownloadSchedule
  private scheduleTimer?: NodeJS.Timeout
  /** Each network's addresses as last seen, by id: what tells a network that has changed. */
  private seenAddresses = new Map<string, string[]>()
  private networkPreferences: NetworkPreferences = {}
  /** The download proxy (Settings): every HTTP and Usenet download goes through it while it's
   * on, in place of the networks' own (see activeProxy). */
  private downloadProxy?: ProxyConfig
  /** The powerSaveBlocker keeping the computer awake while a download runs (see keepAwake). */
  private awakeBlocker: number | null = null
  /** How many downloads may run at once; the rest wait, queued (see pump). */
  private downloadsAtOnce = DOWNLOADS_AT_ONCE.default
  /** The Usenet switch, as last saved: while it's off, queued NZBs wait rather than start. */
  private usenetOn = true
  /** Speed and data limits, for every download together. */
  readonly limits = new Limits(() => this.limitsChanged())

  constructor(
    private getWindow: () => BrowserWindow | null,
    private networks: NetworkMonitor,
    private readonly telegram: TelegramServiceApi
  ) {
    this.initialization = Promise.all([
      this.restorePersistedDownloads(),
      this.limits.loaded,
      usenetEnabled().then((on) => (this.usenetOn = on))
    ]).then(async () => {
      // Read after recovery, including any settings saved while the manifests were loading.
      await this.configureSettings(await loadSettings())
    })
  }

  /** Takes up what the user set: how many run at once, and the limits. One running past a
   * lowered count is left to finish; a raised one starts the next ones in the queue. */
  async applySettings(settings: AppSettings): Promise<void> {
    await this.initialization
    await this.configureSettings(settings)
  }

  /** How many downloads are currently downloading or queued. */
  activeDownloadCount(): number {
    let count = 0
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status === 'downloading' || runtime.state.status === 'queued') {
        count++
      }
    }
    return count
  }

  private async configureSettings(settings: AppSettings): Promise<void> {
    const previousPreferences = this.networkPreferences
    const previousDownloadProxy = this.downloadProxy
    this.networkPreferences = settings.networkPreferences ?? {}
    this.downloadProxy = settings.downloadProxy
    this.downloadSchedule = settings.downloadSchedule
    this.scheduleLoaded = true
    const enrollmentChanged: DownloadRuntime[] = []
    const scheduled = this.downloadSchedule?.enabled || undefined
    for (const runtime of this.runtimes.values()) {
      if (
        (runtime.state.status === 'queued' || runtime.state.status === 'downloading') &&
        runtime.state.scheduled !== scheduled
      ) {
        runtime.state.scheduled = scheduled
        enrollmentChanged.push(runtime)
        this.pushUpdate(runtime)
      }
    }
    this.downloadsAtOnce = settings.downloadsAtOnce ?? DOWNLOADS_AT_ONCE.default
    this.limits.configure(settings)
    await this.refreshSchedule()
    this.limitsChanged()
    await Promise.all(enrollmentChanged.map((runtime) => this.persistNow(runtime)))
    this.armScheduleTimer()

    // If proxy settings changed, wake and reconnect the affected streams. The download proxy
    // (Settings) stands in for every network's while it's on, so a change to it wakes them all —
    // except downloads that carry their own proxy, which never change with the settings.
    const changedProxies = new Set<string>()
    for (const [id, pref] of Object.entries(this.networkPreferences)) {
      const prev = previousPreferences[id]?.proxy
      const curr = pref.proxy
      if (JSON.stringify(prev) !== JSON.stringify(curr)) {
        changedProxies.add(id)
      }
    }
    for (const [id, pref] of Object.entries(previousPreferences)) {
      if (!this.networkPreferences[id] && pref.proxy) {
        changedProxies.add(id)
      }
    }
    const downloadProxyChanged =
      JSON.stringify(previousDownloadProxy) !== JSON.stringify(this.downloadProxy)
    if (changedProxies.size > 0 || downloadProxyChanged) {
      for (const runtime of this.runtimes.values()) {
        if (runtime.state.status !== 'downloading') continue
        // A network's own proxy is stood in for while the download's own or the download proxy
        // is on, so its change only matters to a download that uses it.
        const withoutOwn = this.ownProxy(runtime)?.enabled !== true
        const globalChangedForIt = downloadProxyChanged && withoutOwn
        const networkChangedForIt = withoutOwn && !this.downloadProxy?.enabled
        runtime.transfer.wake(
          (id) => globalChangedForIt || (networkChangedForIt && changedProxies.has(id)),
          (id) => globalChangedForIt || (networkChangedForIt && changedProxies.has(id))
        )
      }
    }
  }

  /** The proxy a download uses on a network: its own when it was given one (New download), the
   * download proxy (Settings) while that's on, the network's own otherwise. */
  private activeProxy(own: ProxyConfig | undefined, networkId: string): ProxyConfig | undefined {
    if (own?.enabled) return own
    if (this.downloadProxy?.enabled) return this.downloadProxy
    return this.networkPreferences[networkId]?.proxy
  }

  /** The proxy a runtime's request carries, or nothing: torrent and telegram requests don't
   * take one. */
  private ownProxy(runtime: DownloadRuntime): ProxyConfig | undefined {
    return runtime.kind === 'http' || runtime.kind === 'nzb'
      ? runtime.requestPayload.proxy
      : undefined
  }

  /** A network ran out of data, or a limit changed: each download's networks are looked at
   * again, so one at its limit stops being used, and one no longer at it is used again. */
  async resetNetworkUsage(id: string): Promise<void> {
    await this.limits.resetUsage(id)
    this.limitsChanged()
  }

  private limitsChanged(): void {
    for (const runtime of this.runtimes.values()) {
      const { status } = runtime.state
      if (status !== 'downloading' && status !== 'paused' && status !== 'queued') continue
      this.reconcile(runtime)
      this.scheduleUpdate(runtime)
    }
  }

  private armScheduleTimer(): void {
    clearTimeout(this.scheduleTimer)
    if (this.suspending || !this.downloadSchedule?.enabled) return
    // Check the clock as well as exact boundaries, including timezone changes while running.
    const now = Date.now()
    const window = scheduleWindow(this.downloadSchedule, now)
    const boundary = window.allowed ? window.endsAt : window.nextStart
    this.scheduleTimer = setTimeout(
      () => {
        void this.refreshSchedule()
          .catch((error) => console.error('[plexo] schedule', error))
          .finally(() => this.armScheduleTimer())
      },
      boundary ? Math.max(1, Math.min(1000, boundary - now)) : 1000
    )
    this.scheduleTimer.unref()
  }

  private scheduleAllowsDownloads(): boolean {
    return this.scheduleLoaded && scheduleWindow(this.downloadSchedule).allowed
  }

  /** Close transfers before the queue can start anything else. The queued intent is persisted,
   * so a scheduled download can continue next night after a relaunch. */
  private async refreshSchedule(): Promise<void> {
    if (this.suspending) return
    if (!this.scheduleAllowsDownloads()) {
      await Promise.all(
        [...this.runtimes.values()].map((runtime) =>
          runtime.state.status === 'downloading' || runtime.scheduleStopping
            ? this.pause(runtime.state.id, true)
            : undefined
        )
      )
    } else {
      this.pump()
    }
  }

  /** Running downloads on Auto with `networkId` on: how many share its streams (see
   * concurrency.ts). One that can't split runs a single stream, and a picked count is kept, so
   * neither takes a share. */
  private httpDownloadsOn(networkId: string): number {
    let count = 0
    for (const runtime of this.runtimes.values()) {
      if (
        runtime.kind === 'http' &&
        runtime.state.status === 'downloading' &&
        splittable(runtime.requestPayload) &&
        pickedStreams(runtime.requestPayload) === undefined &&
        runtime.state.networks.some(
          (network) => network.id === networkId && network.status === 'on'
        )
      )
        count++
    }
    return count
  }

  private runningCount(): number {
    let running = 0
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status === 'downloading') running++
    }
    return running
  }

  /** Starts queued downloads, first queued first, while fewer than downloadsAtOnce run. Called
   * whenever one might have room: a run ended, a queued one went, the count went up. */
  private pump(): void {
    if (this.suspending || !this.scheduleAllowsDownloads()) return
    const queued = this.queuedInOrder().filter((runtime) => !runtime.scheduleStopping)
    for (const runtime of queued) {
      if (this.runningCount() >= this.downloadsAtOnce) return
      // Each would only fail on the switch, making room for the next to fail too.
      if (runtime.kind === 'nzb' && !this.usenetOn) continue
      this.begin(runtime)
    }
  }

  /** The queued downloads, in the order they'll start. */
  private queuedInOrder(): DownloadRuntime[] {
    return [...this.runtimes.values()]
      .filter((runtime) => runtime.state.status === 'queued')
      .sort((a, b) => (a.state.queuedAt ?? 0) - (b.state.queuedAt ?? 0))
  }

  /** Puts a download in the queue: at its end, or at its front when the user asked for it. */
  private enqueue(runtime: DownloadRuntime, front: boolean): void {
    const places = [...this.runtimes.values()]
      .filter((other) => other !== runtime && other.state.status === 'queued')
      .map((other) => other.state.queuedAt ?? 0)
    runtime.state.status = 'queued'
    runtime.state.scheduled = this.downloadSchedule?.enabled || undefined
    // Time spent waiting isn't time spent downloading (begin adds it to totalPausedMs).
    runtime.state.pausedAt ??= Date.now()
    runtime.state.queuedAt = front
      ? Math.min(Date.now(), ...places) - 1
      : Math.max(Date.now(), ...places.map((place) => place + 1))
  }

  private downloadsRoot(): string {
    return join(app.getPath('userData'), 'downloads')
  }

  private downloadDir(id: string): string {
    return join(this.downloadsRoot(), id)
  }

  private manifestPath(id: string): string {
    return join(this.downloadDir(id), 'manifest.json')
  }

  /** Where a torrent download keeps its .torrent, beside its manifest. */
  private torrentFilePath(id: string): string {
    return join(this.downloadDir(id), 'metadata.torrent')
  }

  /** Where an NZB download keeps its NZB, beside its manifest. */
  private nzbFilePath(id: string): string {
    return join(this.downloadDir(id), 'metadata.nzb')
  }

  private runtimeFields(): RuntimeFields {
    return {
      publishing: false,
      pushScheduled: false,
      persistenceChain: Promise.resolve(),
      removed: false,
      sentUpdates: 0,
      sentUnits: [],
      speedSampledAt: 0,
      peakReadings: [],
      fileChoices: 0
    }
  }

  private newHttpRuntime(
    state: HttpDownloadState,
    requestPayload: StartHttpDownloadRequest,
    file: DownloadFile,
    blocks: HttpBlockState[]
  ): HttpDownloadRuntime {
    const target: HttpTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      blocks,
      meters: new Meters()
    }
    const host: TransferHost = {
      networks: this.networks,
      limits: this.limits,
      downloadsOn: (networkId) => this.httpDownloadsOn(networkId),
      reconcile: () => this.reconcile(runtime),
      failDownload: (message, discard, cause) =>
        this.failDownload(runtime, message, discard, cause),
      failNetwork: (network, cause) => this.failNetwork(runtime, network, cause),
      scheduleUpdate: () => this.scheduleUpdate(runtime),
      getProxyForInterface: (networkId) =>
        this.activeProxy(runtime.requestPayload.proxy, networkId),
      refreshLink: () => this.refreshLink(runtime)
    }
    const runtime: HttpDownloadRuntime = Object.assign(target, this.runtimeFields(), {
      kind: 'http' as const,
      transfer: new HttpTransfer(target, host)
    })
    return runtime
  }

  private newTorrentRuntime(
    state: TorrentDownloadState,
    requestPayload: StartTorrentDownloadRequest,
    file: TorrentDestination,
    pieces: TorrentDownloadState['pieces'],
    torrentFile: Uint8Array,
    paths: readonly string[],
    customTrackers: string[] = []
  ): TorrentDownloadRuntime {
    const target: TorrentTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      pieces,
      meters: new Meters(),
      uploadMeters: new Meters(),
      customTrackers
    }
    const host: TransferHost = {
      networks: this.networks,
      limits: this.limits,
      downloadsOn: (networkId) => this.httpDownloadsOn(networkId),
      reconcile: () => this.reconcile(runtime),
      failDownload: (message, discard, cause) =>
        this.failDownload(runtime, message, discard, cause),
      failNetwork: (network, cause) => this.failNetwork(runtime, network, cause),
      scheduleUpdate: () => this.scheduleUpdate(runtime)
    }
    const runtime: TorrentDownloadRuntime = Object.assign(target, this.runtimeFields(), {
      kind: 'torrent' as const,
      transfer: new TorrentTransfer(target, host, torrentFile, file.path, paths)
    })
    return runtime
  }

  private newTelegramRuntime(
    state: TelegramDownloadState,
    requestPayload: StartTelegramDownloadRequest,
    file: DownloadFile,
    blocks: HttpBlockState[]
  ): TelegramDownloadRuntime {
    const target: TelegramTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      blocks,
      meters: new Meters()
    }
    const host: TransferHost = {
      networks: this.networks,
      limits: this.limits,
      downloadsOn: (networkId) => this.httpDownloadsOn(networkId),
      reconcile: () => this.reconcile(runtime),
      failDownload: (message, discard, cause) =>
        this.failDownload(runtime, message, discard, cause),
      failNetwork: (network, cause) => this.failNetwork(runtime, network, cause),
      scheduleUpdate: () => this.scheduleUpdate(runtime),
      getProxyForInterface: (networkId) => this.activeProxy(undefined, networkId)
    }
    const runtime: TelegramDownloadRuntime = Object.assign(target, this.runtimeFields(), {
      kind: 'telegram' as const,
      transfer: new TelegramTransfer(target, host, () =>
        this.telegram.fileSource(requestPayload.messageId)
      )
    })
    return runtime
  }

  private newNzbRuntime(
    state: NzbDownloadState,
    requestPayload: StartNzbDownloadRequest,
    file: NzbDestination,
    blocks: NzbSegmentState[],
    nzb: ParsedNzb
  ): NzbDownloadRuntime {
    const target: NzbTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      blocks,
      meters: new Meters()
    }
    file.fileSizes = () => state.nzbFiles.map((entry) => entry.size)
    const host: TransferHost = {
      networks: this.networks,
      limits: this.limits,
      downloadsOn: (networkId) => this.httpDownloadsOn(networkId),
      reconcile: () => this.reconcile(runtime),
      failDownload: (message, discard, cause) =>
        this.failDownload(runtime, message, discard, cause),
      failNetwork: (network, cause) => this.failNetwork(runtime, network, cause),
      scheduleUpdate: () => this.scheduleUpdate(runtime),
      getProxyForInterface: (networkId) => this.activeProxy(runtime.requestPayload.proxy, networkId)
    }
    const runtime: NzbDownloadRuntime = Object.assign(target, this.runtimeFields(), {
      kind: 'nzb' as const,
      transfer: new NzbTransfer(target, host, segmentArticles(nzb), loadUsenetServer)
    })
    return runtime
  }

  private async restorePersistedDownloads(): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(this.downloadsRoot())
    } catch {
      return
    }

    const restored: DownloadRuntime[] = []
    await Promise.all(
      entries.map(async (id) => {
        const temporaryPath = `${this.manifestPath(id)}.tmp`
        let persisted: unknown
        try {
          let unreadable: unknown = null
          try {
            persisted = JSON.parse(await readFile(this.manifestPath(id), 'utf-8'))
          } catch (error) {
            if (!(error instanceof SyntaxError || isNotFound(error))) throw error
            unreadable = error
          }
          // A crash can leave the manifest missing, garbled or damaged into something that still
          // parses (`{}`) while the checkpoint that was about to replace it is whole: a flushed
          // one is as good as the manifest itself. Another version's manifest is not damage, and
          // is cleared below as it always was, checkpoint or not.
          if (
            unreadable !== null ||
            !(isCurrentManifest(persisted, id) || isOtherVersion(persisted))
          ) {
            const checkpoint: unknown = await readFile(temporaryPath, 'utf-8')
              .then((text) => JSON.parse(text))
              .catch((unread: unknown) => {
                // None left, which is the usual case, or one cut short: no checkpoint either way,
                // and the manifest is judged as it is.
                if (isNotFound(unread) || unread instanceof SyntaxError) return undefined
                throw unread
              })
            if (isCurrentManifest(checkpoint, id)) {
              await renameWithRetry(temporaryPath, this.manifestPath(id))
              persisted = checkpoint
            } else if (unreadable !== null) throw unreadable
          }
          await rm(temporaryPath, { force: true }).catch(() => {})
        } catch (error) {
          if (!isNotFound(error)) reportFailure('restore', error)
          // No manifest, or a garbled one: nothing can bring it back. Any other read error (a
          // drive not mounted, a permission) may pass, and is left for the next launch.
          if (error instanceof SyntaxError || isNotFound(error)) {
            await this.discardUnrestorable(id, undefined)
          }
          return
        }
        // Another version's, which this one doesn't read: rc.1–rc.9 kept parts in a folder of
        // their own (manifest version 2), later ones a different layout. Cleared, not kept forever.
        if (!isCurrentManifest(persisted, id)) return this.discardUnrestorable(id, persisted)
        try {
          const runtime = await this.restoreOne(id, persisted)
          if (runtime) restored.push(runtime)
          else await this.discardUnrestorable(id, persisted)
        } catch (error) {
          reportFailure('restore', error)
          // As above: left for a launch where it can be read.
        }
      })
    )

    // Two writing one partial file would scramble it: of any that share one, the newest is kept
    // and the others go, the file left to it.
    restored.sort((a, b) => b.state.startedAt - a.state.startedAt)
    const claimed = new Set<string>()
    const kept = restored.filter((runtime) => {
      if (claimed.has(runtime.file.path)) return false
      claimed.add(runtime.file.path)
      return true
    })
    await Promise.all(
      restored
        .filter((runtime) => !kept.includes(runtime))
        .map((runtime) => this.removePersistedDownload(runtime, false))
    )

    await Promise.all(
      kept.map(async (runtime) => {
        if (runtime.state.status === 'completed' && runtime.publicationIdentity) {
          const published = await stat(runtime.state.destinationPath).catch(() => null)
          if (
            published?.dev === runtime.publicationIdentity.dev &&
            published.ino === runtime.publicationIdentity.ino
          ) {
            await runtime.file.discardLeftover().catch(() => {})
          }
        }
        this.runtimes.set(runtime.state.id, runtime)
        // Finished before the relaunch (or found to be): history keeps it from here.
        if (runtime.state.status === 'completed') await this.moveToHistory(runtime)
        else await this.persistNow(runtime)
      })
    )
  }

  /** A finished download leaves the list of running ones for history, with its work units: a
   * download that is done needs none of them. Its saved state goes only once history has it. */
  private async moveToHistory(runtime: DownloadRuntime): Promise<void> {
    let entry: FinishedDownload
    if (runtime.kind === 'http') {
      const { blocks: omittedBlocks, streams: omittedStreams, ...state } = runtime.state
      void omittedBlocks
      void omittedStreams
      entry = { ...state, unitsWritten: state.totalBlocks }
    } else if (runtime.kind === 'telegram') {
      const { blocks: omittedBlocks, readers: omittedReaders, ...state } = runtime.state
      void omittedBlocks
      void omittedReaders
      entry = { ...state, unitsWritten: state.totalBlocks }
    } else if (runtime.kind === 'nzb') {
      const { blocks, streams: omittedStreams, ...state } = runtime.state
      void omittedStreams
      entry = {
        ...state,
        unitsWritten: blocks.filter((block) => block.status === 'completed').length,
        downloadedFiles: nzbOwnedFiles(state)
      }
    } else {
      const { pieces, peers: omittedPeers, ...state } = runtime.state
      void omittedPeers
      const written = pieces.filter((piece) => piece.status !== 'skipped').length
      const files = await this.torrentFiles(state.id)
      entry = {
        ...state,
        unitsWritten: written,
        downloadedFiles: files
          .filter((file) => file.chosen)
          .map((file) =>
            state.folder ? file.path.split(/[\\/]/).slice(1).join(sep) : basename(file.path)
          )
      }
    }
    try {
      await addToHistory(structuredClone(entry))
    } catch (error) {
      reportFailure('publish', error)
      // Kept as it is, to be moved on the next launch.
      return
    }
    this.runtimes.delete(runtime.state.id)
    this.pausedInSession.delete(runtime.state.id)
    await this.removePersistedDownload(runtime, false)
    this.updateTaskbarProgress()
    this.historyChanged()
  }

  private historyChanged(): void {
    const window = this.getWindow()
    if (window && !window.isDestroyed()) window.webContents.send(IpcChannels.historyChanged)
  }

  /** Forgets every finished download. Their files are the user's: they stay. */
  async clearHistory(): Promise<void> {
    await this.initialization
    await Promise.allSettled(
      [...this.runtimes.values()]
        .filter((runtime) => runtime.state.status === 'completed')
        .map((runtime) => runtime.runPromise)
    )
    await removeFromHistory()
    this.historyChanged()
  }

  /** A saved download as this version writes it, restored paused — or null when it never can
   * be: its progress doesn't fit its plan, or a torrent's .torrent is gone. */
  private async restoreOne(
    id: string,
    persisted: PersistedDownload
  ): Promise<DownloadRuntime | null> {
    let requestPayload: StartDownloadRequest = persisted.requestPayload
    if (requestPayload.kind === 'http' && typeof persisted.browser === 'string') {
      requestPayload = { ...requestPayload, browser: unsealBrowser(persisted.browser) }
    }
    if (requestPayload.kind === 'http' || requestPayload.kind === 'nzb') {
      // Sealed in its own field, never in the clear in the request; one found there anyway (a
      // manifest written by hand) is taken sanitized, as a start request from the window is.
      requestPayload = {
        ...requestPayload,
        proxy:
          typeof persisted.sealedProxy === 'string'
            ? unsealProxy(persisted.sealedProxy)
            : sanitizeProxyConfig(requestPayload.proxy)
      }
    }
    const supportsProxy = requestPayload.kind === 'http' || requestPayload.kind === 'nzb'
    const restoredProxy =
      requestPayload.kind === 'http' || requestPayload.kind === 'nzb'
        ? requestPayload.proxy
        : undefined
    const missingRequiredProxy =
      supportsProxy &&
      persisted.state.status !== 'completed' &&
      (persisted.proxyRequired === true ||
        (typeof persisted.sealedProxy === 'string' && !restoredProxy)) &&
      restoredProxy?.enabled !== true
    const saved: SavedBlocks = { progress: persisted.progress, complete: persisted.complete }
    let state: DownloadState
    let runtime: DownloadRuntime
    if (persisted.state.kind === 'torrent' && requestPayload.kind === 'torrent') {
      const torrentFile = await readFile(this.torrentFilePath(id)).catch((error: unknown) => {
        if (isNotFound(error)) return null
        throw error
      })
      if (!torrentFile) return null
      const probe = await describeTorrent(torrentFile, requestPayload.url)
      if (probe.kind !== 'torrent') return null
      const { torrent } = probe
      const old = persisted.state
      const pieces = restorePieces(old, saved)
      if (!pieces) return null
      const chosen = chosenFiles(requestPayload.selectedFiles, torrent.files.length)
      state = {
        ...old,
        networks: old.networks.map((network) => ({ ...network, uploadSpeedBytesPerSec: 0 })),
        peers: [],
        pieces,
        totalPieces: pieces.length,
        pieceLength: torrent.pieceLength,
        files: choiceOf(chosen, torrent.files.length),
        // Its pieces no chosen file needs are skipped again.
        skippedBytes: choosePieces(pieces, torrent, chosen),
        uploadSpeedBytesPerSec: 0
      }
      runtime = this.newTorrentRuntime(
        state,
        requestPayload,
        new TorrentDestination(
          persisted.partialPath,
          state.totalBytes,
          unchosenPaths(torrent, chosen),
          torrent.files.map((file) => file.path)
        ),
        pieces,
        torrentFile,
        torrent.files.map((file) => file.path),
        persisted.customTrackers
      )
    } else if (persisted.state.kind === 'nzb' && requestPayload.kind === 'nzb') {
      const nzbFile = await readFile(this.nzbFilePath(id)).catch((error: unknown) => {
        if (isNotFound(error)) return null
        throw error
      })
      if (!nzbFile) return null
      let nzb: ParsedNzb
      try {
        nzb = parseNzb(nzbFile)
      } catch {
        return null
      }
      const old = persisted.state
      const blocks = restoreSegments(planSegments(nzb), old, saved, persisted.missing)
      if (!blocks) return null
      state = { ...old, streams: [], blocks, totalBlocks: blocks.length }
      countMissing(state, segmentArticles(nzb))
      runtime = this.newNzbRuntime(
        state,
        requestPayload,
        new NzbDestination(
          persisted.partialPath,
          nzb.files.map((file) => file.name),
          state.totalBytes
        ),
        blocks,
        nzb
      )
    } else if (persisted.state.kind === 'http' && requestPayload.kind === 'http') {
      const old = persisted.state
      const blocks = restoreBlocks(old, saved)
      if (!blocks) return null
      state = { ...old, streams: [], blocks, totalBlocks: blocks.length }
      runtime = this.newHttpRuntime(
        state,
        requestPayload,
        new DownloadFile(persisted.partialPath),
        blocks
      )
    } else if (persisted.state.kind === 'telegram' && requestPayload.kind === 'telegram') {
      const old = persisted.state
      const blocks = restoreBlocks(old, saved)
      if (!blocks) return null
      state = { ...old, readers: [], blocks, totalBlocks: blocks.length }
      runtime = this.newTelegramRuntime(
        state,
        requestPayload,
        new DownloadFile(persisted.partialPath),
        blocks
      )
    } else {
      return null
    }
    runtime.missingRequiredProxy = missingRequiredProxy
    runtime.proxyRequired = persisted.proxyRequired === true
    runtime.savedSealedProxy = persisted.sealedProxy
    if (!missingRequiredProxy && state.error === MISSING_PROXY_ERROR) {
      state.status = 'paused'
      state.error = undefined
      state.resumable = undefined
    }
    const units = unitsOf(runtime)
    // Restore paused first so the partial file can be checked before scheduled work is queued.
    if (state.status === 'downloading' || state.status === 'queued') {
      state.status = 'paused'
      state.pausedAt = persisted.savedAt || Date.now()
      state.queuedAt = undefined
    }
    clearSpeeds(state)
    for (const unit of units) {
      if (unit.status === 'downloading') unit.status = 'pending'
      if (unit.kind === 'torrent') unit.provisionalBytes = 0
    }

    const file = runtime.file
    if (state.status === 'paused') {
      let sizeError: unknown
      const size = await file.size().catch((error) => {
        sizeError = error
        return -1
      })
      const publishedPath = persisted.publicationPath ?? state.destinationPath
      const published = await stat(publishedPath).catch(() => null)
      // A torrent's folder of files: its identity below is what tells it's this download's.
      const publishedSize = published?.isDirectory() ? state.totalBytes : (published?.size ?? -1)
      const expected = state.totalBytes || state.bytesDownloaded
      const sameFile =
        !!published &&
        (size >= 0
          ? await stat(file.path)
              .then((partial) => partial.dev === published.dev && partial.ino === published.ino)
              .catch(() => false)
          : persisted.publicationIdentity?.dev === published.dev &&
            persisted.publicationIdentity?.ino === published.ino)
      // Unless it was still repairing or unpacking: that runs again on Resume.
      const postProcessing = state.kind === 'nzb' && state.postProcess?.stage !== undefined
      if (units.every(isDone) && publishedSize === expected && sameFile && !postProcessing) {
        state.status = 'completed'
        state.destinationPath = publishedPath
        state.fileName = basename(publishedPath)
        state.error = undefined
        state.completedAt ??= persisted.savedAt
        if (size >= 0) await file.discardLeftover()
      } else if (size < 0) {
        state.status = 'error'
        state.error = 'The partial download file is missing. Remove this download and start again.'
        state.resumable = false
        reportFailure('restore', sizeError ?? state.error)
      } else {
        for (const unit of units) {
          const length = unit.rangeEnd === null ? 0 : unit.rangeEnd - unit.rangeStart + 1
          if (
            unit.rangeStart + unit.bytesDownloaded > size ||
            (unit.status === 'completed' && unit.bytesDownloaded !== length)
          ) {
            unit.status = 'pending'
            unit.bytesDownloaded = 0
            unit.bytesByInterface = {}
          }
        }
        state.bytesDownloaded = units.reduce((sum, unit) => sum + unit.bytesDownloaded, 0)
      }
    }

    if (missingRequiredProxy && state.status !== 'completed') {
      if (state.status !== 'error' || state.resumable !== false) {
        state.status = 'error'
        state.error = MISSING_PROXY_ERROR
        state.resumable = false
        state.queuedAt = undefined
      }
    }

    if (state.status === 'paused' && state.scheduled === true) {
      state.status = 'queued'
      state.queuedAt = persisted.state.queuedAt ?? state.startedAt
    }

    runtime.publicationPath = persisted.publicationPath
    runtime.publicationIdentity = persisted.publicationIdentity
    // A resumed download's last minute starts when it does, not where it stopped before the
    // relaunch; a finished one keeps its chart.
    if (state.status !== 'completed') state.speedHistory = undefined
    recomputeAggregates(state, units)
    return runtime
  }

  /**
   * Clears a saved download that can't be restored, rather than keep it forever: its folder here
   * (manifest, a saved .torrent, an old version's parts/ folder), and its partial data beside the
   * destination when that is unmistakably Plexo's (see partialLeftovers).
   */
  private async discardUnrestorable(id: string, persisted: unknown): Promise<void> {
    for (const path of await partialLeftovers(persisted)) {
      await rm(path, { recursive: true, force: true }).catch(() => {})
    }
    await rm(this.downloadDir(id), { recursive: true, force: true }).catch(() => {})
  }

  /** A snapshot of every download: updates with every work unit in them, oldest first. */
  async listDownloads(): Promise<DownloadUpdate[]> {
    await this.initialization
    return [...this.runtimes.values()]
      .sort((a, b) => a.state.startedAt - b.state.startedAt)
      .map((runtime): DownloadUpdate => {
        if (runtime.kind === 'http') {
          const { blocks, ...state } = runtime.state
          return structuredClone({ seq: runtime.sentUpdates, state, blocks })
        }
        if (runtime.kind === 'telegram') {
          const { blocks, ...state } = runtime.state
          return structuredClone({ seq: runtime.sentUpdates, state, blocks })
        }
        if (runtime.kind === 'nzb') {
          const { blocks, ...state } = runtime.state
          return structuredClone({ seq: runtime.sentUpdates, state, blocks })
        }
        const { pieces, ...state } = runtime.state
        return structuredClone({ seq: runtime.sentUpdates, state, pieces })
      })
  }

  async start(requestPayload: StartDownloadRequest): Promise<string> {
    await this.initialization
    if (requestPayload.kind === 'http' && requestPayload.requestedUrl !== undefined) {
      requestPayload = { ...requestPayload, requestedUrl: webLink(requestPayload.requestedUrl) }
    }
    if (requestPayload.kind === 'http' && requestPayload.browser !== undefined) {
      const browser = browserContextFrom(requestPayload.browser)
      if (!browser) throw new Error('The browser’s details for this download couldn’t be read.')
      requestPayload = { ...requestPayload, browser }
    }
    // The proxy comes from the window: taken as it would be saved, or dropped when it isn't one.
    if (requestPayload.kind === 'http' || requestPayload.kind === 'nzb') {
      requestPayload = { ...requestPayload, proxy: sanitizeProxyConfig(requestPayload.proxy) }
    }

    const available = await this.networks.refresh()
    const selected = available.filter((iface) => requestPayload.interfaceIds.includes(iface.id))
    if (selected.length === 0) {
      throw new Error('Select at least one network')
    }
    await ensureDirectory(requestPayload.destinationDir)
    const id = randomUUID()
    let runtime: DownloadRuntime
    if (requestPayload.kind === 'torrent') {
      delete (requestPayload as { trackers?: unknown }).trackers
      const torrentFile = probedTorrentFile(requestPayload.infoHash)
      if (!torrentFile) throw new Error('Add the torrent again to start downloading.')
      const torrentProbe = await describeTorrent(torrentFile, requestPayload.url)
      if (torrentProbe.kind !== 'torrent') throw new Error('Invalid torrent metadata')
      const torrent = torrentProbe.torrent
      const totalBytes = torrent.files.reduce((sum, entry) => sum + entry.length, 0)
      const chosen = chosenFiles(requestPayload.selectedFiles, torrent.files.length)
      const pieces = planPieces(totalBytes, torrent.pieceLength)
      const skippedBytes = choosePieces(pieces, torrent, chosen)
      await ensureDiskSpace(requestPayload.destinationDir, totalBytes - skippedBytes)
      const folder = torrent.files[0].path.includes(sep)
      const file = await TorrentDestination.create(
        requestPayload.destinationDir,
        requestPayload.suggestedFileName,
        folder,
        totalBytes,
        unchosenPaths(torrent, chosen),
        torrent.files.map((file) => file.path)
      )
      const destinationPath = file.path
      await ensureDirectory(this.downloadDir(id))
      await writeFile(this.torrentFilePath(id), torrentFile)
      const state: TorrentDownloadState = {
        id,
        kind: 'torrent',
        files: choiceOf(chosen, torrent.files.length),
        folder,
        url: requestPayload.url,
        fileName: basename(destinationPath),
        destinationPath,
        totalBytes,
        skippedBytes,
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        bytesUploaded: 0,
        uploadSpeedBytesPerSec: 0,
        status: 'downloading',
        networks: available.map((iface) => newTorrentNetwork(iface, selected.includes(iface))),
        peers: [],
        peakPeers: 0,
        pieces,
        totalPieces: pieces.length,
        pieceLength: torrent.pieceLength,
        startedAt: Date.now()
      }
      runtime = this.newTorrentRuntime(
        state,
        requestPayload,
        file,
        pieces,
        torrentFile,
        torrent.files.map((entry) => entry.path)
      )
    } else if (requestPayload.kind === 'telegram') {
      // The dialog's idea of the file was a hint; Telegram's answer is the truth (a photo's
      // size is 0: unknown until the download ends).
      const info = await this.telegram.mediaInfo(requestPayload.messageId)
      const totalBytes = info.totalBytes
      const blockSizeBytes = 1024 * 1024
      const blocks = planBlocks(totalBytes, blockSizeBytes)
      await ensureDiskSpace(requestPayload.destinationDir, totalBytes)
      const destinationPath = await reserveDestinationPath(
        requestPayload.destinationDir,
        requestPayload.suggestedFileName
      )
      const networks = available.map((iface) => newTelegramNetwork(iface, selected.includes(iface)))
      const state: TelegramDownloadState = {
        id,
        kind: 'telegram',
        url: requestPayload.url,
        fileName: basename(destinationPath),
        destinationPath,
        totalBytes,
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        status: 'downloading',
        networks,
        readers: [],
        peakReaders: 0,
        blocks,
        totalBlocks: blocks.length,
        blockSizeBytes,
        startedAt: Date.now()
      }
      runtime = this.newTelegramRuntime(
        state,
        requestPayload,
        new DownloadFile(`${destinationPath}.plexo`),
        blocks
      )
    } else if (requestPayload.kind === 'nzb') {
      runtime = await this.startNzb(id, requestPayload, available, selected)
    } else {
      const target = new URL(requestPayload.url)
      const usable = compatibleInterfaces(
        selected,
        await resolveTargetWithin(targetHost(target), testKnobs.stallTimeoutMs)
      )
      if (usable.length === 0) throw new NoCompatibleRouteError(targetHost(target))
      const blockSizeBytes = planDownload({
        totalBytes: requestPayload.totalBytes,
        splittable: requestPayload.supportsRanges,
        networkCount: usable.length,
        maxBlockBytes: testKnobs.blockBytes
      }).blockSizeBytes
      const blocks = planBlocks(requestPayload.totalBytes, blockSizeBytes)
      await ensureDiskSpace(requestPayload.destinationDir, requestPayload.totalBytes)
      const destinationPath = await reserveDestinationPath(
        requestPayload.destinationDir,
        requestPayload.suggestedFileName
      )
      const networks = available.map((iface) => newHttpNetwork(iface, usable.includes(iface)))
      if (!splittable(requestPayload)) {
        for (const network of networks) network.enabled &&= network.id === usable[0].id
        for (const network of networks) network.status = network.enabled ? 'on' : 'off'
      }
      const state: HttpDownloadState = {
        id,
        kind: 'http',
        url: requestPayload.url,
        requestedUrl: requestPayload.requestedUrl,
        fileName: basename(destinationPath),
        destinationPath,
        totalBytes: requestPayload.totalBytes,
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        status: 'downloading',
        networks,
        streams: [],
        peakStreams: 0,
        blocks,
        totalBlocks: blocks.length,
        blockSizeBytes,
        startedAt: Date.now(),
        ...(requestPayload.browser && {
          fromBrowser: requestPayload.browser.name ?? 'your browser'
        })
      }
      runtime = this.newHttpRuntime(
        state,
        requestPayload,
        new DownloadFile(`${destinationPath}.plexo`),
        blocks
      )
    }
    // Decided only now: other starts may have taken the room while this one was set up.
    const room = this.runningCount() < this.downloadsAtOnce && this.scheduleAllowsDownloads()
    if (!room) this.enqueue(runtime, false)
    runtime.state.scheduled = this.downloadSchedule?.enabled || undefined
    this.runtimes.set(id, runtime)
    await this.persistNow(runtime)
    this.pushUpdate(runtime)
    if (room) this.begin(runtime)

    return id
  }

  /** An NZB download, set up to start: its articles planned, its folder claimed, its NZB kept
   * beside its manifest. */
  private async startNzb(
    id: string,
    requestPayload: StartNzbDownloadRequest,
    available: NetworkInterfaceInfo[],
    selected: NetworkInterfaceInfo[]
  ): Promise<NzbDownloadRuntime> {
    const nzbFile = probedNzbFile(requestPayload.nzbHash)
    if (!nzbFile) throw new Error('Add the NZB again to start downloading.')
    const server = await loadUsenetServer()
    if (!server) throw new Error('Set up a news server to download from Usenet.')
    if (!server.enabled) throw new Error(USENET_OFF)
    const nzb = parseNzb(nzbFile)
    const usable = compatibleInterfaces(
      selected,
      await resolveTargetWithin(server.host, testKnobs.stallTimeoutMs)
    )
    if (usable.length === 0) throw new NoCompatibleRouteError(server.host)
    const blocks = planSegments(nzb)
    const totalBytes = blocks.reduce(
      (sum, block) => sum + block.rangeEnd! - block.rangeStart + 1,
      0
    )
    await ensureDiskSpace(requestPayload.destinationDir, totalBytes)
    const names = nzb.files.map((file) => file.name)
    const file = await NzbDestination.create(
      requestPayload.destinationDir,
      requestPayload.suggestedFileName,
      names,
      totalBytes
    )
    await ensureDirectory(this.downloadDir(id))
    await writeFile(this.nzbFilePath(id), nzbFile)
    const state: NzbDownloadState = {
      id,
      kind: 'nzb',
      url: requestPayload.url,
      fileName: basename(file.path),
      destinationPath: file.path,
      totalBytes,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      status: 'downloading',
      networks: available.map((iface) => newHttpNetwork(iface, usable.includes(iface))),
      streams: [],
      peakStreams: 0,
      blocks,
      totalBlocks: blocks.length,
      nzbFiles: nzb.files.map((entry) => ({
        name: entry.name,
        bytes: entry.segments.reduce((sum, segment) => sum + segment.bytes, 0),
        segments: entry.segments.length,
        missing: 0
      })),
      missingBytes: 0,
      server: server.host,
      startedAt: Date.now()
    }
    return this.newNzbRuntime(state, requestPayload, file, blocks, nzb)
  }

  /** Runs the download, and once the run ends makes room for the next one queued. */
  private launch(runtime: DownloadRuntime): void {
    runtime.runPromise = this.run(runtime).finally(() => this.pump())
  }

  async pause(id: string, forSchedule = false): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.state.status === 'queued') {
      if (forSchedule) {
        await runtime.runPromise
        return
      }
      runtime.state.scheduled = undefined
      runtime.state.status = 'paused'
      runtime.state.queuedAt = undefined
      runtime.state.pausedAt ??= Date.now()
      this.pausedInSession.add(id)
      this.pushUpdate(runtime)
      await runtime.runPromise
      await this.persistNow(runtime)
      return
    }
    if (!runtime || runtime.state.status !== 'downloading' || runtime.publishing) return

    if (forSchedule) {
      runtime.scheduleStopping = true
      this.enqueue(runtime, false)
    } else {
      runtime.state.status = 'paused'
      runtime.state.scheduled = undefined
      this.pausedInSession.add(id)
    }
    runtime.state.pausedAt = Date.now()
    clearSpeeds(runtime.state)
    if (runtime.kind === 'http' || runtime.kind === 'nzb') {
      for (const stream of runtime.state.streams) {
        if (stream.status !== 'completed') {
          stream.status = 'paused'
        }
        stream.currentBlockIndex = undefined
        stream.hedge = undefined
        stream.split = undefined
      }
    }
    if (runtime.kind === 'telegram') {
      for (const reader of runtime.state.readers) {
        if (reader.status !== 'completed') {
          reader.status = 'paused'
        }
        reader.currentBlockIndex = undefined
      }
    }
    for (const unit of unitsOf(runtime)) {
      if (unit.status === 'downloading') {
        unit.status = 'pending'
      }
      if (unit.kind === 'torrent') unit.provisionalBytes = 0
    }
    runtime.transfer.reset()
    this.stopRun(runtime)
    this.pushUpdate(runtime)
    try {
      await runtime.runPromise
      await this.persistNow(runtime)
    } finally {
      runtime.scheduleStopping = false
      this.pump()
    }
  }

  /** Gives a download whose link stopped working (a signed link ran out, say) a fresh link to the
   * same file, and resumes it from where it stopped. `given`: a link already checked, with the
   * browser sign-in it came with, or `{ force: true }` to skip byte verification and rewind boundary blocks. */
  async relink(
    id: string,
    url: string,
    given?: { probe?: HttpProbeResult; browser?: BrowserContext; force?: boolean }
  ): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'http') throw new Error('Only web downloads support replacing a link.')
    if (runtime.missingRequiredProxy) throw new Error(MISSING_PROXY_ERROR)
    const replaceable = (): boolean => {
      const { status, resumable } = runtime.state
      return (
        this.runtimes.get(id) === runtime &&
        resumable !== false &&
        (status === 'error' || status === 'paused')
      )
    }
    if (runtime.state.resumable === false) {
      throw new Error('This download can’t resume. Start it again.')
    }
    const canAutoPause =
      given?.force === true &&
      (runtime.state.status === 'downloading' || runtime.state.status === 'queued')
    if (!replaceable() && !canAutoPause) {
      throw new Error('Pause the download before replacing its link.')
    }
    if (this.relinking.has(id)) throw new Error('A new link for this download is being checked.')
    this.relinking.add(id)
    try {
      if (canAutoPause) {
        await this.pause(id)
        if (!replaceable())
          throw new Error('The download changed before its link could be replaced.')
      }
      await this.replaceLink(runtime, url, replaceable, given)
    } finally {
      this.relinking.delete(id)
    }
  }

  private async replaceLink(
    runtime: HttpDownloadRuntime,
    url: string,
    replaceable: () => boolean,
    given?: { probe?: HttpProbeResult; browser?: BrowserContext; force?: boolean }
  ): Promise<void> {
    await this.adoptLink(runtime, url, replaceable, given)
    this.resume(runtime.state.id)
  }

  /** The server turned a running download's link away (see TransferHost.refreshLink): the link
   * it was given, checked as a link given to Fix is, takes its place. Undefined when there is no
   * other link, or Fix is checking one. */
  private refreshLink(runtime: HttpDownloadRuntime): Promise<boolean> | undefined {
    const { id } = runtime.state
    const { url, requestedUrl } = runtime.requestPayload
    if (!requestedUrl || requestedUrl === url || this.relinking.has(id)) return undefined
    const { signal } = runtime.stop
    const running = (): boolean =>
      this.runtimes.get(id) === runtime && !signal.aborted && runtime.state.status === 'downloading'
    this.relinking.add(id)
    return this.adoptLink(runtime, requestedUrl, running)
      .then(
        (adopted) => {
          // The same link again: it was the link that was turned away, not one that ran out.
          if (adopted === url) return false
          this.scheduleUpdate(runtime)
          return true
        },
        (error: unknown) => {
          // The link turned away stays, and fails the download as it would have.
          console.warn('[plexo] link refresh', error)
          return false
        }
      )
      .finally(() => this.relinking.delete(id))
  }

  /** Makes `url` the download's link once it's checked to serve the file downloaded so far, while
   * `current` says the download is still as it was. The link the download now fetches. */
  private async adoptLink(
    runtime: HttpDownloadRuntime,
    url: string,
    current: () => boolean,
    given?: { probe?: HttpProbeResult; browser?: BrowserContext; force?: boolean }
  ): Promise<string> {
    if (!given?.probe && !webLink(url)) throw new Error('That isn’t a link to a file')
    // A fresh link from the same site usually needs the same sign-in, so the old one carries over
    // unless the browser sent a new one.
    const browser = given?.browser ?? runtime.requestPayload.browser
    const probe = given?.probe ?? (await probeUrl(url, browser))
    if (probe.kind !== 'http') throw new Error('That isn’t a link to a file')
    const { totalBytes } = runtime.state
    if ((probe.totalBytes ?? 0) !== totalBytes) {
      throw new Error(
        `That link is to a different file: ${formatGigabytes(probe.totalBytes ?? 0)}, not ${formatGigabytes(totalBytes)}`
      )
    }
    if (splittable(runtime.requestPayload) && !probe.supportsRanges) {
      throw new Error(
        'This server doesn’t support resuming downloads. Try another link to the same file.'
      )
    }
    // An ETag or date from another link proves nothing about its bytes: two different files can
    // share them. Once resumed, only a label this download hasn't seen would make it compare
    // bytes, so they're compared now, before anything from the new link is written (unless forced).
    if (!given?.force) {
      const verdict = await this.compareWithDisk(runtime, probe.finalUrl, browser)
      if (verdict === 'different') {
        throw new Error(
          'That link is to a different file: its bytes don’t match what’s downloaded.'
        )
      }
      if (verdict === 'unknown') {
        throw new Error('Plexo couldn’t check that link against what’s downloaded. Try again.')
      }
    }
    if (!current()) throw new Error('The download changed while its new link was checked.')
    // The link given is the one asked for a fresh link next time.
    const requestedUrl = webLink(probe.requestedUrl)
    runtime.requestPayload.url = probe.finalUrl
    runtime.requestPayload.requestedUrl = requestedUrl
    runtime.requestPayload.browser = browser
    runtime.state.url = probe.finalUrl
    runtime.state.requestedUrl = requestedUrl
    if (given?.force) {
      runtime.requestPayload.etag = probe.etag
      runtime.requestPayload.lastModified = probe.lastModified
      runtime.transfer.resetAcceptedVersion()
      if (splittable(runtime.requestPayload)) {
        rewindBlocks(runtime.blocks, FORCE_RELINK_REWIND_BLOCKS)
        recomputeAggregates(runtime.state, runtime.blocks)
      }
    }
    await this.persistNow(runtime)
    if (given?.force) this.pushUpdate(runtime)
    return probe.finalUrl
  }

  private async compareWithDisk(
    runtime: HttpDownloadRuntime,
    url: string,
    browser: BrowserContext | undefined
  ): Promise<'same' | 'different' | 'unknown'> {
    if (runtime.missingRequiredProxy) return 'unknown'
    // Nothing downloaded, nothing a different file could spoil.
    if (!runtime.blocks.some((block) => block.bytesDownloaded > 0)) return 'same'
    const available = await this.networks.refresh()
    const enabled = (iface: NetworkInterfaceInfo): boolean =>
      runtime.state.networks.some((network) => network.id === iface.id && network.enabled)
    const network = available.find(enabled) ?? available[0]
    if (!network) return 'unknown'
    const connection = new StreamConnection(() => network, {
      timeoutMs: testKnobs.stallTimeoutMs,
      connectTimeoutMs: testKnobs.connectTimeoutMs,
      proxy: () => this.activeProxy(runtime.requestPayload.proxy, network.id)
    })
    try {
      return await compareSamples(runtime, url, browser, connection)
    } finally {
      connection.close()
    }
  }

  /** A failed download this link looks like the same file as: same name, size and strong ETag.
   * Only a suggestion for the user, who decides; relink then compares the bytes. */
  failedMatch(probe: HttpProbeResult): { id: string; fileName: string } | undefined {
    const strong = (etag: string | null): etag is string => etag !== null && !/^W\//i.test(etag)
    if (!strong(probe.etag) || !probe.totalBytes) return undefined
    const etag = normalizeEtag(probe.etag)
    for (const runtime of this.runtimes.values()) {
      if (runtime.kind !== 'http' || runtime.state.status !== 'error') continue
      const { requestPayload: request, state } = runtime
      if (
        state.resumable !== false &&
        state.totalBytes === probe.totalBytes &&
        request.suggestedFileName === probe.suggestedFileName &&
        strong(request.etag) &&
        normalizeEtag(request.etag) === etag
      ) {
        return { id: state.id, fileName: state.fileName }
      }
    }
    return undefined
  }

  resume(id: string): void {
    const runtime = this.runtimes.get(id)
    if (!runtime || runtime.cancelPromise || runtime.missingRequiredProxy) return
    const { status, resumable } = runtime.state
    if (status !== 'paused' && !(status === 'error' && resumable !== false)) return

    void this.resumeAfterVerifying(runtime, false)
  }

  /** Puts a queued download first in line, so it's the one that starts when a place is free.
   * Nothing running is paused for it, and no more run at once than downloadsAtOnce: it only
   * moves ahead of the others waiting. Waiting for the schedule, it's the first to start when
   * the window opens, and its place is saved with it, so a scheduled queue keeps that order
   * through a restart. */
  async startNext(id: string): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (!runtime || runtime.cancelPromise || runtime.state.status !== 'queued') return
    this.enqueue(runtime, true)
    this.pushUpdate(runtime)
    await this.persistNow(runtime)
  }

  /** Moves a queued download one place earlier (`-1`) or later (`1`) in the queue, by swapping
   * its place with its neighbour's. Like Start next, it only reorders the waiting: nothing
   * running is touched. At either end of the queue there's nowhere to go. */
  async moveInQueue(id: string, by: -1 | 1): Promise<void> {
    const runtime = this.runtimes.get(id)
    // It arrives over IPC: one place either way, nothing else.
    if (by !== -1 && by !== 1) return
    if (!runtime || runtime.cancelPromise || runtime.state.status !== 'queued') return
    const queue = this.queuedInOrder()
    const neighbour = queue[queue.indexOf(runtime) + by]
    if (!neighbour) return
    const place = runtime.state.queuedAt
    runtime.state.queuedAt = neighbour.state.queuedAt
    neighbour.state.queuedAt = place
    this.pushUpdate(runtime)
    this.pushUpdate(neighbour)
    await Promise.all([this.persistNow(runtime), this.persistNow(neighbour)])
  }

  // A file that changed on the server while this download was paused is caught by the first
  // chunk request after resuming: its response is checked against the version the download
  // started on (see runWorker), which can tell a real change from a relabelled server. Whether a
  // network is there to resume on is the run's business: with none, it waits for one.
  // `byNetwork`: resumed by switching a network back on, rather than by Resume.
  private async resumeAfterVerifying(runtime: DownloadRuntime, byNetwork: boolean): Promise<void> {
    if (runtime.missingRequiredProxy) return
    // The paused run can still be winding down: a writer closing, a sample check in flight. A new
    // one must not start beside it — both would go on to publish, and act on each other's streams.
    await runtime.runPromise
    // Just after launch the networks may not have been looked at yet.
    await this.networks.refresh()

    if (
      (await runtime.file.size().catch((error) => {
        reportFailure('transfer', error)
        return -1
      })) < 0
    ) {
      runtime.state.error =
        'The partial download file is unavailable. Reconnect the destination drive and try again.'
      this.pushUpdate(runtime)
      return
    }
    if (
      runtime.cancelPromise ||
      (runtime.state.status !== 'paused' && runtime.state.status !== 'error')
    )
      return
    const { networks } = runtime.state
    // Switched back on, then off again while the paused run wound down: it stays paused.
    if (byNetwork && !networks.some((network) => network.enabled)) return

    if (this.runningCount() >= this.downloadsAtOnce || !this.scheduleAllowsDownloads()) {
      // Asked for by name, so it goes next.
      this.enqueue(runtime, true)
      runtime.state.error = undefined
      runtime.state.resumable = undefined
      runtime.pausedForNoNetwork = undefined
      this.pushUpdate(runtime)
      await this.persistNow(runtime)
      return
    }
    this.begin(runtime)
  }

  /** Starts a run of a paused, failed or queued download, from where it stopped. */
  private begin(runtime: DownloadRuntime): void {
    if (runtime.missingRequiredProxy) return
    if (this.suspending || !this.scheduleAllowsDownloads()) {
      this.enqueue(runtime, false)
      this.pushUpdate(runtime)
      void this.persistNow(runtime)
      return
    }
    this.pausedInSession.delete(runtime.state.id)
    runtime.state.scheduled = this.downloadSchedule?.enabled || undefined
    const { networks } = runtime.state
    runtime.state.status = 'downloading'
    runtime.state.queuedAt = undefined
    runtime.state.error = undefined
    runtime.state.resumable = undefined
    runtime.pausedForNoNetwork = undefined
    // Paused by switching off every network: resuming switches back on the one switched off
    // last if it is still there, or else the first one present.
    if (!networks.some((network) => network.enabled)) {
      const present = (network: { id: string }): boolean => !!this.networks.find(network.id)
      const again =
        networks.find((network) => network.id === runtime.lastSwitchedOff && present(network)) ??
        networks.find(present) ??
        networks.find((network) => network.id === runtime.lastSwitchedOff) ??
        networks[0]
      if (again) again.enabled = true
    }
    // A network that had failed, or couldn't get through, gets another go.
    for (const network of runtime.state.networks) {
      if (network.status === 'failed' || network.status === 'unreachable') {
        network.status = 'on'
        network.error = undefined
      }
    }
    if (runtime.state.pausedAt) {
      runtime.state.totalPausedMs =
        (runtime.state.totalPausedMs || 0) + (Date.now() - runtime.state.pausedAt)
      runtime.state.pausedAt = undefined
    }
    for (const unit of unitsOf(runtime)) {
      if (unit.status === 'downloading') {
        unit.status = 'pending'
      }
      if (unit.kind === 'torrent') unit.provisionalBytes = 0
    }
    if (runtime.kind === 'http' || runtime.kind === 'nzb') {
      for (const stream of runtime.state.streams) {
        if (stream.status !== 'completed') {
          stream.status = 'pending'
        }
        stream.speedBytesPerSec = 0
      }
    } else if (runtime.kind === 'telegram') {
      for (const reader of runtime.state.readers) {
        if (reader.status !== 'completed') {
          reader.status = 'pending'
        }
        reader.speedBytesPerSec = 0
      }
    } else {
      runtime.state.peers.length = 0
    }
    runtime.transfer.reset()
    this.pushUpdate(runtime)

    this.launch(runtime)
  }

  /** Switches one of a download's networks on or off, running or paused. Switching off the last
   * network in use pauses the download; switching one back on then resumes it. */
  async setNetworkEnabled(id: string, networkId: string, enabled: boolean): Promise<void> {
    const runtime = this.runtimes.get(id)
    const status = runtime?.state.status
    if (
      !runtime ||
      runtime.cancelPromise ||
      (status !== 'downloading' && status !== 'paused' && status !== 'queued')
    ) {
      return
    }
    const { networks } = runtime.state
    const network = networks.find((entry) => entry.id === networkId)
    if (!network || network.enabled === enabled) return
    const wasLast = !enabled && !networks.some((other) => other !== network && other.enabled)
    // A download that can't be split runs over one network: switching one on switches it over.
    if (enabled && runtime.kind === 'http' && !splittable(runtime.requestPayload)) {
      for (const other of networks) other.enabled = false
    }
    network.enabled = enabled
    if (!enabled) runtime.lastSwitchedOff = network.id
    if (wasLast && status === 'downloading') {
      runtime.pausedForNoNetwork = true
      await this.pause(id)
      // Not paused after all (it was already publishing): nothing for a network to resume.
      if (runtime.state.status !== 'paused') runtime.pausedForNoNetwork = undefined
      return
    }
    this.reconcile(runtime)
    this.pushUpdate(runtime)
    // Switched back on while the pause is still winding down, it resumes once that is done.
    if (enabled && status === 'paused' && runtime.pausedForNoNetwork) {
      void this.resumeAfterVerifying(runtime, true)
    }
  }

  /** The computer's networks changed (see NetworkMonitor). A network whose addresses changed
   * gets its streams going again at once: what they were waiting out may be what changed. One
   * that lost an address also drops its sockets, which may be bound to it. Chrome does the same
   * when its IP address changes (ERR_NETWORK_CHANGED). */
  networksChanged(): void {
    const changed = new Set<string>()
    const moved = new Set<string>()
    const seen = new Map<string, string[]>()
    for (const iface of this.networks.current ?? []) {
      const addresses = iface.addresses.map((entry) => entry.address)
      const before = this.seenAddresses.get(iface.id)
      seen.set(iface.id, addresses)
      if (before?.length === addresses.length && before.every((a) => addresses.includes(a))) {
        continue
      }
      changed.add(iface.id)
      if (before?.some((address) => !addresses.includes(address))) moved.add(iface.id)
    }
    this.seenAddresses = seen

    for (const runtime of this.runtimes.values()) {
      const { status } = runtime.state
      if (status !== 'downloading' && status !== 'paused' && status !== 'queued') continue
      this.reconcile(runtime)
      runtime.transfer.wake(
        (id) => changed.has(id),
        (id) => moved.has(id)
      )
      this.scheduleUpdate(runtime)
    }
  }

  /** The Usenet switch was saved. Off, the NZBs running stop rather than keep connecting and go
   * back in the queue, as the download schedule does, to wait with the queued ones (see pump); a
   * paused one resumed fails before it connects (see NzbTransfer.reconcile). On, the queue
   * starts. */
  usenetSwitched(on: boolean): void {
    this.usenetOn = on
    if (on) {
      this.pump()
      return
    }
    for (const runtime of this.runtimes.values()) {
      if (runtime.kind !== 'nzb') continue
      void this.pause(runtime.state.id, true).catch((error) =>
        console.error('[plexo] Usenet switched off', error)
      )
    }
  }

  /** The computer woke from sleep. Its sockets are likely dead, though nothing will say so until
   * a stall watchdog runs out, and every judgement made by the clock (a silent network, a
   * crawling connection) spans the sleep. All of it starts over. */
  systemResumed(): void {
    void this.refreshSchedule().catch((error) =>
      console.error('[plexo] schedule after wake', error)
    )
    const now = Date.now()
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status !== 'downloading') continue
      runtime.transfer.systemResumed(now)
    }
  }

  /** Keeps the computer from sleeping while a download runs, which would stop it — as
   * qBittorrent and Transmission offer to. The display can still sleep. */
  private keepAwake(): void {
    const running = [...this.runtimes.values()].some(
      (runtime) => runtime.state.status === 'downloading'
    )
    try {
      if (running && this.awakeBlocker === null) {
        this.awakeBlocker = powerSaveBlocker.start('prevent-app-suspension')
      } else if (!running && this.awakeBlocker !== null) {
        powerSaveBlocker.stop(this.awakeBlocker)
        this.awakeBlocker = null
      }
    } catch {
      // Not every desktop can be kept awake; the download runs regardless.
    }
  }

  /** A torrent download's own .torrent, read: its files never change, so they're read when
   * needed rather than kept or sent with every update. */
  private async torrentInfo(id: string): Promise<TorrentInfo | null> {
    const request = this.runtimes.get(id)?.requestPayload
    if (request?.kind !== 'torrent') return null
    const probe = await describeTorrent(await readFile(this.torrentFilePath(id)), request.url)
    return probe.kind === 'torrent' ? probe.torrent : null
  }

  /** A torrent download's files, each marked by whether it's chosen. */
  async torrentFiles(id: string): Promise<TorrentFileEntry[]> {
    const torrent = await this.torrentInfo(id)
    const request = this.runtimes.get(id)?.requestPayload
    if (!torrent || request?.kind !== 'torrent') return []
    const chosen = chosenFiles(request.selectedFiles, torrent.files.length)
    return torrent.files.map((file, index) => ({ ...file, chosen: !chosen || chosen.has(index) }))
  }

  /** Changes which of a torrent download's files it fetches, running or not, as its choice
   * (requestPayload.selectedFiles) everything else follows from. What's in stays in: the pieces
   * a newly chosen file needs are fetched, those no chosen file needs any more aren't. A file
   * that's in can't be dropped: it's done, and dropping it would delete it once the download is. */
  async chooseTorrentFiles(id: string, selected: number[]): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'torrent') throw new Error('This download has no files to choose')
    // Ticks come quicker than the disk answers: one overtaken by a later one gives way to it.
    const turn = ++runtime.fileChoices
    const torrent = await this.torrentInfo(id)
    if (!torrent) throw new Error('This download has no files to choose')
    // Done or going: its files are what they are. Checked again after waiting on the disk.
    const settled = (): boolean =>
      runtime.publishing ||
      runtime.state.status === 'completed' ||
      runtime.state.status === 'cancelled' ||
      this.runtimes.get(id) !== runtime
    if (settled()) throw new Error('This download’s files can’t change now')

    const chosen = chosenFiles(selected, torrent.files.length)
    const completed = runtime.pieces.map((piece) => piece.status === 'completed')
    const finished = finishedFiles(torrent.files, torrent.pieceLength, completed)
    if (chosen && [...finished].some((index) => !chosen.has(index))) {
      throw new Error('A file that’s already downloaded stays')
    }
    const wanted = chosen && wantedPieces(torrent.files, torrent.pieceLength, chosen)
    let adding = 0
    for (const piece of runtime.pieces) {
      if (piece.status === 'skipped' && (!wanted || wanted[piece.index])) {
        adding += piece.rangeEnd! - piece.rangeStart + 1
      }
    }
    await ensureDiskSpace(runtime.requestPayload.destinationDir, adding)
    if (settled()) throw new Error('This download’s files can’t change now')
    if (turn !== runtime.fileChoices) return

    runtime.state.files = choiceOf(chosen, torrent.files.length)
    runtime.requestPayload.selectedFiles = runtime.state.files.selected
    runtime.state.skippedBytes = choosePieces(runtime.pieces, torrent, chosen)
    runtime.file.unwanted = unchosenPaths(torrent, chosen)
    runtime.transfer.filesChosen()
    // Sent now, ahead of the answer: the window shows the choice from the state it's sent.
    this.pushUpdate(runtime)
  }

  /** A torrent download's trackers: default trackers from the .torrent, and any custom trackers added. */
  async torrentTrackers(id: string): Promise<TorrentTrackersResult> {
    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'torrent') throw new Error('Not a torrent download')
    const torrent = await this.torrentInfo(id)
    if (!torrent) throw new Error('Not a torrent download')
    const defaultTrackers = torrent.trackers ?? []
    const customTrackers = runtime.customTrackers ?? []
    return {
      defaultTrackers,
      customTrackers,
      isPrivate: Boolean(torrent.isPrivate)
    }
  }

  /** Adds custom trackers to a torrent download. */
  async addTorrentTrackers(id: string, rawTrackers: unknown): Promise<TorrentTrackersResult> {
    if (!Array.isArray(rawTrackers) || rawTrackers.some((t) => typeof t !== 'string')) {
      throw new Error("That doesn't look like a tracker link")
    }
    if (rawTrackers.length === 0) {
      throw new Error("That doesn't look like a tracker link")
    }
    if (rawTrackers.length > 100) {
      throw new Error('Too many trackers (maximum 100)')
    }
    for (const tracker of rawTrackers) {
      if (tracker.length > 2048) {
        throw new Error("That doesn't look like a tracker link")
      }
    }

    const runtime = this.runtimes.get(id)
    if (runtime?.kind !== 'torrent') throw new Error('Not a torrent download')
    const torrent = await this.torrentInfo(id)
    if (!torrent) throw new Error('Not a torrent download')
    if (torrent.isPrivate) throw new Error('Cannot add trackers to a private torrent')

    const settled =
      runtime.publishing ||
      runtime.state.status === 'completed' ||
      runtime.state.status === 'cancelled' ||
      this.runtimes.get(id) !== runtime
    if (settled) throw new Error('This download’s trackers can’t change now')

    const defaultTrackers = torrent.trackers ?? []
    const existingCustom = runtime.customTrackers ?? []
    const merged = mergeTrackers([...defaultTrackers, ...existingCustom], rawTrackers)
    const newCustom = merged.filter((url) => !defaultTrackers.includes(url))
    if (newCustom.length > 100) {
      throw new Error('Too many trackers (maximum 100)')
    }

    const validTrackers = rawTrackers.map(normalizeTrackerUrl).filter(Boolean)
    if (validTrackers.length === 0) {
      throw new Error("That doesn't look like a tracker link")
    }

    runtime.customTrackers = newCustom
    runtime.transfer.trackersChanged()
    await this.persistNow(runtime)
    return {
      defaultTrackers,
      customTrackers: newCustom,
      isPrivate: false
    }
  }

  async cancel(id: string): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (runtime?.cancelPromise) return runtime.cancelPromise
    if (
      !runtime ||
      (runtime.publishing && !(runtime.kind === 'nzb' && runtime.postProcessing)) ||
      (runtime.state.status !== 'downloading' &&
        runtime.state.status !== 'paused' &&
        runtime.state.status !== 'queued' &&
        runtime.state.status !== 'error')
    )
      return

    runtime.cancelPromise = this.cancelRuntime(runtime)
    try {
      await runtime.cancelPromise
    } finally {
      runtime.cancelPromise = undefined
    }
  }

  private async cancelRuntime(runtime: DownloadRuntime): Promise<void> {
    try {
      // Stop writing first, but keep the item visible until its files and manifest are gone.
      await this.pause(runtime.state.id)
      if (runtime.state.status !== 'error') {
        runtime.state.status = 'paused'
        runtime.state.queuedAt = undefined
        runtime.state.pausedAt ??= Date.now()
      }
      clearSpeeds(runtime.state)
      this.stopRun(runtime)
      this.pushUpdate(runtime, false)
      await runtime.runPromise?.catch(() => {})
      // An unpack a crash cut short left its staging folders and what it had moved: they go too.
      if (runtime.kind === 'nzb' && runtime.state.postProcess?.stage) {
        const { destinationPath, postProcess: done, nzbFiles } = runtime.state
        await removeUnpacked(
          destinationPath,
          done.unpackedNames ?? [],
          nzbFiles.map((file) => file.name)
        ).catch(() => {})
      }
      await runtime.file.discard()
      await this.removePersistedDownload(runtime, false)
      runtime.state.status = 'cancelled'
      if (runtime.kind === 'http' || runtime.kind === 'nzb') {
        for (const stream of runtime.state.streams) stream.status = 'cancelled'
      }
      if (runtime.kind === 'telegram') {
        for (const reader of runtime.state.readers) reader.status = 'cancelled'
      }
      this.pushUpdate(runtime, false)
    } catch (error) {
      runtime.removed = false
      runtime.state.status = 'error'
      runtime.state.error = error instanceof Error ? error.message : String(error)
      // Cleanup may have removed only some files: retry cancellation rather than resuming them.
      runtime.state.resumable = false
      this.pushUpdate(runtime, false)
      await this.persistNow(runtime)
      throw error
    } finally {
      // A queued one never ran, so no run's end makes room after it.
      this.pump()
    }
  }

  /** Removes a download, cancelling one under way. A finished one's file stays where it is,
   * unless `trashFile`: then it goes to the Trash, where the user can still get it back. The
   * path is the download's own, never one the window names. */
  async remove(id: string, trashFile = false): Promise<void> {
    await this.initialization
    let runtime = this.runtimes.get(id)
    if (runtime?.state.status === 'completed') {
      // Completion is shown before history is saved. Let that move finish before choosing
      // whether to remove a live runtime or a history entry, including for torrent file removal.
      await runtime.runPromise?.catch(() => {})
      runtime = this.runtimes.get(id)
    }
    if (
      runtime &&
      (runtime.state.status === 'downloading' ||
        runtime.state.status === 'paused' ||
        runtime.state.status === 'queued' ||
        runtime.state.status === 'error')
    ) {
      await this.cancel(id)
    }
    if (runtime) {
      if (trashFile && runtime.state.status === 'completed') {
        const owned =
          runtime.kind === 'torrent'
            ? (await this.torrentFiles(id))
                .filter((file) => file.chosen)
                .map((file) => file.path.split(/[\\/]/).slice(1).join(sep))
            : runtime.kind === 'nzb'
              ? nzbOwnedFiles(runtime.state)
              : undefined
        await trashDownload(runtime.state, owned)
      }
      this.runtimes.delete(id)
      this.pausedInSession.delete(id)
      await this.removePersistedDownload(runtime)
      this.updateTaskbarProgress()
      if (runtime.state.status === 'completed') {
        await removeFromHistory([id])
        this.historyChanged()
      }
      return
    }
    // A finished one, from history.
    const entry = trashFile ? await findInHistory(id) : undefined
    if (entry && !entry.missing) await trashDownload(entry)
    await removeFromHistory([id])
    this.historyChanged()
  }

  /** Shows a download's file in its folder (while it's downloading, its `.plexo` staging file):
   * by the download's own path, never one the window
   * names, and only once it's checked to be there — the window's view of that can be old (the
   * file moved or deleted since). When it isn't, the window is told to look again, and the
   * history it gets marks it missing. */
  async reveal(id: string): Promise<boolean> {
    const runtime = this.runtimes.get(id)
    const download = runtime?.state ?? (await findInHistory(id))
    // Until it's published, what's on disk is its staging file (an HTTP download's
    // `<name>.plexo`), not the path it will end up at.
    const unfinished = runtime && runtime.state.status !== 'completed'
    for (const path of [unfinished ? runtime.file.path : undefined, download?.destinationPath]) {
      if (path && (await pathExists(path).catch(() => false))) {
        shell.showItemInFolder(path)
        return true
      }
    }
    this.historyChanged()
    return false
  }

  /** Opens a finished download with the app the OS picks for it; a torrent's folder opens in the
   * file manager. Like reveal, it checks the path first and false means it's no longer there. */
  async open(id: string): Promise<boolean> {
    const download = this.runtimes.get(id)?.state ?? (await findInHistory(id))
    const path = download?.destinationPath
    if (path && (await pathExists(path).catch(() => false))) {
      return (await shell.openPath(path)) === ''
    }
    this.historyChanged()
    return false
  }

  async suspendAll(): Promise<void> {
    await this.initialization
    this.suspending = true
    clearTimeout(this.scheduleTimer)
    await Promise.all(
      [...this.runtimes.values()].map(async (runtime) => {
        if (runtime.kind === 'nzb' && runtime.postProcessing) {
          // The tool goes with Plexo; what it was doing runs again on Resume (see restore).
          runtime.postProcessing.abort()
          await runtime.runPromise
          await this.persistNow(runtime)
        } else if (runtime.state.status === 'downloading')
          await this.pause(runtime.state.id, runtime.state.scheduled === true)
        else {
          if (runtime.scheduleStopping) await runtime.runPromise
          await this.persistNow(runtime)
        }
      })
    )
    await this.limits.save()
    this.updateTaskbarProgress()
  }

  /**
   * Runs the download until every block is in, or it is stopped. Each TICK_MS, and whenever a
   * stream ends, it takes stock: speeds, stuck connections, which networks run streams (see
   * reconcile) and how many (see concurrency.ts). With no network to use, it waits for one.
   */
  private async run(runtime: DownloadRuntime): Promise<void> {
    if (runtime.stop.signal.aborted) runtime.stop = new AbortController()
    runtime.transfer.reset()
    // Speeds are this run's: nothing carries over from the last one.
    runtime.meters.clear()
    if (runtime.kind === 'torrent') runtime.uploadMeters.clear()
    const { signal } = runtime.stop
    this.reconcile(runtime)
    // One watcher per stream for its whole life. Racing every stream each tick would pile a
    // handler per tick onto each one still running, held until it ends.
    const watched = new WeakSet<Promise<void>>()
    let wake: { resolve: () => void; reject: (error: unknown) => void } | null = null
    let tickedAt = Date.now()
    // Readings carry over a pause, moved up to now: time paused isn't time downloading, so a
    // stretch can run across one, and runs too short for a stretch of their own still count — as
    // they do in AVG, which a reset here let read above PEAK.
    const lastReading = runtime.peakReadings.at(-1)
    const paused = lastReading ? tickedAt - lastReading.time : 0
    runtime.peakReadings = runtime.peakReadings.map((reading) => ({
      time: reading.time + paused,
      bytes: reading.bytes
    }))
    if (runtime.peakReadings.at(-1)?.bytes !== runtime.state.bytesDownloaded) {
      runtime.peakReadings.push({ time: tickedAt, bytes: runtime.state.bytesDownloaded })
    }

    while (
      runtime.state.status === 'downloading' &&
      unitsOf(runtime).some((unit) => !isDone(unit))
    ) {
      await new Promise<void>((resolve, reject) => {
        wake = { resolve, reject }
        for (const worker of runtime.transfer.running()) {
          if (watched.has(worker)) continue
          watched.add(worker)
          worker.then(
            () => wake?.resolve(),
            (error) => wake?.reject(error)
          )
        }
        void delay(TICK_MS, signal).then(resolve)
      })
      if ((runtime.state.status as DownloadStatus) !== 'downloading') break
      const now = Date.now()
      // The only place speeds are read: on this clock, never as bytes arrive (see Meter).
      const speedsChanged = updateSpeeds(runtime, now)
      const timeLeftChanged = updateTimeLeft(runtime.state, (now - tickedAt) / 1000)
      tickedAt = now
      if (speedsChanged || timeLeftChanged) this.scheduleUpdate(runtime)
      if (now - runtime.speedSampledAt >= 1000) {
        runtime.speedSampledAt = now
        sampleSpeeds(runtime.state)
        samplePeak(runtime, now)
        this.scheduleUpdate(runtime)
      }
      runtime.transfer.tick(now)
    }
    // The last blocks are in, or the run was stopped: its streams wind down. Its last part reads
    // too, up to the moment it stopped (and where the next run picks up).
    samplePeak(runtime, Date.now())
    runtime.stop.abort()
    await Promise.all(runtime.transfer.running())
    // An NZB's files are open while its connections write them; they open again on a resume.
    if (runtime.kind === 'nzb') await runtime.file.close()
    // However it ended — paused, failed, cancelled, done — nothing is moving now.
    clearSpeeds(runtime.state)

    if (runtime.state.status !== 'downloading') {
      // Paused, errored, or cancelled — nothing left to do right now. An error keeps what it has
      // unless it can't be resumed (see failDownload); cancel() discards it.
      if (runtime.state.status === 'error') {
        this.pushUpdate(runtime)
        if (runtime.state.resumable === false) await runtime.file.discard()
      }
      return
    }

    runtime.publishing = true
    let postProcessing = false
    try {
      if (unitsOf(runtime).some((unit) => !isDone(unit))) {
        throw new Error('Download is incomplete — refusing to publish the file')
      }
      await this.persistNow(runtime)
      const publishedPath = await runtime.file.publish(
        runtime.state.destinationPath,
        runtime.state.totalBytes,
        async (candidate) => {
          runtime.publicationPath = candidate
          const partial = await stat(runtime.file.path)
          runtime.publicationIdentity = { dev: partial.dev, ino: partial.ino }
          await this.persistNow(runtime, true)
        }
      )
      runtime.state.destinationPath = publishedPath
      runtime.state.fileName = basename(publishedPath)
      if (runtime.kind === 'nzb') {
        postProcessing = true
        await this.postProcess(runtime)
        postProcessing = false
      }
      runtime.state.status = 'completed'
      runtime.state.completedAt = Date.now()
      // Done before it downloaded for PEAK_SECONDS: its speed start to finish, pauses left out (the
      // readings close them up), is the best it held.
      const [start] = runtime.peakReadings
      const end = runtime.peakReadings.at(-1)
      const ranFor = start && end ? (end.time - start.time) / 1000 : 0
      if (ranFor > 0) {
        runtime.state.peakSpeedBytesPerSec ??= (end!.bytes - start.bytes) / ranFor
      }
      runtime.state.bytesDownloaded =
        runtime.state.totalBytes - unwantedBytes(runtime.state) || runtime.state.bytesDownloaded
      await this.persistNow(runtime)
      await runtime.file.discardLeftover().catch(() => {})
      this.notify(
        tMain('notifications.downloadCompleteTitle'),
        tMain('notifications.downloadCompleteBody', { fileName: runtime.state.fileName }),
        runtime.state.id
      )
    } catch (error) {
      // Cancelled while it repaired or unpacked (see cancel): cancelRuntime takes it from here.
      // Stopped by a quit: it runs again after the relaunch (see suspendAll). Failed while it
      // did: failDownload has said why.
      if ((runtime.state.status as DownloadStatus) === 'downloading' && !this.suspending) {
        if (!postProcessing) reportFailure('publish', error)
        runtime.state.status = 'error'
        runtime.state.error = error instanceof Error ? error.message : String(error)
        this.notify(
          tMain('notifications.downloadFailedTitle'),
          tMain('notifications.downloadFailedBody', {
            fileName: runtime.state.fileName,
            reason: describeError(runtime.state.error)
          })
        )
      }
    }
    runtime.publishing = false

    this.pushUpdate(runtime)
    if (runtime.state.status === 'completed') await this.moveToHistory(runtime)
  }

  /** Stops the current run: every stream, and the run's own wait. */
  private stopRun(runtime: DownloadRuntime): void {
    runtime.stop.abort()
    runtime.transfer.abort()
    if (runtime.kind === 'nzb') runtime.postProcessing?.abort()
  }

  /** An NZB download's repair and unpacking, once its files are cut to size: the one part of
   * publishing that can be cancelled, as it can take a while. */
  private async postProcess(runtime: NzbDownloadRuntime): Promise<void> {
    const { state } = runtime
    // Switched off: a resumed download whose repair or unpack was cut short waits, as it was.
    if (!(await usenetEnabled())) {
      this.failDownload(runtime, USENET_OFF)
      throw new Error(USENET_OFF)
    }
    runtime.postProcessing = new AbortController()
    // Run again after a relaunch: from where it got to.
    const { repaired, unpacked, unpackedNames, unpackedFiles } = state.postProcess ?? {}
    state.postProcess = { repaired, unpacked, unpackedNames, unpackedFiles }
    try {
      await postProcess({
        folder: state.destinationPath,
        files: state.nzbFiles.map((file) => file.name),
        missing: state.nzbFiles.reduce((sum, file) => sum + file.missing, 0),
        state: state.postProcess,
        changed: () => this.scheduleUpdate(runtime),
        checkpoint: () => this.persistNow(runtime),
        signal: runtime.postProcessing.signal
      })
      // Cancelled or quit after the last tool ran: not completed, whatever it got to.
      runtime.postProcessing.signal.throwIfAborted()
    } finally {
      runtime.postProcessing = undefined
    }
  }

  /** Ends the download in an error. What it has downloaded stays for a resume, unless
   * `discard`: bytes that are no use any more. */
  private failDownload(
    runtime: DownloadRuntime,
    message: string,
    discard = false,
    cause: unknown = message
  ): void {
    if (runtime.state.status !== 'downloading') return
    this.pausedInSession.delete(runtime.state.id)
    runtime.state.status = 'error'
    runtime.state.error = message
    runtime.state.resumable = !discard
    // Switched off by the user, who needs no telling; the download's error still says so.
    if (message !== USENET_OFF) {
      reportFailure('transfer', cause)
      this.notify(
        tMain('notifications.downloadFailedTitle'),
        tMain('notifications.downloadFailedBody', {
          fileName: runtime.state.fileName,
          reason: describeError(message)
        })
      )
    }
    this.stopRun(runtime)
  }

  /** The server keeps refusing requests over this network: it stops being used until the user
   * switches it off and on, it reconnects, or the download is resumed. */
  private failNetwork(runtime: DownloadRuntime, network: DownloadNetwork, cause: unknown): void {
    const newlyFailed = network.status !== 'failed'
    network.status = 'failed'
    network.error = cause instanceof Error ? cause.message : String(cause)
    // If this was the last usable network, reconcile reports the download's terminal outcome.
    if (newlyFailed && runtime.state.networks.some((n) => n.enabled && n.status !== 'failed'))
      reportFailure('network', cause)
    this.reconcile(runtime, cause)
  }

  /**
   * Brings the download's networks up to date with the computer's, and each network's streams in
   * line with what it can do now. Runs every tick and whenever something changes — a network
   * came or went, the user switched one, one stopped getting through — and is safe to run any
   * time.
   *
   * Networks: every one on the computer is listed; one that turns up mid-download starts off,
   * for the user to switch on. A network the download never used is dropped once it goes.
   *
   * Streams, while the download runs, are the transfer's (see HttpTransfer.reconcile).
   */
  private reconcile(runtime: DownloadRuntime, lastNetworkFailure?: unknown): void {
    const { state } = runtime
    const present = this.networks.current
    // Until the monitor has looked, nothing is known to be gone.
    const known = present !== null
    if (known) {
      if (state.kind === 'http' || state.kind === 'nzb') {
        state.networks = state.networks.filter(
          (network) =>
            network.enabled ||
            network.bytesDownloaded > 0 ||
            present.some((iface) => iface.id === network.id) ||
            state.streams.some((stream) => stream.interfaceId === network.id)
        )
      } else if (state.kind === 'telegram') {
        state.networks = state.networks.filter(
          (network) =>
            network.enabled ||
            network.bytesDownloaded > 0 ||
            present.some((iface) => iface.id === network.id) ||
            state.readers.some((reader) => reader.interfaceId === network.id)
        )
      } else {
        state.networks = state.networks.filter(
          (network) =>
            network.enabled ||
            network.bytesDownloaded > 0 ||
            network.bytesUploaded > 0 ||
            present.some((iface) => iface.id === network.id) ||
            state.peers.some((peer) => peer.interfaceId === network.id)
        )
      }
      for (const iface of present) {
        if (!state.networks.some((network) => network.id === iface.id)) {
          if (state.kind === 'http' || state.kind === 'nzb') {
            state.networks.push(newHttpNetwork(iface, false))
          } else if (state.kind === 'telegram') {
            state.networks.push(newTelegramNetwork(iface, false))
          } else state.networks.push(newTorrentNetwork(iface, false))
        }
      }
    }

    for (const network of state.networks) {
      const iface = this.networks.find(network.id)
      if (iface) {
        network.label = iface.displayName
        network.kind = iface.kind
      }
      const status: NetworkStatus = !network.enabled
        ? 'off'
        : !iface && known
          ? 'offline'
          : this.limits.limitReached(network.id)
            ? 'limit'
            : network.status === 'off' || network.status === 'offline' || network.status === 'limit'
              ? 'on'
              : network.status
      if (status !== network.status) {
        if (status === 'offline' && network.status === 'on' && state.status === 'downloading') {
          reportFailure('network', 'Network unreachable')
        }
        network.status = status
        network.error = undefined
      }
    }
    if (state.status !== 'downloading' || runtime.stop.signal.aborted) return
    if (!this.scheduleAllowsDownloads()) {
      void this.pause(state.id, true).catch((error) =>
        console.error('[plexo] schedule cutoff', error)
      )
      return
    }

    const enabled = state.networks.filter((network) => network.enabled)
    if (enabled.length > 0 && enabled.every((network) => network.status === 'failed')) {
      this.failDownload(
        runtime,
        enabled[0].error ?? 'No network could reach the server',
        false,
        lastNetworkFailure
      )
      return
    }

    runtime.transfer.reconcile()
  }

  private notify(title: string, body: string, downloadId?: string): void {
    if (testKnobs.userDataDir || !Notification.isSupported()) return
    try {
      const notification = new Notification({ title, body })
      notification.on('click', () => {
        const showWindow = (): void => {
          const window = this.getWindow()
          if (window && !window.isDestroyed()) {
            if (window.isMinimized()) window.restore()
            window.show()
            window.focus()
          }
        }
        if (downloadId) {
          void this.reveal(downloadId).then((revealed) => {
            if (!revealed) showWindow()
          })
        } else {
          showWindow()
        }
      })
      notification.show()
    } catch {
      // Best-effort notification
    }
  }

  private updateTaskbarProgress(): void {
    if (testKnobs.userDataDir) return
    const window = this.getWindow()
    if (!window || window.isDestroyed()) return

    const states: TaskbarDownload[] = []
    for (const runtime of this.runtimes.values()) {
      if (runtime.state.status === 'downloading') {
        states.push(runtime.state)
      } else if (runtime.state.status === 'paused' && this.pausedInSession.has(runtime.state.id)) {
        states.push(runtime.state)
      }
    }

    const { progress, mode } = taskbarProgress(states)
    if (mode === 'indeterminate') {
      window.setProgressBar(2, { mode: 'indeterminate' })
    } else if (mode === 'none' || progress < 0) {
      window.setProgressBar(-1, { mode: 'none' })
    } else {
      window.setProgressBar(progress, { mode })
    }
  }

  private scheduleUpdate(runtime: DownloadRuntime): void {
    if (runtime.pushScheduled) return
    runtime.pushScheduled = true
    setTimeout(() => {
      runtime.pushScheduled = false
      this.pushUpdate(runtime)
    }, UI_UPDATE_MS)
  }

  private pushUpdate(runtime: DownloadRuntime, persist = true): void {
    this.keepAwake()
    // A removed download can still be winding down (workers finishing, cleanup). Its updates
    // would put it back on screen after the renderer has already moved on.
    if (this.runtimes.get(runtime.state.id) !== runtime) return
    if (persist) this.schedulePersistence(runtime)
    const window = this.getWindow()
    if (!window || window.isDestroyed()) return
    if (runtime.state.status === 'paused' || runtime.state.status === 'cancelled') {
      clearSpeeds(runtime.state)
    }
    this.updateTaskbarProgress()
    window.webContents.send(IpcChannels.downloadUpdated, this.takeUpdate(runtime))
  }

  /** What the window hasn't been sent yet: the download's state, and the work units that moved. */
  private takeUpdate(runtime: DownloadRuntime): DownloadUpdate {
    if (runtime.kind === 'http') {
      const changed = this.changedUnits(runtime, runtime.blocks)
      const { blocks: omittedBlocks, ...state } = runtime.state
      void omittedBlocks
      return structuredClone({ seq: ++runtime.sentUpdates, state, blocks: changed })
    }
    if (runtime.kind === 'telegram') {
      const changed = this.changedUnits(runtime, runtime.blocks)
      const { blocks: omittedBlocks, ...state } = runtime.state
      void omittedBlocks
      return structuredClone({ seq: ++runtime.sentUpdates, state, blocks: changed })
    }
    if (runtime.kind === 'nzb') {
      const changed = this.changedUnits(runtime, runtime.blocks)
      const { blocks: omittedBlocks, ...state } = runtime.state
      void omittedBlocks
      return structuredClone({ seq: ++runtime.sentUpdates, state, blocks: changed })
    }
    const changed = this.changedUnits(runtime, runtime.pieces)
    const { pieces: omittedPieces, ...state } = runtime.state
    void omittedPieces
    return structuredClone({ seq: ++runtime.sentUpdates, state, pieces: changed })
  }

  private changedUnits<T extends DownloadUnitState>(runtime: DownloadRuntime, units: T[]): T[] {
    const sent = runtime.sentUnits
    const changed: T[] = []
    for (const unit of units) {
      const last = sent[unit.index]
      if (
        last?.status === unit.status &&
        last.interfaceId === unit.interfaceId &&
        last.bytesDownloaded === unit.bytesDownloaded &&
        last.provisionalBytes === (unit.kind === 'torrent' ? unit.provisionalBytes : undefined)
      ) {
        continue
      }
      sent[unit.index] = {
        status: unit.status,
        interfaceId: unit.interfaceId,
        bytesDownloaded: unit.bytesDownloaded,
        provisionalBytes: unit.kind === 'torrent' ? unit.provisionalBytes : undefined
      }
      changed.push(unit)
    }
    return changed
  }

  private schedulePersistence(runtime: DownloadRuntime): void {
    if (this.suspending || runtime.removed || runtime.persistenceTimer || runtime.checkpointQueued)
      return
    runtime.persistenceTimer = setTimeout(() => {
      runtime.persistenceTimer = undefined
      // One running and one waiting at most, however slow the disk: the waiting one takes the
      // state when its turn comes, so nothing scheduled meanwhile is lost.
      runtime.checkpointQueued = true
      void this.persistNow(runtime, false, true)
    }, CHECKPOINT_INTERVAL_MS)
  }

  private persistNow(
    runtime: DownloadRuntime,
    required = false,
    routineCheckpoint = false
  ): Promise<void> {
    if (runtime.removed) return runtime.persistenceChain
    if (runtime.persistenceTimer) {
      clearTimeout(runtime.persistenceTimer)
      runtime.persistenceTimer = undefined
    }

    const operation = runtime.persistenceChain
      .catch(() => {})
      .then(async () => {
        // An explicit save can run ahead of a queued routine checkpoint. Only that
        // checkpoint owns the flag; other saves must leave its place reserved.
        if (routineCheckpoint) runtime.checkpointQueued = false
        if (runtime.removed) return
        const dir = this.downloadDir(runtime.state.id)
        const path = this.manifestPath(runtime.state.id)
        const temporaryPath = `${path}.tmp`
        let state: PersistedState
        let missing: number[] | undefined
        if (runtime.kind === 'http') {
          const { blocks: omittedBlocks, streams: omittedStreams, ...rest } = runtime.state
          void omittedBlocks
          void omittedStreams
          state = rest
        } else if (runtime.kind === 'telegram') {
          const { blocks: omittedBlocks, readers: omittedReaders, ...rest } = runtime.state
          void omittedBlocks
          void omittedReaders
          state = rest
        } else if (runtime.kind === 'nzb') {
          const { blocks, streams: omittedStreams, ...rest } = runtime.state
          void omittedStreams
          state = rest
          missing = blocks.filter((block) => block.status === 'missing').map((block) => block.index)
        } else {
          const { pieces: omittedPieces, peers: omittedPeers, ...rest } = runtime.state
          void omittedPieces
          void omittedPeers
          state = rest
        }
        const persisted: PersistedDownload = {
          version: 7,
          savedAt: Date.now(),
          state: structuredClone(state),
          ...saveBlocks(unitsOf(runtime)),
          ...(missing?.length && { missing }),
          partialPath: runtime.file.path,
          publicationPath: runtime.publicationPath,
          publicationIdentity: runtime.publicationIdentity,
          ...savedRequest(runtime),
          customTrackers: runtime.kind === 'torrent' ? runtime.customTrackers : undefined
        }
        if (['downloading', 'paused', 'queued'].includes(runtime.state.status)) {
          await runtime.file.sync()
        }
        await ensureDirectory(dir)
        // Flushed before it takes the manifest's place: see writeDurably.
        await writeDurably(temporaryPath, JSON.stringify(persisted))
        await renameWithRetry(temporaryPath, path)
      })
    runtime.persistenceChain = operation.then(
      () => {
        runtime.checkpointFailed = false
      },
      (error) => {
        // Best-effort checkpoints can keep failing every tick. Report the first until a write
        // succeeds. A required write rejects to the publication owner, which reports it there.
        if (!required && !runtime.checkpointFailed) reportFailure('checkpoint', error)
        runtime.checkpointFailed = true
      }
    )
    return required ? operation : runtime.persistenceChain
  }

  private async removePersistedDownload(
    runtime: DownloadRuntime,
    discardPartial = true
  ): Promise<void> {
    runtime.removed = true
    if (runtime.persistenceTimer) clearTimeout(runtime.persistenceTimer)
    await runtime.persistenceChain.catch(() => {})
    // A finished download is the user's now: only what's left of it goes.
    if (discardPartial) {
      const file = runtime.file
      await (runtime.state.status === 'completed' ? file.discardLeftover() : file.discard()).catch(
        () => {}
      )
    }
    await rm(this.downloadDir(runtime.state.id), { recursive: true, force: true })
  }
}
