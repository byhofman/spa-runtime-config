export function resolveSiteUrl(fileName: string, basePath: string): string {
    const base = new URL(basePath, document.baseURI)
    base.pathname = base.pathname.replace(/\/*$/, '/')
    return new URL(fileName, base).href
}
