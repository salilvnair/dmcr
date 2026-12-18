# Tests for deploy --only <id,id> and "environments" on a project or a release (releases.json: test only) in dmcr.ps1.
# Same scenarios as only.sh. Uses databases and a work folder of its own, named per run, and removes nothing.
$ErrorActionPreference = 'Continue'
$here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$script = Join-Path (Split-Path -Parent $here) 'dmcr.ps1'
$run    = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$work   = Join-Path $env:TEMP "dmcr-runner-only-$run"
$changes = Join-Path $work 'changes'
New-Item -ItemType Directory -Force $changes | Out-Null
$base = 'postgresql://postgres:dmcrtest@localhost:5432'
$st   = "$base/only_st_$run"; $prod = "$base/only_prod_$run"
Remove-Item Env:DMCR_CONN, Env:DMCR_PROMOTE_FROM_CONN -ErrorAction SilentlyContinue
$env:DMCR_PSQL = Join-Path $here 'psql-shim.ps1'; $env:DMCR_BASE_DIR = $work
$env:DMCR_DANGER_RULES = Join-Path $work 'dmcr_danger.json'; $env:DMCR_ACTOR = 'tester'
$cfg = Join-Path $work 'dmcr.cfg'
"[dmcr]`nenv = test`nchanges_dir = changes`nlock_timeout = 5s`nstatement_timeout = 1min`n`n[test]`nconn = $st`n`n[prod]`nconn = $prod`npromote_from = test`nout_of_order = block" | Set-Content -Encoding ASCII $cfg
'{"deployOnlyPatterns":[],"alwaysPatterns":[],"deleteWithoutWhereEnabled":true,"updateWithoutWhereEnabled":false}' | Set-Content -Encoding ASCII $env:DMCR_DANGER_RULES
$script:pass = 0; $script:fail = 0
function Q($conn, [string]$sql) { (docker exec -i $env:DMCR_TEST_PG psql $conn -X -t -A -c $sql | Out-String).Trim() }
function Ok($got, $want, $label) { if ("$got" -eq "$want") { "  PASS  $label"; $script:pass++ } else { "  FAIL  $label  (got '$got', want '$want')"; $script:fail++ } }
function Run([string[]]$a) { $script:last = & powershell -NoProfile -ExecutionPolicy Bypass -File $script -c $cfg @a 2>&1 | ForEach-Object { "$_" }; return $LASTEXITCODE }
function Has([string]$text) { [bool](@($script:last | Where-Object { $_ -like "*$text*" }).Count) }
function J {
    $lines = @($script:last); $start = -1; $end = -1
    for ($i = 0; $i -lt $lines.Count; $i++) { if ($start -lt 0 -and $lines[$i] -match '^\s*[\[{]') { $start = $i }; if ($lines[$i] -match '[\]}]\s*$') { $end = $i } }
    if ($start -lt 0 -or $end -lt $start) { return $null }
    $o = (($lines[$start..$end]) -join "`n") | ConvertFrom-Json
    return $o
}
function Applied($conn) { Q $conn "SELECT coalesce(string_agg(left(change_id, 3), ',' ORDER BY change_id), '') FROM dmcr.change_log;" }
function Mk($id, $project, $requires) {
    $n = "t$($id.Substring(0, 3))"
    $d = Join-Path $changes $id; New-Item -ItemType Directory -Force $d | Out-Null
    Set-Content -Encoding ASCII (Join-Path $d 'deploy.sql') "CREATE TABLE public.$n (id int);"
    Set-Content -Encoding ASCII (Join-Path $d 'verify.sql') "DO `$`$ BEGIN IF EXISTS (SELECT 1 FROM dmcr.change_log WHERE change_id='$id') <> (to_regclass('public.$n') IS NOT NULL) THEN RAISE EXCEPTION '$id does not match the registry'; END IF; END `$`$;"
    Set-Content -Encoding ASCII (Join-Path $d 'revert.sql') "DROP TABLE IF EXISTS public.$n;"
    $req = if ($requires) { ",`"requires`":[`"$requires`"]" } else { '' }
    Set-Content -Encoding ASCII (Join-Path $d 'meta.json') "{`"project`":`"$project`"$req}"
}
@'
{
  "releases": [
    { "id": "2026-08-11", "name": "August", "date": "2026-08-11" },
    { "id": "2026-12-31", "name": "Load tests", "date": "2026-12-31", "environments": ["test"] }
  ],
  "projects": [
    { "id": "PRJ-O", "type": "new", "release": "2026-08-11" },
    { "id": "TSTONLY", "type": "other", "release": "2026-08-11", "environments": ["TEST"] },
    { "id": "INREL", "type": "other", "release": "2026-12-31" }
  ]
}
'@ | Set-Content -Encoding ASCII (Join-Path $changes 'releases.json')
Mk '020_only_a' 'PRJ-O'
Mk '021_only_b' 'PRJ-O' '020_only_a'
Mk '022_only_c' 'PRJ-O'
Mk '023_test_project' 'TSTONLY'
Mk '024_test_release' 'INREL'
Mk '025_needs_test' 'PRJ-O' '023_test_project'
Q "$base/dmcrtest" "CREATE DATABASE only_st_$run;" | Out-Null
Q "$base/dmcrtest" "CREATE DATABASE only_prod_$run;" | Out-Null
Run @('init') | Out-Null; Run @('init', '--env', 'prod') | Out-Null

"== deploy --only"
Ok (Run @('deploy', '--only', '021_only_b', '--dry-run', '--json')) 0 'a dry run of one change'
Ok ([bool](@((J).blocked) -match '021_only_b requires 020_only_a')) 'True' 'names the change it requires'
Ok (Run @('deploy', '--only', '021_only_b')) 1 'without the change it requires: refused'
Ok (Applied $st) '' 'and nothing ran'
Ok (Run @('deploy', '--only', '021_only_b,020_only_a', '--dry-run', '--json')) 0 'a dry run with it'
Ok ((@((J).changes) | ForEach-Object { $_.change_id }) -join ',') '020_only_a,021_only_b' 'plans both, in number order'
Ok "$((J).scope)" 'only 021_only_b 020_only_a' 'and says what it is limited to'
Ok (Run @('deploy', '--only', '021_only_b, 020_only_a', '--json')) 0 'deploy both'
Ok (Applied $st) '020,021' 'only these two ran'
Ok (Run @('deploy', '--only', '999_nope')) 1 'a name with no folder is refused'
Ok (Has "--only names '999_nope'") 'True' 'and named'
Ok (Run @('deploy', '--only', ',')) 1 'an empty list is refused, never a whole deploy'
Ok (Applied $st) '020,021' 'nothing more ran'

"== test only project and release (releases.json environments)"
Ok (Run @('deploy', '--only', '022_only_c,023_test_project,024_test_release')) 0 'test takes the test only project and release'
Ok (Applied $st) '020,021,022,023,024' 'all applied on test'
Ok (Run @('deploy', '--env', 'prod', '--only', '022_only_c,023_test_project,024_test_release', '--dry-run', '--json')) 0 'the same list on prod'
Ok ((@((J).dropped) | ForEach-Object { "$($_.change_id)=$($_.reason)" }) -join ';') '023_test_project=only for TEST (project TSTONLY), not prod;024_test_release=only for test (release 2026-12-31), not prod' 'prod leaves them out and says why'
Ok (Run @('deploy', '--env', 'prod', '--only', '022_only_c,023_test_project,024_test_release')) 0 'and deploys the rest'
Ok (Applied $prod) '022' 'one change on prod, though older ones are not there yet'
Ok (Run @('release', 'list', '--env', 'prod', '--json')) 0 'release list on prod'
$lt = @((J).releases) | Where-Object { $_.release -eq '2026-12-31' }
Ok "$($lt.total):$($lt.pending):$($lt.elsewhere)" '0:0:1' 'a test only release has nothing to ship there'
Ok (Run @('deploy')) 0 'the rest on test'
Ok (Run @('deploy', '--env', 'prod', '--dry-run', '--json')) 0 'a whole deploy to prod'
Ok ([bool](@((J).blocked) -match '025_needs_test requires 023_test_project, which never goes to prod')) 'True' 'a change that needs a test only one is refused there'
Ok (Run @('deploy', '--env', 'prod', '--release', '2026-12-31', '--json')) 0 'the test only release on prod'
Ok (Applied $prod) '022' 'ships nothing'

"== --hotfix: prod before test, only for a change that says so"
Mk '026_not_a_hotfix' 'PRJ-O'
Mk '027_hotfix' 'PRJ-O'
Set-Content -Encoding ASCII (Join-Path $changes '027_hotfix\meta.json') '{"project":"PRJ-O","hotfix":{"env":"prod","reason":"wrong totals","over":["026_not_a_hotfix"]}}'
Ok (Run @('deploy', '--env', 'prod', '--only', '027_hotfix')) 1 'without --hotfix prod still refuses it'
Ok (Has '027_hotfix is not applied in test') 'True' 'and says why'
Ok (Run @('deploy', '--env', 'prod', '--hotfix')) 1 '--hotfix without --only is refused'
Ok (Run @('deploy', '--env', 'prod', '--only', '026_not_a_hotfix,027_hotfix', '--hotfix')) 1 'a change that is no hotfix stays refused'
Ok (Has '026_not_a_hotfix is not applied in test') 'True' 'and is the one named'
Ok (Applied $prod) '022' 'nothing ran'
Ok (Run @('deploy', '--env', 'prod', '--only', '027_hotfix', '--hotfix', '--dry-run', '--json')) 0 'a dry run'
Ok (@((J).blocked).Count) 0 'is not blocked'
Ok (Run @('deploy', '--env', 'prod', '--only', '027_hotfix', '--hotfix')) 0 'the hotfix goes to prod first'
Ok (Has 'HOTFIX: 027_hotfix goes to prod before test (wrong totals)') 'True' 'and the log says so'
Ok (Applied $prod) '022,027' 'only that one'
Ok (Run @('deploy', '--only', '026_not_a_hotfix,027_hotfix')) 0 'then test'
Ok (Run @('deploy', '--env', 'prod', '--only', '026_not_a_hotfix')) 0 'an older change still follows on prod (out_of_order = block does not count the hotfix)'
Ok (Applied $prod) '022,026,027' 'all there'

""; "RESULT: $script:pass passed, $script:fail failed"
if ($script:fail -gt 0) { exit 1 }
