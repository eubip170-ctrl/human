import { timingSafeEqual } from "node:crypto";
import { PUBLIC_MODE } from "./config";

/** true se la password è giusta, se non ne è stata impostata nessuna o in modalità pubblica. */
export function passwordOk(req: Request): boolean {
  if (PUBLIC_MODE) return true;
  const expected = process.env.JEV_ACCESS_PASSWORD;
  if (!expected) return true;
  const given = req.headers.get("x-jev-password") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
