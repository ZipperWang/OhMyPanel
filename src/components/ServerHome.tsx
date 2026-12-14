import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from './icons'
import { matchesConnection } from './navigation'
import { ServerAvatar, serverHue, type Connection } from './Sidebar'

interface ServerHomeProps {
  connections: Connection[]
  connectingIds: string[]
  connectedIds: string[]
  onConnect: (conn: Connection, section?: 'terminal' | 'files') => void
  onEdit: (conn: Connection) => void
  onAgent: (id: string) => void
  access: Record<string,string>
  onNew: () => void
}

export default function ServerHome({ connections, connectingIds, connectedIds, onConnect, onEdit, onNew, onAgent, access }: ServerHomeProps) {
  const { t } = useTranslation()
  const searchRef = useRef<HTMLInputElement>(null)
  const cards = useRef<HTMLDivElement>(null)
  const previousPositions = useRef(new Map<Element, DOMRect>())
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | 'pinned' | 'connected'>('all')
  const [cursor, setCursor] = useState(-1)
  const [copy, setCopy] = useState<{ id: string; failed: boolean } | null>(null)
  const [pinned, setPinned] = useState<string[]>(() => {
    try {
      const ids = JSON.parse(localStorage.getItem('pinned_servers') || '[]')
      if (Array.isArray(ids)) return ids.filter(id => typeof id === 'string')
    } catch {}
    return []
  })
  const [list, setList] = useState(() => {
    try { return localStorage.getItem('server_view') === 'list' } catch { return false }
  })
  const favorites = new Set(pinned)
  const connected = new Set(connectedIds)
  const scopes = [
    { key: 'all', label: t('home.all'), count: connections.length },
    { key: 'pinned', label: t('home.pinned'), count: connections.filter(conn => favorites.has(conn.id)).length },
    { key: 'connected', label: t('sidebar.connected'), count: connections.filter(conn => connected.has(conn.id)).length },
  ] as const
  const filter = query.trim().toLocaleLowerCase()
  const visible = connections.filter(conn => {
    if (scope === 'pinned' && !favorites.has(conn.id)) return false
    if (scope === 'connected' && !connected.has(conn.id)) return false
    return matchesConnection(conn, filter)
  }).sort((a, b) => Number(favorites.has(b.id)) - Number(favorites.has(a.id)))

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f' || !searchRef.current) return
      if (document.querySelector('.ui-overlay, .terminal-session-menu')) return
      event.preventDefault()
      searchRef.current.select()
    }
    window.addEventListener('keydown', focusSearch)
    return () => window.removeEventListener('keydown', focusSearch)
  }, [])

  useEffect(() => {
    if (!copy) return
    const timer = setTimeout(() => setCopy(null), 1500)
    return () => clearTimeout(timer)
  }, [copy])

  useLayoutEffect(() => {
    if (cursor >= 0) cards.current?.children[cursor]?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  useLayoutEffect(() => {
    for (const [card, before] of previousPositions.current) {
      if (!card.isConnected) continue
      const after = card.getBoundingClientRect()
      if (before.left === after.left && before.top === after.top) continue
      card.animate([
        { transform: `translate(${before.left - after.left}px, ${before.top - after.top}px)` },
        { transform: 'none' },
      ], { duration: 220, easing: 'cubic-bezier(.16, 1, .3, 1)' })
    }
    previousPositions.current.clear()
  }, [pinned])

  if (!connections.length) {
    return (
      <section className="home">
        <div className="home-empty">
          <div className="home-empty-art" aria-hidden="true" />
          <h1 className="page-title">{t('home.emptyTitle')}</h1>
          <p>{t('home.emptyHint')}</p>
          <button className="ui-btn primary" onClick={onNew}>
            <Icon name="plus" />{t('sidebar.newConnection')}
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="home">
      <div className="home-heading">
        <div className="home-title-line">
          <h1 className="page-title">{t('home.title')}</h1>
          <span>{t('sidebar.serverCount', { count: connections.length })}</span>
        </div>
        <label className="ui-search">
          <Icon name="search" />
          <input ref={searchRef} type="search" value={query} spellCheck={false} aria-keyshortcuts="Control+f"
            aria-label={t('home.search')} placeholder={t('home.search')}
            onChange={event => { setQuery(event.target.value); setCursor(-1) }}
            onBlur={() => setCursor(-1)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') { setQuery(''); setCursor(-1) }
              if (visible.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                event.preventDefault()
                setCursor(event.key === 'ArrowDown' ? (cursor + 1) % visible.length : cursor <= 0 ? visible.length - 1 : cursor - 1)
              }
              const target = visible.length === 1 ? visible[0] : visible[cursor]
              if (event.key === 'Enter' && target && !connectingIds.includes(target.id)) onConnect(target)
            }}
          />
          {!query && <kbd>Ctrl+F</kbd>}
        </label>
        <button className="ui-btn primary" onClick={onNew}>
          <Icon name="plus" size={17} />{t('sidebar.newConnection')}
        </button>
      </div>
      <div className="home-tools">
        <div className="home-scopes">
          {scopes.map(item => (
            <button key={item.key} className={`home-${item.key}`} aria-pressed={item.key === scope}
              onClick={() => { setScope(item.key); setCursor(-1) }}>
              {item.label}<span>{item.count}</span>
            </button>
          ))}
        </div>
        <div className="ui-view-switch">
          {(['grid', 'list'] as const).map(view => (
            <button key={view} className="ui-icon-btn" aria-pressed={list === (view === 'list')}
              title={t('common.' + view)} aria-label={t('common.' + view)}
              onClick={() => {
                setList(view === 'list')
                try { localStorage.setItem('server_view', view) } catch {}
              }}>
              <Icon name={view === 'list' ? 'list' : 'dashboard'} />
            </button>
          ))}
        </div>
      </div>
      {!visible.length && (
        <div className="home-empty no-results">
          <Icon name={scope === 'pinned' && !query ? 'star' : 'search'} size={26} />
          <p role="status">{t('terminal.search.noResults')}</p>
          <button className="ui-btn" onClick={() => { setQuery(''); setScope('all'); searchRef.current?.focus() }}>
            {t('home.reset')}
          </button>
        </div>
      )}
      <div ref={cards} className={list ? 'home-grid list' : 'home-grid'}>
        {visible.map((conn, index) => {
          const online = connected.has(conn.id)
          const connecting = !online && connectingIds.includes(conn.id)
          const favorite = favorites.has(conn.id)
          const name = conn.name || conn.host
          const level = access[conn.id] || 'off'
          const agentTitle = t('agent.title') + ' · ' + t('agent.' + level)
          const address = `${conn.username}@${conn.host}:${conn.port}`
          const copyResult = copy?.id === conn.id ? t(copy.failed ? 'home.copyFailed' : 'common.copied') : ''
          const auth = conn.auth_type === 'password' ? t('sidebar.password') : conn.auth_type === 'managed_key_password' ? t('sidebar.managedPassword') : 'SSH Key'
          return (
            <article key={conn.id} className={`home-card${cursor === index ? ' highlighted' : ''}`} aria-label={name}
              style={{ '--tile-hue': serverHue(name), '--reveal': Math.min(index, 5) } as React.CSSProperties}
              onDoubleClick={event => {
                if (!connecting && !(event.target as Element).closest('button, .home-address')) onConnect(conn)
              }}>
              <div className="home-card-top">
                <ServerAvatar name={name} size="lg" />
                <div className="home-card-text">
                  <h2 className="home-card-name" dir="auto" title={name}>{name}</h2>
                  {conn.description && <div className="home-purpose" dir="auto" title={conn.description}>{conn.description}</div>}
                  <span className="home-card-auth" title={auth}>
                    <Icon name={conn.auth_type === 'password' ? 'lock' : 'key'} size={13} />
                    <span>{auth}</span>
                  </span>
                </div>
                <button className="ui-icon-btn home-agent" data-access={level} title={agentTitle} aria-label={agentTitle} onClick={() => onAgent(conn.id)}>
                  <Icon name="agent" size={17} />
                </button>
                <button className="ui-icon-btn home-star" aria-pressed={favorite}
                  title={t(favorite ? 'home.unpin' : 'home.pin')} aria-label={t(favorite ? 'home.unpin' : 'home.pin')}
                  onClick={() => {
                    if (cards.current && visible.length <= 80 && typeof Element.prototype.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                      for (const card of cards.current.children) previousPositions.current.set(card, card.getBoundingClientRect())
                    }
                    const ids = favorite ? pinned.filter(id => id !== conn.id) : [...pinned, conn.id]
                    setPinned(ids)
                    try { localStorage.setItem('pinned_servers', JSON.stringify(ids)) } catch {}
                  }}>
                  <Icon name="star" />
                </button>
                <button className="ui-icon-btn" onClick={() => onEdit(conn)} title={t('common.edit')} aria-label={t('common.edit')}>
                  <Icon name="pencil" size={15} />
                </button>
              </div>
              <div className="home-address">
                <span dir="ltr" title={address}>{address}</span>
                <button className="ui-icon-btn sm" title={copyResult || t('home.copyAddress')} aria-label={t('home.copyAddress')}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(address)
                      setCopy({ id: conn.id, failed: false })
                    } catch {
                      setCopy({ id: conn.id, failed: true })
                    }
                  }}>
                  <Icon name={copyResult ? copy?.failed ? 'x' : 'check' : 'copy'} size={14} />
                </button>
                {copyResult && <span className="home-feedback" role="status">{copyResult}</span>}
              </div>
              <div className="home-card-bottom">
                <button className="ui-btn primary" onClick={() => onConnect(conn)} disabled={connecting}>
                  {online && <span className="status-dot connected" title={t('sidebar.connected')} />}
                  {connecting ? t('common.connecting') : t(online ? 'files.open' : 'common.connect')}
                  <Icon name={connecting ? 'refresh' : 'arrowRight'} className={connecting ? 'spin' : ''} size={15} />
                </button>
                <button className="ui-btn ghost" disabled={connecting} onClick={() => onConnect(conn, 'terminal')}>
                  <Icon name="terminal" />{t('nav.terminal')}
                </button>
                <button className="ui-btn ghost" disabled={connecting} onClick={() => onConnect(conn, 'files')}>
                  <Icon name="folder" />{t('nav.files')}
                </button>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
