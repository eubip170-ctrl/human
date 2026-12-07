import OpenAI from "openai";
import { z } from "zod";
import type { AgentEvent } from "@/lib/agent";
import { passwordOk } from "@/lib/auth";
import { appendToChat, historyStatus, titleFrom, type StoredMessage } from "@/lib/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Le ricerche multi-step possono richiedere qualche minuto.
export const maxDuration = 300;

const Body = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(40_000),
      }),
    )
    .min(1)
    .max(60),
  // Id della chat in cui salvare lo scambio (facoltativo: senza, non si salva).
  chatId: z.uuid().optional(),
});

function describeError(err: unknown): string {
  if (err instanceof Error && /Missing credentials|OPENAI_API_KEY/.test(err.message)) {
    return "The OpenAI key is missing: add OPENAI_API_KEY to the Vercel environment variables and redeploy.";
  }
  if (err instanceof OpenAI.AuthenticationError) return "The OpenAI API key is invalid or missing (OPENAI_API_KEY).";
  if (err instanceof OpenAI.RateLimitError) return "Nevis is getting too many requests right now. Please try again in a few minutes.";
  if (err instanceof OpenAI.NotFoundError) return `Model not available for this account: ${err.message}`;
  if (err instanceof OpenAI.BadRequestError) return `Invalid request: ${err.message}`;
  if (err instanceof OpenAI.APIError) return `API error (${err.status ?? "network"}): ${err.message}`;
  return err instanceof Error ? err.message : "Unknown error";
}

export async function POST(req: Request) {
  try {
    return await handle(req);
  } catch (err) {
    // Qualunque errore imprevisto torna al browser con un messaggio leggibile, non come 500 muto.
    console.error("[nevis] route error", err);
    return Response.json({ error: `Server error: ${describeError(err)}` }, { status: 500 });
  }
}

async function handle(req: Request) {
  if (!passwordOk(req)) {
    return Response.json({ error: "Wrong password" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid request format" }, { status: 400 });
  }

  const history = parsed.data.messages.filter((m) => m.content.trim() !== "");
  if (history.length === 0 || history[0].role !== "user" || history.at(-1)!.role !== "user") {
    return Response.json({ error: "The conversation must start and end with a user message" }, { status: 400 });
  }

  // Import dinamico: se un modulo fallisce al caricamento, l'errore arriva al catch qui sopra.
  const { runJev } = await import("@/lib/agent");

  const chatId = historyStatus() === "ok" ? parsed.data.chatId : undefined;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // La risposta viene ricostruita anche qui, per salvarla nella cronologia.
      const reply: StoredMessage = { role: "assistant", content: "", steps: [], sources: [] };
      const send = (event: AgentEvent) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          // il client ha chiuso la connessione
        }
      };
      const emit = (event: AgentEvent) => {
        if (event.type === "text") reply.content += event.text;
        else if (event.type === "status") reply.steps!.push(event.label);
        else if (event.type === "sources") {
          const seen = new Set(reply.sources!.map((s) => s.url));
          reply.sources!.push(...event.sources.filter((s) => !seen.has(s.url)));
        } else if (event.type === "error") reply.error = event.message;
        send(event);
      };
      try {
        await runJev(history, emit, req.signal);
      } catch (err) {
        if (!req.signal.aborted) {
          console.error("[nevis]", err);
          emit({ type: "error", message: describeError(err) });
        }
      } finally {
        if (chatId) {
          const question = history.at(-1)!;
          try {
            await appendToChat(chatId, titleFrom(history[0].content), [
              { role: "user", content: question.content },
              reply,
            ]);
          } catch (err) {
            console.error("[nevis] saving chat failed", err);
            send({ type: "error", message: "This answer wasn't saved to your history: the database is unreachable." });
          }
        }
        send({ type: "done" });
        try {
          controller.close();
        } catch {
          // già chiuso
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
