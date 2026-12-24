/**
 * App Store Connect API (https://developer.apple.com/documentation/appstoreconnectapi).
 * Builds go up through its Build Uploads part, which needs no Mac, no Xcode and no Transporter.
 */
import type { KeyObject } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { privateKey, PublishError, readPart, send, signToken, type Clock, type KeyText, type Reply } from "./upload.ts";

export const APP_STORE_ENDPOINT = "https://api.appstoreconnect.apple.com";

/** Apple turns away tokens that live longer than 20 minutes, so a new one is made well before that. */
const TOKEN_SECONDS = 15 * 60;
const POLL_MS = 15_000;
const WAIT_MS = 60 * 60_000;

export interface ApiKey {
  readonly keyId: string;
  /** Null for a person's individual key, which has no issuer. */
  readonly issuerId: string | null;
  readonly key: KeyObject;
}

/** Reads a .p8 key. Apple names the file after the key's ID, so the ID is only needed when the file was renamed. */
export function parseApiKey({ text, source }: KeyText, keyId: string, issuerId: string): ApiKey {
  const id = keyId || /AuthKey_([A-Z0-9]+)\.p8$/i.exec(basename(source))?.[1] || "";
  const key = privateKey(text.replaceAll("\\n", "\n"), source);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new PublishError("E_PUBLISH_KEY", `${source} isn't an App Store Connect API key. It has to be the .p8 file from Users and Access > Integrations.`);
  }
  if (!/^[A-Z0-9]{8,}$/i.test(id)) {
    throw new PublishError("E_PUBLISH_KEY", "Say which key this is with --key-id or $VENULE_APPSTORE_KEY_ID. It's in the Key ID column under Users and Access > Integrations.");
  }
  if (issuerId !== "" && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(issuerId)) {
    throw new PublishError("E_PUBLISH_KEY", "The issuer ID doesn't look right. It's the long ID with dashes above the list of keys under Users and Access > Integrations.");
  }
  return { keyId: id, issuerId: issuerId === "" ? null : issuerId, key };
}

interface Resource {
  readonly id: string;
  readonly type: string;
  readonly attributes?: Record<string, unknown>;
  readonly relationships?: Record<string, { readonly data?: { readonly id: string } | null }>;
}

interface Answer {
  readonly data?: Resource | Resource[];
  readonly included?: Resource[];
}

interface Detail {
  readonly code?: string;
  readonly title?: string;
  readonly detail?: string;
  readonly description?: string;
}

interface Refusal {
  readonly said: RegExp;
  readonly means: string;
}

/** Apple's usual refusals, some at once and some after processing, and what to do about each. */
const REFUSALS: readonly Refusal[] = [
  {
    said: /REQUIRED_AGREEMENTS|agreement/i,
    means: "Apple waits for an agreement to be signed. The Account Holder has to open App Store Connect > Business (and https://developer.apple.com/account) and accept it.",
  },
  {
    said: /90189|redundant binary|ENTITY_ERROR\.ATTRIBUTE\.INVALID\.DUPLICATE|already been (used|uploaded)/i,
    means: "App Store Connect already has this build number for this version. Run venule publish ios --bump, build again, and send that.",
  },
  {
    said: /90186|90062|train version|must contain a higher version/i,
    means: "This version is already in the App Store, so it takes no more builds. Raise version under [app] in venule.toml and build again.",
  },
  {
    said: /90683|purpose string/i,
    means: "The app uses something it doesn't explain. Add the reason under [targets.ios.permissions] in venule.toml and build again.",
  },
  {
    said: /90725|SDK version issue/i,
    means: "The app was built with an Xcode that is too old for Apple now. Update Xcode and build again.",
  },
  {
    said: /90034|90035|90161|90164|invalid signature|code sign/i,
    means: "The app isn't signed for the App Store. Build with an Apple Distribution certificate and an App Store profile.",
  },
  {
    said: /9105[36]|9106[0-9]|privacy manifest/i,
    means: "The privacy manifest (PrivacyInfo.xcprivacy) doesn't match what the app or a library in it uses.",
  },
];

function explain(details: readonly Detail[]): { means: string | undefined; words: string[] } {
  const words = details.map(({ code, title, detail, description }) => `${detail ?? description ?? title ?? "no reason given"}${code === undefined ? "" : ` (${code})`}`);
  return { means: REFUSALS.find(({ said }) => words.some((line) => said.test(line)))?.means, words: words.map((line) => `Apple said: ${line}`) };
}

export function appStoreRefusal(reply: Reply, doing: string): PublishError {
  const { errors = [] } = (reply.json ?? {}) as { errors?: Detail[] };
  const { means, words } = explain(errors);
  const lines = words.length > 0 ? words : [`Apple answered HTTP ${reply.status}`];
  if (means !== undefined) return new PublishError("E_PUBLISH_REFUSED", means, lines);
  if (reply.status === 401) {
    return new PublishError(
      "E_PUBLISH_KEY",
      "App Store Connect didn't accept the key. Check that the key ID and the issuer ID belong to this .p8 file (a team key needs its issuer ID, an individual key has none), that the key wasn't revoked, and that this computer's clock is right.",
      lines,
    );
  }
  if (reply.status === 403) {
    return new PublishError("E_PUBLISH_PERMISSION", `The API key's role isn't allowed to do this (${doing}). Make a key with the App Manager role under Users and Access > Integrations.`, lines);
  }
  if (reply.status === 429) return new PublishError("E_PUBLISH_BUSY", "This key has used up Apple's requests for this hour. Try again in an hour.", lines);
  return new PublishError("E_PUBLISH_REFUSED", `App Store Connect refused while ${doing}.`, lines);
}

export interface StoreApp {
  readonly id: string;
  readonly name: string;
  readonly locale: string;
}

export interface StoreBuild {
  readonly version: string;
  readonly build: string;
}

export interface TestGroup {
  readonly id: string;
  readonly name: string;
  readonly internal: boolean;
  /** Internal groups can take every build by themselves. */
  readonly automatic: boolean;
}

export interface ProcessedBuild {
  readonly id: string;
  /** Null when neither the app nor anyone on the website has said. */
  readonly nonExemptEncryption: boolean | null;
}

export type Attached = "testing" | "waiting-for-review" | "waiting-for-export-answer";

export interface AppStoreClient {
  readonly findApp: (bundleId: string) => Promise<StoreApp>;
  /** Builds that Apple has or is working on. Ones that failed leave their number free. */
  readonly builds: (app: StoreApp) => Promise<readonly StoreBuild[]>;
  readonly groups: (app: StoreApp) => Promise<readonly TestGroup[]>;
  /** Sends the IPA and returns the upload's ID. */
  readonly upload: (app: StoreApp, build: StoreBuild, path: string, progress: (sent: number, total: number) => void) => Promise<string>;
  /** The ID of an upload made earlier, or null when it came from before Apple kept them. */
  readonly findUpload: (app: StoreApp, build: StoreBuild) => Promise<string | null>;
  /** Waits until Apple has checked the build. Throws what Apple found wrong. */
  readonly processed: (app: StoreApp, build: StoreBuild, uploadId: string | null) => Promise<ProcessedBuild>;
  readonly declareExempt: (build: ProcessedBuild) => Promise<void>;
  readonly whatToTest: (build: ProcessedBuild, notes: ReadonlyMap<string, string>) => Promise<void>;
  readonly addToGroup: (build: ProcessedBuild, group: TestGroup) => Promise<Attached>;
}

/** Compares numbers such as 7, 1.10 and 1.9 the way Apple does, part by part. */
export function compareBuilds(a: string, b: string): number {
  const [left, right] = [a, b].map((value) => value.split(".").map(Number)) as [number[], number[]];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The same build number with its last part one higher. */
export function nextBuild(build: string): string {
  const parts = build.split(".");
  return [...parts.slice(0, -1), Number(parts.at(-1)) + 1].join(".");
}

export function appStoreClient(apiKey: ApiKey, endpoint: string, clock: Clock): AppStoreClient {
  let token = { value: "", until: 0 };

  function bearer(): string {
    if (clock.now() >= token.until) {
      const now = Math.floor(clock.now() / 1000);
      const who = apiKey.issuerId === null ? { sub: "user" } : { iss: apiKey.issuerId };
      token = {
        value: signToken({ alg: "ES256", kid: apiKey.keyId, typ: "JWT" }, { ...who, iat: now, exp: now + TOKEN_SECONDS, aud: "appstoreconnect-v1" }, apiKey.key),
        until: clock.now() + (TOKEN_SECONDS - 5 * 60) * 1000,
      };
    }
    return `Bearer ${token.value}`;
  }

  async function call(method: string, path: string, doing: string, body?: unknown): Promise<Answer> {
    const reply = await send(`${endpoint}${path}`, {
      method,
      headers: { authorization: bearer(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // Every PATCH here sets a value, so repeating one changes nothing. A POST could make a second build.
      ...(method === "PATCH" ? { repeatable: true } : {}),
    }, clock);
    if (reply.status < 200 || reply.status > 299) throw appStoreRefusal(reply, doing);
    return (reply.json ?? {}) as Answer;
  }

  const query = (values: Record<string, string>): string => `?${new URLSearchParams(values)}`;
  const list = (answer: Answer): Resource[] => (Array.isArray(answer.data) ? answer.data : []);
  const one = (answer: Answer): Resource => answer.data as Resource;
  const word = (resource: Resource | undefined, name: string): string => String(resource?.attributes?.[name] ?? "");
  const link = (type: string, id: string): { data: { type: string; id: string } } => ({ data: { type, id } });

  async function findBuild(app: StoreApp, { version, build }: StoreBuild): Promise<Resource | undefined> {
    return list(await call("GET", `/v1/builds${query({
      "filter[app]": app.id,
      "filter[version]": build,
      "filter[preReleaseVersion.version]": version,
      "filter[preReleaseVersion.platform]": "IOS",
    })}`, "looking for the build"))[0];
  }

  function tooLong(build: StoreBuild): PublishError {
    return new PublishError(
      "E_PUBLISH_WAIT",
      `Apple is still working on build ${build.build} after an hour. It was sent and nothing needs to be sent again. Finish later with: venule publish ios --uploaded ${build.build}`,
    );
  }

  return {
    findApp: async (bundleId) => {
      const found = list(await call("GET", `/v1/apps${query({ "filter[bundleId]": bundleId, limit: "200" })}`, "looking for the app")).find((app) => word(app, "bundleId") === bundleId);
      if (found !== undefined) return { id: found.id, name: word(found, "name"), locale: word(found, "primaryLocale") || "en-US" };
      throw new PublishError(
        "E_PUBLISH_NO_APP",
        `App Store Connect has no app with the bundle ID ${bundleId}, or this key can't see it. Make it once by hand: App Store Connect > Apps > + > New App. venule publish setup has every step.`,
      );
    },

    builds: async (app) => {
      const builds = await call("GET", `/v1/builds${query({ "filter[app]": app.id, "filter[preReleaseVersion.platform]": "IOS", sort: "-uploadedDate", include: "preReleaseVersion", limit: "200" })}`, "reading the builds");
      const uploads = await call("GET", `/v1/apps/${app.id}/buildUploads${query({ "filter[platform]": "IOS", "filter[state]": "PROCESSING,COMPLETE", sort: "-uploadedDate", limit: "200" })}`, "reading the uploads");
      const versions = new Map((builds.included ?? []).map((version) => [version.id, word(version, "version")]));
      return [
        ...list(builds).map((build) => ({ version: versions.get(build.relationships?.preReleaseVersion?.data?.id ?? "") ?? "", build: word(build, "version") })),
        ...list(uploads).map((upload) => ({ version: word(upload, "cfBundleShortVersionString"), build: word(upload, "cfBundleVersion") })),
      ];
    },

    groups: async (app) =>
      list(await call("GET", `/v1/betaGroups${query({ "filter[app]": app.id, limit: "200" })}`, "reading the TestFlight groups")).map((group) => ({
        id: group.id,
        name: word(group, "name"),
        internal: group.attributes?.isInternalGroup === true,
        automatic: group.attributes?.hasAccessToAllBuilds === true,
      })),

    upload: async (app, build, path, progress) => {
      const total = (await stat(path)).size;
      const upload = one(await call("POST", "/v1/buildUploads", "starting the upload", {
        data: {
          type: "buildUploads",
          attributes: { cfBundleShortVersionString: build.version, cfBundleVersion: build.build, platform: "IOS" },
          relationships: { app: link("apps", app.id) },
        },
      }));
      const file = one(await call("POST", "/v1/buildUploadFiles", "starting the upload", {
        data: {
          type: "buildUploadFiles",
          attributes: { assetType: "ASSET", fileName: basename(path), fileSize: total, uti: "com.apple.ipa" },
          relationships: { buildUpload: link("buildUploads", upload.id) },
        },
      }));
      const parts = (file.attributes?.uploadOperations ?? []) as ReadonlyArray<{
        method: string;
        url: string;
        offset: number;
        length: number;
        requestHeaders?: ReadonlyArray<{ name: string; value: string }>;
      }>;
      if (parts.reduce((sum, { length }) => sum + length, 0) !== total) throw new PublishError("E_PUBLISH_REFUSED", "Apple's instructions for sending this file don't add up to its size. Try again.");
      let sent = 0;
      for (const { method, url, offset, length, requestHeaders = [] } of parts) {
        // These addresses are signed by themselves. Apple says not to send the key's token there.
        const reply = await send(url, {
          method,
          headers: Object.fromEntries(requestHeaders.map(({ name, value }) => [name, value])),
          body: await readPart(path, offset, length),
          timeoutMs: 30 * 60_000,
          repeatable: true,
        }, clock);
        if (reply.status < 200 || reply.status > 299) throw new PublishError("E_PUBLISH_NETWORK", `Apple's file server refused part of the upload (HTTP ${reply.status}). Nothing was published. Try again.`);
        sent += length;
        progress(sent, total);
      }
      await call("PATCH", `/v1/buildUploadFiles/${file.id}`, "finishing the upload", { data: { type: "buildUploadFiles", id: file.id, attributes: { uploaded: true } } });
      return upload.id;
    },

    findUpload: async (app, build) =>
      list(await call("GET", `/v1/apps/${app.id}/buildUploads${query({
        "filter[cfBundleShortVersionString]": build.version,
        "filter[cfBundleVersion]": build.build,
        "filter[platform]": "IOS",
        "filter[state]": "PROCESSING,COMPLETE",
        sort: "-uploadedDate",
      })}`, "looking for the upload"))[0]?.id ?? null,

    processed: async (app, build, uploadId) => {
      const end = clock.now() + WAIT_MS;
      // First Apple takes the file apart and checks it, then the build itself is made ready.
      let buildId: string | undefined;
      while (uploadId !== null && buildId === undefined) {
        const upload = one(await call("GET", `/v1/buildUploads/${uploadId}?include=build`, "waiting for Apple's checks"));
        const { state, errors = [] } = (upload.attributes?.state ?? {}) as { state?: string; errors?: Detail[] };
        if (state === "FAILED") {
          const { means, words } = explain(errors);
          throw new PublishError("E_PUBLISH_REJECTED", means ?? "Apple took the file, checked it, and turned it down.", words);
        }
        if (state === "COMPLETE") {
          buildId = upload.relationships?.build?.data?.id;
          break;
        }
        if (clock.now() > end) throw tooLong(build);
        await clock.sleep(POLL_MS);
      }
      for (;;) {
        const found = buildId === undefined ? await findBuild(app, build) : one(await call("GET", `/v1/builds/${buildId}`, "waiting for the build"));
        const state = word(found, "processingState");
        if (state === "VALID") {
          const said = found!.attributes?.usesNonExemptEncryption;
          return { id: found!.id, nonExemptEncryption: typeof said === "boolean" ? said : null };
        }
        if (state === "FAILED" || state === "INVALID") {
          throw new PublishError("E_PUBLISH_REJECTED", `Apple marked build ${build.build} as ${state.toLowerCase()}. The reason is in the email it sent to the account, and under TestFlight in App Store Connect.`);
        }
        if (clock.now() > end) {
          if (found !== undefined || uploadId !== null) throw tooLong(build);
          throw new PublishError("E_PUBLISH_NO_BUILD", `App Store Connect has no build ${build.build} of version ${build.version}.`);
        }
        await clock.sleep(POLL_MS);
      }
    },

    declareExempt: async (build) => {
      await call("PATCH", `/v1/builds/${build.id}`, "answering the export question", { data: { type: "builds", id: build.id, attributes: { usesNonExemptEncryption: false } } });
    },

    whatToTest: async (build, notes) => {
      const existing = list(await call("GET", `/v1/builds/${build.id}/betaBuildLocalizations?limit=50`, "reading the test notes"));
      for (const [locale, whatsNew] of notes) {
        const old = existing.find((localization) => word(localization, "locale") === locale);
        if (old === undefined) {
          await call("POST", "/v1/betaBuildLocalizations", "writing what to test", {
            data: { type: "betaBuildLocalizations", attributes: { locale, whatsNew }, relationships: { build: link("builds", build.id) } },
          });
        } else {
          await call("PATCH", `/v1/betaBuildLocalizations/${old.id}`, "writing what to test", { data: { type: "betaBuildLocalizations", id: old.id, attributes: { whatsNew } } });
        }
      }
    },

    addToGroup: async (build, group) => {
      const state = async (): Promise<Resource> => one(await call("GET", `/v1/builds/${build.id}/buildBetaDetail`, "reading the test status"));
      if (!(group.internal && group.automatic)) {
        await call("POST", `/v1/betaGroups/${group.id}/relationships/builds`, "adding the build to the group", { data: [{ type: "builds", id: build.id }] });
      }
      const detail = await state();
      const now = word(detail, group.internal ? "internalBuildState" : "externalBuildState");
      if (now === "MISSING_EXPORT_COMPLIANCE") return "waiting-for-export-answer";
      if (group.internal) return "testing";
      // Without this the testers hear nothing once Apple approves, until someone presses Notify Testers.
      await call("PATCH", `/v1/buildBetaDetails/${detail.id}`, "asking Apple to tell the testers", { data: { type: "buildBetaDetails", id: detail.id, attributes: { autoNotifyEnabled: true } } });
      if (now !== "READY_FOR_BETA_SUBMISSION") return now === "WAITING_FOR_BETA_REVIEW" || now === "IN_BETA_REVIEW" ? "waiting-for-review" : "testing";
      await call("POST", "/v1/betaAppReviewSubmissions", "sending the build to TestFlight review", { data: { type: "betaAppReviewSubmissions", relationships: { build: link("builds", build.id) } } });
      return "waiting-for-review";
    },
  };
}
