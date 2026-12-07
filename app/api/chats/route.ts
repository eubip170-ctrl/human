import { passwordOk } from "@/lib/auth";
import { historyStatus, listChats } from "@/lib/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Elenco delle chat salvate, dalla più recente. */
export async function GET(req: Request) {
  const status = historyStatus();
  if (status !== "ok") return Response.json({ enabled: false, reason: status });
  if (!passwordOk(req)) return Response.json({ error: "Wrong password" }, { status: 401 });
  try {
    return Response.json({ enabled: true, chats: await listChats() });
  } catch (err) {
    console.error("[nevis] history unavailable", err);
    return Response.json({ error: "Database unreachable" }, { status: 503 });
  }
}
