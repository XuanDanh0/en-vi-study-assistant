const DB_NAME = 'en-vi-live-translator';
const DB_VERSION = 1;
const STORE_NAME = 'sessions';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Không thể mở IndexedDB.'));
  });
}

export async function getAllSessions() {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const request = tx.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve((request.result || []).sort((a, b) => b.updatedAt - a.updatedAt));
    request.onerror = () => reject(request.error || new Error('Không thể tải lịch sử.'));
    tx.oncomplete = () => db.close();
  });
}

export async function saveSession(session) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(session);
    tx.oncomplete = () => { db.close(); resolve(session); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Không thể lưu phiên học.')); };
  });
}

export async function mutateSession(sessionId, mutator) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const request = store.get(sessionId);
    let updated;
    request.onsuccess = () => {
      if (!request.result) return;
      updated = mutator(request.result);
      store.put(updated);
    };
    tx.oncomplete = () => { db.close(); resolve(updated || null); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Không thể cập nhật phiên học.')); };
  });
}

export async function deleteSession(sessionId) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(sessionId);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Không thể xóa phiên học.')); };
  });
}
