import Icon from '../icons'
import { useState, useEffect, useCallback, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen, emit } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-shell'
import { useTranslation } from 'react-i18next'

interface SiteInfo {
  domain: string
  root: string
  config_path: string
  ssl: boolean
  php_version: string
  enabled: boolean
  created_at: number
}

interface SslPanelProps {
  sessionId: string | null
}

interface SslLog {
  domain: string
  lines: string[]
  status: 'idle' | 'installing' | 'done' | 'error'
}

export default function SslPanel({ sessionId }: SslPanelProps) {
  const { t } = useTranslation()
  const [sites, setSites] = useState<SiteInfo[]>([])
  const [search, setSearch] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [logs, setLogs] = useState<Record<string, SslLog>>({})
  const logEndRef = useRef<HTMLDivElement>(null)

  const fetchSites = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError('')
    try {
      const result = await invoke<SiteInfo[]>('server_list_sites', { sessionId })
      setSites(result)
    } catch (reason) {
      setError(String(reason))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => { fetchSites() }, [fetchSites])

  // 监听 ssl-install-progress 事件
  useEffect(() => {
    if (!sessionId) return
    const unlisten = listen<{ sessionId: string; domain: string; line: string; status: string }>(
      'ssl-install-progress',
      (event) => {
        if (event.payload.sessionId !== sessionId) return
        const { domain, line, status } = event.payload
        setLogs(prev => {
          const entry = prev[domain] || { domain, lines: [], status: 'idle' }
          return {
            ...prev,
            [domain]: {
              ...entry,
              lines: [...entry.lines, line],
              status: status as SslLog['status'],
            }
          }
        })
      }
    )
    return () => { unlisten.then(fn => fn()) }
  }, [sessionId])

  // 监听 ssl-installed 事件以刷新站点列表
  useEffect(() => {
    if (!sessionId) return
    const unlisten = listen<{ sessionId: string; domain: string }>(
      'ssl-installed',
      (event) => {
        if (event.payload.sessionId === sessionId) {
          fetchSites()
        }
      }
    )
    return () => { unlisten.then(fn => fn()) }
  }, [sessionId, fetchSites])

  // 自动将日志滚动到底部
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  const handleInstall = async (domain: string) => {
    if (!sessionId) return
    setLogs(prev => ({
      ...prev,
      [domain]: { domain, lines: [t('ssl.startingSetup', { domain })], status: 'installing' }
    }))
    try {
      await invoke<string>('server_setup_ssl', { sessionId, domain })
      // 通知其他面板刷新站点列表
      await emit('ssl-installed', { sessionId, domain })
    } catch (e) {
      setLogs(prev => {
        const entry = prev[domain] || { domain, lines: [], status: 'idle' }
        return {
          ...prev,
          [domain]: {
            ...entry,
            lines: [...entry.lines, String(e)],
            status: 'error',
          }
        }
      })
    }
  }

  if (!sessionId) {
    return <div className="sp-empty">{t('ssl.connectToManage')}</div>
  }

  // 查找有活动日志的域名
  const activeLog = Object.values(logs).find(l => l.status === 'installing')
    || Object.values(logs).find(l => l.status !== 'idle')
  const matchingSites = sites.filter(site => site.domain.toLowerCase().includes(search.trim().toLowerCase()))

  return (
    <div className="ssl-panel">
      <div className="panel-header">
        <h2><Icon name="lock" className="panel-symbol" size={37} />{t('ssl.title')}</h2>
        <div className="sites-header-actions">
          <input className="sites-search" type="search" placeholder={t('sites.searchDomain')} aria-label={t('sites.searchDomain')}
            value={search} onChange={event => setSearch(event.target.value)} />
          <button className="svc-cfg-btn" onClick={fetchSites} disabled={loading}>
            <Icon name="refresh" size={15} className={loading ? 'spin' : ''} />{t('common.refresh')}
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error" role="alert">{t('common.failedToLoad', { error })}</div>}
      {matchingSites.length === 0 && !loading && !error && (
        <div className="sp-empty" role="status">{t(sites.length ? 'terminal.search.noResults' : 'ssl.noSites')}</div>
      )}

      <div className="sites-grid">
        {matchingSites.map(site => (
          <div key={site.domain} className={`site-card ${site.ssl ? 'running' : ''}`}>
            <div className="site-card-header">
              <div className="site-domain">
                <Icon name={site.ssl ? 'lock' : 'globe'} className="site-symbol" size={28} />
                <span className="site-domain-text">{site.domain}</span>
                {site.ssl ? (
                  <span className="site-ssl-badge">SSL</span>
                ) : (
                  <span className="site-ssl-badge missing">{t('ssl.noSsl')}</span>
                )}
              </div>
            </div>
            <div className="site-card-body">
              <div className="site-info-row">
                <span className="site-info-value mono" title={site.root}>{site.root}</span>
              </div>
            </div>
            {!site.ssl && (
              <div className="site-card-actions">
                <button
                  className="svc-cfg-btn primary"
                  onClick={() => handleInstall(site.domain)}
                  disabled={logs[site.domain]?.status === 'installing'}
                >
                  {logs[site.domain]?.status === 'installing' ? t('ssl.installing') : t('ssl.freeInstall')}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      {activeLog && (
        <div className="ssl-log-section">
          <div className="ssl-log-header">
            <span>{activeLog.domain}</span>
            {activeLog.status === 'installing' && <div className="install-spinner" />}
            {activeLog.status === 'done' && <span style={{ color: 'var(--green)' }}>Done</span>}
            {activeLog.status === 'error' && <span style={{ color: 'var(--red)' }}>Error</span>}
          </div>
          <div className="install-log">
            {activeLog.lines.map((line, i) => (
              <div
                className={`install-log-line${activeLog.status === 'error' && i === activeLog.lines.length - 1 ? ' error' : ''}`}
                key={i}
              >
                {line}
              </div>
            ))}
            <div ref={logEndRef} />
          </div>
        </div>
      )}

      <div style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.8 }}>
        <div>{t('ssl.infoNotice')} <a href="#" onClick={(e) => { e.preventDefault(); open('https://letsencrypt.org/') }} style={{ color: 'var(--accent)' }}>https://letsencrypt.org/</a></div>
        <div style={{ color: 'var(--yellow)', fontWeight: 600 }}>{t('ssl.infoWarning')}</div>
      </div>
    </div>
  )
}
