import { useCallback, useRef, useState } from 'react';
import type { GatewayConfig } from '../lib/config';
import { readPairingText } from '../lib/pairing';
import { readQrFromFile } from '../lib/qr';
import { scanSupport, useQrScan } from '../lib/useQrScan';
import { Btn, LABEL, NOTE } from './rig';

interface PairingInputProps {
  onPaired: (config: GatewayConfig) => void;
  /** What the primary action is called here. The two screens ask for it in different words. */
  scanLabel?: string;
}

/**
 * Scan the pairing QR the gateway printed.
 *
 * One control in two places, because pairing is asked for twice and for different reasons: once by
 * an app that has never been paired, and again by someone re-pointing a working app at another
 * gateway. Those are the same three steps — read a code, decode it, save it — and a second
 * implementation of them would be a second set of failure messages to keep true.
 *
 * Scanning is always on offer, by one of two routes. A live viewfinder needs a secure context, and
 * a gateway on a home network is served over plain `http`, so where that is not available the
 * photograph route takes over: the operating system's own camera app, reached through a file
 * input, which is subject to none of it. Both end in the same decoder. Typing a link is kept for a
 * gateway that arrived as text, and is deliberately last — the point of the QR is not having to.
 */
export function PairingInput({ onPaired, scanLabel = 'Scan pairing code' }: PairingInputProps) {
  const [scanning, setScanning] = useState(false);
  const [text, setText] = useState('');
  const [typing, setTyping] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const photo = useRef<HTMLInputElement>(null);
  const live = scanSupport() === 'supported';

  const accept = useCallback(
    (raw: string): boolean => {
      const config = readPairingText(raw);
      if (!config) {
        setFailure('That code is not a Crook pairing code.');
        return false;
      }
      setText('');
      setFailure(null);
      onPaired(config);
      return true;
    },
    [onPaired],
  );

  /*
   * A code the camera read but the app cannot use is worth stopping for. Left running, the scanner
   * would re-read the same wrong QR several times a second and the screen would say nothing at all.
   */
  const onRead = useCallback(
    (raw: string) => {
      if (!accept(raw)) setScanning(false);
    },
    [accept],
  );

  const { error: cameraError } = useQrScan(video, scanning, onRead);

  /** The photograph route: whatever the camera app hands back, decoded here. */
  const onPhoto = async (file: File | undefined) => {
    if (!file) return;
    setFailure(null);
    try {
      const found = await readQrFromFile(file);
      if (found === null) {
        setFailure('No QR code in that photo. Fill the frame with the code and try again.');
        return;
      }
      accept(found);
    } catch {
      setFailure('That photo could not be read.');
    }
  };

  if (scanning) {
    return (
      <div className="flex flex-col gap-3">
        {/*
          `playsInline` and `muted` are what keep iOS from taking the video fullscreen, which would
          put the camera over the whole app with a system chrome we do not control.
        */}
        <video
          ref={video}
          playsInline
          muted
          aria-label="camera"
          className="aspect-square w-full rounded-[10px] border border-edge bg-black object-cover"
        />
        <p className={`${LABEL} text-center`}>Point at the QR code</p>
        {cameraError ? <p className="text-[13px] text-fail-text">{cameraError}</p> : null}
        <Btn onClick={() => setScanning(false)} className="w-full">
          Cancel
        </Btn>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {/*
        `capture` asks for the camera rather than the photo library, and is a hint rather than a
        rule — a phone that offers the library too is offering something useful, since a code
        screenshotted or sent from the desk machine pairs just as well as one photographed.
      */}
      <input
        ref={photo}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={event => {
          void onPhoto(event.target.files?.[0]);
          // Cleared so that photographing the same code twice fires a second change event.
          event.target.value = '';
        }}
      />
      <Btn
        tone="go"
        size="lg"
        onClick={() => {
          setFailure(null);
          if (live) setScanning(true);
          else photo.current?.click();
        }}
        className="w-full"
      >
        {scanLabel}
      </Btn>
      <p className={NOTE}>
        {live
          ? 'Point the camera at the code the gateway printed in your terminal.'
          : 'Opens the camera. Take a photo of the code the gateway printed in your terminal.'}
      </p>

      {failure ? <p className="text-[13px] text-fail-text">{failure}</p> : null}

      {/*
        Behind a disclosure, because it is the route nobody should need: the QR carries a 43
        character secret, and the reason it exists is that copying one onto a phone by hand is not
        something to ask of anyone.
      */}
      {typing ? (
        <div className="flex flex-col gap-2.5">
          <label htmlFor="pairing-link" className={`${LABEL} text-left`}>
            Pairing link
          </label>
          <input
            id="pairing-link"
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={text}
            onChange={event => {
              setText(event.target.value);
              setFailure(null);
            }}
            placeholder="http://…/#connect=…"
            className="w-full rounded-[9px] border border-border bg-surface px-3 py-2.5 font-mono text-base text-text placeholder:text-dim focus:border-edge focus:outline-none"
          />
          <Btn disabled={text.trim().length === 0} onClick={() => accept(text)} className="w-full">
            Pair
          </Btn>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setTyping(true)}
          className={`${LABEL} self-start underline underline-offset-4`}
        >
          Paste a pairing link instead
        </button>
      )}
    </div>
  );
}
