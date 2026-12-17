import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readOfflineBackup,
  writeOfflineBackup,
  clearOfflineBackup
} from '../app/static/js/offline-store.js';


test(
  'IndexedDB outbox writes, reads, and deletes a recovery record',
  async () => {
    const original = globalThis.indexedDB;
    const records = new Map();

    let opened = false;
    let strictRequested = 0;

    const db = {
      objectStoreNames: {
        contains: () => opened
      },

      createObjectStore: () => {
        opened = true;
      },

      transaction(_store, mode, options) {
        if (
          mode === 'readwrite' &&
          options?.durability === 'strict'
        ) {
          strictRequested++;
        }

        const tx = {
          objectStore: () => ({
            get: key => execute(
              () => structuredClone(records.get(key))
            ),

            put: (data, key) => execute(() => {
              records.set(key, structuredClone(data));
              return key;
            }),

            delete: key => execute(() => {
              records.delete(key);
            })
          })
        };

        function execute(operation) {
          const request = {};

          queueMicrotask(() => {
            request.result = operation();
            request.onsuccess?.();

            queueMicrotask(() => {
              tx.oncomplete?.();
            });
          });

          return request;
        }

        return tx;
      },

      close() {}
    };

    globalThis.indexedDB = {
      open: () => {
        const request = {};

        queueMicrotask(() => {
          request.result = db;

          if (!opened) {
            request.onupgradeneeded?.();
          }

          request.onsuccess?.();
        });

        return request;
      }
    };

    try {
      assert.equal(
        await readOfflineBackup(),
        undefined
      );

      const record = {
        revision: 'abc',
        snapshot: '{"counter":4}'
      };

      await writeOfflineBackup(record);

      assert.deepEqual(
        await readOfflineBackup(),
        record
      );

      await clearOfflineBackup();

      assert.equal(
        await readOfflineBackup(),
        undefined
      );

      assert.ok(strictRequested >= 2);

    } finally {
      if (original === undefined) {
        delete globalThis.indexedDB;
      } else {
        globalThis.indexedDB = original;
      }
    }
  }
);