'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fromEvent } from 'file-selector'
import { useDropzone } from 'react-dropzone'
import { Copy, Lock, Upload } from 'lucide-react'
import { toast, Toaster } from 'react-hot-toast'
import Wave from 'react-wavify'

import { ApiClient, Uploader, UploadPhase, UploadResult } from '@/api'
import { Switch, Match as UntypedMatch, CopyButton, DeleteButton, ExpirySelector } from '@/components'

const Match = UntypedMatch<UploadPhase | null>

export default function Home() {
    const uploadStarted = useRef(false)
    const [phase, setPhase] = useState<UploadPhase | null>(null)
    const [progress, setProgress] = useState<number>(0)
    const [uploadResult, setUploadResult] = useState<UploadResult | null>(null)

    // Compute the download URL without password
    const downloadUrl = useMemo(() => {
        if (uploadResult) {
            return ApiClient.getDownloadLink(uploadResult.accessToken)
        }
    }, [uploadResult])

    // Compute the download URL with password
    const downloadUrlWithPassword = useMemo(() => {
        if (uploadResult) {
            return ApiClient.getDownloadLink(uploadResult.accessToken, uploadResult.password)
        }
    }, [uploadResult])

    const downloadUrlWithPasswordDisplay = useMemo(() => {
        if (downloadUrlWithPassword) {
            return downloadUrlWithPassword.replace(/https?:[/]{2}/, '').substring(0, 32) + '...'
        }
    }, [downloadUrlWithPassword])

    const onProgressChange = (phase: UploadPhase, progress: number) => {
        setPhase(phase)
        setProgress(progress)
    }

    const onUploadComplete = (uploadResult: UploadResult) => {
        setUploadResult(uploadResult)
    }

    const onDrop = useCallback((files: File[]) => {
        const file = files[0]
        if (!file || uploadStarted.current) return
        uploadStarted.current = true
        Uploader.uploadFile(file, onProgressChange, onUploadComplete).catch(e => {
            uploadStarted.current = false
            setProgress(0)
            setPhase(null)
            console.error(e)
            toast.error(e.message, {
                duration: 10000,
            })
        })
    }, [])

    const onPaste = useCallback((e: ClipboardEvent) => {
        if (e.clipboardData === null) return
        if (e.clipboardData.files.length === 0) return
        onDrop(Array.from(e.clipboardData.files))
    }, [onDrop])

    useEffect(() => {
        window.addEventListener('paste', onPaste)
        return () => {
            window.removeEventListener('paste', onPaste)
        }
    })

    const { getRootProps, getInputProps, rootRef, isDragGlobal } = useDropzone({
        onDrop,
        disabled: phase !== null,
        getFilesFromEvent: async event => {
            if (uploadStarted.current) return []
            if ('dataTransfer' in event && event.type === 'drop') {
                const items = Array.from(event.dataTransfer?.items ?? [])
                if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
                    throw new Error('Choose a file to upload. Folders are unsupported.')
                }
            }
            return fromEvent(event)
        },
        onError: error => toast.error(error.message),
    })
    const showPageDrop = isDragGlobal && phase === null

    useEffect(() => {
        if (phase !== null) return
        const onPageDrop = (event: DragEvent) => {
            const root = rootRef.current
            if (!root || !event.dataTransfer) return
            if (event.target instanceof Node && root.contains(event.target)) return
            event.preventDefault()
            // Let the same dropzone extract and validate files while the drag data is readable.
            root.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: event.dataTransfer }))
        }
        document.addEventListener('drop', onPageDrop)
        return () => document.removeEventListener('drop', onPageDrop)
    }, [phase, rootRef])

    return (
        <main className="flex flex-col justify-center items-center p-2">
            {showPageDrop && <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[60] border-2 border-white/60 bg-white/5" />}
            <Toaster containerStyle={{ marginTop: '4rem' }} toastOptions={{
                style: {
                    background: 'hsl(0,0%,30%)',
                    color: 'white',
                }
            }} />

            <Switch value={phase}>

                {/* Waiting for file upload */}
                <Match on={null}>
                    <div className="flex flex-col gap-4 justify-center items-center bg-[hsla(0,0%,0%,.1)] p-8 w-10/12 h-1/2 md:w-8/12 lg:w-1/2 xl:w-4/12 2xl:w-4/12 rounded-md drop-shadow-md cursor-pointer md:hover:scale-105 transition ease-out duration-[.5s] backdrop-blur-xs" {...getRootProps({ role: 'button' })}>
                        <Upload size={64} color="white" className={showPageDrop ? 'animate-bounce' : ''} />
                        <span className="text-center">
                            {showPageDrop ? 'Drop the file to upload' : 'Drop a file anywhere on this page, or click here to select one'}
                        </span>
                        <input {...getInputProps()} />
                    </div>
                </Match>

                {/* File encryption */}
                <Match on='encrypting'>
                    <div className="flex flex-col gap-4 relative justify-center items-center w-64 h-64 rounded-full bg-[hsla(0,0%,0%,.1)] animate-pulse overflow-hidden select-none">
                        <Lock size={48} />
                        <span className="z-10">Encrypting...</span>
                    </div>
                </Match>

                {/* File upload */}
                <Match on='uploading'>
                    <div className="relative flex justify-center items-center w-64 h-64 rounded-full bg-[hsla(0,0%,0%,.1)] overflow-hidden select-none">
                        <span className="text-gray-300 text-xl">Uploading...</span>
                        <div className='absolute w-full h-full transition-all duration-500 ease-linear' style={{ bottom: `calc(-${1 - progress} * 16rem)` }}>
                            <Wave
                                className="h-full mix-blend-color-dodge"
                                fill='hsl(0,0%,30%)'
                                paused={false}
                                options={{
                                    height: 0,
                                    amplitude: 5,
                                    speed: 0.5,
                                    points: 3,
                                }}
                            />
                        </div>
                    </div>
                </Match>

                {/* Done */}
                <Match on='done'>
                    <div className="flex flex-col gap-4">
                        <ExpirySelector
                            accessToken={uploadResult?.accessToken ?? ''}
                            updateToken={uploadResult?.updateToken ?? ''}
                            steps={{
                                '15m': 60 * 15,
                                '1h': 60 * 60,
                                '6h': 60 * 60 * 6,
                                '12h': 60 * 60 * 12,
                                '24h': 60 * 60 * 24
                            }}
                        />
                        <div className="flex flex-col gap-8 pt-8 justify-center items-center bg-[hsla(0,0%,0%,.1)] rounded-lg drop-shadow-md transition ease-out duration-[.5s] backdrop-blur-xs overflow-hidden">
                            <div className="flex w-[calc(100%_-_4rem)] gap-4 justify-center items-center px-4 py-4 bg-[hsl(0,0%,10%)] hover:bg-[hsl(0,0%,8.5%)] hover:scale-105 transition-all hover:drop-shadow-lg rounded-md cursor-pointer" onClick={() => {
                                navigator.clipboard.writeText(downloadUrlWithPassword ?? '')
                                toast.success('Copied to clipboard')
                            }}>
                                <span className="font-mono truncate select-none">{downloadUrlWithPasswordDisplay}</span>
                                <Copy size={20} />
                            </div>
                            <div className="flex w-full justify-center gap-2 px-8 py-6 bg-[hsl(0,0%,15%)]">
                                <CopyButton value={uploadResult?.password}>Copy Password</CopyButton>
                                <CopyButton value={downloadUrl}>Copy Link only</CopyButton>
                                <DeleteButton
                                    accessToken={uploadResult?.accessToken ?? ''}
                                    updateToken={uploadResult?.updateToken ?? ''}>
                                    Delete
                                </DeleteButton>
                            </div>
                        </div>
                    </div>
                </Match>
            </Switch>
        </main>
    )
}
