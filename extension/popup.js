const secretToggle = document.getElementById('secretToggle');
const secretBar    = document.getElementById('secretBar');
const modeTest     = document.getElementById('modeTest');
const modeP        = document.getElementById('modeP');
const posLeft      = document.getElementById('posLeft');
const posRight     = document.getElementById('posRight');
const sizeDown     = document.getElementById('sizeDown');
const sizeUp       = document.getElementById('sizeUp');
const sizeVal      = document.getElementById('sizeVal');

const srcLang      = document.getElementById('srcLang');
const tgtLang      = document.getElementById('tgtLang');
const swapLang     = document.getElementById('swapLang');
const srcText      = document.getElementById('srcText');
const clearBtn     = document.getElementById('clearBtn');
const translateBtn = document.getElementById('translateBtn');
const outputBox    = document.getElementById('outputBox');

const DEFAULT_MODE = 'test';
const VALID_MODES  = new Set(['test', 'p']);
const DEFAULT_POS  = 'right';
const DEFAULT_SIZE = 10;
const MIN_SIZE     = 6;
const MAX_SIZE     = 18;

let currentSize = DEFAULT_SIZE;
let currentPos  = DEFAULT_POS;

chrome.storage.sync.get(
  ['overlayPosition', 'mode', 'fontSize', 'srcLang', 'tgtLang'],
  (data) => {
    setActiveMode(VALID_MODES.has(data.mode) ? data.mode : DEFAULT_MODE);
    setActivePos(data.overlayPosition || DEFAULT_POS);
    setFontSize(Number(data.fontSize) || DEFAULT_SIZE, false);
    if (data.srcLang) srcLang.value = data.srcLang;
    if (data.tgtLang) tgtLang.value = data.tgtLang;
  }
);

// Скрытая панель открывается кликом по иконке G/文 в шапке
secretToggle.addEventListener('click', () => {
  secretBar.classList.toggle('open');
});

function setActiveMode(mode) {
  modeTest.classList.toggle('active', mode === 'test');
  modeP.classList.toggle('active', mode === 'p');
}

function setActivePos(pos) {
  currentPos = pos;
  posLeft.classList.toggle('active', pos === 'left');
  posRight.classList.toggle('active', pos === 'right');
}

function setFontSize(size, save = true) {
  currentSize = Math.min(MAX_SIZE, Math.max(MIN_SIZE, size));
  sizeVal.textContent = String(currentSize);
  if (save) {
    chrome.storage.sync.set({ fontSize: currentSize });
    updateLiveOverlay({ fontSize: currentSize });
  }
}

async function updateLiveOverlay(changes) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: ({ fontSize, position }) => {
        const els = [
          document.getElementById('gt-inline-tip'),
          document.getElementById('gt-inline-box'),
        ].filter(Boolean);
        for (const box of els) {
          if (fontSize) {
            box.style.fontSize = `${fontSize}px`;
          }
          if (position) {
            box.style.left = position === 'left' ? '8px' : 'auto';
            box.style.right = position === 'right' ? '8px' : 'auto';
          }
        }
      },
      args: [changes],
    });
  } catch {}
}

modeTest.addEventListener('click', () => {
  setActiveMode('test');
  chrome.storage.sync.set({ mode: 'test' });
});

modeP.addEventListener('click', () => {
  setActiveMode('p');
  chrome.storage.sync.set({ mode: 'p' });
});

posLeft.addEventListener('click', () => {
  setActivePos('left');
  chrome.storage.sync.set({ overlayPosition: 'left' });
  updateLiveOverlay({ position: 'left' });
});

posRight.addEventListener('click', () => {
  setActivePos('right');
  chrome.storage.sync.set({ overlayPosition: 'right' });
  updateLiveOverlay({ position: 'right' });
});

sizeDown.addEventListener('click', () => setFontSize(currentSize - 1, true));
sizeUp.addEventListener('click', () => setFontSize(currentSize + 1, true));

// Реальный Google переводчик
srcLang.addEventListener('change', () => {
  chrome.storage.sync.set({ srcLang: srcLang.value });
  if (srcText.value.trim()) runTranslate();
});

tgtLang.addEventListener('change', () => {
  chrome.storage.sync.set({ tgtLang: tgtLang.value });
  if (srcText.value.trim()) runTranslate();
});

swapLang.addEventListener('click', () => {
  if (srcLang.value === 'auto') return;
  const prevSrc = srcLang.value;
  srcLang.value = tgtLang.value;
  tgtLang.value = prevSrc;
  chrome.storage.sync.set({ srcLang: srcLang.value, tgtLang: tgtLang.value });
  if (outputBox.classList.contains('visible') && !outputBox.classList.contains('error')) {
    srcText.value = outputBox.textContent;
  }
  if (srcText.value.trim()) runTranslate();
});

clearBtn.addEventListener('click', () => {
  srcText.value = '';
  outputBox.textContent = '';
  outputBox.classList.remove('visible', 'error');
  srcText.focus();
});

async function runTranslate() {
  const q = srcText.value.trim();
  if (!q) {
    outputBox.classList.remove('visible', 'error');
    return;
  }

  translateBtn.disabled = true;
  outputBox.classList.remove('error');
  outputBox.textContent = '...';
  outputBox.classList.add('visible');

  try {
    const url =
      'https://translate.googleapis.com/translate_a/single' +
      `?client=gtx&sl=${encodeURIComponent(srcLang.value)}` +
      `&tl=${encodeURIComponent(tgtLang.value)}&dt=t&q=${encodeURIComponent(q)}`;

    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const translated = Array.isArray(data?.[0])
      ? data[0].map((part) => part?.[0] || '').join('')
      : '';

    outputBox.textContent = translated || 'No translation';
  } catch {
    outputBox.textContent = 'Translation unavailable';
    outputBox.classList.add('error');
  } finally {
    translateBtn.disabled = false;
  }
}

translateBtn.addEventListener('click', runTranslate);

let debounceTimer = null;
srcText.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  if (!srcText.value.trim()) {
    outputBox.classList.remove('visible', 'error');
    return;
  }
  debounceTimer = setTimeout(runTranslate, 450);
});

srcText.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(debounceTimer);
    runTranslate();
  }
});
