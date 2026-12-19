import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zhi-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  };
}

describe("zhi CLI (Slice 1)", () => {
  test("init -> status -> pause -> resume -> doctor end-to-end", async () => {
    const home = await makeTempHome();

    const initCap = captureIo();
    expect(await runCli(["init", "--home", home, "--json"], initCap.io)).toBe(0);
    const initJson = JSON.parse(initCap.out.join("\n"));
    expect(initJson.location).toBe(home);
    expect(initJson.created).toContain("config.yaml");

    const pauseCap = captureIo();
    expect(
      await runCli(
        ["pause", "--home", home, "--reason", "testing", "--json"],
        pauseCap.io,
      ),
    ).toBe(0);
    expect(JSON.parse(pauseCap.out.join("\n")).paused).toBe(true);

    const statusCap = captureIo();
    expect(await runCli(["status", "--home", home, "--json"], statusCap.io)).toBe(0);
    const statusJson = JSON.parse(statusCap.out.join("\n"));
    expect(statusJson.paused).toBe(true);
    expect(statusJson.counts.profile).toBe(3);

    const resumeCap = captureIo();
    expect(await runCli(["resume", "--home", home, "--json"], resumeCap.io)).toBe(0);
    expect(JSON.parse(resumeCap.out.join("\n")).paused).toBe(false);

    const doctorCap = captureIo();
    expect(await runCli(["doctor", "--home", home, "--json"], doctorCap.io)).toBe(0);
    const doctorJson = JSON.parse(doctorCap.out.join("\n"));
    expect(doctorJson.ok).toBe(true);
  });

  test("returns exit code 1 for unknown command", async () => {
    const cap = captureIo();
    expect(await runCli(["nonexistent"], cap.io)).toBe(1);
    expect(cap.err.join("\n")).toContain("Unknown command");
  });
});
