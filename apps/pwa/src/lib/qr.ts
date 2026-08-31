import jsQR from 'jsqr';

/**
 * Reading a QR code, done in JavaScript rather than by the browser.
 *
 * `BarcodeDetector` would be the obvious way and is the wrong one here: WebKit does not implement
 * it, so on the iPhone this app is drawn for it is simply absent, and a scanner built on it is a
 * scanner that never appears on the one device that matters. jsQR is ~40KB, decodes from pixels,
 * and works the same in every browser and — the part that decides it — over plain `http`.
 */

/** The longest edge we hand the decoder. Beyond this it costs time and finds nothing more. */
const MAX_EDGE = 1024;

function decodeImageData(image: ImageData): string | null {
  // `attemptBoth` covers a code shown as light-on-dark, which is what a terminal QR is: the gateway
  // prints its code in whatever the terminal's colours are, and half of those are inverted.
  const found = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
  const text = found?.data.trim();
  return text ? text : null;
}

/**
 * A canvas sized to a source, capped, with the source drawn into it.
 *
 * Reused for both paths — a video frame and a photograph are the same problem once they are
 * pixels — and reused across frames on the live path, since allocating a 1024² canvas four times a
 * second is how a scanner heats a phone.
 */
export class FrameReader {
  private readonly canvas = document.createElement('canvas');
  private readonly context = this.canvas.getContext('2d', { willReadFrequently: true });

  read(source: CanvasImageSource, width: number, height: number): string | null {
    if (!this.context || width === 0 || height === 0) return null;
    const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.context.drawImage(source, 0, 0, w, h);
    return decodeImageData(this.context.getImageData(0, 0, w, h));
  }
}

/**
 * Reads a QR code out of a photograph.
 *
 * This is the path that works everywhere. A file input asks the operating system for a picture,
 * and the operating system is welcome to open the camera to get one — no `getUserMedia`, so no
 * secure context, so it works on the plain `http` a gateway on a home network is served over.
 */
export async function readQrFromFile(file: Blob): Promise<string | null> {
  const bitmap = await toBitmap(file);
  try {
    return new FrameReader().read(bitmap, bitmap.width, bitmap.height);
  } finally {
    if ('close' in bitmap) bitmap.close();
  }
}

type Bitmap = (ImageBitmap | HTMLImageElement) & { width: number; height: number };

async function toBitmap(file: Blob): Promise<Bitmap> {
  // `createImageBitmap` handles EXIF orientation and decodes off the main thread. Safari has had it
  // since 15, but an `<img>` is a small enough fallback to be worth keeping for anything older.
  if (typeof createImageBitmap === 'function') return await createImageBitmap(file);
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('that image could not be read'));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
