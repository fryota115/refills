import { dateOf, dayKey, plusDays } from "./calendar.mjs";

const calendarBase = "https://www.googleapis.com/calendar/v3";
const userInfo = "https://openidconnect.googleapis.com/v1/userinfo";
const eventFields = "id,status,summary,location,description,start,end,etag,updated,iCalUID,recurringEventId,originalStartTime,eventType,locked,extendedProperties(private)";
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
  constructor(message, status = 0, reason = "", retryAfter = 0, method = "") {
    super(message);
    this.status = status;
    this.reason = reason;
    this.retryAfter = retryAfter;
    this.method = method;
  }

  get reauthorize() {
    return this.status === 401 || this.reason === "insufficient_scope";
  }
  get retryable() { return this.status === 0 || this.status === 429 || this.status >= 500 || this.reason === "limited"; }
}

function responseErrorText(method, status, details, reasons) {
  const reason = reasons.find((value) => typeof value === "string" && /^[\w-]{1,80}$/.test(value));
  const text = typeof details?.message === "string"
    ? details.message.replace(/(?:Bearer\s+\S+|ya29\.[\w.-]+|GOCSPX-[\w-]+)/gi, "［非表示］").replace(/\s+/g, " ").trim().slice(0, 220)
    : "";
  return method + " · HTTP " + status + (reason ? " (" + reason + ")" : "") + (text ? " " + text : "");
}

export function googleAPI({ fetcher = globalThis.fetch.bind(globalThis), wait = waitFor } = {}) {
  async function read(url, token, signal, { method = "GET", body, etag } = {}) {
    const attempts = method === "GET" ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted();
      let response;
      try {
        const headers = { Authorization: "Bearer " + token, Accept: "application/json" };
        if (body) headers["Content-Type"] = "application/json";
        if (etag) headers["If-Match"] = etag;
        const timeout = AbortSignal.timeout(20000);
        response = await fetcher(url, {
          method, headers, body: body ? JSON.stringify(body) : undefined,
          signal: signal ? (AbortSignal.any?.([signal, timeout]) ?? signal) : timeout,
          cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        });
      } catch (error) {
        if (signal?.aborted || error.name === "AbortError") throw error;
        if (attempt + 1 < attempts && globalThis.navigator?.onLine !== false) {
          await wait(350 * 2 ** attempt, signal);
          continue;
        }
        throw new GoogleReadError(method + " · Googleに接続できませんでした。通信が戻ると再試行します。", 0, "", 0, method);
      }
      if (response.ok) {
        if (response.status === 204 || method === "DELETE") return null;
        try { return await response.json(); }
        catch { throw new GoogleReadError(method + " · Googleの応答を読み込めませんでした。", 0, "", 0, method); }
      }
      let details;
      try { details = (await response.json())?.error; } catch { /* The HTTP status is sufficient. */ }
      const reasons = [details?.errors, details?.details].filter(Array.isArray).flat().map((entry) => entry?.reason);
      const diagnostic = responseErrorText(method, response.status, details, reasons);
      const limited = response.status === 429 || reasons.some((reason) => ["rateLimitExceeded", "userRateLimitExceeded"].includes(reason));
      const scopeRejected = response.status === 403 && reasons.some((reason) =>
        ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"].includes(reason));
      if (response.status === 401 || scopeRejected) {
        throw new GoogleReadError(diagnostic, response.status, scopeRejected ? "insufficient_scope" : "", 0, method);
      }
      const hint = response.headers.get("Retry-After");
      const delay = Math.max(0, Number(hint && (/^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now())) || 0);
      if ((limited || response.status >= 500) && attempt + 1 < attempts) {
        const sleep = Math.max(350 * 2 ** attempt + Math.random() * 150, Number(delay) || 0);
        if (sleep <= 15000) {
          await wait(sleep, signal);
          continue;
        }
      }
      throw new GoogleReadError(diagnostic, response.status, limited ? "limited" : "", delay, method);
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
      // Date-only events are filtered in the Google calendar's zone. The wider query lets the
      // local display decide whether the returned civil days intersect the selected period.
      const midnight = (key) => new Date(dateOf(key).setHours(0, 0, 0, 0)).toISOString();
      const events = await pages(eventPath(calendar.id), {
        singleEvents: "true", showDeleted: "false", maxResults: "250",
        timeMin: midnight(plusDays(range.start, -2)), timeMax: midnight(plusDays(range.end, 2)),
        fields: "nextPageToken,items(" + eventFields + ")",
      }, token, signal);
      return events.map((event) => normalizeEvent(event, calendar.timeZone)).filter(Boolean);
    },

    getEvent(calendar, id, token, signal) {
      const url = new URL(calendarBase + eventPath(calendar.id, id));
      url.searchParams.set("fields", eventFields);
      return read(url, token, signal);
    },

    async canEditCalendar(calendar, token, signal) {
      const url = new URL(calendarBase + "/users/me/calendarList/" + encodeURIComponent(calendar.id));
      url.searchParams.set("fields", "accessRole");
      const record = await read(url, token, signal);
      return canWrite({ role: record?.accessRole });
    },

    getSeries(calendar, id, token, signal) {
      const url = new URL(calendarBase + eventPath(calendar.id, id));
      url.searchParams.set("fields", eventFields + ",recurrence");
      return read(url, token, signal);
    },

    writeEvent(calendar, job, token, signal) {
      const creating = job.action === "insert";
      const method = { insert: "POST", patch: "PATCH", delete: "DELETE" }[job.action];
      const url = new URL(calendarBase + eventPath(calendar.id, creating ? undefined : job.id));
      if (method !== "DELETE") url.searchParams.set("fields", eventFields);
      if (!creating && !job.etag) throw new GoogleReadError("Google側の版情報がありません。再取得してください。", 400);
      const body = method === "DELETE" ? undefined : {
        ...job.body, ...(creating ? { id: job.id } : {}),
        extendedProperties: { private: { refillsMutation: job.mutation } },
      };
      return read(url, token, signal, { method, body, etag: creating ? undefined : job.etag });
    },
  };
}

const string = (value) => typeof value === "string" ? value : "";
const civilDay = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && dayKey(dateOf(value)) === value;
export const canRead = (calendar) => ["reader", "writerWithoutPrivateAccess", "writer", "owner"].includes(calendar.role);
export const canWrite = (calendar) => ["writerWithoutPrivateAccess", "writer", "owner"].includes(calendar.role);

function eventPath(calendar, event) {
  if (!calendar || [".", ".."].includes(calendar) || [".", "..", ""].includes(event)) {
    throw new GoogleReadError("GoogleのIDを確認できません。", 400);
  }
  return "/calendars/" + encodeURIComponent(calendar) + "/events" + (event === undefined ? "" : "/" + encodeURIComponent(event));
}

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

export function normalizeEvent(event, calendarZone) {
  if (!event || event.status === "cancelled" || typeof event.id !== "string") return null;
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
    startSource: start, endSource: end,
    restricted: event.locked === true || !!(event.eventType && event.eventType !== "default"),
  };
}

const time = (date) => [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
export const googleEventKey = (account, calendar, event) => "google:" + JSON.stringify([account, calendar, event]);

export function projectGoogleEvent(account, calendar, event) {
  const start = event.allDay ? null : new Date(event.start);
  const end = event.allDay ? null : new Date(event.end);
  return {
    id: googleEventKey(account, calendar.id, event.id), source: "google",
    calendar: "google", calendarName: calendar.name, calendarId: calendar.id, color: calendar.color, eventId: event.id,
    title: event.title, location: event.location, notes: event.notes, allDay: event.allDay,
    etag: event.etag, recurringEventId: event.recurringEventId,
    startSource: event.startSource, endSource: event.endSource,
    editable: canWrite(calendar) && !!event.etag && event.restricted !== true,
    deletable: canWrite(calendar) && !!event.etag,
    permissionNote: !canWrite(calendar) ? "読み取り専用カレンダーです。編集・削除はできません。"
      : !event.etag ? "この予定の版情報がありません。「今すぐ同期」で再取得してください。"
      : event.restricted === true ? "編集できない種類の予定です。" : "",
    startDate: start ? dayKey(start) : event.start,
    endDate: end ? dayKey(end) : plusDays(event.end, -1),
    startTime: start ? time(start) : "", endTime: end ? time(end) : "",
    endsAtMidnight: end ? time(end) === "00:00" && !end.getSeconds() && !end.getMilliseconds() : false,
  };
}
