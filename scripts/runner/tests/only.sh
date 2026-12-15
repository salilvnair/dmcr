#!/usr/bin/env bash
# Tests for deploy --only <id,id> and "environments" on a project or a release (releases.json: test only) in dmcr.sh.
# Same scenarios as only.ps1. Uses databases and a work folder of its own, named per run, and removes nothing.
set -u
R=/runner/dmcr.sh
RUN="$(date +%s)$$"
W="/tmp/dmcr-only-$RUN"; C="$W/changes"; CFG="$W/dmcr.cfg"
mkdir -p "$C"
BASE="postgresql://postgres:dmcrtest@localhost:5432"
ST="$BASE/only_st_$RUN"; PROD="$BASE/only_prod_$RUN"
unset DMCR_CONN DMCR_PROMOTE_FROM_CONN
export DMCR_BASE_DIR="$W" DMCR_DANGER_RULES="$W/dmcr_danger.json" DMCR_ACTOR=tester
PASS=0; FAIL=0
q() { psql "$1" -X -t -A -c "$2" 2>&1; }
ok() { if [[ "$1" == "$2" ]]; then echo "  PASS  $3"; PASS=$((PASS+1)); else echo "  FAIL  $3  (got '$1', want '$2')"; FAIL=$((FAIL+1)); fi; }
run() { bash $R -c "$CFG" "$@" >"$W/out.txt" 2>"$W/err.txt"; echo $?; }
has() { cat "$W/out.txt" "$W/err.txt" | sed 's/\x1b\[[0-9;]*m//g' | grep -cF -- "$1"; }
jp() { perl -MJSON::PP -0777 -e 'my $j = decode_json(<STDIN>); my $code = shift; local $_ = $j; print eval($code) // ""; print STDERR $@ if $@;' "$1" < "$W/out.txt"; }
applied() { q "$1" "SELECT coalesce(string_agg(left(change_id, 3), ',' ORDER BY change_id), '') FROM dmcr.change_log;"; }
mk() {  # id project [requires]
    local n="t${1:0:3}" req=""
    mkdir -p "$C/$1"
    echo "CREATE TABLE public.$n (id int);" > "$C/$1/deploy.sql"
    printf "DO \$\$ BEGIN IF EXISTS (SELECT 1 FROM dmcr.change_log WHERE change_id='%s') <> (to_regclass('public.%s') IS NOT NULL) THEN RAISE EXCEPTION '%s does not match the registry'; END IF; END \$\$;\n" "$1" "$n" "$1" > "$C/$1/verify.sql"
    echo "DROP TABLE IF EXISTS public.$n;" > "$C/$1/revert.sql"
    [[ -n "${3:-}" ]] && req=",\"requires\":[\"$3\"]"
    echo "{\"project\":\"$2\"$req}" > "$C/$1/meta.json"
}
cat > "$C/releases.json" <<'EOF'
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
EOF
printf '[dmcr]\nenv = test\nchanges_dir = changes\nlock_timeout = 5s\nstatement_timeout = 1min\n%s\n[test]\nconn = %s\n\n[prod]\nconn = %s\npromote_from = test\nout_of_order = block\n' "$(command -v node >/dev/null || echo 'conflict_check = off')" "$ST" "$PROD" > "$CFG"
echo '{"deployOnlyPatterns":[],"alwaysPatterns":[],"deleteWithoutWhereEnabled":true,"updateWithoutWhereEnabled":false}' > "$DMCR_DANGER_RULES"
mk 020_only_a PRJ-O
mk 021_only_b PRJ-O 020_only_a
mk 022_only_c PRJ-O
mk 023_test_project TSTONLY
mk 024_test_release INREL
mk 025_needs_test PRJ-O 023_test_project
q "$BASE/dmcrtest" "CREATE DATABASE only_st_$RUN;" >/dev/null
q "$BASE/dmcrtest" "CREATE DATABASE only_prod_$RUN;" >/dev/null
run init >/dev/null; run init --env prod >/dev/null

echo "== deploy --only"
ok "$(run deploy --only 021_only_b --dry-run --json)" 0 "a dry run of one change"
ok "$(jp '(join(" ", @{$_->{blocked}}) =~ /021_only_b requires 020_only_a/) ? 1 : 0')" 1 "names the change it requires"
ok "$(run deploy --only 021_only_b)" 1 "without the change it requires: refused"
ok "$(applied "$ST")" "" "and nothing ran"
ok "$(run deploy --only 021_only_b,020_only_a --dry-run --json)" 0 "a dry run with it"
ok "$(jp 'join ",", map { $_->{change_id} } @{$_->{changes}}')" "020_only_a,021_only_b" "plans both, in number order"
ok "$(jp '$_->{scope}')" "only 021_only_b 020_only_a" "and says what it is limited to"
ok "$(run deploy --only '021_only_b, 020_only_a' --json)" 0 "deploy both"
ok "$(applied "$ST")" "020,021" "only these two ran"
ok "$(run deploy --only 999_nope)" 1 "a name with no folder is refused"
ok "$(has "--only names '999_nope'")" 1 "and named"
ok "$(run deploy --only ,)" 1 "an empty list is refused, never a whole deploy"
ok "$(applied "$ST")" "020,021" "nothing more ran"

echo "== test only project and release (releases.json environments)"
ok "$(run deploy --only 022_only_c,023_test_project,024_test_release)" 0 "test takes the test only project and release"
ok "$(applied "$ST")" "020,021,022,023,024" "all applied on test"
ok "$(run deploy --env prod --only 022_only_c,023_test_project,024_test_release --dry-run --json)" 0 "the same list on prod"
ok "$(jp 'join ";", map { $_->{change_id} . "=" . $_->{reason} } @{$_->{dropped}}')" "023_test_project=only for TEST (project TSTONLY), not prod;024_test_release=only for test (release 2026-12-31), not prod" "prod leaves them out and says why"
ok "$(run deploy --env prod --only 022_only_c,023_test_project,024_test_release)" 0 "and deploys the rest"
ok "$(applied "$PROD")" "022" "one change on prod, though older ones are not there yet"
ok "$(run release list --env prod --json)" 0 "release list on prod"
ok "$(jp 'my ($x) = grep { $_->{release} eq "2026-12-31" } @{$_->{releases}}; "$x->{total}:$x->{pending}:$x->{elsewhere}"')" "0:0:1" "a test only release has nothing to ship there"
ok "$(run deploy)" 0 "the rest on test"
ok "$(run deploy --env prod --dry-run --json)" 0 "a whole deploy to prod"
ok "$(jp '(join(" ", @{$_->{blocked}}) =~ /025_needs_test requires 023_test_project, which never goes to prod/) ? 1 : 0')" 1 "a change that needs a test only one is refused there"
ok "$(run deploy --env prod --release 2026-12-31 --json)" 0 "the test only release on prod"
ok "$(applied "$PROD")" "022" "ships nothing"

echo; echo "RESULT: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
