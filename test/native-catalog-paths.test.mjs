import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexAppCandidates, desktopCodexCandidates } from "../src/native-catalog.mjs";

test("Mac discovery finds current nested CLI layouts as well as legacy and renamed apps", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "modeldock-native-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const suffixes = [
    "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "Codex.app/Contents/Resources/codex",
    "Renamed.app/Contents/Resources/codex-cli/bin/codex",
  ];
  for (const suffix of suffixes) {
    const file = path.join(root, suffix);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "fixture");
  }
  assert.deepEqual(new Set(codexAppCandidates(root)), new Set(suffixes.map((suffix) => path.join(root, suffix))));
  assert.ok(desktopCodexCandidates("darwin").includes(path.join("/Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex")));
});
