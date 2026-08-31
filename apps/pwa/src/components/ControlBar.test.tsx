import type { ConversationControl } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ControlButton, controlActionable } from './ControlBar';

function render(
  control: ConversationControl,
  props: {
    busy?: boolean;
    attachable?: boolean;
    interrupts?: 'prompt' | 'work' | null;
    onAttachPane?: () => void;
  } = {},
) {
  return renderToStaticMarkup(<ControlButton control={control} onTransfer={() => {}} {...props} />);
}

describe('ControlButton', () => {
  it('says an agent is starting when nothing is being handed anywhere', () => {
    const markup = render({
      owner: 'crook',
      state: 'transferring',
      target: null,
      available_targets: [],
    });
    expect(markup).toContain('STARTING');
  });

  it('names a transfer whenever one side is waiting to receive the agent', () => {
    const markup = render({
      owner: 'herdr',
      state: 'transferring',
      target: 'crook',
      available_targets: [],
    });
    expect(markup).toContain('TRANSFERRING');
  });

  it('names a transfer the phone just asked for, before the gateway reports it', () => {
    const markup = render(
      { owner: 'crook', state: 'active', target: null, available_targets: ['herdr'] },
      { busy: true },
    );
    expect(markup).toContain('TRANSFERRING');
  });

  it('offers a pane back without saying anything is wrong with the agent', () => {
    const markup = render(
      {
        owner: 'crook',
        state: 'active',
        target: null,
        available_targets: ['herdr'],
        pane_attached: false,
      },
      { attachable: true, onAttachPane: () => {} },
    );
    expect(markup).toContain('ATTACH PANE');
    // A missing pane costs the conversation nothing, so the handoff stays on offer beside it.
    // Heading for the desk is a return, not a despatch — the agent started there.
    expect(markup).toContain('TRANSFER BACK');
    expect(markup).toContain('aria-label="Herdr"');
  });

  it('keeps the pane offer out of the way when the gateway does not make one', () => {
    const markup = render({
      owner: 'crook',
      state: 'active',
      target: null,
      available_targets: ['herdr'],
      pane_attached: true,
    });
    expect(markup).not.toContain('ATTACH PANE');
  });

  // The desk is mid-prompt: taking the agent throws away what a person was typing, so the
  // button asks before it does, rather than captioning itself and hoping the caption is read.
  it('asks before taking control away from a prompt the desk is waiting on', () => {
    const markup = render(
      { owner: 'herdr', state: 'active', target: null, available_targets: ['crook'] },
      { interrupts: 'prompt' },
    );
    expect(markup).toContain('TRANSFER');
    // Only the handoff to the desk is a return; coming to the phone is not.
    expect(markup).not.toContain('TRANSFER BACK');
    // The destination is the mark, not a word: this one is heading to Crook.
    expect(markup).toContain('aria-label="Crook"');
    // The sheet is not up until the chip is tapped.
    expect(markup).not.toContain('Take control anyway');
  });

  // The button is offered mid-turn now, so the one thing it must not do is take a working agent
  // away from the desk without saying that is what it is about to do.
  it('offers the transfer while the agent is working', () => {
    const markup = render(
      { owner: 'herdr', state: 'active', target: null, available_targets: ['crook'] },
      { interrupts: 'work' },
    );
    expect(markup).toContain('TRANSFER');
    // The destination is the mark, not a word: this one is heading back to Crook.
    expect(markup).toContain('aria-label="Crook"');
    expect(markup).not.toContain('Take control anyway');
  });
});

describe('controlActionable', () => {
  const active = { owner: 'crook', state: 'active', target: null } as const;

  it('is false when there is neither a transfer on offer nor a pane to attach', () => {
    expect(controlActionable({ ...active, available_targets: [] })).toBe(false);
  });

  it('is true while a transfer is in flight, which is the chip that says so', () => {
    expect(controlActionable({ ...active, state: 'transferring', available_targets: [] })).toBe(
      true,
    );
    expect(controlActionable({ ...active, available_targets: [] }, { busy: true })).toBe(true);
  });

  it('is true for a pane offer even with no transfer available', () => {
    expect(controlActionable({ ...active, available_targets: [] }, { attachable: true })).toBe(
      true,
    );
  });

  // Recovery has a strip of its own, so the button draws nothing and its row must not appear.
  it('is false while the session needs recovering', () => {
    expect(
      controlActionable({ ...active, state: 'recovery_required', available_targets: [] }),
    ).toBe(false);
  });
});
