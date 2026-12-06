"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

type Role = "user" | "assistant";

interface Source {
  title: string;
  url: string;
}

interface Message {
  role: Role;
  content: string;
  steps?: string[];
  sources?: Source[];
  error?: string;
}

type AgentEvent =
  | { type: "text"; text: string }
  | { type: "status"; label: string }
  | { type: "sources"; sources: Source[] }
  | { type: "error"; message: string }
  | { type: "done" };

const SUGGESTIONS = [
  "Trovami i migliori post su Reddit di questa settimana in tema investimenti",
  "Di cosa si lamentano gli utenti di r/personalfinance riguardo alle app di budgeting?",
  "Quali sono i trend di marketing su TikTok di questo mese? Dammi 5 idee di contenuto",
  "Analizza come parlano di Notion su Reddit e cosa potrebbe sfruttare un competitor",
];

const PASSWORD_KEY = "jev-password";

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  const updateLast = (fn: (m: Message) => Message) =>
    setMessages((prev) => {
      const next = [...prev];
      next[next.length - 1] = fn(next[next.length - 1]);
      return next;
    });

  async function send(text: string) {
    const prompt = text.trim();
    if (!prompt || busy) return;

    const history: Message[] = [...messages, { role: "user", content: prompt }];
    setMessages([...history, { role: "assistant", content: "", steps: [], sources: [] }]);
    setInput("");
    setBusy(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let res = await post(history, controller.signal);
      if (res.status === 401) {
        const pwd = window.prompt("Password di accesso a Jev:");
        if (pwd) {
          localStorage.setItem(PASSWORD_KEY, pwd);
          res = await post(history, controller.signal);
        }
      }
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Errore HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) handleEvent(JSON.parse(line) as AgentEvent);
        }
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        updateLast((m) => ({ ...m, error: (err as Error).message }));
      }
    } finally {
      setBusy(false);
      abortRef.current = null;
      textareaRef.current?.focus();
    }
  }

  function post(history: Message[], signal: AbortSignal) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const pwd = localStorage.getItem(PASSWORD_KEY);
    if (pwd) headers["x-jev-password"] = pwd;
    return fetch("/api/chat", {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        messages: history
          .filter((m) => m.content.trim())
          .map(({ role, content }) => ({ role, content })),
      }),
    });
  }

  function handleEvent(event: AgentEvent) {
    switch (event.type) {
      case "text":
        updateLast((m) => ({ ...m, content: m.content + event.text }));
        break;
      case "status":
        updateLast((m) => ({ ...m, steps: [...(m.steps ?? []), event.label] }));
        break;
      case "sources":
        updateLast((m) => {
          const seen = new Set((m.sources ?? []).map((s) => s.url));
          const fresh = event.sources.filter((s) => !seen.has(s.url));
          return { ...m, sources: [...(m.sources ?? []), ...fresh] };
        });
        break;
      case "error":
        updateLast((m) => ({ ...m, error: event.message }));
        break;
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(input);
    }
  }

  return (
    <main className="app">
      <header className="header">
        <div className="brand">
          <span className="logo">J</span>
          <div>
            <h1>Jev</h1>
            <p>Agente marketing · web + Reddit</p>
          </div>
        </div>
        {messages.length > 0 && (
          <button className="ghost" onClick={() => setMessages([])} disabled={busy}>
            Nuova chat
          </button>
        )}
      </header>

      <section className="thread">
        {messages.length === 0 ? (
          <div className="empty">
            <h2>Ciao, sono Jev 👋</h2>
            <p>Cerco sul web e su Reddit per te: trend, discussioni, competitor, idee di contenuto.</p>
            <div className="suggestions">
              {SUGGESTIONS.map((s) => (
                <button key={s} onClick={() => send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m, i) => (
            <MessageView key={i} message={m} live={busy && i === messages.length - 1} />
          ))
        )}
        <div ref={bottomRef} />
      </section>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
      >
        <textarea
          ref={textareaRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Chiedi a Jev… (es. i post più votati su r/investing questo mese)"
          rows={1}
          autoFocus
        />
        {busy ? (
          <button type="button" className="stop" onClick={() => abortRef.current?.abort()}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!input.trim()}>
            Invia
          </button>
        )}
      </form>
    </main>
  );
}

function MessageView({ message, live }: { message: Message; live: boolean }) {
  if (message.role === "user") {
    return <div className="msg user">{message.content}</div>;
  }

  const steps = message.steps ?? [];
  const sources = message.sources ?? [];

  return (
    <div className="msg assistant">
      {steps.length > 0 && (
        <details className="steps" open={live}>
          <summary>
            {live ? <span className="spinner" /> : "✓"} {steps.length} {steps.length === 1 ? "azione" : "azioni"}
            {live && <span className="current"> · {steps[steps.length - 1]}</span>}
          </summary>
          <ul>
            {steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </details>
      )}

      {message.content ? (
        <div className="markdown">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
            }}
          >
            {message.content}
          </ReactMarkdown>
        </div>
      ) : (
        live && steps.length === 0 && <div className="thinking"><span className="spinner" /> Jev sta pensando…</div>
      )}

      {message.error && <div className="error">⚠️ {message.error}</div>}

      {sources.length > 0 && !live && (
        <details className="sources">
          <summary>Fonti web ({sources.length})</summary>
          <ol>
            {sources.map((s) => (
              <li key={s.url}>
                <a href={s.url} target="_blank" rel="noopener noreferrer">
                  {s.title || s.url}
                </a>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
