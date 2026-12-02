param($view)

function Format-Bytes([double]$bytes) {
    if ($bytes -ge 1GB) { return '{0:N1} GB' -f ($bytes / 1GB) }
    if ($bytes -ge 1MB) { return '{0:N1} MB' -f ($bytes / 1MB) }
    if ($bytes -ge 1KB) { return '{0:N1} KB' -f ($bytes / 1KB) }
    return "$bytes B"
}

$os = Get-CimInstance Win32_OperatingSystem
$cpu = @(Get-CimInstance Win32_Processor)
$cores = ($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum
$busy = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue).PercentProcessorTime
if ($null -eq $busy) { $busy = ($cpu | Measure-Object LoadPercentage -Average).Average }
$pages = @(Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue)
$uptime = (Get-Date) - $os.LastBootUpTime
$result = @{
    cpu_percent = [int]$busy
    mem_total_mb = [long]($os.TotalVisibleMemorySize / 1KB)
    mem_used_mb = [long](($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1KB)
    swap_total_mb = [long](($pages | Measure-Object AllocatedBaseSize -Sum).Sum)
    swap_used_mb = [long](($pages | Measure-Object CurrentUsage -Sum).Sum)
    uptime = '{0}d {1:00}:{2:00}' -f $uptime.Days, $uptime.Hours, $uptime.Minutes
    load_avg = ''
}
if ($view -eq 'monitor') {
    $net = @(Get-NetAdapterStatistics -ErrorAction SilentlyContinue)
    $result.net_rx = if ($net.Count) { Format-Bytes (($net | Measure-Object ReceivedBytes -Sum).Sum) } else { '—' }
    $result.net_tx = if ($net.Count) { Format-Bytes (($net | Measure-Object SentBytes -Sum).Sum) } else { '—' }
    $disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction SilentlyContinue
    $result.disk_read = if ($disk) { (Format-Bytes $disk.DiskReadBytesPersec) + '/s' } else { '—' }
    $result.disk_write = if ($disk) { (Format-Bytes $disk.DiskWriteBytesPersec) + '/s' } else { '—' }
    $processes = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process |
        Where-Object { $_.IDProcess -gt 0 -and $_.Name -ne '_Total' } |
        Sort-Object PercentProcessorTime -Descending | Select-Object -First 10
    $users = @{}
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($processes -and $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Get-Process -Id $processes.IDProcess -IncludeUserName -ErrorAction SilentlyContinue |
            ForEach-Object { $users[$_.Id] = $_.UserName }
    }
    $result.top_processes = @(foreach ($process in $processes) {
        $owner = $users[[int]$process.IDProcess]
        @{
            pid = [string]$process.IDProcess
            user = if ($owner) { $owner } else { '—' }
            cpu = '{0:F1}' -f ($process.PercentProcessorTime / [Math]::Max(1, $cores))
            mem = '{0:F1}' -f (100 * $process.WorkingSetPrivate / ($os.TotalVisibleMemorySize * 1KB))
            command = $process.Name
        }
    })
} else {
    $result.os = @{
        distro = $os.Caption.Trim(); version = $os.Version; codename = ''; family = 'windows'
        kernel = $os.BuildNumber; arch = $env:PROCESSOR_ARCHITECTURE; hostname = $os.CSName
    }
    $result.cpu_model = $cpu[0].Name.Trim()
    $result.cpu_cores = [int]$cores
    $result.mem_free_mb = [long]($os.FreePhysicalMemory / 1KB)
    $result.disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object Size -gt 0 | ForEach-Object {
        $used = $_.Size - $_.FreeSpace
        @{
            filesystem = [string]$_.FileSystem; mount = $_.DeviceID + '\'
            size = Format-Bytes $_.Size; used = Format-Bytes $used; available = Format-Bytes $_.FreeSpace
            use_percent = '{0:F0}%' -f (100 * $used / $_.Size)
        }
    })
}
$result | ConvertTo-Json -Depth 4 -Compress
