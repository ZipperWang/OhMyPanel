import Icon from '../icons'
import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'

interface WindowsService {
  name: string
  display_name: string
  status_text: string
  startup_type: string
  can_stop: boolean
}

type ServiceAction = 'start' | 'stop' | 'restart'

export default function WindowsServices({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation()
  const [services, setServices] = useState<WindowsService[]>([])
  const [search, setSearch] = useState('')
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState<{ name: string; action: ServiceAction } | null>(null)

  useEffect(() => {
    if (!sessionId) return
    let current = true
    setLoading(true)
    invoke<WindowsService[]>('server_get_service_statuses', { sessionId })
      .then(rows => { if (current) setServices(rows) })
      .catch(reason => { if (current) setError(String(reason)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [sessionId, revision])

  const applyAction = async () => {
    if (!selection || !sessionId || busy) return
    setBusy(true)
    setError('')
    try {
      await invoke('server_service_action', { sessionId, service: selection.name, action: selection.action })
    } catch (reason) {
      setError(String(reason))
    } finally {
      setSelection(null)
      setLoading(true)
      setRevision(previous => previous + 1)
      setBusy(false)
    }
  }

  if (!sessionId) return <div className="sp-empty">{t('common.connectFirst')}</div>
  const query = search.trim().toLowerCase()
  const visible = services.filter(service => service.name.toLowerCase().includes(query) || service.display_name.toLowerCase().includes(query))
  const states: Record<string, string> = { Running: 'common.running', Stopped: 'common.stopped' }
  const startup: Record<string, string> = { Manual: 'windows.manual', Automatic: 'windows.automatic', Disabled: 'common.disabled' }

  return (
    <div className="firewall-panel">
      <div className="page-header">
        <h1 className="page-title"><Icon name="server" className="panel-symbol" size={37} />{t('windows.services')}</h1>
        <button className="ui-btn" disabled={loading || busy} onClick={() => { setError(''); setRevision(value => value + 1) }}>
          <Icon name="refresh" size={15} className={loading ? 'spin' : ''} />{t('common.refresh')}
        </button>
      </div>
      <div className="fw-toolbar">
        <input className="fw-search" type="search" aria-label={t('common.search')} placeholder={t('common.search')}
          value={search} onChange={event => setSearch(event.target.value)} />
      </div>
      {error && <p className="firewall-error" role="alert">{error}</p>}
      {visible.length > 0 ? <div className="table-wrapper">
        <table className="data-table">
          <thead><tr>
            <th>{t('common.name')}</th><th>{t('common.status')}</th><th>{t('windows.startupType')}</th><th>{t('common.actions')}</th>
          </tr></thead>
          <tbody>{visible.map(service => (
            <tr key={service.name}>
              <td>{service.display_name}{service.name !== service.display_name && <div className="settings-muted">{service.name}</div>}</td>
              <td>{states[service.status_text] ? t(states[service.status_text]) : service.status_text}</td>
              <td>{startup[service.startup_type] ? t(startup[service.startup_type]) : service.startup_type || '—'}</td>
              <td><div className="firewall-header-actions">
                {(['start', 'stop', 'restart'] as const).map(action => {
                  const enabled = action === 'start'
                    ? service.status_text === 'Stopped' && service.startup_type !== 'Disabled'
                    : service.can_stop && (action !== 'restart' || service.startup_type !== 'Disabled')
                  return <button className="ui-btn sm" key={action} disabled={loading || busy || !enabled}
                    onClick={() => setSelection({ name: service.name, action })}>{t('common.' + action)}</button>
                })}
              </div></td>
            </tr>
          ))}</tbody>
        </table>
      </div> : <div className="sp-empty">{t(loading ? 'common.loading' : 'common.noData')}</div>}
      {selection && <div className="firewall-confirm-overlay">
        <div className="firewall-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="windows-service-confirm">
          <p id="windows-service-confirm">{t('windows.confirmService', { action: t('common.' + selection.action), name: selection.name })}</p>
          <div className="firewall-confirm-actions">
            <button className="ui-btn" disabled={busy} onClick={() => setSelection(null)}>{t('common.cancel')}</button>
            <button className="ui-btn primary" disabled={busy} onClick={() => void applyAction()}>{t(busy ? 'common.loading' : 'common.confirm')}</button>
          </div>
        </div>
      </div>}
    </div>
  )
}
