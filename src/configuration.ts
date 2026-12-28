import { resolveSiteUrl } from './siteFile'

type Config = Record<string, unknown>

interface Loaded {
    values: Config
    failure?: unknown
}

export interface LoadConfigurationOptions {
    basePath?: string
    localOverride?: boolean
}

const CONFIG_FILE = 'application.config.json'
const LOCAL_CONFIG_FILE = 'application.config.local.json'
const LOAD_TIMEOUT_MS = 10_000

const files = new Map<string, Promise<Loaded>>()

export async function getConfigurationValue<T>(key: string, basePath = '/'): Promise<T> {
    const { values, failure } = await loadFiles(basePath, true)
    const value = getDeep(values, key)

    if (value === undefined) {
        if (failure !== undefined) {
            throw new Error(`Configuration could not be loaded, so there is no value for: ${key}`, { cause: failure })
        }
        throw new Error(`Key does not exist in AppConfiguration: ${key}`)
    }

    return value as T
}

export async function loadConfiguration<T extends object>(defaults: T, options: LoadConfigurationOptions = {}): Promise<T> {
    const { values } = await loadFiles(options.basePath ?? '/', options.localOverride ?? true)
    const filled = Object.entries(values).filter(([, value]) => value !== null && value !== '')
    return { ...defaults, ...Object.fromEntries(filled) }
}

export function clearConfigCache(basePath = '/'): void {
    files.delete(configUrl(CONFIG_FILE, basePath))
    files.delete(configUrl(LOCAL_CONFIG_FILE, basePath))
}

async function loadFiles(basePath: string, localOverride: boolean): Promise<Loaded> {
    if (typeof window === 'undefined') {
        return { values: {} }
    }
    const localUrl = configUrl(LOCAL_CONFIG_FILE, basePath)
    const [deployed, local] = await Promise.all<Loaded>([
        loadOnce(configUrl(CONFIG_FILE, basePath), false),
        localOverride ? loadOnce(localUrl, true) : { values: {} },
    ])
    if (deployed.failure !== undefined) {
        files.delete(localUrl)
    }
    const values = JSON.parse(JSON.stringify({ ...deployed.values, ...local.values })) as Config
    return { values, failure: deployed.failure ?? local.failure }
}

function configUrl(fileName: string, basePath: string): string {
    return resolveSiteUrl(fileName, basePath || '/')
}

function loadOnce(url: string, mayBeAbsent: boolean): Promise<Loaded> {
    const known = files.get(url)
    if (known) {
        return known
    }
    const loading = loadFile(url, mayBeAbsent).catch((failure: unknown): Loaded => {
        console.error(`Error fetching configuration file ${url}`, failure)
        if (files.get(url) === loading) {
            files.delete(url)
        }
        return { values: {}, failure }
    })
    files.set(url, loading)
    return loading
}

async function loadFile(url: string, mayBeAbsent: boolean): Promise<Loaded> {
    const attempt = new AbortController()
    const timer = setTimeout(() => attempt.abort(new Error(`No answer within ${LOAD_TIMEOUT_MS} ms`)), LOAD_TIMEOUT_MS)
    try {
        const response = await fetch(url, { cache: 'no-cache', signal: attempt.signal }).catch((failure: unknown) => {
            // An iOS shell fails the request for a file it does not have, instead of answering 404.
            if (mayBeAbsent) {
                return undefined
            }
            throw failure
        })
        if (!response || response.status === 404) {
            return { values: {} }
        }
        if (!response.ok) {
            throw new Error(`Status ${response.status}`)
        }
        const contentType = response.headers.get('content-type')
        if (!contentType?.includes('application/json')) {
            // A host that answers every unknown path with index.html has no local file.
            if (mayBeAbsent) {
                return { values: {} }
            }
            throw new Error(`Invalid Content-Type: ${contentType}`)
        }
        const values: unknown = await response.json()
        if (values === null || typeof values !== 'object' || Array.isArray(values)) {
            throw new Error('Not a JSON object')
        }
        return { values: values as Config }
    } finally {
        clearTimeout(timer)
    }
}

function getDeep(config: Config, path: string): unknown {
    return path.split('.').reduce<unknown>((value, key) => {
        if (value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)) {
            return (value as Config)[key]
        }
        return undefined
    }, config)
}
