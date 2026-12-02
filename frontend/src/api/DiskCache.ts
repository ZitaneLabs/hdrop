const DATABASE = 'hdrop-cache'
const STORE = 'files'
const LOCK_PREFIX = 'hdrop-cache:'

/** Where a cache keeps files. `DiskCache` is the real one; tests may provide another. */
export interface FileStore {
    /** Store a file, returning whether it was stored (it is not when storage is full). */
    put(token: string, data: Blob): Promise<boolean>
    get(token: string): Promise<Blob | undefined>
    /** Remove every file and stop storing. */
    close(): Promise<void>
}

/**
 * Downloaded files on disk, kept only while the page that downloaded them is open.
 *
 * Callers store the ciphertext the server holds and keep its key in memory, so leftover records reveal
 * nothing the server does not already know. Every page owns its records and holds a lock while it is open.
 * Browsers abort writes of a page that is being left, so its records outlive it until the next page of
 * this site removes the records whose lock nobody holds. IndexedDB keeps large blobs in files, so stored
 * files do not take up memory.
 */
export default class DiskCache implements FileStore {
    private closed = false

    private constructor(
        private readonly database: IDBDatabase,
        private readonly owner: string,
        private readonly release: () => void,
    ) {}

    /** Open a cache for this page, or `null` where the browser cannot store files (some private modes). */
    static async open(): Promise<DiskCache | null> {
        if (!isSupported()) return null
        try {
            const owner = crypto.randomUUID()
            // Hold the lock before writing anything, so other pages never remove a live page's records.
            const release = await holdLock(LOCK_PREFIX + owner)
            const database = await openDatabase().catch(e => {
                release()
                throw e
            })
            await removeAbandoned(database).catch(e => console.warn('Could not remove abandoned cached files', e))
            return new DiskCache(database, owner, release)
        } catch (e) {
            console.warn('Cached files will be downloaded again when reopened', e)
            return null
        }
    }

    /** Remove the files of pages that were closed. Every page calls this when it loads. */
    static async removeAbandoned(): Promise<void> {
        if (!isSupported()) return
        try {
            // Avoid creating the database just to find it empty.
            const databases = await indexedDB.databases?.()
            if (!databases?.some(({ name }) => name === DATABASE)) return
            const database = await openDatabase()
            try {
                await removeAbandoned(database)
            } finally {
                database.close()
            }
        } catch (e) {
            console.warn('Could not remove abandoned cached files', e)
        }
    }

    async put(token: string, data: Blob): Promise<boolean> {
        if (this.closed) return false
        try {
            const transaction = this.database.transaction(STORE, 'readwrite')
            transaction.objectStore(STORE).put(data, [this.owner, token])
            await completion(transaction)
            return true
        } catch (e) {
            console.warn('Could not cache a file', e)
            return false
        }
    }

    async get(token: string): Promise<Blob | undefined> {
        if (this.closed) return undefined
        const transaction = this.database.transaction(STORE, 'readonly')
        const data = await result(transaction.objectStore(STORE).get([this.owner, token]))
        return data instanceof Blob ? data : undefined
    }

    async close(): Promise<void> {
        if (this.closed) return
        try {
            await removeOwners(this.database, [this.owner])
        } finally {
            this.closed = true
            this.database.close()
            this.release()
        }
    }
}

function isSupported(): boolean {
    return typeof indexedDB !== 'undefined' && typeof navigator !== 'undefined' && navigator.locks !== undefined
}

/** Remove the records whose page no longer holds its lock. */
async function removeAbandoned(database: IDBDatabase): Promise<void> {
    const held = new Set((await navigator.locks.query()).held?.map(lock => lock.name))
    const abandoned: string[] = []
    const cursor = database.transaction(STORE, 'readonly').objectStore(STORE).openKeyCursor()
    await new Promise<void>((resolve, reject) => {
        cursor.onerror = () => reject(cursor.error)
        cursor.onsuccess = () => {
            const position = cursor.result
            if (position === null) return resolve()
            const [owner] = position.key as [string, string]
            if (!held.has(LOCK_PREFIX + owner)) abandoned.push(owner)
            // Skip the owner's remaining records.
            position.continue([owner, []])
        }
    })
    if (abandoned.length > 0) await removeOwners(database, abandoned)
}

/** Resolve once the lock is held, with a function that releases it. Closing the page releases it too. */
function holdLock(name: string): Promise<() => void> {
    return new Promise((resolve, reject) => {
        navigator.locks
            .request(name, () => new Promise<void>(release => resolve(release)))
            .catch(reject)
    })
}

function openDatabase(): Promise<IDBDatabase> {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    return result(request).then(database => {
        // Let a future version upgrade the database instead of being blocked by this page.
        database.onversionchange = () => database.close()
        return database
    })
}

async function removeOwners(database: IDBDatabase, owners: string[]): Promise<void> {
    const transaction = database.transaction(STORE, 'readwrite')
    const store = transaction.objectStore(STORE)
    // Arrays sort after strings, so this range covers every [owner, token] key.
    for (const owner of owners) store.delete(IDBKeyRange.bound([owner], [owner, []]))
    await completion(transaction)
}

function result<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
}

function completion(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error ?? new Error('Transaction aborted'))
    })
}
