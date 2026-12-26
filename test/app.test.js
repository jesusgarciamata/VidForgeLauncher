import test from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/api-error.js";
import { notifyEnergyJob } from "../src/energy-webhook.js";
import { buildEnergyPayload, buildEnergyGermanPayload, VidForgeClient } from "../src/vidforge.js";
import { NocoDbClient } from "../src/nocodb.js";
import { ProjectOrchestrator, completionStatus, projectStartTimes } from "../src/orchestrator.js";

const record = {
  Id: 7,
  Title: "Energy title",
  Script: "Complete script",
  "Thumb Reference URL": "https://www.youtube.com/watch?v=example",
  Status: "Ready",
  VidForgeJobId: null,
};

async function waitFor(predicate, timeoutMs = 1_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("construye el payload Energy con los campos API y sin videoLengthMinutes", () => {
  const payload = buildEnergyPayload(record);
  assert.equal(payload.videoTitle, "Energy title");
  assert.equal(payload.customScript, "Complete script");
  assert.equal(payload.referenceThumbnailUrl, record["Thumb Reference URL"]);
  assert.equal(payload.language, "English");
  assert.equal(payload.voice.method, "fishAudio");
  assert.equal(payload.voice.provider, "fishAudio");
  assert.equal(payload.voice.model, "s3-pro-free");
  assert.equal(payload.voice.voiceId, "08c8788929b04e648b64830ca5b3d38f");
  assert.equal(payload.voice.voiceSettings.textNormalization, true);
  assert.equal("deliveryMode" in payload.voice.voiceSettings, false);
  assert.equal(payload.folderId, "1b57a0f5-1a6a-4191-9095-77e1a7814098");
  assert.equal("videoLengthMinutes" in payload, false);
  assert.equal("customScriptEnabled" in payload, false);
});

test("rechaza un registro incompleto antes de llamar VidForge", () => {
  assert.throws(
    () => buildEnergyPayload({ ...record, Script: "" }),
    /no tiene Script/,
  );
});

test("Energy-german envía el preset alemán y los datos de su propio registro", () => {
  const german = { ...record, Title: "Deutscher Titel", Script: "Deutsches Skript" };
  const payload = buildEnergyGermanPayload(german);
  assert.equal(payload.videoTitle, german.Title);
  assert.equal(payload.customScript, german.Script);
  assert.equal(payload.language, "German");
  assert.equal(payload.referenceThumbnailUrl, german["Thumb Reference URL"]);
  assert.equal(payload.generateThumbnail, true);
  assert.equal(payload.folderId, "d6c904b8-d819-48e5-b8be-9be5804c5e74");
  assert.equal(payload.voice.voiceId, "a20517d0d23048319e4ced960899187e");
  assert.equal(payload.voice.provider, "fishAudio");
  assert.equal(payload.voice.model, "s3-pro-free");
  assert.equal(payload.voice.voiceSettings.normalizeLoudness, true);
  assert.equal(payload.backgroundMusic, "off");
  assert.equal(payload.soundEffects, "off");
  assert.equal("payload" in payload, false);
  assert.equal("generationSettings" in payload, false);
  assert.equal("videoLengthMinutes" in payload, false);
  const noThumbnail = buildEnergyGermanPayload({ ...german, "Thumb Reference URL": "" });
  assert.equal(noThumbnail.referenceThumbnailUrl, null);
  assert.equal(noThumbnail.generateThumbnail, null);
});

test("forma el estado Done con día y mes", () => {
  assert.equal(
    completionStatus("America/Mexico_City", new Date("2026-11-15T18:00:00.000Z")),
    "Done 15/11",
  );
});

test("NocoDB v2 filtra Ready, ordena por Id y actualiza por PATCH", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if ((options?.method || "GET") === "PATCH") {
      return new Response('[{"Id":7}]', { status: 200 });
    }
    return new Response(JSON.stringify({ list: [record], pageInfo: {} }), { status: 200 });
  };

  try {
    const client = new NocoDbClient({
      baseUrl: "https://nocodb.example.com",
      token: "token",
      apiVersion: "v2",
      baseId: "base",
      tableId: "table",
      timeoutMs: 1_000,
    });
    assert.equal((await client.firstReady()).Id, 7);
    await client.updateRecord(7, { Status: "Processing", VidForgeJobId: "job-1" });

    const listUrl = new URL(requests[0].url);
    assert.equal(listUrl.pathname, "/api/v2/tables/table/records");
    assert.equal(listUrl.searchParams.get("where"), "(Status,eq,Ready)");
    assert.equal(listUrl.searchParams.get("sort"), "Id");
    assert.equal(requests[0].options.headers["xc-token"], "token");
    assert.equal((await client.recordById(7)).Id, 7);
    assert.equal(new URL(requests[2].url).searchParams.get("where"), "(Id,eq,7)");
    assert.deepEqual(JSON.parse(requests[1].options.body), [{
      Id: 7,
      Status: "Processing",
      VidForgeJobId: "job-1",
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NocoDB v3 usa baseId y separa id de fields", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if ((options?.method || "GET") === "PATCH") {
      return new Response('{"records":[{"id":7,"fields":{}}]}', { status: 200 });
    }
    return new Response(JSON.stringify({
      records: [{ id: 7, fields: { Title: "Energy", Status: "Ready" } }],
      next: null,
    }), { status: 200 });
  };

  try {
    const client = new NocoDbClient({
      baseUrl: "https://nocodb.example.com",
      token: "token",
      apiVersion: "v3",
      baseId: "base-1",
      tableId: "table-1",
      timeoutMs: 1_000,
    });
    const found = await client.firstReady();
    assert.equal(found.Id, 7);
    assert.equal(found.Title, "Energy");
    await client.updateRecord(7, { Status: "Processing" });
    assert.equal(new URL(requests[0].url).pathname, "/api/v3/data/base-1/table-1/records");
    assert.equal((await client.recordById(7)).Id, 7);
    assert.equal(await client.recordById(8), null);
    assert.deepEqual(JSON.parse(requests[1].options.body), [{
      id: 7,
      fields: { Status: "Processing" },
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("los desfases parten del mismo instante y se validan antes de iniciar el lote", () => {
  const ids = ["energy", "energy-german"];
  const now = Date.parse("2026-12-31T23:30:00Z");
  const times = projectStartTimes(ids, { energy: 2, "energy-german": 168 }, now);
  assert.equal(times.get("energy"), "2027-01-01T01:30:00.000Z");
  assert.equal(times.get("energy-german"), "2027-01-07T23:30:00.000Z");
  assert.equal(projectStartTimes(ids).get("energy"), null);
  assert.equal(projectStartTimes(ids, { energy: 0 }).get("energy"), null);
  for (const invalid of [-1, 0.5, "2", 169, null, true]) {
    assert.throws(() => projectStartTimes(ids, { energy: 1, "energy-german": invalid }), { status: 400 });
  }
  for (const invalid of [[], null, 1, { otro: 3 }]) {
    assert.throws(() => projectStartTimes(ids, invalid), { code: "invalid_delay" });
  }
});

test("Fish Audio s3-pro-free omite volume en los envíos de ambos proyectos", async (t) => {
  const voices = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    voices.push(JSON.parse(options.body).voice);
    return Response.json({ jobId: "test", status: "queued" });
  });
  for (const builder of [buildEnergyPayload, buildEnergyGermanPayload]) {
    const client = new VidForgeClient({ baseUrl: "https://vidforge.invalid", apiKey: "test" }, builder);
    await client.createJob(record);
    await client.createJob(record, new Date(Date.now() + 3_600_000).toISOString());
  }
  assert.equal(voices.length, 4);
  for (const voice of voices) {
    assert.equal(voice.model, "s3-pro-free");
    assert.equal(Object.hasOwn(voice.voiceSettings, "volume"), false);
    assert.equal(voice.voiceSettings.normalizeLoudness, true);
  }
});

test("VidForge recibe startAt en la raíz solo si hay desfase, para ambos presets", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    bodies.push(JSON.parse(options.body));
    return Response.json({ jobId: "job-1", status: "queued" });
  });
  const time = new Date(Date.now() + 3_600_000).toISOString();
  for (const builder of [buildEnergyPayload, buildEnergyGermanPayload]) {
    const client = new VidForgeClient({ baseUrl: "https://vidforge.invalid", apiKey: "test" }, builder);
    await client.createJob(record, time);
    await client.createJob(record, null);
    assert.deepEqual(bodies.shift(), { ...builder(record), startAt: time });
    assert.deepEqual(bodies.shift(), builder(record));
  }
});

test("solo se programa el primer Ready y reiniciar conserva la hora sin reenviar el job ni el webhook", async (t) => {
  const records = [{ ...record }, { ...record, Id: 8 }];
  const store = memoryStore();
  const calls = [];
  let notices = 0;
  t.mock.method(console, "log", () => {});
  const startAt = new Date(Date.now() + 7_200_000).toISOString();
  let next = { status: "queued" };
  const vidforge = {
    async createJob(item, time) {
      calls.push([item.Id, time]);
      return { jobId: "job-" + item.Id, status: "queued", scheduledStartAt: time };
    },
    async getJob(id) { return { id, ...next }; },
  };
  const spawn = () => {
    const project = new ProjectOrchestrator({
      store, nocodb: fakeNoco(records), vidforge, pollIntervalMs: 300_000, timezone: "America/Mexico_City",
      async onJobCreated() { notices++; return 204; },
    });
    t.after(() => project.shutdown());
    return project;
  };
  const first = spawn();
  await first.start(startAt);
  await waitFor(() => first.timer);
  first.shutdown();
  assert.equal(records[0].Status, "Processing");
  assert.equal(records[1].Status, "Ready");
  const restored = spawn();
  await restored.init();
  await waitFor(() => restored.timer);
  await restored.poll();
  assert.equal(restored.publicState().scheduledStartAt, startAt);
  assert.equal(notices, 1);
  assert.deepEqual(calls, [[7, startAt]]);
  next = { status: "running" };
  await restored.poll();
  assert.equal(restored.publicState().scheduledStartAt, null);
  next = { status: "completed" };
  await restored.poll();
  await waitFor(() => restored.state.jobId === "job-8" && !restored.busy);
  assert.deepEqual(calls, [[7, startAt], [8, null]]);
  assert.equal(notices, 2);
});

function memoryStore() {
  let value = null;
  return {
    async load() { return value; },
    async save(next) { value = structuredClone(next); },
  };
}

function fakeNoco(records) {
  return {
    async recordById(id) {
      return records.find((item) => item.Id === id) || null;
    },
    async firstReady() {
      return records.filter((item) => item.Status === "Ready").sort((a, b) => a.Id - b.Id)[0] || null;
    },
    async firstProcessing() {
      return records.filter((item) => item.Status === "Processing").sort((a, b) => a.Id - b.Id)[0] || null;
    },
    async updateRecord(id, fields) {
      Object.assign(records.find((item) => item.Id === id), fields);
    },
  };
}

test("Energy usa GET sin parámetros ni cuerpo y Basic Auth para n8n", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 204 });
  });
  const status = await notifyEnergyJob({ username: "demo", password: "clave:con espacios" });
  assert.equal(status, 204);
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, "https://n8n.n8ngsus.uk/webhook/1391c625-0406-4caf-b0f7-9f2ea9ae402c");
  assert.equal(options.method, "GET");
  assert.equal(options.body, undefined);
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.Authorization, "Basic " + Buffer.from("demo:clave:con espacios").toString("base64"));
});

test("cada nueva alta avisa tras guardar el ID, sin bloquear la cola aunque n8n tarde o falle", async (t) => {
  const { records, created, store, nocodb, vidforge } = cancellationFixture("completed");
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  const calls = [];
  const pending = Promise.withResolvers();
  const project = new ProjectOrchestrator({
    store, nocodb, vidforge, pollIntervalMs: 300_000, timezone: "America/Mexico_City",
    async onJobCreated() {
      const saved = await store.load();
      calls.push(saved.project.jobId);
      if (calls.length === 1) return pending.promise;
      throw new Error("detalle privado");
    },
  });
  t.after(() => project.shutdown());
  await project.start();
  await waitFor(() => project.state.phase === "monitoring");
  assert.deepEqual(calls, ["job-1"]);
  assert.equal(records[0].Status, "Processing");
  pending.resolve(401);
  await project.poll();
  await waitFor(() => project.state.phase === "monitoring" && warnings.length === 2);
  assert.deepEqual(calls, ["job-1", "job-2"]);
  assert.deepEqual(created, [7, 8]);
  assert.match(warnings[0], /HTTP 401/);
  assert.doesNotMatch(warnings[1], /detalle privado/);
  assert.equal(records[1].Status, "Processing");
  assert.equal(project.state.halted, false);
});

test("sin aviso al fallar la creación o recuperar un job tras reinicio", async (t) => {
  for (const phase of ["starting", "syncing", "monitoring"]) {
    const { store, nocodb, vidforge, records } = cancellationFixture();
    const calls = [];
    const project = new ProjectOrchestrator({
      store, nocodb, vidforge, pollIntervalMs: 300_000,
      async onJobCreated() { calls.push(true); return 200; },
    });
    t.after(() => project.shutdown());
    if (phase === "starting") {
      vidforge.createJob = async () => { throw new Error("VidForge rechazó el envío"); };
      await project.start();
      await waitFor(() => project.state.halted);
      assert.equal(records[0].Status, "Failed");
    } else {
      await store.save({ project: { id: "energy", phase, queueActive: true, recordId: 7, jobId: "old" } });
      await project.init();
      await waitFor(() => project.timer);
      assert.equal(project.state.jobId, "old");
    }
    assert.deepEqual(calls, []);
  }
});

function cancellationFixture(status = "canceled") {
  const records = [{ ...record }, { ...record, Id: 8, Title: "Second" }];
  const created = [];
  const store = memoryStore();
  const nocodb = fakeNoco(records);
  const vidforge = {
    async createJob(next) {
      created.push(next.Id);
      return { jobId: `job-${created.length}`, status: "running" };
    },
    async getJob(id) { return { id, status }; },
  };
  const spawn = () => new ProjectOrchestrator({ nocodb, vidforge, store, pollIntervalMs: 300_000 });
  return { records, created, store, nocodb, vidforge, spawn };
}

async function missingJobFixture() {
  const fixture = cancellationFixture("failed");
  const { store, records, vidforge, spawn } = fixture;
  Object.assign(records[0], { Status: "Failed", VidForgeJobId: "old" });
  await store.save({ version: 1, project: {
    id: "energy", phase: "halted", halted: true, stopReason: "terminal",
    recordId: 7, jobId: "old", jobStatus: "failed",
  } });
  vidforge.getJob = async (id) => {
    assert.equal(id, "old");
    throw new ApiError("HTTP 404", { status: 404, body: { error: "Job not found" } });
  };
  const project = spawn();
  await project.init();
  return { ...fixture, project };
}

for (const action of ["checkHaltedJob", "retry"]) {
  test(`${action} detecta un job eliminado y permite descartarlo sin avanzar tras un reinicio`, async (t) => {
    const { project, records, created, spawn, store } = await missingJobFixture();
    await assert.rejects(project.discardMissingJob("old"), { code: "no_missing_job" });
    await project[action]();
    assert.equal(project.publicState().canDiscardJob, true);
    await assert.rejects(project.start(), { code: "project_halted" });
    await assert.rejects(project.retry(), { code: "missing_job" });
    const restored = spawn();
    t.after(() => restored.shutdown());
    await restored.init();
    await assert.rejects(restored.discardMissingJob("otro"), { code: "no_missing_job" });
    const result = await restored.discardMissingJob("old");
    assert.equal(result.phase, "idle");
    assert.equal(result.busy, false);
    assert.equal(result.queueActive, false);
    assert.equal(result.canDiscardJob, false);
    assert.equal((await store.load()).project.halted, false);
    assert.equal(records[0].Status, "Failed");
    assert.equal(records[0].VidForgeJobId, "old");
    assert.equal(records[1].Status, "Ready");
    assert.deepEqual(created, []);
    await assert.rejects(restored.discardMissingJob("old"), { code: "no_missing_job" });
    await restored.start();
    await waitFor(() => restored.state.phase === "monitoring");
    assert.deepEqual(created, [8]);
  });
}

test("el monitoreo detiene la cola ante un job eliminado y el descarte sincroniza Processing", async (t) => {
  const { spawn, records, created, vidforge, nocodb } = cancellationFixture();
  const project = spawn();
  t.after(() => project.shutdown());
  await project.start();
  await waitFor(() => project.state.phase === "monitoring");
  vidforge.getJob = async () => {
    throw new ApiError("HTTP 404", { status: 404, body: { error: "Job not found" } });
  };
  await project.poll();
  assert.equal(project.timer, null);
  assert.equal(project.publicState().canDiscardJob, true);
  assert.equal(records[0].Status, "Processing");
  const update = nocodb.updateRecord;
  nocodb.updateRecord = async () => { throw new Error("NocoDB no disponible"); };
  await assert.rejects(project.discardMissingJob("job-1"), /NocoDB no disponible/);
  assert.equal(project.state.halted, true);
  nocodb.updateRecord = update;
  await project.discardMissingJob("job-1");
  assert.equal(records[0].Status, "Failed");
  assert.equal(records[0].VidForgeJobId, "job-1");
  assert.deepEqual(created, [7]);
});

test("un 404 genérico, un fallo de red o un job que reapareció impiden el descarte", async () => {
  const { project, vidforge, nocodb } = await missingJobFixture();
  nocodb.recordById = async () => assert.fail("No se debe tocar NocoDB");
  const missing = vidforge.getJob;
  for (const status of [404, 403, 500, 0]) {
    vidforge.getJob = async () => { throw new ApiError("Error", { status, body: { error: "Not Found" } }); };
    await assert.rejects(project.checkHaltedJob(), { status });
    assert.equal(project.publicState().canDiscardJob, false);
  }
  vidforge.getJob = missing;
  await project.checkHaltedJob();
  vidforge.getJob = async () => { throw new ApiError("Error de red"); };
  await assert.rejects(project.discardMissingJob("old"), /Error de red/);
  vidforge.getJob = async (id) => ({ id, status: "running" });
  await assert.rejects(project.discardMissingJob("old"), { code: "job_exists" });
  assert.equal(project.publicState().canDiscardJob, false);
  assert.equal(project.state.halted, true);
});

test("descartar respeta cambios manuales en NocoDB y registros eliminados", async () => {
  for (const changes of [{ Status: "Done 15/11" }, { Status: "Ready" }, { Status: "Processing", VidForgeJobId: "otro" }, null]) {
    const { project, records, created } = await missingJobFixture();
    if (changes) Object.assign(records[0], changes);
    else records.shift();
    const before = structuredClone(records);
    await project.checkHaltedJob();
    await project.discardMissingJob("old");
    assert.deepEqual(records, before);
    assert.equal(project.state.phase, "idle");
    assert.deepEqual(created, []);
  }
});

for (const status of ["canceled", "cancelled"]) {
  test(`${status} detiene la cola y la confirmación solo habilita Iniciar, incluso tras reiniciar`, async (t) => {
    const { records, created, store, spawn } = cancellationFixture(status);
    const project = spawn();
    t.after(() => project.shutdown());
    await project.start();
    await waitFor(() => project.state.phase === "monitoring");
    await project.poll();
    assert.equal(project.timer, null);
    assert.equal(project.publicState().canConfirmCancellation, true);
    await assert.rejects(project.start(), { code: "project_halted" });
    assert.equal(records[0].Status, "Failed");
    assert.equal(records[0].VidForgeJobId, "job-1");

    const restored = spawn();
    t.after(() => restored.shutdown());
    await restored.init();
    const result = await restored.confirmCancellation("job-1");
    assert.equal(result.phase, "idle");
    assert.equal(result.queueActive, false);
    assert.equal(result.busy, false);
    assert.equal(result.canConfirmCancellation, false);
    assert.equal((await store.load()).project.halted, false);
    await assert.rejects(restored.confirmCancellation("job-1"), { code: "no_cancellation" });
    assert.equal(records[0].VidForgeJobId, "job-1");
    assert.equal(records[0].Status, "Failed");
    assert.equal(records[1].Status, "Ready");
    assert.deepEqual(created, [7]);

    await restored.start();
    await waitFor(() => restored.state.phase === "monitoring");
    assert.deepEqual(created, [7, 8]);
  });
}

test("una cancelación persiste aunque NocoDB falle y se sincroniza al confirmar", async (t) => {
  const { records, created, store, nocodb, spawn } = cancellationFixture();
  const project = spawn();
  t.after(() => project.shutdown());
  await project.start();
  await waitFor(() => project.state.phase === "monitoring");
  const update = nocodb.updateRecord;
  nocodb.updateRecord = async () => { throw new Error("NocoDB no disponible"); };
  await project.poll();
  assert.equal((await store.load()).project.halted, true);
  assert.equal(project.timer, null);
  await assert.rejects(project.confirmCancellation("job-1"), /NocoDB no disponible/);
  assert.equal(project.state.halted, true);
  assert.equal(records[0].Status, "Processing");
  nocodb.updateRecord = update;
  await project.confirmCancellation("job-1");
  assert.equal(records[0].Status, "Failed");
  assert.deepEqual(created, [7]);
});

test("rechaza una confirmación obsoleta, un cambio en VidForge o un registro reasignado", async () => {
  const { records, created, store, vidforge, spawn } = cancellationFixture();
  Object.assign(records[0], { Status: "Failed", VidForgeJobId: "job-1" });
  await store.save({ version: 1, project: {
    id: "energy", phase: "halted", halted: true, stopReason: "terminal",
    recordId: 7, jobId: "job-1", jobStatus: "canceled",
  } });
  const project = spawn();
  await project.init();
  await assert.rejects(project.confirmCancellation("otro"), { code: "no_cancellation" });
  for (const status of ["running", "queued", "failed", "completed"]) {
    vidforge.getJob = async (id) => ({ id, status });
    await assert.rejects(project.confirmCancellation("job-1"), { code: "cancellation_unconfirmed" });
  }
  vidforge.getJob = async (id) => ({ id, status: "canceled" });
  Object.assign(records[0], { Status: "Processing", VidForgeJobId: "job-nuevo" });
  await assert.rejects(project.confirmCancellation("job-1"), { code: "record_conflict" });
  assert.equal(records[0].Status, "Processing");
  assert.equal(records[0].VidForgeJobId, "job-nuevo");
  assert.equal(project.state.halted, true);
  assert.deepEqual(created, []);
});

test("completa un job y continúa hasta que no existan Ready", async () => {
  const records = [{ ...record }];
  const orchestrator = new ProjectOrchestrator({
    nocodb: fakeNoco(records),
    vidforge: {
      async createJob() { return { jobId: "job-1", status: "queued" }; },
      async getJob() { return { id: "job-1", status: "completed" }; },
    },
    store: memoryStore(),
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });

  try {
    await orchestrator.start();
    await waitFor(() => orchestrator.state.phase === "monitoring");
    await orchestrator.poll();
    await waitFor(() => orchestrator.state.phase === "idle");
    assert.match(records[0].Status, /^Done \d{2}\/\d{2}$/);
    assert.equal(records[0].VidForgeJobId, "job-1");
  } finally {
    orchestrator.shutdown();
  }
});

test("failed detiene la cola y no procesa el siguiente Ready", async () => {
  const records = [{ ...record }, { ...record, Id: 8, Title: "Second" }];
  let created = 0;
  const orchestrator = new ProjectOrchestrator({
    nocodb: fakeNoco(records),
    vidforge: {
      async createJob() {
        created += 1;
        return { jobId: "job-1", status: "queued" };
      },
      async getJob() { return { id: "job-1", status: "failed" }; },
    },
    store: memoryStore(),
    pollIntervalMs: 60_000,
    timezone: "America/Mexico_City",
  });

  try {
    await orchestrator.start();
    await waitFor(() => orchestrator.state.phase === "monitoring");
    await orchestrator.poll();
    assert.equal(orchestrator.state.halted, true);
    assert.equal(records[0].Status, "Failed");
    assert.equal(records[1].Status, "Ready");
    assert.equal(created, 1);
  } finally {
    orchestrator.shutdown();
  }
});

for (const action of ["checkHaltedJob", "retry"]) {
  test(`${action} reconoce un job completado manualmente y habilita Iniciar`, async () => {
    const records = [
      { ...record, Status: "Failed", VidForgeJobId: "job-1" },
      { ...record, Id: 8, Title: "Second" },
    ];
    const store = memoryStore();
    await store.save({
      version: 1,
      project: {
        id: "energy",
        phase: "halted",
        halted: true,
        stopReason: "terminal",
        recordId: 7,
        jobId: "job-1",
        jobStatus: "failed",
      },
    });
    const created = [];
    let status = "failed";
    const orchestrator = new ProjectOrchestrator({
      nocodb: fakeNoco(records),
      vidforge: {
        async getJob(id) {
          assert.equal(id, "job-1");
          return { id, status, completedAt: "2026-12-04T03:00:00.000Z" };
        },
        async retryJob() { assert.fail("No debe reintentar un job completado"); },
        async createJob(next) {
          created.push(next.Id);
          return { jobId: "job-2", status: "queued" };
        },
      },
      store,
      pollIntervalMs: 60_000,
      timezone: "America/Mexico_City",
    });

    try {
      await orchestrator.init();
      await orchestrator.checkHaltedJob();
      assert.equal(orchestrator.publicState().halted, true);
      assert.equal(records[0].Status, "Failed");

      status = "completed";
      await orchestrator[action]();
      assert.equal(records[0].Status, "Done 03/12");
      assert.equal(records[0].VidForgeJobId, "job-1");
      assert.equal(records[1].Status, "Ready");
      assert.deepEqual(created, []);
      assert.equal((await store.load()).project.halted, false);

      await orchestrator.start();
      await waitFor(() => orchestrator.state.phase === "monitoring");
      assert.deepEqual(created, [8]);
    } finally {
      orchestrator.shutdown();
    }
  });
}
