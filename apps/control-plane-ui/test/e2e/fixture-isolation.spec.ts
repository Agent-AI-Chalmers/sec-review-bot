import { expect, startFixturePreview, test } from './fixtures.js'

test('preview fixtures keep sessions isolated while sharing the build @desktop-only', async ({
  request,
  fixtureRuntime
}) => {
  test.skip(fixtureRuntime.server === undefined, 'This check owns two local fixture servers.')
  // Force a collision to exercise auto-selection independently of worker timing.
  const occupied = Number(new URL(fixtureRuntime.baseURL).port || 80)
  const other = await startFixturePreview(occupied < 65535 ? occupied : undefined)
  try {
    const otherURL = other.resolvedUrls?.local[0]
    if (!otherURL) {
      throw new Error('Preview server did not publish a local URL')
    }
    expect(new URL(otherURL).origin).not.toBe(fixtureRuntime.baseURL)
    expect((await request.get('/api/runs?limit=20')).status()).toBe(200)
    expect((await request.delete('/api/session')).status()).toBe(204)
    expect((await request.get('/api/runs?limit=20')).status()).toBe(401)
    expect((await request.get(new URL('/api/runs?limit=20', otherURL).href)).status()).toBe(200)
  } finally {
    await other.close()
  }
})
