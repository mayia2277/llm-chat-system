# LLM Chat System

一个完整的 LLM 聊天网页系统：前端使用原生 HTML / CSS / JavaScript 构建聊天界面，后端使用 Node.js + Express 作为代理服务，将请求转发到本地运行的 **llama.cpp** 服务（OpenAI 兼容接口）。

支持 **多轮对话**、**SSE 流式输出**、**temperature / max_tokens 参数调整**、**清空聊天记录** 以及 **深色 / 浅色主题切换**。

---

## 一、项目结构

```
llm-chat-system/
├── frontend/
│   ├── index.html      # 页面结构（顶栏 / 设置面板 / 聊天区 / 输入区）
│   ├── chat.js         # 前端逻辑：多轮上下文、SSE 流式解析、主题切换
│   └── styles.css      # 样式：深浅色主题、气泡布局、响应式
├── backend/
│   ├── server.js       # Express 代理服务（监听 3001，转发到 llama.cpp）
│   └── package.json    # 依赖与启动脚本
└── README.md
```

---

## 二、前置条件

1. **Node.js >= 18**（后端使用全局 `fetch` 与 `ReadableStream`，需要 Node 18 及以上）。
   验证：
   ```bash
   node -v
   ```
2. **本地已启动 llama.cpp 的 OpenAI 兼容服务，监听 `127.0.0.1:9931`**。

   示例（llama.cpp 的 `llama-server`）：
   ```bash
   llama-server -m /path/to/your-model.gguf --host 127.0.0.1 --port 9931
   ```
   > 注意：本项目**不包含任何模型权重**，需自行准备模型文件并启动服务。

   验证上游服务是否就绪：
   ```bash
   curl http://127.0.0.1:9931/v1/chat/completions \
     -H "Content-Type: application/json" \
     -d '{"model":"local-model","messages":[{"role":"user","content":"hi"}],"stream":false}'
   ```

---

## 三、启动步骤

### 1. 安装后端依赖

```bash
cd llm-chat-system/backend
npm install
```

### 2. 启动后端服务

```bash
npm start
```

启动成功后终端输出：

```
==============================================
  LLM Chat 后端代理服务已启动
  本地地址   : http://127.0.0.1:3001
  聊天接口   : POST http://127.0.0.1:3001/api/chat
  上游模型   : http://127.0.0.1:9931/v1/chat/completions
==============================================
```

### 3. 打开前端页面

后端已经静态托管了 `frontend/` 目录，直接访问：

```
http://127.0.0.1:3001/
```

---

## 四、配置项（环境变量，可选）

| 变量名             | 默认值                                   | 说明                                  |
| ------------------ | ---------------------------------------- | ------------------------------------- |
| `PORT`             | `3001`                                   | 后端监听端口                          |
| `LLAMA_BASE_URL`   | `http://127.0.0.1:9931`                  | llama.cpp 服务基础地址                |
| `UPSTREAM_TIMEOUT` | `120000`                                 | 上游请求超时时间（毫秒）              |

如需修改上游地址：

```bash
# PowerShell
$env:LLAMA_BASE_URL="http://127.0.0.1:9931"; npm start
```

---

## 五、接口说明

### POST `/api/chat`

**请求体（前端 → 后端）：**

```json
{
  "messages": [
    { "role": "system", "content": "你是一个有用的助手" },
    { "role": "user", "content": "你好" },
    { "role": "assistant", "content": "你好！有什么可以帮你的？" },
    { "role": "user", "content": "介绍一下自己" }
  ],
  "temperature": 0.7,
  "max_tokens": 512,
  "stream": true
}
```

- `messages`：必填，多轮对话上下文，每一轮为 `{ role, content }`（`role` 取值 `system` / `user` / `assistant`）。
- `temperature`：可选，范围 `0 ~ 1`，默认 `0.7`（后端会强制裁剪到该区间）。
- `max_tokens`：可选，默认 `512`（后端裁剪到 `1 ~ 8192`）。
- `stream`：前端固定发送 `true` 以启用流式输出。
- `enable_thinking`：可选。前端在**未勾选“启用思考模式”**时会发送 `enable_thinking: false`，后端将其透传为 `chat_template_kwargs: { "enable_thinking": false }`；不传时沿用模型服务默认行为（思考型模型默认开启思考）。

**响应（后端 → 前端，SSE 流）：**

响应头 `Content-Type: text/event-stream; charset=utf-8`，内容形如：

```
data: {"choices":[{"delta":{"content":"你"}}]}

data: {"choices":[{"delta":{"content":"好"}}]}

data: [DONE]
```

**错误响应（JSON）：**

| 场景                     | HTTP 状态码 | 返回                                  |
| ------------------------ | ----------- | ------------------------------------- |
| 参数不合法               | `400`       | `{ "error": "..." }`                  |
| 模型服务返回非 2xx       | `502`       | `{ "error": "...", "detail": "..." }` |
| 模型服务未启动 / 不可达  | `503`       | `{ "error": "...", "detail": "..." }` |
| 转发流式数据出错         | `500`       | `{ "error": "..." }`                  |

> 当本地 llama.cpp 服务未启动时，前端会看到明确的错误提示（“无法连接到模型服务，请确认本地 llama.cpp 服务已在 http://127.0.0.1:9931 启动”）。

---

## 六、SSE 解析实现要点（frontend/chat.js）

1. 使用 `fetch` 获取响应，通过 `response.body.getReader()` 获取可读流。
2. 使用 `TextDecoder('utf-8')` 逐块解码；调用 `decode(value, { stream: true })` 以正确处理被切分的多字节字符。
3. 按 `\n` 拆分缓冲区，逐行处理，仅处理以 `data:` 开头的行。
4. 对 `data:` 后的内容做 `JSON.parse`，读取 `choices[0].delta.content` 并追加到气泡。
5. 识别 `[DONE]` 结束标记，结束本次生成。
6. 每轮 `user` / `assistant` 消息都会写入 `conversation` 数组，下次请求携带完整上下文，实现多轮对话。

> 补充：部分思考型模型（如 Qwen3 系列）会先流式输出 `choices[0].delta.reasoning_content`，再输出 `choices[0].delta.content`。前端会把 `reasoning_content` 显示在可折叠的「思考过程」区域，正式回复仍以 `delta.content` 写入主气泡。若模型思考得不到收敛（始终没有 `content`），可在左侧设置中**取消勾选“启用思考模式”**以关闭思考。

---

## 七、常见问题

- **页面显示“无法连接到模型服务”**
  说明 `127.0.0.1:9931` 上的 llama.cpp 服务未启动或地址不对。请先启动 `llama-server`，或通过 `LLAMA_BASE_URL` 修改上游地址。

- **浏览器直接打开 `frontend/index.html`（file://）时请求失败**
  建议通过 `http://127.0.0.1:3001/` 访问（后端已托管静态文件）。若确实要独立打开，请把 `chat.js` 顶部的 `API_BASE` 改为 `'http://127.0.0.1:3001'`（后端已开启 CORS）。

- **没有流式效果，一次性返回全部内容**
  确认上游 llama.cpp 服务开启了 `stream` 支持；本项目前端固定发送 `stream: true`。

- **回复很慢或超时**
  可调大 `UPSTREAM_TIMEOUT` 环境变量；同时检查模型是否已完全加载。

- **AI 气泡长时间只有“思考过程”、始终没有正文（常见于 Qwen3 等思考型模型）**
  这类模型默认会先进行大量推理。请在左侧设置中**取消勾选“启用思考模式”**，或把 `max_tokens` 调大。

---

## 八、说明

- 本项目**不包含任何模型权重**，仅提供前后端代码；模型由用户自行通过 llama.cpp 加载。
- 前后端接口字段保持一致：`messages` / `temperature` / `max_tokens` / `stream` / `enable_thinking`。
