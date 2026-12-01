// Cliente de la API de citas (appointments-service).
// La URL base sale de VITE_API_URL (ver .env.example). Los tipos siguen los DTOs de
// la API: CreateAppointmentRequest, AvailabilityResponse y Appointment.

const API_URL = (import.meta.env.VITE_API_URL ?? "").replace(/\/+$/, "");
const TIMEOUT_MS = 15000;

/** GET /api/availability → huecos libres de un día (hora local del salón, HH:mm). */
export type AvailabilityResponse = {
  date: string; // yyyy-MM-dd
  timeZone: string; // IANA, p. ej. "America/New_York"
  slots: string[]; // ["09:00", "09:15", ...]
};

/** Cuerpo de POST /api/appointments. */
export type CreateAppointmentRequest = {
  customerName: string;
  customerPhone: string;
  customerEmail?: string | null;
  serviceName: string;
  providerName?: string | null;
  startTime: string; // ISO 8601 con offset, p. ej. "2026-10-03T10:00:00-04:00"
  durationMinutes: number; // 5–480
  notes?: string | null;
};

/** 0 = Booked, 1 = Cancelled, 2 = Completed (la API serializa el enum como número). */
export type AppointmentStatus = 0 | 1 | 2;

/** Respuesta de POST /api/appointments (201). */
export type Appointment = {
  id: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  serviceName: string;
  providerName: string | null;
  startTime: string;
  durationMinutes: number;
  endTime: string;
  notes: string | null;
  status: AppointmentStatus;
  createdAt: string;
  updatedAt: string | null;
};

export type ApiErrorKind =
  | "validation" | "conflict" | "rate_limit" | "network" | "server" | "config"
  | "unauthorized" // 401: clave de admin incorrecta
  | "not_configured"; // 503 en endpoints de admin: la clave no está puesta en Azure

/** Error con mensaje en español listo para mostrar. */
export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  /** Errores por campo (400 de validación), con claves en camelCase: customerPhone, customerEmail... */
  readonly fieldErrors: Record<string, string>;

  constructor(kind: ApiErrorKind, message: string, status?: number, fieldErrors: Record<string, string> = {}) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

const FIELD_MESSAGES: Record<string, string> = {
  customerName: "Escribe tu nombre.",
  customerPhone: "Ese teléfono no parece válido.",
  customerEmail: "Ese email no parece válido.",
  startTime: "Elige un horario.",
  durationMinutes: "La duración del servicio no es válida.",
};

const camel = (k: string) => k.charAt(0).toLowerCase() + k.slice(1);

async function toApiError(res: Response, admin = false): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // sin cuerpo JSON
  }

  switch (res.status) {
    case 400: {
      // ValidationProblem de ASP.NET: { errors: { CustomerPhone: ["..."] } }
      const errors = (body as { errors?: Record<string, string[]> } | null)?.errors ?? {};
      const fieldErrors: Record<string, string> = {};
      for (const key of Object.keys(errors)) {
        const field = camel(key.replace(/^\$\./, ""));
        fieldErrors[field] = FIELD_MESSAGES[field] ?? "Revisa este dato.";
      }
      if (admin) {
        // Panel: los datos se validan antes de enviar; si aun así falla, mostrar el detalle del servidor.
        const detail = (body as { message?: string } | null)?.message;
        return new ApiError("validation", `No se pudo guardar: revisa los datos.${detail ? ` (${detail})` : ""}`, 400, fieldErrors);
      }
      const message = Object.keys(fieldErrors).length
        ? "Revisa los datos marcados e inténtalo de nuevo."
        : // { message } de las reglas de horario: pasado, día cerrado o fuera de horario
          "Ese horario ya no se puede reservar. Elige otro, por favor.";
      return new ApiError("validation", message, 400, fieldErrors);
    }
    case 409:
      return new ApiError("conflict", "Ese horario se acaba de ocupar. Elige otro, por favor.", 409);
    case 401:
      return new ApiError("unauthorized", "La clave no es correcta.", 401);
    case 503:
      if (admin) {
        return new ApiError("not_configured", "La clave de administración todavía no está configurada en el servidor (Azure).", 503);
      }
      return new ApiError("server", "El sistema de reservas no está disponible ahora. Inténtalo en unos minutos.", 503);
    case 429:
      return new ApiError("rate_limit", "Demasiados intentos seguidos. Espera un minuto e inténtalo de nuevo.", 429);
    default:
      return new ApiError(
        "server",
        "El sistema de reservas tuvo un problema. Inténtalo en unos minutos o escríbenos por WhatsApp.",
        res.status,
      );
  }
}

async function request<T>(path: string, init: RequestInit = {}, signal?: AbortSignal, adminKey?: string): Promise<T> {
  if (!API_URL) {
    throw new ApiError("config", "Las reservas en línea no están configuradas todavía. Escríbenos por WhatsApp.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(adminKey ? { "X-Api-Key": adminKey } : {}),
        ...init.headers,
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err; // cancelado por quien llama: no es un error para mostrar
    throw new ApiError(
      "network",
      "No pudimos conectar con el sistema de reservas. Revisa tu conexión e inténtalo de nuevo, o escríbenos por WhatsApp.",
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  if (!res.ok) throw await toApiError(res, !!adminKey);
  return (await res.json()) as T;
}

// La API se apaga sola tras unos minutos sin uso (Azure Container Apps escala a cero) y
// tarda unos segundos en volver a encenderse. warmUpApi() la despierta en segundo plano
// antes de que la clienta la necesite. Como mucho una vez cada 2 minutos.
const WARM_UP_EVERY_MS = 2 * 60 * 1000;
let lastWarmUp = 0;

/** Despierta la API en segundo plano (no espera respuesta ni muestra errores). */
export function warmUpApi() {
  if (!API_URL) return;
  const now = Date.now();
  if (now - lastWarmUp < WARM_UP_EVERY_MS) return;
  lastWarmUp = now;
  fetch(`${API_URL}/healthz`, { cache: "no-store" }).catch(() => {
    // Solo es un aviso para que arranque: si falla, la reserva lo intentará de todas formas.
  });
}

/** Horarios libres para un servicio de `durationMinutes` el día `date` (yyyy-MM-dd). */
export function getAvailability(date: string, durationMinutes: number, signal?: AbortSignal) {
  const qs = new URLSearchParams({ date, durationMinutes: String(durationMinutes) });
  return request<AvailabilityResponse>(`/api/availability?${qs}`, {}, signal);
}

/** Crea la cita. Lanza ApiError (409 si el horario se ocupó entre medias). */
export function createAppointment(data: CreateAppointmentRequest) {
  return request<Appointment>("/api/appointments", { method: "POST", body: JSON.stringify(data) });
}

// ───────────── Administración (requieren la cabecera X-Api-Key) ─────────────

/** Todas las citas (GET /api/appointments). Se agrupan por día en la página de admin. */
export function listAppointments(adminKey: string, signal?: AbortSignal) {
  return request<Appointment[]>("/api/appointments", {}, signal, adminKey);
}

/** Cancela una cita (POST /api/appointments/{id}/cancel). */
export function cancelAppointment(adminKey: string, id: string, reason?: string) {
  return request<Appointment>(
    `/api/appointments/${encodeURIComponent(id)}/cancel`,
    { method: "POST", body: JSON.stringify({ reason: reason || null }) },
    undefined,
    adminKey,
  );
}

// ───────────── Catálogo: servicios y horario (GET público, cambios con X-Api-Key) ─────────────

/** Servicio tal como lo guarda la API. `id` vacío = nuevo al guardar. */
export type CatalogServiceDto = {
  id?: string | null;
  category: string;
  name: string;
  durationMinutes: number; // 5–480
  price: string; // "$55", "$180+"
  description?: string | null;
  popular: boolean;
  active: boolean;
};

/** Un día de la semana: 0 = domingo … 6 = sábado. Horas locales del salón "HH:mm". */
export type BusinessDayDto = { day: number; isOpen: boolean; open: string; close: string };

export type ClosedDateDto = { date: string; reason?: string | null }; // date: yyyy-MM-dd

export type ScheduleDto = {
  timeZone: string;
  slotIntervalMinutes: number;
  days: BusinessDayDto[]; // siempre 7
  closedDates: ClosedDateDto[];
  /** false = el horario todavía sale de la configuración del servidor. */
  customized: boolean;
};

/** GET /api/catalog: servicios activos y horario. `services` vacío = aún no se guardaron desde el panel. */
export type CatalogResponse = { services: CatalogServiceDto[]; schedule: ScheduleDto };

export function getCatalog(signal?: AbortSignal) {
  return request<CatalogResponse>("/api/catalog", {}, signal);
}

/** Todos los servicios, también los ocultos. */
export function adminGetServices(adminKey: string, signal?: AbortSignal) {
  return request<CatalogServiceDto[]>("/api/catalog/services", {}, signal, adminKey);
}

/** Sustituye la lista completa de servicios (el orden de la lista es el de la web). */
export function adminSaveServices(adminKey: string, services: CatalogServiceDto[]) {
  return request<CatalogServiceDto[]>("/api/catalog/services", { method: "PUT", body: JSON.stringify(services) }, undefined, adminKey);
}

/** Horario semanal y todos los días cerrados (también los pasados). */
export function adminGetSchedule(adminKey: string, signal?: AbortSignal) {
  return request<ScheduleDto>("/api/catalog/schedule", {}, signal, adminKey);
}

/** Sustituye el horario semanal y los días cerrados. */
export function adminSaveSchedule(adminKey: string, data: { days: BusinessDayDto[]; closedDates: ClosedDateDto[] }) {
  return request<ScheduleDto>("/api/catalog/schedule", { method: "PUT", body: JSON.stringify(data) }, undefined, adminKey);
}
