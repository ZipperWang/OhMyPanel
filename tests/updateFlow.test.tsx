import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import App from '../src/App'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

afterEach(() => {
  clearMocks()
  vi.unstubAllGlobals()
})

it.each([false, true])('only downloads with consent and lets the user delay installation (consent=%s)', async consent => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const actions: string[] = []
  const replies = [consent ? 'Yes' : 'No', 'No', 'Yes']
  mockIPC((command, args: any) => {
    if (command === 'config_list') return [{ id: 'demo', host: 'example', username: 'user', port: 22 }]
    if (command === 'settings_load') return { theme: 'dark' }
    actions.push(command)
    if (command === 'plugin:updater|check') return { rid: 101, version: '1.2.3', currentVersion: '1.2.2', rawJson: {} }
    if (command === 'plugin:dialog|message') return replies.shift()
    if (command === 'plugin:updater|download') return 102
    if (command === 'plugin:updater|install') expect(args).toMatchObject({ updateRid: 101, bytesRid: 102 })
    return null
  }, { shouldMockEvents: true })
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(<StrictMode><App /></StrictMode>))
    expect(actions.filter(action => action === 'plugin:updater|check')).toHaveLength(1)
    expect(actions.filter(action => action === 'plugin:updater|download')).toHaveLength(Number(consent))
    expect(actions).not.toContain('plugin:updater|install')
    if (consent) {
      const button = container.querySelector<HTMLButtonElement>('.notice-bar .primary')
      expect(button?.textContent).toBe('settings.restartNow')
      await act(async () => {
        button!.click()
        await import('@tauri-apps/plugin-process')
      })
      expect(actions.filter(action => action === 'plugin:updater|download')).toHaveLength(1)
      expect(actions.filter(action => action === 'plugin:updater|install')).toHaveLength(1)
      expect(actions).toContain('plugin:process|restart')
    }
  } finally {
    await act(async () => root.unmount())
  }
})
