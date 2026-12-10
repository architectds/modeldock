import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { refreshProfileModels, restoreProfileModels } from "../src/provider-model-directory.mjs";
import { profileById } from "../src/profiles.mjs";
import { anyProviderAccessConfigured, anyProviderRouteConfigured } from "../src/model-options.mjs";

test("Command Code preserves last-good discovery across offline restarts without storing credentials", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "modeldock-directory-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = {
    modelDiscoveryEnabled: true,
    modelDirectoriesFile: path.join(root, "directories.json"),
    tokens: { commandcode: "user_fixture-secret-do-not-cache" },
    commandcodeBaseUrl: "https://fixture.example/v1",
  };
  const fresh = () => ({ ...profileById("commandcode"), availableModels: [] });
  const profile = fresh();
  assert.equal(anyProviderRouteConfigured(config), false);
  assert.equal(anyProviderAccessConfigured(config), true, "saved credentials are not a model-directory health check");
  await refreshProfileModels(profile, config, { fetchImpl: async () => ({ ok: true, json: async () => ({ data: [
    { id: "fixture-model", name: "Fixture", context_length: 131072, api_key: config.tokens.commandcode },
    { id: "claude-opus-5" },
  ] }) }) });
  const raw = readFileSync(config.modelDirectoriesFile, "utf8");
  assert.ok(!raw.includes(config.tokens.commandcode));
  const restarted = fresh();
  restoreProfileModels(restarted, config);
  assert.equal(restarted.availableModels.length, 1, "Messages models remain excluded after restoring cache");
  assert.equal(restarted.availableModels[0].contextWindow, 131072);
  const result = await refreshProfileModels(restarted, config, { fetchImpl: async () => { throw new Error("offline"); } });
  assert.match(result.error.message, /offline/);
  assert.deepEqual(restarted.availableModels, profile.availableModels);
  assert.equal(readFileSync(config.modelDirectoriesFile, "utf8"), raw, "failed refresh leaves last good cache intact");
  for (const overrides of [{ tokens: {} }, { modelDiscoveryEnabled: false }, { commandcodeBaseUrl: "https://different.example/v1" }]) {
    const disconnected = fresh();
    restoreProfileModels(disconnected, { ...config, ...overrides });
    assert.deepEqual(disconnected.availableModels, []);
  }
  writeFileSync(config.modelDirectoriesFile, "invalid JSON");
  assert.doesNotThrow(() => restoreProfileModels(fresh(), config));
});
