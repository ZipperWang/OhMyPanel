import { lazy, Suspense, useState, useEffect, useLayoutEffect, useId, useCallback, useRef, useMemo, useImperativeHandle, forwardRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { useTranslation } from 'react-i18next'
import type { CodeEditorHandle } from './editor/CodeEditor'
import DelimitedPreview from './editor/DelimitedPreview'
import type { Delimiter } from './editor/delimitedText'
import { detectLanguage, LANGUAGES, type LanguageId } from './editor/languages'
import Icon from './icons'
import type { UploadFile } from './UploadPanel'
import type { RemoteShell } from './navigation'
import './FileBrowserNavigation.css'

// 与后端 session_read_file 的上限保持一致
const MAX_EDITABLE_SIZE = 3 * 1024 * 1024
const CodeEditor = lazy(() => import('./editor/CodeEditor'))
const MAX_DIRECTORY_HISTORY = 80
const MAX_RECENT_FOLDERS = 12

interface FileEntry {
  name: string
  isDir: boolean
  isSymlink: boolean
  size: number
  permissions: string
  mtime: number
  owner: string
}

interface FileBrowserProps {
  isActive?: boolean
  sessionId: string | null
  shell?: RemoteShell
  connHost?: string
  connUsername?: string
  jumpToPath?: string | null
  onCdHere?: (path: string) => void
  onPendingChange?: (busy: boolean) => void
  onStartUpload?: (files: UploadFile[]) => void
  onNavigateToSoftware?: () => void
}

export interface FileBrowserHandle {
  jumpToPath: (path: string) => void
  refreshCurrentDirectory: () => void
  focus: () => void
}

interface FileContextMenu {
  x: number
  y: number
  entry: FileEntry
}

interface DirectoryHistory {
  paths: string[]
  index: number
}

interface DirectorySnapshot {
  path: string
  entries: FileEntry[]
  timestamp: number
}

interface DirectoryNavigationOptions {
  forceRefresh?: boolean
  historyIndex?: number
  reportError?: boolean
  keepPathInputOnError?: boolean
  backgroundRefresh?: boolean
}

interface EditorState {
  id: number
  sessionId: string
  path: string
  name: string
  initialContent: string
  revision: string
  language: LanguageId
  dirty: boolean
  saving: boolean
  delimited?: {
    preferredDelimiter: Delimiter
    view: 'table' | 'source'
    tableContent: string | null
    sourceOpened: boolean
  }
  maximized?: boolean
  minimized?: boolean
}

interface Clipboard {
  paths: string[]
  names: string[]
  isDirs: boolean[]
  hasDirs: boolean
  mode: 'copy' | 'cut'
}

interface Toast {
  message: string
  type: 'success' | 'error' | 'info'
}

interface FileInfo {
  entry: FileEntry
  path: string
}

interface ConflictItem {
  name: string
  isDir: boolean
}

interface ConflictDialog {
  item: ConflictItem
  remaining: number
  resolve: (result: { action: 'replace' | 'rename' | 'skip', applyToAll: boolean }) => void
}

interface ConfirmDialog {
  message: string
  onConfirm: () => void
}

function formatSize(bytes: number): string {
  if (bytes === 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const val = bytes / Math.pow(1024, i)
  return val >= 100 ? `${Math.round(val)} ${units[i]}` : `${val.toFixed(1)} ${units[i]}`
}

function formatTime(unix: number): string {
  if (unix === 0) return '—'
  const d = new Date(unix * 1000)
  const pad = (n: number) => n.toString().padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function getFileExtension(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.substring(i + 1).toLowerCase() : ''
}

const IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'ico', 'tiff', 'tif',
])

function isImageFile(name: string): boolean {
  return IMAGE_EXTS.has(getFileExtension(name))
}

function readRecentFolders(key: string | null, fallback: string[] = []): string[] {
  if (!key) return fallback
  try {
    const saved = localStorage.getItem(key)
    if (!saved) return fallback
    const paths: unknown = JSON.parse(saved)
    if (Array.isArray(paths)) {
      return [...new Set(paths.filter((path): path is string => typeof path === 'string' && path.startsWith('/')))]
        .slice(0, MAX_RECENT_FOLDERS)
    }
  } catch {
    return fallback
  }
  return fallback
}

export default forwardRef<FileBrowserHandle, FileBrowserProps>(function FileBrowser({ sessionId, isActive = true, shell = 'posix', connHost, connUsername, jumpToPath, onCdHere, onPendingChange, onStartUpload, onNavigateToSoftware }, ref) {
  const { t } = useTranslation()
  const isWindows = shell !== 'posix'
  const nameKey = useCallback((name: string) => isWindows ? name.toLowerCase() : name, [isWindows])
  const [currentPath, setCurrentPath] = useState('/')
  const [files, setFiles] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [cacheTime, setCacheTime] = useState<number>(0) // ponytail：cached_at 毫秒
  const initializedRef = useRef(false)
  const activeDirectoryScopeRef = useRef<string | null>(null)
  const directoryRequestRef = useRef(0)
  const directoryPendingRef = useRef(false)
  const committedDirectoryRef = useRef<DirectorySnapshot | null>(null)
  const [directoryHistory, setDirectoryHistory] = useState<DirectoryHistory>({ paths: [], index: -1 })
  const [recentFolders, setRecentFolders] = useState<string[]>([])
  const recentFoldersRef = useRef<string[]>([])
  const pathKey = connHost ? "fb_path_" + JSON.stringify([connHost, connUsername ?? ""]) : null
  const recentFoldersKey = connHost ? `ohmypanel.fileBrowser.recent:${JSON.stringify([connHost, connUsername ?? ''])}` : null
  const directoryScope = sessionId === null ? null : JSON.stringify([sessionId, recentFoldersKey])
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [lastClickedFile, setLastClickedFile] = useState<string | null>(null)
  const [rubberBand, setRubberBand] = useState<{ startX: number; startY: number; endX: number; endY: number } | null>(null)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const codeEditorRef = useRef<CodeEditorHandle>(null)
  const editorRequestRef = useRef(0)
  const savingEditorIdRef = useRef<number | null>(null)
  const [contextMenu, setContextMenu] = useState<FileContextMenu | null>(null)
  const [clipboard, setClipboard] = useState<Clipboard | null>(null)
  const [operationLog, setOperationLog] = useState<{ lines: string[] } | null>(null)
  const [fileInfo, setFileInfo] = useState<FileInfo | null>(null)
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialog | null>(null)
  const applyAllRef = useRef<HTMLInputElement>(null)
  const [conflictDialog, setConflictDialog] = useState<ConflictDialog | null>(null)
  const [promptDialog, setPromptDialog] = useState<{ title: string; value: string; onSubmit: (v: string) => void } | null>(null)
  const [permissionDialog, setPermissionDialog] = useState<{ paths: string[]; names: string[]; currentPerms: string; mode: string } | null>(null)
  const [deleteLog, setDeleteLog] = useState<string | null>(null)
  const [archiveProgress, setArchiveProgress] = useState<{ type: string; logs: string[]; done: boolean } | null>(null)
  const [copyProgress, setCopyProgress] = useState<{ logs: string[]; done: boolean } | null>(null)
  const [bgContextMenu, setBgContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [downloadDialog, setDownloadDialog] = useState<{ url: string } | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<{ progress: number; status: string } | null>(null)
  const [compressDialog, setCompressDialog] = useState<{ names: string[] } | null>(null)
  const [compressFormat, setCompressFormat] = useState<'zip' | 'tar.gz' | 'tar.bz2'>('zip')
  const [missingToolModal, setMissingToolModal] = useState<'zip' | 'unzip' | null>(null)
  const [saveProgress, setSaveProgress] = useState<{ fileName: string; uploaded: number; total: number; speed: number; active: boolean; paused: boolean } | null>(null)
  const pendingWork = !!(editor?.dirty || editor?.saving || saveProgress?.active || downloadProgress)
  useLayoutEffect(() => {
    onPendingChange?.(pendingWork)
    return () => onPendingChange?.(false)
  }, [onPendingChange, pendingWork])
  const [showSaveStopConfirm, setShowSaveStopConfirm] = useState(false)
  const savingLocalRef = useRef(false)
  const [saveStopInput, setSaveStopInput] = useState('')
  const [dropActive, setDropActive] = useState(false)
  const dragItemRef = useRef<FileEntry | null>(null)
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null)
  const [dragGhost, setDragGhost] = useState<{ name: string; isDir: boolean; x: number; y: number } | null>(null)
  const [draggingName, setDraggingName] = useState<string | null>(null)
  const [pathInputValue, setPathInputValue] = useState('/')
  const segments = currentPath.split('/').filter(Boolean)
  const folderPaint = useId()
  const [searchQuery, setSearchQuery] = useState('')
  const [listView, setListView] = useState(() => {
    try { return localStorage.getItem('file_view') === 'list' } catch { return false }
  })
  const [sort, setSort] = useState<{ key: 'name' | 'size' | 'mtime'; ascending: boolean }>({ key: 'name', ascending: true })
  const searchRef = useRef<HTMLInputElement>(null)
  const dragStartPos = useRef<{ x: number; y: number } | null>(null)
  const isDragging = useRef(false)
  const pathInputRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const bgMenuRef = useRef<HTMLDivElement>(null)
  const promptInputRef = useRef<HTMLInputElement>(null)
  const archiveLogRef = useRef<HTMLPreElement>(null)
  const copyLogRef = useRef<HTMLPreElement>(null)
  const operationLogRef = useRef<HTMLPreElement>(null)
  const favoritesDropdownRef = useRef<HTMLDivElement>(null)
  const fileBrowserRef = useRef<HTMLDivElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const filesInputRef = useRef<HTMLInputElement>(null)

  // 收藏夹管理
  const [favorites, setFavorites] = useState<string[]>([])
  const [openFolderMenu, setOpenFolderMenu] = useState<'favorites' | 'recent' | null>(null)

  // ponytail：客户端文件名过滤，无需往返后端
  const filteredFiles = useMemo(() => {
    const q = searchQuery.toLowerCase()
    const entries = q ? files.filter(f => f.name.toLowerCase().includes(q)) : files
    if (!listView || (sort.key === 'name' && sort.ascending)) return entries
    return [...entries].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      const diff = sort.key === 'name' ? a.name.localeCompare(b.name) : a[sort.key] - b[sort.key]
      return sort.ascending ? diff : -diff
    })
  }, [files, searchQuery, listView, sort])

  // 辅助函数：解析文件条目的完整远程路径
  const resolvePath = useCallback((entry: FileEntry) =>
    currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`
  , [currentPath])

  // 辅助函数：获取当前选中的所有 FileEntry 对象
  const getSelectedEntries = useCallback((): FileEntry[] =>
    files.filter(f => selectedFiles.has(f.name))
  , [files, selectedFiles])

  // Toast 系统：追加到操作日志浮动面板
  const showToast = useCallback((message: string, _type: Toast['type'] = 'info') => {
    setOperationLog(prev => ({ lines: [...(prev?.lines ?? []), message] }))
  }, [])

  // 确认对话框（替代原生 confirm）
  const showConfirm = useCallback((message: string, onConfirm: () => void) => {
    setConfirmDialog({ message, onConfirm })
  }, [])

  // 输入对话框（替代原生 prompt）
  const showPrompt = useCallback((title: string, onSubmit: (v: string) => void, defaultValue = '') => {
    setPromptDialog({ title, value: defaultValue, onSubmit })
    setTimeout(() => {
      const input = promptInputRef.current
      if (input) {
        input.focus()
        input.select()
      }
    }, 50)
  }, [])

  // 冲突对话框（询问用户替换、重命名或跳过）
  const showConflict = useCallback((item: ConflictItem, remaining: number): Promise<{ action: 'replace' | 'rename' | 'skip', applyToAll: boolean }> => {
    return new Promise((resolve) => {
      setConflictDialog({ item, remaining, resolve })
    })
  }, [])

  // 从 SQLite 加载收藏夹
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    invoke<string[]>('fb_favorites_list', { sessionId }).then(paths => {
      if (!cancelled) setFavorites(paths)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [sessionId])

  const addFavorite = useCallback((path: string) => {
    if (!favorites.includes(path)) {
      setFavorites(prev => [...prev, path])
      if (sessionId) invoke('fb_favorites_add', { sessionId, path }).catch(() => {})
      showToast(t('files.addedToFavorites', { path }), 'success')
    } else {
      showToast(t('files.alreadyInFavorites'), 'info')
    }
  }, [favorites, sessionId, showToast])

  const removeFavorite = useCallback((path: string) => {
    setFavorites(prev => prev.filter(p => p !== path))
    if (sessionId) invoke('fb_favorites_remove', { sessionId, path }).catch(() => {})
    showToast(t('files.removedFromFavorites', { path }), 'info')
  }, [sessionId, showToast])

  const isFavorite = useCallback((path: string) => {
    return favorites.includes(path)
  }, [favorites])

  const toggleFavorite = useCallback((path: string) => {
    if (isFavorite(path)) {
      removeFavorite(path)
    } else {
      addFavorite(path)
    }
  }, [addFavorite, isFavorite, removeFavorite])

  useLayoutEffect(() => {
    activeDirectoryScopeRef.current = directoryScope
    initializedRef.current = false
    directoryPendingRef.current = false
    committedDirectoryRef.current = null
    recentFoldersRef.current = readRecentFolders(recentFoldersKey)
    setRecentFolders(recentFoldersRef.current)
    setDirectoryHistory({ paths: [], index: -1 })
    setCurrentPath('/')
    setPathInputValue('/')
    setFiles([])
    setCacheTime(0)
    setLoading(directoryScope !== null)
    setFavorites([])
    setSelectedFiles(new Set())
    setLastClickedFile(null)
    setSearchQuery('')
    setClipboard(null)
    setContextMenu(null)
    setBgContextMenu(null)
    setOpenFolderMenu(null)
    return () => {
      activeDirectoryScopeRef.current = null
      directoryRequestRef.current += 1
    }
  }, [directoryScope, recentFoldersKey])

  const navigateTo = useCallback(async (path: string, options: DirectoryNavigationOptions = {}) => {
    if (!sessionId || activeDirectoryScopeRef.current !== directoryScope) return
    const { forceRefresh, historyIndex, reportError = true, keepPathInputOnError, backgroundRefresh } = options
    if (isWindows) {
      path = path.replaceAll('\\', '/')
      if (/^[A-Za-z]:(\/|$)/.test(path)) path = '/' + path
    }
    const absolutePath = path.startsWith('/')
      ? path
      : currentPath === '/' ? `/${path}` : `${currentPath}/${path}`
    const resolvedPath = absolutePath.replace(/\/+$/, '') || '/'
    if (backgroundRefresh && (directoryPendingRef.current || committedDirectoryRef.current?.path !== resolvedPath)) return

    const request = ++directoryRequestRef.current
    directoryPendingRef.current = true
    if (!backgroundRefresh) {
      setSearchQuery('')
      setSelectedFiles(new Set())
      setLastClickedFile(null)
      setContextMenu(null)
      setBgContextMenu(null)
    }

    let cachedJson: string | null = null
    if (!forceRefresh && !backgroundRefresh) {
      try {
        const result = await invoke<[string, number] | null>('fb_cache_get', { sessionId, path: resolvedPath })
        if (request !== directoryRequestRef.current) return
        if (result) {
          const cached: FileEntry[] = JSON.parse(result[0])
          cached.sort((a, b) => a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name))
          cachedJson = result[0]
          setFiles(cached)
          setCurrentPath(resolvedPath)
          setPathInputValue(resolvedPath)
          setCacheTime(result[1])
        }
      } catch {}
    }
    if (request !== directoryRequestRef.current) return

    setLoading(!cachedJson && !backgroundRefresh)
    try {
      const json = await invoke<string>('ssh_list_dir', { sessionId, path: resolvedPath })
      if (request !== directoryRequestRef.current) return
      const entries: FileEntry[] = JSON.parse(json)
      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      const timestamp = Date.now()
      committedDirectoryRef.current = { path: resolvedPath, entries, timestamp }
      if (backgroundRefresh) {
        const visible = new Set(entries.map(entry => entry.name))
        setSelectedFiles(prev => new Set([...prev].filter(name => visible.has(name))))
      }
      setFiles(entries)
      setCurrentPath(resolvedPath)
      if (!backgroundRefresh) setPathInputValue(resolvedPath)
      setCacheTime(timestamp)
      setDirectoryHistory(previous => {
        if (historyIndex !== undefined && previous.paths[historyIndex] === resolvedPath) {
          return { ...previous, index: historyIndex }
        }
        if (previous.paths[previous.index] === resolvedPath) return previous
        const paths = [...previous.paths.slice(0, previous.index + 1), resolvedPath].slice(-MAX_DIRECTORY_HISTORY)
        return { paths, index: paths.length - 1 }
      })
      const previousRecent = readRecentFolders(recentFoldersKey, recentFoldersRef.current)
      if (!backgroundRefresh && previousRecent[0] !== resolvedPath) {
        const recent = [resolvedPath, ...previousRecent.filter(value => value !== resolvedPath)].slice(0, MAX_RECENT_FOLDERS)
        recentFoldersRef.current = recent
        setRecentFolders(recent)
        if (recentFoldersKey) {
          try { localStorage.setItem(recentFoldersKey, JSON.stringify(recent)) } catch {}
        }
      }

      if (json !== cachedJson || forceRefresh) {
        invoke('fb_cache_put', { sessionId, path: resolvedPath, data: json, fileCount: entries.length }).catch(() => {})
      } else {
        invoke('fb_cache_touch', { sessionId, path: resolvedPath }).catch(() => {})
      }
      if (pathKey && !backgroundRefresh) invoke('ui_state_set', { key: pathKey, value: resolvedPath }).catch(() => {})
    } catch (e) {
      if (request !== directoryRequestRef.current) return
      const restored = committedDirectoryRef.current
      setFiles(restored?.entries ?? [])
      setCurrentPath(restored?.path ?? '/')
      if (!keepPathInputOnError) setPathInputValue(restored?.path ?? '/')
      setCacheTime(restored?.timestamp ?? 0)
      if (reportError) showToast(t('files.dirNotFound', { path: resolvedPath }), 'error')
      console.error('list_dir error:', e)
      return false
    } finally {
      if (request === directoryRequestRef.current) {
        directoryPendingRef.current = false
        setLoading(false)
      }
    }
    return true
  }, [sessionId, directoryScope, currentPath, pathKey, recentFoldersKey, showToast, t, isWindows])

  useLayoutEffect(() => {
    if (gridRef.current) gridRef.current.scrollTop = 0
  }, [currentPath])

  const refreshVisibleDirectory = useCallback((path: string) => navigateTo(path, { backgroundRefresh: true }), [navigateTo])

  useImperativeHandle(ref, () => ({
    jumpToPath: (path: string) => navigateTo(path),
    refreshCurrentDirectory: () => refreshVisibleDirectory(currentPath),
    focus: () => {
      if (editor && !editor.minimized) {
        if (editor.delimited?.view !== 'table') codeEditorRef.current?.focus()
      } else {
        fileBrowserRef.current?.focus()
      }
    },
  }), [navigateTo, refreshVisibleDirectory, currentPath, editor])

  // 获取当前目录中的唯一文件名
  const getUniqueName = useCallback((name: string, reserved: Set<string>) => {
    const dotIdx = name.lastIndexOf('.')
    const base = dotIdx > 0 ? name.substring(0, dotIdx) : name
    const ext = dotIdx > 0 ? name.substring(dotIdx) : ''
    for (let i = 1; ; i++) {
      const candidate = base + ' (copy ' + i + ')' + ext
      if (!reserved.has(nameKey(candidate))) {
        reserved.add(nameKey(candidate))
        return candidate
      }
    }
  }, [nameKey])

  // 粘贴或下载前检查磁盘空间和写权限
  const checkDirReady = useCallback(async (): Promise<{ ok: boolean; existingFiles: Map<string, 'file' | 'dir'> }> => {
    if (!sessionId) return { ok: false, existingFiles: new Map() }
    try {
      const raw = await invoke<string>('ssh_check_space', { sessionId, path: currentPath })
      const parts = raw.split(/^---\r?$/m).map(s => s.trim())
      const availBytes = parseInt(parts[0]) || 0
      const writeOk = parts[1] === 'OK'
      // 解析 find -printf '%y' 返回的带类型代码文件列表：d=目录，f=文件，l=链接等
      const fileMap = new Map<string, 'file' | 'dir'>()
      ;(parts[2] || '').split(/\r?\n/).filter(Boolean).forEach(line => {
        const lastPipe = line.lastIndexOf('|')
        if (lastPipe > 0) {
          const name = line.substring(0, lastPipe)
          const typeCode = line.substring(lastPipe + 1)
          fileMap.set(nameKey(name), typeCode === 'd' ? 'dir' : 'file')
        }
      })

      if (!writeOk) {
        showToast(t('files.noWritePerm'), 'error')
        return { ok: false, existingFiles: fileMap }
      }
      if (availBytes < 1024) {
        showToast(t('files.insufficientSpace'), 'error')
        return { ok: false, existingFiles: fileMap }
      }
      return { ok: true, existingFiles: fileMap }
    } catch {
      // 回退使用当前文件数组（不包含类型信息）
      const fallbackMap = new Map<string, 'file' | 'dir'>()
      files.forEach(f => fallbackMap.set(nameKey(f.name), f.isDir ? 'dir' : 'file'))
      return { ok: true, existingFiles: fallbackMap }
    }
  }, [sessionId, currentPath, files, showToast, nameKey])

  useEffect(() => {
    const unlisten = listen<{ sessionId: string; progress: number; status: string }>('download-progress', ({ payload }) => {
      if (payload.sessionId !== sessionId || payload.status !== 'downloading') return
      setDownloadProgress(prev => prev && { progress: payload.progress, status: payload.status })
    })
    return () => { unlisten.then(f => f()) }
  }, [sessionId])

  // 监听归档进度事件
  useEffect(() => {
    const unlisten = listen<{ sessionId: string; line: string; status: string }>('archive-progress', (e) => {
      if (e.payload.sessionId !== sessionId) return
      setArchiveProgress(prev => {
        if (!prev) return prev
        const isDone = e.payload.status === 'done'
        return {
          ...prev,
          logs: [...prev.logs.slice(-499), e.payload.line],
          done: isDone || prev.done,
        }
      })
    })
    return () => { unlisten.then(f => f()) }
  }, [sessionId])

  // 监听复制进度事件
  useEffect(() => {
    const unlisten = listen<{ sessionId: string; line: string; status: string }>('copy-progress', (e) => {
      if (e.payload.sessionId !== sessionId) return
      setCopyProgress(prev => {
        if (!prev) return prev
        return {
          ...prev,
          logs: [...prev.logs.slice(-499), e.payload.line],
          done: e.payload.status === 'error' || prev.done,
        }
      })
    })
    return () => { unlisten.then(f => f()) }
  }, [sessionId])

  // 自动将归档日志滚动到底部
  useEffect(() => {
    if (archiveLogRef.current) {
      archiveLogRef.current.scrollTop = archiveLogRef.current.scrollHeight
    }
  }, [archiveProgress?.logs])

  // 自动将复制日志滚动到底部
  useEffect(() => {
    if (copyLogRef.current) {
      copyLogRef.current.scrollTop = copyLogRef.current.scrollHeight
    }
  }, [copyProgress?.logs])

  // 自动将操作日志滚动到底部
  useEffect(() => {
    if (operationLogRef.current) {
      operationLogRef.current.scrollTop = operationLogRef.current.scrollHeight
    }
  }, [operationLog?.lines.length])

  // 最后一条记录后 5 秒自动关闭操作日志
  useEffect(() => {
    if (operationLog) {
      const timer = setTimeout(() => setOperationLog(null), 5000)
      return () => clearTimeout(timer)
    }
  }, [operationLog?.lines.length])

  // 完成后 5 秒自动关闭归档面板
  useEffect(() => {
    if (archiveProgress?.done) {
      const timer = setTimeout(() => setArchiveProgress(null), 5000)
      return () => clearTimeout(timer)
    }
  }, [archiveProgress?.done])

  // 完成后 5 秒自动关闭复制面板
  useEffect(() => {
    if (copyProgress?.done) {
      const timer = setTimeout(() => setCopyProgress(null), 5000)
      return () => clearTimeout(timer)
    }
  }, [copyProgress?.done])

  // 防止 WebView2 在原生层拦截文件拖放
  // 此处必须使用原生 DOM 监听器（不能使用 React 合成事件）
  // 仅调用 preventDefault，不要调用 stopPropagation，以便 React 事件仍能触发
  useEffect(() => {
    const prevent = (e: DragEvent) => {
      e.preventDefault()
    }
    window.addEventListener('dragover', prevent, false)
    window.addEventListener('drop', prevent, false)
    return () => {
      window.removeEventListener('dragover', prevent, false)
      window.removeEventListener('drop', prevent, false)
    }
  }, [])

  // 处理从本地电脑拖入或通过文件选择器选中的文件
  const prepareUpload = async (entries: { file: File; relPath: string }[], folders: string[] = []) => {
    if (!sessionId || (!entries.length && !folders.length)) return
    const { ok, existingFiles } = await checkDirReady()
    if (!ok || activeDirectoryScopeRef.current !== directoryScope) return
    const roots = new Map<string, string>()
    const paths = [...folders, ...entries.map(entry => entry.relPath)]
    for (const path of paths) {
      const parts = path.split('/')
      if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0') || (isWindows && /[\\:*?"<>|]/.test(part)))) {
        showToast(t('files.createFailed', { error: path }), 'error')
        return
      }
      roots.set(parts[0], parts[0])
    }
    const reserved = new Set([...existingFiles.keys(), ...Array.from(roots.keys(), nameKey)])
    const conflicts = [...roots.keys()].filter(name => existingFiles.has(nameKey(name)))
    const replace = new Set<string>()
    let globalAction: 'replace' | 'rename' | 'skip' | undefined
    for (const [index, name] of conflicts.entries()) {
      let action = globalAction
      if (!action) {
        const result = await showConflict({ name, isDir: existingFiles.get(nameKey(name)) === 'dir' }, conflicts.length - index - 1)
        if (activeDirectoryScopeRef.current !== directoryScope) return
        action = result.action
        if (result.applyToAll) globalAction = action
      }
      if (action === 'skip') roots.delete(name)
      else if (action === 'rename') roots.set(name, getUniqueName(name, reserved))
      else replace.add(name)
    }
    const base = currentPath === '/' ? '' : currentPath
    const directories = new Set<string>()
    const items: UploadFile[] = []
    for (const [index, path] of paths.entries()) {
      const parts = path.split('/')
      const root = parts[0]
      const name = roots.get(root)
      if (!name) continue
      parts[0] = name
      const isFolder = index < folders.length
      for (let i = 1; i < parts.length + Number(isFolder); i++) {
        directories.add(base + '/' + parts.slice(0, i).join('/'))
      }
      if (!isFolder) {
        const fileName = parts.join('/')
        items.push({
          file: entries[index - folders.length].file,
          fileName, remotePath: base + '/' + fileName, overwrite: replace.has(root),
        })
      }
    }
    const ordered = [...directories].sort((a, b) => a.length - b.length)
    try {
      for (let i = 0; i < ordered.length; i += 32) {
        if (activeDirectoryScopeRef.current !== directoryScope) return
        await invoke('ssh_create_dirs_batch', { sessionId, paths: ordered.slice(i, i + 32) })
      }
    } catch (error) {
      showToast(t('files.createFolderFailed', { error }), 'error')
      void refreshVisibleDirectory(currentPath)
      return
    }
    if (activeDirectoryScopeRef.current !== directoryScope) return
    if (items.length) onStartUpload?.(items)
    else if (ordered.length) void refreshVisibleDirectory(currentPath)
  }

  // ponytail：递归遍历拖放得到的 FileSystemDirectoryEntry
  const readEntries = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
    new Promise((resolve, reject) => reader.readEntries(resolve, reject))

  const walkDragEntries = async (entry: FileSystemEntry, prefix = ''): Promise<{ files: { file: File; relPath: string }[]; dirs: string[] }> => {
    if (entry.isFile) {
      return new Promise((resolve) => {
        (entry as FileSystemFileEntry).file(f => resolve({ files: [{ file: f, relPath: prefix + entry.name }], dirs: [] }), () => resolve({ files: [], dirs: [] }))
      })
    }
    if (entry.isDirectory) {
      const dirPath = prefix + entry.name
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      const allEntries: FileSystemEntry[] = []
      let batch: FileSystemEntry[]
      do {
        batch = await readEntries(reader)
        allEntries.push(...batch)
      } while (batch.length > 0)
      const results = await Promise.all(allEntries.map(e => walkDragEntries(e, dirPath + '/')))
      // ponytail：包含目录自身，以便创建空目录
      return { files: results.flatMap(r => r.files), dirs: [dirPath, ...results.flatMap(r => r.dirs)] }
    }
    return { files: [], dirs: [] }
  }

  // ponytail：原生 <input webkitdirectory>，与拖放使用相同的延迟 File 对象，无需 makeLazyFile
  const handleUploadFolder = useCallback(() => {
    folderInputRef.current?.click()
  }, [])

  const handleFolderInputChange = async () => {
    const input = folderInputRef.current
    if (!input?.files?.length) return
    const entries = Array.from(input.files, file => ({ file, relPath: file.webkitRelativePath || file.name }))
    input.value = ''
    await prepareUpload(entries)
  }

  const handleUploadFilesBtn = useCallback(() => {
    filesInputRef.current?.click()
  }, [])

  const handleFilesInputChange = async () => {
    const input = filesInputRef.current
    if (!input?.files?.length) return
    const entries = Array.from(input.files, file => ({ file, relPath: file.name }))
    input.value = ''
    await prepareUpload(entries)
  }

  useEffect(() => {
    if (!uploadMenuOpen) return
    const handleClick = () => setUploadMenuOpen(false)
    document.addEventListener('click', handleClick)
    return () => document.removeEventListener('click', handleClick)
  }, [uploadMenuOpen])

  // 处理从本地电脑拖入的文件或目录
  const handleDropFiles = async (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDropActive(false)
    const entries: { file: File; relPath: string }[] = []
    const folders: FileSystemEntry[] = []
    const dirs: string[] = []
    for (const item of Array.from(e.dataTransfer.items)) {
      const entry = item.webkitGetAsEntry?.()
      if (entry?.isDirectory) folders.push(entry)
      else {
        const file = item.getAsFile()
        if (file) entries.push({ file, relPath: file.name })
      }
    }
    try {
      for (const folder of folders) {
        const result = await walkDragEntries(folder)
        entries.push(...result.files)
        dirs.push(...result.dirs)
      }
      await prepareUpload(entries, dirs)
    } catch (error) {
      showToast(t('files.readFailed', { error }), 'error')
    }
  }

  // 使用计数器跟踪 drag-enter/leave，避免经过子元素时闪烁
  const dragCounterRef = useRef(0)

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer.types.includes('Files')) {
      dragCounterRef.current += 1
      setDropActive(true)
    }
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current -= 1
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0
      setDropActive(false)
    }
  }, [])

  useEffect(() => {
    if (!sessionId) return
    if (jumpToPath) {
      initializedRef.current = true
      const needsFallback = !committedDirectoryRef.current
      void navigateTo(jumpToPath, { forceRefresh: needsFallback }).then(ok => {
        if (ok === false && needsFallback && jumpToPath !== '/') {
          void navigateTo('/', { forceRefresh: true, reportError: false })
        }
      })
      return
    }
    if (!initializedRef.current) {
      initializedRef.current = true
      const request = directoryRequestRef.current
      ;(async () => {
        const saved = pathKey ? await invoke<string>('ui_state_get', { key: pathKey }).catch(() => '') : ''
        if (request !== directoryRequestRef.current) return
        if (saved) {
          const ok = await navigateTo(saved, { forceRefresh: true, reportError: false })
          if (ok !== false) return
        }
        const homeRequest = directoryRequestRef.current
        const home = await invoke<string>('ssh_get_cwd', { sessionId }).catch(() => '/')
        if (homeRequest !== directoryRequestRef.current) return
        const ok = await navigateTo(home || '/', { forceRefresh: true, reportError: home === '/' })
        if (ok === false && home !== '/') {
          await navigateTo('/', { forceRefresh: true })
        }
      })()
    }
  }, [sessionId, directoryScope, jumpToPath]) // eslint-disable-line

  // 点击外部时关闭建议列表
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (favoritesDropdownRef.current && !favoritesDropdownRef.current.contains(e.target as Node)) {
        setOpenFolderMenu(null)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // 编辑路径：验证后跳转
  const handleGoToPath = async () => {
    const p = pathInputValue.trim() || '/'
    const target = p.startsWith('/') ? p : '/' + p
    if (await navigateTo(target, { keepPathInputOnError: true }) && document.activeElement === pathInputRef.current) {
      fileBrowserRef.current?.focus()
    }
  }

  const moveInDirectoryHistory = (direction: -1 | 1) => {
    const index = directoryHistory.index + direction
    const path = directoryHistory.paths[index]
    if (path) {
      fileBrowserRef.current?.focus({ preventScroll: true })
      void navigateTo(path, { historyIndex: index })
    }
  }

  const copyRemotePaths = async (paths: string[]) => {
    try {
      const displayPaths = isWindows ? paths.map(p => p.replace(/^\/([A-Z]:)/i, '$1').replaceAll('/', '\\').replace(/^([A-Z]:)$/i, '$1\\')) : paths
      await navigator.clipboard.writeText(displayPaths.join('\n'))
      showToast(t('files.remotePathCopied'), 'success')
    } catch (error) {
      showToast(t('files.copyRemotePathFailed', { error: String(error) }), 'error')
    }
  }

  // 基于指针的拖放（在 WebView2 中更可靠）
  const handleItemMouseDown = (e: React.MouseEvent, entry: FileEntry) => {
    if (e.button !== 0) return // 仅左键
    dragItemRef.current = entry
    dragStartPos.current = { x: e.clientX, y: e.clientY }
    isDragging.current = false
  }

  // 用于拖动的全局 mousemove/mouseup
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!dragItemRef.current || !dragStartPos.current) return
      const dx = e.clientX - dragStartPos.current.x
      const dy = e.clientY - dragStartPos.current.y
      // 移动至少 5px 后才开始拖动（避免点击时误触发拖动）
      if (!isDragging.current) {
        if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return
        isDragging.current = true
        document.body.classList.add('dragging-files')
        setDraggingName(dragItemRef.current.name)
      }
      setDragGhost({ name: dragItemRef.current.name, isDir: dragItemRef.current.isDir, x: e.clientX, y: e.clientY })

      // 使用 elementFromPoint 查找放置目标
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null
      if (el) {
        const fbItem = el.closest('[data-fb-name]') as HTMLElement | null
        if (fbItem) {
          const targetName = fbItem.dataset.fbName || ''
          if (targetName && targetName !== dragItemRef.current.name) {
            setDragOverTarget(targetName)
            return
          }
        }
      }
      setDragOverTarget(null)
    }

    const onMouseUp = async (e: MouseEvent) => {
      if (!dragItemRef.current) return
      const dragged = dragItemRef.current
      const wasDragging = isDragging.current

      // 重置状态
      dragItemRef.current = null
      dragStartPos.current = null
      isDragging.current = false
      setDragGhost(null)
      setDraggingName(null)
      document.body.classList.remove('dragging-files')

      if (!wasDragging) {
        setDragOverTarget(null)
        return
      }

      // 查找放置目标
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null
      setDragOverTarget(null)
      if (!el) return

      const fbItem = el.closest('[data-fb-name]') as HTMLElement | null
      if (!fbItem) return

      const targetName = fbItem.dataset.fbName || ''
      if (!targetName || targetName === dragged.name) return

      const targetIsDir = fbItem.dataset.fbIsdir === 'true'

      if (targetIsDir) {
        // 将文件移入文件夹；如果拖动项已选中，则移动所有选中项
        if (!sessionId) return
        const toMove = selectedFiles.has(dragged.name) && selectedFiles.size > 1
          ? files.filter(f => selectedFiles.has(f.name))
          : [dragged]
        let ok = 0, fail = 0
        for (const item of toMove) {
          const srcPath = currentPath === '/' ? `/${item.name}` : `${currentPath}/${item.name}`
          const dstPath = currentPath === '/' ? `/${targetName}/${item.name}` : `${currentPath}/${targetName}/${item.name}`
          try {
            await invoke('ssh_rename_file', { sessionId, oldPath: srcPath, newPath: dstPath })
            ok++
          } catch { fail++ }
        }
        if (fail === 0) showToast(t('files.movedItems', { count: ok }), 'success')
        else showToast(t('files.moveFailed', { ok, fail }), 'error')
        setSelectedFiles(new Set())
        refreshVisibleDirectory(currentPath)
      } else {
        // 在本地数组中重新排序文件
        setFiles(prev => {
          const newFiles = [...prev]
          const dragIdx = newFiles.findIndex(f => f.name === dragged.name)
          const targetIdx = newFiles.findIndex(f => f.name === targetName)
          if (dragIdx < 0 || targetIdx < 0) return prev
          const [removed] = newFiles.splice(dragIdx, 1)
          newFiles.splice(targetIdx, 0, removed)
          return newFiles
        })
      }
    }

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [sessionId, currentPath, showToast, refreshVisibleDirectory, selectedFiles, files])

  const handleItemClick = (entry: FileEntry, e: React.MouseEvent) => {
    fileBrowserRef.current?.focus({ preventScroll: true })
    if (e.ctrlKey || e.metaKey) {
      // 切换单个选中状态
      setSelectedFiles(prev => {
        const next = new Set(prev)
        if (next.has(entry.name)) next.delete(entry.name)
        else next.add(entry.name)
        return next
      })
      setLastClickedFile(entry.name)
    } else if (e.shiftKey && lastClickedFile) {
      // 范围选择
      const lastIdx = filteredFiles.findIndex(f => f.name === lastClickedFile)
      const currIdx = filteredFiles.findIndex(f => f.name === entry.name)
      if (lastIdx >= 0 && currIdx >= 0) {
        const [start, end] = [Math.min(lastIdx, currIdx), Math.max(lastIdx, currIdx)]
        setSelectedFiles(new Set(filteredFiles.slice(start, end + 1).map(f => f.name)))
      }
    } else {
      // 单选
      setSelectedFiles(new Set([entry.name]))
      setLastClickedFile(entry.name)
    }
  }

  const handleItemDoubleClick = (entry: FileEntry) => {
    if (entry.isDir) {
      const newPath = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`
      navigateTo(newPath)
    } else if (isImageFile(entry.name)) {
      openImageLocal(entry)
    } else {
      openEditor(entry)
    }
  }

  const openImageLocal = async (entry: FileEntry) => {
    if (!sessionId) return
    const filePath = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`
    showToast(t('files.downloadingFile', { name: entry.name }), 'info')
    try {
      await invoke<string>('ssh_download_to_local', {
        sessionId,
        remotePath: filePath,
        fileName: entry.name,
      })
      showToast(t('files.openImage', { name: entry.name }), 'success')
      
    } catch (e) {
      showToast(t('files.failedOpenImage', { error: e }), 'error')
    }
  }

  useLayoutEffect(() => {
    setConfirmDialog(null)
    return () => { editorRequestRef.current += 1 }
  }, [sessionId])

  const openEditor = async (entry: FileEntry, view: 'table' | 'source' = 'table', discardChanges = false) => {
    if (!sessionId || (editor?.sessionId === sessionId && editor.saving)) return
    // ponytail：允许所有不超过 3 MB 的文件，不限制格式
    if (entry.size > MAX_EDITABLE_SIZE) {
      showToast(t('files.binaryOrLarge'), 'info')
      return
    }
    const filePath = resolvePath(entry)
    if (editor?.sessionId === sessionId && editor.path === filePath) {
      setEditor(prev => prev && { ...prev, minimized: false })
      if (editor.delimited && editor.delimited.view !== view) switchEditorView(view)
      return
    }
    if (editor?.dirty && !discardChanges) {
      showConfirm(t('files.unsavedChanges'), () => { void openEditor(entry, view, true) })
      return
    }
    const id = ++editorRequestRef.current
    setEditor(null)
    try {
      const [content, revision] = await invoke<[string, string]>('ssh_read_file', { sessionId, path: filePath })
      if (id !== editorRequestRef.current) return
      const extension = getFileExtension(entry.name)
      const preferredDelimiter = extension === 'csv' ? ',' : extension === 'tsv' ? '\t' : null
      setEditor({
        id,
        sessionId,
        path: filePath,
        name: entry.name,
        initialContent: content,
        revision,
        language: detectLanguage(filePath, content),
        dirty: false,
        saving: false,
        delimited: preferredDelimiter ? {
          preferredDelimiter,
          view,
          tableContent: view === 'table' ? content : null,
          sourceOpened: view === 'source',
        } : undefined,
      })
    } catch (e) {
      if (id !== editorRequestRef.current) return
      showToast(String(e) === 'NOT_UTF8_TEXT' ? t('files.binaryOrLarge') : t('files.readFailed', { error: e }), 'error')
    }
  }

  const switchEditorView = (view: 'table' | 'source') => {
    const delimited = editor?.delimited
    if (!delimited || delimited.view === view) return
    const tableContent = view === 'table'
      ? codeEditorRef.current?.getContent() ?? editor.initialContent
      : delimited.tableContent
    setEditor(prev => prev && {
      ...prev,
      delimited: { ...delimited, view, tableContent, sourceOpened: true },
    })
  }

  const closeEditor = () => {
    if (editor?.saving) return
    if (editor?.dirty) {
      showConfirm(t('files.unsavedChanges'), () => setEditor(null))
      return
    }
    setEditor(null)
  }

  const handleSaveFile = async (expectedRevision?: string) => {
    const editorHandle = codeEditorRef.current
    if (!editor?.dirty || !sessionId || editor.sessionId !== sessionId || !editorHandle ||
        editor.saving || savingEditorIdRef.current === editor.id) return
    const { id, path, name } = editor
    const content = editorHandle.getContent()
    savingEditorIdRef.current = id
    setEditor(prev => prev && { ...prev, saving: true })
    try {
      const revision = await invoke<string>('ssh_write_file', { sessionId, path, content, expectedRevision: expectedRevision ?? editor.revision })
      if (codeEditorRef.current === editorHandle) editorHandle.markSaved(content)
      setEditor(prev => prev?.id === id ? { ...prev, revision } : prev)
      showToast(t('files.savedFile', { name }), 'success')
      void refreshVisibleDirectory(currentPath)
    } catch (e) {
      const changed = /^FILE_CHANGED:([0-9a-f]{64})$/.exec(String(e))
      if (changed && codeEditorRef.current === editorHandle) {
        showConfirm(t('files.changedOnServer', { name }), () => {
          if (codeEditorRef.current === editorHandle) void handleSaveFile(changed[1])
        })
      } else {
        showToast(String(e) === 'NOT_UTF8_TEXT' ? t('files.binaryOrLarge') : t('files.saveFailedMsg', { error: e }), 'error')
      }
    } finally {
      if (savingEditorIdRef.current === id) savingEditorIdRef.current = null
      setEditor(prev => prev?.id === id ? { ...prev, saving: false } : prev)
    }
  }

  const handleEditorDirtyChange = useCallback((dirty: boolean) => {
    setEditor(prev => prev && prev.dirty !== dirty ? { ...prev, dirty } : prev)
  }, [])

  const handleDelete = () => {
    const entries = getSelectedEntries()
    if (entries.length === 0) return
    const msg = entries.length === 1
      ? t('files.deleteFileMsg', { type: entries[0].isDir ? t('files.folder') : t('files.file'), name: entries[0].name })
      : t('files.deleteItemsMsg', { count: entries.length })
    showConfirm(msg, async () => {
      try {
        // 分离文件和目录
        const files = entries.filter(e => !e.isDir).map(e => resolvePath(e))
        const dirs = entries.filter(e => e.isDir).map(e => resolvePath(e))

        const logs: string[] = []

        // 先删除文件（单条命令）
        if (files.length > 0) {
          const output = await invoke<string>('ssh_delete_files_batch', {
            sessionId,
            paths: files,
            isDir: false,
          })
          if (output) logs.push(output.trim())
        }

        // 再删除目录（单条命令）
        if (dirs.length > 0) {
          const output = await invoke<string>('ssh_delete_files_batch', {
            sessionId,
            paths: dirs,
            isDir: true,
          })
          if (output) logs.push(output.trim())
        }

        if (logs.length > 0) {
          setDeleteLog(logs.join('\n'))
          setTimeout(() => setDeleteLog(null), 5000)
        }

        showToast(t('files.deletedItems', { count: entries.length }), 'success')
        setSelectedFiles(new Set())
        refreshVisibleDirectory(currentPath)
      } catch (e) {
        showToast(String(e), 'error')
        void refreshVisibleDirectory(currentPath)
      }
    })
  }

  const handleNewFile = () => {
    showPrompt(t('files.newFileName'), async (name) => {
      if (!name) return
      const filePath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`
      try {
        await invoke('ssh_write_file', { sessionId, path: filePath, content: '', expectedRevision: null })
        showToast(t('files.createdFile', { name }), 'success')
        refreshVisibleDirectory(currentPath)
      } catch (e) {
        showToast(t('files.createFailed', { error: e }), 'error')
      }
    })
  }

  const handleNewFolder = () => {
    showPrompt(t('files.newFolderName'), async (name) => {
      if (!name) return
      const dirPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`
      try {
        await invoke('ssh_create_dir', { sessionId, path: dirPath })
        showToast(t('files.createdFolder', { name }), 'success')
        refreshVisibleDirectory(currentPath)
      } catch (e) {
        showToast(t('files.createFolderFailed', { error: e }), 'error')
      }
    })
  }

  const handleCopy = (entries?: FileEntry[]) => {
    const items = entries || getSelectedEntries()
    if (items.length === 0) return
    const paths = items.map(e => resolvePath(e))
    const names = items.map(e => e.name)
    const isDirs = items.map(e => e.isDir)
    const hasDirs = items.some(e => e.isDir)
    setClipboard({ paths, names, isDirs, hasDirs, mode: 'copy' })
    showToast(t('files.copiedItems', { count: items.length }), 'info')
  }

  const handleCut = (entries?: FileEntry[]) => {
    const items = entries || getSelectedEntries()
    if (items.length === 0) return
    const paths = items.map(e => resolvePath(e))
    const names = items.map(e => e.name)
    const isDirs = items.map(e => e.isDir)
    const hasDirs = items.some(e => e.isDir)
    setClipboard({ paths, names, isDirs, hasDirs, mode: 'cut' })
    showToast(t('files.cutItems', { count: items.length }), 'info')
  }

  const handlePaste = async () => {
    if (!clipboard || !sessionId) return
    const { ok, existingFiles } = await checkDirReady()
    if (!ok) return

    // 处理粘贴冲突
    const reserved = new Set([...existingFiles.keys(), ...clipboard.names.map(nameKey)])
    const pasteConflicts: string[] = []
    for (let i = 0; i < clipboard.names.length; i++) {
      if (existingFiles.has(nameKey(clipboard.names[i]))) {
        pasteConflicts.push(clipboard.names[i])
      }
    }
    const pasteResolutions = new Map<string, 'replace' | 'rename' | 'skip'>()
    if (pasteConflicts.length > 0) {
      let globalAction: 'replace' | 'rename' | 'skip' | null = null
      for (let i = 0; i < pasteConflicts.length; i++) {
        const name = pasteConflicts[i]
        if (globalAction) {
          pasteResolutions.set(name, globalAction)
        } else {
          // 使用 existingFiles 映射中的文件类型，而不是在 files 数组中搜索
          const fileType = existingFiles.get(nameKey(name))
          const isDir = fileType === 'dir'
          const remaining = pasteConflicts.length - i - 1
          const result = await showConflict({ name, isDir }, remaining)
          pasteResolutions.set(name, result.action)
          if (result.applyToAll) {
            globalAction = result.action
          }
        }
      }
    }

    let success = 0, fail = 0
    const isCopy = clipboard.mode === 'copy'
    if (isCopy) {
      setCopyProgress({ logs: [], done: false })
    }

    // 检查是否可以使用批量操作（无冲突且类型相同）
    const hasConflicts = pasteConflicts.length > 0
    const allFiles = clipboard.isDirs.every(d => !d) // 全部为文件
    const allDirs = clipboard.isDirs.every(d => d)   // 全部为目录
    const canBatch = !hasConflicts && (allFiles || allDirs) && clipboard.paths.length > 1

    if (canBatch) {
      // 使用批量 API 提高性能
      try {
        await invoke('ssh_copy_files_batch', {
          sessionId,
          sources: clipboard.paths,
          destDir: currentPath,
          isMove: clipboard.mode === 'cut',
        })
        success = clipboard.paths.length
        if (isCopy) {
          setCopyProgress(prev => prev ? { ...prev, done: true } : prev)
        }
        if (clipboard.mode === 'cut') setClipboard(null)
        showToast(t('files.pastedItems', { count: success }), 'success')
        refreshVisibleDirectory(currentPath)
        return
      } catch (e) {
        setCopyProgress(prev => prev && { ...prev, done: true, logs: [...prev.logs, String(e)] })
        showToast(String(e), 'error')
        void refreshVisibleDirectory(currentPath)
        return
      }
    }

    // 并发执行所有复制或移动操作（回退情况或不适用批量操作时）
    const results = await Promise.allSettled(
      clipboard.paths.map(async (srcPath, i) => {
        let name = clipboard.names[i]
        const resolution = pasteResolutions.get(name)
        if (resolution === 'skip') {
          return { status: 'skipped' as const }
        }
        if (resolution === 'rename') {
          name = getUniqueName(name, reserved)
        }
        const dstPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`
        if (srcPath === dstPath && clipboard.mode === 'cut') {
          return { status: 'skipped' as const }
        }

        try {
          if (clipboard.mode === 'copy') {
            if (clipboard.isDirs[i]) {
              await invoke('ssh_copy_dir', { sessionId, src: srcPath, dst: dstPath })
            } else {
              await invoke('ssh_copy_file', { sessionId, src: srcPath, dst: dstPath })
            }
          } else {
            await invoke('ssh_rename_file', { sessionId, oldPath: srcPath, newPath: dstPath })
          }
          return { status: 'success' as const }
        } catch (e) {
          return { status: 'failed' as const, error: e, name: clipboard.names[i] }
        }
      })
    )

    // 统计结果
    results.forEach(result => {
      if (result.status === 'fulfilled') {
        if (result.value.status === 'success') {
          success++
        } else if (result.value.status === 'failed') {
          fail++
          showToast(`Copy failed: ${result.value.name} — ${result.value.error}`, 'error')
        }
      } else {
        fail++
      }
    })

    if (isCopy) {
      setCopyProgress(prev => prev ? { ...prev, done: true } : prev)
    }
    if (clipboard.mode === 'cut') setClipboard(null)
    if (fail === 0) showToast(t('files.pastedItems', { count: success }), 'success')
    else showToast(t('files.pasteFailed', { ok: success, fail }), 'error')
    refreshVisibleDirectory(currentPath)
  }

  const handleRename = (entry: FileEntry) => {
    const oldPath = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`
    showPrompt(t('files.renameTitle', { name: entry.name }), async (newName) => {
      if (!newName || newName === entry.name) return
      const newPath = currentPath === '/' ? `/${newName}` : `${currentPath}/${newName}`
      try {
        await invoke('ssh_rename_file', { sessionId, oldPath, newPath })
        showToast(t('files.renamedTo', { name: newName }), 'success')
        refreshVisibleDirectory(currentPath)
      } catch (e) {
        showToast(t('files.renameFailed', { error: e }), 'error')
      }
    }, entry.name)
  }

  const handleShowInfo = (entry: FileEntry) => {
    const path = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`
    setFileInfo({ entry, path })
  }

  const handleDownload = async () => {
    if (!downloadDialog?.url || !sessionId || downloadProgress) return
    const url = downloadDialog.url.trim()
    if (!url) return

    const { ok, existingFiles } = await checkDirReady()
    if (!ok) return

    // 从 URL 提取文件名
    let fileName = 'download'
    try {
      const urlPath = new URL(url).pathname
      const last = urlPath.split('/').filter(Boolean).pop()
      if (last) {
        const decoded = decodeURIComponent(last)
        if (!/[\\/\0]/.test(decoded) && decoded !== '.' && decoded !== '..' && !(isWindows && /[:*?"<>|]/.test(decoded))) fileName = decoded
      }
    } catch { /* 使用默认值 */ }

    if (existingFiles.has(nameKey(fileName))) {
      const fileType = existingFiles.get(nameKey(fileName))
      const isDir = fileType === 'dir'
      const result = await showConflict({ name: fileName, isDir }, 0)
      if (result.action === 'skip') {
        return
      }
      if (result.action === 'rename') {
        fileName = getUniqueName(fileName, new Set(existingFiles.keys()))
      }
      // 'replace' uses the original fileName
    }
    const destPath = currentPath === '/' ? `/${fileName}` : `${currentPath}/${fileName}`

    setDownloadProgress({ progress: 0, status: 'starting' })
    showToast(t('files.startingDownload', { name: fileName }), 'info')

    try {
      await invoke('ssh_download_file', { sessionId, url, dest: destPath })
      showToast(t('files.downloadedFile', { name: fileName }), 'success')
      setDownloadProgress(null)
      setDownloadDialog(null)
      // 刷新目录以显示下载的文件
      refreshVisibleDirectory(currentPath)
    } catch (e) {
      showToast(t('files.downloadError', { error: e }), 'error')
      setDownloadProgress(null)
    }
  }

  const handleOpenPermissions = (entry?: FileEntry) => {
    // 如果未提供条目，则使用选中的文件
    let paths: string[]
    let names: string[]
    let currentPerms: string

    if (entry) {
      // 来自上下文菜单的单个文件
      const path = currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`
      paths = [path]
      names = [entry.name]
      currentPerms = entry.permissions || '—'
    } else if (selectedFiles.size > 0) {
      // 多个选中的文件
      const entries = getSelectedEntries()
      paths = entries.map(e => currentPath === '/' ? `/${e.name}` : `${currentPath}/${e.name}`)
      names = entries.map(e => e.name)
      currentPerms = entries[0]?.permissions || '—' // 以第一个文件的权限作为参考
    } else {
      return // 没有可设置权限的文件
    }

    setPermissionDialog({ paths, names, currentPerms, mode: '' })
  }

  const handleApplyPermissions = async () => {
    if (!permissionDialog || !permissionDialog.mode) return
    try {
      // 多个文件时使用批量 API，否则使用单文件 API
      if (permissionDialog.paths.length > 1) {
        await invoke('ssh_set_permissions_batch', {
          sessionId,
          paths: permissionDialog.paths,
          mode: permissionDialog.mode
        })
        showToast(t('files.permChangedBatch', { count: permissionDialog.paths.length, mode: permissionDialog.mode }), 'success')
      } else {
        await invoke('ssh_set_permissions', { sessionId, path: permissionDialog.paths[0], mode: permissionDialog.mode })
        showToast(t('files.permChanged', { name: permissionDialog.names[0], mode: permissionDialog.mode }), 'success')
      }
      setPermissionDialog(null)
      refreshVisibleDirectory(currentPath)
    } catch (e) {
      showToast(t('files.permFailed', { error: e }), 'error')
    }
  }

  useEffect(() => {
    if (!saveProgress || saveProgress.active) return
    const timer = setTimeout(() => setSaveProgress(null), 3000)
    return () => clearTimeout(timer)
  }, [saveProgress])

  const handleSaveAs = async (entry: FileEntry) => {
    if (!sessionId || entry.isDir || savingLocalRef.current) return
    savingLocalRef.current = true
    setSaveProgress(null)
    const filePath = resolvePath(entry)
    showToast(t('files.preparingDownload', { name: entry.name }), 'info')
    const t0 = Date.now()
    let unlisten: (() => void) | undefined
    try {
      unlisten = await listen<{ sessionId: string; uploaded: number; total: number }>('save-local-progress', ({ payload }) => {
        if (payload.sessionId !== sessionId || !savingLocalRef.current) return
        const elapsed = (Date.now() - t0) / 1000
        const speed = elapsed > 0 ? payload.uploaded / elapsed : 0
        setSaveProgress(prev => ({ fileName: entry.name, uploaded: payload.uploaded, total: payload.total, speed, active: true, paused: prev?.paused ?? false }))
      })
      const localPath = await invoke<string>('ssh_save_as_local', {
        sessionId,
        remotePath: filePath,
        fileName: entry.name,
      })
      setSaveProgress(prev => prev && { ...prev, active: false })
      showToast(t('files.savedTo', { path: localPath }), 'success')
    } catch (e) {
      setSaveProgress(null)
      if (String(e) !== 'Save cancelled' && String(e) !== 'Transfer stopped') {
        showToast(t('files.saveFailed', { error: e }), 'error')
      }
    } finally {
      unlisten?.()
      savingLocalRef.current = false
      setShowSaveStopConfirm(false)
    }
  }

  const controlSave = async (action: 'pause' | 'resume' | 'stop') => {
    try {
      await invoke('ssh_save_control', { sessionId, action })
      if (action === 'stop') setShowSaveStopConfirm(false)
      else setSaveProgress(prev => prev && { ...prev, paused: action === 'pause' })
    } catch (e) {
      showToast(t('files.saveFailed', { error: e }), 'error')
    }
  }

  const isArchive = (name: string) => /\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar|zip)$/i.test(name)

  // ponytail：预检：压缩或解压前确认 CLI 工具已安装
  const checkToolAvailable = async (tool: 'zip' | 'unzip'): Promise<boolean> => {
    if (!sessionId) return false
    try {
      const [, , exitCode] = await invoke<[string, string, number]>('ssh_exec', {
        sessionId,
        command: `command -v ${tool}`,
      })
      return exitCode === 0
    } catch {
      return false
    }
  }

  const handleCompress = async (names: string[], archiveName: string, format: string) => {
    if (!sessionId || names.length === 0) return
    // ponytail：预检：仅当格式为 zip 时验证 zip 工具
    if (!isWindows && format === 'zip') {
      const hasZip = await checkToolAvailable('zip')
      if (!hasZip) {
        setCompressDialog(null)
        setMissingToolModal('zip')
        return
      }
    }
    setCompressDialog(null)
    const ext = /\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar|zip)$/i.test(archiveName)
      ? ''
      : `.${format}`
    const outputName = archiveName + ext
    const outputPath = currentPath === '/' ? `/${outputName}` : `${currentPath}/${outputName}`
    const paths = names.map(n => currentPath === '/' ? `/${n}` : `${currentPath}/${n}`)
    setArchiveProgress({ type: 'compress', logs: [t('files.compressingItems', { count: names.length })], done: false })
    try {
      await invoke('ssh_compress', { sessionId, paths, output: outputPath, format })
      setArchiveProgress(prev => prev ? { ...prev, done: true } : null)
      showToast(t('files.archiveCreated', { name: outputName }), 'success')
      refreshVisibleDirectory(currentPath)
    } catch (e) {
      setArchiveProgress(prev => prev ? { ...prev, logs: [...prev.logs, `Error: ${e}`], done: true } : null)
      showToast(t('files.compressFailed', { error: e }), 'error')
    }
  }

  const handleExtract = (entry: FileEntry) => {
    if (!sessionId) return
    // ponytail：直接解压到用户选择的 destDir，不根据归档名称创建额外子目录
    showPrompt(t('files.extractTo'), async (destDir) => {
      if (!destDir) return

      const archivePath = resolvePath(entry)
      setArchiveProgress({ type: 'extract', logs: [t('files.extractingFile', { name: entry.name })], done: false })

      try {
        await invoke('ssh_extract', { sessionId, archivePath, destDir })
        setArchiveProgress(prev => prev ? { ...prev, done: true } : null)

        showToast(t('files.extracted', { name: entry.name, dest: destDir }), 'success')
        refreshVisibleDirectory(currentPath)
      } catch (e) {
        setArchiveProgress(prev => prev ? { ...prev, logs: [...prev.logs, `Error: ${e}`], done: true } : null)
        showToast(t('files.extractFailed', { error: e }), 'error')
      }
    }, currentPath)
  }

  const handleItemContextMenu = (e: React.MouseEvent, entry: FileEntry) => {
    e.preventDefault()
    // 如果右键点击的项目不在选区中，则仅选中该项目
    if (!selectedFiles.has(entry.name)) {
      setSelectedFiles(new Set([entry.name]))
      setLastClickedFile(entry.name)
    }
    setContextMenu({ x: e.clientX, y: e.clientY, entry })
  }

  useLayoutEffect(() => {
    for (const [menu, position] of [[menuRef.current, contextMenu], [bgMenuRef.current, bgContextMenu]] as const) {
      if (!menu || !position) continue
      const { width, height } = menu.getBoundingClientRect()
      menu.style.left = `${Math.max(0, Math.min(position.x, window.innerWidth - width - 8))}px`
      menu.style.top = `${Math.max(0, Math.min(position.y, window.innerHeight - height - 8))}px`
    }
  }, [contextMenu, bgContextMenu, sessionId])

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null)
      }
      if (bgMenuRef.current && !bgMenuRef.current.contains(e.target as Node)) {
        setBgContextMenu(null)
      }
    }
    if (contextMenu || bgContextMenu) {
      window.addEventListener('mousedown', handleClick)
      return () => window.removeEventListener('mousedown', handleClick)
    }
  }, [contextMenu, bgContextMenu])

  // 键盘快捷键：F5 刷新，Ctrl+A 全选，Ctrl+C/X/V 复制/剪切/粘贴，Delete 删除
  // 仅在焦点位于 FileBrowser 组件内时拦截
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = e.target
      if (!isActive || (editor && !editor.minimized) || e.defaultPrevented || !(el instanceof HTMLElement) || !fileBrowserRef.current?.contains(el)) return
      if (el.closest('.fb-dialog-overlay') || e.isComposing || el.isContentEditable) return
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ['f', 'l'].includes(e.key.toLowerCase())) {
        e.preventDefault()
        const input = e.key.toLowerCase() === 'f' ? searchRef.current : pathInputRef.current
        input?.focus()
        input?.select()
        return
      }
      if (e.key === 'Escape' && uploadMenuOpen) {
        setUploadMenuOpen(false)
        fileBrowserRef.current.focus()
        return
      }
      if (el.closest('input, textarea, select') || loading) return

      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        moveInDirectoryHistory(e.key === 'ArrowLeft' ? -1 : 1)
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c') {
        e.preventDefault()
        const selected = getSelectedEntries()
        if (selected.length) void copyRemotePaths(selected.map(resolvePath))
        else if (directoryHistory.paths[directoryHistory.index] === currentPath) void copyRemotePaths([currentPath])
        return
      }
      if (e.key === 'F5') {
        e.preventDefault()
        navigateTo(currentPath)
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        setSelectedFiles(new Set(filteredFiles.map(f => f.name)))
      }
      if (e.key === 'Escape') {
        setSelectedFiles(new Set())
        setLastClickedFile(null)
        setContextMenu(null)
        setBgContextMenu(null)
      }
      if (el === fileBrowserRef.current && filteredFiles.length && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
        e.preventDefault()
        const grid = gridRef.current
        if (!grid) return
        const columns = listView ? 1 : getComputedStyle(grid).gridTemplateColumns.split(' ').length
        const delta = e.key === 'ArrowDown' ? columns : e.key === 'ArrowUp' ? -columns : e.key === 'ArrowLeft' ? -1 : 1
        const index = filteredFiles.findIndex(entry => entry.name === lastClickedFile)
        const next = e.key === 'End' ? filteredFiles.length - 1 : e.key === 'Home' || index < 0 ? 0 : Math.max(0, Math.min(filteredFiles.length - 1, index + delta))
        const name = filteredFiles[next].name
        setLastClickedFile(name)
        setSelectedFiles(new Set([name]))
        grid.querySelectorAll<HTMLElement>('[data-fb-name]')[next]?.scrollIntoView({ block: 'nearest' })
      }
      if (e.ctrlKey && e.key === 'c' && selectedFiles.size > 0) {
        e.preventDefault()
        handleCopy()
      }
      if (e.ctrlKey && e.key === 'x' && selectedFiles.size > 0) {
        e.preventDefault()
        handleCut()
      }
      if (e.ctrlKey && e.key === 'v' && clipboard) {
        e.preventDefault()
        handlePaste()
      }
      if (e.key === 'Delete' && selectedFiles.size > 0) {
        handleDelete()
      }
      if (e.key === 'Backspace') {
        e.preventDefault()
        goUp()
      }
      if (e.key === 'Enter' && selectedFiles.size === 1 && !el.closest('button')) {
        e.preventDefault()
        const entry = files.find(f => f.name === [...selectedFiles][0])
        if (entry) handleItemDoubleClick(entry)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [currentPath, selectedFiles, files, navigateTo, editor, directoryHistory, clipboard, resolvePath, getSelectedEntries, t, isActive, uploadMenuOpen, filteredFiles, listView, lastClickedFile, loading])

  const goUp = () => {
    if (currentPath === '/') return
    fileBrowserRef.current?.focus({ preventScroll: true })
    const parts = currentPath.split('/')
    parts.pop()
    navigateTo(parts.join('/') || '/')
  }

  // 在网格空白区域进行框选
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      setRubberBand(prev => prev ? { ...prev, endX: e.clientX, endY: e.clientY } : null)
      // 计算与文件项的交集
      if (!gridRef.current) return
      const rb = { startX: rubberBand?.startX || 0, startY: rubberBand?.startY || 0, endX: e.clientX, endY: e.clientY }
      const left = Math.min(rb.startX, rb.endX)
      const top = Math.min(rb.startY, rb.endY)
      const right = Math.max(rb.startX, rb.endX)
      const bottom = Math.max(rb.startY, rb.endY)
      const selected = new Set<string>()
      gridRef.current.querySelectorAll<HTMLElement>('[data-fb-name]').forEach(el => {
        const r = el.getBoundingClientRect()
        if (r.left < right && r.right > left && r.top < bottom && r.bottom > top) {
          const name = el.dataset.fbName
          if (name) selected.add(name)
        }
      })
      if (selected.size > 0) setSelectedFiles(selected)
    }
    const onMouseUp = () => {
      setRubberBand(null)
    }
    if (rubberBand) {
      window.addEventListener('mousemove', onMouseMove)
      window.addEventListener('mouseup', onMouseUp)
      return () => {
        window.removeEventListener('mousemove', onMouseMove)
        window.removeEventListener('mouseup', onMouseUp)
      }
    }
  }, [rubberBand])

  const handleGridMouseDown = (e: React.MouseEvent) => {
    // 仅在网格空白区域开始框选（左键且不在文件项上）
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('[data-fb-name], .fb-list-head, button')) return
    // 清除选中状态并开始框选
    if (!e.ctrlKey && !e.shiftKey) {
      setSelectedFiles(new Set())
      setLastClickedFile(null)
    }
    setRubberBand({ startX: e.clientX, startY: e.clientY, endX: e.clientX, endY: e.clientY })
  }

  // 放置时重置拖动计数器
  const onDropWrapper = useCallback(async (e: React.DragEvent) => {
    dragCounterRef.current = 0
    await handleDropFiles(e)
  }, [handleDropFiles])

  // 文件网格放置区域
  const gridDragHandlers = {
    onDragOver: handleDragOver,
    onDragEnter: handleDragEnter,
    onDragLeave: handleDragLeave,
    onDrop: onDropWrapper,
  }

  const browserContent = sessionId ? (
    <div
      ref={fileBrowserRef}
      tabIndex={-1}
      className={`file-browser ${dropActive ? 'fb-drop-active' : ''}`}
      {...gridDragHandlers}
    >
      <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
        <defs>
          <linearGradient id={folderPaint} x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="#ffda77" />
            <stop offset="1" stopColor="#f8b535" />
          </linearGradient>
        </defs>
      </svg>
      {/* 操作日志浮动面板 */}
      {operationLog && (
        <div className="fb-delete-log fb-archive-log">
          <div className="fb-delete-log-header">
            <span>{t('files.operationLog')}</span>
            <button className="fb-delete-log-close" onClick={() => setOperationLog(null)}>✕</button>
          </div>
          <pre ref={operationLogRef} className="fb-delete-log-content">{operationLog.lines.join('\n')}</pre>
        </div>
      )}

      {/* 删除日志浮动面板 */}
      {deleteLog && (
        <div className="fb-delete-log">
          <div className="fb-delete-log-header">
            <span>{t('files.deleteLog')}</span>
            <button className="fb-delete-log-close" onClick={() => setDeleteLog(null)}>✕</button>
          </div>
          <pre className="fb-delete-log-content">{deleteLog}</pre>
        </div>
      )}

      {/* 归档进度浮动面板 */}
      {archiveProgress && (
        <div className="fb-delete-log fb-archive-log">
          <div className="fb-delete-log-header">
            <span>{archiveProgress.type === 'compress' ? t('files.compressing') : t('files.extracting')}{archiveProgress.done ? ` — ${t('files.done')}` : '...'}</span>
            <button className="fb-delete-log-close" onClick={() => setArchiveProgress(null)}>✕</button>
          </div>
          <pre ref={archiveLogRef} className="fb-delete-log-content">{archiveProgress.logs.join('\n')}</pre>
        </div>
      )}

      {/* 复制进度浮动面板 */}
      {copyProgress && (
        <div className="fb-delete-log fb-archive-log">
          <div className="fb-delete-log-header">
            <span>{t('files.copying')}{copyProgress.done ? ` — ${t('files.done')}` : '...'}</span>
            <button className="fb-delete-log-close" onClick={() => setCopyProgress(null)}>✕</button>
          </div>
          <pre ref={copyLogRef} className="fb-delete-log-content">{copyProgress.logs.join('\n')}</pre>
        </div>
      )}

      {/* 工具栏 */}
      <div className="fb-toolbar">
        <button
          type="button"
          className="fb-btn fb-history-back"
          onClick={() => moveInDirectoryHistory(-1)}
          disabled={directoryHistory.index < 1}
          aria-label={t('files.goBack')}
          aria-keyshortcuts="Alt+ArrowLeft"
          title={`${t('files.goBack')} (Alt+←)`}
        >
          <Icon name="arrowRight" />
        </button>
        <button
          type="button"
          className="fb-btn fb-history-forward"
          onClick={() => moveInDirectoryHistory(1)}
          disabled={directoryHistory.index >= directoryHistory.paths.length - 1}
          aria-label={t('files.goForward')}
          aria-keyshortcuts="Alt+ArrowRight"
          title={`${t('files.goForward')} (Alt+→)`}
        >
          <Icon name="arrowRight" />
        </button>
        <button type="button" className="fb-btn fb-up-button" onClick={goUp} disabled={currentPath === '/'} title={t('files.goUp')} aria-label={t('files.goUp')}>
          <Icon name="arrowRight" />
        </button>
        <button type="button" className="fb-btn" onClick={() => navigateTo(currentPath, { forceRefresh: true })} title={t('files.refresh')} aria-label={t('files.refresh')}>
          <Icon name="refresh" size={15} className={loading ? 'spin' : undefined} />
        </button>

        <div className="fb-path-edit">
          <div className="fb-location" dir="ltr">
            <input
              ref={pathInputRef}
              className="fb-path-input"
              aria-label={t('common.path')}
              aria-keyshortcuts="Control+l"
              spellCheck={false}
              value={pathInputValue}
              onChange={event => setPathInputValue(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleGoToPath()
                } else if (event.key === 'Escape') {
                  setPathInputValue(currentPath)
                  fileBrowserRef.current?.focus()
                }
              }}
              onFocus={() => setPathInputValue(currentPath)}
            />
            <div className="fb-crumbs" onClick={() => fileBrowserRef.current?.focus({ preventScroll: true })}>
              <div dir="ltr">
                {segments.length ? <button onClick={() => void navigateTo('/')} title="/" aria-label="/"><Icon name="hardDrive" size={15} /></button> : <span>/</span>}
                {segments.map((name, index) => {
                  const path = '/' + segments.slice(0, index + 1).join('/')
                  return (
                    <div key={path}>
                      <Icon name="chevronRight" size={13} />
                      {index === segments.length - 1 ? <span>{name}</span> : (
                        <button title={path} onClick={() => void navigateTo(path)}>{name}</button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="fb-btn fb-copy-current-path"
            onClick={() => { void copyRemotePaths([currentPath]) }}
            disabled={directoryHistory.paths[directoryHistory.index] !== currentPath}
            title={t('files.copyRemotePath')}
            aria-label={t('files.copyRemotePath')}
          >
            <Icon name="copy" />
          </button>
          <div
            className="fb-bookmarks fb-folder-menus"
            ref={favoritesDropdownRef}
            onKeyDown={event => {
              if (event.key !== 'Escape' || !openFolderMenu) return
              event.preventDefault()
              const trigger = openFolderMenu === 'recent' ? '.fb-recent-button' : '.fb-btn-favorites'
              event.currentTarget.querySelector<HTMLButtonElement>(trigger)?.focus()
              setOpenFolderMenu(null)
            }}
          >
            <button
              type="button"
              className="fb-btn fb-btn-favorites"
              onClick={() => setOpenFolderMenu(openFolderMenu === 'favorites' ? null : 'favorites')}
              title={t('files.favorites')}
              aria-label={t('files.favorites')}
              aria-expanded={openFolderMenu === 'favorites'}
              aria-haspopup="menu"
            >
              <Icon name="star" size={15} /><span>{t('files.favorites')}</span>
            </button>
            <button
              type="button"
              className="fb-btn fb-recent-button"
              onClick={() => {
                recentFoldersRef.current = readRecentFolders(recentFoldersKey, recentFoldersRef.current)
                setRecentFolders(recentFoldersRef.current)
                setOpenFolderMenu(openFolderMenu === 'recent' ? null : 'recent')
              }}
              title={t('files.recentFolders')}
              aria-label={t('files.recentFolders')}
              aria-expanded={openFolderMenu === 'recent'}
            >
              <Icon name="clock" />
            </button>
            {openFolderMenu === 'favorites' && (
              <div className="fb-favorites-dropdown" role="menu">
                {favorites.length === 0 ? (
                  <div className="fb-favorite-empty">
                    {t('files.noFavorites')}
                  </div>
                ) : (
                  favorites.map((path) => (
                    <div
                      key={path}
                      className="fb-favorite-item"
                      role="menuitem"
                      onClick={() => {
                        navigateTo(path)
                        setOpenFolderMenu(null)
                      }}
                    >
                      <span className="fb-favorite-path">{path}</span>
                      <button
                        className="fb-favorite-remove"
                        onClick={(e) => {
                          e.stopPropagation()
                          removeFavorite(path)
                        }}
                        title={t('files.removeFromFavorites')}
                      >
                        ✕
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
            {openFolderMenu === 'recent' && (
              <div className="fb-favorites-dropdown fb-recent-dropdown" role="group" aria-label={t('files.recentFolders')}>
                {recentFolders.length === 0 && <div className="fb-favorite-empty">{t('files.noRecentFolders')}</div>}
                {recentFolders.map(path => (
                  <button
                    key={path}
                    type="button"
                    className="fb-favorite-item fb-recent-item"
                    title={path}
                    aria-current={path === currentPath ? 'location' : undefined}
                    onClick={() => {
                      setOpenFolderMenu(null)
                      void navigateTo(path)
                    }}
                  >
                    <Icon name="folder" size={14} />
                    <span className="fb-favorite-path">{path}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

      </div>
      <div className="fb-actions">
        <div className="fb-upload">
          <button className="ui-btn primary fb-upload-btn" aria-expanded={uploadMenuOpen}
            onClick={event => { event.stopPropagation(); setUploadMenuOpen(value => !value) }}>
            <Icon name="upload" />{t('common.upload')}<Icon name="chevronDown" size={13} />
          </button>
          {uploadMenuOpen && (
            <div className="ui-popover fb-upload-menu">
              <button className="ui-menu-item" onClick={handleUploadFilesBtn}><Icon name="fileText" />{t('files.uploadFiles')}</button>
              <button className="ui-menu-item" onClick={handleUploadFolder}><Icon name="folder" />{t('files.uploadFolder')}</button>
              <div className="fb-upload-menu-hint">{t('files.dragUploadEnabled')}</div>
            </div>
          )}
        </div>
        <button className="ui-btn ghost" onClick={handleNewFolder} title={t('files.newFolder')} aria-label={t('files.newFolder')}>
          <Icon name="folderPlus" /><span>{t('files.newFolder')}</span>
        </button>
        <button className="ui-btn ghost" onClick={handleNewFile} title={t('files.newFile')} aria-label={t('files.newFile')}>
          <Icon name="fileText" /><span>{t('files.newFile')}</span>
        </button>
        {onCdHere && <button className="ui-btn ghost" onClick={() => onCdHere(currentPath)} title={t('files.cdHere')} aria-label={t('files.cdHere')}>
          <Icon name="terminal" /><span>{t('files.cdHere')}</span>
        </button>}
        <label className="ui-search fb-search-box">
          <Icon name="search" size={15} />
          <input type="search" ref={searchRef} className="fb-search-input" aria-label={t('files.searchPlaceholder')}
            aria-keyshortcuts="Control+f" placeholder={t('files.searchPlaceholder')} spellCheck={false}
            value={searchQuery} onChange={event => {
              setSearchQuery(event.target.value)
              setSelectedFiles(new Set())
              setLastClickedFile(null)
              if (gridRef.current) gridRef.current.scrollTop = 0
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.preventDefault()
                setSearchQuery('')
                fileBrowserRef.current?.focus()
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                fileBrowserRef.current?.focus()
                if (filteredFiles.length === 1) handleItemDoubleClick(filteredFiles[0])
              }
            }} />
        </label>
        <div className="ui-view-switch">
          {(['grid', 'list'] as const).map(view => (
            <button key={view} className="ui-icon-btn" aria-pressed={listView === (view === 'list')}
              title={t('common.' + view)} aria-label={t('common.' + view)}
              onClick={() => {
                setListView(view === 'list')
                try { localStorage.setItem('file_view', view) } catch {}
                fileBrowserRef.current?.focus()
              }}>
              <Icon name={view === 'list' ? 'list' : 'dashboard'} />
            </button>
          ))}
        </div>
      </div>

      {/* 文件网格 */}
      {loading && <div className="fb-progress" role="status" aria-label={t('common.loading')} />}
      <div
        ref={gridRef}
        aria-busy={loading}
        inert={loading}
        className={`fb-grid ${listView ? 'fb-list' : ''} ${dropActive ? 'fb-grid-drop-active' : ''}`}
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) { navigateTo(currentPath) }
        }}
        onContextMenu={(e) => {
          // 检查右键点击是否位于空白区域（而非文件或文件夹项目）
          const target = e.target as HTMLElement
          const isEmptyArea = 
            e.target === e.currentTarget ||
            target.classList.contains('fb-empty') ||
            target.closest('.fb-empty-container') !== null
          
          if (isEmptyArea) {
            e.preventDefault()
            setContextMenu(null)
            setBgContextMenu({ x: e.clientX, y: e.clientY })
          }
        }}
        onMouseDown={handleGridMouseDown}
      >
        {dropActive && <div className="fb-drop-overlay"> {t('files.dropFilesHere')}</div>}

        {!loading && !jumpToPath && filteredFiles.length === 0 && !dropActive && (
          <div className="fb-empty-container">
            <div className="fb-empty">{searchQuery ? t('files.noSearchResults') : t('files.emptyDir')}</div>
            <button
              className="fb-btn fb-refresh-empty"
              onClick={() => navigateTo(currentPath, { forceRefresh: true })}
              title={t('files.refresh')}
            >
              <Icon name="refresh" size={15} /> {t('files.refresh')}
            </button>
          </div>
        )}
        {listView && filteredFiles.length > 0 && (
          <div className="fb-list-head">
            {(['name', 'size', 'mtime'] as const).map(key => (
              <button key={key} onClick={() => setSort({ key, ascending: sort.key !== key || !sort.ascending })}>
                {t(key === 'name' ? 'common.name' : key === 'size' ? 'common.size' : 'files.modified')}
                {sort.key === key && <Icon name="chevronDown" size={14} className={sort.ascending ? 'ascending' : ''} />}
              </button>
            ))}
            <span className="fb-permissions">{t('files.permissions')}</span>
            <span className="fb-owner">{t('files.owner')}</span>
          </div>
        )}
        {filteredFiles.map((entry) => (
          <div
            key={entry.name}
            className={`fb-item ${selectedFiles.has(entry.name) ? 'selected' : ''} ${draggingName === entry.name ? 'fb-item-dragging' : ''} ${clipboard?.paths.includes(currentPath === '/' ? `/${entry.name}` : `${currentPath}/${entry.name}`) && clipboard.mode === 'cut' ? 'fb-item-cut' : ''} ${dragOverTarget === entry.name ? (entry.isDir ? 'fb-item-dragover fb-item-dropinto' : 'fb-item-dragover') : ''}`}
            onClick={(e) => handleItemClick(entry, e)}
            onDoubleClick={() => handleItemDoubleClick(entry)}
            onContextMenu={(e) => handleItemContextMenu(e, entry)}
            onMouseDown={(e) => handleItemMouseDown(e, entry)}
            data-fb-name={entry.name}
            data-fb-isdir={entry.isDir ? 'true' : 'false'}
          >
            <div className="fb-icon" aria-hidden="true" data-ext={entry.isDir ? undefined : getFileExtension(entry.name)}>
              <svg viewBox="0 0 48 48" fill="none">
                {entry.isDir ? <>
                  <path d="M3 12a4 4 0 0 1 4-4h10q2 0 3.5 1.5l2 2Q24 13 26 13h15a4 4 0 0 1 4 4v19a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" fill="#ed9223" />
                  <rect x="6" y="15" width="36" height="20" rx="3" fill="#fff6da" />
                  <path d="M2 21a3 3 0 0 1 3-3h38a3 3 0 0 1 3 3l-1 15q-.5 4-4.5 4h-33Q3.5 40 3 36Z" fill={`url(#${folderPaint})`} stroke="#df9226" strokeOpacity=".35" />
                  <path d="M5 19h38" stroke="#fff1bc" strokeLinecap="round" />
                </> : <>
                  <path d="M12 4h15l12 12v24a4 4 0 0 1-4 4H12a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4Z" fill="var(--paper)" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M27 4v9a3 3 0 0 0 3 3h9" fill="currentColor" fillOpacity=".35" stroke="currentColor" strokeWidth="1.4" />
                  <path d={entry.isSymlink ? 'M16 31v-4h15m-5-5 5 5-5 5' : 'M15 22h16M15 28h16M15 34h10'}
                    stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
                </>}
              </svg>
            </div>
            <div className="fb-name" title={entry.name}>{entry.name}</div>
            {listView && <>
              <span>{entry.isDir ? '—' : entry.size ? formatSize(entry.size) : '0 B'}</span>
              <span>{formatTime(entry.mtime)}</span>
              <span className="fb-permissions">{entry.permissions}</span>
              <span className="fb-owner" title={entry.owner}>{entry.owner}</span>
            </>}
          </div>
        ))}
      </div>

      {/* 拖动幽灵图像 */}
      {dragGhost && (
        <div className="fb-drag-ghost" style={{ left: dragGhost.x, top: dragGhost.y }}>
          <span className="fb-drag-ghost-name">{dragGhost.name}{selectedFiles.size > 1 ? ` (+${selectedFiles.size - 1})` : ''}</span>
        </div>
      )}

      {/* 框选矩形 */}
      {rubberBand && (
        <div className="fb-rubber-band" style={{
          left: Math.min(rubberBand.startX, rubberBand.endX),
          top: Math.min(rubberBand.startY, rubberBand.endY),
          width: Math.abs(rubberBand.endX - rubberBand.startX),
          height: Math.abs(rubberBand.endY - rubberBand.startY),
        }} />
      )}

      {/* 状态栏 */}
      <div className="fb-status">
        <span className="fb-count">{searchQuery ? `${filteredFiles.length}/${files.length}` : files.length} {t('files.items')}</span>
        {selectedFiles.size > 0 ? <span className="fb-selected-info">
          {(() => {
            const sel = getSelectedEntries()
            if (sel.length === 0) return ''
            if (sel.length === 1) {
              const f = sel[0]
              return f.isDir ? `[${t('files.dir')}] ${f.permissions}` : `${formatSize(f.size)}  ${f.permissions}  ${formatTime(f.mtime)}`
            }
            const totalSize = sel.reduce((s, f) => s + (f.isDir ? 0 : f.size), 0)
            return `${sel.length} ${t('files.selected')} (${formatSize(totalSize)})`
          })()}
        </span> : <span className="fb-status-path" title={currentPath}>{currentPath}</span>}
        {cacheTime && <span className="fb-status-cache" title={t('common.lastRefresh') + ' · ' + new Date(cacheTime).toLocaleString()}>
          <Icon name="clock" size={13} />{new Date(cacheTime).toLocaleTimeString()}
        </span>}
      </div>

      {/* 上下文菜单 */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="fb-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          {contextMenu.entry.isDir ? (
            <>
              <div className="fb-context-item" onClick={() => {
                navigateTo(resolvePath(contextMenu.entry))
                setContextMenu(null)
              }}>
                {t('files.open')}
              </div>
              <div className="fb-context-item" onClick={() => {
                toggleFavorite(resolvePath(contextMenu.entry))
                setContextMenu(null)
              }}>
                {isFavorite(resolvePath(contextMenu.entry)) ? t('files.removeFromFavorites') : t('files.addToFavorites')}
              </div>
            </>
          ) : (
            <div className="fb-context-item" onClick={() => {
              openEditor(contextMenu.entry, 'source')
              setContextMenu(null)
            }}>
              {t('files.edit')}
            </div>
          )}
          <div className="fb-context-divider" />
          <div className="fb-context-item" onClick={() => {
            handleCopy()
            setContextMenu(null)
          }}>
            {t('common.copy')}{selectedFiles.size > 1 ? ` (${selectedFiles.size})` : ''}
            <span className="fb-shortcut">Ctrl+C</span>
          </div>
          <div className="fb-context-item fb-copy-selected-path" onClick={() => {
            const selected = getSelectedEntries()
            const entries = selected.some(entry => entry.name === contextMenu.entry.name) ? selected : [contextMenu.entry]
            void copyRemotePaths(entries.map(resolvePath))
            setContextMenu(null)
          }}>
            {t('files.copyRemotePath')}
            <span className="fb-shortcut">Ctrl+Shift+C</span>
          </div>
          <div className="fb-context-item" onClick={() => {
            handleCut()
            setContextMenu(null)
          }}>
            {t('common.cut')}{selectedFiles.size > 1 ? ` (${selectedFiles.size})` : ''}
            <span className="fb-shortcut">Ctrl+X</span>
          </div>
          {clipboard && (
            <div className="fb-context-item" onClick={() => {
              handlePaste()
              setContextMenu(null)
            }}>
              {t('common.paste')}
              <span className="fb-shortcut">Ctrl+V</span>
            </div>
          )}
          <div className="fb-context-divider" />
          <div className="fb-context-item" onClick={() => {
            handleRename(contextMenu.entry)
            setContextMenu(null)
          }}>
            {t('common.rename')}
          </div>
          {!contextMenu.entry.isDir && (
            <div className="fb-context-item" onClick={() => {
              handleSaveAs(contextMenu.entry)
              setContextMenu(null)
            }}>
              {t('files.saveAs')}
            </div>
          )}
          <div className="fb-context-item" onClick={() => {
            setCompressDialog({ names: selectedFiles.has(contextMenu.entry.name) && selectedFiles.size > 1 ? Array.from(selectedFiles) : [contextMenu.entry.name] })
            setCompressFormat('zip')
            setContextMenu(null)
          }}>
            {t('files.compress')}{selectedFiles.has(contextMenu.entry.name) && selectedFiles.size > 1 ? ` (${selectedFiles.size})` : ''}
          </div>
          {isArchive(contextMenu.entry.name) && (
            <div className="fb-context-item" onClick={async () => {
              if (!isWindows && contextMenu.entry.name.endsWith('.zip')) {
                const hasUnzip = await checkToolAvailable('unzip')
                if (!hasUnzip) {
                  setMissingToolModal('unzip')
                  setContextMenu(null)
                  return
                }
              }
              handleExtract(contextMenu.entry)
              setContextMenu(null)
            }}>
              {t('files.extract')}
            </div>
          )}
          <div className="fb-context-item" onClick={() => {
            handleShowInfo(contextMenu.entry)
            setContextMenu(null)
          }}>
            {t('files.fileInfo')}
          </div>
          {!isWindows && <div className="fb-context-item" onClick={() => {
            handleOpenPermissions(contextMenu.entry)
            setContextMenu(null)
          }}>
            {t('files.setPermissions')}
          </div>}
          <div className="fb-context-divider" />
          <div className="fb-context-item danger" onClick={() => {
            handleDelete()
            setContextMenu(null)
          }}>
            {t('common.delete')}{selectedFiles.size > 1 ? ` (${selectedFiles.size})` : ''}
            <span className="fb-shortcut">Del</span>
          </div>
        </div>
      )}

      {/* 背景上下文菜单（在空白区域右键点击） */}
      {bgContextMenu && (
        <div
          ref={bgMenuRef}
          className="fb-context-menu"
          style={{ left: bgContextMenu.x, top: bgContextMenu.y }}
        >
          <div className="fb-context-item" onClick={() => {
            navigateTo(currentPath, { forceRefresh: true })
            setBgContextMenu(null)
          }}>
            {t('files.refresh')}
          </div>
          <div className="fb-context-divider" />
          <div className="fb-context-item" onClick={() => {
            handleNewFile()
            setBgContextMenu(null)
          }}>
            {t('files.newFile')}
          </div>
          <div className="fb-context-item" onClick={() => {
            handleNewFolder()
            setBgContextMenu(null)
          }}>
            {t('files.newFolder')}
          </div>
          {(!isWindows || (/^\/[A-Za-z]:/.test(currentPath) && !(shell === 'cmd' && /[%!"]/.test(currentPath)))) && <div className="fb-context-item" onClick={() => {
            onCdHere?.(currentPath)
            setBgContextMenu(null)
          }}>
            {t('files.cdHere')}
          </div>}
          <div className="fb-context-item" onClick={() => {
            void copyRemotePaths([currentPath])
            setBgContextMenu(null)
          }}>
            {t('files.copyRemotePath')}
          </div>
          <div className="fb-context-divider" />
          <div className="fb-context-item" onClick={() => {
            toggleFavorite(currentPath)
            setBgContextMenu(null)
          }}>
            {isFavorite(currentPath) ? t('files.removeFromFavorites') : t('files.addToFavorites')}
          </div>
          {clipboard && (
            <>
              <div className="fb-context-divider" />
              <div className="fb-context-item" onClick={() => {
                handlePaste()
                setBgContextMenu(null)
              }}>
                {t('common.paste')}
                <span className="fb-shortcut">Ctrl+V</span>
              </div>
            </>
          )}
          <div className="fb-context-divider" />
          <div className="fb-context-item" onClick={() => {
            setDownloadDialog({ url: '' })
            setBgContextMenu(null)
          }}>
            {t('common.download')}
          </div>
          {selectedFiles.size > 0 && (
            <div className="fb-context-item" onClick={() => {
              setCompressDialog({ names: Array.from(selectedFiles) })
              setCompressFormat('zip')
              setBgContextMenu(null)
            }}>
              {t('files.compress')} ({selectedFiles.size})
            </div>
          )}
        </div>
      )}

      {/* 文件信息对话框 */}
      {fileInfo && (
        <div className="fb-dialog-overlay">
          <div className="fb-dialog fb-info-dialog" onClick={(e) => e.stopPropagation()}>
            <button 
              className="modal-close-btn"
              onClick={() => setFileInfo(null)}
              title="关闭"
            >×</button>
            <div className="fb-dialog-title">{t('files.fileInfo')}</div>
            <div className="fb-info-grid">
              <div className="fb-info-label">{t('common.name')}</div>
              <div className="fb-info-value">{fileInfo.entry.name}</div>
              <div className="fb-info-label">{t('common.type')}</div>
              <div className="fb-info-value">
                {fileInfo.entry.isDir ? t('files.folder') : fileInfo.entry.isSymlink ? t('files.symbolicLink') : `${t('files.file')} (.${getFileExtension(fileInfo.entry.name) || 'unknown'})`}
              </div>
              <div className="fb-info-label">{t('common.size')}</div>
              <div className="fb-info-value">{fileInfo.entry.isDir ? '—' : formatSize(fileInfo.entry.size)}</div>
              <div className="fb-info-label">{t('files.permissions')}</div>
              <div className="fb-info-value">{fileInfo.entry.permissions || '—'}</div>
              <div className="fb-info-label">{t('files.owner')}</div>
              <div className="fb-info-value">{fileInfo.entry.owner || '—'}</div>
              <div className="fb-info-label">{t('files.modified')}</div>
              <div className="fb-info-value">{formatTime(fileInfo.entry.mtime)}</div>
              <div className="fb-info-label">{t('common.path')}</div>
              <div className="fb-info-value fb-info-path">{fileInfo.path}</div>
            </div>
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn primary" onClick={() => setFileInfo(null)}>{t('common.close')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 缺少工具弹窗 */}
      {missingToolModal && (
        <div className="fb-dialog-overlay" onClick={() => setMissingToolModal(null)}>
          <div className="fb-dialog fb-confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close-btn" onClick={() => setMissingToolModal(null)} title="Close">×</button>
            <div className="fb-dialog-title">{t('files.missingToolTitle')}</div>
            <div className="fb-confirm-msg">
              {missingToolModal === 'zip' ? t('files.missingZipTool') : t('files.missingUnzipTool')}
            </div>
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setMissingToolModal(null)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn primary" onClick={() => {
                setMissingToolModal(null)
                onNavigateToSoftware?.()
              }}>{t('files.goToSoftware')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 确认对话框 */}
      {confirmDialog && (
        <div className="fb-dialog-overlay">
          <div className="fb-dialog fb-confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <button 
              className="modal-close-btn"
              onClick={() => setConfirmDialog(null)}
              title="关闭"
            >×</button>
            <div className="fb-dialog-title">{t('files.confirmTitle')}</div>
            <div className="fb-confirm-msg">{confirmDialog.message}</div>
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setConfirmDialog(null)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn danger" onClick={() => {
                confirmDialog.onConfirm()
                setConfirmDialog(null)
              }}>{t('common.confirm')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 冲突对话框 */}
      {conflictDialog && (
        <div className="fb-dialog-overlay">
          <div className="fb-dialog fb-conflict-dialog" onClick={(e) => e.stopPropagation()}>
            <button 
              className="modal-close-btn"
              onClick={() => {
                conflictDialog.resolve({ action: 'skip', applyToAll: false })
                setConflictDialog(null)
              }}
              title="关闭"
            >×</button>
            <div className="fb-dialog-title">{t('files.fileConflict')}</div>
            <div className="fb-conflict-msg">
              {t('files.alreadyExists', { name: conflictDialog.item.name, type: conflictDialog.item.isDir ? t('files.folder') : t('files.file') })}
            </div>
            <div className="fb-conflict-question">{t('files.whatToDo')}</div>
            {conflictDialog.remaining > 0 && (
              <label className="fb-conflict-apply-all">
                <input type="checkbox" ref={applyAllRef} />
                <span>{t('files.applyToAll', { count: conflictDialog.remaining + 1 })}</span>
              </label>
            )}
            <div className="fb-conflict-actions">
              <button
                className="fb-dialog-btn fb-conflict-replace"
                onClick={() => {
                  const applyAll = applyAllRef.current?.checked ?? false
                  conflictDialog.resolve({ action: 'replace', applyToAll: applyAll })
                  setConflictDialog(null)
                }}
              >
                {t('files.replace')}
              </button>
              <button
                className="fb-dialog-btn primary"
                onClick={() => {
                  const applyAll = applyAllRef.current?.checked ?? false
                  conflictDialog.resolve({ action: 'rename', applyToAll: applyAll })
                  setConflictDialog(null)
                }}
              >
                {t('common.rename')}
              </button>
              <button
                className="fb-dialog-btn"
                onClick={() => {
                  const applyAll = applyAllRef.current?.checked ?? false
                  conflictDialog.resolve({ action: 'skip', applyToAll: applyAll })
                  setConflictDialog(null)
                }}
              >
                {t('files.skip')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 输入对话框 */}
      {promptDialog && (
        <div className="fb-dialog-overlay">
          <div className="fb-dialog fb-prompt-dialog" onClick={(e) => e.stopPropagation()}>
            <button 
              className="modal-close-btn"
              onClick={() => setPromptDialog(null)}
              title="关闭"
            >×</button>
            <div className="fb-dialog-title">{promptDialog.title}</div>
            <input
              ref={promptInputRef}
              className="fb-prompt-input"
              value={promptDialog.value}
              onChange={(e) => setPromptDialog({ ...promptDialog, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  promptDialog.onSubmit(promptDialog.value)
                  setPromptDialog(null)
                }
                if (e.key === 'Escape') setPromptDialog(null)
              }}
              autoFocus
            />
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setPromptDialog(null)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn primary" onClick={() => {
                promptDialog.onSubmit(promptDialog.value)
                setPromptDialog(null)
              }}>{t('common.ok')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 权限对话框 */}
      {permissionDialog && (
        <div className="fb-dialog-overlay">
          <div className="fb-dialog fb-perm-dialog" onClick={(e) => e.stopPropagation()}>
            <button 
              className="modal-close-btn"
              onClick={() => setPermissionDialog(null)}
              title="关闭"
            >×</button>
            <div className="fb-dialog-title">{t('files.setPermissionsTitle')}</div>
            <div className="fb-perm-info">
              <span className="fb-perm-name">
                {permissionDialog.names.length === 1 
                  ? permissionDialog.names[0]
                  : `${t('files.selectedItems', { count: permissionDialog.names.length })}`}
              </span>
              <span className="fb-perm-current">{t('files.current')}: {permissionDialog.currentPerms}</span>
            </div>
            <div className="fb-perm-quick">
              {[['644','rw-r--r--'],['755','rwxr-xr-x'],['600','rw-------'],['700','rwx------'],['777','rwxrwxrwx'],['400','r--------']].map(([mode, label]) => (
                <button
                  key={mode}
                  className={`fb-perm-chip ${permissionDialog.mode === mode ? 'active' : ''}`}
                  onClick={() => setPermissionDialog({ ...permissionDialog, mode })}
                >
                  {mode}<span className="fb-perm-chip-label">{label}</span>
                </button>
              ))}
            </div>
            <input
              className="fb-prompt-input"
              placeholder={t('files.enterMode')}
              value={permissionDialog.mode}
              onChange={(e) => setPermissionDialog({ ...permissionDialog, mode: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleApplyPermissions()
                if (e.key === 'Escape') setPermissionDialog(null)
              }}
            />
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setPermissionDialog(null)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn primary" onClick={handleApplyPermissions} disabled={!permissionDialog.mode}>{t('common.apply')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 压缩对话框 */}
      {compressDialog && (
        <div className="fb-dialog-overlay">
          <div className="fb-dialog fb-compress-dialog" onClick={(e) => e.stopPropagation()}>
            <button 
              className="modal-close-btn"
              onClick={() => setCompressDialog(null)}
              title="关闭"
            >×</button>
            <div className="fb-dialog-title">{t('files.compressTitle', { count: compressDialog.names.length })}</div>
            <div className="fb-compress-items">
              {compressDialog.names.slice(0, 5).map(n => (
                <span key={n} className="fb-compress-item">{n}</span>
              ))}
              {compressDialog.names.length > 5 && <span className="fb-compress-more">{t('files.moreItems', { count: compressDialog.names.length - 5 })}</span>}
            </div>
            <div style={{ display: 'flex', gap: '6px', marginBottom: '12px' }}>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)', alignSelf: 'center' }}>{t('files.compressFormat')}:</span>
              {(['zip', 'tar.gz', 'tar.bz2'] as const).map(fmt => (
                <button
                  key={fmt}
                  className={`fb-dialog-btn ${compressFormat === fmt ? 'primary' : ''}`}
                  style={{ flex: 1, fontSize: '12px', padding: '6px 0' }}
                  onClick={() => {
                    setCompressFormat(fmt)
                    const input = document.getElementById('compress-name-input') as HTMLInputElement
                    if (input) input.value = input.value.replace(/\.(zip|tar\.gz|tar\.bz2)$/, `.${fmt}`)
                  }}
                >.{fmt}</button>
              ))}
            </div>
            <input
              className="fb-prompt-input"
              placeholder={t('files.archiveName')}
              defaultValue={(compressDialog.names.length === 1 ? compressDialog.names[0] : 'archive') + '.zip'}
              onKeyDown={(e) => {
                const val = (e.target as HTMLInputElement).value
                if (e.key === 'Enter' && val.trim()) handleCompress(compressDialog.names, val.trim(), compressFormat)
                if (e.key === 'Escape') setCompressDialog(null)
              }}
              autoFocus
              id="compress-name-input"
            />
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setCompressDialog(null)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn primary" onClick={() => {
                const input = document.getElementById('compress-name-input') as HTMLInputElement
                if (input?.value.trim()) handleCompress(compressDialog.names, input.value.trim(), compressFormat)
              }}>{t('files.compress')} (.{compressFormat})</button>
            </div>
          </div>
        </div>
      )}

      {/* 下载对话框 */}
      {downloadDialog && (
        <div className="fb-dialog-overlay" onClick={() => {
          if (downloadProgress && downloadProgress.status === 'downloading') return
          setDownloadDialog(null)
        }}>
          <div className="fb-dialog fb-download-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="fb-dialog-title">{t('files.downloadFromUrl')}</div>
            <input
              className="fb-prompt-input"
              placeholder="https://example.com/file.zip"
              value={downloadDialog.url}
              onChange={(e) => setDownloadDialog({ ...downloadDialog, url: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleDownload()
                if (e.key === 'Escape' && (!downloadProgress || downloadProgress.status !== 'downloading')) setDownloadDialog(null)
              }}
              disabled={!!downloadProgress}
              autoFocus
            />
            <div className="fb-download-path">
              {t('files.saveTo')} {currentPath === '/' ? '/' : `${currentPath}/`}
            </div>
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setDownloadDialog(null)} disabled={!!downloadProgress}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn primary" onClick={handleDownload} disabled={!downloadDialog.url || !!downloadProgress}>
                {downloadProgress ? t('files.downloading') : t('common.download')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 下载进度条（文件浏览器底部） */}
      {downloadProgress && (
        <div className="fb-progress-bar">
          <div className="fb-progress-track">
            <div
              className={`fb-progress-fill ${downloadProgress.status === 'error' ? 'error' : downloadProgress.status === 'done' ? 'done' : ''}`}
              style={{ width: `${downloadProgress.progress}%` }}
            />
          </div>
          <span className="fb-progress-text">
            {downloadProgress.status === 'starting' ? t('files.starting') :
             downloadProgress.status === 'done' ? t('files.complete') :
             downloadProgress.status === 'error' ? t('files.failed') :
             `${Math.round(downloadProgress.progress)}%`}
          </span>
        </div>
      )}

      {/* 保存到本地进度面板，复用上传面板样式 */}
      {saveProgress && (
        <div className="upload-panel" style={{ position: 'absolute', bottom: 36, right: 12, zIndex: 200 }}>
          <div className="upload-panel-header">
            <span className="upload-panel-title">
              {saveProgress.active ? (saveProgress.paused ? t('upload.paused') : t('files.savingToLocal')) : t('upload.complete')} — {saveProgress.fileName}
            </span>
            {!saveProgress.active && <span className="upload-panel-toggle" style={{ cursor: 'pointer' }} onClick={() => setSaveProgress(null)}>✕</span>}
          </div>
          <div className="upload-panel-progress">
            <div className="upload-progress-track">
              <div className="upload-progress-fill" style={{ width: `${saveProgress.total > 0 ? Math.round((saveProgress.uploaded / saveProgress.total) * 100) : 0}%` }} />
            </div>
            <div className="upload-progress-info">
              {(saveProgress.uploaded / 1048576).toFixed(1)}M / {saveProgress.total > 0 ? (saveProgress.total / 1048576).toFixed(1) + 'M' : '?'}
              {saveProgress.active && !saveProgress.paused && saveProgress.speed > 0 && ` | ${saveProgress.speed >= 1048576 ? (saveProgress.speed / 1048576).toFixed(1) + ' MB/s' : (saveProgress.speed / 1024).toFixed(0) + ' KB/s'}`}
            </div>
          </div>
          {saveProgress.active && (
            <div className="upload-panel-actions">
              {!saveProgress.paused ? (
                <button className="upload-btn" onClick={() => controlSave('pause')}>{t('upload.pause')}</button>
              ) : (
                <button className="upload-btn" onClick={() => controlSave('resume')}>{t('upload.resume')}</button>
              )}
              <button className="upload-btn" onClick={() => { setShowSaveStopConfirm(true); setSaveStopInput('') }}>{t('upload.stop')}</button>
            </div>
          )}
        </div>
      )}

      {/* 保存停止确认弹窗，与上传面板使用相同模式 */}
      {showSaveStopConfirm && (
        <div className="fb-dialog-overlay" onClick={() => setShowSaveStopConfirm(false)}>
          <div className="fb-dialog" onClick={(e) => e.stopPropagation()} style={{ minWidth: 380 }}>
            <button className="modal-close-btn" onClick={() => setShowSaveStopConfirm(false)} title={t('common.close')}>×</button>
            <div className="fb-dialog-title" style={{ marginBottom: 12 }}>{t('upload.confirmStopTitle')}</div>
            <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.6 }}>
              {t('upload.confirmStopMsg')}
            </p>
            <input
              className="fb-dialog-input"
              value={saveStopInput}
              onChange={e => setSaveStopInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && saveStopInput.trim().toLowerCase() === 'stop') void controlSave('stop') }}
              placeholder={t('upload.confirmStopPlaceholder')}
              autoFocus
              style={{ width: '100%', padding: '8px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', fontSize: 13, outline: 'none', boxSizing: 'border-box' }}
            />
            <div className="fb-dialog-actions">
              <button className="fb-dialog-btn" onClick={() => setShowSaveStopConfirm(false)}>{t('common.cancel')}</button>
              <button className="fb-dialog-btn danger" disabled={saveStopInput.trim().toLowerCase() !== 'stop'} onClick={() => controlSave('stop')} style={{ opacity: saveStopInput.trim().toLowerCase() === 'stop' ? 1 : 0.4 }}>
                {t('upload.stop')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ponytail：隐藏的原生输入框，与拖放使用相同的延迟 File API */}
      <input ref={folderInputRef} type="file" {...{ webkitdirectory: '', directory: '' } as any} style={{ display: 'none' }} onChange={handleFolderInputChange} />
      <input ref={filesInputRef} type="file" multiple style={{ display: 'none' }} onChange={handleFilesInputChange} />
    </div>
  ) : (
    <div className="file-browser fb-not-connected">
      <div className="fb-not-connected-msg">{t('files.notConnected')}</div>
    </div>
  )

  const editorSessionChanged = !!editor && editor.sessionId !== sessionId
  const editorHidden = !isActive || (editorSessionChanged && !editor?.dirty)

  return (
    <>
      {browserContent}
      {editor && (
        <div className={`fb-editor-overlay ${editor.minimized ? 'minimized' : ''}`} hidden={editorHidden} onClick={closeEditor}>
          <div
            className={`fb-editor ${editor.maximized ? 'maximized' : ''} ${editor.minimized ? 'minimized' : ''}`}
            role="dialog"
            aria-label={editor.name}
            aria-modal={!editor.minimized}
            onClick={(e) => {
              e.stopPropagation()
              if (editor.minimized) setEditor(prev => prev && { ...prev, minimized: false })
            }}
            onKeyDown={(e) => {
              const target = e.target
              if (target instanceof HTMLInputElement && target.type === 'search' && target.value) return
              if (e.key === 'Escape' && !e.defaultPrevented) {
                e.preventDefault()
                closeEditor()
              }
            }}
          >
            <div className="fb-editor-header">
              <span className="fb-editor-title" title={editor.path}>{editor.dirty ? '● ' : ''}{editor.name} — {editor.path}</span>
              <div className="fb-editor-actions">
                {!editor.minimized && editor.delimited?.view !== 'table' && (
                  <select
                    className="fb-editor-lang"
                    value={editor.language}
                    aria-label={t('files.editorLanguage')}
                    title={t('files.editorLanguage')}
                    onChange={(e) => {
                      const language = e.target.value as LanguageId
                      setEditor(prev => prev && { ...prev, language })
                    }}
                  >
                    {LANGUAGES.map(lang => (
                      <option key={lang.id} value={lang.id}>
                        {lang.id === 'plain' ? t('files.plainText') : lang.label}
                      </option>
                    ))}
                  </select>
                )}
                {!editor.minimized && (editor.delimited?.view !== 'table' || editor.dirty) && (
                  <button
                    className="fb-editor-btn save"
                    onClick={() => void handleSaveFile()}
                    disabled={editorSessionChanged || editor.saving || !editor.dirty}
                  >
                    {editor.saving ? t('common.saving') : t('common.save')}
                  </button>
                )}
                {editor.minimized ? (
                  <button className="fb-editor-btn maximize" title={t('files.restore')} aria-label={t('files.restore')}><Icon name="expand" size={15} /></button>
                ) : (
                  <>
                    <button className="fb-editor-btn minimize" onClick={() => { setEditor(prev => prev && { ...prev, minimized: true }); fileBrowserRef.current?.focus() }} title={t('files.minimize')} aria-label={t('files.minimize')}><Icon name="minus" size={15} /></button>
                    <button className="fb-editor-btn maximize" onClick={() => setEditor(prev => prev && { ...prev, maximized: !prev.maximized })} title={editor.maximized ? t('files.restore') : t('files.maximize')} aria-label={editor.maximized ? t('files.restore') : t('files.maximize')}>
                      <Icon name={editor.maximized ? 'shrink' : 'expand'} size={15} />
                    </button>
                  </>
                )}
                <button className="fb-editor-btn close" onClick={(e) => { e.stopPropagation(); closeEditor() }} title={t('common.close')} aria-label={t('common.close')}><Icon name="x" /></button>
              </div>
            </div>
            {editorSessionChanged && !editor.minimized && (
              <p className="fb-editor-notice" role="status">{t('files.editorSessionChanged')}</p>
            )}
            {editor.delimited && !editor.minimized && (
              <div className="fb-editor-view-switch">
                <button className="fb-editor-btn" aria-pressed={editor.delimited.view === 'table'} autoFocus={editor.delimited.view === 'table'} onClick={() => switchEditorView('table')}>
                  {t('files.csvPreview.tableView')}
                </button>
                <button className="fb-editor-btn" aria-pressed={editor.delimited.view === 'source'} onClick={() => switchEditorView('source')}>
                  {t('files.csvPreview.sourceView')}
                </button>
              </div>
            )}
            {editor.delimited && editor.delimited.tableContent !== null && (
              <div key={`table-${editor.id}`} className="fb-editor-content fb-editor-preview" hidden={editor.minimized || editor.delimited.view !== 'table'}>
                <DelimitedPreview content={editor.delimited.tableContent} preferredDelimiter={editor.delimited.preferredDelimiter} />
              </div>
            )}
            {(!editor.delimited || editor.delimited.sourceOpened) && (
              <Suspense fallback={<div className="sp-loading">{t('common.loading')}</div>}>
                <CodeEditor
                  key={editor.id}
                  ref={codeEditorRef}
                  className="fb-editor-content"
                  hidden={editorHidden || editor.minimized || editor.delimited?.view === 'table'}
                  initialContent={editor.initialContent}
                  language={editor.language}
                  onDirtyChange={handleEditorDirtyChange}
                  onSave={handleSaveFile}
                />
              </Suspense>
            )}
          </div>
        </div>
      )}
    </>
  )
})
