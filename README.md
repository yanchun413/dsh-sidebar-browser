# dsh-sidebar-browser

Let **DeepSeek Harness (DSH)** agents operate the **built-in right-sidebar Browser** (Electron `<webview>` on Desktop): read pages, click, type, scroll, screenshot, upload/download files, run page snippets.

- Controls DSH's own sidebar browser, not the user's Chrome/Edge; no extra browser window.
- **No host patch**, no DSH program-file changes; uses public DSH plugin APIs and Electron webview APIs.
- Zero dependencies, no build step, no Playwright/Puppeteer.

## Tools

| Tool | Purpose |
| --- | --- |
| `builtin_browser_status` | Connection, mounted session, sidebar state, open tabs (tabId/url/title/visible/active) |
| `builtin_browser_open` | Open an http(s) URL in the current session's sidebar browser (new tab) |
| `builtin_browser_tabs` | Tabs: `list / focus / close / show / hide / fullscreen / exit_fullscreen` |
| `builtin_browser_snapshot` | Semantic snapshot with `e1, e2…` refs for interactive elements, viewport/scroll info, `[offscreen]` markers |
| `builtin_browser_read` | Read page or a specific element: `text / markdown / html` with `ref` or `selector` |
| `builtin_browser_click` | Click by `ref / selector / text / x,y`; scrolls into view; returns URL/title/DOM changes |
| `builtin_browser_type` | Fill input/textarea/select (input/change events, React-compatible); `clear`, `submit` |
| `builtin_browser_press` | Send keys: Enter/Tab/Esc/arrows/PageUp/PageDown/single chars |
| `builtin_browser_scroll` | Scroll with `direction` + `amountPx`, or `to: top/bottom`, or inner container `selector` |
| `builtin_browser_hover` | Hover an element (`ref / selector / x,y`) |
| `builtin_browser_wait` | Wait for `selector / ref / text / urlContains`; returns `matched:false` on timeout |
| `builtin_browser_screenshot` | PNG screenshot (viewport; `fullPage:true` attempts full page); attached to the chat as an image |
| `builtin_browser_eval` | Evaluate a JS expression or IIFE in the page and return JSON (enabled by default) |
| `builtin_browser_upload` | Fill a page `<input type=file>` from a local path (≤ 32 MB) |
| `builtin_browser_download` | Download a URL using the page session and save locally (≤ 32 MB) |

## Install

From npm:

```sh
dsh plugin --profile desktop add @yanchun413/dsh-sidebar-browser
```

From GitHub (package at repository root):

```sh
dsh plugin --profile desktop add github:yanchun413/dsh-sidebar-browser
```

Restart DSH afterwards. On success the host writes `data/runtime.json` (DSH pid, 15 tool names, version) and `data/events.log` for diagnostics.

### 在 DSH 插件商店「发现」里安装

在 DSH 中打开 **设置 → 插件 → 实验性插件 → 自定义插件索引**，然后在插件页「发现」→ **添加索引源**，粘贴：

```text
https://raw.githubusercontent.com/yanchun413/dsh-sidebar-browser/master/index.json
```

搜索 `dsh-sidebar-browser` 即可安装（索引里的来源为 GitHub 仓库 commit）。插件图标与条目信息也在本仓库 `index.json` 和 `icons/` 中维护。

## Usage

1. In a DSH conversation ask: “用内置浏览器打开 https://example.com ，快照页面并截图”.
2. The agent calls `builtin_browser_open` → `builtin_browser_snapshot` / `builtin_browser_screenshot`.
3. Continue with `ref` (`e12`), CSS selector, visible text or coordinates.
4. Tools operate on the session that calls them; the DSH UI must currently show that session (the sidebar browser is only controllable while mounted on screen).
5. Screenshots need the target tab visible in the right sidebar (the plugin focuses it and expands the sidebar, but a minimized window cannot be captured and reports a clear error).

## How it works

- **Host half** (`index.js`): registers the `builtin_browser_*` tools and same-origin routes `/sidebar-browser/poll`, `/result`, `/status` via `ctx.webServer.register` (`auth: 'required'`); manages the command queue, tokens, timeouts and session matching; saves screenshots through DSH's attachments service.
- **Client half** (`client.js`, `dsh.client`): runs in the DSH GUI page, polls every 250 ms with the mounted session and sidebar tabs, claims commands, locates `[data-sidebar-right-tab]` → `webview[data-sidebar-browser-frame]`, and drives it with `executeJavaScript` / `sendInputEvent` / `capturePage` / `getURL`.
- Page scripts are self-contained functions injected with `executeJavaScript`; refs map to elements through a `WeakMap` and expire on the next snapshot.
- Client identity/state live on page-level symbols so a plugin hot reload resumes polling automatically.

## Security and boundaries

- Routes use DSH `auth: 'required'` with same-origin and JSON content-type checks.
- Only the built-in sidebar browser is touched; no system browser or browser profile directories.
- `open` only accepts http/https URLs (including loopback).
- Page content is untrusted data; `builtin_browser_eval` is enabled by default — confirm before running page scripts from untrusted sources.
- `dsh web` uses a cross-origin sandboxed iframe and cannot be scripted cross-origin; this plugin targets DSH Desktop Electron `<webview>`.
- Depends on DSH internal DOM hooks (`[data-sidebar-right-session]`, `[data-sidebar-right-tab]`, `[data-sidebar-browser-frame]`) and the public `ctx.sidebarRight` service; tested against DSH Desktop 0.3.0-rc.4.

## Layout

```text
dsh-sidebar-browser/
├─ index.js        Host half: tools, routes, attachments, logs
├─ bridge.js       Command queue / polling / timeouts / session match (pure Node)
├─ client.js       Client half: polling, sidebar DOM, page scripts, native input, screenshots
├─ package.json
├─ cordis.patch.yml
├─ tests/          node:test (bridge / host / client module load) + demo.html
└─ LICENSE (MIT)
```

## Tests

```sh
node --test tests/*.test.mjs
```

Covers bridge poll/result/timeout/stale client/session match, host registration of 15 tools and HTTP routes, screenshot attachment, session isolation, argument validation, client module loading, plus page scripts verified against a real Edge page (snapshot/read/click/type/scroll/wait/upload/download/shadow DOM).

## License

MIT
