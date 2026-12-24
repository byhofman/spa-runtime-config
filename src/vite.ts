import { execFileSync } from 'node:child_process'
import type { Plugin } from 'vite'
import { resolveBuildId } from './buildId'
import { BUILD_ID_META_NAME, VERSION_FILE_NAME } from './buildIdMeta'

export interface VersionFileOptions {
    /** Build id to use instead of the tag, commit or build time. */
    version?: string
}

export function versionFile(options: VersionFileOptions = {}): Plugin {
    const buildId = resolveBuildId({
        explicit: options.version,
        env: process.env,
        gitCommit: readGitCommit,
        now: () => new Date(),
    })
    let isBuild = false

    return {
        name: '@byhofman/spa-runtime-config:version-file',
        config() {
            return { define: { 'import.meta.env.VITE_APP_BUILD_ID': JSON.stringify(buildId) } }
        },
        configResolved(config) {
            isBuild = config.command === 'build'
        },
        transformIndexHtml() {
            // Only a built page is marked: without the marker watchForNewVersion stays idle, so dev never polls.
            if (!isBuild) {
                return
            }
            return [{ tag: 'meta', attrs: { name: BUILD_ID_META_NAME, content: buildId }, injectTo: 'head' }]
        },
        generateBundle() {
            this.emitFile({
                type: 'asset',
                fileName: VERSION_FILE_NAME,
                source: `${JSON.stringify({ version: buildId })}\n`,
            })
        },
    }
}

function readGitCommit(): string | undefined {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
        return undefined
    }
}
