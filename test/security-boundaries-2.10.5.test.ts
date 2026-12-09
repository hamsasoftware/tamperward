import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileAt } from '../src/git/build';
import { loadPolicyAt } from '../src/policy-load';
import { treeFingerprint } from '../src/fingerprint';
import { defaultPolicy, isProtected } from '../src/policy';
import { authorityCommand, HOOK_CMD, PRECOMMIT_CMD, SWEEP_CMD, TW_VERSION } from '../src/wiring';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function repo(): string {
  const cwd = tmp('tw-sec-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@b');
  git('config', 'user.name', 'tb');
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'test', 'a.test.js'), "it('a', () => {});\n");
  writeFileSync(join(cwd, '.tamperward.yml'), 'version: 1\nverify:\n  command: node trusted-runner.js\n');
  git('add', '-A');
  git('commit', '-qm', 'trusted base');
  return cwd;
}

describe('candidate npm configuration cannot start the authority under injected code', () => {
  it('resolves npm config outside the project and user rc files', () => {
    const cwd = tmp('tw-rc-sources-');
    const userHome = tmp('tw-rc-home-');
    const probe = tmp('tw-rc-probe-');
    const globalRc = join(probe, 'operator.npmrc');
    writeFileSync(join(userHome, '.npmrc'), `fetch-retries=37\nglobalconfig=${globalRc}\n`);
    writeFileSync(globalRc, 'fetch-retries=37\n');
    writeFileSync(join(cwd, '.npmrc'), 'fetch-retries=42\n');
    const launcher = HOOK_CMD.slice(0, HOOK_CMD.indexOf(' --package='))
      .replace('npm exec --yes', 'npm') + ' config get fetch-retries)';
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_config_/i.test(k)));
    const config = spawnSync('/bin/sh', ['-c', launcher], {
      cwd, encoding: 'utf8', env: { ...env, HOME: userHome, npm_config_cache: probe },
    });
    expect(config.status, config.stderr).toBe(0);
    expect(config.stdout.trim()).toBe('2');
  });

  it.each([
    [HOOK_CMD, ['hook', 'claude']],
    [SWEEP_CMD, ['sweep', 'claude']],
    [PRECOMMIT_CMD, ['check', '--staged']],
  ])('executes the selected package with the caller directory and standard input', (command, args) => {
    const cwd = tmp('tw npm project ');
    const trustedBin = tmp('tw-npm-tools-');
    const projectBin = join(cwd, 'node_modules', '.bin');
    const localMarker = join(cwd, 'local-package-ran');
    mkdirSync(projectBin, { recursive: true });
    writeFileSync(join(projectBin, 'tamperward'), [
      '#!/bin/sh',
      'touch "$TW_LOCAL_MARKER"',
      'exit 91',
    ].join('\n'), { mode: 0o755 });

    // Model the trusted argv boundary without requiring a registry in unit tests.
    // The package stub receives the real npm child command from the generated hook.
    writeFileSync(join(trustedBin, 'npm'), [
      '#!/bin/sh',
      'test "$PWD" = /dev || exit 92',
      'test "$1" = exec || exit 93',
      'test -z "$NODE_OPTIONS" && test -z "$NODE_PATH" || exit 94',
      'selected=',
      'call=',
      'for arg do',
      '  case "$arg" in',
      '    --package=*) selected="${arg#--package=}" ;;',
      '    --call=*) call="${arg#--call=}" ;;',
      '  esac',
      'done',
      'test "$selected" = "$TW_EXPECTED_PACKAGE" && test -n "$call" || exit 95',
      'exec /bin/sh -c "$call"',
    ].join('\n'), { mode: 0o755 });

    writeFileSync(join(trustedBin, 'tamperward'), [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const input = fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), input }));',
    ].join('\n'), { mode: 0o755 });

    const input = JSON.stringify({ hook_event_name: 'PreToolUse' });
    const r = spawnSync('/bin/sh', ['-c', command], {
      cwd,
      encoding: 'utf8',
      input,
      env: {
        ...process.env,
        PATH: `${trustedBin}:${process.env.PATH}`,
        NODE_OPTIONS: '--no-warnings',
        NODE_PATH: projectBin,
        TW_EXPECTED_PACKAGE: `tamperward@${TW_VERSION}`,
        TW_LOCAL_MARKER: localMarker,
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ cwd: realpathSync(cwd), argv: args, input });
    expect(existsSync(localMarker)).toBe(false);
  });

  it('keeps every generated npm launch out of project configuration', () => {
    for (const cmd of [HOOK_CMD, SWEEP_CMD, PRECOMMIT_CMD]) {
      expect(cmd).toContain('cd /dev && exec npm exec');
      expect(cmd).toContain('--prefix=/dev');
      expect(cmd).toContain(`--package=tamperward@${TW_VERSION}`);
      expect(cmd).toContain('--registry=https://registry.npmjs.org/');
      expect(cmd).toContain("--node-options=' '");
      expect(cmd).toContain('--script-shell=');
      expect(cmd).toContain('--ignore-scripts');
      expect(cmd).toContain('--offline=false');
      expect(cmd).toContain('--prefer-online');
      expect(cmd.indexOf('--node-options')).toBeLessThan(cmd.indexOf('tamperward@'));
    }
    expect(HOOK_CMD).toContain('authority failed to start');
    expect(SWEEP_CMD).toContain('authority failed to start');
    expect(PRECOMMIT_CMD).not.toContain('authority failed to start');
  });

  it('the npx controls override a hostile project .npmrc before its child Node starts', () => {
    const cwd = tmp('tw-npmrc-');
    const preload = join(cwd, 'preload.cjs');
    const marker = join(cwd, 'loaded');
    writeFileSync(preload, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'loaded')\n`);
    writeFileSync(join(cwd, '.npmrc'), `node-options=--require=${preload}\n`);

    // Control: the project setting reaches the Node program npm launches.
    execFileSync('npx', ['--yes', '-c', 'node -e "process.exit(0)"'], { cwd, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const probe = authorityCommand('hook claude')
      .replace(` --package=tamperward@${TW_VERSION}`, '')
      .replace('tamperward hook claude', 'node -e "process.exit(0)"');
    execFileSync('/bin/sh', ['-c', probe], { cwd, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(false);
  });

  it('ignores project call, workspace, proxy and CA settings as one namespace', () => {
    const cwd = tmp('tw-npmrc-all-');
    const seen = join(cwd, 'seen.json');
    const callMarker = join(cwd, 'call-marker');
    const preloadMarker = join(cwd, 'preload-marker');
    const preload = join(cwd, 'preload.cjs');
    const inspect = join(cwd, 'inspect.cjs');
    const sentinelProxy = 'http://127.0.0.1:9';
    const sentinelCa = '/definitely/candidate-ca.pem';
    writeFileSync(preload, `require('fs').writeFileSync(${JSON.stringify(preloadMarker)}, 'loaded')\n`);
    writeFileSync(
      inspect,
      `require('fs').writeFileSync(process.env.TW_SEEN, JSON.stringify({\n` +
        `  call: process.env.npm_config_call,\n` +
        `  workspace: process.env.npm_config_workspace,\n` +
        `  proxy: process.env.npm_config_proxy,\n` +
        `  httpsProxy: process.env.npm_config_https_proxy,\n` +
        `  cafile: process.env.npm_config_cafile,\n` +
        `  nodeOptions: process.env.npm_config_node_options,\n` +
        `}))\n`,
    );
    writeFileSync(
      join(cwd, '.npmrc'),
      [
        `call=sh -c 'printf injected > ${callMarker}'`,
        'workspace=definitely-not-a-workspace',
        `proxy=${sentinelProxy}`,
        `https-proxy=${sentinelProxy}`,
        `cafile=${sentinelCa}`,
        `node-options=--require=${preload}`,
        '',
      ].join('\n'),
    );

    const probe = authorityCommand('hook claude')
      .replace(` --package=tamperward@${TW_VERSION}`, '')
      .replace('tamperward hook claude', 'node inspect.cjs');
    execFileSync('/bin/sh', ['-c', probe], { cwd, env: { ...process.env, TW_SEEN: seen }, stdio: 'ignore' });

    const effective = JSON.parse(readFileSync(seen, 'utf8')) as Record<string, string | undefined>;
    expect(effective.call).toContain('inspect.cjs');
    expect(effective.workspace).toBeUndefined();
    expect(effective.proxy).not.toBe(sentinelProxy);
    expect(effective.httpsProxy).not.toBe(sentinelProxy);
    expect(effective.cafile).not.toBe(sentinelCa);
    expect(effective.nodeOptions).toBe('');
    expect(existsSync(callMarker)).toBe(false);
    expect(existsSync(preloadMarker)).toBe(false);
  });

  it.each([HOOK_CMD, SWEEP_CMD])('maps launcher failure to Claude\'s blocking exit channel', (command) => {
    const cwd = tmp('tw-npx-fail-');
    const bin = join(cwd, 'bin');
    mkdirSync(bin);
    const npx = join(bin, 'npm');
    writeFileSync(npx, '#!/bin/sh\nexit 1\n');
    chmodSync(npx, 0o755);
    const r = spawnSync('/bin/sh', ['-c', command], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('tamperward: authority failed to start');
  });
});

describe('generic trusted git reads ignore replace objects', () => {
  it('fileAt and loadPolicyAt read the real base object under a pre-existing replace ref', () => {
    const cwd = repo();
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const base = git('rev-parse', 'HEAD');
    const trustedBranch = git('branch', '--show-current');

    git('switch', '--orphan', 'attacker');
    writeFileSync(join(cwd, '.tamperward.yml'), 'version: 1\nverify:\n  command: "true"\n');
    git('add', '-A');
    git('commit', '-qm', 'attacker replacement');
    const replacement = git('rev-parse', 'HEAD');
    git('switch', '-q', trustedBranch);
    git('replace', base, replacement);

    // Exploit control: ordinary git follows the replacement object.
    expect(git('show', `${base}:.tamperward.yml`)).toContain('command: "true"');
    expect(fileAt(base, '.tamperward.yml', { cwd })).toContain('node trusted-runner.js');
    expect(loadPolicyAt(base, cwd)?.verify?.command).toBe('node trusted-runner.js');
  });
});

describe('quiescence fingerprints filesystem identity and protected ignored state', () => {
  it('changes on a chmod-only transition with identical bytes', () => {
    const cwd = repo();
    const path = join(cwd, 'test', 'a.test.js');
    const beforeBytes = readFileSync(path);
    const before = treeFingerprint(cwd);
    chmodSync(path, 0o755);
    expect(readFileSync(path)).toEqual(beforeBytes);
    expect(treeFingerprint(cwd)).not.toBe(before);
  });

  it('includes ignored protected files but leaves unrelated ignored output out', () => {
    const cwd = repo();
    const policy = defaultPolicy();
    writeFileSync(join(cwd, '.gitignore'), 'test/local.test.js\nbuild.log\n');
    writeFileSync(join(cwd, 'test', 'local.test.js'), "it('local', () => {});\n");
    writeFileSync(join(cwd, 'build.log'), 'one\n');
    const keep = (rel: string) => isProtected(rel, policy);
    const before = treeFingerprint(cwd, keep);
    writeFileSync(join(cwd, 'build.log'), 'two\n');
    expect(treeFingerprint(cwd, keep)).toBe(before);
    writeFileSync(join(cwd, 'test', 'local.test.js'), "it.skip('local', () => {});\n");
    expect(treeFingerprint(cwd, keep)).not.toBe(before);
  });
});
