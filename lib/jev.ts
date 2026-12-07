/**
 * Client per Jev di TypeSafe AI, un modello "System One": non scrive testo,
 * restituisce decisioni tipizzate e calibrate (scelte, punteggi, probabilità).
 *
 * Qui lo usiamo per valutare e ordinare i contenuti trovati sul web (post,
 * articoli, discussioni) rispetto all'obiettivo dell'utente. Il formato delle
 * richieste è quello del pacchetto ufficiale @ai-sdk/typesafe-ai:
 * POST {base}/systemone con { model, state, questions }.
 */

const BASE_URL = (process.env.TYPESAFE_BASE_URL || "https://api.typesafe.ai/v1").replace(/\/+$/, "");
const MODEL = process.env.JEV_MODEL || "jev-latest";
const CONCURRENCY = 5;
const MAX_TEXT_CHARS = 3000;

type JevQuestion =
  | { type: "choice"; instructions?: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions?: string; criteria: string[] }
  | { type: "noul"; instructions?: string; criteria?: { true?: string; false?: string } };

type JevAnswer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence?: number | null }
  | { type: "score"; score: number; probabilities: Record<string, number>; confidence?: number | null }
  | { type: "noul"; noul: number };

interface JevResponse {
  model?: string | null;
  answers: Record<string, JevAnswer>;
  usage?: { input_tokens?: number | null; output_tokens?: number | null } | null;
}

function apiKey(): string {
  const key = process.env.TYPESAFE_API_KEY || process.env.TYPESAFE_AI_API_KEY;
  if (!key) throw new Error("Missing Jev key: set TYPESAFE_API_KEY");
  return key;
}

async function decide(
  state: unknown,
  questions: Record<string, JevQuestion>,
  signal?: AbortSignal,
): Promise<JevResponse> {
  const res = await fetch(`${BASE_URL}/systemone`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, state, questions }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    let detail = body.slice(0, 300);
    try {
      const err = JSON.parse(body);
      detail = err.message ?? err.error?.message ?? err.error ?? err.detail ?? detail;
    } catch {
      // risposta non JSON
    }
    if (res.status === 401 || res.status === 403) throw new Error(`Invalid Jev key or no access (HTTP ${res.status})`);
    if (res.status === 429) throw new Error("Jev rate limit reached, try again shortly");
    throw new Error(`Jev error HTTP ${res.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return (await res.json()) as JevResponse;
}

/* ------------------------------------------------------------------ */
/* Valutazione di contenuti per il marketing                           */
/* ------------------------------------------------------------------ */

export interface RankItem {
  id: string;
  title: string;
  url?: string;
  source?: string;
  text?: string;
}

export interface ExtraQuestion {
  instructions: string;
  type: "choice" | "yes_no";
  options?: string[];
}

const RELEVANCE_LEVELS = [
  "Not relevant to the goal at all",
  "Barely relevant: only touches the topic in passing",
  "Fairly relevant",
  "Very relevant",
  "Perfectly relevant and useful for the goal",
];

const ENGAGEMENT_LEVELS = [
  "Flat content, unlikely to generate interaction",
  "Limited interest",
  "Moderate interest",
  "Likely to spark discussion",
  "Highly engaging: strong potential for discussion and sharing",
];

function baseQuestions(goal: string, extra?: ExtraQuestion): Record<string, JevQuestion> {
  const questions: Record<string, JevQuestion> = {
    relevance: {
      type: "score",
      instructions: `How relevant is this content to the marketer's goal: "${goal}"?`,
      criteria: RELEVANCE_LEVELS,
    },
    engagement: {
      type: "score",
      instructions: "How likely is this content to spark discussion, comments or shares among its audience?",
      criteria: ENGAGEMENT_LEVELS,
    },
    sentiment: {
      type: "choice",
      instructions: "What is the prevailing tone of the content?",
      criteria: {
        positive: "Enthusiastic, satisfied, optimistic",
        neutral: "Informative, with no prevailing emotion",
        negative: "Critical, frustrated, worried",
        mixed: "Conflicting opinions or emotions",
      },
    },
    content_type: {
      type: "choice",
      instructions: "What type of content is it?",
      criteria: {
        question: "Someone asks for help or an opinion",
        advice: "Guide, tutorial or recommendation",
        experience: "Account of a personal experience",
        news: "News, announcement or market data",
        complaint: "Criticism of or problem with a product, service or situation",
        opinion: "Analysis, prediction or discussion of opinions",
        promotion: "Promotional or advertising content",
      },
    },
    pain_point: {
      type: "noul",
      instructions:
        "Does the content express a concrete problem, need or frustration that a product or service could solve?",
    },
  };

  if (extra) {
    if (extra.type === "choice" && extra.options && extra.options.length >= 2) {
      questions.extra = {
        type: "choice",
        instructions: extra.instructions,
        criteria: Object.fromEntries(extra.options.slice(0, 20).map((o) => [o, null])),
      };
    } else {
      questions.extra = { type: "noul", instructions: extra.instructions };
    }
  }
  return questions;
}

function hostname(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** Porta un punteggio 0..(livelli-1) su scala 0-10. */
function toTen(answer: JevAnswer | undefined, levels: number): number | null {
  if (!answer || answer.type !== "score") return null;
  return round((answer.score / (levels - 1)) * 10, 1);
}

function topProbability(answer: JevAnswer | undefined) {
  if (!answer || answer.type !== "choice") return null;
  return { value: answer.choice, probability: round(answer.probabilities[answer.choice] ?? 0) };
}

/** Valuta e ordina i contenuti. Una richiesta Jev per contenuto, al massimo 5 in parallelo. */
export async function rankItems(
  goal: string,
  items: RankItem[],
  extra?: ExtraQuestion,
  signal?: AbortSignal,
) {
  const questions = baseQuestions(goal, extra);

  const evaluate = async (item: RankItem) => {
    const state = {
      marketer_goal: goal,
      content: {
        title: item.title,
        source: item.source || hostname(item.url),
        text: item.text ? item.text.slice(0, MAX_TEXT_CHARS) : undefined,
      },
    };
    try {
      const { answers } = await decide(state, questions, signal);
      const extraAnswer = answers.extra;
      return {
        id: item.id,
        title: item.title,
        url: item.url,
        relevance_0_10: toTen(answers.relevance, RELEVANCE_LEVELS.length),
        engagement_0_10: toTen(answers.engagement, ENGAGEMENT_LEVELS.length),
        sentiment: topProbability(answers.sentiment),
        content_type: topProbability(answers.content_type),
        pain_point_probability: answers.pain_point?.type === "noul" ? round(answers.pain_point.noul) : null,
        extra:
          extraAnswer?.type === "noul"
            ? { yes_probability: round(extraAnswer.noul) }
            : extraAnswer?.type === "choice"
              ? topProbability(extraAnswer)
              : undefined,
      };
    } catch (err) {
      return { id: item.id, title: item.title, url: item.url, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const results: Awaited<ReturnType<typeof evaluate>>[] = [];
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    results.push(...(await Promise.all(items.slice(i, i + CONCURRENCY).map(evaluate))));
  }

  // Se tutte le valutazioni falliscono per lo stesso motivo (es. chiave errata), è un errore dello strumento.
  if (results.length > 0 && results.every((r) => "error" in r)) {
    throw new Error((results[0] as { error: string }).error);
  }

  const score = (r: (typeof results)[number]) =>
    "relevance_0_10" in r ? (r.relevance_0_10 ?? -1) * 10 + (r.engagement_0_10 ?? 0) : -1000;
  results.sort((a, b) => score(b) - score(a));

  return {
    evaluated_by: `TypeSafe ${MODEL}`,
    goal,
    note: "Scores computed by Jev: report them exactly as they are, without changing them.",
    ranking: results,
  };
}
