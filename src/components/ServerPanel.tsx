import { lazy, Suspense, useState, useEffect, useLayoutEffect, useRef, useCallback, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import Terminal from './Terminal'
import type { UpdateStatus } from './panels/UpdatePanel'
import UploadPanel, { type UploadHandle } from './UploadPanel'
import type { TerminalHandle } from './Terminal'
import { parseConnectionHost } from './terminal/terminalActions'
import type { TerminalConnectionState, TerminalDimensions } from './terminal/types'
import FileBrowser, { type FileBrowserHandle } from './FileBrowser'
import { NAV_GROUPS, isPanelSection, supportsSection, type PanelSection, type RemoteShell } from './navigation'

const Dashboard = lazy(() => import('./panels/Dashboard'))
const NginxPanel = lazy(() => import('./panels/NginxPanel'))
const SitesPanel = lazy(() => import('./panels/SitesPanel'))
const SslPanel = lazy(() => import('./panels/SslPanel'))
const MonitorPanel = lazy(() => import('./panels/MonitorPanel'))
const WindowsServices = lazy(() => import('./panels/WindowsServices'))
const FirewallPanel = lazy(() => import('./panels/FirewallPanel'))
const PortPanel = lazy(() => import('./panels/PortPanel'))
const SoftwareRepo = lazy(() => import('./panels/SoftwareRepo'))
const ServerSettingsPanel = lazy(() => import('./panels/ServerSettingsPanel'))
const UpdatePanel = lazy(() => import('./panels/UpdatePanel'))
const SiteLogsPanel = lazy(() => import('./panels/SiteLogsPanel'))
const BbrPanel = lazy(() => import('./panels/BbrPanel'))
const DatabasePanel = lazy(() => import('./panels/DatabasePanel'))
const RedisPanel = lazy(() => import('./panels/RedisPanel'))
const DockerPanel = lazy(() => import('./panels/DockerPanel'))
const TunnelPanel = lazy(() => import('./panels/TunnelPanel'))

export type { PanelSection }

const pageOrder = NAV_GROUPS.flatMap(group => group.items.map(item => item.key))
const retained: PanelSection[] = ['dashboard', 'monitor', 'files', 'sites', 'software', 'update']

interface AppSettings {
  auto_reconnect: boolean
  reconnect_interval: number
  max_reconnect_attempts: number
  close_tab_on_disconnect: boolean
  cache_ttl_hours: number
  cache_max_files: number
  cache_enabled: boolean
  command_timeout_minutes: number
  upload_workers: number
  theme: string
}

interface ServerPanelProps {
  sessionId: string | null
  shell?: RemoteShell
  connHost?: string
  connUsername?: string
  // ponytail：当前面板由 App 统一控制，导航栏位于全局侧边栏
  section: PanelSection
  onNavigate: (section: PanelSection) => void
  termRef?: Ref<TerminalHandle>
  onPendingChange?: (kind: string, busy: boolean) => void
  updateStatus?: UpdateStatus
  onUpdate?: () => void
  appSettings?: AppSettings
  onToggleAutoReconnect?: () => void
  onUpdateSettings?: (settings: Partial<AppSettings>) => Promise<void>
  isSessionActive?: boolean
  connectionState?: TerminalConnectionState
  onReconnect?: () => void
  onCancelReconnect?: () => void
  onCloseSession?: () => void
  onNewSession?: () => void
  onDuplicateSession?: () => void
  onCloseOtherSessions?: () => void
  onNextSession?: () => void
  onPreviousSession?: () => void
  onEditConnection?: () => void
  onTerminalDimensionsChange?: (dimensions: TerminalDimensions) => void
  onTerminalBackgroundOutput?: () => void
}

export default function ServerPanel({ sessionId, shell = 'posix', connHost, connUsername, section, onNavigate, termRef, onPendingChange, updateStatus, onUpdate, appSettings, onToggleAutoReconnect, onUpdateSettings, isSessionActive = true, connectionState, onReconnect, onCancelReconnect, onCloseSession, onNewSession, onDuplicateSession, onCloseOtherSessions, onNextSession, onPreviousSession, onEditConnection, onTerminalDimensionsChange, onTerminalBackgroundOutput }: ServerPanelProps) {
  const { t } = useTranslation()
  const loading = <div className="workspace-loading" role="status">{t('common.loading')}</div>
  const terminalHandleRef = useRef<TerminalHandle | null>(null)
  const setTerminalHandle = useCallback((handle: TerminalHandle | null) => {
    terminalHandleRef.current = handle
    if (typeof termRef === 'function') termRef(handle)
    else if (termRef) termRef.current = handle
  }, [termRef])
  const isWindows = shell !== 'posix'
  const activeSection: PanelSection = supportsSection(section, shell) ? section : 'dashboard'
  const isConnected = !connectionState || connectionState.kind === 'connected'
  const isTerminalActive = isSessionActive && activeSection === 'terminal'
  const [mountedSections, setMountedSections] = useState<Set<PanelSection>>(() => new Set(['terminal', activeSection]))
  const [jumpToPath, setJumpToPath] = useState<string | null>(null)
  const cdHereRef = useRef<string | null>(null)
  const fileBrowserRef = useRef<FileBrowserHandle | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const [started, setStarted] = useState(Boolean(sessionId))
  const positions = useRef(new Map<PanelSection, number>())
  const previousSection = useRef(activeSection)

  useEffect(() => {
    if (sessionId) setStarted(true)
  }, [sessionId])

  useLayoutEffect(() => {
    const page = pageRef.current
    const previous = previousSection.current
    previousSection.current = activeSection
    if (!page || !isSessionActive) return
    if (retained.includes(activeSection)) page.scrollTop = positions.current.get(activeSection) ?? 0
    if (!page.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const direction = pageOrder.indexOf(previous) > pageOrder.indexOf(activeSection) ? -1 : 1
    const animation = page.animate([
      { opacity: .28, transform: `translateY(${direction * 16}px) scale(.992)` },
      { opacity: 1, transform: 'translateY(0) scale(1)' },
    ], { duration: 245, easing: 'cubic-bezier(.16, 1, .3, 1)' })
    return () => animation.cancel()
  }, [activeSection, isSessionActive])

  // 懒挂载：首次访问某个面板后保持挂载，切换时保留状态
  useEffect(() => {
    if (retained.includes(activeSection)) {
      setMountedSections(previous => previous.has(activeSection) ? previous : new Set(previous).add(activeSection))
    }
  }, [activeSection])

  const isMounted = (key: PanelSection) => supportsSection(key, shell) && (activeSection === key || mountedSections.has(key))
  const pages = retained.filter(isMounted)
  if (activeSection !== 'terminal' && !retained.includes(activeSection)) pages.push(activeSection)
  const setActiveSection = onNavigate

  const handleNavigate = (target: string) => {
    if (isPanelSection(target)) setActiveSection(target)
  }

  // ponytail：移除连接后自动切换到终端的逻辑，让用户自行选择目标面板

  // FileBrowser 使用 jumpToPath 后将其清空
  useEffect(() => {
    if (jumpToPath && activeSection === 'files') {
      const timer = setTimeout(() => setJumpToPath(null), 100)
      return () => clearTimeout(timer)
    }
  }, [jumpToPath, activeSection]) // eslint-disable-line

  // 处理来自 FileBrowser 的 cd-here
  useEffect(() => {
    if (activeSection === 'terminal' && cdHereRef.current) {
      const path = cdHereRef.current
      cdHereRef.current = null
      let command = `cd '${path.replaceAll("'", "'\\''")}'`
      if (isWindows) {
        const native = path.slice(1).replaceAll('/', '\\').replace(/^([A-Z]:)$/i, '$1\\')
        command = shell === 'cmd' ? `cd /d "${native}"` : `Set-Location -LiteralPath '${native.replace(/['‘’‚‛]/g, "'$&")}'`
      }
      const timer = setTimeout(() => terminalHandleRef.current?.sendCommand(command), 200)
      return () => clearTimeout(timer)
    }
  }, [activeSection, shell, isWindows])

  const handleInternalOpenFolder = (path: string) => {
    setJumpToPath(path)
    setActiveSection('files')
  }

  const handleCdHere = (path: string) => {
    cdHereRef.current = path
    setActiveSection('terminal')
  }

  const uploadRef = useRef<UploadHandle>(null)

  // ponytail：切换标签页时自动聚焦 FileBrowser，使键盘快捷键立即生效
  useEffect(() => {
    if (isSessionActive && activeSection === 'files' && fileBrowserRef.current) {
      fileBrowserRef.current.focus()
    }
  }, [activeSection, isSessionActive, sessionId])

  const endpoint = connHost ? parseConnectionHost(connHost) : null
  const endpointText = endpoint ? `${endpoint.host}:${endpoint.port}` : ''
  const connectionLabel = endpoint ? `${connUsername || 'root'}@${endpoint.host}` : ''

  const renderContent = (page: PanelSection) => {
    const visible = isSessionActive && page === activeSection
    switch (page) {
      case 'files':
        return <FileBrowser
          ref={fileBrowserRef}
          isActive={visible}
          sessionId={sessionId}
          shell={shell}
          connHost={connHost}
          connUsername={connUsername}
          jumpToPath={jumpToPath}
          onCdHere={handleCdHere}
          onPendingChange={busy => onPendingChange?.('files', busy)}
          onStartUpload={files => uploadRef.current?.enqueue(sessionId, files)}
          onNavigateToSoftware={() => setActiveSection('software')}
        />
      case 'sites':
        return <SitesPanel sessionId={sessionId} onOpenFolder={handleInternalOpenFolder} visible={visible} onNavigateToSoftware={() => setActiveSection('software')} />
      case 'software':
        return <SoftwareRepo sessionId={sessionId} />
      case 'update':
        return updateStatus && onUpdate && <UpdatePanel status={updateStatus} onUpdate={onUpdate} />
      case 'dashboard':
        return <Dashboard key={sessionId} sessionId={isConnected ? sessionId : null} isActive={visible} onNavigate={handleNavigate} />
      case 'services':
        return <WindowsServices key={sessionId} sessionId={sessionId} />
      case 'nginx':
        return <NginxPanel sessionId={sessionId} />
      case 'logs':
        return <SiteLogsPanel sessionId={sessionId} />
      case 'ssl':
        return <SslPanel sessionId={sessionId} />
      case 'monitor':
        return <MonitorPanel key={sessionId} sessionId={isConnected ? sessionId : null} isActive={visible} isWindows={isWindows} />
      case 'firewall':
        return <FirewallPanel sessionId={sessionId} />
      case 'port':
        return <PortPanel sessionId={sessionId} isWindows={isWindows} />
      case 'bbr':
        return <BbrPanel sessionId={sessionId} />
      case 'database':
        return <DatabasePanel sessionId={sessionId} onNavigateToSoftware={() => setActiveSection('software')} />
      case 'redis':
        return <RedisPanel key={sessionId} sessionId={sessionId} onNavigateToSoftware={() => setActiveSection('software')} />
      case 'docker':
        return <DockerPanel sessionId={sessionId} onNavigateToSoftware={() => setActiveSection('software')} />
      case 'tunnel':
        return <TunnelPanel
          sessionId={sessionId}
          isWindows={isWindows}
          serverHost={connHost ? (connHost.includes('_') ? connHost.slice(0, connHost.lastIndexOf('_')) : connHost) : undefined}
          connUsername={connUsername}
        />
      case 'settings':
        return <ServerSettingsPanel sessionId={sessionId} isWindows={isWindows} appSettings={appSettings} onToggleAutoReconnect={onToggleAutoReconnect} onUpdateSettings={onUpdateSettings} />
      default:
        return null
    }
  }

  return (
    <div className="server-panel">
      <div className={`sp-content ${activeSection === 'terminal' ? 'terminal-page' : activeSection === 'files' ? 'files-page' : ''}`}>
        <div className={`terminal-panel-slot ${isTerminalActive ? 'active' : ''}`}>
          <Terminal
            ref={setTerminalHandle}
            sessionId={sessionId}
            theme={appSettings?.theme === 'dark' ? 'dark' : 'light'}
            isActive={isTerminalActive}
            connectionState={connectionState}
            connectionLabel={connectionLabel}
            endpoint={endpointText}
            onReconnect={onReconnect}
            onCancelReconnect={onCancelReconnect}
            onCloseSession={onCloseSession}
            onNewSession={onNewSession}
            onDuplicateSession={onDuplicateSession}
            onCloseOtherSessions={onCloseOtherSessions}
            onNextSession={onNextSession}
            onPreviousSession={onPreviousSession}
            onOpenConnectionSettings={onEditConnection}
            onDimensionsChange={onTerminalDimensionsChange}
            onBackgroundOutput={onTerminalBackgroundOutput}
          />
        </div>
        {pages.map(page => (
          <div key={page} className="panel-page" data-page={page} hidden={page !== activeSection}
            ref={page === activeSection ? pageRef : undefined}
            onScroll={event => {
              if (!event.currentTarget.hidden && retained.includes(page)) positions.current.set(page, event.currentTarget.scrollTop)
            }}>
            <Suspense fallback={loading}>
              {!started && !sessionId && connectionState?.kind === 'connecting' && page !== 'update'
                ? <div className="workspace-loading" role="status">{t('terminal.connection.connectingTo', { target: connectionLabel })}</div>
                : renderContent(page)}
            </Suspense>
          </div>
        ))}
      </div>
      {sessionId && isMounted('files') && (
        <UploadPanel
          key={sessionId}
          ref={uploadRef}
          sessionId={sessionId}
          isWindows={isWindows}
          workers={appSettings?.upload_workers ?? 3}
          onPendingChange={busy => onPendingChange?.('upload', busy)}
          onComplete={() => fileBrowserRef.current?.refreshCurrentDirectory()}
        />
      )}
    </div>
  )
}
