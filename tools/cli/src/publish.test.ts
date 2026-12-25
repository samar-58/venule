import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareBuilds, nextBuild } from "./appstore.ts";
import { encodePng, solidImage } from "./png.ts";
import { runPublishCommand, setTomlValue, type PublishDeps } from "./publish.ts";
import {
  appleError,
  fakeAppStore,
  fakePlay,
  googleError,
  ISSUER,
  KEY_ID,
  writeAab,
  writeIpa,
  type FakeAppStore,
  type FakeAppStoreState,
  type FakePlay,
  type FakePlayState,
} from "./publish.fakes.ts";
import { run } from "./sys.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const MANIFEST = `[app]
name = "shop"
display_name = "Shop"
version = "1.0.0"
entry = "examples/shop/main.blood"
ui_package = "ui"
icon = "assets/icon.png"

[toolchain]
compiler = "blood"
version = "pinned-by-project"

[targets.ios]
minimum_os = "17.4"
bundle_id = "org.sample.shop"
build_number = "7" # raised for each upload

[targets.android]
minimum_api = 28
target_api = 36
abi = ["arm64-v8a"]
application_id = "org.sample.shop"
version_code = 7
`;

let root = "";
let play: FakePlay | null = null;
let apple: FakeAppStore | null = null;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "venule-publish-"));
  await Promise.all(["hosts/android/host.json", "ios/host.xcconfig", "ios/Info.plist", "package.blood"].map((path) => cp(join(repoRoot, path), join(root, path))));
  await Bun.write(join(root, "assets/icon.png"), encodePng(solidImage(1024, 1024, [0xdc, 0x26, 0x38, 0xff])));
  await writeFile(join(root, "venule.toml"), MANIFEST);
});

afterEach(async () => {
  await Promise.all([play?.close(), apple?.close()]);
  play = apple = null;
  await rm(root, { recursive: true, force: true });
});

interface Outcome {
  readonly code: number;
  readonly result: any;
  readonly said: string;
  readonly questions: string[];
}

interface Asked {
  readonly answer?: string | null;
  readonly env?: Record<string, string>;
}

/** Runs the command against the fakes. An address that was not started leads nowhere, never to a real store. */
async function publish(args: string[], { answer = null, env = {} }: Asked = {}): Promise<Outcome> {
  let result: any = null;
  let time = Date.now();
  const said: string[] = [];
  const questions: string[] = [];
  const deps: PublishDeps = {
    env,
    clock: { now: () => time, sleep: async (ms) => void (time += ms) },
    playEndpoints: { api: play?.url ?? "http://127.0.0.1:1", token: `${play?.url ?? "http://127.0.0.1:1"}/token` },
    appStoreEndpoint: apple?.url ?? "http://127.0.0.1:1",
    say: (line) => void said.push(line),
    ask: answer === null ? null : async (question) => {
      questions.push(question);
      return answer;
    },
  };
  const code = await runPublishCommand({ root, output: (value) => void (result = value) }, args, true, deps);
  const everything = `${JSON.stringify(result)}${said.join("\n")}`;
  // Whatever happens, no key, token or signed address is ever shown.
  for (const secret of ["PRIVATE KEY", "fake-access-token", "Signature=secret", "eyJ"]) expect(everything).not.toContain(secret);
  return { code, result, said: said.join("\n"), questions };
}

async function startPlay(change: Partial<FakePlayState> = {}): Promise<FakePlay> {
  play = await fakePlay(change);
  await writeFile(join(root, "play.json"), play.keyFile);
  return play;
}

async function startApple(change: Partial<FakeAppStoreState> = {}): Promise<FakeAppStore> {
  apple = await fakeAppStore(change);
  await writeFile(join(root, `AuthKey_${KEY_ID}.p8`), apple.keyFile);
  return apple;
}

const toPlay = (...more: string[]): string[] => ["--to", "android", "--service-account", "play.json", ...more];
const toApple = (...more: string[]): string[] => ["--to", "ios", "--api-key", `AuthKey_${KEY_ID}.p8`, "--issuer", ISSUER, ...more];
const aab = (name = "shop-release.aab"): string => join(root, "build/android", name);
const ipa = (): string => join(root, "build/ios-device/shop.ipa");
const changes = (fake: FakePlay | FakeAppStore): string[] => fake.requests.filter(({ method, path }) => method !== "GET" && path !== "/token").map(({ method, path }) => `${method} ${path}`);

describe("venule publish android", () => {
  test("sends the AAB, its symbols and notes to internal testing", async () => {
    const { state } = await startPlay();
    await writeAab(aab());
    await writeFile(join(root, "build/android/shop-native-debug-symbols.zip"), "symbols");
    await writeFile(join(root, "build/android/shop-mapping.txt"), "lines");
    const { code, result, said } = await publish(toPlay("--yes", "--notes", "Faster lists"));
    expect(result).toMatchObject({ ok: true, platform: "android", status: "published", version_code: 7, track: "internal" });
    expect(code).toBe(0);
    expect(state.tracks.find(({ track }) => track === "internal")?.releases).toEqual([
      { versionCodes: ["7"], status: "completed", releaseNotes: [{ language: "en-GB", text: "Faster lists" }] },
    ]);
    expect(state.symbols).toEqual([{ path: "7/nativeCode", bytes: 7 }, { path: "7/proguard", bytes: 5 }]);
    expect(said).toContain("Shop (org.sample.shop)");
    expect(said).toContain("sender@example-project.iam.gserviceaccount.com");
    expect(said).toContain("internal testing");
    expect(play!.requests.find(({ path }) => path.endsWith(":commit"))?.query.get("changesInReviewBehavior")).toBe("ERROR_IF_IN_REVIEW");
  });

  test("uses whatever name the app has for its internal track", async () => {
    const { state } = await startPlay({ tracks: [{ track: "production" }, { track: "qa" }] });
    await writeAab(aab());
    expect((await publish(toPlay("--yes"))).result).toMatchObject({ ok: true, track: "qa" });
    expect(state.committed).toHaveLength(1);
  });

  test("carries on where a broken upload stopped", async () => {
    // Piece 1 arrives, 2 is lost with its connection, 3 asks how far it got, 4 meets a busy server.
    const { state } = await startPlay({ onPiece: (count) => (count === 2 ? "hang up" : count === 4 ? [503] : null) });
    await writeAab(aab(), { padding: randomBytes(18 * 1024 * 1024) });
    const { result } = await publish(toPlay("--yes"));
    expect(result).toMatchObject({ ok: true, status: "published" });
    expect(state.committed).toHaveLength(1);
    const asked = play!.requests.filter(({ path }) => path.startsWith("/session/")).map(({ headers }) => String(headers["content-range"]));
    // Bun may send the lost piece again by itself, but only this command answers a busy server.
    expect(asked.filter((range) => range.startsWith("bytes */")).length).toBeGreaterThanOrEqual(1);
    expect(asked.filter((range) => range.startsWith("bytes 0-"))).toHaveLength(1);
  });

  test("gives up on an upload that never gets through, and publishes nothing", async () => {
    const { state } = await startPlay({ onPiece: () => [503] });
    await writeAab(aab());
    const { code, result } = await publish(toPlay("--yes"));
    expect(code).toBe(1);
    expect(result.ok).toBe(false);
    expect(state.committed).toEqual([]);
  });

  test("a dry run asks Google Play and changes nothing", async () => {
    const { state } = await startPlay();
    await writeAab(aab());
    const { result, said } = await publish(toPlay("--dry-run"));
    expect(result).toMatchObject({ ok: true, status: "checked", dry_run: true });
    expect(said).toContain("Nothing was sent");
    expect(state.committed).toEqual([]);
    expect(changes(play!)).toEqual(["POST /androidpublisher/v3/applications/org.sample.shop/edits", "DELETE /androidpublisher/v3/applications/org.sample.shop/edits/1"]);
  });

  test("asks first, and stops at anything but yes", async () => {
    const { state } = await startPlay();
    await writeAab(aab());
    expect((await publish(toPlay(), { answer: "" })).result).toMatchObject({ ok: false, code: "E_PUBLISH_CANCELLED" });
    expect((await publish(toPlay())).result).toMatchObject({ ok: false, code: "E_USAGE" });
    expect(state.committed).toEqual([]);
    expect((await publish(toPlay(), { answer: "y" })).result).toMatchObject({ ok: true, status: "published" });
  });

  test("production has to be named, given a share of people, and typed out", async () => {
    const { state } = await startPlay();
    await writeAab(aab());
    expect((await publish(toPlay("--track", "production", "--yes"))).result).toMatchObject({ ok: false, code: "E_USAGE" });
    expect((await publish(toPlay("--rollout", "10", "--yes"))).result).toMatchObject({ ok: false, code: "E_USAGE" });
    for (const share of ["0", "101", "ten"]) expect((await publish(toPlay("--track", "production", "--rollout", share, "--yes"))).code).toBe(2);
    expect((await publish(toPlay("--track", "production", "--rollout", "10"), { answer: "y" })).result).toMatchObject({ code: "E_PUBLISH_CANCELLED" });
    expect(state.committed).toEqual([]);
    expect((await publish(toPlay("--track", "production", "--rollout", "10%"), { answer: "production" })).result.ok).toBe(true);
    expect(state.tracks[0]).toEqual({ track: "production", releases: [{ versionCodes: ["7"], status: "inProgress", userFraction: 0.1 }] });
  });

  test("shows a build that is already there to more people, with its name and notes", async () => {
    const releaseNotes = [{ language: "en-GB", text: "New" }];
    const { state } = await startPlay({ tracks: [{ track: "production", releases: [{ name: "6 (1.0.0)", versionCodes: ["6"], status: "inProgress", userFraction: 0.1, releaseNotes }] }] });
    expect((await publish(toPlay("--uploaded", "6", "--track", "production", "--rollout", "100", "--yes"))).result.ok).toBe(true);
    expect(state.tracks[0]?.releases).toEqual([{ name: "6 (1.0.0)", versionCodes: ["6"], status: "completed", releaseNotes }]);
    expect((await publish(toPlay("--uploaded", "9", "--track", "production", "--rollout", "100", "--yes"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_NO_BUILD" });
  });

  test("says which unfinished release a new one takes the place of", async () => {
    await startPlay({ tracks: [{ track: "production", releases: [{ versionCodes: ["6"], status: "inProgress", userFraction: 0.1 }] }] });
    await writeAab(aab());
    expect((await publish(toPlay("--track", "production", "--rollout", "5", "--dry-run"))).said).toContain("6, rolling out for 10% of people. That release stops here.");
  });

  test("refuses a version code that is taken before sending anything, and --bump sets the next", async () => {
    await startPlay({ bundles: [6, 12] });
    await writeAab(aab());
    const { result } = await publish(toPlay("--yes"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_VERSION" });
    expect(result.message).toContain("The next free one is 13");
    expect(changes(play!).some((change) => change.includes("/upload/"))).toBe(false);
    expect((await publish(toPlay("--bump"))).result).toMatchObject({ ok: true, version_code: "13" });
    expect(await readFile(join(root, "venule.toml"), "utf8")).toBe(MANIFEST.replace("version_code = 7", "version_code = 13"));
  });

  test("refuses files Google Play wouldn't take", async () => {
    await startPlay();
    const problems: Array<[Parameters<typeof writeAab>[1], string]> = [
      [{ applicationId: "org.sample.other" }, "org.sample.other"],
      [{ debuggable: true }, "debug build"],
      [{ owner: null }, "isn't signed"],
      [{ owner: "Android Debug" }, "debug key"],
      [{ versionCode: 2_100_000_001 }, "version code"],
    ];
    for (const [options, words] of problems) {
      await writeAab(aab(), options);
      const { result } = await publish(toPlay("--yes"));
      expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_FILE" });
      expect(result.errors.join()).toContain(words);
    }
    await writeFile(aab(), "not a zip");
    expect((await publish(toPlay("--yes"))).result.message).toContain("isn't a complete AAB");
    await rm(aab());
    expect((await publish(toPlay("--yes"))).result.message).toContain("venule build --platform android --release --format aab");
    expect(play!.requests).toEqual([]);
  });

  test("runs the checks of doctor --store first, for Android only", async () => {
    await startPlay();
    await writeAab(aab());
    await writeFile(join(root, "venule.toml"), MANIFEST.replace(/^build_number.*\n/m, ""));
    expect((await publish(toPlay("--dry-run"))).result.ok).toBe(true);
    await writeFile(join(root, "venule.toml"), MANIFEST.replace("version_code = 7\n", ""));
    const { result } = await publish(toPlay("--yes"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_NOT_READY" });
    expect(result.errors.join()).toContain("version_code");
  });

  test("puts Google's refusals in plain words and keeps its own", async () => {
    await writeAab(aab());
    const refusals: Array<[string, string]> = [
      ["Only releases with status draft may be created on draft app.", "E_PUBLISH_DRAFT_APP"],
      ["The caller does not have permission", "E_PUBLISH_PERMISSION"],
      ["Your app currently targets API level 33 and must target at least API level 36", "E_PUBLISH_TARGET_API"],
      ["You already have changes in review. Cancel this review or wait for it to complete before you try again.", "E_PUBLISH_IN_REVIEW"],
      ["The Android App Bundle was signed with the wrong key.", "E_PUBLISH_SIGNATURE"],
      ["This Edit has been deleted.", "E_PUBLISH_CONFLICT"],
      ["Something nobody has seen before", "E_PUBLISH_REFUSED"],
    ];
    for (const [message, expected] of refusals) {
      const { state } = await startPlay({ onCommit: () => googleError(400, message) });
      const { result } = await publish(toPlay("--yes"));
      expect(result).toMatchObject({ ok: false, code: expected, errors: [`Google said: ${message}`] });
      expect(state.committed).toEqual([]);
      await play!.close();
    }
  });

  test("explains the first upload by hand when Google Play doesn't know the app", async () => {
    await startPlay({ applicationId: "org.sample.unknown" } as Partial<FakePlayState>);
    await writeAab(aab());
    const { result } = await publish(toPlay("--yes"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_NO_APP" });
    expect(result.message).toContain("one upload by hand");
  });

  test("leaves the review button to a person when Google insists", async () => {
    const { state } = await startPlay({
      onCommit: ({ query }) => query.get("changesNotSentForReview") === "true"
        ? null
        : googleError(400, "Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true."),
    });
    await writeAab(aab());
    expect((await publish(toPlay("--yes"))).result).toMatchObject({ ok: true, status: "needs-sending-for-review" });
    expect(state.committed).toHaveLength(1);
  });

  test("never repeats a commit it isn't sure about", async () => {
    await writeAab(aab());
    for (const answer of ["hang up", googleError(500, "Internal error encountered.")] as const) {
      let commits = 0;
      await startPlay({ onCommit: () => (++commits, answer) });
      expect((await publish(toPlay("--yes"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_UNSURE" });
      expect(commits).toBe(1);
      await play!.close();
    }
  });

  test("reads notes for each language and refuses ones that are too long", async () => {
    const { state } = await startPlay();
    await writeAab(aab());
    await Bun.write(join(root, "notes/en-US.txt"), "Hello\n");
    await Bun.write(join(root, "notes/de-DE.txt"), "Hallo\n");
    expect((await publish(toPlay("--yes", "--notes", "notes"))).result.ok).toBe(true);
    expect(state.committed[0].at(-1).releases[0].releaseNotes).toEqual([{ language: "de-DE", text: "Hallo" }, { language: "en-US", text: "Hello" }]);
    expect((await publish(toPlay("--yes", "--notes", "x".repeat(501)))).result.message).toContain("501");
    expect((await publish(toPlay("--yes", "--notes", "missing/notes.txt"))).result.message).toContain("not found");
  });
});

describe("venule publish ios", () => {
  test("sends the IPA in Apple's pieces, waits, writes notes and adds the group", async () => {
    const { state } = await startApple();
    await writeIpa(ipa());
    const { code, result, said } = await publish(toApple("--yes", "--group", "team", "--notes", "Try the lists"));
    expect(result).toMatchObject({ ok: true, platform: "ios", status: "testing", version: "1.0.0", build_number: "7", group: "Team" });
    expect(code).toBe(0);
    expect(state.received.equals(await readFile(ipa()))).toBe(true);
    expect(state.notes).toEqual({ "en-US": "Try the lists" });
    expect(state.grouped).toEqual(["g1:new"]);
    expect(state.reviews).toBe(0);
    expect(said).toContain("Shop (org.sample.shop)");
    expect(said).toContain("team Example Team");
  });

  test("an external group goes through Apple's test review", async () => {
    const { state } = await startApple();
    await writeIpa(ipa());
    expect((await publish(toApple("--yes", "--group", "Friends"))).result).toMatchObject({ ok: true, status: "waiting-for-review" });
    expect(state).toMatchObject({ reviews: 1, autoNotify: true, grouped: ["g2:new"] });
  });

  test("a group that takes every build needs no adding, and an unknown one is refused before sending", async () => {
    const { state } = await startApple();
    await writeIpa(ipa());
    const { result } = await publish(toApple("--yes", "--group", "Nobody"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_GROUP" });
    expect(result.message).toContain("Team (internal), Friends (external)");
    expect(changes(apple!)).toEqual([]);
    expect((await publish(toApple("--yes", "--group", "Everyone here"))).result).toMatchObject({ ok: true, status: "testing" });
    expect(state.grouped).toEqual([]);
  });

  test("a dry run asks App Store Connect and changes nothing", async () => {
    await startApple();
    await writeIpa(ipa());
    expect((await publish(toApple("--dry-run", "--group", "Team"))).result).toMatchObject({ ok: true, status: "checked" });
    expect(changes(apple!)).toEqual([]);
  });

  test("tells what Apple's checks found", async () => {
    await startApple({ rejection: [{ code: "90683", description: "Missing purpose string in Info.plist." }] });
    await writeIpa(ipa());
    const { result } = await publish(toApple("--yes"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_REJECTED", errors: ["Apple said: Missing purpose string in Info.plist. (90683)"] });
    expect(result.message).toContain("targets.ios.permissions");
  });

  test("never answers the encryption question by itself", async () => {
    const { state } = await startApple({ nonExemptEncryption: null });
    await writeIpa(ipa(), { encryption: null });
    expect((await publish(toApple("--yes"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_ENCRYPTION" });
    expect(state.nonExemptEncryption).toBe(null);
    expect((await publish(toApple("--yes", "--exempt-encryption"))).result).toMatchObject({ ok: true, status: "ready" });
    expect(state.nonExemptEncryption).toBe(false);
    await writeIpa(ipa(), { encryption: true });
    expect((await publish(toApple("--yes", "--exempt-encryption"))).code).toBe(2);
  });

  test("finishes a build that was sent earlier", async () => {
    const { state } = await startApple({ nonExemptEncryption: null });
    const { result } = await publish(toApple("--yes", "--uploaded", "6", "--group", "Team", "--notes", "Look", "--exempt-encryption"));
    expect(result).toMatchObject({ ok: true, status: "testing", build_number: "6" });
    expect(state.grouped).toEqual(["g1:b-1.0.0-6"]);
    expect(changes(apple!).some((change) => change.includes("buildUpload"))).toBe(false);
    expect((await publish(toApple("--yes", "--uploaded", "5"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_NO_BUILD" });
  });

  test("--no-wait returns once the file is there", async () => {
    await startApple();
    await writeIpa(ipa());
    expect((await publish(toApple("--yes", "--no-wait"))).result).toMatchObject({ ok: true, status: "sent" });
    expect((await publish(toApple("--yes", "--no-wait", "--group", "Team"))).code).toBe(2);
  });

  test("stops waiting after an hour and says how to finish", async () => {
    await startApple({ polls: Infinity });
    await writeIpa(ipa());
    const { result } = await publish(toApple("--yes"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_WAIT" });
    expect(result.message).toContain("venule publish ios --uploaded 7");
  });

  test("a build number counts within its version, and --bump sets the next", async () => {
    await startApple({ builds: [["1.0.0", "9"], ["1.0.0", "10"], ["0.9.0", "30"]] });
    await writeIpa(ipa());
    const { result } = await publish(toApple("--yes"));
    expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_VERSION" });
    expect(result.message).toContain("already has build 10. The next free one is 31");
    expect((await publish(toApple("--bump"))).result).toMatchObject({ ok: true, build_number: "31" });
    expect(await readFile(join(root, "venule.toml"), "utf8")).toBe(MANIFEST.replace('"7" #', '"31" #'));
  });

  test("refuses files the App Store wouldn't take", async () => {
    await startApple();
    const problems: Array<[Parameters<typeof writeIpa>[1], string]> = [
      [{ bundleId: "org.sample.other" }, "org.sample.other"],
      [{ signed: false }, "isn't signed"],
      [{ profile: "<key>ProvisionedDevices</key><array/>" }, "development or ad hoc"],
      [{ profile: "<key>get-task-allow</key><true/>" }, "debugging"],
      [{ expires: "2020-01-01T00:00:00Z" }, "expired"],
      [{ version: "one" }, "version"],
    ];
    for (const [options, words] of problems) {
      await writeIpa(ipa(), options);
      const { result } = await publish(toApple("--yes"));
      expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_FILE" });
      expect(result.errors.join()).toContain(words);
    }
    expect(apple!.requests).toEqual([]);
  });

  test("explains Apple's refusals", async () => {
    await writeIpa(ipa());
    await startApple({ onRequest: () => appleError(403, "FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED", "A required agreement is missing or has expired.") });
    expect((await publish(toApple("--yes"))).result.message).toContain("agreement");
    await apple!.close();
    await startApple({ onRequest: ({ path }) => (path === "/v1/buildUploads" ? appleError(403, "FORBIDDEN_ERROR", "This request is forbidden for security reasons") : null) });
    expect((await publish(toApple("--yes"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_PERMISSION" });
    await apple!.close();
    await startApple({ bundleId: "org.sample.unknown" } as Partial<FakeAppStoreState>);
    expect((await publish(toApple("--yes"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_NO_APP" });
    expect((await publish([...toApple("--yes"), "--key-id", "WRONGKEY99"])).result).toMatchObject({ ok: false, code: "E_PUBLISH_KEY" });
  });
});

describe("keys", () => {
  test("come from the environment too, as a path or as the key itself", async () => {
    await startPlay();
    await writeAab(aab());
    for (const value of [play!.keyFile, join(root, "play.json")]) {
      expect((await publish(["--to", "android", "--dry-run"], { env: { VENULE_PLAY_SERVICE_ACCOUNT: value } })).result.ok).toBe(true);
    }
    await startApple();
    await writeIpa(ipa());
    const env = { VENULE_APPSTORE_KEY: apple!.keyFile, VENULE_APPSTORE_KEY_ID: KEY_ID };
    // Without an issuer it's a person's own key.
    expect((await publish(["--to", "ios", "--dry-run"], { env })).result.ok).toBe(true);
    expect((await publish(["--to", "ios", "--dry-run"], { env: { ...env, VENULE_APPSTORE_ISSUER_ID: ISSUER } })).result.ok).toBe(true);
  });

  test("are asked for when missing, and never quoted when broken", async () => {
    for (const target of ["ios", "android"]) expect((await publish(["--to", target, "--yes"])).result).toMatchObject({ ok: false, code: "E_PUBLISH_KEY" });
    await writeFile(join(root, "broken.json"), "secret-words-that-are-no-json");
    await writeFile(join(root, "half.json"), JSON.stringify({ type: "service_account", client_email: "a@b", private_key: "secret-words" }));
    for (const [file, option, target] of [["broken.json", "--service-account", "android"], ["half.json", "--service-account", "android"], ["broken.json", "--api-key", "ios"]] as const) {
      const { result } = await publish(["--to", target, option, file, "--key-id", KEY_ID].filter((arg) => target === "ios" || (arg !== "--key-id" && arg !== KEY_ID)));
      expect(result).toMatchObject({ ok: false, code: "E_PUBLISH_KEY" });
      expect(JSON.stringify(result)).not.toContain("secret-words");
    }
    const { result } = await publish(["--to", "android"], { env: { VENULE_PLAY_SERVICE_ACCOUNT: "secret-words" } });
    expect(JSON.stringify(result)).not.toContain("secret-words");
  });

  test("are refused inside a git repository unless it ignores them", async () => {
    await startPlay();
    await writeAab(aab());
    const git = (...args: string[]) => run(["git", "-C", root, ...args]);
    await git("init", "-q");
    expect((await publish(toPlay("--dry-run"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_KEY_EXPOSED" });
    await writeFile(join(root, ".gitignore"), "play.json\n");
    expect((await publish(toPlay("--dry-run"))).result.ok).toBe(true);
    // Being ignored doesn't help a file that git already has.
    await git("add", "--force", "play.json");
    expect((await publish(toPlay("--dry-run"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_KEY_EXPOSED" });
  });

  test("are turned down by Google in plain words", async () => {
    await startPlay();
    await writeAab(aab());
    const other = await fakePlay();
    await writeFile(join(root, "play.json"), other.keyFile);
    await other.close();
    expect((await publish(toPlay("--yes"))).result).toMatchObject({ ok: false, code: "E_PUBLISH_KEY", errors: ["Google said: invalid_grant, Invalid JWT Signature."] });
  });
});

describe("venule publish setup", () => {
  test("explains the first time with this app's own names, and checks keys without any store", async () => {
    const { result } = await publish(["--to", "setup"]);
    expect(result).toMatchObject({ ok: true, target: "setup", status: "explained" });
    expect(result.text).toContain("org.sample.shop");
    await startPlay();
    await startApple();
    const checked = await publish(["--to", "setup", "--service-account", "play.json", "--api-key", `AuthKey_${KEY_ID}.p8`, "--issuer", ISSUER]);
    expect(checked.result).toMatchObject({ status: "checked", service_account: "sender@example-project.iam.gserviceaccount.com", api_key: { key_id: KEY_ID, issuer_id: ISSUER } });
    expect([...play!.requests, ...apple!.requests]).toEqual([]);
  });

  test("the GitHub Actions example is YAML whose commands this CLI accepts", async () => {
    const { example } = (await publish(["--to", "setup", "--ci"])).result;
    const { jobs } = Bun.YAML.parse(example) as { jobs: Record<string, { steps: Array<{ run?: string }> }> };
    expect(Object.keys(jobs)).toEqual(["android", "ios"]);
    const { parseInvocation } = await import("./args.ts");
    const commands = Object.values(jobs).flatMap(({ steps }) => steps.flatMap(({ run: script = "" }) => script.split("\n"))).flatMap((line) => /\bvenule (publish|build) .*/.exec(line)?.[0] ?? []);
    expect(commands).toHaveLength(6);
    for (const command of commands) {
      const words = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
      expect(parseInvocation(words.slice(1)).kind).toBe("command");
    }
  });
});

test("options for one store are refused for the other", async () => {
  expect((await publish(["--to", "ios", "--track", "production"])).code).toBe(2);
  expect((await publish(["--to", "ios", "--draft"])).code).toBe(2);
  expect((await publish(["--to", "android", "--group", "Team"])).code).toBe(2);
  expect((await publish([])).code).toBe(2);
});

test("setTomlValue changes one line, or adds what is missing", () => {
  const text = "[a]\nx = 1 # one\n\n[b]\nx = 2\nlist = [\n  \"y\",\n]\n";
  expect(setTomlValue(text, "b", "x", "3")).toBe(text.replace("x = 2", "x = 3"));
  expect(setTomlValue(text, "a", "x", "3")).toBe(text.replace("x = 1", "x = 3"));
  expect(setTomlValue(text, "a", "y", "3")).toContain("[a]\ny = 3\nx = 1");
  expect(setTomlValue(text, "c", "x", '"3"')).toEndWith('\n\n[c]\nx = "3"\n');
});

test("build numbers are compared part by part", () => {
  expect(compareBuilds("1.10", "1.9")).toBeGreaterThan(0);
  expect(compareBuilds("7", "7.0")).toBe(0);
  expect([nextBuild("7"), nextBuild("1.0.9")]).toEqual(["8", "1.0.10"]);
});
