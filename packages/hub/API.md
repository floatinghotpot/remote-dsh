# rdsh-hub 层 1 API 契约（API.md）

> **协议先行纪律**：层 1 是 rdsh-app / rdsh-weapp / 第三方接入的依据；任何端点/字段/错误码变更必须先改本文件，再改实现，并补 conformance/单测。
> 既有端点（login/refresh/logout/password/hosts/join-token/events 等）在 M3 已冻结，见各自实现；本文档记录 **08-saas 新增端点**（注册/验证/手机号/计费/删除）。

约定：请求/响应均 `application/json`；错误统一 `{ "error": { "code", "message" } }`（`retry-after` 秒数用于限流）。认证 = `Authorization: Bearer <access>` 或 Cookie `rdsh_hub_session`。续期凭证 = HttpOnly cookie `rdsh_hub_refresh`（`Path=/api/auth`）；`POST /api/auth/refresh` 支持「cookie 优先、body `refreshToken` 回退」。

## 1. 注册（S1）

### POST /api/auth/register —— 发起注册（发码）
请求：`{ "channel": "email" | "phone", "identifier": string, "password": string }`
- email：合法邮箱（trim + 小写）；phone：+86 11 位（`/^1[3-9]\d{9}$/`）。
- password ≥ 8 位。
- 前置：`config.registration === "open"`，否则 404 `REGISTRATION_DISABLED`（防 bot 探测）；`channel=phone` 时 `config.sms` 必须配置，否则 400 `SMS_DISABLED`；`channel=email` 时 `config.email` 必须配置，否则 400 `EMAIL_DISABLED`。
- 发码限流：IP 10 次/分钟；重发 60s；防轰炸（phone ≤3/天，email ≤5/天）。
- 行为：identifier 已存在且已激活 → 409 `ALREADY_EXISTS`（防枚举则统一 ok？——注册场景返回明确错误，见 §7 待定）；否则建 `account_status=pending` 用户（`name = identifier`）+ 发 6 位码。
响应：`200 { "ok": true }`（不返回是否已存在，防枚举）

### POST /api/auth/register/resend —— 重发验证码
请求：`{ "channel", "identifier" }`；约束同 register 的重发限流。

### POST /api/auth/verify —— 验证并激活
请求：`{ "channel", "identifier", "code" }`
- 校验码（一次性、10 分钟、attempts≤5）；成功 → `account_status=active` + `plan_status=trial` + `trial_started_at=now` + `plan_expires_at=now+3d`，自动登录。
响应：`200 { "accessToken", "refreshToken", "user": { "id", "name", "displayName" } }`
错误：`400 BAD_CODE` / `429 RATE_LIMITED`

## 2. 手机号管理（S1，`config.sms` 关闭时整体 400 `SMS_DISABLED`）

### POST /api/account/phone —— 绑定/换绑（发短信码）
认证：需要。请求 `{ "phone": "+86 11 位" }`；换绑重验；解绑后 24h 内不能重绑（`429 UNBIND_COOLDOWN`）。

### POST /api/account/phone/verify —— 验证
认证：需要。请求 `{ "phone", "code" }` → `phone_verified=1`。

### POST /api/account/phone/unbind —— 解绑
认证：需要。清 phone + verified。

## 3. 计费（S2）

### GET /api/billing/plans —— 套餐列表
响应：`{ "plans": [ { "id", "name", "hosts", "priceCny", "priceUsd?", "intervalMonths", "vipTier?" } ] }`（来源 `config.billing.plans`；`priceUsd` 可选，美元，缺省时客户端按人民币展示；`intervalMonths` 为周期月数，订阅到期按日历月顺延）

- **`hosts`** = 该档**可接入云端中转的主机数**（⚠️ 术语见 §13.2 —— **不是**"用户拥有几台主机"；客户端档位对比表显示的就是它）。
- **`vipTier`** = 档位：`1` 标准版 / `2` 专业版 / `3` 旗舰版（可扩展）。客户端据此显示用户在**哪一档**（见 §13）。**缺省按 `plans[]` 声明顺序推导为 1/2/3**（向后兼容存量配置；`vipTier` 只影响展示/对比表，权益与配额由 `hosts` 决定）；同一 `billing.plans` 内**不可重复**（重复会在启动时报错）。
  > 客户端不要用"价格排序"或"数组下标"猜档位 —— 必须用本字段。

### GET /api/billing/subscription —— 当前订阅状态
认证：需要。响应 `{ "planStatus", "planId", "planExpiresAt", "channel", "willRenew", "status", "hostQuota", "hostsInUse" }`

- `planStatus` = **账号级**状态（`internal | trial | subscribed | grace | free`，见 §13），与 `status`（订阅**行**状态）不是一回事。
- `planId` = 当前有效订阅的档位 id（与 `billing.plans[].id`、商店商品 id 同一命名空间）；无订阅为 `null`。
- `channel` = 购买渠道（由下单/回调写入，如 `apple` / `google` / `unicpay`）；无订阅为 `null`。
- `willRenew` = 是否自动续费；`status` = 订阅**行**状态，由支付渠道回调写入（如 `active` / `grace` / `expired` / `revoked`），`canceled`（取消自动续费，由渠道回调或管理台写入）。
- `hostQuota` / `hostsInUse` 语义见 §13.2（**可接入云端中转的主机数**，不是"拥有几台主机"）。

### GET /api/credits/balance —— 点数余额
认证：需要。响应 `{ "purchased", "bonusCarried", "bonusCurrent", "total" }`（**微单位**，客户端 ÷10000 转点数；分桶语义见 §3 点数段）。

### GET /api/credits/usage?from=YYYY-MM-DD&to=YYYY-MM-DD —— 中转消耗查询（31-relay-billing）
认证：需要。`from`/`to` **必填**（`YYYY-MM-DD`），`from ≤ to` 且 `to - from ≤ 366` 天。响应：

```json
{ "totalMicro": 1234567, "days": [{ "date": "YYYY-MM-DD", "micro": 12345 }] }
```

- `totalMicro` = 累计消耗（**微单位**，全部 relay 中转消耗，含历史）；`days` = 按日序列（**微单位**），按节点区域日切日，`date` 升序只含有消耗的日。
- 数据口径 = 中转流量扣减（`reason=consume_relay`）的水位聚合；与 `GET /api/credits/balance`（实时余额）职责分开。

### GET /api/credits/spend-daily?from=YYYY-MM-DD&to=YYYY-MM-DD —— 每日总点数消耗（relay + LLM + voice）
认证：需要。`from`/`to` **必填**（`YYYY-MM-DD`），`from ≤ to` 且 `to - from ≤ 366` 天。响应：

```json
{ "totalMicro": 1234567, "days": [{ "date": "YYYY-MM-DD", "micro": 12345 }] }
```

- `totalMicro` = 所选区间内三来源（中转 relay + LLM token + 语音 ASR/TTS）**扣点之和**（**微单位**，客户端 ÷10000 转点数）；`days` = 按日序列，`date` 升序只含有消耗的日。
- 数据口径 = `relay_charge` / `llm_usage_daily` / `voice_usage_daily` 三张日累计表的 `charged_micro` 按天 UNION 聚合（不含逐笔 credits_ledger）。

### GET /api/credits/tiers —— 点数充值档位（公开）
响应 `{ "tiers": [{ "id", "credits", "priceCny", "priceUsd"? }] }` —— 档位即 `config.billing.credits`（商品清单的 `products.consumable[]`）。
portal 后台充值页据此渲染档位（不再前端写死；与 `/api/billing/plans` 同为公开营销信息）。

### POST /api/credits/recharge —— 点数充值下单（unicpay consumable）
认证：需要。请求 `{ "goodsId", "scene"? }` → 经 unicpay 下单（`goodsId` **由平台定价**，见下）→ 返回支付参数。
- `goodsId` 必须在 **`config.billing.credits[]`** 里；否则 `400 BAD_REQUEST`（未知 goodsId）。
- unicpay 未配置时 `404 NOT_CONFIGURED`。

### POST /api/billing/order/check —— 主动查单 + 幂等补发（34-payment-order-check）
认证：需要。请求 `{ "appOrderId" }` → 先读本地订单，未 `paid` 则**主动向平台查**（`GET /v1/pay/order`），若平台已支付而本地未入账则**幂等补发**。
- 响应 `{ "status": "paid" | "pending" | "closed" | "refunded", "delivered": boolean }`。
- **归属校验**：不存在或非本人订单一律 `404`（不泄露他人订单是否存在）。
- 补发复用 webhook 的 `deliverUnicpayPaidOrder`（同一 `created→paid` 守卫 + 幂等键 `unicpay:<paymentId>`），**绝不重复发放**。
- 平台已支付但**金额不符** ⇒ `502 AMOUNT_MISMATCH`（不入账）；平台调用失败 ⇒ `502 UPSTREAM_ERROR`。
- 依赖下单时落库的 `orders.ticket` / `orders.payment_id`（旧订单无这两列则不可查）。

### POST /api/billing/unicpay/initiate —— A 类（微信）下单代理
认证：需要。请求 `{ "goodsId", "scene"? }`（`scene` ∈ `app|native|miniapp|alipay|h5|jsapi`，缺省 `app`）→ 转发 unicpay `initiate` + `prepay` → 返回 `{ "appOrderId", "ticket", "payParams" }`。
- `goodsId` **同时接受订阅与点数档位**：命中 `config.billing.plans[]` ⇒ 转发 `orderType=subscription`；命中 `config.billing.credits[]` ⇒ 转发 `orderType=payment`（与 `/api/credits/recharge` 一致）。
  App 的 `shop_page`（点数）与 `vip_page`（订阅）都走本端点（`payWechat` → `createUnicpayOrder`）；portal 网页订阅 native/h5/jsapi 也走本端点。
- `scene=h5`：`prepay` 带 `clientIp`，返回 `payParams={kind:"h5", h5Url}`；`scene=jsapi`：`prepay` 带公众号 `openid`（经 OAuth 换取的签名 Cookie，须与登录用户一致），返回 `payParams={kind:"jsapi", prepay:{appId,timeStamp,nonceStr,package,signType,paySign}}`。
- 两个列表都不命中 ⇒ `400 BAD_REQUEST`（`unknown goodsId`）。id 不会跨段重复（配置校验保证），故不会歧义。
- `jsapi` 缺 openid ⇒ `400 JSAPI_OPENID_REQUIRED`；unicpay 未配置时 `404 NOT_CONFIGURED`。

### POST /api/billing/unicpay/store/verify —— B 类（商店）收据校验代理
认证：需要。请求 `{ "store", "storeProductId", "receipt" }` → hub 验登录态后补 HMAC 转发 unicpay `store/verify` → 返回 `{ "purchase", "goodsType" }`（`goodsType` 供客户端判定充值/订阅）。
- `store` = 商店标识字符串，**只允许小写字母、1–32 字符（`^[a-z]{1,32}$`）**；权威枚举由 unicpay 平台维护（如 `apple` / `google` / `huawei`），hub 只做格式校验后**透传、不枚举**——平台新增渠道（如 amazon）时 hub 无需改。
- `storeProductId`、`receipt` 非空；`receipt` 为商店回执（Apple StoreKit2 JWS / Google purchaseToken / Huawei purchaseData JSON）。
- `store` 未在平台注册时由 unicpay 返回 `unsupported store`（透传为上游错误）；unicpay 未配置时 `404 NOT_CONFIGURED`。
- **`purchase` 语义（consumable 点数）**：只有平台验签成功**且 hub 能完成点数映射**时才返回 `"purchased"`；若 `goodsId` 不在本地点数档位（目录漂移）或缺少 `storeTransactionId`，返回 `"purchase": null`——客户端必须按 transient 处理（保留收据，不 finish/consume），等配置修复后由平台 webhook 重试补入账。
- **`purchase` 语义（subscription 订阅）**：平台返回 `goodsType="subscription"` 且 `purchase="purchased"` 时，hub 依据响应中的 `subscription` 事实**即时授予订阅权益**（复用 webhook 同一状态机）：
  - 有合法 `subscription` 事实（`id` 非空、`status="active"`、`expiresAt` 有效）→ 落订阅行 + `planStatus=subscribed` + 发首月赠点，返回 `"purchased"`；
  - `goodsId` 不在 `config.billing.plans[]`（目录漂移）→ 返回 `"purchase": null`（fail-closed，SDK 保留收据重试）；
  - `subscription` 事实缺失或异常（缺 `id` / 非 `active` / `expiresAt` 无效）→ 返回 `"purchase": null`（fail-closed）；
  - 订阅已 `revoked` 终态（迟到 verify）→ 不复活订阅，但仍返回 `"purchased"`（终态 no-op，避免 SDK 永续重试）；
  - 旧平台响应无 `subscription` 字段 → 返回 `"purchased"`，权益仍等异步 webhook 授予（不阻塞购买）。
- **错误语义**（客户端按此分流）：`401` = 鉴权失败（session/HMAC）；`422 invalid_receipt` = 收据无效（终态，可 finish/consume）；`502 channel_error` / 其它 `5xx` = 上游不可用（可重试，保留收据）；`400` = 请求非法；`404` = 未配置 / 未知 store product（配置类，**不得**当收据无效终态）。
- **webhook `store.purchase.*`**：`goodsId` 未映射时 hub 返回 `503 UNKNOWN_GOODS`（不 ack），由 unicpay outbox 退避重试；配置修复后同一事件自动补入账。

### 点数档位配置：`config.billing.productsFile`
```json
"billing": {
  "productsFile": "/abs/path/to/iap_products.json"
}
```
**单一真相** = App 仓库的 `assets/iap_products.json`（App 展示、商店商品导出、hub 记账**三方共用一份**）。
**格式规范（normative）**：私有仓 `doc/overview/iap-products-spec.md` —— 字段语义、约束与各消费方映射以它为准。
部署：`scp` 该文件到服务器 + 在 `hub.json` 写**绝对路径**；hub 启动时读 `products.consumable[]`。

| 文件字段 | 说明 |
|---|---|
| `id` | 商品 id（= unicpay 登记的 `goodsId`）；同一文件内**不可重复**（也**不可跨段重复**：同一个 id 不能既是点数又是套餐） |
| `package.credits` | 该档**送多少点数**（正整数，非微单位；嵌套在 `package` 对象里） |
| `priceCNY` | 下单记账金额（元） |
| `priceUSD` | 美元锚定价（仅元数据，hub 逻辑不读） |

- **配置错误要吵**：路径写了但**读不到 / JSON 坏 / 缺 `products.consumable`** ⇒ **启动失败**（不会静默变成"不卖点数"）。
- 未配 `productsFile` 时可用 `billing.credits[]` 内联（字段同表，拼写 `priceCny`/`priceUsd` 亦可）作为自托管/测试兜底；**两者都给时以文件为准**。
- **都不给 ⇒ 空数组 ⇒ 不卖点数**（充值下单与入账都拒绝未知 goodsId）。

同一份文件的 **`products.subscription[]` → 套餐（`billing.plans`）**，hub 不再手工配置套餐：

| 文件字段 | → hub | 说明 |
|---|---|---|
| `id` | `plans[].id` | 下单/订阅/权限匹配 |
| `l10nName["zh-CN"]` | `plans[].name` | **键缺失时回落 `en`**；键存在但为空 ⇒ 启动失败；**只用于支付订单主题**（App 显示套餐名用 App 自己的本地化文案） |
| `package.hosts` | `plans[].hosts` | host 配额（正整数） |
| `priceCNY` / `priceUSD` | `plans[].priceCny` / `priceUsd` | 下单金额 / 展示元数据 |
| `duration {unit, count}` | `plans[].intervalMonths` | `month`→count、`year`→12×count；**只接受 month/year**（hub 按日历月顺延到期日，`day`/`week` 会启动失败） |
| `package.vip_tier` | `plans[].vipTier` | 缺省按声明顺序 1,2,3…；同档不可重复 |
| `package.credits` | `plans[].bonusCredits` | 每月赠点数（缺省 0） |

- **文件优先**：配了 `productsFile` 时，`billing.plans[]` 内联配置**被忽略**（两者都给以文件为准）；未配 `productsFile` 时仍可用内联 `billing.plans[]`（自托管/测试）。
- 订阅条目字段缺失/非法（无 `l10nName`、`duration.unit` 不是 month/year、`package.hosts` 非正整数…）⇒ **启动失败并指出字段**。
- hub **不硬编码档位**，也**不在运行时向收款平台拉目录**（清单随部署一起放）。

### 订阅赠点数：`config.billing.plans[].bonusCredits`
每月按档位赠点数（正整数，单位**点数**；缺省 `0` = 不赠）。入 `bonus_current` 桶，每月 1 号按「结转一次」结算（`bonus_current` 剩余 → `bonus_carried`，旧 `bonus_carried` 清零）。数值见 09 R14。

## 4. 账号信息与删除（S2，R7）

> **账号展示名（displayName，2026-12-17）**：`name` 仍是唯一登录标识、不可改；`displayName` 是展示名（可重名、可改）。所有返回 `user` 的登录/验证接口都带 `displayName`，值为**有效展示名**（`display_name` 非空取它，否则回退 `name`）。新账号初始展示名：邮箱 / 手机注册为本地化占位名（如「鲸语通用户{id}」/ `WhaleLink User {id}`）；微信 / Apple 自动建号优先昵称 / 姓名，否则占位名；管理台 / CLI 建号回退 `name`。

### GET /api/account —— 当前账号信息（绑定状态）
认证：需要。响应：`{ "name", "displayName", "role", "email": string|null, "emailVerified": bool, "phone": string|null, "phoneVerified": bool, "totpEnabled": bool, "wechatBound": bool, "wechatNickname": string|null, "appleBound": bool, "smsEnabled": bool, "planStatus": string|null, "planExpiresAt": number|null, "planId": string|null }`
（email/phone 为完整值，客户端自行脱敏显示；`smsEnabled` = `config.sms` 是否配置，供前端隐藏手机号入口；`role` = `user | readonly | operator | admin`，见 §10。）

### PATCH /api/account —— 修改展示名
认证：需要。请求 `{ "displayName": string }`（trim 后 1–32 个用户可见字符，禁止纯空白 / 换行 / 控制字符；不要求唯一）。响应：`{ "ok": true, "displayName": string }`。校验失败 `400 BAD_REQUEST`。

### DELETE /api/account —— 自助删除
认证：需要。请求 `{ "password" }`（二次确认）。行为：立即断全部隧道 + 删个人数据（邮箱/手机号/hosts/隧道/refresh/join/共享/审计），`payments`+`orders` 保留脱敏账务字段（金额/时间/渠道单号）；审计留痕。
响应：`200 { "ok": true }`

### 两步验证（2FA，S2）

#### POST /api/account/2fa/enable —— 开启 2FA 第一步
认证：需要。响应：`{ "secret": string, "otpauthUrl": string }`（**不落库**）。`otpauthUrl` 格式：`otpauth://totp/remote-dsh:<encodeURIComponent(账号名)>?secret=<secret>&issuer=remote-dsh&algorithm=SHA1&digits=6&period=30`——label 的账号名为当前登录账号名（URL 编码）；`secret` 为 base32，保持原样不编码；显式 `algorithm/digits/period` 与服务器算法一致。

#### POST /api/account/2fa/verify —— 激活 2FA（第二步）
认证：需要。请求 `{ "secret": string, "code": string }`；用 `secret` 校验当前 TOTP，通过才落库（`totpSecret`）。响应：`200 { "ok": true }`。

#### POST /api/account/2fa/disable —— 关闭 2FA
认证：需要。请求 `{ "code": string }`（当前 TOTP）。行为：清 `totpSecret` + `ver+1`（全端会话失效）。响应：`200 { "ok": true }`。

## 5. 配额钩子（S1，/api/hosts/register 内）

`/api/hosts/register` 建 host 前按 `plan_status` 检查 **可接入云端中转的主机数**（⚠️ 语义与术语见 §13.2 —— **不是**「用户拥有几台主机」）：`internal` 不限；`NULL`=0（无权限）；`trial`=1；`subscribed`=plan.hosts；`free`/`grace`（grace 保留原配额，按原 plan.hosts）。超限 → `403 QUOTA_EXCEEDED`。

### 5.1 重绑去重：请求体 `deviceId`（2026-11-06）

请求体可带 `{ "deviceId": string }` —— rdsh 在安装期生成的设备标识（base64url，16–128 字符；
**只做身份匹配，不在任何读接口返回**，与 `e2eePublicKey` 职责分离）。

- 命中规则：同 `owner` + 同 `deviceId`，且 `revoked_at IS NULL` **或** `revoked_by = 'user'`；
- 命中后：清 `revoked_at`（复活）、**轮换 host token**（旧 token 立即失效）、保留 `hostId`/`name`/共享关系；
- 未命中、或未携带（老客户端）、或值非法：照旧新建主机（行为与升级前一致）；
- **复用不新增主机，所以不经过上文的配额检查**。

- **吊销来源区分**：`revoked_by = 'user'`（`rdsh leave` 解绑 / 用户在 App 删除）→ 可复活；
  `revoked_by = 'admin'`（管理台吊销）或老数据 `NULL` → **不复活**，本次注册新建一条主机。
  否则管理员处置会被"重绑一次"抹掉。
- **唯一性**：`hosts(owner_id, device_id) WHERE device_id IS NOT NULL` 部分唯一索引——同一账号同一设备
  最多一条「活跃或可复活」记录；管理员吊销会同时把该行 `device_id` 置空（释放槽位），所以重绑能新建一条。

> 为什么要含 user 吊销行：`rdsh leave`（解绑）会 selfRevoke 把行置为 revoked；
> 若只匹配未吊销行，「解绑→绑定」每轮都会新建一条 host，账号里留下永远离线的僵尸记录。

## 6. 状态机语义（req §2.5，非端点）

`account_status`: pending → active → banned | deleted（封禁/删除）。
`plan_status`: NULL（pending/deleted，无权限）→ trial → subscribed | grace → free；grace 3 天；free 离线 host 数据保留 30 天；`internal` 为永久专属档（不参与状态机）。

## 7. 客户端能力（公开，未认证）

### GET /api/capabilities
认证：不需要。响应：`{ "registration": "open"|"closed", "emailEnabled": bool, "smsEnabled": bool, "captchaProvider": "arithmetic"|"none"|"aliyun", "site": {...}, "beian": {...} }`
（供注册页/找回密码页显隐手机号通道等入口；`smsEnabled` = `config.sms` 是否配置，`emailEnabled` = `config.email` 是否配置。）
- `site`：来自 `config.site`（`name/url/productUrl/termsUrl/privacyUrl` 可选字符串 + `footer` 可选数组 `[{text, href?}]`）——页脚公司导航与信息行（地址/版权/许可/备案等，运营方自定义，`href` 可选外链）；
- `beian`：来自 `config.beian`（`icp/icpUrl/gongan/gonganUrl`，全部可选）——兼容保留（页脚渲染由 `site.footer` 承担）。

## 8. 待定/备注（实现期标注）

- 注册 identifier 已存在：**已定（2026-08-26 用户拍板 A）**——返回 `409 ALREADY_EXISTS`（公开注册场景，用户需知晓"该邮箱/手机号已被占用"；不做防枚举的统一 ok）。
- 短信真发依赖阿里云签名/模板审核；`config.sms` 缺省关闭（log provider 用于测试）。
- **2026-08-30**：`POST /api/auth/totp` 新增可选 `trustDevice: bool`（true → 附带 30 天可信设备 cookie `rdsh_trusted`，30 天内该浏览器再登录免输 TOTP）；`POST /api/auth/login` 在可信设备有效时直接签发会话（跳过 requiresTotp）。可信设备 token 签名含 `ver`，改密即全体失效。

## 9. 微信 OAuth（JSAPI 前置，S3）

JSAPI 支付需用户 openid（公众号 OAuth2）。门户在微信内浏览器先跳授权，再由后端取 openid 存签名 Cookie：

### GET /api/wechat/oauth/authorize —— 发起授权
认证：需要。`?redirect=<path>`（站内相对路径，校验防开放重定向）→ 302 到微信 OAuth（`snsapi_base`，`state` 携带 redirect）。

### GET /api/wechat/oauth/callback —— 授权回调（code 换 openid）
微信回调 `?code=&state=` → 后端以 `appid`/`appSecret` 调 `api.weixin.qq.com/sns/oauth2/access_token` 换 openid → 签**短期 HttpOnly Cookie**（openid 短期有效）→ 302 回 `state.redirect`。
错误：`400 OAUTH_FAILED`；`config.billing.wechatOauth.appSecret` 未配置时 authorize 返回 `400 WECHAT_OAUTH_DISABLED`。

## 10. 管理面（/api/admin/*，2026-08-30 新增）

**认证模型**：
- 独立管理会话 cookie `rdsh_admin_session`（30 分钟短会话，HttpOnly，JWT 含 `admin` 标记 + ver 绑定）。
- 登录三步：有效门户会话（`rdsh_hub_session`）→ 角色 ∈ `{readonly, operator, admin}`（`HubAuth.isAdminRole`）→ 2FA（账号必须已开启 TOTP）。
- **免二次输入**：可信设备 cookie `rdsh_trusted`（30 天，ver 绑定）或门户 access token 的 `totpVerifiedAt` 距今 < 30 分钟 → 免输 TOTP 直接签发管理会话（仍要求账号已开 2FA）。
- 所有写操作需请求体 `reason`（原因，必填）+ 写审计（`source='admin'`、actor、reason）。
- 管理 UI 挂载在 `/portal/admin`（门户 SPA 内），旧 `/admin` 302 重定向。

### POST /api/admin/login
认证：门户会话。请求 `{ "totp": string, "trustDevice"?: bool }`；`totp` 在免二次输入窗口内可为空。
响应：`200 { "ok": true }` + `set-cookie: rdsh_admin_session`。
错误：`401 UNAUTHORIZED`（未登录门户）/ `403 TOTP_REQUIRED`（未开 2FA 或需 TOTP）。

### POST /api/admin/logout —— 清 `rdsh_admin_session` cookie。

### GET /api/admin/me —— `{ userId, name, role }`

### GET /api/admin/credits?userId= —— 用户点数账本

管理面认证。`userId` 必填正整数，否则 400 `BAD_REQUEST`。

响应：`{ "balances": { "purchased", "bonusCarried", "bonusCurrent", "total" }, "ledger": [ { "id", "delta", "bucket", "reason", "sourceType", "sourceId", "idempotencyKey", "balanceAfter", "createdAt" } ] }`

- 金额与变动均为整数**微单位**（1 点数 = 10000）。
- `ledger` 按 id 倒序，最多返回 1000 条；`bucket ∈ purchased | bonus_carried | bonus_current`；`reason ∈ recharge | bonus_subscription | refund | expire | carry_over`。
- 管理台「用户详情 → 点数余额 / 点数流水」即消费本接口。

### GET /api/admin/dashboard —— 运营总览统计。

### GET /api/admin/users/{id} —— 用户详情

管理面认证。→ `{ "user": {...}, ... }`（含订阅、主机、用量摘要；`user` 含 `displayName`（有效展示名）与 `name`）；不存在 404。

### GET /api/admin/users?q=&role=&status=&planStatus=&lastLoginFrom=&lastLoginTo=&limit=&offset=
管理面认证。分页 + 过滤，响应 `{ "users": [{ ...UserRow, hostCount }], "total" }`；`limit` 默认 50、上限 200。
- `q`：模糊匹配 name/email/phone。
- `role`：角色精确匹配（`user | readonly | operator | admin`）。
- `status`：`active`（账号正常且未临时锁定）/ `banned` / `locked`。
- `planStatus`：`internal | subscribed | grace | trial | free | none`；`none` 匹配 `plan_status IS NULL`；非法值返回 `400 BAD_REQUEST`。
- `lastLoginFrom` / `lastLoginTo`：最后登录时间（毫秒时间戳）；从未登录的账号被排除。
- `total` 为过滤后的总数。

### POST /api/admin/users/{id}/{action}
`action` ∈ `ban | unban | reset-password | unlock | reset-2fa | plan | set-role | set-display-name | delete | grant-trial | grant-subscription`
- 均需 `reason`。
- `grant-trial`：`{ days: number(1..3650), reason }` → 写 `trial`，到期 = `max(now, 当前到期) + days`；若账号已有有效订阅 → `409 CONFLICT`。RBAC：`operator`。
- `grant-subscription`：`{ planId: string, days?: number, expiresAtMs?: number, amountCny?: number(默认 0), reason }`（`days` 与 `expiresAtMs` 二选一）→ 建订单(paid/manual) + **停用旧有效订阅** + 建新订阅 + `subscribed`。`planId` 必须在 `billing.plans`。RBAC：`admin`。
- `plan`（收紧）：`planStatus` ∈ internal/subscribed/grace/free/trial + 可选 `expiresAtMs`；`subscribed` 必须已有有效订阅（否则 `400`）；`internal` 不得携带 `expiresAtMs`（否则 `400`，永久）；`null` **拒绝**（要清空计费用 `free`）。
- 其余：`reset-password` 另需 `password`（≥8 位）；`set-role` 另需 `role`（user/readonly/operator/admin）；`set-display-name` 另需 `displayName`（校验同 PATCH /api/account）。
- RBAC：`operator` 可 ban/unban/reset-password/unlock/reset-2fa/plan/grant-trial/set-display-name；`admin` 可 set-role/delete/grant-subscription。
- **自我保护**：不能删除自己 / 修改自己角色 / 移除自己（`403 FORBIDDEN`）。

### POST /api/admin/users —— 管理台建号
`{ identifier: string, password: string(≥8), role?: user|readonly|operator|admin(默认 user), mustChange?: bool(默认 true), trialDays?: number(1..3650) | expiresAtMs?: number(遗留), reason }`
- `trialDays` 与 `expiresAtMs` 二选一（同给 → 400）；都不给 → **永久无限**（`plan=internal`、无到期，专属账号）。
- 带试用时写 `plan=trial` + 到期时间（**不再写 `null`+到期**）；`expiresAtMs` 为遗留字段，等价"试用到该时刻"。

### GET /api/admin/hosts?q=&limit=&offset=&online=&region=
分页 + 模糊搜索（主机名/归属用户名，JOIN users）。响应 `{ "hosts": [{ ...HostRow（不含 deviceId）, ownerName, online, nodeName, nodeAdvertiseUrl }], "total" }`。
> `deviceId` 是内部匹配键，**不出现在任何读接口**（含管理面）。
> 74：`HostRow` 新增 `region` / `regionSource` / `regionUpdatedAt` / `pendingMigrateAt`；`region` 过滤按主机区域（未推断按 defaultRegion）筛选。

### POST /api/admin/hosts/{id}/region —— 手动覆盖主机区域（`operator`；需 `reason`）
`{ "region": "cn"|"apac"|"eu"|"us"|null }`：给值 → 设 `region_source=manual`（不再被 IP 推断改写）；
`null` → 清除覆盖（`region_source=''`，下次握手重新推断）。响应 `{ "ok": true }`。审计 `host.region.override`。

### POST /api/admin/hosts/{id}/reassign；POST /api/admin/hosts/reassign —— 请求重新分配主机（`operator`；需 `reason`）
- 单台：`{ "reason" }`；批量：`{ "hostIds": string[], "reason" }` → `{ "ok": true, "queued": number }`。
- 写 `pending_migrate_at`，下一轮 N5 心跳/同步下发 `migrateTo`（目标按主机区域逐台选）；迁移为**等空闲**（relay 在活跃流归零后发 REDIRECT，不打断会话）；重复触发幂等。审计 `host.reassign`。

### POST /api/admin/hosts/{id}/revoke —— 吊销主机（需 `reason`，`operator` 及以上）

效果：**软删该主机**（`revoked_at` + `revoked_by='admin'`，host token 立即失效 → 隧道断开、再连 401）+ **吊销该主机名下所有 LLM key** + 审计 `admin.revoke-host`。

**这只是"掐掉这一台"，不是"封这个人"**：

- 账号不受影响，仍可用其他主机；
- 该设备/用户仍可**重新接入**（用其账号的 join token 再 `rdsh join`）——重绑会**新建一条主机**，
  不会复活被管理员吊销的那条（`revoked_by='admin'` 的行不可复活）；
- 要禁止该用户继续使用，请用 **`banUser`（账号封禁）**，而不是吊销主机。

### GET /api/admin/orders —— 订单列表；GET /api/admin/payments —— 支付流水；GET /api/admin/audit —— 审计日志
订单/支付/审计列表；audit 支持 `?userId=&event=&since=&source=`；audit.csv 全量导出（90 天保留）。

### POST /api/admin/orders/{id}/refund —— 人工退款（`operator`；仅 `paid` 订单；置 refunded + 取消订阅降免费档）。

### POST /api/admin/credit —— 手动补单入账（`admin` only）：`{ userId, planId, amountCny, expiresAtMs }` + `reason`。`planId` 必须在 `billing.plans`；重复补单会停用旧有效订阅（单有效订阅）。

### GET /api/admin/health —— `{ uptimeSeconds, tunnelCount, onlineHosts, dbSize, version, lastBackupAt, events: { subscriptions }, userCache: { size }, usage: { flushRows, flushMs, dirty }, n2: { lastBodyBytes }, relay: { nodes, connections }, relayAllocation: { defaultRegion, fallbackRegions, fallback, unknown, assignment: [{ hostRegion, nodeRegion, count }] } }`（后 5 项为 70 U6 容量指标分项；`relayAllocation` 为 74 的区域分配观测）

### GET /api/admin/cluster —— 集群实例列表（71 U5）：`{ "instances": [{ url, region, version, lastSeenAt }], "relayBuiltin": boolean }`
`instances` 来自 `hub_instances`（每实例 30s 自注册；只返回 90s 内有心跳的活跃实例）。`relayBuiltin` 是当前进程生效的 `relay.builtin`。

### POST /api/admin/cluster/relay-builtin —— `{ builtin: boolean }`，写 `hub.json` 的 `relay.builtin`（原子写 + JSON 校验）
返回 `{ ok, builtin, restartRequired: true }`；配置仅在启动时读取，**需重启 hub 生效**。多实例（双活）必须 `builtin=false`，否则 hub 继续持有内置隧道。

### POST /api/admin/geoip/reload —— 热加载 GeoIP 库（`operator` 及以上）
响应 `{ "ok": true }`；未配置 `relayAllocation.geoip` → 400 `BAD_REQUEST`。部署侧下载新 `.mmdb` 并原子替换后调用此端点触发 `reload()`（不重启 Hub）；审计 `geoip.reload`。

### GET /api/admin/config —— 脱敏后的运行时配置。

### GET /api/admin/admins；POST /api/admin/admins/{id}/{action} —— 管理员管理（`admin` only；`role` 请求体 `{ role, reason }`；不能操作自己）。

### GET /api/admin/nodes；POST /api/admin/nodes —— 中继节点

管理面认证（`admin`/`operator`）。

- `GET` → `{ "nodes": [...], "total": number }`
- `POST` `{ "name", "advertiseUrl", "region" }` → 节点对象；缺字段 400 `BAD_REQUEST`。74：`region` 必填（`cn|apac|eu|us`），且 `advertiseUrl` 的 host 必须落在 host-cookie 根域下，否则 400。

### GET /api/admin/nodes/{id}；POST /api/admin/nodes/{id}/{action}

- `GET {id}` → `{ "node": { ..., "hostCount", "bandwidth" }, "hosts": [...] }`；不存在 404 `NOT_FOUND`。
- `POST {id}/{action}`，`action ∈ rename | revoke | toggle | enable | disable`（`rename` 需 `{ "name" }`；其余带 `reason`；`enable` 可带 `{ "region" }` 一并设置区域）→ `{ "ok": true }`。
- 74：`POST /api/admin/nodes/{id}/region` —— `{ "region", "reason" }` 设置放置区域；审计 `node.region.set`。启用未设置区域的节点会被拒绝（400）。

### GET /api/admin/join-tokens；POST /api/admin/join-tokens —— 节点接入码

- `GET` → `{ "tokens": [...] }`；`POST` `{ "name" }` → 新建记录（明文 token 仅首次返回）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/admin/join-tokens/{id}/{action}` | `action ∈ revoke \| rename` → `{ "ok": true }` |
| GET | `/api/admin/join-tokens/{id}/token` | → `{ "token": "..." }`（**明文，敏感，仅管理面**） |
| GET | `/api/admin/join-tokens/{id}/events` | → `{ "events": [...] }`（该接入码的使用事件） |

### GET /api/admin/audit.csv —— 审计导出（CSV）

管理面认证。响应 `text/csv; charset=utf-8`，表头固定：
`id,created_at,user_id,event,source,detail`（所有字段带双引号，`detail` 内部引号转义）。

## 11. 用量统计（11-usage-analytics，2026-10-10 新增）

用量（中转/直连流量字节、本地/云端语音时长、云端/本地朗读字符数、中转时长、会话数）端侧统计 → 上报 `usage_daily`（user×day 聚合，幂等 UPSERT 按字段 `MAX` 合并）。本期**全部端侧、仅展示**；服务端可信计量后置到 30-relay-node。

### POST /api/usage/report —— 上报一天用量（用户会话认证，App 语音用）

请求（`date` 与 8 个既有数值字段**全部必填**，缺任一字段即 `400`；数值均为**非负整数**；`date` 为客户端所在区域时区的日界）。`cloudTtsChars`/`localTtsChars` 为 **32-tts-usage 新增、可选、缺省 0**（向后兼容：旧客户端不上报这两个字段也照常受理）：

```json
{ "date": "YYYY-MM-DD", "relaySeconds": 0, "relayBytesUp": 0, "relayBytesDown": 0, "directBytesUp": 0, "directBytesDown": 0, "cloudAsrSeconds": 0, "localAsrSeconds": 0, "sessions": 0, "cloudTtsChars": 0, "localTtsChars": 0 }
```

语义：**当天累计值**；UPSERT 按字段 `MAX` 合并（网关字节与 App 语音/朗读各源只影响自己的字段，重复上报结果一致）。响应 `200 {"ok":true, "creditsBalance": <微单位>}`（`creditsBalance` 为 **31-relay-billing 新增**的总余额，微单位，客户端 ÷10000 转点数）；`400 BAD_REQUEST`（字段非法）；`401 UNAUTHORIZED`。

### GET /api/usage?from=YYYY-MM-DD&to=YYYY-MM-DD —— 查询日序列（用户会话认证）

`from`/`to` **必填**（`YYYY-MM-DD`），`from ≤ to` 且 `to - from ≤ 366` 天。响应：

```json
{ "days": [{ "date", "relaySeconds", "relayBytesUp", "relayBytesDown", "directBytesUp", "directBytesDown", "cloudAsrSeconds", "localAsrSeconds", "sessions", "cloudTtsChars", "localTtsChars" }] }
```

按 `date` 升序，只含**有记录**的日（无数据日由客户端补「—」）。

### POST /api/host/usage/report —— gateway 上报一天用量（host token 认证）

请求 = `POST /api/usage/report` 的字段 **+** `"token": "<hostToken>"`（`rdsh host` 的 host token，≥16 字符，存哈希校验）。**归到 host owner**（`user_id = host.ownerId`）。

- `token` 缺失或 <16 字符 → `400 BAD_REQUEST`「invalid body (token required)」；`token` 查不到 → `401 UNAUTHORIZED`。
- 语音字段（cloudAsrSeconds/localAsrSeconds）与朗读字段（cloudTtsChars/localTtsChars）：**服务端不强制恒 0**（`parseUsageDay` 照收任意非负整数并按字段 `MAX` 合并），「恒 0」仅由 gateway 侧约定保证；本端上报时由 gateway 传 0。

### GET /api/admin/usage?userId=&from=&to= —— 管理面查任意用户日用量

管理面认证（`authenticateAdmin`）。`userId` 必须为正整数；`from`/`to` 同 `GET /api/usage` 约束。响应同 `GET /api/usage`（查指定 `userId`）。

### GET /api/usage/host?hostId=&from=&to= —— 单台主机的日用量序列（用户会话认证）

调用者必须是该主机的 **owner 或共享成员**。

- `hostId` 必填；`from`/`to` 为 `YYYY-MM-DD` 且 `from <= to`，跨度上限 366 天，否则 400 `BAD_REQUEST`。
- 主机不存在 → 404 `NOT_FOUND`；非成员 → 403 `FORBIDDEN`。
- 响应 `{ "days": [ { "date", "relaySeconds", "relayBytesUp", "relayBytesDown", "directBytesUp", "directBytesDown", "cloudAsrSeconds", "localAsrSeconds", "cloudTtsChars", "localTtsChars", "sessions" } ] }`。
- 字段口径与 `GET /api/usage` 一致（`sessions`/`relaySeconds` 为预留字段，见 §12 末）。

## 12. 转发侧用量上报（11-usage-analytics 第二轮，2026-10-10）

> 中转字节改由 **relay 转发侧**按「访问者 × 主机 × 天」计量（hub 内进程直调，未来独立节点走 HTTP）。网关侧仅保留直连字节。

### 表结构变更（`usage_daily`）

新增 `host_id`（默认 `''`，relay 行=被访问主机）、`instance_id`（默认 `''`，随上报进程重启变化）、`source`（`app`/`gateway`/`relay`）；唯一键由 `(user_id, date)` 改为 `(user_id, host_id, date, instance_id)`。

**合并语义**：同一 `(user_id, host_id, date, instance_id)` 内按字段 `MAX`（单实例累计值单调递增、幂等）；**跨实例（重启 = 新 instanceId）由查询侧 `SUM` 聚合**。用户视图 `GROUP BY user_id,date`；主机 owner 视图 `GROUP BY host_id,date`（= 各访问者求和）。

### POST /api/relay/usage/report —— 转发点上报一批行（节点 token 认证）

请求：

```json
{ "instanceId": "<instanceId>", "rows": [
  { "date": "YYYY-MM-DD", "userId": 1, "hostId": "host-1", "relayBytesUp": 0, "relayBytesDown": 0, "relaySeconds": 0, "sessions": 1 }
] }
```

- `userId` = **访问者**（不是 host owner）；`hostId` = 被访问主机；`relaySeconds` 本阶段转发侧为 0（不测会话时长）。
- `sessions` 语义：**每实例每 `(user, host)` 最多计 1**（本阶段转发侧不跟踪会话数，只记录“该日是否访问过”），跨实例由查询侧 `SUM` 求和。
- 认证：**每节点 token**（`Authorization: Bearer`，30 协议 B 目录）；无效则 `401`。共享 `reportToken` 已移除（31-relay-billing 收敛为单一 per-node token）。
- **计费副作用（31-relay-billing）**：hub 收到上报时**同时按累计值增量扣减点数**（`reason=consume_relay`），幂等（重复/重放不重复扣）；展示计量 `usage_daily` 与计费扣减 `credits_ledger` 两条链路并行。
- 响应：`200 { "ok": true, "applied": <行数> }`；`400 BAD_REQUEST`（行字段非法）；`401 UNAUTHORIZED`（节点凭据无效）。

### 直连归 owner 是兜底（F7）

直连票为匿名（无 `userId`）且直连免费、不占服务端带宽 ⇒ 直连字节归 `host.ownerId` 是「**访问者未知的兜底**」，**不是**「访问者=owner」；直连**永不进配额/计费**，仅作「节省」展示。

### sessions 与 relaySeconds 字段口径（预留字段，禁止用于计费/展示）

这两个字段当前**没有任何界面消费**，仅作 API/DB 预留。它们在不同上报来源上的含义**不同**，合并求和后既不是「会话数」也不是「时长」——**不得用于计费/配额，UI 上也不得命名为「会话数」或「时长」**。

| 字段 | 来源 `gateway` | 来源 `relay` |
|---|---|---|
| `sessions` | 该实例当日 **hub 隧道（重）连接次数**（≈ 网关重启/重连次数；`join` 的 `client.on("open")` 每次 +1） | 该实例当日**是否服务过**该 `(访问者, 主机)`（0/1；建行时写死 1） |
| `relaySeconds` | 该实例当日**隧道在线时长**（秒；`sessionStart→sessionEnd` 累加） | 恒 0（转发侧不测会话时长） |

合并规则为「同实例 `MAX`、跨实例 `SUM`」，因此查询侧得到的 `sessions` ≈ 网关重启次数 + hub 重启次数，`relaySeconds` ≈ 网关隧道在线时长之和；二者都不是访问者视角的「会话数/时长」。

> 真「会话数/时长」是访问者视角概念，只有 App 知道（它拥有会话生命周期）；hub/网关在链路上只见流与隧道，层 1/2 协议无会话边界信号。将来若需展示或计费，应由 **App 侧上报**（独立需求），届时替换本字段，而非在 hub 侧猜测。

## 13. 身份、配额与状态机（跨语言契约，2026-10-11）

> **权益矩阵（档位 × 权益）由各端代码/配置维护**，不属于本对外 API 文档：
> App 见私有仓 `rdsh-app/lib/rdsh/entitlements.dart`（含测试 `test/rdsh/entitlements_test.dart`）；Portal 见 `packages/portal/src/entitlements.ts`；hub 强制逻辑见 §5。
> 本节只保留**跨语言一致的身份维度、配额语义与状态机**。

### 13.1 三个正交维度（不是一条身份阶梯）

| 维度 | 字段 | 取值 | 作用 |
|---|---|---|---|
| **计费档** | `plan_status`（可空）| `internal` / `trial` / `subscribed` / `grace` / `free` | **决定身份显示与配额** |
| 后台权限 | `role` | `user` / `readonly` / `operator` / `admin` | 管理面权限（§10）|
| 账号状态 | `account_status` | `active` / `pending` / `banned` / `deleted` | 账号是否可用 |

**`plan_status = internal` 的对外显示名 = 「专属账号」（Exclusive account）。**
- **不要**叫「自托管」—— 自托管是**部署形态**（开源自建 hub vs 我方托管 hub），不是用户档次；
- **不要**叫「VIP」—— 会与付费档混淆。

**`plan_status = NULL` 表示「无计费档」**，一律**无权限**（配额 0、中转计费、客户端按 free 兜底），只出现在：
- `pending`：注册未验证（验证成功即 `startTrial` → `trial`）；
- `deleted`：删除账号的墓碑。

**⚠️ 客户端必须区分「无数据」与「`plan_status` 为空」**：
- 未登录 / `GET /api/billing/subscription` 失败 → **不得**显示为「专属账号」，应显示中性状态（"订阅状态暂不可用"）；
- 只有**成功取得响应且 `planStatus === "internal"`** 才是专属账号；
- `planStatus === null` → **无权限**（按 free 兜底，不得当作专属）。

### 13.2 ⚠️ 术语：`hostQuota` 是「**可云端中转的主机数**」

主机是**用户自己的**（他自己装 rdsh-gateway）。`hostQuota` 限制的**不是**"用户拥有几台主机"，而是"**有几台能接入我方云端中转**"。

| 接入方式 | 含义 | 走我方服务器 | 占 `hostQuota` |
|---|---|---|---|
| 「扫码添加」/ `POST /api/hosts/register` | 把主机接入**云端中转**（内网穿透）| ✅ | ✅ |
| 「添加站点」（客户端手输 URL）| **直连**该主机（局域网 / 公网）| ❌ | ❌ |

**⟹ 因此**：`hostQuota = 0` **不等于**"不能用" —— 用户仍可直连**不限台数**。
UI 文案必须写「**可云端中转主机数**」，**不要**写「主机配额 N 台」。

**「云端中转」的价值根因**：它是"**没有公网 IP 的主机**"的唯一外网通道（内网穿透/隧道）。

### 13.3 时长与状态机

`plan_status`：`NULL`（pending/deleted）→ `trial` → `subscribed` / `grace` → `free`（见 §6）；`internal` 为永久专属档。
`grace → free` 时 `dropHosts`（终止隧道）；`free` 后离线主机数据保留 `retentionDays`。

| 配置 | 代码默认（`BILLING_DEFAULTS`）| 产品政策 |
|---|---|---|
| `billing.trialDays` | 3 | **7 天**（须确认线上配置已覆盖）|
| `billing.graceDays` | 3 | **3 天**（宽限期本质是"未付费仍享付费档"，越长越亏）|
| `billing.retentionDays` | 30 | 30 天 |

### 13.4 各端实现与已知缺口（2026-10-11）

| 端 | 状态 |
|---|---|
| **hub 强制** | ① 主机配额（注册口）✅ `/api/hosts/register`，§5。<br>**⛔ 离线语音包 CDN 无鉴权**：任何客户端可直连下载（单包数十 MB）—— 待处理 |
| **App**（私有仓）| ✅ 身份卡（简版/完整版）+「我的权益」清单 + 档位对比矩阵 + 专属账号视图 + 无数据态 + 开发者模式（仅 debug 构建）|
| **Portal** | ⏳ 本轮补齐（此前仍是"自托管 / 开源免费"旧口径，且无权益清单、无对比矩阵）|
| **weapp** | ⏭️ 未开始 |

> 上述两个 ⛔ 属**门禁缺口**，修复方案与验收标准见私有仓
> the internal fix record §5（S7a / S7b）。

### 13.5 超配额主机的处理（**UI 软提示**，非后端硬拦 —— 2026-10-11 决策）

超出租户套餐可中转台数的主机，**不在后端做访问门槛**。原因：
1. 后端门槛若做在"每请求"上，需 `listHostsByOwner`（`SELECT * … ORDER BY created_at`）全表扫描 —— 每个转发请求都扫一遍，纯属浪费；
2. 若做在"隧道连接"处拒绝，`gateway/src/join.ts` 是**指数退避自动重连**的（`JoinState` 含 `reconnecting`）→ 多台主机同时被拒即**重连风暴**。

**改为客户端 UI 软提示**：主机列表**按本地显示顺序**（`created_at`）数"前 N 台在配额内"，
用户点按**第 N 台之后**的云端主机时，弹提示「当前主机数已超出套餐配额，请升级或续费」，引导其进入套餐页。

**后果（已接受）**：这是**软提示而非硬拦** —— 隧道仍连着（避免风暴），若用户持有旧书签 / 共享链接直接访问，中继仍会转发。

## 14. 内部服务 API（/api/internal/*，49-llm-router，2026-10-21）

> 仅供 LLM Router（私有 `rdsh-cloud`）等内部服务调用；鉴权 = `Authorization: Bearer <service-token>`，
> 按 scope 校验，不走用户会话。token 由管理面发放（`service_tokens` 表）。

### 14.1 鉴权与错误

- 头：`Authorization: Bearer <service-token>`；
- 失败：401 `UNAUTHORIZED`（缺失/无效/吊销/scope 不足）；
- 错误体统一 `{error:{code,message}}`。

### 14.2 端点

| 方法 | 路径 | scope | 说明 |
|---|---|---|---|
| POST | `/api/internal/llm/keys` | `llm:key:create` | 签发 per-agent key；返回一次性 `token`（只存 hash） |
| POST | `/api/internal/llm/keys/{id}/revoke` | `llm:key:revoke` | 吊销 key |
| POST | `/api/internal/llm/authorize` | `llm:authorize` | 验 key + 模型白名单 + 预算 + `reserveCreditHold` → `holdId` |
| POST | `/api/internal/llm/holds/{id}/settle` | `llm:settle` | 按实际金额结算 + 累加 key spent + 按天聚合用量（同一事务） |
| POST | `/api/internal/llm/holds/{id}/release` | `llm:release` | 释放 hold，不扣费 |
| GET | `/api/internal/llm/usage?userId=&agentId=&from=&to=` | `llm:usage:read` | 查询按天聚合用量（`llm_usage_daily`） |

**authorize 请求**：`{token, model, requestId, estimateMicro, ttlMs?}`；返回 `{keyId, userId, agentId, holdId, availableMicro}`。
错误：401 `UNAUTHORIZED`（key 无效/吊销/过期/用户不活跃）、403 `MODEL_NOT_ALLOWED`、402 `QUOTA_EXCEEDED`/`INSUFFICIENT_CREDITS`。

**settle 请求**：`{keyId, actualMicro, requestId?, modelAlias?, provider?, upstreamModel?, usage?{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,reasoningTokens}, providerCostMicro?, latencyMs?, ttftMs?}`。
返回 `{chargedMicro, balance}`。幂等：同一 hold 重复 settle 返回 `already_settled`；`release` 后 settle 返回 409 `CONFLICT`。

## 15. 用户自助 LLM API Key（/api/account/llm/keys，2026-10-21）

> 用户会话鉴权（`Authorization: Bearer <access>`）；仅供用户管理**自己的** key。
> token 仅创建时返回一次，之后只回元数据（永不回 token / hash）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/account/llm/keys` | 列出自己的 key（`{keys:[…]}`，字段见下） |
| POST | `/api/account/llm/keys` | 创建，`{name?}` → `{keyId, token, name}`（token 前缀 `sk-rdsh-`，仅此一次） |
| PATCH | `/api/account/llm/keys/{id}` | 改名，`{name}`（1-64 字符）→ `{ok, name}` |
| DELETE | `/api/account/llm/keys/{id}` | 删除 → `{ok}` |
| POST | `/api/account/llm/keys/{id}/revoke` | 吊销（保留记录）→ `{ok}` |

key 条目字段：`{ id, name, hostId, tokenHead4, tokenTail4, status, spentMicro, budgetMicro, createdAt, lastUsedAt }`
（`tokenHead4`/`tokenTail4` 是明文首尾 4 位，供界面识别；完整 token 不可再取。）

- 未登录 401 `UNAUTHORIZED`；操作他人 key 404 `NOT_FOUND`；
- **host 自动签发的 key**（`hostId != null`）不可用 PATCH/DELETE 修改 → 403 `FORBIDDEN`（由主机侧管理）；
- key 用于 DSH 的 `DEEPSEEK_API_KEY`（经 `rdsh-router`）；额度 = 用户钱包点数，余额不足时 Router 返回 402。

## 16. 内部 host invite（/api/internal/hosts/invite，50-hub-host-invite，2026-10-22）

> 仅供平台 / AI 以服务令牌调用，签发绑定 userId 的 host join token；消费端复用 `/api/hosts/register` + `rdsh join --token`。

| 方法 | 路径 | scope | 说明 |
|---|---|---|---|
| POST | `/api/internal/hosts/invite` | `host:invite` | 签发生成 `{id, token, expiresAt}` |

- 请求：`{userId, label?, ttlSeconds?}`；`userId` 必填正整数，用户不存在 404；
- `ttlSeconds` 默认 600、上限 3600；
- `label` 缺省自动填 `YYYYMMDDHHmmss`；token 只存 hash。

## 17. LLM 模型目录（/api/admin/llm/* + /api/internal/llm/routers|config，51-llm-model-catalog，2026-10-22）

> Hub 是模型目录与上游 key 池的唯一事实源；Router 经 join 注册/启用后拉取整段配置（密文密封）。
> 上游 key 加密入库（信封 KEK/DEK）；管理后台只显示掩码，永不返回明文（`/reveal` 是唯一的明文出口，需写权限且记审计）。
> 55-voice-router 复用同一套表：`llm_routers` / `llm_router_join_tokens` / `llm_upstream_keys` 各有 `service` 列（`llm` | `voice`），语音侧的内部端点见 §17.3。

### 17.1 Admin（管理员会话）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/llm/models` | ⚠️ 已废弃（68 后模型代理改走 `/api/admin/services`；此端点只读旧 `llm_models`，不再产生可售模型） |
| POST | `/api/admin/llm/models` | ⚠️ 已废弃（只写旧 `llm_models`，不会同步 `services`/`service_pool`，v2 下发不可售；请用 `PUT /api/admin/services/{id}`） |
| PUT | `/api/admin/llm/models/{id}` | 编辑（含 `enabled`/`nameSource`） |
| DELETE | `/api/admin/llm/models/{id}` | 软删（`enabled=0`） |
| GET | `/api/admin/llm/upstream-providers` | 供应商枚举 + 凭据 schema：`{providers:[{provider, service, credentialType, fields, paramsFields?}]}`；Portal 依此渲染表单，写接口依此校验 |
| GET | `/api/admin/llm/upstream-keys` | 上游 key 列表（掩码；含 `provider`/`service`/`credentialType`，不含密文） |
| POST | `/api/admin/llm/upstream-keys` | 新增（明文只此一次，加密入库），`{secret, label?, provider?, service?, weight?}`：`provider` 缺省 `deepseek`；`service` 缺省取该 provider 的 service，与 provider 不符 400；`secret` = LLM 的 apiKey 字符串，或语音供应商的凭据对象（键取 `/upstream-providers` 的 `fields`，缺字段 400） |
| PUT | `/api/admin/llm/upstream-keys/{id}` | 改 `label` / `weight` / `enabled`；带 `secret` 时按原 provider 重加密（语音同 POST 的对象形态） |
| GET | `/api/admin/llm/upstream-keys/{id}/reveal` | 解密返回 `{secret}`（其中语音为 JSON 字符串）；需 `operator`/`admin`，记审计 `llm.upstream-key.reveal` |
| DELETE | `/api/admin/llm/upstream-keys/{id}` | 吊销（`revoked_at` + `enabled=0`） |
| GET | `/api/admin/llm/upstream-provider-configs` | ⚠️ 已废弃（68 后语音参数走 `/api/admin/provider-configs`；此端点读旧 `voice_provider_configs`） |
| PUT | `/api/admin/llm/upstream-provider-configs/{provider}` | ⚠️ 已废弃（请用 `PUT /api/admin/provider-configs/{provider}`） |
| GET | `/api/admin/provider-configs` | 68：供应商调用参数列表（`provider_configs`，JSON 字符串） |
| PUT | `/api/admin/provider-configs/{provider}` | 68：写入供应商调用参数，`{params}`（JSON 对象或字符串），记审计 `llm.provider-config.upsert` |
| GET | `/api/admin/services` | 68：模型代理列表（`services`：ID/能力/价格/音色参数/enabled） |
| PUT | `/api/admin/services/{service}` | 68：新增或更新模型代理，`{capability, unit, prices, params?, displayName?, enabled?}`，记审计 `llm.service.upsert` |
| DELETE | `/api/admin/services/{service}` | 68：软删模型代理（`enabled=0`）；仍有 enabled 上游服务条目时 409，记审计 `llm.service.delete` |
| GET | `/api/admin/service-pool?service=` | 68：上游服务（池）列表，可按 `service` 过滤 |
| POST | `/api/admin/service-pool` | 68：新增/更新上游服务条目，`{id?, service, provider, upstreamModel?, params?, enabled?}`，按 `(service, provider)` 幂等，记审计 `llm.service-pool.upsert` |
| DELETE | `/api/admin/service-pool/{id}` | 68：删除上游服务条目，记审计 `llm.service-pool.delete` |
| GET | `/api/admin/upstream-cost?from=&to=&provider=&capability=` | 69：上游成本核算，按天/供应商/模型返回用量与 `costMicro`（micro），含 `totalCostMicro` |
| GET | `/api/admin/upstream-prices` | 69：上游成本价目表（`provider` / `upstream_model` / `unit` / `rates`） |
| PUT | `/api/admin/upstream-prices/{provider}/{model}` | 69：写入上游成本价，`{unit, rates}`（`unit` ∈ `per_mtok`/`per_second`/`per_char`），记审计 `llm.upstream-price.upsert` |
| GET | `/api/admin/llm/router-join-tokens` | join token 列表（含 `service`） |
| POST | `/api/admin/llm/router-join-tokens` | 生成一次性 join token，`{label?, ttlMs?, service?}` → `{id, token, label, expiresAt}`；`service` ∈ `llm`/`voice`（缺省 `llm`），`ttlMs` 缺省 600000、范围 1 分钟–24 小时 |
| GET | `/api/admin/llm/routers` | Router 列表（`pending`/`active`/`disabled`/`revoked`，含 `service` 区分 LLM / 语音） |
| POST | `/api/admin/llm/routers/{id}/approve` | 启用（`pending → active`，记审批人/时间） |
| POST | `/api/admin/llm/routers/{id}/enable` | 再启用（`disabled → active`，不改审批记录） |
| POST | `/api/admin/llm/routers/{id}/disable` | 禁用（`active → disabled`） |
| POST | `/api/admin/llm/routers/{id}/delete` | 删除（软删：置 `status=revoked` + 吊销其 service token，保留行做审计） |

写操作需 `operator`/`admin`（403 `FORBIDDEN`）；读操作 `readonly` 可读。

### 17.2 内部（LLM Router，服务令牌）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/internal/llm/routers/join` | join token（`Bearer`） | 一次性注册 → `{routerId, token}`（唯一 token，只此一次） |
| GET | `/api/internal/llm/config` | 唯一 token + scope `llm:config:read` | 返回 `{v:2, payload}`（整段配置密文密封；`status=active` 才 200） |

- join token 一次性、短 TTL；已用/过期 401；
- config 未启用 Router → 403 `ROUTER_NOT_APPROVED`；
- config 响应体用该 Router 唯一 token 派生密钥（HKDF-SHA256 + AES-256-GCM）加密；信封 `{v:2, payload}`，解密后 payload 为 v2：`{schemaVersion:2, providers:{<provider>:{keys:[{id,apiKey,capabilities,weight,maxConcurrency}], protocols:{<proto>:{baseURL}}}}, models:{<service>:{displayName, inputPriceMicro, outputPriceMicro, cacheReadPriceMicro, cacheWritePriceMicro, contextWindow, maxTokens, pool:{<provider>:<upstreamModel>}}}}`。

### 17.3 内部（语音 Router，服务令牌）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/internal/voice/routers/join` | voice join token（`Bearer`） | 一次性注册 → `{routerId, token}`；body `{name?, publicBaseURL?}`；token 为 `rdsh-vt-…`，scope `voice:config:read,voice:usage:write`；非 voice 的 join token 401 |
| GET | `/api/internal/voice/config` | 服务令牌 + scope `voice:config:read` | 返回 `{v:2, payload}`（封签；`status=active` 且 `service=voice` 才 200） |
| POST | `/api/internal/voice/usage` | 服务令牌 + scope `voice:usage:write` | 按天累计上报（日期由 Hub 服务端 `beijingDate()`（UTC+8）归日，body 的 `date` 不参与）。body `{userId, kind:'asr'\|'tts', service?, provider?, cumulative, perProvider?: {provider: cumulative}}`（`perProvider` 为 69 的上游成本分桶）→ `{balance, storedCumulative, chargedMicro, perProviderStored: {provider: cumulative}}` |

- config 未启用/非语音 Router → 403 `ROUTER_NOT_APPROVED`；无启用的语音上游 key → 503 `NO_UPSTREAM_KEY`；
- config 封签 AAD = `routerId`；解密后 payload 为 v2：`{schemaVersion:2, providers:{<provider>:{credentialType, keys:[{id,secrets,capabilities,weight,maxConcurrency}], asr:{url,protocol}, tts:{url,protocol,resourceId}}}, models:{<service>:{capability, aliases, voices, pool:{<provider>:<upstreamModel>|<{clientVoice:upstreamVoice}>}}}, ticketSecret, session:{maxSeconds, idleTimeoutSeconds, maxPerUser}, globalConcurrency, bufferMaxSeconds, reportIntervalSeconds}` —— 价格/wsUrl/overdraftFloorPoints 已不下发（Router 只上报 units，Hub 按 `services.prices`/`upstream_prices` 计价）；
- usage 的日期由服务端归日（不信任客户端）；`cumulative` 为当日累计值，按幂等水位只对增量计费；只落 `voice_usage_daily`，不产生逐笔账本。

### 17.4 用户（会话）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/account/llm/models` | enabled 目录（`id`/`displayName`/`contextWindow`/`maxTokens`，不含价格） |
| GET | `/api/account/llm/usage?from=&to=` | 按模型聚合用量，每模型带 `displayName`（关联目录） |

## 18. 主机 LLM 自动配置（/api/hosts/llm-key，52-auto-provision-router，2026-10-22）

> 网关以 host token 领取该 host 的 LLM key + 公网 Router 地址 + 模型目录，用于自动写 DSH provider。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/hosts/llm-key` | host token（`body.token`） | 重签该 host 的 `sk-rdsh-` key，返回 `{ key, baseURL, models }` |

- 请求：`{ token }`（host token，明文只此一次）；
- 校验：host 存在 + owner `accountStatus === "active"`；
- 每次调用**吊销旧的 host key**、签发新 key（hash-only，旧明文不可重发）；
- `baseURL` 取活跃 Router 上报的 `public_base_url`（无活跃 Router 则为 `""`）；
- `models` 为 enabled 目录的 `[{id, displayName, contextWindow, maxTokens}]`；
- 错误：401 `UNAUTHORIZED`（host token 无效）、403 `FORBIDDEN`（owner 失活）。

### 18.1 相关契约变更

- Router join（`POST /api/internal/llm/routers/join`）请求体新增可选 `publicBaseURL`；`llm_routers` 新增 `public_base_url`；
- `GET /api/admin/llm/routers` 每行新增 `publicBaseUrl`；
- `GET /api/account/llm/keys` 每行新增 `hostId`（`null`=用户自建；非空=主机自动，**只读**）；
- `POST /api/account/llm/keys/{id}/revoke` 对 `hostId != null` 的 key 返回 403 `FORBIDDEN`。

## 19. 产品分析事件上报（/api/analytics/event，57-retention-analytics，2026-10-25）

> App 端埋点上报产品分析事件（DAU / 留存 / 付费漏斗）。**仅登录用户**（用户会话认证）；匿名设备事件不走本端点。注册/订阅/收入/用量/绑定等其余指标均由服务端数据表聚合，客户端不埋。

### POST /api/analytics/event —— 上报一批事件（用户会话认证）

请求：单个事件对象，或事件对象数组（批量）：

```json
{ "event": "app_open", "deviceId": "<匿名设备ID>", "ts": 1750000000000, "props": { "entry": "launch" }, "eventId": "<客户端 UUID>" }
```

- `event`：任意**非空字符串**（开放 schema；当前客户端使用 `app_open` / `purchase_start` / `purchase_complete` / `purchase_fail` / `purchase_cancel` / `purchase_pending` / `app_review_triggered`）。未知事件名**照收并记 warning**，不丢弃——加新事件无需改本端点；
- `deviceId` / `eventId` **必填**；`ts` 为 epoch ms；
- `purchase_*`：`props.kind` **必填非空字符串**，当前取值 `subscription`（订阅）或 `credit`（点数充值），**可扩展**，未知值照收并记 warning；
- `app_open`：`props.entry` 可选（`launch` / `resume` 等入口来源）；
- **幂等语义**：`eventId` 全局唯一；重试同 `eventId` **只记一次**（明细表 `ON CONFLICT(event_id) DO NOTHING`，日聚合仅当明细真正插入才累加——不重复计数）；
- **日聚合副作用**：成功写入时同时累进 `analytics_daily`（按 `day/user_id/event` 计数），供管理面产品分析读侧使用（读 O(聚合行) 而非 O(明细)）；明细与聚合**同一事务**；
- **日界**：`ts` 按 **Asia/Shanghai（UTC+8）** 切日，与计费账期 R13 一致。

响应：`200 { "ok": true, "count": <真正插入数>, "skipped": <跳过结构非法事件数> }`；`401 UNAUTHORIZED`（未登录）。`skipped` 仅统计结构缺项（空 `event`/`deviceId`/`eventId`、`purchase_*` 缺 `kind`）；未知事件名/`kind` 不算 `skipped`。

### GET /api/admin/analytics —— 管理面产品分析快照（管理面认证）

返回 Phase 1（今日注册/付费留存/漏斗/收入/流失）+ Phase 2（DAU/MAU/留存 cohort/付费尝试）聚合结果，供 admin 门户「产品分析」页使用。详见 admin 页面实现。

## 语音（55-voice-router App 侧）

### POST /api/voice/session —— 换取语音票据（用户 JWT）

请求：无 body（登录态鉴权）。

响应 `200`：

```json
{
  "ticket": "<HS256 JWT，kid=voice-ticket-v1>",
  "expiresAt": 1750000000000,
  "balance": 1000,
  "floor": -100,
  "wsUrl": "wss://<host>/v1/asr",
  "ttsUrl": "https://<host>/v1/tts",
  "serverNow": 1750000000000
}
```

- `balance` / `floor` 单位：点数（1 点 = 10000 微）；`wsUrl`/`ttsUrl` 由 active voice router 上报的公网基址推导（`/v1/asr`、`/v1/tts`）。
- 票据短时效（≤5 分钟），内含余额快照与欠费下限；ASR 请求带 `X-Rdsh-Ticket`，TTS 请求带 `Authorization: Bearer <ticket>`。

### GET /api/voice/config —— 音色白名单（用户 JWT）

响应 `200`：

```json
{
  "providers": [
    { "provider": "volcengine", "asrModel": "volc.bigmodel", "ttsVoices": ["volc.zh_female_vv_uranus_bigtts", "..."] },
    { "provider": "deepseek", "asrModel": "ds.asr", "ttsVoices": ["ds.stella", "ds.tide"] }
  ]
}
```

- 来自 `services` + `service_pool`（68 新模型）投影，不含机密；`ttsVoices` 为 TTS 音色白名单，`asrModel` 取 `aliases[0]`（旧 ID，可选）。
- `voices` 已更名为 `ttsVoices`（2026-11，feature 67）；`asrModel` 为新增字段。

## 20. 主机、共享与 join token（2026-11-04 补齐）

### GET /api/hosts —— 主机列表（含他人共享给我的主机）

认证：需要。响应 `{ "hosts": [ { "id", "name", "online", "createdAt", "role", "e2eePublicKey", "nodeUrl", "deviceKind", "versions" } ] }`

- `online`：节点路由的主机按节点心跳判定；hub 直连的主机按 tunnel 注册表判定。
- `role`：`owner`（自己拥有）/ `member`（他人共享）。
- `e2eePublicKey`：主机上报的 E2EE 公钥，可为 `null`。
- `nodeUrl`：**用途待确认**——R9 曾设计为「客户端据此直连节点」，但当前 App 未使用该字段（全走 hub 中转）。改动前先与客户端对齐。
- `deviceKind`：`"desktop"` | `"cli"` | `"box"` | `"unknown"`，**首次上报前为 `null`**（老数据）。App 按它选图标，`null` 视为 `unknown`。
- `versions`：主机自报的版本对象，形状由主机决定（推荐 `{ "dsh", "rdsh", "gateway", "boxd"? }`），未上报为 `null`。**仅用于展示与运维判断，服务端不解释其内容**。

### PATCH /api/hosts/{id} —— 重命名

认证：需要，**仅 owner**（否则 403 `FORBIDDEN`）。请求 `{ "name" }`（1-64 字符，否则 400 `BAD_REQUEST`）。响应 `{ "ok": true, "name" }`。

### DELETE /api/hosts/{id} —— 吊销主机

认证：需要，仅 owner。断隧道、摘注册表、吊销该主机的 LLM key，并向 owner 推送 `host.offline` 事件。响应 `{ "ok": true, "revoked": hostId }`。

### 主机共享（仅 owner 可操作）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/hosts/{id}/share` | 请求体 `{ "identifier": "<用户名 / 邮箱 / 手机号>" }`（旧字段 `name` 仍接受，二者互斥）→ `{ "ok": true }`；找不到 400 `SHARE_TARGET_NOT_FOUND`；命中多个账号 400 `SHARE_TARGET_AMBIGUOUS`；失败尝试过多 429 `RATE_LIMITED` |
| GET | `/api/hosts/{id}/share` | → `{ "shares": [ { "userId", "name", "displayName", "identifier", "role" } ] }`（`name` 为用户名；`displayName` 有效展示名；`identifier` 括号内唯一标识，旧记录回退 `name`） |
| DELETE | `/api/hosts/{id}/share/{userId}` | → `{ "ok": true }` |

### POST /api/hosts/self/meta —— 主机上报类型与版本（2026-11-06，63-bind-agent-box）

认证：**host token**（`body.token`，与 `/api/hosts/llm-key` 同一套；不是会话 cookie）。

请求：`{ "token": string, "deviceKind"?: "desktop"|"cli"|"box"|"unknown", "versions"?: object, "status"?: "starting"|"ready" }`

- `token`：主机自己的 host token（≥16 字符），否则 401 `UNAUTHORIZED`。
- `deviceKind`：可选；非法枚举 → 400 `BAD_REQUEST`。**缺省不改动**已存的值。
- `versions`：可选；序列化后 ≤ **4096 字节**，超出 → 400 `BAD_REQUEST`。**缺省不改动**。
  **键 = npm 包全名**（`remote-dsh` / `rdsh-gateway` / `dsh-web-remote` / `@deepseek-ai/dsh` / `rdsh-boxd`），
  值是版本字符串；服务端不解释内容，只存储与展示。
- `status`：可选，`"starting" | "ready"`；非法枚举 → 400 `BAD_REQUEST`。**缺省不改动**。
  - 语义：启动过程的**提示状态**，不改变 `online`（在线仍由隧道是否注册决定）；
    `starting` = 网关已启动、dsh 尚未就绪/隧道未连；`ready` = 可服务。
  - 存储：hub 仅保存在**内存**（进程重启即丢失）；隧道断开时清除。
  - `GET /api/hosts` 会返回 `status`（`"starting"` / `"ready"` / `null`），APP/门户可据此显示「启动中」。
- 语义：**覆盖写**（同 host 重复上报以最后一次为准）；未知字段忽略。

响应：`{ "ok": true, "deviceKind": string|null, "versions": object|null, "status": "starting"|"ready"|null }`

数据来源（客户端约定）：gateway **不探测**本机版本，只读与 `host.json` 同目录的 `rdsh-meta.json`
（外层写入：`rdsh join` / 插件启动 / 盒子安装流程）；文件缺失时只发 `token`，不编造字段。

调用时机（客户端约定）：gateway **启动时一次**，之后**每 ≥30 分钟**一次（覆盖"只换 dsh 二进制、网关未重启"）；`dsh` 版本变化时可立即补报。老 hub 无此端点时返回 404，客户端应**只记一次日志后停用上报**，不影响主流程。

### join token（一次性加入码）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/hosts/join-token` | `{ "label"?, "ttlSeconds"? }` → `{ "id", "token", "expiresAt" }`（明文仅此一次） |
| GET | `/api/hosts/join-tokens` | → `{ "tokens": [ { "id", "label", "fingerprint", "createdAt", "expiresAt", "revoked" } ] }` |
| DELETE | `/api/hosts/join-tokens/{id}` | → `{ "ok": true, "revoked": id }`；非本人 403 `FORBIDDEN` |

- `ttlSeconds` 默认 **30 天**、上限 **1 年**；非正整数或超上限 → 400 `BAD_REQUEST`。
- 吊销只阻止**未来**注册，已注册主机不受影响。

## 21. 扫码绑定会话（/api/bind-sessions）

> 一次性短码（TTL 5 分钟）：面板创建会话并展示二维码 `rdsh://bind?code={bindId}`；用户在已登录端批准；面板凭 `consumeToken` 领取 host token。

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| POST | `/api/bind-sessions` | 无（IP 限流） | `{ "name"?, "e2eePublicKey"? }` → `{ "bindId", "consumeToken", "expiresAt", "qrDataUri" }`；`qrDataUri` 可为 `null`（此时展示明文 `rdsh://bind?code=`） |
| GET | `/api/bind-sessions/{id}` | 无 | → `{ "status": "pending\|approved\|consumed\|expired" }`（过期懒判定）；不存在 404 |
| POST | `/api/bind-sessions/{id}/approve` | 会话 | → `{ "name" }`；同账号重复批准幂等；他人已批准 409 `CONFLICT`；已消费 409 `CONSUMED`；过期 410 `EXPIRED`；超配额 403 `QUOTA_EXCEEDED` |
| POST | `/api/bind-sessions/{id}/consume` | consumeToken | `{ "consumeToken" }` → `{ "hostId", "hostToken", "hostCookiePubKey" }`；token 不匹配 401；未批准/过期 409 `NOT_APPROVED`；已消费 409 `CONSUMED` |

## 22. 人机验证（/api/captcha/*）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/captcha/config` | 未认证 → `{ "provider": "none\|arithmetic\|aliyun", "sceneId"?, "prefix"? }`（后两者仅 aliyun） |
| POST | `/api/captcha/arithmetic` | 未认证 → `{ "token", "question" }`；题目**一次性**（校验命中即删除） |

需要人机验证的端点按其 `provider` 提交：
- `arithmetic`：`{ "captchaToken", "captchaAnswer" }`
- `aliyun`：`{ "captchaVerifyParam" }`
- `none`：不校验

## 23. 认证补充（改密 / 找回密码 / 登出）

### POST /api/auth/password —— 已登录改密

认证：需要。请求 `{ "currentPassword", "newPassword" }`（`newPassword` ≥ 8 字符，否则 400 `BAD_REQUEST`；当前密码错 400 `BAD_CREDENTIALS`）。
成功 `{ "ok": true, "message": "password updated; all sessions revoked" }`：**吊销全部会话**并清会话/续期 cookie。

### POST /api/auth/password/reset —— 发送重置验证码

未认证。请求 `{ "channel"?: "email"|"phone", "identifier" | "email"?, "captchaToken"+"captchaAnswer" | "captchaVerifyParam" }`。
**统一返回 `{ "ok": true }`（防账号枚举）**；参数非法 400 `BAD_REQUEST`；人机验证失败 400 `BAD_CAPTCHA`。

### POST /api/auth/password/reset/confirm —— 提交新密码

未认证。请求 `{ "channel"?, "identifier", "code", "newPassword" }`（≥ 8 字符）。
成功 `{ "ok": true, "message": "password reset; all sessions revoked" }`；验证码错/过期 400 `BAD_RESET`。

### POST /api/auth/logout —— 登出

无需认证（幂等）。优先取 `rdsh_refresh` cookie，其次请求体 `{ "refreshToken" }`；吊销该 refresh token。
响应 **204 No Content**，同时清除会话 / 续期 / host 三类 cookie。

## 24. App 第三方登录（/api/app/*）

> 客户端走原生 SDK 取凭据后调用；会话形状与 `/api/auth/login` 一致（`accessToken` / `refreshToken`），另带 `user: { id, name, displayName }`。

### POST /api/app/apple/login —— Apple 登录

请求 `{ "identity_token", "nonce", "authorization_code"?, "full_name"? }`（前两者必填，否则 400 `BAD_REQUEST`）。
成功 → `{ "accessToken", "refreshToken", "user": { "id", "name", "displayName" } }`。
错误：401 `APPLE_IDENTITY_INVALID` / `APPLE_CODE_FAILED`；403 `FORBIDDEN`（账号非 active）；429 `RATE_LIMITED`；503 `APPLE_KEY_ERROR`；未配置时 404 `APPLE_LOGIN_DISABLED`（`/api/capabilities` 的 `appleLoginEnabled` 为 false）。

### POST /api/app/apple/bind —— 绑定 Apple 到当前账号

认证：需要。请求同上（`identity_token` + `nonce`，可带 `authorization_code`）→ `{ "ok": true }`。
已绑到其它账号 409 `APPLE_ALREADY_BOUND`。

### 微信登录（App 侧）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/app/wechat/login` | `{ "code" }` → 会话；新用户需确认时 `{ "needConfirm": true, "pendingToken" }` |
| POST | `/api/app/wechat/confirm` | `{ "pendingToken" }` → 会话（超限 429；失效 400 `BAD_STATE`） |
| GET | `/api/app/wechat/authorize` | 浏览器流：跳转微信授权 |
| GET | `/api/app/wechat/callback` | 授权回调，302 回 App scheme（未配置 `appSchemes` → 503 `APP_REDIRECT_DISABLED`） |
| POST | `/api/app/wechat/handoff` | `{ "handoff" }` → 会话（一次性，失效 400 `BAD_STATE`） |
| POST | `/api/app/wechat/bind` | 认证：需要；`{ "code" }` → `{ "ok": true }`；已绑他人 409 `WECHAT_ALREADY_BOUND` |
| POST | `/api/app/wechat/bind/init` | 认证：需要；→ `{ "bindToken" }`（一次性，供 authorize/callback 流使用） |
| GET | `/api/app/wechat/bind/authorize` | 浏览器流：跳转微信授权（绑定） |
| GET | `/api/app/wechat/bind/callback` | 绑定回调；已绑他人 409 `WECHAT_ALREADY_BOUND` |

> 换取 openid 失败统一 400 `OAUTH_FAILED`；账号非 active 403 `FORBIDDEN`。

## 25. 账号绑定补充（邮箱 / 微信 / Apple 解绑）

### 邮箱

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/account/email` | 认证：需要；`{ "email", "lang"? }` 发验证码 → `{ "ok": true }`；未配置 400 `EMAIL_DISABLED`；限流 429 `RATE_LIMITED`；刚解绑 429 `UNBIND_COOLDOWN` |
| POST | `/api/account/email/verify` | 认证：需要；`{ "email", "code" }` → `{ "ok": true }`；码错 400 `BAD_CODE` |
| POST | `/api/account/email/unbind` | 认证：需要；→ `{ "ok": true }`；若是最后一种登录方式 409 `LAST_LOGIN_METHOD` |

### 解绑微信 / Apple

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/account/wechat/unbind` | 认证：需要；清 openid / unionid / 昵称头像 → `{ "ok": true }`；最后一种登录方式 409 `LAST_LOGIN_METHOD` |
| POST | `/api/account/apple/unbind` | 认证：需要；尽力吊销 Apple 令牌后清除绑定 → `{ "ok": true }`；同上 409 |

> 「最后一种登录方式」判定：排除本次解绑方式后，**已验证**邮箱 / 已验证手机 / 微信 / Apple 四者剩余任一即可绑定；密码不计入。

## 26. 认证会话（登录 / 续期 / 2FA）

> 会话形状与 App 侧 `RdshHubSession` 一致；访问令牌 `accessToken`（短期）+ 续期令牌 `refreshToken`（HttpOnly cookie `rdsh_hub_refresh`，`Path=/api/auth`）。

### POST /api/auth/login —— 账号密码登录

未认证。请求 `{ "identifier" | "name", "password" }`。

- 成功 → `{ "accessToken", "refreshToken", "mustChangePassword", "user": { "id", "name", "displayName" } }` + 会话/续期 cookie。
- 需 2FA → `{ "requiresTotp": true, "pendingToken", "name" }`。
- 错误：400 `BAD_REQUEST`、401 `BAD_CREDENTIALS`、423 `ACCOUNT_LOCKED`、429 `RATE_LIMITED`。
- 可信设备 cookie `rdsh_trusted` 有效期内直接签发会话（跳过 TOTP）。

### POST /api/auth/refresh —— 续期

优先取 `rdsh_hub_refresh` cookie，其次 body `{ "refreshToken" }`（旧客户端回退）。

成功 → `{ "accessToken", "refreshToken" }`（**轮换**：旧 refresh 吊销、发新，30 天滚动）。
- **复用宽限 60s**：轮换后旧 refresh 在 60 秒内仍可兑换，命中时重新签发一对（仅限「上一次是正常轮换」）。登出、改密、管理端吊销即时失效，不在宽限内。
- 可选请求头 `x-rdsh-client-id`：客户端实例标识，仅用于诊断日志，不参与鉴权；缺失等价于不提供。
错误：401 `MISSING_REFRESH`（无令牌）/ `INVALID_REFRESH`（无效或已吊销）。

### POST /api/auth/totp —— 2FA 校验

请求 `{ "pendingToken", "code", "trustDevice"? }`。

成功 → `{ "accessToken", "refreshToken", "mustChangePassword" }` + cookie（`trustDevice: true` 时附带 30 天 `rdsh_trusted`）。
错误：400 `BAD_REQUEST`、401 `BAD_TOTP`。
