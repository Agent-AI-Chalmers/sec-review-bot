import { expect, test } from 'vitest'

import { InvalidPreparationInputError } from '../../src/review-runs/preparation-failure.ts'
import {
  parseIssuePreparationInput,
  parsePullRequestPreparationInput
} from '../../src/review-runs/preparation-input.ts'
import { issueInput, prInput, trusted_default_branch } from './preparation-fixtures.ts'

test('extracted issue input survives persistence with unknown logins and empty metadata', () => {
  const input = issueInput()
  const json: unknown = JSON.parse(JSON.stringify(input))
  expect(parseIssuePreparationInput(json)).toStrictEqual(input)
})

test('extracted PR snapshot survives persistence without changing its push window', () => {
  const input = prInput()
  expect(parsePullRequestPreparationInput(JSON.parse(JSON.stringify(input)))).toStrictEqual(input)
})

test('issue recovery rejects invalid event and policy values', () => {
  for (const [field, value] of [
    ['event_type', 'synchronize'],
    ['event_type', undefined],
    ['review_objective', 'unknown'],
    ['review_objective', undefined],
    ['test_changes', 'sometimes'],
    ['test_changes', undefined],
    ['open_pr', 'true'],
    ['open_pr', undefined]
  ]) {
    expect(() => parseIssuePreparationInput({ ...issueInput(), [field!]: value })).toThrow(
      InvalidPreparationInputError
    )
  }
})

test('PR recovery validates references and policies before performing GitHub work', () => {
  const input = {
    ...prInput(),
    pr: undefined,
    pr_reference: { owner_login: 'octo', repo_name: 'example', pr_number: 7 }
  }
  expect(parsePullRequestPreparationInput(JSON.parse(JSON.stringify(input)))).toStrictEqual({
    kind: input.kind,
    pr_reference: input.pr_reference,
    trusted_default_branch,
    event_type: 'synchronize',
    test_changes: null
  })
  for (const pr_number of ['7', null, 0, -1, 1.5]) {
    expect(() =>
      parsePullRequestPreparationInput({
        ...input,
        pr_reference: { ...input.pr_reference, pr_number }
      })
    ).toThrow(InvalidPreparationInputError)
  }
  for (const changes of [
    { event_type: 'typo' },
    { test_changes: false },
    { pr: null },
    { pr_reference: null }
  ]) {
    expect(() => parsePullRequestPreparationInput({ ...input, ...changes })).toThrow(
      InvalidPreparationInputError
    )
  }
})

test('old reference checkpoints recover their captured snapshot rather than the reference', () => {
  const input = prInput()
  expect(
    parsePullRequestPreparationInput({
      ...input,
      pr_reference: { owner_login: 'octo', repo_name: 'example', pr_number: 7 }
    })
  ).toStrictEqual(input)
})
