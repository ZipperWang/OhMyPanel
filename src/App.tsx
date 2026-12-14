import { lazy, Suspense, useState, useEffect, useLayoutEffect, useRef, useCallback, type RefCallback } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { useTranslation } from 'react-i18next'
import Sidebar, { type Connection as SidebarConnection } from './components/Sidebar'
import ServerHome from './components/ServerHome'
import type { ConnectionDraft } from './components/ConnectionDialog'
import { ask } from '@tauri-apps/plugin-dialog'
import type { UpdateStatus } from './components/panels/UpdatePanel'
import { isPanelSection, supportsSection, type PanelSection, type RemoteShell } from './components/navigation'
import type { TerminalHandle } from './components/Terminal'
import TerminalTabStrip from './components/terminal/TerminalTabStrip'
import TerminalWorkspace from './components/terminal/TerminalWorkspace'
import Icon from './components/icons'
import { parseConnectionHost } from './components/terminal/terminalActions'
import { clearTerminalOutput, ensureTerminalOutputBroker } from './components/terminal/terminalOutputBroker'
import type { TerminalConnectionState, TerminalDimensions, TerminalSavedConnection, TerminalSessionTabModel } from './components/terminal/types'
import './App.css'
import './styles/tokens.css'
import './styles/base.css'
import './styles/ui.css'
import './styles/shell.css'
import './styles/overrides.css'
import './styles/agent.css'
import type { AgentState } from './components/AgentSettings'

const ServerPanel = lazy(() => import('./components/ServerPanel'))
const AgentSettings = lazy(() => import('./components/AgentSettings'))

interface Settings {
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

interface ActiveSession {
  tabId: string
  configId: string
  sessionId: string | null
  name: string
  hostKey: string
  username: string
  initialSection: PanelSection
  ordinal: number
  alias?: string
  shell?: RemoteShell
}

function createTabId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

interface HostKeyVerification {
  kind: 'unknown' | 'changed'
  host: string
  port: number
  algorithm: string
  fingerprint: string
  keyBase64: string
  expectedFingerprint?: string
}

const parseHostKeyVerification = (error: unknown): HostKeyVerification | null => {
  const message = String(error)
  const marker = 'HOST_KEY_VERIFICATION:'
  const markerIndex = message.indexOf(marker)
  if (markerIndex < 0) return null
  try {
    const parsed = JSON.parse(message.slice(markerIndex + marker.length)) as HostKeyVerification
    if (
      (parsed.kind === 'unknown' || parsed.kind === 'changed') &&
      typeof parsed.host === 'string' &&
      typeof parsed.port === 'number' &&
      typeof parsed.algorithm === 'string' &&
      typeof parsed.fingerprint === 'string' &&
      typeof parsed.keyBase64 === 'string'
    ) {
      return parsed
    }
  } catch {
    return null
  }
  return null
}

function App() {
  const { t } = useTranslation()
  // ponytail：多会话模式：sessions 数组加活动标签页，后端已支持 N 个并发 SSH 连接
  const [sessions, setSessions] = useState<ActiveSession[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  // ponytail：跟踪哪些会话拥有活动 SSH 连接（与标签页是否存在解耦）
  const [connectedTabIds, setConnectedTabIds] = useState<Set<string>>(new Set())
  const [connectingTabIds, setConnectingTabIds] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const termRefMap = useRef(new Map<string, TerminalHandle | null>())
  const termRefCallbacks = useRef(new Map<string, RefCallback<TerminalHandle>>())
  const activeTermRef = useRef<TerminalHandle | null>(null)
  const activeTabIdRef = useRef<string | null>(null)
  const tabHistoryRef = useRef<string[]>([])
  const pendingWork = useRef(new Map<string, Set<string>>())
  const activateSession = useCallback((tabId: string) => {
    if (activeTabIdRef.current === tabId) termRefMap.current.get(tabId)?.focus()
    activeTabIdRef.current = tabId
    setActiveTabId(tabId)
    tabHistoryRef.current = [tabId, ...tabHistoryRef.current.filter(id => id !== tabId)]
  }, [])
  const [errorDialog, setErrorDialog] = useState<{ visible: boolean; message: string; type: 'auth' | 'network' | 'connection' | 'other' } | null>(null)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ phase: 'idle' })
  const pendingUpdate = useRef<Update | null>(null)
  const updating = useRef(false)
  const [connectionErrors, setConnectionErrors] = useState<Map<string, { type: 'auth' | 'network' | 'connection' | 'other'; message: string }>>(new Map())
  const [sessionSections, setSessionSections] = useState<Map<string, PanelSection>>(new Map())
  const [terminalDimensions, setTerminalDimensions] = useState<Map<string, TerminalDimensions>>(new Map())
  const [unreadSessions, setUnreadSessions] = useState<Set<string>>(new Set())
  const [newConnectionRequestId, setNewConnectionRequestId] = useState(0)
  const [editConnectionRequest, setEditConnectionRequest] = useState<{ id: string; requestId: number } | null>(null)

  // 设置
  const [settings, setSettings] = useState<Settings>(() => {
    let theme = 'light'
    try { if (localStorage.getItem('last_theme') === 'dark') theme = 'dark' } catch {}
    return {
      auto_reconnect: true, reconnect_interval: 5, max_reconnect_attempts: 10, close_tab_on_disconnect: false,
      cache_ttl_hours: 24, cache_max_files: 500, cache_enabled: true, command_timeout_minutes: 30, upload_workers: 3, theme,
    }
  })

  const themeOrigin = useRef<DOMRect | null>(null)
  useLayoutEffect(() => {
    const theme = settings.theme === 'dark' ? 'dark' : 'light'
    const root = document.documentElement
    const origin = themeOrigin.current
    themeOrigin.current = null
    root.dataset.theme = theme
    try { localStorage.setItem('last_theme', theme) } catch {}
    if (!origin || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    root.style.setProperty('--theme-x', `${origin.left + origin.width / 2}px`)
    root.style.setProperty('--theme-y', `${origin.top + origin.height / 2}px`)
    root.classList.add('theme-shift')
    const timer = setTimeout(() => root.classList.remove('theme-shift'), 430)
    return () => {
      clearTimeout(timer)
      root.classList.remove('theme-shift')
    }
  }, [settings.theme])
  // ponytail：每个会话独立维护重连状态，每台服务器分别重连
  // ponytail：Map 的值存储 { name, attempt }，使重连提示条渲染时不会出现 Toast 闪烁
  const [reconnectingSessions, setReconnectingSessions] = useState<Map<string, { name: string; attempt: number }>>(new Map())
  const reconnectingActiveRef = useRef(new Map<string, boolean>())
  const reconnectAttemptRef = useRef(new Map<string, number>())
  const reconnectTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const reconnectGenerationRef = useRef(new Map<string, number>())
  const connectingTabIdsRef = useRef(new Set<string>())
  const autoReconnectRef = useRef(true)
  // ponytail：为 close_tab_on_disconnect 保存 ref，避免 useEffect 处理器使用过期闭包
  const closeTabOnDisconnectRef = useRef(false)
  const manualDisconnectSessionsRef = useRef(new Set<string>())
  // ponytail：主动发起正常重启的会话，在断开时跳过自动重连
  const normalRebootSessionsRef = useRef(new Set<string>())
  const [connections, setConnections] = useState<SidebarConnection[]>([])
  const [connectionsReady, setConnectionsReady] = useState(false)
  const [agentPage, setAgentPage] = useState<string | null>(null)
  const [agentAccess, setAgentAccess] = useState<Record<string, string>>({})
  const connectionsLoadIdRef = useRef(0)
  const sessionsRef = useRef<ActiveSession[]>([])
  const settingsRef = useRef(settings)

  sessionsRef.current = sessions
  settingsRef.current = settings
  activeTabIdRef.current = activeTabId

  const activeSession = sessions.find(s => s.tabId === activeTabId) || null
  const selectedPanelSection = activeTabId
    ? sessionSections.get(activeTabId) || activeSession?.initialSection || 'dashboard'
    : 'dashboard'
  const activePanelSection = supportsSection(selectedPanelSection, activeSession?.shell) ? selectedPanelSection : 'dashboard'
  // ponytail：活动标签页已断开且未重连，显示持久提示
  const isDisconnected = activeTabId
    ? !connectedTabIds.has(activeTabId) &&
      !reconnectingSessions.has(activeTabId) &&
      !connectingTabIdsRef.current.has(activeTabId)
    : false

  const markDisconnected = (tabId: string) => {
    setConnectedTabIds(prev => { const s = new Set(prev); s.delete(tabId); return s })
  }

  const clearReconnectState = (tabId: string) => {
    const timer = reconnectTimersRef.current.get(tabId)
    if (timer) clearTimeout(timer)
    reconnectTimersRef.current.delete(tabId)
    reconnectingActiveRef.current.delete(tabId)
    reconnectAttemptRef.current.delete(tabId)
    setReconnectingSessions(prev => {
      if (!prev.has(tabId)) return prev
      const next = new Map(prev)
      next.delete(tabId)
      return next
    })
  }

  const handleDisconnectAction = (tabId: string) => {
    if (closeTabOnDisconnectRef.current && !pendingWork.current.get(tabId)?.size) {
      const current = sessionsRef.current.find(session => session.tabId === tabId)
      if (current?.sessionId && !manualDisconnectSessionsRef.current.has(current.sessionId)) {
        void invoke('ssh_disconnect', { sessionId: current.sessionId }).catch(() => {})
      }
      removeSession(tabId)
    } else markDisconnected(tabId)
  }

  const removeSession = (tabId: string) => {
    clearReconnectState(tabId)
    connectingTabIdsRef.current.delete(tabId)
    setConnectingTabIds(prev => { const next = new Set(prev); next.delete(tabId); return next })
    termRefMap.current.delete(tabId)
    termRefCallbacks.current.delete(tabId)
    const current = sessionsRef.current
    const removedIndex = current.findIndex(session => session.tabId === tabId)
    const removedSession = current[removedIndex]
    if (removedSession?.sessionId) {
      clearTerminalOutput(removedSession.sessionId)
      normalRebootSessionsRef.current.delete(removedSession.sessionId)
    }
    reconnectGenerationRef.current.delete(tabId)
    pendingWork.current.delete(tabId)
    tabHistoryRef.current = tabHistoryRef.current.filter(id => id !== tabId)
    const remaining = current.filter(session => session.tabId !== tabId)
    sessionsRef.current = remaining
    setSessions(remaining)
    setConnectedTabIds(prev => { const s = new Set(prev); s.delete(tabId); return s })
    if (activeTabIdRef.current === tabId) {
      const next = tabHistoryRef.current[0] ?? remaining[Math.max(0, removedIndex - 1)]?.tabId
      if (next) activateSession(next)
      else {
        activeTabIdRef.current = null
        setActiveTabId(null)
      }
    }
    setConnectionErrors(prev => { const next = new Map(prev); next.delete(tabId); return next })
    setSessionSections(prev => { const next = new Map(prev); next.delete(tabId); return next })
    setTerminalDimensions(prev => { const next = new Map(prev); next.delete(tabId); return next })
    setUnreadSessions(prev => { const next = new Set(prev); next.delete(tabId); return next })
  }

  const closeSession = (tabId: string) => {
    const session = sessionsRef.current.find(item => item.tabId === tabId)
    if (!session) return
    if (pendingWork.current.get(tabId)?.size && !window.confirm(t('terminal.tabs.pendingWork', { name: session.alias || session.name }))) return
    if (session.sessionId) {
      invoke('ssh_disconnect', { sessionId: session.sessionId }).catch(() => {})
    }
    removeSession(tabId)
  }

  const getTerminalRef = (tabId: string): RefCallback<TerminalHandle> => {
    const existing = termRefCallbacks.current.get(tabId)
    if (existing) return existing
    const callback: RefCallback<TerminalHandle> = handle => {
      if (handle) termRefMap.current.set(tabId, handle)
      else termRefMap.current.delete(tabId)
      if (activeTabIdRef.current === tabId) activeTermRef.current = handle
    }
    termRefCallbacks.current.set(tabId, callback)
    return callback
  }

  useEffect(() => {
    activeTermRef.current = activeTabId ? (termRefMap.current.get(activeTabId) ?? null) : null
    if (activeTabId && activePanelSection === 'terminal') {
      setUnreadSessions(prev => {
        if (!prev.has(activeTabId)) return prev
        const next = new Set(prev)
        next.delete(activeTabId)
        return next
      })
    }
  }, [activeTabId, activePanelSection])

  // 侧边栏折叠状态（仅保存在本机）
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return window.innerWidth < 720 || localStorage.getItem('sidebar_collapsed') === '1' } catch { return false }
  })
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 719px)')
    const update = () => {
      let preferred = false
      try { preferred = localStorage.getItem('sidebar_collapsed') === '1' } catch {}
      setSidebarCollapsed(narrow.matches || preferred)
    }
    narrow.addEventListener('change', update)
    return () => narrow.removeEventListener('change', update)
  }, [])
  const toggleSidebarCollapsed = () => {
    setSidebarCollapsed(previous => {
      const next = !previous
      if (window.innerWidth >= 720) {
        try { localStorage.setItem('sidebar_collapsed', next ? '1' : '0') } catch {}
      }
      return next
    })
  }

  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  sidebarCollapsedRef.current = sidebarCollapsed

  const loadConnections = useCallback(async () => {
    const requestId = ++connectionsLoadIdRef.current
    try {
      const list = await invoke<SidebarConnection[]>('config_list')
      if (requestId !== connectionsLoadIdRef.current) return null
      setConnections(list)
      void invoke<AgentState>('agent_state').then(state => {
        if (state && requestId === connectionsLoadIdRef.current) {
          setAgentAccess(Object.fromEntries(state.servers.map(s => [s.id, s.effective.level])))
        }
      }).catch(() => setAgentAccess({}))
      return list
    } catch {
      return null
    } finally {
      if (requestId === connectionsLoadIdRef.current) setConnectionsReady(true)
    }
  }, [])

  // 首次加载：没有任何服务器时直接打开新建连接弹窗
  useEffect(() => {
    void loadConnections().then(list => {
      if (list && list.length === 0) setNewConnectionRequestId(value => value + 1)
    })
  }, [loadConnections])
  useEffect(() => {
    let stopped = false
    let version: string | undefined
    const checkChanges = async () => {
      const next = await invoke<string>('agent_changes').catch(() => null)
      if (stopped || next == null) return
      if (version !== undefined && version !== next) void loadConnections()
      version = next
    }
    void checkChanges()
    const timer = window.setInterval(checkChanges, 3000)
    window.addEventListener('focus', checkChanges)
    return () => { stopped = true; window.clearInterval(timer); window.removeEventListener('focus', checkChanges) }
  }, [loadConnections])
  useEffect(() => {
    const handleDisconnectRequest = (e: Event) => {
      const configId = (e as CustomEvent).detail?.configId
      const matching = sessionsRef.current.filter(session => session.configId === configId && connectedTabIds.has(session.tabId))
      const session = matching.find(item => item.tabId === activeTabIdRef.current) ?? matching[0]
      if (!session?.sessionId || manualDisconnectSessionsRef.current.has(session.sessionId)) return
      if (pendingWork.current.get(session.tabId)?.size && !window.confirm(t('terminal.tabs.pendingWork', { name: session.alias || session.name }))) return
      const sid = session.sessionId
      clearReconnectState(session.tabId)
      manualDisconnectSessionsRef.current.add(sid)
      Promise.race([
        invoke('ssh_disconnect', { sessionId: sid }).catch(() => {}),
        new Promise<void>(resolve => setTimeout(resolve, 3000)),
      ]).then(() => {
        if (sessionsRef.current.some(item => item.tabId === session.tabId && item.sessionId === sid)) handleDisconnectAction(session.tabId)
        setTimeout(() => manualDisconnectSessionsRef.current.delete(sid), 10_000)
      })
    }
    window.addEventListener('sidebar-disconnect', handleDisconnectRequest)
    return () => window.removeEventListener('sidebar-disconnect', handleDisconnectRequest)
  }, [connectedTabIds, t])

  const handleCreateConnection = async (data: ConnectionDraft) => {
  // 保存新连接
    await invoke('config_save', {
      connection: {
        id: createTabId(),
        name: data.name,
        description: data.description,
        host: data.host,
        port: data.port,
        username: data.username,
        auth_type: data.auth_type,
        key_path: data.key_path,
        password: data.password,
        remember_me: data.remember_me || false,
      },
    })
    await loadConnections()
  }

  const handleUpdateSettings = async (updates: Partial<Settings>) => {
    const newSettings = { ...settings, ...updates }
    if (updates.theme && updates.theme !== settings.theme) {
      const button = document.activeElement?.closest('button') ?? document.querySelector('.sb-theme')
      themeOrigin.current = button?.getBoundingClientRect() ?? null
    }
    setSettings(newSettings)
    autoReconnectRef.current = newSettings.auto_reconnect
    closeTabOnDisconnectRef.current = newSettings.close_tab_on_disconnect
    await invoke('settings_save', { settings: newSettings }).catch(() => {})
  }


  const handleUpdate = async (startup = false) => {
    if (updating.current) return
    updating.current = true
    if (!startup) setError('')
    let update = pendingUpdate.current
    let installing = false
    try {
      if (!update) {
        setUpdateStatus({ phase: 'checking' })
        update = await check({ timeout: startup ? 15_000 : 30_000 })
        if (!update) {
          setUpdateStatus({ phase: 'latest' })
          return
        }
        const { version } = update
        if (!await ask(t('settings.downloadPrompt', { version }), { title: t('settings.softwareUpdate'), kind: 'info' })) {
          setUpdateStatus({ phase: 'idle' })
          return
        }
        let downloaded = 0
        let total = 0
        let previous = performance.now()
        setUpdateStatus({ phase: 'downloading', version })
        await update.download(event => {
          if (event.event === 'Started') total = event.data.contentLength ?? 0
          if (event.event !== 'Progress') return
          downloaded += event.data.chunkLength
          const now = performance.now()
          if (now - previous >= 120 || downloaded === total) {
            setUpdateStatus({ phase: 'downloading', version, downloaded, total })
            previous = now
          }
        }, { timeout: 300_000 })
        pendingUpdate.current = update
      }
      const { version } = update
      setUpdateStatus({ phase: 'ready', version })
      if (!await ask(t('settings.installPrompt', { version }), { title: t('settings.updateReadyTitle'), kind: 'info' })) return
      installing = true
      setUpdateStatus({ phase: 'installing', version })
      await update.install()
      setUpdateStatus({ phase: 'installed', version })
      const { relaunch } = await import('@tauri-apps/plugin-process')
      await relaunch()
    } catch (error) {
      setUpdateStatus(previous => previous.phase === 'installed' ? previous : { phase: 'error', error: String(error) })
      if (update) setError(t('settings.updateCheckFailed', { error: String(error) }))
    } finally {
      if (installing) pendingUpdate.current = null
      if (update && pendingUpdate.current !== update) await update.close().catch(() => {})
      updating.current = false
    }
  }

  // 挂载时加载设置
  useEffect(() => {
    invoke<Settings>('settings_load').then(s => {
      setSettings(s)
      autoReconnectRef.current = s.auto_reconnect
      closeTabOnDisconnectRef.current = s.close_tab_on_disconnect ?? false
    }).catch(() => {})
    void handleUpdate(true)
  }, [])

  const toggleAutoReconnect = async () => {
    const newSettings = { ...settings, auto_reconnect: !settings.auto_reconnect }
    setSettings(newSettings)
    autoReconnectRef.current = newSettings.auto_reconnect
    closeTabOnDisconnectRef.current = newSettings.close_tab_on_disconnect
    await invoke('settings_save', { settings: newSettings }).catch(() => {})
  }

  useEffect(() => {
    autoReconnectRef.current = settings.auto_reconnect
    closeTabOnDisconnectRef.current = settings.close_tab_on_disconnect
  }, [settings.auto_reconnect, settings.close_tab_on_disconnect])

  const startReconnect = (session: ActiveSession, delayMs: number) => {
    const sid = session.sessionId
    if (!sid || reconnectingActiveRef.current.get(session.tabId)) return
    const generation = (reconnectGenerationRef.current.get(session.tabId) ?? 0) + 1
    reconnectGenerationRef.current.set(session.tabId, generation)
    reconnectingActiveRef.current.set(session.tabId, true)
    reconnectAttemptRef.current.set(session.tabId, 0)
    markDisconnected(session.tabId)
    setConnectionErrors(prev => { const next = new Map(prev); next.delete(session.tabId); return next })
    setReconnectingSessions(prev => new Map(prev).set(session.tabId, { name: session.name, attempt: 0 }))

    const attemptReconnect = async () => {
      if (!reconnectingActiveRef.current.get(session.tabId) || reconnectGenerationRef.current.get(session.tabId) !== generation) return
      const currentSettings = settingsRef.current
      const attempt = (reconnectAttemptRef.current.get(session.tabId) ?? 0) + 1
      reconnectAttemptRef.current.set(session.tabId, attempt)
      setReconnectingSessions(prev => new Map(prev).set(session.tabId, { name: session.name, attempt }))
      try {
        const shell = await invoke<RemoteShell>('ssh_reconnect', { sessionId: sid })
        if (!reconnectingActiveRef.current.get(session.tabId) || reconnectGenerationRef.current.get(session.tabId) !== generation) {
          manualDisconnectSessionsRef.current.add(sid)
          await invoke('ssh_disconnect', { sessionId: sid }).catch(() => {})
          setTimeout(() => manualDisconnectSessionsRef.current.delete(sid), 10_000)
          return
        }
        clearReconnectState(session.tabId)
        sessionsRef.current = sessionsRef.current.map(item => item.tabId === session.tabId ? { ...item, shell } : item)
        setSessions(sessionsRef.current)
        setConnectedTabIds(prev => new Set(prev).add(session.tabId))
        showToast(`[${session.name}] ${t('common.reconnectSuccess', { attempt })}`)
      } catch {
        if (!reconnectingActiveRef.current.get(session.tabId) || reconnectGenerationRef.current.get(session.tabId) !== generation) return
        if (attempt >= currentSettings.max_reconnect_attempts) {
          clearReconnectState(session.tabId)
          showToast(`[${session.name}] ${t('common.reconnectFailed', { max: currentSettings.max_reconnect_attempts })}`)
          handleDisconnectAction(session.tabId)
          return
        }
        const timer = setTimeout(attemptReconnect, currentSettings.reconnect_interval * 1000)
        reconnectTimersRef.current.set(session.tabId, timer)
      }
    }

    const timer = setTimeout(attemptReconnect, delayMs)
    reconnectTimersRef.current.set(session.tabId, timer)
  }

  useEffect(() => {
    const unlisten = listen<{ sessionId: string; reason: string }>('ssh-disconnected', event => {
      const sid = event.payload.sessionId
      const sess = sessionsRef.current.find(s => s.sessionId === sid)
      if (manualDisconnectSessionsRef.current.has(sid)) {
        manualDisconnectSessionsRef.current.delete(sid)
        if (sess) handleDisconnectAction(sess.tabId)
        return
      }
      if (!sess) return
      markDisconnected(sess.tabId)
      if (normalRebootSessionsRef.current.has(sid)) {
        normalRebootSessionsRef.current.delete(sid)
        showToast(`ℹ [${sess.name}] ${t('common.normalRebootHint')}`)
        handleDisconnectAction(sess.tabId)
        return
      }
      if (autoReconnectRef.current) {
        startReconnect(sess, settingsRef.current.reconnect_interval * 1000)
      } else if (!autoReconnectRef.current) {
        showToast(`[${sess.name}] ${t('common.connectionLost')}`)
        handleDisconnectAction(sess.tabId)
      }
    })
    return () => { unlisten.then((fn) => fn()) }
  }, [])

  useEffect(() => () => {
    for (const timer of reconnectTimersRef.current.values()) clearTimeout(timer)
    reconnectTimersRef.current.clear()
  }, [])

  // ponytail：监听来自 ServerSettingsPanel 的 normal-reboot 事件
  useEffect(() => {
    const handler = (e: Event) => {
      const sid = (e as CustomEvent<{ sessionId: string }>).detail?.sessionId
      if (sid) normalRebootSessionsRef.current.add(sid)
    }
    window.addEventListener('normal-reboot', handler)
    return () => window.removeEventListener('normal-reboot', handler)
  }, [])

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(''), 4000)
  }

  // LNMP 安装后断开 SSH 会话（环境发生变化，需要新建会话）

  const classifyError = (errorMsg: string): { type: 'auth' | 'network' | 'connection' | 'other'; message: string } => {
    const s = errorMsg.toLowerCase()
    
    // 身份验证错误
    if (s.includes('auth failed') || s.includes('auth error') || s.includes('authentication') || 
        s.includes('no authentication') || s.includes('permission denied') || s.includes('invalid password')) {
      return { type: 'auth', message: 'Authentication failed. Please check your username and password.' }
    }
    
    // 网络错误
    if (s.includes('timeout') || s.includes('timed out') || s.includes('network unreachable')) {
      return { type: 'network', message: 'Connection timed out. Please check network connectivity.' }
    }
    
    // 连接被拒绝
    if (s.includes('connection refused') || s.includes('host unreachable')) {
      return { type: 'connection', message: 'Connection refused. Server may be offline or port is incorrect.' }
    }
    
    // 密钥文件错误
    if (s.includes('key') && (s.includes('not found') || s.includes('invalid'))) {
      return { type: 'auth', message: 'SSH key file not found or invalid.' }
    }
    
    // 默认情况
    return { type: 'other', message: errorMsg }
  }

  const handleDirectConnect = useCallback(async (conn: SidebarConnection, replaceTabId?: string, target?: 'terminal' | 'files') => {
    const existing = replaceTabId ? sessionsRef.current.find(session => session.tabId === replaceTabId) : undefined
    if (replaceTabId && !existing) return
    if (existing && pendingWork.current.get(existing.tabId)?.size && !window.confirm(t('terminal.tabs.pendingWork', { name: existing.alias || existing.name }))) return
    const tabId = existing?.tabId ?? createTabId()
    if (connectingTabIdsRef.current.has(tabId)) {
      activateSession(tabId)
      return
    }
    const doConnect = async (username: string, password?: string, keyPath?: string) => {
      connectingTabIdsRef.current.add(tabId)
      setConnectingTabIds(prev => new Set(prev).add(tabId))
      setError('')
      const hostKey = `${conn.host}_${conn.port}`
      const panelKey = `lastPanel_${username}@${hostKey}`
      const estCols = Math.max(80, Math.floor((window.innerWidth - (sidebarCollapsedRef.current ? 60 : 208) - 40) / 8.4))
      const estRows = Math.max(24, Math.floor((window.innerHeight - 100) / 17))
      let sid = ''
      try {
        clearReconnectState(tabId)
        if (existing?.sessionId) {
          const current = sessionsRef.current.map(session => session.tabId === tabId ? { ...session, sessionId: null } : session)
          sessionsRef.current = current
          setSessions(current)
          markDisconnected(tabId)
          await invoke('ssh_disconnect', { sessionId: existing.sessionId }).catch(() => {})
          clearTerminalOutput(existing.sessionId)
        }
        const savedPanelValue = target ?? await invoke<string>('ui_state_get', { key: panelKey }).catch(() => '')
        if (!connectingTabIdsRef.current.has(tabId)) return
        const savedPanel: PanelSection = isPanelSection(savedPanelValue) ? savedPanelValue : 'dashboard'
        const placeholder: ActiveSession = {
          tabId,
          configId: conn.id,
          sessionId: null,
          name: conn.name || conn.host,
          hostKey,
          username,
          initialSection: existing?.initialSection ?? savedPanel,
          ordinal: existing?.ordinal ?? sessionsRef.current.reduce((n, s) => s.configId === conn.id ? Math.max(n, s.ordinal + 1) : n, 1),
          alias: existing?.alias,
          shell: existing?.shell,
        }
        sessionsRef.current = existing
          ? sessionsRef.current.map(session => session.tabId === tabId ? placeholder : session)
          : [...sessionsRef.current, placeholder]
        setSessions(sessionsRef.current)
        setSessionSections(prev => !target && prev.has(tabId) ? prev : new Map(prev).set(tabId, target ?? placeholder.initialSection))
        setConnectionErrors(prev => { const next = new Map(prev); next.delete(tabId); return next })
        activateSession(tabId)
        await ensureTerminalOutputBroker()
        let hostKeyUpdates = 0
        while (!sid) {
          if (!connectingTabIdsRef.current.has(tabId)) return
          try {
            sid = await invoke<string>('ssh_connect', {
              config: { connectionId: conn.id, host: conn.host, port: conn.port, username, password, keyPath, cols: estCols, rows: estRows },
            })
          } catch (error) {
            if (!connectingTabIdsRef.current.has(tabId)) return
            const verification = parseHostKeyVerification(error)
            if (!verification || hostKeyUpdates >= 2) throw error
            const fingerprint = verification.fingerprint
            let approved = false
            if (verification.kind === 'unknown') {
              approved = window.confirm([
                `The authenticity of ${verification.host}:${verification.port} cannot be established.`,
                `Algorithm: ${verification.algorithm}`,
                `Fingerprint: ${fingerprint}`,
                '',
                'Verify this fingerprint through an independent channel before trusting it.',
                'Trust this host key and continue?',
              ].join('\n'))
            } else {
              const expected = verification.expectedFingerprint ?? 'unknown'
              const typed = window.prompt([
                `WARNING: The SSH host key for ${verification.host}:${verification.port} has changed.`,
                `Previously trusted: ${expected}`,
                `Presented now: ${fingerprint}`,
                '',
                'This can indicate a man-in-the-middle attack.',
                `After independently verifying the change, type ${fingerprint} to replace the trusted key.`,
              ].join('\n'))
              approved = typed?.trim() === fingerprint
              if (typed !== null && !approved) {
                window.alert('Fingerprint did not match. The trusted host key was not changed.')
              }
            }
            if (!approved) throw new Error('Host key verification was cancelled.')
            await invoke('ssh_trust_host_key', {
              host: verification.host,
              port: verification.port,
              keyBase64: verification.keyBase64,
              replace: verification.kind === 'changed',
            })
            hostKeyUpdates += 1
          }
        }
        if (!connectingTabIdsRef.current.has(tabId) || !sessionsRef.current.some(session => session.tabId === tabId)) {
          await invoke('ssh_disconnect', { sessionId: sid }).catch(() => {})
          clearTerminalOutput(sid)
          return
        }
        const shell = await invoke<RemoteShell>('ssh_get_shell', { sessionId: sid })
        if (!connectingTabIdsRef.current.has(tabId)) {
          await invoke('ssh_disconnect', { sessionId: sid }).catch(() => {})
          clearTerminalOutput(sid)
          return
        }
        sessionsRef.current = sessionsRef.current.map(session => session.tabId === tabId ? { ...session, sessionId: sid, shell } : session)
        setSessions(sessionsRef.current)
        setConnectedTabIds(prev => new Set(prev).add(tabId))
        setConnectionErrors(prev => { const next = new Map(prev); next.delete(tabId); return next })
        if (shell === 'posix' && conn.auth_type === 'password') {
          void invoke('ssh_provision_managed_key', { sessionId: sid, connectionId: conn.id })
            .then(loadConnections)
            .catch(provisionError => setToast('SSH key setup failed: ' + String(provisionError)))
        }
      } catch (e) {
        if (sid) {
          void invoke('ssh_disconnect', { sessionId: sid }).catch(() => {})
          clearTerminalOutput(sid)
        }
        const msg = String(e)
        const { type, message } = classifyError(msg)
        if (connectingTabIdsRef.current.has(tabId)) {
          setConnectionErrors(prev => new Map(prev).set(tabId, { type, message }))
          if (activeTabIdRef.current === tabId) setErrorDialog({ visible: true, message, type })
        }
      } finally {
        connectingTabIdsRef.current.delete(tabId)
        setConnectingTabIds(prev => { const next = new Set(prev); next.delete(tabId); return next })
      }
    }

    let password: string | undefined
    let keyPath: string | undefined
    
    if (conn.remember_me) {
      if ((conn.auth_type === 'key' || conn.auth_type === 'managed_key' || conn.auth_type === 'managed_key_password') && !conn.key_path) {
        setErrorDialog({ visible: true, message: 'SSH key file not found. Please switch to password authentication and reconnect to create it again.', type: 'auth' })
        return
      }
      if (conn.auth_type === 'key' || conn.auth_type === 'managed_key' || conn.auth_type === 'managed_key_password') keyPath = conn.key_path
    } else {
      setErrorDialog({ visible: true, message: 'Please edit the connection to configure authentication.', type: 'auth' })
      return
    }

    void doConnect(conn.username, password, keyPath)
  }, [loadConnections, activateSession, t])

  const handleSelectConnection = (conn: SidebarConnection, target?: 'terminal' | 'files') => {
    const matching = sessionsRef.current.filter(session => session.configId === conn.id)
    const existing = tabHistoryRef.current.find(id => connectedTabIds.has(id) && matching.some(session => session.tabId === id))
      ?? matching.find(session => connectedTabIds.has(session.tabId))?.tabId
      ?? matching[0]?.tabId
    if (existing) {
      if (target) navigateSession(existing, target)
      activateSession(existing)
      return
    }
    void handleDirectConnect(conn, undefined, target)
  }

  const handleSidebarConnect = (conn: SidebarConnection, target?: 'terminal' | 'files') => {
    const idle = sessionsRef.current.filter(session => session.configId === conn.id && ['disconnected', 'authentication-failed'].includes(getConnectionState(session.tabId).kind))
    const reusable = idle.find(session => session.tabId === activeTabIdRef.current) ?? idle[0]
    void handleDirectConnect(conn, reusable?.tabId, target)
  }

  // 监听来自侧边栏的 reconnect-after-edit 事件（连接按钮）
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail?.conn) return
      const target = sessionsRef.current.find(session => session.tabId === activeTabIdRef.current && session.configId === detail.conn.id)
        ?? sessionsRef.current.find(session => session.configId === detail.conn.id)
      void handleDirectConnect(detail.conn, target?.tabId)
    }
    window.addEventListener('sidebar-reconnect-after-edit', handler)
    return () => window.removeEventListener('sidebar-reconnect-after-edit', handler)
  }, [handleDirectConnect])

  const requestNewSession = () => {
    setNewConnectionRequestId(value => value + 1)
  }

  const requestEditConnection = (configId: string) => {
    setEditConnectionRequest({ id: configId, requestId: Date.now() })
  }

  const cancelReconnect = (tabId: string) => {
    reconnectGenerationRef.current.set(tabId, (reconnectGenerationRef.current.get(tabId) ?? 0) + 1)
    clearReconnectState(tabId)
    markDisconnected(tabId)
  }

  const reconnectSession = async (tabId: string) => {
    const session = sessionsRef.current.find(item => item.tabId === tabId)
    if (!session) return
    setConnectionErrors(prev => {
      if (!prev.has(tabId)) return prev
      const next = new Map(prev)
      next.delete(tabId)
      return next
    })
    try {
      const connections = await invoke<TerminalSavedConnection[]>('config_list')
      const connection = connections.find(item => item.id === session.configId)
      if (!connection) throw new Error(t('terminal.connection.configurationMissing'))
      await handleDirectConnect(connection, tabId)
    } catch (reconnectError) {
      const message = String(reconnectError)
      setConnectionErrors(prev => new Map(prev).set(tabId, { type: 'connection', message }))
      setErrorDialog({ visible: true, message, type: 'connection' })
    }
  }

  const duplicateSession = async (tabId: string) => {
    const session = sessionsRef.current.find(item => item.tabId === tabId)
    if (!session) return
    try {
      const connections = await invoke<TerminalSavedConnection[]>('config_list')
      const connection = connections.find(item => item.id === session.configId)
      if (!connection) throw new Error(t('terminal.connection.configurationMissing'))
      await handleDirectConnect(connection, undefined, 'terminal')
    } catch (duplicateError) {
      const message = String(duplicateError)
      setErrorDialog({ visible: true, message, type: 'connection' })
    }
  }

  const closeOtherSessions = (tabId: string) => {
    for (const session of [...sessionsRef.current]) {
      if (session.tabId !== tabId) closeSession(session.tabId)
    }
  }

  const activateRelativeSession = (offset: number) => {
    const current = sessionsRef.current
    if (current.length < 2) return
    const index = current.findIndex(session => session.tabId === activeTabIdRef.current)
    const nextIndex = (Math.max(index, 0) + offset + current.length) % current.length
    activateSession(current[nextIndex].tabId)
  }

  const reorderSessions = (fromId: string, toId: string) => {
    const current = sessionsRef.current
    const fromIndex = current.findIndex(session => session.tabId === fromId)
    const toIndex = current.findIndex(session => session.tabId === toId)
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return
    const next = [...current]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    sessionsRef.current = next
    setSessions(next)
  }

  const updateSessionSection = (tabId: string, section: PanelSection) => {
    setSessionSections(prev => {
      if (prev.get(tabId) === section) return prev
      return new Map(prev).set(tabId, section)
    })
  }

  // ponytail：切换面板并按服务器记忆，键为 lastPanel_${user}@${host}
  const sectionPersistenceRef = useRef<Promise<void>>(Promise.resolve())
  const navigateSession = (tabId: string, section: PanelSection) => {
    updateSessionSection(tabId, section)
    const session = sessionsRef.current.find(item => item.tabId === tabId)
    if (!session) return
    const panelKey = `lastPanel_${session.username}@${session.hostKey}`
    sectionPersistenceRef.current = sectionPersistenceRef.current
      .catch(() => {})
      .then(() => invoke('ui_state_set', { key: panelKey, value: section }))
      .then(() => undefined, () => undefined)
  }

  const updateTerminalDimensions = (tabId: string, dimensions: TerminalDimensions) => {
    setTerminalDimensions(prev => {
      const current = prev.get(tabId)
      if (current?.cols === dimensions.cols && current.rows === dimensions.rows) return prev
      return new Map(prev).set(tabId, dimensions)
    })
  }

  const markTerminalBackgroundOutput = (tabId: string) => {
    if (tabId === activeTabId && activePanelSection === 'terminal') return
    setUnreadSessions(prev => prev.has(tabId) ? prev : new Set(prev).add(tabId))
  }

  const getConnectionState = (tabId: string): TerminalConnectionState => {
    const reconnecting = reconnectingSessions.get(tabId)
    if (reconnecting) return { kind: 'reconnecting', attempt: reconnecting.attempt, max: settings.max_reconnect_attempts }
    if (connectingTabIdsRef.current.has(tabId)) return { kind: 'connecting' }
    if (connectedTabIds.has(tabId)) return { kind: 'connected' }
    const connectionError = connectionErrors.get(tabId)
    if (connectionError?.type === 'auth') return { kind: 'authentication-failed', message: connectionError.message }
    return { kind: 'disconnected', reason: connectionError?.message }
  }

  const terminalTabs: TerminalSessionTabModel[] = sessions.map(session => {
    const endpoint = parseConnectionHost(session.hostKey)
    const name = session.alias || (session.ordinal === 1 ? session.name : session.name + ' · ' + session.ordinal)
    const section = sessionSections.get(session.tabId) ?? session.initialSection
    return {
      id: session.tabId,
      configId: session.configId,
      name,
      description: connections.find(c => c.id === session.configId)?.description,
      alias: session.alias,
      ordinal: session.ordinal,
      label: session.alias || session.name,
      section: supportsSection(section, session.shell) ? section : 'dashboard',
      username: session.username,
      host: endpoint.host,
      port: endpoint.port,
      state: getConnectionState(session.tabId),
      dimensions: terminalDimensions.get(session.tabId),
      hasUnread: unreadSessions.has(session.tabId),
    }
  })

  const terminalTabStrip = sessions.length > 0 ? (
    <TerminalTabStrip
      sessions={terminalTabs}
      activeId={activeTabId}
      commandAvailable={activePanelSection === 'terminal'}
      connections={connections}
      onActivate={activateSession}
      onHome={() => setActiveTabId(null)}
      onSearch={() => activeTermRef.current?.openSearch()}
      onFocusTerminal={() => activeTermRef.current?.focus()}
      onTerminal={id => { navigateSession(id, 'terminal'); activateSession(id) }}
      onDuplicate={id => void duplicateSession(id)}
      onRename={(id, alias) => {
        sessionsRef.current = sessionsRef.current.map(session => session.tabId === id ? { ...session, alias } : session)
        setSessions(sessionsRef.current)
      }}
      onReconnect={id => void reconnectSession(id)}
      onClose={closeSession}
      onNewSession={requestNewSession}
      onConnect={connection => void handleDirectConnect(connection, undefined, 'terminal')}
      onOpenCommandPalette={() => activeTermRef.current?.openCommandPalette()}
      onOpenSnippets={() => activeTermRef.current?.openSnippets()}
      onReorder={reorderSessions}
    />
  ) : undefined

  const terminalOwnsConnectionStatus = activePanelSection === 'terminal' && activeSession !== null
  const visibleConnections = sessions.filter(session => session.configId !== activeSession?.configId || session.tabId === activeTabId)
  const connectedServerIds = Array.from(new Set(visibleConnections.filter(session => connectedTabIds.has(session.tabId)).map(session => session.configId)))
  const connectingServerIds = Array.from(new Set(visibleConnections.filter(session => connectingTabIds.has(session.tabId) || reconnectingSessions.has(session.tabId)).map(session => session.configId)))
  const showTopBar = Boolean(
    error ||
    updateStatus.phase === 'ready' ||
    (!terminalOwnsConnectionStatus && (reconnectingSessions.has(activeTabId || '') || toast || isDisconnected))
  )

  const navigateActive = (section: PanelSection) => {
    if (activeTabId) navigateSession(activeTabId, section)
  }

  return (
    <div data-section={activeSession ? activePanelSection : undefined} className={`app ${!activeSession ? 'home-mode' : sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <Sidebar
        connections={connections}
        onConnectionsChanged={async () => { await loadConnections() }}
        onSelect={handleSelectConnection}
        onConnect={handleSidebarConnect}
        onCreateConnection={handleCreateConnection}
        connectedIds={connectedServerIds}
        connectingIds={connectingServerIds}
        activeConfigId={activeSession?.configId ?? null}
        section={activePanelSection}
        shell={activeSession?.shell}
        navEnabled={activeSession !== null}
        onNavigate={navigateActive}
        theme={settings.theme}
        onToggleTheme={() => void handleUpdateSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' })}
        onAgent={setAgentPage}
        collapsed={!!activeSession && sidebarCollapsed}
        onToggleCollapsed={toggleSidebarCollapsed}
        newConnectionRequestId={newConnectionRequestId}
        editConnectionRequest={editConnectionRequest}
        onNewConnectionRequestHandled={requestId => setNewConnectionRequestId(current => current === requestId ? 0 : current)}
        onEditConnectionRequestHandled={requestId => setEditConnectionRequest(current => current?.requestId === requestId ? null : current)}
      />
      {agentPage !== null && <Suspense fallback={null}>
        <AgentSettings initialId={agentPage} connections={connections} onChanged={loadConnections} onClose={() => setAgentPage(null)} />
      </Suspense>}
      <main className="main-area">
        {showTopBar && <div className="top-bar">
          {error && <div className="notice-bar danger">
            <span>{error}</span>
            <button className="ui-icon-btn" aria-label={t('common.close')} onClick={() => setError('')}><Icon name="x" /></button>
          </div>}
          {!terminalOwnsConnectionStatus && activeTabId && reconnectingSessions.has(activeTabId) && (() => {
            const info = reconnectingSessions.get(activeTabId)!
            return (
              <div className="notice-bar warning">
                <span className="notice-spinner" />
                <span>[{info.name}] {t('common.reconnectAttempt', { attempt: info.attempt, max: settings.max_reconnect_attempts })}</span>
                <button className="ui-btn sm" onClick={() => cancelReconnect(activeTabId)}>{t('common.stop')}</button>
              </div>
            )
          })()}
          {!terminalOwnsConnectionStatus && toast && !reconnectingSessions.has(activeTabId || '') && !isDisconnected && (
            <div className="notice-bar info"><span>{toast}</span></div>
          )}
          {!terminalOwnsConnectionStatus && isDisconnected && (
            <div className="notice-bar danger">
              <span>{t('common.disconnectedBanner')}</span>
              {activeTabId && <button className="ui-btn sm" onClick={() => void reconnectSession(activeTabId)}>{t('common.connect')}</button>}
            </div>
          )}
          {updateStatus.phase === 'ready' && (
            <div className="notice-bar info">
              <span>{t('settings.downloaded', { version: updateStatus.version })}</span>
              <button className="ui-btn primary sm" onClick={() => void handleUpdate()}>{t('settings.restartNow')}</button>
            </div>
          )}
        </div>}

        {/* 错误对话框 */}
        {errorDialog?.visible && (
          <div className="ui-overlay" onClick={() => setErrorDialog(null)}>
            <div className="ui-dialog sm" onClick={(e) => e.stopPropagation()}>
              <div className="ui-dialog-header">
                <div className="ui-dialog-title">
                  <span className="ui-dialog-icon danger"><Icon name="power" size={16} /></span>
                  {t('errorDialog.connectionFailed')}
                </div>
                <button className="ui-icon-btn" onClick={() => setErrorDialog(null)} aria-label={t('common.close')}><Icon name="x" /></button>
              </div>
              <div className="ui-dialog-body">
                <p className="ui-dialog-text">{errorDialog.message}</p>
              </div>
              <div className="ui-dialog-footer">
                <span className="ui-spacer" />
                <button className="ui-btn primary" onClick={() => setErrorDialog(null)}>{t('common.close')}</button>
              </div>
            </div>
          </div>
        )}
        <TerminalWorkspace terminalMode={activePanelSection === 'terminal' && activeSession !== null} tabStrip={terminalTabStrip}>
          <div className="split-container">
            <div className="split-full">
              {sessions.map(s => (
              <div key={s.tabId} className={`server-session ${s.tabId === activeTabId ? 'active' : ''}`}>
                <Suspense fallback={<div className="workspace-loading" role="status">{t('common.loading')}</div>}>
                  <ServerPanel
                    sessionId={s.sessionId}
                    shell={s.shell}
                    connHost={s.hostKey}
                    connUsername={s.username}
                    section={sessionSections.get(s.tabId) || s.initialSection}
                    onNavigate={section => navigateSession(s.tabId, section)}
                    termRef={getTerminalRef(s.tabId)}
                    onPendingChange={(kind, busy) => {
                      if (busy) {
                        const pending = pendingWork.current.get(s.tabId) ?? new Set<string>()
                        pending.add(kind)
                        pendingWork.current.set(s.tabId, pending)
                      } else {
                        pendingWork.current.get(s.tabId)?.delete(kind)
                      }
                    }}
                    updateStatus={updateStatus}
                    onUpdate={() => void handleUpdate()}
                    appSettings={settings}
                    onToggleAutoReconnect={toggleAutoReconnect}
                    onUpdateSettings={handleUpdateSettings}
                    isSessionActive={s.tabId === activeTabId}
                    connectionState={getConnectionState(s.tabId)}
                    onReconnect={() => void reconnectSession(s.tabId)}
                    onCancelReconnect={() => cancelReconnect(s.tabId)}
                    onCloseSession={() => closeSession(s.tabId)}
                    onNewSession={requestNewSession}
                    onDuplicateSession={() => void duplicateSession(s.tabId)}
                    onCloseOtherSessions={() => closeOtherSessions(s.tabId)}
                    onNextSession={() => activateRelativeSession(1)}
                    onPreviousSession={() => activateRelativeSession(-1)}
                    onEditConnection={() => requestEditConnection(s.configId)}
                    onTerminalDimensionsChange={dimensions => updateTerminalDimensions(s.tabId, dimensions)}
                    onTerminalBackgroundOutput={() => markTerminalBackgroundOutput(s.tabId)}
                  />
                </Suspense>
              </div>
              ))}
              {!activeSession && (
                <div className="server-session active">
                  {!connectionsReady ? <div className="workspace-loading" role="status">{t('common.loading')}</div> : <ServerHome
                    connections={connections}
                    connectingIds={connectingServerIds}
                    connectedIds={connectedServerIds}
                    onConnect={(conn, target) => connectedServerIds.includes(conn.id)
                      ? handleSelectConnection(conn, target)
                      : handleSidebarConnect(conn, target)}
                    onEdit={conn => requestEditConnection(conn.id)}
                    onAgent={setAgentPage}
                    access={agentAccess}
                    onNew={requestNewSession}
                  />}
                </div>
              )}
            </div>
          </div>
        </TerminalWorkspace>
      </main>
    </div>
  )
}

export default App
