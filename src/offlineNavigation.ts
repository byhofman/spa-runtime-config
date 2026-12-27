import { fetchDeployedVersion, isOffline, PROBE_TIMEOUT_MS, resolveVersionUrl } from './deployedVersion'

const CHUNK_LOAD_FAILURES = [
    'Failed to fetch dynamically imported module', // Chromium
    'error loading dynamically imported module', // Firefox
    'Importing a module script failed', // Safari
    'Unable to preload CSS', // Vite, for the screen's stylesheet
]
const FIRST_RETRY_MS = 5_000
const LONGEST_RETRY_MS = 60_000

type NavigationTarget = string | { replace?: boolean }

/** The part of vue-router's `router` this uses; a vue-router 4 instance fits as is. */
export interface OfflineNavigationRouter {
    push(to: NavigationTarget): Promise<unknown>
    replace(to: NavigationTarget): Promise<unknown>
    resolve(to: string): { href: string }
    beforeEach(guard: () => void): () => void
    onError(handler: (error: unknown, to: { fullPath: string }) => void): () => void
}

export interface OfflineNavigationOptions {
    /** The tapped screen cannot open now; called again when the connection is back but the site does not answer yet. */
    sayOffline: () => void
    /** The tapped screen opened after all, so what `sayOffline` said no longer holds. */
    opened?: () => void
    /** Back online, the tapped screen still did not open where it had to be tried in place. */
    failed?: () => void
    /** Return false while the page holds unsaved state; the screen is then tried in place instead of loaded in full. */
    canReload?: () => boolean
    /** Base path the app is served from; pass `import.meta.env.BASE_URL`. */
    basePath?: string
}

interface Waiting {
    to: string
    error: unknown
    replace: boolean
}

/**
 * Tells the person that a screen whose code never reached the device cannot open offline, and opens it once the site
 * answers again, unless they started another navigation meanwhile. Returns a function that stops it.
 *
 * A back or forward navigation that failed is retried as a new entry: vue-router has already put the address back.
 */
export function retryOfflineNavigation(router: OfflineNavigationRouter, options: OfflineNavigationOptions): () => void {
    return startRetrying(router, options, (href, replace) => {
        if (replace) {
            window.location.replace(href)
        } else {
            window.location.assign(href)
        }
    })
}

export function startRetrying(
    router: OfflineNavigationRouter,
    options: OfflineNavigationOptions,
    load: (href: string, replace: boolean) => void,
): () => void {
    const versionUrl = resolveVersionUrl(options.basePath ?? '/')
    let waiting: Waiting | undefined
    let attempt = new AbortController()
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retryDelay = FIRST_RETRY_MS

    const cancelAttempt = () => {
        attempt.abort()
        clearTimeout(retryTimer)
    }
    const forget = () => {
        cancelAttempt()
        waiting = undefined
    }

    // vue-router tells neither a guard nor an error handler that a navigation was to replace the current entry. The
    // promise of that navigation rejects with the very error the handler got, whatever redirects came between.
    const { push, replace } = router
    const markReplace = (navigation: Promise<unknown>) => {
        navigation.catch((error: unknown) => {
            if (waiting?.error === error) {
                waiting.replace = true
            }
        })
        return navigation
    }
    const pushAndMark = (to: NavigationTarget) =>
        typeof to === 'object' && to.replace === true ? markReplace(push(to)) : push(to)
    const replaceAndMark = (to: NavigationTarget) => markReplace(replace(to))
    router.push = pushAndMark
    router.replace = replaceAndMark

    const removeGuard = router.beforeEach(forget)
    const removeErrorHandler = router.onError((error, to) => {
        if (!isChunkLoadFailure(error) || !isOffline()) {
            // With a handler registered, vue-router stops logging navigation errors itself.
            console.error(error)
            return
        }
        waiting = { to: to.fullPath, error, replace: false }
        options.sayOffline()
    })

    const retry = async (announce: boolean): Promise<void> => {
        cancelAttempt()
        if (!waiting || isOffline()) {
            return
        }
        const target = waiting
        const { signal } = (attempt = new AbortController())
        const answer = await fetchDeployedVersion(versionUrl, signal, PROBE_TIMEOUT_MS)
        if (signal.aborted) {
            return
        }
        if (!answer) {
            // `online` fires on a link, not on a network that works yet.
            if (announce) {
                options.sayOffline()
            }
            retryTimer = setTimeout(() => void retry(false), retryDelay)
            retryDelay = Math.min(retryDelay * 2, LONGEST_RETRY_MS)
            return
        }
        forget()
        await open(target)
    }

    const open = async (target: Waiting): Promise<void> => {
        // A full load rather than the import again: Chromium keeps a module fetch that failed (whatwg/html issue 6768).
        if (options.canReload?.() !== false) {
            load(router.resolve(target.to).href, target.replace)
            return
        }
        const opened = await (target.replace ? router.replace(target.to) : router.push(target.to)).then(
            (failure) => !failure,
            () => false,
        )
        if (opened) {
            options.opened?.()
        } else if (!waiting) {
            options.failed?.()
        }
    }

    const onOnline = () => {
        retryDelay = FIRST_RETRY_MS
        void retry(true)
    }
    window.addEventListener('online', onOnline)

    return () => {
        forget()
        removeGuard()
        removeErrorHandler()
        window.removeEventListener('online', onOnline)
        if (router.push === pushAndMark) {
            router.push = push
        }
        if (router.replace === replaceAndMark) {
            router.replace = replace
        }
    }
}

function isChunkLoadFailure(error: unknown): boolean {
    return error instanceof Error && CHUNK_LOAD_FAILURES.some((failure) => error.message.includes(failure))
}
