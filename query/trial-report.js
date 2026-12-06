import { matchEndpoint } from '../perimeter/policy.js';
import { PLANES } from '../perimeter/registry.js';

function recordView(row) {
  return {
    seq: row.seq,
    phase: row.phase,
    verdict: row.verdict,
    coverFrom: row.cover_from,
    coverTo: row.cover_to,
    at: row.observed_at,
    receivedAt: row.received_at,
    digest: row.digest,
  };
}

function intervalOf(record) {
  return { from: record.coverFrom, to: record.coverTo, record };
}

// Merge inclusive intervals that overlap or touch, keeping the originating
// signed records attached so every merged span can be traced to receipts.
function mergeIntervals(intervals) {
  const sorted = intervals
    .filter((item) => item.from <= item.to)
    .sort((a, b) => (a.from === b.from ? a.to - b.to : a.from - b.from));
  const merged = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (last && item.from <= last.to) {
      if (item.to > last.to) last.to = item.to;
      last.items.push(item);
    } else {
      merged.push({ from: item.from, to: item.to, items: [item] });
    }
  }
  return merged;
}

function intersectMerged(edge, border) {
  const segments = [];
  let i = 0;
  let j = 0;
  while (i < edge.length && j < border.length) {
    const from = Math.max(edge[i].from, border[j].from);
    const to = Math.min(edge[i].to, border[j].to);
    if (from <= to) segments.push({ from, to, edgeSpan: edge[i], borderSpan: border[j] });
    if (edge[i].to < border[j].to) i += 1;
    else j += 1;
  }
  return segments;
}

function containingRecord(records, segment) {
  const candidates = records.filter((record) =>
    record.phase === 'accept' && record.verdict === 'verified' &&
    record.coverFrom <= segment.from && record.coverTo >= segment.to);
  if (!candidates.length) return null;
  return candidates.sort((a, b) => (a.coverTo === b.coverTo ? b.seq - a.seq : b.coverTo - a.coverTo))[0];
}

function planeState(ledger, trial, plane) {
  const rows = ledger.readTrialObservations(trial.id, plane);
  const records = rows.map(recordView);
  const latestRow = ledger.latestTrialObservation(trial.id, plane);
  const latest = latestRow ? recordView(latestRow) : null;
  return { rows, records, latest };
}

// Computes which signed coverage intervals genuinely overlap between the two
// control planes for the same trial generation and accept phase, and decides
// whether the current evidence can certify continuous two-side satisfaction.
export function buildTrialReport(ledger, trial, now) {
  const planes = {};
  for (const plane of PLANES) planes[plane] = planeState(ledger, trial, plane);

  const verified = {};
  const merged = {};
  for (const plane of PLANES) {
    verified[plane] = planes[plane].records.filter((record) =>
      record.phase === 'accept' && record.verdict === 'verified');
    merged[plane] = mergeIntervals(verified[plane].map(intervalOf));
  }

  const rawSegments = intersectMerged(merged.edge, merged.border);
  const deviations = PLANES.flatMap((plane) => planes[plane].records
    .filter((record) => record.phase === 'accept' && record.verdict === 'deviation')
    .map((record) => ({ plane, ...record })))
    .sort((a, b) => (a.at === b.at ? a.seq - b.seq : a.at - b.at));
  const lastDeviation = deviations.at(-1) ?? null;

  const overlaps = rawSegments.map((segment) => {
    const edgeRecord = containingRecord(planes.edge.records, segment);
    const borderRecord = containingRecord(planes.border.records, segment);
    const refs = {
      edge: edgeRecord ? { seq: edgeRecord.seq, at: edgeRecord.at, digest: edgeRecord.digest,
        coverFrom: edgeRecord.coverFrom, coverTo: edgeRecord.coverTo } : null,
      border: borderRecord ? { seq: borderRecord.seq, at: borderRecord.at, digest: borderRecord.digest,
        coverFrom: borderRecord.coverFrom, coverTo: borderRecord.coverTo } : null,
    };
    const certified = Boolean(refs.edge && refs.border);
    const afterDeviation = !lastDeviation ||
      (refs.edge && refs.border && refs.edge.at >= lastDeviation.at && refs.border.at >= lastDeviation.at);
    return {
      from: segment.from,
      to: segment.to,
      certified,
      afterDeviation,
      current: certified && afterDeviation,
      ...refs,
    };
  });

  const formalizations = ledger.formalizationsForTrial(trial.id).map((row) => ({
    id: row.id,
    purpose: row.purpose,
    services: JSON.parse(row.services),
    overlap: JSON.parse(row.overlap),
    evidence: JSON.parse(row.evidence),
    actor: row.actor,
    requestId: row.request_id,
    at: row.at,
  }));

  const blockers = [];
  let status;
  if (trial.state === 'closed') {
    status = 'closed';
  } else if (trial.state === 'closing') {
    status = 'retiring';
  } else {
    const missing = PLANES.filter((plane) => !planes[plane].latest || planes[plane].latest.phase !== 'accept');
    const deviant = PLANES.filter((plane) => planes[plane].latest?.phase === 'accept' &&
      planes[plane].latest.verdict === 'deviation');
    if (missing.length) {
      status = 'waiting_evidence';
      blockers.push({ code: 'evidence_missing', planes: missing });
    } else if (deviant.length) {
      status = 'reverify_required';
      const plane = deviant[0];
      blockers.push({
        code: 'unresolved_deviation',
        plane,
        sequence: planes[plane].latest.seq,
        at: planes[plane].latest.at,
        coverFrom: planes[plane].latest.coverFrom,
        coverTo: planes[plane].latest.coverTo,
        digest: planes[plane].latest.digest,
      });
    } else if (!overlaps.length) {
      status = 'waiting_evidence';
      blockers.push({
        code: 'no_interval_overlap',
        coverage: PLANES.map((plane) => ({
          plane,
          intervals: verified[plane].map(({ coverFrom, coverTo, seq }) => ({ seq, coverFrom, coverTo })),
        })),
      });
    } else {
      const current = overlaps.filter((segment) => segment.current);
      if (!current.length) {
        status = 'reverify_required';
        blockers.push({ code: 'coverage_not_continuous', overlaps: overlaps.map(segmentSummary) });
      } else {
        status = 'overlap_ready';
      }
    }
  }

  const currentOverlap = overlaps.filter((segment) => segment.current).at(-1) ?? null;
  const reverified = Boolean(lastDeviation) && status === 'overlap_ready' &&
    currentOverlap && currentOverlap.from >= lastDeviation.coverFrom;

  return {
    asOf: now,
    status,
    promotable: status === 'overlap_ready',
    blockers,
    coverage: Object.fromEntries(PLANES.map((plane) => [plane, planes[plane].records])),
    overlaps: overlaps.map(segmentSummary),
    currentOverlap: currentOverlap ? segmentSummary(currentOverlap) : null,
    deviations,
    lastDeviation: lastDeviation ? {
      plane: lastDeviation.plane, seq: lastDeviation.seq, at: lastDeviation.at,
      coverFrom: lastDeviation.coverFrom, coverTo: lastDeviation.coverTo, digest: lastDeviation.digest,
    } : null,
    reverified,
    formalizations,
  };
}

function segmentSummary(segment) {
  return {
    from: segment.from,
    to: segment.to,
    certified: segment.certified,
    afterDeviation: segment.afterDeviation,
    current: segment.current,
    edge: segment.edge,
    border: segment.border,
  };
}

export function trialReadiness(report, trial, now) {
  if (trial.state === 'closed') return { eligible: false, reason: 'trial_closed' };
  if (trial.state === 'closing') {
    return { eligible: false, reason: trial.retirement === 'expired' ? 'expired' : 'inactive' };
  }
  if (now >= trial.expires_at) return { eligible: false, reason: 'expired' };
  if (report.status === 'reverify_required') {
    const blocker = report.blockers[0];
    return { eligible: false, reason: blocker?.code === 'unresolved_deviation'
      ? 'isolation_deviation' : 'overlap_pending' };
  }
  if (report.status === 'waiting_evidence') {
    const code = report.blockers[0]?.code;
    return { eligible: false, reason: code === 'no_interval_overlap' ? 'overlap_pending' : 'verification_pending' };
  }
  return { eligible: true, reason: 'verified' };
}

export function trialView(ledger, row, now) {
  const report = buildTrialReport(ledger, row, now);
  return {
    id: row.id,
    location: row.location,
    actor: row.actor,
    requestId: row.request_id,
    terminal: row.terminal,
    purposes: JSON.parse(row.purposes),
    scope: JSON.parse(row.scope),
    state: row.state,
    slot: row.slot,
    generation: row.generation,
    address: JSON.parse(row.policy).address,
    policy: JSON.parse(row.policy),
    fingerprint: row.fingerprint,
    requestedAt: row.requested_at,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
    retiredAt: row.retired_at,
    closedAt: row.closed_at,
    retirement: row.retirement,
    ...report,
  };
}

export function trialDecision(ledger, row, target, now) {
  const report = buildTrialReport(ledger, row, now);
  const rule = trialReadiness(report, row, now);
  const policy = JSON.parse(row.policy);
  const matched = matchEndpoint(policy, target);
  const allowed = rule.eligible && Boolean(matched);
  return {
    trial: row.id,
    location: row.location,
    terminal: row.terminal,
    generation: row.generation,
    source: policy.address,
    target,
    assessedAt: now,
    expiresAt: row.expires_at,
    decision: allowed ? 'allow' : 'deny',
    reason: !rule.eligible ? rule.reason : matched ? 'authorized_service' : 'destination_denied',
    status: report.status,
    overlap: report.currentOverlap ? { from: report.currentOverlap.from, to: report.currentOverlap.to } : null,
    evidence: PLANES.map((plane) => {
      const latest = ledger.latestTrialObservation(row.id, plane);
      return latest ? {
        plane, phase: latest.phase, sequence: latest.seq, verdict: latest.verdict,
        coverFrom: latest.cover_from, coverTo: latest.cover_to, observedAt: latest.observed_at,
        digest: latest.digest,
      } : { plane, verdict: 'missing' };
    }),
  };
}
