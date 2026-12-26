# Checks of the installer that only Windows itself can make. The CI workflow runs them after
# tools/msi_install_check.mjs; they can be run by hand as well, in Windows PowerShell 5.1 or later
# (powershell -ExecutionPolicy Bypass -File tools\windows_checks.ps1 -Check ...). Plain ASCII, so
# that every PowerShell reads the file the same way.
#
#   -Check Shortcut       the shortcuts of an installed copy, read by the Windows shell; the desktop
#                         shortcut is opened once
#   -Check StandardUser   install and remove as a new local user who is not an administrator (an
#                         administrator has to run this, to create that user; the user is removed again).
#                         With -Hangul the user gets a Korean name, so that the profile folder, and with
#                         it every path of the installation, has letters outside ASCII.
#   -Check Defender       scan the files of dist/ with Microsoft Defender
#
# The outcome is printed as GitHub workflow commands (::notice / ::error). Exit code 1 if a check failed.
# Settings of the machine are changed only on a CI runner (GITHUB_ACTIONS=true), which is thrown away.
param(
  [Parameter(Mandatory)][ValidateSet('Shortcut', 'StandardUser', 'Defender')][string]$Check,
  [string]$Msi,
  [switch]$Hangul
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
  # three Korean syllables, written as code points so that this file stays ASCII
  if ($Hangul) { $title = 'Standard user with a Korean name'; $name = -join ([char]0xD64D, [char]0xAE38, [char]0xB3D9) }
  $work = Join-Path $env:PUBLIC 'bphe-check'
  $alphabet = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $password = (-join (1..24 | ForEach-Object { $alphabet | Get-Random })) + '!aB3'
  $secure = ConvertTo-SecureString $password -AsPlainText -Force
  $sid = $null
  $policyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Installer'
  $policyBefore = $null
  $policyChanged = $false
  $policyNote = ''
  try {
    # Windows Server, unlike Windows 10 and 11, lets only administrators install packages that no
    # administrator has approved (policy DisableMSI, by default 1 on servers: error 1625). The runners
    # are servers, so the check sets the policy to what a desktop edition has; only on a CI runner.
    $os = Get-CimInstance Win32_OperatingSystem
    $isServer = $os.ProductType -ne 1
    $edition = "$($os.Caption) $($os.Version)"
    $policyBefore = (Get-ItemProperty $policyKey -Name DisableMSI -ErrorAction SilentlyContinue).DisableMSI
    if ($isServer -and $policyBefore -ne 0) {
      if (-not $onRunner) { Fail $title "$edition is a server edition: it refuses packages to users who are not administrators unless the policy DisableMSI is 0. This check changes that only on a CI runner."; return }
      New-Item -Path $policyKey -Force | Out-Null
      Set-ItemProperty -Path $policyKey -Name DisableMSI -Value 0 -Type DWord
      $policyChanged = $true
      # the installer service starts again when it is next needed, and then reads the policy anew
      try { Stop-Service msiserver -Force -ErrorAction SilentlyContinue } catch { }
      $policyNote = " $edition is a server edition, which by default refuses packages to users who are not administrators (error 1625); for this check its policy DisableMSI was set to 0, the behaviour of Windows 10 and 11."
    } elseif ($isServer) { $policyNote = " $edition is a server edition whose policy DisableMSI was 0 already." }
    else { $policyNote = " $edition is a desktop edition: no policy was changed." }

    if (Get-LocalUser -Name $name -ErrorAction SilentlyContinue) { Remove-LocalUser -Name $name }
    New-LocalUser -Name $name -Password $secure -AccountNeverExpires -PasswordNeverExpires -Description 'temporary user of an installer check' | Out-Null
    $sid = (Get-LocalUser -Name $name).SID.Value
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
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $runAs = {
      param([string]$file, [string]$arguments)
      $p = Start-Process -FilePath $file -ArgumentList $arguments -Credential $credential -LoadUserProfile -WorkingDirectory $work -PassThru
      $null = $p.Handle
      if (-not $p.WaitForExit(300000)) { try { $p.Kill() } catch { }; return 'did not end within five minutes' }
      return $p.ExitCode
    }
    # where Windows Installer keeps the product: under the user's identifier for one user, under S-1-5-18 for the machine
    $recorded = {
      param([string]$owner)
      $found = $false
      $products = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UserData\$owner\Products"
      foreach ($k in @(Get-ChildItem $products -ErrorAction SilentlyContinue)) {
        $p = Get-ItemProperty -LiteralPath (Join-Path $k.PSPath 'InstallProperties') -ErrorAction SilentlyContinue
        if ($p -and $p.DisplayName -eq $folderName) { $found = $true }
      }
      return $found
    }

    $installLog = Join-Path $work 'install.log'
    $code = & $runAs $msiexec "/i `"$package`" /qn /norestart /l*v `"$installLog`""
    $profilePath = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid" -ErrorAction SilentlyContinue).ProfileImagePath
    $logLines = @()
    if (Test-Path $installLog) { $logLines = @(Get-Content $installLog | Where-Object { $_ -match 'privileges|MSI_LUA|ALLUSERS|elevat|Return value 3|Rejecting|polic|1625|forbidden' } | Select-Object -First 10) }
    # without an installation, or without knowing where it went, there is nothing further to look at
    if ($code -ne 0) { Fail $title "msiexec /i as a standard user ended with $code.$policyNote`n$($logLines -join "`n")"; return }
    if (-not $profilePath) { Fail $title 'the profile of the test user was not found'; return }
    if ($Hangul -and $profilePath -notmatch '[^\x00-\x7f]') { Fail $title "the profile folder of the user has no letter outside ASCII ($profilePath): the check would say nothing about such paths"; return }

    # From here on every finding is collected, and the removal is tried whatever was found before.
    $problems = @()
    $folder = Join-Path $profilePath "AppData\Local\Programs\$folderName"
    $target = Join-Path $folder $program
    $links = @(
      (Join-Path $profilePath "Desktop\$folderName.lnk"),
      (Join-Path $profilePath "AppData\Roaming\Microsoft\Windows\Start Menu\Programs\$folderName.lnk")
    )
    $expected = @($target, (Join-Path $folder 'README.txt')) + $links
    $missing = @($expected | Where-Object { -not (Test-Path -LiteralPath $_) })
    if ($missing.Count) { $problems += "installed with exit code 0, but these are missing: $($missing -join '; ')" }
    elseif ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath (Join-Path $dist 'bphe-designer.html') -Algorithm SHA256).Hash) { $problems += 'the installed program is not the file of dist/' }

    # The shortcuts, read by the Windows shell for the user they belong to. Another account cannot
    # do that for them: asked from the account that runs this check, the shell answers with a path
    # in that account's own profile. So a helper runs as the test user and writes down what it gets.
    $resolver = Join-Path $work 'resolve.ps1'
    $resolved = Join-Path $work 'links.json'
    $helper = @'
$ErrorActionPreference = 'Stop'
$out = [ordered]@{ user = [Environment]::UserName; localAppData = $env:LOCALAPPDATA; links = @() }
$shell = New-Object -ComObject Shell.Application
foreach ($f in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  $e = [ordered]@{ folder = $f; found = $false; target = ''; arguments = ''; workingDirectory = ''; targetExists = $false; error = '' }
  try {
    $item = $shell.Namespace($f).ParseName('__NAME__.lnk')
    if ($item) {
      $link = $item.GetLink
      $e.found = $true
      $e.target = "$($link.Path)"
      $e.arguments = "$($link.Arguments)"
      $e.workingDirectory = "$($link.WorkingDirectory)"
      if ($e.target) { $e.targetExists = Test-Path -LiteralPath $e.target }
    }
  } catch { $e.error = $_.Exception.Message }
  $out.links += $e
}
[IO.File]::WriteAllText('__OUT__', ($out | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
'@
    Set-Content -LiteralPath $resolver -Encoding ASCII -Value $helper.Replace('__NAME__', $folderName).Replace('__OUT__', $resolved)
    $helperCode = & $runAs $powershell "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$resolver`""
    $read = $null
    if (Test-Path -LiteralPath $resolved) { try { $read = Get-Content -LiteralPath $resolved -Raw -Encoding UTF8 | ConvertFrom-Json } catch { } }
    $readAs = ''
    if (-not $read) { $problems += "the shortcuts could not be read as the test user (the helper ended with $helperCode)" }
    else {
      $readAs = "$($read.user)"
      if ("$($read.localAppData)".TrimEnd('\') -ne (Join-Path $profilePath 'AppData\Local')) { $problems += "the helper ran with LOCALAPPDATA '$($read.localAppData)', which is not in the profile $profilePath" }
      $seen = @($read.links)
      if ($seen.Count -ne 2) { $problems += "the helper reported $($seen.Count) shortcut folders, not 2" }
      foreach ($l in $seen) {
        $path = Join-Path "$($l.folder)" "$folderName.lnk"
        if ($links -notcontains $path) { $problems += "the shell names the folder '$($l.folder)' for the user, where this check did not look" }
        if (-not $l.found) { $problems += "$path was not found by the shell of the user. $($l.error)"; continue }
        if ("$($l.target)" -ne $target) { $problems += "$path leads to '$($l.target)', not to '$target'" }
        if ("$($l.arguments)") { $problems += "$path has arguments: $($l.arguments)" }
        if ("$($l.workingDirectory)".TrimEnd('\') -ne $folder) { $problems += "$path starts in '$($l.workingDirectory)'" }
        if (-not $l.targetExists) { $problems += "$path leads to a file that the user does not find" }
      }
    }
    # for the record: what the same files look like from the account that runs this check
    $fromHere = @()
    try {
      $wsh = New-Object -ComObject WScript.Shell
      foreach ($path in $links) { if (Test-Path -LiteralPath $path) { $fromHere += "'$($wsh.CreateShortcut($path).TargetPath)'" } }
    } catch { }
    $fromHereNote = ''
    if ($fromHere.Count) { $fromHereNote = " (Read from the account that ran the check instead, the same two files gave $(($fromHere | Select-Object -Unique) -join ' and '); that reading is not what their owner gets and was not judged.)" }

    $forUser = & $recorded $sid
    $forMachine = & $recorded 'S-1-5-18'
    if ($forMachine -or -not $forUser) { $problems += "Windows Installer keeps the product for the machine: $forMachine, for the user: $forUser (expected: not for the machine, for the user)" }

    $removeLog = Join-Path $work 'remove.log'
    $code = & $runAs $msiexec "/x `"$package`" /qn /norestart /l*v `"$removeLog`""
    if ($code -ne 0) { $problems += "msiexec /x as a standard user ended with $code" }
    else {
      $left = @($expected | Where-Object { Test-Path -LiteralPath $_ })
      if (Test-Path -LiteralPath $folder) { $left += $folder }
      if ($left.Count) { $problems += "after removal these are still there: $($left -join '; ')" }
      if (& $recorded $sid) { $problems += 'after removal Windows Installer still keeps the product for the user' }
    }
    if ($problems.Count) { Fail $title "$($problems -join "`n")`n$policyNote$fromHereNote"; return }
    $where = 'a profile folder with a plain name'
    if ($Hangul) { $where = "a profile folder whose name has $(@($profilePath.ToCharArray() | Where-Object { [int]$_ -gt 127 }).Count) Korean letters" }
    Note $title "A new local user who is not an administrator ($where) installed the package without a prompt (exit code 0): the program (same bytes as dist/), the read-me and both shortcuts were in that user's profile; the Windows shell, asked as that user (it answered for '$readAs'), resolved both shortcuts to the program there, with no arguments, starting in its folder; Windows Installer kept the product for that user and not for the machine; removal as the same user (exit code 0) left nothing.$policyNote$fromHereNote"
  } finally {
    try { if ($sid) { Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue | Remove-CimInstance -ErrorAction SilentlyContinue } } catch { }
    try { Remove-LocalUser -Name $name -ErrorAction SilentlyContinue } catch { }
    try { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    if ($policyChanged) {
      try {
        if ($null -eq $policyBefore) { Remove-ItemProperty -Path $policyKey -Name DisableMSI -ErrorAction SilentlyContinue }
        else { Set-ItemProperty -Path $policyKey -Name DisableMSI -Value $policyBefore -Type DWord }
      } catch { }
    }
  }
}

# ---- Microsoft Defender ------------------------------------------------------------------------
function Test-Defender {
  $title = 'Microsoft Defender scan'
  $scanner = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
  if (-not (Test-Path $scanner) -or -not (Get-Command Get-MpComputerStatus -ErrorAction SilentlyContinue)) { Note $title 'NOT RUN: Microsoft Defender is not on this machine, so nothing was scanned.'; return }
  $status = $null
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
  }
  # the engine needs a moment after its service started
  $statusError = ''
  foreach ($i in 1..12) {
    try { $status = Get-MpComputerStatus -ErrorAction Stop; $statusError = '' } catch { $status = $null; $statusError = $_.Exception.Message }
    if ($status -and "$($status.AMEngineVersion)" -notmatch '^0\.0\.0') { break }
    if (-not $onRunner) { break }
    Start-Sleep -Seconds 10
  }
  if (-not $status) {
    $switchedOff = ''
    try { $switchedOff = "; policy DisableAntiSpyware: $((Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows Defender' -ErrorAction SilentlyContinue).DisableAntiSpyware)" } catch { }
    Note $title "NOT RUN: Microsoft Defender does not answer on this machine ($statusError), so nothing was scanned ($($prepared -join '; ')$switchedOff)."
    return
  }
  # what one run of the scanner says: 'threat', 'clean', or 'not run' with the reason
  $scan = {
    param([string]$path)
    # Windows PowerShell turns what a program writes to its error stream into errors; they must not end the check
    $ErrorActionPreference = 'Continue'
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
