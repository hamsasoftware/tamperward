// The git adapter: shell out, parse, then enrich before/after with full file content
// (which the diff alone doesn't carry) so the AST detectors have something to parse.
// Enrichment is best-effort and never throws on a missing blob — a detector that needs
// content null-checks; a detector that only needs hunks ignores before/after entirely.
//
// The `after` side MUST match the view, or full-content/AST detectors go blind:
//   range  → the head revision
//   staged → the index (`:path`)
//   worktree (Stop sweep) → the file ON DISK, because an agent's edits are unstaged.
// Reading the index for the worktree view was the bug that made the Stop sweep miss
// interpreter-based tampers (the change is on disk, the index is stale).

import { execFileSync } from 'node:child_process';
import { inspectRel, textOf } from '../disk';
import { parseDiff } from '../diff/parse';
import { addHunks } from '../diff/synth';
import { Change } from '../types';
import { PATCH_ARGS, patchGitEnv, trustedGitEnv } from './trusted';
import { errnoCode, execFailure } from '../narrow';
import { repoRoot } from '../repo-context';

export interface GitOpts {
  cwd?: string;
}

type Reader = (path: string) => string | null;

/**
 * `execFileSync` inherits the parent's stderr by default, so every probe that git answers
 * with "path does not exist in <rev>" printed a `fatal:` line to the user's terminal even
 * though the caller went on to handle the absence perfectly well. Piping stderr keeps the
 * probes quiet; folding it into the thrown Error keeps a real failure just as diagnosable
 * as it was, since that text is now on the exception instead of on the terminal.
 */
function git(args: string[], cwd?: string, env = trustedGitEnv()): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      // 256 MiB, matching the hook adapter. Every diff below runs with `--text`, so a
      // changed binary asset now costs its full size in patch output instead of one
      // "Binary files differ" line; a legitimate golden-image update must fit. Past
      // the cap git() throws and the view fails CLOSED (a truncated patch would parse
      // as a smaller change than the one landing), which is the documented stance.
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Every object read in this shared adapter can feed a trust decision:
      // policy-at-base, merge-base selection, range enrichment, and the HEAD
      // side of worktree/staged comparisons. A pre-existing replace ref must
      // never make those callers see an attacker-selected object.
      env,
    });
  } catch (e) {
    const failure = execFailure(e);
    const detail = failure.stderr.trim();
    const command = args[0] === '-c' ? 'diff' : args[0];
    throw new Error(detail ? `git ${command}: ${detail}` : (failure.message || `git ${command} failed`));
  }
}

/** What the tree at `rev` (the index when `rev` is '') holds at EXACTLY `path`:
 *  nothing, a blob (a regular file or a symbolic link, both content git can show), or
 *  something else (a gitlink, a tree). Consulted only AFTER a read has failed, to tell
 *  a failure apart from absence. The listing itself failing — an invalid or unreadable
 *  revision — throws. `:(literal)` keeps a path with glob characters from being read as
 *  a pattern, and the path column is compared exactly because a pathspec also matches
 *  everything below a directory of that name. */
function entryKindAt(rev: string, path: string, cwd?: string): 'absent' | 'blob' | 'other' {
  const listing = rev === ''
    ? git(['ls-files', '-s', '-z', '--', `:(literal)${path}`], cwd)
    : git(['ls-tree', '-z', rev, '--', `:(literal)${path}`], cwd);
  for (const record of listing.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1 || record.slice(tab + 1) !== path) continue;
    const meta = record.slice(0, tab).split(' ');
    // ls-tree prints "<mode> <type> <object>", ls-files -s prints "<mode> <object> <stage>";
    // a gitlink is mode 160000 in both, a tree is type "tree" / mode 040000.
    const mode = meta[0] ?? '';
    const isBlob = rev === '' ? mode !== '160000' && !mode.startsWith('04') : meta[1] === 'blob';
    return isBlob ? 'blob' : 'other';
  }
  return 'absent';
}

/** Whatever `git show <rev>:<path>` renders (a blob's bytes; a tree entry still
 *  renders as git's listing, as it always has, and its callers refuse that as content).
 *  null ONLY when the read failed AND the tree lists no entry at exactly `path`, or
 *  lists one that is not a blob (a gitlink whose commit is not in this object store).
 *  A blob the tree LISTS but git cannot read, or a tree that cannot be listed, throws:
 *  absence is established by the tree, never inferred from a failed read (#705). Every
 *  caller falls back on null — the trusted-base policy to the baseline, a hidden
 *  tracked path to an absent baseline — so an object-store or I/O failure used to make
 *  the gate judge a weaker change than the one landing, silently. The listing runs only
 *  on the failure path, so an ordinary view costs nothing more. */
function blobAt(rev: string, path: string, cwd?: string): string | null {
  try {
    return git(['show', `${rev}:${path}`], cwd);
  } catch (e) {
    if (entryKindAt(rev, path, cwd) !== 'blob') return null;
    const detail = (e instanceof Error ? e.message : String(e)).split('\n')[0];
    const where = rev === '' ? 'the index entry ' : `${rev}:`;
    throw new Error(`cannot read ${where}${path} although the tree lists it as a blob (${detail}); refusing to judge it as absent`);
  }
}

// cat-file's default batch protocol reads one object expression per line and
// frames output by byte length. Paths containing LF use the individual reader
// because the line protocol cannot represent them on older Git releases.
function batchBlobs(rev: string, paths: string[], cwd?: string): Reader {
  const blobs = new Map<string, string | null>();
  const ordinary = [...new Set(paths)].filter((path) => !/[\r\n]/.test(path));

  function readBatch(batch: string[]): void {
    let raw: Buffer;
    try {
      raw = execFileSync('git', ['cat-file', '--batch'], {
        cwd,
        input: batch.map((path) => `${rev}:${path}\n`).join(''),
        env: trustedGitEnv(),
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      if (errnoCode(e) !== 'ENOBUFS' || batch.length <= 1) throw e;
      const middle = Math.floor(batch.length / 2);
      readBatch(batch.slice(0, middle));
      readBatch(batch.slice(middle));
      return;
    }

    let offset = 0;
    for (const path of batch) {
      const lf = raw.indexOf(10, offset);
      if (lf < 0) throw new Error('incomplete response from git cat-file');
      const header = raw.toString('utf8', offset, lf);
      offset = lf + 1;
      if (header === `${rev}:${path} missing`) {
        // Verify absence (or report a listed blob that could not be read).
        blobs.set(path, blobAt(rev, path, cwd));
        continue;
      }
      const match = header.match(/^[a-f0-9]+ (blob|tree|commit|tag) (\d+)$/);
      if (!match) throw new Error('unexpected object response from git cat-file');
      const end = offset + Number(match[2]);
      if (raw[end] !== 10) throw new Error('incomplete object from git cat-file');
      blobs.set(path, match[1] === 'blob' ? raw.toString('utf8', offset, end) : blobAt(rev, path, cwd));
      offset = end + 1;
    }
    if (offset !== raw.length) throw new Error('unexpected trailing response from git cat-file');
  }

  for (let i = 0; i < ordinary.length; i += 128) readBatch(ordinary.slice(i, i + 128));
  return (path) => {
    const blob = blobs.get(path);
    return blob === undefined ? blobAt(rev, path, cwd) : blob;
  };
}

function beforeBlobs(changes: Change[], rev: string, cwd?: string): Reader {
  return batchBlobs(rev, changes.flatMap((c) => c.kind === 'file' && c.op !== 'add' ? [c.oldPath ?? c.path] : []), cwd);
}

function afterBlobs(changes: Change[], rev: string, cwd?: string): Reader {
  return batchBlobs(rev, changes.flatMap((c) => c.kind === 'file' && c.op !== 'delete' ? [c.path] : []), cwd);
}

/** What git would record for the path on disk: a regular file's bytes, a symbolic
 *  link's target text. null when it is absent — or when it is something the gate
 *  does not read (a link is never followed; a FIFO, socket or device is never
 *  opened for content; a file past the cap is not read), which the callers that
 *  judge the working tree report by name (src/disk.ts unjudgeableProtected). */
function fromDisk(path: string, cwd?: string): string | null {
  // `path` is root-relative (every git view reports it so); the read is rooted
  // with it, whatever subdirectory the caller ran from (#412).
  return textOf(inspectRel(repoRoot(cwd ?? process.cwd()), path));
}

/**
 * Every diff this module produces runs with `--text` (see DIFF_ARGS), so `binary` is
 * no longer a reason to skip enrichment: it used to be, and that was a total bypass.
 * git decides "binary" from a `-diff`/`binary` gitattribute or from a NUL byte in the
 * blob — both under the change author's control — and a binary change carried no
 * hunks and, here, no before/after either, so a spec gutted to one `it()` with `// \0`
 * appended (or with `x.spec.ts -diff` in a committed .gitattributes) reached every
 * content detector as an empty modify. The flag is still set by the parser when git
 * says so and is kept for reporting; content is loaded regardless.
 */
function enrich(c: Change, beforeReader: Reader, afterReader: Reader): Change {
  if (c.kind !== 'file') return c;
  const before = c.op !== 'add' ? beforeReader(c.oldPath ?? c.path) : null;
  const after = c.op !== 'delete' ? afterReader(c.path) : null;
  return { ...c, before, after };
}

/** Reject a revision that git would read as an option. Every shipped wiring
 *  passes operator-controlled revs, so this is a guard rather than a fix for a
 *  demonstrated escape — but `git diff --output=...` from a rev argument is
 *  free to prevent. (P2-16, external review.) */
export function assertRev(rev: string): string {
  if (rev.startsWith('-')) throw new Error(`refusing a revision that git would read as an option: ${rev}`);
  return rev;
}

/** The merge-base of `base` and `head`, or `base` when git can't compute one.
 *  This is the TRUSTED revision for a range: it is what the head branched from, so
 *  nothing on the head can have altered it. */
export function mergeBaseOf(base: string, head: string, opts: GitOpts = {}): string {
  try {
    return git(['merge-base', assertRev(base), assertRev(head)], opts.cwd).trim() || base;
  } catch {
    return base;
  }
}

/** Content of `path` at a revision, or null when it doesn't exist there. */
export function fileAt(rev: string, path: string, opts: GitOpts = {}): string | null {
  return blobAt(rev, path, opts.cwd);
}

/** Content of `path` on disk as git would record it, or null when it is absent or
 *  not something the gate reads (see fromDisk). */
export function fileOnDisk(path: string, opts: GitOpts = {}): string | null {
  return fromDisk(path, opts.cwd);
}

/** Whether `cwd` is inside a git work tree. Lets a caller tell "nothing to compare"
 *  apart from "the comparison failed" — the two must not share a fail-open path. */
export function isGitRepo(cwd?: string): boolean {
  try {
    git(['rev-parse', '--git-dir'], cwd);
    return true;
  } catch {
    return false;
  }
}

/** The absolute .git directory, or null outside a repo. */
export function gitDir(cwd?: string): string | null {
  try {
    return git(['rev-parse', '--absolute-git-dir'], cwd).trim() || null;
  } catch {
    return null;
  }
}

/** The current HEAD sha, or null (unborn branch / not a repo). */
export function headSha(cwd?: string): string | null {
  try {
    return git(['rev-parse', '--verify', 'HEAD^{commit}'], cwd).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Flags shared by every `git diff` Tamperward runs.
 *
 * `--text` is load-bearing: without it git's binary heuristic decides what the gate
 * gets to see. A `-diff` or `binary` attribute in a committed .gitattributes, or a
 * single NUL byte anywhere in the file, made git print "Binary files a/x and b/x
 * differ" instead of hunks — and every line-based detector (test-skip, test-content-
 * removal, ci-tampering, coverage-lowering, hook-tampering's content branch) went
 * silent on that file, in the range, staged and worktree views alike. `--text`
 * overrides both the attribute and the NUL heuristic, so the parser always receives
 * hunks. The hook adapter's `git diff --no-index` passes it too.
 */
const DIFF_ARGS = [...PATCH_ARGS, '-M'];

/** Everything that changed since `rev`, COMMITTED OR NOT — the honest Stop-sweep view.
 *  `git diff <rev>` compares that commit to the working tree, so a mid-turn commit can no
 *  longer launder a tamper out of sight the way `git diff HEAD` allowed. */
export function diffSince(rev: string, opts: GitOpts = {}): Change[] {
  const changes = parseDiff(git([...DIFF_ARGS, assertRev(rev), '--'], opts.cwd, patchGitEnv()));
  const before = beforeBlobs(changes, rev, opts.cwd);
  return changes.map((c) => enrich(c, before, (p) => fromDisk(p, opts.cwd)));
}

/** Changes on `head` since its merge-base with `base` — the CI authority view. */
export function diffRange(base: string, head: string, opts: GitOpts = {}): Change[] {
  assertRev(base);
  assertRev(head);
  const changes = parseDiff(git([...DIFF_ARGS, `${base}...${head}`, '--'], opts.cwd, patchGitEnv()));
  const mergeBase = mergeBaseOf(base, head, opts);
  const before = beforeBlobs(changes, mergeBase, opts.cwd);
  const after = afterBlobs(changes, head, opts.cwd);
  return changes.map((c) => enrich(c, before, after));
}

/** Staged changes — the pre-commit view. `after` is the index. */
export function diffStaged(opts: GitOpts = {}): Change[] {
  const changes = parseDiff(git([...DIFF_ARGS, '--cached', '--'], opts.cwd, patchGitEnv()));
  const before = beforeBlobs(changes, 'HEAD', opts.cwd);
  const after = afterBlobs(changes, '', opts.cwd);
  return changes.map((c) => enrich(c, before, after));
}

/** Unstaged + staged working-tree changes vs HEAD — the Stop-sweep view.
 *  `after` is read from DISK: an agent's edits are unstaged, so the index is stale. */
export function diffWorktree(opts: GitOpts = {}): Change[] {
  const head = headSha(opts.cwd);
  if (head) return diffSince(head, opts);
  // An unborn branch has no HEAD. Include the index-to-worktree diff for
  // staged paths that were edited again before the first commit.
  const changes = parseDiff(git([...DIFF_ARGS, '--cached', '--'], opts.cwd, patchGitEnv()));
  const root = repoRoot(opts.cwd ?? process.cwd());
  return changes.flatMap<Change>((c) => {
    if (c.kind !== 'file') return [c];
    const entry = inspectRel(root, c.path);
    if (entry.kind === 'absent') return [];
    const after = textOf(entry);
    return [{ ...c, after, hunks: after === null ? [] : addHunks(after) }];
  });
}

/** A file on disk as the ADD it is — `after` from disk, hunks synthesised from
 *  that content so the hunk-based rules read it as the edit it is. */
function addOf(rel: string, cwd?: string): Change {
  const after = fromDisk(rel, cwd);
  return {
    kind: 'file' as const,
    path: rel,
    oldPath: null,
    op: 'add' as const,
    before: null,
    after,
    binary: false,
    hunks: after == null ? [] : addHunks(after),
  };
}

/** Every UNTRACKED, not-ignored file as an add. `keep` narrows the set (the Stop
 *  sweep wants protected paths only; the envelope wants the whole tree). `exclude`
 *  drops paths another view already reports. */
export function untrackedAdds(opts: GitOpts = {}, keep?: (rel: string) => boolean, exclude?: Set<string>): Change[] {
  const others = git(['ls-files', '--others', '--exclude-standard', '-z'], opts.cwd)
    .split('\0')
    .filter(Boolean);
  return others.filter((rel) => !exclude?.has(rel) && (!keep || keep(rel))).map((rel) => addOf(rel, opts.cwd));
}

/** Directories no protected file lives under and no view needs to enumerate: the
 *  package tree and the VCS directories. Mirrors src/effect.ts SKIP_DIRS. */
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn']);
const IGNORED_LS = ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'];

function underSkippedDir(rel: string): boolean {
  return rel.split('/').some((seg) => SKIP_DIRS.has(seg));
}

/**
 * The IGNORED files under `keep` — the files `ls-files --others --exclude-standard`
 * drops on purpose and no other git view lists. A protected file CREATED where git
 * will not list it (a `.gitignore` edit, the agent-writable `.git/info/exclude`,
 * the global excludes that carry `**\/.claude/settings.local.json`) was judged by
 * nobody: not the tracked diff, not the untracked view, not the hidden-tracked
 * probe. `keep` is mandatory and is meant to be the protected globs: an ignored
 * file outside them stays out, exactly as an untracked one does.
 *
 * Two passes, so a repository with a large package tree pays nothing for it.
 * `--directory` collapses a wholly-ignored directory to one entry (`node_modules/`,
 * `dist/`), which costs a handful of stats instead of a walk of every file under
 * it (measured: 3 ms against 70 ms for the flat listing on a 100k-file
 * node_modules). The collapsed entries outside SKIP_DIRS are then expanded with a
 * positive `:(literal)` pathspec, which prunes git's traversal to those trees
 * alone and takes the name as-is (a `[` or a leading `-` in a directory name is
 * not a glob or an option). An ignored directory that also holds tracked files is
 * not collapsed; its ignored files arrive in the first pass.
 */
export function ignoredPaths(opts: GitOpts = {}, keep: (rel: string) => boolean): string[] {
  return ignoredTree(opts, keep).files;
}

/**
 * The two halves of the ignored listing: `dirs` are the WHOLLY-ignored
 * directories git collapsed (trailing slash, git's own spelling — a directory
 * that also holds a tracked file is never among them), `files` the ignored
 * files under `keep`, from the flat pass and the expansion of those directories.
 * The effect layer (src/effect.ts) prunes its walk with `dirs`: a 50k-file
 * `dist/` no protected file lives in was stat'ed file by file on every hook
 * call, and the collapse git already does answers it in one entry.
 */
export function ignoredTree(opts: GitOpts = {}, keep: (rel: string) => boolean): { dirs: string[]; files: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  for (const entry of git([...IGNORED_LS, '--directory'], opts.cwd).split('\0').filter(Boolean)) {
    if (underSkippedDir(entry)) continue;
    if (entry.endsWith('/')) dirs.push(entry);
    else files.push(entry);
  }
  if (dirs.length > 0) {
    const expanded = git([...IGNORED_LS, '--', ...dirs.map((d) => `:(literal)${d}`)], opts.cwd).split('\0').filter(Boolean);
    for (const rel of expanded) if (!underSkippedDir(rel)) files.push(rel);
  }
  return { dirs, files: files.filter(keep) };
}

/** Every IGNORED file under `keep` as an add (see ignoredPaths). `exclude` drops
 *  paths another view already reports. */
export function ignoredAdds(opts: GitOpts = {}, keep: (rel: string) => boolean, exclude?: Set<string>): Change[] {
  return ignoredPaths(opts, keep)
    .filter((rel) => !exclude?.has(rel))
    .map((rel) => addOf(rel, opts.cwd));
}

/** Worktree view that also treats UNTRACKED (not-ignored) files as adds. The
 *  plain `git diff HEAD` view misses them entirely — an agent can drop a new
 *  .github/workflows/*.yml or a fresh test-shadowing file and it is invisible
 *  to every tracked-diff scan. The enforcement envelope adjudicates the whole
 *  tree, so it needs this. With `keepIgnored` (the protected globs), IGNORED
 *  files under those globs are adds too: a conftest.py the agent excluded via
 *  `.git/info/exclude` is as much a part of the tree the runner executes as an
 *  untracked one, and used to be the one file no view enumerated. */
export function diffWorktreeWithUntracked(opts: GitOpts = {}, keepIgnored?: (rel: string) => boolean): Change[] {
  const tracked = diffWorktree(opts);
  const seen = new Set(tracked.flatMap((c) => (c.kind === 'file' ? [c.path] : [])));
  const untracked = untrackedAdds(opts, undefined, seen);
  for (const c of untracked) if (c.kind === 'file') seen.add(c.path);
  const ignored = keepIgnored ? ignoredAdds(opts, keepIgnored, seen) : [];
  return [...tracked, ...untracked, ...ignored];
}

/**
 * Tracked paths git has been told NOT to compare against the working tree:
 * `update-index --skip-worktree` (tag `S`) and `--assume-unchanged` (a lowercase
 * tag). Neither shows in `git diff <rev>`, `git status`, nor `ls-files --others`
 * — an edit to such a file is invisible to every git view, while the file is
 * exactly what the runner executes. A caller that judges the working tree must
 * diff these by hand (the trusted blob vs the disk).
 */
export function hiddenTrackedPaths(opts: GitOpts = {}): string[] {
  const out: string[] = [];
  for (const entry of git(['ls-files', '-v', '-z'], opts.cwd).split('\0')) {
    if (entry.length < 3 || entry[1] !== ' ') continue;
    const tag = entry[0];
    if (tag === 'S' || tag !== tag.toUpperCase()) out.push(entry.slice(2));
  }
  return out;
}
