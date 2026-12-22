import { runInNewContext } from 'node:vm'

import { expect, test } from 'vitest'

import { asErrorMessage, asErrorWithResponse } from '../../src/utils/error-utils.js'

test('asErrorMessage reads errors from another realm', () => {
  const error: unknown = runInNewContext('new Error("Request failed")')

  expect(asErrorMessage(error)).toBe('Request failed')
})

test.each([
  [new Error('Request failed'), 'Request failed'],
  ['Request failed', 'Request failed'],
  [null, 'null'],
  [{ message: 'detail' }, '[object Object]']
])('asErrorMessage preserves local errors and non-error fallbacks: %s', (error, expected) => {
  expect(asErrorMessage(error)).toBe(expected)
})

test('asErrorMessage does not treat an inherited Error prototype as an error brand', () => {
  const error: unknown = Object.assign(Object.create(Error.prototype), { message: 'detail' })

  expect(asErrorMessage(error)).toBe('Error: detail')
})

test('asErrorWithResponse reads an Octokit top-level status', () => {
  const error = Object.assign(new Error('Not Found'), { status: 404 })

  expect(asErrorWithResponse(error).status).toBe(404)
})

test('asErrorWithResponse falls back to a response status', () => {
  const error = Object.assign(new Error('Validation Failed'), {
    response: {
      status: 422,
      headers: {},
      data: { message: 'Validation Failed' }
    }
  })

  expect(asErrorWithResponse(error).status).toBe(422)
})

test('asErrorWithResponse retains another realm error and its GitHub response fields', () => {
  const error: unknown = runInNewContext(`Object.assign(new Error('Validation Failed'), {
    response: {
      status: 422,
      headers: { 'retry-after': '5' },
      data: { message: 'Invalid input', errors: ['missing field'] }
    }
  })`)

  expect(asErrorWithResponse(error)).toEqual({
    message: 'Validation Failed',
    name: 'Error',
    status: 422,
    response: {
      status: 422,
      headers: { 'retry-after': '5' },
      data: { message: 'Invalid input', errors: ['missing field'] }
    }
  })
})
