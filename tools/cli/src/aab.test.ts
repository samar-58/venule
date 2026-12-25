import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBundleConfig, encodeNativeLibraries, packAab, packNativeDebugSymbols, signAab, privateKeyAliases } from "./aab.ts";
import { KEYSTORE_PASSWORD_ENV } from "./android.ts";
import { run, which } from "./sys.ts";

describe("Android App Bundle (AAB) packaging", () => {
  test("encodes a valid BundleConfig.pb with 16 KB page alignment and ABI/density/language splits", () => {
    const bytes = encodeBundleConfig("1.18.3");
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("1.18.3");
    // Field 1 (Bundletool, wire type 2) -> tag 0x0a
    expect(bytes[0]).toBe(0x0a);
    // Contains Optimizations field 2 (tag 0x12) with UncompressNativeLibraries (tag 0x12, enabled=1, 16K=2).
    const hex = Buffer.from(bytes).toString("hex");
    expect(hex).toContain("120408011002"); // field 2 (len 4): field 1 = 1 (enabled), field 2 = 2 (PAGE_ALIGNMENT_16K)
  });

  test("says which processor the library is for, as Google's own bundletool writes it", () => {
    // From `bundletool build-bundle` 1.18.3. Without this file Google Play neither splits by ABI nor aligns to 16 KB.
    expect(Buffer.from(encodeNativeLibraries("arm64-v8a")).toString("hex")).toBe("0a150a0d6c69622f61726d36342d76386112040a020803");
    expect(() => encodeNativeLibraries("mips")).toThrow("mips");
  });

  test("finds a key's name whichever way the country writes dates", () => {
    expect(privateKeyAliases("upload, Dec 26, 2026, PrivateKeyEntry, \nroot, Dec 26, 2026, trustedCertEntry, \n")).toEqual(["upload"]);
    expect(privateKeyAliases("upload, 26-Dec-2026, PrivateKeyEntry, \n")).toEqual(["upload"]);
  });

  test("assembles a standard AAB zip layout, signs it with jarsigner, and emits Play Console debug symbols", async () => {
    const temp = await mkdtemp(join(tmpdir(), "venule-aab-"));
    try {
      // Build a minimal synthetic proto-resources.apk containing AndroidManifest.xml and resources.pb.
      const protoStage = join(temp, "proto-src");
      await Bun.write(join(protoStage, "AndroidManifest.xml"), "proto-manifest");
      await Bun.write(join(protoStage, "resources.pb"), "proto-resources");
      await Bun.write(join(protoStage, "res/mipmap-xhdpi/ic_launcher.png"), "png-bytes");
      const protoApk = join(temp, "app-proto-resources.apk");
      const zipped = await run(["zip", "-q", "-r", protoApk, "."], { cwd: protoStage });
      expect(zipped.exitCode).toBe(0);

      const dexPath = join(temp, "classes.dex");
      const soPath = join(temp, "libvenule_demo.so");
      await Bun.write(dexPath, "dex\n035\0");
      await Bun.write(soPath, "\x7fELFstub");

      const unsignedAab = join(temp, "venule_demo-unsigned.aab");
      await packAab(protoApk, dexPath, "arm64-v8a", soPath, "venule_demo", unsignedAab);

      const listed = await run(["unzip", "-Z1", unsignedAab]);
      expect(listed.exitCode).toBe(0);
      const entries = listed.stdout.trim().split("\n").sort();
      expect(entries).toContain("BundleConfig.pb");
      expect(entries).toContain("base/manifest/AndroidManifest.xml");
      expect(entries).toContain("base/resources.pb");
      expect(entries).toContain("base/res/mipmap-xhdpi/ic_launcher.png");
      expect(entries).toContain("base/dex/classes.dex");
      expect(entries).toContain("base/lib/arm64-v8a/libvenule_demo.so");
      // Google's bundletool refuses a bundle with entries for folders.
      expect(entries.filter((entry) => entry.endsWith("/"))).toEqual([]);

      const again = join(temp, "again.aab");
      await packAab(protoApk, dexPath, "arm64-v8a", soPath, "venule_demo", again);
      expect(Buffer.from(await Bun.file(again).arrayBuffer()).equals(Buffer.from(await Bun.file(unsignedAab).arrayBuffer()))).toBe(true);

      // Native debug symbols zip for Play Console crash symbolication.
      const symbolsZip = join(temp, "venule_demo-native-debug-symbols.zip");
      await packNativeDebugSymbols("arm64-v8a", soPath, "venule_demo", symbolsZip);
      const symListed = await run(["unzip", "-Z1", symbolsZip]);
      expect(symListed.stdout.trim().split("\n")).toContain("arm64-v8a/libvenule_demo.so");

      // Sign and verify with a generated temporary keystore when keytool & jarsigner exist.
      if (which("keytool") !== null && which("jarsigner") !== null) {
        const keystore = join(temp, "upload.keystore");
        const env = { ...process.env, [KEYSTORE_PASSWORD_ENV]: "test-store-pass" };
        const gen = await run(
          [
            "keytool",
            "-genkeypair",
            "-storetype",
            "PKCS12",
            "-keystore",
            keystore,
            "-alias",
            "upload",
            `-storepass:env`,
            KEYSTORE_PASSWORD_ENV,
            "-dname",
            "CN=Venule Test,O=Venule,C=US",
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "365",
          ],
          { env },
        );
        expect(gen.exitCode).toBe(0);

        const signedAab = join(temp, "venule_demo-release.aab");
        // Omit alias intentionally to verify automatic alias discovery works too.
        await signAab({ kind: "custom", keystore }, unsignedAab, signedAab, env);
        const signedEntries = (await run(["unzip", "-Z1", signedAab])).stdout;
        expect(signedEntries).toContain("META-INF/MANIFEST.MF");
        expect(signedEntries).toContain("META-INF/UPLOAD.SF");
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
