import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CDPSession, Locator, expect, test } from '@playwright/test'

test('serves pages, token URLs and cached assets without redirecting unknown paths', async ({ request }) => {
    const isStatic = (process.env.FRONTEND_RUNTIME || 'static') === 'static'
    const shell = await (await request.get('/download')).text()
    expect((await request.get('/favicon.ico')).status()).toBe(200)
    for (const path of ['/', '/privacy', '/download', '/abcde', '/abcde/', `/${'a'.repeat(64)}`, `/${'a'.repeat(64)}/`]) {
        const response = await request.get(path, { maxRedirects: 0 })
        expect(response.status()).toBe(200)
        expect(response.headers()['content-type']).toContain('text/html')
        if (isStatic) {
            expect(response.headers()['cache-control']).toBe('no-cache')
            if (/^\/[0-9a-f]{5,64}\/?$/.test(path)) expect(await response.text()).toBe(shell)
        }
    }
    for (const path of [
        '/abcd', `/${'a'.repeat(65)}`, '/abcde/nested', '/missing.js', '/_next/static/missing.js',
        '/not-a-page/', '/status', '/v1/files', '/%5Credirect.invalid/', '/%2F%5Credirect.invalid/',
    ]) {
        const response = await request.get(path, { maxRedirects: 0 })
        expect(response.status()).toBe(404)
        expect(response.headers().location).toBeUndefined()
        if (isStatic) expect(response.headers()['cache-control']).toBe('no-cache')
    }
    const home = await request.get('/')
    const asset = (await home.text()).match(/\/_next\/static\/[^" ]+\.js/)?.[0]
    expect(asset).toBeDefined()
    const response = await request.get(asset!)
    expect(response.status()).toBe(200)
    expect(response.headers()['cache-control']).toBe('public, max-age=31536000, immutable')

    if (isStatic) {
        for (const path of ['/privacy', '/download']) {
            const response = await request.get(`${path}/?source=slash-test`, { maxRedirects: 0 })
            expect(response.status()).toBe(301)
            expect(response.headers().location).toBe(`${path}?source=slash-test`)
            expect((await request.get(`${path}/`)).status()).toBe(200)
        }
        const compressed = await request.get('/', { headers: { 'Accept-Encoding': 'gzip' } })
        expect(compressed.headers()['content-encoding']).toBe('gzip')
        expect(compressed.headers().vary).toContain('Accept-Encoding')
    }
})

test('page-edge file drops and token URLs preserve encryption, navigation and browser-only passwords', async ({ page, baseURL }) => {
    const token = 'abcde'
    const fileName = 'private-test.txt'
    const contents = 'Private browser-encrypted file contents.'
    let uploaded: FormData | undefined
    let uploadRequests = 0
    let challengeRequests = 0
    const requests: string[] = []
    const errors: string[] = []
    page.on('request', request => requests.push(`${request.url()}\n${request.postData() || ''}\n${JSON.stringify(request.headers())}`))
    page.on('pageerror', error => errors.push(error.message))

    // Return the uploaded ciphertext so successful decryption checks the URL password.
    await page.route('**/v1/**', async route => {
        const request = route.request()
        expect(new URL(request.url()).origin).toBe(new URL(baseURL!).origin)
        const path = new URL(request.url()).pathname
        if (path === '/v1/files' && request.method() === 'POST') {
            uploadRequests++
            uploaded = await new Response(new Uint8Array(request.postDataBuffer()!), {
                headers: { 'Content-Type': request.headers()['content-type'] },
            }).formData()
            await route.fulfill({ json: { access_token: token, update_token: '12345678' } })
        } else if (path === `/v1/files/${token}/challenge`) {
            if (request.method() === 'GET') {
                challengeRequests++
                await route.fulfill({ json: {
                    iv: uploaded!.get('iv'),
                    salt: uploaded!.get('salt'),
                    challenge: uploaded!.get('challenge_data'),
                } })
            } else {
                expect(request.postDataJSON()).toEqual({ challenge: uploaded!.get('challenge_hash') })
                await route.fulfill({ json: { file_name_data: uploaded!.get('file_name_data') } })
            }
        } else if (path === `/v1/files/${token}` && request.method() === 'GET') {
            expect(request.headers().authorization).toBe(`Bearer ${uploaded!.get('challenge_hash')}`)
            await route.fulfill({
                contentType: 'application/octet-stream',
                body: Buffer.from(await (uploaded!.get('file_data') as File).arrayBuffer()),
            })
        } else {
            throw new Error(`Unexpected API request: ${request.method()} ${path}`)
        }
    })

    await page.goto('/')
    await page.locator('header').drop({
        files: { name: fileName, mimeType: 'text/plain', buffer: Buffer.from(contents) },
    }, { position: { x: 5, y: 5 } })
    await page.getByText('Copy Password', { exact: true }).click()
    const password = await page.evaluate(() => navigator.clipboard.readText())
    await page.getByText('Copy Link only', { exact: true }).click()
    const link = await page.evaluate(() => navigator.clipboard.readText())
    expect(link).toBe(`${baseURL}/${token}`)

    await page.goto(`/download#${password}`)
    await expect(page.getByText('Invalid download link.', { exact: true })).toBeVisible()
    expect(challengeRequests).toBe(0)

    await page.goto(`${link}#${password}`)
    await expect(page.locator('textarea[readonly]')).toHaveValue(contents)
    expect(challengeRequests).toBe(1)
    await expect(page.getByRole('link', { name: 'Download file' })).toHaveAttribute('download', fileName)
    expect(page.url()).toBe(`${link}#${password}`)
    await page.reload()
    await expect(page.locator('textarea[readonly]')).toHaveValue(contents)

    await page.getByRole('link', { name: 'Privacy', exact: true }).click()
    await expect(page).toHaveURL(`${baseURL}/privacy`)
    await expect(page.getByRole('heading', { name: 'Open Source' })).toBeVisible()
    await page.goBack()
    await expect(page.locator('textarea[readonly]')).toHaveValue(contents)
    await page.getByRole('link', { name: 'Upload', exact: true }).click()
    await expect(page.locator('input[type=file][multiple]')).toBeAttached()

    // A link without a fragment waits for a manually entered password.
    const challengeCount = challengeRequests
    await page.goto(`${link}/`)
    await expect(page.getByPlaceholder('Password')).toBeVisible()
    expect(challengeRequests).toBe(challengeCount)
    await page.getByPlaceholder('Password').fill(password)
    await page.getByPlaceholder('Password').press('Enter')
    await expect(page.locator('textarea[readonly]')).toHaveValue(contents)
    expect(challengeRequests).toBe(challengeCount + 1)
    expect(page.url()).toBe(`${link}/`)

    for (const request of requests) {
        expect(request).not.toContain(password)
        expect(request).not.toContain(encodeURIComponent(password))
    }
    expect(errors).toEqual([])
    expect(uploadRequests).toBe(1)
})

test('an active upload ignores another drop and a failed upload can be retried with the file picker', async ({ page }) => {
    const file = { name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('retry') }
    const firstUpload = Promise.withResolvers<void>()
    let uploads = 0
    await page.route('**/v1/files*', async route => {
        if (++uploads === 1) {
            await firstUpload.promise
            await route.fulfill({ status: 503, json: { reason: 'Upload temporarily unavailable' } })
        } else {
            await route.fulfill({ json: { access_token: 'abcde', update_token: '12345678' } })
        }
    })

    await page.goto('/')
    const picker = page.getByRole('button', { name: /click here to select files/i })
    await picker.drop({ files: file })
    await expect.poll(() => uploads).toBe(1)
    await page.locator('header').drop({ files: file })
    firstUpload.resolve()
    await expect(page.getByText('Upload temporarily unavailable')).toBeVisible()

    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()])
    await chooser.setFiles(file)
    await page.getByText('Copy Password', { exact: true }).click({ trial: true })
    expect(uploads).toBe(2)
})

test('text and system files are ignored and dropped folders upload on both drop targets', async ({ page, context }) => {
    let uploads = 0
    await page.route('**/v1/files*', route => {
        uploads++
        return route.abort()
    })
    const chromium = await context.newCDPSession(page)
    for (const target of ['header', 'button']) {
        await page.goto('/')
        const picker = page.getByRole('button', { name: /click here to select files/i })
        const zone = target === 'header' ? page.locator('header') : picker
        await zone.drop({ data: { 'text/plain': 'just text' } })
        await zone.drop({ files: { name: '.DS_Store', mimeType: 'application/octet-stream', buffer: Buffer.from('metadata') } })
        await picker.click({ trial: true })
        expect(uploads).toBe(0)

        await dropDirectory(chromium, zone, __dirname)
        await expect.poll(() => uploads).toBeGreaterThan(0)
        await expect(page.getByText('Network Error')).toBeVisible()
        await picker.click({ trial: true })
        uploads = 0
    }
})

test('folders upload encrypted, list without downloading and reopen files from the encrypted disk cache', async ({ page, context }, testInfo) => {
    const folder = testInfo.outputPath('project')
    const contents = { 'readme.txt': 'Read me first.', 'docs/notes.txt': 'Private folder notes.' }
    for (const [path, text] of Object.entries(contents)) {
        await mkdir(dirname(join(folder, path)), { recursive: true })
        await writeFile(join(folder, path), text)
    }
    await mkdir(join(folder, 'empty'))
    await writeFile(join(folder, '.DS_Store'), 'metadata')

    const uploads = new Map<string, FormData>()
    const downloads: string[] = []
    const requests: string[] = []
    await page.route('**/v1/**', async route => {
        const request = route.request()
        requests.push(`${request.url()}\n${request.postData() || ''}\n${JSON.stringify(request.headers())}`)
        const [, token, action] = new URL(request.url()).pathname.match(/^\/v1\/files(?:\/([0-9a-f]+))?(?:\/(\w+))?$/)!
        const upload = uploads.get(token)
        if (token === undefined && request.method() === 'POST') {
            const accessToken = String(uploads.size).padStart(5, 'a')
            uploads.set(accessToken, await new Response(new Uint8Array(request.postDataBuffer()!), {
                headers: { 'Content-Type': request.headers()['content-type'] },
            }).formData())
            await route.fulfill({ json: { access_token: accessToken, update_token: '12345678' } })
        } else if (action === 'challenge' && request.method() === 'GET') {
            await route.fulfill({ json: { iv: upload!.get('iv'), salt: upload!.get('salt'), challenge: upload!.get('challenge_data') } })
        } else if (action === 'challenge') {
            await route.fulfill({ json: { file_name_data: upload!.get('file_name_data') } })
        } else if (action === undefined && request.method() === 'GET') {
            expect(request.headers().authorization).toBe(`Bearer ${upload!.get('challenge_hash')}`)
            downloads.push(token)
            await route.fulfill({ contentType: 'application/octet-stream', body: await ciphertext(upload!) })
        } else {
            throw new Error(`Unexpected API request: ${request.method()} ${request.url()}`)
        }
    })

    await page.goto('/')
    await dropDirectory(await context.newCDPSession(page), page.locator('header'), folder)
    await page.getByText('Copy Password', { exact: true }).click()
    const password = await page.evaluate(() => navigator.clipboard.readText())
    await page.getByText('Copy Link only', { exact: true }).click()
    const link = await page.evaluate(() => navigator.clipboard.readText())

    // Members upload first, then the manifest that the link points to. System files are skipped.
    expect(uploads.size).toBe(3)
    const manifest = new URL(link).pathname.slice(1)
    const members = [...uploads.keys()].filter(token => token !== manifest)
    expect(JSON.parse(uploads.get(manifest)!.get('members') as string).map(({ access_token }: { access_token: string }) => access_token).sort())
        .toEqual(members)

    await page.goto(`${link}#${password}`)
    const listed = page.getByRole('listitem')
    await expect(listed).toHaveText(['docs', 'empty', /^readme\.txt/])
    expect(downloads).toEqual([manifest])
    await page.getByRole('button', { name: 'empty' }).click()
    await expect(listed).toHaveText(['This folder is empty.'])
    await page.getByRole('button', { name: 'project' }).click()

    const open = async (path: string) => {
        const directories = path.split('/').slice(0, -1)
        for (const directory of directories) await page.getByRole('button', { name: directory }).click()
        await page.getByRole('button', { name: new RegExp(`^${path.split('/').pop()}`) }).click()
        await expect(page.locator('textarea[readonly]')).toHaveValue(contents[path as keyof typeof contents])
        await page.getByText('Back to folder').click()
        // The folder's own breadcrumb is disabled while it is the current location.
        if (directories.length > 0) await page.getByRole('button', { name: 'project' }).click()
    }
    await open('readme.txt')
    await open('docs/notes.txt')
    await open('readme.txt')
    await open('docs/notes.txt')
    expect(downloads.length).toBe(3)
    expect(downloads.slice(1).sort()).toEqual(members)

    // The disk cache holds the ciphertext the server has, never the decrypted files.
    const cached = await page.evaluate(readCache)
    expect(cached.map(({ token }) => token).sort()).toEqual(members)
    for (const { token, bytes } of cached) {
        expect(bytes).toEqual([...new Uint8Array(await ciphertext(uploads.get(token)!))])
        for (const text of Object.values(contents)) expect(Buffer.from(bytes).toString()).not.toContain(text)
    }

    // Leaving the folder removes the cache.
    await page.getByRole('link', { name: 'Upload', exact: true }).click()
    await expect.poll(() => page.evaluate(readCache)).toEqual([])

    // Records of pages that closed without removing them are removed by the next folder that opens.
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('hdrop-cache')
        request.onsuccess = () => {
            const transaction = request.result.transaction('files', 'readwrite')
            transaction.objectStore('files').put(new Blob(['left over']), ['crashed-page', 'aaaa1'])
            transaction.oncomplete = () => resolve(request.result.close())
            transaction.onerror = () => reject(transaction.error)
        }
    }))
    expect((await page.evaluate(readCache)).length).toBe(1)
    await page.goto(`${link}#${password}`)
    await expect(listed).toHaveText(['docs', 'empty', /^readme\.txt/])
    await expect.poll(() => page.evaluate(readCache)).toEqual([])

    for (const request of requests) {
        expect(request).not.toContain(password)
        for (const name of ['readme.txt', 'notes.txt', 'docs', 'project']) expect(request).not.toContain(name)
    }
})

/** Drag a local directory onto an element. Chromium exposes it as a real directory entry. */
async function dropDirectory(chromium: CDPSession, target: Locator, path: string) {
    const bounds = (await target.boundingBox())!
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await chromium.send('Input.dispatchDragEvent', {
            type, x: bounds.x + 5, y: bounds.y + 5,
            data: { items: [], files: [path], dragOperationsMask: 1 },
        })
    }
}

async function ciphertext(upload: FormData): Promise<Buffer> {
    return Buffer.from(await (upload.get('file_data') as File).arrayBuffer())
}

/** Every record of the folder file cache, in the page. */
function readCache(): Promise<{ token: string, bytes: number[] }[]> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('hdrop-cache')
        request.onerror = () => reject(request.error)
        request.onsuccess = async () => {
            const database = request.result
            if (!database.objectStoreNames.contains('files')) return resolve([])
            const store = database.transaction('files', 'readonly').objectStore('files')
            const keys = await new Promise<IDBValidKey[]>(done => { const all = store.getAllKeys(); all.onsuccess = () => done(all.result) })
            const values = await new Promise<Blob[]>(done => {
                const all = database.transaction('files', 'readonly').objectStore('files').getAll()
                all.onsuccess = () => done(all.result)
            })
            database.close()
            resolve(await Promise.all(values.map(async (blob, i) => ({
                token: (keys[i] as string[])[1],
                bytes: [...new Uint8Array(await blob.arrayBuffer())],
            }))))
        }
    })
}
