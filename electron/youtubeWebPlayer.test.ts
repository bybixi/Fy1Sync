import { X509Certificate, createSign, generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { TEST_TLS_CERT } from '../server/networkTls.testFixture'
import { describe, expect, it, vi } from 'vitest'
import type { IpcMain, IpcMainInvokeEvent, Session, WebContents } from 'electron'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
  ipcRenderer: { sendToHost: vi.fn(), on: vi.fn() },
  webFrame: { executeJavaScript: vi.fn() },
}))
import { DEFAULT_MEDIA_NETWORK, type MediaNetworkOptions } from '../server/mediaNetworkOptions'
import type { LoginStatus } from './cookies'
import {
  YOUTUBE_THEATER_CSS,
  YouTubeWebPlayerController,
  installYouTubeWebPlayerIpc,
  isAllowedYouTubeGuestNavigation,
  isBlockedYouTubeSubresource,
  normalizeElectronCookieDetails,
  parseYouTubeWebPlayerTarget,
  sanitizeYouTubeUserAgent,
  toChromiumProxyConfig,
  verifyYouTubeCustomCertificate,
  youtubeProxyConfigFromMedia,
} from './youtubeWebPlayer'
import {
  YOUTUBE_MAIN_WORLD_SHIM,
  classifyYouTubePlayabilityError,
  computeLiveTimelineState,
  computeYouTubeSeekTarget,
  createYouTubeCommandRunner,
  isYouTubeVideoMetadataReady,
} from './youtubePlayerPreload'
import { readWorkspacePlayerReport } from './workspaceContracts'
import {
  YOUTUBE_WEB_PLAYER_IPC_CHANNEL,
  YOUTUBE_WEB_PLAYER_PARTITION,
} from './youtubeWebPlayerContracts'

function emptyLoginStatus(youtubeLoggedIn = false): LoginStatus {
  const base = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
  return {
    youtube: { ...base, loggedIn: youtubeLoggedIn, cookieCount: youtubeLoggedIn ? 5 : 0 },
    twitch: { ...base },
    douyu: { ...base },
    bilibili: { ...base },
    huya: { ...base },
    douyin: { ...base },
  }
}

function createFakeSession() {
  const emitter = new EventEmitter()
  let beforeRequestHandler: ((details: { url: string }, cb: (resp: { cancel: boolean }) => void) => void) | null = null
  let certVerifyProc: ((req: Parameters<typeof verifyYouTubeCustomCertificate>[0], cb: (code: number) => void) => void) | null = null
  const fakeSession = Object.assign(emitter, {
    getUserAgent: vi.fn(() => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0.0.0 Fy1Sync/0.9.1 Electron/44.9.3 Safari/537.36'),
    setUserAgent: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setCertificateVerifyProc: vi.fn((proc: typeof certVerifyProc) => { certVerifyProc = proc }),
    setProxy: vi.fn().mockResolvedValue(undefined),
    clearStorageData: vi.fn().mockResolvedValue(undefined),
    clearCache: vi.fn().mockResolvedValue(undefined),
    closeAllConnections: vi.fn().mockResolvedValue(undefined),
    cookies: { set: vi.fn().mockResolvedValue(undefined) },
    webRequest: {
      onBeforeRequest: vi.fn((handler: typeof beforeRequestHandler) => {
        beforeRequestHandler = handler
      }),
    },
  })
  return {
    session: fakeSession as unknown as Session,
    spies: fakeSession,
    invokeBeforeRequest(url: string): boolean {
      let cancelled = false
      beforeRequestHandler?.({ url }, resp => { cancelled = resp.cancel })
      return cancelled
    },
    invokeCertVerify(req: Parameters<typeof verifyYouTubeCustomCertificate>[0]): number {
      let result = -999
      certVerifyProc?.(req, code => { result = code })
      return result
    },
  }
}

function createFakeGuest(url: string) {
  const emitter = new EventEmitter()
  let windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null
  const fakeImage = {
    isEmpty: vi.fn(() => false),
    getSize: vi.fn(() => ({ width: 1920, height: 1080 })),
    resize: vi.fn(() => ({
      getSize: () => ({ width: 640, height: 360 }),
      toDataURL: () => 'data:image/png;base64,RESIZED',
    })),
    toDataURL: vi.fn(() => 'data:image/png;base64,FULL'),
  }
  const guest = Object.assign(emitter, {
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => url),
    setAudioMuted: vi.fn(),
    setWindowOpenHandler: vi.fn((handler: typeof windowOpenHandler) => { windowOpenHandler = handler }),
    setIgnoreMenuShortcuts: vi.fn(),
    insertCSS: vi.fn().mockResolvedValue('css-key'),
    capturePage: vi.fn().mockResolvedValue(fakeImage),
  })
  return {
    guest: guest as unknown as WebContents,
    spies: guest,
    fakeImage,
    invokeWindowOpen: (target: string) => windowOpenHandler?.({ url: target }),
  }
}

describe('parseYouTubeWebPlayerTarget', () => {
  it('canonicalizes watch, live, short, and channel URLs', () => {
    expect(parseYouTubeWebPlayerTarget('https://youtu.be/dQw4w9WgXcQ')).toEqual({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
    })
    expect(parseYouTubeWebPlayerTarget('https://www.youtube.com/live/dQw4w9WgXcQ?si=abc')).toEqual({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
    })
    expect(parseYouTubeWebPlayerTarget('https://www.youtube.com/@LCK/live')).toEqual({
      url: 'https://www.youtube.com/@LCK/live',
      channel: '@LCK',
    })
    expect(parseYouTubeWebPlayerTarget('https://www.youtube.com/channel/UC123456')).toEqual({
      url: 'https://www.youtube.com/channel/UC123456/live',
      channel: 'channel/UC123456',
    })
  })

  it('rejects non-YouTube URLs, credentials, and bad schemes', () => {
    expect(parseYouTubeWebPlayerTarget('https://evil.example/watch?v=dQw4w9WgXcQ')).toBeNull()
    expect(parseYouTubeWebPlayerTarget('https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull()
    expect(parseYouTubeWebPlayerTarget('javascript:alert(1)')).toBeNull()
    expect(parseYouTubeWebPlayerTarget('')).toBeNull()
  })
})

describe('proxy config mapping', () => {
  it('maps direct, system, platform youtubeProxyUrl, and custom proxyUrl with credential separation', () => {
    const direct: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK, routing: 'direct' }
    expect(youtubeProxyConfigFromMedia(direct)).toEqual({ proxyConfig: { mode: 'direct' } })

    const system: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK, routing: 'platform' }
    expect(youtubeProxyConfigFromMedia(system)).toEqual({ proxyConfig: { mode: 'system' } })

    const ytProxy: MediaNetworkOptions = {
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'platform',
      youtubeProxyUrl: 'http://alice:s3cr3t@127.0.0.1:7897',
    }
    expect(youtubeProxyConfigFromMedia(ytProxy)).toEqual({
      proxyConfig: { mode: 'fixed_servers', proxyRules: 'http=127.0.0.1:7897;https=127.0.0.1:7897' },
      auth: { host: '127.0.0.1', port: 7897, username: 'alice', password: 's3cr3t' },
    })

    const socksCustom: MediaNetworkOptions = {
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'custom',
      proxyUrl: 'socks5://127.0.0.1:10808',
    }
    expect(youtubeProxyConfigFromMedia(socksCustom)).toEqual({
      proxyConfig: { mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:10808' },
    })
    expect(toChromiumProxyConfig('ftp://127.0.0.1:21')).toBeNull()
  })
})

describe('navigation & subresource allowlists', () => {
  it('restricts main frame to YouTube HTTPS and blocks live_chat subresources', () => {
    expect(isAllowedYouTubeGuestNavigation('https://www.youtube.com/watch?v=dQw4w9WgXcQ', true)).toBe(true)
    expect(isAllowedYouTubeGuestNavigation('https://www.youtube.com/@LCK/live', true)).toBe(true)
    expect(isAllowedYouTubeGuestNavigation('about:blank', true)).toBe(true)
    expect(isAllowedYouTubeGuestNavigation('http://www.youtube.com/watch?v=dQw4w9WgXcQ', true)).toBe(false)
    expect(isAllowedYouTubeGuestNavigation('https://accounts.google.com/', true)).toBe(false)
    expect(isAllowedYouTubeGuestNavigation('https://evil.example/', true)).toBe(false)
    expect(isAllowedYouTubeGuestNavigation('https://www.youtube.com/live_chat?v=dQw4w9WgXcQ', false)).toBe(false)
    expect(isBlockedYouTubeSubresource('https://www.youtube.com/live_chat_replay?v=dQw4w9WgXcQ')).toBe(true)
    expect(isAllowedYouTubeGuestNavigation('https://rr1---sn-abc.googlevideo.com/videoplayback', false)).toBe(true)
  })
})

describe('YouTubeWebPlayerController', () => {
  it('prepares session with proxy & cookies, hardens will-attach-webview, and locks down guest webContents', async () => {
    const fakeSess = createFakeSession()
    const injectYoutubeCookies = vi.fn(async target => {
      await target.cookies.set({
        url: 'https://www.youtube.com/',
        domain: '.youtube.com',
        path: '/',
        name: 'LOGIN_INFO',
        value: 'token',
        secure: true,
        httpOnly: true,
      })
    })
    const stopBuffer = vi.fn().mockResolvedValue(undefined)
    const controller = new YouTubeWebPlayerController({
      preloadPath: '/app/dist/electron/youtube-player-preload.cjs',
      mediaOptions: () => ({ ...DEFAULT_MEDIA_NETWORK, routing: 'platform', youtubeProxyUrl: 'http://u:p@127.0.0.1:7897' }),
      loginStatus: async () => emptyLoginStatus(true),
      injectYoutubeCookies,
      stopBuffer,
      createSession: () => fakeSess.session,
    })

    const prepared = await controller.prepare('official', 'https://youtu.be/dQw4w9WgXcQ')
    expect(prepared).toEqual({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      partition: YOUTUBE_WEB_PLAYER_PARTITION,
      loggedIn: true,
      videoId: 'dQw4w9WgXcQ',
    })
    expect(fakeSess.spies.setUserAgent).toHaveBeenCalledWith(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0.0.0 Safari/537.36',
    )
    expect(fakeSess.spies.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:7897;https=127.0.0.1:7897',
    })
    expect(injectYoutubeCookies).toHaveBeenCalledOnce()
    expect(fakeSess.spies.cookies.set).toHaveBeenCalledWith(expect.objectContaining({ name: 'LOGIN_INFO' }))
    expect(stopBuffer).toHaveBeenCalledWith('official')
    expect(fakeSess.invokeBeforeRequest('https://www.youtube.com/live_chat?v=dQw4w9WgXcQ')).toBe(true)
    expect(fakeSess.invokeBeforeRequest('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(false)

    // Reject unapproved URL or wrong partition
    const denyWrongPartition = { preventDefault: vi.fn() }
    controller.handleWillAttachWebview(denyWrongPartition, {}, { partition: 'persist:evil', src: prepared.url })
    expect(denyWrongPartition.preventDefault).toHaveBeenCalledOnce()

    const denyUnapprovedUrl = { preventDefault: vi.fn() }
    controller.handleWillAttachWebview(denyUnapprovedUrl, {}, { partition: YOUTUBE_WEB_PLAYER_PARTITION, src: 'https://www.youtube.com/watch?v=AAAAAAAAAAA' })
    expect(denyUnapprovedUrl.preventDefault).toHaveBeenCalledOnce()

    // Allow approved URL and enforce strict webPreferences
    const allowEvent = { preventDefault: vi.fn() }
    const webPreferences: Record<string, unknown> = {
      preloadURL: 'file:///evil.js',
      nodeIntegration: true,
      sandbox: false,
      contextIsolation: false,
      webSecurity: false,
    }
    controller.handleWillAttachWebview(allowEvent, webPreferences, { partition: YOUTUBE_WEB_PLAYER_PARTITION, src: prepared.url })
    expect(allowEvent.preventDefault).not.toHaveBeenCalled()
    expect(webPreferences).toMatchObject({
      preload: '/app/dist/electron/youtube-player-preload.cjs',
      session: fakeSess.session,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    })
    expect(webPreferences.preloadURL).toBeUndefined()

    // Guest lockdown, theater CSS, proxy auth, mute, and capturePage
    const fakeGuest = createFakeGuest(prepared.url)
    controller.attachGuestWebContents(fakeGuest.guest)
    expect(fakeGuest.spies.setAudioMuted).toHaveBeenCalledWith(true)
    expect(fakeGuest.invokeWindowOpen('https://evil.example')).toEqual({ action: 'deny' })

    const navEvil = { preventDefault: vi.fn() }
    fakeGuest.spies.emit('will-navigate', navEvil, 'https://evil.example/')
    expect(navEvil.preventDefault).toHaveBeenCalledOnce()

    fakeGuest.spies.emit('dom-ready')
    expect(fakeGuest.spies.insertCSS).toHaveBeenCalledWith(YOUTUBE_THEATER_CSS)

    const loginEvent = { preventDefault: vi.fn() }
    const loginCb = vi.fn()
    fakeGuest.spies.emit('login', loginEvent, {}, { isProxy: true, host: '127.0.0.1', port: 7897 }, loginCb)
    expect(loginEvent.preventDefault).toHaveBeenCalledOnce()
    expect(loginCb).toHaveBeenCalledWith('u', 'p')

    controller.setMuted('official', false)
    expect(fakeGuest.spies.setAudioMuted).toHaveBeenLastCalledWith(false)

    const frame = await controller.captureFrame('official', 640)
    expect(frame).toEqual({ dataUrl: 'data:image/png;base64,RESIZED', width: 640, height: 360 })

    await controller.dispose()
    expect(fakeSess.spies.clearStorageData).toHaveBeenCalled()
    expect(fakeSess.spies.clearCache).toHaveBeenCalled()
  })

  it('clears cookies without injecting when user is signed out', async () => {
    const fakeSess = createFakeSession()
    const injectYoutubeCookies = vi.fn().mockResolvedValue(undefined)
    const controller = new YouTubeWebPlayerController({
      preloadPath: '/preload.cjs',
      mediaOptions: () => DEFAULT_MEDIA_NETWORK,
      loginStatus: async () => emptyLoginStatus(false),
      injectYoutubeCookies,
      createSession: () => fakeSess.session,
    })

    const prepared = await controller.prepare('official', 'https://www.youtube.com/@LCK/live')
    expect(prepared.loggedIn).toBe(false)
    expect(injectYoutubeCookies).not.toHaveBeenCalled()
    expect(fakeSess.spies.clearStorageData).toHaveBeenCalledWith({ storages: ['cookies'] })
  })

  it('normalizes __Host-/__Secure- cookies and survives individual cookie rejections without wiping auth cookies', async () => {
    expect(normalizeElectronCookieDetails({
      url: 'http://accounts.google.com/foo',
      domain: '.accounts.google.com',
      path: '/foo',
      name: '__Host-GAPS',
      value: '1:abc',
      secure: false,
    })).toEqual({
      url: 'https://accounts.google.com/foo',
      path: '/',
      name: '__Host-GAPS',
      value: '1:abc',
      secure: true,
    })
    expect(normalizeElectronCookieDetails({
      url: 'http://youtube.com/',
      domain: '.youtube.com',
      path: '/',
      name: '__Secure-3PSID',
      value: 'sid',
      secure: false,
      sameSite: 'no_restriction',
    })).toMatchObject({ url: 'https://youtube.com/', secure: true, sameSite: 'no_restriction' })
    expect(sanitizeYouTubeUserAgent('Chrome/152.0 Fy1Sync/0.9.1 Electron/44.9.3 Safari/537.36'))
      .toBe('Chrome/152.0 Safari/537.36')

    const fakeSess = createFakeSession()
    fakeSess.spies.cookies.set.mockImplementation(async (details: { name?: string }) => {
      if (details.name === 'BAD_COOKIE') throw new Error('EXCLUDE_INVALID_PREFIX')
    })
    const controller = new YouTubeWebPlayerController({
      preloadPath: '/preload.cjs',
      mediaOptions: () => DEFAULT_MEDIA_NETWORK,
      loginStatus: async () => emptyLoginStatus(true),
      injectYoutubeCookies: async target => {
        await target.cookies.set({ url: 'https://accounts.google.com/', domain: '.accounts.google.com', path: '/', name: '__Host-GAPS', value: 'v', secure: true })
        await target.cookies.set({ url: 'https://www.youtube.com/', name: 'BAD_COOKIE', value: 'bad' })
        await target.cookies.set({ url: 'https://www.youtube.com/', domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'ok', secure: true })
      },
      createSession: () => fakeSess.session,
    })

    const prepared = await controller.prepare('official', 'https://youtu.be/dQw4w9WgXcQ')
    expect(prepared.loggedIn).toBe(true)
    // Clear was called once before injection, NEVER a second time to wipe valid cookies after BAD_COOKIE failed.
    expect(fakeSess.spies.clearStorageData).toHaveBeenCalledTimes(1)
    expect(fakeSess.spies.cookies.set).toHaveBeenCalledWith(expect.objectContaining({ name: '__Host-GAPS', path: '/', secure: true }))
    const hostCall = fakeSess.spies.cookies.set.mock.calls.find(call => call[0]?.name === '__Host-GAPS')
    expect(hostCall?.[0]?.domain).toBeUndefined()
  })

  it('queues roles from will-attach-webview to did-attach-webview even when initial guest.getURL() is empty', async () => {
    const fakeSess = createFakeSession()
    const controller = new YouTubeWebPlayerController({
      preloadPath: '/preload.cjs',
      mediaOptions: () => DEFAULT_MEDIA_NETWORK,
      loginStatus: async () => emptyLoginStatus(false),
      injectYoutubeCookies: vi.fn(),
      createSession: () => fakeSess.session,
    })
    const official = await controller.prepare('official', 'https://youtu.be/dQw4w9WgXcQ')
    const commentary = await controller.prepare('commentary', 'https://www.youtube.com/@LCK/live')
    controller.setMuted('official', true)
    controller.setMuted('commentary', false)

    // Attach commentary first, then official — both guests report empty initial URL at did-attach-webview!
    controller.handleWillAttachWebview({ preventDefault: vi.fn() }, {}, { partition: YOUTUBE_WEB_PLAYER_PARTITION, src: commentary.url })
    controller.handleWillAttachWebview({ preventDefault: vi.fn() }, {}, { partition: YOUTUBE_WEB_PLAYER_PARTITION, src: official.url })

    const commentaryGuest = createFakeGuest('')
    const officialGuest = createFakeGuest('')
    controller.attachGuestWebContents(commentaryGuest.guest)
    controller.attachGuestWebContents(officialGuest.guest)

    expect(commentaryGuest.spies.setAudioMuted).toHaveBeenCalledWith(false)
    expect(officialGuest.spies.setAudioMuted).toHaveBeenCalledWith(true)
  })
})

describe('youtubePlayerPreload playability & ready gating', () => {
  it('requires readyState >= 1 and videoWidth > 0 before reporting ready', () => {
    expect(isYouTubeVideoMetadataReady(null)).toBe(false)
    expect(isYouTubeVideoMetadataReady({ readyState: 0, videoWidth: 0 })).toBe(false)
    expect(isYouTubeVideoMetadataReady({ readyState: 1, videoWidth: 0 })).toBe(false)
    expect(isYouTubeVideoMetadataReady({ readyState: 0, videoWidth: 1920 })).toBe(false)
    expect(isYouTubeVideoMetadataReady({ readyState: 1, videoWidth: 1920 })).toBe(true)
    expect(isYouTubeVideoMetadataReady({ readyState: 4, videoWidth: 3840 })).toBe(true)
  })

  it('classifies playabilityStatus, videoData.errorCode=auth, and DOM errors while ignoring stale errors during active playback', () => {
    expect(classifyYouTubePlayabilityError({
      playabilityStatus: { status: 'UNPLAYABLE', reason: '此直播录像无法播放。' },
      videoErrorCode: 'auth',
      videoReadyState: 0,
      videoWidth: 0,
    })).toEqual({ code: 'login-required', message: '此直播录像无法播放。' })

    expect(classifyYouTubePlayabilityError({
      playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' },
      videoReadyState: 0,
      videoWidth: 0,
    })).toEqual({ code: 'login-required', message: 'Sign in to confirm you’re not a bot' })

    expect(classifyYouTubePlayabilityError({
      playabilityStatus: { status: 'LIVE_STREAM_OFFLINE', reason: '该直播已结束' },
      videoReadyState: 0,
      videoWidth: 0,
    })).toEqual({ code: 'not-live', message: '该直播已结束' })

    expect(classifyYouTubePlayabilityError({
      playabilityStatus: { status: 'UNPLAYABLE', reason: '此视频不可用' },
      videoReadyState: 0,
      videoWidth: 0,
    })).toEqual({ code: 'playback-error', message: '此视频不可用' })

    // Active playback ignores stale ytInitialPlayerResponse
    expect(classifyYouTubePlayabilityError({
      playabilityStatus: { status: 'UNPLAYABLE', reason: 'stale' },
      videoErrorCode: 'auth',
      videoReadyState: 4,
      videoWidth: 1920,
    })).toBeNull()
  })
})

describe('youtubePlayerPreload live progressState timebase, seek, and command serialization', () => {
  it('converts <12h and >12h progressState into video timebase without trusting padded duration/seekable', () => {
    // <12h live stream (@SkyNews/live): video.seekable is padded to [0, 3600] while live head is 1240.974
    expect(computeLiveTimelineState({
      isLive: true,
      currentTime: 1240.974,
      videoSeekable: [[0, 3600]],
      progressState: {
        current: 1240.974,
        offset: 0,
        seekableStart: 0,
        seekableEnd: 1240.974,
        allowSeeking: true,
        isAtLiveHead: true,
      },
    })).toEqual({
      liveEdge: 1240.974,
      seekable: [[0, 1240.974]],
    })

    // <12h live stream rewound -30s behind live head
    expect(computeLiveTimelineState({
      isLive: true,
      currentTime: 1212.634,
      videoSeekable: [[0, 3600]],
      progressState: {
        current: 1212.634,
        offset: 0,
        seekableStart: 0,
        seekableEnd: 1239.992,
        allowSeeking: true,
        isAtLiveHead: false,
      },
    })).toEqual({
      liveEdge: 1239.992,
      seekable: [[0, 1239.992]],
    })

    // >12h live stream (@LofiGirl/live): offset > 0 shifts mp timebase millions of seconds ahead of video timebase
    const lofi = computeLiveTimelineState({
      isLive: true,
      currentTime: 46790.105,
      videoSeekable: [[0, 50390.1]],
      progressState: {
        current: 3253420.1,
        offset: 3206630,
        seekableStart: 3210230,
        seekableEnd: 3253420.1,
        allowSeeking: true,
        isAtLiveHead: true,
      },
    })
    expect(lofi.liveEdge).toBeCloseTo(46790.105, 3)
    expect(lofi.seekable[0]![0]).toBeCloseTo(3600, 3)
    expect(lofi.seekable[0]![1]).toBeCloseTo(46790.105, 3)

    // DVR-disabled >12h live stream (@NASA/live): allowSeeking === false collapses seekable to [ct, ct]
    const nasa = computeLiveTimelineState({
      isLive: true,
      currentTime: 46800.22,
      videoSeekable: [[0, 50400]],
      progressState: {
        current: 328037.065,
        offset: 281236.844,
        seekableStart: 284841.781,
        seekableEnd: 328037.065,
        allowSeeking: false,
        isAtLiveHead: true,
      },
    })
    expect(nasa.liveEdge).toBeCloseTo(46800.221, 3)
    expect(nasa.seekable).toEqual([[46800.22, 46800.22]])

    // Live without progressState never leaks padded video.seekable[0][1] = 3600
    expect(computeLiveTimelineState({
      isLive: true,
      currentTime: 985.1,
      videoSeekable: [[0, 3600]],
      progressState: null,
    })).toEqual({
      liveEdge: 985.1,
      seekable: [[0, 985.1]],
    })

    // Non-live VOD keeps original video.seekable and null liveEdge
    expect(computeLiveTimelineState({
      isLive: false,
      currentTime: 120,
      videoSeekable: [[0, 1800]],
      progressState: null,
    })).toEqual({
      liveEdge: null,
      seekable: [[0, 1800]],
    })
  })

  it('translates seek targets using progressState offset, clamps within DVR window, and blocks seek when allowSeeking is false', () => {
    expect(computeYouTubeSeekTarget(46760.105, true, {
      offset: 3206630,
      seekableStart: 3210230,
      seekableEnd: 3253420.1,
      allowSeeking: true,
    })).toEqual({
      allowed: true,
      streamTarget: 3253390.105,
    })

    // Clamped to seekableEnd / seekableStart
    expect(computeYouTubeSeekTarget(50000, true, {
      offset: 3206630,
      seekableStart: 3210230,
      seekableEnd: 3253420.1,
      allowSeeking: true,
    })).toEqual({
      allowed: true,
      streamTarget: 3253420.1,
    })
    expect(computeYouTubeSeekTarget(100, true, {
      offset: 3206630,
      seekableStart: 3210230,
      seekableEnd: 3253420.1,
      allowSeeking: true,
    })).toEqual({
      allowed: true,
      streamTarget: 3210230,
    })

    // DVR disabled: cleanly rejected
    expect(computeYouTubeSeekTarget(46770, true, {
      offset: 281236.844,
      seekableStart: 284841.781,
      seekableEnd: 328037.065,
      allowSeeking: false,
    })).toEqual({
      allowed: false,
      streamTarget: null,
    })
  })

  it('executes MAIN_WORLD_SHIM readInfo, offset-translated seekTo, allowSeeking=false guard, and seekToLiveHead', () => {
    const seekToSpy = vi.fn()
    const seekToLiveHeadSpy = vi.fn()
    let progressState = {
      current: 3253420.1,
      offset: 3206630,
      seekableStart: 3210230,
      seekableEnd: 3253420.1,
      allowSeeking: true,
      isAtLiveHead: true,
    }
    const fakePlayer: Record<string, unknown> = {
      classList: { contains: () => false },
      getPlayerState: () => 1,
      getDuration: () => 3257020.1,
      getVideoData: () => ({ isLive: true, video_id: 'live123', title: 'Live' }),
      getProgressState: () => progressState,
      seekTo: seekToSpy,
      seekToLiveHead: seekToLiveHeadSpy,
    }
    const fakeWindow: Record<string, unknown> = {}
    const fakeDocument = {
      getElementById: (id: string) => (id === 'movie_player' ? fakePlayer : null),
      querySelector: () => null,
    }
    const runShim = new Function('window', 'document', YOUTUBE_MAIN_WORLD_SHIM)
    runShim(fakeWindow, fakeDocument)
    const bridge = fakeWindow.__fy1YtBridge as {
      readInfo: () => { isLive: boolean; progressState?: typeof progressState }
      seekTo: (target: number) => boolean
      seekLive: () => boolean
    }

    const info = bridge.readInfo()
    expect(info.isLive).toBe(true)
    expect(info.progressState).toEqual(progressState)

    // >12h live seekTo translates video-timebase target via ps.offset
    expect(bridge.seekTo(46760.1)).toBe(true)
    expect(seekToSpy).toHaveBeenLastCalledWith(3253390.1, true)

    // seekLive prefers seekToLiveHead()
    expect(bridge.seekLive()).toBe(true)
    expect(seekToLiveHeadSpy).toHaveBeenCalledOnce()

    // Fallback seekLive uses ps.seekableEnd instead of padded getDuration()
    delete fakePlayer.seekToLiveHead
    expect(bridge.seekLive()).toBe(true)
    expect(seekToSpy).toHaveBeenLastCalledWith(3253420.1, true)

    // allowSeeking === false returns false without calling player.seekTo
    seekToSpy.mockClear()
    progressState = { ...progressState, allowSeeking: false }
    expect(bridge.seekTo(46700)).toBe(false)
    expect(seekToSpy).not.toHaveBeenCalled()
  })

  it('serializes pause -> seek -> play commands in strict order, emits snapshots, and never falls back to video.currentTime on live streams', async () => {
    const events: string[] = []
    let releasePause!: () => void
    let releaseSeek!: () => void
    const pauseGate = new Promise<void>(resolve => { releasePause = resolve })
    const seekGate = new Promise<void>(resolve => { releaseSeek = resolve })

    const video = {
      paused: false,
      currentTime: 46800.22,
      duration: Number.POSITIVE_INFINITY,
      volume: 1,
      muted: true,
      playbackRate: 1,
      play: vi.fn(async () => {
        events.push('video.play')
        video.paused = false
      }),
      pause: vi.fn(() => {
        events.push('video.pause')
        video.paused = true
      }),
    }

    let isLive = true
    let seekHandled = false
    const runner = createYouTubeCommandRunner({
      callMainWorld: async <T,>(expr: string): Promise<T | null> => {
        if (expr.includes('.pause()')) {
          events.push('mw.pause:start')
          await pauseGate
          events.push('mw.pause:end')
          return null
        }
        if (expr.includes('.seekTo(')) {
          events.push('mw.seek:start')
          await seekGate
          events.push('mw.seek:end')
          return seekHandled as unknown as T
        }
        if (expr.includes('.play()')) {
          events.push('mw.play')
          return null
        }
        if (expr.includes('.seekLive()')) {
          events.push('mw.seekLive')
          return true as unknown as T
        }
        return null
      },
      getActiveVideo: () => video,
      isLiveStream: () => isLive,
      setDesiredVolume: vi.fn(),
      setDesiredMuted: vi.fn(),
      setDesiredRate: vi.fn(),
      setFrameSampling: vi.fn(),
      captureFullFrame: vi.fn(),
      refreshState: vi.fn(async () => {}),
      emitSnapshot: vi.fn(async () => {
        events.push(`snapshot:paused=${video.paused}:rate=${video.playbackRate}`)
      }),
    })

    // Fire pause -> seek -> play -> set-rate concurrently (as ipcRenderer.on does during holdPair)
    const p1 = runner.enqueue({ type: 'pause' })
    const p2 = runner.enqueue({ type: 'seek', target: 46770 })
    const p3 = runner.enqueue({ type: 'play' })
    const p4 = runner.enqueue({ type: 'set-rate', rate: 1.05 })

    // Even before releasing pauseGate, seek and play must NOT have started!
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(events).toEqual(['mw.pause:start'])

    releasePause()
    await p1
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(events).toEqual([
      'mw.pause:start',
      'mw.pause:end',
      'video.pause',
      'snapshot:paused=true:rate=1',
      'mw.seek:start',
    ])

    releaseSeek()
    await Promise.all([p2, p3, p4])

    expect(events).toEqual([
      'mw.pause:start',
      'mw.pause:end',
      'video.pause',
      'snapshot:paused=true:rate=1',
      'mw.seek:start',
      'mw.seek:end',
      'snapshot:paused=true:rate=1',
      'mw.play',
      'video.play',
      'snapshot:paused=false:rate=1',
      'snapshot:paused=false:rate=1.05',
    ])
    // On live stream with seekHandled=false, video.currentTime was NEVER overwritten directly!
    expect(video.currentTime).toBe(46800.22)
    expect(video.paused).toBe(false)
    expect(video.playbackRate).toBe(1.05)

    // On VOD stream (!isLive) when movie_player.seekTo returns false, video.currentTime fallback IS allowed
    isLive = false
    video.duration = 1800
    seekHandled = false
    await runner.enqueue({ type: 'seek', target: 420 })
    expect(video.currentTime).toBe(420)
  })
})

describe('workspaceContracts youtube-web support', () => {
  it('accepts youtube-web descriptors in readWorkspacePlayerReport', () => {
    const report = readWorkspacePlayerReport({
      slots: {
        official: {
          status: 'ready',
          firstFrame: true,
          busy: false,
          sourceRevision: 1,
          descriptor: {
            kind: 'youtube-web',
            url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            input: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            label: 'YouTube 直播',
            loop: false,
            viaProxy: false,
            platform: 'youtube',
          },
          notes: [],
          mediaError: null,
          problem: null,
          login: null,
          signedIn: true,
          loggingIn: false,
          updatingTool: false,
        },
        commentary: {
          status: 'empty',
          firstFrame: false,
          busy: false,
          sourceRevision: 0,
          descriptor: null,
          notes: [],
          mediaError: null,
          problem: null,
          login: null,
          signedIn: false,
          loggingIn: false,
          updatingTool: false,
        },
      },
      restoring: false,
      restoreProblem: null,
    })
    expect(report).not.toBeNull()
    expect(report?.slots.official.descriptor?.kind).toBe('youtube-web')
  })
})

describe('installYouTubeWebPlayerIpc', () => {
  it('enforces player-window sender trust and validates arguments for all 4 methods', async () => {
    let registeredHandler: ((event: IpcMainInvokeEvent, method: unknown, args: unknown) => Promise<unknown>) | undefined
    const ipc: Pick<IpcMain, 'handle' | 'removeHandler'> = {
      handle: vi.fn((channel, handler) => {
        if (channel === YOUTUBE_WEB_PLAYER_IPC_CHANNEL) registeredHandler = handler
      }),
      removeHandler: vi.fn(),
    }
    const playerContents = {
      id: 7,
      isDestroyed: () => false,
      mainFrame: { url: 'app://app/player' },
    } as unknown as WebContents
    const controller = {
      prepare: vi.fn().mockResolvedValue({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', partition: YOUTUBE_WEB_PLAYER_PARTITION, loggedIn: true }),
      stop: vi.fn().mockResolvedValue(undefined),
      setMuted: vi.fn(),
      captureFrame: vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,AA', width: 1280, height: 720 }),
      setAdBlockEnabled: vi.fn(),
    }
    const release = installYouTubeWebPlayerIpc(ipc, () => playerContents, controller, id => id === 7)

    const trustedEvent = { sender: playerContents, senderFrame: playerContents.mainFrame } as unknown as IpcMainInvokeEvent
    const untrustedEvent = { sender: { id: 99 }, senderFrame: { url: 'app://app/start' } } as unknown as IpcMainInvokeEvent

    expect(await registeredHandler!(untrustedEvent, 'prepareYouTubeWebPlayer', { role: 'official', input: 'https://youtu.be/dQw4w9WgXcQ' }))
      .toMatchObject({ ok: false, code: 'forbidden' })
    expect(await registeredHandler!(trustedEvent, 'prepareYouTubeWebPlayer', { role: 'invalid', input: 'https://youtu.be/dQw4w9WgXcQ' }))
      .toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(await registeredHandler!(trustedEvent, 'prepareYouTubeWebPlayer', { role: 'official', input: 'https://youtu.be/dQw4w9WgXcQ' }))
      .toMatchObject({ ok: true, value: { partition: YOUTUBE_WEB_PLAYER_PARTITION } })
    expect(await registeredHandler!(trustedEvent, 'setYouTubeWebMuted', { role: 'official', muted: true }))
      .toEqual({ ok: true, value: { ok: true } })
    expect(await registeredHandler!(trustedEvent, 'captureYouTubeWebFrame', { role: 'official', maxWidth: 1280 }))
      .toEqual({ ok: true, value: { dataUrl: 'data:image/png;base64,AA', width: 1280, height: 720 } })
    expect(await registeredHandler!(trustedEvent, 'stopYouTubeWebPlayer', { role: 'official' }))
      .toEqual({ ok: true, value: { ok: true } })

    release()
    expect(ipc.removeHandler).toHaveBeenCalledWith(YOUTUBE_WEB_PLAYER_IPC_CHANNEL)
  })
})

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let value = length
  while (value > 0) {
    bytes.unshift(value & 0xff)
    value >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items))
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number)
  const out = [parts[0]! * 40 + parts[1]!]
  for (const part of parts.slice(2)) {
    const stack: number[] = [part & 0x7f]
    let v = part >> 7
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...stack)
  }
  return derTlv(0x06, Buffer.from(out))
}

function derRsaSha256AlgId(): Buffer {
  return derSeq(derOid('1.2.840.113549.1.1.11'), derTlv(0x05, Buffer.alloc(0)))
}

function derName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derTlv(0x0c, Buffer.from(cn, 'utf8')))))
}

function derGenTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0')
  const s = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  return derTlv(0x18, Buffer.from(s, 'ascii'))
}

function createSignedTestX509(opts: {
  serial: number
  subjectCn: string
  issuerCn: string
  subjectSpkiDer: Buffer
  issuerPrivateKeyPem: string
  isCa: boolean
  sanDns?: string[]
  notBefore?: Date
  notAfter?: Date
}): X509Certificate {
  const notBefore = opts.notBefore ?? new Date('2024-01-01T00:00:00Z')
  const notAfter = opts.notAfter ?? new Date('2035-01-01T00:00:00Z')
  const extList: Buffer[] = []
  // BasicConstraints (2.5.29.19), critical
  extList.push(derSeq(
    derOid('2.5.29.19'),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, opts.isCa ? derSeq(derTlv(0x01, Buffer.from([0xff]))) : derSeq()),
  ))
  if (opts.sanDns && opts.sanDns.length > 0) {
    const dnsEntries = opts.sanDns.map(name => derTlv(0x82, Buffer.from(name, 'ascii')))
    extList.push(derSeq(derOid('2.5.29.17'), derTlv(0x04, derSeq(...dnsEntries))))
  }
  const tbs = derSeq(
    derTlv(0xa0, derTlv(0x02, Buffer.from([0x02]))), // v3
    derTlv(0x02, Buffer.from([opts.serial])),
    derRsaSha256AlgId(),
    derName(opts.issuerCn),
    derSeq(derGenTime(notBefore), derGenTime(notAfter)),
    derName(opts.subjectCn),
    opts.subjectSpkiDer,
    derTlv(0xa3, derSeq(...extList)),
  )
  const signer = createSign('RSA-SHA256')
  signer.update(tbs)
  const sig = signer.sign(opts.issuerPrivateKeyPem)
  const certDer = derSeq(tbs, derRsaSha256AlgId(), derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])))
  return new X509Certificate(certDer)
}

describe('verifyYouTubeCustomCertificate & YouTubeWebPlayerController TLS trust', () => {
  it('allows valid custom CA chains only for matching YouTube playback hosts and rejects mismatches', async () => {
    const caKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const otherCaKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const leafKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })

    const customCa = createSignedTestX509({
      serial: 1,
      subjectCn: 'Fy1Sync MITM Test CA',
      issuerCn: 'Fy1Sync MITM Test CA',
      subjectSpkiDer: caKeys.publicKey,
      issuerPrivateKeyPem: caKeys.privateKey,
      isCa: true,
    })
    const untrustedCa = createSignedTestX509({
      serial: 2,
      subjectCn: 'Other Untrusted CA',
      issuerCn: 'Other Untrusted CA',
      subjectSpkiDer: otherCaKeys.publicKey,
      issuerPrivateKeyPem: otherCaKeys.privateKey,
      isCa: true,
    })
    const ytLeaf = createSignedTestX509({
      serial: 3,
      subjectCn: '*.youtube.com',
      issuerCn: 'Fy1Sync MITM Test CA',
      subjectSpkiDer: leafKeys.publicKey,
      issuerPrivateKeyPem: caKeys.privateKey,
      isCa: false,
      sanDns: ['www.youtube.com', '*.googlevideo.com'],
    })
    const expiredLeaf = createSignedTestX509({
      serial: 4,
      subjectCn: 'www.youtube.com',
      issuerCn: 'Fy1Sync MITM Test CA',
      subjectSpkiDer: leafKeys.publicKey,
      issuerPrivateKeyPem: caKeys.privateKey,
      isCa: false,
      sanDns: ['www.youtube.com'],
      notBefore: new Date('2020-01-01T00:00:00Z'),
      notAfter: new Date('2021-01-01T00:00:00Z'),
    })
    const evilLeaf = createSignedTestX509({
      serial: 5,
      subjectCn: 'evil.example',
      issuerCn: 'Fy1Sync MITM Test CA',
      subjectSpkiDer: leafKeys.publicKey,
      issuerPrivateKeyPem: caKeys.privateKey,
      isCa: false,
      sanDns: ['evil.example'],
    })

    const fixedNow = new Date('2026-06-01T00:00:00Z').getTime()
    expect(verifyYouTubeCustomCertificate({
      hostname: 'www.youtube.com',
      certificate: { data: ytLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    }, customCa, fixedNow)).toBe(true)

    expect(verifyYouTubeCustomCertificate({
      hostname: 'rr3---sn-test.googlevideo.com',
      certificate: { data: ytLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    }, customCa, fixedNow)).toBe(true)

    // Wrong host on cert SAN
    expect(verifyYouTubeCustomCertificate({
      hostname: 'www.youtube.com',
      certificate: { data: evilLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    }, customCa, fixedNow)).toBe(false)

    // Non-YouTube host even with matching SAN
    expect(verifyYouTubeCustomCertificate({
      hostname: 'evil.example',
      certificate: { data: evilLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    }, customCa, fixedNow)).toBe(false)

    // Wrong CA
    expect(verifyYouTubeCustomCertificate({
      hostname: 'www.youtube.com',
      certificate: { data: ytLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    }, untrustedCa, fixedNow)).toBe(false)

    // Expired leaf
    expect(verifyYouTubeCustomCertificate({
      hostname: 'www.youtube.com',
      certificate: { data: expiredLeaf.toString() },
      verificationResult: 'net::ERR_CERT_DATE_INVALID',
      errorCode: -201,
    }, customCa, fixedNow)).toBe(false)

    // Non-YouTube fixture SAN rejected
    expect(verifyYouTubeCustomCertificate({
      hostname: 'www.youtube.com',
      certificate: { data: TEST_TLS_CERT },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    }, new X509Certificate(TEST_TLS_CERT), fixedNow)).toBe(false)

    // Controller wires session.setCertificateVerifyProc when custom CA is configured
    const fakeSess = createFakeSession()
    const controller = new YouTubeWebPlayerController({
      preloadPath: '/preload.cjs',
      mediaOptions: () => DEFAULT_MEDIA_NETWORK,
      loginStatus: async () => emptyLoginStatus(false),
      injectYoutubeCookies: vi.fn().mockResolvedValue(undefined),
      youtubeCertificate: async () => customCa,
      createSession: () => fakeSess.session,
    })

    await controller.prepare('official', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(fakeSess.spies.setCertificateVerifyProc).toHaveBeenCalledOnce()
    expect(fakeSess.invokeCertVerify({
      hostname: 'www.youtube.com',
      certificate: { data: ytLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    })).toBe(0)
    expect(fakeSess.invokeCertVerify({
      hostname: 'www.youtube.com',
      certificate: { data: evilLeaf.toString() },
      verificationResult: 'net::ERR_CERT_AUTHORITY_INVALID',
      errorCode: -202,
    })).toBe(-3)
  })
})
