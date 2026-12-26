$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$MutexName = 'Local\PrintFlowConnectorTrayMutex'
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, $MutexName, [ref]$createdNew)
if (-not $createdNew) { exit 0 }

$connectorDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$appRoot = Split-Path -Parent $connectorDir
$localRoot = Join-Path $env:LOCALAPPDATA 'PrintFlowConnector'
$logPath = Join-Path $localRoot 'connector.log'
$settingsPath = Join-Path $localRoot 'settings.json'
$vbsPath = Join-Path $connectorDir 'silent-launcher.vbs'

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = [System.Drawing.SystemIcons]::Information
$notify.Text = 'Shop printing'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem('Checking status...')
$statusItem.Enabled = $false
$openItem = New-Object System.Windows.Forms.ToolStripMenuItem('Open Printers Dashboard')
$pairItem = New-Object System.Windows.Forms.ToolStripMenuItem('Link to Shop with 6-Digit Code')
$restartItem = New-Object System.Windows.Forms.ToolStripMenuItem('Restart Background Connector')
$logItem = New-Object System.Windows.Forms.ToolStripMenuItem('View Connector Log')
$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem('Exit Tray')

[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($openItem)
[void]$menu.Items.Add($pairItem)
[void]$menu.Items.Add($restartItem)
[void]$menu.Items.Add($logItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($exitItem)
$notify.ContextMenuStrip = $menu

$script:lastBase = 'https://smartprint-2-0.onrender.com'
$script:lastPrintersCount = 0

function Read-SettingsUrl {
  try {
    if (Test-Path $settingsPath) {
      $cfg = Get-Content $settingsPath -Raw | ConvertFrom-Json
      if ($cfg.Url) { return [string]$cfg.Url }
    }
  } catch {}
  try {
    $envFile = Join-Path $appRoot '.env'
    if (Test-Path $envFile) {
      foreach ($line in Get-Content $envFile) {
        if ($line -match '^\s*(?:PRINTFLOW|SMARTPRINT)_URL\s*=\s*(.+)$') { return $Matches[1].Trim().Trim('"').Trim("'") }
      }
    }
  } catch {}
  return $script:lastBase
}

function Refresh-TrayStatus {
  try {
    # Other print programs may run on this PC. Only this one's own answer counts.
    $resp = $null
    foreach ($port in 17650, 17651, 17652) {
      try {
        $r = Invoke-RestMethod -Uri "http://127.0.0.1:$port/status?printers=0" -Headers @{ Origin = "http://127.0.0.1:$port" } -TimeoutSec 2
        if ($r.app -eq 'printflow-connector') { $resp = $r; break }
      } catch {}
    }
    if (-not $resp) { throw 'not running' }
    if ($resp.server) { $script:lastBase = [string]$resp.server }
    $count = @($resp.linkedPrinters).Count
    $script:lastPrintersCount = $count
    if ($resp.linked) {
      $msg = "Shop printing: on ($count printer$(if($count -eq 1){''}else{'s'}))"
      $notify.Icon = [System.Drawing.SystemIcons]::Application
    } else {
      $msg = 'Shop printing: ready to set up'
      $notify.Icon = [System.Drawing.SystemIcons]::Information
    }
    $statusItem.Text = $msg
    $notify.Text = $msg.Substring(0, [Math]::Min(63, $msg.Length))
  } catch {
    $statusItem.Text = 'Shop printing: starting...'
    $notify.Text = 'Shop printing: starting...'
    $notify.Icon = [System.Drawing.SystemIcons]::Warning
  }
}

$openItem.Add_Click({
  $target = (Read-SettingsUrl).TrimEnd('/') + '/#printers'
  Start-Process $target
})

$logItem.Add_Click({
  if (-not (Test-Path $localRoot)) { New-Item -ItemType Directory -Path $localRoot -Force | Out-Null }
  if (-not (Test-Path $logPath)) { '' | Out-File $logPath -Encoding utf8 }
  Start-Process notepad.exe $logPath
})

$restartItem.Add_Click({
  try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains("$connectorDir\index.js") } | ForEach-Object {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
  } catch {}
  Start-Sleep -Milliseconds 500
  if (Test-Path $vbsPath) { Start-Process wscript.exe "`"$vbsPath`"" }
  Start-Sleep -Seconds 2
  Refresh-TrayStatus
})

$pairItem.Add_Click({
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'Set up this PC for your shop'
  $form.Size = New-Object System.Drawing.Size(380, 210)
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false

  $lblUrl = New-Object System.Windows.Forms.Label
  $lblUrl.Text = 'Website address:'
  $lblUrl.Location = New-Object System.Drawing.Point(16, 16)
  $lblUrl.AutoSize = $true
  $txtUrl = New-Object System.Windows.Forms.TextBox
  $txtUrl.Text = Read-SettingsUrl
  $txtUrl.Location = New-Object System.Drawing.Point(16, 36)
  $txtUrl.Width = 330

  $lblCode = New-Object System.Windows.Forms.Label
  $lblCode.Text = '6-Digit Shop Link Code (from Printers page):'
  $lblCode.Location = New-Object System.Drawing.Point(16, 68)
  $lblCode.AutoSize = $true
  $txtCode = New-Object System.Windows.Forms.TextBox
  $txtCode.Location = New-Object System.Drawing.Point(16, 88)
  $txtCode.Width = 330

  $btnOk = New-Object System.Windows.Forms.Button
  $btnOk.Text = 'Connect PC'
  $btnOk.Location = New-Object System.Drawing.Point(246, 126)
  $btnOk.Width = 100
  $btnOk.DialogResult = [System.Windows.Forms.DialogResult]::OK

  $form.Controls.AddRange(@($lblUrl, $txtUrl, $lblCode, $txtCode, $btnOk))
  $form.AcceptButton = $btnOk
  if ($form.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    $u = $txtUrl.Text.Trim().TrimEnd('/')
    $c = $txtCode.Text.Trim()
    if ($u -and $c) {
      if (-not (Test-Path $localRoot)) { New-Item -ItemType Directory -Path $localRoot -Force | Out-Null }
      $payload = @{ url = $u; linkCode = $c; requestedAt = (Get-Date).ToString('o') } | ConvertTo-Json
      Set-Content -Path (Join-Path $localRoot 'pair-request.json') -Value $payload -Encoding utf8
      $notify.ShowBalloonTip(3000, 'Shop printing', 'Linking this PC to your shop...', [System.Windows.Forms.ToolTipIcon]::Info)
    }
  }
})

$exitItem.Add_Click({
  $notify.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 6000
$timer.Add_Tick({ Refresh-TrayStatus })
$timer.Start()
Refresh-TrayStatus

[System.Windows.Forms.Application]::Run()
$mutex.ReleaseMutex() | Out-Null
$mutex.Dispose()
