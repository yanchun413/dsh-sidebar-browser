import test from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../bridge.js";

function clientReport(patch = {}, extra = {}) {
  return {
    clientId: "c1",
    version: "0.1.0",
    platform: "desktop",
    sessionId: "S1",
    expanded: true,
    fullscreen: false,
    tabs: [],
    ...patch,
    ...extra,
  };
}

test("poll 注册客户端并领取命令，result 按 token 返回结果", async () => {
  const bridge = new Bridge();
  const polled = bridge.poll(clientReport({}, { tabs: [{ tabId: "t1", url: "https://example.com", title: "A", visible: true, active: true }] }));
  assert.deepEqual(polled.commands, []);
  const status = bridge.status("S1");
  assert.equal(status.connected, true);
  assert.equal(status.mounted, true);
  assert.equal(status.tabs.length, 1);
  assert.equal(status.tabs[0].tabId, "t1");

  const pending = bridge.call("snapshot", { maxNodes: 50 }, { sessionId: "S1", tabId: "t1" });
  const claim = bridge.poll(clientReport());
  assert.equal(claim.commands.length, 1);
  assert.equal(claim.commands[0].action, "snapshot");
  assert.equal(claim.commands[0].tabId, "t1");
  assert.equal(claim.commands[0].sessionId, "S1");
  assert.deepEqual(claim.commands[0].args, { maxNodes: 50 });

  const mismatch = bridge.result({ token: "wrong", ok: true, value: 1 });
  assert.equal(mismatch.matched, false);
  const matched = bridge.result({ token: claim.commands[0].token, ok: true, value: { count: 2 } });
  assert.equal(matched.matched, true);
  assert.deepEqual(await pending, { count: 2 });
  bridge.dispose();
});

test("result 失败时 call 抛出错误；未匹配的 token 被忽略", async () => {
  const bridge = new Bridge();
  bridge.poll(clientReport());
  const pending = bridge.call("click", {}, { sessionId: "S1" });
  const claim = bridge.poll(clientReport());
  bridge.result({ token: claim.commands[0].token, ok: false, error: "未找到元素" });
  await assert.rejects(pending, /未找到元素/);
  assert.equal(bridge.result({ token: claim.commands[0].token, ok: true, value: 1 }).matched, false);
  assert.equal(bridge.poll(clientReport({ sessionId: "S1" })).commands.length, 0);
  bridge.dispose();
});

test("会话不匹配与没有客户端时报明确错误", async () => {
  const bridge = new Bridge();
  await assert.rejects(bridge.call("snapshot", {}, { sessionId: "S1" }), /未连接/);
  bridge.poll(clientReport({ sessionId: "S2" }));
  await assert.rejects(bridge.call("snapshot", {}, { sessionId: "S1" }), /显示的是会话 S2/);
  // 不传 sessionId 时选最近的客户端
  const pending = bridge.call("snapshot", {}, {});
  const claim = bridge.poll(clientReport({ sessionId: "S2" }));
  bridge.result({ token: claim.commands[0].token, ok: true, value: {} });
  assert.deepEqual(await pending, {});
  bridge.dispose();
});

test("超时后清理命令，迟到的 result 不会影响后续调用", async () => {
  const bridge = new Bridge({ defaultTimeoutMs: 60 });
  bridge.poll(clientReport());
  await assert.rejects(bridge.call("wait", {}, { sessionId: "S1" }), /超时/);
  assert.equal(bridge.queue.length, 0);
  const late = bridge.poll(clientReport());
  assert.equal(late.commands.length, 0);
  const next = bridge.call("status", {}, { sessionId: "S1" });
  const claim = bridge.poll(clientReport());
  assert.equal(claim.commands.length, 1);
  bridge.result({ token: claim.commands[0].token, ok: true, value: { ok: true } });
  assert.deepEqual(await next, { ok: true });
  bridge.dispose();
});

test("过期的客户端视为未连接；poll 清理宽限状态", async () => {
  const bridge = new Bridge({ staleMs: 40 });
  bridge.poll(clientReport());
  await new Promise((r) => setTimeout(r, 80));
  const status = bridge.status("S1");
  assert.equal(status.connected, false);
  await assert.rejects(bridge.call("snapshot", {}, { sessionId: "S1" }), /未连接/);
  bridge.dispose();
});
