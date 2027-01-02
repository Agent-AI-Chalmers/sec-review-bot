import { createServer } from 'node:http'

import { expect, test, type TestContext } from 'vitest'

import { createControlPlaneUiBffServer } from '../../server/create-bff.ts'
import { listen, loginCookie } from './support.ts'

async function sessions(
  t: TestContext,
  options: { secureCookies?: boolean; maximumSessions?: number } = {}
) {
  const reviewRunsUrl = await listen(
    t,
    createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"runs":[]}')
    })
  )
  return listen(
    t,
    createControlPlaneUiBffServer({
      reviewRunsUrl,
      reviewRunsToken: 'read-secret',
      accessToken: 'login-secret',
      ...options
    })
  )
}

test('BFF rejects malformed login bodies without issuing a session or returning a server error', async (t) => {
  const base = await sessions(t)
  for (const body of [
    '{',
    'null',
    '[]',
    '123',
    '{}',
    '{"token":null}',
    '{"token":123}',
    '{"token":{}}',
    '{"token":["login-secret"]}',
    '{"token":"wrong"}'
  ]) {
    const login = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body
    })
    expect(login.status, body).toBe(401)
    expect(await login.json(), body).toStrictEqual({ error: 'unauthorized' })
    expect(login.headers.get('set-cookie'), body).toBe(null)
  }
  const issued = await loginCookie(base)
  expect(issued).toContain('control_plane_ui_session=')
  expect(issued).toContain('HttpOnly')
})

test('BFF marks session cookies secure for HTTPS proxy deployments', async (t) => {
  const base = await sessions(t, { secureCookies: true })
  const cookie = await loginCookie(base)
  expect(cookie).toMatch(/; Secure(?:;|$)/)
  expect(cookie).toContain('HttpOnly')
})

test('BFF bounds browser sessions by evicting the oldest login', async (t) => {
  const base = await sessions(t, { maximumSessions: 2 })
  const first = await loginCookie(base)
  const second = await loginCookie(base)
  const third = await loginCookie(base)

  expect((await fetch(`${base}/api/runs`, { headers: { cookie: first } })).status).toBe(401)
  for (const cookie of [second, third]) {
    expect((await fetch(`${base}/api/runs`, { headers: { cookie } })).status).toBe(200)
  }
})

test('BFF sign-out expires the session cookie it issued', async (t) => {
  const base = await sessions(t)
  const cookie = await loginCookie(base)
  expect((await fetch(`${base}/api/runs`, { headers: { cookie } })).status).toBe(200)

  // A browser attaches `Origin` to a non-GET request, even same-origin; sign-out is
  // refused without it (see the cross-site test below).
  const signOut = await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: { origin: base }
  })
  expect(signOut.status).toBe(204)
  const cleared = signOut.headers.get('set-cookie')
  // Without Max-Age=0 the browser would keep the original cookie and stay signed in.
  expect.assert(cleared?.includes('Max-Age=0'))
  expect.assert(cleared?.includes('HttpOnly'))

  const replayed = cleared ?? ''
  expect((await fetch(`${base}/api/runs`, { headers: { cookie: replayed } })).status).toBe(401)
})

test('BFF refuses a cross-site sign-in', async (t) => {
  const base = await sessions(t)
  const crossSite = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://attacker.example'
    },
    body: '{"token":"login-secret"}'
  })
  expect(crossSite.status).toBe(403)
  expect(await crossSite.json()).toStrictEqual({
    error: 'cross_site_request'
  })
  // The refused request still must not mint a session.
  expect(crossSite.headers.get('set-cookie')).toBe(null)
})

test('BFF refuses a cross-site sign-out', async (t) => {
  const base = await sessions(t)
  // A different origin, and the shape an attacker can actually produce.
  const crossSite = await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: { origin: 'https://attacker.example' }
  })
  expect(crossSite.status).toBe(403)
  expect(await crossSite.json()).toStrictEqual({
    error: 'cross_site_request'
  })
  // No cookie is cleared on the rejected path: an attacker cannot even produce the
  // side effect they were after.
  expect(crossSite.headers.get('set-cookie')).toBe(null)

  // A request that carries neither `Origin` nor `Referer` is also refused, since an
  // attacker can omit both.
  expect((await fetch(`${base}/api/session`, { method: 'DELETE' })).status).toBe(403)

  // `Referer` alone is enough, so a same-origin caller that could not set `Origin`
  // still signs out.
  const viaReferer = await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: { referer: `${base}/runs` }
  })
  expect(viaReferer.status).toBe(204)
})

test('the UI remains available after oversized and Unicode login bodies', async (t) => {
  const base = await sessions(t)
  const oversizedLogin = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { origin: base },
    body: JSON.stringify({ token: 'x'.repeat(1024 * 1024) })
  })
  expect(oversizedLogin.status).toBe(413)
  const unicodeLogin = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { origin: base },
    body: JSON.stringify({ token: '\u00e9'.repeat('login-secret'.length) })
  })
  expect(unicodeLogin.status).toBe(401)
  expect((await fetch(`${base}/healthz`)).status).toBe(200)
})
