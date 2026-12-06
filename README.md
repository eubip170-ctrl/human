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
  - `web_search`: ricerca web **gratuita** (`lib/search.ts`) tramite Tavily (piano free) o DuckDuckGo, senza i costi della ricerca web a pagamento di Anthropic.
  - `web_fetch`: lettura completa delle pagine trovate, eseguita da Anthropic senza costi aggiuntivi oltre ai token.
  - `reddit_top_posts`, `reddit_search`, `reddit_post_comments`: strumenti propri (`lib/reddit.ts`) che leggono Reddit e restituiscono punteggi, commenti, date e link reali.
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
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | consigliate | Credenziali di un'app Reddit di tipo "script" (vedi sotto) |
| `REDDIT_USER_AGENT` | consigliata | Es. `web:jev-marketing-agent:v0.1 (by /u/tuo_username)` |
| `JEV_ACCESS_PASSWORD` | consigliata | Protegge l'app con una password, così nessun altro consuma i tuoi crediti API |
| `JEV_MODEL` | no | Modello Claude (default `claude-opus-5-5`) |
| `JEV_MAX_WEB_SEARCHES` | no | Ricerche web massime per domanda (default 8) |
| `JEV_EFFORT` | no | `low` / `medium` / `high` / `xhigh` / `max` (default `medium`): più alto = ricerche più approfondite ma più lente e costose |

3. Fai il deploy (o rifallo dopo aver aggiunto le variabili).

La funzione `/api/chat` ha `maxDuration = 300` secondi, così le ricerche in più passaggi hanno il tempo di finire.

### Ricerca web gratuita

Jev non usa la ricerca web a pagamento di Anthropic: ha un suo strumento di ricerca gratuito.

- **Con `TAVILY_API_KEY`** (consigliato): registrati su https://tavily.com, il piano gratuito dà 1.000 ricerche al mese senza carta di credito. Ogni ricerca di Jev consuma 1 credito. Se superi la quota, Jev passa da solo a DuckDuckGo.
- **Senza chiave**: Jev usa DuckDuckGo, senza registrazione e senza costi. Funziona, ma DuckDuckGo a volte blocca le richieste automatiche dai server cloud; in quel caso Jev te lo segnala.

Nota: le ricerche sono gratuite, ma il modello Claude che ragiona e scrive le risposte si paga a token con la tua chiave Anthropic.

### Credenziali Reddit (consigliate)

Reddit blocca spesso le richieste anonime provenienti dai server cloud come Vercel. Per evitarlo:

1. Vai su https://www.reddit.com/prefs/apps e clicca **create another app**.
2. Scegli il tipo **script**, metti un nome qualsiasi e come redirect uri `http://localhost`.
3. Copia l'ID (sotto il nome dell'app) in `REDDIT_CLIENT_ID` e il secret in `REDDIT_CLIENT_SECRET`.

Senza credenziali Jev prova comunque gli endpoint pubblici e, se Reddit li blocca, ripiega sulla ricerca web (`site:reddit.com`).

## Personalizzazione

- **Personalità e regole dell'agente**: `SYSTEM_PROMPT` in `lib/agent.ts`.
- **Nuovi strumenti** (es. Google Trends, YouTube, il tuo CRM): aggiungi la definizione in `TOOLS` e il relativo caso in `runCustomTool` in `lib/agent.ts`.
- **Limiti di ricerca**: `JEV_MAX_WEB_SEARCHES` per le ricerche, `max_uses` di `web_fetch` in `lib/agent.ts` per le pagine lette.
- **Altro motore di ricerca** (es. Brave, SearXNG): aggiungi una funzione in `lib/search.ts` accanto a quelle per Tavily e DuckDuckGo.
