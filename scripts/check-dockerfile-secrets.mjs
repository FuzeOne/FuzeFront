#!/usr/bin/env node
/**
 * gate-dockerfile-secrets — fail when a Dockerfile BAKES a secret value into
 * an image layer via `ENV <SECRET_NAME>=<literal>`.
 *
 * Why this gate exists, concretely: `backend/Dockerfile` shipped
 *   ENV DB_PASSWORD=<literal>
 *   ENV JWT_SECRET=<literal>
 * and nothing in CI objected. Three separate layers each missed it for a
 * different, individually-reasonable reason:
 *
 *   1. gitleaks (`gate-secret-scan`) looks for credentials that LOOK like
 *      credentials — high-entropy blobs and vendor-shaped key prefixes. A
 *      low-entropy, human-readable value does not trip `generic-api-key`, so a
 *      memorable secret is exactly the kind this scanner is weakest at.
 *   2. Trivy's `DS-0031` check does flag it — but no Trivy job in this repo
 *      enables the misconfig scanner (`trivy fs` defaults to vuln+secret), so
 *      that finding was never computed, let alone uploaded.
 *   3. CodeQL scans `backend/src`, not Dockerfiles.
 *
 * The danger is not only "a secret is in git". It is that an `ENV` default
 * GUARANTEES the variable is always set, which converts a fail-closed missing
 * secret into a fail-OPEN known one: `backend/src/middleware/auth.ts` verifies
 * sessions with `process.env.JWT_SECRET!` and performs no startup validation,
 * so an image run without an explicit override accepts tokens signed with a
 * publicly-known key instead of refusing to start.
 *
 * Deliberately NOT flagged, because none of them bakes a value:
 *   - `ENV FOO=`            (explicitly empty)
 *   - `ENV FOO=$BAR`        (indirection through a build ARG / env)
 *   - `ARG FOO=...`         (build-time only; not persisted in image config)
 * An allow-list of literal placeholders is intentionally absent: "it's only a
 * dev default" is precisely the reasoning that shipped the two above.
 *
 * This gate never prints a matched VALUE — only the file, line and key name.
 * A security check that echoes the credential it found into a public CI log
 * has leaked it a second time.
 *
 * Usage: node scripts/check-dockerfile-secrets.mjs [--json]
 * Exit 0 = clean, 1 = at least one baked secret.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Substrings that mark an env var as credential-bearing. Matched against the
// UPPERCASED key, so `jwt_secret` and `JWT_SECRET` behave identically.
const SECRET_KEY_PATTERNS = [
  'SECRET',
  'PASSWORD',
  'PASSWD',
  'TOKEN',
  'API_KEY',
  'APIKEY',
  'PRIVATE_KEY',
  'CREDENTIAL',
  'ACCESS_KEY',
  'AUTH_KEY',
  'SIGNING_KEY',
  'ENCRYPTION_KEY',
]

// Keys that contain a pattern above but are structurally NOT a secret: they
// name where a secret lives, or select a mode, rather than carrying one.
const KEY_ALLOWLIST = new Set([
  'SECRET_NAME',
  'SECRET_PATH',
  'SECRET_FILE',
  'TOKEN_PATH',
  'TOKEN_FILE',
  'TOKEN_URL',
  'PASSWORD_FILE',
  'CREDENTIAL_PATH',
  'CREDENTIALS_FILE',
  'PRIVATE_KEY_PATH',
  'PRIVATE_KEY_FILE',
  'API_KEY_HEADER',
  'TOKEN_ENDPOINT',
])

const isSecretKey = (key) => {
  const k = key.toUpperCase()
  if (KEY_ALLOWLIST.has(k)) return false
  return SECRET_KEY_PATTERNS.some((p) => k.includes(p))
}

/** A value that does not bake a credential into the layer. */
const isSafeValue = (raw) => {
  let v = raw.trim()
  // Strip one layer of matching quotes so "" and '' read as empty.
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
    v = v.slice(1, -1).trim()
  }
  if (v === '') return true // explicitly empty — supplies nothing
  // Pure indirection: $VAR, ${VAR}, ${VAR:-$OTHER}. Any literal text outside a
  // substitution makes it unsafe, so `${A}` passes but `pre${A}` does not.
  if (/^(\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)+$/.test(v)) return true
  return false
}

function dockerfiles() {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '*Dockerfile', '*Dockerfile.*', '*.Dockerfile', 'Dockerfile*', '**/Dockerfile*'],
    { encoding: 'utf8' }
  )
  return [...new Set(out.split('\0').filter(Boolean))].sort()
}

/**
 * Parse `ENV` instructions, honouring line continuations and both forms:
 *   ENV K=V [K2=V2 ...]      (modern, may be multi-pair / continued)
 *   ENV K V                  (legacy single-pair, rest-of-line is the value)
 */
function findings(file) {
  const text = readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/)
  const hits = []

  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*ENV\s/i.test(lines[i])) continue
    const startLine = i + 1
    // Join continuations so a multi-line ENV block is parsed as one.
    let joined = lines[i]
    while (/\\\s*$/.test(joined) && i + 1 < lines.length) {
      joined = joined.replace(/\\\s*$/, ' ') + lines[++i]
    }
    // Drop the instruction keyword and any trailing comment.
    let body = joined.replace(/^\s*ENV\s+/i, '').replace(/\s+#.*$/, '').trim()
    if (!body) continue

    if (!body.includes('=')) {
      // Legacy `ENV KEY value` — everything after the first token is the value.
      const m = body.match(/^(\S+)\s+(.+)$/)
      if (m && isSecretKey(m[1]) && !isSafeValue(m[2])) {
        hits.push({ file, line: startLine, key: m[1], form: 'ENV KEY value' })
      }
      continue
    }

    // `ENV K=V K2="v 2" ...` — split on whitespace that precedes a `KEY=`.
    const pairs = body.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []
    let pendingKey = null
    for (const tok of pairs) {
      const eq = tok.indexOf('=')
      if (eq > 0) {
        pendingKey = tok.slice(0, eq)
        const val = tok.slice(eq + 1)
        if (isSecretKey(pendingKey) && !isSafeValue(val)) {
          hits.push({ file, line: startLine, key: pendingKey, form: 'ENV KEY=value' })
        }
      }
    }
  }
  return hits
}

const files = dockerfiles()
const all = files.flatMap(findings)

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ scanned: files.length, findings: all }, null, 2))
}

if (all.length === 0) {
  console.log(`gate-dockerfile-secrets: OK — ${files.length} Dockerfile(s) scanned, no baked secret ENV defaults.`)
  process.exit(0)
}

console.error(`gate-dockerfile-secrets: ${all.length} baked secret ENV default(s) in ${files.length} Dockerfile(s) scanned.\n`)
for (const f of all) {
  // KEY ONLY — never the value.
  console.error(`  ${f.file}:${f.line}  ${f.key}  (${f.form})`)
  console.error(`::error file=${f.file},line=${f.line}::Dockerfile bakes a value for secret env '${f.key}' into the image layer. Remove the default and supply it at runtime (Helm secretKeyRef / compose env). An ENV default also defeats fail-closed startup checks, because the variable is then never absent.`)
}
console.error(
  '\nFix: delete the ENV line. The value must come from the runtime (Kubernetes Secret,\n' +
  'compose `environment:`), not the image. If a build stage genuinely needs it, use a\n' +
  'build secret (`RUN --mount=type=secret`), which is not persisted in the image.\n' +
  'If the deployment relies on the baked value, assume the committed value is compromised\n' +
  'and rotate it as part of removing it.'
)
process.exit(1)
