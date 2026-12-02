import { Downloader, DownloadPhase, FileStore, FolderFile } from './'

/** A file being opened: its progress so far, and its contents once available. */
export type OpenedFile = {
    phase: DownloadPhase
    progress: number
    done: Promise<ArrayBuffer>
}

export type FileProgressHandler = (accessToken: string, phase: DownloadPhase, progress: number) => void

type Entry = {
    phase: DownloadPhase
    progress: number
    /** The download or decryption in progress. */
    loading?: Promise<ArrayBuffer>
    /** The ciphertext being stored on disk. */
    saving?: Promise<void>
    /** The key to decrypt the ciphertext on disk, once it is stored. */
    key?: { key: CryptoKey, params: AesGcmParams }
}

/**
 * Files of a shared folder that were opened, so that opening them again needs no download.
 *
 * Every downloaded file's ciphertext goes to disk with its key kept only in memory, so reopening a file
 * decrypts it from disk. Decrypted files are not kept, so memory holds only the file on screen. Files that
 * could not be stored are downloaded again.
 */
export default class FileCache {
    private readonly entries = new Map<string, Entry>()

    constructor(
        private readonly store: Promise<FileStore | null>,
        private readonly onProgress: FileProgressHandler,
    ) {}

    /** Open a file from disk, by joining its ongoing download, or by downloading it. */
    open(file: FolderFile): OpenedFile {
        const token = file.accessToken
        let entry = this.entries.get(token)
        if (entry === undefined) {
            entry = { phase: 'validating', progress: 0 }
            this.entries.set(token, entry)
        }
        if (entry.loading === undefined) {
            const current = entry
            // Stored files only need decrypting; a failed read falls back to a download that reports its own progress.
            const stored = current.key !== undefined || current.saving !== undefined
            current.phase = stored ? 'decrypting' : 'validating'
            current.progress = stored ? 1 : 0
            current.loading = this.load(file, current).finally(() => {
                current.loading = undefined
            })
        }
        return { phase: entry.phase, progress: entry.progress, done: entry.loading! }
    }

    /** Remove all cached files. */
    async close(): Promise<void> {
        this.entries.clear()
        await (await this.store)?.close()
    }

    private async load(file: FolderFile, entry: Entry): Promise<ArrayBuffer> {
        await entry.saving
        return await this.restore(file.accessToken, entry) ?? await this.download(file, entry)
    }

    /** Decrypt the file from disk, or return nothing if it is not there. */
    private async restore(token: string, { key }: Entry): Promise<ArrayBuffer | undefined> {
        if (key === undefined) return undefined
        try {
            const stored = await (await this.store)?.get(token)
            if (stored !== undefined) return await Downloader.decryptFile({ data: await stored.arrayBuffer(), ...key })
        } catch (e) {
            console.warn('Could not read a cached file, downloading it again', e)
        }
        return undefined
    }

    private download(file: FolderFile, entry: Entry): Promise<ArrayBuffer> {
        const token = file.accessToken
        entry.key = undefined
        return new Promise((resolve, reject) => {
            Downloader.downloadFile({
                accessToken: token,
                password: file.password,
                onProgressChange: (phase, progress) => {
                    entry.phase = phase
                    entry.progress = progress
                    this.onProgress(token, phase, progress)
                },
                onFileNameObtained: () => {},
                onEncryptedFile: ({ data, key, params }) => {
                    // Store the ciphertext in the background; the file is shown meanwhile.
                    entry.saving = this.save(token, new Blob([data])).then(stored => {
                        entry.key = stored ? { key, params } : undefined
                        entry.saving = undefined
                    })
                },
                onDownloadComplete: result => {
                    if ('data' in result) resolve(result.data)
                    else reject(new Error('Folders cannot contain folder links'))
                },
            }).catch(reject)
        })
    }

    private async save(token: string, data: Blob): Promise<boolean> {
        const store = await this.store
        return store !== null && await store.put(token, data)
    }
}
