import { randomUUID } from 'node:crypto';
import { canonical, fields, hash, identifier, integer, refuse, sortedIds } from '../service/contracts.js';
import { addressAt } from '../perimeter/ip.js';
import { signedJob } from '../attest/wire.js';
import { buildTrialReport } from '../query/trial-report.js';

function chooseTrialSlot(ledger, location) {
  const unavailable = new Set([...location.spareSlots, ...ledger.occupiedSlots(location.id)]);
  for (let slot = 1; slot <= location.subnet.hosts; slot += 1) {
    if (!unavailable.has(slot)) return slot;
  }
  refuse(409, 'pool_full', 'no proven clean address is available for the acceptance endpoint');
}

function purposeServices(registry, location, purposeId) {
  return location.purposes.get(purposeId).services.map((name) => {
    const service = registry.services.get(name);
    return { id: service.id, address: service.address, port: service.port };
  });
}

export function queueTrialWork(ledger, key, location, row, phase, now) {
  const policy = JSON.parse(row.policy);
  for (const device of location.controllers.values()) {
    const command = {
      v: 1,
      kind: 'trial',
      controller: device.id,
      plane: device.plane,
      phase,
      trial: row.id,
      generation: row.generation,
      location: location.id,
      fingerprint: row.fingerprint,
      issuedAt: now,
      validUntil: phase === 'accept' ? row.expires_at : null,
      policy: phase === 'accept' ? policy : null,
      address: policy.address,
    };
    ledger.saveTrialWork(row.id, device.plane, phase, signedJob(key, command));
  }
}

export function openTrial(ledger, key, registry, location, actor, payload, now) {
  fields(payload, ['requestId', 'terminal', 'purposes', 'duration'], 'trial request');
  const demand = {
    requestId: identifier(payload.requestId, 'trial request ID'),
    terminal: identifier(payload.terminal, 'acceptance terminal'),
    purposes: sortedIds(payload.purposes, 8, 'trial purposes'),
    duration: integer(payload.duration, 1000, 86_400_000, 'duration'),
  };
  const prior = ledger.byTrialRequest(location.id, actor.id, demand.requestId);
  if (prior) {
    if (canonical(JSON.parse(prior.request)) !== canonical(demand)) {
      refuse(409, 'request_collision', 'trial request ID is already bound to a different acceptance run');
    }
    return { repeated: true, trial: prior.id };
  }
  if (ledger.trialByTerminal(location.id, demand.terminal) ||
      ledger.byTerminal(location.id, demand.terminal)) {
    refuse(409, 'terminal_pending', 'acceptance terminal already has an open trial or request in this location');
  }

  const scope = [];
  const endpoints = new Map();
  for (const purposeId of demand.purposes) {
    const purpose = location.purposes.get(purposeId);
    if (!purpose) refuse(422, 'purpose_denied', 'purpose is not available in this location', { purpose: purposeId });
    if (demand.duration > purpose.maxDuration) {
      refuse(422, 'duration_denied', 'trial duration exceeds a purpose maximum', { purpose: purposeId });
    }
    const services = purposeServices(registry, location, purposeId);
    scope.push({ purpose: purposeId, services });
    for (const service of services) endpoints.set(service.id + ':' + service.port, service);
  }

  const id = randomUUID();
  const slot = chooseTrialSlot(ledger, location);
  const generation = ledger.nextAllocationGeneration(location.id, slot);
  const address = addressAt(location.subnet, slot);
  const policy = {
    kind: 'trial',
    trial: id,
    location: location.id,
    subject: actor.id,
    terminal: demand.terminal,
    purposes: scope,
    services: [...endpoints.values()].sort((a, b) =>
      a.id === b.id ? a.port - b.port : a.id < b.id ? -1 : 1),
    generation,
    address,
    network: location.subnet.cidr,
    defaultDecision: 'deny',
  };
  const fingerprint = hash(canonical(policy));
  const expiresAt = now + demand.duration;
  ledger.openTrial(id, location.id, actor.id, demand, scope, policy, fingerprint, slot, generation, now, expiresAt);
  const row = ledger.getTrial(id);
  queueTrialWork(ledger, key, location, row, 'accept', now);
  ledger.trialAudit(row, actor.id, 'trial_opened', {
    terminal: demand.terminal, purposes: demand.purposes, slot, generation,
    address, expiresAt, fingerprint,
  }, now);
  return { repeated: false, trial: id };
}

export function drainExpiredTrials(ledger, key, location, now) {
  for (const expired of ledger.expiredTrials(location.id, now)) {
    ledger.retireTrial(expired.id, 'expired', now);
    const row = ledger.getTrial(expired.id);
    queueTrialWork(ledger, key, location, row, 'remove', now);
    ledger.trialAudit(row, 'desk-clock', 'trial_retirement_started',
      { reason: 'expired', generation: row.generation }, now);
  }
}

export function applyTrialAction(ledger, key, location, row, actor, operation, payload, now) {
  fields(payload, ['requestId'], 'trial action');
  const requestId = identifier(payload.requestId, 'action request ID');
  const prior = ledger.trialAction(row.id, actor.id, requestId);
  if (prior) {
    if (prior.operation !== operation) refuse(409, 'action_collision', 'action ID is already bound');
    return { repeated: true, ...JSON.parse(prior.result) };
  }
  if (operation === 'close') {
    if (row.state !== 'active') {
      refuse(409, 'trial_state', 'trial cannot be closed in its current state');
    }
    ledger.retireTrial(row.id, 'close', now);
    queueTrialWork(ledger, key, location, ledger.getTrial(row.id), 'remove', now);
    ledger.trialAudit(row, actor.id, 'trial_closing', { reason: 'close', generation: row.generation }, now);
  } else {
    refuse(400, 'invalid_input', 'unsupported trial action');
  }
  const result = { trial: row.id, state: ledger.getTrial(row.id).state };
  ledger.saveTrialAction(row.id, actor.id, requestId, operation, payload, result);
  return { repeated: false, ...result };
}

export function promoteTrial(ledger, registry, location, row, actor, payload, now) {
  fields(payload, ['requestId', 'purposes'], 'trial promotion');
  const requestId = identifier(payload.requestId, 'promotion request ID');
  const wanted = sortedIds(payload.purposes, 8, 'promoted purposes');
  const prior = ledger.trialAction(row.id, actor.id, requestId);
  if (prior) {
    if (prior.operation !== 'promote') refuse(409, 'action_collision', 'action ID is already bound');
    return { repeated: true, ...JSON.parse(prior.result) };
  }
  if (row.state !== 'active') {
    refuse(409, 'trial_closed', 'a closed trial cannot be converted to formal service');
  }
  const report = buildTrialReport(ledger, row, now);
  if (!report.promotable) {
    refuse(409, 'trial_not_accepted',
      'field evidence does not prove the same phase continuously satisfied both control sides',
      { status: report.status, blockers: report.blockers });
  }
  const trialPurposes = JSON.parse(row.purposes);
  for (const purposeId of wanted) {
    if (!trialPurposes.includes(purposeId)) {
      refuse(422, 'purpose_not_in_trial', 'purpose was not covered by this acceptance run', { purpose: purposeId });
    }
    if (ledger.formalization(location.id, purposeId)) {
      refuse(409, 'purpose_already_formalized', 'purpose is already open for formal guest service',
        { purpose: purposeId });
    }
  }

  const overlap = report.currentOverlap;
  const evidence = {
    overlap: { from: overlap.from, to: overlap.to },
    planes: ['edge', 'border'].map((plane) => ({
      plane,
      sequence: overlap[plane].seq,
      at: overlap[plane].at,
      digest: overlap[plane].digest,
    })),
  };
  const promoted = [];
  for (const purposeId of wanted) {
    const services = purposeServices(registry, location, purposeId);
    const record = {
      id: randomUUID(),
      trialId: row.id,
      location: location.id,
      purpose: purposeId,
      services,
      overlap: { from: overlap.from, to: overlap.to },
      evidence,
      actor: actor.id,
      requestId,
      at: now,
    };
    ledger.saveFormalization(record);
    promoted.push({ purpose: purposeId, services, at: now, requestId, overlap: record.overlap });
    ledger.trialAudit(row, actor.id, 'purpose_formalized', {
      purpose: purposeId,
      services: services.map((item) => item.id),
      overlap: record.overlap,
    }, now);
  }
  ledger.trialAudit(row, actor.id, 'trial_promoted', { purposes: wanted }, now);
  const result = {
    trial: row.id,
    state: row.state,
    promoted,
    overlap: { from: overlap.from, to: overlap.to },
    status: 'overlap_ready',
  };
  ledger.saveTrialAction(row.id, actor.id, requestId, 'promote', payload, result);
  return { repeated: false, ...result };
}
