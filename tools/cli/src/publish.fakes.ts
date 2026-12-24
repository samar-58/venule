/**
 * Stand-ins for Google Play and App Store Connect, for tests only. They follow the stores' published API descriptions
 * (androidpublisher v3 discovery document, App Store Connect OpenAPI 4.6.1) and are strict about what those ask for.
 */
import { createHash, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "./sys.ts";
import { inspectAab } from "./upload.ts";

export interface Request {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
  readonly json: any;
}

type Answer = readonly [status: number, body?: unknown, headers?: Record<string, string>] | "hang up";

interface Listening {
  readonly url: string;
  readonly requests: Request[];
  readonly close: () => Promise<void>;
}

async function listen(answer: (request: Request) => Answer | Promise<Answer>): Promise<Listening> {
  const requests: Request[] = [];
  const server: Server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", async () => {
      const url = new URL(incoming.url!, "http://fake");
      const body = Buffer.concat(chunks);
      let json: unknown = null;
      try {
        json = JSON.parse(body.toString("utf8"));
      } catch {}
      const request = { method: incoming.method!, path: url.pathname, query: url.searchParams, headers: incoming.headers, body, json };
      requests.push(request);
      const result = await answer(request);
      if (result === "hang up") {
        incoming.socket.destroy();
        return;
      }
      const [status, value, headers = {}] = result;
      response.writeHead(status, { connection: "close", ...headers });
      response.end(value === undefined ? "" : JSON.stringify(value));
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

/** The claims of a token, or null when it isn't signed by this key. */
function tokenClaims(token: string, key: KeyObject): { header: any; claims: any } | null {
  const [header = "", claims = "", signature = ""] = token.split(".");
  const read = (part: string): any => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  const type = key.asymmetricKeyType === "ec" ? { key, dsaEncoding: "ieee-p1363" as const } : key;
  return verify("sha256", Buffer.from(`${header}.${claims}`), type, Buffer.from(signature, "base64url")) ? { header: read(header), claims: read(claims) } : null;
}

// --- Google Play ---

export interface FakePlayState {
  readonly applicationId: string;
  bundles: number[];
  tracks: Array<{ track: string; releases?: any[] }>;
  /** Answers a commit in place of the usual success. */
  onCommit: (request: Request) => Answer | null;
  /** Spoils upload requests: called with the number of each one, from 1. */
  onPiece: (count: number) => Answer | null;
  committed: any[];
  symbols: Array<{ path: string; bytes: number }>;
}

export interface FakePlay extends Listening {
  readonly state: FakePlayState;
  /** What a downloaded key file holds. */
  readonly keyFile: string;
}

export function googleError(code: number, message: string, extra: object = {}): Answer {
  return [code, { error: { code, message, ...extra } }];
}

export async function fakePlay(change: Partial<FakePlayState> = {}): Promise<FakePlay> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const email = "sender@example-project.iam.gserviceaccount.com";
  const state: FakePlayState = {
    applicationId: "com.example.shop",
    bundles: [6],
    tracks: [{ track: "production" }, { track: "beta" }, { track: "alpha" }, { track: "internal", releases: [{ name: "6 (1.0.0)", versionCodes: ["6"], status: "completed" }] }],
    onCommit: () => null,
    onPiece: () => null,
    committed: [],
    symbols: [],
    ...change,
  };
  let edits = 0;
  let open: { id: string; bundles: number[]; tracks: any[] } | null = null;
  let pieces = 0;
  const sessions = new Map<string, { path: string; total: number; data: Buffer }>();

  const server = await listen(async ({ method, path, query, headers, body, json }) => {
    if (path === "/token") {
      const form = new URLSearchParams(body.toString("utf8"));
      const token = tokenClaims(form.get("assertion") ?? "", publicKey);
      const valid = method === "POST" && form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" && token?.header.alg === "RS256" &&
        token.claims.iss === email && token.claims.aud === "https://oauth2.googleapis.com/token" &&
        token.claims.scope === "https://www.googleapis.com/auth/androidpublisher" && token.claims.exp - token.claims.iat <= 3600;
      return valid ? [200, { access_token: "fake-access-token", expires_in: 3599, token_type: "Bearer" }] : [400, { error: "invalid_grant", error_description: "Invalid JWT Signature." }];
    }
    if (path.startsWith("/session/")) {
      const session = sessions.get(path)!;
      const spoiled = state.onPiece(++pieces);
      if (spoiled !== null) return spoiled;
      const range = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(String(headers["content-range"]));
      if (range === null || Number(range[3]) !== session.total) return googleError(400, "Bad Content-Range");
      if (range[1] !== undefined) {
        const [start, end] = [Number(range[1]), Number(range[2])];
        const last = end + 1 === session.total;
        if (start !== session.data.length || end - start + 1 !== body.length || (!last && body.length % (256 * 1024) !== 0)) return googleError(400, "Bad piece");
        session.data = Buffer.concat([session.data, body]);
      }
      if (session.data.length < session.total) return [308, undefined, session.data.length === 0 ? {} : { range: `bytes=0-${session.data.length - 1}` }];
      const symbols = /\/apks\/(\d+)\/deobfuscationFiles\/(nativeCode|proguard)$/.exec(session.path);
      if (symbols !== null) {
        state.symbols.push({ path: `${symbols[1]}/${symbols[2]}`, bytes: session.data.length });
        return [200, { deobfuscationFile: { symbolType: symbols[2] } }];
      }
      const folder = await mkdtemp(join(tmpdir(), "fake-play-"));
      try {
        await writeFile(join(folder, "sent.aab"), session.data);
        const { versionCode } = await inspectAab(join(folder, "sent.aab"));
        if (state.bundles.includes(versionCode)) return googleError(403, `Version code ${versionCode} has already been used.`);
        open!.bundles.push(versionCode);
        return [200, { versionCode, sha256: createHash("sha256").update(session.data).digest("hex") }];
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    }
    if (headers.authorization !== "Bearer fake-access-token") return googleError(401, "Request is missing required authentication credential.");
    const app = /^(\/upload)?\/androidpublisher\/v3\/applications\/([^/]+)\/edits(?:\/([^/:]+)(:commit)?(?:\/(.+))?)?$/.exec(path);
    if (app === null) return googleError(404, `No such method: ${path}`);
    const [, upload, applicationId, editId, commit, part] = app;
    if (applicationId !== state.applicationId) return googleError(404, `Package not found: ${applicationId}.`, { status: "NOT_FOUND" });
    if (editId === undefined) {
      open = { id: String(++edits), bundles: [...state.bundles], tracks: structuredClone(state.tracks) };
      return [200, { id: open.id, expiryTimeSeconds: "1" }];
    }
    if (open?.id !== editId) return googleError(400, "This Edit has been deleted.");
    if (upload !== undefined && query.get("uploadType") === "resumable") {
      const session = `/session/${sessions.size + 1}`;
      sessions.set(session, { path, total: Number(headers["x-upload-content-length"]), data: Buffer.alloc(0) });
      return [200, undefined, { location: `${server.url}${session}` }];
    }
    if (commit !== undefined) {
      const refused = state.onCommit({ method, path, query, headers, body, json });
      if (refused !== null) return refused;
      state.committed.push(open.tracks);
      Object.assign(state, { bundles: open.bundles, tracks: open.tracks });
      open = null;
      return [200, { id: editId }];
    }
    if (part === undefined && method === "DELETE") {
      open = null;
      return [204];
    }
    if (part === "details") return [200, { defaultLanguage: "en-GB" }];
    if (part === "bundles") return [200, { bundles: open.bundles.map((versionCode) => ({ versionCode })) }];
    if (part === "apks") return [200, {}];
    if (part === "tracks") return [200, { tracks: open.tracks }];
    const track = open.tracks.find((candidate) => part === `tracks/${candidate.track}`);
    if (track === undefined || method !== "PUT") return googleError(404, `Track not found: ${part}`);
    const release = json.releases[0];
    if (!release.versionCodes.every((code: string) => open!.bundles.includes(Number(code)))) return googleError(400, "Unknown version code");
    if ((release.status === "inProgress") !== (release.userFraction !== undefined)) return googleError(400, "userFraction can only be set for staged releases");
    track.releases = json.releases;
    return [200, track];
  });
  return {
    ...server,
    state,
    keyFile: JSON.stringify({ type: "service_account", client_email: email, private_key_id: "abc123", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "https://oauth2.googleapis.com/token" }),
  };
}

// --- App Store Connect ---

export const ISSUER = "57246542-96fe-1a63-e053-0824d011072a";
export const KEY_ID = "2X9R4HXF34";

export interface FakeAppStoreState {
  readonly bundleId: string;
  /** Builds from earlier, as [version, build number]. */
  builds: Array<[string, string]>;
  groups: Array<{ id: string; name: string; isInternalGroup: boolean; hasAccessToAllBuilds: boolean }>;
  /** What Apple's checks find wrong with the next upload. */
  rejection: Array<{ code: string; description: string }>;
  /** Looks at an upload before its checks are done. */
  polls: number;
  nonExemptEncryption: boolean | null;
  /** Answers in place of the usual one. */
  onRequest: (request: Request) => Answer | null;
  received: Buffer;
  notes: Record<string, string>;
  grouped: string[];
  reviews: number;
  autoNotify: boolean;
}

export interface FakeAppStore extends Listening {
  readonly state: FakeAppStoreState;
  readonly keyFile: string;
}

export function appleError(status: number, code: string, detail: string): Answer {
  return [status, { errors: [{ status: String(status), code, title: "Refused", detail }] }];
}

export async function fakeAppStore(change: Partial<FakeAppStoreState> = {}): Promise<FakeAppStore> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const state: FakeAppStoreState = {
    bundleId: "com.example.shop",
    builds: [["1.0.0", "6"]],
    groups: [
      { id: "g1", name: "Team", isInternalGroup: true, hasAccessToAllBuilds: false },
      { id: "g2", name: "Friends", isInternalGroup: false, hasAccessToAllBuilds: false },
      { id: "g3", name: "Everyone here", isInternalGroup: true, hasAccessToAllBuilds: true },
    ],
    rejection: [],
    polls: 2,
    nonExemptEncryption: false,
    onRequest: () => null,
    received: Buffer.alloc(0),
    notes: { "en-US": "" },
    grouped: [],
    reviews: 0,
    autoNotify: false,
    ...change,
  };
  let upload: { version: string; build: string; size: number; committed: boolean; looks: number } | null = null;
  const parts = new Map<number, Buffer>();
  const sent = (): Buffer => Buffer.concat([...parts].sort(([a], [b]) => a - b).map(([, data]) => data));
  const uploadState = (): string => (!upload!.committed ? "AWAITING_UPLOAD" : ++upload!.looks <= state.polls ? "PROCESSING" : state.rejection.length > 0 ? "FAILED" : "COMPLETE");
  const build = (id: string, number: string): object => ({
    type: "builds",
    id,
    attributes: { version: number, processingState: "VALID", ...(state.nonExemptEncryption === null ? {} : { usesNonExemptEncryption: state.nonExemptEncryption }) },
  });

  const server = await listen((request) => {
    const { method, path, query, headers, body, json } = request;
    if (path.startsWith("/blob/")) {
      // The real addresses are signed, and Apple says to leave the token out.
      if (headers.authorization !== undefined || method !== "PUT" || headers["content-type"] !== "application/octet-stream") return [400];
      parts.set(Number(path.slice("/blob/".length)), body);
      return [200];
    }
    const token = tokenClaims((headers.authorization ?? "").replace("Bearer ", ""), publicKey);
    const now = Date.now() / 1000;
    const valid = token?.header.alg === "ES256" && token.header.kid === KEY_ID && token.claims.aud === "appstoreconnect-v1" &&
      (token.claims.iss === ISSUER || token.claims.sub === "user") && token.claims.exp - token.claims.iat <= 1200 && token.claims.exp > now;
    if (!valid) return appleError(401, "NOT_AUTHORIZED", "Provide a properly configured and signed bearer token.");
    const special = state.onRequest(request);
    if (special !== null) return special;
    const route = `${method} ${path}`;
    const data = json?.data;
    if (route === "GET /v1/apps") {
      // Apple's filter also finds longer bundle IDs, so the caller has to look closely.
      const apps = [`${state.bundleId}.watch`, state.bundleId].map((bundleId, index) => ({ type: "apps", id: `app${index}`, attributes: { bundleId, name: index === 0 ? "Watch" : "Shop", primaryLocale: "en-US" } }));
      return [200, { data: apps.filter(({ attributes }) => attributes.bundleId.startsWith(query.get("filter[bundleId]")!)) }];
    }
    if (route === "GET /v1/builds") {
      if (query.get("filter[app]") !== "app1") return appleError(400, "PARAMETER_ERROR.INVALID", "Bad app");
      const all = [...state.builds, ...(upload?.committed && state.rejection.length === 0 ? [[upload.version, upload.build] as [string, string]] : [])];
      const wanted = all.filter(([version, number]) => (query.get("filter[version]") ?? number) === number && (query.get("filter[preReleaseVersion.version]") ?? version) === version);
      return [200, {
        data: wanted.map(([version, number]) => ({ ...build(`b-${version}-${number}`, number), relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: `v-${version}` } } } })),
        included: wanted.map(([version]) => ({ type: "preReleaseVersions", id: `v-${version}`, attributes: { version } })),
      }];
    }
    if (route === "GET /v1/apps/app1/buildUploads") return [200, { data: [] }];
    if (route === "GET /v1/betaGroups") return [200, { data: state.groups.map(({ id, ...attributes }) => ({ type: "betaGroups", id, attributes })) }];
    if (route === "POST /v1/buildUploads") {
      const { cfBundleShortVersionString: version, cfBundleVersion: number, platform } = data.attributes;
      if (data.type !== "buildUploads" || platform !== "IOS" || data.relationships.app.data.id !== "app1") return appleError(422, "ENTITY_UNPROCESSABLE", "Bad upload");
      upload = { version, build: number, size: 0, committed: false, looks: 0 };
      return [201, { data: { type: "buildUploads", id: "u1", attributes: { state: { state: "AWAITING_UPLOAD" } } } }];
    }
    if (route === "POST /v1/buildUploadFiles") {
      const { assetType, fileName, fileSize, uti } = data.attributes;
      if (assetType !== "ASSET" || uti !== "com.apple.ipa" || !fileName.endsWith(".ipa") || data.relationships.buildUpload.data.id !== "u1") return appleError(422, "ENTITY_UNPROCESSABLE", "Bad file");
      upload!.size = fileSize;
      const half = Math.ceil(fileSize / 2);
      return [201, { data: { type: "buildUploadFiles", id: "f1", attributes: { uploadOperations: [0, half].map((offset, index) => ({
        method: "PUT",
        url: `${server.url}/blob/${index}?Signature=secret`,
        offset,
        length: index === 0 ? half : fileSize - half,
        requestHeaders: [{ name: "Content-Type", value: "application/octet-stream" }],
      })) } } }];
    }
    if (route === "PATCH /v1/buildUploadFiles/f1") {
      if (data.attributes.uploaded !== true || sent().length !== upload!.size) return appleError(409, "ENTITY_ERROR", "The file isn't complete");
      state.received = sent();
      upload!.committed = true;
      return [200, { data: { type: "buildUploadFiles", id: "f1" } }];
    }
    if (route === "GET /v1/buildUploads/u1") {
      const now = uploadState();
      return [200, { data: {
        type: "buildUploads",
        id: "u1",
        attributes: { state: { state: now, errors: now === "FAILED" ? state.rejection : [] } },
        ...(now === "COMPLETE" ? { relationships: { build: { data: { type: "builds", id: "new" } } } } : {}),
      } }];
    }
    const [, id, more] = /^\/v1\/builds\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
    if (id !== undefined && method === "GET" && more === undefined) return [200, { data: build(id, "x") }];
    if (id !== undefined && method === "PATCH") {
      state.nonExemptEncryption = data.attributes.usesNonExemptEncryption;
      return [200, { data: build(id, "x") }];
    }
    if (more === "betaBuildLocalizations") return [200, { data: Object.entries(state.notes).map(([locale, whatsNew]) => ({ type: "betaBuildLocalizations", id: `l-${locale}`, attributes: { locale, whatsNew } })) }];
    if (route === "POST /v1/betaBuildLocalizations") {
      if (data.attributes.locale in state.notes) return appleError(409, "ENTITY_ERROR", "This language is there already");
      state.notes[data.attributes.locale] = data.attributes.whatsNew;
      return [201, { data: { type: "betaBuildLocalizations", id: "l" } }];
    }
    if (method === "PATCH" && path.startsWith("/v1/betaBuildLocalizations/l-")) {
      state.notes[path.slice("/v1/betaBuildLocalizations/l-".length)] = data.attributes.whatsNew;
      return [200, { data }];
    }
    if (more === "buildBetaDetail") {
      const missing = state.nonExemptEncryption === null;
      return [200, { data: { type: "buildBetaDetails", id: "d1", attributes: { internalBuildState: missing ? "MISSING_EXPORT_COMPLIANCE" : "IN_BETA_TESTING", externalBuildState: missing ? "MISSING_EXPORT_COMPLIANCE" : "READY_FOR_BETA_SUBMISSION" } } }];
    }
    if (route === "PATCH /v1/buildBetaDetails/d1") {
      state.autoNotify = data.attributes.autoNotifyEnabled;
      return [200, { data }];
    }
    const group = /^\/v1\/betaGroups\/([^/]+)\/relationships\/builds$/.exec(path)?.[1];
    if (group !== undefined && method === "POST") {
      state.grouped.push(`${group}:${data[0].id}`);
      return [204];
    }
    if (route === "POST /v1/betaAppReviewSubmissions") {
      state.reviews += 1;
      return [201, { data: { type: "betaAppReviewSubmissions", id: "r1" } }];
    }
    return appleError(404, "NOT_FOUND", `No such address: ${route}`);
  });
  return { ...server, state, keyFile: privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

// --- Files to send ---

async function zip(path: string, files: Record<string, string | Uint8Array>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "venule-zip-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(folder, name)), { recursive: true });
      await writeFile(join(folder, name), content);
    }
    await rm(path, { force: true });
    await mkdir(dirname(path), { recursive: true });
    const { exitCode, stderr } = await run(["zip", "-q", "-r", path, "."], { cwd: folder });
    if (exitCode !== 0) throw new Error(stderr);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  for (; value >= 128; value = Math.floor(value / 128)) bytes.push((value % 128) + 128);
  return Buffer.from([...bytes, value]);
}

function field(number: number, content: string | Buffer): Buffer {
  const data = Buffer.from(content as string);
  return Buffer.concat([varint(number * 8 + 2), varint(data.length), data]);
}

/** An XML element the way `aapt2 link --proto-format` writes it. */
function element(name: string, attributes: Record<string, string>, children: Buffer[] = []): Buffer {
  return field(1, Buffer.concat([
    field(3, name),
    ...Object.entries(attributes).map(([key, value]) => field(4, Buffer.concat([field(2, key), field(3, value)]))),
    ...children.map((child) => field(5, child)),
  ]));
}

export interface AabOptions {
  readonly applicationId?: string;
  readonly versionCode?: number;
  readonly targetApi?: number;
  readonly debuggable?: boolean;
  readonly owner?: string | null;
  /** Bytes that don't compress, to make a file that needs several pieces. */
  readonly padding?: Uint8Array;
}

export async function writeAab(path: string, options: AabOptions = {}): Promise<void> {
  const { applicationId = "com.example.shop", versionCode = 7, targetApi = 36, debuggable = false, owner = "Example", padding } = options;
  await zip(path, {
    "BundleConfig.pb": "x",
    "base/manifest/AndroidManifest.xml": element("manifest", { package: applicationId, versionCode: String(versionCode), versionName: "1.0.0" }, [
      element("uses-sdk", { minSdkVersion: "28", targetSdkVersion: String(targetApi) }),
      element("application", { debuggable: String(debuggable) }),
    ]),
    ...(owner === null ? {} : { "META-INF/UPLOAD.RSA": `certificate of ${owner}` }),
    ...(padding === undefined ? {} : { "base/assets/padding": padding }),
  });
}

export interface IpaOptions {
  readonly bundleId?: string;
  readonly version?: string;
  readonly build?: string;
  readonly encryption?: boolean | null;
  readonly signed?: boolean;
  /** Lines added to the provisioning profile. */
  readonly profile?: string;
  readonly expires?: string;
}

export async function writeIpa(path: string, options: IpaOptions = {}): Promise<void> {
  const { bundleId = "com.example.shop", version = "1.0.0", build = "7", encryption = false, signed = true, profile = "", expires = "2099-01-01T00:00:00Z" } = options;
  const plist = (inside: string): string => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${inside}</dict></plist>`;
  await zip(path, {
    "Payload/Venule.app/Info.plist": plist(
      `<key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundleVersion</key><string>${build}</string>` +
        `${encryption === null ? "" : `<key>ITSAppUsesNonExemptEncryption</key><${encryption}/>`}<key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array>`,
    ),
    "Payload/Venule.app/Venule": "binary",
    ...(signed
      ? {
          "Payload/Venule.app/_CodeSignature/CodeResources": "x",
          "Payload/Venule.app/embedded.mobileprovision": `\u0001\u0002envelope${plist(
            `<key>TeamName</key><string>Example Team</string><key>TeamIdentifier</key><array><string>TEAM123456</string></array><key>ExpirationDate</key><date>${expires}</date>` +
              `<key>Entitlements</key><dict><key>application-identifier</key><string>TEAM123456.${bundleId}</string></dict>${profile}`,
          )}envelope`,
        }
      : {}),
  });
}
