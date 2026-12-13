import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
  ipcRenderer: { sendToHost: vi.fn(), on: vi.fn() },
  webFrame: { executeJavaScript: vi.fn() },
}))

import { YouTubeAdBlocker } from './youtubeAdBlocker'
import { buildAdPruneShim, classifyYouTubePlayabilityError } from './youtubePlayerPreload'

const BUNDLED_ASSET = resolve(__dirname, 'assets/youtube-adblock.bin')

describe('YouTubeAdBlocker (Layer 1 network filters)', () => {
  const cleanups: string[] = []

  afterEach(async () => {
    for (const dir of cleanups.splice(0)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('loads bundled snapshot, blocks YouTube ad endpoints, and preserves playback streams', async () => {
    const cacheDir = await mkdtemp(join(await realpath(tmpdir()), 'fy1sync-adblock-'))
    cleanups.push(cacheDir)
    const blocker = new YouTubeAdBlocker({
      bundledAssetPath: BUNDLED_ASSET,
      cacheDir,
      allowRefresh: false,
    })
    await blocker.ensureLoaded()

    expect(blocker.shouldBlock({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      resourceType: 'mainFrame',
    })).toBe(false)
    expect(blocker.shouldBlock({
      url: 'https://www.youtube.com/youtubei/v1/player',
      resourceType: 'xhr',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(false)
    expect(blocker.shouldBlock({
      url: 'https://rr3---sn-ogueln7s.googlevideo.com/videoplayback?id=123',
      resourceType: 'xhr',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(false)

    expect(blocker.shouldBlock({
      url: 'https://www.youtube.com/pagead/viewthroughconversion/123/',
      resourceType: 'xhr',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(true)
    expect(blocker.shouldBlock({
      url: 'https://www.youtube.com/api/stats/ads?ns=yt',
      resourceType: 'ping',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(true)
    expect(blocker.shouldBlock({
      url: 'https://googleads.g.doubleclick.net/pagead/id',
      resourceType: 'xhr',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(true)
    expect(blocker.shouldBlock({
      url: 'https://www.youtube.com/get_midroll_info?v=123',
      resourceType: 'xhr',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(true)
    expect(blocker.shouldBlock({
      url: 'https://rr1---sn-test.googlevideo.com/videoplayback?adformat=15_2',
      resourceType: 'xhr',
      referrer: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    })).toBe(true)

    blocker.setEnabled(false)
    expect(blocker.shouldBlock({
      url: 'https://googleads.g.doubleclick.net/pagead/id',
      resourceType: 'xhr',
    })).toBe(false)
    blocker.setEnabled(true)
    expect(blocker.shouldBlock({
      url: 'https://googleads.g.doubleclick.net/pagead/id',
      resourceType: 'xhr',
    })).toBe(true)
  })

  it('refreshes filter cache in background without blocking and keeps serving requests', async () => {
    const cacheDir = await mkdtemp(join(await realpath(tmpdir()), 'fy1sync-adblock-refresh-'))
    cleanups.push(cacheDir)
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('resources')) {
        return new Response('{}', { status: 200 })
      }
      if (url.includes('easylist.txt')) {
        return new Response('! Title: EasyList\n||ads.example.test^\n', { status: 200 })
      }
      return new Response('', { status: 200 })
    })
    const blocker = new YouTubeAdBlocker({
      bundledAssetPath: BUNDLED_ASSET,
      cacheDir,
      refreshFetcher: async () => fetchMock as unknown as typeof fetch,
      refreshIntervalMs: 1,
      allowRefresh: true,
    })
    await blocker.ensureLoaded()
    await vi.waitFor(async () => {
      const info = await stat(join(cacheDir, 'youtube-adblock.bin'))
      expect(info.size).toBeGreaterThan(0)
    }, { timeout: 5_000 })
    expect(fetchMock).toHaveBeenCalled()
    expect(blocker.shouldBlock({ url: 'https://ads.example.test/banner.js', resourceType: 'script' })).toBe(true)
  })
})

describe('YouTubeAdBlocker Layer 2 JSON pruning & Layer 3 anti-adblock', () => {
  it('prunes ad fields from ytInitialPlayerResponse, JSON.parse, and player fetch responses when enabled', async () => {
    const sandbox: Record<string, unknown> = {
      JSON: { parse: JSON.parse, stringify: JSON.stringify },
      Object,
      fetch: async (url: string) => {
        if (url.includes('/youtubei/v1/player')) {
          const payload = {
            playabilityStatus: { status: 'OK' },
            streamingData: { hlsManifestUrl: 'https://manifest.googlevideo.com/test.m3u8' },
            adPlacements: [{ adPlacementRenderer: {} }],
            playerAds: [{ playerLegacyDesktopWatchAdsRenderer: {} }],
            adSlots: [{ adSlotRenderer: {} }],
            adBreakHeartbeatParams: 'secret-ad-params',
            auxiliaryUi: { messageRenderers: { bkaEnforcementMessageViewModel: { title: 'blocked' }, other: 1 } },
          }
          return {
            json: async () => structuredClone(payload),
            text: async () => JSON.stringify(payload),
          }
        }
        return { json: async () => ({}), text: async () => '{}' }
      },
    }
    sandbox.window = sandbox
    vm.runInNewContext(buildAdPruneShim(true), sandbox)

    sandbox.ytInitialPlayerResponse = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: 'live123', isLive: true },
      adPlacements: [{ id: 1 }],
      playerAds: [{ id: 2 }],
      adSlots: [{ id: 3 }],
      adBreakHeartbeatParams: 'break',
    }
    const initial = sandbox.ytInitialPlayerResponse as Record<string, unknown>
    expect(initial.playabilityStatus).toEqual({ status: 'OK' })
    expect(initial.videoDetails).toEqual({ videoId: 'live123', isLive: true })
    expect(initial.adPlacements).toBeUndefined()
    expect(initial.playerAds).toBeUndefined()
    expect(initial.adSlots).toBeUndefined()
    expect(initial.adBreakHeartbeatParams).toBeUndefined()

    const parsedViaJson = (sandbox.JSON as typeof JSON).parse(JSON.stringify({
      streamingData: { expiresInSeconds: '21540' },
      adPlacements: [{ a: 1 }],
      adSlots: [{ b: 2 }],
      auxiliaryUi: { messageRenderers: { bkaEnforcementMessageViewModel: { x: 1 }, keep: true } },
    })) as Record<string, unknown>
    expect(parsedViaJson.streamingData).toEqual({ expiresInSeconds: '21540' })
    expect(parsedViaJson.adPlacements).toBeUndefined()
    expect(parsedViaJson.adSlots).toBeUndefined()
    expect((parsedViaJson.auxiliaryUi as { messageRenderers: Record<string, unknown> }).messageRenderers).toEqual({ keep: true })

    const res = await (sandbox.fetch as (u: string) => Promise<{ json(): Promise<Record<string, unknown>> }>)('https://www.youtube.com/youtubei/v1/player?prettyPrint=false')
    const fetched = await res.json()
    expect(fetched.streamingData).toEqual({ hlsManifestUrl: 'https://manifest.googlevideo.com/test.m3u8' })
    expect(fetched.adPlacements).toBeUndefined()
    expect(fetched.adBreakHeartbeatParams).toBeUndefined()

    // Runtime toggle disables pruning cleanly
    sandbox.__fy1YtAdBlockEnabled = false
    sandbox.ytInitialPlayerResponse = { adPlacements: [{ kept: true }] }
    expect((sandbox.ytInitialPlayerResponse as { adPlacements?: unknown[] }).adPlacements).toEqual([{ kept: true }])
  })

  it('classifies YouTube anti-adblock enforcement walls with actionable settings guidance', () => {
    const result = classifyYouTubePlayabilityError({
      playabilityStatus: { status: 'ERROR', reason: 'Ad blockers violate YouTube Terms of Service' },
      domErrorText: 'Ad blockers are not allowed on YouTube',
      videoReadyState: 0,
      videoWidth: 0,
    })
    expect(result).toEqual({
      code: 'playback-error',
      message: '检测到 YouTube 广告拦截风控提示，可在「设置 → 通用 → 网络」关闭「YouTube 网页播放器内置去广告」或切换为原生缓冲模式',
    })
  })
})
