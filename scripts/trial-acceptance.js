import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControllerJournal } from '../attest/controller.js';
import { readRegistry } from '../perimeter/registry.js';
import { verifyTrialAcceptance } from '../query/trial-cert.js';
import { bind, disconnect, venueApi } from '../samples/client.js';
import { localVenue, tasting, time as T0 } from '../samples/venue.js';
import { createDesk } from '../service/desk.js';
import { serve } from '../service/http.js';

// End-to-end 试通验收 scenario for the tasting-area controllers:
//  1. operations opens a restricted path for the dedicated probe endpoint,
//  2. both control sides sign interval coverage; one side starts late,
//  3. synthetic decisions prove positive allow and other-destination deny,
//  4. a credible deviation before opening forces re-verification,
//  5. fresh two-side overlap lets the approver formalize one purpose only,
//  6. the trial path is cleaned up and ordinary guests use the formalized purpose,
//  7. the trial-only extra scope (checkin/kiosk) is refused for guest approval.
const venue = localVenue();
const folder = await mkdtemp(join(tmpdir(), 'venue-trial-'));
const site = '/v1/locations/' + tasting;
let now = T0;
let desk;
let server;
const journals = new Map();
try {
  desk = createDesk({
    config: venue.config, issuer: venue.authority.privateKey,
    database: join(folder, 'desk.sqlite'), clock: () => now,
  });
  server = serve(desk);
  const request = venueApi(await bind(server));
  const registry = readRegistry(venue.config);
  for (const [plane, controller] of registry.locations.get(tasting).controllers) {
    journals.set(plane, new ControllerJournal({
      database: join(folder, 'trial-' + plane + '.sqlite'),
      authority: venue.authority.publicKey, controller, location: tasting,
      privateKey: venue.key(tasting + '-' + plane).privateKey,
    }));
  }
  const advance = (ms) => { now += ms; };
  const at = (offset) => T0 + offset;

  async function trialObserve(plane, verdict, fromOffset, toOffset, atOffset = toOffset) {
    const when = at(atOffset);
    if (when > now) advance(when - now);
    const auth = venue.auth(tasting + '-' + plane);
    const queue = await request(site + '/trials/work', auth);
    assert.equal(queue.status, 200, JSON.stringify(queue.data));
    const command = queue.data.jobs[0];
    assert.ok(command, 'trial work queued for ' + plane);
    const packet = journals.get(plane).observeTrial(command, verdict,
      { from: at(fromOffset), to: at(toOffset) }, when);
    const result = await request(site + '/trial-observations', auth, packet);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result.data;
  }
  async function guestObserve(plane, verdict) {
    const auth = venue.auth(tasting + '-' + plane);
    const jobs = await request(site + '/work', auth);
    assert.equal(jobs.status, 200);
    const packet = journals.get(plane).observe(jobs.data.jobs[0], verdict, now);
    const result = await request(site + '/observations', auth, packet);
    assert.equal(result.status, 201, JSON.stringify(result.data));
  }
  const report = async (actor = 'organizer') =>
    (await request(site + '/trials/' + trialId, venue.auth(actor))).data;
  const probeDecision = async (endpoint) =>
    (await request(site + '/trials/' + trialId + '/decision', venue.auth('probe'), endpoint)).data;

  // 1. Open the trial for the dedicated acceptance endpoint.
  const opened = await request(site + '/trials', venue.auth('organizer'), {
    requestId: 'trial-acceptance-008', terminal: 'probe',
    purposes: ['present', 'checkin'], duration: 60_000,
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const trialId = opened.data.trial;
  const openedReport = await report();
  assert.equal(openedReport.address, '10.42.0.1');
  assert.deepEqual(openedReport.scope.map((s) => s.purpose).sort(), ['checkin', 'present']);

  // 2. Edge covers first; border starts late. The genuine overlap is [1200,1500].
  await trialObserve('edge', 'verified', 100, 1500, 1500);
  advance(500);
  await trialObserve('border', 'verified', 1200, 2000, 2000);
  let field = await report('reviewer');
  assert.equal(field.status, 'overlap_ready', JSON.stringify(field.blockers));
  const firstOverlap = { ...field.currentOverlap };
  assert.deepEqual([firstOverlap.from, firstOverlap.to], [at(1200), at(1500)]);
  const lateSide = firstOverlap.border.coverFrom > firstOverlap.edge.coverFrom ? 'border' : 'edge';
  assert.equal(lateSide, 'border');

  // 3. Synthetic traffic: positive destinations allowed, other destinations denied.
  const synthetic = {
    slides: await probeDecision(venue.slides),
    schedule: await probeDecision(venue.schedule),
    kiosk: await probeDecision(venue.kiosk),
    management: await probeDecision(venue.management),
    wrongPort: await probeDecision({ ...venue.slides, port: 80 }),
  };
  assert.equal(synthetic.slides.decision, 'allow');
  assert.equal(synthetic.schedule.decision, 'allow');
  assert.equal(synthetic.kiosk.decision, 'allow');
  assert.equal(synthetic.management.decision, 'deny');
  assert.equal(synthetic.management.reason, 'destination_denied');
  assert.equal(synthetic.wrongPort.reason, 'destination_denied');

  // 4. A credible deviation arrives before formal opening. The old overlap is
  //    historically real but can no longer certify the phase; promotion is blocked.
  advance(600);
  await trialObserve('border', 'deviation', 2000, 2600, 2600);
  field = await report('lead');
  assert.equal(field.status, 'reverify_required');
  assert.equal(field.blockers[0].code, 'unresolved_deviation');
  const deviation = { ...field.lastDeviation };
  const underDeviation = await probeDecision(venue.slides);
  assert.equal(underDeviation.reason, 'isolation_deviation');
  const blockedPromotion = await request(site + '/trials/' + trialId + '/promote',
    venue.auth('lead'), { requestId: 'promote-present-008', purposes: ['present'] });
  assert.equal(blockedPromotion.status, 409);
  assert.equal(blockedPromotion.data.error, 'trial_not_accepted');

  // 5. Re-verification with fresh coverage after the deviation on both sides.
  advance(400);
  await trialObserve('edge', 'verified', 2600, 3000, 3000);
  advance(400);
  await trialObserve('border', 'verified', 2600, 3400, 3400);
  field = await report('reviewer');
  assert.equal(field.status, 'overlap_ready');
  assert.equal(field.reverified, true);
  const newOverlap = { ...field.currentOverlap };
  assert.deepEqual([newOverlap.from, newOverlap.to], [at(2600), at(3000)]);
  assert.deepEqual([newOverlap.edge.seq, newOverlap.border.seq], [2, 3]);

  // 6. Approver formalizes only 'present'; checkin stays trial-only.
  const promoted = await request(site + '/trials/' + trialId + '/promote', venue.auth('lead'),
    { requestId: 'promote-present-008', purposes: ['present'] });
  assert.equal(promoted.status, 201, JSON.stringify(promoted.data));
  const formalPurpose = promoted.data.promoted[0];
  assert.equal(formalPurpose.purpose, 'present');
  assert.deepEqual(formalPurpose.services.map((s) => s.id), ['schedule', 'slides']);

  const certificate = await request(site + '/trials/' + trialId + '/certificate',
    venue.auth('reviewer'), {});
  assert.equal(certificate.status, 200, JSON.stringify(certificate.data));
  const verified = verifyTrialAcceptance(venue.config, certificate.data);
  assert.deepEqual(verified.overlap, { from: at(2600), to: at(3000) });

  // The dedicated trial endpoint still makes real judgments on its temporary scope.
  const trialAfter = {
    slides: await probeDecision(venue.slides),
    kiosk: await probeDecision(venue.kiosk),
    management: await probeDecision(venue.management),
  };
  assert.equal(trialAfter.slides.decision, 'allow');
  assert.equal(trialAfter.kiosk.decision, 'allow');
  assert.equal(trialAfter.management.decision, 'deny');

  // 7. Close and clean the trial so the address generation can be reused by guests.
  advance(200);
  const closed = await request(site + '/trials/' + trialId + '/close', venue.auth('organizer'),
    { requestId: 'close-008' });
  assert.equal(closed.status, 201);
  advance(400);
  await trialObserve('edge', 'cleared', 3600, 4000, 4000);
  advance(500);
  await trialObserve('border', 'cleared', 3600, 4500, 4500);
  assert.equal((await report('reviewer')).state, 'closed');

  // 8. Ordinary participants run the formal guest path with their own credentials.
  advance(500);
  const guestRequest = await request(site + '/grants', venue.auth('presenter'), {
    requestId: 'guest-present-008', terminal: 'guest-present-008',
    purpose: 'present', services: ['slides'], duration: 60_000,
  });
  assert.equal(guestRequest.status, 201);
  const guestGrant = guestRequest.data.grant;
  const guestApprove = await request(site + '/grants/' + guestGrant + '/approve',
    venue.auth('lead'), { requestId: 'guest-approve-008' });
  assert.equal(guestApprove.status, 201, JSON.stringify(guestApprove.data));
  const guestInspect = (await request(site + '/grants/' + guestGrant, venue.auth('presenter'))).data;
  assert.equal(guestInspect.generation, 2);
  assert.deepEqual(guestInspect.policy.services.map((s) => s.id), ['slides']);
  await guestObserve('edge', 'verified');
  await guestObserve('border', 'verified');
  const guestSlides = (await request(site + '/grants/' + guestGrant + '/decision',
    venue.auth('presenter'), venue.slides)).data;
  const guestSchedule = (await request(site + '/grants/' + guestGrant + '/decision',
    venue.auth('presenter'), venue.schedule)).data;
  const guestManagement = (await request(site + '/grants/' + guestGrant + '/decision',
    venue.auth('presenter'), venue.management)).data;
  assert.equal(guestSlides.decision, 'allow');
  assert.equal(guestSlides.generation, 2);
  assert.equal(guestSchedule.reason, 'destination_denied');
  assert.equal(guestManagement.decision, 'deny');

  // The trial-only extra scope cannot be inherited: checkin/kiosk is not formalized.
  const extraRequest = await request(site + '/grants', venue.auth('partner'), {
    requestId: 'guest-checkin-008', terminal: 'guest-checkin-008',
    purpose: 'checkin', services: ['kiosk'], duration: 60_000,
  });
  assert.equal(extraRequest.status, 201);
  const extraApprove = await request(site + '/grants/' + extraRequest.data.grant + '/approve',
    venue.auth('lead'), { requestId: 'guest-checkin-approve-008' });
  assert.equal(extraApprove.status, 409);
  assert.equal(extraApprove.data.error, 'purpose_not_formalized');

  console.log(JSON.stringify({
    acceptance: 'trial-acceptance-008',
    timeline: { baseAt: T0, units: 'unix-ms' },
    evidenceOverlap: {
      first: {
        segment: { from: firstOverlap.from, to: firstOverlap.to },
        lateSide,
        edge: { seq: firstOverlap.edge.seq, covers: [firstOverlap.edge.coverFrom, firstOverlap.edge.coverTo] },
        border: { seq: firstOverlap.border.seq, covers: [firstOverlap.border.coverFrom, firstOverlap.border.coverTo] },
        explanation: '两侧签名覆盖区间的真实交集；border 开始较晚，交叠只覆盖 [1200,1500]。',
      },
      deviation: {
        plane: deviation.plane, seq: deviation.seq, covers: [deviation.coverFrom, deviation.coverTo],
        at: deviation.at,
        whyReverify: '正式开放前同一验收阶段出现可信偏差，旧交叠不能证明切开后隔离连续有效，必须以偏差之后两侧新的覆盖记录重新交叠。',
      },
      reverified: {
        segment: { from: newOverlap.from, to: newOverlap.to },
        edge: { seq: newOverlap.edge.seq, covers: [newOverlap.edge.coverFrom, newOverlap.edge.coverTo] },
        border: { seq: newOverlap.border.seq, covers: [newOverlap.border.coverFrom, newOverlap.border.coverTo] },
      },
      certificateDigest: verified.digest,
      certificateOverlap: verified.overlap,
    },
    syntheticTraffic: {
      positive: { slides: synthetic.slides.decision, schedule: synthetic.schedule.decision, kiosk: synthetic.kiosk.decision },
      forbidden: { management: synthetic.management.reason, wrongPort: synthetic.wrongPort.reason },
    },
    formalOpening: {
      promotedPurposes: promoted.data.promoted.map((p) => ({
        purpose: p.purpose,
        services: p.services.map((s) => s.id + '@' + s.address + ':' + s.port),
        overlap: p.overlap,
      })),
      trialEndpointNowPermitted: {
        'probe->slides': trialAfter.slides.decision,
        'probe->kiosk(trial-only scope)': trialAfter.kiosk.decision,
        'probe->management': trialAfter.management.reason,
      },
      guestsNowPermitted: {
        'presenter->slides': guestSlides.decision,
        'presenter->schedule(not in grant scope)': guestSchedule.reason,
        'presenter->management': guestManagement.decision,
        'partner->checkin/kiosk approval': extraApprove.data.error,
      },
      inheritance: '来宾 present 策略仅含本次申请的 slides；试通端临时使用的 checkin/kiosk 未进入任何来宾授权，checkin 目的在正式化前不可批准。',
    },
  }, null, 2));
} finally {
  if (server?.listening) await disconnect(server);
  for (const controller of journals.values()) controller.close();
  desk?.close();
  await rm(folder, { recursive: true, force: true });
}
