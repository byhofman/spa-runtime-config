// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { versionFile } from './vite'

let root: string | undefined

afterEach(async () => {
    if (root) {
        await rm(root, { recursive: true, force: true })
    }
})

describe('versionFile', () => {
    it('writes version.json, marks index.html and defines the build id for the app', async () => {
        root = await mkdtemp(join(tmpdir(), 'version-file-'))
        await writeFile(join(root, 'index.html'), '<html><head></head><body><script type="module" src="/main.js"></script></body></html>')
        await writeFile(join(root, 'main.js'), 'document.title = import.meta.env.VITE_APP_BUILD_ID\n')

        await build({ root, logLevel: 'silent', configFile: false, plugins: [versionFile({ version: 'v9.9.9' })] })

        const dist = join(root, 'dist')
        expect(JSON.parse(await readFile(join(dist, 'version.json'), 'utf8'))).toEqual({ version: 'v9.9.9' })
        expect(await readFile(join(dist, 'index.html'), 'utf8')).toContain('<meta name="app-build-id" content="v9.9.9">')
        const [script] = (await readdir(join(dist, 'assets'))).filter((file) => file.endsWith('.js'))
        expect(await readFile(join(dist, 'assets', script), 'utf8')).toContain('document.title=`v9.9.9`')
    })
})
