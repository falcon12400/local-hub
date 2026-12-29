import test from "node:test";
import assert from "node:assert/strict";
import { AGY_MODEL_ERR_RE, pickClosestAgyModel, agyFallbackModel } from "../src/agy/adapter.mjs";

const MODELS = [
  { id: "gemini-4-neon-high", name: "Gemini Neon (High)" },
  { id: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
  { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
  { id: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
  { id: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];

test("模型失效判定：只認模型不存在／不認得，不誤判額度、斷線或圖片爆額", () => {
  assert.ok(AGY_MODEL_ERR_RE.test("error: failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found"));
  assert.ok(AGY_MODEL_ERR_RE.test('error: invalid model selection (--model "gemini-4-neon-medium" --effort ""): model gemini-4-neon-medium is not recognized as a known model'));
  for (const s of ["quota exceeded", "connection reset", "timeout", "mediaresolve: request inline media", "agy 結束代碼 1"]) {
    assert.ok(!AGY_MODEL_ERR_RE.test(s), `should not match: ${s}`);
  }
});

test("挑選最接近模型：原模型還在就原模型重試；預設模型退到中階 Gemini Medium；不擅自升貴模型", () => {
  assert.deepEqual(pickClosestAgyModel("gemini-4-neon-medium", MODELS), { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)", same: true });
  assert.deepEqual(pickClosestAgyModel(null, MODELS), { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)", same: false });
  assert.deepEqual(pickClosestAgyModel("", MODELS), { id: "gemini-4-neon-medium", name: "Gemini Neon (Medium)", same: false });
  assert.equal(pickClosestAgyModel("claude-sonnet-4-5-medium", MODELS).id, "claude-sonnet-5-5-medium");
  assert.equal(pickClosestAgyModel("claude-sonnet-4-5-low", MODELS).id, "claude-sonnet-5-5-low");
  assert.equal(pickClosestAgyModel("gemini-3-carbon-medium", MODELS).id, "gemini-4-carbon-medium");
  assert.equal(pickClosestAgyModel("gemini-3-pro-high", MODELS).id, "gemini-4-neon-high");
  assert.equal(pickClosestAgyModel("claude-opus-4-5-high", MODELS).id, "claude-opus-5-5-high");
  assert.equal(pickClosestAgyModel(null, []), null);
});

test("模型失效自動回退：預設模型壞掉時強制重拉清單、改用中階重試一次、成功後回報落盤", async () => {
  const id = "11111111-1111-1111-1111-111111111111";
  let forced = false, sentModels = [], fallbacks = [];
  const failure = { status: "failed", detail: "unknown model key MODEL_PLACEHOLDER_M532: model not found", via: "agy-print" };
  const r = await agyFallbackModel(id, id, "你好", {
    model: null,
    onModelFallback: (x) => fallbacks.push(x),
  }, failure, {
    fetchModels: async (o) => { forced = Boolean(o?.force); return MODELS; },
    send: async (_id, _text, o) => { sentModels.push(o.model); return { status: "replied", reply: "ok", via: "agy-print" }; },
  });
  assert.equal(forced, true);
  assert.deepEqual(sentModels, ["gemini-4-neon-medium"]);
  assert.equal(r.status, "replied");
  assert.deepEqual(fallbacks, [{ entryId: id, oldModel: null, newModel: "gemini-4-neon-medium", newModelName: "Gemini Neon (Medium)" }]);
});

test("模型失效自動回退：原模型仍在清單只重試不換檔；重試失敗不落盤、不無限迴圈", async () => {
  const id = "22222222-2222-2222-2222-222222222222";
  const failure = { status: "failed", detail: "invalid model selection: not recognized as a known model", via: "agy-print" };
  let fallbacks = 0, calls = 0;
  const rSame = await agyFallbackModel(id, id, "hi", {
    model: "gemini-4-neon-medium",
    onModelFallback: () => { fallbacks++; },
  }, failure, {
    fetchModels: async () => MODELS,
    send: async () => { calls++; return { status: "replied", reply: "ok", via: "agy-print" }; },
  });
  assert.equal(rSame.status, "replied");
  assert.equal(calls, 1);
  assert.equal(fallbacks, 0);

  let failCalls = 0;
  const rFail = await agyFallbackModel(id, id, "hi", {
    model: "claude-sonnet-4-5-medium",
    onModelFallback: () => { fallbacks++; },
  }, failure, {
    fetchModels: async () => MODELS,
    send: async () => { failCalls++; return { status: "failed", detail: "still broken", via: "agy-print" }; },
  });
  assert.equal(rFail.status, "failed");
  assert.equal(failCalls, 1);
  assert.equal(fallbacks, 0);
  assert.match(rFail.detail, /claude-sonnet-5-5-medium/);
});
