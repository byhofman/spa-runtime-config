import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { clearConfigCache, getConfigurationValue, loadConfiguration } from './configuration'

type Answer = () => Response | Promise<Response>

const DEPLOYED = 'http://localhost:3000/config/application.config.json'
const LOCAL = 'http://localhost:3000/config/application.config.local.json'
const BASE_PATH = '/config'

const json = (body: unknown): Answer => () => Response.json(body)
const status = (code: number): Answer => () => new Response('', { status: code })
const html: Answer = () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
const unreachable: Answer = () => Promise.reject(new TypeError('Failed to fetch'))

let site: Record<string, Answer>
let request: Mock<typeof fetch>
let logged: Mock

const requested = () => request.mock.calls.map(([url]) => url)

beforeEach(() => {
    site = {}
    request = vi.fn<typeof fetch>(async (url) => (site[String(url)] ?? status(404))())
    vi.stubGlobal('fetch', request)
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
    for (const basePath of [BASE_PATH, '/', './', '/other']) {
        clearConfigCache(basePath)
    }
    window.history.replaceState(null, '', '/')
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('getConfigurationValue', () => {
    it('returns a top-level and a nested value', async () => {
        site[DEPLOYED] = json({ apiUrl: 'https://example.com', database: { port: 5432 } })

        expect(await getConfigurationValue('apiUrl', BASE_PATH)).toBe('https://example.com')
        expect(await getConfigurationValue('database.port', BASE_PATH)).toBe(5432)
    })

    it.each(['missing.key', 'apiUrl.length', 'nothing.inside', 'toString', 'database.constructor'])('throws for the key %s', async (key) => {
        site[DEPLOYED] = json({ apiUrl: 'https://example.com', nothing: null, database: {} })

        await expect(getConfigurationValue(key, BASE_PATH)).rejects.toThrow(`Key does not exist in AppConfiguration: ${key}`)
    })

    it('puts the local file over the deployed one, by top-level key', async () => {
        site[DEPLOYED] = json({ apiUrl: 'deployed', timeout: 3000, flags: { a: true, b: true } })
        site[LOCAL] = json({ apiUrl: 'local', flags: { a: false } })

        expect(await getConfigurationValue('apiUrl', BASE_PATH)).toBe('local')
        expect(await getConfigurationValue('timeout', BASE_PATH)).toBe(3000)
        expect(await getConfigurationValue('flags', BASE_PATH)).toEqual({ a: false })
    })

    it('asks for each file once, for keys read together and later', async () => {
        site[DEPLOYED] = json({ a: 1, b: 2 })

        await Promise.all([getConfigurationValue('a', BASE_PATH), getConfigurationValue('b', BASE_PATH)])
        await getConfigurationValue('a', BASE_PATH)

        expect(requested()).toEqual([DEPLOYED, LOCAL])
        expect(request).toHaveBeenCalledWith(DEPLOYED, expect.objectContaining({ cache: 'no-cache' }))
    })

    it.each([
        ['an unreachable site', unreachable],
        ['a server error', status(503)],
        ['a page instead of the file', html],
        ['broken JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
        ['a list', json([])],
        ['null', json(null)],
        ['a text', json('text')],
    ] as [string, Answer][])('says the load failed after %s, and loads again the next time', async (_, answer) => {
        site[DEPLOYED] = answer

        await expect(getConfigurationValue('apiUrl', BASE_PATH)).rejects.toThrow('Configuration could not be loaded')
        expect(logged).toHaveBeenCalledOnce()

        site[DEPLOYED] = json({ apiUrl: 'back' })
        expect(await getConfigurationValue('apiUrl', BASE_PATH)).toBe('back')
    })

    it('gives up on a file that never answers after 10 seconds', async () => {
        vi.useFakeTimers()
        request.mockImplementation((_, init) => new Promise((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
        }))
        const outcome = vi.fn()
        getConfigurationValue('apiUrl', BASE_PATH).catch(outcome)

        await vi.advanceTimersByTimeAsync(9999)
        expect(outcome).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        expect(outcome).toHaveBeenCalledWith(expect.objectContaining({ cause: new Error('No answer within 10000 ms') }))
    })

    it('leaves no timer behind once a file answered', async () => {
        vi.useFakeTimers()

        await loadConfiguration({}, { basePath: BASE_PATH })

        expect(vi.getTimerCount()).toBe(0)
    })

    it.each([['no local file', status(404)], ['no local file in an iOS shell', unreachable], ['a page in place of the local file', html]] as [string, Answer][])(
        'is quiet about %s and does not ask again',
        async (_, answer) => {
            site[DEPLOYED] = json({ apiUrl: 'deployed' })
            site[LOCAL] = answer

            await getConfigurationValue('apiUrl', BASE_PATH)
            await getConfigurationValue('apiUrl', BASE_PATH)

            expect(requested()).toEqual([DEPLOYED, LOCAL])
            expect(logged).not.toHaveBeenCalled()
        },
    )

    it('uses the deployed values when only the local file fails, and asks for only that one again', async () => {
        site[DEPLOYED] = json({ apiUrl: 'deployed' })
        site[LOCAL] = status(500)

        expect(await getConfigurationValue('apiUrl', BASE_PATH)).toBe('deployed')
        await expect(getConfigurationValue('missing', BASE_PATH)).rejects.toThrow('Configuration could not be loaded')

        expect(requested()).toEqual([DEPLOYED, LOCAL, LOCAL])
    })

    it('asks for the local file again after a load that failed as a whole', async () => {
        site[DEPLOYED] = unreachable
        site[LOCAL] = unreachable
        await loadConfiguration({}, { basePath: BASE_PATH })

        site[DEPLOYED] = json({ apiUrl: 'deployed' })
        site[LOCAL] = json({ apiUrl: 'local' })

        expect(await getConfigurationValue('apiUrl', BASE_PATH)).toBe('local')
    })

    it('gives every caller its own copy', async () => {
        site[DEPLOYED] = json({ products: ['a', 'b'] })

        const products = await getConfigurationValue<string[]>('products', BASE_PATH)
        products.pop()

        expect(await getConfigurationValue('products', BASE_PATH)).toEqual(['a', 'b'])
    })

    it('works where browser storage is blocked', async () => {
        vi.stubGlobal('sessionStorage', new Proxy({}, { get: () => { throw new DOMException('denied', 'SecurityError') } }))
        site[DEPLOYED] = json({ apiUrl: 'deployed' })

        expect(await getConfigurationValue('apiUrl', BASE_PATH)).toBe('deployed')
    })

    it.each([
        [undefined, 'http://localhost:3000/application.config.json'],
        ['', 'http://localhost:3000/application.config.json'],
        ['/config/', DEPLOYED],
        ['./', 'http://localhost:3000/app/application.config.json'],
    ])('for the base path %s asks for %s', async (basePath, url) => {
        window.history.replaceState(null, '', '/app/')
        site[url] = json({ apiUrl: 'found' })

        expect(await getConfigurationValue('apiUrl', basePath)).toBe('found')
        clearConfigCache(basePath)
    })
})

describe('loadConfiguration', () => {
    const defaults = { apiUrl: 'default', scope: 'openid', links: {} as Record<string, string> }

    it('fills in the defaults for what the files leave out or leave empty', async () => {
        site[DEPLOYED] = json({ apiUrl: 'deployed', scope: '', links: null })

        expect(await loadConfiguration(defaults, { basePath: BASE_PATH })).toEqual({ apiUrl: 'deployed', scope: 'openid', links: {} })
    })

    it('keeps false and 0', async () => {
        site[DEPLOYED] = json({ on: false, limit: 0 })

        expect(await loadConfiguration({ on: true, limit: 5 }, { basePath: BASE_PATH })).toEqual({ on: false, limit: 0 })
    })

    it('answers with the defaults when the load fails, and loads again the next time', async () => {
        site[DEPLOYED] = unreachable
        expect(await loadConfiguration(defaults, { basePath: BASE_PATH })).toEqual(defaults)

        site[DEPLOYED] = json({ apiUrl: 'back' })
        expect(await loadConfiguration(defaults, { basePath: BASE_PATH })).toEqual({ ...defaults, apiUrl: 'back' })
    })

    it('leaves the local file alone when told to', async () => {
        site[LOCAL] = json({ apiUrl: 'local' })

        expect(await loadConfiguration(defaults, { basePath: BASE_PATH, localOverride: false })).toEqual(defaults)
        expect(requested()).toEqual([DEPLOYED])

        expect(await loadConfiguration(defaults, { basePath: BASE_PATH })).toEqual({ ...defaults, apiUrl: 'local' })
    })

    it('asks at the root of the site by default', async () => {
        await loadConfiguration(defaults)

        expect(requested()).toEqual(['http://localhost:3000/application.config.json', 'http://localhost:3000/application.config.local.json'])
    })
})

describe('clearConfigCache', () => {
    it('makes the next read load both files again', async () => {
        await loadConfiguration({}, { basePath: BASE_PATH })
        clearConfigCache(BASE_PATH)
        await loadConfiguration({}, { basePath: BASE_PATH })

        expect(requested()).toEqual([DEPLOYED, LOCAL, DEPLOYED, LOCAL])
    })

    it('leaves another base path alone', async () => {
        await loadConfiguration({}, { basePath: BASE_PATH })
        clearConfigCache('/other')
        await loadConfiguration({}, { basePath: BASE_PATH })

        expect(request).toHaveBeenCalledTimes(2)
    })

    it('keeps a load that began after it when an older one fails', async () => {
        let failOlder: (reason: Error) => void = () => {}
        site[DEPLOYED] = () => new Promise((_, reject) => { failOlder = reject })
        const older = loadConfiguration(defaultsFor('older'), { basePath: BASE_PATH })

        clearConfigCache(BASE_PATH)
        site[DEPLOYED] = json({ apiUrl: 'newer' })
        await getConfigurationValue('apiUrl', BASE_PATH)
        failOlder(new Error('late'))
        await older
        await getConfigurationValue('apiUrl', BASE_PATH)

        expect(requested().filter((url) => url === DEPLOYED)).toHaveLength(2)
    })
})

function defaultsFor(apiUrl: string) {
    return { apiUrl }
}
