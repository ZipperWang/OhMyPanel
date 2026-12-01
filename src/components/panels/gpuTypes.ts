export interface GpuDevice {
  id: string
  name: string
  vendor: string
  driver: string | null
  bus: string | null
  utilization: number | null
  memoryUsedMiB: number | null
  memoryTotalMiB: number | null
  temperatureC: number | null
  powerW: number | null
  clockMHz: number | null
  fanPercent: number | null
  details: string | null
}

export interface GpuSnapshot {
  devices: GpuDevice[]
  warning: string | null
}
