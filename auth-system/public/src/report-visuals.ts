import type { FatigueSession, Observation, Signal } from './fatigue-views.js';
import type { summarizeSession } from './fatigue-views.js';

type Summary = ReturnType<typeof summarizeSession>;
const labels: Record<Signal, string> = {
  yawn: 'Yawns', eyeClosure: 'Eye closures', headNod: 'Head nods', headTilt: 'Head tilts', mouthCover: 'Mouth covering',
};

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function action(text: string, callback: () => void, className: string) {
  const el = node('button', text, className);
  el.type = 'button';
  el.addEventListener('click', callback);
  return el;
}
function time(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
function duration(ms: number) {
  return ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.floor(ms % 60000 / 1000)}s` : `${(ms / 1000).toFixed(1)}s`;
}

/** Interactive view of the same observations used by the session summary. */
export function renderGeneralReport(session: FatigueSession, summary: Summary): HTMLElement {
  const root = node('div', undefined, 'fr-layout');
  const metrics = summary.metrics;
  const total = metrics.reduce((sum, metric) => sum + metric.count, 0);
  const eyeTime = summary.duration ? metrics.find(m => m.signal === 'eyeClosure')!.occupiedMs / summary.duration * 100 : 0;
  const overview = node('section', undefined, 'fr-overview');
  overview.append(node('p', 'SESSION OVERVIEW', 'fr-kicker'), node('h3', 'At a glance'));
  const stats = node('div', undefined, 'fr-stats');
  for (const [label, value, detail] of [
    ['Session length', duration(summary.duration), 'Recorded duration'],
    ['Total events', String(total), 'Across all signals'],
    ['Eye closure time', `${eyeTime.toFixed(1)}%`, 'Share of session'],
    ['Signal overlap', duration(summary.combinedMs), 'Two or more signals'],
  ]) {
    const stat = node('article', undefined, 'fr-stat');
    stat.append(node('span', label), node('strong', value), node('small', detail));
    stats.append(stat);
  }
  overview.append(stats);
  root.append(overview);

  const timeline = node('section', undefined, 'fr-timeline');
  const title = node('div', undefined, 'fr-section-title');
  const heading = node('div');
  heading.append(node('h3', 'Event timeline'), node('p', 'Select an event to inspect its timing and overlaps.'));
  title.append(heading);
  const controls = node('div', undefined, 'fr-controls');
  const windowLabel = node('label', 'Timeline range');
  const range = node('select');
  for (const [value, text] of [['all', 'Full session'], ['60000', '1 minute'], ['300000', '5 minutes']]) {
    const option = node('option', text);
    option.value = value;
    range.append(option);
  }
  windowLabel.append(range);
  controls.append(windowLabel);
  title.append(controls);
  const filters = node('div', undefined, 'fr-filters');
  filters.setAttribute('aria-label', 'Filter events by signal');
  filters.setAttribute('role', 'group');
  const panLabel = node('label', 'Move along session', 'fr-pan');
  const pan = node('input');
  pan.type = 'range';
  pan.min = '0';
  pan.step = '1000';
  pan.value = '0';
  const panValue = node('span');
  panLabel.append(pan, panValue);
  const chart = node('div', undefined, 'fr-chart');
  const details = node('div', undefined, 'fr-details');
  details.setAttribute('aria-live', 'polite');
  const eventList = node('details', undefined, 'fr-event-list');
  const listHeading = node('summary', 'Browse events');
  const listBody = node('div', undefined, 'fr-event-list-body');
  eventList.append(listHeading, listBody);
  timeline.append(title, filters, panLabel, chart, details, eventList);
  root.append(timeline);

  const events = session.observations.filter(e => Number.isFinite(e.startMs) && Number.isFinite(e.endMs) &&
    e.endMs > e.startMs && e.endMs > 0 && e.startMs < summary.duration && e.signal in labels)
    .map(e => ({ ...e, startMs: Math.max(0, e.startMs), endMs: Math.min(summary.duration, e.endMs) }))
    .sort((a, b) => a.startMs - b.startMs);
  let filter: Signal | 'all' = 'all';
  let selected: Observation | undefined;
  let windowStart = 0;
  const filterButtons = new Map<Signal | 'all', HTMLButtonElement>();
  const cardButtons = new Map<Signal, HTMLButtonElement>();
  function selectEvent(event?: Observation) {
    inspect(event);
    const index = event ? events.indexOf(event) : -1;
    for (const item of timeline.querySelectorAll<HTMLButtonElement>('[data-event-index]')) {
      item.setAttribute('aria-pressed', String(Number(item.dataset.eventIndex) === index));
    }
  }
  function inspect(event?: Observation) {
    selected = event;
    details.replaceChildren();
    if (!event) {
      details.append(node('p', 'Select a timeline event to see its details.', 'fr-hint'));
      return;
    }
    const overlaps = [...new Set(events.filter(other => other !== event && other.signal !== event.signal &&
      other.startMs < event.endMs && other.endMs > event.startMs).map(other => labels[other.signal]))];
    const info = node('div');
    info.append(node('strong', labels[event.signal]), node('p', `${time(event.startMs)} – ${time(event.endMs)} · ${duration(event.endMs - event.startMs)}`),
      node('p', overlaps.length ? `Overlaps with ${overlaps.join(', ')}.` : 'No overlap with other signal types.'));
    details.append(info, action('Clear selection', () => { inspect(); draw(); }, 'fr-clear'));
  }
  function setFilter(value: Signal | 'all') {
    filter = value;
    inspect();
    draw();
  }
  for (const signal of ['all', ...Object.keys(labels)] as (Signal | 'all')[]) {
    const control = action(signal === 'all' ? 'All signals' : labels[signal], () => setFilter(signal), 'fr-chip');
    control.dataset.signal = signal;
    filters.append(control);
    filterButtons.set(signal, control);
  }
  function draw() {
    for (const [signal, control] of filterButtons) control.setAttribute('aria-pressed', String(signal === filter));
    for (const [signal, card] of cardButtons) card.setAttribute('aria-pressed', String(signal === filter));
    const span = range.value === 'all' ? summary.duration : Math.min(Number(range.value), summary.duration);
    const maxStart = Math.max(0, summary.duration - span);
    windowStart = Math.min(windowStart, maxStart);
    const windowEnd = windowStart + span;
    panLabel.hidden = maxStart <= 0;
    pan.max = String(maxStart);
    pan.value = String(windowStart);
    panValue.textContent = `${time(windowStart)} – ${time(windowEnd)}`;
    chart.replaceChildren();
    const axis = node('div', undefined, 'fr-axis');
    axis.append(node('span', 'Time'));
    const ticks = node('div', undefined, 'fr-ticks');
    for (let i = 0; i <= 4; i++) ticks.append(node('span', time(windowStart + span * i / 4)));
    axis.append(ticks);
    chart.append(axis);
    for (const signal of Object.keys(labels) as Signal[]) {
      if (filter !== 'all' && filter !== signal) continue;
      const lane = node('div', undefined, 'fr-lane');
      lane.dataset.signal = signal;
      const name = node('span', labels[signal], 'fr-lane-name');
      const track = node('div', undefined, 'fr-track');
      for (const event of events.filter(e => e.signal === signal && e.endMs > windowStart && e.startMs < windowEnd)) {
        const start = Math.max(event.startMs, windowStart);
        const end = Math.min(event.endMs, windowEnd);
        const mark = action('', () => {
          selectEvent(event);
        }, 'fr-mark');
        mark.dataset.eventIndex = String(events.indexOf(event));
        mark.style.left = `${span ? (start - windowStart) / span * 100 : 0}%`;
        mark.style.width = `${span ? (end - start) / span * 100 : 0}%`;
        const description = `${labels[signal]}, ${time(event.startMs)}, ${duration(event.endMs - event.startMs)}`;
        mark.title = description;
        mark.setAttribute('aria-label', description);
        mark.setAttribute('aria-pressed', String(event === selected));
        track.append(mark);
      }
      lane.append(name, track);
      chart.append(lane);
    }
    const visible = events.filter(e => (filter === 'all' || e.signal === filter) && e.endMs > windowStart && e.startMs < windowEnd);
    listHeading.textContent = `Browse events (${visible.length})`;
    listBody.replaceChildren();
    let shown = 0;
    const more = action('Show more', () => appendEvents(), 'fr-clear');
    function appendEvents() {
      more.remove();
      const page = visible.slice(shown, shown + 12);
      shown += page.length;
      for (const event of page) {
        const item = action(`${time(event.startMs)} · ${labels[event.signal]} · ${duration(event.endMs - event.startMs)}`,
          () => selectEvent(event), 'fr-event-item');
        item.dataset.eventIndex = String(events.indexOf(event));
        item.setAttribute('aria-pressed', String(event === selected));
        listBody.append(item);
      }
      if (shown < visible.length) listBody.append(more);
    }
    if (visible.length) appendEvents();
    else listBody.append(node('p', 'No events in this range.', 'fr-hint'));
  }
  range.addEventListener('change', () => { windowStart = 0; inspect(); draw(); });
  pan.addEventListener('input', () => { windowStart = Number(pan.value); inspect(); draw(); });
  inspect();
  draw();

  const breakdown = node('section', undefined, 'fr-breakdown');
  const breakdownTitle = node('div', undefined, 'fr-section-title');
  const breakdownHeading = node('div');
  breakdownHeading.append(node('h3', 'Signal breakdown'), node('p', 'Select a signal to filter the timeline.'));
  breakdownTitle.append(breakdownHeading);
  breakdown.append(breakdownTitle);
  const cards = node('div', undefined, 'fr-signal-grid');
  const maxCount = Math.max(1, ...metrics.map(m => m.count));
  for (const metric of metrics) {
    const card = action('', () => {
      setFilter(filter === metric.signal ? 'all' : metric.signal);
      filterButtons.get(filter)?.focus({ preventScroll: true });
      timeline.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
    }, 'fr-signal-card');
    card.dataset.signal = metric.signal;
    card.setAttribute('aria-pressed', 'false');
    cardButtons.set(metric.signal, card);
    const top = node('div', undefined, 'fr-signal-top');
    top.append(node('span', labels[metric.signal], 'fr-signal-label'), node('strong', String(metric.count)));
    const bar = node('span', undefined, 'fr-bar');
    const fill = node('span');
    fill.style.width = `${metric.count / maxCount * 100}%`;
    bar.append(fill);
    card.append(top, bar, node('small', `${metric.perMinute.toFixed(1)} / min · ${duration(metric.occupiedMs)} total`));
    cards.append(card);
  }
  breakdown.append(cards);
  root.append(breakdown);
  return root;
}
