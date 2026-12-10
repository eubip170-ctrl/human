import { lookup, Resolver } from "node:dns/promises";
import { isIP, Socket } from "node:net";

/**
 * OSINT su fonti pubbliche e gratuite, senza chiavi (spunto: osintframework.com).
 * Riguarda siti, domini, IP, link e aziende; di proposito non cerca persone
 * (niente ricerca per nome, telefono o username).
 *
 * - domain: registrazione (RDAP, o WHOIS se il registro non ha RDAP), DNS, posta
 *   (MX, SPF, DMARC), servizi verificati nei record TXT, hosting.
 * - subdomains: sottodomini dai certificati pubblici (crt.sh).
 * - ip: rete e proprietario (RDAP), porte e servizi noti (Shodan InternetDB), DNS inverso.
 * - history: versioni archiviate di una pagina o le pagine di un sito (Wayback Machine).
 * - company: registro LEI delle aziende (GLEIF), con la capogruppo.
 * - vat: verifica di una partita IVA europea (VIES della Commissione europea).
 * - url: dove porta davvero un link (redirect) e i segnali di truffa.
 * - tech: tecnologie di un sito (CMS, analytics, pixel, CRM, CDN) e profili social.
 */

export const OSINT_CHECKS = ["domain", "subdomains", "ip", "history", "company", "vat", "url", "tech"] as const;
export type OsintCheck = (typeof OSINT_CHECKS)[number];

export const OSINT_LABELS: Record<OsintCheck, string> = {
  domain: "dominio",
  subdomains: "sottodomini",
  ip: "IP",
  history: "archivio",
  company: "azienda",
  vat: "partita IVA",
  url: "link",
  tech: "tecnologie",
};

export interface OsintInput {
  check: OsintCheck;
  target: string;
  /** history: anni da considerare. */
  from_year?: number;
  to_year?: number;
  /** history: elenca le pagine archiviate del sito invece delle versioni di una pagina. */
  list_pages?: boolean;
  /** url: segue i redirect aprendo il link dal server (default true). */
  follow?: boolean;
}

export interface OsintResult {
  check: OsintCheck;
  target: string;
  data: Record<string, unknown>;
  /** Pagine pubbliche dove l'utente può controllare il dato. */
  sources: { title: string; url: string }[];
  notes: string[];
  checked_at: string;
}

/** Errore da mostrare così com'è all'agente. */
export class OsintError extends Error {}

/* ------------------------------------------------------------------ */
/* Servizi                                                             */
/* ------------------------------------------------------------------ */

// Solo per i test: tutte le chiamate vanno a questo server finto.
const TEST_BASE = process.env.OSINT_TEST_BASE?.replace(/\/$/, "") || null;
const service = (name: string, real: string) => (TEST_BASE ? `${TEST_BASE}/${name}` : real);
const RDAP = () => service("rdap", "https://rdap.org");
const CRTSH = () => service("crtsh", "https://crt.sh");
const WAYBACK = () => service("wayback", "https://web.archive.org");
const INTERNETDB = () => service("internetdb", "https://internetdb.shodan.io");
const GLEIF = () => service("gleif", "https://api.gleif.org/api/v1");
const VIES = () => service("vies", "https://ec.europa.eu/taxation_customs/vies/rest-api");
const DOH = () =>
  TEST_BASE ? [`${TEST_BASE}/doh`] : ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

const API_UA = "Mozilla/5.0 (compatible; osint-lookup/1.0)";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export async function runOsint(input: OsintInput): Promise<OsintResult> {
  const target = input.target.trim();
  if (!target) throw new OsintError("Manca il target");
  const base = { check: input.check, target, checked_at: new Date().toISOString() };
  switch (input.check) {
    case "domain":
      return { ...base, ...(await checkDomain(target)) };
    case "subdomains":
      return { ...base, ...(await checkSubdomains(target)) };
    case "ip":
      return { ...base, ...(await checkIp(target)) };
    case "history":
      return { ...base, ...(await checkHistory(target, input)) };
    case "company":
      return { ...base, ...(await checkCompany(target)) };
    case "vat":
      return { ...base, ...(await checkVat(target)) };
    case "url":
      return { ...base, ...(await checkUrl(target, input.follow !== false)) };
    case "tech":
      return { ...base, ...(await checkTech(target)) };
    default:
      throw new OsintError(`Controllo sconosciuto: ${String(input.check)}`);
  }
}

type Part = Omit<OsintResult, "check" | "target" | "checked_at">;

/* ------------------------------------------------------------------ */
/* Domini e DNS                                                        */
/* ------------------------------------------------------------------ */

const INTERNAL_SUFFIX = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|arpa|test|invalid|onion)$/;

/** Da dominio, URL o indirizzo email al nome host, in minuscolo e punycode. */
export function parseHost(target: string): string {
  let t = target.trim();
  if (/^[^\s/@]+@[^\s/@]+$/.test(t)) t = t.split("@")[1];
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = `http://${t}`;
  let host: string;
  try {
    host = new URL(t).hostname.replace(/\.$/, "").toLowerCase();
  } catch {
    throw new OsintError(`«${target}» non è un dominio valido`);
  }
  if (host.startsWith("www.")) host = host.slice(4);
  if (isIP(host.replace(/^\[|\]$/g, ""))) throw new OsintError("Questo è un indirizzo IP: usa il controllo ip");
  if (!/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/.test(host) || INTERNAL_SUFFIX.test(host)) {
    throw new OsintError(`«${target}» non è un dominio pubblico valido`);
  }
  return host;
}

// Suffissi a due livelli più comuni (una lista completa sarebbe la Public Suffix List).
const TWO_LEVEL = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "co.nz", "org.nz", "co.za", "co.in", "co.kr", "co.il",
  "com.br", "com.mx", "com.ar", "com.tr", "com.cn", "com.hk", "com.sg", "com.tw", "com.my", "com.co",
  "gov.it", "edu.it", "com.es", "com.pl", "com.pt", "com.gr", "com.ua", "com.ru",
]);

export function registeredDomain(host: string): string {
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join(".");
  return TWO_LEVEL.has(lastTwo) ? parts.slice(-3).join(".") : lastTwo;
}

type DnsType = "A" | "AAAA" | "MX" | "NS" | "TXT" | "PTR" | "CNAME";
const DNS_TYPE_CODE: Record<DnsType, number> = { A: 1, NS: 2, CNAME: 5, PTR: 12, MX: 15, TXT: 16, AAAA: 28 };

/** Interroga il DNS: DNS-over-HTTPS (Cloudflare, poi Google), poi il resolver del sistema. */
async function dns(name: string, type: DnsType): Promise<string[]> {
  for (const url of DOH()) {
    try {
      const { status, json } = await getJson(`${url}?name=${encodeURIComponent(name)}&type=${type}`, {
        headers: { Accept: "application/dns-json" },
        timeout: 6_000,
      });
      if (status !== 200 || !json || typeof json.Status !== "number") continue;
      if (json.Status === 3) return []; // NXDOMAIN
      const answers = Array.isArray(json.Answer) ? json.Answer : [];
      return answers
        .filter((a: { type?: number }) => a.type === DNS_TYPE_CODE[type])
        .map((a: { data?: string }) => String(a.data ?? "").replace(/^"|"$/g, "").replace(/" "/g, ""))
        .filter(Boolean);
    } catch {
      /* si prova il servizio successivo */
    }
  }
  if (TEST_BASE) return [];
  const r = new Resolver({ timeout: 5_000, tries: 2 });
  try {
    switch (type) {
      case "A":
        return await r.resolve4(name);
      case "AAAA":
        return await r.resolve6(name);
      case "NS":
        return await r.resolveNs(name);
      case "CNAME":
        return await r.resolveCname(name);
      case "PTR":
        return await r.resolvePtr(name);
      case "MX":
        return (await r.resolveMx(name)).map((m) => `${m.priority} ${m.exchange}`);
      case "TXT":
        return (await r.resolveTxt(name)).map((t) => t.join(""));
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return [];
    throw err;
  }
  return [];
}

const MAIL_PROVIDERS: [RegExp, string][] = [
  [/google\.com$|googlemail\.com$/, "Google Workspace (Gmail)"],
  [/outlook\.com$|protection\.outlook\.com$/, "Microsoft 365 (Outlook)"],
  [/zoho\.(com|eu|in)$/, "Zoho Mail"],
  [/aruba\.it$|arubapec\.it$/, "Aruba"],
  [/register\.it$/, "Register.it"],
  [/secureserver\.net$/, "GoDaddy"],
  [/ovh\.net$|ovh\.com$/, "OVHcloud"],
  [/ionos\.|1and1\./, "IONOS"],
  [/mimecast\.com$/, "Mimecast (filtro)"],
  [/pphosted\.com$|ppe-hosted\.com$/, "Proofpoint (filtro)"],
  [/barracudanetworks\.com$/, "Barracuda (filtro)"],
  [/amazonaws\.com$|awsapps\.com$/, "Amazon (SES/WorkMail)"],
  [/protonmail\.ch$|proton\.me$/, "Proton Mail"],
  [/messagingengine\.com$/, "Fastmail"],
  [/icloud\.com$/, "iCloud Mail"],
  [/yandex\.(net|ru)$/, "Yandex"],
  [/mailgun\.org$/, "Mailgun"],
  [/qboxmail\.(com|it)$/, "Qboxmail"],
  [/serverplan\.com$/, "Serverplan"],
  [/tophost\.it$/, "Tophost"],
];

const DNS_PROVIDERS: [RegExp, string][] = [
  [/cloudflare\.com$/, "Cloudflare"],
  [/awsdns-/, "Amazon Route 53"],
  [/azure-dns\./, "Microsoft Azure DNS"],
  [/googledomains\.com$|ns-cloud-.*\.googledomains\.com$/, "Google Cloud DNS"],
  [/domaincontrol\.com$/, "GoDaddy"],
  [/technorail\.com$|aruba\.it$/, "Aruba"],
  [/register\.it$/, "Register.it"],
  [/ovh\.(net|com)$|anycast\.me$/, "OVHcloud"],
  [/ui-dns\.|ionos\./, "IONOS"],
  [/vercel-dns\.com$/, "Vercel"],
  [/nsone\.net$/, "NS1"],
  [/netlify/, "Netlify"],
  [/digitalocean\.com$/, "DigitalOcean"],
  [/hetzner\./, "Hetzner"],
  [/registrar-servers\.com$/, "Namecheap"],
  [/wixdns\.net$/, "Wix"],
  [/squarespacedns\.com$/, "Squarespace"],
  [/shopify\.com$/, "Shopify"],
  [/akam\.net$|akamaiedge/, "Akamai"],
  [/ultradns\./, "UltraDNS"],
  [/dnsmadeeasy\.com$/, "DNS Made Easy"],
];

// Record TXT di verifica: dicono quali servizi usa l'azienda.
const TXT_SERVICES: [RegExp, string][] = [
  [/^google-site-verification=/i, "Google Search Console"],
  [/^facebook-domain-verification=/i, "Meta Business"],
  [/^MS=ms\d+/i, "Microsoft 365"],
  [/^apple-domain-verification=/i, "Apple"],
  [/^atlassian-domain-verification=/i, "Atlassian (Jira/Confluence)"],
  [/^hubspot-developer-verification=|^hubspot-site-verification/i, "HubSpot"],
  [/^stripe-verification=/i, "Stripe"],
  [/^docusign=/i, "DocuSign"],
  [/^ZOOM_verify_/i, "Zoom"],
  [/^adobe-idp-site-verification=|^adobe-sign-verification/i, "Adobe"],
  [/^globalsign-domain-verification=/i, "GlobalSign"],
  [/^slack-domain-verification=/i, "Slack"],
  [/^miro-verification=/i, "Miro"],
  [/^canva-site-verification=/i, "Canva"],
  [/^shopify-verification-code=/i, "Shopify"],
  [/^mailru-verification/i, "Mail.ru"],
  [/^yandex-verification/i, "Yandex"],
  [/^pinterest-site-verification|^p:domain_verify/i, "Pinterest"],
  [/^twilio-domain-verification=/i, "Twilio"],
  [/^dropbox-domain-verification=/i, "Dropbox"],
  [/^notion-domain-verification/i, "Notion"],
  [/^openai-domain-verification=/i, "OpenAI"],
  [/^anthropic-domain-verification/i, "Anthropic"],
  [/^klaviyo-site-verification/i, "Klaviyo"],
  [/^mailchimp|^mc-verification/i, "Mailchimp"],
  [/^sendinblue-code|^brevo-code/i, "Brevo"],
  [/^amazonses:/i, "Amazon SES"],
  [/^webexdomainverification/i, "Webex"],
  [/^cisco-ci-domain-verification/i, "Cisco"],
  [/^teamviewer-sso-verification/i, "TeamViewer"],
  [/^wrike-verification/i, "Wrike"],
  [/^asana-verification/i, "Asana"],
  [/^zapier-domain-verification/i, "Zapier"],
  [/^figma-domain-verification/i, "Figma"],
  [/^github-verification|^_github-challenge/i, "GitHub"],
];

const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.it", "live.com", "live.it", "msn.com",
  "yahoo.com", "yahoo.it", "icloud.com", "me.com", "libero.it", "virgilio.it", "tiscali.it", "alice.it", "tim.it",
  "email.it", "inwind.it", "fastwebnet.it", "proton.me", "protonmail.com", "gmx.com", "gmx.it", "aol.com", "yandex.com",
  "mail.com", "zoho.com", "tutanota.com",
]);

const DISPOSABLE_MAIL = new Set([
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "temp-mail.org", "tempmail.com", "yopmail.com",
  "trashmail.com", "sharklasers.com", "getnada.com", "dispostable.com", "maildrop.cc", "throwawaymail.com",
  "mohmal.com", "emailondeck.com", "fakeinbox.com", "tempail.com", "mintemail.com", "spamgourmet.com",
]);

const daysSince = (iso: string | null | undefined) => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86_400_000) : null;
};

async function checkDomain(target: string): Promise<Part> {
  const host = parseHost(target);
  const domain = registeredDomain(host);
  const isEmail = /^[^\s/@]+@[^\s/@]+$/.test(target.trim());
  const [reg, a, aaaa, mx, ns, txt, dmarc] = await Promise.allSettled([
    registration(domain),
    dns(host, "A"),
    dns(host, "AAAA"),
    dns(domain, "MX"),
    dns(domain, "NS"),
    dns(domain, "TXT"),
    dns(`_dmarc.${domain}`, "TXT"),
  ]);
  const ok = <T,>(r: PromiseSettledResult<T>, fallback: T) => (r.status === "fulfilled" ? r.value : fallback);
  const notes: string[] = [];
  const signals: string[] = [];

  const registrationData = reg.status === "fulfilled" ? reg.value : null;
  if (reg.status === "rejected") notes.push(`Registrazione non disponibile: ${errorText(reg.reason)}`);

  const mxRecords = ok(mx, [] as string[])
    .map((r) => {
      const [priority, exchange] = r.split(/\s+/);
      return { priority: Number(priority), host: (exchange ?? "").replace(/\.$/, "").toLowerCase() };
    })
    .filter((m) => m.host)
    .sort((x, y) => x.priority - y.priority);
  const nsRecords = ok(ns, [] as string[]).map((n) => n.replace(/\.$/, "").toLowerCase());
  const txtRecords = ok(txt, [] as string[]);
  const spf = txtRecords.find((t) => /^v=spf1/i.test(t)) ?? null;
  const dmarcRecord = ok(dmarc, [] as string[]).find((t) => /^v=DMARC1/i.test(t)) ?? null;
  const dmarcPolicy = dmarcRecord?.match(/;\s*p=(\w+)/i)?.[1]?.toLowerCase() ?? null;
  const mailProvider = mxRecords.length
    ? (MAIL_PROVIDERS.find(([re]) => re.test(mxRecords[0].host))?.[1] ?? `altro (${registeredDomain(mxRecords[0].host)})`)
    : null;
  const dnsProvider = nsRecords.length
    ? (DNS_PROVIDERS.find(([re]) => nsRecords.some((n) => re.test(n)))?.[1] ?? registeredDomain(nsRecords[0]))
    : null;
  const services = [...new Set(txtRecords.flatMap((t) => TXT_SERVICES.filter(([re]) => re.test(t)).map(([, n]) => n)))];
  const ipv4 = ok(a, [] as string[]);

  // Chi ospita il sito: il proprietario della rete del primo IP.
  let hosting: string | null = null;
  if (ipv4[0]) {
    try {
      const net = await ipRegistration(ipv4[0]);
      hosting = [net.org, net.name].filter(Boolean).join(" · ") || null;
    } catch {
      /* facoltativo */
    }
  }

  const age = registrationData?.age_days ?? null;
  if (registrationData && registrationData.registered === false) signals.push("il dominio non risulta registrato");
  if (age !== null && age < 30) signals.push(`registrato da soli ${age} giorni: tipico dei siti truffa`);
  else if (age !== null && age < 180) signals.push(`registrato da poco (${age} giorni)`);
  if (registrationData?.expires && (daysSince(registrationData.expires) ?? -1) > 0) signals.push("registrazione scaduta");
  if (!mxRecords.length) signals.push("il dominio non riceve email (nessun record MX)");
  if (mxRecords.length && !spf) signals.push("nessun record SPF: chiunque può spedire email a nome di questo dominio più facilmente");
  if (mxRecords.length && (!dmarcPolicy || dmarcPolicy === "none")) {
    signals.push(dmarcPolicy === "none" ? "DMARC solo in osservazione (p=none): le email falsificate non vengono bloccate" : "nessun DMARC");
  }
  if (isEmail && FREE_MAIL.has(domain)) {
    signals.push("indirizzo di un servizio email gratuito: chiunque può crearne uno con qualsiasi nome");
  }
  if (DISPOSABLE_MAIL.has(domain)) signals.push("servizio di email usa e getta");
  if (!ipv4.length && !ok(aaaa, [] as string[]).length) notes.push("Il nome non punta a nessun server web (nessun record A/AAAA).");

  return {
    data: {
      domain,
      ...(host !== domain ? { host } : {}),
      registration: registrationData,
      dns: {
        a: ipv4.slice(0, 8),
        aaaa: ok(aaaa, [] as string[]).slice(0, 4),
        mx: mxRecords.slice(0, 6),
        ns: nsRecords.slice(0, 6),
        spf,
        dmarc: dmarcRecord ? { policy: dmarcPolicy, record: dmarcRecord.slice(0, 300) } : null,
      },
      email_provider: mailProvider,
      dns_provider: dnsProvider,
      hosting,
      verified_services: services,
      signals,
    },
    sources: [{ title: `Registrazione di ${domain} (ICANN Lookup)`, url: `https://lookup.icann.org/en/lookup?name=${domain}` }],
    notes,
  };
}

interface Registration {
  registered: boolean;
  registrar: string | null;
  created: string | null;
  updated: string | null;
  expires: string | null;
  age_days: number | null;
  status: string[];
  nameservers: string[];
  registrant_org: string | null;
  via: "rdap" | "whois";
}

async function registration(domain: string): Promise<Registration> {
  let rdapStatus = 0;
  try {
    const { status, json } = await getJson(`${RDAP()}/domain/${encodeURIComponent(domain)}`, {
      headers: { Accept: "application/rdap+json, application/json" },
    });
    rdapStatus = status;
    if (status === 200 && json?.objectClassName === "domain") return parseRdapDomain(json);
  } catch {
    /* si prova il WHOIS */
  }
  // 404 vuol dire «non registrato» oppure «registro senza RDAP» (es. alcuni ccTLD): decide il WHOIS.
  try {
    return await whoisRegistration(domain);
  } catch (err) {
    throw new OsintError(
      rdapStatus === 404 ? `Registrazione di ${domain} non trovata (RDAP e WHOIS)` : `RDAP e WHOIS non rispondono: ${errorText(err)}`,
    );
  }
}

const emptyRegistration = (registered: boolean, via: Registration["via"]): Registration => ({
  registered,
  registrar: null,
  created: null,
  updated: null,
  expires: null,
  age_days: null,
  status: [],
  nameservers: [],
  registrant_org: null,
  via,
});

type Vcard = [string, Record<string, unknown>, string, unknown][];
interface RdapEntity {
  roles?: string[];
  vcardArray?: [string, Vcard];
  entities?: RdapEntity[];
}

function vcardValue(entity: RdapEntity, field: string): string | null {
  const card = entity.vcardArray?.[1];
  const row = Array.isArray(card) ? card.find((r) => r[0] === field) : null;
  const value = row?.[3];
  return typeof value === "string" && value.trim() ? value.trim() : Array.isArray(value) ? value.filter(Boolean).join(" ") || null : null;
}

const REDACTED = /redact|privacy|private|withheld|not disclosed|data protected|gdpr|statutory masking|non disponibile/i;

function findEntity(entities: RdapEntity[] | undefined, role: string): RdapEntity | null {
  for (const e of entities ?? []) {
    if (e.roles?.includes(role)) return e;
    const nested = findEntity(e.entities, role);
    if (nested) return nested;
  }
  return null;
}

/** Solo il nome di un'organizzazione: i dati di un privato non si riportano. */
function organizationOf(entity: RdapEntity | null): string | null {
  if (!entity) return null;
  const org = vcardValue(entity, "org");
  const kind = vcardValue(entity, "kind");
  const name = org ?? (kind === "org" ? vcardValue(entity, "fn") : null);
  return name && !REDACTED.test(name) ? name : null;
}

function parseRdapDomain(json: Record<string, unknown>): Registration {
  const events = (json.events as { eventAction?: string; eventDate?: string }[] | undefined) ?? [];
  const event = (action: RegExp) => events.find((e) => action.test(e.eventAction ?? ""))?.eventDate ?? null;
  const entities = json.entities as RdapEntity[] | undefined;
  const registrar = findEntity(entities, "registrar");
  const created = event(/^registration$/i);
  return {
    registered: true,
    registrar: registrar ? (vcardValue(registrar, "fn") ?? vcardValue(registrar, "org")) : null,
    created,
    updated: event(/^last changed$/i),
    expires: event(/^expiration$/i),
    age_days: daysSince(created),
    status: ((json.status as string[] | undefined) ?? []).slice(0, 6),
    nameservers: ((json.nameservers as { ldhName?: string }[] | undefined) ?? [])
      .map((n) => (n.ldhName ?? "").toLowerCase())
      .filter(Boolean)
      .slice(0, 6),
    registrant_org: organizationOf(findEntity(entities, "registrant")),
    via: "rdap",
  };
}

// Registri senza RDAP (o con RDAP poco affidabile): si chiede al WHOIS.
const WHOIS_SERVERS: Record<string, string> = {
  it: "whois.nic.it",
  eu: "whois.eu",
  de: "whois.denic.de",
  ch: "whois.nic.ch",
  at: "whois.nic.at",
  es: "whois.nic.es",
  uk: "whois.nic.uk",
  fr: "whois.nic.fr",
  nl: "whois.domain-registry.nl",
  be: "whois.dns.be",
  sm: "whois.nic.sm",
  io: "whois.nic.io",
  co: "whois.registry.co",
};

async function whoisRegistration(domain: string): Promise<Registration> {
  const tld = domain.split(".").pop() ?? "";
  let server = WHOIS_SERVERS[tld];
  if (!server) {
    const iana = await whois(tld, "whois.iana.org");
    server = iana.match(/^refer:\s*(\S+)/im)?.[1] ?? "";
    if (!server) throw new OsintError(`Nessun servizio WHOIS per .${tld}`);
  }
  const text = await whois(domain, server);
  if (/no match|not found|no entries found|no data found|status:\s*(available|free)|is free|no object found/i.test(text)) {
    return emptyRegistration(false, "whois");
  }
  const field = (re: RegExp) => text.match(re)?.[1]?.trim() || null;
  const date = (v: string | null) => {
    if (!v) return null;
    const t = Date.parse(v.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}).*/, "$1T$2Z"));
    return Number.isFinite(t) ? new Date(t).toISOString() : v;
  };
  const created = date(field(/^\s*(?:Creation Date|Created(?: On)?|Registered(?: on)?|Registration Time|Domain Registration Date|created)\s*:\s*(.+)$/im));
  // .it e simili: blocchi «Registrar / Organization: …» e «Nameservers» su più righe.
  const registrar =
    field(/^Registrar\s*\n\s*Organization:\s*(.+)$/im) ??
    field(/^\s*Registrar(?: Name)?\s*:\s*(.+)$/im) ??
    field(/^\s*registrar:\s*(.+)$/im);
  const nsBlock = text.match(/^Nameservers?[ \t]*\n((?:[ \t]+\S+[ \t]*(?:\n|$))+)/im)?.[1];
  const nameservers = (
    nsBlock ? nsBlock.split("\n").map((l) => l.trim()) : [...text.matchAll(/^\s*(?:Name Server|nserver)\s*:\s*(\S+)/gim)].map((m) => m[1])
  )
    .map((n) => n.toLowerCase())
    .filter(Boolean)
    .slice(0, 6);
  const status = [...text.matchAll(/^\s*(?:Domain )?Status\s*:\s*(.+)$/gim)].map((m) => m[1].trim()).slice(0, 6);
  const registrantOrg =
    field(/^\s*Registrant Organi[sz]ation\s*:\s*(.+)$/im) ?? field(/^Registrant\s*\n\s*Organization:\s*(.+)$/im);
  return {
    registered: true,
    registrar: registrar && !REDACTED.test(registrar) ? registrar : null,
    created,
    updated: date(field(/^\s*(?:Updated Date|Last Update|Last Updated(?: On)?|Last Modified|changed)\s*:\s*(.+)$/im)),
    expires: date(field(/^\s*(?:Registry Expiry Date|Registrar Registration Expiration Date|Expiration Date|Expire Date|Expires(?: On)?|Expiry date|paid-till)\s*:\s*(.+)$/im)),
    age_days: daysSince(created),
    status,
    nameservers,
    registrant_org: registrantOrg && !REDACTED.test(registrantOrg) ? registrantOrg : null,
    via: "whois",
  };
}

/** Una domanda WHOIS sulla porta 43. */
function whois(query: string, server: string): Promise<string> {
  const host = TEST_BASE ? "127.0.0.1" : server;
  const port = TEST_BASE ? Number(process.env.OSINT_TEST_WHOIS_PORT || 4343) : 43;
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    const chunks: Buffer[] = [];
    let size = 0;
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new OsintError(`${server} non risponde`));
    });
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 200_000) socket.destroy();
      else chunks.push(chunk);
    });
    socket.on("error", (err) => reject(new OsintError(`${server}: ${err.message}`)));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.connect(port, host, () => socket.write(`${query}\r\n`));
  });
}

/* ------------------------------------------------------------------ */
/* Sottodomini dai certificati (crt.sh)                                */
/* ------------------------------------------------------------------ */

async function checkSubdomains(target: string): Promise<Part> {
  const domain = registeredDomain(parseHost(target));
  const url = `${CRTSH()}/?q=${encodeURIComponent(`%.${domain}`)}&output=json&exclude=expired&deduplicate=Y`;
  let rows: { name_value?: string; not_before?: string }[];
  try {
    const { status, json } = await getJson(url, { timeout: 30_000, maxBytes: 8_000_000 });
    if (status !== 200 || !Array.isArray(json)) throw new Error(`HTTP ${status}`);
    rows = json;
  } catch (err) {
    throw new OsintError(
      err instanceof TooLargeError
        ? "Troppi certificati per questo dominio: crt.sh non riesce a elencarli tutti"
        : `crt.sh non risponde (capita spesso, riprova più tardi): ${errorText(err)}`,
    );
  }
  const seen = new Map<string, { first: string; last: string; certs: number }>();
  for (const row of rows) {
    const date = (row.not_before ?? "").slice(0, 10);
    for (const raw of String(row.name_value ?? "").split(/\s+/)) {
      const name = raw.toLowerCase().replace(/^\*\./, "");
      if (!name || (name !== domain && !name.endsWith(`.${domain}`)) || name.includes("@")) continue;
      const s = seen.get(name);
      if (!s) seen.set(name, { first: date, last: date, certs: 1 });
      else {
        s.certs++;
        if (date && (!s.first || date < s.first)) s.first = date;
        if (date > s.last) s.last = date;
      }
    }
  }
  const all = [...seen.entries()]
    .filter(([name]) => name !== domain)
    .map(([name, s]) => ({ name, first_seen: s.first || null, last_cert: s.last || null }))
    .sort((x, y) => (y.first_seen ?? "").localeCompare(x.first_seen ?? ""));
  return {
    data: { domain, total: all.length, subdomains: all.slice(0, 60) },
    sources: [{ title: `Certificati di ${domain} su crt.sh`, url: `https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}` }],
    notes: [
      "Dai certificati HTTPS ancora validi: i sottodomini nuovi spesso anticipano prodotti, campagne o paesi. Quelli coperti solo da un certificato *.dominio non compaiono.",
      ...(all.length > 60 ? [`Mostrati i 60 più recenti su ${all.length}.`] : []),
    ],
  };
}

/* ------------------------------------------------------------------ */
/* IP                                                                  */
/* ------------------------------------------------------------------ */

async function checkIp(target: string): Promise<Part> {
  let ip = target.trim().replace(/^\[|\]$/g, "");
  const notes: string[] = [];
  if (!isIP(ip)) {
    const host = parseHost(target);
    const addresses = await dns(host, "A");
    if (!addresses.length) throw new OsintError(`${host} non ha un indirizzo IPv4`);
    ip = addresses[0];
    notes.push(`${host} → ${ip}${addresses.length > 1 ? ` (uno di ${addresses.length} indirizzi)` : ""}`);
  }
  if (isPrivateAddress(ip)) throw new OsintError("Indirizzo privato o riservato: non ha dati pubblici");
  const [net, idb, ptr] = await Promise.allSettled([ipRegistration(ip), internetDb(ip), reverseDns(ip)]);
  if (net.status === "rejected") notes.push(`RDAP non disponibile: ${errorText(net.reason)}`);
  if (idb.status === "rejected") notes.push(`InternetDB non disponibile: ${errorText(idb.reason)}`);
  return {
    data: {
      ip,
      network: net.status === "fulfilled" ? net.value : null,
      reverse_dns: ptr.status === "fulfilled" ? ptr.value : [],
      exposure: idb.status === "fulfilled" ? idb.value : null,
    },
    sources: [{ title: `Dati Shodan per ${ip}`, url: `https://www.shodan.io/host/${ip}` }],
    notes: [
      ...notes,
      "Porte e vulnerabilità vengono dalle scansioni pubbliche di Shodan (InternetDB, aggiornato ogni settimana): sono indizi, non una verifica.",
    ],
  };
}

async function ipRegistration(ip: string) {
  const { status, json } = await getJson(`${RDAP()}/ip/${encodeURIComponent(ip)}`, {
    headers: { Accept: "application/rdap+json, application/json" },
  });
  if (status !== 200 || !json) throw new Error(`HTTP ${status}`);
  const cidr = (json.cidr0_cidrs as { v4prefix?: string; v6prefix?: string; length?: number }[] | undefined)?.[0];
  const entities = json.entities as RdapEntity[] | undefined;
  const owner = findEntity(entities, "registrant") ?? findEntity(entities, "administrative");
  return {
    name: (json.name as string) ?? null,
    org: organizationOf(owner) ?? (owner ? vcardValue(owner, "fn") : null),
    country: (json.country as string) ?? null,
    range: cidr ? `${cidr.v4prefix ?? cidr.v6prefix}/${cidr.length}` : json.startAddress ? `${json.startAddress} – ${json.endAddress}` : null,
  };
}

async function internetDb(ip: string) {
  const { status, json } = await getJson(`${INTERNETDB()}/${encodeURIComponent(ip)}`);
  if (status === 404) return { ports: [], hostnames: [], tags: [], software: [], vulns: [], note: "nessun dato" };
  if (status !== 200 || !json) throw new Error(`HTTP ${status}`);
  const vulns = (json.vulns as string[] | undefined) ?? [];
  return {
    ports: (json.ports as number[] | undefined) ?? [],
    hostnames: ((json.hostnames as string[] | undefined) ?? []).slice(0, 10),
    tags: (json.tags as string[] | undefined) ?? [],
    software: ((json.cpes as string[] | undefined) ?? []).slice(0, 10),
    vulns: vulns.slice(0, 15),
    ...(vulns.length > 15 ? { vulns_total: vulns.length } : {}),
  };
}

async function reverseDns(ip: string): Promise<string[]> {
  const name =
    isIP(ip) === 4
      ? `${ip.split(".").reverse().join(".")}.in-addr.arpa`
      : `${expandIpv6(ip).replace(/:/g, "").split("").reverse().join(".")}.ip6.arpa`;
  return (await dns(name, "PTR")).map((h) => h.replace(/\.$/, "")).slice(0, 5);
}

function expandIpv6(ip: string): string {
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.map((g) => g.padStart(4, "0")).join(":");
}

/* ------------------------------------------------------------------ */
/* Archivio (Wayback Machine)                                          */
/* ------------------------------------------------------------------ */

async function checkHistory(target: string, input: OsintInput): Promise<Part> {
  const host = parseHost(target);
  const path = (() => {
    try {
      const u = new URL(/^https?:\/\//i.test(target) ? target : `http://${target}`);
      return `${u.pathname === "/" ? "" : u.pathname}${u.search}`;
    } catch {
      return "";
    }
  })();
  const fromYear = clampYear(input.from_year);
  const toYear = clampYear(input.to_year);
  const range = `${fromYear ? `&from=${fromYear}` : ""}${toYear ? `&to=${toYear}` : ""}`;

  if (input.list_pages) {
    const url = `${WAYBACK()}/cdx/search/cdx?url=${encodeURIComponent(`${host}/*`)}&output=json&fl=original,timestamp&collapse=urlkey&filter=statuscode:200&filter=mimetype:text/html&limit=2000${range}`;
    const rows = await cdx(url);
    const pages = new Map<string, string>();
    for (const [original, ts] of rows) {
      let p: string;
      try {
        p = new URL(original).pathname.replace(/\/$/, "") || "/";
      } catch {
        continue;
      }
      if (/\.(css|js|png|jpe?g|gif|svg|ico|woff2?|xml|json|txt)$/i.test(p)) continue;
      if (!pages.has(p) || ts < (pages.get(p) ?? "")) pages.set(p, ts);
    }
    const list = [...pages.entries()]
      .map(([p, ts]) => ({ path: p, first_archived: tsDate(ts) }))
      .sort((x, y) => x.path.localeCompare(y.path));
    return {
      data: { site: host, total: list.length, pages: list.slice(0, 150) },
      sources: [{ title: `Pagine di ${host} archiviate`, url: `https://web.archive.org/web/*/${host}/*` }],
      notes: [
        "Pagine HTML del sito salvate nella Wayback Machine, anche quelle oggi rimosse o non linkate (vecchi listini, landing di campagne).",
        ...(list.length > 150 ? [`Mostrate 150 pagine su ${list.length}.`] : []),
      ],
    };
  }

  const page = `${host}${path}`;
  const url = `${WAYBACK()}/cdx/search/cdx?url=${encodeURIComponent(page)}&output=json&fl=timestamp,original,digest&collapse=timestamp:6&filter=statuscode:200&limit=600${range}`;
  const rows = await cdx(url);
  if (!rows.length) {
    return {
      data: { page, snapshots_total: 0, snapshots: [] },
      sources: [{ title: `Archivio di ${page}`, url: `https://web.archive.org/web/*/${page}` }],
      notes: ["Nessuna versione archiviata in questo periodo."],
    };
  }
  // Una versione al mese; changed = il contenuto è diverso dal mese prima.
  const snapshots = rows.map(([ts, original, digest], i) => ({
    date: tsDate(ts),
    archive_url: `https://web.archive.org/web/${ts}/${original}`,
    changed: i === 0 || digest !== rows[i - 1][2],
  }));
  const changes = snapshots.filter((s) => s.changed);
  const pick = (changes.length > 24 ? changes.slice(-23) : changes).reverse();
  if (!pick.includes(snapshots[0])) pick.push(snapshots[0]);
  return {
    data: {
      page,
      first_archived: snapshots[0].date,
      last_archived: snapshots[snapshots.length - 1].date,
      months_archived: snapshots.length,
      versions_with_changes: changes.length,
      snapshots: pick,
    },
    sources: [{ title: `Archivio di ${page} (Wayback Machine)`, url: `https://web.archive.org/web/*/${page}` }],
    notes: [
      "Una versione al mese, le più recenti per prime; changed = contenuto diverso dal mese prima (anche per piccoli dettagli). Per confrontare due versioni leggi gli archive_url con read_page.",
    ],
  };
}

const clampYear = (y: number | undefined) => (y && y >= 1996 && y <= 2100 ? Math.floor(y) : null);
const tsDate = (ts: string) => `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;

async function cdx(url: string): Promise<string[][]> {
  let status: number;
  let json: unknown;
  try {
    ({ status, json } = await getJson(url, { timeout: 30_000, maxBytes: 6_000_000 }));
  } catch (err) {
    throw new OsintError(`La Wayback Machine non risponde, riprova più tardi: ${errorText(err)}`);
  }
  if (status !== 200) throw new OsintError(`La Wayback Machine non risponde (HTTP ${status}), riprova più tardi`);
  if (!Array.isArray(json)) return [];
  return (json as string[][]).slice(1); // la prima riga sono i nomi dei campi
}

/* ------------------------------------------------------------------ */
/* Aziende: GLEIF (LEI) e VIES (partita IVA)                            */
/* ------------------------------------------------------------------ */

interface GleifRecord {
  id?: string;
  attributes?: {
    lei?: string;
    entity?: {
      legalName?: { name?: string };
      otherNames?: { name?: string }[];
      legalAddress?: { addressLines?: string[]; city?: string; region?: string; country?: string; postalCode?: string };
      headquartersAddress?: { city?: string; country?: string };
      registeredAt?: { id?: string };
      registeredAs?: string;
      jurisdiction?: string;
      legalForm?: { id?: string; other?: string };
      status?: string;
      creationDate?: string;
    };
    registration?: { initialRegistrationDate?: string; lastUpdateDate?: string; status?: string };
  };
}

async function checkCompany(target: string): Promise<Part> {
  const q = target.trim();
  if (q.length < 2) throw new OsintError("Scrivi il nome dell'azienda o il codice LEI");
  const isLei = /^[A-Z0-9]{18}\d{2}$/i.test(q);
  const url = isLei
    ? `${GLEIF()}/lei-records/${q.toUpperCase()}`
    : `${GLEIF()}/lei-records?filter[fulltext]=${encodeURIComponent(q)}&page[size]=5`;
  const { status, json } = await getJson(url, { headers: { Accept: "application/vnd.api+json" } });
  if (status === 404) return { data: { query: q, results: [] }, sources: [], notes: ["Nessuna azienda con questo LEI."] };
  if (status !== 200 || !json) throw new OsintError(`GLEIF non risponde (HTTP ${status})`);
  const records: GleifRecord[] = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
  const results = records.map((r) => {
    const e = r.attributes?.entity ?? {};
    const a = e.legalAddress ?? {};
    return {
      lei: r.attributes?.lei ?? r.id ?? null,
      name: e.legalName?.name ?? null,
      other_names: (e.otherNames ?? []).map((n) => n.name).filter(Boolean).slice(0, 3),
      status: e.status ?? null,
      country: a.country ?? e.jurisdiction ?? null,
      address: [...(a.addressLines ?? []), [a.postalCode, a.city, a.region].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
      headquarters_city: e.headquartersAddress?.city ?? null,
      registry_number: e.registeredAs ?? null,
      registry: e.registeredAt?.id ?? null,
      legal_form: e.legalForm?.other ?? e.legalForm?.id ?? null,
      founded: e.creationDate?.slice(0, 10) ?? null,
      lei_status: r.attributes?.registration?.status ?? null,
      lei_updated: r.attributes?.registration?.lastUpdateDate?.slice(0, 10) ?? null,
    };
  });
  // La capogruppo del primo risultato.
  let parent: { lei: string | null; name: string | null; country: string | null } | null = null;
  if (results[0]?.lei) {
    try {
      const p = await getJson(`${GLEIF()}/lei-records/${results[0].lei}/ultimate-parent`, {
        headers: { Accept: "application/vnd.api+json" },
      });
      const d = (p.status === 200 ? p.json?.data : null) as GleifRecord | null;
      if (d?.attributes) {
        parent = {
          lei: d.attributes.lei ?? null,
          name: d.attributes.entity?.legalName?.name ?? null,
          country: d.attributes.entity?.legalAddress?.country ?? null,
        };
      }
    } catch {
      /* facoltativo */
    }
  }
  return {
    data: { query: q, results, ...(parent ? { ultimate_parent_of_first: parent } : {}) },
    sources: results
      .filter((r) => r.lei)
      .slice(0, 3)
      .map((r) => ({ title: `${r.name} · scheda LEI (GLEIF)`, url: `https://search.gleif.org/#/record/${r.lei}` })),
    notes: [
      "Il registro LEI copre le aziende che fanno operazioni finanziarie (titoli, derivati, fondi): molte piccole imprese non ci sono. Per un'azienda italiana o europea con partita IVA usa anche il controllo vat.",
    ],
  };
}

/** Controllo locale della partita IVA italiana (cifra di controllo). */
export function italianVatChecksum(digits: string): boolean {
  if (!/^\d{11}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    let n = Number(digits[i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

const EU_VAT = new Set([
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "EL", "ES", "FI", "FR", "HR", "HU", "IE", "IT",
  "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK", "XI",
]);

async function checkVat(target: string): Promise<Part> {
  let v = target.toUpperCase().replace(/[\s.\-/]/g, "");
  if (/^\d{11}$/.test(v)) v = `IT${v}`;
  if (v.startsWith("GR")) v = `EL${v.slice(2)}`;
  const m = v.match(/^([A-Z]{2})([A-Z0-9+*]{2,13})$/);
  if (!m || !EU_VAT.has(m[1])) throw new OsintError("Scrivi la partita IVA con il prefisso del paese UE, es. IT01234567890");
  const [, country, number] = m;
  const checksum = country === "IT" ? italianVatChecksum(number) : null;
  if (checksum === false) {
    return {
      data: { country, number, valid: false, checksum_ok: false },
      sources: [],
      notes: ["La cifra di controllo non torna: la partita IVA è sbagliata (o c'è un errore di battitura)."],
    };
  }
  const { status, json } = await getJson(`${VIES()}/ms/${country}/vat/${encodeURIComponent(number)}`, { timeout: 20_000 });
  if (status !== 200 || !json) throw new OsintError(`Il servizio VIES non risponde (HTTP ${status}), riprova più tardi`);
  const valid = typeof json.isValid === "boolean" ? json.isValid : typeof json.valid === "boolean" ? json.valid : null;
  const userError = typeof json.userError === "string" ? json.userError : null;
  if (valid === null || (userError && !/^(VALID|INVALID)$/.test(userError))) {
    throw new OsintError(`Il servizio VIES per ${country} non è disponibile ora (${userError ?? "risposta inattesa"}), riprova più tardi`);
  }
  const clean = (s: unknown) => (typeof s === "string" && s.trim() && s.trim() !== "---" ? s.trim().replace(/\s*\n\s*/g, ", ") : null);
  return {
    data: {
      country,
      number,
      valid,
      name: clean(json.name),
      address: clean(json.address),
      ...(checksum !== null ? { checksum_ok: checksum } : {}),
      checked_on: typeof json.requestDate === "string" ? json.requestDate.slice(0, 10) : null,
    },
    sources: [{ title: "VIES · verifica partita IVA (Commissione europea)", url: "https://ec.europa.eu/taxation_customs/vies/" }],
    notes: [
      valid
        ? "Partita IVA attiva per le operazioni nell'UE. Alcuni paesi (es. Germania, Spagna) non mostrano nome e indirizzo."
        : "Non risulta valida nel VIES: può essere cessata, sbagliata o non abilitata alle operazioni nell'UE.",
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Link: dove porta e segnali di truffa                                */
/* ------------------------------------------------------------------ */

const SHORTENERS = new Set([
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly", "cutt.ly", "rebrand.ly", "t.ly",
  "shorturl.at", "tiny.cc", "lnkd.in", "s.id", "rb.gy", "bl.ink", "short.io", "qrco.de", "linktr.ee", "urlz.fr",
]);

const SUSPICIOUS_TLD = new Set([
  "zip", "mov", "top", "xyz", "click", "link", "cfd", "sbs", "rest", "icu", "buzz", "monster", "cyou", "quest",
  "bond", "lol", "tk", "ml", "ga", "cf", "gq", "work", "country", "kim", "loan", "win", "bid", "men", "date",
]);

// Marchi spesso imitati nelle truffe italiane e internazionali, con il loro dominio vero.
const BRANDS: Record<string, string[]> = {
  paypal: ["paypal.com", "paypal.it", "paypal.me"],
  poste: ["poste.it", "posteitaliane.it"],
  posteitaliane: ["poste.it", "posteitaliane.it"],
  bancoposta: ["poste.it"],
  intesasanpaolo: ["intesasanpaolo.com", "intesasanpaolo.it"],
  unicredit: ["unicredit.it", "unicredit.eu", "unicreditgroup.eu"],
  fineco: ["finecobank.com", "fineco.it"],
  mediolanum: ["bancamediolanum.it", "mediolanum.it"],
  bper: ["bper.it"],
  nexi: ["nexi.it", "nexigroup.com"],
  satispay: ["satispay.com"],
  hype: ["hype.it"],
  revolut: ["revolut.com"],
  amazon: ["amazon.it", "amazon.com", "amazon.de", "amazon.fr", "amazon.es", "amazon.co.uk", "amzn.to"],
  apple: ["apple.com", "icloud.com"],
  icloud: ["icloud.com", "apple.com"],
  microsoft: ["microsoft.com", "live.com", "office.com", "outlook.com"],
  office365: ["office.com", "microsoft.com"],
  outlook: ["outlook.com", "live.com", "office.com"],
  google: ["google.com", "google.it", "goo.gl", "youtube.com"],
  netflix: ["netflix.com"],
  spotify: ["spotify.com"],
  inps: ["inps.it"],
  agenziaentrate: ["agenziaentrate.gov.it", "agenziaentrate.it"],
  spid: ["spid.gov.it", "agid.gov.it", "poste.it", "aruba.it", "infocert.it", "namirial.it", "lepida.it", "sielte.it", "tim.it"],
  aruba: ["aruba.it", "arubapec.it"],
  dhl: ["dhl.com", "dhl.it", "dhl.de"],
  brt: ["brt.it"],
  gls: ["gls-italy.com", "gls-group.eu", "gls-group.com"],
  sda: ["sda.it"],
  ups: ["ups.com"],
  fedex: ["fedex.com"],
  facebook: ["facebook.com", "fb.com", "fb.me", "meta.com"],
  instagram: ["instagram.com"],
  whatsapp: ["whatsapp.com", "whatsapp.net", "wa.me"],
  enel: ["enel.it", "enel.com"],
  tim: ["tim.it", "telecomitalia.it", "timgroup.com"],
  vodafone: ["vodafone.it", "vodafone.com"],
  iliad: ["iliad.it"],
  fastweb: ["fastweb.it"],
  booking: ["booking.com"],
  airbnb: ["airbnb.com", "airbnb.it"],
  ebay: ["ebay.it", "ebay.com"],
  subito: ["subito.it"],
  vinted: ["vinted.it", "vinted.com"],
  telepass: ["telepass.com", "telepass.it"],
  autostrade: ["autostrade.it"],
  trenitalia: ["trenitalia.com", "trenitalia.it"],
  binance: ["binance.com"],
  coinbase: ["coinbase.com"],
};

const LOOKALIKE = (s: string) =>
  s.replace(/0/g, "o").replace(/1/g, "l").replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s").replace(/rn/g, "m").replace(/vv/g, "w");

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/** Segnali di un link sospetto, solo dall'indirizzo (senza aprirlo). */
export function urlSignals(u: URL): { signal: string; weight: number }[] {
  const out: { signal: string; weight: number }[] = [];
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (isIP(host.replace(/^\[|\]$/g, ""))) {
    out.push({ signal: "l'indirizzo è un IP numerico invece di un nome: i siti veri non lo fanno quasi mai", weight: 3 });
    return out;
  }
  const domain = registeredDomain(host);
  const label = domain.split(".")[0];
  const tld = domain.split(".").pop() ?? "";
  if (u.protocol === "http:") out.push({ signal: "connessione non cifrata (http, non https)", weight: 1 });
  if (u.username) out.push({ signal: "contiene una @ prima del dominio: la parte prima è solo un trucco, il sito vero è dopo la @", weight: 3 });
  if (host.split(".").some((p) => p.startsWith("xn--"))) {
    out.push({ signal: "il dominio contiene caratteri non latini (punycode): può imitare un marchio con lettere simili", weight: 3 });
  }
  if (SHORTENERS.has(domain) || SHORTENERS.has(host)) out.push({ signal: "link accorciato: nasconde la destinazione", weight: 1 });
  if (SUSPICIOUS_TLD.has(tld)) out.push({ signal: `estensione .${tld}, molto usata nelle truffe`, weight: 1 });
  if (host.split(".").length > 4) out.push({ signal: "troppi sottodomini: spesso servono a far sembrare vero un indirizzo falso", weight: 1 });
  if ((label.replace(/^xn--/, "").match(/-/g) ?? []).length >= 2) out.push({ signal: "molti trattini nel nome del dominio", weight: 1 });

  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* percorso non decodificabile: si usa com'è */
  }
  const tokens = new Set(`${host}/${path}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const hostTokens = host.split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && t !== "xn");
  for (const [brand, official] of Object.entries(BRANDS)) {
    const isOfficial = official.some((o) => domain === o || host.endsWith(`.${o}`));
    if (isOfficial) continue;
    if (label === brand) {
      out.push({ signal: `si chiama «${brand}» ma non è tra i domini ufficiali che conosco (${official.join(", ")}): verifica`, weight: 1 });
      break;
    }
    if (tokens.has(brand) && brand.length >= 4) {
      out.push({ signal: `cita «${brand}» ma il dominio è ${domain}, non quello ufficiale (${official[0]})`, weight: 3 });
      break;
    }
    // Parti del nome scritte per sembrare il marchio: paypa1, amaz0n, rnicrosoft, amazom, paypall.
    const lookalike = hostTokens.find(
      (t) =>
        t !== brand &&
        (LOOKALIKE(t) === brand ||
          (brand.length >= 6 && t.slice(0, 3) === brand.slice(0, 3) && editDistance(LOOKALIKE(t), brand) <= 1)),
    );
    if (lookalike) {
      out.push({ signal: `«${lookalike}» in ${domain} imita ${official[0]} (dominio falso)`, weight: 3 });
      break;
    }
  }
  return out;
}

async function checkUrl(target: string, follow: boolean): Promise<Part> {
  let start: URL;
  try {
    start = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target.trim()) ? target.trim() : `https://${target.trim()}`);
  } catch {
    throw new OsintError("URL non valido");
  }
  if (!["http:", "https:"].includes(start.protocol)) throw new OsintError("Solo link http o https");
  const chain: { url: string; status: number | null }[] = [];
  let final = start;
  const notes: string[] = [];
  if (follow) {
    let current = start;
    for (let hop = 0; hop < 10; hop++) {
      const safe = await assertPublicUrl(current.href);
      let res: Response;
      try {
        res = await fetch(safe, {
          redirect: "manual",
          headers: { "User-Agent": BROWSER_UA, Accept: "text/html,*/*;q=0.8" },
          signal: AbortSignal.timeout(12_000),
          cache: "no-store",
        });
      } catch (err) {
        chain.push({ url: current.href, status: null });
        notes.push(`Il sito non risponde: ${errorText(err)}`);
        break;
      }
      chain.push({ url: current.href, status: res.status });
      const location = res.headers.get("location");
      let next: string | null = res.status >= 300 && res.status < 400 && location ? location : null;
      if (!next && res.ok && /text\/html/i.test(res.headers.get("content-type") ?? "")) {
        const html = await readText(res, 64_000).catch(() => "");
        next = html.match(/<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["']?\s*\d+\s*;\s*url=([^"'>\s]+)/i)?.[1] ?? null;
      } else {
        await res.body?.cancel().catch(() => {});
      }
      if (!next) break;
      try {
        current = new URL(next, current);
      } catch {
        break;
      }
      if (!["http:", "https:"].includes(current.protocol)) {
        notes.push(`Il link porta a un indirizzo ${current.protocol} (${current.href.slice(0, 80)}).`);
        break;
      }
      final = current;
    }
    notes.push(
      "Ho aperto il link dal server per seguire i redirect (senza eseguire script o scaricare file): chi l'ha creato può vedere che è stato aperto, non da chi.",
    );
  }

  const signals = [...urlSignals(start), ...(final.href !== start.href ? urlSignals(final) : [])];
  const finalHost = final.hostname.replace(/^www\./, "");
  const siteOf = (h: string) => (isIP(h.replace(/^\[|\]$/g, "")) ? h : registeredDomain(h));
  const finalDomain = siteOf(finalHost);
  let age: number | null = null;
  let registrar: string | null = null;
  if (!isIP(finalHost.replace(/^\[|\]$/g, ""))) {
    try {
      const reg = await registration(registeredDomain(finalHost));
      age = reg.age_days;
      registrar = reg.registrar;
      if (!reg.registered) signals.push({ signal: "il dominio di arrivo non risulta registrato", weight: 2 });
      else if (age !== null && age < 30) signals.push({ signal: `dominio registrato da soli ${age} giorni`, weight: 3 });
      else if (age !== null && age < 180) signals.push({ signal: `dominio registrato da poco (${age} giorni)`, weight: 1 });
    } catch {
      notes.push("Età del dominio non disponibile.");
    }
  }
  const last = chain[chain.length - 1];
  if (last?.status && last.status >= 400) signals.push({ signal: `la pagina finale risponde con errore ${last.status} (forse già chiusa)`, weight: 0 });
  const startDomain = siteOf(start.hostname.replace(/^www\./, ""));
  if (startDomain !== finalDomain && !SHORTENERS.has(startDomain)) {
    signals.push({ signal: `porta su un altro sito: ${finalDomain}`, weight: 1 });
  }
  const unique = signals.filter((s, i) => signals.findIndex((x) => x.signal === s.signal) === i);
  const score = unique.reduce((n, s) => n + s.weight, 0);
  return {
    data: {
      start: start.href,
      final_url: final.href,
      final_domain: finalDomain,
      redirects: chain.length > 1 ? chain : [],
      domain_age_days: age,
      registrar,
      risk: score >= 4 ? "alto" : score >= 2 ? "medio" : "basso",
      signals: unique.map((s) => s.signal),
    },
    sources: isIP(finalDomain.replace(/^\[|\]$/g, ""))
      ? []
      : [{ title: `Registrazione di ${finalDomain}`, url: `https://lookup.icann.org/en/lookup?name=${finalDomain}` }],
    notes: [
      ...notes,
      "Il rischio viene da segnali automatici: «basso» non garantisce che il sito sia sicuro. Non inserire mai password o dati della carta arrivando da un link ricevuto.",
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Tecnologie di un sito                                               */
/* ------------------------------------------------------------------ */

type Sig = [name: string, category: string, html: RegExp | null, header?: [string, RegExp]];

const TECH: Sig[] = [
  // CMS ed e-commerce
  ["WordPress", "CMS", /\/wp-content\/|\/wp-includes\/|<meta[^>]+generator[^>]+WordPress/i],
  ["WooCommerce", "E-commerce", /woocommerce/i],
  ["Shopify", "E-commerce", /cdn\.shopify\.com|Shopify\.theme/i, ["x-shopid", /./]],
  ["Magento / Adobe Commerce", "E-commerce", /Mage\.Cookies|\/static\/version\d+\/frontend\/|mage\/cookies/i],
  ["PrestaShop", "E-commerce", /prestashop/i],
  ["BigCommerce", "E-commerce", /cdn\d*\.bigcommerce\.com/i],
  ["Salesforce Commerce Cloud", "E-commerce", /demandware\.(static|net)/i],
  ["Wix", "CMS", /static\.wixstatic\.com|wix-bolt/i, ["x-wix-request-id", /./]],
  ["Squarespace", "CMS", /static1\.squarespace\.com|squarespace-cdn/i],
  ["Webflow", "CMS", /data-wf-site|assets\.website-files\.com|webflow\.js/i],
  ["Framer", "CMS", /framerusercontent\.com|framer\.com\/m\//i],
  ["Joomla", "CMS", /<meta[^>]+generator[^>]+Joomla|\/media\/jui\//i],
  ["Drupal", "CMS", /Drupal\.settings|\/sites\/default\/files\//i, ["x-generator", /drupal/i]],
  ["Ghost", "CMS", /<meta[^>]+generator[^>]+Ghost/i],
  ["HubSpot CMS", "CMS", /\.hs-sites\.com|hubspotusercontent/i],
  // Framework
  ["Next.js", "Framework", /__NEXT_DATA__|\/_next\/static\//i, ["x-powered-by", /next\.js/i]],
  ["Nuxt", "Framework", /__NUXT__|\/_nuxt\//i],
  ["Gatsby", "Framework", /___gatsby/i],
  ["Angular", "Framework", /ng-version=/i],
  ["Astro", "Framework", /<meta[^>]+generator[^>]+Astro|astro-island/i],
  ["Laravel", "Framework", null, ["set-cookie", /laravel_session/i]],
  ["ASP.NET", "Framework", /__VIEWSTATE/i, ["x-aspnet-version", /./]],
  ["PHP", "Framework", null, ["x-powered-by", /php/i]],
  // Analytics
  ["Google Analytics 4", "Analytics", /gtag\/js\?id=G-|['"]G-[A-Z0-9]{6,12}['"]/],
  ["Google Tag Manager", "Tag manager", /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,8}/],
  ["Adobe Analytics / Launch", "Analytics", /assets\.adobedtm\.com|AppMeasurement|omniture/i],
  ["Matomo", "Analytics", /matomo\.js|piwik\.js|_paq\.push/i],
  ["Plausible", "Analytics", /plausible\.io\/js/i],
  ["Fathom", "Analytics", /cdn\.usefathom\.com/i],
  ["Mixpanel", "Analytics", /cdn\.mxpnl\.com|mixpanel\.init/i],
  ["Amplitude", "Analytics", /cdn\.amplitude\.com|amplitude\.getInstance|@amplitude/i],
  ["Segment", "Analytics", /cdn\.segment\.(com|io)|analytics\.load\(/i],
  ["Heap", "Analytics", /heapanalytics\.com|heap\.load\(/i],
  ["Microsoft Clarity", "Heatmap", /clarity\.ms\/tag/i],
  ["Hotjar", "Heatmap", /static\.hotjar\.com|hjid:/i],
  ["Vercel Analytics", "Analytics", /\/_vercel\/insights|va\.vercel-scripts\.com/i],
  ["Cloudflare Web Analytics", "Analytics", /static\.cloudflareinsights\.com/i],
  // Pubblicità e pixel
  ["Meta Pixel", "Pixel pubblicitario", /connect\.facebook\.net\/[^"']*fbevents\.js|fbq\(['"]init/i],
  ["Google Ads", "Pixel pubblicitario", /googleadservices\.com|['"]AW-\d{6,12}['"]/],
  ["TikTok Pixel", "Pixel pubblicitario", /analytics\.tiktok\.com|ttq\.load\(/i],
  ["LinkedIn Insight Tag", "Pixel pubblicitario", /snap\.licdn\.com|_linkedin_partner_id/i],
  ["X (Twitter) Pixel", "Pixel pubblicitario", /static\.ads-twitter\.com|twq\(['"]/i],
  ["Pinterest Tag", "Pixel pubblicitario", /s\.pinimg\.com\/ct\/|pintrk\(/i],
  ["Snapchat Pixel", "Pixel pubblicitario", /sc-static\.net\/scevent/i],
  ["Microsoft Ads (UET)", "Pixel pubblicitario", /bat\.bing\.com/i],
  ["Reddit Pixel", "Pixel pubblicitario", /redditstatic\.com\/ads|rdt\(['"]init/i],
  ["Criteo", "Pubblicità", /static\.criteo\.net|criteo\.com\/js/i],
  ["Taboola", "Pubblicità", /cdn\.taboola\.com/i],
  ["Outbrain", "Pubblicità", /outbrain\.com\/outbrain\.js|amplify\.outbrain\.com/i],
  ["Google AdSense", "Pubblicità", /pagead2\.googlesyndication\.com|ca-pub-\d{10,}/i],
  // Marketing automation, CRM, email
  ["HubSpot", "Marketing automation", /js\.hs-scripts\.com|js\.hsforms\.net|js\.hs-analytics\.net/i],
  ["Marketo", "Marketing automation", /munchkin\.marketo\.net|mktoForms/i],
  ["Salesforce Pardot", "Marketing automation", /pi\.pardot\.com|piAId/i],
  ["ActiveCampaign", "Marketing automation", /trackcmp\.net|activehosted\.com/i],
  ["Klaviyo", "Email marketing", /static\.klaviyo\.com|klaviyo\.com\/onsite/i],
  ["Mailchimp", "Email marketing", /chimpstatic\.com|list-manage\.com/i],
  ["Brevo (Sendinblue)", "Email marketing", /sibforms\.com|sendinblue\.com|brevo\.com\/js/i],
  ["MailerLite", "Email marketing", /mailerlite\.com|ml_webform/i],
  ["Customer.io", "Marketing automation", /customer\.io\/|customerioforms/i],
  ["Braze", "Marketing automation", /js\.appboycdn\.com|braze\.com/i],
  ["OneSignal", "Notifiche push", /cdn\.onesignal\.com/i],
  // Chat e assistenza
  ["Intercom", "Chat", /widget\.intercom\.io|intercomSettings/i],
  ["Drift", "Chat", /js\.driftt\.com/i],
  ["Zendesk", "Assistenza", /static\.zdassets\.com|zopim/i],
  ["Crisp", "Chat", /client\.crisp\.chat/i],
  ["Tawk.to", "Chat", /embed\.tawk\.to/i],
  ["LiveChat", "Chat", /cdn\.livechatinc\.com/i],
  ["Tidio", "Chat", /code\.tidio\.co/i],
  ["Freshworks", "Assistenza", /wchat\.freshchat\.com|freshdesk\.com/i],
  ["Calendly", "Prenotazioni", /assets\.calendly\.com|calendly\.com\//i],
  ["Typeform", "Moduli", /embed\.typeform\.com/i],
  // Cookie e consenso
  ["Cookiebot", "Consenso cookie", /consent\.cookiebot\.com/i],
  ["OneTrust", "Consenso cookie", /cdn\.cookielaw\.org|optanon/i],
  ["iubenda", "Consenso cookie", /cdn\.iubenda\.com|iubenda/i],
  ["Didomi", "Consenso cookie", /sdk\.privacy-center\.org|didomi/i],
  ["Usercentrics", "Consenso cookie", /usercentrics\.eu|usercentrics/i],
  ["CookieYes", "Consenso cookie", /cdn-cookieyes\.com/i],
  ["Complianz", "Consenso cookie", /complianz/i],
  // Test A/B
  ["Optimizely", "Test A/B", /cdn\.optimizely\.com/i],
  ["VWO", "Test A/B", /visualwebsiteoptimizer\.com|_vwo_code/i],
  ["AB Tasty", "Test A/B", /abtasty\.com/i],
  ["Kameleoon", "Test A/B", /kameleoon\.(eu|io)/i],
  // Pagamenti
  ["Stripe", "Pagamenti", /js\.stripe\.com/i],
  ["PayPal", "Pagamenti", /paypal\.com\/sdk\/js|paypalobjects\.com/i],
  ["Klarna", "Pagamenti", /klarna(cdn|services)?\.(com|net)/i],
  ["Scalapay", "Pagamenti", /scalapay/i],
  ["Adyen", "Pagamenti", /adyen\.com/i],
  ["Amazon Pay", "Pagamenti", /static-(eu|na)\.payments-amazon\.com/i],
  // Recensioni e ricerca
  ["Trustpilot", "Recensioni", /widget\.trustpilot\.com/i],
  ["Yotpo", "Recensioni", /yotpo\.com/i],
  ["Judge.me", "Recensioni", /judge\.me/i],
  ["Trustindex", "Recensioni", /trustindex\.io/i],
  ["Feefo", "Recensioni", /feefo\.com/i],
  ["Algolia", "Ricerca interna", /algolia(net)?\.(com|net)|algoliasearch/i],
  ["Doofinder", "Ricerca interna", /doofinder/i],
  // Video
  ["YouTube (video incorporati)", "Video", /youtube(-nocookie)?\.com\/embed/i],
  ["Vimeo", "Video", /player\.vimeo\.com/i],
  ["Wistia", "Video", /fast\.wistia\.(com|net)/i],
  // Hosting, CDN e server (dagli header)
  ["Cloudflare", "CDN / hosting", null, ["server", /cloudflare/i]],
  ["Vercel", "CDN / hosting", null, ["x-vercel-id", /./]],
  ["Netlify", "CDN / hosting", null, ["x-nf-request-id", /./]],
  ["Amazon CloudFront", "CDN / hosting", null, ["x-amz-cf-id", /./]],
  ["Fastly", "CDN / hosting", null, ["x-served-by", /cache-/i]],
  ["Akamai", "CDN / hosting", null, ["x-akamai-transformed", /./]],
  ["Google Cloud", "CDN / hosting", null, ["via", /google/i]],
  ["Kinsta", "CDN / hosting", null, ["x-kinsta-cache", /./]],
  ["WP Engine", "CDN / hosting", null, ["x-powered-by", /wp engine/i]],
  ["Sucuri", "CDN / hosting", null, ["x-sucuri-id", /./]],
  ["GitHub Pages", "CDN / hosting", null, ["server", /github\.com/i]],
  ["nginx", "Server web", null, ["server", /nginx/i]],
  ["Apache", "Server web", null, ["server", /apache/i]],
  ["LiteSpeed", "Server web", null, ["server", /litespeed/i]],
  ["Microsoft IIS", "Server web", null, ["server", /iis/i]],
  ["Google Fonts", "Font", /fonts\.googleapis\.com/i],
  ["Adobe Fonts", "Font", /use\.typekit\.net/i],
];

const SOCIAL: [RegExp, string][] = [
  [/https?:\/\/(?:www\.)?facebook\.com\/(?!sharer|share|dialog|plugins|tr\b|tr\?|login)[A-Za-z0-9.\-_/]+/gi, "Facebook"],
  [/https?:\/\/(?:www\.)?instagram\.com\/(?!p\/|explore|accounts)[A-Za-z0-9._]+/gi, "Instagram"],
  [/https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:company|school|showcase)\/[A-Za-z0-9\-_%]+/gi, "LinkedIn"],
  [/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?!intent|share|home|search|hashtag)[A-Za-z0-9_]+/gi, "X"],
  [/https?:\/\/(?:www\.)?tiktok\.com\/@[A-Za-z0-9._]+/gi, "TikTok"],
  [/https?:\/\/(?:www\.)?youtube\.com\/(?:@|c\/|channel\/|user\/)[A-Za-z0-9_\-]+/gi, "YouTube"],
  [/https?:\/\/(?:[a-z]{2}\.)?pinterest\.(?:com|it)\/(?!pin\/)[A-Za-z0-9_]+/gi, "Pinterest"],
  [/https?:\/\/(?:www\.)?threads\.(?:net|com)\/@[A-Za-z0-9._]+/gi, "Threads"],
  [/https?:\/\/t\.me\/[A-Za-z0-9_]{4,}/gi, "Telegram"],
];

const IDS: [RegExp, string][] = [
  [/\bG-[A-Z0-9]{6,12}\b/g, "Google Analytics 4"],
  [/\bUA-\d{4,10}-\d{1,4}\b/g, "Google Analytics (vecchio)"],
  [/\bGTM-[A-Z0-9]{4,8}\b/g, "Google Tag Manager"],
  [/\bAW-\d{6,12}\b/g, "Google Ads"],
  [/\bca-pub-\d{10,20}\b/g, "Google AdSense"],
  [/fbq\(\s*['"]init['"]\s*,\s*['"](\d{10,20})['"]/g, "Meta Pixel"],
];

async function checkTech(target: string): Promise<Part> {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(target.trim()) ? target.trim() : `https://${parseHost(target)}/`);
  } catch {
    throw new OsintError("Indirizzo non valido");
  }
  let res: Response | null = null;
  for (let hop = 0; hop <= 5; hop++) {
    const safe = await assertPublicUrl(url.href);
    res = await fetch(safe, {
      redirect: "manual",
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "it-IT,it;q=0.9,en;q=0.8" },
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    }).catch((err) => {
      throw new OsintError(`Il sito non risponde: ${errorText(err)}`);
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      url = new URL(location, url);
      continue;
    }
    break;
  }
  if (!res) throw new OsintError("Nessuna risposta");
  if (res.status >= 400) throw new OsintError(`Il sito risponde con errore ${res.status}: forse blocca le visite automatiche`);
  const html = await readText(res, 1_500_000);
  const headers = res.headers;
  const header = (name: string) => (name === "set-cookie" ? headers.getSetCookie?.().join("; ") ?? headers.get(name) : headers.get(name)) ?? "";

  const found = new Map<string, string>();
  for (const [name, category, re, h] of TECH) {
    if ((re && re.test(html)) || (h && h[1].test(header(h[0])))) found.set(name, category);
  }
  if (headers.get("cf-ray")) found.set("Cloudflare", "CDN / hosting");
  const byCategory: Record<string, string[]> = {};
  for (const [name, category] of found) (byCategory[category] ??= []).push(name);

  const ids: Record<string, string[]> = {};
  for (const [re, label] of IDS) {
    const values = [...html.matchAll(re)].map((m) => m[1] ?? m[0]);
    if (values.length) ids[label] = [...new Set(values)].slice(0, 5);
  }
  const social: Record<string, string> = {};
  for (const [re, label] of SOCIAL) {
    const hit = html.match(re)?.find((h) => !/\/(sharer|share|intent)\b/i.test(h));
    if (hit) social[label] = hit.replace(/[/"'?#]+$/, "");
  }
  const meta = (name: string) =>
    html.match(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']{1,300})`, "i"))?.[1] ??
    html.match(new RegExp(`<meta[^>]+content=["']([^"']{1,300})["'][^>]+(?:name|property)=["']${name}["']`, "i"))?.[1] ??
    null;

  return {
    data: {
      url: url.href,
      title: decodeEntities(html.match(/<title[^>]*>([^<]{1,300})/i)?.[1]?.trim() ?? "") || null,
      description: decodeEntities(meta("description") ?? meta("og:description") ?? "") || null,
      generator: meta("generator"),
      language: html.match(/<html[^>]+lang=["']([^"']+)/i)?.[1] ?? null,
      technologies: byCategory,
      tracking_ids: ids,
      social_profiles: social,
    },
    sources: [{ title: `Home page di ${url.hostname}`, url: url.href }],
    notes: [
      "Rilevate dalla home page e dagli header: gli strumenti caricati solo dopo il consenso ai cookie o in altre pagine possono mancare.",
      ...(Object.keys(ids).length
        ? ["Gli ID di tracciamento (es. G-…, GTM-…) uguali su siti diversi indicano spesso lo stesso proprietario o la stessa agenzia."]
        : []),
    ],
  };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

/* ------------------------------------------------------------------ */
/* Rete                                                                */
/* ------------------------------------------------------------------ */

class TooLargeError extends Error {}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);

async function getJson(
  url: string,
  opts: { headers?: Record<string, string>; timeout?: number; maxBytes?: number } = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(url, {
    headers: { "User-Agent": API_UA, Accept: "application/json", ...opts.headers },
    signal: AbortSignal.timeout(opts.timeout ?? 15_000),
    cache: "no-store",
  });
  const text = await readText(res, opts.maxBytes ?? 2_000_000, true);
  if (!text.trim()) return { status: res.status, json: null };
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    if (res.ok) throw new Error(`risposta non valida da ${new URL(url).host}`);
    return { status: res.status, json: null };
  }
}

async function readText(res: Response, maxBytes: number, strict = false): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      if (strict) throw new TooLargeError("risposta troppo grande");
      break;
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/** Solo URL http(s) pubblici: niente rete interna, localhost o metadati cloud. */
async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OsintError("URL non valido");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new OsintError("Solo URL http o https");
  if (TEST_BASE && url.origin === new URL(TEST_BASE).origin) return url;
  if (url.username || url.password) {
    // Il trucco «https://banca.it@sito-falso.com»: si controlla il dominio vero, senza credenziali.
    url = new URL(url.href);
    url.username = "";
    url.password = "";
  }
  if (url.port && !["80", "443"].includes(url.port)) throw new OsintError("Porta non ammessa");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) throw new OsintError("Indirizzo interno non ammesso");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addresses.length === 0) throw new OsintError(`Il dominio ${host} non esiste o non risponde`);
  if (addresses.some(isPrivateAddress)) throw new OsintError("Indirizzo interno non ammesso");
  return url;
}

function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local e metadati cloud
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (v4.split(".")[2] === "0" || v4.split(".")[2] === "2")) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("2001:db8");
}

/* ------------------------------------------------------------------ */
/* Definizione per gli agenti                                          */
/* ------------------------------------------------------------------ */

export const OSINT_DESCRIPTION =
  "OSINT su fonti pubbliche e gratuite. check: domain (registrazione ed età, DNS, chi gestisce le email, SPF/DMARC, servizi verificati, hosting; accetta anche un indirizzo email per controllarne il dominio), subdomains (sottodomini dai certificati: nuovi prodotti o campagne), ip (rete, proprietario, porte esposte), history (versioni archiviate di una pagina nel tempo; con list_pages le pagine del sito, anche rimosse), company (registro LEI: ragione sociale, sede, capogruppo), vat (verifica partita IVA UE con nome e sede), url (dove porta un link e se è una truffa), tech (CMS, analytics, pixel, CRM, CDN e profili social di un sito). Solo su siti, aziende, link e infrastrutture: non per cercare persone.";

export const OSINT_PARAMETERS = {
  type: "object",
  properties: {
    check: { type: "string", enum: [...OSINT_CHECKS], description: "Il controllo da fare." },
    target: {
      type: "string",
      description: "Dominio, URL, email (per domain), IP, nome dell'azienda o LEI (company), partita IVA con prefisso del paese (vat).",
    },
    from_year: { type: "integer", description: "Solo history: dall'anno." },
    to_year: { type: "integer", description: "Solo history: fino all'anno." },
    list_pages: { type: "boolean", description: "Solo history: elenca le pagine archiviate del sito." },
    follow: { type: "boolean", description: "Solo url: false per non aprire il link (solo analisi dell'indirizzo). Default true." },
  },
  required: ["check", "target"],
  additionalProperties: false,
} as const;
