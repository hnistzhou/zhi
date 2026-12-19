import {
  type DoctorReport,
  type ModelEndpointConfig,
  type ZhiConfig,
  type ZhiStore,
} from "@zhi/core";
import type {
  EmbeddingProvider,
  ReindexReport,
  ZhiIndex,
} from "@zhi/index-sqlite";
import {
  DEFAULT_HARNESS_RUNNERS,
  DEFAULT_HOST_RUNNERS,
} from "./host-runner.ts";
import { createEmbeddingProvider } from "./llm.ts";

export interface OllamaProbeResult {
  reachable: boolean;
  baseUrl: string;
  models: string[];
  error?: string | undefined;
}

const PREFERRED_EMBED_MODELS = [
  "bge-m3",
  "nomic-embed-text",
  "mxbai-embed-large",
  "snowflake-arctic-embed",
  "all-minilm",
];

export const HOST_MODEL_CONFIG: ModelEndpointConfig = {
  provider: "host",
  base_url: "",
  model: "host-default",
  api_key_env: "",
  runners: [...DEFAULT_HOST_RUNNERS],
  harness_runners: { ...DEFAULT_HARNESS_RUNNERS },
};

export async function probeOllama(
  baseUrl: string = "http://127.0.0.1:11434",
): Promise<OllamaProbeResult> {
  const cleanUrl = baseUrl.replace(/\/+$/, "");
  try {
    const resp = await fetch(`${cleanUrl}/api/tags`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) {
      return {
        reachable: false,
        baseUrl: cleanUrl,
        models: [],
        error: `HTTP ${resp.status}`,
      };
    }
    const data = (await resp.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    const models = (data.models ?? [])
      .map((m) => m.name ?? m.model ?? "")
      .filter(Boolean);
    return { reachable: true, baseUrl: cleanUrl, models };
  } catch (err) {
    return {
      reachable: false,
      baseUrl: cleanUrl,
      models: [],
      error: (err as Error).message,
    };
  }
}

function matchInstalledModel(installed: string[], desired: string): string | null {
  const target = desired.toLowerCase();
  for (const name of installed) {
    const lower = name.toLowerCase();
    if (lower === target || lower === `${target}:latest` || lower.startsWith(`${target}:`)) {
      return name;
    }
  }
  return null;
}

export interface SetupOptions {
  ollamaUrl?: string | undefined;
  embedModel?: string | undefined;
  embedConfig?: ModelEndpointConfig | undefined;
  extractConfig?: ModelEndpointConfig | undefined;
  consolidateConfig?: ModelEndpointConfig | undefined;
  skipReindex?: boolean | undefined;
  embedderOverride?: EmbeddingProvider | undefined;
  ollamaProbeOverride?: OllamaProbeResult | undefined;
}

export interface SetupReport {
  location: string;
  config: ZhiConfig;
  ollama: OllamaProbeResult | null;
  embeddingVerified: boolean;
  embeddingDimensions: number | null;
  reindex: ReindexReport | null;
  doctor: DoctorReport;
}

/**
 * End-to-end onboarding setup for zhi:
 * 1. Initialize store idempotently
 * 2. Configure extract/consolidate (defaults to host LLM reuse) and embed (Ollama or BYOK)
 * 3. Verify embedding connectivity
 * 4. Persist config.yaml
 * 5. Build derived SQLite index including vector embeddings
 * 6. Return full doctor report
 */
export async function setupStore(
  store: ZhiStore,
  index: ZhiIndex,
  options: SetupOptions = {},
): Promise<SetupReport> {
  await store.init();
  const current = await store.getConfig();

  const extractCfg: ModelEndpointConfig =
    options.extractConfig ?? current.models.extract ?? { ...HOST_MODEL_CONFIG };
  const consolidateCfg: ModelEndpointConfig =
    options.consolidateConfig ??
    current.models.consolidate ?? { ...HOST_MODEL_CONFIG };

  let embedCfg: ModelEndpointConfig | null =
    options.embedConfig ?? current.models.embed ?? null;
  let ollama: OllamaProbeResult | null = null;

  if (!options.embedConfig) {
    const ollamaUrl = options.ollamaUrl ?? "http://127.0.0.1:11434";
    ollama =
      options.ollamaProbeOverride ?? (await probeOllama(ollamaUrl));

    if (ollama.reachable) {
      let chosen: string | null = null;
      if (options.embedModel) {
        chosen =
          matchInstalledModel(ollama.models, options.embedModel) ??
          options.embedModel;
      } else {
        for (const preferred of PREFERRED_EMBED_MODELS) {
          const hit = matchInstalledModel(ollama.models, preferred);
          if (hit) {
            chosen = hit;
            break;
          }
        }
      }

      if (chosen) {
        embedCfg = {
          provider: "ollama",
          base_url: ollama.baseUrl,
          model: chosen,
          api_key_env: "",
        };
      }
    } else if (options.embedModel) {
      throw new Error(
        `Ollama is not reachable at ${ollamaUrl} (${ollama.error ?? "connection failed"}). Start Ollama and pull "${options.embedModel}" first.`,
      );
    }
  }

  const nextConfig: ZhiConfig = {
    ...current,
    models: {
      extract: extractCfg,
      consolidate: consolidateCfg,
      embed: embedCfg,
    },
  };

  let embedder: EmbeddingProvider | undefined = options.embedderOverride;
  let embeddingVerified = false;
  let embeddingDimensions: number | null = null;

  if (!embedder && embedCfg) {
    embedder = createEmbeddingProvider(embedCfg);
  }

  if (embedder) {
    const probe = await embedder.embed(["zhi setup embedding connectivity check"]);
    const first = probe.vectors[0];
    if (!first || first.length === 0) {
      throw new Error("Embedding verification returned an empty vector.");
    }
    embeddingVerified = true;
    embeddingDimensions = first.length;
  }

  await store.saveConfig(nextConfig);

  let reindex: ReindexReport | null = null;
  if (!options.skipReindex) {
    reindex = await index.reindex(store, embedder);
  }

  const doctor = await store.doctor();

  return {
    location: store.storage.location,
    config: nextConfig,
    ollama,
    embeddingVerified,
    embeddingDimensions,
    reindex,
    doctor,
  };
}
