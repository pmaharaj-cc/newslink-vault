/* Search and browse for the public news graph. */
(function () {
  "use strict";

  // Site API first, then the vault file from either common static root.
  const SOURCES = ["/api/graph", "../data/entities.json", "./data/entities.json"];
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

  const qEl = document.getElementById("q");
  const statusEl = document.getElementById("status");
  const tabBar = document.getElementById("types");
  const resultsEl = document.getElementById("results");
  const detailEl = document.getElementById("detail");
  const listHeading = document.getElementById("list-heading");

  const api = {
    entities: [],
    selected: null,
    select: function (type, name) {
      return selectEntity(type, name);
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

  function fold(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  function isPlaceholder(name) {
    return /^(unknown|anonymous)$/i.test(String(name || "").trim());
  }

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
    let lastError = null;
    for (let i = 0; i < SOURCES.length; i++) {
      try {
        const res = await fetch(SOURCES[i], fetchOptions());
        if (!res.ok) throw new Error("HTTP " + res.status);
        const graph = unwrap(await res.json());
        if (!graph) throw new Error("Unrecognized graph");
        return graph;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("No data");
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
    const next = [];
    TYPE_DEFS.forEach(function (def) {
      const bucket = graph[def.schema];
      if (!bucket || typeof bucket !== "object") return;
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
          haystack: fold(name + " " + shown + " " + def.label)
        });
      });
    });

    const byArticle = new Map();
    next.forEach(function (ent, index) {
      ent.articles.forEach(function (path) {
        let group = byArticle.get(path);
        if (!group) {
          group = [];
          byArticle.set(path, group);
        }
        group.push(index);
      });
    });

    // connectionCount: distinct other entities that share at least one article.
    next.forEach(function (ent, index) {
      const seen = new Set();
      ent.articles.forEach(function (path) {
        const group = byArticle.get(path);
        if (!group) return;
        for (let i = 0; i < group.length; i++) {
          if (group[i] !== index) seen.add(group[i]);
        }
      });
      ent.connectionCount = seen.size;
    });

    next.sort(function (a, b) {
      return b.connectionCount - a.connectionCount || b.articleCount - a.articleCount || a.name.localeCompare(b.name);
    });

    entities = next;
    byKey = new Map();
    entities.forEach(function (ent) {
      byKey.set(fold(ent.type) + "\n" + fold(ent.name), ent);
      byKey.set(fold(ent.schemaType) + "\n" + fold(ent.name), ent);
    });

    const articlePaths = new Set();
    entities.forEach(function (ent) {
      ent.articles.forEach(function (path) { articlePaths.add(path); });
    });
    graphStats = { entities: entities.length, articles: articlePaths.size };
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

  function describe(view) {
    if (view.mode === "top") {
      const noun = activeType === "All" ? "entries" : activeType.toLowerCase();
      listHeading.textContent = "Most connected";
      setStatus(
        count(graphStats.entities, "entity", "entities") +
        " across " + count(graphStats.articles, "article", "articles") +
        ". Showing " + view.items.length + " most connected " + noun + "."
      );
      return;
    }
    listHeading.textContent = "Search results";
    const scope = activeType === "All" ? "" : " in " + activeType;
    if (!view.total) {
      setStatus("No matches" + scope + ".");
      return;
    }
    if (view.total > view.items.length) {
      setStatus("Showing " + view.items.length + " of " + view.total + " matches" + scope + ".");
      return;
    }
    setStatus(count(view.total, "match", "matches") + scope + ".");
  }

  function markSelection() {
    const buttons = resultsEl.querySelectorAll("button");
    const key = current ? current.schemaType + "\n" + current.name : "";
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

  function renderDetail(ent) {
    clear(detailEl);
    const head = el("div", "detail-head");
    head.appendChild(el("h2", null, ent.shown));
    const meta = el("p", "detail-meta");
    const badge = el("span", "badge", ent.type);
    badge.setAttribute("data-type", ent.type);
    meta.appendChild(badge);
    meta.appendChild(document.createTextNode(
      count(ent.articleCount, "article", "articles") + " · " +
      count(ent.connectionCount, "connection", "connections")
    ));
    head.appendChild(meta);
    detailEl.appendChild(head);

    if (ent.schemaType === "People" || ent.roles.length) {
      detailEl.appendChild(sectionList("Roles", ent.roles, "chips", function (role) {
        return el("li", null, role);
      }, "None recorded"));
    }
    if (ent.schemaType === "People" || ent.statusEntries.length) {
      detailEl.appendChild(sectionList("Statuses", ent.statusEntries, "statuses", function (status) {
        const item = el("li", "status-item");
        item.appendChild(el("span", "status-label", status.label));
        if (status.meta) item.appendChild(el("span", "status-meta", status.meta));
        return item;
      }, "None recorded"));
    }

    const block = el("section");
    block.appendChild(el("h3", null, "Articles"));
    if (!ent.articleViews.length) {
      block.appendChild(el("p", "none", "None recorded"));
    } else {
      const list = el("ul", "articles");
      const frag = document.createDocumentFragment();
      ent.articleViews.forEach(function (article) {
        const item = el("li", "article");
        const time = el("time", null, article.dateLabel || "Undated");
        if (article.date) time.setAttribute("datetime", article.date);
        item.appendChild(time);
        item.appendChild(el("span", null, article.headline));
        frag.appendChild(item);
      });
      list.appendChild(frag);
      block.appendChild(list);
    }
    detailEl.appendChild(block);
  }

  function render() {
    if (!ready) return;
    const view = visibleEntities();
    describe(view);
    clear(resultsEl);
    if (!view.items.length) {
      const empty = view.mode === "search" ? "No names match that search." : "No entries in this type.";
      resultsEl.appendChild(el("li", "empty", empty));
      return;
    }
    const frag = document.createDocumentFragment();
    view.items.forEach(function (ent) {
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
      if (current && current.schemaType === ent.schemaType && current.name === ent.name) {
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

  function selectEntity(type, name) {
    if (!ready) {
      pendingSelect = [type, name];
      return null;
    }
    const label = canonicalType(type);
    const ent = byKey.get(fold(label || type) + "\n" + fold(name));
    if (!ent) return null;
    current = ent;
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
    if (window.matchMedia && window.matchMedia("(max-width: 800px)").matches && detailEl.scrollIntoView) {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      detailEl.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    }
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
    setStatus("The news graph could not be loaded. Open this page from the site, or serve the repository so the data file can be read.");
    clear(resultsEl);
    resultsEl.appendChild(el("li", "empty", "Nothing to browse yet. The list of connected names will show up here once the graph loads."));
    clear(detailEl);
    detailEl.appendChild(el("p", "placeholder", "Select a result to see roles, statuses, and the articles behind the connection."));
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
      if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      ev.preventDefault();
      qEl.focus();
    });
  }

  async function init() {
    if (!qEl || !statusEl || !tabBar || !resultsEl || !detailEl || !listHeading) return;
    bind();
    try {
      build(await loadGraph());
      render();
    } catch (error) {
      showLoadFailure();
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
