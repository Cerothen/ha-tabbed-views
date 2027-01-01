/*
 * Tabbed Views for Home Assistant                             v27.01.010755
 * https://github.com/Cerothen/ha-tabbed-views
 *
 * Copyright 2026 Cerothen
 * SPDX-License-Identifier: Apache-2.0
 *
 * A dashboard view type that shows other views of the same dashboard as sub tabs.
 * Each sub tab is a normal (hidden) Home Assistant view, drawn and edited by
 * Home Assistant's own view element.
 *
 * Design rules
 *  - Plain JavaScript, no libraries and no build step.
 *  - Cards are never stored in here. Remove this file and every view still works.
 *  - Every use of a Home Assistant internal is checked first and has a fallback:
 *      native view  ->  basic read-only renderer  ->  plain links to the views
 *      ha-form      ->  plain HTML inputs
 *      condition editor / YAML editor  ->  JSON text box
 *      drag to reorder  ->  move buttons in the tab settings
 *
 * Recovery: add ?subtabs=basic, ?subtabs=links or ?subtabs=plain (plain settings
 * forms) to the address to force a fallback.
 */
(() => {
  "use strict";
  const VERSION = "27.01.010755";
  const TAG = "subtabs-view";
  const TYPE = "custom:" + TAG;
  const SETUP_TAG = "tabbed-views-setup";
  if (customElements.get(TAG)) return;

  /* ------------------------------------------------------------ helpers */

  const log = (...a) => console.warn("[subtabs-view]", ...a);
  const attempt = (fn, fallback) => {
    try { return fn(); } catch (e) { log(e); return fallback; }
  };
  const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const isTemplate = (v) => typeof v === "string" && /\{\{|\{%/.test(v);
  const isSubtabs = (v) => v && v.type === TYPE;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Small DOM builder. on* = listeners, _name = property, the rest = attributes. */
  const h = (tag, props, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k.startsWith("_")) el[k.slice(1)] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    el.append(...kids.flat().filter((x) => x != null && x !== false));
    return el;
  };

  const THEME_COLORS = new Set(("primary accent red pink purple deep-purple indigo blue light-blue cyan teal " +
    "green light-green lime yellow amber orange deep-orange brown light-grey grey dark-grey blue-grey black white " +
    "disabled primary-text secondary-text primary-background secondary-background card-background divider").split(" "));
  const cssColor = (c) => {
    if (!c || c === "none" || typeof c !== "string") return undefined;
    return THEME_COLORS.has(c) ? `var(--${c}-color)` : c;
  };
  const cssSize = (v) => (v == null || v === "" ? undefined : /^\d+(\.\d+)?$/.test(String(v)) ? `${v}px` : String(v));

  const fire = (node, type, detail) =>
    node.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true, detail }));

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return undefined; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (_) { return false; } },
  };
  /** Last open tab per view. Survives the view being rebuilt while editing. */
  const session = new Map();
  /** Home Assistant drops the #tab from the address when it opens in edit mode, so read the address the page was opened with. */
  let bootTab = (() => {
    try {
      const u = new URL(performance.getEntriesByType("navigation")[0].name);
      return { at: u.pathname, tab: u.hash.slice(1) };
    } catch (_) { return { at: location.pathname, tab: location.hash.slice(1) }; }
  })();

  /** ?subtabs=… switch. Home Assistant may drop it in edit mode, so the opening address counts too. */
  const openedWith = (() => { try { return new URL(performance.getEntriesByType("navigation")[0].name).searchParams.get("subtabs"); } catch (_) { return null; } })();
  const switchMode = () => new URLSearchParams(location.search).get("subtabs") || openedWith;
  /** Is this Home Assistant editor element available? */
  const usable = (tag) => switchMode() !== "plain" && !!customElements.get(tag);

  const dashboardKey = () => location.pathname.split("/")[1] || "lovelace";

  const waitFor = async (tag, ms = 4000) => {
    if (customElements.get(tag)) return true;
    return Promise.race([customElements.whenDefined(tag).then(() => true), sleep(ms).then(() => false)]);
  };

  /** Ask Home Assistant to load its form and condition editors. */
  let editorsLoading;
  const loadEditors = () => (editorsLoading ||= (async () => {
    try {
      if (!window.loadCardHelpers) return;
      const helpers = await window.loadCardHelpers();
      for (const cfg of [{ type: "conditional", conditions: [], card: { type: "markdown", content: "-" } },
        { type: "tile", entity: "sun.sun" }]) {
        const el = helpers.createCardElement(cfg);
        for (let i = 0; i < 20 && !el.constructor.getConfigElement; i++) await sleep(50);
        const cls = customElements.get(`hui-${cfg.type}-card`) || el.constructor;
        if (cls && cls.getConfigElement) await cls.getConfigElement();
      }
    } catch (e) { log("editor preload", e); }
  })());

  /* --------------------------------------------- templates and conditions */

  /**
   * Live values from the server (templates and server-side conditions).
   * One subscription per distinct request, dropped when no longer used.
   */
  class Live {
    constructor(onChange) { this.items = new Map(); this.onChange = onChange; }
    begin() { this.seen = new Set(); }
    end() { for (const k of [...this.items.keys()]) if (!this.seen.has(k)) this._drop(k); }
    _drop(k) {
      const it = this.items.get(k); this.items.delete(k);
      if (it) { it.dead = true; if (it.unsub) attempt(() => Promise.resolve(it.unsub()).catch(() => {})); }
    }
    clear() { for (const k of [...this.items.keys()]) this._drop(k); }
    _use(key, hass, msg, pick) {
      this.seen && this.seen.add(key);
      let it = this.items.get(key);
      if (!it) {
        it = { value: undefined, error: undefined };
        this.items.set(key, it);
        const fail = (e) => { if (it.dead) return; it.error = (e && e.message) || String(e); this.onChange(); };
        try {
          hass.connection.subscribeMessage((m) => {
            if (it.dead) return;
            const err = m.error && (m.error.message || m.error);
            const before = it.value, beforeErr = it.error;
            if (err) it.error = String(err); else { it.error = undefined; it.value = pick(m); }
            if (before !== it.value || beforeErr !== it.error) this.onChange();
          }, msg).then((u) => { if (it.dead) attempt(() => u()); else it.unsub = u; }, fail);
        } catch (e) { setTimeout(() => fail(e)); }
      }
      return it;
    }
    template(hass, text, variables) {
      return this._use("t:" + text + JSON.stringify(variables), hass,
        { type: "render_template", template: text, variables, report_errors: true }, (m) => m.result);
    }
    condition(hass, cond) {
      return this._use("c:" + JSON.stringify(cond), hass, { type: "subscribe_condition", condition: cond }, (m) => m.result);
    }
  }

  const truthy = (v) => !(v == null || v === false || v === 0 ||
    ["", "false", "off", "no", "0", "none", "unavailable", "unknown"].includes(String(v).trim().toLowerCase()));

  const stateValue = (hass, v) => (typeof v === "string" && hass.states[v] ? hass.states[v].state : v);

  const zonedNow = (hass) => {
    const opt = { weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };
    if (hass.locale && hass.locale.time_zone === "server" && hass.config) opt.timeZone = hass.config.time_zone;
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", opt).formatToParts(new Date()).map((x) => [x.type, x.value]));
    return { day: p.weekday.toLowerCase().slice(0, 3), secs: +p.hour * 3600 + +p.minute * 60 + +p.second };
  };
  const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const secs = (t) => { const [a, b, c] = String(t).split(":"); return +a * 3600 + +(b || 0) * 60 + +(c || 0); };

  /**
   * Same rules as card visibility. Returns true, false, or undefined when the
   * answer isn't known yet. Anything that can't be evaluated leaves the tab visible.
   */
  const check = (c, hass, live, watch) => {
    if (!c || typeof c !== "object") return true;
    const kind = c.condition || "state";
    const many = (list) => asArray(list).map((x) => check(x, hass, live, watch));
    switch (kind) {
      case "and": { const r = many(c.conditions); return r.includes(false) ? false : r.includes(undefined) ? undefined : true; }
      case "or": {
        if (!c.conditions) return true;
        const r = many(c.conditions); return r.includes(true) ? true : r.includes(undefined) ? undefined : false;
      }
      case "not": {
        if (!c.conditions) return true;
        const r = many(c.conditions); return r.includes(false) ? true : r.includes(undefined) ? undefined : false;
      }
      case "user": return !!(c.users && hass.user && c.users.includes(hass.user.id));
      case "screen": {
        if (!c.media_query) return false;
        watch.media.add(c.media_query); return matchMedia(c.media_query).matches;
      }
      case "view_columns": return true;
      case "time": {
        watch.clock = true;
        const now = zonedNow(hass), a = c.after ? secs(c.after) : undefined, b = c.before ? secs(c.before) : undefined;
        let day = now.day, ok = true;
        if (a != null && b != null && a > b) {                     // crosses midnight
          ok = now.secs >= a || now.secs < b;
          if (now.secs < b) day = DAYS[(DAYS.indexOf(day) + 6) % 7];
        } else ok = (a == null || now.secs >= a) && (b == null || now.secs < b);
        return ok && (!c.weekdays || !c.weekdays.length || c.weekdays.includes(day));
      }
      case "location": {
        const me = Object.values(hass.states).find((s) => s.entity_id.startsWith("person.") && hass.user && s.attributes.user_id === hass.user.id);
        if (!me) return false;
        if (asArray(c.locations).includes(me.state) || (c.away === true && me.state === "not_home")) return true;
        const t = c.target; if (!t) return false;
        if (t.area_id || t.floor_id || t.label_id || t.device_id || t.exclude) return undefined;
        return asArray(t.entity_id).some((z) => {
          const name = z === "zone.home" ? "home" : hass.states[z] && hass.states[z].attributes.friendly_name;
          const inz = me.attributes.in_zones;
          return me.state === name || (c.match_mode !== "active_zone" && Array.isArray(inz) && inz.includes(z));
        });
      }
      case "state": case "numeric_state": {
        // The server understands more here ("for", several entities), so let it decide.
        if (c.for || Array.isArray(c.entity_id) || c.value_template) break;
        const id = c.entity_id || c.entity, s = id && hass.states[id];
        const val = c.attribute ? s && s.attributes[c.attribute] : s && s.state;
        if (kind === "numeric_state") {
          const n = val == null || val === "" ? NaN : Number(val);
          if (isNaN(n)) return false;
          const a = Number(stateValue(hass, c.above)), b = Number(stateValue(hass, c.below));
          return (c.above == null || isNaN(a) || n > a) && (c.below == null || isNaN(b) || n < b);
        }
        const want = c.state ?? c.state_not; if (want === undefined) return false;
        const list = asArray(want).flatMap((v) => [String(v), String(stateValue(hass, v))]);
        const hit = list.includes(val == null ? "unknown" : String(val));
        return c.state != null ? hit : !hit;
      }
    }
    const it = live.condition(hass, c);
    if (it.error && it.value === undefined && kind === "template" && c.value_template) {   // older Home Assistant
      const t = live.template(hass, c.value_template, {});
      return t.value === undefined ? undefined : truthy(t.value);
    }
    return it.value === undefined ? undefined : !!it.value;
  };

  /* ------------------------------------------------------------ dialogs */

  const DIALOG_CSS = `
    .back{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:20;display:flex;align-items:center;justify-content:center;
      font-family:var(--ha-font-family-body,Roboto,sans-serif);color:var(--primary-text-color)}
    .box{background:var(--ha-dialog-surface-background,var(--card-background-color,#fff));border-radius:var(--ha-dialog-border-radius,24px);
      width:min(560px,calc(100vw - 32px));max-height:calc(100dvh - 48px);display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,.35)}
    @media (max-width:600px){.back{align-items:flex-end}.box{width:100vw;max-height:92dvh;border-radius:24px 24px 0 0;padding-bottom:env(safe-area-inset-bottom)}}
    h2{font-size:20px;font-weight:500;margin:0;padding:20px 24px 8px}
    .body{overflow:auto;padding:8px 24px 16px;display:flex;flex-direction:column;gap:16px}
    .foot{display:flex;gap:8px;padding:12px 24px 20px;justify-content:flex-end;flex-wrap:wrap}
    button,.btn{font:inherit;font-weight:500;min-height:40px;border:0;border-radius:20px;padding:8px 16px;cursor:pointer;background:transparent;color:var(--primary-color)}
    button:hover{background:color-mix(in srgb,var(--primary-color) 10%,transparent)}
    button:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
    button.main{background:var(--primary-color);color:var(--text-primary-color,#fff)}
    button.danger{color:var(--error-color,#db4437)}
    button.soft{border:1px solid var(--divider-color)}
    button:disabled{opacity:.4;cursor:default}
    details{border:1px solid var(--divider-color);border-radius:12px;padding:0 16px}
    summary{cursor:pointer;padding:14px 0;font-weight:500}
    details[open]{padding-bottom:16px}
    .row{display:flex;gap:8px;flex-wrap:wrap}
    .note{color:var(--secondary-text-color);font-size:14px;line-height:1.45;margin:0}
    .err{color:var(--error-color,#db4437);font-size:14px;white-space:pre-wrap}
    label.f{display:flex;flex-direction:column;gap:4px;font-size:14px}
    label.f.b{flex-direction:row;align-items:center;gap:8px}
    label.f input:not([type=checkbox]),label.f select,textarea{font:inherit;padding:10px;border-radius:8px;border:1px solid var(--divider-color);
      background:var(--secondary-background-color);color:inherit;width:100%;box-sizing:border-box}
    textarea{font-family:monospace;min-height:110px}
    .plain{display:flex;flex-direction:column;gap:12px}`;

  /** HA's own form when available, plain inputs built from the same schema when not. */
  const makeForm = (hass, schema, data, labels, helpers, onChange) => {
    if (usable("ha-form")) {
      const f = document.createElement("ha-form");
      Object.assign(f, {
        hass, data, schema,
        computeLabel: (s) => labels[s.name] || s.name,
        computeHelper: (s) => helpers[s.name],
      });
      f.addEventListener("value-changed", (e) => {
        e.stopPropagation(); data = e.detail.value; f.data = data; onChange(data);
      });
      return f;
    }
    const flat = (l) => l.flatMap((s) => (s.schema ? flat(s.schema) : [s]));
    return h("div", { class: "plain" }, flat(schema).map((s) => {
      const sel = s.selector || {}, opts = sel.select && sel.select.options;
      const set = (v) => { data = { ...data, [s.name]: v === "" ? undefined : v }; onChange(data); };
      let inp;
      if (sel.boolean) inp = h("input", { type: "checkbox", _checked: !!data[s.name], onchange: (e) => set(e.target.checked) });
      else if (opts) inp = h("select", { onchange: (e) => set(e.target.value) },
        opts.map((o) => h("option", { value: o.value ?? o, selected: (data[s.name] ?? "") === (o.value ?? o) }, o.label ?? o)));
      else if (sel.object || sel.ui_action) return null;
      else inp = h("input", { type: sel.number ? "number" : "text", _value: data[s.name] ?? "",
        oninput: (e) => set(sel.number && e.target.value !== "" ? Number(e.target.value) : e.target.value) });
      const name = labels[s.name] || s.name;
      return h("label", { class: "f" + (sel.boolean ? " b" : ""), title: helpers[s.name] }, sel.boolean ? [inp, name] : [name, inp]);
    }));
  };

  const makeConditions = (hass, value, onChange, setError) => {
    if (usable("ha-card-conditions-editor")) {
      const el = document.createElement("ha-card-conditions-editor");
      el.hass = hass; el.conditions = value;
      el.addEventListener("value-changed", (e) => {
        e.stopPropagation(); const v = asArray(e.detail.value); el.conditions = v; onChange(v);
      });
      return el;
    }
    return h("textarea", { "aria-label": "Visibility conditions (JSON)", _value: JSON.stringify(value, null, 2),
      oninput: (e) => {
        try { const v = JSON.parse(e.target.value || "[]"); if (!Array.isArray(v)) throw new Error("Use a list: [ … ]"); setError(""); onChange(v); }
        catch (x) { setError("Conditions: " + x.message); }
      } });
  };

  const openDialog = ({ title, build, save, saveLabel = "Save", extra }) => {
    const root = attempt(() => document.querySelector("home-assistant").shadowRoot) || document.body;
    const host = document.createElement("div");
    const sh = host.attachShadow({ mode: "open" });
    const before = document.activeElement;
    const close = () => { host.remove(); window.removeEventListener("keydown", key, true); attempt(() => before && before.focus()); };
    const key = (e) => {
      if (e.key !== "Escape") return;
      // Leave Escape to any picker or dialog Home Assistant opened on top of this one.
      if (e.composedPath()[0] && !e.composedPath().includes(host) && e.target !== document.body) return;
      e.stopPropagation(); close();
    };
    const errEl = h("div", { class: "err", role: "alert" });
    const errors = new Map();
    const setError = (m, k = "x") => { m ? errors.set(k, m) : errors.delete(k); errEl.textContent = [...errors.values()].join("\n"); };
    const body = h("div", { class: "body" });
    const ok = save && h("button", { class: "main", onclick: async () => {
      if (errors.size && !errors.has("save")) return;
      ok.disabled = true; setError("", "save");
      try { if ((await save()) !== false) close(); } catch (e) { setError(e.message || String(e), "save"); }
      ok.disabled = false;
    } }, saveLabel);
    const box = h("div", { class: "box", role: "dialog", "aria-modal": "true", "aria-label": title },
      h("h2", {}, title), body,
      h("div", { class: "foot" }, extra ? extra(close) : null, h("button", { onclick: close }, save ? "Cancel" : "Close"), ok));
    sh.append(h("style", {}, DIALOG_CSS), h("div", { class: "back" }, box));
    root.append(host);
    window.addEventListener("keydown", key, true);
    build(body, setError, close); body.append(errEl);
    attempt(() => { box.tabIndex = -1; box.focus(); });
    return close;
  };

  /* ------------------------------------------------- changing the dashboard */

  const backupKey = () => "subtabs-backups:" + dashboardKey();
  const backup = (cfg) => {
    const list = asArray(store.get(backupKey())).slice(0, 4);
    list.unshift({ at: new Date().toISOString(), config: cfg });
    while (list.length && !store.set(backupKey(), list)) list.pop();
  };
  /**
   * Every change goes through Home Assistant's own save, so its undo button works.
   * Nothing but an explicit delete may reduce the number of views.
   */
  const commit = async (lovelace, change, { deletes = 0 } = {}) => {
    const before = lovelace.config, cfg = clone(before);
    change(cfg);
    if (cfg.views.length < before.views.length - deletes) throw new Error("Stopped: this change would have removed a view.");
    const unique = (c) => { const p = c.views.map((v) => v.path).filter(Boolean); return new Set(p).size === p.length; };
    if (!unique(cfg) && unique(before)) throw new Error("Two views would have the same address. Choose another name.");
    backup(before);
    await lovelace.saveConfig(cfg);
  };
  const slug = (s) => String(s).normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "tab";
  const freePath = (cfg, base) => { let p = base, n = 2; while (cfg.views.some((v) => v.path === p)) p = `${base}-${n++}`; return p; };
  const newView = (title, path, type, icon) => {
    const v = { title, path, visible: false, type };
    if (icon) v.icon = icon;
    if (type === "sections") { v.max_columns = 4; v.sections = [{ type: "grid", cards: [] }]; } else v.cards = [];
    return v;
  };
  /** A new main tab with one empty sub tab. Returns the main tab's path. */
  const addGroup = (cfg, { title, icon, first, firstIcon, bar }) => {
    const main = freePath(cfg, slug(title)), child = freePath(cfg, `${main}-${slug(first)}`);
    cfg.views.push({ title: title.trim(), path: main, ...(icon ? { icon } : {}), type: TYPE, ...(bar ? { bar: clone(bar) } : {}), subtabs: [{ view: child }] },
      newView(first.trim(), child, "sections", firstIcon));
    return main;
  };
  /** Turn a view into a main tab. Everything in it moves to its first sub tab. Returns the path. */
  const convertView = (cfg, index, { first, firstIcon }) => {
    const old = cfg.views[index], main = { type: TYPE }, child = { title: first.trim() };
    if (firstIcon) child.icon = firstIcon;
    if (!old.path) old.path = freePath(cfg, slug(old.title || "tab"));
    // These belong to the tab in the top row. The rest (cards, badges, layout…) belongs to the content.
    const STAYS = ["title", "path", "icon", "visible", "theme", "background", "subview", "back_path"];
    for (const [k, v] of Object.entries(old)) (STAYS.includes(k) ? main : child)[k] = v;
    child.path = freePath(cfg, `${old.path}-${slug(first)}`); child.visible = false;
    main.subtabs = [{ view: child.path }];
    cfg.views.splice(index, 1, main, child);
    return main.path;
  };

  /* ------------------------------------------------------------- the view */

  const EDIT_EVENTS = ["create-card", "edit-card", "delete-card", "duplicate-card", "copy-card", "cut-card", "paste-card",
    "create-badge", "edit-badge", "delete-badge", "copy-badge", "cut-badge"].map((x) => "ll-" + x);

  const CSS = `
    :host{display:block;--_acc:var(--subtabs-accent,var(--primary-color))}
    .wrap{display:flex;flex-direction:column;min-height:calc(100dvh - var(--_top,56px) - env(safe-area-inset-bottom))}
    .wrap.bottom{flex-direction:column-reverse;justify-content:flex-end}
    .content{flex:1 0 auto;min-width:0}
    .barwrap{z-index:3;display:flex;padding:8px;box-sizing:border-box;pointer-events:none;width:100%}
    .barwrap.sticky{position:sticky;top:var(--_top,56px)}
    .bottom .barwrap{top:auto;bottom:0;position:sticky;padding-bottom:calc(8px + env(safe-area-inset-bottom))}
    .bar{pointer-events:auto;display:flex;align-items:center;gap:var(--subtabs-gap,4px);max-width:100%;box-sizing:border-box;overflow-x:auto;scrollbar-width:none;
      background:var(--subtabs-background,var(--card-background-color,#fff));color:var(--subtabs-text,var(--secondary-text-color));
      border-radius:var(--subtabs-bar-radius,28px);padding:4px;box-shadow:var(--subtabs-shadow,0 1px 4px rgba(0,0,0,.16));
      border:var(--subtabs-border,1px solid var(--divider-color))}
    .bar::-webkit-scrollbar{display:none}
    .start{justify-content:flex-start}.center{justify-content:center}.end{justify-content:flex-end}
    .stretch .bar{width:100%}.stretch [role=tab]{flex:1 0 auto}
    [role=tablist],ha-sortable{display:contents}
    button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
    [role=tab]{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:8px;white-space:nowrap;flex:0 0 auto;
      min-height:var(--subtabs-height,40px);padding:0 var(--subtabs-padding,16px);border-radius:var(--subtabs-tab-radius,20px);
      font-size:var(--subtabs-font-size,14px);font-weight:500;transition:background .15s,color .15s;-webkit-tap-highlight-color:transparent;touch-action:manipulation;user-select:none}
    [role=tab]:hover{background:color-mix(in srgb,var(--_acc) 8%,transparent)}
    [role=tab]:focus-visible,.tool:focus-visible{outline:2px solid var(--_acc);outline-offset:-2px}
    [role=tab][aria-selected=true]{background:var(--subtabs-active-background,color-mix(in srgb,var(--_acc) 20%,transparent));color:var(--subtabs-active-text,var(--_acc))}
    [role=tab].gone{opacity:.45}
    [role=tab].broken{color:var(--error-color,#db4437)}
    ha-icon{--mdc-icon-size:var(--subtabs-icon-size,20px);flex:none}
    .stacked [role=tab]{flex-direction:column;gap:2px;padding-block:6px}
    .badge{font-size:11px;line-height:18px;min-width:18px;padding:0 5px;box-sizing:border-box;border-radius:9px;text-align:center;
      background:var(--_badge,var(--_acc));color:var(--text-primary-color,#fff)}
    .badge.dot{min-width:8px;width:8px;height:8px;padding:0}
    .stacked .badge{position:absolute;top:2px;right:6px}
    .underline .bar{background:var(--subtabs-background,transparent);border:0;box-shadow:none;border-radius:0;border-bottom:1px solid var(--divider-color);padding:0}
    .underline [role=tab]{border-radius:0}
    .underline [role=tab][aria-selected=true]{background:var(--subtabs-active-background,transparent);box-shadow:inset 0 -3px 0 var(--_acc)}
    .segmented .bar{border-radius:var(--subtabs-bar-radius,12px);gap:var(--subtabs-gap,0px);background:var(--subtabs-background,var(--secondary-background-color))}
    .segmented [role=tab]{border-radius:var(--subtabs-tab-radius,9px)}
    .segmented [role=tab][aria-selected=true]{background:var(--subtabs-active-background,var(--card-background-color));box-shadow:0 1px 3px rgba(0,0,0,.2)}
    .chips .bar{background:var(--subtabs-background,transparent);border:0;box-shadow:none;gap:var(--subtabs-gap,8px)}
    .chips [role=tab]{background:var(--card-background-color);border:1px solid var(--divider-color)}
    .chips [role=tab][aria-selected=true]{background:var(--subtabs-active-background,var(--_acc));color:var(--subtabs-active-text,var(--text-primary-color,#fff));border-color:transparent}
    .tool{flex:none;min-width:40px;height:40px;border-radius:20px;color:var(--_acc);display:inline-flex;align-items:center;justify-content:center;padding:0 8px}
    .tool:hover{background:color-mix(in srgb,var(--_acc) 10%,transparent)}
    .handle{cursor:grab;touch-action:none}
    .msg{margin:16px auto;max-width:640px;padding:16px 20px;border-radius:12px;background:var(--card-background-color);border:1px solid var(--divider-color);
      color:var(--primary-text-color);line-height:1.5;display:flex;flex-direction:column;gap:12px}
    .msg b{font-weight:500}.msg .row{display:flex;gap:8px;flex-wrap:wrap}
    .msg button,.msg a{min-height:40px;border-radius:20px;padding:0 16px;background:var(--primary-color);color:var(--text-primary-color,#fff);display:inline-flex;align-items:center;text-decoration:none;font-weight:500}
    .msg button.alt{background:transparent;color:var(--primary-color);border:1px solid var(--divider-color)}
    .basic{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:16px;padding:8px 16px 24px;max-width:1700px;margin:auto;align-items:start}
    .basic .sec{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:8px}
    .basic .badges{grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap;justify-content:center}
    @media (prefers-reduced-motion:reduce){*{transition:none!important}}`;

  const BAR_DEFAULTS = { style: "pill", align: "center", display: "both", sticky: true, position: "top" };

  class SubtabsView extends HTMLElement {
    constructor() {
      super();
      this._views = new Map();                 // path -> mounted native view
      this._watch = { media: new Set(), clock: false };
      this._mql = new Map();
      this._live = new Live(() => this._queue());
      this._root = this.attachShadow({ mode: "open" });
      this._barWrap = h("div", { class: "barwrap" });
      this._content = h("div", { class: "content", role: "tabpanel" });
      this._wrap = h("div", { class: "wrap" }, this._barWrap, this._content);
      this._root.append(h("style", {}, CSS), this._wrap);
      this._onLocation = () => this._fromUrl();
      this._onWindowEdit = (e) => this._guardStart(e);
      this._onHostDialog = () => { this._handledByHost = true; };
      for (const t of EDIT_EVENTS) {
        this._content.addEventListener(t, (e) => { if (this._handledByHost) e.stopPropagation(); }, true);
        this._content.addEventListener(t, (e) => e.stopPropagation());
      }
      this._setupSwipe();
    }

    /* Home Assistant's view element interface */
    setConfig(config) {
      this._config = config || {};
      this._queue();
    }
    set hass(v) {
      this._hass = v;
      const el = this._views.get(this._active);
      if (el) attempt(() => { const n = this._nativeHass(); if (el.hass !== n) el.hass = n; });
      this._queue();
    }
    get hass() { return this._hass; }
    set lovelace(v) { this._lovelace = v; if (v && v.editMode) loadEditors(); this._queue(); }
    get lovelace() { return this._lovelace; }
    set narrow(v) { this._narrow = v; this._queue(); }
    get narrow() { return this._narrow; }
    set index(v) { this._index = v; this._queue(); }
    get index() { return this._index; }
    set cards(_) {} set badges(_) {} set sections(_) {} set path(_) {} set isStrategy(_) {}

    connectedCallback() {
      window.addEventListener("location-changed", this._onLocation);
      window.addEventListener("hashchange", this._onLocation);
      window.addEventListener("popstate", this._onLocation);
      for (const t of EDIT_EVENTS) window.addEventListener(t, this._onWindowEdit, true);
      this._host = this._findHost();
      if (this._host) this._host.addEventListener("show-dialog", this._onHostDialog);
      this._clock = setInterval(() => { if (this._watch.clock) this._queue(); }, 15000);
      this._measure = () => {
        const top = Math.round(this.getBoundingClientRect().top + window.scrollY);
        if (top > 0 && top < 400) this.style.setProperty("--_top", top + "px");
      };
      requestAnimationFrame(this._measure);
      window.addEventListener("resize", this._measure);
      this._queue();
    }
    disconnectedCallback() {
      window.removeEventListener("location-changed", this._onLocation);
      window.removeEventListener("hashchange", this._onLocation);
      window.removeEventListener("popstate", this._onLocation);
      window.removeEventListener("resize", this._measure);
      for (const t of EDIT_EVENTS) window.removeEventListener(t, this._onWindowEdit, true);
      if (this._host) this._host.removeEventListener("show-dialog", this._onHostDialog);
      clearInterval(this._clock); clearTimeout(this._health);
      for (const [m, f] of this._mql.values()) m.removeEventListener("change", f);
      this._mql.clear(); this._live.clear();
    }

    /* ---- which Home Assistant element hosts a view? Ask, don't assume. */
    _findHost() {
      let n = this.parentNode;
      for (let i = 0; n && i < 12; i++) {
        if (n instanceof ShadowRoot) n = n.host;
        if (n.localName && n.localName.includes("-") && "lovelace" in n && "index" in n && "hass" in n) return n;
        n = n.parentNode;
      }
      return undefined;
    }
    /**
     * From 2027.1 Home Assistant gives custom views a copy of hass on every state change,
     * while its own views keep the original and read states separately. Nested native views
     * get the original, exactly as if Home Assistant had placed them itself.
     */
    _nativeHass() { return (this._host && this._host.hass) || this._hass; }
    _nativeTag() {
      if (this._host) return this._host.localName;
      return customElements.get("hui-view") ? "hui-view" : undefined;
    }

    /*
     * Edit events from the nested view also reach the outer view, and both would
     * open a dialog. Whichever handles an event first keeps it; the other never sees it.
     */
    _guardStart(e) {
      this._handledByHost = false;
      const inner = this._views.get(this._active);
      if (!inner || !e.composedPath().includes(inner)) return;
      // Older custom layouts don't say which view they are in; fill that in.
      if (e.type === "ll-create-card" && !(e.detail && e.detail.path)) {
        const from = e.composedPath()[0], i = this._viewIndex(this._active);
        e.stopImmediatePropagation();
        from.dispatchEvent(new CustomEvent(e.type, { bubbles: true, composed: true, detail: { ...(e.detail || {}), path: ["views", i, "cards"] } }));
      }
    }

    /* ------------------------------------------------- config access */
    get _edit() { return !!(this._lovelace && this._lovelace.editMode); }
    get _allViews() { return (this._lovelace && this._lovelace.config && this._lovelace.config.views) || []; }
    _viewIndex(path) { return this._allViews.findIndex((v) => v.path === path); }
    get _tabs() {
      return asArray(this._config && this._config.subtabs).map((t) => (typeof t === "string" ? { view: t } : t)).filter((t) => t && typeof t === "object");
    }
    get _bar() { return { ...BAR_DEFAULTS, ...((this._config && this._config.bar) || {}) }; }
    get _memoryKey() { return `${dashboardKey()}/${(this._config && this._config.path) || this._index}`; }

    _queue() {
      if (this._queued) return;
      this._queued = true;
      Promise.resolve().then(() => { this._queued = false; if (this.isConnected) this._update(); });
    }

    _text(value, tab, fallback) {
      if (value == null || value === "") return fallback;
      if (!isTemplate(value)) return String(value);
      const u = (this._hass && this._hass.user) || {};
      const it = this._live.template(this._hass, value, { user: u.name, user_id: u.id, is_admin: !!u.is_admin, view: tab && tab.view, tab: tab && tab.view });
      if (it.error) { this._problems.push(`${(tab && tab.view) || "bar"}: ${it.error}`); return fallback; }
      return it.value == null ? fallback : String(it.value).trim() || undefined;
    }

    _resolve() {
      this._problems = [];
      const user = this._hass && this._hass.user;
      return this._tabs.map((t) => {
        const i = this._viewIndex(t.view), v = this._allViews[i];
        const r = { t, i, v, broken: !v || isSubtabs(v), path: t.view };
        r.name = this._text(t.name, t, (v && v.title) || t.view || "Tab");
        r.icon = this._text(t.icon, t, v && v.icon);
        r.color = this._text(t.color, t);
        r.badge = this._text(t.badge, t);
        r.badgeColor = this._text(t.badge_color, t);
        const own = asArray(t.visibility).map((c) => check(c, this._hass, this._live, this._watch));
        const allowed = !v || !Array.isArray(v.visible) || !user || v.visible.some((x) => x.user === user.id);
        r.pending = own.includes(undefined) && !own.includes(false) && !this._waited;
        r.visible = allowed && !own.includes(false) && !r.broken;
        return r;
      });
    }

    _update() {
      if (!this._hass || !this._lovelace || !this._config) return;
      try { this._render(); } catch (e) { log(e); this._showLinks(e); }
    }

    _render() {
      this._watch.media.clear(); this._watch.clock = false;
      this._live.begin();
      const tabs = this._resolve(), bar = this._bar;
      const wantDefault = this._text(this._config.default_tab, null);
      const defaultPending = isTemplate(this._config.default_tab) && !this._active && !this._waited &&
        ![...this._live.items.entries()].some(([k, it]) => k.startsWith("t:" + this._config.default_tab) && (it.value !== undefined || it.error));
      for (const k of ["accent", "background", "text", "active_background", "active_text"]) {
        const c = cssColor(this._text(bar[k], null));
        const name = "--subtabs-" + k.replace("_", "-");
        c ? this.style.setProperty(name, c) : this.style.removeProperty(name);
      }
      this._live.end();
      for (const [k, v] of Object.entries({ height: "height", font_size: "font-size", icon_size: "icon-size", radius: "bar-radius", tab_radius: "tab-radius", gap: "gap" })) {
        const s = cssSize(bar[k]); s ? this.style.setProperty("--subtabs-" + v, s) : this.style.removeProperty("--subtabs-" + v);
      }
      this._syncMedia();

      // Give templates and conditions a moment before choosing the first tab, but never wait on them.
      if (!this._active && !this._edit && (defaultPending || tabs.some((t) => t.pending)) && !this._waited) {
        this._waitTimer ||= setTimeout(() => { this._waited = true; this._queue(); }, 1200);
        this._drawBar(tabs, bar); return;
      }

      const usable = tabs.filter((t) => this._edit || t.visible);
      const pick = (p) => p && usable.find((t) => t.path === p && !(t.broken && !this._edit));
      const cur = pick(this._active) || pick(this._urlTab()) || pick(session.get(this._memoryKey)) ||
        (this._config.remember === "browser" && pick((store.get("subtabs-last") || {})[this._memoryKey])) ||
        pick(wantDefault) || usable[0];
      if ((cur && cur.path) !== this._active) this._setActive(cur && cur.path, true);
      this._drawBar(tabs, bar);
      this._drawContent(cur, tabs);
    }

    _syncMedia() {
      for (const q of this._watch.media) if (!this._mql.has(q)) {
        const m = matchMedia(q), f = () => this._queue(); m.addEventListener("change", f); this._mql.set(q, [m, f]);
      }
      for (const [q, [m, f]] of this._mql) if (!this._watch.media.has(q)) { m.removeEventListener("change", f); this._mql.delete(q); }
    }

    /* ------------------------------------------------ choosing a tab */
    _urlTab() {
      let x = location.hash.slice(1);
      if (!x && bootTab && bootTab.at === location.pathname) x = bootTab.tab;
      return x ? attempt(() => decodeURIComponent(x), "") : "";
    }
    _fromUrl() {
      const p = this._urlTab();
      if (p && p !== this._active && this._tabs.some((t) => t.view === p)) this._setActive(p);
    }
    _setActive(path, silent) {
      const old = this._active; this._active = path;
      bootTab = undefined;
      if (path) session.set(this._memoryKey, path);
      if (!silent && path) {
        if (this._config.remember === "browser") store.set("subtabs-last", { ...(store.get("subtabs-last") || {}), [this._memoryKey]: path });
        if (this._config.remember !== "none") attempt(() =>
          history.replaceState(history.state, "", location.pathname + location.search + "#" + encodeURIComponent(path)));
      }
      if (old !== path) this._queue();
    }

    /* ---------------------------------------------------- the tab bar */
    _drawBar(tabs, bar) {
      const shown = tabs.filter((t) => this._edit || t.visible);
      const narrow = this._narrow || matchMedia("(max-width:600px)").matches;
      const display = (narrow && bar.display_narrow) || bar.display;
      const position = (narrow && bar.position_narrow) || bar.position;
      this._wrap.className = `wrap ${position === "bottom" ? "bottom" : ""}`;
      this._barWrap.className = `barwrap ${bar.style} ${bar.align} ${bar.sticky !== false ? "sticky" : ""} ${display === "stacked" ? "stacked" : ""}`;
      const sig = JSON.stringify([shown.map((t) => [t.path, t.name, t.icon, t.color, t.badge, t.badgeColor, t.visible, t.broken]), display, this._active, this._edit]);
      if (sig === this._barSig) return;
      this._barSig = sig;
      this._barWrap.hidden = !shown.length && !this._edit;
      if (!this._edit && shown.length < 2 && this._config.hide_single) { this._barWrap.replaceChildren(); return; }
      const hadFocus = this._root.activeElement && this._root.activeElement.getAttribute("role") === "tab";
      const scroll = this._barEl ? this._barEl.scrollLeft : 0;
      const buttons = shown.map((t) => this._tabButton(t, display));
      let list = h("div", { role: "tablist", "aria-label": this._config.title || "Sub tabs", onkeydown: (e) => this._keys(e, shown) }, buttons);
      if (this._edit && usable("ha-sortable") && shown.length > 1) {
        const s = document.createElement("ha-sortable");
        s.setAttribute("handle-selector", ".handle"); s.setAttribute("draggable-selector", "[role=tab]");
        s.addEventListener("item-moved", (e) => { e.stopPropagation(); this._barSig = null; this._move(e.detail.oldIndex, e.detail.newIndex); });
        s.append(list); list.style.display = "flex"; list.style.gap = "4px"; list = s;
      }
      this._barEl = h("div", { class: "bar" }, list, this._edit && [
        this._tool("mdi:plus", "Add sub tab", "+", () => this._addDialog()),
        this._tool("mdi:palette-outline", "Tab bar settings", "⚙", () => this._barDialog()),
      ]);
      this._barWrap.replaceChildren(this._barEl);
      this._barEl.scrollLeft = scroll;
      const on = this._barEl.querySelector("[aria-selected=true]");
      if (on) { if (hadFocus) on.focus({ preventScroll: true }); requestAnimationFrame(() => {
        const a = on.getBoundingClientRect(), b = this._barEl.getBoundingClientRect();
        if (a.left < b.left || a.right > b.right) this._barEl.scrollLeft += a.left - b.left - (b.width - a.width) / 2; }); }
    }
    _icon(name, text) { return customElements.get("ha-icon") ? h("ha-icon", { icon: name, "aria-hidden": "true" }) : document.createTextNode(text || ""); }
    _tool(icon, label, text, fn) { return h("button", { class: "tool", type: "button", title: label, "aria-label": label, onclick: (e) => { e.stopPropagation(); fn(); } }, this._icon(icon, text)); }

    _tabButton(t, display) {
      const active = t.path === this._active;
      const icon = t.icon && display !== "label" && this._icon(t.icon);
      const label = (display !== "icon" || !icon) && h("span", {}, t.name);
      const badge = t.badge && !["0", "false", "None", "off"].includes(t.badge) &&
        h("span", { class: "badge" + (["true", "True", "on", "dot"].includes(t.badge) ? " dot" : "") }, ["true", "True", "on", "dot"].includes(t.badge) ? "" : t.badge);
      const el = h("button", { role: "tab", type: "button", id: "tab-" + t.path, "aria-selected": String(active), tabindex: active ? "0" : "-1",
        "aria-label": t.name + (badge && badge.textContent ? `, ${badge.textContent}` : ""), title: display === "icon" ? t.name : null,
        class: [(!t.visible && !t.broken) && "gone", t.broken && "broken"].filter(Boolean).join(" ") || null },
        this._edit && active && this._tabs.length > 1 && usable("ha-sortable") && h("span", { class: "handle", title: "Drag to reorder" }, this._icon("mdi:drag-horizontal-variant", "≡")),
        t.broken ? this._icon("mdi:alert-circle-outline", "!") : icon, label,
        this._edit && !t.visible && !t.broken && this._icon("mdi:eye-off"), badge,
        this._edit && active && h("span", { class: "pencil", role: "button", tabindex: "0", title: "Tab settings", "aria-label": `Settings for ${t.name}`,
          onclick: (e) => { e.stopPropagation(); this._tabDialog(t); },
          onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); this._tabDialog(t); } } }, this._icon("mdi:pencil", "✎")));
      const c = cssColor(t.color), bc = cssColor(t.badgeColor);
      if (c) el.style.setProperty("--_acc", c);
      if (bc) el.style.setProperty("--_badge", bc);
      this._gestures(el, t);
      return el;
    }

    /** Tap selects. Hold and double tap run ordinary Home Assistant actions. */
    _gestures(el, t) {
      // Kept on the view, not the button: the first tap redraws the bar and replaces the button.
      let timer, held;
      const act = (kind) => fire(this, "hass-action", { config: { entity: t.t.entity, [kind + "_action"]: t.t[kind + "_action"] }, action: kind });
      const has = (k) => !this._edit && t.t[k + "_action"] && t.t[k + "_action"].action !== "none";
      el.addEventListener("pointerdown", () => { held = false; if (has("hold")) timer = setTimeout(() => { held = true; act("hold"); }, 500); });
      for (const x of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(x, () => clearTimeout(timer));
      el.addEventListener("contextmenu", (e) => { if (has("hold")) e.preventDefault(); });
      el.addEventListener("click", () => {
        if (held) { held = false; return; }
        const now = Date.now();
        const last = this._lastTap || {};
        if (has("double_tap") && last.path === t.path && now - last.at < 350) { this._lastTap = undefined; act("double_tap"); return; }
        this._lastTap = { path: t.path, at: now }; this._setActive(t.path);
      });
    }
    _keys(e, shown) {
      const i = shown.findIndex((t) => t.path === this._active);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: shown.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault(); this._setActive(shown[(to + shown.length) % shown.length].path);
    }
    _setupSwipe() {
      let s;
      const blocked = (e) => e.composedPath().some((n) => n instanceof HTMLElement && n !== this._content && (
        /slider|map|swipe|input|sortable/.test(n.localName) || n.getAttribute("role") === "slider" ||
        (n.scrollWidth > n.clientWidth + 4 && /auto|scroll/.test(getComputedStyle(n).overflowX))));
      this._content.addEventListener("touchstart", (e) => {
        s = this._config && this._config.swipe && !this._edit && e.touches.length === 1 && !blocked(e)
          ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
      }, { passive: true });
      this._content.addEventListener("touchend", (e) => {
        if (!s) return;
        const dx = e.changedTouches[0].clientX - s.x, dy = e.changedTouches[0].clientY - s.y, quick = Date.now() - s.t < 600; s = null;
        if (!quick || Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 2) return;
        const shown = this._resolveShown(), i = shown.findIndex((t) => t.path === this._active) + (dx < 0 ? 1 : -1);
        if (shown[i]) this._setActive(shown[i].path);
      }, { passive: true });
    }
    _resolveShown() { const r = this._resolve(); return r.filter((t) => t.visible); }

    /* ----------------------------------------------- content, 3 levels */
    get _mode() {
      const q = switchMode();
      return this._forced || (["basic", "links"].includes(q) ? q : this._config.renderer) || "native";
    }
    _drawContent(cur, tabs) {
      if (!cur) {
        this._content.replaceChildren(h("div", { class: "msg" }, h("b", {}, tabs.length ? "No sub tab is visible right now." : "No sub tabs yet."),
          h("span", {}, this._edit ? "Use the + button above to add one." : tabs.length ? "Every tab here is hidden by its visibility settings." : "Edit the dashboard to add one.")));
        return;
      }
      this._content.setAttribute("aria-labelledby", "tab-" + cur.path);
      if (cur.broken) return this._drawBroken(cur);
      const mode = this._mode;
      if (mode === "links") return this._showLinks();
      if (mode === "basic") return this._drawBasic(cur);
      try { this._drawNative(cur); } catch (e) { this._degrade(e); }
    }
    _degrade(e) { log("native view failed, using the basic renderer", e); this._forced = "basic"; this._reason = (e && e.message) || String(e); this._views.clear(); this._content.replaceChildren(); this._queue(); }

    _drawNative(cur) {
      const tag = this._nativeTag();
      if (!tag) throw new Error("Home Assistant's view element was not found");
      const paths = new Set(this._tabs.map((t) => t.view));
      for (const [p, el] of this._views) if (!paths.has(p)) { el.remove(); this._views.delete(p); }
      let el = this._views.get(cur.path);
      const fresh = !el;
      if (fresh) { el = document.createElement(tag); this._views.set(cur.path, el); }
      // Only what changed, and the dashboard before its index so they never disagree.
      if (el.lovelace !== this._lovelace) el.lovelace = this._lovelace;
      if (el.index !== cur.i) el.index = cur.i;
      const nativeHass = this._nativeHass();
      if (el.hass !== nativeHass) el.hass = nativeHass;
      if (el.narrow !== !!this._narrow) el.narrow = !!this._narrow;
      if (this._content.firstChild !== el || this._content.childNodes.length > 1) this._content.replaceChildren(el);
      if (fresh) {
        clearTimeout(this._health);
        this._health = setTimeout(() => {
          if (!this.isConnected || this._content.firstChild !== el) return;
          if (!el.firstElementChild && !(el.shadowRoot && el.shadowRoot.firstElementChild)) this._degrade(new Error("The view did not draw anything"));
        }, 8000);
      }
    }

    async _drawBasic(cur) {
      const sig = JSON.stringify([cur.path, cur.v, this._edit]);
      if (this._basicSig === sig && this._content.querySelector(".basic")) {
        for (const [el, cfg] of this._basicEls) { attempt(() => { el.hass = this._hass; }); this._basicVisible(el, cfg); }
        return;
      }
      this._basicSig = sig;
      let helpers;
      try { helpers = await Promise.race([window.loadCardHelpers(), sleep(6000).then(() => { throw new Error("Card helpers did not load"); })]); }
      catch (e) { return this._showLinks(e); }
      if (this._basicSig !== sig) return;
      this._basicEls = [];
      const make = (cfg, badge) => {
        const el = badge ? helpers.createBadgeElement(typeof cfg === "string" ? { entity: cfg, type: "entity" } : { type: "entity", ...cfg }) : helpers.createCardElement(cfg);
        el.hass = this._hass;
        const box = h("div", {}, el); const g = cfg.grid_options && cfg.grid_options.columns;
        if (!badge) box.style.gridColumn = typeof g === "number" && g < 12 ? `span ${g}` : "1/-1";
        const rec = [el, cfg]; this._basicEls.push(rec); el._subtabsBox = box; this._basicVisible(el, cfg);
        el.addEventListener("ll-rebuild", (e) => { e.stopPropagation(); this._basicSig = null; this._queue(); }, { once: true });
        return box;
      };
      const v = cur.v, groups = [];
      if (v.badges && v.badges.length) groups.push(h("div", { class: "badges" }, v.badges.map((b) => make(b, true))));
      if (v.header && v.header.card) groups.push(h("div", { class: "sec" }, make(v.header.card)));
      for (const s of asArray(v.sections)) groups.push(h("div", { class: "sec" }, asArray(s.cards).map((c) => make(c))));
      for (const c of asArray(v.cards)) groups.push(make(c));
      if (v.footer && v.footer.card) groups.push(h("div", { class: "sec" }, make(v.footer.card)));
      const notice = (this._edit || this._reason) && h("div", { class: "msg" },
        h("b", {}, "Showing this tab in basic mode"),
        h("span", {}, "Your cards are safe. " + (this._reason ? "Home Assistant's own view could not be used: " + this._reason + "." : "Basic mode is turned on for this page.") + " To edit, open the tab as its own page."),
        h("div", { class: "row" }, this._pageLink(cur.path, "Open and edit"), h("button", { class: "alt", onclick: () => { this._forced = undefined; this._reason = undefined; this._basicSig = null; this._content.replaceChildren(); this._queue(); } }, "Try again")));
      this._content.replaceChildren(...[notice, h("div", { class: "basic" }, groups)].filter(Boolean));
    }
    _basicVisible(el, cfg) {
      const ok = !asArray(cfg.visibility).some((c) => check(c, this._hass, this._live, this._watch) === false);
      if (el._subtabsBox) el._subtabsBox.style.display = ok || this._edit ? "" : "none";
    }
    _pageLink(path, text) {
      const url = `/${dashboardKey()}/${encodeURIComponent(path)}${this._edit ? "?edit=1" : ""}`;
      return h("a", { href: url }, text);
    }
    _showLinks(err) {
      if (err) this._reason = err.message || String(err);
      const links = this._tabs.filter((t) => this._viewIndex(t.view) >= 0);
      this._content.replaceChildren(h("div", { class: "msg" }, h("b", {}, "The sub tabs can't be shown here right now"),
        h("span", {}, "Your cards are safe. Open any of them as its own page:"),
        h("div", { class: "row" }, links.map((t) => this._pageLink(t.view, this._allViews[this._viewIndex(t.view)].title || t.view))),
        this._reason && h("small", {}, "Details: " + this._reason)));
    }

    _drawBroken(cur) {
      const all = this._orphans(), hidden = all.filter((v) => v.visible === false), orphans = hidden.length ? hidden : all;
      const relink = (p) => this._save((cfg, me) => { me.subtabs.find((t) => t.view === cur.path).view = p; }).then(() => this._setActive(p));
      this._content.replaceChildren(h("div", { class: "msg" }, h("b", {}, `“${cur.name}” points to a view that isn't there`),
        h("span", {}, `No view in this dashboard has the address “${cur.path}”. It was probably renamed or deleted.`),
        h("div", { class: "row" }, orphans.map((v) => h("button", { onclick: () => relink(v.path) }, `Use “${v.title || v.path}”`)),
          h("button", { class: "alt", onclick: () => this._save((cfg, me) => { cfg.views.splice(this._at(cfg) + me.subtabs.length, 0, newView(cur.name, cur.path, "sections")); }) }, "Create an empty view"),
          h("button", { class: "alt", onclick: () => this._save((cfg, me) => { me.subtabs = me.subtabs.filter((t) => t.view !== cur.path); }) }, "Remove this tab"))));
    }

    /* --------------------------------------------------- saving safely */
    _at(cfg) {
      const p = this._config.path;
      if (p) { const i = cfg.views.findIndex((v) => isSubtabs(v) && v.path === p); if (i >= 0) return i; }
      const v = cfg.views[this._index]; if (isSubtabs(v)) return this._index;
      throw new Error("This view has moved. Reload the page and try again.");
    }
    _save(change, opts) {
      return commit(this._lovelace, (cfg) => {
        const me = cfg.views[this._at(cfg)];
        me.subtabs = asArray(me.subtabs).map((t) => (typeof t === "string" ? { view: t } : t));
        change(cfg, me);
      }, opts);
    }
    _orphans() {
      const used = new Set(this._allViews.filter(isSubtabs).flatMap((v) => asArray(v.subtabs).map((t) => (typeof t === "string" ? t : t.view))));
      return this._allViews.filter((v) => v.path && !isSubtabs(v) && !v.strategy && !used.has(v.path));
    }
    _freePath(cfg, name) {
      return freePath(cfg, (this._config.path ? this._config.path + "-" : "") + slug(name));
    }
    _move(from, to) {
      if (to < 0 || to >= this._tabs.length) return Promise.resolve();
      return this._save((cfg, me) => { me.subtabs.splice(to, 0, me.subtabs.splice(from, 1)[0]); });
    }

    /* -------------------------------------------------- visual settings */
    async _ready() { if (switchMode() === "plain") return; await Promise.race([loadEditors(), sleep(4000)]); await Promise.all([waitFor("ha-form", 1500), waitFor("ha-card-conditions-editor", 1500)]); }

    async _tabDialog(r) {
      await this._ready();
      const path = r.path, t = this._tabs.find((x) => x.view === path), v = r.v;
      let data = { ...t }, vis = clone(asArray(t.visibility));
      if (v) { data.view_title = v.title; data.view_icon = v.icon; data.max_columns = v.max_columns; }
      const i = () => this._tabs.findIndex((x) => x.view === path);
      const labels = { view_title: "Name", view_icon: "Icon", max_columns: "Most columns on a wide screen", name: "Name template", icon: "Icon template",
        color: "Color", badge: "Badge", badge_color: "Badge color", hold_action: "When held", double_tap_action: "When double tapped" };
      const helpers = { badge: "A number, short text, or “on” for a dot. Templates allowed; 0 or empty hides it.",
        name: "Optional. Replaces the name, for example {{ states('sensor.guest') }}", icon: "Optional. Must give an icon such as mdi:sofa", color: "A color for this tab only" };
      const tpl = { template: {} }, act = { ui_action: { default_action: "none" } };
      openDialog({
        title: "Sub tab settings",
        build: (body, setError, close) => {
          const form = (schema) => makeForm(this._hass, schema, data, labels, helpers, (d) => { data = { ...data, ...d }; });
          const more = (title, ...kids) => h("details", {}, h("summary", {}, title), ...kids);
          body.append(
            form([{ name: "view_title", selector: { text: {} } }, { name: "view_icon", selector: { icon: {} } }, { name: "color", selector: { ui_color: { include_none: true } } },
              ...(v && v.type === "sections" ? [{ name: "max_columns", selector: { number: { min: 1, max: 10, mode: "box" } } }] : [])]),
            more(`Visibility${vis.length ? ` (${vis.length})` : ""}`, h("p", { class: "note" }, "The tab shows only when all of these are met. This hides the tab; it isn't a security lock."),
              makeConditions(this._hass, vis, (x) => { vis = x; }, setError)),
            more("Badge", form([{ name: "badge", selector: tpl }, { name: "badge_color", selector: { ui_color: { include_none: true } } }])),
            more("Templates", form([{ name: "name", selector: tpl }, { name: "icon", selector: tpl }])),
            more("Hold and double tap", form([{ name: "hold_action", selector: act }, { name: "double_tap_action", selector: act }])),
            more("Move, open or remove",
              h("div", { class: "row" },
                h("button", { class: "soft", disabled: i() <= 0, onclick: async () => { close(); await this._move(i(), i() - 1); } }, "Move left"),
                h("button", { class: "soft", disabled: i() >= this._tabs.length - 1, onclick: async () => { close(); await this._move(i(), i() + 1); } }, "Move right"),
                h("button", { class: "soft", onclick: () => { close(); history.pushState(null, "", `/${dashboardKey()}/${path}?edit=1`); fire(window, "location-changed", { replace: false }); } }, "Open as its own page"),
                h("button", { class: "soft", onclick: async () => { close(); await this._save((cfg, me) => { me.subtabs = me.subtabs.filter((x) => x.view !== path); const w = cfg.views.find((x) => x.path === path); if (w && w.visible === false) delete w.visible; }); } }, "Make it a main tab"),
                h("button", { class: "soft danger", onclick: () => { close(); this._deleteDialog(r); } }, "Delete")),
              h("p", { class: "note" }, "Open it as its own page to change its layout type, background or theme.")));
        },
        save: async () => {
          await this._save((cfg, me) => {
            const w = cfg.views.find((x) => x.path === path), n = me.subtabs.find((x) => x.view === path);
            if (w) {
              data.view_title ? (w.title = data.view_title) : delete w.title;
              data.view_icon ? (w.icon = data.view_icon) : delete w.icon;
              if (w.type === "sections" && data.max_columns) w.max_columns = data.max_columns;
            }
            for (const k of ["name", "icon", "color", "badge", "badge_color", "hold_action", "double_tap_action"]) {
              const x = data[k]; x == null || x === "" || x === "none" || (x.action === "none") ? delete n[k] : (n[k] = x);
            }
            vis.length ? (n.visibility = vis) : delete n.visibility;
          });
        },
      });
    }

    _deleteDialog(r) {
      const count = r.v ? asArray(r.v.cards).length + asArray(r.v.sections).reduce((a, s) => a + asArray(s.cards).length, 0) : 0;
      openDialog({
        title: `Delete “${r.name}”?`, saveLabel: "Delete tab and cards",
        build: (b) => b.append(h("p", { class: "note" }, `This deletes the tab and the ${count} card${count === 1 ? "" : "s"} in it. To get it back, use Home Assistant's undo button, or restore a copy from Tab bar settings.`)),
        save: () => this._save((cfg, me) => { me.subtabs = me.subtabs.filter((t) => t.view !== r.path); cfg.views = cfg.views.filter((v) => v.path !== r.path); }, { deletes: 1 }),
      });
    }

    async _addDialog() {
      await this._ready();
      const orphans = this._orphans();
      let d = { from: "new", title: "", icon: undefined, layout: "sections" };
      const labels = { from: "What to add", title: "Name", icon: "Icon", layout: "Layout" };
      openDialog({
        title: "Add sub tab", saveLabel: "Add",
        build: (body) => {
          let form;
          const draw = () => {
            const schema = [
              ...(orphans.length ? [{ name: "from", required: true, selector: { select: { mode: "dropdown", options: [{ value: "new", label: "A new, empty tab" }, ...orphans.map((v) => ({ value: v.path, label: `Existing view: ${v.title || v.path}` }))] } } }] : []),
              ...(d.from !== "new" ? [] : [{ name: "title", required: true, selector: { text: {} } }, { name: "icon", selector: { icon: {} } },
                { name: "layout", required: true, selector: { select: { mode: "dropdown", options: [{ value: "sections", label: "Sections" }, { value: "masonry", label: "Masonry" }, { value: "panel", label: "Panel (one card)" }, { value: "sidebar", label: "Sidebar" }] } } }])];
            const n = makeForm(this._hass, schema, d, labels, {}, (x) => { const was = d.from; d = { ...d, ...x }; if (was !== d.from) draw(); });
            form ? form.replaceWith(n) : body.append(n); form = n;
          };
          draw();
        },
        save: async () => {
          const isNew = !d.from || d.from === "new";
          if (isNew && !(d.title || "").trim()) throw new Error("Give the tab a name.");
          let path = isNew ? "" : d.from;
          await this._save((cfg, me) => {
            if (path) { const v = cfg.views.find((x) => x.path === path); if (!Array.isArray(v.visible)) v.visible = false; }
            else {
              path = this._freePath(cfg, d.title);
              const at = this._at(cfg), used = me.subtabs.map((t) => cfg.views.findIndex((v) => v.path === t.view));
              cfg.views.splice(Math.max(at, ...used) + 1, 0, newView(d.title.trim(), path, d.layout, d.icon));
            }
            me.subtabs.push({ view: path });
          });
          this._setActive(path);
        },
      });
    }

    async _barDialog() {
      await this._ready();
      const pick = (...o) => ({ select: { mode: "dropdown", options: o.map(([value, label]) => ({ value, label })) } });
      const tabsOpt = pick(["first", "First visible tab"], ...this._tabs.map((t) => [t.view, (this._allViews[this._viewIndex(t.view)] || {}).title || t.view]));
      const color = { ui_color: { include_none: true } };
      const c = this._config;
      let data = { ...this._bar, display_narrow: this._bar.display_narrow || "same", position_narrow: this._bar.position_narrow || "same", remember: c.remember || "url", swipe: !!c.swipe, default_tab: c.default_tab || "first" };
      const labels = { style: "Style", align: "Alignment", display: "Show", display_narrow: "Show on phones", position: "Position", position_narrow: "Position on phones", sticky: "Keep the bar in view when scrolling",
        accent: "Accent", background: "Bar background", text: "Text", active_background: "Selected tab background", active_text: "Selected tab text", height: "Tab height", font_size: "Text size", icon_size: "Icon size", radius: "Bar corner radius", tab_radius: "Tab corner radius",
        default_tab: "Opens on", remember: "Remember the last tab", swipe: "Swipe between tabs" };
      const show = [["both", "Icon and name"], ["stacked", "Icon above name"], ["icon", "Icon only"], ["label", "Name only"]];
      const num = (max) => ({ number: { min: 0, max, mode: "box", unit_of_measurement: "px" } });
      openDialog({
        title: "Tab bar settings",
        build: (body, setError, close) => {
          const form = (s, help = {}) => makeForm(this._hass, s, data, labels, help, (d) => { data = { ...data, ...d }; });
          const more = (title, ...kids) => h("details", {}, h("summary", {}, title), ...kids);
          body.append(
            form([{ name: "style", required: true, selector: pick(["pill", "Pill"], ["segmented", "Segmented"], ["chips", "Chips"], ["underline", "Underline"]) },
              { name: "align", required: true, selector: pick(["start", "Start"], ["center", "Center"], ["end", "End"], ["stretch", "Full width"]) },
              { name: "display", required: true, selector: pick(...show) }, { name: "display_narrow", required: true, selector: pick(["same", "Same as above"], ...show) },
              { name: "position", required: true, selector: pick(["top", "Top"], ["bottom", "Bottom"]) }, { name: "position_narrow", required: true, selector: pick(["same", "Same as above"], ["top", "Top"], ["bottom", "Bottom"]) },
              { name: "sticky", selector: { boolean: {} } }]),
            more("Colors", form(["accent", "background", "text", "active_background", "active_text"].map((name) => ({ name, selector: color })))),
            more("Sizes", form([["height", 80], ["font_size", 32], ["icon_size", 48], ["radius", 40], ["tab_radius", 40]].map(([name, m]) => ({ name, selector: num(m) })))),
            more("Behavior", form([...(isTemplate(data.default_tab) ? [] : [{ name: "default_tab", required: true, selector: tabsOpt }]),
              { name: "remember", required: true, selector: pick(["url", "In the page address"], ["browser", "On this device"], ["none", "No"]) }, { name: "swipe", selector: { boolean: {} } }],
              { swipe: "Ignores swipes on sliders, maps and scrolling cards." })),
            more("Recovery", this._recovery(close), this._problems && this._problems.length ? h("div", { class: "err" }, "Template problems:\n" + this._problems.join("\n")) : ""),
            h("div", { class: "row" }, h("button", { class: "soft", onclick: () => { close(); this._newGroupDialog(); } }, "New main tab with sub tabs")));
        },
        save: () => this._save((cfg, me) => {
          const bar = { ...(me.bar || {}) };
          for (const k of ["style", "align", "display", "display_narrow", "position", "position_narrow", "sticky", "accent", "background", "text", "active_background", "active_text", "height", "font_size", "icon_size", "radius", "tab_radius"]) {
            const x = data[k]; x == null || x === "" || x === "none" || x === "same" || x === BAR_DEFAULTS[k] ? delete bar[k] : (bar[k] = x);
          }
          Object.keys(bar).length ? (me.bar = bar) : delete me.bar;
          data.default_tab && data.default_tab !== "first" ? (me.default_tab = data.default_tab) : delete me.default_tab;
          data.remember && data.remember !== "url" ? (me.remember = data.remember) : delete me.remember;
          data.swipe ? (me.swipe = true) : delete me.swipe;
        }),
      });
    }

    _recovery(close) {
      const list = asArray(store.get(backupKey()));
      return h("div", { class: "body", style: "padding:0" },
        h("p", { class: "note" }, "Before each change to tabs or the bar, a copy of the dashboard is kept in this browser (the last 5). Restoring replaces the whole dashboard, and can be undone with Home Assistant's undo button."),
        list.length ? list.map((b) => h("div", { class: "row" }, h("button", { class: "soft", onclick: async () => {
          const now = this._lovelace.config; close(); backup(now); await this._lovelace.saveConfig(clone(b.config)); } }, "Restore " + new Date(b.at).toLocaleString()))) : h("p", { class: "note" }, "No copies yet."));
    }

    async _newGroupDialog() {
      await this._ready();
      let d = { title: "", icon: undefined, first: "" };
      openDialog({
        title: "New main tab with sub tabs", saveLabel: "Create",
        build: (b) => b.append(makeForm(this._hass, [{ name: "title", required: true, selector: { text: {} } }, { name: "icon", selector: { icon: {} } }, { name: "first", required: true, selector: { text: {} } }],
          d, { title: "Main tab name", icon: "Icon", first: "First sub tab name" }, {}, (x) => { d = { ...d, ...x }; })),
        save: async () => {
          if (!(d.title || "").trim() || !(d.first || "").trim()) throw new Error("Give both tabs a name.");
          await this._save((cfg) => {
            addGroup(cfg, { title: d.title, icon: d.icon, first: d.first, bar: this._config.bar });
          });
        },
      });
    }
  }

  /* ------------------------------------------------------- the setup card */
  /*
   * Home Assistant's layout menu can't list other view types, but its card picker can list
   * custom cards. So setup is a card: fill in the form, save, and it makes the change and
   * removes itself.
   */
  const SETUP_TYPE = "custom:" + SETUP_TAG;
  const SETUP_DEFAULTS = { mode: "new", title: "New tab", first: "Main" };
  const finished = new Set();

  /** Remove the setup card, wherever it is. Returns the index of the view it was in, or -1. */
  const takeOut = (cfg, run) => {
    const mine = (c) => c && c.type === SETUP_TYPE && c.run === run;
    const walk = (n) => {
      if (Array.isArray(n)) { const i = n.findIndex(mine); if (i >= 0) { n.splice(i, 1); return true; } return n.some(walk); }
      return !!n && typeof n === "object" && Object.values(n).some(walk);
    };
    return cfg.views.findIndex(walk);
  };

  class SetupCard extends HTMLElement {
    static getConfigElement() { return document.createElement(SETUP_TAG + "-editor"); }
    static getStubConfig() { return { ...SETUP_DEFAULTS }; }
    setConfig(c) { this._config = { ...SETUP_DEFAULTS, ...c }; this._draw(); this._try(); }
    set hass(v) { this._hass = v; this._try(); }
    getCardSize() { return 2; }
    getGridOptions() { return { columns: 12, min_columns: 6 }; }
    connectedCallback() { this._draw(); this._try(); }
    disconnectedCallback() { clearTimeout(this._timer); this._timer = undefined; }

    _draw(error) {
      const c = this._config; if (!c) return;
      const root = this.shadowRoot || this.attachShadow({ mode: "open" });
      const what = c.mode === "convert" ? `Turns this page into a main tab. Everything on it moves to its first sub tab, “${c.first}”.`
        : `Adds a main tab named “${c.title}” with the sub tab “${c.first}”.`;
      root.replaceChildren(h("style", {}, `.c{padding:16px;border-radius:var(--ha-card-border-radius,12px);border:1px solid var(--divider-color);background:var(--ha-card-background,var(--card-background-color));color:var(--primary-text-color);line-height:1.5}
        b{font-weight:500}.e{color:var(--error-color,#db4437)}`),
        h("div", { class: "c" }, h("b", {}, "Tabbed Views setup"), h("div", {}, what),
          error ? h("div", { class: "e", role: "alert" }, error) : h("div", {}, finished.has(c.run) ? "This setup was undone. Delete this card, or open it and save to run it again." : "Save this card in edit mode to apply it.")));
    }
    _lovelace() {
      let n = this.parentNode;
      for (let i = 0; n && i < 60; i++) {
        if (n instanceof ShadowRoot) n = n.host;
        const l = n.lovelace;
        if (l && l.config && Array.isArray(l.config.views) && typeof l.saveConfig === "function") return l;
        n = n.parentNode;
      }
      return undefined;
    }
    /** Runs once, only on a dashboard in edit mode, and only after the card itself was saved. */
    _try() {
      const run = this._config && this._config.run;
      if (!run || this._timer || !this.isConnected || finished.has(run)) return;
      const ready = () => { const l = this._lovelace(); return l && l.editMode && takeOut(clone(l.config), run) >= 0 ? l : undefined; };
      if (!ready()) return;
      this._timer = setTimeout(async () => {
        this._timer = undefined;
        const l = ready(); if (!l || !this.isConnected || finished.has(run)) return;
        finished.add(run);
        try {
          const c = this._config; let path;
          for (const k of c.mode === "convert" ? ["first"] : ["title", "first"]) if (!String(c[k] || "").trim()) throw new Error("Give every tab a name.");
          await commit(l, (cfg) => {
            const i = takeOut(cfg, run), v = cfg.views[i];
            if (c.mode === "convert") {
              if (cfg.views.some((x) => isSubtabs(x) && asArray(x.subtabs).some((t) => (t && t.view ? t.view : t) === v.path && v.path)))
                throw new Error("This page is already a sub tab, and sub tabs can't be nested. Choose “A new main tab” instead.");
              path = convertView(cfg, i, { first: String(c.first), firstIcon: c.first_icon });
            } else path = addGroup(cfg, { title: String(c.title), icon: c.icon, first: String(c.first), firstIcon: c.first_icon });
          });
          history.replaceState(history.state, "", `/${dashboardKey()}/${encodeURIComponent(path)}`);
          fire(window, "location-changed", { replace: true });
        } catch (e) { log("setup", e); this._draw(e.message || String(e)); }
      }, 700);
    }
  }

  class SetupEditor extends HTMLElement {
    setConfig(c) {
      const was = this._config; this._config = { ...SETUP_DEFAULTS, ...c };
      if (!this._run) {                     // a new id each time the form is opened, so saving runs it
        this._run = Math.random().toString(36).slice(2, 10);
        queueMicrotask(() => this._emit({}));
      }
      if (!was || was.mode !== this._config.mode) this._draw();
    }
    set hass(v) { const first = !this._hass; this._hass = v; if (first) this._draw(); else if (this._form) this._form.hass = v; }
    _emit(d) {
      this._config = { ...this._config, ...d, run: this._run };
      fire(this, "config-changed", { config: this._config });
    }
    async _draw() {
      if (!this._hass || !this._config) return;
      await waitFor("ha-form", 3000);
      const conv = this._config.mode === "convert";
      const schema = [
        { name: "mode", required: true, selector: { select: { mode: "list", options: [{ value: "new", label: "A new main tab" }, { value: "convert", label: "This page: keep its cards as the first sub tab" }] } } },
        ...(conv ? [] : [{ name: "title", required: true, selector: { text: {} } }, { name: "icon", selector: { icon: {} } }]),
        { name: "first", required: true, selector: { text: {} } }, { name: "first_icon", selector: { icon: {} } }];
      this._form = makeForm(this._hass, schema, this._config,
        { mode: "Add sub tabs to", title: "Main tab name", icon: "Main tab icon", first: "First sub tab name", first_icon: "First sub tab icon" }, {},
        (d) => { const m = this._config.mode; this._emit(d); if (d.mode !== m) this._draw(); });
      this.replaceChildren(h("style", {}, ".tv-note{color:var(--secondary-text-color);margin:0 0 16px;line-height:1.5}"),
        h("p", { class: "tv-note" }, "Save to set this up. This card then removes itself. You can undo it with Home Assistant's undo button."), this._form);
    }
  }

  customElements.define(TAG, SubtabsView);
  customElements.define(SETUP_TAG, SetupCard);
  customElements.define(SETUP_TAG + "-editor", SetupEditor);
  (window.customCards = window.customCards || []).push({
    type: SETUP_TAG, name: "Tabbed Views", preview: false,
    description: "Add a main tab with sub tabs, or turn this page into one.",
    documentationURL: "https://github.com/Cerothen/ha-tabbed-views",
  });
  console.info(`%c TABBED-VIEWS %c ${VERSION} `, "background:#03a9f4;color:#fff;border-radius:4px 0 0 4px", "background:#444;color:#fff;border-radius:0 4px 4px 0");
})();
