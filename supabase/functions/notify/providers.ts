// Provider adapters. Each takes fetch as a parameter so tests can stand in for the network.
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface Outcome {
  status: "sent" | "retry" | "failed" | "skipped";
  provider: string;
  providerId?: string;
  detail?: string;
  retrySeconds?: number;
  optedOut?: boolean;
}

// Waits before retries: 1 minute, 5 minutes, 30 minutes, then 2 hours.
export function backoff(attempt: number): number {
  return [60, 300, 1800, 7200][Math.min(Math.max(attempt, 1), 4) - 1];
}
function retryAfter(res: Response): number | undefined {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.min(Math.max(Math.ceil(n), 30), 3600);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.min(Math.max(Math.ceil((t - Date.now()) / 1000), 30), 3600) : undefined;
}
async function readJson(res: Response): Promise<{ text: string; json: Record<string, unknown> }> {
  const text = await res.text();
  try {
    const json = JSON.parse(text);
    return { text, json: json && typeof json === "object" ? json : {} };
  } catch {
    return { text, json: {} };
  }
}
const short = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 300);

export interface ResendMessage {
  from: string; to: string[]; subject: string; html: string; text: string;
  reply_to?: string; headers?: Record<string, string>;
  attachments?: { filename: string; content: string; content_type: string }[];
  tags?: { name: string; value: string }[];
}

// https://resend.com/docs/api-reference/emails/send-email
export async function sendResend(f: Fetch, base: string, key: string, msg: ResendMessage, idempotencyKey: string, attempt: number, extraHeaders: Record<string, string> = {}): Promise<Outcome> {
  let res: Response;
  try {
    res = await f(base.replace(/\/$/, "") + "/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey, "User-Agent": "airsoft-hub-notify/1", ...extraHeaders },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { status: "retry", provider: "resend", detail: "Could not reach Resend: " + short((e as Error).message), retrySeconds: backoff(attempt) };
  }
  const { text, json } = await readJson(res);
  const why = short(json.message ?? text);
  if (res.ok && typeof json.id === "string") return { status: "sent", provider: "resend", providerId: json.id };
  if (res.ok) return { status: "failed", provider: "resend", detail: "Resend accepted the email but returned no id." };
  if (res.status === 429 || res.status >= 500 || json.name === "concurrent_idempotent_requests") {
    return { status: "retry", provider: "resend", detail: `Resend ${res.status}: ${why}`, retrySeconds: retryAfter(res) ?? backoff(attempt) };
  }
  if (res.status === 401 || res.status === 403) {
    return { status: "failed", provider: "resend", detail: `Resend refused the API key (${res.status}): ${why}` };
  }
  return { status: "failed", provider: "resend", detail: `Resend ${res.status}: ${why}` };
}

export interface TwilioAuth { accountSid: string; user: string; pass: string }

// https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource
export async function sendTwilio(f: Fetch, base: string, auth: TwilioAuth, params: URLSearchParams, attempt: number, extraHeaders: Record<string, string> = {}): Promise<Outcome> {
  let res: Response;
  try {
    res = await f(`${base.replace(/\/$/, "")}/2010-04-01/Accounts/${encodeURIComponent(auth.accountSid)}/Messages.json`, {
      method: "POST",
      headers: { Authorization: "Basic " + btoa(`${auth.user}:${auth.pass}`), "Content-Type": "application/x-www-form-urlencoded", ...extraHeaders },
      body: params.toString(),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { status: "retry", provider: "twilio", detail: "Could not reach Twilio: " + short((e as Error).message), retrySeconds: backoff(attempt) };
  }
  const { text, json } = await readJson(res);
  const code = Number(json.code ?? json.error_code ?? 0);
  const why = short(json.message ?? json.error_message ?? text);
  if (res.ok && typeof json.sid === "string") {
    if (json.status === "failed" || json.status === "undelivered") {
      return { status: "failed", provider: "twilio", providerId: json.sid, detail: `Twilio ${json.error_code ?? ""}: ${why}` };
    }
    return { status: "sent", provider: "twilio", providerId: json.sid };
  }
  if (code === 21610) return { status: "failed", provider: "twilio", detail: "This number replied STOP (Twilio 21610).", optedOut: true };
  if (res.status === 429 || res.status >= 500 || code === 20429) {
    return { status: "retry", provider: "twilio", detail: `Twilio ${res.status} ${code || ""}: ${why}`.trim(), retrySeconds: retryAfter(res) ?? backoff(attempt) };
  }
  return { status: "failed", provider: "twilio", detail: `Twilio ${res.status} ${code || ""}: ${why}`.replace(/\s+/g, " ") };
}
