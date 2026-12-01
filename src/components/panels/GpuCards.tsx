import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../icons'
import type { GpuDevice } from './gpuTypes'
import './GpuCards.css'

interface GpuCardsProps {
  devices: GpuDevice[]
  loading: boolean
  error: string | null
  warning: string | null
  paused: boolean
  onTogglePause: () => void
  onRefresh: () => void
}

export default function GpuCards({ devices, loading, error, warning, paused, onTogglePause, onRefresh }: GpuCardsProps) {
  const { t, i18n } = useTranslation()
  const number = useMemo(() => new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 1 }), [i18n.resolvedLanguage])
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; success: boolean } | null>(null)

  useEffect(() => {
    if (!copyFeedback) return
    const timer = window.setTimeout(() => setCopyFeedback(null), 2500)
    return () => window.clearTimeout(timer)
  }, [copyFeedback])

  const formatValue = (value: number | null, unit: string) => (
    value !== null && Number.isFinite(value)
      ? <>{number.format(value)}{unit && <small>{unit}</small>}</>
      : <span className="gpu-missing" aria-label={t('monitor.gpu.unavailable')} title={t('monitor.gpu.unavailable')}>—</span>
  )

  return (
    <section className="gpu-cards" aria-label={t('monitor.gpu.title')}>
      <header className="gpu-section-header">
        <div className="gpu-section-heading">
          <h3>{t('monitor.gpu.title')}</h3>
          {devices.length > 0 && <span className="gpu-count" title={t('monitor.gpu.devices')} aria-label={`${t('monitor.gpu.devices')} ${devices.length}`}>{devices.length}</span>}
        </div>
        <div className="gpu-controls">
          {(paused || (!error && devices.length > 0)) && (
            <span className={`gpu-status ${paused ? 'gpu-paused' : ''}`}>
              <i aria-hidden="true" />{t(paused ? 'monitor.gpu.paused' : 'monitor.gpu.live')}
            </span>
          )}
          <button
            type="button" data-gpu-action="pause"
            aria-label={t(paused ? 'monitor.gpu.resume' : 'monitor.gpu.pause')}
            title={t(paused ? 'monitor.gpu.resume' : 'monitor.gpu.pause')}
            onClick={onTogglePause}
          >
            <span className={paused ? 'gpu-play-icon' : 'gpu-pause-icon'} aria-hidden="true" />
          </button>
          <button
            type="button" data-gpu-action="refresh" aria-label={t('monitor.gpu.refresh')}
            title={t('monitor.gpu.refresh')} onClick={onRefresh} disabled={!paused && loading && !devices.length}
          >
            <Icon name="refresh" size={15} />
          </button>
        </div>
      </header>
      {(warning || error) && (
        <div className="gpu-notice" role="status">
          <Icon name="info" size={16} />
          <div>
            {error && devices.length > 0 && <strong>{t('monitor.gpu.stale')}</strong>}
            {error && <div>{error}</div>}
            {warning && <div>{warning}</div>}
          </div>
        </div>
      )}
      {devices.length === 0 && !error && !warning && !(paused && loading) && (
        <div className="gpu-empty" role="status">
          <Icon name="cpu" size={19} />
          {t(loading ? 'monitor.gpu.loading' : 'monitor.gpu.empty')}
        </div>
      )}
      {devices.map(device => {
        const report = device.details
        const useGiB = Math.max(device.memoryTotalMiB ?? 0, device.memoryUsedMiB ?? 0) >= 1024
        const factor = useGiB ? 1024 : 1
        const showUsedMiB = useGiB && device.memoryUsedMiB !== null && device.memoryUsedMiB > 0 && device.memoryUsedMiB < 1024
        const usage = device.utilization
        const memoryPercent = device.memoryTotalMiB !== null && device.memoryTotalMiB > 0 && device.memoryUsedMiB !== null
          ? device.memoryUsedMiB / device.memoryTotalMiB * 100
          : null
        const secondary = [
          { label: t('monitor.gpu.power'), value: formatValue(device.powerW, 'W') },
          { label: t('monitor.gpu.clock'), value: formatValue(device.clockMHz, 'MHz') },
          { label: t('monitor.gpu.fan'), value: formatValue(device.fanPercent, '%') },
          { label: t('monitor.gpu.driver'), value: device.driver || t('monitor.gpu.unavailable') },
        ]
        return (
          <details key={device.id} className="gpu-card" data-gpu-id={device.id}>
            <summary>
              <span className="gpu-identity">
                <span className="gpu-chip"><Icon name="cpu" size={23} /></span>
                <span className="gpu-identity-text">
                  <strong className="gpu-name">{device.name}</strong>
                  <span className="gpu-device-meta">
                    {device.vendor && <span title={t('monitor.gpu.reportedBy')}>{device.vendor}</span>}
                    {device.bus && <bdi title={t('monitor.gpu.bus')}>{device.bus}</bdi>}
                  </span>
                </span>
              </span>
              <span className="gpu-readings">
                <span className="gpu-reading">
                  <span className="gpu-caption">{t('monitor.gpu.utilization')}</span>
                  <strong>{formatValue(usage, '%')}</strong>
                  {usage !== null && <span className="gpu-meter" aria-hidden="true"><i style={{ width: `${Math.min(100, Math.max(0, usage))}%` }} /></span>}
                </span>
                <span className="gpu-reading">
                  <span className="gpu-caption">{t('monitor.gpu.memory')}</span>
                  <strong className="gpu-memory-value">
                    {device.memoryUsedMiB === null && device.memoryTotalMiB === null ? formatValue(null, '') : (
                      <>
                        {formatValue(device.memoryUsedMiB === null || showUsedMiB ? device.memoryUsedMiB : device.memoryUsedMiB / factor, showUsedMiB ? 'MiB' : '')}
                        <span className="gpu-memory-total"> / {formatValue(device.memoryTotalMiB === null ? null : device.memoryTotalMiB / factor, '')}</span>
                        <small>{useGiB ? 'GiB' : 'MiB'}</small>
                      </>
                    )}
                  </strong>
                  {memoryPercent !== null && <span className="gpu-meter gpu-memory-meter" aria-hidden="true"><i style={{ width: `${Math.min(100, Math.max(0, memoryPercent))}%` }} /></span>}
                </span>
                <span className="gpu-reading">
                  <span className="gpu-caption">{t('monitor.gpu.temperature')}</span>
                  <strong>{formatValue(device.temperatureC, '°C')}</strong>
                </span>
              </span>
              <Icon name="chevronDown" size={17} className="gpu-chevron" />
            </summary>
            <div className="gpu-details">
              <dl className="gpu-card-specs">
                {secondary.map(({ label, value }) => (
                  <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
              <div className="gpu-card-report">
                <div className="gpu-report-header">
                  <strong><Icon name="fileText" size={15} />{t('monitor.gpu.hardware')}</strong>
                  {report && (
                    <button
                      type="button" data-gpu-action="copy"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(report)
                          setCopyFeedback({ id: device.id, success: true })
                        } catch {
                          setCopyFeedback({ id: device.id, success: false })
                        }
                      }}
                    >
                      {t('monitor.gpu.copy')}
                    </button>
                  )}
                </div>
                {copyFeedback?.id === device.id && <span className="gpu-copy-feedback" role="status">{t(copyFeedback.success ? 'monitor.gpu.copied' : 'monitor.gpu.copyFailed')}</span>}
                {report
                  ? <pre dir="ltr" tabIndex={0} aria-label={t('monitor.gpu.hardware')}>{report}</pre>
                  : <p>{t('monitor.gpu.noReport')}</p>}
              </div>
            </div>
          </details>
        )
      })}
    </section>
  )
}
