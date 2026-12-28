# Runtime configuration

An app reads its settings from static JSON files when it starts, so one build serves every environment.

## Files

| File in `public/` | Purpose |
|---|---|
| `application.config.json` | The configuration of this environment |
| `application.config.local.json` | A developer's overrides, on top of it. Optional |

```json
{
  "apiUrl": "https://api.example.com",
  "featureFlags": { "darkMode": false }
}
```

Only top-level keys are merged: a local `featureFlags` replaces the whole object. A missing file counts as empty.

## `loadConfiguration(defaults, options?)`

Reads the files and returns them over `defaults`. A key that is missing, `null` or an empty string keeps its default. It never throws.

```ts
import { loadConfiguration } from '@byhofman/spa-runtime-config'

const config = await loadConfiguration(
  { apiUrl: '', scope: 'openid profile' },
  { basePath: import.meta.env.BASE_URL, localOverride: import.meta.env.DEV },
)
```

| Option | Default | |
|---|---|---|
| `basePath` | `'/'` | Where the files are served. A relative one (`./`) is resolved against the document. |
| `localOverride` | `true` | `false` leaves the local file alone, which saves a production site a 404. |

The types are not checked against the files.

## `getConfigurationValue<T>(key, basePath?)`

Returns one value; dots reach into objects (`'featureFlags.darkMode'`). It throws when the key is not there, and says so when that is because the files could not be loaded.

## Loading and failures

- Each file is fetched once per page load, also when many keys are read at the same time. A reload reads them again, so a new build never runs on old values.
- A file that does not answer within 10 seconds, or answers with an error or something that is not a JSON object, is logged and not remembered: the next call tries again. An app that keeps the result of the first call should ask again after a failure.
- A local file that cannot be reached, or is answered with a web page, counts as missing, because some hosts and app shells say it that way.
- `clearConfigCache(basePath?)` makes the next call fetch the files again.
- On a server there is no configuration: `loadConfiguration` returns the defaults and `getConfigurationValue` throws.
