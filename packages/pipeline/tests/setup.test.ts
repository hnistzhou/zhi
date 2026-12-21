import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore } from "@zhi/core";
import { type EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";
import { setupStore } from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-setup-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const mockEmbedder: EmbeddingProvider = {
  async embed(texts: string[]) {
    return {
      model: "bge-m3:latest",
      vectors: texts.map(() => new Float32Array([0.5, 0.5, 0.5, 0.5])),
    };
  },
};

describe("zhi setup onboarding", () => {
  test("configures host LLM + Ollama embed, verifies vector dims, builds embeddings, and passes doctor with 0 warnings", async () => {
    const home = await makeTempHome();
    const store = ZhiStore.openLocal(home);
    const index = ZhiIndex.openForStore(store);

    try {
      const report = await setupStore(store, index, {
        ollamaProbeOverride: {
          reachable: true,
          baseUrl: "http://127.0.0.1:11434",
          models: ["bge-m3:latest"],
        },
        embedderOverride: mockEmbedder,
      });

      expect(report.config.models.extract?.provider).toBe("host");
      expect(report.config.models.consolidate?.provider).toBe("host");
      expect(report.config.models.embed?.provider).toBe("ollama");
      expect(report.config.models.embed?.model).toBe("bge-m3:latest");
      expect(report.embeddingVerified).toBe(true);
      expect(report.embeddingDimensions).toBe(4);
      expect(report.reindex?.indexedEmbeddings).toBeGreaterThanOrEqual(4);

      expect(report.doctor.ok).toBe(true);
      const modelCheck = report.doctor.checks.find(
        (c) => c.name === "models_configured",
      );
      expect(modelCheck?.status).toBe("ok");
      expect(modelCheck?.detail).toContain("extract=host");
      expect(modelCheck?.detail).toContain("embed=ollama/bge-m3:latest");
    } finally {
      index.close();
    }
  });
});
