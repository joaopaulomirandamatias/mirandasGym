import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAccountDeletions, validAccountUid } from './account-deletions.js';
import { syncDir } from './durable.js';

class RestoreError extends Error {}
const ref = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const volumeLabel = value => typeof value === 'string' && value.length <= 128 && !!value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const mac = (key, text) => crypto.createHmac('sha256', key).update(text).digest('hex');

function utc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new RestoreError('Use an ISO date and time in UTC with Z.');
  }
  const canonical = new Date(value).toISOString();
  if (canonical.slice(0, 19) !== value.slice(0, 19)) throw new RestoreError('Invalid UTC date.');
  return canonical;
}

function context({ dataDir, backupId, backupAt, volumeName }, env) {
  if (!ref(backupId)) throw new RestoreError('A backup ID is required.');
  const volume = volumeName ?? env.RAILWAY_VOLUME_NAME;
  if (!volumeLabel(volume) || (env.RAILWAY_VOLUME_NAME && volume !== env.RAILWAY_VOLUME_NAME)) {
    throw new RestoreError('Specify the volume name and match the Railway environment when present.');
  }
  if (!dataDir) throw new RestoreError('Specify the data directory of the stopped volume.');
  const dir = fs.realpathSync(dataDir);
  if (!fs.statSync(dir).isDirectory() || dir === path.parse(dir).root ||
      (env.RAILWAY_VOLUME_MOUNT_PATH && fs.realpathSync(env.RAILWAY_VOLUME_MOUNT_PATH) !== dir)) {
    throw new RestoreError('The data directory does not match the volume.');
  }
  return { dir, backupId, backupAt: utc(backupAt), volume };
}

function outside(dir, file) {
  const relative = path.relative(dir, file);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new RestoreError('Keep the checkpoint outside the volume data directory.');
  }
  return file;
}

function readFile(file) {
  if (!fs.lstatSync(file).isFile()) throw new RestoreError('Restore inputs must be regular files.');
  return fs.readFileSync(file, 'utf8');
}

function jsonFile(file) {
  const text = readFile(file);
  try { return JSON.parse(text); }
  catch { throw new RestoreError('Invalid JSON in a restore input.'); }
}

function accountsOf(file) {
  const db = jsonFile(file);
  if (!Array.isArray(db?.users) || !db.users.every(user => validAccountUid(user?.id)) ||
      ['creds', 'subs', 'invites'].some(key => Object.hasOwn(db, key) && !Array.isArray(db[key]))) {
    throw new RestoreError('Both account databases must be readable and valid.');
  }
  const ids = new Set(db.users.map(user => user.id));
  if (ids.size !== db.users.length) throw new RestoreError('An account database contains duplicate IDs.');
  return ids;
}

function checkJournalPath(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!stat.isFile() || stat.nlink !== 1) throw new RestoreError('The deletion journal and its temporary path must each be a regular file with one link.');
}

function loadVolume(dir) {
  const secret = readFile(path.join(dir, 'secret')).trim();
  if (secret.length < 32) throw new RestoreError('The volume does not have a valid signing secret.');
  const journalPath = path.join(dir, 'account-deletions.json');
  checkJournalPath(journalPath);
  const deletions = createAccountDeletions(journalPath);
  const derive = kind => crypto.createHmac('sha256', secret).update('budboost:account-restore:v1:' + kind).digest();
  const accountKey = derive('account-key');
  const checkpointKey = derive('checkpoint-key');
  const hashAccount = uid => mac(accountKey, uid);
  const sign = data => mac(checkpointKey, JSON.stringify(data));
  return { primary: accountsOf(path.join(dir, 'db.json')), mirror: accountsOf(path.join(dir, 'db.json.bak')),
    deletions, journalPath, hashAccount, sign };
}

function writeCheckpoint(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, JSON.stringify(data) + '\n');
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.unlinkSync(file); } catch { /* An incomplete checkpoint fails validation. */ }
    throw error;
  } finally { fs.closeSync(fd); }
  syncDir(path.dirname(file));
}

/** Capture from the stopped, authoritative volume, after the backup being considered. */
export function captureAccountRestore(options, { env = process.env, now = Date.now } = {}) {
  const { dir, backupId, backupAt, volume } = context(options, env);
  if (!options.output) throw new RestoreError('Specify a new checkpoint output file.');
  const output = outside(dir, path.join(fs.realpathSync(path.dirname(options.output)), path.basename(options.output)));
  const capturedAt = utc(new Date(now()).toISOString());
  if (backupAt >= capturedAt) throw new RestoreError('The backup must predate the checkpoint.');
  const { primary, mirror, deletions, hashAccount, sign } = loadVolume(dir);
  for (const uid of deletions.list()) { primary.delete(uid); mirror.delete(uid); }
  if (primary.size !== mirror.size || [...primary].some(uid => !mirror.has(uid))) {
    throw new RestoreError('The source account databases disagree.');
  }
  const data = { version: 1, backupId, backupAt, capturedAt, sourceVolume: volume, active: [...primary].map(hashAccount).sort() };
  writeCheckpoint(output, { ...data, signature: sign(data) });
  return { ready: true, activeAccounts: primary.size };
}

function verifyCheckpoint(file, backup, sign) {
  const value = jsonFile(file);
  const { version, backupId, backupAt, capturedAt, sourceVolume, active, signature } = value ?? {};
  if (!value || Object.keys(value).length !== 7 || version !== 1 || !ref(backupId) || !volumeLabel(sourceVolume) ||
      !Array.isArray(active) || !active.every((entry, index) => hash(entry) && (!index || entry > active[index - 1])) ||
      !hash(signature) || utc(backupAt) !== backupAt || utc(capturedAt) !== capturedAt || backupAt >= capturedAt) {
    throw new RestoreError('Invalid checkpoint.');
  }
  const data = { version, backupId, backupAt, capturedAt, sourceVolume, active };
  if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(data), 'hex'))) {
    throw new RestoreError('The checkpoint does not authenticate for this volume.');
  }
  if (backupId !== backup.backupId || backupAt !== backup.backupAt || sourceVolume === backup.volume) {
    throw new RestoreError('The checkpoint requires this backup and a different destination volume.');
  }
  return new Set(active);
}

/** Inspect or enqueue exclusions while the restored volume is still offline. */
export function reconcileAccountRestore(options, { env = process.env, prepare = false } = {}) {
  const target = context(options, env);
  if (!options.checkpoint) throw new RestoreError('Specify the checkpoint from the authoritative volume.');
  const file = outside(target.dir, fs.realpathSync(options.checkpoint));
  const { primary, mirror, deletions, journalPath, hashAccount, sign } = loadVolume(target.dir);
  const active = verifyCheckpoint(file, target, sign);
  const pending = new Set(deletions.list());
  const restored = new Set([...primary, ...mirror]);
  const visible = new Set([...primary].filter(uid => !pending.has(uid)).map(hashAccount));
  const missingAccounts = [...active].filter(id => !visible.has(id)).length;
  const additional = [...restored].filter(uid => !pending.has(uid) && !active.has(hashAccount(uid)));
  if (prepare && missingAccounts === 0 && additional.length) {
    checkJournalPath(journalPath + '.tmp');
    deletions.addMany(additional);
  }
  return { ready: missingAccounts === 0, activeAccounts: active.size, restoredAccounts: restored.size,
    missingAccounts, pendingDeletions: pending.size, additionalDeletions: additional.length };
}

export function runAccountRestoreCli(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const [mode, ...args] = argv;
    if (!['capture', 'inspect', 'prepare'].includes(mode)) throw new RestoreError('Choose capture, inspect or prepare.');
    const options = Object.fromEntries(['data-dir', 'backup-id', 'backup-at', 'volume-name', mode === 'capture' ? 'output' : 'checkpoint']
      .map(key => [key, { type: 'string' }]));
    let values;
    try {
      const parsed = parseArgs({ args, options, tokens: true });
      if (new Set(parsed.tokens.map(token => token.name)).size !== parsed.tokens.length) throw new Error();
      values = parsed.values;
    } catch { throw new RestoreError('Invalid or repeated account restore options.'); }
    const input = { dataDir: values['data-dir'], volumeName: values['volume-name'], backupId: values['backup-id'], backupAt: values['backup-at'],
      output: values.output, checkpoint: values.checkpoint };
    const report = mode === 'capture' ? captureAccountRestore(input, { env }) : reconcileAccountRestore(input, { env, prepare: mode === 'prepare' });
    stdout.write(JSON.stringify(report) + '\n');
    return report.ready ? 0 : 1;
  } catch (error) {
    stdout.write('{"ready":false}\n');
    stderr.write((error instanceof RestoreError ? error.message : 'Could not read or write the account restore inputs.') + '\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runAccountRestoreCli(process.argv.slice(2));
