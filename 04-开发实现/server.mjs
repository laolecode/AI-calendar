import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { draftProblems, expandGoals, goalOccurrences, maxEvents, maxGoalDays, minuteOf, normalizePreferences, validInterval } from './web/scheduling.js';

const port = Number(process.env.PORT || 4173);
const base = process.env.LLM_BASE_URL?.replace(/\/+$/, '');
const model = process.env.LLM_MODEL;
const key = process.env.LLM_API_KEY || process.env.MOONSHOT_API_KEY;
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/scheduling.js', ['scheduling.js', 'text/javascript']],
  ['/calendar-store.js', ['calendar-store.js', 'text/javascript']],
]);

const instruction = await readFile(new URL('./calendar-system-prompt.txt', import.meta.url), 'utf8');
const configured = Boolean(base && model && key);

const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const validTitle = value => typeof value === 'string' && Boolean(value.trim()) && value.trim().length <= 180;
const optionalClock = value => typeof value === 'string' && (value === '' || clock.test(value));

function validatePlan(result, context) {
  if (typeof result?.question !== 'string' || typeof result.summary !== 'string' ||
      !Array.isArray(result.events) || !Array.isArray(result.actions) ||
      result.events.length > maxEvents || result.actions.length > 25) {
    throw new Error('模型没有返回有效的草案。');
  }
  if (result.question.trim()) return { status: 'needs_clarification', question: result.question.trim() };
  if (!result.events.length && !result.actions.length) throw new Error('模型没有返回可用的安排，请补充事项和时间。');
  const fixed = result.events.map(event => {
    if (!validTitle(event?.title) || !validInterval(event) ||
        typeof event.meeting !== 'boolean' || typeof event.suggested !== 'boolean') {
      throw new Error('模型提取的明确安排缺少有效标题或时间，请重试。');
    }
    return { title: event.title.trim(), start: event.start, end: event.end, meeting: event.meeting, suggested: event.suggested };
  });
  for (const action of result.actions) {
    const from = minuteOf(action?.from + 'T00:00');
    const through = minuteOf(action?.through + 'T00:00');
    if (!validTitle(action?.title) || typeof action.from !== 'string' || typeof action.through !== 'string' ||
        !(from <= through) ||
        !['once', 'daily', 'weekly'].includes(action.frequency) ||
        !Number.isInteger(action.count) || action.count < 1 || action.count > maxEvents ||
        !Number.isInteger(action.duration) || action.duration < 1 || action.duration > 1440 ||
        !Array.isArray(action.weekdays) || action.weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7) ||
        ![action.preferredStart, action.windowStart, action.windowEnd].every(optionalClock) ||
        (action.windowStart && action.windowEnd && action.windowEnd <= action.windowStart)) {
      throw new Error('模型返回的目标行动缺少有效期限、频率或时间窗口，请重试。');
    }
    if ((through - from) / 1440 + 1 > maxGoalDays) {
      return { status: 'needs_clarification', question: '当前支持最多 ' + maxGoalDays + ' 天的目标计划。你希望先排到哪一天？' };
    }
    if (through < minuteOf(context.referenceLocalTime.slice(0, 10) + 'T00:00')) {
      return { status: 'needs_clarification', question: '这个目标的期限已过。你希望安排到哪一天？' };
    }
  }

  if (fixed.length + result.actions.reduce((total, action) => total + goalOccurrences(action), 0) > maxEvents) {
    return { status: 'needs_clarification', question: '这套安排超过 ' + maxEvents + ' 项。请缩短计划期限或降低行动频率。' };
  }
  const saved = context.busyMeetings.map(event => ({ ...event, meeting: true }));
  const { events, unplaced } = expandGoals(result.actions, fixed, saved, context.preferences, context.referenceLocalTime);
  return { status: 'draft_ready', batchId: randomUUID(), summary: result.summary, events, unplaced,
    problems: draftProblems(events, saved, context.preferences) };
}

function planContext(data) {
  const referenceLocalTime = data.referenceLocalTime;
  if (!Number.isFinite(minuteOf(referenceLocalTime))) return null;
  const timeZone = data.timeZone;
  if (typeof timeZone !== 'string') return null;
  try { new Intl.DateTimeFormat('zh-CN', { timeZone }); } catch { return null; }
  return {
    input: data.input.trim(), referenceLocalTime, timeZone, weekStartsOn: 'Monday',
    clarifications: Array.isArray(data.clarifications) ? data.clarifications
      .filter(item => typeof item?.question === 'string' && typeof item.answer === 'string')
      .map(({ question, answer }) => ({ question: question.slice(0, 1500), answer: answer.slice(0, 750) })) : [],
    busyMeetings: Array.isArray(data.busyMeetings) ? data.busyMeetings.filter(validInterval)
      .map(({ start, end }) => ({ start, end })) : [],
    preferences: normalizePreferences(data.preferences ?? {}),
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function plan(req, res) {
  if (!configured) return json(res, 503, { error: '模型尚未配置。请设置服务端的 .env 并重启应用。' });
  if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: '请求格式有误。' });
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 256_000) return json(res, 413, { error: '本次请求内容过多。' });
  }
  let data;
  try { data = JSON.parse(body); } catch { return json(res, 400, { error: '请求格式有误。' }); }
  if (typeof data?.input !== 'string' || !data.input.trim() || data.input.length > 4000) {
    return json(res, 400, { error: '请提供 1 至 4000 字的安排或目标。' });
  }
  const context = planContext(data);
  if (!context) return json(res, 400, { error: '缺少有效的本地时间或时区。' });
  try {
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
    const response = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(90_000),
      redirect: 'error',
      body: JSON.stringify({
        model,
        ...(['kimi-k3.1-pro', 'k3.1-pro'].includes(model) ? { reasoning_effort: 'low' } : {}),
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: instruction }, { role: 'user', content: JSON.stringify({
          input: context.input, clarifications: context.clarifications, referenceLocalTime: context.referenceLocalTime,
          timeZone: context.timeZone, weekStartsOn: context.weekStartsOn, preferences: context.preferences,
        }) }],
      }),
    });
    if (!response.ok) {
      return json(res, 502, { error: '模型服务返回错误（HTTP ' + response.status + '）。请检查模型配置和账户权限。' });
    }
    const result = await response.json();
    const choice = result.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('模型输出超过长度限制，请缩短计划范围后重试。');
    const content = choice?.message?.content;
    let parsed;
    try { parsed = JSON.parse(content); } catch { throw new Error('模型没有返回可解析的草案，请重试。'); }
    return json(res, 200, validatePlan(parsed, context));
  } catch (error) {
    const message = error.name === 'TimeoutError' ? '模型响应超时，请重试。' :
      /^模型/.test(error.message) ? error.message : '无法连接模型服务，请检查服务端配置后重试。';
    return json(res, 502, { error: message });
  }
}

// 允许的主机名：本机调试地址 + 生产域名（PUBLIC_HOST 环境变量，反向代理部署时设置）
const allowedHosts = new Set(['127.0.0.1:' + port, 'localhost:' + port]);
if (process.env.PUBLIC_HOST) allowedHosts.add(process.env.PUBLIC_HOST);

createServer(async (req, res) => {
  if (!allowedHosts.has(req.headers.host)) {
    return json(res, 403, { error: '请通过本机地址访问。' });
  }
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/api/status' && req.method === 'GET') return json(res, 200, { configured });
  if (path === '/api/plan' && req.method === 'POST') {
    // Origin 校验：允许 http/https 下所有白名单主机
    const origin = req.headers.origin;
    if (origin) {
      let originOk = false;
      try { originOk = allowedHosts.has(new URL(origin).host); } catch { /* 非法 Origin 视为不通过 */ }
      if (!originOk) return json(res, 403, { error: '请求来源无效。' });
    }
    try {
      return await plan(req, res);
    } catch {
      if (!res.destroyed && !res.headersSent) return json(res, 400, { error: '请求读取失败，请重试。' });
      return;
    }
  }
  const asset = assets.get(path);
  if (!asset || req.method !== 'GET') return json(res, 404, { error: '页面不存在。' });
  res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(await readFile(new URL('./web/' + asset[0], import.meta.url)));
}).listen(port, '127.0.0.1', () => console.log('AI 日历 http://127.0.0.1:' + port));
