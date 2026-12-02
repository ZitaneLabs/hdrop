import { AesGcm, Base64, CHALLENGE_XOR_MASK, FILE_NAME_XOR_MASK, FILE_AAD, FILE_NAME_AAD, CHALLENGE_AAD, FOLDER_AAD, Pbkdf2, Sha256 } from "@/crypto"
import { ApiClient, FolderManifest, parseManifest } from './'

export type DownloadPhase = "validating" | "downloading" | "decrypting" | "done"
/** A file's contents, or a folder's manifest whose files download on demand. */
export type DownloadResult = { data: ArrayBuffer } | { folder: FolderManifest }

export type DownloadProgressHandler = (phase: DownloadPhase, progress: number) => void
export type DownloadCompleteHandler = (result: DownloadResult) => void
export type DownloadFileNameHandler = (fileName: string) => void
/** A file as the server stores it, with the key that decrypts it without the password or the server. */
export type EncryptedFile = { data: ArrayBuffer, key: CryptoKey, params: AesGcmParams }
export type DownloadFileParams = {
    accessToken: string
    password: string
    onProgressChange: DownloadProgressHandler
    onFileNameObtained: DownloadFileNameHandler
    onDownloadComplete: DownloadCompleteHandler
    /** Receives a file's ciphertext once it decrypted successfully. Not called for folder manifests. */
    onEncryptedFile?: (file: EncryptedFile) => void
}

export default class Downloader {
    static async downloadFile({ accessToken, password, onProgressChange, onFileNameObtained, onDownloadComplete, onEncryptedFile }: DownloadFileParams) {
        onProgressChange('validating', 0);

        // Solve challenge
        const { challenge, salt, iv } = await ApiClient.getChallenge(accessToken)
        const challengeBytes = Base64.decode(challenge)
        const saltBytes = Base64.decode(salt)
        const derivedKey = await Pbkdf2.deriveKey(password, saltBytes)
        const ivBytes = Base64.decode(iv)
        const aesBaseParams = AesGcm.restoreParams(ivBytes)
        const aesChallengeParams = AesGcm.xorParams(aesBaseParams, CHALLENGE_XOR_MASK)
        const aesFileNameParams = AesGcm.xorParams(aesBaseParams, FILE_NAME_XOR_MASK)
        const decryptedChallenge = await AesGcm.decrypt(challengeBytes, derivedKey.key, aesChallengeParams, CHALLENGE_AAD)
        const challengeHash = await Sha256.hash(new Uint8Array(decryptedChallenge))

        // Submit challenge
        const { file_name_data } = await ApiClient.submitChallenge(accessToken, challengeHash)

        // Decrypt file name
        const fileNameBytes = Base64.decode(file_name_data)
        const decryptedFileName = await AesGcm.decrypt(fileNameBytes, derivedKey.key, aesFileNameParams, FILE_NAME_AAD)
        const fileName = new TextDecoder().decode(new Uint8Array(decryptedFileName))
        onFileNameObtained(fileName)

        // Download file
        onProgressChange('downloading', 0);
        const fileBytes = await ApiClient.downloadFile(accessToken, challengeHash, progress => {
            onProgressChange('downloading', progress);
        })

        // Decrypt file, or the manifest if this is a folder.
        // Authentication lets exactly one domain succeed. Manifests are small, so trying it second is cheap.
        onProgressChange('decrypting', 1);
        let result: DownloadResult
        try {
            result = { data: await Downloader.decryptFile({ data: fileBytes, key: derivedKey.key, params: aesBaseParams }) }
        } catch (e) {
            const manifest = await AesGcm.decrypt(fileBytes, derivedKey.key, aesBaseParams, FOLDER_AAD).catch(() => { throw e })
            result = { folder: parseManifest(manifest) }
        }
        if ('data' in result) onEncryptedFile?.({ data: fileBytes, key: derivedKey.key, params: aesBaseParams })

        onDownloadComplete(result)
        onProgressChange('done', 1);
    }

    /** Decrypt a file downloaded earlier. */
    static async decryptFile({ data, key, params }: EncryptedFile): Promise<ArrayBuffer> {
        return await AesGcm.decrypt(data, key, params, FILE_AAD)
    }
}
