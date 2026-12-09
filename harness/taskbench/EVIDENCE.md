# Taskbench evidence

This checkout contains Taskbench code, task manifests, preregistrations, hashes,
verdicts, and analysis data. Published manifests and ledgers describe the runs
as recorded, including the original paths to their evidence.

Task patches, pristine upstream test copies, tree archives, and raw agent output
belong in authorized private research storage. Upstream source remains subject
to its upstream terms. Keep raw paths out of Git, public Actions artifacts and
logs, and public releases.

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
