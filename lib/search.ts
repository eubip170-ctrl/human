/**
 * Ricerca web gratuita su più motori.
 *
 * Ogni ricerca interroga in parallelo i primi motori configurati (di default 2,
 * JEV_SEARCH_ENGINES), unisce i risultati togliendo i doppioni e segnala i
 * motori che hanno fallito. Se nessuno risponde, prova i successivi.
 * Un motore che esaurisce la quota viene messo in pausa per 15 minuti.
 *
 * Motori, nell'ordine di default (cambialo con JEV_SEARCH_ORDER):
 *  - keenable   KEENABLE_API_KEY    quota gratuita molto ampia, indice proprio
 *  - tinyfish   TINYFISH_API_KEY    gratuito, con limiti di frequenza
 *  - langsearch LANGSEARCH_API_KEY  gratuito, con quota giornaliera
 *  - serper     SERPER_API_KEY      risultati Google, 2.500 ricerche gratuite all'iscrizione
 *  - exa        EXA_API_KEY         ricerca semantica, crediti gratuiti mensili
 *  - tavily     TAVILY_API_KEY      1.000 crediti gratuiti al mese
 *  - searxng    SEARXNG_BASE_URL    istanza propria
 *  - duckduckgo                     senza chiave, spesso bloccato dai server cloud
 *
 * Il filtro per piattaforma (domains) usa i filtri nativi dove esistono
 * (Exa, Tavily, Keenable con un solo dominio) e altrimenti gli operatori
 * site: nella query.
 */

export type SearchTimeRange = "day" | "week" | "month" | "year" | "any";

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
  /** Motori che hanno trovato questo risultato. */
  found_by?: string[];
}

export interface SearchResponse {
  query: string;
  domains?: string[];
  engines: string[];
  results: SearchResult[];
  /** Motori che non hanno risposto, con il motivo. */
  failures?: string[];
}

export interface SearchOptions {
  query: string;
  time_range: SearchTimeRange;
  news: boolean;
  max_results: number;
  /** Limita ai domini indicati, es. ["reddit.com", "x.com"]. */
  domains?: string[];
}

type DomainSupport = "multi" | "single" | "operator";

interface Engine {
  id: string;
  enabled: () => boolean;
  domains: DomainSupport;
  run: (o: SearchOptions) => Promise<SearchResult[]>;
}

class QuotaError extends Error {}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const COOLDOWN_MS = 15 * 60 * 1000;
const cooldown = new Map<string, number>();

const ENGINES: Engine[] = [
  { id: "keenable", enabled: () => !!process.env.KEENABLE_API_KEY, domains: "single", run: keenableSearch },
  { id: "tinyfish", enabled: () => !!process.env.TINYFISH_API_KEY, domains: "operator", run: tinyfishSearch },
  { id: "langsearch", enabled: () => !!process.env.LANGSEARCH_API_KEY, domains: "operator", run: langsearchSearch },
  { id: "serper", enabled: () => !!process.env.SERPER_API_KEY, domains: "operator", run: serperSearch },
  { id: "exa", enabled: () => !!process.env.EXA_API_KEY, domains: "multi", run: exaSearch },
  { id: "tavily", enabled: () => !!process.env.TAVILY_API_KEY, domains: "multi", run: tavilySearch },
  { id: "searxng", enabled: () => !!process.env.SEARXNG_BASE_URL, domains: "operator", run: searxngSearch },
  { id: "duckduckgo", enabled: () => true, domains: "operator", run: duckDuckGoSearch },
];

/** Motori utilizzabili per questa ricerca, nell'ordine di preferenza. */
function pickEngines(domains: string[]): Engine[] {
  const custom = (process.env.JEV_SEARCH_ORDER || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  let list = ENGINES.filter((e) => e.enabled());
  if (custom.length > 0) {
    const rank = (e: Engine) => (custom.includes(e.id) ? custom.indexOf(e.id) : custom.length + ENGINES.indexOf(e));
    list = [...list].sort((a, b) => rank(a) - rank(b));
  }
  // Con più piattaforme insieme conviene partire dai motori con filtro nativo o con l'indice di Google.
  if (domains.length > 1) {
    const preferred = ["exa", "tavily", "serper"];
    list = [...list.filter((e) => preferred.includes(e.id)), ...list.filter((e) => !preferred.includes(e.id))];
  }
  const now = Date.now();
  return list.filter(
    (e) => (cooldown.get(e.id) ?? 0) < now && !(e.domains === "single" && domains.length > 1),
  );
}

export async function webSearch(opts: SearchOptions): Promise<SearchResponse> {
  const domains = [...new Set((opts.domains ?? []).map((d) => d.toLowerCase()))];
  const engines = pickEngines(domains);
  if (engines.length === 0) throw new Error("Tutti i motori di ricerca sono in pausa per quota esaurita: riprova tra qualche minuto");
  const fanout = Math.max(1, Number(process.env.JEV_SEARCH_ENGINES) || 2);
  // DuckDuckGo resta solo come ultima riserva: non lo affianchiamo ai motori con chiave.
  const keyed = engines.filter((e) => e.id !== "duckduckgo");
  const firstWave = (keyed.length > 0 ? keyed : engines).slice(0, fanout);
  const rest = engines.filter((e) => !firstWave.includes(e));

  const failures: string[] = [];
  const lists: { id: string; results: SearchResult[] }[] = [];

  const runEngine = async (e: Engine) => {
    try {
      const results = await e.run(withDomains(opts, domains, e.domains));
      lists.push({ id: e.id, results });
      if (results.length === 0) failures.push(`${e.id}: nessun risultato`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof QuotaError) cooldown.set(e.id, Date.now() + COOLDOWN_MS);
      console.warn(`[nevis] ricerca ${e.id} fallita:`, message);
      failures.push(message.toLowerCase().startsWith(e.id) ? message : `${e.id}: ${message}`);
    }
  };

  await Promise.all(firstWave.map(runEngine));
  // Se la prima ondata non ha trovato niente, prova gli altri motori uno alla volta.
  for (const e of rest) {
    if (lists.some((l) => l.results.length > 0)) break;
    await runEngine(e);
  }

  const used = lists.filter((l) => l.results.length > 0);
  if (used.length === 0 && failures.length > 0 && lists.length === 0) {
    throw new Error(`Ricerca web non riuscita (${failures.join("; ")})`);
  }

  // Ordine dei motori come da preferenza, poi risultati alternati per posizione.
  used.sort((a, b) => engines.findIndex((e) => e.id === a.id) - engines.findIndex((e) => e.id === b.id));
  const limit = Math.min(15, opts.max_results + (used.length > 1 ? 5 : 0));
  return {
    query: opts.query,
    domains: domains.length ? domains : undefined,
    engines: used.map((l) => l.id),
    results: mergeResults(used, limit),
    failures: failures.length ? failures : undefined,
  };
}

function withDomains(opts: SearchOptions, domains: string[], support: DomainSupport): SearchOptions {
  if (domains.length === 0) return opts;
  if (support === "multi" || (support === "single" && domains.length === 1)) return { ...opts, domains };
  const sites = domains.map((d) => `site:${d}`);
  const filter = sites.length === 1 ? sites[0] : `(${sites.join(" OR ")})`;
  return { ...opts, query: `${opts.query} ${filter}`, domains: undefined };
}

function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) if (/^utm_|^ref$|^fbclid$|^gclid$/i.test(key)) u.searchParams.delete(key);
    return `${u.hostname.replace(/^(www|old|new|m)\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`.toLowerCase();
  } catch {
    return url;
  }
}

export function mergeResults(lists: { id: string; results: SearchResult[] }[], limit: number): SearchResult[] {
  const byUrl = new Map<string, SearchResult>();
  const longest = Math.max(0, ...lists.map((l) => l.results.length));
  for (let i = 0; i < longest; i++) {
    for (const list of lists) {
      const r = list.results[i];
      if (!r?.url) continue;
      const key = normalizeUrl(r.url);
      const existing = byUrl.get(key);
      if (existing) {
        existing.found_by = [...new Set([...(existing.found_by ?? []), list.id])];
        if (!existing.snippet && r.snippet) existing.snippet = r.snippet;
        if (!existing.published && r.published) existing.published = r.published;
      } else {
        byUrl.set(key, { ...r, found_by: [list.id] });
      }
    }
  }
  return [...byUrl.values()].slice(0, limit);
}

/* ------------------------------------------------------------------ */
/* Utilità comuni                                                      */
/* ------------------------------------------------------------------ */

const DAYS: Record<Exclude<SearchTimeRange, "any">, number> = { day: 1, week: 7, month: 30, year: 365 };

/** Data di inizio (YYYY-MM-DD) per il periodo richiesto. */
function sinceDate(range: SearchTimeRange): string | undefined {
  if (range === "any") return undefined;
  return new Date(Date.now() - DAYS[range] * 86_400_000).toISOString().slice(0, 10);
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

async function postJson(url: string, name: string, headers: Record<string, string>, body: unknown, timeout = 20_000) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
    cache: "no-store",
  });
  return checkResponse(res, name);
}

async function checkResponse(res: Response, name: string) {
  if (res.status === 429 || res.status === 402) {
    throw new QuotaError(`${name}: quota o limite di richieste raggiunto (HTTP ${res.status})`);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`${name}: chiave non valida o senza accesso (HTTP ${res.status})`);
  if (!res.ok) throw new Error(`${name} HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

function toResults(
  list: unknown,
  pick: (r: Record<string, unknown>) => { title?: string; url?: string; snippet?: string; published?: string },
  max: number,
  snippetMax = 500,
): SearchResult[] {
  const out: SearchResult[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== "object") continue;
    const r = pick(raw as Record<string, unknown>);
    if (!r.url || !/^https?:\/\//.test(r.url)) continue;
    out.push({
      title: r.title || r.url,
      url: r.url,
      snippet: r.snippet ? clip(r.snippet, snippetMax) : undefined,
      published: r.published,
    });
  }
  return out.slice(0, max);
}

/* ------------------------------------------------------------------ */
/* Keenable                                                            */
/* ------------------------------------------------------------------ */

async function keenableSearch(o: SearchOptions): Promise<SearchResult[]> {
  const body: Record<string, unknown> = { query: o.query, max_results: o.max_results, snippet_max_length: 600 };
  const since = sinceDate(o.time_range);
  if (since) body.published_after = since;
  if (o.domains?.length === 1) body.site = o.domains[0];
  const data = await postJson("https://api.keenable.ai/v1/search", "Keenable", { "X-API-Key": process.env.KEENABLE_API_KEY! }, body);
  return toResults(
    data.results,
    (r) => ({ title: str(r.title), url: str(r.url), snippet: str(r.snippet) ?? str(r.description), published: str(r.published_at) }),
    o.max_results,
  );
}

/* ------------------------------------------------------------------ */
/* TinyFish (TinySearch)                                               */
/* ------------------------------------------------------------------ */

async function tinyfishSearch(o: SearchOptions): Promise<SearchResult[]> {
  const url = new URL(process.env.TINYFISH_SEARCH_URL || "https://api.search.tinyfish.ai");
  url.searchParams.set("query", o.query);
  if (o.time_range !== "any") url.searchParams.set("recency_minutes", String(DAYS[o.time_range] * 24 * 60));
  if (o.news) url.searchParams.set("domain_type", "news");
  const res = await fetch(url, {
    headers: { "X-API-Key": process.env.TINYFISH_API_KEY!, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  });
  const data = await checkResponse(res, "TinyFish");
  return toResults(
    data.results ?? data.data ?? data.items,
    (r) => ({
      title: str(r.title),
      url: str(r.url) ?? str(r.link),
      snippet: str(r.snippet) ?? str(r.description) ?? str(r.content),
      published: str(r.published_date) ?? str(r.published) ?? str(r.date),
    }),
    o.max_results,
  );
}

/* ------------------------------------------------------------------ */
/* LangSearch                                                          */
/* ------------------------------------------------------------------ */

const LANGSEARCH_FRESHNESS: Record<SearchTimeRange, string> = {
  day: "oneDay",
  week: "oneWeek",
  month: "oneMonth",
  year: "oneYear",
  any: "noLimit",
};

async function langsearchSearch(o: SearchOptions): Promise<SearchResult[]> {
  const data = await postJson(
    "https://api.langsearch.com/v1/web-search",
    "LangSearch",
    { Authorization: `Bearer ${process.env.LANGSEARCH_API_KEY}` },
    { query: o.query, freshness: LANGSEARCH_FRESHNESS[o.time_range], count: o.max_results },
  );
  const inner = (data.data ?? data) as Record<string, unknown>;
  const pages = (inner.webPages as Record<string, unknown> | undefined)?.value;
  return toResults(
    pages,
    (r) => ({
      title: str(r.name) ?? str(r.title),
      url: str(r.url),
      snippet: str(r.snippet) ?? str(r.summary) ?? str(r.text),
      published: str(r.datePublished),
    }),
    o.max_results,
  );
}

/* ------------------------------------------------------------------ */
/* Serper (risultati Google)                                           */
/* ------------------------------------------------------------------ */

const SERPER_TBS: Record<SearchTimeRange, string> = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y", any: "" };

async function serperSearch(o: SearchOptions): Promise<SearchResult[]> {
  const body: Record<string, unknown> = { q: o.query, num: o.max_results };
  if (SERPER_TBS[o.time_range]) body.tbs = SERPER_TBS[o.time_range];
  const data = await postJson(
    `https://google.serper.dev/${o.news ? "news" : "search"}`,
    "Serper",
    { "X-API-KEY": process.env.SERPER_API_KEY! },
    body,
  );
  return toResults(
    o.news ? data.news : data.organic,
    (r) => ({ title: str(r.title), url: str(r.link), snippet: str(r.snippet), published: str(r.date) }),
    o.max_results,
  );
}

/* ------------------------------------------------------------------ */
/* Exa (ricerca semantica)                                             */
/* ------------------------------------------------------------------ */

async function exaSearch(o: SearchOptions): Promise<SearchResult[]> {
  const body: Record<string, unknown> = {
    query: o.query,
    type: "auto",
    numResults: o.max_results,
    contents: { highlights: true },
  };
  const since = sinceDate(o.time_range);
  if (since) body.startPublishedDate = `${since}T00:00:00.000Z`;
  if (o.domains?.length) body.includeDomains = o.domains;
  else if (o.news) body.category = "news";
  const data = await postJson("https://api.exa.ai/search", "Exa", { "x-api-key": process.env.EXA_API_KEY! }, body, 25_000);
  return toResults(
    data.results,
    (r) => ({
      title: str(r.title),
      url: str(r.url),
      snippet: Array.isArray(r.highlights) ? r.highlights.filter((h) => typeof h === "string").join(" … ") : str(r.text),
      published: str(r.publishedDate),
    }),
    o.max_results,
  );
}

/* ------------------------------------------------------------------ */
/* Tavily                                                              */
/* ------------------------------------------------------------------ */

async function tavilySearch(o: SearchOptions): Promise<SearchResult[]> {
  const body: Record<string, unknown> = {
    query: o.query,
    search_depth: "basic", // 1 credito per ricerca
    auto_parameters: false, // altrimenti Tavily può passare da solo a "advanced" (2 crediti)
    topic: o.news ? "news" : "general",
    max_results: o.max_results,
    include_answer: false,
    include_raw_content: false,
  };
  if (o.time_range !== "any") body.time_range = o.time_range;
  if (o.domains?.length) body.include_domains = o.domains;
  const data = await postJson("https://api.tavily.com/search", "Tavily", { Authorization: `Bearer ${process.env.TAVILY_API_KEY}` }, body);
  return toResults(
    data.results,
    (r) => ({ title: str(r.title), url: str(r.url), snippet: str(r.content), published: str(r.published_date) }),
    o.max_results,
  );
}

/* ------------------------------------------------------------------ */
/* SearXNG (istanza propria, con formato JSON abilitato)               */
/* ------------------------------------------------------------------ */

async function searxngSearch(opts: SearchOptions): Promise<SearchResult[]> {
  const url = new URL("/search", process.env.SEARXNG_BASE_URL);
  url.searchParams.set("q", opts.query);
  url.searchParams.set("format", "json");
  url.searchParams.set("categories", opts.news ? "news" : "general");
  if (opts.time_range !== "any") url.searchParams.set("time_range", opts.time_range);

  const headers: Record<string, string> = { Accept: "application/json" };
  // Facoltativo: se l'istanza è protetta da un proxy, es. "Basic dXNlcjpwYXNz".
  if (process.env.SEARXNG_AUTH_HEADER) headers.Authorization = process.env.SEARXNG_AUTH_HEADER;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), cache: "no-store" });
  if (res.status === 403) throw new Error("SearXNG HTTP 403: abilita il formato json in settings.yml");
  const data = await checkResponse(res, "SearXNG");
  return toResults(
    data.results,
    (r) => ({ title: str(r.title), url: str(r.url), snippet: str(r.content), published: str(r.publishedDate) }),
    opts.max_results,
    400,
  );
}

/* ------------------------------------------------------------------ */
/* DuckDuckGo (HTML)                                                   */
/* ------------------------------------------------------------------ */

const DDG_TIME: Record<SearchTimeRange, string> = { day: "d", week: "w", month: "m", year: "y", any: "" };

async function duckDuckGoSearch(opts: SearchOptions): Promise<SearchResult[]> {
  const form = new URLSearchParams({ q: opts.query, kl: "wt-wt" });
  if (DDG_TIME[opts.time_range]) form.set("df", DDG_TIME[opts.time_range]);

  const res = await fetch("https://html.duckduckgo.com/html/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
      "Accept-Language": "it-IT,it;q=0.9,en;q=0.8",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok && res.status !== 202) throw new Error(`DuckDuckGo HTTP ${res.status}`);

  const html = await res.text();
  const results = parseDuckDuckGoHtml(html).slice(0, opts.max_results);

  if (results.length === 0 && /anomaly|captcha|challenge/i.test(html)) {
    throw new Error(
      "DuckDuckGo ha bloccato la ricerca automatica: configura almeno un motore con chiave gratuita (es. KEENABLE_API_KEY).",
    );
  }
  return results;
}

export function parseDuckDuckGoHtml(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  // Ogni risultato è un blocco "result" che contiene un link result__a e uno snippet.
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1);

  for (const block of blocks) {
    if (/result--ad\b/.test(block.slice(0, 200))) continue; // annunci sponsorizzati

    const link = block.match(/<a[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!link) continue;

    const url = resolveDuckDuckGoUrl(decodeEntities(link[1]));
    if (!url || /duckduckgo\.com\/y\.js/.test(url)) continue;

    const snippet = block.match(/<a[^>]+class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    results.push({
      title: stripTags(link[2]),
      url,
      snippet: snippet ? clip(stripTags(snippet[1]), 400) : undefined,
    });
  }

  // Rimuove i duplicati mantenendo l'ordine.
  const seen = new Set<string>();
  return results.filter((r) => (seen.has(r.url) ? false : (seen.add(r.url), true)));
}

function resolveDuckDuckGoUrl(href: string): string | null {
  try {
    const u = new URL(href, "https://duckduckgo.com");
    const target = u.searchParams.get("uddg");
    const finalUrl = target ? decodeURIComponent(target) : u.toString();
    return /^https?:\/\//.test(finalUrl) ? finalUrl : null;
  } catch {
    return null;
  }
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function clip(s: string, max: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
