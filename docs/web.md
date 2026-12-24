# Based in a browser

Bun serves the built React UI and the Based API on one port. No Tauri shell is needed.

```sh
bun install --frozen-lockfile
bun run build:ui
bun run web
```

Set `BASED_TOKEN` in the server environment before starting. Open the server URL and sign in as **based** using that token as the password. The default listener is loopback port 7042. Set `BASED_HOST` and `BASED_PORT` for a private HTTPS reverse proxy. This is a personal workspace: anyone with its token has workbench access. Keep it on a trusted network and use HTTPS or an SSH tunnel for remote access.

To browse a namespaced Lance catalog set `BASED_LANCE_URI=s3://your-bucket` and provide read-only S3 credentials in the server environment. For R2, set `AWS_ENDPOINT_URL` to the account's S3 endpoint, `AWS_REGION=auto`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. A saved connection named **Vault** appears on startup. Connect to it and open a table under its namespace. Browsing, row counts and Lance search run against the original tables. The catalog has no DuckDB SQL tab or table creation.

To browse more catalogs, list them in `BASED_LANCE_CATALOGS` as comma-separated `Name=root` pairs, for example `Media=s3://media`. Each appears as its own saved connection and is read with the same server credentials.

`BASED_DATA_DIR` controls the local SQLite workspace directory.

For semantic search, set `BASED_EMBEDDING_BASE_URL` (an OpenAI-compatible v1 endpoint),
`BASED_EMBEDDING_MODEL`, and the server-side `BASED_EMBEDDING_API_KEY`. The web app
offers **Vault embeddings** and selects it by default on Vault connections without
a profile. `BASED_EMBEDDING_QUERY_PREFIX` optionally prefixes only the text sent for
embedding. Keyword matching still uses the original search terms.

A server can also supply a reranker in **Settings → Search** with
`BASED_RERANKER_BASE_URL`, `BASED_RERANKER_MODEL` and optionally
`BASED_RERANKER_API=voyage` for Voyage’s wire format. The two server-managed search
profiles can share `BASED_GATEWAY_API_KEY` or use their own role-specific keys.
For the **Agent** tab, configure `BASED_CHAT_BASE_URL`, `BASED_CHAT_MODEL` and
optionally `BASED_CHAT_NAME`. The seeded OpenAI-compatible profile supports the
model picker and retains user edits. The server supplies the gateway key only for
that profile at the configured chat endpoint.
