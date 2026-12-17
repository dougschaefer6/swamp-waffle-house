/**
 * Image decoding and colored-dot detection for storm-status maps. Pure apart
 * from the decoders; works on RGBA pixel arrays.
 */
import jpeg from "npm:@jimp/jpeg-js@2.3.1";
import { decode as decodePng } from "npm:fast-png@8.0.0";

/** Decoded image as 8-bit RGBA. */
export interface Rgba {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Width and height from a PNG's IHDR chunk, read before decompressing. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 24) throw new Error("PNG too short to hold a header");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/**
 * Decode a JPEG or PNG by its magic bytes into 8-bit RGBA. Image dimensions
 * are checked against `maxPixels` before any pixel data is inflated, so a
 * small compressed file cannot expand into gigabytes.
 */
export function decodeImage(bytes: Uint8Array, maxPixels = 40_000_000): Rgba {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const img = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: maxPixels / 1e6,
      maxMemoryUsageInMB: Math.ceil((maxPixels * 4) / 1e6) + 64,
    });
    return {
      width: img.width,
      height: img.height,
      data: img.data as Uint8Array,
    };
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    const size = pngSize(bytes);
    if (size.width * size.height > maxPixels) {
      throw new Error(
        `PNG is ${size.width}x${size.height}, over the ${maxPixels}-pixel limit`,
      );
    }
    const png = decodePng(bytes);
    const n = png.width * png.height;
    const out = new Uint8Array(n * 4);
    if (png.palette) {
      // Palette images may pack 1, 2 or 4 bits per pixel, rows byte-aligned.
      const pal = png.palette;
      const depth = png.depth;
      const raw = png.data as Uint8Array;
      const rowBytes = Math.ceil((png.width * depth) / 8);
      const mask = (1 << depth) - 1;
      for (let y = 0; y < png.height; y++) {
        for (let x = 0; x < png.width; x++) {
          let idx: number;
          if (depth === 8) idx = raw[y * png.width + x];
          else {
            const bit = x * depth;
            const byte = raw[y * rowBytes + (bit >> 3)];
            idx = (byte >> (8 - depth - (bit & 7))) & mask;
          }
          const p = pal[idx] ?? [0, 0, 0];
          const i = (y * png.width + x) * 4;
          out[i] = p[0];
          out[i + 1] = p[1];
          out[i + 2] = p[2];
          out[i + 3] = p.length > 3 ? p[3] : 255;
        }
      }
      return { width: png.width, height: png.height, data: out };
    }
    if (png.depth < 8) {
      throw new Error(
        `Unsupported PNG: ${png.depth}-bit grayscale (maps are color images)`,
      );
    }
    const ch = png.channels;
    const src = png.data as Uint8Array | Uint16Array;
    const shift = png.depth === 16 ? 8 : 0;
    for (let i = 0, j = 0; i < n; i++, j += ch) {
      const g = src[j] >> shift;
      if (ch >= 3) {
        out[i * 4] = g;
        out[i * 4 + 1] = src[j + 1] >> shift;
        out[i * 4 + 2] = src[j + 2] >> shift;
      } else {
        out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = g;
      }
      out[i * 4 + 3] = ch === 4
        ? src[j + 3] >> shift
        : ch === 2
        ? src[j + 1] >> shift
        : 255;
    }
    return { width: png.width, height: png.height, data: out };
  }
  throw new Error("Unsupported image format (expected JPEG or PNG)");
}

/** A status color on the map. */
export type DotColor = "green" | "yellow" | "red";

/** Hue band (degrees) and minimum saturation/value for one dot color. */
export interface ColorBand {
  hueMin: number;
  hueMax: number;
  satMin: number;
  valMin: number;
}

/**
 * Default bands. Red wraps around 0 degrees, so its band is given as
 * hueMin > hueMax. JPEG fringing is why saturation floors are moderate.
 */
export const DEFAULT_BANDS: Record<DotColor, ColorBand> = {
  red: { hueMin: 340, hueMax: 15, satMin: 0.45, valMin: 0.35 },
  yellow: { hueMin: 40, hueMax: 70, satMin: 0.45, valMin: 0.55 },
  green: { hueMin: 85, hueMax: 165, satMin: 0.35, valMin: 0.3 },
};

/** HSV with hue in degrees and s, v in 0..1. */
export function rgbToHsv(
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max === 0 ? 0 : d / max, max / 255];
}

function inBand(h: number, s: number, v: number, b: ColorBand): boolean {
  if (s < b.satMin || v < b.valMin) return false;
  return b.hueMin <= b.hueMax
    ? h >= b.hueMin && h <= b.hueMax
    : h >= b.hueMin || h <= b.hueMax;
}

/** One detected dot, or a blob of overlapping dots. */
export interface Dot {
  color: DotColor;
  x: number;
  y: number;
  area: number;
  /** Estimated dots in the blob: 1 for a single dot. */
  count: number;
}

/**
 * Find colored dots. Pixels are classed by hue band, grouped into
 * 8-connected components per color, and components outside the size limits
 * dropped (specks, and big shapes such as a storm cone or a legend box). A
 * component well over the typical dot area is counted as several overlapping
 * dots.
 */
export function detectDots(
  img: Rgba,
  bands: Record<DotColor, ColorBand> = DEFAULT_BANDS,
  opts: { minArea?: number; maxArea?: number } = {},
): { dots: Dot[]; dotArea: number } {
  const { width: w, height: h, data } = img;
  const cls = new Uint8Array(w * h); // 0 none, 1 red, 2 yellow, 3 green
  const colors: DotColor[] = ["red", "yellow", "green"];
  for (let i = 0; i < w * h; i++) {
    if (data[i * 4 + 3] < 128) continue;
    const [hh, s, v] = rgbToHsv(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
    for (let c = 0; c < 3; c++) {
      if (inBand(hh, s, v, bands[colors[c]])) {
        cls[i] = c + 1;
        break;
      }
    }
  }
  const minArea = opts.minArea ?? 6;
  const maxArea = opts.maxArea ?? Math.max(400, Math.round(w * h * 0.002));
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const raw: Omit<Dot, "count">[] = [];
  for (let start = 0; start < w * h; start++) {
    const c = cls[start];
    if (!c || seen[start]) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let area = 0, sx = 0, sy = 0;
    while (top) {
      const p = stack[--top];
      const px = p % w, py = (p - px) / w;
      area++;
      sx += px;
      sy += py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if ((dx || dy) && nx >= 0 && nx < w) {
            const q = ny * w + nx;
            if (!seen[q] && cls[q] === c) {
              seen[q] = 1;
              stack[top++] = q;
            }
          }
        }
      }
    }
    if (area >= minArea && area <= maxArea) {
      raw.push({ color: colors[c - 1], x: sx / area, y: sy / area, area });
    }
  }
  // Typical dot area: a low percentile of the blobs, recomputed after
  // dropping blobs under half of it, so a crowd of glyph fragments can't
  // drag the estimate down to glyph size.
  const pct = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length * 0.4)] : 0;
  };
  const all = raw.map((d) => d.area);
  let dotArea = pct(all);
  for (let pass = 0; pass < 2 && dotArea; pass++) {
    const kept = all.filter((a) => a >= dotArea * 0.5);
    dotArea = kept.length ? pct(kept) : dotArea;
  }
  // Blobs much smaller than a dot are glyph fragments or edge noise, not
  // stores; drop them so they can't be read as a store's color.
  const dots = raw
    .filter((d) => !dotArea || d.area >= dotArea * 0.5)
    .map((d) => ({
      ...d,
      count: dotArea ? Math.max(1, Math.round(d.area / dotArea)) : 1,
    }));
  return { dots, dotArea };
}
