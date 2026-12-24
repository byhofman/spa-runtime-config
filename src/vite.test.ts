// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, createServer } from 'vite'
import { versionFile } from './vite'

const INDEX_HTML = '<html><head></head><body><script type="module" src="/main.js"></script></body></html>'
const META = '<meta name="app-build-id" content="v9.9.9">'

let root: string

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'version-file-'))
    await writeFile(join(root, 'index.html'), INDEX_HTML)
    await writeFile(join(root, 'main.js'), 'document.title = "app"\n')
})

afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

async function buildApp(mode?: string) {
    await build({ root, mode, logLevel: 'silent', configFile: false, plugins: [versionFile({ version: 'v9.9.9' })] })
    return join(root, 'dist')
}

describe('versionFile', () => {
    it('writes version.json and marks index.html on a build', async () => {
        const dist = await buildApp()

        expect(JSON.parse(await readFile(join(dist, 'version.json'), 'utf8'))).toEqual({ version: 'v9.9.9' })
        expect(await readFile(join(dist, 'index.html'), 'utf8')).toContain(META)
    })

    it('neither writes version.json nor marks index.html on a prototype-mode build', async () => {
        const dist = await buildApp('prototype')

        expect(existsSync(join(dist, 'version.json'))).toBe(false)
        expect(await readFile(join(dist, 'index.html'), 'utf8')).not.toContain('app-build-id')
    })

    it('does not mark index.html on the dev server', async () => {
        const server = await createServer({
            root,
            logLevel: 'silent',
            configFile: false,
            server: { middlewareMode: true, ws: false },
            plugins: [versionFile({ version: 'v9.9.9' })],
        })
        try {
            expect(await server.transformIndexHtml('/index.html', INDEX_HTML)).not.toContain('app-build-id')
        } finally {
            await server.close()
        }
    })
})
