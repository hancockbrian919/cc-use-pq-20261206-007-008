import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commandHash, signObservation, signTrialObservation } from '../attest/wire.js';
import { verifyTrialAcceptance } from '../query/trial-cert.js';
import { serve } from '../service/http.js';
import { bind, disconnect, venueApi } from '../samples/client.js';
import { kitchen, tasting } from '../samples/venue.js';
import { fail, setup } from './support.js';

const site = '/v1/locations/' + tasting;

function trialInput(over = {}) {
  return { requestId: 'trial-1', terminal: 'probe', purposes: ['present', 'checkin'], duration: 60_000, ...over };
}

function receipt(ctx, command, patch = {}) {
  const body = command.body;
  const at = patch.at ?? ctx.now;
  return signTrialObservation(ctx.key(body.controller).privateKey, {
    v: 1, trial: body.trial, location: body.location, controller: body.controller, plane: body.plane,
    generation: body.generation, phase: body.phase, commandHash: commandHash(command.body),
    seq: 1, at, verdict: 'verified', coverFrom: at - 1000, coverTo: at, ...patch,
  });
}

function submit(ctx, plane, packet, location = tasting) {
  return ctx.desk.reportTrial(ctx.auth(location + '-' + plane), location, packet);
}

function commandFor(ctx, plane, trial) {
  return ctx.desk.trialJob(ctx.auth(tasting + '-' + plane), tasting, trial).command;
}

// Submit a signed interval receipt through the real controller journal path.
function journalReceipt(ctx, plane, command, { verdict = 'verified', from, to, at = to }) {
  const packet = ctx.journal(plane).observeTrial(command, verdict, { from, to }, at);
  return submit(ctx, plane, packet);
}

test('trial opens an isolated restricted path and overlaps only the intervals both sides really covered', (t) => {
  const ctx = setup(t);
  const T = ctx.now;
  const created = ctx.desk.createTrial(ctx.auth('organizer'), tasting, trialInput());
  assert.equal(created.repeated, false);
  const trial = created.trial;

  const edgeJob = commandFor(ctx, 'edge', trial);
  const borderJob = commandFor(ctx, 'border', trial);
  assert.equal(edgeJob.body.kind, 'trial');
  assert.equal(edgeJob.body.trial, trial);
  assert.equal(edgeJob.body.address, '10.42.0.1');
  assert.equal(edgeJob.body.generation, 1);
  assert.equal(edgeJob.body.fingerprint, borderJob.body.fingerprint);
  assert.deepEqual(edgeJob.body.policy.purposes.map((p) => p.purpose).sort(), ['checkin', 'present']);
  assert.deepEqual(edgeJob.body.policy.services.map((s) => s.id).sort(), ['kiosk', 'schedule', 'slides']);

  // The dedicated acceptance endpoint is the only credential that owns terminal 'probe'.
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).reason,
    'verification_pending');
  assert.throws(() => ctx.desk.trialDecision(ctx.auth('presenter'), tasting, trial, ctx.slides),
    fail('actor_scope', 403));
  assert.throws(() => ctx.desk.createTrial(ctx.auth('probe'), tasting, trialInput({ requestId: 'x' })),
    fail('actor_scope', 403));

  // Address-pool and terminal isolation: the active trial fences the sole slot,
  // and no guest request may claim the dedicated acceptance terminal.
  const pool = ctx.pool();
  assert.equal(pool.capacity, 1);
  assert.equal(pool.available, 0);
  assert.equal(pool.trials.length, 1);
  assert.equal(pool.trials[0].trial, trial);
  const competing = ctx.request('while-trial', { services: ['slides'] }, 'presenter');
  assert.throws(() => ctx.action(competing.grant, 'approve', 'while-approve'), fail('pool_full', 409));
  assert.throws(() => ctx.request('probe', {}, 'presenter'), fail('terminal_pending', 409));

  // Edge starts first but its coverage ends before border's interval ends:
  // edge covers [T+100, T+1500], border starts late and covers [T+1200, T+2000].
  ctx.advance(1500);
  assert.equal(submit(ctx, 'edge', receipt(ctx, edgeJob, {
    seq: 1, at: T + 1500, coverFrom: T + 100, coverTo: T + 1500,
  })).sequence, 1);
  let report = ctx.desk.trial(ctx.auth('organizer'), tasting, trial);
  assert.equal(report.status, 'waiting_evidence');
  assert.deepEqual(report.blockers[0].planes, ['border']);
  assert.equal(report.overlaps.length, 0);
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).reason,
    'verification_pending');

  ctx.advance(500);
  const borderCmd = commandFor(ctx, 'border', trial);
  assert.equal(submit(ctx, 'border', receipt(ctx, borderCmd, {
    seq: 1, at: T + 2000, coverFrom: T + 1200, coverTo: T + 2000,
  })).sequence, 1);

  report = ctx.desk.trial(ctx.auth('reviewer'), tasting, trial);
  assert.equal(report.status, 'overlap_ready');
  assert.equal(report.promotable, true);
  assert.deepEqual(report.currentOverlap.from, T + 1200);
  assert.deepEqual(report.currentOverlap.to, T + 1500);
  assert.equal(report.currentOverlap.edge.seq, 1);
  assert.equal(report.currentOverlap.border.seq, 1);
  // The genuine intersection is the only segment; the asymmetric starts are visible.
  assert.equal(report.overlaps.length, 1);

  const positive = ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides);
  assert.equal(positive.decision, 'allow');
  assert.equal(positive.reason, 'authorized_service');
  assert.equal(positive.source, '10.42.0.1');
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.schedule).decision, 'allow');
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.kiosk).decision, 'allow');
  const other = ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.management);
  assert.equal(other.decision, 'deny');
  assert.equal(other.reason, 'destination_denied');
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, { ...ctx.slides, port: 80 }).reason,
    'destination_denied');

  // Exact retry of creation is idempotent; a reused request id with a new body collides.
  assert.deepEqual(ctx.desk.createTrial(ctx.auth('organizer'), tasting, trialInput()),
    { repeated: true, trial });
  assert.throws(() => ctx.desk.createTrial(ctx.auth('organizer'), tasting,
    trialInput({ terminal: 'other-probe' })), fail('request_collision', 409));
});

test('a credible deviation before opening voids the old overlap and fresh two-side coverage permits partial promotion', (t) => {
  const ctx = setup(t);
  const T = ctx.now;
  const trial = ctx.desk.createTrial(ctx.auth('organizer'), tasting, trialInput()).trial;
  const edgeCmd = commandFor(ctx, 'edge', trial);
  const borderCmd = commandFor(ctx, 'border', trial);

  ctx.advance(1500);
  journalReceipt(ctx, 'edge', edgeCmd, { verdict: 'verified', from: T + 100, to: T + 1500, at: T + 1500 });
  ctx.advance(500);
  journalReceipt(ctx, 'border', borderCmd, { verdict: 'verified', from: T + 1200, to: T + 2000, at: T + 2000 });
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).decision, 'allow');

  // A credible deviation arrives on border after sufficient overlap, before opening.
  ctx.advance(600);
  journalReceipt(ctx, 'border', borderCmd, { verdict: 'deviation', from: T + 2000, to: T + 2600, at: T + 2600 });
  let report = ctx.desk.trial(ctx.auth('lead'), tasting, trial);
  assert.equal(report.status, 'reverify_required');
  assert.equal(report.blockers[0].code, 'unresolved_deviation');
  assert.equal(report.blockers[0].plane, 'border');
  assert.equal(report.lastDeviation.coverTo, T + 2600);
  // The earlier segment remains visible as historically genuine but is not current.
  const oldSegment = report.overlaps.find((s) => s.from === T + 1200 && s.to === T + 1500);
  assert.equal(oldSegment.current, false);
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).reason,
    'isolation_deviation');
  assert.throws(() => ctx.desk.promoteTrial(ctx.auth('lead'), tasting, trial,
    { requestId: 'promote-1', purposes: ['present'] }),
  (error) => {
    assert.equal(error.code, 'trial_not_accepted');
    assert.equal(error.status, 409);
    assert.equal(error.details.status, 'reverify_required');
    return true;
  });
  // Only an approver may promote; the dispatcher cannot.
  assert.throws(() => ctx.desk.promoteTrial(ctx.auth('organizer'), tasting, trial,
    { requestId: 'promote-1', purposes: ['present'] }), fail('actor_scope', 403));

  // Re-verification: both sides sign fresh coverage strictly after the deviation.
  ctx.advance(400);
  const edgeCmd2 = commandFor(ctx, 'edge', trial);
  journalReceipt(ctx, 'edge', edgeCmd2, { verdict: 'verified', from: T + 2600, to: T + 3000, at: T + 3000 });
  ctx.advance(400);
  const borderCmd2 = commandFor(ctx, 'border', trial);
  journalReceipt(ctx, 'border', borderCmd2, { verdict: 'verified', from: T + 2600, to: T + 3400, at: T + 3400 });

  report = ctx.desk.trial(ctx.auth('reviewer'), tasting, trial);
  assert.equal(report.status, 'overlap_ready');
  assert.equal(report.reverified, true);
  assert.deepEqual(report.currentOverlap.from, T + 2600);
  assert.deepEqual(report.currentOverlap.to, T + 3000);
  assert.equal(report.currentOverlap.edge.seq, 2);
  assert.equal(report.currentOverlap.border.seq, 3);
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).decision, 'allow');

  // Approver opens only the independently proven 'present' purpose first.
  const promoted = ctx.desk.promoteTrial(ctx.auth('lead'), tasting, trial,
    { requestId: 'promote-present', purposes: ['present'] });
  assert.equal(promoted.repeated, false);
  assert.equal(promoted.promoted.length, 1);
  assert.equal(promoted.promoted[0].purpose, 'present');
  assert.deepEqual(promoted.promoted[0].services.map((s) => s.id), ['schedule', 'slides']);
  assert.deepEqual(promoted.overlap, { from: T + 2600, to: T + 3000 });
  // Exact action retry returns the stored result with the repeated flag.
  assert.deepEqual(ctx.desk.promoteTrial(ctx.auth('lead'), tasting, trial,
    { requestId: 'promote-present', purposes: ['present'] }), { ...promoted, repeated: true });
  // Purposes outside the run cannot be formalized; duplicate purposes are rejected.
  assert.throws(() => ctx.desk.promoteTrial(ctx.auth('lead'), tasting, trial,
    { requestId: 'promote-assist', purposes: ['assist'] }), fail('purpose_not_in_trial', 422));
  assert.throws(() => ctx.desk.promoteTrial(ctx.auth('lead'), tasting, trial,
    { requestId: 'promote-present-again', purposes: ['present'] }),
  fail('purpose_already_formalized', 409));

  // The trial endpoint keeps its temporary full scope (kiosk included) ...
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.kiosk).decision, 'allow');
  // ... and the signed field report is independently verifiable.
  const certificate = ctx.desk.trialCertificate(ctx.auth('reviewer'), tasting, trial);
  const verified = verifyTrialAcceptance(ctx.config, certificate);
  assert.equal(verified.trial, trial);
  assert.deepEqual(verified.overlap, { from: T + 2600, to: T + 3000 });
  assert.deepEqual(verified.evidence.map((e) => e.sequence), [2, 3]);
  assert.equal(verified.formalizations[0].purpose, 'present');

  // Auditor lanes expose the signed commands and the full per-side receipt chain.
  const commands = ctx.desk.trialCommands(ctx.auth('reviewer'), tasting, trial, 'border');
  assert.equal(commands.accept.body.kind, 'trial');
  assert.equal(commands.accept.body.phase, 'accept');
  assert.equal(commands.remove, null);
  const borderTrail = ctx.desk.trialEvidence(ctx.auth('reviewer'), tasting, trial, 'border', 0, 10);
  assert.deepEqual(borderTrail.records.map((r) => r.signed.body.seq), [1, 2, 3]);
  assert.deepEqual(borderTrail.records.map((r) => r.signed.body.verdict),
    ['verified', 'deviation', 'verified']);
  assert.equal(borderTrail.nextCursor, null);
  const edgePage = ctx.desk.trialEvidence(ctx.auth('reviewer'), tasting, trial, 'edge', 0, 1);
  assert.deepEqual(edgePage.records.map((r) => r.signed.body.seq), [1]);
  assert.equal(edgePage.nextCursor, 1);
  const edgeTail = ctx.desk.trialEvidence(ctx.auth('reviewer'), tasting, trial, 'edge', 1, 1);
  assert.deepEqual(edgeTail.records.map((r) => r.signed.body.seq), [2]);
  assert.equal(edgeTail.nextCursor, null);
  assert.throws(() => ctx.desk.trialEvidence(ctx.auth('probe'), tasting, trial, 'border', 0, 10),
    fail('actor_scope', 403));

  const registryFile = join(ctx.dir, 'registry.json');
  const certFile = join(ctx.dir, 'trial-cert.json');
  writeFileSync(registryFile, JSON.stringify(ctx.config));
  writeFileSync(certFile, JSON.stringify(certificate));
  const spawned = spawnSync(process.execPath,
    [join(import.meta.dirname, '..', 'service', 'main.js'), '--registry', registryFile, '--verify', certFile],
    { encoding: 'utf8' });
  assert.equal(spawned.status, 0, spawned.stderr);
  assert.deepEqual(JSON.parse(spawned.stdout).overlap, { from: T + 2600, to: T + 3000 });
});

test('closing the trial frees the slot with both-side clearance and formalization gates guest access', (t) => {
  const ctx = setup(t);
  const T = ctx.now;
  const trial = ctx.desk.createTrial(ctx.auth('organizer'), tasting, trialInput()).trial;
  const edgeCmd = commandFor(ctx, 'edge', trial);
  const borderCmd = commandFor(ctx, 'border', trial);
  ctx.advance(1000);
  journalReceipt(ctx, 'edge', edgeCmd, { verdict: 'verified', from: T, to: T + 1000, at: T + 1000 });
  ctx.advance(1000);
  journalReceipt(ctx, 'border', borderCmd, { verdict: 'verified', from: T, to: T + 2000, at: T + 2000 });
  ctx.desk.promoteTrial(ctx.auth('lead'), tasting, trial,
    { requestId: 'promote-present', purposes: ['present'] });

  // Duty officer closes the acceptance run; removal instructions are issued.
  ctx.advance(1600);
  const closed = ctx.desk.closeTrial(ctx.auth('organizer'), tasting, trial, { requestId: 'close-1' });
  assert.equal(closed.state, 'closing');
  assert.equal(ctx.desk.trialJob(ctx.auth(tasting + '-edge'), tasting, trial).phase, 'remove');
  assert.deepEqual(ctx.desk.closeTrial(ctx.auth('organizer'), tasting, trial, { requestId: 'close-1' }),
    { ...closed, repeated: true });

  ctx.advance(400);
  journalReceipt(ctx, 'edge', commandFor(ctx, 'edge', trial),
    { verdict: 'cleared', from: T + 3600, to: T + 4000, at: T + 4000 });
  // A residual on border keeps the address fenced; the controller journal keeps
  // its own sequence chain, so the subsequent clearance is the next receipt.
  ctx.advance(100);
  journalReceipt(ctx, 'border', commandFor(ctx, 'border', trial),
    { verdict: 'residual', from: T + 3600, to: T + 4100, at: T + 4100 });
  assert.equal(ctx.desk.trial(ctx.auth('reviewer'), tasting, trial).state, 'closing');
  ctx.advance(400);
  journalReceipt(ctx, 'border', commandFor(ctx, 'border', trial),
    { verdict: 'cleared', from: T + 3600, to: T + 4500, at: T + 4500 });
  assert.equal(ctx.desk.trial(ctx.auth('reviewer'), tasting, trial).state, 'closed');
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).reason, 'trial_closed');

  // Ordinary participants now use the formalized purpose through the normal grant path.
  ctx.advance(500);
  const guest = ctx.request('guest-present', { services: ['slides'] }, 'presenter');
  const guestGrant = guest.grant;
  const approved = ctx.action(guestGrant, 'approve', 'guest-approve');
  assert.equal(approved.state, 'installing');
  const guestState = ctx.state(guestGrant);
  assert.equal(guestState.generation, 2, 'generation advances across the trial allocation fence');
  assert.equal(guestState.policy.address, '10.42.0.1');
  assert.deepEqual(guestState.policy.services.map((s) => s.id), ['slides']);

  // The shared controller journals cross the trial->guest generation fence.
  ctx.observe('edge', 'verified');
  ctx.observe('border', 'verified');
  const admitted = ctx.decision(guestGrant, ctx.slides, 'presenter');
  assert.equal(admitted.decision, 'allow');
  assert.equal(admitted.source, '10.42.0.1');
  assert.equal(admitted.generation, 2);
  assert.equal(ctx.decision(guestGrant, ctx.schedule, 'presenter').reason, 'destination_denied');
  assert.equal(ctx.decision(guestGrant, ctx.management, 'presenter').decision, 'deny');

  // The trial's extra purpose (checkin/kiosk) was never inherited by guest authorization.
  const extra = ctx.request('guest-checkin', { purpose: 'checkin', services: ['kiosk'], duration: 60_000 }, 'partner');
  assert.throws(() => ctx.action(extra.grant, 'approve', 'checkin-approve'),
    fail('purpose_not_formalized', 409, { purpose: 'checkin' }));
  // The failed approval consumed no action id and no slot; retrying after nothing changes still fails gate.
  assert.throws(() => ctx.action(extra.grant, 'approve', 'checkin-approve'),
    fail('purpose_not_formalized', 409));

  const events = ctx.desk.trialEvents(ctx.auth('reviewer'), tasting, trial, 0, 100);
  assert.ok(events.events.some((e) => e.event === 'purpose_formalized'));
  assert.ok(events.events.some((e) => e.event === 'trial_released'));
});

test('trial receipts enforce domains, scope, sequence and coverage time bounds', (t) => {
  const ctx = setup(t);
  const T = ctx.now;
  const trial = ctx.desk.createTrial(ctx.auth('organizer'), tasting, trialInput()).trial;
  const edgeCmd = commandFor(ctx, 'edge', trial);
  const borderCmd = commandFor(ctx, 'border', trial);

  // A trial-shaped receipt signed by the border key cannot authenticate as edge.
  const borderSigned = receipt(ctx, borderCmd, {
    seq: 1, at: T + 100, coverFrom: T, coverTo: T + 100,
  });
  assert.throws(() => submit(ctx, 'edge', borderSigned), fail('signature_invalid', 401));

  // A trial receipt submitted to the grant observation lane fails the grant shape.
  const trialPacket = receipt(ctx, edgeCmd, { at: T + 100, coverFrom: T, coverTo: T + 100 });
  assert.throws(() => ctx.desk.report(ctx.auth(tasting + '-edge'), tasting, trialPacket),
    fail('invalid_input', 400));

  // A grant-shaped signed receipt submitted to the trial lane fails trial shape
  // normalization before any ledger lookup (no allocation needed).
  const grantReceipt = signObservation(ctx.key('tasting-edge').privateKey, {
    v: 1, grant: '00000000-0000-0000-0000-000000000001', location: tasting,
    controller: 'tasting-edge', plane: 'edge', generation: 1, phase: 'install',
    commandHash: '0'.repeat(64), seq: 1, at: T + 100, verdict: 'verified',
  });
  assert.throws(() => submit(ctx, 'edge', grantReceipt), fail('invalid_input', 400));

  // Location scope is bound into the signed statement.
  const wrongLocation = receipt(ctx, edgeCmd, { location: kitchen, at: T + 100, coverFrom: T, coverTo: T + 100 });
  assert.throws(() => submit(ctx, 'edge', wrongLocation), fail('observation_scope', 403));

  // Future observation time beyond skew is rejected.
  assert.throws(() => submit(ctx, 'edge', receipt(ctx, edgeCmd, {
    seq: 1, at: T + 5000, coverFrom: T, coverTo: T + 5000,
  })), fail('observation_time', 422));
  // Coverage cannot predate the signed instruction ...
  assert.throws(() => submit(ctx, 'edge', receipt(ctx, edgeCmd, {
    seq: 1, at: T + 100, coverFrom: T - 500, coverTo: T + 100,
  })), fail('coverage_time', 422));
  // ... and a reversed coverage interval is rejected at signing normalization.
  assert.throws(() => receipt(ctx, edgeCmd, {
    seq: 1, at: T + 100, coverFrom: T + 200, coverTo: T + 100,
  }), /coverage interval is reversed/);

  // A valid first receipt; an exact identical resubmission is a repeated acceptance.
  ctx.advance(200);
  const first = receipt(ctx, edgeCmd, { seq: 1, at: T + 200, coverFrom: T, coverTo: T + 200 });
  assert.equal(submit(ctx, 'edge', first).repeated, false);
  assert.equal(submit(ctx, 'edge', structuredClone(first)).repeated, true);
  // Older sequence/observation time cannot overwrite the newer receipt.
  assert.throws(() => submit(ctx, 'edge', receipt(ctx, edgeCmd, {
    seq: 2, at: T + 150, coverFrom: T, coverTo: T + 150,
  })), fail('observation_stale', 409));

  // Controller journal refuses a command aimed at another plane.
  assert.throws(() => ctx.journal('edge').observeTrial(borderCmd, 'verified',
    { from: T, to: T + 100 }, T + 100), fail('work_scope', 403));

  // Kitchen has no probe principal and its trials stay in its own scope.
  const kitchenTrial = ctx.desk.createTrial(ctx.auth('organizer'), 'kitchen', {
    requestId: 'kitchen-trial', terminal: 'kitchen-probe', purposes: ['present'], duration: 10_000,
  }).trial;
  assert.equal(ctx.desk.trialJobs(ctx.auth('kitchen-edge'), 'kitchen').jobs[0].body.trial, kitchenTrial);
  assert.throws(() => ctx.desk.trialJobs(ctx.auth(tasting + '-edge'), 'kitchen'),
    fail('controller_scope', 403));
  assert.throws(() => ctx.desk.trial(ctx.auth('probe'), tasting, kitchenTrial),
    fail('trial_unknown', 404));
});

test('HTTP routes wire the trial flow and the literal work queue precedes the trial id route', async (t) => {
  const ctx = setup(t);
  const server = serve(ctx.desk);
  const url = await bind(server);
  t.after(async () => { await disconnect(server); });
  const call = venueApi(url);
  const loc = site;

  const created = await call(loc + '/trials', ctx.auth('organizer'), trialInput());
  assert.equal(created.status, 201);
  const trial = created.data.trial;
  const list = await call(loc + '/trials?limit=1', ctx.auth('organizer'));
  assert.equal(list.status, 200);
  assert.equal(list.data.trials.length, 1);
  assert.equal(list.data.trials[0].id, trial);
  assert.equal(list.data.nextCursor, null);

  // /trials/work must resolve to the controller queue, not the /trials/:id report.
  const queue = await call(loc + '/trials/work?limit=10', ctx.auth('tasting-edge'));
  assert.equal(queue.status, 200);
  assert.equal(queue.data.jobs[0].body.trial, trial);
  const byId = await call(loc + '/trials/' + trial + '/work', ctx.auth('tasting-edge'));
  assert.equal(byId.data.command.body.plane, 'edge');

  const packet = ctx.journal('edge').observeTrial(queue.data.jobs[0], 'verified',
    { from: ctx.now, to: ctx.now + 1 }, ctx.now + 1);
  // The HTTP clock is the same frozen fixture clock; advance the desk clock via ctx.
  ctx.advance(1);
  const posted = await call(loc + '/trial-observations', ctx.auth('tasting-edge'), packet);
  assert.equal(posted.status, 201, JSON.stringify(posted.data));

  const report = await call(loc + '/trials/' + trial, ctx.auth('organizer'));
  assert.equal(report.status, 200);
  assert.equal(report.data.status, 'waiting_evidence');

  const decision = await call(loc + '/trials/' + trial + '/decision', ctx.auth('probe'), ctx.slides);
  assert.equal(decision.status, 200);
  assert.equal(decision.data.reason, 'verification_pending');

  const commands = await call(loc + '/trials/' + trial + '/commands/edge', ctx.auth('reviewer'));
  assert.equal(commands.status, 200);
  assert.equal(commands.data.accept.body.kind, 'trial');
  assert.equal(commands.data.accept.body.trial, trial);
  const evidence = await call(loc + '/trials/' + trial + '/evidence/edge?limit=10', ctx.auth('reviewer'));
  assert.equal(evidence.status, 200);
  assert.equal(evidence.data.records.length, 1);
  assert.equal(evidence.data.records[0].signed.body.coverFrom, ctx.now - 1);

  const forbidden = await call(loc + '/trials/' + trial + '/promote', ctx.auth('lead'),
    { requestId: 'p', purposes: ['present'] });
  assert.equal(forbidden.status, 409);
  assert.equal(forbidden.data.error, 'trial_not_accepted');

  const missing = await call(loc + '/trials/nonexistent', ctx.auth('reviewer'));
  assert.equal(missing.status, 404);
  const noAuth = await call(loc + '/trials', ctx.auth('presenter'));
  assert.equal(noAuth.status, 403);
});

test('controller CLI inspects trial commands and signs interval receipts that the desk accepts', (t) => {
  const ctx = setup(t);
  const wall = Date.now();
  ctx.advance(wall - ctx.now);
  const trial = ctx.desk.createTrial(ctx.auth('organizer'), tasting,
    trialInput({ duration: 60_000 })).trial;
  const command = ctx.desk.trialJob(ctx.auth(tasting + '-edge'), tasting, trial).command;

  const registryFile = join(ctx.dir, 'registry.json');
  const keyFile = join(ctx.dir, 'edge.pem');
  const commandFile = join(ctx.dir, 'edge-command.json');
  const journalFile = join(ctx.dir, 'edge-cli.sqlite');
  writeFileSync(registryFile, JSON.stringify(ctx.config));
  writeFileSync(keyFile, ctx.key(tasting + '-edge').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { mode: 0o600 });
  writeFileSync(commandFile, JSON.stringify(command));
  const cli = join(import.meta.dirname, '..', 'attest', 'cli.js');

  const inspect = spawnSync(process.execPath, [cli, '--registry', registryFile, '--location', tasting,
    '--plane', 'edge', '--command', commandFile, '--inspect'], { encoding: 'utf8' });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).command.kind, 'trial');

  const coverTo = Date.now();
  const signed = spawnSync(process.execPath, [cli, '--registry', registryFile, '--key', keyFile,
    '--database', journalFile, '--location', tasting, '--plane', 'edge', '--command', commandFile,
    '--verdict', 'verified', '--cover-from', String(wall), '--cover-to', String(coverTo)],
  { encoding: 'utf8' });
  assert.equal(signed.status, 0, signed.stderr);
  const packet = JSON.parse(signed.stdout);
  assert.equal(packet.body.coverFrom, wall);
  assert.equal(packet.body.trial, trial);
  const accepted = ctx.desk.reportTrial(ctx.auth(tasting + '-edge'), tasting, packet);
  assert.equal(accepted.repeated, false);
  assert.equal(accepted.sequence, 1);
});

test('an expired trial is retired by the desk clock and its decisions stop', (t) => {
  const ctx = setup(t);
  const T = ctx.now;
  const trial = ctx.desk.createTrial(ctx.auth('organizer'), tasting,
    trialInput({ requestId: 'expiry-trial', duration: 1000 })).trial;
  assert.equal(ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides).reason,
    'verification_pending');
  ctx.advance(1000);
  const expired = ctx.desk.trialDecision(ctx.auth('probe'), tasting, trial, ctx.slides);
  assert.equal(expired.decision, 'deny');
  assert.equal(expired.reason, 'expired');
  const report = ctx.desk.trial(ctx.auth('reviewer'), tasting, trial);
  assert.equal(report.state, 'closing');
  assert.equal(report.status, 'retiring');
  assert.equal(ctx.desk.trialJob(ctx.auth(tasting + '-edge'), tasting, trial).phase, 'remove');
  const pool = ctx.pool();
  assert.equal(pool.trialClosing, 1);
  assert.equal(pool.available, 0, 'closing trial still fences its slot until both sides clear');
  assert.equal(T, ctx.now - 1000);
});
