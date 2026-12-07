# CodeArts → OpenAI API Bridge

把华为云 CodeArts 的模型网关包装成 **OpenAI Chat Completions API** 兼容接口。

上游只支持 Chat Completions 语义，因此这里不再提供 Responses API——把 Responses 的 `input` / `previous_response_id` 转成 chat 消息会丢失工具调用、推理项等细节。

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

### 每日签到

```bash
npm run checkin
```

领取华为云 CodeArts 的「每日签到」类活动积分。使用与对话相同的 AK/SK 签名调用上游活动接口（`/v1/ops/delivery` → `claim` → `confirm`）：

- 上游活动 ID 会随运营更换（早期 ID 1 已失效），因此完全按上游返回活动标题中的「每日签到」识别，不硬编码任何活动 ID
- 只领取每日签到活动，**不参与新用户注册、学生认证、邀请等其他活动**（即使标题含「签到」但带「新用户/注册/认证」等词也排除）
- 资格、金额、每日刷新均以上游返回为准：可领取时先 `claim` 再 `confirm`；已领取未确认只补 `confirm`，不会重复领取
- 已完成、无资格或暂不可领取会在输出中说明；全部处理完毕退出码为 0，存在失败项为 1

可配合系统计划任务（cron / 任务计划程序）每天执行一次。

## 接口

Base URL 是 `http://<host>:<BRIDGE_PORT>/v1`，**`/v1` 必须带上**。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | Chat Completions，流式 / 非流式 |
| GET | `/v1/models` | 模型列表 |
| GET | `/v1/info` | 运行信息（需鉴权） |
| GET | `/healthz` | 探活（免鉴权） |

`/chat/completions`（不带 `/v1`）也可用。

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}]}'
```

用官方 SDK：

```js
import OpenAI from 'openai';
const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.BRIDGE_API_KEY,   // 注意是 BRIDGE_API_KEY，不是 AK/SK
});

const r = await client.chat.completions.create({
  model: 'glm-5.3',
  messages: [{ role: 'user', content: '你好' }],
});
console.log(r.choices[0].message.content);
```

### 支持的模型

`deepseek-v4.1-flash-1017`（默认）、`speed`（智速模式）、`glm-5.2`、`glm-5.3`、`glm-5.3-flash`、`deepseek-v4.1-flash`、`kimi-k3`、`kimi-k3.1-pro`、`openpangu-2.0-flash`、`openpangu-2.0-pro`、`openpangu-2.1-pro`。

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
3. **多轮历史**：桥接完全无状态，多轮由客户端在 `messages` 里带全量历史，因此云函数缩容到 0 也不会丢上下文，无需外部存储。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK` | — | **必填**，上游 AK/SK |
| `BRIDGE_API_KEY` | — | **必填**，入站 Bearer token，逗号分隔可配多个 |
| `BRIDGE_PORT` | `8787` | 监听端口，`0` 为随机 |
| `BRIDGE_HOST` | `127.0.0.1` | 监听地址，对外服务用 `0.0.0.0` |
| `CODEARTS_DEFAULT_MODEL` | `deepseek-v4.1-flash-1017` | 默认模型 |
| `CODEARTS_MODELS` | 内置 11 个 | 可选模型列表 |
| `CODEARTS_TIMEOUT_MS` | `300000` | 单次请求超时 |
| `BRIDGE_MAX_CONCURRENCY` | `3` | 并发上限（受上游会话数限制） |
| `CODEARTS_MAX_TOKENS` | `0` | 最大输出 token，0 不限 |
| `BRIDGE_LOG_LEVEL` | `info` | debug / info / warn / error |
| `BRIDGE_ALLOW_NO_AUTH` | 关闭 | 置 `1` 允许无 token 访问，仅本地调试 |
| `BRIDGE_VISION_PASSTHROUGH` | 关闭 | 置 `1` 后图片分片原样透传（需上游模型支持视觉） |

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
- **完全信任客户端 `messages`**：不裁剪历史、不重排消息、不丢弃空内容消息；非法 `role`、`tool` 消息缺失 `tool_call_id`、`tool_calls` 缺失 `function.name` 会直接返回 400
- **输出被 `max_tokens` 截断**时上报 `finish_reason: "length"`；请求超时且已有部分输出时同样按 `length` 收尾，并额外返回 `bridge_incomplete: "timeout"`（`max_tokens` 截断时为 `"max_tokens"`）以便区分
- **SSE 尾部残留**：上游最后一行可能没有换行符，解析时会在流结束时消费缓冲区，避免回答结尾被截断
- **工具调用**：`tools` / `tool_choice` / `parallel_tool_calls` 会转发上游；流式 `tool_calls` 按 `index` 逐片下发，非流式汇总成完整数组。`arguments` 始终以 JSON 字符串返回，符合 OpenAI 规范
- **工具历史结构化透传**：`assistant.tool_calls` 和 `role: "tool"` + `tool_call_id` 原样转发，不再压平成文本，多轮工具调用可正确配对；旧版 `role: "function"` 消息仍会转成文本承载
- **生成参数透传**：`temperature` / `top_p` / `max_tokens` / `max_completion_tokens`（映射为 `max_tokens`）/ `stop` / `presence_penalty` / `frequency_penalty` / `seed` / `logit_bias` / `user` / `response_format` 均会传给上游
- **`usage` 明细**：返回 `prompt_tokens_details.cached_tokens` 与 `completion_tokens_details.reasoning_tokens`
- **`reasoning_content`**：上游返回的推理内容会以 `message.reasoning_content`（非流式）和 `delta.reasoning_content`（流式）透传
- **`tools` 格式自动归一化**：上游只接受 Chat Completions 的嵌套结构 `{type:'function', function:{name,...}}`。兼容部分客户端使用的扁平写法 `{type:'function', name, ...}`；缺少 `name` 或 `function` 为空的项会被丢弃（否则上游报 `Tool function cannot empty`）；`web_search_preview` 等内置工具原样透传
- **视觉能力**：上游本身就是标准 OpenAI 协议，`content` 支持 `image_url` 分片，桥接只是默认把它压成了文本。置 `BRIDGE_VISION_PASSTHROUGH=1` 后：`image_url`（`string` 或 `{url, detail}`）原样透传，Responses 风格 `input_image` 改写成 `{type:'image_url', image_url:{url}}`（只有 `file_id` 的仍降级为占位文本），不含图片的消息仍收敛为纯文本；`assistant` / `tool` 消息始终走文本。是否真的能看图取决于所选上游模型

---

## 测试

```bash
# 纯逻辑 + 上游协议 + Chat 路由集成回归（无需启动服务、无需网络）
npm test

# 零依赖冒烟测试（18 项：鉴权、Chat 流式/非流式、工具调用、usage、参数校验、截断、错误处理）
BRIDGE_URL=http://127.0.0.1:8787 BRIDGE_API_KEY=xxx npm run smoke

# 官方 SDK 兼容测试（需先 npm i openai，3 项）
BRIDGE_URL=http://127.0.0.1:8787 BRIDGE_API_KEY=xxx npm run test:sdk
```

## 目录结构

```
├── src/
│   ├── server.js            HTTP 路由与生命周期
│   ├── upstream.js          ★ 上游协议：签名、请求、SSE 解析、会话释放
│   ├── messages.js          客户端 messages 规整（完全信任、不做裁剪）
│   ├── chat-builder.js      上游事件 → 文本 / 用量 / tool_calls
│   ├── auth.js              入站 Bearer 鉴权（常量时间比较）
│   ├── checkin.js           每日签到（活动积分 delivery/claim/confirm）
│   ├── config.js            配置与模型解析
│   ├── util.js              SSE、日志、并发信号量
│   └── routes/chat.js       /v1/chat/completions
├── scripts/
│   ├── start.js             启动入口（含环境校验）
│   ├── checkin.js           签到入口（npm run checkin）
│   ├── doctor.js            自检（DNS、端口、真实调用）
│   └── ansi.js              终端着色（start / doctor 共用）
└── test/
    ├── unit.mjs             纯逻辑回归
    ├── upstream.mjs         上游协议回归（mock fetch）
    ├── route.mjs            Chat 路由集成测试（mock 上游）
    ├── smoke.mjs            零依赖冒烟
    └── sdk-compat.mjs       官方 SDK 兼容
```

## 已知限制

- **没有服务端工具执行**：桥接会把客户端的 `tools` / `tool_choice` / `parallel_tool_calls` 原样转发给上游，并正确回传 `tool_calls`。但**工具本身由客户端执行**——桥接不做文件读写或命令执行。历史消息里的 `tool_calls` / `tool` 结果会以结构化形式透传
- **图片默认降级**：`image_url` / `input_image` 分片默认会被压成 `[image omitted: ...]` 文本占位符。设置 `BRIDGE_VISION_PASSTHROUGH=1` 后分片会原样透传（`input_image` 会被改写成 Chat Completions 的 `image_url` 结构），此时需确保所选上游模型支持视觉，否则上游会报错
- **不支持 `n > 1` 和 `logprobs`**：显式返回 400，而不是静默只返回一条或不返回 logprobs
- **鉴权只有 Bearer**：没有限流和配额，对公网提供服务建议前面套一层反向代理做 TLS 和限流
- **无状态**：多轮历史完全由客户端通过 `messages` 携带，桥接不保存会话，也不做历史裁剪
