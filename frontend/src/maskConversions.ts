/**
 * Mask images converted from brightness to transparency, kept per file.
 *
 * A mask painted in an image editor is normally a fully opaque black-and-white
 * picture. Reading its alpha channel therefore kept the whole rectangle and the
 * mask appeared to do nothing, which is what "image masks don't work" meant.
 * Here white becomes kept, black becomes cut away and grey lands in between.
 *
 * This lives in its own module rather than in the renderer because the media
 * manager has to drop a conversion when the file behind it is replaced, and
 * importing the renderer from there would close an import cycle.
 */

const cache = new Map<string, HTMLCanvasElement>();

/** Reused for a moving source, which cannot be converted once and kept. */
let scratch: HTMLCanvasElement | null = null;

export function luminanceMask(
  drawable: CanvasImageSource,
  size: { width: number; height: number },
  themeId: string,
  assetPath: string,
  /** False for a GIF or a video: every frame is a different picture. */
  cacheable = true
): CanvasImageSource {
  const key = `${themeId}::${assetPath}::${size.width}x${size.height}`;
  if (cacheable) {
    const cached = cache.get(key);
    if (cached) return cached;
  }

  const canvas = cacheable ? document.createElement("canvas") : (scratch ??= document.createElement("canvas"));
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return drawable;
  ctx.drawImage(drawable, 0, 0, size.width, size.height);

  let pixels: ImageData;
  try {
    pixels = ctx.getImageData(0, 0, size.width, size.height);
  } catch {
    return drawable; // tainted canvas: fall back to the file's own alpha
  }

  const data = pixels.data;
  for (let i = 0; i < data.length; i += 4) {
    const luminance = (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) / 255;
    // A pixel the file already made transparent stays cut away, whatever colour
    // happens to be underneath it.
    data[i + 3] = Math.round(luminance * data[i + 3]);
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
  if (cacheable) cache.set(key, canvas);
  return canvas;
}

/** Converting is slow enough to cache, so a replaced file must drop its copy. */
export function forgetMaskConversions(): void {
  cache.clear();
}
