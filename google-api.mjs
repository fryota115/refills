import { dateOf, dayKey, plusDays } from "./calendar.mjs";

const calendarBase = "https://www.googleapis.com/calendar/v3";
const userInfo = "https://openidconnect.googleapis.com/v1/userinfo";
const waitFor = (ms, signal) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const cancel = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", cancel);
    resolve();
  }, ms);
  signal?.addEventListener("abort", cancel, { once: true });
});

export class GoogleReadError extends Error {
  constructor(message, status = 0, reason = "") {
    super(message);
    this.status = status;
    this.reason = reason;
  }

  get reauthorize() {
    return this.status === 401 || this.reason === "insufficient_scope";
  }
}

export function googleAPI({ fetcher = globalThis.fetch.bind(globalThis), wait = waitFor } = {}) {
  async function read(url, token, signal) {
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      let response;
      try {
        response = await fetcher(url, {
          method: "GET", headers: { Authorization: "Bearer " + token, Accept: "application/json" },
          signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        });
      } catch (error) {
        if (signal?.aborted || error.name === "AbortError") throw error;
        if (attempt < 2 && globalThis.navigator?.onLine !== false) {
          await wait(350 * 2 ** attempt, signal);
          continue;
        }
        throw new GoogleReadError("Googleに接続できません。通信が戻ってから再取得してください。");
      }
      if (response.ok) {
        try { return await response.json(); }
        catch { throw new GoogleReadError("Googleの応答を読み込めませんでした。", response.status); }
      }
      let details;
      try { details = (await response.json())?.error; } catch { /* The HTTP status is sufficient. */ }
      const reasons = [details?.errors, details?.details].filter(Array.isArray).flat().map((entry) => entry?.reason);
      const limited = response.status === 429 || reasons.some((reason) => ["rateLimitExceeded", "userRateLimitExceeded"].includes(reason));
      const scopeRejected = response.status === 403 && reasons.some((reason) =>
        ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"].includes(reason));
      if (response.status === 401 || scopeRejected) {
        throw new GoogleReadError("Googleの読み取り権限をもう一度確認してください。", response.status,
          scopeRejected ? "insufficient_scope" : "");
      }
      if ((limited || response.status >= 500) && attempt < 2) {
        const hint = response.headers.get("Retry-After");
        const delay = hint && (/^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now());
        const sleep = Math.max(350 * 2 ** attempt + Math.random() * 150, Number(delay) || 0);
        if (sleep <= 15000) {
          await wait(sleep, signal);
          continue;
        }
      }
      throw new GoogleReadError(limited ? "Googleへのリクエストが集中しています。時間をおいて再取得してください。"
        : "Googleカレンダーを取得できませんでした（HTTP " + response.status + "）。", response.status);
    }
  }

  async function pages(path, parameters, token, signal) {
    const seen = new Set();
    const records = new Map();
    let cursor;
    do {
      const url = new URL(calendarBase + path);
      url.search = new URLSearchParams(parameters).toString();
      if (cursor) url.searchParams.set("pageToken", cursor);
      const page = await read(url, token, signal);
      if (!page || typeof page !== "object" || Array.isArray(page) ||
          (page.items != null && !Array.isArray(page.items))) {
        throw new GoogleReadError("Googleの一覧の形式を確認できませんでした。");
      }
      for (const item of page.items ?? []) {
        if (typeof item?.id === "string" && item.id) records.set(item.id, item);
      }
      cursor = page.nextPageToken;
      if (cursor && (typeof cursor !== "string" || seen.has(cursor))) {
        throw new GoogleReadError("Googleのページ取得を完了できませんでした。");
      }
      if (cursor) seen.add(cursor);
    } while (cursor);
    return [...records.values()];
  }

  return {
    async account(token, signal) {
      const account = await read(new URL(userInfo), token, signal);
      if (typeof account?.sub !== "string" || !account.sub) {
        throw new GoogleReadError("Googleアカウントを確認できませんでした。");
      }
      return { id: account.sub, email: string(account.email) };
    },

    async calendars(token, signal) {
      const items = await pages("/users/me/calendarList", {
        maxResults: "250", showHidden: "true",
        fields: "nextPageToken,items(id,summary,summaryOverride,accessRole,backgroundColor,primary,hidden,timeZone)",
      }, token, signal);
      return items.map((item) => ({
        id: item.id, name: string(item.summaryOverride) || string(item.summary) || "（名称なし）",
        color: /^#[0-9a-f]{6}$/i.test(item.backgroundColor) ? item.backgroundColor : "",
        role: string(item.accessRole), primary: item.primary === true, hidden: item.hidden === true,
        timeZone: string(item.timeZone),
      })).sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name, "ja"));
    },

    async events(calendar, range, token, signal) {
      if (!calendar.id || [".", ".."].includes(calendar.id)) throw new GoogleReadError("GoogleカレンダーのIDを確認できません。");
      // Date-only events are filtered in the Google calendar's zone. The wider query lets the
      // local display decide whether the returned civil days intersect the selected period.
      const midnight = (key) => new Date(dateOf(key).setHours(0, 0, 0, 0)).toISOString();
      const events = await pages("/calendars/" + encodeURIComponent(calendar.id) + "/events", {
        singleEvents: "true", showDeleted: "false", maxResults: "250",
        timeMin: midnight(plusDays(range.start, -2)), timeMax: midnight(plusDays(range.end, 2)),
        fields: "nextPageToken,items(id,status,summary,location,description,start,end,etag,updated,iCalUID,recurringEventId,originalStartTime)",
      }, token, signal);
      return events.map((event) => normalizeEvent(event, calendar.timeZone)).filter(Boolean);
    },
  };
}

const string = (value) => typeof value === "string" ? value : "";
const civilDay = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && dayKey(dateOf(value)) === value;
export const canRead = (calendar) => ["reader", "writerWithoutPrivateAccess", "writer", "owner"].includes(calendar.role);

function instant(time, calendarZone) {
  const value = string(time?.dateTime);
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) return NaN;
  const zone = string(time.timeZone) || calendarZone;
  if (!zone) return NaN;
  try {
    const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric",
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const requested = Date.parse(value + "Z");
    if (!Number.isFinite(requested)) return NaN;
    const ms = ((requested % 1000) + 1000) % 1000;
    let guess = requested;
    for (let step = 0; step < 4; step++) {
      const parts = Object.fromEntries(format.formatToParts(guess).map(({ type, value }) => [type, value]));
      const wall = Date.parse(parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":" +
        parts.minute + ":" + parts.second + "Z") + ms;
      if (wall === requested) return guess;
      guess += requested - wall;
    }
  } catch { /* Unknown time zone or invalid instant. */ }
  return NaN;
}

function normalizeEvent(event, calendarZone) {
  if (event.status === "cancelled") return null;
  const start = event.start;
  const end = event.end;
  const allDay = civilDay(start?.date) && civilDay(end?.date);
  if (start?.date != null || end?.date != null) {
    if (!allDay || end.date <= start.date) return null;
  }
  const startValue = allDay ? start.date : instant(start, calendarZone);
  const endValue = allDay ? end.date : instant(end, start?.timeZone || calendarZone);
  if (!allDay && (!Number.isFinite(startValue) || !Number.isFinite(endValue) || endValue < startValue)) return null;
  return {
    id: event.id, allDay, start: startValue, end: endValue, title: string(event.summary) || "（タイトルなし）",
    location: string(event.location), notes: string(event.description), etag: string(event.etag), updated: string(event.updated),
    iCalUID: string(event.iCalUID), recurringEventId: string(event.recurringEventId),
    originalStartTime: string(event.originalStartTime?.dateTime) || string(event.originalStartTime?.date),
  };
}

const time = (date) => [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");

export function projectGoogleEvent(account, calendar, event) {
  const start = event.allDay ? null : new Date(event.start);
  const end = event.allDay ? null : new Date(event.end);
  return {
    id: "google:" + JSON.stringify([account, calendar.id, event.id]), source: "google",
    calendar: "google", calendarName: calendar.name, calendarId: calendar.id, color: calendar.color, eventId: event.id,
    title: event.title, location: event.location, notes: event.notes, allDay: event.allDay,
    startDate: start ? dayKey(start) : event.start,
    endDate: end ? dayKey(end) : plusDays(event.end, -1),
    startTime: start ? time(start) : "", endTime: end ? time(end) : "",
    endsAtMidnight: end ? time(end) === "00:00" && !end.getSeconds() && !end.getMilliseconds() : false,
  };
}
