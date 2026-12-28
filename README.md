# spa-runtime-config

Runtime pieces every byhofman Vite frontend shares, so no app keeps its own copy:

- **Runtime configuration** — values fetched from static JSON files at runtime, so they change per environment without a rebuild.
- **Reload on a new deploy** — a static web frontend notices a new version on the server and reloads itself at a safe moment.
- **Offline taps** — a screen whose code never reached the device says so, and opens once the site answers again.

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

watchForNewVersion({
  router,
  canReload: () => !editor.hasUnsavedChanges,
  basePath: import.meta.env.BASE_URL,
})
```

### The plugin: `versionFile(options?)`

On `vite build`, except in prototype mode (`--mode prototype`), it writes `version.json` (`{ "version": "<build id>" }`) into the build output and marks `index.html` with `<meta name="app-build-id" content="<build id>">`, which is how the running page knows its own version.

The build id is, in order:

1. `options.version`, when given;
2. the tag, on a GitHub Actions tag build (`GITHUB_REF_TYPE=tag`, `GITHUB_REF_NAME`);
3. the commit, on any other GitHub Actions build (`GITHUB_SHA`);
4. the local git commit (`git rev-parse HEAD`);
5. the build time (ISO 8601), when there is no git, e.g. a Docker build without `.git`.

The server must not cache `version.json`; the watcher asks with `cache: 'no-store'`, but a CDN in front should pass it through too.

### The watcher: `watchForNewVersion(options?)`

Fetches `<basePath>version.json` when the window gains focus, when the page becomes visible again, and on an interval. When the deployed version differs from the running one, it reloads at the next safe moment:

- the next route change to another path (`router.afterEach`; a failed, aborted or duplicated navigation and a change of only the query or hash do not count), or
- the page being hidden (another tab, the app in the background, the screen off).

`canReload()` is asked at each of those moments; while it returns `false` the reload waits for the next one. At each moment the watcher also fetches `version.json` once more and reloads only when it answers within 5 seconds (and, for a hidden page, while the page is still hidden), so a reload never lands on the browser's error page while the site is down or the device is offline (`navigator.onLine` false). A version that was rolled back before the reload is dropped.

A `vite:preloadError` (a lazy chunk of the running build is gone from the server) counts as a new version found. It is the one case that reloads without waiting for a route change, as soon as `version.json` answers: the click that needed the chunk cannot finish, and the next navigation would fail the same way. `canReload()` and the loop guard still apply. A chunk that fails while the device is offline does not count. The error is never prevented, so Vite throws as usual and the app's own error handling runs: for the moment until the reload, or for good when none comes (the site down, `canReload()` says no, or this tab already reloaded for it).

| Option | Default | |
|---|---|---|
| `router` | — | Anything with `afterEach(hook)`; a vue-router instance fits as is. Without it, only a hidden page triggers the reload. |
| `canReload` | always `true` | Return `false` while the page holds unsaved state. `untouchedSinceNavigation(router)` makes one that says no from the first typed or picked value until the next screen. Create it before the watcher, or in its options. |
| `disabled` | `false` | Turns the watcher off. Prototype mode needs no flag: the plugin does not mark a prototype build. |
| `basePath` | `'/'` | Pass `import.meta.env.BASE_URL` when the app is served from a sub-path. An absolute path (`/app` or `/app/`) is used as is. A relative one (`./`) is resolved against the document, the anchor index.html's own `./assets/…` already resolve against, so it holds wherever a relative-base build loads at all (hash routing, a static folder). |
| `interval` | 5 minutes | Milliseconds between checks while the page is open. |
| `version` | the `app-build-id` meta tag | The running build id. |

It returns a function that stops the watcher (also as `.stop()`): it removes every listener, the interval and the router hook, and aborts a check in flight.

A page that never navigates and is never hidden, such as a kiosk screen or a pairing page, has no safe moment of its own. It calls `.safeMoment()` at a moment it chooses, for example between two items on screen. That reloads only when a new version is known, `canReload()` passes, the device is online and `version.json` answers, and resolves to whether it reloaded (while another moment's check is under way, it resolves with that one):

```ts
const watcher = watchForNewVersion({ canReload: () => !playing.value })
onItemEnded(() => void watcher.safeMoment())
```

### What the watcher never does

- **Never reloads mid-edit.** Only at a route change, when the page is hidden or at a `safeMoment()`, and never while `canReload()` returns `false`.
- **Never reloads into an error page.** Not while the device is offline, and only after `version.json` answered right before.
- **Never runs in an installed shell.** Capacitor (`Capacitor.isNativePlatform()`) and Tauri (`__TAURI_INTERNALS__` / `__TAURI__`) bundle their assets, so there is nothing to reload into.
- **Never runs in dev or prototype mode.** The plugin marks only pages built outside prototype mode and writes `version.json` only for them, so under `vite` and in a `--mode prototype` serve or build the watcher finds no build id and stays idle.
- **Never loops.** A tab reloads from one build toward another once per session. If the page that comes back still runs the old build (a cache, a rollout in progress), or two versions alternate behind a load balancer, it stops after one round; a reload toward a different version, such as a real deploy after a chunk-error reload, still happens. Where `sessionStorage` is blocked there is no guard.
- **Never surfaces a failed check.** A fetch that fails or returns something other than a version file is ignored and retried at the next trigger.

### Offline taps: `retryOfflineNavigation(router, options)`

A lazy screen whose code never reached the device cannot open offline, so the tap would do nothing. This tells the person, and opens that screen once the site answers again, unless they started another navigation meanwhile:

```ts
import { retryOfflineNavigation } from '@byhofman/spa-runtime-config'

retryOfflineNavigation(router, {
  sayOffline: () => toast.show(t('offline.screen')),
  opened: () => toast.clear(),
  failed: () => toast.show(t('offline.failed')),
  canReload: () => !editor.hasUnsavedChanges,
  basePath: import.meta.env.BASE_URL,
})
```

The site answers when `version.json` does, so the app needs the `versionFile()` plugin. The first try comes with the browser's `online` event; after a failed one it tries again after 5 seconds, then twice as long each time up to 60.

| Option | Default | |
|---|---|---|
| `sayOffline` | required | The tapped screen cannot open now. Called again when the connection came back but the site does not answer yet. |
| `canReload` | always `true` | Pass the watcher's predicate. While it returns `true` the screen opens with a full page load, because Chromium keeps a failed module fetch. While it returns `false` the navigation is repeated in place; where that fails, tapping the screen again once `canReload()` says yes loads it in full. |
| `opened` | — | The screen opened in place. |
| `failed` | — | The screen did not open in place. |
| `basePath` | `'/'` | As for the watcher. |

A screen that failed offline and fails again online is handled here too, so the watcher does not reload the page the person is still on.

It needs vue-router 4 and wraps `push` and `replace`, because the router does not say whether a failed navigation was meant to replace the entry. vue-router stops logging navigation errors once an error handler is registered, so every other navigation error is written to the console here. It returns a function that stops it and restores the router.

## Runtime configuration

`loadConfiguration(defaults)` reads `application.config.json` once and fills in the app's defaults. See [docs/reference.md](docs/reference.md).

## Development

```bash
yarn install      # install dependencies
yarn build        # type-check + build to dist/
yarn test         # run tests in watch mode
yarn test:run     # run tests once
yarn coverage     # run tests with coverage report
```

## Publishing

The `.github/workflows/publish.yml` pipeline runs on every `v`-prefixed tag push (e.g. `v1.2.0`). It is a copy of `release-npm-package.yml` from `byhofman/pipeline-templates` (the version is in its first line), with the actions it uses copied under `.github/actions/`, because this public repository cannot use the private templates. It validates the tag as semver, writes that version into `package.json`, installs with Yarn, builds and publishes to GitHub Packages, a prerelease under the `next` dist-tag, and then publishes the GitHub Release with the notes from the annotated tag. It runs no tests; they run locally.
