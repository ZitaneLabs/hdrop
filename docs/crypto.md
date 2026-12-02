# Encryption and cryptography

The sender's browser encrypts each file. The recipient's browser decrypts it.

## Crypto APIs

hdrop exclusively uses `WebCrypto` APIs provided by the browser for all cryptographic operations.

## Production frontend

An unprivileged, read-only Nginx container is the default, with Next.js as an option.
Caddy handles HTTPS and security headers. Keep frontend dependencies updated for
either runtime. Encryption stays in the browser. Download passwords stay in URL
fragments and never enter HTTP requests. The derived challenge solution authorizes
downloads.

## File Storage

### Key Derivation (Client)

1. Generate a random salt `S` with a size of 16 bytes
2. Derive an AES-256-GCM key `K` from the password `P` using PBKDF2-HMAC-SHA-256 (`600_000` iterations by default).

Derived AES keys are non-extractable and permit only `encrypt` and `decrypt`. The client does not export keys.

### Crypto Configuration

Crypto settings must be decimal integers. Unset settings use the defaults below. Upload and download clients must use the same iteration count, which is not stored in file metadata.

Explicit empty, malformed, fractional, or out-of-range values throw before use.

| Setting                         | Default/minimum | Maximum       |
| ------------------------------- | --------------- | ------------- |
| `NEXT_PUBLIC_PBKDF2_ITERATIONS` | 600,000         | 4,294,967,295 |
| `NEXT_PUBLIC_PASSWORD_BYTES`    | 32              | 65,536        |
| `NEXT_PUBLIC_CHALLENGE_BYTES`   | 32              | 65,536        |

Password and challenge lengths count random bytes, before Base64 encoding the password. Their upper bound is the per-call `crypto.getRandomValues()` limit.

### File Encryption (Client)

File contents, file names, and challenges are encrypted before upload.

All three object types use AES-256-GCM with 96-bit IVs and 128-bit authentication tags. Fixed Additional Authenticated Data (encoded as UTF-8 with `TextEncoder`) provides domain separation:

| Object        | AAD                  |
| ------------- | -------------------- |
| File contents | `hdrop/v1/file`      |
| File name     | `hdrop/v1/filename`  |
| Challenge     | `hdrop/v1/challenge` |

AAD is public and authenticated alongside the ciphertext. The client supplies the exact same domain during encryption and decryption. It never takes the domain from server metadata.

Decrypting under a different domain fails authentication. This means if a malicious server substitutes both ciphertext and its matching IV, the authentication fails.

1. Generate a fresh 96-bit (12-byte) base initialization vector `IV` using `crypto.getRandomValues()`
   - The frontend provides **two** static XOR masks to generate different IVs for the file name and the challenge (based on the random IV).[^1]
   - Producing IV, Name_IV, Challenge_IV
2. Encrypt file data `Fd` using `AES-256-GCM-ENC(IV, K, Fd, "hdrop/v1/file")`
   - Producing encrypted file data `EFd`
3. Encrypt file name `Fn` using `AES-256-GCM-ENC(Name_IV, K, Fn, "hdrop/v1/filename")`
   - Producing encrypted file name `EFn`
4. Generate and encrypt file challenge `Fc` (32 random bytes by default) using `AES-256-GCM-ENC(Challenge_IV, K, Fc, "hdrop/v1/challenge")`
   - Producing encrypted file challenge `EFc`
5. Hash file challenge `Fc` using `SHA-256(Fc)`
   - Producing hashed file challenge `H(Fc)`

### File Upload

#### Client

1. Upload data to the server:
   - Encrypted file contents
   - Base64-encoded encrypted file name
   - Base64-encoded salt
   - Base64-encoded IV
   - Base64-encoded encrypted challenge data
   - Hashed challenge data
  
#### Server

1. Get a pair of tokens back:
   - Access Token `Ta` (guaranteed unique)
   - Update Token `Tu` (not unique, but sufficiently random)

#### Tokens

| Token             | Private | Usage                                           |
| ----------------- | ------- | ----------------------------------------------- |
| Access Token `Ta` | `no`    | `Used for file retrival by third parties`       |
| Update Token `Tu` | `yes`   | `Used for authenticating the original uploader` |

### File Manipulation
> Update expiry and manual deletion can only be done by the owner (original uploader).

### Update expiry time
> Expiry time is recalculated based on original storage date.<br>
> The Update Token `Tu` is used to authenticate the caller.

### Delete file
> The Update Token `Tu` is used to authenticate the caller.

## Folder Sharing

A folder is an encrypted manifest that references individually encrypted files.
It uses the file protocol above unchanged. Only the manifest's content domain differs.

1. Upload each file as above, with its own random password, key, IV and challenge. The upload is marked `pending`, so the server expires it within an hour unless a folder claims it.
2. Build a manifest listing every file's relative path, size, access token and password, and every directory, so empty ones survive.
3. Upload the manifest as a file named after the folder, encrypting its contents using `AES-256-GCM-ENC(IV, K, Manifest, "hdrop/v1/folder")`. The upload lists each file's access token and update token. The server checks the update tokens and makes the files members of the manifest in one transaction.
4. Share the manifest's link and password like a single file's.

| Object            | AAD               |
| ----------------- | ----------------- |
| Folder manifest   | `hdrop/v1/folder` |

The server learns how many files a folder holds, their encrypted sizes and which belong together. It never receives file names, paths, directory structure or keys.

The recipient downloads and decrypts the manifest only. Decryption tries the file domain, then the folder domain. Authentication lets exactly one succeed, so a manifest is never shown as a file and a file never as a folder. Opening a file in the folder downloads and decrypts that file alone, with the access token and password from the manifest. The client normalizes manifest paths, so they cannot leave the folder.

Members follow their folder: they share its expiry, are deleted with it and cannot be managed on their own. If an upload fails, the client deletes the files it uploaded. Anything left behind expires as `pending`.

### Reopening Files

Opened files are cached so that reopening one downloads nothing:

- Every downloaded file's ciphertext, exactly as the server stores it, goes to IndexedDB. Its key `K` stays in memory as a non-extractable `CryptoKey`, so reopening a file decrypts it from disk with `AES-256-GCM-DEC(IV, K, EF, "hdrop/v1/file")`, without the password, PBKDF2 or the server.
- Decrypted files are kept only while shown, and neither they nor keys are written to disk. A cached record therefore reveals nothing the server does not already hold.
- Each page owns its records and holds a Web Lock while it is open. Closing the folder removes them. Browsers abort writes of a page that is being left, so the next page of the site removes every record whose lock nobody holds.
- Where IndexedDB or Web Locks are unavailable, reopened files are downloaded again.

## File Retrieval

### Key Derivation

1. Retrieve challenge data (`EFc`, `S`, `IV`) from server
2. Derive the same AES-256-GCM key `K` using PBKDF2-HMAC-SHA-256 and the configured iteration count

### Challenge

#### Client

1. Decrypt the encrypted file challenge `EFc` using `AES-256-GCM-DEC(Challenge_IV, K, EFc, "hdrop/v1/challenge")`
   - Producing file challenge `Fc'` (== `Fc`, if successful)
2. Hash file challenge `Fc'` using `SHA-256(Fc')`
   - Producing challenge solution `H(Fc')` (== `H(Fc)`, if successful)
3. Send challenge solution `H(Fc')` to server

#### Server

1. Check challenge solution `H(Fc')` against hashed file challenge `H(Fc)`
   - `IF H(Fc') == H(Fc)`: Challenge solved, respond with success and encrypted file name `EFn`
   - `IF H(Fc') ≠ H(Fc)`: Challenge failed, respond with error and deny download
> The challenge solution `H(Fc')` acts as an authorization bearer token for the download

### File Decryption

1. Decrypt encrypted file data `EFd` using `AES-256-GCM-DEC(IV, K, EFd, "hdrop/v1/file")`
   - Producing file data `Fd`
2. Decrypt encrypted file name `EFn` using `AES-256-GCM-DEC(Name_IV, K, EFn, "hdrop/v1/filename")`
   - Producing file name `Fn`

#### Notes

Anyone with the share's access token can request the encrypted challenge. The recipient's browser solves it before downloading a potentially large file. The API verifies the solution before returning the encrypted filename and either the ciphertext or its S3 URL. Anyone with a public object URL can fetch the ciphertext directly. Decryption requires the password. See [object storage permissions](./installation.md#prepare-the-database-and-space).

[^1]: The two fixed 12-byte XOR masks are non-zero and different. Thus `IV`, `IV XOR filename_mask`, and `IV XOR challenge_mask` are deterministically pairwise distinct **within one encryption context**. The masks are public domain-separation constants/tags. They are **not** used as secret pads. They allow the client to reconstruct all three IVs from one stored base IV. Runtime checks reject invalid IV/mask lengths and zero masks. Regression tests also verify the fixed masks differ. This does not provide global IV uniqueness: independent contexts can have overlapping IV sets. AES-GCM **must never** encrypt distinct messages with the same key and IV, and AAD does not remove that requirement. Each upload generates a fresh random password and salt to derive a fresh key. Reusing an AES key across independent uploads would require separate nonce-collision prevention, the XOR construction alone is insufficient.
