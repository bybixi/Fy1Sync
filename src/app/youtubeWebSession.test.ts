import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { YOUTUBE_WEB_PLAYER_PARTITION, type YouTubeHostToGuestMessage, type YouTubeWebPlayerStateSnapshot } from '../../electron/youtubeWebPlayerContracts'
import type { MediaDescriptor, SourceRole } from '../core/types'
import type { MediaEngine } from '../media/mediaEngine'
import type { MediaControlTarget } from '../media/playbackControls'
import { readTimebase } from '../media/timebase'
import { VirtualVideoElement } from '../media/youtubeWebPlayer'
import { AutoSyncController } from '../sync/autoSync'
import { FrameHashSampler, type SamplerControlTarget, type WebSamplerFrame } from '../sync/frameHashSampler'
import type { HashRequest, HashResponse } from '../sync/frameHashProtocol'
import { ApiClient, apiClient, type ApiResult } from './apiClient'
import { Session } from './session'
import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  loadSettings,
  mergeSettings,
  saveSettings,
  type SettingsStorage,
} from './settings'

function fakeStorage(initial?: string): SettingsStorage & { value: string | null } {
  return {
    value: initial ?? null,
    getItem(key: string) {
      return key === SETTINGS_KEY ? this.value : null
    },
    setItem(key: string, next: string) {
      if (key === SETTINGS_KEY) this.value = next
    },
  }
}

function bridgeWith(result: ApiResult<unknown>): StreamSyncerBridge {
  return {
    invoke: vi.fn(async () => result) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: vi.fn(() => () => {}),
  }
}

function makeControlTarget(overrides: Partial<MediaControlTarget> = {}): MediaControlTarget {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
  const target: MediaControlTarget = {
    readyState: 4,
    paused: false,
    seeking: false,
    ended: false,
    duration: Number.POSITIVE_INFINITY,
    buffered: { length: 1, start: () => 0, end: () => 120 },
    seekable: { length: 1, start: () => 0, end: () => 120 },
    currentSrc: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    videoWidth: 1920,
    videoHeight: 1080,
    currentTime: 100,
    playbackRate: 1,
    volume: 1,
    muted: true,
    play: vi.fn(async () => { (target as { paused: boolean }).paused = false }),
    pause: vi.fn(() => { (target as { paused: boolean }).paused = true }),
    addEventListener(type, listener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener)
    },
    ...overrides,
  }
  return target
}

/** Lightweight MediaEngine test double matching WP-2's finalized public API. */
function makeStubEngine() {
  const elements: Record<SourceRole, HTMLVideoElement> = {
    official: document.createElement('video'),
    commentary: document.createElement('video'),
  }
  const targets: Record<SourceRole, MediaControlTarget> = {
    official: makeControlTarget(),
    commentary: makeControlTarget(),
  }
  const adPlaying: Record<SourceRole, boolean> = { official: false, commentary: false }
  const state: Record<SourceRole, {
    role: SourceRole
    descriptor: MediaDescriptor | null
    status: 'empty' | 'loading' | 'ready' | 'error'
    error: null
    timebase: null
    currentTime: number
    paused: boolean
    buffering: boolean
    seeking: boolean
    bufferedEnd: number
    volume: number
    muted: boolean
    quality: Array<{ id: number; label: string; height: number }>
    level: number
    autoLevel: number
    isLive: boolean
    attachMode: 'native' | 'hlsjs' | 'youtube-web' | null
    livePosition: number | null
    segmentDuration: number | null
    partTargetDuration: number | null
    firstFrame: boolean
  }> = {
    official: {
      role: 'official', descriptor: null, status: 'empty', error: null, timebase: null,
      currentTime: 0, paused: true, buffering: false, seeking: false, bufferedEnd: 0,
      volume: 0, muted: true, quality: [], level: -1, autoLevel: -1, isLive: false,
      attachMode: null, livePosition: null, segmentDuration: null, partTargetDuration: null, firstFrame: false,
    },
    commentary: {
      role: 'commentary', descriptor: null, status: 'empty', error: null, timebase: null,
      currentTime: 0, paused: true, buffering: false, seeking: false, bufferedEnd: 0,
      volume: 1, muted: false, quality: [], level: -1, autoLevel: -1, isLive: false,
      attachMode: null, livePosition: null, segmentDuration: null, partTargetDuration: null, firstFrame: false,
    },
  }
  let hooks: {
    onWebPlayerMuted?: (role: SourceRole, muted: boolean) => void | Promise<unknown>
    onWebPlayerCaptureFallback?: (role: SourceRole, maxWidth?: number) => Promise<{ dataUrl: string; width: number; height: number } | string>
  } = {}
  const listeners = new Set<() => void>()
  const emit = () => { for (const fn of listeners) fn() }

  const engine = {
    element: vi.fn((role: SourceRole) => elements[role]),
    controlTarget: vi.fn((role: SourceRole) => targets[role]),
    isWebPlayer: vi.fn((role: SourceRole) => state[role].descriptor?.kind === 'youtube-web'),
    isWebPlayerAd: vi.fn((role: SourceRole) => adPlaying[role]),
    setPlaybackRate: vi.fn((role: SourceRole, rate: number) => { targets[role].playbackRate = rate }),
    setWebPlayerHooks: vi.fn((next: typeof hooks) => { hooks = { ...hooks, ...next } }),
    subscribeWebFrames: vi.fn(() => () => {}),
    attachWebviewElement: vi.fn(),
    captureFrameAsync: vi.fn(async (role: SourceRole, maxWidth?: number) => {
      if (hooks.onWebPlayerCaptureFallback) {
        const res = await hooks.onWebPlayerCaptureFallback(role, maxWidth)
        return typeof res === 'string' ? res : res.dataUrl
      }
      return ''
    }),
    getState: vi.fn(() => ({ official: { ...state.official }, commentary: { ...state.commentary } })),
    snapshot: vi.fn((role: SourceRole) => state[role].status === 'ready'
      ? { role, currentTime: targets[role].currentTime, timebase: { kind: 'live' as const, seekableStart: 0, seekableEnd: 120 }, ready: true }
      : null),
    playbackSample: vi.fn(() => ({ currentTime: 100, rate: 1, busy: false, ready: true })),
    playbackRevisions: vi.fn(() => ({
      observationRevision: 0, generation: 1, mediaResetRevision: 0, discontinuities: 0, continuityRevision: 0,
      seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0,
    })),
    livePosition: vi.fn(() => null),
    hasActiveAudioTrack: vi.fn(() => true),
    load: vi.fn(async (role: SourceRole, descriptor: MediaDescriptor) => {
      state[role].descriptor = descriptor
      state[role].status = 'ready'
      state[role].attachMode = descriptor.kind === 'youtube-web' ? 'youtube-web' : 'hlsjs'
      state[role].firstFrame = true
      emit()
    }),
    unload: vi.fn((role: SourceRole) => {
      state[role].descriptor = null
      state[role].status = 'empty'
      state[role].attachMode = null
      state[role].firstFrame = false
      emit()
    }),
    setVolume: vi.fn((role: SourceRole, volume: number) => {
      targets[role].volume = volume
      state[role].volume = volume
    }),
    setMuted: vi.fn((role: SourceRole, muted: boolean) => {
      targets[role].muted = muted
      state[role].muted = muted
      if (state[role].descriptor?.kind === 'youtube-web') {
        void hooks.onWebPlayerMuted?.(role, muted)
      }
    }),
    subscribe: vi.fn((fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }),
    onLiveSeal: vi.fn(() => () => {}),
    onMediaReset: vi.fn(() => () => {}),
    onRecovered: vi.fn(() => () => {}),
    onReadinessDrop: vi.fn(() => () => {}),
    onPresentable: vi.fn(() => () => {}),
    patchDescriptor: vi.fn(),
    dispose: vi.fn(),
    // Test helpers:
    _state: state,
    _targets: targets,
    _adPlaying: adPlaying,
    _hooks: () => hooks,
  }
  return engine
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('youtubePlaybackMode settings', () => {
  it('defaults to auto, accepts auto/browser/native, rejects invalid values, and persists', () => {
    expect(DEFAULT_SETTINGS.youtubePlaybackMode).toBe('auto')
    expect(mergeSettings({}).youtubePlaybackMode).toBe('auto')
    for (const mode of ['auto', 'browser', 'native'] as const) {
      expect(mergeSettings({ youtubePlaybackMode: mode }).youtubePlaybackMode).toBe(mode)
    }
    for (const bad of [null, undefined, 'web', 'hls', 0, true, {}, []]) {
      expect(mergeSettings({ youtubePlaybackMode: bad } as unknown).youtubePlaybackMode).toBe('auto')
    }
    const storage = fakeStorage()
    saveSettings({ ...DEFAULT_SETTINGS, youtubePlaybackMode: 'browser' }, storage)
    expect(loadSettings(storage).youtubePlaybackMode).toBe('browser')
    saveSettings({ ...DEFAULT_SETTINGS, youtubePlaybackMode: 'native' }, storage)
    expect(loadSettings(storage).youtubePlaybackMode).toBe('native')
  })
})

describe('ApiClient YouTube web player wrappers', () => {
  it('forwards prepare, stop, mute, and capture IPC calls with typed args', async () => {
    const bridge = bridgeWith({
      ok: true,
      value: { url: 'https://www.youtube.com/watch?v=abc123', partition: YOUTUBE_WEB_PLAYER_PARTITION, loggedIn: true },
    })
    const client = new ApiClient({ bridge })

    await client.prepareYouTubeWebPlayer('official', 'https://youtu.be/abc123')
    expect(bridge.invoke).toHaveBeenLastCalledWith('prepareYouTubeWebPlayer', {
      role: 'official',
      input: 'https://youtu.be/abc123',
    })

    await client.stopYouTubeWebPlayer('official')
    expect(bridge.invoke).toHaveBeenLastCalledWith('stopYouTubeWebPlayer', { role: 'official' })

    await client.setYouTubeWebMuted('commentary', true)
    expect(bridge.invoke).toHaveBeenLastCalledWith('setYouTubeWebMuted', { role: 'commentary', muted: true })

    await client.captureYouTubeWebFrame('official')
    expect(bridge.invoke).toHaveBeenLastCalledWith('captureYouTubeWebFrame', { role: 'official' })

    await client.captureYouTubeWebFrame('official', 1280)
    expect(bridge.invoke).toHaveBeenLastCalledWith('captureYouTubeWebFrame', { role: 'official', maxWidth: 1280 })
  })
})

describe('Session YouTube web player integration', () => {
  it('switches YouTube source between native and browser modes and rejects non-YouTube roles', async () => {
    const engine = makeStubEngine()
    const stopBufferSpy = vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: { ok: true } })
    const prepareSpy = vi.spyOn(apiClient, 'prepareYouTubeWebPlayer').mockResolvedValue({
      ok: true,
      value: {
        url: 'https://www.youtube.com/watch?v=live123',
        partition: YOUTUBE_WEB_PLAYER_PARTITION,
        loggedIn: true,
        videoId: 'live123',
        channel: 'LCK',
      },
    })
    const stopWebSpy = vi.spyOn(apiClient, 'stopYouTubeWebPlayer').mockResolvedValue({ ok: true, value: { ok: true } })
    const muteWebSpy = vi.spyOn(apiClient, 'setYouTubeWebMuted').mockResolvedValue({ ok: true, value: { ok: true } })
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'youtube',
          channel: 'LCK',
          kind: 'hls',
          url: '/buffer/1/official/gen1/index.m3u8',
          label: 'YouTube LCK',
          requiresProxy: false,
          qualities: [{ id: '1080p60', label: '1080p60', height: 1080, fps: 60 }],
          quality: '1080p60',
          bufferGeneration: 1,
        },
      },
    })

    const session = new Session({
      engine: engine as unknown as MediaEngine,
      storage: fakeStorage(),
      createSampler: () => null,
    })

    // Non-YouTube role returns false
    await session.loadSource('official', {
      kind: 'hls',
      url: '/buffer/1/official/g0/index.m3u8',
      input: 'https://www.twitch.tv/lck',
      label: 'Twitch LCK',
      loop: false,
      viaProxy: false,
      platform: 'twitch',
    })
    expect(await session.switchYouTubePlaybackMode('official', 'browser')).toBe(false)
    expect(prepareSpy).not.toHaveBeenCalled()

    // Native YouTube -> Browser mode
    await session.loadSource('official', {
      kind: 'hls',
      url: '/buffer/1/official/g1/index.m3u8',
      input: 'https://www.youtube.com/watch?v=live123',
      label: 'YouTube LCK',
      loop: false,
      viaProxy: false,
      platform: 'youtube',
    })
    expect(session.isWebPlayer('official')).toBe(false)

    const toBrowser = await session.switchYouTubePlaybackMode('official', 'browser')
    expect(toBrowser).toBe(true)
    expect(prepareSpy).toHaveBeenCalledWith('official', 'https://www.youtube.com/watch?v=live123')
    expect(stopBufferSpy).toHaveBeenCalledWith('official')
    expect(session.isWebPlayer('official')).toBe(true)
    expect(engine._state.official.descriptor).toMatchObject({
      kind: 'youtube-web',
      url: 'https://www.youtube.com/watch?v=live123',
      platform: 'youtube',
      youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    })
    expect(muteWebSpy).toHaveBeenCalledWith('official', true)

    // Browser mode -> Native mode
    stopWebSpy.mockClear()
    const toNative = await session.switchYouTubePlaybackMode('official', 'native')
    expect(toNative).toBe(true)
    expect(stopWebSpy).toHaveBeenCalledWith('official')
    expect(resolveSpy).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=live123',
      'youtube',
      'official',
      undefined,
      true,
      undefined,
      undefined,
      true,
    )
    expect(session.isWebPlayer('official')).toBe(false)
    expect(engine._state.official.descriptor?.kind).toBe('hls')

    // Failed prepareYouTubeWebPlayer returns false and releases changingSources cleanly
    prepareSpy.mockResolvedValueOnce({ ok: false, code: 'invalid-url', message: '无效链接' })
    expect(await session.switchYouTubePlaybackMode('official', 'browser')).toBe(false)
    expect(session.isWebPlayer('official')).toBe(false)

    session.dispose()
  })

  it('calls stopYouTubeWebPlayer on replace with non-web, unloadSource, and dispose, but not when replacing web with web', async () => {
    const engine = makeStubEngine()
    vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: { ok: true } })
    const stopWebSpy = vi.spyOn(apiClient, 'stopYouTubeWebPlayer').mockResolvedValue({ ok: true, value: { ok: true } })
    vi.spyOn(apiClient, 'setYouTubeWebMuted').mockResolvedValue({ ok: true, value: { ok: true } })

    const session = new Session({
      engine: engine as unknown as MediaEngine,
      storage: fakeStorage(),
      createSampler: () => null,
    })

    const ytWebA: MediaDescriptor = {
      kind: 'youtube-web',
      url: 'https://www.youtube.com/watch?v=aaa',
      input: 'https://www.youtube.com/watch?v=aaa',
      label: 'YT A',
      loop: false,
      viaProxy: false,
      platform: 'youtube',
      youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    }
    const ytWebB: MediaDescriptor = {
      ...ytWebA,
      url: 'https://www.youtube.com/watch?v=bbb',
      input: 'https://www.youtube.com/watch?v=bbb',
      label: 'YT B',
    }
    const nativeDesc: MediaDescriptor = {
      kind: 'hls',
      url: 'https://example.com/live.m3u8',
      input: 'https://example.com/live.m3u8',
      label: 'Direct',
      loop: false,
      viaProxy: false,
      platform: 'direct',
    }

    await session.loadSource('official', ytWebA)
    expect(stopWebSpy).not.toHaveBeenCalled()

    // Replacing youtube-web with another youtube-web should not stop it
    await session.loadSource('official', ytWebB)
    expect(stopWebSpy).not.toHaveBeenCalled()

    // Replacing youtube-web with non-youtube-web stops web player
    await session.loadSource('official', nativeDesc)
    expect(stopWebSpy).toHaveBeenCalledTimes(1)
    expect(stopWebSpy).toHaveBeenCalledWith('official')

    // Unloading youtube-web stops web player
    stopWebSpy.mockClear()
    await session.loadSource('official', ytWebA)
    session.unloadSource('official')
    expect(stopWebSpy).toHaveBeenCalledTimes(1)
    expect(stopWebSpy).toHaveBeenCalledWith('official')

    // Disposing session stops any active youtube-web role
    stopWebSpy.mockClear()
    await session.loadSource('commentary', ytWebB)
    session.dispose()
    expect(stopWebSpy).toHaveBeenCalledTimes(1)
    expect(stopWebSpy).toHaveBeenCalledWith('commentary')
  })

  it('maps isWebPlayerAd into isRoleInCommercialBreak and wires capture fallback & double-layer mute hooks', async () => {
    const engine = makeStubEngine()
    vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: { ok: true } })
    vi.spyOn(apiClient, 'stopYouTubeWebPlayer').mockResolvedValue({ ok: true, value: { ok: true } })
    const muteWebSpy = vi.spyOn(apiClient, 'setYouTubeWebMuted').mockResolvedValue({ ok: true, value: { ok: true } })
    const captureSpy = vi.spyOn(apiClient, 'captureYouTubeWebFrame').mockResolvedValue({
      ok: true,
      value: { dataUrl: 'data:image/png;base64,AAAA', width: 1280, height: 720 },
    })

    const session = new Session({
      engine: engine as unknown as MediaEngine,
      storage: fakeStorage(),
      createSampler: () => null,
    })

    await session.loadSource('official', {
      kind: 'youtube-web',
      url: 'https://www.youtube.com/watch?v=adtest',
      input: 'https://www.youtube.com/watch?v=adtest',
      label: 'YT Ad',
      loop: false,
      viaProxy: false,
      platform: 'youtube',
      videoCodec: 'av1', // must NOT trigger verifyYoutubeCodec
      youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    })

    // Commercial break ad mapping
    const isCommercial = (session as unknown as { isRoleInCommercialBreak(role: SourceRole): boolean }).isRoleInCommercialBreak.bind(session)
    expect(isCommercial('official')).toBe(false)
    engine._adPlaying.official = true
    expect(isCommercial('official')).toBe(true)
    engine._adPlaying.official = false

    // Double-layer mute hook on unmute/mute
    muteWebSpy.mockClear()
    session.setMuted('official', false)
    expect(muteWebSpy).toHaveBeenCalledWith('official', false)
    session.setMuted('official', true)
    expect(muteWebSpy).toHaveBeenCalledWith('official', true)

    // Capture fallback hook
    const captured = await engine.captureFrameAsync('official', 640)
    expect(captureSpy).toHaveBeenCalledWith('official', 640)
    expect(captured).toBe('data:image/png;base64,AAAA')

    // Rate arbiter routes through setPlaybackRate instead of raw HTMLVideoElement
    session.rateArbiter.setLocalNudge('official', 1.05)
    expect(engine.setPlaybackRate).toHaveBeenCalledWith('official', 1.05)

    session.dispose()
  })
})

describe('FrameHashSampler web-frame ingestion', () => {
  class FakeWorker {
    onmessage: ((event: MessageEvent<HashResponse>) => void) | null = null
    onerror: (() => void) | null = null
    onmessageerror: (() => void) | null = null
    posted: HashRequest[] = []
    terminated = false
    postMessage(message: HashRequest): void {
      this.posted.push(message)
      if (message.type === 'frame') {
        queueMicrotask(() => {
          this.onmessage?.({
            data: { type: 'ack', id: message.id, role: message.role, epoch: message.epoch, seq: message.seq, accepted: true },
          } as MessageEvent<HashResponse>)
        })
      }
    }
    terminate(): void { this.terminated = true }
  }

  let workerInstance: FakeWorker | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    workerInstance = null
    vi.stubGlobal('Worker', class {
      constructor() {
        workerInstance = new FakeWorker()
        return workerInstance
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('subscribes to external web frames, maps guest wallTime, crops ROI, feeds worker, and unsubscribes on dispose', async () => {
    const videos: Record<SourceRole, HTMLVideoElement> = {
      official: document.createElement('video'),
      commentary: document.createElement('video'),
    }
    // Note: videos.official stays idle (paused=true, readyState=0, 0x0) while its virtual target is playing.
    const virtualOfficial: SamplerControlTarget = {
      paused: false,
      seeking: false,
      ended: false,
      readyState: 4,
      playbackRate: 1,
      videoWidth: 1920,
      videoHeight: 1080,
      currentTime: 50,
    }
    const virtualCommentary: SamplerControlTarget = {
      paused: false,
      seeking: false,
      ended: false,
      readyState: 4,
      playbackRate: 1,
      videoWidth: 1280,
      videoHeight: 720,
      currentTime: 48,
    }

    let isOfficialWeb = true
    let webListener: ((frame: WebSamplerFrame) => void) | null = null
    const unsubscribeSpy = vi.fn()
    const subscribeWebFrames = vi.fn((role: SourceRole, cb: (frame: WebSamplerFrame) => void) => {
      if (role === 'official') webListener = cb
      return unsubscribeSpy
    })

    const sampler = new FrameHashSampler({
      video: role => videos[role],
      controlTarget: role => role === 'official' ? virtualOfficial : virtualCommentary,
      isWebPlayer: role => role === 'official' && isOfficialWeb,
      subscribeWebFrames,
      revision: () => ({ sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 }),
      activeRoles: () => ['official', 'commentary'],
      config: () => ({
        regions: {
          official: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
          commentary: { x: 0, y: 0, w: 1, h: 1 },
        },
        masks: [],
      }),
      onStatus: () => {},
    })

    // Only official (web player) was subscribed
    expect(subscribeWebFrames).toHaveBeenCalledTimes(1)
    expect(subscribeWebFrames).toHaveBeenCalledWith('official', expect.any(Function), { maxWidth: 128, intervalMs: 66 })
    expect(sampler.isCapturing('official')).toBe(true)

    const srcPixels = new Uint8Array(128 * 72 * 4).fill(170)
    // Simulate guest performance.now() having a different origin (e.g. 500ms while host is at 10000ms)
    vi.advanceTimersByTime(10_000)
    webListener!({
      width: 128,
      height: 72,
      mediaTime: 50.0,
      wallTime: 500,
      pixels: srcPixels,
    })
    await vi.advanceTimersByTimeAsync(0)

    const frameMsgs = workerInstance!.posted.filter((m): m is Extract<HashRequest, { type: 'frame' }> => m.type === 'frame')
    expect(frameMsgs).toHaveLength(1)
    expect(frameMsgs[0]!.role).toBe('official')
    expect(frameMsgs[0]!.pts).toBe(50.0)
    // Cropped 50% x 50% of 128x72 -> 64x36
    expect(frameMsgs[0]!.width).toBe(64)
    expect(frameMsgs[0]!.height).toBe(36)
    expect(frameMsgs[0]!.pixels).toBeInstanceOf(Uint8ClampedArray)
    expect(frameMsgs[0]!.pixels.byteLength).toBe(64 * 36 * 4)
    expect(frameMsgs[0]!.pixels[0]).toBe(170)
    // Mapped wallTime is in host performance.now() domain (near current host time, not raw 500)
    expect(Math.abs(frameMsgs[0]!.wall - performance.now())).toBeLessThan(50)
    // Original buffer was NOT neutered or mutated
    expect(srcPixels.byteLength).toBe(128 * 72 * 4)

    // Second frame 100ms later advances guest wallTime cleanly
    vi.advanceTimersByTime(100)
    webListener!({
      width: 128,
      height: 72,
      mediaTime: 50.1,
      wallTime: 600,
      pixels: srcPixels,
    })
    await vi.advanceTimersByTimeAsync(0)
    const frameMsgs2 = workerInstance!.posted.filter((m): m is Extract<HashRequest, { type: 'frame' }> => m.type === 'frame')
    expect(frameMsgs2).toHaveLength(2)
    expect(frameMsgs2[1]!.wall - frameMsgs2[0]!.wall).toBeCloseTo(100, 0)

    // Switching official off web-player detaches subscription via refreshWebFrameSubscriptions
    isOfficialWeb = false
    sampler.refreshWebFrameSubscriptions()
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1)

    // Switching back re-subscribes, and dispose() cleans up
    isOfficialWeb = true
    sampler.refreshWebFrameSubscriptions()
    expect(subscribeWebFrames).toHaveBeenCalledTimes(2)
    sampler.dispose()
    expect(unsubscribeSpy).toHaveBeenCalledTimes(2)
  })

  it('does not trigger false resetShortWindow when web-player controlTarget.currentTime lags behind recent web-frame mediaTime', async () => {
    const videos: Record<SourceRole, HTMLVideoElement> = {
      official: document.createElement('video'),
      commentary: document.createElement('video'),
    }
    const virtualOfficial = {
      paused: false,
      seeking: false,
      ended: false,
      readyState: 4,
      playbackRate: 1,
      videoWidth: 1920,
      videoHeight: 1080,
      currentTime: 50.0,
    }
    const virtualCommentary: SamplerControlTarget = {
      paused: false,
      seeking: false,
      ended: false,
      readyState: 4,
      playbackRate: 1,
      videoWidth: 1280,
      videoHeight: 720,
      currentTime: 48.0,
    }

    let webListener: ((frame: WebSamplerFrame) => void) | null = null
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      controlTarget: role => role === 'official' ? virtualOfficial : virtualCommentary,
      isWebPlayer: role => role === 'official',
      subscribeWebFrames: (role, cb) => {
        if (role === 'official') webListener = cb
        return () => {}
      },
      revision: () => ({ sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 }),
      activeRoles: () => ['official', 'commentary'],
      config: () => ({
        regions: {
          official: { x: 0, y: 0, w: 1, h: 1 },
          commentary: { x: 0, y: 0, w: 1, h: 1 },
        },
        masks: [],
      }),
      onStatus: () => {},
    })

    const pixels = new Uint8Array(128 * 72 * 4).fill(90)
    vi.advanceTimersByTime(5_000)
    // Web frames advance smoothly to 50.60 while controlTarget.currentTime lags at 50.00 (-0.60 s > -0.25 s)
    for (let i = 0; i <= 6; i += 1) {
      webListener!({
        width: 128,
        height: 72,
        mediaTime: 50.0 + i * 0.1,
        wallTime: 1000 + i * 100,
        pixels,
      })
      vi.advanceTimersByTime(100)
      await vi.advanceTimersByTimeAsync(0)
    }

    // Start measure() while virtualOfficial.currentTime still lags at 50.00 (0.60 s behind 50.60).
    // observeControlPosition() runs synchronously at measure() entry before checking signal.aborted.
    await sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: true } })

    const resetsAfterLag = workerInstance!.posted.filter(m => m.type === 'reset' && m.role === 'official')
    expect(resetsAfterLag).toHaveLength(0)

    // A genuine large backward jump (> 1.5 s) still triggers a discontinuity reset
    virtualOfficial.currentTime = 45.0
    await sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: true } })

    const resetsAfterRealJump = workerInstance!.posted.filter(m => m.type === 'reset' && m.role === 'official')
    expect(resetsAfterRealJump.length).toBeGreaterThanOrEqual(1)

    sampler.dispose()
  })
})

describe('Session holdPair & AutoSync with YouTube web player', () => {
  it('skips pausing youtube-web roles during manual holdPair seeks while still holding native commentary', async () => {
    const engine = makeStubEngine()
    vi.spyOn(apiClient, 'stopBuffer').mockResolvedValue({ ok: true, value: { ok: true } })
    vi.spyOn(apiClient, 'stopYouTubeWebPlayer').mockResolvedValue({ ok: true, value: { ok: true } })
    vi.spyOn(apiClient, 'setYouTubeWebMuted').mockResolvedValue({ ok: true, value: { ok: true } })

    const seekSpy = vi.fn(async () => true)
    const engineWithSeek = Object.assign(engine, {
      seek: seekSpy,
      seekOutcomeSequence: vi.fn(() => 0),
      seekOutcomeFor: vi.fn(() => ({
        ok: true,
        dispatched: true,
        settled: true,
        clean: true,
        generation: 1,
        reason: 'landed' as const,
      })),
    })

    const session = new Session({
      engine: engineWithSeek as unknown as MediaEngine,
      storage: fakeStorage(),
      createSampler: () => null,
    })

    await session.loadSource('official', {
      kind: 'youtube-web',
      url: 'https://www.youtube.com/watch?v=holdtest',
      input: 'https://www.youtube.com/watch?v=holdtest',
      label: 'YT Official',
      loop: false,
      viaProxy: false,
      platform: 'youtube',
      youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    })
    await session.loadSource('commentary', {
      kind: 'hls',
      url: '/buffer/1/commentary/g1/index.m3u8',
      input: 'https://www.douyu.com/9999',
      label: 'Commentary',
      loop: false,
      viaProxy: false,
      platform: 'douyu',
    })

    const seekAuto = (session as unknown as {
      seekAutomaticallyDetailed(role: SourceRole, target: number, holdPair: boolean): Promise<{ ok: boolean }>
    }).seekAutomaticallyDetailed.bind(session)

    await seekAuto('official', 95, true)
    // Official (youtube-web) was NOT paused/resumed; native commentary WAS paused and resumed
    expect(engine._targets.official.pause).not.toHaveBeenCalled()
    expect(engine._targets.official.play).not.toHaveBeenCalled()
    expect(engine._targets.commentary.pause).toHaveBeenCalledTimes(1)
    expect(engine._targets.commentary.play).toHaveBeenCalledTimes(1)

    session.dispose()
  })

  it('completes AutoSync settlePlayback + verifyAndCorrect with VirtualVideoElement at 250ms IPC cadence', async () => {
    let clockMs = 10_000
    let guestOfficialTime = 1240.0
    let commentaryTime = 1230.0
    let seekRevision = 0
    let nativeSeekRevision = 0
    let liveEdge = 1245.0
    const commands: YouTubeHostToGuestMessage[] = []

    const makeSnapshot = (overrides: Partial<YouTubeWebPlayerStateSnapshot> = {}): YouTubeWebPlayerStateSnapshot => ({
      currentTime: guestOfficialTime,
      duration: Number.POSITIVE_INFINITY,
      paused: false,
      seeking: false,
      ended: false,
      readyState: 4,
      playbackRate: 1,
      volume: 1,
      muted: true,
      videoWidth: 1920,
      videoHeight: 1080,
      buffered: [[Math.max(0, guestOfficialTime - 20), liveEdge]],
      seekable: [[0, liveEdge]],
      isLive: true,
      liveEdge,
      adPlaying: false,
      qualityId: 'hd1080',
      availableQualities: [],
      droppedVideoFrames: 0,
      totalVideoFrames: 600,
      ...overrides,
    })

    let pendingGuestSeek: { target: number; completeAtMs: number } | null = null
    const virtualOfficial = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=live123',
      initialMuted: true,
      now: () => clockMs,
      sendCommand: cmd => {
        commands.push(cmd)
        if (cmd.type === 'seek') {
          // Simulate YouTube DVR seek settling ~200ms later
          pendingGuestSeek = { target: cmd.target, completeAtMs: clockMs + 200 }
        }
      },
    })

    // Seed initial playing snapshots so VirtualVideoElement observes active movement
    virtualOfficial.applySnapshot(makeSnapshot({ currentTime: 1239.75 }), 'playing')
    clockMs += 250
    guestOfficialTime = 1240.0
    liveEdge = 1245.25
    virtualOfficial.applySnapshot(makeSnapshot({ currentTime: guestOfficialTime }), 'timeupdate')

    let lastGuestEmitMs = clockMs
    const advanceSim = (ms: number): void => {
      const steps = Math.max(1, Math.ceil(ms / 50))
      const dtMs = ms / steps
      for (let i = 0; i < steps; i += 1) {
        clockMs += dtMs
        const dtSec = dtMs / 1000
        commentaryTime += dtSec
        liveEdge += dtSec
        if (pendingGuestSeek) {
          if (clockMs >= pendingGuestSeek.completeAtMs) {
            guestOfficialTime = pendingGuestSeek.target
            pendingGuestSeek = null
            lastGuestEmitMs = clockMs
            virtualOfficial.applySnapshot(makeSnapshot({ currentTime: guestOfficialTime, seeking: false }), 'seeked')
          }
        } else {
          guestOfficialTime += dtSec * virtualOfficial.playbackRate
          // Emit guest IPC snapshots strictly at 250 ms cadence (matching Chromium timeupdate)
          if (clockMs - lastGuestEmitMs >= 250) {
            lastGuestEmitMs = clockMs
            virtualOfficial.applySnapshot(makeSnapshot({ currentTime: guestOfficialTime }), 'timeupdate')
          }
        }
      }
    }

    let measureCalls = 0
    const controller = new AutoSyncController({
      measureFrames: async ({ appliedOffsetSeconds }) => {
        measureCalls += 1
        // Initial measurement sees official 5.0 s ahead of commentary; after 5.0 s rewind, residual is ~0 s
        const trueContentGap = (guestOfficialTime - commentaryTime) - 5.0
        const residual = Math.round(trueContentGap * 1000) / 1000
        const total = Math.round((appliedOffsetSeconds + residual) * 1000) / 1000
        return {
          samples: { official: 30, commentary: 30 },
          estimate: {
            status: 'ok',
            residualSeconds: residual,
            totalOffsetSeconds: total,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
            confidence: 0.99,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 25,
            commentaryEvents: 25,
          },
        }
      },
      sample: async () => {},
      snapshot: role => {
        if (role === 'official') {
          const tb = readTimebase(virtualOfficial, true)
          return tb ? { role, currentTime: virtualOfficial.currentTime, timebase: tb, ready: true } : null
        }
        return {
          role,
          currentTime: commentaryTime,
          timebase: { kind: 'live', seekableStart: 1000, seekableEnd: commentaryTime + 5 },
          ready: true,
        }
      },
      playbackState: role => {
        if (role === 'official') {
          return {
            paused: virtualOfficial.paused,
            seeking: virtualOfficial.seeking,
            ended: virtualOfficial.ended,
            readyState: virtualOfficial.readyState,
            busy: false,
            observationRevision: 0,
            discontinuities: 0,
            generation: 1,
            continuityRevision: 0,
            seekRevision,
            nativeSeekRevision,
            playbackRate: virtualOfficial.playbackRate,
          }
        }
        return {
          paused: false,
          seeking: false,
          ended: false,
          readyState: 4,
          busy: false,
          observationRevision: 0,
          discontinuities: 0,
          generation: 1,
          continuityRevision: 0,
          seekRevision: 0,
          nativeSeekRevision: 0,
          playbackRate: 1,
        }
      },
      seek: async () => true,
      seekManualDetailed: async (role, target) => {
        if (role === 'official') {
          seekRevision += 1
          nativeSeekRevision += 1
          virtualOfficial.currentTime = target
          // Wait for guest seek settlement without pausing official
          advanceSim(250)
        }
        return { ok: true, dispatched: true, settled: !virtualOfficial.seeking, clean: true, generation: 1, reason: 'landed' }
      },
      setPlaybackRate: (role, rate) => {
        if (role === 'official') virtualOfficial.playbackRate = rate
      },
      now: () => clockMs,
      monotonicNow: () => clockMs,
      sleep: async ms => { advanceSim(ms) },
    })

    const result = await controller.run({ official: 0, commentary: 0 }, 'manual')
    expect(result.failure).toBeNull()
    expect(result.phase).toBe('done')
    expect(result.applied).toBe(true)
    expect(result.divergence).not.toBeNull()
    expect(result.divergence!).toBeLessThanOrEqual(0.15)
    expect(measureCalls).toBeGreaterThanOrEqual(2)
    expect(commands.some(cmd => cmd.type === 'seek')).toBe(true)
    expect(commands.some(cmd => cmd.type === 'pause')).toBe(false)

    // DVR-disabled stream (seekable = [[ct, ct]]) fails cleanly as not-ready instead of hanging on seek
    virtualOfficial.applySnapshot(makeSnapshot({ seekable: [[guestOfficialTime, guestOfficialTime]] }), 'timeupdate')
    expect(readTimebase(virtualOfficial, true)).toBeNull()
    const dvrOffResult = await controller.run({ official: 0, commentary: 0 }, 'manual')
    expect(dvrOffResult.phase).toBe('failed')
    expect(dvrOffResult.failure?.kind).toBe('not-ready')
  })
})

