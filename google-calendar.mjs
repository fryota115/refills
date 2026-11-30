import { canRead, googleAPI, projectGoogleEvent } from "./google-api.mjs";
import { googleOAuth, isGoogleClientID, requestGoogleToken, revokeGoogleToken } from "./google-auth.mjs";

function covers(snapshot, range) {
  return snapshot && snapshot.start <= range.start && snapshot.end >= range.end;
}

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

  async initialize() {
    const clientId = await this.#store.read("client");
    if (isGoogleClientID(clientId)) this.clientId = clientId;
  }

  async configure(value) {
    const clientId = value.trim();
    if (!isGoogleClientID(clientId)) throw new Error("ウェブ用OAuthクライアントIDを入力してください。");
    if (this.connected || this.status === "authorizing" || this.status === "disconnecting") return;
    if (clientId !== this.clientId) await this.#store.clear(clientId);
    this.clientId = clientId;
    this.error = "";
    this.status = "signed-out";
    await this.prepare();
  }

  async prepare() {
    if (!this.clientId || this.ready || this.preparing) return;
    this.preparing = true;
    this.error = "";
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
    this.status = "authorizing";
    this.error = "";
    const authorization = requestGoogleToken(this.#oauth, this.clientId);
    this.#onChange();
    try {
      const credentials = await authorization;
      const account = await this.#api.account(credentials.token);
      const key = JSON.stringify([this.clientId, account.id]);
      const saved = await this.#store.read(key);
      if (operation !== this.#operation) return;
      this.#session = { ...credentials, key, email: account.email };
      this.#profile = { selected: saved?.selected, snapshots: saved?.snapshots ?? new Map(), calendars: [],
        catalogReady: false, lastRead: saved?.lastRead };
      this.status = "connected";
      this.#timer = setTimeout(() => this.#expire(), Math.max(0, credentials.expiresAt - Date.now()));
      this.#onChange();
      await this.refresh(range, { calendars: true, force: true });
    } catch (error) {
      if (operation !== this.#operation) return;
      this.status = "signed-out";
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

  events() {
    if (!this.connected) return [];
    return this.calendars.filter((calendar) => this.selected.includes(calendar.id) && canRead(calendar))
      .flatMap((calendar) => (this.#profile.snapshots.get(calendar.id)?.records ?? [])
        .map((event) => projectGoogleEvent(this.#session.key, calendar, event)));
  }

  async refresh(range, { calendars = false, force = false } = {}) {
    if (this.#selecting) return;
    if (!this.connected) {
      if (this.status === "connected") this.#expire();
      return;
    }
    const previous = this.#request;
    const needsCalendars = calendars || !!previous?.calendars || !this.#profile.catalogReady;
    if (previous && previous.range?.start === range?.start && previous.range?.end === range?.end
        && (!needsCalendars || previous.calendars)) return;
    if (!needsCalendars && !force && this.selected.every((id) => {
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
      if (request.calendars) {
        const list = await this.#api.calendars(session.token, controller.signal);
        if (!current()) return;
        const readable = new Set(list.filter(canRead).map(({ id }) => id));
        const selected = (profile.selected ?? list.filter((item) => item.primary && !item.hidden).map((item) => item.id))
          .filter((id) => readable.has(id));
        const snapshots = new Map([...profile.snapshots].filter(([id]) => readable.has(id)));
        profile = { ...profile, calendars: list, selected, snapshots, catalogReady: true };
        await this.#store.put(session.key, profile);
        if (!current()) return;
        this.#profile = profile;
        this.#onChange();
      }

      const messages = [];
      if (range && profile.selected.length) {
        const snapshots = new Map(profile.snapshots);
        for (const calendar of profile.calendars.filter(({ id }) => profile.selected.includes(id))) {
          try {
            const records = await this.#api.events(calendar, range, session.token, controller.signal);
            if (!current()) return;
            snapshots.set(calendar.id, { ...range, records, readAt: Date.now() });
          } catch (error) {
            if (!current()) return;
            if (error.reauthorize) throw error;
            if ([403, 404, 410].includes(error.status)) snapshots.delete(calendar.id);
            messages.push(calendar.name + "：" + error.message);
          }
        }
        const updated = { ...profile, snapshots, lastRead: messages.length ? profile.lastRead : Date.now() };
        await this.#store.put(session.key, updated);
        if (!current()) return;
        this.#profile = updated;
      }
      this.error = messages.join("\n");
    } catch (error) {
      if (!current()) return;
      if (error.reauthorize) this.#expire();
      else this.error = error.message;
    } finally {
      if (request === this.#request) {
        this.#request = null;
        this.reading = false;
        this.#onChange();
      }
    }
  }

  #reset(status) {
    ++this.#operation;
    clearTimeout(this.#timer);
    this.#request?.controller.abort();
    this.#request = null;
    this.#session = undefined;
    this.#profile = undefined;
    this.#selecting = false;
    this.status = status;
    this.reading = false;
    this.error = "";
  }

  #expire() {
    this.#reset("expired");
    this.error = "Googleの予定を表示するには、もう一度認可してください。";
    this.#onChange();
  }
}
