/** Pure phase-state rules; all timestamps are ISO 8601, all durations in ms. */

export const PHASE_LABELS = Object.freeze({
  baseline: 'Baseline',
  baselineSelfReport: 'Self-report',
  introduction: 'Introduction',
  stimulus: 'Stimulus',
  selfReport: 'Self-Report',
  rest: 'Rest',
  recovery: 'Debriefing'
});

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid timestamp.');
  return date.toISOString();
}

export function canStart(session, phase) {
  if (session.status === 'complete' || session.active) return false;
  if (phase === 'recovery') {
    return session.next === 'introduction' &&
      session.cyclesCompleted > 0;
  }
  return phase === session.next;
}

export function startPhase(session, phase, selection = {}, when = new Date()) {
  if (!PHASE_LABELS[phase]) throw new Error('Unknown phase.');
  if (!canStart(session, phase)) throw new Error('Complete the current phase before starting another.');
  if (
    phase === 'baselineSelfReport' &&
    !selection.baselineReportId
  ) {
    throw new Error('Select a self-report first.');
  }

  if (phase === 'stimulus' && !selection.stimulusId) {
    throw new Error('Select a stimulus first.');
  }

  if (phase === 'selfReport' && !selection.selfReportId) {
    throw new Error('Select a self-report first.');
  }
  const startedAt = toIso(when);

  if (
    phase === 'baseline' &&
    session.status === 'ready' &&
    !(session.intervals ?? []).length
  ) {
    session.separateBaselineReport = true;
  }

  const previousPosture = [...session.annotations]
    .reverse()
    .find(item => item.kind === 'posture');

  if (previousPosture) {
    const previousTime = previousPosture.endedAt
      ?? previousPosture.startedAt
      ?? previousPosture.timestamp;

    if (
      new Date(startedAt).getTime() <
      new Date(previousTime).getTime()
    ) {
      throw new Error(
        'Phase start cannot precede the previous posture timestamp.'
      );
    }
  }

  session.active = {
    phase,
    startedAt,
    cycle: ['introduction', 'stimulus', 'selfReport', 'rest'].includes(phase)
    ? session.cyclesCompleted + 1
    : null,
    stimulusId: phase === 'stimulus' ? selection.stimulusId : null,
    selfReportId: phase === 'baselineSelfReport'
      ? selection.baselineReportId
      : phase === 'selfReport'
        ? selection.selfReportId
        : null
  };
  session.status = 'in_progress';
  session.startedAt ??= startedAt;

  // Carry the last known posture into the new phase.
  if (previousPosture) {
    // Close an open posture interval from between phases.
    closeOpenPosture(session, startedAt);

    session.annotations.push({
      timestamp: startedAt,
      kind: 'posture',
      value: previousPosture.value,

      phase,
      cycle: session.active.cycle,

      afterCompletion: false,

      startedAt,
      endedAt: null,
      durationMs: null,

      automatic: true
    });
  }

  return session.active;
}

function openPosture(session) {
  return [...session.annotations].reverse().find(
    annotation => annotation.kind === 'posture' && !annotation.endedAt
  );
}

function closeOpenPosture(session, endedAt) {
  const posture = openPosture(session);
  if (!posture) return;

  const startedAt = posture.startedAt ?? posture.timestamp;

  const durationMs =
    new Date(endedAt).getTime() -
    new Date(startedAt).getTime();

  if (durationMs < 0) {
    throw new Error(
      'Posture end time cannot precede start time.'
    );
  }

  posture.endedAt = endedAt;
  posture.durationMs = durationMs;
}

export function stopPhase(session, phase, when = new Date()) {
  if (!session.active || session.active.phase !== phase) throw new Error('This phase is not running.');
  const endedAt = toIso(when);
  const durationMs = new Date(endedAt).getTime() - new Date(session.active.startedAt).getTime();
  if (durationMs < 0) throw new Error('End time cannot precede start time.');

  // Every posture interval belongs to one phase.
  closeOpenPosture(session, endedAt);

  const entry = { ...session.active, endedAt, durationMs };
  session.intervals.push(entry);
  session.active = null;

  switch (phase) {
    case 'baseline':
      session.next = session.separateBaselineReport === true
        ? 'baselineSelfReport'
        : 'introduction';
      break;

    case 'baselineSelfReport':
      session.next = 'introduction';
      break;

    case 'introduction':
      session.next = 'stimulus';
      break;

    case 'stimulus':
      session.next = 'selfReport';
      break;

    case 'selfReport':
      session.next = 'rest';
      break;

    case 'rest':
      session.cyclesCompleted += 1;
      session.next = 'introduction';
      break;

    case 'recovery':
      session.next = 'complete';
      session.status = 'complete';
      session.endedAt = endedAt;
      break;
  }
  
  return entry;
}

export function addAnnotation(session, kind, value, when = new Date()) {
  if (kind === 'posture' && session.status === 'complete') {
    throw new Error(
      'Quick annotations are unavailable after the experiment has finished.'
    );
  }

  if (
    session.status !== 'in_progress' &&
    !(kind === 'comment' && session.status === 'complete')
  ) {
    throw new Error('Start the baseline before adding annotations.');
  }

  const text = String(value || '').trim();

  if (!text) {
    throw new Error('Annotation cannot be empty.');
  }

  if (
    kind === 'posture' &&
    !['Sitting', 'Walking', 'Standing'].includes(text)
  ) {
    throw new Error('Unknown posture.');
  }

  if (!['posture', 'comment'].includes(kind)) {
    throw new Error('Unknown annotation type.');
  }

const timestamp = toIso(when);

if (kind === 'posture') {
  const current = openPosture(session);

  // Repeated clicks do not create duplicate intervals.
  if (current?.value === text) {
    return current;
  }

  // Changing posture ends the previous interval.
  closeOpenPosture(session, timestamp);
}

  const annotation = {
    timestamp,
    kind,
    value: text,
    phase: session.active?.phase ?? null,
    cycle: session.active?.cycle ?? null,
    afterCompletion: session.status === 'complete'
  };

  if (kind === 'posture') {
    annotation.startedAt = timestamp;
    annotation.endedAt = null;
    annotation.durationMs = null;
  }

  session.annotations.push(annotation);
  return annotation;
}

export function elapsedMs(startIso, endIso = new Date()) {
  if (!startIso) return 0;
  return Math.max(0, new Date(endIso).getTime() - new Date(startIso).getTime());
}

export function formatDuration(ms) {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map(value => String(value).padStart(2, '0')).join(':');
}
