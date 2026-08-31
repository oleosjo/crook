import type { PermissionPart } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PermissionCard } from './PermissionCard';

function permission(overrides: Partial<PermissionPart> = {}): PermissionPart {
  const now = Date.now();
  return {
    id: 'part-1',
    conversation_id: 'root',
    message_id: 'message-1',
    role: 'assistant',
    seq: 1,
    created_at: now,
    updated_at: now,
    streaming: false,
    type: 'permission',
    permission_id: 'perm-1',
    prompt: 'Run a shell command?',
    detail: 'rm -rf node_modules && pnpm install',
    detail_format: 'code',
    state: 'pending',
    answered_with: null,
    expires_at: null,
    choices: [],
    options: [
      { id: 'allow', label: 'Allow once', tone: 'affirm' },
      { id: 'allow_always', label: 'Always allow', tone: 'secondary' },
      { id: 'deny', label: 'Cancel', tone: 'reject' },
    ],
    ...overrides,
  } as PermissionPart;
}

describe('PermissionCard', () => {
  it('offers every answer the gateway gave', () => {
    const markup = renderToStaticMarkup(
      <PermissionCard permission={permission()} onRespond={() => {}} />,
    );
    expect(markup).toContain('Allow once');
    expect(markup).toContain('Always allow');
    expect(markup).toContain('Cancel');
  });

  /*
   * Option labels come from the provider. Appending Crook's own wording to one
   * produced sentences ("Cancel — the agent stops here") that read as the
   * provider's copy but were not, and would have been nonsense for any provider
   * whose reject option is not a verb.
   */
  it('keeps the consequence of denying off the provider label', () => {
    const markup = renderToStaticMarkup(
      <PermissionCard permission={permission()} onRespond={() => {}} />,
    );
    expect(markup).not.toContain('Cancel — the agent stops here');
    expect(markup).toContain('The agent stops here.');
  });

  it('says the ask expired rather than leaving a live-looking button', () => {
    const markup = renderToStaticMarkup(
      <PermissionCard permission={permission({ state: 'expired' })} onRespond={() => {}} />,
    );
    expect(markup).toContain('PERMISSION EXPIRED');
    expect(markup).toContain('disabled');
  });
});
