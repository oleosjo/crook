import type { ToolPart } from '@crook/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ToolCard } from './ToolCard';
import { ToolDetail } from './ToolDetail';

function part(overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    id: 'tool-1',
    conversation_id: 'root',
    message_id: null,
    role: 'assistant',
    seq: 1,
    created_at: 1,
    updated_at: 1,
    streaming: false,
    type: 'tool',
    tool: 'Edit',
    call_id: 'call-1',
    title: 'edit SettingsSheet.tsx',
    input: null,
    output: null,
    error: null,
    status: 'completed',
    started_at: null,
    ended_at: null,
    spawned_conversation_id: null,
    ...overrides,
  };
}

describe('ToolCard', () => {
  // `Edit`, `Write` and `Read` all end up naming the same file, so without the tool's own name the
  // card is a filename with a tick beside it.
  it('names the tool on the face of the card', () => {
    const markup = renderToStaticMarkup(
      <ToolCard part={part({ tool: 'Edit', input: { file_path: 'src/ui/SettingsSheet.tsx' } })} />,
    );

    expect(markup).toContain('EDIT');
  });

  // Every call is openable now — the full screen is where input, output and error live, so there
  // is nothing left to gate the affordance on.
  it('offers a way in even when nothing is hidden', () => {
    const markup = renderToStaticMarkup(
      <ToolCard part={part({ tool: 'Bash', title: 'run tests', input: null })} />,
    );

    expect(markup).toContain('›');
    expect(markup).not.toContain('disabled');
  });

  // The peek is a preview, not a second control surface: it says how much is behind the fold and
  // leaves the tap to the card.
  it('clips the diff peek and counts what it cut', () => {
    const markup = renderToStaticMarkup(
      <ToolCard
        part={part({
          tool: 'Bash',
          title: 'git diff',
          output: [
            '@@ -1,20 +1,20 @@',
            ...Array.from({ length: 20 }, (_, index) => `-line ${index}`),
          ].join('\n'),
        })}
      />,
    );

    expect(markup).toContain('more lines');
    expect(markup).not.toContain('show all');
  });

  // An edit is its diff. Making the reader tap to find out what changed withholds the only part
  // of the call that carries meaning.
  it('draws the diff of an edit without being opened', () => {
    const markup = renderToStaticMarkup(
      <ToolCard
        part={part({
          input: {
            file_path: 'src/ui/SettingsSheet.tsx',
            old_string: 'space-y-3 px-4 pb-6',
            new_string: 'flex flex-col gap-3 px-4',
          },
        })}
      />,
    );

    expect(markup).toContain('space-y-3 px-4 pb-6');
    expect(markup).toContain('flex flex-col gap-3 px-4');
    expect(markup).toContain('+1');
    expect(markup).toContain('−1');
  });

  // The bar is where the reader looks first, so it names the subject rather than the adapter's
  // sentence about it — the verb is implied by the mark, and spending width on it is what pushes
  // the filename out of view.
  it('puts the file or the command on the bar in place of the title', () => {
    const edit = renderToStaticMarkup(
      <ToolCard
        part={part({
          title: 'edit SettingsSheet.tsx',
          input: { file_path: '/home/you/crook/src/ui/SettingsSheet.tsx', content: 'x' },
        })}
      />,
    );
    const shell = renderToStaticMarkup(
      <ToolCard
        part={part({ tool: 'Bash', title: 'run tests', input: { command: 'pnpm test auth' } })}
      />,
    );

    expect(edit).toContain('…/ui/SettingsSheet.tsx');
    expect(edit).not.toContain('edit SettingsSheet.tsx');
    expect(shell).toContain('pnpm test auth');
  });

  it('keeps the adapter title when the input names no subject', () => {
    const markup = renderToStaticMarkup(
      <ToolCard part={part({ title: 'think about it', input: { thought: 'hmm' } })} />,
    );

    expect(markup).toContain('think about it');
  });

  it('summarizes a non-edit result in the header', () => {
    const lines = renderToStaticMarkup(
      <ToolCard part={part({ tool: 'Bash', title: 'grep -r foo', output: 'a\nb\nc\nd' })} />,
    );
    const short = renderToStaticMarkup(
      <ToolCard part={part({ tool: 'Bash', title: 'node -e ...', output: '5.6.0' })} />,
    );

    expect(lines).toContain('4 lines');
    expect(short).toContain('5.6.0');
  });

  // The output is the diff itself here, so it belongs on the face of the card rather than behind
  // the toggle — and must not be rendered twice.
  it('promotes output that is already a diff', () => {
    const markup = renderToStaticMarkup(
      <ToolCard
        part={part({
          tool: 'Bash',
          title: 'git diff',
          output: ['@@ -1,2 +1,2 @@', '-before', '+after'].join('\n'),
        })}
      />,
    );

    // The sign is its own gutter column, so the changed text stands alone in the markup.
    expect(markup.match(/>after</g)).toHaveLength(1);
    expect(markup).toContain('>before<');
  });

  it('says nothing about a result for a call still running', () => {
    const markup = renderToStaticMarkup(
      <ToolCard part={part({ status: 'running', output: 'partial' })} />,
    );

    expect(markup).toContain('running');
    expect(markup).not.toContain('1 line');
  });

  // The card is a headline. Nothing that belongs to the full screen is drawn into the transcript
  // behind it, because that is the growing card the full screen replaced.
  it('keeps the output off the card until it is opened', () => {
    const markup = renderToStaticMarkup(
      <ToolCard part={part({ tool: 'Bash', title: 'ls', output: 'a\nb\nc\nd' })} />,
    );

    expect(markup).not.toContain('output');
    expect(markup).not.toContain('<pre');
  });
});

/*
 * The overlay is what a tap mounts. There is no DOM in this suite to tap with — the components are
 * rendered to markup — so what is asserted here is the thing that appears: a fixed layer over the
 * whole screen carrying the parts the card refused to draw.
 */
describe('ToolDetail', () => {
  it('draws the whole call over the screen, not inside the card', () => {
    const markup = renderToStaticMarkup(
      <ToolDetail
        part={part({ tool: 'Bash', title: 'run tests', output: 'ok', error: 'boom' })}
        label="pnpm test auth"
        diff={null}
        showInput={false}
        showOutput
        onClose={() => {}}
      />,
    );

    expect(markup).toContain('fixed inset-0 z-50');
    expect(markup).toContain('BASH');
    expect(markup).toContain('pnpm test auth');
    expect(markup).toContain('boom');
    expect(markup).toContain('ok');
  });

  it('draws the diff whole, with nothing left behind a fold', () => {
    const diff = ['@@ -1,20 +1,20 @@', ...Array.from({ length: 20 }, (_, i) => `-line ${i}`)].join(
      '\n',
    );
    const markup = renderToStaticMarkup(
      <ToolDetail
        part={part()}
        label="SettingsSheet.tsx"
        diff={diff}
        showInput={false}
        showOutput={false}
        onClose={() => {}}
      />,
    );

    expect(markup).toContain('line 19');
    expect(markup).not.toContain('more lines');
    expect(markup).not.toContain('max-height');
  });

  it('offers the way into a subagent when the call spawned one', () => {
    const markup = renderToStaticMarkup(
      <ToolDetail
        part={part({ spawned_conversation_id: 'sub-1' })}
        label="explore the repo"
        diff={null}
        showInput={false}
        showOutput={false}
        onClose={() => {}}
        onOpenConversation={() => {}}
      />,
    );

    expect(markup).toContain('OPEN SUBAGENT');
  });
});
