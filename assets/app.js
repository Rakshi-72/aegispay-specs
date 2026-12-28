// Shared UI helpers, navigation header, SVG node binder, and page renderers.
(function () {
  const C = window.AEGISPAY_CATALOG;

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.entries(attrs).forEach(([k, v]) => {
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k === "html") node.innerHTML = v;
        else node.setAttribute(k, v);
      });
    }
    if (Array.isArray(children)) children.forEach((c) => c && node.appendChild(c));
    return node;
  }

  function renderHeader(activePage) {
    const links = [
      ["index.html", "Architecture"],
      ["uml.html", "UML Diagrams"],
      ["apis.html", "REST & gRPC APIs"],
      ["kafka.html", "Kafka & Avro"],
      ["mongodb.html", "MongoDB"],
      ["platform.html", "SDK, Deploy & ADRs"]
    ];
    const header = el("header", { class: "topbar" }, [
      el("div", { class: "topbar-inner" }, [
        el("a", { href: "index.html", class: "brand" }, [
          el("span", { class: "brand-dot", text: "A" }),
          el("span", { text: "AegisPay Specs Portal" })
        ]),
        el("nav", { class: "nav", "aria-label": "Primary" }, links.map(([href, label]) =>
          el("a", { href, class: activePage === href ? "active" : "", text: label })
        ))
      ])
    ]);
    document.body.prepend(header);
  }

  function renderFooter() {
    const footer = el("footer", { class: "footer" }, [
      el("span", {
        text: `AegisPay ${C.meta.version} · Last updated ${C.meta.lastUpdated} · Single source of truth: data/catalog.js (update on every code/infra change)`
      })
    ]);
    const container = document.querySelector(".container");
    if (container) container.appendChild(footer);
  }

  function bindArchSvg() {
    const tooltip = document.getElementById("svg-tooltip");
    document.querySelectorAll(".arch-node[data-component]").forEach((node) => {
      const id = node.getAttribute("data-component");
      const comp = C.components[id];
      if (!comp) return;

      const openDetail = () => {
        window.open("component.html?id=" + encodeURIComponent(id), "_blank", "noopener");
      };

      node.addEventListener("click", openDetail);
      node.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openDetail();
        }
      });

      if (tooltip) {
        node.addEventListener("mouseenter", () => {
          tooltip.innerHTML =
            `<strong>${escapeHtml(comp.name)} (${escapeHtml(comp.badge)})</strong>` +
            `<span>${formatInline(comp.summary)}</span>` +
            `<span class="hint">Click to open in-depth spec in new window ↗</span>`;
          tooltip.style.display = "block";
        });
        node.addEventListener("mousemove", (e) => {
          const left = Math.min(window.innerWidth - 320, e.clientX + 16);
          const top = Math.min(window.innerHeight - 140, e.clientY + 16);
          tooltip.style.left = Math.max(12, left) + "px";
          tooltip.style.top = Math.max(12, top) + "px";
        });
        node.addEventListener("mouseleave", () => {
          tooltip.style.display = "none";
        });
      }
    });
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function formatInline(str) {
    return escapeHtml(str).replace(/`([^`]+)`/g, "<code>$1</code>");
  }

  function renderComponentCards(targetId) {
    const host = document.getElementById(targetId);
    if (!host) return;
    Object.values(C.components).forEach((comp, i) => {
      const num = String(i + 1).padStart(2, "0");
      host.appendChild(el("li", null, [
        el("a", {
          href: "component.html?id=" + encodeURIComponent(comp.id),
          target: "_blank",
          rel: "noopener"
        }, [
          el("span", { class: "idx-num", text: num }),
          el("span", null, [
            el("span", { class: "idx-title", text: comp.name }),
            el("span", { class: "idx-sub", text: (comp.ports || []).join(" · ") || comp.short })
          ]),
          el("span", { class: "badge " + comp.badgeClass, text: comp.badge })
        ])
      ]));
    });
  }

  function renderComponentDetail() {
    const root = document.getElementById("component-root");
    if (!root) return;
    const id = new URLSearchParams(window.location.search).get("id") || "payment-svc";
    const comp = C.components[id];
    if (!comp) {
      root.innerHTML = `<div class="section"><h2>Component not found</h2><p class="muted">Unknown id: <code>${escapeHtml(id)}</code></p><a class="btn-back" href="index.html">← Back to Architecture</a></div>`;
      return;
    }
    document.title = `${comp.name} — AegisPay Specs`;

    const inboundHtml = comp.inbound.length
      ? comp.inbound.map((x) => `<li><a href="component.html?id=${encodeURIComponent(x.from)}"><strong>${escapeHtml(C.components[x.from]?.name || x.from)}</strong></a> — ${formatInline(x.via)}</li>`).join("")
      : `<li class="muted">None (entry point)</li>`;
    const outboundHtml = comp.outbound.length
      ? comp.outbound.map((x) => `<li><a href="component.html?id=${encodeURIComponent(x.target)}"><strong>${escapeHtml(C.components[x.target]?.name || x.target)}</strong></a> — ${formatInline(x.via)}</li>`).join("")
      : `<li class="muted">None (terminal node)</li>`;

    const endpointsBlock = buildEndpointsBlock(comp);

    const kafkaBlock = (comp.kafka.produces.length || comp.kafka.consumes.length)
      ? `<div class="section"><h2>Kafka Usage</h2><div class="grid-2">
          <div><h3>Produces</h3><ul class="clean">${comp.kafka.produces.length ? comp.kafka.produces.map((t) => renderKafkaTopicItem(t, comp.id)).join("") : '<li class="muted">None</li>'}</ul></div>
          <div><h3>Consumes</h3><ul class="clean">${comp.kafka.consumes.length ? comp.kafka.consumes.map((t) => renderKafkaTopicItem(t, comp.id)).join("") : '<li class="muted">None</li>'}</ul></div>
         </div></div>`
      : `<div class="section"><h2>Kafka Usage</h2><p class="muted">No Kafka dependency (keeps architectural boundary strictly isolated).</p></div>`;

    const storageBlock = comp.storage.length
      ? `<div class="section"><h2>Persistence & State</h2><ul class="clean">${comp.storage.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join("")}</ul></div>`
      : "";

    root.innerHTML = `
      <div style="margin-bottom:14px"><a class="btn-back" href="index.html">← Architecture Homepage</a></div>
      <div class="hero">
        <div class="meta-strip" style="margin-top:0;margin-bottom:10px">
          <span class="badge ${comp.badgeClass}">${escapeHtml(comp.badge)}</span>
          <span class="badge b-obs">${escapeHtml(comp.category)}</span>
          ${comp.tests ? `<span class="badge b-data">${escapeHtml(comp.tests)}</span>` : ""}
        </div>
        <h1>${escapeHtml(comp.name)}</h1>
        <p>${formatInline(comp.summary)}</p>
      </div>

      <div class="section">
        <h2>Mini Connection Graph (SVG)</h2>
        ${buildMiniSvg(comp)}
      </div>

      <div class="grid-2">
        <div class="section">
          <h2>Component Facts</h2>
          <dl class="kv">
            <dt>Repository / Source</dt><dd><code>${escapeHtml(comp.repo)}</code></dd>
            <dt>Ports</dt><dd>${comp.ports.map((p) => `<code>${escapeHtml(p)}</code>`).join(" ") || "—"}</dd>
            <dt>Protocols</dt><dd>${formatInline(comp.protocols.join(", "))}</dd>
          </dl>
          <h3>Core Responsibilities</h3>
          <ul class="clean">${comp.responsibilities.map((r) => `<li>${formatInline(r)}</li>`).join("")}</ul>
        </div>
        <div class="section">
          <h2>Connections & Dependencies</h2>
          <h3>Inbound</h3><ul class="clean">${inboundHtml}</ul>
          <h3>Outbound</h3><ul class="clean">${outboundHtml}</ul>
          <h3>Security & Invariants</h3>
          <ul class="clean">${comp.security.map((s) => `<li>${formatInline(s)}</li>`).join("")}</ul>
        </div>
      </div>

      ${endpointsBlock}
      ${kafkaBlock}
      ${storageBlock}

      <div class="section">
        <h2>Key Configuration Properties</h2>
        <ul class="clean">${comp.configKeys.map((k) => `<li><code>${escapeHtml(k)}</code></li>`).join("")}</ul>
      </div>
    `;
  }

  function svgMiniNode(comp, x, y, w, h, opts) {
    const label = escapeHtml(comp.short || comp.name);
    const sub = escapeHtml(comp.badge || "");
    const cx = x + w / 2;
    const cy = y + h / 2;
    const sw = opts?.focus ? 2.1 : 1.4;
    const id = comp.id || "";

    if (id === "kafka") {
      const r = h / 2;
      return `<g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="#fdecec" stroke="#c62828" stroke-width="${sw}"/>
        <ellipse cx="${x + w - 7}" cy="${cy}" rx="7" ry="${r}" fill="#f7cfcf" stroke="#c62828" stroke-width="1.2"/>
        <text x="${x + (w - 7) / 2}" y="${cy - 3}" text-anchor="middle" fill="#7f1d1d" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${x + (w - 7) / 2}" y="${cy + 13}" text-anchor="middle" fill="#b91c1c" font-family="Consolas, monospace" font-size="9.5" font-weight="700">${sub}</text>
      </g>`;
    }
    if (id.startsWith("mongo-")) {
      const ry = 8;
      return `<g>
        <path d="M${x},${y + ry} L${x},${y + h - ry} A${w / 2},${ry} 0 0 0 ${x + w},${y + h - ry} L${x + w},${y + ry} Z" fill="#e6f4ec" stroke="#157347" stroke-width="${sw}"/>
        <ellipse cx="${cx}" cy="${y + ry}" rx="${w / 2}" ry="${ry}" fill="#c8e6d5" stroke="#157347" stroke-width="${sw}"/>
        <text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="#0b3d2d" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${cx}" y="${cy + 18}" text-anchor="middle" fill="#157347" font-family="Consolas, monospace" font-size="9">${sub}</text>
      </g>`;
    }
    if (id === "redis") {
      return `<g>
        <rect x="${x + 8}" y="${y}" width="${w - 8}" height="${h - 10}" rx="3" fill="#cfeaf0" stroke="#0e7490" stroke-width="1.2"/>
        <rect x="${x + 4}" y="${y + 5}" width="${w - 8}" height="${h - 10}" rx="3" fill="#dceff4" stroke="#0e7490" stroke-width="1.2"/>
        <rect x="${x}" y="${y + 10}" width="${w - 8}" height="${h - 10}" rx="3" fill="#e6f5f8" stroke="#0e7490" stroke-width="${sw}"/>
        <text x="${x + (w - 8) / 2}" y="${cy + 4}" text-anchor="middle" fill="#0c4a6e" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${x + (w - 8) / 2}" y="${cy + 18}" text-anchor="middle" fill="#0e7490" font-family="Consolas, monospace" font-size="9">${sub}</text>
      </g>`;
    }
    if (id === "envoy") {
      const cut = 15;
      return `<g>
        <polygon points="${x + cut},${y} ${x + w - cut},${y} ${x + w},${cy} ${x + w - cut},${y + h} ${x + cut},${y + h} ${x},${cy}" fill="#fef3e2" stroke="#b45309" stroke-width="${sw}"/>
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" fill="#14181f" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="#b45309" font-family="Consolas, monospace" font-size="9.5" font-weight="700">${sub}</text>
      </g>`;
    }
    if (id === "keycloak") {
      return `<g>
        <path d="M${cx},${y} L${x + w - 8},${y + 6} L${x + w - 8},${y + h * 0.56} Q${x + w - 8},${y + h * 0.88} ${cx},${y + h} Q${x + 8},${y + h * 0.88} ${x + 8},${y + h * 0.56} L${x + 8},${y + 6} Z" fill="#f1f5f9" stroke="#334155" stroke-width="${sw}"/>
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" fill="#14181f" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${cx}" y="${cy + 13}" text-anchor="middle" fill="#334155" font-family="Consolas, monospace" font-size="9.5" font-weight="700">${sub}</text>
      </g>`;
    }
    if (id === "otel") {
      const c = 13;
      return `<g>
        <polygon points="${x + c},${y} ${x + w - c},${y} ${x + w},${y + c} ${x + w},${y + h - c} ${x + w - c},${y + h} ${x + c},${y + h} ${x},${y + h - c} ${x},${y + c}" fill="#eef1f4" stroke="#334155" stroke-width="${sw}"/>
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" fill="#14181f" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="#475569" font-family="Consolas, monospace" font-size="9.5" font-weight="700">${sub}</text>
      </g>`;
    }
    if (id === "webhook-sink") {
      return `<g>
        <path d="M${x + w * 0.19},${y + h * 0.86} C${x + w * 0.02},${y + h * 0.86} ${x + w * 0.02},${y + h * 0.44} ${x + w * 0.22},${y + h * 0.42} C${x + w * 0.25},${y + h * 0.08} ${x + w * 0.62},${y + h * 0.04} ${x + w * 0.71},${y + h * 0.30} C${x + w * 0.96},${y + h * 0.28} ${x + w * 0.99},${y + h * 0.86} ${x + w * 0.82},${y + h * 0.86} Z" fill="#f8fafc" stroke="#475569" stroke-width="${sw}"/>
        <text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="#14181f" font-family="Segoe UI, sans-serif" font-size="11" font-weight="700">${label}</text>
        <text x="${cx}" y="${cy + 17}" text-anchor="middle" fill="#475569" font-family="Consolas, monospace" font-size="9">${sub}</text>
      </g>`;
    }
    if (id === "client") {
      return `<g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="#ffffff" stroke="#14181f" stroke-width="${sw}" stroke-dasharray="4 3"/>
        <circle cx="${x + 26}" cy="${cy - 8}" r="5" fill="#fff" stroke="#14181f" stroke-width="1.4"/>
        <path d="M${x + 26},${cy - 3} L${x + 26},${cy + 8} M${x + 19},${cy + 1} L${x + 33},${cy + 1} M${x + 26},${cy + 8} L${x + 20},${cy + 15} M${x + 26},${cy + 8} L${x + 32},${cy + 15}" stroke="#14181f" stroke-width="1.4" fill="none"/>
        <text x="${cx + 12}" y="${cy - 2}" text-anchor="middle" fill="#14181f" font-family="Segoe UI, sans-serif" font-size="11.5" font-weight="700">${label}</text>
        <text x="${cx + 12}" y="${cy + 13}" text-anchor="middle" fill="#434a54" font-family="Consolas, monospace" font-size="9">${sub}</text>
      </g>`;
    }
    // UML Component box for microservices (EDSA / SOA / EDA)
    const palette = id === "risk-svc"
      ? ["#f1edf9", "#5b21b6"]
      : id === "notification-svc"
      ? ["#faf1e6", "#9a4a0a"]
      : ["#e8eff6", "#0f4c81"];
    return `<g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" fill="${palette[0]}" stroke="${palette[1]}" stroke-width="${sw}"/>
      <rect x="${x - 7}" y="${y + 8}" width="14" height="9" fill="${palette[0]}" stroke="${palette[1]}" stroke-width="1.3"/>
      <rect x="${x - 7}" y="${y + 23}" width="14" height="9" fill="${palette[0]}" stroke="${palette[1]}" stroke-width="1.3"/>
      <text x="${cx + 3}" y="${cy - 2}" text-anchor="middle" fill="#14181f" font-family="Segoe UI, sans-serif" font-size="12" font-weight="700">${label}</text>
      <text x="${cx + 3}" y="${cy + 14}" text-anchor="middle" fill="${palette[1]}" font-family="Consolas, monospace" font-size="9.5" font-weight="700">${sub}</text>
    </g>`;
  }

  function buildMiniSvg(comp) {
    const inNodes = comp.inbound.slice(0, 4);
    const outNodes = comp.outbound.slice(0, 4);
    const h = Math.max(200, Math.max(inNodes.length, outNodes.length, 1) * 76 + 44);
    const cy = h / 2;

    const parts = [
      `<svg viewBox="0 0 860 ${h}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Connection diagram for ${escapeHtml(comp.name)}">`,
      `<defs><marker id="m-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#0f4c81"/></marker><marker id="m-out" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#157347"/></marker><marker id="m-kaf" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#c62828"/></marker></defs>`,
      svgMiniNode(comp, 305, cy - 38, 250, 76, { focus: true })
    ];

    inNodes.forEach((item, idx) => {
      const y = ((idx + 1) / (inNodes.length + 1)) * h;
      const inComp = C.components[item.from] || { id: item.from, short: item.from, badge: "" };
      const isKafka = inComp.id === "kafka";
      parts.push(`<line x1="224" y1="${y}" x2="298" y2="${cy}" stroke="${isKafka ? "#c62828" : "#0f4c81"}" stroke-width="1.6" ${isKafka ? 'stroke-dasharray="5 3"' : ""} marker-end="url(#${isKafka ? "m-kaf" : "m-arr"})"/>`);
      parts.push(svgMiniNode(inComp, 24, y - 27, 200, 54));
    });

    outNodes.forEach((item, idx) => {
      const y = ((idx + 1) / (outNodes.length + 1)) * h;
      const outComp = C.components[item.target] || { id: item.target, short: item.target, badge: "" };
      const isKafka = outComp.id === "kafka";
      parts.push(`<line x1="555" y1="${cy}" x2="634" y2="${y}" stroke="${isKafka ? "#c62828" : "#157347"}" stroke-width="1.6" ${isKafka ? 'stroke-dasharray="5 3"' : ""} marker-end="url(#${isKafka ? "m-kaf" : "m-out"})"/>`);
      parts.push(svgMiniNode(outComp, 636, y - 27, 200, 54));
    });

    parts.push("</svg>");
    return `<div class="diagram-wrap">${parts.join("")}</div>`;
  }

  function bindLayerFilters() {
    const svg = document.getElementById("arch-svg");
    const buttons = document.querySelectorAll(".layer-btn[data-layer]");
    if (!svg || !buttons.length) return;
    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const layer = btn.getAttribute("data-layer");
        buttons.forEach((b) => b.classList.toggle("active", b === btn));
        if (layer === "all") {
          svg.classList.remove("layer-filtered");
          svg.querySelectorAll(".is-on").forEach((n) => n.classList.remove("is-on"));
          return;
        }
        svg.classList.add("layer-filtered");
        svg.querySelectorAll(".edge-layer").forEach((edge) => {
          const layers = (edge.getAttribute("data-layers") || "").split(/\s+/);
          edge.classList.toggle("is-on", layers.includes(layer));
        });
        svg.querySelectorAll(".arch-node").forEach((node) => {
          const layers = (node.getAttribute("data-layers") || "").split(/\s+/);
          node.classList.toggle("is-on", layers.includes(layer));
        });
      });
    });
  }

  function methodBadgeClass(method) {
    if (method === "GET") return "b-get";
    if (method === "POST") return "b-post";
    if (method === "PUT") return "b-put";
    return "b-grpc";
  }

  function umlHref(umlId, opts) {
    const params = new URLSearchParams();
    params.set("op", umlId);
    if (opts?.from) params.set("from", opts.from);
    if (opts?.api) params.set("api", opts.api);
    return `uml.html?${params.toString()}#${encodeURIComponent(umlId)}`;
  }

  function buildEndpointsBlock(comp) {
    const svcApis = C.apis.filter((a) => a.service === comp.name);
    if (svcApis.length) {
      const items = svcApis.map((a) => {
        const apiLabel = `${a.method} ${a.path}`;
        const opCode = (C.operations?.[a.umlId]?.code) || a.umlId.toUpperCase();
        const href = umlHref(a.umlId, { from: comp.id, api: apiLabel });
        return `<li>
          <a class="endpoint-row" href="${href}" title="Open ${escapeHtml(opCode)} UML diagram and step-by-step execution flow">
            <span class="ep-badges">
              <span class="badge ${methodBadgeClass(a.method)}">${escapeHtml(a.method)}</span>
              ${a.deprecated ? '<span class="badge b-dep">DEP</span>' : ""}
            </span>
            <span class="ep-main">
              <span class="ep-path">${escapeHtml(a.path)}</span>
              <span class="ep-note">${escapeHtml(a.notes)}</span>
            </span>
            <span class="ep-cta">${escapeHtml(opCode)} · UML &amp; Flow →</span>
          </a>
        </li>`;
      }).join("");
      return `<div class="section">
        <div class="section-header">
          <h2>Exposed Endpoints / RPCs</h2>
          <span class="muted">Click any endpoint to open its UML diagram &amp; step-by-step flow</span>
        </div>
        <ul class="endpoint-list">${items}</ul>
      </div>`;
    }
    if (comp.endpoints && comp.endpoints.length) {
      return `<div class="section"><h2>Exposed Endpoints / RPCs</h2><ul class="clean">${comp.endpoints.map((e) => `<li><code>${escapeHtml(e)}</code></li>`).join("")}</ul></div>`;
    }
    return "";
  }

  function renderKafkaTopicItem(entry, compId) {
    const topicName = String(entry).split(/\s+/)[0];
    const meta = C.kafkaTopics.find((t) => t.topic === topicName);
    if (meta?.umlId) {
      const opCode = (C.operations?.[meta.umlId]?.code) || meta.umlId.toUpperCase();
      const href = umlHref(meta.umlId, { from: compId, api: topicName });
      return `<li><a class="topic-link" href="${href}" title="Open ${escapeHtml(opCode)} UML diagram"><code>${escapeHtml(entry)}</code><span class="op-chip">${escapeHtml(opCode)} ↗</span></a></li>`;
    }
    return `<li><code>${escapeHtml(entry)}</code></li>`;
  }

  function renderApisPage() {
    const body = document.getElementById("apis-body");
    const q = document.getElementById("api-search");
    const svc = document.getElementById("api-service");
    if (!body) return;

    function draw() {
      const term = (q?.value || "").toLowerCase();
      const filterSvc = svc?.value || "";
      const rows = C.apis.filter((a) =>
        (!filterSvc || a.service === filterSvc) &&
        (!term || `${a.method} ${a.path} ${a.service} ${a.notes} ${a.contract}`.toLowerCase().includes(term))
      );
      body.innerHTML = rows.map((a) => {
        const cls = methodBadgeClass(a.method);
        const owner = Object.values(C.components).find((c) => c.name === a.service);
        const opCode = (C.operations?.[a.umlId]?.code) || a.umlId?.toUpperCase() || "UML";
        const umlLink = a.umlId
          ? `<br><a href="${umlHref(a.umlId, { from: owner?.id, api: `${a.method} ${a.path}` })}" style="font-family:var(--mono);font-size:0.73rem">${escapeHtml(opCode)} · UML &amp; Flow ↗</a>`
          : "";
        return `<tr>
          <td><span class="badge ${cls}">${escapeHtml(a.method)}</span>${a.deprecated ? ' <span class="badge b-dep">DEP</span>' : ""}</td>
          <td><code>${escapeHtml(a.path)}</code>${umlLink}</td>
          <td><code>${escapeHtml(a.service)}</code></td>
          <td><code>${escapeHtml(a.contract)}</code></td>
          <td>${escapeHtml(a.auth)}</td>
          <td>${escapeHtml(a.notes)}</td>
        </tr>`;
      }).join("") || `<tr><td colspan="6" class="muted">No matching endpoints.</td></tr>`;
    }
    q?.addEventListener("input", draw);
    svc?.addEventListener("change", draw);
    draw();
  }

  function renderUmlPage() {
    const ops = C.operations || {};
    const plates = [...document.querySelectorAll(".uml-plate[id]")];
    if (!plates.length) return;

    // Inject structured "What It Does / How It Works" spec sheet into each UML plate
    plates.forEach((plate) => {
      const op = ops[plate.id];
      if (!op || plate.querySelector(".op-sheet")) return;
      const stepsHtml = op.steps.map((s, i) => `<li>
        <span class="op-step-num">${String(i + 1).padStart(2, "0")}</span>
        <span><strong>${escapeHtml(s.label)}:</strong> ${formatInline(s.detail)}</span>
      </li>`).join("");
      const inputsHtml = op.inputs.map((inp) => `<li><code>${escapeHtml(inp.name)}</code> — ${formatInline(inp.rule)}</li>`).join("");
      const outputsHtml = op.outputs.map((out) => `<li><span class="badge ${escapeHtml(out.cls)}">${escapeHtml(out.code)}</span><span>${formatInline(out.desc)}</span></li>`).join("");
      const compLink = op.componentId && C.components[op.componentId]
        ? `<a href="component.html?id=${encodeURIComponent(op.componentId)}">← ${escapeHtml(C.components[op.componentId].name)}</a>`
        : `<span>Cross-service pure Java 25 domain</span>`;

      const sourceHtml = op.source.split("·").map((s) => s.trim()).filter(Boolean).map((s) => `<code>${escapeHtml(s)}</code>`).join("");
      const sheet = el("div", {
        class: "op-sheet",
        html: `
          <div class="op-sheet-top">
            <div class="op-cell">
              <div class="op-label">What It Does</div>
              <p class="op-summary">${formatInline(op.summary)}</p>
            </div>
            <div class="op-cell">
              <div class="op-label">Key Invariant</div>
              <p class="op-invariant">${formatInline(op.invariant)}</p>
              <div class="op-source"><strong>Source:</strong>${sourceHtml}</div>
            </div>
          </div>
          <div class="op-steps-block">
            <div class="op-label">How It Works (Step-by-Step)</div>
            <ol class="op-steps">${stepsHtml}</ol>
          </div>
          <div class="op-io">
            <div class="op-cell">
              <div class="op-label">Inputs, Headers &amp; Guards</div>
              <ul class="op-kv-list">${inputsHtml}</ul>
            </div>
            <div class="op-cell">
              <div class="op-label">Responses, Errors &amp; Events</div>
              <ul class="op-outputs">${outputsHtml}</ul>
            </div>
          </div>
          <div class="op-sheet-foot">
            <span><strong>Service:</strong> ${escapeHtml(op.service)}</span>
            ${compLink}
          </div>
        `
      });
      plate.appendChild(sheet);
    });

    const params = new URLSearchParams(window.location.search);
    const paramOp = params.get("op");
    const fromId = params.get("from");
    const apiLabel = params.get("api");
    const platesWrap = plates[0].parentElement;
    let activeOp = paramOp && ops[paramOp] ? paramOp : (window.location.hash.replace("#", "") || "");
    let singleFocus = Boolean(paramOp && ops[paramOp]);

    const focusBar = el("div", { class: "uml-focus-bar", id: "uml-focus-bar" });
    focusBar.style.display = "none";
    platesWrap.prepend(focusBar);

    const tocLinks = [...document.querySelectorAll(".uml-toc a[href^='#op-']")];

    function syncFocusUI(shouldScroll) {
      document.body.classList.toggle("uml-single-focus", singleFocus && Boolean(activeOp && ops[activeOp]));
      plates.forEach((p) => p.classList.toggle("is-focused", p.id === activeOp));
      tocLinks.forEach((a) => a.classList.toggle("is-active", a.getAttribute("href") === "#" + activeOp));

      const op = activeOp ? ops[activeOp] : null;
      if (op && (singleFocus || apiLabel || fromId)) {
        const backComp = fromId && C.components[fromId] ? C.components[fromId] : (op.componentId ? C.components[op.componentId] : null);
        const targetLabel = apiLabel && paramOp === activeOp ? apiLabel : `${op.code} — ${op.title}`;
        focusBar.innerHTML = `
          <div class="focus-meta">
            <span class="badge b-edsa">${escapeHtml(op.code)}</span>
            <span>Viewing UML &amp; execution flow for <code>${escapeHtml(targetLabel)}</code></span>
          </div>
          <div class="focus-actions">
            ${backComp ? `<a class="btn-back" href="component.html?id=${encodeURIComponent(backComp.id)}">← Back to ${escapeHtml(backComp.short)}</a>` : ""}
            <button type="button" class="btn-toggle" id="uml-mode-toggle">${singleFocus ? `Show all ${plates.length} diagrams` : "Focus this diagram only"}</button>
          </div>
        `;
        focusBar.style.display = "flex";
        document.getElementById("uml-mode-toggle")?.addEventListener("click", () => {
          singleFocus = !singleFocus;
          syncFocusUI(true);
        });
      } else {
        focusBar.style.display = "none";
      }

      if (shouldScroll && activeOp) {
        const target = document.getElementById(activeOp);
        if (target) {
          if (singleFocus) window.scrollTo({ top: 0, behavior: "auto" });
          else target.scrollIntoView({ behavior: "auto", block: "start" });
        }
      }
    }

    tocLinks.forEach((a) => {
      a.addEventListener("click", (e) => {
        const nextId = a.getAttribute("href").slice(1);
        if (!ops[nextId]) return;
        if (singleFocus) {
          e.preventDefault();
          activeOp = nextId;
          history.replaceState(null, "", `?op=${encodeURIComponent(nextId)}#${encodeURIComponent(nextId)}`);
          syncFocusUI(true);
        } else {
          activeOp = nextId;
          syncFocusUI(false);
        }
      });
    });

    window.addEventListener("hashchange", () => {
      const h = window.location.hash.replace("#", "");
      if (ops[h]) {
        activeOp = h;
        syncFocusUI(true);
      }
    });

    syncFocusUI(Boolean(activeOp && ops[activeOp]));
  }

  function renderKafkaPage() {
    const topics = document.getElementById("kafka-topics-body");
    const schemas = document.getElementById("avro-schemas-body");
    if (topics) {
      topics.innerHTML = C.kafkaTopics.map((t) => `<tr>
        <td><code>${escapeHtml(t.topic)}</code></td>
        <td>${escapeHtml(t.producer)}</td>
        <td>${escapeHtml(t.consumers)}</td>
        <td><code>${escapeHtml(t.key)}</code></td>
        <td><code>${escapeHtml(t.schema)}</code></td>
        <td>${escapeHtml(t.notes)}</td>
      </tr>`).join("");
    }
    if (schemas) {
      schemas.innerHTML = C.avroSchemas.map((s) => `<tr>
        <td><strong>${escapeHtml(s.name)}</strong><br><span class="muted"><code>${escapeHtml(s.pkg)}</code></span></td>
        <td><code>${escapeHtml(s.file)}</code></td>
        <td>${escapeHtml(s.fields)}</td>
      </tr>`).join("");
    }
  }

  function renderMongoPage() {
    const host = document.getElementById("mongo-dbs");
    if (!host) return;
    host.innerHTML = C.databases.map((db) => `
      <div class="section">
        <div class="section-header">
          <h2><code>${escapeHtml(db.db)}</code></h2>
          <span class="badge b-data">${escapeHtml(db.service)}</span>
        </div>
        <p class="muted"><strong>Transaction posture:</strong> ${escapeHtml(db.tx)}</p>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Collection</th><th>Indexes</th><th>TTL</th><th>Validation / Guard</th><th>Purpose</th></tr></thead>
            <tbody>${db.collections.map((c) => `<tr>
              <td><code>${escapeHtml(c.name)}</code></td>
              <td><code>${escapeHtml(c.indexes)}</code></td>
              <td>${escapeHtml(c.ttl)}</td>
              <td>${escapeHtml(c.validation)}</td>
              <td>${escapeHtml(c.notes)}</td>
            </tr>`).join("")}</tbody>
          </table>
        </div>
      </div>
    `).join("");
  }

  function renderPlatformPage() {
    const sdk = document.getElementById("sdk-body");
    const repos = document.getElementById("repos-body");
    const adrs = document.getElementById("adrs-list");
    if (sdk) {
      sdk.innerHTML = C.sdkModules.map((m) => `<tr>
        <td><code>${escapeHtml(m.name)}</code></td>
        <td><span class="badge b-data">${escapeHtml(m.tests)}</span></td>
        <td>${escapeHtml(m.desc)}</td>
      </tr>`).join("");
    }
    if (repos) {
      repos.innerHTML = C.repos.map((r) => `<tr>
        <td><code>${escapeHtml(r.name)}</code></td>
        <td><code>${escapeHtml(r.branch)}</code></td>
        <td>${escapeHtml(r.role)}</td>
      </tr>`).join("");
    }
    if (adrs) {
      adrs.innerHTML = C.adrs.map((a) => `<li>${escapeHtml(a)}</li>`).join("");
    }
  }

  window.AegisSpecs = {
    renderHeader,
    renderFooter,
    bindArchSvg,
    bindLayerFilters,
    renderComponentCards,
    renderComponentDetail,
    renderApisPage,
    renderUmlPage,
    renderKafkaPage,
    renderMongoPage,
    renderPlatformPage
  };
})();
