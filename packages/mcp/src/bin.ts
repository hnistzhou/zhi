#!/usr/bin/env bun
import { runStdioMcpServer } from "./server.ts";

let home: string | undefined;
let harness: string | undefined;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === "--home") home = argv[++i];
  else if (arg.startsWith("--home=")) home = arg.slice("--home=".length);
  else if (arg === "--harness") harness = argv[++i];
  else if (arg.startsWith("--harness=")) harness = arg.slice("--harness=".length);
}

await runStdioMcpServer({ home, harness });
