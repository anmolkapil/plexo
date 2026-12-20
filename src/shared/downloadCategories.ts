/** Built-in folders for direct downloads. Unknown extensions stay in the selected base folder. */
const categories: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['Compressed', ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'dmg', 'tgz']],
  ['Programs', ['apk', 'exe', 'msi', 'bat', 'sh', 'jar', 'app', 'deb', 'rpm', 'bin']],
  ['Videos', ['mp4', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'webm', 'm4v', '3gp', 'mpeg', 'ts']],
  ['Music', ['mp3', 'wav', 'aac', 'flac', 'ogg', 'aiff', 'wma', 'm4a']],
  [
    'Pictures',
    ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'tiff', 'tif', 'svg', 'webp', 'heic', 'ico', 'raw', 'psd']
  ],
  [
    'Documents',
    [
      'doc',
      'docx',
      'pdf',
      'txt',
      'rtf',
      'odt',
      'xls',
      'xlsx',
      'ppt',
      'pptx',
      'csv',
      'epub',
      'pages'
    ]
  ]
]

export function downloadCategory(fileName: string): string | undefined {
  const extension = fileName.toLowerCase().split('.').pop()
  if (!fileName.includes('.') || !extension) return undefined
  return categories.find(([, extensions]) => extensions.includes(extension))?.[0]
}

export function categoryDirectory(base: string, category: string, platform: string): string {
  if (!base) return base
  const separator = platform === 'win32' ? '\\' : '/'
  return `${base}${base.endsWith(separator) ? '' : separator}Plexo${separator}${category}`
}
