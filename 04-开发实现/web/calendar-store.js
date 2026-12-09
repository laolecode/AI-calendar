import { draftProblems, normalizePreferences, validInterval } from './scheduling.js';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('ai-calendar', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('batches')) {
        db.createObjectStore('batches', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('preferences')) db.createObjectStore('preferences');
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('请关闭仍在使用旧版日历的标签页，再刷新。'));
  });
}

const database = openDatabase();
database.catch(() => {});

function identifiedEvents(batch) {
  return batch.events.map((event, index) => ({
    ...event, id: event.id ?? batch.id + ':' + index, revision: event.revision ?? 0,
  }));
}

export async function readCalendar() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['batches', 'preferences']);
    const batches = tx.objectStore('batches').getAll();
    const settings = tx.objectStore('preferences').get('current');
    tx.oncomplete = () => resolve({
      events: batches.result.flatMap(identifiedEvents),
      preferences: normalizePreferences(settings.result),
    });
    tx.onabort = () => reject(tx.error);
  });
}

export async function writePreferences(preferences) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('preferences', 'readwrite');
    tx.objectStore('preferences').put(preferences, 'current');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}

async function changeCalendar(change) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['batches', 'preferences'], 'readwrite');
    const store = tx.objectStore('batches');
    const all = store.getAll();
    const settings = tx.objectStore('preferences').get('current');
    let result;
    settings.onsuccess = () => {
      const batches = all.result;
      const preferences = normalizePreferences(settings.result);
      const events = batches.flatMap(identifiedEvents);
      result = { events, preferences, ...change(store, batches, events, preferences) };
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error('Calendar write aborted'));
  });
}

export function writeBatch(batch) {
  return changeCalendar((store, batches, events, preferences) => {
    const previous = batches.find(item => item.id === batch.id);
    if (previous) return { batch: { ...previous, events: identifiedEvents(previous) }, duplicate: true };
    const problems = draftProblems(batch.events, events, preferences);
    if (!batch.events.length || problems.some(Boolean)) return { problems };
    store.add(batch);
    return { batch, events: [...events, ...identifiedEvents(batch)] };
  });
}

export function changeEvent(expected, update) {
  return changeCalendar((store, batches, events, preferences) => {
    const current = events.find(item => item.id === expected.id);
    if (!current || current.revision !== expected.revision) {
      return { issue: '这条日程已在其他位置更改。请关闭窗口，重新打开日程。' };
    }
    const batch = batches.find(item => identifiedEvents(item).some(event => event.id === expected.id));
    const rest = events.filter(event => event.id !== current.id);
    if (!update) {
      store.put({ ...batch, events: identifiedEvents(batch).filter(event => event.id !== current.id) });
      return { events: rest };
    }
    const next = {
      ...current,
      title: update.title ?? current.title,
      start: update.start ?? current.start,
      end: update.end ?? current.end,
      revision: current.revision + 1,
    };
    if (!next.title.trim() || !validInterval(next)) return { issue: '请填写完整标题，结束时间须晚于开始时间。' };
    if (next.start !== current.start || next.end !== current.end) {
      const [issue] = draftProblems([next], rest, preferences);
      if (issue) return { issue: issue + '，请换一个时间。' };
    }
    const replace = event => event.id === current.id ? next : event;
    store.put({ ...batch, events: identifiedEvents(batch).map(replace) });
    return { event: next, events: events.map(replace) };
  });
}
