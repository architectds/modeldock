// Provider directories are metadata, never proof of successful inference. Keep
// last-good source snapshots so an offline restart does not erase discovered
// models (Command Code has no bundled inventory). Credentials remain in .env.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { stateFile } from "./state-dir.mjs";
import { atomicWriteJsonSync } from "./atomic-file.mjs";
import { applyVisionOverrides } from "./vision-overrides.mjs";
import { modelAddressFor } from "./profiles.mjs";
import { labelForModelId } from "./model-options.mjs";
import { opencodeSessionHeaders } from "./upstream-headers.mjs";

const directoryFile = (config) => config.modelDirectoriesFile || stateFile("provider-model-directories.json");
const directorySources = (profile, config) => profile.discoverySources?.(config)
  || [{ baseUrl: profile.baseUrlFor(config) }];
const sourceKey = (base) => String(base).replace(/\/+$/, "");

function readDirectories(config) {
  try {
    const data = JSON.parse(readFileSync(directoryFile(config), "utf8"));
    return data?.version === 1 && data.providers && typeof data.providers === "object"
      ? data : { version: 1, providers: {} };
  } catch { return { version: 1, providers: {} }; }
}

function saveDirectory(profile, config, base, entries) {
  try {
    const data = readDirectories(config);
    data.providers[profile.id] ||= {};
    // Whitelist the provider metadata the declarations actually consume. Never
    // persist headers, tokens, or arbitrary directory response fields.
    data.providers[profile.id][sourceKey(base)] = entries.map(({ id, name, context_length }) => ({
      id,
      ...(typeof name === "string" ? { name } : {}),
      ...(Number(context_length) > 0 ? { context_length: Number(context_length) } : {}),
    }));
    atomicWriteJsonSync(directoryFile(config), data, { mode: 0o600 });
  } catch (error) {
    console.log(`[gate] ${profile.id} directory cache write failed: ${error.message}`);
  }
}

export function restoreProfileModels(profile, config) {
  if (!profile?.modelDiscovery || !config?.modelDiscoveryEnabled || !config.tokens?.[profile.id]) return;
  const cached = readDirectories(config).providers[profile.id];
  if (!cached) return;
  // Match the current source URL, and run the current provider's filters and
  // declarations again. A cache from a different endpoint must not leak models
  // into this route; disconnecting must never reactivate a cached provider.
  const listings = directorySources(profile, config).map((source) => {
    const entries = cached[sourceKey(source.baseUrl)];
    return Array.isArray(entries) ? entries.filter((entry) => typeof entry?.id === "string" && entry.id
      && (!source.acceptsModel || source.acceptsModel(entry.id))) : [];
  });
  return mergeDirectories(profile, config, listings);
}

function mergeDirectories(profile, config, listings) {
  // The directory entry is kept beside the id rather than thrown away, because a
  // provider that publishes a real context window should have that number used
  // instead of the shared conservative fallback. Only the provider's own
  // discoveryModel ever reads it, so providers whose directory publishes no
  // per-model facts are unaffected.
  const directory = new Map();
  for (const entries of listings) for (const entry of entries) {
    if (!directory.has(entry.id)) directory.set(entry.id, entry);
  }
  const fetchedIds = [...directory.keys()];
  if (!fetchedIds.length) return { changed: false, discovered: 0 };
  const existing = profile.availableModels || [];
  const existingById = new Map(existing.map((model) => [model.id, model]));
  const unknown = fetchedIds
    .filter((id) => !existingById.has(id))
    .sort((a, b) => a.localeCompare(b))
    .map((id) => {
      const endpoint = profile.discoveryTransportFor?.(id) || "responses";
      // Discovery grants no capability. A listed id proves only that the provider
      // answers for it; vision needs the window, input normalizer and image path that
      // only a declaration carries, so an undescribed row is published as text-only
      // until someone declares it. The removed discoveryVisionFor exception did the
      // opposite: it published supportsVision for two DeepSeek rows that had no
      // window, no normalizer and no ladder, and because the rows themselves were
      // discovered they disappeared on every restart until a refresh put them back -
      // which surfaced as the addressed-provider 503 "endpoint was removed".
      const declared = profile.discoveryModel ? profile.discoveryModel(id, directory.get(id)) : {};
      const candidate = declared && {
        id, label: labelForModelId(id), endpoint, supportsVision: false, visionStatus: "unknown", status: "available",
        ...declared,
      };
      // A provider can list models for several dialects. Directory discovery
      // is not permission to publish an Anthropic /messages model through an
      // OpenAI bridge we do not implement. The provider declares the endpoint
      // families the gateway actually supports; no model request is made.
      const transport = candidate?.endpoint || endpoint;
      return candidate && profile.discoveryTransports?.has(transport) ? candidate : null;
    })
    .filter(Boolean);
  if (!unknown.length) return { changed: false, discovered: 0 };
  const models = [
    ...existing,
    ...unknown,
  ];
  profile.availableModels = models;
  applyVisionOverrides([profile], config.visionOverrides, { modelAddressFor });
  console.log(`[gate] discovered ${unknown.length} ${profile.id} model(s): ${models.length} total`);
  return { changed: true, discovered: unknown.length };
}

export async function refreshProfileModels(profile, config, { fetchImpl = fetch } = {}) {
  // Discovery is deliberately just GET /models. It must not become an implicit
  // capability test: listing a model is sufficient to publish it, and an
  // unsupported request is the provider's error to return to the user.
  if (!profile?.modelDiscovery || !config?.modelDiscoveryEnabled) return { changed: false, discovered: 0 };
  const token = config.tokens?.[profile.id];
  if (!token) return { changed: false, discovered: 0 };
  try {
    const sources = directorySources(profile, config);
    const failures = [];
    // Independent requests: a broken Go directory must not suppress Zen free
    // models (or vice versa). Merge in source order, not response arrival order.
    const listings = await Promise.all(sources.map(async (source) => {
      const base = source.baseUrl.replace(/\/+$/, "");
      try {
        const response = await fetchImpl(`${base}/models`, {
          headers: {
            Authorization: `Bearer ${token}`,
            ...opencodeSessionHeaders({ provider: profile.id, url: base }, { sessionId: randomUUID() }),
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const entries = (await response.json())?.data;
        if (!Array.isArray(entries)) throw new Error("invalid model directory");
        const accepted = entries.filter((entry) => typeof entry?.id === "string" && entry.id
          && (!source.acceptsModel || source.acceptsModel(entry.id)));
        saveDirectory(profile, config, source.baseUrl, accepted);
        return accepted;
      } catch (error) {
        failures.push(error);
        console.log(`[gate] ${profile.id} model directory ${base} failed: ${error.message}`);
        return [];
      }
    }));
    const result = mergeDirectories(profile, config, listings);
    return !listings.some((entries) => entries.length) && failures.length
      ? { ...result, error: failures[0] } : result;
  } catch (error) {
    console.log(`[gate] ${profile.id} model discovery failed: ${error.message}`);
    return { changed: false, discovered: 0, error };
  }
}

