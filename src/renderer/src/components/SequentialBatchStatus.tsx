import type { SequentialBatchState } from '@shared/types'
import { useEffect, useState } from 'react'
import { describeError } from '../utils/format'
import { Button } from './ui/button'

export function SequentialBatchStatus(): React.JSX.Element | null {
  const [batch, setBatch] = useState<SequentialBatchState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  useEffect(() => {
    let active = true
    let changed = false
    const unsubscribe = window.plexo.onSequentialBatchChanged((state) => {
      changed = true
      setBatch(state)
      setError(null)
    })
    void window.plexo.sequentialBatchState().then(
      (state) => {
        if (active && !changed) setBatch(state)
      },
      (reason) => {
        if (active && !changed) setError(describeError(reason))
      }
    )
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const retry = async (): Promise<void> => {
    setRetrying(true)
    setError(null)
    try {
      await window.plexo.retrySequentialBatch()
    } catch (reason) {
      setError(describeError(reason))
    } finally {
      setRetrying(false)
    }
  }

  const cancel = async (): Promise<void> => {
    setCancelling(true)
    setError(null)
    try {
      await window.plexo.cancelSequentialBatch()
    } catch (reason) {
      setError(describeError(reason))
    } finally {
      setCancelling(false)
    }
  }

  if (!batch && !error) return null
  const count = batch?.request.urls.length ?? 0
  return (
    <section
      aria-label="Sequential batch status"
      aria-live="polite"
      className="flex items-center gap-3 border-b border-border px-5 py-3 text-[12.5px]"
    >
      <div className="min-w-0 flex-1">
        {batch && (
          <>
            <div className="font-medium">
              {batch.phase === 'error' ? 'Batch needs attention' : 'Sequential batch'} · {count}{' '}
              {count === 1 ? 'link' : 'links'} remaining
            </div>
            <div className="text-muted-foreground">
              {batch.phase === 'scheduled'
                ? 'Waiting for the download schedule before checking the next link.'
                : batch.phase === 'starting'
                  ? 'Checking and starting the next link.'
                  : batch.phase === 'waiting'
                    ? 'Waiting for the current download to finish before starting the next link.'
                    : batch.currentId
                      ? 'Resume the current download if available, or cancel the batch if it was removed.'
                      : 'The batch could not continue. Retry the current link or cancel the batch.'}
            </div>
            <div className="text-muted-foreground">
              Canceling the batch stops remaining links; the current download continues.
            </div>
            {batch.phase === 'error' && batch.error && (
              <div className="break-words text-[var(--color-danger)]">{batch.error}</div>
            )}
          </>
        )}
        {error && <div className="break-words text-[var(--color-danger)]">{error}</div>}
      </div>
      {batch?.phase === 'error' && !batch.currentId && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={retrying || cancelling}
          onClick={() => void retry()}
        >
          {retrying ? 'Retrying…' : 'Retry batch'}
        </Button>
      )}
      {batch && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={retrying || cancelling}
          onClick={() => void cancel()}
        >
          {cancelling ? 'Canceling…' : 'Cancel batch'}
        </Button>
      )}
    </section>
  )
}
