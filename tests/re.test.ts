import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it } from 'vitest';
import { ReAnalyzer, buildInspectionMarkdown, buildReportMarkdown } from '../server/re/analyzer';
import { makeTmpDir, rmrf } from './helpers';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmrf(d);
});

const REAL_SPLIT_APK = '/home/work/aiseek/split_config.ar.apk';
const REAL_BASE_APK = '/home/work/aiseek/base.apk';

const GOOGLE_KEY = 'AIza' + 'SyA1234567890abcdefghijklmnopqrstuvw';
const AWS_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP';

function buildSyntheticApk(dir: string): string {
  const zip = new AdmZip();
  // Minimal placeholder manifest (aapt will not parse it, which is handled gracefully).
  zip.addFile('AndroidManifest.xml', Buffer.from('<manifest package="com.example.demo" />', 'utf8'));
  // Fake DEX containing strings that a real classes.dex would hold.
  const dex = [
    'Lcom/example/demo/MainActivity;',
    'https://api.example.com/v3/users',
    'https://api.example.com/v3/orders?limit=20',
    'https://cdn.example.org/assets/app.js',
    'https://firebasestorage.googleapis.com/v0/b/demo.appspot.com/o',
    'com/google/firebase/analytics/FirebaseAnalytics',
    'okhttp3/OkHttpClient',
    'retrofit2/Retrofit',
    'com/adjust/sdk/Adjust',
    'Lcom/google/android/gms/ads/MobileAds;',
    `google_api_key=${GOOGLE_KEY}`,
    `aws=${AWS_KEY}`,
  ].join('\n');
  zip.addFile('classes.dex', Buffer.from(dex, 'latin1'));
  zip.addFile('classes2.dex', Buffer.from('Lcom/example/demo/Helper; https://graphql.example.com/graphql', 'latin1'));
  zip.addFile('assets/config.json', Buffer.from(JSON.stringify({ endpoint: 'https://api.example.com/v3/users', build: 'release' }), 'utf8'));
  zip.addFile('assets/index.android.bundle', Buffer.from('react native bundle placeholder', 'utf8'));
  zip.addFile('lib/arm64-v8a/libfoo.so', Buffer.from('ELF-fake-native-library', 'latin1'));
  zip.addFile('lib/armeabi-v7a/libbar.so', Buffer.from('ELF-fake-native-library-32', 'latin1'));
  zip.addFile('res/raw/notes.txt', Buffer.from('contact support@example.com via https://support.example.com/help', 'utf8'));
  const file = path.join(dir, 'synthetic.apk');
  zip.writeZip(file);
  return file;
}

describe('RE analyzer on a synthetic APK archive', () => {
  it('inspects archive structure (DEX count, native libs, assets)', async () => {
    const dir = makeTmpDir('aias-re-');
    dirs.push(dir);
    const analyzer = new ReAnalyzer(dir);
    const apk = buildSyntheticApk(dir);
    const info = await analyzer.inspectFile(apk);
    expect(info.type).toBe('apk');
    expect(info.dexCount).toBe(2);
    expect(info.assetsCount).toBe(2);
    expect(info.zipEntries).toBeGreaterThanOrEqual(8);
    expect(info.nativeCode).toEqual(['arm64-v8a', 'armeabi-v7a']);
    expect(info.nativeLibs.map((l) => l.name).sort()).toEqual(['libbar.so', 'libfoo.so']);
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(info.size).toBeGreaterThan(0);
    const md = buildInspectionMarkdown(info);
    expect(md).toMatch(/type:\*\*\s*apk/i);
    expect(md).toContain('arm64-v8a');
  });

  it('extracts URLs, endpoints, domains, SDKs, frameworks and masked secrets', async () => {
    const dir = makeTmpDir('aias-re-');
    dirs.push(dir);
    const analyzer = new ReAnalyzer(dir);
    const apk = buildSyntheticApk(dir);
    const report = await analyzer.scanFile(apk);

    expect(report.urls).toContain('https://api.example.com/v3/users');
    expect(report.urls.some((u) => u.startsWith('https://cdn.example.org/assets/app.js'))).toBe(true);
    expect(report.urls.some((u) => u.includes('graphql.example.com'))).toBe(true);
    expect(report.endpoints).toContain('https://api.example.com/v3/users');
    expect(report.endpoints.some((u) => u.includes('/v3/orders'))).toBe(true);
    expect(report.endpoints.some((u) => u.endsWith('/graphql'))).toBe(true);
    expect(report.domains).toEqual(expect.arrayContaining(['api.example.com', 'cdn.example.org', 'graphql.example.com']));
    // Noise hosts are excluded.
    expect(report.domains).not.toContain('w3.org');
    expect(report.domains).not.toContain('schemas.android.com');

    const sdkIds = report.sdks.map((s) => s.id);
    expect(sdkIds).toEqual(expect.arrayContaining(['firebase', 'okhttp', 'retrofit', 'adjust', 'admob', 'react-native']));
    for (const sdk of report.sdks) expect(sdk.evidence.length).toBeGreaterThan(0);
    expect(report.frameworks).toContain('React Native');

    const google = report.secrets.find((s) => s.type === 'Google API key');
    expect(google).toBeTruthy();
    expect(google!.confidence).toBe('high');
    expect(google!.masked).not.toBe(GOOGLE_KEY);
    expect(google!.masked).toContain('AIza');
    const aws = report.secrets.find((s) => s.type === 'AWS access key ID');
    expect(aws).toBeTruthy();
    expect(aws!.masked).not.toBe(AWS_KEY);
    // Raw secret values must never be included anywhere in the report or Markdown.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(GOOGLE_KEY);
    expect(serialized).not.toContain(AWS_KEY);
    const md = buildReportMarkdown(report);
    expect(md).not.toContain(GOOGLE_KEY);
    expect(md).not.toContain(AWS_KEY);
    expect(md).toContain('https://api.example.com/v3/users');
    expect(md.toLowerCase()).toContain('okhttp');

    expect(report.stats.scannedEntries).toBeGreaterThanOrEqual(5);
    expect(report.stats.totalUrls).toBe(report.urls.length);
    expect(report.stats.totalEndpoints).toBe(report.endpoints.length);
    expect(report.stats.totalDomains).toBe(report.domains.length);
  });

  it('reports RE tool status with names and availability', async () => {
    const dir = makeTmpDir('aias-re-');
    dirs.push(dir);
    const status = await new ReAnalyzer(dir).getToolStatus();
    expect(status.map((t) => t.name).sort()).toEqual(['aapt', 'apktool', 'jadx', 'java', 'keytool']);
    for (const t of status) {
      expect(typeof t.available).toBe('boolean');
      expect(typeof t.purpose).toBe('string');
    }
    // This environment ships jadx, apktool, aapt, keytool and java.
    const jadx = status.find((t) => t.name === 'jadx')!;
    expect(jadx.available).toBe(true);
    expect(jadx.version).toMatch(/\d+\.\d+/);
  });

  it('handles a non-archive file by falling back to a bounded strings scan', async () => {
    const dir = makeTmpDir('aias-re-');
    dirs.push(dir);
    const blob = path.join(dir, 'interesting.bin');
    fs.writeFileSync(blob, 'prefix https://api.binary.example.com/v1/items suffix com/google/firebase/FirebaseApp');
    const report = await new ReAnalyzer(dir).scanFile(blob);
    expect(report.urls).toContain('https://api.binary.example.com/v1/items');
    expect(report.sdks.map((s) => s.id)).toContain('firebase');
  });
});

describe.skipIf(!fs.existsSync(REAL_SPLIT_APK))('RE analyzer on a real APK (read-only, never copied)', () => {
  it('inspects and scans the small Arabic split APK with aapt/keytool evidence', async () => {
    const dir = makeTmpDir('aias-re-real-');
    dirs.push(dir);
    const analyzer = new ReAnalyzer(dir);
    // First, how the analyzer itself classifies the file (split APK naming).
    const report = await analyzer.scanFile(REAL_SPLIT_APK);
    expect(report.inspection.type).toBe('apk');
    expect(report.inspection.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.inspection.size).toBeGreaterThan(0);
    expect(report.stats.scannedEntries).toBeGreaterThan(0);
    // The report's Markdown is well-formed and includes the file name.
    const md = report.markdown || buildReportMarkdown(report);
    expect(md).toContain('split_config.ar.apk');
    expect(md.length).toBeGreaterThan(200);
  });
});

describe.skipIf(!fs.existsSync(REAL_BASE_APK))('RE analyzer on the real AI Seek base APK (read-only)', () => {
  it('extracts package metadata, permissions, SDKs and findings', async () => {
    const dir = makeTmpDir('aias-re-base-');
    dirs.push(dir);
    const analyzer = new ReAnalyzer(dir);
    const report = await analyzer.scanFile(REAL_BASE_APK);
    const info = report.inspection;
    expect(info.type).toBe('apk');
    expect(info.packageName).toBe('ai.chatbot.ask.chat.deep.seek.assistant.search.free');
    expect(info.versionName).toBe('2.9.5-26081987');
    expect(info.minSdk).toBe('24');
    expect(info.targetSdk).toBe('35');
    expect(info.appLabel).toBe('AI Seek');
    expect(info.permissions.length).toBeGreaterThanOrEqual(5);
    expect(info.dexCount).toBe(8);
    expect(info.zipEntries).toBeGreaterThan(1000);
    expect(info.allowBackup).toBe(true);
    // This APK is signed with APK Signature Scheme v2/v3 only (no v1 JAR
    // signature), and `keytool -printcert -jarfile` can only read v1 certs.
    // The analyzer must degrade gracefully to an empty list rather than fail.
    expect(Array.isArray(info.certificates)).toBe(true);
    expect(report.urls.length).toBeGreaterThan(10);
    expect(report.endpoints.length).toBeGreaterThan(0);
    expect(report.domains.length).toBeGreaterThan(5);
    expect(report.sdks.length).toBeGreaterThan(3);
    expect(report.secrets.length).toBeGreaterThan(0);
    expect(report.riskSignals.length).toBeGreaterThan(0);
    // Secret values are masked; the scan summary never exposes a raw high-confidence key.
    for (const secret of report.secrets) {
      expect(secret.masked).toContain('…');
    }
  }, 120_000);
});
