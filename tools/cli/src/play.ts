/**
 * Google Play Developer API v3 (https://developers.google.com/android-publisher).
 * Every change happens inside an "edit", a draft of the app's page that does nothing until it is committed.
 */
import type { KeyObject } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  backoff,
  privateKey,
  PublishError,
  readPart,
  RETRIES,
  send,
  sendOnce,
  signToken,
  type Clock,
  type KeyText,
  type Reply,
} from "./upload.ts";

export interface PlayEndpoints {
  readonly api: string;
  readonly token: string;
}

export const PLAY_ENDPOINTS: PlayEndpoints = {
  api: "https://androidpublisher.googleapis.com",
  token: "https://oauth2.googleapis.com/token",
};

const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
/** Google takes pieces in multiples of 256 KB. */
const PIECE = 32 * 256 * 1024;
export const MAX_VERSION_CODE = 2_100_000_000;

export interface ServiceAccount {
  readonly email: string;
  readonly keyId: string | null;
  readonly key: KeyObject;
}

/** Reads a service account's JSON key. Its own text never goes into a message. */
export function parseServiceAccount({ text, source }: KeyText): ServiceAccount {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  const { type, client_email: email, private_key: pem, private_key_id: keyId } = data ?? {};
  if (type !== "service_account" || typeof email !== "string" || typeof pem !== "string") {
    throw new PublishError("E_PUBLISH_KEY", `${source} isn't a service account key. It has to be the JSON file from Google Cloud's Service accounts page, Keys tab.`);
  }
  const key = privateKey(pem, source);
  if (key.asymmetricKeyType !== "rsa") throw new PublishError("E_PUBLISH_KEY", `${source} has a key of the wrong kind. Google's are RSA keys.`);
  return { email, keyId: typeof keyId === "string" ? keyId : null, key };
}

export interface TrackRelease {
  readonly name?: string;
  readonly versionCodes?: readonly string[];
  readonly status?: "draft" | "inProgress" | "halted" | "completed";
  readonly userFraction?: number;
  readonly releaseNotes?: ReadonlyArray<{ readonly language: string; readonly text: string }>;
}

export interface Track {
  readonly track: string;
  readonly releases?: readonly TrackRelease[];
}

export interface PlayApp {
  readonly defaultLanguage: string;
  readonly tracks: readonly Track[];
  /** Every version code Google Play has for this app. */
  readonly versionCodes: readonly number[];
}

/** What Google calls each track. Its guide says "qa" for internal testing, and the API has long said "internal". */
const TRACK_NAMES: Readonly<Record<string, readonly string[]>> = {
  internal: ["internal", "qa"],
  closed: ["alpha"],
  open: ["beta"],
  production: ["production"],
};

/** The app's own name for a track: one of the four kinds, or a closed track that was given its own name. */
export function findTrack(asked: string, tracks: readonly Track[]): string {
  const has = (name: string): boolean => tracks.some(({ track }) => track === name);
  const found = [...(TRACK_NAMES[asked] ?? []), asked].find(has);
  if (found !== undefined) return found;
  throw new PublishError("E_PUBLISH_TRACK", `This app has no track called ${asked} on Google Play. It has: ${tracks.map(({ track }) => track).join(", ") || "none"}.`);
}

interface Refusal {
  readonly said: RegExp;
  readonly code: string;
  readonly means: string;
}

/** Google's usual refusals, and what to do about each. Google's own words always follow. */
const REFUSALS: readonly Refusal[] = [
  {
    said: /package not found|applicationNotFound/i,
    code: "E_PUBLISH_NO_APP",
    means:
      "Google Play has no such app yet, or this service account can't see it. Google only lets this API work on an app that has had one upload by hand: " +
      "in Play Console choose Create app, then Test and release > Testing > Internal testing > Create new release, and upload the AAB there once. venule publish setup has every step.",
  },
  {
    said: /has not been used in project|it is disabled|SERVICE_DISABLED|accessNotConfigured/i,
    code: "E_PUBLISH_API_OFF",
    means: "The Google Play Developer API isn't turned on in the service account's Google Cloud project. Open https://console.cloud.google.com/apis/library/androidpublisher.googleapis.com, choose Enable, and wait a few minutes.",
  },
  {
    said: /caller does not have permission|insufficient permissions|permissionDenied/i,
    code: "E_PUBLISH_PERMISSION",
    means:
      "The service account isn't allowed to do this. In Play Console open Users and permissions, invite its email address, and give it View app information (read-only) and " +
      "Release apps to testing tracks for this app (and Release to production, exclude devices, and use Play App Signing if it should reach production). New permissions can take a while to work.",
  },
  {
    said: /version code \d+ has already been used/i,
    code: "E_PUBLISH_VERSION",
    means: "Google Play has had this version code before, and each can be used only once. Run venule publish android --bump, build again, and send that.",
  },
  {
    said: /only releases with status draft/i,
    code: "E_PUBLISH_DRAFT_APP",
    means:
      "The app itself is still a draft on Google Play, so it only takes draft releases. Send again with --draft and press Start rollout in Play Console, " +
      "or finish the tasks on the app's Dashboard there and publish it once.",
  },
  {
    said: /target(s|ing)? (at least )?API level/i,
    code: "E_PUBLISH_TARGET_API",
    means: "The app targets an Android version that is too old for Google Play. Raise target_api under [targets.android] in venule.toml, build again, and test it on a phone with that version.",
  },
  {
    said: /signed with the wrong key|wrong certificate|different certificate/i,
    code: "E_PUBLISH_SIGNATURE",
    means: "This AAB is signed with another key than the app's first upload. Build with that same --keystore. If it's lost, Play Console can reset it: Test and release > App integrity > Play App Signing.",
  },
  {
    said: /package name|wrong package/i,
    code: "E_PUBLISH_PACKAGE",
    means: "The package name in the AAB isn't the one this app has on Google Play. Set application_id under [targets.android] in venule.toml to the app's name there. It can't be changed on Google Play.",
  },
  {
    said: /CHANGES_ALREADY_IN_REVIEW|already have changes in review/i,
    code: "E_PUBLISH_IN_REVIEW",
    means: "Google is still reviewing earlier changes to this app. Wait until that is done, or add --cancel-review to withdraw them and send everything again.",
  },
  {
    said: /edit has (expired|been deleted)|editExpired|edit.*(invalid|no longer)|editConflict/i,
    code: "E_PUBLISH_CONFLICT",
    means: "Someone else changed this app on Google Play in the meantime, which cancels what was being sent. Nothing was published. Try again.",
  },
];

interface GoogleError {
  readonly error?: string | { readonly message?: string; readonly status?: string; readonly details?: unknown };
  readonly error_description?: string;
}

export function playRefusal(reply: Reply, doing: string): PublishError {
  const { error } = (reply.json ?? {}) as GoogleError;
  const message = typeof error === "object" ? error.message ?? "" : "";
  const known = REFUSALS.find(({ said }) => said.test(`${message} ${JSON.stringify(error ?? "")}`));
  const words = message || `HTTP ${reply.status}`;
  if (known !== undefined) return new PublishError(known.code, known.means, [`Google said: ${words}`]);
  if (reply.status >= 500) return new PublishError("E_PUBLISH_BUSY", `Google Play had trouble of its own while ${doing}. Try again later.`, [`Google said: ${words}`]);
  return new PublishError("E_PUBLISH_REFUSED", `Google Play refused while ${doing}.`, [`Google said: ${words}`]);
}

export interface PlayClient {
  /** Opens an edit. Google keeps one per account and app, and gives up on it by itself if it's never committed. */
  readonly openEdit: (applicationId: string) => Promise<PlayEdit>;
}

export interface PlayEdit {
  readonly read: () => Promise<PlayApp>;
  readonly uploadBundle: (path: string, progress: (sent: number, total: number) => void) => Promise<{ versionCode: number; sha256?: string }>;
  readonly uploadSymbols: (versionCode: number, kind: "nativeCode" | "proguard", path: string) => Promise<void>;
  readonly release: (track: string, release: TrackRelease) => Promise<void>;
  /** Makes the edit real. Says whether Google waits for someone to press the button for its review. */
  readonly commit: (options: { readonly cancelReview: boolean }) => Promise<{ readonly needsSending: boolean }>;
  readonly discard: () => Promise<void>;
}

export function playClient(account: ServiceAccount, endpoints: PlayEndpoints, clock: Clock): PlayClient {
  let token = { value: "", until: 0 };

  /** Google swaps a statement signed with the account's key for a token that lasts an hour. */
  async function accessToken(): Promise<string> {
    if (clock.now() < token.until) return token.value;
    const now = Math.floor(clock.now() / 1000);
    const assertion = signToken(
      { alg: "RS256", typ: "JWT", ...(account.keyId === null ? {} : { kid: account.keyId }) },
      { iss: account.email, scope: SCOPE, aud: PLAY_ENDPOINTS.token, iat: now, exp: now + 3600 },
      account.key,
    );
    const reply = await send(endpoints.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      repeatable: true,
    }, clock);
    const { access_token: value, expires_in: seconds } = (reply.json ?? {}) as { access_token?: string; expires_in?: number };
    if (reply.status !== 200 || value === undefined) {
      const { error, error_description: words } = (reply.json ?? {}) as GoogleError;
      throw new PublishError(
        "E_PUBLISH_KEY",
        "Google didn't accept the service account's key. It may have been deleted (Google Cloud > Service accounts > Keys), or this computer's clock is wrong.",
        [`Google said: ${[error, words].filter((part) => typeof part === "string").join(", ") || `HTTP ${reply.status}`}`],
      );
    }
    token = { value, until: clock.now() + ((seconds ?? 3600) - 300) * 1000 };
    return value;
  }

  async function call(method: string, path: string, doing: string, body?: unknown, repeatable?: boolean): Promise<Reply> {
    const reply = await send(`${endpoints.api}${path}`, {
      method,
      headers: { authorization: `Bearer ${await accessToken()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(repeatable === undefined ? {} : { repeatable }),
    }, clock);
    if (reply.status < 200 || reply.status > 299) throw playRefusal(reply, doing);
    return reply;
  }

  /** Google's resumable upload: open a session, send pieces, and ask how far it got whenever something goes wrong. */
  async function uploadFile(path: string, file: string, doing: string, progress: (sent: number, total: number) => void): Promise<unknown> {
    const total = (await stat(file)).size;
    const opened = await send(`${endpoints.api}/upload${path}?uploadType=resumable`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await accessToken()}`,
        "x-upload-content-type": "application/octet-stream",
        "x-upload-content-length": String(total),
      },
      // An unused session is simply forgotten.
      repeatable: true,
    }, clock);
    const session = opened.headers.get("location");
    if (opened.status !== 200 || session === null) throw playRefusal(opened, doing);

    let sent = 0;
    let failures = 0;
    let unsure = false;
    for (;;) {
      const size = Math.min(PIECE, total - sent);
      let reply: Reply | null = null;
      try {
        reply = await sendOnce(session, {
          method: "PUT",
          headers: { "content-range": unsure ? `bytes */${total}` : `bytes ${sent}-${sent + size - 1}/${total}` },
          body: unsure ? new Uint8Array(0) : await readPart(file, sent, size),
          timeoutMs: 600_000,
        });
      } catch (error) {
        if (failures >= RETRIES || (error as PublishError).code !== "E_PUBLISH_NETWORK") throw error;
      }
      if (reply?.status === 200 || reply?.status === 201) {
        progress(total, total);
        return reply.json;
      }
      if (reply?.status === 308) {
        // Only what the Range header confirms has arrived, whatever was sent.
        const last = /-(\d+)$/.exec(reply.headers.get("range") ?? "")?.[1];
        const arrived = last === undefined ? 0 : Number(last) + 1;
        if (arrived > sent) failures = 0;
        else if (!unsure && ++failures > RETRIES) throw new PublishError("E_PUBLISH_NETWORK", "Google Play keeps losing what is sent. Try again later.");
        sent = arrived;
        unsure = false;
        progress(sent, total);
        continue;
      }
      if (reply !== null && reply.status !== 429 && reply.status < 500) throw playRefusal(reply, doing);
      if (failures >= RETRIES) throw playRefusal(reply!, doing);
      await clock.sleep(backoff(failures));
      failures += 1;
      unsure = true;
    }
  }

  return {
    openEdit: async (applicationId) => {
      const app = `/androidpublisher/v3/applications/${encodeURIComponent(applicationId)}/edits`;
      // Opening another edit only replaces this account's last one, so asking twice is harmless.
      const { id } = (await call("POST", app, "opening the app", {}, true)).json as { id: string };
      const edit = `${app}/${encodeURIComponent(id)}`;
      return {
        read: async () => {
          const get = async (part: string): Promise<unknown> => (await call("GET", `${edit}/${part}`, "reading the app")).json;
          const { defaultLanguage } = (await get("details")) as { defaultLanguage?: string };
          const { bundles = [] } = (await get("bundles")) as { bundles?: Array<{ versionCode: number }> };
          const { apks = [] } = (await get("apks")) as { apks?: Array<{ versionCode: number }> };
          const { tracks = [] } = (await get("tracks")) as { tracks?: Track[] };
          const released = tracks.flatMap(({ releases = [] }) => releases.flatMap(({ versionCodes = [] }) => versionCodes.map(Number)));
          return {
            defaultLanguage: defaultLanguage ?? "en-US",
            tracks,
            versionCodes: [...new Set([...bundles, ...apks].map(({ versionCode }) => versionCode).concat(released))].sort((a, b) => a - b),
          };
        },
        uploadBundle: async (path, progress) => (await uploadFile(`${edit}/bundles`, path, "taking the AAB", progress)) as { versionCode: number; sha256?: string },
        uploadSymbols: async (versionCode, kind, path) => {
          await uploadFile(`${edit}/apks/${versionCode}/deobfuscationFiles/${kind}`, path, "taking the debug symbols", () => {});
        },
        release: async (track, release) => {
          await call("PUT", `${edit}/tracks/${encodeURIComponent(track)}`, "setting up the release", { track, releases: [release] });
        },
        commit: async ({ cancelReview }) => {
          // Without this, Google quietly withdraws whatever is in review and starts over.
          const review = cancelReview ? "CANCEL_IN_REVIEW_AND_SUBMIT" : "ERROR_IF_IN_REVIEW";
          const commit = (more: string): Promise<Reply> => call("POST", `${edit}:commit?changesInReviewBehavior=${review}${more}`, "publishing", undefined, false);
          try {
            await commit("");
            return { needsSending: false };
          } catch (error) {
            if (!(error instanceof PublishError)) throw error;
            // After a rejection Google wants a person to send the next changes for review, and says so with this name.
            if (error.errors.some((words) => words.includes("changesNotSentForReview"))) {
              await commit("&changesNotSentForReview=true");
              return { needsSending: true };
            }
            if (error.code === "E_PUBLISH_NETWORK" || error.code === "E_PUBLISH_BUSY") {
              throw new PublishError("E_PUBLISH_UNSURE", "The connection failed at the very last step, so this release may or may not have gone out. Look at the track in Play Console before trying again.", error.errors);
            }
            throw error;
          }
        },
        discard: async () => {
          // An edit left behind does nothing and expires, so failing to remove it isn't worth a message.
          await sendOnce(`${endpoints.api}${edit}`, { method: "DELETE", headers: { authorization: `Bearer ${await accessToken()}` }, timeoutMs: 10_000 }).catch(() => null);
        },
      };
    },
  };
}
