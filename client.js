/**
 * DSH Sidebar Browser — Client half.
 *
 * Runs inside the DSH GUI page. Polls the host bridge, reports the mounted
 * session and sidebar browser tabs, then drives the Electron <webview> guest
 * of the right-sidebar Browser tab (executeJavaScript / sendInputEvent /
 * capturePage). No Playwright or extra browser window is used.
 */
window.__ModuleLoader__.load({
  id: "@yanchun413/dsh-sidebar-browser",
  factory(require) {
    const VERSION = "0.1.0";
    const POLL_INTERVAL_MS = 250;
    const PAGE_KEY = Symbol.for("dsh-sidebar-browser.page");
    const LOOP_KEY = Symbol.for("dsh-sidebar-browser.loop");
    const STATE_KEY = Symbol.for("dsh.sidebarBrowser.state");

    const page =
      globalThis[PAGE_KEY] ??
      (globalThis[PAGE_KEY] = {
        clientId: "sb-" + Math.random().toString(36).slice(2, 10) + "-" + Date.now().toString(36),
        epoch: 0,
        chain: Promise.resolve(),
        hostGone: false,
        warned: new Set(),
      });

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function messageOf(error) {
      return error && error.message ? String(error.message) : String(error);
    }

    function warnOnce(message) {
      const key = String(message).slice(0, 120);
      if (page.warned.has(key)) return;
      page.warned.add(key);
      try {
        console.warn("[sidebar-browser]", message);
      } catch {}
    }

    function platformOf() {
      try {
        return globalThis.dshDesktop && globalThis.dshDesktop.protocolVersion === 1
          ? "desktop"
          : "web";
      } catch {
        return "web";
      }
    }

    function withTimeout(promise, ms, what) {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(what + " 超时（" + ms + "ms）")), ms);
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    function mountedSession(ctx) {
      try {
        const value = ctx.sidebarRight && ctx.sidebarRight.mounted && ctx.sidebarRight.mounted.getSnapshot
          ? ctx.sidebarRight.mounted.getSnapshot()
          : undefined;
        return typeof value === "string" && value !== "" ? value : undefined;
      } catch {
        return undefined;
      }
    }

    function allOpenTabs(ctx) {
      try {
        const value =
          ctx.sidebarRight && ctx.sidebarRight.openTabs && ctx.sidebarRight.openTabs.getSnapshot
            ? ctx.sidebarRight.openTabs.getSnapshot()
            : [];
        return Array.isArray(value) ? value : [];
      } catch {
        return [];
      }
    }

    function browserTabs(ctx, sessionId) {
      return allOpenTabs(ctx).filter(
        (tab) =>
          tab &&
          typeof tab === "object" &&
          tab.kind === "browser" &&
          tab.sessionId === sessionId &&
          typeof (tab.tabId || tab.id) === "string",
      );
    }

    function tabIdOf(tab) {
      return tab.tabId || tab.id;
    }

    function activeTabId(ctx) {
      try {
        const record = ctx.sidebarRight && ctx.sidebarRight.active ? ctx.sidebarRight.active() : null;
        if (!record) return null;
        return typeof record.tabId === "string" && record.tabId ? record.tabId : typeof record.id === "string" ? record.id : null;
      } catch {
        return null;
      }
    }

    function sidebarExpanded(ctx) {
      try {
        return typeof ctx.sidebarRight?.isExpanded === "function"
          ? ctx.sidebarRight.isExpanded() === true
          : undefined;
      } catch {
        return undefined;
      }
    }

    function sidebarFullscreen(ctx) {
      try {
        return typeof ctx.sidebarRight?.isFullscreen === "function"
          ? ctx.sidebarRight.isFullscreen() === true
          : undefined;
      } catch {
        return undefined;
      }
    }

    function cssEscape(value) {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
      return String(value).replace(/["\\]/g, "\\$&");
    }

    function sessionRootOf(sessionId) {
      const roots = document.querySelectorAll("[data-sidebar-right-session]");
      for (const root of roots) {
        if (root.dataset && root.dataset.sidebarRightSession === sessionId) return root;
      }
      return null;
    }

    function findWebview(sessionId, tabId) {
      const root = sessionRootOf(sessionId);
      if (!root) return null;
      const wrappers = root.querySelectorAll('[data-sidebar-right-tab="' + cssEscape(tabId) + '"]');
      for (const wrapper of wrappers) {
        const webview = wrapper.querySelector("webview[data-sidebar-browser-frame]");
        if (webview) return webview;
      }
      return null;
    }

    function isVisible(el) {
      if (!el || !el.isConnected) return false;
      const rects = el.getClientRects();
      if (!rects || rects.length === 0 || el.offsetWidth <= 0 || el.offsetHeight <= 0) return false;
      const box = el.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      for (let node = el; node && node instanceof Element; node = node.parentElement) {
        if (node.hidden || node.getAttribute("aria-hidden") === "true" || node.hasAttribute("inert")) return false;
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      }
      return true;
    }

    function webviewFacts(webview, fallbackUrl) {
      const facts = {};
      try {
        const url = typeof webview.getURL === "function" ? webview.getURL() : undefined;
        if (typeof url === "string" && url) facts.url = url.slice(0, 2000);
      } catch {}
      try {
        const title = typeof webview.getTitle === "function" ? webview.getTitle() : undefined;
        if (typeof title === "string" && title) facts.title = title.slice(0, 500);
      } catch {}
      if (!facts.url && fallbackUrl) facts.url = fallbackUrl;
      try {
        if (typeof webview.isLoading === "function") facts.loading = webview.isLoading() === true;
      } catch {}
      return facts;
    }

    // ---------------------------------------------------------------------
    // Page-side scripts (serialized via Function#toString; must be
    // self-contained and must not reference anything outside the function).
    // ---------------------------------------------------------------------

    function pageSnapshot(arg) {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] ?? (window[KEY] = { seq: 0, byRef: new Map(), refOf: new WeakMap(), mutations: 0, observer: null, lastOp: null });
      if (!S.observer && typeof MutationObserver === "function") {
        try {
          S.observer = new MutationObserver((list) => { S.mutations += list.length; });
          S.observer.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch (e) {}
      }
      S.seq += 1;
      S.byRef = new Map();
      const maxNodes = Math.max(1, Math.min(1000, Number(arg && arg.maxNodes) || 300));
      const selector = 'a[href],button,input,select,textarea,summary,label,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="option"],[role="textbox"],[role="combobox"],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const lines = [];
      let total = 0;
      const walk = (root) => {
        if (!root || typeof root.querySelectorAll !== "function") return;
        let list;
        try { list = root.querySelectorAll(selector); } catch (e) { return; }
        for (const el of list) {
          const rect = el.getBoundingClientRect();
          if (!rect || rect.width <= 0 || rect.height <= 0) continue;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") continue;
          total += 1;
          if (lines.length >= maxNodes) continue;
          const ref = "e" + (lines.length + 1);
          S.byRef.set(ref, el);
          S.refOf.set(el, ref);
          const tag = el.tagName.toLowerCase();
          let text = el.getAttribute("aria-label") || el.getAttribute("title") || "";
          if (tag === "input" || tag === "textarea") {
            const type = (el.getAttribute("type") || "text").toLowerCase();
            text = text || el.getAttribute("placeholder") || el.getAttribute("name") || "";
            if (type === "submit" || type === "button" || type === "reset") text = text || el.value || type;
          } else if (tag === "select") {
            text = text || "select";
          } else {
            text = text || el.innerText || el.textContent || "";
          }
          text = String(text).replace(/\s+/g, " ").trim().slice(0, 80);
          const extra = [];
          if (tag === "a" && el.getAttribute("href")) {
            try { extra.push("href=" + new URL(el.getAttribute("href"), location.href).href.slice(0, 160)); } catch (e) {}
          }
          if (tag === "input") {
            const type = el.getAttribute("type") || "text";
            extra.push("type=" + type);
            if (type === "checkbox" || type === "radio") extra.push(el.checked ? "checked" : "unchecked");
            else if (el.value && type !== "password") extra.push("value=" + JSON.stringify(String(el.value).slice(0, 60)));
            if (el.getAttribute("placeholder")) extra.push("placeholder=" + JSON.stringify(el.getAttribute("placeholder").slice(0, 40)));
          }
          if (tag === "select" && el.value) extra.push("value=" + JSON.stringify(String(el.value).slice(0, 40)));
          if (tag === "textarea" && el.value) extra.push("value=" + JSON.stringify(String(el.value).slice(0, 60)));
          if (el.disabled) extra.push("disabled");
          const box = Math.round(rect.left) + "," + Math.round(rect.top) + "," + Math.round(rect.width) + "x" + Math.round(rect.height);
          const offscreen = rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw;
          lines.push("[" + ref + "] <" + tag + "> " + JSON.stringify(text) + (extra.length ? " " + extra.join(" ") : "") + " box=" + box + (offscreen ? " [offscreen]" : ""));
        }
        let all;
        try { all = root.querySelectorAll("*"); } catch (e) { return; }
        for (const el of all) {
          try { if (el.shadowRoot) walk(el.shadowRoot); } catch (e) {}
          if (el.tagName === "IFRAME") {
            try { if (el.contentDocument) walk(el.contentDocument); } catch (e) {}
          }
        }
      };
      walk(document);
      const se = document.scrollingElement || document.documentElement;
      const scrollHeight = Math.max(se ? se.scrollHeight : 0, document.body ? document.body.scrollHeight : 0);
      const header = [
        "URL: " + location.href,
        "Title: " + document.title,
        "Viewport: " + vw + "x" + vh + " dpr=" + (window.devicePixelRatio || 1) + " scrollY=" + Math.round(window.scrollY || 0) + "/" + Math.round(scrollHeight),
        "Elements: " + lines.length + "/" + total + (total > lines.length ? " (truncated)" : ""),
      ];
      return {
        url: location.href,
        title: document.title,
        viewport: { width: vw, height: vh, dpr: window.devicePixelRatio || 1 },
        scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0), height: Math.round(scrollHeight) },
        generation: S.seq,
        count: lines.length,
        total: total,
        truncated: total > lines.length,
        text: header.join("\n") + (lines.length ? "\n\n" + lines.join("\n") : "\n\n(没有可交互元素)"),
      };
    }

    function pageRead(arg) {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] ?? (window[KEY] = { seq: 0, byRef: new Map(), refOf: new WeakMap(), mutations: 0, observer: null, lastOp: null });
      let el = null;
      if (arg && arg.ref) {
        const ref = String(arg.ref).replace(/^@/, "");
        el = S.byRef.get(ref) || null;
        if (!el) throw new Error("引用 " + ref + " 已失效，请重新 snapshot。");
      }
      if (!el && arg && arg.selector) {
        try { el = document.querySelector(arg.selector); } catch (e) { throw new Error("selector 无效：" + e.message); }
        if (!el) throw new Error("未找到元素：" + arg.selector);
      }
      const root = el || document.body || document.documentElement;
      const maxChars = Math.max(200, Math.min(60000, Number(arg && arg.maxChars) || 12000));
      const mode = (arg && arg.mode) || "text";
      let text = "";
      if (mode === "html") {
        text = root.outerHTML || "";
      } else if (mode === "markdown") {
        const lines = [];
        const inlineOf = (node) => {
          if (!node) return "";
          if (node.nodeType === 3) return String(node.nodeValue || "");
          if (node.nodeType !== 1) return "";
          const tag = node.tagName.toLowerCase();
          if (["script", "style", "noscript", "svg", "template", "canvas"].includes(tag)) return "";
          if (tag === "br") return "\n";
          if (tag === "a" && node.getAttribute("href")) {
            const label = String(node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
            let href = node.getAttribute("href");
            try { href = new URL(href, location.href).href; } catch (e) {}
            return label ? "[" + label + "](" + href + ")" : href;
          }
          if (tag === "img") {
            const src = node.currentSrc || node.getAttribute("src") || "";
            return src ? "![" + (node.getAttribute("alt") || "") + "](" + src + ")" : "";
          }
          let inner = "";
          for (const child of node.childNodes) inner += inlineOf(child);
          inner = inner.replace(/[ \t]+/g, " ").replace(/ *\n */g, " ").trim();
          if (tag === "strong" || tag === "b") return inner ? "**" + inner + "**" : "";
          if (tag === "em" || tag === "i") return inner ? "*" + inner + "*" : "";
          if (tag === "code") return inner ? "`" + inner + "`" : "";
          return inner;
        };
        const walkMd = (node) => {
          if (!node || node.nodeType !== 1) return;
          const tag = node.tagName.toLowerCase();
          if (["script", "style", "noscript", "svg", "template", "canvas"].includes(tag)) return;
          let style;
          try { style = getComputedStyle(node); } catch (e) { style = null; }
          if (style && (style.display === "none" || style.visibility === "hidden")) return;
          if (/^h[1-6]$/.test(tag)) {
            const t = inlineOf(node);
            if (t) lines.push("#".repeat(Number(tag[1])) + " " + t);
            return;
          }
          if (tag === "p") {
            const t = inlineOf(node);
            if (t) lines.push(t);
            return;
          }
          if (tag === "li") {
            const t = inlineOf(node);
            if (t) lines.push("- " + t);
            return;
          }
          if (tag === "tr") {
            const cells = [];
            for (const cell of node.children) {
              const t = String(cell.innerText || "").replace(/\s+/g, " ").trim();
              if (t) cells.push(t);
            }
            if (cells.length) lines.push("| " + cells.join(" | ") + " |");
            return;
          }
          if (tag === "pre") {
            const t = node.innerText || node.textContent || "";
            if (t) lines.push("```\n" + String(t).slice(0, 8000) + "\n```");
            return;
          }
          if (tag === "blockquote") {
            const t = inlineOf(node);
            if (t) lines.push("> " + t);
            return;
          }
          if (tag === "a" && node.getAttribute("href")) {
            const t = inlineOf(node);
            if (t) lines.push(t);
            return;
          }
          if (tag === "img") {
            const t = inlineOf(node);
            if (t) lines.push(t);
            return;
          }
          for (const child of node.children) walkMd(child);
        };
        walkMd(root);
        text = lines.join("\n");
      } else {
        text = root.innerText || root.textContent || "";
      }
      text = String(text);
      const totalChars = text.length;
      const trimmed = text.slice(0, maxChars);
      return {
        url: location.href,
        title: document.title,
        mode: mode,
        text: trimmed,
        totalChars: totalChars,
        truncated: totalChars > trimmed.length,
        scrollY: Math.round(window.scrollY || 0),
        readyState: document.readyState,
      };
    }

    function pageLocate(arg) {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] ?? (window[KEY] = { seq: 0, byRef: new Map(), refOf: new WeakMap(), mutations: 0, observer: null, lastOp: null });
      if (!S.observer && typeof MutationObserver === "function") {
        try {
          S.observer = new MutationObserver((list) => { S.mutations += list.length; });
          S.observer.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch (e) {}
      }
      const remember = (el) => {
        S.lastOp = { el: el, before: { url: location.href, title: document.title, mutations: S.mutations || 0, scrollY: Math.round(window.scrollY || 0) } };
      };
      if (arg && arg.x !== undefined && arg.x !== null && arg.y !== undefined && arg.y !== null) {
        const x = Number(arg.x);
        const y = Number(arg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("坐标无效");
        const hit = document.elementFromPoint(x, y);
        remember(hit);
        return {
          x: Math.round(x),
          y: Math.round(y),
          target: hit ? { tag: hit.tagName.toLowerCase(), text: String(hit.innerText || hit.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 60) } : null,
        };
      }
      let el = null;
      if (arg && arg.ref) {
        const ref = String(arg.ref).replace(/^@/, "");
        el = S.byRef.get(ref) || null;
        if (!el) throw new Error("引用 " + ref + " 已失效，请重新 snapshot。");
        if (!el.isConnected) throw new Error("引用 " + ref + " 的元素已不在页面中，请重新 snapshot。");
      } else {
        const selector = arg && arg.selector ? String(arg.selector) : null;
        const text = arg && arg.text ? String(arg.text) : null;
        let list = [];
        if (selector) {
          try { list = Array.from(document.querySelectorAll(selector)); } catch (e) { throw new Error("selector 无效：" + e.message); }
        } else {
          list = Array.from(document.querySelectorAll('a,button,input,select,textarea,summary,label,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[onclick],[tabindex]'));
        }
        if (text) {
          list = list.filter((node) => String(node.innerText || node.textContent || node.getAttribute("aria-label") || node.value || "").includes(text));
        }
        list = list.filter((node) => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const index = arg && Number.isInteger(arg.index) ? arg.index : 0;
        el = list[index] || null;
        if (!el) throw new Error("未找到要操作的元素" + (text ? "（文本：" + text + "）" : selector ? "（选择器：" + selector + "）" : ""));
      }
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) { try { el.scrollIntoView(); } catch (e2) {} }
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      remember(el);
      return {
        x: Math.round(x),
        y: Math.round(y),
        target: {
          tag: el.tagName.toLowerCase(),
          text: String(el.innerText || el.textContent || el.getAttribute("aria-label") || el.value || "").replace(/\s+/g, " ").trim().slice(0, 60),
          box: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
        },
      };
    }

    function pageJsClick() {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY];
      const el = S && S.lastOp && S.lastOp.el;
      if (!el) throw new Error("没有可点击的元素");
      if (typeof el.click === "function") el.click();
      else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return { clicked: true };
    }

    function pageAfter() {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] || {};
      const before = (S.lastOp && S.lastOp.before) || {};
      return {
        url: location.href,
        title: document.title,
        scrollY: Math.round(window.scrollY || 0),
        observed: {
          urlChanged: before.url !== undefined && location.href !== before.url,
          titleChanged: before.title !== undefined && document.title !== before.title,
          mutations: Math.max(0, (S.mutations || 0) - (before.mutations || 0)),
          scrollY: Math.round(window.scrollY || 0),
        },
      };
    }

    function pageType(arg) {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] ?? (window[KEY] = { seq: 0, byRef: new Map(), refOf: new WeakMap(), mutations: 0, observer: null, lastOp: null });
      if (!S.observer && typeof MutationObserver === "function") {
        try {
          S.observer = new MutationObserver((list) => { S.mutations += list.length; });
          S.observer.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch (e) {}
      }
      let el = null;
      if (arg && arg.ref) {
        const ref = String(arg.ref).replace(/^@/, "");
        el = S.byRef.get(ref) || null;
        if (!el) throw new Error("引用 " + ref + " 已失效，请重新 snapshot。");
      }
      if (!el && arg && arg.selector) {
        try { el = document.querySelector(arg.selector); } catch (e) { throw new Error("selector 无效：" + e.message); }
        if (!el) throw new Error("未找到输入元素：" + arg.selector);
      }
      if (!el) el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) throw new Error("未找到输入元素；请提供 ref 或 selector。");
      const before = { url: location.href, title: document.title, mutations: S.mutations || 0, scrollY: Math.round(window.scrollY || 0) };
      S.lastOp = { el: el, before: before };
      try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
      try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} }
      const text = String(arg && arg.text !== undefined && arg.text !== null ? arg.text : "");
      const clear = !arg || arg.clear !== false;
      const tag = el.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea") {
        const proto = tag === "input" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        const next = clear ? text : String(el.value || "") + text;
        if (desc && desc.set) desc.set.call(el, next);
        else el.value = next;
        let ev;
        try { ev = new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }); } catch (e) { ev = new Event("input", { bubbles: true }); }
        el.dispatchEvent(ev);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (tag === "select") {
        const wanted = text.trim();
        const option = Array.from(el.options).find((o) => o.value === wanted || String(o.textContent || "").trim() === wanted || String(o.textContent || "").includes(wanted));
        if (!option) throw new Error("select 没有匹配选项：" + wanted);
        el.value = option.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        if (clear) {
          if (el.isContentEditable) {
            try {
              const range = document.createRange();
              range.selectNodeContents(el);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            } catch (e) {}
          } else {
            el.textContent = "";
          }
        }
        if (text) {
          let inserted = false;
          try { if (document.activeElement === el || document.activeElement === document.body) inserted = document.execCommand("insertText", false, text); } catch (e) { inserted = false; }
          if (!inserted) {
            el.textContent = (clear ? "" : String(el.textContent || "")) + text;
            try { el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text })); } catch (e) {}
          }
        }
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const value = tag === "input" || tag === "textarea" || tag === "select" ? String(el.value === undefined ? "" : el.value) : String(el.innerText || el.textContent || "");
      return { tag: tag, value: value.slice(0, 200), clear: clear };
    }

    function pageDispatchKey(arg) {
      const key = String(arg && arg.key ? arg.key : "");
      const target = document.activeElement || document.body;
      const isEnter = key.toLowerCase() === "enter";
      const ev = new KeyboardEvent("keydown", { key: isEnter ? "Enter" : key, code: isEnter ? "Enter" : key, bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      if (isEnter && target.tagName === "INPUT" && target.form && typeof target.form.requestSubmit === "function") {
        try { target.form.requestSubmit(); } catch (e) {}
      }
      target.dispatchEvent(new KeyboardEvent("keyup", { key: isEnter ? "Enter" : key, code: isEnter ? "Enter" : key, bubbles: true, cancelable: true }));
      return { tag: target.tagName ? target.tagName.toLowerCase() : "unknown" };
    }

    function pageScroll(arg) {
      let container = null;
      if (arg && arg.selector) {
        try { container = document.querySelector(arg.selector); } catch (e) { throw new Error("selector 无效：" + e.message); }
        if (!container) throw new Error("未找到滚动容器：" + arg.selector);
      }
      if (arg && (arg.to === "top" || arg.to === "bottom")) {
        const scroller = container || document.scrollingElement || document.documentElement;
        const top = arg.to === "top" ? 0 : scroller.scrollHeight;
        if (container) container.scrollTop = top;
        else window.scrollTo({ top: top, behavior: "instant" });
      } else {
        const delta = ((arg && arg.direction === "up") ? -1 : 1) * Math.max(1, Number(arg && arg.amountPx) || 600);
        if (container) container.scrollBy({ top: delta, behavior: "instant" });
        else window.scrollBy({ top: delta, behavior: "instant" });
      }
      const se = document.scrollingElement || document.documentElement;
      return {
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || se.scrollTop || 0),
        scrollHeight: Math.round(Math.max(se.scrollHeight || 0, document.body ? document.body.scrollHeight : 0)),
        viewportHeight: window.innerHeight,
        container: container ? { scrollTop: Math.round(container.scrollTop), scrollHeight: Math.round(container.scrollHeight), clientHeight: container.clientHeight } : null,
      };
    }

    function pageScrollState() {
      const se = document.scrollingElement || document.documentElement;
      return {
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || se.scrollTop || 0),
        scrollHeight: Math.round(Math.max(se.scrollHeight || 0, document.body ? document.body.scrollHeight : 0)),
        viewportHeight: window.innerHeight,
        container: null,
      };
    }

    function pageWheelCenter() {
      return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
    }

    function pageViewportInfo() {
      const se = document.scrollingElement || document.documentElement;
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollHeight: Math.max(se.scrollHeight || 0, document.body ? document.body.scrollHeight : 0),
        dpr: window.devicePixelRatio || 1,
      };
    }

    function pageWaitCondition(arg) {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] || {};
      const checks = {};
      let matched = true;
      if (arg && arg.selector) {
        let el = null;
        try { el = document.querySelector(arg.selector); } catch (e) { throw new Error("selector 无效：" + e.message); }
        checks.selector = !!el;
        matched = matched && !!el;
      }
      if (arg && arg.ref) {
        const ref = String(arg.ref).replace(/^@/, "");
        const el = S.byRef && S.byRef.get ? S.byRef.get(ref) : null;
        const found = !!el && el.isConnected;
        checks.ref = found;
        matched = matched && found;
      }
      if (arg && arg.text) {
        const hay = String((document.body && document.body.innerText) || document.body && document.body.textContent || "");
        const found = hay.includes(String(arg.text));
        checks.text = found;
        matched = matched && found;
      }
      if (arg && arg.urlContains) {
        const found = location.href.includes(String(arg.urlContains));
        checks.url = found;
        matched = matched && found;
      }
      return { matched: matched, checks: checks, url: location.href, title: document.title, readyState: document.readyState };
    }

    function pageEval(arg) {
      function safe(value) {
        try {
          const encoded = JSON.stringify(value);
          return encoded === undefined ? String(value) : encoded.slice(0, 200000);
        } catch (e) {
          return String(value).slice(0, 200000);
        }
      }
      try {
        const fn = new Function("return (" + String(arg && arg.expression ? arg.expression : "") + ");");
        const value = fn();
        if (value && typeof value.then === "function") {
          return value.then(function (v) { return { ok: true, result: safe(v) }; }).catch(function (e) { return { ok: false, error: String((e && e.message) || e) }; });
        }
        return { ok: true, result: safe(value) };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    function pageUpload(arg) {
      const KEY = Symbol.for("dsh.sidebarBrowser.state");
      const S = window[KEY] ?? (window[KEY] = { seq: 0, byRef: new Map(), refOf: new WeakMap(), mutations: 0, observer: null, lastOp: null });
      let el = null;
      if (arg && arg.ref) {
        const ref = String(arg.ref).replace(/^@/, "");
        el = S.byRef.get(ref) || null;
        if (!el) throw new Error("引用 " + ref + " 已失效，请重新 snapshot。");
      }
      if (!el && arg && arg.selector) {
        try { el = document.querySelector(arg.selector); } catch (e) { throw new Error("selector 无效：" + e.message); }
      }
      if (!el) throw new Error("未找到上传控件");
      if (el.tagName !== "INPUT" || String(el.getAttribute("type") || "").toLowerCase() !== "file") throw new Error("目标不是 <input type=file>");
      const bin = atob(String(arg && arg.base64 ? arg.base64 : ""));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], String(arg && arg.name ? arg.name : "upload.bin"), { type: String(arg && arg.type ? arg.type : "application/octet-stream") });
      const dt = new DataTransfer();
      dt.items.add(file);
      el.files = dt.files;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { tag: "input", files: [file.name], size: file.size };
    }

    async function pageDownload(arg) {
      const url = String(arg && arg.url ? arg.url : "");
      const maxBytes = Number(arg && arg.maxBytes) || 32 * 1024 * 1024;
      let res;
      try {
        res = await fetch(url, { credentials: "include" });
      } catch (e) {
        throw new Error("页面内 fetch 失败（可能是跨域或网络限制）：" + String((e && e.message) || e));
      }
      if (!res.ok) throw new Error("HTTP " + res.status);
      const buf = await res.arrayBuffer();
      if (buf.byteLength > maxBytes) throw new Error("文件超过大小上限 " + maxBytes + " 字节");
      const bytes = new Uint8Array(buf);
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      return { base64: btoa(bin), bytes: bytes.length, contentType: res.headers.get("content-type") || "", url: res.url || url };
    }

    // ---------------------------------------------------------------------
    // Target resolution & native input
    // ---------------------------------------------------------------------

    async function ensureTarget(ctx, sessionId, tabId) {
      const mounted = mountedSession(ctx);
      if (!mounted) throw new Error("右侧栏当前没有显示任何会话；请先打开对应会话并展开侧栏浏览器。");
      if (mounted !== sessionId)
        throw new Error("当前界面显示的是会话 " + mounted + "，不是调用会话 " + sessionId + "；请先切换到该会话再操作内置浏览器。");
      const tabs = browserTabs(ctx, sessionId);
      if (tabs.length === 0) throw new Error("当前会话没有内置浏览器标签；请先用 builtin_browser_open 打开网址。");
      let tab = null;
      if (tabId) {
        tab = tabs.find((t) => tabIdOf(t) === tabId) || null;
        if (!tab) throw new Error("未找到内置浏览器标签 " + tabId + "；请先用 status/tabs 查看当前标签。");
      } else {
        const active = activeTabId(ctx);
        tab = (active && tabs.find((t) => tabIdOf(t) === active)) || tabs[tabs.length - 1];
      }
      const targetTabId = tabIdOf(tab);
      const active = activeTabId(ctx);
      if (active !== targetTabId && typeof ctx.sidebarRight.focus === "function") {
        try { ctx.sidebarRight.focus(targetTabId); } catch {}
      }
      if (sidebarExpanded(ctx) === false && typeof ctx.sidebarRight.toggleExpanded === "function") {
        try { ctx.sidebarRight.toggleExpanded(); } catch {}
      }
      let webview = null;
      for (let i = 0; i < 25; i++) {
        webview = findWebview(sessionId, targetTabId);
        if (webview) break;
        await sleep(80);
      }
      if (!webview) throw new Error("标签 " + targetTabId + " 的浏览器视图尚未挂载（可能未激活或正在加载）；请稍后重试，或先聚焦该标签。");
      return { tab, tabId: targetTabId, webview };
    }

    async function inPage(webview, fn, arg, timeoutMs, userGesture) {
      const source = "(" + fn.toString() + ")(" + JSON.stringify(arg === undefined ? null : arg) + ")";
      const ms = timeoutMs || 15000;
      return withTimeout(
        Promise.resolve().then(() => webview.executeJavaScript(source, !!userGesture)),
        ms,
        "页面脚本",
      );
    }

    function sendInput(webview, event) {
      if (typeof webview.sendInputEvent !== "function") throw new Error("当前 webview 不支持 sendInputEvent");
      webview.sendInputEvent(event);
    }

    const KEY_MAP = {
      enter: "Enter", return: "Enter", tab: "Tab", escape: "Escape", esc: "Escape",
      backspace: "Backspace", delete: "Delete", arrowup: "Up", up: "Up", arrowdown: "Down",
      down: "Down", arrowleft: "Left", left: "Left", arrowright: "Right", right: "Right",
      pageup: "PageUp", pagedown: "PageDown", home: "Home", end: "End", space: "Space", " ": "Space",
    };

    function keyCodeOf(key) {
      const raw = String(key || "");
      const mapped = KEY_MAP[raw.toLowerCase()];
      if (mapped) return mapped;
      if (Array.from(raw).length === 1) return raw;
      throw new Error("不支持的按键：" + key);
    }

    function nativePress(webview, key) {
      const code = keyCodeOf(key);
      sendInput(webview, { type: "keyDown", keyCode: code });
      if (code.length === 1 || code === "Space") sendInput(webview, { type: "char", keyCode: code === "Space" ? " " : code });
      sendInput(webview, { type: "keyUp", keyCode: code });
    }

    function nativeClick(webview, x, y, doubleClick) {
      sendInput(webview, { type: "mouseMove", x: x, y: y });
      sendInput(webview, { type: "mouseDown", x: x, y: y, button: "left", clickCount: 1 });
      sendInput(webview, { type: "mouseUp", x: x, y: y, button: "left", clickCount: 1 });
      if (doubleClick) {
        sendInput(webview, { type: "mouseDown", x: x, y: y, button: "left", clickCount: 2 });
        sendInput(webview, { type: "mouseUp", x: x, y: y, button: "left", clickCount: 2 });
      }
    }

    // ---------------------------------------------------------------------
    // Commands
    // ---------------------------------------------------------------------

    function statusValue(ctx) {
      const mounted = mountedSession(ctx) || "";
      const tabs = mounted
        ? browserTabs(ctx, mounted).map((tab) => {
            const id = tabIdOf(tab);
            const webview = findWebview(mounted, id);
            return {
              tabId: id,
              ...(webview ? webviewFacts(webview) : {}),
              url: webview ? (webviewFacts(webview).url ?? null) : null,
              title: webview ? (webviewFacts(webview).title ?? null) : null,
              visible: webview ? isVisible(webview) : false,
              active: activeTabId(ctx) === id,
            };
          })
        : [];
      return {
        connected: true,
        version: VERSION,
        platform: platformOf(),
        sessionId: mounted,
        expanded: sidebarExpanded(ctx),
        fullscreen: sidebarFullscreen(ctx),
        tabs: tabs,
      };
    }

    async function cmdOpen(ctx, cmd) {
      const url = String((cmd.args && cmd.args.url) || "");
      if (!/^https?:\/\//i.test(url)) throw new Error("open 只支持 http(s) 网址");
      const mounted = mountedSession(ctx);
      if (!mounted) throw new Error("右侧栏当前没有显示任何会话；请先打开会话。");
      if (mounted !== cmd.sessionId)
        throw new Error("当前界面显示的是会话 " + mounted + "，不是调用会话 " + cmd.sessionId + "；请先切换到该会话。");
      const before = new Set(browserTabs(ctx, cmd.sessionId).map(tabIdOf));
      ctx.sidebarRight.openTab("browser", { params: { url: url } });
      let created = null;
      for (let i = 0; i < 80; i++) {
        created = browserTabs(ctx, cmd.sessionId).find((t) => !before.has(tabIdOf(t)));
        if (created) break;
        await sleep(80);
      }
      if (!created) {
        // openTab may have focused an existing tab with the same URL.
        const active = activeTabId(ctx);
        const tabs = browserTabs(ctx, cmd.sessionId);
        created = (active && tabs.find((t) => tabIdOf(t) === active)) || tabs[tabs.length - 1] || null;
      }
      if (!created) throw new Error("侧栏没有打开新的浏览器标签（侧栏可能未启用内置浏览器）");
      const tabId = tabIdOf(created);
      let webview = null;
      for (let i = 0; i < 60; i++) {
        webview = findWebview(cmd.sessionId, tabId);
        if (webview) break;
        await sleep(80);
      }
      await sleep(250);
      const facts = webview ? webviewFacts(webview, url) : { url: url };
      return {
        opened: true,
        tabId: tabId,
        ...facts,
        url: facts.url || url,
      };
    }

    async function cmdTabs(ctx, cmd) {
      const action = (cmd.args && cmd.args.action) || "list";
      const mounted = mountedSession(ctx);
      if (action === "list") {
        const tabs = mounted
          ? browserTabs(ctx, mounted).map((tab) => {
              const id = tabIdOf(tab);
              const webview = findWebview(mounted, id);
              const facts = webview ? webviewFacts(webview) : {};
              return {
                tabId: id,
                url: facts.url ?? null,
                title: facts.title ?? null,
                visible: webview ? isVisible(webview) : false,
                active: activeTabId(ctx) === id,
              };
            })
          : [];
        return {
          action: "list",
          sessionId: mounted || "",
          expanded: sidebarExpanded(ctx),
          fullscreen: sidebarFullscreen(ctx),
          activeTabId: activeTabId(ctx),
          tabs: tabs,
        };
      }
      if (!mounted) throw new Error("右侧栏当前没有显示任何会话。");
      if (mounted !== cmd.sessionId)
        throw new Error("当前界面显示的是会话 " + mounted + "，不是调用会话 " + cmd.sessionId + "；请先切换到该会话。");
      const tabId = cmd.args && cmd.args.tabId;
      if (action === "focus") {
        if (!tabId) throw new Error("focus 需要 tabId");
        const tabs = browserTabs(ctx, cmd.sessionId);
        if (!tabs.some((t) => tabIdOf(t) === tabId)) throw new Error("未找到标签 " + tabId);
        ctx.sidebarRight.focus(tabId);
        await sleep(200);
        return { action: "focus", tabId: tabId, expanded: sidebarExpanded(ctx) };
      }
      if (action === "close") {
        if (!tabId) throw new Error("close 需要 tabId");
        const tabs = browserTabs(ctx, cmd.sessionId);
        if (!tabs.some((t) => tabIdOf(t) === tabId)) throw new Error("未找到标签 " + tabId);
        ctx.sidebarRight.close(tabId);
        await sleep(150);
        return { action: "close", tabId: tabId };
      }
      if (action === "show" || action === "hide") {
        if (typeof ctx.sidebarRight.isExpanded !== "function" || typeof ctx.sidebarRight.toggleExpanded !== "function")
          throw new Error("当前 DSH 版本不支持侧栏展开/收起控制");
        const expanded = ctx.sidebarRight.isExpanded() === true;
        if ((action === "show" && !expanded) || (action === "hide" && expanded)) ctx.sidebarRight.toggleExpanded();
        await sleep(200);
        return { action: action, expanded: ctx.sidebarRight.isExpanded() === true };
      }
      if (action === "fullscreen" || action === "exit_fullscreen") {
        if (typeof ctx.sidebarRight.enterFullscreen !== "function" || typeof ctx.sidebarRight.exitFullscreen !== "function")
          throw new Error("当前 DSH 版本不支持侧栏全屏控制");
        const before = typeof ctx.sidebarRight.isFullscreen === "function" ? ctx.sidebarRight.isFullscreen() === true : false;
        const want = action === "fullscreen";
        if (want !== before) {
          if (want) ctx.sidebarRight.enterFullscreen();
          else ctx.sidebarRight.exitFullscreen();
        }
        await sleep(200);
        return {
          action: action,
          fullscreen: typeof ctx.sidebarRight.isFullscreen === "function" ? ctx.sidebarRight.isFullscreen() === true : want,
          expanded: sidebarExpanded(ctx),
        };
      }
      throw new Error("未知 tabs action：" + action);
    }

    async function runCommand(ctx, cmd) {
      const action = cmd.action;
      if (action === "status") return statusValue(ctx);
      if (action === "open") return cmdOpen(ctx, cmd);
      if (action === "tabs") return cmdTabs(ctx, cmd);

      const target = await ensureTarget(ctx, cmd.sessionId, cmd.tabId);
      const tab = target.tab;
      const tabId = target.tabId;
      const webview = target.webview;
      const args = cmd.args || {};

      if (action === "snapshot") {
        const value = await inPage(webview, pageSnapshot, { maxNodes: args.maxNodes }, 20000);
        return { tabId: tabId, ...webviewFacts(webview), ...value };
      }

      if (action === "read") {
        const value = await inPage(webview, pageRead, { ref: args.ref, selector: args.selector, mode: args.mode, maxChars: args.maxChars }, 20000);
        return { tabId: tabId, ...value };
      }

      if (action === "click") {
        const located = await inPage(webview, pageLocate, args, 15000);
        let usedNativeInput = false;
        try {
          nativeClick(webview, located.x, located.y, args.doubleClick === true);
          usedNativeInput = true;
        } catch (e) {
          await inPage(webview, pageJsClick, null, 10000);
        }
        await sleep(args.doubleClick === true ? 500 : 350);
        let after = null;
        try { after = await inPage(webview, pageAfter, null, 8000); } catch (e) { after = null; }
        const facts = webviewFacts(webview);
        return {
          tabId: tabId,
          clicked: true,
          usedNativeInput: usedNativeInput,
          ...located,
          ...facts,
          ...(after || {}),
          observed: after && after.observed ? after.observed : null,
        };
      }

      if (action === "type") {
        const typed = await inPage(webview, pageType, { ref: args.ref, selector: args.selector, text: args.text, clear: args.clear !== false }, 15000);
        if (args.submit === true) {
          try { nativePress(webview, "Enter"); } catch (e) { await inPage(webview, pageDispatchKey, { key: "Enter" }, 8000); }
          await sleep(450);
        } else {
          await sleep(150);
        }
        let after = null;
        try { after = await inPage(webview, pageAfter, null, 8000); } catch (e) { after = null; }
        const facts = webviewFacts(webview);
        return {
          tabId: tabId,
          typed: true,
          ...typed,
          ...facts,
          ...(after || {}),
          observed: after && after.observed ? after.observed : null,
        };
      }

      if (action === "press") {
        let usedNativeInput = false;
        try {
          nativePress(webview, args.key);
          usedNativeInput = true;
        } catch (e) {
          await inPage(webview, pageDispatchKey, { key: args.key }, 8000);
        }
        await sleep(200);
        const facts = webviewFacts(webview);
        return { tabId: tabId, pressed: true, key: args.key, usedNativeInput: usedNativeInput, ...facts };
      }

      if (action === "scroll") {
        if (args.selector || args.to === "top" || args.to === "bottom") {
          const value = await inPage(webview, pageScroll, args, 15000);
          return { tabId: tabId, ...value, ...webviewFacts(webview) };
        }
        let value = null;
        try {
          const center = await inPage(webview, pageWheelCenter, null, 8000);
          const amount = Number(args.amountPx) || 600;
          const deltaY = (args.direction === "up" ? -1 : 1) * amount;
          sendInput(webview, { type: "mouseMove", x: center.x, y: center.y });
          sendInput(webview, { type: "mouseWheel", x: center.x, y: center.y, deltaX: 0, deltaY: deltaY, canScroll: true });
          await sleep(350);
          value = await inPage(webview, pageScrollState, null, 8000);
        } catch (e) {
          value = await inPage(webview, pageScroll, args, 15000);
        }
        return { tabId: tabId, ...value, ...webviewFacts(webview) };
      }

      if (action === "hover") {
        const located = await inPage(webview, pageLocate, { ref: args.ref, selector: args.selector, x: args.x, y: args.y }, 15000);
        try { sendInput(webview, { type: "mouseMove", x: located.x, y: located.y }); } catch (e) {}
        await sleep(150);
        return { tabId: tabId, hovered: true, ...located, ...webviewFacts(webview) };
      }

      if (action === "wait") {
        const started = Date.now();
        const timeoutMs = Number(args.timeoutMs) || 10000;
        let last = null;
        while (true) {
          try {
            last = await inPage(webview, pageWaitCondition, args, 8000);
          } catch (e) {
            last = { matched: false, error: messageOf(e) };
          }
          const facts = webviewFacts(webview);
          if (args.urlContains && typeof facts.url === "string" && facts.url.includes(args.urlContains)) {
            last = { ...(last || {}), matched: true, url: facts.url, title: facts.title || (last && last.title) || "" };
          }
          if (last && last.matched) {
            return { tabId: tabId, matched: true, elapsedMs: Date.now() - started, ...last, ...facts };
          }
          if (Date.now() - started >= timeoutMs) break;
          await sleep(250);
        }
        const facts = webviewFacts(webview);
        return { tabId: tabId, matched: false, timedOut: true, elapsedMs: Date.now() - started, ...(last || {}), ...facts };
      }

      if (action === "screenshot") {
        await sleep(150);
        const facts = webviewFacts(webview);
        let fullPageFill = null;
        let fullPageTruncated = false;
        if (args.fullPage === true) {
          try {
            const info = await inPage(webview, pageViewportInfo, null, 8000);
            const viewportWidth = info && info.width ? Number(info.width) : 0;
            const scrollHeight = info && info.scrollHeight ? Number(info.scrollHeight) : 0;
            if (viewportWidth > 0 && scrollHeight > 0) {
              let zoom = 1;
              try { zoom = typeof webview.getZoomFactor === "function" ? Number(webview.getZoomFactor()) || 1 : 1; } catch {}
              const width = Math.max(320, Math.round(viewportWidth * zoom));
              const height = Math.min(Math.max(Math.round(scrollHeight), 320), 20000);
              fullPageTruncated = scrollHeight > 20000;
              const style = webview.style;
              fullPageFill = { width: style.width, height: style.height, flex: style.flex, minWidth: style.minWidth, minHeight: style.minHeight, maxWidth: style.maxWidth, maxHeight: style.maxHeight };
              style.width = width + "px";
              style.height = Math.round(height * zoom) + "px";
              style.flex = "0 0 auto";
              style.minWidth = "0";
              style.minHeight = "0";
              style.maxWidth = "none";
              style.maxHeight = "none";
              await sleep(250);
            }
          } catch (e) {
            fullPageFill = null;
          }
        }
        let image;
        try {
          if (typeof webview.capturePage !== "function") throw new Error("native guest exposes no capturePage");
          image = await withTimeout(Promise.resolve().then(() => webview.capturePage()), 5000, "截图");
        } catch (e) {
          throw new Error("截图失败：请确认该标签在右侧栏当前可见、DSH 窗口未最小化。（" + messageOf(e) + "）");
        } finally {
          if (fullPageFill) {
            const style = webview.style;
            style.width = fullPageFill.width;
            style.height = fullPageFill.height;
            style.flex = fullPageFill.flex;
            style.minWidth = fullPageFill.minWidth;
            style.minHeight = fullPageFill.minHeight;
            style.maxWidth = fullPageFill.maxWidth;
            style.maxHeight = fullPageFill.maxHeight;
          }
        }
        if (!image || (typeof image.isEmpty === "function" && image.isEmpty())) throw new Error("截图失败：页面未渲染（标签可能不可见或窗口被最小化）");
        let output = image;
        let width = image.getSize().width;
        const maxBase64 = 8 * 1024 * 1024;
        try {
          const dataUrl = image.toDataURL();
          if (dataUrl && dataUrl.length - dataUrl.indexOf(",") - 1 > maxBase64 && typeof image.resize === "function") {
            for (const candidate of [1400, 1200, 1000, 800, 640]) {
              if (width <= candidate) break;
              output = image.resize({ width: candidate, quality: "good" });
              width = output.getSize().width;
              const probe = output.toDataURL();
              if (probe.length - probe.indexOf(",") - 1 <= maxBase64) break;
            }
          }
        } catch (e) {}
        const outUrl = output.toDataURL();
        const base64 = outUrl.slice(outUrl.indexOf(",") + 1);
        if (!base64) throw new Error("截图数据为空");
        const size = output.getSize();
        return {
          tabId: tabId,
          base64: base64,
          width: size.width,
          height: size.height,
          url: facts.url || "",
          title: facts.title || "",
          fullPage: args.fullPage === true,
          fullPageTruncated: fullPageTruncated,
        };
      }

      if (action === "eval") {
        const value = await inPage(webview, pageEval, { expression: args.expression }, 25000);
        return { tabId: tabId, ...(value || { ok: false, error: "无结果" }), url: webviewFacts(webview).url || "" };
      }

      if (action === "upload") {
        const value = await inPage(
          webview,
          pageUpload,
          { ref: args.ref, selector: args.selector, name: args.name, type: args.type, base64: args.base64 },
          30000,
        );
        return { tabId: tabId, uploaded: true, ...value };
      }

      if (action === "download") {
        const value = await inPage(webview, pageDownload, { url: args.url, maxBytes: args.maxBytes }, 55000);
        return { tabId: tabId, ...value };
      }

      throw new Error("未知操作：" + action);
    }

    // ---------------------------------------------------------------------
    // Bridge loop
    // ---------------------------------------------------------------------

    function collectReport(ctx) {
      const mounted = mountedSession(ctx) || "";
      const tabs = mounted
        ? browserTabs(ctx, mounted).map((tab) => {
            const id = tabIdOf(tab);
            const webview = findWebview(mounted, id);
            const facts = webview ? webviewFacts(webview) : {};
            return {
              tabId: id,
              url: facts.url ?? null,
              title: facts.title ?? null,
              visible: webview ? isVisible(webview) : false,
              active: activeTabId(ctx) === id,
            };
          })
        : [];
      return {
        clientId: page.clientId,
        version: VERSION,
        platform: platformOf(),
        sessionId: mounted,
        expanded: sidebarExpanded(ctx) === true,
        fullscreen: sidebarFullscreen(ctx) === true,
        tabs: tabs,
      };
    }

    async function postJson(url, body) {
      const res = await fetch(url, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 404) {
        const error = new Error("HTTP 404");
        error.hostGone = true;
        throw error;
      }
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json().catch(() => ({}));
    }

    function enqueue(ctx, cmd) {
      page.chain = (page.chain || Promise.resolve())
        .then(async () => {
          let ok = false;
          let value = null;
          let error;
          try {
            value = await runCommand(ctx, cmd);
            ok = true;
          } catch (e) {
            error = messageOf(e);
          }
          try {
            await postJson("/sidebar-browser/result", { token: cmd.token, ok: ok, value: value, error: error });
          } catch {}
        })
        .catch(() => {});
      return page.chain;
    }

    return {
      inject: ["sidebarRight"],
      apply(ctx) {
        page.hostGone = false;
        const myEpoch = ++page.epoch;
        if (page.timer !== undefined) clearTimeout(page.timer);
        if (page.rearmTimer !== undefined) {
          clearTimeout(page.rearmTimer);
          page.rearmTimer = undefined;
        }

        const startLoop = () => {
          if (page.hostGone || page.epoch !== myEpoch) return;
          const running = globalThis[LOOP_KEY];
          if (running && running.epoch === myEpoch && running.alive) return;
          if (running) {
            running.alive = false;
            clearTimeout(running.timer);
          }
          const state = { epoch: myEpoch, alive: true, timer: undefined };
          globalThis[LOOP_KEY] = state;
          const tick = async () => {
            if (!state.alive || page.epoch !== myEpoch) return;
            let stopped = false;
            try {
              const report = collectReport(ctx);
              const body = await postJson("/sidebar-browser/poll", report);
              if (!state.alive || page.epoch !== myEpoch) return;
              const commands = Array.isArray(body && body.commands) ? body.commands : [];
              for (const cmd of commands) {
                if (cmd && typeof cmd.token === "string" && typeof cmd.action === "string") enqueue(ctx, cmd);
              }
            } catch (e) {
              if (e && e.hostGone) {
                page.hostGone = true;
                stopped = true;
                state.alive = false;
                clearTimeout(state.timer);
              } else {
                warnOnce("bridge poll: " + messageOf(e));
              }
            }
            if (!state.alive || page.epoch !== myEpoch) return;
            state.timer = setTimeout(tick, stopped ? 2000 : POLL_INTERVAL_MS);
          };
          tick();
        };

        ctx.effect(
          () => {
            startLoop();
            return () => {
              const running = globalThis[LOOP_KEY];
              if (running && running.epoch === myEpoch) {
                running.alive = false;
                clearTimeout(running.timer);
                if (globalThis[LOOP_KEY] === running) delete globalThis[LOOP_KEY];
              }
              if (page.rearmTimer !== undefined) clearTimeout(page.rearmTimer);
              page.rearmTimer = setTimeout(() => {
                page.rearmTimer = undefined;
                if (page.epoch === myEpoch) startLoop();
              }, 400);
            };
          },
          "sidebar-browser: poll loop",
        );
      },
      __test: {
        pageSnapshot,
        pageRead,
        pageLocate,
        pageAfter,
        pageJsClick,
        pageType,
        pageScroll,
        pageScrollState,
        pageWaitCondition,
        pageEval,
        pageUpload,
        pageDownload,
        mountedSession,
        browserTabs,
      },
    };
  },
});
