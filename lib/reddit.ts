/**
 * Client Reddit minimale per l'API OAuth ufficiale (application-only).
 *
 * Richiede REDDIT_CLIENT_ID e REDDIT_CLIENT_SECRET di un'app Reddit già
 * approvata: da fine ottobre 2026 Reddit non accetta nuove richieste di
 * accesso alla Data API e sta chiudendo l'accesso anonimo (gennaio-marzo
 * 2027), quindi qui non c'è un ripiego sugli endpoint .json pubblici.
 * Senza credenziali gli strumenti reddit_* non vengono offerti all'agente.
 */

const USER_AGENT =
  process.env.REDDIT_USER_AGENT || "web:jev-marketing-agent:v0.1";

const SUBREDDIT_RE = /^[A-Za-z0-9_]{2,21}$/;
const POST_ID_RE = /^[a-z0-9]{4,10}$/;

export type Timeframe = "hour" | "day" | "week" | "month" | "year" | "all";

let cachedToken: { value: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  const id = process.env.REDDIT_CLIENT_ID;
  const secret = process.env.REDDIT_CLIENT_SECRET;
  if (!id || !secret) throw new Error("Credenziali Reddit non configurate");

  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.value;
  }

  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Autenticazione Reddit fallita (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    value: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  return cachedToken.value;
}

async function redditGet(path: string, params: Record<string, string>): Promise<unknown> {
  const token = await getAccessToken();
  const query = new URLSearchParams({ ...params, raw_json: "1" }).toString();
  const url = `https://oauth.reddit.com${path}?${query}`;
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Authorization: `Bearer ${token}`,
  };

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) throw new Error("Subreddit o post non trovato");
  if (res.status === 401) {
    cachedToken = null;
    throw new Error("Accesso all'API Reddit non autorizzato: l'app potrebbe non essere più abilitata");
  }
  if (res.status === 403) throw new Error("Reddit ha negato l'accesso (subreddit privato, bannato o in quarantena)");
  if (res.status === 429) throw new Error("Limite di richieste Reddit raggiunto, riprova tra poco");
  if (!res.ok) throw new Error(`Errore Reddit HTTP ${res.status}`);
  return res.json();
}

interface RawPost {
  id: string;
  title: string;
  subreddit: string;
  author: string;
  score: number;
  upvote_ratio?: number;
  num_comments: number;
  created_utc: number;
  permalink: string;
  url?: string;
  selftext?: string;
  link_flair_text?: string | null;
  over_18?: boolean;
  stickied?: boolean;
  is_self?: boolean;
}

interface RawComment {
  author: string;
  body: string;
  score: number;
  created_utc: number;
  permalink: string;
  stickied?: boolean;
}

interface Listing<T> {
  data: { children: Array<{ kind: string; data: T }> };
}

function truncate(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function formatPost(p: RawPost) {
  return {
    id: p.id,
    title: p.title,
    subreddit: `r/${p.subreddit}`,
    author: `u/${p.author}`,
    score: p.score,
    upvote_ratio: p.upvote_ratio,
    num_comments: p.num_comments,
    created: new Date(p.created_utc * 1000).toISOString(),
    flair: p.link_flair_text || undefined,
    reddit_url: `https://www.reddit.com${p.permalink}`,
    external_url: p.is_self === false ? p.url : undefined,
    text_excerpt: truncate(p.selftext, 600),
    nsfw: p.over_18 || undefined,
  };
}

function normalizeSubreddit(name: string): string {
  const clean = name.trim().replace(/^\/?r\//i, "");
  if (!SUBREDDIT_RE.test(clean)) {
    throw new Error(`Nome subreddit non valido: "${name}"`);
  }
  return clean;
}

export async function getTopPosts(opts: {
  subreddit: string;
  sort: "top" | "hot" | "new" | "rising";
  timeframe: Timeframe;
  limit: number;
}) {
  const sub = normalizeSubreddit(opts.subreddit);
  const params: Record<string, string> = { limit: String(opts.limit) };
  if (opts.sort === "top") params.t = opts.timeframe;
  const data = (await redditGet(`/r/${sub}/${opts.sort}`, params)) as Listing<RawPost>;
  const posts = data.data.children
    .filter((c) => c.kind === "t3" && !c.data.stickied)
    .map((c) => formatPost(c.data));
  return { subreddit: `r/${sub}`, sort: opts.sort, timeframe: opts.timeframe, posts };
}

export async function searchPosts(opts: {
  query: string;
  subreddit?: string;
  sort: "relevance" | "top" | "new" | "comments";
  timeframe: Timeframe;
  limit: number;
}) {
  const params: Record<string, string> = {
    q: opts.query,
    sort: opts.sort,
    t: opts.timeframe,
    limit: String(opts.limit),
    type: "link",
  };
  let path = "/search";
  if (opts.subreddit) {
    path = `/r/${normalizeSubreddit(opts.subreddit)}/search`;
    params.restrict_sr = "1";
  }
  const data = (await redditGet(path, params)) as Listing<RawPost>;
  const posts = data.data.children
    .filter((c) => c.kind === "t3")
    .map((c) => formatPost(c.data));
  return { query: opts.query, subreddit: opts.subreddit ?? "tutto Reddit", posts };
}

export async function getPostComments(opts: { post_id: string; limit: number }) {
  const id = opts.post_id.trim().replace(/^t3_/, "").toLowerCase();
  if (!POST_ID_RE.test(id)) throw new Error(`ID post non valido: "${opts.post_id}"`);

  const data = (await redditGet(`/comments/${id}`, {
    sort: "top",
    limit: String(opts.limit),
    depth: "1",
  })) as [Listing<RawPost>, Listing<RawComment>];

  const post = data[0]?.data.children[0]?.data;
  const comments = (data[1]?.data.children ?? [])
    .filter((c) => c.kind === "t1" && !c.data.stickied)
    .slice(0, opts.limit)
    .map((c) => ({
      author: `u/${c.data.author}`,
      score: c.data.score,
      text: truncate(c.data.body, 700),
      url: `https://www.reddit.com${c.data.permalink}`,
    }));

  return {
    post: post ? { ...formatPost(post), text_excerpt: truncate(post.selftext, 2000) } : null,
    top_comments: comments,
  };
}
