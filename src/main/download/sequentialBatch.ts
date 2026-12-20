import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'
import { categoryDirectory, downloadCategory } from '../../shared/downloadCategories'
import { scheduleWindow } from '../../shared/downloadSchedule'
import { loadSettings } from '../settings'
import type { ProbeResult } from '../../shared/types'
import { IpcChannels } from '../../shared/ipc-channels'
import type {
  DownloadStatus,
  SequentialBatchRequest,
  SequentialBatchState
} from '../../shared/types'
import { updateJson } from '../jsonFile'
import { findInHistory } from './history'
import { probeUrl } from './probe'
import type { DownloadManager } from './downloadManager'

export class SequentialBatch {
  private state: SequentialBatchState | null = null
  private readonly path = join(app.getPath('userData'), 'sequential-batch.json')
  private readonly loaded: Promise<void>
  private operations: Promise<void> = Promise.resolve()
  private generation = 0
  private scheduleTimer?: NodeJS.Timeout

  constructor(
    private manager: DownloadManager,
    private getWindow: () => BrowserWindow | null
  ) {
    this.loaded = this.restore()
    void this.loaded.catch((error) => console.error('[plexo] batch restore failed', error))
    manager.onBatchDownloadUpdate = (id, status, error) => {
      void this.enqueue(async () => {
        if (this.state?.currentId !== id) return
        if (status === 'completed') await this.advance()
        else if (status === 'error' || status === 'cancelled') {
          await this.markDownloadError(status, error)
        } else if (
          (status === 'downloading' || status === 'queued') &&
          this.state.phase === 'error'
        ) {
          this.state.phase = 'waiting'
          delete this.state.error
          await this.save()
        }
      }).catch((err) => console.error('[plexo] batch update failed', err))
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operations.then(async () => {
      await this.loaded
      return operation()
    })
    this.operations = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private async restore(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null) return
    if (!parsed || typeof parsed !== 'object' || !('request' in parsed) || !('phase' in parsed)) {
      throw new Error('The saved sequential batch is invalid; its file was preserved.')
    }
    this.state = parsed as SequentialBatchState
    if (this.state.phase === 'scheduled') {
      this.startCurrent()
      return
    }
    if (this.state.phase === 'starting') {
      this.state.phase = 'error'
      this.state.error =
        'Plexo stopped while starting this link. Check downloads before retrying to avoid a duplicate.'
      await this.save()
      return
    }
    if (this.state.currentId) {
      const downloads = await this.manager.listDownloads()
      const current = downloads.find((item) => item.state.id === this.state?.currentId)
      if (
        current?.state.status === 'completed' ||
        (!current && (await findInHistory(this.state.currentId)))
      ) {
        await this.advance()
      } else if (!current) {
        this.state.phase = 'error'
        this.state.error =
          'The current download could not be found. Check downloads before retrying.'
        await this.save()
      } else if (current.state.status === 'error' || current.state.status === 'cancelled') {
        await this.markDownloadError(current.state.status, current.state.error)
      } else if (
        (current.state.status === 'downloading' || current.state.status === 'queued') &&
        this.state.phase === 'error'
      ) {
        this.state.phase = 'waiting'
        delete this.state.error
        await this.save()
      }
    }
  }

  private async save(): Promise<void> {
    const snapshot = structuredClone(this.state)
    await updateJson(this.path, () => snapshot)
    const window = this.getWindow()
    if (window && !window.isDestroyed())
      window.webContents.send(IpcChannels.sequentialBatchChanged, snapshot)
  }

  async getState(): Promise<SequentialBatchState | null> {
    return this.enqueue(async () => structuredClone(this.state))
  }

  async start(request: SequentialBatchRequest): Promise<void> {
    return this.enqueue(async () => {
      if (this.state)
        throw new Error(
          'A sequential batch is already in progress. Resolve it before starting another.'
        )
      if (
        !request ||
        !Array.isArray(request.urls) ||
        !request.urls.length ||
        !request.urls.every((url) => typeof url === 'string' && url.trim()) ||
        typeof request.destinationDir !== 'string' ||
        !request.destinationDir ||
        typeof request.categorizeDownloads !== 'boolean' ||
        !Array.isArray(request.interfaceIds) ||
        !request.interfaceIds.length ||
        !request.interfaceIds.every((id) => typeof id === 'string' && id) ||
        !(
          request.streamsChoice === 'auto' ||
          (Number.isInteger(request.streamsChoice) && Number(request.streamsChoice) > 0)
        )
      )
        throw new Error('Invalid sequential batch options.')
      this.state = { request: structuredClone(request), phase: 'scheduled' }
      try {
        await this.save()
      } catch (error) {
        this.state = null
        throw error
      }
      this.startCurrent()
    })
  }

  async cancel(): Promise<void> {
    this.generation++
    clearTimeout(this.scheduleTimer)
    return this.enqueue(async () => {
      this.generation++
      clearTimeout(this.scheduleTimer)
      const previous = this.state
      this.state = null
      try {
        await this.save()
      } catch (error) {
        this.state = previous
        if (
          previous &&
          !previous.currentId &&
          (previous.phase === 'starting' || previous.phase === 'scheduled')
        )
          this.startCurrent()
        throw error
      }
    })
  }

  async retry(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.state || this.state.phase !== 'error')
        throw new Error('There is no failed batch to retry.')
      if (this.state.currentId)
        throw new Error(
          'Resume the current download from the downloads list; the batch will continue when it completes.'
        )
      const previous = structuredClone(this.state)
      this.state.phase = 'scheduled'
      delete this.state.error
      try {
        await this.save()
      } catch (error) {
        this.state = previous
        throw error
      }
      this.startCurrent()
    })
  }

  private startCurrent(): void {
    if (!this.state) return
    const generation = ++this.generation
    const url = this.state.request.urls[0]
    void this.probeWhenScheduled(generation, url)
  }

  private async probeWhenScheduled(generation: number, url: string): Promise<void> {
    try {
      const settings = await loadSettings()
      if (generation !== this.generation) return
      const schedule = scheduleWindow(settings.downloadSchedule)
      if (!schedule.allowed) {
        await this.enqueue(async () => {
          if (generation !== this.generation || !this.state || this.state.phase === 'scheduled')
            return
          this.state.phase = 'scheduled'
          await this.save()
        })
        if (generation !== this.generation) return
        this.scheduleTimer = setTimeout(
          () => {
            void this.probeWhenScheduled(generation, url)
          },
          Math.min(5000, Math.max(100, (schedule.nextStart ?? Date.now() + 5000) - Date.now()))
        )
        this.scheduleTimer.unref()
        return
      }
      await this.enqueue(async () => {
        if (generation !== this.generation || !this.state || this.state.phase === 'starting') return
        this.state.phase = 'starting'
        await this.save()
      })
      if (generation !== this.generation) return
      const result = await probeUrl(url)
      if (generation !== this.generation) return
      await this.enqueue(() => this.startProbed(generation, result))
    } catch (error) {
      if (generation !== this.generation) return
      await this.enqueue(async () => {
        if (generation === this.generation) await this.fail(error)
      }).catch((failure) => console.error('[plexo] batch error save failed', failure))
    }
  }

  private async startProbed(generation: number, result: ProbeResult): Promise<void> {
    if (generation !== this.generation || !this.state) return
    try {
      const { request } = this.state
      if (result.kind !== 'http')
        throw new Error('Sequential batches support direct HTTP downloads only.')
      const category = request.categorizeDownloads && downloadCategory(result.suggestedFileName)
      const multiChunk = result.supportsRanges && result.totalBytes !== null
      const id = await this.manager.start({
        kind: 'http',
        url: result.finalUrl,
        requestedUrl: result.requestedUrl,
        destinationDir: category
          ? categoryDirectory(request.destinationDir, category, process.platform)
          : request.destinationDir,
        suggestedFileName: result.suggestedFileName,
        totalBytes: result.totalBytes ?? 0,
        supportsRanges: multiChunk,
        interfaceIds: multiChunk ? request.interfaceIds : request.interfaceIds.slice(0, 1),
        etag: result.etag,
        lastModified: result.lastModified,
        streamsPerNetwork: request.streamsChoice === 'auto' ? undefined : request.streamsChoice
      })
      this.state.currentId = id
      this.state.phase = 'waiting'
      await this.save()
      const current = (await this.manager.listDownloads()).find((item) => item.state.id === id)
      if (current?.state.status === 'completed' || (!current && (await findInHistory(id)))) {
        await this.advance()
      } else if (current?.state.status === 'error' || current?.state.status === 'cancelled') {
        await this.markDownloadError(current.state.status, current.state.error)
      }
    } catch (error) {
      await this.fail(error)
    }
  }

  private async advance(): Promise<void> {
    if (!this.state || !this.state.currentId) return
    const previous = structuredClone(this.state)
    try {
      this.state.request.urls.shift()
      delete this.state.currentId
      if (!this.state.request.urls.length) this.state = null
      else {
        this.state.phase = 'scheduled'
        delete this.state.error
      }
      await this.save()
    } catch (error) {
      this.state = previous
      await this.fail(error)
      return
    }
    if (this.state) this.startCurrent()
  }

  private async markDownloadError(status: DownloadStatus, error?: string): Promise<void> {
    if (!this.state || (this.state.phase === 'error' && status !== 'cancelled')) return
    this.state.phase = 'error'
    if (status === 'cancelled') delete this.state.currentId
    this.state.error =
      status === 'cancelled'
        ? 'The current download was cancelled. Retry the batch to start this link again.'
        : error || 'The current download failed. Resume it to continue the batch.'
    await this.save()
  }

  private async fail(error: unknown): Promise<void> {
    if (!this.state) return
    this.state.phase = 'error'
    this.state.error = error instanceof Error ? error.message : String(error)
    await this.save().catch((saveError) => console.error('[plexo] batch save failed', saveError))
  }
}
