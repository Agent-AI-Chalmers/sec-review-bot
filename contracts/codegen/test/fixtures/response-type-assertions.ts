// Compiled against the in-memory generated module by response-types.test.ts.
// Standalone lint cannot resolve that module to check union constituents.
/* oxlint-disable typescript/no-redundant-type-constituents */
import type {
  Failure,
  GetItemOptions,
  HealthResponse,
  OperationOptionsById,
  OperationResponseById,
  Other,
  Shared,
  WithSuccessResponseBodyByStatus
} from './generated.js'

// Keep the equality predicate, but carry both operands into a failed constraint diagnostic.
type Equal<Actual, Expected> =
  (<T>() => T extends Actual ? 1 : 2) extends <T>() => T extends Expected ? 1 : 2
    ? true
    : { actual: Actual; expected: Expected }
type Assert<T extends true> = T
export type Success = Assert<Equal<OperationResponseById['withSuccess'], Shared | Other | void>>
export type Single = Assert<Equal<OperationResponseById['singleSuccess'], Shared>>
export type NoContent = Assert<Equal<OperationResponseById['noContent'], void>>
export type Referenced = Assert<Equal<OperationResponseById['referenced'], Shared>>
export type Status200 = Assert<Equal<WithSuccessResponseBodyByStatus['200'], Shared>>
export type ErrorStatus = Assert<Equal<WithSuccessResponseBodyByStatus['400'], Failure>>
export type HealthSchema = Assert<Equal<HealthResponse, { status: 'ok' }>>
export type HealthBody = Assert<Equal<OperationResponseById['health'], HealthResponse>>
export type Hyphenated = Assert<Equal<OperationResponseById['get-item'], Shared>>
export type HyphenatedOptions = Assert<Equal<OperationOptionsById['get-item'], GetItemOptions>>
export type Options = Assert<Equal<OperationOptionsById['referenced']['path'], { itemId: string }>>
