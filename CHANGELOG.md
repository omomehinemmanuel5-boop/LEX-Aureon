# Changelog

## Unreleased

- Add profile-scoped SHA-256 revisions to authenticated MCP tool catalogue
  responses so clients can detect effective catalogue changes.
- Add TypeScript SDK catalogue retrieval and bounded polling watcher, with
  full-snapshot replacement semantics and compatibility fallback for older
  servers.
- Document the HTTP transport limitations and server-side authorization
  boundary for catalogue refresh.
