import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { ask } from '@tauri-apps/plugin-dialog'
import Icon from './icons'
import { matchesConnection } from './navigation'
import { ServerAvatar, type Connection } from './Sidebar'

interface Policy {
  level: string
  visible: string[]
  actions: string[]
  edit: boolean
  fields: string[]
  auto_connect: boolean
  confirm: boolean
  audit: boolean
  history: boolean
  expires: number
}

interface Profile {
  tags: string
  notes: string
  policy: Policy
}

interface LogRow {
  seq: number
  time: number
  id: string
  action: string
  success: boolean
  snapshot: Record<string, string> | null
}

export interface AgentState {
  global: { mode: string; future: boolean; create: boolean; delete: boolean; revision: number }
  servers: { id: string; revision: number; profile: Profile; effective: Policy; preview: unknown }[]
  command: string
  visible: string[]
  actions: string[]
  fields: string[]
}

interface Props {
  initialId: string
  connections: Connection[]
  onChanged: () => Promise<Connection[] | null>
  onClose: () => void
}

export default function AgentSettings({ initialId, connections, onChanged, onClose }: Props) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const [id, setId] = useState(initialId)
  const [data, setData] = useState<AgentState | null>(null)
  const [draft, setDraft] = useState<{ profile: Profile; description: string; revision: number } | null>(null)
  const [logs, setLogs] = useState<LogRow[] | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const server = connections.find(c => c.id === id)
  const current = data?.servers.find(c => c.id === id)
  const global = data?.global
  const profile = draft?.profile ?? current?.profile
  const policy = profile?.policy
  const description = draft?.description ?? server?.description ?? ''
  const g = global?.mode
  const levels = ['off', 'read', 'custom', 'full']
  const fieldLabels: Record<string, string> = {
    name: t('common.name'), username: t('common.username'), monitor: t('nav.monitor'), firewall: t('nav.firewall'),
    containers: 'Docker', docker: 'Docker', database: t('nav.database'), databases: t('nav.database'),
    exec: 'SSH / Shell', service: t('agent.services'), read: t('agent.readFiles'), write: t('agent.writeFiles'),
  }

  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  useEffect(() => {
    let active = true
    void invoke<AgentState>('agent_state').then(state => {
      if (active) setData(state)
    }).catch(e => { if (active) setError(String(e)) })
    return () => { active = false }
  }, [connections])

  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0
    setNotice('')
  }, [id, logs !== null])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 4000)
    return () => clearTimeout(timer)
  }, [notice])

  const back = async () => {
    if (busy) return
    if (logs) { setLogs(null); return }
    if (draft && !await ask(t('agent.discard'), { title: t('agent.title') })) return
    if (id && !initialId) { setDraft(null); setId(''); setError('') }
    else onClose()
  }

  const update = (changes: Partial<Policy>, meta: Partial<Profile> = {}, purpose = description) => {
    if (!current || !profile) return
    setNotice('')
    setDraft({
      revision: draft?.revision ?? current.revision, description: purpose,
      profile: { ...profile, ...meta, policy: { ...profile.policy, ...changes } },
    })
  }

  const run = async (command: string, args: Record<string, unknown> = {}) => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (command === 'copy') {
        await navigator.clipboard.writeText(JSON.stringify({ mcpServers: { ohmypanel: { type: 'stdio', command: data!.command, args: ['--mcp'] } } }, null, 2))
        setNotice(t('common.copied'))
      } else if (command === 'agent_install') {
        const path = await invoke<string>(command, args)
        setNotice(t('agent.installed') + ' · ' + path)
      } else if (command === 'agent_log') {
        const rows = await invoke<LogRow[]>(command, { id: id || null, ...args })
        setLogs(args.before ? [...logs!, ...rows] : rows)
      } else {
        if (command === 'agent_restore' && !await ask(t('agent.restoreHint'), { title: t('agent.restore') })) return
        await invoke(command, args)
        setDraft(null)
        setLogs(null)
        await onChanged()
        setData(await invoke<AgentState>('agent_state'))
        setNotice(t('agent.saved'))
      }
    } catch (e) {
      setError(String(e).includes('VERSION_CONFLICT') ? t('agent.conflict') : String(e))
    } finally {
      setBusy(false)
    }
  }

  const count = data?.servers.filter(c => c.effective.level !== 'off').length ?? 0
  const search = query.trim().toLocaleLowerCase()
  const filtered = connections.filter(c => matchesConnection(c, search) || data?.servers.find(s => s.id === c.id)?.profile.tags.toLocaleLowerCase().includes(search))
  const expiry = policy?.expires ? new Date(policy.expires * 1000) : null
  return (
    <dialog ref={dialog} className="ui-overlay agent-page" aria-labelledby="agent-heading"
      onCancel={e => { e.preventDefault(); void back() }}>
      <header className="agent-bar">
        <button className="ui-btn ghost" disabled={busy} onClick={() => void back()}>
          <Icon name="chevronLeft" />{t('common.back')}
        </button>
        <div className="agent-divider" />
        <Icon name="agent" size={20} />
        <h1 id="agent-heading">{t('agent.title')}</h1>
        <span className="ui-spacer" />
        {!logs && <button className="ui-btn ghost" disabled={busy || !!draft} onClick={() => void run('agent_log')}>
          <Icon name="clock" />{t('agent.log')}
        </button>}
        {id && !logs && <button className="ui-btn primary" disabled={busy || !draft} onClick={() => void run('agent_save_profile', { id, ...draft })}>
          <Icon name="check" />{busy ? t('common.saving') : t('common.save')}
        </button>}
      </header>
      {(error || notice) && <div className={error ? 'agent-alert error' : 'agent-alert'} role={error ? 'alert' : 'status'}>
        {error || notice}
        {error && <button className="ui-btn sm" onClick={async () => {
          if (draft && !await ask(t('agent.discard'))) return
          setDraft(null); setError(''); await onChanged()
        }}>{t('common.refresh')}</button>}
      </div>}
      <div className="agent-scroll" ref={viewport}>
        {!data && !error && <div className="workspace-loading">{t('common.loading')}</div>}
        {data && global && <fieldset className="agent-content" disabled={busy}>
          {logs ? <section className="agent-box">
            <h2>{t('agent.log')} {server?.name}</h2>
            {!logs.length && <p>{t('common.noData')}</p>}
            {logs.map(row => {
              const conn = connections.find(c => c.id === row.id)
              const entry = data.servers.find(s => s.id === row.id)
              return <div className="agent-record" key={row.seq}>
                <div className="agent-row">
                  <Icon name={row.success ? 'check' : 'x'} className={row.success ? 'ok' : 'failed'} />
                  <time>{new Date(row.time * 1000).toLocaleString()}</time>
                  <strong>{conn?.name || conn?.host || row.id || 'MCP'}</strong>
                  <code>{row.action}</code>
                </div>
                {row.snapshot && <details>
                  <summary>{t('agent.history')}</summary>
                  <pre>{JSON.stringify(row.snapshot, null, 2)}</pre>
                  {entry && <button className="ui-btn sm" onClick={() => void run('agent_restore', { id: row.id, revision: entry.revision, seq: row.seq })}>{t('agent.restore')}</button>}
                </details>}
              </div>
            })}
            {!!logs.length && logs.length % 100 === 0 && <button className="ui-btn" onClick={() => void run('agent_log', { before: logs.at(-1)?.seq })}>{t('agent.more')}</button>}
          </section> : !id ? <>
            <div className="agent-heading">
              <div><h2>{t('agent.global')}</h2>
                <p>{t('agent.local')}</p></div>
              <span className="agent-status" data-access={g}><Icon name="shield" />{count} / {connections.length} {t('agent.authorized')}</span>
            </div>
            <section className="agent-box">
              <div className="agent-modes">
                {['off', 'individual', 'read', 'full'].map((mode, i) =>
                  <button key={mode} type="button" data-access={mode} aria-pressed={g === mode}
                    onClick={() => void run('agent_set_global', { settings: { ...global, mode, refresh_scope: true, ...(mode === 'full' ? { create: true, delete: true } : {}) } })}>
                    <Icon name={(['power', 'settings', 'eye', 'agent'] as const)[i]} size={18} />
                    {t('agent.mode_' + mode)}
                  </button>
                )}
              </div>
              <p className="agent-hint">{t('agent.globalHint')}</p>
              <div className="agent-checks">
                {(['future', 'create', 'delete'] as const).map(key => {
                  const disabled = key !== 'future' && (g === 'off' || g === 'read')
                  return <label className="ui-check" key={key}><input type="checkbox" checked={!disabled && global[key]} disabled={disabled}
                    onChange={e => void run('agent_set_global', { settings: { ...global, [key]: e.target.checked } })} />{t('agent.' + key)}</label>
                })}
              </div>
              {global.delete && (g === 'full' || g === 'individual') && <p className="agent-warning">{t('agent.deleteHint')}</p>}
            </section>
            <div className="agent-columns">
              <section className="agent-box agent-directory">
                <h3><Icon name="server" />{t('sidebar.servers')}</h3>
                <label className="ui-search"><Icon name="search" />
                  <input type="search" aria-label={t('common.search')} value={query} placeholder={t('agent.search')} onChange={e => setQuery(e.target.value)} />
                </label>
                {filtered.map(conn => {
                  const entry = data.servers.find(item => item.id === conn.id)
                  const level = entry?.effective.level ?? 'off'
                  return <button key={conn.id} className="agent-server" onClick={() => setId(conn.id)}>
                    <ServerAvatar name={conn.name || conn.host} />
                    <span className="agent-name"><strong>{conn.name || conn.host}</strong><small>{conn.description || conn.username + '@' + conn.host}</small></span>
                    <span className="agent-status" data-access={level}>{t('agent.' + level)}</span><Icon name="chevronRight" />
                  </button>
                })}
                {!filtered.length && <p>{t('common.noData')}</p>}
              </section>
              <section className="agent-box">
                <h3><Icon name="plug" />{t('agent.clients')}</h3>
                <p>{t('agent.clientHint')}</p>
                {['Codex', 'Claude Code', 'Cursor'].map(client =>
                  <div key={client} className="agent-client"><strong>{client}</strong>
                    <button className="ui-btn sm" onClick={() => void run('agent_install', { client })}>{t('agent.install')}</button></div>)}
                <button className="ui-btn" onClick={() => void run('copy')}><Icon name="copy" />{t('agent.copy')}</button>
                <code className="agent-path">{data.command} --mcp</code>
              </section>
            </div>
          </> : current && profile && policy && server ? <>
            <div className="agent-heading">
              <ServerAvatar name={server.name || server.host} size="lg" />
              <div><h2>{server.name || server.host}</h2><p dir="ltr">{server.username}@{server.host}:{server.port}</p></div>
              <span className="agent-status" data-access={current.effective.level}>{t('agent.effective')} · {t('agent.' + current.effective.level)}</span>
            </div>
            {g !== 'individual' && <div className="agent-message"><Icon name="info" />{t('agent.override', { mode: t('agent.mode_' + g) })}</div>}
            <div className="agent-columns detail">
              <div className="agent-stack">
                <section className="agent-box">
                  <h3><Icon name="shield" />{t('agent.access')}</h3>
                  <div className="agent-modes compact">
                    {levels.map(level => <button key={level} data-access={level} aria-pressed={policy.level === level} onClick={() => update({ level })}>{t('agent.' + level)}</button>)}
                  </div>
                  {policy.level === 'full' && <p className="agent-warning">{t('agent.fullHint')}</p>}
                  {(['visible', 'actions', 'fields'] as const).map(group =>
                    <div className="agent-group" key={group}>
                      {group === 'fields' ? <label className="ui-check"><input type="checkbox" disabled={policy.level === 'read' || policy.level === 'off'}
                        checked={policy.level !== 'read' && policy.level !== 'off' && policy.edit} onChange={e => update({ edit: e.target.checked })} />
                        <strong>{t('agent.edit')}</strong></label> : <strong>{t('agent.' + group)}</strong>}
                      {(group !== 'fields' || (policy.level !== 'read' && policy.level !== 'off' && policy.edit)) && <div className="agent-checks">
                        {data[group].map(key => {
                          const action = group === 'actions'
                          const locked = action && (policy.level !== 'custom' || key === 'exec')
                          const checked = action && policy.level !== 'custom' ? policy.level === 'full' : policy[group].includes(key)
                          return <label className="ui-check" key={key}><input type="checkbox" checked={checked} disabled={locked}
                            onChange={e => update({ [group]: e.target.checked ? [...policy[group], key] : policy[group].filter(k => k !== key) })} />
                            {fieldLabels[key] || t('agent.' + key)}</label>
                        })}
                      </div>}
                      {group === 'actions' && policy.level === 'custom' && <p>{t('agent.transferHint')}</p>}
                    </div>
                  )}
                </section>
                <section className="agent-box">
                  <h3><Icon name="lock" />{t('agent.controls')}</h3>
                  <div className="agent-checks">
                    {(['auto_connect', 'confirm', 'audit', 'history'] as const).map(key =>
                      <label className="ui-check" key={key}><input type="checkbox" checked={policy[key]} onChange={e => update({ [key]: e.target.checked })} />
                        {t('agent.' + key)}</label>)}
                  </div>
                  <label className="ui-field"><span className="ui-label">{t('agent.expires')}</span>
                    <input className="ui-input" type="datetime-local" value={expiry ? new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''}
                      onChange={e => update({ expires: e.target.value ? Math.floor(new Date(e.target.value).getTime() / 1000) : 0 })} />
                  </label>
                </section>
              </div>
              <div className="agent-stack">
                <section className="agent-box">
                  <h3><Icon name="fileText" />{t('agent.context')}</h3>
                  <label className="ui-field"><span className="ui-label">{t('agent.description')}</span>
                    <input className="ui-input" value={description} maxLength={1024} placeholder={t('agent.example')} onChange={e => update({}, {}, e.target.value)} /></label>
                  <label className="ui-field"><span className="ui-label">{t('agent.tags')}</span>
                    <input className="ui-input" value={profile.tags} maxLength={512} onChange={e => update({}, { tags: e.target.value })} /></label>
                  <label className="ui-field"><span className="ui-label">{t('agent.notes')} · Markdown</span>
                    <textarea className="ui-input" value={profile.notes} placeholder={t('agent.notesHint')} onChange={e => update({}, { notes: e.target.value })} /></label>
                </section>
                <details className="agent-box agent-preview">
                  <summary>{t('agent.preview')}</summary>
                  {current.preview ? <pre>{JSON.stringify(current.preview, null, 2)}</pre> : <p>{t('agent.off')}</p>}
                </details>
              </div>
            </div>
          </> : <p>{t('common.noData')}</p>}
        </fieldset>}
      </div>
    </dialog>
  )
}
