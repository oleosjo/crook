import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PairScreen } from './PairScreen';

function render() {
  return renderToStaticMarkup(<PairScreen onPaired={() => {}} onManual={() => {}} />);
}

describe('PairScreen', () => {
  // No camera and no decoder in this environment, which is the same position a desktop browser
  // without BarcodeDetector is in: the paste field has to be the whole way in, not a consolation.
  // The point of the QR is not having to copy a 43 character secret onto a phone, so scanning is
  // offered here even where a live viewfinder is not: this environment has no camera at all.
  it('leads with scanning rather than with a link to paste', () => {
    const markup = render();
    expect(markup).toContain('Scan pairing code');
    expect(markup).toContain('Take a photo of the code');
  });

  it('keeps a pasted link behind a disclosure, for a code that arrived as text', () => {
    const markup = render();
    expect(markup).toContain('Paste a pairing link instead');
    expect(markup).not.toContain('#connect=');
  });

  // The one question this screen exists to answer: the app was paired a minute ago, in the browser.
  it('says why an installed app arrives unpaired', () => {
    expect(render()).toContain('own storage');
  });

  it('keeps a way in for a gateway that has to be typed', () => {
    expect(render()).toContain('Enter the gateway by hand');
  });
});
