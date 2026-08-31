import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SettingsSheet } from './SettingsSheet';

function render(config = { baseUrl: 'http://desk:3177', token: 'sekret' }) {
  return renderToStaticMarkup(
    <SettingsSheet
      open
      onClose={() => {}}
      config={config}
      onSave={() => {}}
      diagnostics={false}
      onDiagnosticsChange={() => {}}
      hideNonAgents={false}
      onHideNonAgentsChange={() => {}}
    />,
  );
}

describe('SettingsSheet', () => {
  // The scanner is where someone goes looking for it: re-pointing a working app at another gateway
  // is a settings act, and it should not need the app to be unpaired first.
  it('offers pairing, not only the two fields to type it into', () => {
    const markup = render();
    expect(markup).toContain('Pair with a gateway');
    expect(markup).toContain('Scan a pairing code');
  });

  it('keeps typing a gateway out by hand as the fallback below it', () => {
    const markup = render();
    expect(markup).toContain('Gateway by hand');
    expect(markup).toContain('GATEWAY_SECRET');
  });
});
