/**
 * In-memory repository shared by DEMO MODE and the GraphDB-backed UI adapter.
 * DEMO MODE resets on reload; GRAPHDB MODE persists RDF through Flask.
 */

const sampleStimuli = [
  {
    id: 'ST-001',
    name: 'Treadmill walking',
    description: 'Walking task with variable speed.',
    reference: 'Demo physical task',
    target: 'Physical stress',
    time: 'PT6M',
    location: 'Room B'
  },
  {
    id: 'ST-002',
    name: 'Mental arithmetic',
    description: 'Serial subtraction under time pressure.',
    reference: 'Demo cognitive task',
    target: 'Cognitive stress',
    time: 'PT5M',
    location: 'Room C',
    buzzerEnabled: true
  },
  {
    id: 'ST-003',
    name: 'Public speaking',
    description: 'Short prepared presentation.',
    reference: 'Demo social task',
    target: 'Socio-evaluative stress',
    time: 'PT5M',
    location: 'Room C'
  }
];

const sampleReports = [
  {
    id: 'SR-001',
    name: 'Perceived stress',
    reference: 'Example rating scale (0-10)'
  },
  {
    id: 'SR-002',
    name: 'Perceived exertion',
    reference: 'Example exertion questionnaire'
  },
  {
    id: 'SR-003',
    name: 'Task difficulty',
    reference: 'Example rating scale (1-7)'
  }
];

// ISO 8601 xsd:duration is the only planned duration stored in the model.
export function minutesToDuration(input) {
  if (input == null || String(input).trim() === '') return '';
  const minutes = Number(input);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    throw new Error('Planned duration must be a whole number of minutes (1–10080).');
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `PT${hours ? `${hours}H` : ''}${remainingMinutes ? `${remainingMinutes}M` : ''}`;
}

export function durationToMinutes(duration) {
  if (!duration) return '';
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?$/i.exec(String(duration));
  return match ? String(Number(match[1] || 0) * 60 + Number(match[2] || 0)) : '';
}

function validatePlannedDuration(value) {
  const duration = String(value || '').trim().toUpperCase();
  if (duration && !/^P(?:(?:\d+)D)?(?:T(?:(?:\d+)H)?(?:(?:\d+)M)?(?:(?:\d+(?:\.\d+)?)S)?)?$/.test(duration)) {
    throw new Error('Planned duration must use ISO 8601, for example PT6M.');
  }
  if (duration === 'P' || duration === 'PT') throw new Error('Planned duration cannot be empty.');
  return duration;
}

const sampleDevices = [
  {
    id: 'DEV-001',
    name: 'Corsano CardioWatch 287-2 Bracelet',
    description: 'DEMO device. Sensor availability and sampling rates vary by configuration and recording mode.',
    sensors: [
      { id: 'SEN-001', name: 'PPG (green/red/infrared)', placement: 'Wrist', samplingRateHz: 32 },
      { id: 'SEN-002', name: 'Accelerometer (ACC)', placement: 'Wrist', samplingRateHz: 32 },
      { id: 'SEN-003', name: 'ECG', placement: 'Wrist / dry electrodes', samplingRateHz: 256 },
      { id: 'SEN-004', name: 'Skin temperature', placement: 'Wrist / skin contact', samplingRateHz: null },
      { id: 'SEN-005', name: 'Galvanic skin response (GSR)', placement: 'Wrist', samplingRateHz: null }
    ]
  }
];

const clone = value => JSON.parse(JSON.stringify(value));

export function newParticipantSession() {
  return {
    status: 'ready',
    startedAt: null,
    endedAt: null,
    next: 'baseline',
    separateBaselineReport: true,
    briefingCompleted: false,
    debriefingCompleted: false,
    active: null,
    intervals: [],
    annotations: [],
    cyclesCompleted: 0
  };
}

function freshParticipant(id, age, gender, occupation) {
  return {
    id,
    age,
    gender,
    occupation,
    weightKg: null,
    heightCm: null,
    hairDensity: '',
    skinColor: '',
    session: newParticipantSession(),
    savedSession: null,
    savedAt: null
  };
}

function completedExampleSession() {
  const at = seconds => new Date(Date.UTC(2026, 10, 7, 10, 0, seconds)).toISOString();
  const interval = (phase, from, to, cycle = null, stimulusId = null, selfReportId = null) => ({
    phase, startedAt: at(from), endedAt: at(to), durationMs: (to - from) * 1000,
    cycle, stimulusId, selfReportId
  });
  return {
    status: 'complete', startedAt: at(0), endedAt: at(600),
    next: 'complete', active: null, cyclesCompleted: 1,
    intervals: [
      interval('baseline', 0, 120),
      interval('introduction', 120, 150, 1),
      interval('stimulus', 150, 450, 1, 'ST-003'),
      interval('selfReport', 450, 480, 1, null, 'SR-001'),
      interval('rest', 480, 540, 1),
      interval('recovery', 540, 600)
    ],
    annotations: [
      { kind: 'posture', value: 'Sitting', timestamp: at(10), startedAt: at(10), endedAt: at(160), durationMs: 150000, phase: 'baseline', cycle: null, afterCompletion: false },
      { kind: 'comment', value: 'Demonstration: public speaking task started.', timestamp: at(170), phase: 'stimulus', cycle: 1, afterCompletion: false },
      { kind: 'posture', value: 'Standing', timestamp: at(160), startedAt: at(160), endedAt: at(600), durationMs: 440000, phase: 'stimulus', cycle: 1, afterCompletion: false },
      { kind: 'comment', value: 'Demo session completed.', timestamp: at(620), phase: null, cycle: null, afterCompletion: true }
    ]
  };
}

function seededDemoParticipant() {
  const person = freshParticipant('P-001', 24, 'Female', 'Student');
  person.session = completedExampleSession();
  person.savedSession = clone(person.session);
  person.savedAt = new Date(Date.UTC(2026, 10, 7, 10, 11)).toISOString();
  return person;
}

const sampleExperiments = [
  {
    id: 'EXP-001',
    name: 'Stress Response Pilot',
    author: 'Research Team',
    domain: 'Stress',
    stimulusIds: ['ST-001', 'ST-002', 'ST-003'],
    selfReports: clone(sampleReports.slice(0, 2)),
    baselineReportId: 'SR-001',
    reportLinks: [
      { stimulusId: 'ST-001', selfReportId: 'SR-002' },
      { stimulusId: 'ST-002', selfReportId: 'SR-001' },
      { stimulusId: 'ST-002', selfReportId: 'SR-002' },
      { stimulusId: 'ST-003', selfReportId: 'SR-001' }
    ],
    devices: clone(sampleDevices),
    participants: [
      seededDemoParticipant(),
      freshParticipant('P-002', 27, 'Male', 'Student')
    ]
  },
  {
    id: 'EXP-002',
    name: 'Cognitive Task Study',
    author: 'Research Team',
    domain: 'Cognition',
    stimulusIds: ['ST-002'],
    selfReports: [clone(sampleReports[2])],
    baselineReportId: 'SR-003',
    reportLinks: [
      { stimulusId: 'ST-002', selfReportId: 'SR-003' }
    ],
    devices: [],
    participants: []
  }
];

export function makeId(prefix, records) {
  const matches = records.map(item => {
    const result = String(item.id).match(new RegExp(`^${prefix}-(\\d+)$`, 'i'));
    return result ? Number(result[1]) : 0;
  });
  return `${prefix}-${String(Math.max(0, ...matches) + 1).padStart(3, '0')}`;
}

export function participantStats(experiment) {
  const participants = experiment.participants ?? [];
  const ages = participants.map(participant => Number(participant.age)).filter(age => Number.isFinite(age));
  const average = ages.length ? ages.reduce((sum, age) => sum + age, 0) / ages.length : null;
  return { count: participants.length, meanAge: average };
}

export function locationCount(stimuli) {
  const locations = new Set();
  for (const stimulus of stimuli) {
    for (const location of String(stimulus.location || '').split(',')) {
      const normalized = location.trim().toLowerCase();
      if (normalized) locations.add(normalized);
    }
  }
  return locations.size;
}

function participantFields(fields) {
  const id = String(fields.id || '').trim();
  const age = Number(fields.age);

  if (
    !id ||
    !Number.isInteger(age) ||
    age < 1 ||
    age > 120
  ) {
    throw new Error(
      'Provide a participant ID and an age between 1 and 120.'
    );
  }

  function optionalNumber(value, label, min, max) {
    if (value == null || String(value).trim() === '') {
      return null;
    }

    const number = Number(value);

    if (
      !Number.isFinite(number) ||
      number < min ||
      number > max
    ) {
      throw new Error(
        `${label} must be between ${min} and ${max}.`
      );
    }

    return number;
  }

  return {
    id,
    age,
    gender: String(fields.gender || '').trim(),
    occupation: String(fields.occupation || '').trim(),

    weightKg: optionalNumber(
      fields.weightKg,
      'Weight (kg)',
      1,
      500
    ),

    heightCm: optionalNumber(
      fields.heightCm,
      'Height (cm)',
      30,
      250
    ),

    hairDensity: String(fields.hairDensity || '').trim(),
    skinColor: String(fields.skinColor || '').trim()
  };
}

export class DemoRepository {
  constructor(seed = true) {
    this.stimuli = seed ? clone(sampleStimuli) : [];
    this.reports = seed ? clone(sampleReports) : [];
    this.devices = seed ? clone(sampleDevices) : [];
    this.experiments = seed ? clone(sampleExperiments) : [];
  }

  exportState() {
    return clone({ stimuli: this.stimuli, reports: this.reports, devices: this.devices, experiments: this.experiments });
  }

  replaceState(state) {
    if (!state || !Array.isArray(state.stimuli) || !Array.isArray(state.reports) ||
      !Array.isArray(state.devices) || !Array.isArray(state.experiments)) {
      throw new Error('Invalid repository state from server.');
    }
    this.stimuli = clone(state.stimuli);
    this.reports = clone(state.reports);
    this.devices = clone(state.devices);
    this.experiments = clone(state.experiments);
  }

  getExperiment(id) { return this.experiments.find(experiment => experiment.id === id); }
  getStimulus(id) { return this.stimuli.find(stimulus => stimulus.id === id); }
  getStimuli(ids) { return (ids ?? []).map(id => this.getStimulus(id)).filter(Boolean); }
  getReport(id) { return this.reports.find(item => item.id === id); }
  getDevice(id) { return this.devices.find(item => item.id === id); }
  
  deleteExperiment(experimentId) {
    const index = this.experiments.findIndex(item => item.id === experimentId);
    if (index < 0) throw new Error('Experiment not found.');
    this.experiments.splice(index, 1);
  }

  deleteParticipant(experimentId, participantId) {
    const experiment = this.getExperiment(experimentId);
    if (!experiment) throw new Error('Experiment not found.');
    const index = experiment.participants.findIndex(item => item.id === participantId);
    if (index < 0) throw new Error('Participant not found.');
    experiment.participants.splice(index, 1);
  }

  newExperimentDraft() {
    return {
      id: makeId('EXP', this.experiments),
      name: '',
      description: '',
      author: '',
      domain: '',
      stimulusIds: [],
      selfReports: [],
      baselineReportId: '',
      reportLinks: [],
      devices: [],
      participants: []
    };
  }

  saveExperiment(draft, previousId = null) {
    const id = String(draft.id || '').trim();
    const name = String(draft.name || '').trim();

    if (!id || !name) {
      throw new Error('Experiment ID and name are required.');
    }

    if (
      this.experiments.some(
        item => item.id === id && item.id !== previousId
      )
    ) {
      throw new Error('This experiment ID is already in use.');
    }

    const previous = previousId
      ? this.getExperiment(previousId)
      : null;

    if (previousId && !previous) {
      throw new Error('The experiment no longer exists.');
    }

    const stimulusIds = [
      ...new Set(
        (draft.stimulusIds ?? []).filter(
          value => !!this.getStimulus(value)
        )
      )
    ];

    const selfReports = [
      ...new Set(
        (draft.selfReports ?? []).map(value => value.id)
      )
    ]
      .map(value => this.getReport(value))
      .filter(Boolean)
      .map(clone);

    const reportIds = selfReports.map(item => item.id);

    const baselineReportId = String(
      draft.baselineReportId ?? ''
    ).trim();

    if (
      baselineReportId &&
      !reportIds.includes(baselineReportId)
    ) {
      throw new Error(
        'Assign the baseline self-report in Self-report options first.'
      );
    }

    const reportLinks = (draft.reportLinks ?? []).filter(
      link =>
        stimulusIds.includes(link.stimulusId) &&
        reportIds.includes(link.selfReportId)
    );

    const devices = [...new Set((draft.devices ?? []).map(item => item.id))]
      .map(deviceId => this.getDevice(deviceId))
      .filter(Boolean)
      .map(clone);

    const cleaned = {
      id,
      name,
      author: String(draft.author || '').trim(),
      domain: String(draft.domain || '').trim(),

      stimulusIds,
      selfReports,
      baselineReportId,
      reportLinks: clone(reportLinks),
      devices,

      participants: previous ? previous.participants : []
    };

    const experiment = previous ?? cleaned;
    const description = String(draft.description ?? previous?.description ?? '').trim();
    if (description) experiment.description = description;
    else delete experiment.description;

    if (draft.ethicalReview) {
      experiment.ethicalReview = { pdfPath: draft.ethicalReview.pdfPath || '' };
    } else {
      delete experiment.ethicalReview;
    }

    const participantInformation = draft.participantInformation ?? previous?.participantInformation;
    if (participantInformation && Object.keys(participantInformation).length) {
      experiment.participantInformation = { ...participantInformation };
    } else {
      delete experiment.participantInformation;
    }

    if (previous) Object.assign(previous, cleaned);
    else this.experiments.push(experiment);

    return experiment;
  }

  updateExperimentField(experimentId, field, value) {
    if (!['id', 'name'].includes(field)) throw new Error('This field cannot be edited here.');
    const experiment = this.getExperiment(experimentId);
    if (!experiment) throw new Error('Experiment not found.');
    const cleaned = String(value || '').trim();
    if (!cleaned) throw new Error('This field cannot be empty.');
    if (field === 'id' && this.experiments.some(other => other !== experiment && other.id === cleaned)) {
      throw new Error('This experiment ID is already in use.');
    }
    experiment[field] = cleaned;
    return experiment;
  }

  assignStimuli(experimentId, ids) {
    const experiment = this.getExperiment(experimentId);
    if (!experiment) throw new Error('Experiment not found.');
    experiment.stimulusIds = [
      ...new Set(ids.filter(id => !!this.getStimulus(id)))
    ];

    experiment.reportLinks = (
      experiment.reportLinks ?? []
    ).filter(
      link => experiment.stimulusIds.includes(link.stimulusId)
    );
  }

  addStimulus(fields) {
    const id = String(fields.id || '').trim();
    const name = String(fields.name || '').trim();
    if (!id || !name) throw new Error('Stimulus ID and name are required.');
    if (this.getStimulus(id)) throw new Error('This stimulus ID is already in use.');
    const item = {
      id,
      name,
      description: String(fields.description || '').trim(),
      reference: String(fields.reference || '').trim(),
      target: String(fields.target || '').trim(),
      time: validatePlannedDuration(fields.time),
      location: String(fields.location || '').trim(),
      buzzerEnabled: fields.buzzerEnabled === true
    };
    this.stimuli.push(item);
    return item;
  }

  updateStimulus(originalId, fields) {
    const item = this.getStimulus(originalId);
    if (!item) throw new Error('Stimulus not found.');
    const id = String(fields.id || '').trim();
    const name = String(fields.name || '').trim();
    if (!id || !name) throw new Error('Stimulus ID and name are required.');
    if (originalId !== id && this.getStimulus(id)) throw new Error('This stimulus ID is already in use.');
    if (originalId !== id) {
      for (const experiment of this.experiments) {
        experiment.stimulusIds = experiment.stimulusIds.map(
          value => value === originalId ? id : value
        );

        experiment.reportLinks = (
          experiment.reportLinks ?? []
        ).map(link => ({
          ...link,
          stimulusId: link.stimulusId === originalId
            ? id
            : link.stimulusId
        }));
        for (const participant of experiment.participants ?? []) {
          for (const session of [participant.session, participant.savedSession].filter(Boolean)) {
            for (const entry of [...(session.intervals ?? []), session.active].filter(Boolean)) {
              if (entry.stimulusId === originalId) entry.stimulusId = id;
            }
          }
        }
      }
    }
    Object.assign(item, {
      id,
      name,
      description: String(fields.description || '').trim(),
      reference: String(fields.reference || '').trim(),
      target: String(fields.target || '').trim(),
      time: validatePlannedDuration(fields.time),
      location: String(fields.location || '').trim(),

      buzzerEnabled: fields.buzzerEnabled === undefined
        ? item.buzzerEnabled === true
        : fields.buzzerEnabled === true
    });
    return item;
  }

  deleteStimulus(id) {
    if (
      this.experiments.some(experiment =>
        experiment.stimulusIds.includes(id) ||
        (experiment.participants ?? []).some(participant =>
          [participant.session, participant.savedSession].filter(Boolean).some(session =>
            [...(session.intervals ?? []), session.active].filter(Boolean)
              .some(entry => entry.stimulusId === id)
          )
        )
      )
    ) {
      throw new Error(
        'Cannot delete a stimulus assigned to an experiment.'
      );
    }

    const index = this.stimuli.findIndex(
      item => item.id === id
    );

    if (index < 0) {
      throw new Error('Stimulus not found.');
    }

    this.stimuli.splice(index, 1);
  }

  addReport(fields) {
    const id = String(fields.id || '').trim();
    const name = String(fields.name || '').trim();

    if (!id || !name) {
      throw new Error('Self-report ID and name are required.');
    }

    if (this.getReport(id)) {
      throw new Error('This self-report ID is already in use.');
    }

    const item = {
      id,
      name,
      reference: String(fields.reference || '').trim()
    };

    this.reports.push(item);
    return item;
  }

  updateReport(originalId, fields) {
    const item = this.getReport(originalId);

    if (!item) {
      throw new Error('Self-report not found.');
    }

    const id = String(fields.id || '').trim();
    const name = String(fields.name || '').trim();

    if (!id || !name) {
      throw new Error('Self-report ID and name are required.');
    }

    if (id !== originalId && this.getReport(id)) {
      throw new Error('This self-report ID is already in use.');
    }

    Object.assign(item, {
      id,
      name,
      reference: String(fields.reference || '').trim()
    });

    for (const experiment of this.experiments) {
      if (experiment.baselineReportId === originalId) {
        experiment.baselineReportId = id;
      }

      experiment.selfReports = experiment.selfReports.map(
        report => report.id === originalId
          ? clone(item)
          : report
      );

      experiment.reportLinks = (
        experiment.reportLinks ?? []
      ).map(link => ({
        ...link,
        selfReportId: link.selfReportId === originalId
          ? id
          : link.selfReportId
      }));
      for (const participant of experiment.participants ?? []) {
        for (const session of [participant.session, participant.savedSession].filter(Boolean)) {
          for (const entry of [...(session.intervals ?? []), session.active].filter(Boolean)) {
            if (entry.selfReportId === originalId) entry.selfReportId = id;
          }
        }
      }
    }

    return item;
  }

  deleteReport(id) {
    if (
      this.experiments.some(experiment =>
        experiment.selfReports.some(item => item.id === id) ||
        (experiment.participants ?? []).some(participant =>
          [participant.session, participant.savedSession].filter(Boolean).some(session =>
            [...(session.intervals ?? []), session.active].filter(Boolean)
              .some(entry => entry.selfReportId === id)
          )
        )
      )
    ) {
      throw new Error(
        'Cannot delete a self-report assigned to an experiment.'
      );
    }

    const index = this.reports.findIndex(
      item => item.id === id
    );

    if (index < 0) {
      throw new Error('Self-report not found.');
    }

    this.reports.splice(index, 1);
  }

  addDevice(fields) {
    const name = String(fields.name || '').trim();

    if (!name) {
      throw new Error('Device name is required.');
    }

    const device = {
      id: makeId('DEV', this.devices),
      name,
      description: String(fields.description || '').trim(),
      sensors: clone(fields.sensors ?? [])
    };

    this.devices.push(device);
    return device;
  }

  updateDevice(id, fields) {
    const device = this.getDevice(id);

    if (!device) {
      throw new Error('Device not found.');
    }

    const name = String(fields.name || '').trim();

    if (!name) {
      throw new Error('Device name is required.');
    }

    Object.assign(device, {
      name,
      description: String(fields.description || '').trim(),
      sensors: clone(fields.sensors ?? [])
    });

    // Update the definition in all experiments using this device.
    for (const experiment of this.experiments) {
      experiment.devices = (experiment.devices ?? []).map(item =>
        item.id === id ? clone(device) : item
      );
    }

    return device;
  }

  deleteDevice(id) {
    // An assigned device cannot be deleted from the catalog.
    if (this.experiments.some(experiment =>
      (experiment.devices ?? []).some(item => item.id === id)
    )) {
      throw new Error(
        'Cannot delete a device assigned to an experiment.'
      );
    }

    const index = this.devices.findIndex(item => item.id === id);

    if (index < 0) {
      throw new Error('Device not found.');
    }

    this.devices.splice(index, 1);
  }

  addParticipant(experimentId, fields) {
    const experiment = this.getExperiment(experimentId);

    if (!experiment) {
      throw new Error('Experiment not found.');
    }

    const cleaned = participantFields(fields);

    if (
      experiment.participants.some(
        item => item.id === cleaned.id
      )
    ) {
      throw new Error(
        'This participant ID already exists in this experiment.'
      );
    }

    const participant = {
      ...cleaned,
      session: newParticipantSession(),
      savedSession: null,
      savedAt: null
    };

    experiment.participants.push(participant);

    return participant;
  }

  updateParticipant(experimentId, originalId, fields) {
    const experiment = this.getExperiment(experimentId);

    if (!experiment) {
      throw new Error('Experiment not found.');
    }

    const participant = experiment.participants.find(
      item => item.id === originalId
    );

    if (!participant) {
      throw new Error('Participant not found.');
    }

    const cleaned = participantFields(fields);

    if (
      experiment.participants.some(
        item => item !== participant && item.id === cleaned.id
      )
    ) {
      throw new Error(
        'This participant ID already exists in this experiment.'
      );
    }

    Object.assign(participant, cleaned);

    return participant;
  }

  saveSession(experimentId, participantId, at = new Date()) {
    const experiment = this.getExperiment(experimentId);

    const participant = experiment?.participants.find(
      item => item.id === participantId
    );

    if (!participant) {
      throw new Error('Participant not found.');
    }

    participant.savedSession = clone(participant.session);
    participant.savedAt = at.toISOString();

    return participant.savedAt;
  }
}
