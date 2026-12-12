import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import UploadPanel, { type UploadHandle } from '../src/components/UploadPanel'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

let root: Root
const ref = createRef<UploadHandle>()
const complete = vi.fn()
const send = vi.mocked(invoke)
const file = (name: string, content: BlobPart = 'data', overwrite = false) => ({
  file: new File([content], name), fileName: name, remotePath: '/' + name, overwrite,
})

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  send.mockReset().mockResolvedValue(undefined)
  complete.mockReset()
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<UploadPanel ref={ref} sessionId="one" workers={2} isWindows={false} onComplete={complete} />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('uploads raw bytes, preserving root paths and final offsets', async () => {
  const bytes = new Uint8Array(1024 * 1024 + 3)
  bytes.set([0, 127, 255], 1024 * 1024)
  await act(async () => ref.current!.enqueue('one', [file('中文.dat', bytes)]))
  const chunks = send.mock.calls.filter(([cmd]) => cmd === 'ssh_upload_chunk')
  expect(chunks).toHaveLength(2)
  expect(chunks[0][2]?.headers).toMatchObject({ 'x-session-id': 'one', 'x-offset': '0' })
  expect(chunks[1][2]?.headers).toMatchObject({ 'x-session-id': 'one', 'x-offset': '1048576' })
  expect(Array.from(new Uint8Array(chunks[1][1] as ArrayBuffer))).toEqual([0, 127, 255])
  expect(send).toHaveBeenLastCalledWith('ssh_finish_upload', expect.objectContaining({
    sessionId: 'one', tempPath: expect.stringMatching(/^\/\.ohmypanel-.*\.part$/),
    remotePath: '/中文.dat', batch: false, overwrite: false, size: bytes.length,
  }))
  expect(complete).toHaveBeenCalledOnce()
})

it('packs short UTF-8 names with valid tar checksums and keeps long names separate', async () => {
  const long = '测'.repeat(34) + '.txt'
  await act(async () => ref.current!.enqueue('one', [file('a.txt', ''), file('简体.txt'), file(long)]))
  const chunks = send.mock.calls.filter(([cmd]) => cmd === 'ssh_upload_chunk')
  expect(chunks).toHaveLength(2)
  const block = new Uint8Array(chunks.find(([, data]) => (data as ArrayBuffer).byteLength > 512)![1] as ArrayBuffer)
  expect(block.byteLength).toBe(2560)
  const decoder = new TextDecoder()
  for (const [offset, name] of [[0, 'a.txt'], [512, '简体.txt']] as const) {
    const header = block.slice(offset, offset + 512)
    expect(decoder.decode(header.slice(0, 100)).split('\0')[0]).toBe(name)
    const sum = Number.parseInt(decoder.decode(header.slice(148, 154)), 8)
    header.fill(32, 148, 156)
    expect(header.reduce((a, b) => a + b, 0)).toBe(sum)
  }
  expect(send).toHaveBeenCalledWith('ssh_finish_upload', expect.objectContaining({ remotePath: '/' + long, batch: false }))
  expect(document.querySelector('.upload-panel-title')?.textContent).toContain('3/3')
})

it('ignores stale callers and retries only failed files on their original session', async () => {
  send.mockImplementation(async (command, args: any) => {
    if (command === 'ssh_finish_upload' && args.remotePath === '/bad') throw new Error('full')
  })
  await act(async () => ref.current!.enqueue('other', [file('wrong')]))
  expect(send).not.toHaveBeenCalled()
  await act(async () => ref.current!.enqueue('one', [file('good', '', true), file('bad', 'a', true)]))
  expect(send).toHaveBeenCalledWith('ssh_discard_upload', expect.objectContaining({ sessionId: 'one' }))
  expect(document.querySelector('.upload-panel-title')?.textContent).toContain('files.failed')
  send.mockClear().mockResolvedValue(undefined)
  await act(async () => document.querySelector<HTMLButtonElement>('[title="upload.retryFailed"]')!.click())
  expect(send).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenLastCalledWith('ssh_finish_upload', expect.objectContaining({ sessionId: 'one', remotePath: '/bad', overwrite: true }))
})

it('discards a stopped transfer even if its last chunk returns after a new upload', async () => {
  let finish!: () => void
  send.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  await act(async () => ref.current!.enqueue('one', [file('first')]))
  await act(async () => document.querySelector<HTMLButtonElement>('[title="upload.stop"]')!.click())
  const input = document.querySelector<HTMLInputElement>('.fb-dialog-input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'stop')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => document.querySelector<HTMLButtonElement>('.fb-dialog-btn.danger')!.click())
  await act(async () => ref.current!.enqueue('one', [file('second')]))
  await act(async () => finish())
  expect(send.mock.calls.filter(([cmd]) => cmd === 'ssh_finish_upload').map(([, args]: any) => args.remotePath)).toEqual(['/second'])
  expect(send).toHaveBeenLastCalledWith('ssh_discard_upload', expect.objectContaining({ sessionId: 'one' }))
  expect(document.querySelector('.upload-item-name')?.textContent).toBe('second')
})
