import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { startServer } from "./server";
import { RerankerProfileStore } from "./storage/rerankerProfiles";
import { EmbeddingProfileStore } from "./storage/embeddingProfiles";
import { openDb } from "./storage/db";
import { ConnectionStore } from "./storage/connections";
import { extraCatalogs } from "./db/lanceCatalogs";

const staticDir = resolve(import.meta.dir, "../../ui/dist");
if (!existsSync(resolve(staticDir, "index.html"))) throw new Error("Build the browser UI with bun run build:ui first.");
if (!process.env.BASED_TOKEN || process.env.BASED_TOKEN === "dev") throw new Error("Set BASED_TOKEN to a private access token.");
if (process.env.BASED_LANCE_URI) {
  const db = openDb();
  try {
    const store = new ConnectionStore(db);
    const catalog = store.get("server-catalog");
    const profile = new EmbeddingProfileStore(db).hosted;
    const reranker = new RerankerProfileStore(db).hosted;
    if (!catalog || (profile && !catalog.defaultEmbeddingProfileId) || (reranker && !catalog.defaultRerankerProfileId)) {
      store.save({ id: "server-catalog", name: "Vault", engine: "lancedb", database: "",
        authType: "lancedb-catalog", settings: {}, ...catalog,
        defaultEmbeddingProfileId: catalog?.defaultEmbeddingProfileId ?? profile?.id,
        defaultRerankerProfileId: catalog?.defaultRerankerProfileId ?? reranker?.id });
    }
    for (const { id, name } of extraCatalogs()) {
      store.save({ engine: "lancedb", database: "", authType: "lancedb-catalog", settings: {}, ...store.get(id), id, name });
    }
  } finally { db.close(); }
}
const hostname = process.env.BASED_HOST ?? "127.0.0.1";
const server = startServer({ browserLogin: true, staticDir, hostname, port: Number(process.env.BASED_PORT ?? 7042), token: process.env.BASED_TOKEN });
console.log(`Based web is listening on ${hostname}:${server.port}`);
