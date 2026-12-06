# Jev · Agente marketing con accesso al web

Jev è un agente di marketing in chat, pronto da deployare su Vercel. Cerca sul web e su Reddit al posto tuo e ti restituisce risultati con link, tabelle e spunti di marketing.

Esempi di richieste:

- "Trovami i migliori post su Reddit di questa settimana in tema investimenti"
- "Di cosa si lamentano gli utenti di r/personalfinance riguardo alle app di budgeting?"
- "Quali sono i trend di marketing su TikTok di questo mese? Dammi 5 idee di contenuto"
- "Come parlano di [brand/competitor] online? Quali pain point emergono?"

## Come funziona

- **Next.js (App Router) + TypeScript**: interfaccia chat in `app/page.tsx`, API in streaming in `app/api/chat/route.ts`.
- **Claude (Anthropic API)** come cervello dell'agente (`lib/agent.ts`), con questi strumenti:
  - `web_search`: ricerca web **gratuita** (`lib/search.ts`) tramite Tavily (piano free), SearXNG (self-hosted) o DuckDuckGo, senza i costi della ricerca web a pagamento di Anthropic.
  - `web_fetch`: lettura completa delle pagine trovate, eseguita da Anthropic senza costi aggiuntivi oltre ai token.
  - `reddit_top_posts`, `reddit_search`, `reddit_post_comments` (facoltativi): leggono Reddit tramite l'API ufficiale (`lib/reddit.ts`) con punteggi e commenti reali. Si attivano solo con le credenziali di un'app Reddit già approvata (vedi sotto).
- L'agente decide da solo quali strumenti usare e in che ordine. L'interfaccia mostra in tempo reale le azioni in corso ("Reddit · r/investing · top (settimana)", "Web · cerco …") e le fonti consultate.

## Avvio in locale

```bash
npm install
```

```bash
cp .env.example .env.local
```

Compila `.env.local` (almeno `ANTHROPIC_API_KEY`), poi:

```bash
npm run dev
```

Apri http://localhost:3000.

## Deploy su Vercel

1. Importa questo repository su [vercel.com/new](https://vercel.com/new). Vercel riconosce Next.js da solo: non serve altra configurazione.
2. In **Settings → Environment Variables** aggiungi:

| Variabile | Obbligatoria | Descrizione |
|---|---|---|
| `ANTHROPIC_API_KEY` | sì | Chiave API da [console.anthropic.com](https://console.anthropic.com) |
| `TAVILY_API_KEY` | consigliata | Ricerca web gratuita: 1.000 ricerche/mese senza carta di credito (vedi sotto) |
| `SEARXNG_BASE_URL` / `SEARXNG_AUTH_HEADER` | no | La tua istanza SearXNG, se ne hai una (vedi sotto) |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | no | Solo se hai già un'app Reddit approvata (vedi sotto) |
| `REDDIT_USER_AGENT` | no | Es. `web:jev-marketing-agent:v0.1 (by /u/tuo_username)` |
| `JEV_ACCESS_PASSWORD` | consigliata | Protegge l'app con una password, così nessun altro consuma i tuoi crediti API |
| `JEV_MODEL` | no | Modello Claude (default `claude-opus-5-5`) |
| `JEV_MAX_WEB_SEARCHES` | no | Ricerche web massime per domanda (default 8) |
| `JEV_EFFORT` | no | `low` / `medium` / `high` / `xhigh` / `max` (default `medium`): più alto = ricerche più approfondite ma più lente e costose |

3. Fai il deploy (o rifallo dopo aver aggiunto le variabili).

La funzione `/api/chat` ha `maxDuration = 300` secondi, così le ricerche in più passaggi hanno il tempo di finire.

Nota: il piano gratuito Hobby di Vercel è per uso personale o non commerciale. Se Jev serve alla tua attività, valuta il piano Pro.

### Ricerca web gratuita

Jev non usa la ricerca web a pagamento di Anthropic: ha un suo strumento di ricerca gratuito, che prova questi motori in ordine, saltando quelli non configurati o che falliscono.

1. **Tavily** (`TAVILY_API_KEY`, consigliato): registrati su https://tavily.com. Il piano gratuito dà 1.000 crediti al mese senza carta di credito, ed è consentito anche l'uso commerciale. Ogni ricerca di Jev consuma 1 credito (modalità "basic", impostata nel codice). Non attivare il pagamento a consumo se vuoi restare a costo zero: a quota finita Jev passa al motore successivo.
2. **SearXNG** (`SEARXNG_BASE_URL`, facoltativo): metamotore open source da ospitare tu, senza costi per ricerca. Serve un piccolo server (es. Oracle Cloud Always Free o una VPS da pochi euro al mese). Avvialo con Docker e abilita il formato JSON in `settings.yml`:

   ```yaml
   search:
     formats:
       - html
       - json
   ```

   Non esporlo senza protezione: mettilo dietro un proxy con password e passa l'header in `SEARXNG_AUTH_HEADER`.
3. **DuckDuckGo** (nessuna configurazione): gratis e senza registrazione, ma non ha un'API ufficiale e blocca spesso le richieste dai server cloud. In quel caso Jev te lo segnala.

La lettura delle pagine (`web_fetch`) è fatta da Anthropic e non ha costi oltre ai token.

Nota: le ricerche sono gratuite, ma il modello Claude che ragiona e scrive le risposte si paga a token con la tua chiave Anthropic.

### Reddit

Reddit ha chiuso l'accesso libero ai suoi dati: da fine ottobre 2026 non accetta nuove richieste di accesso all'API, e l'accesso anonimo viene rimosso tra gennaio e marzo 2027. Per questo:

- **Di base** Jev trova le discussioni Reddit con la ricerca web (`site:reddit.com`) e può leggere i thread. Ti dice esplicitamente che è un campione di discussioni indicizzate, ordinate per pertinenza, non una classifica per voti.
- **Se hai già un'app Reddit approvata**, imposta `REDDIT_CLIENT_ID` e `REDDIT_CLIENT_SECRET`: si attivano gli strumenti `reddit_*`, con classifiche per voti e commenti reali tramite l'API ufficiale.

## Personalizzazione

- **Personalità e regole dell'agente**: `SYSTEM_PROMPT` in `lib/agent.ts`.
- **Nuovi strumenti** (es. Google Trends, YouTube, il tuo CRM): aggiungi la definizione in `TOOLS` e il relativo caso in `runCustomTool` in `lib/agent.ts`.
- **Limiti di ricerca**: `JEV_MAX_WEB_SEARCHES` per le ricerche, `max_uses` di `web_fetch` in `lib/agent.ts` per le pagine lette.
- **Altro motore di ricerca** (es. Exa, Parallel, Brave): aggiungi una funzione in `lib/search.ts` e inseriscila nell'elenco dei provider in `webSearch`.
