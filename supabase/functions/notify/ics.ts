// Calendar files (RFC 5545). Same UID scheme as the app's "Export" button (<event id>@<site host>),
// so a calendar that already has the event updates it instead of adding a copy.
export interface IcsEvent {
  id: string; title: string; description?: string | null; starts_at: string; ends_at?: string | null;
  venue?: string | null; city?: string | null; postal_code?: string | null; lat?: number | null; lng?: number | null;
  cancelled?: boolean;
}

export const icsEsc = (s: unknown) =>
  String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

export const icsDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// Lines longer than 75 octets are folded. Count UTF-8 bytes and never split a character.
export function icsFold(line: string): string {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = "", bytes = 0, limit = 75;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (bytes + n > limit) {
      out.push(cur);
      cur = " ";
      bytes = 1;
      limit = 75;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join("\r\n");
}

export function buildIcs(ev: IcsEvent, opts: { host: string; site: string; url?: string; now?: number; alarmMin?: number }): string {
  const now = opts.now ?? Date.now();
  const start = Date.parse(ev.starts_at);
  const end = ev.ends_at ? Date.parse(ev.ends_at) : start + 2 * 3600e3;
  const where = [ev.venue, ev.city, ev.postal_code].filter((x) => x).join(", ");
  const L = [
    "BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:-//${icsEsc(opts.site)}//Events//EN`, "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${ev.id}@${opts.host}`,
    `DTSTAMP:${icsDate(now)}`,
    `SEQUENCE:${Math.floor(now / 60000) % 2147483647}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsEsc((ev.cancelled ? "Cancelled: " : "") + ev.title)}`,
    `DESCRIPTION:${icsEsc((ev.description || "") + (opts.url ? (ev.description ? "\n\n" : "") + opts.url : ""))}`,
  ];
  if (where) L.push(`LOCATION:${icsEsc(where)}`);
  if (ev.lat != null && ev.lng != null) L.push(`GEO:${ev.lat};${ev.lng}`);
  if (opts.url) L.push(`URL:${opts.url}`);
  L.push(`STATUS:${ev.cancelled ? "CANCELLED" : "CONFIRMED"}`);
  if (!ev.cancelled && opts.alarmMin) {
    L.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsEsc(ev.title)}`, `TRIGGER:-PT${opts.alarmMin}M`, "END:VALARM");
  }
  L.push("END:VEVENT", "END:VCALENDAR");
  return L.map(icsFold).join("\r\n") + "\r\n";
}
