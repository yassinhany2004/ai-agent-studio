import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import AdmZip from 'adm-zip';
import type {
  AppCertInfo,
  AppInspection,
  ExportedComponent,
  NativeLibInfo,
  ReRiskSignal,
  ReScanReport,
  ReSdkSignal,
  ReSecretFinding,
  ReToolStatus,
} from '../../shared/types';
import { countFiles } from '../tools/fsSafe';

export class AnalyzerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalyzerError';
  }
}

const SCANNABLE_TEXT_EXT = /\.(json|js|mjs|cjs|txt|html?|xml|properties|cfg|conf|csv|ya?ml|md|env|gradle|pro|plist|strings|smali|ini|toml)$/i;
const URL_RE = /https?:\/\/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]{4,300}/g;

const NOISE_HOSTS = new Set([
  'schemas.android.com', 'www.w3.org', 'w3.org', 'ns.adobe.com', 'xml.org', 'www.apache.org', 'apache.org',
  'www.xml.org', 'json-schema.org', 'xmlns.com', 'purl.org', 'creativecommons.org', 'www.ietf.org', 'ietf.org',
  'tools.ietf.org', 'developer.android.com', 'golang.org', 'ns.google.com', 'schemas.microsoft.com',
]);

interface SdkSignature {
  id: string;
  name: string;
  category: string;
  patterns: string[];
}

const SDK_SIGNATURES: SdkSignature[] = [
  { id: 'firebase', name: 'Firebase', category: 'Backend / Analytics', patterns: ['com/google/firebase', 'firebase-analytics', 'firebase_options'] },
  { id: 'crashlytics', name: 'Firebase Crashlytics', category: 'Crash reporting', patterns: ['com/google/firebase/crashlytics', 'firebase-crashlytics', 'crashlytics'] },
  { id: 'admob', name: 'Google Mobile Ads (AdMob)', category: 'Ads', patterns: ['com/google/android/gms/ads', 'mobileads', 'admob'] },
  { id: 'facebook', name: 'Meta / Facebook SDK', category: 'Social / Analytics', patterns: ['com/facebook/appevents', 'com/facebook/login', 'facebookandroidsdk', 'com.facebook.sdk'] },
  { id: 'adjust', name: 'Adjust', category: 'Attribution', patterns: ['com/adjust/sdk', 'adjustsdk'] },
  { id: 'appsflyer', name: 'AppsFlyer', category: 'Attribution', patterns: ['com/appsflyer', 'appsflyer'] },
  { id: 'sentry', name: 'Sentry', category: 'Crash reporting', patterns: ['io/sentry', 'sentry-android', 'sentry.io'] },
  { id: 'onesignal', name: 'OneSignal', category: 'Push notifications', patterns: ['com/onesignal', 'onesignal'] },
  { id: 'mixpanel', name: 'Mixpanel', category: 'Analytics', patterns: ['com/mixpanel', 'mixpanel'] },
  { id: 'amplitude', name: 'Amplitude', category: 'Analytics', patterns: ['com/amplitude', 'amplitude'] },
  { id: 'segment', name: 'Segment', category: 'Analytics', patterns: ['com/segment/analytics', 'segment.io'] },
  { id: 'braze', name: 'Braze (Appboy)', category: 'Engagement', patterns: ['com/appboy', 'com/braze', 'appboy'] },
  { id: 'clevertap', name: 'CleverTap', category: 'Engagement', patterns: ['com/clevertap', 'clevertap'] },
  { id: 'revenuecat', name: 'RevenueCat', category: 'Payments', patterns: ['com/revenuecat', 'revenuecat'] },
  { id: 'stripe', name: 'Stripe', category: 'Payments', patterns: ['com/stripe/android', 'stripe-android'] },
  { id: 'braintree', name: 'Braintree / PayPal', category: 'Payments', patterns: ['com/braintree', 'com/paypal/android'] },
  { id: 'okhttp', name: 'OkHttp', category: 'Networking', patterns: ['okhttp3/', 'okhttp3/okhttpclient', 'okhttp'] },
  { id: 'retrofit', name: 'Retrofit', category: 'Networking', patterns: ['retrofit2/', 'retrofit2/retrofit'] },
  { id: 'ktor', name: 'Ktor Client', category: 'Networking', patterns: ['io/ktor/client', 'io/ktor/'] },
  { id: 'volley', name: 'Volley', category: 'Networking', patterns: ['com/android/volley'] },
  { id: 'apollo', name: 'Apollo GraphQL', category: 'Networking', patterns: ['com/apollographql/apollo', 'apollo-runtime'] },
  { id: 'graphql', name: 'GraphQL', category: 'Networking', patterns: ['graphql', '/graphql'] },
  { id: 'sqlcipher', name: 'SQLCipher', category: 'Storage / Crypto', patterns: ['net/sqlcipher', 'sqlcipher'] },
  { id: 'realm', name: 'Realm', category: 'Storage', patterns: ['io/realm', 'realm-android'] },
  { id: 'room', name: 'Room', category: 'Storage', patterns: ['androidx/room', 'room-runtime'] },
  { id: 'hilt', name: 'Hilt / Dagger', category: 'DI', patterns: ['dagger/hilt', 'dagger/internal', 'dagger/'] },
  { id: 'koin', name: 'Koin', category: 'DI', patterns: ['org/koin'] },
  { id: 'gson', name: 'Gson', category: 'Serialization', patterns: ['com/google/gson'] },
  { id: 'moshi', name: 'Moshi', category: 'Serialization', patterns: ['com/squareup/moshi'] },
  { id: 'kotlinx-serialization', name: 'kotlinx.serialization', category: 'Serialization', patterns: ['kotlinx/serialization'] },
  { id: 'glide', name: 'Glide', category: 'Images', patterns: ['com/bumptech/glide'] },
  { id: 'coil', name: 'Coil', category: 'Images', patterns: ['coil/'] },
  { id: 'exoplayer', name: 'Media3 / ExoPlayer', category: 'Media', patterns: ['androidx/media3', 'com/google/android/exoplayer2'] },
  { id: 'workmanager', name: 'WorkManager', category: 'Background', patterns: ['androidx/work'] },
  { id: 'applovin', name: 'AppLovin', category: 'Ads', patterns: ['com/applovin', 'applovin'] },
  { id: 'ironsource', name: 'ironSource / LevelPlay', category: 'Ads', patterns: ['com/ironsource', 'ironsource'] },
  { id: 'unity-ads', name: 'Unity Ads', category: 'Ads', patterns: ['com/unity3d/ads', 'unityads'] },
  { id: 'vungle', name: 'Vungle / Liftoff', category: 'Ads', patterns: ['com/vungle', 'vungle'] },
  { id: 'pangle', name: 'Pangle / TikTok Ads', category: 'Ads', patterns: ['com/bytedance/sdk/openadsdk', 'pangle'] },
  { id: 'tiktok', name: 'TikTok SDK', category: 'Social', patterns: ['com/tiktok', 'tiktok'] },
  { id: 'huawei-hms', name: 'Huawei HMS', category: 'Services', patterns: ['com/huawei/hms', 'com/huawei/agconnect'] },
  { id: 'google-maps', name: 'Google Maps', category: 'Maps', patterns: ['com/google/android/gms/maps', 'maps.googleapis.com'] },
  { id: 'mapbox', name: 'Mapbox', category: 'Maps', patterns: ['com/mapbox/mapboxsdk', 'mapbox'] },
  { id: 'intercom', name: 'Intercom', category: 'Support', patterns: ['io/intercom', 'intercom'] },
  { id: 'zendesk', name: 'Zendesk', category: 'Support', patterns: ['com/zendesk', 'zendesk'] },
  { id: 'webview', name: 'Android WebView', category: 'WebView / Hybrid', patterns: ['android/webkit/webview', 'addjavascriptinterface', 'android/webkit/webviewclient'] },
  { id: 'flutter', name: 'Flutter', category: 'Framework', patterns: ['libflutter.so', 'libapp.so', 'io/flutter/embedding', 'flutter_assets'] },
  { id: 'react-native', name: 'React Native', category: 'Framework', patterns: ['libreactnativejni.so', 'com/facebook/react', 'index.android.bundle', 'react-native'] },
  { id: 'cordova', name: 'Cordova', category: 'Framework', patterns: ['org/apache/cordova', 'cordova.js', 'cordova_plugins'] },
  { id: 'capacitor', name: 'Capacitor', category: 'Framework', patterns: ['com/getcapacitor', 'capacitor.config', 'capacitor.js'] },
  { id: 'unity', name: 'Unity', category: 'Framework', patterns: ['libunity.so', 'libil2cpp.so', 'com/unity3d/player', 'unity3d'] },
  { id: 'xamarin', name: 'Xamarin / .NET', category: 'Framework', patterns: ['libmonodroid.so', 'libxamarin-app.so', 'mono/android', 'xamarin'] },
];

const SECRET_PATTERNS: Array<{ type: string; regex: RegExp; confidence: 'high' | 'medium' | 'low'; textOnly?: boolean }> = [
  { type: 'Google API key', regex: /AIza[0-9A-Za-z_-]{35}/g, confidence: 'high' },
  { type: 'AWS access key ID', regex: /AKIA[0-9A-Z]{16}/g, confidence: 'high' },
  { type: 'Stripe live secret key', regex: /sk_live_[0-9a-zA-Z]{16,}/g, confidence: 'high' },
  { type: 'GitHub token', regex: /gh[pousr]_[A-Za-z0-9]{36,}/g, confidence: 'high' },
  { type: 'Slack token', regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g, confidence: 'high' },
  { type: 'Private key block', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, confidence: 'high' },
  { type: 'JSON Web Token (JWT)', regex: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, confidence: 'medium' },
  { type: 'Firebase Realtime Database URL', regex: /https:\/\/[a-z0-9-]+\.firebaseio\.com/g, confidence: 'low' },
  {
    type: 'Hardcoded credential-like assignment',
    regex: /(?:api[_-]?key|client[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|private[_-]?key)\s*[:=]\s*["']([^"'\s]{8,120})["']/gi,
    confidence: 'medium',
    textOnly: true,
  },
];

const PROTECTOR_PATTERNS: Array<[RegExp, string]> = [
  [/libjiagu|libjgdtc/i, '360 Jiagu'],
  [/libshell|libshellx|libtup/i, 'Tencent Legu / Shell'],
  [/libdexhelper|libdexprotector/i, 'DexHelper / DexProtector'],
  [/libnesec/i, 'NetEase Yidun'],
  [/libmobisec/i, 'Alibaba Mobile Security'],
  [/libkwscmm/i, 'KiwiSec'],
  [/libsecshell|libappguard|libnethtprotect/i, 'SecNeo / AppGuard'],
  [/libexec\.so|libprotect\.so/i, 'Generic native packer'],
];

const GENERIC_PLACEHOLDER = /(your[_-]?|example|sample|placeholder|changeme|change[_-]?me|xxxx|dummy|fake|todo|null|undefined|true|false|string|password|secret|token|apikey|api[_-]?key|none|empty|default|test)/i;

export function sanitizeUrlForReport(raw: string): string | null {
  let cleaned = raw.trim().replace(/[.,;:'")\]]+$/g, '');
  cleaned = cleaned.replace(/\\u0026/g, '&').replace(/\\\//g, '/');
  try {
    const u = new URL(cleaned);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    if (!u.hostname) return null;
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (/key|token|secret|password|auth|signature|sig/i.test(key)) {
        u.searchParams.set(key, '***');
        cleaned = u.toString();
      }
    }
    return u.toString().replace(/\/$/, (m, offset) => (offset === u.origin.length ? m : ''));
  } catch {
    return null;
  }
}

function isEndpointUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const p = u.pathname;
    if (p === '/' || p === '') return false;
    if (/(^|\/)(api|v\d+(\.\d+)?|graphql|rest|auth|oauth2?|login|logout|register|signin|signup|token|refresh|upload|chat|users?|accounts?|search|payments?|checkout|orders?)(\/|$)/i.test(p)) return true;
    return /[?&](api_key|key|token|access_token)=/i.test(raw);
  } catch {
    return false;
  }
}

function maskSecretValue(type: string, value: string): string {
  if (type === 'Private key block') return '-----BEGIN … PRIVATE KEY-----';
  const compact = value.replace(/\s+/g, '');
  if (compact.length <= 8) return `${compact.slice(0, 2)}…${compact.slice(-2)}`;
  if (compact.length <= 20) return `${compact.slice(0, 4)}…${compact.slice(-4)}`;
  return `${compact.slice(0, 6)}…${compact.slice(-4)}`;
}

function escapeCell(text: string): string {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function runCapture(cmd: string, args: string[], timeoutMs = 30_000, cwd?: string): Promise<{ stdout: string; stderr: string; code: number | null; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        cwd,
        env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      },
      (err: any, stdout, stderr) => {
        resolve({
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
          error: err ? (err.code === 'ENOENT' ? 'not-installed' : err.killed ? 'timeout' : String(err.code || err.message)) : undefined,
        });
      },
    );
  });
}

function parseQuoted(raw: string): string {
  return raw.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\n/g, '\n');
}

interface TreeNode {
  type: string;
  attrs: Record<string, string | boolean>;
  children: TreeNode[];
}

export function parseManifestXmlTree(xmltree: string): {
  debugged?: boolean;
  allowBackup?: boolean;
  usesCleartextTraffic?: boolean;
  exportedComponents: ExportedComponent[];
} {
  const root: TreeNode = { type: '#root', attrs: {}, children: [] };
  const stack: Array<{ indent: number; node: TreeNode }> = [];
  for (const line of xmltree.split('\n')) {
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    const eMatch = /^E:\s+([\w-]+)/.exec(trimmed);
    if (eMatch) {
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack.length ? stack[stack.length - 1].node : root;
      const node: TreeNode = { type: eMatch[1], attrs: {}, children: [] };
      parent.children.push(node);
      stack.push({ indent, node });
      continue;
    }
    const aMatch = /^A:\s+(?:[\w.]+:)?([\w-]+)\([^)]*\)=(.*)$/.exec(trimmed);
    if (aMatch && stack.length) {
      const key = aMatch[1];
      const rawValue = aMatch[2];
      let value: string | boolean;
      const strMatch = /^"((?:[^"\\]|\\.)*)"/.exec(rawValue);
      if (strMatch) {
        value = parseQuoted(strMatch[1]);
      } else {
        const hexMatch = /\)0x([0-9a-fA-F]+)$/.exec(rawValue);
        if (hexMatch) value = parseInt(hexMatch[1], 16) !== 0;
        else if (/^(true|false)$/i.test(rawValue.trim())) value = rawValue.trim().toLowerCase() === 'true';
        else value = rawValue.trim();
      }
      stack[stack.length - 1].node.attrs[key] = value;
    }
  }
  const application = root.children.find((c) => c.type === 'manifest')?.children.find((c) => c.type === 'application');
  const exportedComponents: ExportedComponent[] = [];
  if (application) {
    const componentTypes = new Set(['activity', 'activity-alias', 'service', 'receiver', 'provider']);
    for (const child of application.children) {
      if (!componentTypes.has(child.type)) continue;
      const hasIntentFilter = child.children.some((c) => c.type === 'intent-filter');
      const name = typeof child.attrs.name === 'string' ? child.attrs.name : '';
      if (!name) continue;
      const explicit = child.attrs.exported;
      const exported = typeof explicit === 'boolean' ? explicit : hasIntentFilter;
      if (exported) {
        exportedComponents.push({
          type: child.type,
          name,
          permission: typeof child.attrs.permission === 'string' ? child.attrs.permission : undefined,
        });
      }
    }
  }
  return {
    debugged: typeof application?.attrs.debuggable === 'boolean' ? (application.attrs.debuggable as boolean) : undefined,
    allowBackup: typeof application?.attrs.allowBackup === 'boolean' ? (application.attrs.allowBackup as boolean) : undefined,
    usesCleartextTraffic: typeof application?.attrs.usesCleartextTraffic === 'boolean' ? (application.attrs.usesCleartextTraffic as boolean) : undefined,
    exportedComponents,
  };
}

interface PreparedTarget {
  type: string;
  isApk: boolean;
  isZipLike: boolean;
  apkPath: string | null;
  zip: AdmZip | null;
  bundle?: { baseApk: string; splitApks: string[] };
  tempFiles: string[];
  cleanup: () => void;
}

export interface DecompileEngineResult {
  engine: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  files: number;
  bytes: number;
  outputDir: string;
  outputTail: string;
  error?: string;
}

export class ReAnalyzer {
  private readonly dataDir: string;
  private readonly tmpDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.tmpDir = path.join(dataDir, 'tmp', 're');
    fs.mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
  }

  async getToolStatus(): Promise<ReToolStatus[]> {
    const checks: Array<{ name: string; cmd: string; args: string[]; purpose: string; versionRe?: RegExp }> = [
      { name: 'jadx', cmd: process.env.JADX_BIN || 'jadx', args: ['--version'], purpose: 'DEX → Java decompiler' },
      { name: 'apktool', cmd: process.env.APKTOOL_BIN || 'apktool', args: ['--version'], purpose: 'Resources, manifest & smali decoding' },
      { name: 'aapt', cmd: process.env.AAPT_BIN || 'aapt', args: ['version'], purpose: 'APK manifest, permissions & SDK metadata' },
      { name: 'keytool', cmd: process.env.KEYTOOL_BIN || 'keytool', args: ['-help'], purpose: 'Signing certificate inspection' },
      { name: 'java', cmd: 'java', args: ['-version'], purpose: 'Runtime for jadx/apktool/keytool' },
    ];
    return await Promise.all(
      checks.map(async (c) => {
        // jadx is a JVM app; on slow/emulated hosts `jadx --version` can take
        // several seconds before printing anything, so allow a generous window.
        const r = await runCapture(c.cmd, c.args, 20_000);
        if (r.error === 'not-installed') return { name: c.name, available: false, purpose: c.purpose };
        const text = `${r.stderr}\n${r.stdout}`.trim();
        const first = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) || '';
        const version = first.replace(/^(jadx|apktool|Android Asset Packaging Tool|keytool|openjdk|java)\s*/i, '').slice(0, 48) || (r.error || 'available');
        // keytool -help exits 0 on most JDKs; treat "not-installed" as the only missing signal.
        return { name: c.name, available: true, version: version || 'available', purpose: c.purpose };
      }),
    );
  }

  private classifyZip(zip: AdmZip, ext: string): { type: string; isApk: boolean; bundle?: { baseApk: string; splitApks: string[] } } {
    const entries = zip.getEntries();
    const names = entries.filter((e) => !e.isDirectory).map((e) => e.entryName);
    const nameSet = new Set(names);
    const apkEntries = names.filter((n) => /\.apk$/i.test(n));
    const rootApk = nameSet.has('AndroidManifest.xml') && (nameSet.has('classes.dex') || [...nameSet].some((n) => /^classes\d*\.dex$/.test(n) || n === 'resources.arsc'));

    if (rootApk) {
      const isBundleExt = ['.xapk', '.apks', '.apkm'].includes(ext);
      return { type: isBundleExt ? ext.slice(1) : 'apk', isApk: true };
    }
    if (['.apk', '.xapk', '.apks', '.apkm'].includes(ext) && apkEntries.length > 0) {
      const base =
        apkEntries.find((n) => /(^|\/)base\.apk$/i.test(n)) ||
        apkEntries.find((n) => !/split|config\./i.test(n)) ||
        apkEntries[0];
      return { type: ext === '.apk' ? 'apk-bundle' : ext.slice(1), isApk: true, bundle: { baseApk: base, splitApks: apkEntries } };
    }
    if (ext === '.ipa' || names.some((n) => /^Payload\/[^/]+\.app\/Info\.plist$/i.test(n))) return { type: 'ipa', isApk: false };
    if (ext === '.aar' || nameSet.has('classes.jar')) return { type: 'aar', isApk: false };
    if (ext === '.jar' || nameSet.has('META-INF/MANIFEST.MF')) return { type: 'jar', isApk: false };
    if (ext === '.apk') return { type: 'apk', isApk: true };
    return { type: 'zip', isApk: false };
  }

  private prepare(filePath: string): PreparedTarget {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) throw new AnalyzerError(`File not found: ${filePath}`);
    const ext = path.extname(filePath).toLowerCase();
    const tempFiles: string[] = [];
    const cleanup = () => {
      for (const f of tempFiles) {
        try {
          fs.rmSync(f, { force: true });
        } catch {
          /* ignore */
        }
      }
    };

    // Raw DEX (not a zip)
    try {
      const fd = fs.openSync(filePath, 'r');
      const head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, 8, 0);
      fs.closeSync(fd);
      if (head.subarray(0, 4).toString('latin1') === 'dex\n' || ext === '.dex') {
        return { type: 'dex', isApk: false, isZipLike: false, apkPath: null, zip: null, tempFiles, cleanup };
      }
    } catch {
      /* ignore */
    }

    let zip: AdmZip | null = null;
    try {
      const probe = new AdmZip(filePath);
      if (probe.getEntries().length > 0) zip = probe;
    } catch {
      zip = null;
    }
    if (!zip) {
      return { type: ext ? ext.slice(1) || 'binary' : 'binary', isApk: false, isZipLike: false, apkPath: null, zip: null, tempFiles, cleanup };
    }

    const cls = this.classifyZip(zip, ext);
    if (cls.isApk) {
      if (cls.bundle) {
        const entry = zip.getEntry(cls.bundle.baseApk);
        if (!entry) {
          cleanup();
          throw new AnalyzerError(`The bundle does not contain its base APK (${cls.bundle.baseApk}).`);
        }
        const tmp = path.join(this.tmpDir, `${crypto.randomUUID()}-base.apk`);
        fs.writeFileSync(tmp, entry.getData());
        tempFiles.push(tmp);
        let baseZip: AdmZip | null = null;
        try {
          baseZip = new AdmZip(tmp);
        } catch {
          baseZip = null;
        }
        return { type: cls.type, isApk: true, isZipLike: true, apkPath: tmp, zip: baseZip, bundle: cls.bundle, tempFiles, cleanup };
      }
      return { type: cls.type, isApk: true, isZipLike: true, apkPath: filePath, zip, tempFiles, cleanup };
    }
    return { type: cls.type, isApk: false, isZipLike: true, apkPath: null, zip, tempFiles, cleanup };
  }

  private parseBadging(stdout: string): Partial<AppInspection> {
    const out: Partial<AppInspection> & { permissions: string[]; nativeCode: string[] } = { permissions: [], nativeCode: [], debuggable: false, exportedComponents: [] };
    const pkg = /^package:\s+name='([^']*)'(?:\s+versionCode='([^']*)')?(?:\s+versionName='([^']*)')?/m.exec(stdout);
    if (pkg) {
      out.packageName = pkg[1];
      if (pkg[2]) out.versionCode = pkg[2];
      if (pkg[3]) out.versionName = pkg[3];
    }
    const sdk = /^sdkVersion:'([^']+)'/m.exec(stdout);
    if (sdk) out.minSdk = sdk[1];
    const target = /^targetSdkVersion:'([^']+)'/m.exec(stdout);
    if (target) out.targetSdk = target[1];
    const label = /^application-label:'([^']*)'/m.exec(stdout) || /^application-label-[\w-]+:'([^']*)'/m.exec(stdout);
    if (label) out.appLabel = parseQuoted(label[1]);
    const launch = /^launchable-activity:\s+name='([^']+)'/m.exec(stdout);
    if (launch) out.launchableActivity = launch[1];
    if (/^application-debuggable/m.test(stdout)) out.debuggable = true;
    const permRe = /^uses-permission:\s+name='([^']+)'/gm;
    let m: RegExpExecArray | null;
    const perms = new Set<string>();
    while ((m = permRe.exec(stdout))) perms.add(m[1]);
    out.permissions = [...perms];
    const nativeLine = /^native-code:\s*(.+)$/m.exec(stdout);
    if (nativeLine) {
      out.nativeCode = [...nativeLine[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    }
    return out;
  }

  private async parseCertificates(apkPath: string): Promise<AppCertInfo[]> {
    const r = await runCapture(process.env.KEYTOOL_BIN || 'keytool', ['-printcert', '-jarfile', apkPath], 20000);
    const text = r.stdout || r.stderr;
    if (!text || r.error === 'not-installed') return [];
    const certs: AppCertInfo[] = [];
    const blocks = text.split(/(?=^Owner:)/m).filter((b) => /^Owner:/m.test(b));
    for (const block of blocks) {
      const grab = (label: string) => {
        const m = new RegExp(`^${label}:\\s*(.+)$`, 'm').exec(block);
        return m ? m[1].trim() : undefined;
      };
      const owner = grab('Owner');
      if (!owner) continue;
      const valid = /^Valid from:\s*(.+?)\s+until:\s*(.+)$/m.exec(block);
      const sig = grab('Signature algorithm name');
      const cert: AppCertInfo = {
        subject: owner,
        issuer: grab('Issuer'),
        sha256: grab('SHA256'),
        validFrom: valid?.[1],
        validUntil: valid?.[2],
        algorithm: sig ? sig.split(',')[0].trim() : undefined,
      };
      certs.push(cert);
    }
    return certs;
  }

  private collectBundleNativeLibs(zip: AdmZip, bundle: { baseApk: string; splitApks: string[] }): NativeLibInfo[] {
    const libs: NativeLibInfo[] = [];
    const seen = new Set<string>();
    for (const apkName of bundle.splitApks) {
      const entry = zip.getEntry(apkName);
      if (!entry) continue;
      let inner: AdmZip;
      try {
        inner = new AdmZip(entry.getData());
      } catch {
        continue;
      }
      for (const e of inner.getEntries()) {
        const m = /^lib\/([^/]+)\/([^/]+\.so)$/.exec(e.entryName);
        if (!m || e.isDirectory) continue;
        const key = `${m[1]}/${m[2]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        libs.push({ name: m[2], abi: m[1], size: e.header.size });
      }
    }
    return libs;
  }

  private async ipaInfo(filePath: string, zip: AdmZip): Promise<Partial<AppInspection>> {
    const entry = zip.getEntries().find((e) => /^Payload\/[^/]+\.app\/Info\.plist$/i.test(e.entryName) && !e.isDirectory);
    if (!entry) return {};
    const tmp = path.join(this.tmpDir, `${crypto.randomUUID()}-Info.plist`);
    const out: Partial<AppInspection> = {};
    try {
      fs.writeFileSync(tmp, entry.getData());
      const script = 'import plistlib,json,sys\nwith open(sys.argv[1],"rb") as f: d=plistlib.load(f)\nprint(json.dumps({"bundleId":d.get("CFBundleIdentifier"),"name":d.get("CFBundleDisplayName") or d.get("CFBundleName"),"version":d.get("CFBundleShortVersionString"),"build":str(d.get("CFBundleVersion") or "")}))';
      const r = await runCapture('python3', ['-c', script, tmp], 8000);
      if (r.code === 0) {
        const j = JSON.parse(r.stdout.trim());
        if (j.bundleId) out.packageName = String(j.bundleId);
        if (j.name) out.appLabel = String(j.name);
        if (j.version) out.versionName = String(j.version);
        if (j.build) out.versionCode = String(j.build);
      }
    } catch {
      /* best effort */
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return out;
  }

  async inspectFile(filePath: string): Promise<AppInspection> {
    // Reuse inspection results for unchanged files (same path, size, mtime).
    // The expensive part is spawning aapt/keytool for every request; repeated
    // scans of the same uploaded APK should be instant.
    let cacheKey: string | null = null;
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) cacheKey = `${path.resolve(filePath)}::${st.size}::${st.mtimeMs}`;
    } catch {
      /* let inspectFileUncached surface the proper error */
    }
    if (cacheKey) {
      const hit = this.inspectionCache.get(cacheKey);
      if (hit) {
        this.inspectionCache.delete(cacheKey);
        this.inspectionCache.set(cacheKey, hit);
        return structuredClone(hit);
      }
    }
    const inspection = await this.inspectFileUncached(filePath);
    if (cacheKey) {
      this.inspectionCache.set(cacheKey, structuredClone(inspection));
      while (this.inspectionCache.size > 24) {
        const oldest = this.inspectionCache.keys().next().value;
        if (oldest === undefined) break;
        this.inspectionCache.delete(oldest);
      }
    }
    return inspection;
  }

  private readonly inspectionCache = new Map<string, AppInspection>();

  private hasJarSignature(zip: AdmZip | null): boolean {
    if (!zip) return false;
    try {
      return zip.getEntries().some((e) => !e.isDirectory && /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(e.entryName));
    } catch {
      return false;
    }
  }

  private async inspectFileUncached(filePath: string): Promise<AppInspection> {
    const target = this.prepare(filePath);
    try {
      const stat = fs.statSync(filePath);
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
      const inspection: AppInspection = {
        type: target.type,
        size: stat.size,
        sha256,
        permissions: [],
        nativeCode: [],
        debuggable: false,
        exportedComponents: [],
        dexCount: 0,
        zipEntries: 0,
        nativeLibs: [],
        assetsCount: 0,
        certificates: [],
        bundle: target.bundle,
      };

      if (target.zip) {
        const entries = target.zip.getEntries();
        inspection.zipEntries = entries.length;
        const libs: NativeLibInfo[] = [];
        const seenLibs = new Set<string>();
        for (const e of entries) {
          if (e.isDirectory) continue;
          if (/^classes\d*\.dex$/.test(e.entryName)) inspection.dexCount++;
          if (e.entryName.startsWith('assets/')) inspection.assetsCount++;
          const m = /^lib\/([^/]+)\/([^/]+\.so)$/.exec(e.entryName);
          if (m && !seenLibs.has(`${m[1]}/${m[2]}`)) {
            seenLibs.add(`${m[1]}/${m[2]}`);
            libs.push({ name: m[2], abi: m[1], size: e.header.size });
          }
        }
        if (target.bundle && target.type !== 'ipa') {
          // Include native libs and ABI coverage from split APKs as well.
          const bundleZip = new AdmZip(filePath);
          for (const lib of this.collectBundleNativeLibs(bundleZip, target.bundle)) {
            const key = `${lib.abi}/${lib.name}`;
            if (!seenLibs.has(key)) {
              seenLibs.add(key);
              libs.push(lib);
            }
          }
        }
        inspection.nativeLibs = libs;
        inspection.nativeLibs.sort((a, b) => a.abi.localeCompare(b.abi) || a.name.localeCompare(b.name));
        inspection.nativeCode = [...new Set(libs.map((l) => l.abi))].sort();
      }

      if (target.type === 'ipa' && target.zip) {
        Object.assign(inspection, await this.ipaInfo(filePath, target.zip));
      }

      if (target.apkPath && target.zip && target.isApk) {
        const badging = await runCapture(process.env.AAPT_BIN || 'aapt', ['dump', 'badging', target.apkPath], 30_000);
        if (badging.code === 0 || badging.stdout) {
          const parsed = this.parseBadging(badging.stdout);
          Object.assign(inspection, {
            packageName: parsed.packageName ?? inspection.packageName,
            versionName: parsed.versionName ?? inspection.versionName,
            versionCode: parsed.versionCode ?? inspection.versionCode,
            minSdk: parsed.minSdk,
            targetSdk: parsed.targetSdk,
            appLabel: parsed.appLabel ?? inspection.appLabel,
            launchableActivity: parsed.launchableActivity,
            permissions: parsed.permissions || [],
            nativeCode: parsed.nativeCode?.length ? parsed.nativeCode : inspection.nativeCode,
            debuggable: !!parsed.debuggable || inspection.debuggable,
          });
        }
        const tree = await runCapture(process.env.AAPT_BIN || 'aapt', ['dump', 'xmltree', target.apkPath, 'AndroidManifest.xml'], 30_000);
        if (tree.stdout) {
          const flags = parseManifestXmlTree(tree.stdout);
          if (flags.debugged !== undefined) inspection.debuggable = inspection.debuggable || flags.debugged;
          inspection.allowBackup = flags.allowBackup;
          inspection.usesCleartextTraffic = flags.usesCleartextTraffic;
          inspection.exportedComponents = flags.exportedComponents;
        }
        // keytool can only read v1 JAR signatures (META-INF/*.RSA|DSA|EC).
        // Skipping the JVM launch when those entries are absent avoids a
        // multi-second subprocess on every unsigned / v2-only APK.
        inspection.certificates = this.hasJarSignature(target.zip) ? await this.parseCertificates(target.apkPath) : [];
      } else if (target.type === 'zip' || target.type === 'jar' || target.type === 'aar') {
        // For JAR-like packages we can still read signing certs if present.
        inspection.certificates = this.hasJarSignature(target.zip) ? await this.parseCertificates(filePath) : [];
      }
      return inspection;
    } finally {
      target.cleanup();
    }
  }

  async scanFile(filePath: string): Promise<ReScanReport> {
    const target = this.prepare(filePath);
    try {
      const inspection = await this.inspectFile(filePath);
      const urls = new Set<string>();
      const endpoints = new Set<string>();
      const domains = new Set<string>();
      const secrets: ReSecretFinding[] = [];
      const secretKeys = new Set<string>();
      const sdkEvidence = new Map<string, string[]>();
      const sdkPatternHits = new Set<string>();
      let scannedEntries = 0;
      let scannedBytes = 0;

      const patternList = SDK_SIGNATURES.flatMap((s) =>
        s.patterns.map((p) => ({ sdk: s, pattern: p.toLowerCase() })),
      );

      const addSdkEvidence = (sdk: SdkSignature, pattern: string) => {
        const existing = sdkEvidence.get(sdk.id) || [];
        if (existing.length < 3 && !existing.includes(pattern)) existing.push(pattern);
        sdkEvidence.set(sdk.id, existing);
        sdkPatternHits.add(`${sdk.id}::${pattern}`);
      };

      const processText = (entryName: string, text: string, rawKind: 'dex' | 'text' | 'class') => {
        // URLs
        URL_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = URL_RE.exec(text))) {
          if (urls.size >= 300) break;
          const cleaned = sanitizeUrlForReport(m[0]);
          if (!cleaned) continue;
          try {
            const u = new URL(cleaned);
            const host = u.hostname.toLowerCase();
            if (!host || NOISE_HOSTS.has(host) || host.endsWith('.w3.org') || host.endsWith('.android.com')) continue;
            if (!host.includes('.') && !host.includes(':') && host !== 'localhost') continue;
            urls.add(cleaned);
            domains.add(host);
            if (isEndpointUrl(cleaned) && endpoints.size < 150) endpoints.add(cleaned);
          } catch {
            /* ignore malformed URL */
          }
        }
        // Secrets
        if (secrets.length < 60) {
          for (const def of SECRET_PATTERNS) {
            if (def.textOnly && rawKind !== 'text') continue;
            def.regex.lastIndex = 0;
            let sm: RegExpExecArray | null;
            while ((sm = def.regex.exec(text)) && secrets.length < 60) {
              const value = def.type === 'Hardcoded credential-like assignment' ? sm[1] : sm[0];
              if (!value) continue;
              if (def.textOnly) {
                if (GENERIC_PLACEHOLDER.test(value) || value.length < 8) continue;
              }
              const masked = maskSecretValue(def.type, value);
              const key = `${def.type}:${masked}`;
              if (secretKeys.has(key)) continue;
              secretKeys.add(key);
              secrets.push({ type: def.type, masked, source: entryName, confidence: def.confidence });
            }
          }
        }
        // SDK signatures
        const lower = text.toLowerCase();
        for (const { sdk, pattern } of patternList) {
          if (sdkPatternHits.has(`${sdk.id}::${pattern}`)) continue;
          if (lower.includes(pattern)) addSdkEvidence(sdk, pattern);
        }
      };

      // Entry-name based signatures (native libs, asset bundles...)
      const considerName = (name: string) => {
        const lower = name.toLowerCase();
        for (const { sdk, pattern } of patternList) {
          if (sdkPatternHits.has(`${sdk.id}::${pattern}`)) continue;
          if (lower.includes(pattern) && !pattern.includes('/')) addSdkEvidence(sdk, pattern);
        }
      };

      const processBuffer = (name: string, buf: Buffer, kind: 'dex' | 'text' | 'class') => {
        scannedEntries++;
        scannedBytes += buf.length;
        const text = kind === 'text' ? buf.toString('utf8') : buf.toString('latin1');
        processText(name, text, kind);
      };

      if (target.zip) {
        const entries = target.zip.getEntries().filter((e) => !e.isDirectory);
        for (const e of entries) {
          const name = e.entryName;
          const size = e.header.size;
          considerName(name);
          if (target.isApk) {
            if (/^classes\d*\.dex$/.test(name) && size <= 80 * 1024 * 1024) {
              processBuffer(name, e.getData(), 'dex');
            } else if (name === 'resources.arsc' && size <= 40 * 1024 * 1024) {
              processBuffer(name, e.getData(), 'text');
            } else if ((name.startsWith('assets/') || name.startsWith('res/raw/')) && size <= 1_500_000) {
              if (SCANNABLE_TEXT_EXT.test(name) || !/\.(png|jpe?g|webp|gif|ttf|otf|woff2?|mp3|mp4|ogg|wav|bin|so|dex|arsc|zip|jar|apk)$/i.test(name)) {
                processBuffer(name, e.getData(), 'text');
              }
            }
          } else if (target.type === 'jar' || target.type === 'aar') {
            if (size <= 8 * 1024 * 1024 && (/\.class$/i.test(name) || /^classes\d*\.dex$/i.test(name) || SCANNABLE_TEXT_EXT.test(name))) {
              processBuffer(name, e.getData(), /\.class$/i.test(name) ? 'class' : /\.dex$/i.test(name) ? 'dex' : 'text');
            }
          } else if (target.type === 'ipa') {
            if (size <= 1_500_000 && SCANNABLE_TEXT_EXT.test(name) && !/\.plist$/i.test(name)) processBuffer(name, e.getData(), 'text');
          } else {
            if (size <= 2_000_000 && SCANNABLE_TEXT_EXT.test(name)) processBuffer(name, e.getData(), 'text');
          }
        }
        // For FF/RN etc, asset names (index.android.bundle, flutter_assets, libflutter.so) were already considered.
      } else if (target.type === 'dex') {
        processBuffer(path.basename(filePath), fs.readFileSync(filePath), 'dex');
      } else {
        // Unknown binary: read a bounded window so strings in small binaries can still be triaged.
        const stat = fs.statSync(filePath);
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(Math.min(stat.size, 8 * 1024 * 1024));
        fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        processBuffer(path.basename(filePath), buf, 'class');
      }

      // Also include entry names of inner APK splits for framework/lib evidence (e.g. libflutter.so in split).
      if (target.bundle) {
        for (const lib of inspection.nativeLibs) considerName(lib.name);
      }

      const sdks: ReSdkSignal[] = [];
      for (const sig of SDK_SIGNATURES) {
        const evidence = sdkEvidence.get(sig.id);
        if (evidence?.length) sdks.push({ id: sig.id, name: sig.name, category: sig.category, evidence });
      }

      const frameworks: string[] = [];
      const fwIds: Array<[string, string]> = [
        ['flutter', 'Flutter (Dart)'],
        ['react-native', 'React Native'],
        ['cordova', 'Apache Cordova'],
        ['capacitor', 'Capacitor'],
        ['unity', 'Unity'],
        ['xamarin', 'Xamarin / .NET MAUI'],
      ];
      for (const [id, label] of fwIds) if (sdkEvidence.has(id)) frameworks.push(label);
      if (frameworks.length === 0 && target.isApk && inspection.dexCount > 0) frameworks.push('Native Android (Java/Kotlin)');

      const protectors: string[] = [];
      const libNames = inspection.nativeLibs.map((l) => l.name).join(' ');
      for (const [re, label] of PROTECTOR_PATTERNS) if (re.test(libNames) && !protectors.includes(label)) protectors.push(label);
      for (const lib of inspection.nativeLibs) {
        for (const [re, label] of PROTECTOR_PATTERNS) if (re.test(lib.name) && !protectors.includes(label)) protectors.push(label);
      }

      const urlList = [...urls].sort();
      const domainList = [...domains].sort();
      const endpointList = [...endpoints].sort();

      const riskSignals: ReRiskSignal[] = [];
      if (inspection.debuggable) {
        riskSignals.push({ id: 'debuggable', severity: 'high', title: 'Application is debuggable', detail: 'android:debuggable=true allows attaching a debugger to production builds and inspecting memory/data.' });
      }
      if (secrets.length > 0) {
        const types = [...new Set(secrets.map((s) => s.type))].slice(0, 5).join(', ');
        riskSignals.push({ id: 'secrets', severity: 'high', title: `${secrets.length} potential hardcoded secret${secrets.length === 1 ? '' : 's'}`, detail: `Masked values found (${types}). Validate each finding manually; some may be test or public keys.` });
      }
      if (inspection.exportedComponents.length > 0) {
        riskSignals.push({
          id: 'exported-components',
          severity: 'medium',
          title: `${inspection.exportedComponents.length} exported app component${inspection.exportedComponents.length === 1 ? '' : 's'}`,
          detail: `Exported components: ${inspection.exportedComponents.slice(0, 8).map((c) => `${c.type} ${c.name.split('.').pop()}`).join(', ')}. Exported components without permission checks can be invoked by other apps.`,
        });
      }
      if (inspection.usesCleartextTraffic === true) {
        riskSignals.push({ id: 'cleartext', severity: 'medium', title: 'Cleartext HTTP traffic permitted', detail: 'android:usesCleartextTraffic=true allows unencrypted HTTP connections.' });
      }
      if (inspection.allowBackup === true) {
        riskSignals.push({ id: 'allowbackup', severity: 'low', title: 'Application backup enabled (allowBackup)', detail: 'ADB backup / cloud backup may extract app data if no backup rules restrict it.' });
      }
      if (protectors.length > 0) {
        riskSignals.push({ id: 'protector', severity: 'info', title: 'Packer / protector indicators detected', detail: `${protectors.join(', ')}. Static decompilation may yield incomplete results; dynamic analysis or unpacking may be required.` });
      }
      if (inspection.targetSdk && Number(inspection.targetSdk) < 28) {
        riskSignals.push({ id: 'old-target-sdk', severity: 'low', title: `Low target SDK (${inspection.targetSdk})`, detail: 'Older target SDK levels opt out of newer platform security mitigations.' });
      }
      const dangerousPerms = inspection.permissions.filter((p) => /SMS|CONTACTS|LOCATION|CAMERA|RECORD_AUDIO|CALL_LOG|READ_PHONE|WRITE_EXTERNAL|MANAGE_EXTERNAL|QUERY_ALL_PACKAGES|ACCESSIBILITY/i.test(p));
      if (dangerousPerms.length > 0) {
        riskSignals.push({ id: 'sensitive-permissions', severity: 'info', title: `${dangerousPerms.length} sensitive permission${dangerousPerms.length === 1 ? '' : 's'} requested`, detail: dangerousPerms.join(', ') });
      }
      if (inspection.certificates.length === 0 && target.isApk) {
        riskSignals.push({ id: 'no-cert', severity: 'low', title: 'Signing certificate could not be parsed', detail: 'The APK may be unsigned, split-only, or use a signature scheme keytool could not read.' });
      }

      const report: ReScanReport = {
        file: path.basename(filePath),
        scannedAt: Date.now(),
        inspection,
        urls: urlList,
        endpoints: endpointList,
        domains: domainList,
        sdks,
        frameworks,
        secrets,
        protectors,
        riskSignals,
        stats: {
          scannedEntries,
          scannedBytes,
          totalUrls: urlList.length,
          totalDomains: domainList.length,
          totalEndpoints: endpointList.length,
        },
      };
      report.markdown = buildReportMarkdown(report);
      return report;
    } finally {
      target.cleanup();
    }
  }

  async decompile(
    filePath: string,
    opts: {
      engine: 'jadx' | 'apktool' | 'both';
      outputDir: string;
      onLine?: (line: string) => void;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<{ outputDir: string; engines: DecompileEngineResult[]; inputFile: string }> {
    const target = this.prepare(filePath);
    try {
      if (!fs.existsSync(opts.outputDir)) fs.mkdirSync(opts.outputDir, { recursive: true });
      const input = target.apkPath || (target.type === 'aar' ? this.extractAarClasses(filePath, target.tempFiles) : null) || filePath;
      const engines: DecompileEngineResult[] = [];
      const enginesToRun: Array<'jadx' | 'apktool'> = opts.engine === 'both' ? ['jadx', 'apktool'] : [opts.engine];

      for (const engine of enginesToRun) {
        if (opts.signal?.aborted) break;
        const outDir = path.join(opts.outputDir, engine);
        fs.mkdirSync(outDir, { recursive: true });
        const started = Date.now();
        let cmd: string;
        let args: string[];
        if (engine === 'jadx') {
          cmd = process.env.JADX_BIN || 'jadx';
          args = ['-d', outDir, '--no-res', input];
          if (target.type === 'jar' || target.type === 'aar') args = ['-d', outDir, input];
          if (target.type === 'ipa') {
            engines.push({ engine, ok: false, exitCode: null, durationMs: 0, files: 0, bytes: 0, outputDir: outDir, outputTail: '', error: 'jadx cannot decompile IPA bundles. Use apktool for Android; for iOS use dedicated tools such as Ghidra/class-dump.' });
            continue;
          }
        } else {
          if (!target.isApk) {
            engines.push({ engine, ok: false, exitCode: null, durationMs: 0, files: 0, bytes: 0, outputDir: outDir, outputTail: '', error: 'apktool only supports APK/XAPK/APKS packages.' });
            continue;
          }
          cmd = process.env.APKTOOL_BIN || 'apktool';
          args = ['d', '-f', '-o', outDir, input];
        }
        const run = await this.spawnStream(cmd, args, {
          cwd: opts.outputDir,
          onLine: opts.onLine,
          signal: opts.signal,
          timeoutMs: opts.timeoutMs ?? 300_000,
        });
        const counts = countFiles(outDir);
        const aborted = !!opts.signal?.aborted;
        engines.push({
          engine,
          ok: run.code === 0 && !run.timedOut && !aborted && !run.notFound,
          exitCode: run.code,
          durationMs: Date.now() - started,
          files: counts.files,
          bytes: counts.bytes,
          outputDir: outDir,
          outputTail: run.output.slice(-2500),
          error: run.notFound
            ? `${cmd} is not installed or not on PATH.`
            : aborted
              ? 'Cancelled by user.'
              : run.timedOut
                ? `Timed out after ${Math.round((opts.timeoutMs ?? 300_000) / 1000)}s.`
                : run.code !== 0
                  ? `Exited with code ${run.code}.`
                  : undefined,
        });
      }
      return { outputDir: opts.outputDir, engines, inputFile: path.basename(input) };
    } finally {
      target.cleanup();
    }
  }

  private extractAarClasses(aarPath: string, tempFiles: string[]): string | null {
    try {
      const zip = new AdmZip(aarPath);
      const entry = zip.getEntry('classes.jar');
      if (!entry) return null;
      const tmp = path.join(this.tmpDir, `${crypto.randomUUID()}-classes.jar`);
      fs.writeFileSync(tmp, entry.getData());
      tempFiles.push(tmp);
      return tmp;
    } catch {
      return null;
    }
  }

  private spawnStream(
    cmd: string,
    args: string[],
    opts: { cwd?: string; onLine?: (line: string) => void; signal?: AbortSignal; timeoutMs: number },
  ): Promise<{ code: number | null; output: string; timedOut: boolean; notFound: boolean }> {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, args, {
          cwd: opts.cwd,
          env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
      } catch (err) {
        opts.onLine?.(`Failed to start ${cmd}: ${(err as Error).message}`);
        resolve({ code: null, output: '', timedOut: false, notFound: true });
        return;
      }
      let output = '';
      let timedOut = false;
      let notFound = false;
      let finished = false;
      const maxOutput = 256 * 1024;
      const append = (line: string) => {
        if (output.length < maxOutput) {
          output += line + '\n';
          if (output.length >= maxOutput) output += '… [process output truncated]\n';
        }
        opts.onLine?.(line);
      };
      const outRl = readline.createInterface({ input: child.stdout! });
      const errRl = readline.createInterface({ input: child.stderr! });
      outRl.on('line', append);
      errRl.on('line', append);
      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {
            /* ignore */
          }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 1500).unref();
      }, opts.timeoutMs);
      const onAbort = () => {
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 800).unref();
      };
      if (opts.signal?.aborted) onAbort();
      else opts.signal?.addEventListener('abort', onAbort, { once: true });
      const finish = (code: number | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        outRl.close();
        errRl.close();
        resolve({ code, output, timedOut, notFound });
      };
      child.on('error', (err: any) => {
        notFound = err?.code === 'ENOENT';
        append(`Failed to start ${cmd}: ${err?.message || err}`);
        finish(null);
      });
      child.on('close', (code) => finish(code));
    });
  }
}

function listPreview(items: string[], limit: number): string[] {
  if (items.length <= limit) return items;
  return [...items.slice(0, limit), `… and ${items.length - limit} more (see reports JSON for the full list)`];
}

export function buildInspectionMarkdown(i: AppInspection): string {
  const lines: string[] = [];
  lines.push(`## App inspection`);
  lines.push(`- **Type:** ${i.type}`);
  lines.push(`- **Size:** ${(i.size / 1024).toFixed(1)} KB (${i.size} bytes)`);
  lines.push(`- **SHA-256:** \`${i.sha256}\``);
  if (i.packageName) lines.push(`- **Package / Bundle ID:** \`${i.packageName}\``);
  if (i.versionName || i.versionCode) lines.push(`- **Version:** ${i.versionName || '?'} (code ${i.versionCode || '?'})`);
  if (i.appLabel) lines.push(`- **Label:** ${i.appLabel}`);
  if (i.minSdk || i.targetSdk) lines.push(`- **SDK:** min ${i.minSdk || '?'} / target ${i.targetSdk || '?'}`);
  if (i.launchableActivity) lines.push(`- **Launchable activity:** \`${i.launchableActivity}\``);
  lines.push(`- **Debuggable:** ${i.debuggable ? 'YES' : 'no'} | **allowBackup:** ${i.allowBackup === undefined ? 'n/a' : i.allowBackup} | **usesCleartextTraffic:** ${i.usesCleartextTraffic === undefined ? 'n/a' : i.usesCleartextTraffic}`);
  lines.push(`- **DEX files:** ${i.dexCount} | **ZIP entries:** ${i.zipEntries} | **Assets:** ${i.assetsCount}`);
  if (i.nativeCode.length) lines.push(`- **Native ABIs:** ${i.nativeCode.join(', ')}`);
  if (i.nativeLibs.length) lines.push(`- **Native libraries (${i.nativeLibs.length}):** ${i.nativeLibs.slice(0, 20).map((l) => `${l.abi}/${l.name}`).join(', ')}${i.nativeLibs.length > 20 ? ', …' : ''}`);
  if (i.bundle) lines.push(`- **Bundle:** base \`${i.bundle.baseApk}\`; splits: ${i.bundle.splitApks.map((s) => `\`${s}\``).join(', ')}`);
  lines.push(`- **Permissions (${i.permissions.length}):** ${i.permissions.length ? i.permissions.join(', ') : 'none'}`);
  if (i.certificates.length) {
    for (const c of i.certificates) lines.push(`- **Certificate:** ${c.subject}${c.sha256 ? ` — SHA-256 ${c.sha256}` : ''}${c.validUntil ? ` (valid until ${c.validUntil})` : ''}`);
  }
  if (i.exportedComponents.length) {
    lines.push(`- **Exported components (${i.exportedComponents.length}):**`);
    for (const c of i.exportedComponents.slice(0, 30)) lines.push(`  - ${c.type}: \`${c.name}\`${c.permission ? ` (permission: ${c.permission})` : ''}`);
  }
  return lines.join('\n');
}

export function buildReportMarkdown(report: ReScanReport, opts: { compact?: boolean } = {}): string {
  const compact = !!opts.compact;
  const i = report.inspection;
  const lim = {
    urls: compact ? 20 : 150,
    endpoints: compact ? 20 : 100,
    domains: compact ? 25 : 200,
    secrets: compact ? 25 : 60,
    sdks: compact ? 20 : 60,
    libs: compact ? 20 : 100,
    exported: compact ? 15 : 60,
  };
  const lines: string[] = [];
  lines.push(`# Reverse Engineering Scan Report — ${report.file}`);
  lines.push('');
  lines.push(buildInspectionMarkdown(i));
  lines.push('');
  lines.push(`## Frameworks & SDKs (${report.sdks.length})`);
  if (report.frameworks.length) lines.push(`**Likely framework:** ${report.frameworks.join(', ')}`);
  if (report.sdks.length === 0) lines.push('_No known SDK signatures matched._');
  for (const s of report.sdks.slice(0, lim.sdks)) {
    lines.push(`- **${s.name}** (${s.category}) — evidence: \`${s.evidence.join('`, `')}\``);
  }
  lines.push('');
  lines.push(`## Endpoints (${report.stats.totalEndpoints})`);
  if (report.endpoints.length === 0) lines.push('_No API-like endpoints matched the heuristic. Inspect the URLs/domains lists and decompiled code._');
  for (const e of listPreview(report.endpoints, lim.endpoints)) lines.push(`- ${e.startsWith('…') ? e : `\`${e}\``}`);
  lines.push('');
  lines.push(`## URLs (${report.stats.totalUrls})`);
  for (const u of listPreview(report.urls, lim.urls)) lines.push(`- ${u.startsWith('…') ? u : `\`${u}\``}`);
  lines.push('');
  lines.push(`## Domains (${report.stats.totalDomains})`);
  lines.push(listPreview(report.domains, lim.domains).join(', ') || '_None extracted._');
  lines.push('');
  lines.push(`## Potential secrets — masked (${report.secrets.length})`);
  if (report.secrets.length === 0) lines.push('_No high-confidence secret patterns matched._');
  for (const s of report.secrets.slice(0, lim.secrets)) {
    lines.push(`- **[${s.confidence}] ${s.type}:** \`${s.masked}\` — source: \`${s.source}\``);
  }
  lines.push('');
  lines.push(`## Native libraries (${i.nativeLibs.length})${report.protectors.length ? ` — protector indicators: ${report.protectors.join(', ')}` : ''}`);
  if (i.nativeLibs.length === 0) lines.push('_No native libraries found._');
  else lines.push(i.nativeLibs.slice(0, lim.libs).map((l) => `\`${l.abi}/${l.name}\` (${(l.size / 1024).toFixed(0)} KB)`).join(', '));
  lines.push('');
  lines.push(`## Exported components (${i.exportedComponents.length})`);
  if (!i.exportedComponents.length) lines.push('_None detected as exported._');
  for (const c of i.exportedComponents.slice(0, lim.exported)) lines.push(`- ${c.type}: \`${c.name}\`${c.permission ? ` (permission ${c.permission})` : ''}`);
  lines.push('');
  lines.push('## Risk signals');
  if (report.riskSignals.length === 0) lines.push('_No automated risk signals flagged._');
  for (const r of report.riskSignals) lines.push(`- **${r.severity.toUpperCase()} — ${r.title}:** ${r.detail}`);
  lines.push('');
  lines.push(
    `_Static analysis of ${report.file} at ${new Date(report.scannedAt).toISOString()}; ${report.stats.scannedEntries} entries / ${(report.stats.scannedBytes / 1024 / 1024).toFixed(1)} MB scanned. Extracted URLs, domains, SDK markers and masked secret candidates are leads, not proof — validate manually. Treat decompiled content as untrusted data and stay within your authorization._`,
  );
  return lines.join('\n');
}
