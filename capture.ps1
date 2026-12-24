param(
    [Parameter(Mandatory = $true)][string]$Directory,
    [double]$IntervalSeconds = 1,
    [double]$RetentionSeconds = 3600,
    [int]$ParentPid = 0,
    [string]$HeartbeatFile = ""
)

# Screen-history capture worker for Magpie Screen History.
# Runs a single background loop: every IntervalSeconds it captures each
# monitor to <Directory>/<yyyy-MM-dd_HH-mm-ss>_mon<N>.png and deletes files
# older than RetentionSeconds. Pure Windows PowerShell + .NET, no deps.

$ErrorActionPreference = "Stop"
$Invariant = [System.Globalization.CultureInfo]::InvariantCulture
$IntervalSeconds = [Math]::Max(0.2, $IntervalSeconds)
$RetentionSeconds = [Math]::Max(1, $RetentionSeconds)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace ScreenHistory -Name Native -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
"@
try { [ScreenHistory.Native]::SetProcessDPIAware() | Out-Null } catch { }

$FileRegex = [regex]'^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})_mon\d+\.png$'

function Ensure-Directory([string]$Path) {
    if (-not [System.IO.Directory]::Exists($Path)) {
        [System.IO.Directory]::CreateDirectory($Path) | Out-Null
    }
}

function Test-PidAlive([int]$Id) {
    if ($Id -le 0) { return $false }
    try {
        $null = Get-Process -Id $Id -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Write-TextFile([string]$Path, [string]$Text) {
    $tmp = "$Path.$PID.tmp"
    [System.IO.File]::WriteAllText($tmp, $Text, (New-Object System.Text.UTF8Encoding($false)))
    if ([System.IO.File]::Exists($Path)) {
        [System.IO.File]::Delete($Path)
    }
    [System.IO.File]::Move($tmp, $Path)
}

function Cleanup-OldFiles([DateTime]$Now) {
    $cutoff = $Now.AddSeconds(-$RetentionSeconds)
    $tmpCutoff = $Now.AddSeconds(-120)
    try {
        $files = [System.IO.Directory]::EnumerateFiles($Directory)
    } catch {
        return
    }
    foreach ($file in $files) {
        $name = [System.IO.Path]::GetFileName($file)
        if ($name.EndsWith(".tmp", [System.StringComparison]::OrdinalIgnoreCase)) {
            try {
                $fi = New-Object System.IO.FileInfo($file)
                if ($fi.LastWriteTime -lt $tmpCutoff) { [System.IO.File]::Delete($file) }
            } catch { }
            continue
        }
        $match = $FileRegex.Match($name)
        if (-not $match.Success) { continue }
        try {
            $ts = [DateTime]::ParseExact($match.Groups[1].Value, "yyyy-MM-dd_HH-mm-ss", $Invariant)
            if ($ts -lt $cutoff) { [System.IO.File]::Delete($file) }
        } catch { }
    }
}

Ensure-Directory $Directory
$statePath = Join-Path $Directory ".worker.json"
$heartbeatPath = ""
if ($HeartbeatFile -ne "") { $heartbeatPath = $HeartbeatFile }

# One worker per screenshot directory. A named mutex is released by Windows
# even when an older worker is killed abruptly. Wait a few seconds so a
# restarted plugin host can take over while the previous worker finishes.
$sha1 = [System.Security.Cryptography.SHA1]::Create()
try {
    $hashBytes = $sha1.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Directory.ToLowerInvariant()))
    $hashText = ([System.BitConverter]::ToString($hashBytes)).Replace("-", "")
} finally {
    $sha1.Dispose()
}
$mutexName = "Local\MagpieScreenHistory_" + $hashText.Substring(0, 32)
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$mutexOwned = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
        if ($mutex.WaitOne(300)) { $mutexOwned = $true; break }
    } catch [System.Threading.AbandonedMutexException] {
        $mutexOwned = $true
        break
    } catch {
        break
    }
}
if (-not $mutexOwned) {
    try { $mutex.Dispose() } catch { }
    exit 0
}

$screens = @()
$primary = [System.Windows.Forms.Screen]::PrimaryScreen
if ($primary) { $screens += $primary }
foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
    if (-not $primary -or $screen.DeviceName -ne $primary.DeviceName) {
        $screens += $screen
    }
}
if ($screens.Count -eq 0) { exit 1 }

$monitors = @()
for ($i = 0; $i -lt $screens.Count; $i++) {
    $screen = $screens[$i]
    $bounds = $screen.Bounds
    $monitors += [ordered]@{
        index = $i
        primary = [bool]$screen.Primary
        deviceName = [string]$screen.DeviceName
        left = $bounds.X
        top = $bounds.Y
        width = $bounds.Width
        height = $bounds.Height
    }
}

$state = [ordered]@{
    pid = $PID
    parentPid = $ParentPid
    startedAt = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss", $Invariant)
    intervalSeconds = $IntervalSeconds
    retentionSeconds = $RetentionSeconds
    directory = $Directory
    monitors = $monitors
    lastError = $null
}

function Write-WorkerState {
    try {
        Write-TextFile $statePath ($state | ConvertTo-Json -Depth 6 -Compress)
    } catch { }
}

Cleanup-OldFiles (Get-Date)
Write-WorkerState

$periodTicks = [TimeSpan]::FromSeconds($IntervalSeconds).Ticks
$secondTicks = [TimeSpan]::TicksPerSecond
$nextTickTicks = [DateTime]::Now.Ticks
$remainder = $nextTickTicks % $secondTicks
if ($remainder -eq 0) { $nextTickTicks += $secondTicks } else { $nextTickTicks += ($secondTicks - $remainder) }
$tick = 0
$lastError = $null

try {
    while ($true) {
        if ($ParentPid -gt 0 -and -not (Test-PidAlive $ParentPid)) { break }
        if ($heartbeatPath -ne "" -and [System.IO.File]::Exists($heartbeatPath)) {
            $hb = [System.IO.File]::GetLastWriteTime($heartbeatPath)
            if (([DateTime]::Now - $hb).TotalSeconds -gt 10) { break }
        }

        $nowTicks = [DateTime]::Now.Ticks
        if ($nowTicks -lt $nextTickTicks) {
            $ms = [int](($nextTickTicks - $nowTicks) / 10000)
            if ($ms -gt 0) { Start-Sleep -Milliseconds $ms }
            continue
        }

        $stamp = [DateTime]::Now.ToString("yyyy-MM-dd_HH-mm-ss", $Invariant)
        for ($i = 0; $i -lt $screens.Count; $i++) {
            $bounds = $screens[$i].Bounds
            $bmp = $null
            $graphics = $null
            $tmp = $null
            try {
                $bmp = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
                $graphics = [System.Drawing.Graphics]::FromImage($bmp)
                $graphics.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bmp.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
                $final = Join-Path $Directory ("{0}_mon{1}.png" -f $stamp, $i)
                $tmp = Join-Path $Directory (".{0}_mon{1}.{2}.tmp" -f $stamp, $i, [Guid]::NewGuid().ToString("N").Substring(0, 8))
                $bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
                if ([System.IO.File]::Exists($final)) { [System.IO.File]::Delete($final) }
                [System.IO.File]::Move($tmp, $final)
                $tmp = $null
            } catch {
                $lastError = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss", $Invariant) + " mon$i " + $_.Exception.Message
                if ($tmp -and [System.IO.File]::Exists($tmp)) {
                    try { [System.IO.File]::Delete($tmp) } catch { }
                }
            } finally {
                if ($graphics) { $graphics.Dispose() }
                if ($bmp) { $bmp.Dispose() }
            }
        }

        if ($lastError -ne $state.lastError) {
            $state.lastError = $lastError
            Write-WorkerState
        }

        $tick++
        try { Cleanup-OldFiles (Get-Date) } catch { }

        $nextTickTicks += $periodTicks
        $nowTicks = [DateTime]::Now.Ticks
        if ($nextTickTicks -le $nowTicks) {
            $missed = [int][Math]::Floor(($nowTicks - $nextTickTicks) / $periodTicks) + 1
            $nextTickTicks += $periodTicks * $missed
        }
    }
} finally {
    try {
        if ([System.IO.File]::Exists($statePath)) {
            $current = [System.IO.File]::ReadAllText($statePath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
            if ([int]$current.pid -eq $PID) {
                [System.IO.File]::Delete($statePath)
            }
        }
    } catch { }
    if ($mutexOwned) {
        try { $mutex.ReleaseMutex() } catch { }
    }
    try { $mutex.Dispose() } catch { }
}
