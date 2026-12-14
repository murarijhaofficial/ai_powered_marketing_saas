[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('Init', 'Verify', 'Start', 'Status', 'Stop', 'Focused', 'Full', 'Snapshot')]
    [string]$Action,
    [switch]$Standby,
    [string[]]$LintPath,
    [string]$Package,
    [string[]]$TestFile,
    [string]$TestName,
    [string]$MigrationBaseline = 'HEAD'
)

$ErrorActionPreference = 'Stop'
$repo = (Get-Location).ProviderPath
$helper = Join-Path $repo 'scripts/dev-tools.mjs'
if (!(Test-Path -LiteralPath $helper -PathType Leaf)) { throw 'Run from the repository root.' }

# Choose a persistent parent when the preferred U: directories are unavailable.
$parent = if ($env:MARKETING_DEV_HOME) { $env:MARKETING_DEV_HOME } else { 'U:\' }
if ($parent -notmatch '^[A-Za-z]:[\\/]' -or $parent -match '[%"''\r\n]') {
    throw 'MARKETING_DEV_HOME must be an absolute Windows drive path without percent signs or quotes.'
}
$parent = (Resolve-Path -LiteralPath $parent).ProviderPath
$tools = Join-Path $parent 'marketing-saas-tools'
$testRoot = Join-Path $parent 'marketing-saas-test-env'
$backups = Join-Path $parent 'marketing-saas-backups'
foreach ($root in $tools, $testRoot, $backups) {
    if ($root -eq $repo -or $root.StartsWith($repo.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Persistent tools, data and backups must be outside the checkout.'
    }
    $ancestor = $root
    while ($ancestor) {
        $item = Get-Item -LiteralPath $ancestor -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Persistent paths must not traverse a reparse point: $ancestor"
        }
        $ancestor = Split-Path -Path $ancestor -Parent
    }
}

$node = Join-Path $tools 'node/package/bin/node.exe'
$pnpm = Join-Path $tools 'pnpm/pnpm.cmd'
$pgBin = Join-Path $tools 'postgresql/package/native/bin'
$postgres = Join-Path $pgBin 'postgres.exe'
$pgCtl = Join-Path $pgBin 'pg_ctl.exe'
$initDb = Join-Path $pgBin 'initdb.exe'
$primary = Join-Path $testRoot 'primary'
$replica = Join-Path $testRoot 'standby'
$logs = Join-Path $testRoot 'logs'
$passwordFile = Join-Path $testRoot 'admin-password'
$replicationPassFile = Join-Path $testRoot 'replication-pgpass'
$marker = Join-Path $testRoot 'marketing-disposable-v1'
$primaryPort = 55481
$standbyPort = 55482

function Invoke-Logged {
    param([string]$Label, [string]$Executable, [string[]]$Arguments, [string]$LogFolder,
        [switch]$RequireTests, [switch]$AllowSkips, [string[]]$FilteredFiles)
    New-Item -ItemType Directory -Path $LogFolder -Force | Out-Null
    $logFile = Join-Path $LogFolder "$Label.log"
    $counts = @{ tests = 0; pass = 0; fail = 0; skipped = 0; cancelled = 0; fileOnly = 0 }
    $ErrorActionPreference = 'Continue'
    & $Executable @Arguments 2>&1 | ForEach-Object {
        $line = $_.ToString()
        if ($script:fixturePassword) { $line = $line.Replace($script:fixturePassword, '[redacted]') }
        if ($line -match '(?:postgres(?:ql)?://|PGPASSWORD=|primary_conninfo)') { $line = '[redacted database connection detail]' }
        if ($line -match '^(?:#|\u2139)\s+(tests|pass|fail|skipped|cancelled)\s+(\d+)\s*$') {
            $counts[$Matches[1]] += [int]$Matches[2]
        }
        # Node reports a successful file entry when a name pattern matches no test in that file.
        if ($FilteredFiles -and $line -match '^\u2714 (.+) \([0-9.]+ms\)$' -and
            $FilteredFiles -contains $Matches[1].Replace('\', '/')) { $counts.fileOnly++ }
        $line
    } | Set-Content -LiteralPath $logFile -Encoding UTF8 -ErrorAction Stop
    $exitCode = $LASTEXITCODE
    $seenTests = $counts.tests -gt 0
    $summary = if ($seenTests) { " tests=$($counts.tests) pass=$($counts.pass) fail=$($counts.fail) skip=$($counts.skipped) cancelled=$($counts.cancelled)" } else { '' }
    if ($FilteredFiles) { $summary += " fileOnly=$($counts.fileOnly)" }
    Write-Host "$Label exit=$exitCode$summary log=$logFile"
    if ($exitCode -ne 0) { throw "$Label failed. See $logFile." }
    if ($RequireTests -and (!$seenTests -or $counts.pass -le $counts.fileOnly -or $counts.cancelled -or $counts.fail -or
        ($counts.skipped -and !$AllowSkips))) {
        throw "$Label did not meet its test count or skip requirements. See $logFile."
    }
}

function Test-Toolchain {
    foreach ($file in $node, $pnpm, $postgres, $pgCtl, $initDb) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing pinned tool: $file. Run Init." }
    }
    $nodeVersion = & $node --version
    $pnpmVersion = & $pnpm --version
    $pgVersion = & $postgres --version
    if ($nodeVersion -ne 'v24.23.0' -or $pnpmVersion -ne '11.7.0' -or $pgVersion -notmatch '\b17\.12$') {
        throw 'Pinned executable version mismatch. Inspect the persistent tool directories.'
    }
    Write-Host "Node $nodeVersion, pnpm $pnpmVersion, $pgVersion"
    & $node $helper dependencies
    if ($LASTEXITCODE -ne 0) { throw 'Dependency check failed.' }
}

function Open-TestRoot {
    param([switch]$Create)
    if (!(Test-Path -LiteralPath $testRoot)) {
        if (!$Create) { return $false }
        New-Item -ItemType Directory -Path $testRoot | Out-Null
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $acl.SetOwner($identity)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(
            $identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
        Set-Acl -LiteralPath $testRoot -AclObject $acl
        $secret = [byte[]]::new(32)
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $random.GetBytes($secret) } finally { $random.Dispose() }
        $password = [BitConverter]::ToString($secret).Replace('-', '').ToLowerInvariant()
        Set-Content -LiteralPath $passwordFile -Value $password -Encoding ASCII
        Set-Content -LiteralPath $replicationPassFile -Value "127.0.0.1:${primaryPort}:replication:postgres:$password" -Encoding ASCII
        New-Item -ItemType File -Path $marker | Out-Null
    }
    foreach ($path in $marker, $passwordFile, $replicationPassFile, $primary, $replica, $logs) {
        $entry = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        if ($entry -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Refusing reparse point $path." }
    }
    if (!(Test-Path -LiteralPath $marker -PathType Leaf) -or !(Test-Path -LiteralPath $passwordFile -PathType Leaf)) {
        throw "Unrecognized test directory $testRoot. Select a new persistent parent."
    }
    $script:fixturePassword = (Get-Content -LiteralPath $passwordFile -Raw).Trim()
    if ($script:fixturePassword -notmatch '^[a-f0-9]{64}$') { throw 'Invalid disposable database password file.' }
    $env:MARKETING_TEST_PASSWORD_FILE = $passwordFile
    return $true
}

function Lock-TestRoot {
    $lockFile = Join-Path $testRoot 'workflow.lock'
    $item = Get-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Database workflow lock cannot be a reparse point.' }
    try { [IO.File]::Open($lockFile, 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw "Unable to lock $testRoot. Check for another running development command. $($_.Exception.Message)" }
}

function Test-ClusterRunning([string]$Directory) {
    if (!(Test-Path -LiteralPath (Join-Path $Directory 'PG_VERSION') -PathType Leaf)) {
        if (Test-Path -LiteralPath $Directory) { throw "Incomplete PostgreSQL directory $Directory. Preserve it and use a fresh test root." }
        return $false
    }
    $pidFile = Join-Path $Directory 'postmaster.pid'
    if (!(Test-Path -LiteralPath $pidFile)) { return $false }
    $lines = Get-Content -LiteralPath $pidFile
    $postmasterId = 0
    if ($lines.Count -lt 2 -or ![int]::TryParse($lines[0], [ref]$postmasterId) -or $postmasterId -le 0 -or
        [IO.Path]::GetFullPath($lines[1]) -ne [IO.Path]::GetFullPath($Directory)) {
        throw "Invalid PostgreSQL PID file in $Directory. Inspect it before proceeding."
    }
    $process = Get-Process -Id $postmasterId -ErrorAction SilentlyContinue
    if (!$process) { return $false }
    if ($process.Path -ne $postgres) { throw "PID from $Directory belongs to a different executable." }
    $record = Get-CimInstance Win32_Process -Filter "ProcessId=$postmasterId"
    if (!$record.CommandLine -or !$record.CommandLine.Contains('-D "' + $Directory + '"')) {
        throw "Unable to verify that the running PostgreSQL process owns $Directory."
    }
    return $true
}

function Confirm-Database([string]$Role, [switch]$Streaming, [switch]$Wait) {
    $directory, $port = if ($Role -eq 'primary') { $primary, $primaryPort } else { $replica, $standbyPort }
    $require = if ($Streaming) { 'required' } else { 'optional' }
    $attempts = if ($Wait) { 30 } else { 1 }
    for ($i = 0; $i -lt $attempts; $i++) {
        $ErrorActionPreference = 'Continue'
        $detail = & $node $helper database-health $directory $port $Role $require 2>&1
        if ($LASTEXITCODE -eq 0) {
            Write-Host "$Role healthy on 127.0.0.1:$port$(if ($Streaming) { ' (streaming)' })"
            return
        }
        if ($Wait) { Start-Sleep -Seconds 1 }
    }
    throw "Disposable PostgreSQL $Role did not pass health verification ($detail). See $logs."
}

function Start-Cluster([string]$Role) {
    $directory, $port = if ($Role -eq 'primary') { $primary, $primaryPort } else { $replica, $standbyPort }
    if (Test-ClusterRunning $directory) { Confirm-Database $Role; return }
    $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    if ($listener) { throw "Disposable PostgreSQL port $port is already in use." }
    $autoConfig = Join-Path $directory 'postgresql.auto.conf'
    if (Select-String -LiteralPath $autoConfig -Pattern '^\s*[^#\s]' -Quiet) {
        throw "Unexpected PostgreSQL automatic settings in $directory. Inspect the configuration before starting."
    }
    if ((Test-Path -LiteralPath (Join-Path $directory 'recovery.signal')) -or
        ($Role -eq 'primary' -and (Test-Path -LiteralPath (Join-Path $directory 'standby.signal')))) {
        throw "Unexpected recovery configuration in $directory."
    }
    $config = Join-Path $testRoot "$Role.conf"
    $settings = @("listen_addresses = '127.0.0.1'", "port = $port", 'wal_level = replica', 'wal_keep_size = 256MB',
        'log_min_error_statement = panic', 'log_parameter_max_length_on_error = 0')
    if ($Role -eq 'standby') {
        if (!(Test-Path -LiteralPath (Join-Path $replica 'standby.signal') -PathType Leaf)) { throw 'Standby signal is missing.' }
        $passPath = $replicationPassFile.Replace('\', '/')
        $settings += "primary_conninfo = 'host=127.0.0.1 port=$primaryPort user=postgres application_name=marketing_dev_standby passfile=''$passPath'''"
    }
    Set-Content -LiteralPath $config -Value $settings -Encoding ASCII
    $suffix = [Guid]::NewGuid().ToString('N')
    # Direct launch avoids the Windows pg_ctl restricted-token error. pg_ctl still handles shutdown.
    Start-Process -FilePath $postgres -ArgumentList "-D `"$directory`" -c `"config_file=$config`"" -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $logs "$Role-$suffix.stdout.log") `
        -RedirectStandardError (Join-Path $logs "$Role-$suffix.stderr.log")
    Confirm-Database $Role -Wait
}

function Stop-Cluster([string]$Role) {
    $directory = if ($Role -eq 'primary') { $primary } else { $replica }
    if (!(Test-ClusterRunning $directory)) { Write-Host "$Role stopped"; return }
    Invoke-Logged "$Role-stop-$([Guid]::NewGuid().ToString('N'))" $pgCtl @('-D', $directory, 'stop', '-m', 'fast', '-w', '-t', '60') $logs
    if (Test-ClusterRunning $directory) { throw "$Role still running." }
    Write-Host "$Role stopped"
}

function Start-Database {
    if (!(Test-Path -LiteralPath $primary)) {
        Invoke-Logged 'initdb' $initDb @('-D', $primary, '-U', 'postgres', '--encoding=UTF8', '--locale=C',
            '--auth=scram-sha-256', "--pwfile=$passwordFile") $logs
    }
    if ($Standby -and !(Test-Path -LiteralPath $replica)) {
        Stop-Cluster primary
        & $node $helper seed-standby $primary $replica
        if ($LASTEXITCODE -ne 0) { throw 'Standby seed failed. Preserve the directories for diagnosis.' }
        New-Item -ItemType File -Path (Join-Path $replica 'standby.signal') | Out-Null
    }
    Start-Cluster primary
    if ($Standby) {
        Start-Cluster standby
        Confirm-Database standby -Streaming -Wait
        Confirm-Database primary -Streaming
    }
}

function Set-TestDatabaseUrls {
    param([switch]$RequireStandby)
    if (!(Test-ClusterRunning $primary)) { throw 'Start the disposable primary first.' }
    Confirm-Database primary -Streaming:$RequireStandby
    if ($RequireStandby) {
        if (!(Test-ClusterRunning $replica)) { throw 'Start the physical standby first.' }
        Confirm-Database standby -Streaming
        $env:TEST_DATABASE_REPLICA_URL = "postgresql://postgres:${script:fixturePassword}@127.0.0.1:$standbyPort/postgres"
    }
    $env:TEST_DATABASE_URL = "postgresql://postgres:${script:fixturePassword}@127.0.0.1:$primaryPort/postgres"
}

function Invoke-Verification {
    if ($Package -and $Package -notmatch '^@marketing/[a-z][a-z0-9-]*$') { throw 'Specify a workspace package name such as @marketing/contracts.' }
    $files = @()
    foreach ($path in @($LintPath) + @($TestFile)) {
        if (!$path) { continue }
        if ($path -match '^[-/\\]|:|(?:^|[/\\])\.\.(?:[/\\]|$)' -or !(Test-Path -LiteralPath $path)) {
            throw "Expected a repository-relative path: $path"
        }
    }
    foreach ($path in $TestFile) {
        $file = $path.Replace('\', '/')
        if ($file -notmatch '^tests/(unit|integration|postgres)/[a-zA-Z0-9_.-]+\.test\.mjs$') { throw "Unsupported test path: $path" }
        $files += $file
    }
    if ($Action -eq 'Focused' -and !$Package -and !$LintPath -and !$files) { throw 'Select a lint path, workspace package or test file for Focused.' }

    # Next build reads app-local dotenv files. Keep local credentials outside the acceptance entry point.
    if ($Action -eq 'Full' -and (Get-ChildItem -LiteralPath (Join-Path $repo 'apps/web') -Force -File |
            Where-Object Name -in '.env', '.env.local', '.env.production', '.env.production.local')) {
        throw 'Full acceptance requires a checkout with no Next.js production dotenv overrides.'
    }
    $run = Join-Path $logs ("{0}-{1}" -f $Action.ToLowerInvariant(), ([Guid]::NewGuid().ToString('N')))
    if ($Action -eq 'Full') {
        New-Item -ItemType Directory -Path $run -Force | Out-Null
        Set-TestDatabaseUrls -RequireStandby
        Remove-Item Env:TEST_DATABASE_URL, Env:TEST_DATABASE_REPLICA_URL
        & $node $helper migrations $MigrationBaseline (Join-Path $run 'migration-sha256.json')
        if ($LASTEXITCODE -ne 0) { throw 'Migration integrity check failed.' }
        Invoke-Logged lint $pnpm @('run', 'lint') $run
        Invoke-Logged typecheck $pnpm @('run', 'typecheck') $run
        Invoke-Logged unit $pnpm @('run', 'test:unit') $run -RequireTests
        Invoke-Logged integration $pnpm @('run', 'test:integration') $run -RequireTests
        Set-TestDatabaseUrls -RequireStandby
        try { Invoke-Logged postgres $node @('--test', '--test-concurrency=1', 'tests/postgres/*.test.mjs') $run -RequireTests }
        finally { Remove-Item Env:TEST_DATABASE_URL, Env:TEST_DATABASE_REPLICA_URL -ErrorAction SilentlyContinue }
        Invoke-Logged build $pnpm @('run', 'build') $run
        Invoke-Logged smoke $pnpm @('run', 'test:smoke') $run -RequireTests
        return
    }
    if ($LintPath) { Invoke-Logged lint $pnpm (@('exec', 'eslint', '--max-warnings', '0', '--') + $LintPath) $run }
    if ($files -like 'tests/integration/*' -or $files -like 'tests/postgres/*') {
        Invoke-Logged build-services $pnpm @('--filter', '@marketing/api...', '--filter', '@marketing/worker...', 'build') $run
    } elseif ($files -or $Package) {
        Invoke-Logged build-packages $pnpm @('run', 'build:packages') $run
    }
    if ($Package) { Invoke-Logged typecheck $pnpm @('--filter', $Package, '--fail-if-no-match', 'typecheck') $run }
    $testOptions = @('--test', '--test-concurrency=1', '--test-reporter=spec')
    if ($TestName) { $testOptions += @('--test-name-pattern', $TestName) }
    foreach ($kind in 'unit', 'integration', 'postgres') {
        $selected = @($files -like "tests/$kind/*")
        if (!$selected.Count) { continue }
        if ($kind -eq 'postgres') { Set-TestDatabaseUrls -RequireStandby:$Standby }
        $filteredFiles = if ($TestName) { $selected }
        Invoke-Logged $kind $node ($testOptions + $selected) $run -RequireTests `
            -AllowSkips:($kind -eq 'postgres' -and !$Standby) -FilteredFiles $filteredFiles
    }
}

# Isolate subprocesses from application and libpq settings in the invoking shell.
$savedEnvironment = @{}
$isolated = '^(?:PG|DB_|DATABASE_URL|TEST_DATABASE_|WORKER_|SHARD_|PROVIDER_|WEBHOOK_|API_ORIGIN$|NODE_OPTIONS$|NODE_PATH$|NODE_ENV$|MARKETING_TEST_PASSWORD_FILE$|COREPACK_ENABLE_NETWORK$|NEXT_TELEMETRY_DISABLED$|PNPM_CONFIG_|NPM_CONFIG_OFFLINE$|PATH$)'
foreach ($entry in Get-ChildItem Env: | Where-Object Name -match $isolated) {
    $savedEnvironment[$entry.Name] = $entry.Value
    if ($entry.Name -ne 'PATH') { Remove-Item -LiteralPath ('Env:' + $entry.Name) }
}
$script:fixturePassword = $null
$workflowLock = $null
try {
    $env:PATH = "$(Split-Path -Parent $node);$(Split-Path -Parent $pnpm);$env:PATH"
    $env:pnpm_config_verify_deps_before_run = 'warn'
    $env:npm_config_offline = 'true'
    $env:COREPACK_ENABLE_NETWORK = '0'
    $env:NEXT_TELEMETRY_DISABLED = '1'
    if ($Action -eq 'Init') {
        if (!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $pnpm) -or !(Test-Path -LiteralPath $postgres)) {
            $npm = (Get-Command npm.cmd -CommandType Application).Source
            $hostNode = Join-Path (Split-Path -Parent $npm) 'node.exe'
            $npmModules = Join-Path (Split-Path -Parent $npm) 'node_modules/npm/node_modules'
            $cacheDirectory = & $npm config get cache
            if ($LASTEXITCODE -ne 0) { throw 'Unable to locate the existing npm cache.' }
            & $hostNode $helper provision $tools $npmModules $cacheDirectory
            if ($LASTEXITCODE -ne 0) { throw 'Offline tool provisioning failed.' }
        }
        Test-Toolchain
    } elseif ($Action -eq 'Stop' -or $Action -eq 'Status') {
        if (!(Open-TestRoot)) { Write-Host 'Disposable PostgreSQL is uninitialized and stopped.'; return }
        $workflowLock = Lock-TestRoot
        $stopErrors = @()
        foreach ($role in 'standby', 'primary') {
            if ($Action -eq 'Stop') {
                try { Stop-Cluster $role } catch { $stopErrors += $_.Exception.Message }
                continue
            }
            $directory = if ($role -eq 'primary') { $primary } else { $replica }
            if (Test-ClusterRunning $directory) { Confirm-Database $role -Streaming:$Standby } else { Write-Host "$role stopped" }
        }
        if ($stopErrors.Count) { throw ($stopErrors -join ' ') }
    } else {
        Test-Toolchain
        if ($Action -in 'Start', 'Focused', 'Full') {
            [void](Open-TestRoot -Create)
            $workflowLock = Lock-TestRoot
        }
        switch ($Action) {
            'Verify' { }
            'Start' { Start-Database }
            'Snapshot' {
                New-Item -ItemType Directory -Path $backups -Force | Out-Null
                & $node $helper snapshot $backups
                if ($LASTEXITCODE -ne 0) { throw 'Recovery snapshot failed.' }
            }
            default { Invoke-Verification }
        }
    }
} finally {
    if ($workflowLock) { $workflowLock.Dispose() }
    $script:fixturePassword = $null
    foreach ($entry in Get-ChildItem Env: | Where-Object Name -match $isolated) { Remove-Item -LiteralPath ('Env:' + $entry.Name) }
    foreach ($entry in $savedEnvironment.GetEnumerator()) { Set-Item -LiteralPath ('Env:' + $entry.Key) -Value $entry.Value }
}
