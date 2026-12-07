// Service worker minimo: rende l'app installabile e mostra una pagina
// "sei offline" quando manca la connessione. Non salva in cache né le
// pagine né le risposte dell'agente, così si vede sempre la versione aggiornata.
const OFFLINE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Nevis · offline</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;
background:#fff;color:#1d1d1f;text-align:center;padding:24px}@media(prefers-color-scheme:dark){body{background:#212121;color:#ececec}}
button{margin-top:16px;padding:10px 18px;border-radius:999px;border:1px solid #d4d4d8;background:none;color:inherit;font:inherit;cursor:pointer}</style>
</head><body><div><h1 style="font-size:22px">You're offline</h1><p>Nevis needs an internet connection to search the web.</p>
<button onclick="location.reload()">Try again</button></div></body></html>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return; // tutto il resto passa dalla rete come sempre
  event.respondWith(
    fetch(event.request).catch(
      () => new Response(OFFLINE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    ),
  );
});
