"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
  { title: "Post migliori su Reddit", text: "Trovami i migliori post su Reddit di questa settimana in tema investimenti" },
  { title: "Pain point degli utenti", text: "Di cosa si lamentano gli utenti di r/personalfinance riguardo alle app di budgeting?" },
  { title: "Trend del mese", text: "Quali sono i trend di marketing su TikTok di questo mese? Dammi 5 idee di contenuto" },
  { title: "Analisi competitor", text: "Analizza come parlano di Notion su Reddit e cosa potrebbe sfruttare un competitor" },
  {
    title: "Radiografia di un competitor",
    text: "Fai l'analisi OSINT di notion.com: stack di marketing e pixel pubblicitari, sottodomini nuovi, servizi che usa e su quali canali fa pubblicità",
  },
  {
    title: "Storia dei prezzi",
    text: "Com'è cambiata negli ultimi due anni la pagina prezzi di notion.com? Confronta le versioni archiviate",
  },
];

const PASSWORD_KEY = "jev-password";

interface ChatSummary {
  id: string;
  title: string;
  updated_at: string;
}

type HistoryState =
  | { status: "loading" }
  | { status: "off" } // database o password non configurati sul server
  | { status: "locked" } // serve la password
  | { status: "error"; message: string }
  | { status: "ready"; chats: ChatSummary[] };

function authHeaders(): Record<string, string> {
  const pwd = localStorage.getItem(PASSWORD_KEY);
  return pwd ? { "x-jev-password": pwd } : {};
}

function askPassword(): boolean {
  const pwd = window.prompt("Password di accesso a Nevis:");
  if (pwd) localStorage.setItem(PASSWORD_KEY, pwd);
  return Boolean(pwd);
}

/** Raggruppa le chat come nelle app di chat: oggi, ieri, ultimi 7 giorni, più vecchie. */
function groupChats(chats: ChatSummary[]) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const groups: { label: string; chats: ChatSummary[] }[] = [
    { label: "Oggi", chats: [] },
    { label: "Ieri", chats: [] },
    { label: "Ultimi 7 giorni", chats: [] },
    { label: "Meno recenti", chats: [] },
  ];
  for (const c of chats) {
    const t = new Date(c.updated_at).getTime();
    const i = t >= startOfToday.getTime() ? 0 : t >= startOfToday.getTime() - day ? 1 : t >= startOfToday.getTime() - 6 * day ? 2 : 3;
    groups[i].chats.push(c);
  }
  return groups.filter((g) => g.chats.length > 0);
}

// Evento non standard di Chrome/Edge/Android per proporre l'installazione.
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

/** Gestisce l'installazione come app: prompt nativo dove esiste, istruzioni su iPhone/iPad. */
function useInstall() {
  const [prompt, setPrompt] = useState<InstallPromptEvent | null>(null);
  const [iosHint, setIosHint] = useState(false);
  const [showIosHelp, setShowIosHelp] = useState(false);

  useEffect(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

    const standalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (standalone) return;

    const ua = navigator.userAgent;
    const isIos = /iPhone|iPad|iPod/.test(ua) || (ua.includes("Macintosh") && navigator.maxTouchPoints > 1);
    if (isIos) setIosHint(true);

    const onPrompt = (e: Event) => {
      e.preventDefault();
      setPrompt(e as InstallPromptEvent);
    };
    const onInstalled = () => setPrompt(null);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const available = Boolean(prompt) || iosHint;
  async function install() {
    if (prompt) {
      await prompt.prompt();
      await prompt.userChoice.catch(() => null);
      setPrompt(null);
    } else if (iosHint) {
      setShowIosHelp(true);
    }
  }
  return { available, install, showIosHelp, closeIosHelp: () => setShowIosHelp(false) };
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const installer = useInstall();
  const [chatId, setChatId] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryState>({ status: "loading" });
  const [drawerOpen, setDrawerOpen] = useState(false);

  const loadChats = useCallback(async () => {
    try {
      const res = await fetch("/api/chats", { headers: authHeaders(), cache: "no-store" });
      if (res.status === 401) return setHistory({ status: "locked" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return setHistory({ status: "error", message: data.error || `Errore HTTP ${res.status}` });
      if (!data.enabled) return setHistory({ status: "off" });
      setHistory({ status: "ready", chats: data.chats });
    } catch {
      setHistory({ status: "error", message: "Connessione non riuscita" });
    }
  }, []);

  useEffect(() => {
    loadChats();
  }, [loadChats]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  // Il campo di testo cresce con il contenuto, fino a un massimo.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [input]);

  const updateLast = (fn: (m: Message) => Message) =>
    setMessages((prev) => {
      const next = [...prev];
      next[next.length - 1] = fn(next[next.length - 1]);
      return next;
    });

  async function send(text: string) {
    const prompt = text.trim();
    if (!prompt || busy) return;

    const id = chatId ?? crypto.randomUUID();
    if (!chatId) setChatId(id);

    const turns: Message[] = [...messages, { role: "user", content: prompt }];
    setMessages([...turns, { role: "assistant", content: "", steps: [], sources: [] }]);
    setInput("");
    setBusy(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let res = await post(turns, id, controller.signal);
      if (res.status === 401 && askPassword()) {
        res = await post(turns, id, controller.signal);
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
      // La chat è stata salvata dal server: aggiorniamo l'elenco.
      if (history.status !== "off") loadChats();
    }
  }

  function post(turns: Message[], id: string, signal: AbortSignal) {
    return fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      signal,
      body: JSON.stringify({
        chatId: id,
        messages: turns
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

  function newChat() {
    abortRef.current?.abort();
    setMessages([]);
    setChatId(null);
    setInput("");
    setDrawerOpen(false);
    textareaRef.current?.focus();
  }

  async function openChat(id: string) {
    if (busy) return;
    setDrawerOpen(false);
    if (id === chatId) return;
    const res = await fetch(`/api/chats/${id}`, { headers: authHeaders(), cache: "no-store" }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok) {
      window.alert(data.error || "Impossibile aprire la chat");
      if (res?.status === 404) loadChats();
      return;
    }
    setMessages(data.messages as Message[]);
    setChatId(id);
    setInput("");
  }

  async function removeChat(id: string) {
    if (!window.confirm("Eliminare questa chat? Non si potrà recuperare.")) return;
    const res = await fetch(`/api/chats/${id}`, { method: "DELETE", headers: authHeaders() }).catch(() => null);
    if (!res || (!res.ok && res.status !== 404)) {
      window.alert("Eliminazione non riuscita, riprova.");
      return;
    }
    if (id === chatId) newChat();
    loadChats();
  }

  function unlock() {
    if (askPassword()) loadChats();
  }

  const empty = messages.length === 0;
  const sidebarOn = history.status !== "off" && history.status !== "loading";

  const composer = (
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
        placeholder="Chiedi a Nevis…"
        aria-label="Messaggio per Nevis"
        rows={1}
        autoFocus
      />
      {busy ? (
        <button type="button" className="send stop" onClick={() => abortRef.current?.abort()} aria-label="Interrompi">
          <StopIcon />
        </button>
      ) : (
        <button type="submit" className="send" disabled={!input.trim()} aria-label="Invia">
          <ArrowUpIcon />
        </button>
      )}
    </form>
  );

  return (
    <div className={`app${sidebarOn ? " with-sidebar" : ""}`}>
      {sidebarOn && (
        <>
          <aside className={`sidebar${drawerOpen ? " open" : ""}`} aria-label="Cronologia chat">
            <div className="sidebar-head">
              <button className="sidebar-new" onClick={newChat} disabled={busy && empty}>
                <PencilIcon />
                <span>Nuova chat</span>
              </button>
              <button className="icon-only drawer-close" onClick={() => setDrawerOpen(false)} aria-label="Chiudi cronologia">
                <CloseIcon />
              </button>
            </div>
            <nav className="chat-list">
              {history.status === "ready" &&
                (history.chats.length === 0 ? (
                  <p className="sidebar-note">Le tue conversazioni compariranno qui.</p>
                ) : (
                  groupChats(history.chats).map((g) => (
                    <div key={g.label} className="chat-group">
                      <div className="chat-group-label">{g.label}</div>
                      {g.chats.map((c) => (
                        <div key={c.id} className={`chat-item${c.id === chatId ? " active" : ""}`}>
                          <button className="chat-open" onClick={() => openChat(c.id)} title={c.title} disabled={busy}>
                            {c.title}
                          </button>
                          <button className="chat-delete" onClick={() => removeChat(c.id)} aria-label={`Elimina la chat ${c.title}`} title="Elimina" disabled={busy && c.id === chatId}>
                            <TrashIcon />
                          </button>
                        </div>
                      ))}
                    </div>
                  ))
                ))}
              {history.status === "locked" && (
                <div className="sidebar-note">
                  <p>Inserisci la password per vedere le chat salvate.</p>
                  <button className="icon-button" onClick={unlock}>
                    Inserisci password
                  </button>
                </div>
              )}
              {history.status === "error" && (
                <div className="sidebar-note">
                  <p>Cronologia non disponibile: {history.message}.</p>
                  <button className="icon-button" onClick={loadChats}>
                    Riprova
                  </button>
                </div>
              )}
            </nav>
          </aside>
          {drawerOpen && <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} />}
        </>
      )}

      <header className="topbar">
        <div className="brand">
          {sidebarOn && (
            <button className="icon-only menu-button" onClick={() => setDrawerOpen(true)} aria-label="Apri cronologia chat">
              <MenuIcon />
            </button>
          )}
          <span className="logo" aria-hidden>
            N
          </span>
          <span className="brand-name">Nevis</span>
          <span className="brand-tag">Agente marketing</span>
        </div>
        <div className="topbar-actions">
          {installer.available && (
            <button className="icon-button" onClick={installer.install} aria-label="Installa l'app" title="Installa l'app">
              <DownloadIcon />
              <span>Installa app</span>
            </button>
          )}
          {!empty && (
            <button className="icon-button newchat-top" onClick={newChat} aria-label="Nuova chat" title="Nuova chat">
              <PencilIcon />
              <span>Nuova chat</span>
            </button>
          )}
        </div>
      </header>

      {installer.showIosHelp && (
        <div className="sheet-backdrop" onClick={installer.closeIosHelp}>
          <div className="sheet" role="dialog" aria-label="Installa Nevis" onClick={(e) => e.stopPropagation()}>
            <h2>Installa Nevis su iPhone o iPad</h2>
            <ol>
              <li>
                Tocca il pulsante <strong>Condividi</strong> <ShareIcon /> nella barra di Safari.
              </li>
              <li>
                Scegli <strong>Aggiungi alla schermata Home</strong>.
              </li>
              <li>
                Tocca <strong>Aggiungi</strong>: Nevis comparirà tra le tue app.
              </li>
            </ol>
            <button className="sheet-close" onClick={installer.closeIosHelp}>
              Ho capito
            </button>
          </div>
        </div>
      )}

      {empty ? (
        <main className="welcome">
          <h1>Cosa vuoi scoprire oggi?</h1>
          <p className="welcome-sub">Cerco sul web e su Reddit, faccio la radiografia dei siti dei competitor, valuto i contenuti che trovo e ti preparo spunti di marketing.</p>
          {composer}
          <div className="suggestions">
            {SUGGESTIONS.map((s) => (
              <button key={s.title} onClick={() => send(s.text)}>
                <strong>{s.title}</strong>
                <span>{s.text}</span>
              </button>
            ))}
          </div>
        </main>
      ) : (
        <>
          <main className="thread">
            {messages.map((m, i) => (
              <MessageView key={i} message={m} live={busy && i === messages.length - 1} />
            ))}
            <div ref={bottomRef} className="bottom-spacer" />
          </main>
          <footer className="dock">
            {composer}
            <p className="disclaimer">Nevis può sbagliare: controlla sempre le fonti prima di usarle.</p>
          </footer>
        </>
      )}
    </div>
  );
}

function MessageView({ message, live }: { message: Message; live: boolean }) {
  const [copied, setCopied] = useState(false);

  if (message.role === "user") {
    return (
      <div className="row user">
        <div className="bubble">{message.content}</div>
      </div>
    );
  }

  const steps = message.steps ?? [];
  const sources = message.sources ?? [];

  async function copy() {
    await navigator.clipboard.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="row assistant">
      {steps.length > 0 && (
        <details className="steps" open={live}>
          <summary>
            {live ? (
              <span className="shimmer">{steps[steps.length - 1]}</span>
            ) : (
              <span>
                {steps.length} {steps.length === 1 ? "azione eseguita" : "azioni eseguite"}
              </span>
            )}
            <ChevronIcon />
          </summary>
          <ol>
            {steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </details>
      )}

      {message.content ? (
        <div className="markdown">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
              table: ({ node: _node, ...props }) => (
                <div className="table-wrap">
                  <table {...props} />
                </div>
              ),
            }}
          >
            {message.content}
          </ReactMarkdown>
        </div>
      ) : (
        live && steps.length === 0 && <div className="shimmer thinking">Sto pensando…</div>
      )}

      {message.error && <div className="error">{message.error}</div>}

      {!live && sources.length > 0 && (
        <details className="sources">
          <summary>
            Fonti · {sources.length}
            <ChevronIcon />
          </summary>
          <div className="source-list">
            {sources.map((s) => (
              <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" title={s.url}>
                <span className="source-host">{host(s.url)}</span>
                <span className="source-title">{s.title || s.url}</span>
              </a>
            ))}
          </div>
        </details>
      )}

      {!live && message.content && (
        <div className="actions">
          <button className="icon-button small" onClick={copy} aria-label="Copia risposta" title="Copia">
            {copied ? <CheckIcon /> : <CopyIcon />}
            <span>{copied ? "Copiato" : "Copia"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function host(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/* Icone (SVG inline, nessuna dipendenza) */

const iconProps = {
  width: 18,
  height: 18,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

const ArrowUpIcon = () => (
  <svg {...iconProps}>
    <path d="M12 19V5M5 12l7-7 7 7" />
  </svg>
);
const StopIcon = () => (
  <svg {...iconProps} fill="currentColor" stroke="none">
    <rect x="7" y="7" width="10" height="10" rx="2" />
  </svg>
);
const DownloadIcon = () => (
  <svg {...iconProps}>
    <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />
  </svg>
);
const ShareIcon = () => (
  <svg {...iconProps} width={16} height={16} style={{ verticalAlign: "-2px" }}>
    <path d="M12 3v13M8 7l4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
  </svg>
);
const MenuIcon = () => (
  <svg {...iconProps} width={20} height={20}>
    <path d="M4 7h16M4 12h16M4 17h10" />
  </svg>
);
const CloseIcon = () => (
  <svg {...iconProps}>
    <path d="M18 6 6 18M6 6l12 12" />
  </svg>
);
const TrashIcon = () => (
  <svg {...iconProps} width={15} height={15}>
    <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
  </svg>
);
const PencilIcon = () => (
  <svg {...iconProps}>
    <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);
const ChevronIcon = () => (
  <svg {...iconProps} width={14} height={14} className="chevron">
    <path d="m9 18 6-6-6-6" />
  </svg>
);
const CopyIcon = () => (
  <svg {...iconProps} width={15} height={15}>
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);
const CheckIcon = () => (
  <svg {...iconProps} width={15} height={15}>
    <path d="M20 6 9 17l-5-5" />
  </svg>
);
