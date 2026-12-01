import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../icons'
import {
  isTerminalSnippetCommand,
  readTerminalSnippets,
  SNIPPET_COMMAND_LIMIT,
  SNIPPET_NAME_LIMIT,
  TERMINAL_SNIPPETS_KEY,
  type TerminalSnippet,
} from './terminalSnippetStore'

interface TerminalSnippetsProps {
  target: string
  canInsert: boolean
  onClose: () => void
  onInsert: (command: string) => void
}

const NEW_SNIPPET = { id: '', name: '', command: '' }

export default function TerminalSnippets({ target, canInsert, onClose, onInsert }: TerminalSnippetsProps) {
  const { t } = useTranslation()
  const titleId = useId()
  const filterRef = useRef<HTMLInputElement>(null)
  const [snippets, setSnippets] = useState(readTerminalSnippets)
  const [filter, setFilter] = useState('')
  const [draft, setDraft] = useState<TerminalSnippet | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [invalidCommand, setInvalidCommand] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const deletingSnippet = snippets.find(snippet => snippet.id === deleteId)
  const query = filter.trim().toLocaleLowerCase()
  const visibleSnippets = snippets.filter(snippet =>
    snippet.name.toLocaleLowerCase().includes(query) || snippet.command.toLocaleLowerCase().includes(query))

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === TERMINAL_SNIPPETS_KEY || event.key === null) setSnippets(readTerminalSnippets())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const saveSnippets = (next: TerminalSnippet[]): boolean => {
    try {
      localStorage.setItem(TERMINAL_SNIPPETS_KEY, JSON.stringify(next))
    } catch {
      setStorageError(true)
      return false
    }
    setSnippets(next)
    setStorageError(false)
    return true
  }

  return (
    <div className="terminal-modal-backdrop" onMouseDown={onClose}>
      <div
        className="terminal-modal terminal-snippets"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
          if (event.key === 'Tab') {
            const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input, textarea')
            const first = controls[0]
            const last = controls[controls.length - 1]
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault()
              last?.focus()
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault()
              first?.focus()
            }
          }
        }}
      >
        <header className="terminal-snippets-header">
          <strong id={titleId}>{t('terminal.snippets.title')}</strong>
          <button type="button" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>
            <Icon name="x" />
          </button>
        </header>
        <span>{canInsert ? t('terminal.snippets.insertHint', { target }) : t('terminal.snippets.disconnectedHint')}</span>
        <section className="terminal-snippets-toolbar">
          <input
            ref={filterRef}
            className="terminal-snippets-filter"
            type="search"
            autoFocus
            aria-label={t('terminal.snippets.filter')}
            placeholder={t('terminal.snippets.filter')}
            value={filter}
            onChange={event => setFilter(event.target.value)}
          />
          <button type="button" className="primary" onClick={() => {
            setDeleteId(null)
            setInvalidCommand(false)
            setDraft(NEW_SNIPPET)
          }}>{t('terminal.snippets.add')}</button>
        </section>
        {storageError && <span role="alert" className="terminal-snippets-error">{t('terminal.snippets.storageError')}</span>}
        {draft && (
          <form key={draft.id || 'new'} className="terminal-snippets-form" onSubmit={event => {
            event.preventDefault()
            const name = draft.name.trim()
            if (!name) return
            if (!isTerminalSnippetCommand(draft.command)) {
              setInvalidCommand(true)
              return
            }
            const current = readTerminalSnippets()
            const id = draft.id || (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`)
            const entry = { ...draft, name, id }
            const saved = !current.some(snippet => snippet.id === id)
              ? saveSnippets([...current, entry])
              : saveSnippets(current.map(snippet => snippet.id === id ? entry : snippet))
            if (saved) {
              setDraft(null)
              setFilter('')
              filterRef.current?.focus()
            }
          }}>
            <label>
              {t('common.name')}
              <input
                autoFocus
                required
                name="name"
                maxLength={SNIPPET_NAME_LIMIT}
                value={draft.name}
                onChange={event => setDraft({ ...draft, name: event.target.value })}
              />
            </label>
            <label>
              {t('terminal.snippets.command')}
              <textarea
                required
                name="command"
                dir="ltr"
                rows={2}
                spellCheck={false}
                maxLength={SNIPPET_COMMAND_LIMIT}
                aria-invalid={invalidCommand || undefined}
                value={draft.command}
                onChange={event => {
                  setInvalidCommand(false)
                  setDraft({ ...draft, command: event.target.value })
                }}
              />
            </label>
            {invalidCommand && <span role="alert" className="terminal-snippets-error">{t('terminal.snippets.invalidCommand')}</span>}
            <section className="terminal-snippets-actions">
              <button type="button" onClick={() => { setDraft(null); filterRef.current?.focus() }}>{t('common.cancel')}</button>
              <button type="submit" className="primary" disabled={!draft.name.trim()}>{t('common.save')}</button>
            </section>
          </form>
        )}
        {deletingSnippet && (
          <section className="terminal-snippets-confirm">
            <span>{t('terminal.snippets.deletePrompt', { name: deletingSnippet.name })}</span>
            <section className="terminal-snippets-actions">
              <button type="button" autoFocus onClick={() => { setDeleteId(null); filterRef.current?.focus() }}>{t('common.cancel')}</button>
              <button type="button" className="terminal-snippets-error" onClick={() => {
                if (saveSnippets(readTerminalSnippets().filter(snippet => snippet.id !== deletingSnippet.id))) {
                  setDeleteId(null)
                  filterRef.current?.focus()
                }
              }}>{t('common.delete')}</button>
            </section>
          </section>
        )}
        <ul className="terminal-snippets-list">
          {visibleSnippets.length === 0 && (
            <li className="terminal-snippets-empty">{t(snippets.length ? 'terminal.snippets.noResults' : 'terminal.snippets.empty')}</li>
          )}
          {visibleSnippets.map(snippet => (
            <li key={snippet.id}>
              <section>
                <strong>{snippet.name}</strong>
                <code dir="ltr">{snippet.command}</code>
              </section>
              <section className="terminal-snippets-actions">
                <button type="button" data-action="insert-snippet" disabled={!canInsert} onClick={() => onInsert(snippet.command)}>
                  {t('terminal.snippets.insert')}
                </button>
                <button type="button" data-action="edit-snippet" title={t('common.edit')} aria-label={t('common.edit')} onClick={() => {
                  setDeleteId(null)
                  setInvalidCommand(false)
                  setDraft(snippet)
                }}><Icon name="pencil" size={14} /></button>
                <button type="button" data-action="delete-snippet" title={t('common.delete')} aria-label={t('common.delete')} onClick={() => {
                  setDraft(null)
                  setDeleteId(snippet.id)
                }}><Icon name="trash" size={14} /></button>
              </section>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
