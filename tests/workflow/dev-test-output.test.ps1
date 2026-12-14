param(
    [Parameter(Mandatory)][string]$Node,
    [Parameter(Mandatory)][string]$LogFolder
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../scripts/dev-test-output.ps1')
$script:fixturePassword = $null
$Node = (Resolve-Path -LiteralPath $Node).ProviderPath
$run = Join-Path ([IO.Path]::GetFullPath($LogFolder)) ('reporter-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $run 'fixtures') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $run 'fixtures/match.test.mjs') -Encoding UTF8 -Value @'
import { test } from "node:test";
test("capability \u00e9", () => {});
'@
Set-Content -LiteralPath (Join-Path $run 'fixtures/other.test.mjs') -Encoding UTF8 -Value @'
import { test } from "node:test";
test("other", () => {});
'@
Set-Content -LiteralPath (Join-Path $run 'fixtures/nested.test.mjs') -Encoding UTF8 -Value @'
import { test } from "node:test";
test("parent", async (t) => {
  await t.test("child", () => {});
});
'@
Set-Content -LiteralPath (Join-Path $run 'fixtures/report.mjs') -Encoding UTF8 -Value @'
const kind = process.argv[2];
if (kind === "no-output") process.exit(0);
const counts = { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
const outcome = {
  failed: "fail",
  cancelled: "cancelled",
  skipped: "skipped",
};
if (outcome[kind]) {
  counts.pass--;
  counts[outcome[kind]]++;
}
if (kind === "empty") counts.tests = counts.pass = 0;
if (kind === "missing") delete counts.fail;
if (kind === "malformed") counts.fail = "unknown";
if (kind === "inconsistent") counts.tests++;
console.log("TAP version 13");
if (kind !== "empty") {
  console.log("ok 1 - fixture");
  console.log(outcome[kind] === "skipped" ? "ok 2 - fixture # SKIP" :
    outcome[kind] ? "not ok 2 - fixture" : "ok 2 - fixture");
}
if (kind !== "no-plan") console.log(kind === "empty" ? "1..0" : "1..2");
for (const [name, count] of Object.entries(counts)) console.log("#", name, count);
if (kind === "duplicate") console.log("# fail 0");
if (kind === "nonzero") process.exitCode = 1;
'@

function Assert-Report {
    param([string]$Label, [string[]]$NodeArguments, [string]$Expected,
        [string[]]$FilteredFiles, [switch]$AllowSkips, [switch]$Reject)
    $options = @{
        Label = $Label; Executable = $Node; Arguments = $NodeArguments; LogFolder = $run
        RequireTests = $true; FilteredFiles = $FilteredFiles; AllowSkips = $AllowSkips
    }
    $summary = $null
    $failure = $null
    try { $summary = Invoke-Logged @options 6>&1 | Out-String }
    catch { $failure = $_.Exception.Message }
    if ([Console]::OutputEncoding.CodePage -ne 437) {
        throw "$Label did not restore the caller's OEM output encoding."
    }
    if ($Reject) {
        if (!$failure -or !$failure.Contains($Expected)) { throw "$Label returned an unexpected error: $failure" }
    } elseif ($failure -or !$summary.Contains($Expected)) {
        throw "$Label did not produce its expected summary: $failure $summary"
    }
    Write-Output "PASS $Label"
}

$previousEncoding = [Console]::OutputEncoding
Push-Location -LiteralPath $run
try {
    [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437)
    $filter = @('--test', '--test-reporter=tap', '--test-name-pattern', 'capability')
    $match = 'fixtures/match.test.mjs'
    $other = 'fixtures/other.test.mjs'
    $countRejection = 'did not meet its test count or skip requirements'
    $malformedRejection = 'did not produce a complete, consistent TAP test summary'
    Assert-Report named ($filter + $match) 'tests=1 pass=1 fail=0 skip=0 cancelled=0 todo=0 fileOnly=0' -FilteredFiles $match
    $namedLog = Get-Content -LiteralPath 'named.log' -Encoding UTF8 -Raw
    if (!$namedLog.Contains(('capability ' + [char]0x00e9))) { throw 'UTF-8 test name was corrupted under code page 437.' }
    Write-Output 'PASS UTF-8 output'
    Assert-Report mixed ($filter + $match + $other) 'tests=2 pass=2 fail=0 skip=0 cancelled=0 todo=0 fileOnly=1' -FilteredFiles @($match, $other)
    Assert-Report nested @('--test', '--test-reporter=tap', 'fixtures/nested.test.mjs') 'tests=2 pass=2 fail=0 skip=0 cancelled=0 todo=0'
    Assert-Report file-only ($filter + $other) $countRejection -FilteredFiles $other -Reject
    foreach ($case in 'failed', 'cancelled', 'skipped', 'empty') {
        Assert-Report $case @('fixtures/report.mjs', $case) $countRejection -Reject
    }
    Assert-Report skips-allowed @('fixtures/report.mjs', 'skipped') 'tests=2 pass=1 fail=0 skip=1 cancelled=0 todo=0' -AllowSkips
    foreach ($case in 'missing', 'malformed', 'duplicate', 'inconsistent', 'no-plan', 'no-output') {
        Assert-Report $case @('fixtures/report.mjs', $case) $malformedRejection -Reject
    }
    Assert-Report nonzero @('fixtures/report.mjs', 'nonzero') 'nonzero failed' -Reject
} finally {
    [Console]::OutputEncoding = $previousEncoding
    Pop-Location
}
Write-Output "Reporter regression logs: $run"
