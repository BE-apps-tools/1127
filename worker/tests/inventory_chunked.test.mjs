// Chunked inventory publish: /inventory/part builds a tree batch by batch, /inventory/commit makes one commit.
import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";

const SHA = (n) => String(n).repeat(40).slice(0, 40);
function mockGithub(calls){
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url), m = init.method || "GET";
    calls.push({ u, m, body: init.body ? JSON.parse(init.body) : null });
    const ok = (o) => new Response(JSON.stringify(o), { status: 200 });
    if (u.endsWith("/git/ref/heads/main")) return ok({ object: { sha: SHA(1) } });
    if (u.includes("/git/commits/")) return ok({ tree: { sha: SHA(2) } });
    if (u.includes("/git/trees/")) return ok({ tree: [{ type: "blob", path: "data/sites/OLD.json" }, { type: "blob", path: "data/sites/A.json" }] });
    if (u.endsWith("/git/trees") && m === "POST") return ok({ sha: SHA(3) });
    if (u.endsWith("/git/commits") && m === "POST") return ok({ sha: SHA(4) });
    if (u.endsWith("/git/refs/heads/main") && m === "PATCH") return ok({});
    return new Response("?", { status: 404 });
  };
}
const env = { ADMIN_KEY: "k", GH_TOKEN: "t", GH_REPO: "o/r" };
const post = (path, body, key = "k") => worker.fetch(new Request("https://w" + path, { method: "POST", headers: { "x-admin-key": key }, body: JSON.stringify(body) }), env, {});

test("part: first call starts from main, deletes stale sites, writes meta/index/batch", async () => {
  const calls = []; mockGithub(calls);
  const r = await post("/inventory/part", { allCodes: ["A"], meta: { assetCount: 1 }, index: [{ code: "A" }], siteData: { A: [{ unit: "1" }] } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, tree: SHA(3), parent: SHA(1) });
  const t = calls.find(c => c.u.endsWith("/git/trees") && c.m === "POST").body;
  assert.equal(t.base_tree, SHA(2));
  assert.ok(t.tree.some(e => e.path === "data/sites/OLD.json" && e.sha === null));
  assert.ok(!t.tree.some(e => e.path === "data/sites/A.json" && e.sha === null));
  assert.deepEqual(t.tree.map(e => e.path).filter(p => !p.includes("OLD")).sort(), ["data/meta.json", "data/sites.json", "data/sites/A.json"]);
});

test("part: later call chains on the given tree without re-reading main", async () => {
  const calls = []; mockGithub(calls);
  const r = await post("/inventory/part", { tree: SHA(3), parent: SHA(1), siteData: { B: [] } });
  assert.equal(r.status, 200);
  assert.ok(!calls.some(c => c.u.endsWith("/git/ref/heads/main")));
  assert.equal(calls.find(c => c.u.endsWith("/git/trees")).body.base_tree, SHA(3));
});

test("commit: one commit on the parent, ref moved without force", async () => {
  const calls = []; mockGithub(calls);
  const r = await post("/inventory/commit", { tree: SHA(3), parent: SHA(1), sourceVersion: "V1", assetCount: 5, siteCount: 2 });
  assert.deepEqual(await r.json(), { ok: true, commit: SHA(4) });
  assert.deepEqual(calls.find(c => c.u.endsWith("/git/commits") && c.m === "POST").body.parents, [SHA(1)]);
  assert.equal(calls.find(c => c.m === "PATCH").body.force, undefined);
});

test("both routes are admin-only and validate input", async () => {
  mockGithub([]);
  assert.equal((await post("/inventory/part", { siteData: {} }, "bad")).status, 401);
  assert.equal((await post("/inventory/commit", { tree: "x", parent: "y" })).status, 400);
  assert.equal((await post("/inventory/part", { siteData: { "../x": [] } })).status, 400);
});
