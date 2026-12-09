import { stat, statfs } from 'node:fs/promises'
import {
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  powerMonitor,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent
} from 'electron'
import { reportFailure, reportingAvailability, setReporting } from '../reporting'
import { IpcChannels } from '../../shared/ipc-channels'
import type { IpcContract } from '../../shared/ipc-contract'
import {
  DEFAULT_SLOW_MODE_SPEED,
  DOWNLOADS_AT_ONCE,
  type AppSettings,
  type InitialState,
  type ProxyConfig,
  type ThemeSource
} from '../../shared/types'
import { DownloadManager } from '../download/downloadManager'
import { getDefaultDownloadsDir, getHomeDir } from '../download/paths'
import { listHistory } from '../download/history'
import { probeUrl } from '../download/probe'
import { FakeTelegramService } from '../telegram/fake'
import { TelegramService, type TelegramServiceApi } from '../telegram/service'
import { testUsenetServer } from '../download/nzb/nntp'
import {
  loadUsenetServer,
  saveUsenetBackup,
  saveUsenetServer,
  serverFromInput,
  viewOf
} from '../download/nzb/usenetServer'
import { onMagnetCheckStatus } from '../download/torrent/metadata'
import { testKnobs } from '../testKnobs'
import { deviceBindingSupported } from '../network/deviceBinding'
import { pendingLink, pendingLinks, releaseLink } from '../openLinks'
import { NetworkMonitor } from '../network/interfaces'
import {
  canSealPasswords,
  carryOverNetworkPreferences,
  loadSettings,
  networkPreferencesForWindow,
  saveSettings,
  telegramProxyForWindow
} from '../settings'
import {
  checkForUpdates,
  downloadUpdate,
  restartToUpdate,
  setAutoUpdate,
  updateState
} from '../updater'

/** Each network's saved proxy, password unsealed — what a Telegram reader connects through. */
function proxiesOf(settings: AppSettings): Record<string, ProxyConfig> {
  return Object.fromEntries(
    Object.entries(settings.networkPreferences ?? {})
      .filter(([, preference]) => preference.proxy)
      .map(([id, preference]) => [id, preference.proxy!])
  )
}

async function openNetworkSettings(): Promise<void> {
  if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:network-status')
  } else if (process.platform === 'darwin') {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.network')
  } else if (process.platform === 'linux') {
    try {
      const { exec } = await import('node:child_process')
      exec('gnome-control-center network || nm-connection-editor || true')
    } catch {
      // Best-effort
    }
  }
}

/** Typed wrapper around ipcMain.handle — the channel name picks its args/result shape out of
 * IpcContract, so a handler here that doesn't match what plexoApi (preload) actually calls is a
 * compile error instead of a silent runtime mismatch. */
function handle<K extends keyof IpcContract>(
  channel: K,
  listener: (
    event: IpcMainInvokeEvent,
    ...args: IpcContract[K]['args']
  ) => IpcContract[K]['result'] | Promise<IpcContract[K]['result']>
): void {
  ipcMain.handle(IpcChannels[channel], async (event, ...args: IpcContract[K]['args']) => {
    try {
      return await listener(event, ...args)
    } catch (error) {
      reportFailure(channel, error)
      throw error
    }
  })
}

const DESTINATION_CHECK_MS = 300

async function freeSpace(dir: string): Promise<number | null> {
  try {
    const stats = await statfs(dir)
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

export function registerIpcHandlers(getWindow: () => BrowserWindow | null): DownloadManager {
  // The main process keeps the network list, for downloads and the window alike.
  const networks = new NetworkMonitor(async (list) => {
    // First, so no connection opens without a proxy saved under the network's old id.
    try {
      if (await carryOverNetworkPreferences(list)) await manager.applySettings(await loadSettings())
    } catch (error) {
      reportFailure('preferences', error)
      console.error('[plexo] carrying network settings over failed', error)
    }
    manager.networksChanged()
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send(IpcChannels.networksChanged, list)
  })
  // Telegram (Saved Messages): its sign-in state changes push to the window, and a stored
  // session reconnects in the background at startup.
  const telegram: TelegramServiceApi = testKnobs.telegramFake
    ? new FakeTelegramService()
    : new TelegramService()
  telegram.onChange = (state) => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      window.webContents.send(IpcChannels.telegramAuthChanged, state)
    }
  }
  // The saved proxy is set before the stored session reconnects — openWithSession reads it — so
  // the first connection at launch already goes through it.
  void loadSettings()
    .then((settings) => {
      telegram.setProxy(settings.telegramProxy, proxiesOf(settings))
      telegram.setNetworks(networks)
    })
    .catch((error) => reportFailure('telegram', error))
    .then(() => telegram.restore())
    .catch((error) => {
      reportFailure('telegram', error)
      console.error('[plexo] telegram restore', error)
    })
  const manager = new DownloadManager(getWindow, networks, telegram)
  // Waking from sleep, the networks may have changed without a poll in between to see it.
  powerMonitor.on('resume', () => {
    manager.systemResumed()
    void networks.refresh()
  })

  handle('listInterfaces', () => networks.refresh())

  // Started now so it has settled before the first download needs it.
  const bindingSupport = deviceBindingSupported()
  handle('deviceBindingSupported', async () => bindingSupport)

  // The app only ever assigns 'light'/'dark' to nativeTheme.themeSource (main/index.ts's startup
  // call to loadThemeSource() never resolves to 'system') — narrow Electron's wider type here
  // rather than widening our own ThemeSource just to match it.
  const currentThemeSource = (): ThemeSource =>
    nativeTheme.themeSource === 'dark' ? 'dark' : 'light'

  let privacyRevision = 0
  handle('updateSettings', async (_event, patch) => {
    // The one setting main also applies — before saving, so a failed write still switches the
    // window to the theme the toggle now shows.
    if (patch?.themeSource === 'light' || patch?.themeSource === 'dark') {
      nativeTheme.themeSource = patch.themeSource
    }
    const choice = patch?.v1ErrorReporting
    const revision = typeof choice === 'boolean' ? ++privacyRevision : undefined
    if (choice === false) void setReporting(false)
    await saveSettings(patch)
    if (revision === privacyRevision && choice === true) await setReporting(true)
    if (revision !== undefined && Object.keys(patch).length === 1) return
    // Read back rather than taken from the patch: what was saved is what passed the checks.
    const settings = await loadSettings()
    await manager.applySettings(settings)
    // A proxy change reaches Telegram as a whole: sign-in, listing and downloads all rebuild
    // their connections through it (see TelegramService.setProxy).
    telegram.setProxy(settings.telegramProxy, proxiesOf(settings))
  })

  // Answered via sendSync from the preload, which blocks the page until returnValue is set — so a
  // throw here must still reply (with no saved values) rather than leave the window never showing.
  ipcMain.on(IpcChannels.getInitialState, async (event) => {
    try {
      const settings = await loadSettings()
      const { destinationDir, defaultDestinationDir } = settings
      const effectiveDir = defaultDestinationDir ?? destinationDir
      // Capped: a folder on a dropped network share can take many seconds to answer, and launch
      // waits on this reply — past the cap it's treated as gone and Downloads is used instead.
      const destinationExists =
        effectiveDir !== undefined &&
        (await Promise.race([
          stat(effectiveDir).then(
            (stats) => stats.isDirectory(),
            () => false
          ),
          new Promise<boolean>((resolve) => setTimeout(resolve, DESTINATION_CHECK_MS, false))
        ]))
      event.returnValue = {
        v1ErrorReporting: settings.v1ErrorReporting,
        reportingAvailability: reportingAvailability(),
        downloadSchedule: settings.downloadSchedule,
        homeDir: getHomeDir(),
        downloadsDir: getDefaultDownloadsDir(),
        themeSource: currentThemeSource(),
        // Proxy passwords stay in the main process: the window only learns there is one.
        networkPreferences: networkPreferencesForWindow(settings.networkPreferences ?? {}),
        downloadsAtOnce: settings.downloadsAtOnce ?? DOWNLOADS_AT_ONCE.default,
        speedLimit: settings.speedLimit,
        slowMode: settings.slowMode ?? false,
        slowModeSpeed: settings.slowModeSpeed ?? DEFAULT_SLOW_MODE_SPEED,
        speedUnit: settings.speedUnit ?? 'bytes',
        destinationDir: destinationExists ? effectiveDir : undefined,
        defaultDestinationDir: settings.defaultDestinationDir,
        ...(!canSealPasswords() && { noKeychain: true }),
        ...(settings.telegramProxy && {
          telegramProxy: telegramProxyForWindow(settings.telegramProxy)
        })
      } satisfies InitialState
    } catch (error) {
      console.error('[plexo] failed to read initial state', error)
      // No getPath() here — it may be what threw. An empty destination just keeps Start disabled.
      event.returnValue = {
        reportingAvailability: 'unconfigured',
        homeDir: '',
        downloadsDir: '',
        themeSource: currentThemeSource(),
        networkPreferences: {},
        downloadsAtOnce: DOWNLOADS_AT_ONCE.default,
        slowMode: false,
        slowModeSpeed: DEFAULT_SLOW_MODE_SPEED,
        speedUnit: 'bytes'
      } satisfies InitialState
    }
  })

  handle('openNetworkSettings', async () => {
    await openNetworkSettings()
  })

  handle('probeUrl', async (_event, url) => probeUrl(url))
  onMagnetCheckStatus((status) => {
    const window = getWindow()
    if (window && !window.isDestroyed())
      window.webContents.send(IpcChannels.magnetCheckStatus, status)
  })

  handle('chooseDestinationFolder', async (_event, defaultPath) => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  handle('chooseDownloadFile', async () => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [
        { name: 'Torrent or NZB', extensions: ['torrent', 'nzb'] },
        { name: 'Torrent', extensions: ['torrent'] },
        { name: 'NZB', extensions: ['nzb'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  handle('pendingLinks', async () => pendingLinks())
  handle('resumeFromLink', async (_event, linkId, downloadId) => {
    const link = pendingLink(linkId)
    if (link?.probe?.kind !== 'http') throw new Error('That download is no longer waiting.')
    await manager.relink(downloadId, link.probe.finalUrl, {
      probe: link.probe,
      browser: link.browser
    })
    releaseLink(linkId)
  })
  handle('dismissLink', async (_event, id) => releaseLink(id))

  handle('readClipboardText', async () => clipboard.readText())

  handle('revealDownload', async (_event, id) => manager.reveal(id))

  handle('openDownload', async (_event, id) => manager.open(id))

  // The browser's sign-in is attached here, so it never passes through the window.
  handle('startDownload', async (_event, request, linkId) => {
    const browser = linkId === undefined ? undefined : pendingLink(linkId)?.browser
    const id = await manager.start(
      browser && request.kind === 'http' ? { ...request, browser } : request
    )
    if (linkId !== undefined) releaseLink(linkId)
    return id
  })

  handle('listDownloads', async () => manager.listDownloads())

  handle('listHistory', async () => listHistory())

  handle('clearHistory', async () => manager.clearHistory())

  handle('networkUsage', async () => manager.limits.usedByPeriod())
  handle('resetNetworkUsage', async (_event, id) => manager.resetNetworkUsage(id))

  handle('freeSpace', async (_event, dir) => freeSpace(dir))

  handle('torrentFiles', async (_event, id) => manager.torrentFiles(id))
  handle('chooseTorrentFiles', async (_event, id, selected) =>
    manager.chooseTorrentFiles(id, selected)
  )
  handle('torrentTrackers', async (_event, id) => manager.torrentTrackers(id))
  handle('addTorrentTrackers', async (_event, id, trackers) => {
    if (!Array.isArray(trackers) || trackers.some((t) => typeof t !== 'string')) {
      throw new Error("That doesn't look like a tracker link")
    }
    return manager.addTorrentTrackers(id, trackers)
  })

  handle('pauseDownload', async (_event, id) => {
    await manager.pause(id)
  })

  handle('resumeDownload', async (_event, id) => {
    manager.resume(id)
  })

  handle('startNext', async (_event, id) => manager.startNext(id))

  handle('moveInQueue', async (_event, id, by) => manager.moveInQueue(id, by))

  handle('relinkDownload', async (_event, id, url, options) =>
    manager.relink(id, url, options?.force === true ? { force: true } : undefined)
  )

  handle('setDownloadNetwork', async (_event, id, networkId, enabled) => {
    await manager.setNetworkEnabled(id, networkId, enabled)
  })

  handle('cancelDownload', async (_event, id) => manager.cancel(id))

  handle('removeDownload', async (_event, id, options) =>
    manager.remove(id, options?.trashFile === true)
  )

  handle('usenetServer', async () => {
    const server = await loadUsenetServer()
    return server && viewOf(server)
  })
  handle('saveUsenetServer', async (_event, input) => {
    const server = await saveUsenetServer(input)
    manager.usenetSwitched(server.enabled)
    return server
  })
  handle('saveUsenetBackup', async (_event, input) => saveUsenetBackup(input))
  // Over a network a download would use, with its proxy (see testUsenetServer).
  handle('testUsenetServer', async (_event, input, backup) => {
    const server = await serverFromInput(input, backup === true)
    const preferences = (await loadSettings()).networkPreferences ?? {}
    return testUsenetServer(server, await networks.refresh(), preferences)
  })

  handle('updateState', () => updateState())
  handle('downloadUpdate', () => downloadUpdate())
  handle('restartToUpdate', () => restartToUpdate())
  handle('checkForUpdates', () => checkForUpdates())
  handle('setAutoUpdate', (_event, on) => setAutoUpdate(on === true))

  handle('telegramState', () => telegram.authState())
  handle('telegramStartLogin', async (_event, credentials) => {
    await telegram.startLogin(credentials)
  })
  handle('telegramStartQrLogin', async () => {
    await telegram.startQrLogin()
  })
  handle('telegramSubmitCode', async (_event, code) => {
    await telegram.submitCode(code)
  })
  handle('telegramSubmitPassword', async (_event, password) => {
    await telegram.submitPassword(password)
  })
  handle('telegramLogout', async () => {
    await telegram.logout()
  })
  handle('telegramListMedia', async (_event, offsetId, limit) => {
    return telegram.listMediaPage(offsetId, limit)
  })
  handle('telegramProxyState', async () => {
    return telegramProxyForWindow((await loadSettings()).telegramProxy)
  })

  return manager
}
