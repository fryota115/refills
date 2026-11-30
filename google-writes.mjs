import { dayKey, plusDays } from "./calendar.mjs";
import { GoogleReadError, normalizeEvent } from "./google-api.mjs";

const identifier = () => crypto.randomUUID().replaceAll("-", "");
const missing = (error) => [404, 410].includes(error.status);

export function matchesGoogleDeletion(job, event) {
  return job.id === event.id || (job.series && job.id === event.recurringEventId);
}

export function queueSeriesDeletion(jobs, calendar, original, master) {
  const id = original.recurringEventId;
  if (!id || id === original.eventId) throw new Error("繰り返しシリーズのIDを確認できません。");
  if (jobs.some((job) => job.calendarId === calendar.id && (job.id === id || job.draft.recurringEventId === id))) {
    throw new Error("このシリーズには送信待ちの変更があります。同期状態を確認してください。");
  }
  return [...jobs, {
    id, calendarId: calendar.id, calendarName: calendar.name, mutation: identifier(), attempts: 0,
    action: "delete", series: true, etag: master?.etag, draft: original,
  }];
}

function dateTime(date, time) {
  const value = new Date(date + "T" + time + ":00");
  if (!Number.isFinite(value.getTime()) || dayKey(value) !== date ||
      value.getHours() !== Number(time.slice(0, 2)) || value.getMinutes() !== Number(time.slice(3, 5))) {
    throw new Error("端末のタイムゾーンで有効な時刻を入力してください。");
  }
  return { dateTime: value.toISOString() };
}

function eventChanges(entry, original) {
  const changes = {};
  for (const [key, field] of [["title", "summary"], ["location", "location"], ["notes", "description"]]) {
    if (!original || entry[key] !== original[key]) changes[field] = entry[key];
  }
  const kindChanged = !original || entry.allDay !== original.allDay;
  const startChanged = kindChanged || entry.startDate !== original.startDate || (!entry.allDay && entry.startTime !== original.startTime);
  const endChanged = kindChanged || entry.endDate !== original.endDate || (!entry.allDay && entry.endTime !== original.endTime);
  if (startChanged || endChanged) {
    const start = (startChanged ? null : original.startSource) ??
      (entry.allDay ? { date: entry.startDate } : dateTime(entry.startDate, entry.startTime));
    const end = (endChanged ? null : original.endSource) ??
      (entry.allDay ? { date: plusDays(entry.endDate, 1) } : dateTime(entry.endDate, entry.endTime));
    if (!normalizeEvent({ id: "validation", start, end })) throw new Error("開始と終了の日時を確認してください。");
    changes.start = start;
    changes.end = end;
  }
  return changes;
}

export function queueGoogleChange(jobs, calendar, entry, original, remove) {
  const calendarId = calendar.id;
  const id = original?.eventId ?? "r" + identifier();
  if (original?.recurringEventId && jobs.some((job) => job.calendarId === calendarId &&
      job.series && job.id === original.recurringEventId)) {
    throw new Error("このシリーズは削除を待っています。");
  }
  const previous = jobs.find((job) => job.calendarId === calendarId && job.id === id);
  if ((previous && (previous.attempts || previous.mutation !== original.pendingMutation)) ||
      (!previous && original?.pendingMutation)) {
    throw new Error("この予定には送信待ちの変更があります。同期状態を確認してください。");
  }
  const rest = jobs.filter((job) => job !== previous);
  if (remove && previous?.action === "insert") return rest;
  const body = remove ? undefined : { ...previous?.body, ...eventChanges(entry, original) };
  if (!remove && !Object.keys(body).length) return jobs;
  const job = {
    id, calendarId, calendarName: calendar.name, mutation: identifier(), attempts: 0,
    action: remove ? "delete" : previous?.action ?? (original ? "patch" : "insert"),
    etag: previous?.etag ?? original?.etag,
    body,
    draft: { ...(remove ? original : entry), recurringEventId: original?.recurringEventId,
      startSource: body?.start ?? original?.startSource, endSource: body?.end ?? original?.endSource },
  };
  return [...rest, job];
}

export async function readGoogleSeries(api, calendar, id, token, signal) {
  const record = await api.getSeries(calendar, id, token, signal);
  if (record?.status === "cancelled") return null;
  if (record?.id !== id || !record.etag || record.recurringEventId ||
      !Array.isArray(record.recurrence) || !record.recurrence.length) {
    throw new GoogleReadError("Googleから繰り返しシリーズの版情報を取得できません。", 400);
  }
  return record;
}

async function deletionTarget(api, calendar, id, token, signal, read) {
  // Google can return 404 when the calendar itself has become inaccessible.
  try { return await read(); }
  catch (error) {
    if (error.status === 410) return null;
    if (error.status === 404 && await api.canEditCalendar(calendar, token, signal)) return null;
    throw error;
  }
}

export async function sendGoogleChange(api, calendar, job, token, signal) {
  if (job.series && !job.etag) {
    const remote = await deletionTarget(api, calendar, job.id, token, signal,
      () => readGoogleSeries(api, calendar, job.id, token, signal));
    return remote ? { conflict: true, reviewSeries: true, remote } : { remote: null };
  }
  try {
    return { remote: await api.writeEvent(calendar, job, token, signal) };
  } catch (error) {
    if (job.action === "delete") {
      if (error.status === 410) return { remote: null };
      if (![404, 412].includes(error.status)) throw error;
      const remote = await deletionTarget(api, calendar, job.id, token, signal,
        () => job.series ? readGoogleSeries(api, calendar, job.id, token, signal) : api.getEvent(calendar, job.id, token, signal));
      return !remote || remote.status === "cancelled" ? { remote: null } : { conflict: true, remote };
    }
    if (error.status !== 412 && !(job.action === "insert" && error.status === 409) &&
        !(job.action === "patch" && missing(error))) throw error;
    let remote;
    try { remote = await api.getEvent(calendar, job.id, token, signal); }
    catch (readError) { if (!missing(readError)) throw readError; }
    if (remote?.status === "cancelled") remote = null;
    if (remote?.extendedProperties?.private?.refillsMutation === job.mutation) {
      return { remote };
    }
    return { conflict: true, remote: remote ?? null };
  }
}

export function retryTime(job, error, now = Date.now()) {
  return now + Math.max(5000 * 2 ** Math.min(job.attempts - 1, 6), error.retryAfter || 0);
}

export function retryConflict(job, choice) {
  if (choice === "google") return null;
  if (job.conflict?.etag && job.action !== "insert") {
    return { ...job, mutation: identifier(), attempts: 0, retryAt: 0, rateLimitedUntil: 0, error: "",
      conflict: undefined, reviewSeries: false, etag: job.conflict.etag };
  }
  if (job.action !== "delete") {
    return { ...job, id: "r" + identifier(), mutation: identifier(), attempts: 0, retryAt: 0, error: "", conflict: undefined,
      action: "insert", body: eventChanges(job.draft), etag: undefined };
  }
  return null;
}
