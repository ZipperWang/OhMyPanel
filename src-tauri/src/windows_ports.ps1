$names = @{}
Get-Process | ForEach-Object { $names[$_.Id] = $_.ProcessName }
$ports = @(foreach ($protocol in 'tcp','udp') {
    $endpoints = if ($protocol -eq 'tcp') {
        Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue
    } else {
        Get-NetUDPEndpoint
    }
    foreach ($endpoint in $endpoints) {
        @{
            port = $endpoint.LocalPort; address = $endpoint.LocalAddress; protocol = $protocol
            pid = $endpoint.OwningProcess; process = $names[[int]$endpoint.OwningProcess]; user = $null
        }
    }
})
ConvertTo-Json -InputObject @($ports | Sort-Object { $_.port }, { $_.protocol }, { $_.address }) -Compress
