const table = document.querySelector("#project-rows");
const template = document.querySelector("#project-row");
const start = document.querySelector("#start");
const errorBox = document.querySelector("#error");
const connection = document.querySelector("#connection");
const rows = new Map();
let starting = false;
let revision = 0;

const phaseLabels = {
  idle: "En espera",
  starting: "Iniciando",
  creating: "Creando job",
  syncing: "Sincronizando",
  monitoring: "Procesando",
  completing: "Finalizando",
  advancing: "Siguiente registro",
  halted: "Detenido",
};

function formatDate(value, fallback) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return fallback;
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(date);
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data.code === "unauthorized") {
    location.href = "/login";
    throw new Error("Sesión finalizada");
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function selectedIds() {
  return [...rows].filter(([, row]) => row.checkbox.checked && !row.checkbox.disabled)
    .map(([id]) => id);
}

function updateStartButton() {
  start.disabled = starting || !selectedIds().length;
}

function showError(message) {
  errorBox.hidden = !message;
  errorBox.textContent = message;
}

function updateStepper(row) {
  const hours = row.hours.valueAsNumber;
  row.decrease.disabled = starting || !(hours > 0);
  row.increase.disabled = starting || hours >= Number(row.hours.max);
  row.unit.textContent = hours === 1 ? "hora" : "horas";
}

function createRow(project) {
  const element = template.content.firstElementChild.cloneNode(true);
  const row = {
    checkbox: element.querySelector('input[type="checkbox"]'),
    controls: element.querySelector(".delay-controls"),
    hours: element.querySelector(".delay-hours"),
    decrease: element.querySelector(".decrease"),
    increase: element.querySelector(".increase"),
    unit: element.querySelector(".delay-unit"),
    summary: element.querySelector(".delay-summary"),
    status: element.querySelector(".status"),
    title: element.querySelector(".job-title"),
    meta: element.querySelector(".job-meta"),
    message: element.querySelector(".project-message"),
    error: element.querySelector(".project-error"),
    lastCheck: element.querySelector(".last-check"),
    nextCheck: element.querySelector(".next-check"),
    actions: element.querySelector(".project-actions"),
    confirmCancellation: element.querySelector(".confirm-cancellation"),
    check: element.querySelector(".check"),
    discard: element.querySelector(".discard"),
    retry: element.querySelector(".retry"),
    pending: false,
    actionError: "",
  };
  element.querySelector(".project-name").textContent = project.name;
  row.checkbox.setAttribute("aria-label", `Seleccionar ${project.name}`);
  row.checkbox.addEventListener("change", updateStartButton);
  row.hours.setAttribute("aria-label", `Horas de desfase de ${project.name}`);
  row.decrease.setAttribute("aria-label", `Restar una hora a ${project.name}`);
  row.increase.setAttribute("aria-label", `Sumar una hora a ${project.name}`);
  row.hours.addEventListener("input", () => updateStepper(row));
  row.decrease.addEventListener("click", () => {
    row.hours.stepDown();
    updateStepper(row);
  });
  row.increase.addEventListener("click", () => {
    row.hours.stepUp();
    updateStepper(row);
  });
  row.check.setAttribute("aria-label", `Verificar ${project.name} en VidForge`);
  row.confirmCancellation.addEventListener("click", () => {
    const { jobId, title } = row.project;
    if (confirm(`¿Confirmar la cancelación de «${title || jobId}»? El registro quedará en Failed con su identificador. La cola esperará hasta que pulses Iniciar.`)) {
      recover(project.id, "confirm-cancellation", { jobId });
    }
  });
  row.check.addEventListener("click", () => recover(project.id, "check"));
  row.discard.addEventListener("click", () => {
    const { jobId, title, recordId } = row.project;
    if (confirm(`¿Descartar «${title || jobId}» en ${project.name}?\n\nSi el registro #${recordId} sigue en Processing con este ID, quedará en Failed. Se conservarán los cambios manuales. La cola esperará a que pulses Iniciar.`)) {
      recover(project.id, "discard", { jobId });
    }
  });
  row.retry.addEventListener("click", () => {
    const prompt = row.project.canConfirmCancellation
      ? "¿Quieres volver a generar el video cancelado? Esto puede crear otro job en VidForge."
      : `¿Quieres reintentar la operación detenida de ${project.name}?`;
    if (confirm(prompt)) {
      recover(project.id, "retry");
    }
  });
  table.append(element);
  rows.set(project.id, row);
  return row;
}

function render(project) {
  const row = rows.get(project.id) || createRow(project);
  row.project = project;
  const phase = project.phase || "idle";
  const scheduled = phase === "monitoring" && project.jobStatus === "queued"
    && Date.parse(project.scheduledStartAt) > Date.now();
  row.status.textContent = project.canConfirmCancellation ? "Cancelado" : phaseLabels[phase] || phase;
  if (phase === "monitoring" && project.jobStatus === "queued") {
    row.status.textContent = scheduled ? "Programado" : "En cola";
  }
  if (project.canDiscardJob) row.status.textContent = "Job no encontrado";
  row.status.className = `status status-${scheduled ? "scheduled" : phase}`;
  row.title.textContent = project.title || "Sin trabajo activo";
  row.meta.textContent = project.jobId ? `Job: ${project.jobId}` : "";
  row.message.textContent = project.message || "";
  row.error.textContent = row.actionError || project.error || "";
  row.error.hidden = !row.error.textContent;
  row.lastCheck.textContent = `Última: ${formatDate(project.lastCheckedAt, "sin registro")}`;
  row.nextCheck.textContent = `Próxima: ${formatDate(project.nextCheckAt, "sin programar")}`;
  const locked = project.queueActive || project.busy || project.halted;
  if (locked) {
    row.checkbox.checked = false;
    row.hours.value = "0";
  }
  row.checkbox.disabled = locked || starting;
  row.controls.hidden = locked;
  row.hours.disabled = locked || starting;
  row.summary.hidden = !locked;
  row.summary.textContent = scheduled ? formatDate(project.scheduledStartAt, "") : "Sin programar";
  updateStepper(row);
  row.actions.hidden = !project.halted;
  row.confirmCancellation.hidden = !project.canConfirmCancellation;
  row.confirmCancellation.disabled = project.busy || row.pending;
  row.check.classList.toggle("button-primary", !project.canConfirmCancellation);
  row.check.hidden = !project.jobId || project.recordId == null;
  row.check.disabled = project.busy || row.pending;
  row.discard.hidden = !project.canDiscardJob;
  row.discard.disabled = project.busy || row.pending;
  row.retry.hidden = Boolean(project.canDiscardJob);
  row.retry.disabled = project.busy || row.pending;
  row.retry.textContent = project.canConfirmCancellation ? "Volver a generar" : "Reintentar";
  row.retry.setAttribute("aria-label", `${row.retry.textContent} ${project.name}`);
}

async function refresh() {
  const requestRevision = revision;
  try {
    const { projects } = await api("/api/projects");
    if (requestRevision !== revision) return;
    projects.forEach(render);
    connection.textContent = "Conectado";
    connection.classList.add("connection-ok");
    updateStartButton();
  } catch (error) {
    if (requestRevision !== revision) return;
    connection.textContent = "Sin conexión";
    connection.classList.remove("connection-ok");
    showError(error.message);
  }
}

start.addEventListener("click", async () => {
  const projectIds = selectedIds();
  if (!projectIds.length || starting) return;
  const delayHours = {};
  for (const id of projectIds) {
    const { hours } = rows.get(id);
    if (!hours.reportValidity()) return;
    delayHours[id] = hours.valueAsNumber;
  }
  starting = true;
  rows.forEach((row) => render(row.project));
  revision++;
  updateStartButton();
  showError("");
  try {
    const result = await api("/api/projects/start", { projectIds, delayHours });
    result.projects.forEach(render);
    showError(result.errors.map(({ id, message }) => `${rows.get(id).project.name}: ${message}`).join(" · "));
  } catch (error) {
    showError(error.message);
  } finally {
    starting = false;
    rows.forEach((row) => render(row.project));
    revision++;
    updateStartButton();
    await refresh();
  }
});

async function recover(id, action, body = {}) {
  const row = rows.get(id);
  if (row.pending) return;
  row.pending = true;
  row.actionError = "";
  revision++;
  render(row.project);
  try {
    const { project } = await api(`/api/projects/${id}/${action}`, body);
    render(project);
  } catch (error) {
    row.actionError = error.message;
  } finally {
    row.pending = false;
    revision++;
    render(row.project);
    updateStartButton();
    await refresh();
  }
}

refresh();
setInterval(refresh, 15_000);
