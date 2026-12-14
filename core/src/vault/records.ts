import { createHash } from "node:crypto";
import type { LanceDbAdapter } from "../db/lanceAdapter";
import type { WireValue } from "../db/types";
import { literal, projectedRows } from "./catalog";

type Row = Record<string, WireValue>;
type Json = Record<string, unknown>;
type Section = {
  id: string;
  text: string;
  permalink: string | null;
  at?: string;
  speaker?: string;
};
type RecordContent = {
  recordId: string;
  source: string;
  title: string;
  url: string | null;
  sections: Section[];
};

const ROW_LIMIT = 4000;
const field = (value: unknown): string => typeof value === "string" ? value : "";
const string = (row: Row, key: string) => field(row[key]);
const url = (value: string): string | null => /^https:\/\//i.test(value) ? value : null;

function json(input: unknown): Json {
  if (typeof input === "string") {
    try { return json(JSON.parse(input)); } catch { return {}; }
  }
  return input && typeof input === "object" && !Array.isArray(input) ? input as Json : {};
}

function rich(value: unknown): string {
  return Array.isArray(value) ? value.map((span) => Array.isArray(span) ? field(span[0]) : "").join("") : "";
}

function jiraText(value: unknown): string {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === "object" ? jiraText(parsed) : value;
    } catch { return value; }
  }
  const node = json(value);
  if (node.type === "text") return field(node.text);
  if (!Array.isArray(node.content)) return "";
  return node.content.map(jiraText).join(node.type === "paragraph" ? "" : "\n");
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

export class VaultRecords {
  constructor(private readonly db: LanceDbAdapter, private readonly slackOrigin?: string) {}

  private rows(ns: string, table: string, columns: string, where: string, limit = ROW_LIMIT + 1) {
    return projectedRows(this.db, ns, table, columns.split(" "), where, limit).then((rows) => {
      if (rows.length > ROW_LIMIT) throw new Error("The original record exceeds the source read budget. Read its table directly with paging.");
      return rows;
    });
  }

  private async tickets(source: "jira" | "linear", where: string, limit: number) {
    const columns = source === "jira" ? "id key self fields" : "id identifier title description url trashed";
    return (await this.rows(source, "issues", columns, where, limit)).flatMap((row) => {
      if (row.trashed === true) return [];
      const id = string(row, "id");
      const jira = source === "jira";
      const fields = jira ? json(row.fields) : {};
      const permalink = url(jira
        ? string(row, "self").replace(/\/rest\/.*$/, "") + "/browse/" + encodeURIComponent(string(row, "key"))
        : string(row, "url"));
      return [{
        recordId: `${source}:${id}`, source, url: permalink,
        title: jira
          ? [string(row, "key"), field(fields.summary)].filter(Boolean).join(" ")
          : [string(row, "identifier"), string(row, "title")].filter(Boolean).join(" "),
        sections: [{ id, permalink, text: jira ? jiraText(fields.description) : string(row, "description") }],
      }];
    });
  }

  async findExact(exact: string, source: string | undefined, limit: number) {
    if ((!source || source === "jira" || source === "linear") && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(exact)) {
      const key = literal(exact.toUpperCase());
      const results = await Promise.all([
        source !== "linear" ? this.tickets("jira", `key = ${key}`, limit) : [],
        source !== "jira" ? this.tickets("linear", `identifier = ${key}`, limit) : [],
      ]);
      return results.flat().slice(0, limit);
    }
    if ((!source || source === "github") && /^(?:[\w.-]+\/)?[\w.-]+#\d+$/.test(exact)) {
      const slash = exact.indexOf("/");
      const key = exact.slice(slash + 1);
      const record = await this.github(key, false);
      if (!record || slash >= 0 && !record.url?.toLowerCase().startsWith(`https://github.com/${exact.slice(0, slash).toLowerCase()}/`)) return [];
      return [record];
    }
    return null;
  }

  async open(recordId: string): Promise<RecordContent | null> {
    const colon = recordId.indexOf(":");
    const source = recordId.slice(0, colon);
    const id = recordId.slice(colon + 1);
    if (colon < 1 || !id) throw new Error("Invalid recordId. Use a recordId returned by search or find.");
    switch (source) {
      case "jira":
      case "linear": return this.ticket(source, id);
      case "github": return id.includes("/") ? this.githubDoc(id) : this.github(id, true);
      case "slack": return this.slack(id);
      case "meetings": return this.meeting(id);
      case "people": return this.person(id);
      case "notion": return this.notion(id);
      default: throw new Error("No original-record reader for this source. Use catalog and read_table for precise raw access.");
    }
  }

  private async ticket(source: "jira" | "linear", id: string) {
    const [head] = await this.tickets(source, `id = ${literal(id)}`, 1);
    if (!head) return null;
    const jira = source === "jira";
    const comments = await this.rows(source, jira ? "issue_comments" : "comments",
      jira ? "id body created" : "id body created_at url",
      `${jira ? "issue_id" : "issue"} = ${literal(id)}`);
    comments.sort((a, b) => {
      const at = jira ? "created" : "created_at";
      return string(a, at).localeCompare(string(b, at)) || string(a, "id").localeCompare(string(b, "id"));
    });
    head.sections.push(...comments.map((row) => ({
      id: string(row, "id"), at: string(row, jira ? "created" : "created_at"),
      text: jira ? jiraText(row.body) : string(row, "body"),
      permalink: jira && head.url
        ? `${head.url}?focusedCommentId=${encodeURIComponent(string(row, "id"))}`
        : url(string(row, "url")),
    })));
    return head;
  }

  private async githubDoc(key: string): Promise<RecordContent | null> {
    const [row] = await this.rows("github_docs", "contents", "id text html_url sha", `id = ${literal(key)}`, 1);
    if (!row) return null;
    const link = url(string(row, "html_url"));
    return { recordId: `github:${key}`, source: "github", title: key, url: link,
      sections: [{ id: string(row, "sha"), text: string(row, "text"), permalink: link }] };
  }

  private async github(key: string, withComments: boolean): Promise<RecordContent | null> {
    const match = /^([\w.-]+)#(\d{1,12})$/.exec(key);
    if (!match) return null;
    const [, repo, number] = match;
    const [row] = await this.rows("github", "issues", "id title body html_url",
      `number = ${Number(number)} AND (strpos(html_url, ${literal(`/${repo}/issues/`)}) > 0 OR strpos(html_url, ${literal(`/${repo}/pull/`)}) > 0)`, 1);
    if (!row) return null;
    const link = url(string(row, "html_url"));
    const id = string(row, "id");
    const sections: Section[] = [{ id, text: string(row, "body"), permalink: link }];
    if (withComments && /^\d+$/.test(id)) {
      const [comments, reviews] = await Promise.all([
        this.rows("github", "issue_comments", "id body created_at html_url", `item_id = ${id}`),
        this.rows("github", "review_comments", "id body created_at html_url path", `item_id = ${id}`),
      ]);
      sections.push(...[...comments, ...reviews].sort((a, b) =>
        string(a, "created_at").localeCompare(string(b, "created_at")) || string(a, "id").localeCompare(string(b, "id")))
        .map((c) => ({
          id: string(c, "id"), text: [string(c, "path"), string(c, "body")].filter(Boolean).join("\n"),
          permalink: url(string(c, "html_url")), at: string(c, "created_at"),
        })));
    }
    return { recordId: `github:${key}`, source: "github", title: `${key} ${string(row, "title")}`, url: link, sections };
  }

  private async slack(key: string): Promise<RecordContent | null> {
    const match = /^([A-Z0-9]+):(\d+\.\d+)$/.exec(key);
    if (!match) return null;
    const [, channel, ts] = match;
    const where = `channel = ${literal(channel)} AND (ts = ${literal(ts)} OR thread_ts = ${literal(ts)})`;
    const columns = "ts text permalink _dlt_load_id";
    const [messages, replies] = await Promise.all([
      this.rows("slack", "messages", columns, where), this.rows("slack", "replies", columns, where),
    ]);
    const posts = new Map<string, Row>();
    for (const row of [...messages, ...replies]) {
      const timestamp = string(row, "ts");
      const old = posts.get(timestamp);
      if (!old || string(row, "_dlt_load_id") >= string(old, "_dlt_load_id")) posts.set(timestamp, row);
    }
    if (!posts.size) return null;
    const permalink = (timestamp: string) => url(string(posts.get(timestamp) ?? {}, "permalink")) ??
      (this.slackOrigin ? `${this.slackOrigin}/archives/${channel}/p${timestamp.replace(".", "")}` : null);
    const sections = [...posts].sort(([a], [b]) => a.localeCompare(b)).map(([id, row]) => ({
      id, text: string(row, "text"), permalink: permalink(id),
      at: new Date(Number(id) * 1000).toISOString(),
    }));
    const title = (string(posts.get(ts) ?? {}, "text") || sections[0]!.text).trim().replace(/\s+/g, " ").slice(0, 100);
    return { recordId: `slack:${key}`, source: "slack", title, url: permalink(ts), sections };
  }

  private async meeting(key: string): Promise<RecordContent | null> {
    const sections: Section[] = [];
    const tables = { documents: ["content"], transcript: ["text"], questions: ["text"], suggestions: ["say", "text", "why"] };
    const where = `strpos(_ab_source_file_url, ${literal(`/${key}/`)}) > 0`;
    const pages = await Promise.all(Object.entries(tables).map(async ([table, fields]) => ({
      table, fields, rows: await this.rows("meetings", table, "_ab_source_file_url line data", where),
    })));
    for (const { table, fields, rows } of pages) {
      rows.sort((a, b) => string(a, "_ab_source_file_url").localeCompare(string(b, "_ab_source_file_url")) ||
        Number(a.line) - Number(b.line));
      for (const row of rows) {
        const data = json(row.data);
        const text = [...new Set(fields.map((f) => field(data[f])).filter(Boolean))].join(" ");
        if (!text) continue;
        const speaker = field(data.speaker);
        sections.push({
          id: `${table}:${row.line}`, text: speaker ? `${speaker}: ${text}` : text,
          permalink: null, at: field(data.at) || undefined, speaker: speaker || undefined,
        });
      }
    }
    return sections.length ? { recordId: `meetings:${key}`, source: "meetings", title: key, url: null, sections } : null;
  }

  private async person(key: string): Promise<RecordContent | null> {
    const where = `strpos(lower(data), ${literal(key.toLowerCase())}) > 0`;
    const [people, overrides] = await Promise.all([
      this.rows("people", "people", "data", where), this.rows("people", "overrides", "data", where),
    ]);
    const profile: Json = {};
    for (const row of people) {
      const data = json(row.data);
      const person = json(data.data);
      if (field(person.email ?? data.email ?? data.key).toLowerCase() === key.toLowerCase()) Object.assign(profile, person);
    }
    for (const row of overrides) {
      const override = json(row.data);
      if (field(override.email ?? override.key).toLowerCase() === key.toLowerCase()) {
        Object.assign(profile, Object.fromEntries(Object.entries(override).filter(([, value]) => Boolean(value))));
      }
    }
    if (!Object.keys(profile).length) return null;
    const columns = ["email", "name", "displayName", "jobTitle", "department", "team", "managerSlack", "timezone", "slack", "github", "jiraName"];
    return {
      recordId: `people:${key}`, source: "people", title: field(profile.displayName || profile.name) || key,
      url: null, sections: columns.filter((key) => profile[key]).map((id) => ({
        id, text: `${id}: ${profile[id]}`, permalink: null,
      })),
    };
  }

  private async notion(key: string): Promise<RecordContent | null> {
    const where = `id = ${literal(key)}`;
    const [[page], [trash]] = await Promise.all([
      this.rows("notion", "pages", "value last_edited_time", where, 1),
      this.rows("notion", "trashed_pages", "last_edited_time", where, 1),
    ]);
    if (!page || trash && Number(trash.last_edited_time) >= Number(page.last_edited_time)) return null;
    let root = json(json(page.value).value);
    if (root.alive === false) return null;
    const permalink = "https://www.notion.so/" + encodeURIComponent(key.replaceAll("-", ""));
    const rows = await this.rows("notion", "records", "id table value",
      `page_id = ${literal(key)} AND (\`table\` = 'block' OR \`table\` = 'comment')`);
    const blocks = new Map(rows.filter((r) => r.table === "block").map((r) => [string(r, "id"), json(json(r.value).value)]));
    root = { ...blocks.get(key), ...root };
    const sections: Section[] = [];
    const visited = new Set<string>();
    const children = (node: Json): string[] => Array.isArray(node.content) ? node.content.filter((v) => typeof v === "string") : [];
    const stack = [key];
    while (stack.length) {
      const id = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const node = id === key ? root : blocks.get(id);
      if (!node || node.alive === false) continue;
      const text = Object.values(json(node.properties)).map(rich).filter(Boolean).join("\n");
      if (text) sections.push({ id, text, permalink: `${permalink}#${encodeURIComponent(id.replaceAll("-", ""))}` });
      if (id === key || (node.type !== "page" && node.type !== "collection_view_page")) stack.push(...children(node).reverse());
    }
    for (const row of rows.filter((r) => r.table === "comment")) {
      const comment = json(json(row.value).value);
      const text = rich(comment.text);
      if (comment.alive !== false && text) sections.push({ id: string(row, "id"), text, permalink: null });
    }
    return { recordId: `notion:${key}`, source: "notion", title: rich(json(root.properties).title) || "Untitled", url: permalink, sections };
  }
}
