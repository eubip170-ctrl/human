/**
 * Ricerca web gratuita.
 *
 * - Se TAVILY_API_KEY è impostata usa Tavily (piano gratuito: 1.000 ricerche
 *   al mese, senza carta di credito). È l'opzione più affidabile su Vercel.
 * - Altrimenti, o se Tavily fallisce, legge la versione HTML di DuckDuckGo:
 *   nessuna chiave e nessun costo, ma DuckDuckGo può bloccare le richieste
 *   automatiche provenienti dai server cloud.
 */

export type SearchTimeRange = "day" | "week" | "month" | "year" | "any";

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
}

export interface SearchResponse {
  provider: "tavily" | "duckduckgo";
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
  if (process.env.TAVILY_API_KEY) {
    try {
      return await tavilySearch(opts, process.env.TAVILY_API_KEY);
    } catch (err) {
      // Quota esaurita o servizio non disponibile: proviamo DuckDuckGo.
      console.warn("[jev] Tavily non disponibile, uso DuckDuckGo:", err);
    }
  }
  return duckDuckGoSearch(opts);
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
      "DuckDuckGo ha bloccato la ricerca automatica. Imposta TAVILY_API_KEY (piano gratuito) per ricerche affidabili.",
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
