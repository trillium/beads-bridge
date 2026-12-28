// What the bridge's own doors forward through on the 1.x line, where they still
// live in the bridge. Unset EVENT_TAP_OTLP_URL and it is plain fetch.
import { readFileSync } from 'node:fs'
import { createReportingFetch } from './tap'

function token(): string | null {
  const file = process.env.EVENT_TAP_TOKEN_FILE
  if (!file) return null
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    console.warn('event-tap: token file unreadable; reporting without it')
    return null
  }
}

const otlpUrl = process.env.EVENT_TAP_OTLP_URL
const reporting = otlpUrl ? createReportingFetch({ otlpUrl, token: token() }) : null

export const doorFetch = (url: string, init: RequestInit): Promise<Response> =>
  reporting ? reporting(url, init) : fetch(url, init)
