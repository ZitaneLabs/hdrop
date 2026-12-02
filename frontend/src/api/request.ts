import { Base64 } from "@/crypto"

/** A previously uploaded file to add to a folder, proven to be owned by its update token. */
export type FolderMember = {
    access_token: string
    update_token: string
}

export type FolderFields = {
    /** The file will be added to a folder and expires soon unless it is. */
    pending?: boolean
    /** Files to add to the folder whose manifest this is. */
    members?: FolderMember[]
}

export class UploadFileData {
    constructor(
        public readonly iv: Uint8Array,
        public readonly salt: Uint8Array,
        public readonly fileData: ArrayBuffer,
        public readonly fileNameData: ArrayBuffer,
        public readonly challengeData: ArrayBuffer,
        public readonly challengeHash: string,
        public readonly folder: FolderFields = {},
    ) {}

    toMultipart(): FormData {
        const iv = Base64.encode(this.iv)
        const salt = Base64.encode(this.salt)
        const fileData = new Blob([this.fileData])
        const fileNameData = Base64.encode(new Uint8Array(this.fileNameData))
        const rawChallengeData = new Uint8Array(this.challengeData)
        const challengeData = Base64.encode(rawChallengeData)

        const formData = new FormData()
        formData.set('iv', iv)
        formData.set('salt', salt)
        formData.set('file_data', fileData)
        formData.set('file_name_data', fileNameData)
        formData.set('challenge_data', challengeData)
        formData.set('challenge_hash', this.challengeHash)
        if (this.folder.pending) formData.set('pending', 'true')
        if (this.folder.members) formData.set('members', JSON.stringify(this.folder.members))
        return formData
    }
}
