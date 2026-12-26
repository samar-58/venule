/**
 * Build-time branding, launch screen, manifest, and privacy manifest generation
 * driven by `venule.toml`. Everything is written into build staging directories
 * so checked-in host files remain clean and upgradeable.
 */
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadAndroidHostConfig } from "./android.ts";
import { declarations, declareAndroid, declareIos, MANAGED_IOS, withoutXmlComments } from "./declare.ts";
import { appLanguages, localeConfig } from "./languages.ts";
import type { MobileManifest } from "./manifest.ts";
import { leftOutObjectiveC, pickModules } from "./modules.ts";
import { decodePng, encodePng, flattenImage, normalizeHexRgb, padToCanvas, parseHexColor, resizeImage } from "./png.ts";
import { isFile, readText, writeText } from "./sys.ts";

export interface PreparedAndroidBranding {
  readonly resDir: string;
  readonly manifestPath: string;
  readonly applicationId: string;
  readonly hasIcon: boolean;
  readonly hasSplash: boolean;
  readonly iconDimensions: { readonly width: number; readonly height: number } | null;
}

export interface PreparedIosBranding {
  readonly stageDir: string;
  readonly infoPlistPath: string;
  readonly xcassetsDir: string | null;
  readonly privacyManifestPath: string;
  readonly bundleId: string;
  readonly hasIcon: boolean;
  readonly hasSplash: boolean;
  readonly iconDimensions: { readonly width: number; readonly height: number } | null;
}

const ANDROID_DENSITIES: ReadonlyArray<readonly [name: string, px: number]> = [
  ["mipmap-mdpi", 48],
  ["mipmap-hdpi", 72],
  ["mipmap-xhdpi", 96],
  ["mipmap-xxhdpi", 144],
  ["mipmap-xxxhdpi", 192],
];

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Text for an Android string resource, where quotes and a leading @ or ? mean something. */
function escapeResource(text: string): string {
  return escapeXml(text.replace(/[\\'"]/g, "\\$&").replace(/^[@?]/, "\\$&"));
}

function setXmlAttr(openTag: string, attr: string, value: string): string {
  const escaped = escapeXml(value);
  const pattern = new RegExp(`(\\b${attr.replaceAll(":", "\\:")}\\s*=\\s*)"[^"]*"`);
  if (pattern.test(openTag)) return openTag.replace(pattern, (_, name: string) => `${name}"${escaped}"`);
  return openTag.replace(/\s*(\/?>)$/, (_, end: string) => `\n        ${attr}="${escaped}"${end}`);
}

function updateTag(xml: string, tagName: string, transform: (openTag: string) => string): string {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>`);
  return xml.replace(pattern, (match) => transform(match));
}

function upsertPlistKey(plist: string, key: string, valueXml: string): string {
  const keyPattern = new RegExp(
    `[ \\t]*<key>${key}<\\/key>\\s*(?:<string>[\\s\\S]*?<\\/string>|<true\\/>|<false\\/>|<array>[\\s\\S]*?<\\/array>|<dict>[\\s\\S]*?<\\/dict>|<dict\\/>)[ \\t]*\\r?\\n?`,
  );
  const entry = `    <key>${key}</key>${valueXml}\n`;
  if (keyPattern.test(plist)) return plist.replace(keyPattern, () => entry);
  return plist.replace(/<\/dict>\s*<\/plist>/, () => `${entry}</dict>\n</plist>`);
}

function removePlistKey(plist: string, key: string): string {
  const keyPattern = new RegExp(
    `[ \\t]*<key>${key}<\\/key>\\s*(?:<string>[\\s\\S]*?<\\/string>|<true\\/>|<false\\/>|<array>[\\s\\S]*?<\\/array>|<dict>[\\s\\S]*?<\\/dict>|<dict\\/>)[ \\t]*\\r?\\n?`,
  );
  return plist.replace(keyPattern, "");
}

/** The strings of an array in an Info.plist, or none. */
function plistStrings(plist: string, key: string): string[] {
  const array = new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`).exec(plist)?.[1] ?? "";
  return [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]!);
}

const plistArray = (items: readonly string[]): string => `<array>${items.map((item) => `<string>${item}</string>`).join("")}</array>`;

async function readIcon(root: string, path: string, label: string) {
  const icon = await readPngFile(root, path, label);
  if (icon.width !== icon.height) throw new Error(`${label} has to be square, and ${path} is ${icon.width}x${icon.height}`);
  return icon;
}

async function readPngFile(root: string, relativePath: string, label: string) {
  const fullPath = resolve(root, relativePath);
  if (!(await isFile(fullPath))) {
    throw new Error(`${label} not found: ${relativePath}`);
  }
  const bytes = await readFile(fullPath);
  try {
    return decodePng(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } catch (error) {
    throw new Error(`Invalid PNG for ${label} (${relativePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Generates staged Android resources (icons, adaptive icons, splash theme, display name)
 * and a merged `AndroidManifest.xml` inside `outDir` without mutating checked-in files. `everything` is for
 * `venule dev`: see declareAndroid.
 */
export async function prepareAndroidBranding(
  root: string,
  manifest: MobileManifest,
  outDir: string,
  everything = false,
): Promise<PreparedAndroidBranding> {
  const resDir = join(outDir, "res-stage");
  await rm(resDir, { recursive: true, force: true });
  await mkdir(resDir, { recursive: true });

  const baseRes = join(root, "hosts/android/res");
  await cp(baseRes, resDir, { recursive: true });

  // 1. Display name -> values/strings.xml
  if (manifest.app.displayName !== undefined) {
    const stringsPath = join(resDir, "values/strings.xml");
    const strings = (await isFile(stringsPath))
      ? await readText(stringsPath)
      : '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <string name="app_name"></string>\n</resources>\n';
    const next = /<string\s+name="app_name">[^<]*<\/string>/.test(strings)
      ? strings.replace(/<string\s+name="app_name">[^<]*<\/string>/, () => `<string name="app_name">${escapeResource(manifest.app.displayName!)}</string>`)
      : strings.replace("</resources>", () => `    <string name="app_name">${escapeResource(manifest.app.displayName!)}</string>\n</resources>`);
    await writeText(stringsPath, next);
  }

  // 2. App icon + Android 8+ adaptive icon
  let hasIcon = false;
  let iconDimensions: { readonly width: number; readonly height: number } | null = null;
  if (manifest.app.icon !== undefined) {
    const icon = await readIcon(root, manifest.app.icon, "app.icon");
    iconDimensions = { width: icon.width, height: icon.height };
    hasIcon = true;

    for (const [folder, px] of ANDROID_DENSITIES) {
      const dir = join(resDir, folder);
      await mkdir(dir, { recursive: true });
      const resized = resizeImage(icon, px, px);
      await writeFile(join(dir, "ic_launcher.png"), encodePng(resized));
    }

    const adaptiveBg = normalizeHexRgb(
      manifest.targets.android.adaptiveIconBackground ?? manifest.app.splash?.background ?? "#ffffff",
    );
    const fgSource = manifest.targets.android.adaptiveIconForeground !== undefined
      ? resizeImage(
          await readIcon(root, manifest.targets.android.adaptiveIconForeground, "targets.android.adaptive_icon_foreground"),
          432,
          432,
        )
      : padToCanvas(icon, 432, 72 / 108);

    await mkdir(join(resDir, "drawable-nodpi"), { recursive: true });
    await writeFile(join(resDir, "drawable-nodpi/ic_launcher_foreground.png"), encodePng(fgSource));

    await writeText(
      join(resDir, "values/ic_launcher_background.xml"),
      `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">${adaptiveBg}</color>\n</resources>\n`,
    );

    const adaptiveXml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">',
      '    <background android:drawable="@color/ic_launcher_background" />',
      '    <foreground android:drawable="@drawable/ic_launcher_foreground" />',
      "</adaptive-icon>",
      "",
    ].join("\n");
    await writeText(join(resDir, "mipmap-anydpi-v26/ic_launcher.xml"), adaptiveXml);
    await writeText(join(resDir, "mipmap-anydpi-v26/ic_launcher_round.xml"), adaptiveXml);
  }

  // 3. Launch / splash theme (covers API 28-30 windowBackground and API 31+ SplashScreen API)
  let hasSplash = false;
  if (manifest.app.splash !== undefined) {
    hasSplash = true;
    const bgHex = normalizeHexRgb(manifest.app.splash.background ?? "#000000");
    await writeText(
      join(resDir, "values/venule_splash_colors.xml"),
      `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="venule_splash_background">${bgHex}</color>\n</resources>\n`,
    );

    let hasSplashImage = false;
    if (manifest.app.splash.image !== undefined) {
      const splashImg = await readPngFile(root, manifest.app.splash.image, "app.splash.image");
      await mkdir(join(resDir, "drawable-nodpi"), { recursive: true });
      await writeFile(join(resDir, "drawable-nodpi/venule_splash_image.png"), encodePng(splashImg));
      hasSplashImage = true;
    }

    const layerItems = [
      '    <item android:drawable="@color/venule_splash_background" />',
      ...(hasSplashImage
        ? ['    <item>\n        <bitmap android:gravity="center" android:src="@drawable/venule_splash_image" />\n    </item>']
        : []),
    ];
    await writeText(
      join(resDir, "drawable/venule_launch_background.xml"),
      `<?xml version="1.0" encoding="utf-8"?>\n<layer-list xmlns:android="http://schemas.android.com/apk/res/android">\n${layerItems.join("\n")}\n</layer-list>\n`,
    );

    await writeText(
      join(resDir, "values/venule_theme.xml"),
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<resources>",
        '    <style name="VenuleLaunchTheme" parent="@android:style/Theme.DeviceDefault.NoActionBar">',
        '        <item name="android:windowBackground">@drawable/venule_launch_background</item>',
        "    </style>",
        "</resources>",
        "",
      ].join("\n"),
    );

    await writeText(
      join(resDir, "values-v31/venule_theme.xml"),
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<resources>",
        '    <style name="VenuleLaunchTheme" parent="@android:style/Theme.DeviceDefault.NoActionBar">',
        '        <item name="android:windowBackground">@drawable/venule_launch_background</item>',
        '        <item name="android:windowSplashScreenBackground">@color/venule_splash_background</item>',
        ...(hasSplashImage
          ? ['        <item name="android:windowSplashScreenAnimatedIcon">@drawable/venule_splash_image</item>']
          : []),
        "    </style>",
        "</resources>",
        "",
      ].join("\n"),
    );
  }

  // 4. Staged AndroidManifest.xml with declarative identity, versioning, icons, theme, schemes, and permissions
  let xml = withoutXmlComments(await readText(join(root, "hosts/android/AndroidManifest.xml")));
  const existingPackage = /\bpackage="([^"]+)"/.exec(xml)?.[1] ?? "dev.venule.app";
  const applicationId = manifest.targets.android.applicationId ?? existingPackage;

  if (manifest.targets.android.applicationId !== undefined) {
    xml = updateTag(xml, "manifest", (tag) => setXmlAttr(tag, "package", applicationId));
    xml = xml.replace(
      /(<provider\b[^>]*android:name="dev\.venule\.FileShareProvider"[^>]*android:authorities=")[^"]+(")/,
      `$1${escapeXml(applicationId)}.files$2`,
    );
  }
  if (manifest.targets.android.versionCode !== undefined) {
    xml = updateTag(xml, "manifest", (tag) => setXmlAttr(tag, "android:versionCode", String(manifest.targets.android.versionCode)));
  }
  if (manifest.app.version !== undefined) {
    xml = updateTag(xml, "manifest", (tag) => setXmlAttr(tag, "android:versionName", manifest.app.version!));
  }
  // An app that has edited its manifest keeps it when it is upgraded, so this can't be left to that file.
  const targetApi = manifest.targets.android.targetApi ?? (await loadAndroidHostConfig(root)).targetSdk;
  xml = updateTag(xml, "uses-sdk", (tag) => setXmlAttr(tag, "android:targetSdkVersion", String(targetApi)));
  if (hasIcon) {
    xml = updateTag(xml, "application", (tag) =>
      setXmlAttr(setXmlAttr(tag, "android:icon", "@mipmap/ic_launcher"), "android:roundIcon", "@mipmap/ic_launcher_round"),
    );
  }
  if (hasSplash) {
    xml = updateTag(xml, "application", (tag) => setXmlAttr(tag, "android:theme", "@style/VenuleLaunchTheme"));
  }
  if (manifest.app.orientation === "portrait" || manifest.app.orientation === "landscape") {
    const value = manifest.app.orientation === "portrait" ? "portrait" : "sensorLandscape";
    xml = updateTag(xml, "activity", (tag) => setXmlAttr(tag, "android:screenOrientation", value));
    // Otherwise Google Play hides the app from devices without such a screen, where it would run turned.
    const screen = `    <uses-feature android:name="android.hardware.screen.${manifest.app.orientation}" android:required="false" />\n`;
    xml = xml.replace(/<uses-sdk\b[^>]*\/>[ \t]*\r?\n/, (sdk) => `${sdk}\n${screen}`);
  }
  if (manifest.app.schemes !== undefined && manifest.app.schemes.length > 0) {
    const dataElements = manifest.app.schemes
      .map((scheme) => `                <data android:scheme="${escapeXml(scheme)}" />`)
      .join("\n");
    const filter = [
      "            <intent-filter>",
      '                <action android:name="android.intent.action.VIEW" />',
      '                <category android:name="android.intent.category.DEFAULT" />',
      '                <category android:name="android.intent.category.BROWSABLE" />',
      dataElements,
      "            </intent-filter>",
    ].join("\n");
    xml = xml.replace("</activity>", `${filter}\n        </activity>`);
  }
  const languages = await appLanguages(root, manifest);
  if (languages !== null) {
    await writeText(join(resDir, "xml/venule_languages.xml"), localeConfig(languages));
    xml = updateTag(xml, "application", (tag) => setXmlAttr(setXmlAttr(tag, "android:localeConfig", "@xml/venule_languages"), "android:supportsRtl", "true"));
  }
  xml = declareAndroid(xml, await declarations(root, manifest), everything);

  const manifestPath = join(outDir, "AndroidManifest.xml");
  await writeText(manifestPath, xml);

  return { resDir, manifestPath, applicationId, hasIcon, hasSplash, iconDimensions };
}

/**
 * Apple's `PrivacyInfo.xcprivacy`, for the host's own calls that need a reason:
 * - PhoneTransfers.m reads the size of files in the app's folder with attributesOfItemAtPath, which returns
 *   their dates too: C617.1, "metadata of files inside the app container".
 * - ui's metal_mac.m times frames with mach_absolute_time: 35F9.1, "time that has elapsed between events".
 * https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitypereasons
 */
export function renderPrivacyManifest(manifest: MobileManifest): string {
  const tracking = manifest.targets.ios.privacyTracking === true;
  const domains = manifest.targets.ios.privacyTrackingDomains ?? [];
  const domainsXml = domains.length === 0
    ? "<array/>"
    : `<array>\n${domains.map((domain) => `        <string>${escapeXml(domain)}</string>`).join("\n")}\n    </array>`;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `    <key>NSPrivacyTracking</key>${tracking ? "<true/>" : "<false/>"}`,
    `    <key>NSPrivacyTrackingDomains</key>${domainsXml}`,
    "    <key>NSPrivacyCollectedDataTypes</key><array/>",
    "    <key>NSPrivacyAccessedAPITypes</key>",
    "    <array>",
    "        <dict>",
    "            <key>NSPrivacyAccessedAPIType</key>",
    "            <string>NSPrivacyAccessedAPICategoryFileTimestamp</string>",
    "            <key>NSPrivacyAccessedAPITypeReasons</key>",
    "            <array>",
    "                <string>C617.1</string>",
    "            </array>",
    "        </dict>",
    "        <dict>",
    "            <key>NSPrivacyAccessedAPIType</key>",
    "            <string>NSPrivacyAccessedAPICategorySystemBootTime</string>",
    "            <key>NSPrivacyAccessedAPITypeReasons</key>",
    "            <array>",
    "                <string>35F9.1</string>",
    "            </array>",
    "        </dict>",
    "    </array>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function colorSetJson(hex: string): string {
  const [r, g, b, a] = parseHexColor(hex);
  const component = (value: number) => (value / 255).toFixed(4);
  return `${JSON.stringify(
    {
      colors: [
        {
          color: {
            "color-space": "srgb",
            components: {
              red: component(r),
              green: component(g),
              blue: component(b),
              alpha: component(a),
            },
          },
          idiom: "universal",
        },
      ],
      info: { author: "venule", version: 1 },
    },
    null,
    2,
  )}\n`;
}

/**
 * Generates staged iOS build inputs (`Info.plist`, `Assets.xcassets`, and `PrivacyInfo.xcprivacy`)
 * inside `<outDir>/ios-stage` for `ios/build.sh` to compile with `xcrun actool` and embed into `Venule.app`.
 * `without` there lists the code to leave out, and `entitlements` what to sign for, one `name<tab>JSON` a line. `everything` is for `venule dev`, as on Android.
 */
export async function prepareIosBranding(
  root: string,
  manifest: MobileManifest,
  outDir: string,
  everything = false,
): Promise<PreparedIosBranding> {
  const stageDir = join(outDir, "ios-stage");
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });

  let plist = await readText(join(root, "ios/Info.plist"));
  const existingBundleId = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? "dev.venule.app";
  // The environment's wins, as in ios/build.sh. Someone else's iPhone needs an app of their own team's.
  const bundleId = process.env.VENULE_IOS_BUNDLE_ID || (manifest.targets.ios.bundleId ?? existingBundleId);

  if (bundleId !== existingBundleId) {
    plist = upsertPlistKey(plist, "CFBundleIdentifier", `<string>${escapeXml(bundleId)}</string>`);
  }
  if (manifest.app.displayName !== undefined) {
    plist = upsertPlistKey(plist, "CFBundleDisplayName", `<string>${escapeXml(manifest.app.displayName)}</string>`);
    plist = upsertPlistKey(plist, "CFBundleName", `<string>${escapeXml(manifest.app.displayName)}</string>`);
  }
  if (manifest.app.version !== undefined) {
    plist = upsertPlistKey(plist, "CFBundleShortVersionString", `<string>${escapeXml(manifest.app.version)}</string>`);
  }
  if (manifest.targets.ios.buildNumber !== undefined) {
    plist = upsertPlistKey(plist, "CFBundleVersion", `<string>${escapeXml(manifest.targets.ios.buildNumber)}</string>`);
  }
  if (manifest.targets.ios.usesNonExemptEncryption !== undefined) {
    plist = upsertPlistKey(
      plist,
      "ITSAppUsesNonExemptEncryption",
      manifest.targets.ios.usesNonExemptEncryption ? "<true/>" : "<false/>",
    );
  }
  if (manifest.app.orientation === "portrait" || manifest.app.orientation === "landscape") {
    const values = manifest.app.orientation === "portrait"
      ? ["UIInterfaceOrientationPortrait"]
      : ["UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"];
    const arr = `<array>\n${values.map((v) => `        <string>${v}</string>`).join("\n")}\n    </array>`;
    plist = upsertPlistKey(plist, "UISupportedInterfaceOrientations", arr);
  }
  if (manifest.app.schemes !== undefined && manifest.app.schemes.length > 0) {
    const schemesXml = manifest.app.schemes.map((s) => `                <string>${escapeXml(s)}</string>`).join("\n");
    const urlTypes = [
      "<array>",
      "        <dict>",
      "            <key>CFBundleURLName</key>",
      `            <string>${escapeXml(bundleId)}</string>`,
      "            <key>CFBundleURLSchemes</key>",
      "            <array>",
      schemesXml,
      "            </array>",
      "        </dict>",
      "    </array>",
    ].join("\n");
    plist = upsertPlistKey(plist, "CFBundleURLTypes", urlTypes);
  }
  if (manifest.targets.ios.permissions !== undefined) {
    for (const key of MANAGED_IOS) {
      if (!(key in manifest.targets.ios.permissions)) {
        plist = removePlistKey(plist, key);
      }
    }
    for (const [key, description] of Object.entries(manifest.targets.ios.permissions)) {
      plist = upsertPlistKey(plist, key, `<string>${escapeXml(description)}</string>`);
    }
  }

  const languages = await appLanguages(root, manifest);
  if (languages !== null) {
    if (!plist.includes("<key>CFBundleLocalizations</key>")) plist = upsertPlistKey(plist, "CFBundleLocalizations", plistArray(languages.tags));
    if (!plist.includes("<key>CFBundleDevelopmentRegion</key>")) plist = upsertPlistKey(plist, "CFBundleDevelopmentRegion", `<string>${languages.main}</string>`);
  }

  // App Review turns down background modes an app doesn't use, so they are only in apps that do.
  const { backgroundModes, entitlements, refresh, without } = declareIos(await declarations(root, manifest), everything);
  if (backgroundModes.length > 0) {
    plist = upsertPlistKey(plist, "UIBackgroundModes", plistArray([...new Set([...plistStrings(plist, "UIBackgroundModes"), ...backgroundModes])]));
  }
  if (refresh) {
    const key = "BGTaskSchedulerPermittedIdentifiers";
    plist = upsertPlistKey(plist, key, plistArray([...new Set([...plistStrings(plist, key), `${escapeXml(bundleId)}.venule.refresh`])]));
  }

  let hasIcon = false;
  let hasSplash = false;
  let iconDimensions: { readonly width: number; readonly height: number } | null = null;
  const needsAssets = manifest.app.icon !== undefined || manifest.app.splash !== undefined;
  const xcassetsDir = needsAssets ? join(stageDir, "Assets.xcassets") : null;

  if (xcassetsDir !== null) {
    await writeText(
      join(xcassetsDir, "Contents.json"),
      `${JSON.stringify({ info: { author: "venule", version: 1 } }, null, 2)}\n`,
    );

    if (manifest.app.icon !== undefined) {
      const icon = await readIcon(root, manifest.app.icon, "app.icon");
      iconDimensions = { width: icon.width, height: icon.height };
      hasIcon = true;

      // App Store rejects icons with an alpha channel: flatten onto splash background or white and emit RGB PNG.
      const flattenBg = parseHexColor(manifest.app.splash?.background ?? "#ffffff");
      const icon1024 = flattenImage(resizeImage(icon, 1024, 1024), flattenBg);
      const appIconDir = join(xcassetsDir, "AppIcon.appiconset");
      await mkdir(appIconDir, { recursive: true });
      await writeFile(join(appIconDir, "AppIcon.png"), encodePng(icon1024, { opaque: true }));
      await writeText(
        join(appIconDir, "Contents.json"),
        `${JSON.stringify(
          {
            images: [{ filename: "AppIcon.png", idiom: "universal", platform: "ios", size: "1024x1024" }],
            info: { author: "venule", version: 1 },
          },
          null,
          2,
        )}\n`,
      );
    }

    if (manifest.app.splash !== undefined) {
      hasSplash = true;
      const launchEntries: string[] = [];
      if (manifest.app.splash.background !== undefined) {
        const colorDir = join(xcassetsDir, "VenuleSplashBackground.colorset");
        await writeText(join(colorDir, "Contents.json"), colorSetJson(manifest.app.splash.background));
        launchEntries.push("        <key>UIColorName</key><string>VenuleSplashBackground</string>");
      }
      if (manifest.app.splash.image !== undefined) {
        const splashImg = await readPngFile(root, manifest.app.splash.image, "app.splash.image");
        const imageDir = join(xcassetsDir, "VenuleSplashImage.imageset");
        await mkdir(imageDir, { recursive: true });
        await writeFile(join(imageDir, "splash.png"), encodePng(splashImg));
        await writeText(
          join(imageDir, "Contents.json"),
          `${JSON.stringify(
            {
              images: [{ filename: "splash.png", idiom: "universal" }],
              info: { author: "venule", version: 1 },
            },
            null,
            2,
          )}\n`,
        );
        launchEntries.push("        <key>UIImageName</key><string>VenuleSplashImage</string>");
      }
      if (launchEntries.length > 0) {
        plist = upsertPlistKey(plist, "UILaunchScreen", `<dict>\n${launchEntries.join("\n")}\n    </dict>`);
      }
    }
  }

  const infoPlistPath = join(stageDir, "Info.plist");
  await writeText(infoPlistPath, plist);

  await writeText(join(stageDir, "without"), `${without.join("\n")}\n`);
  const { included, leftOut } = await pickModules(root, manifest, everything);
  await writeText(join(stageDir, "modules"), included.map(({ name }) => `${name}\n`).join(""));
  await writeText(join(stageDir, "LeftOut.m"), leftOutObjectiveC(leftOut));
  await writeText(join(stageDir, "entitlements"), Object.entries(entitlements).map(([name, value]) => `${name}\t${JSON.stringify(value)}\n`).join(""));

  const privacyManifestPath = join(stageDir, "PrivacyInfo.xcprivacy");
  await writeText(privacyManifestPath, renderPrivacyManifest(manifest));

  return {
    stageDir,
    infoPlistPath,
    xcassetsDir,
    privacyManifestPath,
    bundleId,
    hasIcon,
    hasSplash,
    iconDimensions,
  };
}
