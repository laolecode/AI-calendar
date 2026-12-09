import { changeEvent, readCalendar, writeBatch, writePreferences } from './calendar-store.js';
import { alternativeFor, draftProblems, emptyPreferences, normalizePreferences } from './scheduling.js';

const get = id => document.getElementById(id);
const intent = get('intent');
const answer = get('answer');
const generate = get('generate');
const save = get('save');
const discard = get('discard');
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' });
const monthFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long' });
const pad = value => String(value).padStart(2, '0');
const dateKey = date => [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
const nowLocal = date => dateKey(date) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
const parseDay = key => new Date(key.slice(0, 10) + 'T00:00');
let selected = new Date();
let month = new Date(selected.getFullYear(), selected.getMonth(), 1);
let events = [];
let preferences = { ...emptyPreferences };
let draftRows = [];
let problems = [];
const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ai-calendar-changed') : null;
let draft = null;
let conversation = null;
let completedDialogue = null;
let adjustment = null;
const dismissedAdjustments = new Set();
let busy = false;

function add(parent, tag, content, className) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function feedback(message = '', error = false, region = 'feedback') {
  const node = get(region);
  node.hidden = !message;
  node.textContent = message;
  node.classList.toggle('error', error);
}

function calendarEvents(date) {
  const from = dateKey(date) + 'T00:00';
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  const to = dateKey(next) + 'T00:00';
  return events.filter(event => event.start < to && event.end > from)
    .sort((first, second) => first.start.localeCompare(second.start));
}

function renderCalendar(focusSelected = false) {
  const days = get('month-days');
  days.replaceChildren();
  get('month-label').textContent = monthFormat.format(month);
  get('event-count').textContent = events.length + ' 条已保存';
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const offset = (month.getDay() + 6) % 7;
  const rows = Math.ceil((offset + new Date(year, monthIndex + 1, 0).getDate()) / 7);
  const today = dateKey(new Date());
  for (let index = 0; index < rows * 7; index++) {
    const date = new Date(year, monthIndex, index - offset + 1);
    const key = dateKey(date);
    const items = calendarEvents(date);
    const day = add(days, 'button', '', 'day');
    day.type = 'button';
    day.setAttribute('aria-label', dateFormat.format(date) + '，' + items.length + ' 项日程');
    day.setAttribute('aria-pressed', String(key === dateKey(selected)));
    if (key === today) day.setAttribute('aria-current', 'date');
    if (date.getMonth() !== monthIndex) day.classList.add('outside');
    add(day, 'span', String(date.getDate()), 'day-number');
    for (const item of items.slice(0, 2)) {
      add(day, 'span', item.start.slice(11) + ' ' + item.title, 'chip' + (item.meeting ? ' meeting' : ''));
    }
    if (items.length > 2) add(day, 'small', '+' + (items.length - 2));
    day.onclick = () => selectDate(date, true);
    if (focusSelected && key === dateKey(selected)) day.focus();
  }
  get('selected-label').textContent = dateFormat.format(selected);
  const agenda = get('agenda');
  agenda.replaceChildren();
  const selectedEvents = calendarEvents(selected);
  if (!selectedEvents.length) add(agenda, 'p', '当天暂无日程。', 'empty-day');
  for (const event of selectedEvents) {
    const row = add(agenda, 'button', '', 'agenda-event');
    row.type = 'button';
    const info = add(row, 'span', '', 'agenda-event-info');
    add(info, 'strong', event.title);
    add(info, 'span', eventTime(event), 'muted');
    if (event.meeting) add(row, 'span', '会议', 'meeting-label');
    add(row, 'span', '编辑', 'agenda-edit-label');
    row.onclick = () => openEvent(event);
  }
}

function eventTime(event, includeDate = false) {
  const sameDate = event.start.slice(0, 10) === event.end.slice(0, 10);
  if (!sameDate) return event.start.replace('T', ' ') + ' 至 ' + event.end.replace('T', ' ');
  const prefix = includeDate ? event.start.slice(0, 10) + ' ' : '';
  return prefix + event.start.slice(11) + '–' + event.end.slice(11);
}

function selectDate(date, focusSelected = false) {
  selected = date;
  month = new Date(date.getFullYear(), date.getMonth(), 1);
  renderCalendar(focusSelected);
}

function changeMonth(delta) {
  selectDate(new Date(month.getFullYear(), month.getMonth() + delta, 1));
}

get('prev').onclick = () => changeMonth(-1);
get('next').onclick = () => changeMonth(1);
get('jump-today').onclick = () => selectDate(new Date());

function resetConversation() {
  conversation = null;
  answer.value = '';
  answer.required = false;
  get('clarification').hidden = true;
  generate.textContent = '生成草案';
}

function renderDialogue() {
  const log = get('dialogue');
  const current = conversation?.question ? conversation : draft?.dialogue ?? completedDialogue;
  log.replaceChildren();
  log.hidden = !current;
  if (current) {
    add(log, 'p', current.input, 'bubble user-bubble');
    for (const exchange of current.clarifications) {
      add(log, 'p', exchange.question, 'bubble assistant-bubble');
      add(log, 'p', exchange.answer, 'bubble user-bubble');
    }
    if (current.question) add(log, 'p', current.question, 'bubble assistant-bubble');
  }
  get('input-box').hidden = Boolean(conversation?.question);
  get('planner').hidden = Boolean(draft);
  get('revise-input').hidden = !conversation?.question;
  get('sample').hidden = Boolean(conversation?.question);
}

function updateControls() {
  generate.disabled = busy || Boolean(draft);
  save.disabled = busy || !draft?.events.length || problems.some(Boolean) ||
    Boolean(draft?.unplaced.length && !get('accept-partial').checked);
  discard.disabled = busy;
  intent.readOnly = busy || Boolean(draft);
  answer.readOnly = busy;
  get('sample').disabled = busy || Boolean(draft);
  get('revise-input').disabled = busy;
  get('apply-adjustment').disabled = busy || !adjustment;
}

function eventField(row, label, type, value, onInput) {
  const input = add(add(row, 'label', label), 'input');
  input.type = type;
  input.value = value;
  input.required = true;
  input.oninput = () => onInput(input.value);
  return input;
}

function updateDraftProblems() {
  problems = draft ? draftProblems(draft.events, events, preferences) : [];
  for (const [index, row] of draftRows.entries()) {
    const issue = problems[index];
    row.issue.textContent = issue;
    row.issue.hidden = !issue;
    row.alternative = issue?.startsWith('与') ?
      alternativeFor(index, draft.events, events, preferences, nowLocal(new Date())) : null;
    row.change.hidden = !row.alternative;
    row.change.disabled = busy;
    if (row.alternative) row.change.textContent =
      '改为 ' + row.alternative.start.slice(11) + '–' + row.alternative.end.slice(11);
  }
  const note = get('draft-problems');
  const blocked = problems.filter(Boolean).length;
  note.textContent = blocked ? '先处理 ' + blocked + ' 条有冲突或无效的草案。' : '';
  note.hidden = !blocked;
  updateControls();
}

function renderDraft() {
  get('draft-section').hidden = !draft;
  const list = get('draft-list');
  const gaps = get('unplaced-list');
  list.replaceChildren();
  gaps.replaceChildren();
  draftRows = [];
  if (draft) {
    get('summary').hidden = !draft.summary;
    get('summary').textContent = draft.summary;
    get('draft-count').textContent = draft.events.length + ' 条';
    get('unplaced').hidden = !draft.unplaced.length;
    get('partial-label').hidden = !draft.events.length;
    for (const gap of draft.unplaced) {
      const dates = gap.from === gap.through ? gap.from : gap.from + ' 至 ' + gap.through;
      add(gaps, 'li', dates + ' · ' + gap.title + ' 还缺 ' + gap.count + ' 次');
    }
    for (const [index, event] of draft.events.entries()) {
      const row = add(list, 'div', '', 'draft-row');
      const set = key => value => { event[key] = value; updateDraftProblems(); };
      const title = eventField(row, '标题', 'text', event.title, set('title'));
      title.maxLength = 180;
      const times = add(row, 'div', '', 'time-pair');
      const start = eventField(times, '开始', 'datetime-local', event.start, set('start'));
      const end = eventField(times, '结束', 'datetime-local', event.end, set('end'));
      const issue = add(row, 'p', '', 'error');
      const controls = add(row, 'div', '', 'row-controls');
      if (event.suggested) add(controls, 'span', '含 AI 建议', 'muted');
      const change = add(controls, 'button', '', 'quiet');
      change.type = 'button';
      change.onclick = () => {
        const replacement = draftRows[index].alternative;
        if (busy || !replacement) return;
        start.value = event.start = replacement.start;
        end.value = event.end = replacement.end;
        updateDraftProblems();
      };
      const remove = add(controls, 'button', '删除', 'quiet');
      remove.type = 'button';
      remove.onclick = () => {
        if (busy) return;
        draft.events.splice(index, 1);
        renderDraft();
      };
      for (const control of row.querySelectorAll('input,button')) control.disabled = busy;
      draftRows.push({ issue, change, alternative: null });
    }
  }
  updateDraftProblems();
}

function updateAdjustment() {
  const container = get('adjustment');
  const reference = nowLocal(new Date());
  const future = events.filter(event => event.start > reference)
    .sort((first, second) => first.start.localeCompare(second.start));
  const meetings = events.filter(event => event.meeting);
  adjustment = null;
  for (const event of future) {
    const otherMeetings = meetings.filter(item => item.id !== event.id);
    const [reason] = draftProblems([event], otherMeetings, preferences);
    if (!reason.startsWith('与')) continue;
    const times = alternativeFor(0, [event], otherMeetings, preferences, reference);
    if (!times) continue;
    const key = JSON.stringify([event.id, event.revision, reason, times.start, times.end]);
    if (dismissedAdjustments.has(key)) continue;
    adjustment = { event, reason, times, key };
    break;
  }
  container.hidden = !adjustment;
  if (adjustment) {
    get('adjustment-reason').textContent = '「' + adjustment.event.title + '」' + adjustment.reason + '。';
    get('adjustment-before').textContent = eventTime(adjustment.event, true);
    get('adjustment-after').textContent = eventTime(adjustment.times, true);
  }
  updateControls();
}

get('dismiss-adjustment').onclick = () => {
  if (!adjustment) return;
  dismissedAdjustments.add(adjustment.key);
  updateAdjustment();
  feedback('已保留原时间。');
};

get('apply-adjustment').onclick = async () => {
  if (!adjustment || busy) return;
  const { event, times } = adjustment;
  busy = true;
  updateControls();
  try {
    const result = await changeEvent(event, times);
    ({ events, preferences } = result);
    if (result.issue) {
      feedback(result.issue, true);
      renderCalendar();
      return;
    }
    changes?.postMessage('calendar');
    selectDate(parseDay(result.event.start), true);
    feedback('已将「' + result.event.title + '」移到 ' + eventTime(result.event, true) + '。');
  } catch {
    feedback('改期保存失败，请重试。', true);
  } finally {
    busy = false;
    updateAdjustment();
    updateDraftProblems();
  }
};

const editor = get('event-editor');
const eventForm = get('event-form');
let selectedEvent = null;
let editing = false;

function openEvent(event) {
  selectedEvent = event;
  for (const field of ['title', 'start', 'end']) eventForm.elements[field].value = event[field];
  get('event-error').hidden = true;
  get('delete-confirmation').hidden = true;
  get('save-event').disabled = false;
  get('request-delete').disabled = false;
  editor.showModal();
  eventForm.elements.title.focus();
}

get('close-event').onclick = () => { if (!editing) editor.close(); };
editor.addEventListener('cancel', event => { if (editing) event.preventDefault(); });

get('request-delete').onclick = () => {
  get('delete-message').textContent = '删除「' + selectedEvent.title + '」？';
  get('delete-confirmation').hidden = false;
  get('save-event').disabled = true;
  get('cancel-delete').focus();
};
get('cancel-delete').onclick = () => {
  get('delete-confirmation').hidden = true;
  get('save-event').disabled = false;
  get('request-delete').focus();
};

async function submitEvent(update) {
  if (editing || !selectedEvent) return;
  editing = true;
  const buttons = ['save-event', 'request-delete', 'cancel-delete', 'confirm-delete', 'close-event'];
  for (const id of buttons) get(id).disabled = true;
  const error = get('event-error');
  error.hidden = true;
  try {
    const result = await changeEvent(selectedEvent, update);
    ({ events, preferences } = result);
    if (result.issue) {
      error.textContent = result.issue;
      error.hidden = false;
      renderCalendar();
      return;
    }
    editor.close();
    changes?.postMessage('calendar');
    if (result.event) selectDate(parseDay(result.event.start));
    else renderCalendar();
    feedback(result.event ? '日程已更新。' : '日程已删除。', false, 'calendar-feedback');
    get('month-days').querySelector('[aria-pressed="true"]')?.focus();
  } catch {
    error.textContent = '保存失败，请重试。';
    error.hidden = false;
  } finally {
    editing = false;
    for (const id of buttons) get(id).disabled = false;
    get('save-event').disabled = !get('delete-confirmation').hidden;
    updateAdjustment();
    updateDraftProblems();
  }
}

eventForm.onsubmit = event => {
  event.preventDefault();
  if (!get('delete-confirmation').hidden) return;
  const data = Object.fromEntries(new FormData(eventForm));
  void submitEvent({ ...data, title: data.title.trim() });
};
get('confirm-delete').onclick = () => void submitEvent(null);

get('accept-partial').onchange = updateControls;

async function refreshCalendar() {
  if (busy) return;
  try {
    const latest = await readCalendar();
    if (busy) return;
    ({ events, preferences } = latest);
    renderCalendar();
    updateAdjustment();
    updateDraftProblems();
  } catch {
    feedback('无法读取浏览器中的日历数据。', true);
  }
}

if (changes) changes.onmessage = refreshCalendar;
window.addEventListener('focus', refreshCalendar);

const settings = get('settings');
const settingsForm = get('preferences');
const settingsError = get('settings-error');
get('open-settings').onclick = async () => {
  await refreshCalendar();
  for (const [key, value] of Object.entries(preferences)) settingsForm.elements[key].value = value;
  settingsError.hidden = true;
  settings.showModal();
};
get('close-settings').onclick = () => settings.close();
settingsForm.onsubmit = async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(settingsForm));
  const next = normalizePreferences(values);
  if ((values.workStart || values.workEnd) && !next.workStart ||
      (values.sleepStart || values.sleepEnd) && !next.sleepStart) {
    settingsError.textContent = '请完整填写起止时段，开始和结束时间须不同。';
    settingsError.hidden = false;
    return;
  }
  const submit = get('save-preferences');
  submit.disabled = true;
  try {
    await writePreferences(next);
    preferences = next;
    changes?.postMessage('preferences');
    updateAdjustment();
    updateDraftProblems();
    settings.close();
    feedback('偏好已保存。');
  } catch {
    settingsError.textContent = '偏好保存失败，请重试。';
    settingsError.hidden = false;
  } finally {
    submit.disabled = false;
  }
};

get('sample').onclick = () => {
  intent.value = '明天下午开产品评审会，接下来两周想每周安排两次 20 分钟的午休散步。';
  resetConversation();
  completedDialogue = null;
  renderDialogue();
  intent.focus();
};
get('revise-input').onclick = () => {
  resetConversation();
  completedDialogue = null;
  renderDialogue();
  feedback();
  intent.focus();
};

intent.addEventListener('input', () => {
  if (conversation && intent.value.trim() !== conversation.input) resetConversation();
  if (completedDialogue) completedDialogue = null;
  renderDialogue();
});

get('planner').onsubmit = async event => {
  event.preventDefault();
  if (busy || draft) return;
  const input = intent.value.trim();
  if (!input) return feedback('请先描述你要安排的事项或目标。', true);
  conversation ??= { input, clarifications: [], referenceLocalTime: nowLocal(new Date()) };
  const clarifications = [...conversation.clarifications];
  if (conversation.question) {
    if (!answer.value.trim()) return feedback('请先补充助手询问的信息。', true);
    clarifications.push({ question: conversation.question, answer: answer.value.trim() });
  }
  busy = true;
  updateControls();
  feedback('正在拆解安排…');
  let focusAnswer = false;
  let focusDraft = false;
  try {
    ({ events, preferences } = await readCalendar());
    const busyMeetings = events.filter(item => item.meeting)
      .map(({ start, end }) => ({ start, end }));
    const response = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input, clarifications, referenceLocalTime: conversation.referenceLocalTime, timeZone,
        busyMeetings, preferences,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (result.status === 'needs_clarification') {
      conversation.clarifications = clarifications;
      conversation.question = result.question;
      get('question').textContent = result.question;
      get('clarification').hidden = false;
      answer.required = true;
      answer.value = '';
      generate.textContent = '提交补充';
      focusAnswer = true;
    } else if (result.status === 'draft_ready') {
      draft = { id: result.batchId, summary: result.summary, events: result.events, unplaced: result.unplaced,
        dialogue: { input, clarifications } };
      completedDialogue = null;
      focusDraft = true;
      get('accept-partial').checked = false;
      resetConversation();
    } else {
      throw new Error('应用收到无法识别的模型响应，请重试。');
    }
    feedback();
  } catch (error) {
    feedback(error instanceof TypeError ? '无法连接应用服务，请重试。' :
      error.message || '生成失败，请重试。', true);
  } finally {
    busy = false;
    renderDraft();
    renderDialogue();
    renderCalendar();
    updateAdjustment();
    if (focusAnswer) answer.focus();
    if (focusDraft) get('draft-heading').focus();
  }
};

discard.onclick = () => {
  draft = null;
  completedDialogue = null;
  renderDraft();
  renderDialogue();
  feedback('已清空草案。');
  intent.focus();
};

save.onclick = async () => {
  if (busy || !draft?.events.length || (draft.unplaced.length && !get('accept-partial').checked)) return;
  busy = true;
  renderDraft();
  try {
    const result = await writeBatch({
      id: draft.id,
      events: draft.events.map((event, index) => ({
        ...event, title: event.title.trim(), id: draft.id + ':' + index, timeZone,
      })),
    });
    ({ events, preferences } = result);
    if (!result.batch) {
      renderCalendar();
      feedback('日历复查发现冲突或无效时间。草案已保留，请处理后再确认。', true);
      return;
    }
    const batch = result.batch;
    changes?.postMessage('calendar');
    completedDialogue = draft.dialogue;
    draft = null;
    intent.value = '';
    if (batch.events.length) selectDate(parseDay(batch.events[0].start), true);
    else renderCalendar();
    feedback(result.duplicate ? '这套方案已确认，日历已刷新。' :
      '已将 ' + batch.events.length + ' 条安排写入日历。');
  } catch {
    feedback('保存失败，草案已保留。请重试。', true);
  } finally {
    busy = false;
    renderDraft();
    renderDialogue();
    updateAdjustment();
  }
};

renderCalendar();
void refreshCalendar();

const modelStatus = message => {
  const status = get('model-status');
  status.textContent = message;
  status.hidden = !message;
};
fetch('/api/status').then(response => response.json()).then(status => {
  modelStatus(status.configured ? '模型已配置' : '模型待配置');
}).catch(() => modelStatus('应用服务不可用'));
