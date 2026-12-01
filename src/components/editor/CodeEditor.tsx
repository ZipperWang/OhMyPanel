import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { basicSetup } from 'codemirror'
import { Compartment, EditorState, Prec, type Text } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { indentWithTab } from '@codemirror/commands'
import { ompEditorTheme } from './theme'
import { loadLanguage } from './languageLoader'
import type { LanguageId } from './languages'

export interface CodeEditorHandle {
  getContent(): string
  /** 保存成功后调用，把 content 设为新的“未修改”基准 */
  markSaved(content: string): void
  focus(): void
}

interface CodeEditorProps {
  initialContent: string
  language: LanguageId
  className?: string
  hidden?: boolean
  onDirtyChange?: (dirty: boolean) => void
  onSave?: () => void
}

// 文档内容只保存在 CodeMirror 内部，避免每次按键都重渲染外层组件
const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  { initialContent, language, className, hidden, onDirtyChange, onSave },
  ref,
) {
  const { t } = useTranslation()
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const lineInputRef = useRef<HTMLInputElement>(null)
  const savedDocRef = useRef<Text | null>(null)
  const dirtyRef = useRef(false)
  const [languageCompartment] = useState(() => new Compartment())
  const [wrapCompartment] = useState(() => new Compartment())
  const [wrapLines, setWrapLines] = useState(false)
  const [showGotoLine, setShowGotoLine] = useState(false)
  const [position, setPosition] = useState({ line: 1, column: 1, lineCount: 1 })

  // 回调放进 ref，CodeMirror 扩展只在创建时注册一次
  const onDirtyChangeRef = useRef(onDirtyChange)
  const onSaveRef = useRef(onSave)
  onDirtyChangeRef.current = onDirtyChange
  onSaveRef.current = onSave

  const syncDirty = (doc: Text) => {
    const dirty = !savedDocRef.current || !doc.eq(savedDocRef.current)
    if (dirty !== dirtyRef.current) {
      dirtyRef.current = dirty
      onDirtyChangeRef.current?.(dirty)
    }
  }

  useEffect(() => {
    if (!hostRef.current) return
    const lineSeparator = initialContent.match(/\r\n|\r|\n/)?.[0] ?? '\n'
    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        basicSetup,
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => { onSaveRef.current?.(); return true } },
          indentWithTab,
        ]),
        Prec.high(keymap.of([{
          key: 'Mod-Alt-g',
          preventDefault: true,
          run: () => {
            setShowGotoLine(true)
            lineInputRef.current?.select()
            return true
          },
        }])),
        EditorState.lineSeparator.of(lineSeparator),
        EditorState.tabSize.of(4),
        languageCompartment.of([]),
        wrapCompartment.of([]),
        ompEditorTheme,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) syncDirty(update.state.doc)
          if (update.docChanged || update.selectionSet) {
            const cursor = update.state.selection.main.head
            const line = update.state.doc.lineAt(cursor)
            const column = cursor - line.from + 1
            const lineCount = update.state.doc.lines
            setPosition(previous => previous.line === line.number && previous.column === column && previous.lineCount === lineCount
              ? previous
              : { line: line.number, column, lineCount })
          }
        }),
      ],
    })
    const view = new EditorView({ state, parent: hostRef.current })
    viewRef.current = view
    savedDocRef.current = state.doc
    dirtyRef.current = false
    setPosition({ line: 1, column: 1, lineCount: state.doc.lines })
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // 初始内容只在挂载时使用；切换文件时由父组件通过 key 重新挂载
  }, [])

  useEffect(() => {
    if (!hidden) viewRef.current?.focus()
  }, [hidden])

  useEffect(() => {
    let cancelled = false
    loadLanguage(language)
      .then((ext) => {
        if (!cancelled) viewRef.current?.dispatch({ effects: languageCompartment.reconfigure(ext) })
      })
      .catch((e) => console.error('load editor language error:', e))
    return () => { cancelled = true }
  }, [language, languageCompartment])

  useImperativeHandle(ref, () => ({
    getContent: () => viewRef.current?.state.sliceDoc() ?? '',
    markSaved: (content: string) => {
      const view = viewRef.current
      if (!view) return
      savedDocRef.current = view.state.toText(content)
      syncDirty(view.state.doc)
    },
    focus: () => viewRef.current?.focus(),
  }), [])

  return (
    <div className={className ? `code-editor ${className}` : 'code-editor'} hidden={hidden}>
      <div ref={hostRef} className="code-editor-mount" />
      <div className="code-editor-tools">
        <span className="code-editor-position">{t('files.editorTools.position', position)}</span>
        <button
          type="button"
          className="fb-editor-btn"
          data-editor-action="goto-line"
          aria-expanded={showGotoLine}
          onClick={() => {
            setShowGotoLine(true)
            lineInputRef.current?.select()
          }}
        >
          {t('files.editorTools.gotoLine')}
        </button>
        <button
          type="button"
          className="fb-editor-btn"
          data-editor-action="wrap"
          aria-pressed={wrapLines}
          onClick={() => {
            viewRef.current?.dispatch({
              effects: wrapCompartment.reconfigure(wrapLines ? [] : EditorView.lineWrapping),
            })
            setWrapLines(!wrapLines)
          }}
        >
          {t('files.editorTools.wrapLines')}
        </button>
        {showGotoLine && (
          <form
            className="code-editor-goto"
            onSubmit={(event) => {
              event.preventDefault()
              const view = viewRef.current
              const lineNumber = lineInputRef.current?.valueAsNumber ?? NaN
              if (!view || !Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > view.state.doc.lines) return
              const { from } = view.state.doc.line(lineNumber)
              view.dispatch({
                selection: { anchor: from },
                effects: EditorView.scrollIntoView(from, { y: 'center' }),
              })
              setShowGotoLine(false)
              view.focus()
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setShowGotoLine(false)
                viewRef.current?.focus()
              }
            }}
          >
            <input
              className="fb-editor-lang"
              ref={lineInputRef}
              aria-label={t('files.editorTools.lineNumber')}
              type="number"
              min={1}
              max={position.lineCount}
              defaultValue={position.line}
              required
              autoFocus
              onFocus={event => event.currentTarget.select()}
            />
            <button type="submit" className="fb-editor-btn">{t('files.go')}</button>
          </form>
        )}
      </div>
    </div>
  )
})

export default CodeEditor
