const DB_NAME = "open-canvas-studio";
const DB_VERSION = 1;
const PROJECT_STORE = "projects";

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.addEventListener("complete", resolve);
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function openDatabase() {
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.addEventListener("upgradeneeded", () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(PROJECT_STORE)) {
      const store = db.createObjectStore(PROJECT_STORE, { keyPath: "id" });
      store.createIndex("updatedAt", "updatedAt");
    }
  });
  return requestToPromise(request);
}

async function listLocalProjects() {
  const db = await openDatabase();
  const transaction = db.transaction(PROJECT_STORE, "readonly");
  const records = await requestToPromise(transaction.objectStore(PROJECT_STORE).getAll());
  await transactionDone(transaction);
  db.close();
  return records.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function getLocalProject(id) {
  const db = await openDatabase();
  const transaction = db.transaction(PROJECT_STORE, "readonly");
  const record = await requestToPromise(transaction.objectStore(PROJECT_STORE).get(id));
  await transactionDone(transaction);
  db.close();
  return record || null;
}

async function putLocalProject(record) {
  const db = await openDatabase();
  const transaction = db.transaction(PROJECT_STORE, "readwrite");
  transaction.objectStore(PROJECT_STORE).put(record);
  await transactionDone(transaction);
  db.close();
}

async function removeLocalProject(id) {
  const db = await openDatabase();
  const transaction = db.transaction(PROJECT_STORE, "readwrite");
  transaction.objectStore(PROJECT_STORE).delete(id);
  await transactionDone(transaction);
  db.close();
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok || !value.ok) {
    const error = new Error(value.error || `HTTP ${response.status}`);
    error.status = response.status;
    error.code = value.code || "";
    error.payload = value;
    throw error;
  }
  return value;
}

export async function listProjects() {
  const local = await listLocalProjects();
  try {
    const remote = (await request("/api/projects")).projects || [];
    const merged = new Map(remote.map((record) => [record.id, record]));
    for (const record of local) {
      const serverRecord = merged.get(record.id);
      if (!serverRecord || String(record.updatedAt) > String(serverRecord.updatedAt)) {
        const synced = await request(`/api/projects/${encodeURIComponent(record.id)}`, {
          method: "POST", body: JSON.stringify({ ...record, baseRevision: record.revision || "" }),
        });
        merged.set(record.id, synced.project);
      }
    }
    for (const record of merged.values()) await putLocalProject(record);
    return [...merged.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  } catch {
    return local;
  }
}

export async function getProject(id) {
  try {
    const record = (await request(`/api/projects/${encodeURIComponent(id)}`)).project;
    await putLocalProject(record);
    return record;
  } catch {
    const record = await getLocalProject(id);
    if (record) {
      try {
        await request(`/api/projects/${encodeURIComponent(record.id)}`, { method: "POST", body: JSON.stringify(record) });
      } catch {
        // The local record will be retried during the next load or project listing.
      }
    }
    return record;
  }
}

export async function putProject(record) {
  const existing = await getLocalProject(record.id);
  const outbound = { ...record, baseRevision: existing?.revision || record.revision || "" };
  try {
    const result = await request(`/api/projects/${encodeURIComponent(record.id)}`, { method: "POST", body: JSON.stringify(outbound) });
    await putLocalProject(result.project);
    return result.project;
  } catch (error) {
    await putLocalProject({ ...record, revision: existing?.revision || record.revision || "" });
    if (error.code === "PROJECT_CONFLICT") throw error;
    // IndexedDB remains the offline source until the next successful sync.
    return record;
  }
}

export async function removeProject(id) {
  await removeLocalProject(id);
  try {
    await request(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    // Local deletion still succeeds while offline.
  }
}
