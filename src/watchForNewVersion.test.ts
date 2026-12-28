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
    const watcher = startWatching({ version: 'v1', interval: INTERVAL, ...options }, reload)
    stop = watcher
    return watcher
}

function goOffline() {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
}

function setVisibility(state: DocumentVisibilityState) {
    visibility = state
    document.dispatchEvent(new Event('visibilitychange'))
}

const settle = () => vi.advanceTimersByTimeAsync(0)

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
        await settle()
        setVisibility('hidden')
        await settle()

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
        await settle()
        expect(reload).not.toHaveBeenCalled()

        router.navigate('/elsewhere')
        await settle()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('gives up on a regular check that hangs, so a later one still finds the new version', async () => {
        const router = fakeRouter()
        watch({ router })
        fetchMock.mockImplementationOnce((_, init) => new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))
        }))

        await vi.advanceTimersByTimeAsync(INTERVAL)
        window.dispatchEvent(new Event('focus'))
        expect(fetchMock).toHaveBeenCalledOnce()

        await vi.advanceTimersByTimeAsync(5000)
        deployedVersion = 'v2'
        window.dispatchEvent(new Event('focus'))
        await settle()
        router.navigate()
        await settle()

        expect(reload).toHaveBeenCalledOnce()
    })

    it('waits for the next route change before reloading', async () => {
        const router = fakeRouter()
        watch({ router })

        await deployAndCheck('v2')
        expect(reload).not.toHaveBeenCalled()

        router.navigate()
        await settle()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('reloads when the page is hidden after a new version was found', async () => {
        watch()

        await deployAndCheck('v2')
        expect(reload).not.toHaveBeenCalled()

        setVisibility('hidden')
        await settle()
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
        await settle()
        setVisibility('hidden')
        await settle()
        expect(reload).not.toHaveBeenCalled()

        unsaved = false
        router.navigate()
        await settle()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('reloads as soon as the site answers when a lazy chunk of this build is gone, and leaves the error to the app', async () => {
        watch()

        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)
        await settle()

        expect(event.defaultPrevented).toBe(false)
        expect(reload).toHaveBeenCalledOnce()
    })

    it('defers the chunk-error reload to the next safe moment while canReload says no', async () => {
        let unsaved = true
        const router = fakeRouter()
        watch({ router, canReload: () => !unsaved })

        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)
        await settle()
        expect(event.defaultPrevented).toBe(false)
        expect(reload).not.toHaveBeenCalled()

        unsaved = false
        router.navigate()
        await settle()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('does not reload a second time when the reloaded page still runs the same build', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')
        router.navigate()
        await settle()
        stop()

        const reloadedRouter = fakeRouter()
        watch({ router: reloadedRouter })
        await vi.advanceTimersByTimeAsync(INTERVAL)
        reloadedRouter.navigate()
        await settle()

        expect(reload).toHaveBeenCalledOnce()
    })

    it('leaves a chunk error to the app when this tab already reloaded for it', async () => {
        watch()
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        await settle()
        stop()

        watch()
        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)
        await settle()

        expect(event.defaultPrevented).toBe(false)
        expect(reload).toHaveBeenCalledOnce()
    })

    it('still reloads for a real deploy after a chunk-error reload brought back the same build', async () => {
        watch()
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))
        await settle()
        stop()

        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')
        router.navigate()
        await settle()

        expect(reload).toHaveBeenCalledTimes(2)
    })

    it('stops after one round when two versions alternate', async () => {
        const reloadRound = async (running: string, deployed: string) => {
            const router = fakeRouter()
            watch({ router, version: running })
            await deployAndCheck(deployed)
            router.navigate()
            await settle()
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
        await settle()

        expect(reload).toHaveBeenCalledOnce()
    })

    it('ignores a failed fetch and finds the new version on the next check', async () => {
        const router = fakeRouter()
        watch({ router })

        deployedVersion = new Error('offline')
        await vi.advanceTimersByTimeAsync(INTERVAL)
        router.navigate()
        await settle()
        expect(reload).not.toHaveBeenCalled()

        await deployAndCheck('v2')
        router.navigate()
        await settle()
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
        await settle()

        expect(reload).not.toHaveBeenCalled()
    })

    it('reads the running build id from the meta tag the plugin writes', async () => {
        document.head.innerHTML = '<meta name="app-build-id" content="v2">'
        stop = startWatching({ interval: INTERVAL }, reload)

        await deployAndCheck('v2')
        setVisibility('hidden')
        await settle()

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
        await settle()
        setVisibility('hidden')
        await settle()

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
        await settle()
        setVisibility('hidden')
        await settle()

        expect(fetchMock).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
        expect(router.hookCount).toBe(0)
    })

    it('never reloads while the browser is offline, and leaves a chunk error to the app', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')
        goOffline()

        router.navigate()
        await settle()
        setVisibility('hidden')
        await settle()
        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)
        await settle()

        expect(event.defaultPrevented).toBe(false)
        expect(reload).not.toHaveBeenCalled()
    })

    it('does not reload the same build for a chunk that failed to load offline', async () => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        const router = fakeRouter()
        watch({ router })
        window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }))

        online.mockReturnValue(true)
        router.navigate()
        await settle()
        setVisibility('hidden')
        await settle()

        expect(reload).not.toHaveBeenCalled()
    })

    it('reloads only when the version file answers at that moment, and takes the next moment once it does', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')

        deployedVersion = new Error('site down')
        router.navigate()
        await settle()
        setVisibility('hidden')
        await settle()
        expect(reload).not.toHaveBeenCalled()

        deployedVersion = 'v2'
        router.navigate()
        await settle()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('does not reload for a chunk error while the site does not answer', async () => {
        watch()
        deployedVersion = new Error('site down')

        const event = new Event('vite:preloadError', { cancelable: true })
        window.dispatchEvent(event)
        await settle()

        expect(event.defaultPrevented).toBe(false)
        expect(reload).not.toHaveBeenCalled()
    })

    it('drops a found version that was rolled back before the reload, and finds the next deploy', async () => {
        const router = fakeRouter()
        watch({ router })
        await deployAndCheck('v2')

        deployedVersion = 'v1'
        router.navigate()
        await settle()
        expect(reload).not.toHaveBeenCalled()

        await deployAndCheck('v3')
        router.navigate()
        await settle()
        expect(reload).toHaveBeenCalledOnce()
    })

    it('safeMoment() reloads a page that never navigates once a new version is known and the site answers', async () => {
        const watcher = watch()

        expect(await watcher.safeMoment()).toBe(false)
        await deployAndCheck('v2')
        expect(await watcher.safeMoment()).toBe(true)

        expect(reload).toHaveBeenCalledOnce()
    })

    it('safeMoment() holds while canReload says no, offline, or the site does not answer', async () => {
        let busy = true
        const watcher = watch({ canReload: () => !busy })
        await deployAndCheck('v2')

        expect(await watcher.safeMoment()).toBe(false)
        busy = false
        deployedVersion = new Error('site down')
        expect(await watcher.safeMoment()).toBe(false)
        deployedVersion = 'v2'
        goOffline()
        expect(await watcher.safeMoment()).toBe(false)

        expect(reload).not.toHaveBeenCalled()
    })

    it('a disabled watcher can still be stopped and its safe moment never reloads', async () => {
        const watcher = watch({ disabled: true })

        expect(await watcher.safeMoment()).toBe(false)
        watcher.stop()
        expect(reload).not.toHaveBeenCalled()
    })

    describe('while the check before a reload is under way', () => {
        let answer: (version: string) => void
        const holdTheNextCheck = () => {
            fetchMock.mockImplementationOnce(
                (_, init) =>
                    new Promise<Response>((resolve, reject) => {
                        answer = (version) => resolve(new Response(JSON.stringify({ version }), { status: 200 }))
                        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
                    }),
            )
        }

        it('stop() drops it, so its late answer does not reload', async () => {
            const router = fakeRouter()
            watch({ router })
            await deployAndCheck('v2')
            holdTheNextCheck()

            router.navigate()
            stop()
            answer('v2')
            await settle()

            expect(reload).not.toHaveBeenCalled()
        })

        it('two moments at once share one check and reload once', async () => {
            const router = fakeRouter()
            const watcher = watch({ router })
            await deployAndCheck('v2')
            const checksBefore = fetchMock.mock.calls.length
            holdTheNextCheck()

            router.navigate()
            const moment = watcher.safeMoment()
            answer('v2')

            expect(await moment).toBe(true)
            expect(fetchMock.mock.calls.length - checksBefore).toBe(1)
            expect(reload).toHaveBeenCalledOnce()
        })

        it('does not reload when canReload turns false before the answer comes', async () => {
            let unsaved = false
            const router = fakeRouter()
            watch({ router, canReload: () => !unsaved })
            await deployAndCheck('v2')
            holdTheNextCheck()

            router.navigate()
            unsaved = true
            answer('v2')
            await settle()

            expect(reload).not.toHaveBeenCalled()
        })

        it('does not reload a page hidden at the start that is back in front when the answer comes', async () => {
            watch()
            await deployAndCheck('v2')
            holdTheNextCheck()

            setVisibility('hidden')
            visibility = 'visible'
            answer('v2')
            await settle()

            expect(reload).not.toHaveBeenCalled()
        })

        it('gives up on a check that hangs, and takes the next moment', async () => {
            const router = fakeRouter()
            watch({ router })
            await deployAndCheck('v2')
            holdTheNextCheck()

            router.navigate()
            await vi.advanceTimersByTimeAsync(5000)
            expect(reload).not.toHaveBeenCalled()

            router.navigate()
            await settle()
            expect(reload).toHaveBeenCalledOnce()
        })
    })
})
