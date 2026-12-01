import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import GpuCards from './GpuCards'
import type { GpuDevice, GpuSnapshot } from './gpuTypes'

const inFlight = new Map<string, { details: boolean; result: Promise<GpuSnapshot> }>()
const SAMPLE_INTERVAL = 1000
const INVENTORY_INTERVAL = 60_000

export default function GpuMonitor({ sessionId, isActive }: { sessionId: string; isActive: boolean }) {
  const [snapshot, setSnapshot] = useState<GpuSnapshot>({ devices: [], warning: null })
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [paused, setPaused] = useState(false)
  const [visible, setVisible] = useState(() => !document.hidden)
  const inventory = useRef(new Map<string, GpuDevice>())
  const inventoryTime = useRef(-Infinity)
  const refresh = useRef<(() => void) | null>(null)

  useEffect(() => {
    const changed = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', changed)
    changed()
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])

  useEffect(() => {
    if (!isActive || !visible) return
    let stopped = false
    let sampling = false
    let refreshQueued = false
    let timer: ReturnType<typeof setTimeout>

    const sample = async (manual: boolean) => {
      if (stopped || document.hidden) return
      if (sampling) {
        refreshQueued ||= manual
        return
      }
      clearTimeout(timer)
      sampling = true
      const started = performance.now()
      const includeDetails = manual || started - inventoryTime.current >= INVENTORY_INTERVAL
      let request = inFlight.get(sessionId)
      if (!request) {
        const result = invoke<GpuSnapshot>('server_get_gpu_snapshot', { sessionId, includeDetails })
          .finally(() => inFlight.delete(sessionId))
        request = { details: includeDetails, result }
        inFlight.set(sessionId, request)
      }
      try {
        const next = await request.result
        if (stopped) return
        if (request.details) {
          inventory.current = new Map(next.devices.map(device => [device.id, device]))
          inventoryTime.current = performance.now()
        } else if (includeDetails || inventory.current.size !== next.devices.length ||
            next.devices.some(device => !inventory.current.has(device.id))) {
          inventoryTime.current = -Infinity
          refreshQueued ||= manual
        }
        const devices = next.devices.map(device => {
          const known = inventory.current.get(device.id)
          return known ? {
            ...device,
            name: known.name || device.name,
            vendor: known.vendor || device.vendor,
            driver: known.driver ?? device.driver,
            details: known.details ?? device.details,
          } : device
        })
        setSnapshot({ devices, warning: next.warning })
        setError(null)
      } catch (reason) {
        if (!stopped) setError(String(reason))
      } finally {
        sampling = false
        if (!stopped) {
          setLoading(false)
          const nextManual = refreshQueued
          refreshQueued = false
          if (nextManual || !paused) {
            const delay = nextManual ? 0 : Math.max(0, SAMPLE_INTERVAL - (performance.now() - started))
            timer = setTimeout(() => void sample(nextManual), delay)
          }
        }
      }
    }
    refresh.current = () => void sample(true)
    if (!paused) timer = setTimeout(() => void sample(false), 0)
    return () => {
      stopped = true
      clearTimeout(timer)
      refresh.current = null
    }
  }, [sessionId, isActive, visible, paused])

  return (
    <GpuCards
      devices={snapshot.devices}
      warning={snapshot.warning}
      error={error}
      loading={loading}
      paused={paused}
      onTogglePause={() => setPaused(value => !value)}
      onRefresh={() => refresh.current?.()}
    />
  )
}
