# AI 日历 Kimi 模型调用手册

项目当前使用 **Kimi Code 中国站的 K3.1 Pro**。同一型号在 Kimi 开放平台有不同的模型 ID，接入地址与密钥须使用同一产品和地区的配置。 [Kimi Code 模型配置](https://www.kimi.com/code/docs/en/kimi-code/models.html) · [Kimi API 排查说明](https://www.kimi.com/help/kimi-api/api-troubleshooting)

| 配置 | 当前值 |
| --- | --- |
| 本地 Web 地址 | `http://127.0.0.1:4173/` |
| 应用草案接口 | `POST http://127.0.0.1:4173/api/plan` |
| Kimi Base URL | `https://api.kimi.com/coding/v1` |
| 上游调用接口 | `POST https://api.kimi.com/coding/v1/chat/completions` |
| 模型 ID | `k3.1-pro` |
| 服务端密钥 | 本目录 `.env` 中的 `LLM_API_KEY` |

## 1. 从 AI 日历调用

使用 Node.js 24。从项目根目录运行：

```bash
cd '04-开发实现'
npm start
```

当前项目的 `.env` 已有配置。换电脑时，从 `.env.example` 复制一份 `.env`，将对应字段填写为上表中的值，并在本机填写 `LLM_API_KEY`。修改配置或系统 Prompt 后重启服务。密钥随服务端请求发送，浏览器只访问本地接口。请保留 `.env` 在本机，项目的 Git 忽略规则已包含此文件。

打开 [本地测试页](http://127.0.0.1:4173/)，输入「明天下午 3 点到 4 点开产品评审会」，然后点击「生成草案」。看到草案说明模型调用和后端解析都已成功。日程在网页里经用户确认后才会保存到当前浏览器。

## 2. 用 curl 测试本地接口

查看配置是否加载：

```bash
curl -sS http://127.0.0.1:4173/api/status
```

预期返回 `{"configured":true}`。这表示地址、模型和密钥字段已加载。随后调用草案接口验证 Kimi 是否实际可用。示例固定了基准时间，便于核对「明天」的解析结果。

```bash
curl -sS http://127.0.0.1:4173/api/plan \
  -H 'Content-Type: application/json' \
  --data-binary @- <<'JSON'
{
  "input": "明天下午 3 点到 4 点开产品评审会",
  "referenceLocalTime": "2026-12-04T09:00",
  "timeZone": "Asia/Shanghai",
  "clarifications": [],
  "busyMeetings": [],
  "preferences": {}
}
JSON
```

| 返回状态 | 含义 |
| --- | --- |
| `needs_clarification` | 读取 `question`。用户补充后，以相同的 `input` 和 `referenceLocalTime` 重新请求，在 `clarifications` 追加一项 `{"question":"模型的问题","answer":"用户的回答"}`。 |
| `draft_ready` | `events` 是结构化草案，`summary` 是计划摘要，`unplaced` 列出未排事项，`problems` 对应日程的校验结果，`batchId` 标识本批草案。 |

完整安排的草案应包含 `2026-12-05T15:00` 至 `2026-12-05T16:00` 的评审会。时间字段按输入时区解释，格式为 `YYYY-MM-DDTHH:mm`。该调用用于查看后端结果，浏览器里的确认按钮负责日历写入。

## 3. 可选：绕过应用接口，单独检查 Kimi 响应

在 `04-开发实现` 下运行以下一次性调用。它读取已经配置的密钥和项目 Prompt，仅输出上游 HTTP 状态及模型最终答案。这会发起一条真实模型请求。

```bash
node --env-file=.env --input-type=module <<'NODE'
import { readFile } from 'node:fs/promises';

const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY, MOONSHOT_API_KEY } = process.env;
const key = LLM_API_KEY || MOONSHOT_API_KEY;
if (!LLM_BASE_URL || !LLM_MODEL || !key) {
  throw new Error('请检查 .env 中的模型地址、模型 ID 和密钥');
}

const systemPrompt = await readFile('calendar-system-prompt.txt', 'utf8');
const sample = {
  input: '明天下午 3 点到 4 点开产品评审会',
  clarifications: [],
  referenceLocalTime: '2026-12-04T09:00',
  timeZone: 'Asia/Shanghai',
  weekStartsOn: 'Monday',
  preferences: {},
};

const response = await fetch(
  new URL('chat/completions', LLM_BASE_URL.replace(/\/+$/, '') + '/'),
  {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(90_000),
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(sample) },
      ],
    }),
  },
);

console.log('Kimi HTTP', response.status);
if (!response.ok) {
  process.exitCode = 1;
} else {
  const payload = await response.json();
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new Error('模型没有返回最终答案');
  console.log(JSON.stringify(JSON.parse(content), null, 2));
}
NODE
```

应用使用同一份[系统 Prompt](calendar-system-prompt.txt)。上游返回 `question`、`summary`、`events` 和 `actions`。应用后端再将目标行动展开成日程，检查会议与睡眠冲突，供用户确认。

## 4. 常见问题

| 现象 | 检查方式 |
| --- | --- |
| 页面打不开 | 确认正在运行 `npm start`，并使用启动日志中的端口。 |
| 本地接口返回 503 | 检查 `.env` 是否在 `04-开发实现`，并在修改后重启。 |
| 本地返回 502，提示上游 HTTP 401 | 核对密钥所属产品和地区。项目之前的 401 是 Kimi Code 密钥配到了开放平台地址。当前配置应使用 `https://api.kimi.com/coding/v1` 和 `k3.1-pro`。 |
| 上游 HTTP 403 或 429 | 在 Kimi Code 控制台检查账户的模型权限、配额或请求频率。 |
| 模型超时或返回格式异常 | 先试单条明确安排，核对配置与网络。应用会保留当前输入，可在网页重试。 |

错误码和账号权限以官方说明为准。 [Kimi Code 错误参考](https://www.kimi.com/code/docs/en/kimi-code/error-reference) · [Kimi API 排查说明](https://www.kimi.com/help/kimi-api/api-troubleshooting)
