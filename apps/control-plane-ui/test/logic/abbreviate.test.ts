import { expect, test } from 'vitest'

import { abbreviate } from '../../browser/shared/format.js'

test.each([
  ['run-42', 'run-42'],
  ['0123456789ab', '0123456789ab'],
  ['0123456789abcdef', '01234567…cdef']
])('abbreviates %s only when characters would be omitted', (value, expected) => {
  expect(abbreviate(value, 8, 4)).toBe(expected)
})
