import { describe, expect, test } from "bun:test";
import { decodePng, encodePng, flattenImage, normalizeHexRgb, padToCanvas, parseHexColor, resizeImage, solidImage } from "./png.ts";

describe("zero-dependency PNG processor", () => {
  test("round-trips RGBA and opaque RGB PNGs", () => {
    const src = solidImage(16, 12, [0xdc, 0x26, 0x38, 0x80]);
    const rgbaBytes = encodePng(src);
    const decodedRgba = decodePng(rgbaBytes);
    expect(decodedRgba.width).toBe(16);
    expect(decodedRgba.height).toBe(12);
    expect([...decodedRgba.data.slice(0, 4)]).toEqual([0xdc, 0x26, 0x38, 0x80]);

    // Opaque encoding drops alpha (color type 2) as required by Apple App Store for App Icons.
    const flat = flattenImage(src, parseHexColor("#0c0c0e"));
    const rgbBytes = encodePng(flat, { opaque: true });
    expect(rgbBytes[25]).toBe(2); // IHDR color type byte
    const decodedRgb = decodePng(rgbBytes);
    expect(decodedRgb.data[3]).toBe(255);
    expect(decodedRgb.data[0]).toBeGreaterThan(0x60);
    expect(decodedRgb.data[0]).toBeLessThan(0x90);
  });

  test("downscales and upscales images cleanly without losing dimensions", () => {
    const big = solidImage(128, 128, [0x20, 0x80, 0xf0, 0xff]);
    const small = resizeImage(big, 48, 48);
    expect(small.width).toBe(48);
    expect(small.height).toBe(48);
    expect([...small.data.slice(0, 4)]).toEqual([0x20, 0x80, 0xf0, 0xff]);

    const grown = resizeImage(small, 96, 96);
    expect(grown.width).toBe(96);
    expect(grown.height).toBe(96);
    expect([...grown.data.slice(0, 4)]).toEqual([0x20, 0x80, 0xf0, 0xff]);
  });

  test("pads an icon into the Android adaptive icon safe zone", () => {
    const icon = solidImage(64, 64, [255, 0, 0, 255]);
    const padded = padToCanvas(icon, 108, 72 / 108);
    expect(padded.width).toBe(108);
    expect(padded.height).toBe(108);
    // Corner pixel is transparent (outside the 72x72 centered content box).
    expect(padded.data[3]).toBe(0);
    // Center pixel is solid red.
    const center = (54 * 108 + 54) * 4;
    expect([...padded.data.slice(center, center + 4)]).toEqual([255, 0, 0, 255]);
  });

  test("parses #RRGGBB and #AARRGGBB hex colors", () => {
    expect(parseHexColor("#0c0c0e")).toEqual([12, 12, 14, 255]);
    expect(parseHexColor("#80ff0080")).toEqual([255, 0, 128, 128]);
    expect(normalizeHexRgb("#800C0c0E")).toBe("#0c0c0e");
    expect(() => parseHexColor("red")).toThrow("Invalid hex color");
  });
});
