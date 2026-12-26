import { ApiError } from "./api-error.js";
import { requestJson } from "./http.js";

function recordFields(record) {
  const videoTitle = String(record.Title || "").trim();
  const customScript = String(record.Script || "").trim();
  const referenceThumbnailUrl = String(record["Thumb Reference URL"] || "").trim();

  if (!videoTitle) throw new ApiError("El registro no tiene Title", { code: "invalid_record" });
  if (!customScript) throw new ApiError("El registro no tiene Script", { code: "invalid_record" });
  return { videoTitle, customScript, referenceThumbnailUrl: referenceThumbnailUrl || null };
}

function fishAudioVoice(voiceId) {
  return {
    method: "fishAudio",
    provider: "fishAudio",
    voiceId,
    model: "s3-pro-free",
    voiceSettings: {
      // s3-pro-free requiere omitir volume, incluso si el valor es 0.
      speed: 1,
      normalizeLoudness: true,
      temperature: 0.7,
      topP: 0.7,
      textNormalization: true,
    },
    realismMode: "off",
  };
}

export function buildEnergyPayload(record) {
  const fields = recordFields(record);
  if (!fields.referenceThumbnailUrl) {
    throw new ApiError("El registro no tiene Thumb Reference URL", { code: "invalid_record" });
  }

  return {
    format: "Documentary",
    language: "English",
    ...fields,
    voice: fishAudioVoice("08c8788929b04e648b64830ca5b3d38f"),
    referenceVideoUrl: null,
    cta: {
      enabled: false,
      position: null,
      channelName: null,
      channelLogoUrl: null,
    },
    folderId: "1b57a0f5-1a6a-4191-9095-77e1a7814098",
    channelId: null,
    generateThumbnail: null,
    voiceoverCleanupMode: null,
    animationStyle: "regular",
    storyCanvas: "auto",
    backgroundMusic: null,
    musicTrackIds: [],
    musicVibe: "",
    musicVolume: null,
    soundEffects: null,
    sfxVolume: null,
    model: "vidforge-fast-v1",
    editingStyle: null,
  };
}

export function buildEnergyGermanPayload(record) {
  const fields = recordFields(record);
  return {
    format: "Documentary",
    language: "German",
    ...fields,
    voice: fishAudioVoice("a20517d0d23048319e4ced960899187e"),
    aiAvatar: null,
    referenceVideoUrl: null,
    folderId: "d6c904b8-d819-48e5-b8be-9be5804c5e74",
    generateThumbnail: fields.referenceThumbnailUrl ? true : null,
    voiceoverCleanupMode: "off",
    animationStyle: "regular",
    storyCanvas: "auto",
    backgroundMusic: "off",
    soundEffects: "off",
    model: "vidforge-fast-v1",
    editingStyle: "custom",
    cta: { enabled: false },
  };
}

export class VidForgeClient {
  constructor(config, buildPayload = buildEnergyPayload) {
    this.config = config;
    this.buildPayload = buildPayload;
  }

  headers() {
    return { Authorization: `Bearer ${this.config.apiKey}` };
  }

  async createJob(record, startAt = null) {
    const body = this.buildPayload(record);
    if (startAt) body.startAt = startAt;
    const response = await requestJson(`${this.config.baseUrl}/api/v1/jobs`, {
      method: "POST",
      headers: this.headers(),
      body,
      timeoutMs: this.config.timeoutMs,
    });
    if (!response?.jobId) {
      throw new ApiError("VidForge aceptó la solicitud pero no devolvió jobId", {
        body: response,
        code: "missing_job_id",
      });
    }
    return response;
  }

  async getJob(jobId) {
    return requestJson(`${this.config.baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      headers: this.headers(),
      timeoutMs: this.config.timeoutMs,
    });
  }

  async retryJob(jobId) {
    return requestJson(`${this.config.baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: "POST",
      headers: this.headers(),
      timeoutMs: this.config.timeoutMs,
    });
  }
}
