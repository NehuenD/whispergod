/**
 * The decision contract is defined in `@whispergod/core` so domain logic can
 * depend on it without a core → providers edge. Re-exported here so callers can
 * keep importing decision types from the providers package.
 */
export type {
  NoulQuestion,
  ChoiceQuestion,
  ScoreQuestion,
  DecisionQuestion,
  NoulAnswer,
  ChoiceAnswer,
  ScoreAnswer,
  DecisionAnswer,
  DecisionInput,
  DecisionResult,
  DecisionProvider,
} from '@whispergod/core';

export { DecisionError } from '@whispergod/core';
