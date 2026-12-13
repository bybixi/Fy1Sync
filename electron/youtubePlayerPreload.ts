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

export interface MainWorldProgressState {
  current?: number
  offset?: number
  seekableStart?: number
  seekableEnd?: number
  allowSeeking?: boolean
  isAtLiveHead?: boolean
}

interface MainWorldPlayerInfo {
  hasPlayer: boolean
  duration: number
  isLive: boolean
  adPlaying: boolean
  qualityId: string
  availableQualities: YouTubeWebQualityItem[]
  progressState?: MainWorldProgressState | null
  videoId?: string
  title?: string
  author?: string
  videoCodec?: 'av1' | 'vp9' | 'h264'
  playabilityStatus?: MainWorldPlayabilityStatus | null
  videoErrorCode?: string
  domErrorText?: string
}

export interface LiveTimelineComputationInput {
  isLive: boolean
  currentTime: number
  videoSeekable: Array<[number, number]>
  progressState?: MainWorldProgressState | null
}

export interface LiveTimelineComputationResult {
  liveEdge: number | null
  seekable: Array<[number, number]>
}

export function computeLiveTimelineState(
  input: LiveTimelineComputationInput,
): LiveTimelineComputationResult {
  if (!input.isLive) {
    return {
      liveEdge: null,
      seekable: input.videoSeekable,
    }
  }
  const safeCurrentTime = Number.isFinite(input.currentTime) && input.currentTime > 0
    ? input.currentTime
    : 0
  const ps = input.progressState
  const hasValidPs = Boolean(
    ps
    && typeof ps.seekableEnd === 'number'
    && Number.isFinite(ps.seekableEnd)
    && typeof ps.offset === 'number'
    && Number.isFinite(ps.offset)
    && (ps.seekableEnd > 0 || safeCurrentTime > 0),
  )
  if (hasValidPs && ps) {
    const offset = ps.offset!
    const rawLiveEdge = Math.max(0, ps.seekableEnd! - offset)
    const liveEdge = Math.max(rawLiveEdge, safeCurrentTime)
    if (ps.allowSeeking === false) {
      const anchor = safeCurrentTime > 0 ? safeCurrentTime : liveEdge
      return {
        liveEdge,
        seekable: [[anchor, anchor]],
      }
    }
    const rawStart = typeof ps.seekableStart === 'number' && Number.isFinite(ps.seekableStart)
      ? Math.max(0, ps.seekableStart - offset)
      : 0
    const start = Math.min(rawStart, liveEdge)
    return {
      liveEdge,
      seekable: [[start, liveEdge]],
    }
  }
  // Never trust YouTube's padded mp.getDuration() or video.seekable[0][1] on live streams.
  if (safeCurrentTime > 0) {
    return {
      liveEdge: safeCurrentTime,
      seekable: [[0, safeCurrentTime]],
    }
  }
  return {
    liveEdge: null,
    seekable: [],
  }
}

export interface YouTubeSeekTargetResult {
  allowed: boolean
  streamTarget: number | null
}

export function computeYouTubeSeekTarget(
  target: number,
  isLive: boolean,
  progressState?: MainWorldProgressState | null,
): YouTubeSeekTargetResult {
  if (!Number.isFinite(target)) {
    return { allowed: false, streamTarget: null }
  }
  if (!isLive) {
    return { allowed: true, streamTarget: Math.max(0, target) }
  }
  if (progressState?.allowSeeking === false) {
    return { allowed: false, streamTarget: null }
  }
  if (
    progressState
    && typeof progressState.offset === 'number'
    && Number.isFinite(progressState.offset)
  ) {
    let streamTarget = target + progressState.offset
    if (
      typeof progressState.seekableStart === 'number'
      && Number.isFinite(progressState.seekableStart)
      && typeof progressState.seekableEnd === 'number'
      && Number.isFinite(progressState.seekableEnd)
      && progressState.seekableEnd >= progressState.seekableStart
    ) {
      streamTarget = Math.min(progressState.seekableEnd, Math.max(progressState.seekableStart, streamTarget))
    } else {
      streamTarget = Math.max(0, streamTarget)
    }
    return { allowed: true, streamTarget }
  }
  return { allowed: true, streamTarget: Math.max(0, target) }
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

  if (/ad\s*blockers?\s*(?:are\s*not\s*allowed|violate)|allow\s+youtube\s+ads|广告拦截|停用广告拦截/i.test(combined)) {
    return {
      code: 'playback-error',
      message: '检测到 YouTube 广告拦截风控提示，可在「设置 → 通用 → 网络」关闭「YouTube 网页播放器内置去广告」或切换为原生缓冲模式',
    }
  }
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

export function buildAdPruneShim(initialEnabled: boolean): string {
  return `
(() => {
  window.__fy1YtAdBlockEnabled = ${initialEnabled ? 'true' : 'false'};
  if (window.__fy1YtPrunerInstalled) return true;
  window.__fy1YtPrunerInstalled = true;
  const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
  function stripAds(obj, depth) {
    if (!window.__fy1YtAdBlockEnabled || !obj || typeof obj !== 'object' || depth > 4) return obj;
    for (let i = 0; i < AD_KEYS.length; i += 1) {
      const key = AD_KEYS[i];
      if (key in obj) {
        try { delete obj[key]; } catch { obj[key] = undefined; }
      }
    }
    try {
      const aux = obj.auxiliaryUi;
      if (aux && aux.messageRenderers && 'bkaEnforcementMessageViewModel' in aux.messageRenderers) {
        delete aux.messageRenderers.bkaEnforcementMessageViewModel;
      }
      if (obj.playerResponse && typeof obj.playerResponse === 'object') {
        stripAds(obj.playerResponse, depth + 1);
      }
    } catch {}
    return obj;
  }
  try {
    let currentResp = stripAds(window.ytInitialPlayerResponse, 0);
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      enumerable: true,
      get() { return currentResp; },
      set(val) { currentResp = stripAds(val, 0); },
    });
  } catch {}
  try {
    const origParse = JSON.parse;
    JSON.parse = function(text, reviver) {
      const parsed = origParse.call(this, text, reviver);
      if (
        window.__fy1YtAdBlockEnabled
        && typeof text === 'string'
        && text.length > 64
        && (text.includes('adPlacements')
          || text.includes('playerAds')
          || text.includes('adSlots')
          || text.includes('adBreakHeartbeatParams')
          || text.includes('bkaEnforcementMessageViewModel'))
      ) {
        return stripAds(parsed, 0);
      }
      return parsed;
    };
  } catch {}
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const promise = origFetch.apply(this, arguments);
        if (
          !window.__fy1YtAdBlockEnabled
          || (!url.includes('/youtubei/v1/player') && !url.includes('/youtubei/v1/next'))
        ) {
          return promise;
        }
        return promise.then(res => {
          if (!res || typeof res.json !== 'function') return res;
          const origJson = res.json;
          const origText = res.text;
          res.json = function() {
            return origJson.call(this).then(data => stripAds(data, 0));
          };
          if (typeof origText === 'function') {
            res.text = function() {
              return origText.call(this).then(txt => {
                if (
                  typeof txt === 'string'
                  && (txt.includes('adPlacements')
                    || txt.includes('playerAds')
                    || txt.includes('adSlots')
                    || txt.includes('adBreakHeartbeatParams')
                    || txt.includes('bkaEnforcementMessageViewModel'))
                ) {
                  try { return JSON.stringify(stripAds(JSON.parse(txt), 0)); } catch {}
                }
                return txt;
              });
            };
          }
          return res;
        });
      };
    }
  } catch {}
  return true;
})();
`
}

export const YOUTUBE_AD_PRUNE_SHIM = buildAdPruneShim(true)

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
  function readProgressState(player) {
    try {
      if (!player || typeof player.getProgressState !== 'function') return null;
      const raw = player.getProgressState();
      if (!raw || typeof raw !== 'object') return null;
      const current = Number(raw.current);
      const offset = Number(raw.offset);
      const seekableStart = Number(raw.seekableStart);
      const seekableEnd = Number(raw.seekableEnd);
      return {
        ...(Number.isFinite(current) ? { current } : {}),
        ...(Number.isFinite(offset) ? { offset } : {}),
        ...(Number.isFinite(seekableStart) ? { seekableStart } : {}),
        ...(Number.isFinite(seekableEnd) ? { seekableEnd } : {}),
        ...(typeof raw.allowSeeking === 'boolean' ? { allowSeeking: raw.allowSeeking } : {}),
        ...(typeof raw.isAtLiveHead === 'boolean' ? { isAtLiveHead: raw.isAtLiveHead } : {}),
      };
    } catch {}
    return null;
  }
  function detectIsLive(player, videoData) {
    let vd = videoData;
    if (!vd) {
      try { vd = (player && typeof player.getVideoData === 'function' ? player.getVideoData() : {}) || {}; } catch { vd = {}; }
    }
    if (Boolean(vd && vd.isLive)) return true;
    try {
      const liveBadge = document.querySelector('.ytp-live, .ytp-live-badge');
      if (liveBadge && liveBadge.offsetParent !== null) return true;
    } catch {}
    return false;
  }
  function dismissInterruptions() {
    if (window.__fy1YtAdBlockEnabled !== false) {
      try {
        const skipSelectors = [
          '.ytp-skip-ad-button',
          '.ytp-ad-skip-button',
          '.ytp-ad-skip-button-modern',
          '.ytp-skip-ad-button__text',
          '[id^="skip-button"] button',
          '.ytp-ad-overlay-close-button',
        ];
        for (const sel of skipSelectors) {
          const btns = document.querySelectorAll(sel);
          for (const btn of btns) {
            if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && typeof btn.click === 'function') {
              btn.click();
            }
          }
        }
      } catch {}
    }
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
          || player.classList.contains('ad-interrupting')
          || (typeof player.getAdState === 'function' && player.getAdState() === 1)
          || Boolean(document.querySelector('.ytp-ad-player-overlay-layout, .ytp-ad-skip-button-modern, .ytp-skip-ad-button'));
      } catch {}
      const isLive = detectIsLive(player, videoData);
      const progressState = readProgressState(player);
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
        ...(progressState ? { progressState } : {}),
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
      if (!p || typeof p.seekTo !== 'function' || !Number.isFinite(target)) return false;
      const isLive = detectIsLive(p);
      const ps = readProgressState(p);
      if (isLive && ps && ps.allowSeeking === false) return false;
      let streamTarget = Math.max(0, target);
      if (isLive && ps && Number.isFinite(ps.offset)) {
        streamTarget = target + ps.offset;
        if (
          Number.isFinite(ps.seekableStart)
          && Number.isFinite(ps.seekableEnd)
          && ps.seekableEnd >= ps.seekableStart
        ) {
          streamTarget = Math.min(ps.seekableEnd, Math.max(ps.seekableStart, streamTarget));
        } else {
          streamTarget = Math.max(0, streamTarget);
        }
      }
      p.seekTo(streamTarget, true);
      return true;
    },
    seekLive() {
      const p = getPlayer();
      if (!p) return false;
      if (typeof p.seekToLiveHead === 'function') {
        try {
          p.seekToLiveHead();
          return true;
        } catch {}
      }
      const ps = readProgressState(p);
      if (typeof p.seekTo === 'function' && ps && Number.isFinite(ps.seekableEnd) && ps.seekableEnd > 0) {
        p.seekTo(ps.seekableEnd, true);
        return true;
      }
      if (typeof p.seekTo === 'function' && typeof p.getDuration === 'function') {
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

export const YOUTUBE_MAIN_WORLD_SHIM = MAIN_WORLD_SHIM

function sendToHost(message: YouTubeGuestToHostMessage): void {
  try {
    ipcRenderer.sendToHost(YOUTUBE_WEB_PLAYER_HOST_CHANNEL, message)
  } catch {
    // Host disconnected.
  }
}

let adBlockEnabled = !(typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv.includes('--fy1-yt-adblock=0'))
let adPrunerInstalled = false
let shimInstalled = false

async function ensureAdPruner(): Promise<boolean> {
  if (adPrunerInstalled) return true
  try {
    await webFrame.executeJavaScript(buildAdPruneShim(adBlockEnabled), true)
    adPrunerInstalled = true
    return true
  } catch {
    return false
  }
}

async function ensureShim(): Promise<boolean> {
  await ensureAdPruner()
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
let adMuteForced = false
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
  const videoSeekable = video ? readRanges(video.seekable) : []
  const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0
  const rawDuration = video && Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : cachedInfo.duration
  const isLive = cachedInfo.isLive || (video !== null && !Number.isFinite(video.duration) && videoSeekable.length > 0)
  const timeline = computeLiveTimelineState({
    isLive,
    currentTime,
    videoSeekable,
    progressState: cachedInfo.progressState,
  })
  const playbackQuality = video?.getVideoPlaybackQuality?.()
  return {
    currentTime,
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
    seekable: timeline.seekable,
    isLive,
    liveEdge: timeline.liveEdge,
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
          const timeline = computeLiveTimelineState({
            isLive: cachedInfo.isLive,
            currentTime: video.currentTime,
            videoSeekable: readRanges(video.seekable),
            progressState: cachedInfo.progressState,
          })
          const nearLiveEdge = cachedInfo.isLive && (
            cachedInfo.progressState?.isAtLiveHead === true
            || (timeline.liveEdge !== null && timeline.liveEdge > 0 && video.currentTime >= timeline.liveEdge - 1.5)
          )
          if (!(desiredRate > 1 && nearLiveEdge)) {
            rateGuardCooldownUntil = now + 250
            try { video.playbackRate = desiredRate } catch { /* ignore */ }
          }
        }
      }
      if (type === 'volumechange' && (desiredMuted === true || (adBlockEnabled && cachedInfo.adPlaying)) && !video.muted) {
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
    if (activeVideo) {
      if (adBlockEnabled && info.adPlaying) {
        adMuteForced = true
        if (!activeVideo.muted) activeVideo.muted = true
        void callMainWorld('window.__fy1YtBridge.setMuted(true)')
      } else if (adMuteForced) {
        adMuteForced = false
        const restoreMuted = desiredMuted ?? true
        activeVideo.muted = restoreMuted
        void callMainWorld(`window.__fy1YtBridge.setMuted(${restoreMuted ? 'true' : 'false'})`)
      }
    }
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

export interface YouTubeCommandVideoLike {
  paused: boolean
  currentTime: number
  duration: number
  volume: number
  muted: boolean
  playbackRate: number
  play(): Promise<void>
  pause(): void
}

export interface YouTubeCommandRunnerDeps {
  callMainWorld: <T>(expression: string) => Promise<T | null>
  getActiveVideo: () => YouTubeCommandVideoLike | null
  isLiveStream: () => boolean
  setDesiredVolume: (volume: number) => void
  setDesiredMuted: (muted: boolean) => void
  setDesiredRate: (rate: number) => void
  setFrameSampling: (config: { enabled: boolean; maxWidth: number; intervalMs: number }) => void
  captureFullFrame: (requestId: number, maxWidth: number) => void
  setAdBlockEnabled?: (enabled: boolean) => void
  refreshState: () => Promise<void>
  emitSnapshot: () => Promise<void>
}

export function createYouTubeCommandRunner(deps: YouTubeCommandRunnerDeps): {
  enqueue: (command: YouTubeHostToGuestMessage) => Promise<void>
} {
  let commandQueue: Promise<void> = Promise.resolve()

  async function execute(command: YouTubeHostToGuestMessage): Promise<void> {
    if (!command || typeof command !== 'object') return
    switch (command.type) {
      case 'play': {
        await deps.callMainWorld('window.__fy1YtBridge.play()')
        const video = deps.getActiveVideo()
        if (video && video.paused) {
          await video.play().catch(() => {})
        }
        await deps.emitSnapshot()
        break
      }
      case 'pause':
        await deps.callMainWorld('window.__fy1YtBridge.pause()')
        deps.getActiveVideo()?.pause()
        await deps.emitSnapshot()
        break
      case 'seek': {
        const target = Number(command.target)
        if (!Number.isFinite(target)) break
        const handled = await deps.callMainWorld<boolean>(`window.__fy1YtBridge.seekTo(${target})`)
        const video = deps.getActiveVideo()
        const isLive = deps.isLiveStream() || (video !== null && !Number.isFinite(video.duration))
        // Never assign video.currentTime directly on live streams: YouTube MSE stalls permanently
        // when seeking outside the small buffered window without movie_player.seekTo.
        if (!handled && !isLive && video) {
          try { video.currentTime = Math.max(0, target) } catch { /* ignore */ }
        }
        await deps.emitSnapshot()
        break
      }
      case 'seek-live':
        await deps.callMainWorld('window.__fy1YtBridge.seekLive()')
        await deps.emitSnapshot()
        break
      case 'set-volume': {
        const volume = Math.min(1, Math.max(0, Number(command.volume)))
        if (!Number.isFinite(volume)) break
        deps.setDesiredVolume(volume)
        const video = deps.getActiveVideo()
        if (video) video.volume = volume
        await deps.callMainWorld(`window.__fy1YtBridge.setVolume(${volume})`)
        break
      }
      case 'set-muted': {
        const muted = Boolean(command.muted)
        deps.setDesiredMuted(muted)
        const video = deps.getActiveVideo()
        if (video) video.muted = muted
        await deps.callMainWorld(`window.__fy1YtBridge.setMuted(${muted ? 'true' : 'false'})`)
        break
      }
      case 'set-rate': {
        const rate = Math.min(2, Math.max(0.25, Number(command.rate)))
        if (!Number.isFinite(rate)) break
        deps.setDesiredRate(rate)
        const video = deps.getActiveVideo()
        if (video) {
          try { video.playbackRate = rate } catch { /* ignore */ }
        }
        await deps.emitSnapshot()
        break
      }
      case 'set-quality': {
        const qualityId = typeof command.qualityId === 'string' ? command.qualityId : 'auto'
        if (/^[a-z0-9_-]{1,24}$/i.test(qualityId)) {
          await deps.callMainWorld(`window.__fy1YtBridge.setQuality(${JSON.stringify(qualityId)})`)
        }
        break
      }
      case 'set-frame-sampling':
        deps.setFrameSampling({
          enabled: Boolean(command.enabled),
          maxWidth: Math.max(32, Math.min(256, Number(command.maxWidth) || 128)),
          intervalMs: Math.max(33, Math.min(1000, Number(command.intervalMs) || 66)),
        })
        break
      case 'capture-frame':
        deps.captureFullFrame(Number(command.requestId) || 0, Number(command.maxWidth) || 3840)
        break
      case 'set-adblock':
        deps.setAdBlockEnabled?.(Boolean(command.enabled))
        break
      case 'request-state':
        await deps.refreshState()
        break
    }
  }

  return {
    enqueue(command: YouTubeHostToGuestMessage): Promise<void> {
      const next = commandQueue.then(() => execute(command))
      commandQueue = next.catch(() => {})
      return next
    },
  }
}

async function emitImmediateSnapshot(): Promise<void> {
  const info = await callMainWorld<MainWorldPlayerInfo>('window.__fy1YtBridge.readInfo()')
  if (info) {
    cachedInfo = info
  }
  if (!activeVideo) return
  const state = buildSnapshot(activeVideo)
  if (!readySent && isYouTubeVideoMetadataReady(activeVideo)) {
    readySent = true
    sendToHost({ type: 'ready', state })
  } else if (readySent || activeVideo.readyState >= 1) {
    sendToHost({ type: 'state', state })
  }
}

const commandRunner = createYouTubeCommandRunner({
  callMainWorld,
  getActiveVideo: () => activeVideo,
  isLiveStream: () => cachedInfo.isLive,
  setDesiredVolume: volume => { desiredVolume = volume },
  setDesiredMuted: muted => { desiredMuted = muted },
  setDesiredRate: rate => { desiredRate = rate },
  setFrameSampling: config => {
    frameSampling = config
    if (frameSampling.enabled) startFrameSamplingLoop()
    else stopFrameSamplingLoop()
  },
  captureFullFrame,
  setAdBlockEnabled: enabled => {
    adBlockEnabled = Boolean(enabled)
    void webFrame.executeJavaScript(`window.__fy1YtAdBlockEnabled = ${adBlockEnabled ? 'true' : 'false'};`, true).catch(() => {})
    if (!adBlockEnabled && adMuteForced && activeVideo) {
      adMuteForced = false
      const restoreMuted = desiredMuted ?? true
      activeVideo.muted = restoreMuted
      void callMainWorld(`window.__fy1YtBridge.setMuted(${restoreMuted ? 'true' : 'false'})`)
    }
  },
  refreshState: pollPlayer,
  emitSnapshot: emitImmediateSnapshot,
})

function handleHostCommand(command: YouTubeHostToGuestMessage): Promise<void> {
  return commandRunner.enqueue(command)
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
  void ensureAdPruner()
  ipcRenderer.on(YOUTUBE_WEB_PLAYER_GUEST_CHANNEL, (_event, message: YouTubeHostToGuestMessage) => {
    void handleHostCommand(message)
  })
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', bootstrap, { once: true })
  } else {
    bootstrap()
  }
}
