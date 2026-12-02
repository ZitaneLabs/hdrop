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

test('browses a folder without downloading files until one is opened', async () => {
    Object.defineProperties(URL, {
        createObjectURL: { configurable: true, value: () => 'blob:notes' },
        revokeObjectURL: { configurable: true, value: () => {} },
    })
    const downloadFile = jest.spyOn(Downloader, 'downloadFile').mockImplementation(async ({ onProgressChange, onDownloadComplete }) => {
        onProgressChange('done', 1)
        onDownloadComplete({ data: new TextEncoder().encode('my notes').buffer })
    })
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => root.render(<FolderBrowser name="project" manifest={manifest} />))

    const buttons = () => [...container.querySelectorAll('button')]
    const click = (text: string) => act(() => buttons().find(button => button.textContent?.includes(text))!.click())
    const listed = () => [...container.querySelectorAll('li')].map(item => item.textContent)
    const breadcrumbs = () => [...container.querySelectorAll('nav button')].map(button => button.textContent)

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
    expect(container.querySelector('textarea')?.value).toBe('my notes')
    expect(container.querySelector('a[download]')?.getAttribute('download')).toBe('notes.txt')

    await click('Back to folder')
    expect(listed()).toEqual(['notes.txt5 B'])
    expect(breadcrumbs()).toEqual(['project', 'docs'])
    await act(() => root.unmount())
})
