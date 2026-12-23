// storage.js — Quản lý IndexedDB cho kho LUT (LUT_Library_DB) và kho bản nháp (Draft_Workspace_DB).
// Tách biệt hoàn toàn metadata với dữ liệu nặng:
//   - LUT_Library_DB:   'lut_meta' (thông tin + dấu vân tay quang học) | 'lut_data' (lưới 17×17×17 Float32Array)
//   - Draft_Workspace_DB: 'draft_meta' (thông số adj + thumbnail nhỏ)  | 'draft_blobs' (ảnh gốc, tuyệt đối không getAll)

export const LUT_DB_NAME = 'LUT_Library_DB';
export const LUT_DB_VERSION = 1;
export const DRAFT_DB_NAME = 'Draft_Workspace_DB';
export const DRAFT_DB_VERSION = 1;
export const LUT_TARGET_SIZE = 17;
export const MAX_DRAFTS_DEFAULT = 12;
export const DRAFT_PREVIEW_MAX_EDGE = 1800;
export const DRAFT_PREVIEW_QUALITY = 0.82;

const STORE_LUT_META = 'lut_meta';
const STORE_LUT_DATA = 'lut_data';
const STORE_DRAFT_META = 'draft_meta';
const STORE_DRAFT_BLOBS = 'draft_blobs';

let dbCachePromise = null;

/* ==========================================================================
   1. HỖ TRỢ INDEXEDDB AN TOÀN & GỌN NHẸ
   ========================================================================== */

function openSingleDb(name, version, onUpgrade) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = (e) => onUpgrade(req.result, e.oldVersion, e.newVersion);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbCachePromise = null;
      };
      db.onclose = () => {
        dbCachePromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error(`Không thể mở cơ sở dữ liệu ${name}.`));
    req.onblocked = () => reject(new Error(`Cơ sở dữ liệu ${name} đang bị chặn bởi tab khác.`));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(normalizeIdbError(req.error));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(normalizeIdbError(tx.error));
    tx.onabort = () => reject(normalizeIdbError(tx.error || new Error('Giao dịch IndexedDB bị hủy.')));
  });
}

function normalizeIdbError(err) {
  if (!err) return new Error('Lỗi lưu trữ không xác định.');
  if (err.name === 'QuotaExceededError') {
    return new Error('Bộ nhớ trình duyệt đã đầy. Xin hãy xóa bớt bản nháp hoặc LUT cũ.');
  }
  return err;
}

function genId(prefix) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Mở đồng thời cả 2 cơ sở dữ liệu IndexedDB và lưu cache kết nối.
 * @returns {Promise<{ lutDb: IDBDatabase, draftDb: IDBDatabase }>}
 */
export function openDatabases() {
  if (dbCachePromise) return dbCachePromise;

  dbCachePromise = Promise.all([
    openSingleDb(LUT_DB_NAME, LUT_DB_VERSION, (db) => {
      if (!db.objectStoreNames.contains(STORE_LUT_META)) {
        const meta = db.createObjectStore(STORE_LUT_META, { keyPath: 'id' });
        meta.createIndex('createdAt', 'createdAt', { unique: false });
        meta.createIndex('name', 'name', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_LUT_DATA)) {
        db.createObjectStore(STORE_LUT_DATA, { keyPath: 'id' });
      }
    }),
    openSingleDb(DRAFT_DB_NAME, DRAFT_DB_VERSION, (db) => {
      if (!db.objectStoreNames.contains(STORE_DRAFT_META)) {
        const meta = db.createObjectStore(STORE_DRAFT_META, { keyPath: 'id' });
        meta.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_DRAFT_BLOBS)) {
        db.createObjectStore(STORE_DRAFT_BLOBS, { keyPath: 'id' });
      }
    })
  ])
    .then(([lutDb, draftDb]) => ({ lutDb, draftDb }))
    .catch((err) => {
      dbCachePromise = null;
      throw err;
    });

  return dbCachePromise;
}

/* ==========================================================================
   2. XỬ LÝ LƯỚI 3D LUT (.CUBE -> 17×17×17 FLOAT32ARRAY)
   ========================================================================== */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function sampleTrilinear(data, n, rx, gx, bx) {
  const max = n - 1;
  const fx = clamp01(rx) * max;
  const fy = clamp01(gx) * max;
  const fz = clamp01(bx) * max;

  const x0 = Math.floor(fx), x1 = x0 < max ? x0 + 1 : max;
  const y0 = Math.floor(fy), y1 = y0 < max ? y0 + 1 : max;
  const z0 = Math.floor(fz), z1 = z0 < max ? z0 + 1 : max;

  const dx = fx - x0, dy = fy - y0, dz = fz - z0;
  const idx = (x, y, z) => ((z * n + y) * n + x) * 3;

  const i000 = idx(x0, y0, z0), i100 = idx(x1, y0, z0);
  const i010 = idx(x0, y1, z0), i110 = idx(x1, y1, z0);
  const i001 = idx(x0, y0, z1), i101 = idx(x1, y0, z1);
  const i011 = idx(x0, y1, z1), i111 = idx(x1, y1, z1);

  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c00 = data[i000 + c] + (data[i100 + c] - data[i000 + c]) * dx;
    const c10 = data[i010 + c] + (data[i110 + c] - data[i010 + c]) * dx;
    const c01 = data[i001 + c] + (data[i101 + c] - data[i001 + c]) * dx;
    const c11 = data[i011 + c] + (data[i111 + c] - data[i011 + c]) * dx;
    const c0 = c00 + (c10 - c00) * dy;
    const c1 = c01 + (c11 - c01) * dy;
    out[c] = c0 + (c1 - c0) * dz;
  }
  return out;
}

/**
 * Nội suy tam tuyến (trilinear) bất kỳ lưới 3D LUT kích thước N×N×N nào về chuẩn 17×17×17 (R chạy nhanh nhất).
 */
export function resampleLut3D(srcData, srcSize, targetSize = LUT_TARGET_SIZE) {
  const expected = srcSize * srcSize * srcSize * 3;
  if (!srcData || srcData.length < expected) {
    throw new Error(`Dữ liệu LUT không đủ kích thước ${srcSize}³.`);
  }
  if (srcSize === targetSize) {
    return srcData instanceof Float32Array
      ? new Float32Array(srcData.subarray(0, expected))
      : Float32Array.from(srcData.slice(0, expected));
  }

  const out = new Float32Array(targetSize * targetSize * targetSize * 3);
  const inv = 1 / (targetSize - 1);
  let ptr = 0;
  for (let b = 0; b < targetSize; b++) {
    const bz = b * inv;
    for (let g = 0; g < targetSize; g++) {
      const gy = g * inv;
      for (let r = 0; r < targetSize; r++) {
        const [ro, go, bo] = sampleTrilinear(srcData, srcSize, r * inv, gy, bz);
        out[ptr++] = ro;
        out[ptr++] = go;
        out[ptr++] = bo;
      }
    }
  }
  return out;
}

/**
 * Tạo dải màu CSS xem trước đại diện cho sắc thái của LUT (hiển thị trên ô .lut trong UI).
 */
export function buildLutPreviewGradient(data, size = LUT_TARGET_SIZE, domainMin = [0, 0, 0], domainMax = [1, 1, 1]) {
  const mapPoint = (r, g, b) => {
    const nr = (r - domainMin[0]) / ((domainMax[0] - domainMin[0]) || 1);
    const ng = (g - domainMin[1]) / ((domainMax[1] - domainMin[1]) || 1);
    const nb = (b - domainMin[2]) / ((domainMax[2] - domainMin[2]) || 1);
    const [ro, go, bo] = sampleTrilinear(data, size, nr, ng, nb);
    const R = Math.round(clamp01(ro) * 255);
    const G = Math.round(clamp01(go) * 255);
    const B = Math.round(clamp01(bo) * 255);
    return `rgb(${R},${G},${B})`;
  };
  const dark = mapPoint(0.16, 0.22, 0.30);
  const mid = mapPoint(0.55, 0.48, 0.42);
  const light = mapPoint(0.92, 0.84, 0.72);
  return `linear-gradient(135deg,${dark} 0%,${mid} 52%,${light} 100%)`;
}

function cleanLutName(rawName) {
  return String(rawName || 'LUT không tên')
    .replace(/^.*[\\/]/, '')
    .replace(/\.cube$/i, '')
    .replace(/^["']+|["']+$/g, '')
    .trim() || 'LUT không tên';
}

/**
 * Phân tích nội dung văn bản tệp .cube (hỗ trợ cả 3D LUT và 1D LUT) và nén chuẩn hóa về 17×17×17.
 */
export function parseCubeText(text, fallbackName = 'LUT') {
  if (typeof text !== 'string' || !text.replace(/\uFEFF/g, '').trim()) {
    throw new Error('Nội dung tệp .cube trống.');
  }
  if (text.startsWith('PK\x03\x04') || text.startsWith('PK\x05\x06') || text.startsWith('Rar!') || text.startsWith('7z\xBC\xAF')) {
    throw new Error('Tệp này thực chất là tệp nén (.zip/.rar/.7z). Vui lòng giải nén trước khi nhập tệp .cube.');
  }

  let title = '';
  let size3D = 0;
  let size1D = 0;
  let domainMin = [0, 0, 0];
  let domainMax = [1, 1, 1];
  let raw = null;
  let ptr = 0;

  const lines = text.replace(/\uFEFF/g, '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\uFEFF/g, '');
    const hashIdx = line.indexOf('#');
    if (hashIdx !== -1) line = line.slice(0, hashIdx);
    line = line.trim();
    if (!line) continue;

    const c0 = line.charCodeAt(0);
    // Dòng bắt đầu bằng chữ cái -> từ khóa tiêu đề (không phân biệt hoa thường)
    if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) {
      const m = /^([A-Za-z0-9_]+)\s*=?\s*(.*)$/.exec(line);
      const key = m ? m[1].toUpperCase() : line.toUpperCase();
      const val = m ? m[2].trim() : '';

      if (key === 'TITLE') {
        title = val.replace(/^["']|["']$/g, '').trim();
      } else if (key === 'LUT_3D_SIZE') {
        const parsed = /^\d+$/.test(val) ? parseInt(val, 10) : NaN;
        if (!Number.isFinite(parsed) || parsed < 2 || parsed > 129) {
          throw new Error(`Kích thước LUT_3D_SIZE không hợp lệ: ${val}`);
        }
        size3D = parsed;
        size1D = 0;
        raw = new Float32Array(size3D * size3D * size3D * 3);
        ptr = 0;
      } else if (key === 'LUT_1D_SIZE') {
        const parsed = /^\d+$/.test(val) ? parseInt(val, 10) : NaN;
        if (!Number.isFinite(parsed) || parsed < 2 || parsed > 65536) {
          throw new Error(`Kích thước LUT_1D_SIZE không hợp lệ: ${val}`);
        }
        if (size3D === 0) {
          size1D = parsed;
          raw = new Float32Array(size1D * 3);
          ptr = 0;
        }
      } else if (key === 'DOMAIN_MIN') {
        const p = val.split(/\s+/).map(Number);
        if (p.length >= 3 && p.every(Number.isFinite)) domainMin = [p[0], p[1], p[2]];
      } else if (key === 'DOMAIN_MAX') {
        const p = val.split(/\s+/).map(Number);
        if (p.length >= 3 && p.every(Number.isFinite)) domainMax = [p[0], p[1], p[2]];
      }
      continue;
    }

    // Dòng tọa độ RGB
    if (!raw) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const r = Number(parts[0]), g = Number(parts[1]), b = Number(parts[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
    if (ptr + 2 < raw.length) {
      raw[ptr++] = r;
      raw[ptr++] = g;
      raw[ptr++] = b;
    }
  }

  let data17;
  if (size3D > 0) {
    const needed = size3D * size3D * size3D * 3;
    if (ptr < needed) {
      throw new Error(`Tệp .cube bị thiếu dữ liệu (${ptr / 3}/${size3D ** 3} điểm).`);
    }
    data17 = resampleLut3D(raw, size3D, LUT_TARGET_SIZE);
  } else if (size1D > 0) {
    const needed = size1D * 3;
    if (ptr < needed) {
      throw new Error(`Tệp 1D .cube bị thiếu dữ liệu (${ptr / 3}/${size1D} điểm).`);
    }
    // Chuyển đổi 1D LUT thành lưới 3D 17×17×17 để tương thích trực tiếp với sampler3D của engine.js
    data17 = new Float32Array(LUT_TARGET_SIZE ** 3 * 3);
    const sample1D = (t, ch) => {
      const f = clamp01(t) * (size1D - 1);
      const a = Math.floor(f), b = Math.min(size1D - 1, a + 1);
      const w = f - a;
      return raw[a * 3 + ch] + (raw[b * 3 + ch] - raw[a * 3 + ch]) * w;
    };
    let k = 0;
    for (let b = 0; b < LUT_TARGET_SIZE; b++) {
      const bo = sample1D(b / (LUT_TARGET_SIZE - 1), 2);
      for (let g = 0; g < LUT_TARGET_SIZE; g++) {
        const go = sample1D(g / (LUT_TARGET_SIZE - 1), 1);
        for (let r = 0; r < LUT_TARGET_SIZE; r++) {
          data17[k++] = sample1D(r / (LUT_TARGET_SIZE - 1), 0);
          data17[k++] = go;
          data17[k++] = bo;
        }
      }
    }
  } else {
    throw new Error('Không tìm thấy LUT_3D_SIZE hoặc LUT_1D_SIZE trong tệp .cube.');
  }

  const name = cleanLutName(title || fallbackName);
  const grad = buildLutPreviewGradient(data17, LUT_TARGET_SIZE, domainMin, domainMax);
  return {
    id: genId('lut'),
    name,
    size: LUT_TARGET_SIZE,
    originalSize: size3D || size1D,
    domainMin,
    domainMax,
    grad,
    data: data17,
    createdAt: Date.now()
  };
}

/* ==========================================================================
   3. KHO LUT (LUT_Library_DB) — TÁCH RIÊNG lut_meta & lut_data
   ========================================================================== */

function splitLutRecord(rec) {
  if (!rec || !rec.data) {
    throw new Error('Bản ghi LUT cần có trường data (Float32Array).');
  }
  const size = Number(rec.size) || LUT_TARGET_SIZE;
  const rawFloat = rec.data instanceof Float32Array ? rec.data : new Float32Array(rec.data);
  const data17 = size === LUT_TARGET_SIZE ? rawFloat : resampleLut3D(rawFloat, size, LUT_TARGET_SIZE);

  const id = rec.id || genId('lut');
  const domainMin = Array.isArray(rec.domainMin) && rec.domainMin.length === 3 ? [...rec.domainMin] : [0, 0, 0];
  const domainMax = Array.isArray(rec.domainMax) && rec.domainMax.length === 3 ? [...rec.domainMax] : [1, 1, 1];
  const now = Date.now();

  const meta = {
    id,
    name: cleanLutName(rec.name),
    size: LUT_TARGET_SIZE,
    originalSize: rec.originalSize || size,
    domainMin,
    domainMax,
    grad: rec.grad || buildLutPreviewGradient(data17, LUT_TARGET_SIZE, domainMin, domainMax),
    fingerprint: rec.fingerprint || null,
    tags: Array.isArray(rec.tags) ? [...rec.tags] : [],
    source: rec.source || 'user',
    createdAt: rec.createdAt || now,
    updatedAt: now
  };

  const payload = {
    id,
    size: LUT_TARGET_SIZE,
    data: data17
  };

  return { meta, payload };
}

/**
 * Lưu 1 LUT vào kho (tách thông tin nhẹ vào lut_meta và lưới 17×17×17 vào lut_data).
 */
export async function saveLut(lutRecord) {
  const { lutDb } = await openDatabases();
  const { meta, payload } = splitLutRecord(lutRecord);

  const tx = lutDb.transaction([STORE_LUT_META, STORE_LUT_DATA], 'readwrite');
  tx.objectStore(STORE_LUT_META).put(meta);
  tx.objectStore(STORE_LUT_DATA).put(payload);
  await txDone(tx);
  return meta;
}

/**
 * Lưu hàng loạt LUT theo từng lô nhỏ để tránh nghẽn giao diện và tràn bộ nhớ.
 */
export async function saveLutsBatch(lutRecords, { chunkSize = 25, onProgress = null } = {}) {
  if (!Array.isArray(lutRecords) || lutRecords.length === 0) return [];
  const { lutDb } = await openDatabases();
  const savedMetas = [];

  for (let offset = 0; offset < lutRecords.length; offset += chunkSize) {
    const slice = lutRecords.slice(offset, offset + chunkSize);
    const tx = lutDb.transaction([STORE_LUT_META, STORE_LUT_DATA], 'readwrite');
    const metaStore = tx.objectStore(STORE_LUT_META);
    const dataStore = tx.objectStore(STORE_LUT_DATA);

    for (const item of slice) {
      const { meta, payload } = splitLutRecord(item);
      metaStore.put(meta);
      dataStore.put(payload);
      savedMetas.push(meta);
    }
    await txDone(tx);
    onProgress?.(savedMetas.length, lutRecords.length);
  }

  return savedMetas;
}

/**
 * Lấy danh sách toàn bộ LUT (CHỈ đọc từ lut_meta, tuyệt đối không nạp lưới 17×17×17 vào RAM).
 */
export async function getAllLuts() {
  const { lutDb } = await openDatabases();
  const tx = lutDb.transaction([STORE_LUT_META], 'readonly');
  const list = await reqPromise(tx.objectStore(STORE_LUT_META).getAll());
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

/**
 * Nạp trọn vẹn 1 LUT theo id (ghép lut_meta + lut_data) để truyền thẳng vào engine.setLut(rec).
 */
export async function getLutById(id) {
  if (!id) return null;
  const { lutDb } = await openDatabases();
  const tx = lutDb.transaction([STORE_LUT_META, STORE_LUT_DATA], 'readonly');
  const [meta, payload] = await Promise.all([
    reqPromise(tx.objectStore(STORE_LUT_META).get(id)),
    reqPromise(tx.objectStore(STORE_LUT_DATA).get(id))
  ]);
  if (!meta || !payload || !payload.data) return null;

  const data = payload.data instanceof Float32Array ? payload.data : new Float32Array(payload.data);
  return { ...meta, size: payload.size || meta.size || LUT_TARGET_SIZE, data };
}

/**
 * Xóa 1 LUT khỏi cả hai bảng lut_meta và lut_data.
 */
export async function deleteLut(id) {
  if (!id) return;
  const { lutDb } = await openDatabases();
  const tx = lutDb.transaction([STORE_LUT_META, STORE_LUT_DATA], 'readwrite');
  tx.objectStore(STORE_LUT_META).delete(id);
  tx.objectStore(STORE_LUT_DATA).delete(id);
  await txDone(tx);
}

/**
 * Xóa sạch toàn bộ kho LUT.
 */
export async function clearAllLuts() {
  const { lutDb } = await openDatabases();
  const tx = lutDb.transaction([STORE_LUT_META, STORE_LUT_DATA], 'readwrite');
  tx.objectStore(STORE_LUT_META).clear();
  tx.objectStore(STORE_LUT_DATA).clear();
  await txDone(tx);
}

/* ==========================================================================
   4. KHO BẢN NHÁP (Draft_Workspace_DB) — TÁCH TUYỆT ĐỐI draft_meta & draft_blobs
   ========================================================================== */

/**
 * Tạo ảnh thumbnail nhỏ (mặc định cạnh dài 240px) để lưu nhẹ trong draft_meta.
 */
export async function createThumbnailBlob(source, maxEdge = 240, quality = 0.78) {
  if (!source) return null;
  const sw = source.naturalWidth || source.videoWidth || source.width;
  const sh = source.naturalHeight || source.videoHeight || source.height;
  if (!sw || !sh) return null;

  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));

  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  try {
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, w, h);

    return await new Promise((resolve) => {
      cv.toBlob((b) => {
        if (b && b.size > 0) return resolve(b);
        cv.toBlob((jb) => resolve(jb && jb.size > 0 ? jb : null), 'image/jpeg', quality);
      }, 'image/webp', quality);
    });
  } finally {
    // Giải phóng ngay bộ đệm canvas tạm
    cv.width = cv.height = 0;
  }
}

/**
 * Tạo bản ảnh xem trước nén nhẹ (mặc định cạnh dài tối đa 1800px JPG) khi lưu nháp vào IndexedDB
 * để giảm áp lực RAM và dung lượng lưu trữ trên điện thoại.
 */
export async function createDraftPreviewBlob(
  source,
  { maxEdge = DRAFT_PREVIEW_MAX_EDGE, quality = DRAFT_PREVIEW_QUALITY, fallbackBlob = null } = {}
) {
  if (!source) return fallbackBlob;
  const sw = source.naturalWidth || source.videoWidth || source.width;
  const sh = source.naturalHeight || source.videoHeight || source.height;
  if (!sw || !sh) return fallbackBlob;

  // Nếu ảnh gốc đã nhỏ và dung lượng nhẹ (< 900KB) thì giữ nguyên để không giảm chất lượng không cần thiết
  if (fallbackBlob instanceof Blob && fallbackBlob.size > 0 && fallbackBlob.size <= 900 * 1024 && Math.max(sw, sh) <= maxEdge) {
    return fallbackBlob;
  }

  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));

  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  try {
    const ctx = cv.getContext('2d');
    if (!ctx) return fallbackBlob;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, w, h);

    const compressed = await new Promise((resolve) => {
      cv.toBlob((b) => resolve(b && b.size > 0 ? b : null), 'image/jpeg', quality);
    });
    if (compressed && (!(fallbackBlob instanceof Blob) || compressed.size < fallbackBlob.size)) {
      return compressed;
    }
    return fallbackBlob || compressed;
  } catch {
    return fallbackBlob;
  } finally {
    cv.width = cv.height = 0;
  }
}

/**
 * Lưu hoặc cập nhật bản nháp.
 * - Khi tự động lưu thông số (không truyền `blob`): CHỈ mở giao dịch trên `draft_meta`,
 *   tuyệt đối KHÔNG chạm vào `draft_blobs` và KHÔNG gọi getAll trên `draft_blobs`.
 * - Khi lưu ảnh mới (có truyền `blob`): ghi 1 bản ghi theo khóa vào `draft_blobs` + cập nhật `draft_meta`.
 */
export async function saveDraft({
  id = null,
  name = '',
  fileName = '',
  width = 0,
  height = 0,
  adj = null,
  thumbBlob = undefined,
  blob = undefined,
  maxDrafts = MAX_DRAFTS_DEFAULT
} = {}) {
  const { draftDb } = await openDatabases();
  const draftId = id || genId('draft');
  const now = Date.now();
  const hasNewBlob = blob instanceof Blob;

  const stores = hasNewBlob ? [STORE_DRAFT_META, STORE_DRAFT_BLOBS] : [STORE_DRAFT_META];
  const tx = draftDb.transaction(stores, 'readwrite');
  const metaStore = tx.objectStore(STORE_DRAFT_META);

  const existing = await reqPromise(metaStore.get(draftId));

  const meta = {
    id: draftId,
    name: name || existing?.name || fileName || 'Bản nháp chưa đặt tên',
    fileName: fileName || existing?.fileName || '',
    width: width || existing?.width || 0,
    height: height || existing?.height || 0,
    adj: adj ? structuredCloneSafe(adj) : (existing?.adj || null),
    thumbBlob: thumbBlob !== undefined ? thumbBlob : (existing?.thumbBlob || null),
    blobSize: hasNewBlob ? blob.size : (existing?.blobSize || 0),
    mimeType: hasNewBlob ? (blob.type || 'image/jpeg') : (existing?.mimeType || ''),
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };

  metaStore.put(meta);

  if (hasNewBlob) {
    tx.objectStore(STORE_DRAFT_BLOBS).put({
      id: draftId,
      blob,
      mimeType: blob.type || 'image/jpeg',
      size: blob.size,
      updatedAt: now
    });
  }

  await txDone(tx);

  // Dọn bản nháp quá giới hạn dựa trên khóa từ draft_meta (không bao giờ getAll trên draft_blobs)
  if (hasNewBlob && maxDrafts > 0) {
    await pruneOldDrafts(draftDb, maxDrafts).catch(() => {});
  }

  return meta;
}

async function pruneOldDrafts(draftDb, maxDrafts) {
  const readTx = draftDb.transaction([STORE_DRAFT_META], 'readonly');
  const metas = await reqPromise(readTx.objectStore(STORE_DRAFT_META).getAll());
  if (metas.length <= maxDrafts) return;

  metas.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const staleIds = metas.slice(maxDrafts).map((m) => m.id);

  const delTx = draftDb.transaction([STORE_DRAFT_META, STORE_DRAFT_BLOBS], 'readwrite');
  const metaStore = delTx.objectStore(STORE_DRAFT_META);
  const blobStore = delTx.objectStore(STORE_DRAFT_BLOBS);
  for (const staleId of staleIds) {
    metaStore.delete(staleId);
    blobStore.delete(staleId);
  }
  await txDone(delTx);
}

/**
 * Liệt kê danh sách bản nháp (CHỈ đọc từ draft_meta kèm thumbnail nhỏ, sắp xếp mới nhất trước).
 */
export async function listDrafts({ limit = 50 } = {}) {
  const { draftDb } = await openDatabases();
  const tx = draftDb.transaction([STORE_DRAFT_META], 'readonly');
  const metas = await reqPromise(tx.objectStore(STORE_DRAFT_META).getAll());
  metas.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return limit > 0 ? metas.slice(0, limit) : metas;
}

/**
 * Mở trọn vẹn 1 bản nháp theo id (đọc đúng 1 khóa từ draft_meta và 1 khóa từ draft_blobs).
 */
export async function loadDraft(id) {
  if (!id) return null;
  const { draftDb } = await openDatabases();
  const tx = draftDb.transaction([STORE_DRAFT_META, STORE_DRAFT_BLOBS], 'readonly');
  const [meta, blobRec] = await Promise.all([
    reqPromise(tx.objectStore(STORE_DRAFT_META).get(id)),
    reqPromise(tx.objectStore(STORE_DRAFT_BLOBS).get(id))
  ]);
  if (!meta) return null;
  return {
    ...meta,
    blob: blobRec?.blob || null
  };
}

/**
 * Xóa 1 bản nháp khỏi cả draft_meta và draft_blobs.
 */
export async function deleteDraft(id) {
  if (!id) return;
  const { draftDb } = await openDatabases();
  const tx = draftDb.transaction([STORE_DRAFT_META, STORE_DRAFT_BLOBS], 'readwrite');
  tx.objectStore(STORE_DRAFT_META).delete(id);
  tx.objectStore(STORE_DRAFT_BLOBS).delete(id);
  await txDone(tx);
}

function structuredCloneSafe(obj) {
  if (typeof structuredClone === 'function') return structuredClone(obj);
  return JSON.parse(JSON.stringify(obj));
}