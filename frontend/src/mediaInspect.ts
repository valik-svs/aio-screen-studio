import type { AssetKind, FitMode, MaskChannel } from "./themeDocument";

/** Whether a picture has see-through parts. Unreadable files count as solid. */
async function hasTransparency(file: File): Promise<boolean> {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bitmap, 0, 0, 64, 64);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, 64, 64);
    for (let alpha = 3; alpha < data.length; alpha += 4) if (data[alpha] < 250) return true;
  } catch {
    // Not a picture the browser can decode here; the import reports real errors.
  }
  return false;
}

/** A cut-out PNG masks by its transparency; a solid picture by its light and dark. */
export async function guessMaskChannel(file: File, kind: AssetKind): Promise<MaskChannel> {
  return kind !== "video" && (await hasTransparency(file)) ? "alpha" : "luminance";
}

/** A photo or a video fills the screen; a logo with transparent edges is shown whole. */
export async function guessFit(file: File, kind: AssetKind): Promise<FitMode> {
  return kind !== "video" && (await hasTransparency(file)) ? "contain" : "cover";
}
