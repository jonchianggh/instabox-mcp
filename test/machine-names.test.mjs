// Checks that tools hitting machine sub-resources (/ports, /files, /exec, /secrets, ...) resolve a
// machine name to its ID first, since InstaBox only accepts IDs there, and that create_machine
// leaves the template to the API's default. Runs against dist/ and a local mock of the API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const MACHINES = { "my-box": "m_abc123" };
const seen = [];
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
    res.setHeader("Content-Type", "application/json");
    const parts = req.url.split("?")[0].split("/"); // ["", "v1", "machines", idOrName, sub...]
    if (parts[2] === "machines" && parts[3]) {
      const key = decodeURIComponent(parts[3]);
      const id = key.startsWith("m_") ? key : MACHINES[key];
      if (!id || (parts.length > 4 && !key.startsWith("m_"))) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: { code: "not_found", message: "machine not found" } }));
      }
      if (parts.length === 4) return res.end(JSON.stringify({ id, name: "my-box", state: "running" }));
      if (parts[4] === "ports") return res.end(JSON.stringify({ ports: [{ port: 3000 }] }));
      if (parts[4] === "files") return res.end(JSON.stringify({ path: "/x", type: "file", content: "hello" }));
      if (parts[4] === "exec") return res.end(JSON.stringify({ stdout: "ok", stderr: "", exitCode: 0 }));
      if (parts[4] === "secrets") return res.end(JSON.stringify({ secrets: [], envSecrets: [] }));
    }
    if (req.method === "POST" && req.url === "/v1/machines") {
      res.statusCode = 202;
      return res.end(JSON.stringify({ id: "op_1", machineId: "m_new", type: "create", state: "succeeded", error: null }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: "not_found", message: "mock" } }));
  });
});

let client;

before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    PUBLIC_URL: "http://localhost:3000",
    INSTABOX_API_KEY: "ib_test",
    INSTABOX_API_URL: `http://127.0.0.1:${mock.address().port}`,
    AUTH_PASSWORD: "test-password",
    TOKEN_SECRET: "x".repeat(32),
  });
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerTools } = await import("../dist/tools.js");
  const { registerSecretTools } = await import("../dist/secrets.js").catch(() => ({}));
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server);
  registerSecretTools?.(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});

after(async () => {
  await client?.close();
  mock.close();
});

const call = async (name, args) => {
  seen.length = 0;
  const r = await client.callTool({ name, arguments: args });
  assert.ok(!r.isError, r.content?.[0]?.text);
  return r;
};

test("list_ports by name resolves the ID first", async () => {
  await call("list_ports", { id: "my-box" });
  assert.deepEqual(seen.map((s) => s.url), ["/v1/machines/my-box", "/v1/machines/m_abc123/ports"]);
});

test("list_ports by ID makes no extra lookup", async () => {
  await call("list_ports", { id: "m_abc123" });
  assert.deepEqual(seen.map((s) => s.url), ["/v1/machines/m_abc123/ports"]);
});

test("read_file by name works and returns text", async () => {
  const r = await call("read_file", { id: "my-box", path: "/x" });
  assert.equal(seen.at(-1).url, "/v1/machines/m_abc123/files?path=%2Fx");
  assert.equal(JSON.parse(r.content[0].text).text, "hello");
});

test("run_command by name uses the ID", async () => {
  await call("run_command", { id: "my-box", cmd: "true" });
  assert.equal(seen.at(-1).url, "/v1/machines/m_abc123/exec");
});

test("get_machine still passes the name straight through", async () => {
  await call("get_machine", { id: "my-box" });
  assert.deepEqual(seen.map((s) => s.url), ["/v1/machines/my-box"]);
});

test("create_machine without a template leaves it to the API", async () => {
  await call("create_machine", { name: "fresh", wait: false });
  assert.equal(seen.at(-1).url, "/v1/machines");
  assert.equal(seen.at(-1).body.templateId, undefined);
});
