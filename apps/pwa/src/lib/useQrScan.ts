import { type RefObject, useEffect, useState } from 'react';
import { FrameReader } from './qr';

/**
 * Whether a live viewfinder is possible here.
 *
 * `insecure` is told apart from `unsupported` because it is the case a phone on a LAN actually
 * hits, and it is the one with a fix: cameras are behind a secure context, so `http://desk:5174`
 * cannot open a live one however capable the browser is. Neither answer takes scanning away — the
 * photograph path in {@link readQrFromFile} works in all three — they only decide whether the
 * camera runs inside the page or in the operating system's own camera app.
 */
export type ScanSupport = 'supported' | 'insecure' | 'unsupported';

export function scanSupport(): ScanSupport {
  if (typeof window === 'undefined') return 'unsupported';
  // Checked before the camera itself: `navigator.mediaDevices` is simply absent outside a secure
  // context, so the capability test cannot tell the two apart on its own.
  if (window.isSecureContext === false) return 'insecure';
  return typeof navigator.mediaDevices?.getUserMedia === 'function' ? 'supported' : 'unsupported';
}

/** How often frames are looked at. Fast enough to feel instant, slow enough to not cook a phone. */
const INTERVAL_MS = 250;

/**
 * Runs the camera into a `<video>` and reports the first QR code it can read.
 *
 * Only ever reports once. A pairing payload applied twice is the same payload, but the second
 * report would arrive after the caller has navigated away from the screen holding this, and a
 * state update into a screen that is gone is a bug waiting for a slow phone to find it.
 *
 * The stream is stopped on the way out on every path — an unmount, an error, a successful read.
 * A camera left running is the indicator light staying on after the app has moved on, which reads
 * as the app watching you, and on a phone it is also the battery.
 */
export function useQrScan(
  video: RefObject<HTMLVideoElement | null>,
  active: boolean,
  onRead: (text: string) => void,
): { error: string | null } {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    setError(null);

    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let done = false;

    const stop = () => {
      done = true;
      if (timer !== null) clearInterval(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };

    const reader = new FrameReader();
    const read = (element: HTMLVideoElement) => {
      if (done || element.readyState < element.HAVE_CURRENT_DATA) return;
      const text = reader.read(element, element.videoWidth, element.videoHeight);
      if (text === null || done) return;
      stop();
      onRead(text);
    };

    void (async () => {
      try {
        // `environment` is the back camera, which is the one pointed at a screen holding a QR.
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
        });
        const element = video.current;
        if (done || !element) {
          stop();
          return;
        }
        element.srcObject = stream;
        // iOS will not play an inline video that was not asked to; muted+playsInline are set on the
        // element itself, and this is the ask.
        await element.play();
        timer = setInterval(() => read(element), INTERVAL_MS);
      } catch (caught) {
        stop();
        setError(
          caught instanceof DOMException && caught.name === 'NotAllowedError'
            ? 'Camera access was declined. Take a photo of the code instead.'
            : 'The camera could not be opened. Take a photo of the code instead.',
        );
      }
    })();

    return stop;
  }, [active, video, onRead]);

  return { error };
}
