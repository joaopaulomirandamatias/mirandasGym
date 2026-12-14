/* The trainer dashboard, the gym lead's view, a trainer's writes and the member's inbox and Undo
 * (docs/TRAINERS.md). Built on routes.js: same guard, budgets, permissions and sharing log.
 *
 *   trainer   GET  /api/trainer/members      the list: last workout, streak, this week, flags
 *             GET  /api/trainer/member       one member, only the categories they shared
 *             GET  /api/trainer/member/photo one progress photo, only with the photos category shared
 *             POST /api/trainer/ops          a change: applied where "Change directly", a suggestion where "Suggest"
 *             POST /api/trainer/suggestion/withdraw close one's own pending suggestion
 *             POST /api/trainer/assign       one of the trainer's routines to one or many members
 *             POST /api/trainer/comment      a note on a workout, into the member's inbox
 *             POST /api/trainer/leave-gym    stop working at a gym (members get the private offer)
 *   lead      GET  /api/gym                  the gym: its trainers, its members, who shares what
 *             POST /api/gym/code             a join code for the gym (GY-…)
 *             POST /api/gym/staff            add or remove a trainer of the gym
 *   member    GET  /api/sharing/inbox        suggestions, comments, notices, offers, and what trainers changed
 *             POST /api/sharing/inbox/answer take or leave a suggestion or an offer, dismiss a notice
 *             POST /api/sharing/inbox/seen   mark as seen
 *             POST /api/sharing/undo         undo one change a trainer made
 *             GET  /api/sharing/preview      exactly what one connection sees of me
 *
 * Reads are projections (projections.js), writes are whitelisted ops (ops.js) written through the
 * server's own sync path (`state.write`, the stamps of PUT /api/data). Every check is permissions.js,
 * read fresh on each request, and a member nobody may see answers 404, never 403. */
import { OrgError } from './org-store.js';
import { CATEGORY_IDS, cleanScopes, rank } from './scopes.js';
import { summarize, project, customNames, progressPhotos, weeklyReviewOf } from './projections.js';
import { cleanOps, applyOps, restoreTrainerChange, fingerprintOf, OpError, OP_CATEGORY, customCopy, routineCopy, validateWeekExpectations } from './ops.js';
import { originFor } from '../origin.js';
import { validProgressDay, validProgressZone } from '../coach/core/progress-periods.js';
import { dayIn } from '../integrations/calendar.js';
import { publicTemplate, templateFromRoutine } from './templates.js';

const DAY = 86400000;
const isISO = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
const UNDO_DAYS = 30;

export function dashboardRoutes({ json, readBody, userById, audit, org, perms, log, budgets, notify, nutrition, state, origin, helpers, media = null }) {
  const { guard, nameOf, person, gymCard, pausedWhy, consentBody, text, idOf, sessionCurrent } = helpers;
  const nowMs = () => Date.now();

  // Keep the viewer's day as the fallback for older profiles without a saved time zone.
  const todayOf = (req, at) => {
    const q = new URL(req.url, 'http://x').searchParams.get('today');
    const server = new Date(at).toISOString().slice(0, 10);
    return validProgressDay(q) && Math.abs(Date.parse(q) - Date.parse(server)) <= 1.5 * DAY ? q : server;
  };
  const memberToday = (S, levels, fallback, at) => {
    if (levels.metrics === 'off') return fallback;
    const zone = [S?.reminder?.tz, S?.checkinReminder?.tz].find(validProgressZone);
    return zone ? dayIn(at, zone) : fallback;
  };
  function memberSummary(S, levels, fallback, at, opts = {}) {
    const today = memberToday(S, levels, fallback, at);
    const summary = summarize(S, levels, { ...opts, today });
    if (today !== fallback) summary.today = today;
    return summary;
  }
  const query = req => new URL(req.url, 'http://x').searchParams;
  const actorOf = (user, viaGrant) => ({ kind: org.grant(viaGrant)?.kind === 'lead' ? 'lead' : 'trainer', id: user.id, name: user.name });
  const label = user => ({ kind: 'trainer', id: user.id, name: user.name });

  /** What `actor` may see of a member per category, and through which grant: read fresh. */
  function access(actor, memberId) {
    const levels = {}, via = {};
    for (const c of CATEGORY_IDS) {
      const r = perms.can(actor, 'view', { memberId }, c);
      levels[c] = r.ok ? r.level : 'off';
      if (r.ok) via[c] = r.via;
    }
    return { levels, via, any: Object.values(levels).some(l => l !== 'off') };
  }
  function sharesActivity(item, levels) {
    const categories = item.cats ?? [];
    return Array.isArray(categories) && categories.every(cat => rank(levels[cat]) > 0) &&
      Array.isArray(item.summary) && item.summary.length > 0 &&
      item.summary.every(row => rank(levels[OP_CATEGORY[row?.kind]]) > 0);
  }
  const trainerSuggestions = (inbox, trainerId, levels) => inbox.filter(i => i.kind === 'suggest' &&
    i.from?.id === trainerId && sharesActivity(i, levels));
  function mayWithdrawSuggestion(item, trainer, memberId, levels) {
    if (item?.kind !== 'suggest' || item.from?.id !== trainer.id || !item.cats?.length || !sharesActivity(item, levels)) return false;
    const g = org.grant(item.grantId);
    return g?.memberId === memberId && org.activeTrainerGrant(trainer.id, g) && item.cats.every(cat =>
      perms.can(trainer, 'suggest', { memberId }, cat).ok &&
      (!item.exactGrant || rank(g.scopes?.[cat]) >= rank('suggest')));
  }
  const pendingCount = items => items.filter(i => i.status === 'open').length;
  const lookedAt = (memberId, actor, cats) => { for (const c of cats) { try { log.noteAccess(memberId, actor, c); } catch (e) { console.error('share log', e.message); } } };
  const prNames = (S, sum) => {
    const ids = sum.flags.find(f => f.kind === 'pr')?.ex || [];
    return ids.length ? customNames(S, ids) : [];
  };

  /** Applies ops to a member's profile (the sync path) and keeps the Undo material. */
  function applyFor(member, ops, by, { accepted = false, grantId = null } = {}) {
    // A first shared routine can initialize a new student's profile. Editing an existing
    // workout or changing a schedule by itself still requires a synced document.
    const allowEmpty = ops.some(o => o.op === 'routine.put')
      && ops.every(o => ['routine.put', 'custom.put', 'week.add'].includes(o.op));
    const recs = state.write(member.id, (S, t) => {
      const r = applyOps(S, ops, { by, t });
      return { recs: r, fp: fingerprintOf(S, r.flatMap(x => x.touched)) };
    }, { allowEmpty });
    const cats = [...new Set(recs.recs.map(r => r.cat))];
    const undo = log.addUndo(member.id, {
      by, grantId, accepted, cats, summary: recs.recs.map(r => r.summary),
      inverse: recs.recs.flatMap(r => r.inverse), touched: recs.recs.flatMap(r => r.touched), fp: recs.fp
    });
    log.append(member.id, { ev: accepted ? 'suggest.accept' : 'trainer.change', actor: accepted ? { kind: 'self', id: member.id, name: member.name } : by,
      ...(accepted ? { peer: by } : {}), cat: cats[0], msg: summaryLine(recs.recs.map(r => r.summary)), undoId: undo.id });
    return { undo, recs: recs.recs };
  }
  // A short English line for the log export; the app renders its own from `summary`.
  const summaryLine = sums => sums.map(s => `${s.kind}${s.name ? ' ' + s.name : ''}${s.d ? ' ' + s.d : ''}`).join(', ').slice(0, 200);

  /** A suggestion: what it would do, worked out on a copy (so it is checked now, not at accept). */
  function suggest(member, ops, by, grantId, message, exactGrant = false) {
    const S = state.read(member.id) || {};
    const preview = applyOps(JSON.parse(JSON.stringify(S)), ops, { by, t: nowMs() }).map(r => r.summary);
    const item = log.addInbox(member.id, { kind: 'suggest', from: by, grantId, ops, summary: preview, cats: [...new Set(ops.map(o => OP_CATEGORY[o.op]))],
      ...(message ? { message } : {}), ...(exactGrant ? { exactGrant: true } : {}) });
    log.append(member.id, { ev: 'suggest.new', actor: by, cat: item.cats[0], msg: summaryLine(preview) });
    notify.push(member.id, 'suggest', [by.name]);
    return item;
  }

  // Splits ops by what the actor may do with each one's category, for this member.
  function triage(user, memberId, ops) {
    const apply = [], sugg = [], refused = [];
    let via = null, status = 404;
    for (const o of ops) {
      const cat = OP_CATEGORY[o.op];
      const a = perms.can(user, 'apply', { memberId }, cat);
      if (a.ok) { apply.push(o); via = via || a.via; continue; }
      const s = perms.can(user, 'suggest', { memberId }, cat);
      if (s.ok) { sugg.push(o); via = via || s.via; continue; }
      refused.push(o);
      if (a.status === 403) status = 403;
    }
    return { apply, sugg, refused, via, status };
  }
  // No access: 404 to a stranger (a trainer cannot probe who is on the server), but 403 to someone
  // who was connected and is not any more, who knows the member exists and should hear that it ended.
  const refuse = (res, user, memberId) => {
    const was = !!memberId && org.get().grants.some(g => g.memberId === memberId && ((g.kind === 'trainer' && g.granteeId === user.id) || (g.kind === 'lead' && org.staffOf(g.granteeId, user.id, 'lead'))));
    return was ? json(res, 403, { error: 'they do not share that with you any more', code: 'not-shared' })
      : json(res, 404, { error: 'no such member', code: 'not-found' });
  };
  const opFail = (res, e) => {
    if (!(e instanceof OpError || e instanceof OrgError)) return false;
    const workoutConflict = e.code === 'workout-daily-limit' || e.code === 'workout-date-invalid';
    json(res, e.status, { error: e.message, code: e.code, ...(workoutConflict ? { conflicts: e.extra?.conflicts } : {}) });
    return true;
  };
  function allowTrainerTools(user, res, code = 'no-template') {
    const roles = org.rolesOf(user.id);
    if (roles.freeTrainer || roles.staff.some(s => s.role === 'trainer' && org.activeGym(s.gymId))) return true;
    json(res, 404, { error: 'this trainer tool is unavailable', code });
    return false;
  }
  const ownRoutine = (own, id) => id == null || !Array.isArray(own?.routines) ? null : own.routines.find(r => r?.id != null && String(r.id) === String(id));
  function templateMetadata(body) {
    const name = text(body?.name, 80);
    if (!name) throw new OrgError(400, 'template-name', 'a template needs a name');
    return { name, folder: text(body?.folder, 40) };
  }
  function className(value) {
    const name = text(value, 80);
    if (!name) throw new OrgError(400, 'class-name', 'a class needs a name');
    return name;
  }
  function activeClassGrants(uid) {
    return new Map(org.get().grants.filter(g => {
      if (!org.activeTrainerGrant(uid, g)) return false;
      const member = userById(g.memberId);
      return !!member && !member.disabled;
    }).map(g => [g.id, g]));
  }
  const classMetadata = (row, activeGrants) => ({ id: row.id, name: row.name, revision: row.revision, memberCount: row.grantIds.filter(id => activeGrants.has(id)).length });
  const classMember = g => ({ grantId: g.id, member: person(g.memberId), gym: g.gymId ? org.gym(g.gymId)?.name || '' : null });
  function classScope(user, g, category) {
    const level = g.scopes?.[category];
    return rank(level) && perms.can(user, 'view', { memberId: g.memberId }, category).ok ? level : 'off';
  }

  return {
    /* ---------- the trainer ---------- */
    'GET /api/trainer/members': guard('trainer.list', async (req, res, user) => {
      const at = nowMs();
      const today = todayOf(req, at);
      const inactiveDays = Math.max(2, Math.min(60, Number(query(req).get('inactive')) || 7));
      const mine = org.get().grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status === 'active');
      const members = [];
      for (const g of mine) {
        const m = userById(g.memberId);
        if (!m || m.disabled) continue;
        const paused = pausedWhy(g);
        const levels = {};
        for (const c of CATEGORY_IDS) { const r = perms.can(user, 'view', { memberId: m.id }, c); levels[c] = r.ok && r.via === g.id ? r.level : 'off'; }
        const S = paused ? null : state.read(m.id);
        const pending = pendingCount(trainerSuggestions(log.inbox(m.id), user.id, levels));
        const sum = memberSummary(S, levels, today, at, { inactiveDays, pending });
        if (!paused && levels.metrics !== 'off') lookedAt(m.id, { kind: 'trainer', id: user.id, name: user.name }, ['metrics']);
        members.push({ grantId: g.id, member: person(m.id), gym: g.gymId ? { id: g.gymId, name: org.gym(g.gymId)?.name || '' } : null,
          levels, paused, since: g.created, summary: sum, exNames: S ? prNames(S, sum) : [] });
      }
      const requests = org.get().grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status === 'pending' && userById(g.memberId) && !userById(g.memberId).disabled).length;
      const roles = org.rolesOf(user.id);
      json(res, 200, { today, members, requests,
        leads: roles.staff.filter(s => s.role === 'lead').map(s => ({ id: s.gymId, name: org.gym(s.gymId)?.name || '' })) });
    }),

    'GET /api/trainer/member': guard('trainer.detail', async (req, res, user) => {
      const q = query(req);
      const member = userById(idOf(q.get('id')));
      let acc = member ? access(user, member.id) : null;
      if (!member || member.disabled) return json(res, 404, { error: 'no such member', code: 'not-found' });
      if (!acc.any) return refuse(res, user, member.id);
      const at = nowMs();
      const before = isISO(q.get('before')) ? q.get('before') : null;
      let nut = null;
      if (acc.levels.nutrition !== 'off' && nutrition) {
        const status = nutrition.status(member.id);
        if (status === 'ok') {
          const summary = await nutrition.getSummary(member.id);
          if (!sessionCurrent(req, res, user)) return;
          acc = access(user, member.id);
          if (!acc.any) return refuse(res, user, member.id);
          if (acc.levels.nutrition !== 'off') nut = { status, summary };
        } else nut = { status };
      }
      const S = state.read(member.id);
      const today = memberToday(S, acc.levels, todayOf(req, at), at);
      const proj = project(S, acc.levels, { today, before, limit: Number(q.get('limit')) || 20, nutrition: nut });
      // Each activity entry can describe several categories covered by the member's current sharing.
      const inbox = log.inbox(member.id);
      const comments = acc.levels.workouts !== 'off' ? inbox.filter(i => i.kind === 'comment' && i.from?.id === user.id)
        .map(i => ({ id: i.id, workoutId: i.workoutId, text: i.text, at: i.at, seen: !!i.seen })) : [];
      const suggestionRows = trainerSuggestions(inbox, user.id, acc.levels);
      const suggestions = suggestionRows.slice(-20)
        .map(i => ({ id: i.id, at: i.at, status: i.status, summary: i.summary, cats: i.cats,
          ...(i.status === 'open' && mayWithdrawSuggestion(i, user, member.id, acc.levels) ? { canWithdraw: true } : {}) }));
      const changes = log.undos(member.id).filter(u => u.by?.id === user.id && !u.accepted && sharesActivity(u, acc.levels)).slice(-20)
        .map(u => ({ id: u.id, at: u.at, summary: u.summary, undoneAt: u.undoneAt || null }));
      const grants = org.get().grants.filter(g => g.memberId === member.id && g.status === 'active'
        && ((g.kind === 'trainer' && g.granteeId === user.id) || (g.kind === 'lead' && org.staffOf(g.granteeId, user.id, 'lead'))))
        .map(g => ({ id: g.id, kind: g.kind, gym: g.gymId ? { id: g.gymId, name: org.gym(g.gymId)?.name || '' } : null, since: g.created, paused: pausedWhy(g) }));
      // Each category shown once in the member's log for today, by whoever's grant let it through.
      const shown = proj.shared.filter(c => c !== 'nutrition' || nut);
      for (const c of shown) lookedAt(member.id, actorOf(user, acc.via[c]), [c]);
      const may = Object.fromEntries(CATEGORY_IDS.map(c => [c, acc.levels[c]]));
      json(res, 200, { member: person(member.id), today, levels: may, grants, ...proj, comments, suggestions, changes,
        pending: pendingCount(suggestionRows) });
    }),

    // One progress photo of a member: the grant is read again for this very file, the file has to be
    // one the photos category covers (projections.js progressPhotos), and it is sent with the same
    // locked-down headers as the member's own GET /api/media/{hash}. Their other media stay theirs.
    'GET /api/trainer/member/photo': guard('trainer.photo', async (req, res, user) => {
      const q = query(req);
      const member = userById(idOf(q.get('id')));
      if (!member || member.disabled) return json(res, 404, { error: 'no such member', code: 'not-found' });
      const acc = access(user, member.id);
      if (!acc.any) return refuse(res, user, member.id);
      if (acc.levels.photos === 'off') return json(res, 403, { error: 'they do not share their photos with you', code: 'level' });
      const hash = String(q.get('hash') || '');
      if (!/^[0-9a-f]{64}$/.test(hash)) return json(res, 400, { error: 'hash must be a lowercase sha256', code: 'bad-request' });
      const f = media && progressPhotos(state.read(member.id)).some(p => p.hash === hash) ? media.file(member.id, hash) : null;
      if (!f) return json(res, 404, { error: 'no such photo', code: 'media-missing' });
      lookedAt(member.id, actorOf(user, acc.via.photos), ['photos']);
      await media.send(res, f, hash);
    }),

    'POST /api/trainer/ops': guard('trainer.ops', async (req, res, user) => {
      const body = await readBody(req);
      if (!sessionCurrent(req, res, user)) return;
      const member = userById(idOf(body.memberId));
      if (!member || member.disabled) return json(res, 404, { error: 'no such member', code: 'not-found' });
      let ops;
      try { ops = cleanOps(body.ops); } catch (e) { if (opFail(res, e)) return; throw e; }
      const tri = triage(user, member.id, ops);
      if (tri.refused.length === ops.length) {
        if (tri.status === 403) return json(res, 403, { error: 'they did not let you change that', code: 'level' });
        return refuse(res, user, member.id);
      }
      const by = label(user);
      const message = text(body.message, 300);
      try {
        let undo = null, item = null;
        // A stale schedule suggestion can share a request with direct writes in another category.
        if (tri.apply.length && tri.sugg.some(o => o.expectedIds !== undefined)) validateWeekExpectations(state.read(member.id), tri.sugg);
        if (tri.apply.length) {
          undo = applyFor(member, tri.apply, by, { grantId: tri.via }).undo;
          notify.push(member.id, 'change', [user.name]);
        }
        if (tri.sugg.length) item = suggest(member, tri.sugg, by, tri.via, message);
        json(res, 200, { ok: true, applied: tri.apply.length, suggested: tri.sugg.length, refused: tri.refused.length, undoId: undo?.id || null, suggestionId: item?.id || null });
      } catch (e) { if (opFail(res, e)) return; throw e; }
    }),

    'POST /api/trainer/suggestion/withdraw': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req);
      if (!sessionCurrent(req, res, user)) return;
      const member = userById(idOf(body?.memberId));
      const id = idOf(body?.id);
      const noItem = () => json(res, 404, { error: 'no such suggestion', code: 'no-item' });
      if (!member || member.disabled || !id) return noItem();
      const acc = access(user, member.id);
      const item = acc.any ? log.inbox(member.id).find(i => i.id === id) : null;
      if (!mayWithdrawSuggestion(item, user, member.id, acc.levels)) return noItem();
      if (item.status === 'withdrawn') return json(res, 200, { ok: true, status: 'withdrawn' });
      if (item.status !== 'open') return json(res, 410, { error: 'that one is not open any more', code: 'not-open', status: item.status });

      log.updateInbox(member.id, i => i.id === id && i.status === 'open', { status: 'withdrawn', seen: true, answeredAt: nowMs() });
      log.append(member.id, { ev: 'suggest.withdraw', actor: label(user), grantId: item.grantId });
      json(res, 200, { ok: true, status: 'withdrawn' });
    }),

    'GET /api/trainer/classes': guard('trainer.list', (req, res, user) => {
      if (!allowTrainerTools(user, res, 'no-class')) return;
      const grants = activeClassGrants(user.id);
      json(res, 200, { classes: org.classesOf(user.id).map(row => classMetadata(row, grants)) });
    }),

    'GET /api/trainer/class': guard('trainer.list', (req, res, user) => {
      if (!allowTrainerTools(user, res, 'no-class')) return;
      const row = org.trainerClass(user.id, idOf(query(req).get('id')));
      if (!row) return json(res, 404, { error: 'no such class', code: 'no-class' });
      const grants = activeClassGrants(user.id);
      const at = nowMs();
      const today = todayOf(req, at);
      const members = row.grantIds.map(id => grants.get(id)).filter(Boolean).map(g => {
        const metrics = classScope(user, g, 'metrics');
        const levels = { metrics, plans: classScope(user, g, 'plans') };
        if (metrics === 'off') return { ...classMember(g), levels };
        const S = state.read(g.memberId);
        const review = weeklyReviewOf(S, memberToday(S, levels, today, at));
        lookedAt(g.memberId, actorOf(user, g.id), ['metrics']);
        return { ...classMember(g), levels, review };
      });
      json(res, 200, { class: classMetadata(row, grants), members, eligible: [...grants.values()].map(classMember) });
    }),

    'POST /api/trainer/classes': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req, { limit: 32768 });
      if (!sessionCurrent(req, res, user) || !allowTrainerTools(user, res, 'no-class')) return;
      const row = org.createTrainerClass(user.id, className(body?.name));
      audit(req, 'trainer.class.create', { user, msg: row.id });
      json(res, 201, { class: classMetadata(row, new Map()) });
    }),

    'POST /api/trainer/classes/update': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req, { limit: 32768 });
      if (!sessionCurrent(req, res, user) || !allowTrainerTools(user, res, 'no-class')) return;
      const id = idOf(body?.id);
      if (!org.trainerClass(user.id, id)) return json(res, 404, { error: 'no such class', code: 'no-class' });
      const { grantIds } = body;
      const grants = activeClassGrants(user.id);
      const name = body.name === undefined ? undefined : className(body.name);
      if (grantIds !== undefined && (!Array.isArray(grantIds) || grantIds.length > 200)) throw new OrgError(400, 'class-members', 'at most 200 active members');
      if (grantIds?.some(id => !grants.has(id))) throw new OrgError(409, 'class-members', 'choose active members once per class');
      const row = org.updateTrainerClass(user.id, id, body.revision, { name, grantIds });
      audit(req, 'trainer.class.update', { user, msg: row.id });
      json(res, 200, { class: classMetadata(row, grants) });
    }),

    'POST /api/trainer/classes/delete': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req, { limit: 8192 });
      if (!sessionCurrent(req, res, user) || !allowTrainerTools(user, res, 'no-class')) return;
      const id = idOf(body?.id);
      org.deleteTrainerClass(user.id, id, body?.revision);
      audit(req, 'trainer.class.delete', { user, msg: id });
      json(res, 200, { ok: true });
    }),

    'GET /api/trainer/templates': guard('trainer.list', (req, res, user) => {
      if (!allowTrainerTools(user, res)) return;
      json(res, 200, { templates: org.templatesOf(user.id).map(publicTemplate) });
    }),

    'POST /api/trainer/templates': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req, { limit: 8192 });
      if (!sessionCurrent(req, res, user) || !allowTrainerTools(user, res)) return;
      const { name, folder } = templateMetadata(body);
      const own = state.read(user.id);
      const src = ownRoutine(own, body?.routineId);
      if (!src) return json(res, 404, { error: 'no such routine of yours', code: 'no-routine' });
      let snapshot;
      try { snapshot = templateFromRoutine(src, own.customEx, name, folder); }
      catch (e) { if (opFail(res, e)) return; throw e; }
      const row = org.createTrainerTemplate(user.id, snapshot);
      audit(req, 'trainer.template.create', { user, msg: row.id });
      json(res, 201, { template: publicTemplate(row) });
    }),

    'POST /api/trainer/templates/update': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req, { limit: 8192 });
      if (!sessionCurrent(req, res, user) || !allowTrainerTools(user, res)) return;
      const row = org.updateTrainerTemplate(user.id, idOf(body?.id), body?.revision, templateMetadata(body));
      audit(req, 'trainer.template.update', { user, msg: row.id });
      json(res, 200, { template: publicTemplate(row) });
    }),

    'POST /api/trainer/templates/delete': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req, { limit: 8192 });
      if (!sessionCurrent(req, res, user) || !allowTrainerTools(user, res)) return;
      const id = idOf(body?.id);
      org.deleteTrainerTemplate(user.id, id, body?.revision);
      audit(req, 'trainer.template.delete', { user, msg: id });
      json(res, 200, { ok: true });
    }),

    // One of the trainer's own routines or templates: directly where they said
    // "Change directly", as a suggestion where "Suggest", skipped where plans are not shared.
    'POST /api/trainer/assign': guard('trainer.list', async (req, res, user) => {
      const body = await readBody(req);
      if (!sessionCurrent(req, res, user)) return;
      const ids = (Array.isArray(body.memberIds) ? body.memberIds : []).map(idOf).filter(Boolean);
      if (!ids.length || ids.length > 50) return json(res, 400, { error: 'one to 50 members', code: 'members' });
      const day = body.day == null || body.day === '' ? null : Number(body.day);
      if (day != null && !(Number.isInteger(day) && day >= 0 && day <= 6)) return json(res, 400, { error: 'day is 0 (Sunday) to 6', code: 'day' });
      let classGrants = null;
      if (body.classId != null) {
        if (!allowTrainerTools(user, res, 'no-class')) return;
        const row = org.trainerClass(user.id, idOf(body.classId));
        if (!row) return json(res, 404, { error: 'no such class', code: 'no-class' });
        if (body.templateId == null) return json(res, 400, { error: 'select a template for this class', code: 'template-source' });
        const grants = activeClassGrants(user.id);
        classGrants = new Map(row.grantIds.map(id => grants.get(id)).filter(Boolean).map(g => [g.memberId, g]));
      }
      let template = null, own = null;
      if (body.templateId != null) {
        if (body.routineId != null) return json(res, 400, { error: 'select one source', code: 'template-source' });
        if (!allowTrainerTools(user, res)) return;
        template = org.trainerTemplate(user.id, idOf(body.templateId));
        if (!template) return json(res, 404, { error: 'no such template', code: 'no-template' });
        if (template.revision !== body.templateRevision) return json(res, 409, { error: 'that template has changed', code: 'template-changed' });
      } else own = state.read(user.id);
      const src = template ? template.routine : ownRoutine(own, body.routineId);
      if (!src) return json(res, 404, { error: 'no such routine of yours', code: 'no-routine' });
      let routine;
      try { routine = routineCopy(src); } catch (e) { if (opFail(res, e)) return; throw e; }
      const need = new Set(routine.ex.map(e => String(e.id)));
      const sourceCustom = template?.customEx ?? own?.customEx;
      const customs = (Array.isArray(sourceCustom) ? sourceCustom : []).filter(c => c && need.has(String(c.id))).map(customCopy);
      const origin_ = originFor({ kind: 'trainer', id: user.id, sourceId: template?.id ?? String(src.id), version: template?.revision ?? (Number.isFinite(src._ts) ? 1 : undefined), by: user.name, server: origin });
      const ops = [
        ...customs.map(exercise => ({ op: 'custom.put', exercise })),
        { op: 'routine.put', routine, origin: origin_, ...(template ? { newCopy: true } : {}) },
        ...(day != null ? [{ op: 'week.add', day, ...(template ? { keepExisting: true } : {}) }] : []),
      ];
      const message = text(body.message, 300);
      const by = label(user);
      const results = [];
      for (const mid of [...new Set(ids)]) {
        const groupGrant = classGrants?.get(mid);
        if (classGrants && !groupGrant) { results.push({ memberId: mid, name: '', outcome: 'skipped', reason: 'not-in-class' }); continue; }
        const member = userById(mid);
        // A name only for someone this trainer may see: an id list must not turn into a phone book.
        const name = member && (groupGrant || access(user, mid).any) ? member.name : '';
        if (!member || member.disabled) { results.push({ memberId: mid, name: '', outcome: 'skipped', reason: 'not-shared' }); continue; }
        if (budgets.take('trainer.ops', user.id)) { results.push({ memberId: mid, name, outcome: 'skipped', reason: 'rate-limited' }); continue; }
        const plan = groupGrant ? classScope(user, groupGrant, 'plans') : null;
        const may = action => !groupGrant || rank(plan) >= rank(action)
          ? perms.can(user, action, { memberId: mid }, 'plans') : { ok: false, status: 403 };
        const a = may('apply');
        const s = a.ok ? a : may('suggest');
        if (!s.ok) { results.push({ memberId: mid, name, outcome: 'skipped', reason: s.status === 403 ? 'level' : 'not-shared' }); continue; }
        const grantId = groupGrant?.id || s.via;
        try {
          if (a.ok) {
            applyFor(member, ops, by, { grantId });
            if (message) log.addInbox(mid, { kind: 'comment', from: by, grantId, text: message, about: routine.name });
            notify.push(mid, 'change', [user.name]);
            results.push({ memberId: mid, name, outcome: 'applied' });
          } else {
            suggest(member, ops, by, grantId, message, !!groupGrant);
            results.push({ memberId: mid, name, outcome: 'suggested' });
          }
        } catch (e) {
          if (!(e instanceof OpError || e instanceof OrgError)) throw e;
          results.push({ memberId: mid, name, outcome: 'skipped', reason: e.code });
        }
      }
      audit(req, 'trainer.assign', { user, msg: `${routine.name} → ${results.filter(r => r.outcome !== 'skipped').length}` });
      json(res, 200, { ok: true, results,
        applied: results.filter(r => r.outcome === 'applied').length, suggested: results.filter(r => r.outcome === 'suggested').length,
        skipped: results.filter(r => r.outcome === 'skipped').length });
    }),

    'POST /api/trainer/comment': guard('trainer.comment', async (req, res, user) => {
      const body = await readBody(req);
      const member = userById(idOf(body.memberId));
      const may = member ? perms.can(user, 'comment', { memberId: member.id }, 'workouts') : null;
      if (!member || member.disabled) return json(res, 404, { error: 'no such member', code: 'not-found' });
      if (!may.ok) return may.status === 403 ? json(res, 403, { error: 'they do not share workouts with you', code: may.reason }) : refuse(res, user, member.id);
      const msg = text(body.text, 1000);
      if (!msg) return json(res, 400, { error: 'say something first', code: 'empty' });
      const S = state.read(member.id) || {};
      const w = (Array.isArray(S.workouts) ? S.workouts : []).find(x => x && String(x.id ?? `${x.d}|${x.start}`) === String(body.workoutId));
      if (!w) return json(res, 404, { error: 'no such workout', code: 'no-workout' });
      const by = actorOf(user, may.via);
      const item = log.addInbox(member.id, { kind: 'comment', from: by, grantId: may.via, workoutId: String(body.workoutId), workout: { d: w.d, name: String(w.name || '').slice(0, 80) }, text: msg });
      log.append(member.id, { ev: 'trainer.comment', actor: by, cat: 'workouts' });
      notify.push(member.id, 'comment', [user.name], msg);
      json(res, 200, { ok: true, id: item.id });
    }),

    'POST /api/trainer/leave-gym': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req);
      const gid = idOf(body.gymId);
      if (!gid || !org.staffOf(gid, user.id, 'trainer')) return json(res, 404, { error: 'you do not train there', code: 'not-trainer' });
      org.setStaff(gid, user.id, 'trainer', false);
      const n = helpers.trainerLeaves(gid, user.id);
      audit(req, 'trainer.leave-gym', { user, msg: org.gym(gid)?.name || gid });
      json(res, 200, { ok: true, members: n });
    }),

    /* ---------- the gym lead ---------- */
    // The gym's trainers and members. Names of the members who joined, and of each member only
    // what their own lead row lets through (never more than view).
    'GET /api/gym': guard('trainer.list', async (req, res, user) => {
      const gid = idOf(query(req).get('id'));
      const may = gid ? perms.can(user, 'gym:members', { gymId: gid }) : null;
      if (!may?.ok) return json(res, 404, { error: 'no such gym', code: 'not-found' });
      const at = nowMs();
      const today = todayOf(req, at);
      const o = org.get();
      const live = r => !r.until;
      const trainerIds = o.staff.filter(s => s.gymId === gid && s.role === 'trainer' && live(s)).map(s => s.userId);
      const gymGrants = o.grants.filter(g => g.gymId === gid && g.status === 'active');
      const trainers = trainerIds.map(id => ({ ...person(id), members: gymGrants.filter(g => g.kind === 'trainer' && g.granteeId === id).length }));
      const members = [];
      for (const m of o.memberships.filter(x => x.gymId === gid && live(x))) {
        const u = userById(m.userId);
        if (!u || u.disabled) continue;
        const lead = gymGrants.find(g => g.kind === 'lead' && g.memberId === u.id);
        const levels = lead ? cleanScopes(lead.scopes, 'view') : cleanScopes({}, 'view');
        const shares = CATEGORY_IDS.filter(c => rank(levels[c]) > 0);
        const S = shares.length ? state.read(u.id) : null;
        const sum = memberSummary(S, levels, today, at);
        if (levels.metrics !== 'off') lookedAt(u.id, { kind: 'lead', id: user.id, name: user.name }, ['metrics']);
        members.push({ member: person(u.id), since: m.since, sharesWithLead: shares.length > 0, levels,
          trainers: gymGrants.filter(g => g.kind === 'trainer' && g.memberId === u.id && trainerIds.includes(g.granteeId)).map(g => person(g.granteeId)),
          summary: sum });
      }
      const codes = org.codesOf(user.id).filter(c => c.kind === 'gym' && c.gymId === gid).map(c => ({ id: c.id, uses: c.uses, maxUses: c.maxUses, expires: c.expires }));
      json(res, 200, { gym: gymCard(gid), leadMode: org.leadMode, today, trainers, members, codes, iAmTrainer: !!org.staffOf(gid, user.id, 'trainer') });
    }),

    'POST /api/gym/code': guard('trainer.code', async (req, res, user) => {
      const body = await readBody(req);
      const gid = idOf(body.gymId);
      const may = perms.can(user, 'gym:invite', { gymId: gid });
      if (!may.ok) return json(res, may.status === 404 ? 404 : 403, { error: 'only the gym lead hands out its code', code: may.reason });
      const { code, row } = org.createCode({ ownerId: user.id, gymId: gid, kind: 'gym', maxUses: +body.maxUses || 50, days: +body.days || 30 });
      audit(req, 'gym.code', { user, msg: org.gym(gid)?.name });
      json(res, 200, { id: row.id, code, link: `${origin}/#/settings/trainer?code=${encodeURIComponent(code)}`, expires: row.expires, maxUses: row.maxUses, gymId: gid });
    }),

    'POST /api/gym/staff': guard('trainer.answer', async (req, res, user) => {
      const body = await readBody(req);
      const gid = idOf(body.gymId);
      const may = perms.can(user, 'gym:staff', { gymId: gid, role: 'trainer' });
      if (!may.ok) return json(res, 404, { error: 'no such gym', code: 'not-found' });
      // An account id, as Settings shows it (copy button), or a name that is unique on this server.
      const raw = text(body.user, 80);
      let target = userById(idOf(raw));
      if (!target && raw && body.on !== false) {
        return json(res, 404, { error: 'no account with that id', code: 'no-user' });
      }
      if (!target || target.disabled) return json(res, 404, { error: 'no such account', code: 'no-user' });
      const on = body.on !== false;
      const was = !!org.staffOf(gid, target.id, 'trainer');
      org.setStaff(gid, target.id, 'trainer', on);
      if (was && !on) helpers.trainerLeaves(gid, target.id);
      if (!was && on) helpers.trainerReturns(gid, target.id);
      audit(req, on ? 'gym.staff.add' : 'gym.staff.remove', { user, target, msg: org.gym(gid)?.name || gid });
      json(res, 200, { ok: true, trainer: person(target.id), on });
    }),

    /* ---------- the member ---------- */
    'GET /api/sharing/inbox': guard('sharing.read', async (req, res, user) => {
      // Offers nobody answered in time end here as anywhere: whichever request comes first.
      org.expireOffers();
      const t = nowMs();
      log.updateInbox(user.id, i => i.status === 'open' && i.expires && i.expires <= t, { status: 'expired', answeredAt: t });
      const items = log.inbox(user.id).reverse().slice(0, 100).map(i => {
        const { ops, ...rest } = i;
        return rest;
      });
      const undo = log.undos(user.id).reverse().slice(0, 50).map(u => ({
        id: u.id, at: u.at, by: u.by, accepted: !!u.accepted, cats: u.cats, summary: u.summary, undoneAt: u.undoneAt || null,
        canUndo: !u.undoneAt && u.at > t - UNDO_DAYS * DAY
      }));
      const unseen = items.filter(i => !i.seen && (i.status === 'open')).length;
      json(res, 200, { items, undo, unseen });
    }),

    'POST /api/sharing/inbox/seen': guard('sharing.write', async (req, res, user) => {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
      const hit = log.updateInbox(user.id, i => !i.seen && (!ids || ids.has(i.id)), { seen: true });
      json(res, 200, { ok: true, seen: hit.length });
    }),

    'POST /api/sharing/inbox/answer': guard('sharing.write', async (req, res, user) => {
      const body = await readBody(req);
      if (!sessionCurrent(req, res, user)) return;
      const item = log.inbox(user.id).find(i => i.id === String(body.id || ''));
      if (!item) return json(res, 404, { error: 'nothing like that in your inbox', code: 'no-item' });
      const yes = body.accept === true;
      const done = status => log.updateInbox(user.id, i => i.id === item.id, { status, seen: true, answeredAt: nowMs() });
      if (item.kind === 'notice' || item.kind === 'comment') { done('read'); return json(res, 200, { ok: true, status: 'read' }); }
      if (item.status !== 'open') return json(res, 410, { error: 'that one is not open any more', code: 'not-open', status: item.status });
      if (item.kind === 'suggest') {
        const g = org.grant(item.grantId);
        if (!g || g.status !== 'active' || pausedWhy(g)) { done('expired'); return json(res, 410, { error: 'that connection ended, so the suggestion did too', code: 'expired' }); }
        if (!yes) {
          done('declined');
          log.append(user.id, { ev: 'suggest.decline', actor: { kind: 'self', id: user.id, name: user.name }, peer: item.from });
          return json(res, 200, { ok: true, status: 'declined' });
        }
        const trainer = userById(item.from?.id);
        const maySuggest = cat => perms.can(trainer, 'suggest', { memberId: user.id }, cat).ok &&
          (!item.exactGrant || (g.memberId === user.id && org.activeTrainerGrant(trainer.id, g) && rank(g.scopes?.[cat]) >= rank('suggest')));
        if (!item.cats?.length || !item.cats.every(maySuggest)) {
          done('expired');
          return json(res, 410, { error: 'sharing changed, so the suggestion expired', code: 'expired' });
        }
        try {
          const { undo } = applyFor(user, item.ops, item.from, { accepted: true, grantId: item.grantId });
          done('accepted');
          return json(res, 200, { ok: true, status: 'accepted', undoId: undo.id });
        } catch (e) {
          if (e instanceof OpError && (e.code === 'week-changed' || e.obsoleteWeekSuggestion)) {
            done('expired');
            return json(res, e.status, { error: e.message, code: e.code, status: 'expired' });
          }
          if (opFail(res, e)) return;
          throw e;
        }
      }
      if (item.kind === 'offer') {
        if (item.expires && item.expires <= nowMs()) { done('expired'); return json(res, 410, { error: 'that offer expired', code: 'expired' }); }
        const g = org.grant(item.grantId);
        if (!yes) {
          if (g && g.status !== 'ended') { org.endGrant(g.id, 'member'); helpers.lapseSuggestions(user.id, [g.id]); }
          done('declined');
          log.append(user.id, { ev: 'grant.end', actor: { kind: 'self', id: user.id, name: user.name }, peer: item.from, grantId: item.grantId });
          return json(res, 200, { ok: true, status: 'declined' });
        }
        // The trainer lost the right to train freely since the offer: nothing to stay connected to.
        if (g && !org.rolesOf(g.granteeId).freeTrainer) {
          done('lapsed');
          return json(res, 409, { error: 'they cannot train people privately on this server', code: 'not-free' });
        }
        if (!consentBody(res, body.consent)) return;
        const p = org.stayPrivate({ memberId: user.id, grantId: item.grantId, lang: body.lang });
        done('accepted');
        log.append(user.id, { ev: 'grant.private', actor: { kind: 'self', id: user.id, name: user.name }, peer: item.from, grantId: p.id });
        return json(res, 200, { ok: true, status: 'accepted', grantId: p.id, paused: pausedWhy(p) });
      }
      json(res, 400, { error: 'cannot answer that', code: 'kind' });
    }),

    // Undo of one trainer change, as the member's own newest edit. When the member changed the same
    // entry since, it asks first (409 changed-since, then again with force).
    'POST /api/sharing/undo': guard('sharing.write', async (req, res, user) => {
      const body = await readBody(req);
      if (!sessionCurrent(req, res, user)) return;
      const u = log.undos(user.id).find(x => x.id === String(body.id || ''));
      if (!u) return json(res, 404, { error: 'nothing to undo there', code: 'no-undo' });
      if (u.undoneAt) return json(res, 409, { error: 'already undone', code: 'already-undone' });
      if (u.at < nowMs() - UNDO_DAYS * DAY) return json(res, 410, { error: 'too old to undo', code: 'too-old' });
      try {
        const needsConfirmation = result => result.changed && body.force !== true;
        const result = state.write(user.id, (S, t) => restoreTrainerChange(S, u, { t }), { skipIf: needsConfirmation });
        if (needsConfirmation(result)) return json(res, 409, {
          error: 'you changed it since; undo anyway?', code: 'changed-since',
          ...(result.removesScheduledCopy ? { removesScheduledCopy: true } : {}),
        });
      } catch (e) { if (opFail(res, e)) return; throw e; }
      log.markUndone(user.id, u.id);
      log.append(user.id, { ev: 'trainer.undo', actor: { kind: 'self', id: user.id, name: user.name }, peer: u.by, msg: summaryLine(u.summary || []) });
      json(res, 200, { ok: true });
    }),

    // "See what Marco sees": the very projection that connection gets, nothing rebuilt.
    'GET /api/sharing/preview': guard('sharing.read', async (req, res, user) => {
      const g = org.grant(idOf(query(req).get('grant')));
      if (!g || g.memberId !== user.id || g.status === 'ended') return json(res, 404, { error: 'no such connection', code: 'no-grant' });
      const levels = cleanScopes(g.scopes, g.kind === 'lead' ? 'view' : 'apply');
      for (const c of CATEGORY_IDS) if (levels[c] !== 'off') levels[c] = 'view';
      const at = nowMs();
      const S = state.read(user.id);
      const today = memberToday(S, levels, todayOf(req, at), at);
      const nut = levels.nutrition !== 'off' ? { status: nutrition ? nutrition.status(user.id) : 'not-linked' } : null;
      json(res, 200, { member: person(user.id), today, levels: cleanScopes(g.scopes, g.kind === 'lead' ? 'view' : 'apply'),
        ...project(S, levels, { today, nutrition: nut }), comments: [], suggestions: [], changes: [] });
    }),
  };
}
