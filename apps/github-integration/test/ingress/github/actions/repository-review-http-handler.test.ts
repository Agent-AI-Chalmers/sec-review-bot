import { expect, test, vi } from 'vitest'

import type { GitHubActionsOidcClaims } from '../../../../src/ingress/github/actions/oidc-authorizer.ts'
import { handleRepositoryReviewDispatch } from '../../../../src/ingress/github/actions/repository-review-http-handler.ts'
import { backgroundPreparations } from '../../../../src/reviews/background-preparations.ts'
import {
  type dispatchRepositoryReview,
  RepositoryReviewDispatchValidationError
} from '../../../../src/triggers/repository-review.ts'
import { fakeApp } from '../../../github-app-stubs.ts'
import { httpRequest } from '../../http-request.ts'

vi.mock(import('../../../../src/config.ts'), async (original) => ({
  ...(await original()),
  repository_review_dispatch_max_body_bytes: 512,
  repository_review_dispatch_read_timeout_ms: 100
}))

const payload = {
  repo_full_name: 'octo/example',
  target_branch: 'main',
  correlation_id: 'actions-run-1',
  scan_mode: 'full',
  event_type: 'manual'
}
const workflow = 'octo/example/.github/workflows/sec-review-bot.yml@refs/heads/main'

async function dispatch({
  method = 'POST',
  body = JSON.stringify(payload),
  token = 'test-oidc-token',
  claims = {},
  submit = async () => ({ run_id: 'submitted', replayed: false })
}: {
  method?: string
  body?: string | null
  token?: string | null
  claims?: GitHubActionsOidcClaims
  submit?: typeof dispatchRepositoryReview
} = {}) {
  const { app } = fakeApp()
  const dispatchReview = vi.fn(submit)
  const oidcVerifier = vi.fn(async () => ({
    repository: 'octo/example',
    ref: 'refs/heads/main',
    event_name: 'workflow_dispatch',
    workflow_ref: workflow,
    ...claims
  }))
  const response = await httpRequest(
    (request, response) =>
      handleRepositoryReviewDispatch({
        app,
        request,
        response,
        dispatchReview,
        oidcVerifier
      }),
    { method, body, headers: token === null ? {} : { 'x-sec-review-bot-oidc-token': token } }
  )
  expect(response.headers['content-type']).toMatch(/^application\/json\b/)
  return { ...response, dispatchReview, oidcVerifier }
}

test('dispatch passes the payload and canonical repository and reports queued completion', async () => {
  const input = {
    ...payload,
    repo_full_name: 'Octo/Example',
    test_changes: 'deny',
    correlation_id: 'a'.repeat(128)
  }
  const result = await dispatch({
    body: JSON.stringify(input).padEnd(512),
    claims: {
      repository: 'OCTO/EXAMPLE',
      workflow_ref: workflow.replace('octo/example', 'OCTO/EXAMPLE')
    }
  })
  expect(result.oidcVerifier).toHaveBeenCalledExactlyOnceWith('test-oidc-token')
  expect(result.dispatchReview).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      payload: input,
      verified_repository: 'octo/example'
    })
  )
  expect(result.status).toBe(202)
  expect(result.body).toStrictEqual({
    ok: true,
    accepted: true,
    status: 'queued',
    replayed: false,
    run_id: 'submitted',
    repo_full_name: input.repo_full_name,
    summary_issue_url: null
  })
})

test.each([false, true])(
  'durable admission replies before preparation settles, replayed=%s',
  async (replayed) => {
    const preparation = Promise.withResolvers<never>()
    try {
      const result = await dispatch({
        submit: async ({ on_admitted }) => {
          on_admitted?.({ run_id: 'admitted', status: 'pending', replayed })
          return await preparation.promise
        }
      })
      expect(result.status).toBe(202)
      expect(result.body).toStrictEqual({
        ok: true,
        accepted: true,
        status: 'pending',
        replayed,
        run_id: 'admitted',
        repo_full_name: payload.repo_full_name,
        summary_issue_url: null
      })
    } finally {
      preparation.reject(new Error('preparation failed after admission'))
      await backgroundPreparations.stop()
    }
  }
)

test.each([
  { body: '{}'.padEnd(513), status: 413, hint: /too large/ },
  { body: null, status: 408, hint: /timed out/ }
])('dispatch sends HTTP $status before closing the connection', async (input) => {
  const result = await dispatch({ body: input.body })
  expect(result.status).toBe(input.status)
  expect(result.headers.connection).toBe('close')
  expect(result.body).toHaveProperty('ok', false)
  expect(result.body).toHaveProperty('error', expect.stringMatching(input.hint))
  expect(result.oidcVerifier).not.toHaveBeenCalled()
  expect(result.dispatchReview).not.toHaveBeenCalled()
})

test.each([
  { method: 'GET', status: 405, hint: /method/i },
  { body: '{', status: 400, hint: /JSON/ },
  {
    body: JSON.stringify({ ...payload, repo_full_name: '  ' }),
    status: 400,
    hint: /repo_full_name/
  },
  {
    body: JSON.stringify({ ...payload, repo_full_name: 'invalid' }),
    status: 400,
    hint: /repository/i
  },
  { body: JSON.stringify({ ...payload, target_branch: '' }), status: 400, hint: /target_branch/ },
  {
    body: JSON.stringify({ ...payload, correlation_id: undefined }),
    status: 400,
    hint: /correlation_id/
  },
  {
    body: JSON.stringify({ ...payload, correlation_id: 'a'.repeat(129) }),
    status: 400,
    hint: /correlation_id/
  },
  { token: null, status: 401, hint: /Missing GitHub Actions OIDC token/ }
])('dispatch rejects invalid input before verification ($status, $hint)', async (input) => {
  const result = await dispatch(input)
  expect(result.status).toBe(input.status)
  expect(result.body).toHaveProperty('ok', false)
  expect(result.body).toHaveProperty('error', expect.stringMatching(input.hint))
  expect(result.oidcVerifier).not.toHaveBeenCalled()
  expect(result.dispatchReview).not.toHaveBeenCalled()
})

test.each([
  [{ repository: 'octo/other' }, /repository does not match/],
  [{ event_name: 'pull_request' }, /event is not allowed/],
  [{ ref: 'refs/heads/dev' }, /ref does not match/],
  [
    { workflow_ref: workflow.replace('sec-review-bot.yml', 'other.yml') },
    /workflow is not allowed/
  ],
  [
    {
      workflow_ref: workflow.replace('sec-review-bot.yml', 'other.yml'),
      job_workflow_ref: workflow
    },
    /workflow is not allowed/
  ],
  [{ workflow_ref: workflow.replace('/main', '/dev') }, /workflow is not allowed/]
] as const)('dispatch declines incompatible OIDC claims %j', async (claims, hint) => {
  const result = await dispatch({ claims })
  expect(result.status).toBe(403)
  expect(result.body).toHaveProperty('ok', false)
  expect(result.body).toHaveProperty('error', expect.stringMatching(hint))
  expect(result.dispatchReview).not.toHaveBeenCalled()
})

test('dispatch surfaces validation errors and shields internal submission details', async () => {
  const invalid = await dispatch({
    body: JSON.stringify({ ...payload, scan_mode: 'incremental' }),
    submit: async () => {
      throw new RepositoryReviewDispatchValidationError(
        'manual incremental scan requires base_sha.'
      )
    }
  })
  expect(invalid.status).toBe(400)
  expect(invalid.body).toEqual({ ok: false, error: 'manual incremental scan requires base_sha.' })

  const internal = await dispatch({
    submit: async () => {
      throw new Error('internal detail')
    }
  })
  expect(internal.status).toBe(500)
  expect(internal.body).toEqual({ ok: false, error: 'Repository review dispatch failed.' })
})
