import Icon from '../icons'
import { useState, useEffect } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import { open } from '@tauri-apps/plugin-shell'
import { useTranslation } from 'react-i18next'

export interface UpdateStatus {
  phase: 'idle' | 'checking' | 'downloading' | 'ready' | 'installing' | 'installed' | 'latest' | 'error'
  version?: string
  downloaded?: number
  total?: number
  error?: string
}

const releases = 'https://github.com/ZipperWang/OhMyPanel/releases/latest'

export default function UpdatePanel({ status, onUpdate }: { status: UpdateStatus; onUpdate: () => void }) {
  const { t } = useTranslation()
  const [appVersion, setAppVersion] = useState('')
  const { phase, version, downloaded = 0, total = 0, error } = status
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing'
  const pct = total ? Math.min(100, Math.floor(downloaded / total * 100)) : 0
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {})
  }, [])

  return (
    <div className="sp-page update-panel">
      <h2><Icon name="update" className="panel-symbol" size={37} />{t('settings.softwareUpdate')}</h2>
      <div className="settings-card">
        <div className="settings-card-header"><img src="/app-icon.png" width="32" alt="" />OhMyPanel</div>
        <div className="settings-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="settings-row">
            <span className="settings-label">{t('settings.currentVersion')}</span>
            <span className="settings-value" style={{ fontFamily: 'var(--font-mono)' }}>{appVersion || '—'}</span>
          </div>
          <button className="ui-btn primary" onClick={onUpdate} disabled={busy}>
            <Icon name="update" />
            {phase === 'ready' ? t('settings.restartNow') : phase === 'checking' ? t('settings.checking') :
              busy ? t('common.loading') : t('settings.checkUpdates')}
          </button>
          {phase === 'downloading' && <progress value={total ? pct : undefined} max={100} style={{ width: '100%' }} />}
          <div role="status" style={{ color: phase === 'error' ? 'var(--red)' : 'var(--text-muted)', overflowWrap: 'anywhere' }}>
            {phase === 'checking' && t('settings.fetchingVersion')}
            {phase === 'latest' && t('settings.latestVersion')}
            {phase === 'downloading' && (total ? t('settings.downloadProgress', {
              version, pct, downloaded: (downloaded / 1048576).toFixed(1) + ' MB', total: ' / ' + (total / 1048576).toFixed(1) + ' MB',
            }) : t('settings.newVersionFound', { version }))}
            {phase === 'ready' && t('settings.downloaded', { version })}
            {phase === 'installed' && t('settings.updateInstalled', { version })}
            {phase === 'error' && (/timed? ?out/i.test(error ?? '') ? t('settings.updateTimedOut') : t('settings.updateCheckFailed', { error }))}
          </div>
          {phase === 'error' && <div>{t('settings.updateFailedProxyHint')}</div>}
          <button className="ui-btn" onClick={() => void open(releases)}>GitHub Releases <Icon name="externalLink" size={14} /></button>
        </div>
      </div>
    </div>
  )
}
