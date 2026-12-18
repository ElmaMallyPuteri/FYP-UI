import { renderGeneralReport } from './report-visuals.js';
import { getLayoutPreference, setLayoutPreference, type LayoutPreference } from './layout-preference.js';

/** Views for the home and session owners to connect to their app state. */
export type Signal = 'yawn' | 'eyeClosure' | 'headNod' | 'headTilt' | 'mouthCover';
export type AccountChangeKind = 'email' | 'password' | 'delete';

export interface Observation { signal: Signal; startMs: number; endMs: number }
export interface FatigueSession {
  id: string;
  startedAt: string;
  durationMs: number;
  observations: Observation[];
}
export interface Profile {
  username: string;
  email?: string;
  dateOfBirth: string;
  emergencyContact: string;
  photo?: string;
  theme: 'light' | 'dark';
}
export interface AiReport {
  summary: string;
  patterns: string[];
  possibleExplanations: string[];
  limitations: string;
}
export interface ViewAdapter {
  getSessions(): FatigueSession[] | Promise<FatigueSession[]>;
  getProfile(): Profile;
  saveProfile(profile: Profile): Promise<void>;
  goHome(): void;
  changePassword?(): void;
  requestAccountOtp?(
    kind: AccountChangeKind,
    payload: { newEmail?: string; newPassword?: string },
  ): Promise<{ maskedDestination: string }>;
  confirmAccountChange?(
    kind: AccountChangeKind,
    payload: { otp: string; newEmail?: string; newPassword?: string },
  ): Promise<void>;
  signOut(): Promise<void>;
  generateSummary?(session: FatigueSession): Promise<AiReport>;
  onViewChange?(view: 'home' | 'report' | 'settings'): void;
}

const names: Record<Signal, string> = {
  yawn: 'Yawns', eyeClosure: 'Eye closures', headNod: 'Head nods', headTilt: 'Head tilts', mouthCover: 'Mouth covering',
};
const signals = Object.keys(names) as Signal[];

/** Observations are completed events, with times relative to the session start. */
export function summarizeSession(session: FatigueSession) {
  const duration = Math.max(0, session.durationMs);
  const events = session.observations.filter(e => signals.includes(e.signal) &&
    Number.isFinite(e.startMs) && Number.isFinite(e.endMs) && e.endMs > e.startMs &&
    e.endMs > 0 && e.startMs < duration).map(e => ({ ...e,
      startMs: Math.max(0, e.startMs), endMs: Math.min(duration, e.endMs),
    }));
  const metrics = signals.map(signal => {
    const matching = events.filter(e => e.signal === signal).sort((a, b) => a.startMs - b.startMs);
    let occupiedMs = 0;
    let end = 0;
    for (const event of matching) {
      occupiedMs += Math.max(0, event.endMs - Math.max(end, event.startMs));
      end = Math.max(end, event.endMs);
    }
    return { signal, count: matching.length, perMinute: duration ? matching.length * 60000 / duration : 0, occupiedMs };
  });
  // Count time when at least two distinct signals overlap.
  const boundaries = events.flatMap(e => [
    { time: e.startMs, signal: e.signal, delta: 1 },
    { time: e.endMs, signal: e.signal, delta: -1 },
  ]).sort((a, b) => a.time - b.time);
  const active = new Map<Signal, number>();
  let previous = 0;
  let combinedMs = 0;
  for (const boundary of boundaries) {
    if ([...active.values()].filter(n => n > 0).length >= 2) combinedMs += boundary.time - previous;
    active.set(boundary.signal, (active.get(boundary.signal) || 0) + boundary.delta);
    previous = boundary.time;
  }
  return { metrics, combinedMs, duration };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(label: string, action: () => void) {
  const el = element('button', label, 'fv-button');
  el.type = 'button';
  el.addEventListener('click', action);
  return el;
}
function dateLabel(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown date' : date.toLocaleString();
}
function seconds(ms: number) { return `${(ms / 1000).toFixed(1)} s`; }

/** Local example of the AI report layout, using only recorded observations. */
function exampleAiReport(session: FatigueSession): AiReport {
  const summary = summarizeSession(session);
  const events = session.observations.filter(e => e.startMs >= 0 && e.endMs <= session.durationMs && e.endMs > e.startMs);
  const yawns = events.filter(e => e.signal === 'yawn');
  const boundaries = events.flatMap((event, index) => [
    { time: event.startMs, index, entering: true }, { time: event.endMs, index, entering: false },
  ]).sort((a, b) => a.time - b.time);
  const active = new Set<number>();
  const matched = new Set<number>();
  let previous = 0;
  for (const boundary of boundaries) {
    if (boundary.time > previous) {
      const signals = new Set([...active].map(i => events[i].signal));
      if (signals.has('yawn') && signals.has('mouthCover') && signals.has('eyeClosure')) {
        for (const i of active) if (events[i].signal === 'yawn') matched.add(i);
      }
    }
    if (boundary.entering) active.add(boundary.index); else active.delete(boundary.index);
    previous = boundary.time;
  }
  const patterns = summary.metrics.filter(metric => metric.count > 0).map(metric =>
    `${names[metric.signal]} occurred ${metric.count} time${metric.count === 1 ? '' : 's'} (${metric.perMinute.toFixed(1)} per minute).`);
  if (matched.size) patterns.unshift(`${matched.size} of ${yawns.length} yawns overlapped with both mouth covering and eye closure.`);
  return {
    summary: `This ${((summary.duration / 60000)).toFixed(1)} minute session contains ${summary.metrics.reduce((n, m) => n + m.count, 0)} recorded events across ${summary.metrics.filter(m => m.count).length} signal types.`,
    patterns,
    possibleExplanations: yawns.length ? ['Yawning can occur with sleepiness or for other reasons. The event timing alone cannot establish why it happened.'] : ['The recorded events do not establish a cause for the observed behavior.'],
    limitations: 'This is a local example of the report layout. A live AI report would use the same event statistics. These observations cannot diagnose fatigue or establish a cause.',
  };
}

/** Mount on the home page. Sidebar controls are removed when leaving home. */
export function mountFatigueViews(root: HTMLElement, adapter: ViewAdapter) {
  root.classList.add('fatigue-views');
  let viewVersion = 0;
  const summaries = new Map<string, AiReport>();
  function theme(profile: Profile) { root.dataset.theme = profile.theme; }
  function clear(view: 'home' | 'report' | 'settings') {
    viewVersion++;
    root.replaceChildren();
    theme(adapter.getProfile());
    adapter.onViewChange?.(view);
  }
  function homeMenu() {
    clear('home');
    const menu = element('nav', undefined, 'fv-menu');
    menu.setAttribute('aria-label', 'Account menu');
    const profile = adapter.getProfile();
    if (profile.photo) {
      const image = element('img');
      image.src = profile.photo;
      image.alt = '';
      menu.append(image);
    }
    menu.append(element('strong', profile.username || 'Guest'), button('Report', report),
      button('Settings', settings), button('Log out', () => {
        void adapter.signOut().catch(() => { status.textContent = 'Could not log out. Please try again.'; });
      }));
    const status = element('p');
    status.setAttribute('role', 'status');
    menu.append(status);
    root.append(menu);
  }
  function back() {
    homeMenu();
    adapter.goHome();
  }
  function heading(title: string) {
    const header = element('header', undefined, 'fv-header');
    header.append(button('Back to home', back), element('h2', title));
    root.append(header);
  }
  async function report() {
    clear('report');
    heading('Session report');
    root.append(element('p', 'Explore recorded events, compare their timing and review the session summary.', 'fr-intro'));
    const version = viewVersion;
    const loading = element('p', 'Loading session reports…');
    loading.setAttribute('role', 'status');
    root.append(loading);
    let sessions: FatigueSession[];
    try {
      sessions = [...await adapter.getSessions()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    } catch {
      if (version === viewVersion) {
        loading.textContent = 'Could not load session reports.';
        root.append(button('Try again', () => { void report(); }));
      }
      return;
    }
    if (version !== viewVersion) return;
    loading.remove();
    if (!sessions.length) {
      root.append(element('p', 'No recorded sessions yet. Complete a session to see your report here.'));
      return;
    }
    const toolbar = element('div', undefined, 'fr-session-bar');
    const label = element('label', 'Recorded session', 'fv-field');
    const select = element('select');
    sessions.forEach((s, i) => {
      const option = element('option', `${dateLabel(s.startedAt)} · ${Math.round(s.durationMs / 60000 * 10) / 10} min`);
      option.value = String(i);
      select.append(option);
    });
    label.append(select);
    let sessionIndex = 0;
    const newer = button('← Newer', () => navigate(sessionIndex - 1));
    const older = button('Older →', () => navigate(sessionIndex + 1));
    function navigate(index: number) {
      if (index < 0 || index >= sessions.length) return;
      sessionIndex = index;
      select.value = String(index);
      newer.disabled = index === 0;
      older.disabled = index === sessions.length - 1;
      render(index);
    }
    const navigation = element('div', undefined, 'fr-session-nav');
    navigation.append(newer, older);
    toolbar.append(label, navigation);
    const content = element('div', undefined, 'fv-report');
    let activeTab: 'general' | 'ai' = 'general';
    function render(index: number) {
      const summary = summarizeSession(sessions[index]);
      const tabs = element('div', undefined, 'fv-report-tabs');
      tabs.setAttribute('role', 'tablist');
      tabs.setAttribute('aria-label', 'Report type');
      const general = element('section', undefined, 'fv-general');
      const ai = element('section', undefined, 'fv-ai');
      general.id = 'fv-general-panel';
      ai.id = 'fv-ai-panel';
      general.setAttribute('role', 'tabpanel');
      ai.setAttribute('role', 'tabpanel');
      general.tabIndex = 0;
      ai.tabIndex = 0;
      general.setAttribute('aria-labelledby', 'fv-general-tab');
      ai.setAttribute('aria-labelledby', 'fv-ai-tab');
      const generalTab = button('General report', () => activate('general'));
      const aiTab = button('AI report', () => activate('ai'));
      generalTab.id = 'fv-general-tab';
      aiTab.id = 'fv-ai-tab';
      generalTab.setAttribute('aria-controls', general.id);
      aiTab.setAttribute('aria-controls', ai.id);
      for (const tab of [generalTab, aiTab]) tab.setAttribute('role', 'tab');
      function activate(tab: 'general' | 'ai') {
        activeTab = tab;
        general.hidden = tab !== 'general';
        ai.hidden = tab !== 'ai';
        generalTab.setAttribute('aria-selected', String(tab === 'general'));
        aiTab.setAttribute('aria-selected', String(tab === 'ai'));
        generalTab.tabIndex = tab === 'general' ? 0 : -1;
        aiTab.tabIndex = tab === 'ai' ? 0 : -1;
      }
      tabs.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'general' : event.key === 'End' ? 'ai' : activeTab === 'general' ? 'ai' : 'general';
        activate(next);
        (next === 'general' ? generalTab : aiTab).focus();
      });
      tabs.append(generalTab, aiTab);
      activate(activeTab);
      content.replaceChildren(tabs, general, ai);
      general.append(renderGeneralReport(sessions[index], summary));
      const session = sessions[index];
      const badge = element('span', 'Template preview · no API key required', 'fv-ai-badge');
      const body = element('div', undefined, 'fv-ai-body');
      const draw = (result: AiReport) => {
        const intro = element('div', undefined, 'fr-ai-intro');
        intro.append(element('p', 'SESSION NARRATIVE', 'fr-kicker'), element('h3', 'Session summary'), element('p', result.summary));
        body.replaceChildren(intro);
        for (const [title, items] of [['Observed patterns', result.patterns], ['Possible explanations', result.possibleExplanations]] as const) {
          if (!items.length) continue;
          const section = element('details', undefined, 'fr-ai-section');
          section.open = true;
          section.append(element('summary', `${title} (${items.length})`));
          const list = element('ul');
          items.forEach(item => list.append(element('li', item)));
          section.append(list);
          body.append(section);
        }
        const limits = element('details', undefined, 'fr-ai-section');
        limits.append(element('summary', 'Report limitations'), element('p', result.limitations));
        body.append(limits);
        const copyStatus = element('span');
        copyStatus.setAttribute('role', 'status');
        const copy = button('Copy report', () => {
          const text = [badge.textContent || '', result.summary, 'Observed patterns', ...result.patterns, 'Possible explanations',
            ...result.possibleExplanations, 'Limitations', result.limitations].join('\n');
          if (!navigator.clipboard) { copyStatus.textContent = 'Clipboard is unavailable in this browser.'; return; }
          void navigator.clipboard.writeText(text).then(() => { copyStatus.textContent = 'Copied.'; },
            () => { copyStatus.textContent = 'Could not copy the report.'; });
        });
        const actions = element('div', undefined, 'fv-actions');
        actions.append(copy, copyStatus);
        body.append(actions);
      };
      ai.append(badge, body);
      draw(exampleAiReport(session));
      if (adapter.generateSummary && summary.duration > 0 && session.observations.length) {
        const key = JSON.stringify([session.durationMs, session.observations]);
        const cached = summaries.get(key);
        if (cached) {
          badge.textContent = 'Live AI report';
          draw(cached);
        }
        else {
          const status = element('p', 'Live generation is optional and sends event statistics to OpenAI.');
          status.setAttribute('role', 'status');
          const generate = button('Generate live AI report', () => {
            generate.disabled = true;
            status.textContent = 'Generating summary…';
            void adapter.generateSummary!(session).then(result => {
              summaries.set(key, result);
              badge.textContent = 'Live AI report';
              draw(result);
              status.remove();
              generate.remove();
            }).catch((error: unknown) => {
              status.textContent = error instanceof Error ? error.message : 'Could not generate the summary.';
              generate.disabled = false;
            });
          });
          ai.append(status, generate);
        }
      }
    }
    select.addEventListener('change', () => navigate(Number(select.value)));
    root.append(toolbar, content);
    navigate(0);
  }
  function settings() {
    clear('settings');
    heading('Profile settings');
    const profile = { ...adapter.getProfile() };
    const form = element('form', undefined, 'fv-form');
    const field = (label: string, type: string, value: string) => {
      const wrap = element('label', label, 'fv-field');
      const input = element('input');
      input.type = type;
      input.value = value;
      wrap.append(input);
      form.append(wrap);
      return input;
    };
    const username = field('Username', 'text', profile.username);
    username.required = true;
    username.maxLength = 40;
    const dob = field('Date of birth', 'date', profile.dateOfBirth);
    const today = new Date();
    dob.max = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const contact = field('Emergency contact number', 'tel', profile.emergencyContact);
    const photo = field('Profile picture', 'file', '');
    photo.accept = 'image/png,image/jpeg,image/webp';
    const preview = element('img', undefined, 'fv-preview');
    preview.alt = 'Profile picture preview';
    if (profile.photo) preview.src = profile.photo; else preview.hidden = true;
    form.append(preview);
    const themeLabel = element('label', 'Appearance', 'fv-field');
    const mode = element('select');
    for (const value of ['light', 'dark'] as const) {
      const option = element('option', value === 'light' ? 'Light' : 'Dark');
      option.value = value;
      mode.append(option);
    }
    mode.value = profile.theme;
    themeLabel.append(mode);
    form.append(themeLabel);
    const layout = element('fieldset', undefined, 'fv-layout-choice');
    layout.append(element('legend', 'Page layout'), element('p', 'Choose how pages arrange their content on this device.', 'fv-muted'));
    const layoutOptions = element('div', undefined, 'fv-layout-options');
    const currentLayout = getLayoutPreference();
    for (const value of ['horizontal', 'vertical'] as const) {
      const option = element('label', undefined, 'fv-layout-option');
      const radio = element('input');
      radio.type = 'radio';
      radio.name = 'page-layout';
      radio.value = value;
      radio.checked = value === currentLayout;
      const illustration = element('span', undefined, `fv-layout-icon fv-layout-icon--${value}`);
      illustration.setAttribute('aria-hidden', 'true');
      illustration.append(element('span'), element('span'), element('span'));
      const text = element('span', undefined, 'fv-layout-text');
      text.append(element('strong', value === 'horizontal' ? 'Horizontal' : 'Vertical'),
        element('small', value === 'horizontal' ? 'Content side by side when space allows' : 'Content stacked from top to bottom'));
      option.append(radio, illustration, text);
      layoutOptions.append(option);
    }
    layout.append(layoutOptions);
    form.append(layout);
    if (adapter.changePassword) form.append(button('Change password', adapter.changePassword));
    const status = element('p');
    status.setAttribute('role', 'status');
    let photoRead: Promise<string> | undefined;
    photo.addEventListener('change', () => {
      const file = photo.files?.[0];
      photoRead = undefined;
      if (!file) return;
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) {
        photo.value = '';
        status.textContent = 'Choose a PNG, JPEG or WebP image under 2 MB.';
        return;
      }
      photoRead = new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Image could not be read'));
        reader.readAsDataURL(file);
      });
      void photoRead.then(src => { preview.src = src; preview.hidden = false; }, () => {
        status.textContent = 'Could not read the image.';
      });
    });
    const save = element('button', 'Save settings', 'fv-button');
    save.type = 'submit';
    form.append(save, status);
    form.addEventListener('submit', event => {
      event.preventDefault();
      save.disabled = true;
      void (async () => {
        try {
          const updated: Profile = { ...profile, username: username.value.trim(), dateOfBirth: dob.value,
            emergencyContact: contact.value.trim(), theme: mode.value as Profile['theme'],
            photo: photoRead ? await photoRead : profile.photo };
          await adapter.saveProfile(updated);
          const selectedLayout = layout.querySelector<HTMLInputElement>('input:checked')?.value as LayoutPreference | undefined;
          if (selectedLayout) setLayoutPreference(selectedLayout);
          Object.assign(profile, updated);
          photoRead = undefined;
          photo.value = '';
          theme(updated);
          status.textContent = 'Settings saved.';
        } catch { status.textContent = 'Could not save settings. Please try again.'; }
        finally { save.disabled = false; }
      })();
    });
    root.append(form);

    if (adapter.requestAccountOtp && adapter.confirmAccountChange) {
      const security = element('section', undefined, 'fv-security');
      security.append(
        element('h3', 'Account security'),
        element('p', 'Changing your email, password, or deleting your account requires a 6-digit OTP verification code.', 'fv-muted'),
      );

      let pendingKind: AccountChangeKind | null = null;
      let pendingPayload: { newEmail?: string; newPassword?: string } = {};

      const secForm = element('form', undefined, 'fv-form');
      const secField = (labelText: string, type: string, value = '') => {
        const wrap = element('label', labelText, 'fv-field');
        const input = element('input');
        input.type = type;
        input.value = value;
        wrap.append(input);
        return { wrap, input };
      };

      const kindLabel = element('label', 'Action', 'fv-field');
      const kindSelect = element('select');
      for (const [val, text] of [
        ['email', 'Email address'],
        ['password', 'Password'],
        ['delete', 'Delete account'],
      ] as const) {
        const opt = element('option', text);
        opt.value = val;
        kindSelect.append(opt);
      }
      kindLabel.append(kindSelect);

      const newEmailField = secField('New email address', 'email', profile.email || '');
      const newPasswordField = secField('New password', 'password', '');
      newPasswordField.input.minLength = 8;
      newPasswordField.input.autocomplete = 'new-password';
      const confirmPasswordField = secField('Confirm new password', 'password', '');
      confirmPasswordField.input.autocomplete = 'new-password';

      // Step 2: OTP input (hidden until OTP is sent)
      const otpField = secField('6-digit OTP code', 'text', '');
      otpField.input.inputMode = 'numeric';
      otpField.input.maxLength = 6;
      otpField.input.autocomplete = 'one-time-code';
      otpField.wrap.hidden = true;

      const secStatus = element('p');
      secStatus.setAttribute('role', 'status');

      const verifyBtn = element('button', 'Verify OTP & Update', 'fv-button');
      verifyBtn.type = 'submit';
      verifyBtn.hidden = true;

      const sendOtpBtn = button('Send OTP', () => {
        const kind = kindSelect.value as AccountChangeKind;
        secStatus.textContent = '';

        if (kind === 'email') {
          const email = newEmailField.input.value.trim();
          if (!email || !email.includes('@')) {
            secStatus.textContent = 'Enter a valid email address.';
            return;
          }
          if (email === profile.email) {
            secStatus.textContent = 'New email must be different from your current email.';
            return;
          }
          pendingPayload = { newEmail: email };
        } else if (kind === 'password') {
          const pw = newPasswordField.input.value;
          if (pw.length < 8) {
            secStatus.textContent = 'Password must be at least 8 characters.';
            return;
          }
          if (pw !== confirmPasswordField.input.value) {
            secStatus.textContent = 'Passwords do not match.';
            return;
          }
          pendingPayload = { newPassword: pw };
        } else {
          pendingPayload = {};
        }

        sendOtpBtn.disabled = true;
        secStatus.textContent = 'Sending OTP…';
        void adapter.requestAccountOtp!(kind, pendingPayload).then(({ maskedDestination }) => {
          pendingKind = kind;
          otpField.wrap.hidden = false;
          verifyBtn.hidden = false;
          cancelBtn.hidden = false;
          kindSelect.disabled = true;
          newEmailField.input.disabled = true;
          newPasswordField.input.disabled = true;
          confirmPasswordField.input.disabled = true;
          sendOtpBtn.textContent = 'Resend OTP';
          sendOtpBtn.disabled = false;
          secStatus.textContent = `OTP sent to ${maskedDestination}. Enter the 6-digit code below.`;
          otpField.input.focus();
        }).catch((err: unknown) => {
          secStatus.textContent = err instanceof Error ? err.message : 'Could not send OTP.';
          sendOtpBtn.disabled = false;
        });
      });

      const resetSecurityForm = () => {
        pendingKind = null;
        pendingPayload = {};
        otpField.input.value = '';
        otpField.wrap.hidden = true;
        verifyBtn.hidden = true;
        cancelBtn.hidden = true;
        kindSelect.disabled = false;
        newEmailField.input.disabled = false;
        newPasswordField.input.disabled = false;
        confirmPasswordField.input.disabled = false;
        newPasswordField.input.value = '';
        confirmPasswordField.input.value = '';
        sendOtpBtn.textContent = 'Send OTP';
      };

      const cancelBtn = button('Cancel', () => {
        resetSecurityForm();
        secStatus.textContent = 'Change cancelled.';
      });
      cancelBtn.hidden = true;

      const syncKindFields = () => {
        const kind = kindSelect.value as AccountChangeKind;
        newEmailField.wrap.hidden = kind !== 'email';
        newPasswordField.wrap.hidden = kind !== 'password';
        confirmPasswordField.wrap.hidden = kind !== 'password';
        verifyBtn.textContent = kind === 'delete' ? 'Verify OTP & Delete Account' : 'Verify OTP & Update';
      };
      kindSelect.addEventListener('change', syncKindFields);
      syncKindFields();

      secForm.addEventListener('submit', event => {
        event.preventDefault();
        if (!pendingKind) return;
        const otp = otpField.input.value.trim();
        if (!/^\d{6}$/.test(otp)) {
          secStatus.textContent = 'Enter the 6-digit numeric OTP code.';
          return;
        }
        verifyBtn.disabled = true;
        secStatus.textContent = 'Verifying OTP…';
        void adapter.confirmAccountChange!(pendingKind, { otp, ...pendingPayload }).then(() => {
          if (pendingKind === 'delete') {
            secStatus.textContent = 'Account deleted.';
            return;
          }
          const updatedLabel = pendingKind === 'email' ? 'Email address' : 'Password';
          if (pendingKind === 'email' && pendingPayload.newEmail) {
            profile.email = pendingPayload.newEmail;
          }
          resetSecurityForm();
          secStatus.textContent = `${updatedLabel} updated successfully.`;
        }).catch((err: unknown) => {
          secStatus.textContent = err instanceof Error ? err.message : 'Invalid or expired OTP.';
        }).finally(() => {
          verifyBtn.disabled = false;
        });
      });

      const actions = element('div', undefined, 'fv-actions');
      actions.append(sendOtpBtn, verifyBtn, cancelBtn);
      secForm.append(kindLabel, newEmailField.wrap, newPasswordField.wrap, confirmPasswordField.wrap, otpField.wrap, actions, secStatus);
      security.append(secForm);
      root.append(security);
    }
  }
  homeMenu();
  return { showHome: homeMenu, showReport: report, showSettings: settings,
    destroy() { root.replaceChildren(); root.classList.remove('fatigue-views'); delete root.dataset.theme; } };
}
