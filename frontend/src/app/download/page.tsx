'use client'

import { useEffect, useMemo, useState } from "react"
import { toast, Toaster } from "react-hot-toast"
import { Cpu, Key } from "lucide-react"
import Wave from "react-wavify"

import { Downloader, DownloadPhase, DownloadResult } from "@/api"
import { Switch, Match as UntypedMatch, PasswordField, FilePreview, FolderBrowser } from "@/components"

const Match = UntypedMatch<DownloadPhase | null>

export default function DownloadFilePage() {
    // State
    const [link, setLink] = useState<{ accessToken: string | null, hashPassword: string | null } | null>(null)
    const [userPassword, setUserPassword] = useState<string | null>(null)
    const [phase, setPhase] = useState<DownloadPhase | null>(null)
    const [progress, setProgress] = useState<number>(0)
    const [fileName, setFileName] = useState<string | null>(null)
    const [result, setResult] = useState<DownloadResult | null>(null)
    const accessToken = link?.accessToken
    const hashPassword = link?.hashPassword

    // The password is either obtained from the url fragment or specified by the user
    const password = useMemo(() => {
        return hashPassword ?? userPassword
    }, [hashPassword, userPassword])

    // The same exported HTML serves every token URL. Read the original browser URL
    // after hydration; the password fragment is never part of a server request.
    useEffect(() => {
        // Keep this token pattern aligned with next.config.js and nginx.conf.
        const accessToken = /^\/([0-9a-f]{5,64})\/?$/.exec(window.location.pathname)?.[1] ?? null
        // eslint-disable-next-line react-hooks/set-state-in-effect -- browser state is unavailable during static rendering
        setLink({ accessToken, hashPassword: window.location.hash.slice(1) || null })
    }, [])

    // Start download when password is set
    useEffect(() => {
        if (!accessToken || password === null) return
        Downloader.downloadFile({
            accessToken,
            password,
            onProgressChange(phase: DownloadPhase, progress: number) {
                setPhase(phase)
                setProgress(progress)
            },
            onFileNameObtained(fileName: string) {
                setFileName(fileName)
            },
            onDownloadComplete(result: DownloadResult) {
                setResult(result)
            }
        }).catch(e => {
            console.error(e)
            toast.error(e.message, {
                duration: 10000,
            })
        })
    }, [accessToken, password])

    if (link && !accessToken) {
        return <main className="flex justify-center items-center">Invalid download link.</main>
    }

    return (
        <main className="flex flex-col justify-center items-center">
            <Toaster containerStyle={{ marginTop: '4rem' }} toastOptions={{
                style: {
                background: 'hsl(0,0%,30%)',
                color: 'white',
                }
            }} />
            <Switch value={phase}>

                {/* Waiting for password input */}
                <Match on={null} when={hashPassword === null}>
                    <PasswordField onSubmit={value => setUserPassword(value)} />
                </Match>

                {/* Solving challenge / validating file access */}
                <Match on='validating'>
                    <div className="flex flex-col gap-4 relative justify-center items-center w-64 h-64 rounded-full bg-[hsla(0,0%,0%,.1)] animate-pulse overflow-hidden select-none">
                        <Key size={48} />
                        <span className="z-10">Authorizing...</span>
                    </div>
                </Match>

                {/* Downloading encrypted file contents */}
                <Match on='downloading'>
                    <div className="relative flex justify-center items-center w-64 h-64 rounded-full bg-[hsla(0,0%,0%,.1)] overflow-hidden select-none">
                        <span className="text-gray-300 text-xl">Downloading...</span>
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

                {/* Decrypting file contents */}
                <Match on='decrypting'>
                    <div className="flex flex-col gap-4 relative justify-center items-center w-64 h-64 rounded-full bg-[hsla(0,0%,0%,.1)] animate-pulse overflow-hidden select-none">
                        <Cpu size={48} />
                        <span className="z-10">Decrypting...</span>
                    </div>
                </Match>

                {/* Preview, or browse a folder */}
                <Match on='done'>
                    {result && 'folder' in result
                        ? <FolderBrowser name={fileName ?? ''} manifest={result.folder} />
                        : <FilePreview data={result?.data} fileName={fileName ?? ''} />}
                </Match>
            </Switch>
        </main>
    )
}
