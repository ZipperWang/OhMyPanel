import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import TerminalTab from './TerminalTab'
import TerminalContextMenu from './TerminalContextMenu'
import Icon from '../icons'
import { matchesConnection } from '../navigation'
import './TerminalTabStrip.css'
import { terminalCssVariables } from './terminalTheme'
import type { TerminalSavedConnection, TerminalSessionTabModel } from './types'

interface TerminalTabStripProps {
  sessions: TerminalSessionTabModel[]
  connections: TerminalSavedConnection[]
  activeId: string | null
  commandAvailable: boolean
  onActivate: (id: string) => void
  onHome: () => void
  onSearch: () => void
  onTerminal: (id: string) => void
  onFocusTerminal: () => void
  onDuplicate: (id: string) => void
  onReconnect: (id: string) => void
  onRename: (id: string, alias: string) => void
  onClose: (id: string) => void
  onNewSession: () => void
  onConnect: (connection: TerminalSavedConnection) => void
  onOpenCommandPalette: () => void
  onOpenSnippets: () => void
  onReorder: (fromId: string, toId: string) => void
}

export default function TerminalTabStrip({ sessions, connections, activeId, commandAvailable, onActivate, onHome, onSearch, onTerminal, onFocusTerminal, onDuplicate, onReconnect, onRename, onClose, onNewSession, onConnect, onOpenCommandPalette, onOpenSnippets, onReorder }: TerminalTabStripProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [available, setAvailable] = useState(0)
  const [first, setFirst] = useState(0)
  const overflow = sessions.length > 1 && sessions.length * 154 > available
  const visible = overflow ? Math.max(1, Math.floor((available - 56) / 154)) : sessions.length
  const start = Math.max(0, Math.min(first, sessions.length - visible))
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [context, setContext] = useState<{ id: string; x: number; y: number } | null>(null)
  const draggingId = useRef<string | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const activeIndex = sessions.findIndex(session => session.id === activeId)
  const target = context && sessions.find(session => session.id === context.id)
  const ids = sessions.map(session => session.id).join(',')
  const filter = query.trim().toLocaleLowerCase()
  const openTabs = menuOpen ? sessions.filter(item => matchesConnection(item, filter)) : []
  const saved = menuOpen ? connections.filter(item => matchesConnection(item, filter)) : []
  const resultCount = openTabs.length + saved.length

  const activateRelative = (offset: number) => {
    if (sessions.length < 2 && activeId) return
    const index = !activeId && offset < 0 ? 0 : activeIndex
    onActivate(sessions[(index + offset + sessions.length) % sessions.length].id)
  }

  const toggleMenu = () => {
    setContext(null)
    setQuery('')
    setHighlight(Math.max(activeIndex, 0))
    setMenuOpen(!menuOpen)
    if (menuOpen && activeId) onActivate(activeId)
  }

  useEffect(() => {
    if (context && !target) setContext(null)
    if (renamingId && !sessions.some(session => session.id === renamingId)) setRenamingId(null)
  }, [context, target, renamingId, sessions])

  const handleKeys = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return
    if (renamingId || context || document.querySelector('.ui-overlay, .server-session.active .terminal-modal-backdrop, .server-session.active .fb-dialog-overlay')) return
    const key = event.key.toLowerCase()
    if (event.shiftKey && key === 'k') {
      event.preventDefault()
      event.stopPropagation()
      toggleMenu()
      return
    }
    if (menuOpen) return
    if (key === 't' && event.shiftKey && activeId) {
      event.preventDefault()
      event.stopPropagation()
      onDuplicate(activeId)
      return
    }
    const previous = key === 'pageup' || (key === 'tab' && event.shiftKey)
    if (key === 'tab' || key === 'pageup' || key === 'pagedown') {
      event.preventDefault()
      event.stopPropagation()
      activateRelative(previous ? -1 : 1)
    }
  })

  const scrollTabs = useEffectEvent((direction: number) => {
    if (!overflow || renamingId) return
    setFirst(Math.max(0, Math.min(start + direction, sessions.length - visible)))
  })

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const measure = () => setAvailable(list.clientWidth - 34)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    let distance = 0
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (!delta) return
      event.preventDefault()
      if (Math.sign(delta) !== Math.sign(distance)) distance = 0
      distance += delta * (event.deltaMode === 1 ? 32 : 1)
      if (Math.abs(distance) < 48) return
      scrollTabs(Math.sign(distance))
      distance = 0
    }
    const keydown = (event: KeyboardEvent) => handleKeys(event)
    window.addEventListener('keydown', keydown, true)
    list.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      window.removeEventListener('keydown', keydown, true)
      list.removeEventListener('wheel', wheel)
    }
  }, [])

  useLayoutEffect(() => {
    setFirst(current => Math.max(0, Math.min(
      Math.max(current, activeIndex - visible + 1), activeIndex, sessions.length - visible,
    )))
  }, [activeId, activeIndex, ids, visible])

  useEffect(() => {
    if (!menuOpen && !context) return
    const close = (event: MouseEvent) => {
      const element = event.target as HTMLElement
      if (!menuRef.current?.contains(element)) setMenuOpen(false)
      if (!element.closest('.terminal-context-menu')) setContext(null)
    }
    window.addEventListener('mousedown', close, true)
    return () => window.removeEventListener('mousedown', close, true)
  }, [menuOpen, context])

  useLayoutEffect(() => {
    if (!menuOpen) return
    if (highlight >= resultCount && highlight > 0) setHighlight(Math.max(0, resultCount - 1))
    menuRef.current?.querySelector<HTMLElement>('.highlighted')?.scrollIntoView({ block: 'nearest' })
  }, [menuOpen, highlight, resultCount])

  return (
    <div className={'terminal-tab-strip' + (overflow ? ' overflowing' : '')} style={terminalCssVariables} ref={stripRef}>
      <button className={'terminal-strip-button servers' + (!activeId ? ' active' : '')} onClick={onHome}
        aria-pressed={!activeId} title={t('terminal.tabs.savedServers')} aria-label={t('terminal.tabs.savedServers')}>
        <Icon name="server" size={17} />
      </button>
      <div className="terminal-tab-region" ref={listRef}>
        <button className="terminal-tab-mobile-nav previous" onClick={() => activateRelative(-1)} disabled={sessions.length < 2} title={t('terminal.actions.previousSession') + ' · Ctrl+Shift+Tab'} aria-label={t('terminal.actions.previousSession')}><Icon name="chevronLeft" /></button>
        <div className="terminal-tab-list" role="tablist" aria-label={t('terminal.tabs.openSessions')}
          onKeyDown={event => {
            if (renamingId || event.altKey || event.metaKey || event.ctrlKey) return
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            if (event.key === 'Home') onActivate(sessions[0].id)
            else if (event.key === 'End') onActivate(sessions[sessions.length - 1].id)
            else activateRelative(event.key === 'ArrowLeft' ? -1 : 1)
          }}
        >
          {sessions.slice(start, start + visible).map(session => (
            <TerminalTab
              key={session.id}
              session={session}
              active={session.id === activeId}
              renaming={renamingId === session.id}
              onActivate={() => onActivate(session.id)}
              onOpenTerminal={() => onTerminal(session.id)}
              onClose={() => onClose(session.id)}
              onRename={(alias, restoreFocus) => {
                if (renamingId !== session.id) {
                  setRenamingId(session.id)
                  return
                }
                if (alias !== undefined) onRename(session.id, alias)
                setRenamingId(null)
                if (activeId === session.id && (restoreFocus || alias === undefined)) {
                  requestAnimationFrame(() => {
                    if (document.activeElement === document.body) onFocusTerminal()
                  })
                }
              }}
              onContextMenu={(x, y) => {
                const rect = stripRef.current!.getBoundingClientRect()
                setContext({ id: session.id, x: Math.max(0, Math.min(x - rect.left, rect.width - 226)), y: y - rect.top })
              }}
              onDragStart={() => { draggingId.current = session.id }}
              onDragEnd={() => { draggingId.current = null }}
              onDrop={() => {
                const from = draggingId.current
                if (from && from !== session.id) onReorder(from, session.id)
                draggingId.current = null
              }}
            />
          ))}
        </div>
        <button className="terminal-tab-mobile-nav next" onClick={() => activateRelative(1)} disabled={sessions.length < 2} title={t('terminal.actions.nextSession') + ' · Ctrl+Tab'} aria-label={t('terminal.actions.nextSession')}><Icon name="chevronRight" /></button>
        {activeId && <button className="terminal-strip-button add" onClick={() => onDuplicate(activeId)} title={t('terminal.tabs.newTerminal') + ' · Ctrl+Shift+T'} aria-label={t('terminal.tabs.newTerminal')}><Icon name="plus" /></button>}
      </div>
      {commandAvailable && <>
        <button className="terminal-strip-button" onClick={onSearch} title={t('terminal.actions.searchOutput') + ' · Ctrl+Shift+F'} aria-label={t('terminal.actions.searchOutput')}><Icon name="search" /></button>
        <button className="terminal-strip-button snippets" onClick={onOpenSnippets} title={t('terminal.snippets.title')} aria-label={t('terminal.snippets.title')}><Icon name="fileText" /></button>
        <button className="terminal-strip-button command" onClick={onOpenCommandPalette} title={t('terminal.palette.title') + ' · Ctrl+Shift+P'} aria-label={t('terminal.palette.title')}><Icon name="more" /></button>
      </>}
      <div className="terminal-session-menu-wrap" ref={menuRef}>
        <button className={'terminal-strip-button switcher' + (menuOpen ? ' active' : '')} onClick={toggleMenu}
          title={t('terminal.tabs.sessionMenu') + ' · Ctrl+Shift+K'} aria-label={t('terminal.tabs.sessionMenu')} aria-expanded={menuOpen}>
          <Icon name="layers" size={15} /><span>{sessions.length}</span><Icon name="chevronDown" size={13} />
        </button>
        {menuOpen && (
          <div className="terminal-session-menu" onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') {
              event.preventDefault()
              toggleMenu()
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              if (resultCount) setHighlight((highlight + (event.key === 'ArrowUp' ? -1 : 1) + resultCount) % resultCount)
            } else if (event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT') {
              event.preventDefault()
              menuRef.current?.querySelector<HTMLButtonElement>('.highlighted')?.click()
            }
          }}>
            <div className="terminal-session-filter">
              <input autoFocus type="text" value={query} placeholder={t('terminal.tabs.search')} aria-label={t('terminal.tabs.search')}
                onChange={event => { setQuery(event.currentTarget.value); setHighlight(0) }} />
              <kbd>Esc</kbd>
            </div>
            <div className="terminal-session-results">
              {openTabs.length > 0 && <div className="terminal-session-menu-title">{t('terminal.tabs.openSessions')}</div>}
              {openTabs.map((session, index) => (
                <button key={session.id} className={highlight === index ? 'highlighted' : ''} aria-current={session.id === activeId}
                  onClick={() => { setMenuOpen(false); onActivate(session.id) }}>
                  <span className={'terminal-tab-status ' + session.state.kind} />
                  <span className="terminal-session-label">
                    <strong dir="auto">{session.name}</strong>
                    <small dir="ltr">{session.username}@{session.host}:{session.port}</small>
                  </span>
                  {session.hasUnread && <span className="terminal-tab-unread" aria-label={t('terminal.status.newOutput')} />}
                  {session.id === activeId && <Icon name="check" size={15} />}
                </button>
              ))}
              {!!saved.length && <div className="terminal-session-menu-title">{t('terminal.tabs.savedServers')}</div>}
              {saved.map((connection, index) => (
                <button key={connection.id} className={highlight === index + openTabs.length ? 'highlighted' : ''}
                  onClick={() => { setMenuOpen(false); onConnect(connection) }}>
                  <Icon name="plus" size={14} />
                  <span className="terminal-session-label">
                    <strong dir="auto">{connection.name || connection.host}</strong>
                    <small dir="ltr">{connection.username}@{connection.host}:{connection.port}</small>
                  </span>
                </button>
              ))}
              {!resultCount && <div className="terminal-session-menu-empty">{t('terminal.search.noResults')}</div>}
            </div>
            <button className="terminal-session-new" onClick={() => { setMenuOpen(false); onNewSession() }}>
              <Icon name="server" size={15} /><strong>{t('terminal.actions.newSession')}</strong>
            </button>
          </div>
        )}
      </div>
      {target && context && <TerminalContextMenu x={context.x} y={context.y}
        onClose={(restore = true) => { setContext(null); if (restore && activeId) onActivate(activeId) }}
        items={[
          { id: 'terminal', label: t('terminal.tabs.openTerminal'), onSelect: () => onTerminal(target.id) },
          { id: 'duplicate', label: t('terminal.tabs.newTerminal'), onSelect: () => onDuplicate(target.id) },
          { id: 'rename', label: t('terminal.tabs.rename'), onSelect: () => setRenamingId(target.id) },
          { id: 'reconnect', label: t('terminal.actions.reconnectCurrent'), disabled: target.state.kind === 'connecting' || target.state.kind === 'reconnecting', onSelect: () => onReconnect(target.id) },
          { id: 'separator', separator: true },
          { id: 'close', label: t('terminal.tabs.closeNamed', { name: target.name }), onSelect: () => onClose(target.id) },
        ]}
      />}
    </div>
  )
}
