/**
 * NewsLink Worker — hourly cron
 * v4: all entity stubs, typed wikilinks, junk filter, debt registry.
 */
const SITEMAP = "https://trinidadexpress.com/tncms/sitemap/news.xml";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "openai/gpt-oss-120b";
const GH_REPO = "pmaharaj-cc/newslink-vault";
const GH_BRANCH = "main";
const TT_OFFSET_MS = -4 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 14;
const MAX_FETCH = 40;
const MAX_PROCESS = 3;
const GROQ_DELAY_MS = 12000;
const TEXT_LIMIT = 1600;
const PIPELINE_VERSION = 4;

const JUNK_EXACT = new Set(["unknown", "anonymous"]);
const JUNK_PATTERNS = [/^\d+-year-old /i, /^man known to /i, /^suspect \(/i, /^owner of the /i];

function isJunkEntity(name) {
  const n = String(name || "").trim();
  if (!n) return true;
  if (JUNK_EXACT.has(n.toLowerCase())) return true;
  return JUNK_PATTERNS.some((re) => re.test(n));
}

function linkCtx(d, authors, people) {
  const authorSet = new Set(authors.map((a) => a.toLowerCase().trim()));
  return {
    people: new Set(people.map((p) => p.name)),
    orgs: new Set(d.organizations || []),
    places: new Set(d.places || []),
    topics: new Set(d.topics || []),
    authorSet,
  };
}

function entityFolder(name, ctx) {
  if (ctx.authorSet?.has(String(name).toLowerCase().trim())) return "Authors";
  if (ctx.orgs?.has(name)) return "Orgs";
  if (ctx.places?.has(name)) return "Places";
  if (ctx.topics?.has(name)) return "Topics";
  if (ctx.people?.has(name)) return "People";
  return "People";
}

const SYSTEM_PROMPT = `Extract Trinidad news. Return JSON array only. One object per article. Fields:
title,authors([str]),date_reported(YYYY-MM-DD),date_effective(YYYY-MM-DD|null),
people([{name,role,legal_status}]),organizations([str]),places([str]),
topics([economy|crime|government|health|environment|energy|foreign-affairs|education|judiciary|parliament|corruption|housing|infrastructure|social|culture|disaster]),
state_changes([{entity,change,from,to,date_reported,date_effective}]),
relationships([{from,relation,to}]),quotes([{speaker,text}] max 2 unnamed=Anonymous),
sentiment([{author,target,lean(positive|negative|neutral),basis}]),sports_crossover(bool).
Rules:
- If a "Byline:" line appears, those are the article authors. Set authors[] to that name. Never put authors in people[].
- people[] = named individuals who are SUBJECTS of the article only.
- name field = given name and surname ONLY. Strip all titles and honorifics from the name field.
  CORRECT: name="Rehanna Ali", role="Magistrate"
  WRONG:   name="Magistrate Rehanna Ali", role=null
- role field = their function in this article. Extract explicitly stated roles first. If not stated, infer:
  presiding/ruled/convicted/acquitted in court -> "Magistrate" or "Judge"
  addressed Parliament/Senate -> "MP" or "Senator"
  prosecuted the case -> "Prosecutor"
  represented accused -> "Defence Attorney"
  police rank (Cpl/Sgt/Insp/PC/Supt/ACP/CoP) -> full rank e.g. "Corporal", "Superintendent"
  medical context -> "Doctor" or specific specialty
  Never leave role null if the article makes their function clear.
- legal_status: accused|charged|convicted|acquitted|wanted — only if explicitly stated about that person.
- state_changes entity = real named person or organization only, never "multiple accused persons" or generic phrases.
- organizations = real named bodies only. Empty=[] Unknown=null. No text outside JSON.`;

function todayTT() {
  return new Date(Date.now() + TT_OFFSET_MS).toISOString().slice(0, 10);
}

function dateTT(daysAgo) {
  return new Date(Date.now() + TT_OFFSET_MS - daysAgo * 86400000).toISOString().slice(0, 10);
}

function xmlTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
  return m ? m[1].trim().replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"') : "";
}

function safe(name) {
  return String(name).replace(/[<>:"/\\|?*]/g, "").trim();
}

function wl(name, ctx) {
  const folder = typeof ctx === "string" ? ctx : entityFolder(name, ctx);
  return `[[${folder}/${safe(name)}]]`;
}

async function safeJSON(res, label) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${label} bad JSON: ${text.slice(0, 200)}`);
  }
}

const ghH = (token) => ({
  "Authorization": `token ${token}`,
  "Content-Type": "application/json",
  "Accept": "application/vnd.github.v3+json",
  "User-Agent": "newslink-worker"
});

async function fetchRecentURLs() {
  const res = await fetch(SITEMAP, { headers: { "User-Agent": "Mozilla/5.0" } });
  const xml = await res.text();
  const cutoff = dateTT(LOOKBACK_DAYS);
  const seen = new Set();
  const articles = [];

  for (const block of (xml.match(/<url>[\s\S]*?<\/url>/g) || [])) {
    const url = xmlTag(block, "loc");
    const pub = xmlTag(block, "news:publication_date");
    if (!url || seen.has(url)) continue;
    if (!pub || pub.slice(0, 10) < cutoff) continue;
    if (url.includes("/sports/")) continue;
    seen.add(url);
    articles.push({ url, pubDate: pub });
  }

  articles.sort((a, b) => b.pubDate.localeCompare(a.pubDate));
  return articles.slice(0, MAX_FETCH);
}

async function fetchArticleText(url) {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return null;
    const html = await res.text();

    const authorM = html.match(/itemprop="author"[^>]*>\s*([^\n<]{2,80})/);
    const htmlAuthor = authorM ? authorM[1].trim() : null;

    const bodyM = html.match(/<div[^>]*id="article-body"[^>]*>([\s\S]+)/) ||
      html.match(/<div[^>]*class="[^"]*asset-content[^"]*"[^>]*>([\s\S]+)/);
    const bodyHtml = bodyM ? bodyM[1] : html;

    const ps = (bodyHtml.match(/<p[^>]*>[\s\S]*?<\/p>/g) || [])
      .map(p => p.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      .filter(p => p.length > 60);
    const seen = new Set();
    const unique = ps.filter(p => {
      const k = p.slice(0, 80);
      return seen.has(k) ? false : !!seen.add(k);
    });
    const body = unique.join("\n\n").slice(0, TEXT_LIMIT);

    return body ? { body, htmlAuthor } : null;
  } catch (e) {
    return null;
  }
}

async function extractWithGroq(text, apiKey) {
  const body = JSON.stringify({
    model: GROQ_MODEL,
    temperature: 0,
      max_tokens: 2048,
    messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: text }]
  });
  let data;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body
    });
    const raw = await res.text();
    if (res.status === 429 && attempt < 1) {
      const waitM = raw.match(/try again in ([\d.]+)s/i);
      const waitMs = Math.ceil((parseFloat(waitM?.[1] || 12) + 1) * 1000);
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }
    if (!res.ok) throw new Error(`Groq HTTP ${res.status}: ${raw.slice(0, 300)}`);
    try {
      data = JSON.parse(raw);
    } catch (e) {
      throw new Error(`Groq bad JSON: ${raw.slice(0, 200)}`);
    }
    break;
  }
  const raw = data.choices?.[0]?.message?.content || "[]";
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```json\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const candidates = [cleaned, cleaned.match(/\[[\s\S]*\]/)?.[0]].filter(Boolean);
  for (const text of candidates) {
    try {
      const p = JSON.parse(text);
      return Array.isArray(p) ? p : [p];
    } catch (e) { /* try next */ }
  }
  throw new Error(`Groq JSON: ${cleaned.slice(0, 200)}`);
}

function buildNote(d, url, pubDate) {
  const date = d.date_reported || pubDate.slice(0, 10);
  const dateEff = d.date_effective;
  const authors = d.authors || [];
  const authorSet = new Set(authors.map(a => a.toLowerCase().trim()));
  const people = (d.people || []).filter(p => !authorSet.has(p.name.toLowerCase().trim()));
  const orgs = d.organizations || [];
  const places = d.places || [];
  const topics = d.topics || [];
  const ctx = linkCtx(d, authors, people);

  const lines = [
    "---",
    `title: "${(d.title || "Untitled").replace(/"/g, "'")}"`,
    `date_reported: ${date}`,
    `date_effective: ${dateEff || "null"}`,
    `source: trinidadexpress.com`,
    `url: ${url}`,
    `authors: [${authors.join(", ")}]`,
    `tags: [${topics.join(", ")}]`,
    `sports_crossover: ${d.sports_crossover || false}`,
    `pipeline_version: ${PIPELINE_VERSION}`,
    `extraction_tier: forward`,
    "---", "",
    `# ${d.title || "Untitled"}`,
    `> ${date} · trinidadexpress.com · [link](${url})`, ""
  ];
  if (authors.length) lines.push(`**By:** ${authors.map(a => `[[Authors/${safe(a)}|${a}]]`).join(" · ")}`, "");
  if (dateEff && dateEff !== date) lines.push(`> ⚠️ **Effective:** ${dateEff} (reported ${date})`, "");
  if (people.length) {
    lines.push("## People");
    lines.push(people.map(p => {
      let s = `[[People/${safe(p.name)}|${p.name}]]`;
      if (p.role) s += ` _(${p.role})_`;
      if (p.legal_status) s += ` ⚠️ _${p.legal_status}_`;
      return s;
    }).join(" · "));
    lines.push("");
  }
  if (orgs.length) lines.push("## Organizations", orgs.map(o => `[[Orgs/${safe(o)}|${o}]]`).join(" · "), "");
  if (places.length) lines.push("## Places", places.map(p => `[[Places/${safe(p)}|${p}]]`).join(" · "), "");
  if (topics.length) lines.push("## Topics", topics.map(t => `[[Topics/${safe(t)}|${t}]]`).join(" · "), "");
  const sc = d.state_changes || [];
  if (sc.length) {
    lines.push("## State Changes", "");
    for (const s of sc) {
      const eff = s.date_effective && s.date_effective !== s.date_reported ? ` _(effective ${s.date_effective})_` : "";
      lines.push(`- ${wl(s.entity, ctx)}: **${s.from || "?"}** → **${s.to}** _${s.change}_${eff}`);
    }
    lines.push("");
  }
  const rels = d.relationships || [];
  if (rels.length) {
    lines.push("## Relationships", "");
    for (const r of rels) lines.push(`- ${wl(r.from, ctx)} **${r.relation}** ${wl(r.to, ctx)}`);
    lines.push("");
  }
  const quotes = d.quotes || [];
  if (quotes.length) {
    lines.push("## Key Quotes", "");
    for (const q of quotes) {
      lines.push(`> "${q.text}"`, `> — ${wl(q.speaker)}`, "");
    }
  }
  const sentiment = d.sentiment || [];
  if (sentiment.length) {
    lines.push("---", "## Sentiment", "");
    const icons = { positive: "🟢", negative: "🔴", neutral: "⚪" };
    for (const s of sentiment) {
      lines.push(`- ${wl(s.author, ctx)} → ${wl(s.target, ctx)}: ${icons[s.lean] || "⚪"} **${s.lean}** — _${s.basis}_`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function buildPersonStub(name, data) {
  const statuses = [...new Set((data.statuses || []).map(s => s.status))];
  const roles = [...new Set(data.roles || [])].filter(Boolean);
  const hasCriminal = statuses.length > 0;
  const tags = hasCriminal ? "tags: [criminal-record]" : "tags: []";
  const lines = [
    "---", `type: person`, `name: "${safe(name)}"`,
    `roles: [${roles.join(", ")}]`,
    `legal_statuses: [${statuses.join(", ")}]`,
    tags, "---", "", `# ${name}`, ""
  ];
  if (roles.length) lines.push(`**Known roles:** ${roles.join(", ")}`, "");
  if (hasCriminal) {
    lines.push(`**Legal status:** ${statuses.join(", ")}`, "");
    lines.push("## Case History", "");
    for (const s of (data.statuses || [])) {
      lines.push(`- **${s.status}** — [[${s.article.replace(".md", "")}|${s.title || "Article"}]] _(${s.date})_`);
    }
    lines.push("");
  }
  if (data.articles && data.articles.length) {
    lines.push("## Articles", "");
    for (const a of data.articles) {
      const title = a.replace(/^Articles\/[\d-]+_/, "").replace(/-/g, " ").replace(".md", "");
      lines.push(`- [[${a.replace(".md", "")}|${title}]]`);
    }
    lines.push("");
  }
  return lines.join("\n");
}


function buildSimpleStub(type, name, articles) {
  const lines = [
    "---", `type: ${type}`, `name: "${safe(name)}"`, "---", "", `# ${name}`, "", "## Articles", ""
  ];
  for (const a of articles || []) {
    const title = a.replace(/^Articles\/[\d-]+_/, "").replace(/-/g, " ").replace(".md", "");
    lines.push(`- [[${a.replace(".md", "")}|${title}]]`);
  }
  lines.push("");
  return lines.join("\n");
}

function buildOrgStub(name, data) { return buildSimpleStub("organization", name, data.articles); }
function buildPlaceStub(name, data) { return buildSimpleStub("place", name, data.articles); }
function buildTopicStub(name, data) { return buildSimpleStub("topic", name, data.articles); }
function buildAuthorStub(name, data) { return buildSimpleStub("author", name, data.articles); }

function ensureEntityBucket(entities, kind, name) {
  if (!entities[kind]) entities[kind] = {};
  if (!entities[kind][name]) entities[kind][name] = { articles: [] };
  return entities[kind][name];
}

function collectArticleDebts(d, fn, authors) {
  const debts = [];
  const authorSet = new Set(authors.map((a) => a.toLowerCase().trim()));
  for (const p of (d.people || [])) {
    if (!p.name || authorSet.has(p.name.toLowerCase().trim())) continue;
    if (isJunkEntity(p.name)) debts.push({ type: "junk_entity", entity: p.name, section: "People" });
  }
  return debts.map((debt) => ({ article: fn, pipeline_version: PIPELINE_VERSION, ...debt }));
}

function buildDailyNote(date, entries) {
  const byFile = new Map();
  for (const { d, filename } of entries) {
    byFile.set(filename, { d, filename });
  }
  const sorted = [...byFile.values()].sort((a, b) => a.filename.localeCompare(b.filename));
  return `# ${date}\n\n## Articles\n\n` +
    sorted.map(({ d, filename }) => `- [[${filename.replace(".md", "")}|${d.title || "Untitled"}]]`).join("\n") + "\n";
}

function articleFilename(d, pubDate) {
  const date = d.date_reported || pubDate.slice(0, 10);
  const slug = (d.title || "untitled").replace(/[^\w\s-]/g, "").trim().slice(0, 55).replace(/\s+/g, "-");
  return `Articles/${date}_${slug}.md`;
}

function bytesToBase64(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(n >> 18) & 63];
    out += alphabet[(n >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? alphabet[n & 63] : "=";
  }
  return out;
}

function base64ToBytes(b64) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = String(b64 == null ? "" : b64).replace(/\s/g, "");
  if (!clean) return new Uint8Array(0);
  if (clean.length % 4 === 1) throw new Error("invalid base64");
  let s = clean;
  while (s.length % 4) s += "=";
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const c2 = s[i + 2];
    const c3 = s[i + 3];
    const n0 = alphabet.indexOf(s[i]);
    const n1 = alphabet.indexOf(s[i + 1]);
    const n2 = c2 === "=" ? -1 : alphabet.indexOf(c2);
    const n3 = c3 === "=" ? -1 : alphabet.indexOf(c3);
    if (n0 < 0 || n1 < 0 || (c2 !== "=" && n2 < 0) || (c3 !== "=" && n3 < 0)) {
      throw new Error("invalid base64");
    }
    const v2 = n2 < 0 ? 0 : n2;
    const v3 = n3 < 0 ? 0 : n3;
    const n = (n0 << 18) | (n1 << 12) | (v2 << 6) | v3;
    out.push((n >> 16) & 255);
    if (n2 >= 0) out.push((n >> 8) & 255);
    if (n3 >= 0) out.push(n & 255);
  }
  return new Uint8Array(out);
}

function encodeUtf8Base64(text) {
  return bytesToBase64(new TextEncoder().encode(text));
}

function decodeUtf8Base64(b64) {
  return new TextDecoder("utf-8", { fatal: true }).decode(base64ToBytes(b64));
}

// Contents API: file bytes are base64. Over 1MB, content is empty and encoding is not base64.
function githubFileText(data) {
  if (!data || data.encoding !== "base64" || typeof data.content !== "string") {
    throw new Error(`GitHub file content empty or truncated (encoding=${(data && data.encoding) || "none"})`);
  }
  return decodeUtf8Base64(data.content);
}

// Empty default only on a real 404. A 200 that fails to decode must not wipe the file.
async function readGitHubJson(base, h, path, fallback) {
  const res = await fetch(`${base}/contents/${path}`, { headers: h });
  if (res.status === 404) return fallback;
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  let text;
  try {
    text = githubFileText(await res.json());
  } catch (e) {
    throw new Error(`${path} exists but failed to decode; refusing to overwrite: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} exists but failed to parse; refusing to overwrite: ${e.message}`);
  }
}

async function ghGetFile(base, h, path) {
  const res = await fetch(`${base}/contents/${path}`, { headers: h });
  if (!res.ok) return null;
  return githubFileText(await res.json());
}

async function listArticleEntriesForDate(base, h, date, newEntries) {
  const merged = new Map();
  for (const { d, filename } of newEntries) {
    merged.set(filename, { d, filename });
  }

  const dirRes = await fetch(`${base}/contents/Articles?ref=${GH_BRANCH}`, { headers: h });
  if (dirRes.ok) {
    const items = await dirRes.json();
    if (Array.isArray(items)) {
      const prefix = `${date}_`;
      for (const item of items) {
        if (!item.name.startsWith(prefix)) continue;
        const filename = `Articles/${item.name}`;
        if (merged.has(filename)) continue;
        merged.set(filename, {
          d: { title: item.name.slice(prefix.length).replace(/-/g, " ") },
          filename
        });
      }
    }
  }

  return [...merged.values()];
}

async function pushToGitHub(files, token, message) {
  const base = `https://api.github.com/repos/${GH_REPO}`;
  const h = ghH(token);
  const refData = await safeJSON(await fetch(`${base}/git/refs/heads/${GH_BRANCH}`, { headers: h }), "getRef");
  const headSHA = refData.object?.sha;
  if (!headSHA) throw new Error("No HEAD SHA");
  const commitData = await safeJSON(await fetch(`${base}/git/commits/${headSHA}`, { headers: h }), "getCommit");
  const treeSHA = commitData.tree?.sha;
  const treeItems = [];
  for (const [path, content] of Object.entries(files)) {
    const blob = await safeJSON(await fetch(`${base}/git/blobs`, {
      method: "POST", headers: h,
      body: JSON.stringify({ content, encoding: "utf-8" })
    }), `blob:${path}`);
    treeItems.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await safeJSON(await fetch(`${base}/git/trees`, {
    method: "POST", headers: h,
    body: JSON.stringify({ base_tree: treeSHA, tree: treeItems })
  }), "createTree");
  const newCommit = await safeJSON(await fetch(`${base}/git/commits`, {
    method: "POST", headers: h,
    body: JSON.stringify({ message, tree: newTree.sha, parents: [headSHA] })
  }), "createCommit");
  await safeJSON(await fetch(`${base}/git/refs/heads/${GH_BRANCH}`, {
    method: "PATCH", headers: h,
    body: JSON.stringify({ sha: newCommit.sha })
  }), "updateRef");
  return newCommit.sha;
}

async function runPipeline(env) {
  const today = todayTT();
  const stats = { today, candidates: 0, unprocessed: 0, extracted: 0, skipped: 0, failed: 0, dates: [], lastError: null };
  console.log(`[${today}] started`);
  const base = `https://api.github.com/repos/${GH_REPO}`;
  const h = ghH(env.GITHUB_TOKEN);

  const procRes = await fetch(`${base}/contents/data/processed.json`, { headers: h });
  const procText = procRes.ok ? githubFileText(await procRes.json()) : "[]";
  const processed = new Set(JSON.parse(procText));

  const entities = await readGitHubJson(base, h, "data/entities.json", {
    People: {}, Orgs: {}, Places: {}, Topics: {}, Authors: {}
  });
  for (const k of ["People", "Orgs", "Places", "Topics", "Authors"]) {
    if (!entities[k]) entities[k] = {};
  }

  const debtRegistry = await readGitHubJson(base, h, "data/debt_registry.json", { entries: [] });
  if (!debtRegistry.entries) debtRegistry.entries = [];

  const urlItems = await fetchRecentURLs();
  stats.candidates = urlItems.length;
  const unprocessed = urlItems.filter(a => !processed.has(a.url));
  stats.unprocessed = unprocessed.length;
  console.log(`${unprocessed.length} unprocessed of ${urlItems.length}`);
  if (!unprocessed.length) return stats;

  const extracted = [];
  const touchedPeople = new Set();
  const touchedOrgs = new Set();
  const touchedPlaces = new Set();
  const touchedTopics = new Set();
  const touchedAuthors = new Set();
  const batch = unprocessed.slice(0, MAX_PROCESS);
  for (let i = 0; i < batch.length; i++) {
    const a = batch[i];
    const fetched = await fetchArticleText(a.url);
    if (!fetched) {
      stats.skipped++;
      continue;
    }
    try {
      const authorHint = fetched.htmlAuthor ? `Byline: ${fetched.htmlAuthor}\n` : "";
      const prompt = `URL: ${a.url}\nPublished: ${a.pubDate}\n${authorHint}\n${fetched.body}`;
      const r = await extractWithGroq(prompt, env.GROQ_API_KEY);
      if (r[0]) extracted.push({ result: r[0], src: a });
      processed.add(a.url);
    } catch (e) {
      console.log(`failed: ${e.message}`);
      stats.failed++;
      stats.lastError = e.message;
    }
    if (i + 1 < batch.length) await new Promise(r => setTimeout(r, GROQ_DELAY_MS));
  }
  stats.extracted = extracted.length;
  if (!extracted.length) return stats;

  const files = {};
  const entriesByDate = {};
  for (const { result: d, src } of extracted) {
    const fn = articleFilename(d, src.pubDate);
    const date = d.date_reported || src.pubDate.slice(0, 10);
    const authors = d.authors || [];
    const authorSet = new Set(authors.map(a => a.toLowerCase().trim()));
    files[fn] = buildNote(d, src.url, src.pubDate);
    if (!entriesByDate[date]) entriesByDate[date] = [];
    entriesByDate[date].push({ d, filename: fn });

    for (const a of authors) {
      if (!a) continue;
      const ea = ensureEntityBucket(entities, "Authors", a);
      touchedAuthors.add(a);
      if (!ea.articles.includes(fn)) ea.articles.push(fn);
    }
    for (const o of (d.organizations || [])) {
      if (!o) continue;
      const eo = ensureEntityBucket(entities, "Orgs", o);
      touchedOrgs.add(o);
      if (!eo.articles.includes(fn)) eo.articles.push(fn);
    }
    for (const pl of (d.places || [])) {
      if (!pl) continue;
      const epl = ensureEntityBucket(entities, "Places", pl);
      touchedPlaces.add(pl);
      if (!epl.articles.includes(fn)) epl.articles.push(fn);
    }
    for (const tp of (d.topics || [])) {
      if (!tp) continue;
      const et = ensureEntityBucket(entities, "Topics", tp);
      touchedTopics.add(tp);
      if (!et.articles.includes(fn)) et.articles.push(fn);
    }
    for (const p of (d.people || [])) {
      if (!p.name || authorSet.has(p.name.toLowerCase().trim())) continue;
      if (!entities.People[p.name]) entities.People[p.name] = { roles: [], statuses: [], articles: [] };
      const ep = entities.People[p.name];
      if (!isJunkEntity(p.name)) touchedPeople.add(p.name);
      if (p.role && !ep.roles.includes(p.role)) ep.roles.push(p.role);
      if (!ep.articles.includes(fn)) ep.articles.push(fn);
      if (p.legal_status) {
        const dup = ep.statuses.some(s => s.article === fn && s.status === p.legal_status);
        if (!dup) ep.statuses.push({ status: p.legal_status, article: fn, title: d.title || "Untitled", date });
      }
    }
    debtRegistry.entries.push(...collectArticleDebts(d, fn, authors));
  }

  for (const [date, entries] of Object.entries(entriesByDate)) {
    const merged = await listArticleEntriesForDate(base, h, date, entries);
    files[`Daily/${date}.md`] = buildDailyNote(date, merged);
    stats.dates.push(date);
  }

  files["data/processed.json"] = JSON.stringify([...processed], null, 2);
  files["data/entities.json"] = JSON.stringify(entities, null, 2);

  files["data/debt_registry.json"] = JSON.stringify(debtRegistry, null, 2);

  for (const name of touchedPeople) {
    files[`People/${safe(name)}.md`] = buildPersonStub(name, entities.People[name]);
  }
  for (const name of touchedOrgs) {
    files[`Orgs/${safe(name)}.md`] = buildOrgStub(name, entities.Orgs[name]);
  }
  for (const name of touchedPlaces) {
    files[`Places/${safe(name)}.md`] = buildPlaceStub(name, entities.Places[name]);
  }
  for (const name of touchedTopics) {
    files[`Topics/${safe(name)}.md`] = buildTopicStub(name, entities.Topics[name]);
  }
  for (const name of touchedAuthors) {
    files[`Authors/${safe(name)}.md`] = buildAuthorStub(name, entities.Authors[name]);
  }

  const articleCount = Object.keys(files).filter(f => f.startsWith("Articles/")).length;
  const sha = await pushToGitHub(files, env.GITHUB_TOKEN, `news: ${today} — ${articleCount} articles`);
  console.log(`pushed ${extracted.length} articles — ${sha.slice(0, 7)}`);
  stats.commit = sha.slice(0, 7);
  return stats;
}

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/run" && searchParams.get("secret") === env.TRIGGER_SECRET) {
      try {
        const stats = await runPipeline(env);
        return new Response(JSON.stringify({ ok: true, ...stats }, null, 2), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
    }
    return new Response("NewsLink running.", { status: 200 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runPipeline(env));
  }
};