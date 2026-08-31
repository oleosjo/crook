import { describe, expect, it } from 'vitest';
import { canTransition, startupReconciliationAction } from './state-machine';

describe('ownership state machine', () => {
  it('classifies every crash window without treating ambiguity as healthy ownership', () => {
    expect(startupReconciliationAction('ACQUIRING')).toBe('rollback_without_mutation');
    expect(startupReconciliationAction('HERDR_DRAINING')).toBe('inspect_native_stop');
    expect(startupReconciliationAction('STANDBY_STARTING')).toBe('inspect_standby');
    expect(startupReconciliationAction('CROOK_STARTING')).toBe('inspect_runtime_start');
    expect(startupReconciliationAction('CROOK_DRAINING')).toBe('inspect_runtime_stop');
    expect(startupReconciliationAction('NATIVE_STARTING')).toBe('confirm_native_start');
    expect(startupReconciliationAction('ROLLBACK_TO_HERDR')).toBe('inspect_standby');
    expect(startupReconciliationAction('RECOVERY_REQUIRED')).toBe('manual_recovery');
  });

  it('allows intended rollback and failure edges but rejects unsafe jumps', () => {
    expect(canTransition('CROOK_STARTING', 'ROLLBACK_TO_HERDR')).toBe(true);
    expect(canTransition('HERDR_DRAINING', 'SPLIT_BRAIN_DETECTED')).toBe(true);
    expect(canTransition('ACQUIRING', 'CROOK_OWNED')).toBe(false);
    expect(canTransition('NATIVE_STARTING', 'CROOK_OWNED')).toBe(false);
    // A failure state may only be left by returning to read-only Herdr observation, never by
    // jumping straight back to a Crook-owned runtime.
    expect(canTransition('RECOVERY_REQUIRED', 'HERDR_OWNED')).toBe(true);
    expect(canTransition('RECOVERY_REQUIRED', 'CROOK_OWNED')).toBe(false);
    expect(canTransition('SPLIT_BRAIN_DETECTED', 'CROOK_STARTING')).toBe(false);
  });
});
