import { expect, test } from '@playwright/test'
import type { DownloadState, FinishedDownload } from '../src/shared/types'
import {
  availableActions,
  failureAction,
  headerActions,
  manageAction,
  manageActions,
  rowAction,
  splitToolbar,
  type ActionId,
  type DownloadItem
} from '../src/renderer/src/utils/downloadActions'

function download(
  patch: Partial<DownloadState> & { status: DownloadState['status'] }
): DownloadItem {
  return {
    id: 'a',
    kind: 'http',
    url: 'https://example.com/f.bin',
    fileName: 'f.bin',
    bytesDownloaded: 100,
    totalBytes: 1000,
    ...patch
  } as unknown as DownloadItem
}

function finished(patch: Partial<FinishedDownload> = {}): DownloadItem {
  return {
    ...(download({ status: 'completed' }) as object),
    unitsWritten: 4,
    ...patch
  } as unknown as DownloadItem
}

const ids = (items: DownloadItem[]): ActionId[] =>
  availableActions(items).flatMap((group) => group.map((action) => action.id))

test.describe('what each state offers', () => {
  test('downloading', () => {
    expect(ids([download({ status: 'downloading' })])).toEqual([
      'pause',
      'refreshLink',
      'reveal',
      'copy',
      'cancel'
    ])
  })

  test('queued: it can also go first in line, or move up or down it', () => {
    expect(ids([download({ status: 'queued' })])).toEqual([
      'pause',
      'next',
      'earlier',
      'later',
      'refreshLink',
      'reveal',
      'copy',
      'cancel'
    ])
  })

  test('only a queued download can start next', () => {
    const others = [
      download({ status: 'downloading' }),
      download({ status: 'paused' }),
      download({ status: 'error', error: 'reset' }),
      download({ status: 'completed' }),
      finished()
    ]
    for (const item of others) expect(ids([item])).not.toContain('next')
  })

  test('only a queued download can move in the queue, and one at a time', () => {
    const others = [
      download({ status: 'downloading' }),
      download({ status: 'paused' }),
      download({ status: 'error', error: 'reset' }),
      download({ status: 'completed' }),
      finished()
    ]
    for (const item of others) {
      expect(ids([item])).not.toContain('earlier')
      expect(ids([item])).not.toContain('later')
    }
    const two = [download({ status: 'queued' }), download({ status: 'queued' })]
    expect(ids(two)).not.toContain('earlier')
    expect(ids(two)).not.toContain('later')
  })

  test('paused', () => {
    expect(ids([download({ status: 'paused' })])).toEqual([
      'resume',
      'refreshLink',
      'reveal',
      'copy',
      'cancel'
    ])
  })

  test('failed with saved data can be retried or forcefully refreshed', () => {
    expect(ids([download({ status: 'error', error: 'reset' })])).toEqual([
      'retry',
      'refreshLink',
      'copy',
      'remove'
    ])
    expect(
      ids([
        download({
          status: 'error',
          error: 'Unexpected status 400 for range request'
        })
      ])
    ).toEqual(['retry', 'refreshLink', 'copy', 'remove'])
  })

  test('failed with a refused link can be fixed', () => {
    const item = download({
      status: 'error',
      error: 'Server answered with status 403 for range request'
    })
    expect(failureAction(item as DownloadState)).toBe('fix')
    expect(ids([item])).toEqual(['fix', 'refreshLink', 'copy', 'remove'])
  })

  test('failed with a range no longer satisfiable can be fixed', () => {
    const item = download({
      status: 'error',
      error: 'Server answered with status 416 for range request'
    })
    expect(failureAction(item as DownloadState)).toBe('fix')
    expect(ids([item])).toEqual(['fix', 'refreshLink', 'copy', 'remove'])
  })

  test('failed with nothing to resume starts over and cannot refresh link', () => {
    expect(ids([download({ status: 'error', error: 'reset', resumable: false })])).toEqual([
      'again',
      'copy',
      'remove'
    ])
    expect(ids([download({ status: 'error', error: 'reset', bytesDownloaded: 0 })])).toEqual([
      'again',
      'copy',
      'remove'
    ])
  })

  test('completed', () => {
    expect(ids([download({ status: 'completed' })])).toEqual([
      'open',
      'reveal',
      'copy',
      'remove',
      'delete',
      'trash'
    ])
    expect(ids([finished()])).toEqual(['open', 'reveal', 'copy', 'remove', 'delete', 'trash'])
  })

  test('completed but moved: nothing that needs the file', () => {
    expect(ids([finished({ missing: true })])).toEqual(['copy', 'remove'])
  })

  test('a torrent from a .torrent file has no link to copy', () => {
    const torrent = download({ status: 'paused', kind: 'torrent', url: '/tmp/a.torrent' })
    expect(ids([torrent])).toEqual(['resume', 'reveal', 'trackers', 'cancel'])
  })
})

test.describe('several selected', () => {
  test('an action acts on just the ones it is valid for', () => {
    const items = [
      download({ id: 'a', status: 'downloading' }),
      download({ id: 'b', status: 'paused' }),
      download({ id: 'c', status: 'queued' }),
      finished({ id: 'd' })
    ]
    const found = Object.fromEntries(
      availableActions(items)
        .flat()
        .map((action) => [action.id, action.targets.map((target) => target.id)])
    )
    expect(found.pause).toEqual(['a', 'c'])
    expect(found.resume).toEqual(['b'])
    expect(found.next).toEqual(['c'])
    expect(found.cancel).toEqual(['a', 'b', 'c'])
    expect(found.remove).toEqual(['d'])
  })

  test('single-download actions are not offered for several', () => {
    const items = [finished({ id: 'a' }), finished({ id: 'b' })]
    expect(ids(items)).toEqual(['copy', 'remove', 'delete', 'trash'])
    const failed = [
      download({
        id: 'a',
        status: 'error',
        error: 'Server answered with status 403 for range request'
      }),
      download({
        id: 'b',
        status: 'error',
        error: 'Server answered with status 403 for range request'
      })
    ]
    expect(ids(failed)).toEqual(['copy', 'remove'])
  })
})

test.describe('the places that show them agree', () => {
  test('a row button, a screen header and the menu start from the same list', () => {
    const states = [
      download({ status: 'downloading' }),
      download({ status: 'queued' }),
      download({ status: 'paused' }),
      download({ status: 'error', error: 'reset' }),
      download({ status: 'error', error: 'Server answered with status 403 for range request' }),
      download({ status: 'error', error: 'reset', resumable: false }),
      finished()
    ]
    for (const item of states) {
      const menu = ids([item])
      const row = rowAction(item)
      if (row) expect(menu).toContain(row)
      for (const id of headerActions(item)) expect(menu).toContain(id)
      const manage = manageAction(item)
      if (manage) expect(menu).toContain(manage)
      // The first thing a menu offers is what its row button does.
      if (row) expect(menu[0]).toBe(row)
    }
  })

  test('a finished download can be removed, deleted or recycled, from its own screen too', () => {
    expect(manageActions(finished())).toEqual(['remove', 'delete', 'trash'])
    expect(manageActions(finished({ missing: true }))).toEqual(['remove'])
    expect(manageActions(download({ status: 'paused' }))).toEqual(['cancel'])
    expect(manageActions(download({ status: 'error', error: 'x' }))).toEqual(['remove'])
  })

  test('a download that is going can be cancelled, one that is over can be removed', () => {
    expect(manageAction(download({ status: 'paused' }))).toBe('cancel')
    expect(manageAction(download({ status: 'error', error: 'x' }))).toBe('remove')
    expect(manageAction(finished())).toBe('remove')
  })
})

test.describe('the selection toolbar', () => {
  const shown = (items: DownloadItem[]): { buttons: ActionId[]; more: ActionId[] } => {
    const { buttons, more } = splitToolbar(availableActions(items))
    return { buttons: buttons.map((a) => a.id), more: more.flat().map((a) => a.id) }
  }

  test('two buttons for every state, the rest behind More', () => {
    expect(shown([download({ status: 'downloading' })])).toEqual({
      buttons: ['pause', 'cancel'],
      more: ['refreshLink', 'reveal', 'copy']
    })
    // Start next, Move up and Move down go under More: Pause and Cancel stay the buttons.
    expect(shown([download({ status: 'queued' })])).toEqual({
      buttons: ['pause', 'cancel'],
      more: ['next', 'earlier', 'later', 'refreshLink', 'reveal', 'copy']
    })
    expect(shown([download({ status: 'paused' })])).toEqual({
      buttons: ['resume', 'cancel'],
      more: ['refreshLink', 'reveal', 'copy']
    })
    expect(shown([download({ status: 'error', error: 'reset' })])).toEqual({
      buttons: ['retry', 'remove'],
      more: ['refreshLink', 'copy']
    })
    expect(
      shown([download({ status: 'error', error: 'reset', resumable: false })]).buttons
    ).toEqual(['again', 'remove'])
    expect(
      shown([
        download({ status: 'error', error: 'Server answered with status 403 for range request' })
      ]).buttons
    ).toEqual(['fix', 'remove'])
    expect(shown([finished()])).toEqual({
      buttons: ['open', 'reveal'],
      more: ['copy', 'remove', 'delete', 'trash']
    })
  })

  test('several finished: remove and recycle', () => {
    expect(shown([finished({ id: 'a' }), finished({ id: 'b' })])).toEqual({
      buttons: ['remove', 'trash'],
      more: ['copy', 'delete']
    })
  })

  test('a mixed selection still gets two, and nothing is lost', () => {
    const items = [
      download({ id: 'a', status: 'downloading' }),
      download({ id: 'b', status: 'paused' }),
      finished({ id: 'c' })
    ]
    const { buttons, more } = shown(items)
    expect(buttons).toHaveLength(2)
    expect([...buttons, ...more].sort()).toEqual([...ids(items)].sort())
  })
})
