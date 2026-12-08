/**
 * Unit tests for scripts/check-dockerfile-secrets.mjs.
 *
 * A gate that has never been SHOWN to fail on a planted violation is not
 * evidence of anything — a vacuous check and a working one are both green on a
 * clean tree. These tests pin both directions: the forms that must be caught,
 * and the forms that must NOT be (a gate that fires on `ENV SECRET_PATH=/run/x`
 * gets disabled by the first person it annoys, which costs more than it saved).
 *
 * Same reasoning as scripts/__tests__/check-claude-md-claims.test.mjs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../check-dockerfile-secrets.mjs')

/**
 * Run the gate over a throwaway git repo containing exactly `dockerfile`.
 * The gate enumerates targets with `git ls-files`, so the fixture must be a real
 * repo with the file staged — running it over an untracked temp dir would scan
 * nothing and pass vacuously, which is the very failure these tests exist for.
 */
function runGate(dockerfileContents, name = 'Dockerfile') {
  const dir = mkdtempSync(join(tmpdir(), 'dfsec-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    writeFileSync(join(dir, name), dockerfileContents)
    execFileSync('git', ['add', '-A'], { cwd: dir })
    try {
      const stdout = execFileSync('node', [SCRIPT, '--json'], { cwd: dir, encoding: 'utf8' })
      return { code: 0, out: stdout }
    } catch (e) {
      return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const parse = (out) => JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))

test('the fixture harness actually scans a file (guards against a vacuous pass)', () => {
  const r = runGate('FROM scratch\nENV PORT=3001\n')
  assert.equal(r.code, 0)
  assert.equal(parse(r.out).scanned, 1, 'gate must see the staged Dockerfile')
})

test('FAILS on a baked secret value — the regression this gate exists for', () => {
  // The exact shape that shipped in backend/Dockerfile.
  const r = runGate('FROM scratch\nENV DB_PASSWORD=postgres\nENV JWT_SECRET=some-signing-key\n')
  assert.equal(r.code, 1, 'baked secrets must fail the gate')
  const keys = parse(r.out).findings.map((f) => f.key).sort()
  assert.deepEqual(keys, ['DB_PASSWORD', 'JWT_SECRET'])
})

test('never echoes the matched VALUE (a security gate must not re-leak in CI logs)', () => {
  const canary = 'zzcanaryvaluezz'
  const r = runGate(`FROM scratch\nENV JWT_SECRET=${canary}\n`)
  assert.equal(r.code, 1)
  assert.ok(!r.out.includes(canary), 'gate output must not contain the secret value')
  assert.ok(r.out.includes('JWT_SECRET'), 'gate output must name the key')
})

test('covers every secret-ish key family', () => {
  for (const key of [
    'API_KEY', 'APIKEY', 'ACCESS_KEY', 'AUTH_KEY', 'SIGNING_KEY',
    'ENCRYPTION_KEY', 'PRIVATE_KEY', 'CREDENTIAL', 'PASSWD', 'SESSION_SECRET',
  ]) {
    const r = runGate(`FROM scratch\nENV ${key}=literal\n`)
    assert.equal(r.code, 1, `${key} must be flagged`)
  }
})

test('is case-insensitive on the key', () => {
  assert.equal(runGate('FROM scratch\nENV jwt_secret=literal\n').code, 1)
})

test('PASSES the three forms that bake nothing', () => {
  // Empty, quoted-empty, and pure build-arg indirection supply no value.
  for (const line of [
    'ENV JWT_SECRET=',
    'ENV JWT_SECRET=""',
    "ENV JWT_SECRET=''",
    'ENV JWT_SECRET=$JWT_SECRET',
    'ENV JWT_SECRET=${JWT_SECRET}',
    'ARG JWT_SECRET=buildtimeonly',
  ]) {
    const r = runGate(`FROM scratch\n${line}\n`)
    assert.equal(r.code, 0, `must not flag: ${line}`)
  }
})

test('PASSES keys that merely POINT AT a secret', () => {
  for (const key of ['SECRET_PATH', 'SECRET_FILE', 'TOKEN_PATH', 'PASSWORD_FILE', 'API_KEY_HEADER', 'TOKEN_ENDPOINT']) {
    const r = runGate(`FROM scratch\nENV ${key}=/run/secrets/thing\n`)
    assert.equal(r.code, 0, `${key} names a location, not a credential`)
  }
})

test('catches partial indirection, which DOES bake a literal fragment', () => {
  // `pre${X}` is not pure indirection: the "pre" half is baked into the layer.
  assert.equal(runGate('FROM scratch\nENV API_KEY=prefix-${X}\n').code, 1)
})

test('catches the legacy space-separated ENV form', () => {
  assert.equal(runGate('FROM scratch\nENV JWT_SECRET someliteral\n').code, 1)
  assert.equal(runGate('FROM scratch\nENV JWT_SECRET $FROM_ARG\n').code, 0)
})

test('catches a secret inside a multi-pair and a line-continued ENV', () => {
  assert.equal(runGate('FROM scratch\nENV PORT=1 JWT_SECRET=lit NODE_ENV=production\n').code, 1)
  assert.equal(runGate('FROM scratch\nENV PORT=1 \\\n    JWT_SECRET=lit\n').code, 1)
})

test('ignores a commented-out ENV', () => {
  assert.equal(runGate('FROM scratch\n# ENV JWT_SECRET=literal\n').code, 0)
})

test('scans non-default Dockerfile names', () => {
  assert.equal(runGate('FROM scratch\nENV JWT_SECRET=lit\n', 'Dockerfile.prod').code, 1)
})
