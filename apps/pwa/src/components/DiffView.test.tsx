import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DiffView } from './DiffView';

const PREAMBLE = [
  'diff --git a/src/App.tsx b/src/App.tsx',
  'index 1a2b3c4..5d6e7f8 100644',
  '--- a/src/App.tsx',
  '+++ b/src/App.tsx',
].join('\n');

const DIFF = `${PREAMBLE}
@@ -12,7 +12,7 @@ export function App() {
   const [open, setOpen] = useState(false);
   const config = useConfig();
-  return <Shell config={config} />;
+  return <Shell config={config} open={open} />;
 }
`;

/*
 * The peek is a few lines tall, so what it opens on is most of what the reader gets. These pin
 * where it starts rather than how it looks: the provenance header is the part that was crowding
 * out the change.
 */
describe('what a collapsed diff opens on', () => {
  it('skips the file header and starts at the change', () => {
    const markup = renderToStaticMarkup(<DiffView bare text={DIFF} collapsedHeightRem={8} />);
    expect(markup).not.toContain('diff --git');
    expect(markup).not.toContain('1a2b3c4');
    expect(markup).toContain('@@ -12,7 +12,7 @@');
    expect(markup).toContain('open={open}');
  });

  it('shows the whole diff, header and all, when it is not capped', () => {
    const markup = renderToStaticMarkup(<DiffView bare text={DIFF} collapsedHeightRem={null} />);
    expect(markup).toContain('diff --git');
  });

  it('leaves text with no hunks where it is', () => {
    const plain = 'Applied 1 edit to src/App.tsx';
    const markup = renderToStaticMarkup(<DiffView bare text={plain} collapsedHeightRem={8} />);
    expect(markup).toContain('Applied 1 edit');
  });
});
