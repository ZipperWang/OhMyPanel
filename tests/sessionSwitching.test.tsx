import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks'
import App from '../src/App'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../src/components/Terminal', () => ({
  default: ({ sessionId, isActive, onBackgroundOutput }: any) =>
    <button data-session={sessionId} data-active={isActive} onClick={onBackgroundOutput} />,
}))
vi.mock('../src/components/FileBrowser', () => ({
  default: ({ onPendingChange }: any) => <button className="simulate-edit" onClick={() => onPendingChange(true)}>Files</button>,
}))

const servers = ['build', 'storage'].map((name, index) => ({
  id: name, name, username: 'user', host: '192.0.2.' + (index + 1), port: 22,
  auth_type: 'key', key_path: 'example', remember_me: true,
}))
let root: Root
let connections: string[]
let disconnects: string[]
let shell: (id: string) => string | Promise<string>

const click = (selector: string) => act(async () => {
  const element = document.querySelector<HTMLElement>(selector)
  expect(element, selector).toBeTruthy()
  element!.click()
})

const press = (key: string, init: KeyboardEventInit = {}) => act(async () => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init })
  document.activeElement!.dispatchEvent(event)
})

const selected = () => document.querySelector('.server-session.active [data-active="true"]')?.getAttribute('data-session')

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(760)
  Element.prototype.scrollIntoView = vi.fn()
  connections = []
  disconnects = []
  shell = () => 'posix'
  mockIPC((command, args: any) => {
    if (command === 'config_list') return servers
    if (command === 'settings_load') return { auto_reconnect: false, theme: 'dark' }
    if (command === 'ui_state_get') return 'terminal'
    if (command === 'ssh_connect') {
      connections.push(args.config.connectionId)
      return 'sid-' + connections.length
    }
    if (command === 'ssh_get_shell') return shell(args.sessionId)
    if (command === 'ssh_disconnect') disconnects.push(args.sessionId)
    return null
  }, { shouldMockEvents: true })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<App />))
  await click('.home-card-bottom button')
  await act(async () => { await import('../src/components/ServerPanel') })
  expect(selected()).toBe('sid-1')
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  clearMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps the selected session visible across overflow, wraparound and rapid navigation', async () => {
  for (let i = 0; i < 11; i++) await click('.terminal-strip-button.add')
  expect(selected()).toBe('sid-12')
  expect(document.querySelectorAll('[role=tab]').length).toBeLessThan(12)
  expect(document.querySelector('.terminal-tab.active .terminal-tab-number')?.textContent).toBe('12')
  await press('Tab', { ctrlKey: true })
  expect(selected()).toBe('sid-1')
  await press('PageUp', { ctrlKey: true })
  expect(selected()).toBe('sid-12')
  await press('Tab', { ctrlKey: true, shiftKey: true })
  expect(selected()).toBe('sid-11')
  expect(document.querySelectorAll('.terminal-panel-slot.active')).toHaveLength(1)
})

it('distinguishes filtering open sessions from opening a new saved server', async () => {
  await click('.terminal-strip-button.add')
  await press('k', { ctrlKey: true, shiftKey: true })
  expect(document.activeElement?.tagName).toBe('INPUT')
  await press('ArrowUp')
  await press('Enter')
  expect(selected()).toBe('sid-1')
  expect(connections).toHaveLength(2)
  await click('.terminal-strip-button.switcher')
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('.terminal-session-filter input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '192.0.2.2')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press('Enter')
  expect(connections).toEqual(['build', 'build', 'storage'])
  expect(selected()).toBe('sid-3')
})

it('retains aliases and numbers when closing another tab and returns to the last used session', async () => {
  await click('.terminal-strip-button.add')
  await click('.terminal-strip-button.add')
  await click('.terminal-tab-wrap:first-child .terminal-tab')
  await click('.terminal-tab-wrap:last-child .terminal-tab')
  await act(async () => {
    document.querySelector('.terminal-tab.active')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
  const input = document.querySelector<HTMLInputElement>('.terminal-tab-rename')!
  input.value = 'build log'
  await press('Enter')
  expect(document.querySelector('.terminal-tab.active')?.textContent).toBe('build log')
  await click('.terminal-tab-wrap:nth-child(2) .terminal-tab-close')
  expect(selected()).toBe('sid-3')
  expect(document.querySelector('.terminal-tab.active')?.textContent).toBe('build log')
  await click('.terminal-tab-wrap.active .terminal-tab-close')
  expect(selected()).toBe('sid-1')
  expect(disconnects).toEqual(['sid-2', 'sid-3'])
})

it('cancels inline renaming on Escape without committing the draft', async () => {
  await act(async () => {
    document.querySelector('.terminal-tab.active')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
  document.querySelector<HTMLInputElement>('.terminal-tab-rename')!.value = 'discard'
  await press('Escape')
  expect(document.querySelector('.terminal-tab.active')?.textContent).toBe('build')
})

it('keeps unread output until the actual terminal becomes visible', async () => {
  await act(async () => {
    Array.from(document.querySelectorAll<HTMLButtonElement>('.sb-nav button')).find(item => item.textContent === 'nav.files')!.click()
  })
  await click('[data-session="sid-1"]')
  expect(document.querySelector('.terminal-tab-unread')).toBeTruthy()
  await press('t', { ctrlKey: true, shiftKey: true })
  expect(selected()).toBe('sid-2')
  await press('PageUp', { ctrlKey: true })
  expect(selected()).toBeUndefined()
  expect(document.querySelector('.terminal-tab.active .terminal-tab-unread')).toBeTruthy()
  await click('.terminal-tab-wrap.active .terminal-tab-open')
  expect(selected()).toBe('sid-1')
  expect(document.querySelector('.terminal-tab-unread')).toBeNull()
})

it('cleans up a late SSH connection when its placeholder closes', async () => {
  let finish!: (result: string) => void
  shell = () => new Promise(resolve => { finish = resolve })
  await click('.terminal-strip-button.add')
  await click('.terminal-tab-wrap.active .terminal-tab-close')
  await act(async () => finish('posix'))
  expect(selected()).toBe('sid-1')
  expect(disconnects).toEqual(['sid-2'])
  expect(document.querySelectorAll('.terminal-tab-wrap')).toHaveLength(1)
})

it('protects unsaved edits in a background tab before closing it', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  await act(async () => {
    Array.from(document.querySelectorAll<HTMLButtonElement>('.sb-nav button')).find(item => item.textContent === 'nav.files')!.click()
  })
  await click('.simulate-edit')
  await click('.terminal-strip-button.add')
  await click('.terminal-tab-wrap:first-child .terminal-tab-close')
  expect(confirm).toHaveBeenCalledWith('terminal.tabs.pendingWork')
  expect(disconnects).toEqual([])
  expect(document.querySelectorAll('.terminal-tab-wrap')).toHaveLength(2)
  confirm.mockReturnValue(true)
  await click('.terminal-tab-wrap:first-child .terminal-tab-close')
  expect(disconnects).toEqual(['sid-1'])
  expect(selected()).toBe('sid-2')
})

it('keeps a duplicate terminal connected when disconnecting the active tab', async () => {
  await click('.terminal-strip-button.add')
  await act(async () => {
    window.dispatchEvent(new CustomEvent('sidebar-disconnect', { detail: { configId: 'build' } }))
  })
  expect(disconnects).toEqual(['sid-2'])
  expect(document.querySelector('.sb-switcher .status-dot.idle')).toBeTruthy()
  await press('PageUp', { ctrlKey: true })
  expect(document.querySelector('.sb-switcher .status-dot.connected')).toBeTruthy()
  expect(selected()).toBe('sid-1')
  expect(document.querySelector('.terminal-tab.active .terminal-tab-status.connected')).toBeTruthy()
})
