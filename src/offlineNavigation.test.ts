import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { startRetrying, type OfflineNavigationOptions } from './offlineNavigation'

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
let load: Mock<(href: string, replace: boolean) => void>
let stop: () => void

const versionFile = async () => new Response(JSON.stringify({ version: 'v1' }), { status: 200 })
const siteDown = async (): Promise<Response> => {
    throw new TypeError('Failed to fetch')
}
const settle = () => vi.advanceTimersByTimeAsync(0)
const tap = (path: string) => router.push(path).catch(() => undefined)

function start(options: Partial<OfflineNavigationOptions> = {}) {
    stop = startRetrying(router, { sayOffline, opened, failed, canReload: () => reloadAllowed, ...options }, load)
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
            { path: '/costs', component: () => (chunkReachable ? Promise.resolve(screen) : Promise.reject(new TypeError(chunkError))) },
            { path: '/old-costs', redirect: '/costs' },
            { path: '/broken', component: () => Promise.reject(new Error('Cannot read properties of undefined')) },
        ],
    })
    router.beforeEach((to) => !(refuseCosts && to.path === '/costs'))
    await router.push('/')
    sayOffline = vi.fn()
    opened = vi.fn()
    failed = vi.fn()
    load = vi.fn()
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

        expect(load).toHaveBeenCalledExactlyOnceWith('/costs?trip=7', false)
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

        expect(load).toHaveBeenCalledExactlyOnceWith('/costs', true)
    })

    it('adds an entry for a push after an earlier replace of the same screen', async () => {
        await router.replace('/costs').catch(() => undefined)
        await tap('/costs')

        await comeOnline()

        expect(load).toHaveBeenCalledExactlyOnceWith('/costs', false)
    })

    it('opens the screen in place rather than load over what is still on screen', async () => {
        reloadAllowed = false
        await router.push('/cached')
        await router.replace('/costs').catch(() => undefined)

        await comeOnline({ reachable: true })

        expect(router.currentRoute.value.fullPath).toBe('/costs')
        expect(opened).toHaveBeenCalledOnce()
        expect(failed).not.toHaveBeenCalled()
        expect(load).not.toHaveBeenCalled()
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
        expect(load).not.toHaveBeenCalled()

        answer = versionFile
        await vi.advanceTimersByTimeAsync(5_000)
        expect(load).toHaveBeenCalledOnce()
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
        expect(load).not.toHaveBeenCalled()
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

        expect(load).not.toHaveBeenCalled()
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
