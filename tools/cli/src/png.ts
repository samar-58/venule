/**
 * Zero-dependency PNG decoder, resizer, compositor, and encoder built on Node's `node:zlib`.
 * Supports standard 8-bit and 16-bit non-interlaced PNGs (grayscale, RGB, palette, gray+alpha, RGBA)
 * so app icon and splash generation works identically on macOS, Linux CI, and Windows.
 */
import { deflateSync, inflateSync } from "node:zlib";

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  /** Tightly packed RGBA bytes (`width * height * 4`). */
  readonly data: Uint8Array;
}

export type RgbaColor = readonly [r: number, g: number, b: number, a: number];

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>> 0
  );
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Parses `#RRGGBB` or Android-style `#AARRGGBB` hex colors into RGBA bytes. */
export function parseHexColor(hex: string): RgbaColor {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (clean.length === 6 && /^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
      255,
    ];
  }
  if (clean.length === 8 && /^[0-9a-fA-F]{8}$/.test(clean)) {
    return [
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
      Number.parseInt(clean.slice(6, 8), 16),
      Number.parseInt(clean.slice(0, 2), 16),
    ];
  }
  throw new Error(`Invalid hex color: ${JSON.stringify(hex)}`);
}

/** Formats `#RRGGBB` or `#AARRGGBB` into normalized `#RRGGBB` (dropping alpha) or `#AARRGGBB`. */
export function normalizeHexRgb(hex: string): string {
  const [r, g, b] = parseHexColor(hex);
  const toHex = (value: number) => value.toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function solidImage(width: number, height: number, color: RgbaColor): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = color[0];
    data[i + 1] = color[1];
    data[i + 2] = color[2];
    data[i + 3] = color[3];
  }
  return { width, height, data };
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  if (bytes.length < 33) throw new Error("PNG data is too short");
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("Invalid PNG signature");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let hasIhdr = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readU32(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error(`Truncated PNG chunk ${type}`);
    const chunk = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      if (length !== 13) throw new Error("Invalid PNG IHDR chunk length");
      width = readU32(chunk, 0);
      height = readU32(chunk, 4);
      bitDepth = chunk[8]!;
      colorType = chunk[9]!;
      const compression = chunk[10]!;
      const filter = chunk[11]!;
      interlace = chunk[12]!;
      if (width === 0 || height === 0) throw new Error("PNG dimensions must be positive");
      if (compression !== 0 || filter !== 0) throw new Error("Unsupported PNG compression or filter method");
      if (interlace !== 0) throw new Error("Interlaced PNG images are not supported; export a standard non-interlaced PNG");
      if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`Unsupported PNG bit depth: ${bitDepth} (expected 8 or 16)`);
      if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`Unsupported PNG color type: ${colorType}`);
      if (colorType === 3 && bitDepth !== 8) throw new Error("Indexed PNG icons must use 8-bit depth");
      hasIhdr = true;
    } else if (type === "PLTE") {
      palette = chunk;
    } else if (type === "tRNS") {
      trns = chunk;
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!hasIhdr) throw new Error("PNG is missing IHDR chunk");
  if (idatChunks.length === 0) throw new Error("PNG is missing IDAT chunk");

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;

  const compressed = Buffer.concat(idatChunks);
  const raw = inflateSync(compressed);
  const expectedLength = height * (stride + 1);
  if (raw.length < expectedLength) {
    throw new Error(`Decompressed PNG data too short (${raw.length} < ${expectedLength})`);
  }

  const unfiltered = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[y * (stride + 1)]!;
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[rowIn + x]!;
      const a = x >= bpp ? unfiltered[rowOut + x - bpp]! : 0;
      const b = y > 0 ? unfiltered[rowOut - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? unfiltered[rowOut - stride + x - bpp]! : 0;
      let recon = value;
      if (filterType === 1) recon = (value + a) & 0xff;
      else if (filterType === 2) recon = (value + b) & 0xff;
      else if (filterType === 3) recon = (value + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) recon = (value + paeth(a, b, c)) & 0xff;
      else if (filterType !== 0) throw new Error(`Unknown PNG scanline filter type: ${filterType}`);
      unfiltered[rowOut + x] = recon;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 3) {
    if (!palette) throw new Error("Indexed PNG is missing PLTE chunk");
    for (let i = 0; i < width * height; i += 1) {
      const idx = unfiltered[i]!;
      const p = idx * 3;
      const dst = i * 4;
      rgba[dst] = palette[p] ?? 0;
      rgba[dst + 1] = palette[p + 1] ?? 0;
      rgba[dst + 2] = palette[p + 2] ?? 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  } else {
    const sample = (pos: number): number => unfiltered[pos]!;
    for (let i = 0; i < width * height; i += 1) {
      const src = i * bpp;
      const dst = i * 4;
      if (colorType === 0) {
        const g = sample(src);
        const trnsGray = trns && trns.length >= 2 ? (bitDepth === 16 ? trns[0]! : trns[1]!) : -1;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = g === trnsGray ? 0 : 255;
      } else if (colorType === 2) {
        const r = sample(src);
        const g = sample(src + bytesPerSample);
        const b = sample(src + bytesPerSample * 2);
        const isTransparent =
          trns !== null &&
          trns.length >= 6 &&
          r === (bitDepth === 16 ? trns[0]! : trns[1]!) &&
          g === (bitDepth === 16 ? trns[2]! : trns[3]!) &&
          b === (bitDepth === 16 ? trns[4]! : trns[5]!);
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = isTransparent ? 0 : 255;
      } else if (colorType === 4) {
        const g = sample(src);
        const a = sample(src + bytesPerSample);
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = a;
      } else {
        rgba[dst] = sample(src);
        rgba[dst + 1] = sample(src + bytesPerSample);
        rgba[dst + 2] = sample(src + bytesPerSample * 2);
        rgba[dst + 3] = sample(src + bytesPerSample * 3);
      }
    }
  }

  return { width, height, data: rgba };
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  writeU32(chunk, 8 + data.length, crc32(chunk, 4, 8 + data.length));
  return chunk;
}

/** Encodes an RGBA image to PNG. Use `opaque: true` for iOS App Icons (RGB color type 2, no alpha). */
export function encodePng(image: RgbaImage, options: { readonly opaque?: boolean } = {}): Uint8Array {
  const opaque = options.opaque === true;
  const channels = opaque ? 3 : 4;
  const stride = image.width * channels;
  const raw = new Uint8Array(image.height * (stride + 1));

  for (let y = 0; y < image.height; y += 1) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // Filter type: None
    const rowIn = y * image.width * 4;
    if (opaque) {
      for (let x = 0; x < image.width; x += 1) {
        const src = rowIn + x * 4;
        const dst = rowOut + 1 + x * 3;
        raw[dst] = image.data[src]!;
        raw[dst + 1] = image.data[src + 1]!;
        raw[dst + 2] = image.data[src + 2]!;
      }
    } else {
      raw.set(image.data.subarray(rowIn, rowIn + image.width * 4), rowOut + 1);
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, image.width);
  writeU32(ihdr, 4, image.height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opaque ? 2 : 6; // RGB vs RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw, { level: 6 });
  const parts = [
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", new Uint8Array(idat.buffer, idat.byteOffset, idat.byteLength)),
    makeChunk("IEND", new Uint8Array(0)),
  ];

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/** Alpha-composites `src` over a solid background color (producing alpha = 255 everywhere). */
export function flattenImage(src: RgbaImage, bg: RgbaColor): RgbaImage {
  const data = new Uint8Array(src.width * src.height * 4);
  for (let i = 0; i < data.length; i += 4) {
    const a = src.data[i + 3]! / 255;
    const inv = 1 - a;
    data[i] = Math.round(src.data[i]! * a + bg[0] * inv);
    data[i + 1] = Math.round(src.data[i + 1]! * a + bg[1] * inv);
    data[i + 2] = Math.round(src.data[i + 2]! * a + bg[2] * inv);
    data[i + 3] = 255;
  }
  return { width: src.width, height: src.height, data };
}

/**
 * Resizes an RGBA image using premultiplied area averaging when downscaling
 * and bilinear interpolation when upscaling.
 */
export function resizeImage(src: RgbaImage, width: number, height: number): RgbaImage {
  if (src.width === width && src.height === height) {
    return { width, height, data: new Uint8Array(src.data) };
  }
  const dst = new Uint8Array(width * height * 4);
  const scaleX = src.width / width;
  const scaleY = src.height / height;

  if (scaleX >= 1 && scaleY >= 1) {
    // Area-averaged box filter for crisp icon downscaling.
    for (let y = 0; y < height; y += 1) {
      const y0 = y * scaleY;
      const y1 = Math.min(src.height, (y + 1) * scaleY);
      const iy0 = Math.floor(y0);
      const iy1 = Math.min(src.height - 1, Math.ceil(y1) - 1);
      for (let x = 0; x < width; x += 1) {
        const x0 = x * scaleX;
        const x1 = Math.min(src.width, (x + 1) * scaleX);
        const ix0 = Math.floor(x0);
        const ix1 = Math.min(src.width - 1, Math.ceil(x1) - 1);

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let aSum = 0;
        let wSum = 0;
        for (let sy = iy0; sy <= iy1; sy += 1) {
          const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
          for (let sx = ix0; sx <= ix1; sx += 1) {
            const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
            const w = wx * wy;
            const idx = (sy * src.width + sx) * 4;
            const a = src.data[idx + 3]! / 255;
            rSum += src.data[idx]! * a * w;
            gSum += src.data[idx + 1]! * a * w;
            bSum += src.data[idx + 2]! * a * w;
            aSum += a * w;
            wSum += w;
          }
        }
        const outIdx = (y * width + x) * 4;
        const alpha = wSum > 0 ? aSum / wSum : 0;
        if (aSum > 1e-6) {
          dst[outIdx] = Math.min(255, Math.round(rSum / aSum));
          dst[outIdx + 1] = Math.min(255, Math.round(gSum / aSum));
          dst[outIdx + 2] = Math.min(255, Math.round(bSum / aSum));
        }
        dst[outIdx + 3] = Math.min(255, Math.round(alpha * 255));
      }
    }
    return { width, height, data: dst };
  }

  // Bilinear interpolation (premultiplied alpha) for upscaling / mixed aspect.
  for (let y = 0; y < height; y += 1) {
    const gy = ((y + 0.5) * src.height) / height - 0.5;
    const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(gy)));
    const y1 = Math.max(0, Math.min(src.height - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, gy - y0));
    for (let x = 0; x < width; x += 1) {
      const gx = ((x + 0.5) * src.width) / width - 0.5;
      const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(gx)));
      const x1 = Math.max(0, Math.min(src.width - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, gx - x0));

      const p00 = (y0 * src.width + x0) * 4;
      const p10 = (y0 * src.width + x1) * 4;
      const p01 = (y1 * src.width + x0) * 4;
      const p11 = (y1 * src.width + x1) * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const a00 = src.data[p00 + 3]! / 255;
      const a10 = src.data[p10 + 3]! / 255;
      const a01 = src.data[p01 + 3]! / 255;
      const a11 = src.data[p11 + 3]! / 255;
      const a = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;

      const outIdx = (y * width + x) * 4;
      if (a > 1e-6) {
        dst[outIdx] = Math.min(255, Math.round((src.data[p00]! * a00 * w00 + src.data[p10]! * a10 * w10 + src.data[p01]! * a01 * w01 + src.data[p11]! * a11 * w11) / a));
        dst[outIdx + 1] = Math.min(255, Math.round((src.data[p00 + 1]! * a00 * w00 + src.data[p10 + 1]! * a10 * w10 + src.data[p01 + 1]! * a01 * w01 + src.data[p11 + 1]! * a11 * w11) / a));
        dst[outIdx + 2] = Math.min(255, Math.round((src.data[p00 + 2]! * a00 * w00 + src.data[p10 + 2]! * a10 * w10 + src.data[p01 + 2]! * a01 * w01 + src.data[p11 + 2]! * a11 * w11) / a));
      }
      dst[outIdx + 3] = Math.min(255, Math.round(a * 255));
    }
  }
  return { width, height, data: dst };
}

/** Scales `src` to fit inside `canvasSize * contentRatio` and centers it on a square canvas. */
export function padToCanvas(
  src: RgbaImage,
  canvasSize: number,
  contentRatio: number,
  bg: RgbaColor = [0, 0, 0, 0],
): RgbaImage {
  const maxInner = Math.max(1, Math.round(canvasSize * contentRatio));
  const scale = Math.min(maxInner / src.width, maxInner / src.height);
  const innerW = Math.max(1, Math.round(src.width * scale));
  const innerH = Math.max(1, Math.round(src.height * scale));
  const scaled = resizeImage(src, innerW, innerH);

  const canvas = solidImage(canvasSize, canvasSize, bg);
  const offsetX = Math.floor((canvasSize - innerW) / 2);
  const offsetY = Math.floor((canvasSize - innerH) / 2);

  for (let y = 0; y < innerH; y += 1) {
    for (let x = 0; x < innerW; x += 1) {
      const s = (y * innerW + x) * 4;
      const d = ((offsetY + y) * canvasSize + (offsetX + x)) * 4;
      const sa = scaled.data[s + 3]! / 255;
      const da = canvas.data[d + 3]! / 255;
      const outA = sa + da * (1 - sa);
      if (outA > 1e-6) {
        canvas.data[d] = Math.round((scaled.data[s]! * sa + canvas.data[d]! * da * (1 - sa)) / outA);
        canvas.data[d + 1] = Math.round((scaled.data[s + 1]! * sa + canvas.data[d + 1]! * da * (1 - sa)) / outA);
        canvas.data[d + 2] = Math.round((scaled.data[s + 2]! * sa + canvas.data[d + 2]! * da * (1 - sa)) / outA);
      }
      canvas.data[d + 3] = Math.round(outA * 255);
    }
  }
  return canvas;
}
