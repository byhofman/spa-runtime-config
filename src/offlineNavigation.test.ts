import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { startRetrying, type OfflineNavigationOptions } from './offlineNavigation'
import { startWatching } from './watchForNewVersion'

const screen = { template: '<div />' }

let online: boolean
let chunkReachable: boolean
let chunkError: string
let reloadAllowed: boolean
let refuseCosts: boolean
let answer: () => Promise<Response>
let fetchMock: Mock<typeof fetch>
let router: Router
let sayOffline: Mock<() => void>
let opened: Mock<() => void>
let failed: Mock<() => void>
let page: { href: string; assign: Mock<(href: string | URL) => void>; replace: Mock<(href: string | URL) => void>; reload: Mock<() => void> }
let loadCosts: (() => Promise<unknown>) | undefined
let stop: () => void

const versionFile = async () => new Response(JSON.stringify({ version: 'v1' }), { status: 200 })
const siteDown = async (): Promise<Response> => {
    throw new TypeError('Failed to fetch')
}
function preloadError(): Error {
    const error = new TypeError(chunkError)
    window.dispatchEvent(Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error }))
    return error
}
const settle = () => vi.advanceTimersByTimeAsync(0)
const tap = (path: string) => router.push(path).catch(() => undefined)

function start(options: Partial<OfflineNavigationOptions> = {}) {
    stop = startRetrying(router, { sayOffline, opened, failed, canReload: () => reloadAllowed, ...options }, page)
}

async function comeOnline(chunk: { reachable: boolean } = { reachable: false }) {
    online = true
    chunkReachable = chunk.reachable
    window.dispatchEvent(new Event('online'))
    await settle()
}

beforeEach(async () => {
    vi.useFakeTimers()
    online = false
    chunkReachable = false
    chunkError = 'Failed to fetch dynamically imported module: https://app.test/assets/CostsView-a1b2.js'
    reloadAllowed = true
    refuseCosts = false
    loadCosts = undefined
    answer = versionFile
    fetchMock = vi.fn<typeof fetch>(() => answer())
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    router = createRouter({
        history: createMemoryHistory(),
        routes: [
            { path: '/', component: screen },
            { path: '/cached', component: screen },
            { path: '/costs', name: 'costs', component: () => loadCosts?.() ?? (chunkReachable ? Promise.resolve(screen) : Promise.reject(preloadError())) },
            { path: '/old-costs', redirect: '/costs' },
            { path: '/:unknown(.*)*', component: () => Promise.reject(preloadError()) },
            { path: '/broken', component: () => Promise.reject(new Error('Cannot read properties of undefined')) },
        ],
    })
    router.beforeEach((to) => !(refuseCosts && to.path === '/costs'))
    await router.push('/')
    sayOffline = vi.fn()
    opened = vi.fn()
    failed = vi.fn()
    page = { href: 'http://localhost:3000/', assign: vi.fn(), replace: vi.fn(), reload: vi.fn() }
    start()
})

afterEach(() => {
    stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('retryOfflineNavigation', () => {
    it.each([
        ['Chromium', 'Failed to fetch dynamically imported module: https://app.test/assets/PlanView-9f.js'],
        ['Firefox', 'error loading dynamically imported module: https://app.test/assets/PlanView-9f.js'],
        ['Safari', 'Importing a module script failed.'],
        ['Vite', 'Unable to preload CSS for /assets/PlanView-9f.css'],
    ])('says the device is offline and stays where it was, from the error of %s', async (_source, message) => {
        chunkError = message

        await tap('/costs?trip=7')

        expect(sayOffline).toHaveBeenCalledOnce()
        expect(router.currentRoute.value.fullPath).toBe('/')
    })

    it('loads the tapped screen in full once the site answers again', async () => {
        await tap('/costs?trip=7')

        await comeOnline()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs?trip=7')
        expect(page.replace).not.toHaveBeenCalled()
        expect(page.reload).not.toHaveBeenCalled()
    })

    it.each(['//evil.example/x', '/\\evil.example/x'])('stays on this site for the path %s', async (path) => {
        await tap(path)
        expect(sayOffline).toHaveBeenCalledOnce()

        await comeOnline()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000//evil.example/x')
    })

    it('keeps the address of an app shell that has its own scheme', async () => {
        page.href = 'app://localhost/'
        await tap('/costs')

        await comeOnline()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('app://localhost/costs')
    })

    it('asks for version.json under the base path', async () => {
        stop()
        start({ basePath: '/shop' })
        await tap('/costs')

        await comeOnline()

        expect(fetchMock).toHaveBeenCalledWith('http://localhost:3000/shop/version.json', expect.objectContaining({ cache: 'no-store' }))
    })

    it.each([
        ['replace()', () => router.replace('/costs')],
        ['push() with replace', () => router.push({ path: '/costs', replace: true })],
        ['a redirect of replace()', () => router.replace('/old-costs')],
    ])('replaces the entry after %s', async (_way, navigate) => {
        await navigate().catch(() => undefined)

        await comeOnline()

        expect(page.replace).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
        expect(page.assign).not.toHaveBeenCalled()
    })

    it('adds an entry for a push after an earlier replace of the same screen', async () => {
        await router.replace('/costs').catch(() => undefined)
        await tap('/costs')

        await comeOnline()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
    })

    it('opens the screen in place rather than load over what is still on screen', async () => {
        reloadAllowed = false
        await router.push('/cached')
        await router.replace('/costs').catch(() => undefined)

        await comeOnline({ reachable: true })

        expect(router.currentRoute.value.fullPath).toBe('/costs')
        expect(opened).toHaveBeenCalledOnce()
        expect(failed).not.toHaveBeenCalled()
        expect(page.assign).not.toHaveBeenCalled()
        router.back()
        await settle()
        expect(router.currentRoute.value.fullPath).toBe('/')
    })

    it.each([
        ['does not answer', siteDown],
        ['answers with an error', async () => new Response('{"version":"v1"}', { status: 503 })],
        ['is a sign-in page of the network', async () => new Response('<html></html>', { status: 200 })],
    ])('says so once more when the site %s yet, and opens the screen once it does', async (_state, reply) => {
        answer = reply
        await tap('/costs')

        await comeOnline()
        expect(sayOffline).toHaveBeenCalledTimes(2)
        expect(page.assign).not.toHaveBeenCalled()

        answer = versionFile
        await vi.advanceTimersByTimeAsync(5_000)
        expect(page.assign).toHaveBeenCalledOnce()
        expect(sayOffline).toHaveBeenCalledTimes(2)
    })

    it('waits twice as long after every failed try, up to a minute', async () => {
        answer = siteDown
        await tap('/costs')
        await comeOnline()

        for (const wait of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
            fetchMock.mockClear()
            await vi.advanceTimersByTimeAsync(wait - 1)
            expect(fetchMock).not.toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(1)
            expect(fetchMock).toHaveBeenCalledOnce()
        }
    })

    it('does not take the person back to it after they went somewhere else, even when they returned', async () => {
        await tap('/costs')
        await router.push('/cached')
        await router.push('/')

        await comeOnline({ reachable: true })

        expect(router.currentRoute.value.fullPath).toBe('/')
        expect(page.assign).not.toHaveBeenCalled()
        expect(opened).not.toHaveBeenCalled()
    })

    it('drops the attempt when the person moves on while the site is being asked', async () => {
        let respond: (response: Response) => void = () => {}
        answer = () => new Promise((resolve) => (respond = resolve))
        await tap('/costs')
        await comeOnline({ reachable: true })

        await router.push('/cached')
        respond(await versionFile())
        await settle()

        expect(page.assign).not.toHaveBeenCalled()
        expect(router.currentRoute.value.fullPath).toBe('/cached')
    })

    it('says the screen did not open when trying it in place fails', async () => {
        reloadAllowed = false
        await tap('/costs')

        await comeOnline()

        expect(failed).toHaveBeenCalledOnce()
        expect(console.error).toHaveBeenCalledOnce()
        expect(opened).not.toHaveBeenCalled()
    })

    it('does not count a navigation a guard stopped as opened', async () => {
        reloadAllowed = false
        await tap('/costs')
        refuseCosts = true

        await comeOnline({ reachable: true })

        expect(failed).toHaveBeenCalledOnce()
        expect(opened).not.toHaveBeenCalled()
    })

    it('leaves a failed chunk while online to the version watcher', async () => {
        online = true

        await tap('/costs')

        expect(sayOffline).not.toHaveBeenCalled()
        expect(console.error).toHaveBeenCalledOnce()
    })

    it('does not blame the connection for a screen that is broken', async () => {
        await tap('/broken')

        expect(sayOffline).not.toHaveBeenCalled()
        expect(console.error).toHaveBeenCalledOnce()
    })

    it.each([
        ['while the site is being asked', () => new Promise<Response>(() => {})],
        ['between two tries', siteDown],
    ])('still opens the screen after a second tap on it %s', async (_moment, reply) => {
        answer = reply
        await tap('/costs')
        await comeOnline()
        expect(page.assign).not.toHaveBeenCalled()

        answer = versionFile
        await tap('/costs')
        await settle()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
    })

    it('ignores a screen the person already left when its code fails late', async () => {
        let fail: (error: Error) => void = () => {}
        loadCosts = () => new Promise((_resolve, reject) => (fail = reject))
        const left = tap('/costs')
        await settle()
        await router.push('/cached')
        fail(preloadError())
        await left

        await comeOnline()

        expect(sayOffline).not.toHaveBeenCalled()
        expect(page.assign).not.toHaveBeenCalled()
    })

    it('opens a screen tapped offline whose code fails only after the connection is back', async () => {
        let fail: (error: Error) => void = () => {}
        loadCosts = () => new Promise((_resolve, reject) => (fail = reject))
        const tapped = tap('/costs')
        await settle()
        await comeOnline()

        fail(preloadError())
        await tapped
        await settle()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
    })

    it('opens a screen whose code failed because the connection dropped and came back', async () => {
        online = true
        let fail: (error: Error) => void = () => {}
        loadCosts = () => new Promise((_resolve, reject) => (fail = reject))
        const tapped = tap('/costs')
        await settle()
        window.dispatchEvent(new Event('offline'))
        window.dispatchEvent(new Event('online'))

        fail(preloadError())
        await tapped
        await settle()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
    })

    it('opens a screen that failed on back', async () => {
        chunkReachable = true
        await router.push('/costs')
        await router.push('/cached')
        router.removeRoute('costs')
        router.addRoute({ path: '/costs', component: () => Promise.reject(preloadError()) })
        router.back()
        await settle()
        expect(sayOffline).toHaveBeenCalledOnce()

        await comeOnline()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
    })

    it('says nothing of a retry in place that the person left', async () => {
        reloadAllowed = false
        await tap('/costs')
        loadCosts = () => new Promise(() => {})
        await comeOnline()

        await router.push('/cached')
        await settle()

        expect(opened).not.toHaveBeenCalled()
        expect(failed).not.toHaveBeenCalled()
    })

    it.each([
        ['the person left', () => router.push('/cached')],
        ['was stopped', async () => stop()],
    ])('says nothing of a retry in place that %s before its code failed', async (_reason, end) => {
        reloadAllowed = false
        await tap('/costs')
        let fail: (error: Error) => void = () => {}
        loadCosts = () => new Promise((_resolve, reject) => (fail = reject))
        await comeOnline()

        await end()
        fail(preloadError())
        await settle()

        expect(opened).not.toHaveBeenCalled()
        expect(failed).not.toHaveBeenCalled()
    })

    it.each([
        ['#/costs', 'http://localhost:3000/#/'],
        ['/costs#total', 'http://localhost:3000/costs#total'],
    ])('reloads the page when going to %s from %s would only move the hash', async (href, current) => {
        page.href = current
        const resolve = router.resolve.bind(router)
        vi.spyOn(router, 'resolve').mockImplementation((to) => ({ ...resolve(to as string), href }))
        await tap('/costs')

        await comeOnline()

        expect(page.assign).toHaveBeenCalledExactlyOnceWith(new URL(href, current).href)
        expect(page.reload).toHaveBeenCalledOnce()
        expect(page.assign.mock.invocationCallOrder[0]).toBeLessThan(page.reload.mock.invocationCallOrder[0]!)
    })

    describe('beside the version watcher', () => {
        let reload: Mock<() => void>
        let stopWatching: () => void

        beforeEach(() => {
            reload = vi.fn()
            stopWatching = startWatching({ router, version: 'v1' }, reload)
        })
        afterEach(() => stopWatching())

        it('only the retry acts when the screen fails again online', async () => {
            await tap('/costs')
            online = true

            await tap('/costs')
            await settle()

            expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
            expect(reload).not.toHaveBeenCalled()
        })

        it('no reload follows a failed retry in place, and the next tap loads the screen once that is allowed', async () => {
            reloadAllowed = false
            await tap('/costs')
            await comeOnline()
            expect(failed).toHaveBeenCalledOnce()

            reloadAllowed = true
            await router.push('/cached')
            await settle()
            expect(reload).not.toHaveBeenCalled()

            await tap('/costs')
            await settle()
            expect(page.assign).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/costs')
            expect(reload).not.toHaveBeenCalled()
        })

        it('the watcher still reloads for a chunk that is gone from the server', async () => {
            online = true

            await tap('/costs')
            await settle()

            expect(reload).toHaveBeenCalledOnce()
            expect(page.assign).not.toHaveBeenCalled()
        })
    })

    it('stop() drops a check under way', async () => {
        let respond: (response: Response) => void = () => {}
        answer = () => new Promise((resolve) => (respond = resolve))
        await tap('/costs')
        await comeOnline()

        stop()
        respond(await versionFile())
        await settle()

        expect(page.assign).not.toHaveBeenCalled()
    })

    it('stop() ends a waiting retry and restores the router', async () => {
        stop()
        const { push, replace } = router
        start()
        answer = siteDown
        await tap('/costs')
        await comeOnline()
        fetchMock.mockClear()

        stop()
        await vi.advanceTimersByTimeAsync(60_000)
        window.dispatchEvent(new Event('online'))
        await settle()

        expect(fetchMock).not.toHaveBeenCalled()
        expect(router.push).toBe(push)
        expect(router.replace).toBe(replace)
        online = false
        await tap('/costs')
        expect(sayOffline).toHaveBeenCalledTimes(2)
    })
})
