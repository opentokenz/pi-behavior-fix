import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

test("real Pi 1.10 loads the lightweight extension and delivers late review history", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "behavior-fix-pi-runtime-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  mkdirSync(agentDir);
  mkdirSync(cwd);

  const requests: any[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => { raw += chunk; });
    request.on("end", () => {
      try { requests.push(JSON.parse(raw)); } catch { requests.push(raw); }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      send({ id: "chatcmpl-runtime", object: "chat.completion.chunk", created: 1, model: "fake-model", choices: [{ index: 0, delta: { role: "assistant", content: "集成测试完成。" }, finish_reason: null }] });
      send({ id: "chatcmpl-runtime", object: "chat.completion.chunk", created: 1, model: "fake-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    modelRuntime.registerProvider("fake-local", {
      name: "Fake Local",
      baseUrl,
      apiKey: "test-key",
      api: "openai-completions",
      models: [{
        type: "chat",
        id: "fake-model",
        name: "Fake Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32_000,
        maxTokens: 4096,
      }],
    });
    const model = modelRuntime.getModel("fake-local", "fake-model");
    assert.ok(model);

    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [resolve("src/index.ts")],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await resourceLoader.reload();
    const loaded = resourceLoader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions.find(item => item.resolvedPath.endsWith("src/index.ts"));
    assert.ok(extension, JSON.stringify(loaded.extensions.map(item => item.resolvedPath)));
    assert.ok(extension.flags.has("behavior-fix"));
    assert.ok(extension.flags.has("behavior-judge-model"));
    assert.ok(extension.flags.has("behavior-judge-after"));
    assert.ok(extension.flags.has("behavior-judge-max-reviews"));
    assert.ok(extension.flags.has("behavior-judge-token-budget"));
    assert.ok(!extension.flags.has("behavior-verify-commands"));
    assert.ok(!extension.flags.has("behavior-gate"));
    assert.ok(!extension.flags.has("behavior-ab"));

    const sessionManager = SessionManager.inMemory(cwd);
    const identity = { provider: "fake-local", model: "fake-model", thinking: "off" };
    sessionManager.appendCustomEntry("pi-behavior-fix/review-v1", {
      version: 1,
      identity,
      timestamp: Date.now(),
      outcome: "completed",
      operations: 20,
      metrics: { attempted: 20, executed: 20, notExecuted: 0, errors: 0, visibleUpdates: 1, maxGap: 20, durationMs: 1000, tokens: 100 },
      judgeRunId: "prior-run",
      judgePending: 1,
      judgments: [],
    });
    sessionManager.appendCustomEntry("pi-behavior-fix/late-judgment-v1", {
      runId: "prior-run",
      judgment: {
        operations: 20,
        identity,
        status: "ok",
        durationMs: 100,
        delivered: false,
        score: 70,
        reason: "历史问题",
        findings: [{ rule: "先读文件", evidence: "编辑前未读取", action: "修改前先 read 实际文件" }],
      },
    });

    const { session } = await createAgentSession({
      cwd,
      agentDir,
      model,
      thinkingLevel: "off",
      modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
      tools: [],
    });
    try {
      await session.bindExtensions({});
      await session.prompt("请确认集成测试。");
      assert.equal(requests.length, 1);
      const serialized = JSON.stringify(requests[0]);
      assert.match(serialized, /修改前先 read 实际文件/);
      assert.doesNotMatch(serialized, /可观测综合分|上一轮得分依据|behavior-verify-commands/);
      const entries = sessionManager.getBranch();
      const reviews = entries.filter((entry: any) => entry.type === "custom" && entry.customType === "pi-behavior-fix/review-v1");
      assert.equal(reviews.length, 2);
      const deliveries = entries.filter((entry: any) => entry.type === "custom" && entry.customType === "pi-behavior-fix/judgment-delivery-v1");
      assert.equal(deliveries.length, 1);
      assert.equal((deliveries[0] as any).data.runId, "prior-run");
    } finally {
      session.dispose();
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});
