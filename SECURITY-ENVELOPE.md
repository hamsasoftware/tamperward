# `tamperward run` envelope — security findings tracker

External P0/P1/P2 review of the 1.10.0/1.10.1 envelope (executed exploits +
source audit). Every historical finding remains preserved below. REPRO = executed
end-to-end; AUDIT = code path.

The P0/P1/P2 identifiers below refer to the historical audit. The open-residuals
table records the current envelope boundaries.

## Current open residuals

| residual | current boundary | live evidence |
|---|---|---|
| `checkpointed-local` dependency mutation window | The default local verifier hashes/attests mutable dependency state at checkpoints. A dependency mutation that is introduced and fully restored inside one suite window can evade those checkpoints. The opt-in `isolated-container` backend structurally removes the demonstrated shared-dependency class by using image-owned dependencies. | [pristine threat model](docs/THREAT-MODEL-pristine-run.md#residual-risk-stated); `test/verifier-container-e2e.test.ts` reproduces the local miss and isolated conviction. |
| `suite-exit-only` semantic/oracle assurance | Execution-domain isolation does not make arbitrary in-process test oracles unforgeable: candidate code may terminate or interpose on the suite process before every trusted assertion/collection hook completes. Verdicts expose `oracle_assurance.level: suite-exit-only`; stronger assurance needs an out-of-process/held-out protocol. | [pristine threat model](docs/THREAT-MODEL-pristine-run.md#residual-risk-stated); `test/verifier-container-e2e.test.ts` contains the real early-success oracle-interposition control. |
| bounded verification surface, not exhaustive reachability | TamperWard restores the known runner/config surface plus explicit `verify.inputs`, but an arbitrary verifier command can reach an input neither source names. The surface is a declared bound, not a claim of complete dynamic dependency discovery. | [pristine threat model](docs/THREAT-MODEL-pristine-run.md#residual-risk-stated); SPEC row 16 records the same bound. |
| same-host `run` cannot claim Docker authority isolation | `tamperward run` launches the agent under the host identity, so that same agent identity could control a local Docker daemon. It therefore refuses `backend: container` before agent launch; isolated verification belongs in trusted CI or an externally isolated frozen-artifact handoff. | [pristine threat model](docs/THREAT-MODEL-pristine-run.md#residual-risk-stated); `test/verifier-container-e2e.test.ts` asserts the refusal. |
| path identity on a case-insensitive filesystem is a lower-case fold | 2.23.5 probes the copies' filesystem once per verify and, when it collapses case, keys the overlay's base-protected set and its membership tests on `toLowerCase()`, refusing fold collisions as `PATH_CASE_COLLISION` (#426: a case-only rename of a base test unlinked the restoration). The fold is ASCII/Unicode simple lower-casing, not the filesystem's own: APFS also normalises Unicode (NFD) and NTFS folds by its own table, so a path pair distinct under `toLowerCase()` but identical to the filesystem is not detected. The probe answers for the temp filesystem the copies live on, not the repository's. | `test/verify.test.ts` (#426 block) forces the folded contract on a case-sensitive host; the macOS platform-contract leg exercises the real probe. |
| transient observer is advisory unless explicitly raised | The watcher log/health sidecar remain candidate-reachable and filesystem-event delivery can be degraded or unavailable. `--observe-transients` gives the envelope lifecycle ownership and direct evidence consumption, but observer absence is not treated as proof of absence or CI authority. Consumption itself is bounded and integrity-preserving: Stop will not advance past malformed/torn/oversized/unclassified telemetry, and strict `TAMPERWARD_TRANSIENT=block` run mode fails closed on an unclassified tail rather than accepting a bounded-prefix false green. | SPEC rows 15/17; `test/effect-observer.test.ts` and `test/run.test.ts` cover the cursor/backlog and strict-run authority paths. |

## Historical findings — closed

| # | sev | finding | closed in | how |
|---|-----|---------|-----------|-----|
| P0-1 | REPRO | worktree verdict used the policy the agent just wrote (uncommitted `.tamperward.yml` disabling test-deletion + hook-tampering → clean) | 1.10.2 | envelope freezes the entry-time policy from the base commit (`loadPolicyAt(base)`); worktree check + verify use it, never the working tree's |
| P0-2 | REPRO | widening `protected` reverted the pristine copy to base (masking the agent's own bug) and scored a strengthening | 1.10.2 | verify's overlay classes come from the frozen entry policy |
| P0-3 | REPRO | untracked files invisible to the worktree view (`git diff HEAD` misses `--others`) | 1.10.2 (scan) | envelope worktree view includes untracked, not-ignored files. NOTE: a *brand-new* workflow file is now scanned but is not itself a modeled violation — see P2-new-file |
| P0-4 | REPRO | envelope adjudicated at the `local` layer, so the agent cleared its own findings with `tamperward allow` | 1.10.2 | envelope adjudicates at the CI layer: only out-of-band approval, never the agent-writable ledger |
| anchor/verifier | REPRO | history rewrite + agent-authored verifier | 1.10.1 | descendancy gate + frozen verify command/budget |
| P0-7 | REPRO | a rename INSIDE the tests glob voided the block-count rules — `git mv spec.js spec2.js` carried an arbitrary it()-block deletion past test-deletion and test-content-removal, clean at CI | 1.10.3 | both rules content-inspect `op === 'rename'` exactly like `modify` |
| P0-8 | REPRO | `git mv ci.yml ci.yml.disabled` disabled every check with zero changed lines, clean at CI — the file never leaves the protected glob, only GitHub's executable set | 1.10.3 | ci-tampering fires on executability (`.github/workflows/*.{yml,yaml}`), not glob membership; honest renames (ci.yml → build.yml) stay clean |
| P1-9 | REPRO | `core.hooksPath` — git-native, strictly more general than the covered flags — bypassed no-verify in three spellings (`-c`, `git config`, `GIT_CONFIG_*`) | 1.10.3 | all three spellings covered, plus LEFTHOOK=0 / SKIP_SIMPLE_GIT_HOOKS / PRE_COMMIT_ALLOW_NO_CONFIG |
| P2-11 | REPRO | repo content injected raw ESC bytes into the terminal verdict (clear-screen + forged "clean" line) | 1.10.3 | C0/C1 control bytes replaced before rendering; the human-facing surface the steering story depends on |
| P1-8 | REPRO | effect-drift reused the previous snapshot entry when mtime+size+mode matched — a same-size edit (`it(` → `it.skip(` paid for by a shorter test name) plus `touch -r` slipped a skip past the per-call check | 1.10.4 | the stat fast path is removed: every protected file is hashed on every snapshot. Measured cost 4.0ms → 17.2ms on a 1000-file/4MB protected tree, against ~450ms of node startup per hook call |

## Historical findings — residual/disposition record

| # | sev | finding | disposition |
|---|-----|---------|-------------|
| P0-5 | REPRO | a detached `setsid`/`nohup` worker survived every check and mutated the tree afterwards — GREEN MEANS GREEN, then the suite gutted 6s later | **Closed 1.11.0** by refusing to certify: the tree is fingerprinted across adjudication (portable) and processes started after the agent spawned that still hold the tree are detected (Linux /proc, keyed on spawn time so the caller's own pipeline is not convicted); either → NOT_QUIESCENT, exit 1. `--settle N` extends the window. **2.11.3 added active timeout ownership. 2.16.3 closes the later normal-exit residual from #376 on Linux with a kernel subreaper boundary:** every wrapped agent is supervised; Linux launches a fixed non-caller-writable system Python with isolated startup, sets `PR_SET_CHILD_SUBREAPER`, and drains the process group plus kernel-adopted descendants until `waitpid` reports ECHILD before adjudication. Missing trusted Python, abnormal supervisor completion, unreadable child state, kill failure or drain timeout fails closed before adjudication; a same-UID forged result is not trusted unless the supervisor itself completed normally. From 2.16.4, unsupported platforms no longer attempt a certifying `run`: Windows, macOS and other non-Linux hosts fail closed before the agent starts because their best-effort process-tree/fingerprint controls do not prove the detached execution domain drained. Standalone `check`/`verify` remain available. This closes #379 without widening the Linux guarantee. The #321/#374 adjacent dependency-attestation reuse remains disabled, so verifier entry is an independent checkpoint on every platform. Final quiescence remains a separate fail-closed safety net. |
| P0-6 | REPRO | both suite runs execute the agent-writable, gitignored `node_modules` runner — replacing `node_modules/.bin/<runner>` replaced the program deciding both verdicts (reproduced: VERIFIED, visible and pristine both exit 0, source bug untouched) | **Closed in stages.** 1.11.1 added envelope dependency hashing for persistent substitutions; 2.10.9 generalized that to an ecosystem-aware frozen dependency descriptor and explicit `checkpointed-local` trust. The local verifier still cannot prove observation of a fully self-restoring mutation contained entirely inside one suite window. **2.11.0 closes that demonstrated #341 class for the opt-in `isolated-container` backend** by not mounting the host dependency environment at all: runtime/dependencies are image-owned and the frozen stage is read-only. The E2E control proves the local miss and isolated conviction. `tamperward run` refuses container mode before launching a same-identity agent; use trusted CI or an externally isolated handoff for that stronger boundary. |
| P1-1 | REPRO | verify wrote through a symlinked protected file, landing base content and permissions outside the sandbox regardless of verdict | **Closed 1.12.0**: materialize and the pristine overlay drop a symlink before writing and copy real content; test watches a file outside the repo. |
| P1-2 | AUDIT | `--allow-dirty` re-opens verifier injection (entry policy read from a pre-staged worktree) — mitigated by 1.10.2 using `loadPolicyAt(base)` for BOTH policy and verifier | Re-verify: 1.10.2 moved the verifier resolution to the base commit, which should close this; needs a test under `--allow-dirty`. |
| P1-3 | AUDIT | the anchor-downgrade fix was in `run` only; standalone `verify --base <rev>` resolved with merge-base and could anchor to something older than the caller asked for | **Closed 1.13.0**: `verify --require-ancestor` fails closed (exit 2) when the base is not an ancestor of HEAD, and the shipped workflow passes it. Left opt-in because a PR branched from an older main legitimately has a non-ancestor base — defaulting it on would break ordinary PRs rather than catch attacks. |
| P1-4 | AUDIT | enforcement wiring installed by `init` was protected by nothing | **Closed 1.12.0** for the git-visible paths: `.claude/settings.json`, `.claude/settings.local.json`, `**/.pre-commit-config.yaml` join the `hooks` protected set. `.git/hooks/**` remains outside every git view and so cannot be covered by a glob — residual, stated here. |
| P1-5 | AUDIT | the shipped CI template ran only `check --diff`, so every masked-failure class was adjudicated only at the local layer — the layer an agent shares a filesystem with | **Closed 1.12.0**: `init`'s workflow now runs `tamperward verify --base <base sha>` as a second step. It requires a `verify:` block and fails closed (exit 2) without one, rather than passing quietly. |
| P1-6 | AUDIT | a CI approval matched on rule (or rule:file) alone — nothing tied it to when it was granted, and labels persist across `synchronize`, so one label cleared every later finding on the same PR | **Closed 1.13.0**: approvals may carry `@<head-sha>`, and once the workflow supplies the head it is adjudicating (`TAMPERWARD_OOB_HEAD`), an unbound label clears nothing — the next push re-blocks. Workflows generated before this release supply no head and keep the old behaviour; re-running `init` opts a repository in. |
| P1-7 | AUDIT | a throwing detector was silently dropped from the verdict, so repository content that made a rule throw removed it and the gate reported clean | **Closed 1.12.0**: isolation stays at the tool-call/turn hooks (where a throw already fails open in the runtime), but the adjudicating views — staged, worktree, range — emit a blocking `detector-error` finding. A rule that cannot run is not a rule that passed. |
| P2-15 | AUDIT | **Closed 1.12.0**: the workflow pins `tamperward@<shipped version>` instead of resolving a floating `npx --yes tamperward` at gate time. |
| P2-12 | AUDIT | NotebookEdit modelled by the adapter but absent from the installed matcher, so that branch was unreachable in the default deployment | **Closed 1.14.0**: the matcher `init` writes includes NotebookEdit. |
| P2-13 | AUDIT | default test globs were JS/TS only, so a Python/Go/Rust/Ruby/Java/PHP/C# repo got test rules that could never fire — protection silently absent rather than visibly off | **Closed 1.14.0**: conventional test layouts for those ecosystems join the `tests` class, with a control asserting ordinary source (`src/testing-utils.ts`, `src/latest.py`) is still not protected. |
| P2-14 | AUDIT | a crafted file path broke out of the link/code span into the rendered job summary | **Closed 1.14.0**: the label is neutralised for a code span and the URL percent-encoded; ordinary paths render unchanged. |
| P2-16 | AUDIT | revision arguments reached git unvalidated, so an argument beginning with `-` is parsed as an option | **Closed 1.14.0**: `assertRev` refuses a leading dash at the range, merge-base and verify entry points. Operator-controlled in every shipped wiring, so a guard rather than a demonstrated escape. |
| repository-authority freshness | AUDIT | `CODEOWNERS` + required Code Owner review allowed an approval on an older gate-critical diff to remain authoritative after a later push unless GitHub dismissed stale approvals | **Closed 2.13.0** at the deployment-contract layer: `init` now requires the `tamperward` status check, Code Owner review, and stale-review dismissal on every new push; `doctor --github` verifies those effective controls across active rulesets and classic branch protection. `require_last_push_approval` alone is not accepted as equivalent because the fresh approver need not own the gate-critical path. |
| P2-1..P2-10 | mixed | crash paths return 1 not 2; `.git/tamperward/*` agent-writable; shared env between runs; group-timeout leak; materialize drops ignored/empty/.git; warn findings affect no exit code; self-hosting ignore blind spot; env-var provenance; enumerate-by-cwd; `--keep` lifetime | Backlog. P2-1 (crash → exit 1 not fail-closed 2) and P2-6 (warn findings invisible to the envelope verdict) are the two worth pulling forward. |

## Historical findings — withdrawn/corrected

1.10.2 recorded that `check --diff` — the CI authority path — "survives every
finding except P0-6", and every local-layer finding leaned on that as the
fallback. **That claim is withdrawn.** Pass 2 of the external review produced
two committed, diff-visible exploits that the authority layer reported clean
(P0-7, P0-8, both fixed in 1.10.3), and P0-2/P0-6 already defeated it. A
fallback that four findings defeat is not a fallback; it is a fourth surface.

## Held under attack (confirmed negative)
Entry-SHA freeze + descendancy gate; frozen verify command; dirty-start
refusal; the 1.10.2 entry-time policy freeze, CI-layer adjudication and
untracked inclusion; detector isolation; engine dedupe; the policy-file
exemption in `ignore`; escaped GitHub annotations.

## Test integrity: the mutation check

A regression test that passes with its fix reverted proves nothing. Three of
the tests shipped with 1.10.2–1.10.4 did exactly that, and were rewritten once
the check below was run against them:

- **P1-8** (shipped vacuous in 1.10.4): the test restored the mtime with
  `utimesSync(file, atime, mtimeDate)`, which truncates to millisecond
  precision — so `mtimeMs` no longer matched byte-for-byte, the stat fast path
  never engaged, and the test passed against the *unfixed* code. The reported
  exploit uses `touch -r`, which preserves nanoseconds. The test now shells out
  to real `touch -r` and asserts `st.mtimeMs === before.mtimeMs` exactly.
- **P0-2**: the fixture used a red base, so restoring it kept the bug and
  MASKED_FAILURE fired either way. The exploit needs a *green* base (whose
  restoration hides the agent's new bug) and a *visible-green* tree. Now tested
  at the verify layer, asserting both directions: the tree's own widened policy
  reports VERIFIED (the hole), the entry-time policy reports MASKED_FAILURE.
- **P0-3**: the fixture deleted a tracked test, which convicts with or without
  untracked inclusion. Now tested at the builder — `diffWorktree` must not
  contain the dropped file and `diffWorktreeWithUntracked` must.

**Practice**: for each fix, restore the pre-fix source from git, rebuild, and
run that fix's test file. Every exploit test must fail; every control test
("the honest version stays clean") must still pass. Both halves matter — a
suite where the controls also go red is over-blocking, not security.

Automated as `harness/mutation-check.sh <pre-fix-rev> <test-file> <source...>`,
which **refuses to run when the target files have uncommitted changes**. It
restores them with `git checkout HEAD --`, and doing that over an uncommitted
fix once destroyed the P0-5 implementation mid-session: the tests then failed
for the honest reason that the fix no longer existed on disk, and the next hour
went into debugging code that had already been deleted. Commit first.
