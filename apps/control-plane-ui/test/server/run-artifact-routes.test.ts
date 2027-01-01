import crypto from 'node:crypto'
import { createServer, type RequestListener } from 'node:http'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { expect, test, vi, type TestContext } from 'vitest'

import { createControlPlaneUiBffServer, type ArtifactStore } from '../../server/create-bff.ts'
import { MAX_EXECUTION_ARCHIVE_VIEW_BYTES } from '../../server/run/execution-archive.ts'
import { executionEntries, tarZstd } from './archive-fixtures.ts'
import { expectFailure, listen, loginCookie } from './support.ts'

const runId = 'run-files-1'
const key = `runs/${runId}/artifacts/execution-archive.v1.tar.zst`
const download = `/api/runs/${runId}/artifact`
const preview = `${download}/content`

async function runArtifacts(
  t: TestContext,
  options: Pick<
    Parameters<typeof createControlPlaneUiBffServer>[0],
    | 'artifactStore'
    | 'reviewRunsRequestTimeoutMs'
    | 'artifactDownloadIdleTimeoutMs'
    | 'upstreamJsonMaxBytes'
  > = {}
) {
  const bytes = await tarZstd(executionEntries(runId))
  const artifact = {
    kind: 'execution_archive',
    uri: `s3://sec-review/${key}`,
    media_type: 'application/tar+zstd',
    digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`,
    size_bytes: bytes.length
  }
  const run = { run_id: runId, artifact_storage: { status: 'available', artifact } }
  const metadata = vi.fn<RequestListener>((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ run }))
  })
  const reviewRunsUrl = await listen(t, createServer(metadata))
  const getObject = vi.fn<ArtifactStore['getObject']>(async () => ({
    body: Readable.from([bytes]),
    contentLength: bytes.length
  }))
  const base = await listen(
    t,
    createControlPlaneUiBffServer({
      reviewRunsUrl,
      reviewRunsToken: 'read-secret',
      accessToken: 'login-secret',
      artifactStore: { getObject },
      ...options
    })
  )
  const cookie = await loginCookie(base)
  const get = (path: string) => fetch(base + path, { headers: { cookie } })
  return { base, get, metadata, getObject, bytes, run, artifact }
}

test('the signed-in download serves the exact archive named by Review Runs', async (t) => {
  const { base, get, metadata, getObject, bytes } = await runArtifacts(t)
  expect((await fetch(base + download)).status).toBe(401)
  expect(metadata).not.toHaveBeenCalled()
  expect(getObject).not.toHaveBeenCalled()
  const response = await get(download)
  expect(response.status).toBe(200)
  expect(metadata.mock.calls.map(([request]) => request.url)).toStrictEqual([`/v1/runs/${runId}`])
  expect(getObject.mock.calls.map(([name]) => name)).toStrictEqual([key])
  expect(response.headers.get('content-type')).toBe('application/octet-stream')
  expect(response.headers.get('content-disposition')).toBe(
    'attachment; filename="execution-archive.v1.tar.zst"'
  )
  expect(response.headers.get('content-length')).toBe(String(bytes.length))
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(Buffer.from(await response.arrayBuffer())).toStrictEqual(bytes)
})

test('archive preview returns the run files even when a progressing body outlives metadata timeout', async (t) => {
  const { get, metadata, getObject, bytes } = await runArtifacts(t, {
    reviewRunsRequestTimeoutMs: 300,
    artifactDownloadIdleTimeoutMs: 3000
  })
  async function* chunks() {
    yield bytes.subarray(0, 1)
    await delay(500)
    yield bytes.subarray(1)
  }
  getObject.mockResolvedValueOnce({ body: Readable.from(chunks()) })
  const response = await get(preview)
  expect(response.status).toBe(200)
  expect(metadata.mock.calls.map(([request]) => request.url)).toStrictEqual([`/v1/runs/${runId}`])
  expect(getObject.mock.calls.map(([name]) => name)).toStrictEqual([key])
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
  expect(await response.json()).toStrictEqual({
    files: {
      'manifest.json': JSON.stringify({
        version: 1,
        run_id: runId,
        result: 'result.json',
        review_units: [{ id: 'unit-1', trajectories: ['artifact-tree/unit-1/review.jsonl'] }]
      }),
      'result.json': '{"status":"completed"}',
      'artifact-tree/unit-1/review.jsonl': '{"event":"message"}\n'
    },
    unpreviewable_files: {}
  })
})

test('unconfigured storage is reported before any upstream call', async (t) => {
  const { get, metadata } = await runArtifacts(t, { artifactStore: undefined })
  await expectFailure(await get(download), 503, 'artifact_download_unavailable')
  await expectFailure(await get(preview), 503, 'artifact_view_unavailable')
  expect(metadata).not.toHaveBeenCalled()
})

test.for([download, preview])(
  'rejects an invalid run id before metadata lookup at %s',
  async (path, t) => {
    const { get, metadata } = await runArtifacts(t)
    for (const id of ['a%2Fb', '%E0']) {
      await expectFailure(await get(path.replace(runId, id)), 400, 'invalid_run_id')
    }
    expect(metadata).not.toHaveBeenCalled()
  }
)

test.for([download, preview])(
  'distinguishes absence and upstream failure at %s',
  async (path, t) => {
    const { get, metadata, getObject } = await runArtifacts(t)
    metadata
      .mockImplementationOnce((_req, res) => {
        res.writeHead(404).end()
      })
      .mockImplementationOnce((_req, res) => {
        res.writeHead(503).end()
      })
    await expectFailure(await get(path), 404, 'artifact_not_found')
    await expectFailure(await get(path), 502, 'review_runs_unavailable')
    expect(getObject).not.toHaveBeenCalled()
  }
)

test.for([download, preview])(
  'rejects conflicting or oversized archive metadata at %s',
  async (path, t) => {
    const { get, run, artifact, getObject } = await runArtifacts(t)
    run.run_id = 'run-other'
    await expectFailure(await get(path), 409, 'artifact_unavailable')
    run.run_id = runId
    const { uri } = artifact
    artifact.uri = uri.replace(runId, 'run-other')
    await expectFailure(await get(path), 409, 'artifact_unavailable')
    artifact.uri = uri
    artifact.size_bytes = MAX_EXECUTION_ARCHIVE_VIEW_BYTES + 1
    await expectFailure(await get(path), 413, 'artifact_too_large')
    expect(getObject).not.toHaveBeenCalled()
  }
)

test.for([download, preview])(
  'reports length and same-size content mismatches at %s',
  async (path, t) => {
    const { get, getObject, bytes } = await runArtifacts(t)
    const wrongSize = Readable.from([bytes])
    getObject
      .mockResolvedValueOnce({ body: wrongSize, contentLength: bytes.length + 1 })
      .mockResolvedValueOnce({
        body: Readable.from([Buffer.alloc(bytes.length)]),
        contentLength: bytes.length
      })
    await expectFailure(await get(path), 502, 'artifact_identity_mismatch')
    expect(wrongSize.destroyed).toBe(true)
    await expectFailure(await get(path), 502, 'artifact_identity_mismatch')
  }
)

test('a valid object for another manifest can be downloaded but fails preview', async (t) => {
  const { get, artifact, getObject } = await runArtifacts(t)
  const bytes = await tarZstd(executionEntries('other-run'))
  artifact.digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`
  artifact.size_bytes = bytes.length
  getObject.mockImplementation(async () => ({ body: Readable.from([bytes]) }))
  expect(Buffer.from(await (await get(download)).arrayBuffer())).toStrictEqual(bytes)
  await expectFailure(await get(preview), 502, 'invalid_execution_archive')
})

test('download distinguishes a missing object from an unavailable store', async (t) => {
  const { get, getObject } = await runArtifacts(t)
  getObject
    .mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } })
    .mockRejectedValueOnce(new Error('store unavailable'))
  await expectFailure(await get(download), 404, 'artifact_not_found')
  await expectFailure(await get(download), 502, 'artifact_download_failed')
})

test('preview rejects over-budget Review Runs metadata before reading the object', async (t) => {
  const { get, getObject } = await runArtifacts(t, { upstreamJsonMaxBytes: 32 })
  await expectFailure(await get(preview), 502, 'upstream_response_too_large')
  expect(getObject).not.toHaveBeenCalled()
})

test('stalled metadata reports a Review Runs timeout before reading storage', async (t) => {
  const { get, metadata, getObject } = await runArtifacts(t, {
    reviewRunsRequestTimeoutMs: 100
  })
  metadata.mockImplementationOnce((_request, response) => {
    response.write('{"run":')
  })
  await expectFailure(await get(download), 504, 'review_runs_timeout')
  expect(getObject).not.toHaveBeenCalled()
})

test('idle storage aborts both downloads and previews', async (t) => {
  const { get, getObject } = await runArtifacts(t, { artifactDownloadIdleTimeoutMs: 30 })
  getObject.mockImplementation(
    (_key, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true
        })
      })
  )
  await expectFailure(await get(download), 504, 'artifact_download_timeout')
  await expectFailure(await get(preview), 504, 'artifact_view_timeout')
  expect(getObject.mock.calls.map(([, signal]) => signal.aborted)).toStrictEqual([true, true])
})
