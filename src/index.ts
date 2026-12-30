/**
 * warm-prefix: cache-exact cost accounting for model routing in long agent sessions.
 * Every export is a pure function over plain data, except loadProfile/listProfiles, which
 * read the JSON profiles shipped with the package.
 */
export * from './types.js';
export * from './money.js';
export { TraceError } from './prefix.js';
export {
  parseTrace,
  serializeTrace,
  validateSession,
  validateTurn,
  timeline,
  expandPrompts,
} from './trace.js';
export {
  ProfileError,
  validateProfile,
  parseProfile,
  loadProfile,
  listProfiles,
  findModel,
  lifetimeTtl,
} from './profile.js';
export { replay, reprice, reconcile, InfeasibleError } from './ledger.js';
export type { ReconcileRow, Reconciliation } from './ledger.js';
