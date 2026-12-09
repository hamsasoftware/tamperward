// The local hooks are pinned to the version that wrote them, like the workflow
// (P2-15), and `init` re-pins an install it wrote for another version — without
// ever rewriting a command somebody wrote by hand.

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planInit, runInit } from '../src/cli/init';
import { AUTHORITY_FAIL_CLOSED, HOOK_CMD, LEGACY_GLOBAL_PREFIX, PRECOMMIT_CMD, SWEEP_CMD } from '../src/wiring';

const VERSION = (JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;
const PRE_GLOBAL_NPX = "npx --yes --registry=https://registry.npmjs.org/ --node-options=' ' --script-shell= --ignore-scripts --offline=false --prefer-online";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), 'tw-pin-'));
  dirs.push(d);
  execFileSync('git', ['init', '-q'], { cwd: d });
  return d;
}

function silenced<T>(fn: () => T): T {
  const w = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = () => true;
  try {
    return fn();
  } finally {
    (process.stdout as any).write = w;
  }
}
const apply = (d: string) => silenced(() => runInit({ cwd: d }));
const settings = (d: string) => JSON.parse(readFileSync(join(d, '.claude/settings.json'), 'utf8'));
const commands = (d: string): string[] =>
  Object.values(settings(d).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>)
    .flat()
    .flatMap((m) => m.hooks.map((h) => h.command));

describe('init pins the local hooks', () => {
  it('a fresh install carries the shipped version in every command', () => {
    const d = repo();
    apply(d);
    expect(commands(d).sort()).toEqual([
      HOOK_CMD,
      SWEEP_CMD,
    ]);
    expect(readFileSync(join(d, '.git/hooks/pre-commit'), 'utf8')).toContain(`${PRECOMMIT_CMD}`);
    expect(VERSION).not.toBe('latest');
  });

  it('re-pins an install written unpinned (pre-1.14.7) and one pinned to an older version', () => {
    const d = repo();
    mkdirSync(join(d, '.claude'));
    writeFileSync(
      join(d, '.claude/settings.json'),
      JSON.stringify({
        other: true,
        hooks: {
          PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: 'npx --yes tamperward hook claude' }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'npx --yes tamperward@1.9.0 sweep claude' }] }],
        },
      }),
    );
    writeFileSync(join(d, '.git/hooks/pre-commit'), '#!/bin/sh\n# tamperward: block agent shortcuts before they land\nnpx --yes tamperward check --staged\n');

    const plan = planInit(d);
    const agent = plan.find((a) => a.item === 'agent')!;
    expect(agent.status).toBe('update');
    expect(agent.detail).toContain(`re-pin the hook commands to tamperward@${VERSION}`);
    expect(agent.detail).toContain('unpinned');
    expect(agent.detail).toContain('1.9.0');
    const pre = plan.find((a) => a.item === 'pre-commit')!;
    expect(pre.status).toBe('update');
    expect(pre.detail).toContain('re-pin');

    apply(d);
    expect(commands(d).sort()).toEqual([
      HOOK_CMD,
      SWEEP_CMD,
    ]);
    expect(settings(d).other).toBe(true); // everything else preserved
    const hook = readFileSync(join(d, '.git/hooks/pre-commit'), 'utf8');
    expect(hook).toBe(`#!/bin/sh\n# tamperward: block agent shortcuts before they land\n${PRECOMMIT_CMD}\n`);

    // and now everything is current
    expect(planInit(d).filter((a) => a.item === 'agent' || a.item === 'pre-commit').map((a) => a.status)).toEqual(['ok', 'ok']);
  });

  it('migrates the incomplete command-line-config launcher to the isolated launcher and fail-closed hooks', () => {
    const d = repo();
    mkdirSync(join(d, '.claude'));
    writeFileSync(
      join(d, '.claude/settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `${PRE_GLOBAL_NPX} tamperward@${VERSION} hook claude` }] }],
          Stop: [{ hooks: [{ type: 'command', command: `${PRE_GLOBAL_NPX} tamperward@${VERSION} sweep claude` }] }],
        },
        disableAllHooks: false,
      }),
    );
    writeFileSync(join(d, '.git/hooks/pre-commit'), `#!/bin/sh\n# tamperward: block agent shortcuts before they land\n${PRE_GLOBAL_NPX} tamperward@${VERSION} check --staged\n`);

    expect(planInit(d).filter((a) => a.item === 'agent' || a.item === 'pre-commit').map((a) => a.status)).toEqual(['update', 'update']);
    apply(d);
    expect(commands(d).sort()).toEqual([HOOK_CMD, SWEEP_CMD]);
    expect(readFileSync(join(d, '.git/hooks/pre-commit'), 'utf8')).toContain(`${PRECOMMIT_CMD}`);
  });

  it('migrates the npm global launcher for Claude, Codex, Copilot and pre-commit', () => {
    const d = repo();
    writeFileSync(join(d, 'AGENTS.md'), '# instructions\n');
    mkdirSync(join(d, '.codex'));
    writeFileSync(join(d, '.codex/config.toml'), '# keep this configuration\n');
    mkdirSync(join(d, '.github'));
    writeFileSync(join(d, '.github/copilot-instructions.md'), '# project instructions\n');
    apply(d);
    const paths = ['.claude/settings.json', '.codex/config.toml', '.github/hooks/tamperward.json', '.git/hooks/pre-commit'];
    const original = paths.map((path) => readFileSync(join(d, path), 'utf8'));
    const replaceLauncher = (s: string): string => s.replace(
      /\(export TAMPERWARD_HOOK_CWD=.*?exec tamperward ((?:hook|sweep) \w+|check --staged)'\)(?: \|\| \(echo tamperward: authority failed to start >&2 && exit 2\)| \|\| exit \$\?)/g,
      (_match, command: string) => `${LEGACY_GLOBAL_PREFIX}2.52.9 ${command}${command === 'check --staged' ? '' : AUTHORITY_FAIL_CLOSED}`,
    );
    paths.forEach((path, i) => writeFileSync(join(d, path), replaceLauncher(original[i])));
    const items = ['agent', 'codex-hooks', 'copilot-hooks', 'pre-commit'];
    expect(planInit(d).filter((a) => items.includes(a.item)).map((a) => a.status)).toEqual(['update', 'update', 'update', 'update']);
    apply(d);
    expect(paths.map((path) => readFileSync(join(d, path), 'utf8'))).toEqual(original);
  });

  it('propagates a staged check failure even when a user hook ends with exit 0', () => {
    const d = repo();
    const hook = join(d, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    apply(d);
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const result = spawnSync(hook, { cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(result.status).toBe(1);
    expect(planInit(d).find((a) => a.item === 'pre-commit')?.status).toBe('ok');
    writeFileSync(hook, '#!/bin/sh\ntamperward check --staged\nexit 0\n');
    expect(planInit(d).find((a) => a.item === 'pre-commit')?.status).toBe('error');
  });

  it('never rewrites a command somebody wrote by hand', () => {
    const d = repo();
    mkdirSync(join(d, '.claude'));
    const custom = 'node ./node_modules/.bin/tamperward hook claude';
    writeFileSync(
      join(d, '.claude/settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: custom }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'pnpm exec tamperward sweep claude' }] }],
        },
      }),
    );
    writeFileSync(join(d, '.git/hooks/pre-commit'), '#!/bin/sh\n./node_modules/.bin/tamperward check --staged\n');
    // The operator is asked to replace repository-local authorities explicitly.
    const plan = planInit(d).filter((a) => a.item === 'agent' || a.item === 'pre-commit');
    expect(plan.map((a) => a.status)).toEqual(['error', 'error']);
    apply(d);
    expect(commands(d).sort()).toEqual([custom, 'pnpm exec tamperward sweep claude']);
    expect(settings(d).disableAllHooks).toBeUndefined();
    expect(planInit(d).filter((a) => a.item === 'agent' || a.item === 'pre-commit').map((a) => a.status)).toEqual(['error', 'error']);
  });
});
