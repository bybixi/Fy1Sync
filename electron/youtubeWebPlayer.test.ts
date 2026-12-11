import { EventEmitter } from 'node:events'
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
  youtubeProxyConfigFromMedia,
} from './youtubeWebPlayer'
import {
  classifyYouTubePlayabilityError,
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
  const fakeSession = Object.assign(emitter, {
    getUserAgent: vi.fn(() => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0.0.0 Fy1Sync/0.9.1 Electron/44.9.3 Safari/537.36'),
    setUserAgent: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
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
