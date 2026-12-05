/* A reusable prescription is a snapshot of an exercise plan from the trainer's own account. */
import { randomBytes } from 'node:crypto';
import { OpError, routineCopy } from './ops.js';

const idOk = v => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v)) || (Number.isInteger(v) && v >= 0);
const text = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, n) : '';
const str = v => text(v, 100) || undefined;
const num = v => {
  const n = typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};
const bool = v => typeof v === 'boolean' ? v : undefined;
const pick = (source, keys, clean) => Object.fromEntries(keys.flatMap(key => {
  const val = clean(source?.[key]);
  return val === undefined ? [] : [[key, val]];
}));
const listOf = (v, clean, max = 40) => Array.isArray(v) ? v.slice(0, max).map(clean).filter(x => x !== undefined && x !== null) : [];
const when = (key, value) => value.length ? { [key]: value } : {};

const SLOT_NUMBERS = ['sets', 'reps', 'repsMin', 'repsMax', 'setsMax', 'sec', 'min', 'm', 'incline', 'level', 'restSec', 'restMin',
  'warmupSets', 'warmupRestSec', 'sideRestSec', 'nextRestSec', 'sgRest', 'deloadFactor'];
const SLOT_WORDS = ['mode', 'prog', 'dbLoad', 'sg', 'sgName', 'warmup'];
const SLOT_FLAGS = ['bodyweight', 'side', 'backoff', 'restOff', 'warmupRestOff', 'sideRestOff', 'nextRestOff', 'lastToFailure'];

function cleanSlot(e, customIds) {
  if (!idOk(e?.id)) throw new OpError(400, 'bad-op', 'every exercise needs an id');
  const pyramid = listOf(e.pyramid, v => num(v) ?? (v === 'max' ? v : undefined), 10);
  const slot = {
    id: customIds.get(String(e.id)) || e.id,
    ...pick(e, SLOT_NUMBERS, num), ...pick(e, SLOT_WORDS, str), ...pick(e, SLOT_FLAGS, bool),
    ...when('pyramid', pyramid),
    ...when('subs', listOf(e.subs, v => idOk(v) && !customIds.has(String(v)) ? v : undefined, 12)),
  };
  if (pyramid.length && Array.isArray(e.pyramidRest)) slot.pyramidRest = pyramid.map((_, i) => num(e.pyramidRest[i]) ?? 0);
  if (typeof e.tempo === 'string') Object.assign(slot, pick(e, ['tempo'], str));
  if (e.sgCircuit?.mode) slot.sgCircuit = {
    ...pick(e.sgCircuit, ['mode', 'program'], str),
    ...pick(e.sgCircuit, ['rounds', 'gap', 'cap', 'every', 'count', 'work', 'rest'], num),
  };
  if (e.intensifier?.type) slot.intensifier = {
    ...pick(e.intensifier, ['type', 'on'], str),
    ...pick(e.intensifier, ['count', 'pct', 'totalReps', 'restSec', 'size'], num),
  };
  const warmupRows = listOf(e.warmupRows, w => {
    const r = num(w?.r), wp = num(w?.wp);
    if (r === undefined) return null;
    if (w.wb === true) return { wb: true, r };
    return wp !== undefined ? { wp, r } : null;
  }, 5);
  return { ...slot, ...when('warmupRows', warmupRows) };
}

function cleanCustom(c, id) {
  return {
    id, custom: true,
    ...pick(c, ['n', 'name', 'bp', 'eq', 'tg', 'equip'], str),
    ...pick(c, ['mv'], num),
    ...when('primaries', listOf(c.primaries, str, 12)),
    ...when('secondaries', listOf(c.secondaries, str, 12)),
    ...when('muscles', listOf(c.muscles, str, 12)),
    ...when('muscleGroups', listOf(c.muscleGroups, str, 24)),
  };
}

export function templateFromRoutine(src, ownCustom, name, folder) {
  if (!Array.isArray(src?.ex) || !src.ex.length || src.ex.length > 80) {
    throw new OpError(400, 'bad-op', 'a model requires 1 to 80 exercises');
  }
  const ids = new Set(src.ex.map(e => String(e?.id)));
  const customIds = new Map();
  const customEx = [];
  for (const c of Array.isArray(ownCustom) ? ownCustom : []) {
    if (!idOk(c?.id) || !ids.has(String(c.id)) || customIds.has(String(c.id))) continue;
    const mappedId = 'c_tm_' + randomBytes(8).toString('hex');
    customIds.set(String(c.id), mappedId);
    customEx.push(cleanCustom(c, mappedId));
  }
  const routine = routineCopy({
    name, ...pick(src, ['emoji', 'prog'], str), ...pick(src, ['excludeFromProgression'], bool),
    ex: src.ex.map(e => cleanSlot(e, customIds)),
  });
  return { name: routine.name, folder, routine, customEx };
}

export function publicTemplate({ id, name, folder, revision, createdAt, updatedAt, routine, customEx }) {
  return { id, name, folder, revision, createdAt, updatedAt, routine, customEx };
}
