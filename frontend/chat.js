/* ==========================================================================
   LLM Chat 前端逻辑
   - 多轮对话上下文管理
   - fetch + ReadableStream + TextDecoder('utf-8') 解析 SSE 流式输出
   - 识别 "data:" 行、choices[0].delta.content 以及 [DONE] 结束标记
   ========================================================================== */

(function () {
  'use strict';

  // 后端代理地址。前端由后端静态托管时使用相对路径即可。
  // 若前端通过 file:// 或其它端口独立打开，后端已开启 CORS，可改为：
  //   const API_BASE = 'http://127.0.0.1:3001';
  const API_BASE = '';
  const CHAT_ENDPOINT = `${API_BASE}/api/chat`;

  // -------------------------------------------------------------------------
  // DOM
  // -------------------------------------------------------------------------
  const messagesEl = document.getElementById('messages');
  const composerEl = document.getElementById('composer');
  const inputEl = document.getElementById('input');
  const sendBtn = document.getElementById('send-btn');
  const clearBtn = document.getElementById('clear-btn');
  const themeToggle = document.getElementById('theme-toggle');
  const themeIcon = document.getElementById('theme-icon');
  const themeText = document.getElementById('theme-text');

  const temperatureEl = document.getElementById('temperature');
  const temperatureValue = document.getElementById('temperature-value');
  const maxTokensEl = document.getElementById('max-tokens');
  const maxTokensValue = document.getElementById('max-tokens-value');
  const systemPromptEl = document.getElementById('system-prompt');
  const thinkingModeEl = document.getElementById('thinking-mode');

  const statusDot = document.getElementById('status-dot');
  const statusText = document.getElementById('status-text');

  // -------------------------------------------------------------------------
  // 状态
  // -------------------------------------------------------------------------
  /** 完整的多轮对话上下文：{ role: 'system' | 'user' | 'assistant', content: string }[] */
  let conversation = [];
  let isGenerating = false;

  // -------------------------------------------------------------------------
  // 工具函数
  // -------------------------------------------------------------------------
  function setStatus(type, text) {
    statusDot.classList.remove('is-ok', 'is-busy', 'is-error');
    if (type) statusDot.classList.add(type);
    statusText.textContent = text;
  }

  function autoResize() {
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(inputEl.scrollHeight, 180)}px`;
  }

  // -------------------------------------------------------------------------
  // Markdown 渲染
  // 思路：先把原始文本整段转义为纯文本，再基于转义后的字符串解析 Markdown，
  // 只插入我们自己生成的标签，因此模型/用户输出的 HTML 与脚本都不会被执。
  // 支持：标题、加粗、斜体、有序/无序列表、引用、分割线、行内代码、围栏代码块。
  // -------------------------------------------------------------------------
  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** 行内元素：行内代码、加粗、斜体（入参必须是已转义文本） */
  function renderInline(text) {
    return text
      .replace(/`([^`\n]+)`/g, (m, code) => `<code class="inline-code">${code}</code>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_]+)__/g, '<strong>$1</strong>')
      .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
      .replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_/g, '$1<em>$2</em>');
  }

  /** 渲染单个围栏代码块（带语言标识与复制按钮） */
  function renderCodeBlock(lang, code) {
    const label = escapeHtml(lang || 'text');
    return (
      '<div class="code-block">' +
      '<div class="code-block__header">' +
      `<span class="code-block__lang">${label}</span>` +
      '<button class="code-block__copy" type="button" data-copy>复制</button>' +
      '</div>' +
      `<pre class="code-block__pre"><code>${code}</code></pre>` +
      '</div>'
    );
  }

  /**
   * 将 Markdown 文本渲染为安全的 HTML 字符串。
   * @param {string} src
   * @returns {string}
   */
  function renderMarkdown(src) {
    const escaped = escapeHtml(src || '');

    // 1) 先抽出围栏代码块，避免其内部符号被当作 Markdown 解析。
    //    未闭合的围栏（流式输出过程中）按“到文本结尾”处理，避免排版错乱。
    const codeBlocks = [];
    const text = escaped.replace(
      /```([\w+#.-]*)\r?\n([\s\S]*?)(?:```|$)/g,
      (m, lang, code) => {
        const idx = codeBlocks.length;
        codeBlocks.push({ lang, code: code.replace(/\n$/, '') });
        return `\u0000CODEBLOCK${idx}\u0000`;
      }
    );

    const lines = text.split('\n');
    const out = [];
    let paragraph = [];

    const flushParagraph = () => {
      if (!paragraph.length) return;
      out.push(`<p>${renderInline(paragraph.join('<br>'))}</p>`);
      paragraph = [];
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      // 代码块占位符
      const codeMatch = line.match(/^\u0000CODEBLOCK(\d+)\u0000$/);
      if (codeMatch) {
        flushParagraph();
        const block = codeBlocks[Number(codeMatch[1])];
        out.push(renderCodeBlock(block.lang, block.code));
        i++;
        continue;
      }

      // 分割线
      if (/^\s{0,3}([-*_])\s*(\1\s*){2,}$/.test(line)) {
        flushParagraph();
        out.push('<hr>');
        i++;
        continue;
      }

      // 标题
      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
      if (heading) {
        flushParagraph();
        const level = heading[1].length;
        out.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
        i++;
        continue;
      }

      // 引用（注意：'&gt;' 是转义后的 '>'）
      if (/^\s{0,3}&gt;\s?/.test(line)) {
        flushParagraph();
        const buf = [];
        while (i < lines.length && /^\s{0,3}&gt;\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s{0,3}&gt;\s?/, ''));
          i++;
        }
        out.push(`<blockquote>${renderInline(buf.join('<br>'))}</blockquote>`);
        continue;
      }

      // 无序列表
      if (/^\s{0,3}[-*+]\s+/.test(line)) {
        flushParagraph();
        const buf = [];
        while (i < lines.length && /^\s{0,3}[-*+]\s+/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s{0,3}[-*+]\s+/, ''));
          i++;
        }
        out.push(`<ul>${buf.map((t) => `<li>${renderInline(t)}</li>`).join('')}</ul>`);
        continue;
      }

      // 有序列表
      if (/^\s{0,3}\d+[.)]\s+/.test(line)) {
        flushParagraph();
        const buf = [];
        while (i < lines.length && /^\s{0,3}\d+[.)]\s+/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s{0,3}\d+[.)]\s+/, ''));
          i++;
        }
        out.push(`<ol>${buf.map((t) => `<li>${renderInline(t)}</li>`).join('')}</ol>`);
        continue;
      }

      // 空行
      if (/^\s*$/.test(line)) {
        flushParagraph();
        i++;
        continue;
      }

      // 普通段落
      paragraph.push(line);
      i++;
    }
    flushParagraph();

    return out.join('');
  }

  /** 复制文本到剪贴板（优先使用 Clipboard API，降级到 execCommand） */
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve();
        else reject(new Error('复制失败'));
      } catch (err) {
        reject(err);
      }
    });
  }

  /** 把规范化的消息渲染到界面（用于清空后重建 / 恢复） */
  function renderMessages() {
    messagesEl.innerHTML = '';
    const visible = conversation.filter((m) => m.role !== 'system');
    if (visible.length === 0) {
      renderEmptyState();
      return;
    }
    visible.forEach((m) => {
      appendMessage(m.role === 'user' ? 'user' : 'ai', m.content);
    });
  }

  function renderEmptyState() {
    messagesEl.innerHTML = `
      <div class="empty-state">
        <h2>开始对话</h2>
        <p>在下方输入消息，与本地模型开始聊天。</p>
      </div>`;
  }

  /**
   * 新增一条消息气泡。
   * @param {'user'|'ai'} role
   * @param {string} content
   * @returns {HTMLElement} 气泡正文元素（便于流式追加）
   */
  function appendMessage(role, content) {
    const empty = messagesEl.querySelector('.empty-state');
    if (empty) empty.remove();

    const wrap = document.createElement('div');
    wrap.className = `message message--${role}`;

    const avatar = document.createElement('div');
    avatar.className = 'message__avatar';
    avatar.textContent = role === 'user' ? '🙂' : '🤖';

    const body = document.createElement('div');
    body.className = 'message__body';

    const bubble = document.createElement('div');
    bubble.className = 'message__bubble';
    const text = content || '';
    if (role === 'user') {
      // 用户消息：纯文本渲染（已由 textContent 自动转义），保留换行
      bubble.textContent = text;
    } else {
      // AI 消息：Markdown 渲染
      bubble.classList.add('message__bubble--markdown');
      bubble.innerHTML = renderMarkdown(text);
    }

    body.appendChild(bubble);
    wrap.appendChild(avatar);
    wrap.appendChild(body);
    messagesEl.appendChild(wrap);

    scrollToBottom();
    return bubble;
  }

  /**
   * 新增一条 AI 消息气泡（含可折叠的“思考过程”区域，用于思考型模型）。
   * @returns {{wrap: HTMLElement, bubble: HTMLElement, reasoning: HTMLElement, reasoningBody: HTMLElement, reasoningHeader: HTMLElement}}
   */
  function appendAiMessage() {
    const empty = messagesEl.querySelector('.empty-state');
    if (empty) empty.remove();

    const wrap = document.createElement('div');
    wrap.className = 'message message--ai';

    const avatar = document.createElement('div');
    avatar.className = 'message__avatar';
    avatar.textContent = '🤖';

    const body = document.createElement('div');
    body.className = 'message__body';

    const reasoning = document.createElement('div');
    reasoning.className = 'message__reasoning';
    reasoning.hidden = true;

    const reasoningHeader = document.createElement('button');
    reasoningHeader.type = 'button';
    reasoningHeader.className = 'reasoning__header';
    reasoningHeader.textContent = '💭 思考中…';

    const reasoningBody = document.createElement('div');
    reasoningBody.className = 'reasoning__body';

    reasoning.appendChild(reasoningHeader);
    reasoning.appendChild(reasoningBody);

    const bubble = document.createElement('div');
    bubble.className = 'message__bubble message__bubble--markdown';

    body.appendChild(reasoning);
    body.appendChild(bubble);
    wrap.appendChild(avatar);
    wrap.appendChild(body);
    messagesEl.appendChild(wrap);

    reasoningHeader.addEventListener('click', () => {
      reasoning.classList.toggle('is-open');
    });

    scrollToBottom();
    return { wrap, bubble, reasoning, reasoningBody, reasoningHeader };
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // -------------------------------------------------------------------------
  // SSE 流式解析
  // -------------------------------------------------------------------------
  /**
   * 发起一次流式聊天请求，逐 token 渲染。
   * @param {{bubble: HTMLElement, reasoning: HTMLElement, reasoningBody: HTMLElement, reasoningHeader: HTMLElement}} msg
   * @returns {Promise<string>} 模型完整回复
   */
  async function streamChat(msg) {
    const { bubble, reasoning, reasoningBody, reasoningHeader } = msg;
    let fullText = '';
    let sawContent = false;

    // 流式渲染节流：把多次 token 更新合并到每一帧执行（requestAnimationFrame），
    // 避免每个 token 都重建一次 Markdown DOM 导致闪烁与排版抖动。
    let renderScheduled = false;
    function renderNow() {
      renderScheduled = false;
      bubble.innerHTML = renderMarkdown(fullText);
      scrollToBottom();
    }
    function scheduleRender() {
      if (renderScheduled) return;
      renderScheduled = true;
      requestAnimationFrame(renderNow);
    }

    /** 处理单个 delta 分片 */
    function applyDelta(delta) {
      if (!delta) return;

      // 部分模型（如 Qwen3 系列思考模型）会先流式输出 reasoning_content，
      // 将其展示在可折叠的“思考过程”区域，避免主气泡长时间为空。
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        reasoning.hidden = false;
        reasoning.classList.add('is-open');
        reasoningBody.textContent += delta.reasoning_content;
        scrollToBottom();
      }

      // 规范要求：解析 choices[0].delta.content 作为正式回复
      if (typeof delta.content === 'string' && delta.content) {
        if (!sawContent) {
          sawContent = true;
          // 正式回复开始后，自动收起思考过程
          reasoning.classList.remove('is-open');
          if (!reasoning.hidden) reasoningHeader.textContent = '💭 思考过程';
        }
        fullText += delta.content;
        scheduleRender();
      }
    }

    const payload = {
      messages: conversation,
      temperature: Number(temperatureEl.value),
      max_tokens: Number(maxTokensEl.value),
      stream: true,
    };

    // 思考型模型：未勾选“启用思考模式”时，显式请求关闭思考，
    // 后端会透传为 chat_template_kwargs: { enable_thinking: false }
    if (!thinkingModeEl.checked) {
      payload.enable_thinking = false;
    }

    const response = await fetch(CHAT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    // 后端在出错时返回 JSON（非 2xx）
    if (!response.ok) {
      let message = `请求失败 (HTTP ${response.status})`;
      try {
        const data = await response.json();
        if (data && data.error) message = data.error;
      } catch (_) {
        /* 忽略解析错误，使用默认信息 */
      }
      throw new Error(message);
    }

    if (!response.body) {
      throw new Error('当前浏览器不支持流式读取响应');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');

    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // 流式解码（stream: true 以正确处理多字节 UTF-8 字符被切断的情况）
      buffer += decoder.decode(value, { stream: true });

      // SSE 事件以换行分隔，逐行处理；保留最后可能不完整的片段
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;

        // 取出 "data:" 之后的内容
        const data = line.slice(5).trim();

        // 结束标记
        if (data === '[DONE]') {
          renderNow();
          return fullText;
        }

        // 解析 JSON，提取 choices[0].delta
        try {
          const json = JSON.parse(data);
          const delta = json.choices && json.choices[0] && json.choices[0].delta;
          applyDelta(delta);
        } catch (_) {
          // 忽略无法解析的行（例如注释或心跳）
        }
      }
    }

    // 处理残余缓冲
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const data = tail.slice(5).trim();
      if (data && data !== '[DONE]') {
        try {
          const json = JSON.parse(data);
          const delta = json.choices && json.choices[0] && json.choices[0].delta;
          applyDelta(delta);
        } catch (_) {
          /* ignore */
        }
      }
    }

    // 流结束（无 [DONE] 时）也做一次最终渲染
    renderNow();
    return fullText;
  }

  // -------------------------------------------------------------------------
  // 发送流程
  // -------------------------------------------------------------------------
  async function handleSend() {
    if (isGenerating) return;

    const text = inputEl.value.trim();
    if (!text) return;

    // 1) 首次发送且填写了 System Prompt 时，写入上下文
    const sysPrompt = systemPromptEl.value.trim();
    if (sysPrompt && !conversation.some((m) => m.role === 'system')) {
      conversation.push({ role: 'system', content: sysPrompt });
    }

    // 2) 记录用户消息并渲染
    conversation.push({ role: 'user', content: text });
    appendMessage('user', text);

    // 3) 清空输入框
    inputEl.value = '';
    autoResize();

    // 4) 创建 AI 气泡并开始流式生成
    isGenerating = true;
    sendBtn.disabled = true;
    setStatus('is-busy', '生成中…');

    const aiMsg = appendAiMessage();
    aiMsg.bubble.classList.add('is-streaming');

    try {
      const reply = await streamChat(aiMsg);
      aiMsg.bubble.classList.remove('is-streaming');
      conversation.push({ role: 'assistant', content: reply });
      setStatus('is-ok', '就绪');
    } catch (err) {
      aiMsg.bubble.classList.remove('is-streaming');
      aiMsg.wrap.classList.add('message--error');
      aiMsg.bubble.textContent = `⚠️ 出错：${err.message || '未知错误'}`;
      setStatus('is-error', '请求失败');
    } finally {
      isGenerating = false;
      sendBtn.disabled = false;
      inputEl.focus();
    }
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------
  composerEl.addEventListener('submit', (e) => {
    e.preventDefault();
    handleSend();
  });

  inputEl.addEventListener('input', autoResize);

  inputEl.addEventListener('keydown', (e) => {
    // Enter 发送，Shift + Enter 换行
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleSend();
    }
  });

  // 代码块一键复制（事件委托，兼容流式输出时的重新渲染）
  messagesEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.code-block__copy');
    if (!btn) return;
    const block = btn.closest('.code-block');
    const codeEl = block ? block.querySelector('code') : null;
    if (!codeEl) return;

    copyText(codeEl.textContent).then(
      () => {
        btn.textContent = '已复制';
        btn.classList.add('is-copied');
        setTimeout(() => {
          btn.textContent = '复制';
          btn.classList.remove('is-copied');
        }, 1500);
      },
      () => {
        btn.textContent = '复制失败';
        setTimeout(() => {
          btn.textContent = '复制';
        }, 1500);
      }
    );
  });

  clearBtn.addEventListener('click', () => {
    if (isGenerating) return;
    if (conversation.length === 0) return;
    conversation = [];
    renderMessages();
    setStatus(null, '就绪');
  });

  // 参数滑块实时显示
  temperatureEl.addEventListener('input', () => {
    temperatureValue.textContent = Number(temperatureEl.value).toFixed(2);
  });
  maxTokensEl.addEventListener('input', () => {
    maxTokensValue.textContent = maxTokensEl.value;
  });

  // 主题切换
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    if (theme === 'dark') {
      themeIcon.textContent = '☀️';
      themeText.textContent = '浅色';
    } else {
      themeIcon.textContent = '🌙';
      themeText.textContent = '深色';
    }
    try {
      localStorage.setItem('llm-chat-theme', theme);
    } catch (_) {
      /* ignore */
    }
  }

  themeToggle.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    applyTheme(current === 'dark' ? 'light' : 'dark');
  });

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------
  function init() {
    // 恢复主题
    let savedTheme = 'light';
    try {
      savedTheme = localStorage.getItem('llm-chat-theme') || 'light';
    } catch (_) {
      /* ignore */
    }
    applyTheme(savedTheme);

    // 滑块初始显示
    temperatureValue.textContent = Number(temperatureEl.value).toFixed(2);
    maxTokensValue.textContent = maxTokensEl.value;

    renderMessages();
    setStatus(null, '就绪');
    autoResize();
    inputEl.focus();
  }

  init();
})();
