# Report and settings integration

The home page can mount the account menu in a dedicated element. Include
`/fatigue-views.css` and import `mountFatigueViews` from `/js/fatigue-views.js`
after building the client. The exported `ViewAdapter` defines the callbacks the
host supplies: read sessions and profile, save the profile, return to home,
open the existing password flow, and log out.

```ts
import { mountFatigueViews } from './fatigue-views.js';

const views = mountFatigueViews(menuElement, adapter);
// Call views.showHome() when returning to the home page.
// Call views.destroy() when removing the host element.
```

Keep the menu element available as the view container. Use `onViewChange` to
hide the home content when opening a report or settings and restore it on home.
The sidebar controls appear only on home. The `goHome` callback restores any
other home state. The host owns saving
profile changes and session progress, including during logout. Supply the
emergency contact collected at signup through `getProfile()`.

The session page supplies completed observations in milliseconds relative to
the start of each session:

```ts
{
  id: 'session-1',
  startedAt: '2026-12-19T08:00:00+07:00',
  durationMs: 120000,
  observations: [
    { signal: 'yawn', startMs: 12000, endMs: 14000 },
    { signal: 'eyeClosure', startMs: 13000, endMs: 14500 },
    { signal: 'headNod', startMs: 30000, endMs: 31000 },
    { signal: 'headTilt', startMs: 45000, endMs: 47000 }
  ]
}
```

The report counts completed events, divides counts by session minutes, and
merges overlapping intervals within each signal for time totals. Combined
time measures intervals with at least two distinct signals active. The
session owner supplies detections from the recording and should emit one
event per occurrence, rather than one per video frame.
