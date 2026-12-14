# Based in a browser

Bun serves the built React UI and the Based API on one port. No Tauri shell is needed.

```sh
bun install --frozen-lockfile
bun run build:ui
bun run web
```

Set `BASED_TOKEN` in the server environment before starting. Open the server URL and sign in as **based** using that token as the password. The default listener is loopback port 7042. Set `BASED_HOST` and `BASED_PORT` for a private HTTPS reverse proxy. This is a personal workspace: anyone with its token has workbench access. Keep it on a trusted network and use HTTPS or an SSH tunnel for remote access.

To browse a namespaced Lance catalog set `BASED_LANCE_URI=s3://your-bucket` and provide read-only S3 credentials in the server environment. For R2, set `AWS_ENDPOINT_URL` to the account's S3 endpoint, `AWS_REGION=auto`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. A saved connection named **Vault** appears on startup. Connect to it and open a table under its namespace. Browsing, row counts and Lance search run against the original tables. The catalog has no DuckDB SQL tab or table creation.

`BASED_DATA_DIR` controls the local SQLite workspace directory.

For semantic search, set `BASED_EMBEDDING_BASE_URL` (an OpenAI-compatible v1 endpoint),
`BASED_EMBEDDING_MODEL`, and the server-side `BASED_EMBEDDING_API_KEY`. The web app
offers **Vault embeddings** and selects it by default on Vault connections without
a profile. `BASED_EMBEDDING_QUERY_PREFIX` optionally prefixes only the text sent for
embedding. Keyword matching still uses the original search terms.
