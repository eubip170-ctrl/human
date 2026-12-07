import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Lettura gratuita di una pagina web: scarica l'HTML dal nostro server e ne
 * estrae il testo principale con Mozilla Readability. Se il sito blocca la
 * richiesta o la pagina è generata con JavaScript, ripiega su TinyFish Fetch
 * (TINYFISH_API_KEY, gratuito, apre la pagina in un browser vero) e poi su
 * Tavily Extract (TAVILY_API_KEY, 1 credito ogni 5 pagine).
 */

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_CHARS = Number(process.env.JEV_MAX_PAGE_CHARS || 20_000);
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export interface PageContent {
  url: string;
  title: string | null;
  text: string;
  truncated: boolean;
  fetched_at: string;
  via: "direct" | "tinyfish" | "tavily";
}

export async function readPage(rawUrl: string): Promise<PageContent> {
  try {
    return await readDirect(rawUrl);
  } catch (err) {
    // Gli URL rifiutati per sicurezza non vanno girati a nessun servizio.
    if (err instanceof UnsafeUrlError) throw err;
    const fallbacks: Array<() => Promise<PageContent>> = [];
    const tinyfishKey = process.env.TINYFISH_API_KEY;
    const tavilyKey = process.env.TAVILY_API_KEY;
    if (tinyfishKey) fallbacks.push(() => readWithTinyfish(rawUrl, tinyfishKey));
    if (tavilyKey) fallbacks.push(() => readWithTavily(rawUrl, tavilyKey));
    for (const fallback of fallbacks) {
      try {
        return await fallback();
      } catch (fallbackErr) {
        console.warn("[jev] lettura di riserva fallita:", fallbackErr instanceof Error ? fallbackErr.message : fallbackErr);
      }
    }
    throw err; // l'errore della lettura diretta è il più utile da mostrare
  }
}

/* ------------------------------------------------------------------ */
/* Lettura diretta                                                     */
/* ------------------------------------------------------------------ */

class UnsafeUrlError extends Error {}

async function readDirect(rawUrl: string): Promise<PageContent> {
  let url = await assertPublicUrl(rawUrl);
  let res: Response | null = null;

  // Redirect gestiti a mano per ricontrollare ogni destinazione.
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    res = await fetch(url, {
      redirect: "manual",
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        "Accept-Language": "it-IT,it;q=0.9,en;q=0.8",
      },
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      url = await assertPublicUrl(new URL(location, url).href);
      continue;
    }
    break;
  }
  if (!res) throw new Error("Nessuna risposta");
  if (res.status >= 300 && res.status < 400) throw new Error("Troppi redirect");
  if (res.status === 401 || res.status === 403 || res.status === 429) {
    throw new Error(`Il sito ha bloccato la lettura (HTTP ${res.status})`);
  }
  if (!res.ok) throw new Error(`Pagina non disponibile (HTTP ${res.status})`);

  const type = (res.headers.get("content-type") || "").toLowerCase();
  const isHtml = type.includes("html") || type === "";
  const isText = type.startsWith("text/") || type.includes("json") || type.includes("xml");
  if (!isHtml && !isText) throw new Error(`Formato non supportato (${type})`);

  const body = await readLimited(res);
  let title: string | null = null;
  let text: string;

  if (isHtml) {
    // Caricati solo quando servono: un problema in queste librerie non deve bloccare l'intera API.
    const [{ parseHTML }, { Readability }] = await Promise.all([
      import("linkedom"),
      import("@mozilla/readability"),
    ]);
    // linkedom costruisce solo il DOM: gli script della pagina non vengono eseguiti.
    const { document } = parseHTML(body);
    const article = new Readability(document as unknown as Document).parse();
    title = article?.title || document.title || null;
    text = article?.textContent || document.body?.textContent || "";
  } else {
    text = body;
  }

  text = text.replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim();
  if (text.length < 200) {
    throw new Error("Contenuto non leggibile (pagina vuota o generata da JavaScript)");
  }
  return finish(url.href, title, text, "direct");
}

async function readLimited(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/** Accetta solo URL http(s) pubblici: niente rete interna, localhost o metadati cloud. */
async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("URL non valido");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new UnsafeUrlError("Solo URL http o https");
  if (url.username || url.password) throw new UnsafeUrlError("URL con credenziali non ammesso");
  if (url.port && !["80", "443"].includes(url.port)) throw new UnsafeUrlError("Porta non ammessa");

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) throw new UnsafeUrlError("Indirizzo interno non ammesso");

  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new UnsafeUrlError("Indirizzo interno non ammesso");
  }
  return url;
}

function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local e metadati cloud
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

/* ------------------------------------------------------------------ */
/* Ripiego: TinyFish Fetch (browser vero, gratuito)                    */
/* ------------------------------------------------------------------ */

async function readWithTinyfish(rawUrl: string, apiKey: string): Promise<PageContent> {
  const res = await fetch(process.env.TINYFISH_FETCH_URL || "https://api.fetch.tinyfish.ai", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": apiKey },
    body: JSON.stringify({ urls: [rawUrl], format: "markdown" }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`TinyFish Fetch HTTP ${res.status}`);
  const data = (await res.json()) as {
    results?: { url?: string; final_url?: string; title?: string; text?: string }[];
  };
  const page = data.results?.[0];
  // Gli URL non letti finiscono in errors[]: controlliamo il contenuto.
  if (!page || typeof page.text !== "string" || page.text.trim().length < 200) {
    throw new Error("TinyFish Fetch non è riuscito a leggere la pagina");
  }
  return finish(page.final_url || page.url || rawUrl, page.title || null, page.text.trim(), "tinyfish");
}

/* ------------------------------------------------------------------ */
/* Ripiego: Tavily Extract                                             */
/* ------------------------------------------------------------------ */

async function readWithTavily(rawUrl: string, apiKey: string): Promise<PageContent> {
  const res = await fetch("https://api.tavily.com/extract", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ urls: [rawUrl], extract_depth: "basic", format: "text" }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`Tavily Extract HTTP ${res.status}`);
  const data = (await res.json()) as { results?: { url: string; raw_content?: string }[] };
  const page = data.results?.[0];
  // Una risposta 200 può contenere l'URL tra i falliti: controlliamo il contenuto.
  if (!page?.raw_content || page.raw_content.trim().length < 200) {
    throw new Error("Tavily Extract non è riuscito a leggere la pagina");
  }
  return finish(page.url || rawUrl, null, page.raw_content.trim(), "tavily");
}

function finish(url: string, title: string | null, text: string, via: PageContent["via"]): PageContent {
  return {
    url,
    title,
    text: text.slice(0, MAX_CHARS),
    truncated: text.length > MAX_CHARS,
    fetched_at: new Date().toISOString(),
    via,
  };
}
