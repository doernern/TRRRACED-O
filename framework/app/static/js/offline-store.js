// Persistent, origin-scoped GraphDB recovery copy.
// Never contains demo seed data.

// Keep database/key names for compatibility.
const DATABASE = 'trrraced-offline-v1';
const OBJECT_STORE = 'outbox';
const KEY = 'graphdb-pending-state';


function openDatabase() {
  return new Promise((resolve, reject) => {

    if (typeof indexedDB === 'undefined') {
      reject(new Error(
        'IndexedDB is not available in this browser profile.'
      ));
      return;
    }

    const request = indexedDB.open(DATABASE, 1);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(OBJECT_STORE)) {
        db.createObjectStore(OBJECT_STORE);
      }
    };

    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onerror = () => {
      reject(
        request.error ||
        new Error('Cannot open IndexedDB.')
      );
    };

    request.onblocked = () => {
      reject(new Error(
        'IndexedDB is blocked by another tab.'
      ));
    };
  });
}


async function transaction(mode, operation) {
  const db = await openDatabase();

  try {
    return await new Promise((resolve, reject) => {

      let tx;

      try {
        // Request stronger durability when supported.
        tx = mode === 'readwrite'
          ? db.transaction(
              OBJECT_STORE,
              mode,
              { durability: 'strict' }
            )
          : db.transaction(OBJECT_STORE, mode);

      } catch (error) {
        if (mode !== 'readwrite') {
          reject(error);
          return;
        }

        try {
          tx = db.transaction(OBJECT_STORE, mode);
        } catch (fallbackError) {
          reject(fallbackError);
          return;
        }
      }

      let result;

      tx.oncomplete = () => {
        resolve(result);
      };

      tx.onabort = () => {
        reject(
          tx.error ||
          new Error('IndexedDB transaction aborted.')
        );
      };

      tx.onerror = () => {
        reject(
          tx.error ||
          new Error('IndexedDB transaction failed.')
        );
      };

      try {
        const request = operation(
          tx.objectStore(OBJECT_STORE)
        );

        request.onsuccess = () => {
          result = request.result;
        };

        request.onerror = () => {};

      } catch (error) {
        try {
          tx.abort();
        } catch {
          // Already aborted.
        }

        reject(error);
      }
    });

  } finally {
    db.close();
  }
}


export function readOfflineBackup() {
  return transaction(
    'readonly',
    store => store.get(KEY)
  );
}


export function writeOfflineBackup(record) {
  return transaction(
    'readwrite',
    store => store.put(record, KEY)
  );
}


export function clearOfflineBackup() {
  return transaction(
    'readwrite',
    store => store.delete(KEY)
  );
}