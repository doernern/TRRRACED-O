
import test from 'node:test';
import assert from 'node:assert/strict';

import { newParticipantSession } from '../app/static/js/model.js';
import {
  canStart,
  startPhase,
  stopPhase,
  addAnnotation,
  elapsedMs,
  formatDuration
} from '../app/static/js/workflow.js';

const time = second =>
  new Date(`2026-10-20T12:00:${String(second).padStart(2, '0')}.000Z`);


// ============================================================
// TEST 1: Baseline and phase dependencies
// ============================================================

test('baseline can only occur once and phases cannot overlap', () => {
  const session = newParticipantSession();

  assert(canStart(session, 'baseline'));
  assert(!canStart(session, 'stimulus'));

  startPhase(
    session,
    'baseline',
    { baselineReportId: 'SR-001' },
    time(0)
  );

  assert.equal(session.startedAt, time(0).toISOString());
  assert.equal(session.active.selfReportId, null);
  assert(!canStart(session, 'stimulus'));

  assert.throws(
    () => startPhase(
      session,
      'stimulus',
      { stimulusId: 'ST-001' },
      time(2)
    ),
    /Complete the current phase/
  );

  assert.throws(
    () => stopPhase(session, 'recovery', time(3)),
    /not running/
  );

  const baseline = stopPhase(session, 'baseline', time(4));

  assert.equal(baseline.durationMs, 4000);
  assert.equal(baseline.selfReportId, null);

  assert(!canStart(session, 'introduction'));
  assert(canStart(session, 'baselineSelfReport'));

  assert.throws(
    () => startPhase(
      session,
      'baselineSelfReport',
      {},
      time(4)
    ),
    /Select a self-report/
  );

  startPhase(
    session,
    'baselineSelfReport',
    { baselineReportId: 'SR-001' },
    time(4)
  );

  const report = stopPhase(
    session,
    'baselineSelfReport',
    time(4)
  );

  assert.equal(report.selfReportId, 'SR-001');
  assert.equal(report.cycle, null);

  assert(!canStart(session, 'baseline'));
  assert(!canStart(session, 'recovery'));
  assert(!canStart(session, 'stimulus'));
  assert(canStart(session, 'introduction'));
});


// ============================================================
// TEST 2: Complete experiment workflow
// ============================================================

test('one full stimulus / self-report / rest cycle permits debriefing', () => {
  const session = newParticipantSession();

  // Annotations are unavailable before baseline.
  assert.throws(
    () => addAnnotation(session, 'posture', 'Sitting', time(0)),
    /Start the baseline/
  );

  // Baseline with assigned self-report.
  startPhase(
    session,
    'baseline',
    { baselineReportId: 'SR-001' },
    time(0)
  );

  addAnnotation(session, 'posture', 'Sitting', time(1));

  stopPhase(session, 'baseline', time(2));

  assert.equal(session.intervals[0].selfReportId, null);

  startPhase(
    session,
    'baselineSelfReport',
    { baselineReportId: 'SR-001' },
    time(2)
  );

  stopPhase(session, 'baselineSelfReport', time(2));

  assert.equal(session.intervals[1].selfReportId, 'SR-001');
  assert(!canStart(session, 'stimulus'));

  // Introduction.
  startPhase(session, 'introduction', {}, time(2));

  assert(!canStart(session, 'stimulus'));

  stopPhase(session, 'introduction', time(3));

  // Stimulus requires a selection.
  assert.throws(
    () => startPhase(session, 'stimulus', {}, time(3)),
    /Select a stimulus/
  );

  startPhase(
    session,
    'stimulus',
    { stimulusId: 'ST-001' },
    time(3)
  );

  // Comment during stimulus.
  addAnnotation(
    session,
    'comment',
    'Walked across the room',
    time(4)
  );

  assert.equal(
    session.annotations.find(
      annotation =>
        annotation.kind === 'comment' &&
        annotation.value === 'Walked across the room'
    ).phase,
    'stimulus'
  );

  stopPhase(session, 'stimulus', time(5));

  assert(!canStart(session, 'rest'));

  // Self-report requires a selection.
  assert.throws(
    () => startPhase(session, 'selfReport', {}, time(6)),
    /Select a self-report/
  );

  startPhase(
    session,
    'selfReport',
    { selfReportId: 'SR-001' },
    time(6)
  );

  stopPhase(session, 'selfReport', time(7));

  // Rest.
  startPhase(session, 'rest', {}, time(8));
  stopPhase(session, 'rest', time(9));

  assert.equal(session.cyclesCompleted, 1);

  // Another introduction or debriefing is now possible.
  assert(canStart(session, 'introduction'));
  assert(!canStart(session, 'stimulus'));
  assert(canStart(session, 'recovery'));

  // Debriefing.
  startPhase(session, 'recovery', {}, time(10));

  assert(!canStart(session, 'stimulus'));

  stopPhase(session, 'recovery', time(11));

  assert.equal(session.status, 'complete');
  assert.equal(session.next, 'complete');
  assert(!canStart(session, 'recovery'));

  // Comments remain possible after completion.
  const late = addAnnotation(
    session,
    'comment',
    'Late comment',
    time(12)
  );

  assert.equal(late.afterCompletion, true);
  assert.equal(late.phase, null);

  // Quick annotations are unavailable after completion.
  assert.throws(
    () => addAnnotation(
      session,
      'posture',
      'Sitting',
      time(13)
    ),
    /unavailable after/
  );

  // Baseline, Introduction, Stimulus, Self-Report,
  // Rest and debriefing = 6 intervals.
  assert.equal(session.intervals.length, 7);

  // Two comments were recorded.
  assert.equal(
    session.annotations.filter(
      annotation => annotation.kind === 'comment'
    ).length,
    2
  );

  // Posture is automatically carried into each new phase.
  assert.equal(
    session.annotations.filter(
      annotation =>
        annotation.kind === 'posture' &&
        annotation.automatic
    ).length,
    session.intervals.length - 1
  );

  // Check the stored phase assignments.
  assert.equal(session.intervals[0].phase, 'baseline');
  assert.equal(session.intervals[0].selfReportId, null);

  assert.equal(session.intervals[1].phase, 'baselineSelfReport');
  assert.equal(session.intervals[1].selfReportId, 'SR-001');

  assert.equal(session.intervals[2].phase, 'introduction');
  assert.equal(session.intervals[2].cycle, 1);

  assert.equal(session.intervals[3].stimulusId, 'ST-001');
  assert.equal(session.intervals[4].selfReportId, 'SR-001');
});


// ============================================================
// TEST 3: Multiple repeatable cycles
// ============================================================

test('any number of complete cycles can be repeated before debriefing', () => {
  const session = newParticipantSession();

  // Baseline.
  startPhase(
    session,
    'baseline',
    { baselineReportId: 'SR-001' },
    time(0)
  );

  stopPhase(session, 'baseline', time(1));

  startPhase(
    session,
    'baselineSelfReport',
    { baselineReportId: 'SR-001' },
    time(1)
  );

  stopPhase(session, 'baselineSelfReport', time(1));

  // Two complete cycles.
  for (let index = 0; index < 2; index++) {

    // Introduction.
    startPhase(
      session,
      'introduction',
      {},
      time(2 + index * 10)
    );

    stopPhase(
      session,
      'introduction',
      time(3 + index * 10)
    );

    // Stimulus.
    startPhase(
      session,
      'stimulus',
      { stimulusId: `ST-${index}` },
      time(3 + index * 10)
    );

    stopPhase(
      session,
      'stimulus',
      time(4 + index * 10)
    );

    // Self-report.
    startPhase(
      session,
      'selfReport',
      { selfReportId: `SR-${index}` },
      time(5 + index * 10)
    );

    stopPhase(
      session,
      'selfReport',
      time(6 + index * 10)
    );

    // Rest.
    startPhase(
      session,
      'rest',
      {},
      time(7 + index * 10)
    );

    stopPhase(
      session,
      'rest',
      time(8 + index * 10)
    );
  }

  assert.equal(session.cyclesCompleted, 2);

  // Both introductions belong to their corresponding cycle.
  assert.deepEqual(
    session.intervals
      .filter(interval => interval.phase === 'introduction')
      .map(interval => interval.cycle),
    [1, 2]
  );

  // Both stimuli belong to their corresponding cycle.
  assert.equal(
    session.intervals.filter(
      interval => interval.phase === 'stimulus'
    ).length,
    2
  );

  assert.deepEqual(
    session.intervals
      .filter(interval => interval.phase === 'stimulus')
      .map(interval => interval.cycle),
    [1, 2]
  );

  // Debriefing.
  startPhase(session, 'recovery', {}, time(28));
  stopPhase(session, 'recovery', time(29));

  // Baseline + 2 * 4 phases + debriefing = 10 intervals.
  assert.equal(session.intervals.length, 11);

  assert.equal(session.status, 'complete');
});


// ============================================================
// TEST 4: Timer and timestamps
// ============================================================

test('timer formatting and UTC timestamps', () => {
  assert.equal(formatDuration(0), '00:00:00');
  assert.equal(formatDuration(3661500), '01:01:01');

  assert.equal(
    elapsedMs(time(0), time(2)),
    2000
  );

  const session = newParticipantSession();

  startPhase(
    session,
    'baseline',
    { baselineReportId: 'SR-001' },
    time(0)
  );

  const annotation = addAnnotation(
    session,
    'posture',
    'Standing',
    time(2)
  );

  assert.equal(
    annotation.timestamp,
    '2026-10-20T12:00:02.000Z'
  );

  assert.equal(annotation.kind, 'posture');

  assert.throws(
    () => addAnnotation(
      session,
      'posture',
      'Floating',
      time(3)
    ),
    /Unknown posture/
  );

  assert.throws(
    () => stopPhase(
      session,
      'baseline',
      new Date('2026-10-20T11:59:59.000Z')
    ),
    /cannot precede/
  );
});
