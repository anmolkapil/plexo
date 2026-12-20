import type {
  AppSettings,
  DownloadUpdate,
  FinishedDownload,
  NetworkInterfaceInfo,
  PendingLink,
  ProbeResult,
  StartDownloadRequest,
  SequentialBatchRequest,
  SequentialBatchState,
  TelegramAuthState,
  TelegramCredentials,
  TelegramMediaPage,
  TorrentFileEntry,
  TorrentTrackersResult,
  UpdateState,
  UsenetServer,
  UsenetServerInput
} from './types'

/** The request/response half of the IPC surface (every IpcChannels entry except the
 * main->renderer push events, downloadUpdated, networksChanged, magnetCheckStatus, historyChanged,
 * linkReceived and updateStateChanged) — one source of truth for
 * both plexoApi (preload) and registerIpcHandlers (main), so a signature drift between the two
 * is a compile error instead of a runtime one. */
export interface IpcContract {
  listInterfaces: { args: []; result: NetworkInterfaceInfo[] }
  deviceBindingSupported: { args: []; result: boolean }
  openNetworkSettings: { args: []; result: void }
  updateSettings: { args: [patch: AppSettings]; result: void }
  probeUrl: { args: [url: string]; result: ProbeResult }
  chooseDestinationFolder: { args: [defaultPath: string]; result: string | null }
  /** A .torrent or .nzb file to download from, picked in the OS's dialog. */
  chooseDownloadFile: { args: []; result: string | null }
  readClipboardText: { args: []; result: string }
  /** Shows a download's file in its folder, by the download's own path. False when nothing is
   * there any more: history is re-sent, with it marked missing. */
  revealDownload: { args: [id: string]; result: boolean }
  /** Opens a download's file (a torrent's folder) with the OS default. False when it's gone or
   * nothing could open it. */
  openDownload: { args: [id: string]; result: boolean }
  /** `linkId`: the PendingLink whose browser sign-in it starts with. */
  startDownload: { args: [request: StartDownloadRequest, linkId?: string]; result: string }
  /** Every download, oldest first, each as a snapshot. */
  startSequentialBatch: { args: [request: SequentialBatchRequest]; result: void }
  sequentialBatchState: { args: []; result: SequentialBatchState | null }
  retrySequentialBatch: { args: []; result: void }
  cancelSequentialBatch: { args: []; result: void }
  listDownloads: { args: []; result: DownloadUpdate[] }
  /** Finished downloads, newest first. One is forgotten with removeDownload. */
  listHistory: { args: []; result: FinishedDownload[] }
  /** Forgets every finished download; their files stay. */
  clearHistory: { args: []; result: void }
  /** Bytes each network has received in its selected calendar period, by id (see NetworkPreference.dataLimit). */
  networkUsage: { args: []; result: Record<string, number> }
  resetNetworkUsage: { args: [id: string]; result: void }
  /** Bytes free on the drive holding `dir`; null when it can't be told. */
  freeSpace: { args: [dir: string]; result: number | null }
  /** A torrent download's files, in the torrent's order; empty for any other download. */
  torrentFiles: { args: [id: string]; result: TorrentFileEntry[] }
  /** Which of a torrent download's files to fetch, by index, as it runs or not. Refused for one
   * already downloaded, or with no room on disk for what's added. */
  chooseTorrentFiles: { args: [id: string, selected: number[]]; result: void }
  /** The trackers for a torrent download: default trackers from the metadata, and custom ones added. */
  torrentTrackers: { args: [id: string]; result: TorrentTrackersResult }
  /** Adds custom trackers to a torrent download. */
  addTorrentTrackers: { args: [id: string, trackers: string[]]; result: TorrentTrackersResult }
  pauseDownload: { args: [id: string]; result: void }
  resumeDownload: { args: [id: string]; result: void }
  /** Moves a queued download to the front of the queue, to start when a place is free. */
  startNext: { args: [id: string]; result: void }
  /** Moves a queued download one place earlier (-1) or later (1) in the queue. */
  moveInQueue: { args: [id: string, by: -1 | 1]; result: void }
  /** A fresh link to the same file, for a download whose link stopped working; it resumes.
   * `force`: skip disk byte verification, adopt the new link's validators, and rewind boundary blocks. */
  relinkDownload: { args: [id: string, url: string, options?: { force?: boolean }]; result: void }
  setDownloadNetwork: { args: [id: string, networkId: string, enabled: boolean]; result: void }
  cancelDownload: { args: [id: string]; result: void }
  /** Removes a download, cancelling one under way. A finished one's file stays, unless
   * `trashFile`: then it goes to the Trash. */
  removeDownload: { args: [id: string, options?: { trashFile?: boolean }]; result: void }
  updateState: { args: []; result: UpdateState }
  /** Downloads the update found while automatic updates are off. */
  downloadUpdate: { args: []; result: void }
  /** Installs a downloaded update by restarting Plexo. */
  restartToUpdate: { args: []; result: void }
  /** Answers with a dialog even when there's nothing new. */
  checkForUpdates: { args: []; result: void }
  setAutoUpdate: { args: [on: boolean]; result: void }
  /** Oldest first: every link not yet started or dismissed. */
  pendingLinks: { args: []; result: PendingLink[] }
  /** Resumes the failed download a link was matched to, from that link (see relinkDownload). */
  resumeFromLink: { args: [linkId: string, downloadId: string]; result: void }
  /** Forgets the sign-in of a link that won't be started. */
  dismissLink: { args: [id: string]; result: void }
  /** Where Telegram sign-in stands (see TelegramAuthState). */
  telegramState: { args: []; result: TelegramAuthState }
  /** Connects with the user's own credentials and sends a login code to `credentials.phone`. */
  telegramStartLogin: { args: [credentials: TelegramCredentials]; result: void }
  /** Starts a QR sign-in: the dialog gets rotating login tokens to render, until scanned. */
  telegramStartQrLogin: { args: []; result: void }
  /** Accepts the login code Telegram sent. Stays awaiting when it was wrong. */
  telegramSubmitCode: { args: [code: string]; result: void }
  /** Accepts the two-step-verification password. Stays awaiting when it was wrong. */
  telegramSubmitPassword: { args: [password: string]; result: void }
  /** Signs out and forgets the session. */
  telegramLogout: { args: []; result: void }
  /** One page of Saved Messages media, `offsetId` messages back (unset: the newest). */
  telegramListMedia: { args: [offsetId?: number, limit?: number]; result: TelegramMediaPage }
  /** The news server NZB downloads come from; null until one is set up. */
  usenetServer: { args: []; result: UsenetServer | null }
  saveUsenetServer: { args: [server: UsenetServerInput]; result: UsenetServer }
  /** Sets the backup server for articles the news server doesn't have; null removes it. */
  saveUsenetBackup: { args: [server: UsenetServerInput | null]; result: UsenetServer }
  /** Connects and signs in, over the computer's default route; throws what went wrong. */
  testUsenetServer: { args: [server: UsenetServerInput, backup?: boolean]; result: void }
}
