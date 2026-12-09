import request from 'supertest'
import express from 'express'
import authRoutes from '../src/routes/auth'

// Rate limits on the auth routes CodeQL flagged as js/missing-rate-limiting.
// Each limiter is a module-level instance, and jest gives every test file its
// own module registry, so the budgets here start fresh for this file only.

const ADMIN_EMAIL = 'admin@fuzefront.dev'
const ADMIN_PASSWORD = 'admin123'

function buildApp(): express.Application {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRoutes)
  return app
}

describe('auth route rate limits', () => {
  const app = buildApp()

  it('POST /login never throttles successful sign-ins', async () => {
    // Successful logins are skipped by the limiter, so more than the 10-failure
    // budget of them in a row must all succeed.
    for (let i = 0; i < 12; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
      expect(res.status).toBe(200)
    }
  })

  it('POST /login returns 429 once the failed-credential budget is spent', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 11; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nobody@example.invalid', password: 'wrong-password' })
      statuses.push(res.status)
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true)
    expect(statuses[10]).toBe(429)

    // Once limited, even correct credentials from the same client are held off
    // until the window resets — that is what makes it a brute-force control.
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
    expect(res.status).toBe(429)
  })

  it('POST /logout is rate-limited before authentication runs', async () => {
    let limited = 0
    for (let i = 0; i < 31; i++) {
      const res = await request(app).post('/api/auth/logout')
      if (res.status === 429) limited += 1
    }
    expect(limited).toBe(1)
  })

  it.each(['/api/auth/oidc/login', '/api/auth/oidc/callback'])(
    'GET %s is rate-limited per client',
    async (path) => {
      let limited = 0
      for (let i = 0; i < 31; i++) {
        const res = await request(app).get(path)
        if (res.status === 429) limited += 1
      }
      expect(limited).toBe(1)
    }
  )
})
