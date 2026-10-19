// Storage adapters. Interface:
//   getDoc(name, def)                 -> value
//   updateDoc(name, def, fn)          -> atomic read-modify-write, fn(doc) returns the new doc
//   claimOnce(key)                    -> true for the first caller only (dedupe)
import { getStore } from '@netlify/blobs';

const clone = v => JSON.parse(JSON.stringify(v));

export function memoryStore() {
  const docs = new Map(), seen = new Set();
  return {
    docs,
    async getDoc(name, def) { return docs.has(name) ? clone(docs.get(name)) : def; },
    async updateDoc(name, def, fn) {
      const next = fn(docs.has(name) ? clone(docs.get(name)) : clone(def));
      docs.set(name, clone(next));
      return next;
    },
    async claimOnce(key) { if (seen.has(key)) return false; seen.add(key); return true; },
  };
}

export function blobStore() {
  const s = getStore({ name: 'bot', consistency: 'strong' });
  return {
    async getDoc(name, def) { return (await s.get(name, { type: 'json' })) ?? def; },
    async updateDoc(name, def, fn) {
      for (let i = 0; i < 6; i++) {
        const cur = await s.getWithMetadata(name, { type: 'json' });
        const next = fn(cur ? clone(cur.data) : clone(def));
        const r = cur
          ? await s.setJSON(name, next, { onlyIfMatch: cur.etag })
          : await s.setJSON(name, next, { onlyIfNew: true });
        if (r.modified) return next;
        await new Promise(r => setTimeout(r, 50 + Math.random() * 100));
      }
      throw new Error(`could not update ${name} (write conflict)`);
    },
    async claimOnce(key) { return (await s.setJSON('seen/' + key, { at: Date.now() }, { onlyIfNew: true })).modified; },
  };
}
