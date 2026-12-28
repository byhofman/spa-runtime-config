import { VERSION_FILE_NAME } from './buildIdMeta'
import { resolveSiteUrl } from './siteFile'

const PROBE_TIMEOUT_MS = 5000

export function isOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false
}

export function resolveVersionUrl(basePath: string): string {
    return resolveSiteUrl(VERSION_FILE_NAME, basePath)
}

// A hung connection (a captive portal, flaky Wi-Fi) would otherwise hold a reload back for minutes and then fire it
// at no safe moment at all, or keep every later check waiting.
export async function fetchDeployedVersion(url: string, stop: AbortSignal): Promise<string | undefined> {
    const attempt = new AbortController()
    const abort = () => attempt.abort()
    stop.addEventListener('abort', abort)
    const timer = setTimeout(abort, PROBE_TIMEOUT_MS)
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
