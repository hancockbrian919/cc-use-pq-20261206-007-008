import { fields, hex, identifier, integer, invalid, list, refuse } from '../service/contracts.js';
import { locationOf, PLANES, readRegistry } from '../perimeter/registry.js';
import { addressAt } from '../perimeter/ip.js';
import { checkJob, checkDecision, decodeTrialObservation, signDecision } from '../attest/wire.js';
import { buildTrialReport } from './trial-report.js';

export function certifyTrialAcceptance(ledger, issuer, row, now) {
  const report = buildTrialReport(ledger, row, now);
  const formalizations = ledger.formalizationsForTrial(row.id);
  if (report.status !== 'overlap_ready' && formalizations.length === 0) {
    refuse(409, 'trial_not_accepted', 'trial acceptance is not yet proven',
      { status: report.status, blockers: report.blockers });
  }
  const overlap = report.currentOverlap ?? report.formalizations.at(-1)?.overlap ?? null;
  if (!overlap) refuse(409, 'trial_not_accepted', 'trial acceptance has no certifiable overlap');
  const proofs = PLANES.map((plane) => {
    const sequence = overlap[plane]?.seq;
    const item = sequence ? ledger.trialObservation(row.id, plane, sequence) : ledger.latestTrialObservation(row.id, plane);
    if (!item) throw new Error('missing trial evidence for ' + plane);
    return {
      command: ledger.trialWork(row.id, plane, 'accept'),
      observation: JSON.parse(item.packet),
      observedAt: item.observed_at,
      receivedAt: item.received_at,
      digest: item.digest,
    };
  });
  const body = {
    version: 1,
    type: 'trial-acceptance',
    trial: row.id,
    location: row.location,
    terminal: row.terminal,
    slot: row.slot,
    generation: row.generation,
    fingerprint: row.fingerprint,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    asOf: now,
    status: report.status,
    overlap: { from: overlap.from, to: overlap.to },
    formalizations: formalizations.map((item) => ({
      purpose: item.purpose, services: JSON.parse(item.services), at: item.at, requestId: item.request_id,
    })),
    proofs,
  };
  return signDecision(issuer, body);
}

function verifyTrialProof(registry, location, body, plane, proof) {
  fields(proof, ['command', 'observation', 'observedAt', 'receivedAt', 'digest'], 'trial proof');
  const controller = location.controllers.get(plane);
  const commandDigest = checkJob(registry.issuer, proof.command);
  const job = proof.command.body;
  if (job.v !== 1 || job.kind !== 'trial' || job.plane !== plane || job.controller !== controller.id ||
      job.phase !== 'accept' || job.location !== location.id || job.trial !== body.trial ||
      job.generation !== body.generation || job.fingerprint !== body.fingerprint ||
      job.address !== addressAt(location.subnet, body.slot) || job.policy === null ||
      job.validUntil !== body.expiresAt || job.issuedAt !== body.startedAt) {
    invalid('trial instruction differs from this acceptance certificate');
  }
  const { body: record, digest } = decodeTrialObservation(controller.key, proof.observation);
  if (record.controller !== controller.id || record.location !== location.id || record.plane !== plane ||
      record.trial !== body.trial || record.generation !== job.generation || record.phase !== 'accept' ||
      record.verdict !== 'verified' || record.commandHash !== commandDigest ||
      record.at !== proof.observedAt || digest !== proof.digest ||
      record.at < job.issuedAt || record.at > body.asOf ||
      record.coverFrom < job.issuedAt || record.coverTo > record.at) {
    invalid('signed trial observation differs from this acceptance certificate');
  }
  return {
    plane,
    sequence: record.seq,
    coverFrom: record.coverFrom,
    coverTo: record.coverTo,
    at: record.at,
    digest,
  };
}

export function verifyTrialAcceptance(config, packet) {
  const registry = readRegistry(config);
  const digest = checkDecision(registry.issuer, packet);
  const { body } = packet;
  fields(body, ['version', 'type', 'trial', 'location', 'terminal', 'slot', 'generation', 'fingerprint',
    'startedAt', 'expiresAt', 'asOf', 'status', 'overlap', 'formalizations', 'proofs'],
  'trial acceptance certificate');
  if (body.version !== 1 || body.type !== 'trial-acceptance') invalid('unsupported trial certificate');
  const location = locationOf(registry, identifier(body.location, 'location'));
  const slot = integer(body.slot, 1, location.subnet.hosts, 'slot');
  if (location.spareSlots.includes(slot)) invalid('cannot certify a reserved slot');
  identifier(body.trial, 'trial');
  identifier(body.terminal, 'acceptance terminal');
  integer(body.generation, 1, Number.MAX_SAFE_INTEGER, 'generation');
  hex(body.fingerprint, 'policy fingerprint');
  integer(body.startedAt, 0, Number.MAX_SAFE_INTEGER, 'startedAt');
  integer(body.expiresAt, body.startedAt + 1, Number.MAX_SAFE_INTEGER, 'expiresAt');
  integer(body.asOf, body.startedAt, Number.MAX_SAFE_INTEGER, 'asOf');
  if (!body.overlap || !Number.isSafeInteger(body.overlap.from) || !Number.isSafeInteger(body.overlap.to) ||
      body.overlap.from > body.overlap.to) invalid('certificate overlap is invalid');
  const proofs = list(body.proofs, 2, 2, 'trial proofs');
  const evidence = PLANES.map((plane, index) => verifyTrialProof(registry, location, body, plane, proofs[index]));
  for (const item of evidence) {
    const segment = item;
    if (segment.coverFrom > body.overlap.from || segment.coverTo < body.overlap.to) {
      invalid('proof coverage does not contain the certified overlap');
    }
  }
  const overlapFrom = Math.max(evidence[0].coverFrom, evidence[1].coverFrom);
  const overlapTo = Math.min(evidence[0].coverTo, evidence[1].coverTo);
  if (overlapFrom > overlapTo || overlapFrom !== body.overlap.from || overlapTo !== body.overlap.to) {
    invalid('certified overlap is not the exact intersection of the two coverages');
  }
  return {
    digest,
    trial: body.trial,
    location: body.location,
    terminal: body.terminal,
    address: addressAt(location.subnet, slot),
    generation: body.generation,
    overlap: { from: overlapFrom, to: overlapTo },
    evidence,
    formalizations: body.formalizations,
    asOf: body.asOf,
  };
}
