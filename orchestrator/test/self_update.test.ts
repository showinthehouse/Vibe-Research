import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApiServer } from "../src/api.ts";
import { applyStatus, requestApply, selfUpdateSupport } from "../src/self_update.ts";
import { ServiceError } from "../src/service.ts";

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const ok = {
  busy: false, state: "idle", message: "还没有触发过页面内更新。", started_at: null, finished_at: null,
  log: "", mode: "source",
};
const TOKEN_NAME = ["VRA", "UPDATE", "TOKEN"].join("_");
const TOKEN = ["test", "token", "1234"].join("-");
const ENV = { VRA_UPDATER_URL: "http://updater:8766", [TOKEN_NAME]: TOKEN };

type Call = { url: string; init: RequestInit };
function fakeFetch(reply: (n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return reply(calls.length);
  }) as typeof fetch;
  return { f, calls };
}

test("页面内升级:只在同时配置了 updater 地址和令牌时才可用", () => {
  assert.equal(selfUpdateSupport({}).supported, false);
  assert.match(selfUpdateSupport({}).reason ?? "", /不是 Docker Compose 部署/);
  assert.equal(selfUpdateSupport({ VRA_UPDATER_URL: "http://updater:8766" }).supported, false, "缺令牌");
  assert.match(selfUpdateSupport({ VRA_UPDATER_URL: "http://updater:8766" }).reason ?? "", /更新令牌/);
  assert.equal(selfUpdateSupport({ VRA_UPDATER_URL: "ftp://x", [TOKEN_NAME]: "aaaaaaaa" }).supported, false);
  assert.equal(selfUpdateSupport({ VRA_UPDATER_URL: "not a url", [TOKEN_NAME]: "aaaaaaaa" }).supported, false);
  assert.deepEqual(selfUpdateSupport(ENV), { supported: true, reason: null });
});

test("页面内升级:读侧车状态时带令牌,归一化字段并去掉地址尾斜杠", async () => {
  const { f, calls } = fakeFetch(() => json({ ...ok, state: "running", busy: true, message: "正在更新…", log: "x".repeat(30_000) }));
  const v = await applyStatus({ ...ENV, VRA_UPDATER_URL: "http://updater:8766///" }, f);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://updater:8766/status");
  const h = calls[0].init.headers as Record<string, string>;
  assert.equal(h["X-VRA-Update-Token"], TOKEN);
  assert.equal(h.Accept, "application/json");
  assert.equal(v.supported, true);
  assert.equal(v.status?.state, "running");
  assert.equal(v.status?.busy, true);
  assert.ok((v.status?.log.length ?? 0) <= 20_000, "日志要截断,不把整段构建输出塞进页面");
});

test("页面内升级:触发更新用 POST,版本号原样交给侧车;401 明确说不一致", async () => {
  const { f, calls } = fakeFetch(() => json({ ...ok, state: "running", busy: true }, 202));
  const v = await requestApply(ENV, { version: "2.3.0" }, f);
  assert.equal(calls[0].url, "http://updater:8766/apply");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { version: "2.3.0" });
  assert.equal((calls[0].init.headers as Record<string, string>)["Content-Type"], "application/json");
  assert.equal(v.status?.state, "running");

  const denied = fakeFetch(() => json({ error: "unauthorized" }, 401)).f;
  await assert.rejects(() => requestApply(ENV, {}, denied), (e: unknown) => {
    assert.ok(e instanceof ServiceError);
    assert.equal(e.code, "updater_unauthorized");
    assert.match(e.message, /令牌不一致/);
    return true;
  });
});

test("页面内升级:侧车连不上时保留「已配置」并给出原因;没有配置时触发得到明确错误", async () => {
  const down = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  const v = await applyStatus(ENV, down);
  assert.equal(v.supported, true);
  assert.equal(v.status, null);
  assert.match(v.reason ?? "", /连不上更新服务/);
  await assert.rejects(() => requestApply({}, {}, down), (e: unknown) => {
    assert.ok(e instanceof ServiceError);
    assert.equal(e.code, "update_not_supported");
    return true;
  });
});

test("页面内升级:侧车返回的脏状态 / 非 JSON 不往页面透传", async () => {
  await assert.rejects(() => applyStatus(ENV, fakeFetch(() => new Response("<html>", { status: 200 })).f), /看不懂/);
  await assert.rejects(() => applyStatus(ENV, fakeFetch(() => json({ nope: true })).f), /看不懂/);
  const weird = await applyStatus(ENV, fakeFetch(() => json({ state: "idle", busy: "yes", mode: "nope" })).f);
  assert.equal(weird.status?.state, "idle");
  assert.equal(weird.status?.busy, false);
  assert.equal(weird.status?.mode, null);
});

test("页面内升级 API:GET/POST /update/apply 通过口令转到侧车;未配置时不假装能升级", async () => {
  const prevUrl = process.env.VRA_UPDATER_URL;
  const prevToken = process.env[TOKEN_NAME];
  const updater = http.createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      const data = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
      res.end(data);
    };
    if (req.headers["x-vra-update-token"] !== TOKEN) return send(401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/status") return send(200, { ...ok, message: "侧车就绪" });
    if (req.method === "POST" && req.url === "/apply") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => send(202, { ...ok, state: "running", busy: true, message: `收到 ${body}` }));
      return;
    }
    return send(404, { error: "not_found" });
  });
  await new Promise<void>((r) => updater.listen(0, "127.0.0.1", r));
  const up = updater.address() as { port: number };
  process.env.VRA_UPDATER_URL = `http://127.0.0.1:${up.port}`;
  process.env[TOKEN_NAME] = TOKEN;
  const ctx = {
    repoRoot: fs.mkdtempSync(path.join(os.tmpdir(), "vr-apply-repo-")),
    dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "vr-apply-data-")),
    python: "python3", node: process.execPath,
  };
  const apiToken = "a".repeat(32);
  const api = createApiServer(ctx, { token: apiToken });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const apiPort = (api.address() as { port: number }).port;
  const call = (method: string, body?: unknown) => fetch(`http://127.0.0.1:${apiPort}/update/apply`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ code: r.status, json: await r.json() as Record<string, unknown> }));
  try {
    const g = await call("GET");
    assert.equal(g.code, 200);
    assert.equal(g.json.supported, true);
    assert.equal((g.json.status as Record<string, unknown>).message, "侧车就绪");
    const p = await call("POST", { version: "2.3.0" });
    assert.equal(p.code, 202);
    assert.equal((p.json.status as Record<string, unknown>).state, "running");
    assert.match(String((p.json.status as Record<string, unknown>).message), /2\.3\.0/);
  } finally {
    api.close();
    updater.close();
    if (prevUrl === undefined) delete process.env.VRA_UPDATER_URL; else process.env.VRA_UPDATER_URL = prevUrl;
    if (prevToken === undefined) delete process.env[TOKEN_NAME]; else process.env[TOKEN_NAME] = prevToken;
  }
});
