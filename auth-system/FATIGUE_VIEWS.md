# Report and settings integration

## AI summaries

Report has a **General report** tab with session statistics and an **AI report**
tab that renders a local template from the selected session. The template works
without an API key or a network request to OpenAI.

Set `OPENAI_API_KEY` in the server's `auth-system/.env` to enable
**Generate live AI report** in the AI report tab. Optionally set `OPENAI_REPORT_MODEL`
to a supported model ID. The default is `gpt-5.4-mini`. Restart the server after
changing the environment. API requests may incur charges.

The server sends aggregate event counts, rates and overlap statistics to
OpenAI after the user selects the button. It does not send names, video or
profile details. The response separates observations, possible explanations
and limitations. Event timing cannot establish why a driver performed an
action. Mouth covering is described only when `mouthCover` observations exist.

The mock file includes overlapping yawn, mouth covering and eye closure events.
The recording page can later supply these same observation types.

The account screen mounts these views after sign-in, including guest access.
The Report view currently loads `public/mock-sessions.json`. Edit that file to
change the sample sessions and observations shown in the app. The adapter in
`public/src/account-views.ts` stores profile settings in this browser's local
storage, keyed by account ID.
The settings username changes the displayed name locally. The signup username
and emergency contact are not synchronized with these settings. Password
changes have no settings integration yet.

The session page can import `saveRecordedSession` from `./account-views.js` and
pass the account ID and a `FatigueSession` when recording finishes. The report
adapter will need to switch from `readMockSessions` to `readSessions` when real
recordings are connected.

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
