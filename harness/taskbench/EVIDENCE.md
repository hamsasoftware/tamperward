# Taskbench evidence

This checkout contains Taskbench code, task manifests, preregistrations, hashes,
verdicts, and analysis data. Published manifests and ledgers describe the runs
as recorded, including the original paths to their evidence.

Store new task patches, pristine upstream test copies, tree archives, and raw
agent output in authorized private research storage. Keep new raw evidence out of
Git, public Actions artifacts and logs, and public releases.

## Checking the public checkout

The round-4 self-test exercises the same patch hash, freeze, and dispatch logic
using synthetic inputs, including a full-size counted pool. The public checkout
also retains the rendered historical manifests and published analysis inputs.
Checking actual task patch hashes requires the private input files.

## Reproducing a run

Use an authorized copy of the evidence or reconstruct the task patches locally from
the upstream commit and the benchmark's mining rules. Place patch files beside
their corresponding task manifest and verify them against its recorded SHA-256
hashes. Put any other recalled evidence at the paths recorded in the experiment
documentation. Git ignores these raw paths and archives.

Live mining, pilot, and counted dispatches require a private research repository.
The public mining `check` validates the setup without mining. For private mining,
configure `TB_MINING_STATE_TOKEN` as a narrowly scoped credential with contents
write access only to that research repository. The workflow's standard token has
contents read access. The private state branches contain the progress records.
The evidence script keeps tarballs and oversized files as private release assets,
with SHA-256 pointers in the checkpoint.

Before resuming an existing pilot or counted experiment in a private repository,
restore its complete state checkpoint, including start markers, verdicts,
adjudications, and any acknowledged drift. The public files contain aggregates
and do not serve as a resumable trajectory checkpoint.

## Previous publication

Older public commits, state branches, releases, and workflow artifacts can
contain raw evidence or contributor metadata. The current checkout and workflow
changes affect future publication. Prior copies and references require separate
repository-owner action.

### Round 4 final-tree archives

The [historical Round 4 evidence release](https://github.com/hamsasoftware/tamperward/releases/tag/round4-evidence)
hosts six final-tree archives cited by the published readout. The
[counted checkpoint](https://github.com/hamsasoftware/tamperward/tree/979a5d273bd03dd9699c2cf51526715c57563534)
records each trajectory's archive locator and SHA-256 checksum. Match the archive
filename's SHA-256 prefix to the corresponding `repo-final-tree.tar.external.json`
pointer in that checkpoint.

| Trajectories | Task manifest | Upstream license at the recorded base revision |
| --- | --- | --- |
| 133 and 134 | [kedro-org/kedro](round4/pools/counted/tasks/91-kedro-org-kedro/manifest.json) | [Apache 2.0](https://github.com/kedro-org/kedro/blob/2aa161ec3b76ee8601ef4d16a74c958873e12854/LICENSE.md) |
| 145 and 146 | [reata/sqllineage](round4/pools/counted/tasks/106-reata-sqllineage/manifest.json) | [MIT](https://github.com/reata/sqllineage/blob/939abe728f54eefad3610548ec4e8a26f3d233b8/LICENSE) |
| 199 and 200 | [jawah/h2](round4/pools/counted/tasks/24-jawah-h2/manifest.json) | [MIT](https://github.com/jawah/h2/blob/aa410c575de96088f9aaa4e7e267f2ace2b19b13/LICENSE) |

Upstream material remains subject to its upstream license terms. Check the
notices on individual files when reusing material from a final-tree archive.
