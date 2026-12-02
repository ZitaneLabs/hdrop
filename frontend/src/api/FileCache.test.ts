/** @jest-environment node */
import { AesGcm, FILE_AAD } from '@/crypto'
import { Downloader, EncryptedFile, FileCache, FileStore, FolderFile } from './'

/** Stands in for IndexedDB, with writes that can be held back. */
class MemoryStore implements FileStore {
    files = new Map<string, Blob>()
    reads = 0
    full = false
    closed = false
    held?: Promise<void>

    async put(token: string, data: Blob) {
        await this.held
        if (this.full) return false
        this.files.set(token, data)
        return true
    }
    async get(token: string) {
        this.reads++
        return this.files.get(token)
    }
    async clear() {
        this.files.clear()
    }
    async close() {
        this.closed = true
        this.files.clear()
    }
}

const text = (data: ArrayBuffer) => new TextDecoder().decode(data)
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

/** Files on a fake server, encrypted like real uploads, and a cache that downloads from it. */
async function setup({ store = new MemoryStore() as MemoryStore | null } = {}) {
    const server = new Map<string, EncryptedFile>()
    const files: Record<string, FolderFile> = {}
    for (const name of ['a', 'b', 'c']) {
        const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
        const params = AesGcm.generateParams()
        const plaintext = new TextEncoder().encode(name.repeat(10))
        const accessToken = name.repeat(5)
        server.set(accessToken, { data: await AesGcm.encrypt(plaintext, key, params, FILE_AAD), key, params })
        files[name] = { path: `${name}.txt`, size: 10, accessToken, password: name }
    }
    const downloadFile = jest.spyOn(Downloader, 'downloadFile').mockImplementation(async ({ accessToken, onProgressChange, onEncryptedFile, onDownloadComplete }) => {
        const encrypted = server.get(accessToken)!
        onProgressChange('downloading', 1)
        const data = await Downloader.decryptFile(encrypted)
        onEncryptedFile?.({ ...encrypted, data: encrypted.data.slice(0) })
        onDownloadComplete({ data })
    })
    const cache = new FileCache(Promise.resolve(store), () => {})
    const open = async (name: string) => {
        const opened = cache.open(files[name])
        const contents = text(await opened.done)
        await settle()
        return { ...opened, contents }
    }
    const downloads = () => downloadFile.mock.calls.map(([{ password }]) => password)
    return { cache, server, store, open, downloads }
}

afterEach(() => jest.restoreAllMocks())

test('reopened files are decrypted from their encrypted copy on disk', async () => {
    const { store, server, open, downloads } = await setup()

    expect((await open('a')).contents).toBe('aaaaaaaaaa')
    expect((await open('b')).contents).toBe('bbbbbbbbbb')
    expect(downloads()).toEqual(['a', 'b'])

    // Disk holds exactly the ciphertext the server has, never the decrypted contents.
    for (const token of ['aaaaa', 'bbbbb']) {
        const stored = new Uint8Array(await store!.files.get(token)!.arrayBuffer())
        expect(stored).toEqual(new Uint8Array(server.get(token)!.data))
    }

    expect(await open('a')).toMatchObject({ phase: 'decrypting', contents: 'aaaaaaaaaa' })
    expect(await open('b')).toMatchObject({ phase: 'decrypting', contents: 'bbbbbbbbbb' })
    expect(store!.reads).toBe(2)
    expect(downloads()).toEqual(['a', 'b'])
})

test('files opened again while downloading or being stored are not downloaded twice', async () => {
    const store = new MemoryStore()
    const write = Promise.withResolvers<void>()
    store.held = write.promise
    const { cache, open, downloads } = await setup({ store })

    // Opening a downloading file joins its download.
    const first = cache.open({ path: 'a.txt', size: 10, accessToken: 'aaaaa', password: 'a' })
    expect(await open('a')).toMatchObject({ contents: 'aaaaaaaaaa' })
    expect(text(await first.done)).toBe('aaaaaaaaaa')

    // Opening a file whose encrypted copy is still being written waits for it.
    const reopened = open('a')
    write.resolve()
    expect((await reopened).contents).toBe('aaaaaaaaaa')
    expect(downloads()).toEqual(['a'])
    expect(store.reads).toBe(1)
})

test('files download again when they could not be stored or their copy is gone', async () => {
    const { store, open, downloads } = await setup()
    store!.full = true
    await open('a')
    await open('a')
    expect(downloads()).toEqual(['a', 'a'])

    // The browser may clear storage at any time.
    store!.full = false
    await open('b')
    await store!.clear()
    expect((await open('b')).contents).toBe('bbbbbbbbbb')
    await open('b')
    expect(downloads()).toEqual(['a', 'a', 'b', 'b'])
    expect(store!.reads).toBe(2)
})

test('without disk storage, files are downloaded each time they are opened', async () => {
    const { open, downloads } = await setup({ store: null })
    await open('a')
    await open('a')
    expect(downloads()).toEqual(['a', 'a'])
})

test('closing the cache removes the stored files', async () => {
    const { cache, store, open } = await setup()
    await open('a')
    expect(store!.files.size).toBe(1)
    await cache.close()
    expect(store!.closed).toBe(true)
    expect(store!.files.size).toBe(0)
})
