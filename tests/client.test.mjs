import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

test("客户端模块通过 __ModuleLoader__ 注册并暴露 test hooks", () => {
  let loaded = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { loaded = def; } } },
    console,
    setTimeout,
    clearTimeout,
    Symbol,
    Map,
    WeakMap,
    Set,
    Promise,
    Error,
    JSON,
    Math,
    Date,
    fetch: async () => {
      throw new Error("no network in test");
    },
    AbortSignal,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(new URL("../client.js", import.meta.url), "utf8"), sandbox);
  assert.ok(loaded, "module should register with __ModuleLoader__");
  assert.equal(loaded.id, "@yanchun413/dsh-sidebar-browser");
  const plugin = loaded.factory(() => ({}));
  assert.deepEqual([...plugin.inject], ["sidebarRight"]);
  assert.equal(typeof plugin.apply, "function");
  for (const name of [
    "pageSnapshot",
    "pageRead",
    "pageLocate",
    "pageAfter",
    "pageType",
    "pageScroll",
    "pageWaitCondition",
    "pageEval",
    "pageUpload",
    "pageDownload",
  ])
    assert.equal(typeof plugin.__test[name], "function", "missing page function " + name);
});
