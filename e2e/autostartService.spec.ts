import { expect, test } from '@playwright/test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAutostartService, type LoginItems } from '../src/main/autostartService'
import { readJson, updateJson } from '../src/main/jsonFile'

test.describe('startup OS integration @smoke', () => {
  let dir: string
  let desktop: string
  test.beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'plexo-startup-service-'))
    desktop = join(dir, 'plexo.desktop')
  })
  test.afterEach(() => rm(dir, { recursive: true, force: true }))

  function service(
    platform: NodeJS.Platform,
    loginItems?: LoginItems,
    packaged = true
  ): ReturnType<typeof createAutostartService> {
    return createAutostartService({
      platform,
      packaged,
      isolated: false,
      executable: '/apps/Plexo.AppImage',
      desktopPath: desktop,
      loginItems: loginItems ?? { get: () => ({ openAtLogin: false }), set: () => {} }
    })
  }

  test('Windows respects Task Manager disablement even when the Run entry exists', () => {
    const startup = service('win32', {
      get: () => ({ openAtLogin: true, executableWillLaunchAtLogin: false }),
      set: () => {}
    })
    expect(startup.state({ openAtLogin: true }).openAtLogin).toBe(false)
  })

  test('Windows explicitly enables startup and rolls back original args and disabled state', async () => {
    const calls: Electron.Settings[] = []
    let enabled = false
    const startup = service('win32', {
      get: () => ({
        openAtLogin: true,
        executableWillLaunchAtLogin: enabled,
        launchItems: [
          {
            name: 'com.plexo.app',
            path: '/apps/Plexo.AppImage',
            args: ['--custom'],
            enabled: false,
            scope: 'user'
          }
        ]
      }),
      set: (settings) => {
        calls.push(settings)
        enabled = settings.openAtLogin === true && settings.enabled === true
      }
    })
    const rollback = await startup.prepare({ openAtLogin: true, startMinimized: true })
    expect(calls[0]).toMatchObject({ openAtLogin: true, enabled: true, args: ['--minimized'] })
    await rollback()
    expect(calls[1]).toMatchObject({ openAtLogin: true, enabled: false, args: ['--custom'] })
  })

  test('macOS approval-required registration is not reported as enabled', () => {
    expect(
      service('darwin', {
        get: () => ({ openAtLogin: true, status: 'requires-approval' }),
        set: () => {}
      }).state({ openAtLogin: true }).openAtLogin
    ).toBe(false)
  })

  test('an unreadable native registration only falls back startup state, but saving stays strict', async () => {
    let writes = 0
    const startup = service('win32', {
      get: () => {
        throw new Error('registry access denied')
      },
      set: () => {
        writes++
      }
    })
    expect(startup.state({ startMinimized: true })).toEqual({
      openAtLogin: false,
      startMinimized: true
    })
    await expect(startup.prepare({ openAtLogin: true })).rejects.toThrow('registry access denied')
    expect(writes).toBe(0)
  })

  test('a native write that partially applies then throws is rolled back', async () => {
    let enabled = false
    const startup = service('win32', {
      get: () => ({ openAtLogin: enabled, executableWillLaunchAtLogin: enabled }),
      set: (settings) => {
        enabled = settings.openAtLogin === true
        if (enabled) throw new Error('native write failed')
      }
    })
    await expect(startup.prepare({ openAtLogin: true })).rejects.toThrow('native write failed')
    expect(enabled).toBe(false)
  })

  test('macOS keeps a new pending login item so the user can approve it and retry the save', async () => {
    const settings = join(dir, 'app-settings.json')
    const previous = { openAtLogin: false, downloadsAtOnce: 2 }
    const next = { openAtLogin: true, downloadsAtOnce: 5 }
    await writeFile(settings, JSON.stringify(previous))
    let status: NonNullable<Electron.LoginItemSettings['status']> = 'not-registered'
    const writes: Electron.Settings[] = []
    const startup = service('darwin', {
      get: () => ({ openAtLogin: status === 'enabled', status }),
      set: (settings) => {
        writes.push(settings)
        if (!settings.openAtLogin) status = 'not-registered'
        else if (status === 'not-registered') status = 'requires-approval'
      }
    })
    const save = (): Promise<void> =>
      updateJson(
        settings,
        () => next,
        (patch) => startup.prepare(patch, previous)
      )

    await expect(save()).rejects.toThrow('Approve Plexo in System Settings')
    expect(status).toBe('requires-approval')
    expect(writes).toEqual([{ openAtLogin: true }])
    expect(startup.state().openAtLogin).toBe(false)
    expect(await readJson(settings)).toEqual(previous)

    status = 'enabled'
    await save()
    expect(startup.state().openAtLogin).toBe(true)
    expect(await readJson(settings)).toEqual(next)
  })

  test('an existing macOS approval request is kept when enabling cannot complete', async () => {
    const writes: Electron.Settings[] = []
    const startup = service('darwin', {
      get: () => ({ openAtLogin: false, status: 'requires-approval' }),
      set: (settings) => {
        writes.push(settings)
      }
    })
    await expect(startup.prepare({ openAtLogin: true })).rejects.toThrow()
    expect(writes).toEqual([])
  })

  test('Windows refuses to commit minimized if the OS silently keeps the old arguments', async () => {
    const startup = service('win32', {
      get: (options) => ({
        openAtLogin: !options?.args?.length,
        executableWillLaunchAtLogin: true
      }),
      set: () => {}
    })
    await expect(startup.prepare({ startMinimized: true })).rejects.toThrow(
      'Startup registration was not applied'
    )
  })

  test('Windows rollback matches executable paths without case sensitivity', async () => {
    const writes: Electron.Settings[] = []
    let args = ['--custom']
    const startup = service('win32', {
      get: (options) => ({
        openAtLogin: JSON.stringify(options?.args ?? []) === JSON.stringify(args),
        executableWillLaunchAtLogin: true,
        launchItems: [
          {
            name: 'com.plexo.app',
            path: '/APPS/PLEXO.APPIMAGE',
            args,
            enabled: true,
            scope: 'user'
          }
        ]
      }),
      set: (settings) => {
        writes.push(settings)
        args = settings.args ?? []
      }
    })
    const rollback = await startup.prepare({ startMinimized: true })
    await rollback()
    expect(writes.at(-1)).toMatchObject({ openAtLogin: true, enabled: true, args: ['--custom'] })
  })

  test('macOS login launch is hidden only when requested; manual launches and links are visible', () => {
    const startup = service('darwin', { get: () => ({ wasOpenedAtLogin: true }), set: () => {} })
    expect(startup.shouldStartMinimized({ startMinimized: true }, [], false)).toBe(true)
    expect(startup.shouldStartMinimized({ startMinimized: false }, [], false)).toBe(false)
    expect(startup.shouldStartMinimized({ startMinimized: true }, ['--minimized'], true)).toBe(
      false
    )
    expect(service('darwin').shouldStartMinimized({ startMinimized: true }, [], false)).toBe(false)
  })

  test('a development launch and save cannot overwrite an installed startup entry', async () => {
    const original =
      '[Desktop Entry]\nType=Application\nExec="/installed/Plexo.AppImage" --hidden\n'
    await writeFile(desktop, original)
    const startup = service('linux', undefined, false)
    startup.syncOnStartup({ startMinimized: true })
    await startup.prepare({ openAtLogin: true, startMinimized: false })
    expect(await readFile(desktop, 'utf8')).toBe(original)
  })

  test('update-on-quit repairs the path synchronously without relaunching and preserves disabled state', async () => {
    const original =
      '[Desktop Entry]\nType=Application\nExec="/apps/Plexo.AppImage" --hidden --custom\nHidden=true\nOnlyShowIn=KDE;\n'
    await writeFile(desktop, original)
    const updater = new EventEmitter()
    service('linux').watchUpdates(updater)
    updater.emit('appimage-filename-updated', '/apps/Plexo-1.1.0.AppImage')
    expect(readFileSync(desktop, 'utf8')).toBe(
      original.replace('/apps/Plexo.AppImage', '/apps/Plexo-1.1.0.AppImage')
    )
  })

  test('update repair does not create startup or replace a different installation', async () => {
    const updater = new EventEmitter()
    service('linux').watchUpdates(updater)
    updater.emit('appimage-filename-updated', '/apps/Plexo-1.1.0.AppImage')
    await expect(readFile(desktop)).rejects.toMatchObject({ code: 'ENOENT' })
    const original = '[Desktop Entry]\nType=Application\nExec="/other/Plexo.AppImage"\n'
    await writeFile(desktop, original)
    updater.emit('appimage-filename-updated', '/apps/Plexo-1.1.0.AppImage')
    expect(await readFile(desktop, 'utf8')).toBe(original)
  })

  test('changing only minimized preserves externally configured Linux startup and rollback restores its bytes', async () => {
    const original =
      '[Desktop Entry]\nType=Application\nExec="/apps/Plexo.AppImage" --custom\nOnlyShowIn=KDE;\n'
    await writeFile(desktop, original)
    const rollback = await service('linux').prepare({ startMinimized: true })
    expect(await readFile(desktop, 'utf8')).toContain('--custom --minimized')
    await rollback()
    expect(await readFile(desktop, 'utf8')).toBe(original)
  })

  test('a real Linux registration filesystem failure leaves the settings batch unchanged', async () => {
    const settings = join(dir, 'app-settings.json')
    await writeFile(settings, JSON.stringify({ downloadsAtOnce: 2 }))
    await mkdir(desktop)
    const startup = service('linux')
    await expect(
      updateJson(
        settings,
        () => ({ downloadsAtOnce: 5, openAtLogin: true }),
        (next) => startup.prepare(next)
      )
    ).rejects.toThrow()
    expect(await readJson(settings)).toEqual({ downloadsAtOnce: 2 })
    expect(startup.state()).toEqual({ openAtLogin: false, startMinimized: false })
    await updateJson(settings, (current) => ({ ...(current as object), speedUnit: 'bits' }))
    expect(await readJson(settings)).toEqual({ downloadsAtOnce: 2, speedUnit: 'bits' })
  })
})
