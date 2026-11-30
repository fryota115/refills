import { encode, randomId, proofPayload } from "./session-proof.mjs";

const recentOffline = 7 * 86400000;
const validAccount = (profile) => /^[A-Za-z0-9_-]{1,128}$/.test(profile?.sub ?? "") &&
  typeof profile.email === "string" && Number.isFinite(profile.expires);
const messages = {
  wrong_code: "コードが一致しません。大文字・小文字を含め、もう一度確認してください。",
  pending: "Googleの認可が完了していません。認可画面に表示されたコードを入力してください。",
  session_invalid: "連携を確認できません。Google認可を始め直してください。",
  setup_required: "Workerの認証設定を確認してください。",
  rate_limited: "操作が集中しています。1分ほど待ってから試してください。",
};

export function openDeviceStore(factory = indexedDB) {
  return new Promise((resolve, reject) => {
    const request = factory.open("hibi-techou-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("auth");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      resolve({
        read: () => new Promise((done, fail) => {
          const read = database.transaction("auth").objectStore("auth").get("device");
          read.onsuccess = () => done(read.result);
          read.onerror = () => fail(read.error);
        }),
        write: (record, expectedId) => new Promise((done, fail) => {
          const tx = database.transaction("auth", "readwrite");
          const store = tx.objectStore("auth");
          const current = store.get("device");
          let changed = false;
          current.onsuccess = () => {
            if (expectedId !== undefined && (current.result?.id ?? null) !== expectedId) return;
            if (record) store.put(record, "device");
            else store.delete("device");
            changed = true;
          };
          tx.oncomplete = () => done(changed);
          tx.onabort = () => fail(tx.error);
        }),
      });
    };
  });
}

export function configuredBackend(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && url.href === url.origin + "/") return url.origin;
  } catch { /* Report configuration errors through startup. */ }
  throw new Error("認証サーバーにはHTTPSのURLを設定してください。");
}

export class DeviceAuthorization {
  #backend;
  #origin;
  #store;
  #fetch;
  #onInvalid;
  #record;

  constructor({ backend, origin = location.origin, store, fetcher = globalThis.fetch.bind(globalThis), onInvalid = () => {} }) {
    this.#backend = backend;
    this.#origin = origin;
    this.#store = store;
    this.#fetch = fetcher;
    this.#onInvalid = onInvalid;
  }

  get profile() { return this.#record?.profile; }
  get pending() {
    const record = this.#record;
    return record && !record.profile && record.expires > Date.now() ? record : undefined;
  }

  async restore() {
    const stored = await this.#store.read();
    this.#record = stored?.backend === this.#backend ? stored : undefined;
    if (!this.profile) return null;
    const record = this.#record;
    try {
      const profile = await this.#json("/auth/session", {}, record);
      if (!validAccount(profile) || profile.sub !== record.profile.sub) throw new Error("アカウントが一致しません。");
      if (!await this.#save({ ...record, profile, verified: Date.now() }, record.id)) return null;
      return { profile, offline: false };
    } catch (error) {
      if (error.status === 401) {
        await this.#save(undefined, record.id);
        return null;
      }
      if (validAccount(record.profile) && record.profile.expires > Date.now() && Date.now() - record.verified < recentOffline) {
        return { profile: record.profile, offline: true };
      }
      throw error;
    }
  }

  async start() {
    const previous = await this.#store.read();
    if (previous?.profile && previous.backend === this.#backend) throw new Error("最新のログイン状態を確認するため、画面を開き直してください。");
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const result = await this.#json("/auth/start", { publicKey: await crypto.subtle.exportKey("jwk", keys.publicKey) });
    if (!/^[A-Za-z0-9_-]{32}$/.test(result.id ?? "") || !Number.isFinite(result.expires)) throw new Error("認可を開始できませんでした。");
    const authorization = new URL(result.authorizationUrl);
    if (authorization.origin !== "https://accounts.google.com" || authorization.pathname !== "/o/oauth2/v2/auth") {
      throw new Error("Googleの認可URLを確認できませんでした。");
    }
    if (!await this.#save({ backend: this.#backend, id: result.id, key: keys.privateKey,
      expires: result.expires, authorizationUrl: authorization.href }, previous?.id ?? null)) {
      throw new Error("別の画面でログイン状態が変更されました。");
    }
    return result;
  }

  async claim(code) {
    const pending = this.pending;
    if (!pending || !/^[A-Za-z0-9_-]{8}$/.test(code)) throw new Error("有効な認可コードを入力してください。");
    const result = await this.#json("/auth/claim", { code }, pending);
    if (!validAccount(result) || !/^[A-Za-z0-9_-]{32}$/.test(result.id ?? "")) throw new Error("アカウントを確認できませんでした。");
    const { id, ...profile } = result;
    if (!await this.#save({ backend: this.#backend, id, key: pending.key, verified: Date.now(), profile }, pending.id)) {
      throw new Error("別の画面でログイン状態が変更されました。");
    }
    return profile;
  }

  async logout() {
    let revoked = true;
    if (this.profile) {
      try { await this.#json("/auth/logout", {}, this.#record); }
      catch (error) { revoked = error.status === 401; }
    }
    await this.#save(undefined, this.#record?.id ?? null);
    return revoked;
  }

  async forgetSession() {
    await this.#save(undefined, this.#record?.id ?? null);
  }

  calendarFetch = async (input, options) => {
    const url = new URL(input);
    if (url.origin !== "https://www.googleapis.com" || !url.pathname.startsWith("/calendar/v3/") || !this.profile) {
      return Response.json({ error: "session_invalid" }, { status: 401 });
    }
    const record = this.#record;
    const response = await this.#request("/calendar", { path: url.pathname.slice("/calendar/v3".length) + url.search,
      method: options.method, ...(options.body ? { body: JSON.parse(options.body) } : {}),
      ...(options.headers["If-Match"] ? { etag: options.headers["If-Match"] } : {}) }, record, options.signal);
    if (response.status === 401) {
      let reason;
      try { reason = (await response.clone().json()).error; } catch { /* Google errors can use a nested object. */ }
      if (reason === "session_invalid") {
        if (record === this.#record) {
          await this.forgetSession();
          this.#onInvalid();
        }
      }
    }
    return response;
  };

  async #save(record, expectedId) {
    const changed = await this.#store.write(record, expectedId);
    this.#record = changed ? record : undefined;
    return changed;
  }

  async #request(path, data, record, signal) {
    const body = JSON.stringify(data);
    const headers = { "Content-Type": "application/json" };
    if (record) {
      const timestamp = Date.now().toString();
      const nonce = randomId();
      const payload = await proofPayload(this.#origin, path, record.id, timestamp, nonce, body);
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, record.key, payload);
      Object.assign(headers, { "X-Refills-Session": record.id, "X-Refills-Time": timestamp,
        "X-Refills-Nonce": nonce, "X-Refills-Proof": encode(signature) });
    }
    return this.#fetch(this.#backend + path, { method: "POST", headers, body, signal: signal ?? AbortSignal.timeout(20000),
      credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
  }

  async #json(path, data, record) {
    const response = await this.#request(path, data, record);
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(messages[result.error] ?? "認証サーバーとの通信に失敗しました。");
      error.status = response.status;
      throw error;
    }
    return result;
  }
}
