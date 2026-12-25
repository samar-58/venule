import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEYSTORE_PASSWORD_ENV } from "./android.ts";
import { encodePng, solidImage } from "./png.ts";
import {
  createAndroidKeystore,
  inspectAndroidKeystore,
  parseIosProfilePlist,
  profileMatchesBundleId,
  storeReadinessChecks,
} from "./signing.ts";
import { which } from "./sys.ts";

const repoRoot = join(import.meta.dir, "../../..");

describe("store signing helpers and readiness checks", () => {
  test("creates and inspects an Android PKCS12 upload keystore without overwriting existing keys", async () => {
    if (which("keytool") === null) return;
    const temp = await mkdtemp(join(tmpdir(), "venule-signing-"));
    try {
      const keystore = join(temp, "upload.keystore");
      const env = { ...process.env, [KEYSTORE_PASSWORD_ENV]: "super-secret-pass" };

      const created = await createAndroidKeystore(
        { keystore, alias: "upload", dname: "CN=Todo App,O=Venule,C=US" },
        env,
      );
      expect(created.alias).toBe("upload");
      expect(created.owner).toContain("CN=Todo App");
      expect(created.sha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

      const inspected = await inspectAndroidKeystore(keystore, "upload", env);
      expect(inspected.sha256).toBe(created.sha256);

      await expect(
        createAndroidKeystore({ keystore, alias: "upload", dname: "CN=Todo App,O=Venule,C=US" }, env),
      ).rejects.toThrow("Refusing to overwrite");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("parses iOS provisioning profile plists and validates exact and wildcard bundle IDs", () => {
    const distPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Name</key><string>Todo App Store</string>
  <key>TeamName</key><string>Venule Inc</string>
  <key>TeamIdentifier</key><array><string>ABC1234567</string></array>
  <key>ExpirationDate</key><date>2099-01-01T00:00:00Z</date>
  <key>Entitlements</key><dict>
    <key>application-identifier</key><string>ABC1234567.com.example.*</string>
  </dict>
</dict></plist>`;

    const info = parseIosProfilePlist("/tmp/appstore.mobileprovision", distPlist, "com.example.todo");
    expect(info.name).toBe("Todo App Store");
    expect(info.teamId).toBe("ABC1234567");
    expect(info.distribution).toBe(true);
    expect(info.expired).toBe(false);
    expect(info.matchesBundleId).toBe(true);
    expect(profileMatchesBundleId("ABC1234567.com.example.todo", "ABC1234567", "com.example.other")).toBe(false);
  });

  test("reports store readiness checks clearly for incomplete vs store-ready manifests", async () => {
    const temp = await mkdtemp(join(tmpdir(), "venule-store-check-"));
    try {
      await cp(join(repoRoot, "hosts/android/host.json"), join(temp, "hosts/android/host.json"));
      await cp(join(repoRoot, "ios/host.xcconfig"), join(temp, "ios/host.xcconfig"));
      await cp(join(repoRoot, "ios/Info.plist"), join(temp, "ios/Info.plist"));
      await cp(join(repoRoot, "package.blood"), join(temp, "package.blood"));
      await cp(join(repoRoot, "venule.toml"), join(temp, "venule.toml"));

      const baseline = await storeReadinessChecks(temp);
      expect(baseline.find((c) => c.name === "store_icon")?.ok).toBe(false);
      expect(baseline.find((c) => c.name === "store_version")?.ok).toBe(false);
      expect(baseline.find((c) => c.name === "store_encryption")?.detail).toContain("uses_non_exempt_encryption");

      await Bun.write(join(temp, "assets/icon.png"), encodePng(solidImage(1024, 1024, [0xdc, 0x26, 0x38, 0xff])));
      await Bun.write(
        join(temp, "venule.toml"),
        `[app]
name = "todo"
display_name = "Todo"
version = "1.0.0"
entry = "examples/todo/main.blood"
ui_package = "ui"
icon = "assets/icon.png"

[toolchain]
compiler = "blood"
version = "pinned-by-project"

[targets.ios]
minimum_os = "17.4"
bundle_id = "org.sample.todo"
build_number = "1"

[targets.android]
minimum_api = 28
abi = ["arm64-v8a"]
application_id = "org.sample.todo"
version_code = 1
`,
      );

      const ready = await storeReadinessChecks(temp);
      expect(ready.find((c) => c.name === "store_icon")?.ok).toBe(true);
      expect(ready.find((c) => c.name === "store_version")?.ok).toBe(true);
      expect(ready.find((c) => c.name === "store_android")?.ok).toBe(true);
      expect(ready.find((c) => c.name === "store_ios")?.ok).toBe(true);

      // Google Play has asked for API 36 since August 31, 2026, and nobody can publish under our name.
      await Bun.write(join(temp, "venule.toml"), (await Bun.file(join(temp, "venule.toml")).text())
        .replace("version_code = 1", "version_code = 1\ntarget_api = 35").replace('bundle_id = "org.sample', 'bundle_id = "dev.venule'));
      const old = await storeReadinessChecks(temp);
      expect(old.find((c) => c.name === "store_android")?.errors?.[0]).toContain("target API 35 is below the 36");
      expect(old.find((c) => c.name === "store_ios")?.errors?.[0]).toContain("a name of your own");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
