/** @jest-environment node */
import { ApiClient, Downloader, DownloadResult, FolderSelection, UploadFileData, Uploader, listDirectory } from './'
import { AesGcm, Base64, CHALLENGE_XOR_MASK, CryptoHelper, Sha256 } from '@/crypto'

afterEach(() => jest.restoreAllMocks())

test('uploads ciphertext only and downloads the original file with the correct password', async () => {
    const file = new File(['private file contents 🔒'], 'private filename 🔒.txt')
    const challenge = crypto.getRandomValues(new Uint8Array(32))
    jest.spyOn(CryptoHelper, 'generateChallenge').mockReturnValue(challenge)
    const upload = jest.spyOn(ApiClient, 'uploadFile').mockResolvedValue({ access_token: 'access', update_token: 'update' })
    const onUploadComplete = jest.fn()
    await Uploader.uploadFile(file, jest.fn(), onUploadComplete)

    const data = upload.mock.calls[0][0]
    const multipart = data.toMultipart()
    expect([...multipart.keys()].sort()).toEqual(['challenge_data', 'challenge_hash', 'file_data', 'file_name_data', 'iv', 'salt'])
    expect(await (multipart.get('file_data') as Blob).arrayBuffer()).toEqual(data.fileData)
    expect(multipart.get('file_name_data')).toBe(Base64.encode(new Uint8Array(data.fileNameData)))
    expect(multipart.get('challenge_data')).toBe(Base64.encode(new Uint8Array(data.challengeData)))
    expect(data.fileData.byteLength).toBe(file.size + 16)
    expect(data.fileNameData.byteLength).toBe(new TextEncoder().encode(file.name).byteLength + 16)
    expect(data.challengeData.byteLength).toBe(challenge.byteLength + 16)
    expect(data.challengeHash).toBe(await Sha256.hash(challenge))

    const getChallenge = jest.spyOn(ApiClient, 'getChallenge').mockResolvedValue({
        iv: multipart.get('iv') as string,
        salt: multipart.get('salt') as string,
        challenge: multipart.get('challenge_data') as string,
    })
    const submit = jest.spyOn(ApiClient, 'submitChallenge').mockResolvedValue({ file_name_data: multipart.get('file_name_data') as string })
    const download = jest.spyOn(ApiClient, 'downloadFile').mockResolvedValue(data.fileData)
    const onFileNameObtained = jest.fn()
    const onDownloadComplete = jest.fn()
    const params = {
        accessToken: 'access',
        password: onUploadComplete.mock.calls[0][0].password,
        onProgressChange: jest.fn(),
        onFileNameObtained,
        onDownloadComplete,
    }
    await Downloader.downloadFile(params)
    expect(submit).toHaveBeenCalledWith('access', data.challengeHash)
    expect(download).toHaveBeenCalledWith('access', data.challengeHash, expect.any(Function))
    expect(onFileNameObtained).toHaveBeenCalledWith(file.name)
    expect(onDownloadComplete).toHaveBeenCalledWith({ data: await file.arrayBuffer() })

    submit.mockClear()
    onDownloadComplete.mockClear()
    await expect(Downloader.downloadFile({ ...params, password: 'wrong password' })).rejects.toMatchObject({ name: 'OperationError' })
    expect(submit).not.toHaveBeenCalled()
    expect(onDownloadComplete).not.toHaveBeenCalled()

    // A malicious server substitutes file ciphertext and adjusts metadata so the
    // challenge uses the original file IV. Only the AAD now prevents decryption.
    getChallenge.mockResolvedValue({
        iv: Base64.encode(AesGcm.xorIv(data.iv, CHALLENGE_XOR_MASK)),
        salt: Base64.encode(data.salt),
        challenge: Base64.encode(new Uint8Array(data.fileData)),
    })
    await expect(Downloader.downloadFile(params)).rejects.toMatchObject({ name: 'OperationError' })
    expect(submit).not.toHaveBeenCalled()
    expect(onDownloadComplete).not.toHaveBeenCalled()
})

/** A fake API that stores uploads and serves them back by access token. */
function fakeApi(failingUpload?: number) {
    const uploads = new Map<string, UploadFileData>()
    let count = 0
    const upload = jest.spyOn(ApiClient, 'uploadFile').mockImplementation(async (data, onProgressChange) => {
        if (count++ === failingUpload) throw new Error('Upload failed')
        onProgressChange?.(1)
        const token = (0xa0000 + uploads.size).toString(16)
        uploads.set(token, data)
        return { access_token: token, update_token: `update-${token}` }
    })
    const field = (token: string, name: string) => uploads.get(token)!.toMultipart().get(name) as string
    jest.spyOn(ApiClient, 'getChallenge').mockImplementation(async token => ({
        iv: field(token, 'iv'), salt: field(token, 'salt'), challenge: field(token, 'challenge_data'),
    }))
    jest.spyOn(ApiClient, 'submitChallenge').mockImplementation(async token => ({ file_name_data: field(token, 'file_name_data') }))
    const download = jest.spyOn(ApiClient, 'downloadFile').mockImplementation(async token => uploads.get(token)!.fileData)
    return { uploads, upload, download }
}

async function download(accessToken: string, password: string) {
    let fileName = ''
    let result: DownloadResult | undefined
    await Downloader.downloadFile({
        accessToken, password, onProgressChange: jest.fn(),
        onFileNameObtained: name => { fileName = name },
        onDownloadComplete: value => { result = value },
    })
    return { fileName, result: result! }
}

const folder: FolderSelection = {
    files: [
        { path: 'holiday-photos/secret-notes.txt', file: new File(['alpha'], 'secret-notes.txt') },
        { path: 'holiday-photos/summer/beach.txt', file: new File(['beta'], 'beach.txt') },
    ],
    directories: ['holiday-photos', 'holiday-photos/summer', 'holiday-photos/empty'],
}

test('shares a folder as an encrypted manifest and downloads its files only on demand', async () => {
    const api = fakeApi()
    const onProgressChange = jest.fn()
    const onUploadComplete = jest.fn()
    await Uploader.uploadFolder(folder, onProgressChange, onUploadComplete)

    // Files upload first as pending, then the manifest claims them by their update tokens.
    const [first, second, manifestUpload] = api.upload.mock.calls.map(([data]) => data.toMultipart())
    expect(first.get('pending')).toBe('true')
    expect(second.get('pending')).toBe('true')
    expect(manifestUpload.get('pending')).toBeNull()
    expect(JSON.parse(manifestUpload.get('members') as string)).toEqual([
        { access_token: 'a0000', update_token: 'update-a0000' },
        { access_token: 'a0001', update_token: 'update-a0001' },
    ])
    expect(onUploadComplete).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'a0002', updateToken: 'update-a0002' }))
    const progress = onProgressChange.mock.calls.filter(([phase]) => phase === 'uploading').map(([, value]) => value)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress.at(-1)).toBe(1)
    expect(onProgressChange).toHaveBeenLastCalledWith('done', 0)

    // The server never sees names, paths or keys.
    for (const data of api.uploads.values()) {
        const fields = [...data.toMultipart().entries()].filter(([, value]) => typeof value === 'string').map(([, value]) => value)
        const sent = [...fields, new TextDecoder('latin1').decode(data.fileData)].join()
        for (const secret of ['holiday', 'secret-notes', 'beach', 'summer', onUploadComplete.mock.calls[0][0].password]) {
            expect(sent).not.toContain(secret)
        }
    }

    // Opening the folder downloads the manifest alone.
    const { fileName, result } = await download('a0002', onUploadComplete.mock.calls[0][0].password)
    expect(fileName).toBe('holiday-photos')
    if (!('folder' in result)) throw new Error('Expected a folder')
    expect(api.download.mock.calls.map(([token]) => token)).toEqual(['a0002'])
    expect(listDirectory(result.folder, '')).toEqual({
        directories: ['empty', 'summer'],
        files: [expect.objectContaining({ path: 'secret-notes.txt', size: 5 })],
    })
    expect(listDirectory(result.folder, 'empty')).toEqual({ directories: [], files: [] })

    // A file downloads and decrypts on its own when requested.
    const [beach] = listDirectory(result.folder, 'summer').files
    const opened = await download(beach.accessToken, beach.password)
    expect(opened.fileName).toBe('beach.txt')
    expect(opened.result).toEqual({ data: await folder.files[1].file.arrayBuffer() })
    expect(api.download.mock.calls.map(([token]) => token)).toEqual(['a0002', beach.accessToken])
})

test('a failed folder upload removes uploaded files and never uploads the manifest', async () => {
    const api = fakeApi(1)
    const remove = jest.spyOn(ApiClient, 'deleteFile').mockResolvedValue()
    const onUploadComplete = jest.fn()
    const files = [...folder.files, { path: 'holiday-photos/c.txt', file: new File(['gamma'], 'c.txt') }]
    await expect(Uploader.uploadFolder({ ...folder, files }, jest.fn(), onUploadComplete)).rejects.toThrow('Upload failed')

    expect(api.upload.mock.calls.every(([data]) => data.folder.pending)).toBe(true)
    expect(remove.mock.calls.sort()).toEqual([['a0000', 'update-a0000'], ['a0001', 'update-a0001']])
    expect(onUploadComplete).not.toHaveBeenCalled()
})

