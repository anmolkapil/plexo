import { rm, rmdir } from 'node:fs/promises'
import type { DownloadState, FinishedDownload } from '../../shared/types'
import { ownedTorrentFiles } from './torrent/ownedFiles'

/** Permanently delete only a torrent's (or an NZB's) own files; never remove unrelated files
 * added to its folder. */
export async function deleteDownload(
  download: DownloadState | FinishedDownload,
  ownedFiles?: readonly string[]
): Promise<void> {
  if (download.kind === 'http' || (download.kind === 'torrent' && !download.folder)) {
    await rm(download.destinationPath, { force: true })
    return
  }
  const files = ownedFiles ?? ('downloadedFiles' in download ? download.downloadedFiles : undefined)
  if (!files?.length) {
    throw new Error(
      'Plexo can’t identify this download’s files. Remove it from the list or manage its files in your file browser.'
    )
  }
  const { targets, folders } = await ownedTorrentFiles(download.destinationPath, files)
  for (const target of targets) await rm(target, { force: true })
  for (const folder of folders) await rmdir(folder).catch(() => {})
}
