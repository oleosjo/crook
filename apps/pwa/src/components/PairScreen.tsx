import type { GatewayConfig } from '../lib/config';
import { CrookMark } from './icons';
import { PairingInput } from './PairingInput';
import { LABEL, NOTE } from './rig';

interface PairScreenProps {
  onPaired: (config: GatewayConfig) => void;
  /** The way in for a gateway that has to be typed out by hand. */
  onManual: () => void;
}

/**
 * The first thing an unpaired app shows, and on a phone usually the first thing it shows twice.
 *
 * An installed web app does not inherit the browser's storage, so pairing in Safari and then
 * adding Crook to the Home Screen produces a second, empty app — the pairing did not travel, and
 * nothing about the launch says why. So this screen assumes it is being read by someone who
 * already paired once and is looking at an app that does not know it: it says so, and puts the QR
 * back within reach rather than treating a re-pair as an error state.
 */
export function PairScreen({ onPaired, onManual }: PairScreenProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 bg-bg p-8 pb-[max(2rem,var(--safe-bottom))] pt-[max(2rem,var(--safe-top))] text-center text-text">
      <CrookMark className="h-14 w-14 text-go" />
      <div className="flex flex-col gap-1.5">
        <h1 className="font-mono text-lg font-bold tracking-[0.2em]">CROOK</h1>
        <p className={NOTE}>
          Scan the pairing code your gateway printed to watch and steer your agents from here.
        </p>
      </div>

      <div className="w-full max-w-xs text-left">
        <PairingInput onPaired={onPaired} />
      </div>

      {/*
        Said here rather than in a help page, because this screen is where the question is asked:
        someone who paired in the browser and installed the app afterwards is looking at what
        appears to be a failure, and the explanation is one sentence long.
      */}
      <p className={`${NOTE} max-w-xs text-balance`}>
        An app added to the Home Screen starts with its own storage, so a gateway paired in the
        browser has to be paired again here — once.
      </p>

      <button type="button" onClick={onManual} className={`${LABEL} underline underline-offset-4`}>
        Enter the gateway by hand
      </button>
    </div>
  );
}
