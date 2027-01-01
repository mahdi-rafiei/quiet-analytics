# quiet-analytics

Privacy-first, anonymous product analytics for mobile apps.

`quiet-analytics` counts what happens in your app without identifying anyone who uses it. The client never stores or reads a device ID or device details. The server drops IP addresses after the request and stores only aggregate counters.

| Package | Registry | Path |
| --- | --- | --- |
| Dart / Flutter client | [`quiet_analytics`](https://pub.dev/packages/quiet_analytics) on pub.dev | [`packages/quiet_analytics`](packages/quiet_analytics) |
| Node / Bun ingest server | [`quiet-analytics`](https://www.npmjs.com/package/quiet-analytics) on npm | [`packages/server`](packages/server) |
| Wire protocol | JSON Schema and fixtures | [`protocol`](protocol) |

> **Status:** early development. The API may change before 1.0.

## How it works

1. The app calls `track('note_created', {'kind': 'audio'})`. Only event names on the app's allowlist leave the device.
2. Events are batched in memory, stamped with the UTC hour only, and sent with a Firebase App Check token.
3. The ingest route checks the token and the rate limit, then validates every event against the app's schema. It drops the IP address after the request.
4. Counters are stored, such as `{ day, hour, event, props, count }`. Approximate daily uniques are optional: they keep only that day's salted hashes. By default the salt lives only in the server's memory and is forgotten at the end of the UTC day; several instances can share it through the storage instead, with [a trade-off](packages/server/README.md#salt-in-storage).

Each package README covers its privacy model in detail, and [`protocol`](protocol) holds the wire format as a JSON Schema with shared fixtures.

## Storage

The server core depends on no database. Storage is a small `StorageAdapter` interface. A ready-to-use MongoDB adapter ships at `quiet-analytics/mongodb`, and other databases can be added as further entry points.

## Contributing

This repository uses git-flow branching (`master`, `staging`, `develop`, `feature/*`, `release/*`, `hotfix/*`) and semantic commit messages (`type(scope): subject`).

## Releasing

The two packages are versioned and released independently. Pushing a tag publishes one package, and a push to `staging` publishes a staging version of the server:

| Push | Publishes | Workflow |
| --- | --- | --- |
| `quiet-analytics-v1.2.3` | `quiet-analytics` to npm | [`release-server.yml`](.github/workflows/release-server.yml) |
| branch `staging` | `quiet-analytics` to npm as `1.2.3-staging.<run number>`, dist-tag `staging` | [`release-server.yml`](.github/workflows/release-server.yml) |
| `quiet_analytics-v1.2.3` | `quiet_analytics` to pub.dev | [`release-client.yml`](.github/workflows/release-client.yml) |

Each tag workflow fails if the tag does not match the version in `package.json` or `pubspec.yaml`, or if the tagged commit is not on `master`. It succeeds without publishing if that version is already on the registry, so re-running a release is safe. Otherwise it runs the package's checks and then waits for approval in the `release` environment before it publishes. npm pre-releases (`1.2.3-beta.1`) are published under the `next` dist-tag. The server workflow then creates the GitHub release with the version's section of `CHANGELOG.md`.

### Staging

Merge `develop` or a release branch into `staging` through a pull request, and approve the `release` deployment in the workflow run. The workflow adds `-staging.<run number>` to the version in `package.json` for the build only, and creates a GitHub pre-release with the tag `staging/quiet-analytics-v<version>`. It runs only when `packages/server` or the workflow changed. Install an exact version (`npm install quiet-analytics@1.2.3-staging.4`) or the newest one (`npm install quiet-analytics@staging`). The Dart client has no staging version.

### Release

1. Start `release/<version>` from `develop`.
2. Bump the version in `packages/server/package.json` (and its lockfile, with `npm version <version> --no-git-tag-version`) and/or `packages/quiet_analytics/pubspec.yaml`, and update the package's `CHANGELOG.md`.
3. Merge the release branch into `staging` through a pull request, and test the staging version.
4. Merge the release branch into `master` through a pull request, tag the merge commit, and push the tag:

   ```sh
   git tag quiet-analytics-v1.2.3   # server
   git tag quiet_analytics-v1.2.3   # Dart client
   git push origin quiet-analytics-v1.2.3   # or quiet_analytics-v1.2.3
   ```

5. Approve the pending `release` deployment in the workflow run.
6. Merge the release branch into `develop` through a pull request.

Hotfixes follow the same steps from a `hotfix/<version>` branch cut from `master`.

CI runs on pull requests and on pushes to `master`, `staging` and `develop`. Package jobs run only when their package, `protocol/` or the CI workflow changed. Make **CI result** the required status check: it always reports, even when the package jobs are skipped.

### One-time setup

In the GitHub repository settings:

- Make `master` the default branch, and protect `master`, `staging` and `develop` with **CI result** as a required status check.
- Create an environment named `release` with yourself as the required reviewer. Under deployment branches and tags, allow only the branch `staging` and the tags `quiet-analytics-v*` and `quiet_analytics-v*`.
- Add a tag ruleset for `quiet-analytics-v*` and `quiet_analytics-v*` that restricts creations, updates and deletions, with **Repository admin** as the only bypass.

The registries only allow automated publishing for packages that already exist, so publish the first version of each package by hand:

- npm: run `npm publish --access public` from `packages/server` while logged in to npm.
- pub.dev: run `dart pub publish` from `packages/quiet_analytics`.

Then connect the registries to this repository. Both registries support binding to a GitHub environment, and both should name `release`, so a publish only works from a run that was approved there:

- **npm:** on npmjs.com, open the package's **Settings → Trusted Publisher**, choose **GitHub Actions**, and enter owner `mahdi-rafiei`, repository `quiet-analytics`, workflow filename `release-server.yml` and environment name `release`. Under allowed actions, allow `npm publish`. A new trusted publisher expires if it has not published within 2 days, so add it shortly before the first automated release. The `repository.url` in `package.json` must keep pointing at this repository.
- **pub.dev:** on the package's **Admin** tab, under **Automated publishing**, choose **Enable publishing from GitHub Actions**, set the repository to `mahdi-rafiei/quiet-analytics` and the tag pattern to `quiet_analytics-v{{version}}`, then turn on **Require GitHub Actions environment** with the name `release`.

Neither workflow needs a token or repository secret. Dependabot ([`.github/dependabot.yml`](.github/dependabot.yml)) opens weekly update PRs against `develop` for the pinned actions and both packages' dependencies.

## License

[MIT](LICENSE)
