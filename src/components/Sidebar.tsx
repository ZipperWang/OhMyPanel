import { useState, useEffect, useLayoutEffect, useRef, useCallback, useId } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { open as openExternal } from '@tauri-apps/plugin-shell'
import { useTranslation } from 'react-i18next'
import Icon from './icons'
import ConnectionDialog, { type ConnectionDraft } from './ConnectionDialog'
import { DISCUSSIONS_URL, NAV_GROUPS, matchesConnection, supportsSection, type RemoteShell, type PanelSection } from './navigation'

export interface Connection {
  id: string
  name: string
  description?: string
  revision?: number
  host: string
  port: number
  username: string
  auth_type: string
  key_path?: string
  password?: string
  remember_me?: boolean
}

interface SidebarProps {
  connections: Connection[]
  onConnectionsChanged: () => Promise<void> | void
  onSelect: (conn: Connection) => void
  onConnect: (conn: Connection) => void
  onCreateConnection: (data: ConnectionDraft) => Promise<void>
  connectedIds?: string[]
  connectingIds?: string[]
  activeConfigId?: string | null
  section: PanelSection
  navEnabled: boolean
  shell?: RemoteShell
  onNavigate: (section: PanelSection) => void
  theme: string
  onToggleTheme: () => void
  onAgent: (id: string) => void
  collapsed: boolean
  onToggleCollapsed: () => void
  newConnectionRequestId?: number
  editConnectionRequest?: { id: string; requestId: number } | null
  onNewConnectionRequestHandled?: (requestId: number) => void
  onEditConnectionRequestHandled?: (requestId: number) => void
}

interface ContextMenu {
  x: number
  y: number
  conn: Connection
}

export const LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'ru', label: 'Русский' },
  { code: 'pt', label: 'Português' },
  { code: 'ar', label: 'العربية' },
]

const AVATAR_HUES = [218, 256, 193, 166, 28, 342, 204, 271, 229, 181, 21]

// ponytail：根据名称生成稳定的头像色相，方便在多台服务器间快速辨认
export function serverHue(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0
  return AVATAR_HUES[Math.abs(hash) % AVATAR_HUES.length]
}

export function ServerAvatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  const id = useId()
  return (
    <span aria-hidden="true" className={`server-avatar ${size}`} style={{ '--avatar-hue': serverHue(name) } as React.CSSProperties}>
      <svg viewBox="0 0 48 48" fill="none">
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="var(--rack-top)" />
            <stop offset="1" stopColor="var(--rack-light)" />
          </linearGradient>
          <linearGradient id={id + '-face'} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="var(--rack-mid)" />
            <stop offset="1" stopColor="var(--rack-base)" />
          </linearGradient>
        </defs>
        {[15, 0].map(offset => (
          <g key={offset} transform={`translate(0 ${offset})`}>
            <path d="M4 15.5q0-1.6 1.2-3l5.2-6q1.2-1.5 3.6-1.5h20q2.4 0 3.6 1.5l5.2 6q1.2 1.4 1.2 3v7q0 4-4 4H8q-4 0-4-4Z" fill={`url(#${id})`} />
            <rect x="4" y="13" width="40" height="14" rx="4" fill={`url(#${id}-face)`} />
            <path d="M5.5 15Q6 13.5 9 13.5h30q2.5 0 3.5 1.5" stroke="white" strokeOpacity=".38" />
            <path d="M10 20h11" stroke="white" strokeOpacity=".87" strokeWidth="2.4" strokeLinecap="round" />
            <circle cx="32" cy="20" r="1.5" fill="white" fillOpacity=".5" />
            <circle cx="38" cy="20" r="1.5" fill="white" />
          </g>
        ))}
      </svg>
    </span>
  )
}

function usePopover() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])
  return { open, setOpen, ref }
}

export default function Sidebar({
  connections, onConnectionsChanged, onSelect, onConnect, onCreateConnection, connectedIds, connectingIds, activeConfigId,
  section, navEnabled, shell, onNavigate, theme, onToggleTheme, onAgent, collapsed, onToggleCollapsed,
  newConnectionRequestId = 0, editConnectionRequest, onNewConnectionRequestHandled, onEditConnectionRequestHandled,
}: SidebarProps) {
  const { t, i18n } = useTranslation()
  const [contextMenu, setContextMenu] = useState<ContextMenu | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string } | null>(null)
  const [editing, setEditing] = useState<Connection | null>(null)
  const [creating, setCreating] = useState<ConnectionDraft | null>(null)
  const switcher = usePopover()
  const [query, setQuery] = useState('')
  const filter = query.trim().toLocaleLowerCase()
  const visible = switcher.open ? connections.filter(conn => matchesConnection(conn, filter)) : []
  const langMenu = usePopover()
  const navRef = useRef<HTMLElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const confirmRef = useRef<HTMLDialogElement>(null)
  const lastNewConnectionRequestRef = useRef(0)
  const lastEditConnectionRequestRef = useRef<number | null>(null)
  const onNewConnectionRequestHandledRef = useRef(onNewConnectionRequestHandled)
  const onEditConnectionRequestHandledRef = useRef(onEditConnectionRequestHandled)

  useLayoutEffect(() => {
    const dialog = confirmRef.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [confirmDelete])

  useEffect(() => {
    onNewConnectionRequestHandledRef.current = onNewConnectionRequestHandled
    onEditConnectionRequestHandledRef.current = onEditConnectionRequestHandled
  }, [onNewConnectionRequestHandled, onEditConnectionRequestHandled])

  useLayoutEffect(() => {
    const nav = navRef.current
    const active = nav?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!nav || !active) return
    const position = () => {
      nav.style.setProperty('--nav-y', `${active.offsetTop}px`)
      nav.style.setProperty('--nav-h', `${active.offsetHeight}px`)
    }
    position()
    active.scrollIntoView({ block: 'nearest' })
    const observer = new ResizeObserver(position)
    observer.observe(nav)
    observer.observe(active)
    return () => observer.disconnect()
  }, [navEnabled, section, shell, collapsed])

  const openNewConnection = useCallback(() => {
    setEditing(null)
    setConfirmDelete(null)
    setContextMenu(null)
    switcher.setOpen(false)
    setCreating({ name: '', host: '', port: 22, username: 'root', auth_type: 'password', password: '', remember_me: true })
  }, [switcher.setOpen])

  const openEditor = useCallback(async (conn: Connection) => {
    switcher.setOpen(false)
    setContextMenu(null)
    setCreating(null)
    setConfirmDelete(null)
    // 编辑前重新读取，确保拿到最新的凭据配置
    const list = await invoke<Connection[]>('config_list').catch(() => [] as Connection[])
    const fresh = list.find(item => item.id === conn.id)
    setEditing(fresh ? { ...fresh } : { ...conn })
  }, [switcher.setOpen])

  // 点击外部时关闭上下文菜单
  useEffect(() => {
    if (!contextMenu) return
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setContextMenu(null)
    }
    window.addEventListener('mousedown', handleClick)
    return () => window.removeEventListener('mousedown', handleClick)
  }, [contextMenu])

  useEffect(() => {
    if (newConnectionRequestId <= 0) {
      lastNewConnectionRequestRef.current = 0
      return
    }
    if (lastNewConnectionRequestRef.current === newConnectionRequestId) return
    lastNewConnectionRequestRef.current = newConnectionRequestId
    openNewConnection()
    onNewConnectionRequestHandledRef.current?.(newConnectionRequestId)
  }, [newConnectionRequestId, openNewConnection])

  useEffect(() => {
    if (!editConnectionRequest) {
      lastEditConnectionRequestRef.current = null
      return
    }
    if (lastEditConnectionRequestRef.current === editConnectionRequest.requestId) return
    lastEditConnectionRequestRef.current = editConnectionRequest.requestId
    const { id, requestId } = editConnectionRequest
    const target = connections.find(item => item.id === id)
    const done = () => onEditConnectionRequestHandledRef.current?.(requestId)
    if (target) void openEditor(target).finally(done)
    else {
      invoke<Connection[]>('config_list')
        .then(list => {
          const found = list.find(item => item.id === id)
          if (found) setEditing({ ...found })
        })
        .catch(() => {})
        .finally(done)
    }
  }, [editConnectionRequest?.id, editConnectionRequest?.requestId]) // eslint-disable-line

  const handleDelete = async (id: string) => {
    const result = await invoke<{ remoteKeyRevoked: boolean; warning?: string }>('config_delete', { id })
    setConfirmDelete(null)
    setEditing(null)
    await onConnectionsChanged()
    if (result.warning) window.alert(result.warning)
  }

  const handleSaveEdit = async (draft: ConnectionDraft) => {
    await invoke('config_save', { connection: draft })
    setEditing(null)
    await onConnectionsChanged()
  }

  const handleSaveAndConnect = async (draft: ConnectionDraft) => {
    await invoke('config_save', { connection: draft })
    setEditing(null)
    await onConnectionsChanged()
    // 通过自定义事件触发重连
    window.dispatchEvent(new CustomEvent('sidebar-reconnect-after-edit', { detail: { conn: draft } }))
  }

  const handleCreate = async (draft: ConnectionDraft) => {
    await onCreateConnection(draft)
    setCreating(null)
  }

  const statusOf = (id: string) => {
    if (connectedIds?.includes(id)) return 'connected'
    if (connectingIds?.includes(id)) return 'connecting'
    return 'idle'
  }

  const toggleConnection = (conn: Connection) => {
    if (statusOf(conn.id) === 'connected') {
      window.dispatchEvent(new CustomEvent('sidebar-disconnect', { detail: { configId: conn.id } }))
    } else {
      onConnect(conn)
    }
  }

  const activeConn = connections.find(conn => conn.id === activeConfigId) ?? null
  const activeStatus = activeConn ? statusOf(activeConn.id) : 'idle'

  return (
    <aside className={`sb ${collapsed ? 'collapsed' : ''}`}>
      <div className="sb-brand">
        <img className="sb-logo" src="/app-icon.png" alt="" draggable={false} />
        <span className="sb-brand-name">OhMyPanel</span>
        {navEnabled && <button className="ui-icon-btn sb-collapse" onClick={onToggleCollapsed} title={collapsed ? t('sidebar.expand') : t('sidebar.collapse')} aria-label={collapsed ? t('sidebar.expand') : t('sidebar.collapse')}>
          <Icon name="panelLeft" />
        </button>}
      </div>

      {navEnabled && <>
        <div className="sb-switcher-wrap" ref={switcher.ref}>
          <button
            className={`sb-switcher ${switcher.open ? 'open' : ''}`}
            onClick={() => { setQuery(''); switcher.setOpen(!switcher.open) }}
            aria-expanded={switcher.open}
            aria-label={activeConn ? t('sidebar.selectServer') + ' · ' + (activeConn.name || activeConn.host) : t('sidebar.selectServer')}
            title={activeConn ? `${activeConn.name || activeConn.host} · ${activeConn.username}@${activeConn.host}` : t('sidebar.servers')}
          >
            <span className="sb-current">
              {activeConn ? <ServerAvatar name={activeConn.name || activeConn.host} /> : <span className="server-avatar md empty"><Icon name="server" size={15} /></span>}
              {activeConn && <span className={`status-dot ${activeStatus}`} title={t(activeStatus === 'connected' ? 'sidebar.connected' : activeStatus === 'connecting' ? 'common.connecting' : 'sidebar.notConnected')} />}
            </span>
            <span className="sb-switcher-text">
              <span className="sb-switcher-name">{activeConn ? (activeConn.name || activeConn.host) : t('sidebar.selectServer')}</span>
              <span className="sb-switcher-sub">
                {activeConn ? (
                  <bdi dir="ltr">{activeConn.username}@{activeConn.host}</bdi>
                ) : t('sidebar.serverCount', { count: connections.length })}
              </span>
            </span>
            <Icon name="chevronsUpDown" className="sb-switcher-caret" />
          </button>

          {switcher.open && (
            <div className="ui-popover sb-switcher-menu">
              <label className="ui-search">
                <Icon name="search" size={15} />
                <input autoFocus type="search" aria-label={t('home.search')} placeholder={t('home.search')}
                  value={query} onChange={event => setQuery(event.target.value)}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing) return
                    if (event.key === 'Enter' && visible.length === 1) {
                      switcher.setOpen(false)
                      onSelect(visible[0])
                    }
                  }} />
              </label>
              <div className="sb-server-list">
                {connections.length === 0 && <div className="ui-popover-empty">{t('sidebar.clickToAdd')}</div>}
                {connections.length > 0 && !visible.length && <div className="ui-popover-empty">{t('terminal.search.noResults')}</div>}
                {visible.map(conn => {
                  const status = statusOf(conn.id)
                  return (
                    <div
                      key={conn.id}
                      data-conn-id={conn.id}
                      className={`sb-server ${conn.id === activeConfigId ? 'active' : ''}`}
                      onContextMenu={event => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY, conn }) }}
                    >
                      <button className="sb-server-select" onClick={() => { switcher.setOpen(false); onSelect(conn) }}>
                        <ServerAvatar name={conn.name || conn.host} size="sm" />
                        <span className="sb-server-text">
                          <span className="sb-server-name">{conn.name || conn.host}</span>
                          <span className="sb-server-sub" dir="ltr">{conn.username}@{conn.host}{conn.port !== 22 ? `:${conn.port}` : ''}</span>
                        </span>
                      </button>
                      <span className={`status-dot ${status}`} title={status === 'connected' ? t('sidebar.connected') : status === 'connecting' ? t('common.connecting') : t('sidebar.notConnected')} />
                      <span className="sb-server-actions">
                        <button
                          className="ui-icon-btn sm"
                          onClick={() => void openEditor(conn)}
                          title={t('common.edit')}
                          aria-label={t('common.edit')}
                        >
                          <Icon name="pencil" size={14} />
                        </button>
                        <button
                          className={`ui-icon-btn sm ${status === 'connected' ? 'danger' : ''}`}
                          onClick={() => toggleConnection(conn)}
                          disabled={status === 'connecting'}
                          title={status === 'connected' ? t('common.disconnect') : t('common.connect')}
                          aria-label={status === 'connected' ? t('common.disconnect') : t('common.connect')}
                        >
                          <Icon name="power" size={14} />
                        </button>
                      </span>
                    </div>
                  )
                })}
              </div>
              <button className="ui-popover-action" onClick={openNewConnection}>
                <Icon name="plus" />
                {t('sidebar.newConnection')}
              </button>
            </div>
          )}
        </div>

        <nav ref={navRef} className="sb-nav">
          <span className="sb-highlight" aria-hidden="true" />
          {NAV_GROUPS.map(group => (
            <div className={`sb-nav-group ${group.key}`} key={group.key} role="group" aria-label={t(group.labelKey)}>
              <div className="sb-nav-label">{t(group.labelKey)}</div>
              {group.items.filter(item => supportsSection(item.key, shell)).map(item => (
                <button
                  key={item.key}
                  className={`sb-nav-item ${section === item.key ? 'active' : ''}`}
                  onClick={() => onNavigate(item.key)}
                  title={t(item.labelKey)}
                  aria-label={t(item.labelKey)}
                  aria-current={section === item.key ? 'page' : undefined}
                >
                  <Icon name={item.icon} size={17} />
                  <span className="sb-nav-text">{t(item.labelKey)}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
      </>}

      <div className="sb-footer">
        <button className="ui-icon-btn sb-agent" onClick={() => onAgent('')} title={t('agent.title')} aria-label={t('agent.title')}>
          <Icon name="agent" size={17} />{!navEnabled && <span>Agent</span>}
        </button>
        <button className="ui-icon-btn sb-theme" onClick={onToggleTheme} title={theme === 'dark' ? t('settings.light') : t('settings.dark')} aria-label={t('settings.theme')} aria-pressed={theme === 'dark'}>
          <Icon key={theme} name={theme === 'dark' ? 'sun' : 'moon'} />
        </button>
        <div className="sb-lang" ref={langMenu.ref}>
          <button className={`ui-icon-btn ${langMenu.open ? 'active' : ''}`} onClick={() => langMenu.setOpen(!langMenu.open)} title={t('sidebar.language')} aria-label={t('sidebar.language')} aria-expanded={langMenu.open}>
            <Icon name="languages" />
            {!navEnabled && <><span>{LANGUAGES.find(lang => lang.code === i18n?.language)?.label}</span><Icon name="chevronDown" size={13} /></>}
          </button>
          {langMenu.open && (
            <div className="ui-popover sb-lang-menu">
              {LANGUAGES.map(language => (
                <button
                  key={language.code}
                  className={`ui-menu-item ${i18n.language === language.code ? 'active' : ''}`}
                  onClick={() => {
                    i18n.changeLanguage(language.code)
                    invoke('ui_state_set', { key: 'language', value: language.code }).catch(() => {})
                    langMenu.setOpen(false)
                  }}
                >
                  <span>{language.label}</span>
                  {i18n.language === language.code && <Icon name="check" size={14} />}
                </button>
              ))}
            </div>
          )}
        </div>
        <button className="ui-icon-btn" onClick={() => openExternal(DISCUSSIONS_URL)} title={t('nav.discussions')} aria-label={t('nav.discussions')}>
          <Icon name="message" />
        </button>
      </div>

      {/* 上下文菜单 */}
      {contextMenu && (
        <div ref={menuRef} className="ui-popover ui-context-menu" style={{ left: contextMenu.x, top: contextMenu.y }}>
          <button className="ui-menu-item" onClick={() => { toggleConnection(contextMenu.conn); setContextMenu(null); switcher.setOpen(false) }}>
            <Icon name="power" size={14} />
            <span>{statusOf(contextMenu.conn.id) === 'connected' ? t('common.disconnect') : t('common.connect')}</span>
          </button>
          <button className="ui-menu-item" onClick={() => { onAgent(contextMenu.conn.id); setContextMenu(null); switcher.setOpen(false) }}>
            <Icon name="agent" size={14} />
            <span>{t('agent.title')}</span>
          </button>
          <button className="ui-menu-item" onClick={() => void openEditor(contextMenu.conn)}>
            <Icon name="pencil" size={14} />
            <span>{t('common.edit')}</span>
          </button>
          <div className="ui-menu-divider" />
          <button
            className="ui-menu-item danger"
            onClick={() => {
              setConfirmDelete({ id: contextMenu.conn.id, name: contextMenu.conn.name || contextMenu.conn.host })
              setContextMenu(null)
              switcher.setOpen(false)
            }}
          >
            <Icon name="trash" size={14} />
            <span>{t('common.delete')}</span>
          </button>
        </div>
      )}

      {editing && (
        <ConnectionDialog
          key={`edit-${editing.id}`}
          mode="edit"
          initial={editing}
          onCancel={() => setEditing(null)}
          onSave={handleSaveEdit}
          onSaveAndConnect={handleSaveAndConnect}
          onDelete={() => setConfirmDelete({ id: editing.id, name: editing.name || editing.host })}
        />
      )}
      {creating && (
        <ConnectionDialog
          key="create"
          mode="create"
          initial={creating}
          onCancel={() => setCreating(null)}
          onSave={handleCreate}
        />
      )}

      {/* 确认删除对话框 */}
      {confirmDelete && (
        <dialog className="ui-overlay" aria-labelledby="delete-title" ref={confirmRef}
          onClick={() => setConfirmDelete(null)} onCancel={event => { event.preventDefault(); setConfirmDelete(null) }}>
          <div className="ui-dialog sm" onClick={e => e.stopPropagation()}>
            <div className="ui-dialog-header">
              <div className="ui-dialog-title" id="delete-title">
                <span className="ui-dialog-icon danger"><Icon name="trash" /></span>{t('sidebar.confirmDelete')}
              </div>
            </div>
            <div className="ui-dialog-body">
              <p className="ui-dialog-text">{t('sidebar.deleteConfirmMsg', { name: confirmDelete.name })}</p>
            </div>
            <div className="ui-dialog-footer">
              <span className="ui-spacer" />
              <button className="ui-btn" onClick={() => setConfirmDelete(null)}>{t('common.cancel')}</button>
              <button className="ui-btn danger" onClick={() => handleDelete(confirmDelete.id)}>{t('common.delete')}</button>
            </div>
          </div>
        </dialog>
      )}
    </aside>
  )
}
