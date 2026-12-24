// The Lance directory catalogs this server browses. BASED_LANCE_URI is the first; BASED_LANCE_CATALOGS
// adds more as comma-separated Name=root pairs, each read with the server's own storage credentials.
export interface ServerCatalog {
  id: string;
  name: string;
  root: string;
}

/** The catalogs listed in BASED_LANCE_CATALOGS, each with the id of its saved connection. */
export function extraCatalogs(): ServerCatalog[] {
  return (process.env.BASED_LANCE_CATALOGS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at).trim();
      const root = entry.slice(at + 1).trim();
      if (at < 1 || !root) throw new Error(`Write each BASED_LANCE_CATALOGS entry as Name=root, not "${entry}".`);
      return { id: `server-catalog-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, root };
    });
}

/** The root a catalog connection browses: its own listed root, else the server's first catalog. */
export function catalogRoot(connectionId: string): string {
  const root = extraCatalogs().find((catalog) => catalog.id === connectionId)?.root ?? process.env.BASED_LANCE_URI;
  if (!root) throw new Error("Set BASED_LANCE_URI on the server to browse a directory catalog.");
  return root;
}
