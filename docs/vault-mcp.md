# Vault evidence MCP

Run `bun run core/src/vault-mcp.ts` to serve Streamable HTTP at `/mcp`.
The service has a dedicated read-only Lance catalog connection and uses server-managed
embedding and reranking profiles. Configure `BASED_LANCE_URI`, the hosted search
profiles, and a separate service bearer in `BASED_MCP_TOKEN`. Set
`BASED_MCP_PORT` and `BASED_MCP_TRACE_PATH` to a SQLite path on durable storage.
The listener defaults to loopback. The gateway controls access to this service
principal. Search traces share that access scope and can be retrieved by search ID.

Tool results are JSON encoded in MCP text content.

| Tool | Request and response |
| --- | --- |
| `search` | Pass `query` and optionally `sources`, `since`, `until`, and `limit` (1–20, default 8). Returns `searchId`, `coverage`, and ranked `records`. Each record has `recordId`, `title`, `source`, `url`, and up to two `excerpts` with `evidenceId`, `revision`, `text`, and `kind`. |
| `read` | Pass `evidenceId` and optionally `context` (`surrounding` or `none`). The result contains the exact indexed text, revision, parent URL, verification status, and, where available, the verified source location and permalink. Changed or removed passages return an error. |
| `read` | Pass `recordId` with optional `offset`, `limit`, and expected `revision`. Returns the current original record with ordered `sections`, `revision`, `permalink`, and `nextOffset`. Send that offset and revision to read the next page. Offsets and page limits count UTF-16 units across section texts. |
| `find` | Pass `exact` for a Jira or Linear key or a GitHub `repo#number`, or pass `phrase` for a literal match in the passage index. Optional `source` and `limit` narrow the result. Exact keys query source tables. |
| `search_trace` | Pass `searchId` to open the saved query, filters, timings, coverage, model and reranker, and result IDs and evidence revisions. |
| `catalog` | Lists the configured sources, raw tables, and passage coverage. |
| `list_objects`, `describe_table`, `read_table`, `count_rows` | Based's read-only catalog tools. Use `folder` for the source namespace. `read_table` and `count_rows` support Lance predicates via `where`. |

Search uses one cross-source hybrid candidate pool, reranks that pool, and orders
distinct records by their best passage. `coverage` reports `searched`, `missing`,
`stale`, and `unsupported`, along with the index version and check time. A date
filter requires a source timestamp. The current passage table lacks that field, so
date-filtered searches report the unsupported filter and skip the affected feeds.

Every ranked excerpt has a versioned passage locator. A `source-verified` read
found the indexed quote uniquely inside one section of the captured original.
An `indexed-only` read provides the exact indexed excerpt and a verification
reason. The record URL belongs to the parent. The evidence permalink is present
when the corresponding original section has one.
