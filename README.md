# spa-runtime-config

Runtime pieces every byhofman Vite frontend shares, so no app keeps its own copy:

- **Runtime configuration** — values fetched from static JSON files at runtime, so they change per environment without a rebuild.
- **Reload on a new deploy** — a static web frontend notices a new version on the server and reloads itself at a safe moment.

## Installation

The package is published to GitHub Packages under the `@byhofman` scope. Point the scope at it in the app's `.yarnrc.yml`:

```yaml
npmScopes:
  byhofman:
    npmRegistryServer: "https://npm.pkg.github.com"
```

Then install:

```bash
yarn add @byhofman/spa-runtime-config
```

> GitHub Packages requires authentication even for public packages: a token with the `read:packages` scope, e.g. `npmAuthToken: "${NODE_AUTH_TOKEN:-}"` under `npmRegistries."https://npm.pkg.github.com"` in `.yarnrc.yml`.

## Reload on a new deploy

A web frontend that stays open keeps running the build it loaded. After a deploy it runs old code against a new API, and its lazy chunks may be gone from the server. This part of the package reloads the page into the new build without losing work.

### Usage

`vite.config.ts` — the plugin, from the `/vite` subpath so the browser bundle never pulls in node code:

```ts
import { versionFile } from '@byhofman/spa-runtime-config/vite'

export default defineConfig({
  plugins: [vue(), versionFile()],
})
```

`main.ts`:

```ts
import { watchForNewVersion } from '@byhofman/spa-runtime-config'

const isPrototype = import.meta.env.MODE === 'prototype'

watchForNewVersion({
  router,
  canReload: () => !editor.hasUnsavedChanges,
  disabled: isPrototype,
})
```

### The plugin: `versionFile(options?)`

On `vite build` it writes `version.json` (`{ "version": "<build id>" }`) into the build output and marks `index.html` with `<meta name="app-build-id" content="<build id>">`, which is how the running page knows its own version. It also defines `import.meta.env.VITE_APP_BUILD_ID` for the app's own use (an about screen, error reports); declare it in the app's `ImportMetaEnv` to type it.

The build id is, in order:

1. `options.version`, when given;
2. the tag, on a GitHub Actions tag build (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME`);
3. the commit, on any other GitHub Actions build (`GITHUB_SHA`);
4. the local git commit (`git rev-parse HEAD`);
5. the build time (ISO 8601), when there is no git, e.g. a Docker build without `.git`.

The server must not cache `version.json`; the watcher asks with `cache: 'no-store'`, but a CDN in front should pass it through too.

### The watcher: `watchForNewVersion(options?)`

Fetches `<basePath>version.json` when the window gains focus, when the page becomes visible again, and on an interval. When the deployed version differs from the running one, it reloads at the next safe moment:

- the next route change (`router.afterEach`), or
- the page being hidden (another tab, the app in the background, the screen off).

`canReload()` is asked at each of those moments; while it returns `false` the reload waits for the next one.

A `vite:preloadError` (a lazy chunk of the running build is gone from the server) counts as a new version found. It is the one case that reloads at once, without waiting for a route change: the click that needed the chunk cannot finish, and the next navigation would fail the same way. `canReload()` still applies; the error's default is prevented either way.

| Option | Default | |
|---|---|---|
| `router` | — | Anything with `afterEach(hook)`; a vue-router instance fits as is. Without it, only a hidden page triggers the reload. |
| `canReload` | always `true` | Return `false` while the page holds unsaved state. |
| `disabled` | `false` | Pass the app's prototype flag (`import.meta.env.MODE === 'prototype'` for `vite --mode prototype`). |
| `basePath` | `'/'` | Pass `import.meta.env.BASE_URL` when the app is served from a sub-path. |
| `interval` | 5 minutes | Milliseconds between checks while the page is open. |
| `version` | the `app-build-id` meta tag | The running build id. |

It returns `stop()`, which removes every listener, the interval and the router hook.

### What it never does

- **Never reloads mid-edit.** Only at a route change or when the page is hidden, and never while `canReload()` returns `false`.
- **Never runs in an installed shell.** Capacitor (`Capacitor.isNativePlatform()`) and Tauri (`__TAURI_INTERNALS__` / `__TAURI__`) bundle their assets, so there is nothing to reload into.
- **Never runs in dev or prototype mode.** The plugin marks only built pages, so under `vite` (and `vite --mode prototype`) the watcher finds no build id and stays idle; `disabled` covers a prototype build.
- **Never loops.** If the page that comes back after a reload still runs the build it reloaded away from (a cache, a rollout in progress), it does not reload for it again in that tab.
- **Never surfaces a failed check.** A fetch that fails or returns something other than a version file is ignored and retried at the next trigger.

## Runtime configuration

See [docs/Usage.md](docs/Usage.md) for integration and API reference.

## Development

```bash
yarn install      # install dependencies
yarn build        # type-check + build to dist/
yarn test         # run tests in watch mode
yarn test:run     # run tests once
yarn coverage     # run tests with coverage report
```

## Publishing

The `.github/workflows/publish.yml` pipeline runs on every `v`-prefixed tag push (e.g. `v1.2.0`). It installs dependencies, runs tests, builds the package, and publishes it to GitHub Packages with the version taken from the tag.
