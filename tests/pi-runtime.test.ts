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

test("real Pi 1.10 loads the extension and persists feedback through a real session", { timeout: 20_000 }, async () => {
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
    assert.ok(extension.flags.has("behavior-judge-max-reviews"));
    assert.ok(extension.flags.has("behavior-judge-token-budget"));
    assert.ok(extension.flags.has("behavior-verify-commands"));

    const sessionManager = SessionManager.inMemory(cwd);
    const identity = { provider: "fake-local", model: "fake-model", thinking: "off" };
    sessionManager.appendCustomEntry("pi-behavior-fix/report-v1", {
      version: 1,
      identity,
      timestamp: Date.now(),
      outcome: "completed",
      checks: { editRead: { passed: 0, total: 1 } },
      metrics: { attempted: 1, executed: 1, notExecuted: 0, errors: 0, maxGap: 1, visibleUpdates: 1, durationMs: 1, tokens: 1, outputTokens: 1, knownMutations: 0 },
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
      assert.match(serialized, /\[历史行为纠偏\]/);
      assert.match(serialized, /下一步：修改前先 read 实际文件/);
      assert.doesNotMatch(serialized, /可观测综合分|上一轮耗时观察|上一轮得分依据/);
      const entries = sessionManager.getBranch();
      const report = entries.find((entry: any) => entry.type === "custom" && entry.customType === "pi-behavior-fix/report-v1" && entry.data?.outcome === "completed" && entry.data?.metrics?.attempted === 1);
      assert.ok(report);
      const reports = entries.filter((entry: any) => entry.type === "custom" && entry.customType === "pi-behavior-fix/report-v1");
      assert.equal(reports.length, 2);
    } finally {
      session.dispose();
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});
