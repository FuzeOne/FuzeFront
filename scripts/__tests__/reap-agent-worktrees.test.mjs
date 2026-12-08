/**
 * Tests for scripts/reap-agent-worktrees.sh — the "in use" rule.
 *
 * The reaper runs from the SessionStart hook, and every agent launch is a
 * session start. Before the in-use rule, a newly launched agent reaped its
 * RUNNING siblings as soon as their work was pushed (clean + pushed is the
 * normal state of a live agent), and they lost their shell mid-task.
 *
 * Run with:  node --test scripts/__tests__/reap-agent-worktrees.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve('scripts/reap-agent-worktrees.sh')
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })

/** A repo with an origin, plus one clean, fully pushed agent worktree. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'reap-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  git(root, 'init', '-q', '--bare', origin)
  git(root, 'init', '-q', '-b', 'main', repo)
  git(repo, 'config', 'user.email', 't@example.invalid')
  git(repo, 'config', 'user.name', 't')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  const wt = join(repo, '.claude/worktrees/agent-abc123')
  git(repo, 'worktree', 'add', '-q', '-b', 'worktree-agent-abc123', wt)
  git(wt, 'push', '-q', 'origin', 'worktree-agent-abc123')
  return { root, repo, wt }
}

/** Make every file in the worktree (and its git admin dir) look old. */
function age(repo, wt) {
  const gd = git(wt, 'rev-parse', '--absolute-git-dir').trim()
  for (const d of [wt, gd]) {
    execFileSync('find', [d, '-exec', 'touch', '-h', '-d', '2 days ago', '{}', '+'])
  }
}

function reap(repo, env = {}) {
  return execFileSync('bash', [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

test('a freshly created (recently active) worktree is not reaped', () => {
  const { root, repo, wt } = fixture()
  try {
    const out = reap(repo)
    assert.ok(existsSync(wt), out)
    assert.match(out, /IN USE/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an idle, clean, pushed worktree is still reaped', () => {
  const { root, repo, wt } = fixture()
  try {
    age(repo, wt)
    const out = reap(repo, { REAP_MIN_IDLE_MINUTES: '60' })
    assert.ok(!existsSync(wt), out)
    assert.match(out, /reaped=1/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'an idle worktree with a live process inside it is not reaped',
  { skip: !existsSync('/proc/self') && 'needs /proc' },
  async () => {
    const { root, repo, wt } = fixture()
    const sleeper = spawn('sleep', ['30'], { cwd: wt, stdio: 'ignore' })
    try {
      age(repo, wt)
      const out = reap(repo, { REAP_MIN_IDLE_MINUTES: '60' })
      assert.ok(existsSync(wt), out)
      assert.match(out, /IN USE/)
    } finally {
      sleeper.kill()
      rmSync(root, { recursive: true, force: true })
    }
  }
)
