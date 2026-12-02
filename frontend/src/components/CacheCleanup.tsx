'use client'

import { useEffect } from "react"

import { DiskCache } from "@/api"

/** Remove cached folder files of closed pages, which leaving a page cannot reliably do itself. */
export default function CacheCleanup() {
    useEffect(() => {
        void DiskCache.removeAbandoned()
    }, [])
    return null
}
