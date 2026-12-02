/**
 * A folder is shared as an encrypted manifest listing individually encrypted files.
 * Only the manifest knows paths, names and keys. The server only sees opaque members.
 */

/** A file inside a folder, downloadable on its own with its own access token and password. */
export type FolderFile = {
    path: string
    size: number
    accessToken: string
    password: string
}

export type FolderManifest = {
    version: 1
    /** Every directory, so empty ones survive. */
    directories: string[]
    files: FolderFile[]
}

/** Files and directories picked by the user, with paths relative to the selection. */
export type FolderSelection = {
    files: { path: string, file: File }[]
    directories: string[]
}

/** Contents of one directory in a manifest. */
export type FolderListing = {
    directories: string[]
    files: FolderFile[]
}

// Keep this token pattern aligned with the download page.
const ACCESS_TOKEN = /^[0-9a-f]{5,64}$/

/** Files that operating systems add to folders, skipped like file-selector skips them in file drops. */
const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db'])

/** Turn a relative path into `a/b/c`, dropping empty, `.` and `..` segments. */
export function normalizePath(path: string): string {
    return path.split(/[\\/]/).filter(segment => segment !== '' && segment !== '.' && segment !== '..').join('/')
}

export function baseName(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1)
}

/** Whether a selection is one loose file, which keeps the ordinary single-file upload. */
export function isSingleFile({ files, directories }: FolderSelection): boolean {
    return files.length === 1 && directories.length === 0 && !files[0].path.includes('/')
}

/**
 * Name the folder and make its paths relative to it.
 * A single dropped directory becomes the folder itself; anything else is grouped.
 */
export function layoutFolder(selection: FolderSelection): { name: string, selection: FolderSelection } {
    const paths = [...selection.files.map(({ path }) => path), ...selection.directories]
    const roots = new Set(paths.map(path => path.split('/')[0]))
    const [root] = roots
    if (roots.size !== 1 || selection.files.some(({ path }) => path === root)) {
        return { name: `${roots.size} items`, selection }
    }

    const strip = (path: string) => path.slice(root.length + 1)
    return {
        name: root,
        selection: {
            files: selection.files.map(({ path, file }) => ({ path: strip(path), file })),
            directories: selection.directories.filter(path => path !== root).map(strip),
        },
    }
}

/** Selection from files picked in an `<input>` or pasted, using their folder-relative paths. */
export function selectionFromFiles(files: Iterable<File>): FolderSelection {
    const selection: FolderSelection = { files: [], directories: [] }
    for (const file of files) {
        if (SYSTEM_FILES.has(file.name)) continue
        selection.files.push({ path: normalizePath(file.webkitRelativePath || file.name), file })
    }
    return selection
}

/**
 * Selection from dropped entries, including empty directories.
 * Get the entries with `webkitGetAsEntry()` while the drop event is being dispatched.
 */
export async function selectionFromEntries(entries: FileSystemEntry[]): Promise<FolderSelection> {
    const selection: FolderSelection = { files: [], directories: [] }
    const visit = async (entry: FileSystemEntry) => {
        const path = normalizePath(entry.fullPath || entry.name)
        if (entry.isFile) {
            if (SYSTEM_FILES.has(entry.name)) return
            const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
            selection.files.push({ path, file })
        } else if (entry.isDirectory) {
            selection.directories.push(path)
            const reader = (entry as FileSystemDirectoryEntry).createReader()
            // Readers return entries in batches until an empty one.
            for (;;) {
                const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
                if (batch.length === 0) break
                for (const child of batch) await visit(child)
            }
        }
    }
    for (const entry of entries) await visit(entry)
    return selection
}

/** Parse and validate a decrypted manifest. Paths are normalized, so they cannot escape the folder. */
export function parseManifest(data: ArrayBuffer): FolderManifest {
    const invalid = () => new Error('Invalid folder manifest')
    let json: unknown
    try {
        json = JSON.parse(new TextDecoder().decode(data))
    } catch {
        throw invalid()
    }

    const manifest = json as Partial<FolderManifest> | null
    if (manifest?.version !== 1 || !Array.isArray(manifest.directories) || !Array.isArray(manifest.files)) throw invalid()

    const directories = manifest.directories.map(path => {
        if (typeof path !== 'string') throw invalid()
        return normalizePath(path)
    }).filter(path => path !== '')

    const files = manifest.files.map((file: Partial<FolderFile>) => {
        const path = typeof file?.path === 'string' ? normalizePath(file.path) : ''
        if (path === '' || typeof file.size !== 'number' || typeof file.password !== 'string'
            || typeof file.accessToken !== 'string' || !ACCESS_TOKEN.test(file.accessToken)) throw invalid()
        return { path, size: file.size, accessToken: file.accessToken, password: file.password }
    })

    return { version: 1, directories, files }
}

/** List the directories and files directly inside `directory` (`''` is the folder itself). */
export function listDirectory(manifest: FolderManifest, directory: string): FolderListing {
    const prefix = directory === '' ? '' : `${directory}/`
    const directories = new Set<string>()
    const files: FolderFile[] = []
    const visit = (path: string, file?: FolderFile) => {
        if (!path.startsWith(prefix) || path === directory) return
        const [name, ...rest] = path.slice(prefix.length).split('/')
        if (rest.length > 0 || file === undefined) directories.add(name)
        else files.push(file)
    }
    manifest.directories.forEach(path => visit(path))
    manifest.files.forEach(file => visit(file.path, file))

    const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
    return {
        directories: [...directories].sort(byName),
        files: files.sort((a, b) => byName(a.path, b.path)),
    }
}
