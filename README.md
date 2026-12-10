# Nevis · Agente marketing con accesso al web

Nevis è un agente di marketing in chat, pronto da deployare su Vercel. Cerca sul web e su Reddit al posto tuo, fa valutare e ordinare i contenuti trovati da **Jev di TypeSafe AI** e ti restituisce classifiche con link, punteggi e spunti di marketing.

Esempi di richieste:

- "Trovami i migliori post su Reddit di questa settimana in tema investimenti"
- "Di cosa si lamentano gli utenti di r/personalfinance riguardo alle app di budgeting?"
- "Quali sono i trend di marketing su TikTok di questo mese? Dammi 5 idee di contenuto"
- "Come parlano di [brand/competitor] online? Quali pain point emergono?"
- "Fai la radiografia di [sito del competitor]: stack di marketing, pixel pubblicitari, sottodomini nuovi"
- "Com'è cambiata negli ultimi due anni la pagina prezzi di [competitor]?"

## Come funziona

- **Next.js (App Router) + TypeScript**: interfaccia chat in `app/page.tsx`, API in streaming in `app/api/chat/route.ts`.
- Due modelli con ruoli diversi:
  - **OpenAI GPT-6 Luna** (Responses API) conduce la ricerca, sceglie gli strumenti e scrive le risposte (`lib/agent.ts`).
  - **Jev di TypeSafe AI** è un modello di decisione: non scrive testo, ma restituisce valutazioni calibrate. Nevis lo usa per dare a ogni contenuto trovato punteggi di rilevanza ed engagement, sentiment, tipo di contenuto e probabilità di pain point, e per ordinarli (`lib/jev.ts`).
- Gli strumenti a disposizione di Luna:
  - `web_search`: ricerca web **gratuita** su più motori in parallelo (`lib/search.ts`): Keenable, TinyFish, LangSearch, Serper, Exa, Tavily, SearXNG o DuckDuckGo. Con `platforms` cerca solo su social e community (Reddit, X, LinkedIn, YouTube, TikTok, Instagram, Facebook, Quora, Hacker News, Medium, Substack, Trustpilot), con `sites` su domini precisi come i forum di settore.
  - `read_page`: lettura **gratuita** delle pagine (`lib/reader.ts`): scarica la pagina dal server e ne estrae il testo con Mozilla Readability. Se il sito blocca la lettura o la pagina è generata con JavaScript, ripiega su TinyFish Fetch (browser vero, gratuito) e poi su Tavily Extract. Rifiuta indirizzi interni e localhost.
  - `osint`: intelligence su fonti pubbliche e **gratuite**, senza chiavi (`lib/osint.ts`, spunto: [OSINT Framework](https://osintframework.com/)). Serve per l'analisi dei competitor:
    - `tech`: lo stack di marketing di un sito (CMS, analytics, pixel di Meta, TikTok, LinkedIn e Google Ads, CRM, email marketing, chat, consenso cookie, pagamenti, CDN), gli ID di tracciamento (GA4, GTM, Meta Pixel: se sono uguali su siti diversi, dietro c'è spesso lo stesso proprietario o la stessa agenzia) e i profili social. Se trova pixel pubblicitari, Nevis indica dove vedere le inserzioni (Meta Ad Library, TikTok Creative Center, Google Ads Transparency Center, LinkedIn Ad Library).
    - `history`: com'è cambiata una pagina nel tempo (prezzi, offerte, messaggi) dalla Wayback Machine, con i link alle versioni da confrontare; con `list_pages` tutte le pagine archiviate del sito, anche quelle rimosse (vecchie landing e campagne).
    - `subdomains`: i sottodomini nuovi dai certificati pubblici (crt.sh), che spesso anticipano lanci, campagne o nuovi mercati.
    - `domain`: età e registrazione del dominio (RDAP o WHOIS), provider email, SPF/DMARC e servizi SaaS verificati nei DNS (Google, Meta, HubSpot, Microsoft, Atlassian…).
    - `company` e `vat`: registro LEI (GLEIF) con sede e capogruppo, e verifica della partita IVA europea nel VIES. `url` dice dove porta un link, `ip` chi ospita un server.
    - Di proposito non cerca persone (niente ricerche per nome, telefono o username). Massimo 10 controlli per domanda (`JEV_MAX_OSINT`).
  - `jev_rank`: manda fino a 15 contenuti a Jev e riceve la classifica con i punteggi. Si attiva con `TYPESAFE_API_KEY`.
  - `reddit_top_posts`, `reddit_search`, `reddit_post_comments` (facoltativi): leggono Reddit tramite l'API ufficiale (`lib/reddit.ts`) con punteggi e commenti reali. Si attivano solo con le credenziali di un'app Reddit già approvata (vedi sotto).
- L'agente decide da solo quali strumenti usare e in che ordine. L'interfaccia mostra in tempo reale le azioni in corso ("Web · cerco …", "Jev · valuto 12 contenuti") e le fonti consultate.

## Avvio in locale

```bash
npm install
```

```bash
cp .env.example .env.local
```

Compila `.env.local` (almeno `OPENAI_API_KEY` e `TYPESAFE_API_KEY`), poi:

```bash
npm run dev
```

Apri http://localhost:3000.

## Deploy su Vercel

1. Importa questo repository su [vercel.com/new](https://vercel.com/new). Vercel riconosce Next.js da solo: non serve altra configurazione.
2. In **Settings → Environment Variables** aggiungi:

| Variabile | Obbligatoria | Descrizione |
|---|---|---|
| `OPENAI_API_KEY` | sì | Chiave API da [platform.openai.com](https://platform.openai.com/api-keys) |
| `TYPESAFE_API_KEY` | sì | La tua chiave Jev, dalla console TypeSafe (sezione API Keys) |
| `KEENABLE_API_KEY` | consigliata | Motore di ricerca con ampia quota gratuita (vedi sotto) |
| `LANGSEARCH_API_KEY` / `SERPER_API_KEY` / `EXA_API_KEY` | no | Altri motori gratuiti: con più chiavi Nevis cerca su più motori insieme (vedi sotto) |
| `JEV_SEARCH_ENGINES` / `JEV_SEARCH_ORDER` | no | Quanti motori interrogare insieme (default 2) e in che ordine |
| `TINYFISH_API_KEY` | consigliata | Ricerca web e lettura pagine gratuite, senza carta di credito (vedi sotto) |
| `TAVILY_API_KEY` | consigliata | Riserva: 1.000 ricerche/mese gratuite senza carta di credito (vedi sotto) |
| `SEARXNG_BASE_URL` / `SEARXNG_AUTH_HEADER` | no | La tua istanza SearXNG, se ne hai una (vedi sotto) |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | no | Solo se hai già un'app Reddit approvata (vedi sotto) |
| `REDDIT_USER_AGENT` | no | Es. `web:jev-marketing-agent:v0.1 (by /u/tuo_username)` |
| `JEV_ACCESS_PASSWORD` | consigliata | Protegge l'app con una password, così nessun altro consuma i tuoi crediti API |
| `DATABASE_URL` | no | Database Postgres per la cronologia delle chat (vedi sotto). Con Neon dal Marketplace di Vercel si imposta da solo |
| `OPENAI_MODEL` | no | Modello OpenAI (default `gpt-6-luna`) |
| `JEV_MODEL` | no | Versione di Jev (default `jev-latest`; es. `jev-1.14.0` per fissarla) |
| `JEV_MAX_WEB_SEARCHES` | no | Ricerche web massime per domanda (default 8) |
| `JEV_MAX_PAGE_READS` | no | Pagine lette massime per domanda (default 6) |
| `JEV_MAX_OSINT` | no | Controlli OSINT massimi per domanda (default 10) |
| `JEV_MAX_PAGE_CHARS` | no | Caratteri massimi passati al modello per pagina (default 20000) |
| `OPENAI_REASONING_EFFORT` | no | `none` / `low` / `medium` / `high` / `xhigh` / `max` (default `low`): più alto = ragionamento più accurato ma più lento e costoso |

3. Fai il deploy (o rifallo dopo aver aggiunto le variabili).

La funzione `/api/chat` ha `maxDuration = 300` secondi, così le ricerche in più passaggi hanno il tempo di finire.

Nota: il piano gratuito Hobby di Vercel è per uso personale o non commerciale. Se Nevis serve alla tua attività, valuta il piano Pro.

### Cronologia delle chat

Nevis può salvare le conversazioni in un database, così le ritrovi nella barra laterale (come nelle app di chat) su qualsiasi dispositivo.

1. Su Vercel apri il progetto, vai su **Storage → Create Database** (o **Marketplace**) e scegli **Neon** (Postgres, piano gratuito).
2. Collegalo al progetto: Vercel aggiunge da solo la variabile `DATABASE_URL`.
3. Rifai il deploy. La tabella `jev_chats` viene creata automaticamente alla prima richiesta.

Va bene anche qualsiasi altro Postgres compatibile con Neon: basta impostare `DATABASE_URL`.

La cronologia si attiva **solo se è impostata anche `JEV_ACCESS_PASSWORD`**: senza password chiunque abbia il link potrebbe leggere tutte le chat. Le chat sono condivise tra tutti quelli che conoscono la password.

### Ricerca web gratuita

Nevis non usa strumenti di ricerca a pagamento. A ogni ricerca interroga **in parallelo i primi 2 motori configurati** (`JEV_SEARCH_ENGINES`), unisce i risultati togliendo i doppioni e indica per ognuno quali motori l'hanno trovato. Se un motore esaurisce la quota gratuita viene messo in pausa per 15 minuti e Nevis usa gli altri. Basta una chiave, ma più ne metti più la ricerca è ampia e resistente ai limiti.

Ordine di default (cambialo con `JEV_SEARCH_ORDER`, es. `serper,keenable,exa`):

1. **Keenable** (`KEENABLE_API_KEY`, consigliato): quota gratuita molto ampia, senza carta di credito, indice proprio. https://keenable.ai
2. **TinyFish** (vedi sotto).
3. **LangSearch** (`LANGSEARCH_API_KEY`): gratuito con quota giornaliera. https://langsearch.com
4. **Serper** (`SERPER_API_KEY`): risultati di Google, 2.500 ricerche gratuite all'iscrizione. È il più completo per trovare contenuti social indicizzati. https://serper.dev
5. **Exa** (`EXA_API_KEY`): ricerca semantica con crediti gratuiti mensili e filtro nativo per piattaforma. https://exa.ai
6. Tavily, SearXNG e DuckDuckGo, descritti qui sotto.

Quando la ricerca riguarda più piattaforme insieme (es. Reddit e X), Nevis parte dai motori che le filtrano meglio (Exa, Tavily, Serper). Instagram, TikTok, Facebook e LinkedIn sono indicizzati solo in parte dai motori di ricerca e spesso non si leggono senza login: Nevis lo segnala.

Dettagli sugli altri motori:

1. **TinyFish** (`TINYFISH_API_KEY`, consigliato): registrati su https://agent.tinyfish.ai e crea una chiave nella sezione API Keys. Ricerca (Search) e lettura pagine (Fetch) sono gratuite su tutti i piani, senza carta di credito, con limiti di frequenza (decine di ricerche al minuto e un tetto giornaliero di pagine lette). Nevis usa solo Search e Fetch: gli altri prodotti TinyFish (Agent, Browser) sono a pagamento e qui non vengono chiamati.
2. **Tavily** (`TAVILY_API_KEY`, consigliato come riserva): registrati su https://tavily.com. Il piano gratuito dà 1.000 crediti al mese senza carta di credito, ed è consentito anche l'uso commerciale. Ogni ricerca di Nevis consuma 1 credito (modalità "basic", impostata nel codice). Non attivare il pagamento a consumo se vuoi restare a costo zero: a quota finita Nevis passa al motore successivo.
3. **SearXNG** (`SEARXNG_BASE_URL`, facoltativo): metamotore open source da ospitare tu, senza costi per ricerca. Serve un piccolo server (es. Oracle Cloud Always Free o una VPS da pochi euro al mese). Avvialo con Docker e abilita il formato JSON in `settings.yml`:

   ```yaml
   search:
     formats:
       - html
       - json
   ```

   Non esporlo senza protezione: mettilo dietro un proxy con password e passa l'header in `SEARXNG_AUTH_HEADER`.
4. **DuckDuckGo** (nessuna configurazione): gratis e senza registrazione, ma non ha un'API ufficiale e blocca spesso le richieste dai server cloud. In quel caso Nevis te lo segnala.

Anche la lettura delle pagine (`read_page`) è gratuita: la fa direttamente il server di Nevis. Alcuni siti bloccano le letture automatiche o generano il contenuto con JavaScript; in quei casi Nevis prova con TinyFish Fetch (gratuito, apre la pagina in un browser vero) e poi con Tavily Extract (1 credito ogni 5 pagine), se hai le rispettive chiavi.

Nota: ricerche e letture sono gratuite. Si pagano i due modelli: GPT-6 Luna a token con la tua chiave OpenAI (circa 0,10 $ per milione di token in input e 0,50 $ in output) e Jev secondo il tuo piano TypeSafe (una richiesta per ogni contenuto valutato).

### Reddit

Reddit ha chiuso l'accesso libero ai suoi dati: da fine ottobre 2026 non accetta nuove richieste di accesso all'API, e l'accesso anonimo viene rimosso tra gennaio e marzo 2027. Per questo:

- **Di base** Nevis trova le discussioni Reddit con la ricerca web (`site:reddit.com`) e può leggere i thread. Ti dice esplicitamente che è un campione di discussioni indicizzate, ordinate per pertinenza, non una classifica per voti.
- **Se hai già un'app Reddit approvata**, imposta `REDDIT_CLIENT_ID` e `REDDIT_CLIENT_SECRET`: si attivano gli strumenti `reddit_*`, con classifiche per voti e commenti reali tramite l'API ufficiale.

## Personalizzazione

- **Personalità e regole dell'agente**: `INSTRUCTIONS` in `lib/agent.ts`.
- **Nuovi strumenti** (es. Google Trends, YouTube, il tuo CRM): aggiungi la definizione in `ALL_TOOLS` e il relativo caso in `runTool` in `lib/agent.ts`.
- **Limiti**: `JEV_MAX_WEB_SEARCHES` per le ricerche e `JEV_MAX_PAGE_READS` per le pagine lette a ogni domanda.
- **Altro motore di ricerca** (es. Exa, Parallel, Brave): aggiungi una funzione in `lib/search.ts` e inseriscila nell'elenco dei provider in `webSearch`.
