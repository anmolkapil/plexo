import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface LinuxDesktopEntry {
  enabled: boolean
  startMinimized: boolean
  execLine: string | null
}

const minimizedFlags = new Set(['--minimized', '--start-minimized', '--hidden'])

/** Desktop Entry string escaping is a separate layer, outside Exec argument quoting. */
function encodeString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
}

function decodeString(value: string): string {
  return value.replace(
    /\\([\\sntr])/g,
    (_, c: string) => ({ '\\': '\\', s: ' ', n: '\n', t: '\t', r: '\r' })[c]!
  )
}

function quoteArgument(value: string): string {
  if (value.includes('\0') || value.includes('='))
    throw new Error('Unsupported autostart executable path')
  return `"${value.replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`
}

export function formatLinuxExecLine(executable: string, startMinimized: boolean): string {
  return encodeString(`${quoteArgument(executable)}${startMinimized ? ' --minimized' : ''}`)
}

/** Keep the original argument spelling, but compare decoded whole arguments, never substrings. */
function argumentsOf(exec: string): { source: string; value: string }[] | null {
  const unescaped = decodeString(exec)
  const tokens: { source: string; value: string }[] = []
  let i = 0
  while (i < unescaped.length) {
    if (/\s/.test(unescaped[i])) {
      i++
      continue
    }
    const start = i
    let value = ''
    let quoted = false
    while (i < unescaped.length && (quoted || !/\s/.test(unescaped[i]))) {
      const char = unescaped[i++]
      if (char === '\\') {
        if (i === unescaped.length) return null
        value += unescaped[i++]
      } else if (char === '"') quoted = !quoted
      else value += char
    }
    if (quoted) return null
    tokens.push({ source: unescaped.slice(start, i), value: value.replace(/%%/g, '%') })
  }
  return tokens
}

function section(content: string): { before: string; body: string; after: string } | null {
  const header = /^\[Desktop Entry\][ \t]*\r?\n/m.exec(content)
  if (!header) return null
  const start = header.index + header[0].length
  const tail = content.slice(start)
  const next = /^\[/m.exec(tail)?.index ?? tail.length
  return { before: content.slice(0, start), body: tail.slice(0, next), after: tail.slice(next) }
}

function getKey(body: string, key: string): string | null {
  return new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(.*)$`, 'm').exec(body)?.[1].trim() ?? null
}

function setKey(body: string, key: string, value: string): string {
  const pattern = new RegExp(`^[ \\t]*${key}[ \\t]*=[^\\r\\n]*`, 'm')
  if (pattern.test(body)) return body.replace(pattern, () => `${key}=${value}`)
  return `${body}${body.endsWith('\n') || !body ? '' : '\n'}${key}=${value}\n`
}

export function readLinuxDesktopContent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function parseEntry(content: string): LinuxDesktopEntry | null {
  const main = section(content)
  if (!main) return null
  const execLine = getKey(main.body, 'Exec')
  const args = execLine ? argumentsOf(execLine) : null
  return {
    enabled:
      getKey(main.body, 'Type') === 'Application' &&
      Boolean(args?.[0]?.value) &&
      getKey(main.body, 'Hidden') !== 'true' &&
      getKey(main.body, 'X-GNOME-Autostart-enabled') !== 'false',
    startMinimized: args?.slice(1).some(({ value }) => minimizedFlags.has(value)) ?? false,
    execLine
  }
}

export function readLinuxDesktopEntry(path: string): LinuxDesktopEntry | null {
  const content = readLinuxDesktopContent(path)
  return content === null ? null : parseEntry(content)
}

export function buildLinuxDesktopFile(executable: string, startMinimized: boolean): string {
  return `[Desktop Entry]\nType=Application\nVersion=1.0\nName=Plexo\nComment=Plexo Download Manager\nExec=${formatLinuxExecLine(executable, startMinimized)}\nStartupNotify=false\nTerminal=false\n`
}

/** Replace atomically; also used synchronously while electron-updater is about to exit. */
export function writeLinuxDesktopContent(path: string, content: string | null): void {
  if (content === null) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  let mode = 0o600
  try {
    mode = statSync(path).mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function editedContent(
  content: string,
  executable: string,
  minimized?: boolean,
  enable = false
): string {
  const main = section(content)
  if (!main) {
    if (enable) return buildLinuxDesktopFile(executable, minimized ?? false)
    throw new Error('The Plexo autostart entry has no Desktop Entry section')
  }
  const exec = getKey(main.body, 'Exec')
  const args = exec ? argumentsOf(exec) : null
  if (!args?.[0]?.value && !enable)
    throw new Error('The Plexo autostart entry has an invalid Exec command')
  let tail = args?.slice(1) ?? []
  if (minimized !== undefined) {
    tail = tail.filter(({ value }) => !minimizedFlags.has(value))
    if (minimized) tail.push({ source: '--minimized', value: '--minimized' })
  }
  const command = [quoteArgument(executable), ...tail.map(({ source }) => source)].join(' ')
  let body = setKey(main.body, 'Exec', encodeString(command))
  const tryExec = getKey(main.body, 'TryExec')
  if (tryExec !== null && decodeString(tryExec) === args?.[0]?.value) {
    body = setKey(body, 'TryExec', encodeString(executable))
  }
  if (enable) {
    body = setKey(body, 'Type', 'Application')
    if (getKey(body, 'Name') === null) body = setKey(body, 'Name', 'Plexo')
    if (getKey(body, 'Hidden') !== null) body = setKey(body, 'Hidden', 'false')
    if (getKey(body, 'X-GNOME-Autostart-enabled') !== null)
      body = setKey(body, 'X-GNOME-Autostart-enabled', 'true')
  }
  return main.before + body + main.after
}

export async function writeLinuxDesktopEntry(
  path: string,
  executable: string,
  minimized: boolean
): Promise<void> {
  const content = readLinuxDesktopContent(path)
  writeLinuxDesktopContent(
    path,
    content === null
      ? buildLinuxDesktopFile(executable, minimized)
      : editedContent(content, executable, minimized, true)
  )
}

export async function removeLinuxDesktopEntry(path: string): Promise<void> {
  writeLinuxDesktopContent(path, null)
}

/** During installation even a disabled entry needs the new path, without being re-enabled.
 * Only change the entry belonging to the AppImage that was actually replaced. */
export function refreshLinuxDesktopEntrySync(
  path: string,
  executable: string,
  minimized?: boolean,
  previousExecutable?: string
): boolean {
  const content = readLinuxDesktopContent(path)
  if (content === null) return false
  const entry = parseEntry(content)
  if (!entry?.execLine || (!entry.enabled && previousExecutable === undefined)) return false
  const args = argumentsOf(entry.execLine)
  if (
    !args?.[0]?.value ||
    (previousExecutable !== undefined && args[0].value !== previousExecutable)
  )
    return false
  const next = editedContent(content, executable, minimized)
  if (next === content) return false
  writeLinuxDesktopContent(path, next)
  return true
}

export async function refreshLinuxDesktopEntry(
  path: string,
  executable: string,
  minimized?: boolean
): Promise<boolean> {
  return refreshLinuxDesktopEntrySync(path, executable, minimized)
}
