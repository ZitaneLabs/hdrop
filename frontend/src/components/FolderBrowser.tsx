'use client'

import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "react-hot-toast"
import { ArrowLeft, ChevronRight, File as FileIcon, Folder } from "lucide-react"

import { DiskCache, DownloadPhase, FileCache, FolderFile, FolderManifest, baseName, listDirectory } from "@/api"
import FilePreview from "./FilePreview"

type Props = {
    name: string
    manifest: FolderManifest
}

type OpenFile = {
    file: FolderFile
    phase: DownloadPhase
    progress: number
    data?: ArrayBuffer
}

const PHASE_LABELS: Record<DownloadPhase, string> = {
    validating: 'Authorizing',
    downloading: 'Downloading',
    decrypting: 'Decrypting',
    done: 'Done',
}

function formatSize(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let size = bytes
    let unit = 0
    while (size >= 1000 && unit < units.length - 1) {
        size /= 1000
        unit++
    }
    return `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`
}

/** Browse a shared folder. Only the manifest is downloaded; files download when first opened. */
export default function FolderBrowser({ name, manifest }: Props) {
    const [directory, setDirectory] = useState('')
    const [open, setOpen] = useState<OpenFile | null>(null)
    const opened = useRef<FolderFile | null>(null)
    const cache = useRef<FileCache | null>(null)
    const listing = useMemo(() => listDirectory(manifest, directory), [manifest, directory])
    const segments = directory === '' ? [] : directory.split('/')

    useEffect(() => {
        const files = new FileCache(DiskCache.open(), (token, phase, progress) => {
            if (opened.current?.accessToken === token) setOpen(current => current && { ...current, phase, progress })
        })
        cache.current = files
        // Leaving the page cannot remove its cached files; the next page removes them (see DiskCache).
        return () => {
            cache.current = null
            void files.close()
        }
    }, [])

    const closeFile = () => {
        opened.current = null
        setOpen(null)
    }

    const openFile = (file: FolderFile) => {
        if (cache.current === null) return
        opened.current = file
        const { phase, progress, done } = cache.current.open(file)
        setOpen({ file, phase, progress })
        // Ignore the outcome of a download the user has since left.
        done.then(
            data => {
                if (opened.current === file) setOpen(current => current && { ...current, data })
            },
            e => {
                if (opened.current !== file) return
                console.error(e)
                toast.error(e.message, { duration: 10000 })
                closeFile()
            },
        )
    }

    const navigate = (path: string) => {
        closeFile()
        setDirectory(path)
    }

    return (
        <div className="flex flex-col gap-4 p-2 w-full h-full max-h-full items-center overflow-hidden">
            {/* Breadcrumbs */}
            <nav aria-label="Folder path" className="flex flex-wrap items-center gap-1 w-full md:w-10/12 lg:w-8/12">
                {[name, ...segments].map((segment, i) => {
                    const path = segments.slice(0, i).join('/')
                    const current = i === segments.length && open === null
                    return (
                        <span key={i} className="flex items-center gap-1 min-w-0">
                            {i > 0 && <ChevronRight size={14} className="shrink-0 text-gray-400" />}
                            <button
                                className="truncate rounded-sm px-1 hover:bg-[hsla(0,0%,100%,.1)] disabled:hover:bg-transparent disabled:cursor-default font-semibold"
                                disabled={current}
                                aria-current={current ? 'location' : undefined}
                                onClick={() => navigate(path)}>
                                {segment}
                            </button>
                        </span>
                    )
                })}
            </nav>

            {open === null ? (
                <ul className="flex flex-col w-full md:w-10/12 lg:w-8/12 overflow-y-auto rounded-md bg-[hsla(0,0%,0%,.1)] drop-shadow-md backdrop-blur-xs">
                    {listing.directories.map(child => (
                        <li key={`d/${child}`}>
                            <button className="flex w-full gap-3 items-center px-4 py-3 text-left hover:bg-[hsla(0,0%,100%,.05)]" onClick={() => navigate(directory === '' ? child : `${directory}/${child}`)}>
                                <Folder size={18} className="shrink-0" />
                                <span className="truncate">{child}</span>
                            </button>
                        </li>
                    ))}
                    {listing.files.map(file => (
                        <li key={`f/${file.path}`}>
                            <button className="flex w-full gap-3 items-center px-4 py-3 text-left hover:bg-[hsla(0,0%,100%,.05)]" onClick={() => openFile(file)}>
                                <FileIcon size={18} className="shrink-0" />
                                <span className="truncate grow">{baseName(file.path)}</span>
                                <span className="shrink-0 text-sm text-gray-400">{formatSize(file.size)}</span>
                            </button>
                        </li>
                    ))}
                    {listing.directories.length === 0 && listing.files.length === 0 && (
                        <li className="px-4 py-3 text-gray-400">This folder is empty.</li>
                    )}
                </ul>
            ) : (
                <>
                    <button className="flex items-center gap-2 self-start md:self-center px-3 py-1 rounded-md bg-[hsl(0,0%,30%)] hover:bg-[hsl(0,0%,35%)]" onClick={closeFile}>
                        <ArrowLeft size={14} />
                        <span className="text-sm">Back to folder</span>
                    </button>
                    {open.data === undefined ? (
                        <div className="flex flex-col gap-2 items-center select-none animate-pulse">
                            <span className="truncate">{baseName(open.file.path)}</span>
                            <span className="text-gray-300">{PHASE_LABELS[open.phase]}... {Math.round(open.progress * 100)}%</span>
                        </div>
                    ) : (
                        <FilePreview data={open.data} fileName={baseName(open.file.path)} />
                    )}
                </>
            )}
        </div>
    )
}
