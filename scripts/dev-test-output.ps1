function Invoke-Logged {
    param([string]$Label, [string]$Executable, [string[]]$Arguments, [string]$LogFolder,
        [switch]$RequireTests, [switch]$AllowSkips, [string[]]$FilteredFiles)
    New-Item -ItemType Directory -Path $LogFolder -Force | Out-Null
    $logFile = Join-Path $LogFolder "$Label.log"
    $counts = @{}
    $fileOnly = 0
    $tapHeaders = 0
    $rootPlan = $null
    $rootResults = 0
    $malformed = $false
    $originalEncoding = [Console]::OutputEncoding
    $ErrorActionPreference = 'Continue'
    try {
        # Native Node processes emit UTF-8 even when Windows PowerShell uses an OEM code page.
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        & $Executable @Arguments 2>&1 | ForEach-Object {
            $line = $_.ToString()
            if ($script:fixturePassword) { $line = $line.Replace($script:fixturePassword, '[redacted]') }
            if ($line -match '(?:postgres(?:ql)?://|PGPASSWORD=|primary_conninfo)') { $line = '[redacted database connection detail]' }
            if ($RequireTests) {
                if ($line -ceq 'TAP version 13') { $tapHeaders++ }
                if ($line -cmatch '^1\.\.([0-9]+)$') { $rootPlan = $Matches[1] }
                if ($line -cmatch '^# (tests|pass|fail|skipped|cancelled|todo)\b(.*)$') {
                    $name = $Matches[1]
                    $value = $Matches[2]
                    $count = 0
                    if ($counts.ContainsKey($name) -or $value -cnotmatch '^ [0-9]+$' -or
                        ![int]::TryParse($value, [ref]$count)) {
                        $malformed = $true
                    } else {
                        $counts[$name] = $count
                    }
                }
                # A file with no matching tests is reported as a passing top-level TAP entry.
                # Node escapes the Windows path separators in the TAP name.
                if ($line -cmatch '^(not )?ok [1-9][0-9]* - (.+)$') {
                    $rootResults++
                    if ($FilteredFiles -and !$Matches[1] -and
                        $FilteredFiles -contains ($Matches[2] -replace '\\+', '/')) { $fileOnly++ }
                }
            }
            $line
        } | Set-Content -LiteralPath $logFile -Encoding UTF8 -ErrorAction Stop
        $exitCode = $LASTEXITCODE
    } finally {
        [Console]::OutputEncoding = $originalEncoding
    }

    $summary = if ($counts.Count -eq 6) {
        " tests=$($counts.tests) pass=$($counts.pass) fail=$($counts.fail) skip=$($counts.skipped) cancelled=$($counts.cancelled) todo=$($counts.todo)"
    } else { '' }
    if ($FilteredFiles) { $summary += " fileOnly=$fileOnly" }
    Write-Host "$Label exit=$exitCode$summary log=$logFile"
    if ($exitCode -ne 0) { throw "$Label failed. See $logFile." }
    if (!$RequireTests) { return }
    if ($tapHeaders -ne 1 -or $rootPlan -cne [string]$rootResults -or $counts.Count -ne 6 -or $malformed -or
        $counts.tests -ne ($counts.pass + $counts.fail + $counts.skipped + $counts.cancelled + $counts.todo)) {
        throw "$Label did not produce a complete, consistent TAP test summary. See $logFile."
    }
    if ($counts.pass -le $fileOnly -or $counts.fail -or $counts.cancelled -or ($counts.skipped -and !$AllowSkips)) {
        throw "$Label did not meet its test count or skip requirements. See $logFile."
    }
}
