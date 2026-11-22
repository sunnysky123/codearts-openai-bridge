# CodeArts → OpenAI API Bridge

把华为云 CodeArts 的模型网关包装成 **OpenAI Responses API + Chat Completions API** 兼容接口。

**纯 HTTP 实现，零第三方依赖，不需要任何二进制文件**，可以直接跑在云函数、容器、Serverless 环境里。

```bash
export CODEARTS_CLI_AK="..." CODEARTS_CLI_SK="..." BRIDGE_API_KEY="$(openssl rand -hex 24)"
npm start
```

---

## 为什么不用 CLI 了

上一版是启动 `codearts` 子进程再解析它的输出。CLI 是 183MB 的 Bun 单文件二进制，**云函数环境无法执行外部二进制**，所以改成直接复刻 CLI 发出的 HTTP 请求。

复刻过程中确认了四件事，都写进了 `src/upstream.js`：

| 事项 | 结论 |
|---|---|
| 上游地址 | `https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions` |
| 请求体 | **明文标准 OpenAI JSON**，日志里那个「SM4-GCM 加密」只在 key-exchange 成功时启用，服务端接受明文 |
| 认证 | 华为云 APIG 的 `SDK-HMAC-SHA256` **三段式**签名，AK/SK 直接可用 |
| 响应 | 标准 SSE chunk，末尾带 `usage` |

体积从 183MB 降到 **156KB**，单次请求从 6–10 秒降到 **2 秒左右**（省掉了 CLI 冷启动）。

---

## 快速开始

```bash
# 1. 配置
cp .env.example .env   # 填入 AK/SK 和 BRIDGE_API_KEY
# 或者直接导出环境变量

# 2. 自检（--live 会真发一次对话）
npm run doctor -- --live

# 3. 启动
npm start
# → http://127.0.0.1:8787
```

启动前会校验 AK/SK 与 `BRIDGE_API_KEY`，缺失时打印指引并退出（退出码 1），不会静默启动。

## 接口

Base URL 是 `http://<host>:<BRIDGE_PORT>/v1`，**`/v1` 必须带上**。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/responses` | Responses API，流式 / 非流式 |
| GET | `/v1/responses/:id` | 回放 |
| DELETE | `/v1/responses/:id` | 删除会话 |
| GET | `/v1/responses/:id/input_items` | 查询输入 |
| POST | `/v1/chat/completions` | Chat Completions |
| GET | `/v1/models` | 模型列表 |
| GET | `/v1/info` | 运行信息（需鉴权） |
| GET | `/healthz` | 探活（免鉴权） |

```bash
curl http://127.0.0.1:8787/v1/responses \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input":"你好"}'
```

用官方 SDK：

```js
import OpenAI from 'openai';
const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.BRIDGE_API_KEY,   // 注意是 BRIDGE_API_KEY，不是 AK/SK
});

const r = await client.responses.create({ model: 'glm-5.3', input: '你好' });
console.log(r.output_text);
```

注意两个 API 的入参差异，写错了会 400：

- `/v1/responses` 用 `input`
- `/v1/chat/completions` 用 `messages`

### 支持的模型

`speed`（智速模式，默认）、`glm-5.2`、`glm-5.3`、`glm-5.3-flash`、`deepseek-v4.1-flash`、`deepseek-v4.1-flash-1017`、`kimi-k3`、`kimi-k3.1-pro`、`openpangu-2.0-flash`、`openpangu-2.0-pro`、`openpangu-2.1-pro`。

模型名大小写不敏感，`huaweicloud-maas/glm-5.3` 这种带前缀的写法也认。传 `gpt-4o` 这类未知名字会回落到默认模型，保证任意客户端开箱可用。

---

## 云函数部署

关键只有一点：**监听地址必须是 `0.0.0.0`**，否则平台探活和外部调用都连不上（默认 `127.0.0.1` 只监听回环）。

```bash
BRIDGE_HOST=0.0.0.0 BRIDGE_PORT=8080 npm start
```

各平台的注意点：

| 平台 | 入口 | 说明 |
|---|---|---|
| 阿里云函数计算 | `node scripts/start.js` | 注入的 `PORT` 不会被自动采用，需要 `BRIDGE_PORT=$PORT`（或写死 9000 并配置端口） |
| 腾讯云 SCF | `node scripts/start.js` | Web 函数需开启「响应集成」，SSE 流式建议直接用容器服务 |
| 华为云 FunctionGraph | `node scripts/start.js` | 同上，注意函数超时时间要大于单次生成耗时 |
| AWS Lambda | 需适配层 | Lambda 不支持常驻端口，建议用 Function URL 的流式响应模式 |
| 容器 / ECS | `npm start` | 无特殊要求 |

三个容易踩的坑：

1. **出网白名单**：需要能访问 `snap-access.cn-north-4.myhuaweicloud.com:443`。首次部署先 `npm run doctor`，它会做 DNS 解析和真实调用。
2. **超时**：平台函数超时（常见 60s / 300s）要大于模型生成时间，长文本容易被截断。同步调大 `CODEARTS_TIMEOUT_MS` 和平台超时。
3. **冷启动**：`previous_response_id` 的会话历史存在进程内存里，云函数缩容到 0 后就丢了，续接会返回 400。需要多轮稳定的场景，请自行把 history 落到 Redis/数据库。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK` | — | **必填**，上游 AK/SK |
| `BRIDGE_API_KEY` | — | **必填**，入站 Bearer token，逗号分隔可配多个 |
| `BRIDGE_PORT` | `8787` | 监听端口，`0` 为随机 |
| `BRIDGE_HOST` | `127.0.0.1` | 监听地址，对外服务用 `0.0.0.0` |
| `CODEARTS_DEFAULT_MODEL` | `speed` | 默认模型 |
| `CODEARTS_MODELS` | 内置 11 个 | 可选模型列表 |
| `CODEARTS_TIMEOUT_MS` | `300000` | 单次请求超时 |
| `BRIDGE_MAX_CONCURRENCY` | `3` | 并发上限（受上游会话数限制） |
| `BRIDGE_MAX_HISTORY_TURNS` | `40` | 多轮保留条数 |
| `CODEARTS_MAX_TOKENS` | `0` | 最大输出 token，0 不限 |
| `BRIDGE_LOG_LEVEL` | `info` | debug / info / warn / error |
| `BRIDGE_ALLOW_NO_AUTH` | 关闭 | 置 `1` 允许无 token 访问，仅本地调试 |
| `BRIDGE_SESSION_TTL_MS` | `43200000` | 会话历史保留时长（12h），最小生效 1s |
| `BRIDGE_MAX_SESSIONS` | `2000` | 会话历史上限，超量淘汰最旧 |

上游地址可用 `CODEARTS_API_HOST` / `CODEARTS_API_PATH` 覆盖，换区域时改这里。

---

## 实现要点（维护必读）

### 签名：三段式 + 尾斜杠

```
canonicalRequest =
  METHOD\n
  /api/v2/chat/completions/        ← 每段 URL 编码后必须补尾斜杠
  <canonicalQueryString>\n         ← 空查询串也要占位
  <k1:v1\n k2:v2\n ...>\n
  <k1;k2;...>\n
  <sha256(body)>

stringToSign = "SDK-HMAC-SHA256\n" + X-Sdk-Date + "\n" + sha256hex(canonicalRequest)
Authorization = SDK-HMAC-SHA256 Access=<AK>, SignedHeaders=<...>, Signature=<...>
```

两个细节最容易错：

- **`content-type` 不能参与签名**（真实请求的 SignedHeaders 里没有它），但发送时必须有
- **`host` 只能出现一次**，大小写重复会导致签名与发送的头不一致

`src/upstream.js` 里的 `signHeaders()` 用抓包得到的真实请求做过逐字节离线验签，签名值与服务端完全一致。

### 会话并发上限 3

上游按 `user-session-id` 计并发，超过 3 个活动会话就返回：

```json
{"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)..."}
```

所以每个请求结束后必须释放：

```
PUT /snap-manager/v1/chat-session/heartbeat?status=idle
user-session-id: <刚用完的会话>
```

`runUpstream()` 在返回前 `await releaseSession()`，否则紧跟其后的请求会占不到槽位。实测 6 个并发请求可全部成功。

### 其他

- **`client-ip` 头不校验**，可填任意值，云函数无需探测出口 IP
- **模型无权调用**时上游返回 200 + `{"error_code":"TM.000010051"}`，需要从 200 里识别业务错误
- **AK 错误**时 APIG 返回 503 `APIG.0613`（不是 401），已做映射提示
- **只接受 `text/event-stream`**：上游若返回 `application/json` 或 `text/plain`，一律判失败，避免「200 但内容为空」的静默错误
- **输出被 `max_tokens` 截断**时上报 `status: "incomplete"` + `incomplete_details.reason: "max_output_tokens"`；请求超时上报 `reason: "timeout"`。`/v1/chat/completions` 用 `finish_reason: "length"` 表达同一语义
- **SSE 尾部残留**：上游最后一行可能没有换行符，解析时会在流结束时消费缓冲区，避免回答结尾被截断
- **`system` 消息始终置顶**：`previous_response_id` 续接时，新请求的 `instructions` 会替换旧 system 并保持在列表首位
- **工具调用**：`tools` / `tool_choice` / `parallel_tool_calls` 会转发上游；流式 `delta.tool_calls` 按 `index` 分片累积（含并行多工具），结束后统一转成 `function_call`。`arguments` 始终以 JSON 字符串返回，符合 OpenAI 规范
- **`tools` 格式自动归一化**：上游只接受 Chat Completions 的嵌套结构 `{type:'function', function:{name,...}}`。Responses API 的扁平写法 `{type:'function', name, ...}` 会被自动转换；缺少 `name` 或 `function` 为空的项会被丢弃（否则上游报 `Tool function cannot empty`）；`web_search_preview` 等内置工具原样透传

---

## 测试

```bash
# 零依赖冒烟测试（14 项：鉴权、事件序列、多轮、错误处理）
BRIDGE_URL=http://127.0.0.1:8787 BRIDGE_API_KEY=xxx npm run smoke

# 官方 SDK 兼容测试（需先 npm i openai，5 项）
BRIDGE_URL=http://127.0.0.1:8787 BRIDGE_API_KEY=xxx npm run test:sdk
```

实测结果：冒烟 14/14 通过，官方 `openai` SDK 5/5 通过（`responses.create` 非流式、流式 9 种事件、`previous_response_id` 续接、`chat.completions.create` 流式/非流式）。

## 目录结构

```
├── src/
│   ├── server.js            HTTP 路由与生命周期
│   ├── upstream.js          ★ 上游协议：签名、请求、SSE 解析、会话释放
│   ├── messages.js          Responses input → messages（含历史裁剪）
│   ├── response-builder.js  CLI/上游事件 → Responses 对象与事件流
│   ├── auth.js              入站 Bearer 鉴权（常量时间比较）
│   ├── config.js            配置与模型解析
│   ├── store.js             previous_response_id → history 映射
│   └── routes/              responses.js / chat.js
├── scripts/
│   ├── start.js             启动入口（含环境校验）
│   ├── doctor.js            自检（DNS、端口、真实调用）
│   └── ansi.js              终端着色（start / doctor 共用）
└── test/
    ├── smoke.mjs            零依赖冒烟
    └── sdk-compat.mjs       官方 SDK 兼容
```

## 已知限制

- **没有服务端工具执行**：桥接会把客户端的 `tools` / `tool_choice` / `parallel_tool_calls` 原样转发给上游，并正确回传 `tool_calls`（Chat Completions）与 `function_call`（Responses）。但**工具本身由客户端执行**——桥接不做文件读写或命令执行。历史消息里的 `tool_calls` / `tool` 结果会转成文本回灌，供模型理解上下文
- **不支持图片**：图片输入降级为文本占位符
- **鉴权只有 Bearer**：没有限流和配额，对公网提供服务建议前面套一层反向代理做 TLS 和限流
- **历史在内存**：重启即失效，多实例部署需要外部存储
