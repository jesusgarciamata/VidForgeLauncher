const ENERGY_WEBHOOK_URL = "https://n8n.n8ngsus.uk/webhook/1391c625-0406-4caf-b0f7-9f2ea9ae402c";

export async function notifyEnergyJob({ username, password }) {
  const credentials = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
  const response = await fetch(ENERGY_WEBHOOK_URL, {
    method: "GET",
    headers: { Authorization: `Basic ${credentials}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  // n8n puede devolver datos del flujo. No necesitamos guardar ni registrar el cuerpo.
  await response.body?.cancel();
  return response.status;
}
