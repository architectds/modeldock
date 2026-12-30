import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = process.env.MODELDOCK_TEST_BUNDLE || path.join(repoRoot, "dist", "modeldock.mjs");
const fixture = JSON.parse(
  gunzipSync(readFileSync(new URL("./fixtures/commandcode-ember-app-tools-2026-12-10.json.gz", import.meta.url))).toString("utf8"),
);

const EMBER_PAID = "meta/muse-ember-1.1";
const EMBER_FREE = "meta/muse-ember-1.1:free";
// Measured 2026-12-30: this model's host caps a request at 256 tool
// declarations (257 fails invalid_request_error), while deepseek-v4-flash
// still accepts the complete Codex catalog.
const DEEPSEEK_CAPPED = "deepseek/deepseek-v4.1-flash";
const DEEPSEEK_FULL = "deepseek/deepseek-v4-flash";
const TOOL_CAP = 256;
const EMBER_PAID_SLUG = `${EMBER_PAID}@commandcode`;
const EMBER_FREE_SLUG = `${EMBER_FREE}@commandcode`;
const DEEPSEEK_CAPPED_SLUG = `${DEEPSEEK_CAPPED}@commandcode`;
const DEEPSEEK_FULL_SLUG = `${DEEPSEEK_FULL}@commandcode`;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function closeServer(server) {
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await new Promise((resolve, reject) => server.close((error) => {
    if (error?.code === "ERR_SERVER_NOT_RUNNING") return resolve();
    if (error) return reject(error);
    resolve();
  }));
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function waitForStatus(port) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (response.ok) return;
    } catch {
      // Gateway is still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("built bundle did not start");
}

async function waitForModel(port, slug) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/models`);
      if (response.ok) {
        const options = (await response.json()).options || [];
        if (options.some((entry) => entry.id === slug)) return;
      }
    } catch {
      // Discovery is still running.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`model ${slug} was never published`);
}

function completedResponse(text) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "response.completed") return event.response;
  }
  throw new Error(`Responses stream had no completed response: ${text.slice(0, 500)}`);
}

function textStream(model) {
  return [
    `data: ${JSON.stringify({
      id: "chatcmpl_ember_fixture",
      created: 31,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: "EMBER_TOOL_SCHEMA_OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1000, completion_tokens: 4 },
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
}

function nestedProperties(tool) {
  return Object.values(tool.function?.parameters?.properties || {})
    .some((property) => property && typeof property === "object"
      && (property.properties || property.$defs || property.items?.properties));
}

test("Ember 1.1 retains the complete app tool inventory without exceeding CommandCode's schema limit", async (t) => {
  assert.equal(fixture.input.length, 9);
  assert.equal(fixture.tools.length, 347, "fixture must retain the actual Codex desktop tool catalog");

  const root = await mkdtemp(path.join(os.tmpdir(), "modeldock-ember-tool-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/provider/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [
        { id: EMBER_PAID, name: "Muse Ember 1.1" },
        { id: EMBER_FREE, name: "Muse Ember 1.1 Free" },
        { id: DEEPSEEK_CAPPED, name: "DeepSeek V4.1 Flash" },
        { id: DEEPSEEK_FULL, name: "DeepSeek V4 Flash" },
      ] }));
    }
    if (req.method !== "POST" || req.url !== "/provider/v1/chat/completions") {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "unexpected upstream path" } }));
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);

    // The measured cap answers first, exactly as the live host does: a request
    // over 256 declarations fails whole with the same opaque error, so a bundle
    // that does not shed tools cannot pass this leg.
    if (body.model === DEEPSEEK_CAPPED && (body.tools?.length || 0) > TOOL_CAP) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "The provider rejected this request (type: invalid_request_error).", type: "invalid_request_error" } }));
    }
    // Ember and the text-only reference carry 347; the capped vision model's
    // pipeline hides one of the vision pair before the cap, so the cap itself
    // is what this leg pins.
    const expectedTools = body.model === DEEPSEEK_CAPPED ? TOOL_CAP : 347;
    if (body.tools?.length !== expectedTools) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: `expected ${expectedTools} tools, saw ${body.tools?.length || 0}`, type: "invalid_request_error" } }));
    }

    if ([EMBER_PAID, EMBER_FREE].includes(body.model)) {
      const offending = body.tools.find(nestedProperties);
      if (offending) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          error: { message: `The provider rejected this request. ${offending.function.name} retained nested schema`, type: "invalid_request_error" },
        }));
      }
    } else if (body.model === DEEPSEEK_FULL) {
      const complex = body.tools.find((tool) => tool.function?.name?.endsWith("gmail___create_draft"));
      assert.ok(complex, "the complex app tool must reach the non-Ember CommandCode route");
      assert.ok(nestedProperties(complex), "non-Ember CommandCode models must retain their full nested schema");
    }

    res.writeHead(200, { "content-type": "text/event-stream" });
    return res.end(textStream(body.model));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => closeServer(upstream));

  const probe = http.createServer();
  const gatewayPort = await listen(probe);
  await closeServer(probe);

  const child = spawn(process.execPath, [bundle], {
    cwd: repoRoot,
    env: {
      ...process.env,
      MODELDOCK_PORT: String(gatewayPort),
      MODELDOCK_PROFILE: "commandcode",
      COMMANDCODE_API_KEY: "user_fixturekey",
      MODELDOCK_COMMANDCODE_BASE_URL: `http://127.0.0.1:${upstreamPort}/provider/v1`,
      MODELDOCK_STATE_DIR: path.join(root, "state"),
      MODELDOCK_CODEX_HOME: path.join(root, "codex-home"),
      MODELDOCK_REQUIRE_CALLER_KEY: "0",
      MODELDOCK_MEMORY: "0",
      MODELDOCK_NATIVE_MERGE: "0",
      MODELDOCK_REFRESH_NATIVE_CATALOG: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(() => stop(child));

  await waitForStatus(gatewayPort);
  await Promise.all([
    waitForModel(gatewayPort, EMBER_PAID_SLUG),
    waitForModel(gatewayPort, EMBER_FREE_SLUG),
    waitForModel(gatewayPort, DEEPSEEK_CAPPED_SLUG),
    waitForModel(gatewayPort, DEEPSEEK_FULL_SLUG),
  ]);

  const send = async (model) => {
    const response = await fetch(`http://127.0.0.1:${gatewayPort}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-codex-session-id": `ember-schema-${model}` },
      body: JSON.stringify({ ...fixture, model, stream: true }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${model} failed through the built bundle: ${text}\n${stderr}`);
    assert.equal(completedResponse(text).status, "completed");
  };

  await send(EMBER_PAID_SLUG);
  await send(EMBER_FREE_SLUG);
  await send(DEEPSEEK_CAPPED_SLUG);
  await send(DEEPSEEK_FULL_SLUG);

  assert.deepEqual(requests.map((body) => body.model), [EMBER_PAID, EMBER_FREE, DEEPSEEK_CAPPED, DEEPSEEK_FULL]);
  for (const body of requests.slice(0, 2)) {
    const createDraft = body.tools.find((tool) => tool.function.name.endsWith("gmail___create_draft"));
    assert.ok(createDraft, "the tool that crossed the old boundary must still be callable");
    assert.equal(createDraft.function.parameters.properties.payload.type, "object");
    assert.equal(createDraft.function.parameters.properties.payload.properties, undefined);
  }

  // The capped route sheds third-party connector declarations only: everything
  // Codex and ModelDock own keeps working, and the full route is the reference
  // for what was shed.
  const capped = requests[2];
  const full = requests[3];
  assert.equal(capped.tools.length, TOOL_CAP);
  const cappedNames = new Set(capped.tools.map((tool) => tool.function.name));
  for (const name of ["exec_command", "apply_patch", "get_goal", "create_goal", "update_goal"]) {
    assert.ok(cappedNames.has(name), `${name} must survive the tool cap`);
  }
  // A vision model's image path is preview_images (vision_inspect is hidden for
  // it on purpose); a text model's is vision_inspect. Either way the cap must
  // not shed the one this model relies on, even though both are mcp__ names.
  assert.ok([...cappedNames].some((name) => name === "view_image"
    || name.endsWith("vision_inspect") || name.endsWith("preview_images")),
    "image handling must survive the tool cap");
  // Every tool Codex or ModelDock owns on the full route also reaches the capped
  // route: only third-party connector declarations may be shed. The vision pair
  // differs between the two models' pipelines (capped is a vision model, the
  // reference is text-only), so it is asserted separately above.
  const visionPair = new Set(["view_image", "vision_inspect"]);
  for (const tool of full.tools) {
    const name = tool.function.name;
    if (name.startsWith("mcp__") || visionPair.has(name)) continue;
    assert.ok(cappedNames.has(name), `${name} must survive the tool cap`);
  }
});
