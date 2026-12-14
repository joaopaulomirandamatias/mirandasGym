import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const fault = process.env.ACCOUNT_DELETE_TEST_FAULT;
const uid = process.env.ACCOUNT_DELETE_TEST_UID;
const data = process.env.DATA_DIR;
const journal = path.join(data, 'account-deletions.json');
const db = path.join(data, 'db.json');
const state = path.join(data, `state-${uid}.json`);
const rename = fs.renameSync;
const unlink = fs.unlinkSync;
const fsync = fs.fsyncSync;

function recordsIntent(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).pending.includes(uid); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

let committed = recordsIntent(journal);
let failedIntent = false;
let stopAfterSync = false;
const diskError = () => Object.assign(new Error('Fixture simulated I/O failure'), { code: 'EIO' });

fs.renameSync = (source, target) => {
  const writesIntent = target === journal && recordsIntent(source);
  if (writesIntent && fault === 'intent-once' && !failedIntent) {
    failedIntent = true;
    throw diskError();
  }
  if (committed && ((fault === 'db' && target === db) || (fault === 'backup-and-state' && target === db + '.bak'))) {
    throw diskError();
  }
  rename(source, target);
  if (writesIntent && !committed) {
    committed = true;
    stopAfterSync = fault === 'crash-after-intent';
  }
};

fs.fsyncSync = fd => {
  fsync(fd);
  // atomicWrite syncs the destination directory immediately after renaming the journal.
  if (stopAfterSync) process.kill(process.pid, 'SIGKILL');
};

fs.unlinkSync = target => {
  if (committed && target === state && ['state', 'backup-and-state'].includes(fault)) throw diskError();
  unlink(target);
};

syncBuiltinESMExports();
