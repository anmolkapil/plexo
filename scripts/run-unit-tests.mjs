import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildSync } from 'esbuild'

const tempDir = mkdtempSync(join(tmpdir(), 'plexo-unit-'))
const outFile = join(tempDir, 'linkAnalyzer.test.cjs')

try {
  buildSync({
    entryPoints: [resolve('src/main/download/__tests__/linkAnalyzer.test.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: outFile
  })
  execFileSync(process.execPath, ['--test', outFile], { stdio: 'inherit' })
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
