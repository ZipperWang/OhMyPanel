import Icon from '../icons'
import { useState, useEffect, useId, useRef, useCallback } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'
import GpuMonitor from './GpuMonitor'

interface MonitorData {
  cpu_percent: number
  mem_total_mb: number
  mem_used_mb: number
  swap_total_mb: number
  swap_used_mb: number
  load_avg: string
  net_rx: string
  net_tx: string
  disk_read: string
  disk_write: string
  top_processes: ProcessInfo[]
  uptime: string
}

interface ProcessInfo {
  pid: string
  user: string
  cpu: string
  mem: string
  command: string
}

interface MonitorPanelProps {
  sessionId: string | null
  isActive?: boolean
  isWindows?: boolean
}

const REFRESH_INTERVALS = [3, 5, 10, 30]

export default function MonitorPanel({ sessionId, isActive = true, isWindows }: MonitorPanelProps) {
  const { t } = useTranslation()
  const [data, setData] = useState<MonitorData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [interval, setInterval_] = useState(5)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [history, setHistory] = useState<{ cpu: number; mem: number; ts: number }[]>([])
  const pending = useRef(false)

  const fetchData = useCallback(async () => {
    if (!sessionId || !isActive || document.hidden || pending.current) return
    pending.current = true
    setLoading(true)
    setError('')
    try {
      const result = await invoke<MonitorData>('server_get_monitor_data', { sessionId })
      setData(result)
      setHistory((prev) => {
        const next = [...prev, {
          cpu: result.cpu_percent,
          mem: result.mem_total_mb > 0 ? Math.round((result.mem_used_mb / result.mem_total_mb) * 100) : 0,
          ts: Date.now(),
        }]
        return next.length > 60 ? next.slice(-60) : next
      })
    } catch (e) {
      setError(String(e))
    } finally {
      pending.current = false
      setLoading(false)
    }
  }, [sessionId, isActive])

  useEffect(() => {
    if (!sessionId || !isActive) return
    void fetchData()
  }, [fetchData, sessionId, isActive])

  useEffect(() => {
    if (!sessionId || !isActive || !autoRefresh) return
    let timer: ReturnType<typeof setInterval> | undefined
    const refresh = () => {
      clearInterval(timer)
      if (document.hidden) return
      void fetchData()
      timer = setInterval(fetchData, interval * 1000)
    }
    if (!document.hidden) timer = setInterval(fetchData, interval * 1000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [autoRefresh, interval, fetchData, sessionId, isActive])

  if (!sessionId) return <div className="sp-empty">{t('common.connectFirst')}</div>

  const memPercent = data ? (data.mem_total_mb > 0 ? Math.round((data.mem_used_mb / data.mem_total_mb) * 100) : 0) : 0
  const swapPercent = data ? (data.swap_total_mb > 0 ? Math.round((data.swap_used_mb / data.swap_total_mb) * 100) : 0) : 0

  return (
    <div className="monitor-panel">
      <div className="monitor-header">
        <h2><Icon name="activity" className="panel-symbol" size={37} />{t('monitor.title')}</h2>
        <div className="monitor-controls">
          {data && <span className="monitor-uptime" title={t('dashboard.uptime')}><Icon name="clock" size={14} />{data.uptime}</span>}
          <label className="monitor-auto">
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
            {t('monitor.auto')}
          </label>
          <select
            className="monitor-interval" aria-label={t('monitor.auto')} disabled={!autoRefresh}
            value={interval}
            onChange={(e) => setInterval_(Number(e.target.value))}
          >
            {REFRESH_INTERVALS.map((s) => (
              <option key={s} value={s}>{s}s</option>
            ))}
          </select>
          <button className="svc-cfg-btn" onClick={fetchData} disabled={loading}>
            <Icon name="refresh" size={15} className={loading ? 'spin' : ''} />{t('common.refresh')}
          </button>
        </div>
      </div>

      {error && <div className="svc-error">{error}</div>}

      {data && (
        <div className="monitor-gauges">
          <GaugeCard label={t('monitor.cpu')} percent={data.cpu_percent} color={gaugeColor(data.cpu_percent, 'var(--accent)')} />
          <GaugeCard label={t('monitor.memory')} percent={memPercent} detail={`${formatMb(data.mem_used_mb)} / ${formatMb(data.mem_total_mb)}`} color={gaugeColor(memPercent)} />
          {data.swap_total_mb > 0 && (
            <GaugeCard label={t(isWindows ? 'windows.pagingFile' : 'monitor.swap')} percent={swapPercent} detail={`${formatMb(data.swap_used_mb)} / ${formatMb(data.swap_total_mb)}`} color={gaugeColor(swapPercent, 'var(--violet)')} />
          )}
          {data.load_avg && <InfoCard label={t('monitor.loadAverage')} value={data.load_avg} />}
          <InfoCard label={t('monitor.network')} value={`↓ ${data.net_rx} / ↑ ${data.net_tx}`} />
          <InfoCard label={t('monitor.diskIO')} value={`R ${data.disk_read} / W ${data.disk_write}`} />
        </div>
      )}

      {history.length > 0 && (
        <div className="monitor-chart-card">
          <div className="monitor-chart-title">
            {t('monitor.cpuMemHistory', { count: history.length })}
            <span className="chart-cpu">{t('monitor.cpu')}</span>
            <span className="chart-memory">{t('monitor.memory')}</span>
          </div>
          <MiniChart data={history} />
        </div>
      )}

      <GpuMonitor key={sessionId} sessionId={sessionId} isActive={isActive} />

      {data && (
        <div className="monitor-processes-card">
          <div className="monitor-card-title">{t('monitor.topProcesses')}</div>
          <table className="monitor-proc-table">
            <thead>
              <tr>
                <th>{t('monitor.pid')}</th>
                <th>{t('monitor.user')}</th>
                <th>{t('monitor.cpuPercent')}</th>
                <th>{t('monitor.memPercent')}</th>
                <th>{t('monitor.command')}</th>
              </tr>
            </thead>
            <tbody>
              {data.top_processes.map((proc, i) => (
                <tr key={i}>
                  <td className="mono">{proc.pid}</td>
                  <td>{proc.user}</td>
                  <td className="mono">{proc.cpu}</td>
                  <td className="mono">{proc.mem}</td>
                  <td className="mono cmd" title={proc.command}>{proc.command}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loading && !data && <div className="sp-loading">{t('monitor.loadingData')}</div>}
    </div>
  )
}

function gaugeColor(percent: number, normal = 'var(--green)'): string {
  if (percent > 90) return 'var(--red)'
  if (percent > 70) return 'var(--yellow)'
  return normal
}

function formatMb(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${mb} MB`
}

function GaugeCard({ label, percent, detail, color }: { label: string; percent: number; detail?: string; color: string }) {
  return (
    <div className="monitor-gauge-card">
      <div className="monitor-gauge-label">{label}</div>
      <div className="monitor-gauge-value" style={{ color }}>{percent}<span>%</span></div>
      <div className="sp-progress-track">
        <div className="sp-progress-fill" style={{ width: `${percent}%`, background: color }} />
      </div>
      {detail && <div className="monitor-gauge-detail">{detail}</div>}
    </div>
  )
}

function InfoCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="monitor-info-card">
      <div className="monitor-info-label">{label}</div>
      <div className="monitor-info-value">{value}</div>
    </div>
  )
}

function MiniChart({ data }: { data: { cpu: number; mem: number; ts: number }[] }) {
  const { t } = useTranslation()
  const gradientId = useId()
  const [selection, setSelection] = useState<number | null>(null)
  const last = data.length - 1
  const index = selection === null ? last : Math.min(selection, last)
  const sample = data[index]
  const x = last ? index * 100 / last : 100
  const valueText = `${new Date(sample.ts).toLocaleTimeString()} · ${t('monitor.cpu')} ${sample.cpu}% · ${t('monitor.memory')} ${sample.mem}%`

  return (
    <div className="monitor-plot">
      <div className="monitor-axis" aria-hidden="true"><span>100%</span><span>50%</span><span>0%</span></div>
      <div className="monitor-series" tabIndex={0} role="slider"
        aria-label={t('monitor.cpuMemHistory', { count: data.length })}
        aria-valuemin={1} aria-valuemax={data.length} aria-valuenow={index + 1} aria-valuetext={valueText}
        onPointerMove={event => {
          const rect = event.currentTarget.getBoundingClientRect()
          setSelection(Math.max(0, Math.min(last, Math.round((event.clientX - rect.left) * last / rect.width))))
        }}
        onPointerLeave={() => setSelection(null)}
        onBlur={() => setSelection(null)}
        onFocus={() => setSelection(last)}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.currentTarget.blur(); return }
          if (!['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          if (event.key === 'Home') setSelection(0)
          else if (event.key === 'End') setSelection(last)
          else setSelection(Math.max(0, Math.min(last, index + (['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1 : 1))))
        }}>
        <svg viewBox="0 0 600 100" className="monitor-chart-svg" preserveAspectRatio="none" aria-hidden="true">
          {([0, 25, 50, 75, 100]).map(y => (
            <path key={y} d={`M0 ${y}H600`} stroke="var(--border)" strokeDasharray={y % 50 ? '3 4' : undefined}
              strokeWidth="1" vectorEffect="non-scaling-stroke" />
          ))}
          {last > 0 && (['cpu', 'mem'] as const).map(metric => {
            const color = metric === 'cpu' ? 'var(--accent)' : 'var(--green)'
            const path = data.map((point, i) => `${i ? 'L' : 'M'}${600 * i / last} ${100 - point[metric]}`).join(' ')
            return (
              <g key={metric}>
                <defs>
                  <linearGradient id={gradientId + metric} x1="0" y1="0" x2="0" y2="1">
                    <stop stopColor={color} stopOpacity=".16" />
                    <stop offset="1" stopColor={color} stopOpacity=".015" />
                  </linearGradient>
                </defs>
                <path d={path + ' V100 H0 Z'} fill={`url(#${gradientId + metric})`} />
                <path d={path} fill="none" stroke={color} strokeLinejoin="round" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              </g>
            )
          })}
        </svg>
        <div className={`monitor-marker${selection !== null ? ' selected' : ''}`} style={{ left: `${x}%` }}>
          <i style={{ bottom: `${sample.cpu}%` }} />
          <i style={{ bottom: `${sample.mem}%` }} />
          {selection !== null && <div className={`monitor-readout${x > 50 ? ' right' : ''}`}>
            <strong>{new Date(sample.ts).toLocaleTimeString()}</strong>
            <span>{t('monitor.cpu')} <b>{sample.cpu}%</b></span>
            <span>{t('monitor.memory')} <b>{sample.mem}%</b></span>
          </div>}
        </div>
      </div>
      <div className="monitor-times" aria-hidden="true">
        <span>{last > 0 && new Date(data[0].ts).toLocaleTimeString()}</span>
        <span>{new Date(data[last].ts).toLocaleTimeString()}</span>
      </div>
    </div>
  )
}
