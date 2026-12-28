import type { NavigationHooks } from './watchForNewVersion'

export function untouchedSinceNavigation(router: NavigationHooks): () => boolean {
    let touched = false
    const touch = () => {
        touched = true
    }
    document.addEventListener('input', touch, true)
    document.addEventListener('change', touch, true)
    router.afterEach((to, from, failure) => {
        if (!failure && to.path !== from.path) {
            touched = false
        }
    })
    return () => !touched
}
