import { useTranslation } from 'react-i18next'
import Icon from '../icons'
import { NAV_GROUPS } from '../navigation'
import type { TerminalSessionTabModel } from './types'

interface TerminalTabProps {
  session: TerminalSessionTabModel
  active: boolean
  renaming: boolean
  onActivate: () => void
  onClose: () => void
  onRename: (name?: string, restoreFocus?: boolean) => void
  onContextMenu: (x: number, y: number) => void
  onOpenTerminal: () => void
  onDragStart: () => void
  onDragEnd: () => void
  onDrop: () => void
}

const sections = NAV_GROUPS.flatMap(group => group.items)

export default function TerminalTab({ session, active, renaming, onActivate, onClose, onRename, onContextMenu, onOpenTerminal, onDragStart, onDragEnd, onDrop }: TerminalTabProps) {
  const { t } = useTranslation()
  const statusLabel = t('terminal.status.' + (session.state.kind === 'authentication-failed' ? 'authenticationFailed' : session.state.kind))
  const endpoint = session.username + '@' + session.host + ':' + session.port
  const section = sections.find(item => item.key === session.section)
  const dimensions = session.dimensions ? session.dimensions.cols + ' × ' + session.dimensions.rows + ' · UTF-8' : 'UTF-8'

  return (
    <div
      className={'terminal-tab-wrap' + (active ? ' active' : '')}
      draggable={!renaming}
      onDragStart={event => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-ohmypanel-tab', session.id)
        onDragStart()
      }}
      onDragEnd={onDragEnd}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('application/x-ohmypanel-tab')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
      }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes('application/x-ohmypanel-tab')) return
        event.preventDefault()
        onDrop()
      }}
      onContextMenu={event => {
        if (renaming) return
        event.preventDefault()
        onContextMenu(event.clientX, event.clientY)
      }}
      onMouseDown={event => { if (event.button === 1) event.preventDefault() }}
      onAuxClick={event => {
        if (event.button === 1 && !renaming) {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <div
        className={'terminal-tab' + (active ? ' active' : '')}
        role="tab"
        tabIndex={active && !renaming ? 0 : -1}
        aria-selected={active}
        aria-label={session.name + ', ' + statusLabel + (session.hasUnread ? ', ' + t('terminal.status.newOutput') : '')}
        title={[session.name, endpoint, t(section?.labelKey || 'nav.terminal') + ' · ' + statusLabel, dimensions].join('\n')}
        onClick={() => { if (!renaming) onActivate() }}
        onDoubleClick={() => { if (!renaming) onRename(session.alias ?? session.name) }}
        onKeyDown={event => {
          if (renaming) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onActivate()
          } else if (event.key === 'F2') {
            event.preventDefault()
            onRename(session.alias ?? session.name)
          }
        }}
      >
        <span className={'terminal-tab-status ' + session.state.kind} />
        {!renaming && <span className="terminal-tab-icon"><Icon name={section?.icon ?? 'terminal'} size={15} /></span>}
        {renaming ? (
          <input
            className="terminal-tab-rename"
            autoFocus
            defaultValue={session.alias ?? session.name}
            maxLength={48}
            aria-label={t('terminal.tabs.rename')}
            onFocus={event => event.currentTarget.select()}
            onBlur={event => onRename(event.currentTarget.value.trim())}
            onKeyDown={event => {
              event.stopPropagation()
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.preventDefault()
                onRename()
              } else if (event.key === 'Enter') {
                event.preventDefault()
                onRename(event.currentTarget.value.trim(), true)
              }
            }}
          />
        ) : (
          <>
            <span className="terminal-tab-name" dir="auto">{session.label}</span>
            {session.ordinal > 1 && !session.alias && <span className="terminal-tab-number">{session.ordinal}</span>}
          </>
        )}
        {session.hasUnread && !renaming && <span className="terminal-tab-unread" />}
      </div>
      {!renaming && session.section !== 'terminal' && (
        <button type="button" className="terminal-tab-open" title={t('terminal.tabs.openTerminal')} aria-label={t('terminal.tabs.openTerminal')} onClick={onOpenTerminal}>
          <Icon name="terminal" size={14} />
        </button>
      )}
      {!renaming && <button
        type="button"
        className="terminal-tab-close"
        tabIndex={active ? 0 : -1}
        aria-label={t('terminal.tabs.closeNamed', { name: session.name })}
        onMouseDown={event => event.preventDefault()}
        onClick={onClose}
      ><Icon name="x" size={13} /></button>}
    </div>
  )
}
