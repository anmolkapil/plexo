import { app } from 'electron'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createAutostartService } from './autostartService'
import { reportFailure } from './reporting'
import { testKnobs } from './testKnobs'

const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')

export const autostart = createAutostartService({
  platform: process.platform,
  packaged: app.isPackaged,
  isolated: Boolean(testKnobs.userDataDir),
  executable: process.env.APPIMAGE || process.execPath,
  desktopPath: join(testKnobs.userDataDir || configDir, 'autostart', 'plexo.desktop'),
  loginItems: {
    get: (options) => app.getLoginItemSettings(options),
    set: (settings) => app.setLoginItemSettings(settings)
  },
  report: (error) => {
    reportFailure('preferences', error)
    console.error('[plexo] could not update startup registration', error)
  }
})
