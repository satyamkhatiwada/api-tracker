// Groups a session's events into "steps": one per user action, plus a first
// step for everything that happened before the first action (usually page load).
//
// An event goes to the action it was linked to in the page (actionId). Events with
// no link go to the latest action before them and are marked as not attributed.

export function buildSteps(events) {
  const sorted = [...events].sort((a, b) => a.ts - b.ts);
  const first = { id: null, index: 0, action: null, items: [] };
  const steps = [first];
  const byAction = new Map();

  for (const ev of sorted) {
    if (ev.kind !== 'action') continue;
    const step = { id: ev.id, index: steps.length, action: ev, items: [] };
    steps.push(step);
    byAction.set(ev.id, step);
  }

  let current = first;
  for (const ev of sorted) {
    if (ev.kind === 'action') {
      current = byAction.get(ev.id);
      continue;
    }
    // Screenshots taken for an action are shown on the action itself.
    if (ev.kind === 'screenshot' && ev.actionId && byAction.has(ev.actionId)) continue;
    const linked = ev.actionId ? byAction.get(ev.actionId) : null;
    (linked || current).items.push({ ev, attributed: !!linked });
  }
  return steps;
}

/** actionId -> step number, for "Step 3" labels in tables. */
export function stepNumbers(steps) {
  const map = new Map();
  for (const s of steps) if (s.id) map.set(s.id, s.index);
  return map;
}
