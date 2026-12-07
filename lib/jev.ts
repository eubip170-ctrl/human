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
  if (!key) throw new Error("Chiave Jev mancante: imposta TYPESAFE_API_KEY");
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
    if (res.status === 401 || res.status === 403) throw new Error(`Chiave Jev non valida o senza accesso (HTTP ${res.status})`);
    if (res.status === 429) throw new Error("Limite di richieste Jev raggiunto, riprova tra poco");
    throw new Error(`Errore Jev HTTP ${res.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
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
  "Per niente pertinente all'obiettivo",
  "Poco pertinente: tocca il tema solo di sfuggita",
  "Abbastanza pertinente",
  "Molto pertinente",
  "Perfettamente pertinente e utile per l'obiettivo",
];

const ENGAGEMENT_LEVELS = [
  "Contenuto piatto, difficilmente genera interazioni",
  "Interesse limitato",
  "Interesse medio",
  "Probabile che generi discussione",
  "Molto coinvolgente: forte potenziale di discussione e condivisione",
];

function baseQuestions(goal: string, extra?: ExtraQuestion): Record<string, JevQuestion> {
  const questions: Record<string, JevQuestion> = {
    relevance: {
      type: "score",
      instructions: `Quanto è pertinente questo contenuto rispetto all'obiettivo del marketer: "${goal}"?`,
      criteria: RELEVANCE_LEVELS,
    },
    engagement: {
      type: "score",
      instructions: "Quanto è probabile che questo contenuto generi discussione, commenti o condivisioni nel suo pubblico?",
      criteria: ENGAGEMENT_LEVELS,
    },
    sentiment: {
      type: "choice",
      instructions: "Qual è il tono prevalente del contenuto?",
      criteria: {
        positivo: "Entusiasta, soddisfatto, ottimista",
        neutro: "Informativo, senza un'emozione prevalente",
        negativo: "Critico, frustrato, preoccupato",
        misto: "Opinioni o emozioni contrastanti",
      },
    },
    content_type: {
      type: "choice",
      instructions: "Che tipo di contenuto è?",
      criteria: {
        domanda: "Qualcuno chiede aiuto o un parere",
        consiglio: "Guida, tutorial o raccomandazione",
        esperienza: "Racconto di un'esperienza personale",
        notizia: "Notizia, annuncio o dato di mercato",
        lamentela: "Critica o problema con un prodotto, servizio o situazione",
        opinione: "Analisi, previsione o discussione di opinioni",
        promozione: "Contenuto promozionale o pubblicitario",
      },
    },
    pain_point: {
      type: "noul",
      instructions:
        "Il contenuto esprime un problema, un bisogno o una frustrazione concreta che un prodotto o servizio potrebbe risolvere?",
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
      obiettivo_del_marketer: goal,
      contenuto: {
        titolo: item.title,
        fonte: item.source || hostname(item.url),
        testo: item.text ? item.text.slice(0, MAX_TEXT_CHARS) : undefined,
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
    note: "Punteggi calcolati da Jev: riportali così come sono, senza modificarli.",
    ranking: results,
  };
}
