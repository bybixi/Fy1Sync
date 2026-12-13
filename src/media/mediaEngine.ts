/**
 * Owns the two <video> elements, outside React.
 *
 * The main/preview swap moves a source between two very different boxes on screen.
 * If React owned the elements, that swap would unmount and remount them: the buffer
 * would be thrown away, hls.js would re-attach, and the playhead would jump — which
 * destroys the very thing this app measures. So the elements are created once here
 * and only ever moved between mount points with `appendChild`, which keeps decoding,
 * buffering and the playhead untouched.
 *
 * The engine also happens to be exactly the three things `AutoSyncDeps` needs
 * (`video`, `snapshot`, `seek`), so automatic sync binds straight to it.
 */

import type { MediaDescriptor, MediaSnapshot, SourceRole, Timebase } from '../core/types'
import { SOURCE_ROLES } from '../core/types'
import { attachMedia, type AttachMode, type MediaAttachment, type MediaError, type PlayingFragment } from './hlsController'
import { captureVideoFrame } from './frameCapture'
import type { MediaControlTarget } from './playbackControls'
import { AUTO_QUALITY, type QualityOption } from './quality'
import { clampSeek, readTimebase, SEEK_TOLERANCE_SECONDS } from './timebase'
import { isNonPaintedParkedVideo, type PlaybackDiagnosticInput } from './playbackDiagnostics'
import { YouTubeWebPlayerAttachment, type WebFrameListener } from './youtubeWebPlayer'
import { errorDetails } from '../core/errorDetails'

export type { WebFrameListener }

export type RoleStatus = 'empty' | 'loading' | 'ready' | 'error'

export interface RoleState {
  role: SourceRole
  descriptor: MediaDescriptor | null
  status: RoleStatus
  error: MediaError | null
  timebase: Timebase | null
  currentTime: number
  paused: boolean
  /** Stalled waiting for data, as opposed to deliberately paused. */
  buffering: boolean
  seeking: boolean
  /**
   * End of the buffered range containing the playhead, in media time.
   *
   * Only the range under the playhead is useful to a progress bar: `buffered` can hold
   * several disjoint ranges after seeking around, and the last one may sit far ahead of
   * where playback actually is.
   */
  bufferedEnd: number
  volume: number
  muted: boolean
  quality: QualityOption[]
  /** -1 means automatic level selection. */
  level: number
  /** Level hls.js actually picked while on automatic. */
  autoLevel: number
  isLive: boolean
  attachMode: AttachMode | null
  /** Active web-player codec snapshot when backed by YouTube official web player. */
  webVideoCodec?: 'av1' | 'vp9' | 'h264'
  /** Where live playback rejoins (hls.js's sync point); null for VOD or before it is known. */
  livePosition: number | null
  /** Observed recent HLS segment duration in seconds; null for VOD or before playlist metadata arrives. */
  segmentDuration: number | null
  /** Observed LL-HLS partial segment target duration in seconds when low-latency mode is active. */
  partTargetDuration?: number | null
  /**
   * A frame of this source has been presented. Metadata alone (`ready`) can arrive for a
   * stream whose video never decodes, so "is the picture actually there" is asked here.
   */
  firstFrame: boolean
}

export type EngineState = Record<SourceRole, RoleState>

export interface CastPlaybackAnchor {
  role: SourceRole
  generation: string
  sequence: number
  inSegmentOffset: number
  cc: number
  fragmentStart: number
  fragmentDuration: number
}

export interface CastAnchorPair {
  official: CastPlaybackAnchor
  commentary: CastPlaybackAnchor
  sampledAtMs: number
}

const LOCAL_BUFFER_URL = /^(?:app:\/\/app)?\/buffer\/[a-zA-Z0-9_-]{1,128}\/([^/]+)\/([a-zA-Z0-9_-]{1,128})\/index\.m3u8$/

export function parseLocalBufferGeneration(url: string | undefined): string | null {
  if (!url) return null
  const match = LOCAL_BUFFER_URL.exec(url)
  return match ? match[2]! : null
}

export interface MediaEngineOptions {
  /** How long a seek may take before it is reported as failed. */
  seekTimeoutMs?: number
  seekToleranceSeconds?: number
  /** Double-layer mute hook invoked alongside guest mute for `youtube-web` roles. */
  onWebPlayerMuted?: (role: SourceRole, muted: boolean) => void | Promise<unknown>
  /** Fallback frame capture hook when guest canvas capture fails. */
  onWebPlayerCaptureFallback?: (
    role: SourceRole,
    maxWidth?: number,
  ) => Promise<{ dataUrl: string; width: number; height: number } | string>
}

export interface MediaSeekOptions {
  /** Override landing tolerance in seconds (defaults to engine `seekToleranceSeconds`, 0.12 s for coarse seeks). */
  toleranceSeconds?: number
  /** Override the early-return no-op threshold in seconds (defaults to min(tolerance, 0.01 s)). */
  noopToleranceSeconds?: number
}

export type MediaSeekOutcomeReason =
  | 'noop'
  | 'landed'
  | 'keyframe-miss'
  | 'timeout'
  | 'superseded'
  | 'aborted'
  | 'ambiguous'
  | 'refused'

export interface MediaSeekOutcome {
  /** S5 boolean landing confirmation (true on no-op or landing within landingTolerance). */
  ok: boolean
  /** True when `element.currentTime` was actually assigned (false on no-op or refused). */
  dispatched: boolean
  /** True when the seek settled via a real `seeked` event with `!element.seeking` (or clean no-op). */
  settled: boolean
  /**
   * Conservative accounting/keyframe-snap eligibility gate: true only when there was no overlap,
   * no prior unsettled seek on the current source, strictly one `seeking` event fired for this
   * seek, and no HLS internal hole/stall seek error occurred while in flight.
   */
  clean: boolean
  /** Attachment generation when the seek was initiated. */
  generation: number
  reason: MediaSeekOutcomeReason
}

/** Deltas at or below this threshold are true no-ops that may not emit a `seeked` event. */
export const SEEK_NOOP_TOLERANCE_SECONDS = 0.01
const SEEK_FLOAT_EPSILON = 1e-6
const HLS_INTERNAL_SEEK_ERRORS = new Set(['bufferSeekOverHole', 'bufferNudgeOnStall'])

function withinSeekThreshold(delta: number, threshold: number): boolean {
  return threshold === 0 ? delta === 0 : delta <= threshold + SEEK_FLOAT_EPSILON
}

/** A live stream that has to re-buffer after a rewind can take a while to answer. */
const DEFAULT_SEEK_TIMEOUT_MS = 8000
const HAVE_METADATA = 1
const HAVE_CURRENT_DATA = 2
const HAVE_FUTURE_DATA = 3

/** Events that can change anything the UI shows about a source. */
const MEDIA_EVENTS = [
  'loadedmetadata',
  'durationchange',
  'progress',
  'timeupdate',
  'play',
  'pause',
  'playing',
  'waiting',
  'stalled',
  'seeking',
  'seeked',
  'ratechange',
  'volumechange',
  'ended',
  'emptied',
] as const

function initialRoleState(role: SourceRole): RoleState {
  return {
    role,
    descriptor: null,
    status: 'empty',
    error: null,
    timebase: null,
    currentTime: 0,
    paused: true,
    buffering: false,
    seeking: false,
    bufferedEnd: 0,
    // Both sources start muted: two streams playing at once would be unusable, and
    // the commentary track is unmuted explicitly once the user picks an audio source.
    volume: 1,
    muted: true,
    quality: [AUTO_QUALITY],
    level: -1,
    autoLevel: -1,
    isLive: false,
    attachMode: null,
    livePosition: null,
    segmentDuration: null,
    partTargetDuration: null,
    firstFrame: false,
  }
}

/**
 * End of the buffered range covering `time`, or `time` itself when none does.
 *
 * A small tolerance on the start bound keeps the answer stable: right after a seek the
 * playhead can sit a few milliseconds before the range that was just filled for it.
 */
function bufferedEndAt(buffered: TimeRanges, time: number): number {
  for (let index = 0; index < buffered.length; index += 1) {
    if (time >= buffered.start(index) - 0.25 && time <= buffered.end(index)) {
      return buffered.end(index)
    }
  }
  return time
}

function createElement(role: SourceRole): HTMLVideoElement {
  const video = document.createElement('video')
  video.dataset.role = role
  video.playsInline = true
  video.preload = 'auto'
  video.muted = true
  // Frames are read back into a canvas for countdown recognition; without this a
  // cross-origin frame taints the canvas and `getImageData` throws.
  video.crossOrigin = 'anonymous'
  video.className = 'media-element'
  return video
}

/** Runtime bits that are not part of the observable state. */
interface RoleRuntime {
  observationRevision: number
  /** Incremented ONLY by active `MediaEngine.seek()` / `seekDetailed()` calls. */
  seekRevision: number
  /** Incremented on every native DOM `seeking` event on `<video>`. */
  nativeSeekRevision: number
  /** Incremented on any HLS continuity counter change (both forward and reverse CC). */
  continuityRevision: number
  /** Incremented synchronously whenever a role drops out of playable-ready state. */
  readinessDropRevision: number
  /** Cached playable-ready state for synchronous drop edge detection. */
  wasPlayableReady: boolean
  /** Cached presentable state for synchronous recovery edge detection. */
  wasPresentable: boolean
  /** Incremented when hls.js detaches/reattaches MediaSource on recoverMediaError(). */
  mediaResetRevision: number
  /** Incremented when hls.js reports an internal hole/stall seek (`bufferSeekOverHole`/`bufferNudgeOnStall`). */
  hlsSeekErrorRevision: number
  /**
   * Unsettled seek recovery stage:
   *   0 = clean
   *   2 = unsettled (latched on timeout, superseded unfinished seek, or starting while `element.seeking`)
   *   1 = one post-unsettled dispatched seek settled cleanly (no-ops stay ambiguous, next clean dispatched seek restores 0)
   * Resets to 0 on load/unload, idle `seeked`, sustained smooth playback progress, or a clean stage-1 seek.
   */
  unsettledSeekStage: 0 | 1 | 2
  /** Baseline media time used to prove smooth post-seek playback progression before clearing `hadUnsettledSeek`. */
  unsettledRecoveryTime: number | null
  unsettledRecoveryNativeSeekRev: number
  seekOutcomeSeq: number
  lastSeekOutcome: { seq: number; outcome: MediaSeekOutcome } | null
  continuity: number | null
  playingFragment: PlayingFragment | null
  discontinuities: number
  playlistStart: number | null
  playlistEnd: number | null
  lastLiveTail: number | null
  segmentDuration: number | null
  partTargetDuration: number | null
  fragment: PlaybackDiagnosticInput['fragment']
  fragmentAt: number
  diagnosticError: PlaybackDiagnosticInput['error']
  diagnosticErrorAt: number
  switchingLevel: boolean
  lastPlaybackRate: number
  rateRecoveredAt: number
  element: HTMLVideoElement
  attachment: MediaAttachment | null
  webAttachment: YouTubeWebPlayerAttachment | null
  webviewElement: HTMLElement | null
  webDetach: (() => void) | null
  webFrameSubscribers: Map<WebFrameListener, { maxWidth: number; intervalMs: number }>
  attachmentAbort: AbortController | null
  /** Bumped on every load/unload so a slow attach cannot revive a stale source. */
  generation: number
  liveHint: boolean | undefined
  /** Confirmed HLS audio-track presence/selection (`false` = video-only or unselected; `null` = unknown/non-HLS). */
  hlsAudioTrack: boolean | null
  /** Latched once `video.audioTracks` exposes >= 1 track for the current source, distinguishing real removal from empty DOM stubs. */
  sawAudioTrackEntries: boolean
  detach: (() => void) | null
  pendingSeek: {
    generation: number
    target: number
    tolerance: number
    wasOverlapping: boolean
    nativeSeekBefore: number
    hlsSeekErrorBefore: number
    settle: (outcome: MediaSeekOutcome) => void
    timer: ReturnType<typeof setTimeout>
  } | null
}

export class MediaEngine {
  private readonly state: EngineState
  private readonly runtime: Map<SourceRole, RoleRuntime> = new Map()
  private readonly listeners = new Set<(state: EngineState) => void>()
  private readonly liveSealListeners = new Set<(role: SourceRole, tail: number) => void>()
  private readonly recoveredListeners = new Set<(role: SourceRole) => void>()
  private readonly mediaResetListeners = new Set<(role: SourceRole) => void>()
  private readonly readinessDropListeners = new Set<(role: SourceRole) => void>()
  private readonly presentableListeners = new Set<(role: SourceRole) => void>()
  private readonly seekOutcomeByPromise = new WeakMap<Promise<boolean>, MediaSeekOutcome>()
  private readonly seekTimeoutMs: number
  private readonly seekTolerance: number
  private onWebPlayerMuted?: MediaEngineOptions['onWebPlayerMuted']
  private onWebPlayerCaptureFallback?: MediaEngineOptions['onWebPlayerCaptureFallback']
  private notifyQueued = false
  private disposed = false

  constructor(options: MediaEngineOptions = {}) {
    this.seekTimeoutMs = options.seekTimeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS
    this.seekTolerance = options.seekToleranceSeconds ?? SEEK_TOLERANCE_SECONDS
    this.onWebPlayerMuted = options.onWebPlayerMuted
    this.onWebPlayerCaptureFallback = options.onWebPlayerCaptureFallback
    this.state = {
      official: initialRoleState('official'),
      commentary: initialRoleState('commentary'),
    }
    for (const role of SOURCE_ROLES) {
      const element = createElement(role)
      const runtime: RoleRuntime = {
        observationRevision: 0,
        seekRevision: 0,
        nativeSeekRevision: 0,
        continuityRevision: 0,
        readinessDropRevision: 0,
        wasPlayableReady: false,
        wasPresentable: false,
        mediaResetRevision: 0,
        hlsSeekErrorRevision: 0,
        unsettledSeekStage: 0,
        unsettledRecoveryTime: null,
        unsettledRecoveryNativeSeekRev: 0,
        seekOutcomeSeq: 0,
        lastSeekOutcome: null,
        continuity: null, playingFragment: null, discontinuities: 0, playlistStart: null, playlistEnd: null, lastLiveTail: null, segmentDuration: null, partTargetDuration: null,
        fragment: null, fragmentAt: 0, diagnosticError: null, diagnosticErrorAt: 0, switchingLevel: false,
        lastPlaybackRate: 1, rateRecoveredAt: 0,
        element,
        attachment: null,
        webAttachment: null,
        webviewElement: null,
        webDetach: null,
        webFrameSubscribers: new Map(),
        attachmentAbort: null,
        generation: 0,
        liveHint: undefined,
        hlsAudioTrack: null,
        sawAudioTrackEntries: false,
        detach: null,
        pendingSeek: null,
      }
      runtime.detach = this.listen(role, element)
      this.runtime.set(role, runtime)
    }
  }

  /** Attach or update host hooks for `youtube-web` double-layer mute and capture fallback. */
  setWebPlayerHooks(
    hooks: Pick<MediaEngineOptions, 'onWebPlayerMuted' | 'onWebPlayerCaptureFallback'>,
  ): void {
    if ('onWebPlayerMuted' in hooks) this.onWebPlayerMuted = hooks.onWebPlayerMuted
    if ('onWebPlayerCaptureFallback' in hooks) this.onWebPlayerCaptureFallback = hooks.onWebPlayerCaptureFallback
  }

  private activeTarget(role: SourceRole): MediaControlTarget {
    const runtime = this.runtime.get(role)
    if (!runtime) throw new Error(`unknown role: ${role}`)
    return runtime.webAttachment ? runtime.webAttachment.video : runtime.element
  }

  private invokeWebPlayerMuted(role: SourceRole, muted: boolean): void {
    if (!this.onWebPlayerMuted) return
    try {
      const result = this.onWebPlayerMuted(role, muted)
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {})
      }
    } catch {
      // Never let a host mute hook break local playback controls.
    }
  }

  private syncWebFrameSampling(role: SourceRole): void {
    const runtime = this.runtime.get(role)
    if (!runtime?.webAttachment) return
    if (runtime.webFrameSubscribers.size === 0) {
      runtime.webAttachment.setFrameSampling({ enabled: false, maxWidth: 128, intervalMs: 66 })
      return
    }
    let maxWidth = 0
    let intervalMs = Number.POSITIVE_INFINITY
    for (const cfg of runtime.webFrameSubscribers.values()) {
      if (cfg.maxWidth > maxWidth) maxWidth = cfg.maxWidth
      if (cfg.intervalMs < intervalMs) intervalMs = cfg.intervalMs
    }
    runtime.webAttachment.setFrameSampling({
      enabled: true,
      maxWidth: maxWidth > 0 ? maxWidth : 128,
      intervalMs: Number.isFinite(intervalMs) ? intervalMs : 66,
    })
  }

  private listen(role: SourceRole, target: MediaControlTarget): () => void {
    const onEvent = (event: Event) => {
      const runtime = this.runtime.get(role)
      if (!runtime || this.disposed) return
      const active = runtime.webAttachment ? runtime.webAttachment.video : runtime.element
      if (target !== active) return
      // Ignore a stale queued `seeked` from an older seek if a newer seek is still in flight.
      if (event.type === 'seeked' && !target.seeking) {
        const hadPending = runtime.pendingSeek !== null
        this.resolveSeek(role)
        // An idle `seeked` arriving when no engine seek is pending proves a previously timed-out
        // browser seek has finished cleanly.
        if (!hadPending && runtime.unsettledSeekStage > 0) {
          runtime.unsettledSeekStage = 0
          runtime.unsettledRecoveryTime = null
        }
      }
      if (event.type === 'seeking') {
        runtime.nativeSeekRevision++
        runtime.unsettledRecoveryTime = null
      }
      if (event.type === 'ratechange') {
        const rate = target.playbackRate
        if (Math.abs(runtime.lastPlaybackRate - 1) > 1e-3 && Math.abs(rate - 1) <= 1e-3) {
          runtime.rateRecoveredAt = performance.now()
        }
        runtime.lastPlaybackRate = rate
      }
      if (event.type === 'playing' && runtime.switchingLevel && target.readyState >= HAVE_FUTURE_DATA) {
        runtime.switchingLevel = false
        runtime.observationRevision++
      }
      this.readElement(role)
    }
    for (const type of MEDIA_EVENTS) target.addEventListener(type, onEvent)
    return () => {
      for (const type of MEDIA_EVENTS) target.removeEventListener(type, onEvent)
    }
  }

  /** Pull everything observable off the element into state, then notify. */
  private readElement(role: SourceRole): void {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed) return
    const target = this.activeTarget(role)
    const previous = this.state[role]
    if (previous.status === 'empty') {
      // Volume and mute live on the element, which exists long before a source does, and the
      // overlay's sliders are live from first paint. Skipping them here left the slider
      // snapping back to 0 with a 🔇 icon while the level was in fact taken. Everything below
      // would only be a guess without media, so the empty state takes the audio fields alone.
      if (previous.volume === target.volume && previous.muted === target.muted) return
      this.commitRoleState(role, { ...previous, volume: target.volume, muted: target.muted })
      this.notify()
      return
    }

    const timebase = readTimebase(target, runtime.liveHint)
    const bufferedEnd = bufferedEndAt(target.buffered, target.currentTime)
    if (timebase?.kind === 'live') {
      const tail = Math.max(runtime.playlistEnd ?? Number.NEGATIVE_INFINITY, timebase.seekableEnd, bufferedEnd)
      this.observeLiveTail(role, tail)
    }
    this.commitRoleState(role, {
      ...previous,
      timebase,
      currentTime: target.currentTime,
      paused: target.paused,
      // `readyState` below HAVE_FUTURE_DATA while unpaused is a stall, not a pause.
      buffering: !target.paused && target.readyState < HAVE_FUTURE_DATA,
      seeking: target.seeking,
      bufferedEnd,
      volume: target.volume,
      muted: target.muted,
      isLive: timebase?.kind === 'live',
      livePosition: timebase?.kind === 'live' ? runtime.attachment?.livePosition() ?? null : null,
      segmentDuration: timebase?.kind === 'live' ? runtime.segmentDuration : null,
      partTargetDuration: timebase?.kind === 'live' ? runtime.partTargetDuration : null,
      // Metadata arriving is what turns a loading source into a usable one.
      // For `youtube-web`, require non-zero video dimensions (or firstFrame) so a blocked
      // page cannot falsely leave `'loading'` without picture.
      status:
        previous.status === 'loading'
        && target.readyState >= HAVE_METADATA
        && (!runtime.webAttachment || target.videoWidth > 0 || previous.firstFrame)
          ? 'ready'
          : previous.status,
    })
    this.trackUnsettledSeekRecovery(role)
    this.notify()
  }

  /**
   * Clear `unsettledSeekStage` automatically once the target is no longer seeking, has no pending
   * engine seek, and advances smoothly forward by at least 150 ms without another native `seeking`.
   */
  private trackUnsettledSeekRecovery(role: SourceRole): void {
    const runtime = this.runtime.get(role)
    if (!runtime || runtime.unsettledSeekStage === 0) return
    const target = this.activeTarget(role)
    if (
      runtime.pendingSeek !== null
      || target.seeking
      || target.paused
      || target.ended
      || target.readyState < HAVE_FUTURE_DATA
      || !Number.isFinite(target.currentTime)
    ) {
      runtime.unsettledRecoveryTime = null
      return
    }
    if (
      runtime.unsettledRecoveryTime === null
      || runtime.unsettledRecoveryNativeSeekRev !== runtime.nativeSeekRevision
    ) {
      runtime.unsettledRecoveryTime = target.currentTime
      runtime.unsettledRecoveryNativeSeekRev = runtime.nativeSeekRevision
      return
    }
    const delta = target.currentTime - runtime.unsettledRecoveryTime
    if (delta < 0 || delta > 5) {
      runtime.unsettledRecoveryTime = target.currentTime
      return
    }
    if (delta >= 0.15) {
      runtime.unsettledSeekStage = 0
      runtime.unsettledRecoveryTime = null
    }
  }

  private isPlayableReady(state: RoleState, target: MediaControlTarget): boolean {
    return state.status === 'ready'
      && state.error === null
      && !target.paused
      && !target.seeking
      && !target.ended
      && target.readyState >= HAVE_FUTURE_DATA
  }

  private isPresentableState(state: RoleState, target: MediaControlTarget): boolean {
    return state.status === 'ready'
      && state.error === null
      && (state.firstFrame || target.readyState >= HAVE_CURRENT_DATA)
  }

  private syncPlayableReadiness(role: SourceRole): void {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed) return
    const currentState = this.state[role]
    const target = this.activeTarget(role)
    const nowReady = this.isPlayableReady(currentState, target)
    const dropped = runtime.wasPlayableReady && !nowReady
    runtime.wasPlayableReady = nowReady
    const nowPresentable = this.isPresentableState(currentState, target)
    const becamePresentable = !runtime.wasPresentable && nowPresentable
    runtime.wasPresentable = nowPresentable
    if (dropped) {
      runtime.readinessDropRevision += 1
      for (const listener of this.readinessDropListeners) listener(role)
    }
    if (becamePresentable) {
      for (const listener of this.presentableListeners) listener(role)
    }
  }

  private commitRoleState(role: SourceRole, next: RoleState): void {
    this.state[role] = next
    this.syncPlayableReadiness(role)
  }

  /**
   * Coalesce bursts into one notification. `progress` and `timeupdate` fire several
   * times per second per source; re-rendering the whole page each time is waste.
   */
  private notify(): void {
    if (this.notifyQueued || this.disposed) return
    this.notifyQueued = true
    queueMicrotask(() => {
      this.notifyQueued = false
      if (this.disposed) return
      const snapshot = this.getState()
      for (const listener of this.listeners) listener(snapshot)
    })
  }

  getState(): EngineState {
    return { official: this.state.official, commentary: this.state.commentary }
  }

  subscribe(listener: (state: EngineState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Synchronously notified whenever a live stream's sealed tail advances (for phase extrapolation). */
  onLiveSeal(listener: (role: SourceRole, tail: number) => void): () => void {
    this.liveSealListeners.add(listener)
    return () => this.liveSealListeners.delete(listener)
  }

  /** Synchronously notified when an in-place HLS recovery resumes usable media. */
  onRecovered(listener: (role: SourceRole) => void): () => void {
    this.recoveredListeners.add(listener)
    return () => this.recoveredListeners.delete(listener)
  }

  /** Synchronously notified right before an in-place MediaSource reset (`recoverMediaError`). */
  onMediaReset(listener: (role: SourceRole) => void): () => void {
    this.mediaResetListeners.add(listener)
    return () => this.mediaResetListeners.delete(listener)
  }

  /**
   * Fail-closed check for whether `role` currently has a selected, decodable audio track.
   * Returns `false` for video-only inputs, unselected tracks, undecoded/unplayable audio,
   * or environments where no runtime audio confirmation exists.
   */
  hasActiveAudioTrack(role: SourceRole): boolean {
    const runtime = this.runtime.get(role)
    if (!runtime) return false
    const state = this.state[role]
    if (state.status !== 'ready' || state.error !== null) return false
    if (runtime.webAttachment) {
      return runtime.webAttachment.video.readyState >= HAVE_CURRENT_DATA
    }
    if (runtime.hlsAudioTrack === false) return false
    const video = runtime.element as HTMLVideoElement & {
      audioTracks?: ArrayLike<{ enabled?: boolean }>
      webkitAudioDecodedByteCount?: number
      mozHasAudio?: boolean
    }
    const tracks = video.audioTracks
    const hasTrackEntries = tracks != null && tracks.length > 0
    if (hasTrackEntries) {
      runtime.sawAudioTrackEntries = true
      let enabledCount = 0
      for (let i = 0; i < tracks.length; i++) {
        if (tracks[i]?.enabled !== false) enabledCount++
      }
      if (enabledCount === 0) return false
    } else if (tracks != null && runtime.sawAudioTrackEntries) {
      return false
    }
    if (typeof video.webkitAudioDecodedByteCount === 'number') {
      return video.webkitAudioDecodedByteCount > 0
    }
    if (typeof video.mozHasAudio === 'boolean') {
      return video.mozHasAudio
    }
    if (hasTrackEntries) {
      return true
    }
    return false
  }

  /** Synchronously notified whenever a previously playable role drops out of ready playback. */
  onReadinessDrop(listener: (role: SourceRole) => void): () => void {
    this.readinessDropListeners.add(listener)
    return () => this.readinessDropListeners.delete(listener)
  }

  /** Synchronously notified whenever a role transitions into a presentable (decoded/current-data) state. */
  onPresentable(listener: (role: SourceRole) => void): () => void {
    this.presentableListeners.add(listener)
    return () => this.presentableListeners.delete(listener)
  }

  private observeLiveTail(role: SourceRole, candidate: number | null): void {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed || candidate === null || !Number.isFinite(candidate)) return
    if (runtime.lastLiveTail === null || candidate < runtime.lastLiveTail - 1 || candidate > runtime.lastLiveTail + 0.05) {
      runtime.lastLiveTail = candidate
      for (const listener of this.liveSealListeners) listener(role, candidate)
    }
  }

  /** The recognition sampler grabs frames straight off these. */
  element(role: SourceRole): HTMLVideoElement {
    const runtime = this.runtime.get(role)
    if (!runtime) throw new Error(`unknown role: ${role}`)
    return runtime.element
  }

  /** Control-plane target for playback/sync (native `<video>` or virtual `youtube-web` adapter). */
  controlTarget(role: SourceRole): MediaControlTarget {
    return this.activeTarget(role)
  }

  /** True when `role` is currently using YouTube Official Web Player mode. */
  isWebPlayer(role: SourceRole): boolean {
    const runtime = this.runtime.get(role)
    return Boolean(runtime?.webAttachment || this.state[role]?.descriptor?.kind === 'youtube-web')
  }

  /** True when a `youtube-web` role is currently playing an ad. */
  isWebPlayerAd(role: SourceRole): boolean {
    return Boolean(this.runtime.get(role)?.webAttachment?.video.adPlaying)
  }

  /** Set playback rate on whichever target (native or `youtube-web`) currently owns `role`. */
  setPlaybackRate(role: SourceRole, rate: number): void {
    if (this.disposed || !Number.isFinite(rate) || rate <= 0) return
    const target = this.controlTarget(role)
    target.playbackRate = rate
  }

  /**
   * Bind or unbind the persistent Electron `<webview>` element for a role without
   * detaching or reloading it across main/preview swaps.
   */
  attachWebviewElement(role: SourceRole, webview: HTMLElement | null): void {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed) return
    runtime.webviewElement = webview
    runtime.webAttachment?.bindWebview(webview)
  }

  /** Subscribe to on-demand 128x72 RGBA frames emitted by a `youtube-web` role. */
  subscribeWebFrames(
    role: SourceRole,
    listener: WebFrameListener,
    options?: { maxWidth?: number; intervalMs?: number },
  ): () => void {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed) return () => {}
    runtime.webFrameSubscribers.set(listener, {
      maxWidth: options?.maxWidth ?? 128,
      intervalMs: options?.intervalMs ?? 66,
    })
    this.syncWebFrameSampling(role)
    return () => {
      const current = this.runtime.get(role)
      if (!current) return
      current.webFrameSubscribers.delete(listener)
      this.syncWebFrameSampling(role)
    }
  }

  /** Capture a PNG frame data URL for either native `<video>` or `youtube-web` roles. */
  async captureFrameAsync(role: SourceRole, maxWidth = 3840): Promise<string> {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed) throw new Error('当前视频帧不可用')
    if (this.isWebPlayer(role)) {
      const fallback = this.onWebPlayerCaptureFallback
        ? (width?: number) => this.onWebPlayerCaptureFallback!(role, width)
        : undefined
      if (runtime.webAttachment) {
        return runtime.webAttachment.captureFullFrame(maxWidth, fallback)
      }
      if (fallback) {
        const res = await fallback(maxWidth)
        const dataUrl = typeof res === 'string' ? res : res?.dataUrl
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) return dataUrl
      }
      throw new Error('当前视频帧不可用')
    }
    return captureVideoFrame(runtime.element, maxWidth)
  }

  /**
   * Move a role's element into `container`. Called on every main/preview swap;
   * uses state-preserving `moveBefore` when available so an already-connected `<video>`
   * relocates atomically without disconnecting from the document, falling back to
   * `appendChild` in environments without `moveBefore`.
   */
  mount(role: SourceRole, container: HTMLElement | null): void {
    // Tolerant rather than `element(role)`: React detaches refs while unmounting, so on a
    // disposed engine this runs with nothing left to move. A throw from a ref callback is
    // uncatchable by the component, and there is no work to do here anyway — unlike
    // `element`, which stays strict because its callers need a real element back.
    const runtime = this.runtime.get(role)
    if (!runtime) return
    const { element } = runtime
    if (!container) {
      element.remove()
      return
    }
    if (element.parentElement === container) return
    const movable = container as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }
    if (element.isConnected && container.isConnected && typeof movable.moveBefore === 'function') {
      try {
        movable.moveBefore(element, null)
        return
      } catch {
        // Fallback when moving across incompatible trees.
      }
    }
    container.appendChild(element)
  }

  /** Update descriptor metadata (e.g. refreshed quality options) without reloading media. */
  patchDescriptor(
    role: SourceRole,
    patch: Partial<Pick<MediaDescriptor, 'sourceQualities' | 'sourceQuality' | 'videoCodec' | 'audioCodec' | 'bufferGeneration' | 'bufferRetainSeconds' | 'producerId' | 'lowLatency' | 'sourceNotes'>>,
  ): void {
    const existing = this.state[role].descriptor
    if (!existing || this.disposed) return
    this.commitRoleState(role, { ...this.state[role], descriptor: { ...existing, ...patch } })
    this.notify()
  }

  async load(role: SourceRole, descriptor: MediaDescriptor): Promise<void> {
    const runtime = this.runtime.get(role)
    if (!runtime || this.disposed) return
    const generation = ++runtime.generation
    runtime.observationRevision++
    this.teardown(role)
    const controller = new AbortController()
    runtime.attachmentAbort = controller
    runtime.unsettledSeekStage = 0
    runtime.unsettledRecoveryTime = null
    runtime.liveHint = undefined
    runtime.hlsAudioTrack = null
    runtime.sawAudioTrackEntries = false
    runtime.continuity = null
    runtime.playingFragment = null
    runtime.discontinuities = 0
    runtime.playlistStart = null
    runtime.playlistEnd = null
    runtime.lastLiveTail = null
    runtime.segmentDuration = null
    runtime.partTargetDuration = null
    runtime.fragment = null
    runtime.diagnosticError = null
    runtime.switchingLevel = false
    runtime.lastPlaybackRate = 1
    runtime.rateRecoveredAt = 0

    this.commitRoleState(role, {
      ...this.state[role],
      descriptor,
      status: 'loading',
      error: null,
      timebase: null,
      currentTime: 0,
      quality: [AUTO_QUALITY],
      level: -1,
      autoLevel: -1,
      attachMode: null,
      livePosition: null,
      segmentDuration: null,
      partTargetDuration: null,
      firstFrame: false,
    })
    this.notify()

    /** A source swapped during `await attachMedia` must not be written back. */
    const current = () => runtime.generation === generation && !this.disposed

    if (descriptor.kind === 'youtube-web') {
      const initialVolume = this.state[role].volume
      const initialMuted = this.state[role].muted
      const webAttachment = new YouTubeWebPlayerAttachment({
        url: descriptor.url,
        initialVolume,
        initialMuted,
        handlers: {
          onReady: () => {
            if (!current()) return
            this.readElement(role)
          },
          onFirstFrame: () => {
            if (!current() || this.state[role].firstFrame) return
            this.commitRoleState(role, { ...this.state[role], firstFrame: true })
            this.notify()
          },
          onLiveHint: (isLive) => {
            if (!current()) return
            runtime.liveHint = isLive
            this.readElement(role)
          },
          onQualityOptions: (options) => {
            if (!current()) return
            this.commitRoleState(role, { ...this.state[role], quality: options })
            this.notify()
          },
          onLevelSwitch: (level, autoLevel) => {
            if (!current()) return
            this.commitRoleState(role, { ...this.state[role], level, autoLevel })
            this.notify()
          },
          onAdStateChange: () => {
            if (!current()) return
            this.notify()
          },
          onMetadata: (meta) => {
            if (!current()) return
            const webVideoCodec = meta.videoCodec === 'av1' || meta.videoCodec === 'vp9' || meta.videoCodec === 'h264'
              ? meta.videoCodec
              : undefined
            if (webVideoCodec !== undefined && this.state[role].webVideoCodec !== webVideoCodec) {
              this.commitRoleState(role, { ...this.state[role], webVideoCodec })
              this.notify()
            }
            const nextCodec = meta.videoCodec === 'av1' || meta.videoCodec === 'vp9' ? meta.videoCodec : undefined
            if (meta.videoCodec !== undefined && this.state[role].descriptor?.videoCodec !== nextCodec) {
              this.patchDescriptor(role, { videoCodec: nextCodec })
            }
          },
          onError: (error) => {
            if (!current()) return
            this.commitRoleState(role, {
              ...this.state[role],
              error,
              status: error.fatal ? 'error' : this.state[role].status,
            })
            this.notify()
          },
          onFrame: (frame) => {
            if (!current()) return
            for (const listener of runtime.webFrameSubscribers.keys()) {
              listener(frame)
            }
          },
          onMutedChange: (muted) => {
            if (!current()) return
            this.invokeWebPlayerMuted(role, muted)
          },
        },
      })
      runtime.webAttachment = webAttachment
      runtime.attachment = webAttachment
      runtime.webDetach = this.listen(role, webAttachment.video)
      this.commitRoleState(role, { ...this.state[role], attachMode: webAttachment.mode })
      if (runtime.webviewElement) {
        webAttachment.bindWebview(runtime.webviewElement)
      }
      this.syncWebFrameSampling(role)
      this.invokeWebPlayerMuted(role, initialMuted)
      this.readElement(role)
      return
    }

    this.watchFirstFrame(role, current)

    try {
      const attachment = await attachMedia(runtime.element, descriptor, {
        onPlayingContinuity: cc => {
          if (!current()) return
          if (runtime.switchingLevel && runtime.element.readyState >= runtime.element.HAVE_FUTURE_DATA) {
            runtime.switchingLevel = false
            runtime.observationRevision++
          }
          const forwardChanged = runtime.continuity !== null && cc > runtime.continuity
          const anyChanged = runtime.continuity !== null && cc !== runtime.continuity
          if (forwardChanged) runtime.discontinuities++
          if (anyChanged) runtime.continuityRevision++
          runtime.continuity = cc
          if (anyChanged) this.notify()
        },
        onPlayingFragment: fragment => {
          if (!current()) return
          runtime.playingFragment = fragment
        },
        onPlaylist: (start, end, segmentDuration = null, partTargetDuration = null) => {
          if (!current()) return
          runtime.playlistStart = start
          runtime.playlistEnd = end
          if (end !== null && (runtime.liveHint === true || this.state[role].isLive)) {
            this.observeLiveTail(role, end)
          }
          const nextDuration = typeof segmentDuration === 'number' && Number.isFinite(segmentDuration) && segmentDuration > 0
            ? segmentDuration : null
          const nextPartTarget = typeof partTargetDuration === 'number' && Number.isFinite(partTargetDuration) && partTargetDuration > 0
            ? partTargetDuration : null
          const previousDuration = runtime.segmentDuration
          const previousPartTarget = runtime.partTargetDuration
          runtime.segmentDuration = nextDuration
          runtime.partTargetDuration = nextPartTarget
          const segChanged = (previousDuration === null) !== (nextDuration === null)
            || (previousDuration !== null && nextDuration !== null && Math.abs(previousDuration - nextDuration) >= 0.05)
          const partChanged = (previousPartTarget === null) !== (nextPartTarget === null)
            || (previousPartTarget !== null && nextPartTarget !== null && Math.abs(previousPartTarget - nextPartTarget) >= 0.02)
          if (this.state[role].isLive && (segChanged || partChanged)) {
            this.commitRoleState(role, {
              ...this.state[role],
              segmentDuration: nextDuration,
              partTargetDuration: nextPartTarget,
            })
            this.notify()
          }
        },
        onFragment: (phase, elapsedMs, start, end, loadMs) => {
          if (!current()) return
          runtime.fragment = { phase, elapsedMs, start, end, loadMs }
          runtime.fragmentAt = performance.now()
        },
        onDiagnosticError: (type, details) => {
          if (!current()) return
          runtime.diagnosticError = { type, details }
          runtime.diagnosticErrorAt = performance.now()
          if (HLS_INTERNAL_SEEK_ERRORS.has(details)) {
            runtime.hlsSeekErrorRevision++
          }
        },
        onLevelSwitching: () => {
          if (!current()) return
          runtime.switchingLevel = true
          runtime.observationRevision++
        },
        onQualityOptions: (options) => {
          if (!current()) return
          this.commitRoleState(role, { ...this.state[role], quality: options })
          // Official YouTube/Twitch streams play their top rendition from the start. The list
          // is highest-first after 自动, so options[1] is it. Commentary keeps ABR: a
          // streamer's restream is what a slow connection should give up first.
          const top = options[1]
          // A single rendition is already fixed; selecting it again restarts playlist loading.
          if (role === 'official' && top && options.length > 2 && (descriptor.platform === 'youtube' || descriptor.platform === 'twitch')) {
            queueMicrotask(() => { if (current()) this.setLevel(role, top.level) })
          }
          this.notify()
        },
        onLevelSwitch: (level, autoLevel) => {
          if (!current()) return
          if (runtime.switchingLevel) runtime.observationRevision++
          runtime.switchingLevel = false
          this.commitRoleState(role, { ...this.state[role], level, autoLevel })
          this.notify()
        },
        onError: (error) => {
          if (!current()) return
          this.commitRoleState(role, {
            ...this.state[role],
            error,
            // A non-fatal error is recoverable, so the source stays usable.
            status: error.fatal ? 'error' : this.state[role].status,
          })
          this.notify()
        },
        onLiveHint: (isLive) => {
          if (!current()) return
          runtime.liveHint = isLive
          this.readElement(role)
        },
        onAudioTrackState: (hasAudio) => {
          if (!current()) return
          if (runtime.hlsAudioTrack !== hasAudio) {
            runtime.hlsAudioTrack = hasAudio
            this.notify()
          }
        },
        onMediaReset: () => {
          if (!current()) return
          runtime.mediaResetRevision++
          if (this.state[role].firstFrame) {
            this.commitRoleState(role, { ...this.state[role], firstFrame: false })
            this.watchFirstFrame(role, current)
            this.notify()
          }
          for (const listener of this.mediaResetListeners) listener(role)
        },
        onRewindWindowExpired: () => {
          if (!current()) return
          this.commitRoleState(role, {
            ...this.state[role],
            error: {
              fatal: false,
              message: '回看位置已超出本地缓冲窗口，已暂停以保留当前对齐状态',
              hint: '可点击「追回最新」继续观看，或重新执行对齐',
            },
          })
          this.readElement(role)
        },
        onRecovered: () => {
          if (!current()) return
          const previous = this.state[role]
          if (previous.status !== 'error' && !previous.error) return
          this.commitRoleState(role, {
            ...previous,
            error: null,
            status: previous.status === 'error' ? 'loading' : previous.status,
          })
          this.readElement(role)
          for (const listener of this.recoveredListeners) listener(role)
        },
      }, controller.signal)
      if (!current()) {
        attachment.destroy()
        return
      }
      runtime.attachment = attachment
      this.commitRoleState(role, { ...this.state[role], attachMode: attachment.mode })
      this.readElement(role)
    } catch (error) {
      if (!current()) return
      this.commitRoleState(role, {
        ...this.state[role],
        status: 'error',
        error: {
          fatal: true,
          message: error instanceof Error ? error.message : '载入失败',
          detail: errorDetails(error),
          hint: '请检查地址是否可访问，然后重新载入片源',
        },
      })
      this.notify()
    }
  }

  /** Mark `firstFrame` once the element presents one; a newer load supersedes the watch. */
  private watchFirstFrame(role: SourceRole, current: () => boolean): void {
    const element = this.runtime.get(role)?.element
    if (!element) return
    const mark = (): void => {
      if (!current() || this.state[role].firstFrame) return
      this.commitRoleState(role, { ...this.state[role], firstFrame: true })
      this.notify()
    }
    if (typeof element.requestVideoFrameCallback === 'function') {
      element.requestVideoFrameCallback(() => mark())
      return
    }
    // Without the callback, decoded data at the playhead is the closest signal.
    const onData = (): void => {
      if (!current()) { element.removeEventListener('loadeddata', onData); return }
      if (element.readyState >= element.HAVE_CURRENT_DATA && element.videoWidth > 0) {
        element.removeEventListener('loadeddata', onData)
        mark()
      }
    }
    element.addEventListener('loadeddata', onData)
  }

  /** Release the attachment and the element's buffer, keeping the element itself. */
  private teardown(role: SourceRole): void {
    const runtime = this.runtime.get(role)
    if (!runtime) return
    this.resolveSeek(role, 'aborted')
    runtime.playingFragment = null
    runtime.attachmentAbort?.abort()
    runtime.attachmentAbort = null
    if (runtime.webDetach) {
      runtime.webDetach()
      runtime.webDetach = null
    }
    if (runtime.webAttachment) {
      runtime.element.volume = runtime.webAttachment.video.volume
      runtime.element.muted = runtime.webAttachment.video.muted
      runtime.webAttachment.destroy()
      runtime.webAttachment = null
      // Clear the retiring `<webview>` node so a reload/switch never binds the new
      // attachment to the outgoing element before React mounts the newly keyed `<webview>`.
      runtime.webviewElement = null
    } else {
      runtime.attachment?.destroy()
    }
    runtime.attachment = null
    runtime.element.pause()
    runtime.element.playbackRate = 1
    runtime.element.removeAttribute('src')
    // Without an explicit load() the old buffer is kept and the next source can
    // briefly show the previous frame.
    runtime.element.load()
  }

  unload(role: SourceRole): void {
    const runtime = this.runtime.get(role)
    if (!runtime) return
    runtime.generation += 1
    runtime.observationRevision++
    this.teardown(role)
    runtime.webviewElement = null
    runtime.unsettledSeekStage = 0
    runtime.unsettledRecoveryTime = null
    runtime.continuity = null
    runtime.discontinuities = 0
    runtime.liveHint = undefined
    runtime.hlsAudioTrack = null
    runtime.sawAudioTrackEntries = false
    runtime.lastLiveTail = null
    this.commitRoleState(role, {
      ...initialRoleState(role),
      volume: this.state[role].volume,
      muted: this.state[role].muted,
    })
    this.notify()
  }

  snapshot(role: SourceRole): MediaSnapshot | null {
    const runtime = this.runtime.get(role)
    if (!runtime) return null
    const state = this.state[role]
    if (!state.descriptor) return null
    const target = this.activeTarget(role)
    const timebase = readTimebase(target, runtime.liveHint)
    if (!timebase) return null
    return {
      role,
      currentTime: target.currentTime,
      timebase,
      ready: state.status === 'ready' && target.readyState >= HAVE_METADATA,
    }
  }

  /** Timing revisions used on the frame path without reading or allocating buffered ranges. */
  playbackRevisions(role: SourceRole) {
    const {
      generation,
      mediaResetRevision,
      observationRevision,
      discontinuities,
      continuityRevision,
      seekRevision,
      nativeSeekRevision,
      readinessDropRevision,
    } = this.runtime.get(role)!
    return {
      generation,
      mediaResetRevision,
      observationRevision,
      discontinuities,
      continuityRevision,
      seekRevision,
      nativeSeekRevision,
      readinessDropRevision,
    }
  }

  /** Read the actual elements, including fields that do not emit media events reliably. */
  playbackSample(role: SourceRole): Omit<PlaybackDiagnosticInput, 'at' | 'timerLateMs' | 'localBuffer' | 'observing'> & {
    generation: number
    discontinuities: number
    continuityRevision: number
    busy: boolean
    observationRevision: number
    seekRevision: number
    nativeSeekRevision: number
    readinessDropRevision: number
    playbackRate: number
  } {
    this.syncPlayableReadiness(role)
    this.trackUnsettledSeekRecovery(role)
    const runtime = this.runtime.get(role)!
    const video = this.activeTarget(role)
    const ranges = video.buffered
    const seekable = video.seekable
    const quality = runtime.webAttachment ? null : video.getVideoPlaybackQuality?.()
    const droppedFramesSuppressed = !runtime.webAttachment && isNonPaintedParkedVideo(video as HTMLVideoElement)
    const droppedFrames = runtime.webAttachment
      ? runtime.webAttachment.video.droppedVideoFrames
      : (droppedFramesSuppressed ? null : (quality?.droppedVideoFrames ?? null))
    const totalVideoFrames = runtime.webAttachment
      ? runtime.webAttachment.video.totalVideoFrames
      : (quality?.totalVideoFrames ?? null)
    return {
      currentTime: video.currentTime, paused: video.paused, seeking: video.seeking, ended: video.ended,
      readyState: video.readyState,
      buffered: Array.from({ length: ranges.length }, (_, index) => [ranges.start(index), ranges.end(index)]),
      seekableStart: seekable.length ? seekable.start(0) : null,
      seekableEnd: seekable.length ? seekable.end(seekable.length - 1) : null,
      playlistStart: runtime.playlistStart, playlistEnd: runtime.playlistEnd,
      fragment: runtime.fragment ? { ...runtime.fragment, elapsedMs: runtime.fragment.elapsedMs
        + (runtime.fragment.phase === 'buffered' ? 0 : Math.max(0, performance.now() - runtime.fragmentAt)) } : null,
      error: runtime.diagnosticError ? { ...runtime.diagnosticError, ageMs: Math.max(0, performance.now() - runtime.diagnosticErrorAt) } : null,
      droppedFrames,
      droppedFramesSuppressed,
      totalVideoFrames,
      generation: runtime.generation,
      discontinuities: runtime.discontinuities,
      continuityRevision: runtime.continuityRevision,
      observationRevision: runtime.observationRevision,
      seekRevision: runtime.seekRevision,
      nativeSeekRevision: runtime.nativeSeekRevision,
      readinessDropRevision: runtime.readinessDropRevision,
      playbackRate: Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
      busy: runtime.pendingSeek !== null || runtime.switchingLevel,
    }
  }

  seekOutcomeSequence(role: SourceRole): number {
    return this.runtime.get(role)?.seekOutcomeSeq ?? 0
  }

  seekOutcomeFor(role: SourceRole, promise: Promise<boolean>, seqBefore: number): MediaSeekOutcome | null {
    const exact = this.seekOutcomeByPromise.get(promise)
    if (exact) return exact
    const last = this.runtime.get(role)?.lastSeekOutcome
    return last && last.seq === seqBefore + 1 ? last.outcome : null
  }

  /**
   * Seek and report both S5 landing accuracy (`ok`) and conservative settlement/cleanliness
   * metadata for rewind accounting and live keyframe-snap recovery.
   */
  seekDetailed(role: SourceRole, target: number, options?: MediaSeekOptions): Promise<MediaSeekOutcome> {
    const runtime = this.runtime.get(role)
    const recordOutcome = (outcome: MediaSeekOutcome): MediaSeekOutcome => {
      if (runtime) {
        runtime.seekOutcomeSeq++
        runtime.lastSeekOutcome = { seq: runtime.seekOutcomeSeq, outcome }
      }
      return outcome
    }
    const refused = (generation = runtime?.generation ?? 0): MediaSeekOutcome => recordOutcome({
      ok: false,
      dispatched: false,
      settled: false,
      clean: false,
      generation,
      reason: 'refused',
    })
    if (!runtime || this.disposed || !Number.isFinite(target)) return Promise.resolve(refused())
    const element = this.activeTarget(role)
    if (element.readyState < HAVE_METADATA) return Promise.resolve(refused(runtime.generation))
    const timebase = readTimebase(element, runtime.liveHint)
    if (!timebase) return Promise.resolve(refused(runtime.generation))

    const { target: clamped } = clampSeek(target, timebase)
    const baseTolerance =
      options?.toleranceSeconds !== undefined && Number.isFinite(options.toleranceSeconds) && options.toleranceSeconds >= 0
        ? options.toleranceSeconds
        : this.seekTolerance
    const noopTolerance =
      options?.noopToleranceSeconds !== undefined && Number.isFinite(options.noopToleranceSeconds) && options.noopToleranceSeconds >= 0
        ? options.noopToleranceSeconds
        : Math.min(baseTolerance, SEEK_NOOP_TOLERANCE_SECONDS)
    const requestedDelta = Math.abs(element.currentTime - clamped)
    // A no-op seek fires no `seeked` event in some browsers, so it would hang.
    if (withinSeekThreshold(requestedDelta, noopTolerance) && !element.seeking) {
      const clean = runtime.unsettledSeekStage === 0 && runtime.pendingSeek === null
      return Promise.resolve(recordOutcome({
        ok: true,
        dispatched: false,
        settled: true,
        clean,
        generation: runtime.generation,
        reason: clean ? 'noop' : 'ambiguous',
      }))
    }
    const landingTolerance =
      options?.toleranceSeconds !== undefined && Number.isFinite(options.toleranceSeconds) && options.toleranceSeconds >= 0
        ? baseTolerance
        : !withinSeekThreshold(requestedDelta, noopTolerance) && requestedDelta < baseTolerance
          ? Math.max(noopTolerance, requestedDelta * 0.5)
          : baseTolerance

    const wasOverlapping = runtime.pendingSeek !== null || element.seeking || runtime.unsettledSeekStage === 2
    if (runtime.pendingSeek !== null || element.seeking) {
      runtime.unsettledSeekStage = 2
      runtime.unsettledRecoveryTime = null
    }

    // A superseded seek is not a success: whoever awaited it asked for a position
    // this element is no longer heading to.
    this.resolveSeek(role, 'superseded')

    runtime.observationRevision++
    runtime.seekRevision++
    const generation = runtime.generation
    const nativeSeekBefore = runtime.nativeSeekRevision
    const hlsSeekErrorBefore = runtime.hlsSeekErrorRevision
    return new Promise<MediaSeekOutcome>((resolve) => {
      const finish = (outcome: MediaSeekOutcome) => resolve(recordOutcome(outcome))
      const timer = setTimeout(() => {
        runtime.pendingSeek = null
        runtime.unsettledSeekStage = 2
        runtime.unsettledRecoveryTime = null
        runtime.webAttachment?.video.resetPendingSeek()
        this.readElement(role)
        finish({
          ok: false,
          dispatched: true,
          settled: false,
          clean: false,
          generation,
          reason: 'timeout',
        })
      }, this.seekTimeoutMs)
      runtime.pendingSeek = {
        generation,
        target: clamped,
        tolerance: landingTolerance,
        wasOverlapping,
        nativeSeekBefore,
        hlsSeekErrorBefore,
        timer,
        settle: (outcome) => {
          clearTimeout(timer)
          finish(outcome)
        },
      }
      try {
        runtime.attachment?.resumeLoad?.(clamped)
        element.currentTime = clamped
      } catch {
        runtime.pendingSeek = null
        runtime.webAttachment?.video.resetPendingSeek()
        clearTimeout(timer)
        resolve(refused(generation))
      }
    })
  }

  /**
   * Seek and report whether the element actually got there.
   *
   * `AutoSyncDeps.seek` awaits this and refuses to claim an alignment on a false, so
   * "resolved" has to mean "confirmed by a `seeked` event landing within tolerance",
   * never "we assigned currentTime and hoped". A target outside the DVR window is
   * clamped first — the shortfall is the plan's business, not the element's.
   *
   * Early-return uses a strict no-op threshold (default 0.01 s) instead of the coarse
   * keyframe landing tolerance (0.12 s), so legitimate 0.05 s / 0.10 s manual nudges
   * still assign `element.currentTime` and report their actual landing accuracy.
   */
  seek(role: SourceRole, target: number, options?: MediaSeekOptions): Promise<boolean> {
    let promise!: Promise<boolean>
    promise = this.seekDetailed(role, target, options).then((outcome) => {
      this.seekOutcomeByPromise.set(promise, outcome)
      return outcome.ok
    })
    return promise
  }

  /** Settle a pending seek. `overrideReason` omitted means "judge it by where we landed". */
  private resolveSeek(role: SourceRole, overrideReason?: 'superseded' | 'aborted'): void {
    const runtime = this.runtime.get(role)
    const pending = runtime?.pendingSeek
    if (!runtime || !pending) return
    runtime.pendingSeek = null
    if (overrideReason) {
      if (overrideReason === 'aborted') {
        runtime.webAttachment?.video.resetPendingSeek()
      }
      pending.settle({
        ok: false,
        dispatched: true,
        settled: false,
        clean: false,
        generation: pending.generation,
        reason: overrideReason,
      })
      return
    }
    const ok = withinSeekThreshold(Math.abs(this.activeTarget(role).currentTime - pending.target), pending.tolerance)
    const nativeSeekDelta = runtime.nativeSeekRevision - pending.nativeSeekBefore
    const hlsErrorDuringSeek = runtime.hlsSeekErrorRevision !== pending.hlsSeekErrorBefore
    const singleCleanSeek =
      nativeSeekDelta === 1
      && !hlsErrorDuringSeek
      && pending.generation === runtime.generation
    const clean = !pending.wasOverlapping && singleCleanSeek
    if (singleCleanSeek && !runtime.element.seeking) {
      if (runtime.unsettledSeekStage === 2) {
        runtime.unsettledSeekStage = 1
      } else if (runtime.unsettledSeekStage === 1) {
        runtime.unsettledSeekStage = 0
        runtime.unsettledRecoveryTime = null
      }
    }
    pending.settle({
      ok,
      dispatched: true,
      settled: true,
      clean,
      generation: pending.generation,
      reason: !clean ? 'ambiguous' : ok ? 'landed' : 'keyframe-miss',
    })
  }

  /**
   * Start or stop both sources together. Playing them separately would drift them
   * apart by however long the user took between the two clicks.
   */
  async setPlaying(playing: boolean): Promise<void> {
    const targets = SOURCE_ROLES.filter((role) => this.state[role].descriptor !== null)
    if (!playing) {
      for (const role of targets) this.controlTarget(role).pause()
      return
    }
    const results = await Promise.allSettled(targets.map((role) => this.controlTarget(role).play()))
    results.forEach((result, index) => {
      const role = targets[index]
      if (result.status !== 'rejected' || !role) return
      // Autoplay is the usual cause, and it is the user's to fix, not a load failure.
      this.commitRoleState(role, {
        ...this.state[role],
        error: {
          fatal: false,
          message: '浏览器拒绝了自动播放',
          detail: errorDetails(result.reason),
          hint: '请点击「播放」重试',
        },
      })
      this.notify()
    })
  }

  setVolume(role: SourceRole, volume: number, options?: { preserveMuted?: boolean }): void {
    const runtime = this.runtime.get(role)
    if (!runtime) return
    const clamped = Math.min(1, Math.max(0, volume))
    runtime.element.volume = clamped
    if (runtime.webAttachment) {
      runtime.webAttachment.video.volume = clamped
    }
    const target = this.activeTarget(role)
    // Raising the volume of a muted source looks broken, so unmute with it unless
    // the caller explicitly manages mute state (e.g. session transient mute overrides).
    if (!options?.preserveMuted && target.volume > 0 && target.muted) {
      this.setMuted(role, false)
      return
    }
    this.readElement(role)
  }

  setMuted(role: SourceRole, muted: boolean): void {
    const runtime = this.runtime.get(role)
    if (!runtime) return
    runtime.element.muted = muted
    if (runtime.webAttachment) {
      runtime.webAttachment.video.muted = muted
    } else if (this.isWebPlayer(role)) {
      this.invokeWebPlayerMuted(role, muted)
    }
    this.readElement(role)
  }

  /** Exactly one source carries audio; the other is always muted. */
  setAudioRole(role: SourceRole): void {
    for (const candidate of SOURCE_ROLES) {
      const muted = candidate !== role
      const runtime = this.runtime.get(candidate)
      if (!runtime) continue
      runtime.element.muted = muted
      if (runtime.webAttachment) {
        runtime.webAttachment.video.muted = muted
      } else if (this.isWebPlayer(candidate)) {
        this.invokeWebPlayerMuted(candidate, muted)
      }
    }
    for (const candidate of SOURCE_ROLES) this.readElement(candidate)
  }

  setLevel(role: SourceRole, level: number): void {
    const runtime = this.runtime.get(role)
    if (!runtime) return
    if (runtime.attachment?.mode === 'hlsjs' && level !== this.state[role].level) {
      runtime.switchingLevel = true
      runtime.observationRevision++
    }
    runtime.attachment?.setLevel(level)
    this.commitRoleState(role, { ...this.state[role], level })
    this.notify()
  }

  /** Where live playback rejoins for this source, read now; null for VOD or native playback. */
  livePosition(role: SourceRole): number | null {
    return this.runtime.get(role)?.attachment?.livePosition() ?? null
  }

  /**
   * Read the current local-buffer fragment anchor for one role when playback is steady
   * at 1.0x (or optionally within a gentle micro-nudge band while already casting) and not
   * seeking. Smoothly bridges brief rate-nudge recoveries without dropping anchors at
   * fragment edges before the next `FRAG_CHANGED` arrives.
   */
  castAnchor(
    role: SourceRole,
    options: { allowMicroRateNudge?: boolean } = {},
  ): CastPlaybackAnchor | null {
    const runtime = this.runtime.get(role)
    const state = this.state[role]
    if (!runtime || !state.descriptor || state.status !== 'ready') return null
    const generation = parseLocalBufferGeneration(state.descriptor.url)
    const fragment = runtime.playingFragment
    if (!generation || !fragment) return null
    const video = runtime.element
    const rateDiff = Math.abs(video.playbackRate - 1)
    const maxRateDiff = options.allowMicroRateNudge ? 0.08 : 1e-3
    if (
      video.paused
      || video.seeking
      || video.ended
      || !Number.isFinite(video.playbackRate)
      || rateDiff > maxRateDiff
      || video.readyState < video.HAVE_FUTURE_DATA
      || runtime.pendingSeek !== null
      || runtime.switchingLevel
    ) {
      return null
    }
    const recentlyRecoveredRate = runtime.rateRecoveredAt > 0
      && performance.now() - runtime.rateRecoveredAt <= 1_500
    const upperSlack = recentlyRecoveredRate ? 0.25 : 0.05
    const rawOffset = video.currentTime - fragment.start
    if (!Number.isFinite(rawOffset) || rawOffset < -0.05 || rawOffset > fragment.duration + upperSlack) {
      return null
    }
    const inSegmentOffset = Math.min(fragment.duration, Math.max(0, rawOffset))
    return {
      role,
      generation,
      sequence: fragment.sn,
      inSegmentOffset,
      cc: fragment.cc,
      fragmentStart: fragment.start,
      fragmentDuration: fragment.duration,
    }
  }

  /** Sample both roles synchronously at the same instant for cast alignment. */
  castAnchorPair(
    now: () => number = () => performance.now(),
    options: { allowMicroRateNudge?: boolean } = {},
  ): CastAnchorPair | null {
    const official = this.castAnchor('official', options)
    const commentary = this.castAnchor('commentary', options)
    if (!official || !commentary) return null
    return { official, commentary, sampledAtMs: now() }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const role of SOURCE_ROLES) {
      const runtime = this.runtime.get(role)
      if (!runtime) continue
      this.resolveSeek(role, 'aborted')
      runtime.element.playbackRate = 1
      runtime.attachmentAbort?.abort()
      runtime.attachmentAbort = null
      runtime.webDetach?.()
      runtime.webDetach = null
      if (runtime.webAttachment) {
        runtime.webAttachment.destroy()
        runtime.webAttachment = null
      } else {
        runtime.attachment?.destroy()
      }
      runtime.webviewElement = null
      runtime.webFrameSubscribers.clear()
      runtime.detach?.()
      runtime.element.remove()
    }
    this.runtime.clear()
    this.listeners.clear()
    this.liveSealListeners.clear()
    this.recoveredListeners.clear()
    this.mediaResetListeners.clear()
    this.readinessDropListeners.clear()
    this.presentableListeners.clear()
  }
}
