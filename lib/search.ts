/**
 * Ricerca web gratuita. I provider vengono provati in quest'ordine, saltando
 * quelli non configurati o che falliscono:
 *
 * 1. TinyFish (TINYFISH_API_KEY): ricerca gratuita senza carta di credito,
 *    con limiti di frequenza (decine di ricerche al minuto).
 * 2. Tavily (TAVILY_API_KEY): piano gratuito di 1.000 crediti al mese, senza
 *    carta di credito; ogni ricerca "basic" costa 1 credito.
 * 3. SearXNG (SEARXNG_BASE_URL): metamotore open source sulla tua istanza,
 *    nessun costo per ricerca (paghi solo l'eventuale server).
 * 4. DuckDuckGo HTML: nessuna chiave e nessun costo, ma senza API ufficiale e
 *    spesso bloccato dagli IP dei server cloud. È l'ultima spiaggia.
 */

export type SearchTimeRange = "day" | "week" | "month" | "year" | "any";

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
}

export interface SearchResponse {
  provider: "tinyfish" | "tavily" | "searxng" | "duckduckgo";
  query: string;
  results: SearchResult[];
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export async function webSearch(opts: {
  query: string;
  time_range: SearchTimeRange;
  news: boolean;
  max_results: number;
}): Promise<SearchResponse> {
  const providers: Array<[string, () => Promise<SearchResponse>]> = [];
  const tinyfishKey = process.env.TINYFISH_API_KEY;
  const tavilyKey = process.env.TAVILY_API_KEY;
  const searxngUrl = process.env.SEARXNG_BASE_URL;
  if (tinyfishKey) providers.push(["TinyFish", () => tinyfishSearch(opts, tinyfishKey)]);
  if (tavilyKey) providers.push(["Tavily", () => tavilySearch(opts, tavilyKey)]);
  if (searxngUrl) providers.push(["SearXNG", () => searxngSearch(opts, searxngUrl)]);
  providers.push(["DuckDuckGo", () => duckDuckGoSearch(opts)]);

  const failures: string[] = [];
  for (const [name, run] of providers) {
    try {
      const res = await run();
      // Un provider che risponde senza risultati non è un errore, ma se ce ne
      // sono altri vale la pena provarli.
      if (res.results.length > 0 || name === providers.at(-1)![0]) return res;
      failures.push(`${name}: nessun risultato`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[jev] ricerca ${name} fallita:`, message);
      failures.push(`${name}: ${message}`);
    }
  }
  throw new Error(`Ricerca web non riuscita (${failures.join("; ")})`);
}

/* ------------------------------------------------------------------ */
/* TinyFish (TinySearch)                                               */
/* ------------------------------------------------------------------ */

const RECENCY_MINUTES: Record<Exclude<SearchTimeRange, "any">, number> = {
  day: 24 * 60,
  week: 7 * 24 * 60,
  month: 30 * 24 * 60,
  year: 365 * 24 * 60,
};

async function tinyfishSearch(
  opts: { query: string; time_range: SearchTimeRange; news: boolean; max_results: number },
  apiKey: string,
): Promise<SearchResponse> {
  const url = new URL(process.env.TINYFISH_SEARCH_URL || "https://api.search.tinyfish.ai");
  url.searchParams.set("query", opts.query);
  if (opts.time_range !== "any") url.searchParams.set("recency_minutes", String(RECENCY_MINUTES[opts.time_range]));
  if (opts.news) url.searchParams.set("domain_type", "news");

  const res = await fetch(url, {
    headers: { "X-API-Key": apiKey, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 429) throw new Error("TinyFish: limite di ricerche raggiunto");
  if (!res.ok) throw new Error(`TinyFish HTTP ${res.status}`);

  // Lettura tollerante: accettiamo i nomi di campo più comuni.
  const data = (await res.json()) as Record<string, unknown>;
  const list = (data.results ?? data.data ?? data.items ?? []) as Record<string, unknown>[];
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const results: SearchResult[] = [];
  for (const r of Array.isArray(list) ? list : []) {
    const link = str(r.url) ?? str(r.link);
    if (!link) continue;
    const snippet = str(r.snippet) ?? str(r.description) ?? str(r.content);
    results.push({
      title: str(r.title) ?? link,
      url: link,
      snippet: snippet ? clip(snippet, 500) : undefined,
      published: str(r.published_date) ?? str(r.published) ?? str(r.date),
    });
  }
  return { provider: "tinyfish", query: opts.query, results: results.slice(0, opts.max_results) };
}

/* ------------------------------------------------------------------ */
/* Tavily                                                              */
/* ------------------------------------------------------------------ */

async function tavilySearch(
  opts: { query: string; time_range: SearchTimeRange; news: boolean; max_results: number },
  apiKey: string,
): Promise<SearchResponse> {
  const body: Record<string, unknown> = {
    query: opts.query,
    search_depth: "basic", // 1 credito per ricerca
    auto_parameters: false, // altrimenti Tavily può passare da solo a "advanced" (2 crediti)
    topic: opts.news ? "news" : "general",
    max_results: opts.max_results,
    include_answer: false,
    include_raw_content: false,
  };
  if (opts.time_range !== "any") body.time_range = opts.time_range;

  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);

  const data = (await res.json()) as {
    results?: { title: string; url: string; content?: string; published_date?: string }[];
  };
  return {
    provider: "tavily",
    query: opts.query,
    results: (data.results ?? []).map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.content ? clip(r.content, 500) : undefined,
      published: r.published_date || undefined,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* SearXNG (istanza propria, con formato JSON abilitato)               */
/* ------------------------------------------------------------------ */

async function searxngSearch(
  opts: { query: string; time_range: SearchTimeRange; news: boolean; max_results: number },
  baseUrl: string,
): Promise<SearchResponse> {
  const url = new URL("/search", baseUrl);
  url.searchParams.set("q", opts.query);
  url.searchParams.set("format", "json");
  url.searchParams.set("categories", opts.news ? "news" : "general");
  if (opts.time_range !== "any") url.searchParams.set("time_range", opts.time_range);

  const headers: Record<string, string> = { Accept: "application/json" };
  // Facoltativo: se l'istanza è protetta da un proxy, es. "Basic dXNlcjpwYXNz".
  if (process.env.SEARXNG_AUTH_HEADER) headers.Authorization = process.env.SEARXNG_AUTH_HEADER;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), cache: "no-store" });
  if (res.status === 403) throw new Error("SearXNG HTTP 403: abilita il formato json in settings.yml");
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);

  const data = (await res.json()) as {
    results?: { title: string; url: string; content?: string; publishedDate?: string | null }[];
  };
  return {
    provider: "searxng",
    query: opts.query,
    results: (data.results ?? []).slice(0, opts.max_results).map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.content ? clip(r.content, 400) : undefined,
      published: r.publishedDate || undefined,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* DuckDuckGo (HTML)                                                   */
/* ------------------------------------------------------------------ */

const DDG_TIME: Record<SearchTimeRange, string> = { day: "d", week: "w", month: "m", year: "y", any: "" };

async function duckDuckGoSearch(opts: {
  query: string;
  time_range: SearchTimeRange;
  max_results: number;
}): Promise<SearchResponse> {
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
      "DuckDuckGo ha bloccato la ricerca automatica. Imposta TAVILY_API_KEY (piano gratuito) o SEARXNG_BASE_URL per ricerche affidabili.",
    );
  }
  return { provider: "duckduckgo", query: opts.query, results };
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
