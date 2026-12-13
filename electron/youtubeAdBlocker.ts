import { readFile, rename, rm, stat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FiltersEngine, Request, adsAndTrackingLists, type ElectronRequestType } from '@ghostery/adblocker'

const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024
const DEFAULT_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

const KNOWN_ELECTRON_TYPES = new Set<ElectronRequestType>([
  'mainFrame',
  'subFrame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xhr',
  'ping',
  'cspReport',
  'media',
  'webSocket',
  'other',
])

function mapResourceType(resourceType?: string): ElectronRequestType {
  if (resourceType && KNOWN_ELECTRON_TYPES.has(resourceType as ElectronRequestType)) {
    return resourceType as ElectronRequestType
  }
  return 'other'
}

function hostMatches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`)
}

/**
 * Guard essential YouTube playback and page-pruning endpoints so third-party filter updates
 * cannot accidentally block streams or prevent main-world JSON pruning from running.
 */
export function isEssentialYouTubePlaybackRequest(rawUrl: string, resourceType?: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname
  if (resourceType === 'mainFrame' && (hostMatches(host, 'youtube.com') || hostMatches(host, 'youtu.be'))) {
    return true
  }
  if (hostMatches(host, 'youtube.com')) {
    if (
      path === '/youtubei/v1/player'
      || path === '/youtubei/v1/next'
      || path === '/youtubei/v1/browse'
      || path.startsWith('/s/player/')
    ) {
      return true
    }
  }
  if (hostMatches(host, 'googlevideo.com') && path === '/videoplayback') {
    if (parsed.searchParams.has('adformat')) return false
    const ctier = parsed.searchParams.get('ctier')
    if (ctier === 'A') return false
    return true
  }
  return false
}

/** High-confidence fallback ad endpoints even before async snapshot deserialization finishes. */
export function isKnownYouTubeAdUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname
  if (
    hostMatches(host, 'doubleclick.net')
    || hostMatches(host, 'googlesyndication.com')
    || hostMatches(host, 'googleadservices.com')
    || /^adservice\.google\./.test(host)
  ) {
    return true
  }
  if (hostMatches(host, 'youtube.com')) {
    if (
      path.startsWith('/pagead/')
      || path === '/api/stats/ads'
      || path.startsWith('/get_midroll_')
    ) {
      return true
    }
  }
  if (hostMatches(host, 'googlevideo.com') && path === '/videoplayback') {
    return parsed.searchParams.has('adformat') || parsed.searchParams.get('ctier') === 'A'
  }
  return false
}

export interface YouTubeAdBlockerOptions {
  bundledAssetPath: string
  cacheDir?: string
  refreshFetcher?: () => Promise<typeof fetch | null>
  refreshIntervalMs?: number
  allowRefresh?: boolean
}

export interface BeforeRequestDetailsLike {
  url: string
  resourceType?: string
  referrer?: string
}

export class YouTubeAdBlocker {
  private engine: FiltersEngine | null = null
  private loadPromise: Promise<void> | null = null
  private refreshStarted = false
  private enabled = true

  constructor(private readonly options: YouTubeAdBlockerOptions) {}

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled)
  }

  isEnabled(): boolean {
    return this.enabled
  }

  async ensureLoaded(): Promise<void> {
    if (this.engine) return
    if (this.loadPromise) {
      await this.loadPromise
      return
    }
    this.loadPromise = this.loadInternal()
    try {
      await this.loadPromise
    } finally {
      this.loadPromise = null
    }
  }

  private cacheFilePath(): string | null {
    return this.options.cacheDir ? join(this.options.cacheDir, 'youtube-adblock.bin') : null
  }

  private async tryReadEngine(filePath: string): Promise<{ engine: FiltersEngine; mtimeMs: number } | null> {
    try {
      const info = await stat(filePath)
      if (!info.isFile() || info.size < 16 || info.size > MAX_SNAPSHOT_BYTES) return null
      const bytes = await readFile(filePath)
      const engine = FiltersEngine.deserialize(bytes)
      return { engine, mtimeMs: info.mtimeMs }
    } catch {
      return null
    }
  }

  private async loadInternal(): Promise<void> {
    const cacheFile = this.cacheFilePath()
    if (cacheFile) {
      const cached = await this.tryReadEngine(cacheFile)
      if (cached) {
        this.engine = cached.engine
        this.maybeScheduleRefresh(cached.mtimeMs)
        return
      }
    }
    const bundled = await this.tryReadEngine(this.options.bundledAssetPath)
    if (bundled) {
      this.engine = bundled.engine
      this.maybeScheduleRefresh(0)
    }
  }

  private maybeScheduleRefresh(cacheMtimeMs: number): void {
    if (this.refreshStarted || this.options.allowRefresh === false) return
    const cacheFile = this.cacheFilePath()
    if (!cacheFile || !this.options.refreshFetcher) return
    const interval = this.options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    if (cacheMtimeMs > 0 && Date.now() - cacheMtimeMs < interval) return
    this.refreshStarted = true
    void this.refreshInBackground(cacheFile).catch(() => {})
  }

  private async refreshInBackground(cacheFile: string): Promise<void> {
    const fetcher = await this.options.refreshFetcher?.()
    if (!fetcher || !this.options.cacheDir) return
    const refreshed = await FiltersEngine.fromLists(fetcher, adsAndTrackingLists, {
      loadCosmeticFilters: false,
      loadGenericCosmeticsFilters: false,
      enableHtmlFiltering: false,
      enableCompression: true,
      loadNetworkFilters: true,
    })
    const serialized = refreshed.serialize()
    await mkdir(this.options.cacheDir, { recursive: true })
    const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmpFile, serialized)
    try {
      await rename(tmpFile, cacheFile)
    } finally {
      await rm(tmpFile, { force: true }).catch(() => {})
    }
    this.engine = refreshed
  }

  shouldBlock(details: BeforeRequestDetailsLike): boolean {
    if (!this.enabled) return false
    const url = details.url
    if (!url || isEssentialYouTubePlaybackRequest(url, details.resourceType)) {
      return false
    }
    if (isKnownYouTubeAdUrl(url)) {
      return true
    }
    if (!this.engine) return false
    try {
      const req = Request.fromRawDetails({
        url,
        type: mapResourceType(details.resourceType),
        sourceUrl: details.referrer || 'https://www.youtube.com/',
      })
      const match = this.engine.match(req)
      return match.match
    } catch {
      return false
    }
  }
}
