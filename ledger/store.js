import { DatabaseSync } from 'node:sqlite';
import { integer, refuse, RequestProblem } from '../service/contracts.js';
import { schema } from './schema.js';

export class DeskStore {
  #db;
  #statements = new Map();

  constructor(path, fingerprint) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      this.#transaction(() => {
        const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
        if (version === 0) {
          const other = this.#db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
          if (other) throw new Error('database does not belong to this application');
          this.#db.exec(schema);
          this.#stmt('INSERT INTO controller_state VALUES(1,?,0)').run(fingerprint);
          this.#db.exec('PRAGMA user_version=2');
        } else if (version !== 2 || this.#stmt('SELECT registry FROM controller_state WHERE singleton=1').get()?.registry !== fingerprint) {
          throw new Error('ledger version or trusted registry differs from the existing database');
        }
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #stmt(sql) {
    if (!this.#statements.has(sql)) this.#statements.set(sql, this.#db.prepare(sql));
    return this.#statements.get(sql);
  }

  #transaction(work) {
    let began = false;
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      began = true;
      const reply = work();
      this.#db.exec('COMMIT');
      return reply;
    } catch (error) {
      if (began) this.#db.exec('ROLLBACK');
      if ((error.errcode & 255) === 5) refuse(503, 'ledger_busy', 'operation can be retried');
      throw error;
    }
  }

  run(wallTime, work) {
    integer(wallTime, 0, Number.MAX_SAFE_INTEGER - 172_800_000, 'system clock');
    return this.#transaction(() => {
      const { moment } = this.#stmt('SELECT moment FROM controller_state WHERE singleton=1').get();
      const now = Math.max(moment, wallTime);
      if (now !== moment) this.#stmt('UPDATE controller_state SET moment=? WHERE singleton=1').run(now);
      return work(now);
    });
  }

  withSavepoint(work) {
    this.#db.exec('SAVEPOINT operation');
    try {
      const result = work();
      this.#db.exec('RELEASE operation');
      return result;
    } catch (error) {
      if (!(error instanceof RequestProblem)) throw error;
      this.#db.exec('ROLLBACK TO operation; RELEASE operation');
      return error;
    }
  }

  close() {
    this.#db.close();
    this.#statements.clear();
  }

  get(id) {
    return this.#stmt('SELECT * FROM grants WHERE id=?').get(id);
  }

  byRequest(location, applicant, key) {
    return this.#stmt('SELECT * FROM grants WHERE location=? AND applicant=? AND request_id=?')
      .get(location, applicant, key);
  }

  byTerminal(location, terminal) {
    return this.#stmt("SELECT id FROM grants WHERE location=? AND terminal=? AND state!='closed'").get(location, terminal);
  }

  openRequest(id, location, actor, request, now) {
    this.#stmt(`
      INSERT INTO grants(id,location,applicant,terminal,request_id,request,requested_at,state)
      VALUES(?,?,?,?,?,?,?,'requested')
    `).run(id, location, actor, request.terminal, request.requestId, JSON.stringify(request), now);
  }

  occupied(location) {
    return this.#stmt("SELECT slot FROM grants WHERE location=? AND state IN ('installing','retiring')")
      .all(location).map(({ slot }) => slot);
  }

  slotOccupants(location) {
    return this.#stmt(`
      SELECT id,slot,generation,state,policy,expires_at,retirement FROM grants
      WHERE location=? AND state IN ('installing','retiring') ORDER BY slot
    `).all(location);
  }

  trialOccupants(location) {
    return this.#stmt(`
      SELECT id,terminal,slot,generation,state,policy,expires_at,retirement FROM trials
      WHERE location=? AND state IN ('active','closing') ORDER BY slot
    `).all(location);
  }

  pendingCount(location) {
    return this.#stmt("SELECT COUNT(*) AS total FROM grants WHERE location=? AND state='requested'").get(location).total;
  }

  readObservations(grant,plane,sequence,limit) {
    return this.#stmt(`
      SELECT seq,digest,received_at,packet FROM observations
      WHERE grant_id=? AND plane=? AND seq>? ORDER BY seq LIMIT ?
    `).all(grant,plane,sequence,limit);
  }

  nextGeneration(location, slot) {
    return this.#stmt('SELECT COALESCE(MAX(generation),0)+1 AS value FROM grants WHERE location=? AND slot=?')
      .get(location, slot).value;
  }

  nextAllocationGeneration(location, slot) {
    const grantGen = this.#stmt('SELECT COALESCE(MAX(generation),0) AS value FROM grants WHERE location=? AND slot=?')
      .get(location, slot).value;
    const trialGen = this.#stmt('SELECT COALESCE(MAX(generation),0) AS value FROM trials WHERE location=? AND slot=?')
      .get(location, slot).value;
    return Math.max(grantGen, trialGen) + 1;
  }

  install(id, slot, generation, policy, fingerprint, begins, until) {
    this.#stmt(`
      UPDATE grants SET state='installing',slot=?,generation=?,policy=?,fingerprint=?,approved_at=?,expires_at=?
      WHERE id=? AND state='requested'
    `).run(slot, generation, JSON.stringify(policy), fingerprint, begins, until, id);
  }

  retire(id, reason, now) {
    this.#stmt("UPDATE grants SET state='retiring', retirement=?, retired_at=? WHERE id=? AND state='installing'")
      .run(reason, now, id);
  }

  closeGrant(id, reason, now) {
    this.#stmt("UPDATE grants SET state='closed', retirement=COALESCE(retirement,?), closed_at=? WHERE id=?")
      .run(reason, now, id);
  }

  expired(location, now) {
    return this.#stmt(`
      SELECT * FROM grants WHERE location=? AND state='installing' AND expires_at<=?
      ORDER BY expires_at,id
    `).all(location, now);
  }

  action(id, actor, requestId) {
    return this.#stmt('SELECT * FROM actions WHERE grant_id=? AND actor=? AND request_id=?')
      .get(id, actor, requestId);
  }

  saveAction(id, actor, requestId, operation, payload, result) {
    this.#stmt('INSERT INTO actions VALUES(?,?,?,?,?,?)')
      .run(id, actor, requestId, operation, JSON.stringify(payload), JSON.stringify(result));
  }

  saveWork(id, plane, phase, envelope) {
    this.#stmt('INSERT INTO work VALUES(?,?,?,?)').run(id, plane, phase, JSON.stringify(envelope));
  }

  work(id, plane, phase) {
    const row = this.#stmt('SELECT packet FROM work WHERE grant_id=? AND plane=? AND phase=?').get(id, plane, phase);
    return row ? JSON.parse(row.packet) : null;
  }

  controllerJobs(location, plane, after, limit) {
    return this.#stmt(`
      SELECT w.packet,g.slot FROM work AS w JOIN grants AS g ON g.id=w.grant_id
      WHERE g.location=? AND w.plane=? AND g.slot>?
        AND ((g.state='installing' AND w.phase='install') OR (g.state='retiring' AND w.phase='remove'))
      ORDER BY g.slot LIMIT ?
    `).all(location,plane,after,limit);
  }

  observation(id, plane, seq) {
    return this.#stmt('SELECT * FROM observations WHERE grant_id=? AND plane=? AND seq=?').get(id, plane, seq);
  }

  latest(id, plane) {
    return this.#stmt('SELECT * FROM observations WHERE grant_id=? AND plane=? ORDER BY seq DESC LIMIT 1').get(id, plane);
  }

  saveObservation(record, fingerprint, envelope, now) {
    const { grant, plane, seq, phase, verdict, at } = record;
    this.#stmt('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?,?)')
      .run(grant, plane, seq, phase, verdict, at, now, fingerprint, JSON.stringify(envelope));
  }

  audit(row, actor, event, details, at) {
    this.#stmt('INSERT INTO audit(location,grant_id,actor,event,detail,at) VALUES(?,?,?,?,?,?)')
      .run(row.location,row.id,actor,event,JSON.stringify(details),at);
  }

  auditPage(location, grant, cursor, size) {
    if (grant === null) {
      return this.#stmt('SELECT * FROM audit WHERE location=? AND serial>? ORDER BY serial LIMIT ?').all(location,cursor,size);
    }
    return this.#stmt('SELECT * FROM audit WHERE grant_id=? AND serial>? ORDER BY serial LIMIT ?').all(grant,cursor,size);
  }

  grantPage(location, cursor, size, applicant = null) {
    if (applicant !== null) {
      return this.#stmt('SELECT rowid, * FROM grants WHERE location=? AND applicant=? AND rowid>? ORDER BY rowid LIMIT ?')
        .all(location, applicant, cursor, size);
    }
    return this.#stmt('SELECT rowid, * FROM grants WHERE location=? AND rowid>? ORDER BY rowid LIMIT ?').all(location,cursor,size);
  }

  byTrialRequest(location, actor, requestId) {
    return this.#stmt('SELECT * FROM trials WHERE location=? AND actor=? AND request_id=?')
      .get(location, actor, requestId);
  }

  trialByTerminal(location, terminal) {
    return this.#stmt("SELECT * FROM trials WHERE location=? AND terminal=? AND state!='closed'")
      .get(location, terminal);
  }

  getTrial(id) {
    return this.#stmt('SELECT * FROM trials WHERE id=?').get(id);
  }

  trialPage(location, cursor, size) {
    return this.#stmt('SELECT rowid, * FROM trials WHERE location=? AND rowid>? ORDER BY rowid LIMIT ?')
      .all(location, cursor, size);
  }

  occupiedSlots(location) {
    const grants = this.#stmt("SELECT slot FROM grants WHERE location=? AND state IN ('installing','retiring')").all(location)
      .map(({ slot }) => slot);
    const trials = this.#stmt("SELECT slot FROM trials WHERE location=? AND state IN ('active','closing')").all(location)
      .map(({ slot }) => slot);
    return [...new Set([...grants, ...trials])];
  }

  openTrial(id, location, actor, demand, scope, policy, fingerprint, slot, generation, now, expiresAt) {
    this.#stmt(`
      INSERT INTO trials(id,location,actor,request_id,terminal,purposes,scope,request,requested_at,state,
        slot,generation,policy,fingerprint,started_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?,?)
    `).run(id, location, actor, demand.requestId, demand.terminal, JSON.stringify(demand.purposes),
      JSON.stringify(scope), JSON.stringify(demand), now, slot, generation,
      JSON.stringify(policy), fingerprint, now, expiresAt);
  }

  retireTrial(id, reason, now) {
    this.#stmt("UPDATE trials SET state='closing', retirement=?, retired_at=? WHERE id=? AND state='active'")
      .run(reason, now, id);
  }

  closeTrial(id, reason, now) {
    this.#stmt("UPDATE trials SET state='closed', retirement=COALESCE(retirement,?), closed_at=? WHERE id=?")
      .run(reason, now, id);
  }

  expiredTrials(location, now) {
    return this.#stmt("SELECT * FROM trials WHERE location=? AND state='active' AND expires_at<=? ORDER BY expires_at,id")
      .all(location, now);
  }

  saveTrialWork(id, plane, phase, envelope) {
    this.#stmt('INSERT INTO trial_work VALUES(?,?,?,?)').run(id, plane, phase, JSON.stringify(envelope));
  }

  trialWork(id, plane, phase) {
    const row = this.#stmt('SELECT packet FROM trial_work WHERE trial_id=? AND plane=? AND phase=?').get(id, plane, phase);
    return row ? JSON.parse(row.packet) : null;
  }

  trialJobs(location, plane, after, limit) {
    return this.#stmt(`
      SELECT w.packet,t.slot FROM trial_work AS w JOIN trials AS t ON t.id=w.trial_id
      WHERE t.location=? AND w.plane=? AND t.slot>?
        AND ((t.state='active' AND w.phase='accept') OR (t.state='closing' AND w.phase='remove'))
      ORDER BY t.slot LIMIT ?
    `).all(location, plane, after, limit);
  }

  trialObservation(id, plane, seq) {
    return this.#stmt('SELECT * FROM trial_observations WHERE trial_id=? AND plane=? AND seq=?').get(id, plane, seq);
  }

  latestTrialObservation(id, plane) {
    return this.#stmt('SELECT * FROM trial_observations WHERE trial_id=? AND plane=? ORDER BY seq DESC LIMIT 1')
      .get(id, plane);
  }

  readTrialObservations(id, plane) {
    return this.#stmt('SELECT * FROM trial_observations WHERE trial_id=? AND plane=? ORDER BY seq').all(id, plane);
  }

  readTrialObservationsPage(id, plane, sequence, limit) {
    return this.#stmt(`
      SELECT seq,digest,received_at,packet FROM trial_observations
      WHERE trial_id=? AND plane=? AND seq>? ORDER BY seq LIMIT ?
    `).all(id, plane, sequence, limit);
  }

  saveTrialObservation(record, fingerprint, envelope, now) {
    const { trial, plane, seq, phase, verdict, coverFrom, coverTo, at } = record;
    this.#stmt(`
      INSERT INTO trial_observations(trial_id,plane,seq,phase,verdict,cover_from,cover_to,observed_at,
        received_at,digest,packet) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(trial, plane, seq, phase, verdict, coverFrom, coverTo, at, now, fingerprint, JSON.stringify(envelope));
  }

  trialAction(id, actor, requestId) {
    return this.#stmt('SELECT * FROM trial_actions WHERE trial_id=? AND actor=? AND request_id=?')
      .get(id, actor, requestId);
  }

  saveTrialAction(id, actor, requestId, operation, payload, result) {
    this.#stmt('INSERT INTO trial_actions VALUES(?,?,?,?,?,?)')
      .run(id, actor, requestId, operation, JSON.stringify(payload), JSON.stringify(result));
  }

  formalization(location, purpose) {
    return this.#stmt('SELECT * FROM trial_formalizations WHERE location=? AND purpose=? ORDER BY at,id LIMIT 1')
      .get(location, purpose);
  }

  hasFormalization(location) {
    return this.#stmt('SELECT COUNT(*) AS total FROM trial_formalizations WHERE location=?').get(location).total > 0;
  }

  formalizationsForTrial(id) {
    return this.#stmt('SELECT * FROM trial_formalizations WHERE trial_id=? ORDER BY at,id').all(id);
  }

  saveFormalization(record) {
    this.#stmt(`
      INSERT INTO trial_formalizations(id,trial_id,location,purpose,services,overlap,evidence,actor,request_id,at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(record.id, record.trialId, record.location, record.purpose, JSON.stringify(record.services),
      JSON.stringify(record.overlap), JSON.stringify(record.evidence), record.actor, record.requestId, record.at);
  }

  trialAudit(row, actor, event, details, at) {
    this.#stmt('INSERT INTO trial_audit(location,trial_id,at,actor,event,detail) VALUES(?,?,?,?,?,?)')
      .run(row.location, row.id, at, actor, event, JSON.stringify(details));
  }

  trialAuditPage(location, trial, cursor, size) {
    if (trial === null) {
      return this.#stmt('SELECT * FROM trial_audit WHERE location=? AND serial>? ORDER BY serial LIMIT ?')
        .all(location, cursor, size);
    }
    return this.#stmt('SELECT * FROM trial_audit WHERE trial_id=? AND serial>? ORDER BY serial LIMIT ?')
      .all(trial, cursor, size);
  }
}
