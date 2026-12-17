import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DemoRepository, makeId, locationCount, participantStats, minutesToDuration, durationToMinutes
} from '../app/static/js/model.js';

test('sample experiments have derived participant statistics', () => {
  const repository = new DemoRepository();
  assert.deepEqual(participantStats(repository.getExperiment('EXP-001')), { count: 2, meanAge: 25.5 });
  assert.deepEqual(participantStats(repository.getExperiment('EXP-002')), { count: 0, meanAge: null });
  assert.equal(locationCount(repository.getStimuli(['ST-001', 'ST-002', 'ST-003'])), 2);
  assert.equal(makeId('EXP', repository.experiments), 'EXP-003');
});

test('new experiment can be configured without duplicate IDs', () => {
  const repository = new DemoRepository();
  const draft = repository.newExperimentDraft();
  draft.name = 'New study';
  draft.stimulusIds = ['ST-002', 'ST-002', 'unknown'];
  draft.selfReports = [{ id: 'SR-001', name: 'Stress scale', reference: 'Example' }];
  const saved = repository.saveExperiment(draft);
  assert.equal(saved.id, 'EXP-003');
  assert.deepEqual(saved.stimulusIds, ['ST-002']);
  assert.throws(() => repository.saveExperiment({ ...draft, id: 'EXP-001' }), /already in use/);
  repository.updateExperimentField('EXP-003', 'name', 'Updated study');
  assert.equal(saved.name, 'Updated study');
  assert.throws(() => repository.updateExperimentField('EXP-003', 'id', 'EXP-001'), /already in use/);
});

test('stimulus catalog edits propagate to all linked experiments', () => {
  const repository = new DemoRepository();
  repository.assignStimuli('EXP-002', ['ST-001', 'ST-003']);
  const updated = repository.updateStimulus('ST-001', { id: 'ST-005', name: 'Updated', location: 'Room A, Room B' });
  assert.equal(updated.name, 'Updated');
  assert(repository.getExperiment('EXP-001').stimulusIds.includes('ST-005'));
  assert(repository.getExperiment('EXP-002').stimulusIds.includes('ST-005'));
  assert(!repository.getExperiment('EXP-001').stimulusIds.includes('ST-001'));
  assert.equal(locationCount(repository.getStimuli(['ST-005'])), 2);
});

test('renaming a self-report updates the baseline reference in all studies', () => {
  const repository = new DemoRepository();

  repository.updateReport('SR-001', {
    id: 'SR-051',
    name: 'Stress scale revised',
    reference: 'Example'
  });

  const experiment = repository.getExperiment('EXP-001');

  assert.equal(
    experiment.baselineReportId,
    'SR-051'
  );

  assert(
    experiment.selfReports.some(
      report => report.id === 'SR-051'
    )
  );

  assert(
    !experiment.selfReports.some(
      report => report.id === 'SR-001'
    )
  );

  assert.equal(
    repository.getReport('SR-001'),
    undefined
  );
});

test('participant creation derives statistics and enforces per-experiment uniqueness', () => {
  const repository = new DemoRepository();
  const person = repository.addParticipant('EXP-002', { id: 'P-001', age: 31, gender: 'Other', occupation: 'Researcher' });
  assert.equal(person.session.status, 'ready');
  assert.deepEqual(participantStats(repository.getExperiment('EXP-002')), { count: 1, meanAge: 31 });
  assert.throws(() => repository.addParticipant('EXP-002', { id: 'P-001', age: 35 }), /already exists/);
  assert.throws(() => repository.addParticipant('EXP-002', { id: 'P-002', age: 121 }), /between 1 and 120/);
});

test('separate repository instances reset demo data', () => {
  const first = new DemoRepository();
  first.getExperiment('EXP-001').name = 'Changed';
  const second = new DemoRepository();
  assert.equal(second.getExperiment('EXP-001').name, 'Stress Response Pilot');
});

test('deleting participants updates derived statistics; deleting an experiment removes its records', () => {
  const repository = new DemoRepository();

  repository.deleteParticipant('EXP-001', 'P-001');

  assert.deepEqual(
    participantStats(repository.getExperiment('EXP-001')),
    { count: 1, meanAge: 27 }
  );

  assert.throws(
    () => repository.deleteParticipant('EXP-001', 'does-not-exist'),
    /not found/
  );

  repository.deleteExperiment('EXP-001');

  assert.equal(repository.getExperiment('EXP-001'), undefined);

  assert.throws(
    () => repository.deleteExperiment('EXP-001'),
    /not found/
  );
});


test('devices can be reused across experiments and protect assigned catalog records', () => {
  const repository = new DemoRepository();

  const device = repository.addDevice({
    name: 'Wearable',
    description: 'Multi-sensor wristband',
    sensors: [
      {
        id: 'SEN-001',
        name: 'PPG',
        placement: 'Wrist',
        samplingRateHz: 128
      }
    ]
  });

  assert.equal(device.id, 'DEV-002');

  assert.equal(
    repository.getDevice(device.id).sensors[0].samplingRateHz,
    128
  );

  const first = repository.getExperiment('EXP-001');
  const second = repository.getExperiment('EXP-002');

  repository.saveExperiment(
    { ...first, devices: [device] },
    first.id
  );

  repository.saveExperiment(
    { ...second, devices: [device, device] },
    second.id
  );

  // Duplicate assignments are removed.
  assert.equal(second.devices.length, 1);

  // Experiment definitions are separate objects.
  assert.notStrictEqual(first.devices[0], device);

  // Assigned devices cannot be deleted.
  assert.throws(
    () => repository.deleteDevice(device.id),
    /assigned to an experiment/
  );

  // Catalog changes propagate to both experiments.
  repository.updateDevice(device.id, {
    name: 'Wearable v2',
    description: 'Upgraded',
    sensors: [
      {
        id: 'SEN-001',
        name: 'PPG',
        placement: 'Wrist',
        samplingRateHz: 256
      }
    ]
  });

  assert.equal(first.devices[0].name, 'Wearable v2');
  assert.equal(second.devices[0].sensors[0].samplingRateHz, 256);

  repository.saveExperiment(
    { ...first, devices: [] },
    first.id
  );

  assert.throws(
    () => repository.deleteDevice(device.id),
    /assigned to an experiment/
  );

  repository.saveExperiment(
    { ...second, devices: [] },
    second.id
  );

  repository.deleteDevice(device.id);

  assert.equal(
    repository.getDevice(device.id),
    undefined
  );
});

test('DEMO seed contains Corsano sensors and a complete annotated session', () => {
  const repository = new DemoRepository();
  const corsano = repository.getDevice('DEV-001');
  assert.equal(corsano.sensors.length, 5);
  assert.equal(corsano.sensors.find(s => s.name.startsWith('PPG')).samplingRateHz, 32);
  assert.equal(corsano.sensors.find(s => s.name.startsWith('ECG')).samplingRateHz, 256);
  const experiment = repository.getExperiment('EXP-001');
  assert.equal(experiment.devices[0].id, corsano.id);
  const participant = experiment.participants[0];
  assert.equal(participant.session.status, 'complete');
  assert.deepEqual(participant.session.intervals.map(p => p.phase),
    ['baseline', 'introduction', 'stimulus', 'selfReport', 'rest', 'recovery']);
  assert(participant.savedSession);
});

test('planned durations are ISO 8601 strings, never free text', () => {
  const repository = new DemoRepository();
  assert.equal(minutesToDuration('6'), 'PT6M');
  assert.equal(minutesToDuration('90'), 'PT1H30M');
  assert.equal(durationToMinutes('PT1H30M'), '90');
  assert.throws(() => minutesToDuration('6 min'), /whole number/);
  assert.throws(() => repository.addStimulus({ id: 'ST-100', name: 'invalid', time: '6 min' }), /ISO 8601/);
  const item = repository.addStimulus({ id: 'ST-100', name: 'valid', time: 'PT6M' });
  assert.equal(item.time, 'PT6M');
});

test('repository state can be replaced after loading from the GraphDB adapter', () => {
  const repository = new DemoRepository();
  const exported = repository.exportState();
  const empty = new DemoRepository(false);
  empty.replaceState(exported);
  assert.equal(empty.getExperiment('EXP-001').domain, 'Stress');
  assert.equal(empty.getDevice('DEV-001').sensors.length, 5);
  empty.getExperiment('EXP-001').name = 'Changes after load';
  assert.notEqual(repository.getExperiment('EXP-001').name, empty.getExperiment('EXP-001').name);
});

test('renaming or deleting catalog items cannot break recorded session links', () => {
  const repository = new DemoRepository();
  const p = repository.getExperiment('EXP-001').participants[0];
  repository.updateStimulus('ST-003', { id: 'ST-009', name: 'Renamed stimulus', time: 'PT5M' });
  repository.updateReport('SR-001', { id: 'SR-009', name: 'Renamed questionnaire', reference: '' });
  const intervention = p.session.intervals.find(item => item.phase === 'stimulus');
  assert.equal(intervention.stimulusId, 'ST-009');
  assert.equal(p.savedSession.intervals.find(item => item.phase === 'selfReport').selfReportId, 'SR-009');
  const exp = repository.getExperiment('EXP-001');
  repository.assignStimuli('EXP-001', exp.stimulusIds.filter(id => id !== 'ST-009'));
  repository.saveExperiment({
    ...exp,
    baselineReportId: '',
    selfReports: exp.selfReports.filter(
      report => report.id !== 'SR-009'
    )
  }, exp.id);
  assert.throws(() => repository.deleteStimulus('ST-009'), /Cannot delete/);
  assert.throws(() => repository.deleteReport('SR-009'), /Cannot delete/);
});
