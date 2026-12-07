import { timingSafeEqual } from "node:crypto";

/** true se la password è giusta, o se non ne è stata impostata nessuna. */
export function passwordOk(req: Request): boolean {
  const expected = process.env.JEV_ACCESS_PASSWORD;
  if (!expected) return true;
  const given = req.headers.get("x-jev-password") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
