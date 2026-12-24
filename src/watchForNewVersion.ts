import { BUILD_ID_META_NAME, VERSION_FILE_NAME } from './buildIdMeta'

export interface NavigationHooks {
    /** Registers a hook run after every route change; vue-router's `router` fits as is. */
    afterEach(hook: () => void): unknown
}

export interface WatchForNewVersionOptions {
    /** Reload on the next route change once a new version is found. */
    router?: NavigationHooks
    /** Return false while the page holds unsaved state; the reload waits for the next safe moment. */
    canReload?: () => boolean
    /** Turns the watcher off, e.g. in prototype mode. */
    disabled?: boolean
    /** Base path the app is served from; pass `import.meta.env.BASE_URL` for a sub-path. */
    basePath?: string
    /** Milliseconds between checks while the page is open. */
    interval?: number
    /** The running build id; defaults to the one the `versionFile()` plugin writes into index.html. */
    version?: string
}

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000
const RELOADED_FROM_KEY = 'spa-runtime-config:reloaded-from'

type Stop = () => void

export function watchForNewVersion(options: WatchForNewVersionOptions = {}): Stop {
    return startWatching(options, () => window.location.reload())
}

export function startWatching(options: WatchForNewVersionOptions, reload: () => void): Stop {
    const runningVersion = options.version ?? readBuildIdMeta()
    if (options.disabled || !runningVersion || isInstalledShell()) {
        return () => {}
    }

    const versionUrl = (options.basePath ?? '/').replace(/\/*$/, '/') + VERSION_FILE_NAME
    let newVersionFound = false
    let checking = false

    const reloadIfSafe = () => {
        if (!newVersionFound || options.canReload?.() === false || alreadyReloadedFrom(runningVersion)) {
            return
        }
        sessionStorage.setItem(RELOADED_FROM_KEY, runningVersion)
        reload()
    }

    const check = async () => {
        if (newVersionFound || checking) {
            return
        }
        checking = true
        try {
            const deployed = await fetchDeployedVersion(versionUrl)
            if (deployed && deployed !== runningVersion) {
                newVersionFound = true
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
    // reload now rather than wait for a navigation that would fail the same way.
    const onPreloadError = (event: Event) => {
        event.preventDefault()
        newVersionFound = true
        reloadIfSafe()
    }

    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('vite:preloadError', onPreloadError)
    const timer = setInterval(() => void check(), options.interval ?? DEFAULT_INTERVAL_MS)
    const removeNavigationHook = options.router?.afterEach(reloadIfSafe)

    return () => {
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        window.removeEventListener('vite:preloadError', onPreloadError)
        clearInterval(timer)
        if (typeof removeNavigationHook === 'function') {
            removeNavigationHook()
        }
    }
}

async function fetchDeployedVersion(url: string): Promise<string | undefined> {
    try {
        const response = await fetch(url, { cache: 'no-store' })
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

// After a reload the server may still hand out the old index.html (a cache, a rollout in progress);
// reloading again from the same build would loop.
function alreadyReloadedFrom(runningVersion: string): boolean {
    return sessionStorage.getItem(RELOADED_FROM_KEY) === runningVersion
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
