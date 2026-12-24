import { BUILD_ID_META_NAME, VERSION_FILE_NAME } from './buildIdMeta'

export interface RouteLocation {
    path: string
}

export type AfterNavigationHook = (to: RouteLocation, from: RouteLocation, failure?: unknown) => void

export interface NavigationHooks {
    /** Registers a hook run after every navigation, including failed ones; vue-router's `router` fits as is. */
    afterEach(hook: AfterNavigationHook): unknown
}

export interface WatchForNewVersionOptions {
    /** Reload on the next route change once a new version is found. */
    router?: NavigationHooks
    /** Return false while the page holds unsaved state; the reload waits for the next safe moment. */
    canReload?: () => boolean
    /** Turns the watcher off. */
    disabled?: boolean
    /**
     * Base path the app is served from; pass `import.meta.env.BASE_URL`. An absolute path or URL is used as is;
     * a relative one (`./`) is resolved against the document, the same anchor index.html's own assets resolve against.
     */
    basePath?: string
    /** Milliseconds between checks while the page is open. */
    interval?: number
    /** The running build id; defaults to the one the `versionFile()` plugin writes into index.html. */
    version?: string
}

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000
const RELOADS_KEY = 'spa-runtime-config:reloads'

type Stop = () => void

export function watchForNewVersion(options: WatchForNewVersionOptions = {}): Stop {
    return startWatching(options, () => window.location.reload())
}

export function startWatching(options: WatchForNewVersionOptions, reload: () => void): Stop {
    const runningVersion = options.version ?? readBuildIdMeta()
    if (options.disabled || !runningVersion || isInstalledShell()) {
        return () => {}
    }

    const versionUrl = resolveVersionUrl(options.basePath ?? '/')
    let deployedVersion: string | undefined
    let chunkMissing = false
    let checking = false
    let stopped = false
    const inFlight = new AbortController()

    const reloadIfSafe = (): boolean => {
        const target = deployedVersion ?? (chunkMissing ? '?' : undefined)
        if (stopped || !target || options.canReload?.() === false) {
            return false
        }
        const reloadId = `${runningVersion}\u2192${target}`
        if (!rememberReload(reloadId)) {
            return false
        }
        reload()
        return true
    }

    const check = async () => {
        if (deployedVersion || checking || stopped) {
            return
        }
        checking = true
        try {
            const deployed = await fetchDeployedVersion(versionUrl, inFlight.signal)
            if (deployed && deployed !== runningVersion) {
                deployedVersion = deployed
                if (document.visibilityState === 'hidden') {
                    reloadIfSafe()
                }
            }
        } finally {
            checking = false
        }
    }

    const onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') {
            reloadIfSafe()
        } else {
            void check()
        }
    }
    const onFocus = () => void check()
    // A lazy chunk of this build is gone from the server, so the click that needed it cannot finish:
    // reload now rather than wait for a navigation that would fail the same way. When the reload cannot
    // happen, the error is left to the app's own handling.
    const onPreloadError = (event: Event) => {
        chunkMissing = true
        if (reloadIfSafe()) {
            event.preventDefault()
        }
    }
    const onNavigation: AfterNavigationHook = (to, from, failure) => {
        if (!failure && to.path !== from.path) {
            reloadIfSafe()
        }
    }

    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('vite:preloadError', onPreloadError)
    const timer = setInterval(() => void check(), options.interval ?? DEFAULT_INTERVAL_MS)
    const removeNavigationHook = options.router?.afterEach(onNavigation)

    return () => {
        stopped = true
        inFlight.abort()
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        window.removeEventListener('vite:preloadError', onPreloadError)
        clearInterval(timer)
        if (typeof removeNavigationHook === 'function') {
            removeNavigationHook()
        }
    }
}

function resolveVersionUrl(basePath: string): string {
    const base = new URL(basePath, document.baseURI)
    base.pathname = base.pathname.replace(/\/*$/, '/')
    return new URL(VERSION_FILE_NAME, base).href
}

async function fetchDeployedVersion(url: string, signal: AbortSignal): Promise<string | undefined> {
    try {
        const response = await fetch(url, { cache: 'no-store', signal })
        if (!response.ok) {
            return undefined
        }
        const body: unknown = await response.json()
        const version = (body as { version?: unknown } | null)?.version
        return typeof version === 'string' && version !== '' ? version : undefined
    } catch {
        return undefined
    }
}

function readBuildIdMeta(): string | undefined {
    return document.querySelector<HTMLMetaElement>(`meta[name="${BUILD_ID_META_NAME}"]`)?.content || undefined
}

// After a reload the server may still hand out the old index.html (a cache, a rollout in progress), or two
// versions may alternate behind a load balancer. A tab reloads for each from→to pair once per session, so
// neither loops, while a reload for a different pair (a real deploy after an offline chunk error) still runs.
// Storage that cannot be used (blocked, private mode) leaves the tab without the guard.
function rememberReload(reloadId: string): boolean {
    try {
        const done = readReloads()
        if (done.includes(reloadId)) {
            return false
        }
        sessionStorage.setItem(RELOADS_KEY, JSON.stringify([...done, reloadId]))
    } catch {
        return true
    }
    return true
}

function readReloads(): string[] {
    try {
        const stored: unknown = JSON.parse(sessionStorage.getItem(RELOADS_KEY) ?? '[]')
        return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : []
    } catch {
        return []
    }
}

interface ShellWindow {
    Capacitor?: { isNativePlatform?: () => boolean }
    __TAURI__?: unknown
    __TAURI_INTERNALS__?: unknown
}

function isInstalledShell(): boolean {
    const shell = window as unknown as ShellWindow
    return shell.Capacitor?.isNativePlatform?.() === true || '__TAURI_INTERNALS__' in shell || '__TAURI__' in shell
}
