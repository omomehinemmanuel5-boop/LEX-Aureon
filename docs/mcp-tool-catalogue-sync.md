# MCP tool catalogue synchronization

## Server contract

Every authenticated `tools/list` response includes the complete effective
tool array and a result-level metadata revision:

```json
{
  "result": {
    "tools": [],
    "_meta": {
      "com.lexaureon/catalogueVersion": "<sha256>"
    }
  }
}
```

The revision is computed from the access profile and the exact filtered tools
array served to that profile. A change in a tool name, description, schema,
annotations, metadata, or profile changes the revision. Because the version
is computed after profile filtering, tools inaccessible to a profile do not
affect that profile's catalogue revision.

## Client behavior

The official TypeScript SDK performs the MCP HTTP initialization sequence,
retrieves `tools/list`, and polls every 60 seconds by default. Poll intervals
are bounded to 15 seconds minimum and one hour maximum. Polling is sequential:
a slow request cannot create overlapping refreshes. The watcher emits the
initial full snapshot and then emits only when the revision changes. Stop the
watcher when its owning client or process shuts down.

Consumers must replace their cached catalogue with each emitted snapshot.
Appending would retain removed or newly inaccessible tools.

## Transport and compatibility

Lex currently exposes stateless JSON-RPC over HTTP POST. GET returns server
metadata; the endpoint does not expose an SSE stream or push-notification
channel. Accordingly, Lex does not advertise `tools.listChanged` and does not
claim push-based refresh. Third-party clients can detect changes only if they
re-fetch `tools/list`; clients that cache indefinitely need a manual refresh
or reconnect.

The TypeScript SDK uses the server-provided revision when present and falls
back to a local JSON snapshot fingerprint for older server versions.

## Security boundary

The catalogue revision is a cache-invalidation signal, not a capability token,
authorization decision, or proof that a previously listed tool remains
callable. Authentication, tenant/profile checks, approval requirements, and
constitutional execution gates are evaluated by the server for every tool
call. A stale catalogue must never be treated as authority to execute.
