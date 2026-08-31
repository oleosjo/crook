export type ControlOwner = 'herdr' | 'crook';

export type OwnershipState =
  | 'HERDR_OWNED'
  | 'ACQUIRING'
  | 'HERDR_DRAINING'
  | 'STANDBY_STARTING'
  | 'CROOK_STARTING'
  | 'CROOK_OWNED'
  | 'RETURN_REQUESTED'
  | 'CROOK_DRAINING'
  | 'NATIVE_STARTING'
  | 'ROLLBACK_TO_HERDR'
  | 'RECOVERY_REQUIRED'
  | 'SESSION_MISSING'
  | 'CONFIG_MISMATCH'
  | 'ORPHANED_PANE'
  | 'SPLIT_BRAIN_DETECTED';

export type LeaseState =
  | 'ACQUIRING'
  | 'HERDR_DRAINING'
  | 'STANDBY_STARTING'
  | 'CROOK_STARTING'
  | 'CROOK_OWNED'
  | 'RETURN_REQUESTED'
  | 'CROOK_DRAINING'
  | 'NATIVE_STARTING'
  | 'ROLLBACK_TO_HERDR';

export type FailureState =
  | 'RECOVERY_REQUIRED'
  | 'SESSION_MISSING'
  | 'CONFIG_MISMATCH'
  | 'ORPHANED_PANE'
  | 'SPLIT_BRAIN_DETECTED';

const FAILURES: readonly FailureState[] = [
  'RECOVERY_REQUIRED',
  'SESSION_MISSING',
  'CONFIG_MISMATCH',
  'ORPHANED_PANE',
  'SPLIT_BRAIN_DETECTED',
];

const OWNERSHIP_TRANSITIONS: Readonly<Record<OwnershipState, readonly OwnershipState[]>> = {
  HERDR_OWNED: ['ACQUIRING', ...FAILURES],
  ACQUIRING: ['HERDR_DRAINING', 'HERDR_OWNED', ...FAILURES],
  HERDR_DRAINING: ['STANDBY_STARTING', 'ROLLBACK_TO_HERDR', ...FAILURES],
  STANDBY_STARTING: ['CROOK_STARTING', 'ROLLBACK_TO_HERDR', ...FAILURES],
  CROOK_STARTING: ['CROOK_OWNED', 'ROLLBACK_TO_HERDR', ...FAILURES],
  CROOK_OWNED: ['RETURN_REQUESTED', ...FAILURES],
  RETURN_REQUESTED: ['CROOK_DRAINING', 'CROOK_OWNED', ...FAILURES],
  CROOK_DRAINING: ['NATIVE_STARTING', 'CROOK_STARTING', 'CROOK_OWNED', ...FAILURES],
  NATIVE_STARTING: ['HERDR_OWNED', ...FAILURES],
  ROLLBACK_TO_HERDR: ['NATIVE_STARTING', 'HERDR_OWNED', ...FAILURES],
  // A failure means Crook lost track, not that the agent is broken. The only way out is back to
  // Herdr ownership, and only on positive observation that the native provider is the sole
  // runtime in the bound pane. No failure state may lead directly to a Crook-owned state.
  RECOVERY_REQUIRED: ['HERDR_OWNED'],
  SESSION_MISSING: ['HERDR_OWNED'],
  CONFIG_MISMATCH: ['HERDR_OWNED'],
  ORPHANED_PANE: ['HERDR_OWNED'],
  SPLIT_BRAIN_DETECTED: ['HERDR_OWNED'],
};

export function canTransition(from: OwnershipState, to: OwnershipState): boolean {
  if (isFailureState(from) && isFailureState(to)) return true;
  return OWNERSHIP_TRANSITIONS[from].includes(to);
}

export function isFailureState(state: OwnershipState): state is FailureState {
  return (
    state === 'RECOVERY_REQUIRED' ||
    state === 'SESSION_MISSING' ||
    state === 'CONFIG_MISMATCH' ||
    state === 'ORPHANED_PANE' ||
    state === 'SPLIT_BRAIN_DETECTED'
  );
}

export function isLeaseState(state: OwnershipState): state is LeaseState {
  return (
    state === 'ACQUIRING' ||
    state === 'HERDR_DRAINING' ||
    state === 'STANDBY_STARTING' ||
    state === 'CROOK_STARTING' ||
    state === 'CROOK_OWNED' ||
    state === 'RETURN_REQUESTED' ||
    state === 'CROOK_DRAINING' ||
    state === 'NATIVE_STARTING' ||
    state === 'ROLLBACK_TO_HERDR'
  );
}

export type StartupReconciliationAction =
  | 'observe_herdr'
  | 'resume_crook'
  | 'rollback_without_mutation'
  | 'inspect_native_stop'
  | 'inspect_standby'
  | 'inspect_runtime_start'
  | 'inspect_runtime_stop'
  | 'confirm_native_start'
  | 'manual_recovery';

export function startupReconciliationAction(state: OwnershipState): StartupReconciliationAction {
  switch (state) {
    case 'HERDR_OWNED':
      return 'observe_herdr';
    case 'CROOK_OWNED':
      return 'resume_crook';
    case 'ACQUIRING':
    case 'RETURN_REQUESTED':
      return 'rollback_without_mutation';
    case 'HERDR_DRAINING':
      return 'inspect_native_stop';
    case 'STANDBY_STARTING':
    case 'ROLLBACK_TO_HERDR':
      return 'inspect_standby';
    case 'CROOK_STARTING':
      return 'inspect_runtime_start';
    case 'CROOK_DRAINING':
      return 'inspect_runtime_stop';
    case 'NATIVE_STARTING':
      return 'confirm_native_start';
    default:
      return 'manual_recovery';
  }
}
