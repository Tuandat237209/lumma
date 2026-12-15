// grading.js — Chuẩn hóa thông số màu (khớp engine.js), đọc luồng .cube & .zip không tràn RAM,
// phân tích dấu vân tay quang học (ảnh & LUT), chạy thử nghiệm trên mẫu ảnh nhỏ để đề xuất 3 phương án phối màu,
// và tích hợp tùy chọn Gemini API Key lưu trong localStorage.

import { LUT_TARGET_SIZE, resampleLut3D, buildLutPreviewGradient } from './storage.js';

export const GEMINI_KEY_STORAGE = 'lumagrade_gemini_api_key';
export const HSL_BAND_NAMES = Object.freeze([
  'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'magenta'
]);

const RANGE_SIGNED = Object.freeze([
  'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
  'temp', 'tint', 'vibrance', 'saturation', 'clarity', 'dehaze', 'vignette'
]);
const RANGE_UNSIGNED = Object.freeze(['sharpness', 'grain', 'fade', 'lutIntensity']);

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const roundInt = (v) => Math.round(Number(v) || 0);
const luma709 = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/* ==========================================================================
   1. HỢP ĐỒNG THÔNG SỐ ADJ (KHỚP 100% VỚI ENGINE.JS, BAO GỒM DEHAZE & HSL)
   ========================================================================== */

export function createDefaultAdj() {
  return {
    exposure: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    whites: 0,
    blacks: 0,
    temp: 0,
    tint: 0,
    vibrance: 0,
    saturation: 0,
    clarity: 0,
    dehaze: 0,
    sharpness: 0,
    vignette: 0,
    grain: 0,
    fade: 0,
    hsl: new Array(24).fill(0),
    lutId: null,
    lutIntensity: 100,
    rotation: 0,
    flipH: false
  };
}

/**
 * Chuẩn hóa mảng HSL 24 số (8 dải × [hue, sat, lum] trong [-100, 100]).
 * Hỗ trợ cả mảng phẳng 24 phần tử lẫn object theo tên dải màu (phòng trường hợp AI trả về object).
 */
function sanitizeHsl(rawHsl) {
  const out = new Array(24).fill(0);
  if (!rawHsl) return out;

  if (Array.isArray(rawHsl)) {
    const len = Math.min(24, rawHsl.length);
    for (let i = 0; i < len; i++) {
      const n = Number(rawHsl[i]);
      out[i] = Number.isFinite(n) ? clamp(Math.round(n), -100, 100) : 0;
    }
    return out;
  }

  if (typeof rawHsl === 'object') {
    for (let b = 0; b < HSL_BAND_NAMES.length; b++) {
      const entry = rawHsl[HSL_BAND_NAMES[b]];
      if (Array.isArray(entry)) {
        for (let c = 0; c < 3; c++) {
          const n = Number(entry[c]);
          out[b * 3 + c] = Number.isFinite(n) ? clamp(Math.round(n), -100, 100) : 0;
        }
      } else if (entry && typeof entry === 'object') {
        const vals = [entry.h ?? entry.hue ?? 0, entry.s ?? entry.sat ?? entry.saturation ?? 0, entry.l ?? entry.lum ?? entry.luminance ?? 0];
        for (let c = 0; c < 3; c++) {
          const n = Number(vals[c]);
          out[b * 3 + c] = Number.isFinite(n) ? clamp(Math.round(n), -100, 100) : 0;
        }
      }
    }
  }
  return out;
}

/**
 * Làm sạch, điền khuyết và giới hạn toàn bộ khóa của đối tượng adj (kể cả dehaze và hsl).
 */
export function sanitizeAdj(partialAdj = {}) {
  const src = partialAdj && typeof partialAdj === 'object' ? partialAdj : {};
  const out = createDefaultAdj();

  for (const k of RANGE_SIGNED) {
    if (src[k] !== undefined && src[k] !== null) {
      const n = Number(src[k]);
      if (Number.isFinite(n)) out[k] = clamp(Math.round(n), -100, 100);
    }
  }

  for (const k of RANGE_UNSIGNED) {
    if (src[k] !== undefined && src[k] !== null) {
      const n = Number(src[k]);
      if (Number.isFinite(n)) out[k] = clamp(Math.round(n), 0, 100);
    }
  }

  out.hsl = sanitizeHsl(src.hsl);
  out.lutId = typeof src.lutId === 'string' && src.lutId.trim() ? src.lutId.trim() : null;

  const rawRot = Number(src.rotation);
  if (Number.isFinite(rawRot)) {
    out.rotation = (((Math.round(rawRot / 90) * 90) % 360) + 360) % 360;
  }
  out.flipH = Boolean(src.flipH);

  return out;
}

/**
 * Các bộ công thức màu dựng sẵn (không phụ thuộc LUT ngoài).
 */
export function getBuiltInPresets() {
  return [
    {
      id: 'preset_natural',
      name: 'Trong trẻo tự nhiên',
      description: 'Giữ màu trung thực, mở nhẹ vùng tối và tăng độ trong.',
      adj: sanitizeAdj({ contrast: 10, highlights: -14, shadows: 14, vibrance: 12, clarity: 8, dehaze: 8, sharpness: 12 })
    },
    {
      id: 'preset_warm_film',
      name: 'Phim ấm hoài niệm',
      description: 'Tông nắng dịu, điểm đen mềm và chút hạt phim mịn.',
      adj: sanitizeAdj({
        exposure: 4, contrast: 12, highlights: -22, shadows: 12, blacks: -8,
        temp: 18, tint: 4, vibrance: 10, saturation: -4, fade: 14, grain: 14, vignette: -12,
        hsl: [0, -6, 0, -4, 8, 4, -10, -8, 4, -16, -24, -6, 0, -10, 0, -8, -14, -4, 0, 0, 0, 0, 0, 0]
      })
    },
    {
      id: 'preset_teal_orange',
      name: 'Điện ảnh Teal & Cam',
      description: 'Tương phản sâu, tách biệt tông da ấm và nền xanh lạnh.',
      adj: sanitizeAdj({
        contrast: 22, highlights: -26, shadows: 10, blacks: -12,
        temp: 6, vibrance: 16, clarity: 14, dehaze: 12, vignette: -18,
        hsl: [4, 6, 0, -2, 12, 4, -14, -10, 0, -24, -30, -8, -14, 18, -4, -16, 16, -8, 0, -12, 0, 0, -10, 0]
      })
    },
    {
      id: 'preset_jp_airy',
      name: 'Sáng nhẹ phong cách Nhật',
      description: 'Sáng trong, giảm gắt vùng sáng, sắc xanh dịu mát.',
      adj: sanitizeAdj({
        exposure: 12, contrast: -8, highlights: -30, shadows: 26, whites: 8,
        temp: -8, tint: 2, vibrance: 8, saturation: -10, fade: 10,
        hsl: [0, -8, 6, 0, -6, 6, -6, -14, 6, -10, -18, 6, 6, 10, 6, -8, 6, 4, 0, 0, 0, 0, 0, 0]
      })
    },
    {
      id: 'preset_night_street',
      name: 'Phố đêm tương phản',
      description: 'Khử mù ánh đèn, giữ điểm tối chắc và làm nổi khối.',
      adj: sanitizeAdj({
        contrast: 24, highlights: -36, shadows: 18, blacks: -14,
        temp: -10, tint: 6, vibrance: 18, clarity: 18, dehaze: 16, sharpness: 16, vignette: -20
      })
    },
    {
      id: 'preset_bw_classic',
      name: 'Đen trắng cổ điển',
      description: 'Đơn sắc tương phản cân bằng kèm hạt phim nhẹ.',
      adj: sanitizeAdj({
        contrast: 26, highlights: -20, shadows: 12, whites: 12, blacks: -14,
        saturation: -100, clarity: 16, dehaze: 10, grain: 16, vignette: -16
      })
    }
  ];
}

/* ==========================================================================
   2. ĐỌC LUỒNG TỆP .CUBE RỜI & TỆP .ZIP BẰNG DECOMPRESSIONSTREAM (KHÔNG TRÀN RAM)
   ========================================================================== */

function cleanName(path) {
  return String(path || 'LUT')
    .replace(/^.*[\\/]/, '')
    .replace(/\.cube$/i, '')
    .replace(/^["']+|["']+$/g, '')
    .trim() || 'LUT';
}

function makeLutId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `lut_${crypto.randomUUID()}`;
  }
  return `lut_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Phân tích tệp .cube trực tiếp từ ReadableStream<Uint8Array> theo từng dòng,
 * không tạo chuỗi khổng lồ trong bộ nhớ và chuẩn hóa ngay về 17×17×17 Float32Array.
 */
export async function parseCubeStream(byteStream, fallbackName = 'LUT', { source = 'file' } = {}) {
  if (!byteStream) throw new Error('Luồng dữ liệu .cube không hợp lệ.');

  const textStream = byteStream.pipeThrough(new TextDecoderStream('utf-8'));
  const reader = textStream.getReader();

  let title = '';
  let size3D = 0;
  let size1D = 0;
  let domainMin = [0, 0, 0];
  let domainMax = [1, 1, 1];
  let raw = null;
  let ptr = 0;
  let carry = '';
  let firstChunk = true;

  const processLine = (rawLine) => {
    const hash = rawLine.indexOf('#');
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    if (!line) return;

    const c0 = line.charCodeAt(0);
    if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) {
      const sp = line.search(/\s/);
      const key = (sp === -1 ? line : line.slice(0, sp)).toUpperCase();
      const val = sp === -1 ? '' : line.slice(sp + 1).trim();

      if (key === 'TITLE') {
        title = val.replace(/^["']|["']$/g, '').trim();
      } else if (key === 'LUT_3D_SIZE') {
        size3D = parseInt(val, 10);
        if (!Number.isFinite(size3D) || size3D < 2 || size3D > 129) {
          throw new Error(`LUT_3D_SIZE không hợp lệ: ${val}`);
        }
        raw = new Float32Array(size3D * size3D * size3D * 3);
      } else if (key === 'LUT_1D_SIZE') {
        size1D = parseInt(val, 10);
        if (!Number.isFinite(size1D) || size1D < 2 || size1D > 65536) {
          throw new Error(`LUT_1D_SIZE không hợp lệ: ${val}`);
        }
        raw = new Float32Array(size1D * 3);
      } else if (key === 'DOMAIN_MIN') {
        const p = val.split(/\s+/).map(Number);
        if (p.length >= 3 && p.every(Number.isFinite)) domainMin = [p[0], p[1], p[2]];
      } else if (key === 'DOMAIN_MAX') {
        const p = val.split(/\s+/).map(Number);
        if (p.length >= 3 && p.every(Number.isFinite)) domainMax = [p[0], p[1], p[2]];
      }
      return;
    }

    if (!raw || ptr + 2 >= raw.length) return;
    // Tách nhanh 3 số thực trên dòng mà không cấp phát mảng thừa
    const len = line.length;
    let i = 0;
    const nums = [NaN, NaN, NaN];
    for (let k = 0; k < 3; k++) {
      while (i < len && line.charCodeAt(i) <= 32) i++;
      const start = i;
      while (i < len && line.charCodeAt(i) > 32) i++;
      if (start === i) return;
      nums[k] = Number(line.slice(start, i));
    }
    if (Number.isFinite(nums[0]) && Number.isFinite(nums[1]) && Number.isFinite(nums[2])) {
      raw[ptr++] = nums[0];
      raw[ptr++] = nums[1];
      raw[ptr++] = nums[2];
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let chunk = value;
      if (firstChunk) {
        firstChunk = false;
        if (chunk.charCodeAt(0) === 0xFEFF) chunk = chunk.slice(1);
      }
      const combined = carry + chunk;
      let start = 0;
      for (let i = 0; i < combined.length; i++) {
        const ch = combined.charCodeAt(i);
        if (ch === 10) {
          processLine(combined.slice(start, i));
          start = i + 1;
        }
      }
      carry = combined.slice(start);
    }
    if (carry) processLine(carry);
  } finally {
    reader.releaseLock();
  }

  let data17;
  if (size3D > 0) {
    const needed = size3D * size3D * size3D * 3;
    if (ptr < needed) {
      throw new Error(`Tệp .cube "${fallbackName}" bị thiếu điểm màu (${ptr / 3}/${size3D ** 3}).`);
    }
    data17 = resampleLut3D(raw, size3D, LUT_TARGET_SIZE);
  } else if (size1D > 0) {
    const needed = size1D * 3;
    if (ptr < needed) {
      throw new Error(`Tệp 1D .cube "${fallbackName}" bị thiếu điểm màu.`);
    }
    data17 = new Float32Array(LUT_TARGET_SIZE ** 3 * 3);
    const sample1D = (t, ch) => {
      const f = clamp01(t) * (size1D - 1);
      const a = Math.floor(f), b = Math.min(size1D - 1, a + 1);
      return raw[a * 3 + ch] + (raw[b * 3 + ch] - raw[a * 3 + ch]) * (f - a);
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
    throw new Error(`Tệp "${fallbackName}" không phải định dạng .cube hợp lệ.`);
  }

  // Giải phóng ngay mảng raw kích thước lớn (ví dụ 65³) trước khi trả về
  raw = null;

  const lutRec = {
    id: makeLutId(),
    name: cleanName(title || fallbackName),
    size: LUT_TARGET_SIZE,
    originalSize: size3D || size1D,
    domainMin,
    domainMax,
    grad: buildLutPreviewGradient(data17, LUT_TARGET_SIZE, domainMin, domainMax),
    data: data17,
    source,
    createdAt: Date.now()
  };

  lutRec.fingerprint = analyzeLutFingerprint(lutRec);
  lutRec.tags = lutRec.fingerprint.tags;
  return lutRec;
}

/**
 * Đọc bảng mục lục (Central Directory) của tệp .zip bằng File.slice() — không nạp cả file ZIP vào RAM.
 */
async function readZipCentralDirectory(zipFile) {
  const fileSize = zipFile.size;
  if (fileSize < 22) throw new Error('Tệp ZIP không hợp lệ hoặc bị hỏng.');

  const tailSize = Math.min(fileSize, 65557);
  const tailBuf = await zipFile.slice(fileSize - tailSize, fileSize).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdPos = -1;
  for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      const commentLen = tailView.getUint16(i + 20, true);
      if (i + 22 + commentLen === tailBuf.byteLength) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos === -1) throw new Error('Không tìm thấy cấu trúc mục lục cuối tệp ZIP.');

  let cdSize = tailView.getUint32(eocdPos + 12, true);
  let cdOffset = tailView.getUint32(eocdPos + 16, true);

  // Hỗ trợ ZIP64 khi gói LUT vượt ngưỡng 4GB hoặc dùng định dạng 64-bit
  if (cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
    const locPos = eocdPos - 20;
    if (locPos < 0 || tailView.getUint32(locPos, true) !== 0x07064b50) {
      throw new Error('Không đọc được cấu trúc ZIP64.');
    }
    const z64Offset = Number(tailView.getBigUint64(locPos + 8, true));
    const z64Buf = await zipFile.slice(z64Offset, z64Offset + 56).arrayBuffer();
    const z64View = new DataView(z64Buf);
    if (z64View.getUint32(0, true) !== 0x06064b50) {
      throw new Error('Header ZIP64 không hợp lệ.');
    }
    cdSize = Number(z64View.getBigUint64(40, true));
    cdOffset = Number(z64View.getBigUint64(48, true));
  }

  const cdBuf = await zipFile.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);
  const decoder = new TextDecoder('utf-8');
  const entries = [];

  let pos = 0;
  while (pos + 46 <= cdBuf.byteLength) {
    if (cdView.getUint32(pos, true) !== 0x02014b50) break;
    const method = cdView.getUint16(pos + 10, true);
    let compSize = cdView.getUint32(pos + 20, true);
    let uncompSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    let localHeaderOffset = cdView.getUint32(pos + 42, true);

    const name = decoder.decode(cdBytes.subarray(pos + 46, pos + 46 + nameLen));

    // Đọc trường mở rộng ZIP64 nếu cần
    if (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localHeaderOffset === 0xFFFFFFFF) {
      let exPos = pos + 46 + nameLen;
      const exEnd = exPos + extraLen;
      while (exPos + 4 <= exEnd) {
        const headerId = cdView.getUint16(exPos, true);
        const dataSize = cdView.getUint16(exPos + 2, true);
        if (headerId === 0x0001) {
          let p = exPos + 4;
          if (uncompSize === 0xFFFFFFFF && p + 8 <= exPos + 4 + dataSize) {
            uncompSize = Number(cdView.getBigUint64(p, true)); p += 8;
          }
          if (compSize === 0xFFFFFFFF && p + 8 <= exPos + 4 + dataSize) {
            compSize = Number(cdView.getBigUint64(p, true)); p += 8;
          }
          if (localHeaderOffset === 0xFFFFFFFF && p + 8 <= exPos + 4 + dataSize) {
            localHeaderOffset = Number(cdView.getBigUint64(p, true));
          }
          break;
        }
        exPos += 4 + dataSize;
      }
    }

    pos += 46 + nameLen + extraLen + commentLen;

    // Lọc đúng tệp .cube hợp lệ, bỏ qua thư mục rác macOS
    const base = name.slice(name.lastIndexOf('/') + 1);
    if (!name.endsWith('/') && /\.cube$/i.test(base) && !name.includes('__MACOSX/') && !base.startsWith('._')) {
      entries.push({ name, base, method, compSize, uncompSize, localHeaderOffset });
    }
  }

  return entries;
}

/**
 * Giải nén từng tệp .cube bên trong .zip theo luồng bằng DecompressionStream('deflate-raw').
 * Nếu truyền callback `onLut(lutRec)`, mỗi LUT sẽ được xử lý/lưu ngay rồi giải phóng,
 * giữ mức tiêu thụ RAM cực thấp kể cả với gói ZIP hàng trăm LUT.
 */
export async function readZipLutsStream(zipFile, { onLut = null, onProgress = null, signal = null } = {}) {
  const entries = await readZipCentralDirectory(zipFile);
  const collected = [];
  const errors = [];

  for (let i = 0; i < entries.length; i++) {
    if (signal?.aborted) break;
    const entry = entries[i];
    try {
      // Chỉ đọc 30 byte Local File Header để tính đúng vị trí bắt đầu luồng nén
      const lhBuf = await zipFile.slice(entry.localHeaderOffset, entry.localHeaderOffset + 30).arrayBuffer();
      const lhView = new DataView(lhBuf);
      if (lhView.getUint32(0, true) !== 0x04034b50) {
        throw new Error('Local header không hợp lệ.');
      }
      const lfNameLen = lhView.getUint16(26, true);
      const lfExtraLen = lhView.getUint16(28, true);
      const dataStart = entry.localHeaderOffset + 30 + lfNameLen + lfExtraLen;
      const slice = zipFile.slice(dataStart, dataStart + entry.compSize);

      let stream;
      if (entry.method === 0) {
        stream = slice.stream();
      } else if (entry.method === 8) {
        if (typeof DecompressionStream !== 'function') {
          throw new Error('Trình duyệt chưa hỗ trợ DecompressionStream để giải nén ZIP.');
        }
        stream = slice.stream().pipeThrough(new DecompressionStream('deflate-raw'));
      } else {
        throw new Error(`Thuật toán nén ZIP không hỗ trợ (method ${entry.method}).`);
      }

      const lutRec = await parseCubeStream(stream, entry.base, { source: `zip:${zipFile.name}` });
      if (onLut) {
        await onLut(lutRec, i, entries.length);
      } else {
        collected.push(lutRec);
      }
    } catch (err) {
      errors.push({ file: entry.name, message: err?.message || String(err) });
    }
    onProgress?.(i + 1, entries.length, entry.base);
  }

  return { luts: collected, totalFound: entries.length, errors };
}

/**
 * Hàm nhập tổng hợp: nhận danh sách tệp .cube rời và/hoặc .zip và xử lý hoàn toàn theo luồng.
 */
export async function importLutFiles(fileList, { onLut = null, onProgress = null, signal = null } = {}) {
  const files = Array.from(fileList || []);
  const results = [];
  const errors = [];
  let processed = 0;

  for (const file of files) {
    if (signal?.aborted) break;
    const lower = (file.name || '').toLowerCase();

    if (lower.endsWith('.zip')) {
      const res = await readZipLutsStream(file, {
        signal,
        onLut: async (lut) => {
          processed++;
          if (onLut) await onLut(lut);
          else results.push(lut);
        },
        onProgress: (done, total, entryName) => onProgress?.({ file: file.name, entry: entryName, done, total })
      });
      errors.push(...res.errors);
    } else if (lower.endsWith('.cube')) {
      try {
        const lut = await parseCubeStream(file.stream(), file.name, { source: 'file' });
        processed++;
        if (onLut) await onLut(lut);
        else results.push(lut);
        onProgress?.({ file: file.name, entry: file.name, done: 1, total: 1 });
      } catch (err) {
        errors.push({ file: file.name, message: err?.message || String(err) });
      }
    } else {
      errors.push({ file: file.name, message: 'Chỉ hỗ trợ tệp .cube hoặc gói .zip chứa .cube.' });
    }
  }

  return { luts: results, count: processed, errors };
}

/* ==========================================================================
   3. PHÂN TÍCH DẤU VÂN TAY QUANG HỌC (ẢNH & 3D LUT)
   ========================================================================== */

function rgbToHsl(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const l = (mx + mn) * 0.5;
  const d = mx - mn;
  if (d < 1e-4) return [0, 0, l];
  const s = Math.min(1, d / (1 - Math.abs(2 * l - 1) + 1e-4));
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = ((h / 6) % 1 + 1) % 1;
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

function evalLut3D(lutRec, r, g, b) {
  const n = lutRec.size || LUT_TARGET_SIZE;
  const data = lutRec.data;
  const dmin = lutRec.domainMin || [0, 0, 0];
  const dmax = lutRec.domainMax || [1, 1, 1];

  const nr = clamp01((r - dmin[0]) / ((dmax[0] - dmin[0]) || 1));
  const ng = clamp01((g - dmin[1]) / ((dmax[1] - dmin[1]) || 1));
  const nb = clamp01((b - dmin[2]) / ((dmax[2] - dmin[2]) || 1));

  const max = n - 1;
  const fx = nr * max, fy = ng * max, fz = nb * max;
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
    out[c] = clamp01(c0 + (c1 - c0) * dz);
  }
  return out;
}

/**
 * Rút trích mẫu ảnh nhỏ (mặc định 64×64) từ ImageData, Canvas, ImageBitmap hoặc HTMLImageElement.
 */
export function extractSampleImageData(source, sampleSize = 64) {
  if (!source) throw new Error('Không có dữ liệu ảnh đầu vào để phân tích.');
  if (source.data instanceof Uint8ClampedArray && source.width && source.height) {
    if (Math.max(source.width, source.height) <= sampleSize * 2) return source;
    const tmp = document.createElement('canvas');
    tmp.width = source.width;
    tmp.height = source.height;
    tmp.getContext('2d').putImageData(source, 0, 0);
    const small = extractSampleImageData(tmp, sampleSize);
    tmp.width = tmp.height = 0;
    return small;
  }

  const sw = source.naturalWidth || source.videoWidth || source.width;
  const sh = source.naturalHeight || source.videoHeight || source.height;
  if (!sw || !sh) throw new Error('Kích thước ảnh không hợp lệ.');

  const scale = Math.min(1, sampleSize / Math.max(sw, sh));
  const w = Math.max(8, Math.round(sw * scale));
  const h = Math.max(8, Math.round(sh * scale));

  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const imgData = ctx.getImageData(0, 0, w, h);
  cv.width = cv.height = 0;
  return imgData;
}

/**
 * Phân tích dấu vân tay quang học của 1 bức ảnh (độ sáng, dải tương phản, ám màu,
 * độ sương mù/haze, tỷ lệ da người và sắc thái cảnh).
 */
export function analyzeImageFingerprint(sourceOrImageData) {
  const imgData = extractSampleImageData(sourceOrImageData, 64);
  const px = imgData.data;
  const count = imgData.width * imgData.height;

  const histL = new Uint32Array(256);
  let sumL = 0, sumL2 = 0;
  let sumR = 0, sumG = 0, sumB = 0;
  let sumSat = 0, satCountHigh = 0;
  let skinCount = 0, darkMinSum = 0;
  let shadowClip = 0, highlightClip = 0;

  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
    const l = luma709(r, g, b);
    const li = Math.min(255, Math.max(0, Math.round(l * 255)));
    histL[li]++;

    sumL += l;
    sumL2 += l * l;
    sumR += r;
    sumG += g;
    sumB += b;

    if (l < 0.04) shadowClip++;
    if (l > 0.96) highlightClip++;

    const mn = Math.min(r, g, b);
    darkMinSum += mn;

    const [h, s, lum] = rgbToHsl(r, g, b);
    sumSat += s;
    if (s > 0.55) satCountHigh++;

    // Nhận diện vùng màu da người (hue 8°–44°, bão hòa và độ sáng trung bình)
    if (h >= 0.022 && h <= 0.122 && s >= 0.14 && s <= 0.68 && lum >= 0.22 && lum <= 0.84) {
      skinCount++;
    }
  }

  const percentile = (p) => {
    const target = count * p;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += histL[i];
      if (acc >= target) return i / 255;
    }
    return 1;
  };

  const meanL = sumL / count;
  const stdL = Math.sqrt(Math.max(0, sumL2 / count - meanL * meanL));
  const p05 = percentile(0.05);
  const p50 = percentile(0.50);
  const p95 = percentile(0.95);
  const dynamicRange = p95 - p05;

  const avgR = sumR / count, avgG = sumG / count, avgB = sumB / count;
  const avgGray = (avgR + avgG + avgB) / 3 || 1e-4;
  // Dương = ảnh đang ấm/vàng, âm = ảnh đang lạnh/xanh
  const warmBias = (avgR - avgB) / avgGray;
  // Dương = ảnh hơi ngả xanh lục, âm = hơi ngả hồng tím
  const tintBias = (avgG - (avgR + avgB) * 0.5) / avgGray;

  const meanSat = sumSat / count;
  const skinRatio = skinCount / count;
  const darkChannelMean = darkMinSum / count;
  // Mức sương mù ước lượng: điểm đen bị nâng cao + độ tương phản thấp
  const hazeScore = clamp01(p05 * 2.2 + darkChannelMean * 0.9 - stdL * 1.15);

  const tags = [];
  if (meanL < 0.34) tags.push('low-key');
  else if (meanL > 0.66) tags.push('high-key');
  else tags.push('balanced-light');

  if (stdL < 0.16) tags.push('flat');
  else if (stdL > 0.28) tags.push('high-contrast');

  if (hazeScore > 0.38) tags.push('hazy');
  if (skinRatio > 0.09) tags.push('portrait');
  if (warmBias > 0.12) tags.push('warm');
  else if (warmBias < -0.12) tags.push('cool');
  if (meanSat < 0.2) tags.push('muted');
  else if (meanSat > 0.45) tags.push('vivid');

  return {
    meanL, p05, p50, p95, stdL, dynamicRange,
    shadowClipRatio: shadowClip / count,
    highlightClipRatio: highlightClip / count,
    warmBias, tintBias, meanSat,
    vividRatio: satCountHigh / count,
    skinRatio, hazeScore, tags
  };
}

/**
 * Phân tích dấu vân tay quang học của 1 LUT 3D (độ ấm, độ nâng điểm đen, tương phản,
 * lệch màu vùng tối/sáng kiểu split-tone, độ bão hòa và mức giữ tự nhiên màu da).
 */
export function analyzeLutFingerprint(lutRec) {
  const neutralProbes = [0.05, 0.2, 0.5, 0.8, 0.95];
  const outL = neutralProbes.map((v) => {
    const [r, g, b] = evalLut3D(lutRec, v, v, v);
    return { v, r, g, b, l: luma709(r, g, b) };
  });

  const blackLift = clamp(outL[0].l - 0.05, -0.2, 0.4);
  const lumaShift = outL[2].l - 0.5;
  const contrastDelta = (outL[3].l - outL[1].l) - 0.6;

  // Độ ấm ở vùng trung tính, vùng tối và vùng sáng (phát hiện Teal & Orange)
  const midWarm = outL[2].r - outL[2].b;
  const shadowWarm = outL[1].r - outL[1].b;
  const highlightWarm = outL[3].r - outL[3].b;
  const tintShift = outL[2].g - (outL[2].r + outL[2].b) * 0.5;
  const splitTone = highlightWarm - shadowWarm;

  // Đo độ biến đổi bão hòa trên 6 màu cơ bản + 2 tông da
  const colorProbes = [
    [0.8, 0.25, 0.25], [0.82, 0.58, 0.22], [0.25, 0.72, 0.32],
    [0.22, 0.68, 0.78], [0.24, 0.38, 0.82], [0.72, 0.28, 0.68]
  ];
  let satIn = 0, satOut = 0;
  for (const [r, g, b] of colorProbes) {
    satIn += rgbToHsl(r, g, b)[1];
    const [ro, go, bo] = evalLut3D(lutRec, r, g, b);
    satOut += rgbToHsl(ro, go, bo)[1];
  }
  const satDelta = (satOut - satIn) / colorProbes.length;
  const isBw = satOut / colorProbes.length < 0.05;

  // Kiểm tra độ an toàn màu da
  const skinProbes = [[0.78, 0.58, 0.46], [0.58, 0.40, 0.31]];
  let skinShift = 0;
  for (const [r, g, b] of skinProbes) {
    const [h0, s0] = rgbToHsl(r, g, b);
    const [ro, go, bo] = evalLut3D(lutRec, r, g, b);
    const [h1, s1] = rgbToHsl(ro, go, bo);
    const dh = Math.min(Math.abs(h1 - h0), 1 - Math.abs(h1 - h0));
    skinShift += dh * 4 + Math.abs(s1 - s0) * 0.6;
  }
  skinShift /= skinProbes.length;

  const tags = [];
  if (isBw) tags.push('bw');
  else {
    if (splitTone > 0.06 && shadowWarm < -0.02) tags.push('teal-orange');
    if (midWarm > 0.035) tags.push('warm');
    else if (midWarm < -0.035) tags.push('cool');
    else tags.push('neutral');
  }
  if (blackLift > 0.035) tags.push('faded');
  if (contrastDelta > 0.05) tags.push('punchy');
  else if (contrastDelta < -0.05) tags.push('soft');
  if (satDelta > 0.06) tags.push('vivid');
  else if (satDelta < -0.08 && !isBw) tags.push('muted');
  if (skinShift < 0.14) tags.push('skin-safe');

  return {
    blackLift, lumaShift, contrastDelta,
    midWarm, shadowWarm, highlightWarm, tintShift, splitTone,
    satDelta, isBw, skinShift, tags
  };
}

/* ==========================================================================
   4. TỰ ĐỘNG CÂN CHỈNH & CHẠY THỬ NGHIỆM TRÊN MẪU NHỎ ĐỂ GỢI Ý 3 PHƯƠNG ÁN
   ========================================================================== */

/**
 * Tính toán thông số tự động cân bằng quang học từ ImageData (hoặc nguồn ảnh).
 */
export function computeAutoAdjust(sourceOrImageData) {
  const fp = analyzeImageFingerprint(sourceOrImageData);
  const adj = createDefaultAdj();

  // 1. Phơi sáng đưa mức trung vị tiệm cận vùng hài hòa (~0.48)
  const targetL = fp.tags.includes('low-key') ? 0.42 : fp.tags.includes('high-key') ? 0.56 : 0.48;
  adj.exposure = clamp(roundInt((targetL - fp.p50) * 85), -38, 42);

  // 2. Cứu vùng sáng cháy và mở nhẹ vùng tối
  if (fp.highlightClipRatio > 0.02 || fp.p95 > 0.90) {
    adj.highlights = clamp(roundInt(-12 - fp.highlightClipRatio * 180 - Math.max(0, fp.p95 - 0.86) * 140), -55, -8);
  }
  if (fp.shadowClipRatio > 0.03 || fp.p05 < 0.08) {
    adj.shadows = clamp(roundInt(10 + fp.shadowClipRatio * 150 + Math.max(0, 0.1 - fp.p05) * 140), 8, 46);
  }

  // 3. Kéo rộng dải tương phản & khử mù nếu ảnh đục/phẳng
  if (fp.stdL < 0.21) {
    adj.contrast = clamp(roundInt((0.23 - fp.stdL) * 180), 6, 26);
  } else if (fp.stdL > 0.30) {
    adj.contrast = clamp(roundInt((0.28 - fp.stdL) * 110), -18, 0);
  }

  if (fp.hazeScore > 0.32) {
    adj.dehaze = clamp(roundInt((fp.hazeScore - 0.28) * 65), 6, 30);
  }

  // 4. Điểm trắng / điểm đen an toàn
  if (fp.p95 < 0.82) adj.whites = clamp(roundInt((0.86 - fp.p95) * 90), 4, 24);
  if (fp.p05 > 0.12) adj.blacks = clamp(roundInt(-(fp.p05 - 0.08) * 110), -26, -4);

  // 5. Trung hòa nhẹ ám màu (chỉ bù 45% để giữ lại không khí thật của ánh sáng cảnh)
  if (Math.abs(fp.warmBias) > 0.07) {
    adj.temp = clamp(roundInt(-fp.warmBias * 55), -24, 24);
  }
  if (Math.abs(fp.tintBias) > 0.05) {
    adj.tint = clamp(roundInt(fp.tintBias * 50), -18, 18);
  }

  // 6. Rực màu (vibrance bảo vệ da người tốt hơn saturation) & độ nổi khối nhẹ
  if (fp.meanSat < 0.32) {
    adj.vibrance = clamp(roundInt((0.35 - fp.meanSat) * 85), 6, 24);
  } else if (fp.meanSat > 0.52) {
    adj.vibrance = clamp(roundInt((0.48 - fp.meanSat) * 60), -18, -4);
  }

  adj.clarity = fp.skinRatio > 0.14 ? 4 : 10;
  adj.sharpness = 12;

  return sanitizeAdj(adj);
}

/**
 * Mô phỏng lõi màu engine.js trên mẫu ảnh nhỏ 64×64 (CPU, mất ~1–2ms mỗi phương án)
 * để chấm điểm thực nghiệm trước khi gợi ý cho người dùng.
 */
function simulateGradeOnSample(sampleImgData, adj, lutRec = null) {
  const px = sampleImgData.data;
  const count = sampleImgData.width * sampleImgData.height;

  // Ước lượng ánh sáng khí quyển A giống engine.js cho dehaze
  const dh = (adj.dehaze || 0) / 100;
  let A = [0.85, 0.85, 0.85];
  let dg = 1;
  if (dh !== 0) {
    const dk = [];
    for (let i = 0; i < count; i++) {
      const r = px[i * 4] / 255, g = px[i * 4 + 1] / 255, b = px[i * 4 + 2] / 255;
      dk.push([Math.min(r, g, b), i]);
    }
    dk.sort((a, b) => b[0] - a[0]);
    const top = Math.max(1, Math.round(count * 0.01));
    A = [0, 0, 0];
    for (let j = 0; j < top; j++) {
      const p = dk[j][1] * 4;
      A[0] += px[p] / 255 / top;
      A[1] += px[p + 1] / 255 / top;
      A[2] += px[p + 2] / 255 / top;
    }
    A = A.map((v) => clamp(v, 0.35, 1));
    if (dh > 0) {
      let mi = 0, mj = 0;
      for (let i = 0; i < count; i++) {
        const r = px[i * 4] / 255, g = px[i * 4 + 1] / 255, b = px[i * 4 + 2] / 255;
        const dmin = Math.min(1, r / A[0], g / A[1], b / A[2]);
        const t = Math.max(1 - 0.6 * dh * dmin, 0.35);
        const jr = clamp01((r - A[0]) / t + A[0]);
        const jg = clamp01((g - A[1]) / t + A[1]);
        const jb = clamp01((b - A[2]) / t + A[2]);
        mi += luma709(r, g, b);
        mj += luma709(jr, jg, jb);
      }
      mi /= count; mj /= count;
      if (mi > 0.01 && mi < 0.99 && mj < mi) {
        dg = clamp(Math.log(mi) / Math.log(Math.max(mj, 1e-4)), 0.45, 1);
      }
    }
  }

  const ex = (adj.exposure || 0) / 100;
  const con = (adj.contrast || 0) / 100;
  const hi = (adj.highlights || 0) / 100;
  const sh = (adj.shadows || 0) / 100;
  const wh = (adj.whites || 0) / 100;
  const bl = (adj.blacks || 0) / 100;
  const tmp = (adj.temp || 0) / 100;
  const tnt = (adj.tint || 0) / 100;
  const vib = (adj.vibrance || 0) / 100;
  const sat = (adj.saturation || 0) / 100;
  const fad = (adj.fade || 0) / 100;
  const li = lutRec && adj.lutId ? (adj.lutIntensity ?? 100) / 100 : 0;

  let wbR = 1 + 0.25 * tmp + 0.1 * tnt;
  let wbG = 1 - 0.2 * tnt;
  let wbB = 1 - 0.25 * tmp + 0.1 * tnt;
  const wbL = luma709(wbR, wbG, wbB) || 1;
  wbR /= wbL; wbG /= wbL; wbB /= wbL;
  const expMul = Math.pow(2, ex * 2);

  const smoothstep = (e0, e1, x) => {
    const t = clamp01((x - e0) / (e1 - e0));
    return t * t * (3 - 2 * t);
  };

  let sumL = 0, sumL2 = 0, sumSat = 0;
  let clipDark = 0, clipBright = 0;
  let skinCount = 0, skinDriftSum = 0;
  let sumWarm = 0;

  for (let i = 0; i < px.length; i += 4) {
    const r0 = px[i] / 255, g0 = px[i + 1] / 255, b0 = px[i + 2] / 255;
    let r = r0, g = g0, b = b0;

    // Dehaze
    if (dh > 0) {
      const dmin = Math.min(1, r / A[0], g / A[1], b / A[2]);
      const t = Math.max(1 - 0.6 * dh * dmin, 0.35);
      r = Math.pow(clamp01((r - A[0]) / t + A[0]), dg);
      g = Math.pow(clamp01((g - A[1]) / t + A[1]), dg);
      b = Math.pow(clamp01((b - A[2]) / t + A[2]), dg);
    } else if (dh < 0) {
      const t = 1 + 0.6 * dh;
      r = r * t + A[0] * (1 - t);
      g = g * t + A[1] * (1 - t);
      b = b * t + A[2] * (1 - t);
    }

    // Không gian tuyến tính: WB + Phơi sáng + Vùng sáng
    r = Math.pow(Math.max(r, 1e-6), 2.2) * wbR * expMul;
    g = Math.pow(Math.max(g, 1e-6), 2.2) * wbG * expMul;
    b = Math.pow(Math.max(b, 1e-6), 2.2) * wbB * expMul;

    const linL = luma709(r, g, b);
    if (hi < 0) {
      const k = -hi * 1.6, over = Math.max(linL - 0.35, 0);
      const tgt = Math.min(linL, 0.35) + over / (1 + k * over * 1.8);
      const s = tgt / Math.max(linL, 1e-5);
      r *= s; g *= s; b *= s;
    } else if (hi > 0) {
      const s = 1 + hi * 0.6 * smoothstep(0.2, 0.9, linL);
      r *= s; g *= s; b *= s;
    }

    if (ex > 0) {
      const knee = 1 - 0.2 * ex, rem = 1 - knee;
      const roll = (v) => (v > knee ? knee + (rem * (v - knee)) / (rem + (v - knee)) : v);
      r = roll(r); g = roll(g); b = roll(b);
    }

    r = Math.pow(Math.max(r, 1e-6), 1 / 2.2);
    g = Math.pow(Math.max(g, 1e-6), 1 / 2.2);
    b = Math.pow(Math.max(b, 1e-6), 1 / 2.2);

    // Shadows / Whites / Blacks / Contrast / Fade
    const l = luma709(r, g, b);
    const shMul = 1 + sh * (sh >= 0 ? 1.2 : 0.7) * smoothstep(0, 0.12, l) * (1 - smoothstep(0.15, 0.65, l));
    const whMul = 1 + wh * 0.3 * smoothstep(0.7, 1.1, l);
    const bp = -bl * 0.12;
    r = clamp01(((r * shMul * whMul) - bp) / (1 - bp));
    g = clamp01(((g * shMul * whMul) - bp) / (1 - bp));
    b = clamp01(((b * shMul * whMul) - bp) / (1 - bp));

    if (con > 0) {
      const sc = (v) => v + (v * v * (3 - 2 * v) - v) * con * 0.85;
      r = sc(r); g = sc(g); b = sc(b);
    } else if (con < 0) {
      const f = 1 + 0.6 * con;
      r = 0.5 + (r - 0.5) * f; g = 0.5 + (g - 0.5) * f; b = 0.5 + (b - 0.5) * f;
    }

    if (fad > 0) {
      r = r * (1 - 0.22 * fad) + 0.22 * fad;
      g = g * (1 - 0.22 * fad) + 0.22 * fad;
      b = b * (1 - 0.22 * fad) + 0.22 * fad;
    }

    // Vibrance + Saturation
    if (vib !== 0) {
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sa = (mx - mn) / (mx + 1e-4);
      const h = rgbToHsl(clamp01(r), clamp01(g), clamp01(b))[0];
      const sk = 0.5 + 0.5 * smoothstep(0, 0.1, Math.abs(h - 0.07));
      const lv = luma709(r, g, b);
      const f = 1 + vib * (1 - sa) * sk;
      r = lv + (r - lv) * f; g = lv + (g - lv) * f; b = lv + (b - lv) * f;
    }

    if (sat !== 0) {
      const ls = luma709(r, g, b);
      const f = 1 + sat;
      r = clamp01(ls + (r - ls) * f);
      g = clamp01(ls + (g - ls) * f);
      b = clamp01(ls + (b - ls) * f);
    }

    // 3D LUT
    if (li > 0) {
      const [lr, lg, lb] = evalLut3D(lutRec, clamp01(r), clamp01(g), clamp01(b));
      r = r + (lr - r) * li;
      g = g + (lg - g) * li;
      b = b + (lb - b) * li;
    }

    r = clamp01(r); g = clamp01(g); b = clamp01(b);
    const lOut = luma709(r, g, b);
    sumL += lOut;
    sumL2 += lOut * lOut;
    if (lOut < 0.03) clipDark++;
    if (lOut > 0.97) clipBright++;
    sumWarm += (r - b);

    const [hOut, sOut] = rgbToHsl(r, g, b);
    sumSat += sOut;

    // Đánh giá độ tự nhiên vùng da sau khi áp màu
    const [hIn, sIn, lIn] = rgbToHsl(r0, g0, b0);
    if (hIn >= 0.022 && hIn <= 0.122 && sIn >= 0.14 && sIn <= 0.68 && lIn >= 0.22 && lIn <= 0.84) {
      skinCount++;
      const dhHue = Math.min(Math.abs(hOut - hIn), 1 - Math.abs(hOut - hIn));
      skinDriftSum += dhHue * 5 + Math.max(0, sOut - 0.72) * 2;
    }
  }

  const meanL = sumL / count;
  const stdL = Math.sqrt(Math.max(0, sumL2 / count - meanL * meanL));
  const meanSat = sumSat / count;
  const clipDarkRatio = clipDark / count;
  const clipBrightRatio = clipBright / count;
  const skinDrift = skinCount > 0 ? skinDriftSum / skinCount : 0;

  // Thang điểm thẩm mỹ tổng hợp (0..100)
  let score = 78;
  score -= Math.abs(meanL - 0.49) * 55;
  score -= Math.abs(stdL - 0.23) * 70;
  score -= Math.max(0, clipDarkRatio - 0.04) * 140;
  score -= Math.max(0, clipBrightRatio - 0.03) * 160;
  score -= Math.max(0, meanSat - 0.56) * 65;
  score -= skinDrift * 38;

  return {
    score: clamp(Math.round(score), 1, 100),
    metrics: { meanL, stdL, meanSat, clipDarkRatio, clipBrightRatio, skinDrift, warmShift: sumWarm / count }
  };
}

function rankLutCompatibility(lutMeta, imgFp, moodGoal) {
  const fp = lutMeta?.fingerprint;
  if (!fp) return 50;
  let score = 60;
  if (imgFp.skinRatio > 0.1 && fp.skinShift < 0.14) score += 16;
  if (imgFp.skinRatio > 0.1 && fp.skinShift > 0.24) score -= 22;
  if (imgFp.tags.includes('flat') && fp.contrastDelta > 0.03) score += 10;
  if (imgFp.tags.includes('high-contrast') && fp.contrastDelta > 0.08) score -= 12;

  if (moodGoal === 'cinematic') {
    if (fp.tags.includes('teal-orange')) score += 22;
    if (fp.tags.includes('punchy')) score += 10;
    if (fp.isBw) score -= 25;
  } else if (moodGoal === 'creative') {
    if (fp.tags.includes('warm') || fp.tags.includes('faded') || fp.tags.includes('cool')) score += 16;
  } else {
    if (fp.tags.includes('neutral') && !fp.isBw) score += 18;
    if (Math.abs(fp.lumaShift) < 0.05) score += 10;
  }
  return score;
}

/**
 * Chạy thử nghiệm trên mẫu ảnh nhỏ 64×64 và trả về đúng 3 phương án phối màu khác biệt rõ rệt:
 *   1. Tự nhiên cân bằng (ưu tiên cứu sáng/tối và màu chân thực)
 *   2. Điện ảnh chiều sâu (tận dụng LUT hợp cảnh nhất trong kho hoặc công thức điện ảnh)
 *   3. Sáng tạo giàu sắc thái (tông ấm phim / sáng trong Nhật Bản / LUT đối lập tinh tế)
 *
 * @param {ImageData|HTMLImageElement|ImageBitmap|HTMLCanvasElement} sourceOrImageData
 * @param {Array} lutMetas Danh sách metadata LUT từ storage.getAllLuts()
 * @param {{ loadLutData?: (id: string) => Promise<object|null>, maxLutTrials?: number }} options
 */
export async function suggestColorGrades(sourceOrImageData, lutMetas = [], { loadLutData = null, maxLutTrials = 6 } = {}) {
  const sample = extractSampleImageData(sourceOrImageData, 64);
  const imgFp = analyzeImageFingerprint(sample);
  const baseAuto = computeAutoAdjust(sample);

  // Tải tối đa vài LUT tiềm năng nhất theo dấu vân tay quang học (tránh nạp cả kho LUT)
  const loadedLuts = [];
  if (Array.isArray(lutMetas) && lutMetas.length > 0) {
    const rankedCinematic = [...lutMetas]
      .sort((a, b) => rankLutCompatibility(b, imgFp, 'cinematic') - rankLutCompatibility(a, imgFp, 'cinematic'))
      .slice(0, Math.ceil(maxLutTrials / 2));
    const rankedCreative = [...lutMetas]
      .sort((a, b) => rankLutCompatibility(b, imgFp, 'creative') - rankLutCompatibility(a, imgFp, 'creative'))
      .slice(0, Math.floor(maxLutTrials / 2));

    const uniqueIds = new Set();
    for (const meta of [...rankedCinematic, ...rankedCreative]) {
      if (!meta?.id || uniqueIds.has(meta.id)) continue;
      uniqueIds.add(meta.id);
      if (meta.data instanceof Float32Array) {
        loadedLuts.push(meta);
      } else if (typeof loadLutData === 'function') {
        const full = await loadLutData(meta.id).catch(() => null);
        if (full?.data) loadedLuts.push(full);
      }
    }
  }

  // --- Phương án 1: Tự nhiên cân bằng ---
  const balancedAdj = sanitizeAdj({
    ...baseAuto,
    lutId: null,
    lutIntensity: 100
  });
  const balancedEval = simulateGradeOnSample(sample, balancedAdj, null);
  const option1 = {
    id: 'suggest_balanced',
    name: 'Tự nhiên cân bằng',
    description: imgFp.hazeScore > 0.35
      ? 'Khử mù nhẹ, cân lại sáng tối và giữ sắc độ trung thực.'
      : 'Tối ưu dải tương phản, cân bằng trắng dịu mắt và bảo vệ màu da.',
    adj: balancedAdj,
    lutId: null,
    ...balancedEval
  };

  // --- Phương án 2: Điện ảnh chiều sâu (thử LUT trong kho ở nhiều mức cường độ + phương án không LUT) ---
  const cinematicCandidates = [];
  const cineFallbackAdj = sanitizeAdj({
    ...baseAuto,
    contrast: clamp(baseAuto.contrast + 12, -100, 100),
    highlights: clamp(baseAuto.highlights - 12, -100, 100),
    blacks: clamp(baseAuto.blacks - 8, -100, 100),
    clarity: clamp(baseAuto.clarity + 8, -100, 100),
    vignette: -14,
    hsl: [2, 6, 0, -2, 10, 4, -12, -10, 0, -20, -24, -6, -12, 14, -4, -14, 14, -6, 0, -8, 0, 0, -8, 0]
  });
  cinematicCandidates.push({
    name: 'Điện ảnh chiều sâu',
    description: 'Tăng tương phản khối, nhấn sắc lạnh vùng tối và giữ da ấm.',
    adj: cineFallbackAdj,
    lutId: null,
    ...simulateGradeOnSample(sample, cineFallbackAdj, null)
  });

  for (const lut of loadedLuts) {
    if (lut.fingerprint?.isBw) continue;
    for (const intensity of [55, 78]) {
      const candidateAdj = sanitizeAdj({
        ...baseAuto,
        contrast: clamp(baseAuto.contrast + 4, -100, 100),
        vignette: -10,
        lutId: lut.id,
        lutIntensity: intensity
      });
      const evalRes = simulateGradeOnSample(sample, candidateAdj, lut);
      cinematicCandidates.push({
        name: `Điện ảnh · ${lut.name}`,
        description: `Phối cân sáng tự động kết hợp LUT "${lut.name}" (${intensity}%).`,
        adj: candidateAdj,
        lutId: lut.id,
        score: evalRes.score + 4, // Ưu tiên nhẹ LUT hợp cảnh của người dùng
        metrics: evalRes.metrics
      });
    }
  }
  cinematicCandidates.sort((a, b) => b.score - a.score);
  const bestCine = cinematicCandidates[0];
  const option2 = { id: 'suggest_cinematic', ...bestCine, score: clamp(bestCine.score, 1, 100) };

  // --- Phương án 3: Sáng tạo giàu sắc thái (khác LUT với phương án 2) ---
  const creativeCandidates = [];
  const warmFilmAdj = sanitizeAdj({
    ...baseAuto,
    exposure: clamp(baseAuto.exposure + 4, -100, 100),
    highlights: clamp(baseAuto.highlights - 14, -100, 100),
    temp: clamp(baseAuto.temp + 14, -100, 100),
    tint: clamp(baseAuto.tint + 3, -100, 100),
    saturation: -4,
    fade: 12,
    grain: 12,
    vignette: -10
  });
  const airyCoolAdj = sanitizeAdj({
    ...baseAuto,
    exposure: clamp(baseAuto.exposure + 10, -100, 100),
    contrast: clamp(baseAuto.contrast - 8, -100, 100),
    highlights: clamp(baseAuto.highlights - 18, -100, 100),
    shadows: clamp(baseAuto.shadows + 14, -100, 100),
    temp: clamp(baseAuto.temp - 10, -100, 100),
    saturation: -8,
    fade: 8
  });

  // Nếu ảnh vốn ấm -> đề xuất phương án sáng mát đối lập; nếu ảnh trung tính/lạnh -> đề xuất phim ấm
  const primaryCreative = imgFp.warmBias > 0.14
    ? { name: 'Trong trẻo dịu mát', description: 'Sáng nhẹ, giảm gắt nắng và làm dịu sắc vàng.', adj: airyCoolAdj }
    : { name: 'Phim ấm hoài niệm', description: 'Tông màu nắng ấm, điểm đen mềm mại kèm hạt phim tinh tế.', adj: warmFilmAdj };

  creativeCandidates.push({
    ...primaryCreative,
    lutId: null,
    ...simulateGradeOnSample(sample, primaryCreative.adj, null)
  });

  for (const lut of loadedLuts) {
    if (lut.id === option2.lutId) continue;
    const intensity = lut.fingerprint?.isBw ? 85 : 65;
    const candidateAdj = sanitizeAdj({
      ...baseAuto,
      fade: lut.fingerprint?.blackLift > 0.03 ? 0 : 8,
      lutId: lut.id,
      lutIntensity: intensity
    });
    const evalRes = simulateGradeOnSample(sample, candidateAdj, lut);
    creativeCandidates.push({
      name: `Sắc thái · ${lut.name}`,
      description: `Biến tấu theo dấu vân tay màu của LUT "${lut.name}" (${intensity}%).`,
      adj: candidateAdj,
      lutId: lut.id,
      score: evalRes.score + 3,
      metrics: evalRes.metrics
    });
  }
  creativeCandidates.sort((a, b) => b.score - a.score);
  const bestCreative = creativeCandidates[0];
  const option3 = { id: 'suggest_creative', ...bestCreative, score: clamp(bestCreative.score, 1, 100) };

  return {
    fingerprint: imgFp,
    suggestions: [option1, option2, option3]
  };
}

/* ==========================================================================
   5. QUẢN LÝ GEMINI API KEY (LOCALSTORAGE) & PHỐI MÀU AI
   ========================================================================== */

export function saveGeminiApiKey(apiKey) {
  const clean = String(apiKey || '').trim();
  try {
    if (!clean) localStorage.removeItem(GEMINI_KEY_STORAGE);
    else localStorage.setItem(GEMINI_KEY_STORAGE, clean);
    return true;
  } catch {
    return false;
  }
}

export function getGeminiApiKey() {
  try {
    return (localStorage.getItem(GEMINI_KEY_STORAGE) || '').trim();
  } catch {
    return '';
  }
}

export function clearGeminiApiKey() {
  try {
    localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch {
    // Bỏ qua nếu môi trường chặn localStorage
  }
}

export function hasGeminiApiKey() {
  return getGeminiApiKey().length > 0;
}

function stripDataUrlPrefix(base64Str) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/s.exec(String(base64Str || '').trim());
  if (match) return { mimeType: match[1], data: match[2] };
  return { mimeType: 'image/jpeg', data: String(base64Str || '').trim() };
}

function extractJsonObject(text) {
  const trimmed = String(text || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) return JSON.parse(fenced[1].trim());
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('Phản hồi từ Gemini không đúng định dạng JSON.');
  }
}

/**
 * Gửi ảnh xem trước nhỏ + yêu cầu mô tả màu tới Gemini để nhận thông số `adj` chuẩn hóa.
 * Tự động lấy khóa đã lưu trong localStorage nếu không truyền `apiKey`.
 */
export async function requestAiColorGrade(
  previewBase64,
  promptText,
  apiKey = getGeminiApiKey(),
  { model = 'gemini-4-hydrogen', availableLuts = [], imageFingerprint = null, signal = null } = {}
) {
  const key = String(apiKey || getGeminiApiKey() || '').trim();
  if (!key) {
    throw new Error('Chưa có Gemini API Key. Vui lòng nhập và lưu khóa API trước khi dùng phối màu AI.');
  }
  if (!previewBase64) {
    throw new Error('Thiếu ảnh xem trước để gửi phân tích màu.');
  }

  const { mimeType, data } = stripDataUrlPrefix(previewBase64);
  const lutContext = Array.isArray(availableLuts) && availableLuts.length > 0
    ? `\nDanh sách LUT người dùng đang có (chỉ chọn lutId nếu thật sự hợp, nếu không để null):\n${availableLuts.slice(0, 30).map((l) => `- id:"${l.id}", name:"${l.name}", tags:[${(l.tags || []).join(',')}]`).join('\n')}`
    : '';

  const fpContext = imageFingerprint
    ? `\nThông số quang học sơ bộ của ảnh: meanL=${imageFingerprint.meanL.toFixed(2)}, stdL=${imageFingerprint.stdL.toFixed(2)}, haze=${imageFingerprint.hazeScore.toFixed(2)}, warmBias=${imageFingerprint.warmBias.toFixed(2)}, skinRatio=${imageFingerprint.skinRatio.toFixed(2)}.`
    : '';

  const systemInstruction = [
    'Bạn là chuyên gia chỉnh màu ảnh chuyên nghiệp (Colorist).',
    'Hãy phân tích bức ảnh và yêu cầu của người dùng, trả về DUY NHẤT một đối tượng JSON theo cấu trúc:',
    '{ "note": "Giải thích ngắn gọn bằng tiếng Việt (1-2 câu)", "adj": { ... } }',
    'Các khóa hợp lệ trong "adj":',
    '- [-100..100]: exposure, contrast, highlights, shadows, whites, blacks, temp, tint, vibrance, saturation, clarity, dehaze, vignette',
    '- [0..100]: sharpness, grain, fade, lutIntensity',
    '- hsl: mảng đúng 24 số nguyên [-100..100] cho 8 dải (đỏ, cam, vàng, lục, lục lam, lam, tím, hồng tím) × [hue, sat, lum]',
    '- lutId: chuỗi id trong danh sách LUT cho sẵn hoặc null.',
    'Ưu tiên tinh tế, giữ chi tiết vùng sáng/tối và bảo vệ màu da tự nhiên, không đẩy thông số quá gắt.'
  ].join('\n');

  const userPrompt = `${(promptText || 'Phối màu hài hòa, tự nhiên và có chiều sâu cho bức ảnh này.').trim()}${fpContext}${lutContext}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType, data } },
          { text: userPrompt }
        ]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingLevel: 'LOW' }
      }
    })
  });

  if (!res.ok) {
    let errMsg = `Lỗi Gemini API (${res.status})`;
    try {
      const errJson = await res.json();
      if (errJson?.error?.message) errMsg = errJson.error.message;
    } catch { /* giữ errMsg mặc định */ }
    throw new Error(errMsg);
  }

  const payload = await res.json();
  const rawText = payload?.candidates?.[0]?.content?.parts
    ?.filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('') || '';
  if (!rawText) throw new Error('Gemini không trả về dữ liệu phối màu.');

  const parsed = extractJsonObject(rawText);
  const rawAdj = parsed?.adj && typeof parsed.adj === 'object' ? parsed.adj : parsed;
  const cleanAdj = sanitizeAdj(rawAdj);

  // Đảm bảo lutId do AI trả về tồn tại trong danh sách LUT hiện có
  if (cleanAdj.lutId && availableLuts.length > 0 && !availableLuts.some((l) => l.id === cleanAdj.lutId)) {
    cleanAdj.lutId = null;
  }

  return {
    adj: cleanAdj,
    note: typeof parsed?.note === 'string' ? parsed.note.trim() : '',
    raw: parsed
  };
}