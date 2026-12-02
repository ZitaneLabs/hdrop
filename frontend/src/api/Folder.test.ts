/** @jest-environment node */
import { FolderManifest, isSingleFile, layoutFolder, listDirectory, parseManifest, selectionFromEntries, selectionFromFiles } from './'

const file = (name: string) => new File([name], name)

/** Minimal FileSystemEntry tree, as `webkitGetAsEntry()` returns it. */
function fileEntry(fullPath: string): FileSystemEntry {
    const name = fullPath.slice(fullPath.lastIndexOf('/') + 1)
    return {
        isFile: true, isDirectory: false, name, fullPath,
        file: (resolve: (file: File) => void) => resolve(file(name)),
    } as unknown as FileSystemEntry
}

function directoryEntry(fullPath: string, children: FileSystemEntry[]): FileSystemEntry {
    return {
        isFile: false, isDirectory: true, name: fullPath.slice(fullPath.lastIndexOf('/') + 1), fullPath,
        createReader: () => {
            // Return children in batches of two, like browsers return batches of 100.
            const batches = [children.slice(0, 2), children.slice(2), []]
            return { readEntries: (resolve: (entries: FileSystemEntry[]) => void) => resolve(batches.shift() ?? []) }
        },
    } as unknown as FileSystemEntry
}

const entry = (path: string, size = 1) => ({ path, size, accessToken: 'abcde', password: 'secret' })

test('dropped folders keep nested paths and empty directories', async () => {
    const selection = await selectionFromEntries([
        directoryEntry('/photos', [
            fileEntry('/photos/a.jpg'),
            fileEntry('/photos/.DS_Store'),
            directoryEntry('/photos/empty', [fileEntry('/photos/empty/Thumbs.db')]),
            directoryEntry('/photos/2024', [directoryEntry('/photos/2024/summer', [fileEntry('/photos/2024/summer/b.jpg')])]),
            fileEntry('/photos/c.jpg'),
        ]),
    ])
    expect(selection.files.map(({ path, file }) => [path, file.name])).toEqual([
        ['photos/a.jpg', 'a.jpg'],
        ['photos/2024/summer/b.jpg', 'b.jpg'],
        ['photos/c.jpg', 'c.jpg'],
    ])
    expect(selection.directories).toEqual(['photos', 'photos/empty', 'photos/2024', 'photos/2024/summer'])
    expect(isSingleFile(selection)).toBe(false)

    // A single dropped directory becomes the folder itself.
    const { name, selection: folder } = layoutFolder(selection)
    expect(name).toBe('photos')
    expect(folder.files.map(({ path }) => path)).toEqual(['a.jpg', '2024/summer/b.jpg', 'c.jpg'])
    expect(folder.directories).toEqual(['empty', '2024', '2024/summer'])
})

test('one loose file keeps the single-file upload, anything else becomes a folder', async () => {
    expect(isSingleFile(selectionFromFiles([file('a.txt')]))).toBe(true)
    expect(isSingleFile(selectionFromFiles([file('a.txt'), file('b.txt')]))).toBe(false)
    expect(isSingleFile(await selectionFromEntries([directoryEntry('/docs', [fileEntry('/docs/a.txt')])]))).toBe(false)

    // Loose files are grouped under a neutral name.
    const { name, selection } = layoutFolder(selectionFromFiles([file('a.txt'), file('b.txt')]))
    expect(name).toBe('2 items')
    expect(selection.files.map(({ path }) => path)).toEqual(['a.txt', 'b.txt'])
})

test('selected folders use folder-relative paths and skip system files', () => {
    const picked = file('b.txt')
    Object.defineProperty(picked, 'webkitRelativePath', { value: 'docs/notes/b.txt' })
    const system = file('.DS_Store')
    Object.defineProperty(system, 'webkitRelativePath', { value: 'docs/.DS_Store' })
    const { name, selection } = layoutFolder(selectionFromFiles([system, picked]))
    expect(name).toBe('docs')
    expect(selection.files).toEqual([{ path: 'notes/b.txt', file: picked }])
})

test('manifests are validated and cannot escape the folder', () => {
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer
    expect(parseManifest(encode({
        version: 1,
        directories: ['../empty/', '/'],
        files: [entry('./../../etc/passwd'), entry('a\\b.txt')],
    }))).toEqual({
        version: 1,
        directories: ['empty'],
        files: [entry('etc/passwd'), entry('a/b.txt')],
    })

    for (const invalid of [
        'not json',
        { version: 2, directories: [], files: [] },
        { version: 1, directories: [1], files: [] },
        { version: 1, directories: [], files: [entry('..')] },
        { version: 1, directories: [], files: [{ ...entry('a'), accessToken: '../files' }] },
        { version: 1, directories: [], files: [{ ...entry('a'), password: undefined }] },
    ]) {
        const data = typeof invalid === 'string' ? new TextEncoder().encode(invalid).buffer : encode(invalid)
        expect(() => parseManifest(data)).toThrow('Invalid folder manifest')
    }
})

test('directories list their direct children, including empty and implicit directories', () => {
    const manifest: FolderManifest = {
        version: 1,
        directories: ['empty', 'docs'],
        files: [entry('b.txt'), entry('a.txt'), entry('docs/notes/c.txt'), entry('docs/d.txt'), entry('docsx/e.txt')],
    }
    expect(listDirectory(manifest, '')).toEqual({
        directories: ['docs', 'docsx', 'empty'],
        files: [entry('a.txt'), entry('b.txt')],
    })
    expect(listDirectory(manifest, 'docs')).toEqual({ directories: ['notes'], files: [entry('docs/d.txt')] })
    expect(listDirectory(manifest, 'docs/notes')).toEqual({ directories: [], files: [entry('docs/notes/c.txt')] })
    expect(listDirectory(manifest, 'empty')).toEqual({ directories: [], files: [] })
})
