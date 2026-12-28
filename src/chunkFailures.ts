const CHUNK_LOAD_FAILURES = [
    'Failed to fetch dynamically imported module', // Chromium
    'error loading dynamically imported module', // Firefox
    'Importing a module script failed', // Safari
    'Unable to preload CSS', // Vite, for the screen's stylesheet
]

/** Failures `retryOfflineNavigation` deals with itself, so the version watcher does not reload for them. */
export const retriedFailures = new WeakSet<Error>()

export function isChunkLoadFailure(error: unknown): error is Error {
    return error instanceof Error && CHUNK_LOAD_FAILURES.some((failure) => error.message.includes(failure))
}
