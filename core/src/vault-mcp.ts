import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Tool } from "@mastra/core/tools";
import { MCPServer } from "@mastra/mcp";
import { agentSurfaceFor } from "./agent/surface";
import { AuditStore } from "./agent/audit";
import { LanceDbAdapter } from "./db/lanceAdapter";
import { openDb } from "./storage/db";
import { EmbeddingProfileStore } from "./storage/embeddingProfiles";
import { RerankerProfileStore } from "./storage/rerankerProfiles";

// Expose the same read tools as Capi. File export, mutation and delegation are outside this endpoint.
const nativeTools = [
  "get_connection_info", "list_objects", "describe_table", "get_indexes", "read_table", "take_rows", "count_rows",
  "load_skill", "list_search_profiles", "text_search", "vector_search", "hybrid_search",
] as const;

export async function startVaultMcp(options: {
  token: string;
  databasePath: string;
  tablePatterns: string[];
  hostname: string;
  port: number;
}) {
  if (options.token.length < 32) throw new Error("Set a private BASED_MCP_TOKEN of at least 32 characters.");
  if (!process.env.BASED_LANCE_URI) throw new Error("Set BASED_LANCE_URI for the Vault MCP connection.");
  const token = Buffer.from("Bearer " + options.token);
  const scope = options.tablePatterns.map((pattern) => new Bun.Glob(pattern));
  const adapter = new LanceDbAdapter({
    id: "vault-mcp", name: "Vault MCP", database: "Vault", authType: "lancedb-catalog",
    engine: "lancedb", settings: {}, createdAt: "", updatedAt: "",
  }, () => null, {
    catalogTableFilter: (folder, name) => !name.startsWith("_") && scope.some((glob) => glob.match(`${folder}/${name}`)),
  });

  const db = openDb(options.databasePath);
  const embeddingProfiles = new EmbeddingProfileStore(db);
  const rerankerProfiles = new RerankerProfileStore(db);
  const audit = new AuditStore(db);
  let mcp: Promise<MCPServer> | undefined;

  function connect() {
    return adapter.connect().then(() => {
      const surface = agentSurfaceFor(adapter.capabilities, {
        getAdapter: () => adapter, connectionId: () => "vault-mcp", database: () => adapter.database, audit,
        embeddingProfiles, rerankerProfiles, getEmbeddingKey: () => null, getRerankerKey: () => null,
        defaultEmbeddingProfileId: () => embeddingProfiles.hosted?.id ?? null,
        defaultRerankerProfileId: () => rerankerProfiles.hosted?.id ?? null,
      });
      const native = Object.fromEntries(nativeTools.map((name) => {
        const tool = surface.tools[name];
        if (!(tool instanceof Tool)) throw new Error(`Lance tool unavailable: ${name}`);
        return [name, tool] as const;
      }));
      return new MCPServer({ name: "based-vault", version: "1.0.0", tools: native });
    }).catch(async (error) => {
      await adapter.disconnect();
      mcp = undefined;
      throw error;
    });
  }

  const listener = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://vault-mcp");
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    try {
      mcp ??= connect();
      const server = await mcp;
      await server.startHTTP({
        req, res, url, httpPath: "/mcp",
        options: { serverless: true, enableJsonResponse: true },
      });
    } catch (error) {
      console.error("Vault MCP transport failed:", error instanceof Error ? error.name : "unknown error");
      if (!res.headersSent) res.writeHead(503);
      res.end();
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(options.port, options.hostname, () => {
        listener.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    listener,
    async close() {
      const stopped = new Promise<void>((resolve) => listener.close(() => resolve()));
      listener.closeAllConnections();
      await stopped;
      await mcp?.then((server) => server.close()).catch(() => undefined);
      await adapter.disconnect();
      db.close();
    },
  };
}

export function startConfiguredVaultMcp() {
  const { BASED_MCP_TOKEN, BASED_MCP_PORT, BASED_MCP_DB_PATH, BASED_MCP_TABLES } = process.env;
  if (!BASED_MCP_TOKEN || !BASED_MCP_PORT || !BASED_MCP_DB_PATH || !BASED_MCP_TABLES?.trim()) {
    throw new Error("Set BASED_MCP_TOKEN, BASED_MCP_PORT BASED_MCP_DB_PATH, and BASED_MCP_TABLES.");
  }
  const port = Number(BASED_MCP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid BASED_MCP_PORT.");
  if (BASED_MCP_TOKEN === process.env.BASED_TOKEN) throw new Error("Use a separate service token for Vault MCP.");
  return startVaultMcp({
    token: BASED_MCP_TOKEN, port, databasePath: BASED_MCP_DB_PATH,
    tablePatterns: BASED_MCP_TABLES.trim().split(/\s+/),
    hostname: process.env.BASED_MCP_HOST ?? "127.0.0.1",
  });
}

if (import.meta.main) {
  const { listener } = await startConfiguredVaultMcp();
  console.log("Vault MCP listening on port", process.env.BASED_MCP_PORT);
  listener.on("error", (error) => { throw error; });
}
