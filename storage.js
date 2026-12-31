// IndexedDB persistence for Morph Sampler (samples + projects)
const DB_NAME = "morph-sampler-db";
const DB_VER = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("samples")) {
        db.createObjectStore("samples", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("projects")) {
        db.createObjectStore("projects", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveSample(sample) {
  const db = await openDB();
  const channels = [];
  for (let c = 0; c < sample.buffer.numberOfChannels; c++) {
    channels.push(new Float32Array(sample.buffer.getChannelData(c)));
  }
  const rec = {
    id: sample.id,
    name: sample.name,
    createdAt: sample.createdAt || Date.now(),
    sampleRate: sample.buffer.sampleRate,
    length: sample.buffer.length,
    channels,
    pitch: sample.pitch || null,
    loop: sample.loop || null,
    slices: sample.slices || [],
    melody: sample.melody || []
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction("samples", "readwrite");
    tx.objectStore("samples").put(rec);
    tx.oncomplete = () => resolve(rec.id);
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAllSamples(audioCtx) {
  const db = await openDB();
  const recs = await new Promise((resolve, reject) => {
    const tx = db.transaction("samples", "readonly");
    const req = tx.objectStore("samples").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  recs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return recs.map((r) => {
    const buf = audioCtx.createBuffer(r.channels.length, r.length, r.sampleRate);
    for (let c = 0; c < r.channels.length; c++) {
      buf.copyToChannel(r.channels[c], c);
    }
    return {
      id: r.id,
      name: r.name,
      createdAt: r.createdAt,
      buffer: buf,
      pitch: r.pitch,
      loop: r.loop,
      slices: r.slices || [],
      melody: r.melody || []
    };
  });
}

export async function deleteSample(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("samples", "readwrite");
    tx.objectStore("samples").delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveProject(project) {
  const db = await openDB();
  const rec = { ...project, id: project.id || "default", updatedAt: Date.now() };
  return new Promise((resolve, reject) => {
    const tx = db.transaction("projects", "readwrite");
    tx.objectStore("projects").put(rec);
    tx.oncomplete = () => resolve(rec.id);
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadProject(id = "default") {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("projects", "readonly");
    const req = tx.objectStore("projects").get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
