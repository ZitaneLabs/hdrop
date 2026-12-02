import { AesGcm, CryptoHelper, CHALLENGE_XOR_MASK, FILE_NAME_XOR_MASK, FILE_AAD, FILE_NAME_AAD, CHALLENGE_AAD, FOLDER_AAD, Pbkdf2, Sha256 } from "@/crypto"
import { ApiClient, FolderFields, FolderFile, FolderManifest, FolderSelection, UploadFileData, layoutFolder } from "./"

export type UploadPhase = "encrypting" | "uploading" | "done"
export type UploadResult = {
    accessToken: string
    updateToken: string
    password: string
}

export type UploadProgressHandler = (phase: UploadPhase, progress: number) => void
export type UploadCompleteHandler = (result: UploadResult) => void

/** Folder files encrypted and uploaded at once. Each derives its own key. */
const FOLDER_UPLOAD_CONCURRENCY = 4

export default class Uploader {
    static async uploadFile(file: File, onProgressChange: UploadProgressHandler, onUploadComplete: UploadCompleteHandler) {
        const result = await this.upload(file, onProgressChange)
        onUploadComplete(result)
        onProgressChange('done', 0);
    }

    /**
     * Upload every file of a folder on its own, then the encrypted manifest that lists them.
     * The server attaches the files to the manifest, which is shared like a single file.
     */
    static async uploadFolder(folder: FolderSelection, onProgressChange: UploadProgressHandler, onUploadComplete: UploadCompleteHandler) {
        const { name, selection } = layoutFolder(folder)
        const weights = selection.files.map(({ file }) => Math.max(file.size, 1))
        const total = weights.reduce((sum, weight) => sum + weight, 0)
        const loaded = weights.map(() => 0)
        let loadedTotal = 0
        const uploaded: UploadResult[] = []
        onProgressChange('encrypting', 0)

        try {
            const files: FolderFile[] = new Array(selection.files.length)
            let next = 0
            let failure: { error: unknown } | null = null
            const worker = async () => {
                for (let i = next++; i < selection.files.length && failure === null; i = next++) {
                    const { path, file } = selection.files[i]
                    try {
                        const result = await this.upload(file, (phase, progress) => {
                            if (phase !== 'uploading') return
                            loadedTotal += progress * weights[i] - loaded[i]
                            loaded[i] = progress * weights[i]
                            onProgressChange('uploading', loadedTotal / total)
                        }, { pending: true })
                        uploaded.push(result)
                        files[i] = { path, size: file.size, accessToken: result.accessToken, password: result.password }
                    } catch (error) {
                        failure ??= { error }
                    }
                }
            }
            // Let running uploads settle, so cleanup sees every uploaded file.
            await Promise.all(Array.from({ length: FOLDER_UPLOAD_CONCURRENCY }, worker))
            if (failure !== null) throw (failure as { error: unknown }).error

            const manifest: FolderManifest = { version: 1, directories: selection.directories, files }
            const result = await this.upload(new File([JSON.stringify(manifest)], name), (phase, progress) => {
                if (phase === 'uploading' && uploaded.length === 0) onProgressChange(phase, progress)
            }, {
                members: uploaded.map(({ accessToken, updateToken }) => ({ access_token: accessToken, update_token: updateToken })),
            }, FOLDER_AAD)
            onUploadComplete(result)
            onProgressChange('done', 0)
        } catch (e) {
            // Remove what was uploaded. The server expires anything left behind soon.
            await Promise.allSettled(uploaded.map(({ accessToken, updateToken }) => ApiClient.deleteFile(accessToken, updateToken)))
            throw e
        }
    }

    private static async upload(file: File, onProgressChange: UploadProgressHandler, folder: FolderFields = {}, contentAad: BufferSource = FILE_AAD): Promise<UploadResult> {
        onProgressChange('encrypting', 0);

        // Derive a secure random key using PBKDF2
        const passwordString = CryptoHelper.generatePassword()
        const derivedKey = await Pbkdf2.deriveKey(passwordString)

        // Generate encryption params
        const aesBaseParams = AesGcm.generateParams()
        const aesChallengeParams = AesGcm.xorParams(aesBaseParams, CHALLENGE_XOR_MASK)
        const aesFileNameParams = AesGcm.xorParams(aesBaseParams, FILE_NAME_XOR_MASK)

        // Generate a challenge
        const challenge = CryptoHelper.generateChallenge()
        const encryptedChallenge = await AesGcm.encrypt(challenge, derivedKey.key, aesChallengeParams, CHALLENGE_AAD)
        const challengeHash = await Sha256.hash(challenge)

        // Encrypt the file
        const fileBuffer = await file.arrayBuffer()
        const encryptedFile = await AesGcm.encrypt(fileBuffer, derivedKey.key, aesBaseParams, contentAad)

        // Encrypt the file name
        const fileNameBuffer = new TextEncoder().encode(file.name)
        const encryptedFileName = await AesGcm.encrypt(fileNameBuffer, derivedKey.key, aesFileNameParams, FILE_NAME_AAD)

        // Create a new UploadFileData object
        const data = new UploadFileData(
            aesBaseParams.iv as Uint8Array,
            derivedKey.salt,
            encryptedFile,
            encryptedFileName,
            encryptedChallenge,
            challengeHash,
            folder,
        )

        // Upload file
        onProgressChange('uploading', 0);
        const resp = await ApiClient.uploadFile(data, progress => {
            onProgressChange('uploading', progress);
        })

        return {
            accessToken: resp.access_token,
            updateToken: resp.update_token,
            password: passwordString,
        }
    }
}
