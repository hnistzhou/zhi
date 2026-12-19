import type { ModelEndpointConfig } from "@zhi/core";
import type { EmbeddingBatchResult, EmbeddingProvider } from "@zhi/index-sqlite";

export interface LlmClient {
  completeJson<T>(systemPrompt: string, userPrompt: string): Promise<T>;
}

function resolveApiKey(cfg: ModelEndpointConfig): string {
  if (!cfg.api_key_env) return "";
  return process.env[cfg.api_key_env] ?? "";
}

function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced && fenced[1]) return fenced[1].trim();
  return trimmed;
}

export function createLlmClient(cfg: ModelEndpointConfig): LlmClient {
  if (cfg.provider === "host") {
    throw new Error(
      'Model role uses provider="host"; delegate extraction/consolidation to the active host agent (e.g. zhi consolidate --prepare / --apply).',
    );
  }
  return {
    async completeJson<T>(systemPrompt: string, userPrompt: string): Promise<T> {
      const apiKey = resolveApiKey(cfg);
      const base = cfg.base_url.replace(/\/+$/, "");

      if (cfg.provider === "anthropic") {
        const resp = await fetch(`${base}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: cfg.model,
            max_tokens: 4096,
            system: systemPrompt,
            messages: [{ role: "user", content: userPrompt }],
          }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!resp.ok) {
          throw new Error(`Anthropic API error (${resp.status}): ${await resp.text()}`);
        }
        const data = (await resp.json()) as {
          content?: Array<{ type: string; text?: string }>;
        };
        const text =
          data.content?.find((c) => c.type === "text")?.text ?? "{}";
        return JSON.parse(extractJsonPayload(text)) as T;
      }

      if (cfg.provider === "ollama") {
        const resp = await fetch(`${base}/api/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: cfg.model,
            stream: false,
            format: "json",
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
          signal: AbortSignal.timeout(60_000),
        });
        if (!resp.ok) {
          throw new Error(`Ollama API error (${resp.status}): ${await resp.text()}`);
        }
        const data = (await resp.json()) as { message?: { content?: string } };
        return JSON.parse(extractJsonPayload(data.message?.content ?? "{}")) as T;
      }

      // Default: openai-compatible
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const resp = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: cfg.model,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!resp.ok) {
        throw new Error(
          `OpenAI-compatible API error (${resp.status}): ${await resp.text()}`,
        );
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content ?? "{}";
      return JSON.parse(extractJsonPayload(text)) as T;
    },
  };
}

export function createEmbeddingProvider(
  cfg: ModelEndpointConfig,
): EmbeddingProvider {
  return {
    async embed(texts: string[]): Promise<EmbeddingBatchResult> {
      if (texts.length === 0) {
        return { model: cfg.model, vectors: [] };
      }
      const apiKey = resolveApiKey(cfg);
      const base = cfg.base_url.replace(/\/+$/, "");

      if (cfg.provider === "ollama") {
        // Prefer modern batch endpoint /api/embed; fall back to legacy /api/embeddings
        const batchResp = await fetch(`${base}/api/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: cfg.model, input: texts }),
          signal: AbortSignal.timeout(60_000),
        });
        if (batchResp.ok) {
          const data = (await batchResp.json()) as { embeddings?: number[][] };
          if (Array.isArray(data.embeddings) && data.embeddings.length === texts.length) {
            return {
              model: cfg.model,
              vectors: data.embeddings.map((e) => Float32Array.from(e)),
            };
          }
        }

        const vectors: Float32Array[] = [];
        for (const text of texts) {
          const resp = await fetch(`${base}/api/embeddings`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: cfg.model, prompt: text }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!resp.ok) {
            throw new Error(`Ollama embed error (${resp.status}): ${await resp.text()}`);
          }
          const data = (await resp.json()) as { embedding: number[] };
          vectors.push(Float32Array.from(data.embedding));
        }
        return { model: cfg.model, vectors };
      }

      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const resp = await fetch(`${base}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: cfg.model, input: texts }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!resp.ok) {
        throw new Error(`Embedding API error (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as {
        data: Array<{ index: number; embedding: number[] }>;
      };
      const ordered = [...data.data].sort((a, b) => a.index - b.index);
      return {
        model: cfg.model,
        vectors: ordered.map((item) => Float32Array.from(item.embedding)),
      };
    },
  };
}
