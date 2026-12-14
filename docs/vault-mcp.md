# Lance tools over MCP

The authenticated `/mcp` endpoint serves Based’s native Lance agent tools using Mastra Streamable HTTP. It connects to the server’s read-only catalog. Pass the folder and table you want to read or search, just as Capi does.

- Discover tables with `get_connection_info` and `list_objects`. Check columns and indexes with `describe_table` and `get_indexes`.
- Look up source records with `read_table`, `take_rows`, or `count_rows`. For example, pass `folder: "jira"`, `table: "issues"`, and `where: "key = 'INC-2133'"` to `read_table`.
- Use `text_search` for indexed text, `vector_search` for a vector column, and `hybrid_search` when both are available. Results are rows from the selected table. `load_skill` with `name: "lance-search"` describes the native search controls.
- Use `list_search_profiles` to see available profiles. Text queries for vector or hybrid search use the configured default embedding profile. Supply a reranker profile ID explicitly to rerank. Source tables without the required index or vectors remain available to read and filter.

Start the server with `bun run core/src/vault-mcp.ts`. Set `BASED_LANCE_URI`, the catalog’s read-only storage credentials, a dedicated `BASED_MCP_TOKEN`, `BASED_MCP_PORT`, and `BASED_MCP_DB_PATH` for Based's SQLite audit and profile stores. Set `BASED_MCP_TABLES` to the permitted folder/table globs separated by whitespace (for example `jira/* linear/*`). Underscore-prefixed tables are excluded from this service. The listener defaults to loopback; use `BASED_MCP_HOST` for container routing. Hosted profile settings are described in [web setup](web.md).
