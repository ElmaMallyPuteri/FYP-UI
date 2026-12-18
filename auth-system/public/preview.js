import { mountFatigueViews } from './js/fatigue-views.js';

const panel = document.getElementById('preview-panel');
const home = document.getElementById('preview-home');
const ended = document.getElementById('preview-ended');
let profile = { username: 'Isabella', dateOfBirth: '2003-05-14', emergencyContact: '+62 812 3456 7890', theme: 'light' };
let sessions = [];

function addPreviewSettings() {
  const form = panel.querySelector('.fv-form');
  if (!form) return;
  const section = document.createElement('section');
  section.className = 'preview-account-actions';
  const title = document.createElement('h3');
  title.textContent = 'Account actions';
  section.append(title);
  for (const label of ['Change email', 'Change password']) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'fv-button';
    action.textContent = label;
    action.disabled = true;
    section.append(action);
  }
  const note = document.createElement('p');
  note.textContent = 'Email and password changes require OTP verification in the connected app.';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'fv-button preview-delete';
  remove.textContent = 'Delete account';
  remove.addEventListener('click', () => {
    const dialog = document.createElement('dialog');
    const heading = document.createElement('h2');
    heading.textContent = 'Delete preview account?';
    const description = document.createElement('p');
    description.textContent = 'This simulates account deletion for the preview only.';
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.className = 'fv-button';
    cancel.onclick = () => dialog.close();
    const confirm = document.createElement('button');
    confirm.textContent = 'Confirm preview deletion';
    confirm.className = 'fv-button preview-delete';
    confirm.onclick = () => { dialog.close(); endPreview(); };
    dialog.append(heading, description, cancel, confirm);
    dialog.addEventListener('close', () => dialog.remove());
    panel.append(dialog);
    dialog.showModal();
  });
  section.append(note, remove);
  form.append(section);
}

function endPreview() {
  panel.hidden = true;
  home.hidden = true;
  ended.hidden = false;
}

async function start() {
  const response = await fetch('./mock-sessions.json');
  if (!response.ok) throw new Error('Could not load sample sessions.');
  sessions = await response.json();
  const latest = sessions[0];
  const stats = document.getElementById('preview-stats');
  for (const [label, value] of [
    ['Recorded sessions', sessions.length],
    ['Latest duration', `${latest.durationMs / 60000} min`],
    ['Latest events', latest.observations.length],
  ]) {
    const card = document.createElement('article');
    const caption = document.createElement('span');
    caption.textContent = String(label);
    const number = document.createElement('strong');
    number.textContent = String(value);
    card.append(caption, number);
    stats.append(card);
  }
  const views = mountFatigueViews(panel, {
    getSessions: () => sessions,
    getProfile: () => profile,
    async saveProfile(updated) { profile = updated; },
    goHome() {},
    async signOut() { endPreview(); },
    onViewChange(view) {
      home.hidden = view !== 'home';
      document.body.dataset.theme = profile.theme;
      if (view === 'settings') queueMicrotask(addPreviewSettings);
    },
  });
  document.getElementById('open-report').onclick = () => views.showReport();
  document.getElementById('resume-preview').onclick = () => {
    ended.hidden = true;
    panel.hidden = false;
    views.showHome();
  };
}

void start().catch(error => {
  document.getElementById('preview-home').textContent = error.message;
});
