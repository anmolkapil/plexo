import type { AppSettings } from '../shared/types'
import {
  readLinuxDesktopContent,
  readLinuxDesktopEntry,
  refreshLinuxDesktopEntrySync,
  removeLinuxDesktopEntry,
  writeLinuxDesktopContent,
  writeLinuxDesktopEntry
} from './autostartDesktop'

type StartupSettings = Pick<AppSettings, 'openAtLogin' | 'startMinimized'>
type LoginState = Partial<Electron.LoginItemSettings>

/** The native boundary is injected so tests never change the host's login items. */
export interface LoginItems {
  get(options?: Electron.LoginItemSettingsOptions): LoginState
  set(settings: Electron.Settings): void
}

interface Environment {
  platform: NodeJS.Platform
  packaged: boolean
  isolated: boolean
  executable: string
  desktopPath: string
  loginItems: LoginItems
  report?: (error: unknown) => void
}

interface AutostartService {
  state(saved?: StartupSettings): { openAtLogin: boolean; startMinimized: boolean }
  prepare(patch: StartupSettings, saved?: StartupSettings): Promise<() => Promise<void>>
  syncOnStartup(saved: StartupSettings): void
  watchUpdates(updater: {
    on(event: 'appimage-filename-updated', listener: (path: string) => void): unknown
  }): void
  shouldStartMinimized(saved: StartupSettings, argv: readonly string[], hasLink: boolean): boolean
}

export function createAutostartService(env: Environment): AutostartService {
  const native = env.packaged || env.isolated
  const simulated = !native || (env.isolated && env.platform !== 'linux')
  const report = env.report ?? (() => {})
  const noop = async (): Promise<void> => {}
  const approvalMessage =
    'Approve Plexo in System Settings → General → Login Items, then try again.'

  function loginEnabled(login: LoginState): boolean {
    if (env.platform === 'win32') return login.executableWillLaunchAtLogin === true
    return login.openAtLogin === true && (login.status === undefined || login.status === 'enabled')
  }

  function readState(saved: StartupSettings): { openAtLogin: boolean; startMinimized: boolean } {
    if (simulated)
      return { openAtLogin: !!saved.openAtLogin, startMinimized: !!saved.startMinimized }
    if (env.platform === 'linux') {
      const entry = readLinuxDesktopEntry(env.desktopPath)
      return {
        openAtLogin: entry?.enabled ?? false,
        startMinimized: saved.startMinimized ?? entry?.startMinimized ?? false
      }
    }
    return {
      openAtLogin: loginEnabled(env.loginItems.get()),
      startMinimized: saved.startMinimized ?? false
    }
  }

  function state(saved: StartupSettings = {}): { openAtLogin: boolean; startMinimized: boolean } {
    try {
      return readState(saved)
    } catch (error) {
      // Startup registration must not prevent loading unrelated download preferences.
      report(error)
      return { openAtLogin: false, startMinimized: saved.startMinimized ?? false }
    }
  }

  /** Apply only startup changes, returning an exact rollback for a failed settings commit. */
  async function prepare(
    patch: StartupSettings,
    saved: StartupSettings = {}
  ): Promise<() => Promise<void>> {
    if (simulated || (patch.openAtLogin === undefined && patch.startMinimized === undefined))
      return noop
    const before = readState(saved)
    const openAtLogin = patch.openAtLogin ?? before.openAtLogin
    const startMinimized = patch.startMinimized ?? before.startMinimized
    // A preference-only edit must not remove or re-enable an externally disabled entry.
    if (patch.openAtLogin === undefined && !before.openAtLogin) return noop
    let rollback: () => Promise<void>
    if (env.platform === 'linux') {
      const original = readLinuxDesktopContent(env.desktopPath)
      rollback = async () => writeLinuxDesktopContent(env.desktopPath, original)
    } else {
      const original = env.loginItems.get()
      if (env.platform === 'darwin' && openAtLogin && original.status === 'requires-approval') {
        throw new Error(approvalMessage)
      }
      const item = original.launchItems?.find(
        (item) =>
          item.scope === 'user' &&
          item.path.toLowerCase() === env.executable.toLowerCase() &&
          item.name === 'com.plexo.app'
      )
      const previous: Electron.Settings =
        env.platform === 'win32'
          ? {
              openAtLogin: item !== undefined || original.openAtLogin === true,
              args: item?.args ?? (saved.startMinimized ? ['--minimized'] : []),
              enabled: item?.enabled ?? original.executableWillLaunchAtLogin === true
            }
          : {
              openAtLogin: original.openAtLogin === true || original.status === 'requires-approval'
            }
      rollback = async () => env.loginItems.set(previous)
    }
    let requiresApproval = false
    try {
      if (env.platform === 'linux') {
        if (openAtLogin)
          await writeLinuxDesktopEntry(env.desktopPath, env.executable, startMinimized)
        else await removeLinuxDesktopEntry(env.desktopPath)
      } else {
        const args = startMinimized ? ['--minimized'] : []
        env.loginItems.set(
          env.platform === 'win32' ? { openAtLogin, enabled: openAtLogin, args } : { openAtLogin }
        )
        const login = env.loginItems.get()
        requiresApproval =
          env.platform === 'darwin' && openAtLogin && login.status === 'requires-approval'
        if (
          (!requiresApproval && loginEnabled(login) !== openAtLogin) ||
          (env.platform === 'win32' && openAtLogin && !env.loginItems.get({ args }).openAtLogin)
        ) {
          throw new Error(
            'Startup registration was not applied. Check Plexo in your system login or startup settings and try again.'
          )
        }
      }
    } catch (error) {
      try {
        await rollback()
      } catch (undoError) {
        throw new AggregateError(
          [error, undoError],
          'Could not save or restore startup settings. Check your system startup settings.'
        )
      }
      throw error
    }
    // Reject the settings save, but keep the login item available for approval in macOS.
    if (requiresApproval) throw new Error(approvalMessage)
    return rollback
  }

  function syncOnStartup(saved: StartupSettings): void {
    if (!native || env.platform !== 'linux') return
    try {
      refreshLinuxDesktopEntrySync(env.desktopPath, env.executable, saved.startMinimized)
    } catch (error) {
      report(error)
    }
  }

  function watchUpdates(updater: {
    on(event: 'appimage-filename-updated', listener: (path: string) => void): unknown
  }): void {
    if (!native || env.platform !== 'linux') return
    updater.on('appimage-filename-updated', (path) => {
      // electron-updater installs synchronously on quit. A promise here can outlive the process.
      try {
        refreshLinuxDesktopEntrySync(env.desktopPath, path, undefined, env.executable)
      } catch (error) {
        report(error)
      }
    })
  }

  function shouldStartMinimized(
    saved: StartupSettings,
    argv: readonly string[],
    hasLink: boolean
  ): boolean {
    if (hasLink) return false
    if (argv.some((arg) => ['--minimized', '--start-minimized', '--hidden'].includes(arg)))
      return true
    if (env.platform !== 'darwin' || !saved.startMinimized || simulated) return false
    try {
      return env.loginItems.get().wasOpenedAtLogin === true
    } catch {
      return false
    }
  }

  return { state, prepare, syncOnStartup, watchUpdates, shouldStartMinimized }
}
