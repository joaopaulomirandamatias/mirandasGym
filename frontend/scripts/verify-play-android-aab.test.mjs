import { describe, expect, it } from 'vitest';
import { verifyPlayAndroidAab } from './verify-play-android-aab.mjs';

const BASE_MANIFEST = 'base/manifest/AndroidManifest.xml';
const ARM64 = 'base/lib/arm64-v8a/libtest.so';
const X86_64 = 'base/lib/x86_64/libtest.so';
const BILLING = 'com.android.vending.BILLING';
const INSTALL = 'android.permission.REQUEST_INSTALL_PACKAGES';
const BUNDLE_CONFIG = JSON.stringify({
  optimizations: { uncompressNativeLibraries: { enabled: true, alignment: 'PAGE_ALIGNMENT_16K' } },
});

function elf({ machine = 183, alignments = [16_384n], virtualAddress = 0n } = {}) {
  const headerBytes = 64;
  const segmentBytes = 56;
  const data = Buffer.alloc(headerBytes + segmentBytes * alignments.length);
  data.writeUInt32BE(0x7f454c46, 0);
  data[4] = 2;
  data[5] = 1;
  data[6] = 1;
  data.writeUInt16LE(3, 16);
  data.writeUInt16LE(machine, 18);
  data.writeUInt32LE(1, 20);
  data.writeBigUInt64LE(BigInt(headerBytes), 32);
  data.writeUInt16LE(headerBytes, 52);
  data.writeUInt16LE(segmentBytes, 54);
  data.writeUInt16LE(alignments.length, 56);
  alignments.forEach((align, index) => {
    const offset = headerBytes + index * segmentBytes;
    data.writeUInt32LE(1, offset);
    data.writeBigUInt64LE(virtualAddress, offset + 16);
    data.writeBigUInt64LE(BigInt(data.length), offset + 32);
    data.writeBigUInt64LE(BigInt(data.length), offset + 40);
    data.writeBigUInt64LE(align, offset + 48);
  });
  return data;
}

function verify({
  appPackage = 'com.mirandastech.budboost', billingVersion = '9.1.0', billingPermission = BILLING,
  targetSdk = '36', versionCode = '66',
  debuggableModule, installerModule, config = BUNDLE_CONFIG,
  manifests = [BASE_MANIFEST], libraries = { [ARM64]: elf() }, extraEntries = [],
} = {}) {
  const run = (program, args, _description, binary) => {
    if (program === 'unzip') {
      if (args[0] === '-Z1') return [...manifests, ...Object.keys(libraries), ...extraEntries].join('\n');
      expect(args[0]).toBe('-p');
      expect(binary).toBe(true);
      return libraries[args[2]];
    }
    if (args[2] === 'validate') return '';
    if (args[3] === 'config') return config;
    expect(args[3]).toBe('manifest');
    const module = args[4].split('=')[1];
    const xpath = args[5];
    if (xpath.includes('debuggable')) return module === debuggableModule ? appPackage : '\n';
    if (xpath.includes(INSTALL)) return module === installerModule ? INSTALL : '\n';
    if (xpath.includes(BILLING)) return billingPermission;
    if (xpath.includes('billingclient.version')) return billingVersion;
    if (xpath === '--xpath=/manifest/uses-sdk/@android:targetSdkVersion') return targetSdk;
    if (xpath === '--xpath=/manifest/@android:versionCode') return versionCode;
    expect(xpath).toBe('--xpath=/manifest/@package');
    return appPackage;
  };
  return verifyPlayAndroidAab('budboost.aab', 'bundletool.jar', run);
}

describe('Play AAB release verification', () => {
  it('checks all 64-bit libraries and accepts newer billing versions', () => {
    const libraries = {
      [ARM64]: elf({ alignments: [16_384n, 65_536n] }),
      [X86_64]: elf({ machine: 62 }),
      'base/lib/armeabi-v7a/libtest.so': Buffer.alloc(0),
    };
    expect(verify({ targetSdk: '37', billingVersion: '10.2.3', libraries })).toEqual({
      targetSdk: 37, versionCode: 66, billingVersion: '10.2.3', libraries64: 2,
    });
  });

  it.each(['', '35', 'CinnamonBun', '36\n37', '999999999999999999'])('rejects the target SDK %j', (targetSdk) => {
    expect(() => verify({ targetSdk })).toThrow(/API 36/);
  });

  it.each(['', '0', '-1', '66\n67', '2100000001'])('rejects the version code %j', (versionCode) => {
    expect(() => verify({ versionCode })).toThrow(/versionCode/);
  });

  it('accepts the highest allowed version code', () => {
    expect(verify({ versionCode: '2100000000' }).versionCode).toBe(2_100_000_000);
  });

  it('rejects the wrong package and missing Play Billing declarations', () => {
    expect(() => verify({ appPackage: 'com.mirandastech.budboost.test' })).toThrow(/identificador/);
    expect(() => verify({ billingPermission: '' })).toThrow(/biblioteca de compras/);
    expect(() => verify({ billingVersion: '@string/unspecified' })).toThrow(/biblioteca de compras/);
  });

  it('rejects debugging and side-loading permission in any compiled manifest', () => {
    const manifests = [BASE_MANIFEST, 'samples/manifest/AndroidManifest.xml'];
    expect(() => verify({ manifests, debuggableModule: 'base' })).toThrow(/depuração/);
    expect(() => verify({ manifests, installerModule: 'samples' })).toThrow(/instalar APKs/);
  });

  it('requires the 16 KiB setting in the expected Bundletool configuration', () => {
    expect(() => verify({ config: '{"alignment":"PAGE_ALIGNMENT_16K"}' })).toThrow(/alinhamento/);
    expect(() => verify({ config: BUNDLE_CONFIG.replace('16K', '4K') })).toThrow(/alinhamento/);
  });

  it('requires ARM64 when the bundle contains native code', () => {
    expect(() => verify({ libraries: { [X86_64]: elf({ machine: 62 }) } })).toThrow(/sem a variante ARM64/);
    expect(() => verify({ libraries: { 'base/lib/surprise/libtest.so': elf() } })).toThrow(/ABI desconhecida/);
  });

  it('rejects ambiguous manifest and library entries', () => {
    expect(() => verify({ extraEntries: ['other-feature/manifest/AndroidManifest.xml'] })).toThrow(/manifesto de módulo/);
    expect(() => verify({ extraEntries: [BASE_MANIFEST] })).toThrow(/manifesto de módulo/);
    expect(() => verify({ extraEntries: [ARM64] })).toThrow(/biblioteca duplicada/);
  });

  it('rejects a misaligned segment anywhere in a library or an invalid ELF header', () => {
    expect(() => verify({ libraries: { [ARM64]: elf({ alignments: [16_384n, 4_096n] }) } })).toThrow(/PT_LOAD/);
    expect(() => verify({ libraries: { [ARM64]: elf({ virtualAddress: 4_096n }) } })).toThrow(/PT_LOAD/);
    expect(() => verify({ libraries: { [ARM64]: elf({ machine: 62 }) } })).toThrow(/ELF64 inválida/);
    expect(() => verify({ libraries: { [ARM64]: elf().subarray(0, 70) } })).toThrow(/ELF64 inválida/);
  });
});
