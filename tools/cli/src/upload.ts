/** What sending to either store needs: careful requests, guarded keys, and a look inside the file being sent. */
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { parseIosProfilePlist, type IosProfileInfo } from "./signing.ts";
import { type Env, isFile, readText, run } from "./sys.ts";

/** A reason to stop, in words for the person publishing. */
export class PublishError extends Error {
  readonly code: string;
  readonly errors: readonly string[];

  constructor(code: string, message: string, errors: readonly string[] = []) {
    super(message);
    this.code = code;
    this.errors = errors;
    this.name = "PublishError";
  }
}

// --- Requests ---

/** Time, replaced in tests so that waiting takes none. */
export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const realClock: Clock = {
  now: Date.now,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  /** The body as JSON, or null when it isn't JSON. */
  readonly json: unknown;
}

export interface SendOptions {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly timeoutMs?: number;
  /** Whether asking twice is harmless. By default only for methods that are meant to be. */
  readonly repeatable?: boolean;
}

/** How often a request is tried again before giving up: about a minute in all. */
export const RETRIES = 5;

/** Both stores ask for waits that double, with a little chance added so that machines don't all return at once. */
export function backoff(attempt: number): number {
  return 2 ** attempt * 1000 + Math.floor(Math.random() * 1000);
}

/** One attempt. Rejects with a PublishError that names the host only, because upload addresses are secrets themselves. */
export async function sendOnce(url: string, options: SendOptions = {}): Promise<Reply> {
  try {
    const response = await fetch(url, {
      method: options.method ?? "GET",
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.body === undefined ? {} : { body: options.body }),
      // Google answers 308 to mean "go on", not "go elsewhere".
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not every answer has a body, and a broken proxy sends HTML.
    }
    return { status: response.status, headers: response.headers, text, json };
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code ?? (error instanceof Error ? error.name : String(error));
    throw new PublishError("E_PUBLISH_NETWORK", `Couldn't reach ${new URL(url).host} (${cause}). Check the connection and try again.`);
  }
}

/** Sends a request, trying again after a lost connection, a busy server, or too many requests. */
export async function send(url: string, options: SendOptions, clock: Clock): Promise<Reply> {
  const repeatable = options.repeatable ?? ["GET", "PUT", "DELETE"].includes(options.method ?? "GET");
  for (let attempt = 0; ; attempt += 1) {
    let reply: Reply | null = null;
    try {
      reply = await sendOnce(url, options);
    } catch (error) {
      if (!repeatable || attempt === RETRIES) throw error;
    }
    if (reply !== null) {
      // A 429 was turned away before anything happened, so it can always be sent again.
      const again = reply.status === 429 || (repeatable && reply.status >= 500);
      if (!again || attempt === RETRIES) return reply;
    }
    const asked = Number(reply?.headers.get("retry-after") ?? NaN);
    await clock.sleep(asked > 0 && asked <= 60 ? asked * 1000 : backoff(attempt));
  }
}

/** Reads part of a file, so that a large one never has to fit in memory. */
export async function readPart(path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const file = await open(path);
  try {
    const part = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await file.read(part, filled, length - filled, offset + filled);
      if (bytesRead === 0) throw new PublishError("E_PUBLISH_FILE", `${basename(path)} changed while it was being sent.`);
      filled += bytesRead;
    }
    return part;
  } finally {
    await file.close();
  }
}

// --- Keys ---

/** A signed token (JWT). Both stores want one, Google's with RS256 and Apple's with ES256. */
export function signToken(header: { readonly alg: "RS256" | "ES256" } & Record<string, string>, claims: Record<string, unknown>, key: KeyObject): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part(header)}.${part(claims)}`;
  const signature = sign("sha256", Buffer.from(body), header.alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key);
  return `${body}.${signature.toString("base64url")}`;
}

/** Reads a private key without ever repeating any of it: the parser's own message could quote the text. */
export function privateKey(pem: string, source: string): KeyObject {
  try {
    return createPrivateKey(pem);
  } catch {
    throw new PublishError("E_PUBLISH_KEY", `${source} has no private key that can be read. Download the key again, and keep the file as it is.`);
  }
}

/** Refuses a key that git has, or would pick up with the next `git add`. */
async function refuseExposedKey(path: string): Promise<void> {
  const real = await realpath(path);
  let folder = dirname(real);
  while (!existsSync(join(folder, ".git"))) {
    if (folder === dirname(folder)) return;
    folder = dirname(folder);
  }
  // A file that git tracks doesn't count as ignored, whatever .gitignore says.
  const ignored = await run(["git", "-C", dirname(real), "check-ignore", "-q", "--", real]).catch(() => null);
  if (ignored?.exitCode === 0) return;
  throw new PublishError(
    "E_PUBLISH_KEY_EXPOSED",
    `${path} is a secret key inside a git repository that doesn't ignore it, so it could be published by accident. ` +
      "Move it out of the repository, or add it to .gitignore. If it was ever committed, delete the key on the store's website and make a new one.",
  );
}

export interface KeyText {
  readonly text: string;
  /** Where it came from, for messages. */
  readonly source: string;
}

/** A key from the file an option names, or from an environment variable holding either a file's path or the key itself. */
export async function readKey(root: string, given: string, variable: string, env: Env): Promise<KeyText | null> {
  const value = given !== "" ? given : env[variable]?.trim() ?? "";
  if (value === "") return null;
  if (given === "" && (value.startsWith("{") || value.includes("-----BEGIN"))) return { text: value, source: `$${variable}` };
  const path = resolve(root, value);
  // The value isn't repeated when it came from the variable, in case it's a key in a shape we don't know.
  if (!(await isFile(path))) {
    throw new PublishError("E_PUBLISH_KEY", given !== "" ? `Key file not found: ${given}` : `$${variable} holds neither a key nor the path of a file that exists.`);
  }
  await refuseExposedKey(path);
  return { text: await readText(path), source: given !== "" ? given : value };
}

// --- Looking inside an AAB or IPA ---

interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly packed: number;
  readonly offset: number;
}

interface Zip {
  readonly names: readonly string[];
  readonly read: (name: string) => Promise<Buffer>;
}

/** The parts of a zip that matter here: its list of files, and small files out of it. */
async function openZip(path: string): Promise<Zip> {
  const broken = (): PublishError => new PublishError("E_PUBLISH_FILE", `${basename(path)} can't be read: it isn't a complete ${path.endsWith(".ipa") ? "IPA" : "AAB"}. Build it again.`);
  const file = await open(path);
  const size = (await file.stat()).size;
  await file.close();
  const tail = Buffer.from(await readPart(path, Math.max(0, size - 65_557), Math.min(size, 65_557)));
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > tail.length) throw broken();
  const listSize = tail.readUInt32LE(end + 12);
  const listOffset = tail.readUInt32LE(end + 16);
  if (listOffset + listSize > size) throw broken();
  const list = Buffer.from(await readPart(path, listOffset, listSize));
  const entries = new Map<string, ZipEntry>();
  for (let at = 0; at + 46 <= list.length && list.readUInt32LE(at) === 0x02014b50; ) {
    const nameEnd = at + 46 + list.readUInt16LE(at + 28);
    const name = list.toString("utf8", at + 46, nameEnd);
    entries.set(name, { name, method: list.readUInt16LE(at + 10), packed: list.readUInt32LE(at + 20), offset: list.readUInt32LE(at + 42) });
    at = nameEnd + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32);
  }
  return {
    names: [...entries.keys()],
    read: async (name) => {
      const entry = entries.get(name);
      if (entry === undefined || entry.offset + 30 + entry.packed > size) throw broken();
      const head = Buffer.from(await readPart(path, entry.offset, 30));
      const packed = await readPart(path, entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), entry.packed);
      try {
        return entry.method === 0 ? Buffer.from(packed) : inflateRawSync(packed, { maxOutputLength: 32 * 1024 * 1024 });
      } catch {
        throw broken();
      }
    },
  };
}

type ProtoValue = number | Buffer;

/** Fields of a protobuf message. Repeated fields keep their order. */
function protoFields(message: Buffer): ReadonlyArray<readonly [number, ProtoValue]> {
  const fields: Array<readonly [number, ProtoValue]> = [];
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 1; ; shift *= 128) {
      const byte = message[at++];
      if (byte === undefined) throw new Error("Unexpected end of protobuf message");
      value += (byte & 0x7f) * shift;
      if (byte < 0x80) return value;
    }
  };
  while (at < message.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) fields.push([field, varint()]);
    else if (wire === 2) {
      const length = varint();
      fields.push([field, message.subarray(at, at + length)]);
      at += length;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else throw new Error(`Unexpected protobuf wire type ${wire}`);
  }
  return fields;
}

interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlElement[];
}

function protoBytes(message: Buffer, field: number): Buffer[] {
  return protoFields(message).flatMap(([number, value]) => (number === field && typeof value !== "number" ? [value] : []));
}

/** An XmlNode as aapt2 writes it (Resources.proto): element = 1; in it name = 3, attribute = 4, child = 5. */
function protoXml(node: Buffer): XmlElement | null {
  const element = protoBytes(node, 1)[0];
  if (element === undefined) return null;
  const attributes = protoBytes(element, 4).map((attribute): readonly [string, string] => {
    const written = protoBytes(attribute, 3)[0]?.toString("utf8") ?? "";
    // Without the written text the value is only in compiled_item (6), prim (7): a decimal (6), hexadecimal (7) or boolean (8).
    const primitive = protoBytes(attribute, 6).flatMap((item) => protoBytes(item, 7)).flatMap(protoFields).find(([field]) => field >= 6 && field <= 8);
    const compiled = primitive === undefined ? "" : primitive[0] === 8 ? String(primitive[1] !== 0) : String(primitive[1]);
    return [protoBytes(attribute, 2)[0]?.toString("utf8") ?? "", written !== "" ? written : compiled];
  });
  return {
    name: protoBytes(element, 3)[0]?.toString("utf8") ?? "",
    attributes: new Map(attributes),
    children: protoBytes(element, 5).flatMap((child) => protoXml(child) ?? []),
  };
}

export interface AndroidFile {
  readonly applicationId: string;
  readonly versionCode: number;
  readonly versionName: string;
  readonly targetApi: number;
  readonly debuggable: boolean;
  readonly signing: "none" | "debug" | "release";
}

export async function inspectAab(path: string): Promise<AndroidFile> {
  const zip = await openZip(path);
  const manifestName = "base/manifest/AndroidManifest.xml";
  if (!zip.names.includes(manifestName)) throw new PublishError("E_PUBLISH_FILE", `${basename(path)} isn't an Android App Bundle. Build one with --format aab.`);
  let manifest: XmlElement | null;
  try {
    manifest = protoXml(await zip.read(manifestName));
  } catch (error) {
    if (error instanceof PublishError) throw error;
    manifest = null;
  }
  if (manifest?.name !== "manifest") throw new PublishError("E_PUBLISH_FILE", `The manifest in ${basename(path)} can't be read. Build it again.`);
  const child = (name: string): XmlElement | undefined => manifest.children.find((element) => element.name === name);
  const signature = zip.names.find((name) => /^META-INF\/[^/]+\.(RSA|EC|DSA)$/i.test(name));
  // The certificate holds its owner's name as plain bytes. This is the one Android's shared debug key has.
  const debugKey = signature !== undefined && (await zip.read(signature)).includes("Android Debug");
  return {
    applicationId: manifest.attributes.get("package") ?? "",
    versionCode: Number(manifest.attributes.get("versionCode") ?? NaN),
    versionName: manifest.attributes.get("versionName") ?? "",
    targetApi: Number(child("uses-sdk")?.attributes.get("targetSdkVersion") ?? NaN),
    debuggable: child("application")?.attributes.get("debuggable") === "true",
    signing: signature === undefined ? "none" : debugKey ? "debug" : "release",
  };
}

export interface IosFile {
  readonly bundleId: string;
  readonly version: string;
  readonly build: string;
  readonly simulator: boolean;
  readonly signed: boolean;
  /** What Info.plist says about encryption, or null when it says nothing. */
  readonly nonExemptEncryption: boolean | null;
  readonly profile: (IosProfileInfo & { readonly debuggable: boolean }) | null;
}

/** An Info.plist as XML. Xcode writes binary ones, which only a Mac can turn back. */
async function plistXml(path: string, plist: Buffer): Promise<string> {
  if (!plist.subarray(0, 8).toString("latin1").startsWith("bplist")) return plist.toString("utf8");
  const folder = await mkdtemp(join(tmpdir(), "venule-plist-"));
  try {
    await writeFile(join(folder, "Info.plist"), plist);
    const { stdout, exitCode } = await run(["plutil", "-convert", "xml1", "-o", "-", join(folder, "Info.plist")]);
    if (exitCode === 0) return stdout;
  } catch {
    // Falls through to the message below.
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  throw new PublishError("E_PUBLISH_FILE", `Info.plist in ${basename(path)} is in Apple's binary format, which can only be read on a Mac.`);
}

export async function inspectIpa(path: string): Promise<IosFile> {
  const zip = await openZip(path);
  const plistName = zip.names.find((name) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(name));
  if (plistName === undefined) throw new PublishError("E_PUBLISH_FILE", `${basename(path)} isn't an iPhone app. Build one with --format ipa.`);
  const app = dirname(plistName);
  const plist = await plistXml(path, await zip.read(plistName));
  const text = (key: string): string => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1]?.trim() ?? "";
  const encryption = /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<(true|false)\s*\/>/.exec(plist)?.[1];
  const bundleId = text("CFBundleIdentifier");
  let profile: IosFile["profile"] = null;
  if (zip.names.includes(`${app}/embedded.mobileprovision`)) {
    // The profile is a signed envelope around a plain XML plist, so its text can be read without Apple's tools.
    const envelope = (await zip.read(`${app}/embedded.mobileprovision`)).toString("latin1");
    const inside = envelope.slice(envelope.indexOf("<?xml"), envelope.indexOf("</plist>") + "</plist>".length);
    profile = {
      ...parseIosProfilePlist("embedded.mobileprovision", Buffer.from(inside, "latin1").toString("utf8"), bundleId),
      debuggable: /<key>get-task-allow<\/key>\s*<true\s*\/>/.test(inside),
    };
  }
  return {
    bundleId,
    version: text("CFBundleShortVersionString"),
    build: text("CFBundleVersion"),
    simulator: /<key>CFBundleSupportedPlatforms<\/key>\s*<array>\s*<string>iPhoneSimulator/.test(plist),
    signed: zip.names.includes(`${app}/_CodeSignature/CodeResources`),
    nonExemptEncryption: encryption === undefined ? null : encryption === "true",
    profile,
  };
}
