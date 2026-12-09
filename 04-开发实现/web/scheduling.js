const dayLength = 1440;
const minute = 60_000;
export const maxEvents = 250;
export const maxGoalDays = 92;
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
export const emptyPreferences = { workStart: '', workEnd: '', sleepStart: '', sleepEnd: '', exercise: '' };

export function minuteOf(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return NaN;
  const date = new Date(value + ':00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 16) === value ? +date / minute : NaN;
}

const stamp = value => new Date(value * minute).toISOString().slice(0, 16);
const clock = value => clockPattern.test(value) ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : NaN;
const dayOf = value => Math.floor(value / dayLength) * dayLength;
const overlaps = (start, end, a, b) => start < b && end > a;

export function validInterval(event) {
  return minuteOf(event?.start) < minuteOf(event?.end);
}

export function normalizePreferences(input = {}) {
  const result = { ...emptyPreferences };
  for (const [start, end] of [['workStart', 'workEnd'], ['sleepStart', 'sleepEnd']]) {
    if (input[start] && input[end] && clockPattern.test(input[start]) &&
        clockPattern.test(input[end]) && input[start] !== input[end]) {
      result[start] = input[start];
      result[end] = input[end];
    }
  }
  if (typeof input.exercise === 'string') result.exercise = input.exercise.trim().slice(0, 160);
  return result;
}

function dailyOverlap(start, end, from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
  if (end - start >= dayLength) return true;
  const day = dayOf(start);
  const length = to > from ? to - from : dayLength + to - from;
  return [-dayLength, 0, dayLength].some(delta => {
    const first = day + delta + from;
    return overlaps(start, end, first, first + length);
  });
}

function ranges(events) {
  return events.filter(validInterval).map(event => [minuteOf(event.start), minuteOf(event.end)]);
}

function blockedReason(start, end, busy, prefs) {
  if (dailyOverlap(start, end, clock(prefs.sleepStart), clock(prefs.sleepEnd))) return '与睡眠时段重叠';
  if (busy.some(([from, to]) => overlaps(start, end, from, to))) return '与会议重叠';
  return '';
}

export function draftProblems(drafts, saved, prefs) {
  const meetings = ranges(saved.filter(event => event.meeting));
  const intervals = drafts.map(event => [minuteOf(event.start), minuteOf(event.end)]);
  return drafts.map((event, index) => {
    const [start, end] = intervals[index];
    if (!event.title.trim() || !(start < end)) return '请填写完整标题，结束时间须晚于开始时间';
    const issue = blockedReason(start, end, meetings, prefs);
    if (issue) return issue;
    const otherMeeting = drafts.some((other, index2) =>
      index2 !== index && (other.meeting || event.meeting) && overlaps(start, end, ...intervals[index2]));
    return otherMeeting ? '与本批草案中的会议重叠' : '';
  });
}

export function alternativeFor(index, drafts, saved, prefs, reference) {
  const event = drafts[index];
  if (!validInterval(event)) return null;
  const original = minuteOf(event.start);
  const duration = minuteOf(event.end) - original;
  const day = dayOf(original);
  const referenceMinute = minuteOf(reference);
  const candidates = [];
  const options = drafts.filter((_, i) => i !== index);
  const busy = ranges([...saved.filter(item => item.meeting), ...options.filter(item => item.meeting || event.meeting)]);
  for (let start = day; start + duration <= day + dayLength; start += 15) {
    const end = start + duration;
    if (start !== original && start >= referenceMinute && !blockedReason(start, end, busy, prefs)) {
      candidates.push(start);
    }
  }
  candidates.sort((a, b) => Math.abs(a - original) - Math.abs(b - original) || b - a);
  const start = candidates[0];
  return start === undefined ? null : { start: stamp(start), end: stamp(start + duration) };
}

function weekday(day) {
  return (new Date(day * minute).getUTCDay() + 6) % 7 + 1;
}

export function goalOccurrences(action) {
  const first = minuteOf(action.from + 'T00:00');
  const last = minuteOf(action.through + 'T00:00');
  const days = (last - first) / dayLength;
  if (action.frequency === 'daily') return (days + 1) * action.count;
  if (action.frequency === 'weekly') return (Math.floor((days + weekday(first) - 1) / 7) + 1) * action.count;
  return action.count;
}

function goalCandidates(action, day, busy, prefs, earliest) {
  if (action.weekdays.length && !action.weekdays.includes(weekday(day))) return [];
  const begin = action.windowStart ? clock(action.windowStart) : 0;
  const limit = action.windowEnd ? clock(action.windowEnd) : dayLength;
  const preferred = action.preferredStart ? clock(action.preferredStart) : 12 * 60 + 30;
  const workStart = clock(prefs.workStart);
  const workEnd = clock(prefs.workEnd);
  const options = [];
  const exact = day + preferred;
  const first = Math.max(day + begin, earliest);
  const next = day + begin + Math.ceil((first - day - begin) / 15) * 15;
  for (let start = next; start + action.duration <= day + limit; start += 15) {
    options.push(start);
  }
  if (exact >= first && exact + action.duration <= day + limit && !options.includes(exact)) options.push(exact);
  const workPenalty = action.preferredStart ? 30 : 120;
  const candidateScore = start => Math.abs(start - exact) +
    (dailyOverlap(start, start + action.duration, workStart, workEnd) ? workPenalty : 0);
  return options.filter(start => !blockedReason(start, start + action.duration, busy, prefs))
    .sort((a, b) => candidateScore(a) - candidateScore(b) || a - b);
}

export function expandGoals(actions, fixed, saved, prefs, reference) {
  const meetings = ranges([...saved.filter(event => event.meeting), ...fixed.filter(event => event.meeting)]);
  const used = [...meetings];
  const events = [...fixed];
  const unplaced = [];
  const earliest = minuteOf(reference);
  for (const action of actions) {
    const from = minuteOf(action.from + 'T00:00');
    const through = minuteOf(action.through + 'T00:00');
    for (let first = from; first <= through;) {
      const last = action.frequency === 'once' ? through :
        Math.min(through, first + (action.frequency === 'weekly' ? (7 - weekday(first)) * dayLength : 0));
      const days = [];
      for (let day = first; day <= last; day += dayLength) days.push(day);
      const placedDays = new Set();
      let placed = 0;
      for (let index = 0; index < action.count && events.length < maxEvents; index++) {
        const midpoint = days[Math.floor((index + 0.5) * days.length / action.count)];
        const ordered = [...days].sort((a, b) =>
          Number(placedDays.has(a)) - Number(placedDays.has(b)) || Math.abs(a - midpoint) - Math.abs(b - midpoint));
        let start;
        for (const day of ordered) {
          [start] = goalCandidates(action, day, used, prefs, earliest);
          if (start !== undefined) break;
        }
        if (start === undefined) break;
        const end = start + action.duration;
        used.push([start, end]);
        placedDays.add(dayOf(start));
        events.push({ title: action.title, start: stamp(start), end: stamp(end), meeting: false, suggested: true });
        placed++;
      }
      if (placed < action.count) unplaced.push({
        title: action.title, from: stamp(first).slice(0, 10), through: stamp(last).slice(0, 10), count: action.count - placed,
      });
      if (action.frequency === 'once') break;
      first = last + dayLength;
    }
  }
  return { events: events.sort((a, b) => a.start.localeCompare(b.start)), unplaced };
}
