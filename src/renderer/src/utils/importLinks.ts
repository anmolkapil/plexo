/** Extract HTTP(S) links from text without changing their order or query strings. */
export function extractImportLinks(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"']+/gi) ?? []
  return [
    ...new Set(
      found.filter((link) => {
        try {
          const url = new URL(link)
          return (url.protocol === 'http:' || url.protocol === 'https:') && !!url.hostname
        } catch {
          return false
        }
      })
    )
  ]
}
