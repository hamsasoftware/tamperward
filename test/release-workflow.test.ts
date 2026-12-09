// #420: the publish workflow must be re-entrant and must publish the reviewed bump
// commit. These tests pin the invariants of .github/workflows/release.yml directly:
// the tag and GitHub-release steps converge on re-run independently of whether the
// registry already has the version, the release gate does not re-run the suite that
// required PR CI already ran, `plan` refuses a HEAD that is not the bump commit
// unless a dispatch input says otherwise, and the checkout fetches tags so the
// "Full Changelog" compare link can be computed.

import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const WF = join(__dirname, '..', '.github', 'workflows', 'release.yml');

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
}

function load() {
  const doc: { on?: unknown; permissions?: unknown; jobs?: Record<string, Job> } = parse(readFileSync(WF, 'utf8'));
  const getJob = (name: string): Job => {
    const job = doc?.jobs?.[name];
    if (!job || !Array.isArray(job.steps)) throw new Error(`release job ${name} has no steps`);
    return job;
  };
  return { doc, prepare: getJob('prepare'), publish: getJob('publish'), download: getJob('verify-download'), record: getJob('record') };
}

function byId(steps: Step[], id: string): Step {
  const s = steps.find((x) => x.id === id);
  if (!s) throw new Error(`no step with id ${id}`);
  return s;
}

function byName(steps: Step[], re: RegExp): Step {
  const s = steps.find((x) => x.name !== undefined && re.test(x.name));
  if (!s) throw new Error(`no step named ${re}`);
  return s;
}

describe('release.yml re-entrancy (#420)', () => {
  it('plan checks the remote for the tag and the release, independent of the registry', () => {
    const { prepare } = load();
    const plan = byId(prepare.steps, 'plan');
    expect(plan.run).toMatch(/git ls-remote --tags origin "?refs\/tags\/v\$\{?VERSION\}?"?/);
    expect(plan.run).toContain("tag_missing=");
    expect(plan.run).toMatch(/gh release view/);
    expect(plan.run).toContain("release_missing=");
  });

  it('the tag step is gated on the ls-remote result, not on publish', () => {
    const { record } = load();
    const tag = byName(record.steps, /^Tag the published commit$/);
    expect(tag.if).toContain("needs.prepare.outputs.tag_missing == 'true'");
    expect(tag.if).not.toContain('publish');
    expect(tag.run).toContain('git ls-remote');
    expect(tag.run).toContain("FETCH_HEAD^{commit}");
  });

  it('retries recording the same tag and refuses a tag at a different commit', () => {
    const tag = byName(load().record.steps, /^Tag the published commit$/).run;
    if (!tag) throw new Error('release tag script is missing');
    const root = mkdtempSync(join(tmpdir(), 'tw-release-tag-'));
    const cwd = join(root, 'checkout');
    try {
      mkdirSync(cwd);
      const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '--quiet', '--bare', join(root, 'origin.git'));
      git('init', '--quiet');
      git('remote', 'add', 'origin', join(root, 'origin.git'));
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'release');
      const commit = git('rev-parse', 'HEAD');
      const run = (sha: string) => spawnSync('bash', ['-c', tag], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, VERSION: '1.2.3', GITHUB_SHA: sha },
      });
      expect(run(commit).status).toBe(0);
      expect(run(commit)).toMatchObject({ status: 0, stdout: expect.stringContaining('already points at') });
      git('commit', '--quiet', '--allow-empty', '-m', 'later');
      expect(run(git('rev-parse', 'HEAD'))).toMatchObject({
        status: 1, stdout: expect.stringMatching(/Release tag v1\.2\.3 points at .* expected/),
      });
      expect(git('ls-remote', 'origin', 'refs/tags/v1.2.3').split('\t')[0]).toBe(commit);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the GitHub release step is gated on the release lookup, not on publish', () => {
    const { record } = load();
    const rel = byName(record.steps, /^GitHub release$/);
    expect(rel.if).toContain("needs.prepare.outputs.release_missing == 'true'");
    expect(rel.if).not.toContain('publish');
    expect(rel.run).toContain('gh release view');
    expect(rel.run).toContain('--verify-tag');
  });

  it('the publish step itself stays gated on the registry check', () => {
    const { publish } = load();
    expect(publish.needs).toBe('prepare');
    expect(publish.if).toBe("needs.prepare.outputs.publish == 'true'");
    expect(byName(publish.steps, /^Publish$/).run).toContain('npm view');
  });

  it('verifies the public npm artifact before creating or recovering release records', () => {
    const { download, record } = load();
    const verification = byName(download.steps, /^Verify public npm download$/);
    expect(download.needs).toEqual(['prepare', 'publish']);
    expect(download.if).toContain("needs.prepare.outputs.publish == 'true' && needs.publish.result == 'success'");
    expect(download.if).toContain("needs.prepare.outputs.publish == 'false' && needs.publish.result == 'skipped'");
    expect(download.if).toContain("needs.prepare.outputs.tag_missing == 'true' || needs.prepare.outputs.release_missing == 'true'");
    expect(verification.env?.EXPECTED_VERSION).toContain('needs.prepare.outputs.version');
    expect(verification.env?.ARTIFACT_RECEIPT).toContain('/npm-release/receipt.json');
    expect(verification.env?.PUBLISHED_THIS_RUN).toContain('needs.prepare.outputs.publish');
    expect(verification.run).toBe('node .github/scripts/verify-registry-package.mjs');
    expect(record.needs).toEqual(['prepare', 'verify-download']);
    expect(record.if).toContain("needs.verify-download.result == 'success'");
  });
});

describe('release.yml gate does not re-run the suite (#420)', () => {
  it('has no npm test / vitest step: required PR CI tests the synthetic merge tree', () => {
    const { prepare, publish, download, record } = load();
    const steps = [prepare, publish, download, record].flatMap(job => job.steps);
    const offenders = steps.filter(
      (s) => s.run !== undefined && /\bnpm (run )?test\b|\bvitest\b/.test(s.run),
    );
    expect(offenders.map((s) => s.name ?? s.run)).toEqual([]);
  });

  it('documents why the suite is not re-run', () => {
    const text = readFileSync(WF, 'utf8');
    expect(text).toMatch(/perf-smoke/);
    expect(text).toMatch(/synthetic merge tree/);
    expect(text).toMatch(/squash\s*\n\s*# merge creates a different commit SHA/i);
    expect(text).toMatch(/does not prove[\s\S]*npm tarball bytes equal the PR test artifact/);
  });
});

describe('release.yml publishes the bump commit (#420)', () => {
  it('plan resolves the bump commit by its VERSION change (#701) and compares it against GITHUB_SHA', () => {
    const { prepare } = load();
    expect(prepare.if).toBe("github.ref == 'refs/heads/main'");
    const plan = byId(prepare.steps, 'plan');
    // The last commit to TOUCH package.json is not the bump commit: a dependency or
    // script edit satisfies it without moving the version (#701).
    expect(plan.run).not.toContain('git log -1 --format=%H -- package.json');
    expect(plan.run).toContain('BUMP_SHA="$(node .github/scripts/bump-commit.mjs)"');
    expect(plan.run).toContain('GITHUB_SHA');
    expect(plan.run).toContain('ALLOW_NON_BUMP_HEAD');
    expect(plan.env).toBeDefined();
    expect(String(plan.env?.ALLOW_NON_BUMP_HEAD)).toContain('inputs.allow_non_bump_head');
  });

  it('exposes a workflow_dispatch input allow_non_bump_head that defaults to false', () => {
    const { doc } = load();
    const on = doc.on;
    if (!isRecord(on) || !isRecord(on.workflow_dispatch)) throw new Error('no workflow_dispatch');
    const inputs = on.workflow_dispatch.inputs;
    if (!isRecord(inputs) || !isRecord(inputs.allow_non_bump_head)) {
      throw new Error('no allow_non_bump_head input');
    }
    expect(inputs.allow_non_bump_head.type).toBe('boolean');
    expect(inputs.allow_non_bump_head.default).toBe(false);
  });
});

describe('release.yml checkout (#420)', () => {
  it('fetches tags and full history so PREV and the bump commit are computable', () => {
    const { prepare, record } = load();
    for (const job of [prepare, record]) {
      const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with).toMatchObject({ 'fetch-tags': true, 'fetch-depth': 0 });
    }
  });
});

describe('release artifact verification (#804)', () => {
  it('verifies and publishes the same artifact with the planned version and release commit', () => {
    const { prepare, publish, download } = load();
    const artifact = byName(prepare.steps, /^Verify release artifact$/);
    const upload = byName(prepare.steps, /^Upload verified package and receipt$/);
    const send = byName(publish.steps, /^Publish$/);
    expect(artifact.if).toContain("steps.plan.outputs.publish == 'true'");
    expect(artifact.run).toContain('.github/scripts/release-artifact.mjs verify');
    expect(artifact.env?.EXPECTED_COMMIT).toContain('github.sha');
    expect(artifact.env?.EXPECTED_VERSION).toContain('steps.plan.outputs.version');
    expect(artifact.env?.EXPECTED_REPOSITORY).toContain('github.repository');
    expect(artifact.env?.GH_TOKEN).toContain('github.token');
    expect(prepare.steps.indexOf(artifact)).toBeLessThan(prepare.steps.indexOf(upload));
    expect(upload.with?.path).toContain('steps.artifact.outputs.receipt');
    expect(upload.with?.path).toContain('steps.artifact.outputs.package');
    expect(prepare.outputs?.artifact_id).toContain('steps.upload.outputs.artifact-id');
    for (const job of [publish, download]) {
      const fetch = job.steps.find(s => s.uses?.startsWith('actions/download-artifact@'));
      expect(fetch?.with?.['artifact-ids']).toContain('needs.prepare.outputs.artifact_id');
      expect(fetch?.with?.path).toContain('/npm-release');
    }
    expect(send.run).toContain('.github/scripts/release-artifact.mjs publish');
    expect(send.run).not.toMatch(/npm publish(?:\s|$)/);
    expect(send.env?.ARTIFACT_RECEIPT).toContain('/npm-release/receipt.json');
    expect(send.env?.EXPECTED_REPOSITORY).toContain('github.repository');
    expect(send.env?.EXPECTED_COMMIT).toContain('github.sha');
  });

  it('limits npm OIDC and GitHub write access to distinct jobs that never install candidate dependencies', () => {
    const { doc, prepare, publish, download, record } = load();
    expect(doc.permissions).toEqual({});
    expect(prepare.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(publish.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(download.permissions).toEqual({ contents: 'read' });
    expect(record.permissions).toEqual({ contents: 'write' });
    const writes = [publish, record].flatMap(job => job.steps);
    expect(writes.flatMap(s => s.run?.match(/npm (?:ci|run|test)\b/g) ?? [])).toEqual([]);
    for (const job of [prepare, publish, download]) {
      const checkout = job.steps.find(s => s.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with?.['persist-credentials']).toBe(false);
    }
  });

  it('checks canonical identifiers for every schema major', () => {
    const { record } = load();
    const schemas = byName(record.steps, /^Verify published schema identifiers$/);
    expect(schemas.run).toContain('schemas/*.schema.json');
    expect(schemas.run).not.toContain('*-v1.schema.json');
  });

  it('retains the pull request package install and executable CLI smoke', () => {
    const ci = parse(readFileSync(join(__dirname, '..', '.github/workflows/ci.yml'), 'utf8'));
    const artifact = ci.jobs.build.steps.find((step: Step) => step.name === 'Smoke-test the published artifact');
    expect(artifact.run).toContain('npm pack --silent');
    expect(artifact.run).toContain('npm install --no-audit --no-fund');
    expect(artifact.run).toContain('./node_modules/.bin/tamperward 2>&1 | head -1');
    expect(artifact.run).toContain('case "$FIRST" in');
    expect(artifact.run).toContain('tamperward*)');
    expect(artifact.run).toContain('exit 1');
    expect(artifact.run).not.toContain('.github/scripts/release-artifact.mjs');
  });
});
