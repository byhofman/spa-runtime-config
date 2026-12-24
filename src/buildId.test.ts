import { describe, it, expect } from 'vitest'
import { resolveBuildId } from './buildId'

const NOW = new Date('2026-12-24T10:00:00.000Z')
const SHA = '0123456789abcdef0123456789abcdef01234567'

function resolve(overrides: Partial<Parameters<typeof resolveBuildId>[0]> = {}) {
    return resolveBuildId({ env: {}, gitCommit: () => 'abc123', now: () => NOW, ...overrides })
}

describe('resolveBuildId', () => {
    it('takes an explicit version over everything else', () => {
        expect(resolve({ explicit: 'custom', env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v1.2.0', GITHUB_SHA: SHA } })).toBe('custom')
    })

    it('takes the tag of a tag build', () => {
        expect(resolve({ env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v1.2.0', GITHUB_SHA: SHA } })).toBe('v1.2.0')
    })

    it('takes the commit of a branch build rather than the branch name', () => {
        expect(resolve({ env: { GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main', GITHUB_SHA: SHA } })).toBe(SHA)
    })

    it('falls back to the local git commit outside CI', () => {
        expect(resolve()).toBe('abc123')
    })

    it('falls back to the build time without git', () => {
        expect(resolve({ gitCommit: () => undefined })).toBe('2026-12-24T10:00:00.000Z')
    })
})
