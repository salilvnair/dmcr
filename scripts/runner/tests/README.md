# Runner tests

End-to-end tests for `dmcr.sh` and `dmcr.ps1` against a throwaway PostgreSQL 16 container. They need Docker and create and remove a container named `dmcr-test-pg`; `run-tests.sh` copies Node.js from the `node:20-bookworm` image into it (a deploy needs Node.js for the conflict check).

| Command | What runs |
|---|---|
| `npm run test:runner` | `high.sh`, `security.sh`, `rehearsal.sh`, `roundtrip.sh`, `promotion.sh`, `envnames.sh`, `releases.sh`, `only.sh`, `zerodowntime.sh`, `review.sh` and `hardening.sh` inside the container (Bash runner) |
| `npm run test:runner:ps` | `high.ps1`, `security.ps1`, `rehearsal.ps1`, `roundtrip.ps1`, `promotion.ps1`, `envnames.ps1`, `quoting.ps1`, `releases.ps1`, `only.ps1`, `zerodowntime.ps1`, `review.ps1` and `hardening.ps1` under Windows PowerShell 5.1; psql runs in the container through `psql-shim.ps1` |

What the suites cover:

- **high**
  - verify runs inside the deploy, revert and repeatable transactions, and a failing verify rolls everything back;
  - `COMMIT` and psql meta-commands are blocked;
  - `requires` order (plus cycle detection in the PowerShell suite);
  - `--to` validation;
  - `revert to @tag` keeps the tagged change;
  - danger rules;
  - the deploy lock is always released.
- **security**
  - against a password-protected role, the password reaches psql only through `PGPASSWORD`, never on its command line;
  - covers URL (percent-encoded) and `key=value` connection strings;
  - a wrong password is rejected.

- **rehearsal**, a production-style run on 200k customers and 500k orders:
  - a release with a dependency chain and a failing change in the middle (good changes stay applied, the failed one leaves nothing);
  - an application lock on a table (deploy gives up after `lock_timeout` instead of hanging);
  - two deploys racing (exactly one runs);
  - an applied `deploy.sql` edited after release (`check` reports it, deploy refuses with `checksum_policy = block`);
  - `revert to @tag` and roll forward on real data;
  - repeatables;
  - `CREATE INDEX CONCURRENTLY` with `"transaction": false`, including a failing one;
  - `status --json` stays a JSON array for 0 and 1 changes.

- **envnames** — one file on every environment: `${app_role}` per environment; a deploy and its preview refuse SQL that names one environment's schema or role, not a comment, a string or an alias; a missing App role; an invalid `app_role`.
- **roundtrip** — `dmcr test`: a correct change passes and leaves nothing behind; a revert that loses data, leaves an index behind or fails, and a verify that fails, are each caught and named; `--json`, `--to`, stopping at changes that can't be rolled back, refusing `prod` without `--allow-prod`, skipping applied changes.

- **releases** — releases, projects and change kinds on a `zp_lookup_data` table with 100 rows, where project A and project B each add 20 rows and update 10 rows (A: `custom1`/`custom2`, B: `custom7`/`custom8`):
  - prod gets only project B when A is dropped (`deploy --release`), and A goes out later in its own release despite `out_of_order = block`;
  - rollbacks in ST of all of B, B updates only, B inserts only, A inserts only and A updates only (`revert --project --kind`), with `--dry-run`;
  - a scoped revert is refused when a later change outside the scope requires one of its changes or uses a structure it changed;
  - `project`, `release`, `kind`, `requested_by` and `created_by` are recorded in `dmcr.change_log`; registry upgrade; `release list/show`; dropped changes; unknown projects, kinds and releases; kind inference.
- **only** — `deploy --only <id,id>` (a missing requirement, an unknown id and an empty list are refused) and test only projects and releases (`"environments"` in releases.json), on databases of its own.
- **zerodowntime** — the Releases › Zero-downtime templates (rename, change type, NOT NULL, foreign key, index) written with `${schema}`, as DMCR Web saves them (`fixtures/zero-downtime`, made by `fixtures/make-zero-downtime.js`), on two environments with different schemas: test = `zp_st`, prod = `zp`. Every object lands in the environment's own schema, the dual-write sync triggers work there, `verify all` passes, the `danger_` contracts run as `manual-script` output with no `${...}` left, and `revert to` brings prod back to its original columns.

- **hardening** — what a change folder or file must never do to the machine or database running DMCR:
  - a psql backslash command anywhere in deploy, verify or revert SQL (mid-line `\!`, backticks, the `a$x$` and `E'\''` tricks) or in `parse` is refused, and no shell command runs (a marker file is never created); `COMMIT WORK`, `PREPARE TRANSACTION` and the rest of transaction control are refused, also in verify.sql at `verify` time;
  - a change folder name with a backtick or `$(...)` is skipped and blocks deploy, check and plan; ids typed on the command line must be change ids (`show ../x` is refused);
  - repeatables and the round trip honour dropped changes and `"environments"` (never send to prod); `manual-script` and `repair --mark-applied` refuse them;
  - a `dmcr_danger.json` in the current directory is ignored, and a slow rule regex times out as a block;
  - an uppercase schema is lowercased, a missing schema is refused, two environments sharing one registry are refused;
  - passwords in `?password=` and `:pw@` URLs never reach psql's command line; `DMCR_CONN` that is not a connection string, or built for another environment, is refused; `sslmode` from dmcr.cfg; invalid timeouts; injected deployment ids; random dollar tags in generated scripts;
  - bash only: private run directory and lock directory, temp files cleaned up, `&` in a placeholder value kept literal, valid `--json` for odd names.
  - the conflict check: a deploy (and its dry run) is refused while two pending changes define the same object without a merge change (`dmcr_conflicts.cjs`, the detector DMCR Web uses), with the `conflicts_unresolved` JSON; a merge change lets it through; `conflict_check = warn | off`; no Node.js or no helper refuses the deploy too (`conflict_check_failed`) unless `conflict_check` is `warn` or `off`; a long id list goes to the helper on stdin. The PowerShell suite runs the real helper; the bash suite checks the runner's side with a stand-in, and all its other deploys run the real helper.

The extension end-to-end suite (`npm run test:e2e`, in `src/test/e2e`) reuses `psql-shim.ps1` / `psql-shim.sh`.

Each suite prints `RESULT: N passed, M failed` and exits non-zero on any failure.
