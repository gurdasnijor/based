import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { MCPServer } from "@mastra/mcp";
import { agentSurfaceFor } from "./agent/surface";
import { AuditStore } from "./agent/audit";
import { LanceDbAdapter } from "./db/lanceAdapter";
import { resolveEmbeddingProfile, resolveRerankerProfile } from "./db/searchProfileResolve";
import { openDb } from "./storage/db";
import { EmbeddingProfileStore } from "./storage/embeddingProfiles";
import { RerankerProfileStore } from "./storage/rerankerProfiles";
import { vaultTable } from "./vault/catalog";
import { SearchTraceStore } from "./vault/trace";
import { vaultTools } from "./vault/tools";

const nativeTools = ["list_objects", "describe_table", "read_table", "count_rows"] as const;
const scope = "vault-service";

export async function startVaultMcp(options: {
  token: string;
  tracePath: string;
  hostname: string;
  port: number;
  slackOrigin?: string;
}) {
  if (options.token.length < 32) throw new Error("Set a private BASED_MCP_TOKEN of at least 32 characters.");
  if (!process.env.BASED_LANCE_URI) throw new Error("Set BASED_LANCE_URI for the Vault MCP connection.");
  if (options.slackOrigin && !/^https:\/\/[a-z0-9-]+\.slack\.com$/i.test(options.slackOrigin)) {
    throw new Error("BASED_VAULT_SLACK_ORIGIN must be an HTTPS Slack workspace origin.");
  }
  const token = Buffer.from("Bearer " + options.token);
  const adapter = new LanceDbAdapter({
    id: "vault-mcp", name: "Vault MCP", database: "Vault", authType: "lancedb-catalog",
    engine: "lancedb", settings: {}, createdAt: "", updatedAt: "",
  }, () => null, { catalogTableFilter: vaultTable });

  const traceDb = openDb(options.tracePath);
  const traces = new SearchTraceStore(traceDb);
  const embeddingProfiles = new EmbeddingProfileStore(traceDb);
  const rerankerProfiles = new RerankerProfileStore(traceDb);
  const embedding = resolveEmbeddingProfile(embeddingProfiles, () => null, embeddingProfiles.hosted?.id);
  const reranker = resolveRerankerProfile(rerankerProfiles, () => null, rerankerProfiles.hosted?.id);
  if (!embedding || !reranker) {
    traceDb.close();
    throw new Error("Configure the server-managed embedding and reranker profiles for Vault MCP.");
  }
  const audit = new AuditStore(traceDb);
  const extraTools = vaultTools(adapter, traces, scope, { embedding, reranker }, options.slackOrigin);
  let mcp: Promise<MCPServer> | undefined;

  function connect() {
    return adapter.connect().then(() => {
      const surface = agentSurfaceFor(adapter.capabilities, {
        getAdapter: () => adapter, connectionId: () => "vault-mcp", database: () => adapter.database, audit,
      });
      const native = Object.fromEntries(nativeTools.map((name) => [name, surface.tools[name]]));
      return new MCPServer({ name: "based-vault", version: "1.0.0", tools: { ...extraTools, ...native } });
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
    traceDb.close();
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
      traceDb.close();
    },
  };
}

export function startConfiguredVaultMcp() {
  const { BASED_MCP_TOKEN, BASED_MCP_PORT, BASED_MCP_TRACE_PATH, BASED_VAULT_SLACK_ORIGIN } = process.env;
  if (!BASED_MCP_TOKEN || !BASED_MCP_PORT || !BASED_MCP_TRACE_PATH) {
    throw new Error("Set BASED_MCP_TOKEN, BASED_MCP_PORT and BASED_MCP_TRACE_PATH.");
  }
  const port = Number(BASED_MCP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid BASED_MCP_PORT.");
  if (BASED_MCP_TOKEN === process.env.BASED_TOKEN) throw new Error("Use a separate service token for Vault MCP.");
  return startVaultMcp({
    token: BASED_MCP_TOKEN, port, tracePath: BASED_MCP_TRACE_PATH,
    hostname: process.env.BASED_MCP_HOST ?? "127.0.0.1", slackOrigin: BASED_VAULT_SLACK_ORIGIN,
  });
}

if (import.meta.main) {
  const { listener } = await startConfiguredVaultMcp();
  console.log("Vault MCP listening on port", process.env.BASED_MCP_PORT);
  listener.on("error", (error) => { throw error; });
}
