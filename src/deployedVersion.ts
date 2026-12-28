import { VERSION_FILE_NAME } from './buildIdMeta'

export const PROBE_TIMEOUT_MS = 5000

export function isOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false
}

export function resolveVersionUrl(basePath: string): string {
    const base = new URL(basePath, document.baseURI)
    base.pathname = base.pathname.replace(/\/*$/, '/')
    return new URL(VERSION_FILE_NAME, base).href
}

// A hung connection (a captive portal, flaky Wi-Fi) would otherwise hold a reload back for minutes and then fire it
// at no safe moment at all.
export async function fetchDeployedVersion(url: string, stop: AbortSignal, timeoutMs?: number): Promise<string | undefined> {
    const attempt = new AbortController()
    const abort = () => attempt.abort()
    stop.addEventListener('abort', abort)
    const timer = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs)
    if (stop.aborted) {
        abort()
    }
    try {
        const response = await fetch(url, { cache: 'no-store', signal: attempt.signal })
        if (!response.ok) {
            return undefined
        }
        const body: unknown = await response.json()
        const version = (body as { version?: unknown } | null)?.version
        return typeof version === 'string' && version !== '' ? version : undefined
    } catch {
        return undefined
    } finally {
        clearTimeout(timer)
        stop.removeEventListener('abort', abort)
    }
}
