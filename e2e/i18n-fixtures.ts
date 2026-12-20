import { execFile } from 'node:child_process'
import { cp, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PROJECT_ROOT, test as base } from './fixtures'

// Build a real second locale through the production glob loaders without putting a test
// translation in src/locales or changing the ordinary app build used by other tests.
export const test = base.extend<object, { i18nApp: string }>({
  i18nApp: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'plexo-i18n-')))
      try {
        for (const path of [
          'src',
          'resources',
          'package.json',
          'electron.vite.config.ts',
          'tsconfig.json',
          'tsconfig.node.json',
          'tsconfig.web.json'
        ]) {
          await cp(join(PROJECT_ROOT, path), join(root, path), { recursive: true })
        }
        await symlink(join(PROJECT_ROOT, 'node_modules'), join(root, 'node_modules'), 'junction')
        await cp(join(PROJECT_ROOT, 'e2e/locales/zh-CN.json'), join(root, 'src/locales/zh-CN.json'))
        await promisify(execFile)(
          process.execPath,
          [join(PROJECT_ROOT, 'node_modules/electron-vite/bin/electron-vite.js'), 'build'],
          { cwd: root }
        )
        await use(root)
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5 })
      }
    },
    { scope: 'worker', timeout: 60_000 }
  ],
  appRoot: async ({ i18nApp, dirs }, use) => {
    // Pin the starting language independently of the machine's preferred languages.
    await writeFile(join(dirs.userData, 'app-settings.json'), JSON.stringify({ language: 'en' }))
    await use(i18nApp)
  }
})
