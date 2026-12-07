import { z } from "zod";
import { passwordOk } from "@/lib/auth";
import { deleteChat, getChat, historyStatus } from "@/lib/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function guard(req: Request, ctx: Ctx) {
  if (historyStatus() !== "ok") return { error: Response.json({ error: "Cronologia non attiva" }, { status: 404 }) };
  if (!passwordOk(req)) return { error: Response.json({ error: "Password errata" }, { status: 401 }) };
  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) return { error: Response.json({ error: "Chat non trovata" }, { status: 404 }) };
  return { id };
}

/** Una chat con tutti i suoi messaggi. */
export async function GET(req: Request, ctx: Ctx) {
  const g = await guard(req, ctx);
  if (g.error) return g.error;
  try {
    const chat = await getChat(g.id);
    return chat ? Response.json(chat) : Response.json({ error: "Chat non trovata" }, { status: 404 });
  } catch (err) {
    console.error("[jev] lettura chat fallita", err);
    return Response.json({ error: "Database non raggiungibile" }, { status: 503 });
  }
}

export async function DELETE(req: Request, ctx: Ctx) {
  const g = await guard(req, ctx);
  if (g.error) return g.error;
  try {
    const deleted = await deleteChat(g.id);
    return deleted ? new Response(null, { status: 204 }) : Response.json({ error: "Chat non trovata" }, { status: 404 });
  } catch (err) {
    console.error("[jev] eliminazione chat fallita", err);
    return Response.json({ error: "Database non raggiungibile" }, { status: 503 });
  }
}
