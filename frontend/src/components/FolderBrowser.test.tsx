import { TextDecoder, TextEncoder } from 'node:util'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { FolderManifest } from '@/api'

jest.mock('mime/lite', () => ({
    __esModule: true,
    default: { getType: () => 'text/plain' },
}))

// jsdom lacks the encoders that crypto constants and text previews need, so load the modules after providing them.
Object.assign(globalThis, { TextDecoder, TextEncoder, IS_REACT_ACT_ENVIRONMENT: true })
const { Downloader } = jest.requireActual('@/api') as typeof import('@/api')
const FolderBrowser = (jest.requireActual('./FolderBrowser') as typeof import('./FolderBrowser')).default

const manifest: FolderManifest = {
    version: 1,
    directories: ['empty', 'docs'],
    files: [
        { path: 'readme.txt', size: 1200, accessToken: 'aaaaa', password: 'readme password' },
        { path: 'docs/notes.txt', size: 5, accessToken: 'bbbbb', password: 'notes password' },
    ],
}

type DownloadParams = Parameters<typeof Downloader.downloadFile>[0]

beforeAll(() => {
    Object.defineProperties(URL, {
        createObjectURL: { configurable: true, value: () => 'blob:file' },
        revokeObjectURL: { configurable: true, value: () => {} },
    })
})

afterEach(() => jest.restoreAllMocks())

/** Render the browser and return helpers that drive it like a user. */
async function renderBrowser(folder: FolderManifest = manifest) {
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => root.render(<FolderBrowser name="project" manifest={folder} />))

    const buttons = () => [...container.querySelectorAll('button')]
    return {
        container,
        click: (text: string) => act(async () => buttons().find(button => button.textContent?.includes(text))!.click()),
        listed: () => [...container.querySelectorAll('li')].map(item => item.textContent),
        breadcrumbs: () => [...container.querySelectorAll('nav button')].map(button => button.textContent),
        preview: () => container.querySelector('textarea')?.value,
        unmount: () => act(() => root.unmount()),
    }
}

/** Downloads that complete only when the test says so. */
function controlledDownloads() {
    const pending = new Map<string, DownloadParams>()
    const downloadFile = jest.spyOn(Downloader, 'downloadFile').mockImplementation(async params => {
        params.onProgressChange('downloading', 0.5)
        pending.set(params.accessToken, params)
    })
    const finish = (accessToken: string, text: string) => act(async () => {
        const { onDownloadComplete, onProgressChange } = pending.get(accessToken)!
        onDownloadComplete({ data: new TextEncoder().encode(text).buffer })
        onProgressChange('done', 1)
    })
    return { downloadFile, finish }
}

test('browses a folder without downloading files until one is opened', async () => {
    const downloadFile = jest.spyOn(Downloader, 'downloadFile').mockImplementation(async ({ onProgressChange, onDownloadComplete }) => {
        onProgressChange('done', 1)
        onDownloadComplete({ data: new TextEncoder().encode('my notes').buffer })
    })
    const { container, click, listed, breadcrumbs, preview, unmount } = await renderBrowser()

    expect(listed()).toEqual(['docs', 'empty', 'readme.txt1.2 KB'])
    expect(breadcrumbs()).toEqual(['project'])

    await click('empty')
    expect(listed()).toEqual(['This folder is empty.'])
    expect(breadcrumbs()).toEqual(['project', 'empty'])

    await click('project')
    await click('docs')
    expect(listed()).toEqual(['notes.txt5 B'])
    expect(downloadFile).not.toHaveBeenCalled()

    // Opening a file downloads only that file, with its own token and password.
    await click('notes.txt')
    expect(downloadFile).toHaveBeenCalledTimes(1)
    expect(downloadFile).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'bbbbb', password: 'notes password' }))
    expect(preview()).toBe('my notes')
    expect(container.querySelector('a[download]')?.getAttribute('download')).toBe('notes.txt')

    await click('Back to folder')
    expect(listed()).toEqual(['notes.txt5 B'])
    expect(breadcrumbs()).toEqual(['project', 'docs'])
    await unmount()
})

test('downloads continue when the file is left and never replace the file on screen', async () => {
    const { downloadFile, finish } = controlledDownloads()
    const { container, click, preview, unmount } = await renderBrowser()

    // Returning to a file that is still downloading joins its download.
    await click('readme.txt')
    expect(container.textContent).toContain('Downloading... 50%')
    await click('Back to folder')
    await click('readme.txt')
    expect(container.textContent).toContain('Downloading... 50%')
    expect(downloadFile).toHaveBeenCalledTimes(1)

    // Leave readme.txt while it downloads, and open notes.txt meanwhile.
    await click('Back to folder')
    await click('docs')
    await click('notes.txt')
    await finish('bbbbb', 'my notes')
    expect(preview()).toBe('my notes')

    // The abandoned download completes in the background without taking over.
    await finish('aaaaa', 'read me')
    expect(preview()).toBe('my notes')
    expect(downloadFile).toHaveBeenCalledTimes(2)
    await unmount()
})

test('failed downloads are retried when the file is opened again', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const downloadFile = jest.spyOn(Downloader, 'downloadFile')
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockImplementation(async ({ onDownloadComplete }) => onDownloadComplete({ data: new TextEncoder().encode('read me').buffer }))
    const { click, listed, preview, unmount } = await renderBrowser()

    await click('readme.txt')
    expect(listed()).toEqual(['docs', 'empty', 'readme.txt1.2 KB'])
    await click('readme.txt')
    expect(preview()).toBe('read me')
    expect(downloadFile).toHaveBeenCalledTimes(2)
    await unmount()
})
