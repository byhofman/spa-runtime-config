import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { startWatching, type AfterNavigationHook, type WatchForNewVersionOptions } from './watchForNewVersion'

const INTERVAL = 60_000

let deployedVersion: string | Error
let fetchMock: Mock<typeof fetch>
let reload: Mock<() => void>
let visibility: DocumentVisibilityState
let stop: () => void

function fakeRouter() {
    const hooks = new Set<AfterNavigationHook>()
    let current = '/'
    let next = 0
    const run = (path: string, failure?: unknown) => {
        const from = { path: current }
        if (!failure) {
            current = path
        }
        hooks.forEach((hook) => hook({ path }, from, failure))
    }
    return {
        afterEach(hook: AfterNavigationHook) {
            hooks.add(hook)
            return () => hooks.delete(hook)
        },
        navigate(path = `/page-${++next}`) {
            run(path)
        },
        abort(path: string) {
            run(path, new Error('navigation aborted'))
        },
        replaceQuery() {
            run(current)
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

    it.each([
        ['/app', 'http://localhost:3000/app/version.json'],
        ['/app/', 'http://localhost:3000/app/version.json'],
        ['./', 'http://localhost:3000/shop/version.json'],
        ['', 'http://localhost:3000/shop/version.json'],
    ])('fetches version.json under the base path %j without the HTTP cache', async (basePath, expected) => {
        document.head.innerHTML = '<base href="http://localhost:3000/shop/">'
        watch({ basePath })

        await vi.advanceTimersByTimeAsync(INTERVAL)

        expect(fetchMock).toHaveBeenCalledWith(expected, expect.objectContaining({ cache: 'no-store' }))
    })

    it('does not reload on a navigation that was aborted, cancelled or duplicated', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')

        router.abort('/elsewhere')

        expect(reload).not.toHaveBeenCalled()
    })

    it('does not reload when only the query or hash of the current route changes', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')

        router.replaceQuery()
        expect(reload).not.toHaveBeenCalled()

        router.navigate('/elsewhere')
        expect(reload).toHaveBeenCalledOnce()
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

    it('reloads at once when a lazy chunk of this build is gone, and prevents the error it reloads for', () => {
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

        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)
        expect(event.defaultPrevented).toBe(false)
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

    it('leaves a chunk error to the app when this tab already reloaded for it', () => {
        watch()
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        stop()

        watch()
        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)

        expect(event.defaultPrevented).toBe(false)
        expect(reload).toHaveBeenCalledOnce()
    })

    it('still reloads for a real deploy after a chunk-error reload brought back the same build', async () => {
        watch()
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        stop()

        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')
        router.navigate()

        expect(reload).toHaveBeenCalledTimes(2)
    })

    it('stops after one round when two versions alternate', async () => {
        const reloadRound = async (running: string, deployed: string) => {
            const router = fakeRouter()
            watch({ router, version: running })
            await deployAndCheck(deployed)
            router.navigate()
            stop()
        }

        await reloadRound('v1', 'v2')
        await reloadRound('v2', 'v1')
        await reloadRound('v1', 'v2')
        await reloadRound('v2', 'v1')

        expect(reload).toHaveBeenCalledTimes(2)
    })

    it('reloads without the loop guard when sessionStorage is blocked', async () => {
        vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
            throw new DOMException('The operation is insecure.', 'SecurityError')
        })
        const router = fakeRouter()
        watch({ router })

        await deployAndCheck('v2')
        router.navigate()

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

    it('stop() cancels a check in flight, so its late answer does not reload', async () => {
        let answer: (response: Response) => void = () => {}
        let signal: AbortSignal | undefined
        fetchMock.mockImplementation((_, init) => {
            signal = init?.signal ?? undefined
            return new Promise<Response>((resolve) => (answer = resolve))
        })
        visibility = 'hidden'
        watch()

        await vi.advanceTimersByTimeAsync(INTERVAL)
        stop()
        answer(new Response(JSON.stringify({ version: 'v2' }), { status: 200 }))
        await vi.advanceTimersByTimeAsync(0)

        expect(signal?.aborted).toBe(true)
        expect(reload).not.toHaveBeenCalled()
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
