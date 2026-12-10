import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

test('Windows runtime bootstrap uses the .NET Framework-compatible ZIP extraction overload', () => {
  const installer=readFileSync(new URL('../scripts/install.ps1',import.meta.url),'utf8');
  assert.doesNotMatch(installer,/^\s*Expand-Archive\b/m,'host Archive module versions must not control bootstrap extraction');
  assert.match(installer,/Add-Type -AssemblyName System\.IO\.Compression\.FileSystem/);
  assert.match(installer,/\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\(\(Join-Path \$stageDir \$zipName\), \$stageDir\)/);
});
