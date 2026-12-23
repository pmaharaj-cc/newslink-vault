/* Search, browse, and connection map for the public news graph. */
(function () {
  "use strict";

  // Graph JSON comes only from the same-origin proxy.
  const GRAPH_URL = "/api/graph";
  const ARTICLE_INDEX_URL = "data/articles.json";
  const TYPE_DEFS = [
    { schema: "People", label: "People" },
    { schema: "Orgs", label: "Organizations" },
    { schema: "Places", label: "Places" },
    { schema: "Topics", label: "Topics" },
    { schema: "Authors", label: "Authors" }
  ];
  const TYPE_ALIASES = {
    people: "People",
    person: "People",
    orgs: "Organizations",
    org: "Organizations",
    organization: "Organizations",
    organizations: "Organizations",
    places: "Places",
    place: "Places",
    topics: "Topics",
    topic: "Topics",
    authors: "Authors",
    author: "Authors"
  };
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const TOP_N = 24;
  const MAX_MATCHES = 60;

  // Drawn ego networks stay small. Hubs can have more than a thousand neighbours.
  const HOP1_START = 12;
  const HOP1_STEP = 8;
  const HOP1_MAX = 40;
  const HOP2_PARENTS = 14;
  const HOP2_PER = 2;
  const NODE_CAP = 46;
  // Sampled distances on the indexed graph are 2–4 hops. Caps stop a runaway walk.
  const BFS_MAX_DEPTH = 8;
  const BFS_MAX_VISITS = 5000;
  // Statuses and roles that occur and mean accused / charged / convicted / wanted / suspect,
  // plus arrested, detained, and defendant. Acquitted, deceased, and victim stay unmarked.
  const LEGAL_RE = /\b(accused|charged|charges|convicted|conviction|wanted|suspect|arrested|detained|defendant)\b/i;
  const TYPE_COLOR = {
    People: "#9fd0ea",
    Organizations: "#f0c36a",
    Places: "#a9d6a4",
    Topics: "#f0b0a4",
    Authors: "#d4c2f0"
  };
  const LEGAL_COLOR = "#ff7a62";
  const PATH_COLOR = "#e2a43b";
  const NO_PATH = "No connection found in indexed public reporting";
  const FONT = "\"Segoe UI\", Candara, system-ui, sans-serif";

  function fold(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  function isPlaceholder(name) {
    return /^(unknown|anonymous)$/i.test(String(name || "").trim());
  }

  function uniqueStrings(list) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(list)) return out;
    for (let i = 0; i < list.length; i++) {
      const value = String(list[i] || "").trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  function roleLabel(role) {
    if (typeof role === "string") return role.trim();
    if (role && typeof role === "object") return String(role.role || role.name || role.title || "").trim();
    return "";
  }

  function uniqueRoles(list) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(list)) return out;
    for (let i = 0; i < list.length; i++) {
      const label = roleLabel(list[i]);
      const key = fold(label);
      if (!label || seen.has(key)) continue;
      seen.add(key);
      out.push(label);
    }
    return out;
  }

  function statusEntries(list) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(list)) return out;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      let label = "";
      let meta = "";
      if (typeof item === "string") {
        label = item.trim();
      } else if (item && typeof item === "object") {
        label = String(item.status || item.name || "").trim();
        const bits = [];
        if (item.date) bits.push(String(item.date));
        if (item.title) bits.push(String(item.title));
        meta = bits.join(" · ");
      }
      if (!label) continue;
      const key = fold(label) + "\n" + meta;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ label: label, meta: meta });
    }
    return out;
  }

  function formatDate(iso) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!match) return iso || "";
    const month = MONTHS[Number(match[2]) - 1] || match[2];
    return Number(match[3]) + " " + month + " " + match[1];
  }

  function articleView(path) {
    const file = String(path).split("/").pop() || String(path);
    const base = file.replace(/\.md$/i, "");
    const match = /^(\d{4}-\d{2}-\d{2})_(.+)$/.exec(base);
    if (!match) {
      return {
        date: "",
        dateLabel: "",
        headline: base.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim(),
        path: String(path)
      };
    }
    return {
      date: match[1],
      dateLabel: formatDate(match[1]),
      headline: match[2].replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim(),
      path: String(path)
    };
  }

  function displayName(schema, name) {
    if (schema !== "Topics") return name;
    return String(name)
      .replace(/[-_]+/g, " ")
      .replace(/(^|\s)(\p{L})/gu, function (_, space, ch) {
        return space + ch.toUpperCase();
      });
  }

  function isLegal(ent) {
    if (!ent || ent.schemaType !== "People") return false;
    const statuses = ent.statusEntries || [];
    for (let i = 0; i < statuses.length; i++) {
      if (LEGAL_RE.test(statuses[i].label)) return true;
    }
    const roles = ent.roles || [];
    for (let i = 0; i < roles.length; i++) {
      if (LEGAL_RE.test(roles[i])) return true;
    }
    return false;
  }

  function uniqueIds(group) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < group.length; i++) {
      if (seen.has(group[i])) continue;
      seen.add(group[i]);
      out.push(group[i]);
    }
    return out;
  }

  function createModel(graph) {
    const next = [];
    TYPE_DEFS.forEach(function (def) {
      const bucket = graph && graph[def.schema];
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return;
      Object.keys(bucket).forEach(function (name) {
        if (isPlaceholder(name)) return;
        const rec = bucket[name] || {};
        const articles = uniqueStrings(rec.articles);
        const shown = displayName(def.schema, name);
        const views = articles.map(articleView);
        views.sort(function (a, b) {
          return (b.date || "").localeCompare(a.date || "") || a.headline.localeCompare(b.headline);
        });
        next.push({
          id: next.length,
          type: def.label,
          schemaType: def.schema,
          name: name,
          shown: shown,
          roles: uniqueRoles(rec.roles),
          statusEntries: statusEntries(rec.statuses),
          articles: articles,
          articleViews: views,
          articleCount: articles.length,
          connectionCount: 0,
          neighbors: [],
          legal: false,
          haystack: fold(name + " " + shown + " " + def.label)
        });
      });
    });

    const byArticle = new Map();
    for (let i = 0; i < next.length; i++) {
      const articles = next[i].articles;
      for (let j = 0; j < articles.length; j++) {
        let group = byArticle.get(articles[j]);
        if (!group) {
          group = [];
          byArticle.set(articles[j], group);
        }
        group.push(i);
      }
    }

    const maps = new Array(next.length);
    for (let i = 0; i < next.length; i++) maps[i] = new Map();
    byArticle.forEach(function (group) {
      const ids = uniqueIds(group);
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = ids[i];
          const b = ids[j];
          if (a === b) continue;
          maps[a].set(b, (maps[a].get(b) || 0) + 1);
          maps[b].set(a, (maps[b].get(a) || 0) + 1);
        }
      }
    });

    for (let i = 0; i < next.length; i++) {
      const list = [];
      maps[i].forEach(function (shared, id) {
        list.push({ id: id, shared: shared });
      });
      list.sort(function (a, b) {
        return b.shared - a.shared || next[a.id].name.localeCompare(next[b.id].name) || a.id - b.id;
      });
      next[i].neighbors = list;
      next[i].connectionCount = list.length;
      next[i].legal = isLegal(next[i]);
      next[i].articleSet = new Set(next[i].articles);
    }

    next.sort(function (a, b) {
      return b.connectionCount - a.connectionCount || b.articleCount - a.articleCount || a.name.localeCompare(b.name);
    });

    const remap = new Array(next.length);
    for (let newId = 0; newId < next.length; newId++) remap[next[newId].id] = newId;
    for (let newId = 0; newId < next.length; newId++) {
      const ent = next[newId];
      const neigh = ent.neighbors;
      for (let i = 0; i < neigh.length; i++) neigh[i].id = remap[neigh[i].id];
      ent.id = newId;
    }

    const byKey = new Map();
    const articlePaths = new Set();
    for (let i = 0; i < next.length; i++) {
      const ent = next[i];
      byKey.set(fold(ent.type) + "\n" + fold(ent.name), ent);
      byKey.set(fold(ent.schemaType) + "\n" + fold(ent.name), ent);
      for (let j = 0; j < ent.articles.length; j++) articlePaths.add(ent.articles[j]);
    }

    return {
      entities: next,
      byKey: byKey,
      stats: { entities: next.length, articles: articlePaths.size }
    };
  }

  function sharedArticles(a, b) {
    if (!a || !b) return [];
    const arts = a.articles || [];
    const set = b.articleSet || new Set(b.articles || []);
    const out = [];
    for (let i = 0; i < arts.length; i++) if (set.has(arts[i])) out.push(arts[i]);
    return out;
  }

  function shortestPath(list, fromId, toId, caps) {
    const maxDepth = caps && caps.maxDepth != null ? caps.maxDepth : BFS_MAX_DEPTH;
    const maxVisits = caps && caps.maxVisits != null ? caps.maxVisits : BFS_MAX_VISITS;
    if (!list || fromId == null || toId == null) return null;
    if (!list[fromId] || !list[toId]) return null;
    if (fromId === toId) return [fromId];
    const prev = new Map();
    prev.set(fromId, -1);
    const depth = new Map();
    depth.set(fromId, 0);
    const queue = [fromId];
    let visits = 1;
    let qi = 0;
    while (qi < queue.length) {
      const cur = queue[qi++];
      const d = depth.get(cur);
      if (d >= maxDepth) continue;
      const neigh = list[cur].neighbors || [];
      for (let i = 0; i < neigh.length; i++) {
        const nxt = neigh[i].id;
        if (prev.has(nxt)) continue;
        prev.set(nxt, cur);
        depth.set(nxt, d + 1);
        if (nxt === toId) {
          const path = [];
          let p = nxt;
          while (p !== -1) {
            path.push(p);
            p = prev.get(p);
          }
          path.reverse();
          return path;
        }
        visits++;
        if (visits >= maxVisits) return null;
        queue.push(nxt);
      }
    }
    return null;
  }

  // Top neighbours by shared-article count. 2-hop nodes are not direct links of the focus.
  function egoSubgraph(list, focusId, opts) {
    opts = opts || {};
    const empty = { nodes: [], edges: [], total1: 0, shown1: 0 };
    if (!list || !list[focusId] || !list[focusId].neighbors) return empty;
    const hop = opts.hop === 2 ? 2 : 1;
    const limit = opts.limit == null ? HOP1_START : opts.limit;
    const nodeCap = opts.nodeCap == null ? NODE_CAP : opts.nodeCap;
    const per2 = opts.per2 == null ? HOP2_PER : opts.per2;
    const parentCap = opts.hop2Parents == null ? HOP2_PARENTS : opts.hop2Parents;
    const all = list[focusId].neighbors;
    const budget = hop === 2
      ? Math.min(all.length, limit, parentCap)
      : Math.min(all.length, limit);
    const direct = new Set();
    for (let i = 0; i < all.length; i++) direct.add(all[i].id);
    const nodes = [{ id: focusId, ring: 0, via: null }];
    const edges = [];
    const have = new Set([focusId]);
    for (let i = 0; i < budget; i++) {
      const n = all[i];
      have.add(n.id);
      nodes.push({ id: n.id, ring: 1, via: focusId });
      edges.push({ a: focusId, b: n.id, shared: n.shared });
    }
    if (hop === 2) {
      for (let i = 0; i < budget; i++) {
        if (nodes.length >= nodeCap) break;
        const parent = all[i];
        const list2 = list[parent.id].neighbors || [];
        let added = 0;
        for (let j = 0; j < list2.length && added < per2 && nodes.length < nodeCap; j++) {
          const m = list2[j];
          if (have.has(m.id) || direct.has(m.id)) continue;
          have.add(m.id);
          nodes.push({ id: m.id, ring: 2, via: parent.id });
          edges.push({ a: parent.id, b: m.id, shared: m.shared });
          added++;
        }
      }
    }
    return { nodes: nodes, edges: edges, total1: all.length, shown1: budget };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      createModel: createModel,
      shortestPath: shortestPath,
      egoSubgraph: egoSubgraph,
      sharedArticles: sharedArticles,
      isLegal: isLegal
    };
  }

  if (typeof document === "undefined") return;

  const qEl = document.getElementById("q");
  const statusEl = document.getElementById("status");
  const tabBar = document.getElementById("types");
  const resultsEl = document.getElementById("results");
  const detailEl = document.getElementById("detail");
  const evidenceEl = document.getElementById("evidence");
  const evidenceClose = document.getElementById("evidence-close");
  const evidenceScrim = document.getElementById("evidence-scrim");
  const disclaimerEl = document.getElementById("disclaimer");
  const disclaimerOpen = document.getElementById("disclaimer-open");
  const disclaimerClose = document.getElementById("disclaimer-close");
  const listHeading = document.getElementById("list-heading");
  const canvas = document.getElementById("graph");
  const stage = document.getElementById("stage");
  const hopBtn = document.getElementById("hop-toggle");
  const showMoreBtn = document.getElementById("show-more");
  const zoomOutBtn = document.getElementById("zoom-out");
  const zoomInBtn = document.getElementById("zoom-in");
  const zoomFitBtn = document.getElementById("zoom-fit");
  const graphHint = document.getElementById("graph-hint");
  const graphCount = document.getElementById("graph-count");
  const graphReadout = document.getElementById("graph-readout");
  const tip = document.getElementById("tip");
  const pathForm = document.getElementById("path-form");
  const pathA = document.getElementById("path-a");
  const pathB = document.getElementById("path-b");
  const pathListA = document.getElementById("path-a-list");
  const pathListB = document.getElementById("path-b-list");
  const pathResult = document.getElementById("path-result");

  const api = {
    entities: [],
    selected: null,
    select: function (type, name, opts) {
      return selectEntity(type, name, opts);
    }
  };
  window.NL = api;

  let entities = [];
  let byKey = new Map();
  let activeType = "All";
  let ready = false;
  let current = null;
  let pendingSelect = null;
  let graphStats = { entities: 0, articles: 0 };
  let articleIndex = {};

  let ctx = null;
  let graphMode = "idle";
  let focusId = null;
  let hop = 1;
  let neighborLimit = HOP1_START;
  let pathIds = null;
  let view = { nodes: [], edges: [], total1: 0, shown1: 0 };
  let cam = { x: 0, y: 0, k: 1 };
  let hoverId = null;
  let hoverEdge = null;
  let pinnedEdge = null;
  let evidenceMode = "idle";
  let disclaimerReturn = null;
  let pickA = null;
  let pickB = null;
  const pointers = new Map();
  let drag = null;
  let pinch = null;

  function count(n, one, many) {
    return Number(n).toLocaleString() + " " + (n === 1 ? one : many);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function hasGraph(obj) {
    return !!obj && typeof obj === "object" && TYPE_DEFS.some(function (def) {
      return obj[def.schema] && typeof obj[def.schema] === "object" && !Array.isArray(obj[def.schema]);
    });
  }

  function unwrap(payload) {
    if (hasGraph(payload)) return payload;
    if (!payload || typeof payload !== "object") return null;
    const keys = ["graph", "entities", "data"];
    for (let i = 0; i < keys.length; i++) {
      if (hasGraph(payload[keys[i]])) return payload[keys[i]];
    }
    return null;
  }

  function fetchOptions() {
    const opts = { headers: { Accept: "application/json" } };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      opts.signal = AbortSignal.timeout(8000);
    }
    return opts;
  }

  async function loadGraph() {
    const res = await fetch(GRAPH_URL, fetchOptions());
    if (!res.ok) throw new Error("HTTP " + res.status);
    const graph = unwrap(await res.json());
    if (!graph) throw new Error("Unrecognized graph");
    return graph;
  }

  async function loadArticleIndex() {
    try {
      const res = await fetch(ARTICLE_INDEX_URL, fetchOptions());
      if (!res.ok) return;
      const data = await res.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      articleIndex = data;
    } catch (error) {
      articleIndex = {};
    }
  }

  function safeHttpUrl(value) {
    const url = String(value || "").trim();
    if (!/^https?:\/\/\S+$/i.test(url)) return "";
    return url;
  }

  function articleRecord(path) {
    const base = articleView(path);
    const meta = articleIndex[base.path];
    if (!meta || typeof meta !== "object") return base;
    const title = String(meta.title || "").trim();
    const rawDate = String(meta.date || "").trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : base.date;
    return {
      date: date,
      dateLabel: date ? formatDate(date) : (base.dateLabel || ""),
      headline: title || base.headline,
      path: base.path,
      source: String(meta.source || "").trim(),
      url: safeHttpUrl(meta.url)
    };
  }

  function presentArticles(paths) {
    const views = [];
    for (let i = 0; i < paths.length; i++) views.push(articleRecord(paths[i]));
    views.sort(function (a, b) {
      return (b.date || "").localeCompare(a.date || "") || a.headline.localeCompare(b.headline);
    });
    return views;
  }

  function toPublic(ent) {
    return {
      type: ent.type,
      schemaType: ent.schemaType,
      name: ent.name,
      articleCount: ent.articleCount,
      connectionCount: ent.connectionCount,
      roles: ent.roles.slice(),
      statuses: ent.statusEntries.map(function (status) {
        return { label: status.label, meta: status.meta };
      }),
      articles: ent.articles.slice()
    };
  }

  function build(graph) {
    const model = createModel(graph);
    entities = model.entities;
    byKey = model.byKey;
    graphStats = model.stats;
    api.entities = entities.map(toPublic);
    ready = true;
    if (pendingSelect) {
      const queued = pendingSelect;
      pendingSelect = null;
      selectEntity(queued[0], queued[1]);
    }
  }

  function visibleEntities() {
    const query = fold(qEl.value.trim());
    const pool = activeType === "All" ? entities : entities.filter(function (ent) {
      return ent.type === activeType;
    });
    if (!query) return { items: pool.slice(0, TOP_N), total: pool.length, mode: "top" };
    const matched = pool.filter(function (ent) { return ent.haystack.includes(query); });
    return { items: matched.slice(0, MAX_MATCHES), total: matched.length, mode: "search" };
  }

  function describe(viewState) {
    if (viewState.mode === "top") {
      const noun = activeType === "All" ? "entries" : activeType.toLowerCase();
      listHeading.textContent = "Most connected";
      setStatus(
        count(graphStats.entities, "entity", "entities") +
        " across " + count(graphStats.articles, "article", "articles") +
        ". Showing " + viewState.items.length + " most connected " + noun + "."
      );
      return;
    }
    listHeading.textContent = "Search results";
    const scope = activeType === "All" ? "" : " in " + activeType;
    if (!viewState.total) {
      setStatus("No matches" + scope + ".");
      return;
    }
    if (viewState.total > viewState.items.length) {
      setStatus("Showing " + viewState.items.length + " of " + viewState.total + " matches" + scope + ".");
      return;
    }
    setStatus(count(viewState.total, "match", "matches") + scope + ".");
  }

  function markSelection() {
    const buttons = resultsEl.querySelectorAll("button");
    const key = evidenceMode === "entity" && current ? current.schemaType + "\n" + current.name : "";
    buttons.forEach(function (btn) {
      const on = btn.getAttribute("data-key") === key;
      btn.classList.toggle("is-selected", on);
      if (on) btn.setAttribute("aria-current", "true");
      else btn.removeAttribute("aria-current");
    });
  }

  function sectionList(title, items, className, renderItem, emptyText) {
    const section = el("section");
    section.appendChild(el("h3", null, title));
    if (!items.length) {
      section.appendChild(el("p", "none", emptyText));
      return section;
    }
    const list = el("ul", className);
    items.forEach(function (item) { list.appendChild(renderItem(item)); });
    section.appendChild(list);
    return section;
  }

  function typeBadge(type) {
    const badge = el("span", "badge", type);
    badge.setAttribute("data-type", type);
    return badge;
  }

  function renderArticle(article) {
    const item = el("li", "article");
    const time = el("time", null, article.dateLabel || "Undated");
    if (article.date) time.setAttribute("datetime", article.date);
    item.appendChild(time);
    const body = el("div", "article-body");
    body.appendChild(el("span", "article-title", article.headline || "Untitled"));
    if (article.url) {
      const link = document.createElement("a");
      link.className = "source-link";
      link.href = article.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = article.source || "Original source";
      body.appendChild(link);
    } else if (article.source) {
      body.appendChild(el("span", "article-source", article.source));
    }
    item.appendChild(body);
    return item;
  }

  function articleBlock(views, title) {
    const block = el("section");
    block.appendChild(el("h3", null, title));
    if (!views.length) {
      block.appendChild(el("p", "none", "None recorded"));
      return block;
    }
    const list = el("ul", "articles");
    const frag = document.createDocumentFragment();
    views.forEach(function (article) { frag.appendChild(renderArticle(article)); });
    list.appendChild(frag);
    block.appendChild(list);
    return block;
  }

  function entityButton(ent) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "linkish";
    btn.textContent = ent.shown;
    btn.addEventListener("click", function () {
      window.NL.select(ent.type, ent.name, { keepView: true });
    });
    return btn;
  }

  function openEvidence() {
    if (evidenceEl) evidenceEl.classList.add("is-open");
    if (evidenceScrim) evidenceScrim.classList.add("is-on");
  }

  function scrollEvidenceTop() {
    if (evidenceEl) evidenceEl.scrollTop = 0;
  }

  function resetEvidence() {
    evidenceMode = "idle";
    pinnedEdge = null;
    if (evidenceEl) evidenceEl.classList.remove("is-open");
    if (evidenceScrim) evidenceScrim.classList.remove("is-on");
    if (detailEl) {
      clear(detailEl);
      detailEl.appendChild(el("p", "placeholder", "Select a result, a point on the map, or a connecting line to see the articles behind it."));
    }
    markSelection();
    if (ctx) draw();
  }

  function renderDetail(ent) {
    clear(detailEl);
    const head = el("div", "detail-head");
    head.appendChild(el("h2", null, ent.shown));
    const meta = el("p", "detail-meta");
    meta.appendChild(typeBadge(ent.type));
    meta.appendChild(document.createTextNode(
      count(ent.articleCount, "article", "articles") + " · " +
      count(ent.connectionCount, "connection", "connections")
    ));
    head.appendChild(meta);
    detailEl.appendChild(head);
    detailEl.appendChild(sectionList("Roles", ent.roles, "chips", function (role) {
      return el("li", null, role);
    }, "None recorded"));
    detailEl.appendChild(sectionList("Statuses", ent.statusEntries, "statuses", function (status) {
      const item = el("li", "status-item");
      item.appendChild(el("span", "status-label", status.label));
      if (status.meta) item.appendChild(el("span", "status-meta", status.meta));
      return item;
    }, "None recorded"));
    detailEl.appendChild(articleBlock(presentArticles(ent.articles), "Articles"));
    openEvidence();
  }

  function renderEdgeDetail(a, b) {
    clear(detailEl);
    const views = presentArticles(sharedArticles(a, b));
    const head = el("div", "detail-head");
    head.appendChild(el("p", "evidence-kicker", "Connecting line"));
    const title = el("h2");
    title.appendChild(entityButton(a));
    title.appendChild(document.createTextNode(" and "));
    title.appendChild(entityButton(b));
    head.appendChild(title);
    const meta = el("p", "detail-meta");
    meta.appendChild(typeBadge(a.type));
    meta.appendChild(typeBadge(b.type));
    meta.appendChild(document.createTextNode(count(views.length, "shared article", "shared articles")));
    head.appendChild(meta);
    detailEl.appendChild(head);
    detailEl.appendChild(articleBlock(views, "Shared articles"));
    openEvidence();
  }

  function showEdge(aId, bId) {
    const a = entities[aId];
    const b = entities[bId];
    if (!a || !b || !detailEl) return;
    evidenceMode = "edge";
    pinnedEdge = { a: aId, b: bId };
    renderEdgeDetail(a, b);
    markSelection();
    scrollEvidenceTop();
    if (ctx) draw();
  }

  function render() {
    if (!ready) return;
    const shown = visibleEntities();
    describe(shown);
    clear(resultsEl);
    if (!shown.items.length) {
      const empty = shown.mode === "search" ? "No names match that search." : "No entries in this type.";
      resultsEl.appendChild(el("li", "empty", empty));
      return;
    }
    const frag = document.createDocumentFragment();
    shown.items.forEach(function (ent) {
      const item = el("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "result";
      btn.setAttribute("data-key", ent.schemaType + "\n" + ent.name);
      btn.setAttribute("aria-label", ent.shown + ", " + ent.type + ", " +
        count(ent.articleCount, "article", "articles") + ", " +
        count(ent.connectionCount, "connection", "connections"));
      btn.appendChild(el("span", "name", ent.shown));
      const meta = el("span", "meta");
      const badge = el("span", "badge", ent.type);
      badge.setAttribute("data-type", ent.type);
      meta.appendChild(badge);
      meta.appendChild(el("span", "counts",
        count(ent.articleCount, "article", "articles") + " · " +
        count(ent.connectionCount, "connection", "connections")));
      btn.appendChild(meta);
      if (evidenceMode === "entity" && current && current.schemaType === ent.schemaType && current.name === ent.name) {
        btn.classList.add("is-selected");
        btn.setAttribute("aria-current", "true");
      }
      btn.addEventListener("click", function () { selectEntity(ent.type, ent.name); });
      item.appendChild(btn);
      frag.appendChild(item);
    });
    resultsEl.appendChild(frag);
  }

  function canonicalType(type) {
    return TYPE_ALIASES[fold(type)] || null;
  }

  function findEntity(type, name) {
    const label = canonicalType(type);
    const foldedType = fold(label || type);
    const foldedName = fold(name);
    let folded = null;
    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      const typeMatch = fold(ent.type) === foldedType || fold(ent.schemaType) === foldedType;
      if (!typeMatch) continue;
      if (ent.name === name) return ent;
      if (!folded && fold(ent.name) === foldedName) folded = ent;
    }
    if (folded) return folded;
    return byKey.get(foldedType + "\n" + foldedName) || null;
  }

  function selectEntity(type, name, opts) {
    if (!ready) {
      pendingSelect = [type, name];
      return null;
    }
    const ent = findEntity(type, name);
    if (!ent) return null;
    current = ent;
    evidenceMode = "entity";
    pinnedEdge = null;
    api.selected = {
      type: ent.type,
      schemaType: ent.schemaType,
      name: ent.name,
      articleCount: ent.articleCount,
      connectionCount: ent.connectionCount
    };
    renderDetail(ent);
    markSelection();
    document.dispatchEvent(new CustomEvent("nl:select", { bubbles: true, detail: Object.assign({}, api.selected) }));
    scrollEvidenceTop();
    if (ctx) draw();
    return api.selected;
  }

  function setType(type) {
    activeType = type || "All";
    Array.from(tabBar.children).forEach(function (btn) {
      btn.setAttribute("aria-selected", btn.getAttribute("data-type") === activeType ? "true" : "false");
    });
    render();
  }

  function showLoadFailure() {
    ready = false;
    listHeading.textContent = "Most connected";
    setStatus("The news graph could not be loaded. Refresh the page in a moment.");
    clear(resultsEl);
    resultsEl.appendChild(el("li", "empty", "Nothing to browse yet. The list of connected names will show up here once the graph loads."));
    evidenceMode = "idle";
    pinnedEdge = null;
    if (evidenceEl) evidenceEl.classList.remove("is-open");
    if (evidenceScrim) evidenceScrim.classList.remove("is-on");
    clear(detailEl);
    detailEl.appendChild(el("p", "placeholder", "Select a result, a point on the map, or a connecting line to see the articles behind it."));
    if (graphHint) {
      graphHint.hidden = false;
      graphHint.textContent = "The map will appear once the news graph loads.";
    }
  }

  function clampK(k) {
    if (k < 0.15) return 0.15;
    if (k > 3.4) return 3.4;
    return k;
  }

  function screenToWorld(sx, sy) {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    return {
      x: (sx - w / 2) / cam.k + cam.x,
      y: (sy - h / 2) / cam.k + cam.y
    };
  }

  function toScreen(x, y) {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    return {
      x: (x - cam.x) * cam.k + w / 2,
      y: (y - cam.y) * cam.k + h / 2
    };
  }

  function zoomAt(sx, sy, factor) {
    const before = screenToWorld(sx, sy);
    cam.k = clampK(cam.k * factor);
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    cam.x = before.x - (sx - w / 2) / cam.k;
    cam.y = before.y - (sy - h / 2) / cam.k;
    draw();
  }

  function zoomBy(factor) {
    zoomAt((canvas.clientWidth || 1) / 2, (canvas.clientHeight || 1) / 2, factor);
  }

  function edgeWidth(shared) {
    const n = shared > 0 ? shared : 1;
    return Math.min(7, 1.15 + Math.log2(n) * 1.25);
  }

  function radiusFor(ent, ring) {
    const bulk = Math.log2((ent.articleCount || 0) + 1);
    if (ring === 0) return 20;
    if (ring === 2) return 8 + Math.min(3, bulk * 0.35);
    return 11 + Math.min(5, bulk * 0.5);
  }

  function shortName(name, max) {
    const limit = max || 24;
    if (!name || name.length <= limit) return name || "";
    return name.slice(0, Math.max(1, limit - 1)) + "…";
  }

  // Radial homes, then a short repulsion pass so crowded rings separate.
  function relax(nodes, steps) {
    for (let s = 0; s < steps; s++) {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i];
          const b = nodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let dist = Math.hypot(dx, dy);
          if (dist < 0.01) {
            dx = 1;
            dy = 0;
            dist = 1;
          }
          const min = a.r + b.r + 26;
          if (dist >= min) continue;
          const push = (min - dist) * 0.5;
          const ux = dx / dist;
          const uy = dy / dist;
          if (a.ring !== 0) {
            a.x -= ux * push;
            a.y -= uy * push;
          }
          if (b.ring !== 0) {
            b.x += ux * push;
            b.y += uy * push;
          }
        }
      }
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.ring === 0) {
          n.x = 0;
          n.y = 0;
        } else {
          n.x += (n.hx - n.x) * 0.16;
          n.y += (n.hy - n.y) * 0.16;
        }
      }
    }
  }

  function layoutEgo(nodes) {
    const ring1 = [];
    const ring2 = [];
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].ring === 1) ring1.push(nodes[i]);
      else if (nodes[i].ring === 2) ring2.push(nodes[i]);
      else {
        nodes[i].x = 0;
        nodes[i].y = 0;
        nodes[i].hx = 0;
        nodes[i].hy = 0;
      }
    }
    const r1 = Math.max(210, ring1.length * 48 / (2 * Math.PI));
    const r2 = r1 + 168;
    ring1.forEach(function (n, i) {
      const angle = -Math.PI / 2 + (Math.PI * 2 * i) / ring1.length;
      n.angle = angle;
      n.hx = Math.cos(angle) * r1;
      n.hy = Math.sin(angle) * r1;
      n.x = n.hx;
      n.y = n.hy;
    });
    const groups = new Map();
    ring2.forEach(function (n) {
      let kids = groups.get(n.via);
      if (!kids) {
        kids = [];
        groups.set(n.via, kids);
      }
      kids.push(n);
    });
    const placed = new Set();
    ring1.forEach(function (n) {
      const kids = groups.get(n.id) || [];
      const span = Math.min(0.95, (Math.PI * 2 / Math.max(ring1.length, 1)) * 0.7);
      kids.forEach(function (k, i) {
        const t = kids.length === 1 ? 0.5 : i / (kids.length - 1);
        const angle = n.angle + (t - 0.5) * span;
        k.hx = Math.cos(angle) * r2;
        k.hy = Math.sin(angle) * r2;
        k.x = k.hx;
        k.y = k.hy;
        placed.add(k);
      });
    });
    let leftover = 0;
    ring2.forEach(function (n) { if (!placed.has(n)) leftover++; });
    let cursor = 0;
    ring2.forEach(function (n) {
      if (placed.has(n)) return;
      const angle = -Math.PI / 2 + (Math.PI * 2 * cursor) / leftover;
      cursor++;
      n.hx = Math.cos(angle) * r2;
      n.hy = Math.sin(angle) * r2;
      n.x = n.hx;
      n.y = n.hy;
    });
    if (nodes.length > 1) relax(nodes, 28);
  }

  function layoutPath(nodes) {
    const gap = 220;
    const mid = (nodes.length - 1) / 2;
    nodes.forEach(function (n, i) {
      n.x = (i - mid) * gap;
      n.y = 0;
      n.hx = n.x;
      n.hy = 0;
    });
  }

  function fit() {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    if (!view.nodes.length) {
      cam.x = 0;
      cam.y = 0;
      cam.k = 1;
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < view.nodes.length; i++) {
      const n = view.nodes[i];
      const pad = n.r + 10;
      if (n.x - pad < minX) minX = n.x - pad;
      if (n.y - pad < minY) minY = n.y - pad;
      if (n.x + pad > maxX) maxX = n.x + pad;
      if (n.y + pad > maxY) maxY = n.y + pad;
    }
    maxY += 36;
    const bw = Math.max(80, maxX - minX);
    const bh = Math.max(80, maxY - minY);
    const margin = 36;
    cam.k = clampK(Math.min((w - margin * 2) / bw, (h - margin * 2) / bh, 1.7));
    cam.x = (minX + maxX) / 2;
    cam.y = (minY + maxY) / 2 - 10;
  }

  function moreAvailable() {
    if (graphMode !== "ego" || focusId == null) return false;
    const total = entities[focusId].neighbors.length;
    if (view.shown1 >= total) return false;
    if (hop === 2) return neighborLimit < HOP2_PARENTS;
    return neighborLimit < HOP1_MAX;
  }

  function countLabel() {
    if (graphMode === "path" && pathIds && pathIds.length) {
      const hops = pathIds.length - 1;
      if (hops <= 0) return "Same entry";
      return hops === 1 ? "Shortest path · 1 hop" : "Shortest path · " + hops + " hops";
    }
    if (graphMode !== "ego" || focusId == null) return "";
    let text;
    if (view.shown1 >= view.total1) text = count(view.total1, "connection", "connections");
    else text = "Showing the " + view.shown1 + " strongest of " + view.total1.toLocaleString();
    if (hop === 2) text += " · 2-hop";
    return text;
  }

  function updateReadout() {
    if (!graphReadout) return;
    clear(graphReadout);
    if (!view.nodes.length) return;
    const list = el("ul");
    view.nodes.forEach(function (n) {
      const ent = entities[n.id];
      let text = ent.shown + ", " + ent.type;
      if (ent.legal) text += ", legal status";
      if (n.via != null) {
        text += ", " + count(sharedCount(n.id, n.via), "shared article", "shared articles") +
          " with " + entities[n.via].shown;
      } else if (n.id === focusId) text += ", centered";
      list.appendChild(el("li", null, text));
    });
    graphReadout.appendChild(list);
  }

  function updateChrome() {
    const idle = graphMode === "idle" || !view.nodes.length;
    if (graphHint) graphHint.hidden = !idle;
    if (graphCount) graphCount.textContent = idle ? "" : countLabel();
    if (hopBtn) {
      hopBtn.setAttribute("aria-pressed", hop === 2 ? "true" : "false");
      hopBtn.textContent = hop === 2 ? "2-hop on" : "2-hop";
    }
    if (showMoreBtn) showMoreBtn.hidden = !moreAvailable();
    if (canvas) {
      const label = graphMode === "path" && pathIds
        ? "Shortest path: " + pathIds.map(function (id) { return entities[id].shown; }).join(", ")
        : graphMode === "ego" && focusId != null
          ? "Connections for " + entities[focusId].shown + ". " + countLabel()
          : "Connection map. Select a result to center it. Select a connecting line to read the articles behind it. Drag to pan. Scroll or pinch to zoom.";
      canvas.setAttribute("aria-label", label);
    }
    updateReadout();
  }

  function sharedCount(a, b) {
    const list = entities[a] && entities[a].neighbors;
    if (!list) return 0;
    for (let i = 0; i < list.length; i++) if (list[i].id === b) return list[i].shared;
    return 0;
  }

  function rebuildView() {
    hoverId = null;
    hoverEdge = null;
    if (tip) tip.hidden = true;
    if (canvas) canvas.classList.remove("is-hover", "is-dragging");
    if (!ready || (graphMode !== "path" && focusId == null)) {
      graphMode = "idle";
      view = { nodes: [], edges: [], total1: 0, shown1: 0 };
      updateChrome();
      fit();
      draw();
      return;
    }
    if (graphMode === "path" && pathIds && pathIds.length) {
      const nodes = pathIds.map(function (id, i) {
        return {
          id: id,
          ring: i === 0 || i === pathIds.length - 1 ? 0 : 1,
          via: i > 0 ? pathIds[i - 1] : null
        };
      });
      const edges = [];
      for (let i = 1; i < pathIds.length; i++) {
        edges.push({
          a: pathIds[i - 1],
          b: pathIds[i],
          shared: sharedCount(pathIds[i - 1], pathIds[i]),
          path: true
        });
      }
      nodes.forEach(function (n) { n.r = radiusFor(entities[n.id], n.ring); });
      layoutPath(nodes);
      view = {
        nodes: nodes,
        edges: edges,
        total1: entities[focusId] ? entities[focusId].neighbors.length : 0,
        shown1: Math.max(0, nodes.length - 1)
      };
    } else {
      graphMode = "ego";
      const sub = egoSubgraph(entities, focusId, { hop: hop, limit: neighborLimit });
      sub.nodes.forEach(function (n) { n.r = radiusFor(entities[n.id], n.ring); });
      layoutEgo(sub.nodes);
      view = sub;
    }
    updateChrome();
    fit();
    draw();
  }

  function focusFromSelect(type, name) {
    const ent = findEntity(type, name);
    if (!ent) return;
    if (graphMode === "ego" && focusId === ent.id) return;
    if (pathIds && pathIds.indexOf(ent.id) === -1) pathIds = null;
    focusId = ent.id;
    neighborLimit = HOP1_START;
    graphMode = "ego";
    rebuildView();
  }

  function setPathMessage(text) {
    if (!pathResult) return;
    clear(pathResult);
    pathResult.appendChild(el("p", "path-summary", text));
  }

  function renderPathText(ids) {
    clear(pathResult);
    const hops = ids.length - 1;
    const start = entities[ids[0]];
    const end = entities[ids[ids.length - 1]];
    const summary = el("p", "path-summary");
    if (hops <= 1) {
      summary.textContent = "Direct connection: " + start.shown + " and " + end.shown + " appear in the same articles.";
    } else {
      summary.textContent = hops + " hops connect " + start.shown + " and " + end.shown + " through shared articles.";
    }
    pathResult.appendChild(summary);
    const list = el("ol", "path-chain");
    for (let i = 0; i < ids.length; i++) {
      const ent = entities[ids[i]];
      const item = el("li", "path-step");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "linkish";
      btn.textContent = ent.shown;
      btn.addEventListener("click", function () {
        window.NL.select(ent.type, ent.name, { keepView: true });
      });
      item.appendChild(btn);
      const badge = el("span", "badge", ent.type);
      badge.setAttribute("data-type", ent.type);
      item.appendChild(badge);
      if (ent.legal) item.appendChild(el("span", "legal-tag", "Legal status"));
      if (i < ids.length - 1) {
        const views = presentArticles(sharedArticles(entities[ids[i]], entities[ids[i + 1]]));
        let text = count(views.length, "shared article", "shared articles");
        if (views.length) {
          text += " · " + views[0].headline;
          if (views.length > 1) text += " · +" + (views.length - 1) + " more";
        }
        const note = document.createElement("button");
        note.type = "button";
        note.className = "path-note";
        note.textContent = text;
        (function (fromId, toId) {
          note.addEventListener("click", function () { showEdge(fromId, toId); });
        })(ids[i], ids[i + 1]);
        item.appendChild(note);
      }
      list.appendChild(item);
    }
    pathResult.appendChild(list);
  }

  function suggest(query, limit) {
    const q = fold(query);
    const prefix = [];
    const rest = [];
    if (!q) return prefix;
    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      const nameAt = fold(ent.name).indexOf(q);
      const shownAt = fold(ent.shown).indexOf(q);
      if (nameAt === -1 && shownAt === -1) continue;
      if (nameAt === 0 || shownAt === 0) prefix.push(ent);
      else rest.push(ent);
      if (prefix.length >= limit) break;
    }
    const out = prefix.slice(0, limit);
    for (let i = 0; i < rest.length && out.length < limit; i++) out.push(rest[i]);
    return out;
  }

  function resolveName(text, pick) {
    const typed = String(text || "").trim();
    const q = fold(typed);
    if (pick && (pick.shown === typed || pick.name === typed || fold(pick.shown) === q || fold(pick.name) === q)) {
      return pick;
    }
    if (!q) return { error: "empty" };
    const exact = [];
    for (let i = 0; i < entities.length; i++) {
      const ent = entities[i];
      if (fold(ent.name) === q || fold(ent.shown) === q) exact.push(ent);
    }
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return { error: "ambiguous" };
    return { error: "unknown" };
  }

  function runPath(a, b) {
    const ids = shortestPath(entities, a.id, b.id);
    if (!ids) {
      pathIds = null;
      setPathMessage(NO_PATH);
      if (graphMode === "path") {
        graphMode = focusId == null ? "idle" : "ego";
        rebuildView();
      } else {
        updateChrome();
        draw();
      }
      return;
    }
    pathIds = ids;
    graphMode = "path";
    focusId = ids[0];
    renderPathText(ids);
    rebuildView();
  }

  function bindCombo(input, list, setPick) {
    let items = [];
    let active = -1;

    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    }

    function mark() {
      Array.from(list.children).forEach(function (li, i) {
        const on = i === active;
        li.classList.toggle("is-active", on);
        li.setAttribute("aria-selected", on ? "true" : "false");
        if (on) input.setAttribute("aria-activedescendant", li.id);
      });
      if (active >= 0 && list.children[active] && list.children[active].scrollIntoView) {
        list.children[active].scrollIntoView({ block: "nearest" });
      }
    }

    function choose(i) {
      const ent = items[i];
      if (!ent) return;
      input.value = ent.shown;
      setPick(ent);
      close();
    }

    function open(matches) {
      items = matches;
      clear(list);
      active = -1;
      if (!matches.length) {
        close();
        return;
      }
      matches.forEach(function (ent, i) {
        const li = el("li");
        li.id = input.id + "-opt-" + i;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", "false");
        const badge = el("span", "badge", ent.type);
        badge.setAttribute("data-type", ent.type);
        li.appendChild(badge);
        li.appendChild(el("span", "suggest-name", ent.shown));
        li.addEventListener("mousedown", function (ev) {
          ev.preventDefault();
          choose(i);
        });
        list.appendChild(li);
      });
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    input.addEventListener("input", function () {
      setPick(null);
      if (!ready) {
        close();
        return;
      }
      const q = input.value.trim();
      if (!q) {
        close();
        return;
      }
      open(suggest(q, 8));
    });
    input.addEventListener("keydown", function (ev) {
      if (list.hidden) return;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        active = Math.min(items.length - 1, active + 1);
        mark();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        active = Math.max(0, active - 1);
        mark();
      } else if (ev.key === "Enter" && active >= 0) {
        ev.preventDefault();
        choose(active);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      }
    });
    input.addEventListener("blur", function () {
      setTimeout(close, 140);
    });
  }

  function isPathEdge(a, b) {
    if (!pathIds) return false;
    for (let i = 1; i < pathIds.length; i++) {
      const u = pathIds[i - 1];
      const v = pathIds[i];
      if ((u === a && v === b) || (u === b && v === a)) return true;
    }
    return false;
  }

  function labelMaxChars() {
    if (graphMode === "path") {
      const per = (canvas.clientWidth || 320) / Math.max(1, view.nodes.length);
      if (per > 170) return 28;
      if (per > 110) return 16;
      return 11;
    }
    if (view.nodes.length > 28) return 14;
    if (view.nodes.length > 16) return 18;
    return 26;
  }

  function overlaps(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function draw() {
    if (!ctx || !canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    const byId = new Map();
    for (let i = 0; i < view.nodes.length; i++) byId.set(view.nodes[i].id, view.nodes[i]);
    const pathSet = pathIds ? new Set(pathIds) : null;

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(cam.k, cam.k);
    ctx.translate(-cam.x, -cam.y);

    if (graphMode === "ego") {
      ctx.strokeStyle = "rgba(243, 239, 228, 0.06)";
      ctx.lineWidth = 1 / cam.k;
      const seenRing = {};
      for (let i = 0; i < view.nodes.length; i++) {
        const n = view.nodes[i];
        if (!n.ring || seenRing[n.ring]) continue;
        seenRing[n.ring] = true;
        const radius = Math.hypot(n.hx || 0, n.hy || 0);
        if (radius < 20) continue;
        ctx.beginPath();
        ctx.arc(0, 0, radius, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    for (let i = 0; i < view.edges.length; i++) {
      const edge = view.edges[i];
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      if (!a || !b) continue;
      const onPath = edge.path || isPathEdge(edge.a, edge.b);
      const hot = sameEdge(hoverEdge, edge.a, edge.b) || sameEdge(pinnedEdge, edge.a, edge.b);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = hot ? "#f3efe4" : (onPath ? PATH_COLOR : "rgba(183, 177, 162, 0.4)");
      ctx.lineWidth = ((hot ? 1.75 : (onPath ? 1.35 : 1)) * edgeWidth(edge.shared)) / cam.k;
      ctx.stroke();
    }

    for (let i = 0; i < view.nodes.length; i++) {
      const n = view.nodes[i];
      const ent = entities[n.id];
      const onPath = !!(pathSet && pathSet.has(n.id));
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fillStyle = TYPE_COLOR[ent.type] || "#b7b1a2";
      ctx.fill();
      ctx.lineWidth = ((n.ring === 0 || onPath) ? 3 : 1.5) / cam.k;
      ctx.strokeStyle = n.ring === 0 || onPath ? PATH_COLOR : "rgba(0, 0, 0, 0.45)";
      ctx.stroke();
      if (ent.legal) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + 5 / cam.k, 0, Math.PI * 2);
        ctx.strokeStyle = LEGAL_COLOR;
        ctx.lineWidth = 2 / cam.k;
        ctx.stroke();
      }
      if (n.id === hoverId) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + (ent.legal ? 9 : 6) / cam.k, 0, Math.PI * 2);
        ctx.strokeStyle = "#f3efe4";
        ctx.lineWidth = 1.5 / cam.k;
        ctx.stroke();
      }
    }
    ctx.restore();

    const boxes = [];
    const maxChars = labelMaxChars();
    const ordered = view.nodes.slice().sort(function (a, b) { return a.ring - b.ring; });
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < ordered.length; i++) {
      const n = ordered[i];
      const s = toScreen(n.x, n.y);
      const limit = n.ring === 0 ? Math.max(maxChars, 18) : maxChars;
      const label = shortName(entities[n.id].shown, limit);
      ctx.font = (n.ring === 0 ? "600 " : "") + "12px " + FONT;
      const width = ctx.measureText(label).width;
      const sx = s.x;
      const sy = s.y + n.r * cam.k + 13;
      const box = { x: sx - width / 2 - 2, y: sy - 8, w: width + 4, h: 16 };
      if (n.ring !== 0) {
        let hit = false;
        for (let b = 0; b < boxes.length; b++) if (overlaps(box, boxes[b])) { hit = true; break; }
        if (hit) continue;
      }
      boxes.push(box);
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(13, 15, 12, 0.92)";
      ctx.strokeText(label, sx, sy);
      ctx.fillStyle = "#f3efe4";
      ctx.fillText(label, sx, sy);
    }

    const labelEdges = graphMode === "path" || (view.edges.length <= 14 && cam.k >= 0.65);
    if (labelEdges) {
      ctx.font = "11px " + FONT;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < view.edges.length; i++) {
        const edge = view.edges[i];
        const a = byId.get(edge.a);
        const b = byId.get(edge.b);
        if (!a || !b) continue;
        const as = toScreen(a.x, a.y);
        const bs = toScreen(b.x, b.y);
        const mx = (as.x + bs.x) / 2;
        const my = (as.y + bs.y) / 2;
        const clearance = Math.min(
          Math.hypot(mx - as.x, my - as.y) - a.r * cam.k,
          Math.hypot(mx - bs.x, my - bs.y) - b.r * cam.k
        );
        if (clearance < 12) continue;
        const text = String(edge.shared);
        const width = ctx.measureText(text).width;
        ctx.fillStyle = "rgba(13, 15, 12, 0.9)";
        roundRect(mx - width / 2 - 4, my - 8, width + 8, 16, 6);
        ctx.fill();
        ctx.fillStyle = "#f0d7a2";
        ctx.fillText(text, mx, my);
      }
    }
  }

  function resizeCanvas() {
    if (!canvas || !stage) return;
    const rect = stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.max(1, Math.round((rect.width || canvas.clientWidth || 1) * dpr));
    const bh = Math.max(1, Math.round((rect.height || canvas.clientHeight || 1) * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    draw();
  }

  function hitNode(sx, sy) {
    const world = screenToWorld(sx, sy);
    const slop = 12 / cam.k;
    for (let i = view.nodes.length - 1; i >= 0; i--) {
      const n = view.nodes[i];
      const r = n.r + slop;
      const dx = world.x - n.x;
      const dy = world.y - n.y;
      if (dx * dx + dy * dy <= r * r) return n;
    }
    return null;
  }

  function sameEdge(edge, a, b) {
    if (!edge) return false;
    return (edge.a === a && edge.b === b) || (edge.a === b && edge.b === a);
  }

  function distToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 0.0001) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function hitEdge(sx, sy) {
    if (!view.edges.length) return null;
    const world = screenToWorld(sx, sy);
    const slop = 16 / cam.k;
    const byId = new Map();
    for (let i = 0; i < view.nodes.length; i++) byId.set(view.nodes[i].id, view.nodes[i]);
    let best = null;
    let bestDist = slop;
    for (let i = 0; i < view.edges.length; i++) {
      const edge = view.edges[i];
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len <= a.r + b.r + 8) continue;
      const ux = dx / len;
      const uy = dy / len;
      const dist = distToSegment(
        world.x, world.y,
        a.x + ux * (a.r + 4), a.y + uy * (a.r + 4),
        b.x - ux * (b.r + 4), b.y - uy * (b.r + 4)
      );
      if (dist < bestDist) {
        bestDist = dist;
        best = edge;
      }
    }
    return best;
  }

  function edgeKey(edge) {
    if (!edge) return "";
    return edge.a < edge.b ? edge.a + ":" + edge.b : edge.b + ":" + edge.a;
  }

  function localFromClient(x, y) {
    const rect = canvas.getBoundingClientRect();
    return { x: x - rect.left, y: y - rect.top };
  }

  function placeTip(node, p) {
    if (!tip) return;
    if (!node) {
      tip.hidden = true;
      return;
    }
    const ent = entities[node.id];
    clear(tip);
    tip.appendChild(el("strong", "tip-name", ent.shown));
    tip.appendChild(el("span", "tip-meta", ent.type + " · " + count(ent.articleCount, "article", "articles")));
    if (ent.legal) tip.appendChild(el("span", "tip-legal", "Legal status in the public record"));
    if (node.via != null) {
      tip.appendChild(el("span", "tip-meta",
        count(sharedCount(node.id, node.via), "shared article", "shared articles") +
        " with " + entities[node.via].shown));
    }
    tip.hidden = false;
    positionTip(p);
  }

  function positionTip(p) {
    const rect = canvas.getBoundingClientRect();
    const tw = tip.offsetWidth || 180;
    const th = tip.offsetHeight || 64;
    let x = p.x + 16;
    let y = p.y + 16;
    if (x + tw > rect.width - 8) x = p.x - tw - 12;
    if (y + th > rect.height - 8) y = p.y - th - 12;
    tip.style.left = Math.max(8, x) + "px";
    tip.style.top = Math.max(8, y) + "px";
  }

  function placeEdgeTip(edge, p) {
    if (!tip) return;
    if (!edge) {
      tip.hidden = true;
      return;
    }
    const a = entities[edge.a];
    const b = entities[edge.b];
    clear(tip);
    tip.appendChild(el("strong", "tip-name", a.shown + " and " + b.shown));
    tip.appendChild(el("span", "tip-meta", count(edge.shared, "shared article", "shared articles")));
    tip.hidden = false;
    positionTip(p);
  }

  function hoverMove(ev) {
    const p = localFromClient(ev.clientX, ev.clientY);
    const node = hitNode(p.x, p.y);
    const edge = node ? null : hitEdge(p.x, p.y);
    const id = node ? node.id : null;
    if (id !== hoverId || edgeKey(edge) !== edgeKey(hoverEdge)) {
      hoverId = id;
      hoverEdge = edge;
      canvas.classList.toggle("is-hover", id != null || edge != null);
      draw();
    }
    if (node) placeTip(node, p);
    else placeEdgeTip(edge, p);
  }

  function measurePinch() {
    const pts = [];
    pointers.forEach(function (p) { pts.push(p); });
    if (pts.length < 2) return null;
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
    const mid = localFromClient((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
    return { dist: dist, x: mid.x, y: mid.y };
  }

  function endPointer(ev) {
    if (!pointers.has(ev.pointerId)) return;
    pointers.delete(ev.pointerId);
    if (drag && drag.id === ev.pointerId) {
      if (!drag.moved && drag.node) {
        const ent = entities[drag.node.id];
        window.NL.select(ent.type, ent.name, { keepView: true });
      } else if (!drag.moved && drag.edge) {
        showEdge(drag.edge.a, drag.edge.b);
      }
      drag = null;
      canvas.classList.remove("is-dragging");
    }
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      let onlyId = null;
      let onlyPos = null;
      pointers.forEach(function (pos, id) {
        onlyId = id;
        onlyPos = pos;
      });
      drag = {
        id: onlyId,
        x0: onlyPos.x,
        y0: onlyPos.y,
        lx: onlyPos.x,
        ly: onlyPos.y,
        moved: true,
        node: null
      };
    }
  }

  function bindGraph() {
    if (!canvas || !stage || !pathForm || !pathA || !pathB) return;
    ctx = canvas.getContext("2d");
    if (hopBtn) {
      hopBtn.addEventListener("click", function () {
        hop = hop === 2 ? 1 : 2;
        if (graphMode === "ego") rebuildView();
        else updateChrome();
      });
    }
    if (showMoreBtn) {
      showMoreBtn.addEventListener("click", function () {
        neighborLimit = Math.min(HOP1_MAX, neighborLimit + HOP1_STEP);
        if (graphMode === "path") graphMode = "ego";
        rebuildView();
      });
    }
    if (zoomOutBtn) zoomOutBtn.addEventListener("click", function () { zoomBy(1 / 1.18); });
    if (zoomInBtn) zoomInBtn.addEventListener("click", function () { zoomBy(1.18); });
    if (zoomFitBtn) zoomFitBtn.addEventListener("click", function () { fit(); draw(); });

    canvas.addEventListener("wheel", function (ev) {
      if (ev.cancelable) ev.preventDefault();
      let dy = ev.deltaY;
      if (ev.deltaMode === 1) dy *= 16;
      else if (ev.deltaMode === 2) dy *= canvas.clientHeight || 400;
      let factor = Math.exp(-dy * 0.0012);
      if (factor < 0.8) factor = 0.8;
      if (factor > 1.25) factor = 1.25;
      const p = localFromClient(ev.clientX, ev.clientY);
      zoomAt(p.x, p.y, factor);
    }, { passive: false });

    canvas.addEventListener("pointerdown", function (ev) {
      if (ev.button != null && ev.button !== 0) return;
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (canvas.setPointerCapture) {
        try { canvas.setPointerCapture(ev.pointerId); } catch (error) { /* ignore */ }
      }
      if (pointers.size >= 2) {
        drag = null;
        pinch = measurePinch();
        return;
      }
      const p = localFromClient(ev.clientX, ev.clientY);
      const node = hitNode(p.x, p.y);
      drag = {
        id: ev.pointerId,
        x0: ev.clientX,
        y0: ev.clientY,
        lx: ev.clientX,
        ly: ev.clientY,
        moved: false,
        node: node,
        edge: node ? null : hitEdge(p.x, p.y)
      };
    });

    canvas.addEventListener("pointermove", function (ev) {
      if (!pointers.has(ev.pointerId)) {
        hoverMove(ev);
        return;
      }
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (pointers.size >= 2) {
        const next = measurePinch();
        if (pinch && next) {
          const before = screenToWorld(pinch.x, pinch.y);
          cam.k = clampK(cam.k * (next.dist / pinch.dist));
          const w = canvas.clientWidth || 1;
          const h = canvas.clientHeight || 1;
          cam.x = before.x - (next.x - w / 2) / cam.k;
          cam.y = before.y - (next.y - h / 2) / cam.k;
          pinch = next;
          draw();
        }
        return;
      }
      if (!drag || drag.id !== ev.pointerId) return;
      if (!drag.moved && Math.hypot(ev.clientX - drag.x0, ev.clientY - drag.y0) < 6) return;
      drag.moved = true;
      canvas.classList.add("is-dragging");
      if (tip) tip.hidden = true;
      cam.x -= (ev.clientX - drag.lx) / cam.k;
      cam.y -= (ev.clientY - drag.ly) / cam.k;
      drag.lx = ev.clientX;
      drag.ly = ev.clientY;
      if (ev.cancelable) ev.preventDefault();
      draw();
    });

    canvas.addEventListener("pointerup", endPointer);
    canvas.addEventListener("pointercancel", endPointer);
    canvas.addEventListener("pointerleave", function () {
      if (drag) return;
      if (hoverId == null && !hoverEdge && tip && tip.hidden) return;
      hoverId = null;
      hoverEdge = null;
      canvas.classList.remove("is-hover");
      if (tip) tip.hidden = true;
      draw();
    });

    canvas.addEventListener("keydown", function (ev) {
      if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault();
        zoomBy(1.18);
      } else if (ev.key === "-" || ev.key === "_") {
        ev.preventDefault();
        zoomBy(1 / 1.18);
      } else if (ev.key === "0") {
        ev.preventDefault();
        fit();
        draw();
      } else if (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        const step = 48 / cam.k;
        if (ev.key === "ArrowLeft") cam.x -= step;
        if (ev.key === "ArrowRight") cam.x += step;
        if (ev.key === "ArrowUp") cam.y -= step;
        if (ev.key === "ArrowDown") cam.y += step;
        draw();
      } else if (ev.key === " " || ev.key === "Spacebar") {
        ev.preventDefault();
      }
    });

    bindCombo(pathA, pathListA, function (ent) { pickA = ent; });
    bindCombo(pathB, pathListB, function (ent) { pickB = ent; });
    pathForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (!ready) return;
      const a = resolveName(pathA.value, pickA);
      const b = resolveName(pathB.value, pickB);
      if (!a || a.error || !b || b.error) {
        if ((a && a.error === "ambiguous") || (b && b.error === "ambiguous")) {
          setPathMessage("More than one entry has that name. Choose each one from the suggestions.");
          if (a && a.error === "ambiguous") pathA.dispatchEvent(new Event("input"));
          if (b && b.error === "ambiguous") pathB.dispatchEvent(new Event("input"));
        } else {
          setPathMessage("Choose both names from the suggestions.");
        }
        return;
      }
      if (a.id === b.id) {
        setPathMessage("Choose two different names.");
        return;
      }
      runPath(a, b);
    });

    document.addEventListener("nl:select", function (ev) {
      if (!ev.detail) return;
      focusFromSelect(ev.detail.type, ev.detail.name);
    });

    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(function () { resizeCanvas(); }).observe(stage);
    } else {
      window.addEventListener("resize", resizeCanvas);
    }
    updateChrome();
    resizeCanvas();
  }

  function bind() {
    qEl.addEventListener("input", render);
    qEl.addEventListener("keydown", function (ev) {
      if (ev.key !== "Enter") return;
      const first = resultsEl.querySelector("button");
      if (!first) return;
      ev.preventDefault();
      first.click();
    });
    Array.from(tabBar.children).forEach(function (btn) {
      btn.addEventListener("click", function () { setType(btn.getAttribute("data-type")); });
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        if (disclaimerEl && !disclaimerEl.hidden) {
          ev.preventDefault();
          closeDisclaimer();
          return;
        }
        const active = document.activeElement && document.activeElement.tagName;
        if (active === "INPUT" || active === "TEXTAREA") return;
        if (evidenceEl && evidenceEl.classList.contains("is-open")) {
          ev.preventDefault();
          resetEvidence();
        }
        return;
      }
      if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (disclaimerEl && !disclaimerEl.hidden) return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      ev.preventDefault();
      qEl.focus();
    });
    if (evidenceClose) evidenceClose.addEventListener("click", resetEvidence);
    if (evidenceScrim) evidenceScrim.addEventListener("click", resetEvidence);
    if (disclaimerOpen) disclaimerOpen.addEventListener("click", openDisclaimer);
    if (disclaimerClose) disclaimerClose.addEventListener("click", closeDisclaimer);
    if (disclaimerEl) {
      disclaimerEl.addEventListener("click", function (ev) {
        if (ev.target === disclaimerEl) closeDisclaimer();
      });
      disclaimerEl.addEventListener("keydown", function (ev) {
        if (ev.key !== "Tab" || disclaimerEl.hidden) return;
        const items = disclaimerEl.querySelectorAll("button, a[href]");
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      });
    }
  }

  function openDisclaimer() {
    if (!disclaimerEl) return;
    disclaimerReturn = document.activeElement;
    disclaimerEl.hidden = false;
    if (disclaimerClose) disclaimerClose.focus();
  }

  function closeDisclaimer() {
    if (!disclaimerEl || disclaimerEl.hidden) return;
    disclaimerEl.hidden = true;
    if (disclaimerReturn && disclaimerReturn.focus) disclaimerReturn.focus();
    disclaimerReturn = null;
  }

  async function init() {
    if (!qEl || !statusEl || !tabBar || !resultsEl || !detailEl || !listHeading) return;
    bind();
    bindGraph();
    const articlesReady = loadArticleIndex();
    try {
      const graph = await loadGraph();
      await articlesReady;
      build(graph);
      render();
      updateChrome();
    } catch (error) {
      showLoadFailure();
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
