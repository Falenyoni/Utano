const $ = id => document.getElementById(id);
const state = { page: 1, pageSize: 25, total: 0, search: '', practice: null, request: 0, auditRequest: 0 };
const node = (tag, text, css) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (css) n.className = css;
  return n;
};
function showNotice(message, error = false, target = $('notice')) {
  target.hidden = !message;
  target.textContent = message || '';
  target.classList.toggle('error', error);
}
async function api(path, body) {
  const response = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || 'Administration service unavailable.');
  return data;
}
function formatDate(value) {
  if (!value) return 'Not set';
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeZone: 'UTC' }).format(date) : 'Not set';
}
const formatInstant = value => new Intl.DateTimeFormat('en-ZA', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(value)) + ' UTC';
function pill(text, kind) { return node('span', text, 'pill ' + kind); }
function status(p) {
  if (!p.isActive) return ['Inactive', 'blocked'];
  if (!p.hasVerifiedAccount) return ['Awaiting verification', 'warning'];
  if (p.subscriptionStatus === 'Trial') {
    if (!p.trialEndsAt) return ['Trial not started', 'warning'];
    if (Date.parse(p.trialEndsAt) <= Date.now()) return ['Trial expired', 'warning'];
    return ['Trial', 'trial'];
  }
  if (p.subscriptionStatus === 'Active' && p.subscriptionExpiresAt && Date.parse(p.subscriptionExpiresAt) <= Date.now())
    return ['Recorded expiry passed', 'warning'];
  return [p.subscriptionStatus, p.subscriptionStatus === 'Active' ? 'active' : 'blocked'];
}
function canRestart(p) {
  return p.trialEndsAt && Date.parse(p.trialEndsAt) <= Date.now() && (p.subscriptionStatus === 'Trial' ||
    (p.subscriptionTier === 'Starter' && p.subscriptionStatus === 'Active' && !p.subscriptionExpiresAt));
}
function button(label, click, disabled = false) {
  const b = node('button', label, 'secondary');
  b.type = 'button'; b.disabled = disabled; b.addEventListener('click', click); return b;
}
function renderRows(practices) {
  const tbody = $('practices'); tbody.replaceChildren();
  if (!practices.length) {
    const row = node('tr'), cell = node('td', 'No practices found.'); cell.colSpan = 5; row.append(cell); tbody.append(row); return;
  }
  for (const p of practices) {
    const tr = node('tr');
    const name = node('td');
    name.append(node('div', p.name, 'practice-name'), node('span', p.hasVerifiedAccount ? 'Verified account' : 'Email not verified', 'subtle'));
    const plan = node('td'); plan.append(pill(p.subscriptionTier, p.subscriptionTier === 'Professional' ? 'professional' : ''));
    const sub = node('td'); sub.append(pill(...status(p)));
    const expiry = node('td', formatDate(p.subscriptionStatus === 'Trial' ? p.trialEndsAt : p.subscriptionExpiresAt));
    const actions = node('td');
    actions.append(button('Manage', () => openManage(p), !p.isActive || !p.hasVerifiedAccount), button('History', () => openAudit(p)));
    tr.append(name, plan, sub, expiry, actions); tbody.append(tr);
  }
}
async function load() {
  const request = ++state.request;
  $('refresh').disabled = true;
  $('prev').disabled = true; $('next').disabled = true;
  try {
    const params = new URLSearchParams({ page: state.page, pageSize: state.pageSize, search: state.search });
    const data = await api('/api/practices?' + params);
    if (request !== state.request) return;
    state.total = data.total;
    if (state.page > Math.max(1, Math.ceil(data.total / state.pageSize))) {
      state.page = Math.max(1, Math.ceil(data.total / state.pageSize)); return load();
    }
    $('total-metric').textContent = data.summary.total;
    $('pro-metric').textContent = data.summary.professional;
    $('trial-metric').textContent = data.summary.activeTrials;
    $('pending-metric').textContent = data.summary.pendingVerification;
    renderRows(data.items);
    $('results').textContent = data.total ? (1 + (state.page - 1) * state.pageSize) + ' to ' + Math.min(state.page * state.pageSize, data.total) + ' of ' + data.total + ' practices' : '0 practices';
    $('prev').disabled = state.page <= 1;
    $('next').disabled = state.page * state.pageSize >= data.total;
  } catch (err) {
    if (request !== state.request) return;
    renderRows([]);
    $('results').textContent = 'Unable to load practices';
    showNotice(err.message, true);
  } finally {
    if (request === state.request) $('refresh').disabled = false;
  }
}
function updateFields() {
  const action = $('action').value, pro = action === 'set-plan' && $('tier').value === 'Professional';
  $('days-field').hidden = !['extend-trial','restart-trial'].includes(action);
  $('days').required = !$('days-field').hidden; $('days').disabled = $('days-field').hidden;
  $('tier-field').hidden = action !== 'set-plan'; $('tier').disabled = $('tier-field').hidden;
  $('expiry-field').hidden = !pro; $('expiry').required = pro; $('expiry').disabled = !pro;
  $('confirm').checked = false;
}
function openManage(practice) {
  state.practice = practice;
  $('manage-form').reset();
  $('manage-title').textContent = practice.name;
  $('current-plan').textContent = practice.subscriptionTier + ' · ' + status(practice)[0] + ' · expiry: ' + formatDate(practice.subscriptionStatus === 'Trial' ? practice.trialEndsAt : practice.subscriptionExpiresAt);
  $('action').querySelector('[value="extend-trial"]').disabled = !(practice.subscriptionStatus === 'Trial' && practice.trialEndsAt);
  $('action').querySelector('[value="restart-trial"]').disabled = !canRestart(practice);
  $('tier').value = practice.subscriptionTier === 'Professional' ? 'Professional' : 'Starter';
  showNotice('', false, $('manage-error')); updateFields();
  $('manage-dialog').showModal();
}
function snapshot(text) {
  try {
    const s = JSON.parse(text);
    return s.tier + ' · ' + s.status + ' · trial ' + formatDate(s.trialEndsAt) + ' · subscription ' + formatDate(s.subscriptionExpiresAt);
  } catch { return 'Unavailable'; }
}
async function openAudit(p) {
  const request = ++state.auditRequest;
  $('audit-title').textContent = p.name + ' · History';
  const items = $('audit-items'); items.textContent = 'Loading...';
  $('audit-dialog').showModal();
  try {
    const data = await api('/api/practices/' + p.id + '/audit');
    if (request !== state.auditRequest) return;
    items.replaceChildren();
    if (!data.length) items.append(node('p', 'No changes recorded by this portal.'));
    for (const a of data) {
      const entry = node('article', undefined, 'audit-entry');
      entry.append(node('strong', a.action.replaceAll('-', ' ')), node('span', a.actor + ' · ' + formatInstant(a.occurredAt), 'subtle'), node('p', 'Before: ' + snapshot(a.before), 'audit-change'), node('p', 'After: ' + snapshot(a.after), 'audit-change'), node('p', a.reason));
      items.append(entry);
    }
  } catch(err) { if (request === state.auditRequest) items.textContent = err.message; }
}
$('search-form').addEventListener('submit', e => {e.preventDefault(); state.search = $('search').value.trim(); state.page = 1; showNotice(''); load();});
$('refresh').addEventListener('click', () => {showNotice(''); load();});
$('prev').addEventListener('click', () => {state.page--; load();});
$('next').addEventListener('click', () => {state.page++; load();});
$('action').addEventListener('change', updateFields);
$('tier').addEventListener('change', updateFields);
$('close-manage').addEventListener('click', () => $('manage-dialog').close());
$('cancel-manage').addEventListener('click', () => $('manage-dialog').close());
$('close-audit').addEventListener('click', () => $('audit-dialog').close());
$('audit-dialog').addEventListener('close', () => { state.auditRequest++; });
$('manage-form').addEventListener('submit', async e => {
  e.preventDefault();
  const p = state.practice, action = $('action').value, plan = $('tier').value;
  if (!p || !$('confirm').checked) return;
  $('apply').disabled = true;
  $('close-manage').disabled = true; $('cancel-manage').disabled = true;
  showNotice('', false, $('manage-error'));
  try {
    await api('/api/practices/' + p.id + '/subscription', {
      action, days: action === 'set-plan' ? null : Number($('days').value),
      tier: action === 'set-plan' ? plan : null,
      expiresAt: action === 'set-plan' && plan === 'Professional' ? $('expiry').value + 'T23:59:59Z' : null,
      reason: $('reason').value.trim(), expectedUpdatedAt: p.updatedAt
    });
    $('manage-dialog').close();
    showNotice('Subscription updated for ' + p.name + '. Clinic users may need to sign in again.');
    await load();
  } catch(err) { showNotice(err.message, true, $('manage-error')); }
  finally{ $('apply').disabled = false; $('close-manage').disabled = false; $('cancel-manage').disabled = false; }
});
$('manage-dialog').addEventListener('cancel', e => {if ($('apply').disabled) e.preventDefault();});
(async () => {
  try { const me = await api('/api/me'); $('operator').textContent = me.email; await load(); }
  catch(err) { showNotice(err.message, true); }
})();
