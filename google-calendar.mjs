import { canRead, canWrite, googleAPI, googleEventKey, GoogleReadError, normalizeEvent, projectGoogleEvent } from "./google-api.mjs";
import { googleOAuth, isGoogleClientID, requestGoogleToken, revokeGoogleToken } from "./google-auth.mjs";
import { managedGoogleKey } from "./storage.mjs";
import { matchesGoogleDeletion, queueGoogleChange, queueSeriesDeletion, readGoogleSeries,
  retryConflict, retryTime, sendGoogleChange } from "./google-writes.mjs";

function covers(snapshot, range) {
  return snapshot && snapshot.start <= range.start && snapshot.end >= range.end;
}

const deletionRetention = 24 * 60 * 60 * 1000;
const recentDeletions = (profile) => (profile.deleted ?? []).filter(({ at }) => Date.now() - at < deletionRetention);

export class GoogleCalendarReader {
  #store;
  #api;
  #loadOAuth;
  #onChange;
  #oauth;
  #session;
  #profile;
  #request;
  #timer;
  #operation = 0;
  #selecting = false;
  #jobs = [];
  #rememberedGoogle = false;
  #seriesVersions = new Map();

  clientId = "";
  status = "signed-out";
  preparing = false;
  ready = false;
  reading = false;
  error = "";

  constructor({ store, api = googleAPI(), loadOAuth = googleOAuth, onChange = () => {} }) {
    this.#store = store;
    this.#api = api;
    this.#loadOAuth = loadOAuth;
    this.#onChange = onChange;
  }

  get connected() { return this.status === "connected" && this.#session?.expiresAt > Date.now(); }
  get email() { return this.connected ? this.#session.email : ""; }
  get calendars() { return this.connected ? this.#profile?.calendars ?? [] : []; }
  get selected() { return this.connected ? this.#profile?.selected ?? [] : []; }
  get lastRead() { return this.connected ? this.#profile?.lastRead : undefined; }
  get lastWrite() { return this.connected ? this.#profile?.lastWrite : undefined; }
  get writeGranted() { return this.connected && this.#session.writeGranted; }
  get waitingForDestination() { return this.#rememberedGoogle && !this.destination; }
  get jobs() { return this.connected ? this.#jobs : []; }
  get destinations() { return this.calendars.filter(canWrite); }
  get destination() {
    return this.destinations.find(({ id }) => id === this.#profile?.destination)?.id ?? "";
  }

  async initialize() {
    const clientId = await this.#store.read("client");
    if (isGoogleClientID(clientId)) {
      this.clientId = clientId;
      this.#rememberedGoogle = await this.#store.usesGoogleByDefault();
    }
  }

  async attachManagedAccount(profile, range, { offline = false } = {}) {
    const key = managedGoogleKey(profile.sub);
    const [saved, jobs] = await Promise.all([this.#store.read(key), this.#store.outbox(key)]);
    this.#session = { key, email: profile.email, writeGranted: true, expiresAt: Infinity, token: "" };
    this.#profile = { selected: saved?.selected, snapshots: saved?.snapshots ?? new Map(),
      calendars: offline ? saved?.calendars ?? [] : [], catalogReady: offline && !!saved?.calendars,
      lastRead: saved?.lastRead, lastWrite: saved?.lastWrite, destination: saved?.destination,
      deleted: recentDeletions(saved ?? {}) };
    this.#rememberedGoogle = !!saved?.destination;
    this.#jobs = jobs;
    this.status = "connected";
    this.#onChange();
    if (!offline) await this.refresh(range, { calendars: true, force: true });
  }

  async configure(value) {
    const clientId = value.trim();
    if (!isGoogleClientID(clientId)) throw new Error("ウェブ用OAuthクライアントIDを入力してください。");
    if (this.connected || this.status === "authorizing" || this.status === "disconnecting") return;
    if (clientId !== this.clientId) {
      await this.#store.clear(clientId);
      this.#rememberedGoogle = false;
    }
    this.clientId = clientId;
    this.error = "";
    this.status = "signed-out";
    await this.prepare();
  }

  async prepare() {
    if (!this.clientId || this.ready || this.preparing) return;
    this.preparing = true;
    this.#onChange();
    try {
      this.#oauth = await this.#loadOAuth();
      this.ready = true;
    } catch {
      this.error = "Google認可を準備できませんでした。通信が戻ってから再試行してください。";
    } finally {
      this.preparing = false;
      this.#onChange();
    }
  }

  async connect(range) {
    if (!this.ready || this.connected || ["authorizing", "disconnecting"].includes(this.status)) return;
    const operation = ++this.#operation;
    const reauthorize = this.status === "expired" || this.status === "permission-required";
    this.status = "authorizing";
    this.error = "";
    const authorization = requestGoogleToken(this.#oauth, this.clientId, { reauthorize });
    this.#onChange();
    try {
      const credentials = await authorization;
      const account = await this.#api.account(credentials.token);
      const key = JSON.stringify([this.clientId, account.id]);
      const [saved, jobs] = await Promise.all([this.#store.read(key), this.#store.outbox(key)]);
      if (operation !== this.#operation) return;
      this.#session = { ...credentials, key, email: account.email };
      this.#profile = { selected: saved?.selected, snapshots: saved?.snapshots ?? new Map(), calendars: [],
        catalogReady: false, lastRead: saved?.lastRead, lastWrite: saved?.lastWrite,
        destination: saved?.destination, deleted: recentDeletions(saved ?? {}) };
      this.#jobs = jobs;
      this.status = "connected";
      this.#timer = setTimeout(() => this.#expire(), Math.max(0, credentials.expiresAt - Date.now()));
      this.#onChange();
      await this.refresh(range, { calendars: true, force: true });
    } catch (error) {
      if (operation !== this.#operation) return;
      this.status = error.permissionRequired || error.reauthorize ? "permission-required" : "signed-out";
      this.error = error.message;
      this.#onChange();
    }
  }

  async disconnect() {
    if (this.status === "disconnecting" || this.status === "authorizing") return;
    const token = this.connected ? this.#session.token : null;
    this.#reset("disconnecting");
    this.#onChange();
    let removed = false;
    let revoked = false;
    try {
      await this.#store.clear(this.clientId);
      this.#rememberedGoogle = false;
      removed = true;
      if (token) revoked = await revokeGoogleToken(this.#oauth, token);
    } catch { /* The reset already hid the Google records. Allow cleanup to be retried. */ }
    this.status = "signed-out";
    this.error = !removed ? "端末内のGoogle取得データを削除できませんでした。もう一度お試しください。"
      : !revoked ? "端末内のGoogle取得データを削除しました。Google側の権限はGoogleアカウントで確認してください。" : "";
    this.#onChange();
  }

  remoteDisconnect() {
    this.#reset("signed-out");
    this.#rememberedGoogle = false;
    this.#onChange();
  }

  async select(calendarId, selected, range) {
    if (!this.connected || this.reading || !this.calendars.some((calendar) => calendar.id === calendarId && canRead(calendar))) return;
    const previous = this.#profile;
    const ids = new Set(previous.selected);
    if (selected) ids.add(calendarId);
    else ids.delete(calendarId);
    const next = { ...previous, selected: [...ids] };
    const session = this.#session;
    this.#selecting = true;
    this.reading = true;
    this.#onChange();
    try {
      await this.#store.put(session.key, next);
      if (session !== this.#session) return;
      this.#profile = next;
      this.#selecting = false;
      this.reading = false;
      await this.refresh(range, { force: selected });
    } catch {
      if (session !== this.#session) return;
      this.error = "Googleカレンダーの選択を保存できませんでした。";
    } finally {
      if (session === this.#session && !this.#request) {
        this.#selecting = false;
        this.reading = false;
        this.#onChange();
      }
    }
  }

  async setDestination(id) {
    if (!this.connected || this.reading || (id && !this.destinations.some((item) => item.id === id))) return;
    const session = this.#session;
    const profile = { ...this.#profile, destination: id,
      selected: id ? [...new Set([...this.selected, id])] : this.selected };
    this.#selecting = this.reading = true;
    this.#onChange();
    try {
      await this.#store.putDestination(session.key, profile);
      if (session === this.#session) {
        this.#profile = profile;
        this.#rememberedGoogle = !!id;
      }
    } finally {
      if (session === this.#session) {
        this.#selecting = this.reading = false;
        this.#onChange();
      }
    }
  }

  async prepareSeries(original) {
    const session = this.#session;
    const calendar = this.destinations.find(({ id }) => id === original.calendarId);
    if (!calendar || original.account !== session.key || !original.recurringEventId ||
        globalThis.navigator?.onLine === false) return;
    const version = await readGoogleSeries(this.#api, calendar, original.recurringEventId, session.token);
    if (session === this.#session) {
      const key = googleEventKey(session.key, calendar.id, original.recurringEventId);
      if (version) this.#seriesVersions.set(key, version);
      else this.#seriesVersions.delete(key);
    }
    return version;
  }

  async change(calendarId, entry, original, range, { remove = false, series = false } = {}) {
    const session = this.#session;
    const calendar = this.destinations.find(({ id }) => id === calendarId);
    if (!calendar || (remove && !original) || (original && (!(remove ? original.deletable : original.editable) ||
        original.calendarId !== calendarId || original.account !== session.key))) {
      throw new Error("このGoogleカレンダーに保存できません。認可と編集権限を確認してください。");
    }
    let master = series ? this.#seriesVersions.get(googleEventKey(session.key, calendar.id, original.recurringEventId)) : undefined;
    if (series && !master && globalThis.navigator?.onLine !== false) {
      try { master = await this.prepareSeries(original); }
      catch (error) {
        if (error.reauthorize && session === this.#session) this.#expire(error);
        if (!error.retryable && ![404, 410].includes(error.status)) throw error;
      }
    }
    if (session !== this.#session || !this.connected) throw new Error("Googleで再認可してから削除してください。");
    const jobs = await this.#store.updateOutbox(session.key, (current) => series
      ? queueSeriesDeletion(current, calendar, original, master)
      : queueGoogleChange(current, calendar, entry, original, remove));
    if (session !== this.#session) return;
    this.#jobs = jobs;
    this.#onChange();
    void this.refresh(range, { force: true, queued: true });
  }

  async resolve(mutation, choice, range) {
    if (!this.connected) return;
    const session = this.#session;
    const jobs = await this.#store.updateOutbox(session.key, (current) => current.flatMap((job) => {
      if (job.mutation !== mutation || job.conflict === undefined) return [job];
      if (choice !== "google" && !this.destinations.some(({ id }) => id === job.calendarId)) {
        throw new Error("このGoogleカレンダーに書き込む権限がありません。");
      }
      if (choice !== "google" && job.conflict && job.action === "patch" && job.conflict.restricted === true) {
        throw new Error("この予定はGoogle側の現在の種類では編集できません。");
      }
      const resolved = retryConflict(job, choice);
      return resolved ? [resolved] : [];
    }));
    if (session !== this.#session) return;
    this.#jobs = jobs;
    this.#onChange();
    void this.refresh(range, { force: true, queued: true });
  }

  events() {
    if (!this.connected) return [];
    const account = this.#session.key;
    return this.calendars.filter(canRead).flatMap((calendar) => {
      const jobs = this.#jobs.filter((job) => job.calendarId === calendar.id);
      const deletions = recentDeletions(this.#profile).filter(({ calendarId }) => calendarId === calendar.id);
      const snapshot = this.selected.includes(calendar.id) ? this.#profile.snapshots.get(calendar.id)?.records ?? [] : [];
      const records = snapshot.filter((event) => !jobs.some((job) => matchesGoogleDeletion(job, event)) &&
          !deletions.some((deletion) => matchesGoogleDeletion(deletion, event)))
        .map((event) => ({ ...projectGoogleEvent(account, calendar, event), account }));
      for (const job of jobs) {
        if (job.action === "delete") continue;
        const id = googleEventKey(account, calendar.id, job.id);
        records.push({ ...job.draft, id, account, eventId: job.id, calendarId: calendar.id, calendarName: calendar.name,
          calendar: "google", source: "google", color: calendar.color, etag: job.etag, pendingMutation: job.mutation,
          editable: canWrite(calendar) && !job.attempts, deletable: canWrite(calendar) && !job.attempts,
          permissionNote: job.attempts ? "この予定には送信待ちの変更があります。" : "",
          syncStatus: job.conflict !== undefined ? "競合" : "送信待ち" });
      }
      return records;
    });
  }

  async refresh(range, { calendars = false, force = false, queued = false, retry = false } = {}) {
    if (this.#selecting) return;
    if (!this.connected) {
      if (this.status === "connected") this.#expire();
      return;
    }
    if (globalThis.navigator?.onLine === false) return;
    const previous = this.#request;
    const needsCalendars = calendars || !!previous?.calendars || !this.#profile.catalogReady;
    if (!queued && !retry && previous && previous.range?.start === range?.start && previous.range?.end === range?.end
        && (!needsCalendars || previous.calendars)) return;
    if (previous?.writing || previous?.next) {
      previous.next = { range, options: { force: true, queued: true,
        calendars: calendars || previous.next?.options.calendars, retry: retry || previous.next?.options.retry } };
      return;
    }
    if (!needsCalendars && !force && !this.#jobs.length && this.selected.every((id) => {
      const snapshot = this.#profile.snapshots.get(id);
      return range && covers(snapshot, range) && Date.now() - snapshot.readAt < 60000;
    })) {
      if (previous) {
        previous.controller.abort();
        this.#request = null;
        this.reading = false;
        this.#onChange();
      }
      return;
    }
    previous?.controller.abort();
    const controller = new AbortController();
    const request = { controller, range, calendars: needsCalendars };
    this.#request = request;
    const session = this.#session;
    const current = () => request === this.#request && session === this.#session && this.connected;
    this.reading = true;
    this.error = "";
    this.#onChange();

    try {
      let profile = this.#profile;
      const messages = [];
      const flush = async () => {
        request.writing = true;
        try { await this.#flush(session, controller.signal, current, retry); }
        finally { request.writing = false; }
      };
      // Once the account's calendar list is confirmed, writes don't depend on another read.
      const alreadyConfirmed = profile.catalogReady;
      if (alreadyConfirmed && !retry) {
        await flush();
        if (!current()) return;
        profile = this.#profile;
      }
      if (request.calendars) {
        let list;
        try { list = await this.#api.calendars(session.token, controller.signal); }
        catch (error) {
          if (error.reauthorize || !alreadyConfirmed) throw error;
          messages.push("カレンダー一覧 · " + error.message);
        }
        if (!current()) return;
        if (list) {
          const readable = new Set(list.filter(canRead).map(({ id }) => id));
          const selected = (profile.selected ?? list.filter((item) => item.primary && !item.hidden).map((item) => item.id))
            .filter((id) => readable.has(id));
          const snapshots = new Map([...profile.snapshots].filter(([id]) => readable.has(id)));
          const destination = profile.destination ??
            (list.find((item) => item.primary && canWrite(item)) ?? list.find(canWrite))?.id ?? "";
          if (destination && profile.destination === undefined && !selected.includes(destination)) selected.push(destination);
          profile = { ...profile, calendars: list, selected, snapshots, destination, catalogReady: true };
          await this.#store.putDestination(session.key, profile);
          if (!current()) return;
          this.#profile = profile;
          this.#rememberedGoogle = !!destination;
          this.#onChange();
        }
      }

      if (!alreadyConfirmed || retry) await flush();
      if (!current()) return;
      profile = this.#profile;
      if (range && (profile.selected.length || profile.destination)) {
        const snapshots = new Map(profile.snapshots);
        let deleted = recentDeletions(profile);
        for (const calendar of profile.calendars.filter(({ id }) =>
          profile.selected.includes(id) || profile.destination === id)) {
          try {
            const records = await this.#api.events(calendar, range, session.token, controller.signal);
            if (!current()) return;
            deleted = await this.#confirmedRestores(deleted, calendar, records, session.token, controller.signal);
            if (!current()) return;
            snapshots.set(calendar.id, { ...range, records, readAt: Date.now() });
          } catch (error) {
            if (!current()) return;
            if (error.reauthorize) throw error;
            if ([403, 404, 410].includes(error.status)) snapshots.delete(calendar.id);
            messages.push(calendar.name + "：" + error.message);
          }
        }
        const updated = { ...profile, snapshots, deleted, lastRead: messages.length ? profile.lastRead : Date.now() };
        await this.#store.put(session.key, updated);
        if (!current()) return;
        this.#profile = updated;
      }
      this.error = messages.join("\n");
    } catch (error) {
      if (!current()) return;
      if (error.reauthorize) this.#expire(error);
      else this.error = error.message;
    } finally {
      if (request === this.#request) {
        this.#request = null;
        this.reading = false;
        this.#onChange();
        if (request.next) void this.refresh(request.next.range, request.next.options);
      }
    }
  }

  async #confirmedRestores(markers, calendar, records, token, signal) {
    const restored = new Set();
    for (const marker of markers) {
      if (marker.calendarId !== calendar.id || !records.some((record) => matchesGoogleDeletion(marker, record))) continue;
      try {
        const remote = await this.#api.getEvent(calendar, marker.id, token, signal);
        if (remote?.status !== "cancelled" && remote?.etag && remote.etag !== marker.etag) restored.add(marker);
      } catch (error) {
        if (signal.aborted || error.reauthorize) throw error;
        // Keep the deletion visible as a deletion while Google cannot confirm a restore.
      }
    }
    return markers.filter((marker) => !restored.has(marker));
  }

  async #flush(session, signal, current, retry) {
    const flush = async () => {
      if (!current()) return;
      const initial = await this.#store.outbox(session.key);
      if (!current()) return;
      this.#jobs = initial;
      for (const candidate of initial) {
        if (!current()) return;
        if (candidate.conflict !== undefined || (candidate.blocked && !retry) ||
            (!retry && candidate.retryAt > Date.now()) || candidate.rateLimitedUntil > Date.now()) continue;
        const calendar = this.destinations.find(({ id }) => id === candidate.calendarId);
        if (!calendar) {
          await this.#updateJob(session, candidate, { blocked: true, error: "Googleカレンダーの編集権限を確認してください。" });
          continue;
        }
        let job;
        const claimed = await this.#store.updateOutbox(session.key, (jobs) => jobs.map((item) => {
          if (item.mutation !== candidate.mutation) return item;
          job = { ...item, attempts: item.attempts + 1, lastAttempt: Date.now(), blocked: false };
          return job;
        }));
        if (!current()) return;
        this.#jobs = claimed;
        if (!job) continue;
        try {
          const result = await sendGoogleChange(this.#api, calendar, job, session.token, signal);
          if (!current()) return;
          const remote = normalizeEvent(result.remote, calendar.timeZone);
          if (result.conflict) {
            await this.#updateJob(session, job, {
              conflict: remote ?? (result.remote ? { restricted: true, etag: result.remote.etag,
                title: result.remote.summary || "Googleの予定" } : null),
              reviewSeries: result.reviewSeries === true,
              error: result.reviewSeries ? "シリーズ全体の削除を確認してください。" : "Google側にも変更があります。",
            });
            continue;
          }
          if (job.action !== "delete" && !remote) throw new GoogleReadError("Googleへの反映結果を確認できませんでした。");
          const snapshots = new Map(this.#profile.snapshots);
          const previous = snapshots.get(calendar.id);
          const records = (previous?.records ?? []).filter((record) => !matchesGoogleDeletion(job, record));
          if (remote) records.push(remote);
          snapshots.set(calendar.id, { ...previous, records });
          const selected = job.action === "insert" ? [...new Set([...this.selected, calendar.id])] : this.selected;
          const lastWrite = { method: { insert: "POST", patch: "PATCH", delete: "DELETE" }[job.action],
            calendar: calendar.name, at: Date.now() };
          const deleted = recentDeletions(this.#profile);
          if (job.action === "delete") deleted.push({ id: job.id, calendarId: calendar.id, series: job.series,
            etag: job.etag, at: lastWrite.at });
          const profile = { ...this.#profile, snapshots, selected, lastWrite, deleted };
          await this.#store.put(session.key, profile);
          if (!current()) return;
          this.#profile = profile;
          await this.#updateJob(session, job, null);
        } catch (error) {
          if (!current()) return;
          if (error.reauthorize) {
            await this.#updateJob(session, job, { error: error.message, blocked: false, retryAt: 0, rateLimitedUntil: 0 });
            throw error;
          }
          const temporary = error.retryable !== false;
          await this.#updateJob(session, job, { error: error.message || "Googleに変更を送信できませんでした。",
            blocked: !temporary, retryAt: temporary ? retryTime(job, error) : 0,
            rateLimitedUntil: error.retryAfter ? Date.now() + error.retryAfter : 0 });
        }
      }
    };
    if (globalThis.navigator?.locks) await navigator.locks.request("hibi-techou-google:" + session.key, { signal }, flush);
    else await flush();
  }

  async #updateJob(session, existing, changes) {
    const jobs = await this.#store.updateOutbox(session.key, (current) => current.flatMap((job) =>
      job.mutation !== existing.mutation ? [job] : changes ? [{ ...job, ...changes }] : []));
    if (session === this.#session) this.#jobs = jobs;
  }

  #reset(status) {
    ++this.#operation;
    clearTimeout(this.#timer);
    this.#request?.controller.abort();
    this.#request = null;
    this.#session = undefined;
    this.#profile = undefined;
    this.#jobs = [];
    this.#seriesVersions.clear();
    this.#selecting = false;
    this.status = status;
    this.reading = false;
    this.error = "";
  }

  #expire(error) {
    this.#reset("expired");
    this.error = ["Googleカレンダーの同期には再認可が必要です。", error?.message].filter(Boolean).join("\n");
    this.#onChange();
  }
}
