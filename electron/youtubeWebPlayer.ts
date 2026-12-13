import { X509Certificate } from 'node:crypto'
import { session, type Certificate, type CookiesSetDetails, type IpcMain, type IpcMainInvokeEvent, type ProxyConfig, type Session, type WebContents } from 'electron'
import type { MediaNetworkOptions } from '../server/mediaNetworkOptions'
import { parseYouTubeUrl } from '../server/platforms/youtube'
import type { SourceRole } from '../src/core/types'
import { trustedSender } from './ipc'
import type { LoginStatus, YoutubeCookieSession } from './cookies'
import type { YouTubeAdBlocker } from './youtubeAdBlocker'
import {
  YOUTUBE_WEB_PLAYER_GUEST_CHANNEL,
  YOUTUBE_WEB_PLAYER_IPC_CHANNEL,
  YOUTUBE_WEB_PLAYER_PARTITION,
  type PrepareYouTubeWebPlayerResult,
} from './youtubeWebPlayerContracts'

export const YOUTUBE_THEATER_CSS = `
html, body {
  overflow: hidden !important;
  background: #000 !important;
  margin: 0 !important;
  padding: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
}
#masthead-container,
#secondary,
#below,
#guide,
tp-yt-app-drawer,
ytd-mini-guide-renderer,
ytd-popup-container,
ytd-merch-shelf-renderer,
#chat,
#chat-container,
.ytp-chrome-top,
.ytp-chrome-bottom,
.ytp-gradient-top,
.ytp-gradient-bottom,
.ytp-watermark,
.ytp-ce-element,
.ytp-pause-overlay,
.ytp-bezel,
.ytp-bezel-text-wrapper,
.ytp-suggested-action,
.ytp-cards-teaser,
.ytp-paid-content-overlay,
.ytp-fullscreen-grid,
.iv-branding {
  display: none !important;
  visibility: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
}
#movie_player,
.html5-video-player {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: 100vw !important;
  max-height: 100vh !important;
  background: #000 !important;
  z-index: 2147483640 !important;
}
#movie_player .html5-video-container,
.html5-video-player .html5-video-container {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
}
#movie_player video.html5-main-video,
.html5-video-player video.html5-main-video {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  left: 0 !important;
  top: 0 !important;
  object-fit: contain !important;
  background: #000 !important;
}
`.trim()

export function sanitizeYouTubeUserAgent(raw: string): string {
  return raw
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*Fy1Sync\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

const YOUTUBE_AUTH_COOKIE_NAMES = new Set([
  'LOGIN_INFO',
  'SAPISID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  'SID',
  'HSID',
  'SSID',
])

export function normalizeElectronCookieDetails(details: CookiesSetDetails): CookiesSetDetails {
  const next: CookiesSetDetails = { ...details }
  const name = typeof next.name === 'string' ? next.name : ''
  if (name.startsWith('__Host-')) {
    delete next.domain
    next.secure = true
    next.path = '/'
    if (typeof next.url === 'string' && next.url.startsWith('http://')) {
      next.url = `https://${next.url.slice('http://'.length)}`
    }
  } else if (name.startsWith('__Secure-')) {
    next.secure = true
    if (typeof next.url === 'string' && next.url.startsWith('http://')) {
      next.url = `https://${next.url.slice('http://'.length)}`
    }
  }
  if (next.sameSite === 'no_restriction' && !next.secure) {
    if (typeof next.url === 'string' && next.url.startsWith('https://')) {
      next.secure = true
    } else {
      delete next.sameSite
    }
  }
  return next
}

export interface ParsedYouTubeWebTarget {
  url: string
  videoId?: string
  channel?: string
}

export function parseYouTubeWebPlayerTarget(input: string): ParsedYouTubeWebTarget | null {
  if (typeof input !== 'string' || !input.trim() || input.length > 2048) return null
  const canonical = parseYouTubeUrl(input)
  if (!canonical) return null
  try {
    const parsed = new URL(canonical)
    const videoId = parsed.pathname === '/watch' ? parsed.searchParams.get('v') ?? undefined : undefined
    let channel: string | undefined
    if (!videoId) {
      const stripped = parsed.pathname.replace(/\/live$/, '').replace(/^\/+/, '')
      if (stripped) channel = stripped
    }
    return {
      url: canonical,
      ...(videoId ? { videoId } : {}),
      ...(channel ? { channel } : {}),
    }
  } catch {
    return null
  }
}

export interface YouTubeProxyAuth {
  host: string
  port: number
  username: string
  password: string
}

export interface YouTubeSessionProxyConfig {
  proxyConfig: ProxyConfig
  auth?: YouTubeProxyAuth
}

export function toChromiumProxyConfig(raw: string): YouTubeSessionProxyConfig | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (!['http:', 'https:', 'socks5:'].includes(parsed.protocol) || !parsed.hostname) return null
  const defaultPort = parsed.protocol === 'socks5:' ? 1080 : parsed.protocol === 'https:' ? 443 : 80
  const port = parsed.port ? Number(parsed.port) : defaultPort
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  const hostPort = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
    ? `[${parsed.hostname}]:${port}`
    : `${parsed.hostname}:${port}`
  const proxyRules = parsed.protocol === 'socks5:'
    ? `socks5://${hostPort}`
    : parsed.protocol === 'https:'
      ? `https://${hostPort}`
      : `http=${hostPort};https=${hostPort}`
  const auth = parsed.username || parsed.password
    ? {
        host: parsed.hostname.toLowerCase(),
        port,
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      }
    : undefined
  return {
    proxyConfig: { mode: 'fixed_servers', proxyRules },
    ...(auth ? { auth } : {}),
  }
}

export function youtubeProxyConfigFromMedia(media: Readonly<MediaNetworkOptions>): YouTubeSessionProxyConfig {
  if (media.routing === 'direct') {
    return { proxyConfig: { mode: 'direct' } }
  }
  if (media.routing === 'custom' && media.proxyUrl) {
    return toChromiumProxyConfig(media.proxyUrl) ?? { proxyConfig: { mode: 'system' } }
  }
  if (media.routing === 'platform' && media.youtubeProxyUrl) {
    return toChromiumProxyConfig(media.youtubeProxyUrl) ?? { proxyConfig: { mode: 'system' } }
  }
  return { proxyConfig: { mode: 'system' } }
}

const MAIN_FRAME_YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'])
const SUBFRAME_ALLOWED_SUFFIXES = [
  'youtube.com',
  'youtube-nocookie.com',
  'youtu.be',
  'googlevideo.com',
  'ytimg.com',
  'ggpht.com',
  'google.com',
  'gstatic.com',
]

function hostMatchesSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`)
}

export function isBlockedYouTubeSubresource(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (!hostMatchesSuffix(host, 'youtube.com')) return false
    return parsed.pathname === '/live_chat'
      || parsed.pathname.startsWith('/live_chat/')
      || parsed.pathname === '/live_chat_replay'
      || parsed.pathname.startsWith('/live_chat_replay/')
  } catch {
    return false
  }
}

export function isAllowedYouTubeGuestNavigation(rawUrl: string, isMainFrame: boolean): boolean {
  if (rawUrl === 'about:blank') return true
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false
  if (isBlockedYouTubeSubresource(rawUrl)) return false
  const host = parsed.hostname.toLowerCase()
  if (isMainFrame) {
    return MAIN_FRAME_YOUTUBE_HOSTS.has(host)
  }
  return SUBFRAME_ALLOWED_SUFFIXES.some(suffix => hostMatchesSuffix(host, suffix))
}

function isSourceRole(value: unknown): value is SourceRole {
  return value === 'official' || value === 'commentary'
}

interface ApprovedSlot {
  url: string
  videoId?: string
  channel?: string
  muted: boolean
}

export interface YouTubeCertificateVerifyRequest {
  hostname: string
  certificate: Pick<Certificate, 'data'> & { issuerCert?: Pick<Certificate, 'data'> & { issuerCert?: unknown } }
  verificationResult: string
  errorCode: number
}

function isCertificateValidAt(cert: X509Certificate, nowMs: number): boolean {
  const from = cert.validFromDate.getTime()
  const to = cert.validToDate.getTime()
  return Number.isFinite(from) && Number.isFinite(to) && nowMs >= from && nowMs <= to
}

/**
 * Strictly verify an untrusted Chromium TLS chain against the user-configured YouTube MITM CA.
 * Only permits allowed YouTube playback hostnames whose leaf cert passes SAN/CN host checks,
 * validity windows, and cryptographic signature verification chaining back to `caCert`.
 */
export function verifyYouTubeCustomCertificate(
  request: YouTubeCertificateVerifyRequest,
  caCert: X509Certificate,
  nowMs = Date.now(),
): boolean {
  const host = typeof request.hostname === 'string' ? request.hostname.trim().toLowerCase() : ''
  if (!host || !SUBFRAME_ALLOWED_SUFFIXES.some(suffix => hostMatchesSuffix(host, suffix))) {
    return false
  }
  if (!caCert.ca || !isCertificateValidAt(caCert, nowMs)) return false
  try {
    let node: YouTubeCertificateVerifyRequest['certificate'] | undefined = request.certificate
    if (!node?.data) return false
    const leaf = new X509Certificate(node.data)
    if (!isCertificateValidAt(leaf, nowMs) || !leaf.checkHost(host)) return false

    let current = leaf
    for (let depth = 0; depth < 8; depth += 1) {
      if (current.raw.equals(caCert.raw) || current.verify(caCert.publicKey)) {
        return true
      }
      const nextNode = node.issuerCert as YouTubeCertificateVerifyRequest['certificate'] | undefined
      if (!nextNode?.data) break
      const issuer = new X509Certificate(nextNode.data)
      if (!issuer.ca || !isCertificateValidAt(issuer, nowMs) || !current.verify(issuer.publicKey)) {
        return false
      }
      current = issuer
      node = nextNode
    }
    return false
  } catch {
    return false
  }
}

export interface YouTubeWebPlayerControllerOptions {
  preloadPath: string
  mediaOptions: () => Readonly<MediaNetworkOptions>
  loginStatus: () => Promise<LoginStatus>
  injectYoutubeCookies: (target: YoutubeCookieSession) => Promise<void>
  youtubeCertificate?: () => Promise<X509Certificate | undefined>
  adBlocker?: Pick<YouTubeAdBlocker, 'ensureLoaded' | 'shouldBlock' | 'setEnabled' | 'isEnabled'>
  stopBuffer?: (role: SourceRole) => Promise<void>
  createSession?: (partition: string) => Session
  allowDevTools?: boolean
}

export class YouTubeWebPlayerController {
  private ytSession: Session | null = null
  private sessionInitialized = false
  private certVerifyInstalled = false
  private customCaCert: X509Certificate | null = null
  private adBlockEnabled = true
  private proxyAuth: YouTubeProxyAuth | undefined
  private readonly approved = new Map<SourceRole, ApprovedSlot>()
  private readonly pendingAttachRoles: SourceRole[] = []
  private readonly guests = new Map<SourceRole, WebContents>()
  private readonly guestRoles = new WeakMap<WebContents, SourceRole>()
  private disposed = false
  private readonly onDownload = (event: { preventDefault(): void }) => event.preventDefault()

  constructor(private readonly options: YouTubeWebPlayerControllerOptions) {
    this.adBlockEnabled = this.options.adBlocker?.isEnabled() ?? true
  }

  getSession(): Session | null {
    return this.ytSession
  }

  setAdBlockEnabled(enabled: boolean): void {
    const next = Boolean(enabled)
    this.adBlockEnabled = next
    this.options.adBlocker?.setEnabled(next)
    for (const guest of this.guests.values()) {
      if (!guest.isDestroyed()) {
        try {
          guest.send(YOUTUBE_WEB_PLAYER_GUEST_CHANNEL, { type: 'set-adblock', enabled: next })
        } catch {
          // Ignore closing guests.
        }
      }
    }
  }

  isAdBlockEnabled(): boolean {
    return this.adBlockEnabled
  }

  private installCertificateVerifier(target: Session): void {
    if (this.certVerifyInstalled || typeof target.setCertificateVerifyProc !== 'function') return
    this.certVerifyInstalled = true
    target.setCertificateVerifyProc((request, callback) => {
      if (this.disposed) {
        callback(-3)
        return
      }
      if (request.verificationResult === 'net::OK') {
        callback(0)
        return
      }
      if (this.customCaCert && verifyYouTubeCustomCertificate(request, this.customCaCert)) {
        callback(0)
        return
      }
      callback(-3)
    })
  }

  private ensureSession(): Session {
    if (this.ytSession) return this.ytSession
    const created = (this.options.createSession ?? (partition => session.fromPartition(partition, { cache: true })))(YOUTUBE_WEB_PLAYER_PARTITION)
    this.ytSession = created
    if (!this.sessionInitialized) {
      this.sessionInitialized = true
      if (typeof created.getUserAgent === 'function' && typeof created.setUserAgent === 'function') {
        const cleanUa = sanitizeYouTubeUserAgent(created.getUserAgent())
        if (cleanUa) created.setUserAgent(cleanUa)
      }
      created.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      created.setPermissionCheckHandler(() => false)
      created.setDevicePermissionHandler?.(() => false)
      created.on('will-download', this.onDownload)
      void this.options.adBlocker?.ensureLoaded().catch(() => {})
      created.webRequest.onBeforeRequest((details, callback) => {
        const blockedByAdBlocker = this.adBlockEnabled && Boolean(this.options.adBlocker?.shouldBlock(details))
        callback({ cancel: this.disposed || isBlockedYouTubeSubresource(details.url) || blockedByAdBlocker })
      })
    }
    return created
  }

  async refreshProxy(): Promise<void> {
    if (this.disposed || !this.ytSession) return
    const resolved = youtubeProxyConfigFromMedia(this.options.mediaOptions())
    this.proxyAuth = resolved.auth
    await this.ytSession.setProxy(resolved.proxyConfig)
  }

  async syncCookies(): Promise<boolean> {
    if (this.disposed) return false
    const target = this.ensureSession()
    let loggedIn = false
    try {
      const status = await this.options.loginStatus()
      loggedIn = Boolean(status.youtube?.loggedIn)
    } catch {
      loggedIn = false
    }
    await target.clearStorageData({ storages: ['cookies'] }).catch(() => {})
    if (!loggedIn) return false
    let authCookiesApplied = 0
    const resilientTarget: YoutubeCookieSession = {
      cookies: {
        set: async details => {
          const normalized = normalizeElectronCookieDetails(details)
          try {
            await target.cookies.set(normalized)
            if (typeof normalized.name === 'string' && YOUTUBE_AUTH_COOKIE_NAMES.has(normalized.name)) {
              authCookiesApplied += 1
            }
          } catch {
            // Skip individual non-essential or prefix-incompatible cookies rather than aborting and wiping auth cookies.
          }
        },
      },
    }
    try {
      await this.options.injectYoutubeCookies(resilientTarget)
      return authCookiesApplied > 0
    } catch {
      if (authCookiesApplied > 0) return true
      await target.clearStorageData({ storages: ['cookies'] }).catch(() => {})
      return false
    }
  }

  async prepare(role: SourceRole, input: string): Promise<PrepareYouTubeWebPlayerResult> {
    if (this.disposed) throw new Error('YouTube 网页播放器服务已关闭')
    if (!isSourceRole(role)) throw new Error('播放通道无效')
    const target = parseYouTubeWebPlayerTarget(input)
    if (!target) throw new Error('请输入有效的 YouTube 直播或频道链接')

    const ytSession = this.ensureSession()
    await this.options.adBlocker?.ensureLoaded().catch(() => {})
    if (this.options.youtubeCertificate) {
      let cert: X509Certificate | undefined
      try {
        cert = await this.options.youtubeCertificate()
      } catch {
        throw new Error('无法加载 YouTube CA 证书，请在设置中重新选择后重启应用')
      }
      if (this.disposed) throw new Error('YouTube 网页播放器服务已关闭')
      if (cert) {
        this.customCaCert = cert
        this.installCertificateVerifier(ytSession)
      }
    }
    const resolved = youtubeProxyConfigFromMedia(this.options.mediaOptions())
    this.proxyAuth = resolved.auth
    await ytSession.setProxy(resolved.proxyConfig)
    const loggedIn = await this.syncCookies()
    if (this.disposed) throw new Error('YouTube 网页播放器服务已关闭')

    await this.options.stopBuffer?.(role).catch(() => {})

    const previousMuted = this.approved.get(role)?.muted ?? true
    this.approved.set(role, {
      url: target.url,
      ...(target.videoId ? { videoId: target.videoId } : {}),
      ...(target.channel ? { channel: target.channel } : {}),
      muted: previousMuted,
    })

    return {
      url: target.url,
      partition: YOUTUBE_WEB_PLAYER_PARTITION,
      loggedIn,
      ...(target.videoId ? { videoId: target.videoId } : {}),
      ...(target.channel ? { channel: target.channel } : {}),
    }
  }

  isApprovedUrl(rawUrl: string): boolean {
    const canonical = parseYouTubeUrl(rawUrl)
    if (!canonical) return false
    for (const slot of this.approved.values()) {
      if (slot.url === canonical) return true
    }
    return false
  }

  private resolveRoleForUrl(rawUrl: string): SourceRole | null {
    const canonical = parseYouTubeUrl(rawUrl)
    if (canonical) {
      for (const [role, slot] of this.approved.entries()) {
        if (slot.url === canonical) return role
      }
    }
    for (const [role] of this.approved.entries()) {
      if (!this.guests.has(role)) return role
    }
    return this.approved.keys().next().value ?? null
  }

  private matchApprovedRole(rawUrl: string): SourceRole | null {
    const canonical = parseYouTubeUrl(rawUrl)
    if (!canonical) return null
    for (const [role, slot] of this.approved.entries()) {
      if (slot.url === canonical) return role
    }
    return null
  }

  handleWillAttachWebview(
    event: { preventDefault(): void },
    webPreferences: Record<string, unknown>,
    params: Record<string, string>,
  ): void {
    if (this.disposed) {
      event.preventDefault()
      return
    }
    const matchedRole = this.matchApprovedRole(params.src ?? '')
    if (params.partition !== YOUTUBE_WEB_PLAYER_PARTITION || !matchedRole) {
      event.preventDefault()
      return
    }
    this.pendingAttachRoles.push(matchedRole)
    if (this.pendingAttachRoles.length > 8) this.pendingAttachRoles.shift()
    const ytSession = this.ensureSession()
    delete webPreferences.preloadURL
    webPreferences.preload = this.options.preloadPath
    webPreferences.session = ytSession
    webPreferences.nodeIntegration = false
    webPreferences.nodeIntegrationInSubFrames = false
    webPreferences.nodeIntegrationInWorker = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.webSecurity = true
    webPreferences.allowRunningInsecureContent = false
    webPreferences.navigateOnDragDrop = false
    webPreferences.spellcheck = false
    webPreferences.backgroundThrottling = false
    webPreferences.devTools = Boolean(this.options.allowDevTools)
    const prevArgs = Array.isArray(webPreferences.additionalArguments)
      ? webPreferences.additionalArguments.filter(
          (arg): arg is string => typeof arg === 'string' && !arg.startsWith('--fy1-yt-adblock='),
        )
      : []
    webPreferences.additionalArguments = [
      ...prevArgs,
      `--fy1-yt-adblock=${this.adBlockEnabled ? '1' : '0'}`,
    ]
  }

  attachGuestWebContents(guest: WebContents): void {
    if (this.disposed || guest.isDestroyed()) return
    const queuedRole = this.pendingAttachRoles.shift()
    const role = (queuedRole && this.approved.has(queuedRole) ? queuedRole : null) ?? this.resolveRoleForUrl(guest.getURL())
    if (role) {
      this.guests.set(role, guest)
      this.guestRoles.set(guest, role)
      const muted = this.approved.get(role)?.muted ?? true
      guest.setAudioMuted(muted)
    }

    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    guest.setIgnoreMenuShortcuts(true)
    guest.on('will-attach-webview', event => event.preventDefault())
    guest.on('will-prevent-unload', event => event.preventDefault())
    guest.on('will-navigate', (event, url) => {
      if (!isAllowedYouTubeGuestNavigation(url, true)) event.preventDefault()
    })
    guest.on('will-redirect', (event, url, _inPlace, isMainFrame) => {
      if (!isAllowedYouTubeGuestNavigation(url, isMainFrame)) event.preventDefault()
    })
    guest.on('will-frame-navigate', event => {
      if (!isAllowedYouTubeGuestNavigation(event.url, event.isMainFrame)) event.preventDefault()
    })
    guest.on('certificate-error', (event, _url, _error, _certificate, callback) => {
      event.preventDefault()
      callback(false)
    })
    guest.on('login', (event, _details, authInfo, callback) => {
      if (!authInfo.isProxy || !this.proxyAuth) return
      if (authInfo.host.toLowerCase() === this.proxyAuth.host && authInfo.port === this.proxyAuth.port) {
        event.preventDefault()
        callback(this.proxyAuth.username, this.proxyAuth.password)
      }
    })

    const applyTheaterCss = () => {
      if (guest.isDestroyed()) return
      void guest.insertCSS(YOUTUBE_THEATER_CSS).catch(() => {})
    }
    guest.on('dom-ready', applyTheaterCss)
    guest.on('did-navigate-in-page', applyTheaterCss)
    guest.once('destroyed', () => {
      const ownedRole = this.guestRoles.get(guest)
      if (ownedRole && this.guests.get(ownedRole) === guest) {
        this.guests.delete(ownedRole)
      }
    })
  }

  setMuted(role: SourceRole, muted: boolean): void {
    const slot = this.approved.get(role)
    if (slot) slot.muted = muted
    const guest = this.guests.get(role)
    if (guest && !guest.isDestroyed()) {
      guest.setAudioMuted(muted)
    }
  }

  async captureFrame(role: SourceRole, maxWidth = 3840): Promise<{ dataUrl: string; width: number; height: number }> {
    const guest = this.guests.get(role)
    if (!guest || guest.isDestroyed()) {
      throw new Error('YouTube 网页播放器尚未就绪')
    }
    const clampedWidth = Math.max(160, Math.min(3840, Math.floor(Number.isFinite(maxWidth) ? maxWidth : 3840)))
    let image = await guest.capturePage()
    if (image.isEmpty()) throw new Error('当前视频帧不可用')
    const size = image.getSize()
    if (size.width > clampedWidth && size.width > 0) {
      const targetHeight = Math.max(1, Math.round((size.height * clampedWidth) / size.width))
      image = image.resize({ width: clampedWidth, height: targetHeight, quality: 'good' })
    }
    const finalSize = image.getSize()
    return {
      dataUrl: image.toDataURL(),
      width: finalSize.width,
      height: finalSize.height,
    }
  }

  async stop(role: SourceRole): Promise<void> {
    this.approved.delete(role)
    this.guests.delete(role)
    for (let i = this.pendingAttachRoles.length - 1; i >= 0; i -= 1) {
      if (this.pendingAttachRoles[i] === role) this.pendingAttachRoles.splice(i, 1)
    }
  }

  async reset(): Promise<void> {
    this.approved.clear()
    this.pendingAttachRoles.length = 0
    this.guests.clear()
    if (this.ytSession) {
      await this.ytSession.closeAllConnections().catch(() => {})
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.approved.clear()
    this.pendingAttachRoles.length = 0
    this.guests.clear()
    this.proxyAuth = undefined
    this.customCaCert = null
    this.certVerifyInstalled = false
    if (this.ytSession) {
      try { this.ytSession.removeListener('will-download', this.onDownload) } catch { /* ignore */ }
      try { this.ytSession.webRequest.onBeforeRequest(null) } catch { /* ignore */ }
      try { this.ytSession.setCertificateVerifyProc?.(null as never) } catch { /* ignore */ }
      await this.ytSession.closeAllConnections().catch(() => {})
      await Promise.allSettled([
        this.ytSession.clearStorageData(),
        this.ytSession.clearCache(),
      ])
      this.ytSession = null
    }
  }
}

export function installYouTubeWebPlayerIpc(
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>,
  getPlayerContents: () => WebContents | null,
  controller: Pick<YouTubeWebPlayerController, 'prepare' | 'stop' | 'setMuted' | 'captureFrame' | 'setAdBlockEnabled'>,
  isAuthorizedPlayer?: (senderId: number) => boolean,
): () => void {
  let disposed = false
  const denied = () => ({ ok: false as const, code: 'forbidden', message: '仅允许播放主窗口控制 YouTube 网页播放器' })
  const invalid = () => ({ ok: false as const, code: 'invalid-arguments', message: 'YouTube 网页播放器参数无效' })

  const verifyCaller = (event: IpcMainInvokeEvent): boolean => {
    if (disposed) return false
    const player = getPlayerContents()
    if (!player || !trustedSender(event, player)) return false
    if (isAuthorizedPlayer && !isAuthorizedPlayer(event.sender.id)) return false
    return true
  }

  ipc.handle(YOUTUBE_WEB_PLAYER_IPC_CHANNEL, async (event, method: unknown, args: unknown) => {
    if (!verifyCaller(event)) return denied()
    const payload = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : null
    if (!payload) return invalid()

    try {
      if (method === 'setYouTubeWebAdBlock') {
        if (typeof payload.enabled !== 'boolean') return invalid()
        controller.setAdBlockEnabled(payload.enabled)
        return { ok: true as const, value: { ok: true as const } }
      }
      if (!isSourceRole(payload.role)) return invalid()
      if (method === 'prepareYouTubeWebPlayer') {
        if (typeof payload.input !== 'string' || !payload.input.trim() || payload.input.length > 2048) return invalid()
        const value = await controller.prepare(payload.role, payload.input)
        return verifyCaller(event) ? { ok: true as const, value } : denied()
      }
      if (method === 'stopYouTubeWebPlayer') {
        await controller.stop(payload.role)
        return verifyCaller(event) ? { ok: true as const, value: { ok: true as const } } : denied()
      }
      if (method === 'setYouTubeWebMuted') {
        if (typeof payload.muted !== 'boolean') return invalid()
        controller.setMuted(payload.role, payload.muted)
        return { ok: true as const, value: { ok: true as const } }
      }
      if (method === 'captureYouTubeWebFrame') {
        const maxWidth = payload.maxWidth
        if (maxWidth !== undefined && (typeof maxWidth !== 'number' || !Number.isInteger(maxWidth) || maxWidth < 160 || maxWidth > 3840)) {
          return invalid()
        }
        const value = await controller.captureFrame(payload.role, maxWidth)
        return verifyCaller(event) ? { ok: true as const, value } : denied()
      }
      return invalid()
    } catch (error) {
      return {
        ok: false as const,
        code: 'youtube-web-player-failed',
        message: error instanceof Error && error.message ? error.message : 'YouTube 网页播放器操作失败',
      }
    }
  })

  return () => {
    disposed = true
    ipc.removeHandler(YOUTUBE_WEB_PLAYER_IPC_CHANNEL)
  }
}
