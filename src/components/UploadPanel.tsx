import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'

export interface UploadFile {
  file: File
  fileName: string
  remotePath: string
  overwrite: boolean
}

interface UploadItem extends UploadFile {
  status: 'pending' | 'uploading' | 'done' | 'error'
  error?: string
  retryCount?: number
}

interface UploadState {
  queue: UploadItem[]
  totalBytes: number
  uploadedBytes: number
  speed: number
  active: boolean
  paused: boolean
  workers: number
}

interface UploadRun extends UploadState {
  jobs: UploadItem[][]
  next: number
  startTime: number
  pausedAt: number
  lastUpdate: number
}

export interface UploadHandle {
  enqueue: (sourceId: string | null, files: UploadFile[]) => void
}

interface UploadProps {
  ref: Ref<UploadHandle>
  sessionId: string
  isWindows: boolean
  workers: number
  onPendingChange?: (busy: boolean) => void
  onComplete: () => void
}

const CHUNK = 1024 * 1024

export default function UploadPanel({ ref, sessionId, isWindows, workers, onPendingChange, onComplete }: UploadProps) {
  const { t } = useTranslation()
  const current = useRef<UploadRun | null>(null)
  const [upload, setUpload] = useState<UploadState | null>(null)

  const publish = (run: UploadRun, force = false) => {
    if (run !== current.current) return
    const now = performance.now()
    if (!force && now - run.lastUpdate < 100) return
    run.lastUpdate = now
    const seconds = (now - run.startTime) / 1000
    setUpload({
      queue: run.queue.map(item => ({ ...item })),
      active: run.active, paused: run.paused, workers: run.workers,
      totalBytes: run.totalBytes, uploadedBytes: run.uploadedBytes,
      speed: seconds > 0 ? run.uploadedBytes / seconds : 0,
    })
  }

  useEffect(() => () => { current.current = null }, [])
  useEffect(() => {
    onPendingChange?.(!!upload?.active)
    return () => onPendingChange?.(false)
  }, [upload?.active, onPendingChange])

  const enqueue = (sourceId: string | null, files: UploadFile[]) => {
    if (!files.length || sourceId !== sessionId) return
    const run: UploadRun = current.current?.active ? current.current : {
      queue: [], jobs: [], next: 0, totalBytes: 0, uploadedBytes: 0, speed: 0,
      active: true, paused: false, workers: 0, startTime: performance.now(), pausedAt: 0, lastUpdate: 0,
    }
    current.current = run
    setCollapsed(false)
    const encoder = new TextEncoder()
    const batches = new Map<string, { items: UploadItem[]; size: number }>()
    const pending = new Set(run.queue.filter(item => item.status !== 'done' && item.status !== 'error')
      .map(item => isWindows ? item.remotePath.toLowerCase() : item.remotePath))
    for (const file of files) {
      const item: UploadItem = { ...file, status: 'pending', retryCount: 0, error: undefined }
      run.queue.push(item)
      const key = isWindows ? file.remotePath.toLowerCase() : file.remotePath
      if (pending.has(key)) {
        item.status = 'error'
        item.error = t('files.alreadyExists', { name: file.fileName, type: t('files.file') })
        continue
      }
      pending.add(key)
      run.totalBytes += file.file.size
      const slash = file.remotePath.lastIndexOf('/')
      const dir = file.remotePath.slice(0, slash) || '/'
      const name = file.remotePath.slice(slash + 1)
      if (isWindows || file.overwrite || file.file.size >= CHUNK || encoder.encode(name).length > 100) {
        run.jobs.push([item])
        continue
      }
      let batch = batches.get(dir)
      if (!batch || batch.items.length >= 128 || batch.size + file.file.size > 8 * CHUNK) {
        batch = { items: [], size: 0 }
        batches.set(dir, batch)
        run.jobs.push(batch.items)
      }
      batch.items.push(item)
      batch.size += file.file.size
    }
    const worker = async () => {
      run.workers++
      try {
        while (current.current === run && run.next < run.jobs.length) {
          const items = run.jobs[run.next++]
          const first = items[0]
          const total = items.reduce((sum, item) => sum + item.file.size, 0)
          const dir = first.remotePath.slice(0, first.remotePath.lastIndexOf('/'))
          const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
          const tempPath = dir + '/.ohmypanel-' + id + '.part'
          const batch = items.length > 1
          let credited = 0
          let finished = false
          try {
            for (const item of items) item.status = 'uploading'
            publish(run)
            let blob: Blob = first.file
            if (batch) {
              const parts: BlobPart[] = []
              for (const item of items) {
                const header = new Uint8Array(512)
                header.set(encoder.encode(item.remotePath.slice(item.remotePath.lastIndexOf('/') + 1)))
                header.set(encoder.encode('0000644\0' + '0000000\0' + '0000000\0'), 100)
                header.set(encoder.encode(item.file.size.toString(8).padStart(11, '0') + '\0'), 124)
                header.set(encoder.encode(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0'), 136)
                header.fill(32, 148, 156)
                header[156] = 48
                header.set(encoder.encode('ustar\0' + '00'), 257)
                const sum = header.reduce((n, byte) => n + byte, 0)
                header.set(encoder.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148)
                parts.push(header, item.file, new Uint8Array((512 - item.file.size % 512) % 512))
              }
              parts.push(new Uint8Array(1024))
              blob = new Blob(parts)
            }
            const path = btoa(String.fromCharCode(...encoder.encode(tempPath)))
            let offset = 0
            do {
              while (run.paused && current.current === run) await new Promise(resolve => setTimeout(resolve, 100))
              if (current.current !== run) return
              const chunk = await blob.slice(offset, offset + CHUNK).arrayBuffer()
              if (!chunk.byteLength && blob.size) throw new Error('Empty file chunk')
              for (let attempt = 0; ; attempt++) {
                while (run.paused && current.current === run) await new Promise(resolve => setTimeout(resolve, 100))
                if (current.current !== run) return
                try {
                  await invoke('ssh_upload_chunk', chunk, {
                    headers: { 'x-session-id': sessionId, 'x-upload-path': path, 'x-offset': String(offset) },
                  })
                  break
                } catch (error) {
                  if (attempt >= 3 || current.current !== run) throw error
                  for (const item of items) item.retryCount = attempt + 1
                  publish(run, true)
                  await invoke('ssh_sftp_reset', { sessionId }).catch(() => {})
                  await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)))
                }
              }
              offset += chunk.byteLength
              const progress = blob.size > 0 ? Math.floor(total * (offset / blob.size)) : 0
              run.uploadedBytes += progress - credited
              credited = progress
              publish(run)
            } while (offset < blob.size)
            while (run.paused && current.current === run) await new Promise(resolve => setTimeout(resolve, 100))
            if (current.current !== run) return
            await invoke('ssh_finish_upload', {
              sessionId, tempPath, remotePath: first.remotePath, size: blob.size, batch, overwrite: first.overwrite,
            })
            finished = true
            for (const item of items) item.status = 'done'
          } catch (error) {
            run.uploadedBytes -= credited
            for (const item of items) {
              item.status = 'error'
              item.error = String(error)
            }
          } finally {
            if (!finished) await invoke('ssh_discard_upload', { sessionId, tempPath }).catch(() => {})
          }
        }
      } finally {
        run.workers--
        if (run.workers === 0 && current.current === run) {
          run.active = false
          run.paused = false
          setShowStopConfirm(false)
          onComplete()
        }
        publish(run, true)
      }
    }
    const limit = Math.max(1, Math.min(10, workers || 3))
    while (run.workers < limit && run.next < run.jobs.length) void worker()
    publish(run, true)
  }

  useImperativeHandle(ref, () => ({ enqueue }))
  const onPause = () => {
    if (!current.current) return
    current.current.paused = true
    current.current.pausedAt = performance.now()
    publish(current.current, true)
  }
  const onResume = () => {
    if (!current.current) return
    current.current.paused = false
    current.current.startTime += performance.now() - current.current.pausedAt
    publish(current.current, true)
  }
  const onStop = () => {
    onDismiss()
    setShowStopConfirm(false)
    onComplete()
  }
  const onDismiss = () => {
    current.current = null
    setUpload(null)
  }
  const onRetry = () => enqueue(sessionId, upload?.queue.filter(item => item.status === 'error') ?? [])

  const [collapsed, setCollapsed] = useState(false)
  const [showStopConfirm, setShowStopConfirm] = useState(false)
  const [stopInput, setStopInput] = useState('')
  const stopInputRef = useRef<HTMLInputElement>(null)
  const stopConfirmed = stopInput.trim().toLowerCase() === 'stop'
  if (!upload?.queue.length) return null
  const pct = upload.totalBytes > 0 ? Math.round((upload.uploadedBytes / upload.totalBytes) * 100) : 0
  const uploadedMB = (upload.uploadedBytes / 1048576).toFixed(1)
  const totalMB = (upload.totalBytes / 1048576).toFixed(1)
  const remainingMB = ((upload.totalBytes - upload.uploadedBytes) / 1048576).toFixed(1)
  const speedStr = upload.speed >= 1048576
    ? `${(upload.speed / 1048576).toFixed(1)} MB/s`
    : `${(upload.speed / 1024).toFixed(0)} KB/s`
  const doneCount = upload.queue.filter(q => q.status === 'done').length
  const failedCount = upload.queue.filter(q => q.status === 'error').length

  return (
    <div className={`upload-panel ${collapsed ? 'collapsed' : ''}`}>
      <div className="upload-panel-header" onClick={() => setCollapsed(!collapsed)}>
        <span className="upload-panel-title">
          {upload.active ? (upload.paused ? t('upload.paused') : t('upload.uploading')) : failedCount ? t('files.failed') : t('upload.complete')}
          {' '}{doneCount}/{upload.queue.length}
          {upload.active && !upload.paused && ` — ${pct}% — ${upload.workers}`}
        </span>
        <span className="upload-panel-toggle">{collapsed ? '^' : 'v'}</span>
      </div>
      {!collapsed && (
        <>
          {upload.active && (
            <div className="upload-panel-progress">
              <div className="upload-progress-track">
                <div className="upload-progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="upload-progress-info">
                {uploadedMB}M / {totalMB}M | {t('upload.remaining')} {remainingMB}M | {speedStr}
              </div>
            </div>
          )}
          <div className="upload-panel-queue">
            {upload.queue.map((item, i) => (
              <div key={i} className={`upload-queue-item ${item.status}`}>
                <span className="upload-item-name" title={item.fileName}>{item.fileName}</span>
                <span className="upload-item-size">{(item.file.size / 1048576).toFixed(1)}M</span>
                {!!item.retryCount && item.status === 'uploading' && <span className="upload-item-retry">{item.retryCount}/3</span>}
                {item.error && <span className="upload-item-error" title={item.error}>!</span>}
              </div>
            ))}
          </div>
          <div className="upload-panel-actions">
            {upload.active && !upload.paused && (
              <>
                <button className="upload-btn" onClick={onPause} title={t('upload.pause')}>{t('upload.pause')}</button>
                <button className="upload-btn" onClick={() => { setShowStopConfirm(true); setStopInput('') }} title={t('upload.stop')}>{t('upload.stop')}</button>
              </>
            )}
            {upload.active && upload.paused && (
              <>
                <button className="upload-btn" onClick={onResume} title={t('upload.resume')}>{t('upload.resume')}</button>
                <button className="upload-btn" onClick={() => { setShowStopConfirm(true); setStopInput('') }} title={t('upload.stop')}>{t('upload.stop')}</button>
              </>
            )}
            {!upload.active && (
              <>
                {failedCount > 0 && (
                  <button className="upload-btn" onClick={onRetry} title={t('upload.retryFailed')}>{t('upload.retryFailed')} ({failedCount})</button>
                )}
                <button className="upload-btn" onClick={onDismiss} title={t('common.close')}>{t('common.close')}</button>
              </>
            )}
          </div>
        </>
      )}

      {showStopConfirm && (
        <div className="fb-dialog-overlay" onClick={() => setShowStopConfirm(false)}>
          <div className="fb-dialog" onClick={(e) => e.stopPropagation()} style={{ minWidth: 380 }}>
            <button className="modal-close-btn" onClick={() => setShowStopConfirm(false)} title={t('common.close')}>×</button>
            <div className="fb-dialog-title" style={{ marginBottom: 12 }}>{t('upload.confirmStopTitle')}</div>
            <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.6 }}>
              {t('upload.confirmStopMsg')}
            </p>
            <input
              ref={stopInputRef}
              className="fb-dialog-input"
              value={stopInput}
              onChange={e => setStopInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && stopConfirmed) { onStop(); setShowStopConfirm(false) } }}
              placeholder={t('upload.confirmStopPlaceholder')}
              autoFocus
              style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 13, outline: 'none', boxSizing: 'border-box' }}
            />
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setShowStopConfirm(false)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn danger" disabled={!stopConfirmed} onClick={() => { onStop(); setShowStopConfirm(false) }} style={{ opacity: stopConfirmed ? 1 : 0.4 }}>
                {t('upload.stop')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
