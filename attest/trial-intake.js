import { refuse } from '../service/contracts.js';
import { PLANES } from '../perimeter/registry.js';
import { commandHash, decodeTrialObservation } from './wire.js';

export function acceptTrialObservation(ledger, location, controller, envelope, now) {
  const { body, digest } = decodeTrialObservation(controller.key, envelope);
  if (body.location !== location.id || body.controller !== controller.id || body.plane !== controller.plane) {
    refuse(403, 'observation_scope', 'trial observation does not name the authenticated controller and its location');
  }
  const row = ledger.getTrial(body.trial);
  if (!row || row.location !== location.id || row.generation !== body.generation) {
    refuse(409, 'trial_unknown', 'observation does not match this acceptance run generation');
  }
  const known = ledger.trialObservation(row.id, controller.plane, body.seq);
  if (known?.digest === digest) return { repeated: true, trial: row.id, sequence: body.seq };
  const latest = ledger.latestTrialObservation(row.id, controller.plane);
  if (known || (latest && (latest.seq >= body.seq || latest.observed_at > body.at))) {
    refuse(409, 'observation_stale', 'sequence and observation time cannot overwrite more recent evidence');
  }
  if ((row.state === 'active' && body.phase !== 'accept') ||
      (row.state === 'closing' && body.phase !== 'remove') ||
      row.state === 'closed') {
    refuse(409, 'phase_ended', 'trial observation no longer belongs to the current phase');
  }
  const command = ledger.trialWork(row.id, controller.plane, body.phase);
  if (!command || body.commandHash !== commandHash(command.body)) {
    refuse(409, 'command_mismatch', 'trial observation must identify the exact signed instruction');
  }
  if (body.at < command.body.issuedAt || body.at > now + location.skew) {
    refuse(422, 'observation_time', 'observation time is outside the authorized window');
  }
  if (body.coverFrom < command.body.issuedAt) {
    refuse(422, 'coverage_time', 'covered interval starts before the acceptance instruction was issued');
  }
  if (body.coverTo > body.at) {
    refuse(422, 'coverage_time', 'covered interval ends after the observation was signed');
  }
  if (body.phase === 'remove' && body.at > now) {
    refuse(422, 'observation_time', 'future removal cannot certify that the acceptance address is clean');
  }
  if (body.phase === 'accept' && body.at >= row.expires_at) {
    refuse(422, 'observation_time', 'acceptance was observed after the trial authorization ended');
  }
  if (body.phase === 'accept' && body.coverTo > row.expires_at) {
    refuse(422, 'coverage_time', 'covered interval extends beyond the trial authorization');
  }

  ledger.saveTrialObservation(body, digest, { body, signature: envelope.signature }, now);
  ledger.trialAudit(row, controller.id, 'trial_observed', {
    plane: body.plane, phase: body.phase, seq: body.seq, verdict: body.verdict,
    coverFrom: body.coverFrom, coverTo: body.coverTo, digest,
  }, now);

  if (body.phase === 'remove' && PLANES.every((plane) => {
    const item = ledger.latestTrialObservation(row.id, plane);
    return item?.phase === 'remove' && item.verdict === 'cleared';
  })) {
    ledger.closeTrial(row.id, row.retirement ?? 'close', now);
    ledger.trialAudit(ledger.getTrial(row.id), 'desk', 'trial_released',
      { slot: row.slot, generation: row.generation }, now);
  }
  return { repeated: false, trial: row.id, sequence: body.seq };
}
