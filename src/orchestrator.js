import { ApiError } from "./api-error.js";

const WAITING_STATUSES = new Set(["queued", "running"]);
const CANCELED_STATUSES = new Set(["canceled", "cancelled"]);
const FAILED_STATUSES = new Set(["failed", ...CANCELED_STATUSES]);

function isoNow() {
  return new Date().toISOString();
}

function completionStatus(timezone, date = new Date()) {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    day: "2-digit",
    month: "2-digit",
  }).format(date);
  return `Done ${formatted}`;
}

function jobStatus(job) {
  return String(job?.status || "").trim().toLowerCase();
}

// Valida la selección completa antes de iniciar ningún proyecto. Todos los
// desfases se calculan desde el mismo instante, incluso si NocoDB tarda.
export function projectStartTimes(ids, delayHours = {}, now = Date.now()) {
  if (!delayHours || typeof delayHours !== "object" || Array.isArray(delayHours) ||
      Object.keys(delayHours).some((id) => !ids.includes(id))) {
    throw new ApiError("Los desfases deben corresponder a los proyectos seleccionados", {
      status: 400, code: "invalid_delay",
    });
  }
  return new Map(ids.map((id) => {
    const hours = Object.hasOwn(delayHours, id) ? delayHours[id] : 0;
    if (!Number.isInteger(hours) || hours < 0 || hours > 168) {
      throw new ApiError(`El desfase de ${id} debe ser de 0 a 168 horas enteras`, {
        status: 400, code: "invalid_delay",
      });
    }
    return [id, hours ? new Date(now + hours * 3_600_000).toISOString() : null];
  }));
}

export class ProjectOrchestrator {
  constructor({ id = "energy", name = "Energy", nocodb, vidforge, store, pollIntervalMs, timezone, onJobCreated }) {
    this.id = id;
    this.name = name;
    this.nocodb = nocodb;
    this.vidforge = vidforge;
    this.onJobCreated = onJobCreated;
    this.store = store;
    this.pollIntervalMs = pollIntervalMs;
    this.timezone = timezone;
    this.timer = null;
    this.busy = false;
    this.state = this.emptyState();
  }

  emptyState() {
    return {
      id: this.id,
      name: this.name,
      phase: "idle",
      queueActive: false,
      halted: false,
      stopReason: null,
      message: "Listo para iniciar",
      recordId: null,
      title: null,
      jobId: null,
      jobStatus: null,
      requestedStartAt: null,
      scheduledStartAt: null,
      lastCheckedAt: null,
      nextCheckAt: null,
      error: null,
      updatedAt: isoNow(),
    };
  }

  publicState() {
    const { halted, jobStatus, recordId, jobId } = this.state;
    const hasStoppedJob = halted && recordId != null && Boolean(jobId);
    const canConfirmCancellation = hasStoppedJob && CANCELED_STATUSES.has(jobStatus);
    const canDiscardJob = hasStoppedJob && this.state.stopReason === "missing" && jobStatus === "missing";
    return { ...this.state, busy: this.busy, canConfirmCancellation, canDiscardJob };
  }

  async persist(state = this.state) {
    state.updatedAt = isoNow();
    await this.store.save({ version: 1, project: state, updatedAt: state.updatedAt });
  }

  async init() {
    const saved = await this.store.load();
    if (saved?.project?.id === this.id) {
      this.state = { ...this.emptyState(), ...saved.project, name: this.name };
    }

    if (this.state.halted) return;
    if (this.state.queueActive) {
      this.defer(() => this.runLoop(), 0);
      return;
    }

    try {
      const processing = await this.nocodb.firstProcessing();
      if (processing) {
        const jobId = String(processing.VidForgeJobId || "").trim();
        if (!jobId) {
          await this.halt("El registro Processing no tiene VidForgeJobId", "operational", processing);
          return;
        }
        this.state = {
          ...this.emptyState(),
          phase: "monitoring",
          queueActive: true,
          message: "Monitoreo recuperado después del reinicio",
          recordId: processing.Id,
          title: processing.Title || null,
          jobId,
          jobStatus: "unknown",
        };
        await this.persist();
        this.schedulePoll(0);
      }
    } catch (error) {
      await this.halt(`No se pudo recuperar el estado: ${error.message}`, "operational");
    }
  }

  async start(startAt = null) {
    if (this.busy || this.state.queueActive) {
      throw new ApiError(`${this.name} ya está en ejecución`, { status: 409, code: "already_running" });
    }
    if (this.state.halted) {
      throw new ApiError(`${this.name} está detenido. Verifica el job en VidForge o usa Reintentar`, {
        status: 409,
        code: "project_halted",
      });
    }

    this.busy = true;
    const starting = {
      ...this.state,
      queueActive: true,
      phase: "starting",
      requestedStartAt: startAt,
      scheduledStartAt: null,
      message: "Buscando el primer registro Ready",
      error: null,
    };
    try {
      await this.persist(starting);
      this.state = starting;
    } finally {
      this.busy = false;
    }
    this.defer(() => this.runLoop(), 0);
    return this.publicState();
  }

  async runLoop() {
    if (this.busy || !this.state.queueActive || this.state.halted) return;
    this.busy = true;
    try {
      if (this.state.jobId && ["syncing", "monitoring"].includes(this.state.phase)) {
        if (this.state.phase === "syncing") {
          await this.nocodb.updateRecord(this.state.recordId, {
            Status: "Processing",
            VidForgeJobId: this.state.jobId,
          });
          this.state.phase = "monitoring";
          this.state.message = "Job creado. Esperando el siguiente control";
          await this.persist();
        }
        this.schedulePoll(this.pollIntervalMs);
        return;
      }

      const processing = await this.nocodb.firstProcessing();
      if (processing) {
        const jobId = String(processing.VidForgeJobId || "").trim();
        if (!jobId) {
          await this.halt("El registro Processing no tiene VidForgeJobId", "operational", processing);
          return;
        }
        this.state = {
          ...this.state,
          phase: "monitoring",
          recordId: processing.Id,
          title: processing.Title || null,
          jobId,
          jobStatus: "unknown",
          requestedStartAt: null,
          scheduledStartAt: null,
          message: "Continuando el job que ya estaba Processing",
          error: null,
        };
        await this.persist();
        this.schedulePoll(0);
        return;
      }

      const record = await this.nocodb.firstReady();
      if (!record) {
        await this.finishQueue("No quedan registros Ready");
        return;
      }

      this.state = {
        ...this.state,
        phase: "creating",
        recordId: record.Id,
        title: record.Title || null,
        jobId: null,
        jobStatus: null,
        message: "Creando job en VidForge",
        error: null,
      };
      await this.persist();

      let created;
      try {
        created = await this.vidforge.createJob(record, this.state.requestedStartAt);
      } catch (error) {
        try {
          await this.nocodb.updateRecord(record.Id, { Status: "Failed" });
        } catch (updateError) {
          error.message = `${error.message}. Tampoco se pudo marcar Failed: ${updateError.message}`;
        }
        await this.halt(error.message, "submission", record);
        return;
      }

      this.state.phase = "syncing";
      this.state.jobId = created.jobId;
      this.state.jobStatus = created.status || "queued";
      this.state.scheduledStartAt = created.scheduledStartAt || null;
      this.state.requestedStartAt = null;
      this.state.message = "VidForge aceptó el job. Actualizando NocoDB";
      await this.persist();

      // Solo al crear un job nuevo. La recuperación de "syncing" no repite el aviso.
      if (this.onJobCreated) void this.notifyJobCreated(created.jobId);
      await this.nocodb.updateRecord(record.Id, {
        Status: "Processing",
        VidForgeJobId: created.jobId,
      });

      this.state.phase = "monitoring";
      this.state.message = "Job creado. Próxima consulta programada";
      await this.persist();
      this.schedulePoll(this.pollIntervalMs);
    } catch (error) {
      await this.halt(error.message, "operational");
    } finally {
      this.busy = false;
    }
  }

  async notifyJobCreated(jobId) {
    const label = `[${this.name}] Webhook n8n para job ${jobId}`;
    try {
      const status = await this.onJobCreated();
      if (status >= 200 && status < 300) {
        console.log(`${label} recibió HTTP ${status}`);
      } else {
        console.warn(`${label} falló con HTTP ${status}`);
      }
    } catch (error) {
      const reason = error?.name === "TimeoutError" ? "tiempo de espera agotado" : "error de conexión";
      console.warn(`${label} falló por ${reason}`);
    }
  }

  schedulePoll(delayMs) {
    if (this.timer) clearTimeout(this.timer);
    const next = new Date(Date.now() + delayMs);
    this.state.nextCheckAt = next.toISOString();
    this.persist().catch((error) => {
      console.error("No se pudo guardar nextCheckAt", error);
    });
    this.timer = setTimeout(() => {
      this.timer = null;
      this.poll().catch((error) => console.error("Error de polling", error));
    }, delayMs);
  }

  // Solo un 404 explícito al consultar este job permite ofrecer el descarte.
  async readTrackedJob() {
    let job;
    try {
      job = await this.vidforge.getJob(this.state.jobId);
    } catch (error) {
      if (error.status !== 404 || !/^job not found\.?$/i.test(String(error.body?.error || "").trim())) {
        throw error;
      }
      if (!this.publicState().canDiscardJob) {
        this.state.jobStatus = "missing";
        this.state.lastCheckedAt = isoNow();
        await this.halt("VidForge no encuentra este job. Si lo eliminaste, puedes descartarlo para liberar el proyecto.", "missing");
      }
      return null;
    }
    if (!job || (job.id != null && job.id !== this.state.jobId)) {
      throw new ApiError("VidForge devolvió una respuesta inválida para el job solicitado", { code: "invalid_job" });
    }
    return job;
  }

  async poll() {
    if (this.busy || !this.state.queueActive || this.state.halted || !this.state.jobId) return;
    this.busy = true;
    try {
      const job = await this.readTrackedJob();
      if (!job) return;
      const status = jobStatus(job);
      this.state.lastCheckedAt = isoNow();
      this.state.nextCheckAt = null;
      this.state.jobStatus = status || "unknown";
      if (status !== "queued") {
        this.state.scheduledStartAt = null;
      } else if (Object.hasOwn(job, "scheduledStartAt")) {
        this.state.scheduledStartAt = job.scheduledStartAt || null;
      }
      this.state.error = null;

      if (WAITING_STATUSES.has(status)) {
        this.state.message = `VidForge: ${status}. Próxima consulta en 5 minutos`;
        await this.persist();
        this.schedulePoll(this.pollIntervalMs);
        return;
      }

      if (status === "completed") {
        this.state.phase = "completing";
        this.state.message = "Job completado. Actualizando NocoDB";
        await this.persist();
        await this.nocodb.updateRecord(this.state.recordId, {
          Status: completionStatus(this.timezone),
        });

        this.state.phase = "advancing";
        this.state.message = "Job finalizado. Buscando el siguiente Ready";
        this.state.recordId = null;
        this.state.title = null;
        this.state.jobId = null;
        this.state.jobStatus = null;
        await this.persist();
        this.defer(() => this.runLoop(), 0);
        return;
      }

      if (CANCELED_STATUSES.has(status)) {
        // La cancelación debe sobrevivir incluso si NocoDB no está disponible.
        await this.halt("Job cancelado en VidForge. Confirma la cancelación para liberar el proyecto.", "terminal");
        await this.syncCanceledRecord();
        return;
      }

      if (status === "failed") {
        await this.nocodb.updateRecord(this.state.recordId, { Status: "Failed" });
        await this.halt(`VidForge terminó con estado ${status}. No se procesará el siguiente registro`, "terminal");
        return;
      }

      await this.halt(`VidForge devolvió un estado no reconocido: ${status || "vacío"}`, "operational");
    } catch (error) {
      this.state.lastCheckedAt = isoNow();
      this.state.error = error.message;
      if (this.state.halted) {
        await this.persist();
        return;
      }
      if ([401, 403, 404].includes(error.status)) {
        await this.halt(error.message, "operational");
      } else {
        this.state.message = "La consulta falló. Se reintentará en el siguiente intervalo";
        await this.persist();
        this.schedulePoll(this.pollIntervalMs);
      }
    } finally {
      this.busy = false;
    }
  }

  async syncCanceledRecord() {
    const { recordId, jobId } = this.state;
    const record = await this.nocodb.recordById(recordId);
    if (record?.VidForgeJobId !== jobId || !["Processing", "Failed"].includes(record.Status)) {
      throw new ApiError("El registro de NocoDB cambió o ya no corresponde al job cancelado. Revisa su estado e identificador.", {
        status: 409, code: "record_conflict",
      });
    }
    if (record.Status === "Processing") {
      await this.nocodb.updateRecord(recordId, { Status: "Failed" });
    }
  }

  async discardMissingJob(jobId) {
    if (this.busy || this.state.queueActive || !this.publicState().canDiscardJob || jobId !== this.state.jobId) {
      throw new ApiError("No hay un job pendiente de descarte con ese identificador. Actualiza el panel.", {
        status: 409, code: "no_missing_job",
      });
    }
    this.busy = true;
    try {
      const job = await this.readTrackedJob();
      if (job) {
        await this.recordHaltedStatus(jobStatus(job));
        throw new ApiError("El job vuelve a estar disponible. Pulsa Verificar en VidForge.", {
          status: 409, code: "job_exists",
        });
      }
      // Conserva las correcciones manuales. Solo libera un Processing del mismo job.
      const record = await this.nocodb.recordById(this.state.recordId);
      if (record?.Status === "Processing" && String(record.VidForgeJobId || "").trim() === jobId) {
        await this.nocodb.updateRecord(this.state.recordId, { Status: "Failed" });
      }
      const message = record?.Status === "Ready"
        ? "El registro está en Ready en NocoDB. Si pulsas Iniciar, puede volver a enviarse."
        : "Selecciona el proyecto y pulsa Iniciar cuando quieras continuar.";
      await this.finishQueue(`Job descartado. ${message}`, { lastCheckedAt: isoNow() });
    } finally {
      this.busy = false;
    }
    return this.publicState();
  }

  async confirmCancellation(jobId) {
    if (this.busy || this.state.queueActive || !this.publicState().canConfirmCancellation || jobId !== this.state.jobId) {
      throw new ApiError("No hay una cancelación pendiente para ese job. Actualiza el panel.", {
        status: 409, code: "no_cancellation",
      });
    }
    this.busy = true;
    try {
      const job = await this.readTrackedJob();
      if (job) {
        if (job.id !== jobId || !CANCELED_STATUSES.has(jobStatus(job))) {
          throw new ApiError("VidForge no confirma la cancelación de ese job. Pulsa Verificar en VidForge.", {
            status: 409, code: "cancellation_unconfirmed",
          });
        }
        await this.syncCanceledRecord();
        await this.finishQueue(
          "Cancelación confirmada. Selecciona el proyecto y pulsa Iniciar cuando quieras continuar.",
          { lastCheckedAt: isoNow() },
        );
      }
    } finally {
      this.busy = false;
    }
    return this.publicState();
  }

  async recoverCompletedJob(job) {
    const completedAt = new Date(job.completedAt ?? NaN);
    const date = Number.isNaN(completedAt.getTime()) ? new Date() : completedAt;
    await this.nocodb.updateRecord(this.state.recordId, {
      Status: completionStatus(this.timezone, date),
      VidForgeJobId: this.state.jobId,
    });
    await this.finishQueue(
      `Job completado en VidForge. Selecciona ${this.name} y pulsa Iniciar para continuar`,
      { lastCheckedAt: isoNow() },
    );
  }

  async recordHaltedStatus(status) {
    if (this.state.stopReason === "missing") {
      this.state.stopReason = FAILED_STATUSES.has(status) ? "terminal" : "operational";
    }
    this.state.lastCheckedAt = isoNow();
    this.state.jobStatus = status || "unknown";
    this.state.error = `VidForge reporta ${status || "un estado desconocido"}. La cola sigue detenida.`;
    await this.persist();
  }

  async checkHaltedJob() {
    if (this.busy || this.state.queueActive) {
      throw new ApiError(`${this.name} ya está en ejecución`, { status: 409, code: "already_running" });
    }
    if (!this.state.halted || !this.state.jobId || this.state.recordId == null) {
      throw new ApiError("No hay un job detenido que verificar", { status: 409, code: "no_halted_job" });
    }

    this.busy = true;
    try {
      const job = await this.readTrackedJob();
      const status = jobStatus(job);
      if (status === "completed") {
        await this.recoverCompletedJob(job);
      } else if (job) {
        await this.recordHaltedStatus(status);
      }
    } finally {
      this.busy = false;
    }
    return this.publicState();
  }

  async retry() {
    if (this.busy || this.state.queueActive) {
      throw new ApiError(`${this.name} ya está en ejecución`, { status: 409, code: "already_running" });
    }
    if (!this.state.halted) {
      throw new ApiError(`${this.name} no está detenido`, { status: 409, code: "not_halted" });
    }

    this.busy = true;
    try {
      if (this.publicState().canDiscardJob) {
        throw new ApiError("Verifica o descarta el job antes de reintentar.", { status: 409, code: "missing_job" });
      }
      const job = this.state.jobId ? await this.readTrackedJob() : null;
      if (this.state.jobId && !job) return this.publicState();
      const status = jobStatus(job);
      if (status === "completed") {
        await this.recoverCompletedJob(job);
        return this.publicState();
      }
      if (job && !WAITING_STATUSES.has(status) && !FAILED_STATUSES.has(status)) {
        throw new ApiError("No se reconoce el estado actual del job en VidForge", {
          status: 409,
          code: "unknown_job_status",
        });
      }
      if (this.state.stopReason === "terminal" && status === "failed" && this.state.jobId) {
        await this.vidforge.retryJob(this.state.jobId);
        await this.nocodb.updateRecord(this.state.recordId, {
          Status: "Processing",
          VidForgeJobId: this.state.jobId,
        });
        this.state.halted = false;
        this.state.stopReason = null;
        this.state.queueActive = true;
        this.state.phase = "monitoring";
        this.state.jobStatus = "queued";
        this.state.error = null;
        this.state.message = "Retry aceptado por VidForge";
        await this.persist();
        this.schedulePoll(this.pollIntervalMs);
        return this.publicState();
      }

      if (this.state.jobId && (WAITING_STATUSES.has(status) || this.state.stopReason === "operational")) {
        if (WAITING_STATUSES.has(status)) {
          await this.nocodb.updateRecord(this.state.recordId, {
            Status: "Processing",
            VidForgeJobId: this.state.jobId,
          });
        }
        this.state.halted = false;
        this.state.stopReason = null;
        this.state.queueActive = true;
        this.state.phase = "monitoring";
        this.state.error = null;
        this.state.message = "Monitoreo reanudado manualmente";
        await this.persist();
        this.schedulePoll(0);
        return this.publicState();
      }

      if (this.state.recordId) {
        await this.nocodb.updateRecord(this.state.recordId, {
          Status: "Ready",
          VidForgeJobId: null,
        });
      }
      this.state = {
        ...this.emptyState(),
        queueActive: true,
        phase: "starting",
        message: "Reintento manual solicitado",
      };
      await this.persist();
      this.defer(() => this.runLoop(), 0);
      return this.publicState();
    } finally {
      this.busy = false;
    }
  }

  async halt(message, reason, record = null) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.state = {
      ...this.state,
      phase: "halted",
      queueActive: false,
      halted: true,
      stopReason: reason,
      message: "Proceso detenido",
      recordId: record?.Id ?? this.state.recordId,
      title: record?.Title ?? this.state.title,
      nextCheckAt: null,
      error: message,
    };
    await this.persist();
  }

  async finishQueue(message, details = {}) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const nextState = { ...this.emptyState(), message, ...details };
    await this.persist(nextState);
    this.state = nextState;
  }

  defer(callback, delayMs) {
    setTimeout(() => {
      Promise.resolve(callback()).catch((error) => console.error("Error de tarea", error));
    }, delayMs);
  }

  shutdown() {
    if (this.timer) clearTimeout(this.timer);
  }
}

export { completionStatus };
