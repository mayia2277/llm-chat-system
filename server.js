/**
 * LLM Chat 后端代理服务
 *
 * 职责：
 *  - 监听 3001 端口
 *  - 提供 POST /api/chat 接口
 *  - 将前端请求转发到本地 llama.cpp 服务：
 *      http://127.0.0.1:9931/v1/chat/completions
 *  - 支持 stream: true，并把上游 SSE 流原样转发给前端
 *  - 配置 CORS 与 JSON 请求解析
 *  - 模型服务不可用时返回明确的错误提示
 */

const path = require('path');
const express = require('express');
const cors = require('cors');

const app = express();

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3001;
const LLAMA_BASE_URL =
  process.env.LLAMA_BASE_URL || 'http://127.0.0.1:9931';
const LLAMA_CHAT_ENDPOINT = `${LLAMA_BASE_URL}/v1/chat/completions`;

// 上游模型服务请求超时（毫秒）
const UPSTREAM_TIMEOUT = Number(process.env.UPSTREAM_TIMEOUT || 120000);

// ---------------------------------------------------------------------------
// 中间件
// ---------------------------------------------------------------------------
// 允许跨域，前端可直接以 file:// 或其它端口访问本服务
app.use(cors());

// 解析 JSON 请求体
app.use(express.json({ limit: '10mb' }));

// 静态托管前端页面（可选）：访问 http://127.0.0.1:3001/ 即可打开聊天界面
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// ---------------------------------------------------------------------------
// 请求参数校验与归一化
// ---------------------------------------------------------------------------
function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * 校验并归一化前端传入的聊天请求体。
 * @returns {{ ok: true, payload: object } | { ok: false, message: string }}
 */
function normalizeChatRequest(body) {
  const { messages, temperature, max_tokens, model } = body || {};

  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, message: 'messages 字段必须是非空数组' };
  }

  for (const msg of messages) {
    if (
      !msg ||
      typeof msg.role !== 'string' ||
      typeof msg.content !== 'string'
    ) {
      return {
        ok: false,
        message: 'messages 中每一项都必须包含字符串类型的 role 与 content',
      };
    }
  }

  const payload = {
    model: typeof model === 'string' && model ? model : 'local-model',
    messages,
    // temperature 约束到 [0, 1]
    temperature: clampNumber(temperature, 0, 1, 0.7),
    // max_tokens 约束到 [1, 8192]
    max_tokens: Math.round(clampNumber(max_tokens, 1, 8192, 512)),
    // 固定开启流式输出
    stream: true,
  };

  // 思考型模型（如 Qwen3 系列）支持：前端显式关闭思考时透传 chat_template_kwargs，
  // 否则沿用服务端默认行为（通常是开启思考）。
  if (body && body.enable_thinking === false) {
    payload.chat_template_kwargs = { enable_thinking: false };
  }

  return { ok: true, payload };
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', upstream: LLAMA_CHAT_ENDPOINT });
});

app.post('/api/chat', async (req, res) => {
  // 1) 参数校验
  const normalized = normalizeChatRequest(req.body);
  if (!normalized.ok) {
    return res.status(400).json({ error: normalized.message });
  }

  // 2) 向上游发起请求
  let upstream;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT);

  try {
    upstream = await fetch(LLAMA_CHAT_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(normalized.payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeoutId);
    // 连接失败：模型服务未启动 / 地址不可达 / 超时
    const reason =
      err && err.name === 'AbortError'
        ? '请求模型服务超时'
        : '无法连接到模型服务';
    console.error(`[proxy] ${reason}:`, err && err.message);

    if (!res.headersSent) {
      return res.status(503).json({
        error: `${reason}，请确认本地 llama.cpp 服务已在 ${LLAMA_BASE_URL} 启动`,
        detail: err && err.message,
      });
    }
    return res.end();
  }

  clearTimeout(timeoutId);

  // 3) 上游返回非 2xx
  if (!upstream.ok) {
    let detail = '';
    try {
      detail = await upstream.text();
    } catch (_) {
      /* ignore */
    }
    console.error(`[proxy] 模型服务返回错误 ${upstream.status}: ${detail}`);

    if (!res.headersSent) {
      return res.status(502).json({
        error: `模型服务返回错误 (HTTP ${upstream.status})`,
        detail,
      });
    }
    return res.end();
  }

  // 4) 转发 SSE 流
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // 关闭反向代理缓冲
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  // 客户端断开时中止上游读取
  let clientClosed = false;
  req.on('close', () => {
    clientClosed = true;
  });

  try {
    if (!upstream.body) {
      // 理论上不会发生，但兜底处理
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    const reader = upstream.body.getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (clientClosed) {
        await reader.cancel().catch(() => {});
        break;
      }
      // 原样转发字节流（保留 SSE 的 data: 行与 \n\n 分隔）
      res.write(Buffer.from(value));
    }

    res.end();
  } catch (err) {
    console.error('[proxy] 转发 SSE 流出错:', err && err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: '转发流式数据时发生错误' });
    } else {
      // 以标准的结束标记收尾，避免前端一直等待
      try {
        res.write('data: [DONE]\n\n');
      } catch (_) {
        /* ignore */
      }
      res.end();
    }
  }
});

// 兜底 404
app.use((req, res) => {
  res.status(404).json({ error: `未找到路由: ${req.method} ${req.originalUrl}` });
});

// 统一错误处理中间件
app.use((err, req, res, next) => {
  console.error('[server] 未捕获错误:', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).json({ error: '服务器内部错误', detail: err && err.message });
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
app.listen(PORT, () => {
  console.log('==============================================');
  console.log('  LLM Chat 后端代理服务已启动');
  console.log(`  本地地址   : http://127.0.0.1:${PORT}`);
  console.log(`  聊天接口   : POST http://127.0.0.1:${PORT}/api/chat`);
  console.log(`  上游模型   : ${LLAMA_CHAT_ENDPOINT}`);
  console.log('==============================================');
});
