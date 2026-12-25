import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { apply } from "../index.js";

function makeCtx() {
  const routes = new Map();
  const tools = new Map();
  const cleanups = [];
  const savedImages = [];
  const ctx = {
    webServer: {
      register({ path: routePath, handler }) {
        routes.set(routePath, handler);
        return () => routes.delete(routePath);
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") cleanups.push(dispose);
      return () => {};
    },
    get(name) {
      if (name === "attachments") {
        return {
          async saveImage({ data, mediaType, name }) {
            savedImages.push({ data, mediaType, name });
            return { attachmentId: "att-1", mediaType, bytes: data.length, width: 10, height: 20, name };
          },
        };
      }
      return undefined;
    },
    logger: { info() {}, warn() {}, debug() {} },
  };
  return { ctx, routes, tools, cleanups, savedImages };
}

test("Host 半：注册路由与 15 个工具，桥接轮询/结果/附件/会话隔离", async (t) => {
  const { ctx, routes, tools, cleanups, savedImages } = makeCtx();
  apply(ctx);

  assert.equal(tools.size, 15);
  for (const name of [
    "builtin_browser_status",
    "builtin_browser_open",
    "builtin_browser_tabs",
    "builtin_browser_snapshot",
    "builtin_browser_read",
    "builtin_browser_click",
    "builtin_browser_type",
    "builtin_browser_press",
    "builtin_browser_scroll",
    "builtin_browser_hover",
    "builtin_browser_wait",
    "builtin_browser_screenshot",
    "builtin_browser_eval",
    "builtin_browser_upload",
    "builtin_browser_download",
  ])
    assert.ok(tools.has(name), "missing tool " + name);

  const server = http.createServer((req, res) => {
    const routePath = new URL(req.url, "http://localhost").pathname;
    const handler = routes.get(routePath);
    if (!handler) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (const dispose of cleanups) {
      try {
        dispose();
      } catch {}
    }
  });

  const exec = (sessionId) => ({ agent: { session: { id: sessionId } }, signal: undefined });

  // 没有客户端时状态为未连接
  const offline = await tools.get("builtin_browser_status").execute({}, exec("S1"));
  assert.equal(offline.connected, false);
  assert.match(offline.message, /未连接/);

  // 启动模拟 GUI 客户端
  const commandLog = [];
  let stopped = false;
  const clientLoop = (async () => {
    while (!stopped) {
      try {
        const res = await fetch(base + "/sidebar-browser/poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            clientId: "test-client",
            version: "0.1.0",
            platform: "desktop",
            sessionId: "S1",
            expanded: true,
            fullscreen: false,
            tabs: [{ tabId: "t1", url: "https://example.com/", title: "Example", visible: true, active: true }],
          }),
        });
        const body = await res.json();
        for (const cmd of body.commands || []) {
          commandLog.push(cmd);
          let reply;
          if (cmd.action === "open") {
            reply = { ok: true, value: { opened: true, tabId: "t1", url: cmd.args.url, title: "Example" } };
          } else if (cmd.action === "snapshot") {
            reply = {
              ok: true,
              value: { url: "https://example.com/", title: "Example", generation: 1, count: 1, total: 1, truncated: false, text: "URL: https://example.com/\n[e1] <button> \"Go\"" },
            };
          } else if (cmd.action === "screenshot") {
            reply = {
              ok: true,
              value: { base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), width: 640, height: 480, url: "https://example.com/", title: "Example" },
            };
          } else if (cmd.action === "tabs") {
            reply = { ok: true, value: { action: "list", sessionId: "S1", expanded: true, fullscreen: false, activeTabId: "t1", tabs: [{ tabId: "t1", active: true, visible: true, url: "https://example.com/", title: "Example" }] } };
          } else {
            reply = { ok: false, error: "unexpected " + cmd.action };
          }
          await fetch(base + "/sidebar-browser/result", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: cmd.token, ok: reply.ok, value: reply.value, error: reply.error }),
          });
        }
      } catch {}
      await delay(20);
    }
  })();

  for (let i = 0; i < 50; i++) {
    const s = await tools.get("builtin_browser_status").execute({}, exec("S1"));
    if (s.connected) break;
    await delay(30);
  }
  const online = await tools.get("builtin_browser_status").execute({}, exec("S1"));
  assert.equal(online.connected, true);
  assert.equal(online.mounted, true);
  assert.equal(online.tabs[0].tabId, "t1");

  // open
  const opened = await tools.get("builtin_browser_open").execute({ url: "https://example.com/page" }, exec("S1"));
  assert.equal(opened.opened, true);
  assert.equal(opened.tabId, "t1");
  assert.equal(commandLog.at(-1).action, "open");
  assert.equal(commandLog.at(-1).sessionId, "S1");
  assert.equal(commandLog.at(-1).args.url, "https://example.com/page");

  // 非法网址在 Host 侧被拒绝
  await assert.rejects(tools.get("builtin_browser_open").execute({ url: "file:///etc/passwd" }, exec("S1")), /http/);

  // snapshot
  const snap = await tools.get("builtin_browser_snapshot").execute({}, exec("S1"));
  assert.equal(snap.count, 1);
  assert.equal(commandLog.at(-1).action, "snapshot");
  const snapRender = tools.get("builtin_browser_snapshot").output.render({}, snap);
  assert.match(snapRender[0].text, /\[e1\]/);

  // tabs list
  const tabs = await tools.get("builtin_browser_tabs").execute({}, exec("S1"));
  assert.equal(tabs.tabs.length, 1);
  assert.match(tools.get("builtin_browser_tabs").output.render({}, tabs)[0].text, /t1/);

  // screenshot 走附件服务，render 返回图片块
  const shot = await tools.get("builtin_browser_screenshot").execute({}, exec("S1"));
  assert.equal(shot.image.attachmentId, "att-1");
  assert.equal(savedImages.length, 1);
  assert.equal(savedImages[0].data.length, 4);
  assert.ok(fs.existsSync(shot.file));
  const shotBlocks = tools.get("builtin_browser_screenshot").output.render({}, shot);
  assert.equal(shotBlocks[1].type, "image");
  assert.equal(shotBlocks[1].attachment.attachmentId, "att-1");

  // 会话不匹配：调用会话 S2，但 GUI 显示 S1
  await assert.rejects(
    tools.get("builtin_browser_snapshot").execute({}, exec("S2")),
    /显示的是会话 S1/,
  );

  // 未知/错误参数
  await assert.rejects(tools.get("builtin_browser_click").execute({}, exec("S1")), /需要 ref、selector/);
  await assert.rejects(tools.get("builtin_browser_wait").execute({}, exec("S1")), /至少需要一个条件/);
  await assert.rejects(tools.get("builtin_browser_upload").execute({ path: path.join("__nope__", "x.bin") }, exec("S1")), /找不到文件/);

  stopped = true;
  await clientLoop;
});
