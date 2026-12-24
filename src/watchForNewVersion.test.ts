import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { startWatching, type WatchForNewVersionOptions } from './watchForNewVersion'

const INTERVAL = 60_000

let deployedVersion: string | Error
let fetchMock: Mock<typeof fetch>
let reload: Mock<() => void>
let visibility: DocumentVisibilityState
let stop: () => void

function fakeRouter() {
    const hooks = new Set<() => void>()
    return {
        afterEach(hook: () => void) {
            hooks.add(hook)
            return () => hooks.delete(hook)
        },
        navigate() {
            hooks.forEach((hook) => hook())
        },
        get hookCount() {
            return hooks.size
        },
    }
}

function watch(options: WatchForNewVersionOptions = {}) {
    stop = startWatching({ version: 'v1', interval: INTERVAL, ...options }, reload)
}

function setVisibility(state: DocumentVisibilityState) {
    visibility = state
    document.dispatchEvent(new Event('visibilitychange'))
}

async function deployAndCheck(version: string) {
    deployedVersion = version
    await vi.advanceTimersByTimeAsync(INTERVAL)
}

beforeEach(() => {
    vi.useFakeTimers()
    sessionStorage.clear()
    deployedVersion = 'v1'
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    fetchMock = vi.fn<typeof fetch>(async () => {
        if (deployedVersion instanceof Error) {
            throw deployedVersion
        }
        return new Response(JSON.stringify({ version: deployedVersion }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    reload = vi.fn<() => void>()
    stop = () => {}
})

afterEach(() => {
    stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete (window as { Capacitor?: unknown }).Capacitor
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    delete (window as { __TAURI__?: unknown }).__TAURI__
    document.head.innerHTML = ''
})

describe('watchForNewVersion', () => {
    it('does not reload while the deployed version is the running one', async () => {
        const router = fakeRouter()
        watch({ router })

        await vi.advanceTimersByTimeAsync(INTERVAL)
        router.navigate()
        setVisibility('hidden')

        expect(fetchMock).toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
    })

    it('fetches version.json under the base path without the HTTP cache', async () => {
        watch({ basePath: '/app' })

        await vi.advanceTimersByTimeAsync(INTERVAL)

        expect(fetchMock).toHaveBeenCalledWith('/app/version.json', { cache: 'no-store' })
    })

    it('waits for the next route change before reloading', async () => {
        const router = fakeRouter()
        watch({ router })

        await deployAndCheck('v2')
        expect(reload).not.toHaveBeenCalled()

        router.navigate()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('reloads when the page is hidden after a new version was found', async () => {
        watch()

        await deployAndCheck('v2')
        expect(reload).not.toHaveBeenCalled()

        setVisibility('hidden')
        expect(reload).toHaveBeenCalledOnce()
    })

    it('reloads straight away when the new version is found while the page is hidden', async () => {
        watch()
        visibility = 'hidden'

        await deployAndCheck('v2')

        expect(reload).toHaveBeenCalledOnce()
    })

    it('checks when the window gains focus and when the page becomes visible', async () => {
        watch({ interval: 10 * INTERVAL })

        window.dispatchEvent(new Event('focus'))
        await vi.advanceTimersByTimeAsync(0)
        setVisibility('visible')
        await vi.advanceTimersByTimeAsync(0)

        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('holds the reload while canReload says no, and takes the next safe moment once it says yes', async () => {
        let unsaved = true
        const router = fakeRouter()
        watch({ router, canReload: () => !unsaved })

        await deployAndCheck('v2')
        router.navigate()
        setVisibility('hidden')
        expect(reload).not.toHaveBeenCalled()

        unsaved = false
        router.navigate()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('reloads at once when a lazy chunk of this build is gone, and prevents the error', () => {
        watch()

        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)

        expect(event.defaultPrevented).toBe(true)
        expect(reload).toHaveBeenCalledOnce()
    })

    it('defers the chunk-error reload to the next safe moment while canReload says no', () => {
        let unsaved = true
        const router = fakeRouter()
        watch({ router, canReload: () => !unsaved })

        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        expect(reload).not.toHaveBeenCalled()

        unsaved = false
        router.navigate()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('does not reload a second time when the reloaded page still runs the same build', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')
        router.navigate()
        stop()

        const reloadedRouter = fakeRouter()
        watch({ router: reloadedRouter })
        await vi.advanceTimersByTimeAsync(INTERVAL)
        reloadedRouter.navigate()

        expect(reload).toHaveBeenCalledOnce()
    })

    it('ignores a failed fetch and finds the new version on the next check', async () => {
        const router = fakeRouter()
        watch({ router })

        deployedVersion = new Error('offline')
        await vi.advanceTimersByTimeAsync(INTERVAL)
        router.navigate()
        expect(reload).not.toHaveBeenCalled()

        await deployAndCheck('v2')
        router.navigate()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('ignores a response that is not a version file', async () => {
        const router = fakeRouter()
        watch({ router })
        fetchMock.mockResolvedValue(new Response('<html></html>', { status: 200 }))

        await vi.advanceTimersByTimeAsync(INTERVAL)
        fetchMock.mockResolvedValue(new Response('{}', { status: 404 }))
        await vi.advanceTimersByTimeAsync(INTERVAL)
        router.navigate()

        expect(reload).not.toHaveBeenCalled()
    })

    it('reads the running build id from the meta tag the plugin writes', async () => {
        document.head.innerHTML = '<meta name="app-build-id" content="v2">'
        stop = startWatching({ interval: INTERVAL }, reload)

        await deployAndCheck('v2')
        setVisibility('hidden')

        expect(fetchMock).toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
    })

    it.each([
        ['disabled', () => watch({ disabled: true })],
        ['inside Capacitor', () => {
            ;(window as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true }
            watch()
        }],
        ['inside Tauri 2', () => {
            ;(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
            watch()
        }],
        ['inside Tauri with the global API', () => {
            ;(window as { __TAURI__?: unknown }).__TAURI__ = {}
            watch()
        }],
        ['without a running build id (dev server)', () => {
            stop = startWatching({ interval: INTERVAL }, reload)
        }],
    ])('does nothing when %s', async (_, start) => {
        start()

        await deployAndCheck('v2')
        window.dispatchEvent(new Event('focus'))
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        setVisibility('hidden')

        expect(fetchMock).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
    })

    it('runs in a Capacitor web build, where isNativePlatform is false', async () => {
        ;(window as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => false }
        watch()

        await vi.advanceTimersByTimeAsync(INTERVAL)

        expect(fetchMock).toHaveBeenCalled()
    })

    it('stop() removes every listener, the interval and the navigation hook', async () => {
        const router = fakeRouter()
        watch({ router })
        stop()

        await deployAndCheck('v2')
        window.dispatchEvent(new Event('focus'))
        setVisibility('visible')
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        setVisibility('hidden')

        expect(fetchMock).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
        expect(router.hookCount).toBe(0)
    })
})
