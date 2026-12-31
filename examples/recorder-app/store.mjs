/**
 * Where the app keeps its records. A store holds JSON records in named collections and has three calls:
 *
 *   get(collection, id)            the record, or null
 *   update(collection, id, fn)     change one record as a single step: fn gets the record (or null) and
 *                                  returns the new one, null to delete it, or undefined to leave it.
 *                                  Returns the record as it then stands
 *   find(collection, field, value) every record whose field equals the value
 *
 * `fileStore` keeps them in one folder, for one running copy of the app. `firestoreStore` keeps them in
 * Google Cloud Firestore, for any number. Records that end carry `expires_at` (a Date in Firestore, so a
 * TTL policy can delete them).
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const fileName = (id) => `${createHash('sha256').update(id).digest('hex')}.json`

export function fileStore(dir) {
  // One change at a time per record.
  const turns = new Map()
  const inTurn = (key, fn) => {
    const next = (turns.get(key) ?? Promise.resolve()).then(fn, fn)
    turns.set(key, next)
    const done = () => { if (turns.get(key) === next) turns.delete(key) }
    next.then(done, done)
    return next
  }
  const read = async (path) => {
    try { return JSON.parse(await readFile(path, 'utf8')) } catch (err) { if (err.code === 'ENOENT') return null; throw err }
  }
  return {
    get: (collection, id) => read(join(dir, collection, fileName(id))),
    update: (collection, id, fn) => inTurn(`${collection}/${id}`, async () => {
      const path = join(dir, collection, fileName(id))
      const now = await read(path)
      const next = fn(now)
      if (next === undefined) return now
      if (next === null) { await rm(path, { force: true }); return null }
      await mkdir(join(dir, collection), { recursive: true, mode: 0o700 })
      const temp = `${path}.${randomBytes(6).toString('hex')}`
      await writeFile(temp, JSON.stringify(next), { mode: 0o600 })
      await rename(temp, path)
      return next
    }),
    async find(collection, field, value) {
      let names
      try { names = await readdir(join(dir, collection)) } catch (err) { if (err.code === 'ENOENT') return []; throw err }
      const all = await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => read(join(dir, collection, n))))
      return all.filter((r) => r && r[field] === value)
    },
  }
}

export async function firestoreStore({ prefix = 'recorder_app_' } = {}) {
  const { Firestore, Timestamp } = await import('@google-cloud/firestore')
  const db = new Firestore()
  const ref = (collection, id) => db.collection(prefix + collection).doc(createHash('sha256').update(id).digest('hex'))
  const toDb = (r) => ({ ...r, ...(typeof r.expires_at === 'number' ? { expires_at: Timestamp.fromMillis(r.expires_at) } : {}) })
  const fromDb = (snap) => {
    if (!snap.exists) return null
    const r = snap.data()
    return { ...r, ...(r.expires_at instanceof Timestamp ? { expires_at: r.expires_at.toMillis() } : {}) }
  }
  return {
    get: async (collection, id) => fromDb(await ref(collection, id).get()),
    update: (collection, id, fn) => db.runTransaction(async (tx) => {
      const doc = ref(collection, id)
      const now = fromDb(await tx.get(doc))
      const next = fn(now)
      if (next === undefined) return now
      if (next === null) { tx.delete(doc); return null }
      tx.set(doc, toDb(next))
      return next
    }),
    find: async (collection, field, value) => (await db.collection(prefix + collection).where(field, '==', value).get()).docs.map(fromDb),
  }
}
