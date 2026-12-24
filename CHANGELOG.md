# Changelog

Notable changes to asqav-kaibanjs. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed (breaking)
- Signing and preflight are now fail-closed by default (`failClosed: true`):
  when signing fails, the task goes back to its last signed status, also when
  several of its transitions are being signed at once, and an unavailable
  preflight returns `cleared: false`. Pass `failClosed: false` to
  `AsqavClient` for the previous fail-open behaviour. This is a breaking
  change to the default behaviour.

### Added
- `timeoutMs` option (default 10000): a server that does not answer no longer
  holds `init`, `sign` or `preflight` open. It must be a whole number from 1 to
  2147483647.
- Seeded fuzz targets in `src/fuzz.js`, with a short run in `npm test`.

### Fixed
- `init()` throws on an HTTP error or an answer without an agent id, where it
  went on with the agent id `undefined`.
- `sign()` accepts only a non-empty text as `signature_id`.
- `preflight()` blocks on an empty, cut-off or unreadable answer also with
  `failClosed: false`, and on a policy decision that is not the text `permit`.
- An API key that no HTTP header can carry is refused without the key in the
  error message. Whitespace at its edges is removed.
- A missing API key is refused before any request, where the text `undefined`
  was sent. A proxy that adds the key itself needs a placeholder key.

## [0.1.1]

First release.

### Added
- `AsqavClient`, `createAsqavMiddleware`, and `subscribeToTeam`: a
  Zustand-compatible KaibanJS middleware that signs task status transitions to
  the Asqav API on each store mutation. Signing is fail-open. It calls the Asqav
  REST API directly, so it does not depend on `@asqav/sdk`.
- Tag-gated npm publish workflow with provenance through GitHub OIDC.
- Pull-request CI that installs dependencies and runs `npm publish --dry-run`.
