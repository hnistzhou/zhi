import {
  DOCUMENT_KINDS,
  type DocumentKind,
  type ScopeRef,
  WRITABLE_DOCUMENT_KINDS,
  ZhiStore,
  isDocumentKind,
  isValidScope,
  resolveSpaceFromCwd,
} from "@zhi/core";
import { type EmbeddingProvider, ZhiIndex } from "@zhi/index-sqlite";
import {
  type ConsolidationExtractionPayload,
  applyConsolidation,
  compactDocumentWithArchive,
  createEmbeddingProvider,
  forgetItem,
  generateDashboard,
  ingestSource,
  prepareConsolidation,
  readAudit,
  recordAudit,
  rememberItem,
  restoreItem,
} from "@zhi/pipeline";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MCP_SERVER_INFO = {
  name: "zhi-mcp",
  version: "0.1.0",
};

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const WRITABLE_KINDS = [...WRITABLE_DOCUMENT_KINDS];

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "zhi_search",
    description:
      "Search zhi memories and wiki knowledge (BM25 + RAG + graph). ONLY call when: (1) user references prior decisions/bugs/saved articles, (2) a relevant page appears in the injected _index.md map, (3) before major architectural decisions or complex debugging, or (4) user explicitly asks to search. Do NOT call routinely for ordinary coding edits.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 2000 },
        scope: {
          type: "string",
          description: "Optional scope filter: 'personal' or 'space:<slug>'",
        },
        kind: {
          type: "string",
          enum: [...DOCUMENT_KINDS],
          description: "Optional document kind filter",
        },
        top_k: { type: "integer", minimum: 1, maximum: 30 },
        include_history: {
          type: "boolean",
          description: "Include superseded/retired historical records",
        },
        include_raw: {
          type: "boolean",
          description: "Include raw ingested source chunks",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "zhi_read",
    description:
      "Read a memory, wiki page, or raw source progressively by id, uri, or logical path. Long documents are capped to read_default_max_tokens with a full heading outline; pass section or offset_chars to read specific parts.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          minLength: 1,
          description: "ULID, zhi:// URI, raw:<id>, or logical path",
        },
        section: {
          type: "string",
          description: "Optional heading name (from outline) to read a specific section",
        },
        offset_chars: {
          type: "integer",
          minimum: 0,
          description: "Optional character offset for paginated continuation",
        },
        max_tokens: {
          type: "integer",
          minimum: 100,
          description: "Optional token cap override for this read",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "zhi_remember",
    description:
      "Explicitly persist a confirmed profile detail, preference, decision, playbook, or deep-dialogue insight into zhi. For profile/preference, sections are open-ended H2 headings (reuse existing or create custom freely; append （on-demand） for low-frequency/sensitive background omitted from A-tier startup context). ONLY call when the user asks to remember/save something or finalizes a major decision; routine capture runs automatically in the background.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        content: { type: "string", minLength: 1 },
        kind: { type: "string", enum: WRITABLE_KINDS },
        scope: {
          type: "string",
          description: "Defaults to current workspace space or personal",
        },
        section: {
          type: "string",
          description:
            "Optional H2 section heading for profile/preference (open-ended: reuse existing or create any custom heading; append （on-demand） to omit from A-tier startup context).",
        },
        on_demand: {
          type: "boolean",
          description:
            "When true for profile/preference, places the entry into an （on-demand） section excluded from A-tier startup context.",
        },
        entities: { type: "array", items: { type: "string" } },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "IDs of older memories superseded by this entry",
        },
        pinned: { type: "boolean" },
        ttl_days: { type: "integer", minimum: 1 },
        task_state: {
          type: "string",
          enum: ["ongoing", "completed"],
          description: "Optional task lifecycle state (ongoing items never auto-retire)",
        },
      },
      required: ["title", "content", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "zhi_ingest",
    description:
      "Ingest raw text, a local document file (md/txt/html/docx/pdf), or a web URL into the immutable raw layer and index it for retrieval.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["text", "file", "url"] },
        content: { type: "string" },
        file_path: { type: "string" },
        url: { type: "string" },
        title: { type: "string" },
        scope: { type: "string" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  },
  {
    name: "zhi_forget",
    description:
      "Retire (default) or hard-delete a memory/wiki entry by id, uri, or logical path.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", minLength: 1 },
        hard: { type: "boolean", description: "Physically delete instead of retiring" },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "zhi_status",
    description:
      "Inspect zhi store health, counts, audit log, pause/resume capture, or run in-host consolidation (consolidate_prepare / consolidate_apply).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "doctor",
            "audit",
            "dashboard",
            "pause",
            "resume",
            "restore",
            "compact",
            "consolidate_prepare",
            "consolidate_apply",
          ],
        },
        target: {
          type: "string",
          description: "Target id/uri/path for restore or compact actions",
        },
        content: {
          type: "string",
          description: "Compacted Markdown body for action=compact (original is automatically archived to raw/)",
        },
        reason: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        harness: {
          type: "string",
          description: "Harness name for consolidate_prepare / consolidate_apply",
        },
        payload_json: {
          type: "string",
          description: "Extracted JSON string for consolidate_apply",
        },
      },
      additionalProperties: false,
    },
  },
];

export interface McpRuntimeContext {
  store: ZhiStore;
  index: ZhiIndex;
  cwd: string;
  harness?: string | undefined;
  embedder?: EmbeddingProvider | undefined;
}

async function resolveOptionalEmbedder(
  ctx: McpRuntimeContext,
): Promise<EmbeddingProvider | undefined> {
  if (ctx.embedder) return ctx.embedder;
  const cfg = await ctx.store.getConfig();
  if (cfg.models.embed) {
    return createEmbeddingProvider(cfg.models.embed);
  }
  return undefined;
}

function textResult(
  payload: unknown,
  isError: boolean = false,
  compactJson: boolean = false,
): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  const text =
    typeof payload === "string"
      ? payload
      : compactJson
        ? JSON.stringify(payload)
        : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    isError,
  };
}

function defaultScope(cwd: string, explicit?: unknown): ScopeRef {
  if (typeof explicit === "string" && explicit.trim()) {
    const trimmed = explicit.trim();
    if (!isValidScope(trimmed)) {
      throw new Error(`Invalid scope: ${trimmed}`);
    }
    return trimmed;
  }
  return resolveSpaceFromCwd(cwd);
}

export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpRuntimeContext,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError: boolean }> {
  try {
    if (!(await ctx.store.isInitialized())) {
      await ctx.store.init();
    }

    switch (name) {
      case "zhi_search": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return textResult("query must be a non-empty string", true);

        let scope: ScopeRef | undefined;
        if (typeof args.scope === "string" && args.scope.trim()) {
          if (!isValidScope(args.scope.trim())) {
            return textResult(`Invalid scope: ${args.scope}`, true);
          }
          scope = args.scope.trim() as ScopeRef;
        }
        let kind: DocumentKind | undefined;
        if (typeof args.kind === "string" && args.kind.trim()) {
          if (!isDocumentKind(args.kind.trim())) {
            return textResult(`Invalid kind: ${args.kind}`, true);
          }
          kind = args.kind.trim() as DocumentKind;
        }

        if (ctx.index.stats().documents === 0) {
          await ctx.index.reindex(ctx.store);
        }

        const embedder = await resolveOptionalEmbedder(ctx);
        const cfg = await ctx.store.getConfig();
        const res = await ctx.index.search(
          {
            query,
            scope,
            currentSpace: resolveSpaceFromCwd(ctx.cwd),
            kind,
            topK:
              typeof args.top_k === "number"
                ? args.top_k
                : cfg.budgets.search_default_top_k,
            maxCardRefs: cfg.budgets.search_card_max_refs,
            includeHistory: args.include_history === true,
            includeRaw: args.include_raw === true,
            hotWindowDays: cfg.loop.hot_window_days,
          },
          embedder,
        );

        await recordAudit(ctx.store, {
          action: "search",
          harness: ctx.harness,
          summary: `query="${query.slice(0, 80)}" hits=${res.hits.length}`,
          refs: res.hits.map((h) => h.id),
        });

        return textResult(res, false, true);
      }

      case "zhi_read": {
        const target = typeof args.target === "string" ? args.target.trim() : "";
        if (!target) return textResult("target is required", true);
        if (ctx.index.stats().documents === 0) {
          await ctx.index.reindex(ctx.store);
        }
        const cfg = await ctx.store.getConfig();
        const hasExplicitMax =
          typeof args.max_tokens === "number" && args.max_tokens > 0;
        const maxTokens = hasExplicitMax
          ? (args.max_tokens as number)
          : cfg.budgets.read_default_max_tokens;
        const indexMaxTokens = hasExplicitMax
          ? undefined
          : cfg.budgets.read_index_max_tokens;
        const offsetChars =
          typeof args.offset_chars === "number" && args.offset_chars >= 0
            ? args.offset_chars
            : undefined;
        const section =
          typeof args.section === "string" && args.section.trim()
            ? args.section.trim()
            : undefined;
        const doc = ctx.index.readDocument(target, {
          maxTokens,
          indexMaxTokens,
          offsetChars,
          section,
          encoding: cfg.budgets.token_encoding,
        });
        if (!doc) return textResult(`Document not found: ${target}`, true);
        await recordAudit(ctx.store, {
          action: "read",
          harness: ctx.harness,
          summary: `read ${doc.path}${doc.truncated ? ` (truncated ${doc.returnedTokens}/${doc.totalTokens}t)` : ""}`,
          refs: [doc.id],
        });
        return textResult(doc, false, true);
      }

      case "zhi_remember": {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const content = typeof args.content === "string" ? args.content.trim() : "";
        const kindRaw = typeof args.kind === "string" ? args.kind.trim() : "";
        if (!title || !content) {
          return textResult("title and content are required", true);
        }
        if (
          !isDocumentKind(kindRaw) ||
          kindRaw === "raw" ||
          kindRaw === "index"
        ) {
          return textResult(`Invalid writable kind: ${kindRaw}`, true);
        }
        const scope =
          kindRaw === "profile" ||
          kindRaw === "preference" ||
          kindRaw === "interest" ||
          kindRaw === "principle"
            ? "personal"
            : defaultScope(ctx.cwd, args.scope);

        const embedder = await resolveOptionalEmbedder(ctx);
        const res = await rememberItem(
          ctx.store,
          ctx.index,
          {
            title,
            content,
            kind: kindRaw,
            scope,
            section:
              typeof args.section === "string" && args.section.trim()
                ? args.section.trim()
                : undefined,
            onDemand:
              typeof args.on_demand === "boolean" ? args.on_demand : undefined,
            entities: Array.isArray(args.entities)
              ? args.entities.filter((v): v is string => typeof v === "string")
              : undefined,
            supersedes: Array.isArray(args.supersedes)
              ? args.supersedes.filter((v): v is string => typeof v === "string")
              : undefined,
            pinned: typeof args.pinned === "boolean" ? args.pinned : undefined,
            ttlDays: typeof args.ttl_days === "number" ? args.ttl_days : undefined,
            taskState:
              args.task_state === "ongoing" || args.task_state === "completed"
                ? args.task_state
                : undefined,
            author: "ai",
          },
          { embedder },
        );
        return textResult(res);
      }

      case "zhi_ingest": {
        const kind = args.kind;
        if (kind !== "text" && kind !== "file" && kind !== "url") {
          return textResult("kind must be text, file, or url", true);
        }
        const scope = defaultScope(ctx.cwd, args.scope);
        const embedder = await resolveOptionalEmbedder(ctx);
        const res = await ingestSource(
          ctx.store,
          ctx.index,
          {
            kind,
            content: typeof args.content === "string" ? args.content : undefined,
            filePath:
              typeof args.file_path === "string" ? args.file_path : undefined,
            url: typeof args.url === "string" ? args.url : undefined,
            title: typeof args.title === "string" ? args.title : undefined,
            scope,
          },
          { embedder },
        );
        await recordAudit(ctx.store, {
          action: "ingest",
          harness: ctx.harness,
          summary: `${kind} -> ${res.rawPath}${res.deduplicated ? " (dedup)" : ""}`,
          refs: [`raw:${res.rawId}`],
        });
        return textResult(res);
      }

      case "zhi_forget": {
        const target = typeof args.target === "string" ? args.target.trim() : "";
        if (!target) return textResult("target is required", true);
        const res = await forgetItem(ctx.store, ctx.index, target, {
          hard: args.hard === true,
        });
        return textResult(res, !res.found);
      }

      case "zhi_status": {
        const action = typeof args.action === "string" ? args.action : "status";
        if (action === "doctor") {
          const report = await ctx.store.doctor();
          const st = ctx.index.stats();
          const derivedCheck = report.checks.find((c) => c.name === "derived_index");
          if (derivedCheck && st.documents > 0) {
            derivedCheck.detail = `index/zhi.sqlite ready (docs=${st.documents}, chunks=${st.chunks}, embeddings=${st.embeddings}, relations=${st.relations})`;
            if (st.embeddings === 0) {
              derivedCheck.status = "warn";
              derivedCheck.detail += '; run "zhi setup" or "zhi reindex" to build vectors';
            }
          }
          return textResult(report);
        }
        if (action === "audit") {
          const limit = typeof args.limit === "number" ? args.limit : 20;
          return textResult(await readAudit(ctx.store, limit));
        }
        if (action === "dashboard") {
          const report = await generateDashboard(ctx.store, ctx.index);
          const snap = await ctx.store.storage.read(report.path);
          return textResult(
            {
              report,
              markdown: snap?.content ?? "",
            },
            false,
            true,
          );
        }
        if (action === "restore") {
          const target = typeof args.target === "string" ? args.target.trim() : "";
          if (!target) return textResult("target is required for action=restore", true);
          const embedder = await resolveOptionalEmbedder(ctx);
          const res = await restoreItem(ctx.store, ctx.index, target, { embedder });
          return textResult(res, !res.found);
        }
        if (action === "compact") {
          const target = typeof args.target === "string" ? args.target.trim() : "";
          const content = typeof args.content === "string" ? args.content.trim() : "";
          if (!target || !content) {
            return textResult(
              "target and content are required for action=compact",
              true,
            );
          }
          const embedder = await resolveOptionalEmbedder(ctx);
          const res = await compactDocumentWithArchive(
            ctx.store,
            ctx.index,
            target,
            content,
            { author: "human", embedder },
          );
          return textResult(res, !res.found);
        }
        if (action === "pause") {
          const reason = typeof args.reason === "string" ? args.reason : undefined;
          return textResult(await ctx.store.pause(reason));
        }
        if (action === "resume") {
          return textResult(await ctx.store.resume());
        }
        if (action === "consolidate_prepare") {
          const targetHarness =
            (typeof args.harness === "string" && args.harness.trim()) ||
            ctx.harness ||
            "antigravity";
          const embedder = await resolveOptionalEmbedder(ctx);
          const bundle = await prepareConsolidation(ctx.store, ctx.index, {
            harness: targetHarness,
            embedder,
          });
          return textResult(bundle);
        }
        if (action === "consolidate_apply") {
          const targetHarness =
            (typeof args.harness === "string" && args.harness.trim()) ||
            ctx.harness ||
            "antigravity";
          const rawJson =
            typeof args.payload_json === "string" ? args.payload_json.trim() : "";
          if (!rawJson) {
            return textResult(
              "payload_json is required for action=consolidate_apply",
              true,
            );
          }
          const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(rawJson);
          const payload = JSON.parse(
            fenced?.[1]?.trim() ?? rawJson,
          ) as ConsolidationExtractionPayload;
          const embedder = await resolveOptionalEmbedder(ctx);
          const report = await applyConsolidation(ctx.store, ctx.index, payload, {
            harness: targetHarness,
            embedder,
          });
          return textResult(report);
        }
        return textResult(await ctx.store.getStatus());
      }

      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  } catch (err) {
    return textResult(`Error: ${(err as Error).message}`, true);
  }
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  ctx: McpRuntimeContext,
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: MCP_SERVER_INFO,
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    const result = await callMcpTool(toolName, toolArgs, ctx);
    return {
      jsonrpc: "2.0",
      id,
      result,
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${req.method}`,
    },
  };
}

export async function runStdioMcpServer(options?: {
  home?: string | undefined;
  cwd?: string | undefined;
  harness?: string | undefined;
}): Promise<void> {
  const store = ZhiStore.openLocal(options?.home);
  if (!(await store.isInitialized())) {
    await store.init();
  }
  const index = ZhiIndex.openForStore(store);
  const ctx: McpRuntimeContext = {
    store,
    index,
    cwd: options?.cwd ?? process.cwd(),
    harness: options?.harness ?? "mcp",
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");

  const processLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
      return;
    }

    const resp = await handleMcpRequest(parsed, ctx);
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  };

  let queue = Promise.resolve();
  for await (const chunk of process.stdin) {
    buffer += String(chunk);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      queue = queue.then(() => processLine(line));
    }
  }
  await queue;
  index.close();
}
