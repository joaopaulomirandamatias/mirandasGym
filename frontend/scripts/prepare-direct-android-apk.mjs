import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [apkArg, toolsDir, retired] = process.argv.slice(2);
const certificateDigest = /^[0-9a-f]{64}$/;
const FIRST_ROTATION_API = 28;
const storePasswordVar = 'BUDBOOST_APK_STORE_PASSWORD';
const keyPasswordVar = 'BUDBOOST_APK_KEY_PASSWORD';

function run(program, args, message, { env, encoding = 'utf8' } = {}) {
  const result = spawnSync(program, args, {
    env: { ...process.env, LC_ALL: 'C', ...env },
    encoding,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new Error(message);
  return result.stdout;
}

function lineageSigner(apksigner, input) {
  const message = 'O APK direto precisa de uma prova de rotação válida da assinatura anterior.';
  const output = run(apksigner, ['lineage', '--in', input, '--print-certs'], message);
  const signers = [...output.matchAll(/^Signer #\d+ in lineage certificate SHA-256 digest: ([0-9a-f]{64})\s*$/gm)];
  const previous = signers.findIndex(([, fingerprint]) => fingerprint === retired);
  const final = signers.at(-1)?.[1];
  if (previous < 0 || previous >= signers.length - 1 || final === retired) throw new Error(message);
  const previousSigner = output.slice(signers[previous].index, signers[previous + 1].index);
  if (!/^Has installed data capability\s*:\s*true$/m.test(previousSigner) ||
      !/^Has rollback capability\s*:\s*false$/m.test(previousSigner)) {
    throw new Error('A rotação precisa preservar dados instalados e bloquear o retorno à chave anterior.');
  }
  return final;
}

function verifyApk(apksigner, apk, minSdk) {
  const message = 'A assinatura do APK direto não passou na verificação para os níveis de API suportados.';
  const verify = flags => run(apksigner, ['verify', '--print-certs', ...flags, apk], message);
  const expectedSigner = lineageSigner(apksigner, apk);
  for (const flags of [[], ['--min-sdk-version', String(minSdk), '--max-sdk-version', String(minSdk)]]) {
    const output = verify(flags);
    const signers = [...output.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})\s*$/gm)];
    if (signers.some(([, fingerprint]) => fingerprint === retired)) {
      throw new Error('O certificado anterior foi bloqueado para novas distribuições Android.');
    }
    if (signers.length !== 1 || signers[0][1] !== expectedSigner) throw new Error(message);
  }
}

function androidCredentials() {
  // eas/inject_android_credentials restores this JSON before Gradle runs.
  const file = resolve('credentials.json');
  const message = 'A credencial Android injetada pelo Expo está indisponível ou inválida.';
  let key;
  try { key = JSON.parse(readFileSync(file, 'utf8'))?.android?.keystore; }
  catch { throw new Error(message); }
  if (!key || typeof key.keystorePath !== 'string' || !key.keystorePath ||
      typeof key.keyAlias !== 'string' || !key.keyAlias || typeof key.keystorePassword !== 'string' ||
      (key.keyPassword !== undefined && typeof key.keyPassword !== 'string')) throw new Error(message);
  return {
    keystore: resolve(dirname(file), key.keystorePath),
    alias: key.keyAlias,
    env: { [storePasswordVar]: key.keystorePassword, [keyPasswordVar]: key.keyPassword ?? key.keystorePassword },
  };
}

function prepare() {
  if (!apkArg || !toolsDir || !certificateDigest.test(retired ?? '')) {
    throw new Error('Informe o APK, o diretório Android Build Tools e o SHA-256 do certificado anterior.');
  }
  const apk = resolve(apkArg);
  const apksigner = join(toolsDir, 'apksigner');
  const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'keytool') : 'keytool';
  const badging = run(join(toolsDir, 'aapt'), ['dump', 'badging', apk], 'Não foi possível ler o manifesto do APK.');
  const minSdk = Number(/^sdkVersion:'(\d+)'$/m.exec(badging)?.[1]);
  if (!Number.isSafeInteger(minSdk) || minSdk < 1) throw new Error('Não foi possível identificar a API mínima do APK.');

  const lineageFile = process.env.BUDBOOST_ANDROID_APK_LINEAGE_FILE;
  if (!lineageFile) {
    verifyApk(apksigner, apk, minSdk);
    return;
  }
  if (minSdk < FIRST_ROTATION_API) {
    throw new Error('O APK suporta Android anterior à API 28. Esses aparelhos não aceitam a prova de rotação em uma atualização e a chave antiga está bloqueada.');
  }

  const expectedSigner = lineageSigner(apksigner, lineageFile);
  const { keystore, alias, env } = androidCredentials();
  const certificate = run(keytool, ['-exportcert', '-keystore', keystore, '-alias', alias, '-storepass:env', storePasswordVar],
    'Não foi possível ler o certificado da credencial injetada pelo Expo.', { env, encoding: 'buffer' });
  if (createHash('sha256').update(certificate).digest('hex') !== expectedSigner) {
    throw new Error('O certificado da credencial do Expo precisa ser o último da linhagem de rotação.');
  }

  const directory = mkdtempSync(join(dirname(apk), '.budboost-apk-'));
  try {
    const signed = join(directory, 'rotated.apk');
    // A proof signed by the previous key is enough here. No signing operation needs that key.
    run(apksigner, ['sign', '--in', apk, '--out', signed,
      '--v1-signing-enabled', 'false', '--v2-signing-enabled', 'false',
      '--v3-signing-enabled', 'true', '--v4-signing-enabled', 'false',
      '--rotation-min-sdk-version', String(FIRST_ROTATION_API), '--lineage', lineageFile,
      '--ks', keystore, '--ks-key-alias', alias, '--ks-pass', `env:${storePasswordVar}`, '--key-pass', `env:${keyPasswordVar}`],
    'Não foi possível incorporar a linhagem ao APK com a credencial injetada pelo Expo.', { env });
    verifyApk(apksigner, signed, minSdk);
    renameSync(signed, apk);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

try { prepare(); }
catch (error) {
  // Never print subprocess output, credential objects or filesystem paths.
  console.error(error?.code ? 'Não foi possível preparar o APK direto.' : error.message);
  process.exitCode = 1;
}
