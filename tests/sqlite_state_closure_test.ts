// tests/sqlite_state_closure_test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { signJWT, verifyJWT } from "../src/auth/jwt";
import {
  getAdminSigningSecret,
  handleAdminCreateGiftCodes,
  handleAdminListGiftCodes
} from "../src/api/admin";
import { handleChat, handleChatContinue } from "../src/api/chat";
import worker from "../src/index";
import {
  abortClaimedContinuationHandshake,
  acquireBrowserTailCredential,
  acquireSessionExecutionLock,
  claimCloudFailoverOwnership,
  claimBrowserMedia,
  claimContinuationHandshake,
  claimSessionUploads,
  commitAuthoritativeSessionTurn,
  computeClientOpRequestDigest,
  computePlanHash,
  ensureActiveSessionState,
  finishRunWithoutCommit,
  handleAbandonSessionRun,
  handleCommitRetrySessionTurn,
  handleCommitSessionTurn,
  handleGetSessionRunResult,
  handleGetSessionState,
  loadAuthoritativeSessionState,
  persistDagStepOutputs,
  hydrateDocumentTextBodies,
  markSessionAwaitingCommit,
  registerAndFreezeDagRunPlan,
  registerPresignedAssetTicket,
  registerStagingGeneratedAsset,
  releaseContinuationHandshakeClaim,
  saveCloudTailResult,
  settleRunBillingPhase,
  settleOrQueueBillingPhase,
  retryPendingBillingSettlements,
  reservePhaseCredits,
  stageOversizedUploadedDocumentText,
  sweepPendingR2Cleanups,
  tombstoneAndPurgeSession,
  verifySessionAssetR2Access
} from "../src/api/session";
import { handleDeleteHistoryItem, handleGetHistory, handleSaveHistory } from "../src/api/history";
import { handleDeleteAccount } from "../src/api/user";
import { handleChatUpload } from "../src/api/presign";
import { handleRedeem } from "../src/api/billing";
import { handleRegister, handleResetPassword } from "../src/api/auth";
import { hashPasswordPBKDF2 } from "../src/lib/password";
import { ACTIVE_USER_EMAIL_SQL, getSession } from "../src/auth/middleware";
import { getPersistentSalt } from "../src/api/billing";
import {
  computeDeterministicSignature,
  lookupDeterministicCache,
  storeDeterministicCache
} from "../src/orchestration/signature";
import { executeDAGStream } from "../src/orchestration/dispatcher";
import { runOrchestrationPipeline } from "../src/orchestration/orchestrator";
import type { Env } from "../src/types";
import type {
  InstantiatedDAG,
  MediaArtifact,
  UnifiedProtocolEnvelope
} from "../src/orchestration/types";

function createRealSqliteD1(
  db: DatabaseSync,
  beforeRun?: (sql: string) => Promise<void>
): D1Database {
  const makePrepared = (sql: string) => {
    let bound: any[] = [];
    const prepObj = {
      bind(...args: any[]) {
        bound = args.map((v) => (v === undefined ? null : v));
        return prepObj;
      },
      async first<T = any>(): Promise<T | null> {
        const stmt = db.prepare(sql);
        const row = stmt.get(...bound);
        return (row ?? null) as T | null;
      },
      async all<T = any>(): Promise<{ results: T[] }> {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...bound);
        return { results: rows as T[] };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const stmt = db.prepare(sql);
        if (beforeRun) await beforeRun(sql);
        const info = stmt.run(...bound);
        return { meta: { changes: Number(info.changes || 0) } };
      },
      _executeSync(): { meta: { changes: number }; results?: unknown[] } {
        const stmt = db.prepare(sql);
        if (/^\s*SELECT\b/i.test(sql)) return { results: stmt.all(...bound), meta: { changes: 0 } };
        const info = stmt.run(...bound);
        return { meta: { changes: Number(info.changes || 0) } };
      }
    };
    return prepObj;
  };

  return {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(statements: any[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((s) => s._executeSync());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw err;
      }
    }
  } as unknown as D1Database;
}

function createSqliteR2(opts?: { failDelete?: boolean }) {
  const objects = new Map<string, { body: Uint8Array; metadata: any }>();
  const r2 = {
    failDelete: !!opts?.failDelete,
    objects,
    async put(key: string, val: any, options?: any) {
      let bytes: Uint8Array;
      if (typeof val === "string") bytes = new TextEncoder().encode(val);
      else if (val instanceof ArrayBuffer) bytes = new Uint8Array(val);
      else if (ArrayBuffer.isView(val))
        bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      else bytes = new Uint8Array(await new Response(val).arrayBuffer());
      objects.set(key, { body: bytes, metadata: options || {} });
      return { key };
    },
    async get(key: string) {
      const hit = objects.get(key);
      if (!hit) return null;
      return {
        size: hit.body.byteLength,
        httpEtag: `"etag-${hit.body.byteLength}"`,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(hit.body.slice());
            controller.close();
          }
        }),
        writeHttpMetadata(headers: Headers) {
          const ct = hit.metadata?.httpMetadata?.contentType;
          if (ct) headers.set("Content-Type", ct);
        },
        async arrayBuffer() {
          return hit.body.slice().buffer;
        },
        async text() {
          return new TextDecoder().decode(hit.body);
        }
      };
    },
    async delete(keys: string | string[]) {
      if (r2.failDelete) {
        throw new Error("Simulated R2 outage");
      }
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) objects.delete(k);
    },
    async list(params?: { prefix?: string; cursor?: string; limit?: number }) {
      const prefix = params?.prefix || "";
      const matched = Array.from(objects.keys())
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key }));
      return { objects: matched, truncated: false, cursor: undefined };
    }
  };
  return r2;
}

function buildSampleDag(overrides?: Partial<InstantiatedDAG>): InstantiatedDAG {
  return {
    topology_mode: "standard",
    template: {
      template_id: "tpl-direct-chat",
      name_zh: "文本直出",
      name_en: "Direct Chat",
      desc_zh: "",
      desc_en: "",
      head_modalities: ["text"],
      tail_modalities: ["text"],
      roles: [],
      priority: 1,
      status: "active"
    },
    candidate_templates: [],
    nodes: [
      {
        node_id: "role-direct-chat",
        role: {
          role_id: "role-direct-chat",
          name_zh: "直接对话",
          name_en: "Direct Chat",
          in_modalities: ["text"],
          out_modalities: ["text"],
          in_degree: 0,
          out_degree: 0,
          requisition_tags: ["#general"],
          compensation_prompts: {}
        },
        selected_model: {
          model_id: "cf_llama31_8b",
          display_name: "Llama 3.1 8B",
          provider: "Cloudflare",
          endpoint: "@cf/meta/llama-3.1-8b-instruct-fp8",
          modalities: ["text"],
          in_modalities: ["text"],
          out_modalities: ["text"],
          tags: ["#general"],
          context_window: 8192,
          max_concurrency: 10,
          active_connections: 0,
          precision: 0.9,
          user_rating: 4.5,
          usage_count: 1,
          cost_per_1k_tokens: 1,
          status: "active",
          is_generalist: 1,
          prior_score: 0.5,
          scenario_anchors: [],
          inference_target: "edge",
          auth_mode: "none",
          api_format: "workers_ai"
        },
        standby_models: [],
        score_details: {
          model: null as any,
          score: 1,
          sim: 1,
          concurrency_penalty: 0,
          specialist_score: 1
        },
        downgraded: false,
        claimed_assets: []
      }
    ],
    reasoning_trace: {
      intent_state: null,
      target_branch_id: "main",
      is_multi_round: false,
      subsistence_filtered_count: 1,
      selected_template_id: "tpl-direct-chat",
      downgrade_events: []
    },
    ...overrides
  };
}

function buildEnvelope(
  sessionId: string,
  userId: string,
  prompt: string,
  extra?: Partial<UnifiedProtocolEnvelope>
): UnifiedProtocolEnvelope {
  return {
    envelope_id: crypto.randomUUID(),
    session_id: sessionId,
    user_id: userId,
    round_index: 1,
    instruction_payload: prompt,
    assets_manifest: [],
    constraint_context: { target_language: "zh", output_style: "concise" },
    metadata: {
      client_timestamp: Date.now(),
      char_count_total: prompt.length,
      estimated_input_tokens: 50
    },
    ...extra
  };
}

async function verifyAdminRegressions(db: DatabaseSync, env: Env, userId: string) {
  env = { ...env, PERSISTENT_DATA_SALT: "admin-regression-test-salt" };
  const token = await signJWT(
    { role: "admin", typ: "admin_session", jti: crypto.randomUUID() },
    await getAdminSigningSecret(env),
    300
  );
  const request = (route: string, body?: object, method = body ? "POST" : "GET") =>
    new Request(`https://nanomesh.local/api/admin/${route}`, {
      method,
      headers: {
        Cookie: `admin_session=${token}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: body && JSON.stringify(body)
    });
  const call = (route: string, body: object, method?: string) =>
    worker.fetch(request(route, body, method), env, {} as ExecutionContext);
  const role = { role_id: "role-vision-extractor", name_zh: "验收识图工" };
  const conflict = await call("roles", { ...role, in_modalities: ["audio"] });
  assert.equal(conflict.status, 409);
  assert.ok((await conflict.json<any>()).affected_templates.includes("tpl-vision-ocr-summary"));
  assert.equal((await call("roles", role)).status, 200);
  assert.deepEqual(
    JSON.parse(
      String(
        db.prepare("SELECT in_modalities FROM dag_roles WHERE role_id = ?").get(role.role_id)
          ?.in_modalities
      )
    ),
    ["image"]
  );
  console.log("  ✓ ADM-07 role edit guard: PASSED");

  db.exec(`CREATE TRIGGER fail_late_gift_code BEFORE INSERT ON gift_codes
    WHEN NEW.note = 'adm-08-rollback' AND
      (SELECT count(*) FROM gift_codes WHERE batch_id = NEW.batch_id) = 50
    BEGIN SELECT RAISE(ABORT, 'test rejected 51st gift code'); END`);
  await assert.rejects(
    handleAdminCreateGiftCodes(
      request("gift-codes", { amount: 1, count: 51, note: "adm-08-rollback" }),
      env
    ),
    /test rejected 51st/
  );
  assert.equal(
    db.prepare("SELECT count(*) AS total FROM gift_codes WHERE note = 'adm-08-rollback'").get()
      ?.total,
    0
  );
  db.exec("DROP TRIGGER fail_late_gift_code");
  const giftBatch = await (
    await handleAdminCreateGiftCodes(request("gift-codes", { amount: 1, count: 500 }), env)
  ).json<any>();
  assert.equal(giftBatch.codes.length, 500);
  assert.equal(
    db
      .prepare("SELECT count(*) AS total FROM gift_codes WHERE batch_id = ?")
      .get(giftBatch.batch_id)?.total,
    500
  );
  console.log("  ✓ ADM-08 51st row rollback and 500-code batch: PASSED");

  const notice = { titleZh: "回归通知", contentZh: "仅在本地测试库写入" };
  for (const target of [undefined, "unknown", "user"]) {
    assert.equal((await call("notifications", { ...notice, target })).status, 400);
  }
  assert.equal(
    db.prepare("SELECT count(*) AS total FROM notifications WHERE title_zh = ?").get(notice.titleZh)
      ?.total,
    0
  );
  for (const config of [{ target: "all" }, { target: "user", targetUser: userId }]) {
    const response = await call("notifications", { ...notice, ...config });
    assert.equal(response.status, 200);
    const { notificationId } = await response.json<any>();
    assert.equal(
      db.prepare("SELECT user_id FROM notifications WHERE notification_id = ?").get(notificationId)
        ?.user_id,
      config.targetUser ?? null
    );
  }
  console.log("  ✓ ADM-09 explicit notification targets: PASSED");

  const adminScript = fs.readFileSync(path.resolve("public/admin.js"), "utf8");
  const script = (start: string, end: string) => {
    const from = adminScript.indexOf(start);
    const to = adminScript.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return adminScript.slice(from, to);
  };
  const listeners = new Map<string, () => Promise<void> | void>();
  const elements = new Map<string, any>();
  const getElement = (id: string) => {
    if (!elements.has(id)) {
      elements.set(id, {
        value: "",
        style: {},
        disabled: false,
        addEventListener(_event: string, listener: () => Promise<void> | void) {
          listeners.set(id, listener);
        }
      });
    }
    return elements.get(id);
  };
  const toasts: string[] = [];
  const context = {
    document: { getElementById: getElement },
    showToast: (message: string) => toasts.push(message)
  };
  const pages: number[] = [];
  getElement("filter-batch-select").value = giftBatch.batch_id;
  runInNewContext(script("async function loadGiftCodes()", "// Filter pills for codes"), {
    ...context,
    currentTab: "gift-codes",
    currentCodePage: 1,
    currentCodeFilter: "all",
    giftCodeListRequest: 0,
    URLSearchParams,
    escapeHtml: String,
    formatLocalDate: String,
    async fetch(url: string) {
      const query = new URL(url, "https://nanomesh.local").searchParams;
      pages.push(Number(query.get("page")));
      return handleAdminListGiftCodes(request(`gift-codes?${query}`), env);
    }
  });
  await listeners.get("codes-next-page")!();
  assert.deepEqual(pages, [2]);
  assert.match(getElement("codes-page-info").textContent, /第 2 \/ 10 页/);
  await listeners.get("codes-prev-page")!();
  assert.deepEqual(pages, [2, 1]);
  assert.equal(getElement("codes-prev-page").disabled, true);
  assert.equal(getElement("codes-next-page").disabled, false);
  console.log("  ✓ ADM-10 gift list page navigation: PASSED");

  let clipboardFailure = true;
  getElement("btn-close-result-modal").disabled = true;
  runInNewContext(
    script(
      "document.getElementById('btn-copy-all-codes').addEventListener",
      "document.getElementById('btn-download-csv').addEventListener"
    ),
    {
      ...context,
      generatedDataForModal: { codes: ["fixture"] },
      navigator: {
        clipboard: {
          async writeText(value: string) {
            if (clipboardFailure) throw new Error("Denied");
            assert.equal(value, "fixture");
          }
        }
      }
    }
  );
  await listeners.get("btn-copy-all-codes")!();
  assert.equal(getElement("btn-close-result-modal").disabled, true);
  assert.match(toasts.at(-1)!, /复制失败/);
  clipboardFailure = false;
  await listeners.get("btn-copy-all-codes")!();
  assert.equal(getElement("btn-close-result-modal").disabled, false);
  console.log("  ✓ ADM-11 clipboard rejection and retry: PASSED");

  let logoutFailure = true;
  getElement("admin-section").style.display = "flex";
  runInNewContext(
    script(
      "document.getElementById('btn-logout').addEventListener",
      "// ----------------- Notification Console"
    ),
    {
      ...context,
      async fetch() {
        if (logoutFailure) return new Response(null, { status: 503 });
        return call("logout", {});
      }
    }
  );
  await listeners.get("btn-logout")!();
  assert.equal(getElement("admin-section").style.display, "flex");
  assert.equal(getElement("btn-logout").disabled, false);
  assert.match(toasts.at(-1)!, /退出失败/);
  db.exec(`CREATE TRIGGER fail_admin_logout BEFORE INSERT ON system_counters
    WHEN NEW.key LIKE 'admin_revoked_%' BEGIN SELECT RAISE(ABORT, 'test revocation failure'); END`);
  assert.equal((await call("logout", {})).status, 503);
  assert.equal((await handleAdminListGiftCodes(request("gift-codes"), env)).status, 200);
  db.exec("DROP TRIGGER fail_admin_logout");

  const templateResponse = await call("templates", {
    template_id: "tpl-vision-ocr-summary",
    name_zh: "验收视觉模板",
    name_en: "Vision fixture",
    desc_zh: "验收视觉说明",
    role_sequence: ["role-vision-extractor", "role-synthesis-polish"]
  });
  assert.equal(templateResponse.status, 200);
  const envelope = buildEnvelope("admin-template-regression", userId, "分析图片");
  envelope.assets_manifest = [
    {
      asset_id: "fixture-image",
      modality: "image",
      mime_type: "image/png",
      file_size: 10,
      consumed: false,
      source_digest: "fixture"
    }
  ];
  const dag = await runOrchestrationPipeline(env, envelope, {
    reRouteMode: "switch_template",
    chosenTemplateId: "tpl-vision-ocr-summary"
  });
  assert.equal(dag.template.name_zh, "验收视觉模板");
  assert.equal(dag.template.name_en, "Vision fixture");
  assert.equal(dag.template.desc_zh, "验收视觉说明");
  console.log("  ✓ ADM-13 saved template copy reaches orchestration: PASSED");

  const repeatedId = "adm14-repeat-template";
  const repeatedRoles = ["role-direct-chat", "role-direct-chat"];
  assert.equal(
    (
      await call("templates", {
        template_id: repeatedId,
        name_zh: "重复岗位",
        role_sequence: repeatedRoles
      })
    ).status,
    400
  );
  assert.equal(
    db.prepare("SELECT 1 FROM dag_templates WHERE template_id = ?").get(repeatedId),
    undefined
  );
  const visionTemplate = "tpl-vision-ocr-summary";
  assert.equal(
    (
      await call("templates", {
        template_id: visionTemplate,
        name_zh: "无效改动",
        role_sequence: ["role-vision-extractor", "role-synthesis-polish", "role-vision-extractor"]
      })
    ).status,
    400
  );
  assert.equal(
    db.prepare("SELECT name_zh FROM dag_templates WHERE template_id = ?").get(visionTemplate)
      ?.name_zh,
    "验收视觉模板"
  );
  db.prepare(
    "UPDATE dag_templates SET status = 'disabled', role_sequence = ? WHERE template_id = ?"
  ).run(JSON.stringify(repeatedRoles), visionTemplate);
  assert.equal(
    (await call(`templates/${visionTemplate}/toggle`, { status: "active" })).status,
    400
  );
  console.log("  ✓ ADM-14 duplicate roles rejected on create, edit and activation: PASSED");

  const endpoints: string[] = [];
  const modelId = "cf-gemma-4-26b-a4b";
  const originalEndpoint = "@cf/google/gemma-4-26b-a4b-it";
  const newEndpoint = "@cf/qwen/qwen3.8-27b";
  const inferenceEnv = {
    ...env,
    AI: {
      async run(endpoint: string, payload: { stream?: boolean }) {
        if (payload?.stream) endpoints.push(endpoint);
        return { response: `Regression response from model endpoint ${endpoint}` };
      }
    } as Env["AI"]
  };
  const cacheEnvelope = buildEnvelope("adm15-cache-fixture", userId, "为测试写一句完整的说明。");
  const options = {
    reRouteMode: "switch_model" as const,
    chosenTemplateId: "tpl-direct-chat",
    chosenRoleModels: { "role-direct-chat": modelId },
    disableBrowserInference: true
  };
  const legacyDag = await runOrchestrationPipeline(
    inferenceEnv,
    structuredClone(cacheEnvelope),
    options
  );
  const runCachedDag = async (plan: InstantiatedDAG, resolvedEnvelope = cacheEnvelope) =>
    new Response(
      await executeDAGStream(inferenceEnv, plan, structuredClone(resolvedEnvelope), {
        userId,
        sessionId: cacheEnvelope.session_id,
        onSettlePhaseBilling: async () => "settled"
      })
    ).text();
  assert.equal(legacyDag.nodes[0].selected_model.endpoint, originalEndpoint);
  assert.match(await runCachedDag(legacyDag), /"cache_hit":false/);
  assert.match(await runCachedDag(legacyDag), /"cache_hit":true/);
  assert.match(await runCachedDag({ ...legacyDag, node_cache_version: 2 }), /"cache_hit":false/);
  assert.equal((await call(`nodes/${modelId}`, { endpoint: newEndpoint }, "PATCH")).status, 200);
  const userToken = await signJWT({ userId, tokenVersion: 1 }, env.JWT_SECRET, 3600);
  const fresh = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { Cookie: `session=${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...options,
        disableBrowserInference: true,
        clientOpId: crypto.randomUUID(),
        envelope: cacheEnvelope,
        isReRun: false
      })
    }),
    inferenceEnv
  );
  assert.equal(fresh.status, 200);
  const freshSse = await fresh.text();
  assert.match(freshSse, /"state_committed":true/);
  assert.match(freshSse, /"cache_hit":false/);
  assert.match(freshSse, /Regression response from model endpoint @cf\/qwen\/qwen3.8-27b/);
  const frozenRow = db
    .prepare(
      "SELECT dag_json, resolved_envelope_json FROM dag_run_plans WHERE user_id = ? AND session_id = ?"
    )
    .get(userId, cacheEnvelope.session_id);
  const freshDag = JSON.parse(String(frozenRow?.dag_json)) as InstantiatedDAG;
  assert.equal(freshDag.node_cache_version, 2);
  assert.equal(freshDag.nodes[0].selected_model.endpoint, newEndpoint);
  const resolvedCacheEnvelope = JSON.parse(
    String(frozenRow?.resolved_envelope_json)
  ) as UnifiedProtocolEnvelope;
  assert.match(await runCachedDag(freshDag, resolvedCacheEnvelope), /"cache_hit":true/);
  assert.deepEqual(endpoints, [originalEndpoint, originalEndpoint, newEndpoint]);
  console.log(
    "  ✓ ADM-15 new chat bypasses old endpoint cache and populates a distinct cache: PASSED"
  );

  const browserId = "browser-smollm2-135m";
  const seeded = db
    .prepare("SELECT endpoint, browser_revision FROM models WHERE model_id = ?")
    .get(browserId);
  assert.match(String(seeded?.browser_revision), /^[a-f0-9]{40}$/);
  const firstRevision = "a".repeat(40);
  const secondRevision = "b".repeat(40);
  assert.equal(
    (await call(`nodes/${browserId}`, { browser_revision: "main" }, "PATCH")).status,
    400
  );
  assert.equal(
    (await call(`nodes/${browserId}`, { browser_revision: firstRevision }, "PATCH")).status,
    200
  );
  assert.equal(
    (await call(`nodes/${browserId}`, { display_name: "Browser revision fixture" }, "PATCH"))
      .status,
    200
  );
  assert.equal(
    db.prepare("SELECT browser_revision FROM models WHERE model_id = ?").get(browserId)
      ?.browser_revision,
    firstRevision
  );
  const original = legacyDag.nodes[0].selected_model;
  const revisionKey = (revision: string) =>
    computeDeterministicSignature("role", browserId, "input", "prompt", userId, "session", {
      ...original,
      model_id: browserId,
      inference_target: "browser",
      endpoint: String(seeded?.endpoint),
      browser_revision: revision
    });
  const key = await revisionKey(firstRevision);
  assert.equal(await revisionKey(firstRevision), key);
  assert.notEqual(await revisionKey(secondRevision), key);
  assert.equal(
    (await call(`nodes/${browserId}`, { endpoint: "onnx-community/fixture" }, "PATCH")).status,
    200
  );
  assert.equal(
    db.prepare("SELECT browser_revision FROM models WHERE model_id = ?").get(browserId)
      ?.browser_revision,
    null
  );
  console.log("  [PASS] NM-F04b browser revision migration, admin update and cache identity");

  const browserNode = {
    model_id: "adm16-browser",
    display_name: "验收浏览器节点",
    provider: "fixture",
    inference_target: "browser",
    api_format: "workers_ai",
    auth_mode: "none"
  };
  for (const endpoint of [originalEndpoint, "/models/fixture.onnx"]) {
    assert.equal((await call("nodes", { ...browserNode, endpoint })).status, 400);
  }
  assert.equal(
    (
      await call("nodes", {
        ...browserNode,
        endpoint: "onnx-community/SmolLM2-135M-Instruct-ONNX-GQA"
      })
    ).status,
    200
  );
  assert.equal(
    (await call("nodes/adm16-browser", { endpoint: originalEndpoint }, "PATCH")).status,
    400
  );
  assert.equal((await call("nodes/adm16-browser", { status: "disabled" }, "PATCH")).status, 200);
  db.prepare("UPDATE models SET endpoint = ? WHERE model_id = 'adm16-browser'").run(
    originalEndpoint
  );
  assert.equal((await call("nodes/adm16-browser", { status: "active" }, "PATCH")).status, 400);
  assert.equal(
    (
      await call("nodes", {
        ...browserNode,
        model_id: "adm16-vps",
        inference_target: "heavy",
        api_format: "openai_compat",
        auth_mode: "bearer_static",
        auth_secret: "fixture-secret",
        endpoint: "https://example.com/v1/chat/completions"
      })
    ).status,
    200
  );
  console.log("  ✓ ADM-16 runtime/endpoint compatibility and legacy cleanup path: PASSED");

  const fusion = "tpl-multimodal-fusion";
  const loadTemplate = () =>
    db.prepare("SELECT * FROM dag_templates WHERE template_id = ?").get(fusion)!;
  const beforeRename = loadTemplate();
  const fusionRoleSequence = JSON.parse(String(beforeRename.role_sequence));
  assert.equal(
    (
      await call("templates", {
        template_id: fusion,
        name_zh: "新融合名称",
        role_sequence: fusionRoleSequence
      })
    ).status,
    200
  );
  const renamed = loadTemplate();
  assert.equal(renamed.name_zh, "新融合名称");
  for (const field of [
    "head_modalities",
    "tail_modalities",
    "roles",
    "role_sequence",
    "priority"
  ]) {
    assert.equal(renamed[field], beforeRename[field]);
  }
  assert.equal(
    (
      await call("templates", {
        template_id: fusion,
        name_zh: "新融合名称",
        role_sequence: ["role-direct-chat"]
      })
    ).status,
    200
  );
  assert.deepEqual(JSON.parse(String(loadTemplate().head_modalities)), ["text"]);
  console.log(
    "  ✓ ADM-17 metadata edits preserve the boundary; topology edits recompute it: PASSED"
  );

  const insertCode = db.prepare(
    "INSERT INTO gift_codes (code_id,code_hash,code_hint,amount,status,expires_at,batch_id) VALUES (?,?,?,1,?,?,'adm18')"
  );
  for (const [name, status, expiry] of [
    ["valid", "active", "2999-01-01 00:00:00"],
    ["forever", "active", null],
    ["expired", "active", "2000-01-01 00:00:00"],
    ["redeemed", "redeemed", null],
    ["revoked", "revoked", null]
  ])
    insertCode.run(`adm18-${name}`, `hash-${name}`, name, status, expiry);
  assert.equal((await call("gift-codes/adm18-expired/revoke", {})).status, 400);
  const revokeBatch = () => call("gift-codes/revoke-batch", { batch_id: "adm18" });
  assert.equal((await (await revokeBatch()).json<any>()).revokedCount, 2);
  assert.equal((await (await revokeBatch()).json<any>()).revokedCount, 0);
  const expiredCodes = await (
    await handleAdminListGiftCodes(request("gift-codes?batch=adm18&status=expired"), env)
  ).json<any>();
  assert.equal(expiredCodes.items[0].code_id, "adm18-expired");
  assert.equal(
    db.prepare("SELECT status FROM gift_codes WHERE code_id='adm18-redeemed'").get()?.status,
    "redeemed"
  );
  console.log("  ✓ ADM-18 only currently redeemable gift codes are revoked and counted: PASSED");

  logoutFailure = false;
  await listeners.get("btn-logout")!();
  assert.equal(getElement("admin-section").style.display, "none");
  assert.equal((await handleAdminListGiftCodes(request("gift-codes"), env)).status, 401);
  console.log("  ✓ ADM-12 failed logout preserves UI; successful retry revokes session: PASSED");
}

async function verifyUploadModalities(db: DatabaseSync, env: Env) {
  const userId = "upload_type_user";
  db.prepare("INSERT INTO users (user_id,email,username) VALUES (?,?,?)").run(
    userId,
    "upload@example.test",
    userId
  );
  const token = await signJWT({ userId, tokenVersion: 1 }, env.JWT_SECRET, 3600);
  const bucket = createSqliteR2();
  let signingKeyReads = 0;
  const uploadEnv: Env = {
    ...env,
    R2: bucket as unknown as R2Bucket,
    Cloudflare_Account_ID: "local-test",
    get R2_ACCESS_KEY_ID() {
      signingKeyReads++;
      return "local-test";
    }
  };
  async function upload(mode: "presign" | "file", modality: unknown) {
    let body: string | FormData;
    const headers = new Headers({ Cookie: "session=" + token, Origin: env.FRONTEND_URL });
    if (mode === "presign") {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify({ file_name: "sample.bin", file_size: 4, modality });
    } else {
      body = new FormData();
      body.append("file", new Blob(["test"]), "sample.bin");
      if (modality instanceof Blob) body.append("modality", modality, "type.txt");
      else if (modality != null) body.append("modality", String(modality));
    }
    return worker.fetch(
      new Request(env.FRONTEND_URL + "/api/upload/" + mode, {
        method: "POST",
        headers,
        body
      }),
      uploadEnv,
      {} as ExecutionContext
    );
  }
  for (const mode of ["presign", "file"] as const) {
    const invalid =
      mode === "presign" ? ["document", 0, false, {}, []] : ["document", new Blob(["image"])];
    for (const input of invalid) {
      const response = await upload(mode, input);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_modality" });
    }
  }
  const quota = () =>
    db
      .prepare(
        "SELECT COALESCE(SUM(value),0) AS n FROM system_counters WHERE key = 'presign_daily_' || date('now') || '_' || ?"
      )
      .get(userId)?.n;
  assert.equal(quota(), 0);
  assert.equal(signingKeyReads, 0);
  assert.equal(bucket.objects.size, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM session_assets WHERE user_id=?").get(userId)?.n,
    0
  );
  let successes = 0;
  for (const mode of ["presign", "file"] as const) {
    for (const input of [undefined, null, "", "image", "audio", "text", "text_doc", "pdf"]) {
      const response = await upload(mode, input);
      assert.equal(response.status, 200);
      const result = (await response.json()) as {
        modality: string;
        assetId: string;
        r2Key: string;
        uploadUrl?: string;
      };
      const expected = input === "pdf" ? "text_doc" : input || "image";
      assert.equal(result.modality, expected);
      assert.equal(
        db
          .prepare("SELECT modality FROM session_assets WHERE user_id=? AND asset_id=?")
          .get(userId, result.assetId)?.modality,
        expected
      );
      if (mode === "presign")
        assert.ok(new URL(result.uploadUrl!).searchParams.get("X-Amz-Signature"));
      else assert.ok(bucket.objects.has(result.r2Key));
      successes++;
    }
  }
  assert.equal(quota(), successes);
  console.log(
    "  [PASS] NM-F02 upload modalities, normalized tickets and zero invalid-upload side effects"
  );
}

async function verifyConcurrentProfileRename(db: DatabaseSync, env: Env) {
  const users = ["rename_first", "rename_second"];
  const tokens: string[] = [];
  for (const userId of users) {
    db.prepare("INSERT INTO users (user_id,email,username) VALUES (?,?,?)").run(
      userId,
      userId + "@example.test",
      userId
    );
    tokens.push(await signJWT({ userId, tokenVersion: 1 }, env.JWT_SECRET, 3600));
  }
  const rename = (token: string, username: string, DB = env.DB) =>
    worker.fetch(
      new Request(env.FRONTEND_URL + "/api/user/profile", {
        method: "PUT",
        headers: {
          Cookie: "session=" + token,
          Origin: env.FRONTEND_URL,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ username })
      }),
      { ...env, DB },
      {} as ExecutionContext
    );

  // Hold both UPDATEs after the independent availability checks.
  const bothReady = Promise.withResolvers<void>();
  let updates = 0;
  const raceDb = createRealSqliteD1(db, async (sql) => {
    if (sql.startsWith("UPDATE users SET username")) {
      if (++updates === 2) bothReady.resolve();
      await bothReady.promise;
    }
  });
  const names = ["SameName", "samename"];
  const timeout = setTimeout(
    () => bothReady.reject(new Error("Both profile writes must reach UPDATE")),
    5000
  );
  const responses = await Promise.all(
    tokens.map((token, i) => rename(token, names[i], raceDb))
  ).finally(() => clearTimeout(timeout));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  const loser = responses.findIndex((r) => r.status === 400);
  assert.deepEqual(await responses[loser].json(), { error: "error.usernameExists" });
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM users WHERE username=? COLLATE NOCASE").get(names[0])?.n,
    1
  );
  assert.equal((await rename(tokens[loser], names[0])).status, 400);
  assert.equal((await rename(tokens[1 - loser], "SAMENAME")).status, 200);
  assert.equal((await rename(tokens[loser], "AvailableName")).status, 200);
  for (const [cause, expected] of [
    ["UNIQUE constraint failed: users.username", 400],
    ["UNIQUE constraint failed: users.email", 500],
    ["database unavailable", 500]
  ] as const) {
    const broken = createRealSqliteD1(db, async () => {
      throw new Error("D1_ERROR", { cause: new Error(cause) });
    });
    assert.equal((await rename(tokens[loser], "AnotherName", broken)).status, expected);
  }
  console.log("  [PASS] NM-F06 concurrent rename, existing-name response and D1 error isolation");
}

async function verifyImageDelivery(env: Env, userId: string) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const sample = buildSampleDag();
  const baseNode = sample.nodes[0];
  const role = { ...baseNode.role, role_id: "nm-b04-image", out_modalities: ["image"] };
  const edge = {
    ...baseNode.selected_model,
    model_id: "nm-b04-flux",
    endpoint: "@cf/fixture/flux",
    out_modalities: ["image"]
  };
  const cloud = {
    ...edge,
    model_id: "nm-b04-cloud",
    endpoint: "https://images-api.example.test/v1/images/generations",
    inference_target: "cloud" as const,
    api_format: "openai_compat" as const
  };
  const envelope = buildEnvelope("nm-b04-image-delivery", userId, "Draw a small landscape");
  await ensureActiveSessionState(env, userId, envelope.session_id);
  const cdn = "https://images.example.test/result";
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  let pausedPngPut: Promise<void> | undefined;
  let edgeCalls = 0;
  let cacheCalls = 0;
  let edgeOutput: () => unknown = () => new Uint8Array(png);
  let cloudOutput: (init?: RequestInit) => Response | Promise<Response> = () =>
    Response.json({ data: [{ b64_json: gif.toString("base64") }] });
  let cdnOutput: (init?: RequestInit) => Response | Promise<Response> = () => new Response(png);

  async function start(model = edge, standby: (typeof edge)[] = []) {
    const order: Array<{ name: string; mime?: string; key?: string }> = [];
    const charges: number[] = [];
    const outcomes: string[] = [];
    const imageEnv = {
      ...env,
      DB: {
        ...env.DB,
        prepare(sql: string) {
          if (sql.includes("dag_execution_cache")) cacheCalls++;
          return env.DB.prepare(sql);
        }
      } as D1Database,
      AI: {
        async run() {
          edgeCalls++;
          return edgeOutput();
        }
      } as unknown as Env["AI"],
      R2: {
        ...env.R2,
        async put(key: string, value: ArrayBuffer, options?: R2PutOptions) {
          const mime = (options?.httpMetadata as R2HTTPMetadata)?.contentType;
          order.push({ name: "put", mime, key });
          if (mime === "image/png" && pausedPngPut) await pausedPngPut;
          return env.R2.put(key, value, options);
        }
      } as R2Bucket
    };
    const stream = await executeDAGStream(
      imageEnv,
      buildSampleDag({
        template: { ...sample.template, tail_modalities: ["image"] },
        nodes: [{ ...baseNode, role, selected_model: model, standby_models: standby }]
      }),
      envelope,
      {
        userId,
        sessionId: envelope.session_id,
        preDeductedCredits: 1,
        hasPreDeducted: true,
        onRegisterStagingAsset: async (info) => {
          await registerStagingGeneratedAsset(env, {
            ...info,
            userId,
            sessionId: envelope.session_id
          });
          order.push({ name: "staging", mime: info.mimeType, key: info.r2Key });
        },
        onCompleteStateCommit: async ({ generatedMedia }) => {
          assert.equal(generatedMedia.length, 1);
          for (const { mime_type, r2_key } of generatedMedia) {
            order.push({ name: "commit", mime: mime_type, key: r2_key });
          }
          return { committed: true, snapshot: null };
        },
        onFinishWithoutCommit: async ({ outcome }) => {
          outcomes.push(outcome);
        },
        onSettlePhaseBilling: async ({ actualCost }) => {
          charges.push(actualCost);
          return "settled";
        }
      }
    );
    return { stream, order, charges, outcomes };
  }

  async function assertImage(result: Awaited<ReturnType<typeof start>>, mime: string, ext: string) {
    const sse = await new Response(result.stream).text();
    assert.ok(sse.includes("event: dag_complete"), sse);
    assert.ok(sse.includes("event: asset_chunk"), sse);
    assert.ok(sse.includes(`"mime_type":"${mime}"`), sse);
    assert.ok(!sse.includes('"cache_hit":true'), sse);
    assert.deepEqual(result.charges, [1]);
    assert.deepEqual(
      result.order.map(({ name }) => name),
      ["staging", "put", "commit"]
    );
    const key = result.order[0]?.key;
    assert.ok(key?.endsWith(ext));
    assert.ok(result.order.every((entry) => entry.mime === mime && entry.key === key));
    return key;
  }

  async function assertFailure(result: Awaited<ReturnType<typeof start>>, reason: RegExp) {
    const sse = await new Response(result.stream).text();
    assert.match(sse, reason);
    assert.match(sse, /event: dag_error/);
    assert.doesNotMatch(sse, /event: (dag_complete|asset_chunk)/);
    assert.deepEqual(result.order, []);
    assert.deepEqual(result.charges, [0]);
  }

  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === cloud.endpoint) return cloudOutput(init);
      if (url === cdn) return cdnOutput(init);
      throw new Error("Unexpected external request in image test: " + url);
    };
    globalThis.setTimeout = ((fn: () => void, delay?: number) =>
      realSetTimeout(
        fn,
        delay === 45_000 ? 120 : delay === 90_000 ? 240 : delay
      )) as typeof setTimeout;

    const firstKey = await assertImage(await start(), "image/png", ".png");
    const secondKey = await assertImage(await start(), "image/png", ".png");
    assert.notEqual(firstKey, secondKey);
    assert.equal(edgeCalls, 2);
    await assertImage(await start(cloud), "image/gif", ".gif");
    cloudOutput = () =>
      Response.json({ choices: [{ message: { content: "I cannot draw this." } }] });
    await assertFailure(await start(cloud), /图像接口未返回图片/);

    const invalid = new TextEncoder().encode("This is an upstream error, not an image.");
    edgeOutput = () => new Response(invalid, { headers: { "Content-Type": "image/png" } });
    await assertFailure(await start(), /图像格式无效/);
    edgeOutput = () => new Uint8Array(png.subarray(0, 20));
    await assertFailure(await start(), /图像格式无效|数据截断/);
    edgeOutput = () => new Uint8Array(0);
    await assertFailure(await start(), /图像大小异常/);
    cloudOutput = () =>
      Response.json({ data: [{ b64_json: Buffer.from(invalid).toString("base64") }] });
    await assertFailure(await start(cloud), /图像格式无效/);
    edgeOutput = () => new Response(new Uint8Array(15 * 1024 * 1024 + 1));
    await assertFailure(await start(), /超过 15728640 字节上限/);

    let cancelledBodies = 0;
    const suspendedBody = () =>
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelledBodies++;
        }
      });
    edgeOutput = suspendedBody;
    await assertFailure(await start(), /连续 45 秒/);
    assert.equal(cancelledBodies, 1);

    let releaseEdge!: (stream: ReadableStream<Uint8Array>) => void;
    edgeOutput = () =>
      new Promise<ReadableStream<Uint8Array>>((resolve) => (releaseEdge = resolve));
    await assertFailure(await start(), /45 秒内未响应/);
    releaseEdge(suspendedBody());
    await new Promise((resolve) => realSetTimeout(resolve, 0));
    assert.equal(cancelledBodies, 2);

    cloudOutput = () => new Response(suspendedBody());
    await assertFailure(await start(cloud), /连续 45 秒/);
    assert.equal(cancelledBodies, 3);

    let cloudSignal: AbortSignal | null | undefined;
    cloudOutput = (init) => {
      cloudSignal = init?.signal;
      return Response.json({ data: [{ url: cdn }] });
    };
    cdnOutput = (init) => {
      assert.ok(cloudSignal);
      assert.equal(init?.signal, cloudSignal);
      return new Response(suspendedBody());
    };
    await assertFailure(await start(cloud), /连续 45 秒/);
    assert.equal(cancelledBodies, 4);
    assert.equal((cloudSignal as AbortSignal | undefined)?.aborted, true);
    cdnOutput = () => new Response(invalid);
    await assertFailure(await start(cloud), /图像格式无效/);
    cdnOutput = () => new Response(png);
    await assertImage(await start(cloud), "image/png", ".png");

    // Each HTTP stage returns before idle timeout. Together they exceed one candidate budget.
    const nextChunk = () => new Promise((resolve) => realSetTimeout(resolve, 70));
    cloudOutput = async () => {
      await nextChunk();
      return Response.json({ data: [{ url: cdn }] });
    };
    cdnOutput = async () => {
      await nextChunk();
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await nextChunk();
            controller.enqueue(new Uint8Array([0]));
          },
          cancel() {
            cancelledBodies++;
          }
        })
      );
    };
    await assertFailure(await start(cloud), /90 秒总时限/);
    assert.equal(cancelledBodies, 5);

    cloudOutput = () => Response.json({ data: [{ b64_json: gif.toString("base64") }] });
    let releasePut!: () => void;
    pausedPngPut = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    edgeOutput = () => new Uint8Array(png);
    const slowPut = await start(edge, [cloud]);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        new Response(slowPut.stream).text(),
        new Promise<never>((_, reject) => {
          watchdog = realSetTimeout(() => reject(new Error("Standby blocked by R2.put")), 2000);
        })
      ]);
      assert.match(result, /event: dag_complete/);
      assert.equal(result.match(/event: asset_chunk/g)?.length, 1);
      assert.equal(slowPut.order.find((item) => item.name === "commit")?.mime, "image/gif");
    } finally {
      clearTimeout(watchdog);
      releasePut();
      pausedPngPut = undefined;
    }
    await new Promise((resolve) => realSetTimeout(resolve, 0));
    assert.equal(slowPut.order.filter((item) => item.name === "commit").length, 1);
    const lateKey = slowPut.order.find(
      (item) => item.name === "put" && item.mime === "image/png"
    )?.key;
    assert.ok(lateKey);
    const lateAsset = await env.DB.prepare(
      "SELECT status FROM session_assets WHERE user_id = ? AND session_id = ? AND r2_key = ?"
    )
      .bind(userId, envelope.session_id, lateKey)
      .first<{ status: string }>();
    assert.equal(lateAsset?.status, "STAGING");
    assert.deepEqual(slowPut.charges, [1]);
    edgeOutput = suspendedBody;
    const failover = await start(edge, [cloud]);
    const failoverSse = await new Response(failover.stream).text();
    assert.match(failoverSse, /event: node_failover/);
    assert.match(failoverSse, /event: dag_complete/);
    assert.equal(failover.order.filter(({ name }) => name === "commit").length, 1);
    assert.deepEqual(failover.charges, [1]);
    assert.equal(cancelledBodies, 6);

    let edgeStarted!: () => void;
    const started = new Promise<void>((resolve) => (edgeStarted = resolve));
    edgeOutput = () => {
      edgeStarted();
      return suspendedBody();
    };
    let standbyCalls = 0;
    cloudOutput = () => {
      standbyCalls++;
      throw new Error("Cancel must not run standby");
    };
    const cancelled = await start(edge, [cloud]);
    await started;
    await cancelled.stream.cancel("user cancelled");
    await new Promise((resolve) => realSetTimeout(resolve, 0));
    assert.deepEqual(cancelled.charges, [0]);
    assert.deepEqual(cancelled.order, []);
    assert.deepEqual(cancelled.outcomes, ["ABORTED"]);
    assert.equal(cancelledBodies, 7);
    assert.equal(standbyCalls, 0);
    edgeOutput = () => new Uint8Array(png);
    await assertImage(await start(), "image/png", ".png");
    assert.equal(cacheCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
  }
  console.log(
    "  ✓ NM-B04 (Image delivery, cache exclusion, validation, timeout, failover, cancel & retry): PASSED"
  );
}

async function runRealSqliteClosureSuite() {
  console.log("==================================================");
  console.log("   NanoMesh Real SQLite (0025) Closure Suite      ");
  console.log("==================================================");

  const db = new DatabaseSync(":memory:");
  const migrationsDir = path.resolve(process.cwd(), "migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const mf of migrationFiles) {
    if (mf === "0039_disable_sample_heavy.sql") {
      const sql = fs.readFileSync(path.join(migrationsDir, mf), "utf8");
      db.exec("SAVEPOINT configured");
      db.exec(
        "UPDATE models SET endpoint='https://example.invalid/v1/chat/completions' WHERE model_id='heavy-llama-3.1-8b'"
      );
      db.exec(sql);
      assert.equal(
        (db.prepare("SELECT endpoint FROM models WHERE model_id='heavy-llama-3.1-8b'").get() as any)
          .endpoint,
        "https://example.invalid/v1/chat/completions"
      );
      db.exec("ROLLBACK TO configured");
      db.exec(
        "INSERT INTO users(user_id,email,username,credits,token_version) VALUES ('existing','test@example.invalid','test',10,1)"
      );
      db.exec(sql);
      assert.equal(
        (db.prepare("SELECT status FROM models WHERE model_id='heavy-llama-3.1-8b'").get() as any)
          .status,
        "active"
      );
      db.exec("ROLLBACK TO configured;RELEASE configured");
    }
    db.exec(fs.readFileSync(path.join(migrationsDir, mf), "utf8"));
  }
  assert.ok(migrationFiles.includes("0025_state_security_closure.sql"));
  assert.ok(migrationFiles.includes("0030_tune_model_scoring_and_windows.sql"));
  for (const id of ["cf-qwen3.8-27b", "cf-llama-3.1-8b-fast", "cf-gemma-4-26b-a4b"]) {
    const row = db
      .prepare("SELECT context_window, status FROM models WHERE model_id = ?")
      .get(id) as any;
    assert.ok(row && row.status === "active" && row.context_window === 32768);
  }
  const heavyRow = db
    .prepare("SELECT prior_score, user_rating FROM models WHERE model_id = 'heavy-llama-3.1-8b'")
    .get() as any;
  assert.ok(heavyRow && heavyRow.prior_score === 0.0 && heavyRow.user_rating === 4.75);
  assert.equal(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM models WHERE inference_target='heavy' AND (status='active' OR endpoint<>'')"
        )
        .get() as any
    ).n,
    0
  );
  for (const id of ["cf-qwq-32b", "cf-llama-3.1-8b", "cf-llama-3.2-3b", "cf-llava-1.5-7b"]) {
    assert.ok(
      db.prepare("SELECT 1 FROM models WHERE model_id = ? AND status = 'inactive'").get(id)
    );
  }
  console.log(`  ✓ Applied ${migrationFiles.length} real D1 SQLite migrations cleanly: PASSED`);

  const r2 = createSqliteR2();
  const env: Env = {
    DB: createRealSqliteD1(db),
    R2: r2 as any,
    AI: {
      async run() {
        return { response: "Real SQLite verified mock LLM response" };
      }
    } as any,
    JWT_SECRET: "real-sqlite-test-jwt-secret-99999",
    TURNSTILE_SECRET_KEY: "test-turnstile-secret-key",
    ADMIN_PASSWORD: "AdminPassword999!",
    FRONTEND_URL: "https://nanomesh.local",
    ENVIRONMENT: "development"
  } as unknown as Env;

  // Seed two tenants + models for chat/orchestration
  const userA = "usr_sql_a";
  const userB = "usr_sql_b";
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, ?, 1)"
  ).run(userA, "sqla@nanomesh.local", "sqla", 100);
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, ?, 1)"
  ).run(userB, "sqlb@nanomesh.local", "sqlb", 100);

  db.prepare(
    `INSERT OR IGNORE INTO models
     (model_id, display_name, provider, endpoint, modalities, in_modalities, out_modalities, tags, context_window, max_concurrency, precision, cost_per_1k_tokens, status, inference_target, auth_mode, api_format)
     VALUES (?, ?, 'Cloudflare', ?, '["text"]', '["text"]', '["text"]', '["#general"]', 8192, 10, 0.9, 1, 'active', 'edge', 'none', 'workers_ai')`
  ).run("cf_sql_text", "Llama SQL Text", "@cf/meta/llama-3.1-8b-instruct-fp8");

  db.prepare(
    `INSERT OR IGNORE INTO dag_roles
     (role_id, name_zh, name_en, in_modalities, out_modalities, requisition_tags)
     VALUES ('role-sql-chat', 'SQL对话岗', 'SQL Chat', '["text"]', '["text"]', '["#general"]')`
  ).run();

  db.prepare(
    `INSERT OR IGNORE INTO dag_templates
     (template_id, name_zh, name_en, desc_zh, desc_en, head_modalities, tail_modalities, roles, role_sequence, status, priority)
     VALUES ('tpl-sql-chat', 'SQL文本模板', 'SQL Text', 'desc', 'desc', '["text"]', '["text"]', '["role-sql-chat"]', '["role-sql-chat"]', 'active', 100)`
  ).run();

  const tokenA = await signJWT({ userId: userA, tokenVersion: 1 }, env.JWT_SECRET, 3600);
  const tokenB = await signJWT({ userId: userB, tokenVersion: 1 }, env.JWT_SECRET, 3600);

  // -----------------------------------------------------------------------
  // 1. PLAN-01 / NM-STATE-03 / NM-STATE-10: Multi-Tenant Same Session/Branch/Cache Isolation
  // -----------------------------------------------------------------------
  const sharedSessId = "shared_sess_collision_check";
  const dagA = buildSampleDag();
  const dagB = buildSampleDag();
  const envA = buildEnvelope(sharedSessId, userA, "User A prompt");
  const envB = buildEnvelope(sharedSessId, userB, "User B prompt");
  const planHash = await computePlanHash(dagA);

  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: sharedSessId,
    runId: "run_ten_a",
    clientOpId: "op_ten_a"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: "run_ten_a",
    userId: userA,
    sessionId: sharedSessId,
    clientOpId: "op_ten_a",
    requestDigest: "dig_a",
    planHash,
    dag: dagA,
    originalEnvelope: envA,
    resolvedEnvelope: envA,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  await acquireSessionExecutionLock(env, {
    userId: userB,
    sessionId: sharedSessId,
    runId: "run_ten_b",
    clientOpId: "op_ten_b"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: "run_ten_b",
    userId: userB,
    sessionId: sharedSessId,
    clientOpId: "op_ten_b",
    requestDigest: "dig_b",
    planHash,
    dag: dagB,
    originalEnvelope: envB,
    resolvedEnvelope: envB,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });

  const cResA = await commitAuthoritativeSessionTurn(env, {
    userId: userA,
    sessionId: sharedSessId,
    runId: "run_ten_a",
    envelope: envA,
    dag: dagA,
    finalOutput: "Output A",
    generatedMedia: [],
    perceptualCacheUpdates: [
      {
        source_digest: "same_img_digest",
        modality: "image",
        role_id: "vision",
        model_id: "m1",
        extracted_text: "A secret OCR",
        summary_snippet: "A OCR",
        updated_at: Date.now()
      }
    ],
    authMode: "cloud"
  });
  const cResB = await commitAuthoritativeSessionTurn(env, {
    userId: userB,
    sessionId: sharedSessId,
    runId: "run_ten_b",
    envelope: envB,
    dag: dagB,
    finalOutput: "Output B",
    generatedMedia: [],
    perceptualCacheUpdates: [
      {
        source_digest: "same_img_digest",
        modality: "image",
        role_id: "vision",
        model_id: "m1",
        extracted_text: "B secret OCR",
        summary_snippet: "B OCR",
        updated_at: Date.now()
      }
    ],
    authMode: "cloud"
  });
  assert.ok(cResA.ok && cResB.ok);

  const stateResA = await handleGetSessionState(
    new Request(`https://nanomesh.local/api/session/${sharedSessId}/state`, {
      headers: { Cookie: `session=${tokenA}` }
    }),
    env,
    sharedSessId
  );
  const stateResB = await handleGetSessionState(
    new Request(`https://nanomesh.local/api/session/${sharedSessId}/state`, {
      headers: { Cookie: `session=${tokenB}` }
    }),
    env,
    sharedSessId
  );
  const snapA = (await stateResA.json()) as any;
  const snapB = (await stateResB.json()) as any;
  assert.equal(snapA.branches.main.last_summary, "Output A");
  assert.equal(snapB.branches.main.last_summary, "Output B");
  assert.equal(snapA.perceptual_cache.same_img_digest.extracted_text, "A secret OCR");
  assert.equal(snapB.perceptual_cache.same_img_digest.extracted_text, "B secret OCR");

  // Execution cache must isolate strictly by (userId, sessionId)
  const sigA = await computeDeterministicSignature("r1", "m1", "in", "p", userA, sharedSessId);
  const sigB = await computeDeterministicSignature("r1", "m1", "in", "p", userB, sharedSessId);
  assert.notEqual(sigA, sigB);
  await storeDeterministicCache(env, sigA, "r1", "m1", "in", "p", "Cached A", userA, sharedSessId);
  assert.equal(await lookupDeterministicCache(env, sigA, userA, sharedSessId), "Cached A");
  assert.equal(await lookupDeterministicCache(env, sigA, userB, sharedSessId), null);
  console.log(
    "  ✓ PLAN-01 / NM-STATE-03 / NM-STATE-10 (Multi-tenant same session/branch/cache isolation): PASSED"
  );

  // -----------------------------------------------------------------------
  // 2. REV-01 Interleaving #1 & #2: Real SQLite Per-Attempt CAS & Zero Side Effects
  // -----------------------------------------------------------------------
  // 2a. Two concurrent commits for the SAME run_id & revision update
  const revRun1 = "run_rev_base";
  const revEnv1 = buildEnvelope("sess_rev_race", userA, "Base甲");
  const revDag = buildSampleDag();
  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: "sess_rev_race",
    runId: revRun1,
    clientOpId: "op_rev_base"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: revRun1,
    userId: userA,
    sessionId: "sess_rev_race",
    clientOpId: "op_rev_base",
    requestDigest: "dig_rev_base",
    planHash: await computePlanHash(revDag),
    dag: revDag,
    originalEnvelope: revEnv1,
    resolvedEnvelope: revEnv1,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const baseCommit = await commitAuthoritativeSessionTurn(env, {
    userId: userA,
    sessionId: "sess_rev_race",
    runId: revRun1,
    envelope: revEnv1,
    dag: revDag,
    finalOutput: "Result 甲",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud"
  });
  assert.ok(baseCommit.ok);

  // Start micro-tuning run R targeting rev=1 -> rev=2
  const raceRunId = "run_rev_concurrent_R";
  const raceEnv = buildEnvelope("sess_rev_race", userA, "Base甲");
  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: "sess_rev_race",
    runId: raceRunId,
    clientOpId: "op_rev_race"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: raceRunId,
    userId: userA,
    sessionId: "sess_rev_race",
    clientOpId: "op_rev_race",
    requestDigest: "dig_rev_race",
    planHash: await computePlanHash(revDag),
    dag: revDag,
    originalEnvelope: raceEnv,
    resolvedEnvelope: raceEnv,
    isReRun: true,
    baseCommitId: revRun1,
    expectedParentCommitId: null,
    expectedBaseRevision: 1
  });

  // Fire two parallel commits with different outputs for the SAME run_id R!
  const [raceA, raceB] = await Promise.all([
    commitAuthoritativeSessionTurn(env, {
      userId: userA,
      sessionId: "sess_rev_race",
      runId: raceRunId,
      envelope: raceEnv,
      dag: revDag,
      finalOutput: "Output Winner",
      generatedMedia: [],
      perceptualCacheUpdates: [],
      authMode: "cloud",
      isReRun: true,
      baseCommitId: revRun1,
      expectedBaseRevision: 1
    }),
    commitAuthoritativeSessionTurn(env, {
      userId: userA,
      sessionId: "sess_rev_race",
      runId: raceRunId,
      envelope: raceEnv,
      dag: revDag,
      finalOutput: "Output Stale Loser",
      generatedMedia: [],
      perceptualCacheUpdates: [
        {
          source_digest: "loser_should_not_exist",
          modality: "image",
          role_id: "vision",
          model_id: "m1",
          extracted_text: "LOSER",
          summary_snippet: "LOSER",
          updated_at: Date.now()
        }
      ],
      authMode: "cloud",
      isReRun: true,
      baseCommitId: revRun1,
      expectedBaseRevision: 1
    })
  ]);
  assert.equal([raceA.ok, raceB.ok].filter(Boolean).length, 1, "Exactly ONE writer wins");
  const loserPerceptCount = (
    db
      .prepare("SELECT COUNT(*) AS cnt FROM asset_perceptual_cache WHERE source_digest = ?")
      .get("loser_should_not_exist") as any
  ).cnt;
  assert.equal(
    loserPerceptCount,
    0,
    "Loser batch must produce ZERO side effects across all tables"
  );

  // 2b. Interleaving #2: Browser validated token, Cloud Failover steals ownership before browser commit
  const takeoverRunId = "run_browser_takeover";
  const takeoverEnv = buildEnvelope("sess_rev_race", userA, "Browser then cloud takeover");
  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: "sess_rev_race",
    runId: takeoverRunId,
    clientOpId: "op_takeover"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: takeoverRunId,
    userId: userA,
    sessionId: "sess_rev_race",
    clientOpId: "op_takeover",
    requestDigest: "dig_takeover",
    planHash: await computePlanHash(revDag),
    dag: revDag,
    originalEnvelope: takeoverEnv,
    resolvedEnvelope: takeoverEnv,
    isReRun: false,
    expectedParentCommitId: revRun1,
    expectedBaseRevision: null
  });
  const tailToken = await acquireBrowserTailCredential(env, userA, "sess_rev_race", takeoverRunId);
  const cloudTookOver = await claimCloudFailoverOwnership(
    env,
    userA,
    "sess_rev_race",
    takeoverRunId
  );
  assert.equal(cloudTookOver, true);

  const lateBrowserCommitRes = await handleCommitSessionTurn(
    new Request("https://nanomesh.local/api/session/sess_rev_race/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenA}` },
      body: JSON.stringify({
        run_id: takeoverRunId,
        client_commit_token: tailToken,
        final_output: "Late Browser Output"
      })
    }),
    env,
    "sess_rev_race"
  );
  assert.equal(lateBrowserCommitRes.status, 409, "Late browser tail after takeover must get 409");
  const cloudAfterTakeover = await commitAuthoritativeSessionTurn(env, {
    userId: userA,
    sessionId: "sess_rev_race",
    runId: takeoverRunId,
    envelope: takeoverEnv,
    dag: revDag,
    finalOutput: "Cloud Failover Winner Output",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    expectedParentCommitId: revRun1
  });
  assert.ok(cloudAfterTakeover.ok, "Cloud failover must commit cleanly once");
  assert.equal(
    (
      db
        .prepare("SELECT output_summary FROM session_commits WHERE commit_id = ?")
        .get(takeoverRunId) as any
    ).output_summary,
    "Cloud Failover Winner Output"
  );
  console.log(
    "  ✓ REV-01 (Concurrent same-run CAS + Browser-vs-Cloud takeover zero side effects): PASSED"
  );

  // -----------------------------------------------------------------------
  // 3. REV-02: First-Submit Idempotency & Fail-Closed Freeze (dedicated users to respect L1 3-req burst limit)
  // -----------------------------------------------------------------------
  const userRev02 = "usr_sql_rev02";
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, ?, 1)"
  ).run(userRev02, "rev02@nanomesh.local", "rev02", 100);
  const tokenRev02 = await signJWT({ userId: userRev02, tokenVersion: 1 }, env.JWT_SECRET, 3600);

  const userRev02Freeze = "usr_sql_rev02_freeze";
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, ?, 1)"
  ).run(userRev02Freeze, "rev02f@nanomesh.local", "rev02f", 100);
  const tokenRev02Freeze = await signJWT(
    { userId: userRev02Freeze, tokenVersion: 1 },
    env.JWT_SECRET,
    3600
  );

  // 3a. Concurrent retry while run is still PENDING returns 409 run_already_in_progress
  const pendingSess = "sess_rev02_pending";
  await registerAndFreezeDagRunPlan(env, {
    runId: "run_pending_op",
    userId: userRev02Freeze,
    sessionId: pendingSess,
    clientOpId: "op_in_flight",
    requestDigest: await computeClientOpRequestDigest({
      instructionPayload: "In flight prompt",
      assets: [],
      isReRun: false,
      chosenTemplateId: "tpl-sql-chat"
    }),
    planHash,
    dag: buildSampleDag(),
    originalEnvelope: buildEnvelope(pendingSess, userRev02Freeze, "In flight prompt"),
    resolvedEnvelope: buildEnvelope(pendingSess, userRev02Freeze, "In flight prompt"),
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const inProgressRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenRev02Freeze}` },
      body: JSON.stringify({
        clientOpId: "op_in_flight",
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e0",
          session_id: pendingSess,
          round_index: 1,
          instruction_payload: "In flight prompt"
        }
      })
    }),
    env
  );
  assert.equal(inProgressRes.status, 409);
  assert.equal(((await inProgressRes.json()) as any).error, "run_already_in_progress");

  // 3b. Cloud completion + replay returns 200 JSON already_completed
  const idempSess = "sess_rev02_idemp";
  const clientOp = "op_unique_rev02";
  const chatReq1 = new Request("https://nanomesh.local/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `session=${tokenRev02}` },
    body: JSON.stringify({
      clientOpId: clientOp,
      disableBrowserInference: true,
      chosenTemplateId: "tpl-sql-chat",
      envelope: {
        envelope_id: "e1",
        session_id: idempSess,
        round_index: 1,
        instruction_payload: "请总结这个结论"
      }
    })
  });
  const chatRes1 = await handleChat(chatReq1, env);
  assert.equal(chatRes1.status, 200);
  const sse1 = await chatRes1.text();
  assert.ok(sse1.includes("event: dag_complete"));

  // Identical clientOpId + identical payload after COMMITTED -> 200 JSON replay (0 extra credits spent!)
  const creditsAfterChat1 = (
    db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userRev02) as any
  ).credits;
  const chatResReplay = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenRev02}` },
      body: JSON.stringify({
        clientOpId: clientOp,
        disableBrowserInference: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e2",
          session_id: idempSess,
          round_index: 1,
          instruction_payload: "请总结这个结论"
        }
      })
    }),
    env
  );
  const replayRaw = await chatResReplay.text();
  assert.equal(
    chatResReplay.status,
    200,
    `Replay status mismatch (${chatResReplay.status}): ${replayRaw} | sse1_tail=${sse1.slice(-400)}`
  );
  const replayJson = JSON.parse(replayRaw) as any;
  assert.equal(replayJson.already_completed, true);
  assert.equal(replayJson.authoritative_git_state.commit_order.length, 1);
  const getRunResult = (sessionId: string, query: string, token = tokenRev02) =>
    worker.fetch(
      new Request("https://nanomesh.local/api/session/" + sessionId + "/run-result?" + query, {
        headers: { Cookie: "session=" + token }
      }),
      env,
      {} as ExecutionContext
    );
  const byOperation = await getRunResult(idempSess, "clientOpId=" + clientOp);
  assert.equal(byOperation.status, 200);
  const confirmed = (await byOperation.json()) as any;
  assert.equal(confirmed.status, "committed");
  assert.equal(confirmed.run_id, replayJson.run_id);
  assert.equal(confirmed.final_output, replayJson.final_output);
  assert.equal(confirmed.user_prompt, "请总结这个结论");
  assert.equal(confirmed.base_run_id, replayJson.run_id);
  assert.equal(confirmed.round_index, 1);
  assert.equal(confirmed.revision, 1);
  assert.equal(confirmed.state.commit_order.length, 1);
  assert.equal(byOperation.headers.get("cache-control"), "private, no-store");
  const byId = await getRunResult(idempSess, "runId=" + confirmed.run_id);
  assert.deepEqual(await byId.json(), confirmed);
  const foreignResult = await getRunResult(idempSess, "runId=" + confirmed.run_id, tokenB);
  const foreignPayload = (await foreignResult.json()) as any;
  assert.equal(foreignPayload.status, "not_found");
  assert.equal(foreignPayload.run_id, undefined);
  assert.equal(foreignPayload.final_output, undefined);
  assert.equal((await getRunResult(idempSess, "runId=x&clientOpId=y")).status, 400);

  db.prepare(
    "UPDATE chat_session_states SET active_run_id='new-run',active_client_op_id='new-operation',occupancy_phase='EXECUTING',lock_expires_at=datetime('now','+1 minute') WHERE session_id=?"
  ).run(idempSess);
  for (const [query, expected] of [
    ["runId=missing", "not_found"],
    ["clientOpId=missing", "not_found"],
    ["runId=new-run", "pending"],
    ["clientOpId=new-operation", "pending"],
    ["runId=" + confirmed.run_id, "committed"]
  ]) {
    assert.equal(
      ((await (await getRunResult(idempSess, query)).json()) as any).status,
      expected,
      query
    );
  }
  db.prepare(
    "UPDATE chat_session_states SET active_run_id=NULL,active_client_op_id=NULL,occupancy_phase=NULL,lock_expires_at=NULL WHERE session_id=?"
  ).run(idempSess);
  const saveOwnedRun = (sessionId: string, runId: string) =>
    handleSaveHistory(
      new Request("https://nanomesh.local/api/history", {
        method: "POST",
        headers: {
          "X-History-Account": userRev02,
          "X-History-Version": "2",
          Cookie: `session=${tokenRev02}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ sessionId, round: { runId, roundIndex: 1, assistantOutput: "ok" } })
      }),
      env
    );
  const wrongSession = "history-wrong-session";
  assert.equal((await saveOwnedRun(wrongSession, confirmed.run_id)).status, 409);
  assert.equal(
    db.prepare("SELECT 1 FROM user_chat_sessions WHERE session_id = ?").get(wrongSession),
    undefined
  );
  assert.equal((await saveOwnedRun(wrongSession, "legacy-no-plan")).status, 200);
  assert.equal((await saveOwnedRun(wrongSession, confirmed.run_id)).status, 409);
  assert.equal(
    db
      .prepare("SELECT 1 FROM user_chat_history_runs WHERE session_id = ? AND run_id = ?")
      .get(wrongSession, confirmed.run_id),
    undefined
  );
  assert.equal((await saveOwnedRun(idempSess, confirmed.run_id)).status, 200);
  console.log(
    "  ✓ NM-R01 read-only run result by run or operation ID, authorized to the owning account: PASSED"
  );
  assert.equal(
    (db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userRev02) as any).credits,
    creditsAfterChat1
  );

  // Same clientOpId + DIFFERENT payload -> 409 client_op_conflict
  const chatResConflict = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenRev02}` },
      body: JSON.stringify({
        clientOpId: clientOp,
        disableBrowserInference: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e3",
          session_id: idempSess,
          round_index: 1,
          instruction_payload: "完全不同的问题"
        }
      })
    }),
    env
  );
  assert.equal(chatResConflict.status, 409);
  assert.equal(((await chatResConflict.json()) as any).error, "client_op_conflict");

  // Fail-closed plan freeze on DB failure: NO credits deducted!
  const creditsBeforeDbErr = (
    db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userRev02Freeze) as any
  ).credits;
  const brokenFreezeEnv = {
    ...env,
    DB: {
      prepare(q: string) {
        if (q.includes("INSERT INTO dag_run_plans")) {
          return {
            bind() {
              return {
                async run() {
                  throw new Error("Simulated D1 write failure");
                }
              };
            }
          };
        }
        return env.DB.prepare(q);
      },
      batch: env.DB.batch.bind(env.DB)
    } as any
  } as Env;
  const freezeErrRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenRev02Freeze}` },
      body: JSON.stringify({
        clientOpId: "op_freeze_err",
        chosenTemplateId: "tpl-sql-chat",
        capabilities: { browser_model_revision: true },
        envelope: {
          envelope_id: "e4",
          session_id: idempSess,
          round_index: 2,
          instruction_payload: "DB failure abort check"
        }
      })
    }),
    brokenFreezeEnv
  );
  assert.equal(freezeErrRes.status, 503);
  assert.equal(
    (db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userRev02Freeze) as any).credits,
    creditsBeforeDbErr
  );
  console.log(
    "  ✓ REV-02 (First-submit client_op_id replay/conflict & 503 fail-closed plan freeze): PASSED"
  );

  // -----------------------------------------------------------------------
  // 4. REV-03 (Idempotent Phase Billing) + REV-05 (Cloud Tail Retry Commit)
  // -----------------------------------------------------------------------
  const creditsBeforePhase = (
    db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userA) as any
  ).credits;
  const phase = {
    userId: userA,
    runId: "run_billing_idemp",
    phase: "initial_stream",
    actualCost: 3,
    reservedCredits: 5,
    templateNameZh: "计费测试"
  };
  assert.equal(
    await reservePhaseCredits(
      env,
      userA,
      phase.runId,
      phase.phase,
      "initial",
      phase.reservedCredits
    ),
    "reserved"
  );
  const creditsAfterReserve = (
    db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userA) as any
  ).credits;
  assert.equal(creditsAfterReserve, creditsBeforePhase - 5);
  const count = (table: "credit_ledger" | "run_billing_settlements") =>
    Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ?`).get(userA) as any)
        .count
    );
  const ledgerBefore = count("credit_ledger");
  const markersBefore = count("run_billing_settlements");
  assert.deepEqual(
    await Promise.all([settleRunBillingPhase(env, phase), settleRunBillingPhase(env, phase)]),
    [true, true]
  );
  assert.equal(
    (db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userA) as any).credits,
    creditsAfterReserve + 2
  );
  assert.equal(count("credit_ledger"), ledgerBefore + 1);
  assert.equal(count("run_billing_settlements"), markersBefore + 1);

  const retryPhase = {
    ...phase,
    phase: "resume_failed_settlement",
    actualCost: 5,
    reservedCredits: 3
  };
  assert.equal(
    await reservePhaseCredits(
      env,
      userA,
      retryPhase.runId,
      retryPhase.phase,
      "initial",
      retryPhase.reservedCredits
    ),
    "reserved"
  );
  const failBillingEnv = {
    ...env,
    DB: {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async () => {
        throw new Error("Simulated billing batch failure");
      }
    } as unknown as D1Database
  };
  assert.equal(await settleOrQueueBillingPhase(failBillingEnv, retryPhase), "pending");
  assert.equal(count("credit_ledger"), ledgerBefore + 1);
  await Promise.all([retryPendingBillingSettlements(env), retryPendingBillingSettlements(env)]);
  assert.equal(count("credit_ledger"), ledgerBefore + 2);
  assert.equal(count("run_billing_settlements"), markersBefore + 2);
  assert.equal(
    (db.prepare("SELECT credits FROM users WHERE user_id = ?").get(userA) as any).credits,
    creditsBeforePhase - phase.actualCost - retryPhase.actualCost
  );
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS count FROM pending_billing_settlements").get() as any).count,
    0
  );

  // REV-05: Cloud tail save + transient failure + /commit-retry
  const retryRunId = "run_cloud_retry_rev05";
  const retrySessId = "sess_retry_rev05";
  const retryEnv = buildEnvelope(retrySessId, userA, "Cloud retry prompt");
  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: retrySessId,
    runId: retryRunId,
    clientOpId: "op_cloud_retry"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: retryRunId,
    userId: userA,
    sessionId: retrySessId,
    clientOpId: "op_cloud_retry",
    requestDigest: "dig_cloud_retry",
    planHash: await computePlanHash(revDag),
    dag: revDag,
    originalEnvelope: retryEnv,
    resolvedEnvelope: retryEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(await markSessionAwaitingCommit(env, userA, retrySessId, retryRunId), true);
  const stagedCloud = await saveCloudTailResult(env, {
    userId: userA,
    sessionId: retrySessId,
    runId: retryRunId,
    finalOutput: "Precomputed Cloud Output For Retry",
    generatedMedia: [],
    perceptualCacheUpdates: []
  });
  assert.equal(stagedCloud.ok, true);

  const retryHttpRes = await handleCommitRetrySessionTurn(
    new Request(`https://nanomesh.local/api/session/${retrySessId}/commit-retry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenA}` },
      body: JSON.stringify({ run_id: retryRunId })
    }),
    env,
    retrySessId
  );
  assert.equal(retryHttpRes.status, 200);
  const retrySnap = (await retryHttpRes.json()) as any;
  assert.equal(retrySnap.commits[retryRunId].output_summary, "Precomputed Cloud Output For Retry");
  console.log("  ✓ REV-03 & REV-05 (Idempotent phase billing & /commit-retry recovery): PASSED");

  // -----------------------------------------------------------------------
  // 5. NM-STATE-08 (>16KB Shift-Left Doc R2 Offload) + PLAN-03 (Pre-Cache Access)
  //    + REV-06 / PLAN-07 (Session & Account Deletion Tombstones + R2 Sweep)
  // -----------------------------------------------------------------------
  const largeDocSess = "sess_shift_left_purge";
  const largeDocText = "LARGE_DOC_START_" + "X".repeat(20 * 1024) + "_LARGE_DOC_END";
  const largeDocEnv = buildEnvelope(largeDocSess, userA, "Read large attached doc", {
    assets_manifest: [
      {
        asset_id: "doc_large_1",
        filename: "big.txt",
        modality: "text_doc",
        mime_type: "text/plain",
        file_size: largeDocText.length,
        in_memory_text: largeDocText,
        source_digest: "large_dig_1",
        consumed: false,
        is_new: true
      }
    ]
  });
  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: largeDocSess,
    runId: "run_large_doc",
    clientOpId: "op_large_doc"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: "run_large_doc",
    userId: userA,
    sessionId: largeDocSess,
    clientOpId: "op_large_doc",
    requestDigest: "dig_large_doc",
    planHash: await computePlanHash(revDag),
    dag: revDag,
    originalEnvelope: largeDocEnv,
    resolvedEnvelope: largeDocEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  // Also stage a STAGING generated asset to verify REV-06 cleans un-committed R2 keys
  const stagingKey = `tmp/${userA}/${largeDocSess}/staging_orphan.png`;
  await registerStagingGeneratedAsset(env, {
    userId: userA,
    sessionId: largeDocSess,
    assetId: "staging_orphan_1",
    modality: "image",
    mimeType: "image/png",
    r2Key: stagingKey,
    fileSize: 8
  });
  await env.R2.put(stagingKey, new Uint8Array([1, 2, 3, 4]));

  const largeCommit = await commitAuthoritativeSessionTurn(env, {
    userId: userA,
    sessionId: largeDocSess,
    runId: "run_large_doc",
    envelope: largeDocEnv,
    dag: revDag,
    finalOutput: "Large doc analyzed",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud"
  });
  assert.ok(largeCommit.ok);

  // Confirm DB stores text_r2_key with NULL inline in_memory_text for >16KB doc
  const storedAssetRow = db
    .prepare(
      "SELECT in_memory_text, text_r2_key FROM session_assets WHERE user_id = ? AND asset_id = ?"
    )
    .get(userA, "doc_large_1") as any;
  assert.equal(storedAssetRow.in_memory_text, null);
  assert.ok(storedAssetRow.text_r2_key);

  // Hydrate missing inline body from R2
  const docRecallList = [
    {
      asset_id: "doc_large_1",
      filename: "big.txt",
      modality: "text_doc" as const,
      mime_type: "text/plain",
      file_size: largeDocText.length,
      source_digest: "large_dig_1",
      consumed: false
    }
  ];
  await hydrateDocumentTextBodies(env, userA, largeDocSess, docRecallList);
  assert.equal((docRecallList[0] as any).in_memory_text, largeDocText);

  // Cron keeps old assets linked to a committed round or an active execution.
  const cronSessionId = "sess_cron_asset_retention";
  const cronImage = `tmp/${userA}/preflight/attached.png`;
  const cronStaging = `tmp/${userA}/preflight/staging.png`;
  const cronOrphan = `tmp/${userA}/preflight/orphan.png`;
  const cronFresh = `tmp/${userA}/preflight/fresh.png`;
  for (const key of [cronImage, cronStaging, cronOrphan, cronFresh]) {
    await env.R2.put(key, "fixture");
  }
  db.prepare(
    `INSERT INTO session_assets (user_id, session_id, asset_id, modality, r2_key, status)
     VALUES (?, ?, ?, 'image', ?, ?)`
  ).run(userA, cronSessionId, "cron-image", cronImage, "COMMITTED");
  await acquireSessionExecutionLock(env, {
    userId: userA,
    sessionId: cronSessionId,
    runId: "cron-active",
    clientOpId: "cron-active"
  });
  db.prepare(
    `INSERT INTO session_assets (user_id, session_id, asset_id, modality, r2_key, status)
     VALUES (?, ?, ?, 'image', ?, ?)`
  ).run(userA, cronSessionId, "cron-staging", cronStaging, "STAGING");
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  const cronObjects = [cronImage, cronStaging, cronOrphan, storedAssetRow.text_r2_key].map(
    (key) => ({ key, uploaded: old })
  );
  cronObjects.push({ key: cronFresh, uploaded: new Date() });
  const cronEnv = {
    ...env,
    R2: {
      ...r2,
      list: async () => ({ objects: cronObjects, truncated: false })
    } as unknown as R2Bucket
  };
  const cronFaultEnv = {
    ...cronEnv,
    DB: {
      prepare(sql: string) {
        if (sql.includes("SELECT a.r2_key")) throw new Error("Simulated asset ledger outage");
        return env.DB.prepare(sql);
      }
    } as unknown as D1Database
  };
  await worker.scheduled(
    { cron: "0 3 * * *" } as ScheduledEvent,
    cronFaultEnv,
    {} as ExecutionContext
  );
  assert.ok(await env.R2.get(cronOrphan), "Cron must leave objects intact if the ledger fails");
  await worker.scheduled({ cron: "0 3 * * *" } as ScheduledEvent, cronEnv, {} as ExecutionContext);
  for (const key of [cronImage, cronStaging, cronFresh, storedAssetRow.text_r2_key]) {
    assert.ok(await env.R2.get(key), `Cron must retain ${key}`);
  }
  assert.equal(await env.R2.get(cronOrphan), null);

  // R-02: Verify Cron cleans expired system_counters rate/replay keys without deleting active ones
  const r02NowMs = Date.now();
  const r02NowEpoch = Math.floor(r02NowMs / 1000);
  const r02Cur15m = Math.floor(r02NowMs / (15 * 60 * 1000));
  const r02Old15m = r02Cur15m - 120;
  const r02Cur10m = Math.floor(r02NowMs / (10 * 60 * 1000));
  const r02Old10m = r02Cur10m - 160;
  const r02OldHour = new Date(r02NowMs - 48 * 3600 * 1000).toISOString().slice(0, 13);
  const r02CurHour = new Date(r02NowMs).toISOString().slice(0, 13);
  const r02Counters: Array<[string, number, boolean]> = [
    ["oauth_used_r02_old", r02NowEpoch - 7200, true],
    ["oauth_used_r02_fresh", r02NowEpoch - 60, false],
    ["pk_used_r02_old", r02NowEpoch - 7200, true],
    ["pk_used_r02_fresh", r02NowEpoch - 60, false],
    [`login_ip_fail_${r02Old15m}_1.2.3.4`, 5, true],
    [`login_ip_fail_${r02Cur15m}_1.2.3.4`, 5, false],
    [`login_email_fail_${r02Old15m}_abc`, 4, true],
    [`login_email_fail_${r02Cur15m}_abc`, 4, false],
    [`admin_ip_try_${r02Old15m}_1.2.3.4`, 3, true],
    [`admin_ip_try_${r02Cur15m}_1.2.3.4`, 3, false],
    [`admin_global_try_${r02Old15m}`, 8, true],
    [`admin_global_try_${r02Cur15m}`, 8, false],
    [`pwd_change_try_${r02Old15m}_u1`, 2, true],
    [`pwd_change_try_${r02Cur15m}_u1`, 2, false],
    [`redeem_try_${r02Old10m}_u1`, 6, true],
    [`redeem_try_${r02Cur10m}_u1`, 6, false],
    [`ip_code_rate_${r02OldHour}_1.2.3.4`, 3, true],
    [`ip_code_rate_${r02CurHour}_1.2.3.4`, 3, false],
    [`ip_pwd_rate_${r02OldHour}_1.2.3.4`, 3, true],
    [`ip_pwd_rate_${r02CurHour}_1.2.3.4`, 3, false],
    [`email_pwd_rate_${r02OldHour}:00_a@b.com`, 3, true],
    [`email_pwd_rate_${r02CurHour}:00_a@b.com`, 3, false]
  ];
  for (const [k, v] of r02Counters) {
    await env.DB.prepare("INSERT OR REPLACE INTO system_counters (key, value) VALUES (?, ?)")
      .bind(k, v)
      .run();
  }
  await worker.scheduled({ cron: "0 3 * * *" } as ScheduledEvent, cronEnv, {} as ExecutionContext);
  for (const [k, , shouldDelete] of r02Counters) {
    const row = await env.DB.prepare("SELECT value FROM system_counters WHERE key = ?")
      .bind(k)
      .first<{ value: number }>();
    assert.equal(Boolean(row), !shouldDelete, `R-02 cron cleanup mismatch for ${k}`);
  }
  const recalledAfterCleanup = [{ ...docRecallList[0], in_memory_text: undefined }];
  await hydrateDocumentTextBodies(env, userA, largeDocSess, recalledAfterCleanup);
  assert.equal(recalledAfterCleanup[0].in_memory_text, largeDocText);
  await finishRunWithoutCommit(env, {
    userId: userA,
    sessionId: cronSessionId,
    runId: "cron-active",
    outcome: "ABORTED"
  });

  // Pre-cache access denial check (PLAN-03): unowned R2 key must throw BEFORE lookupDeterministicCache!
  const unownedEnv = buildEnvelope("sess_victim_attacker", userA, "Read unowned R2");
  const preCachedKey = await computeDeterministicSignature(
    "role-direct-chat",
    "cf_llama31_8b",
    "::stolen-dig::",
    "prompt",
    userA,
    "sess_victim_attacker"
  );
  await storeDeterministicCache(
    env,
    preCachedKey,
    "role-direct-chat",
    "cf_llama31_8b",
    "::stolen-dig::",
    "prompt",
    "SHOULD_NOT_LEAK_CACHE",
    userA,
    "sess_victim_attacker"
  );
  const boladDag = buildSampleDag();
  boladDag.nodes[0].claimed_assets = [
    {
      asset_id: "forged_img",
      filename: "forged.png",
      modality: "image",
      mime_type: "image/png",
      file_size: 10,
      r2_key: `tmp/${userA}/${largeDocSess}/not_owned_by_attacker.png`,
      source_digest: "stolen-dig",
      consumed: false
    }
  ];
  const boladStream = await executeDAGStream(env, boladDag, unownedEnv, {
    userId: userA,
    sessionId: "sess_victim_attacker",
    verifyAssetAccess: (asset) =>
      verifySessionAssetR2Access(env, userA, "sess_victim_attacker", asset)
  });
  const boladSse = await new Response(boladStream).text();
  assert.ok(
    boladSse.includes("event: dag_error") && !boladSse.includes("SHOULD_NOT_LEAK_CACHE"),
    "PLAN-03: Asset ownership check must block before cache lookup!"
  );

  // Simulate R2 outage during session delete -> pending_r2_deletions preserves BOTH text_r2_key & stagingKey!
  r2.failDelete = true;
  await tombstoneAndPurgeSession(env, userA, largeDocSess);
  assert.ok(r2.objects.has(storedAssetRow.text_r2_key));
  assert.ok(r2.objects.has(stagingKey));
  assert.equal(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM pending_r2_deletions WHERE user_id = ? AND session_id = ?"
        )
        .get(userA, largeDocSess) as any
    ).cnt,
    2
  );

  // Deleted session rejects subsequent state/history/chat requests with 410
  assert.equal(
    (
      await handleGetSessionState(
        new Request(`https://nanomesh.local/api/session/${largeDocSess}/state`, {
          headers: { Cookie: `session=${tokenA}` }
        }),
        env,
        largeDocSess
      )
    ).status,
    410
  );
  assert.equal(
    (
      await handleSaveHistory(
        new Request("https://nanomesh.local/api/history", {
          method: "POST",
          headers: {
            "X-History-Version": "2",
            "X-History-Account": userA,
            "Content-Type": "application/json",
            Cookie: `session=${tokenA}`
          },
          body: JSON.stringify({ sessionId: largeDocSess, round: { runId: "x" } })
        }),
        env
      )
    ).status,
    410
  );

  // Recover R2 and run sweep -> both text_r2_key & stagingKey deleted!
  r2.failDelete = false;
  await sweepPendingR2Cleanups(env, userA);
  assert.equal(r2.objects.has(storedAssetRow.text_r2_key), false);
  assert.equal(r2.objects.has(stagingKey), false);

  const staleAccountSave = await handleSaveHistory(
    new Request("https://nanomesh.local/api/history", {
      method: "POST",
      headers: { "X-History-Account": userA, Cookie: `session=${tokenB}` },
      body: JSON.stringify({
        sessionId: "stale-account-history",
        rounds: [{ userText: "A's history" }]
      })
    }),
    env
  );
  assert.equal(staleAccountSave.status, 409);
  assert.equal(
    db
      .prepare("SELECT 1 FROM user_chat_sessions WHERE user_id = ? AND session_id = ?")
      .get(userB, "stale-account-history"),
    undefined
  );

  // Save 120 through the real handler, with the oldest request arriving last.
  const historyHeaders = {
    "X-History-Version": "2",
    "X-History-Account": userA,
    Cookie: "session=" + tokenA
  };
  const historyUrl = "https://nanomesh.local/api/history";
  const historySess = "sess_many_rounds";
  const makeRound = (n: number) => ({
    runId: "history-" + n,
    roundIndex: n,
    userPrompt: "Prompt " + n,
    assistantOutput: "Reply " + n
  });
  const postRound = (round: object, sessionId = historySess, headers = historyHeaders) =>
    handleSaveHistory(
      new Request(historyUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId, title: "A".repeat(150), round })
      }),
      env
    );
  for (let n = 2; n <= 120; n++) {
    const saved = await postRound(makeRound(n));
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.deepEqual(await saved.json(), {
      success: true,
      sessionId: historySess,
      runId: "history-" + n
    });
  }
  assert.equal((await postRound(makeRound(1))).status, 200);
  assert.equal(
    (await postRound({ ...makeRound(120), timestamp: 999, steps: [{ html: "Recovered" }] })).status,
    200
  );
  assert.equal(
    (await postRound({ ...makeRound(120), assistantOutput: "Different result" })).status,
    409
  );
  assert.equal(
    (await postRound({ ...makeRound(121), assistantOutput: "字".repeat(180000) })).status,
    413
  );
  assert.equal((await postRound({ runId: "" })).status, 400);
  assert.equal(
    (await postRound(makeRound(121), historySess, { ...historyHeaders, "X-History-Version": "1" }))
      .status,
    409
  );
  assert.equal(
    (
      await handleGetHistory(
        new Request(historyUrl, {
          headers: {
            ...historyHeaders,
            "X-History-Version": "1"
          }
        }),
        env
      )
    ).status,
    409
  );

  const readRounds = async (sessionId: string, headers = historyHeaders) => {
    const seen = [];
    let before: string | null = null;
    do {
      const url = new URL(historyUrl);
      url.searchParams.set("sessionId", sessionId);
      if (before) url.searchParams.set("before", before);
      const page = await handleGetHistory(new Request(url, { headers }), env);
      assert.equal(page.status, 200);
      const body = (await page.json()) as {
        rounds: ReturnType<typeof makeRound>[];
        nextBefore: string | null;
      };
      assert.ok(body.rounds.length <= 25);
      seen.unshift(...body.rounds);
      assert.ok(!body.nextBefore || body.nextBefore !== before);
      before = body.nextBefore;
    } while (before);
    return seen;
  };
  const allRounds = await readRounds(historySess);
  assert.equal(allRounds.length, 120);
  assert.deepEqual(
    allRounds,
    Array.from({ length: 120 }, (_, i) => makeRound(i + 1))
  );
  assert.equal(
    (
      db
        .prepare(
          "SELECT length(title) AS n FROM user_chat_sessions WHERE user_id=? AND session_id=?"
        )
        .get(userA, historySess) as any
    ).n,
    100
  );
  assert.deepEqual(
    await readRounds(historySess, {
      ...historyHeaders,
      "X-History-Account": userB,
      Cookie: "session=" + tokenB
    }),
    []
  );

  const legacy = "sess_history_legacy";
  db.prepare(
    "INSERT INTO user_chat_sessions (user_id,session_id,trace_id,title,rounds_json) VALUES (?,?,?,?,?)"
  ).run(
    userA,
    legacy,
    legacy,
    "Legacy",
    JSON.stringify([{ assistantOutput: "No old run ID" }, makeRound(2)])
  );
  assert.equal((await postRound(makeRound(2), legacy)).status, 200);
  assert.equal(
    (await postRound({ ...makeRound(2), assistantOutput: "wrong" }, legacy)).status,
    409
  );
  assert.equal((await postRound(makeRound(3), legacy)).status, 200);
  const legacyRounds = await readRounds(legacy);
  assert.equal(legacyRounds.length, 3);
  assert.equal(legacyRounds[0].assistantOutput, "No old run ID");
  assert.equal(legacyRounds[2].runId, "history-3");
  await tombstoneAndPurgeSession(env, userA, legacy);
  assert.equal((await postRound(makeRound(4), legacy)).status, 410);
  assert.equal(
    db
      .prepare("SELECT count(*) AS n FROM user_chat_history_runs WHERE user_id=? AND session_id=?")
      .get(userA, legacy)?.n,
    0
  );
  console.log(
    "  ✓ NM-B01/B02 out-of-order runs, idempotent retry, conflicts, 120 paginated runs, 413, legacy and deletion: PASSED"
  );

  // Account deletion wipes EVERY 0024/0025 table + R2 prefix purges
  const delUserARes = await handleDeleteAccount(
    new Request("https://nanomesh.local/api/user", {
      method: "POST",
      headers: {
        Cookie: `session=${tokenA}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ confirm: "DELETE_ACCOUNT" })
    }),
    env
  );
  assert.equal(delUserARes.status, 200, "Account deletion for passwordless userA must succeed");
  for (const tbl of [
    "user_chat_sessions",
    "chat_session_states",
    "session_branches",
    "session_commits",
    "session_assets",
    "dag_run_plans",
    "asset_perceptual_cache",
    "dag_execution_cache",
    "run_billing_settlements"
  ]) {
    const cnt = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl} WHERE user_id = ?`).get(userA) as any
    ).cnt;
    assert.equal(cnt, 0, `${tbl} must have 0 remaining rows for deleted userA`);
  }
  // User B data remains completely untouched!
  const bCommits = (
    db.prepare("SELECT COUNT(*) AS cnt FROM session_commits WHERE user_id = ?").get(userB) as any
  ).cnt;
  assert.equal(bCommits, 1, "Deleting User A must never touch User B data");

  // Orchestrator NM-STATE-13 (DETACH_RESET isolation) & NM-STATE-14 (isReRoute asset hydration)
  const detachEnv: Env = {
    ...env,
    AI: {
      async run(_model: string, input: any) {
        if (JSON.stringify(input).includes("Joint Git-DAG")) {
          return {
            response: JSON.stringify({
              intent_op: "DETACH_RESET",
              summary_branch_ids: [],
              needs_wider_recall: false,
              target_branch_id: "main",
              source_branch_ids: [],
              asset_bindings: [],
              delivery_confidence: "clear"
            })
          };
        }
        return { response: "Mock LLM response" };
      }
    } as any
  } as unknown as Env;
  const detachedDag = await runOrchestrationPipeline(
    detachEnv,
    buildEnvelope("sess_orch", userB, "无关新话题，全新开始分析另一件事"),
    {
      hasPreviousRound: true,
      previousRoundSummary: "之前的海报分析",
      activeBranchId: "main",
      activeBranchSummary: "之前的海报分析",
      branchCatalog: [
        {
          branch_id: "main",
          topic: "海报",
          is_media: true,
          last_summary: "之前的海报分析",
          head_commit_id: "cmt_1"
        }
      ]
    }
  );
  assert.equal(detachedDag.reasoning_trace.intent_state, "DETACH_RESET");
  assert.ok(
    detachedDag.reasoning_trace.target_branch_id &&
      detachedDag.reasoning_trace.target_branch_id !== "main",
    "DETACH_RESET must allocate an isolated branch ID when prior history exists"
  );

  const rerouteEnvelope = buildEnvelope("sess_orch", userB, "重新对比图B和文档C");
  const reroutedDag = await runOrchestrationPipeline(env, rerouteEnvelope, {
    reRouteMode: "switch_model",
    chosenRoleModels: { "role-sql-chat": "cf_sql_text" },
    sessionAssetLedger: [
      {
        asset_id: "hist_img_b",
        filename: "b.png",
        modality: "image",
        mime_type: "image/png",
        file_size: 24,
        introduced_round: 1,
        branch_id: "main",
        r2_key: `tmp/${userB}/sess_orch/b.png`,
        source_digest: "dig_b",
        origin: "upload",
        cached_perceptual_text: "Poster B objective extraction"
      },
      {
        asset_id: "hist_doc_c",
        filename: "c.txt",
        modality: "text_doc",
        mime_type: "text/plain",
        file_size: 12,
        introduced_round: 1,
        branch_id: "main",
        source_digest: "dig_c",
        origin: "upload",
        in_memory_text: "C DOCUMENT CONTENT"
      }
    ],
    frozenResolvedPlan: {
      intent_state: "CROSS_FUSION",
      target_branch_id: "main",
      mounted_asset_bindings: [
        { asset_id: "hist_img_b", bind_mode: "CACHED_TEXT" },
        { asset_id: "hist_doc_c", bind_mode: "RAW_MEDIA" }
      ]
    }
  });
  assert.ok(
    rerouteEnvelope.assets_manifest.some(
      (a) => a.asset_id === "hist_doc_c" && a.in_memory_text === "C DOCUMENT CONTENT"
    ),
    "isReRoute must preserve/rehydrate historical text_doc from mounted_asset_bindings"
  );
  assert.ok(
    reroutedDag.nodes.some((n) =>
      n.claimed_assets?.some(
        (a) =>
          a.asset_id === "hist_img_b" &&
          a.cached_perceptual_text === "Poster B objective extraction"
      )
    ),
    "isReRoute must preserve/rehydrate historical mounted image into prep node"
  );

  // Keep reference to handleDeleteHistoryItem & handleChatContinue to ensure clean compile coverage
  assert.equal(typeof handleDeleteHistoryItem, "function");
  assert.equal(typeof handleChatContinue, "function");

  console.log(
    "  ✓ NM-STATE-08 / PLAN-03 / PLAN-06 / PLAN-07 / REV-06 / NM-STATE-13 / NM-STATE-14: PASSED"
  );

  // -----------------------------------------------------------------------
  // 7. PHASE 4 CLOSURE (NM-STATE-R01 ~ R05) ON REAL SQLITE:
  //    User Acceptance Path A: Busy delete rejected (409) -> finishes -> deleted (200)
  //    User Acceptance Path B: "甲" -> micro-tune "乙" -> reload R05 recall -> fail/abandon -> follow-up inherits "乙"
  // -----------------------------------------------------------------------
  assert.ok(migrationFiles.includes("0026_session_occupancy_and_rerun.sql"));

  const userR = "usr_sql_phase4";
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, ?, 1)"
  ).run(userR, "phase4@nanomesh.local", "phase4user", 50);
  const tokenR = await signJWT({ userId: userR, tokenVersion: 1 }, env.JWT_SECRET, 3600);

  // Seed a zero-credit user for R04 quota failure release & replay test
  const userZero = "usr_sql_zero_r04";
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, ?, 1)"
  ).run(userZero, "zero_r04@nanomesh.local", "zeror04", 0);
  const tokenZero = await signJWT({ userId: userZero, tokenVersion: 1 }, env.JWT_SECRET, 3600);

  // R04: Pre-deduction 403 insufficient_quota immediately releases lock & records FAILED terminal state

  {
    const uid = "cache-wallet-test";
    db.prepare(
      "INSERT INTO users(user_id,email,username,credits,token_version) VALUES (?,?,?,1,1)"
    ).run(uid, "wallet@example.invalid", "cachewallet");
    const token = await signJWT({ userId: uid, tokenVersion: 1 }, env.JWT_SECRET, 3600);
    let calls = 0;
    const isolatedEnv = {
      ...env,
      AI: {
        async run(endpoint: string) {
          if (endpoint === "@cf/meta/llama-3.1-8b-instruct-fp8") calls++;
          return { response: "This answer is long enough for deterministic reuse." };
        }
      }
    };
    const ask = async (op: string, base?: string, custom?: string) => {
      const res = await handleChat(
        new Request("https://nanomesh.local/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: "session=" + token },
          body: JSON.stringify({
            clientOpId: op,
            reRouteMode: "switch_model",
            chosenTemplateId: "tpl-sql-chat",
            chosenRoleModels: { "role-sql-chat": "cf_sql_text" },
            isReRun: !!base,
            baseCommitId: base,
            customNodePrompt: custom,
            disableBrowserInference: true,
            envelope: {
              envelope_id: op,
              session_id: "cache-wallet",
              round_index: 1,
              constraint_context: { target_language: "auto", output_style: "concise" },
              instruction_payload: "Summarize this text"
            }
          })
        }),
        isolatedEnv
      );
      return res.text();
    };
    const catalogResponse = await worker.fetch(
      new Request("https://nanomesh.local/api/models"),
      env,
      {} as ExecutionContext
    );
    assert.equal(catalogResponse.status, 200);
    const catalog = (await catalogResponse.json()) as { models: Record<string, unknown>[] };
    const image = catalog.models.find((m) => m.model_id === "cf-flux-schnell");
    assert.equal(image?.cost_per_invocation, 2);
    assert.equal(image?.cost_per_1k_tokens, 0);
    assert.ok(catalog.models.every((m) => !("endpoint" in m) && !("auth_secret" in m)));
    const fresh = await ask("warm");
    assert.match(fresh, /"estimated_cost":1/);
    assert.match(fresh, /"cost_per_invocation":0/);
    assert.match(fresh, /"state_committed":true/);
    const base = (db.prepare("SELECT run_id FROM dag_run_plans WHERE user_id=?").get(uid) as any)
      .run_id;
    assert.equal(calls, 1);
    assert.equal(
      (db.prepare("SELECT credits FROM users WHERE user_id=?").get(uid) as any).credits,
      0
    );
    const hit = await ask("reuse", base);
    assert.match(hit, /"cache_source":"deterministic_cache"/);
    assert.match(hit, /"state_committed":true/);
    assert.match(hit, /"total_cost":0/);
    const miss = await ask("miss", base, "Use a new style");
    assert.doesNotMatch(miss, /"state_committed":true/);
    assert.match(miss, /"code":"insufficient_quota"/);
    assert.match(miss, /"error_code":"insufficient_quota"/);
    assert.equal(calls, 1, "A cache miss cannot invoke a paid model without a reservation");
    assert.equal(
      (db.prepare("SELECT credits FROM users WHERE user_id=?").get(uid) as any).credits,
      0
    );

    // Zero-credit cache-pass-through miss in production with an active free browser standby
    // must NOT silently failover to browser and must emit explicit insufficient_quota (403).
    const prodUid = "cache-wallet-prod-standby-test";
    db.prepare(
      "INSERT INTO users(user_id,email,username,credits,token_version) VALUES (?,?,?,1,1)"
    ).run(prodUid, "wallet-prod@example.invalid", "cachewalletprod");
    const prodToken = await signJWT({ userId: prodUid, tokenVersion: 1 }, env.JWT_SECRET, 3600);
    db.prepare(
      `INSERT OR IGNORE INTO models
       (model_id, display_name, provider, endpoint, modalities, in_modalities, out_modalities, tags, context_window, max_concurrency, precision, cost_per_1k_tokens, cost_per_invocation, status, inference_target, auth_mode, api_format)
       VALUES ('browser_sql_free_standby', 'Free Browser Standby', 'WebGPU', 'onnx-community/SmolLM2-135M-Instruct-ONNX', '["text"]', '["text"]', '["text"]', '["#general"]', 4096, 100, 0.5, 0, 0, 'active', 'browser', 'none', 'workers_ai')`
    ).run();
    try {
      const prodEnv = { ...isolatedEnv, ENVIRONMENT: "production" };
      // Call 1: warm cache and consume the user's only credit (credits: 1 -> 0)
      const warmProdRes = await handleChat(
        new Request("https://nanomesh.local/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: "session=" + prodToken },
          body: JSON.stringify({
            clientOpId: "warm-prod-standby",
            chosenTemplateId: "tpl-sql-chat",
            chosenRoleModels: { "role-sql-chat": "cf_sql_text" },
            isReRun: false,
            disableBrowserInference: false,
            envelope: {
              envelope_id: "warm-prod-standby",
              session_id: "cache-wallet-prod",
              round_index: 1,
              constraint_context: { target_language: "auto", output_style: "concise" },
              instruction_payload: "Warm deterministic cache in production mode"
            }
          })
        }),
        prodEnv
      );
      assert.match(await warmProdRes.text(), /"state_committed":true/);
      const prodBase = (
        db.prepare("SELECT run_id FROM dag_run_plans WHERE user_id=?").get(prodUid) as any
      ).run_id;
      assert.equal(calls, 2);
      assert.equal(
        (db.prepare("SELECT credits FROM users WHERE user_id=?").get(prodUid) as any).credits,
        0
      );

      // Call 2: 0-credit request passes hasPossibleCache into executeDAGStream, misses L2 cache,
      // and has browser_sql_free_standby in standby_models with allowStandbyFailover=true.
      const prodMissRes = await handleChat(
        new Request("https://nanomesh.local/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: "session=" + prodToken },
          body: JSON.stringify({
            clientOpId: "miss-prod-with-browser-standby",
            chosenTemplateId: "tpl-sql-chat",
            chosenRoleModels: { "role-sql-chat": "cf_sql_text" },
            isReRun: true,
            baseCommitId: prodBase,
            customNodePrompt: "Use a brand new uncached style",
            disableBrowserInference: false,
            envelope: {
              envelope_id: "miss-prod-with-browser-standby",
              session_id: "cache-wallet-prod",
              round_index: 1,
              constraint_context: { target_language: "auto", output_style: "concise" },
              instruction_payload: "Warm deterministic cache in production mode"
            }
          })
        }),
        prodEnv
      );
      const prodMissBody = await prodMissRes.text();
      assert.match(
        prodMissBody,
        /"browser_sql_free_standby"/,
        "Test fixture must include the free browser standby in the arbitrated standby pool"
      );
      assert.doesNotMatch(
        prodMissBody,
        /client_exec_request|dag_handover/,
        "Zero-credit primary cache miss must NEVER silently failover to a free browser standby"
      );
      assert.doesNotMatch(prodMissBody, /"state_committed":true/);
      assert.match(prodMissBody, /event: dag_error/);
      assert.match(prodMissBody, /"code":"insufficient_quota"/);
      assert.match(prodMissBody, /"error_code":"insufficient_quota"/);
      assert.match(prodMissBody, /可用积分不足/);
      assert.doesNotMatch(prodMissBody, /未能取得有效结果/);
      const prodFailRow = db
        .prepare(
          "SELECT commit_state, failure_status, failure_code FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND client_op_id = ?"
        )
        .get(prodUid, "cache-wallet-prod", "miss-prod-with-browser-standby") as any;
      assert.equal(prodFailRow?.commit_state, "FAILED");
      assert.equal(prodFailRow?.failure_status, 403);
      assert.equal(prodFailRow?.failure_code, "insufficient_quota");
      assert.equal(calls, 2, "Production zero-credit miss must not invoke paid model");
      assert.equal(
        (db.prepare("SELECT credits FROM users WHERE user_id=?").get(prodUid) as any).credits,
        0
      );
    } finally {
      db.prepare("DELETE FROM models WHERE model_id = 'browser_sql_free_standby'").run();
    }
    console.log(
      "  ✓ Paid cold run, free exact replay and blocked zero-credit cache miss (incl. production + browser standby guard)"
    );
  }
  const r04Sess = "sess_r04_quota";
  const r04Op = "op_r04_quota_1";
  const quotaFailRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenZero}` },
      body: JSON.stringify({
        clientOpId: r04Op,
        disableBrowserInference: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e_r04_1",
          session_id: r04Sess,
          round_index: 1,
          instruction_payload: "Quota fail test"
        }
      })
    }),
    env
  );
  assert.equal(quotaFailRes.status, 403);
  assert.equal(((await quotaFailRes.json()) as any).error, "insufficient_quota");
  const r04StateRow = db
    .prepare(
      "SELECT occupancy_phase, active_run_id FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
    .get(userZero, r04Sess) as any;
  assert.equal(r04StateRow?.occupancy_phase, null, "403 pre-deduction failure must release lock");
  assert.equal(r04StateRow?.active_run_id, null);

  // Same clientOpId replay after 403 must return original 403 insufficient_quota (NOT 409 run_already_in_progress!)
  const quotaReplayRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenZero}` },
      body: JSON.stringify({
        clientOpId: r04Op,
        disableBrowserInference: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e_r04_1",
          session_id: r04Sess,
          round_index: 1,
          instruction_payload: "Quota fail test"
        }
      })
    }),
    env
  );
  assert.equal(quotaReplayRes.status, 403);
  assert.equal(((await quotaReplayRes.json()) as any).error, "insufficient_quota");

  // Top up credits & send with new clientOpId -> immediately succeeds!
  db.prepare("UPDATE users SET credits = 20 WHERE user_id = ?").run(userZero);
  const afterTopupRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenZero}` },
      body: JSON.stringify({
        clientOpId: "op_r04_topup_ok",
        disableBrowserInference: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e_r04_2",
          session_id: r04Sess,
          round_index: 1,
          instruction_payload: "Quota recovered test"
        }
      })
    }),
    env
  );
  assert.equal(afterTopupRes.status, 200);
  await afterTopupRes.text();

  // Acceptance Path A (R01 + R02 + R03): Busy delete rejected (409) & concurrent tab blocked (409) -> finishes/abandons -> deleted (200)
  const pathASess = "sess_path_a_busy_delete";
  const pathARes1 = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
      body: JSON.stringify({
        clientOpId: "op_pa_1",
        disableBrowserInference: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e_pa_1",
          session_id: pathASess,
          round_index: 1,
          instruction_payload: "Initial committed round"
        }
      })
    }),
    env
  );
  assert.equal(pathARes1.status, 200);
  await pathARes1.text();

  // Simulate an active in-flight run holding EXECUTING lock on pathASess
  const execLockRes = await acquireSessionExecutionLock(env, {
    userId: userR,
    sessionId: pathASess,
    runId: "run_pa_inflight",
    clientOpId: "op_pa_inflight"
  });
  assert.equal(execLockRes.ok, true);

  // Concurrent second /api/chat (both normal send and canvas isReRun) must be rejected BEFORE orchestration with 409 session_busy
  const concurrentChatRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
      body: JSON.stringify({
        clientOpId: "op_pa_tab2",
        isReRun: true,
        chosenTemplateId: "tpl-sql-chat",
        envelope: {
          envelope_id: "e_pa_tab2",
          session_id: pathASess,
          round_index: 1,
          instruction_payload: "Tab 2 concurrent rerun"
        }
      })
    }),
    env
  );
  assert.equal(concurrentChatRes.status, 409);
  assert.equal(((await concurrentChatRes.json()) as any).error, "session_busy");

  // Delete while EXECUTING -> 409 session_busy, zero rows purged!
  const delBusyExecRes = await handleDeleteHistoryItem(
    new Request(`https://nanomesh.local/api/history/${pathASess}`, {
      method: "DELETE",
      headers: { "X-History-Account": userR, Cookie: `session=${tokenR}` }
    }),
    env,
    pathASess
  );
  assert.equal(delBusyExecRes.status, 409);
  assert.equal(((await delBusyExecRes.json()) as any).error, "session_busy");
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS cnt FROM session_commits WHERE user_id = ? AND session_id = ?")
        .get(userR, pathASess) as any
    ).cnt,
    1,
    "Busy delete must never purge committed commits"
  );

  // Transition into AWAITING_COMMIT -> concurrent delete AND concurrent send still rejected 409; GET /state exposes awaiting_commit!
  assert.equal(await markSessionAwaitingCommit(env, userR, pathASess, "run_pa_inflight"), false);
  await registerAndFreezeDagRunPlan(env, {
    userId: userR,
    sessionId: pathASess,
    runId: "run_pa_inflight",
    clientOpId: "op_pa_inflight",
    requestDigest: "pa_inflight",
    planHash: "ph_pa_inflight",
    dag: buildSampleDag(),
    originalEnvelope: buildEnvelope(pathASess, userR, "inflight"),
    resolvedEnvelope: buildEnvelope(pathASess, userR, "inflight"),
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(
    await markSessionAwaitingCommit(
      env,
      userR,
      pathASess,
      "run_pa_inflight",
      "wrong-browser-token"
    ),
    false
  );
  assert.equal(await markSessionAwaitingCommit(env, userR, pathASess, "run_pa_inflight"), true);
  const awaitingSnapRes = await handleGetSessionState(
    new Request(`https://nanomesh.local/api/session/${pathASess}/state`, {
      headers: { Cookie: `session=${tokenR}` }
    }),
    env,
    pathASess
  );
  assert.equal(awaitingSnapRes.status, 200);
  const awaitingSnapJson = (await awaitingSnapRes.json()) as any;
  assert.equal(awaitingSnapJson.occupancy_phase, "AWAITING_COMMIT");
  assert.equal(awaitingSnapJson.active_run_id, "run_pa_inflight");

  const delBusyAwaitingRes = await handleDeleteHistoryItem(
    new Request(`https://nanomesh.local/api/history/${pathASess}`, {
      method: "DELETE",
      headers: { "X-History-Account": userR, Cookie: `session=${tokenR}` }
    }),
    env,
    pathASess
  );
  assert.equal(delBusyAwaitingRes.status, 409);

  // Release / finish the active run -> now session is IDLE -> DELETE succeeds 200 & tombstones!
  await finishRunWithoutCommit(env, {
    userId: userR,
    sessionId: pathASess,
    runId: "run_pa_inflight",
    outcome: "ABORTED",
    failureStatus: 409,
    failureCode: "test_done"
  });
  const delIdleRes = await handleDeleteHistoryItem(
    new Request(`https://nanomesh.local/api/history/${pathASess}`, {
      method: "DELETE",
      headers: { "X-History-Account": userR, Cookie: `session=${tokenR}` }
    }),
    env,
    pathASess
  );
  assert.equal(delIdleRes.status, 200);
  const delStateCheck = db
    .prepare("SELECT deleted_at FROM chat_session_states WHERE user_id = ? AND session_id = ?")
    .get(userR, pathASess) as any;
  assert.ok(delStateCheck?.deleted_at, "Idle delete after run finishes must tombstone session");

  // Acceptance Path B (R03 + R05):
  // 第1轮上传图 -> 第2轮召回历史图生成 "甲" -> 画布微调生成 "乙" -> 刷新缺参数微调验证 R05 服务端还原 -> 下一次微调进待保存并点击放弃回滚 -> 续问仍继承 "乙"
  const origDateNow = Date.now;
  let clockOffsetMs = 0;
  Date.now = () => origDateNow() + clockOffsetMs;
  try {
    db.prepare(
      `INSERT OR IGNORE INTO models
       (model_id, display_name, provider, endpoint, modalities, in_modalities, out_modalities, tags, context_window, max_concurrency, precision, cost_per_1k_tokens, status, inference_target, auth_mode, api_format)
       VALUES ('cf_sql_vision', 'SQL Vision', 'Cloudflare', '@cf/meta/llama-3.2-11b-vision-instruct', '["image","text"]', '["image","text"]', '["text"]', '["#vision"]', 8192, 10, 0.9, 1, 'active', 'edge', 'none', 'workers_ai')`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO dag_roles
       (role_id, name_zh, name_en, in_modalities, out_modalities, requisition_tags)
       VALUES ('role-sql-vision', 'SQL识图岗', 'SQL Vision', '["image","text"]', '["text"]', '["#vision"]')`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO dag_templates
       (template_id, name_zh, name_en, desc_zh, desc_en, head_modalities, tail_modalities, roles, role_sequence, status, priority)
       VALUES ('tpl-sql-vision', 'SQL识图模板', 'SQL Vision', 'desc', 'desc', '["image","text"]', '["text"]', '["role-sql-vision"]', '["role-sql-vision"]', 'active', 200)`
    ).run();

    const pathBSess = "sess_path_b_r05";
    const recalledImgId = "ast_pb_img_01";
    const recalledImgKey = `tmp/${userR}/${pathBSess}/ref.png`;
    await r2.put(recalledImgKey, new Uint8Array([137, 80, 78, 71]), {
      httpMetadata: { contentType: "image/png" }
    });
    await registerPresignedAssetTicket(env, {
      assetId: recalledImgId,
      userId: userR,
      filename: "ref.png",
      modality: "image",
      mimeType: "image/png",
      fileSize: 4,
      r2Key: recalledImgKey
    });

    let mockAiMode = "round1";
    const observedPrompts: string[] = [];
    const observedImgInputs: number[] = [];
    const pathBEnv: Env = {
      ...env,
      AI: {
        async run(_model: string, input: any) {
          const serialized = JSON.stringify(input || {});
          if (serialized.includes("Joint Git-DAG")) {
            if (mockAiMode === "round2") {
              return {
                response: JSON.stringify({
                  intent_op: "REBIND_ROOT",
                  summary_branch_ids: [],
                  needs_wider_recall: false,
                  target_branch_id: "main",
                  source_branch_ids: ["main"],
                  asset_bindings: [{ asset_id: recalledImgId, bind_mode: "RAW_MEDIA" }],
                  delivery_confidence: "clear"
                })
              };
            }
            return {
              response: JSON.stringify({
                intent_op: "ANCHOR_TAIL",
                summary_branch_ids: ["main"],
                needs_wider_recall: false,
                target_branch_id: "main",
                source_branch_ids: ["main"],
                asset_bindings: [],
                delivery_confidence: "clear"
              })
            };
          }
          observedPrompts.push(serialized);
          const msgArr = Array.isArray(input?.messages) ? input.messages : [];
          const hasImgContent =
            (typeof input?.image === "string" && input.image.length > 0) ||
            ((Array.isArray(input?.image) || ArrayBuffer.isView(input?.image)) &&
              input.image.byteLength !== 0 &&
              (input.image.length ?? input.image.byteLength) > 0) ||
            msgArr.some(
              (m: any) =>
                Array.isArray(m.content) && m.content.some((part: any) => part.type === "image_url")
            );
          observedImgInputs.push(hasImgContent ? 1 : 0);
          if (mockAiMode === "round1") return { response: "初稿总结完成：图像特征解析正常" };
          if (mockAiMode === "round2") return { response: "甲_权威首版摘要结果" };
          if (mockAiMode === "rerun_yi") return { response: "乙_画布微调新摘要结果" };
          if (mockAiMode === "rerun_r05") return { response: "乙_画布微调新摘要结果" };
          if (mockAiMode === "followup") return { response: "丙_基于乙继续扩展完成" };
          return { response: "默认响应结果已完整生成" };
        }
      } as any
    };

    // Round 1: Upload & commit image
    clockOffsetMs += 6000;
    mockAiMode = "round1";
    const r1Res = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_r1",
          disableBrowserInference: true,
          chosenTemplateId: "tpl-sql-vision",
          envelope: {
            envelope_id: "e_pb_r1",
            session_id: pathBSess,
            round_index: 1,
            instruction_payload: "解析上传参考图",
            assets_manifest: [
              {
                asset_id: recalledImgId,
                filename: "ref.png",
                modality: "image",
                mime_type: "image/png",
                file_size: 4,
                r2_key: recalledImgKey,
                source_digest: "dig_pb_img_01",
                is_new: true
              }
            ]
          }
        })
      }),
      pathBEnv
    );
    assert.equal(r1Res.status, 200);
    const r1Sse = await r1Res.text();
    assert.ok(r1Sse.includes('"state_committed":true'), `r1 failed to commit: ${r1Sse}`);

    // Round 2: Recall historical image & output "甲"
    clockOffsetMs += 6000;
    mockAiMode = "round2";
    const r2Res = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_r2",
          disableBrowserInference: true,
          chosenTemplateId: "tpl-sql-vision",
          envelope: {
            envelope_id: "e_pb_r2",
            session_id: pathBSess,
            round_index: 2,
            instruction_payload: "AUTHORITATIVE_ROUND2_IMAGE_PROMPT",
            assets_manifest: []
          }
        })
      }),
      pathBEnv
    );
    assert.equal(r2Res.status, 200);
    const r2Sse = await r2Res.text();
    assert.ok(r2Sse.includes('"state_committed":true'), `r2 failed to commit: ${r2Sse}`);

    const snapAfterR2 = (await (
      await handleGetSessionState(
        new Request(`https://nanomesh.local/api/session/${pathBSess}/state`, {
          headers: { Cookie: `session=${tokenR}` }
        }),
        env,
        pathBSess
      )
    ).json()) as any;
    assert.equal(snapAfterR2.commit_order.length, 2);
    const round2CommitId = snapAfterR2.branches.main.head_commit_id;
    assert.ok(snapAfterR2.branches.main.last_summary.includes("甲_权威首版摘要结果"));

    // Canvas micro-tuning 1 -> produces "乙_画布微调新摘要结果" (revision 2)
    clockOffsetMs += 6000;
    mockAiMode = "rerun_yi";
    const rerunYiRes = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_rerun_yi",
          isReRun: true,
          baseCommitId: round2CommitId,
          disableBrowserInference: true,
          reRouteMode: "switch_template",
          chosenTemplateId: "tpl-sql-vision",
          envelope: {
            envelope_id: "e_pb_rerun_yi",
            session_id: pathBSess,
            round_index: 2,
            instruction_payload: "AUTHORITATIVE_ROUND2_IMAGE_PROMPT"
          }
        })
      }),
      pathBEnv
    );
    assert.equal(rerunYiRes.status, 200);
    await rerunYiRes.text();

    // NM-STATE-R05a verification:
    // 1. Sending an uncommitted rogue upload with is_new: true during rerun must be blocked with 400 rerun_new_upload_forbidden
    clockOffsetMs += 6000;
    const rogueR2Key = `tmp/${userR}/r2_rogue_uncommitted_file.png`;
    await registerPresignedAssetTicket(env, {
      assetId: "ast_rogue",
      userId: userR,
      r2Key: rogueR2Key,
      filename: "rogue.png",
      modality: "image",
      mimeType: "image/png",
      fileSize: 1024
    });

    const rogueRerunRes = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_rerun_rogue",
          isReRun: true,
          baseCommitId: round2CommitId,
          disableBrowserInference: true,
          reRouteMode: "switch_model",
          chosenTemplateId: "tpl-sql-vision",
          assets_manifest: [
            {
              asset_id: "ast_rogue",
              modality: "image",
              mime_type: "image/png",
              file_size: 1024,
              r2_key: rogueR2Key,
              is_new: true
            }
          ],
          envelope: {
            envelope_id: "e_pb_rerun_rogue",
            session_id: pathBSess,
            round_index: 99,
            instruction_payload: "Rogue asset test",
            assets_manifest: [
              {
                asset_id: "ast_rogue",
                modality: "image",
                mime_type: "image/png",
                file_size: 1024,
                r2_key: rogueR2Key,
                is_new: true
              }
            ]
          }
        })
      }),
      pathBEnv
    );
    assert.equal(rogueRerunRes.status, 400);
    assert.equal(((await rogueRerunRes.json()) as any).error, "rerun_new_upload_forbidden");

    // 2. Client reloads/drops frozenResolvedPlan or sends unrefreshed frozenAssets (with is_new: true for committed image);
    // server recognises committed r2_key, allows it, and restores authoritative prompt & recalled image BEFORE orchestration!
    clockOffsetMs += 6000;
    mockAiMode = "rerun_r05";
    const imgCallCountBeforeR05 = observedPrompts.length;
    const imgInputCountBeforeR05 = observedImgInputs.length;
    const rerunR05Res = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_rerun_r05",
          isReRun: true,
          baseCommitId: round2CommitId,
          disableBrowserInference: true,
          reRouteMode: "switch_model",
          chosenTemplateId: "tpl-sql-vision",
          // Pass the already-committed round 1 image with is_new: true (NM-STATE-R05a unrefreshed page simulation)
          assets_manifest: [
            {
              asset_id: recalledImgId,
              modality: "image",
              mime_type: "image/png",
              file_size: 4,
              r2_key: recalledImgKey,
              is_new: true
            }
          ],
          envelope: {
            envelope_id: "e_pb_rerun_r05",
            session_id: pathBSess,
            round_index: 99,
            instruction_payload: "CLIENT_FORGED_PROMPT_MUST_BE_IGNORED",
            assets_manifest: [
              {
                asset_id: recalledImgId,
                modality: "image",
                mime_type: "image/png",
                file_size: 4,
                r2_key: recalledImgKey,
                is_new: true
              }
            ]
          }
        })
      }),
      pathBEnv
    );
    assert.equal(rerunR05Res.status, 200);
    const rerunR05Sse = await rerunR05Res.text();
    assert.ok(
      rerunR05Sse.includes("event: dag_complete") && rerunR05Sse.includes('"state_committed":true')
    );
    const promptSentDuringR05 = observedPrompts.slice(imgCallCountBeforeR05).join("\n");
    assert.ok(
      promptSentDuringR05.includes("AUTHORITATIVE_ROUND2_IMAGE_PROMPT") &&
        !promptSentDuringR05.includes("CLIENT_FORGED_PROMPT_MUST_BE_IGNORED"),
      "R05 must restore authoritative D1 instruction_payload before orchestration"
    );
    assert.ok(
      observedImgInputs.slice(imgInputCountBeforeR05).some((v) => v === 1),
      `R05 must restore recalled historical image into downstream vision node even when client omitted assets/frozenResolvedPlan. SSE=${rerunR05Sse}`
    );
    const snapAfterR05 = (await (
      await handleGetSessionState(
        new Request(`https://nanomesh.local/api/session/${pathBSess}/state`, {
          headers: { Cookie: `session=${tokenR}` }
        }),
        env,
        pathBSess
      )
    ).json()) as any;
    assert.equal(
      snapAfterR05.commit_order.length,
      2,
      "R05 micro-tuning must NOT create a new round"
    );
    assert.equal(snapAfterR05.commits[round2CommitId].revision, 3);
    assert.ok(snapAfterR05.branches.main.last_summary.includes("乙_画布微调新摘要结果"));

    // Next canvas micro-tuning hits AWAITING_COMMIT -> locked -> user abandons via POST /api/session/:id/abandon
    const badPendingRunId = "run_pb_pending_fail";
    await registerAndFreezeDagRunPlan(env, {
      runId: badPendingRunId,
      userId: userR,
      sessionId: pathBSess,
      clientOpId: "op_pb_pending_fail",
      requestDigest: "dig_pb_fail",
      planHash: "ph_pb_fail",
      dag: buildSampleDag(),
      originalEnvelope: buildEnvelope(pathBSess, userR, "AUTHORITATIVE_ROUND2_IMAGE_PROMPT"),
      resolvedEnvelope: buildEnvelope(pathBSess, userR, "AUTHORITATIVE_ROUND2_IMAGE_PROMPT"),
      isReRun: true,
      baseCommitId: round2CommitId,
      expectedParentCommitId: null,
      expectedBaseRevision: 3
    });
    await acquireSessionExecutionLock(env, {
      userId: userR,
      sessionId: pathBSess,
      runId: badPendingRunId,
      clientOpId: "op_pb_pending_fail"
    });

    // NM-STATE-R03b verification: Calling /abandon while occupancy_phase === "EXECUTING"
    // must be rejected with 409 cannot_abandon_active_run, and lock must NOT be wiped!
    const abandonExecutingRes = await handleAbandonSessionRun(
      new Request(`https://nanomesh.local/api/session/${pathBSess}/abandon`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({ run_id: badPendingRunId })
      }),
      env,
      pathBSess
    );
    assert.equal(abandonExecutingRes.status, 409);
    const abandonExecutingJson = (await abandonExecutingRes.json()) as any;
    assert.equal(abandonExecutingJson.error, "cannot_abandon_active_run");
    assert.equal(abandonExecutingJson.occupancy_phase, "EXECUTING");

    // Verify session lock remains active & EXECUTING in database
    const dbStateStillExecuting = await env.DB.prepare(
      "SELECT active_run_id, occupancy_phase FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(userR, pathBSess)
      .first<{ active_run_id: string; occupancy_phase: string }>();
    assert.equal(dbStateStillExecuting?.active_run_id, badPendingRunId);
    assert.equal(dbStateStillExecuting?.occupancy_phase, "EXECUTING");

    await markSessionAwaitingCommit(env, userR, pathBSess, badPendingRunId);

    // While AWAITING_COMMIT, follow-up input send is rejected with 409 session_busy
    clockOffsetMs += 6000;
    const blockedFollowup = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_blocked_fu",
          disableBrowserInference: true,
          chosenTemplateId: "tpl-sql-chat",
          envelope: {
            envelope_id: "e_pb_fu0",
            session_id: pathBSess,
            round_index: 3,
            instruction_payload: "Blocked while awaiting"
          }
        })
      }),
      pathBEnv
    );
    assert.equal(blockedFollowup.status, 409);
    assert.equal(((await blockedFollowup.json()) as any).awaiting_commit, true);

    // NM-STATE-R03b-1 verification: While in AWAITING_COMMIT, calling /abandon with a mismatch/stale run_id
    // must be rejected with 409 abandon_conflict, and NEITHER table may be modified!
    const staleRunId = "run_pb_stale_mismatch";
    await registerAndFreezeDagRunPlan(env, {
      runId: staleRunId,
      userId: userR,
      sessionId: pathBSess,
      clientOpId: "op_pb_stale_mismatch",
      requestDigest: "dig_pb_stale",
      planHash: "ph_pb_stale",
      dag: buildSampleDag(),
      originalEnvelope: buildEnvelope(pathBSess, userR, "STALE_PROMPT"),
      resolvedEnvelope: buildEnvelope(pathBSess, userR, "STALE_PROMPT"),
      isReRun: true,
      baseCommitId: round2CommitId,
      expectedParentCommitId: null,
      expectedBaseRevision: 3
    });

    const abandonMismatchRes = await handleAbandonSessionRun(
      new Request(`https://nanomesh.local/api/session/${pathBSess}/abandon`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({ run_id: staleRunId })
      }),
      env,
      pathBSess
    );
    assert.equal(abandonMismatchRes.status, 409);
    const mismatchJson = (await abandonMismatchRes.json()) as any;
    assert.equal(mismatchJson.error, "abandon_conflict");

    // Both tables must retain their original states (no unilateral modification)
    const stalePlanCheck = await env.DB.prepare(
      "SELECT commit_state FROM dag_run_plans WHERE user_id = ? AND session_id = ? AND run_id = ?"
    )
      .bind(userR, pathBSess, staleRunId)
      .first<{ commit_state: string }>();
    assert.equal(
      stalePlanCheck?.commit_state,
      "PENDING",
      "Stale plan must not be unilaterally marked ABORTED"
    );

    const sessionStateStillHeld = await env.DB.prepare(
      "SELECT active_run_id, occupancy_phase FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
      .bind(userR, pathBSess)
      .first<{ active_run_id: string; occupancy_phase: string }>();
    assert.equal(sessionStateStillHeld?.active_run_id, badPendingRunId);
    assert.equal(sessionStateStillHeld?.occupancy_phase, "AWAITING_COMMIT");

    // Abandon the failed/pending micro-tuning with the correct matching run_id -> unlocks session & preserves "乙"
    // The run may have become terminal after the endpoint's initial read.
    const changePlan = db.prepare(
      "UPDATE dag_run_plans SET commit_state = ? WHERE user_id = ? AND run_id = ?"
    );
    changePlan.run("COMMITTED", userR, badPendingRunId);
    const blockedRelease = await finishRunWithoutCommit(env, {
      userId: userR,
      sessionId: pathBSess,
      runId: badPendingRunId,
      outcome: "ABORTED",
      expectedOccupancyPhase: "AWAITING_COMMIT"
    });
    assert.deepEqual(blockedRelease, { success: false, planChanges: 0, sessionChanges: 0 });
    changePlan.run("PENDING", userR, badPendingRunId);

    const abandonRes = await handleAbandonSessionRun(
      new Request(`https://nanomesh.local/api/session/${pathBSess}/abandon`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({ run_id: badPendingRunId })
      }),
      env,
      pathBSess
    );
    assert.equal(abandonRes.status, 200);
    const abandonJson = (await abandonRes.json()) as any;
    assert.equal(abandonJson.abandoned, true);
    assert.equal(abandonJson.authoritative_git_state.occupancy_phase, null);
    assert.ok(
      abandonJson.authoritative_git_state.branches.main.last_summary.includes(
        "乙_画布微调新摘要结果"
      )
    );

    // Follow-up input box query after abandon STILL inherits "乙" in real downstream prompt!
    clockOffsetMs += 6000;
    mockAiMode = "followup";
    const promptCountBeforeFollowup = observedPrompts.length;
    const followOkRes = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_followup_ok",
          disableBrowserInference: true,
          chosenTemplateId: "tpl-sql-chat",
          envelope: {
            envelope_id: "e_pb_fu1",
            session_id: pathBSess,
            round_index: 3,
            instruction_payload: "基于当前结果继续润色"
          }
        })
      }),
      pathBEnv
    );
    assert.equal(followOkRes.status, 200);
    await followOkRes.text();
    const promptSentFollowup = observedPrompts.slice(promptCountBeforeFollowup).join("\n");
    assert.ok(
      promptSentFollowup.includes("乙_画布微调新摘要结果"),
      `Follow-up downstream prompt after abandon must inherit "乙_画布微调新摘要结果". Got: ${promptSentFollowup}`
    );

    // Retry an uncommitted new turn using canvas route/model override (isReRun: false, no baseCommitId)
    // even when prior session history exists: must NOT hit base_commit_not_found and must append a new commit!
    clockOffsetMs += 6000;
    const retryNewTurnWithSwitchRes = await handleChat(
      new Request("https://nanomesh.local/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `session=${tokenR}` },
        body: JSON.stringify({
          clientOpId: "op_pb_retry_new_turn_switch",
          isReRun: false,
          reRouteMode: "switch_model",
          chosenTemplateId: "tpl-sql-chat",
          chosenRoleModels: { "role-sql-chat": "cf_sql_text" },
          disableBrowserInference: true,
          envelope: {
            envelope_id: "e_pb_retry_new_turn",
            session_id: pathBSess,
            round_index: 4,
            instruction_payload: "基于当前乙方案继续改写第四轮"
          }
        })
      }),
      pathBEnv
    );
    assert.equal(retryNewTurnWithSwitchRes.status, 200);
    const retryNewTurnSse = await retryNewTurnWithSwitchRes.text();
    assert.ok(
      retryNewTurnSse.includes("event: dag_complete") &&
        retryNewTurnSse.includes('"state_committed":true'),
      `Canvas retry for uncommitted new turn must commit cleanly. SSE=${retryNewTurnSse}`
    );
    const snapAfterRetryNewTurn = (await (
      await handleGetSessionState(
        new Request(`https://nanomesh.local/api/session/${pathBSess}/state`, {
          headers: { Cookie: `session=${tokenR}` }
        }),
        env,
        pathBSess
      )
    ).json()) as any;
    assert.equal(
      snapAfterRetryNewTurn.commit_order.length,
      4,
      "Uncommitted new-turn canvas retry must append a new commit rather than overwriting prior commits"
    );
  } finally {
    Date.now = origDateNow;
  }

  console.log(
    "  ✓ NM-STATE-R01 ~ R05 (Occupancy Mutex, Busy Delete Reject, 403 Lock Release, Abandon & R05 Baseline Restore): PASSED"
  );
  await verifyAdminRegressions(db, env, userB);

  const billingUser = "reservation-regression";
  db.prepare(
    "INSERT INTO users(user_id,email,username,credits,token_version) VALUES (?,?,?,10,1)"
  ).run(billingUser, "reservations@example.test", "reservations");
  const balance = () =>
    Number(db.prepare("SELECT credits FROM users WHERE user_id=?").get(billingUser)?.credits);
  assert.equal(
    await reservePhaseCredits(env, billingUser, "crashed-run", "initial_stream", "initial", 4),
    "reserved"
  );
  assert.equal(
    await reservePhaseCredits(env, billingUser, "crashed-run", "initial_stream", "initial", 4),
    "conflict"
  );
  assert.equal(
    await reservePhaseCredits(env, billingUser, "crashed-run", "initial_stream", "standby", 2),
    "reserved"
  );
  assert.equal(
    await reservePhaseCredits(env, billingUser, "crashed-run", "initial_stream", "expensive", 8),
    "insufficient_quota"
  );
  assert.equal(balance(), 4);
  let billingR2Calls = 0;
  const billingCronEnv = {
    ...env,
    R2: {
      ...env.R2,
      async list() {
        billingR2Calls++;
        throw new Error("Billing recovery must not list R2 objects");
      },
      async delete() {
        billingR2Calls++;
      }
    }
  } as Env;
  const runBillingCron = (cron: string, target = billingCronEnv) =>
    worker.scheduled({ cron } as ScheduledEvent, target, {} as ExecutionContext);
  await runBillingCron("0 0 * * *");
  assert.equal(balance(), 4);
  await runBillingCron("*/15 * * * *");
  await runBillingCron("*/15 * * * *");
  assert.equal(balance(), 10);

  const pendingRefund = {
    userId: billingUser,
    runId: "run_manual_billing_retry",
    phase: "initial_stream",
    actualCost: 1,
    reservedCredits: 5
  };
  assert.equal(
    await reservePhaseCredits(
      env,
      billingUser,
      pendingRefund.runId,
      pendingRefund.phase,
      "initial",
      5
    ),
    "reserved"
  );
  assert.equal(await settleOrQueueBillingPhase(failBillingEnv, pendingRefund), "pending");
  assert.equal(balance(), 5);
  const pendingRow = () =>
    db
      .prepare(
        "SELECT created_at, last_attempt_at FROM pending_billing_settlements WHERE user_id=? AND run_id=?"
      )
      .get(billingUser, pendingRefund.runId);
  db.prepare(
    "UPDATE pending_billing_settlements SET created_at=datetime('now', '-2 hours') WHERE user_id=? AND run_id=?"
  ).run(billingUser, pendingRefund.runId);
  const originalCreatedAt = pendingRow()?.created_at;
  const billingAdminToken = await signJWT(
    { role: "admin", typ: "admin_session", jti: crypto.randomUUID() },
    await getAdminSigningSecret(env),
    300
  );
  const retryBilling = (
    cookie: string,
    target = billingCronEnv,
    origin = "https://nanomesh.local"
  ) =>
    worker.fetch(
      new Request("https://nanomesh.local/api/admin/billing/retry", {
        method: "POST",
        headers: { Cookie: cookie, Origin: origin }
      }),
      target,
      {} as ExecutionContext
    );
  assert.equal((await retryBilling(`session=${tokenA}`)).status, 401);
  assert.equal(pendingRow()?.last_attempt_at, null);
  const adminCookie = `admin_session=${billingAdminToken}`;
  assert.equal(
    (await retryBilling(adminCookie, billingCronEnv, "https://other.example")).status,
    403
  );
  assert.equal((await retryBilling(adminCookie, billingCronEnv, "")).status, 403);
  const queueStatus = await worker.fetch(
    new Request("https://nanomesh.local/api/admin/billing/status", {
      headers: { Cookie: adminCookie }
    }),
    billingCronEnv,
    {} as ExecutionContext
  );
  assert.equal(queueStatus.status, 200);
  assert.equal((await queueStatus.json<any>()).remaining, 1);
  assert.equal(pendingRow()?.last_attempt_at, null);
  const stillPending = await retryBilling(adminCookie, {
    ...billingCronEnv,
    DB: failBillingEnv.DB
  });
  assert.equal(stillPending.status, 200);
  const pendingStats = await stillPending.json<any>();
  assert.equal(pendingStats.failed, 1);
  assert.equal(pendingStats.remaining, 1);
  assert.equal(pendingStats.oldest_created_at, originalCreatedAt);
  assert.ok(pendingStats.oldest_age_seconds >= 7200);
  assert.equal(pendingRow()?.created_at, originalCreatedAt);
  assert.ok(pendingRow()?.last_attempt_at);
  assert.equal(balance(), 5);

  const recovered = await retryBilling(adminCookie);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), {
    attempted: 1,
    settled: 1,
    failed: 0,
    remaining: 0,
    oldest_created_at: null,
    oldest_age_seconds: null
  });
  assert.equal((await (await retryBilling(adminCookie)).json<any>()).attempted, 0);
  assert.equal(balance(), 9);
  assert.equal(pendingRow(), undefined);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM phase_reservations WHERE user_id=?").get(billingUser)
      ?.count,
    0
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM credit_ledger WHERE user_id=?").get(billingUser)
      ?.count,
    1
  );
  assert.equal(billingR2Calls, 0);

  const queueUnavailableEnv = {
    ...billingCronEnv,
    DB: {
      ...env.DB,
      prepare(sql: string) {
        if (sql.includes("UPDATE dag_run_plans AS p")) throw new Error("Billing queue unavailable");
        return env.DB.prepare(sql);
      }
    } as D1Database
  };
  await assert.rejects(
    runBillingCron("*/15 * * * *", queueUnavailableEnv),
    /Billing queue unavailable/
  );
  assert.equal((await retryBilling(adminCookie, queueUnavailableEnv)).status, 503);
  console.log(
    "  ✓ NM-B03 (Billing-only Cron & admin retry, no R2 work, single refund, pending age): PASSED"
  );
  await verifyImageDelivery(env, billingUser);
  const mediaSession = "browser-media-regression";
  const mediaEnvelope = buildEnvelope(mediaSession, billingUser, "Process image");
  const originalImage = {
    asset_id: "orch02-original",
    modality: "image" as const,
    mime_type: "image/png",
    file_size: 68,
    consumed: false,
    source_digest: "orch02",
    is_new: true
  };
  const templateId = "tpl-orch02-reread";
  const roles = [
    {
      role_id: "orch02-read",
      name_zh: "识图",
      name_en: "Vision",
      in_modalities: ["image"],
      out_modalities: ["text"],
      in_degree: 0,
      out_degree: 1,
      requisition_tags: []
    },
    {
      role_id: "orch02-check",
      name_zh: "复核",
      name_en: "Check",
      in_modalities: ["image", "text"],
      out_modalities: ["text"],
      in_degree: 1,
      out_degree: 0,
      requisition_tags: []
    }
  ];
  db.prepare(
    "INSERT INTO dag_templates (template_id,name_zh,name_en,desc_zh,desc_en,head_modalities,tail_modalities,roles,status) VALUES (?,?,?,'','','[\"image\"]','[\"text\"]',?,'active')"
  ).run(templateId, "原图复核", "Original review", JSON.stringify(roles));
  const runOriginalReview = () =>
    runOrchestrationPipeline(
      env,
      { ...mediaEnvelope, assets_manifest: [{ ...originalImage }] },
      { chosenTemplateId: templateId, reRouteMode: "switch_template" }
    );
  await assert.rejects(runOriginalReview, /第 2 步.*缺少原图/);
  db.prepare("UPDATE dag_templates SET roles=? WHERE template_id=?").run(
    JSON.stringify([roles[0], { ...roles[1], original_media: "image" }]),
    templateId
  );
  const originalReview = await runOriginalReview();
  assert.equal(originalReview.template.template_id, templateId);
  assert.equal(originalReview.nodes[1].claimed_assets[0].asset_id, originalImage.asset_id);
  console.log("  [PASS] ORCH-02 rejects exhausted input and freezes an explicit original re-read");
  for (const modality of ["image", "audio"] as const) {
    const image = modality === "image";
    const mediaSession = "browser-media-regression-" + modality;
    const mediaRun = "browser-media-run-" + modality;
    const mediaEnvelope = buildEnvelope(mediaSession, billingUser, "Process " + modality);
    const mediaDag = buildSampleDag({ browser_media_version: 1 });
    const sample = mediaDag.nodes[0];
    const oldEndpoint = "@cf/test/frozen-vision";
    const visionModelId = "cf-gemma-4-26b-a4b";
    mediaDag.nodes = [
      {
        ...sample,
        node_id: "browser-media-output",
        role: {
          ...sample.role,
          role_id: "browser-media-output",
          out_degree: 1,
          out_modalities: [modality]
        },
        selected_model: {
          ...sample.selected_model,
          model_id: image ? "browser-janus-pro-1b" : "browser-test-audio",
          inference_target: "browser",
          endpoint: "onnx-community/fixture"
        }
      },
      {
        ...sample,
        node_id: "review-produced-media",
        role: {
          ...sample.role,
          role_id: "review-produced-media",
          in_degree: 1,
          in_modalities: [modality, "text"]
        },
        selected_model: {
          ...sample.selected_model,
          model_id: visionModelId,
          endpoint: oldEndpoint,
          in_modalities: [modality, "text"]
        }
      }
    ];
    const mediaPlanHash = await computePlanHash(mediaDag);
    await acquireSessionExecutionLock(env, {
      userId: billingUser,
      sessionId: mediaSession,
      runId: mediaRun,
      clientOpId: mediaRun
    });
    await registerAndFreezeDagRunPlan(env, {
      userId: billingUser,
      sessionId: mediaSession,
      runId: mediaRun,
      clientOpId: mediaRun,
      requestDigest: mediaRun,
      planHash: mediaPlanHash,
      dag: mediaDag,
      originalEnvelope: mediaEnvelope,
      resolvedEnvelope: mediaEnvelope,
      isReRun: false,
      expectedParentCommitId: null,
      expectedBaseRevision: null
    });
    const firstStream = await executeDAGStream(env, mediaDag, mediaEnvelope, {
      userId: billingUser,
      sessionId: mediaSession,
      runId: mediaRun,
      planHash: mediaPlanHash,
      onStepOutputsPersist: (outputs) => persistDagStepOutputs(env, mediaRun, billingUser, outputs)
    });
    const firstSse = await new Response(firstStream).text();
    const handoverFrame = firstSse
      .split(String.fromCharCode(10, 10))
      .find((frame) => frame.startsWith("event: dag_handover"));
    assert.ok(handoverFrame, firstSse);
    const handover = JSON.parse(handoverFrame.slice(handoverFrame.indexOf("data: ") + 6));
    assert.ok(handover?.continuation_token);
    const handoverClaims = await verifyJWT(handover.continuation_token, env.JWT_SECRET);
    const expectedHandoverSeconds = image ? 900 : 300;
    assert.equal(handover.expires_in, expectedHandoverSeconds);
    assert.equal(
      Number(handoverClaims?.exp) - Number(handoverClaims?.iat),
      expectedHandoverSeconds
    );
    const auth = await signJWT(
      { userId: billingUser, role: "user", tokenVersion: 1 },
      env.JWT_SECRET,
      3600
    );
    const samplePath = image
      ? process.env.NANOMESH_BROWSER_TEST_PNG
      : process.env.NANOMESH_BROWSER_TEST_WAV;
    const mediaBytes = samplePath
      ? fs.readFileSync(samplePath)
      : image
        ? Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64"
          )
        : Buffer.from(
            "524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000",
            "hex"
          );
    const form = new FormData();
    form.append("modality", modality);
    form.append(
      "file",
      new Blob([new Uint8Array(mediaBytes)], { type: image ? "image/png" : "audio/wav" }),
      image ? "result.png" : "result.wav"
    );
    const uploaded = await handleChatUpload(
      new Request("https://nanomesh.local/api/upload/file", {
        method: "POST",
        headers: { Authorization: "Bearer " + auth },
        body: form
      }),
      env
    );
    assert.equal(uploaded.status, 200);
    const { assetId: mediaTicket, r2Key: mediaKey } = (await uploaded.json()) as {
      assetId: string;
      r2Key: string;
    };
    assert.equal(
      await claimBrowserMedia(env, userB, mediaSession, mediaRun, 0, mediaTicket, modality),
      null
    );
    const browserMedia = await claimBrowserMedia(
      env,
      billingUser,
      mediaSession,
      mediaRun,
      0,
      mediaTicket,
      modality
    );
    assert.equal(browserMedia?.r2_key, mediaKey);
    assert.deepEqual(
      await claimBrowserMedia(env, billingUser, mediaSession, mediaRun, 0, mediaTicket, modality),
      browserMedia
    );
    assert.equal(
      await claimBrowserMedia(env, billingUser, mediaSession, mediaRun, 1, mediaTicket, modality),
      null
    );
    const seen: Array<{ endpoint: string; inputs: unknown }> = [];
    const resumedEnv = {
      ...env,
      AI: {
        run: async (endpoint: string, inputs: unknown) => {
          seen.push({ endpoint, inputs });
          return { response: "The resumed node received the browser media." };
        }
      } as unknown as Env["AI"]
    };
    const updatedEndpoint = "@cf/test/new-vision";
    const changedEndpoint = db
      .prepare("UPDATE models SET endpoint=? WHERE model_id=?")
      .run(updatedEndpoint, visionModelId);
    assert.equal(changedEndpoint.changes, 1);
    const continuationRequest = () =>
      new Request("https://nanomesh.local/api/chat/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + auth },
        body: JSON.stringify({
          continuation_token: handover.continuation_token,
          status: "success",
          output_asset_id: mediaTicket,
          client_step_output: "Browser produced media",
          envelope: mediaEnvelope
        })
      });
    const reservationReached = Promise.withResolvers<void>();
    const allowReservation = Promise.withResolvers<void>();
    const delayedContinuation = handleChatContinue(continuationRequest(), {
      ...resumedEnv,
      DB: createRealSqliteD1(db, async (sql) => {
        if (!sql.startsWith("INSERT INTO phase_reservations")) return;
        reservationReached.resolve();
        await allowReservation.promise;
      })
    });
    await Promise.race([
      reservationReached.promise,
      delayedContinuation.then((response) => {
        throw new Error(`Delayed continuation exited early: ${response.status}`);
      })
    ]);
    // While the first request holds a live exclusive claim, a concurrent duplicate is blocked with 409 before R2/AI work
    const liveDuplicate = await handleChatContinue(continuationRequest(), resumedEnv);
    assert.equal(liveDuplicate.status, 409);
    // Once the stalled request's claim lease expires, a retry acquires a fresh claim and completes while the late stale request fails with 409
    db.prepare(
      "UPDATE dag_handshakes SET claim_expires_at = datetime('now', '-1 second') WHERE user_id = ? AND session_id = ?"
    ).run(billingUser, mediaSession);
    const continued = await handleChatContinue(continuationRequest(), resumedEnv);
    assert.equal(continued.status, 200);
    const continuationSse = await continued.text();
    assert.ok(continuationSse.includes('"state_committed":true'), continuationSse);
    const settledBalance = balance();
    allowReservation.resolve();
    const staleContinuation = await delayedContinuation;
    assert.equal(staleContinuation.status, 409);
    assert.equal(balance(), settledBalance);
    const occupancy = db
      .prepare(
        "SELECT active_run_id, occupancy_phase FROM chat_session_states WHERE user_id=? AND session_id=?"
      )
      .get(billingUser, mediaSession);
    assert.equal(occupancy?.active_run_id, null);
    assert.equal(occupancy?.occupancy_phase, null);
    console.log("  [PASS] NM-REL-01 late duplicate continuation leaves occupancy released");
    assert.deepEqual(
      seen.map((call) => call.endpoint),
      [oldEndpoint]
    );
    assert.deepEqual((seen[0].inputs as Record<string, number[]>)[modality], [...mediaBytes]);
    assert.equal(
      db
        .prepare("SELECT status FROM session_assets WHERE user_id=? AND asset_id=?")
        .get(billingUser, mediaTicket)?.status,
      "COMMITTED"
    );
    console.log(
      "  [PASS] ORCH-06 uploaded browser " +
        modality +
        " reached the frozen endpoint and was committed (" +
        mediaBytes.length +
        " bytes)"
    );
  }
  const ocrSession = "rel03-image-cache";
  const ocrAsset = {
    asset_id: "rel03-image",
    modality: "image" as const,
    mime_type: "image/png",
    file_size: 4,
    source_digest: "rel03-same-image-digest",
    r2_key: `tmp/${billingUser}/${ocrSession}/image.png`,
    consumed: false,
    bind_mode: "RAW_MEDIA" as const
  };
  await r2.put(ocrAsset.r2_key, new Uint8Array([137, 80, 78, 71]));
  const ocrEnvelope = buildEnvelope(ocrSession, billingUser, "Read this image");
  ocrEnvelope.assets_manifest = [ocrAsset];
  const generalOcr = "Generic OCR output from all regions of the same test image.";
  const focusedOcr = "Focused OCR output for the total field only.";
  for (const [idx, output] of [generalOcr, focusedOcr].entries()) {
    const ocrRun = `rel03-ocr-run-${idx}`;
    const ocrDag = buildSampleDag();
    const ocrNode = ocrDag.nodes[0];
    ocrNode.role.in_modalities = ["image"];
    ocrNode.selected_model = {
      ...ocrNode.selected_model,
      endpoint: "@cf/test/llava",
      modalities: ["image", "text"],
      in_modalities: ["image"]
    };
    ocrNode.claimed_assets = [ocrAsset];
    ocrNode.role.out_degree = 1; // The generic extraction uses the masked perception prompt.
    ocrNode.task_scope = "objective_full"; // Existing frozen plans can still carry this scope.
    if (idx) ocrNode.custom_prompt = "Read only the total field.";
    await acquireSessionExecutionLock(env, {
      userId: billingUser,
      sessionId: ocrSession,
      runId: ocrRun,
      clientOpId: ocrRun
    });
    await registerAndFreezeDagRunPlan(env, {
      userId: billingUser,
      sessionId: ocrSession,
      runId: ocrRun,
      clientOpId: ocrRun,
      requestDigest: ocrRun,
      planHash: await computePlanHash(ocrDag),
      dag: ocrDag,
      originalEnvelope: ocrEnvelope,
      resolvedEnvelope: ocrEnvelope,
      isReRun: idx > 0,
      baseCommitId: idx ? "rel03-ocr-run-0" : undefined,
      expectedParentCommitId: null,
      expectedBaseRevision: idx ? 1 : null
    });
    const ocrStream = await executeDAGStream(
      {
        ...env,
        AI: {
          run: async (_endpoint: string, inputs: { image?: number[]; prompt?: string }) => {
            assert.deepEqual(inputs.image, [137, 80, 78, 71]);
            if (idx) assert.match(inputs.prompt || "", /Read only the total field/);
            return { response: output };
          }
        } as unknown as Env["AI"]
      },
      ocrDag,
      ocrEnvelope,
      {
        userId: billingUser,
        runId: ocrRun,
        sessionId: ocrSession,
        onCompleteStateCommit: ({ dag, finalOutput, generatedMedia, perceptualCacheUpdates }) =>
          commitAuthoritativeSessionTurn(env, {
            userId: billingUser,
            sessionId: ocrSession,
            runId: ocrRun,
            envelope: ocrEnvelope,
            dag,
            finalOutput,
            generatedMedia,
            perceptualCacheUpdates,
            authMode: "cloud"
          })
      }
    );
    const ocrEvents = await new Response(ocrStream).text();
    assert.ok(ocrEvents.includes('"state_committed":true'), ocrEvents);
  }
  const ocrState = await loadAuthoritativeSessionState(env, billingUser, ocrSession);
  assert.equal(ocrState.branches.main.last_summary, focusedOcr);
  assert.equal(ocrState.perceptual_cache[ocrAsset.source_digest].extracted_text, generalOcr);
  const ocrRows = db
    .prepare(
      "SELECT task_scope, prompt_digest, extracted_text FROM asset_perceptual_cache WHERE user_id=? AND session_id=? ORDER BY task_scope"
    )
    .all(billingUser, ocrSession);
  assert.deepEqual(
    ocrRows.map((row) => [row.task_scope, row.extracted_text]),
    [
      ["focused_or_custom", focusedOcr],
      ["objective_full", generalOcr]
    ]
  );
  assert.notEqual(ocrRows[0].prompt_digest, ocrRows[1].prompt_digest);
  console.log(
    "  [PASS] NM-REL-03 custom OCR becomes the latest summary without overwriting generic OCR"
  );

  for (const variant of ["question", "multi", "invalid"]) {
    const plan = buildSampleDag();
    const item = plan.nodes[0];
    item.role.in_modalities = ["image"];
    item.role.out_degree = variant === "question" ? 0 : 1;
    item.selected_model = {
      ...item.selected_model,
      model_id: "no-l1-" + variant,
      endpoint: "@cf/test/llava",
      modalities: ["image", "text"],
      in_modalities: ["image"]
    };
    item.claimed_assets = [ocrAsset];
    if (variant === "multi")
      item.claimed_assets.push({ ...ocrAsset, asset_id: "second", source_digest: "other" });
    let updates = -1;
    const res = await new Response(
      await executeDAGStream(
        {
          ...env,
          AI: {
            run: async () => ({
              response:
                variant === "invalid"
                  ? "Please provide the missing input image for analysis."
                  : "Specific detail from this question only."
            })
          }
        },
        plan,
        structuredClone(ocrEnvelope),
        {
          userId: billingUser,
          sessionId: ocrSession,
          runId: "scope-" + variant,
          onSettlePhaseBilling: async () => "settled",
          onCompleteStateCommit: async ({ perceptualCacheUpdates }) => {
            updates = perceptualCacheUpdates.length;
            return {} as any;
          }
        }
      )
    ).text();
    assert.equal(updates, 0, variant + res.slice(-400));
  }
  console.log(
    "  ✓ Local question, mixed media and unusable output excluded from generic perception"
  );
  const creditsBeforeJanus = balance();
  const janusSession = "browser-janus-text-image";
  const janusEnvelope = buildEnvelope(
    janusSession,
    billingUser,
    "Draw a red apple on a blue plate."
  );
  const janusToken = await signJWT(
    { userId: billingUser, role: "user", tokenVersion: 1 },
    env.JWT_SECRET,
    3600
  );
  const janusHeaders = {
    Authorization: "Bearer " + janusToken,
    "Content-Type": "application/json"
  };
  const janusRequest = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: janusHeaders,
      body: JSON.stringify({
        clientOpId: janusSession,
        envelope: janusEnvelope,
        reRouteMode: "switch_model",
        chosenTemplateId: "tpl-text-to-image",
        chosenRoleModels: { role_flux_draw: "browser-janus-pro-1b" },
        capabilities: { webgpu_handover_v3: true, browser_model_revision: true }
      })
    }),
    env
  );
  assert.equal(janusRequest.status, 200);
  const janusEvents = await janusRequest.text();
  const janusDispatch = janusEvents
    .split(String.fromCharCode(10, 10))
    .find((frame) => frame.startsWith("event: client_exec_request"));
  assert.ok(janusDispatch, janusEvents);
  const janus = JSON.parse(janusDispatch.slice(janusDispatch.indexOf("data: ") + 6));
  assert.equal(janus.endpoint, "onnx-community/Janus-Pro-1B-ONNX");
  assert.deepEqual(janus.input_modalities, ["text"]);
  assert.deepEqual(janus.output_modalities, ["image"]);
  assert.ok(
    !janus.claimed_assets.some((asset: { modality: string }) => asset.modality === "image")
  );
  // Set the original expiry to just ahead of wall time. Refresh it, then
  // let that original deadline pass while the other tab tries both operations.
  db.prepare(
    "UPDATE chat_session_states SET lock_expires_at=datetime('now','+2 seconds') WHERE session_id=? AND user_id=?"
  ).run(janusSession, billingUser);
  const verifyLease = () =>
    new Request("https://nanomesh.local/api/session/" + janusSession + "/renew", {
      method: "POST",
      headers: janusHeaders,
      body: JSON.stringify({ run_id: janus.run_id })
    });
  const staleDeadline = Date.parse(
    String(
      db
        .prepare("SELECT lock_expires_at FROM chat_session_states WHERE session_id=? AND user_id=?")
        .get(janusSession, billingUser)?.lock_expires_at
    ) + "Z"
  );
  const leaseResponse = await worker.fetch(verifyLease(), env, {} as ExecutionContext);
  assert.equal(leaseResponse.status, 204);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, staleDeadline - Date.now()) + 25));
  const otherTabClaim = await acquireSessionExecutionLock(env, {
    userId: billingUser,
    sessionId: janusSession,
    runId: "other-tab",
    clientOpId: "other-tab"
  });
  assert.equal(otherTabClaim.ok, false);
  const otherTabDelete = await tombstoneAndPurgeSession(env, billingUser, janusSession);
  assert.equal(otherTabDelete.busy, true);
  const rejectedRenewal = await worker.fetch(
    new Request(verifyLease().url, {
      method: "POST",
      headers: janusHeaders,
      body: JSON.stringify({ run_id: "other-tab" })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(rejectedRenewal.status, 409);
  console.log("  [PASS] Slow Janus lease survives the prior deadline and blocks another tab");
  const janusPng = process.env.NANOMESH_BROWSER_TEST_PNG
    ? fs.readFileSync(process.env.NANOMESH_BROWSER_TEST_PNG)
    : Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      );
  const janusForm = new FormData();
  janusForm.append(
    "file",
    new Blob([new Uint8Array(janusPng)], { type: "image/png" }),
    "janus.png"
  );
  janusForm.append("modality", "image");
  const janusUpload = await handleChatUpload(
    new Request("https://nanomesh.local/api/upload/file", {
      method: "POST",
      body: janusForm,
      headers: { Authorization: "Bearer " + janusToken }
    }),
    env
  );
  assert.equal(janusUpload.status, 200);
  const { assetId: janusAssetId } = (await janusUpload.json()) as { assetId: string };
  const janusCommit = await handleCommitSessionTurn(
    new Request("https://nanomesh.local/api/session/" + janusSession + "/commit", {
      method: "POST",
      headers: janusHeaders,
      body: JSON.stringify({
        run_id: janus.run_id,
        client_commit_token: janus.client_commit_token,
        final_output: "生成图像",
        output_asset_id: janusAssetId
      })
    }),
    env,
    janusSession
  );
  assert.equal(janusCommit.status, 200, await janusCommit.clone().text());
  assert.equal(
    db
      .prepare("SELECT status FROM session_assets WHERE user_id=? AND asset_id=?")
      .get(billingUser, janusAssetId)?.status,
    "COMMITTED"
  );
  assert.equal((await worker.fetch(verifyLease(), env, {} as ExecutionContext)).status, 409);
  assert.equal(balance(), creditsBeforeJanus, "Browser image generation must not debit credits");
  console.log(
    "  [PASS] Janus plan selects the browser model and commits a PNG without image input"
  );
  const readHistoryMedia = async () => {
    const response = await handleGetSessionState(
      new Request("https://nanomesh.local/api/session/" + janusSession + "/state?history_media=1", {
        headers: janusHeaders
      }),
      env,
      janusSession
    );
    assert.equal(response.status, 200);
    return (await response.json()) as {
      history_generated_asset_ids_by_run: Record<string, string[]>;
    };
  };
  assert.deepEqual((await readHistoryMedia()).history_generated_asset_ids_by_run[janus.run_id], [
    janusAssetId
  ]);
  const imageRevisionRun = "history-image-revision-2";
  const revisionDag = buildSampleDag();
  const revisionImage = {
    asset_id: "history-image-revision-2-asset",
    modality: "image" as const,
    mime_type: "image/png",
    file_size: janusPng.length,
    r2_key: `tmp/${billingUser}/${janusSession}/revised.png`,
    source_digest: "revised-image-digest"
  };
  await r2.put(revisionImage.r2_key, new Uint8Array(janusPng));
  await acquireSessionExecutionLock(env, {
    userId: billingUser,
    sessionId: janusSession,
    runId: imageRevisionRun,
    clientOpId: imageRevisionRun
  });
  await registerAndFreezeDagRunPlan(env, {
    userId: billingUser,
    sessionId: janusSession,
    runId: imageRevisionRun,
    clientOpId: imageRevisionRun,
    requestDigest: imageRevisionRun,
    planHash: await computePlanHash(revisionDag),
    dag: revisionDag,
    originalEnvelope: janusEnvelope,
    resolvedEnvelope: janusEnvelope,
    isReRun: true,
    baseCommitId: janus.run_id,
    expectedParentCommitId: null,
    expectedBaseRevision: 1
  });
  const imageRevision = await commitAuthoritativeSessionTurn(env, {
    userId: billingUser,
    sessionId: janusSession,
    runId: imageRevisionRun,
    envelope: janusEnvelope,
    dag: revisionDag,
    finalOutput: "Revised image",
    generatedMedia: [revisionImage],
    perceptualCacheUpdates: [],
    authMode: "cloud"
  });
  assert.equal(imageRevision.ok, true);
  // Simulate history saved before per-run IDs were available.
  db.prepare(
    "UPDATE dag_run_plans SET tail_result_json=json_remove(tail_result_json,'$.generatedAssetIds') WHERE user_id=? AND run_id=?"
  ).run(billingUser, imageRevisionRun);
  assert.deepEqual((await readHistoryMedia()).history_generated_asset_ids_by_run, {
    [janus.run_id]: [janusAssetId],
    [imageRevisionRun]: [revisionImage.asset_id]
  });
  console.log(
    "  [PASS] History media distinguishes original and legacy revision despite shared commit ID"
  );

  async function prepareBrowserRun(label: string, tail: boolean) {
    const sessionId = "cancel-download-" + label;
    const runId = sessionId + "-run";
    const dag = buildSampleDag();
    const envelope = buildEnvelope(sessionId, billingUser, "Download test");
    const planHash = await computePlanHash(dag);
    await acquireSessionExecutionLock(env, {
      userId: billingUser,
      sessionId,
      runId,
      clientOpId: runId
    });
    await registerAndFreezeDagRunPlan(env, {
      userId: billingUser,
      sessionId,
      runId,
      clientOpId: runId,
      requestDigest: runId,
      planHash,
      dag,
      originalEnvelope: envelope,
      resolvedEnvelope: envelope,
      isReRun: false,
      expectedParentCommitId: null,
      expectedBaseRevision: null
    });
    const handshakeId = runId + "-handshake";
    let credential: { client_commit_token: string } | { continuation_token: string };
    if (tail) {
      credential = {
        client_commit_token: await acquireBrowserTailCredential(env, billingUser, sessionId, runId)
      };
    } else {
      db.prepare(
        "INSERT INTO dag_handshakes (handshake_id,user_id,session_id,template_id,next_step,status,expires_at) VALUES (?,?,?,?,1,'ISSUED',datetime('now','+5 minutes'))"
      ).run(handshakeId, billingUser, sessionId, dag.template.template_id);
      credential = {
        continuation_token: await signJWT(
          { sub: billingUser, sid: sessionId, rid: runId, jti: handshakeId, ph: planHash },
          env.JWT_SECRET,
          300
        )
      };
    }
    const post = (action: string, body: object) =>
      worker.fetch(
        new Request(`https://nanomesh.local/api/session/${sessionId}/${action}`, {
          method: "POST",
          headers: janusHeaders,
          body: JSON.stringify(body)
        }),
        env,
        {} as ExecutionContext
      );
    const cancel = () => post("cancel-browser-download", { run_id: runId, ...credential });
    const resume = async () => {
      const claim = await claimContinuationHandshake(env, {
        userId: billingUser,
        sessionId,
        handshakeId
      });
      if (!claim.ok) return "conflict" as const;
      return reservePhaseCredits(
        env,
        billingUser,
        runId,
        "resume_" + handshakeId,
        "resume",
        0,
        handshakeId,
        undefined,
        sessionId,
        claim.claimToken
      );
    };
    const commit = () =>
      post("commit", { run_id: runId, final_output: "Committed result", ...credential });
    const occupancy = () =>
      db
        .prepare("SELECT active_run_id FROM chat_session_states WHERE user_id=? AND session_id=?")
        .get(billingUser, sessionId)?.active_run_id;
    return { sessionId, runId, handshakeId, credential, cancel, resume, commit, occupancy };
  }

  const tailCancelled = await prepareBrowserRun("tail", true);
  assert.equal((await tailCancelled.cancel()).status, 200);
  assert.equal((await tailCancelled.cancel()).status, 200);
  assert.equal(tailCancelled.occupancy(), null);
  assert.equal((await tailCancelled.commit()).status, 403);
  const tailCommitted = await prepareBrowserRun("tail-commit-wins", true);
  assert.equal((await tailCommitted.commit()).status, 200);
  assert.equal((await tailCommitted.cancel()).status, 409);

  const midCancelled = await prepareBrowserRun("middle", false);
  assert.equal((await midCancelled.cancel()).status, 200);
  assert.equal((await midCancelled.cancel()).status, 200);
  assert.equal(midCancelled.occupancy(), null);
  assert.equal(await midCancelled.resume(), "conflict");
  assert.equal(
    db
      .prepare("SELECT status FROM dag_handshakes WHERE handshake_id=?")
      .get(midCancelled.handshakeId)?.status,
    "ABORTED"
  );
  const midResumed = await prepareBrowserRun("resume-wins", false);
  assert.equal(await midResumed.resume(), "reserved");
  assert.equal((await midResumed.cancel()).status, 409);
  assert.equal(midResumed.occupancy(), midResumed.runId);
  assert.equal(
    db.prepare("SELECT status FROM dag_handshakes WHERE handshake_id=?").get(midResumed.handshakeId)
      ?.status,
    "CONSUMED"
  );
  console.log(
    "  [PASS] Browser download cancellation arbitrates with handover and commit in both orders"
  );

  const expiredTail = await prepareBrowserRun("cron-expired-tail", true);
  const liveTail = await prepareBrowserRun("cron-live-tail", true);
  const awaitingTail = await prepareBrowserRun("cron-awaiting-tail", true);
  const reservedTail = await prepareBrowserRun("cron-reserved-tail", true);
  const expireLease = (sessionId: string) =>
    db
      .prepare(
        "UPDATE chat_session_states SET lock_expires_at=datetime('now','-1 minute') WHERE user_id=? AND session_id=?"
      )
      .run(billingUser, sessionId);
  const readTailPlan = (runId: string) =>
    db
      .prepare(
        "SELECT status, commit_state, failure_code, client_commit_nonce_hash FROM dag_run_plans WHERE user_id=? AND run_id=?"
      )
      .get(billingUser, runId);
  expireLease(expiredTail.sessionId);
  expireLease(reservedTail.sessionId);
  assert.ok("client_commit_token" in awaitingTail.credential);
  assert.equal(
    await markSessionAwaitingCommit(
      env,
      billingUser,
      awaitingTail.sessionId,
      awaitingTail.runId,
      awaitingTail.credential.client_commit_token
    ),
    true
  );
  const beforeTailSweep = balance();
  assert.equal(
    await reservePhaseCredits(env, billingUser, reservedTail.runId, "initial_stream", "test", 1),
    "reserved"
  );
  const sweepBrowserTails = () => runBillingCron("*/15 * * * *");
  await sweepBrowserTails();
  assert.equal(readTailPlan(expiredTail.runId)?.status, "ABORTED");
  assert.equal(readTailPlan(expiredTail.runId)?.commit_state, "ABORTED");
  assert.equal(readTailPlan(expiredTail.runId)?.failure_code, "session_lock_expired");
  assert.equal(readTailPlan(expiredTail.runId)?.client_commit_nonce_hash, null);
  assert.equal((await expiredTail.commit()).status, 403);
  assert.equal(readTailPlan(liveTail.runId)?.commit_state, "PENDING");
  assert.equal((await liveTail.commit()).status, 200);
  assert.equal(readTailPlan(awaitingTail.runId)?.status, "AWAITING_COMMIT");
  assert.equal(readTailPlan(reservedTail.runId)?.commit_state, "PENDING");
  assert.equal(balance(), beforeTailSweep - 1);

  expireLease(awaitingTail.sessionId);
  db.prepare(
    "UPDATE phase_reservations SET created_at=datetime('now','-2 days') WHERE user_id=? AND run_id=?"
  ).run(billingUser, reservedTail.runId);
  await sweepBrowserTails();
  await sweepBrowserTails();
  assert.equal(readTailPlan(liveTail.runId)?.commit_state, "COMMITTED");
  assert.equal(readTailPlan(awaitingTail.runId)?.status, "AWAITING_COMMIT");
  assert.equal((await awaitingTail.commit()).status, 200);
  assert.equal(readTailPlan(reservedTail.runId)?.commit_state, "ABORTED");
  assert.equal(balance(), beforeTailSweep);
  assert.equal(billingR2Calls, 0);
  console.log(
    "  [PASS] Billing Cron closes expired browser tails and preserves commits and refunds"
  );

  console.log("  ✓ NM-A05 durable reservation, supplement, duplicate and crash refund: PASSED");

  // =========================================================================
  // Follow-up SQLite Closure Regressions (#7, #9, #12, #14, #15, #17, L-06)
  // =========================================================================

  // #7 (part A): Cron self-heals mismatched pending_billing_settlements against phase_reservations SUM(amount)
  const mismatchRunId = "run_sqlite_s7_mismatch";
  const creditsPreS7 = balance();
  assert.equal(
    await reservePhaseCredits(env, billingUser, mismatchRunId, "initial_stream", "initial", 4),
    "reserved"
  );
  // Corrupt pending_billing_settlements with stale reserved_credits = 1 while real phase_reservations sum = 4
  db.prepare(
    `INSERT INTO pending_billing_settlements (user_id, run_id, phase, actual_cost, reserved_credits, detail_label)
     VALUES (?, ?, 'initial_stream', 2, 1, 'reservation_mismatch')`
  ).run(billingUser, mismatchRunId);
  await retryPendingBillingSettlements(env);
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS cnt FROM pending_billing_settlements WHERE run_id=?")
      .get(mismatchRunId)?.cnt,
    0,
    "#7: Cron must reconcile reservation_mismatch against phase_reservations SUM(amount) and clear row"
  );
  assert.equal(
    balance(),
    creditsPreS7 - 2,
    "#7: Reconciled settlement of reserved=4 vs settled=2 must refund 2 credits cleanly"
  );

  // #7 (part B): In-flight reserveAdditional + stream cancel waits and settles exact SUM without mismatch
  const s7RaceSession = "sess_sqlite_s7_race";
  const s7RaceRun = "run_sqlite_s7_race";
  const s7PrimaryFailModel: any = {
    model_id: "m_s7_primary_fail",
    display_name: "Primary Fail",
    provider: "Test",
    endpoint: "https://fail-primary.example.test/v1/chat/completions",
    modalities: ["text"],
    in_modalities: ["text"],
    out_modalities: ["text"],
    tags: [],
    context_window: 4096,
    max_concurrency: 10,
    active_connections: 0,
    precision: 0.9,
    user_rating: 5,
    usage_count: 1,
    cost_per_1k_tokens: 1,
    cost_per_invocation: 0,
    status: "active",
    is_generalist: 0,
    prior_score: 0,
    scenario_anchors: [],
    inference_target: "heavy",
    api_format: "openai_compat",
    auth_mode: "none"
  };
  const s7StandbyModel: any = {
    ...s7PrimaryFailModel,
    model_id: "m_s7_standby_costly",
    endpoint: "https://standby-ok.example.test/v1/chat/completions",
    cost_per_invocation: 3
  };
  const s7Role = {
    role_id: "role-sql-chat",
    name_zh: "R",
    name_en: "R",
    in_modalities: ["text"],
    out_modalities: ["text"],
    in_degree: 0,
    out_degree: 0,
    requisition_tags: []
  };
  const s7RaceDag = buildSampleDag({
    nodes: [
      {
        ...buildSampleDag().nodes[0],
        role: s7Role,
        selected_model: s7PrimaryFailModel,
        standby_models: [s7StandbyModel]
      }
    ]
  });
  const creditsPreRace = balance();
  assert.equal(
    await reservePhaseCredits(env, billingUser, s7RaceRun, "initial_stream", "initial", 1),
    "reserved"
  );
  const origFetchS7 = globalThis.fetch;
  let extraReserveEntered = false;
  const s7RaceEnv = {
    ...env,
    DB: createRealSqliteD1(db, async (sql) => {
      if (sql.includes("INTO phase_reservations")) {
        extraReserveEntered = true;
        await new Promise((r) => setTimeout(r, 35));
      }
    })
  };
  try {
    globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
      const u =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as any).url;
      if (u.includes("fail-primary.example.test")) return new Response("fail", { status: 500 });
      if (u.includes("standby-ok.example.test")) {
        await new Promise((r) => setTimeout(r, 40));
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return origFetchS7(input);
    };
    const raceStream = await executeDAGStream(
      s7RaceEnv,
      s7RaceDag,
      buildEnvelope(s7RaceSession, billingUser, "hi"),
      {
        userId: billingUser,
        sessionId: s7RaceSession,
        runId: s7RaceRun,
        billingRunId: s7RaceRun,
        preDeductedCredits: 1,
        hasPreDeducted: true,
        allowStandbyFailover: true,
        clientCapabilities: { webgpu_handover_v3: false },
        onSettlePhaseBilling: async ({ phase, actualCost, reservedCredits }) =>
          settleOrQueueBillingPhase(env, {
            userId: billingUser,
            runId: s7RaceRun,
            phase,
            reservedCredits,
            actualCost
          })
      }
    );
    const rReader = raceStream.getReader();
    const waitDeadline = Date.now() + 1000;
    while (!extraReserveEntered && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(extraReserveEntered, true);
    await rReader.cancel();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS cnt FROM pending_billing_settlements WHERE run_id=?")
        .get(s7RaceRun)?.cnt,
      0,
      "#7: cancel() waiting on in-flight reserveAdditional must settle without reservation_mismatch"
    );
    assert.equal(
      balance(),
      creditsPreRace,
      "#7: Cancelled before standby output waits for reserveAdditional and refunds exact total reservation"
    );
  } finally {
    globalThis.fetch = origFetchS7;
  }

  // #9: billing_unconfirmed aborts BEFORE saveCloudTailResult and blocks /commit-retry with 409
  const s9Sess = "sess_sqlite_s9_unconfirmed";
  const s9Run = "run_sqlite_s9_unconfirmed";
  const s9Dag = buildSampleDag();
  const s9EnvObj = buildEnvelope(s9Sess, billingUser, "s9");
  await acquireSessionExecutionLock(env, {
    userId: billingUser,
    sessionId: s9Sess,
    runId: s9Run,
    clientOpId: s9Run
  });
  await registerAndFreezeDagRunPlan(env, {
    userId: billingUser,
    sessionId: s9Sess,
    runId: s9Run,
    clientOpId: s9Run,
    requestDigest: s9Run,
    planHash: await computePlanHash(s9Dag),
    dag: s9Dag,
    originalEnvelope: s9EnvObj,
    resolvedEnvelope: s9EnvObj,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  let tailSavedCalled = false;
  let failSettlementCount = 0;
  const s9BaseDb = createRealSqliteD1(db, async (sql) => {
    if (sql.includes("INTO pending_billing_settlements") && failSettlementCount < 3) {
      failSettlementCount++;
      throw new Error("Simulated transient pending settlement write error");
    }
  });
  const s9Env = {
    ...env,
    DB: {
      prepare: s9BaseDb.prepare.bind(s9BaseDb),
      async batch(statements: any[]) {
        if (failSettlementCount < 3) {
          failSettlementCount++;
          throw new Error("Simulated transient batch settlement write error");
        }
        return s9BaseDb.batch(statements);
      }
    } as unknown as D1Database
  };
  assert.equal(
    await reservePhaseCredits(env, billingUser, s9Run, "initial_stream", "initial", 1),
    "reserved"
  );
  const s9StandbyOkModel: any = { ...s7StandbyModel, cost_per_invocation: 0 };
  const s9CloudDag = buildSampleDag({
    nodes: [
      {
        ...buildSampleDag().nodes[0],
        role: s7Role,
        selected_model: s9StandbyOkModel,
        standby_models: []
      }
    ]
  });
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const u =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as any).url;
    if (u.includes("standby-ok.example.test")) {
      return new Response(JSON.stringify({ choices: [{ message: { content: "Cloud output" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return origFetchS7(input);
  };
  try {
    const s9Stream = await executeDAGStream(s9Env, s9CloudDag, s9EnvObj, {
      userId: billingUser,
      sessionId: s9Sess,
      runId: s9Run,
      preDeductedCredits: 1,
      hasPreDeducted: true,
      clientCapabilities: { webgpu_handover_v3: false },
      onSettlePhaseBilling: async ({ phase, actualCost, reservedCredits }) =>
        settleOrQueueBillingPhase(s9Env, {
          userId: billingUser,
          runId: s9Run,
          phase,
          reservedCredits,
          actualCost
        }),
      onSaveCloudTailResult: async () => {
        tailSavedCalled = true;
        return { ok: true };
      },
      onCompleteStateCommit: async () => ({ committed: true, snapshot: null })
    });
    const s9Sse = await new Response(s9Stream).text();
    assert.equal(
      tailSavedCalled,
      false,
      "#9: Must not save tail result when settlement is unconfirmed"
    );
    assert.ok(
      s9Sse.includes('"commit_error_code":"billing_unconfirmed"'),
      "#9: dag_complete must flag billing_unconfirmed"
    );
  } finally {
    globalThis.fetch = origFetchS7;
  }
  const s9RetryRes = await handleCommitRetrySessionTurn(
    new Request(`https://nanomesh.local/api/session/${s9Sess}/commit-retry`, {
      method: "POST",
      headers: janusHeaders,
      body: JSON.stringify({ run_id: s9Run })
    }),
    env,
    s9Sess
  );
  assert.equal(
    db.prepare("SELECT tail_result_json FROM dag_run_plans WHERE run_id=?").get(s9Run)
      ?.tail_result_json,
    null,
    "#9: billing_unconfirmed must abort before saveCloudTailResult leaves tail_result_json unset"
  );
  assert.equal(
    s9RetryRes.status,
    409,
    "#9: /commit-retry must reject unconfirmed/unstaged run with 409"
  );
  assert.equal((await s9RetryRes.json<any>()).error, "result_staging_failed");
  await retryPendingBillingSettlements(env);
  await finishRunWithoutCommit(env, {
    userId: billingUser,
    sessionId: s9Sess,
    runId: s9Run,
    outcome: "ABORTED",
    failureCode: "cleanup"
  });

  // #12: 200-session history cap allows updating existing sessions & enforces atomic concurrent cap
  const histUser = "sqlite-hist-cap-user";
  db.prepare(
    "INSERT INTO users(user_id,email,username,credits,token_version) VALUES (?,?,?,100,1)"
  ).run(histUser, "histcap@example.test", "histcap");
  const histToken = await signJWT(
    { userId: histUser, tokenVersion: 1, typ: "session" },
    env.JWT_SECRET,
    300
  );
  const insertHistStmt = db.prepare(
    "INSERT INTO user_chat_sessions (session_id, user_id, trace_id, title, cost, duration, nodes_count, cached, pinned, rounds_json) VALUES (?,?,?,?,0,0,1,0,0,'[]')"
  );
  for (let i = 0; i < 199; i++) {
    insertHistStmt.run(`hist_s_${i}`, histUser, `tr_${i}`, `T${i}`);
  }
  const raceSaves = await Promise.all([
    handleSaveHistory(
      new Request("https://nanomesh.local/api/history", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `session=${histToken}`,
          "X-History-Version": "2",
          "X-History-Account": histUser
        },
        body: JSON.stringify({ sessionId: "hist_s_race_a", title: "A", round: { runId: "race-a" } })
      }),
      env
    ),
    handleSaveHistory(
      new Request("https://nanomesh.local/api/history", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `session=${histToken}`,
          "X-History-Version": "2",
          "X-History-Account": histUser
        },
        body: JSON.stringify({ sessionId: "hist_s_race_b", title: "B", round: { runId: "race-b" } })
      }),
      env
    )
  ]);
  const statuses12 = raceSaves.map((r) => r.status).sort();
  assert.deepEqual(
    statuses12,
    [200, 429],
    "#12: Concurrent 200th+201st inserts must serialize to one 200 and one 429"
  );
  const existingUpdate200 = await handleSaveHistory(
    new Request("https://nanomesh.local/api/history", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `session=${histToken}`,
        "X-History-Version": "2",
        "X-History-Account": histUser
      },
      body: JSON.stringify({
        sessionId: "hist_s_0",
        title: "Updated Title 0",
        round: { runId: "existing" }
      })
    }),
    env
  );
  assert.equal(
    existingUpdate200.status,
    200,
    "#12: Updating existing session when at 200 limit must still succeed"
  );

  // N-05: Concurrent saves of the SAME new sessionId must never collide on PK and hit HTTP 500
  const n05User = "sqlite-n05-same-sess-user";
  db.prepare(
    "INSERT INTO users(user_id,email,username,credits,token_version) VALUES (?,?,?,100,1)"
  ).run(n05User, "n05@example.test", "n05user");
  const n05Token = await signJWT(
    { userId: n05User, tokenVersion: 1, typ: "session" },
    env.JWT_SECRET,
    300
  );
  for (let i = 0; i < 199; i++) {
    insertHistStmt.run(`n05_s_${i}`, n05User, `tr_${i}`, `T${i}`);
  }
  const n05Concurrent = await Promise.all([
    handleSaveHistory(
      new Request("https://nanomesh.local/api/history", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `session=${n05Token}`,
          "X-History-Version": "2",
          "X-History-Account": n05User
        },
        body: JSON.stringify({
          sessionId: "n05_same_new_session",
          title: "Save A",
          round: { runId: "n05-a" }
        })
      }),
      env
    ),
    handleSaveHistory(
      new Request("https://nanomesh.local/api/history", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `session=${n05Token}`,
          "X-History-Version": "2",
          "X-History-Account": n05User
        },
        body: JSON.stringify({
          sessionId: "n05_same_new_session",
          title: "Save B",
          round: { runId: "n05-b" }
        })
      }),
      env
    )
  ]);
  assert.deepEqual(
    n05Concurrent.map((r) => r.status),
    [200, 200],
    "N-05: Concurrent saves of the exact same new sessionId at count=199 must both return 200 without PK 500 or false 429"
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS cnt FROM user_chat_sessions WHERE user_id=?").get(n05User)?.cnt,
    200
  );

  // #14 (concurrent SQLite race): Seed referrer with 18 rewards and fire 4 concurrent registrations -> cap strictly <= 20
  const raceReferrer = "sqlite-ref-race-boss";
  db.prepare(
    "INSERT INTO users(user_id,email,username,credits,referral_code,token_version) VALUES (?,?,?,100,'NM-SQLREF',1)"
  ).run(raceReferrer, "sqlref@gmail.com", "sqlref");
  for (let i = 0; i < 18; i++) {
    db.prepare(
      "INSERT INTO credit_ledger (ledger_id,user_id,category,amount,balance,title,detail,related_id) VALUES (?,?,'referral_reward',50,100,'Referral Reward',?,?)"
    ).run(`l_sqlref_${i}`, raceReferrer, `u${i}`, `u${i}`);
  }
  for (let i = 0; i < 4; i++) {
    db.prepare(
      "INSERT INTO verification_codes (email,code,expires_at) VALUES (?,'123456',datetime('now','+10 minutes'))"
    ).run(`sql_invite_${i}@gmail.com`);
  }
  const origFetch14 = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const u =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as any).url;
    if (u.includes("turnstile"))
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    return origFetch14(input);
  };
  try {
    await Promise.all(
      [0, 1, 2, 3].map((i) =>
        handleRegister(
          new Request("https://nanomesh.local/api/auth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              username: `sqlinv_${i}`,
              email: `sql_invite_${i}@gmail.com`,
              password: "Password123!",
              code: "123456",
              referral_code: "NM-SQLREF",
              turnstile_token: "ok"
            })
          }),
          env
        )
      )
    );
  } finally {
    globalThis.fetch = origFetch14;
  }
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM credit_ledger WHERE user_id=? AND category='referral_reward' AND title='Referral Reward'"
      )
      .get(raceReferrer)?.cnt,
    20,
    "#14: Concurrent referral registrations must never exceed 20 Referral Reward cap"
  );

  // #15: User must be able to redeem 12 valid gift codes in 10m window without false lockout
  const adminTok15 = await signJWT(
    { role: "admin", typ: "admin_session", jti: crypto.randomUUID() },
    await getAdminSigningSecret(env),
    300
  );
  const giftBatch12 = await (
    await handleAdminCreateGiftCodes(
      new Request("https://nanomesh.local/api/admin/gift-codes", {
        method: "POST",
        headers: { Cookie: `admin_session=${adminTok15}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 1, count: 12, note: "s15-12-valid" })
      }),
      env
    )
  ).json<any>();
  for (const gc of giftBatch12.codes as string[]) {
    const redeemRes = await handleRedeem(
      new Request("https://nanomesh.local/api/billing/redeem", {
        method: "POST",
        headers: janusHeaders,
        body: JSON.stringify({ code: gc })
      }),
      env
    );
    assert.equal(
      redeemRes.status,
      200,
      "#15: Every valid gift code redemption beyond 10 must succeed"
    );
  }

  // #17: Active phase_reservations blocks handleDeleteAccount atomically even when frozen_credits = 0
  const s17DelUser = "sqlite-del-guard-user";
  db.prepare(
    "INSERT INTO users(user_id,email,username,credits,frozen_credits,token_version) VALUES (?,?,?,50,0,1)"
  ).run(s17DelUser, "delguard@gmail.com", "delguard");
  const s17DelToken = await signJWT(
    { userId: s17DelUser, tokenVersion: 1, typ: "session" },
    env.JWT_SECRET,
    300
  );
  db.prepare(
    "INSERT INTO phase_reservations (user_id,run_id,phase,operation_id,amount) VALUES (?,'run_s17','p1','init',5)"
  ).run(s17DelUser);
  const tombstonesBefore17 = Number(
    db.prepare("SELECT COUNT(*) AS cnt FROM account_tombstones").get()?.cnt || 0
  );
  const delGuardRes = await handleDeleteAccount(
    new Request("https://nanomesh.local/api/user/delete", {
      method: "POST",
      headers: {
        Cookie: `session=${s17DelToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ confirm: "DELETE_ACCOUNT" })
    }),
    env
  );
  assert.equal(
    delGuardRes.status,
    400,
    "#17: Active phase_reservations must block account deletion"
  );
  assert.equal((await delGuardRes.json<any>()).error, "error.hasFrozenCredits");
  assert.equal(
    db.prepare("SELECT email FROM users WHERE user_id=?").get(s17DelUser)?.email,
    "delguard@gmail.com",
    "#17: Failed account delete must leave user un-anonymized and zero tombstones written"
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS cnt FROM account_tombstones").get()?.cnt || 0),
    tombstonesBefore17,
    "#17: Aborted delete must not write orphan account_tombstones"
  );

  // L-06: !supportsHandover node failure calls onFinishWithoutCommit so session occupancy lock is released
  const l06Sess = "sess_sqlite_l06_handover_off";
  const l06Run = "run_sqlite_l06_handover_off";
  const l06BrowserFailModel: any = {
    ...s7PrimaryFailModel,
    model_id: "browser-l06-fail",
    inference_target: "browser",
    endpoint: "Xenova/tiny",
    cost_per_1k_tokens: 0
  };
  const l06Dag = buildSampleDag({
    nodes: [
      {
        ...buildSampleDag().nodes[0],
        node_id: "node-l06-mid",
        role: { ...s7Role, out_degree: 1 },
        selected_model: l06BrowserFailModel,
        standby_models: []
      },
      {
        ...buildSampleDag().nodes[0],
        node_id: "node-l06-tail",
        role: { ...s7Role, role_id: "role-l06-tail", in_degree: 1, out_degree: 0 }
      }
    ]
  });
  await acquireSessionExecutionLock(env, {
    userId: billingUser,
    sessionId: l06Sess,
    runId: l06Run,
    clientOpId: l06Run
  });
  await registerAndFreezeDagRunPlan(env, {
    userId: billingUser,
    sessionId: l06Sess,
    runId: l06Run,
    clientOpId: l06Run,
    requestDigest: l06Run,
    planHash: await computePlanHash(l06Dag),
    dag: l06Dag,
    originalEnvelope: buildEnvelope(l06Sess, billingUser, "l06"),
    resolvedEnvelope: buildEnvelope(l06Sess, billingUser, "l06"),
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const l06Stream = await executeDAGStream(
    env,
    l06Dag,
    buildEnvelope(l06Sess, billingUser, "l06"),
    {
      userId: billingUser,
      sessionId: l06Sess,
      runId: l06Run,
      clientCapabilities: { webgpu_handover_v3: false },
      onFinishWithoutCommit: async (info) => {
        await finishRunWithoutCommit(env, {
          userId: billingUser,
          sessionId: l06Sess,
          runId: l06Run,
          outcome: info.outcome,
          failureStatus: info.failureStatus,
          failureCode: info.failureCode,
          failureMessage: info.failureMessage
        });
      }
    }
  );
  const l06Sse = await new Response(l06Stream).text();
  assert.ok(
    l06Sse.includes("event: error"),
    `L-06: Must preserve event: error on !supportsHandover failure (got: ${l06Sse})`
  );
  assert.equal(
    db
      .prepare("SELECT active_run_id FROM chat_session_states WHERE user_id=? AND session_id=?")
      .get(billingUser, l06Sess)?.active_run_id,
    null,
    "L-06: onFinishWithoutCommit must release session execution lock on !supportsHandover"
  );

  // N-03: Parallel batch nodes calling reserveAdditional concurrently must ALL be awaited on cancel()
  const n03Sess = "sess_sqlite_n03_parallel";
  const n03Run = "run_sqlite_n03_parallel";
  const n03CreditsBefore = balance();
  assert.equal(
    await reservePhaseCredits(env, billingUser, n03Run, "initial_stream", "initial", 2),
    "reserved"
  );
  const n03Dag = buildSampleDag({
    nodes: [
      {
        ...buildSampleDag().nodes[0],
        node_id: "n03_p1",
        parallel_group: "pg_n03",
        role: { ...s7Role, role_id: "role-n03-1", out_degree: 1 },
        selected_model: s7PrimaryFailModel,
        standby_models: [s7StandbyModel]
      },
      {
        ...buildSampleDag().nodes[0],
        node_id: "n03_p2",
        parallel_group: "pg_n03",
        role: { ...s7Role, role_id: "role-n03-2", out_degree: 1 },
        selected_model: { ...s7PrimaryFailModel, model_id: "m_n03_primary_2" },
        standby_models: [{ ...s7StandbyModel, model_id: "m_n03_standby_2" }]
      },
      {
        ...buildSampleDag().nodes[0],
        node_id: "n03_tail",
        role: { ...s7Role, role_id: "role-n03-tail", in_degree: 1, out_degree: 0 }
      }
    ]
  });
  let n03ReserveCount = 0;
  const n03Env = {
    ...env,
    DB: createRealSqliteD1(db, async (sql) => {
      if (sql.includes("INTO phase_reservations")) {
        n03ReserveCount++;
        // First parallel branch sleeps longer (55ms) than the second (5ms) so second would overwrite a scalar promise
        await new Promise((r) => setTimeout(r, n03ReserveCount === 1 ? 55 : 5));
      }
    })
  };
  const origFetchN03 = globalThis.fetch;
  try {
    globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
      const u =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as any).url;
      if (u.includes("fail-primary.example.test")) return new Response("fail", { status: 500 });
      if (u.includes("standby-ok.example.test")) {
        await new Promise((r) => setTimeout(r, 80));
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return origFetchN03(input);
    };
    const n03Stream = await executeDAGStream(
      n03Env,
      n03Dag,
      buildEnvelope(n03Sess, billingUser, "n03"),
      {
        userId: billingUser,
        sessionId: n03Sess,
        runId: n03Run,
        billingRunId: n03Run,
        preDeductedCredits: 2,
        hasPreDeducted: true,
        allowStandbyFailover: true,
        clientCapabilities: { webgpu_handover_v3: false },
        onSettlePhaseBilling: async ({ phase, actualCost, reservedCredits }) =>
          settleOrQueueBillingPhase(env, {
            userId: billingUser,
            runId: n03Run,
            phase,
            reservedCredits,
            actualCost
          })
      }
    );
    const n03Reader = n03Stream.getReader();
    const n03Deadline = Date.now() + 1000;
    while (n03ReserveCount < 2 && Date.now() < n03Deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(n03ReserveCount, 2, "N-03: Both parallel nodes must trigger reserveAdditional");
    // Cancel immediately while first reserveAdditional (55ms) is still in-flight!
    await n03Reader.cancel();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS cnt FROM pending_billing_settlements WHERE run_id=?")
        .get(n03Run)?.cnt,
      0,
      "N-03: cancel() awaiting Set of in-flight reserves must settle cleanly without reservation_mismatch"
    );
    assert.equal(
      balance(),
      n03CreditsBefore,
      "N-03: Both additional reserves + initial credits must refund cleanly"
    );
  } finally {
    globalThis.fetch = origFetchN03;
  }

  console.log(
    "  ✓ Follow-up SQLite Closure Regressions (#7, #9, #12, #14, #15, #17, L-06, N-03, N-05): PASSED"
  );
  await verifyUploadModalities(db, env);
  await verifyConcurrentProfileRename(db, env);
  await verifyWave1ClosureRegressions(db, env, r2);
  await verifyWave2SecurityAndCronRegressions(db, env, r2);
  await verifyWave3RuntimeAndFailoverRegressions(db, env, r2);
  await verifyFinalTargetedClosureRegressions(db, env, r2);
  await verifyBatch3RuntimeClosureRegressions(db, env, r2);
  console.log("\n==================================================");
  console.log("   🎉 REAL SQLITE STATE CLOSURE SUITE PASSED!     ");
  console.log("==================================================");
}

async function verifyWave1ClosureRegressions(
  db: DatabaseSync,
  env: Env,
  r2: { objects: Map<string, any> }
) {
  const w1User = "usr_wave1_closure";
  const w1ZeroUser = "usr_wave1_zero";
  db.prepare(
    "INSERT OR REPLACE INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 50, 1)"
  ).run(w1User, "wave1@example.com", "wave1user");
  db.prepare(
    "INSERT OR REPLACE INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 0, 1)"
  ).run(w1ZeroUser, "wave1zero@example.com", "wave1zerouser");
  const w1Token = await signJWT(
    { userId: w1User, email: "wave1@example.com", username: "wave1user", tokenVersion: 1 },
    env.JWT_SECRET,
    3600
  );
  const w1ZeroToken = await signJWT(
    {
      userId: w1ZeroUser,
      email: "wave1zero@example.com",
      username: "wave1zerouser",
      tokenVersion: 1
    },
    env.JWT_SECRET,
    3600
  );
  const getCredits = (uid: string) =>
    Number((db.prepare("SELECT credits FROM users WHERE user_id = ?").get(uid) as any)?.credits);

  // 1. Billing idempotency retained across session deletion + bidirectional reservation trigger + busy delete block
  const sessBill = "sess_w1_billing";
  const runBill = "run_w1_bill_1";
  const billDag = buildSampleDag();
  const billEnv = buildEnvelope(sessBill, w1User, "Billing test");
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: sessBill,
    runId: runBill,
    clientOpId: "op_w1_bill_1"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: runBill,
    userId: w1User,
    sessionId: sessBill,
    clientOpId: "op_w1_bill_1",
    requestDigest: "dig_w1_bill_1",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: billEnv,
    resolvedEnvelope: billEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(
    await reservePhaseCredits(env, w1User, runBill, "initial_stream", "initial", 4),
    "reserved"
  );
  db.prepare(
    "UPDATE chat_session_states SET lock_expires_at = datetime('now', '-5 minutes') WHERE user_id = ? AND session_id = ?"
  ).run(w1User, sessBill);
  const blockedDel = await tombstoneAndPurgeSession(env, w1User, sessBill);
  assert.equal(blockedDel.deleted, false);
  assert.equal(blockedDel.busy, true);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS cnt FROM dag_run_plans WHERE run_id = ?").get(runBill)?.cnt,
    1,
    "Unsettled reservation must prevent dag_run_plans deletion"
  );
  assert.equal(
    await settleRunBillingPhase(env, {
      userId: w1User,
      runId: runBill,
      phase: "initial_stream",
      actualCost: 0,
      reservedCredits: 0,
      templateNameZh: "测试"
    }),
    false,
    "Reverse reservation mismatch (real=4, claimed=0) must be rejected"
  );
  assert.equal(
    await settleRunBillingPhase(env, {
      userId: w1User,
      runId: runBill,
      phase: "initial_stream",
      actualCost: 1,
      reservedCredits: 4,
      templateNameZh: "测试"
    }),
    true
  );
  const creditsAfterSettle = getCredits(w1User);
  const allowedDel = await tombstoneAndPurgeSession(env, w1User, sessBill);
  assert.equal(allowedDel.deleted, true);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS cnt FROM run_billing_settlements WHERE run_id = ?").get(runBill)
      ?.cnt,
    1,
    "run_billing_settlements must survive session deletion"
  );
  await settleRunBillingPhase(env, {
    userId: w1User,
    runId: runBill,
    phase: "initial_stream",
    actualCost: 1,
    reservedCredits: 4,
    templateNameZh: "测试"
  });
  assert.equal(getCredits(w1User), creditsAfterSettle, "Late replay must never double-refund");
  assert.equal(
    await settleRunBillingPhase(env, {
      userId: w1User,
      runId: "run_w1_empty_res",
      phase: "initial_stream",
      actualCost: 0,
      reservedCredits: 2,
      templateNameZh: "测试"
    }),
    false,
    "Empty reservation with claimed reserved_credits>0 must be rejected"
  );
  assert.equal(
    await settleRunBillingPhase(env, {
      userId: w1User,
      runId: "run_w1_zero_res",
      phase: "initial_stream",
      actualCost: 0,
      reservedCredits: 0,
      templateNameZh: "测试"
    }),
    true
  );

  // 2. Oversized (>16KB) document staging: CAS failure, same-run retry, different-params & cross-run replay, committed conflict, concurrent delete
  const docSess = "sess_w1_doc_staging";
  const docRun1 = "run_w1_doc_1";
  const bigBody1 = "DOC1_" + "A".repeat(19 * 1024);
  const bigBody2 = "DOC2_" + "B".repeat(19 * 1024);
  const docAssetId = "doc_w1_asset_1";
  const docEnv1 = buildEnvelope(docSess, w1User, "Analyze doc 1", {
    assets_manifest: [
      {
        asset_id: docAssetId,
        filename: "report.pdf",
        modality: "text_doc",
        mime_type: "application/pdf",
        file_size: bigBody1.length,
        in_memory_text: bigBody1,
        source_digest: "dig_doc1",
        consumed: false,
        is_new: true
      }
    ]
  });
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: docSess,
    runId: docRun1,
    clientOpId: "op_w1_doc_1"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: docRun1,
    userId: w1User,
    sessionId: docSess,
    clientOpId: "op_w1_doc_1",
    requestDigest: "dig_op_doc1",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: docEnv1,
    resolvedEnvelope: docEnv1,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const failBatchEnv: Env = {
    ...env,
    DB: {
      prepare(sql: string) {
        const stmt: any = env.DB.prepare(sql);
        stmt._isWrite = !/^\s*SELECT\b/i.test(sql);
        return stmt;
      },
      batch: async (stmts: any[]) => {
        if (stmts.some((s) => s?._isWrite)) {
          throw new Error("Simulated D1 CAS batch outage");
        }
        return env.DB.batch(stmts);
      }
    } as unknown as D1Database
  };
  const failedFirst = await commitAuthoritativeSessionTurn(failBatchEnv, {
    userId: w1User,
    sessionId: docSess,
    runId: docRun1,
    envelope: docEnv1,
    dag: billDag,
    finalOutput: "Doc 1 summary",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud"
  });
  assert.equal(failedFirst.ok, false);
  assert.equal(failedFirst.retryable, true);
  const stagedRow = db
    .prepare(
      "SELECT origin, filename, introduced_round, status, text_r2_key, source_digest FROM session_assets WHERE user_id = ? AND asset_id = ?"
    )
    .get(w1User, docAssetId) as any;
  assert.equal(stagedRow.origin, "upload");
  assert.equal(stagedRow.filename, "report.pdf");
  assert.equal(stagedRow.introduced_round, 1);
  assert.equal(stagedRow.status, "STAGING");
  assert.ok(stagedRow.text_r2_key.includes(docRun1), "R2 key must include full runId");

  const r2ObjectsBeforeCrossRun = r2.objects.size;
  let crossRunErr: any = null;
  try {
    await stageOversizedUploadedDocumentText(env, {
      userId: w1User,
      sessionId: docSess,
      assetId: docAssetId,
      filename: "report.pdf",
      mimeType: "application/pdf",
      textR2Key: `tmp/${w1User}/docs/${docSess}/${docAssetId}_run_w1_doc_other_${stagedRow.source_digest}.txt`,
      sourceDigest: stagedRow.source_digest,
      fileSize: bigBody1.length,
      introducedRound: 1
    });
  } catch (e) {
    crossRunErr = e;
  }
  assert.ok(crossRunErr, "Different run with same asset_id & digest must be rejected");
  assert.equal(r2.objects.size, r2ObjectsBeforeCrossRun);

  let diffParamErr: any = null;
  try {
    await stageOversizedUploadedDocumentText(env, {
      userId: w1User,
      sessionId: docSess,
      assetId: docAssetId,
      filename: "evil.pdf",
      mimeType: "application/pdf",
      textR2Key: stagedRow.text_r2_key,
      sourceDigest: "different_digest_hex",
      fileSize: bigBody2.length,
      introducedRound: 1
    });
  } catch (e) {
    diffParamErr = e;
  }
  assert.ok(diffParamErr, "Different-params replay must be rejected");

  assert.equal(await markSessionAwaitingCommit(env, w1User, docSess, docRun1), true);
  await saveCloudTailResult(env, {
    userId: w1User,
    sessionId: docSess,
    runId: docRun1,
    finalOutput: "Doc 1 summary",
    generatedMedia: [],
    perceptualCacheUpdates: []
  });
  const retryDocRes = await handleCommitRetrySessionTurn(
    new Request(`https://nanomesh.local/api/session/${docSess}/commit-retry`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://nanomesh.local",
        Cookie: `session=${w1Token}`
      },
      body: JSON.stringify({ run_id: docRun1 })
    }),
    env,
    docSess
  );
  assert.equal(retryDocRes.status, 200, "Same-run >16KB doc /commit-retry must succeed");
  const committedDocRow = db
    .prepare(
      "SELECT origin, filename, introduced_round, status FROM session_assets WHERE user_id = ? AND asset_id = ?"
    )
    .get(w1User, docAssetId) as any;
  assert.equal(committedDocRow.origin, "upload");
  assert.equal(committedDocRow.filename, "report.pdf");
  assert.equal(committedDocRow.introduced_round, 1);
  assert.equal(committedDocRow.status, "COMMITTED");

  const docRunConflict = "run_w1_doc_conflict";
  const docEnvConflict = buildEnvelope(docSess, w1User, "Overwrite attempt", {
    round_index: 2,
    assets_manifest: [
      {
        asset_id: docAssetId,
        filename: "tampered.pdf",
        modality: "text_doc",
        mime_type: "application/pdf",
        file_size: bigBody2.length,
        in_memory_text: bigBody2,
        source_digest: "dig_tampered",
        consumed: false,
        is_new: true
      }
    ]
  });
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: docSess,
    runId: docRunConflict,
    clientOpId: "op_w1_doc_conflict"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: docRunConflict,
    userId: w1User,
    sessionId: docSess,
    clientOpId: "op_w1_doc_conflict",
    requestDigest: "dig_op_conflict",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: docEnvConflict,
    resolvedEnvelope: docEnvConflict,
    isReRun: false,
    expectedParentCommitId: docRun1,
    expectedBaseRevision: null
  });
  const r2SizeBeforeConflict = r2.objects.size;
  const conflictCommit = await commitAuthoritativeSessionTurn(env, {
    userId: w1User,
    sessionId: docSess,
    runId: docRunConflict,
    envelope: docEnvConflict,
    dag: billDag,
    finalOutput: "Should not commit",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    expectedParentCommitId: docRun1
  });
  assert.equal(conflictCommit.ok, false);
  assert.equal(conflictCommit.retryable, false);
  assert.equal(
    r2.objects.size,
    r2SizeBeforeConflict,
    "Conflicting commit must write ZERO R2 objects"
  );
  await finishRunWithoutCommit(env, {
    userId: w1User,
    sessionId: docSess,
    runId: docRunConflict,
    outcome: "ABORTED"
  });

  const delDocSess = "sess_w1_del_doc";
  await ensureActiveSessionState(env, w1User, delDocSess);
  await tombstoneAndPurgeSession(env, w1User, delDocSess);
  let delStageErr: any = null;
  try {
    await stageOversizedUploadedDocumentText(env, {
      userId: w1User,
      sessionId: delDocSess,
      assetId: "doc_w1_after_del",
      filename: "gone.txt",
      mimeType: "text/plain",
      textR2Key: `tmp/${w1User}/docs/${delDocSess}/doc_w1_after_del_r1_d1.txt`,
      sourceDigest: "d1",
      fileSize: 20000,
      introducedRound: 1
    });
  } catch (e) {
    delStageErr = e;
  }
  assert.equal(delStageErr?.name, "SessionDeletedError");

  // 3. Empty text_doc rejected at /api/chat with 400 + legacy NULL/NULL text_doc gracefully skipped in hydration
  const emptyDocRes = await handleChat(
    new Request("https://nanomesh.local/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://nanomesh.local",
        Cookie: `session=${w1Token}`
      },
      body: JSON.stringify({
        envelope: buildEnvelope("sess_w1_empty_doc", w1User, "Read docx", {
          assets_manifest: [
            {
              asset_id: "docx_no_body",
              filename: "slides.pptx",
              modality: "text_doc",
              mime_type:
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
              file_size: 1024,
              in_memory_text: null as unknown as string,
              source_digest: "pptx_dig",
              consumed: false,
              is_new: true
            }
          ]
        })
      })
    }),
    env
  );
  assert.equal(emptyDocRes.status, 400);
  assert.equal(((await emptyDocRes.json()) as any).error, "invalid_document_payload");

  db.prepare(
    `INSERT INTO session_assets
     (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, source_digest, origin, introduced_round, status, summary_snippet, in_memory_text, text_r2_key)
     VALUES ('legacy_null_doc', ?, ?, 'main', ?, 'old.docx', 'text_doc', 'application/octet-stream', 100, '', 'old_dig', 'upload', 1, 'COMMITTED', '', NULL, NULL)`
  ).run(docSess, w1User, docRun1);
  await hydrateDocumentTextBodies(env, w1User, docSess, [
    {
      asset_id: "legacy_null_doc",
      filename: "old.docx",
      modality: "text_doc",
      mime_type: "application/octet-stream",
      file_size: 100,
      source_digest: "old_dig",
      consumed: false
    }
  ]);

  // 4. Handshake bounded exclusive claim + zero-bypass reserve_phase + zero-amount continuation trigger + expired claimer blocked
  const hsSess = "sess_w1_hs";
  const hsRun = "run_w1_hs";
  const hsId = "hs_w1_strict_1";
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: hsSess,
    runId: hsRun,
    clientOpId: "op_w1_hs"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: hsRun,
    userId: w1User,
    sessionId: hsSess,
    clientOpId: "op_w1_hs",
    requestDigest: "dig_w1_hs",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: buildEnvelope(hsSess, w1User, "HS test"),
    resolvedEnvelope: buildEnvelope(hsSess, w1User, "HS test"),
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  db.prepare(
    "INSERT INTO dag_handshakes (handshake_id, user_id, session_id, template_id, next_step, status, expires_at) VALUES (?, ?, ?, ?, 1, 'ISSUED', datetime('now', '+5 minutes'))"
  ).run(hsId, w1User, hsSess, billDag.template.template_id);
  assert.equal(
    await reservePhaseCredits(
      env,
      w1User,
      hsRun,
      "resume_" + hsId,
      "resume",
      0,
      hsId,
      undefined,
      hsSess
    ),
    "conflict",
    "Continuation reserve without claim_token must be rejected"
  );
  const claim1 = await claimContinuationHandshake(env, {
    userId: w1User,
    sessionId: hsSess,
    handshakeId: hsId
  });
  assert.equal(claim1.ok, true);
  if (claim1.ok) {
    const claimConcurrent = await claimContinuationHandshake(env, {
      userId: w1User,
      sessionId: hsSess,
      handshakeId: hsId
    });
    assert.equal(claimConcurrent.ok, false);
    if (!claimConcurrent.ok) assert.equal(claimConcurrent.reason, "in_progress");

    assert.equal(
      await releaseContinuationHandshakeClaim(env, {
        userId: w1User,
        handshakeId: hsId,
        claimToken: "wrong-token"
      }),
      false
    );
    assert.equal(
      await reservePhaseCredits(
        env,
        w1User,
        hsRun,
        "resume_" + hsId,
        "resume",
        0,
        hsId,
        undefined,
        hsSess,
        "wrong-token"
      ),
      "conflict"
    );
    db.prepare(
      "UPDATE dag_handshakes SET claim_expires_at = datetime('now', '-5 seconds') WHERE handshake_id = ?"
    ).run(hsId);
    assert.equal(
      await abortClaimedContinuationHandshake(env, {
        userId: w1User,
        sessionId: hsSess,
        runId: hsRun,
        handshakeId: hsId,
        claimToken: claim1.claimToken,
        outcome: "ABORTED",
        failureStatus: 403,
        failureCode: "security_policy_violation",
        failureMessage: "stale abort"
      }),
      false,
      "Expired claimer must not abort handshake or run"
    );
    const claim2 = await claimContinuationHandshake(env, {
      userId: w1User,
      sessionId: hsSess,
      handshakeId: hsId
    });
    assert.equal(claim2.ok, true);
    if (claim2.ok) {
      assert.equal(
        await reservePhaseCredits(
          env,
          w1User,
          hsRun,
          "resume_" + hsId,
          "resume",
          0,
          hsId,
          undefined,
          hsSess,
          claim2.claimToken
        ),
        "reserved"
      );
      assert.equal(
        db.prepare("SELECT status FROM dag_handshakes WHERE handshake_id = ?").get(hsId)?.status,
        "CONSUMED"
      );
    }
  }
  await finishRunWithoutCommit(env, {
    userId: w1User,
    sessionId: hsSess,
    runId: hsRun,
    outcome: "ABORTED"
  });

  // 5. Session lock validity fence & same-session COMMITTED asset_id collision re-minting
  const lockSess = "sess_w1_lock_fence";
  const lockRun1 = "run_w1_lock_1";
  const lockEnv1 = buildEnvelope(lockSess, w1User, "Lock test");
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: lockSess,
    runId: lockRun1,
    clientOpId: "op_w1_lock_1"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: lockRun1,
    userId: w1User,
    sessionId: lockSess,
    clientOpId: "op_w1_lock_1",
    requestDigest: "dig_w1_lock_1",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: lockEnv1,
    resolvedEnvelope: lockEnv1,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const busyLock = await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: lockSess,
    runId: "run_w1_intruder",
    clientOpId: "op_w1_intruder"
  });
  assert.equal(busyLock.ok, false);
  assert.equal(
    db.prepare("SELECT commit_state FROM dag_run_plans WHERE run_id = ?").get(lockRun1)
      ?.commit_state,
    "PENDING"
  );
  db.prepare(
    "UPDATE chat_session_states SET lock_expires_at = datetime('now', '-5 seconds') WHERE user_id = ? AND session_id = ?"
  ).run(w1User, lockSess);
  assert.equal(await markSessionAwaitingCommit(env, w1User, lockSess, lockRun1), false);
  const expiredCommit = await commitAuthoritativeSessionTurn(env, {
    userId: w1User,
    sessionId: lockSess,
    runId: lockRun1,
    envelope: lockEnv1,
    dag: billDag,
    finalOutput: "Expired exec output",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud"
  });
  assert.equal(expiredCommit.ok, false, "Expired EXECUTING lease must not commit");
  const remintManifest = [
    {
      asset_id: docAssetId,
      filename: "new_note.txt",
      modality: "text_doc" as const,
      mime_type: "text/plain",
      file_size: 20,
      in_memory_text: "fresh note content",
      source_digest: "fresh_dig",
      consumed: false,
      is_new: true
    }
  ];
  const claimRes = await claimSessionUploads(env, w1User, docSess, remintManifest, 2);
  assert.equal(claimRes.ok, true);
  assert.notEqual(
    remintManifest[0].asset_id,
    docAssetId,
    "Same-session COMMITTED asset_id collision must mint a new UUID"
  );
  await finishRunWithoutCommit(env, {
    userId: w1User,
    sessionId: lockSess,
    runId: lockRun1,
    outcome: "ABORTED"
  });

  // 6. Rerun generated media 3-layer semantics + .bin STAGING promotion to .wav + zero-credit signed browser upload
  const rerunSess = "sess_w1_rerun_media";
  const rerunBaseId = "run_w1_rerun_base";
  const rerunRev2Id = "run_w1_rerun_rev2";
  const mediaV1: MediaArtifact = {
    asset_id: "gen_audio_v1",
    modality: "audio",
    mime_type: "audio/wav",
    file_size: 64,
    r2_key: `tmp/${w1User}/${rerunSess}/gen_audio_v1.wav`,
    source_digest: "dig_audio_v1"
  };
  const mediaV2: MediaArtifact = {
    asset_id: "gen_img_v2",
    modality: "image",
    mime_type: "image/png",
    file_size: 68,
    r2_key: `tmp/${w1User}/${rerunSess}/gen_img_v2.png`,
    source_digest: "dig_img_v2"
  };
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: rerunSess,
    runId: rerunBaseId,
    clientOpId: "op_rr_1"
  });
  db.prepare(
    `INSERT INTO session_assets
     (asset_id, session_id, user_id, filename, modality, mime_type, file_size, r2_key, origin, introduced_round, status, summary_snippet)
     VALUES (?, ?, ?, ?, 'audio', 'audio/wav', 64, ?, 'generated', 0, 'STAGING', '')`
  ).run(mediaV1.asset_id, rerunSess, w1User, `${mediaV1.asset_id}.bin`, mediaV1.r2_key);
  await registerAndFreezeDagRunPlan(env, {
    runId: rerunBaseId,
    userId: w1User,
    sessionId: rerunSess,
    clientOpId: "op_rr_1",
    requestDigest: "dig_rr_1",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: buildEnvelope(rerunSess, w1User, "Gen media"),
    resolvedEnvelope: buildEnvelope(rerunSess, w1User, "Gen media"),
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const baseMediaCommit = await commitAuthoritativeSessionTurn(env, {
    userId: w1User,
    sessionId: rerunSess,
    runId: rerunBaseId,
    envelope: buildEnvelope(rerunSess, w1User, "Gen media"),
    dag: billDag,
    finalOutput: "Rev 1 audio",
    generatedMedia: [mediaV1],
    perceptualCacheUpdates: [],
    authMode: "cloud"
  });
  assert.equal(baseMediaCommit.ok, true);
  assert.equal(
    (
      db
        .prepare("SELECT filename FROM session_assets WHERE user_id = ? AND asset_id = ?")
        .get(w1User, mediaV1.asset_id) as any
    )?.filename,
    `${mediaV1.asset_id}.wav`,
    "Promoting .bin STAGING audio asset must update filename to .wav"
  );
  await acquireSessionExecutionLock(env, {
    userId: w1User,
    sessionId: rerunSess,
    runId: rerunRev2Id,
    clientOpId: "op_rr_2"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: rerunRev2Id,
    userId: w1User,
    sessionId: rerunSess,
    clientOpId: "op_rr_2",
    requestDigest: "dig_rr_2",
    planHash: await computePlanHash(billDag),
    dag: billDag,
    originalEnvelope: buildEnvelope(rerunSess, w1User, "Gen media"),
    resolvedEnvelope: buildEnvelope(rerunSess, w1User, "Gen media"),
    isReRun: true,
    baseCommitId: rerunBaseId,
    expectedParentCommitId: null,
    expectedBaseRevision: 1
  });
  const rev2MediaCommit = await commitAuthoritativeSessionTurn(env, {
    userId: w1User,
    sessionId: rerunSess,
    runId: rerunRev2Id,
    envelope: buildEnvelope(rerunSess, w1User, "Gen media"),
    dag: billDag,
    finalOutput: "Rev 2 image",
    generatedMedia: [mediaV2],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: true,
    baseCommitId: rerunBaseId,
    expectedBaseRevision: 1
  });
  assert.equal(rev2MediaCommit.ok, true);
  const rerunSnap = await loadAuthoritativeSessionState(env, w1User, rerunSess);
  assert.deepEqual(
    rerunSnap.commits[rerunBaseId].generated_asset_ids,
    [mediaV2.asset_id],
    "Commit generated_asset_ids must reflect current revision"
  );
  assert.ok(
    rerunSnap.branches.main.lineage_asset_ids.includes(mediaV1.asset_id) &&
      rerunSnap.branches.main.lineage_asset_ids.includes(mediaV2.asset_id),
    "Branch lineage_asset_ids must retain union across revisions"
  );
  const run1Result = (await (
    await handleGetSessionRunResult(
      new Request(
        `https://nanomesh.local/api/session/${rerunSess}/run-result?runId=${rerunBaseId}`,
        { headers: { Cookie: `session=${w1Token}` } }
      ),
      env,
      rerunSess
    )
  ).json()) as any;
  const run2Result = (await (
    await handleGetSessionRunResult(
      new Request(
        `https://nanomesh.local/api/session/${rerunSess}/run-result?runId=${rerunRev2Id}`,
        { headers: { Cookie: `session=${w1Token}` } }
      ),
      env,
      rerunSess
    )
  ).json()) as any;
  assert.deepEqual(
    run1Result.generated_media.map((m: any) => m.asset_id),
    [mediaV1.asset_id]
  );
  assert.deepEqual(
    run2Result.generated_media.map((m: any) => m.asset_id),
    [mediaV2.asset_id]
  );

  // Zero-credit browser image upload authorized strictly by client_commit_token / continuation_token
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const zeroImgDag: InstantiatedDAG = {
    ...billDag,
    nodes: [
      {
        ...billDag.nodes[0],
        role: { ...billDag.nodes[0].role, out_modalities: ["image"] },
        selected_model: { ...billDag.nodes[0].selected_model, inference_target: "browser" }
      }
    ]
  };
  const zeroSess = "sess_w1_zero_img";
  const zeroRun = "run_w1_zero_img";
  await acquireSessionExecutionLock(env, {
    userId: w1ZeroUser,
    sessionId: zeroSess,
    runId: zeroRun,
    clientOpId: "op_zero_img"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: zeroRun,
    userId: w1ZeroUser,
    sessionId: zeroSess,
    clientOpId: "op_zero_img",
    requestDigest: "dig_zero_img",
    planHash: await computePlanHash(zeroImgDag),
    dag: zeroImgDag,
    originalEnvelope: buildEnvelope(zeroSess, w1ZeroUser, "Draw a cat"),
    resolvedEnvelope: buildEnvelope(zeroSess, w1ZeroUser, "Draw a cat"),
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const zeroTailToken = await acquireBrowserTailCredential(env, w1ZeroUser, zeroSess, zeroRun);
  const uploadZero = async (
    fields: Record<string, string>,
    bytes = pngBytes,
    mime = "image/png"
  ) => {
    const fd = new FormData();
    fd.append("file", new File([bytes], "result.png", { type: mime }));
    fd.append("modality", "image");
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return worker.fetch(
      new Request("https://nanomesh.local/api/upload/file", {
        method: "POST",
        headers: { Cookie: `session=${w1ZeroToken}`, Origin: "https://nanomesh.local" },
        body: fd
      }),
      env,
      {} as ExecutionContext
    );
  };
  assert.equal(
    (await uploadZero({})).status,
    403,
    "Zero-credit upload without credential must 403"
  );
  assert.equal(
    (await uploadZero({ run_id: zeroRun, client_commit_token: "forged-token" })).status,
    403,
    "Zero-credit upload with forged token must 403"
  );
  assert.equal(
    (
      await uploadZero(
        { run_id: zeroRun, client_commit_token: zeroTailToken },
        new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
      )
    ).status,
    403,
    "Zero-credit upload with invalid PNG magic bytes must 403"
  );
  assert.equal(
    (await uploadZero({ run_id: zeroRun, client_commit_token: zeroTailToken })).status,
    200,
    "Zero-credit browser tail PNG upload with valid credential must succeed"
  );
  await finishRunWithoutCommit(env, {
    userId: w1ZeroUser,
    sessionId: zeroSess,
    runId: zeroRun,
    outcome: "ABORTED"
  });

  // 7. Atomic single-batch overage ledger math + presign 413 + unauthenticated redeem zero DB writes
  const ovUser = "usr_w1_overage";
  db.prepare(
    "INSERT OR REPLACE INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 2, 1)"
  ).run(ovUser, "overage@example.com", "overageuser");
  const ovRun = "run_w1_overage_1";
  assert.equal(
    await reservePhaseCredits(env, ovUser, ovRun, "initial_stream", "initial", 1),
    "reserved"
  );
  assert.equal(
    await settleRunBillingPhase(env, {
      userId: ovUser,
      runId: ovRun,
      phase: "initial_stream",
      actualCost: 5,
      reservedCredits: 1,
      templateNameZh: "超额测试"
    }),
    true
  );
  assert.equal(getCredits(ovUser), 0);
  const ovLedger = db
    .prepare(
      "SELECT amount, balance, related_id FROM credit_ledger WHERE user_id = ? AND related_id = ?"
    )
    .get(ovUser, ovRun) as any;
  assert.equal(
    ovLedger.amount,
    -2,
    "Ledger must record actual charged delta -(R + min(actual-R, B))"
  );
  assert.equal(ovLedger.balance, 0);
  assert.equal(ovLedger.related_id, ovRun);

  const bigPresignRes = await worker.fetch(
    new Request("https://nanomesh.local/api/upload/presign", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://nanomesh.local",
        Cookie: `session=${w1Token}`
      },
      body: JSON.stringify({ file_name: "a.png", file_size: 100, pad: "x".repeat(20 * 1024) })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(bigPresignRes.status, 413);

  let unauthRedeemWrites = 0;
  const spyDb = createRealSqliteD1(db, async (sql) => {
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) unauthRedeemWrites++;
  });
  const unauthRedeemRes = await worker.fetch(
    new Request("https://nanomesh.local/api/billing/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "TEST-CODE" })
    }),
    { ...env, DB: spyDb },
    {} as ExecutionContext
  );
  assert.equal(unauthRedeemRes.status, 401);
  assert.equal(unauthRedeemWrites, 0, "Unauthenticated redeem must perform zero D1 writes");

  console.log(
    "  ✓ Wave 1 Closure Regressions (Billing, Doc Staging, Handshake Claim, Lock, Rerun/0-Credit, Overage): PASSED"
  );
}

async function verifyWave2SecurityAndCronRegressions(
  db: DatabaseSync,
  env: Env,
  r2: { objects: Map<string, any> }
) {
  const w2User = "usr_wave2_sec";
  const w2PwdHash = await hashPasswordPBKDF2("Wave2StrongPass1!");
  db.prepare(
    "INSERT OR REPLACE INTO users (user_id, email, username, password_hash, credits, token_version) VALUES (?, ?, ?, ?, 100, 1)"
  ).run(w2User, "wave2.user@gmail.com", "wave2user", w2PwdHash);
  const w2Token = await signJWT({ userId: w2User, tokenVersion: 1 }, env.JWT_SECRET, 3600);
  const w2Env: Env = { ...env, ADMIN_PASSWORD: "Wave2AdminSecret!2026" };

  // 1. CSRF & Content-Type enforcement (including Cookie + Authorization non-bypass)
  const originNullRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Cookie: `session=${w2Token}`,
        Origin: "null",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "csrfnull" })
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(
    originNullRes.status,
    403,
    "Origin: null with session cookie must be rejected with 403"
  );

  const crossOriginRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Cookie: `session=${w2Token}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "csrfevil" })
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(crossOriginRes.status, 403, "Cross-origin Origin header must be rejected with 403");

  const conflictFetchSiteRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Cookie: `session=${w2Token}`,
        Origin: "https://nanomesh.local",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "csrfconflict" })
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(
    conflictFetchSiteRes.status,
    403,
    "Conflicting same-origin Origin + cross-site Sec-Fetch-Site must be rejected with 403"
  );

  // Authorization header MUST NOT bypass Cookie CSRF check
  const cookiePlusBearerCsrf = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Cookie: `session=${w2Token}`,
        Authorization: `Bearer ${w2Token}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "csrfbypass" })
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(
    cookiePlusBearerCsrf.status,
    403,
    "Authorization header MUST NOT bypass Cookie CSRF validation when session cookie is present"
  );

  // Admin cookie + Authorization header + cross-origin must STILL be rejected with 403
  const adminLoginRes = await worker.fetch(
    new Request("https://nanomesh.local/api/admin/login", {
      method: "POST",
      headers: {
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ password: "Wave2AdminSecret!2026" })
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(adminLoginRes.status, 200);
  const adminSetCookie = adminLoginRes.headers.get("Set-Cookie") || "";
  assert.ok(
    adminSetCookie.includes("SameSite=Strict"),
    "admin_session cookie must be issued with SameSite=Strict"
  );
  const adminCookiePair = adminSetCookie.split(";")[0];
  const adminCsrfWithAuthHeader = await worker.fetch(
    new Request("https://nanomesh.local/api/admin/logout", {
      method: "POST",
      headers: {
        Cookie: adminCookiePair,
        Authorization: "Bearer dummy-header",
        Origin: "https://evil.example"
      }
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(
    adminCsrfWithAuthHeader.status,
    403,
    "admin_session Cookie CSRF must NOT be bypassed by Authorization header"
  );

  // Pure Bearer client (no auth cookie) remains compatible
  const pureBearerRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${w2Token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "wave2bearer" })
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(
    pureBearerRes.status,
    200,
    "Pure Bearer client without auth cookies must remain allowed"
  );

  // Bodyless same-origin POST /api/admin/logout allowed (no Content-Type)
  const adminLogoutRes = await worker.fetch(
    new Request("https://nanomesh.local/api/admin/logout", {
      method: "POST",
      headers: {
        Cookie: adminCookiePair,
        Origin: "https://nanomesh.local"
      }
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(adminLogoutRes.status, 200, "Bodyless same-origin admin logout must succeed");

  // Exact JSON Content-Type enforcement (415 on text/plain and application/json-evil)
  for (const badCt of ["text/plain", "application/json-evil"]) {
    const badCtRes = await worker.fetch(
      new Request("https://nanomesh.local/api/user/profile", {
        method: "PUT",
        headers: {
          Cookie: `session=${w2Token}`,
          Origin: "https://nanomesh.local",
          "Content-Type": badCt
        },
        body: JSON.stringify({ username: "badct" })
      }),
      w2Env,
      {} as ExecutionContext
    );
    assert.equal(badCtRes.status, 415, `Content-Type ${badCt} must return 415`);
  }

  // Multipart /api/user/avatar remains compatible (not 415)
  const avatarForm = new FormData();
  avatarForm.append(
    "file",
    new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0])], { type: "image/png" }),
    "av.png"
  );
  const avatarRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/avatar", {
      method: "POST",
      headers: {
        Cookie: `session=${w2Token}`,
        Origin: "https://nanomesh.local"
      },
      body: avatarForm
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(avatarRes.status, 200, "Multipart /api/user/avatar must remain supported");

  // 2. Account deletion re-auth + password rate limit + canonical tombstone
  const missingConfirmRes = await handleDeleteAccount(
    new Request("https://nanomesh.local/api/user/delete", {
      method: "POST",
      headers: { Cookie: `session=${w2Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "Wave2StrongPass1!" })
    }),
    w2Env
  );
  assert.equal(missingConfirmRes.status, 400);

  for (let attempt = 0; attempt < 5; attempt++) {
    const wrongPwdRes = await handleDeleteAccount(
      new Request("https://nanomesh.local/api/user/delete", {
        method: "POST",
        headers: { Cookie: `session=${w2Token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: "DELETE_ACCOUNT", password: "WrongPassword999!" })
      }),
      w2Env
    );
    assert.equal(wrongPwdRes.status, 400, `Wrong password attempt ${attempt + 1} must return 400`);
    assert.equal(((await wrongPwdRes.json()) as any).error, "error.incorrectOldPassword");
  }
  const rateLimitedDelRes = await handleDeleteAccount(
    new Request("https://nanomesh.local/api/user/delete", {
      method: "POST",
      headers: { Cookie: `session=${w2Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE_ACCOUNT", password: "Wave2StrongPass1!" })
    }),
    w2Env
  );
  assert.equal(
    rateLimitedDelRes.status,
    429,
    "6th account delete password attempt within 15m window must trigger 429 rate limit"
  );

  // Clear pwd_change_try_* counter for this user and complete real deletion
  db.prepare("DELETE FROM system_counters WHERE key LIKE ?").run(`pwd_change_try_%_${w2User}`);
  const okDelRes = await handleDeleteAccount(
    new Request("https://nanomesh.local/api/user/delete", {
      method: "POST",
      headers: { Cookie: `session=${w2Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE_ACCOUNT", password: "Wave2StrongPass1!" })
    }),
    w2Env
  );
  assert.equal(okDelRes.status, 200);

  // Canonicalized Gmail +alias/dot re-registration blocked by tombstone (403)
  const aliasEmail = "wave2user+newalias@gmail.com";
  db.prepare(
    "INSERT INTO verification_codes (email, code, expires_at) VALUES (?, '246810', datetime('now', '+10 minutes'))"
  ).run(aliasEmail);
  const origFetchW2 = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const u =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as any).url;
    if (u.includes("turnstile")) {
      return new Response(JSON.stringify({ success: true, hostname: "nanomesh.local" }), {
        status: 200
      });
    }
    return origFetchW2(input);
  };
  try {
    const aliasRegRes = await handleRegister(
      new Request("https://nanomesh.local/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "aliasreborn1",
          email: aliasEmail,
          password: "Password123!",
          code: "246810",
          turnstile_token: "ok"
        })
      }),
      w2Env
    );
    assert.equal(
      aliasRegRes.status,
      403,
      "Re-registering with Gmail dot/plus/googlemail alias after deletion must hit 403 cooldown"
    );

    // Reset-password rejects missing/blank turnstile_token with 400
    const noCaptchaResetRes = await handleResetPassword(
      new Request("https://nanomesh.local/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify({
          email: "someone@gmail.com",
          code: "123456",
          newPassword: "NewPassword123!"
        })
      }),
      w2Env
    );
    assert.equal(noCaptchaResetRes.status, 400);
    assert.equal(((await noCaptchaResetRes.json()) as any).error, "error.invalidCaptcha");

    // Reset-password writes salted email_pwd_rate_* hash (no raw '@' or unsalted SHA-256)
    db.prepare("DELETE FROM system_counters WHERE key LIKE 'email_pwd_rate_%'").run();
    const rateEmail = "Salted.Rate+Test@gmail.com";
    await handleResetPassword(
      new Request("https://nanomesh.local/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.78" },
        body: JSON.stringify({
          email: rateEmail,
          code: "000000",
          newPassword: "NewPassword123!",
          turnstile_token: "ok"
        })
      }),
      w2Env
    );
    const rateRows = db
      .prepare("SELECT key FROM system_counters WHERE key LIKE 'email_pwd_rate_%'")
      .all() as Array<{ key: string }>;
    const unsaltedDigest = Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("saltedrate@gmail.com"))
      )
    )
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 32);
    const expectedSaltedDigest = Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode("saltedrate@gmail.com" + getPersistentSalt(w2Env))
        )
      )
    )
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 32);
    assert.ok(
      rateRows.some((r) => r.key.endsWith(`_${expectedSaltedDigest}`)),
      "email_pwd_rate_* must use persistent-salted canonical email hash"
    );
    assert.equal(
      rateRows.some((r) => r.key.includes("@") || r.key.includes(unsaltedDigest)),
      false,
      "email_pwd_rate_* must never contain raw email or unsalted SHA-256"
    );
  } finally {
    globalThis.fetch = origFetchW2;
  }

  // 3. Active user with email 'deleted_user@gmail.com' is NOT treated as deleted
  const legitDeletedPrefixUser = "usr_deleted_prefix_legit";
  db.prepare(
    "INSERT OR REPLACE INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 10, 1)"
  ).run(legitDeletedPrefixUser, "deleted_user@gmail.com", "deletedprefixok");
  const legitDelToken = await signJWT(
    { userId: legitDeletedPrefixUser, tokenVersion: 1 },
    w2Env.JWT_SECRET,
    3600
  );
  const legitSess = await getSession(
    new Request("https://nanomesh.local/api/auth/me", {
      headers: { Cookie: `session=${legitDelToken}` }
    }),
    w2Env
  );
  assert.equal(
    legitSess?.userId,
    legitDeletedPrefixUser,
    "Legitimate deleted_user@gmail.com account must authenticate normally"
  );
  const activeSqlHit = db
    .prepare(`SELECT user_id FROM users WHERE user_id = ? AND ${ACTIVE_USER_EMAIL_SQL}`)
    .get(legitDeletedPrefixUser) as any;
  assert.equal(activeSqlHit?.user_id, legitDeletedPrefixUser);
  const tombstonedSqlHit = db
    .prepare(`SELECT user_id FROM users WHERE user_id = ? AND ${ACTIVE_USER_EMAIL_SQL}`)
    .get(w2User) as any;
  assert.equal(
    tombstonedSqlHit,
    undefined,
    "Tombstoned deleted_<id> must be excluded by ACTIVE_USER_EMAIL_SQL"
  );

  // 4. Passkey hardening: pre-DB validation, logout clears passkey_challenge, cross-user register rejected
  let passkeyDbQueries = 0;
  const spyPasskeyDb = createRealSqliteD1(db, async (sql) => {
    if (sql.includes("user_passkeys")) passkeyDbQueries++;
  });
  const unauthPasskeyProbe = await worker.fetch(
    new Request("https://nanomesh.local/api/auth/passkey/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.79" },
      body: JSON.stringify({
        id: "any_cred_id",
        response: {
          clientDataJSON: Buffer.from(
            JSON.stringify({
              type: "webauthn.get",
              challenge: "fake",
              origin: "https://nanomesh.local"
            })
          ).toString("base64url"),
          authenticatorData: Buffer.from("a".repeat(37)).toString("base64url"),
          signature: "bad_sig"
        }
      })
    }),
    { ...w2Env, DB: spyPasskeyDb },
    {} as ExecutionContext
  );
  assert.equal(unauthPasskeyProbe.status, 400);
  assert.equal(
    passkeyDbQueries,
    0,
    "Passkey login verify must reject missing/invalid challenge BEFORE querying user_passkeys"
  );

  const logoutRes = await worker.fetch(
    new Request("https://nanomesh.local/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://nanomesh.local" }
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(logoutRes.status, 200);
  const logoutCookies = logoutRes.headers.getSetCookie
    ? logoutRes.headers.getSetCookie().join("\n")
    : logoutRes.headers.get("Set-Cookie") || "";
  assert.ok(
    logoutCookies.includes("passkey_challenge=;") && logoutCookies.includes("Max-Age=0"),
    "Logout must clear passkey_challenge cookie"
  );

  // 5. Cron: 0 3 * * * drains pending_r2_deletions + pending_r2_prefix_purges + old emails_sent_*; */15 makes zero R2 calls
  await env.R2.put("tmp/usr_orphan_w2/a.bin", new Uint8Array([1, 2, 3]));
  await env.R2.put("tmp/usr_orphan_prefix_w2/b.bin", new Uint8Array([4, 5, 6]));
  db.prepare(
    "INSERT OR REPLACE INTO pending_r2_deletions (delete_id, user_id, session_id, r2_key) VALUES (?, ?, ?, ?)"
  ).run("del_w2_1", "usr_orphan_w2", "sess_orphan_w2", "tmp/usr_orphan_w2/a.bin");
  db.prepare(
    "INSERT OR REPLACE INTO pending_r2_prefix_purges (user_id, prefixes_json) VALUES (?, ?)"
  ).run("usr_orphan_prefix_w2", JSON.stringify(["tmp/usr_orphan_prefix_w2/"]));
  const todayStr = new Date().toISOString().slice(0, 10);
  db.prepare("INSERT OR REPLACE INTO system_counters (key, value) VALUES (?, ?)").run(
    "emails_sent_2020-01-01",
    9
  );
  db.prepare("INSERT OR REPLACE INTO system_counters (key, value) VALUES (?, ?)").run(
    `emails_sent_${todayStr}`,
    2
  );
  let r2CallsIn15m = 0;
  const r2Spy15m = new Proxy(env.R2 as any, {
    get(target, prop) {
      if (prop === "list" || prop === "delete" || prop === "get" || prop === "head") {
        return (...args: any[]) => {
          r2CallsIn15m++;
          return target[prop](...args);
        };
      }
      return target[prop];
    }
  });
  await worker.scheduled(
    { cron: "*/15 * * * *" } as ScheduledEvent,
    { ...w2Env, R2: r2Spy15m },
    {} as ExecutionContext
  );
  assert.equal(r2CallsIn15m, 0, "*/15 cron must strictly perform zero R2 calls");

  await worker.scheduled({ cron: "0 3 * * *" } as ScheduledEvent, w2Env, {} as ExecutionContext);
  assert.equal(
    r2.objects.has("tmp/usr_orphan_w2/a.bin"),
    false,
    "0 3 * * * cron must drain pending_r2_deletions"
  );
  assert.equal(
    r2.objects.has("tmp/usr_orphan_prefix_w2/b.bin"),
    false,
    "0 3 * * * cron must drain pending_r2_prefix_purges"
  );
  assert.equal(
    db.prepare("SELECT value FROM system_counters WHERE key = 'emails_sent_2020-01-01'").get(),
    undefined,
    "0 3 * * * cron must prune stale emails_sent_* counters"
  );
  assert.ok(
    db.prepare("SELECT value FROM system_counters WHERE key = ?").get(`emails_sent_${todayStr}`),
    "0 3 * * * cron must preserve current emails_sent_* counter"
  );

  // 6. Cache-Control: private, no-store on sensitive API responses, preserving public asset cache
  const meRes = await worker.fetch(
    new Request("https://nanomesh.local/api/auth/me", {
      headers: { Cookie: `session=${legitDelToken}` }
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(meRes.headers.get("Cache-Control"), "private, no-store");
  const histRes = await worker.fetch(
    new Request("https://nanomesh.local/api/history", {
      headers: { Cookie: `session=${legitDelToken}` }
    }),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(histRes.headers.get("Cache-Control"), "private, no-store");
  await env.R2.put("models/light/w2_cache_check.onnx", new Uint8Array([1, 2, 3]), {
    httpMetadata: { contentType: "application/octet-stream" }
  });
  const pubAssetRes = await worker.fetch(
    new Request("https://nanomesh.local/api/assets/models/light/w2_cache_check.onnx"),
    w2Env,
    {} as ExecutionContext
  );
  assert.equal(pubAssetRes.headers.get("Cache-Control"), "public, max-age=31536000, immutable");

  // 7. HTML responses include Cache-Control: no-transform to suppress edge inline script injection
  // while keeping strict script-src CSP intact and leaving non-HTML static assets unchanged.
  const htmlAssetEnv: Env = {
    ...w2Env,
    ASSETS: {
      fetch: async (input: RequestInfo | URL) => {
        const reqUrl = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        );
        if (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html") {
          return new Response("<!doctype html><html><body>index</body></html>", {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "Cache-Control": "public, max-age=0, must-revalidate"
            }
          });
        }
        if (reqUrl.pathname === "/admin.html") {
          return new Response("<!doctype html><html><body>admin</body></html>", {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "public, max-age=0, must-revalidate"
            }
          });
        }
        if (reqUrl.pathname === "/terms.html" || reqUrl.pathname === "/privacy.html") {
          return new Response("<!doctype html><html><body>legal</body></html>", {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "Cache-Control": "public, max-age=0, no-transform"
            }
          });
        }
        if (reqUrl.pathname === "/404.html") {
          return new Response("<!doctype html><html><body>404</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" }
          });
        }
        if (reqUrl.pathname === "/app.js") {
          return new Response("console.log('ok');", {
            status: 200,
            headers: {
              "Content-Type": "text/javascript; charset=utf-8",
              "Cache-Control": "public, max-age=0, must-revalidate"
            }
          });
        }
        if (reqUrl.pathname === "/favicon.ico") {
          return new Response(new Uint8Array([0, 0, 1, 0]), {
            status: 200,
            headers: { "Content-Type": "image/x-icon" }
          });
        }
        return new Response("Not Found", { status: 404 });
      }
    } as unknown as Fetcher
  };

  const indexHtmlRes = await worker.fetch(
    new Request("https://nanomesh.local/"),
    htmlAssetEnv,
    {} as ExecutionContext
  );
  assert.equal(
    indexHtmlRes.headers.get("Cache-Control"),
    "public, max-age=0, must-revalidate, no-transform"
  );
  const indexCsp = indexHtmlRes.headers.get("Content-Security-Policy") || "";
  assert.ok(
    indexCsp.includes("script-src 'self' 'wasm-unsafe-eval'") &&
      !indexCsp
        .split(";")
        .find((d) => d.trim().startsWith("script-src "))
        ?.includes("'unsafe-inline'"),
    "Index HTML must keep strict script-src CSP without 'unsafe-inline'"
  );

  const adminHtmlRes = await worker.fetch(
    new Request("https://nanomesh.local/admin.html"),
    htmlAssetEnv,
    {} as ExecutionContext
  );
  assert.equal(
    adminHtmlRes.headers.get("Cache-Control"),
    "public, max-age=0, must-revalidate, no-transform"
  );
  assert.ok(
    (adminHtmlRes.headers.get("Content-Security-Policy") || "").includes("script-src 'self';"),
    "Admin HTML must keep strict script-src 'self' CSP"
  );

  const termsHtmlRes = await worker.fetch(
    new Request("https://nanomesh.local/terms"),
    htmlAssetEnv,
    {} as ExecutionContext
  );
  assert.equal(termsHtmlRes.headers.get("Cache-Control"), "public, max-age=0, no-transform");

  const notFoundHtmlRes = await worker.fetch(
    new Request("https://nanomesh.local/missing-page-check"),
    htmlAssetEnv,
    {} as ExecutionContext
  );
  assert.equal(notFoundHtmlRes.status, 404);
  assert.equal(notFoundHtmlRes.headers.get("Cache-Control"), "no-transform");

  const jsAssetRes = await worker.fetch(
    new Request("https://nanomesh.local/app.js"),
    htmlAssetEnv,
    {} as ExecutionContext
  );
  assert.equal(jsAssetRes.headers.get("Cache-Control"), "public, max-age=0, must-revalidate");

  const faviconRes = await worker.fetch(
    new Request("https://nanomesh.local/favicon.ico"),
    htmlAssetEnv,
    {} as ExecutionContext
  );
  assert.equal(
    faviconRes.headers.get("Cache-Control"),
    "public, max-age=604800, stale-while-revalidate=86400"
  );

  console.log(
    "  ✓ Wave 2 Security & Cron Regressions (CSRF/Media-Type, Re-Auth, Turnstile, Tombstones, Passkey, Cron, Cache-Control): PASSED"
  );
}

async function verifyWave3RuntimeAndFailoverRegressions(
  db: DatabaseSync,
  env: Env,
  r2: { objects: Map<string, any> }
) {
  const w3User = "usr_wave3_runtime";
  db.prepare(
    "INSERT OR REPLACE INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 50, 1)"
  ).run(w3User, "wave3@example.com", "wave3user");
  const w3Token = await signJWT({ userId: w3User, tokenVersion: 1 }, env.JWT_SECRET, 3600);

  // 1. NM-004: claimBrowserMedia rejects invalid magic on chunk 1 via single-stream cancel (never reads full 2MB)
  const w3Sess = "sess_wave3_media";
  const w3Run = "run_wave3_media";
  await ensureActiveSessionState(env, w3User, w3Sess);
  db.prepare(
    "INSERT OR REPLACE INTO dag_run_plans (run_id, user_id, session_id, plan_hash, dag_json, envelope_json, commit_state) VALUES (?, ?, ?, 'ph_w3', '{}', '{}', 'PENDING')"
  ).run(w3Run, w3User, w3Sess);
  const badKey = `tmp/${w3User}/bad_magic_2mb.png`;
  const badTicket = "ast_w3_bad_magic";
  const declaredSize = 2 * 1024 * 1024;
  db.prepare(
    "INSERT OR REPLACE INTO session_assets (user_id, asset_id, session_id, filename, modality, mime_type, file_size, r2_key, source_digest, origin, status) VALUES (?, ?, '__UNBOUND__', 'bad.png', 'image', 'image/png', ?, ?, 'd_bad', 'upload', 'UPLOADED')"
  ).run(w3User, badTicket, declaredSize, badKey);

  let badChunksRead = 0;
  let badStreamCancelled = false;
  const streamingSpyR2 = {
    ...env.R2,
    async get(key: string) {
      if (key === badKey) {
        return {
          size: declaredSize,
          body: new ReadableStream({
            pull(controller) {
              badChunksRead++;
              controller.enqueue(new Uint8Array(64 * 1024).fill(0x21)); // Not PNG magic
              if (badChunksRead >= 32) controller.close();
            },
            cancel() {
              badStreamCancelled = true;
            }
          })
        } as any;
      }
      return env.R2.get(key);
    }
  };
  const badClaim = await claimBrowserMedia(
    { ...env, R2: streamingSpyR2 as any },
    w3User,
    w3Sess,
    w3Run,
    0,
    badTicket,
    "image"
  );
  assert.equal(badClaim, null, "Invalid magic header must return null");
  assert.equal(badStreamCancelled, true, "Invalid magic stream must be canceled immediately");
  assert.ok(
    badChunksRead <= 2,
    `Must stop reading immediately after chunk 1 fails 12-byte magic check (pulled ${badChunksRead}/32 chunks)`
  );

  // 2. NM-004: Batched hydrateDocumentTextBodies uses 1 D1 IN query for 5 R2 documents
  const w3DocSess = "sess_wave3_docs";
  await ensureActiveSessionState(env, w3User, w3DocSess);
  const docAssets: any[] = [];
  for (let i = 0; i < 5; i++) {
    const aid = `doc_w3_${i}`;
    const key = `tmp/${w3User}/docs/${w3DocSess}/${aid}.txt`;
    const bodyText = `Document ${i} content: ` + "X".repeat(18000);
    await env.R2.put(key, bodyText);
    db.prepare(
      "INSERT OR REPLACE INTO session_assets (user_id, asset_id, session_id, filename, modality, mime_type, file_size, text_r2_key, in_memory_text, source_digest, origin, status) VALUES (?, ?, ?, ?, 'text_doc', 'text/plain', ?, ?, NULL, ?, 'upload', 'COMMITTED')"
    ).run(w3User, aid, w3DocSess, `doc_${i}.txt`, bodyText.length, key, `dig_w3_${i}`);
    docAssets.push({ asset_id: aid, modality: "text_doc", filename: `doc_${i}.txt` });
  }
  let hydrateDbQueries = 0;
  const spyHydrateDb = {
    ...env.DB,
    prepare(sql: string) {
      if (sql.includes("FROM session_assets")) hydrateDbQueries++;
      return env.DB.prepare(sql);
    }
  } as unknown as D1Database;
  await hydrateDocumentTextBodies({ ...env, DB: spyHydrateDb }, w3User, w3DocSess, docAssets);
  assert.equal(hydrateDbQueries, 1, "5 documents must hydrate via 1 batched D1 IN query");
  for (let i = 0; i < 5; i++) {
    assert.ok(docAssets[i].in_memory_text.startsWith(`Document ${i} content:`));
  }

  // 3. NM-004: Batched sweepPendingR2Cleanups uses 1 R2.delete(keys) + 1 D1 DELETE IN
  db.prepare("DELETE FROM pending_r2_deletions WHERE user_id = ?").run(w3User);
  for (let i = 0; i < 5; i++) {
    const k = `tmp/${w3User}/batch_del_${i}.bin`;
    await env.R2.put(k, new Uint8Array([i]));
    db.prepare(
      "INSERT INTO pending_r2_deletions (delete_id, user_id, session_id, r2_key) VALUES (?, ?, ?, ?)"
    ).run(`del_w3_${i}`, w3User, w3DocSess, k);
  }
  let r2BatchDeleteCalls = 0;
  let d1BatchDeleteCalls = 0;
  const spyBatchR2 = {
    ...env.R2,
    async delete(keys: string | string[]) {
      r2BatchDeleteCalls++;
      return env.R2.delete(keys);
    }
  };
  const spyBatchDb = createRealSqliteD1(db, async (sql) => {
    if (sql.includes("DELETE FROM pending_r2_deletions")) d1BatchDeleteCalls++;
  });
  await sweepPendingR2Cleanups({ ...env, DB: spyBatchDb, R2: spyBatchR2 as any }, w3User);
  assert.equal(r2BatchDeleteCalls, 1, "5 pending deletions must execute in 1 batched R2.delete");
  assert.equal(d1BatchDeleteCalls, 1, "5 pending deletions must execute in 1 batched D1 DELETE IN");
  assert.equal(r2.objects.has(`tmp/${w3User}/batch_del_4.bin`), false);

  // 4. NM-009 + NM-016: Multi-hop Cloud->Cloud(fail)->Browser(fail)->Cloud3 skips cloud-2 via server failed_model_ids_by_node,
  // while preserving cloud-2 on node-2; also tests Workers AI audio output explicit failover
  const w3FailSess = "sess_wave3_failover";
  await ensureActiveSessionState(env, w3User, w3FailSess);
  const w3FailRun = "run_wave3_failover";
  const makeNodeModel = (
    id: string,
    target: "edge" | "browser" | "cloud",
    endpoint: string,
    outMod: string[] = ["text"]
  ) => ({
    model_id: id,
    display_name: id,
    provider: "Test",
    endpoint,
    modalities: ["text"],
    in_modalities: ["text"],
    out_modalities: outMod,
    tags: ["#general"],
    context_window: 8192,
    max_concurrency: 10,
    active_connections: 0,
    precision: 0.9,
    user_rating: 4.8,
    usage_count: 1,
    cost_per_1k_tokens: 1,
    status: "active",
    is_generalist: 1,
    prior_score: 0.25,
    scenario_anchors: [],
    inference_target: target,
    auth_mode: "none" as const,
    api_format: "workers_ai" as const
  });
  const mCloud1 = makeNodeModel("cloud_1_fail", "edge", "@cf/test/cloud1_fail");
  const mCloud2 = makeNodeModel("cloud_2_fail", "edge", "@cf/test/cloud2_fail");
  const mBrowser1 = makeNodeModel("browser_1_mid", "browser", "onnx/browser1");
  const mCloud3 = makeNodeModel("cloud_3_ok", "edge", "@cf/test/cloud3_ok");
  const mEdgeAudioUnsupported = makeNodeModel("edge_audio_unimpl", "edge", "@cf/test/tts_unimpl", [
    "audio"
  ]);

  const multiHopDag: InstantiatedDAG = buildSampleDag({
    nodes: [
      {
        node_id: "node_1",
        stage_group: "evidence_prep",
        depends_on: ["__ORIGIN__"],
        role: {
          role_id: "role_1",
          name_zh: "节点1",
          name_en: "Node 1",
          in_modalities: ["text"],
          out_modalities: ["text"],
          in_degree: 0,
          out_degree: 1,
          requisition_tags: ["#general"]
        },
        selected_model: mCloud1,
        standby_models: [mCloud2, mBrowser1, mCloud3],
        score_details: {
          model: mCloud1,
          score: 1,
          sim: 1,
          concurrency_penalty: 0,
          specialist_score: 0
        },
        downgraded: false,
        claimed_assets: []
      },
      {
        node_id: "node_2",
        stage_group: "synthesis_output",
        depends_on: ["node_1"],
        role: {
          role_id: "role_2",
          name_zh: "节点2",
          name_en: "Node 2",
          in_modalities: ["text"],
          out_modalities: ["text"],
          in_degree: 1,
          out_degree: 0,
          requisition_tags: ["#general"]
        },
        selected_model: mEdgeAudioUnsupported,
        standby_models: [mCloud2],
        score_details: {
          model: mEdgeAudioUnsupported,
          score: 1,
          sim: 1,
          concurrency_penalty: 0,
          specialist_score: 0
        },
        downgraded: false,
        claimed_assets: []
      }
    ]
  });
  const w3EnvBase = {
    envelope_id: "env_w3_hop",
    session_id: w3FailSess,
    user_id: w3User,
    round_index: 1,
    instruction_payload: "Run multi-hop failover test",
    assets_manifest: [],
    constraint_context: { target_language: "zh" as const, output_style: "concise" as const },
    metadata: { client_timestamp: Date.now(), char_count_total: 25, estimated_input_tokens: 10 }
  };
  await acquireSessionExecutionLock(env, {
    userId: w3User,
    sessionId: w3FailSess,
    runId: w3FailRun,
    clientOpId: "op_w3_hop"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: w3FailRun,
    userId: w3User,
    sessionId: w3FailSess,
    clientOpId: "op_w3_hop",
    requestDigest: "req_dig_w3_hop",
    planHash: await computePlanHash(multiHopDag, w3EnvBase),
    dag: multiHopDag,
    originalEnvelope: w3EnvBase,
    resolvedEnvelope: w3EnvBase,
    isReRun: false,
    baseCommitId: undefined,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  await reservePhaseCredits(env, w3User, w3FailRun, "initial_stream", "initial", 1);

  const phase1Calls: string[] = [];
  const w3Phase1Env: Env = {
    ...env,
    AI: {
      run: async (endpoint: string) => {
        phase1Calls.push(endpoint);
        if (endpoint.includes("cloud1_fail") || endpoint.includes("cloud2_fail")) {
          throw new Error("Simulated cloud outage");
        }
        return { response: "Unexpected success" };
      }
    } as any
  };
  const p1Stream = await executeDAGStream(w3Phase1Env, multiHopDag, w3EnvBase, {
    userId: w3User,
    sessionId: w3FailSess,
    runId: w3FailRun,
    hasPreDeducted: true,
    preDeductedCredits: 1,
    onSettlePhaseBilling: ({ phase, actualCost, reservedCredits, detailLabel }) =>
      settleOrQueueBillingPhase(env, {
        userId: w3User,
        runId: w3FailRun,
        phase,
        reservedCredits,
        actualCost,
        templateNameZh: detailLabel
      }),
    onStepOutputsPersist: (stepOutputs) =>
      persistDagStepOutputs(env, w3FailRun, w3User, stepOutputs),
    clientCapabilities: { webgpu_handover_v3: true }
  });
  const p1Sse = await new Response(p1Stream).text();
  const handoverMatch = p1Sse.match(/event: dag_handover\ndata: ([^\n]+)/);
  assert.ok(handoverMatch, "Phase 1 must handover to browser_1_mid after cloud_1 & cloud_2 fail");
  const handoverPayload = JSON.parse(handoverMatch![1]);
  assert.equal(handoverPayload.model_id, "browser_1_mid");

  // Phase 2: Browser candidate fails -> /api/chat/continue must skip cloud_2_fail (persisted server-side for node_1),
  // run cloud_3_ok on node_1, AND on node_2 fail over from unimplemented edge audio to cloud_2_fail (proving per-node scoping!)
  const phase2Calls: string[] = [];
  const w3Phase2Env: Env = {
    ...env,
    AI: {
      run: async (endpoint: string) => {
        phase2Calls.push(endpoint);
        if (endpoint.includes("cloud3_ok")) {
          return { response: "Node 1 succeeded on cloud_3_ok after skipping cloud_2_fail" };
        }
        if (endpoint.includes("cloud2_fail")) {
          return { response: "Node 2 succeeded on cloud_2_fail after edge audio failover" };
        }
        throw new Error(`Unexpected endpoint called in phase 2: ${endpoint}`);
      }
    } as any
  };
  const contRes = await handleChatContinue(
    new Request("https://nanomesh.local/api/chat/continue", {
      method: "POST",
      headers: { Cookie: `session=${w3Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        continuation_token: handoverPayload.continuation_token,
        status: "candidate_failed",
        failed_model_id: "browser_1_mid",
        envelope: w3EnvBase,
        capabilities: { webgpu_handover_v3: false }
      })
    }),
    w3Phase2Env
  );
  assert.equal(contRes.status, 200);
  const p2Sse = await contRes.text();
  assert.ok(p2Sse.includes("event: dag_complete"), "Phase 2 must complete cleanly");
  assert.deepEqual(
    phase2Calls,
    ["@cf/test/cloud3_ok", "@cf/test/cloud2_fail"],
    "Phase 2 must skip cloud_2 on node_1 (via server failed_model_ids_by_node) and allow cloud_2 on node_2 (after audio output failover)"
  );

  console.log(
    "  ✓ Wave 3 Runtime & Failover Regressions (Stream Magic Early Cancel, Batched Hydration/R2, Server Failed-Model Isolation, Audio Failover): PASSED"
  );
}

async function verifyFinalTargetedClosureRegressions(
  db: DatabaseSync,
  env: Env,
  _r2: { objects: Map<string, any> }
) {
  const fcUser = "usr_final_closure";
  const fcRateUser = "usr_final_closure_rate";
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 100, 1)"
  ).run(fcUser, "final_closure@example.test", "FinalClosureUser");
  db.prepare(
    "INSERT INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 100, 1)"
  ).run(fcRateUser, "final_closure_rate@example.test", "FinalClosureRateUser");
  const fcToken = await signJWT({ userId: fcUser, tokenVersion: 1 }, env.JWT_SECRET, 3600);
  const fcRateToken = await signJWT({ userId: fcRateUser, tokenVersion: 1 }, env.JWT_SECRET, 3600);

  // -------------------------------------------------------------------------
  // 1. NM-002: Max legal 32 large (>16KB) documents stay strictly <= 100 D1 bind params (Stmt 0 <= 24)
  //    inside a single atomic CAS batch, and a conflict on the 32nd aborts all 32 with 0 writes.
  // -------------------------------------------------------------------------
  const maxDocCount = 32;
  const maxDocSess = "sess_fc_max32_docs";
  const maxDocRun = "run_fc_max32_docs";
  let maxBindsSeen = 0;
  let stmt0BindsSeen = 0;
  const baseBatchDb = createRealSqliteD1(db);
  const bindCountingDb: D1Database = {
    prepare(sql: string) {
      const inner = baseBatchDb.prepare(sql);
      return {
        bind(...args: unknown[]) {
          if (args.length > maxBindsSeen) maxBindsSeen = args.length;
          if (sql.includes("UPDATE chat_session_states") && sql.includes("version = version + 1")) {
            stmt0BindsSeen = Math.max(stmt0BindsSeen, args.length);
          }
          assert.ok(
            args.length <= 100,
            `SQL statement exceeded D1 100-bind limit (${args.length} binds): ${sql.slice(0, 120)}`
          );
          return inner.bind(...args);
        },
        run: () => inner.run(),
        first: (col?: string) => inner.first(col as any),
        all: () => inner.all(),
        raw: () => inner.raw()
      } as any;
    },
    batch: (stmts: D1PreparedStatement[]) => baseBatchDb.batch(stmts),
    exec: (sql: string) => baseBatchDb.exec(sql),
    dump: () => baseBatchDb.dump()
  } as any;
  const fcBindEnv: Env = { ...env, DB: bindCountingDb };

  const buildLargeDocManifest = (prefix: string) =>
    Array.from({ length: maxDocCount }, (_, idx) => ({
      asset_id: `${prefix}_${String(idx).padStart(2, "0")}`,
      filename: `doc_${idx}.txt`,
      modality: "text_doc" as const,
      mime_type: "text/plain",
      file_size: 20 * 1024,
      r2_key: `tmp/${fcUser}/${maxDocSess}/${prefix}_${idx}.txt`,
      in_memory_text: `Document #${idx} content ` + "中".repeat(6500),
      consumed: false,
      source_digest: `dig_${prefix}_${idx}`,
      is_new: true
    }));

  const maxDocsManifest = buildLargeDocManifest("ast_max32");
  const maxDocEnvPayload = buildEnvelope(maxDocSess, fcUser, "Summarize all 32 documents", {
    assets_manifest: maxDocsManifest
  });
  const fcSimpleDag = buildSampleDag();
  await registerAndFreezeDagRunPlan(fcBindEnv, {
    runId: maxDocRun,
    userId: fcUser,
    sessionId: maxDocSess,
    clientOpId: "op_fc_max32_1",
    requestDigest: "dig_fc_max32_1",
    planHash: "ph_fc_max32_1",
    dag: fcSimpleDag,
    originalEnvelope: maxDocEnvPayload,
    resolvedEnvelope: maxDocEnvPayload,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const lock32 = await acquireSessionExecutionLock(fcBindEnv, {
    userId: fcUser,
    sessionId: maxDocSess,
    runId: maxDocRun,
    clientOpId: "op_fc_max32_1"
  });
  assert.equal(lock32.ok, true);

  const commit32 = await commitAuthoritativeSessionTurn(fcBindEnv, {
    userId: fcUser,
    sessionId: maxDocSess,
    runId: maxDocRun,
    envelope: maxDocEnvPayload,
    dag: fcSimpleDag,
    finalOutput: "All 32 large docs committed cleanly",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(commit32.ok, true, "32 large (>16KB) documents must commit atomically");
  assert.ok(
    maxBindsSeen <= 100 && stmt0BindsSeen <= 24,
    `Stmt 0 binds must stay <= 24 (got stmt0=${stmt0BindsSeen}, max=${maxBindsSeen})`
  );
  const committed32Count = Number(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM session_assets WHERE user_id = ? AND session_id = ? AND status = 'COMMITTED' AND origin = 'upload' AND text_r2_key IS NOT NULL"
        )
        .get(fcUser, maxDocSess) as any
    )?.n || 0
  );
  assert.equal(committed32Count, 32, "All 32 large upload documents must be COMMITTED in D1");

  // Negative 32-doc atomicity: conflict on the 32nd asset (already COMMITTED with different digest) aborts all 32
  const conflictSess = "sess_fc_max32_conflict";
  const conflictRun = "run_fc_max32_conflict";
  const conflictManifest = buildLargeDocManifest("ast_conf32");
  db.prepare(
    `INSERT INTO session_assets
       (asset_id, session_id, user_id, branch_id, commit_id, filename, modality, mime_type, file_size, r2_key, source_digest, origin, introduced_round, status, summary_snippet, in_memory_text, text_r2_key)
     VALUES (?, ?, ?, 'main', 'prev_commit', 'already.txt', 'text_doc', 'text/plain', 20480, 'tmp/existing', 'existing-digest', 'upload', 1, 'COMMITTED', 'already', NULL, 'existing/key.txt')`
  ).run("ast_conf32_31", conflictSess, fcUser);
  const conflictEnvPayload = buildEnvelope(conflictSess, fcUser, "Conflict on 32nd doc", {
    assets_manifest: conflictManifest
  });
  await registerAndFreezeDagRunPlan(fcBindEnv, {
    runId: conflictRun,
    userId: fcUser,
    sessionId: conflictSess,
    clientOpId: "op_fc_conf32_1",
    requestDigest: "dig_fc_conf32_1",
    planHash: "ph_fc_conf32_1",
    dag: fcSimpleDag,
    originalEnvelope: conflictEnvPayload,
    resolvedEnvelope: conflictEnvPayload,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const lockConf = await acquireSessionExecutionLock(fcBindEnv, {
    userId: fcUser,
    sessionId: conflictSess,
    runId: conflictRun,
    clientOpId: "op_fc_conf32_1"
  });
  assert.equal(lockConf.ok, true);
  const commitConf = await commitAuthoritativeSessionTurn(fcBindEnv, {
    userId: fcUser,
    sessionId: conflictSess,
    runId: conflictRun,
    envelope: conflictEnvPayload,
    dag: fcSimpleDag,
    finalOutput: "Should fail atomically",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(commitConf.ok, false, "Conflict on 32nd document must abort entire atomic commit");
  const committedOnConflict = Number(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM session_assets WHERE user_id = ? AND session_id = ? AND status = 'COMMITTED'"
        )
        .get(fcUser, conflictSess) as any
    )?.n || 0
  );
  assert.equal(
    committedOnConflict,
    1,
    "Zero of the other 31 documents may become COMMITTED when the 32nd fails CAS"
  );

  // -------------------------------------------------------------------------
  // 2. NM-005: Reject Cookie write requests missing ALL of Origin, Sec-Fetch-Site, and Referer;
  //    preserve pure Bearer clients and valid same-origin Cookie requests.
  // -------------------------------------------------------------------------
  const adminTokFc = await signJWT(
    { role: "admin", typ: "admin_session", jti: crypto.randomUUID() },
    await getAdminSigningSecret(env),
    300
  );
  const userNoSignalsRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: { Cookie: `session=${fcToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "NoOriginBlocked" })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(userNoSignalsRes.status, 403);
  assert.equal(((await userNoSignalsRes.json()) as any).error, "csrf_origin_mismatch");

  const adminNoSignalsRes = await worker.fetch(
    new Request("https://nanomesh.local/api/admin/logout", {
      method: "POST",
      headers: { Cookie: `admin_session=${adminTokFc}` }
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(adminNoSignalsRes.status, 403);
  assert.equal(((await adminNoSignalsRes.json()) as any).error, "csrf_origin_mismatch");

  // Pure Bearer write request (NO session/admin_session cookie, NO Origin/Sec-Fetch-Site/Referer) remains compatible
  const pureBearerRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: { Authorization: `Bearer ${fcToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ username: "BearerClientOk" })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(
    pureBearerRes.status,
    200,
    "Pure Bearer write client without auth cookies must stay compatible"
  );

  // Valid same-origin Cookie requests via Sec-Fetch-Site or Referer remain compatible
  const sfsOkRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Cookie: `session=${fcToken}`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "SameOriginSfsOk" })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(sfsOkRes.status, 200);

  const refererOkRes = await worker.fetch(
    new Request("https://nanomesh.local/api/user/profile", {
      method: "PUT",
      headers: {
        Cookie: `session=${fcToken}`,
        Referer: "https://nanomesh.local/settings",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username: "SameOriginRefOk" })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(refererOkRes.status, 200);

  // -------------------------------------------------------------------------
  // 3. NM-006: Legacy no-frozen-plan continuation (missing rid) is closed with 409 and 0 AI calls;
  //    rate limiting executes BEFORE plan load, handshake claim, R2, or Workers AI calls.
  // -------------------------------------------------------------------------
  const legacyHsId = "hs_fc_legacy_no_rid";
  db.prepare(
    "INSERT INTO dag_handshakes (handshake_id, user_id, session_id, template_id, next_step, status, expires_at) VALUES (?, ?, ?, 'tpl-fc', 1, 'ISSUED', ?)"
  ).run(legacyHsId, fcUser, "sess_fc_legacy", new Date(Date.now() + 600_000).toISOString());
  const legacyJwtNoRid = await signJWT(
    { jti: legacyHsId, sub: fcUser, sid: "sess_fc_legacy", tid: "tpl-fc", nxt: 1 },
    env.JWT_SECRET,
    300
  );
  let legacyAiCalls = 0;
  const legacyEnv: Env = {
    ...env,
    AI: {
      run: async () => {
        legacyAiCalls++;
        return { response: "should-not-run" };
      }
    } as any
  };
  const legacyRes = await handleChatContinue(
    new Request("https://nanomesh.local/api/chat/continue", {
      method: "POST",
      headers: { Cookie: `session=${fcToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        continuation_token: legacyJwtNoRid,
        status: "success",
        client_step_output: "legacy payload",
        envelope: buildEnvelope("sess_fc_legacy", fcUser, "legacy test")
      })
    }),
    legacyEnv
  );
  assert.equal(legacyRes.status, 409, "Continuation without frozen rid must be rejected with 409");
  assert.equal(((await legacyRes.json()) as any).error, "plan_identity_mismatch");
  assert.equal(legacyAiCalls, 0, "Rejected no-rid continuation must invoke 0 Workers AI calls");
  const legacyHsAfter = db
    .prepare("SELECT status, claim_token FROM dag_handshakes WHERE handshake_id = ?")
    .get(legacyHsId) as any;
  assert.equal(legacyHsAfter.status, "ISSUED");
  assert.equal(legacyHsAfter.claim_token, null);

  // Rate-limit fires BEFORE handshake lookup / claim / AI calls once burst (>12) is exceeded
  const rateJwt = await signJWT(
    {
      jti: "hs_fc_rate_missing",
      sub: fcRateUser,
      sid: "sess_fc_rate",
      tid: "tpl-fc",
      nxt: 1,
      rid: "run_fc_rate_missing",
      ph: "ph_fc_rate"
    },
    env.JWT_SECRET,
    300
  );
  let dbCallsAfterLimit = 0;
  let countDbCalls = false;
  const rateSpyDb = createRealSqliteD1(db, async () => {
    if (countDbCalls) dbCallsAfterLimit++;
  });
  const rateSpyEnv: Env = { ...env, DB: rateSpyDb };
  for (let i = 0; i < 12; i++) {
    const r = await handleChatContinue(
      new Request("https://nanomesh.local/api/chat/continue", {
        method: "POST",
        headers: { Cookie: `session=${fcRateToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          continuation_token: rateJwt,
          status: "success",
          envelope: buildEnvelope("sess_fc_rate", fcRateUser, "burst")
        })
      }),
      env
    );
    assert.equal(r.status, 409);
  }
  countDbCalls = true;
  const rateLimitedContRes = await handleChatContinue(
    new Request("https://nanomesh.local/api/chat/continue", {
      method: "POST",
      headers: { Cookie: `session=${fcRateToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        continuation_token: rateJwt,
        status: "success",
        envelope: buildEnvelope("sess_fc_rate", fcRateUser, "burst-13")
      })
    }),
    rateSpyEnv
  );
  assert.equal(
    rateLimitedContRes.status,
    429,
    "13th rapid /api/chat/continue request must return 429 rate_limited"
  );
  assert.ok(
    dbCallsAfterLimit <= 1,
    `Rate limit must short-circuit before dag_handshakes / dag_run_plans queries (got ${dbCallsAfterLimit} DB queries)`
  );

  // -------------------------------------------------------------------------
  // 4. NM-015: Intentional AWAITING_COMMIT late-commit invariants vs takeover, delete, and expired EXECUTING
  // -------------------------------------------------------------------------
  const setupLeaseScenario = async (
    sessId: string,
    runId: string,
    phase: "AWAITING_COMMIT" | "EXECUTING"
  ) => {
    const sEnv = buildEnvelope(sessId, fcUser, `Prompt for ${runId}`);
    await registerAndFreezeDagRunPlan(env, {
      runId,
      userId: fcUser,
      sessionId: sessId,
      clientOpId: `op_${runId}`,
      requestDigest: `dig_${runId}`,
      planHash: `ph_${runId}`,
      dag: fcSimpleDag,
      originalEnvelope: sEnv,
      resolvedEnvelope: sEnv,
      isReRun: false,
      expectedParentCommitId: null,
      expectedBaseRevision: null
    });
    const acq = await acquireSessionExecutionLock(env, {
      userId: fcUser,
      sessionId: sessId,
      runId,
      clientOpId: `op_${runId}`
    });
    assert.equal(acq.ok, true);
    if (phase === "AWAITING_COMMIT") {
      const marked = await markSessionAwaitingCommit(env, fcUser, sessId, runId);
      assert.equal(marked, true);
    }
    db.prepare(
      "UPDATE chat_session_states SET lock_expires_at = datetime('now', '-5 minutes') WHERE user_id = ? AND session_id = ?"
    ).run(fcUser, sessId);
    return sEnv;
  };

  // Invariant 4a: Expired AWAITING_COMMIT NOT taken over & NOT deleted -> late Retry Save SUCCEEDS
  const lateOkEnv = await setupLeaseScenario(
    "sess_fc_await_late_ok",
    "run_fc_await_late_ok",
    "AWAITING_COMMIT"
  );
  const lateOkRes = await commitAuthoritativeSessionTurn(env, {
    userId: fcUser,
    sessionId: "sess_fc_await_late_ok",
    runId: "run_fc_await_late_ok",
    envelope: lateOkEnv,
    dag: fcSimpleDag,
    finalOutput: "Late Retry Save succeeded cleanly",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(
    lateOkRes.ok,
    true,
    "Intentional invariant: expired AWAITING_COMMIT must allow late Retry Save when not taken over"
  );

  // Invariant 4b: Expired AWAITING_COMMIT taken over by a new run -> old run late commit REJECTED (0 writes)
  const lateTakeoverEnv = await setupLeaseScenario(
    "sess_fc_await_takeover",
    "run_fc_await_old",
    "AWAITING_COMMIT"
  );
  const takeoverAcq = await acquireSessionExecutionLock(env, {
    userId: fcUser,
    sessionId: "sess_fc_await_takeover",
    runId: "run_fc_await_new",
    clientOpId: "op_fc_await_new"
  });
  assert.equal(takeoverAcq.ok, true, "New run must take over expired AWAITING_COMMIT lock");
  const oldAfterTakeover = await commitAuthoritativeSessionTurn(env, {
    userId: fcUser,
    sessionId: "sess_fc_await_takeover",
    runId: "run_fc_await_old",
    envelope: lateTakeoverEnv,
    dag: fcSimpleDag,
    finalOutput: "Stale old run must fail",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(
    oldAfterTakeover.ok,
    false,
    "Old expired AWAITING_COMMIT run must be rejected once taken over"
  );
  const activeAfterOldAttempt = db
    .prepare(
      "SELECT active_run_id, occupancy_phase FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
    .get(fcUser, "sess_fc_await_takeover") as any;
  assert.equal(activeAfterOldAttempt.active_run_id, "run_fc_await_new");
  assert.equal(activeAfterOldAttempt.occupancy_phase, "EXECUTING");

  // Invariant 4c: Expired AWAITING_COMMIT after session delete -> late commit REJECTED (session_deleted)
  const lateDeleteEnv = await setupLeaseScenario(
    "sess_fc_await_deleted",
    "run_fc_await_deleted",
    "AWAITING_COMMIT"
  );
  const delExpiredRes = await tombstoneAndPurgeSession(env, fcUser, "sess_fc_await_deleted");
  assert.equal(delExpiredRes.deleted, true);
  const lateAfterDel = await commitAuthoritativeSessionTurn(env, {
    userId: fcUser,
    sessionId: "sess_fc_await_deleted",
    runId: "run_fc_await_deleted",
    envelope: lateDeleteEnv,
    dag: fcSimpleDag,
    finalOutput: "Deleted session commit must fail",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(lateAfterDel.ok, false);
  assert.equal(lateAfterDel.code, "session_deleted");

  // Invariant 4d: Expired EXECUTING (not AWAITING_COMMIT) -> strictly REJECTED even when not taken over
  const expiredExecEnv = await setupLeaseScenario(
    "sess_fc_exec_expired",
    "run_fc_exec_expired",
    "EXECUTING"
  );
  const expiredExecRes = await commitAuthoritativeSessionTurn(env, {
    userId: fcUser,
    sessionId: "sess_fc_exec_expired",
    runId: "run_fc_exec_expired",
    envelope: expiredExecEnv,
    dag: fcSimpleDag,
    finalOutput: "Expired EXECUTING must fail",
    generatedMedia: [],
    perceptualCacheUpdates: [],
    authMode: "cloud",
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  assert.equal(
    expiredExecRes.ok,
    false,
    "Expired EXECUTING lease must strictly block commit even without takeover"
  );

  // -------------------------------------------------------------------------
  // 5. Browser tail failure during EXECUTING releases lock via /cancel-browser-download
  //    (forged client_commit_token fails 403/409; valid token succeeds 200 and unlocks session)
  // -------------------------------------------------------------------------
  const tailSess = "sess_fc_tail_exec_cancel";
  const tailRun = "run_fc_tail_exec_cancel";
  const tailEnvPayload = buildEnvelope(tailSess, fcUser, "Run local tail model");
  await registerAndFreezeDagRunPlan(env, {
    runId: tailRun,
    userId: fcUser,
    sessionId: tailSess,
    clientOpId: "op_fc_tail_cancel_1",
    requestDigest: "dig_fc_tail_cancel_1",
    planHash: "ph_fc_tail_cancel_1",
    dag: fcSimpleDag,
    originalEnvelope: tailEnvPayload,
    resolvedEnvelope: tailEnvPayload,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const tailLock = await acquireSessionExecutionLock(env, {
    userId: fcUser,
    sessionId: tailSess,
    runId: tailRun,
    clientOpId: "op_fc_tail_cancel_1"
  });
  assert.equal(tailLock.ok, true);
  const tailToken = await acquireBrowserTailCredential(env, fcUser, tailSess, tailRun);
  assert.ok(tailToken);

  const forgedCancelRes = await worker.fetch(
    new Request(`https://nanomesh.local/api/session/${tailSess}/cancel-browser-download`, {
      method: "POST",
      headers: {
        Cookie: `session=${fcToken}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ run_id: tailRun, client_commit_token: "forged-tail-token" })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(
    forgedCancelRes.status,
    409,
    "Forged client_commit_token must not cancel active browser tail run"
  );

  const validCancelRes = await worker.fetch(
    new Request(`https://nanomesh.local/api/session/${tailSess}/cancel-browser-download`, {
      method: "POST",
      headers: {
        Cookie: `session=${fcToken}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ run_id: tailRun, client_commit_token: tailToken })
    }),
    env,
    {} as ExecutionContext
  );
  assert.equal(
    validCancelRes.status,
    200,
    "Valid client_commit_token must release EXECUTING browser tail lock via /cancel-browser-download"
  );
  assert.equal(((await validCancelRes.json()) as any).cancelled, true);
  const tailStateAfter = db
    .prepare(
      "SELECT active_run_id, occupancy_phase FROM chat_session_states WHERE user_id = ? AND session_id = ?"
    )
    .get(fcUser, tailSess) as any;
  assert.equal(tailStateAfter.active_run_id, null);
  assert.equal(tailStateAfter.occupancy_phase, null);

  console.log(
    "  ✓ Final Targeted Closure SQLite Regressions (32-doc CAS <=24 binds, Missing-Origin CSRF, Closed No-RID Continue & Pre-Claim Rate Limit, AWAITING_COMMIT Late-Commit Invariants, Browser Tail Cancel Lock Release): PASSED"
  );
}

async function verifyBatch3RuntimeClosureRegressions(
  db: DatabaseSync,
  env: Env,
  r2: { objects: Map<string, any> }
) {
  const b3User = "user_b3_closure";
  db.prepare(
    "INSERT OR IGNORE INTO users (user_id, email, username, credits, token_version) VALUES (?, ?, ?, 500, 1)"
  ).run(b3User, "b3_closure@example.com", "B3ClosureUser");
  const b3Token = await signJWT({ userId: b3User, tokenVersion: 1 }, env.JWT_SECRET!, 3600);

  const parseSseEvents = (raw: string): Array<{ event: string; data: any }> => {
    const out: Array<{ event: string; data: any }> = [];
    for (const block of raw.split("\n\n")) {
      const evMatch = block.match(/^event: (.+)$/m);
      const dataMatch = block.match(/^data: (.+)$/m);
      if (evMatch && dataMatch) {
        try {
          out.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
        } catch {
          out.push({ event: evMatch[1].trim(), data: dataMatch[1] });
        }
      }
    }
    return out;
  };

  const makeModel = (
    modelId: string,
    target: "edge" | "browser" | "heavy",
    endpoint: string,
    outModalities: string[] = ["text"]
  ) => ({
    model_id: modelId,
    display_name: modelId,
    provider: "test",
    endpoint,
    modalities: ["text"],
    in_modalities: ["text"],
    out_modalities: outModalities,
    tags: ["#general"],
    context_window: 8192,
    max_concurrency: 10,
    active_connections: 0,
    precision: 0.9,
    user_rating: 4.8,
    usage_count: 1,
    cost_per_1k_tokens: target === "browser" ? 0 : 1,
    status: "active",
    is_generalist: 1,
    prior_score: 0.25,
    scenario_anchors: [],
    inference_target: target,
    auth_mode: "none" as const,
    api_format: "workers_ai" as const
  });

  const makeSimpleDag = (modelId = "m_b3_edge"): InstantiatedDAG =>
    buildSampleDag({
      nodes: [
        {
          node_id: "node_tail",
          stage_group: "synthesis_output",
          depends_on: ["__ORIGIN__"],
          role: {
            role_id: "role_tail",
            name_zh: "终稿",
            name_en: "Tail",
            in_modalities: ["text"],
            out_modalities: ["text", "image"],
            in_degree: 0,
            out_degree: 0,
            requisition_tags: ["#general"]
          },
          selected_model: makeModel(modelId, "edge", `@cf/test/${modelId}`, ["text", "image"]),
          standby_models: [],
          score_details: {
            model: makeModel(modelId, "edge", `@cf/test/${modelId}`, ["text", "image"]),
            score: 1,
            sim: 1,
            concurrency_penalty: 0,
            specialist_score: 0
          },
          downgraded: false,
          claimed_assets: []
        }
      ]
    });

  const buildB3Env = (sessionId: string, prompt: string): UnifiedProtocolEnvelope => ({
    envelope_id: `env_${sessionId}_${Math.random().toString(36).slice(2, 8)}`,
    session_id: sessionId,
    user_id: b3User,
    round_index: 1,
    instruction_payload: prompt,
    assets_manifest: [],
    constraint_context: { target_language: "zh", output_style: "concise" },
    metadata: {
      client_timestamp: Date.now(),
      char_count_total: prompt.length,
      estimated_input_tokens: 10
    }
  });

  const makeMedia = (assetId: string): MediaArtifact => {
    const key = `tmp/${b3User}/${assetId}.png`;
    const pngBytes = Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      )
    );
    r2.objects.set(key, {
      body: pngBytes,
      httpMetadata: { contentType: "image/png" }
    });
    return {
      asset_id: assetId,
      modality: "image",
      r2_key: key,
      mime_type: "image/png",
      file_size: pngBytes.length,
      source_digest: `sha256_${assetId}`,
      filename: `${assetId}.png`,
      producer_node_id: "node_tail"
    };
  };

  const commitRun = async (opts: {
    sessionId: string;
    runId: string;
    isReRun: boolean;
    baseCommitId?: string;
    expectedBaseRevision?: number | null;
    media: MediaArtifact[];
    output: string;
  }) => {
    const dag = makeSimpleDag();
    const sEnv = buildB3Env(opts.sessionId, "Generate or revise output");
    const acq = await acquireSessionExecutionLock(env, {
      userId: b3User,
      sessionId: opts.sessionId,
      runId: opts.runId,
      clientOpId: `op_${opts.runId}`
    });
    assert.equal(acq.ok, true);
    await registerAndFreezeDagRunPlan(env, {
      runId: opts.runId,
      userId: b3User,
      sessionId: opts.sessionId,
      clientOpId: `op_${opts.runId}`,
      requestDigest: `dig_${opts.runId}`,
      planHash: await computePlanHash(dag, sEnv),
      dag,
      originalEnvelope: sEnv,
      resolvedEnvelope: sEnv,
      isReRun: opts.isReRun,
      baseCommitId: opts.baseCommitId,
      expectedParentCommitId: null,
      expectedBaseRevision: opts.expectedBaseRevision ?? null
    });
    const res = await commitAuthoritativeSessionTurn(env, {
      userId: b3User,
      sessionId: opts.sessionId,
      runId: opts.runId,
      envelope: sEnv,
      dag,
      finalOutput: opts.output,
      generatedMedia: opts.media,
      perceptualCacheUpdates: [],
      authMode: "cloud",
      isReRun: opts.isReRun,
      baseCommitId: opts.baseCommitId,
      expectedParentCommitId: null,
      expectedBaseRevision: opts.expectedBaseRevision ?? null
    });
    assert.equal(res.ok, true, `Commit failed for ${opts.runId}: ${res.ok ? "" : res.code}`);
  };

  // -------------------------------------------------------------------------
  // 1. Per-run revision generated media isolation across all 5 cases
  // -------------------------------------------------------------------------
  // 1a. Rev-1 [] vs Rev-2 [B]
  const sessEmptyToImg = "sess_b3_rev_empty_to_img";
  await commitRun({
    sessionId: sessEmptyToImg,
    runId: "run_b3_e2i_v1",
    isReRun: false,
    media: [],
    output: "Rev 1 text only"
  });
  await commitRun({
    sessionId: sessEmptyToImg,
    runId: "run_b3_e2i_v2",
    isReRun: true,
    baseCommitId: "run_b3_e2i_v1",
    expectedBaseRevision: 1,
    media: [makeMedia("img_b3_b")],
    output: "Rev 2 with image B"
  });
  const stateE2I = (await (
    await handleGetSessionState(
      new Request(`https://nanomesh.local/api/session/${sessEmptyToImg}/state?history_media=1`, {
        headers: { Cookie: `session=${b3Token}` }
      }),
      env,
      sessEmptyToImg
    )
  ).json()) as any;
  assert.deepEqual(
    stateE2I.history_generated_asset_ids_by_run["run_b3_e2i_v1"],
    [],
    "Rev-1 explicit empty generatedAssetIds must stay [] even after Rev-2 adds image B"
  );
  assert.deepEqual(stateE2I.history_generated_asset_ids_by_run["run_b3_e2i_v2"], ["img_b3_b"]);
  const rrE2I1 = (await (
    await handleGetSessionRunResult(
      new Request(
        `https://nanomesh.local/api/session/${sessEmptyToImg}/run-result?runId=run_b3_e2i_v1`,
        { headers: { Cookie: `session=${b3Token}` } }
      ),
      env,
      sessEmptyToImg
    )
  ).json()) as any;
  assert.deepEqual(rrE2I1.generated_media, [], "/run-result for Rev-1 must remain empty");

  // 1b. Rev-1 [A] vs Rev-2 []
  const sessImgToEmpty = "sess_b3_rev_img_to_empty";
  await commitRun({
    sessionId: sessImgToEmpty,
    runId: "run_b3_i2e_v1",
    isReRun: false,
    media: [makeMedia("img_b3_a")],
    output: "Rev 1 with image A"
  });
  await commitRun({
    sessionId: sessImgToEmpty,
    runId: "run_b3_i2e_v2",
    isReRun: true,
    baseCommitId: "run_b3_i2e_v1",
    expectedBaseRevision: 1,
    media: [],
    output: "Rev 2 text only"
  });
  const stateI2E = (await (
    await handleGetSessionState(
      new Request(`https://nanomesh.local/api/session/${sessImgToEmpty}/state?history_media=1`, {
        headers: { Cookie: `session=${b3Token}` }
      }),
      env,
      sessImgToEmpty
    )
  ).json()) as any;
  assert.deepEqual(stateI2E.history_generated_asset_ids_by_run["run_b3_i2e_v1"], ["img_b3_a"]);
  assert.deepEqual(stateI2E.history_generated_asset_ids_by_run["run_b3_i2e_v2"], []);

  // 1c. Legacy run missing generatedAssetIds after Rev-2 [B] + filtered-to-empty [] preservation
  const sessLegacy = "sess_b3_rev_legacy_missing";
  await commitRun({
    sessionId: sessLegacy,
    runId: "run_b3_leg_v1",
    isReRun: false,
    media: [],
    output: "Legacy rev 1"
  });
  // Simulate legacy plan row whose step_outputs_json has no __nm_tail_result.generatedAssetIds
  db.prepare("UPDATE dag_run_plans SET step_outputs_json = ? WHERE run_id = ? AND user_id = ?").run(
    JSON.stringify({ node_tail: "Legacy rev 1" }),
    "run_b3_leg_v1",
    b3User
  );
  await commitRun({
    sessionId: sessLegacy,
    runId: "run_b3_leg_v2",
    isReRun: true,
    baseCommitId: "run_b3_leg_v1",
    expectedBaseRevision: 1,
    media: [makeMedia("img_b3_leg_b")],
    output: "Rev 2 with image B"
  });
  const stateLeg = (await (
    await handleGetSessionState(
      new Request(`https://nanomesh.local/api/session/${sessLegacy}/state?history_media=1`, {
        headers: { Cookie: `session=${b3Token}` }
      }),
      env,
      sessLegacy
    )
  ).json()) as any;
  assert.deepEqual(
    stateLeg.history_generated_asset_ids_by_run["run_b3_leg_v1"] ?? [],
    [],
    "Legacy run missing generatedAssetIds must NOT inherit Rev-2 commit's image B"
  );
  assert.deepEqual(stateLeg.history_generated_asset_ids_by_run["run_b3_leg_v2"], ["img_b3_leg_b"]);

  // Filtered-to-empty preservation (e.g., foreign/non-committed ID filtered out -> still [])
  db.prepare("UPDATE dag_run_plans SET step_outputs_json = ? WHERE run_id = ? AND user_id = ?").run(
    JSON.stringify({
      __nm_tail_result: {
        finalOutput: "Legacy rev 1",
        generatedAssetIds: ["foreign_uncommitted_img"],
        savedAt: new Date().toISOString()
      }
    }),
    "run_b3_leg_v1",
    b3User
  );
  const stateFiltered = (await (
    await handleGetSessionState(
      new Request(`https://nanomesh.local/api/session/${sessLegacy}/state?history_media=1`, {
        headers: { Cookie: `session=${b3Token}` }
      }),
      env,
      sessLegacy
    )
  ).json()) as any;
  assert.deepEqual(
    stateFiltered.history_generated_asset_ids_by_run["run_b3_leg_v1"],
    [],
    "Explicit generatedAssetIds that filter down to empty must still be preserved as []"
  );

  // 1d. /commit and /commit-retry return exact committed_run_id & committed_generated_asset_ids
  const sessTailCommit = "sess_b3_tail_commit_ids";
  const runTailCommit = "run_b3_tail_commit_ids";
  const tailDag = makeSimpleDag("m_b3_browser_tail");
  tailDag.nodes[0].selected_model = makeModel("m_b3_browser_tail", "browser", "onnx/b3_tail", [
    "text",
    "image"
  ]);
  const tailEnv = buildB3Env(sessTailCommit, "Browser tail media commit");
  await acquireSessionExecutionLock(env, {
    userId: b3User,
    sessionId: sessTailCommit,
    runId: runTailCommit,
    clientOpId: "op_b3_tail_commit"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: runTailCommit,
    userId: b3User,
    sessionId: sessTailCommit,
    clientOpId: "op_b3_tail_commit",
    requestDigest: "dig_b3_tail_commit",
    planHash: await computePlanHash(tailDag, tailEnv),
    dag: tailDag,
    originalEnvelope: tailEnv,
    resolvedEnvelope: tailEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const tailCred = await acquireBrowserTailCredential(env, b3User, sessTailCommit, runTailCommit);
  assert.ok(tailCred);
  const tailImg = makeMedia("img_b3_tail_only");
  await registerPresignedAssetTicket(env, {
    userId: b3User,
    assetId: tailImg.asset_id,
    modality: "image",
    mimeType: "image/png",
    r2Key: tailImg.r2_key,
    fileSize: tailImg.file_size,
    filename: tailImg.filename || "img_b3_tail_only.png",
    origin: "generated"
  });
  const commitApiRes = await handleCommitSessionTurn(
    new Request(`https://nanomesh.local/api/session/${sessTailCommit}/commit`, {
      method: "POST",
      headers: {
        Cookie: `session=${b3Token}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        run_id: runTailCommit,
        client_commit_token: tailCred,
        final_output: "Browser tail output",
        output_asset_id: tailImg.asset_id
      })
    }),
    env,
    sessTailCommit
  );
  assert.equal(commitApiRes.status, 200);
  const commitApiJson = (await commitApiRes.json()) as any;
  assert.equal(commitApiJson.committed_run_id, runTailCommit);
  assert.deepEqual(commitApiJson.committed_generated_asset_ids, ["img_b3_tail_only"]);

  // /commit-retry returns committed_run_id & committed_generated_asset_ids
  const sessRetryCommit = "sess_b3_retry_commit_ids";
  const runRetryCommit = "run_b3_retry_commit_ids";
  const retryDag = makeSimpleDag("m_b3_cloud_retry");
  const retryEnv = buildB3Env(sessRetryCommit, "Cloud retry media commit");
  await acquireSessionExecutionLock(env, {
    userId: b3User,
    sessionId: sessRetryCommit,
    runId: runRetryCommit,
    clientOpId: "op_b3_retry_commit"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: runRetryCommit,
    userId: b3User,
    sessionId: sessRetryCommit,
    clientOpId: "op_b3_retry_commit",
    requestDigest: "dig_b3_retry_commit",
    planHash: await computePlanHash(retryDag, retryEnv),
    dag: retryDag,
    originalEnvelope: retryEnv,
    resolvedEnvelope: retryEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  const retryImg = makeMedia("img_b3_retry_only");
  await registerStagingGeneratedAsset(env, {
    userId: b3User,
    sessionId: sessRetryCommit,
    assetId: retryImg.asset_id,
    modality: "image",
    mimeType: "image/png",
    r2Key: retryImg.r2_key
  });
  await saveCloudTailResult(env, {
    userId: b3User,
    sessionId: sessRetryCommit,
    runId: runRetryCommit,
    finalOutput: "Retry output",
    generatedMedia: [retryImg],
    perceptualCacheUpdates: []
  });
  await markSessionAwaitingCommit(env, b3User, sessRetryCommit, runRetryCommit);
  const expireCommit = (session: string) =>
    db
      .prepare(
        "UPDATE chat_session_states SET lock_expires_at=datetime('now','-25 hours') WHERE user_id=? AND session_id=?"
      )
      .run(b3User, session);
  const resultFor = async (session: string, query: string) => {
    const response = await handleGetSessionRunResult(
      new Request(`https://nanomesh.local/api/session/${session}/run-result?${query}`, {
        headers: { Cookie: `session=${b3Token}` }
      }),
      env,
      session
    );
    assert.equal(response.status, 200);
    return (await response.json()) as any;
  };
  expireCommit(sessRetryCommit);
  const pendingResult = await resultFor(sessRetryCommit, "clientOpId=op_b3_retry_commit");
  assert.equal(pendingResult.status, "pending");
  assert.equal(pendingResult.state.awaiting_commit.run_id, runRetryCommit);
  assert.equal(pendingResult.state.awaiting_commit.can_retry_commit, true);
  const unrelated = makeMedia("expired-unrelated-staging");
  await registerStagingGeneratedAsset(env, {
    userId: b3User,
    sessionId: sessRetryCommit,
    assetId: unrelated.asset_id,
    modality: "image",
    mimeType: "image/png",
    r2Key: unrelated.r2_key
  });
  const maintenance = async (keys: string[]) =>
    worker.scheduled(
      { cron: "0 3 * * *" } as ScheduledEvent,
      {
        ...env,
        R2: {
          ...r2,
          list: async () => ({
            objects: keys.map((key) => ({ key, uploaded: new Date(Date.now() - 26 * 3600_000) })),
            truncated: false
          })
        } as unknown as R2Bucket
      },
      {} as ExecutionContext
    );
  await maintenance([retryImg.r2_key, unrelated.r2_key]);
  assert.ok(r2.objects.has(retryImg.r2_key));
  assert.equal(r2.objects.has(unrelated.r2_key), false);
  assert.equal((await resultFor(sessRetryCommit, "runId=" + runRetryCommit)).status, "pending");
  const retryApiRes = await handleCommitRetrySessionTurn(
    new Request(`https://nanomesh.local/api/session/${sessRetryCommit}/commit-retry`, {
      method: "POST",
      headers: {
        Cookie: `session=${b3Token}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ run_id: runRetryCommit })
    }),
    env,
    sessRetryCommit
  );
  assert.equal(retryApiRes.status, 200);
  const retryApiJson = (await retryApiRes.json()) as any;
  assert.equal(retryApiJson.committed_run_id, runRetryCommit);
  assert.deepEqual(retryApiJson.committed_generated_asset_ids, ["img_b3_retry_only"]);
  const retryMedia = (session: string, run: string, target = env) =>
    handleCommitRetrySessionTurn(
      new Request(`https://nanomesh.local/api/session/${session}/commit-retry`, {
        method: "POST",
        headers: {
          Cookie: `session=${b3Token}`,
          Origin: "https://nanomesh.local",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ run_id: run })
      }),
      target,
      session
    );
  assert.equal((await retryMedia(sessRetryCommit, runRetryCommit)).status, 200);
  const recovered = await resultFor(sessRetryCommit, "clientOpId=op_b3_retry_commit");
  assert.equal(recovered.status, "committed");
  assert.equal(recovered.generated_media[0].asset_id, retryImg.asset_id);
  assert.ok(r2.objects.has(retryImg.r2_key));
  for (const fault of ["gone", "empty", "outage", "takeover"]) {
    const sid = "pending-media-" + fault;
    const rid = "run-" + sid;
    const envelope = buildB3Env(sid, "Recover media");
    const pendingMedia = makeMedia("media-" + fault);
    await acquireSessionExecutionLock(env, {
      userId: b3User,
      sessionId: sid,
      runId: rid,
      clientOpId: rid
    });
    await registerAndFreezeDagRunPlan(env, {
      runId: rid,
      userId: b3User,
      sessionId: sid,
      clientOpId: rid,
      requestDigest: rid,
      planHash: await computePlanHash(retryDag, envelope),
      dag: retryDag,
      originalEnvelope: envelope,
      resolvedEnvelope: envelope,
      isReRun: false,
      expectedParentCommitId: null,
      expectedBaseRevision: null
    });
    await registerStagingGeneratedAsset(env, {
      userId: b3User,
      sessionId: sid,
      assetId: pendingMedia.asset_id,
      modality: "image",
      mimeType: "image/png",
      r2Key: pendingMedia.r2_key
    });
    await saveCloudTailResult(env, {
      userId: b3User,
      sessionId: sid,
      runId: rid,
      finalOutput: "Recovery",
      generatedMedia: [pendingMedia],
      perceptualCacheUpdates: []
    });
    assert.equal(await markSessionAwaitingCommit(env, b3User, sid, rid), true);
    expireCommit(sid);
    if (fault === "takeover") {
      assert.equal(
        (
          await acquireSessionExecutionLock(env, {
            userId: b3User,
            sessionId: sid,
            runId: rid + "-new",
            clientOpId: rid + "-new"
          })
        ).ok,
        true
      );
      assert.equal((await resultFor(sid, "runId=" + rid)).status, "failed");
      assert.equal((await retryMedia(sid, rid)).status, 409);
      continue;
    }
    if (fault === "gone") r2.objects.delete(pendingMedia.r2_key);
    if (fault === "empty") await env.R2.put(pendingMedia.r2_key, new Uint8Array());
    const retryResponse = await retryMedia(
      sid,
      rid,
      fault === "outage"
        ? {
            ...env,
            R2: {
              ...r2,
              get: async () => {
                throw new Error("temporary R2 outage");
              }
            } as unknown as R2Bucket
          }
        : env
    );
    const details = (await retryResponse.json()) as any;
    assert.equal(retryResponse.status, fault === "outage" ? 503 : 409);
    assert.equal(details.error, fault === "outage" ? "storage_error" : "asset_unavailable");
    assert.equal(details.can_retry_commit, fault === "outage");
    assert.equal(
      db
        .prepare("SELECT status FROM session_assets WHERE user_id=? AND asset_id=?")
        .get(b3User, pendingMedia.asset_id)?.status,
      "STAGING"
    );
    assert.equal(
      db.prepare("SELECT 1 FROM session_commits WHERE user_id=? AND session_id=?").get(b3User, sid),
      undefined
    );
    assert.equal(
      (await resultFor(sid, "runId=" + rid)).status,
      fault === "outage" ? "pending" : "failed"
    );
    if (fault === "outage") assert.equal((await retryMedia(sid, rid)).status, 200);
  }
  console.log(
    "  [PASS] Late media recovery: cleanup, operation lookup, retry, missing media, outage and takeover"
  );

  // -------------------------------------------------------------------------
  // 2. Browser standby failover receipt: cloud_1_fail -> cloud_2_fail -> browser_1_mid (success)
  //    AND frozen plan immutability + client model spoof resistance
  // -------------------------------------------------------------------------
  const mCloud1 = makeModel("cloud_1_fail", "edge", "@cf/test/cloud1_fail");
  const mCloud2 = makeModel("cloud_2_fail", "edge", "@cf/test/cloud2_fail");
  const mBrowser1 = makeModel("browser_1_mid", "browser", "onnx/browser1");
  const mCloud3 = makeModel("cloud_3_ok", "edge", "@cf/test/cloud3_ok");
  const mNode2Ok = makeModel("cloud_node2_ok", "edge", "@cf/test/node2_ok");

  const buildBrowserFailoverDag = (): InstantiatedDAG =>
    buildSampleDag({
      nodes: [
        {
          node_id: "node_1",
          stage_group: "evidence_prep",
          depends_on: ["__ORIGIN__"],
          role: {
            role_id: "role_1",
            name_zh: "节点1",
            name_en: "Node 1",
            in_modalities: ["text"],
            out_modalities: ["text"],
            in_degree: 0,
            out_degree: 1,
            requisition_tags: ["#general"]
          },
          selected_model: mCloud1,
          standby_models: [mCloud2, mBrowser1, mCloud3],
          score_details: {
            model: mCloud1,
            score: 1,
            sim: 1,
            concurrency_penalty: 0,
            specialist_score: 0
          },
          downgraded: false,
          claimed_assets: []
        },
        {
          node_id: "node_2",
          stage_group: "synthesis_output",
          depends_on: ["node_1"],
          role: {
            role_id: "role_2",
            name_zh: "节点2",
            name_en: "Node 2",
            in_modalities: ["text"],
            out_modalities: ["text"],
            in_degree: 1,
            out_degree: 0,
            requisition_tags: ["#general"]
          },
          selected_model: mNode2Ok,
          standby_models: [],
          score_details: {
            model: mNode2Ok,
            score: 1,
            sim: 1,
            concurrency_penalty: 0,
            specialist_score: 0
          },
          downgraded: false,
          claimed_assets: []
        }
      ]
    });

  const bfSess = "sess_b3_browser_standby_ok";
  const bfRun = "run_b3_browser_standby_ok";
  const bfDag = buildBrowserFailoverDag();
  const bfEnv = buildB3Env(bfSess, "Browser standby succeeds after two cloud failures");
  await acquireSessionExecutionLock(env, {
    userId: b3User,
    sessionId: bfSess,
    runId: bfRun,
    clientOpId: "op_b3_bf_ok"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: bfRun,
    userId: b3User,
    sessionId: bfSess,
    clientOpId: "op_b3_bf_ok",
    requestDigest: "dig_b3_bf_ok",
    planHash: await computePlanHash(bfDag, bfEnv),
    dag: bfDag,
    originalEnvelope: bfEnv,
    resolvedEnvelope: bfEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  await reservePhaseCredits(env, b3User, bfRun, "initial_stream", "initial", 1);

  const bfPhase1Env: Env = {
    ...env,
    AI: {
      run: async (endpoint: string) => {
        if (endpoint.includes("cloud1_fail") || endpoint.includes("cloud2_fail")) {
          throw new Error("Simulated cloud outage");
        }
        return { response: "Unexpected" };
      }
    } as any
  };
  const bfP1Stream = await executeDAGStream(bfPhase1Env, bfDag, bfEnv, {
    userId: b3User,
    sessionId: bfSess,
    runId: bfRun,
    hasPreDeducted: true,
    preDeductedCredits: 1,
    onSettlePhaseBilling: ({ phase, actualCost, reservedCredits, detailLabel }) =>
      settleOrQueueBillingPhase(env, {
        userId: b3User,
        runId: bfRun,
        phase,
        reservedCredits,
        actualCost,
        templateNameZh: detailLabel
      }),
    onStepOutputsPersist: (stepOutputs) => persistDagStepOutputs(env, bfRun, b3User, stepOutputs),
    clientCapabilities: { webgpu_handover_v3: true }
  });
  const bfP1Events = parseSseEvents(await new Response(bfP1Stream).text());
  const bfHandover = bfP1Events.find((e) => e.event === "dag_handover")?.data;
  assert.ok(bfHandover, "Phase 1 must emit dag_handover to browser_1_mid");
  assert.equal(bfHandover.model_id, "browser_1_mid");
  assert.equal(bfHandover.was_failover, true);
  assert.ok(Array.isArray(bfHandover.claimed_inputs));

  const bfPhase2Env: Env = {
    ...env,
    AI: {
      run: async (endpoint: string) => {
        if (endpoint.includes("node2_ok")) {
          return { response: "Final synthesis using browser_1_mid output" };
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      }
    } as any
  };
  const bfContRes = await handleChatContinue(
    new Request("https://nanomesh.local/api/chat/continue", {
      method: "POST",
      headers: {
        Cookie: `session=${b3Token}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        continuation_token: bfHandover.continuation_token,
        status: "success",
        model_id: "spoofed_client_model_id",
        output: "Browser standby node_1 result",
        envelope: bfEnv,
        capabilities: { webgpu_handover_v3: true }
      })
    }),
    bfPhase2Env
  );
  assert.equal(bfContRes.status, 200);
  const bfP2Events = parseSseEvents(await bfContRes.text());
  const bfResume = bfP2Events.find((e) => e.event === "dag_resume")?.data;
  assert.ok(bfResume, "Phase 2 must emit dag_resume");
  assert.equal(
    bfResume.completed_browser_node?.node_id,
    "node_1",
    "dag_resume must include completed_browser_node for node_1"
  );
  assert.equal(
    bfResume.completed_browser_node?.model_id,
    "browser_1_mid",
    "completed_browser_node.model_id must reflect server-dispatched browser_1_mid (not cloud_1_fail or spoofed client ID)"
  );
  assert.equal(bfResume.completed_browser_node?.was_failover, true);
  assert.equal(
    bfResume.nodes?.[0]?.selected_model?.model_id,
    "browser_1_mid",
    "dag_resume.nodes[0].selected_model must project server-verified browser_1_mid"
  );
  assert.equal(bfResume.nodes?.[0]?.was_failover, true);
  const bfComplete = bfP2Events.find((e) => e.event === "dag_complete")?.data;
  assert.equal(bfComplete?.state_committed, true);
  assert.deepEqual(bfComplete?.committed_generated_asset_ids, []);

  // Verify frozen DB dag_json was NEVER mutated
  const frozenPlanRow = db
    .prepare("SELECT dag_json FROM dag_run_plans WHERE run_id = ? AND user_id = ?")
    .get(bfRun, b3User) as { dag_json: string };
  const frozenPlan = JSON.parse(frozenPlanRow.dag_json) as InstantiatedDAG;
  assert.equal(
    frozenPlan.nodes[0].selected_model.model_id,
    "cloud_1_fail",
    "Frozen dag_run_plans.plan_json must keep original primary selected_model untouched"
  );
  assert.deepEqual(
    frozenPlan.nodes[0].standby_models.map((m) => m.model_id),
    ["cloud_2_fail", "browser_1_mid", "cloud_3_ok"],
    "Frozen standby_models order and versions must remain immutable"
  );

  // -------------------------------------------------------------------------
  // 3. Browser standby candidate_failed -> cloud_3_ok takeover preserves was_failover: true
  //    and emits NO completed_browser_node
  // -------------------------------------------------------------------------
  const bfFailSess = "sess_b3_browser_standby_fail";
  const bfFailRun = "run_b3_browser_standby_fail";
  const bfFailDag = buildBrowserFailoverDag();
  const bfFailEnv = buildB3Env(bfFailSess, "Browser standby fails then cloud_3_ok takes over");
  await acquireSessionExecutionLock(env, {
    userId: b3User,
    sessionId: bfFailSess,
    runId: bfFailRun,
    clientOpId: "op_b3_bf_fail"
  });
  await registerAndFreezeDagRunPlan(env, {
    runId: bfFailRun,
    userId: b3User,
    sessionId: bfFailSess,
    clientOpId: "op_b3_bf_fail",
    requestDigest: "dig_b3_bf_fail",
    planHash: await computePlanHash(bfFailDag, bfFailEnv),
    dag: bfFailDag,
    originalEnvelope: bfFailEnv,
    resolvedEnvelope: bfFailEnv,
    isReRun: false,
    expectedParentCommitId: null,
    expectedBaseRevision: null
  });
  await reservePhaseCredits(env, b3User, bfFailRun, "initial_stream", "initial", 1);

  const bfFailP1 = parseSseEvents(
    await new Response(
      await executeDAGStream(bfPhase1Env, bfFailDag, bfFailEnv, {
        userId: b3User,
        sessionId: bfFailSess,
        runId: bfFailRun,
        hasPreDeducted: true,
        preDeductedCredits: 1,
        onSettlePhaseBilling: ({ phase, actualCost, reservedCredits, detailLabel }) =>
          settleOrQueueBillingPhase(env, {
            userId: b3User,
            runId: bfFailRun,
            phase,
            reservedCredits,
            actualCost,
            templateNameZh: detailLabel
          }),
        onStepOutputsPersist: (stepOutputs) =>
          persistDagStepOutputs(env, bfFailRun, b3User, stepOutputs),
        clientCapabilities: { webgpu_handover_v3: true }
      })
    ).text()
  );
  const bfFailHandover = bfFailP1.find((e) => e.event === "dag_handover")?.data;
  assert.equal(bfFailHandover?.model_id, "browser_1_mid");

  const bfFailPhase2Env: Env = {
    ...env,
    AI: {
      run: async (endpoint: string) => {
        if (endpoint.includes("cloud3_ok")) return { response: "cloud_3_ok takeover result" };
        if (endpoint.includes("node2_ok")) return { response: "node2 final after cloud_3_ok" };
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      }
    } as any
  };
  const bfFailContRes = await handleChatContinue(
    new Request("https://nanomesh.local/api/chat/continue", {
      method: "POST",
      headers: {
        Cookie: `session=${b3Token}`,
        Origin: "https://nanomesh.local",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        continuation_token: bfFailHandover.continuation_token,
        status: "candidate_failed",
        failed_model_id: "browser_1_mid",
        envelope: bfFailEnv,
        capabilities: { webgpu_handover_v3: false }
      })
    }),
    bfFailPhase2Env
  );
  assert.equal(bfFailContRes.status, 200);
  const bfFailP2Events = parseSseEvents(await bfFailContRes.text());
  const bfFailResume = bfFailP2Events.find((e) => e.event === "dag_resume")?.data;
  const bfFailPlan = bfFailP2Events.find((e) => e.event === "dag_plan")?.data;
  assert.ok(
    bfFailPlan || bfFailResume,
    "Step-0 candidate_failed Phase 2 resumes via dag_plan (or dag_resume for step > 0)"
  );
  assert.equal(
    bfFailResume?.completed_browser_node,
    undefined,
    "candidate_failed must NOT emit completed_browser_node"
  );
  const node1Complete = bfFailP2Events.find(
    (e) => e.event === "node_complete" && e.data?.node_id === "node_1"
  )?.data;
  assert.ok(node1Complete, "node_1 must complete via cloud_3_ok");
  assert.equal(node1Complete.model_id, "cloud_3_ok");
  assert.equal(
    node1Complete.was_failover,
    true,
    "Cloud standby takeover after browser candidate_failed must preserve was_failover=true"
  );

  // -------------------------------------------------------------------------
  // 4. Authoritative round_index persistence across failures, revisions & legacy gaps
  // -------------------------------------------------------------------------
  const sessRound = "sess_b6_round_seq";
  const commitWithRound = async (opts: {
    sessionId: string;
    runId: string;
    roundIndex: number;
    isReRun?: boolean;
    baseCommitId?: string;
    expectedBaseRevision?: number | null;
    docAssetId?: string;
  }) => {
    const dag = makeSimpleDag();
    const sEnv: UnifiedProtocolEnvelope = {
      ...buildB3Env(opts.sessionId, `Prompt ${opts.runId}`),
      round_index: opts.roundIndex,
      assets_manifest: opts.docAssetId
        ? [
            {
              asset_id: opts.docAssetId,
              modality: "text_doc",
              in_memory_text: `Doc content for ${opts.docAssetId}`,
              mime_type: "text/plain",
              filename: `${opts.docAssetId}.txt`,
              file_size: 28,
              consumed: false,
              source_digest: `sha256_${opts.docAssetId}`,
              is_new: true
            }
          ]
        : []
    };
    const acq = await acquireSessionExecutionLock(env, {
      userId: b3User,
      sessionId: opts.sessionId,
      runId: opts.runId,
      clientOpId: `op_${opts.runId}`
    });
    assert.equal(acq.ok, true);
    await registerAndFreezeDagRunPlan(env, {
      runId: opts.runId,
      userId: b3User,
      sessionId: opts.sessionId,
      clientOpId: `op_${opts.runId}`,
      requestDigest: `dig_${opts.runId}`,
      planHash: await computePlanHash(dag, sEnv),
      dag,
      originalEnvelope: sEnv,
      resolvedEnvelope: sEnv,
      isReRun: !!opts.isReRun,
      baseCommitId: opts.baseCommitId,
      expectedParentCommitId: opts.isReRun ? null : (opts.baseCommitId ?? null),
      expectedBaseRevision: opts.expectedBaseRevision ?? null
    });
    const res = await commitAuthoritativeSessionTurn(env, {
      userId: b3User,
      sessionId: opts.sessionId,
      runId: opts.runId,
      envelope: sEnv,
      dag,
      finalOutput: `Output ${opts.runId}`,
      generatedMedia: [],
      perceptualCacheUpdates: [],
      authMode: "cloud",
      isReRun: !!opts.isReRun,
      baseCommitId: opts.baseCommitId,
      expectedParentCommitId: opts.isReRun ? null : (opts.baseCommitId ?? null),
      expectedBaseRevision: opts.expectedBaseRevision ?? null
    });
    assert.equal(res.ok, true, `Commit must succeed for ${opts.runId}: ${res.ok ? "" : res.code}`);
    return res;
  };

  await commitWithRound({
    sessionId: sessRound,
    runId: "run_b6_r1",
    roundIndex: 1,
    docAssetId: "doc_b6_r1"
  });

  // Failed run acquires lock & freezes plan, then aborts without committing
  const failRunId = "run_b6_r2_fail";
  const failDag = makeSimpleDag();
  const failEnv = { ...buildB3Env(sessRound, "Failed R2"), round_index: 2 };
  const acqFail = await acquireSessionExecutionLock(env, {
    userId: b3User,
    sessionId: sessRound,
    runId: failRunId,
    clientOpId: "op_b6_fail"
  });
  assert.equal(acqFail.ok, true);
  await registerAndFreezeDagRunPlan(env, {
    runId: failRunId,
    userId: b3User,
    sessionId: sessRound,
    clientOpId: "op_b6_fail",
    requestDigest: "dig_b6_fail",
    planHash: await computePlanHash(failDag, failEnv),
    dag: failDag,
    originalEnvelope: failEnv,
    resolvedEnvelope: failEnv,
    isReRun: false,
    expectedParentCommitId: "run_b6_r1",
    expectedBaseRevision: null
  });
  await finishRunWithoutCommit(env, {
    userId: b3User,
    sessionId: sessRound,
    runId: failRunId,
    outcome: "ABORTED",
    failureCode: "dag_error"
  });

  // Follow-up after failure commits as round_index = 2 (no jump to 3)
  await commitWithRound({
    sessionId: sessRound,
    runId: "run_b6_r2_ok",
    roundIndex: 2,
    baseCommitId: "run_b6_r1",
    docAssetId: "doc_b6_r2"
  });

  // Canvas revision on run_b6_r2_ok keeps round_index = 2 and bumps revision = 2
  await commitWithRound({
    sessionId: sessRound,
    runId: "run_b6_r2_rev2",
    roundIndex: 2,
    isReRun: true,
    baseCommitId: "run_b6_r2_ok",
    expectedBaseRevision: 1
  });

  // Next follow-up commits as round_index = 3
  await commitWithRound({
    sessionId: sessRound,
    runId: "run_b6_r3_ok",
    roundIndex: 3,
    baseCommitId: "run_b6_r2_ok"
  });

  const roundRows = db
    .prepare(
      "SELECT commit_id, round_index, revision FROM session_commits WHERE user_id = ? AND session_id = ? ORDER BY round_index ASC"
    )
    .all(b3User, sessRound) as Array<{
    commit_id: string;
    round_index: number;
    revision: number;
  }>;
  assert.deepEqual(
    roundRows.map((r) => ({ id: r.commit_id, round: r.round_index, rev: r.revision })),
    [
      { id: "run_b6_r1", round: 1, rev: 1 },
      { id: "run_b6_r2_ok", round: 2, rev: 2 },
      { id: "run_b6_r3_ok", round: 3, rev: 1 }
    ],
    "Failed run must not increment SQLite round_index; revisions must keep original round_index"
  );
  const introducedRounds = db
    .prepare(
      "SELECT asset_id, introduced_round FROM session_assets WHERE user_id = ? AND session_id = ? AND asset_id IN ('doc_b6_r1', 'doc_b6_r2') ORDER BY asset_id ASC"
    )
    .all(b3User, sessRound) as Array<{ asset_id: string; introduced_round: number }>;
  assert.deepEqual(
    introducedRounds.map((r) => ({ asset_id: r.asset_id, introduced_round: r.introduced_round })),
    [
      { asset_id: "doc_b6_r1", introduced_round: 1 },
      { asset_id: "doc_b6_r2", introduced_round: 2 }
    ]
  );

  // Legacy gap session (existing rounds 1, 3, 5) + missing/0 round_index -> maxExistingRound + 1 = 6
  const sessGap = "sess_b6_legacy_gap";
  await commitWithRound({ sessionId: sessGap, runId: "run_gap_1", roundIndex: 1 });
  await commitWithRound({
    sessionId: sessGap,
    runId: "run_gap_3",
    roundIndex: 3,
    baseCommitId: "run_gap_1"
  });
  await commitWithRound({
    sessionId: sessGap,
    runId: "run_gap_5",
    roundIndex: 5,
    baseCommitId: "run_gap_3"
  });
  await commitWithRound({
    sessionId: sessGap,
    runId: "run_gap_next",
    roundIndex: 0,
    baseCommitId: "run_gap_5",
    docAssetId: "doc_gap_next"
  });
  const gapNextRow = db
    .prepare(
      "SELECT round_index FROM session_commits WHERE user_id = ? AND session_id = ? AND commit_id = ?"
    )
    .get(b3User, sessGap, "run_gap_next") as { round_index: number };
  assert.equal(
    gapNextRow.round_index,
    6,
    "Missing/invalid round_index on legacy gapped session (1,3,5) must fall back to maxExistingRound + 1 = 6"
  );
  const gapAssetRow = db
    .prepare(
      "SELECT introduced_round FROM session_assets WHERE user_id = ? AND session_id = ? AND asset_id = ?"
    )
    .get(b3User, sessGap, "doc_gap_next") as { introduced_round: number };
  assert.equal(gapAssetRow.introduced_round, 6);

  // Batching regression: GET /api/session/:id/state?history_media=1 must execute all state + history-media reads in ONE DB.batch() roundtrip
  // (total 2 D1 RPCs: 1 for getSession users lookup + 1 DB.batch of 6 read queries), never transferring in_memory_text in public JSON.
  db.prepare(
    "UPDATE session_assets SET in_memory_text = ? WHERE user_id = ? AND session_id = ? AND asset_id = ?"
  ).run("INLINE_DOC_SECRET_BODY_42", b3User, sessGap, "doc_gap_next");
  let singleQueryCalls = 0;
  let batchCalls = 0;
  let batchStmtCount = 0;
  const countingDb = {
    prepare(sql: string) {
      const inner = (env.DB as any).prepare(sql);
      const wrapStmt = (st: any) => ({
        bind(...args: any[]) {
          return wrapStmt(st.bind(...args));
        },
        first(...args: any[]) {
          singleQueryCalls++;
          return st.first(...args);
        },
        all(...args: any[]) {
          singleQueryCalls++;
          return st.all(...args);
        },
        run(...args: any[]) {
          singleQueryCalls++;
          return st.run(...args);
        },
        _raw: st
      });
      return wrapStmt(inner);
    },
    async batch(stmts: any[]) {
      batchCalls++;
      batchStmtCount += stmts.length;
      return (env.DB as any).batch(stmts.map((s) => s._raw || s));
    }
  } as unknown as D1Database;
  const stateBatchRes = await handleGetSessionState(
    new Request(`https://nanomesh.local/api/session/${sessGap}/state?history_media=1`, {
      headers: { Cookie: `session=${b3Token}` }
    }),
    { ...env, DB: countingDb },
    sessGap
  );
  assert.equal(stateBatchRes.status, 200);
  assert.equal(
    singleQueryCalls,
    1,
    "Only getSession() users lookup should run as a standalone D1 query during /state?history_media=1"
  );
  assert.equal(
    batchCalls,
    1,
    "All session state + history_media reads must collapse into a single DB.batch() roundtrip"
  );
  assert.equal(batchStmtCount, 6, "Single DB.batch() should bundle all 6 read-only SELECTs");
  const stateBatchBody: any = await stateBatchRes.json();
  const docEntry = (stateBatchBody.session_asset_ledger || []).find(
    (a: any) => a.asset_id === "doc_gap_next"
  );
  assert.ok(docEntry, "Committed document asset must appear in public ledger");
  assert.equal(
    docEntry.has_text_body,
    true,
    "has_text_body must stay true when in_memory_text exists in D1"
  );
  assert.equal(
    docEntry.in_memory_text,
    undefined,
    "Public /state response must never expose raw in_memory_text"
  );
  assert.ok(
    stateBatchBody.history_generated_asset_ids_by_run &&
      typeof stateBatchBody.history_generated_asset_ids_by_run === "object",
    "history_generated_asset_ids_by_run must be populated from the batched dag_run_plans read"
  );

  console.log(
    "  ✓ Batch 3 & Round-Index SQLite Closure Regressions (Per-Run Revision Media Isolation, /commit & /commit-retry Run-Scoped Media IDs, Server-Verified Browser Standby Failover Receipt & Frozen Plan Immutability, Cloud Takeover was_failover, Authoritative Round Index Continuity, Legacy Gap Fallback & Batched /state Read): PASSED"
  );
}

runRealSqliteClosureSuite().catch((err) => {
  console.error("❌ Real SQLite Closure Test Failed:", err);
  process.exit(1);
});
