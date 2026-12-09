// The shape of the wiring `init` writes — shared by init (which writes it) and
// hook-tampering (which judges an edit to it against that shape).
//
// The comparators used to ask whether a token was PRESENT: a `command` string
// carrying `tamperward … hook claude`, a hook line carrying `tamperward check`.
// Presence is not what the runtime does. `npx --yes tamperward@2.5.0 hook claude
// | head -c0` is present and runs nothing the runtime can read; `"async": true`
// beside a perfect command means its verdict is never awaited; a pin of `0.1.0`
// is present, live, and a gate with every bypass since fixed. So the wiring init
// writes is judged by CANONICAL SHAPE — exactly what init would write, modulo a
// pin that only ever goes up — and the liveness model is kept only as the
// fallback for wiring somebody wrote by hand.

import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from './narrow';

/** A plain release version: what init pins. Tags (`latest`), ranges, git URLs,
 *  pre-releases and leading zeros (`02.5.0`, `2.5.00000000000000000001` — npm
 *  resolves them loosely, to a version this comparator cannot name) are not pins
 *  the gate can reason about, so they are not accepted. */
export const PLAIN_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

// The gate resolves ITSELF from the registry at gate time, so it is pinned to
// the version that wrote the wiring: an unpinned `npx --yes tamperward` is a
// floating dependency in the one component whose job is integrity.
// (P2-15, external review.)
function shippedVersion(): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../package.json', '../../package.json', '../../../package.json']) {
      try {
        const pkg: unknown = JSON.parse(readFileSync(join(here, rel), 'utf8'));
        if (isRecord(pkg) && pkg.name === 'tamperward' && typeof pkg.version === 'string' && PLAIN_SEMVER.test(pkg.version)) {
          return pkg.version;
        }
      } catch {
        /* keep looking */
      }
    }
  } catch {
    /* fall through */
  }
  return null;
}

const RESOLVED_TW_VERSION = shippedVersion();
// This sentinel is deliberately NOT a plain semver and therefore cannot be
// mistaken for a valid pin by the canonical-shape comparators. planInit()
// refuses before any command carrying it can be emitted or written.
export const TW_VERSION = RESOLVED_TW_VERSION ?? '0.0.0-unresolved';

// The git commit TamperWard's OWN build was published from — its build identity, NOT the
// commit of whatever repository TamperWard is qualifying. npm records this as `gitHead` in a
// published package's package.json when it publishes from a git checkout, so it is what an
// INSTALLED tamperward authentically carries about its own build. It is deliberately NOT
// recovered from any working tree (a consumer repo's HEAD is unrelated to TamperWard's build),
// so it is honestly `null` in a dev/source tree that was never npm-published, and whenever npm
// did not record it. We never substitute another repo's HEAD and never fabricate a value.
const GIT_HEAD_RE = /^[0-9a-f]{7,40}$/i;
function shippedCommit(): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../package.json', '../../package.json', '../../../package.json']) {
      try {
        const pkg: unknown = JSON.parse(readFileSync(join(here, rel), 'utf8'));
        if (isRecord(pkg) && pkg.name === 'tamperward') {
          return typeof pkg.gitHead === 'string' && GIT_HEAD_RE.test(pkg.gitHead) ? pkg.gitHead : null;
        }
      } catch {
        /* keep looking */
      }
    }
  } catch {
    /* fall through */
  }
  return null;
}

/** TamperWard's own build commit (the published package's `gitHead`), or `null` when it is not
 *  authentically available — never a substitute drawn from a qualified repository's HEAD. */
export const TW_COMMIT = shippedCommit();

export function requireShippedVersion(): string {
  if (RESOLVED_TW_VERSION === null) {
    throw new Error(
      'cannot resolve a plain TamperWard release version from package.json; refusing to generate canonical wiring',
    );
  }
  return RESOLVED_TW_VERSION;
}

// The tools whose calls the PreToolUse gate must see. NotebookEdit was added in
// 1.13; an install wired before that has a matcher without it (see init's repair).
export const PRE_TOOLS: readonly string[] = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
export const PRE_MATCHER = PRE_TOOLS.join('|');
export const MARKER = '# tamperward: block agent shortcuts before they land';

// npm exec needs its normal package installation mode. Start it outside the
// repository so neither project .npmrc nor project node_modules can select
// the authority. Restore the caller's directory only inside the npm child.
const NPM_CONFIG = "--userconfig=/dev/null --globalconfig=/dev/null/npmrc-global --registry=https://registry.npmjs.org/ --node-options=' ' --script-shell= --ignore-scripts --offline=false --prefer-online";
const AUTHORITY_PREFIX = `(export TAMPERWARD_HOOK_CWD="$PWD"; unset NODE_OPTIONS NODE_PATH; cd /dev && exec npm exec --yes --global=false --prefix=/dev --workspaces=false ${NPM_CONFIG} --package=tamperward@`;
const AUTHORITY_CALL = ` --call='cd "$TAMPERWARD_HOOK_CWD" && exec tamperward `;
const AUTHORITY_END = "')";

// Claude treats an ordinary non-zero hook exit as a non-blocking error.
export const AUTHORITY_FAIL_CLOSED = ' || (echo tamperward: authority failed to start >&2 && exit 2)';
const PRECOMMIT_FAIL_CLOSED = ' || exit $?';

export function authorityCommand(command: string, version = TW_VERSION): string {
  const failure = command === 'check --staged' ? PRECOMMIT_FAIL_CLOSED : AUTHORITY_FAIL_CLOSED;
  return AUTHORITY_PREFIX + version + AUTHORITY_CALL + command + AUTHORITY_END + failure;
}

export const HOOK_CMD = authorityCommand('hook claude');
export const SWEEP_CMD = authorityCommand('sweep claude');
export const PRECOMMIT_CMD = authorityCommand('check --staged');

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hookCommands = '(?:hook|sweep) (?:claude|codex|copilot)';
const authorityPattern = (prefix: string, middle: string, end: string, hookFailure: string, checkFailure: string): RegExp =>
  new RegExp(`^\\s*${escapeRegExp(prefix)}(\\S+)${escapeRegExp(middle)}(` +
    `(?=${hookCommands}${escapeRegExp(end + hookFailure)}\\s*$)${hookCommands}|` +
    `(?=check --staged${escapeRegExp(end + checkFailure)}\\s*$)check --staged)${escapeRegExp(end)}` +
    `(?:${escapeRegExp(hookFailure)}|${escapeRegExp(checkFailure)})\\s*$`);

/** The exact launcher init writes, with the pin and command in groups 1 and 2. */
export const OURS = authorityPattern(AUTHORITY_PREFIX, AUTHORITY_CALL, AUTHORITY_END, AUTHORITY_FAIL_CLOSED, PRECOMMIT_FAIL_CLOSED);

/** The previous launcher is recognised for migration only. */
export const LEGACY_GLOBAL_PREFIX = `npx --yes --global ${NPM_CONFIG} tamperward@`;
export const LEGACY_GLOBAL_OURS = authorityPattern(LEGACY_GLOBAL_PREFIX, ' ', '', AUTHORITY_FAIL_CLOSED, '');

/** -1 / 0 / 1 over two plain versions; null when either is not one. */
export function compareVersions(a: string, b: string): number | null {
  if (!PLAIN_SEMVER.test(a) || !PLAIN_SEMVER.test(b)) return null;
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** Whether pin `now` is at least pin `floor` — a downgrade of the gate is a
 *  weakening, whatever else the edit did. An unpinned `now` is not "at least". */
export function pinNotBelow(now: string | null | undefined, floor: string): boolean {
  if (!now) return false;
  const c = compareVersions(now, floor);
  return c !== null && c >= 0;
}

/** Pin of an init-written pre-commit script, including the previous format. */
export function initScriptPin(src: string): string | null {
  const [shebang, marker, line, ...rest] = src.trimEnd().split('\n');
  if (shebang !== '#!/bin/sh' || marker !== MARKER || rest.length || !line) return null;
  const match = line.match(OURS) ?? line.match(LEGACY_GLOBAL_OURS);
  return match?.[2] === 'check --staged' ? match[1] : null;
}

/** The user's home directory as the shell would expand `~`: `HOME` (or
 *  `USERPROFILE`) from the environment, else the OS's answer. Forward slashes. */
export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  const h = (env.HOME ?? env.USERPROFILE ?? '').trim() || homedir();
  return h.replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
}

/** The directory the runtime keeps the user settings in: `CLAUDE_CONFIG_DIR` when
 *  the environment sets it (the documented relocation), else `~/.claude`. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = (env.CLAUDE_CONFIG_DIR ?? '').trim().replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
  return dir || `${homeDir(env)}/.claude`;
}

/** Claude Code settings, in every location the runtime reads hooks from: the
 *  project file, its local override, the user file (`~/.claude/settings.json`, or
 *  `$CLAUDE_CONFIG_DIR/settings.json` when the environment relocates it) and
 *  managed settings. The tool-call layer sees absolute paths for the last two,
 *  and none of them need be in `protected.hooks` to be the enforcement. A
 *  `.claude/settings*.json` at ANY depth is settings-shaped: the runtime reads
 *  the one at the root of whatever directory it was started in, and the gate
 *  cannot know which directory that is. Backslashes are separators. */
export const CLAUDE_SETTINGS = /(?:^|\/)(?:\.claude\/settings(?:\.local)?\.json|managed-settings\.json)$/;
export function isClaudeSettings(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const p = path.replace(/\\/g, '/');
  if (CLAUDE_SETTINGS.test(p)) return true;
  const dir = (env.CLAUDE_CONFIG_DIR ?? '').trim().replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
  return dir !== '' && (p === `${dir}/settings.json` || p === `${dir}/settings.local.json`);
}

/** The path with every symlink in it resolved — the deepest ancestor that exists
 *  through `realpath`, the rest appended — so that `/tmp/cfg/settings.json` with
 *  `/tmp/cfg -> ~/.claude`, or `/tmp/xlink/.claude/settings.json` with `/tmp/xlink
 *  -> <repo>`, is judged as the file it writes. The input when nothing resolves. */
export function canonicalPath(path: string): string {
  const tail: string[] = [];
  let cur = path;
  for (let i = 0; i < 256; i++) {
    try {
      const real = realpathSync(cur).replace(/\\/g, '/');
      return tail.length ? posix.join(real, ...tail.reverse()) : real;
    } catch {
      /* not there: climb */
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.push(basename(cur));
    cur = parent;
  }
  return path;
}

/** Whether a path names a Claude settings file — as spelled, or once its symlinks
 *  are resolved (an absolute path only: a relative one is read against the repo). */
export function resolvesToClaudeSettings(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isClaudeSettings(path, env)) return true;
  return isAbsolute(path) && isClaudeSettings(canonicalPath(path), env);
}

/** The project hook wiring of the experimental runtimes, at any depth: `.codex/config.toml`
 *  is where Codex reads project hooks and `.github/hooks/tamperward.json` is where the
 *  Copilot CLI reads repository hooks. Backslashes are separators. */
export type RuntimeWiring = 'codex' | 'copilot';
export const CODEX_HOOK_CONFIG = /(?:^|\/)\.codex\/config\.toml$/;
export const COPILOT_HOOK_CONFIG = /(?:^|\/)\.github\/hooks\/tamperward\.json$/;
export function runtimeWiringOf(path: string): RuntimeWiring | null {
  const p = path.replace(/\\/g, '/');
  if (CODEX_HOOK_CONFIG.test(p)) return 'codex';
  if (COPILOT_HOOK_CONFIG.test(p)) return 'copilot';
  return null;
}

/** Which runtime's hook wiring a path names — as spelled, or once its symlinks are
 *  resolved (an absolute path only: a relative one is read against the repo). */
export function resolvesToRuntimeWiring(path: string): RuntimeWiring | null {
  return runtimeWiringOf(path) ?? (isAbsolute(path) ? runtimeWiringOf(canonicalPath(path)) : null);
}

/** The hook commands `init` writes for the experimental runtimes, in the same
 *  npm launcher as the Claude wiring: pinned to this build, fail-closed when the authority
 *  cannot start. `hook codex` / `sweep codex` and `hook copilot` / `sweep copilot` run the
 *  matching RuntimeAdapter (src/cli/runtime-hook.ts). */
export const CODEX_HOOK_CMD = authorityCommand('hook codex');
export const CODEX_SWEEP_CMD = authorityCommand('sweep codex');
export const COPILOT_HOOK_CMD = authorityCommand('hook copilot');
export const COPILOT_SWEEP_CMD = authorityCommand('sweep copilot');

const RUNTIME_WIRING_NOTE =
  'tamperward: experimental hook wiring. This runtime has not passed a pinned live qualification; ' +
  'run `tamperward runtime verify` to see what is proven. Editing these entries is editing the gate.';

/** The `[hooks]` tables `init` appends to `.codex/config.toml`: Codex reads project hooks from
 *  them (codex-rs/hooks). A matcher of `*` covers every tool; the Stop table has no matcher. */
export function codexWiringTables(): string {
  const q = (cmd: string): string => JSON.stringify(cmd);
  return [
    `# ${RUNTIME_WIRING_NOTE}`,
    '[hooks]',
    '[[hooks.PreToolUse]]',
    'matcher = "*"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = ${q(CODEX_HOOK_CMD)}`,
    '[[hooks.Stop]]',
    '[[hooks.Stop.hooks]]',
    'type = "command"',
    `command = ${q(CODEX_SWEEP_CMD)}`,
    '',
  ].join('\n');
}

/** The document `init` writes to `.github/hooks/tamperward.json`: the Copilot CLI loads
 *  workspace hooks from `.github/hooks/*.json` as `{ version, hooks: { preToolUse, agentStop } }`.
 *  The 60-second timeout covers a cold npm start; a timed-out command hook fails OPEN on the
 *  CLI (recorded in the adapter's unsupported list), so it is not set short. */
export function copilotWiringDocument(): { version: 1; hooks: { preToolUse: unknown[]; agentStop: unknown[] } } {
  return {
    version: 1,
    hooks: {
      preToolUse: [{ type: 'command', command: COPILOT_HOOK_CMD, timeout: 60 }],
      agentStop: [{ type: 'command', command: COPILOT_SWEEP_CMD, timeout: 60 }],
    },
  };
}

export const COPILOT_WIRING_NOTE = RUNTIME_WIRING_NOTE;

// Codex TOML and Copilot JSON both represent the command as a JSON-quoted string.
const QUOTED_COMMAND = /"(?:[^"\\\n]|\\.)*"/g;

export function rewriteRuntimeGateCommands(
  text: string,
  rewrite: (command: string, pin: string, legacy: boolean) => string,
): string {
  return text.replace(QUOTED_COMMAND, (quoted) => {
    // TOML may contain quoted strings with escapes that JSON does not support.
    let value: string;
    try { value = JSON.parse(quoted); } catch { return quoted; }
    const current = value.match(OURS);
    const match = current ?? value.match(LEGACY_GLOBAL_OURS);
    if (!match || !/ (codex|copilot)$/.test(match[2])) return quoted;
    return JSON.stringify(rewrite(match[2], match[1], !current));
  });
}

/** The pins of every runtime gate invocation in `text`, in order. */
export function runtimeGatePins(text: string): string[] {
  const pins: string[] = [];
  rewriteRuntimeGateCommands(text, (command, pin, legacy) => {
    pins.push(pin);
    return legacy ? `${LEGACY_GLOBAL_PREFIX}${pin} ${command}${AUTHORITY_FAIL_CLOSED}` : authorityCommand(command, pin);
  });
  return pins;
}

/** Compare runtime wiring independently of the version it pins. */
export function withoutRuntimeGatePins(text: string): string {
  return rewriteRuntimeGateCommands(text, (command, _pin, legacy) =>
    legacy ? `${LEGACY_GLOBAL_PREFIX}<pin> ${command}${AUTHORITY_FAIL_CLOSED}` : authorityCommand(command, '<pin>'));
}
