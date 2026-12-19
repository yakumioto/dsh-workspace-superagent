# 钉钉 IM 能力调研（面向 dsh-workspace-superagent 多 IM 抽象）

调研日期：2026-12-19（Asia/Shanghai）。所有 URL 均于当日访问。
标注约定：
- **【官方确认】** = 阿里巴巴钉钉开放平台官方文档（open.dingtalk.com / help.dingtalk.io）或官方 SDK 源码/README 原文。
- **【官方SDK源码】** = npm `dingtalk-stream` 包内源码（2.1.6-beta.1）或官方 GitHub 仓库。
- **【未验证推断】** = 基于上述事实的推理或第三方资料，未经官方文档直接确认。

调研目标文件：`docs/research/dingtalk-im-capabilities.md`。

---

## 0. 结论摘要

1. 钉钉企业内部应用机器人是**唯一同时支持「单聊 + 内部群」且能接收消息**的机器人类型；自定义机器人只能单向发群消息、不能收消息、不能单聊。因此本项目必须使用「企业内部应用 + 机器人能力」。
2. 收消息推荐 **Stream 模式**：应用主动出站 WebSocket 到钉钉，**无需公网回调地址**；HTTP 回调则需要公网 HTTPS + 加签。两种模式下单条消息都会推送到统一回调，payload 结构近似。
3. 身份字段：回调中 `senderStaffId` 是发送者 userId（企业内部），`senderNick` 是昵称，`senderId` 是加密 ID；`conversationType`（1 单聊 / 2 群聊）与 `conversationId` 标识会话。主动查人可用 `topapi/v2/user/get` 取 `userid/unionid/name/title/dept_id_list` 等（需通讯录权限）。
4. 回复通道有三类：① 回调 payload 携带的 `sessionWebhook`（短期有效，见 `sessionWebhookExpiredTime`）；② 服务端 API `POST /v1.0/robot/groupMessages/send`（群聊）与 `POST /v1.0/robot/oToMessages/batchSend`（单聊）；③ 群自定义机器人 `POST https://oapi.dingtalk.com/robot/send`（仅群、单向）。回复 = 发送，被动回复和主动发送走同一接口体系。
5. 机器人是**应用级唯一身份**（全局唯一 robotCode）；第三方企业应用明确「每个第三方企业应用仅可创建 1 个第三方企业机器人」。企业内部应用是否可在一个应用下配多个机器人，官方未明确说明（见 §5）。
6. 本机 DSH 已带 `@deepseek-ai/dsh-dingtalk` 插件条目，但它只是把官方 `dws` CLI + skills 装进 DSH 的「CLI 连接器」（让 Agent 调命令行读数据、发消息），不是长驻的机器人消息监听通道；且本机当前**未安装**该包和 `dws` 可执行文件。飞书侧本机已装 `lark-cli`（`which lark-cli` 有结果），可用于飞书方向验证。

---

## 1. 机器人如何接收用户消息

### 1.1 两种模式

**来源**：https://open.dingtalk.com/document/dingstart/robot-receive-message.md （官方确认，2026-12-19 访问）

> "机器人接收消息的模式可以分为 Stream模式 和 HTTP 模式。"

| 维度 | Stream 模式（官方标注「推荐」） | HTTP 模式 |
|---|---|---|
| 连通方向 | 应用主动出站 WebSocket 连接钉钉网关 | 钉钉向应用配置的 HTTPS 地址 POST |
| 是否需要公网 | 需要**公网可访问的运行环境**（出站），但不需要公网回调 URL | 需要「公网可访问的本企业 HTTPS 服务地址」，并在开发者后台填写消息接收地址 |
| 配置位置 | 机器人配置 → 消息接收模式选 `Stream 模式` | 机器人配置 → 消息接收模式 `HTTP 模式` + 消息接收地址 |
| 支持机器人类型 | 企业内部应用机器人 | 企业内部应用机器人（同样可配） |
| 群自定义机器人 | **不支持接收任何消息**（仅单向 webhook 发送） | 同左 |
| 订阅主题（Stream 回调） | 机器人消息固定 topic：`/v1.0/im/bot/messages/get` | 由后台地址接收 |

**来源**：
- 接收消息：https://open.dingtalk.com/document/dingstart/robot-receive-message.md
- 配置机器人（含「消息接收模式」与「消息接收地址」字段、HTTP 模式需公网 HTTPS）：https://open.dingtalk.com/document/dingstart/configure-the-robot-application.md
- Stream 配置（配置 Stream 推送，包含与 HTTP 推送/SyncHTTP 的选择）：https://open.dingtalk.com/document/development/configure-stream-push.md
- 机器人类型（自定义机器人「仅支持群聊、不支持单聊」，且"仅支持发送消息的能力"）：https://open.dingtalk.com/document/dingstart/robot-application-overview.md

### 1.2 回调 payload（机器人收到消息时的字段）

**来源**：https://open.dingtalk.com/document/dingstart/robot-receive-message.md （官方确认）

Stream 模式下群内 @机器人示例（节选，已省略加密/脱敏值）：

```json
{
  "conversationId": "cid...==",
  "atUsers": [{"dingtalkId": "$:LWCP_v1:$..."}],
  "chatbotCorpId": "ding...",
  "chatbotUserId": "$:LWCP_v1:$...",
  "msgId": "msg...==",
  "senderNick": "小钉",
  "isAdmin": true,
  "senderStaffId": "452523285939877041",
  "sessionWebhookExpiredTime": 1695204671648,
  "createAt": 1695199269062,
  "senderCorpId": "ding...",
  "conversationType": "2",
  "senderId": "$:LWCP_v1:$...",
  "conversationTitle": "统一应用模型-测试群",
  "isInAtList": true,
  "sessionWebhook": "https://oapi.dingtalk.com/robot/sendBySession?session=...",
  "text": {"content": " 你好"},
  "robotCode": "ding1f...",
  "msgtype": "text"
}
```

关键字段（官方说明）：
- `conversationType`：`1` 单聊、`2` 群聊。
- `conversationId`：会话 ID；`conversationTitle`：群聊时的群标题。
- `senderStaffId`：「企业内部群中@该机器人的用户 ID」（即企业 userId）。
- `senderNick`：发送者昵称；`senderId`：加密的发送者 ID（文档注：「使用 senderStaffId，为发送者 userId 值」）。
- `msgId`：「加密的消息 ID，暂无使用场景，可忽略」。
- `sessionWebhook`：当前会话的 Webhook 地址；`sessionWebhookExpiredTime`：过期时间（毫秒时间戳）。
- `robotCode`：机器人编码；`msgtype`：消息类型（与发送消息类型同表）。
- `isInAtList`：是否在 @列表；`isAdmin`：是否管理员。
- HTTP 模式 payload 略有差异：`text.content` 被摊平为顶层 `content`，`atUsers[].staffId` 出现（Stream 示例的 `atUsers` 只有 `dingtalkId`）。

**未找到官方说明**：`msgId` 是否全局唯一、是否可用于幂等去重（官方原文写「暂无使用场景，可忽略」）。因此**不能**把 `msgId` 当作官方承诺的幂等键；见 §2.4 的 Stream `messageId` 与 §7 的约束。

### 1.3 Stream 模式 SDK

**Node SDK**：npm 包名 `dingtalk-stream`，版本 `2.1.6-beta.1`（本次调研时 npm registry 最新版本；包内含 `dist/index.{cjs,mjs}`、`dist/client.{cjs,mjs}`、`dist/constants.{cjs,mjs}` 及 `.d.ts`，依赖 `ws`、`axios`）。【官方SDK源码】

**其它语言官方 SDK**（官方确认）：
- Java：`com.dingtalk.open:app-stream-client`，文档示例版本 `1.3.7`（https://open.dingtalk.com/document/dingstart/robot-receive-message.md）。
- Go：`github.com/open-dingtalk/dingtalk-stream-sdk-go`；Python：`dingtalk-stream-sdk-python`（官方文档的「更多语言」链接指向 https://open.dingtalk.com/document/development/configure-stream-push.md）。

**最小示例要点（Node，2.1.6-beta.1）**【官方SDK源码】：

```js
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';

const client = new DWClient({ clientId: process.env.DINGTALK_CLIENT_ID, clientSecret: process.env.DINGTALK_CLIENT_SECRET });
client.registerCallbackListener(TOPIC_ROBOT, async (res) => {
  const { data, headers } = res;
  // data: Buffer/JSON（机器人消息对象，字段见 §1.2）
  // 处理完调用：
  // client.socketCallBackResponse(headers.messageId, 'OK');
  // 或返回结构化响应并让 SDK 自动 ack（见下）
});
await client.connect();
```

- `clientId`/`clientSecret` 即应用凭证（开发者后台 = 旧版 AppKey/AppSecret）。缺任一项 SDK 抛 `clientId or clientSecret is null`。
- `TOPIC_ROBOT = '/v1.0/im/bot/messages/get'`；卡片回调 `TOPIC_CARD = '/v1.0/card/instances/callback'`；另见 `TOPIC_AI_GRAPH_API = '/v1.0/graph/api/invoke'`。
- 构造参数：`{ clientId, clientSecret, debug, autoReconnect=true, keepAlive=false, ua, subscriptions:[{type:'EVENT', topic:'*'}], maxPendingEventHandlers=100, maxPendingCallbackHandlers=100 }`。
- `registerCallbackListener(eventId, callback)` 追加订阅 `{type:'CALLBACK', topic:eventId}` 并注册事件；`registerAllEventListener(fn)` 接收 EVENT 类推送（默认订阅 topic `'*'`）。
- 能力层面：Stream 可监听「机器人回调、事件订阅回调、注册的卡片回调」三类（https://help.dingtalk.io/open/development/introduction-to-stream-mode）。

### 1.4 连接、重连、心跳、ACK、重投

**来源**：`dingtalk-stream@2.1.6-beta.1` 的 `client.mjs` 与 README【官方SDK源码】；以及 https://open.dingtalk.com/document/development/develop-stream-mode-push-server.md 【官方确认】。

连接流程：
1. `GET_TOKEN_URL` / 网关地址：SDK 常量 `GATEWAY_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open'`。
2. `connect()` 以 `POST {clientId, clientSecret, ua, subscriptions}` 调网关换取 `{endpoint, ticket}`，再连 `WebSocket(endpoint + '?ticket=' + ticket)`，`rejectUnauthorized: true`。
3. 连接成功后 `reconnectAttempts` 归零。

重连/心跳：
- 指数退避：`1s × 2^attempts + random(0..1s)`，上限 60s（`reconnectMaxInterval=60000`）。
- 心跳：`keepAlive` 默认 `false`；开启后每 8s ping，未按时 pong 则 `terminate` 重连。
- 下行帧 `type`：`SYSTEM`（`socketCallBack` 的 `CONNECTED / REGISTERED / disconnect / KEEPALIVE / ping`，收到 ping 应回 `{code:200, headers, message:'OK', data}`）、`EVENT`、`CALLBACK`。

ACK 与重投（**关键**）：
- **EVENT**：`onEventReceived(message)` 的**返回值**即作为 ACK 的 `data`，SDK 自动发回 `{code:200, headers:{contentType:'application/json', messageId: message.headers.messageId}, message:'OK', data: JSON.stringify(ackData)}`；`EventAck` 枚举为 `SUCCESS | LATER`。官方文档说明：监听事件处理返回 `EventAckStatus.SUCCESS` 或 `LATER`（https://open.dingtalk.com/document/development/develop-stream-mode-push-server.md）。
- **CALLBACK**（含机器人消息）：SDK **不自动 ACK**，必须显式调用 `client.socketCallBackResponse(messageId, result)`（内部 `send(messageId, {response: result})`）或 `sendGraphAPIResponse(messageId, value)`。SDK 源码注释原文：「消息响应，避免服务端重试。stream模式下，服务端推送消息到client后，会监听client响应，如果消息长时间未响应会在一定时间内(60s)重试推消息」。
- **积压保护**：待处理事件/回调超过 `maxPendingEventHandlers`/`maxPendingCallbackHandlers`（默认各 100）时，EVENT 直接回 `LATER`；CALLBACK 不调用新 handler 也不 ACK，由服务端稍后重投。
- **断开时中止**：连接断开时 SDK 会 abort 当前连接上正在处理的 EVENT 的 AbortSignal（handler 签名为 `(event, signal)`）。
- **去重键**：Stream 帧的 `headers.messageId` 是 SDK 用来关联 ACK / 重试的唯一键，也是**重投场景下唯一可用的去重键**（客户端幂等应基于它）。`msgId`（业务消息 ID）官方标注「暂无使用场景，可忽略」——不要依赖它做去重。

官方 FAQ 关于多连接（https://open.dingtalk.com/document/development/develop-stream-mode-push-server.md）：问「一个应用程序中，是否可以启动多个事件监听？」答：「可以启动多个事件监听服务，你可以根据需要启动多个 Stream 客户端配置。企业内部应用：一个企业仅需配置一个 Stream 客户端即可。」（原文意为同一应用可起多个 Stream client，但企业只需配置 1 个）。【官方确认】

Stream 前提：官方写明「拥有访问公网的运行环境」（部署环境需能出站访问钉钉网关）。【官方确认】

### 1.5 费用/权益提醒

**来源**：https://open.dingtalk.com/document/development/notice-on-the-equity-adjustment-of-enterprise-application-development-and.md 【官方确认，2025-11-19 起生效】

- 「Webhook & Stream」计入应用开发用量：钉钉标准版（未年检认证 / 已年检认证）3000 次/自然月；钉钉专业版 5 万次/自然月。企业采购专业版可扩容。
- 错误码 `20001`：收到「受调用量超量影响，当前我的消息服务已经暂停」类错误时，接收消息字段可能缺失（无 `text/content`），需升级钉钉专业版或购买增购包。【官方确认，见 https://open.dingtalk.com/document/development/develop-stream-mode-push-server.md 相关说明】

> 这意味着「一个 Bot 长期轮询式接收所有消息」在标准版账号下会碰到月度额度；需在设计中计入配额。

---

## 2. 机器人如何回复

### 2.1 被动回复 vs 主动发送

**来源**：https://open.dingtalk.com/document/dingstart/robot-reply-and-send-messages.md 【官方确认】

- 官方口径：「机器人回复/发送消息」——回复即发送（没有单独的「被动回复」URL）。官方给出两条路径：
  1. **Webhook（sessionWebhook）**：直接 POST 回调 payload 里的 `sessionWebhook` 地址（`https://oapi.dingtalk.com/robot/sendBySession?session=...`）。只能用于本次会话，有有效期（`sessionWebhookExpiredTime`）。
  2. **服务端 API**：使用企业应用 access token 调开放接口。

服务端 API 列表（官方文档列举）：
- **机器人发送群聊消息**：`POST https://api.dingtalk.com/v1.0/robot/groupMessages/send`（https://open.dingtalk.com/document/development/the-robot-sends-a-group-message.md）
- **批量发送人与机器人会话中机器人消息**（单聊）：`POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend`（https://open.dingtalk.com/document/development/chatbots-send-one-on-one-chat-messages-in-batches.md）
- **人与人会话中机器人发送普通消息**（仅单聊酷应用场景，均不支持 @）——文档提到的第三个接口，链接在 robot-reply-and-send-messages.md 中。

### 2.2 群聊发送接口细节

**来源**：https://open.dingtalk.com/document/development/the-robot-sends-a-group-message.md 【官方确认】

- 方法：`POST https://api.dingtalk.com/v1.0/robot/groupMessages/send`
- Header：`x-acs-dingtalk-access-token: <应用 access token>`，`Content-Type: application/json`
- 需要权限点：`qyapi_robot_sendmsg`
- Body 字段：`robotCode`、`openConversationId`、`msgKey`、`msgParam`（JSON **字符串**，长度 ≤ 15000 字节）、可选 `coolAppCode`（群聊酷应用场景必填）
- 响应：`processQueryKey`（加密消息 ID，可用于查询已读/撤回）
- 错误码（文档列举）：`bot.stopped`（机器人未启用/已停止）、`send.too.fast`、`send.byToken.tooFast`（发送过快）、`too.many.group`、`too.many.people`

### 2.3 单聊发送接口细节

**来源**：https://open.dingtalk.com/document/development/chatbots-send-one-on-one-chat-messages-in-batches.md 【官方确认】

- 方法：`POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend`
- Body：`robotCode`、`userIds`（每个 userId 为 string 数组，**每次最多 20 个**）、`msgKey`、`msgParam`
- 响应：`processQueryKey`、`invalidStaffIdList`、`flowControlledStaffIdList`
- 错误码：`chatbotId.notAllow.sendOTO`（该机器人不允许发单聊）、`robot.oto.notExist` 等

### 2.4 消息类型

**来源**：https://open.dingtalk.com/document/development/robot-message-type.md （消息发送与接收类型）、https://open.dingtalk.com/document/development/custom-bot-to-send-group-chat-messages.md 【官方确认】

- 服务端 API 用 `msgKey` 模板 + `msgParam` JSON：
  - `sampleText`（文本）、`sampleMarkdown`（markdown）、`sampleImageMsg`（图片）、`sampleLink`（链接）、`sampleActionCard`、`sampleActionCard2`~`sampleActionCard6`（交互卡片，6 种组合）、`sampleAudio`、`sampleFile`、`sampleVideo` 等。
  - **交互卡片/按钮**：ActionCard 系列，`msgParam` 里可放标题、正文、按钮（`singleTitle/singleURL/btns` 等按模板而定）。**未找到官方说明**该系列在群里点击后是否回调事件——卡片回调走 `TOPIC_CARD = /v1.0/card/instances/callback`（Stream 可监听）。【官方SDK源码】
- **群自定义机器人（Webhook）**：`POST https://oapi.dingtalk.com/robot/send`，支持 `text`、`link`、`markdown`、`actionCard`、`feedCard` 五种 `msgtype`；不能发单聊、不能收消息。
- **工作通知（非机器人，`/message/corpconversation/asyncsend_v2`）**：另有 OA/链接/卡片等类型，限制更多（见 §6 限制表），本项目一般不需要。

**未找到官方说明**：服务端机器人消息的 `msgKey` 完整清单以文档表为准（本轮只确认了上述模板名与常见类型，未逐条核对每个模板的 `msgParam` 字段）；实现时须逐模板查表，不能凭猜测拼 JSON。

### 2.5 频率限制

**来源与事实**：

| 对象 | 限制 | 出处 |
|---|---|---|
| 群自定义机器人（Webhook） | **每个机器人每分钟最多 20 条**，超限后限流 10 分钟；`msgUuid` 可用于幂等；支持「加签」安全设置；错误码 `410100` | https://open.dingtalk.com/document/development/custom-bot-to-send-group-chat-messages.md 【官方确认】 |
| 机器人发送接口（groupMessages/oToMessages） | 文档通过错误码 `send.too.fast` / `send.byToken.tooFast` / `flowControlledStaffIdList` 表达有流控，但**本轮未找到具体的 QPS 数值** | https://open.dingtalk.com/document/development/the-robot-sends-a-group-message.md 【官方确认只有错误码，未找到数值】 |
| 群内机器人数 | 每个群最多配置 **10 个**机器人且都可启用 | https://open.dingtalk.com/document/development/faq-robot.md 【官方确认】 |
| 企业内部应用 QPS | 标准版组织：企业内部应用调用服务端接口**每应用每秒并发最高 20 QPS**（该页为历史文档口径） | https://open.dingtalk.com/document/orgapp/descriptions-about-adjusting-limit-and-frequency-of-api-calls.md 【官方确认，历史口径】 |
| 工作通知 | 同应用同内容同用户一天 1 次；企业内部开发给同一用户一天 ≤500 次；`to_all_user` 一天 ≤3 次；第三方一天 ≤100 次；单次 ≤5000 人；每分钟 ≤5000 人 | https://open.dingtalk.com/document/development/faq-robot.md 【官方确认】 |
| 应用内 DING | 单次最多 200 人，按 robotCode 限流 | 同上 【官方确认】 |
| Webhook & Stream 月调用量 | 标准版 3000 次/自然月；专业版 5 万次/自然月（2025-11-19 起） | https://open.dingtalk.com/document/development/notice-on-the-equity-adjustment-of-enterprise-application-development-and.md 【官方确认】 |

第三方 npm 包 README 提到「钉钉企业内部应用的 QPS 限制为 40 次/秒」（https://www.npmjs.com/package/@soimy/dingtalk/v/3.4.1 ）——**非官方**，与官方历史文档的 20 QPS 矛盾，**未验证**，不要把 40 QPS 当作官方数字。

**SSRF/重放注意**：`sessionWebhook` 是回调 payload 给的 URL，会话级 + 带过期时间；若把 payload 存库后再用可能过期（过期前有效）。调用方应只回发到钉钉域名白名单。这是推断（【未验证推断】），但属于保守做法。

---

## 3. 身份与权限

### 3.1 请求人身份字段

**来源**：https://open.dingtalk.com/document/dingstart/robot-receive-message.md 【官方确认】

- `senderStaffId`：发送者的企业 userId（企业内部机器人；文档原文「企业内部群中@该机器人的用户 ID」）。
- `senderNick`：发送者昵称。
- `senderId`：加密发送者 ID（文档注：可用 senderStaffId 作为 userId）。
- `senderCorpId`：发送者企业 corpId；`conversationType` 区分单聊/群聊。
- `isAdmin`：发送者是否管理员（群内）。
- **未找到官方说明**：回调里是否直接提供 `unionid`。要拿 unionid 需要额外调用用户详情接口（见 3.2）。

### 3.2 主动查用户详情（补 unionid、姓名、部门等）

**来源**：https://open.dingtalk.com/document/development/query-user-details.md 【官方确认】

- `POST https://oapi.dingtalk.com/topapi/v2/user/get`（旧路径 `topapi/v2/user/get`）
- 需要权限点：`qyapi_get_member`
- 返回字段：`userid`、`unionid`、`name`、`avatar`、`mobile`（需手机号权限）、`email`、`title`、`admin`、`dept_id_list`、`active` 等
- 需要企业 access token（见 3.4）。

### 3.3 权限点（企业内部应用）

**官方确认**（见 §2、§3 各接口文档）：
- `qyapi_base`：获取企业内部应用 access token 所需（https://open.dingtalk.com/document/development/obtain-the-access-token-of-an-internal-app.md 标注权限 `qyapi_base`）
- `qyapi_robot_sendmsg`：机器人发送群聊消息（https://open.dingtalk.com/document/development/the-robot-sends-a-group-message.md）
- `qyapi_get_member`：查询用户详情（https://open.dingtalk.com/document/development/query-user-details.md）
- 单聊发送（oToMessages/batchSend）所需权限点本轮页面未逐字摘录（文档页需在开发者后台勾选机器人相关权限）；实现时必须按官方页面「权限点」一栏逐一申请。**未找到官方说明**的统一权限点名称清单（不同接口各异）。
- 用 `sessionWebhook` 回复**不**需要 access token 和权限点（推断自其 URL 自带 session 参数），【未验证推断】。

### 3.4 获取 access token

**来源**：https://open.dingtalk.com/document/development/obtain-the-access-token-of-an-internal-app.md 【官方确认】

- 企业内部应用：`POST https://api.dingtalk.com/v1.0/oauth2/accessToken`，body `{ appKey, appSecret }`（即 ClientId / ClientSecret），返回企业内部应用 access token + 有效期。
- 新版：`POST https://api.dingtalk.com/v1.0/oauth2/{corpId}/token`，body `{ client_id, client_secret }`（企业内部应用）。
- 用户级 token：`POST https://api.dingtalk.com/v1.0/oauth2/userAccessToken`（有效期 7200s），用于代表用户调 API（免登场景）。
- 旧版：`GET https://oapi.dingtalk.com/gettoken`（`dingtalk-stream` SDK 常量 `GET_TOKEN_URL` 即此）。

### 3.5 免登 / 鉴权方式

- 应用内免登（用户从钉钉工作台进入应用时拿用户身份）：需要前端用 `dd.runtime.permission.requestAuthCode` 之类的 JSAPI 拿 authCode，后端换 user token。**本轮未抓取该文档页**，如需精确 API 名须另行查证（【未找到官方说明】：本轮确认到的免登接口只是上述「用户 token」接口文档）。
- 对机器人对话场景，**不需要**免登：每一条消息都自带 `senderStaffId` 与（可选）`senderCorpId`，可直接据此识别请求人。【官方确认：见 3.1 字段】

### 3.6 如何校验消息来源真伪

- **Stream 模式**：连接本身以 `clientId/clientSecret` 换取 ticket 建连，SDK 走 `wss`（`rejectUnauthorized: true`）；回调帧通过长连接到达，**无需额外验签**（但也意味着必须保证本机凭据不泄露）。【官方SDK源码 + 官方文档；出站连接身份由凭据保证，这是推断性描述】【未验证推断】
- **HTTP 模式**：钉钉回调带签名，`sign = Base64(HMAC-SHA256(appSecret, timestamp + "\n" + appSecret))`，**timestamp 与当前时间差超过 1 小时视为非法**（https://open.dingtalk.com/document/development/robot-message-type.md 回调验签部分，【官方确认】）。HTTP 回调的 AES 加密 + `aes_key` + 签名 token（3–32 位）在「配置 HTTP 推送」文档中（https://open.dingtalk.com/document/development/configure-stream-push.md 【官方确认】）。
- **自定义机器人加签**：Webhook 机器人可配置「加签」安全设置，请求带 `timestamp` + `sign`。【官方确认，见 custom-bot-to-send-group-chat-messages.md】

---

## 4. 事件订阅能力

**来源**：https://open.dingtalk.com/document/org/event-list-1.md（企业内部应用事件列表）、https://open.dingtalk.com/document/development/dingtalk-cli-event-subscription.md（dws event consume 文档）【官方确认】

- Stream 模式同一套连接既收「机器人回调」（`/v1.0/im/bot/messages/get`）也收「事件订阅回调」（EVENT 类，topic 由订阅决定）与「卡片回调」（`/v1.0/card/instances/callback`）。
- 企业内部应用事件（示例，`event-list-1.md`）：通讯录变更、群会话事件 `chat_add_member` / `chat_update_title` / `chat_disband`、群扩展、服务群等；旧版审批事件 `bpms_task_change` / `bpms_instance_change`。HRM/考勤等事件需在后台事件订阅中单独开启。
- **IM 维度至少可覆盖**：
  - 群内 @机器人：机器人回调（`/v1.0/im/bot/messages/get`，`isInAtList=true`、`conversationType=2`）。
  - 单聊消息：同一回调（`conversationType=1`）；文档未明确单聊是否需要 @，通常直接发。
  - 消息撤回/已读/表情：**dws CLI 的个人事件**里有 `user_im_message_receive_at/o2o/group`、`recall`、`read`、`reaction` 等 22 个事件（https://open.dingtalk.com/document/development/dingtalk-cli-event-subscription.md）。但该文档描述的是 **dws 以「当前登录用户」为主体**的订阅，**不是机器人**。企业内部应用侧是否提供「机器人消息撤回」事件，**未找到官方说明**——需要实现时在「事件列表」页按事件类型确认。
- 审批 / 日程等扩展事件：企业内部应用可通过事件订阅接收（官方事件列表页包含多类业务事件）；具体事件名以该页为准，**本轮未逐条核验审批事件在新版事件体系中的名称**（旧版 bpms_* 已见）。【官方确认(部分)】

---

## 5. 机器人账号 / 凭据模型

**来源**：https://open.dingtalk.com/document/dingstart/robot-application-overview.md、https://open.dingtalk.com/document/dingstart/third-party-enterprise-robots.md 【官方确认】

- 「在钉钉，机器人是独立存在的一个应用类型」；「对于开发者，钉钉机器人是**全局唯一的应用**……机器人 ID 都可以是唯一的。这意味着开发者既可以选择**仅创建一个机器人**，而后将其放在各个应用场景下使用，也可以**创建多个机器人**，然后分别部署在不同场景下。」
- 机器人类型：
  - **企业机器人**（企业内部应用）：群聊（内部群）+ 单聊；「具备完整的消息推送能力和消息对话能力，群内用户可以通过@机器人来实现互动对话能力」；可订阅事件、调用 OpenAPI。官方称其为「平台推荐和鼓励的最佳方式」。
  - 第三方企业应用-机器人：同样支持内部群 + 单聊；**「每个第三方企业应用仅可创建 1 个第三方企业机器人」**。
  - 自定义机器人（Webhook）：群聊（外部群 & 内部群），**不支持单聊**，「仅支持发送消息的能力」。
  - 群模板机器人：仅内部群。
- 唯一标识：企业内部应用机器人 = `robotCode`（在开发者后台机器人保存发布后查看）；群模板机器人 = `ID`。第三方 = `robotCode`。
- 企业内部应用机器人「仅本组织成员可用，**不支持外部群**」，外部群需用自定义机器人（https://open.dingtalk.com/document/development/faq-robot.md 【官方确认】）。
- **企业内部应用是否能配多个机器人**：官方文档只给出「在开发者后台 → 应用能力 → 机器人 → 开启机器人配置」的单机器人配置界面（configure-the-robot-application.md），**未找到官方明确说明**企业内部应用可配 >1 个机器人。第三方企业应用明确 1 个。DingTalk-Real-AI 官方仓库（疑似钉钉官方 `dingtalk-workspace-cli`）的 `robot.md` 提到「现有应用配置机器人（get / config(upsert) / enable / disable），用 `--unified-app-id` 定位」（https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/multi/dingtalk-dev/references/robot.md ，【未验证：仓库归属未核实为钉钉官方】），语义上像「每个应用一份机器人配置」。因此**实际约束：一个企业内部应用 ≈ 一个机器人（robotCode）**（【未验证推断】，但被官方「机器人全局唯一」表述支持）。
- **一个机器人能否同时服务多个项目/群**：能。同一 robot 可加入多个内部群，也可单聊；`conversationId` 区分会话；一个应用可收到来自不同群/单聊的回调（各自带 `robotCode` 与 `conversationId`）。每个群最多 10 个机器人。**但**：同一个机器人收到哪几条消息取决于被 @/被添加的范围，没有「按会话路由到不同 Workspace」的平台概念——路由只能由我们自己按 `conversationId`（或群/用户）做。
- **AppKey/AppSecret 与流模式连接数**：凭据是应用级（ClientId/ClientSecret）。官方 Stream FAQ：「可以启动多个事件监听服务，你可以根据需要启动多个 Stream 客户端配置。企业内部应用：一个企业仅需配置一个 Stream 客户端即可。」（https://open.dingtalk.com/document/development/develop-stream-mode-push-server.md 【官方确认】）。**未找到官方说明**在同一凭据下多客户端时消息是广播还是单投（see §6 与飞书对比）。【未验证推断：多客户端同时在线时可能重复或竞争消费，应保持单连接】

### 5.1 对「一个 IM Bot 固定服务一个 Workspace」设计的意味

需求文档（`/home/mioto/.dsh/attachments/v1/files/87/87ef80d83165b182b1b0e0cff4552672aaf01700fec9fdb1edeccbb043ae20a4/dsh-workspace-superagent-requirements-v2.1.md`）2.3 节要求「一个 Workspace 绑定一个 Bot，拒绝同一 Bot 绑定其他工作区」。对钉钉而言：

1. 钉钉的凭据单位是「应用（AppKey/AppSecret）+ 机器人（robotCode）」，不是「Bot 实例」。要让两个 Workspace 各有独立 Bot，最直接的做法是**两个钉钉企业内部应用**（各配一个机器人），每个应用一套 ClientId/ClientSecret。在「宜居应用只能有一个机器人」的约束下，这是唯一干净路径（【未验证推断】基于官方未说明多机器人）。
2. 如果图省事把多个 Workspace 指向同一 robotCode，则钉钉侧没有「Bot 身份隔离」：所有消息都进同一 robot 回调；我们只能在应用内按 `conversationId`/`senderStaffId` 做判断并拒绝归属冲突的会话。这会与「同一 Bot 拒绝绑定其他工作区」的约束一致（拒绝），但钉钉侧**仍会把消息推给我们**，我们在收到后要返回拒绝提示——而不是平台层面隔离。需在设计中写明。
3. 一个机器人可被多个群添加；当 Workspace 专属 Bot 被误拉进别的群，其它群成员也能看到它并可 @ 它。因此需要「允许会话白名单」：收到回调时检查 `conversationId` 是否属于该 Workspace 绑定的会话，否则拒绝。
4. 凭据应存于服务端（不进入模型上下文/日志），符合需求 7.3。应用级 access token 由服务端缓存（有 TTL）。

---

## 6. 钉钉 vs 飞书 vs 企业微信（多 IM 抽象对比）

| 维度 | 钉钉（企业内部应用机器人） | 飞书 / Lark（企业自建应用） | 企业微信（智能机器人长连接） |
|---|---|---|---|
| 认证 / 凭据 | 应用 `ClientId`（=AppKey）/`ClientSecret`；`POST /v1.0/oauth2/accessToken` 换 access token | 企业自建应用 App ID / App Secret；`tenant_access_token` | 智能机器人 BotID / Secret；`aibot_subscribe` 建连（`wss://openws.work.weixin.qq.com`） |
| 收消息机制 | **Stream**（出站 WebSocket，无需公网）或 **HTTP 回调**（需公网 HTTPS + 加签）；长连接走 gateway 换 ticket | **长连接**（仅企业自建应用）或 HTTP 回调（需公网 URL）；长连接内置鉴权加密、无需公网 IP/域名 | **智能机器人长连接**（WebSocket）或 **Webhook**（回调 URL，需加解密） |
| 长连接约束 | 处理响应 60s 内未 ACK 会重试；待处理积压上限 100；心跳 8s | **3 秒内处理完**否则超时重推；每应用最多 **50** 个连接；同一应用多个 client 时**随机一个**收到（集群不广播） | 回调 **5 秒未响应断连并重发，共重试 3 次**；不保证 100% 回调成功，建议立即应答异步处理；长连接无流式刷新回调，需主动推流直到 finish=true |
| 消息标识 / 幂等键 | Stream 帧 `headers.messageId`（ACK 与重试用）；业务 payload `msgId`（官方「暂无使用场景，可忽略」）；发送响应 `processQueryKey`；自定义机器人 `msgUuid` | `event_id`（事件唯一标识，去重）；`message_id` / `im.message.receive_v1` 事件；卡片回传 `card.action.trigger`；发消息支持 `--idempotency-key`（lark-cli 文档） | 回调事件无明确官方幂等键口径（**本轮未找到官方说明**）；有 `MsgId` 类字段但未核验 |
| 回复上下文 | 回调内 `sessionWebhook`（带过期时间）+ `conversationId`/`openConversationId`；或「机器人发送群聊/单聊」API | 回复用 `reply` / `send`（`im/v1/messages`），带 `message_id` 回复 | 长连接/回调内上下文回复；群 @机器人或单聊走 `aibot_msg_callback`；卡片按钮 `aibot_event_callback` |
| 主动推送通道 | `robot/groupMessages/send`（群）、`robot/oToMessages/batchSend`（单聊，每批 ≤20 userId）；自定义机器人 Webhook 仅群；工作通知另算 | `im/v1/messages` 向 chat/用户发；三月内需 `chat_id`/`open_id` 等 | 机器人主动发消息接口（**本轮未逐条核验路径**）；或回调响应 |
| 用户身份字段 | `senderStaffId`（userId）、`senderNick`、`senderId`（加密）、`senderCorpId`；查 `topapi/v2/user/get` 得 `unionid`/`name`/`dept_id_list` 等 | `sender.sender_id`（含 `open_id`/`union_id`/`user_id` 类型），事件里带 `open_id` 等；取决于 `user_id_type` | 事件里带 `userid`/`external_userid` 类字段（**本轮未核验字段名**） |
| 机器人类型限制 | 企业内部机器人：内部群 + 单聊；自定义机器人：任意群、单向、无单聊；**内部机器人不支持外部群** | 自建应用可单聊 + 群；群机器人 Webhook 单向 | 自建应用/智能机器人；小程序等其他形态 |
| 群内机器人数 | 每个群最多 10 个 | 未核验 | 未核验 |
| 配额/限流 | Webhook&Stream 标准版 3000 次/月；应用 QPS 20（历史文档）；群自定义机器人 20 条/分钟 | 未核验具体值 | 未核验 |
| 官方文档 | open.dingtalk.com | open.feishu.cn | developer.work.weixin.qq.com |

**飞书来源**：
- 长连接（3 秒、50 连接、随机接收、无需公网）：https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case 【官方确认】
- 事件 `im.message.receive_v1` 等、`lark-cli event list` 实测输出（见 §7）

**企业微信来源**：
- 回调超时 5 秒重发 3 次：https://developer.work.weixin.qq.com/document/path/90930 【官方确认】
- 智能机器人长连接对比（Webhook vs WebSocket、建连 `aibot_subscribe`、`aibot_msg_callback`、`aibot_event_callback`、无流式刷新回调等）：https://developer.work.weixin.qq.com/document/path/101463 【官方确认，2026/10/10 文档】
- 社区 SDK：`@wecom/aibot-node-sdk`（npm）【未在官方文档核验，来自第三方检索】
- 企业微信社区问答「一个应用就是一个机器人或助手」：https://developer.work.weixin.qq.com/community/question/detail?content_id=16346382605534539481 【官方社区，非正式规范】

**关键差异（对多 IM 抽象的直接影响）**：
1. **收消息模型不同**：钉钉/企微/Fly 都提供「长连接（出站 WS）」作为无需公网的首选路径，但超时语义不同——飞书 3s（最严，必须极快 ACK 并异步处理），钉钉 60s 重试且需显式 ACK，企微 5s 断连重发 3 次。抽象层必须把「ACK 时机」与「业务处理」分开：先 ACK，后异步处理。
2. **幂等键位置不同**：钉钉的可用去重键在 Stream 帧的 `headers.messageId`（框架层），不在业务 payload 的 `msgId`；飞书是 `event_id`；企微未找到明确官方键。抽象层的 `InboundMessage.idempotencyKey` 必须由适配器各自提供，不能假定 payload 里有统一 `messageId`。
3. **回复上下文不同**：钉钉有会话级 `sessionWebhook`（会过期，且是回调给的 URL），也可用 API `openConversationId`；飞书用 `message_id` 回复或 `chat_id` 发送。抽象层不能把「回复」建模为「调用回调 URL」，而应建模为「按 InboundMessage 的 replyTarget（adapter-specific opaque token）回复」，由适配器决定用 sessionWebhook 还是 API。
4. **身份字段不同**：钉钉 `senderStaffId`（userId）、加密 `senderId`、`senderNick`；飞书 `open_id`/`union_id`/`user_id` 分类型；企微 `userid`/`external_userid`。抽象层需要 `platformUserId`（稳定）+ `displayName`，禁止把加密 ID 当稳定主键（钉钉 `senderId` 是加密的，可能随应用变化——**未验证**，但官方注明「加密」）。
5. **Bot 身份与凭据粒度**：钉钉凭据是应用级（AppKey/AppSecret 绑定一个 robotCode）；飞书是应用级 + 事件订阅；企微是 BotID/Secret。抽象层的「Bot」应对应「一个平台应用/机器人的凭据集合」，一个 Bot → 一个 Workspace 的绑定可以自然映射为「一个钉钉企业内部应用/一个飞书自建应用」。
6. **配额**：钉钉标准版 Webhook&Stream 3000 次/月是最容易踩的约束；抽象层需要暴露「月度事件配额」相关告警（不是硬抽象，但要考虑）。

---

## 7. 本机已存在的相关能力

### 7.1 DSH 的 `@deepseek-ai/dsh-dingtalk`

**来源**：本机 DSH 安装目录 `/home/mioto/.npm-global/lib/node_modules/@deepseek-ai/dsh/`（2026-12-19 检查）：

- `docs/config-catalog.zh.md` 第 1362–1384 行：
  - 名称 `@deepseek-ai/dsh-dingtalk`；`inject cliAccounts · skills`；`source packages/connector/dingtalk/src/index.ts:34`
  - Config: `{ binDir?: string（持有 dws 可执行文件的绝对目录）, skillsDir?: string（上游 skills, multi/ 布局, dws-skills.zip）, releaseUrls: string[], releaseTimeoutMs: number }`
  - 注释原文：「Where dws and its skills come from, and how long one download may take.」
- `node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/packages.md` 第 171 行：`@deepseek-ai/dsh-dingtalk` — "DingTalk plugin: the official dws CLI with its skills, and sign-in from the Plugins page"
- 另有 `dsh-feishu`（lark-cli）、`dsh-wecom`（wecom-cli），同样为 CLI 连接器（`dsh-feishu` 配置见 catalog 2206–2224，默认使用已安装的 `@larksuite/cli`；`dsh-wecom` 6494–6511）。
- `dsh-upstream-skills/README.md:32`：「A plugin whose CLI embeds its guides reads them through the CLI, as Feishu does, and a plugin whose release ships a checksummed skills archive downloads it together with the executable, as DingTalk does.」
- `dsh-plugin-recommendations/README.md:80`：官方连接器目录中 Feishu、WeCom、DingTalk 等为「connector」，启用后由用户 Connect account。
- **本机未安装** `@deepseek-ai/dsh-dingtalk` / `dsh-feishu` / `dsh-wecom` 包（`node_modules/@deepseek-ai/` 下无这些目录，仅出现在 catalog 文档）；web profile 未启用任何 IM connector；`which dws` 无结果；`which lark-cli` = `/home/mioto/.npm-global/bin/lark-cli`。

结论：DSH 自带的 dingtalk 集成本质是**「官方 dws CLI + skills + 面板登录（cliAccounts）」**——让 Agent 调用 `dws` 命令行做事（读数据、发消息、可能的事件消费），属于**工具型连接器**；它不是可编程的「机器人长驻消息收发」服务，也不面向本项目所需的「按 Workspace 绑定 Bot 接收消息」模型。**未找到官方说明**表明 dws 可以作为机器人长驻收发通道使用（dws 确有 `dws event consume` 订阅当前登录用户的事件，见 §4 引用；但这与机器人回调不是同一主体）。因此本项目需要**自建 IM 适配层**（例如 Node 侧用 `dingtalk-stream` SDK 建 Stream 连接）。

### 7.2 本机飞书 CLI（对比参考）

- `/home/mioto/.npm-global/bin/lark-cli` 存在（`lark-cli` CLI），`~/.local/bin/lark-bot` 是包装脚本：`export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"; exec lark-cli "$@"`。
- `lark-cli event list` 实测支持的事件：`im.message.receive_v1`（bot 身份）、`im.message.message_read_v1`、`im.message.reaction.created_v1/deleted_v1`、`im.chat.member.bot.added_v1/deleted_v1`、`im.chat.disbanded_v1`、`im.chat.updated_v1`、`card.action.trigger`、`approval.task.status_changed_v4` 等。命令包括 `lark-cli event consume`（消费事件）、`lark-cli im +messages-send`（支持 `--idempotency-key`）、`+messages-reply`、`+chat-list`、`+messages-mget`。
- 意义：飞书侧本机已有可用的**用户身份授权 CLI**，可作为多 IM 调研/对比对象，但它同样不是 SDK 级长驻收发机器人（消费事件走 `event consume` 前台进程）。【基于实测】

---

## 8. 对多 IM 抽象最有影响的约束清单

1. **接收模式抽象**：只有「长连接（出站）」或「HTTP 回调（入站）」两种传输；抽象层应提供 `start()/stop()` 与 `onInbound(cb)`，内部各自实现 Stream/WS 与 HTTP server。钉钉选 Stream（无需公网），飞书选长连接，企微选智能机器人长连接。
2. **ACK 与处理分离**：钉钉 CALLBACK 需显式 `socketCallBackResponse(messageId)`（60s 重试）；飞书 3s 内完成否则重推；企微 5s 无响应断连重发 3 次。必须：**先 ACK，再入队异步处理**，且队列有积压上限保护（钉钉 SDK 默认 100）。
3. **幂等键由适配器提供**：钉钉用 Stream 帧 `headers.messageId`（不是 `msgId`）；飞书 `event_id`；企微未找到官方明确字段。抽象接口 `InboundEvent.key` 由适配器定义并保证在重试时不变。
4. **回复目标是不透明 token**：钉钉 `sessionWebhook` 会过期（`sessionWebhookExpiredTime`），且只能用于该会话；飞书用 `message_id`/`chat_id`；企微上下文回复。适配器暴露 `replyTarget`，上层不关心是 URL 还是 API。
5. **身份**：`platformUserId` 稳定字段——钉钉用 `senderStaffId`（userId），不要用加密 `senderId`；昵称 `senderNick`。跨平台用户去重需 `unionid`（钉钉需调 `topapi/v2/user/get`，且有 `qyapi_get_member` 权限）。
6. **Bot 身份隔离**：钉钉「企业内部应用 ≈ 一个机器人（robotCode）」；要「一 Workspace 一 Bot」就应为每个 Workspace 建独立企业内部应用（独立 ClientId/Secret）。同一 robotCode 多 Workspace 时平台不隔离，只能应用内按 `conversationId` 白名单拒绝。
7. **会话/群路由**：钉钉回调只给 `conversationId`（群聊还有 `conversationTitle`、单聊 `conversationType=1`）；没有「项目」概念。把 IM 会话映射到 Workspace 必须自建绑定表，并对未绑定会话返回拒绝。
8. **事件来源校验**：Stream 以出站连接+凭据保证；HTTP 回调必须验签（`sign = Base64(HMAC-SHA256(appSecret, timestamp+"\n"+appSecret))`，时间差 >1 小时非法）并做 AES 解密；自定义机器人 Webhook 可加签。
9. **权限点**：`qyapi_base`（token）、`qyapi_robot_sendmsg`（群消息）、`qyapi_get_member`（查人）、单聊发送权限（按文档页申请）；权限是应用级配置，需在开发者后台勾选并发布。
10. **配额与限流**：标准版 Webhook&Stream 3000 次/月（专业版 5 万）；应用 QPS 20（历史口径）；群自定义机器人 20 条/分钟；单聊批量每次 ≤20 userId；群内最多 10 个机器人。设计上要单连接、去重、限速、抑制自身回声。
11. **消息类型**：抽象层先支持 text + markdown，再按平台模板（钉钉 `msgKey` + `msgParam` 字符串化 JSON、飞书 post/card、企微 markdown）扩展；交互卡片的回调在钉钉走 `TOPIC_CARD`，飞书走 `card.action.trigger`，需保留扩展点。**不要**编造钉钉 `msgKey` 字段，按文档逐模板核对。
12. **无官方承诺的点**（需写明）：钉钉 `msgId` 不能作幂等键；企业内部应用同应用多机器人未找到官方说明；热门 IM 机器人「消息撤回」事件是否对机器人开放未找到官方说明；企微回调幂等键未找到官方说明。

---

## 9. 开放问题 / 需要实现时再确认

- 钉钉「机器人发送群聊消息」`msgParam` 每个 `msgKey` 的精确 JSON 结构（本轮只确认模板名与字段名，未逐模板抄录）。
- 单聊发送接口（`oToMessages/batchSend`）在开发者后台需勾选的确切权限点名称。
- 企业内部应用是否真的只能有一个机器人（官方未明文；需在开发者后台实测或咨询钉钉）。
- 钉钉 Stream 同一应用多客户端同时在线时，消息是随机发给其中一个还是广播（官方 FAQ 只说可启动多个监听，未说明投递语义）——直接影响「能否横向扩展两个实例」。
- 钉钉机器人消息的撤回/已读/表情事件是否以「企业内部应用事件」形式提供（dws 个人事件里有，但主体不是机器人）。
- 企业微信智能机器人长连接的回调事件幂等键字段名。
