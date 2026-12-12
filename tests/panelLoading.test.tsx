import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks'
import Dashboard from '../src/components/panels/Dashboard'
import MonitorPanel from '../src/components/panels/MonitorPanel'

vi.mock('../src/components/panels/GpuMonitor', () => ({ default: () => null }))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearMocks()
})

it('loads each supported language on demand and keeps a local fallback', async () => {
  mockIPC(() => 'zh-CN')
  const { default: i18n } = await import('../src/i18n')
  expect(i18n.hasResourceBundle('ru', 'translation')).toBe(false)
  for (const locale of ['zh-TW', 'ja', 'de', 'ko', 'fr', 'pt', 'ar', 'ru', 'zh-CN', 'en']) {
    await i18n.changeLanguage(locale)
    expect(i18n.resolvedLanguage).toBe(locale)
    expect(i18n.getResource(locale, 'translation', 'terminal.tabs.search')).toBeTruthy()
    expect(i18n.t('terminal.tabs.rename')).not.toBe('terminal.tabs.rename')
  }
})

it.each([
  [Dashboard, 'server_get_system_info', 30000],
  [MonitorPanel, 'server_get_monitor_data', 5000],
] as const)('pauses polling outside the active session and coalesces slow requests for %s', async (Panel, command, interval) => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let calls = 0
  let finish!: () => void
  mockIPC(name => {
    if (name !== command) return null
    calls++
    return new Promise((_, reject) => { finish = () => reject(new Error('offline')) })
  })
  const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<Panel sessionId="server" isActive={false} />))
    await act(async () => vi.advanceTimersByTime(interval * 2))
    expect(calls).toBe(0)
    await act(async () => root.render(<Panel sessionId="server" isActive />))
    await act(async () => vi.advanceTimersByTime(interval * 3))
    expect(calls).toBe(1)
    await act(async () => finish())
    visible.mockReturnValue(true)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => vi.advanceTimersByTime(interval * 2))
    expect(calls).toBe(1)
    visible.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(calls).toBe(2)
    await act(async () => finish())
    await act(async () => root.render(<Panel sessionId="server" isActive={false} />))
    await act(async () => vi.advanceTimersByTime(interval * 3))
    expect(calls).toBe(2)
  } finally {
    await act(async () => root.unmount())
  }
})
