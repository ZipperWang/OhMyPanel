param($details)
$fields = 'uuid,name,pci.bus_id,driver_version,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,clocks.current.graphics,fan.speed'
$columns = 'id','name','bus','driver','utilization','memoryUsedMiB','memoryTotalMiB','temperatureC','powerW','clockMHz','fanPercent'
$nvidia = @()
$smi = Get-Command nvidia-smi.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($smi) {
    try {
        $rows = & $smi.Source "--query-gpu=$fields" '--format=csv,noheader,nounits' 2>$null
        if ($LASTEXITCODE -eq 0) {
            $nvidia = @($rows | ConvertFrom-Csv -Header $columns | Where-Object { $_.id -like 'GPU-*' })
        }
    } catch { $nvidia = @() }
}
'gpu-snapshot-v1'
foreach ($gpu in $nvidia) {
    "device`t$($gpu.id)"
    "vendor`tNVIDIA"
    foreach ($field in $columns[1..($columns.Length - 1)]) {
        "$field`t$($gpu.$field.Trim())"
    }
    if ($details -eq '1') {
        try { $report = & $smi.Source '-q' '-i' $gpu.id 2>$null } catch { $report = @() }
        $omit = $false
        foreach ($line in $report) {
            if ($line -match '^    \S') { $omit = $line -match '^    Processes(\s|$)' }
            if (!$omit) { "detail`t$line" }
        }
    }
    'end'
}
foreach ($gpu in Get-CimInstance Win32_VideoController) {
    if ($nvidia.Count -and $gpu.PNPDeviceID -like 'PCI\VEN_10DE*') { continue }
    "device`t$($gpu.PNPDeviceID)"
    "name`t$($gpu.Name)"
    "vendor`t$($gpu.AdapterCompatibility)"
    "driver`t$($gpu.DriverVersion)"
    if ($details -eq '1') { "detail`t$($gpu.Description)" }
    'end'
}
'gpu-snapshot-end'
