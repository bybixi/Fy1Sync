import { ipcRenderer, webFrame } from 'electron'
import {
  YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
  YOUTUBE_WEB_PLAYER_HOST_CHANNEL,
  type YouTubeGuestToHostMessage,
  type YouTubeHostToGuestMessage,
  type YouTubeMediaEventName,
  type YouTubeWebPlayerStateSnapshot,
  type YouTubeWebQualityItem,
} from './youtubeWebPlayerContracts'

const MEDIA_EVENTS: readonly YouTubeMediaEventName[] = [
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
  'loadeddata',
]

const QUALITY_HEIGHT_MAP: Record<string, number> = {
  highres: 4320,
  hd2160: 2160,
  hd1440: 1440,
  hd1080: 1080,
  hd720: 720,
  large: 480,
  medium: 360,
  small: 240,
  tiny: 144,
  auto: 0,
}

const QUALITY_LABEL_MAP: Record<string, string> = {
  highres: '4320p',
  hd2160: '2160p',
  hd1440: '1440p',
  hd1080: '1080p',
  hd720: '720p',
  large: '480p',
  medium: '360p',
  small: '240p',
  tiny: '144p',
  auto: '自动',
}

interface MainWorldPlayabilityStatus {
  status?: string
  reason?: string
  subreason?: string
}

interface MainWorldPlayerInfo {
  hasPlayer: boolean
  duration: number
  isLive: boolean
  adPlaying: boolean
  qualityId: string
  availableQualities: YouTubeWebQualityItem[]
  videoId?: string
  title?: string
  author?: string
  videoCodec?: 'av1' | 'vp9' | 'h264'
  playabilityStatus?: MainWorldPlayabilityStatus | null
  videoErrorCode?: string
  domErrorText?: string
}

export interface YouTubePlayabilityInput {
  playabilityStatus?: MainWorldPlayabilityStatus | null
  videoErrorCode?: string
  domErrorText?: string
  videoReadyState?: number
  videoWidth?: number
}

export function isYouTubeVideoMetadataReady(
  video: { readyState: number; videoWidth: number } | null | undefined,
): boolean {
  return Boolean(video && video.readyState >= 1 && video.videoWidth > 0)
}

export function classifyYouTubePlayabilityError(
  input: YouTubePlayabilityInput,
): { code: 'login-required' | 'not-live' | 'playback-error'; message: string } | null {
  if ((input.videoReadyState ?? 0) >= 2 && (input.videoWidth ?? 0) > 0) return null
  const status = String(input.playabilityStatus?.status ?? '').trim().toUpperCase()
  const reason = String(input.playabilityStatus?.reason ?? '').trim()
  const subreason = String(input.playabilityStatus?.subreason ?? '').trim()
  const domText = String(input.domErrorText ?? '').trim()
  const videoErrCode = String(input.videoErrorCode ?? '').trim().toLowerCase()
  const detailText = reason || subreason || domText
  const combined = `${reason} ${subreason} ${domText}`

  if (
    status === 'LOGIN_REQUIRED'
    || videoErrCode === 'auth'
    || /sign in|登录|confirm you.?re not a bot|验证|机器人|members[- ]only|会员专享/i.test(combined)
  ) {
    return {
      code: 'login-required',
      message: detailText || '观看此 YouTube 直播需要先登录 YouTube 账号',
    }
  }
  if (status === 'LIVE_STREAM_OFFLINE') {
    return {
      code: 'not-live',
      message: detailText || '该 YouTube 直播间当前未开播',
    }
  }
  if (status === 'UNPLAYABLE' || status === 'ERROR' || Boolean(domText)) {
    return {
      code: 'playback-error',
      message: detailText || 'YouTube 直播流无法播放',
    }
  }
  return null
}

const MAIN_WORLD_SHIM = `
(() => {
  if (window.__fy1YtBridge) return true;
  const QUALITY_HEIGHT = ${JSON.stringify(QUALITY_HEIGHT_MAP)};
  const QUALITY_LABEL = ${JSON.stringify(QUALITY_LABEL_MAP)};
  function getPlayer() {
    const p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    return p && typeof p.getPlayerState === 'function' ? p : null;
  }
  function parseCodec(stats) {
    try {
      const raw = String((stats && (stats.vcodec || stats.fmt || stats.codecs)) || '');
      if (/av01|av1/i.test(raw)) return 'av1';
      if (/vp0?9/i.test(raw)) return 'vp9';
      if (/avc1|h264/i.test(raw)) return 'h264';
    } catch {}
    return undefined;
  }
  function parseFpsFromLabel(label) {
    const m = /\\d+p(\\d{2,3})/i.exec(String(label || ''));
    return m ? Number(m[1]) : undefined;
  }
  function readTextRuns(node) {
    if (!node || typeof node !== 'object') return '';
    if (typeof node.simpleText === 'string' && node.simpleText.trim()) return node.simpleText.trim();
    if (Array.isArray(node.runs)) {
      return node.runs.map(r => (r && typeof r.text === 'string' ? r.text : '')).join('').trim();
    }
    return '';
  }
  function readPlayability(player) {
    try {
      const resp = (player && typeof player.getPlayerResponse === 'function' ? player.getPlayerResponse() : null)
        || window.ytInitialPlayerResponse
        || null;
      const ps = resp && resp.playabilityStatus;
      if (!ps || typeof ps !== 'object') return null;
      const errRenderer = ps.errorScreen && ps.errorScreen.playerErrorMessageRenderer;
      const subreason = readTextRuns(errRenderer && errRenderer.subreason) || readTextRuns(errRenderer && errRenderer.reason);
      return {
        ...(typeof ps.status === 'string' && ps.status ? { status: ps.status } : {}),
        ...(typeof ps.reason === 'string' && ps.reason.trim() ? { reason: ps.reason.trim() } : {}),
        ...(subreason ? { subreason } : {}),
      };
    } catch {}
    return null;
  }
  function readDomErrorText() {
    try {
      const selectors = [
        'yt-player-error-message-renderer #reason',
        'yt-player-error-message-renderer #subreason',
        '.ytp-error-content-wrap-reason',
        'ytd-enforcement-message-view-model',
      ];
      const parts = [];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        const text = el && el.textContent ? el.textContent.replace(/\\s+/g, ' ').trim() : '';
        if (text && !parts.includes(text)) parts.push(text);
      }
      return parts.join(' ').slice(0, 240);
    } catch {}
    return '';
  }
  function dismissInterruptions() {
    try {
      const skip = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
      if (skip && typeof skip.click === 'function') skip.click();
    } catch {}
    try {
      const confirm = document.querySelector('yt-confirm-dialog-renderer #confirm-button button');
      if (confirm && typeof confirm.click === 'function') confirm.click();
    } catch {}
  }
  window.__fy1YtBridge = {
    readInfo() {
      dismissInterruptions();
      const player = getPlayer();
      const playabilityStatus = readPlayability(player);
      const domErrorText = readDomErrorText();
      if (!player) {
        return {
          hasPlayer: false,
          duration: NaN,
          isLive: false,
          adPlaying: false,
          qualityId: 'auto',
          availableQualities: [],
          ...(playabilityStatus ? { playabilityStatus } : {}),
          ...(domErrorText ? { domErrorText } : {}),
        };
      }
      let duration = NaN;
      try { duration = Number(player.getDuration()); } catch {}
      let videoData = {};
      try { videoData = player.getVideoData() || {}; } catch {}
      let stats = {};
      try { stats = (typeof player.getVideoStats === 'function' ? player.getVideoStats() : {}) || {}; } catch {}
      let adPlaying = false;
      try {
        adPlaying = player.classList.contains('ad-showing')
          || (typeof player.getAdState === 'function' && player.getAdState() === 1);
      } catch {}
      let isLive = Boolean(videoData && videoData.isLive);
      try {
        if (!isLive && typeof player.getVideoData === 'function') {
          const liveBadge = document.querySelector('.ytp-live, .ytp-live-badge');
          if (liveBadge && liveBadge.offsetParent !== null) isLive = true;
        }
      } catch {}
      let qualityId = 'auto';
      try {
        const q = player.getPlaybackQuality && player.getPlaybackQuality();
        if (typeof q === 'string' && q) qualityId = q;
      } catch {}
      const availableQualities = [];
      try {
        const rawData = typeof player.getAvailableQualityData === 'function' ? player.getAvailableQualityData() : null;
        if (Array.isArray(rawData) && rawData.length) {
          const seen = new Set();
          for (const item of rawData) {
            if (!item || typeof item.quality !== 'string' || seen.has(item.quality)) continue;
            if (item.isPlayable === false) continue;
            seen.add(item.quality);
            const id = item.quality;
            const label = typeof item.qualityLabel === 'string' && item.qualityLabel ? item.qualityLabel : (QUALITY_LABEL[id] || id);
            const height = QUALITY_HEIGHT[id] ?? (Number((/(\\d{3,4})p/i.exec(label) || [])[1]) || 0);
            const fps = parseFpsFromLabel(label);
            availableQualities.push({ id, label, height, ...(fps ? { fps } : {}), isPlayable: true });
          }
        } else if (typeof player.getAvailableQualityLevels === 'function') {
          const levels = player.getAvailableQualityLevels() || [];
          for (const id of levels) {
            if (typeof id !== 'string' || id === 'auto') continue;
            const height = QUALITY_HEIGHT[id] ?? 0;
            availableQualities.push({ id, label: QUALITY_LABEL[id] || id, height, isPlayable: true });
          }
        }
      } catch {}
      const videoCodec = parseCodec(stats);
      const videoErrorCode = typeof videoData.errorCode === 'string' && videoData.errorCode ? videoData.errorCode : '';
      return {
        hasPlayer: true,
        duration,
        isLive,
        adPlaying,
        qualityId,
        availableQualities,
        ...(typeof videoData.video_id === 'string' && videoData.video_id ? { videoId: videoData.video_id } : {}),
        ...(typeof videoData.title === 'string' && videoData.title ? { title: videoData.title } : {}),
        ...(typeof videoData.author === 'string' && videoData.author ? { author: videoData.author } : {}),
        ...(videoCodec ? { videoCodec } : {}),
        ...(playabilityStatus ? { playabilityStatus } : {}),
        ...(videoErrorCode ? { videoErrorCode } : {}),
        ...(domErrorText ? { domErrorText } : {}),
      };
    },
    play() {
      const p = getPlayer();
      if (p && typeof p.playVideo === 'function') p.playVideo();
    },
    pause() {
      const p = getPlayer();
      if (p && typeof p.pauseVideo === 'function') p.pauseVideo();
    },
    seekTo(target) {
      const p = getPlayer();
      if (p && typeof p.seekTo === 'function' && Number.isFinite(target)) {
        p.seekTo(Math.max(0, target), true);
        return true;
      }
      return false;
    },
    seekLive() {
      const p = getPlayer();
      if (p && typeof p.seekTo === 'function' && typeof p.getDuration === 'function') {
        const dur = Number(p.getDuration());
        if (Number.isFinite(dur) && dur > 0) {
          p.seekTo(dur, true);
          return true;
        }
      }
      return false;
    },
    setVolume(v) {
      const p = getPlayer();
      if (p && typeof p.setVolume === 'function') p.setVolume(Math.round(Math.min(1, Math.max(0, v)) * 100));
    },
    setMuted(muted) {
      const p = getPlayer();
      if (!p) return;
      if (muted && typeof p.mute === 'function') p.mute();
      else if (!muted && typeof p.unMute === 'function') p.unMute();
    },
    setQuality(qualityId) {
      const p = getPlayer();
      if (!p) return;
      if (qualityId === 'auto') {
        if (typeof p.setPlaybackQualityRange === 'function') p.setPlaybackQualityRange('tiny', 'highres');
        return;
      }
      if (typeof p.setPlaybackQualityRange === 'function') p.setPlaybackQualityRange(qualityId, qualityId);
      if (typeof p.setPlaybackQuality === 'function') p.setPlaybackQuality(qualityId);
    },
    triggerResize() {
      try { window.dispatchEvent(new Event('resize')); } catch {}
    },
  };
  return true;
})();
`

function sendToHost(message: YouTubeGuestToHostMessage): void {
  try {
    ipcRenderer.sendToHost(YOUTUBE_WEB_PLAYER_HOST_CHANNEL, message)
  } catch {
    // Host disconnected.
  }
}

let shimInstalled = false
async function ensureShim(): Promise<boolean> {
  if (shimInstalled) return true
  try {
    await webFrame.executeJavaScript(MAIN_WORLD_SHIM, true)
    shimInstalled = true
    return true
  } catch {
    return false
  }
}

async function callMainWorld<T>(expression: string): Promise<T | null> {
  if (!(await ensureShim())) return null
  try {
    return (await webFrame.executeJavaScript(expression, true)) as T
  } catch {
    return null
  }
}

function readRanges(ranges: TimeRanges): Array<[number, number]> {
  const result: Array<[number, number]> = []
  for (let i = 0; i < ranges.length; i += 1) {
    const start = ranges.start(i)
    const end = ranges.end(i)
    if (Number.isFinite(start) && Number.isFinite(end)) {
      result.push([start, end])
    }
  }
  return result
}

let cachedInfo: MainWorldPlayerInfo = {
  hasPlayer: false,
  duration: NaN,
  isLive: false,
  adPlaying: false,
  qualityId: 'auto',
  availableQualities: [],
}

let activeVideo: HTMLVideoElement | null = null
let desiredRate = 1
let desiredMuted: boolean | null = true
let desiredVolume: number | null = null
let readySent = false
let firstFrameSent = false
let lastThrottledEmit = 0
let lastErrorSent = ''
let rateGuardCooldownUntil = 0

let frameSampling = { enabled: false, maxWidth: 128, intervalMs: 66 }
let lastSampleAt = 0
let sampleCanvas: HTMLCanvasElement | null = null
let sampleCtx: CanvasRenderingContext2D | null = null
let sampleHandle: number | null = null
let sampleMode: 'rvfc' | 'raf' | null = null

function buildSnapshot(video: HTMLVideoElement | null): YouTubeWebPlayerStateSnapshot {
  const buffered = video ? readRanges(video.buffered) : []
  const seekable = video ? readRanges(video.seekable) : []
  const rawDuration = video && Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : cachedInfo.duration
  const liveEdge = cachedInfo.isLive
    ? (Number.isFinite(cachedInfo.duration) && cachedInfo.duration > 0
      ? cachedInfo.duration
      : (seekable.length ? seekable[seekable.length - 1]![1] : null))
    : null
  const isLive = cachedInfo.isLive || (video !== null && !Number.isFinite(video.duration) && seekable.length > 0)
  const playbackQuality = video?.getVideoPlaybackQuality?.()
  return {
    currentTime: video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
    duration: isLive ? Number.POSITIVE_INFINITY : (Number.isFinite(rawDuration) ? rawDuration : 0),
    paused: video ? video.paused : true,
    seeking: video ? video.seeking : false,
    ended: video ? video.ended : false,
    readyState: video ? video.readyState : 0,
    playbackRate: video && Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
    volume: video ? video.volume : 1,
    muted: video ? video.muted : true,
    videoWidth: video ? video.videoWidth : 0,
    videoHeight: video ? video.videoHeight : 0,
    buffered,
    seekable: seekable.length
      ? seekable
      : (liveEdge !== null && liveEdge > 0 ? [[Math.max(0, liveEdge - 14400), liveEdge]] : []),
    isLive,
    liveEdge,
    adPlaying: cachedInfo.adPlaying,
    qualityId: cachedInfo.qualityId,
    availableQualities: cachedInfo.availableQualities,
    droppedVideoFrames: playbackQuality?.droppedVideoFrames ?? null,
    totalVideoFrames: playbackQuality?.totalVideoFrames ?? null,
    ...(cachedInfo.videoId ? { videoId: cachedInfo.videoId } : {}),
    ...(cachedInfo.title ? { title: cachedInfo.title } : {}),
    ...(cachedInfo.author ? { author: cachedInfo.author } : {}),
    ...(cachedInfo.videoCodec ? { videoCodec: cachedInfo.videoCodec } : {}),
  }
}

function stopFrameSamplingLoop(): void {
  if (sampleHandle === null) return
  if (sampleMode === 'rvfc' && activeVideo && typeof activeVideo.cancelVideoFrameCallback === 'function') {
    try { activeVideo.cancelVideoFrameCallback(sampleHandle) } catch { /* ignore */ }
  } else if (sampleMode === 'raf') {
    cancelAnimationFrame(sampleHandle)
  }
  sampleHandle = null
  sampleMode = null
}

function sampleOneFrame(video: HTMLVideoElement, mediaTime: number): void {
  if (!frameSampling.enabled || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
  const now = performance.now()
  if (now - lastSampleAt < Math.max(33, frameSampling.intervalMs)) return
  lastSampleAt = now
  const maxWidth = Math.max(32, Math.min(256, frameSampling.maxWidth))
  const scale = Math.min(1, maxWidth / video.videoWidth)
  const width = Math.max(1, Math.round(video.videoWidth * scale))
  const height = Math.max(1, Math.round(video.videoHeight * scale))
  if (!sampleCanvas) {
    sampleCanvas = document.createElement('canvas')
    sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (!sampleCanvas || !sampleCtx) return
  if (sampleCanvas.width !== width || sampleCanvas.height !== height) {
    sampleCanvas.width = width
    sampleCanvas.height = height
  }
  try {
    sampleCtx.drawImage(video, 0, 0, width, height)
    const imageData = sampleCtx.getImageData(0, 0, width, height)
    const pixels = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength)
    sendToHost({
      type: 'frame',
      frame: {
        width,
        height,
        mediaTime: Number.isFinite(mediaTime) ? mediaTime : video.currentTime,
        wallTime: now,
        pixels,
      },
    })
  } catch {
    // Ignore transient SecurityError / empty decode frames.
  }
}

function startFrameSamplingLoop(): void {
  stopFrameSamplingLoop()
  if (!frameSampling.enabled || !activeVideo) return
  const video = activeVideo
  if (typeof video.requestVideoFrameCallback === 'function') {
    sampleMode = 'rvfc'
    const step: VideoFrameRequestCallback = (_now, metadata) => {
      if (!frameSampling.enabled || activeVideo !== video) return
      sampleOneFrame(video, metadata.mediaTime)
      sampleHandle = video.requestVideoFrameCallback(step)
    }
    sampleHandle = video.requestVideoFrameCallback(step)
  } else {
    sampleMode = 'raf'
    const step = () => {
      if (!frameSampling.enabled || activeVideo !== video) return
      sampleOneFrame(video, video.currentTime)
      sampleHandle = requestAnimationFrame(step)
    }
    sampleHandle = requestAnimationFrame(step)
  }
}

function captureFullFrame(requestId: number, maxWidth: number): void {
  const video = activeVideo
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    sendToHost({ type: 'capture-result', requestId, ok: false, message: '当前视频帧不可用' })
    return
  }
  const clamped = Math.max(160, Math.min(3840, Math.floor(Number.isFinite(maxWidth) ? maxWidth : 3840)))
  const scale = Math.min(1, clamped / video.videoWidth, 2160 / video.videoHeight)
  const width = Math.max(1, Math.floor(video.videoWidth * scale))
  const height = Math.max(1, Math.floor(video.videoHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    sendToHost({ type: 'capture-result', requestId, ok: false, message: '无法读取当前视频帧' })
    return
  }
  try {
    ctx.drawImage(video, 0, 0, width, height)
    const dataUrl = canvas.toDataURL('image/png')
    sendToHost({ type: 'capture-result', requestId, ok: true, dataUrl, width, height })
  } catch (error) {
    sendToHost({
      type: 'capture-result',
      requestId,
      ok: false,
      message: error instanceof Error ? error.message : '抓帧失败',
    })
  }
}

function watchFirstFrame(video: HTMLVideoElement): void {
  if (firstFrameSent) return
  const mark = () => {
    if (firstFrameSent || activeVideo !== video) return
    if (!isYouTubeVideoMetadataReady(video)) return
    firstFrameSent = true
    const state = buildSnapshot(video)
    if (!readySent) {
      readySent = true
      sendToHost({ type: 'ready', state })
    }
    sendToHost({ type: 'first-frame', state })
  }
  if (typeof video.requestVideoFrameCallback === 'function') {
    video.requestVideoFrameCallback(() => mark())
    return
  }
  const onData = () => {
    if (video.readyState >= 2 && video.videoWidth > 0) {
      video.removeEventListener('loadeddata', onData)
      mark()
    }
  }
  video.addEventListener('loadeddata', onData)
}

function bindVideo(video: HTMLVideoElement): void {
  if (activeVideo === video) return
  stopFrameSamplingLoop()
  activeVideo = video
  firstFrameSent = false
  if (desiredMuted !== null) video.muted = desiredMuted
  if (desiredVolume !== null) video.volume = desiredVolume
  if (Math.abs(desiredRate - 1) > 1e-3) {
    try { video.playbackRate = desiredRate } catch { /* ignore */ }
  }

  for (const type of MEDIA_EVENTS) {
    video.addEventListener(type, () => {
      if (activeVideo !== video) return
      if (type === 'ratechange') {
        const now = performance.now()
        if (Math.abs(desiredRate - 1) > 1e-3 && Math.abs(video.playbackRate - desiredRate) > 1e-3 && now >= rateGuardCooldownUntil) {
          const nearLiveEdge = cachedInfo.isLive && cachedInfo.duration > 0 && video.currentTime >= cachedInfo.duration - 1.5
          if (!(desiredRate > 1 && nearLiveEdge)) {
            rateGuardCooldownUntil = now + 250
            try { video.playbackRate = desiredRate } catch { /* ignore */ }
          }
        }
      }
      if (type === 'volumechange' && desiredMuted === true && !video.muted) {
        video.muted = true
      }
      if (type === 'timeupdate' || type === 'progress') {
        const now = performance.now()
        if (now - lastThrottledEmit < 120) return
        lastThrottledEmit = now
      }
      const state = buildSnapshot(video)
      if (!readySent && isYouTubeVideoMetadataReady(video)) {
        readySent = true
        sendToHost({ type: 'ready', state })
      } else if (readySent || video.readyState >= 1) {
        sendToHost({ type: 'state', state, event: type })
      }
    })
  }

  watchFirstFrame(video)
  if (frameSampling.enabled) startFrameSamplingLoop()
  void callMainWorld('window.__fy1YtBridge.triggerResize()')
}

async function pollPlayer(): Promise<void> {
  const video = document.querySelector<HTMLVideoElement>('video.html5-main-video')
  if (video && video !== activeVideo) {
    bindVideo(video)
  }
  const info = await callMainWorld<MainWorldPlayerInfo>('window.__fy1YtBridge.readInfo()')
  if (info) {
    cachedInfo = info
    const classified = classifyYouTubePlayabilityError({
      playabilityStatus: info.playabilityStatus,
      videoErrorCode: info.videoErrorCode,
      domErrorText: info.domErrorText,
      videoReadyState: activeVideo?.readyState ?? 0,
      videoWidth: activeVideo?.videoWidth ?? 0,
    })
    if (classified) {
      const errorKey = `${classified.code}:${classified.message}`
      if (errorKey !== lastErrorSent) {
        lastErrorSent = errorKey
        sendToHost({
          type: 'error',
          fatal: true,
          code: classified.code,
          message: classified.message,
        })
      }
    }
  }
  if (activeVideo) {
    const state = buildSnapshot(activeVideo)
    if (!readySent && isYouTubeVideoMetadataReady(activeVideo)) {
      readySent = true
      sendToHost({ type: 'ready', state })
    } else if (readySent) {
      sendToHost({ type: 'state', state })
    }
  }
}

async function handleHostCommand(command: YouTubeHostToGuestMessage): Promise<void> {
  if (!command || typeof command !== 'object') return
  switch (command.type) {
    case 'play':
      await callMainWorld('window.__fy1YtBridge.play()')
      if (activeVideo && activeVideo.paused) {
        await activeVideo.play().catch(() => {})
      }
      break
    case 'pause':
      await callMainWorld('window.__fy1YtBridge.pause()')
      activeVideo?.pause()
      break
    case 'seek': {
      const target = Number(command.target)
      if (!Number.isFinite(target)) break
      const handled = await callMainWorld<boolean>(`window.__fy1YtBridge.seekTo(${target})`)
      if (!handled && activeVideo) {
        try { activeVideo.currentTime = Math.max(0, target) } catch { /* ignore */ }
      }
      break
    }
    case 'seek-live':
      await callMainWorld('window.__fy1YtBridge.seekLive()')
      break
    case 'set-volume': {
      const volume = Math.min(1, Math.max(0, Number(command.volume)))
      if (!Number.isFinite(volume)) break
      desiredVolume = volume
      if (activeVideo) activeVideo.volume = volume
      await callMainWorld(`window.__fy1YtBridge.setVolume(${volume})`)
      break
    }
    case 'set-muted':
      desiredMuted = Boolean(command.muted)
      if (activeVideo) activeVideo.muted = desiredMuted
      await callMainWorld(`window.__fy1YtBridge.setMuted(${desiredMuted ? 'true' : 'false'})`)
      break
    case 'set-rate': {
      const rate = Math.min(2, Math.max(0.25, Number(command.rate)))
      if (!Number.isFinite(rate)) break
      desiredRate = rate
      if (activeVideo) {
        try { activeVideo.playbackRate = rate } catch { /* ignore */ }
      }
      break
    }
    case 'set-quality': {
      const qualityId = typeof command.qualityId === 'string' ? command.qualityId : 'auto'
      if (/^[a-z0-9_-]{1,24}$/i.test(qualityId)) {
        await callMainWorld(`window.__fy1YtBridge.setQuality(${JSON.stringify(qualityId)})`)
      }
      break
    }
    case 'set-frame-sampling':
      frameSampling = {
        enabled: Boolean(command.enabled),
        maxWidth: Math.max(32, Math.min(256, Number(command.maxWidth) || 128)),
        intervalMs: Math.max(33, Math.min(1000, Number(command.intervalMs) || 66)),
      }
      if (frameSampling.enabled) startFrameSamplingLoop()
      else stopFrameSamplingLoop()
      break
    case 'capture-frame':
      captureFullFrame(Number(command.requestId) || 0, Number(command.maxWidth) || 3840)
      break
    case 'request-state':
      await pollPlayer()
      break
  }
}

function bootstrap(): void {
  const observer = new MutationObserver(() => {
    const video = document.querySelector<HTMLVideoElement>('video.html5-main-video')
    if (video && video !== activeVideo) bindVideo(video)
  })
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true })
  }
  void pollPlayer()
  setInterval(() => { void pollPlayer() }, 500)
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  ipcRenderer.on(YOUTUBE_WEB_PLAYER_GUEST_CHANNEL, (_event, message: YouTubeHostToGuestMessage) => {
    void handleHostCommand(message)
  })
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', bootstrap, { once: true })
  } else {
    bootstrap()
  }
}
