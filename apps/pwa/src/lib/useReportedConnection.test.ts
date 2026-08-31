import { describe, expect, it } from 'vitest';
import { reportedConnection } from './useReportedConnection';

describe('reportedConnection', () => {
  it('reports a live connection immediately', () => {
    expect(reportedConnection('connected', true)).toBe('connected');
    expect(reportedConnection('connected', false)).toBe('connected');
  });

  it('says nothing about a drop that has not lasted', () => {
    expect(reportedConnection('connecting', true)).toBeNull();
    expect(reportedConnection('disconnected', true)).toBeNull();
  });

  it('reports a drop once the quiet period is over', () => {
    expect(reportedConnection('connecting', false)).toBe('connecting');
    expect(reportedConnection('disconnected', false)).toBe('disconnected');
  });
});
