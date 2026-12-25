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
const PROBE_TIMEOUT_MS = 5000

/** Stops the watcher when called. */
export interface NewVersionWatch {
    (): void
    stop(): void
    /**
     * Tells the watcher that now is a safe moment to reload, for a page that never navigates and is never hidden,
     * such as a kiosk screen between two items. Reloads only when a new version is known, `canReload()` passes and
     * the version file answers; resolves to whether it reloaded. While another moment's check is under way, it
     * resolves with that one.
     */
    safeMoment(): Promise<boolean>
}

export function watchForNewVersion(options: WatchForNewVersionOptions = {}): NewVersionWatch {
    return startWatching(options, () => window.location.reload())
}

export function startWatching(options: WatchForNewVersionOptions, reload: () => void): NewVersionWatch {
    const runningVersion = options.version ?? readBuildIdMeta()
    if (options.disabled || !runningVersion || isInstalledShell()) {
        return asWatch(() => {}, async () => false)
    }

    const versionUrl = resolveVersionUrl(options.basePath ?? '/')
    let deployedVersion: string | undefined
    let chunkMissing = false
    let checking = false
    let probe: Promise<boolean> | undefined
    let stopped = false
    const inFlight = new AbortController()

    const reloadId = (): string | undefined => {
        const target = deployedVersion ?? (chunkMissing ? '?' : undefined)
        if (stopped || !target || isOffline() || options.canReload?.() === false) {
            return undefined
        }
        const id = `${runningVersion}\u2192${target}`
        return hasReloaded(id) ? undefined : id
    }

    // A reload while the site does not answer leaves the browser's error page, which an unattended screen never
    // leaves. So the version file is fetched once more right before, and the page reloads only when it answers.
    // `stillSafe` is asked again once it has: a hidden page may be back in front of its user by then.
    const reloadIfReachable = (stillSafe: () => boolean = () => true): Promise<boolean> => {
        if (probe) {
            return probe
        }
        if (!reloadId()) {
            return Promise.resolve(false)
        }
        probe = probeAndReload(stillSafe).finally(() => {
            probe = undefined
        })
        return probe
    }

    const probeAndReload = async (stillSafe: () => boolean): Promise<boolean> => {
        const answer = await fetchDeployedVersion(versionUrl, inFlight.signal, PROBE_TIMEOUT_MS)
        if (!answer || stopped) {
            return false
        }
        if (answer === runningVersion) {
            deployedVersion = undefined
            if (!chunkMissing) {
                return false
            }
        } else {
            deployedVersion = answer
        }
        const id = reloadId()
        if (!id || !stillSafe() || !rememberReload(id)) {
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
                if (isHidden()) {
                    void reloadIfReachable(isHidden)
                }
            }
        } finally {
            checking = false
        }
    }

    const onVisibilityChange = () => {
        if (isHidden()) {
            void reloadIfReachable(isHidden)
        } else {
            void check()
        }
    }
    const onFocus = () => void check()
    // A lazy chunk of this build is gone from the server, so the click that needed it cannot finish: reload as soon as
    // the site answers rather than wait for a navigation that would fail the same way. The error itself is never
    // prevented: a prevented one makes the import resolve to nothing, which the app cannot tell from a bug, while
    // a thrown one reaches the app's own error handling for the moment until the reload, or for good when none comes.
    const onPreloadError = () => {
        chunkMissing = true
        void reloadIfReachable()
    }
    const onNavigation: AfterNavigationHook = (to, from, failure) => {
        if (!failure && to.path !== from.path) {
            void reloadIfReachable()
        }
    }

    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('vite:preloadError', onPreloadError)
    const timer = setInterval(() => void check(), options.interval ?? DEFAULT_INTERVAL_MS)
    const removeNavigationHook = options.router?.afterEach(onNavigation)

    const stop = () => {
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
    return asWatch(stop, reloadIfReachable)
}

function asWatch(stop: () => void, safeMoment: () => Promise<boolean>): NewVersionWatch {
    return Object.assign(() => stop(), { stop, safeMoment })
}

function isOffline(): boolean {
    return typeof navigator !== 'undefined' && navigator.onLine === false
}

function resolveVersionUrl(basePath: string): string {
    const base = new URL(basePath, document.baseURI)
    base.pathname = base.pathname.replace(/\/*$/, '/')
    return new URL(VERSION_FILE_NAME, base).href
}

// A hung connection (a captive portal, flaky Wi-Fi) would otherwise hold a reload back for minutes and then fire it
// at no safe moment at all.
async function fetchDeployedVersion(url: string, stop: AbortSignal, timeoutMs?: number): Promise<string | undefined> {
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

function isHidden(): boolean {
    return document.visibilityState === 'hidden'
}

function readBuildIdMeta(): string | undefined {
    return document.querySelector<HTMLMetaElement>(`meta[name="${BUILD_ID_META_NAME}"]`)?.content || undefined
}

// After a reload the server may still hand out the old index.html (a cache, a rollout in progress), or two
// versions may alternate behind a load balancer. A tab reloads for each from→to pair once per session, so
// neither loops, while a reload for a different pair (a real deploy after an offline chunk error) still runs.
// Storage that cannot be used (blocked, private mode) leaves the tab without the guard.
function hasReloaded(reloadId: string): boolean {
    return readReloads().includes(reloadId)
}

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
