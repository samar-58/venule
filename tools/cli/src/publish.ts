/**
 * `venule publish`: puts a release build on TestFlight or a Google Play track.
 * Nothing leaves this computer before the person has seen what goes where and agreed, and a test track is meant unless they name production.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadAndroidHostConfig } from "./android.ts";
import { APP_STORE_ENDPOINT, appStoreClient, compareBuilds, nextBuild, parseApiKey, type AppStoreClient, type TestGroup } from "./appstore.ts";
import { loadIosHostConfig, parseMobileManifest, type MobileManifest } from "./manifest.ts";
import { findTrack, MAX_VERSION_CODE, parseServiceAccount, PLAY_ENDPOINTS, playClient, type PlayClient, type PlayEndpoints, type Track, type TrackRelease } from "./play.ts";
import { storeReadinessChecks } from "./signing.ts";
import { type Env, isFile, readText, writeText } from "./sys.ts";
import { inspectAab, inspectIpa, PublishError, readKey, realClock, type Clock } from "./upload.ts";

export const PLAY_KEY_ENV = "VENULE_PLAY_SERVICE_ACCOUNT";
export const APPSTORE_KEY_ENV = "VENULE_APPSTORE_KEY";
export const APPSTORE_KEY_ID_ENV = "VENULE_APPSTORE_KEY_ID";
export const APPSTORE_ISSUER_ENV = "VENULE_APPSTORE_ISSUER_ID";

/** Google Play's limit is in its help. TestFlight's is what its own form allows. */
const NOTES_LIMIT = { android: 500, ios: 4000 } as const;

export interface PublishDeps {
  readonly env: Env;
  readonly clock: Clock;
  readonly playEndpoints: PlayEndpoints;
  readonly appStoreEndpoint: string;
  readonly say: (line: string) => void;
  /** Asks the person at the keyboard, or null when nobody is there. */
  readonly ask: ((question: string) => Promise<string>) | null;
}

function realDeps(json: boolean): PublishDeps {
  return {
    env: process.env,
    clock: realClock,
    playEndpoints: PLAY_ENDPOINTS,
    appStoreEndpoint: APP_STORE_ENDPOINT,
    say: json ? () => {} : (line) => console.log(line),
    ask: json || !process.stdin.isTTY ? null : async (question) => {
      const lines = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await lines.question(question);
      } finally {
        lines.close();
      }
    },
  };
}

export interface PublishContext {
  /** The app's folder. */
  readonly root: string;
  /** The whole project, where that is somewhere else. */
  readonly project?: string;
  readonly output: (value: unknown, json: boolean) => void;
}

type Platform = "ios" | "android";

interface Job {
  readonly root: string;
  readonly project: string;
  readonly deps: PublishDeps;
  readonly value: (name: string) => string;
  readonly has: (name: string) => boolean;
  readonly manifest: MobileManifest;
}

const usage = (message: string): PublishError => new PublishError("E_USAGE", message);

/** Options that mean nothing for the other store. */
const ONLY: Readonly<Record<Platform, readonly string[]>> = {
  android: ["--service-account", "--track", "--rollout", "--draft", "--symbols", "--mapping", "--cancel-review"],
  ios: ["--api-key", "--key-id", "--issuer", "--group", "--exempt-encryption", "--no-wait"],
};

// --- What is sent ---

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The release build in the usual folder, or the file that was named. */
async function buildFile(job: Job, platform: Platform): Promise<string> {
  const given = job.value("--file");
  if (given !== "") {
    const path = resolve(job.root, given);
    if (!(await isFile(path))) throw new PublishError("E_PUBLISH_FILE", `File not found: ${given}`);
    return path;
  }
  const folder = platform === "android" ? "build/android" : "build/ios-device";
  const names = await readdir(join(job.root, folder)).catch(() => [] as string[]);
  const ready = names.filter((name) => (platform === "android" ? name.endsWith("-release.aab") : name.endsWith(".ipa")));
  if (ready.length === 1) return join(job.root, folder, ready[0]!);
  if (ready.length > 1) throw new PublishError("E_PUBLISH_FILE", `${folder} has ${ready.join(" and ")}. Say which with --file.`);
  if (names.some((name) => name.endsWith("-unsigned.aab"))) throw new PublishError("E_PUBLISH_FILE", `The AAB in ${folder} isn't signed. Build it again with --keystore.`);
  const command = platform === "android"
    ? "venule build --platform android --release --format aab --keystore <your upload key>"
    : "venule build --platform ios --release --format ipa, with VENULE_IOS_SIGN_IDENTITY and VENULE_IOS_PROFILE set";
  throw new PublishError("E_PUBLISH_FILE", `There's no release build in ${folder}. Make one with ${command}.`);
}

/** Notes from the words themselves, one text file, or a folder with a file for each language, such as de-DE.txt. */
async function readNotes(job: Job, platform: Platform): Promise<ReadonlyMap<string | null, string>> {
  const given = job.value("--notes");
  if (given === "") return new Map();
  const path = resolve(job.root, given);
  const found = await stat(path).catch(() => null);
  const notes = new Map<string | null, string>();
  if (found?.isDirectory()) {
    for (const name of (await readdir(path)).filter((file) => file.endsWith(".txt")).sort()) {
      const language = name.slice(0, -".txt".length);
      if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(language)) throw usage(`${given}/${name} should be named after a language, such as en-US.txt or de-DE.txt.`);
      notes.set(language, (await readText(join(path, name))).trim());
    }
    if (notes.size === 0) throw usage(`${given} has no .txt files. Add one for each language, such as en-US.txt.`);
  } else if (found?.isFile()) {
    notes.set(null, (await readText(path)).trim());
  } else if (/^\S+(\/\S+|\.txt)$/.test(given)) {
    throw usage(`Notes not found: ${given}`);
  } else {
    notes.set(null, given.trim());
  }
  for (const [language, text] of notes) {
    const length = [...text].length;
    if (length === 0) throw usage(`The notes${language === null ? "" : ` for ${language}`} are empty.`);
    if (length > NOTES_LIMIT[platform]) throw usage(`The notes${language === null ? "" : ` for ${language}`} are ${length} characters long. The most allowed is ${NOTES_LIMIT[platform]}.`);
  }
  return notes;
}

/** Notes without a language are in the app's main one, which only the store knows. */
function inLanguages(notes: ReadonlyMap<string | null, string>, main: string): ReadonlyMap<string, string> {
  return new Map([...notes].map(([language, text]) => [language ?? main, text]));
}

/** Runs the checks of `doctor --store` for this phone. */
async function checkStoreReady(job: Job, platform: Platform): Promise<void> {
  const other = platform === "ios" ? "android" : "ios";
  const failed = (await storeReadinessChecks(job.project)).filter((check) => !check.ok && !check.optional && !check.name.includes(other));
  if (failed.length === 0) return;
  throw new PublishError(
    "E_PUBLISH_NOT_READY",
    "The app isn't ready for the store yet:",
    failed.flatMap(({ detail, errors = [] }) => [...(detail === undefined ? [] : [detail]), ...errors]),
  );
}

function refuseProblems(problems: ReadonlyArray<string | false>): void {
  const found = problems.filter((problem) => problem !== false);
  if (found.length > 0) throw new PublishError("E_PUBLISH_FILE", "This file can't go to the store:", found);
}

// --- Asking ---

function table(rows: ReadonlyArray<readonly [string, string]>): string {
  return rows.filter(([, value]) => value !== "").map(([label, value]) => `  ${label.padEnd(14)}${value}`).join("\n");
}

/** Shows what is about to happen. True to go on, false for a dry run. Throws when the person says no. */
async function agreed(job: Job, rows: ReadonlyArray<readonly [string, string]>, production: boolean): Promise<boolean> {
  job.deps.say(`${table(rows)}\n`);
  if (job.has("--dry-run")) return false;
  if (job.has("--yes")) return true;
  if (job.deps.ask === null) throw usage("Nobody is here to agree to this. Add --yes to send it without asking, or --dry-run to only check.");
  const answer = (await job.deps.ask(production ? "This goes to people outside your tests. Type production to send it: " : "Send it? [y/N] ")).trim().toLowerCase();
  if (production ? answer === "production" : answer === "y" || answer === "yes") return true;
  throw new PublishError("E_PUBLISH_CANCELLED", "Nothing was sent.");
}

function progressLine(deps: PublishDeps): (sent: number, total: number) => void {
  let shown = 0;
  return (sent, total) => {
    const percent = Math.floor((sent / total) * 100);
    if (percent < 100 && percent - shown < 10) return;
    shown = percent;
    deps.say(`Sent ${percent}% of ${megabytes(total)}`);
  };
}

// --- Version numbers ---

/** Sets one value in venule.toml and leaves every other line, comments included, as it was. */
export function setTomlValue(text: string, section: string, key: string, value: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.replace(/#.*/, "").trim() === `[${section}]`);
  if (start < 0) return `${text.trimEnd()}\n\n[${section}]\n${key} = ${value}\n`;
  const next = lines.findIndex((line, index) => index > start && /^\s*\[[^"]*\]\s*(#.*)?$/.test(line));
  const end = next < 0 ? lines.length : next;
  const at = lines.findIndex((line, index) => index > start && index < end && new RegExp(`^\\s*${key}\\s*=`).test(line));
  if (at < 0) lines.splice(start + 1, 0, `${key} = ${value}`);
  else lines[at] = lines[at]!.replace(/=\s*("[^"]*"|[^\s#]+)/, `= ${value}`);
  return lines.join("\n");
}

async function bump(job: Job, platform: Platform, number: string): Promise<Record<string, unknown>> {
  const path = join(job.root, "venule.toml");
  const [section, key, value] = platform === "android" ? ["targets.android", "version_code", number] : ["targets.ios", "build_number", `"${number}"`];
  if (job.has("--dry-run")) {
    job.deps.say(`The next free number is ${number}. Without --dry-run it's written to venule.toml as ${key}.`);
  } else {
    await writeText(path, setTomlValue(await readText(path), section, key, value));
    job.deps.say(`Set ${key} = ${value} in venule.toml. Build the app now, and it can be sent.`);
  }
  return { status: "bumped", [key]: number };
}

// --- Google Play ---

async function sha256(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return digest.digest("hex");
}

function describeRelease({ name, versionCodes = [], status, userFraction }: TrackRelease): string {
  const share = userFraction === undefined ? "" : ` for ${Number((userFraction * 100).toFixed(4))}% of people`;
  const state = status === "inProgress" ? "rolling out" : status ?? "unknown";
  // Google's own names already start with the version code: "6 (1.0.0)".
  const codes = versionCodes.join(", ");
  return `${name === undefined ? codes : name.startsWith(codes) ? name : `${codes} (${name})`}, ${state}${share}`;
}

const TRACK_WORDS: Readonly<Record<string, string>> = {
  internal: "internal testing",
  closed: "closed testing",
  open: "open testing",
  production: "PRODUCTION",
};

function rolloutShare(job: Job, track: string): number {
  const given = job.value("--rollout");
  if (track !== "production") {
    if (given !== "") throw usage("--rollout is for --track production. Test tracks go to all their testers.");
    return 1;
  }
  if (given === "") {
    if (job.has("--draft")) return 1;
    throw usage("Say how many people get it: --rollout 10 for 10% of them, or --rollout 100 for everyone. An app's very first production release has to be 100.");
  }
  const percent = Number(given.replace(/%$/, ""));
  if (!(percent > 0 && percent <= 100)) throw usage(`--rollout is a percentage above 0 and up to 100 (got ${given}).`);
  return percent / 100;
}

function uploadedNumber(job: Job, platform: Platform): string {
  const given = job.value("--uploaded");
  if (given !== "" && !(platform === "android" ? /^\d+$/ : /^\d+(\.\d+)*$/).test(given)) {
    throw usage(`--uploaded takes the ${platform === "android" ? "version code" : "build number"} the store already has, such as 12 (got ${given}).`);
  }
  if (given !== "" && job.has("--file")) throw usage("--uploaded uses a build the store already has, so it can't go with --file.");
  return given;
}

function openPlay(job: Job, text: Parameters<typeof parseServiceAccount>[0]): { email: string; play: PlayClient } {
  const account = parseServiceAccount(text);
  return { email: account.email, play: playClient(account, job.deps.playEndpoints, job.deps.clock) };
}

async function publishAndroid(job: Job): Promise<Record<string, unknown>> {
  const { deps, manifest, project } = job;
  const asked = job.value("--track") || "internal";
  if (job.has("--bump")) return bumpAndroid(job);
  const production = asked === "production";
  const share = rolloutShare(job, asked);
  const uploaded = uploadedNumber(job, "android");
  const notes = await readNotes(job, "android");
  const { email, play } = openPlay(job, await playKey(job));

  await checkStoreReady(job, "android");
  const applicationId = manifest.targets.android.applicationId ?? (await loadAndroidHostConfig(project)).applicationId;
  const path = uploaded === "" ? await buildFile(job, "android") : null;
  const file = path === null ? null : await inspectAab(path);
  if (file !== null) {
    refuseProblems([
      file.applicationId !== applicationId && `It's ${file.applicationId || "an app without a name"}, but this project is ${applicationId}. Build it again, or correct application_id in venule.toml.`,
      !(file.versionCode >= 1 && file.versionCode <= MAX_VERSION_CODE) && `Its version code has to be from 1 to ${MAX_VERSION_CODE}. Set version_code under [targets.android] in venule.toml.`,
      file.debuggable && "It's a debug build. Build with --release.",
      file.signing === "none" && "It isn't signed. Build with --keystore.",
      file.signing === "debug" && "It's signed with Android's shared debug key, which Google Play refuses. Build with --release and --keystore.",
    ]);
  }
  const versionCode = file?.versionCode ?? Number(uploaded);
  const symbols = path === null ? { native: null, mapping: null } : await symbolFiles(job, path);
  const size = path === null ? 0 : (await stat(path)).size;

  const edit = await play.openEdit(applicationId);
  let committed = false;
  try {
    const app = await edit.read();
    const track = findTrack(asked, app.tracks);
    const highest = app.versionCodes.at(-1) ?? 0;
    if (file !== null && versionCode <= highest) {
      throw new PublishError(
        "E_PUBLISH_VERSION",
        `This AAB has version code ${versionCode}, and Google Play already has ${highest}. The next free one is ${highest + 1}. Run venule publish android --bump to set it, then build again.`,
      );
    }
    if (file === null && !app.versionCodes.includes(versionCode)) {
      throw new PublishError("E_PUBLISH_NO_BUILD", `Google Play has no build ${versionCode} of this app. It has: ${app.versionCodes.slice(-10).join(", ") || "none"}.`);
    }
    const releases = app.tracks.flatMap(({ track: name, releases = [] }) => releases.map((release) => ({ name, release })));
    const before = releases.filter(({ name }) => name === track).map(({ release }) => release);
    // A build that is promoted, or shown to more people, keeps its name and notes unless new ones are given.
    const earlier = releases.filter(({ release }) => release.versionCodes?.includes(String(versionCode)));
    const same = (earlier.find(({ name }) => name === track) ?? earlier[0])?.release;
    const releaseNotes = notes.size > 0
      ? [...inLanguages(notes, app.defaultLanguage)].map(([language, text]) => ({ language, text }))
      : same?.releaseNotes ?? [];
    const release: TrackRelease = {
      ...(same?.name === undefined ? {} : { name: same.name }),
      versionCodes: [String(versionCode)],
      ...(job.has("--draft") ? { status: "draft" } : share < 1 ? { status: "inProgress", userFraction: share } : { status: "completed" }),
      ...(releaseNotes.length === 0 ? {} : { releaseNotes }),
    };
    const unfinished = before.filter(({ status, versionCodes }) => (status === "inProgress" || status === "draft") && !versionCodes?.includes(String(versionCode)));
    const version = file === null ? `version code ${versionCode}` : `${file.versionName || "no version name"}, version code ${versionCode}`;
    const destination = `Google Play, ${TRACK_WORDS[asked] ?? `closed track ${track}`}${job.has("--draft") ? ", as a draft that you roll out in Play Console" : production ? `, ${share < 1 ? `${Number((share * 100).toFixed(4))}% of people` : "everyone"} on Google Play` : ""}`;
    const result = { app: { id: applicationId, name: manifest.app.displayName ?? manifest.app.name }, version_code: versionCode, track, account: email, release };

    const go = await agreed(job, [
      ["App", `${result.app.name} (${applicationId})`],
      ["Version", version],
      ["File", path === null ? "none, Google Play already has this build" : `${relative(process.cwd(), path)}, ${megabytes(size)}`],
      ["Symbols", [symbols.native, symbols.mapping].filter((item) => item !== null).map((item) => relative(process.cwd(), item)).join(", ")],
      ["Account", email],
      ["To", destination],
      ["Notes", releaseNotes.map(({ language }) => language).join(", ") || "none"],
      ["There now", before.map(describeRelease).join("; ") || "nothing"],
      ["Replaces", unfinished.map((old) => `${describeRelease(old)}. That release stops here.`).join(" ")],
      ["Review", job.has("--cancel-review") ? "changes that Google is reviewing now are withdrawn and sent again with this" : ""],
    ], production && !job.has("--draft"));
    if (!go) {
      deps.say("Everything checks out. Nothing was sent, because this was a dry run.");
      return { status: "checked", ...result };
    }

    if (path !== null) {
      const taken = await edit.uploadBundle(path, progressLine(deps));
      if (taken.versionCode !== versionCode || (taken.sha256 !== undefined && taken.sha256.toLowerCase() !== (await sha256(path)))) {
        throw new PublishError("E_PUBLISH_FILE", "Google Play received something else than this file. Nothing was published. Try again.");
      }
      for (const [kind, symbolPath] of [["nativeCode", symbols.native], ["proguard", symbols.mapping]] as const) {
        if (symbolPath === null) continue;
        deps.say(`Sending ${relative(process.cwd(), symbolPath)}, so crash reports are readable`);
        await edit.uploadSymbols(versionCode, kind, symbolPath);
      }
    }
    await edit.release(track, release);
    const { needsSending } = await edit.commit({ cancelReview: job.has("--cancel-review") });
    committed = true;
    const next = needsSending
      ? "One step is left to a person: in Play Console open Publishing overview and send the changes for review."
      : job.has("--draft")
        ? "In Play Console open the track, choose Edit on the draft release, then Next and Start rollout."
        : asked === "internal"
          ? "Internal testers usually get it within minutes, through the link on the track's Testers tab."
          : "Google may review it first, and it can take hours to show up. Publishing overview in Play Console shows how far it is.";
    deps.say(`Published version code ${versionCode} to ${destination}.\n${next}`);
    return { status: job.has("--draft") ? "draft" : needsSending ? "needs-sending-for-review" : "published", ...result, next };
  } finally {
    if (!committed) await edit.discard();
  }
}

async function playKey(job: Job): Promise<Parameters<typeof parseServiceAccount>[0]> {
  const key = await readKey(job.root, job.value("--service-account"), PLAY_KEY_ENV, job.deps.env);
  if (key !== null) return key;
  throw new PublishError("E_PUBLISH_KEY", `Sending to Google Play needs a service account key: --service-account <file>, or $${PLAY_KEY_ENV} with the file's path or contents. venule publish setup explains how to make one.`);
}

async function bumpAndroid(job: Job): Promise<Record<string, unknown>> {
  const { play } = openPlay(job, await playKey(job));
  const edit = await play.openEdit(job.manifest.targets.android.applicationId ?? (await loadAndroidHostConfig(job.project)).applicationId);
  try {
    const highest = (await edit.read()).versionCodes.at(-1) ?? 0;
    return await bump(job, "android", String(Math.max(highest + 1, job.manifest.targets.android.versionCode ?? 1)));
  } finally {
    await edit.discard();
  }
}

/** Symbols that were named, or the ones the build left beside the AAB. */
async function symbolFiles(job: Job, aab: string): Promise<{ native: string | null; mapping: string | null }> {
  const named = async (option: string): Promise<string | null> => {
    const given = job.value(option);
    if (given === "") return null;
    const path = resolve(job.root, given);
    if (!(await isFile(path))) throw new PublishError("E_PUBLISH_FILE", `File not found: ${given}`);
    return path;
  };
  const beside = async (ending: string): Promise<string | null> => {
    const path = aab.replace(/-release\.aab$/, ending);
    return path !== aab && (await isFile(path)) ? path : null;
  };
  return {
    native: (await named("--symbols")) ?? (await beside("-native-debug-symbols.zip")),
    mapping: (await named("--mapping")) ?? (await beside("-mapping.txt")),
  };
}

// --- App Store Connect ---

async function openAppStore(job: Job): Promise<{ account: string; store: AppStoreClient }> {
  const { env } = job.deps;
  const text = await readKey(job.root, job.value("--api-key"), APPSTORE_KEY_ENV, env);
  if (text === null) {
    throw new PublishError("E_PUBLISH_KEY", `Sending to TestFlight needs an App Store Connect API key: --api-key <AuthKey_….p8>, or $${APPSTORE_KEY_ENV} with the file's path or contents. venule publish setup explains how to make one.`);
  }
  const key = parseApiKey(text, job.value("--key-id") || env[APPSTORE_KEY_ID_ENV]?.trim() || "", job.value("--issuer") || env[APPSTORE_ISSUER_ENV]?.trim() || "");
  return {
    account: `API key ${key.keyId}${key.issuerId === null ? " (an individual key: a team key needs --issuer too)" : ""}`,
    store: appStoreClient(key, job.deps.appStoreEndpoint, job.deps.clock),
  };
}

async function bundleIdentifier({ manifest, project }: Job): Promise<string> {
  return manifest.targets.ios.bundleId ?? (await loadIosHostConfig(project)).bundleIdentifier;
}

function highestBuild(builds: ReadonlyArray<{ readonly build: string }>): string | null {
  const numbers = builds.map(({ build }) => build).filter((build) => /^\d+(\.\d+)*$/.test(build));
  return numbers.sort(compareBuilds).at(-1) ?? null;
}

async function publishIos(job: Job): Promise<Record<string, unknown>> {
  const { deps, manifest } = job;
  if (job.has("--bump")) {
    const { store } = await openAppStore(job);
    const highest = highestBuild(await store.builds(await store.findApp(await bundleIdentifier(job))));
    const own = manifest.targets.ios.buildNumber ?? "1";
    return bump(job, "ios", highest === null || compareBuilds(own, highest) > 0 ? own : nextBuild(highest));
  }
  const notes = await readNotes(job, "ios");
  const groupName = job.value("--group");
  if (job.has("--no-wait") && (notes.size > 0 || groupName !== "" || job.has("--exempt-encryption"))) {
    throw usage("Notes, groups and the encryption answer can only be given once Apple has checked the build. Leave out --no-wait, or add them later with --uploaded <build number>.");
  }
  const uploaded = uploadedNumber(job, "ios");
  const { account, store } = await openAppStore(job);

  await checkStoreReady(job, "ios");
  const bundleId = await bundleIdentifier(job);
  const path = uploaded === "" ? await buildFile(job, "ios") : null;
  const file = path === null ? null : await inspectIpa(path);
  if (file !== null) {
    const { profile } = file;
    refuseProblems([
      file.bundleId !== bundleId && `It's ${file.bundleId || "an app without a bundle ID"}, but this project is ${bundleId}. Build it again, or correct bundle_id in venule.toml.`,
      !/^\d+(\.\d+){0,2}$/.test(file.version) && "Its version isn't like 1.0.0. Set version under [app] in venule.toml.",
      !/^\d+(\.\d+){0,2}$/.test(file.build) && "Its build number isn't a number. Set build_number under [targets.ios] in venule.toml.",
      file.simulator && "It's built for the simulator. Build with --format ipa.",
      (!file.signed || profile === null) && "It isn't signed. Set VENULE_IOS_SIGN_IDENTITY and VENULE_IOS_PROFILE, and build it again.",
      profile !== null && !profile.distribution && "Its profile is for development or ad hoc installs. Use an App Store Connect distribution profile.",
      profile !== null && profile.debuggable && "Its signature allows debugging, which Apple refuses. Use an App Store Connect distribution profile.",
      profile !== null && profile.expired && `Its profile expired on ${profile.expirationDate}. Make a new one on Apple's Profiles page.`,
      profile !== null && profile.matchesBundleId === false && `Its profile is for ${profile.applicationIdentifier}, not for ${bundleId}.`,
    ]);
    if (file.nonExemptEncryption === null && !job.has("--exempt-encryption")) {
      throw new PublishError(
        "E_PUBLISH_ENCRYPTION",
        "Apple asks of every build whether it uses encryption that US export rules cover, and only you can answer. If the app uses none, or only the exempt kinds such as HTTPS, " +
          "set uses_non_exempt_encryption = false under [targets.ios] in venule.toml and build again, or add --exempt-encryption. " +
          "https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations explains the rules.",
      );
    }
    if (file.nonExemptEncryption === true && job.has("--exempt-encryption")) throw usage("The app itself says it uses non-exempt encryption (uses_non_exempt_encryption in venule.toml), so --exempt-encryption can't be right for it.");
  }
  const version = file?.version ?? manifest.app.version ?? "";
  const build = { version, build: file?.build ?? uploaded };

  const app = await store.findApp(bundleId);
  const builds = await store.builds(app);
  const sameVersion = highestBuild(builds.filter((other) => other.version === version));
  if (file !== null && sameVersion !== null && compareBuilds(build.build, sameVersion) <= 0) {
    throw new PublishError(
      "E_PUBLISH_VERSION",
      `This IPA is build ${build.build} of ${version}, and App Store Connect already has build ${sameVersion}. The next free one is ${nextBuild(highestBuild(builds)!)}. Run venule publish ios --bump to set it, then build again.`,
    );
  }
  if (file === null && !builds.some((other) => other.version === version && other.build === build.build)) {
    throw new PublishError("E_PUBLISH_NO_BUILD", `App Store Connect has no build ${build.build} of version ${version || "(none set in venule.toml)"}, or Apple turned it down.`);
  }
  const group = groupName === "" ? null : pickGroup(groupName, await store.groups(app));
  const whatToTest = inLanguages(notes, app.locale);
  const encryption = job.has("--exempt-encryption")
    ? "you say: none, or only exempt kinds such as HTTPS"
    : file === null ? "" : file.nonExemptEncryption ? "the app says it uses non-exempt encryption, so Apple may want documents" : "the app says: none, or only exempt kinds such as HTTPS";
  const destination = `TestFlight, ${group === null ? "no group named (internal groups with automatic distribution get it)" : group.internal ? `internal group ${group.name}` : `external group ${group.name}, after Apple's TestFlight review`}`;
  const result = { app: { id: bundleId, name: app.name }, version, build_number: build.build, group: group?.name ?? null, account };

  const go = await agreed(job, [
    ["App", `${app.name} (${bundleId})`],
    ["Version", `${version}, build ${build.build}`],
    ["File", path === null ? "none, App Store Connect already has this build" : `${relative(process.cwd(), path)}, ${megabytes((await stat(path)).size)}`],
    ["Account", `${account}${file?.profile?.teamName ? `, team ${file.profile.teamName}` : ""}`],
    ["To", destination],
    ["What to test", [...whatToTest.keys()].join(", ") || "nothing written"],
    ["Encryption", encryption],
    ["There now", sameVersion === null ? `no build of ${version} yet` : `build ${sameVersion} of ${version}`],
  ], false);
  if (!go) {
    deps.say("Everything checks out. Nothing was sent, because this was a dry run.");
    return { status: "checked", ...result };
  }

  const uploadId = path === null ? await store.findUpload(app, build) : await store.upload(app, build, path, progressLine(deps));
  const later = `venule publish ios --uploaded ${build.build}`;
  if (job.has("--no-wait")) {
    deps.say(`Sent build ${build.build}. Apple is checking it now, and emails the account if something is wrong.\nTo add notes or a group once that's done: ${later} --group <name> --notes <text>`);
    return { status: "sent", ...result };
  }
  deps.say("Waiting for Apple to check the build. This usually takes some minutes. Stopping here is safe: the build is already there.");
  const processed = await store.processed(app, build, uploadId);
  if (processed.nonExemptEncryption === null && job.has("--exempt-encryption")) await store.declareExempt(processed);
  if (whatToTest.size > 0) await store.whatToTest(processed, whatToTest);
  const attached = group === null ? null : await store.addToGroup(processed, group);
  const unanswered = attached === "waiting-for-export-answer" || (processed.nonExemptEncryption === null && !job.has("--exempt-encryption"));
  const status = unanswered ? "waiting-for-export-answer" : attached ?? "ready";
  const next = {
    "ready": "Internal groups with automatic distribution have it now. For another group, run the command again with --uploaded and --group.",
    "testing": `The testers in ${group?.name} can install it with the TestFlight app.`,
    "waiting-for-review": `Apple reviews it before the external testers in ${group?.name} get it, and then tells them by itself.`,
    "waiting-for-export-answer": `Nobody can install it before the encryption question is answered. If it's exempt: ${later}${group === null ? "" : ` --group "${group.name}"`} --exempt-encryption. Otherwise answer it under TestFlight in App Store Connect.`,
  }[status];
  deps.say(`Build ${build.build} of ${version} is in ${destination}.\n${next}`);
  return { status, ...result, next };
}

function pickGroup(name: string, groups: readonly TestGroup[]): TestGroup {
  const found = groups.find((group) => group.name === name) ?? groups.find((group) => group.name.toLowerCase() === name.toLowerCase());
  if (found !== undefined) return found;
  const names = groups.map((group) => `${group.name} (${group.internal ? "internal" : "external"})`).join(", ");
  throw new PublishError("E_PUBLISH_GROUP", `This app has no TestFlight group called ${name}. ${names === "" ? "It has none yet: make one in App Store Connect > Apps > the app > TestFlight, with + next to Internal Testing." : `It has: ${names}.`}`);
}

// --- Setting up ---

function setupText(applicationId: string, bundleId: string): string {
  return `Google Play, once for each app (${applicationId})

  1. Make a developer account: https://play.google.com/console/signup
     A personal account made after 13 November 2023 needs a closed test with 12 testers for 14 days before it may use production.
  2. Create the app: https://play.google.com/console > Create app. Enter the package name exactly as above, because it can never change.
  3. Upload the first AAB by hand. Google's API only works on apps that have one.
       venule signing --init-android ~/keys/upload.p12     (once; keep the file and its password safe, outside the repository)
       venule build --platform android --release --format aab --keystore ~/keys/upload.p12
     Then in Play Console: Test and release > Testing > Internal testing > Create new release > Upload, then Next and Start rollout.
     On the Testers tab, Create email list, and share the link you find there.
  4. Make a Google Cloud project: https://console.cloud.google.com/projectcreate
  5. Turn on the API: https://console.cloud.google.com/apis/library/androidpublisher.googleapis.com > Enable
  6. Make the account that sends for you: https://console.cloud.google.com/iam-admin/serviceaccounts > Create service account. It needs no roles there.
     Open it by its email address, then the Keys tab > Add key > Create new key > JSON > Create. A file is downloaded: that's the key.
     A company's Google Cloud may forbid such keys. Its administrator then has to allow them (iam.disableServiceAccountKeyCreation).
  7. Let it in: https://play.google.com/console/users-and-permissions > Invite new users. Enter the service account's email address,
     add this app under App permissions, and choose:
       View app information (read-only)
       Release apps to testing tracks
       Release to production, exclude devices, and use Play App Signing   (only if it should reach everyone)
     Then Invite user. It can take a while before Google accepts it everywhere.
  8. venule publish setup --service-account <the JSON file>              checks the file
     venule publish android --service-account <the JSON file> --dry-run  asks Google Play and sends nothing

App Store, once for each app (${bundleId})

  1. Join the Apple Developer Program: https://developer.apple.com/programs/enroll
     The Account Holder accepts the agreements under Business in https://appstoreconnect.apple.com
  2. Register the bundle ID: https://developer.apple.com/account/resources/identifiers/list > + > App IDs > App. Choose Explicit App ID and enter it as above.
  3. Make the signing files. On the Mac, Keychain Access > Certificate Assistant > Request a Certificate from a Certificate Authority, Saved to disk.
     Give that file to https://developer.apple.com/account/resources/certificates/list > + > Apple Distribution, then download the certificate and open it.
     Then https://developer.apple.com/account/resources/profiles/list > + > under Distribution, App Store Connect. Choose the App ID and certificate, and download it.
  4. Create the app: https://appstoreconnect.apple.com/apps > + > New App. Choose iOS and that bundle ID.
  5. Make the API key: https://appstoreconnect.apple.com/access/integrations/api > Team Keys > Generate API Key (or +), with App Manager under Access.
     Download it: Apple offers the .p8 file only once. Note its Key ID, and the Issuer ID above the list.
  6. Make a group of testers: the app > TestFlight > + next to Internal Testing. Internal testers must be users of your App Store Connect.
     For people outside it, make one under External Testing too and fill in Test Information. Apple reviews those builds first.
  7. Say whether the app uses encryption, under [targets.ios] in venule.toml: uses_non_exempt_encryption = false if it uses none or only HTTPS.
  8. VENULE_IOS_SIGN_IDENTITY="Apple Distribution: ..." VENULE_IOS_PROFILE=<the profile> venule build --platform ios --release --format ipa
     venule publish setup --api-key AuthKey_XXXXXXXXXX.p8 --issuer <Issuer ID>          checks the file
     venule publish ios --api-key AuthKey_XXXXXXXXXX.p8 --issuer <Issuer ID> --dry-run  asks App Store Connect and sends nothing

Keep every key outside the repository. To avoid typing them, set $${PLAY_KEY_ENV}, $${APPSTORE_KEY_ENV}, $${APPSTORE_KEY_ID_ENV} and $${APPSTORE_ISSUER_ENV}.
venule publish setup --ci prints an example for GitHub Actions.`;
}

/** An example to copy. The keys come from the repository's secrets, and the version numbers from the stores. */
const CI_EXAMPLE = `# .github/workflows/publish.yml
# Start it by hand under Actions > Publish > Run workflow. Add the secrets under Settings > Secrets and variables > Actions.
# Files go in as text: base64 -i upload.p12 | pbcopy. The JSON and .p8 keys are pasted as they are.
name: Publish
on: workflow_dispatch
permissions:
  contents: read
jobs:
  android:
    runs-on: macos-latest
    env:
      ${PLAY_KEY_ENV}: \${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with: { node-version: 24 }
      - uses: actions/setup-java@v5
        with: { distribution: temurin, java-version: 17 }
      - name: Install Venule and the Blood compiler
        run: |
          npm install --global venule
          VERSION=$(sed -n 's/.*toolchain: *"\\([^"]*\\)".*/\\1/p' package.blood | head -1)
          curl -fsSL https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh | sh -s -- --version "$VERSION"
      - name: Build
        env:
          UPLOAD_KEYSTORE: \${{ secrets.UPLOAD_KEYSTORE_BASE64 }}
          VENULE_ANDROID_KEYSTORE_PASSWORD: \${{ secrets.UPLOAD_KEYSTORE_PASSWORD }}
        run: |
          echo "$UPLOAD_KEYSTORE" | base64 --decode > "$RUNNER_TEMP/upload.p12"
          venule publish android --bump
          venule build --platform android --release --format aab --keystore "$RUNNER_TEMP/upload.p12"
      - run: venule publish android --track internal --notes "Build \${{ github.run_number }}" --yes

  ios:
    runs-on: macos-latest
    env:
      ${APPSTORE_KEY_ENV}: \${{ secrets.APPSTORE_API_KEY_P8 }}
      ${APPSTORE_KEY_ID_ENV}: \${{ secrets.APPSTORE_KEY_ID }}
      ${APPSTORE_ISSUER_ENV}: \${{ secrets.APPSTORE_ISSUER_ID }}
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with: { node-version: 24 }
      - name: Install Venule and the Blood compiler
        run: |
          npm install --global venule
          VERSION=$(sed -n 's/.*toolchain: *"\\([^"]*\\)".*/\\1/p' package.blood | head -1)
          curl -fsSL https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh | sh -s -- --version "$VERSION"
      - name: Build
        env:
          CERTIFICATE: \${{ secrets.APPLE_DISTRIBUTION_P12_BASE64 }}
          CERTIFICATE_PASSWORD: \${{ secrets.APPLE_DISTRIBUTION_P12_PASSWORD }}
          PROFILE: \${{ secrets.APPSTORE_PROFILE_BASE64 }}
          VENULE_IOS_SIGN_IDENTITY: Apple Distribution
        run: |
          echo "$CERTIFICATE" | base64 --decode > "$RUNNER_TEMP/certificate.p12"
          echo "$PROFILE" | base64 --decode > "$RUNNER_TEMP/app.mobileprovision"
          KEYCHAIN="$RUNNER_TEMP/signing.keychain-db"
          KEYCHAIN_PASSWORD=$(uuidgen)
          security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
          security set-keychain-settings -lut 21600 "$KEYCHAIN"
          security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
          security import "$RUNNER_TEMP/certificate.p12" -P "$CERTIFICATE_PASSWORD" -A -t cert -f pkcs12 -k "$KEYCHAIN"
          security set-key-partition-list -S apple-tool:,apple: -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
          security list-keychain -d user -s "$KEYCHAIN"
          venule publish ios --bump
          VENULE_IOS_PROFILE="$RUNNER_TEMP/app.mobileprovision" venule build --platform ios --release --format ipa
      - run: venule publish ios --group "Testers" --notes "Build \${{ github.run_number }}" --yes`;

/** Explains the first setup, or checks the files it was given. Asks no store anything. */
async function setup(job: Omit<Job, "manifest">, manifest: MobileManifest | null): Promise<Record<string, unknown>> {
  const { deps, project, root, value, has } = job;
  if (has("--ci")) {
    deps.say(CI_EXAMPLE);
    return { status: "example", example: CI_EXAMPLE };
  }
  const checked: Record<string, unknown> = {};
  const service = value("--service-account") === "" ? null : await readKey(root, value("--service-account"), PLAY_KEY_ENV, deps.env);
  if (service !== null) {
    const { email } = parseServiceAccount(service);
    checked.service_account = email;
    deps.say(`✓ ${service.source} is a service account key.\n  Invite ${email} in Play Console under Users and permissions.`);
  }
  const api = value("--api-key") === "" ? null : await readKey(root, value("--api-key"), APPSTORE_KEY_ENV, deps.env);
  if (api !== null) {
    const { keyId, issuerId } = parseApiKey(api, value("--key-id") || deps.env[APPSTORE_KEY_ID_ENV] || "", value("--issuer") || deps.env[APPSTORE_ISSUER_ENV] || "");
    checked.api_key = { key_id: keyId, issuer_id: issuerId };
    deps.say(`✓ ${api.source} is App Store Connect API key ${keyId}.${issuerId === null ? "\n  It's used as an individual key. A team key also needs --issuer." : ""}`);
  }
  const file = value("--file");
  if (file !== "") {
    const path = resolve(root, file);
    if (!(await isFile(path))) throw new PublishError("E_PUBLISH_FILE", `File not found: ${file}`);
    checked.file = path.endsWith(".ipa") ? await inspectIpa(path) : await inspectAab(path);
    deps.say(`${file} contains:\n${JSON.stringify(checked.file, null, 2)}`);
  }
  if (Object.keys(checked).length > 0) return { status: "checked", ...checked };
  const [android, ios] = manifest === null ? [null, null] : await Promise.all([
    manifest.targets.android.applicationId ?? loadAndroidHostConfig(project).then((config) => config.applicationId).catch(() => null),
    manifest.targets.ios.bundleId ?? loadIosHostConfig(project).then((config) => config.bundleIdentifier).catch(() => null),
  ]);
  const text = setupText(android ?? "application_id in venule.toml", ios ?? "bundle_id in venule.toml");
  deps.say(text);
  return { status: "explained", text };
}

// --- The command ---

async function publish(root: string, project: string, args: readonly string[], deps: PublishDeps): Promise<Record<string, unknown>> {
  const has = (name: string): boolean => args.includes(name);
  const value = (name: string): string => (has(name) ? args[args.indexOf(name) + 1] ?? "" : "");
  const target = value("--to");
  if (target !== "ios" && target !== "android" && target !== "setup") throw usage("Say where to: venule publish ios, venule publish android, or venule publish setup to get started.");
  const manifestPath = join(root, "venule.toml");
  const manifest = (await isFile(manifestPath)) ? parseMobileManifest(await readText(manifestPath)) : null;
  if (target === "setup") return { target, ...(await setup({ root, project, deps, value, has }, manifest)) };
  if (manifest === null) throw new PublishError("E_NO_PROJECT", "There's no app here. Go into an app's folder first.");
  if (has("--ci")) throw usage("--ci belongs to venule publish setup.");
  if (target === "ios" && value("--track") !== "") {
    throw usage("--track is for Android. venule publish ios sends to TestFlight, and from there you choose the build for the App Store in App Store Connect.");
  }
  const misplaced = ONLY[target === "ios" ? "android" : "ios"].find(has);
  if (misplaced !== undefined) throw usage(`${misplaced} is for venule publish ${target === "ios" ? "android" : "ios"}.`);
  const job: Job = { root, project, deps, value, has, manifest };
  return { platform: target, dry_run: has("--dry-run"), ...(target === "ios" ? await publishIos(job) : await publishAndroid(job)) };
}

export async function runPublishCommand(ctx: PublishContext, args: readonly string[], json: boolean, deps: PublishDeps = realDeps(json)): Promise<number> {
  try {
    const result = await publish(ctx.root, ctx.project ?? ctx.root, args, deps);
    if (json) ctx.output({ ok: true, command: "publish", ...result }, true);
    return 0;
  } catch (error) {
    if (!(error instanceof PublishError)) throw error;
    ctx.output({ ok: false, command: "publish", code: error.code, message: error.message, ...(error.errors.length === 0 ? {} : { errors: error.errors }) }, json);
    return error.code === "E_USAGE" || error.code === "E_NO_PROJECT" ? 2 : 1;
  }
}
