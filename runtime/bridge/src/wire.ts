/**
 * Canonical TypeScript reference for Blood Mobile's native wire format.
 * Byte-for-byte compatible with examples/host/phone.blood, ios/PhoneServices.m,
 * hosts/android/phone.c, and hosts/android/java/dev/bloodmobile/Call.java.
 */

export const HOST_EVENT = {
  REPLY: 100,
  BACK: 101,
  FOREGROUND: 102,
  BACKGROUND: 103,
  TOUCH: 104,
  APPEARANCE: 105,
} as const;

export const REQUEST_BITS = {
  WANTS_FRAME: 1,
  WANTS_KEYBOARD: 2,
  SNAPSHOT: 4,
  HANDLES_BACK: 8,
  LIGHT: 16,
} as const;

export const PHONE_STATE = {
  FAILED: 0,
  DONE: 1,
  MORE: 2,
} as const;

export type PhoneState = (typeof PHONE_STATE)[keyof typeof PHONE_STATE];

export interface WireReply {
  readonly id: number;
  readonly ok: boolean;
  readonly more: boolean;
  readonly values: readonly string[];
  readonly body: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

/** Encodes a list of strings as a little-endian u32 count followed by u32-length-prefixed UTF-8 bytes. */
export function packStrings(items: readonly string[]): Uint8Array {
  const encoded = items.map((item) => encoder.encode(item));
  let total = 4;
  for (const bytes of encoded) total += 4 + bytes.byteLength;

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, encoded.length, true);
  let offset = 4;
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.byteLength, true);
    offset += 4;
    out.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return out;
}

/** Decodes a list written by `packStrings`. Returns null if the buffer is truncated. */
export function unpackStrings(
  bytes: Uint8Array,
  startOffset = 0,
): { readonly items: readonly string[]; readonly nextOffset: number } | null {
  if (startOffset < 0 || startOffset + 4 > bytes.byteLength) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(startOffset, true);
  let offset = startOffset + 4;
  const items: string[] = [];

  for (let i = 0; i < count; i += 1) {
    if (offset + 4 > bytes.byteLength) return null;
    const size = view.getUint32(offset, true);
    offset += 4;
    if (offset + size > bytes.byteLength) return null;
    items.push(decoder.decode(bytes.subarray(offset, offset + size)));
    offset += size;
  }

  return { items, nextOffset: offset };
}

/** Packs reply string values followed by an optional binary body. */
export function packReply(values: readonly string[], body?: Uint8Array): Uint8Array {
  const head = packStrings(values);
  if (!body || body.byteLength === 0) return head;
  const out = new Uint8Array(head.byteLength + body.byteLength);
  out.set(head, 0);
  out.set(body, head.byteLength);
  return out;
}

/** Decodes a reply payload received over EV_REPLY. */
export function unpackReply(id: number, state: PhoneState, bytes: Uint8Array): WireReply {
  const parsed = unpackStrings(bytes, 0);
  const values = parsed?.items ?? [];
  const body = parsed ? bytes.slice(parsed.nextOffset) : bytes.slice();
  return {
    id,
    ok: state !== PHONE_STATE.FAILED,
    more: state === PHONE_STATE.MORE,
    values,
    body,
  };
}
