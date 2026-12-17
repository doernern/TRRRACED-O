
import {
  DemoRepository, makeId, locationCount, newParticipantSession, participantStats,
  minutesToDuration, durationToMinutes
} from './model.js';

import {
  PHASE_LABELS, canStart, startPhase, stopPhase, addAnnotation, elapsedMs, formatDuration
} from './workflow.js';

import {
  readOfflineBackup,
  writeOfflineBackup,
  clearOfflineBackup
} from './offline-store.js';

const repository = new DemoRepository();

// The browser can only play a local audio file, not control USB/GPIO hardware.
const BUZZER_URL = '/static/audio/buzzer.mp3';
const ETHICAL_REVIEW_PDFS_URL = '/api/ethical-review-files';
const PARTICIPANT_INFORMATION_PDFS_URL = '/api/participant-information-files';
const PARTICIPANT_INFORMATION_LABELS = { briefing: 'Briefing', debriefing: 'Debriefing' };
let buzzerReady = false;
let buzzerAudio = null;

async function checkBuzzerAvailability() {
  try {
    const response = await fetch(BUZZER_URL, {
      method: 'HEAD',
      cache: 'no-store'
    });

    const audio = new Audio();
    if (!response.ok || !audio.canPlayType('audio/mpeg')) {
      throw new Error('Buzzer audio is unavailable.');
    }

    audio.src = BUZZER_URL;
    audio.preload = 'auto';
    buzzerAudio = audio;
    buzzerReady = true;
  } catch {
    buzzerAudio = null;
    buzzerReady = false;
  }

  if (appState.route.screen === 'session') renderSession();
}

let storageMode = 'demo';
let graphdbOnline = false;
let graphdbEverConnected = false;

let revision = null;
let latestRequestedState = null;
let lastPersistedState = null;
let uncertainState = null;

let saving = false;
let reconnecting = false;
let checkingHealth = false;

let writeBlocked = false;
let blockedReason = '';

let backupError = null;
let pendingBackupOperations = 0;
let backupQueue = Promise.resolve();
let editorLockHeld = false;

const AUTO_CHECKPOINT_MS = 5 * 60 * 1000;
const RECONNECT_INTERVAL_MS = 30 * 1000;


// -----------------------------------------------------------
// Only one browser tab may edit the repository at a time.
// -----------------------------------------------------------

async function acquireEditorLock() {
  if (
    typeof navigator === 'undefined' ||
    !navigator.locks?.request
  ) {
    console.warn(
      'Web Locks unavailable: open only one editor tab at a time.'
    );

    editorLockHeld = true;
    return true;
  }

  return new Promise(resolve => {
    navigator.locks.request(
      'trrraced-graphdb-editor',
      {
        mode: 'exclusive',
        ifAvailable: true
      },
      lock => {
        if (!lock) {
          resolve(false);
          return;
        }

        editorLockHeld = true;
        resolve(true);

        // Hold this lock until the browser tab closes.
        return new Promise(() => {});
      }
    ).catch(error => {
      console.error(
        'Could not acquire experiment editor lock:',
        error
      );

      resolve(false);
    });
  });
}


// -----------------------------------------------------------
// Determine whether GraphDB has unsynchronized changes.
// -----------------------------------------------------------

function isUnsynced() {
  return storageMode === 'graphdb' && (
    latestRequestedState !== lastPersistedState ||
    !graphdbOnline ||
    writeBlocked ||
    pendingBackupOperations > 0
  );
}


// -----------------------------------------------------------
// Update connection status and buttons.
// -----------------------------------------------------------

function updateStorageStatus(extra = '') {
  const badge =
    document.getElementById('storageStatus');

  const footer =
    document.getElementById('storageFooter');

  const retry =
    document.getElementById('retryGraphdbButton');

  const exporter =
    document.getElementById('exportRecoveryButton');


  if (badge) {
    if (storageMode === 'locked') {
      badge.textContent =
        'ANOTHER TAB IS EDITING · LOCKED';

    } else if (backupError) {
      badge.textContent =
        'LOCAL BACKUP ERROR · KEEP TAB OPEN';

    } else if (writeBlocked) {
      badge.textContent =
        blockedReason === 'conflict'
          ? 'GRAPHDB CONFLICT · NOT SAVED'
          : 'GRAPHDB WRITE REJECTED · NOT SAVED';

    } else if (
      storageMode === 'graphdb' &&
      !graphdbOnline
    ) {
      badge.textContent =
        pendingBackupOperations > 0
          ? 'GRAPHDB OFFLINE · SECURING LOCAL BACKUP'
          : 'GRAPHDB OFFLINE · BACKED UP LOCALLY';

    } else if (
      storageMode === 'graphdb' &&
      isUnsynced()
    ) {
      badge.textContent =
        `GRAPHDB MODE · SAVING${extra ? ` · ${extra}` : ''}`;

    } else if (storageMode === 'graphdb') {
      badge.textContent =
        `GRAPHDB MODE · ${extra || 'SAVED'}`;

    } else if (storageMode === 'recovery-error') {
      badge.textContent =
        'RECOVERY FAILED · DO NOT CONTINUE';

    } else {
      badge.textContent =
        'DEMO MODE · NOT PERSISTED';
    }
  }


  if (footer) {
    if (storageMode === 'locked') {
      footer.textContent =
        'Close this tab: the experiment is already open for editing in another tab.';

    } else if (backupError) {
      footer.textContent =
        'IndexedDB failed. Keep the tab open and export the current state immediately.';

    } else if (writeBlocked) {
      footer.textContent =
        'Automatic upload blocked to prevent data loss. Export local state; resolve the conflict/error before continuing.';

    } else if (
      storageMode === 'graphdb' &&
      !graphdbOnline
    ) {
      footer.textContent =
        'Offline state is stored in IndexedDB. Retrying GraphDB every 30 seconds.';

    } else if (
      storageMode === 'graphdb' &&
      isUnsynced()
    ) {
      footer.textContent =
        'Changes are being secured locally and uploaded to GraphDB.';

    } else if (storageMode === 'graphdb') {
      footer.textContent =
        'GraphDB confirmed. Live writes, local recovery, and 5-minute checkpoints are enabled.';

    } else if (storageMode === 'recovery-error') {
      footer.textContent =
        'Local recovery could not be read. No server data were loaded or overwritten.';

    } else {
      footer.textContent =
        'DEMO MODE: changes are temporary and will not be uploaded automatically.';
    }
  }


  if (retry) {
    retry.classList.toggle(
      'd-none',
      storageMode !== 'graphdb' || writeBlocked
    );

    retry.disabled =
      saving || reconnecting || checkingHealth;
  }

  if (exporter) {
    exporter.disabled =
      storageMode === 'locked' ||
      storageMode === 'recovery-error';
  }
}


// -----------------------------------------------------------
// Create an IndexedDB recovery record.
// -----------------------------------------------------------

function backupRecord() {
  return {
    version: 2,

    snapshot:
      latestRequestedState ||
      JSON.stringify(repository.exportState()),

    revision,
    lastPersistedState,
    uncertainState,
    writeBlocked,
    blockedReason,

    savedAt: new Date().toISOString()
  };
}


// -----------------------------------------------------------
// Serialize local backup operations.
// -----------------------------------------------------------

function enqueueBackupOperation(operation) {
  pendingBackupOperations += 1;

  const next = backupQueue
    .catch(() => {})
    .then(operation);

  backupQueue = next
    .then(
      value => {
        backupError = null;
        return value;
      },

      error => {
        backupError = error;

        console.error(
          'Critical: IndexedDB recovery operation failed:',
          error
        );

        toast(
          'Local recovery storage failed. Keep this tab open and export a JSON backup.',
          true
        );

        throw error;
      }
    )
    .finally(() => {
      pendingBackupOperations -= 1;
      updateStorageStatus();
    });

  // Prevent unhandled-rejection warnings.
  void backupQueue.catch(() => {});

  updateStorageStatus();

  return backupQueue;
}


function saveLocalBackup() {
  if (storageMode !== 'graphdb') {
    return Promise.resolve();
  }

  // Capture the state immediately.
  const record = backupRecord();

  return enqueueBackupOperation(
    () => writeOfflineBackup(record)
  );
}


function clearLocalBackup() {
  return enqueueBackupOperation(
    () => clearOfflineBackup()
  );
}


// -----------------------------------------------------------
// Mark GraphDB unavailable without discarding local state.
// -----------------------------------------------------------

function markGraphDbOffline(
  message,
  possiblyCommittedState = null
) {
  if (storageMode !== 'graphdb') {
    return;
  }

  const firstFailure = graphdbOnline;

  graphdbOnline = false;

  if (possiblyCommittedState) {
    uncertainState = possiblyCommittedState;
  }

  latestRequestedState =
    JSON.stringify(repository.exportState());

  void saveLocalBackup();

  updateStorageStatus();

  if (firstFailure) {
    toast(
      `${message} Local recovery is active; automatic reconnect will continue.`,
      true
    );
  }
}


// -----------------------------------------------------------
// Block invalid writes or revision conflicts.
// -----------------------------------------------------------

function blockRemoteWrites(reason, message) {
  writeBlocked = true;
  blockedReason = reason;

  void saveLocalBackup();

  updateStorageStatus();

  toast(message, true);
}


// -----------------------------------------------------------
// Send one snapshot to Flask.
// -----------------------------------------------------------

async function putState(snapshot, baseRevision) {
  const response = await fetch(
    '/api/state',
    {
      method: 'PUT',

      headers: {
        'Content-Type': 'application/json'
      },

      body: JSON.stringify({
        state: JSON.parse(snapshot),
        revision: baseRevision
      }),

      cache: 'no-store'
    }
  );

  const data =
    await response.json().catch(() => ({}));

  return {
    response,
    data
  };
}


// -----------------------------------------------------------
// Handle failed GraphDB writes.
// -----------------------------------------------------------

function handleSaveError(response, data, outgoing) {
  if (response.status === 409) {
    blockRemoteWrites(
      'conflict',
      'GraphDB was modified elsewhere. Nothing was overwritten; export the local state before resolving the conflict.'
    );

  } else if (
    [502, 503, 504].includes(response.status)
  ) {
    markGraphDbOffline(
      data.error ||
        'GraphDB is temporarily unavailable.',
      outgoing
    );

  } else {
    blockRemoteWrites(
      'rejected',
      `GraphDB rejected this write (HTTP ${response.status}). Local data were retained. ${data.error || ''}`
    );
  }

  return false;
}


// -----------------------------------------------------------
// Persist all pending changes.
// -----------------------------------------------------------

async function saveLatestState() {
  if (
    saving ||
    storageMode !== 'graphdb' ||
    !graphdbOnline ||
    writeBlocked
  ) {
    return false;
  }

  saving = true;

  updateStorageStatus('SAVING');

  try {
    while (
      latestRequestedState &&
      latestRequestedState !== lastPersistedState
    ) {
      const outgoing = latestRequestedState;

      // Record the possibly-committed request
      // BEFORE sending it to GraphDB.
      uncertainState = outgoing;

      try {
        await saveLocalBackup();
      } catch {
        // Never transmit if local recovery failed.
        return false;
      }

      let reply;

      try {
        reply = await putState(
          outgoing,
          revision
        );

      } catch {
        markGraphDbOffline(
          'GraphDB connection was interrupted.',
          outgoing
        );

        return false;
      }

      if (!reply.response.ok) {
        return handleSaveError(
          reply.response,
          reply.data,
          outgoing
        );
      }

      if (
        typeof reply.data.revision !== 'string'
      ) {
        markGraphDbOffline(
          'GraphDB returned an invalid save confirmation.',
          outgoing
        );

        return false;
      }

      revision = reply.data.revision;
      lastPersistedState = outgoing;
      uncertainState = null;

      // Keep the confirmed revision in IndexedDB
      // before deleting the old recovery copy.
      const wasLatest =
        latestRequestedState === outgoing;

      try {
        await saveLocalBackup();

        if (
          wasLatest &&
          latestRequestedState === outgoing
        ) {
          await clearLocalBackup();
        }

      } catch {
        return false;
      }
    }

    return true;

  } finally {
    saving = false;
    updateStorageStatus();
  }
}


// -----------------------------------------------------------
// Queue every state change, even while offline.
// -----------------------------------------------------------

function queuePersistence(previousSnapshot) {
  const snapshot =
    JSON.stringify(repository.exportState());

  if (
    storageMode !== 'graphdb' ||
    snapshot === previousSnapshot
  ) {
    return;
  }

  latestRequestedState = snapshot;

  // Keep local recovery even after a conflict.
  void saveLocalBackup();

  if (!writeBlocked && graphdbOnline) {
    void saveLatestState();

  } else {
    updateStorageStatus();
  }
}

// Reconnect and flush the pending state.
// -----------------------------------------------------------

async function reconnectAndFlush() {
  if (
    storageMode !== 'graphdb' ||
    !graphdbEverConnected ||
    writeBlocked ||
    reconnecting ||
    saving
  ) {
    return false;
  }

  reconnecting = true;

  updateStorageStatus('RECONNECTING');

  try {
    let reply;

    try {
      reply = await fetch(
        '/api/state',
        { cache: 'no-store' }
      );

    } catch {
      markGraphDbOffline(
        'GraphDB reconnect failed.'
      );

      return false;
    }

    const payload =
      await reply.json().catch(() => ({}));

    if (
      !reply.ok ||
      payload.mode !== 'graphdb' ||
      typeof payload.revision !== 'string'
    ) {
      markGraphDbOffline(
        payload.reason ||
          'GraphDB is still unavailable.'
      );

      return false;
    }


    // -------------------------------------------------------
    // Check whether GraphDB changed while offline.
    // -------------------------------------------------------

    if (revision !== payload.revision) {

      if (uncertainState) {
        // A previous PUT might already have succeeded.
        // Retry safely using the old revision.
        let confirmation;

        try {
          confirmation = await putState(
            uncertainState,
            revision
          );

        } catch {
          markGraphDbOffline(
            'GraphDB retry failed.'
          );

          return false;
        }

        if (!confirmation.response.ok) {
          return handleSaveError(
            confirmation.response,
            confirmation.data,
            uncertainState
          );
        }

        if (
          typeof confirmation.data.revision !== 'string'
        ) {
          markGraphDbOffline(
            'GraphDB returned an invalid retry confirmation.'
          );

          return false;
        }

        revision = confirmation.data.revision;
        lastPersistedState = uncertainState;
        uncertainState = null;

      } else {
        const remoteSnapshot =
          JSON.stringify(payload.state);

        if (
          remoteSnapshot === lastPersistedState ||
          remoteSnapshot === latestRequestedState
        ) {
          revision = payload.revision;

          if (
            remoteSnapshot === latestRequestedState
          ) {
            lastPersistedState =
              latestRequestedState;
          }

        } else {
          blockRemoteWrites(
            'conflict',
            'GraphDB changed while this tab was offline. Automatic upload was stopped.'
          );

          return false;
        }
      }

    } else {
      // The uncertain write did not change the server.
      uncertainState = null;
    }


    // -------------------------------------------------------
    // Upload pending local changes.
    // -------------------------------------------------------

    graphdbOnline = true;

    latestRequestedState =
      JSON.stringify(repository.exportState());

    await saveLocalBackup();

    if (
      latestRequestedState === lastPersistedState
    ) {
      await clearLocalBackup();

      updateStorageStatus('SAVED');
      return true;
    }

    const saved =
      await saveLatestState();

    if (saved) {
      toast(
        'GraphDB reconnected. All pending changes were synchronized.'
      );
    }

    return saved;

  } catch (error) {
    console.error(
      'Reconnect/recovery could not complete:',
      error
    );

    // Do not overwrite local state on recovery errors.
    updateStorageStatus();

    return false;

  } finally {
    reconnecting = false;
    updateStorageStatus();
  }
}


// -----------------------------------------------------------
// Periodic health check and reconnect.
// -----------------------------------------------------------

async function checkGraphdbAvailability() {
  if (
    checkingHealth ||
    reconnecting ||
    saving ||
    storageMode !== 'graphdb' ||
    writeBlocked
  ) {
    return;
  }

  if (!graphdbOnline) {
    void reconnectAndFlush();
    return;
  }

  if (
    latestRequestedState !== lastPersistedState
  ) {
    void saveLatestState();
    return;
  }

  checkingHealth = true;

  try {
    const result = await fetch(
      '/api/health',
      { cache: 'no-store' }
    );

    const payload = await result.json();

    if (
      !result.ok ||
      payload.mode !== 'graphdb' ||
      !payload.kgConnected
    ) {
      markGraphDbOffline(
        'GraphDB health check failed.'
      );
    }

  } catch {
    markGraphDbOffline(
      'GraphDB health check failed.'
    );

  } finally {
    checkingHealth = false;
    updateStorageStatus();
  }
}


// -----------------------------------------------------------
// Load IndexedDB recovery before attempting server load.
// -----------------------------------------------------------

async function initializeStorage() {
  content.textContent =
    'Loading experiment library...';


  // Prevent simultaneous editors.
  if (!await acquireEditorLock()) {
    storageMode = 'locked';

    content.textContent =
      'This experiment is already open for editing in another tab. Use the existing tab or close it before reloading this one.';

    updateStorageStatus();
    return;
  }


  // Read pending local state before contacting GraphDB.
  let backup;

  try {
    backup = await readOfflineBackup();

  } catch (error) {
    storageMode = 'recovery-error';
    backupError = error;

    console.error(
      'Could not inspect local recovery storage:',
      error
    );

    content.textContent =
      'Local recovery storage cannot be read. Do not continue or clear browser data. Check browser settings or use the emergency export if possible.';

    updateStorageStatus();
    return;
  }


  // Restore unsynchronized data first.
  if (backup?.snapshot) {
    try {
      repository.replaceState(
        JSON.parse(backup.snapshot)
      );

      storageMode = 'graphdb';
      graphdbOnline = false;
      graphdbEverConnected = true;

      revision = backup.revision ?? null;

      lastPersistedState =
        backup.lastPersistedState ?? null;

      uncertainState =
        backup.uncertainState ?? null;

      latestRequestedState =
        backup.snapshot;

      writeBlocked =
        Boolean(backup.writeBlocked);

      blockedReason =
        backup.blockedReason ||
        (writeBlocked ? 'conflict' : '');

      render();

      updateStorageStatus(
        'LOCAL RECOVERY RESTORED'
      );

      if (!writeBlocked) {
        void reconnectAndFlush();
      }

      return;

    } catch (error) {
      storageMode = 'recovery-error';
      backupError = error;

      console.error(
        'Local backup is damaged and was NOT deleted:',
        error
      );

      content.textContent =
        'Local recovery data could not be parsed. It was not removed. Do not enter new data or clear this browser profile.';

      updateStorageStatus();
      return;
    }
  }


  // No local recovery: try normal GraphDB startup.
  try {
    const response = await fetch(
      '/api/state',
      { cache: 'no-store' }
    );

    if (!response.ok) {
      throw new Error(
        `HTTP ${response.status}`
      );
    }

    const payload =
      await response.json();

    if (payload.mode === 'graphdb') {
      repository.replaceState(
        payload.state
      );

      revision = payload.revision;

      storageMode = 'graphdb';
      graphdbOnline = true;
      graphdbEverConnected = true;

      lastPersistedState =
        JSON.stringify(repository.exportState());
    }

  } catch (error) {
    // Only a cold start without a local backup
    // may enter real DEMO MODE.
    console.warn(
      'GraphDB unavailable at cold start, using DEMO data:',
      error.message
    );

    storageMode = 'demo';
    graphdbOnline = false;
  }

  updateStorageStatus();
  render();
}


// -----------------------------------------------------------
// Emergency export of all current experiment data.
// -----------------------------------------------------------

function exportEmergencyBackup() {
  const body = {
    exportedAt: new Date().toISOString(),

    source:
      'TRRRACED local experiment recovery',

    synchronized:
      storageMode === 'graphdb' &&
      graphdbOnline &&
      !isUnsynced(),

    revision,

    state: repository.exportState()
  };

  const blob = new Blob(
    [JSON.stringify(body, null, 2)],
    { type: 'application/json' }
  );

  const url =
    URL.createObjectURL(blob);

  const anchor =
    document.createElement('a');

  anchor.href = url;

  anchor.download =
    `TRRRACED-emergency-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;

  document.body.appendChild(anchor);

  anchor.click();
  anchor.remove();

  setTimeout(
    () => URL.revokeObjectURL(url),
    1000
  );

  toast(
    'Emergency JSON export prepared. Store this file securely: it contains participant data.'
  );
}

const appState = {
  route: { screen: 'welcome' },
  history: [],
  draft: null,
  originalExperimentId: null,
  selections: {},
  modalElement: null
};

const content = document.getElementById('mainContent');
const modalHost = document.getElementById('modalHost');
const toastHost = document.getElementById('toastHost');
const backButton = document.getElementById('backButton');
document.getElementById('currentYear').textContent = new Date().getFullYear();

function htmlEscape(text) {
  return String(text ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function fmtDate(iso) {
  return iso ? new Date(iso).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '--:--:--';
}

function meanAge(value) { return value == null ? '-' : Number(value.toFixed(1)).toString(); }

function plural(count, word) { return `${count} ${word}${count === 1 ? '' : 's'}`; }

function clone(value) { return JSON.parse(JSON.stringify(value)); }

function buttonDisabled(disabled) { return disabled ? 'disabled' : ''; }

function requiredCurrentExperiment() {
  const experiment = repository.getExperiment(appState.route.experimentId);
  if (!experiment) throw new Error('Experiment not found.');
  return experiment;
}

function currentParticipant() {
  const experiment = requiredCurrentExperiment();
  const participant = experiment.participants.find(item => item.id === appState.route.participantId);
  if (!participant) throw new Error('Participant not found.');
  return { experiment, participant, session: participant.session };
}

function sessionSelection(experimentId, participantId) {
  const key = `${experimentId}/${participantId}`;

  appState.selections[key] ??= {
    stimulusId: '',
    selfReportId: '',
    baselineReportId:
      repository.getExperiment(experimentId)?.baselineReportId || ''
  };

  return appState.selections[key];
}

function toast(message, isError = false) {
  while (toastHost.querySelectorAll('.toast').length >= 3) toastHost.querySelector('.toast')?.remove();
  const element = document.createElement('div');
  element.className = 'toast align-items-center border-0';
  element.setAttribute('role', isError ? 'alert' : 'status');
  element.innerHTML = `<div class="d-flex"><div class="toast-body">${htmlEscape(message)}</div><button type="button" class="btn-close me-2 m-auto" data-bs-dismiss="toast" aria-label="Close"></button></div>`;
  element.style.borderLeft = `4px solid ${isError ? '#bd5555' : '#1b8f70'}`;
  toastHost.appendChild(element);
  const instance = new bootstrap.Toast(element, { delay: 3400 });
  element.addEventListener('hidden.bs.toast', () => element.remove(), { once: true });
  instance.show();
}

function goTo(screen, extras = {}) {
  appState.history.push({ ...appState.route });
  appState.route = { screen, ...extras };
  render();
  window.scrollTo({ top: 0, behavior: 'instant' });
}
function goToExperimentsAfterSave() {
  appState.route = { screen: 'experiments' };
  appState.history = [{ screen: 'welcome' }];
  appState.draft = null;
  appState.originalExperimentId = null;
  render();
}
function goBack() {
  if (appState.modalElement) { closeModal(); return; }
  if (!appState.history.length) return;
  if (appState.route.screen === 'session') {
    const { session } = currentParticipant();
    if (session.active && !window.confirm('A phase is still running. The timer will continue while you are on another screen. Go back anyway?')) return;
  }
  appState.route = appState.history.pop();
  render();
  window.scrollTo({ top: 0, behavior: 'instant' });
}
backButton.addEventListener('click', goBack);

function setHeading(eyebrow, title, subtitle, meta = '') {
  document.getElementById('screenEyebrow').textContent = eyebrow;
  document.getElementById('screenTitle').textContent = title;
  document.getElementById('screenSubtitle').textContent = subtitle;
  document.getElementById('screenMeta').textContent = meta;
  backButton.disabled = appState.history.length === 0;
}

function renderWelcome() {
  setHeading('GET STARTED', 'Welcome', 'Set up experiments and annotate participant sessions.');
  content.innerHTML = `
    <div class="mb-4 mb-lg-5">
      <div class="eyebrow mb-2">Local research prototype</div>
      <p class="welcome-intro mb-3">A focused workspace for planning experiment stimuli, managing participants, and logging precisely timed phase events and observations.</p>
      <div class="info-banner d-inline-block">${storageMode === 'graphdb' ? 'GRAPHDB MODE: Data is loaded from GraphDB and each change is saved as RDF.' : 'DEMO MODE: Example data lives only in this browser tab and resets on refresh.'}</div>
    </div>
    <div class="row g-4">
      <div class="col-12 col-lg-6">
        <div class="welcome-card">
          <div class="card-icon" aria-hidden="true">&#9776;</div>
          <h2>Open existing experiments</h2>
          <p>Choose an experiment, edit its details, add participants, or resume a participant session.</p>
          <button type="button" class="btn btn-primary btn-lg w-100" data-action="open-experiments">Browse experiments <span aria-hidden="true">&rarr;</span></button>
        </div>
      </div>
      <div class="col-12 col-lg-6">
        <div class="welcome-card">
          <div class="card-icon" aria-hidden="true">+</div>
          <h2>Create a new experiment</h2>
          <p>Define experiment metadata, assign stimuli and configure available self-reports before collecting annotations.</p>
          <button type="button" class="btn btn-outline-primary btn-lg w-100" data-action="new-experiment">Set up experiment <span aria-hidden="true">&rarr;</span></button>
        </div>
      </div>
    </div>
    <div class="mt-4 mt-lg-5"><div class="flow-guide"><strong>WORKFLOW</strong> Experiment setup <span>&rarr;</span> Participant <span>&rarr;</span> Phase tracking <span>&rarr;</span> Annotations</div></div>
  `;
}

function stimuliSummary(experiment) {
  const names = repository.getStimuli(experiment.stimulusIds).map(item => item.name);
  if (!names.length) return 'Choose stimuli';
  return names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
}

function statusBadge(status) {
  const badges = {
    empty: ['Not started', 'secondary'],
    ready: ['Ready', 'info'],
    in_progress: ['In progress', 'warning'],
    complete: ['Completed', 'success']
  };

  const [label, color] = badges[status] ?? ['Unknown', 'secondary'];

  return `<span class="badge rounded-pill text-bg-${color}">${label}</span>`;
}

function experimentStatus(experiment) {
  const statuses = experiment.participants.map(

    participant => participant.session.status
  );

  if (!statuses.length) return 'empty';

  if (statuses.every(status => status === 'complete')) {
    return 'complete';
  }

  if (statuses.some(status =>
    status === 'in_progress' || status === 'complete'
  )) {
    return 'in_progress';
  }

  return 'ready';
}

function renderExperiments() {
  setHeading('SCREEN 02 / EXPERIMENTS', 'Select an experiment', 'Edit details inline, manage stimuli, or start a participant session.', `${plural(repository.experiments.length, 'experiment')} in ${storageMode === 'graphdb' ? 'GraphDB' : 'demo memory'}`);
  const rows = repository.experiments.map(experiment => {
    const stats = participantStats(experiment);
    return `<tr>
      <td><input type="text" class="form-control form-control-sm edit-input" aria-label="Experiment ID for ${htmlEscape(experiment.name)}" data-edit-experiment="id" data-experiment-id="${htmlEscape(experiment.id)}" value="${htmlEscape(experiment.id)}" title="Edit experiment ID"></td>
      <td><input type="text" class="form-control form-control-sm edit-input name-input" aria-label="Experiment name for ${htmlEscape(experiment.id)}" data-edit-experiment="name" data-experiment-id="${htmlEscape(experiment.id)}" value="${htmlEscape(experiment.name)}" title="Edit experiment name"></td>
      <td class="text-center"><span class="readonly-stat">${stats.count}</span></td>
      <td class="text-center"><span class="readonly-stat">${meanAge(stats.meanAge)}</span></td>
      <td>${statusBadge(experimentStatus(experiment))}</td>
      <td><button type="button" class="btn btn-outline-secondary btn-sm text-start" data-action="pick-stimuli" data-experiment-id="${htmlEscape(experiment.id)}" title="Select one or more stimuli" style="max-width:245px"><span class="d-inline-block text-truncate align-middle" style="max-width:192px">${htmlEscape(stimuliSummary(experiment))}</span> <span aria-hidden="true">&#9662;</span></button></td>
      <td>
        <div class="d-flex gap-2 flex-wrap">
          <button class="btn btn-primary btn-sm" type="button" data-action="new-participant" data-experiment-id="${htmlEscape(experiment.id)}">+ Participant</button>
          <button class="btn btn-outline-primary btn-sm" type="button" data-action="participants" data-experiment-id="${htmlEscape(experiment.id)}">Participants</button>
          <button class="btn btn-outline-secondary btn-sm" type="button" data-action="configure-experiment" data-experiment-id="${htmlEscape(experiment.id)}">Setup</button>
          <button class="btn btn-outline-danger btn-sm" type="button" data-action="delete-experiment" data-experiment-id="${htmlEscape(experiment.id)}">Delete</button>        </div>
      </td>
    </tr>`;
  }).join('');
  content.innerHTML = `
    <div class="section-heading mb-3">
      <div><h2>Experiment library</h2><p class="small-muted mb-0 mt-1">Participant counts and mean ages are calculated automatically.</p></div>
      <button type="button" class="btn btn-primary" data-action="new-experiment">+ New experiment</button>
    </div>
    <div class="surface overflow-hidden">
      <div class="table-responsive">
        <table class="table experiment-table align-middle mb-0">
          <thead><tr><th>Experiment ID</th><th>Name</th><th class="text-center">Participants</th><th class="text-center">Mean age</th><th>Status</th><th>Stimuli (multi-select)</th><th>Actions</th></tr></thead>
          <tbody>${rows || '<tr><td class="table-empty" colspan="7">No experiments yet. Create your first experiment to get started.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
    <div class="d-flex flex-wrap gap-2 justify-content-between mt-3">
      <div class="table-hint">Tip: click an Experiment ID or Name to edit it. Stimuli can be selected from the shared catalog.</div>
      <div class="table-hint">${storageMode === 'graphdb' ? 'Changes are persisted to GraphDB.' : 'All changes are temporary in DEMO MODE.'}</div>
    </div>
  `;
}

function setupStimulusRows(draft) {
  const stimuli = repository.getStimuli(draft.stimulusIds);

  if (!stimuli.length) {
    return '<div class="empty-state">No stimuli assigned yet. Choose from the catalog or create a new stimulus.</div>';
  }

  return stimuli.map(item => {
    const linked = (draft.reportLinks ?? [])
      .filter(link => link.stimulusId === item.id)
      .map(link =>
        draft.selfReports.find(
          report => report.id === link.selfReportId
        )?.name
      )
      .filter(Boolean);

    return `
      <div class="item-row">
        <div class="flex-grow-1 min-width-0">
          <div class="item-title">
            ${htmlEscape(item.name)}
            <span class="badge-subtle ms-1">
              ${htmlEscape(item.id)}
            </span>
          </div>

          <div class="item-detail">
            ${htmlEscape(item.description || 'No description')}
          </div>

          <div class="item-detail">
            ${htmlEscape(
              [item.target, item.time, item.location]
                .filter(Boolean)
                .join(' | ')
            )}
          </div>

          <div class="item-detail">
            Mistake buzzer:
            ${item.buzzerEnabled === true ? 'Enabled' : 'Disabled'}
          </div>

          <div class="item-detail">
            Linked self-reports:
            ${htmlEscape(
              linked.join(', ') ||
              'None (all available by default)'
            )}
          </div>
        </div>

        <div class="d-flex gap-2 flex-wrap">
          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            data-action="link-reports"
            data-stimulus-id="${htmlEscape(item.id)}">
            Link reports
          </button>

          <button
            type="button"
            class="btn btn-outline-primary btn-sm"
            data-action="edit-stimulus"
            data-stimulus-id="${htmlEscape(item.id)}">
            Edit
          </button>

          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            data-action="remove-draft-stimulus"
            data-stimulus-id="${htmlEscape(item.id)}">
            Remove
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function setupReportsRows(draft) {
  if (!draft.selfReports.length) {
    return '<div class="empty-state">No self-reports assigned yet. Select existing or create one.</div>';
  }

  return draft.selfReports.map(report => {
    const linked = (draft.reportLinks ?? [])
      .filter(link => link.selfReportId === report.id)
      .map(link =>
        repository.getStimulus(link.stimulusId)?.name
      )
      .filter(Boolean);

    return `
      <div class="item-row">
        <div class="flex-grow-1">
          <div class="item-title">
            ${htmlEscape(report.name)}
            <span class="badge-subtle ms-1">
              ${htmlEscape(report.id)}
            </span>
          </div>

          <div class="item-detail">
            ${htmlEscape(
              report.reference || 'No reference specified'
            )}
          </div>

          <div class="item-detail">
            Linked stimuli:
            ${htmlEscape(
              linked.join(', ') ||
              'None (all available by default)'
            )}
          </div>
        </div>

        <div class="d-flex gap-2 flex-wrap">
          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            data-action="link-stimuli"
            data-report-id="${htmlEscape(report.id)}">
            Link stimuli
          </button>

          <button
            type="button"
            class="btn btn-outline-primary btn-sm"
            data-action="edit-report"
            data-report-id="${htmlEscape(report.id)}">
            Edit
          </button>

          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            data-action="remove-report"
            data-report-id="${htmlEscape(report.id)}">
            Remove
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function setupDeviceRows(draft) {
  if (!(draft.devices ?? []).length) {
    return '<div class="empty-state">No devices configured yet.</div>';
  }

  return draft.devices.map(device => `
    <div class="item-row">
      <div class="flex-grow-1">
        <div class="item-title">
          ${htmlEscape(device.name)}
          <span class="badge-subtle ms-1">
            ${htmlEscape(device.id)}
          </span>
        </div>

        <div class="item-detail">
          ${htmlEscape(device.description || 'No description')}
        </div>

        <div class="item-detail">
          ${plural(device.sensors.length, 'sensor')}:
          ${htmlEscape(
            device.sensors.map(sensor =>
              `${sensor.name} (${sensor.placement || 'not specified'}, ` +
              `${sensor.samplingRateHz == null ? 'rate not specified' : `${sensor.samplingRateHz} Hz`})`
            ).join(', ') || 'None'
          )}
        </div>

      </div>

      <div class="d-flex gap-2 flex-wrap">
        <button
          type="button"
          class="btn btn-outline-primary btn-sm"
          data-action="edit-device"
          data-device-id="${htmlEscape(device.id)}">
          Edit
        </button>

        <button
          type="button"
          class="btn btn-outline-secondary btn-sm"
          data-action="remove-device"
          data-device-id="${htmlEscape(device.id)}">
          Remove
        </button>
      </div>
    </div>
  `).join('');
}

function participantInformationFields(draft) {
  return Object.entries(PARTICIPANT_INFORMATION_LABELS).map(([kind, label]) => {
    const path = draft.participantInformation?.[kind];
    const pending = draft.participantInformationFiles?.[kind];
    return `
      <div class="col-12 col-md-6">
        <label class="form-label" for="setup-${kind}-pdf">${label} PDF</label>
        <input id="setup-${kind}-pdf" type="file" class="form-control" accept=".pdf,application/pdf" data-participant-information-file="${kind}" aria-describedby="participantInformationPdfHelp" ${storageMode !== 'graphdb' || draft.uploadingStudyPdfs ? 'disabled' : ''}>
        ${path || pending ? `
          <div class="d-flex align-items-center flex-wrap gap-2 mt-2">
            ${pending ? `<span class="text-break">${htmlEscape(pending.name)}</span>` : participantInformationLink(path, label)}
            <button type="button" class="btn btn-outline-secondary btn-sm" data-action="remove-participant-information-pdf" data-kind="${kind}" ${draft.uploadingStudyPdfs ? 'disabled' : ''}>${pending ? 'Clear selection' : 'Remove PDF'}</button>
          </div>` : ''}
      </div>`;
  }).join('');
}

function participantInformationLink(path, label) {
  const filename = path.split('/').pop();
  return `<a href="${PARTICIPANT_INFORMATION_PDFS_URL}/${encodeURIComponent(filename)}">Download ${label.toLowerCase()} PDF</a>`;
}

function renderSetup() {
  const draft = appState.draft;
  const editing = appState.originalExperimentId != null;
  const review = draft.ethicalReview;
  const pendingPdf = draft.ethicalReviewFile;
  const storedPdf = review?.pdfPath?.split('/').pop();
  const uploading = draft.uploadingStudyPdfs;
  setHeading('SCREEN 03 / EXPERIMENT SETUP', editing ? 'Edit experiment setup' : 'New experiment setup', 'Define metadata, associate stimuli, and prepare the self-report choices used during a session.');
  const selectedStimuli = repository.getStimuli(draft.stimulusIds);
  const nLocations = locationCount(selectedStimuli);
  content.innerHTML = `
    <div class="row g-4">
      <div class="col-12 col-xl-7">
        <section class="surface card-body-spacious mb-4">
          <div class="section-heading"><h2>Experiment details</h2><span class="badge-subtle">${editing ? 'Edit mode' : 'New record'}</span></div>
          <form id="setupForm">
            <div class="row g-3">
              <div class="col-12 col-md-5"><label class="form-label" for="setupId">Experiment ID *</label><input id="setupId" name="id" data-draft-field="id" class="form-control" required maxlength="80" value="${htmlEscape(draft.id)}"></div>
              <div class="col-12 col-md-7"><label class="form-label" for="setupName">Name *</label><input id="setupName" name="name" data-draft-field="name" class="form-control" required maxlength="160" placeholder="e.g. Stress response study" value="${htmlEscape(draft.name)}"></div>
              <div class="col-12">
                <label class="form-label" for="setupDescription">Study Description</label>
                <textarea id="setupDescription" name="description" data-draft-field="description" class="form-control" rows="3">${htmlEscape(draft.description)}</textarea>
              </div>
              <div class="col-12 col-md-6"><label class="form-label" for="setupAuthor">Author</label><input id="setupAuthor" name="author" data-draft-field="author" class="form-control" maxlength="160" placeholder="Research team" value="${htmlEscape(draft.author)}"></div>
              <div class="col-12 col-md-6"><label class="form-label" for="setupDomain">Domain</label><input id="setupDomain" name="domain" data-draft-field="domain" class="form-control" maxlength="160" placeholder="e.g. Stress" value="${htmlEscape(draft.domain)}"></div>
              <div class="col-12">
                <div class="form-check">
                  <input id="setupEthicalReview" type="checkbox" class="form-check-input" ${review ? 'checked' : ''} ${uploading ? 'disabled' : ''}>
                  <label for="setupEthicalReview" class="form-check-label">Ethical review available</label>
                </div>
                ${review ? `
                  <div class="mt-3">
                    <label class="form-label" for="setupEthicalReviewPdf">Ethical review PDF</label>
                    <input id="setupEthicalReviewPdf" type="file" class="form-control" accept=".pdf,application/pdf" aria-describedby="ethicalReviewPdfHelp" ${storageMode !== 'graphdb' || uploading ? 'disabled' : ''}>
                    <div class="form-text" id="ethicalReviewPdfHelp">${storageMode === 'graphdb' ? 'Maximum file size: 10 MiB.' : 'PDF uploads are available in GraphDB mode.'}</div>
                    ${storedPdf || pendingPdf ? `
                      <div class="d-flex align-items-center flex-wrap gap-2 mt-2">
                        ${pendingPdf ? `<span class="text-break">${htmlEscape(pendingPdf.name)}</span>` :
                          `<a href="${ETHICAL_REVIEW_PDFS_URL}/${encodeURIComponent(storedPdf)}">Download attached PDF</a>`}
                        <button type="button" class="btn btn-outline-secondary btn-sm" data-action="remove-ethical-review-pdf" ${uploading ? 'disabled' : ''}>${pendingPdf ? 'Clear selection' : 'Remove PDF'}</button>
                      </div>` : ''}
                  </div>` : ''}
              </div>
              <fieldset class="col-12">
                <legend class="h6 mb-2">Participant information</legend>
                <div class="row g-3">${participantInformationFields(draft)}</div>
                <div class="form-text" id="participantInformationPdfHelp">${storageMode === 'graphdb' ? 'Maximum file size: 10 MiB per PDF.' : 'PDF uploads are available in GraphDB mode.'}</div>
              </fieldset>
            </div>
          </form>
        </section>
        <section class="surface card-body-spacious mb-4">
          <div class="section-heading"><div><h2>Stimuli</h2><p class="small-muted mb-0 mt-1">Choose stimuli available during this experiment.</p></div>
            <div class="d-flex gap-2"><button type="button" class="btn btn-outline-primary btn-sm" data-action="pick-draft-stimuli">Select existing</button><button type="button" class="btn btn-primary btn-sm" data-action="new-setup-stimulus">+ New stimulus</button></div></div>
          ${setupStimulusRows(draft)}
        </section>
          <section class="surface card-body-spacious">
            <div class="section-heading">
              <div>
                <h2>Self-report options</h2>
                <p class="small-muted mb-0 mt-1">
                  Assign existing reports and link them to stimuli
                  in either direction.
                </p>
              </div>

              <div class="d-flex gap-2 flex-wrap">
                <button
                  type="button"
                  class="btn btn-outline-primary btn-sm"
                  data-action="pick-reports">
                  Select existing
                </button>

                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  data-action="new-report">
                  + New self-report
                </button>
              </div>
            </div>

            ${setupReportsRows(draft)}
          </section>

          <section class="surface card-body-spacious mt-4">
            <div class="section-heading">
              <div>
                <h2>Baseline</h2>
                <p class="small-muted mb-0 mt-1">
                  Choose a self-report from the shared catalog, including
                  reports already used with stimuli. Selecting a report also
                  assigns it to this experiment if necessary.
                </p>
              </div>

              <button
                type="button"
                class="btn btn-outline-primary btn-sm"
                data-action="new-report">
                + New self-report
              </button>
            </div>

            <label
              class="form-label"
              for="setupBaselineReport">
              Self-report
            </label>

            <select
              id="setupBaselineReport"
              class="form-select"
              data-baseline-report>

              ${optionsHtml(
                repository.reports,
                draft.baselineReportId || '',
                'Select self-report...'
              )}
            </select>
          </section>

          <section class="surface card-body-spacious mt-4">
            <div class="section-heading">
              <div>
                <h2>Devices</h2>
                <p class="small-muted mb-0 mt-1">
                  Device metadata and its sensors.
                  Sensor measurements are imported separately.
                </p>
              </div>

              <div class="d-flex gap-2 flex-wrap">
                <button
                  type="button"
                  class="btn btn-outline-primary btn-sm"
                  data-action="pick-devices">
                  Select existing
                </button>

                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  data-action="new-device">
                  + New device
                </button>
              </div>
            </div>

            ${setupDeviceRows(draft)}
          </section>
      </div>
      <div class="col-12 col-xl-5">
        <div class="surface card-body-spacious mb-4">
          <div class="section-heading"><h2>Calculated overview</h2></div>
          <div class="row g-3">
            <div class="col-6"><div class="metric-card"><div class="metric-label">Number of stimuli</div><div class="metric-value">${selectedStimuli.length}</div></div></div>
            <div class="col-6"><div class="metric-card"><div class="metric-label">Number of locations</div><div class="metric-value">${nLocations}</div></div></div>
            <div class="col-6">
              <div class="metric-card">
                <div class="metric-label">Self-reports</div>
                <div class="metric-value">
                  ${draft.selfReports.length}
                </div>
              </div>
            </div>

            <div class="col-6">
              <div class="metric-card">
                <div class="metric-label">Devices / sensors</div>
                <div class="metric-value">
                  ${(draft.devices ?? []).length} /
                  ${(draft.devices ?? []).reduce(
                    (sum, device) => sum + device.sensors.length,
                    0
                  )}
                </div>
              </div>
            </div>
          </div>
          <p class="small-muted mt-3 mb-0">Locations are counted from unique, non-empty location names in assigned stimuli (comma-separated names are supported).</p>
        </div>
        <div class="info-banner mb-4">Experiments can be created without stimuli or reports, but both are required before a participant session can be started.</div>
        <button type="submit" form="setupForm" class="btn btn-primary btn-lg w-100" ${uploading ? 'disabled' : ''}>${uploading ? 'Uploading PDF…' : editing ? 'Save changes' : 'Create experiment'} <span aria-hidden="true">&rarr;</span></button>
        <div class="text-center small-muted mt-2">${storageMode === 'graphdb' ? 'GraphDB persistence is active.' : 'DEMO MODE: no RDF is written.'}</div>
      </div>
    </div>
  `;
}

function badgeForPhase(session, phase) {
  if (session.active?.phase === phase) return '<span class="phase-status live">● Running</span>';
  const finished = session.intervals.filter(item => item.phase === phase).length;
  if (finished) return `<span class="phase-status done">${plural(finished, 'completed run')}</span>`;
  return '<span class="phase-status">Not started</span>';
}
function sessionInformationConfirmation(experiment, session, kind) {
  const label = PARTICIPANT_INFORMATION_LABELS[kind];
  const field = `${kind}Completed`;
  const path = experiment.participantInformation?.[kind];
  return `
    <div class="mb-2">
      ${path ? participantInformationLink(path, label) : ''}
      <div class="form-check">
        <input id="${field}" type="checkbox" class="form-check-input" data-session-confirmation="${field}" ${session[field] ? 'checked' : ''} ${buttonDisabled(storageMode === 'locked' || storageMode === 'recovery-error')}>
        <label for="${field}" class="form-check-label">${label} completed</label>
      </div>
    </div>`;
}

function baselineCard(experiment, session, selection) {
  const reportSelection =
    selection.baselineReportId ||
    experiment.baselineReportId ||
    '';

  const oldBaseline =
    session.separateBaselineReport !== true &&
    (session.intervals ?? []).some(
      item => item.phase === 'baseline'
    );

  function controls(phase, caption, extra = '') {
    const active = session.active?.phase === phase;
    const allowed = canStart(session, phase);

    return `
      <div class="py-2">
        <div class="phase-card-head">
          <strong>${htmlEscape(caption)}</strong>
          ${badgeForPhase(session, phase)}
        </div>

        ${extra}

        <div class="d-flex align-items-center gap-2 flex-wrap">
          <button
            type="button"
            class="btn btn-success btn-sm"
            data-action="start-phase"
            data-phase="${phase}"
            ${buttonDisabled(!allowed)}>
            Start
          </button>

          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            data-action="stop-phase"
            data-phase="${phase}"
            ${buttonDisabled(!active)}>
            Stop
          </button>

          <span
            class="phase-elapsed ms-auto"
            data-phase-elapsed="${phase}">
            ${active ? '00:00:00' : ''}
          </span>
        </div>
      </div>
    `;
  }

  return `
    <div class="phase-card">
      <h3 class="mb-2">Baseline</h3>
      <p>
        Record the baseline, then start and stop
        the self-report separately.
      </p>

      ${sessionInformationConfirmation(experiment, session, 'briefing')}
      ${controls('baseline', 'Baseline recording')}

      <hr class="my-2">

      ${controls('baselineSelfReport', 'Self-report', `
        <label
          class="form-label mb-1"
          for="baselineReport">
          Self-report
        </label>

        <select
          id="baselineReport"
          class="form-select form-select-sm mb-3"
          data-selection="baselineReportId"
          ${buttonDisabled(!canStart(session, 'baselineSelfReport'))}>

          ${optionsHtml(
            experiment.selfReports,
            reportSelection,
            'Select self-report...'
          )}
        </select>

        ${oldBaseline
          ? `<div class="small-muted mb-2">
               Legacy session: no separately timed
               self-report was recorded.
             </div>`
          : ''}
      `)}
    </div>
  `;
}

function phaseCard({ phase, description, session, extra = '', extraActions = '', showStopLabel }) {
  const active = session.active?.phase === phase;
  const finished = session.intervals.some(item => item.phase === phase);
  const status = active ? 'active' : (finished ? 'completed' : '');
  const allowed = canStart(session, phase);
  const buttonText = showStopLabel || 'Stop';
  const startTitle = phase === 'recovery' && !allowed && session.cyclesCompleted === 0 ? 'Complete at least one cycle first' : 'Start phase';
  return `<div class="phase-card ${status}">
    <div class="phase-card-head"><h3>${htmlEscape(PHASE_LABELS[phase])}</h3>${badgeForPhase(session, phase)}</div>
    <p>${htmlEscape(description)}</p>
    ${extra}
    <div class="d-flex align-items-center gap-2 flex-wrap">
      <button type="button" class="btn btn-success btn-sm" data-action="start-phase" data-phase="${phase}" title="${htmlEscape(startTitle)}" ${buttonDisabled(!allowed)}>Start</button>
      <button type="button" class="btn ${phase === 'recovery' ? 'btn-warm' : 'btn-outline-secondary'} btn-sm" data-action="stop-phase" data-phase="${phase}" ${buttonDisabled(!active)}>${buttonText}</button>
      ${extraActions}
      <span class="phase-elapsed ms-auto" data-phase-elapsed="${phase}">${active ? '00:00:00' : ''}</span>
    </div>
  </div>`;
}

function optionsHtml(items, chosenId, placeholder) {
  return `<option value="">${htmlEscape(placeholder)}</option>` + items.map(item => `<option value="${htmlEscape(item.id)}" ${item.id === chosenId ? 'selected' : ''}>${htmlEscape(item.name)} (${htmlEscape(item.id)})</option>`).join('');
}

function intervalLabel(interval, experiment) {
  let qualifier = '';

  if (interval.phase === 'baseline' && interval.selfReportId) {
    const name = experiment.selfReports.find(
      report => report.id === interval.selfReportId
    )?.name || interval.selfReportId;

    return `Baseline - Self-report: ${name}`;
  }

  if (interval.phase === 'baselineSelfReport') {
    const name = experiment.selfReports.find(
      report => report.id === interval.selfReportId
    )?.name || interval.selfReportId || 'Unknown';

    return `Self-report: ${name} (Baseline)`;
  }

  if (interval.phase === 'stimulus') {
    qualifier = repository.getStimulus(
      interval.stimulusId
    )?.name || interval.stimulusId;
  }

  if (interval.phase === 'selfReport') {
    qualifier = experiment.selfReports.find(
      report => report.id === interval.selfReportId
    )?.name || interval.selfReportId;
  }

  return `${PHASE_LABELS[interval.phase]}${
    qualifier ? `: ${qualifier}` : ''
  }`;
}

function reportsForCycle(experiment, session, selection) {
  const cycle = session.cyclesCompleted + 1;

  const lastStimulus = [...session.intervals]
    .reverse()
    .find(
      item =>
        item.phase === 'stimulus' &&
        item.cycle === cycle
    );

  const stimulusId = lastStimulus?.stimulusId
    ?? selection.stimulusId;

  const links = (experiment.reportLinks ?? []).filter(

    link => link.stimulusId === stimulusId
  );

  if (!links.length) {
    return experiment.selfReports;
  }

  const ids = new Set(
    links.map(link => link.selfReportId)
  );

  return experiment.selfReports.filter(
    report => ids.has(report.id)
  );
}

function nextInstruction(session) {
  if (session.status === 'complete') {
    return 'Experiment finished';
  }

  if (session.active) {
    return `Running ${PHASE_LABELS[session.active.phase]}`;
  }

  if (session.next === 'baseline') {
    return 'Begin with baseline';
  }

  if (
    session.next === 'introduction' &&
    session.cyclesCompleted
  ) {
    return `Start another introduction or finish with ${PHASE_LABELS.recovery}`;
  }

  return `Ready for ${
    PHASE_LABELS[session.next] || 'the next phase'
  }`;
}

function assignedDevicesHtml(experiment) {
  const devices = experiment.devices ?? [];

  const rows = devices.map(device => `
    <div class="item-row">
      <div class="flex-grow-1">
        <div class="item-title">
          ${htmlEscape(device.name)}

          <span class="badge-subtle ms-1">
            ${htmlEscape(device.id)}
          </span>
        </div>

        ${device.description
          ? `<div class="item-detail">
               ${htmlEscape(device.description)}
             </div>`
          : ''}

        <div class="item-detail">
          ${(device.sensors ?? []).length
            ? (device.sensors ?? []).map(sensor => htmlEscape(
                `${sensor.name} - ${sensor.placement || 'placement not specified'}` +
                (sensor.samplingRateHz == null
                  ? ''
                  : ` - ${sensor.samplingRateHz} Hz`)
              )).join('<br>')
            : 'No sensors defined'}
        </div>
      </div>
    </div>
  `).join('');

  return `
    <section class="surface card-body-spacious mb-4">
      <div class="section-heading mb-2">
        <h2>Assigned devices</h2>
        <span class="badge-subtle">Read-only</span>
      </div>

      <p class="small-muted mb-3">
        Defined in experiment setup.
        No device selection is needed during this session.
      </p>

      ${rows || `
        <div class="empty-small">
          No devices assigned to this experiment.
        </div>
      `}
    </section>
  `;
}


function renderSession() {
  const { experiment, participant, session } = currentParticipant();
  const selection = sessionSelection(experiment.id, participant.id);
  setHeading('SCREEN 04 / LIVE ANNOTATIONS', experiment.name, 'Track each phase and annotate observations with automatic timestamps.', `Participant: ${participant.id}`);
  const stimuli = repository.getStimuli(experiment.stimulusIds);
  const quickAnnotationsEnabled = session.status === 'in_progress';
  const commentsEnabled = quickAnnotationsEnabled || session.status === 'complete';
  const availableReports = reportsForCycle(experiment, session, selection);
  const currentStimulusId = session.active?.phase === 'stimulus'
    ? session.active.stimulusId
    : selection.stimulusId;
  const showMistakeButton = buzzerReady &&
    repository.getStimulus(currentStimulusId)?.buzzerEnabled === true;
  const annotationLines = [...session.annotations]
    .reverse()
    .map(annotation => {
      const isPosture = annotation.kind === 'posture';
      const startedAt = annotation.startedAt ?? annotation.timestamp;

      const timeColumn = isPosture
        ? `<div class="log-time interval-time">
            <div>Start: ${fmtDate(startedAt)}</div>
            <div>End: ${annotation.endedAt ? fmtDate(annotation.endedAt) : 'Ongoing'}</div>
          </div>`
        : `<div class="log-time">${fmtDate(annotation.timestamp)}</div>`;

      const duration = isPosture
        ? `<span ${annotation.endedAt ? '' : `data-posture-elapsed="${htmlEscape(startedAt)}"`}>
            ${formatDuration(annotation.endedAt
              ? annotation.durationMs
              : elapsedMs(startedAt))}
          </span>`
        : '';

      const context = annotation.afterCompletion
        ? 'After experiment'
        : annotation.phase
          ? PHASE_LABELS[annotation.phase]
          : 'Between phases';

      return `<div class="log-line">
        ${timeColumn}

        <div class="log-copy">
          <strong>${htmlEscape(annotation.value)}</strong>
          <small>
            ${isPosture
              ? annotation.automatic
                ? 'Posture (auto)'
                : 'Posture'
              : 'Comment'}

            &middot; ${htmlEscape(context)}

            ${isPosture ? ` &middot; ${duration}` : ''}
          </small>
        </div>
      </div>`;
    })
    .join('') || '<div class="empty-small">No annotations recorded yet.</div>';
  const intervalLines = [...session.intervals]
  .reverse()
  .map(interval => `
    <div class="log-line">
      <div class="log-time interval-time">
        <div>Start: ${fmtDate(interval.startedAt)}</div>
        <div>End: ${fmtDate(interval.endedAt)}</div>
      </div>

      <div class="log-copy">
        <strong>
          ${htmlEscape(intervalLabel(interval, experiment))}
        </strong>

        <small>
          ${formatDuration(interval.durationMs)}
          ${interval.cycle
            ? ` &middot; Cycle ${interval.cycle}`
            : ''}
        </small>
      </div>
    </div>
  `).join('') ||
    '<div class="empty-small">Completed phases appear here.</div>';
  // The UI uses the same chronological key as the RDF mapper:
  // start time, then annotation/intervention resource IRI on exact ties.
  const chronologicalEntries = [
    ...(session.intervals ?? []).map((entry, index) => ({
      type: 'intervention', start: entry.startedAt, end: entry.endedAt,
      sortId: `interventions/${index + 1}`, entry
    })),
    ...(session.active ? [{
      type: 'intervention', start: session.active.startedAt, end: null,
      sortId: `interventions/${(session.intervals ?? []).length + 1}`,
      entry: session.active
    }] : []),
    ...(session.annotations ?? []).map((entry, index) => ({
      type: 'annotation', start: entry.startedAt ?? entry.timestamp,
      end: entry.endedAt, sortId: `annotations/${index + 1}`, entry
    }))
  ].filter(item => item.start && Number.isFinite(Date.parse(item.start)))
    .sort((left, right) =>
      Date.parse(left.start) - Date.parse(right.start) ||
      (left.sortId < right.sortId ? -1 : left.sortId > right.sortId ? 1 : 0));
  const chronologicalLines = chronologicalEntries.map(({ type, start, end, entry }) => {
    const title = type === 'intervention'
      ? intervalLabel(entry, experiment)
      : `${entry.kind === 'posture' ? 'Posture' : 'Comment'}: ${entry.value}`;
    const category = type === 'intervention'
      ? 'Intervention'
      : (entry.kind === 'posture' ? 'Posture annotation' : 'Comment annotation');
    return `<div class="log-line">
      <div class="log-time interval-time">
        <div>Start: ${fmtDate(start)}</div>
        <div>End: ${end ? fmtDate(end) : (type === 'intervention' || entry.kind === 'posture') ? 'Ongoing' : '-'}</div>
      </div>
      <div class="log-copy">
        <strong>${htmlEscape(title)}</strong>
        <small>${htmlEscape(category)}</small>
      </div>
    </div>`;
  }).join('') || '<div class="empty-small">No timed records in this session.</div>';

  const completedNotice = session.status === 'complete'
    ? `<div class="alert alert-success mt-4 mb-0" role="status">
        <strong>Experiment completed.</strong>
        You can still add comments, but quick annotations are disabled.
        ${storageMode === 'graphdb' ? 'Changes are saved in GraphDB.' : 'DEMO MODE: data resets on refresh.'}
      </div>`
    : '';

  content.innerHTML = `
    <div class="d-flex justify-content-end align-items-center gap-2 flex-wrap mb-3">
      <span class="small-muted me-auto">
        ${participant.savedAt
          ? `Last saved checkpoint: ${fmtDate(participant.savedAt)}`
          : 'No saved checkpoint yet'}
      </span>

      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-action="save-session">
        Save changes
      </button>

      <button
        type="button"
        class="btn btn-outline-danger btn-sm"
        data-action="reset-session">
        Reset session
      </button>
    </div>

    <div class="session-kpis mb-4">
      <div class="session-kpi"><div class="label">Participant</div><div class="value">${htmlEscape(participant.id)}</div></div>
      <div class="session-kpi"><div class="label">Completed cycles</div><div class="value">${session.cyclesCompleted}</div></div>
      <div class="session-kpi"><div class="label">Annotations</div><div class="value">${session.annotations.length}</div></div>
      <div class="session-kpi flex-grow-1"><div class="label">Next action</div><div class="value nowrap" style="font-size:.88rem">${htmlEscape(nextInstruction(session))}</div></div>
    </div>
    <div class="row g-4 align-items-start">
      <div class="col-12 col-xl-7">
        <div class="row g-3">       
          <div class="col-12 col-md-6">
            ${baselineCard(experiment, session, selection)}
          </div>
          <div class="col-12 col-md-6">${phaseCard({
            phase: 'recovery',
            description: 'Finish after at least one complete stimulus cycle.',
            session,
            extra: sessionInformationConfirmation(experiment, session, 'debriefing'),
            showStopLabel: 'Finish'
          })}</div>
        </div>
        <div class="cycle-heading">
          <h2>Repeatable stimulus cycle</h2>
          <small>
            Introduction &rarr; Stimulus &rarr; Self-Report &rarr; Rest
          </small>
        </div>

        <div class="d-flex flex-column gap-3">
          ${phaseCard({
            phase: 'introduction',
            description: 'Introduce the task before each stimulus. No selection required.',
            session
          })}

          ${phaseCard({
            phase: 'stimulus',
            description: 'Assign a stimulus from the experiment setup.',
            session,
            extra: `<label class="form-label mb-1" for="selectedStimulus">Assigned stimulus</label>
              <select id="selectedStimulus" class="form-select form-select-sm mb-3"
                data-selection="stimulusId" ${buttonDisabled(!canStart(session, 'stimulus'))}>
                ${optionsHtml(stimuli, selection.stimulusId, 'Select a stimulus...')}
              </select>`,
            extraActions: showMistakeButton
              ? `<button type="button" class="btn btn-warm btn-sm"
                    data-action="stimulus-mistake"
                    ${buttonDisabled(session.active?.phase !== 'stimulus')}>Mistake</button>`
              : ''
          })}
          ${phaseCard({
            phase: 'selfReport',
            description: 'Assign the self-report used for this cycle.',
            session,
            extra: `<label class="form-label mb-1" for="selectedReport">Assigned self-report</label>
              <select id="selectedReport" class="form-select form-select-sm mb-3"
                data-selection="selfReportId" ${buttonDisabled(!canStart(session, 'selfReport'))}>
                ${optionsHtml(availableReports, selection.selfReportId, 'Select a self-report...')}
              </select>`
          })}
          ${phaseCard({ phase: 'rest', description: 'Rest period at the end of the cycle.', session })}
        </div>
        ${completedNotice}
      </div>
      <div class="col-12 col-xl-5">
        <div class="timer-card mb-4">
          <div class="timer-label">Current phase time</div><div id="activeTimer" class="timer-display">00:00:00</div>
          <div class="timer-status" id="activeTimerStatus">${htmlEscape(nextInstruction(session))}</div>
          <div class="timer-track"><div id="timerIndicator"></div></div>
        <div class="d-flex justify-content-between mt-3" style="font-size:.76rem;color:var(--camo-khaki)">
          <span>Session elapsed</span>
          <strong id="sessionElapsed">00:00:00</strong>
        </div>
        </div>

        <section class="surface card-body-spacious annotation-card mb-4">
          <div class="section-heading mb-3"><h2>Quick annotations</h2><span class="badge-subtle">Automatic timestamp</span></div>
        <div class="row g-2 mb-3">
          ${['Sitting', 'Walking', 'Standing'].map(posture => `
            <div class="col-4">
              <button
                class="posture-button"
                type="button"
                data-action="posture"
                data-posture="${posture}"
                ${buttonDisabled(!quickAnnotationsEnabled)}>
                ${posture}
              </button>
            </div>
          `).join('')}
        </div>

        <form id="commentForm">
          <label class="form-label" for="annotationComment">
            Comment
          </label>

          <textarea
            id="annotationComment"
            class="form-control"
            name="comment"
            rows="3"
            maxlength="2000"
            placeholder="Record an observation..."
            ${buttonDisabled(!commentsEnabled)}></textarea>

          <button
            type="submit"
            class="btn btn-warm w-100 mt-3"
            ${buttonDisabled(!commentsEnabled)}>
            Add timestamped comment
          </button>
        </form>
          <p class="small-muted mb-0 mt-3">All events use the browser clock and are linked to the currently running phase when available.</p>
        </section>
        <section class="surface card-body-spacious history-card mb-4">
          <div class="section-heading"><h2>Chronological timeline</h2><span class="badge-subtle">${chronologicalEntries.length} records</span></div>
          <p class="small-muted">Interventions and annotations sorted by start time. Intervals may overlap.</p>
          <div class="timestamp-list">${chronologicalLines}</div>
        </section>
        <section class="surface card-body-spacious history-card mb-4">
          <div class="section-heading"><h2>Annotation log</h2><span class="badge-subtle">${session.annotations.length} events</span></div>
          <div class="timestamp-list">${annotationLines}</div>
        </section>
        <section class="surface card-body-spacious history-card mb-4">
          <div class="section-heading"><h2>Phase timeline</h2><span class="badge-subtle">${session.intervals.length} intervals</span></div>
          <div class="timestamp-list">${intervalLines}</div>
        </section>
      
        ${assignedDevicesHtml(experiment)}

      </div>
    </div>
  `;
  updateTimers();
}

function render() {
  switch (appState.route.screen) {
    case 'welcome': renderWelcome(); break;
    case 'experiments': renderExperiments(); break;
    case 'setup': renderSetup(); break;
    case 'session': renderSession(); break;
    default: throw new Error('Unknown screen.');
  }
}

function updateTimers() {
  if (appState.route.screen !== 'session') return;
  const { session } = currentParticipant();
  const activeMs = session.active ? elapsedMs(session.active.startedAt) : 0;
  const overallMs = session.startedAt ? elapsedMs(session.startedAt, session.endedAt ?? new Date()) : 0;
  const mainTimer = document.getElementById('activeTimer');
  if (mainTimer) mainTimer.textContent = formatDuration(activeMs);
  const totalTimer = document.getElementById('sessionElapsed');
  if (totalTimer) totalTimer.textContent = formatDuration(overallMs);
  for (const node of content.querySelectorAll('[data-phase-elapsed]')) {
    node.textContent =
      node.dataset.phaseElapsed === session.active?.phase
        ? formatDuration(activeMs)
        : '';
  }

  for (const node of content.querySelectorAll('[data-posture-elapsed]')) {
    node.textContent = formatDuration(
      elapsedMs(node.dataset.postureElapsed)
    );
  }

  const indicator = document.getElementById('timerIndicator');
  if (indicator) {
    indicator.style.width = session.active ? '100%' : '0%';
  }
}
setInterval(updateTimers, 250);

function autoCheckpointInProgressSessions() {
  if (storageMode !== 'graphdb') {
    return;
  }

  const previous =
    JSON.stringify(
      repository.exportState()
    );

  let checkpointCount = 0;

  for (
    const experiment
    of repository.experiments
  ) {
    for (
      const participant
      of experiment.participants
    ) {
      if (
        participant.session?.status !==
        'in_progress'
      ) {
        continue;
      }

      repository.saveSession(
        experiment.id,
        participant.id
      );

      checkpointCount += 1;
    }
  }

  if (!checkpointCount) {
    return;
  }

  queuePersistence(previous);

  if (
    appState.route.screen === 'session'
  ) {
    renderSession();
  }
}


setInterval(
  autoCheckpointInProgressSessions,
  AUTO_CHECKPOINT_MS
);


// Reconnect every 30 seconds or check GraphDB health.
setInterval(() => {
  void checkGraphdbAvailability();
}, RECONNECT_INTERVAL_MS);


// Retry immediately when the browser reports network access.
window.addEventListener('online', () => {
  void checkGraphdbAvailability();
});


// Check on tab activation and checkpoint on tab deactivation.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void checkGraphdbAvailability();

  } else {
    autoCheckpointInProgressSessions();
  }
});


// Warn before leaving with pending data or an active phase.
window.addEventListener('beforeunload', event => {
  if (storageMode !== 'graphdb') {
    return;
  }

  const runningPhase =
    repository.experiments.some(experiment =>
      experiment.participants.some(
        participant => participant.session?.active
      )
    );

  if (isUnsynced() || runningPhase) {
    event.preventDefault();
    event.returnValue = '';
  }
});


function modalKeyHandler(event) {
  if (!appState.modalElement) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeModal();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = [...appState.modalElement.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')];
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

function showModal(inner, title, width = '') {
  if (appState.modalElement) throw new Error('Close the current dialog before opening another.');
  modalHost.innerHTML = `<div class="modal fade show" id="interactionModal" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="interactionModalTitle" style="display:block"><div class="modal-dialog modal-dialog-centered modal-dialog-scrollable ${width}"><div class="modal-content">
    <div class="modal-header"><h2 class="modal-title fs-5" id="interactionModalTitle">${htmlEscape(title)}</h2><button type="button" class="btn-close" data-dialog-dismiss aria-label="Close dialog"></button></div>
    ${inner}</div></div></div>`;
  const element = document.getElementById('interactionModal');
  appState.modalElement = element;
  appState.previousFocus = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop fade show';
  backdrop.id = 'manualModalBackdrop';
  document.body.appendChild(backdrop);
  document.body.classList.add('modal-open');
  document.body.style.overflow = 'hidden';
  element.addEventListener('click', event => {
    if (event.target === element || event.target.closest('[data-dialog-dismiss]')) closeModal();
  });
  document.addEventListener('keydown', modalKeyHandler);
  (element.querySelector('input, select, textarea, button') || element).focus();
}

function closeModal(afterClose = null) {
  const element = appState.modalElement;
  if (!element) { if (afterClose) afterClose(); return; }
  appState.modalElement = null;
  element.remove();
  document.getElementById('manualModalBackdrop')?.remove();
  document.body.classList.remove('modal-open');
  document.body.style.overflow = '';
  document.removeEventListener('keydown', modalKeyHandler);
  if (afterClose) afterClose();
  else if (appState.previousFocus?.isConnected) appState.previousFocus.focus();
  appState.previousFocus = null;
}

function openConfirmation({
  title,
  message,
  action,
  confirmLabel,
  experimentId,
  participantId = '',
  resourceId = ''
}) {
  showModal(`
    <div class="modal-body">
      <p class="mb-2">${htmlEscape(message)}</p>
      <p class="small-muted mb-0">
        This action cannot be undone.
      </p>
    </div>

    <div class="modal-footer">
      <button
        type="button"
        class="btn btn-outline-secondary"
        data-dialog-dismiss>
        Cancel
      </button>

      <button
        type="button"
        class="btn btn-danger"
        data-action="${htmlEscape(action)}"
        data-experiment-id="${htmlEscape(experimentId)}"
        data-participant-id="${htmlEscape(participantId)}"
        data-resource-id="${htmlEscape(resourceId)}">
        ${htmlEscape(confirmLabel)}
      </button>
    </div>
  `, title);
}

function isStimulusLinked(id) {
  return repository.experiments.some(
    experiment => experiment.stimulusIds.includes(id)
  ) || (
    appState.route.screen === 'setup' &&
    appState.draft?.stimulusIds.includes(id)
  );
}


function isReportLinked(id) {
  return repository.experiments.some(
    experiment => experiment.selfReports.some(
      report => report.id === id
    )
  ) || (
    appState.route.screen === 'setup' &&
    appState.draft?.selfReports.some(
      report => report.id === id
    )
  );
}


function openStimuliPicker(mode, experimentId = '') {
  const chosenIds = mode === 'setup'
    ? appState.draft.stimulusIds
    : repository.getExperiment(experimentId).stimulusIds;

  const checks = repository.stimuli.map(stimulus => `
    <div class="d-flex align-items-center gap-2">
      <label class="modal-option flex-grow-1 mb-2">
        <input
          class="form-check-input mt-1"
          type="checkbox"
          name="stimulusId"

          value="${htmlEscape(stimulus.id)}"
          ${chosenIds.includes(stimulus.id) ? 'checked' : ''}>

        <span>
          <strong>${htmlEscape(stimulus.name)}</strong>
          <small class="text-muted">
            ${htmlEscape(stimulus.id)}
          </small>
          <br>
          <small class="text-muted">
            ${htmlEscape(stimulus.description || '')}
          </small>
        </span>
      </label>

      <button
        type="button"
        class="btn btn-outline-danger btn-sm mb-2"
        data-action="delete-catalog-stimulus"
        data-stimulus-id="${htmlEscape(stimulus.id)}"
        data-mode="${mode}"
        data-experiment-id="${htmlEscape(experimentId)}"
        ${buttonDisabled(isStimulusLinked(stimulus.id))}
        title="${isStimulusLinked(stimulus.id)
          ? 'Remove from every experiment before deleting'
          : 'Delete unused stimulus'}">
        Delete
      </button>
    </div>
  `).join('') ||
    '<div class="empty-state">The stimulus catalog is empty.</div>';

  showModal(`
    <form
      id="stimuliPickerForm"
      data-mode="${mode}"
      data-experiment-id="${htmlEscape(experimentId)}">

      <div class="modal-body">
        <p class="small-muted">
          Choose stimuli. Unused catalog entries
          can be deleted after confirmation.
        </p>

        ${checks}

        <button
          class="btn btn-outline-primary btn-sm mt-2"
          type="button"
          data-action="new-stimulus-in-picker"
          data-mode="${mode}"
          data-experiment-id="${htmlEscape(experimentId)}">
          + Create a new stimulus
        </button>
      </div>

      <div class="modal-footer">
        <button
          class="btn btn-outline-secondary"
          type="button"
          data-dialog-dismiss>
          Cancel
        </button>

        <button class="btn btn-primary" type="submit">
          Apply selection
        </button>
      </div>
    </form>
  `, 'Choose stimuli', 'modal-lg');
}

function openReportsPicker() {
  const selected = appState.draft.selfReports.map(
    report => report.id
  );

  const checks = repository.reports.map(report => `
    <div class="d-flex align-items-center gap-2">
      <label class="modal-option flex-grow-1 mb-2">
        <input
          class="form-check-input mt-1"
          type="checkbox"
          name="reportId"
          value="${htmlEscape(report.id)}"
          ${selected.includes(report.id) ? 'checked' : ''}>

        <span>
          <strong>${htmlEscape(report.name)}</strong>
          <small class="text-muted">
            ${htmlEscape(report.id)}
          </small>
          <br>
          <small class="text-muted">
            ${htmlEscape(report.reference || '')}
          </small>
        </span>
      </label>

      <button
        type="button"
        class="btn btn-outline-danger btn-sm mb-2"
        data-action="delete-catalog-report"
        data-report-id="${htmlEscape(report.id)}"
        ${buttonDisabled(isReportLinked(report.id))}
        title="${isReportLinked(report.id)
          ? 'Remove from every experiment before deleting'
          : 'Delete unused self-report'}">
        Delete
      </button>
    </div>
  `).join('') ||
    '<div class="empty-state">The self-report catalog is empty.</div>';

  showModal(`
    <form id="reportsPickerForm">
      <div class="modal-body">
        <p class="small-muted">
          Select existing self-report definitions.
          Only unused definitions can be deleted.
        </p>

        ${checks}

        <button
          type="button"
          class="btn btn-outline-primary btn-sm mt-2"
          data-action="new-report-in-picker">
          + Create a new self-report
        </button>
      </div>

      <div class="modal-footer">
        <button
          type="button"
          class="btn btn-outline-secondary"
          data-dialog-dismiss>
          Cancel
        </button>

        <button type="submit" class="btn btn-primary">
          Apply selection
        </button>
      </div>
    </form>
  `, 'Choose self-reports', 'modal-lg');
}

function isDeviceLinked(id) {
  return repository.experiments.some(experiment =>
    (experiment.devices ?? []).some(
      device => device.id === id
    )
  ) || (
    appState.route.screen === 'setup' &&
    (appState.draft?.devices ?? []).some(
      device => device.id === id
    )
  );
}


function openDevicesPicker() {
  const selected = (appState.draft.devices ?? []).map(
    device => device.id
  );

  const options = repository.devices.map(device => `
    <div class="d-flex align-items-center gap-2">
      <label class="modal-option flex-grow-1 mb-2">
        <input
          class="form-check-input mt-1"
          type="checkbox"
          name="deviceId"
          value="${htmlEscape(device.id)}"
          ${selected.includes(device.id) ? 'checked' : ''}>

        <span>
          <strong>${htmlEscape(device.name)}</strong>

          <small class="text-muted">
            ${htmlEscape(device.id)}
          </small>

          <br>

          <small class="text-muted">
            ${htmlEscape(device.description || '')} -
            ${plural((device.sensors ?? []).length, 'sensor')}
          </small>
        </span>
      </label>

      <button
        type="button"
        class="btn btn-outline-danger btn-sm mb-2"
        data-action="delete-catalog-device"
        data-device-id="${htmlEscape(device.id)}"
        ${buttonDisabled(isDeviceLinked(device.id))}
        title="${isDeviceLinked(device.id)
          ? 'Remove from every experiment before deleting'
          : 'Delete unused device'}">
        Delete
      </button>
    </div>
  `).join('') ||
    '<div class="empty-state">The device catalog is empty.</div>';

  showModal(`
    <form id="devicesPickerForm">
      <div class="modal-body">
        <p class="small-muted">
          Select devices already defined in the shared catalog.
          Unassigned devices can be deleted after confirmation.
        </p>

        ${options}

        <button
          type="button"
          class="btn btn-outline-primary btn-sm mt-2"
          data-action="new-device-in-picker">
          + Create a new device
        </button>
      </div>

      <div class="modal-footer">
        <button
          type="button"
          class="btn btn-outline-secondary"
          data-dialog-dismiss>
          Cancel
        </button>

        <button
          type="submit"
          class="btn btn-primary">
          Apply selection
        </button>
      </div>
    </form>
  `, 'Choose devices', 'modal-lg');
}

function openLinksPicker(direction, sourceId) {
  const draft = appState.draft;
  const fromStimulus = direction === 'stimulus';

  const targets = fromStimulus
    ? draft.selfReports
    : repository.getStimuli(draft.stimulusIds);

  const checked = target => (
    draft.reportLinks ?? []
  ).some(link =>
    fromStimulus
      ? link.stimulusId === sourceId &&
        link.selfReportId === target.id
      : link.selfReportId === sourceId &&
        link.stimulusId === target.id
  );

  const options = targets.map(target => `
    <label class="modal-option">
      <input
        type="checkbox"
        class="form-check-input mt-1"
        name="targetId"
        value="${htmlEscape(target.id)}"
        ${checked(target) ? 'checked' : ''}>

      <span>
        <strong>${htmlEscape(target.name)}</strong>
        <br>
        <small>${htmlEscape(target.id)}</small>
      </span>
    </label>
  `).join('') ||
    '<div class="empty-state">Assign items from both catalogs first.</div>';

  showModal(`
    <form
      id="linksForm"
      data-direction="${direction}"
      data-source-id="${htmlEscape(sourceId)}">

      <div class="modal-body">
        <p class="small-muted">
          Links are many-to-many and apply only within
          this experiment. Without a link for a stimulus,
          all assigned self-reports remain available.
        </p>

        ${options}
      </div>

      <div class="modal-footer">
        <button
          type="button"
          class="btn btn-outline-secondary"
          data-dialog-dismiss>
          Cancel
        </button>

        <button type="submit" class="btn btn-primary">
          Save links
        </button>
      </div>
    </form>
  `,
    fromStimulus ? 'Link self-reports' : 'Link stimuli'
  );
}

function stimulusInput(name, label, value, required = false, span = 'col-12 col-md-6') {
  return `<div class="${span}"><label class="form-label" for="stim-${name}">${htmlEscape(label)}${required ? ' *' : ''}</label><input class="form-control" id="stim-${name}" name="${name}" value="${htmlEscape(value)}" ${required ? 'required' : ''} maxlength="200"></div>`;
}
function openStimulusModal(mode = 'setup', experimentId = '', editingId = null) {
  const stimulus = editingId ? repository.getStimulus(editingId) : null;
  showModal(`<form id="stimulusForm" data-mode="${mode}" data-experiment-id="${htmlEscape(experimentId)}" data-editing-id="${htmlEscape(editingId || '')}">
    <div class="modal-body"><div class="row g-3">
      ${stimulusInput('id', 'Stimulus ID', stimulus?.id ?? makeId('ST', repository.stimuli), true)}
      ${stimulusInput('name', 'Name', stimulus?.name ?? '', true)}

      <div class="col-12">
        <label class="form-label" for="stim-description">
          Description
        </label>

        <textarea
          class="form-control"
          id="stim-description"
          name="description"
          rows="3"
          maxlength="2000">${htmlEscape(stimulus?.description ?? '')}</textarea>
      </div>

      ${stimulusInput('reference', 'Reference', stimulus?.reference ?? '')}
      ${stimulusInput('target', 'Target', stimulus?.target ?? '')}
      <div class="col-12 col-md-6">
        <label class="form-label" for="stim-duration">Planned duration (minutes)</label>
        <input class="form-control" id="stim-duration" name="durationMinutes"
          type="number" min="1" max="10080" step="1"
          value="${htmlEscape(durationToMinutes(stimulus?.time ?? ''))}">
      </div>
      ${stimulusInput('location', 'Location', stimulus?.location ?? '')}

      <div class="col-12">
        <label class="form-check-label d-flex align-items-center gap-2" for="stim-buzzerEnabled">
          <input class="form-check-input m-0" type="checkbox"
            id="stim-buzzerEnabled" name="buzzerEnabled"
            ${stimulus?.buzzerEnabled === true ? 'checked' : ''}>
          Enable mistake buzzer for this stimulus
        </label>
      </div>
    </div><p class="form-text mt-3 mb-0">These fields describe planned stimuli. Actual phase durations are recorded separately during a participant session.</p></div>
    <div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-dialog-dismiss>Cancel</button><button type="submit" class="btn btn-primary">${stimulus ? 'Update stimulus' : 'Create stimulus'}</button></div>
    </form>`, stimulus ? 'Edit stimulus' : 'New stimulus', 'modal-lg');
}

function openReportModal(reportId = null) {
  const report = reportId
    ? repository.getReport(reportId)
    : null;

  showModal(`
    <form
      id="selfReportForm"
      data-editing-id="${htmlEscape(reportId || '')}">

      <div class="modal-body">
        <div class="mb-3">
          <label class="form-label" for="reportId">
            Self-report ID *
          </label>

          <input
            id="reportId"
            name="id"
            class="form-control"
            required
            maxlength="80"
            value="${htmlEscape(
              report?.id ||
              makeId('SR', repository.reports)
            )}">
        </div>

        <div class="mb-3">
          <label class="form-label" for="reportName">
            Name *
          </label>

          <input
            id="reportName"
            name="name"
            class="form-control"
            required
            maxlength="160"
            value="${htmlEscape(report?.name || '')}">
        </div>

        <div>
          <label class="form-label" for="reportReference">
            Reference
          </label>

          <input
            id="reportReference"
            name="reference"
            class="form-control"
            maxlength="200"
            value="${htmlEscape(report?.reference || '')}">
        </div>
      </div>

      <div class="modal-footer">
        <button
          class="btn btn-outline-secondary"
          type="button"
          data-dialog-dismiss>
          Cancel
        </button>

        <button class="btn btn-primary" type="submit">
          ${report ? 'Update' : 'Add self-report'}
        </button>
      </div>
    </form>
  `,
    report ? 'Edit self-report' : 'New self-report'
  );
}

function sensorRow(sensor = {}) {
  return `
    <div class="sensor-row row g-2 align-items-end mb-2">
      <input
        type="hidden"
        name="sensorId"
        value="${htmlEscape(sensor.id ?? '')}">

      <div class="col-12 col-md-4">
        <label class="form-label">Sensor name *</label>
        <input
          class="form-control"
          name="sensorName"
          maxlength="160"
          value="${htmlEscape(sensor.name ?? '')}"
          required>
      </div>

      <div class="col-12 col-md-4">
        <label class="form-label">Position / placement</label>
        <input
          class="form-control"
          name="sensorPlacement"
          maxlength="200"
          value="${htmlEscape(sensor.placement ?? '')}">
      </div>

      <div class="col-10 col-md-3">
        <label class="form-label">Sampling rate (Hz)</label>
        <input
          class="form-control"
          type="number"
          name="sensorSamplingRateHz"
          min="0.000001"
          step="any"
          placeholder="e.g. 256"
          value="${htmlEscape(sensor.samplingRateHz ?? '')}">
      </div>

      <div class="col-2 col-md-1">
        <button
          type="button"
          class="btn btn-outline-danger btn-sm w-100"
          data-action="remove-sensor-row"
          aria-label="Remove sensor">
          &times;
        </button>
      </div>
    </div>
  `;
}

function openDeviceModal(deviceId = null) {
  const device = deviceId
    ? repository.getDevice(deviceId)
    : null;

  showModal(`
    <form
      id="deviceForm"
      data-editing-id="${htmlEscape(deviceId || '')}">

      <div class="modal-body">
        <div class="row g-3">
          <div class="col-12">
            <label class="form-label">
              Device name *
            </label>

            <input
              class="form-control"
              name="name"
              required
              maxlength="160"
              value="${htmlEscape(device?.name ?? '')}">
          </div>

          <div class="col-12">
            <label class="form-label">
              Description
            </label>

            <textarea
              class="form-control"
              name="description"
              rows="2"
              maxlength="2000">${htmlEscape(device?.description ?? '')}</textarea>
          </div>

        </div>

        <div class="section-heading mt-4">
          <h3>Sensors</h3>

          <button
            type="button"
            class="btn btn-outline-primary btn-sm"
            data-action="add-sensor-row">
            + Add sensor
          </button>
        </div>

        <div id="sensorRows">
          ${(device?.sensors ?? []).map(sensorRow).join('')}
        </div>
      </div>

      <div class="modal-footer">
        <button
          type="button"
          class="btn btn-outline-secondary"
          data-dialog-dismiss>
          Cancel
        </button>

        <button type="submit" class="btn btn-primary">
          ${device ? 'Save device' : 'Add device'}
        </button>
      </div>
    </form>
  `,
    device ? 'Edit device' : 'New device',
    'modal-lg'
  );
}

function participantFieldsHtml(participant, experiment) {
  const genderOptions = [
    '',
    'Female',
    'Male',
    'Non-binary',
    'Prefer not to say',
    'Other'
  ];

  const hairOptions = ['', 'Low', 'Medium', 'High'];

  return `
    <div class="row g-3">
      <div class="col-12 col-md-6">
        <label class="form-label" for="participantId">
          Participant ID *
        </label>

        <input
          class="form-control"
          id="participantId"
          name="id"
          maxlength="80"
          required
          value="${htmlEscape(
            participant?.id ??
            makeId('P', experiment.participants)
          )}">
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantAge">
          Age *
        </label>

        <input
          class="form-control"
          type="number"
          min="1"

          max="120"
          step="1"
          required
          id="participantAge"
          name="age"
          value="${htmlEscape(participant?.age ?? '')}">
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantGender">
          Gender
        </label>

        <select
          class="form-select"
          id="participantGender"
          name="gender">
          ${genderOptions.map(value => `
            <option
              value="${htmlEscape(value)}"
              ${value === (participant?.gender ?? '')
                ? 'selected'
                : ''}>
              ${htmlEscape(value || 'Select...')}
            </option>
          `).join('')}
        </select>
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantOccupation">
          Occupation
        </label>

        <input
          class="form-control"
          id="participantOccupation"
          name="occupation"
          maxlength="160"
          value="${htmlEscape(participant?.occupation ?? '')}"
          placeholder="e.g. Student">
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantWeight">
          Weight (kg)
        </label>

        <input
          class="form-control"
          id="participantWeight"
          type="number"
          min="1"
          max="500"
          step="0.1"
          name="weightKg"
          value="${htmlEscape(participant?.weightKg ?? '')}">
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantHeight">
          Height (cm)
        </label>

        <input
          class="form-control"
          id="participantHeight"
          type="number"
          min="30"
          max="250"
          step="0.1"
          name="heightCm"
          value="${htmlEscape(participant?.heightCm ?? '')}">
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantHair">
          Hair density
        </label>

        <select
          class="form-select"
          id="participantHair"
          name="hairDensity">
          ${hairOptions.map(value => `
            <option
              value="${value}"
              ${value === (participant?.hairDensity ?? '')
                ? 'selected'
                : ''}>
              ${value || 'Select...'}
            </option>
          `).join('')}
        </select>
      </div>

      <div class="col-12 col-md-6">
        <label class="form-label" for="participantSkin">
          Skin color (description)
        </label>

        <input
          class="form-control"
          id="participantSkin"
          name="skinColor"
          maxlength="160"
          value="${htmlEscape(participant?.skinColor ?? '')}"
          placeholder="Self-described">
      </div>
    </div>
  `;
}

function openParticipantModal(experimentId, editingId = null) {
  const experiment = repository.getExperiment(experimentId);

  const participant = editingId
    ? experiment?.participants.find(
        item => item.id === editingId
      )
    : null;

  if (!experiment) {
    throw new Error('Experiment not found.');
  }

  if (editingId && !participant) {
    throw new Error('Participant not found.');
  }

  if (
    !editingId &&
    (
      !experiment.stimulusIds.length ||
      !experiment.selfReports.length
    )
  ) {
    toast(
      'Add at least one stimulus and one self-report in experiment setup first.',
      true
    );
    return;
  }

  showModal(`
    <form
      id="participantForm"
      data-experiment-id="${htmlEscape(experiment.id)}"
      data-editing-id="${htmlEscape(editingId || '')}">

      <div class="modal-body">
        <p class="small-muted">
          ${editingId ? 'Edit metadata for' : 'Create a participant for'}
          <strong>${htmlEscape(experiment.name)}</strong>.
        </p>

        ${participantFieldsHtml(participant, experiment)}
      </div>

      <div class="modal-footer">
        <button
          class="btn btn-outline-secondary"
          type="button"
          data-dialog-dismiss>
          Cancel
        </button>

        <button type="submit" class="btn btn-primary">
          ${editingId
            ? 'Save participant'
            : 'Create and start experiment'}
          <span aria-hidden="true">&rarr;</span>
        </button>
      </div>
    </form>
  `,
    editingId ? 'Edit participant' : 'New participant',
    'modal-lg'
  );
}

function openParticipants(experimentId) {
  const experiment = repository.getExperiment(experimentId);

  const rows = experiment.participants.map(participant => `
    <tr>
      <td>
        <strong>${htmlEscape(participant.id)}</strong>
      </td>

      <td>${htmlEscape(participant.age)}</td>

      <td>
        ${statusBadge(participant.session.status)}
      </td>

      <td>
        <div class="d-flex gap-2 justify-content-start flex-wrap">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-action="open-participant-session"
            data-experiment-id="${htmlEscape(experiment.id)}"
            data-participant-id="${htmlEscape(participant.id)}">
            ${participant.session.status === 'complete'
              ? 'View'
              : 'Open'} &rarr;
          </button>

          <button
            type="button"
            class="btn btn-outline-primary btn-sm"
            data-action="edit-participant"
            data-experiment-id="${htmlEscape(experiment.id)}"
            data-participant-id="${htmlEscape(participant.id)}">
            Edit
          </button>

          <button
            type="button"
            class="btn btn-outline-danger btn-sm"
            data-action="delete-participant"
            data-experiment-id="${htmlEscape(experiment.id)}"
            data-participant-id="${htmlEscape(participant.id)}">
            Delete
          </button>
        </div>
      </td>
    </tr>
  `).join('');

  showModal(`
    <div class="modal-body">
      <div class="small-muted mb-3">
        ${htmlEscape(experiment.name)}
        - open, edit or delete a participant.
      </div>

      <div class="table-responsive">
        <table class="table modal-table align-middle mb-0">
          <thead>
            <tr>
              <th>Participant ID</th>
              <th>Age</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>

          <tbody>
            ${rows || `
              <tr>
                <td
                  colspan="4"
                  class="text-center text-muted py-4">
                  No participants for this experiment yet.
                </td>
              </tr>
            `}
          </tbody>
        </table>
      </div>
    </div>

    <div class="modal-footer">
      <button
        class="btn btn-outline-secondary"
        type="button"
        data-dialog-dismiss>
        Close
      </button>

      <button
        class="btn btn-primary"
        type="button"
        data-action="participant-from-list"
        data-experiment-id="${htmlEscape(experiment.id)}">
        + New participant
      </button>
    </div>
  `,
    `Participants - ${experiment.id}`,
    'modal-lg'
  );
}

function startSessionPhase(phase) {
  const { experiment, participant, session } = currentParticipant();
  const selection = sessionSelection(experiment.id, participant.id);

  if (phase === 'baselineSelfReport') {
    const chosen =
      selection.baselineReportId ||
      experiment.baselineReportId;

    if (
      !experiment.selfReports.some(
        report => report.id === chosen
      )
    ) {
      throw new Error(
        'Select a self-report assigned to this experiment.'
      );
    }

    selection.baselineReportId = chosen;
  }

  if (phase === 'stimulus' && !experiment.stimulusIds.includes(selection.stimulusId)) {
    throw new Error('Please select a stimulus assigned to this experiment.');
  }
  if (
    phase === 'selfReport' &&
    !reportsForCycle(experiment, session, selection).some(
      report => report.id === selection.selfReportId
    )
  ) {
    throw new Error(
      'Select a self-report linked to the stimulus used in this cycle.'
    );
  }
  startPhase(session, phase, selection);
  renderSession();
}

function stopSessionPhase(phase) {
  const {
    experiment,
    participant,
    session
  } = currentParticipant();

  stopPhase(
    session,
    phase
  );

  if (phase === 'rest') {
    const selection =
      sessionSelection(
        experiment.id,
        participant.id
      );

    selection.stimulusId = '';
    selection.selfReportId = '';
  }

  if (phase === 'recovery') {
    // Save the final checkpoint when debriefing ends.
    repository.saveSession(
      experiment.id,
      participant.id
    );
  }

  renderSession();

  if (phase === 'recovery') {
    toast(
      'Experiment finished and final checkpoint created.'
    );
  }
}

function recordStimulusMistake() {
  const { session } = currentParticipant();
  const stimulus = repository.getStimulus(session.active?.stimulusId);

  if (
    session.active?.phase !== 'stimulus' ||
    stimulus?.buzzerEnabled !== true ||
    !buzzerReady ||
    !buzzerAudio
  ) {
    throw new Error('Mistake buzzer is unavailable for the active stimulus.');
  }

  // The existing click handler persists this through the current
  // GraphDB/IndexedDB pipeline. The comment inherits phase and cycle.
  addAnnotation(session, 'comment', 'Mistake');

  try {
    buzzerAudio.pause();
    buzzerAudio.currentTime = 0;

    void buzzerAudio.play().catch(error => {
      // A repeated click may cancel the preceding playback.
      if (error?.name === 'AbortError') return;

      buzzerReady = false;
      buzzerAudio = null;
      if (appState.route.screen === 'session') renderSession();
      toast('Mistake logged, but the buzzer could not play.', true);
    });
  } catch {
    buzzerReady = false;
    buzzerAudio = null;
    toast('Mistake logged, but the buzzer could not play.', true);
  }

  renderSession();
}

function handleAction(button) {
  const action = button.dataset.action;
  const expId = button.dataset.experimentId;
  switch (action) {
    case 'open-experiments': goTo('experiments'); break;
    case 'new-experiment':
      appState.draft = repository.newExperimentDraft();
      appState.originalExperimentId = null;
      goTo('setup'); break;
    case 'configure-experiment':
      appState.draft = clone(repository.getExperiment(expId));
      appState.originalExperimentId = expId;
      goTo('setup'); break;
    case 'remove-ethical-review-pdf':
      if (appState.draft.ethicalReviewFile) delete appState.draft.ethicalReviewFile;
      else appState.draft.ethicalReview.pdfPath = '';
      renderSetup();
      document.getElementById('setupEthicalReviewPdf').focus();
      break;
    case 'remove-participant-information-pdf': {
      const { draft } = appState;
      const kind = button.dataset.kind;
      if (draft.participantInformationFiles?.[kind]) delete draft.participantInformationFiles[kind];
      else delete draft.participantInformation[kind];
      renderSetup();
      document.getElementById(`setup-${kind}-pdf`).focus();
      break;
    }
    case 'new-participant':
      openParticipantModal(expId);
      break;

    case 'participants':
      openParticipants(expId);
      break;

    case 'delete-experiment': {
      const experiment = repository.getExperiment(expId);

      if (!experiment) {
        throw new Error('Experiment not found.');
      }

      openConfirmation({
        title: 'Delete experiment?',
        message: `Delete "${experiment.name}" and all participants, phase timings and annotations?`,
        action: 'confirm-delete-experiment',
        confirmLabel: 'Delete experiment',
        experimentId: expId
      });

      break;
    }

    case 'confirm-delete-experiment':
      repository.deleteExperiment(expId);

      for (const key of Object.keys(appState.selections)) {
        if (key.startsWith(`${expId}/`)) {
          delete appState.selections[key];
        }
      }

      closeModal(() => renderExperiments());
      toast('Experiment deleted from the workspace.');
      break;

    case 'delete-participant': {
      const experiment = repository.getExperiment(expId);
      const participantId = button.dataset.participantId;

      const participant = experiment?.participants.find(
        item => item.id === participantId
      );

      if (!participant) {
        throw new Error('Participant not found.');
      }

      closeModal(() => openConfirmation({
        title: 'Delete participant?',
        message: `Delete "${participantId}" from "${experiment.name}", including all phase timings and annotations?${participant.session.active ? ' A phase is currently running.' : ''}`,
        action: 'confirm-delete-participant',
        confirmLabel: 'Delete participant',
        experimentId: expId,
        participantId
      }));

      break;
    }

    case 'confirm-delete-participant':
      repository.deleteParticipant(
        expId,
        button.dataset.participantId
      );

      delete appState.selections[
        `${expId}/${button.dataset.participantId}`
      ];

      closeModal(() => {
        renderExperiments();
        openParticipants(expId);
      });

      break;

    case 'reset-session': {
      const { experiment, participant } = currentParticipant();

      openConfirmation({
        title: 'Reset participant session?',
        message: `Reset all phase timings and annotations for "${participant.id}" in "${experiment.name}"? A running phase will be stopped.`,
        action: 'confirm-reset-session',
        confirmLabel: 'Reset session',
        experimentId: experiment.id,
        participantId: participant.id
      });

      break;
    }

    case 'confirm-reset-session': {
      const { experiment, participant, session } = currentParticipant();

      if (
        experiment.id !== expId ||
        participant.id !== button.dataset.participantId
      ) {
        throw new Error('Participant session has changed.');
      }

      Object.assign(session, newParticipantSession());

      participant.savedSession = null;
      participant.savedAt = null;

      delete appState.selections[
        `${experiment.id}/${participant.id}`
      ];

      closeModal(() => renderSession());
      toast('Participant session reset in the workspace.');

      break;
    }

    case 'participant-from-list':
      closeModal(() => openParticipantModal(expId));
      break;

    case 'edit-participant':
      closeModal(() =>
        openParticipantModal(
          expId,
          button.dataset.participantId
        )
      );
      break;

    case 'save-session': {
      const {
        experiment,
        participant
      } = currentParticipant();

      repository.saveSession(
        experiment.id,
        participant.id
      );

      renderSession();

      toast(
        storageMode === 'graphdb'
          ? (
              graphdbOnline
                ? 'Session checkpoint queued for GraphDB.'
                : 'Session checkpoint created locally. Reconnect to GraphDB is being attempted.'
            )
          : 'Session checkpoint saved in DEMO MODE only (lost on refresh).'
      );

      break;
    }
    
    case 'open-participant-session':
      closeModal(() => goTo('session', { experimentId: expId, participantId: button.dataset.participantId })); break;
    case 'pick-stimuli': openStimuliPicker('experiments', expId); break;

    case 'pick-draft-stimuli':
      openStimuliPicker('setup');
      break;

    case 'pick-reports':
      openReportsPicker();
      break;

    case 'new-stimulus-in-picker':
      closeModal(() =>
        openStimulusModal(button.dataset.mode, expId)
      );
      break;

    case 'new-report-in-picker':
      closeModal(() => openReportModal());
      break;

    case 'delete-catalog-stimulus': {

      const id = button.dataset.stimulusId;

      if (isStimulusLinked(id)) {
        throw new Error(
          'This stimulus is still assigned to an experiment.'
        );
      }

      closeModal(() => openConfirmation({
        title: 'Delete unused stimulus?',
        message: `Delete ${repository.getStimulus(id)?.name || id} from the shared catalog?`,
        action: 'confirm-delete-catalog-stimulus',
        confirmLabel: 'Delete stimulus',
        experimentId: button.dataset.experimentId || '',
        participantId: id
      }));

      break;
    }

    case 'confirm-delete-catalog-stimulus': {
      const id = button.dataset.participantId;

      if (isStimulusLinked(id)) {
        throw new Error('Stimulus is still assigned.');
      }

      repository.deleteStimulus(id);

      closeModal(() =>
        appState.route.screen === 'setup'
          ? openStimuliPicker('setup')
          : openStimuliPicker('experiments', expId)
      );

      toast('Unused stimulus deleted.');
      break;
    }

    case 'delete-catalog-report': {
      const id = button.dataset.reportId;

      if (isReportLinked(id)) {
        throw new Error(
          'This self-report is still assigned to an experiment.'
        );
      }

      closeModal(() => openConfirmation({
        title: 'Delete unused self-report?',
        message: `Delete ${repository.getReport(id)?.name || id} from the shared catalog?`,
        action: 'confirm-delete-catalog-report',
        confirmLabel: 'Delete self-report',
        experimentId: '',
        participantId: id
      }));

      break;
    }

    case 'confirm-delete-catalog-report': {
      const id = button.dataset.participantId;

      if (isReportLinked(id)) {
        throw new Error('Self-report is still assigned.');
      }

      repository.deleteReport(id);

      closeModal(() => openReportsPicker());

      toast('Unused self-report deleted.');
      break;
    }

    case 'link-reports':
      openLinksPicker(
        'stimulus',
        button.dataset.stimulusId
      );
      break;

    case 'link-stimuli':
      openLinksPicker(
        'report',
        button.dataset.reportId
      );
      break;

    case 'pick-devices':
      openDevicesPicker();
      break;

    case 'new-device-in-picker':
      closeModal(() => openDeviceModal());
      break;

    case 'delete-catalog-device': {
      const id = button.dataset.deviceId;

      if (isDeviceLinked(id)) {
        throw new Error(
          'Device is still assigned to an experiment.'
        );
      }

      closeModal(() => openConfirmation({
        title: 'Delete unused device?',
        message: `Delete "${repository.getDevice(id)?.name || id}" from the shared catalog?`,
        action: 'confirm-delete-catalog-device',
        confirmLabel: 'Delete device',
        experimentId: '',
        resourceId: id
      }));

      break;
    }

    case 'confirm-delete-catalog-device': {
      const id = button.dataset.resourceId;

      if (isDeviceLinked(id)) {
        throw new Error(
          'Device is still assigned to an experiment.'
        );
      }

      repository.deleteDevice(id);

      closeModal(() => openDevicesPicker());

      toast('Unused device deleted from the catalog.');
      break;
    }

    case 'new-device':
      openDeviceModal();
      break;

    case 'edit-device':
      openDeviceModal(button.dataset.deviceId);
      break;

    case 'remove-device':
      appState.draft.devices = appState.draft.devices.filter(
        device => device.id !== button.dataset.deviceId
      );
      renderSetup();
      break;

    case 'add-sensor-row':
      document.getElementById('sensorRows')
        .insertAdjacentHTML('beforeend', sensorRow());
      break;

    case 'remove-sensor-row':
      button.closest('.sensor-row').remove();
      break;
    
    case 'new-setup-stimulus': openStimulusModal('setup'); break;
    case 'edit-stimulus': openStimulusModal('setup', '', button.dataset.stimulusId); break;
    case 'remove-draft-stimulus':
      appState.draft.stimulusIds =
        appState.draft.stimulusIds.filter(
          id => id !== button.dataset.stimulusId
        );

      appState.draft.reportLinks =
        appState.draft.reportLinks.filter(
          link => link.stimulusId !== button.dataset.stimulusId
        );

      renderSetup();
      break;

    case 'new-report':
      openReportModal();
      break;

    case 'edit-report':
      openReportModal(button.dataset.reportId);
      break;

    case 'remove-report':
      appState.draft.selfReports =
        appState.draft.selfReports.filter(
          item => item.id !== button.dataset.reportId
        );

      appState.draft.reportLinks =
        appState.draft.reportLinks.filter(
          link => link.selfReportId !== button.dataset.reportId
        );

      if (
        appState.draft.baselineReportId ===
        button.dataset.reportId
      ) {
        appState.draft.baselineReportId = '';
      }

      renderSetup();
      break;
    case 'start-phase': startSessionPhase(button.dataset.phase); break;
    case 'stop-phase': stopSessionPhase(button.dataset.phase); break;
    case 'stimulus-mistake': recordStimulusMistake(); break;
    case 'posture':
      addAnnotation(currentParticipant().session, 'posture', button.dataset.posture);
      renderSession(); break;
  }
}

async function uploadStudyPdf(url, file) {
  const body = new FormData();
  body.append('pdf', file);
  const response = await fetch(url, { method: 'POST', body });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.path) {
    throw new Error(result.error || 'The study PDF could not be uploaded.');
  }
  return result.path;
}

async function saveExperimentSetup(form) {
  const draft = appState.draft;
  if (draft.uploadingStudyPdfs) return;
  const originalId = appState.originalExperimentId;
  const { id, name, description, author, domain } = Object.fromEntries(new FormData(form));
  Object.assign(draft, { id, name, description, author, domain });

  const participantFiles = Object.entries(draft.participantInformationFiles ?? {});
  if (draft.ethicalReviewFile || participantFiles.length) {
    const setupIsOpen = () => appState.draft === draft && appState.route.screen === 'setup';
    draft.uploadingStudyPdfs = true;
    renderSetup();
    try {
      if (draft.ethicalReviewFile) {
        const path = await uploadStudyPdf(ETHICAL_REVIEW_PDFS_URL, draft.ethicalReviewFile);
        if (!setupIsOpen()) return;
        draft.ethicalReview.pdfPath = path;
        delete draft.ethicalReviewFile;
      }
      for (const [kind, file] of participantFiles) {
        const path = await uploadStudyPdf(PARTICIPANT_INFORMATION_PDFS_URL, file);
        if (!setupIsOpen()) return;
        draft.participantInformation ??= {};
        draft.participantInformation[kind] = path;
        delete draft.participantInformationFiles[kind];
      }
    } finally {
      delete draft.uploadingStudyPdfs;
      if (setupIsOpen()) renderSetup();
    }
  }

  const previous = JSON.stringify(repository.exportState());
  repository.saveExperiment(draft, originalId);
  goToExperimentsAfterSave();
  queuePersistence(previous);
  toast(originalId ? 'Experiment updated in the workspace.' : 'Experiment created in the workspace.');
}

function submitForm(form) {
  const values = Object.fromEntries(new FormData(form).entries());
  switch (form.getAttribute('id')) {
    case 'stimuliPickerForm': {
      const ids = new FormData(form).getAll('stimulusId');

      if (form.dataset.mode === 'setup') {
        appState.draft.stimulusIds = ids;

        appState.draft.reportLinks =
          appState.draft.reportLinks.filter(
            link => ids.includes(link.stimulusId)
          );
      } else {
        repository.assignStimuli(
          form.dataset.experimentId,
          ids
        );
      }

      closeModal();
      render();
      toast('Stimulus selection updated in the workspace.');
      break;
    }

    case 'reportsPickerForm': {
      const ids = new FormData(form).getAll('reportId');

      appState.draft.selfReports = ids
        .map(id => repository.getReport(id))
        .filter(Boolean)
        .map(clone);

      appState.draft.reportLinks =
        appState.draft.reportLinks.filter(
          link => ids.includes(link.selfReportId)
        );

      if (!ids.includes(appState.draft.baselineReportId)) {
        appState.draft.baselineReportId = '';
      }

      closeModal();
      renderSetup();

      toast('Self-report selection updated in the workspace.');
      break;
    }

    case 'devicesPickerForm': {
      const ids = new FormData(form).getAll('deviceId');

      appState.draft.devices = [...new Set(ids)]
        .map(id => repository.getDevice(id))
        .filter(Boolean)
        .map(clone);

      closeModal();
      renderSetup();

      toast('Device selection updated in experiment draft.');
      break;
    }

    case 'linksForm': {
      const direction = form.dataset.direction;
      const sourceId = form.dataset.sourceId;

      const chosen = new FormData(form).getAll('targetId');

      appState.draft.reportLinks =
        appState.draft.reportLinks.filter(
          link => direction === 'stimulus'
            ? link.stimulusId !== sourceId
            : link.selfReportId !== sourceId
        );

      for (const targetId of chosen) {
        appState.draft.reportLinks.push(
          direction === 'stimulus'
            ? {
                stimulusId: sourceId,
                selfReportId: targetId
              }
            : {
                stimulusId: targetId,
                selfReportId: sourceId
              }
        );
      }

      closeModal();
      renderSetup();

      toast(
        'Stimulus / self-report links updated in draft.'
      );

      break;
    }
    case 'stimulusForm': {
      values.time = minutesToDuration(values.durationMinutes);
      // Unchecked checkboxes are omitted by FormData: always write a Boolean.
      values.buzzerEnabled = form.elements.namedItem('buzzerEnabled').checked;
      const editingId = form.dataset.editingId;
      const item = editingId ? repository.updateStimulus(editingId, values) : repository.addStimulus(values);
      if (
        appState.route.screen === 'setup' &&
        editingId &&
        item.id !== editingId
      ) {
        appState.draft.stimulusIds =
          appState.draft.stimulusIds.map(
            id => id === editingId ? item.id : id
          );

        appState.draft.reportLinks =
          appState.draft.reportLinks.map(link => ({
            ...link,
            stimulusId: link.stimulusId === editingId
              ? item.id
              : link.stimulusId
          }));
      }
      if (!editingId && form.dataset.mode === 'setup') {
        if (!appState.draft.stimulusIds.includes(item.id)) appState.draft.stimulusIds.push(item.id);
      }
      if (!editingId && form.dataset.mode === 'experiments') {
        const experiment = repository.getExperiment(form.dataset.experimentId);
        if (experiment && !experiment.stimulusIds.includes(item.id)) experiment.stimulusIds.push(item.id);
      }
      closeModal(); render(); toast(editingId ? 'Stimulus updated in the workspace.' : 'Stimulus created in the workspace.');
      break;
    }

    case 'selfReportForm': {
      const originalId = form.dataset.editingId;

      const report = originalId
        ? repository.updateReport(originalId, values)
        : repository.addReport(values);

        if (originalId) {
          if (appState.draft.baselineReportId === originalId) {
            appState.draft.baselineReportId = report.id;
          }

          appState.draft.selfReports =
          appState.draft.selfReports.map(
            item => item.id === originalId
              ? clone(report)
              : item
          );

        appState.draft.reportLinks =
          appState.draft.reportLinks.map(link => ({
            ...link,
            selfReportId: link.selfReportId === originalId
              ? report.id
              : link.selfReportId
          }));
      } else {
        appState.draft.selfReports.push(clone(report));
      }

      closeModal();
      renderSetup();

      toast('Self-report catalog updated in the workspace.');
      break;
    }

    case 'deviceForm': {
      const name = String(values.name || '').trim();

      if (!name) {
        throw new Error('Device name is required.');
      }

      const oldId = form.dataset.editingId;

      const data = new FormData(form);

      const names = data.getAll('sensorName');
      const placements = data.getAll('sensorPlacement');
      const rates = data.getAll('sensorSamplingRateHz');
      const ids = data.getAll('sensorId');

      const usedSensorIds = ids
        .filter(Boolean)
        .map(id => ({ id }));

      const sensors = names.map((name, index) => {
        const id = ids[index] || makeId('SEN', usedSensorIds);
        usedSensorIds.push({ id });

        const rateInput = String(rates[index] ?? '').trim();

        const samplingRateHz =
          rateInput === '' ? null : Number(rateInput);

        if (
          samplingRateHz !== null &&
          (!Number.isFinite(samplingRateHz) || samplingRateHz <= 0)
        ) {
          throw new Error(
            'Sampling rate must be a positive number in Hz.'
          );
        }

        return {
          id,
          name: String(name).trim(),
          placement: String(placements[index] || '').trim(),
          samplingRateHz
        };
      });

      if (sensors.some(sensor => !sensor.name)) {
        throw new Error('Each sensor needs a name.');
      }

      const fields = {
        name,
        description: String(values.description || '').trim(),
        sensors
      };

      const device = oldId
        ? repository.updateDevice(oldId, fields)
        : repository.addDevice(fields);

      const index = appState.draft.devices.findIndex(
        item => item.id === device.id
      );

      if (index >= 0) {
        appState.draft.devices[index] = clone(device);
      } else {
        appState.draft.devices.push(clone(device));
      }

      closeModal();
      renderSetup();

      toast('Device saved in shared catalog and assigned to this draft.');
      break;
    }

    case 'participantForm': {
      const experimentId = form.dataset.experimentId;
      const editingId = form.dataset.editingId;

      if (editingId) {
        const participant = repository.updateParticipant(
          experimentId,
          editingId,
          values
        );

        if (participant.id !== editingId) {
          const oldKey = `${experimentId}/${editingId}`;
          const newKey = `${experimentId}/${participant.id}`;

          if (appState.selections[oldKey]) {
            appState.selections[newKey] =
              appState.selections[oldKey];

            delete appState.selections[oldKey];
          }
        }

        closeModal(() => {
          renderExperiments();
          openParticipants(experimentId);
        });

        toast(
          'Participant updated; existing session preserved.'
        );
      } else {
        const participant = repository.addParticipant(
          experimentId,
          values
        );

        closeModal(() =>
          goTo('session', {
            experimentId,
            participantId: participant.id
          })
        );

        toast(
          'Participant created in the workspace. Start the baseline when ready.'
        );
      }

      break;
    }

    case 'commentForm': {
      addAnnotation(currentParticipant().session, 'comment', values.comment);
      renderSession();
      break;
    }
  }
}

document.addEventListener(
  'click',
  event => {
    const button =
      event.target.closest(
        '[data-action]'
      );

    if (
      !button ||
      button.disabled
    ) {
      return;
    }

    event.preventDefault();

    if (
      storageMode === 'locked' ||
      storageMode === 'recovery-error'
    ) {
      toast(
        'Editing is blocked to protect the local recovery data.',
        true
      );

      return;
    }

    const previous =
      JSON.stringify(
        repository.exportState()
      );

    try {
      handleAction(button);

      queuePersistence(
        previous
      );

      // Saving also retries a lost GraphDB connection.
      if (
        button.dataset.action ===
          'save-session' &&
        storageMode === 'graphdb' &&
        !graphdbOnline &&
        !writeBlocked
      ) {
        void reconnectAndFlush();
      }

    } catch (error) {
      toast(
        error.message ||
          'An unexpected error occurred.',
        true
      );
    }
  }
);

document.addEventListener('submit', async event => {
  const form = event.target;
  const formId = form.getAttribute('id');
  if (![
    'setupForm',
    'stimuliPickerForm',
    'reportsPickerForm',
    'devicesPickerForm',
    'linksForm',
    'stimulusForm',
    'selfReportForm',
    'deviceForm',
    'participantForm',
    'commentForm'
  ].includes(formId)) {
    return;
  }
  event.preventDefault();

  if (
    storageMode === 'locked' ||
    storageMode === 'recovery-error'
  ) {
    toast(
      'Editing is blocked to protect the local recovery data.',
      true
    );

    return;
  }

  try {
    if (formId === 'setupForm') {
      await saveExperimentSetup(form);
    } else {
      const previous = JSON.stringify(repository.exportState());
      submitForm(form);
      queuePersistence(previous);
    }
  } catch (error) {
    toast(
      error.message || 'Please check your input.',
      true
    );
  }
});
document.addEventListener('input', event => {
  const field = event.target.dataset.draftField;
  if (field && appState.draft) appState.draft[field] = event.target.value;
});
document.addEventListener('change', event => {
  const target = event.target;

  if (target.id === 'setupEthicalReview') {
    appState.draft.ethicalReview = target.checked ? { pdfPath: '' } : null;
    delete appState.draft.ethicalReviewFile;
    renderSetup();
    document.getElementById('setupEthicalReview').focus();
    return;
  }

  if (target.id === 'setupEthicalReviewPdf') {
    const file = target.files[0];
    if (!file) return;
    appState.draft.ethicalReviewFile = file;
    renderSetup();
    document.getElementById('setupEthicalReviewPdf').focus();
    return;
  }

  if (target.dataset.participantInformationFile && appState.draft) {
    const file = target.files[0];
    if (!file) return;
    appState.draft.participantInformationFiles ??= {};
    appState.draft.participantInformationFiles[target.dataset.participantInformationFile] = file;
    renderSetup();
    document.getElementById(target.id).focus();
    return;
  }

  const confirmation = target.dataset.sessionConfirmation;
  if (confirmation === 'briefingCompleted' || confirmation === 'debriefingCompleted') {
    const previous = JSON.stringify(repository.exportState());
    currentParticipant().session[confirmation] = target.checked;
    queuePersistence(previous);
    return;
  }

  if (
    target.matches('[data-baseline-report]') &&
    appState.draft
  ) {
    const reportId = target.value;
    const report = repository.getReport(reportId);

    if (reportId && !report) {
      toast('Self-report no longer exists in the catalog.', true);
      renderSetup();
      return;
    }

    appState.draft.baselineReportId = reportId;

    if (
      report &&
      !appState.draft.selfReports.some(item => item.id === reportId)
    ) {
      appState.draft.selfReports.push(clone(report));
      renderSetup();
    }

    return;
  }

  if (target.dataset.selection) {
    const { experiment, participant } = currentParticipant();
    sessionSelection(experiment.id, participant.id)[target.dataset.selection] = target.value;
    // Recalculate the optional buzzer button when the stimulus changes.
    if (target.dataset.selection === 'stimulusId') renderSession();
    return;
  }
  if (target.dataset.editExperiment) {
    try {
      const previousId = target.dataset.experimentId;
      const previous = JSON.stringify(repository.exportState());
      repository.updateExperimentField(previousId, target.dataset.editExperiment, target.value);
      queuePersistence(previous);
      renderExperiments();
      toast('Experiment updated in the workspace.');
    } catch (error) {
      renderExperiments(); toast(error.message, true);
    }
  }
});

document.getElementById('exportRecoveryButton')
  ?.addEventListener(
    'click',
    exportEmergencyBackup
  );


document.getElementById('retryGraphdbButton')
  ?.addEventListener('click', () => {

    if (
      storageMode !== 'graphdb' ||
      writeBlocked
    ) {
      return;
    }

    if (!graphdbOnline) {
      void reconnectAndFlush();
    } else {
      void saveLatestState();
    }
  });


void initializeStorage();
void checkBuzzerAvailability();
