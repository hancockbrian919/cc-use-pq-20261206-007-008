import { createPublicKey } from 'node:crypto';
import { applyAction, drainExpired, openGrant } from '../admission/lifecycle.js';
import {
  applyTrialAction, drainExpiredTrials, openTrial, promoteTrial,
} from '../admission/trial.js';
import { acceptObservation } from '../attest/intake.js';
import { acceptTrialObservation } from '../attest/trial-intake.js';
import { DeskStore } from '../ledger/store.js';
import { authenticate, locationOf, readRegistry, requireRole } from '../perimeter/registry.js';
import { grantWork, observationTrail, packetTrail, poolReport, workPage } from '../query/reconcile.js';
import { certifyClosure } from '../query/closure.js';
import { certify, connectDecision, inspectGrant, listAudit, listGrants, readEndpoint } from '../query/decisions.js';
import { trialDecision, trialView } from '../query/trial-report.js';
import { certifyTrialAcceptance } from '../query/trial-cert.js';
import { enumValue, integer, refuse, RequestProblem } from './contracts.js';

export function createDesk({ config, database, issuer, clock = Date.now }) {
  const registry = readRegistry(config);
  if (issuer.type!=='private' || issuer.asymmetricKeyType!=='ed25519' || !createPublicKey(issuer).equals(registry.issuer)) {
    throw new Error('private signing key does not match the registered authority');
  }
  const ledger = new DeskStore(database,registry.fingerprint);
  function scoped(header, location, roles) {
    const actor = authenticate(registry,header);
    if (roles) {
      requireRole(actor,roles,location);
    } else if (actor.location!==location) {
      refuse(403,'controller_scope','controller is not assigned to this location');
    }
    return [actor,{ ...locationOf(registry,location), skew:registry.skew }];
  }
  function grant(location,id,actor) {
    const value = ledger.get(id);
    if (!value || value.location!==location || (actor.role==='participant' && value.applicant!==actor.id)) {
      refuse(404,'grant_unknown','grant is not visible in this scope');
    }
    return value;
  }
  function operate(location, work) {
    const result = ledger.run(clock(),(now) => {
      drainExpired(ledger,issuer,location,now);
      drainExpiredTrials(ledger,issuer,location,now);
      return ledger.withSavepoint(() => work(now));
    });
    if (result instanceof RequestProblem) throw result;
    return result;
  }
  function page(after,limit) {
    return [integer(after,0,Number.MAX_SAFE_INTEGER,'after'),integer(limit,1,100,'limit')];
  }
  function observedPlane(plane) {
    return enumValue(plane,['edge','border'],'plane');
  }
  function trialRow(location,id,actor) {
    const value = ledger.getTrial(id);
    if (!value || value.location!==location.id) {
      refuse(404,'trial_unknown','acceptance run is not visible in this scope');
    }
    if (actor?.role==='acceptance' && value.terminal!==actor.id) {
      refuse(403,'trial_scope','acceptance credential is bound to a different dedicated endpoint');
    }
    return value;
  }
  return {
    close:() => ledger.close(),
    request(token, loc, input) {
      const [actor,location] = scoped(token,loc,['participant']);
      return operate(location,(now) => openGrant(ledger,registry,location,actor,input,now));
    },
    act(token, loc, id, kind, input) {
      enumValue(kind,['approve','decline','revoke','release'],'action');
      const [actor,location] = scoped(token,loc,kind==='release'?['participant']:['approver']);
      return operate(location,(now) => applyAction(ledger,issuer,registry,location,grant(loc,id,actor),actor,kind,input,now));
    },
    jobs(token, loc, cursor=0, limit=25) {
      const [actor,location] = scoped(token,loc);
      const [after,size]=page(cursor,limit);
      return operate(location,() => workPage(ledger,location,actor.plane,after,size));
    },
    job(token, loc, id) {
      const [actor,location] = scoped(token,loc);
      return operate(location,() => grantWork(ledger,location,actor.plane,id));
    },
    report(token, loc, input) {
      const [actor,location] = scoped(token,loc);
      return operate(location,(now) => acceptObservation(ledger,location,actor,input,now));
    },
    inspect(token, loc, id) {
      const [actor,location] = scoped(token,loc,['participant','dispatcher','auditor','approver']);
      return operate(location,(now) => inspectGrant(ledger,grant(loc,id,actor),now));
    },
    grants(token, loc, cursor, limit) {
      const [actor,location] = scoped(token,loc,['participant','dispatcher','auditor','approver']);
      const [after,size] = page(cursor,limit);
      return operate(location,(now) => listGrants(ledger,loc,after,size,now,actor.role==='participant'?actor.id:null));
    },
    decision(token, loc, id, endpoint) {
      const [actor,location] = scoped(token,loc,['participant']);
      const target = readEndpoint(endpoint);
      return operate(location,(now) => connectDecision(ledger,grant(loc,id,actor),target,now));
    },
    proof(token, loc, id, endpoint) {
      const [actor,location] = scoped(token,loc,['auditor']);
      const target = readEndpoint(endpoint);
      return operate(location,(now) => certify(ledger,issuer,grant(loc,id,actor),target,now));
    },
    clearance(token, loc, id) {
      const [actor,location]=scoped(token,loc,['auditor']);
      return operate(location,(now) => certifyClosure(ledger,issuer,grant(loc,id,actor),now));
    },
    pool(token, loc) {
      const [,location] = scoped(token,loc,['dispatcher','approver','auditor']);
      return operate(location,(now) => poolReport(ledger,location,now));
    },
    commands(token, loc, id, plane) {
      const [actor,location] = scoped(token,loc,['auditor']);
      return operate(location,() => packetTrail(ledger,grant(loc,id,actor),observedPlane(plane)));
    },
    evidence(token, loc, id, plane, cursor, limit) {
      const [actor,location] = scoped(token,loc,['auditor']);
      const [after,size]=page(cursor,limit);
      return operate(location,() => observationTrail(ledger,grant(loc,id,actor),observedPlane(plane),after,size));
    },
    events(token, loc, id, cursor, limit) {
      const [actor,location] = scoped(token,loc,['auditor']);
      const [after,size] = page(cursor,limit);
      return operate(location,() => {
        if (id!==null) grant(loc,id,actor);
        return listAudit(ledger,loc,id,after,size);
      });
    },
    createTrial(token, loc, input) {
      const [actor,location] = scoped(token,loc,['dispatcher']);
      return operate(location,(now) => openTrial(ledger,issuer,registry,location,actor,input,now));
    },
    listTrials(token, loc, cursor, limit) {
      const [actor,location] = scoped(token,loc,['dispatcher','approver','auditor']);
      const [after,size] = page(cursor,limit);
      return operate(location,(now) => {
        const rows = ledger.trialPage(location.id,after,size+1);
        const pageRows = rows.slice(0,size);
        return {
          location:location.id,
          trials:pageRows.map((row) => trialView(ledger,row,now)),
          nextCursor:rows.length>size?pageRows.at(-1).rowid:null,
        };
      });
    },
    trial(token, loc, id) {
      const [actor,location] = scoped(token,loc,['dispatcher','approver','auditor','acceptance']);
      return operate(location,(now) => trialView(ledger,trialRow(location,id,actor),now));
    },
    trialJobs(token, loc, cursor=0, limit=25) {
      const [actor,location] = scoped(token,loc);
      const [after,size] = page(cursor,limit);
      return operate(location,() => {
        const rows = ledger.trialJobs(location.id,actor.plane,after,size+1);
        const pageRows = rows.slice(0,size);
        return {
          location:location.id, plane:actor.plane,
          jobs:pageRows.map(({ packet }) => JSON.parse(packet)),
          nextCursor:rows.length>size?pageRows.at(-1).slot:null,
        };
      });
    },
    trialJob(token, loc, id) {
      const [actor,location] = scoped(token,loc);
      return operate(location,() => {
        const row = trialRow(location,id);
        const phase = row.state==='active'?'accept':row.state==='closing'?'remove':null;
        if (!phase) refuse(409,'trial_work_closed','the acceptance run is no longer under a controller operation');
        const packet = ledger.trialWork(row.id,actor.plane,phase);
        if (!packet) throw new Error('active trial does not have required controller work');
        return { location:location.id, plane:actor.plane, phase, command:packet };
      });
    },
    reportTrial(token, loc, input) {
      const [actor,location] = scoped(token,loc);
      return operate(location,(now) => acceptTrialObservation(ledger,location,actor,input,now));
    },
    promoteTrial(token, loc, id, input) {
      const [actor,location] = scoped(token,loc,['approver']);
      return operate(location,(now) => promoteTrial(ledger,registry,location,trialRow(location,id),actor,input,now));
    },
    closeTrial(token, loc, id, input) {
      const [actor,location] = scoped(token,loc,['dispatcher','approver']);
      return operate(location,(now) =>
        applyTrialAction(ledger,issuer,location,trialRow(location,id),actor,'close',input,now));
    },
    trialDecision(token, loc, id, endpoint) {
      const [actor,location] = scoped(token,loc,['dispatcher','approver','auditor','acceptance']);
      const target = readEndpoint(endpoint);
      return operate(location,(now) => trialDecision(ledger,trialRow(location,id,actor),target,now));
    },
    trialCertificate(token, loc, id) {
      const [actor,location] = scoped(token,loc,['auditor']);
      return operate(location,(now) => certifyTrialAcceptance(ledger,issuer,trialRow(location,id),now));
    },
    trialCommands(token, loc, id, plane) {
      const [actor,location] = scoped(token,loc,['auditor']);
      const which = observedPlane(plane);
      return operate(location,() => {
        const row = trialRow(location,id);
        return {
          trial:row.id, plane:which, generation:row.generation,
          accept:ledger.trialWork(row.id,which,'accept'),
          remove:ledger.trialWork(row.id,which,'remove'),
        };
      });
    },
    trialEvidence(token, loc, id, plane, cursor, limit) {
      const [actor,location] = scoped(token,loc,['auditor']);
      const which = observedPlane(plane);
      const [after,size] = page(cursor,limit);
      return operate(location,() => {
        const row = trialRow(location,id);
        const records = ledger.readTrialObservationsPage(row.id,which,after,size+1);
        const pageRows = records.slice(0,size);
        return {
          trial:row.id, plane:which, generation:row.generation,
          records:pageRows.map(({ received_at, digest, packet }) => ({
            receivedAt:received_at, digest, signed:JSON.parse(packet),
          })),
          nextCursor:records.length>size?pageRows.at(-1).seq:null,
        };
      });
    },
    trialEvents(token, loc, id, cursor, limit) {
      const [actor,location] = scoped(token,loc,['auditor']);
      const [after,size] = page(cursor,limit);
      return operate(location,() => {
        if (id!==null) trialRow(location,id);
        const rows = ledger.trialAuditPage(location.id,id,after,size+1);
        const pageRows = rows.slice(0,size);
        return {
          events:pageRows.map(({ serial, trial_id, at, actor:who, event, detail }) => ({
            serial, trial:trial_id, at, actor:who, event, detail:JSON.parse(detail),
          })),
          nextCursor:rows.length>size?pageRows.at(-1).serial:null,
        };
      });
    },
  };
}
