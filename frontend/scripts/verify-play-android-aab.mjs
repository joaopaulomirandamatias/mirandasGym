import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_PACKAGE = 'com.mirandastech.budboost';
const BILLING_PERMISSION = 'com.android.vending.BILLING';
const UPDATE_PERMISSION = 'android.permission.REQUEST_INSTALL_PACKAGES';
const BILLING_METADATA = 'com.google.android.play.billingclient.version';
const PLAY_MIN_TARGET_SDK = 36;
const PLAY_MAX_VERSION_CODE = 2_100_000_000;
const MANIFEST_ENTRY = /^([a-zA-Z][a-zA-Z0-9_]*)\/manifest\/AndroidManifest\.xml$/;
const NATIVE_ENTRY = /^[a-zA-Z][a-zA-Z0-9_]*\/lib\/([a-z0-9_-]+)\/[a-zA-Z0-9_.+-]+\.so$/;
const ELF64_MACHINE = { 'arm64-v8a': 183, x86_64: 62 };
const ELF32_ABIS = new Set(['armeabi-v7a', 'x86']);
const ELF_MAGIC = 0x7f454c46;
const ELF64_HEADER_BYTES = 64;
const ELF64_SEGMENT_BYTES = 56;
const PT_LOAD = 1;
const PAGE_BYTES = 16_384n;

function runCommand(program, args, description, binary = false) {
  const result = spawnSync(program, args, {
    encoding: binary ? null : 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    maxBuffer: binary ? 256 * 1024 * 1024 : 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new Error(description);
  return result.stdout;
}

function permissionXpath(permission) {
  return `/manifest/*[starts-with(name(), "uses-permission") and @android:name="${permission}"]/@android:name`;
}

function verifyManifest(bundletool, modules) {
  const query = (xpath, module = 'base') => bundletool(
    ['dump', 'manifest', `--module=${module}`, `--xpath=${xpath}`],
    'Não foi possível consultar o manifesto do AAB.',
  ).trim();
  if (query('/manifest/@package') !== APP_PACKAGE) {
    throw new Error('O AAB precisa usar o identificador do BudBoost para a Play Store.');
  }
  const targetSdkValue = query('/manifest/uses-sdk/@android:targetSdkVersion');
  const targetSdk = Number(targetSdkValue);
  if (!/^\d+$/.test(targetSdkValue) || !Number.isSafeInteger(targetSdk) || targetSdk < PLAY_MIN_TARGET_SDK) {
    throw new Error(`O AAB da Play Store precisa ter como alvo a API ${PLAY_MIN_TARGET_SDK} do Android ou superior.`);
  }
  const versionCodeValue = query('/manifest/@android:versionCode');
  const versionCode = Number(versionCodeValue);
  if (!/^[1-9]\d*$/.test(versionCodeValue) || versionCode > PLAY_MAX_VERSION_CODE) {
    throw new Error(`O versionCode do AAB da Play Store precisa estar entre 1 e ${PLAY_MAX_VERSION_CODE}.`);
  }
  const billingVersion = query(`/manifest/application/meta-data[@android:name="${BILLING_METADATA}"]/@android:value`);
  if (query(`/manifest/uses-permission[@android:name="${BILLING_PERMISSION}" and not(@android:maxSdkVersion)]/@android:name`) !== BILLING_PERMISSION ||
      !/^[1-9]\d*\.\d+\.\d+$/.test(billingVersion)) {
    throw new Error('O AAB está sem a permissão ou a versão da biblioteca de compras do Google Play.');
  }
  for (const module of modules) {
    if (query('/manifest[application[@android:debuggable and @android:debuggable!="false"]]/@package', module)) {
      throw new Error('O AAB da Play Store precisa estar com a depuração desativada.');
    }
    if (query(permissionXpath(UPDATE_PERMISSION), module)) {
      throw new Error('O AAB da Play Store solicita permissão para instalar APKs.');
    }
  }
  return { targetSdk, versionCode, billingVersion };
}

function verifyBundleAlignment(output) {
  let config;
  try { config = JSON.parse(output); } catch {
    throw new Error('O Bundletool retornou uma configuração inválida.');
  }
  const libraries = config?.optimizations?.uncompressNativeLibraries;
  if (libraries?.enabled !== true || libraries.alignment !== 'PAGE_ALIGNMENT_16K') {
    throw new Error('O AAB precisa declarar alinhamento de 16 KiB para bibliotecas nativas descompactadas.');
  }
}

function verifyElf(data, abi, entry) {
  const badElf = () => new Error(`Biblioteca ELF64 inválida em ${entry}.`);
  if (!Buffer.isBuffer(data) || data.length < ELF64_HEADER_BYTES ||
      data.readUInt32BE(0) !== ELF_MAGIC || data[4] !== 2 || data[5] !== 1 || data[6] !== 1 ||
      data.readUInt16LE(16) !== 3 || data.readUInt16LE(18) !== ELF64_MACHINE[abi] ||
      data.readUInt32LE(20) !== 1 || data.readUInt16LE(52) !== ELF64_HEADER_BYTES) {
    throw badElf();
  }
  const tableOffset = data.readBigUInt64LE(32);
  const entrySize = data.readUInt16LE(54);
  const entryCount = data.readUInt16LE(56);
  const size = BigInt(data.length);
  if (entrySize !== ELF64_SEGMENT_BYTES || !entryCount || tableOffset < ELF64_HEADER_BYTES ||
      tableOffset + BigInt(entrySize * entryCount) > size) {
    throw badElf();
  }

  let loadSegments = 0;
  for (let offset = Number(tableOffset), row = 0; row < entryCount; row++, offset += entrySize) {
    if (data.readUInt32LE(offset) !== PT_LOAD) continue;
    loadSegments++;
    const fileOffset = data.readBigUInt64LE(offset + 8);
    const virtualAddress = data.readBigUInt64LE(offset + 16);
    const fileSize = data.readBigUInt64LE(offset + 32);
    const memorySize = data.readBigUInt64LE(offset + 40);
    const alignment = data.readBigUInt64LE(offset + 48);
    if (fileSize > memorySize || (fileSize > 0n && fileOffset + fileSize > size)) throw badElf();
    if (alignment < PAGE_BYTES || (alignment & (alignment - 1n)) !== 0n ||
        fileOffset % alignment !== virtualAddress % alignment) {
      throw new Error(`Segmento PT_LOAD sem alinhamento de 16 KiB em ${entry}.`);
    }
  }
  if (!loadSegments) throw badElf();
}

export function verifyPlayAndroidAab(bundleArg, jarArg, run = runCommand) {
  if (!bundleArg || !jarArg) {
    throw new Error('Uso: node scripts/verify-play-android-aab.mjs <arquivo.aab> <bundletool.jar>');
  }
  const bundle = resolve(bundleArg);
  const jar = resolve(jarArg);
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  const bundletool = (args, description) => run(java, ['-jar', jar, ...args, `--bundle=${bundle}`], description);
  bundletool(['validate'], 'O Bundletool rejeitou o AAB.');
  const entries = run('unzip', ['-Z1', bundle], 'Não foi possível listar os arquivos do AAB.').split('\n');
  const modules = new Set();
  for (const entry of entries) {
    if (!entry.endsWith('/manifest/AndroidManifest.xml')) continue;
    const module = MANIFEST_ENTRY.exec(entry)?.[1];
    if (!module || modules.has(module)) throw new Error('O AAB contém um manifesto de módulo inválido ou duplicado.');
    modules.add(module);
  }
  if (!modules.has('base')) throw new Error('O AAB está sem o manifesto do módulo base.');
  const manifest = verifyManifest(bundletool, modules);
  verifyBundleAlignment(bundletool(['dump', 'config'], 'Não foi possível ler a configuração do AAB.'));

  const libraries = entries.filter(entry => /^[^/]+\/lib\/.+\.so$/.test(entry));
  if (new Set(libraries).size !== libraries.length) throw new Error('O AAB contém uma entrada de biblioteca duplicada.');
  const libraries64 = [];
  for (const entry of libraries) {
    const match = NATIVE_ENTRY.exec(entry);
    const abi = match?.[1];
    if (Object.hasOwn(ELF64_MACHINE, abi)) libraries64.push({ entry, abi });
    else if (!ELF32_ABIS.has(abi)) throw new Error('O AAB contém uma biblioteca em um caminho ou uma ABI desconhecida.');
  }
  if (libraries.length && !libraries64.some(({ abi }) => abi === 'arm64-v8a')) {
    throw new Error('O AAB contém bibliotecas nativas, mas está sem a variante ARM64.');
  }
  for (const { entry, abi } of libraries64) {
    const elf = run('unzip', ['-p', bundle, entry], `Não foi possível ler a biblioteca nativa em ${entry}.`, true);
    verifyElf(elf, abi, entry);
  }
  return { ...manifest, libraries64: libraries64.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { targetSdk, versionCode, billingVersion, libraries64 } = verifyPlayAndroidAab(process.argv[2], process.argv[3]);
    console.log(`AAB do BudBoost validado. API-alvo ${targetSdk}, versionCode ${versionCode}.`);
    console.log(`Play Billing ${billingVersion}, ${libraries64} bibliotecas de 64 bits com alinhamento de 16 KiB.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
