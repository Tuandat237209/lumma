import { initEngine, setSourceImage, setLut, renderFrame, resizeViewport } from './engine.js';
import {
  openDatabases,
  saveLut,
  getAllLuts,
  getLutById,
  deleteLut,
  clearAllLuts,
  createThumbnailBlob,
  saveDraft,
  listDrafts,
  loadDraft,
  deleteDraft
} from './storage.js';
import {
  createDefaultAdj,
  sanitizeAdj,
  getBuiltInPresets,
  importLutFiles,
  extractSampleImageData,
  analyzeImageFingerprint,
  computeAutoAdjust,
  suggestColorGrades,
  saveGeminiApiKey,
  getGeminiApiKey,
  clearGeminiApiKey,
  hasGeminiApiKey,
  requestAiColorGrade
} from './grading.js';
import {
  DEFAULT_EXPORT_MAX_EDGE,
  DEFAULT_JPEG_QUALITY,
  buildExportFileName,
  exportHighResBlob,
  exportCubeBlob,
  exportXmpBlob,
  downloadBlob,
  shareBlob,
  createExportPreviewUrl,
  revokeExportPreviewUrl
} from './export.js';

// Nhóm thanh trượt chuẩn (-100..100, hoặc min tùy chỉnh)
const GROUPS = {
  light: [
    ['exposure', 'Phơi sáng'],
    ['contrast', 'Tương phản'],
    ['highlights', 'Vùng sáng'],
    ['shadows', 'Vùng tối'],
    ['whites', 'Điểm trắng'],
    ['blacks', 'Điểm đen']
  ],
  color: [
    ['temp', 'Nhiệt độ'],
    ['tint', 'Sắc thái'],
    ['vibrance', 'Rực màu'],
    ['saturation', 'Bão hòa']
  ],
  detail: [
    ['clarity', 'Độ nổi khối'],
    ['dehaze', 'Khử mù'],
    ['sharpness', 'Sắc nét', 0],
    ['vignette', 'Vignette'],
    ['grain', 'Hạt phim', 0],
    ['fade', 'Mờ điểm đen', 0]
  ]
};

// 8 dải màu HSL khớp thứ tự mảng 24 số của engine.js & grading.js
const HSL_BANDS = [
  { idx: 0, name: 'Đỏ', color: '#e34b4b' },
  { idx: 1, name: 'Cam', color: '#eb8b3e' },
  { idx: 2, name: 'Vàng', color: '#e6ca42' },
  { idx: 3, name: 'Lục', color: '#53be63' },
  { idx: 4, name: 'Lục lam', color: '#43b8c4' },
  { idx: 5, name: 'Lam', color: '#4b82e6' },
  { idx: 6, name: 'Tím', color: '#8f60e0' },
  { idx: 7, name: 'Hồng tím', color: '#d95aa8' }
];

const HSL_PROPS = [
  { offset: 0, label: 'Sắc độ' },
  { offset: 1, label: 'Bão hòa' },
  { offset: 2, label: 'Độ sáng' }
];

const $ = (s, root = document) => root.querySelector(s);
const app = $('#app');
const cv = $('#cv');
const stage = $('#stage');
const panel = $('#panel');
const emptyWrap = $('#emptyWrap');
const emptyBtn = $('#empty');
const btnResumeLast = $('#btnResumeLast');
const btnHold = $('#btnHold');
const btnAutoTop = $('#btnAutoTop');
const btnSaveTop = $('#btnSave');
const saveStatusEl = $('#saveStatus');
const toastEl = $('#toast');

// Phần tử hộp thoại Xuất ảnh
const exportModal = $('#exportModal');
const btnExpClose = $('#btnExpClose');
const expLoading = $('#expLoading');
const expImg = $('#expImg');
const expMeta = $('#expMeta');
const expTip = $('#expTip');
const expMaxEdge = $('#expMaxEdge');
const expQuality = $('#expQuality');
const btnExpShare = $('#btnExpShare');
const btnExpDownload = $('#btnExpDownload');
const btnExpCube = $('#btnExpCube');
const btnExpXmp = $('#btnExpXmp');

const adj = createDefaultAdj();
const BUILT_IN_PRESETS = getBuiltInPresets();

let engineOk = false;
let loaded = false;
let showOrig = false;
let raf = 0;
let activeTab = 'light';

// Ngữ cảnh ảnh đang mở (chỉ giữ Blob nén gốc để xuất ảnh, mẫu 64×64 và bản xem trước nhỏ cho AI)
let currentDraftId = null;
let currentFileName = '';
let currentSourceBlob = null;
let imgWidth = 0;
let imgHeight = 0;
let sampleImgData = null;
let imageFingerprint = null;
let aiPreviewBase64 = null;

// Trạng thái Kho LUT, HSL, Gợi ý màu, AI và Bản nháp
let lutMetas = [];
let lutManageMode = false;
let lutLoadSeq = 0;
let activeLutCache = null; // Chỉ giữ duy nhất 1 LUT đầy đủ đang nạp vào GPU
let activeHslBand = 0;

let suggestions = [];
let activeSuggestionId = null;
let aiBusy = false;
let aiNote = '';

let draftMetas = [];
let draftThumbUrls = [];
let autoSaveTimer = 0;
let toastTimer = 0;

// Trạng thái hộp thoại Xuất ảnh (kết xuất sẵn Blob trước khi người dùng bấm Chia sẻ/Tải)
let exportSeq = 0;
let exportBlob = null;
let exportFileName = '';
let exportPreviewUrl = '';

/* ==========================================================================
   1. TIỆN ÍCH GIAO DIỆN & ĐỒNG BỘ THANH TRƯỢT
   ========================================================================== */

const escHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function showToast(msg, ms = 2400) {
  if (!msg) return;
  clearTimeout(toastTimer);
  toastEl.textContent = msg;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, ms);
}

function setSaveStatus(text) {
  saveStatusEl.textContent = text || '';
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const rangeRowHtml = ([k, t, min = -100], val = 0, extraAttr = '') =>
  `<label class="row"><span class="nm">${t}</span><input type="range" ${extraAttr} data-k="${k}" min="${min}" max="100" step="1" value="${val}" aria-label="${t}"><output>${val}</output></label>`;

function syncRange(input) {
  if (!input) return;
  const mn = +input.min;
  const mx = +input.max;
  const v = +input.value;
  const p = ((v - mn) / (mx - mn)) * 100;
  const z = (-mn / (mx - mn)) * 100;
  input.style.setProperty('--lo', Math.min(p, z));
  input.style.setProperty('--hi', Math.max(p, z));
  input.nextElementSibling.textContent = (mn < 0 && v > 0 ? '+' : '') + v;
}

function syncAllStandardRanges() {
  panel.querySelectorAll('input[data-k]').forEach((input) => {
    const k = input.dataset.k;
    if (k in adj) {
      input.value = adj[k];
      syncRange(input);
    }
  });
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())} · ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
}

/* ==========================================================================
   2. DỰNG KHUNG BẢNG ĐIỀU KHIỂN (8 TAB)
   ========================================================================== */

panel.innerHTML =
  Object.entries(GROUPS)
    .map(([id, g]) => `<section class="pane" data-p="${id}">${g.map((item) => rangeRowHtml(item, adj[item[0]])).join('')}</section>`)
    .join('') +
  `<section class="pane" data-p="hsl">
    <div class="bar">
      <span class="sec-ttl" id="hslBandLabel">Dải màu: Đỏ</span>
      <div class="bar-grp">
        <button class="btn sm" type="button" data-act="hsl-reset-band">Đặt lại dải</button>
        <button class="btn sm" type="button" data-act="hsl-reset-all">Đặt lại HSL</button>
      </div>
    </div>
    <div class="hsl-bar" id="hslBar">
      ${HSL_BANDS.map(
        (b) =>
          `<button class="hsl-chip" type="button" data-hsl-band="${b.idx}" aria-pressed="${b.idx === 0}" data-dirty="false"><i style="--c:${b.color}"></i>${b.name}</button>`
      ).join('')}
    </div>
    <div id="hslSliders">
      ${HSL_PROPS.map(
        (p) =>
          `<label class="row"><span class="nm">${p.label}</span><input type="range" data-hsl-prop="${p.offset}" min="-100" max="100" step="1" value="0" aria-label="${p.label}"><output>0</output></label>`
      ).join('')}
    </div>
  </section>` +
  `<section class="pane" data-p="lut">
    <div class="bar">
      <span class="sec-ttl" id="lutCount">Kho LUT (0)</span>
      <div class="bar-grp">
        <button class="btn sm pri" type="button" data-act="import-lut">+ Nhập .cube/.zip</button>
        <button class="btn sm" type="button" id="btnLutManage" data-act="toggle-lut-manage">Quản lý</button>
        <button class="btn sm danger" type="button" id="btnLutClear" data-act="clear-luts" hidden>Xóa hết</button>
      </div>
    </div>
    <div class="lut-progress" id="lutProgress" hidden></div>
    <div class="luts" id="lutList"></div>
    ${rangeRowHtml(['lutIntensity', 'Cường độ', 0], adj.lutIntensity)}
    <p class="hint" id="lutHint">Chạm "+ Nhập .cube/.zip" để lưu tệp LUT rời hoặc giải nén cả gói ZIP vào kho ngoại tuyến.</p>
  </section>` +
  `<section class="pane" data-p="auto">
    <div class="auto-actions">
      <button class="btn pri" type="button" id="btnAutoSuggest" data-act="auto-suggest">Tự phối màu (3 gợi ý)</button>
      <button class="btn" type="button" id="btnAutoQuick" data-act="auto-quick">Cân sáng nhanh</button>
    </div>
    <div class="cards" id="suggestList">
      <p class="hint">Chạm "Tự phối màu" để phân tích ảnh trên mẫu nhỏ và đề xuất 3 phương án phối màu (kết hợp kho LUT hiện có).</p>
    </div>

    <div class="divider"></div>

    <div class="bar">
      <span class="sec-ttl">Phối màu AI (Gemini)</span>
    </div>
    <textarea class="area" id="aiPrompt" placeholder="Mô tả phong cách mong muốn, ví dụ: nắng chiều phim Kodak ấm dịu, giữ da tự nhiên..."></textarea>
    <div class="auto-actions">
      <button class="btn pri" type="button" id="btnAiGrade" data-act="ai-grade">Gửi AI phối màu</button>
    </div>
    <div class="ai-note" id="aiNote" hidden></div>

    <details class="key-box" id="keyBox">
      <summary>
        <span>Gemini API Key</span>
        <span class="key-badge" id="keyBadge">Chưa lưu</span>
      </summary>
      <div class="key-body">
        <div class="field-row">
          <input class="txt" id="apiKeyInput" type="password" autocomplete="off" spellcheck="false" placeholder="Nhập khóa AIza...">
          <button class="btn sm pri" type="button" data-act="save-key">Lưu</button>
          <button class="btn sm" type="button" data-act="clear-key">Xóa</button>
        </div>
        <p class="hint" style="margin:0">Khóa chỉ lưu cục bộ trong trình duyệt (localStorage) trên thiết bị này.</p>
      </div>
    </details>

    <div class="divider"></div>
    <div class="bar"><span class="sec-ttl">Công thức dựng sẵn</span></div>
    <div class="preset-grid" id="presetGrid">
      ${BUILT_IN_PRESETS.map(
        (p) =>
          `<button class="preset-btn" type="button" data-preset="${escHtml(p.id)}"><strong>${escHtml(p.name)}</strong><span>${escHtml(p.description)}</span></button>`
      ).join('')}
    </div>
  </section>` +
  `<section class="pane" data-p="xf">
    <div class="xf">
      <button class="btn" type="button" data-act="rot">Xoay 90°</button>
      <button class="btn" type="button" data-act="flip">Lật ngang</button>
    </div>
  </section>` +
  `<section class="pane" data-p="drafts">
    <div class="bar">
      <span class="sec-ttl" id="draftCount">Bản nháp tự động lưu (0)</span>
      <button class="btn sm" type="button" data-act="refresh-drafts">Làm mới</button>
    </div>
    <div class="draft-list" id="draftList"></div>
  </section>`;

panel.querySelectorAll('input[type=range]').forEach(syncRange);

const tabs = [...document.querySelectorAll('#tabs button')];
function showTab(t) {
  activeTab = t;
  tabs.forEach((b) => b.setAttribute('aria-selected', b.dataset.t === t));
  panel.querySelectorAll('.pane').forEach((p) => {
    p.hidden = p.dataset.p !== t;
  });
  panel.scrollTop = 0;
  if (t === 'drafts') refreshDraftsList();
}
$('#tabs').onclick = (e) => {
  const b = e.target.closest('button');
  if (b) showTab(b.dataset.t);
};
showTab('light');

/* ==========================================================================
   3. KẾT XUẤT & ÁP THÔNG SỐ ADJ
   ========================================================================== */

const draw = () => {
  if (!loaded || raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    renderFrame(showOrig ? { rotation: adj.rotation, flipH: adj.flipH } : adj);
  });
};

function syncHslUi() {
  const band = HSL_BANDS[activeHslBand] || HSL_BANDS[0];
  const lbl = $('#hslBandLabel');
  if (lbl) lbl.textContent = `Dải màu: ${band.name}`;

  const base = activeHslBand * 3;
  panel.querySelectorAll('input[data-hsl-prop]').forEach((input) => {
    const off = +input.dataset.hslProp;
    input.value = adj.hsl[base + off] || 0;
    syncRange(input);
  });

  panel.querySelectorAll('[data-hsl-band]').forEach((btn) => {
    const idx = +btn.dataset.hslBand;
    const b = idx * 3;
    const dirty = !!(adj.hsl[b] || adj.hsl[b + 1] || adj.hsl[b + 2]);
    btn.setAttribute('aria-pressed', idx === activeHslBand);
    btn.setAttribute('data-dirty', dirty);
  });
}

function pickLutUi(id) {
  const target = id || '';
  panel.querySelectorAll('.lut').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.id === target);
  });
}

async function syncEngineLut(lutId) {
  const seq = ++lutLoadSeq;
  if (!lutId) {
    activeLutCache = null;
    setLut(null);
    return;
  }
  if (activeLutCache && activeLutCache.id === lutId) {
    setLut(activeLutCache);
    return;
  }
  const full = await getLutById(lutId).catch(() => null);
  if (seq !== lutLoadSeq) return;
  if (full && full.data) {
    activeLutCache = full;
    setLut(full);
  } else {
    activeLutCache = null;
    adj.lutId = null;
    setLut(null);
    pickLutUi('');
  }
}

async function applyAdj(nextAdj, { save = true, keepSuggestion = false } = {}) {
  const clean = sanitizeAdj(nextAdj);
  Object.assign(adj, clean);
  adj.hsl = [...clean.hsl];

  if (!keepSuggestion) {
    activeSuggestionId = null;
    renderSuggestions();
  }

  syncAllStandardRanges();
  syncHslUi();
  pickLutUi(adj.lutId);

  await syncEngineLut(adj.lutId);
  draw();
  if (save) scheduleAutoSave();
}

function resetAllAdjustments() {
  applyAdj(createDefaultAdj(), { save: true });
}

/* ==========================================================================
   4. KHO LUT THẬT (INDEXEDDB) & NHẬP LUỒNG .CUBE / .ZIP
   ========================================================================== */

function renderLutList() {
  const listEl = $('#lutList');
  const countEl = $('#lutCount');
  const hintEl = $('#lutHint');
  const btnManage = $('#btnLutManage');
  const btnClear = $('#btnLutClear');

  if (countEl) countEl.textContent = `Kho LUT (${lutMetas.length})`;
  if (btnManage) {
    btnManage.textContent = lutManageMode ? 'Xong' : 'Quản lý';
    btnManage.hidden = lutMetas.length === 0;
  }
  if (btnClear) btnClear.hidden = !lutManageMode || lutMetas.length === 0;
  if (hintEl) hintEl.hidden = lutMetas.length > 0;

  const noneBtn = `<div class="lut-wrap"><button class="lut" type="button" data-id="" aria-pressed="${!adj.lutId}"><i style="--g:#3a3a3a"></i><span>Gốc</span></button></div>`;
  const items = lutMetas
    .map((l) => {
      const pressed = adj.lutId === l.id;
      const delBtn = lutManageMode
        ? `<button class="lut-del" type="button" data-del-lut="${escHtml(l.id)}" aria-label="Xóa ${escHtml(l.name)}">×</button>`
        : '';
      return `<div class="lut-wrap">
        <button class="lut" type="button" data-id="${escHtml(l.id)}" aria-pressed="${pressed}" title="${escHtml(l.name)}">
          <i style="--g:${escHtml(l.grad || '#444')}"></i>
          <span>${escHtml(l.name)}</span>
        </button>${delBtn}
      </div>`;
    })
    .join('');

  listEl.innerHTML = noneBtn + items;
}

async function refreshLutList() {
  try {
    lutMetas = await getAllLuts();
    if (lutMetas.length === 0) lutManageMode = false;
    renderLutList();
  } catch (err) {
    console.error(err);
    showToast('Không đọc được kho LUT.');
  }
}

async function handleLutImport(files) {
  if (!files || !files.length) return;
  const progEl = $('#lutProgress');
  progEl.hidden = false;
  progEl.textContent = 'Đang đọc luồng LUT...';

  let savedCount = 0;
  try {
    const res = await importLutFiles(files, {
      onLut: async (lutRec) => {
        await saveLut(lutRec);
        savedCount++;
      },
      onProgress: ({ entry, done, total }) => {
        progEl.textContent = `Đang nhập (${done}/${total}): ${entry}`;
      }
    });

    await refreshLutList();
    if (savedCount > 0) {
      const errNote = res.errors.length ? ` (bỏ qua ${res.errors.length} tệp lỗi)` : '';
      showToast(`Đã nhập ${savedCount} LUT vào kho${errNote}.`, 3000);
    } else if (res.errors.length) {
      showToast(res.errors[0].message || 'Không có tệp .cube hợp lệ.', 3200);
    } else {
      showToast('Không tìm thấy tệp .cube nào.', 2600);
    }
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Lỗi khi nhập tệp LUT.', 3200);
  } finally {
    progEl.hidden = true;
  }
}

/* ==========================================================================
   5. TỰ PHỐI MÀU (3 GỢI Ý) + GEMINI API KEY + PHỐI MÀU AI
   ========================================================================== */

function syncKeyBadge() {
  const badge = $('#keyBadge');
  const input = $('#apiKeyInput');
  const saved = hasGeminiApiKey();
  if (badge) {
    badge.textContent = saved ? 'Đã lưu' : 'Chưa lưu';
    badge.classList.toggle('ok', saved);
  }
  if (input && document.activeElement !== input) {
    input.value = saved ? getGeminiApiKey() : '';
  }
}

function renderSuggestions() {
  const box = $('#suggestList');
  if (!box) return;
  if (!suggestions.length) {
    box.innerHTML =
      '<p class="hint">Chạm "Tự phối màu" để phân tích ảnh trên mẫu nhỏ và đề xuất 3 phương án phối màu (kết hợp kho LUT hiện có).</p>';
    return;
  }
  box.innerHTML = suggestions
    .map(
      (s) => `<button class="card" type="button" data-suggest="${escHtml(s.id)}" aria-pressed="${activeSuggestionId === s.id}">
        <div class="card-top">
          <span class="card-name">${escHtml(s.name)}</span>
          <span class="card-tag">${s.score}/100</span>
        </div>
        <span class="card-desc">${escHtml(s.description)}</span>
      </button>`
    )
    .join('');
}

async function runAutoSuggest() {
  if (!loaded || !sampleImgData) {
    showToast('Hãy mở một ảnh trước khi tự phối màu.');
    return;
  }
  const btn = $('#btnAutoSuggest');
  if (btn) btn.disabled = true;
  showToast('Đang chạy thử nghiệm 3 phương án màu...', 1800);

  try {
    const res = await suggestColorGrades(sampleImgData, lutMetas, {
      loadLutData: getLutById,
      maxLutTrials: 6
    });
    imageFingerprint = res.fingerprint;
    suggestions = res.suggestions || [];
    if (suggestions.length) {
      const first = suggestions[0];
      activeSuggestionId = first.id;
      renderSuggestions();
      await applyAdj({ ...first.adj, rotation: adj.rotation, flipH: adj.flipH }, { save: true, keepSuggestion: true });
      showToast('Đã tạo 3 gợi ý phối màu.');
    }
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Không thể phân tích phối màu tự động.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runAiColorGrade() {
  if (aiBusy) return;
  if (!loaded || !aiPreviewBase64) {
    showToast('Hãy mở một ảnh trước khi dùng AI phối màu.');
    return;
  }
  if (!hasGeminiApiKey()) {
    const keyBox = $('#keyBox');
    if (keyBox) keyBox.open = true;
    $('#apiKeyInput')?.focus();
    showToast('Hãy nhập và lưu Gemini API Key trước.');
    return;
  }

  const promptText = ($('#aiPrompt')?.value || '').trim();
  const btn = $('#btnAiGrade');
  const noteEl = $('#aiNote');
  aiBusy = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang phân tích...';
  }

  try {
    const res = await requestAiColorGrade(aiPreviewBase64, promptText, getGeminiApiKey(), {
      availableLuts: lutMetas,
      imageFingerprint
    });
    aiNote = res.note || 'Đã áp dụng bảng màu đề xuất từ Gemini.';
    if (noteEl) {
      noteEl.textContent = aiNote;
      noteEl.hidden = false;
    }
    await applyAdj({ ...res.adj, rotation: adj.rotation, flipH: adj.flipH }, { save: true });
    showToast('Đã áp dụng màu từ Gemini AI.');
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Lỗi gọi Gemini AI.', 3400);
  } finally {
    aiBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Gửi AI phối màu';
    }
  }
}

/* ==========================================================================
   6. HỘP THOẠI XUẤT & LƯU ẢNH (TÁCH BƯỚC KẾT XUẤT VÀ BƯỚC CHIA SẺ / TẢI)
   ========================================================================== */

function clearExportState() {
  if (exportPreviewUrl) {
    revokeExportPreviewUrl(exportPreviewUrl);
    exportPreviewUrl = '';
  }
  exportBlob = null;
  exportFileName = '';
  expImg.removeAttribute('src');
  expImg.hidden = true;
  expTip.hidden = true;
  expMeta.textContent = '';
  btnExpShare.disabled = true;
  btnExpDownload.disabled = true;
}

function closeExportModal() {
  exportSeq++;
  exportModal.hidden = true;
  clearExportState();
}

async function renderExportPreview() {
  const seq = ++exportSeq;
  clearExportState();
  expLoading.textContent = 'Đang kết xuất ảnh...';
  expLoading.hidden = false;

  try {
    let sourceBlob = currentSourceBlob;
    if (!(sourceBlob instanceof Blob) && currentDraftId) {
      const rec = await loadDraft(currentDraftId).catch(() => null);
      if (rec?.blob instanceof Blob) sourceBlob = rec.blob;
    }
    if (!(sourceBlob instanceof Blob)) {
      throw new Error('Không tìm thấy tệp ảnh gốc để xuất.');
    }

    const maxEdge = Number(expMaxEdge.value);
    const quality = Number(expQuality.value) || DEFAULT_JPEG_QUALITY;
    const res = await exportHighResBlob(sourceBlob, adj, {
      maxEdge: Number.isFinite(maxEdge) ? maxEdge : DEFAULT_EXPORT_MAX_EDGE,
      mimeType: 'image/jpeg',
      quality,
      lutRecord: activeLutCache
    });

    if (seq !== exportSeq || exportModal.hidden) return;

    exportBlob = res.blob;
    exportFileName = buildExportFileName(currentFileName, 'jpg');
    exportPreviewUrl = createExportPreviewUrl(res.blob);

    expImg.src = exportPreviewUrl;
    expImg.hidden = false;
    expLoading.hidden = true;
    expTip.hidden = false;
    expMeta.textContent = `${res.width} × ${res.height} px · ${formatBytes(res.size)} · JPG`;
    btnExpShare.disabled = false;
    btnExpDownload.disabled = false;
  } catch (err) {
    if (seq !== exportSeq) return;
    console.error(err);
    expLoading.textContent = err?.message || 'Không thể kết xuất ảnh. Hãy thử mức 2048px.';
    expLoading.hidden = false;
  }
}

function openExportModal() {
  if (!loaded) {
    showToast('Hãy mở một ảnh trước khi lưu.');
    return;
  }
  exportModal.hidden = false;
  renderExportPreview();
}

btnSaveTop.onclick = openExportModal;
btnExpClose.onclick = closeExportModal;
exportModal.onclick = (e) => {
  if (e.target === exportModal) closeExportModal();
};
expMaxEdge.onchange = () => !exportModal.hidden && renderExportPreview();
expQuality.onchange = () => !exportModal.hidden && renderExportPreview();

// Gọi trực tiếp trong sự kiện click (không await bước kết xuất) để giữ trọn vẹn phiên chạm trên Safari iOS
btnExpShare.onclick = async () => {
  if (!exportBlob) return;
  const res = await shareBlob(exportBlob, exportFileName);
  if (res.shared) {
    showToast('Đã chia sẻ / lưu ảnh.');
  } else if (res.cancelled) {
    // Người dùng tự đóng bảng chia sẻ
  } else if (res.needsGesture) {
    showToast('Hãy chạm lại nút "Chia sẻ / Lưu ảnh" hoặc nhấn giữ vào ảnh để lưu.', 3200);
  } else {
    try {
      downloadBlob(exportBlob, exportFileName);
      showToast('Trình duyệt chưa hỗ trợ chia sẻ, đang tải tệp JPG...');
    } catch (err) {
      showToast(err?.message || 'Không thể tải tệp ảnh.');
    }
  }
};

btnExpDownload.onclick = () => {
  if (!exportBlob) return;
  try {
    downloadBlob(exportBlob, exportFileName);
    showToast('Đang tải tệp JPG...');
  } catch (err) {
    showToast(err?.message || 'Không thể tải tệp JPG.');
  }
};

btnExpCube.onclick = async () => {
  btnExpCube.disabled = true;
  try {
    const title = currentFileName ? currentFileName.replace(/\.[^.]+$/, '') : 'LumaGrade';
    const blob = await exportCubeBlob(adj, activeLutCache, { title });
    downloadBlob(blob, buildExportFileName(currentFileName || 'LumaGrade', 'cube', '_lut'));
    showToast('Đã xuất tệp .CUBE (17×17×17).');
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Lỗi khi xuất tệp .CUBE.');
  } finally {
    btnExpCube.disabled = false;
  }
};

btnExpXmp.onclick = () => {
  try {
    const title = currentFileName ? currentFileName.replace(/\.[^.]+$/, '') : 'LumaGrade Preset';
    const blob = exportXmpBlob(adj, { title });
    downloadBlob(blob, buildExportFileName(currentFileName || 'LumaGrade', 'xmp', '_preset'));
    showToast('Đã xuất tệp preset .XMP.');
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Lỗi khi xuất tệp .XMP.');
  }
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !exportModal.hidden) closeExportModal();
});

/* ==========================================================================
   7. KHO BẢN NHÁP TỰ ĐỘNG LƯU (TÁCH DRAFT_META & DRAFT_BLOBS)
   ========================================================================== */

function clearDraftThumbUrls() {
  for (const u of draftThumbUrls) URL.revokeObjectURL(u);
  draftThumbUrls = [];
}

function renderDraftsList() {
  clearDraftThumbUrls();
  const listEl = $('#draftList');
  const countEl = $('#draftCount');
  if (countEl) countEl.textContent = `Bản nháp tự động lưu (${draftMetas.length})`;

  if (!loaded && draftMetas.length > 0) {
    btnResumeLast.textContent = `Mở nháp gần nhất: ${draftMetas[0].name}`;
    btnResumeLast.hidden = false;
  } else {
    btnResumeLast.hidden = true;
  }

  if (!listEl) return;
  if (!draftMetas.length) {
    listEl.innerHTML = '<p class="hint">Chưa có bản nháp nào. Mở một ảnh bất kỳ để hệ thống tự động lưu lại quá trình chỉnh màu.</p>';
    return;
  }

  listEl.innerHTML = draftMetas
    .map((d) => {
      let thumbHtml = '<div class="draft-thumb" aria-hidden="true"></div>';
      if (d.thumbBlob instanceof Blob) {
        const url = URL.createObjectURL(d.thumbBlob);
        draftThumbUrls.push(url);
        thumbHtml = `<img class="draft-thumb" src="${url}" alt="">`;
      }
      const dims = d.width && d.height ? `${d.width}×${d.height} · ` : '';
      const active = d.id === currentDraftId;
      return `<div class="draft-item ${active ? 'active' : ''}">
        ${thumbHtml}
        <button class="draft-info" type="button" data-open-draft="${escHtml(d.id)}">
          <span class="draft-name">${escHtml(d.name || 'Bản nháp')}</span>
          <span class="draft-meta">${dims}${formatTime(d.updatedAt)}${active ? ' · Đang mở' : ''}</span>
        </button>
        <div class="draft-acts">
          <button class="btn sm danger" type="button" data-del-draft="${escHtml(d.id)}" aria-label="Xóa bản nháp">Xóa</button>
        </div>
      </div>`;
    })
    .join('');
}

async function refreshDraftsList() {
  try {
    draftMetas = await listDrafts({ limit: 30 });
    renderDraftsList();
  } catch (err) {
    console.error(err);
  }
}

async function flushAutoSaveMeta() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = 0;
  if (!loaded || !currentDraftId) return;
  try {
    // Tuyệt đối không truyền `blob` khi tự động lưu -> storage.js chỉ ghi vào draft_meta
    const saved = await saveDraft({
      id: currentDraftId,
      name: currentFileName,
      fileName: currentFileName,
      width: imgWidth,
      height: imgHeight,
      adj
    });
    setSaveStatus(`Đã lưu · ${formatTime(saved.updatedAt).split(' · ')[0]}`);
    const idx = draftMetas.findIndex((d) => d.id === saved.id);
    if (idx !== -1) {
      draftMetas.splice(idx, 1);
    }
    draftMetas.unshift(saved);
    if (activeTab === 'drafts') renderDraftsList();
  } catch (err) {
    console.error(err);
    setSaveStatus('Lỗi lưu nháp');
  }
}

function scheduleAutoSave() {
  if (!loaded || !currentDraftId) return;
  setSaveStatus('Đang lưu...');
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(flushAutoSaveMeta, 650);
}

/* ==========================================================================
   8. MỞ ẢNH TỪ MÁY HOẶC KHÔI PHỤC BẢN NHÁP
   ========================================================================== */

async function decodeImageSource(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    return await new Promise((res, rej) => {
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => {
        URL.revokeObjectURL(url);
        res(img);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        rej(err);
      };
      img.src = url;
    }).catch(() => null);
  }
}

function buildAiPreviewBase64(src, maxEdge = 512, quality = 0.78) {
  const sw = src.naturalWidth || src.width;
  const sh = src.naturalHeight || src.height;
  if (!sw || !sh) return null;
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(16, Math.round(sw * scale));
  const h = Math.max(16, Math.round(sh * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, w, h);
  const dataUrl = c.toDataURL('image/jpeg', quality);
  c.width = c.height = 0;
  return dataUrl;
}

async function openImageBlob(blob, { fileName = 'Ảnh chưa đặt tên', draftId = null, initialAdj = null, saveNewBlob = true } = {}) {
  const src = await decodeImageSource(blob);
  if (!src) {
    showToast('Không đọc được tệp ảnh này (hỗ trợ JPG, PNG, WebP).', 3000);
    return false;
  }

  imgWidth = src.naturalWidth || src.width || 0;
  imgHeight = src.naturalHeight || src.height || 0;

  setSourceImage(src);
  sampleImgData = extractSampleImageData(src, 64);
  imageFingerprint = analyzeImageFingerprint(sampleImgData);
  aiPreviewBase64 = buildAiPreviewBase64(src, 512, 0.78);

  const thumbBlob = saveNewBlob ? await createThumbnailBlob(src, 240, 0.78) : undefined;
  src.close?.();

  loaded = true;
  currentSourceBlob = blob;
  currentFileName = fileName;
  emptyWrap.hidden = true;
  $('#title').textContent = fileName;

  suggestions = [];
  activeSuggestionId = null;
  aiNote = '';
  const noteEl = $('#aiNote');
  if (noteEl) noteEl.hidden = true;
  renderSuggestions();

  const nextAdj = initialAdj ? sanitizeAdj(initialAdj) : createDefaultAdj();
  await applyAdj(nextAdj, { save: false });

  try {
    if (saveNewBlob) {
      const savedMeta = await saveDraft({
        id: draftId,
        name: fileName,
        fileName,
        width: imgWidth,
        height: imgHeight,
        adj,
        thumbBlob,
        blob
      });
      currentDraftId = savedMeta.id;
      setSaveStatus('Đã lưu nháp');
      await refreshDraftsList();
    } else {
      currentDraftId = draftId;
      setSaveStatus('Đã mở bản nháp');
      if (activeTab === 'drafts') renderDraftsList();
    }
  } catch (err) {
    console.error(err);
    currentDraftId = draftId;
    setSaveStatus('Không lưu được nháp');
    showToast(err?.message || 'Không thể lưu bản nháp vào bộ nhớ.', 3200);
  }
  return true;
}

async function openDraftById(id) {
  if (!id) return;
  try {
    await flushAutoSaveMeta();
    const rec = await loadDraft(id);
    if (!rec || !(rec.blob instanceof Blob)) {
      showToast('Không tìm thấy dữ liệu ảnh gốc của bản nháp này.');
      return;
    }
    const ok = await openImageBlob(rec.blob, {
      fileName: rec.fileName || rec.name || 'Bản nháp',
      draftId: rec.id,
      initialAdj: rec.adj,
      saveNewBlob: false
    });
    if (ok) showToast(`Đã mở lại "${rec.name}".`);
  } catch (err) {
    console.error(err);
    showToast('Lỗi khi mở bản nháp.');
  }
}

/* ==========================================================================
   9. SỰ KIỆN TƯƠNG TÁC
   ========================================================================== */

panel.addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.k) {
    adj[el.dataset.k] = +el.value;
    syncRange(el);
    activeSuggestionId = null;
    draw();
    scheduleAutoSave();
    return;
  }
  if (el.dataset.hslProp !== undefined) {
    const off = +el.dataset.hslProp;
    adj.hsl[activeHslBand * 3 + off] = +el.value;
    syncRange(el);
    syncHslUi();
    activeSuggestionId = null;
    draw();
    scheduleAutoSave();
  }
});

panel.addEventListener('click', async (e) => {
  // Chọn dải HSL
  const hslBtn = e.target.closest('[data-hsl-band]');
  if (hslBtn) {
    activeHslBand = +hslBtn.dataset.hslBand;
    syncHslUi();
    return;
  }

  // Xóa 1 LUT
  const delLutBtn = e.target.closest('[data-del-lut]');
  if (delLutBtn) {
    e.stopPropagation();
    const id = delLutBtn.dataset.delLut;
    await deleteLut(id).catch(() => {});
    if (adj.lutId === id) {
      adj.lutId = null;
      activeLutCache = null;
      setLut(null);
      draw();
      scheduleAutoSave();
    }
    await refreshLutList();
    showToast('Đã xóa LUT.');
    return;
  }

  // Chọn 1 LUT trong kho thật
  const lutBtn = e.target.closest('.lut');
  if (lutBtn) {
    const id = lutBtn.dataset.id || null;
    adj.lutId = id;
    pickLutUi(id);
    await syncEngineLut(id);
    activeSuggestionId = null;
    draw();
    scheduleAutoSave();
    return;
  }

  // Áp 1 trong 3 gợi ý Tự phối màu
  const sugBtn = e.target.closest('[data-suggest]');
  if (sugBtn) {
    const chosen = suggestions.find((s) => s.id === sugBtn.dataset.suggest);
    if (chosen) {
      activeSuggestionId = chosen.id;
      renderSuggestions();
      await applyAdj({ ...chosen.adj, rotation: adj.rotation, flipH: adj.flipH }, { save: true, keepSuggestion: true });
    }
    return;
  }

  // Áp Preset dựng sẵn
  const preBtn = e.target.closest('[data-preset]');
  if (preBtn) {
    if (!loaded) return showToast('Hãy mở một ảnh trước.');
    const preset = BUILT_IN_PRESETS.find((p) => p.id === preBtn.dataset.preset);
    if (preset) {
      await applyAdj({ ...preset.adj, rotation: adj.rotation, flipH: adj.flipH }, { save: true });
      showToast(`Đã áp công thức "${preset.name}".`);
    }
    return;
  }

  // Mở 1 bản nháp
  const openDraftBtn = e.target.closest('[data-open-draft]');
  if (openDraftBtn) {
    await openDraftById(openDraftBtn.dataset.openDraft);
    return;
  }

  // Xóa 1 bản nháp
  const delDraftBtn = e.target.closest('[data-del-draft]');
  if (delDraftBtn) {
    const id = delDraftBtn.dataset.delDraft;
    await deleteDraft(id).catch(() => {});
    if (currentDraftId === id) {
      currentDraftId = null;
      setSaveStatus('');
    }
    await refreshDraftsList();
    showToast('Đã xóa bản nháp.');
    return;
  }

  // Các hành động nút bấm theo data-act
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;

  if (act === 'rot') {
    if (!loaded) return;
    adj.rotation = (adj.rotation + 90) % 360;
    draw();
    scheduleAutoSave();
  } else if (act === 'flip') {
    if (!loaded) return;
    adj.flipH = !adj.flipH;
    draw();
    scheduleAutoSave();
  } else if (act === 'hsl-reset-band') {
    const base = activeHslBand * 3;
    adj.hsl[base] = adj.hsl[base + 1] = adj.hsl[base + 2] = 0;
    syncHslUi();
    draw();
    scheduleAutoSave();
  } else if (act === 'hsl-reset-all') {
    adj.hsl.fill(0);
    syncHslUi();
    draw();
    scheduleAutoSave();
  } else if (act === 'import-lut') {
    $('#lutFile').click();
  } else if (act === 'toggle-lut-manage') {
    lutManageMode = !lutManageMode;
    renderLutList();
  } else if (act === 'clear-luts') {
    if (!confirm('Xóa toàn bộ LUT khỏi kho lưu trữ?')) return;
    await clearAllLuts().catch(() => {});
    lutManageMode = false;
    if (adj.lutId) {
      adj.lutId = null;
      activeLutCache = null;
      setLut(null);
      draw();
      scheduleAutoSave();
    }
    await refreshLutList();
    showToast('Đã dọn sạch kho LUT.');
  } else if (act === 'auto-suggest') {
    await runAutoSuggest();
  } else if (act === 'auto-quick') {
    if (!loaded || !sampleImgData) return showToast('Hãy mở một ảnh trước.');
    const autoAdj = computeAutoAdjust(sampleImgData);
    await applyAdj({ ...autoAdj, rotation: adj.rotation, flipH: adj.flipH }, { save: true });
    showToast('Đã cân bằng ánh sáng nhanh.');
  } else if (act === 'ai-grade') {
    await runAiColorGrade();
  } else if (act === 'save-key') {
    const val = ($('#apiKeyInput')?.value || '').trim();
    if (!val) return showToast('Vui lòng nhập khóa API hợp lệ.');
    saveGeminiApiKey(val);
    syncKeyBadge();
    showToast('Đã lưu Gemini API Key.');
  } else if (act === 'clear-key') {
    clearGeminiApiKey();
    syncKeyBadge();
    showToast('Đã xóa Gemini API Key.');
  } else if (act === 'refresh-drafts') {
    await refreshDraftsList();
  }
});

// Mở ảnh & nhập LUT
const pickImageFile = () => engineOk && $('#file').click();
$('#btnOpen').onclick = emptyBtn.onclick = pickImageFile;
$('#file').onchange = async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  await flushAutoSaveMeta();
  await openImageBlob(f, { fileName: f.name, saveNewBlob: true });
};

$('#lutFile').onchange = async (e) => {
  const files = e.target.files ? [...e.target.files] : [];
  e.target.value = '';
  if (files.length) await handleLutImport(files);
};

btnResumeLast.onclick = () => {
  if (draftMetas[0]) openDraftById(draftMetas[0].id);
};

btnAutoTop.onclick = () => {
  showTab('auto');
  if (loaded) runAutoSuggest();
  else showToast('Hãy mở một ảnh trước khi tự phối màu.');
};

// Giữ xem gốc (nút hoặc chạm giữ trực tiếp lên khung ảnh)
const hold = (on) => {
  if (!loaded || showOrig === on) return;
  showOrig = on;
  btnHold.classList.toggle('on', on);
  draw();
};
for (const el of [btnHold, cv]) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    hold(true);
  });
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    el.addEventListener(t, () => hold(false));
  }
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

$('#btnReset').onclick = () => loaded && resetAllAdjustments();
$('#btnZoom').onclick = (e) => e.currentTarget.setAttribute('aria-pressed', app.classList.toggle('big'));

// Lưu ngay thông số khi người dùng rời tab / khóa màn hình
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && autoSaveTimer) flushAutoSaveMeta();
});
window.addEventListener('pagehide', () => {
  if (autoSaveTimer) flushAutoSaveMeta();
});

/* ==========================================================================
   10. KHỞI ĐỘNG ENGINE & NẠP KHO DỮ LIỆU BAN ĐẦU
   ========================================================================== */

try {
  initEngine(cv);
  engineOk = true;
  new ResizeObserver(() => {
    const r = stage.getBoundingClientRect();
    resizeViewport(r.width, r.height);
  }).observe(stage);
} catch (err) {
  emptyBtn.textContent = 'Thiết bị chưa hỗ trợ WebGL2';
  emptyBtn.disabled = true;
  console.error(err);
}

syncHslUi();
syncKeyBadge();

openDatabases()
  .then(() => Promise.all([refreshLutList(), refreshDraftsList()]))
  .catch((err) => {
    console.error(err);
    showToast('Trình duyệt đang hạn chế IndexedDB.', 3000);
  });
