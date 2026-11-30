const requiredScopes = [
  "openid",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events",
];
const gisURL = "https://accounts.google.com/gsi/client";
let loading;

export function isGoogleClientID(value) {
  return typeof value === "string" && /^[\w-]+\.apps\.googleusercontent\.com$/.test(value);
}

export async function googleOAuth() {
  if (globalThis.google?.accounts?.oauth2) return globalThis.google.accounts.oauth2;
  loading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = gisURL;
    script.async = true;
    const fail = () => {
      clearTimeout(timeout);
      script.remove();
      reject(new Error("Google認可を準備できませんでした。通信状態を確認して再試行してください。"));
    };
    const timeout = setTimeout(fail, 15000);
    script.onerror = fail;
    script.onload = () => {
      const oauth = globalThis.google?.accounts?.oauth2;
      if (!oauth) return fail();
      clearTimeout(timeout);
      resolve(oauth);
    };
    document.head.append(script);
  }).catch((error) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export function requestGoogleToken(oauth, clientId) {
  // Call directly in the button handler. An awaited script download would lose the user gesture.
  return new Promise((resolve, reject) => {
    const popupError = (type) => {
      if (type === "popup_failed_to_open") return "Google認可のウィンドウを開けませんでした。Safariのポップアップ設定を確認してください。";
      if (type === "popup_closed") return "Google認可が取り消されました。";
      return "Google認可を完了できませんでした。もう一度お試しください。";
    };
    const timeout = setTimeout(() => reject(new Error(popupError())), 120000);
    const fail = (message) => { clearTimeout(timeout); reject(new Error(message)); };
    try {
      const client = oauth.initTokenClient({
        client_id: clientId, scope: [...requiredScopes, "email"].join(" "), include_granted_scopes: false,
        error_callback: ({ type } = {}) => fail(popupError(type)),
        callback: (result = {}) => {
          if (result.error === "access_denied") return fail("Googleカレンダーの連携が許可されませんでした。");
          if (result.error) return fail(popupError());
          const seconds = Number(result.expires_in);
          if (!oauth.hasGrantedAllScopes(result, ...requiredScopes)) {
            return fail("Googleカレンダーの一覧と予定の読み書き権限を許可してください。");
          }
          if (typeof result.access_token !== "string" || !result.access_token || !Number.isFinite(seconds) || seconds <= 0) {
            return fail("Googleの認可を確認できませんでした。");
          }
          clearTimeout(timeout);
          resolve({ token: result.access_token, expiresAt: Date.now() + seconds * 1000 });
        },
      });
      client.requestAccessToken({ prompt: "select_account" });
    } catch {
      fail(popupError());
    }
  });
}

export function revokeGoogleToken(oauth, token) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(false), 8000);
    const finish = (ok) => { clearTimeout(timeout); resolve(ok); };
    try {
      oauth.revoke(token, (result) => finish(result?.successful === true));
    } catch {
      finish(false);
    }
  });
}
