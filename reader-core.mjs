/**
 * reader-core.mjs — 小说阅读器的纯函数核心
 * 不依赖 DOM / SillyTavern，可在浏览器与 Node 中直接测试。
 */

export const DEFAULT_TEMPLATE =
  '接着下面这段文字继续往下写，保持原文的风格、人称与叙事节奏，只输出续写正文，不要解释、不要加注。';

/** 匹配中文“第X章/卷/回/部/集/篇”、英文 Chapter N、序章/楔子/番外 等标题行 */
export const DEFAULT_PATTERN = String.raw`^(?:第[0-9一二三四五六七八九十百千万零〇两]+[章节卷回部集篇]|Chapter\s+\d+|(?:序章|楔子|引子|番外(?:篇)?|后记|尾声|终章))`;

export const MAX_HEADING_LENGTH = 80;

/** 点选位置时默认向上读取的上文字数 */
export const DEFAULT_CONTEXT_CHARS = 8000;

/**
 * 构建续写上下文：优先带"本章从开头到点选位置"，不够预算时再向前补上一章结尾。
 * @param {{title: string, text: string}[]} chapters
 * @param {number} chapterIndex
 * @param {number} offset 点在章节文本中的字符偏移
 * @param {number} [maxChars] 上下文预算
 * @returns {{text: string, chapterChars: number, prevChars: number}}
 */
export function buildContext(chapters, chapterIndex, offset, maxChars = DEFAULT_CONTEXT_CHARS) {
  const budget = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_CONTEXT_CHARS;
  const chapter = chapters?.[chapterIndex];
  if (!chapter) return { text: '', chapterChars: 0, prevChars: 0 };

  const safeOffset = Math.max(0, Math.min(Number(offset) || 0, chapter.text.length));
  const chapterPart = chapter.text.slice(Math.max(0, safeOffset - budget), safeOffset);
  let text = chapterPart;
  let prevChars = 0;
  let index = chapterIndex - 1;
  let remaining = budget - chapterPart.length;

  while (remaining > 0 && index >= 0) {
    const prev = chapters[index]?.text ?? '';
    const take = Math.min(prev.length, remaining);
    if (take > 0) {
      const part = prev.slice(prev.length - take);
      text = `${part}\n\n${text}`;
      prevChars += part.length;
      remaining -= take;
    }
    index -= 1;
  }

  return { text, chapterChars: chapterPart.length, prevChars };
}

/**
 * 按行切分章节。匹配 pattern 的行视为新章节标题。
 * @param {string} text 整本书文本
 * @param {string} [pattern] 章节标题正则（单行，不含 flags）
 * @returns {{title: string, text: string}[]}
 */
export function splitChapters(text, pattern = DEFAULT_PATTERN) {
  const src = String(text ?? '');
  let re;
  try {
    re = new RegExp(pattern, 'i');
  } catch {
    re = new RegExp(DEFAULT_PATTERN, 'i');
  }

  const lines = src.split(/\r\n|\r|\n/);
  /** @type {{title: string, text: string}[]} */
  const chapters = [];
  let current = null;
  let sawHeading = false;

  const flush = () => {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    if (body) chapters.push({ title: current.title, text: body });
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && trimmed.length <= MAX_HEADING_LENGTH && re.test(trimmed)) {
      sawHeading = true;
      flush();
      current = { title: trimmed, lines: [] };
    } else {
      if (!current) current = { title: '开头', lines: [] };
      current.lines.push(line);
    }
  }
  flush();

  if (chapters.length === 1 && !sawHeading && chapters[0].title === '开头') {
    chapters[0].title = '全文';
  }

  if (!chapters.length) {
    const whole = src.trim();
    chapters.push({ title: whole ? '全文' : '（空文件）', text: whole });
  }
  return chapters;
}

/**
 * 把长文本切成不超过 maxLen 的块（优先在换行处切），拼接结果与原文一致。
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {string[]}
 */
export function chunkText(text, maxLen = 30000) {
  const src = String(text ?? '');
  if (src.length <= maxLen) return [src];
  /** @type {string[]} */
  const chunks = [];
  let start = 0;
  while (start < src.length) {
    let end = Math.min(start + maxLen, src.length);
    if (end < src.length) {
      const nl = src.lastIndexOf('\n', end);
      if (nl > start) end = nl + 1;
    }
    chunks.push(src.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * 把选中段落套进续写指令模板。
 * 模板含 {{passage}} 时原位替换，否则指令放在段落前面。
 */
export function expandTemplate(template, passage) {
  const t = String(template ?? '').trim();
  const p = String(passage ?? '').trim();
  if (!t) return p;
  if (t.includes('{{passage}}')) return t.split('{{passage}}').join(p);
  return `${t}\n\n${p}`;
}

/**
 * 取点选位置前面的上文（用于"点位置读上文续写"）。
 * @param {string} text 章节全文
 * @param {number} offset 点在章节文本中的字符偏移
 * @param {number} [maxChars] 最多向上读取的字数
 * @returns {string}
 */
export function extractContext(text, offset, maxChars = DEFAULT_CONTEXT_CHARS) {
  const src = String(text ?? '');
  const value = Number(offset);
  const safeOffset = Number.isFinite(value) ? Math.max(0, Math.min(value, src.length)) : 0;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_CONTEXT_CHARS;
  return src.slice(Math.max(0, safeOffset - limit), safeOffset);
}

/**
 * 把整本小说切成固定大小的检索块，用于"全书检索"。
 * @param {{title: string, text: string}[]} chapters
 * @param {number} [chunkSize]
 * @returns {{chapterIndex: number, title: string, offset: number, text: string}[]}
 */
export function buildRetrievalIndex(chapters, chunkSize = 600) {
  const chunks = [];
  const size = Number.isFinite(chunkSize) && chunkSize > 0 ? chunkSize : 600;
  (chapters ?? []).forEach((chapter, chapterIndex) => {
    const text = chapter?.text ?? '';
    for (let start = 0; start < text.length; start += size) {
      const piece = text.slice(start, start + size);
      if (piece.trim()) chunks.push({ chapterIndex, title: chapter.title, offset: start, text: piece });
    }
  });
  return chunks;
}

function tokenizeQuery(query) {
  const source = String(query ?? '');
  const terms = new Set();
  const compact = source.replace(/\s+/g, '');
  for (let i = 0; i + 1 < compact.length; i += 1) {
    const pair = compact.slice(i, i + 2);
    if (/^[\u4e00-\u9fff]{2}$/.test(pair)) terms.add(pair);
  }
  for (const word of source.toLowerCase().match(/[a-z]{2,}/g) ?? []) terms.add(word);
  return [...terms];
}

/**
 * 全书检索：用当前上文做查询，找出其它章节里相关度最高的片段。
 * @param {{chapterIndex: number, title: string, offset: number, text: string}[]} index
 * @param {string} query 最近上文
 * @param {{chapterIndex?: number, topK?: number, minScore?: number}} [options]
 */
export function retrieveChunks(index, query, options = {}) {
  const { chapterIndex = -1, topK = 6, minScore = 2 } = options;
  const terms = tokenizeQuery(query);
  if (!terms.length) return [];
  const limit = Number.isFinite(topK) && topK > 0 ? Math.round(topK) : 6;
  const threshold = Number.isFinite(minScore) ? minScore : 2;

  const scored = [];
  for (const chunk of index ?? []) {
    if (chunk.chapterIndex === chapterIndex) continue;
    let score = 0;
    for (const term of terms) {
      if (chunk.text.includes(term)) score += 1;
    }
    if (score >= threshold) scored.push({ ...chunk, score });
  }
  scored.sort((a, b) => b.score - a.score || a.chapterIndex - b.chapterIndex);
  return scored.slice(0, limit);
}

/**
 * 把检索片段格式化成提示词片段。
 * @param {{title: string, text: string}[]} chunks
 * @returns {string}
 */
export function formatRetrievalChunks(chunks) {
  if (!chunks?.length) return '';
  return chunks
    .map((chunk) => `【${chunk.title || '某章'}】${chunk.text.trim()}`)
    .join('\n\n');
}
export function decodeText(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad === 0) return utf8;

  for (const label of ['gb18030', 'gbk']) {
    try {
      return new TextDecoder(label, { fatal: true }).decode(bytes);
    } catch {
      /* 尝试下一种编码 */
    }
  }
  return utf8;
}
