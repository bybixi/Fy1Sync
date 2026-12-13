import type { SourceRole } from '../src/core/types'

export const YOUTUBE_WEB_PLAYER_PARTITION = 'fy1sync-youtube-player' as const
export const YOUTUBE_WEB_PLAYER_PRELOAD_FILENAME = 'youtube-player-preload.cjs' as const
export const YOUTUBE_WEB_PLAYER_IPC_CHANNEL = 'stream-syncer:youtube-web-player-invoke' as const
export const YOUTUBE_WEB_PLAYER_HOST_CHANNEL = 'fy1-yt-player' as const
export const YOUTUBE_WEB_PLAYER_GUEST_CHANNEL = 'fy1-yt-cmd' as const

export interface PrepareYouTubeWebPlayerResult {
  url: string
  partition: typeof YOUTUBE_WEB_PLAYER_PARTITION
  loggedIn: boolean
  videoId?: string
  channel?: string
}

export interface YouTubeWebPlayerMethods {
  prepareYouTubeWebPlayer: {
    args: { role: SourceRole; input: string }
    result: PrepareYouTubeWebPlayerResult
  }
  stopYouTubeWebPlayer: {
    args: { role: SourceRole }
    result: { ok: true }
  }
  setYouTubeWebMuted: {
    args: { role: SourceRole; muted: boolean }
    result: { ok: true }
  }
  captureYouTubeWebFrame: {
    args: { role: SourceRole; maxWidth?: number }
    result: { dataUrl: string; width: number; height: number }
  }
  setYouTubeWebAdBlock: {
    args: { enabled: boolean }
    result: { ok: true }
  }
}

export const YOUTUBE_WEB_PLAYER_METHODS = [
  'prepareYouTubeWebPlayer',
  'stopYouTubeWebPlayer',
  'setYouTubeWebMuted',
  'captureYouTubeWebFrame',
  'setYouTubeWebAdBlock',
] as const satisfies readonly (keyof YouTubeWebPlayerMethods)[]

export interface YouTubeWebQualityItem {
  id: string
  label: string
  height: number
  fps?: number
  isPlayable?: boolean
}

export interface YouTubeWebPlayerStateSnapshot {
  currentTime: number
  duration: number
  paused: boolean
  seeking: boolean
  ended: boolean
  readyState: number
  playbackRate: number
  volume: number
  muted: boolean
  videoWidth: number
  videoHeight: number
  buffered: Array<[number, number]>
  seekable: Array<[number, number]>
  isLive: boolean
  liveEdge: number | null
  adPlaying: boolean
  qualityId: string
  availableQualities: YouTubeWebQualityItem[]
  droppedVideoFrames: number | null
  totalVideoFrames: number | null
  videoId?: string
  title?: string
  author?: string
  videoCodec?: 'av1' | 'vp9' | 'h264'
}

export type YouTubeMediaEventName =
  | 'loadedmetadata'
  | 'durationchange'
  | 'progress'
  | 'timeupdate'
  | 'play'
  | 'pause'
  | 'playing'
  | 'waiting'
  | 'stalled'
  | 'seeking'
  | 'seeked'
  | 'ratechange'
  | 'volumechange'
  | 'ended'
  | 'emptied'
  | 'loadeddata'

export interface YouTubeWebFramePayload {
  width: number
  height: number
  mediaTime: number
  wallTime: number
  pixels: Uint8Array
}

export type YouTubeGuestToHostMessage =
  | { type: 'ready'; state: YouTubeWebPlayerStateSnapshot }
  | { type: 'state'; state: YouTubeWebPlayerStateSnapshot; event?: YouTubeMediaEventName }
  | { type: 'first-frame'; state: YouTubeWebPlayerStateSnapshot }
  | { type: 'frame'; frame: YouTubeWebFramePayload }
  | { type: 'capture-result'; requestId: number; ok: true; dataUrl: string; width: number; height: number }
  | { type: 'capture-result'; requestId: number; ok: false; message: string }
  | {
      type: 'error'
      fatal: boolean
      code: 'not-live' | 'login-required' | 'player-timeout' | 'playback-error'
      message: string
    }

export type YouTubeHostToGuestMessage =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; target: number }
  | { type: 'seek-live' }
  | { type: 'set-volume'; volume: number }
  | { type: 'set-muted'; muted: boolean }
  | { type: 'set-rate'; rate: number }
  | { type: 'set-quality'; qualityId: string }
  | { type: 'set-frame-sampling'; enabled: boolean; maxWidth: number; intervalMs: number }
  | { type: 'capture-frame'; requestId: number; maxWidth: number }
  | { type: 'set-adblock'; enabled: boolean }
  | { type: 'request-state' }
