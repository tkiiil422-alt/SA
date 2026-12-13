import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { GoalService } from '../../src/goal/service.ts'

/** Deterministic browser-adapter fixture for the release gate; not a real browser run. */
export function mobileVerification(db: DatabaseSync) {
  const goals = new GoalService({
    db,
    ticket: id => id === 'T17' ? { triggerId: 'mall-T17', ended: true, waitsForPerson: false, undelivered: 0 } : undefined,
    spend: () => 0,
    settings: () => ({ maxRounds: 1, maxHours: 1, maxUsd: 0, commandTimeoutSec: 1, judge: null }),
    run: async () => { throw new Error('no execution expected') },
    judge: async () => { throw new Error('no judge expected') },
    report: () => undefined,
  })
  const verify = (version: string) => goals.recordEvidence('T17', {
    kind: 'browser', criterionId: 'release.precheck.mobile', runId: 'browser-' + version,
    artifactVersion: version, passed: true, summary: '手机端断言通过',
  }, {
    source: 'browser', attemptId: goals.evidenceAttempt('T17'), observedVersion: version, mobileViewport: true,
    artifactDigest: 'sha256:' + createHash('sha256').update('mobile page ' + version).digest('hex'),
  })
  return { goals, verify }
}
