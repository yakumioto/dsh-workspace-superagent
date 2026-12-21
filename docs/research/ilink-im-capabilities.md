# 微信（iLink）IM 能力调研（面向 dsh-workspace-superagent 多 IM 抽象）

调研日期：2026-12-21（Asia/Shanghai）。所有 URL 均于当日访问。

调研目标文件：`docs/research/ilink-im-capabilities.md`。

## 0. 结论摘要

1. iLink 是腾讯通过 OpenClaw 渠道开放的**微信个人号 Bot API**：HTTP/JSON、二维码扫码绑定、`getupdates` 长轮询收消息、`sendmessage` 发消息，基座地址 `https://ilinkai.weixin.qq.com`。参考实现是腾讯官方 `@tencent-weixin/openclaw-weixin` 插件。
2. **只有单聊，没有群聊**：Bot API 不提供群消息，因此 iLink 的授权目标只有发送者（用户）。
3. 回复必须携带用户最近一条入站消息的 `context_token`；`client_id` 由客户端生成。Bot 只能在用户最近一次发消息后的 **24 小时窗口**内给该用户发消息，超窗 `sendmessage` 返回 `ret: -2`。
4. 没有推送式回调（不用公网地址），客户端主动长轮询 `/ilink/bot/getupdates`，请求携带游标 `get_updates_buf`，响应给出下一游标和可选 `longpolling_timeout_ms`。**客户端超时是空结果，不是错误**。
5. `message_id`、`msg_id`、`svr_id` 是 **uint64**，可能超过 `Number.MAX_SAFE_INTEGER`；JavaScript 的 `JSON.parse` 会丢精度，需要在解析前把这些字段按字符串处理（适配器 `parseIlinkJson`）。
6. 鉴权：`Authorization: Bearer <bot_token>`，另有固定 `AuthorizationType: ilink_bot_token`、`X-WECHAT-UIN`（随机 uint32 的十进制字符串的 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`。业务 POST 体带 `base_info`，其 `channel_version` 的前三段数字会被服务端当作客户端协议版本（当前参考实现为 `3.0.0`）。
7. 错误码：`ret/errcode = -14` 表示 bot token 失效，需要重新扫码；`sendmessage` 的 `ret: -2` 通常是 24 小时窗口/频率限制或参数非法。
8. 本适配器只处理**文本**入站与文本回复（与现有 IM 抽象的首版约束一致）；图片/语音/文件/视频的 CDN 下载、AES 加解密与上传不在本期范围。
9. 扫码登录流程（`get_bot_qrcode` / `get_qrcode_status`）已集成进配置页的 iLink 机器人行（`lib/im/ilink-qr.js`，admin RPC `ilinkQrStart` / `ilinkQrStatus` / `ilinkQrVerify` / `ilinkQrCancel`）：页面显示二维码、等待手机扫码（含 `need_verifycode` 数字确认），`confirmed` 后自动填入 `ilink_bot_id` 与 `bot_token`。

## 1. 协议要点

来源：[Tencent/openclaw-weixin docs/protocol.md](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)，以及社区协议整理 [corespeed-io/wechatbot docs/protocol.md](https://github.com/corespeed-io/wechatbot/blob/main/docs/protocol.md)。

### 1.1 端点

| 操作 | 方法与路径 |
|---|---|
| 长轮询收消息 | `POST /ilink/bot/getupdates` |
| 发送消息 | `POST /ilink/bot/sendmessage` |
| 获取上传参数 | `POST /ilink/bot/getuploadurl` |
| 获取配置/输入态票据 | `POST /ilink/bot/getconfig` |
| 发送/取消输入态 | `POST /ilink/bot/sendtyping` |
| 客户端启动/停止通知 | `POST /ilink/bot/msg/notifystart` / `notifystop` |
| 获取绑定二维码 | `POST /ilink/bot/get_bot_qrcode?bot_type=3` |
| 轮询扫码状态 | `GET /ilink/bot/get_qrcode_status?qrcode=...` |

### 1.2 `getupdates`

请求体：`{ "get_updates_buf": "<上次响应的游标，首次为空字符串>", "base_info": {...} }`。

响应：`{ "ret": 0, "msgs": [WeixinMessage], "get_updates_buf": "<下一游标>", "longpolling_timeout_ms": 35000 }`。

- 仅在 `get_updates_buf` 非空时保存游标。
- 请求超时/取消按空结果处理，不算轮询失败。

### 1.3 `sendmessage`

```json
{
  "msg": {
    "from_user_id": "",
    "to_user_id": "<用户 id，形如 xxx@im.wechat>",
    "client_id": "<客户端生成的 uuid>",
    "message_type": 2,
    "message_state": 2,
    "context_token": "<用户最近一条入站消息的 context_token>",
    "item_list": [{ "type": 1, "text_item": { "text": "Hello" } }]
  },
  "base_info": { "channel_version": "3.0.0", "bot_agent": "..." }
}
```

响应：`{ "ret": 0, "message_id": <uint64> }`。一条消息只能带一个 `item_list` 项；文本与媒体不能混在同一条消息里。

### 1.4 入站消息（`WeixinMessage`）

| 字段 | 说明 |
|---|---|
| `message_id` | uint64 消息 ID（幂等键） |
| `from_user_id` / `to_user_id` | `…@im.wechat` 用户 / `…@im.bot` 机器人 |
| `message_type` | `1` 用户消息，`2` 机器人消息（自己发出的回显） |
| `message_state` | `0` new，`1` generating，`2` finished |
| `context_token` | 回复时回传 |
| `create_time_ms` | 毫秒时间戳 |
| `item_list` | `MessageItem[]`；`type: 1` 为文本 `text_item.text` |

## 2. 本插件的实现约束

- 适配器：`lib/im/ilink.js`，`platform = 'ilink'`。
- 凭据：直接复用 Bot 配置的 `clientId`（`ilink_bot_id`）与 `clientSecret`（`bot_token`）；`botId` 仍是操作者起的插件内 ID。
- 收消息：适配器为每个启用的 bot 启动一个 `getupdates` 长轮询循环；`notifystart`/`notifystop` 为尽力而为通知。
- 去重：以 `message_id` 作为 `InboundMessage.key`，由核心持久去重；适配器保留进程内二级去重。
- 回复：`replyTarget = { kind: 'ilink', userId, contextToken }`，`send` 用 `sendmessage` 发送单个文本项。
- 会话类型固定 `dm`；授权按发送者（`authorizationTarget` 的 user 分支）生效。
- 游标只在内存中保存：进程重启后以空游标开始长轮询，重复下发的历史消息由持久去重拦截。
- 扫码登录：`get_bot_qrcode?bot_type=3` 取 `qrcode` 与 `qrcode_img_content`，对 `qrcode_img_content` 渲染二维码；`get_qrcode_status` 长轮询（35 s），`need_verifycode` 时输入手机上的数字作为 `verify_code` 再轮询；`scaned_but_redirect` 后改用 `redirect_host`；`confirmed` 返回 `ilink_bot_id`、`bot_token`、`ilink_user_id`、`baseurl`。`expired` / `verify_code_blocked` / `binded_redirect` 结束本次登录。

## 3. 已知限制

- 群聊不可用（协议不支持）。
- 仅文本；媒体消息被忽略（入站非文本项跳过，回复只发文本）。
- 24 小时内用户未再发消息时，主动回复会失败（`ret: -2`），适配器把错误返回给核心 Outbox。
- 扫码登录只在配置页完成绑定；`binded_redirect` 表示该微信已绑定到别的实例，不会签发新凭据。
- 用户改名/头像等信息未获取（协议里只有稳定的用户 ID）。
