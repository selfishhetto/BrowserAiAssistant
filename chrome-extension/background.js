const SERVER_URL = 'https://server-production-4a437456.up.railway.app';
const DEFAULT_MODE = 'test';
const VALID_MODES = new Set(['test', 'p']);
const DEFAULT_FONT_SIZE = 10;
const MAX_CHAT_HISTORY = 20;

let busy = false;
let chatBusy = false;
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

async function getChatHistory() {
  try {
    const data = await chrome.storage.session.get('chatHistory');
    return Array.isArray(data.chatHistory) ? data.chatHistory : [];
  } catch {
    return [];
  }
}

async function setChatHistory(history) {
  const trimmed = Array.isArray(history) ? history.slice(-MAX_CHAT_HISTORY) : [];
  try {
    await chrome.storage.session.set({ chatHistory: trimmed });
  } catch {}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'GT_CHAT_CLEAR') {
    setChatHistory([]).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg?.type === 'GT_CHAT_SEND') {
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!text) {
      sendResponse({ ok: false, error: 'Empty' });
      return false;
    }
    if (chatBusy) {
      sendResponse({ ok: false, error: 'Busy' });
      return false;
    }

    chatBusy = true;
    (async () => {
      try {
        const history = await getChatHistory();
        const nextHistory = [...history, { role: 'user', content: text }].slice(-MAX_CHAT_HISTORY);

        const result = await sendToServer({
          text,
          messages: nextHistory,
          sourceUrl: sender.tab?.url || '',
          sourceTitle: sender.tab?.title || '',
          mode: 'chat',
        });

        const answer = result?.answer?.trim();
        if (!answer) throw new Error('Empty response');

        await setChatHistory([...nextHistory, { role: 'assistant', content: answer }]);
        await setLastAnswer(answer);
        sendResponse({ ok: true, answer });
      } catch (err) {
        console.error('Translator chat error:', err);
        sendResponse({ ok: false, error: err.message || 'Error' });
      } finally {
        chatBusy = false;
      }
    })();

    return true;
  }

  return false;
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'inline-translate') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    try {
      const settings = await chrome.storage.sync.get(['overlayPosition', 'fontSize']);
      const position = settings.overlayPosition || 'right';
      const fontSize = Number(settings.fontSize) || DEFAULT_FONT_SIZE;
      const [history, fallbackLastAnswer] = await Promise.all([
        getChatHistory(),
        getLastAnswer(),
      ]);
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: toggleChatUI,
        args: [position, fontSize, history, fallbackLastAnswer],
      });
    } catch (err) {
      console.error('Translator panel error:', err);
    }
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
          if (typeof window.__gtTipCleanup === 'function') {
            window.__gtTipCleanup();
          } else {
            document.getElementById('gt-inline-tip')?.remove();
            document.getElementById('gt-inline-style')?.remove();
            if (window.__gtTipEsc) {
              document.removeEventListener('keydown', window.__gtTipEsc, true);
              window.__gtTipEsc = null;
            }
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
      'mode',
      'fontSize',
    ]);
    const mode = VALID_MODES.has(settings.mode) ? settings.mode : DEFAULT_MODE;
    const fontSize = Number(settings.fontSize) || DEFAULT_FONT_SIZE;
    const result = await sendToServer({
      text: text.trim(),
      sourceUrl: tab.url,
      sourceTitle: tab.title,
      mode,
    });

    const cleanAnswer = result?.answer?.trim();
    if (cleanAnswer) {
      await setLastAnswer(cleanAnswer);
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: injectAnswerUI,
        args: [
          cleanAnswer,
          settings.overlayPosition || 'right',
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

// Прозрачный чат в углу страницы (открывается и закрывается по Alt+X)
function toggleChatUI(position, fontSize, initialHistory, fallbackLastAnswer) {
  const closeChat = () => {
    document.getElementById('gt-inline-box')?.remove();
    document.getElementById('gt-inline-box-style')?.remove();
    if (window.__gtBoxEsc) {
      document.removeEventListener('keydown', window.__gtBoxEsc, true);
      window.__gtBoxEsc = null;
    }
    if (window.__gtBoxMouseDown) {
      window.removeEventListener('mousedown', window.__gtBoxMouseDown, true);
      window.__gtBoxMouseDown = null;
    }
    if (window.__gtBoxCtx) {
      window.removeEventListener('contextmenu', window.__gtBoxCtx, true);
      window.__gtBoxCtx = null;
    }
    if (window.__gtBoxSelectStart) {
      window.removeEventListener('selectstart', window.__gtBoxSelectStart, true);
      window.__gtBoxSelectStart = null;
    }
    window.__gtBoxCleanup = null;
  };

  if (document.getElementById('gt-inline-box')) {
    if (typeof window.__gtBoxCleanup === 'function') {
      window.__gtBoxCleanup();
    } else {
      closeChat();
    }
    return;
  }

  // Закрываем одиночный оверлей, чтобы не наслаивались
  if (typeof window.__gtTipCleanup === 'function') {
    window.__gtTipCleanup();
  } else {
    document.getElementById('gt-inline-tip')?.remove();
    document.getElementById('gt-inline-style')?.remove();
    if (window.__gtTipEsc) {
      document.removeEventListener('keydown', window.__gtTipEsc, true);
      window.__gtTipEsc = null;
    }
  }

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
  const isDark = luminance < 0.5;
  const stealthColor = isDark ? 'rgba(255, 255, 255, 0.21)' : 'rgba(0, 0, 0, 0.21)';
  const copiedColor = isDark ? 'rgba(255, 255, 255, 0.45)' : 'rgba(0, 0, 0, 0.45)';
  const userColor = isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.15)';
  const lineColor = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)';
  const selBg = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.12)';

  const getSelectedTextInside = (container) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
    const parts = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (
        container.contains(range.startContainer) &&
        container.contains(range.endContainer)
      ) {
        const text = range.toString();
        if (text) parts.push(text);
      }
    }
    const combined = parts.join('\n');
    return combined.trim() ? combined : '';
  };

  const copyFallback = (text) => {
    const active = document.activeElement;
    const selection = window.getSelection();
    const savedRanges = [];
    if (selection && selection.rangeCount > 0) {
      for (let i = 0; i < selection.rangeCount; i++) {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      }
    }

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    Object.assign(ta.style, {
      position: 'fixed',
      top: '-9999px',
      left: '-9999px',
      width: '1px',
      height: '1px',
      opacity: '0',
      pointerEvents: 'none',
      userSelect: 'text',
      webkitUserSelect: 'text',
    });
    ta.addEventListener('copy', (ev) => ev.stopPropagation());
    document.body.appendChild(ta);

    let ok = false;
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    } finally {
      ta.remove();
      if (selection) {
        selection.removeAllRanges();
        for (const r of savedRanges) {
          try { selection.addRange(r); } catch {}
        }
      }
      if (active && typeof active.focus === 'function' && document.contains(active)) {
        try { active.focus({ preventScroll: true }); } catch {}
      }
    }
    return ok;
  };

  const copyText = async (text) => {
    if (!text) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    return copyFallback(text);
  };

  const flashCopied = (el, baseColor) => {
    if (!el) return;
    el.style.transition = 'color 0.08s ease';
    el.style.color = copiedColor;
    clearTimeout(el.__gtFlashTimer);
    el.__gtFlashTimer = setTimeout(() => {
      el.style.transition = 'color 0.25s ease';
      el.style.color = baseColor;
    }, 180);
  };

  const style = document.createElement('style');
  style.id = 'gt-inline-box-style';
  style.textContent = [
    '#gt-inline-box ::-webkit-scrollbar{display:none;}',
    `#gt-inline-box textarea::placeholder{color:${userColor};}`,
    `#gt-inline-box ::selection{background:${selBg};color:inherit;}`,
  ].join('');
  document.head.appendChild(style);

  const box = document.createElement('div');
  box.id = 'gt-inline-box';
  Object.assign(box.style, {
    position:      'fixed',
    bottom:        '6px',
    [position === 'left' ? 'left' : 'right']: '8px',
    zIndex:        '2147483647',
    width:         '260px',
    maxWidth:      '260px',
    color:         stealthColor,
    background:    'transparent',
    border:        'none',
    boxShadow:     'none',
    fontFamily:    'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize:      `${sizePx}px`,
    fontWeight:    '400',
    lineHeight:    '1.25',
    letterSpacing: '-0.01em',
    display:       'flex',
    flexDirection: 'column',
    gap:           '3px',
    padding:       '2px',
  });

  const log = document.createElement('div');
  Object.assign(log.style, {
    maxHeight:        '150px',
    overflowY:        'auto',
    scrollbarWidth:   'none',
    whiteSpace:       'pre-wrap',
    wordBreak:        'break-word',
    userSelect:       'text',
    webkitUserSelect: 'text',
    cursor:           'default',
    display:          'flex',
    flexDirection:    'column',
    gap:              '4px',
  });

  const appendMsg = (role, text, isPlaceholder = false) => {
    const item = document.createElement('div');
    item.textContent = role === 'user' ? `> ${text}` : text;
    if (role === 'user') {
      item.style.color = userColor;
    } else if (!isPlaceholder && text) {
      item.dataset.answer = text;
    }
    log.appendChild(item);
    log.scrollTop = log.scrollHeight;
    return item;
  };

  if (Array.isArray(initialHistory)) {
    for (const m of initialHistory) {
      if (m && (m.role === 'user' || m.role === 'assistant') && m.content) {
        appendMsg(m.role, m.content);
      }
    }
  }

  const inputWrap = document.createElement('div');
  Object.assign(inputWrap.style, {
    display:    'flex',
    alignItems: 'flex-start',
    gap:        '3px',
    borderTop:  `1px solid ${lineColor}`,
    paddingTop: '2px',
  });

  const promptEl = document.createElement('span');
  promptEl.textContent = '>';
  Object.assign(promptEl.style, {
    userSelect: 'none',
    flexShrink: '0',
    color:      userColor,
  });

  const input = document.createElement('textarea');
  input.rows = 1;
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.placeholder = '...';
  Object.assign(input.style, {
    flex:           '1',
    width:          '100%',
    minHeight:      '14px',
    maxHeight:      '54px',
    background:     'transparent',
    border:         'none',
    outline:        'none',
    boxShadow:      'none',
    color:          'inherit',
    caretColor:     stealthColor,
    font:           'inherit',
    lineHeight:     'inherit',
    letterSpacing:  'inherit',
    resize:         'none',
    overflowY:      'auto',
    scrollbarWidth: 'none',
    padding:        '0',
    margin:         '0',
  });

  let pending = false;

  const resizeInput = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(54, Math.max(14, input.scrollHeight))}px`;
  };

  input.addEventListener('input', resizeInput);

  const stopBubble = (e) => e.stopPropagation();
  input.addEventListener('keyup', stopBubble);
  input.addEventListener('keypress', stopBubble);

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeChat();
      return;
    }

    e.stopPropagation();

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (pending) return;

      const text = input.value.trim();
      if (!text) return;

      input.value = '';
      resizeInput();

      if (text === '/clear' || text === '/c') {
        log.textContent = '';
        chrome.runtime.sendMessage({ type: 'GT_CHAT_CLEAR' });
        return;
      }

      pending = true;
      appendMsg('user', text);
      const replyEl = appendMsg('assistant', '...', true);

      chrome.runtime.sendMessage({ type: 'GT_CHAT_SEND', text }, (res) => {
        pending = false;
        if (chrome.runtime.lastError || !res?.ok) {
          replyEl.textContent = res?.error || 'err';
          delete replyEl.dataset.answer;
        } else {
          const clean = String(res.answer || '').trim();
          replyEl.textContent = clean;
          if (clean) replyEl.dataset.answer = clean;
        }
        log.scrollTop = log.scrollHeight;
        if (document.body.contains(input)) input.focus();
      });
    }
  });

  const resolveCopyTarget = (target) => {
    const selected = getSelectedTextInside(log);
    if (selected) {
      const directSel = target instanceof Element
        ? target.closest('[data-answer]')
        : target?.parentElement?.closest('[data-answer]');
      return {
        text: selected,
        el: (directSel && log.contains(directSel)) ? directSel : log,
        baseColor: '',
      };
    }
    const direct = target instanceof Element
      ? target.closest('[data-answer]')
      : target?.parentElement?.closest('[data-answer]');
    if (direct && log.contains(direct) && direct.dataset.answer) {
      return { text: direct.dataset.answer, el: direct, baseColor: '' };
    }
    const answers = log.querySelectorAll('[data-answer]');
    const lastEl = answers[answers.length - 1];
    if (lastEl && lastEl.dataset.answer) {
      return { text: lastEl.dataset.answer, el: lastEl, baseColor: '' };
    }
    const fallback = typeof fallbackLastAnswer === 'string' ? fallbackLastAnswer.trim() : '';
    if (fallback) {
      return { text: fallback, el: box, baseColor: stealthColor };
    }
    return null;
  };

  let copiedOnMouseDown = false;
  const triggerCopy = (target) => {
    const info = resolveCopyTarget(target);
    if (!info) return;
    copyText(info.text).then((ok) => {
      if (ok) flashCopied(info.el, info.baseColor);
    });
  };

  window.__gtBoxMouseDown = (e) => {
    if (e.button !== 2) return;
    if (!(e.target instanceof Node) || !box.contains(e.target) || inputWrap.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    copiedOnMouseDown = true;
    triggerCopy(e.target);
  };
  window.addEventListener('mousedown', window.__gtBoxMouseDown, true);

  window.__gtBoxCtx = (e) => {
    if (!(e.target instanceof Node) || !box.contains(e.target) || inputWrap.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (copiedOnMouseDown) {
      copiedOnMouseDown = false;
      return;
    }
    triggerCopy(e.target);
  };
  window.addEventListener('contextmenu', window.__gtBoxCtx, true);

  window.__gtBoxSelectStart = (e) => {
    if (e.target instanceof Node && box.contains(e.target)) {
      e.stopImmediatePropagation();
    }
  };
  window.addEventListener('selectstart', window.__gtBoxSelectStart, true);

  inputWrap.appendChild(promptEl);
  inputWrap.appendChild(input);
  box.appendChild(log);
  box.appendChild(inputWrap);

  window.__gtBoxEsc = (e) => {
    if (e.key === 'Escape') closeChat();
  };
  document.addEventListener('keydown', window.__gtBoxEsc, true);
  window.__gtBoxCleanup = closeChat;

  document.body.appendChild(box);
  log.scrollTop = log.scrollHeight;
  input.focus();
}

// Эта функция сериализуется и выполняется прямо на странице
function injectAnswerUI(answerText, position, mode, fontSize) {
  let clickCloseTimer = null;
  const cleanup = () => {
    clearTimeout(clickCloseTimer);
    document.getElementById('gt-inline-tip')?.remove();
    document.getElementById('gt-inline-style')?.remove();
    if (window.__gtTipEsc) {
      document.removeEventListener('keydown', window.__gtTipEsc, true);
      window.__gtTipEsc = null;
    }
    if (window.__gtTipMouseDown) {
      window.removeEventListener('mousedown', window.__gtTipMouseDown, true);
      window.__gtTipMouseDown = null;
    }
    if (window.__gtTipCtx) {
      window.removeEventListener('contextmenu', window.__gtTipCtx, true);
      window.__gtTipCtx = null;
    }
    if (window.__gtTipSelectStart) {
      window.removeEventListener('selectstart', window.__gtTipSelectStart, true);
      window.__gtTipSelectStart = null;
    }
    window.__gtTipCleanup = null;
  };

  if (typeof window.__gtTipCleanup === 'function') {
    window.__gtTipCleanup();
  } else {
    cleanup();
  }

  // Закрываем чат, чтобы не перекрывался с ответом
  if (typeof window.__gtBoxCleanup === 'function') {
    window.__gtBoxCleanup();
  } else {
    document.getElementById('gt-inline-box')?.remove();
    document.getElementById('gt-inline-box-style')?.remove();
    if (window.__gtBoxEsc) {
      document.removeEventListener('keydown', window.__gtBoxEsc, true);
      window.__gtBoxEsc = null;
    }
  }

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
  const isDark = luminance < 0.5;
  const stealthColor = isDark
    ? 'rgba(255, 255, 255, 0.21)'
    : 'rgba(0, 0, 0, 0.21)';
  const copiedColor = isDark
    ? 'rgba(255, 255, 255, 0.45)'
    : 'rgba(0, 0, 0, 0.45)';
  const selBg = isDark
    ? 'rgba(255, 255, 255, 0.14)'
    : 'rgba(0, 0, 0, 0.12)';

  const getSelectedTextInside = (container) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
    const parts = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (
        container.contains(range.startContainer) &&
        container.contains(range.endContainer)
      ) {
        const text = range.toString();
        if (text) parts.push(text);
      }
    }
    const combined = parts.join('\n');
    return combined.trim() ? combined : '';
  };

  const copyFallback = (text) => {
    const active = document.activeElement;
    const selection = window.getSelection();
    const savedRanges = [];
    if (selection && selection.rangeCount > 0) {
      for (let i = 0; i < selection.rangeCount; i++) {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      }
    }

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    Object.assign(ta.style, {
      position: 'fixed',
      top: '-9999px',
      left: '-9999px',
      width: '1px',
      height: '1px',
      opacity: '0',
      pointerEvents: 'none',
      userSelect: 'text',
      webkitUserSelect: 'text',
    });
    ta.addEventListener('copy', (ev) => ev.stopPropagation());
    document.body.appendChild(ta);

    let ok = false;
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    } finally {
      ta.remove();
      if (selection) {
        selection.removeAllRanges();
        for (const r of savedRanges) {
          try { selection.addRange(r); } catch {}
        }
      }
      if (active && typeof active.focus === 'function' && document.contains(active)) {
        try { active.focus({ preventScroll: true }); } catch {}
      }
    }
    return ok;
  };

  const copyText = async (text) => {
    if (!text) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    return copyFallback(text);
  };

  const flashCopied = () => {
    box.style.transition = 'color 0.08s ease';
    box.style.color = copiedColor;
    clearTimeout(box.__gtFlashTimer);
    box.__gtFlashTimer = setTimeout(() => {
      box.style.transition = 'color 0.25s ease';
      box.style.color = stealthColor;
    }, 180);
  };

  const style = document.createElement('style');
  style.id = 'gt-inline-style';
  style.textContent = [
    '#gt-inline-tip::-webkit-scrollbar{display:none;}',
    `#gt-inline-tip::selection,#gt-inline-tip *::selection{background:${selBg};color:inherit;}`,
  ].join('');
  document.head.appendChild(style);

  const box = document.createElement('div');
  box.id = 'gt-inline-tip';
  box.dataset.mode = mode === 'p' ? 'p' : 'test';
  Object.assign(box.style, {
    position:         'fixed',
    bottom:           '6px',
    [position === 'left' ? 'left' : 'right']: '8px',
    zIndex:           '2147483647',
    color:            stealthColor,
    background:       'transparent',
    border:           'none',
    boxShadow:        'none',
    fontFamily:       'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize:         `${sizePx}px`,
    fontWeight:       '400',
    lineHeight:       '1.2',
    letterSpacing:    '-0.01em',
    whiteSpace:       'pre-wrap',
    wordBreak:        'break-word',
    maxWidth:         '260px',
    maxHeight:        '115px',
    overflowY:        'auto',
    scrollbarWidth:   'none',
    cursor:           'default',
    userSelect:       'text',
    webkitUserSelect: 'text',
    padding:          '2px',
  });

  const trimmed = answerText.trim();
  box.textContent = trimmed;

  let copiedOnMouseDown = false;
  const triggerCopy = () => {
    const selected = getSelectedTextInside(box);
    const textToCopy = selected || trimmed;
    copyText(textToCopy).then((ok) => {
      if (ok) flashCopied();
    });
  };

  window.__gtTipMouseDown = (e) => {
    if (e.button !== 2) return;
    if (!(e.target instanceof Node) || !box.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    copiedOnMouseDown = true;
    triggerCopy();
  };
  window.addEventListener('mousedown', window.__gtTipMouseDown, true);

  window.__gtTipCtx = (e) => {
    if (!(e.target instanceof Node) || !box.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (copiedOnMouseDown) {
      copiedOnMouseDown = false;
      return;
    }
    triggerCopy();
  };
  window.addEventListener('contextmenu', window.__gtTipCtx, true);

  window.__gtTipSelectStart = (e) => {
    if (e.target instanceof Node && box.contains(e.target)) {
      e.stopImmediatePropagation();
    }
  };
  window.addEventListener('selectstart', window.__gtTipSelectStart, true);

  let downX = 0;
  let downY = 0;
  let hadSelOnDown = false;

  box.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    clearTimeout(clickCloseTimer);
    downX = e.clientX;
    downY = e.clientY;
    hadSelOnDown = Boolean(getSelectedTextInside(box));
  });

  box.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    const moved = Math.hypot(e.clientX - downX, e.clientY - downY) > 4;
    if (moved || hadSelOnDown || e.detail > 1 || getSelectedTextInside(box)) {
      clearTimeout(clickCloseTimer);
      return;
    }
    clearTimeout(clickCloseTimer);
    clickCloseTimer = setTimeout(() => {
      if (!getSelectedTextInside(box)) cleanup();
    }, 220);
  });

  window.__gtTipEsc = (e) => {
    if (e.key === 'Escape') cleanup();
  };
  document.addEventListener('keydown', window.__gtTipEsc, true);
  window.__gtTipCleanup = cleanup;

  document.body.appendChild(box);
}

async function sendToServer({ text, messages, sourceUrl, sourceTitle, mode }) {
  const baseUrl = SERVER_URL.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);

  try {
    const res = await fetch(`${baseUrl}/ask`, {
      method:  'POST',
      signal:  controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ text, messages, sourceUrl, sourceTitle, mode }),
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
