import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
  YOUTUBE_WEB_PLAYER_HOST_CHANNEL,
  YOUTUBE_WEB_PLAYER_PARTITION,
  type YouTubeGuestToHostMessage,
  type YouTubeHostToGuestMessage,
  type YouTubeWebPlayerStateSnapshot,
} from '../../electron/youtubeWebPlayerContracts'
import type { MediaDescriptor } from '../core/types'
import { MediaEngine } from './mediaEngine'
import { PlaybackControls } from './playbackControls'
import { AUTO_QUALITY } from './quality'
import {
  mapYouTubeWebQualities,
  SyntheticTimeRanges,
  VirtualVideoElement,
  YouTubeWebPlayerAttachment,
  type ElectronWebviewLike,
  type WebFrame,
} from './youtubeWebPlayer'

function makeSnapshot(
  overrides: Partial<YouTubeWebPlayerStateSnapshot> = {},
): YouTubeWebPlayerStateSnapshot {
  return {
    currentTime: 120,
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
    buffered: [[100, 148]],
    seekable: [[0, 150]],
    isLive: true,
    liveEdge: 150,
    adPlaying: false,
    qualityId: 'hd1080',
    availableQualities: [
      { id: 'hd720', label: '720p60', height: 720, fps: 60, isPlayable: true },
      { id: 'hd2160', label: '2160p60', height: 2160, fps: 60, isPlayable: true },
      { id: 'hd1080', label: '1080p60', height: 1080, fps: 60, isPlayable: true },
    ],
    droppedVideoFrames: 2,
    totalVideoFrames: 600,
    videoId: 'abc123XYZ09',
    title: 'Live Match',
    author: 'Official Channel',
    videoCodec: 'vp9',
    ...overrides,
  }
}

interface MockWebview extends ElectronWebviewLike {
  sent: Array<{ channel: string; message: YouTubeHostToGuestMessage }>
  emitDomReady: () => void
  emitGuestMessage: (message: YouTubeGuestToHostMessage, channel?: string) => void
  emitDidFailLoad: (details: { errorCode?: number; errorDescription?: string; isMainFrame?: boolean }) => void
  emitRenderProcessGone: () => void
}

function createMockWebview(options: { throwUntilReady?: boolean } = {}): MockWebview {
  const el = document.createElement('div') as unknown as MockWebview
  let domReady = !options.throwUntilReady
  el.sent = []
  el.send = (channel: string, ...args: unknown[]) => {
    if (!domReady) {
      throw new Error('The WebView must be attached to the DOM and the dom-ready event emitted')
    }
    el.sent.push({ channel, message: args[0] as YouTubeHostToGuestMessage })
  }
  el.emitDomReady = () => {
    domReady = true
    el.dispatchEvent(new Event('dom-ready'))
  }
  el.emitGuestMessage = (message, channel = YOUTUBE_WEB_PLAYER_HOST_CHANNEL) => {
    const event = new Event('ipc-message') as Event & { channel: string; args: unknown[] }
    event.channel = channel
    event.args = [message]
    el.dispatchEvent(event)
  }
  el.emitDidFailLoad = (details) => {
    const event = new Event('did-fail-load') as Event & typeof details
    Object.assign(event, details)
    el.dispatchEvent(event)
  }
  el.emitRenderProcessGone = () => {
    el.dispatchEvent(new Event('render-process-gone'))
  }
  return el
}

function youtubeWebDescriptor(overrides: Partial<MediaDescriptor> = {}): MediaDescriptor {
  return {
    kind: 'youtube-web',
    url: 'https://www.youtube.com/watch?v=abc123XYZ09',
    input: 'https://www.youtube.com/watch?v=abc123XYZ09',
    label: 'YouTube 直播',
    loop: false,
    viaProxy: false,
    platform: 'youtube',
    youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    ...overrides,
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const engines: MediaEngine[] = []
function makeEngine(...args: ConstructorParameters<typeof MediaEngine>): MediaEngine {
  const engine = new MediaEngine(...args)
  engines.push(engine)
  return engine
}

afterEach(() => {
  while (engines.length > 0) engines.pop()?.dispose()
  vi.useRealTimers()
})

describe('SyntheticTimeRanges', () => {
  it('filters invalid tuples and enforces bounds checks', () => {
    const ranges = new SyntheticTimeRanges([
      [10, 25],
      [30, 20], // inverted -> dropped
      [Number.NaN, 50], // non-finite -> dropped
      [40, 80],
    ])
    expect(ranges.length).toBe(2)
    expect(ranges.start(0)).toBe(10)
    expect(ranges.end(0)).toBe(25)
    expect(ranges.start(1)).toBe(40)
    expect(ranges.end(1)).toBe(80)
    expect(() => ranges.start(-1)).toThrow()
    expect(() => ranges.end(2)).toThrow()
    expect(() => ranges.start(0.5)).toThrow()
  })
})

describe('mapYouTubeWebQualities', () => {
  it('sorts highest-first, prefixes AUTO_QUALITY, and excludes auto/unplayable/duplicates', () => {
    const mapped = mapYouTubeWebQualities([
      { id: 'auto', label: '自动', height: 0 },
      { id: 'hd720', label: '720p60', height: 720, fps: 60, isPlayable: true },
      { id: 'hd2160', label: '2160p60', height: 2160, fps: 60, isPlayable: true },
      { id: 'hd1080', label: '1080p', height: 1080, fps: 30, isPlayable: true },
      { id: 'hd1080', label: '1080p dup', height: 1080, fps: 60, isPlayable: true },
      { id: 'hd1440', label: '1440p60', height: 1440, fps: 60, isPlayable: false },
    ])

    expect(mapped.options).toEqual([
      AUTO_QUALITY,
      { level: 0, label: '2160p60' },
      { level: 1, label: '1080p', detail: '30fps' },
      { level: 2, label: '720p60' },
    ])
    expect(mapped.idByLevel.get(0)).toBe('hd2160')
    expect(mapped.idByLevel.get(1)).toBe('hd1080')
    expect(mapped.idByLevel.get(2)).toBe('hd720')
    expect(mapped.levelById.get('hd2160')).toBe(0)
    expect(mapped.levelById.get('hd1440')).toBeUndefined()
  })
})

describe('VirtualVideoElement', () => {
  it('tracks snapshot state and dispatches host commands for controls', async () => {
    const commands: YouTubeHostToGuestMessage[] = []
    const mutedChanges: boolean[] = []
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      initialVolume: 0.8,
      initialMuted: true,
      sendCommand: cmd => commands.push(cmd),
      onMutedChange: muted => mutedChanges.push(muted),
    })

    expect(video.currentSrc).toBe('https://www.youtube.com/watch?v=abc123XYZ09')
    expect(video.getAttribute('src')).toBe('https://www.youtube.com/watch?v=abc123XYZ09')
    expect(video.getAttribute('id')).toBeNull()

    const events: string[] = []
    for (const name of ['loadedmetadata', 'loadeddata', 'durationchange', 'play', 'playing', 'volumechange', 'ratechange']) {
      video.addEventListener(name, () => events.push(name))
    }

    video.applySnapshot(makeSnapshot())
    expect(video.readyState).toBe(4)
    expect(video.duration).toBe(Number.POSITIVE_INFINITY)
    expect(video.currentTime).toBe(120)
    expect(video.buffered.end(0)).toBe(148)
    expect(video.seekable.end(0)).toBe(150)
    expect(video.liveEdge).toBe(150)
    expect(video.adPlaying).toBe(false)
    expect(video.getVideoPlaybackQuality()).toEqual({ droppedVideoFrames: 2, totalVideoFrames: 600 })
    expect(events).toContain('loadedmetadata')
    expect(events).toContain('loadeddata')
    expect(events).toContain('play')
    expect(events).toContain('playing')

    await video.play()
    video.pause()
    video.volume = 0.5
    video.muted = false
    video.playbackRate = 1.25
    video.seekLive()
    video.requestState()

    expect(commands).toEqual([
      { type: 'play' },
      { type: 'pause' },
      { type: 'set-volume', volume: 0.5 },
      { type: 'set-muted', muted: false },
      { type: 'set-rate', rate: 1.25 },
      { type: 'seek-live' },
      { type: 'request-state' },
    ])
    expect(mutedChanges).toEqual([false])
  })

  it('guards against stale pre-seek snapshots and suppresses duplicate seeking events', () => {
    const commands: YouTubeHostToGuestMessage[] = []
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      sendCommand: cmd => commands.push(cmd),
    })
    video.applySnapshot(makeSnapshot({ currentTime: 120, seeking: false }))

    let seekingCount = 0
    let seekedCount = 0
    video.addEventListener('seeking', () => { seekingCount += 1 })
    video.addEventListener('seeked', () => { seekedCount += 1 })

    video.currentTime = 80
    expect(commands.at(-1)).toEqual({ type: 'seek', target: 80 })
    expect(video.seeking).toBe(true)
    expect(seekingCount).toBe(1)

    // Stale pre-seek snapshot arrives before guest processes seek: must NOT settle early!
    video.applySnapshot(makeSnapshot({ currentTime: 120.2, seeking: false }), 'timeupdate')
    expect(video.seeking).toBe(true)
    expect(seekedCount).toBe(0)

    // Guest begins seeking: must NOT emit a duplicate seeking event.
    video.applySnapshot(makeSnapshot({ currentTime: 80, seeking: true }), 'seeking')
    expect(video.seeking).toBe(true)
    expect(seekingCount).toBe(1)

    // Guest finishes seeking: settles cleanly and emits seeked once.
    video.applySnapshot(makeSnapshot({ currentTime: 80.05, seeking: false }), 'seeked')
    expect(video.seeking).toBe(false)
    expect(video.currentTime).toBe(80.05)
    expect(seekedCount).toBe(1)
  })

  it('enforces playbackRate guard with cooldown and yields at the live edge', () => {
    let clock = 1000
    const commands: YouTubeHostToGuestMessage[] = []
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      sendCommand: cmd => commands.push(cmd),
      now: () => clock,
    })
    video.applySnapshot(makeSnapshot({ currentTime: 100, liveEdge: 150, isLive: true }))

    // Clamps out-of-range rates to [0.25, 2.0].
    video.playbackRate = 3.5
    expect(video.playbackRate).toBe(2.0)
    expect(commands.at(-1)).toEqual({ type: 'set-rate', rate: 2.0 })

    video.playbackRate = 1.1
    commands.length = 0

    // Guest unexpectedly resets playbackRate to 1.0 away from live edge -> guard re-asserts!
    video.applySnapshot(makeSnapshot({ currentTime: 100, liveEdge: 150, playbackRate: 1 }))
    expect(commands).toEqual([{ type: 'set-rate', rate: 1.1 }])

    // Inside 250ms cooldown -> does not spam.
    clock += 100
    video.applySnapshot(makeSnapshot({ currentTime: 100.1, liveEdge: 150, playbackRate: 1 }))
    expect(commands).toHaveLength(1)

    // After cooldown -> re-asserts again.
    clock += 200
    video.applySnapshot(makeSnapshot({ currentTime: 100.3, liveEdge: 150, playbackRate: 1 }))
    expect(commands).toHaveLength(2)

    // Near live edge with desiredRate > 1 -> yields cleanly to 1.0 instead of fighting YouTube.
    clock += 300
    video.applySnapshot(makeSnapshot({ currentTime: 149.2, liveEdge: 150, playbackRate: 1, isLive: true }))
    expect(commands).toHaveLength(2)
    expect(video.playbackRate).toBe(1)
    expect(video.desiredRate).toBe(1)
  })

  it('re-asserts mute when guest unexpectedly unmutes while muted is desired', () => {
    let clock = 1000
    const commands: YouTubeHostToGuestMessage[] = []
    const mutedCalls: boolean[] = []
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      initialMuted: true,
      sendCommand: cmd => commands.push(cmd),
      onMutedChange: muted => mutedCalls.push(muted),
      now: () => clock,
    })

    video.applySnapshot(makeSnapshot({ muted: false }))
    expect(video.muted).toBe(true)
    expect(commands).toEqual([{ type: 'set-muted', muted: true }])
    expect(mutedCalls).toEqual([true])

    clock += 500
    video.muted = false
    expect(video.muted).toBe(false)
    video.applySnapshot(makeSnapshot({ muted: false }))
    expect(video.muted).toBe(false)
  })

  it('interpolates currentTime monotonically across 250ms IPC cadence for 100ms settlePlayback polling', () => {
    let clock = 1000
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      sendCommand: () => {},
      now: () => clock,
    })

    // First playable snapshot at live edge establishes baseline without extrapolating prematurely.
    video.applySnapshot(makeSnapshot({
      currentTime: 1240.0,
      liveEdge: 1240.0,
      seekable: [[0, 1240.0]],
      buffered: [[1230, 1244.0]],
    }))
    expect(video.currentTime).toBe(1240.0)

    // Second advancing snapshot (250ms later) proves playback is advancing and unlocks interpolation.
    clock += 250
    video.applySnapshot(makeSnapshot({
      currentTime: 1240.25,
      liveEdge: 1240.25,
      seekable: [[0, 1240.25]],
      buffered: [[1230, 1244.25]],
    }), 'timeupdate')

    // Simulate AutoSync.settlePlayback polling every 100ms while guest IPC only ticks every 250ms
    // (including a 15ms IPC arrival jitter on the 500ms tick).
    let prev = video.currentTime
    const deltas: number[] = []
    for (let step = 1; step <= 6; step += 1) {
      clock += 100
      if (step === 3) {
        // 300ms elapsed since t=1250; guest reports 285ms advance (15ms IPC transit jitter).
        video.applySnapshot(makeSnapshot({
          currentTime: 1240.535,
          liveEdge: 1240.535,
          seekable: [[0, 1240.535]],
          buffered: [[1230, 1244.535]],
        }), 'timeupdate')
      } else if (step === 5) {
        video.applySnapshot(makeSnapshot({
          currentTime: 1240.75,
          liveEdge: 1240.75,
          seekable: [[0, 1240.75]],
          buffered: [[1230, 1244.75]],
        }), 'timeupdate')
      }
      const next = video.currentTime
      const delta = next - prev
      deltas.push(delta)
      // Must pass settlePlayback's [0.025, 0.25] band on every single 100ms tick without stepping backward.
      expect(delta).toBeGreaterThanOrEqual(0.025)
      expect(delta).toBeLessThanOrEqual(0.25)
      prev = next
    }
    expect(deltas).toHaveLength(6)
  })

  it('freezes interpolation at the 0.6s cap, on unchanged polls (>=350ms), on stall/pause events, and at VOD duration', () => {
    let clock = 2000
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      sendCommand: () => {},
      now: () => clock,
    })

    // Unlock interpolation with two advancing snapshots.
    video.applySnapshot(makeSnapshot({ currentTime: 100.0, liveEdge: 150, seekable: [[0, 150]] }))
    clock += 250
    video.applySnapshot(makeSnapshot({ currentTime: 100.25, liveEdge: 150, seekable: [[0, 150]] }), 'timeupdate')

    // 1. Cap at +0.6s when no new snapshots arrive.
    clock += 500
    expect(video.currentTime).toBeCloseTo(100.75, 5)
    clock += 200 // total +700ms since anchor
    expect(video.currentTime).toBeCloseTo(100.85, 5)
    clock += 300 // total +1000ms -> still capped at +0.6s (delta === 0)
    expect(video.currentTime).toBeCloseTo(100.85, 5)

    // 2. Unchanged snapshot after >= 350ms freezes immediately.
    video.applySnapshot(makeSnapshot({ currentTime: 100.25, liveEdge: 150, seekable: [[0, 150]] }))
    expect(video.currentTime).toBe(100.25)
    clock += 200
    expect(video.currentTime).toBe(100.25)

    // 3. Re-advance, then `waiting` event freezes immediately.
    clock += 100
    video.applySnapshot(makeSnapshot({ currentTime: 100.6, liveEdge: 150, seekable: [[0, 150]] }), 'timeupdate')
    clock += 100
    expect(video.currentTime).toBeCloseTo(100.7, 5)
    video.applySnapshot(makeSnapshot({ currentTime: 100.7, readyState: 2, liveEdge: 150, seekable: [[0, 150]] }), 'waiting')
    clock += 200
    expect(video.currentTime).toBe(100.7)

    // 4. VOD clamps strictly to duration.
    video.applySnapshot(makeSnapshot({
      isLive: false,
      liveEdge: null,
      duration: 200,
      currentTime: 199.6,
      readyState: 4,
      seekable: [[0, 200]],
    }))
    clock += 200
    video.applySnapshot(makeSnapshot({
      isLive: false,
      liveEdge: null,
      duration: 200,
      currentTime: 199.8,
      readyState: 4,
      seekable: [[0, 200]],
    }), 'timeupdate')
    clock += 400
    expect(video.currentTime).toBe(200)
  })

  it('auto-clears stale pre-seek guard after 1200ms so ignored/clamped seeks never wedge seeking=true', () => {
    let clock = 5000
    const video = new VirtualVideoElement({
      currentSrc: 'https://www.youtube.com/watch?v=abc123XYZ09',
      sendCommand: () => {},
      now: () => clock,
    })
    video.applySnapshot(makeSnapshot({ currentTime: 120, seeking: false }))

    let seekedCount = 0
    video.addEventListener('seeked', () => { seekedCount += 1 })

    video.currentTime = 80
    expect(video.seeking).toBe(true)

    // Within 1200ms: stale snapshot at 120.2 does NOT settle early.
    clock += 600
    video.applySnapshot(makeSnapshot({ currentTime: 120.2, seeking: false }), 'timeupdate')
    expect(video.seeking).toBe(true)
    expect(seekedCount).toBe(0)

    // Past 1200ms: guard expires so an ignored DVR seek does not wedge seeking=true forever.
    clock += 700
    video.applySnapshot(makeSnapshot({ currentTime: 120.9, seeking: false }), 'timeupdate')
    expect(video.seeking).toBe(false)
    expect(video.currentTime).toBe(120.9)
    expect(seekedCount).toBe(1)
  })
})

describe('YouTubeWebPlayerAttachment', () => {
  it('queues commands before dom-ready, flushes them on dom-ready, and maps quality/ad/frames', async () => {
    let clock = 5000
    const onQualityOptions = vi.fn()
    const onLevelSwitch = vi.fn()
    const onAdStateChange = vi.fn()
    const onFirstFrame = vi.fn()
    const onError = vi.fn()
    const frames: WebFrame[] = []

    const attachment = new YouTubeWebPlayerAttachment({
      url: 'https://www.youtube.com/watch?v=abc123XYZ09',
      initialVolume: 0.7,
      initialMuted: true,
      readyTimeoutMs: 0,
      now: () => clock,
      handlers: {
        onQualityOptions,
        onLevelSwitch,
        onAdStateChange,
        onFirstFrame,
        onError,
        onFrame: frame => frames.push(frame),
      },
    })

    // Queue commands before webview is bound or dom-ready.
    await attachment.video.play()
    attachment.setFrameSampling({ enabled: true, maxWidth: 128, intervalMs: 50 })

    const webview = createMockWebview({ throwUntilReady: true })
    attachment.bindWebview(webview)
    expect(webview.sent).toHaveLength(0)

    // dom-ready syncs initial state and flushes queued commands.
    webview.emitDomReady()
    expect(webview.sent.every(item => item.channel === YOUTUBE_WEB_PLAYER_GUEST_CHANNEL)).toBe(true)
    const sentTypes = webview.sent.map(item => item.message.type)
    expect(sentTypes).toContain('set-muted')
    expect(sentTypes).toContain('set-volume')
    expect(sentTypes).toContain('set-frame-sampling')
    expect(sentTypes).toContain('request-state')
    expect(sentTypes).toContain('play')

    // Guest sends ready + first-frame + ad toggle + frame payload.
    webview.emitGuestMessage({ type: 'ready', state: makeSnapshot() })
    expect(onQualityOptions).toHaveBeenCalledTimes(1)
    expect(onQualityOptions.mock.calls[0]![0]).toEqual([
      AUTO_QUALITY,
      { level: 0, label: '2160p60' },
      { level: 1, label: '1080p60' },
      { level: 2, label: '720p60' },
    ])
    expect(onLevelSwitch).toHaveBeenCalledWith(-1, 1)

    // Selecting level 0 maps to 'hd2160'.
    webview.sent.length = 0
    attachment.setLevel(0)
    expect(webview.sent).toEqual([
      { channel: YOUTUBE_WEB_PLAYER_GUEST_CHANNEL, message: { type: 'set-quality', qualityId: 'hd2160' } },
    ])

    // Selecting level -1 maps back to 'auto'.
    webview.sent.length = 0
    attachment.setLevel(-1)
    expect(webview.sent).toEqual([
      { channel: YOUTUBE_WEB_PLAYER_GUEST_CHANNEL, message: { type: 'set-quality', qualityId: 'auto' } },
    ])

    // First-frame and ad state transitions.
    webview.emitGuestMessage({ type: 'first-frame', state: makeSnapshot({ adPlaying: true }) })
    expect(onFirstFrame).toHaveBeenCalledTimes(1)
    expect(onAdStateChange).toHaveBeenCalledWith(true)
    expect(attachment.video.adPlaying).toBe(true)

    webview.emitGuestMessage({ type: 'state', state: makeSnapshot({ adPlaying: false }) })
    expect(onAdStateChange).toHaveBeenCalledWith(false)

    // Frame forwarding converts Uint8Array -> Uint8ClampedArray and maps wallTime to host clock.
    const rawPixels = new Uint8Array(4 * 2 * 4).fill(200)
    webview.emitGuestMessage({
      type: 'frame',
      frame: { width: 4, height: 2, mediaTime: 121.5, wallTime: 1000, pixels: rawPixels },
    })
    clock += 66
    webview.emitGuestMessage({
      type: 'frame',
      frame: { width: 4, height: 2, mediaTime: 121.566, wallTime: 1066, pixels: rawPixels },
    })
    expect(frames).toHaveLength(2)
    expect(frames[0]!.pixels).toBeInstanceOf(Uint8ClampedArray)
    expect(frames[0]!.pixels[0]).toBe(200)
    expect(frames[0]!.mediaTime).toBe(121.5)
    expect(frames[0]!.wallTime).toBe(5000)
    expect(frames[1]!.wallTime).toBe(5066)
    // Frame payloads also advance the virtual clock anchor smoothly (~15 Hz).
    expect(attachment.video.currentTime).toBeCloseTo(121.566, 3)
    clock += 100
    expect(attachment.video.currentTime).toBeCloseTo(121.666, 3)

    // Ignore ERR_ABORTED (-3) and subframe failures; report main-frame failure and render-process-gone.
    webview.emitDidFailLoad({ errorCode: -3, isMainFrame: true })
    webview.emitDidFailLoad({ errorCode: -105, isMainFrame: false })
    expect(onError).not.toHaveBeenCalled()

    webview.emitDidFailLoad({ errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', isMainFrame: true })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![0]).toMatchObject({
      fatal: true,
      detail: { code: 'playback-error', errorCode: -105 },
    })

    webview.emitRenderProcessGone()
    expect(onError).toHaveBeenCalledTimes(2)
    expect(onError.mock.calls[1]![0]).toMatchObject({
      fatal: true,
      detail: { code: 'playback-error', reason: 'render-process-gone' },
    })

    // Guest error preserves structured error code in detail.code (e.g. login-required).
    webview.emitGuestMessage({
      type: 'error',
      fatal: true,
      code: 'login-required',
      message: 'Sign in to confirm you’re not a bot',
    })
    expect(onError).toHaveBeenCalledTimes(3)
    expect(onError.mock.calls[2]![0]).toMatchObject({
      fatal: true,
      detail: { code: 'login-required' },
    })

    attachment.destroy()
  })

  it('emits player-timeout detail.code when webview never emits dom-ready (default 12s timeout)', async () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const attachment = new YouTubeWebPlayerAttachment({
      url: 'https://www.youtube.com/watch?v=abc123XYZ09',
      handlers: { onError },
    })
    const webview = createMockWebview({ throwUntilReady: true })
    attachment.bindWebview(webview)
    // Never emit dom-ready (e.g. will-attach-webview denied or navigation hung).
    await vi.advanceTimersByTimeAsync(11_900)
    expect(onError).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(200)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![0]).toMatchObject({
      fatal: true,
      detail: { code: 'player-timeout' },
    })
    attachment.destroy()
  })

  it('ignores premature ready at readyState === 0 or videoWidth === 0 and keeps timeout armed', async () => {
    vi.useFakeTimers()
    const onReady = vi.fn()
    const onError = vi.fn()
    const attachment = new YouTubeWebPlayerAttachment({
      url: 'https://www.youtube.com/watch?v=abc123XYZ09',
      readyTimeoutMs: 200,
      handlers: { onReady, onError },
    })
    const webview = createMockWebview({ throwUntilReady: true })
    attachment.bindWebview(webview)
    webview.emitDomReady()

    // Premature ready with readyState=0 / videoWidth=0 must NOT cancel timeout or trigger onReady.
    webview.emitGuestMessage({
      type: 'ready',
      state: makeSnapshot({ readyState: 0, videoWidth: 0, videoHeight: 0 }),
    })
    webview.emitGuestMessage({
      type: 'state',
      state: makeSnapshot({ readyState: 1, videoWidth: 0, videoHeight: 0 }),
    })
    expect(onReady).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(210)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![0]).toMatchObject({
      fatal: true,
      detail: { code: 'player-timeout' },
    })
    attachment.destroy()
  })

  it('clears readyTimeout once genuine playable state or first-frame arrives', async () => {
    vi.useFakeTimers()
    const onReady = vi.fn()
    const onError = vi.fn()
    const attachment = new YouTubeWebPlayerAttachment({
      url: 'https://www.youtube.com/watch?v=abc123XYZ09',
      readyTimeoutMs: 200,
      handlers: { onReady, onError },
    })
    const webview = createMockWebview({ throwUntilReady: true })
    attachment.bindWebview(webview)
    webview.emitDomReady()

    // Ignore premature ready at readyState=0, then accept genuine playable state.
    webview.emitGuestMessage({
      type: 'ready',
      state: makeSnapshot({ readyState: 0, videoWidth: 0, videoHeight: 0 }),
    })
    expect(onReady).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(100)
    webview.emitGuestMessage({
      type: 'state',
      state: makeSnapshot({ readyState: 2, videoWidth: 1280, videoHeight: 720 }),
    })
    expect(onReady).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(500)
    expect(onError).not.toHaveBeenCalled()
    attachment.destroy()
  })

  it('emits player-timeout detail.code when guest never becomes ready after dom-ready', async () => {
    vi.useFakeTimers()
    const onError = vi.fn()
    const attachment = new YouTubeWebPlayerAttachment({
      url: 'https://www.youtube.com/watch?v=abc123XYZ09',
      readyTimeoutMs: 100,
      handlers: { onError },
    })
    const webview = createMockWebview({ throwUntilReady: true })
    attachment.bindWebview(webview)
    webview.emitDomReady()

    await vi.advanceTimersByTimeAsync(110)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![0]).toMatchObject({
      fatal: true,
      detail: { code: 'player-timeout' },
    })
    attachment.destroy()
  })

  it('captures full frame from guest and falls back when guest capture fails or times out', async () => {
    const attachment = new YouTubeWebPlayerAttachment({
      url: 'https://www.youtube.com/watch?v=abc123XYZ09',
      captureTimeoutMs: 50,
      readyTimeoutMs: 0,
    })
    const webview = createMockWebview()
    attachment.bindWebview(webview)
    webview.emitDomReady()

    // 1. Guest capture succeeds.
    const okPromise = attachment.captureFullFrame(1280)
    const captureCmd = webview.sent.find(item => item.message.type === 'capture-frame')
    expect(captureCmd).toBeDefined()
    const requestId = (captureCmd!.message as Extract<YouTubeHostToGuestMessage, { type: 'capture-frame' }>).requestId
    webview.emitGuestMessage({
      type: 'capture-result',
      requestId,
      ok: true,
      dataUrl: 'data:image/png;base64,AAA=',
      width: 1280,
      height: 720,
    })
    expect(await okPromise).toBe('data:image/png;base64,AAA=')

    // 2. Guest capture fails -> invokes fallback.
    webview.sent.length = 0
    const fallback = vi.fn(async () => ({ dataUrl: 'data:image/png;base64,FALLBACK=', width: 1280, height: 720 }))
    const failPromise = attachment.captureFullFrame(1280, fallback)
    const failCmd = webview.sent.find(item => item.message.type === 'capture-frame')
    const failId = (failCmd!.message as Extract<YouTubeHostToGuestMessage, { type: 'capture-frame' }>).requestId
    webview.emitGuestMessage({
      type: 'capture-result',
      requestId: failId,
      ok: false,
      message: 'canvas tainted',
    })
    expect(await failPromise).toBe('data:image/png;base64,FALLBACK=')
    expect(fallback).toHaveBeenCalledWith(1280)

    // 3. Guest capture times out -> invokes fallback.
    vi.useFakeTimers()
    const timeoutFallback = vi.fn(async () => 'data:image/png;base64,TIMEOUT=')
    const timeoutPromise = attachment.captureFullFrame(640, timeoutFallback)
    await vi.advanceTimersByTimeAsync(60)
    expect(await timeoutPromise).toBe('data:image/png;base64,TIMEOUT=')

    attachment.destroy()
  })
})

describe('MediaEngine youtube-web integration', () => {
  it('routes controlTarget, seeks, double-layer mute, frames, and captureAsync while keeping element() native', async () => {
    const mutedHook = vi.fn()
    const captureFallback = vi.fn(async () => ({
      dataUrl: 'data:image/png;base64,HOSTFALLBACK=',
      width: 640,
      height: 360,
    }))
    const engine = makeEngine({
      seekTimeoutMs: 500,
      onWebPlayerMuted: mutedHook,
      onWebPlayerCaptureFallback: captureFallback,
    })

    const nativeVideo = engine.element('official')
    expect(nativeVideo).toBeInstanceOf(HTMLVideoElement)

    await engine.load('official', youtubeWebDescriptor())
    expect(engine.isWebPlayer('official')).toBe(true)
    expect(engine.element('official')).toBe(nativeVideo)
    expect(engine.controlTarget('official')).not.toBe(nativeVideo)
    expect(engine.getState().official.attachMode).toBe('youtube-web')
    expect(mutedHook).toHaveBeenCalledWith('official', true)

    // Bind persistent <webview> after load.
    const webview = createMockWebview({ throwUntilReady: true })
    engine.attachWebviewElement('official', webview)
    webview.emitDomReady()
    webview.emitGuestMessage({ type: 'ready', state: makeSnapshot({ currentTime: 120, seeking: false }) })
    webview.emitGuestMessage({ type: 'first-frame', state: makeSnapshot({ currentTime: 120, seeking: false }) })
    await flush()

    const state = engine.getState().official
    expect(state.status).toBe('ready')
    expect(state.firstFrame).toBe(true)
    expect(state.isLive).toBe(true)
    expect(state.livePosition).toBe(150)
    expect(state.quality.map(q => q.label)).toEqual(['自动', '2160p60', '1080p60', '720p60'])
    expect(state.autoLevel).toBe(1)
    expect(engine.hasActiveAudioTrack('official')).toBe(true)

    // Ad state flag.
    webview.emitGuestMessage({ type: 'state', state: makeSnapshot({ adPlaying: true }) })
    expect(engine.isWebPlayerAd('official')).toBe(true)
    webview.emitGuestMessage({ type: 'state', state: makeSnapshot({ adPlaying: false }) })
    expect(engine.isWebPlayerAd('official')).toBe(false)

    // Double-layer mute via setMuted and setAudioRole.
    mutedHook.mockClear()
    engine.setMuted('official', false)
    expect(mutedHook).toHaveBeenCalledTimes(1)
    expect(mutedHook).toHaveBeenCalledWith('official', false)

    mutedHook.mockClear()
    engine.setAudioRole('commentary')
    expect(mutedHook).toHaveBeenCalledTimes(1)
    expect(mutedHook).toHaveBeenCalledWith('official', true)

    // Playback rate routing.
    webview.sent.length = 0
    engine.setPlaybackRate('official', 1.15)
    expect(webview.sent).toContainEqual({
      channel: YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
      message: { type: 'set-rate', rate: 1.15 },
    })

    // Seek settlement through MediaEngine.seekDetailed().
    const seekPromise = engine.seekDetailed('official', 95)
    // Stale snapshot does not prematurely settle.
    webview.emitGuestMessage({ type: 'state', state: makeSnapshot({ currentTime: 120.1, seeking: false }), event: 'timeupdate' })
    webview.emitGuestMessage({ type: 'state', state: makeSnapshot({ currentTime: 95, seeking: true }), event: 'seeking' })
    webview.emitGuestMessage({ type: 'state', state: makeSnapshot({ currentTime: 95.02, seeking: false }), event: 'seeked' })
    const outcome = await seekPromise
    expect(outcome).toMatchObject({ ok: true, dispatched: true, settled: true, clean: true, reason: 'landed' })

    // On-demand frame subscription enables and disables guest sampling cleanly.
    webview.sent.length = 0
    const received: WebFrame[] = []
    const unsub = engine.subscribeWebFrames('official', frame => received.push(frame), { maxWidth: 128, intervalMs: 66 })
    expect(webview.sent).toContainEqual({
      channel: YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
      message: { type: 'set-frame-sampling', enabled: true, maxWidth: 128, intervalMs: 66 },
    })
    webview.emitGuestMessage({
      type: 'frame',
      frame: { width: 2, height: 2, mediaTime: 96, wallTime: 200, pixels: new Uint8Array(16).fill(42) },
    })
    expect(received).toHaveLength(1)
    expect(received[0]!.pixels[0]).toBe(42)

    webview.sent.length = 0
    unsub()
    expect(webview.sent).toContainEqual({
      channel: YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
      message: { type: 'set-frame-sampling', enabled: false, maxWidth: 128, intervalMs: 66 },
    })

    // captureFrameAsync falls back to host capture hook when webview is unbound.
    engine.attachWebviewElement('official', null)
    expect(await engine.captureFrameAsync('official', 640)).toBe('data:image/png;base64,HOSTFALLBACK=')
    expect(captureFallback).toHaveBeenCalledWith('official', 640)

    // PlaybackControls works on VirtualVideoElement and disables native PiP cleanly.
    const controls = new PlaybackControls(engine.controlTarget('official'), () => true, 200, () => engine.livePosition('official'))
    expect(controls.supportsNativePip()).toBe(false)
    expect(await controls.toggleNativePip()).toEqual({ ok: false, active: false, reason: 'unsupported' })
    controls.dispose()

    // Unloading reverts controlTarget back to native <video>.
    engine.unload('official')
    expect(engine.isWebPlayer('official')).toBe(false)
    expect(engine.controlTarget('official')).toBe(nativeVideo)
  })

  it('binds a pre-attached <webview> immediately when load() starts a youtube-web source', async () => {
    const engine = makeEngine()
    const webview = createMockWebview()
    engine.attachWebviewElement('official', webview)

    await engine.load('official', youtubeWebDescriptor())
    webview.emitDomReady()
    webview.emitGuestMessage({ type: 'ready', state: makeSnapshot({ currentTime: 42 }) })
    await flush()

    expect(engine.getState().official.status).toBe('ready')
    expect(engine.getState().official.currentTime).toBe(42)
  })

  it('does not rebind a stale outgoing <webview> when reloading or switching youtube-web sources', async () => {
    const engine = makeEngine()
    await engine.load('official', youtubeWebDescriptor({ url: 'https://www.youtube.com/watch?v=firstVideo11' }))
    const oldWebview = createMockWebview()
    engine.attachWebviewElement('official', oldWebview)
    oldWebview.emitDomReady()
    oldWebview.emitGuestMessage({ type: 'ready', state: makeSnapshot({ currentTime: 55 }) })
    await flush()
    expect(engine.getState().official.status).toBe('ready')
    expect(engine.getState().official.currentTime).toBe(55)

    // Reload/switch to a second youtube-web URL before React unmounts oldWebview.
    await engine.load('official', youtubeWebDescriptor({ url: 'https://www.youtube.com/watch?v=secondVid22' }))
    expect(engine.getState().official.status).toBe('loading')

    // Stale events from the outgoing webview must NOT contaminate the new attachment.
    oldWebview.emitGuestMessage({ type: 'ready', state: makeSnapshot({ currentTime: 99 }) })
    oldWebview.emitGuestMessage({ type: 'first-frame', state: makeSnapshot({ currentTime: 99 }) })
    await flush()
    expect(engine.getState().official.status).toBe('loading')
    expect(engine.getState().official.firstFrame).toBe(false)

    // React unmounts old slot and mounts the newly keyed webview.
    engine.attachWebviewElement('official', null)
    const nextWebview = createMockWebview()
    engine.attachWebviewElement('official', nextWebview)
    nextWebview.emitDomReady()
    // Premature readyState=0 / videoWidth=0 from new webview keeps status loading.
    nextWebview.emitGuestMessage({
      type: 'ready',
      state: makeSnapshot({ currentTime: 0, readyState: 0, videoWidth: 0, videoHeight: 0 }),
    })
    await flush()
    expect(engine.getState().official.status).toBe('loading')

    // Genuine playable snapshot transitions status to ready.
    nextWebview.emitGuestMessage({
      type: 'state',
      state: makeSnapshot({ currentTime: 7, readyState: 3, videoWidth: 1920, videoHeight: 1080 }),
    })
    await flush()
    expect(engine.getState().official.status).toBe('ready')
    expect(engine.getState().official.currentTime).toBe(7)
  })

  it('resets VirtualVideoElement pending seek when MediaEngine.seekDetailed times out', async () => {
    vi.useFakeTimers()
    const engine = makeEngine({ seekTimeoutMs: 120 })
    await engine.load('official', youtubeWebDescriptor())
    const webview = createMockWebview()
    engine.attachWebviewElement('official', webview)
    webview.emitDomReady()
    webview.emitGuestMessage({ type: 'ready', state: makeSnapshot({ currentTime: 120, seeking: false }) })

    const pending = engine.seekDetailed('official', 90)
    expect(engine.controlTarget('official').seeking).toBe(true)

    await vi.advanceTimersByTimeAsync(150)
    const outcome = await pending
    expect(outcome).toMatchObject({ ok: false, settled: false, reason: 'timeout' })
    expect(engine.controlTarget('official').seeking).toBe(false)
    expect(engine.getState().official.seeking).toBe(false)
  })
})
