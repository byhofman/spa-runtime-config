export interface BuildIdSources {
    explicit?: string
    env: Record<string, string | undefined>
    gitCommit: () => string | undefined
    now: () => Date
}

export function resolveBuildId({ explicit, env, gitCommit, now }: BuildIdSources): string {
    if (explicit) {
        return explicit
    }
    if (env.GITHUB_REF_TYPE === 'tag' && env.GITHUB_REF_NAME) {
        return env.GITHUB_REF_NAME
    }
    if (env.GITHUB_SHA) {
        return env.GITHUB_SHA
    }
    return gitCommit() || now().toISOString()
}
