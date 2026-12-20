import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZhiStore, resolveSpaceFromCwd } from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-store-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ZhiStore", () => {
  test("init is idempotent and preserves existing user files", async () => {
    const home = await makeTempHome();
    const store = ZhiStore.openLocal(home);

    const first = await store.init();
    expect(first.created.length).toBeGreaterThanOrEqual(7);
    expect(first.existing.length).toBe(0);

    // Edit preferences.md manually
    const pref = await store.storage.read("profile/preferences.md");
    await store.storage.write(
      "profile/preferences.md",
      `${pref!.content}\n- Prefer concise answers.\n`,
    );

    // Running init again must not overwrite preferences.md
    const second = await store.init();
    expect(second.created.length).toBe(0);
    expect(second.existing).toContain("profile/preferences.md");

    const after = await store.storage.read("profile/preferences.md");
    expect(after!.content).toContain("Prefer concise answers.");
  });

  test("pause, resume, status, and doctor report accurate state", async () => {
    const home = await makeTempHome();
    const store = ZhiStore.openLocal(home);

    // Uninitialized doctor reports error
    const uninitReport = await store.doctor();
    expect(uninitReport.ok).toBe(false);

    await store.init();

    const paused = await store.pause("private session");
    expect(paused.paused).toBe(true);
    expect(paused.paused_reason).toBe("private session");

    const status = await store.getStatus();
    expect(status.initialized).toBe(true);
    expect(status.paused).toBe(true);
    expect(status.counts.profile).toBe(3);
    expect(status.counts.wiki).toBe(1); // wiki/index.md

    const resumed = await store.resume();
    expect(resumed.paused).toBe(false);
    expect(resumed.paused_reason).toBeNull();

    const healthy = await store.doctor();
    expect(healthy.ok).toBe(true);

    // Corrupt a markdown file's frontmatter and verify doctor catches it
    await store.storage.write("wiki/broken.md", "# missing frontmatter\n");
    const broken = await store.doctor();
    expect(broken.ok).toBe(false);
    const fmCheck = broken.checks.find((c) => c.name === "markdown_frontmatter");
    expect(fmCheck?.status).toBe("error");
  });

  test("resolveSpaceFromCwd derives clean machine-independent space slug", async () => {
    const dir = await makeTempHome();
    const scope = resolveSpaceFromCwd(dir);
    expect(scope.startsWith("space:")).toBe(true);
    expect(scope.includes("/")).toBe(false);

    // Non-git generic containers and $HOME fall back to personal instead of polluting wiki/spaces/
    const { mkdir } = await import("node:fs/promises");
    const genericWorkspace = path.join(dir, "workspace");
    const genericDesktop = path.join(dir, "Desktop");
    await mkdir(genericWorkspace, { recursive: true });
    await mkdir(genericDesktop, { recursive: true });
    expect(resolveSpaceFromCwd(genericWorkspace)).toBe("personal");
    expect(resolveSpaceFromCwd(genericDesktop)).toBe("personal");
    expect(resolveSpaceFromCwd(os.homedir())).toBe("personal");
  });
});
