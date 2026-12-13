/**
 * Virtual video adapter and Electron `<webview>` bridge for YouTube Official Web Player mode.
 *
 * Bridges guest `ipc-message` snapshots/frames (`YOUTUBE_WEB_PLAYER_HOST_CHANNEL`) and
 * host-to-guest commands (`YOUTUBE_WEB_PLAYER_GUEST_CHANNEL`) to a `MediaControlTarget`
 * (`VirtualVideoElement`) so `MediaEngine`, `PlaybackControls`, `LiveDriftCatchup`,
 * `AutoSyncController`, and `QualityMenu` work identically across native `<video>` and
 * official YouTube web player roles without remounting the `<webview>`.
 */

import {
  YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
  YOUTUBE_WEB_PLAYER_HOST_CHANNEL,
  type YouTubeGuestToHostMessage,
  type YouTubeHostToGuestMessage,
  type YouTubeMediaEventName,
  type YouTubeWebFramePayload,
  type YouTubeWebPlayerStateSnapshot,
  type YouTubeWebQualityItem,
} from '../../electron/youtubeWebPlayerContracts'
import type { MediaAttachment, MediaError } from './hlsController'
import type { MediaControlTarget } from './playbackControls'
import { AUTO_QUALITY, type QualityOption } from './quality'

export type WebFrame = {
  width: number
  height: number
  pixels: Uint8ClampedArray
  mediaTime: number
  wallTime: number
}

export type WebFrameListener = (frame: WebFrame) => void

export interface WebFrameSamplingConfig {
  enabled: boolean
  maxWidth: number
  intervalMs: number
}

export interface WebviewIpcMessageEvent extends Event {
  channel: string
  args: unknown[]
}

export interface WebviewDidFailLoadEvent extends Event {
  errorCode?: number
  errorDescription?: string
  validatedURL?: string
  isMainFrame?: boolean
}

export interface ElectronWebviewLike extends HTMLElement {
  send?: (channel: string, ...args: unknown[]) => void
  src?: string
  isLoading?: () => boolean
}

export interface MappedYouTubeQualities {
  options: QualityOption[]
  idByLevel: Map<number, string>
  levelById: Map<string, number>
}

export interface YouTubeWebCaptureResult {
  dataUrl: string
  width?: number
  height?: number
}

export type YouTubeWebCaptureFallback = (
  maxWidth?: number,
) => Promise<YouTubeWebCaptureResult | string>

export interface YouTubeWebPlayerHandlers {
  onReady?: (state: YouTubeWebPlayerStateSnapshot) => void
  onFirstFrame?: (state: YouTubeWebPlayerStateSnapshot) => void
  onState?: (state: YouTubeWebPlayerStateSnapshot, event?: YouTubeMediaEventName) => void
  onLiveHint?: (isLive: boolean) => void
  onQualityOptions?: (options: QualityOption[]) => void
  onLevelSwitch?: (level: number, autoLevel: number) => void
  onAdStateChange?: (adPlaying: boolean) => void
  onMetadata?: (meta: {
    videoId?: string
    title?: string
    author?: string
    videoCodec?: 'av1' | 'vp9' | 'h264'
  }) => void
  onError?: (error: MediaError) => void
  onFrame?: WebFrameListener
  onMutedChange?: (muted: boolean) => void
}

export interface YouTubeWebPlayerOptions {
  url: string
  initialVolume?: number
  initialMuted?: boolean
  handlers?: YouTubeWebPlayerHandlers
  /** Guest full-frame capture timeout before falling back. Defaults to 2500 ms. */
  captureTimeoutMs?: number
  /** Timeout waiting for initial guest ready after dom-ready (<= 0 disables). Defaults to 20000 ms. */
  readyTimeoutMs?: number
  /** Injectable clock for deterministic tests. */
  now?: () => number
}

const MIN_PLAYBACK_RATE = 0.25
const MAX_PLAYBACK_RATE = 2.0
const RATE_GUARD_COOLDOWN_MS = 250
const RATE_GUARD_MAX_RETRIES = 6
const MUTE_GUARD_COOLDOWN_MS = 250
const DEFAULT_CAPTURE_TIMEOUT_MS = 2500
const DEFAULT_READY_TIMEOUT_MS = 12_000
const LIVE_EDGE_RATE_CLAMP_WINDOW_SECONDS = 1.5
const MAX_CLOCK_EXTRAPOLATION_SECONDS = 0.6
const STALL_UNCHANGED_WINDOW_MS = 350
const STALE_SEEK_GUARD_TIMEOUT_MS = 1200
const MONOTONIC_JITTER_TOLERANCE_SECONDS = 0.25

function isPlayableSnapshot(state: YouTubeWebPlayerStateSnapshot | undefined): boolean {
  if (!state) return false
  return Number.isFinite(state.readyState) && state.readyState >= 1
    && Number.isFinite(state.videoWidth) && state.videoWidth > 0
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function indexSizeError(index: number, length: number): Error {
  const message = `Failed to execute range read on 'SyntheticTimeRanges': index ${index} out of bounds [0, ${length}).`
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'IndexSizeError')
  }
  return new RangeError(message)
}

/**
 * Standard-compatible `TimeRanges` implementation backed by snapshot tuples.
 */
export class SyntheticTimeRanges implements TimeRanges {
  private readonly ranges: ReadonlyArray<readonly [number, number]>

  constructor(ranges: ReadonlyArray<readonly [number, number]> = []) {
    const valid: Array<[number, number]> = []
    for (const pair of ranges) {
      if (!Array.isArray(pair) || pair.length < 2) continue
      const start = Number(pair[0])
      const end = Number(pair[1])
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        valid.push([start, end])
      }
    }
    this.ranges = valid
  }

  get length(): number {
    return this.ranges.length
  }

  start(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.ranges.length) {
      throw indexSizeError(index, this.ranges.length)
    }
    return this.ranges[index]![0]
  }

  end(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.ranges.length) {
      throw indexSizeError(index, this.ranges.length)
    }
    return this.ranges[index]![1]
  }
}

const QUALITY_FALLBACK_HEIGHT: Record<string, number> = {
  highres: 4320,
  hd2160: 2160,
  hd1440: 1440,
  hd1080: 1080,
  hd720: 720,
  large: 480,
  medium: 360,
  small: 240,
  tiny: 144,
}

/**
 * Map YouTube web player quality entries into highest-first `QualityOption[]`
 * prefixed by `AUTO_QUALITY`, matching `QualityMenu.tsx` expectations.
 */
export function mapYouTubeWebQualities(
  items: readonly YouTubeWebQualityItem[],
): MappedYouTubeQualities {
  const deduped: Array<{
    id: string
    label: string
    height: number
    fps: number
    order: number
  }> = []
  const seen = new Set<string>()
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (!item || typeof item.id !== 'string') continue
    const id = item.id.trim()
    if (!id || id === 'auto' || item.isPlayable === false || seen.has(id)) continue
    seen.add(id)
    const height = Number.isFinite(item.height) && item.height > 0
      ? Math.round(item.height)
      : (QUALITY_FALLBACK_HEIGHT[id] ?? 0)
    const fps = typeof item.fps === 'number' && Number.isFinite(item.fps) && item.fps > 0
      ? Math.round(item.fps)
      : 0
    const rawLabel = typeof item.label === 'string' ? item.label.trim() : ''
    const label = rawLabel || (height > 0 ? `${height}p${fps >= 50 ? fps : ''}` : id)
    deduped.push({ id, label, height, fps, order: i })
  }

  deduped.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height
    if (b.fps !== a.fps) return b.fps - a.fps
    return a.order - b.order
  })

  const options: QualityOption[] = [AUTO_QUALITY]
  const idByLevel = new Map<number, string>()
  const levelById = new Map<string, number>()

  for (let index = 0; index < deduped.length; index += 1) {
    const entry = deduped[index]!
    const detail = entry.height > 0 && entry.fps > 0 && !entry.label.includes(String(entry.fps))
      ? `${entry.fps}fps`
      : undefined
    options.push({
      level: index,
      label: entry.label,
      ...(detail ? { detail } : {}),
    })
    idByLevel.set(index, entry.id)
    levelById.set(entry.id, index)
  }

  return { options, idByLevel, levelById }
}

function qualitySignature(items: readonly YouTubeWebQualityItem[]): string {
  return items
    .map(item => `${item.id}:${item.label}:${item.height}:${item.fps ?? 0}:${item.isPlayable !== false ? 1 : 0}`)
    .join('|')
}

function errorHintForCode(
  code: 'not-live' | 'login-required' | 'player-timeout' | 'playback-error',
): string {
  switch (code) {
    case 'login-required':
      return '请在设置中登录 YouTube 账号，或切换为原生缓冲模式'
    case 'not-live':
      return '该频道当前未开播，请确认直播间地址'
    case 'player-timeout':
      return '官网播放器响应超时，可重试或切换为原生缓冲模式'
    case 'playback-error':
    default:
      return '可重试载入或切换为原生缓冲模式'
  }
}

interface PendingVirtualSeek {
  target: number
  startTime: number
  startedAt: number
  sawGuestSeeking: boolean
}

export interface VirtualVideoElementOptions {
  currentSrc: string
  initialVolume?: number
  initialMuted?: boolean
  sendCommand: (command: YouTubeHostToGuestMessage) => void
  onMutedChange?: (muted: boolean) => void
  now?: () => number
}

/**
 * `EventTarget`-based virtual media element implementing `MediaControlTarget`.
 *
 * Maintains a synchronized virtual timebase from guest snapshots while sending
 * control commands back to the guest and defending against IPC seek races and
 * YouTube player playbackRate resets.
 */
export class VirtualVideoElement extends EventTarget implements MediaControlTarget {
  readonly HAVE_NOTHING = 0
  readonly HAVE_METADATA = 1
  readonly HAVE_CURRENT_DATA = 2
  readonly HAVE_FUTURE_DATA = 3
  readonly HAVE_ENOUGH_DATA = 4

  private readonly sendCommand: (command: YouTubeHostToGuestMessage) => void
  private readonly onMutedChange?: (muted: boolean) => void
  private readonly now: () => number

  private _currentSrc: string
  private _currentTime = 0
  private _anchorMediaTime = 0
  private _anchorWallMs = 0
  private _anchorRate = 1
  private _clockFrozen = true
  private _lastSnapshotTime = Number.NaN
  private _lastSnapshotAdvancingAt = 0
  private _duration = Number.NaN
  private _paused = true
  private _seeking = false
  private _ended = false
  private _readyState = 0
  private _playbackRate = 1
  private _desiredRate = 1
  private _rateGuardCooldownUntil = 0
  private _rateGuardRetries = 0
  private _volume: number
  private _muted: boolean
  private _desiredMuted: boolean
  private _muteGuardCooldownUntil = 0
  private _videoWidth = 0
  private _videoHeight = 0
  private _buffered: SyntheticTimeRanges = new SyntheticTimeRanges()
  private _seekable: SyntheticTimeRanges = new SyntheticTimeRanges()
  private _isLive = false
  private _liveEdge: number | null = null
  private _adPlaying = false
  private _qualityId = 'auto'
  private _availableQualities: YouTubeWebQualityItem[] = []
  private _droppedVideoFrames: number | null = null
  private _totalVideoFrames: number | null = null
  private _videoId: string | undefined
  private _title: string | undefined
  private _author: string | undefined
  private _videoCodec: 'av1' | 'vp9' | 'h264' | undefined
  private _pendingSeek: PendingVirtualSeek | null = null

  constructor(options: VirtualVideoElementOptions) {
    super()
    this._currentSrc = options.currentSrc
    this._volume = clampNumber(options.initialVolume ?? 1, 0, 1)
    this._muted = options.initialMuted ?? true
    this._desiredMuted = this._muted
    this.sendCommand = options.sendCommand
    this.onMutedChange = options.onMutedChange
    this.now = options.now ?? (() => performance.now())
  }

  get currentSrc(): string { return this._currentSrc }
  get readyState(): number { return this._readyState }
  get paused(): boolean { return this._paused }
  get seeking(): boolean { return this._seeking }
  get ended(): boolean { return this._ended }
  get duration(): number { return this._duration }
  get buffered(): TimeRanges { return this._buffered }
  get seekable(): TimeRanges { return this._seekable }
  get videoWidth(): number { return this._videoWidth }
  get videoHeight(): number { return this._videoHeight }
  get isLive(): boolean { return this._isLive }
  get liveEdge(): number | null { return this._liveEdge }
  get adPlaying(): boolean { return this._adPlaying }
  get qualityId(): string { return this._qualityId }
  get availableQualities(): readonly YouTubeWebQualityItem[] { return this._availableQualities }
  get droppedVideoFrames(): number | null { return this._droppedVideoFrames }
  get totalVideoFrames(): number | null { return this._totalVideoFrames }
  get videoId(): string | undefined { return this._videoId }
  get title(): string | undefined { return this._title }
  get author(): string | undefined { return this._author }
  get videoCodec(): 'av1' | 'vp9' | 'h264' | undefined { return this._videoCodec }
  get desiredRate(): number { return this._desiredRate }

  get currentTime(): number {
    return this.readInterpolatedTime(this.now())
  }

  set currentTime(target: number) {
    if (!Number.isFinite(target)) return
    const clamped = Math.max(0, target)
    const now = this.now()
    const startTime = this.readInterpolatedTime(now)
    this.freezeClockAt(this._currentTime, now)
    this._lastSnapshotTime = Number.NaN
    this._pendingSeek = {
      target: clamped,
      startTime,
      startedAt: now,
      sawGuestSeeking: false,
    }
    this._seeking = true
    this.sendCommand({ type: 'seek', target: clamped })
    this.dispatchMediaEvent('seeking')
  }

  get playbackRate(): number {
    return this._playbackRate
  }

  set playbackRate(rate: number) {
    if (!Number.isFinite(rate) || rate <= 0) return
    const clamped = clampNumber(rate, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE)
    const changed = Math.abs(this._playbackRate - clamped) > 1e-6 || Math.abs(this._desiredRate - clamped) > 1e-6
    const now = this.now()
    if (!this._clockFrozen) {
      this._anchorMediaTime = this.readInterpolatedTime(now)
      this._anchorWallMs = now
      this._anchorRate = clamped
    }
    this._desiredRate = clamped
    this._playbackRate = clamped
    this._rateGuardRetries = 0
    this._rateGuardCooldownUntil = 0
    this.sendCommand({ type: 'set-rate', rate: clamped })
    if (changed) this.dispatchMediaEvent('ratechange')
  }

  get volume(): number {
    return this._volume
  }

  set volume(value: number) {
    if (!Number.isFinite(value)) return
    const clamped = clampNumber(value, 0, 1)
    const changed = Math.abs(this._volume - clamped) > 1e-6
    this._volume = clamped
    this.sendCommand({ type: 'set-volume', volume: clamped })
    if (changed) this.dispatchMediaEvent('volumechange')
  }

  get muted(): boolean {
    return this._muted
  }

  set muted(value: boolean) {
    const next = Boolean(value)
    const changed = this._muted !== next || this._desiredMuted !== next
    this._muted = next
    this._desiredMuted = next
    this._muteGuardCooldownUntil = 0
    this.sendCommand({ type: 'set-muted', muted: next })
    this.onMutedChange?.(next)
    if (changed) this.dispatchMediaEvent('volumechange')
  }

  play(): Promise<void> {
    this.sendCommand({ type: 'play' })
    return Promise.resolve()
  }

  pause(): void {
    this.sendCommand({ type: 'pause' })
  }

  seekLive(): void {
    const liveTarget = this._liveEdge ?? (this._seekable.length > 0 ? this._seekable.end(this._seekable.length - 1) : null)
    if (liveTarget !== null && Number.isFinite(liveTarget)) {
      const now = this.now()
      const startTime = this.readInterpolatedTime(now)
      this.freezeClockAt(this._currentTime, now)
      this._lastSnapshotTime = Number.NaN
      this._pendingSeek = {
        target: Math.max(0, liveTarget),
        startTime,
        startedAt: now,
        sawGuestSeeking: false,
      }
      this._seeking = true
      this.sendCommand({ type: 'seek-live' })
      this.dispatchMediaEvent('seeking')
      return
    }
    this.sendCommand({ type: 'seek-live' })
  }

  requestState(): void {
    this.sendCommand({ type: 'request-state' })
  }

  getAttribute(name: string): string | null {
    return name === 'src' ? this._currentSrc : null
  }

  getVideoPlaybackQuality(): { droppedVideoFrames: number; totalVideoFrames: number } {
    return {
      droppedVideoFrames: this._droppedVideoFrames ?? 0,
      totalVideoFrames: this._totalVideoFrames ?? 0,
    }
  }

  /** Clear any local pending seek state (e.g. when attachment is torn down, unbound, or seek times out). */
  resetPendingSeek(): void {
    this._pendingSeek = null
    this._seeking = false
  }

  /**
   * Feed a freshly sampled guest frame `mediaTime` (~15 Hz) into the virtual clock anchor
   * when playback is actively running, without triggering redundant media DOM events.
   */
  observeFrameTime(mediaTime: number): void {
    if (!Number.isFinite(mediaTime) || mediaTime < 0) return
    if (
      this._pendingSeek !== null
      || this._paused
      || this._seeking
      || this._ended
      || this._readyState < this.HAVE_FUTURE_DATA
    ) {
      return
    }
    const now = this.now()
    const displayedBefore = this.readInterpolatedTime(now)
    const rawDelta = Number.isFinite(this._lastSnapshotTime)
      ? mediaTime - this._lastSnapshotTime
      : mediaTime - this._currentTime
    if (rawDelta > 1e-4 && rawDelta < 5) {
      this._currentTime = mediaTime
      this._lastSnapshotTime = mediaTime
      this._lastSnapshotAdvancingAt = now
      this._clockFrozen = false
      const monotonicFloor = displayedBefore > mediaTime
        && displayedBefore - mediaTime <= MONOTONIC_JITTER_TOLERANCE_SECONDS
        ? displayedBefore
        : mediaTime
      this._anchorMediaTime = monotonicFloor
      this._anchorWallMs = now
      this._anchorRate = this._playbackRate
    } else if (rawDelta <= 0 && !this._clockFrozen && now - this._lastSnapshotAdvancingAt >= STALL_UNCHANGED_WINDOW_MS) {
      this.freezeClockAt(mediaTime, now)
    }
  }

  private freezeClockAt(mediaTime: number, now: number): void {
    this._clockFrozen = true
    this._anchorMediaTime = mediaTime
    this._anchorWallMs = now
    this._anchorRate = this._playbackRate
  }

  private readInterpolatedTime(now: number): number {
    if (
      this._clockFrozen
      || this._paused
      || this._seeking
      || this._ended
      || this._readyState < this.HAVE_FUTURE_DATA
    ) {
      return this._currentTime
    }
    const elapsedSec = Math.max(0, (now - this._anchorWallMs) / 1000)
    const rate = Number.isFinite(this._anchorRate) && this._anchorRate > 0 ? this._anchorRate : 1
    const rawExtrapolated = this._anchorMediaTime + elapsedSec * rate
    const capByMaxDrift = this._currentTime + MAX_CLOCK_EXTRAPOLATION_SECONDS
    let bounded = Math.min(rawExtrapolated, capByMaxDrift)

    if (this._isLive) {
      const seekableEnd = this._seekable.length > 0 ? this._seekable.end(this._seekable.length - 1) : null
      const bufferedEnd = this._buffered.length > 0 ? this._buffered.end(this._buffered.length - 1) : null
      const baseCeiling = Math.max(
        this._liveEdge ?? Number.NEGATIVE_INFINITY,
        seekableEnd ?? Number.NEGATIVE_INFINITY,
        bufferedEnd ?? Number.NEGATIVE_INFINITY,
      )
      if (Number.isFinite(baseCeiling)) {
        bounded = Math.min(bounded, baseCeiling + Math.min(elapsedSec, MAX_CLOCK_EXTRAPOLATION_SECONDS))
      }
    } else if (Number.isFinite(this._duration) && this._duration >= 0) {
      bounded = Math.min(bounded, this._duration)
    }

    return Math.max(this._currentTime, bounded)
  }

  /**
   * Apply a guest `YouTubeWebPlayerStateSnapshot` and dispatch matching media events.
   */
  applySnapshot(snapshot: YouTubeWebPlayerStateSnapshot, event?: YouTubeMediaEventName): void {
    const now = this.now()
    const displayedBefore = this.readInterpolatedTime(now)
    const prevReadyState = this._readyState
    const prevPaused = this._paused
    const prevEnded = this._ended
    const prevDuration = this._duration
    const prevRate = this._playbackRate
    const prevVolume = this._volume
    const prevMuted = this._muted
    const prevSeeking = this._seeking

    this._readyState = clampNumber(Math.floor(Number.isFinite(snapshot.readyState) ? snapshot.readyState : 0), 0, 4)
    this._paused = Boolean(snapshot.paused)
    this._ended = Boolean(snapshot.ended)
    this._isLive = Boolean(snapshot.isLive)
    this._liveEdge = typeof snapshot.liveEdge === 'number' && Number.isFinite(snapshot.liveEdge) && snapshot.liveEdge > 0
      ? snapshot.liveEdge
      : null
    this._duration = this._isLive
      ? Number.POSITIVE_INFINITY
      : (Number.isFinite(snapshot.duration) && snapshot.duration >= 0 ? snapshot.duration : Number.NaN)
    this._videoWidth = Number.isFinite(snapshot.videoWidth) && snapshot.videoWidth > 0 ? Math.round(snapshot.videoWidth) : 0
    this._videoHeight = Number.isFinite(snapshot.videoHeight) && snapshot.videoHeight > 0 ? Math.round(snapshot.videoHeight) : 0
    this._buffered = new SyntheticTimeRanges(Array.isArray(snapshot.buffered) ? snapshot.buffered : [])
    this._seekable = new SyntheticTimeRanges(Array.isArray(snapshot.seekable) ? snapshot.seekable : [])
    this._adPlaying = Boolean(snapshot.adPlaying)
    this._qualityId = typeof snapshot.qualityId === 'string' && snapshot.qualityId ? snapshot.qualityId : 'auto'
    this._availableQualities = Array.isArray(snapshot.availableQualities) ? snapshot.availableQualities.slice() : []
    this._droppedVideoFrames = typeof snapshot.droppedVideoFrames === 'number' && Number.isFinite(snapshot.droppedVideoFrames)
      ? Math.max(0, snapshot.droppedVideoFrames)
      : null
    this._totalVideoFrames = typeof snapshot.totalVideoFrames === 'number' && Number.isFinite(snapshot.totalVideoFrames)
      ? Math.max(0, snapshot.totalVideoFrames)
      : null
    if (snapshot.videoId !== undefined) this._videoId = snapshot.videoId
    if (snapshot.title !== undefined) this._title = snapshot.title
    if (snapshot.author !== undefined) this._author = snapshot.author
    if (snapshot.videoCodec !== undefined) this._videoCodec = snapshot.videoCodec

    const incomingTime = Number.isFinite(snapshot.currentTime) && snapshot.currentTime >= 0
      ? snapshot.currentTime
      : this._currentTime
    const guestSeeking = Boolean(snapshot.seeking)

    // --- Seek settlement & bounded stale pre-seek snapshot guard ---
    let settledPendingSeek = false
    let suppressDuplicateSeekingEvent = false
    if (this._pendingSeek !== null) {
      const pending = this._pendingSeek
      if (guestSeeking) {
        pending.sawGuestSeeking = true
        this._seeking = true
        this._currentTime = incomingTime
        suppressDuplicateSeekingEvent = true
      } else if (event === 'seeked' || pending.sawGuestSeeking) {
        this._currentTime = incomingTime
        this._seeking = false
        this._pendingSeek = null
        settledPendingSeek = true
      } else {
        const totalDelta = Math.abs(pending.target - pending.startTime)
        const distFromTarget = Math.abs(incomingTime - pending.target)
        const distFromStart = Math.abs(incomingTime - pending.startTime)
        const closeThreshold = Math.max(0.5, totalDelta * 0.25)
        const staleGuardExpired = now - pending.startedAt > STALE_SEEK_GUARD_TIMEOUT_MS
        if (
          staleGuardExpired
          || (distFromTarget <= closeThreshold && (totalDelta <= 0.05 || distFromStart > 0.05))
        ) {
          this._currentTime = incomingTime
          this._seeking = false
          this._pendingSeek = null
          settledPendingSeek = true
        } else {
          // Stale snapshot emitted before the guest processed our seek command; keep seeking=true.
          this._seeking = true
        }
      }
    } else {
      this._currentTime = incomingTime
      this._seeking = guestSeeking
    }

    // --- Rate guard ---
    const reportedRate = Number.isFinite(snapshot.playbackRate) && snapshot.playbackRate > 0
      ? clampNumber(snapshot.playbackRate, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE)
      : 1
    let rateChanged = false
    if (Math.abs(this._desiredRate - 1) > 1e-3 && Math.abs(reportedRate - this._desiredRate) > 1e-3) {
      const liveEdge = this._liveEdge ?? (this._seekable.length > 0 ? this._seekable.end(this._seekable.length - 1) : null)
      const nearLiveEdge = this._isLive
        && liveEdge !== null
        && this._currentTime >= liveEdge - LIVE_EDGE_RATE_CLAMP_WINDOW_SECONDS
      if (this._desiredRate > 1 && nearLiveEdge) {
        // YouTube clamps playbackRate back to 1.0x at the live edge; accept cleanly instead of fighting it.
        this._desiredRate = reportedRate
        this._playbackRate = reportedRate
        this._rateGuardRetries = 0
        rateChanged = Math.abs(prevRate - reportedRate) > 1e-6
      } else {
        if (this._rateGuardRetries < RATE_GUARD_MAX_RETRIES && now >= this._rateGuardCooldownUntil) {
          this._rateGuardRetries += 1
          this._rateGuardCooldownUntil = now + RATE_GUARD_COOLDOWN_MS
          this.sendCommand({ type: 'set-rate', rate: this._desiredRate })
        } else if (this._rateGuardRetries >= RATE_GUARD_MAX_RETRIES) {
          // Guard exhausted: reflect actual guest rate so upstream controllers can observe reality.
          this._playbackRate = reportedRate
          rateChanged = Math.abs(prevRate - reportedRate) > 1e-6
        }
      }
    } else {
      if (Math.abs(reportedRate - this._desiredRate) <= 1e-3) {
        this._rateGuardRetries = 0
      }
      this._playbackRate = reportedRate
      rateChanged = Math.abs(prevRate - reportedRate) > 1e-6
    }

    // --- Bounded monotonic clock anchor update ---
    const isStallEvent = event === 'waiting'
      || event === 'stalled'
      || event === 'pause'
      || event === 'seeking'
      || event === 'ended'
      || event === 'emptied'
    const canInterpolate = !this._paused
      && !this._seeking
      && !this._ended
      && this._readyState >= this.HAVE_FUTURE_DATA
      && !isStallEvent

    if (!canInterpolate || settledPendingSeek) {
      this.freezeClockAt(this._currentTime, now)
      if (this._readyState < this.HAVE_METADATA) {
        this._lastSnapshotTime = Number.NaN
      } else if (!this._seeking) {
        this._lastSnapshotTime = this._currentTime
        this._lastSnapshotAdvancingAt = now
      }
    } else {
      const prevSnap = this._lastSnapshotTime
      const rawDelta = Number.isFinite(prevSnap) ? this._currentTime - prevSnap : 0
      if (rawDelta > 1e-4) {
        this._lastSnapshotTime = this._currentTime
        this._lastSnapshotAdvancingAt = now
        this._clockFrozen = false
        const monotonicFloor = !prevSeeking
          && displayedBefore > this._currentTime
          && displayedBefore - this._currentTime <= MONOTONIC_JITTER_TOLERANCE_SECONDS
          ? displayedBefore
          : this._currentTime
        this._anchorMediaTime = monotonicFloor
        this._anchorWallMs = now
        this._anchorRate = this._playbackRate
      } else if (!Number.isFinite(prevSnap)) {
        // First playable snapshot after load/seek: wait for observed movement before extrapolating.
        this._lastSnapshotTime = this._currentTime
        this._lastSnapshotAdvancingAt = now
        this.freezeClockAt(this._currentTime, now)
      } else if (rawDelta <= 0) {
        if (now - this._lastSnapshotAdvancingAt >= STALL_UNCHANGED_WINDOW_MS) {
          this.freezeClockAt(this._currentTime, now)
          this._lastSnapshotTime = this._currentTime
        } else if (!this._clockFrozen && rateChanged) {
          this._anchorMediaTime = displayedBefore
          this._anchorWallMs = now
          this._anchorRate = this._playbackRate
        }
      }
    }

    // --- Volume & mute guard ---
    if (Number.isFinite(snapshot.volume)) {
      this._volume = clampNumber(snapshot.volume, 0, 1)
    }
    const reportedMuted = Boolean(snapshot.muted)
    if (this._desiredMuted && !reportedMuted) {
      const now = this.now()
      if (now >= this._muteGuardCooldownUntil) {
        this._muteGuardCooldownUntil = now + MUTE_GUARD_COOLDOWN_MS
        this.sendCommand({ type: 'set-muted', muted: true })
        this.onMutedChange?.(true)
      }
      this._muted = true
    } else {
      this._muted = reportedMuted
    }

    // --- Dispatch normalized media events ---
    const dispatched = new Set<YouTubeMediaEventName>()
    const emit = (type: YouTubeMediaEventName): void => {
      if (dispatched.has(type)) return
      dispatched.add(type)
      this.dispatchMediaEvent(type)
    }

    if (prevReadyState < this.HAVE_METADATA && this._readyState >= this.HAVE_METADATA) {
      emit('loadedmetadata')
    }
    if (prevReadyState < this.HAVE_CURRENT_DATA && this._readyState >= this.HAVE_CURRENT_DATA) {
      emit('loadeddata')
    }
    if (
      (Number.isNaN(prevDuration) !== Number.isNaN(this._duration))
      || (!Number.isNaN(prevDuration) && !Number.isNaN(this._duration) && prevDuration !== this._duration)
    ) {
      emit('durationchange')
    }
    if (prevPaused && !this._paused) {
      emit('play')
      if (this._readyState >= this.HAVE_FUTURE_DATA) emit('playing')
    } else if (!prevPaused && this._paused) {
      emit('pause')
    }
    if (!prevEnded && this._ended) {
      emit('ended')
    }
    if (rateChanged) {
      emit('ratechange')
    }
    if (Math.abs(prevVolume - this._volume) > 1e-6 || prevMuted !== this._muted) {
      emit('volumechange')
    }
    if (settledPendingSeek) {
      emit('seeked')
    } else if (this._pendingSeek === null) {
      if (!prevSeeking && this._seeking) emit('seeking')
      else if (prevSeeking && !this._seeking) emit('seeked')
    }

    if (event) {
      if (event === 'seeking' && suppressDuplicateSeekingEvent) {
        // Avoid double-incrementing MediaEngine.nativeSeekRevision for our own in-flight seek.
      } else if (event === 'seeked' && this._seeking) {
        // Never emit seeked while still seeking.
      } else {
        emit(event)
      }
    } else if (dispatched.size === 0) {
      emit('timeupdate')
    }
  }

  private dispatchMediaEvent(type: YouTubeMediaEventName): void {
    this.dispatchEvent(new Event(type))
  }
}

interface PendingCaptureRequest {
  resolve: (dataUrl: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * `MediaAttachment` implementation for YouTube Official Web Player (`kind === 'youtube-web'`).
 *
 * Manages persistent `<webview>` binding/unbinding (surviving role swaps without reload),
 * queued host-to-guest command flushing on `dom-ready`, quality mapping, on-demand frame
 * sampling, and full-frame capture with main-process fallback.
 */
export class YouTubeWebPlayerAttachment implements MediaAttachment {
  readonly mode = 'youtube-web' as const
  readonly video: VirtualVideoElement

  private readonly handlers: YouTubeWebPlayerHandlers
  private readonly captureTimeoutMs: number
  private readonly readyTimeoutMs: number
  private readonly now: () => number

  private webview: ElectronWebviewLike | null = null
  private webviewCleanup: (() => void) | null = null
  private webviewReady = false
  private guestReadyReceived = false
  private readyTimer: ReturnType<typeof setTimeout> | null = null
  private destroyed = false

  private queuedCommands: YouTubeHostToGuestMessage[] = []
  private mappedQualities: MappedYouTubeQualities = mapYouTubeWebQualities([])
  private lastQualitySignature = ''
  private selectedQualityId = 'auto'
  private lastReportedLevel = -1
  private lastReportedAutoLevel = -1
  private lastLiveHint: boolean | null = null
  private lastAdPlaying = false
  private lastMetaKey = ''

  private frameSampling: WebFrameSamplingConfig = { enabled: false, maxWidth: 128, intervalMs: 66 }
  private frameClockOffsetMs: number | null = null
  private lastGuestWallTime = -1
  private readonly frameListeners = new Set<WebFrameListener>()

  private captureSeq = 0
  private readonly pendingCaptures = new Map<number, PendingCaptureRequest>()

  constructor(options: YouTubeWebPlayerOptions) {
    this.handlers = options.handlers ?? {}
    this.captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.now = options.now ?? (() => performance.now())
    this.video = new VirtualVideoElement({
      currentSrc: options.url,
      initialVolume: options.initialVolume,
      initialMuted: options.initialMuted,
      sendCommand: command => this.sendToGuest(command),
      onMutedChange: muted => this.handlers.onMutedChange?.(muted),
      now: this.now,
    })
  }

  /**
   * Bind or unbind the persistent `<webview>` host element without destroying this attachment.
   */
  bindWebview(element: HTMLElement | null): void {
    if (this.destroyed) return
    const next = element as ElectronWebviewLike | null
    if (this.webview === next) return

    this.unbindWebview()
    if (!next) return

    this.webview = next
    this.webviewReady = false

    const onDomReady = (): void => {
      if (this.destroyed || this.webview !== next) return
      this.webviewReady = true
      this.armReadyTimeout()
      this.syncInitialGuestState()
      this.flushQueuedCommands()
    }

    const onIpcMessage = (rawEvent: Event): void => {
      if (this.destroyed || this.webview !== next) return
      const event = rawEvent as WebviewIpcMessageEvent
      if (event.channel !== YOUTUBE_WEB_PLAYER_HOST_CHANNEL) return
      if (!this.webviewReady) {
        this.webviewReady = true
        this.syncInitialGuestState()
        this.flushQueuedCommands()
      }
      const payload = Array.isArray(event.args) ? event.args[0] : undefined
      if (payload && typeof payload === 'object') {
        this.handleGuestMessage(payload as YouTubeGuestToHostMessage)
      }
    }

    const onDidFailLoad = (rawEvent: Event): void => {
      if (this.destroyed || this.webview !== next) return
      const event = rawEvent as WebviewDidFailLoadEvent
      // Ignore ERR_ABORTED (-3) triggered by routine redirects/navigations and subframe errors.
      if (event.errorCode === -3 || event.isMainFrame === false) return
      this.clearReadyTimeout()
      const code = event.errorCode
      const isCertError = (typeof code === 'number' && code <= -200 && code >= -299)
        || /ERR_CERT_|SSL_PROTOCOL_ERROR|CERTIFICATE/i.test(String(event.errorDescription ?? ''))
      const desc = typeof event.errorDescription === 'string' && event.errorDescription
        ? event.errorDescription
        : `加载失败 (${code ?? 'unknown'})`
      if (isCertError) {
        this.handlers.onError?.({
          fatal: true,
          message: `检测到 YouTube 网页播放器 HTTPS 证书校验失败 (${desc})`,
          hint: '若开启了 MITM 解密代理，请在「设置 → 通用 → 网络 → YouTube CA 证书」导入代理 CA 并重启应用，或切换为原生缓冲模式',
          detail: {
            code: 'tls-certificate',
            ...(typeof code === 'number' ? { errorCode: code } : {}),
          },
        })
        return
      }
      this.handlers.onError?.({
        fatal: true,
        message: `YouTube 官网播放器加载失败：${desc}`,
        hint: '请检查网络连接或切换为原生缓冲模式',
        detail: {
          code: 'playback-error',
          ...(typeof code === 'number' ? { errorCode: code } : {}),
        },
      })
    }

    const onRenderProcessGone = (): void => {
      if (this.destroyed || this.webview !== next) return
      this.clearReadyTimeout()
      this.webviewReady = false
      this.handlers.onError?.({
        fatal: true,
        message: 'YouTube 官网播放器渲染进程异常退出',
        hint: '请重新载入或切换为原生缓冲模式',
        detail: { code: 'playback-error', reason: 'render-process-gone' },
      })
    }

    const onDestroyed = (): void => {
      if (this.webview === next) {
        this.unbindWebview()
      }
    }

    next.addEventListener('dom-ready', onDomReady)
    next.addEventListener('ipc-message', onIpcMessage)
    next.addEventListener('did-fail-load', onDidFailLoad)
    next.addEventListener('render-process-gone', onRenderProcessGone)
    next.addEventListener('crashed', onRenderProcessGone)
    next.addEventListener('destroyed', onDestroyed)

    this.webviewCleanup = () => {
      next.removeEventListener('dom-ready', onDomReady)
      next.removeEventListener('ipc-message', onIpcMessage)
      next.removeEventListener('did-fail-load', onDidFailLoad)
      next.removeEventListener('render-process-gone', onRenderProcessGone)
      next.removeEventListener('crashed', onRenderProcessGone)
      next.removeEventListener('destroyed', onDestroyed)
    }

    // Arm startup timeout immediately on bind so denied/stalled attachments before dom-ready
    // still fail cleanly with `player-timeout` instead of hanging forever.
    this.armReadyTimeout()

    // If the webview is already attached and done loading (e.g. re-binding on source refresh),
    // try requesting state immediately; Electron will throw if dom-ready has not fired yet,
    // which sendToGuest gracefully queues until dom-ready fires.
    if (typeof next.isLoading === 'function') {
      try {
        if (!next.isLoading()) {
          this.webviewReady = true
          this.syncInitialGuestState()
          this.flushQueuedCommands()
        }
      } catch {
        // Not attached/ready yet; wait for dom-ready.
        this.webviewReady = false
      }
    }
  }

  /** Direct message entry point (also useful in tests without a real Electron webview). */
  handleGuestMessage(message: YouTubeGuestToHostMessage): void {
    if (this.destroyed || !message || typeof message !== 'object') return
    switch (message.type) {
      case 'ready': {
        this.applyGuestState(message.state)
        if (isPlayableSnapshot(message.state)) {
          this.guestReadyReceived = true
          this.clearReadyTimeout()
          this.handlers.onReady?.(message.state)
        }
        break
      }
      case 'state': {
        const wasReady = this.guestReadyReceived
        this.applyGuestState(message.state, message.event)
        if (isPlayableSnapshot(message.state)) {
          this.guestReadyReceived = true
          this.clearReadyTimeout()
          if (!wasReady) this.handlers.onReady?.(message.state)
        }
        this.handlers.onState?.(message.state, message.event)
        break
      }
      case 'first-frame':
        this.guestReadyReceived = true
        this.clearReadyTimeout()
        this.applyGuestState(message.state, 'loadeddata')
        this.handlers.onFirstFrame?.(message.state)
        break
      case 'frame':
        this.handleFramePayload(message.frame)
        break
      case 'capture-result':
        this.handleCaptureResult(message)
        break
      case 'error':
        if (message.fatal) this.clearReadyTimeout()
        this.handlers.onError?.({
          fatal: Boolean(message.fatal),
          message: message.message || 'YouTube 官网播放器播放异常',
          hint: errorHintForCode(message.code),
          detail: { code: message.code },
        })
        break
    }
  }

  setLevel(level: number): void {
    if (this.destroyed) return
    if (level < 0) {
      this.selectedQualityId = 'auto'
      this.lastReportedLevel = -1
      this.sendToGuest({ type: 'set-quality', qualityId: 'auto' })
      return
    }
    const qualityId = this.mappedQualities.idByLevel.get(level)
    if (!qualityId) return
    this.selectedQualityId = qualityId
    this.lastReportedLevel = level
    this.sendToGuest({ type: 'set-quality', qualityId })
  }

  livePosition(): number | null {
    if (!this.video.isLive) return null
    if (this.video.liveEdge !== null && Number.isFinite(this.video.liveEdge)) {
      return this.video.liveEdge
    }
    return this.video.seekable.length > 0
      ? this.video.seekable.end(this.video.seekable.length - 1)
      : null
  }

  seekLive(): void {
    this.video.seekLive()
  }

  requestState(): void {
    this.video.requestState()
  }

  /** Update guest frame sampling parameters (used by MediaEngine's subscriber aggregator). */
  setFrameSampling(config: WebFrameSamplingConfig): void {
    const normalized: WebFrameSamplingConfig = {
      enabled: Boolean(config.enabled),
      maxWidth: clampNumber(Math.round(Number.isFinite(config.maxWidth) ? config.maxWidth : 128), 32, 256),
      intervalMs: clampNumber(Math.round(Number.isFinite(config.intervalMs) ? config.intervalMs : 66), 33, 1000),
    }
    if (
      normalized.enabled === this.frameSampling.enabled
      && normalized.maxWidth === this.frameSampling.maxWidth
      && normalized.intervalMs === this.frameSampling.intervalMs
    ) {
      return
    }
    this.frameSampling = normalized
    this.sendToGuest({
      type: 'set-frame-sampling',
      enabled: normalized.enabled,
      maxWidth: normalized.maxWidth,
      intervalMs: normalized.intervalMs,
    })
  }

  /** Subscribe directly to RGBA frames from this attachment; enables guest sampling on demand. */
  onFrame(
    listener: WebFrameListener,
    options?: { maxWidth?: number; intervalMs?: number },
  ): () => void {
    this.frameListeners.add(listener)
    this.setFrameSampling({
      enabled: true,
      maxWidth: options?.maxWidth ?? this.frameSampling.maxWidth,
      intervalMs: options?.intervalMs ?? this.frameSampling.intervalMs,
    })
    return () => {
      this.frameListeners.delete(listener)
      if (this.frameListeners.size === 0 && !this.handlers.onFrame) {
        this.setFrameSampling({ enabled: false, maxWidth: 128, intervalMs: 66 })
      }
    }
  }

  /**
   * Capture a full-resolution PNG data URL from the guest `<video>`, falling back to
   * `fallback` (e.g. main-process `captureYouTubeWebFrame`) if guest capture fails or times out.
   */
  async captureFullFrame(
    maxWidth = 3840,
    fallback?: YouTubeWebCaptureFallback,
  ): Promise<string> {
    if (this.destroyed) throw new Error('当前视频帧不可用')
    const clampedMaxWidth = clampNumber(
      Math.floor(Number.isFinite(maxWidth) ? maxWidth : 3840),
      160,
      3840,
    )

    const tryFallback = async (primaryError: unknown): Promise<string> => {
      if (!fallback) {
        throw primaryError instanceof Error ? primaryError : new Error('当前视频帧不可用')
      }
      const res = await fallback(clampedMaxWidth)
      const dataUrl = typeof res === 'string' ? res : res?.dataUrl
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
        return dataUrl
      }
      throw primaryError instanceof Error ? primaryError : new Error('当前视频帧不可用')
    }

    if (!this.webview || !this.webviewReady || typeof this.webview.send !== 'function') {
      return tryFallback(new Error('当前视频帧不可用'))
    }

    try {
      return await this.requestGuestCapture(clampedMaxWidth)
    } catch (error) {
      return tryFallback(error)
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.clearReadyTimeout()
    if (this.frameSampling.enabled && this.webview && this.webviewReady) {
      this.sendRaw({ type: 'set-frame-sampling', enabled: false, maxWidth: 128, intervalMs: 66 })
    }
    this.frameListeners.clear()
    for (const [id, pending] of this.pendingCaptures) {
      clearTimeout(pending.timer)
      pending.reject(new Error('播放器已释放'))
      this.pendingCaptures.delete(id)
    }
    this.queuedCommands = []
    this.video.resetPendingSeek()
    this.unbindWebview()
  }

  private unbindWebview(): void {
    this.clearReadyTimeout()
    this.webviewCleanup?.()
    this.webviewCleanup = null
    this.webview = null
    this.webviewReady = false
  }

  private armReadyTimeout(): void {
    if (this.readyTimer !== null || this.guestReadyReceived || this.readyTimeoutMs <= 0) return
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null
      if (this.destroyed || this.guestReadyReceived) return
      this.handlers.onError?.({
        fatal: true,
        message: 'YouTube 官网播放器启动超时',
        hint: errorHintForCode('player-timeout'),
        detail: { code: 'player-timeout' },
      })
    }, this.readyTimeoutMs)
  }

  private clearReadyTimeout(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
  }

  private syncInitialGuestState(): void {
    this.sendRaw({ type: 'set-muted', muted: this.video.muted })
    this.sendRaw({ type: 'set-volume', volume: this.video.volume })
    if (Math.abs(this.video.desiredRate - 1) > 1e-3) {
      this.sendRaw({ type: 'set-rate', rate: this.video.desiredRate })
    }
    if (this.selectedQualityId !== 'auto') {
      this.sendRaw({ type: 'set-quality', qualityId: this.selectedQualityId })
    }
    if (this.frameSampling.enabled) {
      this.sendRaw({
        type: 'set-frame-sampling',
        enabled: true,
        maxWidth: this.frameSampling.maxWidth,
        intervalMs: this.frameSampling.intervalMs,
      })
    }
    this.sendRaw({ type: 'request-state' })
  }

  private sendToGuest(command: YouTubeHostToGuestMessage): void {
    if (this.destroyed) return
    if (!this.webview || !this.webviewReady) {
      this.enqueueCommand(command)
      return
    }
    if (!this.sendRaw(command)) {
      this.webviewReady = false
      this.enqueueCommand(command)
    }
  }

  private sendRaw(command: YouTubeHostToGuestMessage): boolean {
    if (!this.webview || typeof this.webview.send !== 'function') return false
    try {
      this.webview.send(YOUTUBE_WEB_PLAYER_GUEST_CHANNEL, command)
      return true
    } catch {
      return false
    }
  }

  private enqueueCommand(command: YouTubeHostToGuestMessage): void {
    // Coalesce idempotent state commands so pre-ready bursts do not queue stale values.
    const coalescable: ReadonlySet<YouTubeHostToGuestMessage['type']> = new Set([
      'set-volume',
      'set-muted',
      'set-rate',
      'set-quality',
      'set-frame-sampling',
      'request-state',
      'seek',
      'seek-live',
    ])
    if (coalescable.has(command.type)) {
      this.queuedCommands = this.queuedCommands.filter(existing => existing.type !== command.type)
    } else if (command.type === 'play' || command.type === 'pause') {
      this.queuedCommands = this.queuedCommands.filter(
        existing => existing.type !== 'play' && existing.type !== 'pause',
      )
    }
    this.queuedCommands.push(command)
    if (this.queuedCommands.length > 32) {
      this.queuedCommands.shift()
    }
  }

  private flushQueuedCommands(): void {
    if (this.queuedCommands.length === 0 || !this.webview || !this.webviewReady) return
    const pending = this.queuedCommands.splice(0)
    for (let i = 0; i < pending.length; i += 1) {
      const cmd = pending[i]!
      if (!this.sendRaw(cmd)) {
        this.webviewReady = false
        this.queuedCommands = pending.slice(i)
        return
      }
    }
  }

  private applyGuestState(
    snapshot: YouTubeWebPlayerStateSnapshot,
    event?: YouTubeMediaEventName,
  ): void {
    this.video.applySnapshot(snapshot, event)

    const isLive = this.video.isLive
    if (this.lastLiveHint !== isLive) {
      this.lastLiveHint = isLive
      this.handlers.onLiveHint?.(isLive)
    }

    const adPlaying = this.video.adPlaying
    if (this.lastAdPlaying !== adPlaying) {
      this.lastAdPlaying = adPlaying
      this.handlers.onAdStateChange?.(adPlaying)
    }

    const metaKey = `${snapshot.videoId ?? ''}|${snapshot.title ?? ''}|${snapshot.author ?? ''}|${snapshot.videoCodec ?? ''}`
    if (metaKey !== this.lastMetaKey && (snapshot.videoId || snapshot.title || snapshot.author || snapshot.videoCodec)) {
      this.lastMetaKey = metaKey
      this.handlers.onMetadata?.({
        ...(snapshot.videoId ? { videoId: snapshot.videoId } : {}),
        ...(snapshot.title ? { title: snapshot.title } : {}),
        ...(snapshot.author ? { author: snapshot.author } : {}),
        ...(snapshot.videoCodec ? { videoCodec: snapshot.videoCodec } : {}),
      })
    }

    const sig = qualitySignature(snapshot.availableQualities ?? [])
    if (sig !== this.lastQualitySignature) {
      this.lastQualitySignature = sig
      this.mappedQualities = mapYouTubeWebQualities(snapshot.availableQualities ?? [])
      this.handlers.onQualityOptions?.(this.mappedQualities.options)
    }

    const nextSelectedLevel = this.selectedQualityId === 'auto'
      ? -1
      : (this.mappedQualities.levelById.get(this.selectedQualityId) ?? -1)
    const nextAutoLevel = this.mappedQualities.levelById.get(this.video.qualityId) ?? -1
    if (nextSelectedLevel !== this.lastReportedLevel || nextAutoLevel !== this.lastReportedAutoLevel) {
      this.lastReportedLevel = nextSelectedLevel
      this.lastReportedAutoLevel = nextAutoLevel
      this.handlers.onLevelSwitch?.(nextSelectedLevel, nextAutoLevel)
    }
  }

  private handleFramePayload(payload: YouTubeWebFramePayload): void {
    if (!payload || typeof payload !== 'object') return
    const width = Math.floor(Number(payload.width))
    const height = Math.floor(Number(payload.height))
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return

    const rawPixels = payload.pixels
    if (!rawPixels || !ArrayBuffer.isView(rawPixels)) return
    const pixels = rawPixels instanceof Uint8ClampedArray
      ? rawPixels
      : new Uint8ClampedArray(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength)
    if (pixels.byteLength < width * height * 4) return

    const hostNow = this.now()
    let wallTime = hostNow
    if (typeof payload.wallTime === 'number' && Number.isFinite(payload.wallTime) && payload.wallTime >= 0) {
      const rawOffset = hostNow - payload.wallTime
      if (this.frameClockOffsetMs === null || payload.wallTime < this.lastGuestWallTime) {
        this.frameClockOffsetMs = rawOffset
      } else if (rawOffset < this.frameClockOffsetMs) {
        this.frameClockOffsetMs = rawOffset
      } else {
        this.frameClockOffsetMs = this.frameClockOffsetMs * 0.98 + rawOffset * 0.02
      }
      this.lastGuestWallTime = payload.wallTime
      wallTime = clampNumber(payload.wallTime + this.frameClockOffsetMs, hostNow - 250, hostNow)
    }

    const hasPayloadMediaTime = typeof payload.mediaTime === 'number' && Number.isFinite(payload.mediaTime) && payload.mediaTime >= 0
    if (hasPayloadMediaTime) {
      this.video.observeFrameTime(payload.mediaTime)
    }
    const mediaTime = hasPayloadMediaTime
      ? payload.mediaTime
      : this.video.currentTime

    const frame: WebFrame = { width, height, pixels, mediaTime, wallTime }
    this.handlers.onFrame?.(frame)
    for (const listener of this.frameListeners) {
      listener(frame)
    }
  }

  private requestGuestCapture(maxWidth: number): Promise<string> {
    const requestId = ++this.captureSeq
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCaptures.delete(requestId)
        reject(new Error('抓帧超时'))
      }, this.captureTimeoutMs)
      this.pendingCaptures.set(requestId, { resolve, reject, timer })
      if (!this.sendRaw({ type: 'capture-frame', requestId, maxWidth })) {
        clearTimeout(timer)
        this.pendingCaptures.delete(requestId)
        reject(new Error('当前视频帧不可用'))
      }
    })
  }

  private handleCaptureResult(
    message: Extract<YouTubeGuestToHostMessage, { type: 'capture-result' }>,
  ): void {
    const pending = this.pendingCaptures.get(message.requestId)
    if (!pending) return
    this.pendingCaptures.delete(message.requestId)
    clearTimeout(pending.timer)
    if (message.ok && typeof message.dataUrl === 'string' && message.dataUrl.startsWith('data:image/')) {
      pending.resolve(message.dataUrl)
    } else {
      pending.reject(new Error(message.ok ? '当前视频帧不可用' : (message.message || '抓帧失败')))
    }
  }
}
