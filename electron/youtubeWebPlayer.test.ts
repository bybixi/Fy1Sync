import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { IpcMain, IpcMainInvokeEvent, Session, WebContents } from 'electron'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
}))
import { DEFAULT_MEDIA_NETWORK, type MediaNetworkOptions } from '../server/mediaNetworkOptions'
import type { LoginStatus } from './cookies'
import {
  YOUTUBE_THEATER_CSS,
  YouTubeWebPlayerController,
  installYouTubeWebPlayerIpc,
  isAllowedYouTubeGuestNavigation,
  isBlockedYouTubeSubresource,
  parseYouTubeWebPlayerTarget,
  toChromiumProxyConfig,
  youtubeProxyConfigFromMedia,
} from './youtubeWebPlayer'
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
    const injectYoutubeCookies = vi.fn().mockResolvedValue(undefined)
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
    expect(fakeSess.spies.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:7897;https=127.0.0.1:7897',
    })
    expect(injectYoutubeCookies).toHaveBeenCalledWith(fakeSess.session)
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
