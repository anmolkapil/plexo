import { expect, test } from '@playwright/test'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJson, updateJson } from '../src/main/jsonFile'

test.describe('startup settings commit failures @smoke', () => {
  let dir: string
  let settings: string
  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'plexo-settings-commit-'))
    settings = join(dir, 'app-settings.json')
    await writeFile(settings, JSON.stringify({ downloadsAtOnce: 2 }))
  })
  test.afterEach(() => rm(dir, { recursive: true, force: true }))

  test('startup failure leaves saved values unchanged and cannot leak into a later save', async () => {
    await expect(
      updateJson(
        settings,
        (current) => ({ ...(current as object), downloadsAtOnce: 5, openAtLogin: true }),
        async () => {
          throw new Error('startup registration refused')
        }
      )
    ).rejects.toThrow('startup registration refused')
    expect(await readJson(settings)).toEqual({ downloadsAtOnce: 2 })
    await updateJson(settings, (current) => ({ ...(current as object), speedUnit: 'bits' }))
    expect(await readJson(settings)).toEqual({ downloadsAtOnce: 2, speedUnit: 'bits' })
    expect(await readdir(dir)).toEqual(['app-settings.json'])
  })

  test('a failed settings commit rolls back OS registration', async () => {
    let enabled = false
    await expect(
      updateJson(
        settings,
        () => ({ openAtLogin: true }),
        async () => {
          enabled = true
          // Fail the final atomic rename, after staging and after applying the OS change.
          await rm(settings)
          await mkdir(settings)
          return async () => {
            enabled = false
          }
        }
      )
    ).rejects.toThrow()
    expect(enabled).toBe(false)
    expect(await readdir(dir)).toEqual(['app-settings.json'])
  })

  test('a staging failure never calls the OS integration', async () => {
    let touched = false
    await mkdir(`${settings}.${process.pid}.tmp`)
    await expect(
      updateJson(
        settings,
        () => ({ openAtLogin: true }),
        async () => {
          touched = true
          return async () => {}
        }
      )
    ).rejects.toThrow()
    expect(touched).toBe(false)
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ downloadsAtOnce: 2 })
  })

  test('concurrent settings saves wait for the startup transaction before reading', async () => {
    let release!: () => void
    let prepared!: () => void
    let entered = false
    const waiting = new Promise<void>((resolve) => {
      prepared = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = updateJson(
      settings,
      (current) => ({ ...(current as object), openAtLogin: true }),
      async () => {
        entered = true
        prepared()
        await barrier
        return async () => {}
      }
    )
    // Avoid hanging on the old implementation, which never calls the hook.
    await Promise.race([waiting, first])
    expect(entered).toBe(true)
    const second = updateJson(settings, (current) => ({
      ...(current as object),
      speedUnit: 'bits'
    }))
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ downloadsAtOnce: 2 })
    release()
    await Promise.all([first, second])
    expect(await readJson(settings)).toEqual({
      downloadsAtOnce: 2,
      openAtLogin: true,
      speedUnit: 'bits'
    })
  })
})
