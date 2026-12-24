// export.js — Xuất ảnh độ phân giải cao bằng WebGL2 chuyên dụng (tách biệt canvas hiển thị),
// tạo ảnh thu nhỏ bản nháp, hỗ trợ chia sẻ Web Share API / tải tệp / xem trước nhấn giữ trên di động,
// và xuất ngược công thức màu ra tệp .CUBE (3D LUT 17×17×17) cùng preset .XMP cho Lightroom.

import { createEngine } from './engine.js?v=20261227';
import { getLutById, LUT_TARGET_SIZE } from './storage.js?v=20261224';
import { sanitizeAdj } from './grading.js?v=20261227';

export const DEFAULT_EXPORT_MAX_EDGE = 2600;   // Giới hạn an toàn mặc định tránh tràn RAM trên di động
export const MAX_GPU_EXPORT_EDGE = 16384;      // Trần tối đa khớp khuyến nghị của engine.js
export const IOS_SAFE_MAX_PIXELS = 15_000_000; // Dư biên dưới ngưỡng trần ~16,77 MP của canvas WebKit trên iOS
export const DEFAULT_JPEG_QUALITY = 0.92;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function isAppleMobile() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/* ==========================================================================
   1. HỖ TRỢ GIẢI MÃ ẢNH & TẠO TÊN TỆP AN TOÀN
   ========================================================================== */

async function decodeImageInput(source) {
  if (!source) throw new Error('Không có nguồn ảnh đầu vào.');

  if (source instanceof Blob) {
    if (source.size === 0) throw new Error('Tệp ảnh nguồn rỗng (0 byte).');
    if (typeof createImageBitmap === 'function') {
      for (const opts of [{ imageOrientation: 'from-image' }, undefined]) {
        try {
          const bmp = opts ? await createImageBitmap(source, opts) : await createImageBitmap(source);
          if (bmp && bmp.width > 0 && bmp.height > 0) {
            return {
              img: bmp,
              width: bmp.width,
              height: bmp.height,
              close: () => bmp.close?.()
            };
          }
          bmp?.close?.();
        } catch { /* thử cách tiếp theo */ }
      }
    }

    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      const url = URL.createObjectURL(source);
      el.onload = () => {
        URL.revokeObjectURL(url);
        const w = el.naturalWidth || el.width;
        const h = el.naturalHeight || el.height;
        if (!w || !h) {
          reject(new Error('Ảnh nguồn có kích thước 0×0.'));
          return;
        }
        resolve(el);
      };
      el.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Không thể giải mã tệp ảnh nguồn.'));
      };
      el.src = url;
    });
    return {
      img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => {}
    };
  }

  const width = source.naturalWidth || source.videoWidth || source.width;
  const height = source.naturalHeight || source.videoHeight || source.height;
  if (!width || !height) throw new Error('Kích thước ảnh nguồn không hợp lệ.');

  return { img: source, width, height, close: () => {} };
}

function dataUrlToBlob(dataUrl, fallbackMime = 'image/jpeg') {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.includes(',')) return null;
  const parts = dataUrl.split(',');
  const mimeMatch = /data:([^;]+)/i.exec(parts[0]);
  const mime = mimeMatch ? mimeMatch[1] : fallbackMime;
  const bin = atob(parts[1]);
  const len = bin.length;
  if (!len) return null;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime });
  return blob.size > 0 ? blob : null;
}

function rawToBlob(canvas, mimeType, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(
        (blob) => resolve(blob && blob.size > 0 ? blob : null),
        mimeType,
        quality
      );
    } catch {
      resolve(null);
    }
  });
}

async function canvasToBlob(canvas, mimeType, quality) {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    return null;
  }

  let blob = await rawToBlob(canvas, mimeType, quality);
  if (!blob && mimeType !== 'image/jpeg') {
    blob = await rawToBlob(canvas, 'image/jpeg', quality);
  }
  if (blob) return blob;

  // Dự phòng cho WebView/di động khi WebGL canvas toBlob trả null hoặc 0 byte: sao chép sang canvas 2D tạm
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  try {
    const ctx = copy.getContext('2d');
    if (ctx) {
      ctx.drawImage(canvas, 0, 0, copy.width, copy.height);
      blob = await rawToBlob(copy, mimeType, quality);
      if (!blob && mimeType !== 'image/jpeg') {
        blob = await rawToBlob(copy, 'image/jpeg', quality);
      }
      if (!blob) {
        try {
          blob = dataUrlToBlob(copy.toDataURL('image/jpeg', quality), 'image/jpeg');
        } catch { /* bỏ qua */ }
      }
    }
  } finally {
    copy.width = copy.height = 0;
  }

  if (blob) return blob;

  try {
    return dataUrlToBlob(canvas.toDataURL('image/jpeg', quality), 'image/jpeg');
  } catch {
    return null;
  }
}

function sanitizeFileBase(name, fallback = 'LumaGrade') {
  const cleaned = String(name || fallback)
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_')
    .trim();
  return cleaned || fallback;
}

export function buildExportFileName(originalName, ext = 'jpg', suffix = '_graded') {
  const base = sanitizeFileBase(originalName, 'anh_chinh_mau');
  const cleanExt = String(ext || 'jpg').replace(/^\./, '').toLowerCase();
  return `${base}${suffix}.${cleanExt}`;
}

/* ==========================================================================
   2. TẠO ẢNH THU NHỎ (THUMBNAIL) CHO KHO BẢN NHÁP
   ========================================================================== */

/**
 * Tạo ảnh thu nhỏ nhẹ từ Blob hoặc phần tử ảnh để lưu vào draft_meta.
 * Hỗ trợ gọi dạng `createThumbnail(src, { maxEdge, quality, mimeType })`
 * hoặc dạng ngắn `createThumbnail(src, 240, 0.78)`.
 */
export async function createThumbnail(source, optionsOrMaxEdge = 240, qualityArg = 0.78) {
  const opts =
    typeof optionsOrMaxEdge === 'object' && optionsOrMaxEdge !== null
      ? optionsOrMaxEdge
      : { maxEdge: optionsOrMaxEdge, quality: qualityArg };

  const maxEdge = Math.max(32, Number(opts.maxEdge) || 240);
  const quality = clamp(Number(opts.quality) || 0.78, 0.3, 1);
  const mimeType = opts.mimeType || 'image/webp';

  const decoded = await decodeImageInput(source);
  const cv = document.createElement('canvas');
  try {
    const scale = Math.min(1, maxEdge / Math.max(decoded.width, decoded.height));
    cv.width = Math.max(1, Math.round(decoded.width * scale));
    cv.height = Math.max(1, Math.round(decoded.height * scale));
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.img, 0, 0, cv.width, cv.height);
    return await canvasToBlob(cv, mimeType, quality);
  } finally {
    cv.width = cv.height = 0;
    decoded.close();
  }
}

/* ==========================================================================
   3. KẾT XUẤT ẢNH ĐỘ PHÂN GIẢI CAO (OFFSCREEN WEBGL2 ENGINE)
   ========================================================================== */

async function resolveLutForAdj(adj, providedLut = null) {
  if (!adj.lutId) return null;
  if (providedLut && providedLut.data && (!providedLut.id || providedLut.id === adj.lutId)) {
    return providedLut;
  }
  return await getLutById(adj.lutId).catch(() => null);
}

async function renderOffscreenToBlob(img, outW, outH, adj, lutRec, mimeType, quality) {
  if (!outW || !outH || outW <= 0 || outH <= 0) {
    throw new Error('Kích thước đầu ra không hợp lệ (0×0).');
  }

  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(outW));
  cv.height = Math.max(1, Math.round(outH));

  let eng = null;
  try {
    // Khớp maxSize với kích thước đích để engine.js thu nhỏ texture nguồn trước khi nạp lên GPU,
    // giảm đáng kể đỉnh VRAM (đặc biệt hữu ích ở mức 2600px và nhánh dự phòng 2048px/1280px).
    eng = createEngine(cv, {
      maxSize: Math.max(cv.width, cv.height),
      keepSource: false,
      preserveDrawingBuffer: true,
      loseContextOnDestroy: true
    });

    const st = eng.getState();
    if (!st || st.contextLost) {
      throw new Error('Ngữ cảnh WebGL2 bị mất khi khởi tạo bộ xuất ảnh.');
    }

    // Bảo vệ trước giới hạn thực tế của GPU di động (MAX_RENDERBUFFER_SIZE / MAX_VIEWPORT_DIMS / MAX_TEXTURE_SIZE)
    const maxGpuW = Math.min(st.maxTextureSize || MAX_GPU_EXPORT_EDGE, st.maxRenderbufferSize || MAX_GPU_EXPORT_EDGE, st.maxViewportWidth || MAX_GPU_EXPORT_EDGE);
    const maxGpuH = Math.min(st.maxTextureSize || MAX_GPU_EXPORT_EDGE, st.maxRenderbufferSize || MAX_GPU_EXPORT_EDGE, st.maxViewportHeight || MAX_GPU_EXPORT_EDGE);
    if (cv.width > maxGpuW || cv.height > maxGpuH) {
      const k = Math.min(maxGpuW / cv.width, maxGpuH / cv.height);
      cv.width = Math.max(1, Math.floor(cv.width * k));
      cv.height = Math.max(1, Math.floor(cv.height * k));
    }

    const uploaded = eng.setSourceImage(img);
    if (!uploaded) {
      throw new Error('Không thể nạp ảnh nguồn lên GPU để xuất.');
    }
    if (lutRec && lutRec.data) eng.setLut(lutRec);

    // Kết xuất lại khung hình ngay trước khi xuất để đảm bảo drawing buffer luôn hợp lệ
    const rendered = eng.renderFrame(adj);
    if (!rendered) {
      throw new Error('Không thể kết xuất khung hình WebGL (canvas rỗng hoặc mất context).');
    }

    const gl = cv.getContext('webgl2') || cv.getContext('webgl');
    if (!gl || gl.isContextLost()) {
      throw new Error('Ngữ cảnh WebGL bị mất trong lúc kết xuất.');
    }

    const glErr = gl.getError();
    if (glErr === gl.OUT_OF_MEMORY) {
      throw new Error('GPU không đủ bộ nhớ (OUT_OF_MEMORY) khi kết xuất.');
    }

    // Đợi GPU hoàn tất ghi vào drawing buffer trước khi toBlob (tránh lệch nhịp trên Mali/Adreno)
    gl.finish();

    const actualW = gl.drawingBufferWidth || 0;
    const actualH = gl.drawingBufferHeight || 0;
    if (cv.width <= 0 || cv.height <= 0 || actualW <= 0 || actualH <= 0) {
      throw new Error('Canvas đầu ra có kích thước 0×0.');
    }

    const blob = await canvasToBlob(cv, mimeType, quality);
    if (!blob || blob.size === 0) {
      throw new Error('Trình duyệt không thể mã hóa ảnh đầu ra (tệp 0 byte).');
    }
    return { blob, width: actualW, height: actualH };
  } finally {
    eng?.destroy();
    cv.width = cv.height = 0;
  }
}

/**
 * Kết xuất ảnh hoàn chỉnh theo toàn bộ đường ống màu của engine.js.
 * - Mặc định giới hạn cạnh dài ở 2600px để ổn định bộ nhớ di động; truyền `maxEdge: 0` để giữ độ phân giải gốc.
 * - Trên Safari iOS, tự giữ trần tổng điểm ảnh ở mức an toàn (15 MP) trừ khi truyền `maxPixels: 0`.
 * - Nếu xảy ra mất ngữ cảnh WebGL hoặc thiếu bộ nhớ, tự động hạ về 2048px (rồi 1280px) và thử lại.
 */
export async function exportHighResBlob(
  source,
  adjInput,
  {
    maxEdge = DEFAULT_EXPORT_MAX_EDGE,
    maxPixels = isAppleMobile() ? IOS_SAFE_MAX_PIXELS : 0,
    mimeType = 'image/jpeg',
    quality = DEFAULT_JPEG_QUALITY,
    lutRecord = null
  } = {}
) {
  const adj = sanitizeAdj(adjInput);
  const decoded = await decodeImageInput(source);
  const lutRec = await resolveLutForAdj(adj, lutRecord);

  try {
    const cap = maxEdge && maxEdge > 0 ? Math.min(maxEdge, MAX_GPU_EXPORT_EDGE) : MAX_GPU_EXPORT_EDGE;
    let scale = Math.min(1, cap / Math.max(decoded.width, decoded.height));
    let capped = false;

    // Giữ dưới trần diện tích canvas trên Safari iOS để tránh tràn RAM / tự tải lại trang
    if (maxPixels && maxPixels > 0) {
      const targetPixels = decoded.width * scale * (decoded.height * scale);
      if (targetPixels > maxPixels) {
        scale *= Math.sqrt(maxPixels / targetPixels);
        capped = true;
      }
    }

    const scaledW = Math.max(1, Math.round(decoded.width * scale));
    const scaledH = Math.max(1, Math.round(decoded.height * scale));

    const rotated = adj.rotation % 180 !== 0;
    const reqW = rotated ? scaledH : scaledW;
    const reqH = rotated ? scaledW : scaledH;
    const safeQuality = clamp(Number(quality) || DEFAULT_JPEG_QUALITY, 0.5, 1);

    const attempts = [[reqW, reqH]];
    const maxDim = Math.max(reqW, reqH);
    if (maxDim > 2048) {
      const r2 = 2048 / maxDim;
      attempts.push([Math.max(1, Math.round(reqW * r2)), Math.max(1, Math.round(reqH * r2))]);
    }
    if (maxDim > 1280) {
      const r3 = 1280 / maxDim;
      attempts.push([Math.max(1, Math.round(reqW * r3)), Math.max(1, Math.round(reqH * r3))]);
    }

    let result = null;
    let lastErr = null;
    for (let i = 0; i < attempts.length; i++) {
      const [tw, th] = attempts[i];
      try {
        result = await renderOffscreenToBlob(decoded.img, tw, th, adj, lutRec, mimeType, safeQuality);
        if (i > 0) capped = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!result) throw lastErr || new Error('Không thể kết xuất ảnh.');

    if (result.width < reqW || result.height < reqH) capped = true;

    return {
      blob: result.blob,
      width: result.width,
      height: result.height,
      mimeType: result.blob.type || mimeType,
      size: result.blob.size,
      capped
    };
  } finally {
    decoded.close();
  }
}

/* ==========================================================================
   4. XUẤT NGƯỢC TỆP .CUBE (3D LUT) & PRESET .XMP (LIGHTROOM / ACR)
   ========================================================================== */

/**
 * Nướng (bake) toàn bộ bộ thông số màu + LUT đang áp qua chính shader của engine.js
 * thành nội dung văn bản chuẩn tệp .CUBE (mặc định lưới 17×17×17, thứ tự R chạy nhanh nhất).
 * Các hiệu ứng phụ thuộc vùng lân cận/hình học (clarity, sharpness, dehaze, vignette, grain, xoay/lật)
 * được đưa về 0 vì 3D LUT chỉ biểu diễn phép biến đổi màu theo từng điểm ảnh.
 */
export async function exportCubeText(
  adjInput,
  lutRecord = null,
  { title = 'LumaGrade LUT', size = LUT_TARGET_SIZE } = {}
) {
  const n = clamp(Math.round(Number(size) || LUT_TARGET_SIZE), 2, 33);
  const adj = sanitizeAdj(adjInput);
  const lutRec = await resolveLutForAdj(adj, lutRecord);

  const bakeAdj = {
    ...adj,
    clarity: 0,
    sharpness: 0,
    dehaze: 0,
    vignette: 0,
    grain: 0,
    rotation: 0,
    flipH: false
  };

  const w = n * n;
  const h = n;
  const srcCv = document.createElement('canvas');
  srcCv.width = w;
  srcCv.height = h;
  const srcCtx = srcCv.getContext('2d');
  const idImg = srcCtx.createImageData(w, h);
  const px = idImg.data;

  // Dựng ảnh bảng màu gốc (identity strip): mỗi lát B rộng n cột, trục X = R, trục Y = G
  const inv = 255 / (n - 1);
  for (let b = 0; b < n; b++) {
    const bv = Math.round(b * inv);
    for (let g = 0; g < n; g++) {
      const gv = Math.round(g * inv);
      for (let r = 0; r < n; r++) {
        const x = b * n + r;
        const idx = (g * w + x) * 4;
        px[idx] = Math.round(r * inv);
        px[idx + 1] = gv;
        px[idx + 2] = bv;
        px[idx + 3] = 255;
      }
    }
  }
  srcCtx.putImageData(idImg, 0, 0);

  const glCv = document.createElement('canvas');
  glCv.width = w;
  glCv.height = h;
  const readCv = document.createElement('canvas');
  readCv.width = w;
  readCv.height = h;

  let eng = null;
  try {
    eng = createEngine(glCv, {
      maxSize: Math.max(w, h),
      keepSource: false,
      preserveDrawingBuffer: true,
      loseContextOnDestroy: true
    });
    const okSrc = eng.setSourceImage(srcCv);
    if (!okSrc) {
      throw new Error('Không thể nạp bảng màu lên GPU khi tạo tệp .CUBE.');
    }
    if (lutRec && lutRec.data) eng.setLut(lutRec);
    const okDraw = eng.renderFrame(bakeAdj);
    if (!okDraw) {
      throw new Error('Không thể kết xuất bảng màu khi tạo tệp .CUBE.');
    }

    const gl = glCv.getContext('webgl2') || glCv.getContext('webgl');
    if (!gl || gl.isContextLost()) {
      throw new Error('Ngữ cảnh WebGL bị mất khi tạo tệp .CUBE.');
    }
    gl.finish();

    if (glCv.width <= 0 || glCv.height <= 0 || gl.drawingBufferWidth <= 0 || gl.drawingBufferHeight <= 0) {
      throw new Error('Bộ đệm WebGL rỗng (0×0) khi tạo tệp .CUBE.');
    }

    const readCtx = readCv.getContext('2d', { willReadFrequently: true });
    if (!readCtx) throw new Error('Không thể đọc dữ liệu ảnh tạm khi tạo tệp .CUBE.');
    readCtx.drawImage(glCv, 0, 0, w, h);
    const outPx = readCtx.getImageData(0, 0, w, h).data;

    const safeTitle = String(title || 'LumaGrade LUT').replace(/[\r\n"]+/g, ' ').trim();
    const lines = [
      `TITLE "${safeTitle}"`,
      `LUT_3D_SIZE ${n}`,
      'DOMAIN_MIN 0.0 0.0 0.0',
      'DOMAIN_MAX 1.0 1.0 1.0',
      ''
    ];

    for (let b = 0; b < n; b++) {
      for (let g = 0; g < n; g++) {
        for (let r = 0; r < n; r++) {
          const x = b * n + r;
          const idx = (g * w + x) * 4;
          lines.push(
            `${(outPx[idx] / 255).toFixed(6)} ${(outPx[idx + 1] / 255).toFixed(6)} ${(outPx[idx + 2] / 255).toFixed(6)}`
          );
        }
      }
    }
    return lines.join('\n') + '\n';
  } finally {
    eng?.destroy();
    srcCv.width = srcCv.height = 0;
    glCv.width = glCv.height = 0;
    readCv.width = readCv.height = 0;
  }
}

export async function exportCubeBlob(adjInput, lutRecord = null, options = {}) {
  const text = await exportCubeText(adjInput, lutRecord, options);
  return new Blob([text], { type: 'text/plain;charset=utf-8' });
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function genPresetUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').toUpperCase();
  }
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16))
    .join('')
    .toUpperCase();
}

/**
 * Tạo nội dung tệp preset .XMP (Adobe Camera Raw / Lightroom) từ thông số adj.
 */
export function exportXmpText(adjInput, { title = 'LumaGrade Preset', uuid = null } = {}) {
  const a = sanitizeAdj(adjInput);
  const safeTitle = escapeXml(String(title || 'LumaGrade Preset').trim());
  const presetUuid = uuid || genPresetUuid();

  const expEv = ((a.exposure / 100) * 2).toFixed(2);
  const blackLift = Math.round((a.fade / 100) * 56);
  const sharpAmt = Math.round((a.sharpness / 100) * 150);

  const hslChannels = ['Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta'];
  const hslAttrs = [];
  for (let i = 0; i < hslChannels.length; i++) {
    const ch = hslChannels[i];
    const hVal = a.hsl[i * 3] || 0;
    const sVal = a.hsl[i * 3 + 1] || 0;
    const lVal = a.hsl[i * 3 + 2] || 0;
    hslAttrs.push(
      `   crs:HueAdjustment${ch}="${hVal}"`,
      `   crs:SaturationAdjustment${ch}="${sVal}"`,
      `   crs:LuminanceAdjustment${ch}="${lVal}"`
    );
  }

  const toneCurveBlock =
    blackLift > 0
      ? `   <crs:ToneCurvePV2012>
    <rdf:Seq>
     <rdf:li>0, ${blackLift}</rdf:li>
     <rdf:li>64, ${Math.min(255, Math.round(64 + blackLift * 0.45))}</rdf:li>
     <rdf:li>255, 255</rdf:li>
    </rdf:Seq>
   </crs:ToneCurvePV2012>`
      : '';

  return `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="LumaGrade">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
   xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
   crs:PresetType="Normal"
   crs:Cluster=""
   crs:UUID="${presetUuid}"
   crs:SupportsAmount2="True"
   crs:SupportsAmount="True"
   crs:SupportsColor="True"
   crs:SupportsMonochrome="True"
   crs:ProcessVersion="15.4"
   crs:IncrementalTemperature="${a.temp}"
   crs:IncrementalTint="${a.tint}"
   crs:Exposure2012="${expEv}"
   crs:Contrast2012="${a.contrast}"
   crs:Highlights2012="${a.highlights}"
   crs:Shadows2012="${a.shadows}"
   crs:Whites2012="${a.whites}"
   crs:Blacks2012="${a.blacks}"
   crs:Clarity2012="${a.clarity}"
   crs:Dehaze="${a.dehaze}"
   crs:Vibrance="${a.vibrance}"
   crs:Saturation="${a.saturation}"
   crs:Sharpness="${sharpAmt}"
   crs:PostCropVignetteAmount="${a.vignette}"
   crs:GrainAmount="${a.grain}"
   crs:GrainSize="25"
   crs:GrainFrequency="50"
   crs:SplitToningShadowHue="${a.shadowHue}"
   crs:SplitToningShadowSaturation="${a.shadowSat}"
   crs:SplitToningHighlightHue="${a.highlightHue}"
   crs:SplitToningHighlightSaturation="${a.highlightSat}"
   crs:SplitToningBalance="0"
${hslAttrs.join('\n')}
   crs:HasSettings="True">
   <crs:Name>
    <rdf:Alt>
     <rdf:li xml:lang="x-default">${safeTitle}</rdf:li>
    </rdf:Alt>
   </crs:Name>
   <crs:Group>
    <rdf:Alt>
     <rdf:li xml:lang="x-default">LumaGrade</rdf:li>
    </rdf:Alt>
   </crs:Group>
${toneCurveBlock}
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
`;
}

export function exportXmpBlob(adjInput, options = {}) {
  const text = exportXmpText(adjInput, options);
  return new Blob([text], { type: 'application/rdf+xml;charset=utf-8' });
}

/* ==========================================================================
   5. TẢI TỆP, CHIA SẺ WEB SHARE API & URL XEM TRƯỚC NHẤN GIỮ TRÊN DI ĐỘNG
   ========================================================================== */

/**
 * Kích hoạt trình duyệt tải xuống Blob và giữ URL đủ lâu (60 giây) cho hộp thoại xác nhận trên Safari iOS / tệp lớn trên Android.
 */
export function downloadBlob(blob, fileName = 'image.jpg') {
  if (!(blob instanceof Blob) || blob.size === 0) {
    throw new Error('Dữ liệu tải xuống không hợp lệ.');
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.position = 'fixed';
  a.style.left = '-9999px';
  a.style.top = '0';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1500);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/**
 * Chia sẻ trực tiếp tệp ảnh qua Web Share API (ưu tiên chỉ truyền `{ files: [file] }`
 * để giữ nguyên tùy chọn "Lưu hình ảnh" trên Safari iOS, đồng thời tách riêng lỗi hết phiên chạm `NotAllowedError`).
 */
export async function shareBlob(blob, fileName = 'image.jpg', { title = '', text = '' } = {}) {
  if (!(blob instanceof Blob) || blob.size === 0) {
    throw new Error('Dữ liệu chia sẻ không hợp lệ.');
  }
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return { shared: false, unsupported: true };
  }

  try {
    const file = new File([blob], fileName, { type: blob.type || 'image/jpeg' });
    const shareData = { files: [file] };
    if (title) shareData.title = title;
    if (text) shareData.text = text;

    if (typeof navigator.canShare === 'function') {
      if (!navigator.canShare(shareData)) {
        if (navigator.canShare({ files: [file] })) {
          delete shareData.title;
          delete shareData.text;
        } else {
          return { shared: false, unsupported: true };
        }
      }
    }

    await navigator.share(shareData);
    return { shared: true };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { shared: false, cancelled: true };
    }
    if (err && err.name === 'NotAllowedError') {
      return { shared: false, needsGesture: true, error: err };
    }
    return { shared: false, unsupported: true, error: err };
  }
}

/**
 * Tạo/thu hồi URL xem trước để hiển thị thẻ <img> trong hộp thoại Xuất ảnh
 * (giúp người dùng trên di động có thể chạm giữ trực tiếp lên ảnh để lưu vào máy).
 */
export function createExportPreviewUrl(blob) {
  if (!(blob instanceof Blob) || blob.size === 0) return '';
  return URL.createObjectURL(blob);
}

export function revokeExportPreviewUrl(url) {
  if (url) URL.revokeObjectURL(url);
}