/**
 * IndexedDB storage for sessions and pieces.
 *
 * Two object stores:
 *   sessions  keyPath "id":                 { id, createdAt, mimeType, timesliceMs,
 *                                             piecesRecorded, stopped, pieceCount, interrupted }
 *   pieces    keyPath ["sessionId","index"]: { sessionId, index, data (ArrayBuffer), mimeType, size, savedAt }
 *
 * Pieces are stored as ArrayBuffers rather than Blobs because some Safari
 * versions have had trouble persisting Blobs in IndexedDB.
 *
 * savePiece writes the piece and bumps session.piecesRecorded in ONE
 * transaction, so after a crash the session record always knows how many
 * pieces exist, even if some were already uploaded and deleted.
 */
const DB_NAME = 'resumable-recorder';
const DB_VERSION = 1;

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export class PieceStore {
  constructor(db) {
    this.db = db;
  }

  static async open(indexedDB = globalThis.indexedDB) {
    if (!indexedDB) throw new Error('IndexedDB is not available in this browser.');
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pieces')) {
        db.createObjectStore('pieces', { keyPath: ['sessionId', 'index'] });
      }
    };
    return new PieceStore(await promisify(request));
  }

  async putSession(session) {
    const tx = this.db.transaction('sessions', 'readwrite');
    tx.objectStore('sessions').put(session);
    await done(tx);
  }

  async updateSession(id, patch) {
    const tx = this.db.transaction('sessions', 'readwrite');
    const sessions = tx.objectStore('sessions');
    const current = await promisify(sessions.get(id));
    if (current) sessions.put({ ...current, ...patch });
    await done(tx);
  }

  async getSession(id) {
    const tx = this.db.transaction('sessions', 'readonly');
    return promisify(tx.objectStore('sessions').get(id));
  }

  async listSessions() {
    const tx = this.db.transaction('sessions', 'readonly');
    return promisify(tx.objectStore('sessions').getAll());
  }

  async savePiece(piece) {
    const tx = this.db.transaction(['pieces', 'sessions'], 'readwrite');
    tx.objectStore('pieces').put({ ...piece, size: piece.data.byteLength, savedAt: Date.now() });
    const sessions = tx.objectStore('sessions');
    const session = await promisify(sessions.get(piece.sessionId));
    if (session) {
      sessions.put({ ...session, piecesRecorded: Math.max(session.piecesRecorded ?? 0, piece.index + 1) });
    }
    await done(tx);
  }

  async listPieces() {
    const tx = this.db.transaction('pieces', 'readonly');
    return promisify(tx.objectStore('pieces').getAll());
  }

  async countPieces(sessionId) {
    const tx = this.db.transaction('pieces', 'readonly');
    const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity]);
    return promisify(tx.objectStore('pieces').count(range));
  }

  async deletePiece(sessionId, index) {
    const tx = this.db.transaction('pieces', 'readwrite');
    tx.objectStore('pieces').delete([sessionId, index]);
    await done(tx);
  }

  async deleteSession(id) {
    const tx = this.db.transaction(['pieces', 'sessions'], 'readwrite');
    tx.objectStore('pieces').delete(IDBKeyRange.bound([id, 0], [id, Infinity]));
    tx.objectStore('sessions').delete(id);
    await done(tx);
  }
}
