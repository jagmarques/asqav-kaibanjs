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

## [0.1.1]

First release.

### Added
- `AsqavClient`, `createAsqavMiddleware`, and `subscribeToTeam`: a
  Zustand-compatible KaibanJS middleware that signs task status transitions to
  the Asqav API on each store mutation. Signing is fail-open. It calls the Asqav
  REST API directly, so it does not depend on `@asqav/sdk`.
- Tag-gated npm publish workflow with provenance through GitHub OIDC.
- Pull-request CI that installs dependencies and runs `npm publish --dry-run`.
