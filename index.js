/**
 * index.js — 小说阅读器 · 一键续写 (v0.2.0)
 * SillyTavern UI 扩展（TauriTavern 兼容）
 *
 * 核心循环：📖 打开抽屉 → 选 TXT → 章节目录 → 阅读 → 点正文某处 → 读取上文
 *           → 点“从这里续写” → 在当前聊天上下文中静默生成（沿用当前预设/模型）
 *           → 结果直接出现在阅读器里，可继续往下写。
 *
 * 生成优先级：
 *  1) getContext().generateQuietPrompt({ quietPrompt }) —— 官方安静生成接口，不写聊天消息；
 *  2) 斜杠命令 /gen 的返回值；
 *  3) 兜底：沿用 v0.1 的做法，发进当前聊天并触发聊天生成（会提示用户）。
 */
import {
  DEFAULT_CONTEXT_CHARS,
  DEFAULT_PATTERN,
  DEFAULT_TEMPLATE,
  splitChapters,
  chunkText,
  decodeText,
  expandTemplate,
  buildContext,
  buildRetrievalIndex,
  retrieveChunks,
  formatRetrievalChunks,
} from './reader-core.mjs';

const EXT_ID = 'tavern-novel-reader';
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const CHUNK_SIZE = 30000;
const SETTINGS_KEY = EXT_ID;

const state = {
  fileName: '',
  rawText: '',
  chapters: [],
  retrievalIndex: [],
  chapterIndex: -1,
  renderedChunks: 0,
  anchorContext: '',
  anchorMeta: null,
  anchorRetrieval: [],
  anchorMarker: null,
  aiText: '',
  pendingInstruction: '',
  lastInstruction: '',
  aiBlock: null,
  generating: false,
  progressStartedAt: 0,
  progressTimer: 0,
  progressEl: null,
  progressTextEl: null,
  chatWatchCleanup: null,
  view: 'empty',
  launcher: null,
  overlay: null,
  toastEl: null,
  toastTimer: 0,
  emptyEl: null,
  tocEl: null,
  readerEl: null,
  readerTextEl: null,
  moreEl: null,
  settingsEl: null,
  bottomEl: null,
  continueBtn: null,
  bodyEl: null,
};

const settings = {
  template: DEFAULT_TEMPLATE,
  pattern: DEFAULT_PATTERN,
  contextChars: DEFAULT_CONTEXT_CHARS,
  retrievalEnabled: true,
  retrievalTopK: 6,
  generationMode: 'chat',
  launcherPos: null,
};
const disposers = [];

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function ctxSafe() {
  try {
    return window.SillyTavern?.getContext?.() ?? null;
  } catch {
    return null;
  }
}

function getSettingsHost() {
  const ctx = ctxSafe();
  return ctx?.extensionSettings ? ctx : null;
}

function debounce(fn, delay) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function setNativeValue(el, value) {
  try {
    const proto =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  } catch {
    el.value = value;
  }
}

function toast(message, type = 'info') {
  let el = state.toastEl;
  if (!el) {
    el = document.createElement('div');
    el.id = 'tnr-toast';
    el.className = 'tnr-toast';
    document.body.appendChild(el);
    state.toastEl = el;
  }
  el.textContent = message;
  el.dataset.type = type;
  el.classList.add('tnr-visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => el.classList.remove('tnr-visible'), 2800);
}

function q(id) {
  return state.overlay ? state.overlay.querySelector(`#${id}`) : null;
}

/* ------------------------------------------------------------------ */
/* 设置持久化                                                          */
/* ------------------------------------------------------------------ */

function loadSettings() {
  const host = getSettingsHost();
  try {
    if (host) {
      const saved = host.extensionSettings?.[SETTINGS_KEY];
      if (saved && typeof saved === 'object') {
        if (typeof saved.template === 'string') settings.template = saved.template;
        if (typeof saved.pattern === 'string') settings.pattern = saved.pattern;
        if (Number.isFinite(saved.contextChars) && saved.contextChars > 0) {
          settings.contextChars = Math.round(saved.contextChars);
        }
        if (saved.generationMode === 'chat' || saved.generationMode === 'quiet') {
          settings.generationMode = saved.generationMode;
        }
        if (typeof saved.retrievalEnabled === 'boolean') settings.retrievalEnabled = saved.retrievalEnabled;
        if (Number.isFinite(saved.retrievalTopK) && saved.retrievalTopK >= 0) {
          settings.retrievalTopK = Math.min(20, Math.round(saved.retrievalTopK));
        }
        if (saved.launcherPos && Number.isFinite(saved.launcherPos.x) && Number.isFinite(saved.launcherPos.y)) {
          settings.launcherPos = { x: saved.launcherPos.x, y: saved.launcherPos.y };
        }
      }
      return;
    }
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed.template === 'string') settings.template = parsed.template;
      if (typeof parsed.pattern === 'string') settings.pattern = parsed.pattern;
      if (Number.isFinite(parsed.contextChars) && parsed.contextChars > 0) {
        settings.contextChars = Math.round(parsed.contextChars);
      }
      if (parsed.generationMode === 'chat' || parsed.generationMode === 'quiet') {
        settings.generationMode = parsed.generationMode;
      }
      if (typeof parsed.retrievalEnabled === 'boolean') settings.retrievalEnabled = parsed.retrievalEnabled;
      if (Number.isFinite(parsed.retrievalTopK) && parsed.retrievalTopK >= 0) {
        settings.retrievalTopK = Math.min(20, Math.round(parsed.retrievalTopK));
      }
      if (parsed.launcherPos && Number.isFinite(parsed.launcherPos.x) && Number.isFinite(parsed.launcherPos.y)) {
        settings.launcherPos = { x: parsed.launcherPos.x, y: parsed.launcherPos.y };
      }
    }
  } catch {
    /* 设置损坏时保持默认值 */
  }
}

function saveSettings() {
  const host = getSettingsHost();
  const payload = {
    template: settings.template,
    pattern: settings.pattern,
    contextChars: settings.contextChars,
    generationMode: settings.generationMode,
    retrievalEnabled: settings.retrievalEnabled,
    retrievalTopK: settings.retrievalTopK,
    ...(settings.launcherPos ? { launcherPos: settings.launcherPos } : {}),
  };
  try {
    if (host) {
      const prev = host.extensionSettings?.[SETTINGS_KEY];
      host.extensionSettings[SETTINGS_KEY] = {
        ...(prev && typeof prev === 'object' ? prev : {}),
        ...payload,
      };
      host.saveSettingsDebounced?.();
      return true;
    }
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 续写生成                                                            */
/* ------------------------------------------------------------------ */

function findSlashExecutor() {
  const ctx = ctxSafe();
  const candidates = [
    ctx?.executeSlashCommandsWithOptions,
    ctx?.executeSlashCommands,
    window.executeSlashCommandsWithOptions,
    window.executeSlashCommands,
  ];
  return candidates.find((fn) => typeof fn === 'function') ?? null;
}

/**
 * 在阅读器内生成续写。
 * @returns {Promise<{mode: 'quiet'|'gen'|'chat', text: string}>}
 */
async function generateContinuation(prompt) {
  const ctx = ctxSafe();
  const errors = [];

  if (typeof ctx?.generateQuietPrompt === 'function') {
    try {
      const out = await ctx.generateQuietPrompt({ quietPrompt: prompt });
      const text = String(out ?? '').trim();
      if (text) return { mode: 'quiet', text };
      errors.push('安静生成返回空文本');
    } catch (error) {
      errors.push(`安静生成失败：${error?.message ?? error}`);
    }
  } else {
    errors.push('宿主没有 generateQuietPrompt 接口');
  }

  if (typeof ctx?.generateRaw === 'function') {
    try {
      const out = await ctx.generateRaw({ prompt });
      const text = String(out ?? '').trim();
      if (text) return { mode: 'raw', text };
      errors.push('generateRaw 返回空文本');
    } catch (error) {
      errors.push(`generateRaw 失败：${error?.message ?? error}`);
    }
  } else {
    errors.push('宿主没有 generateRaw 接口');
  }

  const exec = findSlashExecutor();
  if (exec) {
    try {
      const oneLine = prompt.replace(/\s*\n\s*/g, ' ');
      const out = await exec(`/gen ${oneLine}`);
      const text = String(out ?? '').trim();
      if (text) return { mode: 'gen', text };
      errors.push('/gen 返回空文本');
    } catch (error) {
      errors.push(`/gen 失败：${error?.message ?? error}`);
    }
  } else {
    errors.push('没有可用的斜杠命令执行器');
  }

  return { mode: 'chat', text: '', reason: errors.join('；') };
}

/** 兜底：把内容发进当前聊天并触发生成（v0.1 行为） */
function sendToChat(message) {
  const ta = document.querySelector('#send_textarea');
  const sendBtn = document.querySelector('#send_but');
  if (ta && sendBtn) {
    setNativeValue(ta, message);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    sendBtn.click();
    return 'auto';
  }
  if (ta) {
    setNativeValue(ta, message);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    return 'manual';
  }
  return 'none';
}

/* ------------------------------------------------------------------ */
/* 阅读器交互                                                          */
/* ------------------------------------------------------------------ */

function caretPoint(event) {
  try {
    if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(event.clientX, event.clientY);
      if (range) return { node: range.startContainer, offset: range.startOffset };
    }
    if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(event.clientX, event.clientY);
      if (position) return { node: position.offsetNode, offset: position.offset };
    }
  } catch {
    /* ignore */
  }
  return null;
}

function offsetInChapter(node, nodeOffset) {
  const element = node.nodeType === 3 ? node.parentElement : node;
  const chunk = element?.closest?.('.tnr-chunk');
  if (!chunk || !state.readerTextEl?.contains(chunk)) return null;
  let base = 0;
  for (const child of state.readerTextEl.children) {
    if (child === chunk) break;
    if (child.classList.contains('tnr-chunk')) base += child.textContent.length;
  }
  const inner = node.nodeType === 3 ? nodeOffset : chunk.textContent.length;
  return base + inner;
}

function attachTapHandling(el) {
  let touchStart = null;
  let lastTouchTapAt = 0;
  let lastHandledAt = 0;

  const handle = (x, y) => {
    const now = Date.now();
    if (now - lastHandledAt < 250) return;
    lastHandledAt = now;
    const target = document.elementFromPoint(x, y) ?? null;
    onReaderTap({ clientX: x, clientY: y, target });
  };

  el.addEventListener(
    'touchstart',
    (event) => {
      const touch = event.touches?.[0];
      touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
    },
    { passive: true },
  );

  el.addEventListener(
    'touchend',
    (event) => {
      const touch = event.changedTouches?.[0];
      if (!touch || !touchStart) return;
      const dx = touch.clientX - touchStart.x;
      const dy = touch.clientY - touchStart.y;
      touchStart = null;
      if (Math.hypot(dx, dy) > 12) return;
      lastTouchTapAt = Date.now();
      handle(touch.clientX, touch.clientY);
    },
    { passive: true },
  );

  el.addEventListener('click', (event) => {
    if (Date.now() - lastTouchTapAt < 500) return;
    handle(event.clientX, event.clientY);
  });
}

function onReaderTap(event) {
  if (event.target?.closest?.('.tnr-ai-block')) return;
  const point = caretPoint(event);
  if (!point) {
    toast('这个环境点选失败：请长按选中一段文字后再点续写', 'error');
    return;
  }
  clearAnchorMarker();
  const offset = offsetInChapter(point.node, point.offset);
  if (offset === null) {
    toast('请点在正文文字上');
    return;
  }
  const chapter = state.chapters[state.chapterIndex];
  if (!chapter) return;

  const context = buildContext(state.chapters, state.chapterIndex, offset, settings.contextChars);
  if (!context.text.trim()) {
    toast('这里前面没有可读的正文，往后点一点');
    return;
  }
  state.anchorContext = context.text;
  state.anchorRetrieval = [];
  if (settings.retrievalEnabled && state.retrievalIndex.length) {
    state.anchorRetrieval = retrieveChunks(state.retrievalIndex, context.text, {
      chapterIndex: state.chapterIndex,
      topK: settings.retrievalTopK,
    });
  }
  state.anchorMeta = {
    chapterChars: context.chapterChars,
    prevChars: context.prevChars,
    retrievalCount: state.anchorRetrieval.length,
    retrievalChars: state.anchorRetrieval.reduce((sum, chunk) => sum + chunk.text.length, 0),
  };
  state.aiText = '';
  removeAiBlock();
  placeAnchorMarker(point.node, point.offset);
  updateContinueButton();
  toast(`已标记续写位置：将带上 ${context.chapterChars + context.prevChars} 字上文与 ${state.anchorRetrieval.length} 段全书相关片段`);
}

function clearAnchorMarker() {
  if (state.anchorMarker && state.anchorMarker.parentNode) {
    state.anchorMarker.parentNode.removeChild(state.anchorMarker);
  }
  state.anchorMarker = null;
}

function placeAnchorMarker(node, nodeOffset) {
  try {
    const range = document.createRange();
    range.setStart(node, nodeOffset);
    range.setEnd(node, nodeOffset);
    const marker = document.createElement('span');
    marker.className = 'tnr-anchor-marker';
    marker.textContent = '◆';
    range.insertNode(marker);
    state.anchorMarker = marker;
    marker.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  } catch {
    /* 标记失败不影响续写 */
  }
}

async function openPromptDialog() {
  if (!state.anchorContext) {
    toast('先点一下正文里想续写的位置');
    return;
  }
  const input = q('tnr-prompt-input');
  if (input) {
    input.value = state.lastInstruction || '';
    input.focus?.();
  }
  const meta = q('tnr-prompt-meta');
  if (meta && state.anchorMeta) {
    const m = state.anchorMeta;
    const total = m.chapterChars + m.prevChars + (m.retrievalChars ?? 0);
    const retrievalNote = m.retrievalCount
      ? ` + 全书相关 ${m.retrievalCount} 段（${m.retrievalChars} 字）`
      : '';
    meta.textContent = `将带上：本章前 ${m.chapterChars} 字 + 上一章结尾 ${m.prevChars} 字${retrievalNote}，共 ${total} 字`;
  }
  state.promptEl?.classList.remove('tnr-hidden');
}

function closePromptDialog() {
  state.promptEl?.classList.add('tnr-hidden');
}

function submitPrompt() {
  state.pendingInstruction = q('tnr-prompt-input')?.value ?? '';
  closePromptDialog();
  continueFromAnchor();
}

async function continueFromAnchor() {
  const chapter = state.chapters[state.chapterIndex];
  if (!chapter) {
    toast('先打开一章正文');
    return;
  }
  if (!state.anchorContext) {
    toast('先点一下正文里想续写的位置');
    return;
  }
  if (state.generating) return;

  const instruction = (state.pendingInstruction ?? '').trim();
  const context = state.aiText ? `${state.anchorContext}\n${state.aiText}` : state.anchorContext;
  const retrievalText = formatRetrievalChunks(state.anchorRetrieval ?? []);
  const base = instruction ? `${instruction}\n\n${context}` : expandTemplate(settings.template, context);
  const prompt = retrievalText ? `${base}\n\n【全书相关片段】\n${retrievalText}` : base;
  state.pendingInstruction = '';
  if (instruction) state.lastInstruction = instruction;

  if (settings.generationMode === 'chat') {
    startProgress();
    const sent = sendToChat(prompt);
    if (sent === 'none') {
      stopProgress();
      toast('找不到聊天输入框，请手动复制上文', 'error');
      return;
    }
    stopProgress();
    if (sent === 'auto') {
      toast('已发到聊天，正在生成（用你的预设，结果在聊天里）');
      closeOverlay();
    } else {
      toast('已放入聊天输入框，请手动点发送');
    }
    watchChatGeneration();
    return;
  }

  state.generating = true;
  updateContinueButton();
  showAiBlock('AI 续写中…', true);
  scrollAiIntoView();
  startProgress();

  try {
    const result = await generateContinuation(prompt);
    if (result.mode === 'chat') {
      removeAiBlock();
      const sent = sendToChat(prompt);
      const reason = (result.reason || '安静生成不可用').slice(0, 160);
      let note;
      if (sent === 'auto') {
        note = `阅读器内生成失败（${reason}），已改用聊天生成 → 结果在聊天里`;
      } else if (sent === 'manual') {
        note = `阅读器内生成失败（${reason}），已放入聊天输入框，请手动点发送`;
      } else {
        note = `阅读器内生成失败（${reason}），也找不到聊天输入框，请手动复制上文`;
      }
      showAiBlock(note, false);
      toast('阅读器内生成失败，原因已显示在正文下方', 'error');
      scrollAiIntoView();
      return;
    }
    state.aiText = state.aiText ? `${state.aiText}\n${result.text}` : result.text;
    showAiBlock(state.aiText, false);
    scrollAiIntoView();
    toast('续写已生成（正文下方）');
  } catch (error) {
    removeAiBlock();
    const message = `续写失败：${error?.message ?? error}`;
    showAiBlock(message, false);
    toast(message, 'error');
    scrollAiIntoView();
  } finally {
    state.generating = false;
    stopProgress();
    updateContinueButton();
  }
}

function showAiBlock(text, loading = false) {
  if (!state.readerTextEl) return;
  let block = state.aiBlock;
  if (!block) {
    block = document.createElement('div');
    block.className = 'tnr-ai-block';
    state.aiBlock = block;
  }
  block.textContent = text;
  block.dataset.loading = loading ? 'true' : 'false';
  if (!loading && text && state.aiText) appendAiActions(block);
  state.readerTextEl.appendChild(block);
  if (loading) scrollAiIntoView();
}

function appendAiActions(block) {
  const actions = document.createElement('div');
  actions.className = 'tnr-ai-actions';

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'tnr-btn';
  copyButton.textContent = '复制续写';
  copyButton.addEventListener('click', () => copyAiText());
  actions.appendChild(copyButton);

  const chatButton = document.createElement('button');
  chatButton.type = 'button';
  chatButton.className = 'tnr-btn';
  chatButton.textContent = '发到聊天（供生图）';
  chatButton.addEventListener('click', () => sendAiToChat());
  actions.appendChild(chatButton);

  block.appendChild(actions);
}

async function copyAiText() {
  const text = state.aiText;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast('续写已复制');
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select?.();
      document.execCommand?.('copy');
      ta.remove();
      toast('续写已复制');
    } catch {
      toast('复制失败，请手动选中文字复制', 'error');
    }
  }
}

function sendAiToChat() {
  const text = state.aiText;
  if (!text) return;
  const exec = findSlashExecutor();
  if (exec) {
    try {
      const oneLine = text.replace(/\s*\n\s*/g, ' ');
      exec(`/sys ${oneLine}`);
      toast('已作为系统消息发到聊天，生图扩展可读取这段文字');
      return;
    } catch {
      /* 落回提示 */
    }
  }
  toast('当前环境不能直接发消息：请先点“复制续写”，再粘贴到聊天或生图提示词里', 'error');
}

function startProgress() {
  if (!state.progressEl) return;
  state.progressStartedAt = Date.now();
  state.progressEl.classList.remove('tnr-hidden');
  updateProgressText();
  clearInterval(state.progressTimer);
  state.progressTimer = window.setInterval(updateProgressText, 1000);
}

function updateProgressText() {
  if (!state.progressTextEl) return;
  const seconds = Math.max(0, Math.round((Date.now() - state.progressStartedAt) / 1000));
  const suffix =
    settings.generationMode === 'quiet'
      ? '（安静生成，结果会出现在正文下方）'
      : '（结果在聊天里）';
  state.progressTextEl.textContent = `AI 续写中… 已等待 ${seconds}s ${suffix}`;
}

function stopProgress() {
  clearInterval(state.progressTimer);
  state.progressTimer = 0;
  state.progressEl?.classList.add('tnr-hidden');
}

function stopChatWatch() {
  if (state.chatWatchCleanup) {
    try {
      state.chatWatchCleanup();
    } catch {
      /* ignore */
    }
    state.chatWatchCleanup = null;
  }
}

/** 聊天生成：订阅生成结束事件，收尾进度条并提示去聊天查看 */
function watchChatGeneration() {
  stopChatWatch();
  const ctx = ctxSafe();
  const source = ctx?.eventSource;
  if (!source?.on) {
    window.setTimeout(() => {
      stopProgress();
      toast('已等待约 30 秒，去聊天里看看结果');
    }, 30000);
    return;
  }
  const types = ctx.event_types ?? {};
  const ended = types.GENERATION_ENDED ?? 'generation_ended';
  const failed = types.GENERATION_FAILED ?? 'generation_failed';
  const finish = () => {
    stopChatWatch();
    stopProgress();
    toast('续写完成，去聊天里查看');
  };
  const fail = () => {
    stopChatWatch();
    stopProgress();
    toast('聊天生成失败，请查看聊天里的报错', 'error');
  };
  source.on(ended, finish);
  source.on(failed, fail);
  state.chatWatchCleanup = () => {
    source.removeListener?.(ended, finish);
    source.removeListener?.(failed, fail);
  };
  window.setTimeout(() => {
    stopChatWatch();
    stopProgress();
    toast('已等待 120 秒，去聊天里看看结果');
  }, 120000);
}

function removeAiBlock() {
  state.aiBlock?.remove();
  state.aiBlock = null;
}

function scrollAiIntoView() {
  state.aiBlock?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
}

function updateContinueButton() {
  const btn = state.continueBtn;
  if (!btn) return;
  if (state.generating) {
    btn.disabled = true;
    btn.textContent = 'AI 续写中…';
    return;
  }
  const overlayOpen = state.overlay && !state.overlay.classList.contains('tnr-hidden');
  const visible = state.view === 'reader' && overlayOpen;
  btn.disabled = !visible || !state.anchorContext;
  if (state.aiText) {
    btn.textContent = `✍ 继续往下写（已写 ${state.aiText.length} 字）`;
  } else if (state.anchorContext) {
    btn.textContent = `✍ 从这里续写（上文 ${state.anchorContext.length} 字）`;
  } else {
    btn.textContent = '✍ 点正文选择续写位置';
  }
}

/* ------------------------------------------------------------------ */
/* 视图切换                                                            */
/* ------------------------------------------------------------------ */

function hideViews() {
  for (const el of [state.emptyEl, state.tocEl, state.readerEl, state.settingsEl]) {
    el?.classList.add('tnr-hidden');
  }
}

function showEmpty() {
  hideViews();
  state.emptyEl?.classList.remove('tnr-hidden');
  state.bottomEl?.classList.add('tnr-hidden');
  state.view = 'empty';
  updateContinueButton();
}

function showToc() {
  hideViews();
  if (!state.chapters.length) {
    showEmpty();
    return;
  }
  const toc = state.tocEl;
  if (!toc) return;
  toc.textContent = '';

  const title = document.createElement('div');
  title.className = 'tnr-toc-name';
  title.textContent = `《${state.fileName || '未命名'}》 · ${state.chapters.length} 章`;
  toc.appendChild(title);

  state.chapters.forEach((chapter, index) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'tnr-toc-item';
    item.dataset.idx = String(index);
    item.textContent = chapter.title || `第 ${index + 1} 章`;
    toc.appendChild(item);
  });

  toc.classList.remove('tnr-hidden');
  state.bottomEl?.classList.add('tnr-hidden');
  state.view = 'toc';
  updateContinueButton();
  state.bodyEl?.scrollTo?.(0, 0);
}

function showReader() {
  hideViews();
  state.readerEl?.classList.remove('tnr-hidden');
  state.bottomEl?.classList.remove('tnr-hidden');
  state.view = 'reader';
  updateContinueButton();
}

function showSettings() {
  hideViews();
  const tpl = q('tnr-set-template');
  const pat = q('tnr-set-pattern');
  const ctxLen = q('tnr-set-context');
  const mode = q('tnr-set-mode');
  const retrieval = q('tnr-set-retrieval');
  const topK = q('tnr-set-topk');
  if (tpl) tpl.value = settings.template;
  if (pat) pat.value = settings.pattern;
  if (ctxLen) ctxLen.value = String(settings.contextChars);
  if (mode) mode.value = settings.generationMode;
  if (retrieval) retrieval.value = settings.retrievalEnabled ? 'on' : 'off';
  if (topK) topK.value = String(settings.retrievalTopK);
  state.settingsEl?.classList.remove('tnr-hidden');
  state.bottomEl?.classList.add('tnr-hidden');
  state.view = 'settings';
  updateContinueButton();
}

function openChapter(index) {
  if (index < 0 || index >= state.chapters.length) return;
  const chapter = state.chapters[index];
  state.chapterIndex = index;
  state.renderedChunks = 0;
  state.anchorContext = '';
  state.aiText = '';
  removeAiBlock();
  clearAnchorMarker();

  const head = q('tnr-reader-head');
  if (head) head.textContent = chapter.title || `第 ${index + 1} 章`;
  if (state.readerTextEl) state.readerTextEl.textContent = '';

  showReader();
  appendNextChunk();
  updateNavButtons();
  state.bodyEl?.scrollTo?.(0, 0);
}

function appendNextChunk() {
  const chapter = state.chapters[state.chapterIndex];
  if (!chapter || !state.readerTextEl) return;
  chapter._chunks = chapter._chunks || chunkText(chapter.text, CHUNK_SIZE);
  if (state.renderedChunks >= chapter._chunks.length) return;

  const block = document.createElement('div');
  block.className = 'tnr-chunk';
  block.textContent = chapter._chunks[state.renderedChunks];
  state.readerTextEl.appendChild(block);
  state.renderedChunks += 1;
  if (state.aiBlock) state.readerTextEl.appendChild(state.aiBlock);

  state.moreEl?.classList.toggle('tnr-hidden', state.renderedChunks >= chapter._chunks.length);
}

function updateNavButtons() {
  const prev = q('tnr-prev');
  const next = q('tnr-next');
  if (prev) prev.disabled = state.chapterIndex <= 0;
  if (next) next.disabled = state.chapterIndex >= state.chapters.length - 1;
}

function openOverlay() {
  ensureOverlay();
  state.overlay.classList.remove('tnr-hidden');
  if (!state.chapters.length) {
    showEmpty();
  } else if (state.view === 'empty' || state.view === 'settings' || state.view === 'toc') {
    showToc();
  } else {
    updateContinueButton();
  }
}

function closeOverlay() {
  if (!state.overlay) return;
  state.overlay.classList.add('tnr-hidden');
  updateContinueButton();
}

/* ------------------------------------------------------------------ */
/* 文件与切章                                                          */
/* ------------------------------------------------------------------ */

async function handleFile(file) {
  if (!file) return;
  if (file.size > MAX_FILE_BYTES) {
    toast('文件太大（超过 50MB），暂不支持', 'error');
    return;
  }
  try {
    toast('正在读取文件…');
    const buffer = await file.arrayBuffer();
    let text = decodeText(buffer);
    text = text.replace(/^\uFEFF/, '');
    if (!text.trim()) {
      toast('文件是空的', 'error');
      return;
    }
    state.rawText = text;
    state.fileName = file.name;
    rebuildChapters();
    toast(`已载入《${file.name}》，共 ${state.chapters.length} 章`);
    showToc();
  } catch (error) {
    toast(`读取失败：${error?.message ?? error}`, 'error');
  }
}

function rebuildChapters() {
  state.chapters = splitChapters(state.rawText, settings.pattern);
  state.retrievalIndex = buildRetrievalIndex(state.chapters);
  state.chapterIndex = -1;
  state.anchorContext = '';
  state.anchorRetrieval = [];
  state.aiText = '';
  removeAiBlock();
  clearAnchorMarker();
}

function saveSettingsFromUi() {
  const template = q('tnr-set-template')?.value ?? '';
  const patternRaw = (q('tnr-set-pattern')?.value ?? '').trim();
  const pattern = patternRaw || DEFAULT_PATTERN;
  const contextRaw = Number(q('tnr-set-context')?.value);
  const contextChars =
    Number.isFinite(contextRaw) && contextRaw > 0
      ? Math.min(Math.round(contextRaw), 40000)
      : DEFAULT_CONTEXT_CHARS;
  const modeRaw = q('tnr-set-mode')?.value;
  const generationMode = modeRaw === 'chat' ? 'chat' : 'quiet';
  const retrievalRaw = q('tnr-set-retrieval')?.value;
  const retrievalEnabled = retrievalRaw !== 'off';
  const topRaw = Number(q('tnr-set-topk')?.value);
  const retrievalTopK = Number.isFinite(topRaw) && topRaw >= 0 ? Math.min(20, Math.round(topRaw)) : 6;

  try {
    new RegExp(pattern);
  } catch (error) {
    toast(`章节正则无效：${error.message}`, 'error');
    return;
  }

  settings.template = template;
  settings.pattern = pattern;
  settings.contextChars = contextChars;
  settings.generationMode = generationMode;
  settings.retrievalEnabled = retrievalEnabled;
  settings.retrievalTopK = retrievalTopK;
  const saved = saveSettings();

  if (state.rawText) {
    rebuildChapters();
    toast(saved ? `设置已保存，重新切分 ${state.chapters.length} 章` : '设置已保存（未持久化）');
    showToc();
  } else {
    toast(saved ? '设置已保存' : '设置已保存（未持久化）');
  }
}

/* ------------------------------------------------------------------ */
/* UI 构建                                                             */
/* ------------------------------------------------------------------ */

function ensureOverlay() {
  if (state.overlay) return;

  const overlay = document.createElement('div');
  overlay.id = 'tnr-overlay';
  overlay.className = 'tnr-overlay tnr-hidden';
  overlay.innerHTML = `
    <div class="tnr-panel" role="dialog" aria-modal="true" aria-label="小说阅读器">
      <div class="tnr-header">
        <div class="tnr-title">📖 小说阅读器</div>
        <button id="tnr-btn-toc" class="tnr-btn" type="button">目录</button>
        <button id="tnr-btn-file" class="tnr-btn" type="button">选文件</button>
        <button id="tnr-btn-settings" class="tnr-btn" type="button">设置</button>
        <button id="tnr-btn-close" class="tnr-btn" type="button" aria-label="关闭">✕</button>
      </div>
      <div id="tnr-body" class="tnr-body">
        <div id="tnr-empty" class="tnr-empty">
          手机里的小说，直接在酒馆里读。<br />
          想续写时，点一下正文里的位置，再点下面的大按钮——AI 会读这一处前面的上文，在阅读器里接着写。
          <div><button id="tnr-empty-pick" class="tnr-btn" type="button">选择 TXT 文件</button></div>
        </div>
        <div id="tnr-toc" class="tnr-toc tnr-hidden"></div>
        <div id="tnr-reader" class="tnr-reader tnr-hidden">
          <div id="tnr-reader-head" class="tnr-reader-head"></div>
          <div id="tnr-reader-text" class="tnr-reader-text"></div>
          <button id="tnr-reader-more" class="tnr-btn tnr-more tnr-hidden" type="button">继续阅读 ▼</button>
        </div>
        <div id="tnr-settings" class="tnr-settings tnr-hidden">
          <div>
            <label for="tnr-set-template">续写指令（发送给 AI 的前缀）</label>
            <textarea id="tnr-set-template" placeholder="例如：接着下面这段文字继续往下写……"></textarea>
            <div class="tnr-hint">用 {{passage}} 表示上文的位置；不写占位符时，指令放在上文前面。</div>
          </div>
          <div>
            <label for="tnr-set-context">读取上文字数（点正文时向上读多少字）</label>
            <input id="tnr-set-context" type="number" min="200" max="40000" step="500" />
            <div class="tnr-hint">默认 8000 字。会带上“本章从开头到点选位置”，不够再向前补上一章结尾；接得不顺就调大。</div>
          </div>
          <div>
            <label for="tnr-set-retrieval">全书检索（自动带上书中相关段落）</label>
            <select id="tnr-set-retrieval">
              <option value="on">开启（推荐）</option>
              <option value="off">关闭</option>
            </select>
            <div style="display:flex;gap:8px;margin-top:8px;align-items:center">
              <label for="tnr-set-topk" style="margin:0;white-space:nowrap">片段数</label>
              <input id="tnr-set-topk" type="number" min="0" max="20" step="1" style="flex:1" />
            </div>
            <div class="tnr-hint">用当前上文在全书里检索相关片段（人物、伏笔、设定）一起发送；每段约 600 字。</div>
          </div>
          <div>
            <label for="tnr-set-mode">生成方式</label>
            <select id="tnr-set-mode">
              <option value="chat">聊天生成（默认，结果出现在聊天里）</option>
              <option value="quiet">安静生成（结果只出现在阅读器里）</option>
            </select>
            <div class="tnr-hint">聊天生成会把上文发进当前聊天并触发正常生成，用你的预设/模型/Agent 配置，结果作为聊天消息出现（适合配合生图扩展）。安静生成不写聊天，但部分环境可能不按预设工作。</div>
          </div>
          <div>
            <label for="tnr-set-pattern">章节标题正则（单行）</label>
            <input id="tnr-set-pattern" type="text" />
            <div class="tnr-hint">匹配到的行会被当成新章节标题，例如“第一章”“Chapter 3”。</div>
          </div>
          <div style="display:flex;gap:8px">
            <button id="tnr-set-save" class="tnr-btn" type="button">保存</button>
            <button id="tnr-set-back" class="tnr-btn" type="button">返回</button>
          </div>
        </div>
      </div>
      <div id="tnr-progress" class="tnr-progress tnr-hidden">
        <div class="tnr-progress-row">
          <span class="tnr-spinner"></span>
          <span id="tnr-progress-text">AI 续写中…</span>
        </div>
        <div class="tnr-bar"><span></span></div>
      </div>
      <div id="tnr-bottom" class="tnr-bottom tnr-hidden">
        <button id="tnr-prev" class="tnr-btn" type="button">上一章</button>
        <button id="tnr-continue" class="tnr-btn tnr-continue-btn" type="button" disabled>✍ 点正文选择续写位置</button>
        <button id="tnr-next" class="tnr-btn" type="button">下一章</button>
      </div>
      <input id="tnr-file" type="file" accept=".txt,text/plain" class="tnr-hidden" />
      <div id="tnr-prompt" class="tnr-modal tnr-hidden">
        <div class="tnr-modal-card">
          <div class="tnr-modal-title">续写要求</div>
          <textarea id="tnr-prompt-input" placeholder="写下你想要的续写方向或内容（留空则用默认续写指令）"></textarea>
          <div id="tnr-prompt-meta" class="tnr-hint"></div>
          <div class="tnr-modal-actions">
            <button id="tnr-prompt-cancel" class="tnr-btn" type="button">取消</button>
            <button id="tnr-prompt-go" class="tnr-btn" type="button">生成</button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  state.overlay = overlay;
  state.bodyEl = q('tnr-body');
  state.emptyEl = q('tnr-empty');
  state.tocEl = q('tnr-toc');
  state.readerEl = q('tnr-reader');
  state.readerTextEl = q('tnr-reader-text');
  state.moreEl = q('tnr-reader-more');
  state.settingsEl = q('tnr-settings');
  state.bottomEl = q('tnr-bottom');
  state.continueBtn = q('tnr-continue');
  state.progressEl = q('tnr-progress');
  state.progressTextEl = q('tnr-progress-text');
  state.promptEl = q('tnr-prompt');

  const fileInput = q('tnr-file');
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) handleFile(file);
  });

  q('tnr-btn-file').addEventListener('click', () => fileInput.click());
  q('tnr-empty-pick').addEventListener('click', () => fileInput.click());
  q('tnr-btn-toc').addEventListener('click', showToc);
  q('tnr-btn-settings').addEventListener('click', showSettings);
  q('tnr-btn-close').addEventListener('click', closeOverlay);
  q('tnr-reader-more').addEventListener('click', appendNextChunk);
  q('tnr-prev').addEventListener('click', () => openChapter(state.chapterIndex - 1));
  q('tnr-next').addEventListener('click', () => openChapter(state.chapterIndex + 1));
  q('tnr-continue').addEventListener('click', openPromptDialog);
  q('tnr-prompt-cancel').addEventListener('click', closePromptDialog);
  q('tnr-prompt-go').addEventListener('click', submitPrompt);
  q('tnr-set-save').addEventListener('click', saveSettingsFromUi);
  q('tnr-set-back').addEventListener('click', () => {
    if (state.chapters.length) showToc();
    else showEmpty();
  });
  q('tnr-toc').addEventListener('click', (event) => {
    const item = event.target.closest('.tnr-toc-item');
    if (item) openChapter(Number(item.dataset.idx));
  });
  attachTapHandling(q('tnr-reader-text'));
}

function applyLauncherPosition(button, x, y) {
  const width = button.offsetWidth || 50;
  const height = button.offsetHeight || 50;
  const left = clamp(Number(x), 4, Math.max(4, window.innerWidth - width - 4));
  const top = clamp(Number(y), 4, Math.max(4, window.innerHeight - height - 4));
  button.style.left = `${left}px`;
  button.style.top = `${top}px`;
  button.style.right = 'auto';
  button.style.bottom = 'auto';
}

function mountLauncher() {
  const button = document.createElement('button');
  button.id = 'tnr-launcher';
  button.className = 'tnr-launcher';
  button.type = 'button';
  button.title = '小说阅读器（可拖动）';
  button.setAttribute('aria-label', '打开小说阅读器');
  button.textContent = '📖';
  document.body.appendChild(button);
  state.launcher = button;

  if (settings.launcherPos) {
    applyLauncherPosition(button, settings.launcherPos.x, settings.launcherPos.y);
  }

  let pointerId = null;
  let moved = false;
  let suppressClick = false;
  let startX = 0;
  let startY = 0;
  let baseX = 0;
  let baseY = 0;

  button.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    pointerId = event.pointerId;
    moved = false;
    const rect = button.getBoundingClientRect();
    startX = event.clientX;
    startY = event.clientY;
    baseX = rect.left;
    baseY = rect.top;
    try {
      button.setPointerCapture(pointerId);
    } catch {
      /* ignore */
    }
  });

  button.addEventListener('pointermove', (event) => {
    if (pointerId === null || event.pointerId !== pointerId) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (!moved && Math.hypot(dx, dy) < 6) return;
    moved = true;
    applyLauncherPosition(button, baseX + dx, baseY + dy);
  });

  const finish = (event) => {
    if (pointerId === null || event.pointerId !== pointerId) return;
    pointerId = null;
    if (moved) {
      suppressClick = true;
      const rect = button.getBoundingClientRect();
      settings.launcherPos = { x: Math.round(rect.left), y: Math.round(rect.top) };
      saveSettings();
      window.setTimeout(() => {
        suppressClick = false;
      }, 350);
    } else {
      openOverlay();
    }
  };
  button.addEventListener('pointerup', finish);
  button.addEventListener('pointercancel', () => {
    pointerId = null;
  });
  button.addEventListener('click', (event) => {
    if (suppressClick) {
      event.stopPropagation();
      return;
    }
    openOverlay();
  });
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

function onKeydown(event) {
  if (event.key !== 'Escape') return;
  if (!state.overlay || state.overlay.classList.contains('tnr-hidden')) return;
  closeOverlay();
}

function onResize() {
  const button = state.launcher;
  if (!button || !settings.launcherPos) return;
  const rect = button.getBoundingClientRect();
  applyLauncherPosition(button, rect.left, rect.top);
}

function init() {
  loadSettings();
  ensureOverlay();
  showEmpty();
  mountLauncher();

  document.addEventListener('keydown', onKeydown);
  disposers.push(() => document.removeEventListener('keydown', onKeydown));

  window.addEventListener('resize', onResize);
  disposers.push(() => window.removeEventListener('resize', onResize));
}

/** 扩展禁用/卸载时的清理入口（manifest.hooks.clean） */
export function cleanup() {
  for (const dispose of disposers.splice(0)) {
    try {
      dispose();
    } catch {
      /* ignore */
    }
  }
  clearTimeout(state.toastTimer);
  clearInterval(state.progressTimer);
  stopChatWatch();
  state.launcher?.remove();
  state.overlay?.remove();
  state.toastEl?.remove();
  clearAnchorMarker();
  state.launcher = null;
  state.overlay = null;
  state.toastEl = null;
  state.emptyEl = null;
  state.tocEl = null;
  state.readerEl = null;
  state.readerTextEl = null;
  state.moreEl = null;
  state.settingsEl = null;
  state.bottomEl = null;
  state.continueBtn = null;
  state.progressEl = null;
  state.progressTextEl = null;
  state.promptEl = null;
  state.bodyEl = null;
  state.aiBlock = null;
  state.chapters = [];
  state.retrievalIndex = [];
  state.anchorRetrieval = [];
  state.rawText = '';
  state.chapterIndex = -1;
  state.anchorContext = '';
  state.aiText = '';
  state.generating = false;
  state.view = 'empty';
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
}
