const SERVER_URL = 'https://server-production-4a437456.up.railway.app';
const DEFAULT_MODE = 'cisco';
const DEFAULT_FONT_SIZE = 10;

let busy = false;
let lastAnswer = null;

async function getLastAnswer() {
  if (lastAnswer) return lastAnswer;
  try {
    const data = await chrome.storage.session.get('lastAnswer');
    return data.lastAnswer || null;
  } catch {
    return null;
  }
}

async function setLastAnswer(answer) {
  lastAnswer = answer;
  try {
    await chrome.storage.session.set({ lastAnswer: answer });
  } catch {}
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'copy-text') {
    const answerToCopy = await getLastAnswer();
    if (!answerToCopy) return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (text) => navigator.clipboard.writeText(text),
      args: [answerToCopy],
    });
    return;
  }

  if (command !== 'translate-text') return;
  if (busy) return;
  busy = true;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) { busy = false; return; }

  try {
    const [{ result: selection }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const sel = window.getSelection();
        const text = sel?.toString() || '';
        const hasOverlay = Boolean(document.getElementById('gt-inline-tip'));
        if (!text.trim() && hasOverlay) {
          document.getElementById('gt-inline-tip')?.remove();
          document.getElementById('gt-inline-style')?.remove();
          if (window.__gtTipEsc) {
            document.removeEventListener('keydown', window.__gtTipEsc, true);
            window.__gtTipEsc = null;
          }
          return { text: '', dismissed: true };
        }
        return { text, dismissed: false };
      },
    });

    if (selection?.dismissed) return;
    const text = selection?.text;
    if (!text?.trim()) return;

    const settings = await chrome.storage.sync.get([
      'overlayPosition',
      'overlayDuration',
      'mode',
      'fontSize',
    ]);
    const mode = settings.mode || DEFAULT_MODE;
    const fontSize = Number(settings.fontSize) || DEFAULT_FONT_SIZE;
    const result = await sendToServer(text.trim(), tab.url, tab.title, mode);

    if (result?.answer) {
      await setLastAnswer(result.answer);
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: injectAnswerUI,
        args: [
          result.answer,
          settings.overlayPosition || 'right',
          settings.overlayDuration ?? 1.5,
          result.mode || mode,
          fontSize,
        ],
      });
    }

  } catch (err) {
    console.error('Translator error:', err);
  } finally {
    busy = false;
  }
});

// Эта функция сериализуется и выполняется прямо на странице
function injectAnswerUI(answerText, position, durationSec, mode, fontSize) {
  const cleanup = () => {
    document.getElementById('gt-inline-tip')?.remove();
    document.getElementById('gt-inline-style')?.remove();
    if (window.__gtTipEsc) {
      document.removeEventListener('keydown', window.__gtTipEsc, true);
      window.__gtTipEsc = null;
    }
  };

  cleanup();

  const sizePx = Math.min(18, Math.max(6, Number(fontSize) || 10));

  const parseRgb = (str) => {
    const m = str && str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return null;
    const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
    return a === 0 ? null : [+m[1], +m[2], +m[3]];
  };
  const bgRgb =
    parseRgb(getComputedStyle(document.body).backgroundColor) ||
    parseRgb(getComputedStyle(document.documentElement).backgroundColor) ||
    [255, 255, 255];
  const luminance = (0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2]) / 255;
  const stealthColor = luminance < 0.5
    ? 'rgba(255, 255, 255, 0.21)'
    : 'rgba(0, 0, 0, 0.21)';

  if (mode === 'cisco') {
    const style = document.createElement('style');
    style.id = 'gt-inline-style';
    style.textContent = '#gt-inline-tip::-webkit-scrollbar{display:none;}';
    document.head.appendChild(style);

    const box = document.createElement('div');
    box.id = 'gt-inline-tip';
    box.dataset.mode = 'cisco';
    Object.assign(box.style, {
      position:       'fixed',
      bottom:         '6px',
      [position === 'left' ? 'left' : 'right']: '8px',
      zIndex:         '2147483647',
      color:          stealthColor,
      background:     'transparent',
      border:         'none',
      boxShadow:      'none',
      fontFamily:     'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize:       `${sizePx}px`,
      fontWeight:     '400',
      lineHeight:     '1.2',
      letterSpacing:  '-0.01em',
      whiteSpace:     'pre-wrap',
      wordBreak:      'break-word',
      maxWidth:       '260px',
      maxHeight:      '115px',
      overflowY:      'auto',
      scrollbarWidth: 'none',
      cursor:         'default',
      userSelect:     'none',
      padding:        '2px',
    });

    const trimmed = answerText.trim();
    const sections = trimmed.split(/\n(?=[A-Za-z0-9_-]{1,16}:\s*(?:\n|$))/);

    sections.forEach((section, idx) => {
      const part = document.createElement('div');
      part.textContent = section.trim();
      if (idx > 0) part.style.marginTop = '5px';
      part.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const lines = section.trim().split('\n');
        const cmds = /^[A-Za-z0-9_-]{1,16}:\s*$/.test(lines[0])
          ? lines.slice(1).join('\n')
          : section.trim();
        navigator.clipboard.writeText(cmds).catch(() => {});
      });
      box.appendChild(part);
    });

    box.addEventListener('click', cleanup);

    window.__gtTipEsc = (e) => {
      if (e.key === 'Escape') cleanup();
    };
    document.addEventListener('keydown', window.__gtTipEsc, true);

    document.body.appendChild(box);
    return;
  }

  // Режим "test" — такой же максимально незаметный текст в углу, без изменений страницы
  const box = document.createElement('div');
  box.id = 'gt-inline-tip';
  box.dataset.mode = 'test';
  Object.assign(box.style, {
    position:      'fixed',
    bottom:        '6px',
    [position === 'left' ? 'left' : 'right']: '8px',
    zIndex:        '2147483647',
    color:         stealthColor,
    background:    'transparent',
    border:        'none',
    boxShadow:     'none',
    fontFamily:    'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize:      `${sizePx}px`,
    fontWeight:    '400',
    lineHeight:    '1.25',
    letterSpacing: '-0.01em',
    cursor:        'default',
    userSelect:    'none',
    maxWidth:      '260px',
    padding:       '2px',
  });
  box.addEventListener('click', cleanup);

  window.__gtTipEsc = (e) => {
    if (e.key === 'Escape') cleanup();
  };
  document.addEventListener('keydown', window.__gtTipEsc, true);

  box.textContent = answerText.trim();
  document.body.appendChild(box);
  setTimeout(cleanup, durationSec * 1000);
}

async function sendToServer(text, sourceUrl, sourceTitle, mode) {
  const baseUrl = SERVER_URL.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);

  try {
    const res = await fetch(`${baseUrl}/ask`, {
      method:  'POST',
      signal:  controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ text, sourceUrl, sourceTitle, mode }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    return res.json();
  } finally {
    clearTimeout(timer);
  }
}
