import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { YOUTUBE_WEB_PLAYER_PARTITION } from '../../electron/youtubeWebPlayerContracts'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { CastButton } from './CastButton'
import { Intake } from './Intake'
import { cloneVisualSubtree, snapshotVisualToCanvas } from './motion'
import { PipButton } from './PipButton'
import { QualityMenu } from './QualityMenu'
import { useSecondaryPopout } from './SecondaryPopout'
import { SettingsSheet } from './SettingsSheet'
import { LiveSearchSheet } from './search/LiveSearchSheet'
import { SourceLoaderProvider } from './sources'
import { Studio } from './Studio'
import { CaptureControls } from './capture/Capture'

const sessions: Session[] = []

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

function makeYouTubeWebDescriptor(role: 'official' | 'commentary' = 'official') {
  return {
    kind: 'youtube-web' as const,
    url: 'https://www.youtube.com/watch?v=abcdefghijk',
    input: 'https://www.youtube.com/watch?v=abcdefghijk',
    label: 'YouTube 直播',
    loop: false,
    viaProxy: false,
    platform: 'youtube' as const,
    youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    sourceChannel: role === 'official' ? 'esl_cs' : 'commentator',
  }
}

beforeEach(() => {
  window.localStorage.clear()
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'loginStatus') {
        return {
          ok: true,
          value: {
            douyu: { loggedIn: false },
            youtube: { loggedIn: false },
            twitch: { loggedIn: false },
            bilibili: { loggedIn: false },
            huya: { loggedIn: false },
            douyin: { loggedIn: false },
          },
        }
      }
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed' } }
      if (method === 'openEnhancedPip') return { ok: true, value: { phase: 'opening' } }
      if (method === 'getCastState' || method === 'scanCastDevices') {
        return {
          ok: true,
          value: {
            phase: 'idle',
            interfaces: [{ name: 'Wi-Fi', address: '192.168.1.20', netmask: '255.255.255.0', cidr: '192.168.1.20/24', isVirtual: false, priority: 1 }],
            selectedInterface: '192.168.1.20',
            scanning: false,
            devices: [],
            activeDevice: null,
            videoRole: 'official',
            audioRole: 'commentary',
            format: 'hls',
            endpoints: null,
            compatibility: null,
            stats: { activeClients: 0, connectedAddresses: [], totalRequests: 0, lastClientAddress: null, lastClientAt: null },
            syncStatus: { pcAheadSeconds: null, castEdgeLagSeconds: null, clientState: null, updatedAt: null },
            noClientWarning: false,
            notice: null,
            error: null,
          },
        }
      }
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } }
      if (method === 'getCaptureState') return { ok: true, value: { settings: { version: 1, enabled: true }, recordings: [] } }
      if (method === 'savePlaybackScreenshot') return { ok: true, value: { status: 'saved', path: 'C:/shot.png' } }
      if (method === 'stopYouTubeWebPlayer' || method === 'setYouTubeWebMuted') return { ok: true, value: { ok: true } }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('YouTube Official Web Player Studio UI (WP-4)', () => {
  it('loads YouTube via prepareYouTubeWebPlayer in auto mode without blocking signed-out viewers, and falls back to native on failure', async () => {
    const session = makeSession()
    const loadSource = vi.spyOn(session, 'loadSource').mockResolvedValue(undefined)
    const prepare = vi.spyOn(apiClient, 'prepareYouTubeWebPlayer').mockResolvedValue({
      ok: true,
      value: {
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        partition: YOUTUBE_WEB_PLAYER_PARTITION,
        loggedIn: false,
        videoId: 'abcdefghijk',
      },
    })
    const resolve = vi.spyOn(apiClient, 'resolve')

    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(prepare).toHaveBeenCalledWith('official', 'https://www.youtube.com/watch?v=abcdefghijk'))
    await waitFor(() => expect(loadSource).toHaveBeenCalledWith('official', expect.objectContaining({
      kind: 'youtube-web',
      url: 'https://www.youtube.com/watch?v=abcdefghijk',
      platform: 'youtube',
      youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    })))
    expect(resolve).not.toHaveBeenCalled()

    // Now test auto fallback when prepareYouTubeWebPlayer fails.
    prepare.mockResolvedValueOnce({ ok: false, code: 'unavailable', message: 'webview 不可用' })
    const noticeSpy = vi.spyOn(session, 'notice')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=zzzzzzzzzzz' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(noticeSpy).toHaveBeenCalledWith('info', expect.stringContaining('已自动切换为原生缓冲模式')))
    expect(await screen.findByText(/观看 YouTube 直播需要先登录 YouTube 账号/)).toBeInTheDocument()
  })

  it('keeps a single persistent <webview> mounted inside .youtube-webview-layer across role swaps and toggles interactive mode', async () => {
    const session = makeSession()
    const attachSpy = vi.spyOn(session.engine, 'attachWebviewElement')
    await session.loadSource('official', makeYouTubeWebDescriptor('official'))
    await session.loadSource('commentary', {
      kind: 'test',
      url: '/test-sources/commentary.mp4',
      input: 'commentary',
      label: '解说',
      loop: true,
      viaProxy: false,
      platform: 'test',
    })
    session.flush()

    const { container } = render(
      <SessionProvider session={session}>
        <Studio />
      </SessionProvider>,
    )

    const layer = container.querySelector('.youtube-webview-layer')
    expect(layer).not.toBeNull()
    const slot = layer!.querySelector('.youtube-webview-slot[data-role="official"]')
    const webview = slot?.querySelector('webview')
    expect(webview).not.toBeNull()
    expect(webview?.getAttribute('partition')).toBe(YOUTUBE_WEB_PLAYER_PARTITION)
    expect(webview?.getAttribute('src')).toBe('https://www.youtube.com/watch?v=abcdefghijk')
    expect(webview?.hasAttribute('nodeintegration')).toBe(false)
    expect(webview?.hasAttribute('allowpopups')).toBe(false)
    expect(slot?.getAttribute('data-placement')).toBe('main')
    expect(attachSpy).toHaveBeenCalledWith('official', webview)

    // Swap roles: exact same <webview> DOM element stays inside .youtube-webview-layer (never remounted/moved).
    act(() => {
      session.swapRoles()
      session.flush()
    })

    const slotAfterSwap = layer!.querySelector('.youtube-webview-slot[data-role="official"]')
    const webviewAfterSwap = slotAfterSwap?.querySelector('webview')
    expect(webviewAfterSwap).toBe(webview)
    expect(slotAfterSwap?.getAttribute('data-placement')).toBe('pip')
    expect(container.querySelector('.theater')?.getAttribute('data-pip-web-player')).toBe('true')

    // Interactive toggle enables pointer-events and Escape exits cleanly.
    const interactBtn = screen.getByRole('button', { name: '网页交互' })
    fireEvent.click(interactBtn)
    expect(slotAfterSwap?.getAttribute('data-interactive')).toBe('true')
    expect(screen.getByRole('button', { name: '退出网页交互' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(slotAfterSwap?.hasAttribute('data-interactive')).toBe(false)
  })

  it('exposes YouTube 播放模式 3-way Segmented in Settings -> 网络 and status note in 账号 -> YouTube', async () => {
    const session = makeSession()
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({
      ok: true,
      value: {
        domesticRouting: 'direct',
        systemProxy: { type: 'direct' },
        media: {
          routing: 'platform',
          proxyUrl: '',
          youtubeProxyUrl: '',
          twitchProxyUrl: '',
          twitchDirectSegments: false,
          youtubePreferLowBitrate: false,
          lowLatencyLocalBuffer: false,
          fallbackDirect: false,
          verifyTls: true,
          verifyProxyTls: true,
          allowPrivate: false,
          maxRedirects: 5,
          requestTimeoutMs: 15000,
          startupTimeoutMs: 15000,
          stallTimeoutMs: 15000,
          reconnectAttempts: 3,
          maxExtraStreams: 4,
          sourceRules: [],
        },
      },
    })

    render(
      <SessionProvider session={session}>
        <SettingsSheet
          target={{ section: 'general', general: 'network' }}
          room={null}
          onClose={() => {}}
          onWatch={() => {}}
          onFill={() => {}}
        />
      </SessionProvider>,
    )

    const group = await screen.findByRole('radiogroup', { name: 'YouTube 播放模式' })
    expect(within(group).getByRole('radio', { name: '自动（优先官网）' })).toBeChecked()
    fireEvent.click(within(group).getByRole('radio', { name: '原生缓冲' }))
    expect(session.settings.youtubePlaybackMode).toBe('native')
    fireEvent.click(within(group).getByRole('radio', { name: '官网播放器' }))
    expect(session.settings.youtubePlaybackMode).toBe('browser')

    // Switch to 账号 -> YouTube and verify concise status note.
    fireEvent.click(screen.getByRole('tab', { name: '账号' }))
    fireEvent.click(screen.getByRole('tab', { name: 'YouTube' }))
    expect(await screen.findByText(/公开直播无需登录即可观看/)).toBeInTheDocument()
  })

  it('renders [网页播放器 | 原生缓冲] quick toggle and web quality options in QualityMenu', async () => {
    const session = makeSession()
    const switchSpy = vi.spyOn(session, 'switchYouTubePlaybackMode').mockResolvedValue(true)
    const setLevelSpy = vi.spyOn(session.engine, 'setLevel')
    await session.loadSource('official', makeYouTubeWebDescriptor('official'))

    // Simulate webview reporting available qualities via engine state snapshot.
    const stateSpy = vi.spyOn(session.engine, 'getState').mockReturnValue({
      ...session.engine.getState(),
      official: {
        ...session.engine.getState().official,
        status: 'ready',
        level: 0,
        autoLevel: 0,
        quality: [
          { level: -1, label: '自动' },
          { level: 0, label: '2160p60' },
          { level: 1, label: '1440p60' },
          { level: 2, label: '1080p60' },
        ],
      },
    })
    session.flush()

    render(
      <SessionProvider session={session}>
        <div className="studio">
          <QualityMenu />
        </div>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
    const modeGroup = within(dialog).getByRole('radiogroup', { name: '画面 YouTube 播放模式' })
    expect(within(modeGroup).getByRole('radio', { name: '网页播放器' })).toBeChecked()

    const items = within(dialog).getAllByRole('menuitemradio').map((el) => el.textContent)
    expect(items).toEqual(['2160p60', '1440p60', '1080p60', '自动'])

    fireEvent.click(within(dialog).getByRole('menuitemradio', { name: '1440p60' }))
    expect(setLevelSpy).toHaveBeenCalledWith('official', 1)

    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const modeGroup2 = within(screen.getByRole('dialog', { name: '画面清晰度' })).getByRole('radiogroup', { name: '画面 YouTube 播放模式' })
    fireEvent.click(within(modeGroup2).getByRole('radio', { name: '原生缓冲' }))
    await waitFor(() => expect(switchSpy).toHaveBeenCalledWith('official', 'native'))
    stateSpy.mockRestore()
  })

  it('guards CastButton and PipButton for youtube-web roles with 1-click native switch', async () => {
    const session = makeSession()
    const switchSpy = vi.spyOn(session, 'switchYouTubePlaybackMode').mockResolvedValue(true)
    await session.loadSource('official', makeYouTubeWebDescriptor('official'))
    session.flush()

    render(
      <SessionProvider session={session}>
        <CastButton />
        <PipButton />
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '局域网投屏' }))
    expect(await screen.findByText(/局域网投屏需要原生缓冲模式/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '一键切换为原生缓冲模式' }))
    await waitFor(() => expect(switchSpy).toHaveBeenCalledWith('official', 'native'))

    switchSpy.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '画中画' }))
    expect(screen.getByText(/画中画需使用原生缓冲模式/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /增强画中画/ }))
    expect(screen.getByRole('alert')).toHaveTextContent(/暂不支持增强画中画/)
    fireEvent.click(screen.getByRole('button', { name: '切换为原生缓冲' }))
    await waitFor(() => expect(switchSpy).toHaveBeenCalledWith('official', 'native'))
  })

  it('shows informative hint and 1-click native switch in SecondaryPopout when secondary is youtube-web', async () => {
    const session = makeSession()
    const switchSpy = vi.spyOn(session, 'switchYouTubePlaybackMode').mockResolvedValue(true)
    await session.loadSource('commentary', makeYouTubeWebDescriptor('commentary'))
    session.flush()

    const popDoc = document.implementation.createHTMLDocument('popout')
    const fakeChild = {
      closed: false,
      document: popDoc,
      location: { pathname: '/secondary-preview' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    } as unknown as Window
    vi.spyOn(window, 'open').mockReturnValue(fakeChild)

    function Harness() {
      const popout = useSecondaryPopout({
        role: 'commentary',
        label: 'YouTube 直播',
        empty: false,
        onSwap: () => {},
        onDockBack: () => {},
      })
      return (
        <>
          <button type="button" onClick={() => popout.openPopout()}>open-popout</button>
          {popout.portal}
        </>
      )
    }

    render(
      <SessionProvider session={session}>
        <Harness />
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'open-popout' }))
    await waitFor(() => expect(popDoc.body.textContent).toContain('当前副画面为 YouTube 官网播放器'))
    const switchBtn = Array.from(popDoc.querySelectorAll('button')).find((b) => b.textContent?.includes('切换为原生缓冲'))
    expect(switchBtn).toBeDefined()
    act(() => {
      switchBtn!.click()
    })
    await waitFor(() => expect(switchSpy).toHaveBeenCalledWith('commentary', 'native'))
  })

  it('routes CaptureControls screenshot through session.engine.captureFrameAsync when mainRole is youtube-web', async () => {
    const session = makeSession()
    await session.loadSource('official', makeYouTubeWebDescriptor('official'))
    session.flush()
    const captureSpy = vi.spyOn(session.engine, 'captureFrameAsync').mockResolvedValue('data:image/png;base64,WEBFRAME')

    render(
      <SessionProvider session={session}>
        <CaptureControls source={() => session.engine.element('official')} />
      </SessionProvider>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '截图' }))
    await waitFor(() => expect(captureSpy).toHaveBeenCalledWith('official', undefined))
    await waitFor(() => expect(window.streamSyncer!.invoke).toHaveBeenCalledWith('savePlaybackScreenshot', {
      png: 'data:image/png;base64,WEBFRAME',
    }))
  })

  it('skips ghost canvas snapshots for youtube-web roles and strips <webview> from exit ghost clones in motion.ts', () => {
    const video = document.createElement('video')
    Object.defineProperties(video, {
      readyState: { configurable: true, value: 4 },
      videoWidth: { configurable: true, value: 1280 },
      videoHeight: { configurable: true, value: 720 },
    })
    expect(snapshotVisualToCanvas(video, 320, 180, undefined, { isWebPlayer: true })).toBeNull()

    const host = document.createElement('div')
    host.setAttribute('data-pip-web-player', 'true')
    host.appendChild(video)
    expect(snapshotVisualToCanvas(video, 320, 180)).toBeNull()

    const wrapper = document.createElement('div')
    wrapper.appendChild(document.createElement('webview'))
    wrapper.appendChild(document.createElement('span'))
    const { clone } = cloneVisualSubtree(wrapper)
    expect(clone.querySelector('webview')).toBeNull()
    expect(clone.querySelector('span')).not.toBeNull()
  })

  it('keeps the exact same <webview> mounted when moving a secondary youtube-web stream into v0.9.0 split-screen', async () => {
    const session = makeSession()
    await session.loadSource('official', makeYouTubeWebDescriptor('official'))
    await session.loadSource('commentary', {
      kind: 'test',
      url: '/test-sources/commentary.mp4',
      input: 'commentary',
      label: '解说',
      loop: true,
      viaProxy: false,
      platform: 'test',
    })
    act(() => {
      session.swapRoles()
      session.flush()
    })

    const { container } = render(
      <SessionProvider session={session}>
        <Studio />
      </SessionProvider>,
    )

    const layer = container.querySelector('.youtube-webview-layer')!
    const slotBefore = layer.querySelector('.youtube-webview-slot[data-role="official"]')
    const webviewBefore = slotBefore?.querySelector('webview')
    expect(webviewBefore).not.toBeNull()
    expect(slotBefore?.getAttribute('data-placement')).toBe('pip')
    expect(container.querySelector('.theater')?.getAttribute('data-pip-web-player')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: '并入分屏' }))

    await waitFor(() => {
      expect(layer.querySelector('.youtube-webview-slot[data-role="official"]')?.getAttribute('data-placement')).toBe('split')
    })
    expect(layer.querySelector('.youtube-webview-slot[data-role="official"] webview')).toBe(webviewBefore)
    expect(container.querySelector('.theater')?.getAttribute('data-secondary-split-web-player')).toBe('true')
    expect(container.querySelector('.theater')?.hasAttribute('data-pip-web-player')).toBe(false)
  })

  it('routes LiveSearchSheet YouTube picks through loadInput() into youtube-web mode', async () => {
    const session = makeSession()
    const loadSource = vi.spyOn(session, 'loadSource').mockResolvedValue(undefined)
    const prepare = vi.spyOn(apiClient, 'prepareYouTubeWebPlayer').mockResolvedValue({
      ok: true,
      value: {
        url: 'https://www.youtube.com/watch?v=live1234567',
        partition: YOUTUBE_WEB_PLAYER_PARTITION,
        loggedIn: false,
        videoId: 'live1234567',
      },
    })
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'searchLiveRooms') {
        return {
          ok: true,
          value: {
            query: 'PGL',
            searchedAt: Date.now(),
            items: [
              {
                id: 'youtube:live1234567',
                platform: 'youtube',
                roomId: 'live1234567',
                displayRoom: '@PGL',
                url: 'https://www.youtube.com/watch?v=live1234567',
                nickname: 'PGL',
                title: 'PGL Major Official Stream',
                category: 'CS2',
                status: 'live',
                viewerCount: 120000,
                viewerText: '12万',
                coverUrl: null,
                avatarUrl: null,
                relevanceRank: 0,
              },
            ],
            platforms: [{ platform: 'youtube', ok: true, count: 1 }],
          },
        } as never
      }
      return { ok: true, value: {} } as never
    })

    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <LiveSearchSheet targetRole="official" onClose={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'PGL' } })
    fireEvent.submit(input.closest('form')!)

    const watchBtn = await screen.findByRole('button', { name: '载入画面' })
    fireEvent.click(watchBtn)

    await waitFor(() => expect(prepare).toHaveBeenCalledWith('official', 'https://www.youtube.com/watch?v=live1234567'))
    await waitFor(() => expect(loadSource).toHaveBeenCalledWith('official', expect.objectContaining({
      kind: 'youtube-web',
      url: 'https://www.youtube.com/watch?v=live1234567',
      platform: 'youtube',
      youtubeWebPartition: YOUTUBE_WEB_PLAYER_PARTITION,
    })))
  })

  it('keeps main youtube-web slot at placement="main" (not parked) while Intake is blocking in single-window mode', async () => {
    const session = makeSession()
    const prepare = vi.spyOn(apiClient, 'prepareYouTubeWebPlayer').mockResolvedValue({
      ok: true,
      value: {
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        partition: YOUTUBE_WEB_PLAYER_PARTITION,
        loggedIn: false,
        videoId: 'abcdefghijk',
      },
    })

    const { container } = render(
      <SessionProvider session={session}>
        <Studio />
      </SessionProvider>,
    )

    // Fresh single-window mount opens Intake automatically (`data-intake="open"`).
    await waitFor(() => expect(container.querySelector('.studio')?.getAttribute('data-intake')).toBe('open'))

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(prepare).toHaveBeenCalledWith('official', 'https://www.youtube.com/watch?v=abcdefghijk'))
    await waitFor(() => {
      const slot = container.querySelector('.youtube-webview-layer .youtube-webview-slot[data-role="official"]')
      expect(slot).not.toBeNull()
      expect(slot?.getAttribute('data-placement')).toBe('main')
      expect(slot?.hasAttribute('data-interactive')).toBe(false)
    })
    // Intake is still open while loading — slot must not shrink to parked.
    expect(container.querySelector('.studio')?.getAttribute('data-intake')).toBe('open')
  })

  it('falls back to native buffer in auto mode when youtube-web stays loading past finishAttachment timeout', async () => {
    vi.useFakeTimers()
    try {
      const session = makeSession()
      vi.spyOn(apiClient, 'prepareYouTubeWebPlayer').mockResolvedValue({
        ok: true,
        value: {
          url: 'https://www.youtube.com/watch?v=stuck123456',
          partition: YOUTUBE_WEB_PLAYER_PARTITION,
          loggedIn: true,
          videoId: 'stuck123456',
        },
      })
      const emptyLogin = { loggedIn: false, expiresAt: null, hasSessionCookies: false, cookieCount: 0, authKeysPresent: [] as string[] }
      vi.spyOn(apiClient, 'loginStatus').mockResolvedValue({
        ok: true,
        value: {
          douyu: emptyLogin,
          youtube: { loggedIn: true, expiresAt: null, hasSessionCookies: true, cookieCount: 4, authKeysPresent: ['SAPISID'] },
          twitch: emptyLogin,
          bilibili: emptyLogin,
          huya: emptyLogin,
          douyin: emptyLogin,
        },
      })
      const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
        ok: false,
        code: 'offline',
        message: 'native fallback reached',
      })
      const stopSpy = vi.spyOn(apiClient, 'stopYouTubeWebPlayer').mockResolvedValue({ ok: true, value: { ok: true } })
      const noticeSpy = vi.spyOn(session, 'notice')

      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <Intake onClose={() => {}} onSchedule={() => {}} />
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
      const field = screen.getByLabelText('直播间链接')
      fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=stuck123456' } })
      fireEvent.submit(field.closest('form')!)

      // Flush prepareYouTubeWebPlayer + session.loadSource microtasks so role enters status='loading'.
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(session.engine.getState().official.descriptor?.kind).toBe('youtube-web')
      expect(session.engine.getState().official.status).toBe('loading')
      expect(resolveSpy).not.toHaveBeenCalled()

      // Advance past finishAttachment's 15s wait while youtube-web never reached 'ready'.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_100)
      })

      expect(stopSpy).toHaveBeenCalledWith('official')
      expect(noticeSpy).toHaveBeenCalledWith('info', expect.stringContaining('已自动切换为原生缓冲模式'))
      expect(resolveSpy).toHaveBeenCalledTimes(1)
      expect(resolveSpy.mock.calls[0]?.slice(0, 3)).toEqual([
        'https://www.youtube.com/watch?v=stuck123456',
        'youtube',
        'official',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces YouTube login prompt when youtube-web reports login-required instead of falling back', async () => {
    const session = makeSession()
    vi.spyOn(apiClient, 'prepareYouTubeWebPlayer').mockResolvedValue({
      ok: true,
      value: {
        url: 'https://www.youtube.com/watch?v=auth1234567',
        partition: YOUTUBE_WEB_PLAYER_PARTITION,
        loggedIn: false,
        videoId: 'auth1234567',
      },
    })
    const resolveSpy = vi.spyOn(apiClient, 'resolve')

    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider>
          <Intake onClose={() => {}} onSchedule={() => {}} />
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=auth1234567' } })
    fireEvent.submit(field.closest('form')!)

    await waitFor(() => expect(session.engine.getState().official.descriptor?.kind).toBe('youtube-web'))

    // Simulate guest preload emitting a fatal login-required error via the bound webview attachment.
    act(() => {
      const runtime = (session.engine as unknown as {
        runtime: Map<string, { webAttachment?: { handleGuestMessage: (msg: unknown) => void } }>
      }).runtime.get('official')
      runtime?.webAttachment?.handleGuestMessage({
        type: 'error',
        fatal: true,
        code: 'login-required',
        message: 'Sign in to confirm you’re not a bot',
      })
      session.flush()
    })

    expect(await screen.findByText(/Sign in to confirm you’re not a bot/)).toBeInTheDocument()
    expect(resolveSpy).not.toHaveBeenCalled()
  })
})
