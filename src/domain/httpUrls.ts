export type HttpUrlRange = {
  from: number
  to: number
  url: string
}

const HTTP_URL_RE = /https?:\/\/[^\s<>"']+/gi
const TRAILING_PUNCTUATION_RE = /[.,!?;:、。]+$/

function trimUrl(candidate: string): string {
  let url = candidate.replace(TRAILING_PUNCTUATION_RE, '')
  while (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
    url = url.slice(0, -1)
  }
  return url
}

export function findHttpUrls(text: string): HttpUrlRange[] {
  return [...text.matchAll(HTTP_URL_RE)].flatMap((match) => {
    const url = trimUrl(match[0])
    const from = match.index ?? 0
    if (!url) return []
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return []
      return [{ from, to: from + url.length, url }]
    } catch {
      return []
    }
  })
}
