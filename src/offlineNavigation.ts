import { isChunkLoadFailure, retriedFailures } from './chunkFailures'
import { fetchDeployedVersion, isOffline, PROBE_TIMEOUT_MS, resolveVersionUrl } from './deployedVersion'

const FIRST_RETRY_MS = 5_000
const LONGEST_RETRY_MS = 60_000
const NAVIGATION_CANCELLED = 8

type NavigationTarget = string | { replace?: boolean }

interface Destination {
    fullPath: string
}

/** The part of vue-router's `router` this uses; a vue-router 4 instance fits as is. */
export interface OfflineNavigationRouter {
    push(to: NavigationTarget): Promise<unknown>
    replace(to: NavigationTarget): Promise<unknown>
    resolve(to: NavigationTarget): Destination & { href: string }
    beforeEach(guard: (to: Destination) => void): () => void
    afterEach(hook: (to: Destination, from: Destination, failure?: unknown) => void): () => void
    onError(handler: (error: unknown, to: Destination) => void): () => void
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
    error: Error
    replace: boolean
}

type PageLocation = Pick<Location, 'href' | 'assign' | 'replace' | 'reload'>

/**
 * Tells the person that a screen whose code never reached the device cannot open offline, and opens it once the site
 * answers again, unless they started another navigation meanwhile. Returns a function that stops it.
 *
 * A back or forward navigation that failed is retried as a new entry.
 */
export function retryOfflineNavigation(router: OfflineNavigationRouter, options: OfflineNavigationOptions): () => void {
    return startRetrying(router, options, window.location)
}

export function startRetrying(
    router: OfflineNavigationRouter,
    options: OfflineNavigationOptions,
    page: PageLocation,
): () => void {
    const versionUrl = resolveVersionUrl(options.basePath ?? '/')
    // Chromium keeps a module fetch that failed (whatwg/html issue 6768), so these fail again online.
    const failedOffline = new Set<string>()
    let latest: Destination | undefined
    let wentOffline = false
    let waiting: Waiting | undefined
    let supersededError: unknown
    let tryingInPlace = false
    let stopped = false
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
    const forgetUnlessFor = (to: Destination) => {
        if (to.fullPath !== waiting?.to) {
            forget()
        }
    }

    // vue-router tells neither a guard nor an error handler that a navigation was to replace the current entry. The
    // promise of that navigation rejects with the very error the handler got.
    const { push, replace } = router
    const markReplace = (navigation: Promise<unknown>) =>
        navigation.catch((error: unknown) => {
            if (waiting && waiting.error === error) {
                waiting.replace = true
            }
            throw error
        })
    const pushAndMark = (to: NavigationTarget) => {
        forgetUnlessFor(router.resolve(to))
        return typeof to === 'object' && to.replace === true ? markReplace(push(to)) : push(to)
    }
    const replaceAndMark = (to: NavigationTarget) => {
        forgetUnlessFor(router.resolve(to))
        return markReplace(replace(to))
    }
    router.push = pushAndMark
    router.replace = replaceAndMark

    const removeGuard = router.beforeEach((to) => {
        forgetUnlessFor(to)
        latest = to
        wentOffline = isOffline()
    })
    const removeAfterHook = router.afterEach((_to, _from, failure) => {
        if (!failure) {
            forget()
        }
    })
    const removeErrorHandler = router.onError((error, to) => {
        if (to !== latest) {
            supersededError = error
        }
        if (!isChunkLoadFailure(error) || !(isOffline() || wentOffline || failedOffline.has(error.message))) {
            // With a handler registered, vue-router stops logging navigation errors itself.
            console.error(error)
            return
        }
        failedOffline.add(error.message)
        retriedFailures.add(error)
        if (to !== latest) {
            return
        }
        if (tryingInPlace && !isOffline()) {
            console.error(error)
            return
        }
        cancelAttempt()
        retryDelay = FIRST_RETRY_MS
        waiting = { to: to.fullPath, error, replace: false }
        if (isOffline()) {
            options.sayOffline()
        } else {
            void retry(true)
        }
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
        if (options.canReload?.() === false) {
            await openInPlace(target)
        } else {
            load(page, router.resolve(target.to).href, target.replace)
        }
    }

    const openInPlace = async (target: Waiting): Promise<void> => {
        tryingInPlace = true
        const outcome = await (target.replace ? router.replace(target.to) : router.push(target.to)).then(
            (failure) => (!failure ? 'opened' : isCancelled(failure) ? 'left' : 'failed'),
            (error: unknown) => (error === supersededError ? 'left' : 'failed'),
        )
        tryingInPlace = false
        if (stopped || waiting) {
            return
        }
        if (outcome === 'opened') {
            options.opened?.()
        } else if (outcome === 'failed') {
            options.failed?.()
        }
    }

    const onOnline = () => {
        retryDelay = FIRST_RETRY_MS
        void retry(true)
    }
    const onOffline = () => {
        wentOffline = true
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)

    return () => {
        stopped = true
        forget()
        removeGuard()
        removeAfterHook()
        removeErrorHandler()
        window.removeEventListener('online', onOnline)
        window.removeEventListener('offline', onOffline)
        if (router.push === pushAndMark) {
            router.push = push
        }
        if (router.replace === replaceAndMark) {
            router.replace = replace
        }
    }
}

function load(page: PageLocation, path: string, replace: boolean): void {
    const current = new URL(page.href)
    // The browser reads a path that starts with `//` or `/\` as another host; the router never leaves this one.
    const target = new URL(path.startsWith('/') ? `${current.protocol}//${current.host}${path}` : path, current)
    const onlyMovesHash = target.hash !== '' && target.href.split('#')[0] === current.href.split('#')[0]
    if (replace) {
        page.replace(target.href)
    } else {
        page.assign(target.href)
    }
    if (onlyMovesHash) {
        page.reload()
    }
}

function isCancelled(failure: unknown): boolean {
    return (failure as { type?: unknown }).type === NAVIGATION_CANCELLED
}
