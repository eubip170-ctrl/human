import { neon } from "@neondatabase/serverless";
import { PUBLIC_MODE } from "./config";

/**
 * Cronologia delle chat su Postgres (Neon). La tabella si crea da sola al
 * primo utilizzo. Ogni chat è una riga con i messaggi in un campo JSON: a ogni
 * risposta il server aggiunge la domanda e la risposta in fondo.
 *
 * La cronologia si attiva solo se c'è il database E una password di accesso:
 * senza password chiunque abbia il link leggerebbe tutte le chat.
 */

export interface StoredSource {
  title: string;
  url: string;
}

export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  steps?: string[];
  sources?: StoredSource[];
  error?: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  updated_at: string;
}

type Query = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

let query: Query | null = null;
let schemaReady: Promise<void> | null = null;

export function databaseUrl(): string | undefined {
  // Neon dal Marketplace di Vercel imposta DATABASE_URL (e anche POSTGRES_URL).
  return process.env.DATABASE_URL || process.env.POSTGRES_URL;
}

export function historyStatus(): "ok" | "public_mode" | "no_database" | "no_password" {
  if (PUBLIC_MODE) return "public_mode";
  if (!databaseUrl()) return "no_database";
  if (!process.env.JEV_ACCESS_PASSWORD) return "no_password";
  return "ok";
}

/** Solo per i test: sostituisce il database con un'implementazione locale. */
export function setQueryForTests(q: Query) {
  query = q;
  schemaReady = null;
}

function getQuery(): Query {
  if (!query) {
    const url = databaseUrl();
    if (!url) throw new Error("Database non configurato (DATABASE_URL)");
    const sql = neon(url);
    query = (text, params) => sql.query(text, params ?? []) as Promise<Record<string, unknown>[]>;
  }
  return query;
}

async function db(text: string, params?: unknown[]) {
  schemaReady ??= ensureSchema().catch((err) => {
    schemaReady = null; // riprova alla prossima richiesta
    throw err;
  });
  await schemaReady;
  return getQuery()(text, params);
}

async function ensureSchema() {
  const q = getQuery();
  await q(`CREATE TABLE IF NOT EXISTS jev_chats (
    id uuid PRIMARY KEY,
    title text NOT NULL,
    messages jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS jev_chats_updated_idx ON jev_chats (updated_at DESC)`);
}

export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 77)}…` : line || "Nuova chat";
}

export async function listChats(limit = 200): Promise<ChatSummary[]> {
  const rows = await db(
    `SELECT id::text AS id, title, updated_at FROM jev_chats ORDER BY updated_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    updated_at: new Date(r.updated_at as string).toISOString(),
  }));
}

export async function getChat(id: string) {
  const rows = await db(`SELECT id::text AS id, title, messages FROM jev_chats WHERE id = $1`, [id]);
  const row = rows[0];
  if (!row) return null;
  const messages = typeof row.messages === "string" ? JSON.parse(row.messages) : row.messages;
  return { id: String(row.id), title: String(row.title), messages: messages as StoredMessage[] };
}

/** Crea la chat se non esiste e aggiunge i messaggi in fondo. */
export async function appendToChat(id: string, title: string, messages: StoredMessage[]) {
  await db(
    `INSERT INTO jev_chats (id, title, messages) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (id) DO UPDATE
       SET messages = jev_chats.messages || EXCLUDED.messages, updated_at = now()`,
    [id, title, JSON.stringify(messages)],
  );
}

export async function deleteChat(id: string): Promise<boolean> {
  const rows = await db(`DELETE FROM jev_chats WHERE id = $1 RETURNING id`, [id]);
  return rows.length > 0;
}
