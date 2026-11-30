import { managedGoogleKey, openStorage } from "./storage.mjs";

const result = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const completed = (transaction) => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onabort = () => reject(transaction.error ?? new Error("端末のデータを取り込めませんでした。"));
});

function legacySubject(key) {
  try {
    const values = JSON.parse(key);
    if (Array.isArray(values) && values.length === 2 && typeof values[1] === "string") return values[1];
  } catch { /* The same store also holds settings. */ }
}

export async function importLegacyPlanner(target, subject, factory = indexedDB) {
  if (target.name !== "hibi-techou-account-" + subject) throw new Error("取り込み先のアカウントが一致しません。");
  const imported = await result(target.transaction("documents").objectStore("documents").get("legacy-imported"));
  if (imported) return false;
  const legacy = await openStorage(factory);
  try {
    const source = legacy.transaction(["documents", "google", "googleOutbox"], "readwrite");
    const sourceDone = completed(source);
    const documents = source.objectStore("documents");
    const profiles = source.objectStore("google");
    const outbox = source.objectStore("googleOutbox");
    let planner, preference, jobs;
    let rejected = "";
    const reads = [documents.get("planner"), documents.get("legacy-owner"), profiles.getAllKeys(), profiles.getAll(),
      outbox.getAllKeys(), outbox.getAll()];
    reads.at(-1).onsuccess = () => {
      const [saved, owner, profileKeys, profileValues, jobKeys, jobValues] = reads.map((item) => item.result);
      const subjects = new Set([...profileKeys, ...jobKeys].map(legacySubject).filter(Boolean));
      if ((owner && owner !== subject) || [...subjects].some((id) => id !== subject)) {
        rejected = "旧版のデータは別のGoogleアカウントに関連付けられています。元の利用者を確認してください。";
        return;
      }
      const changes = jobValues.flat();
      const unique = new Map(changes.map((job) => [JSON.stringify([job.calendarId, job.id]), job]));
      if (unique.size !== changes.length) {
        rejected = "同じ予定に対する旧版の未送信操作が複数あります。旧版で同期してから取り込んでください。";
        return;
      }
      const sourceProfile = profileValues.find((_, index) => legacySubject(profileKeys[index]) === subject);
      if (sourceProfile) {
        const { selected, destination } = sourceProfile;
        preference = { selected, destination };
      }
      documents.put(subject, "legacy-owner");
      planner = saved;
      jobs = changes;
    };
    await sourceDone;
    if (rejected) throw new Error(rejected);
    if (!planner) return false;

    const tx = target.transaction(["documents", "google", "googleOutbox"], "readwrite");
    const done = completed(tx);
    const docs = tx.objectStore("documents");
    const google = tx.objectStore("google");
    const queued = tx.objectStore("googleOutbox");
    const key = managedGoogleKey(subject);
    const existing = [docs.get("legacy-imported"), docs.get("planner"), google.get(key), queued.get(key)];
    let changed = false;
    existing.at(-1).onsuccess = () => {
      const [previousCopy, current, currentProfile, currentJobs] = existing.map((item) => item.result);
      if (previousCopy) return;
      const appendNew = (items, older) => [...items, ...older.filter((item) => !items.some(({ id }) => id === item.id))];
      docs.put({ ...current, events: appendNew(current.events, planner.events.filter(({ sample }) => !sample)),
        tasks: appendNew(current.tasks, planner.tasks), settings: planner.settings }, "planner");
      if (preference) google.put({ ...currentProfile, ...preference }, key);
      if (jobs.length) {
        const pending = currentJobs ?? [];
        queued.put([...pending, ...jobs.filter((job) => !pending.some((item) =>
          item.calendarId === job.calendarId && item.id === job.id))], key);
      }
      docs.put(true, "legacy-imported");
      changed = true;
    };
    await done;
    return changed;
  } finally {
    legacy.close();
  }
}
