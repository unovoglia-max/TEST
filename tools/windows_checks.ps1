# Checks of the installer that only Windows itself can make. The CI workflow runs them after
# tools/msi_install_check.mjs; they can be run by hand as well, in Windows PowerShell 5.1 or later
# (powershell -ExecutionPolicy Bypass -File tools\windows_checks.ps1 -Check ...). Plain ASCII, so
# that every PowerShell reads the file the same way.
#
#   -Check Shortcut       the shortcuts of an installed copy, read by the Windows shell; the desktop
#                         shortcut is opened once
#   -Check StandardUser   install and remove as a new local user who is not an administrator (an
#                         administrator has to run this, to create that user; the user is removed again)
#   -Check Defender       scan the files of dist/ with Microsoft Defender
#
# The outcome is printed as GitHub workflow commands (::notice / ::error). Exit code 1 if a check failed.
# Settings of the machine are changed only on a CI runner (GITHUB_ACTIONS=true), which is thrown away.
param(
  [Parameter(Mandatory)][ValidateSet('Shortcut', 'StandardUser', 'Defender')][string]$Check,
  [string]$Msi
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dist = Join-Path $root 'dist'
if (-not $Msi) { $Msi = (Get-ChildItem $dist -Filter '*.msi' | Select-Object -First 1).FullName }
$folderName = 'BPHE Designer'
$program = 'BPHE-Designer.html'
$onRunner = $env:GITHUB_ACTIONS -eq 'true'
$script:failed = $false

function Escape([string]$text) { $text -replace '%', '%25' -replace "`r", '%0D' -replace "`n", '%0A' }
function Note([string]$title, [string]$text) { Write-Output "::notice title=$title::$(Escape $text)" }
function Fail([string]$title, [string]$text) { $script:failed = $true; Write-Output "::error title=$title::$(Escape $text)" }

# ---- the shortcut, as Windows reads it ---------------------------------------------------------
function Test-Shortcut {
  $title = 'Desktop shortcut'
  $link = Join-Path ([Environment]::GetFolderPath('Desktop')) "$folderName.lnk"
  $menu = Join-Path ([Environment]::GetFolderPath('Programs')) "$folderName.lnk"
  $target = Join-Path $env:LOCALAPPDATA "Programs\$folderName\$program"
  $problems = @()
  $shell = New-Object -ComObject WScript.Shell
  foreach ($path in @($link, $menu)) {
    if (-not (Test-Path -LiteralPath $path)) { $problems += "$path does not exist"; continue }
    $s = $shell.CreateShortcut($path)
    if ($s.TargetPath -ne $target) { $problems += "$path points to '$($s.TargetPath)', not to '$target'" }
    if ($s.Arguments) { $problems += "$path has arguments: $($s.Arguments)" }
    if ($s.WorkingDirectory.TrimEnd('\') -ne (Split-Path $target -Parent)) { $problems += "$path starts in '$($s.WorkingDirectory)'" }
    $icon = ($s.IconLocation -split ',')[0]
    if (-not $icon -or -not (Test-Path -LiteralPath $icon)) { $problems += "$path names the icon '$($s.IconLocation)', which is not there" }
  }
  if (-not (Test-Path -LiteralPath $target)) { $problems += "$target does not exist" }
  if ($problems.Count) { Fail $title ($problems -join "`n"); return }

  # what the machine opens .html with, and whether opening the shortcut starts it (informational)
  $handler = 'unknown'
  try { $handler = (cmd /c 'assoc .html' 2>$null) -join ' ' } catch { }
  $choice = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.html\UserChoice' -ErrorAction SilentlyContinue).ProgId
  $started = 'not tried'
  try {
    Start-Process -FilePath $link
    $found = $null
    foreach ($i in 1..30) {
      Start-Sleep -Seconds 1
      $found = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$program*" -and $_.ProcessId -ne $PID }
      if ($found) { break }
    }
    if ($found) { $started = "started $((($found | Select-Object -ExpandProperty Name -Unique) -join ', ')) with the document" }
    else { $started = 'no program with the document on its command line appeared within 30 s' }
    if ($onRunner -and $found) { $found | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
  } catch { $started = "could not be opened: $($_.Exception.Message)" }
  Note $title "Both shortcuts, read by the Windows shell, point to $target with no arguments, start in its folder and name an icon that exists. Opening the desktop shortcut: $started. Handler of .html: $handler; choice of the user: $choice."
}

# ---- a user without administrator rights -------------------------------------------------------
function Test-StandardUser {
  $title = 'Standard user'
  $name = 'bphe-check'
  $work = Join-Path $env:PUBLIC 'bphe-check'
  $alphabet = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $password = (-join (1..24 | ForEach-Object { $alphabet | Get-Random })) + '!aB3'
  $secure = ConvertTo-SecureString $password -AsPlainText -Force
  $sid = $null
  try {
    if (Get-LocalUser -Name $name -ErrorAction SilentlyContinue) { Remove-LocalUser -Name $name }
    New-LocalUser -Name $name -Password $secure -AccountNeverExpires -PasswordNeverExpires -Description 'temporary user of an installer check' | Out-Null
    $sid = ([System.Security.Principal.NTAccount]"$env:COMPUTERNAME\$name").Translate([System.Security.Principal.SecurityIdentifier]).Value
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $name
    # a new local user belongs to no group but the one just given: say so if this machine does it differently
    $isAdmin = $false
    try { $isAdmin = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { "$($_.SID)" }) -contains $sid } catch { }
    if ($isAdmin) { Fail $title 'the test user is an administrator: the check would say nothing'; return }

    New-Item -ItemType Directory -Force -Path $work | Out-Null
    & icacls $work /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
    $package = Join-Path $work 'installer.msi'
    Copy-Item -LiteralPath $Msi -Destination $package
    $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $secure)
    $msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'
    $runAs = {
      param([string]$arguments)
      $p = Start-Process -FilePath $msiexec -ArgumentList $arguments -Credential $credential -LoadUserProfile -WorkingDirectory $work -PassThru
      $null = $p.Handle
      if (-not $p.WaitForExit(300000)) { try { $p.Kill() } catch { }; return 'did not end within five minutes' }
      return $p.ExitCode
    }

    $installLog = Join-Path $work 'install.log'
    $code = & $runAs "/i `"$package`" /qn /norestart /l*v `"$installLog`""
    $profilePath = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid" -ErrorAction SilentlyContinue).ProfileImagePath
    $logLines = @()
    if (Test-Path $installLog) { $logLines = @(Get-Content $installLog | Where-Object { $_ -match 'privileges|MSI_LUA|ALLUSERS|elevat|Return value 3' } | Select-Object -First 8) }
    if ($code -ne 0) { Fail $title "msiexec /i as a standard user ended with $code.`n$($logLines -join "`n")"; return }
    if (-not $profilePath) { Fail $title 'the profile of the test user was not found'; return }

    $folder = Join-Path $profilePath "AppData\Local\Programs\$folderName"
    $expected = @(
      (Join-Path $folder $program), (Join-Path $folder 'README.txt'),
      (Join-Path $profilePath "Desktop\$folderName.lnk"),
      (Join-Path $profilePath "AppData\Roaming\Microsoft\Windows\Start Menu\Programs\$folderName.lnk")
    )
    $missing = @($expected | Where-Object { -not (Test-Path -LiteralPath $_) })
    if ($missing.Count) { Fail $title "installed with exit code 0, but these are missing: $($missing -join '; ')"; return }
    $same = (Get-FileHash -LiteralPath (Join-Path $folder $program) -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath (Join-Path $dist 'bphe-designer.html') -Algorithm SHA256).Hash
    if (-not $same) { Fail $title 'the installed program is not the file of dist/'; return }
    $machineWide = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall') |
      ForEach-Object { Get-ChildItem $_ -ErrorAction SilentlyContinue } |
      Where-Object { ($_ | Get-ItemProperty -ErrorAction SilentlyContinue).DisplayName -eq $folderName }
    if ($machineWide) { Fail $title 'the product is registered for the whole machine'; return }

    $removeLog = Join-Path $work 'remove.log'
    $code = & $runAs "/x `"$package`" /qn /norestart /l*v `"$removeLog`""
    if ($code -ne 0) { Fail $title "msiexec /x as a standard user ended with $code"; return }
    $left = @($expected | Where-Object { Test-Path -LiteralPath $_ })
    if ($left.Count -or (Test-Path -LiteralPath $folder)) { Fail $title "after removal these are still there: $(($left + $folder) -join '; ')"; return }
    Note $title "A new local user who is not an administrator installed the package without a prompt (exit code 0): the program (same bytes as dist/), the read-me and both shortcuts were in that user's profile and nothing was registered for the machine; removal by the same user left nothing. Log: $($logLines -join ' | ')"
  } finally {
    try { if ($sid) { Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue | Remove-CimInstance -ErrorAction SilentlyContinue } } catch { }
    try { Remove-LocalUser -Name $name -ErrorAction SilentlyContinue } catch { }
    try { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue } catch { }
  }
}

# ---- Microsoft Defender ------------------------------------------------------------------------
function Test-Defender {
  $title = 'Microsoft Defender scan'
  $scanner = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
  if (-not (Test-Path $scanner) -or -not (Get-Command Get-MpComputerStatus -ErrorAction SilentlyContinue)) { Note $title 'Microsoft Defender is not on this machine: nothing was scanned.'; return }
  try { $status = Get-MpComputerStatus } catch { Note $title "Microsoft Defender does not answer ($($_.Exception.Message)): nothing was scanned."; return }
  $prepared = @()
  if ($onRunner) {
    # The runner image switches Defender off: its service is stopped, the drives are excluded and archives
    # are not opened. Without undoing that the scan would look at nothing.
    try {
      $service = Get-Service WinDefend -ErrorAction Stop
      $prepared += "service $($service.Status), start type $($service.StartType)"
      if ($service.Status -ne 'Running') {
        if ($service.StartType -eq 'Disabled') { Set-Service WinDefend -StartupType Manual -ErrorAction Stop }
        Start-Service WinDefend -ErrorAction Stop
        (Get-Service WinDefend).WaitForStatus('Running', '00:01:00')
        $prepared += 'service started'
      }
    } catch { $prepared += "service not started: $($_.Exception.Message)" }
    try {
      $excluded = @((Get-MpPreference).ExclusionPath | Where-Object { $_ })
      if ($excluded.Count) { Remove-MpPreference -ExclusionPath $excluded }
      Set-MpPreference -DisableArchiveScanning $false -DisableScriptScanning $false -DisableIOAVProtection $false
      $prepared += "exclusions removed ($($excluded.Count)), archives and scripts are scanned"
    } catch { $prepared += "settings not changed: $($_.Exception.Message)" }
    try { Update-MpSignature -ErrorAction Stop; $prepared += 'definitions updated' } catch { $prepared += "definitions not updated: $($_.Exception.Message)" }
    try { $status = Get-MpComputerStatus } catch { }
  }
  # what one run of the scanner says: 'threat', 'clean', or 'not run' with the reason
  $scan = {
    param([string]$path)
    $text = (& $scanner -Scan -ScanType 3 -File $path -DisableRemediation 2>&1 | ForEach-Object { "$_" }) -join ' '
    $verdict = 'not run'
    if ($text -match 'found no threats') { $verdict = 'clean' }
    elseif ($text -match 'found \d+ threats' -or $text -match 'Threat\s+:') { $verdict = 'threat' }
    return @{ verdict = $verdict; text = $text; code = $LASTEXITCODE }
  }
  $work = Join-Path ([IO.Path]::GetTempPath()) "bphe-scan-$PID"
  $files = Join-Path $work 'files'
  $control = Join-Path $work 'control'
  New-Item -ItemType Directory -Force -Path $files, $control | Out-Null
  try {
    # the control: the harmless test file every anti-virus product agrees to report. If the scan
    # does not report it, the scan of the real files says nothing. It is put together here so
    # that the repository never holds it.
    $controlFile = Join-Path $control 'control.txt'
    $testText = 'X5O!P%@AP[4\PZX54(P^)7CC)7}$' + 'EICAR-STANDARD-' + 'ANTIVIRUS-TEST-FILE!$H+H*'
    $controlSeen = $false
    $controlSaid = 'removed by real-time protection'
    try { [IO.File]::WriteAllText($controlFile, $testText) } catch { $controlSeen = $true }
    Start-Sleep -Seconds 3
    if (-not (Test-Path -LiteralPath $controlFile)) { $controlSeen = $true }   # real-time protection took it
    else {
      $c = & $scan $control
      $controlSeen = $c.verdict -eq 'threat'
      $controlSaid = "$($c.verdict), exit code $($c.code): $($c.text)"
    }
    Remove-Item -LiteralPath $controlFile -Force -ErrorAction SilentlyContinue

    $names = @(Get-ChildItem $dist -File | Where-Object { $_.Extension -in '.msi', '.zip', '.html' })
    $names | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $files }
    $f = & $scan $files
    $about = "engine $($status.AMEngineVersion), definitions $($status.AntivirusSignatureVersion) of $($status.AntivirusSignatureLastUpdated), real-time protection $($status.RealTimeProtectionEnabled); $($prepared -join '; ')"
    $list = ($names | ForEach-Object { $_.Name }) -join ', '
    if ($f.verdict -eq 'threat') {
      $threats = ''
      try { $threats = (Get-MpThreatDetection | Sort-Object InitialDetectionTime -Descending | Select-Object -First 5 | ForEach-Object { "$($_.Resources -join ',') -> threat id $($_.ThreatID)" }) -join '; ' } catch { }
      Fail $title "Microsoft Defender reports a threat in $list ($about). $($f.text) $threats"
    }
    elseif ($f.verdict -eq 'not run') { Note $title "NOT RUN: the scanner did not scan on this machine, so nothing is known about $list ($about). Scanner: exit code $($f.code): $($f.text)" }
    elseif (-not $controlSeen) { Note $title "NOT VALIDATED: the scanner found nothing in $list, but it did not report the standard test file either, so that means nothing ($about). Test file: $controlSaid" }
    else { Note $title "No threat found in $list; the standard test file was reported as a threat, so the scanner was looking ($about)." }
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}

try {
  switch ($Check) {
    'Shortcut' { Test-Shortcut }
    'StandardUser' { Test-StandardUser }
    'Defender' { Test-Defender }
  }
} catch {
  Fail "Windows check $Check" "the check did not finish: $($_.Exception.Message)`n$($_.ScriptStackTrace)"
}
if ($script:failed) { exit 1 }
