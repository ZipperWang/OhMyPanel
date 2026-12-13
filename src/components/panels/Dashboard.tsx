import { useState, useEffect, useRef, useCallback } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getVersion } from '@tauri-apps/api/app'
import { open } from '@tauri-apps/plugin-shell'
import { useTranslation } from 'react-i18next'
import type { ReactNode } from 'react'
import Icon, { type IconName } from '../icons'

interface OsInfo {
  distro: string
  version: string
  codename: string
  family: string
  kernel: string
  arch: string
  hostname: string
}

interface DiskInfo {
  filesystem: string
  size: string
  used: string
  available: string
  use_percent: string
  mount: string
}

interface SystemInfo {
  os: OsInfo
  uptime: string
  load_avg: string
  cpu_model: string
  cpu_cores: number
  cpu_percent?: number
  mem_total_mb: number
  mem_used_mb: number
  mem_free_mb: number
  swap_total_mb: number
  swap_used_mb: number
  disks: DiskInfo[]
}

interface ServiceStatus {
  name: string
  active: boolean
  status_text: string
  version: string
}

interface DashboardProps {
  sessionId: string | null
  isActive?: boolean
  onNavigate?: (section: string) => void
}

function formatMb(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${mb} MB`
}

function percentBar(used: number, total: number): { percent: number; color: string } {
  if (total === 0) return { percent: 0, color: 'var(--accent-strong)' }
  const pct = Math.round((used / total) * 100)
  return { percent: pct, color: levelColor(pct) }
}

function levelColor(pct: number): string {
  return pct > 90 ? 'var(--red)' : pct > 70 ? 'var(--yellow)' : 'var(--accent)'
}

// 关于文案中的 **文本** 渲染为加粗
function renderEmphasis(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, index) =>
    part.startsWith('**') && part.endsWith('**') ? <strong key={index}>{part.slice(2, -2)}</strong> : part,
  )
}

function StatTile({ icon, label, value, percent, color, detail }: { icon: IconName; label: string; value: string; percent?: number; color?: string; detail?: string }) {
  return (
    <div className="dash-stat">
      <div className="dash-stat-head">
        <div className="dash-stat-label" title={label}>{label}</div>
        <div className="dash-stat-value" style={{ color: percent && percent > 70 ? color : undefined }}>
          {value.endsWith('%') ? <>{value.slice(0, -1)}<span>%</span></> : value}
        </div>
        <div className="dash-stat-ring" style={{ color }}>
          <svg viewBox="0 0 64 64" aria-hidden="true">
            <circle cx="32" cy="32" r="21" fill="currentColor" fillOpacity=".085" />
            <circle cx="32" cy="32" r="28" fill="none" stroke="var(--bg-subtle)" strokeWidth="5" />
            <circle className="dash-arc" cx="32" cy="32" r="28" pathLength="100" fill="none" stroke="currentColor" strokeWidth="5"
              strokeLinecap={percent ? 'round' : 'butt'} strokeDasharray={`${Math.min(Math.max(percent || 0, 0), 100)} 100`} transform="rotate(-90 32 32)" />
          </svg>
          <Icon name={icon} size={20} />
        </div>
      </div>
      {detail && <div className="dash-stat-detail" title={detail}>{detail}</div>}
    </div>
  )
}

export default function Dashboard({ sessionId, isActive = true, onNavigate }: DashboardProps) {
  const { t } = useTranslation()
  const [sysInfo, setSysInfo] = useState<SystemInfo | null>(null)
  const [services, setServices] = useState<ServiceStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [serviceError, setServiceError] = useState('')
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)
  const [appVersion, setAppVersion] = useState('')

  useEffect(() => { getVersion().then(setAppVersion).catch(() => {}) }, [])

  const pending = useRef(false)
  const fetchData = useCallback(async () => {
    if (!sessionId || !isActive || document.hidden || pending.current) return
    pending.current = true
    setLoading(true)
    setError('')
    try {
      const [info, svcs] = await Promise.allSettled([
        invoke<SystemInfo>('server_get_system_info', { sessionId }),
        invoke<ServiceStatus[]>('server_get_service_statuses', { sessionId }),
      ])
      if (info.status === 'rejected') throw info.reason
      setSysInfo(info.value)
      setLastRefresh(new Date())
      setServices(svcs.status === 'fulfilled' ? svcs.value : [])
      setServiceError(svcs.status === 'rejected' ? String(svcs.reason) : '')
    } catch (e) {
      setError(String(e))
    } finally {
      pending.current = false
      setLoading(false)
    }
  }, [sessionId, isActive])

  useEffect(() => {
    if (!sessionId || !isActive) return
    let interval: ReturnType<typeof setInterval> | undefined
    const refresh = () => {
      clearInterval(interval)
      if (document.hidden) return
      void fetchData()
      interval = setInterval(fetchData, 30_000)
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [fetchData, sessionId, isActive])

  if (!sessionId) {
    return <div className="sp-empty">{t('dashboard.connectToView')}</div>
  }

  if (loading && !sysInfo) {
    return (
      <div className="sp-dashboard dash-skeleton" role="status" aria-label={t('dashboard.loadingSystem')}>
        <h1 className="page-title">{t('dashboard.title')}</h1>
        <div className="dash-stats" aria-hidden="true">
          {[0, 1, 2, 3].map(item => <div key={item} className="dash-stat"><span /><span /><span /></div>)}
        </div>
        <div className="dash-grid" aria-hidden="true">
          {[0, 1].map(item => <div className="sp-card" key={item}><span /><span /><span /><span /><span /><span /></div>)}
        </div>
      </div>
    )
  }

  if (error && !sysInfo) {
    return (
      <div className="sp-error">
        <p>{t('common.failedToLoad', { error })}</p>
        <button className="sp-retry-btn" onClick={fetchData}>{t('common.retry')}</button>
      </div>
    )
  }

  const mem = sysInfo ? percentBar(sysInfo.mem_used_mb, sysInfo.mem_total_mb) : null
  const swap = sysInfo ? percentBar(sysInfo.swap_used_mb, sysInfo.swap_total_mb) : null
  const cpu = sysInfo && sysInfo.cpu_percent != null ? percentBar(sysInfo.cpu_percent, 100) : null
  const busiestDisk = sysInfo?.disks.reduce<DiskInfo | undefined>((max, disk) =>
    !max || parseInt(disk.use_percent) > parseInt(max.use_percent) ? disk : max, undefined)

  // 对 MySQL/MariaDB 服务去重
  const displayServices = services.filter(s => {
    if (s.name === 'mysql' && services.some(x => x.name === 'mysqld' && x.active)) return false
    return true
  })

  const serviceLabel = (name: string) => {
    const map: Record<string, string> = {
      nginx: 'Nginx',
      mysqld: 'MySQL',
      mariadb: 'MariaDB',
      mysql: 'MySQL',
      'php-fpm': 'PHP-FPM',
      redis: 'Redis',
    }
    return map[name] || name
  }

  const infoRows: [string, string][] = sysInfo ? [
    [t('dashboard.os'), `${sysInfo.os.distro} ${sysInfo.os.version}`],
    [t('dashboard.kernel'), sysInfo.os.kernel],
    [t('dashboard.architecture'), sysInfo.os.arch],
    [t('dashboard.hostname'), sysInfo.os.hostname],
    [t('dashboard.uptime'), sysInfo.uptime],
    ...(sysInfo.load_avg ? [[t('dashboard.loadAverage'), sysInfo.load_avg] as [string, string]] : []),
  ] : []

  return (
    <div className="sp-dashboard">
      <div className="page-header">
        <div className="dash-identity">
          <h1 className="page-title"><Icon name="dashboard" className="panel-symbol" size={38} />{t('dashboard.title')}</h1>
          <p className="page-subtitle">
            {sysInfo ? <><span className="status-dot connected" title={t('sidebar.connected')} />{sysInfo.os.hostname} · {sysInfo.os.distro} {sysInfo.os.version}</> : t('dashboard.welcome')}
          </p>
        </div>
        <div className="dash-actions">
          <button className="ui-btn dash-refresh" onClick={fetchData} disabled={loading} title={t('common.refresh')} aria-label={t('common.refresh')}>
            <Icon name="refresh" size={15} className={loading ? 'spin' : undefined} />
            {lastRefresh && <time title={t('common.lastRefresh')}>{lastRefresh.toLocaleTimeString()}</time>}
          </button>
          {onNavigate && <>
            <button className="ui-btn" onClick={() => onNavigate('monitor')}><Icon name="activity" />{t('nav.monitor')}</button>
            <button className="ui-btn" onClick={() => onNavigate('files')}><Icon name="folder" />{t('nav.files')}</button>
            <button className="ui-btn primary" onClick={() => onNavigate('terminal')}><Icon name="terminal" />{t('nav.terminal')}</button>
          </>}
        </div>
      </div>
      {error && <div className="alert alert-error" role="alert">{t('common.failedToLoad', { error })}</div>}

      {sysInfo && (
        <div className="dash-stats">
          {cpu && (
            <StatTile
              icon="cpu"
              label={t('dashboard.cpu')}
              value={`${sysInfo.cpu_percent}%`}
              percent={cpu.percent}
              color={cpu.color}
              detail={`${sysInfo.cpu_cores} ${t('dashboard.cores')} · ${sysInfo.cpu_model}`}
            />
          )}
          {mem && (
            <StatTile
              icon="memory"
              label={t('dashboard.memory')}
              value={`${mem.percent}%`}
              percent={mem.percent}
              color={mem.percent > 70 ? mem.color : 'var(--green)'}
              detail={`${formatMb(sysInfo.mem_used_mb)} / ${formatMb(sysInfo.mem_total_mb)}`}
            />
          )}
          {swap && (
            <StatTile
              icon="layers"
              label={t(sysInfo.os.family === 'windows' ? 'windows.pagingFile' : 'dashboard.swap')}
              value={sysInfo.swap_total_mb > 0 ? `${swap.percent}%` : '—'}
              percent={sysInfo.swap_total_mb > 0 ? swap.percent : 0}
              color={swap.percent > 70 ? swap.color : 'var(--violet)'}
              detail={sysInfo.swap_total_mb > 0 ? `${formatMb(sysInfo.swap_used_mb)} / ${formatMb(sysInfo.swap_total_mb)}` : t('common.disabled')}
            />
          )}
          {busiestDisk && <StatTile
            icon="hardDrive"
            label={`${t('dashboard.disk')} · ${busiestDisk.mount}`}
            value={busiestDisk.use_percent}
            percent={parseInt(busiestDisk.use_percent)}
            color={levelColor(parseInt(busiestDisk.use_percent))}
            detail={`${busiestDisk.used} / ${busiestDisk.size}`}
          />}
        </div>
      )}

      <div className="dash-grid">
        {sysInfo && (
          <section className="sp-card">
            <h2 className="sp-card-title"><Icon name="server" size={17} />{t('dashboard.system')}</h2>
            <dl className="dash-info">
              {infoRows.map(([label, value]) => (
                <div className="dash-info-row" key={label}>
                  <dt>{label}</dt>
                  <dd title={value}>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        <section className="sp-card">
          <h2 className="sp-card-title">
            <Icon name="activity" size={17} />{t('dashboard.services')}
            {!serviceError && displayServices.length > 0 && <span className="ui-badge">{displayServices.filter(s => s.active).length} / {displayServices.length}</span>}
            {onNavigate && sysInfo?.os.family !== 'windows' && displayServices.length > 0 &&
              <button className="dash-link" onClick={() => onNavigate('software')}>{t('software.title')}<Icon name="arrowRight" size={14} /></button>}
          </h2>
          {serviceError ? (
            <div className="alert alert-error" role="alert">{t('common.failedToLoad', { error: serviceError })}</div>
          ) : sysInfo?.os.family === 'windows' ? (
            <div className="sp-services-empty">
              <p>{t('windows.serviceSummary', { running: services.filter(s => s.active).length, total: services.length })}</p>
              <button className="ui-btn sm" onClick={() => onNavigate?.('services')}>{t('windows.services')}</button>
            </div>
          ) : displayServices.length === 0 ? (
            <div className="sp-services-empty">
              <p>{t('dashboard.noLnmp')}</p>
              {onNavigate && (
                <button className="ui-btn sm" onClick={() => onNavigate('software')}>
                  {t('dashboard.installLnmp')}
                </button>
              )}
            </div>
          ) : (
            <div className="dash-services">
              {displayServices.map(svc => (
                <div className="dash-service" key={svc.name}>
                  <span className="dash-service-icon" data-service={svc.name}>
                    <Icon name={svc.name === 'nginx' ? 'globe' : svc.name === 'php-fpm' ? 'fileText' : svc.name === 'redis' ? 'layers' :
                      ['mysql', 'mysqld', 'mariadb'].includes(svc.name) ? 'database' : 'server'} size={16} />
                  </span>
                  <span className="dash-service-name">{serviceLabel(svc.name)}</span>
                  {svc.version && <span className="dash-service-version">v{svc.version}</span>}
                  <span className={`dash-pill ${svc.active ? 'ok' : 'off'}`}>
                    <span className={`status-dot ${svc.active ? 'connected' : ''}`} />
                    {svc.active ? t('common.running') : t('common.stopped')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {sysInfo && sysInfo.disks.length > 0 && (
        <section className="sp-card">
          <h2 className="sp-card-title"><Icon name="hardDrive" size={17} />{t('dashboard.disk')}</h2>
          <div className="dash-disks">
            {sysInfo.disks.map((d, i) => {
              const pct = parseInt(d.use_percent) || 0
              return (
                <div className="dash-disk" key={i}>
                  <div className="dash-disk-head">
                    <span className="dash-disk-mount" title={d.mount}>{d.mount}</span>
                    <span className="dash-disk-fs" title={d.filesystem}>{d.filesystem}</span>
                    <div className="dash-meter"><div className="dash-meter-fill" style={{ transform: `scaleX(${Math.min(pct, 100) / 100})`, background: levelColor(pct) }} /></div>
                    <span className="dash-disk-usage">{d.used} / {d.size}</span>
                    <span className="dash-disk-pct" style={{ color: pct > 70 ? levelColor(pct) : undefined }}>{d.use_percent}</span>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      <details className="dash-about">
        <summary>
          {t('about.title')}
          {appVersion && <span className="ui-badge">v{appVersion}</span>}
        </summary>
        <div className="sp-about-content">
          <p>{t('about.line1')}</p>
          <p>{t('about.line2')} {t('about.line3')}</p>
          <p>{renderEmphasis(t('about.line4'))}</p>
          <p>{t('about.line5')}</p>
          <p>{t('about.line6')}</p>
          <p>{t('about.line7')} <a href="#" onClick={(e) => { e.preventDefault(); open('https://github.com/ZipperWang/OhMyPanel/discussions') }}>{t('about.github')}</a></p>
        </div>
      </details>
    </div>
  )
}
