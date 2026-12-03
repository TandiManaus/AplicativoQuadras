const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('adminToken') || '';
let courts = [];
let today = null;

const adm = (url, opts = {}) => api(`/api/admin${url}`, { ...opts, headers: { 'x-admin-token': token } })
  .catch((e) => { if (e.status === 401) logout(); throw e; });

function logout() {
  sessionStorage.removeItem('adminToken');
  token = '';
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
}

$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  token = $('pwd').value;
  try { await adm('/settings'); sessionStorage.setItem('adminToken', token); start(); }
  catch (err) { $('loginErr').textContent = err.message; }
};

function hourOptions(sel, from, to, def) {
  sel.innerHTML = '';
  for (let h = from; h <= to; h++) sel.add(new Option(hh(h), h, false, h === def));
}

async function start() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  const cfg = await api('/api/config');
  today = cfg.today;
  courts = await adm('/courts');
  $('agDate').value = today;
  $('pvDate').value = today;

  $('blockCourt').innerHTML = '<option value="all">Todas as quadras</option>' + courts.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  hourOptions($('blockStart'), 0, 23, 8);
  hourOptions($('blockEnd'), 1, 24, 9);
  hourOptions($('ruleStart'), 0, 23, 6);
  hourOptions($('ruleEnd'), 1, 24, 23);
  $('ruleScope').innerHTML = '<option value="all">Todas as quadras</option><option value="s:saibro">Todas de saibro</option><option value="s:cimento">Todas de cimento</option>'
    + courts.map((c) => `<option value="c:${c.id}">${esc(c.name)}</option>`).join('');
  $('ruleDays').innerHTML = WEEKDAYS.map((d, i) => `<label style="display:flex;flex-direction:row;gap:4px;align-items:center"><input type="checkbox" value="${i}" checked style="width:auto">${d}</label>`).join('');

  loadAgenda();
  loadRules();
  loadCourts();
}

// ---------- Abas ----------
$('tabs').onclick = (e) => {
  const t = e.target.dataset.tab;
  if (!t) return;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('[data-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== t));
};

// ---------- Agenda ----------
$('agDate').onchange = loadAgenda;
$('agToday').onclick = () => { $('agDate').value = today; loadAgenda(); };

async function loadAgenda() {
  const d = await adm(`/summary?date=${$('agDate').value}`);
  $('agRevenue').textContent = brl(d.revenue_cents);
  $('alertsCard').classList.toggle('hidden', !d.alerts.length);
  $('alerts').innerHTML = d.alerts.map((a) => `<tr><td>${esc(a.customer_name)}<br><small class="muted">${esc(a.customer_phone)}</small></td>
    <td>${brl(a.total_cents)}</td><td>${esc(a.admin_note)}</td><td><button class="btn secondary small" data-clear="${a.id}">Resolvido</button></td></tr>`).join('');
  $('agList').innerHTML = d.bookings.length === 0 ? '<tr><td class="muted">Nenhuma reserva neste dia.</td></tr>'
    : '<tr><th>Horário</th><th>Quadra</th><th>Cliente</th><th>Valor</th><th>Situação</th><th></th></tr>' + d.bookings.map((b) => `<tr>
      <td>${hh(b.hour)}</td><td>${esc(b.court_name)}</td>
      <td>${b.order_id ? `${esc(b.customer_name)}<br><small class="muted">${esc(b.customer_phone)} · ${esc(b.customer_email)}</small>` : `<i>${esc(b.note)}</i>`}</td>
      <td>${b.order_id ? brl(b.price_cents) : '—'}</td>
      <td><span class="status ${b.status}">${STATUS_PT[b.status]}</span></td>
      <td>${b.order_id ? `<button class="btn danger small" data-cancel="${b.order_id}">Cancelar pedido</button>` : `<button class="btn secondary small" data-unblock="${b.slot_id}">Desbloquear</button>`}</td></tr>`).join('');
}

document.addEventListener('click', async (e) => {
  const { cancel, unblock, clear } = e.target.dataset;
  try {
    if (cancel && confirm('Cancelar todo o pedido? Os horários serão liberados. Se já foi pago, faça o estorno no Mercado Pago.')) {
      await adm(`/orders/${cancel}/cancel`, { method: 'POST' }); loadAgenda();
    }
    if (unblock) { await adm(`/blocks/${unblock}`, { method: 'DELETE' }); loadAgenda(); }
    if (clear) { await adm(`/orders/${clear}/clear-note`, { method: 'POST' }); loadAgenda(); }
  } catch (err) { alert(err.message); }
});

$('blockBtn').onclick = async () => {
  const f = Object.fromEntries(new FormData($('blockForm')));
  try {
    const r = await adm('/blocks', { method: 'POST', body: JSON.stringify({ ...f, date: $('agDate').value }) });
    $('blockErr').textContent = r.created ? '' : 'Nenhum horário bloqueado (já estavam ocupados).';
    loadAgenda();
  } catch (err) { $('blockErr').textContent = err.message; }
};

// ---------- Preços ----------
const daysLabel = (w) => {
  const s = w.split(',').map(Number);
  if (s.length === 7) return 'Todos os dias';
  if (w === '1,2,3,4,5') return 'Seg a Sex';
  if (w === '0,6') return 'Sáb e Dom';
  return s.map((d) => WEEKDAYS[d]).join(', ');
};
const scopeLabel = (r) => r.court_id ? (courts.find((c) => c.id === r.court_id)?.name || `Quadra ${r.court_id}`)
  : r.surface ? `Todas de ${r.surface}` : 'Todas as quadras';
let rulesCache = [];

async function loadRules() {
  rulesCache = await adm('/price-rules');
  $('rules').innerHTML = '<tr><th>Descrição</th><th>Vale para</th><th>Dias</th><th>Horário</th><th>Preço/h</th><th></th></tr>'
    + rulesCache.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(scopeLabel(r))}</td><td>${daysLabel(r.weekdays)}</td>
      <td>${hh(r.start_hour)}–${hh(r.end_hour)}</td><td><b>${brl(r.price_cents)}</b></td>
      <td class="row"><button class="btn secondary small" data-edit="${r.id}">Editar</button><button class="btn danger small" data-del="${r.id}">Excluir</button></td></tr>`).join('');
  $('rules').querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => editRule(Number(b.dataset.edit))));
  $('rules').querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Excluir esta regra?')) return;
    await adm(`/price-rules/${b.dataset.del}`, { method: 'DELETE' }); loadRules();
  }));
  loadPreview();
}

function editRule(id) {
  const r = rulesCache.find((x) => x.id === id);
  const f = $('ruleForm');
  f.id.value = r.id; f.label.value = r.label; f.price.value = (r.price_cents / 100).toFixed(2); f.priority.value = r.priority;
  f.scope.value = r.court_id ? `c:${r.court_id}` : r.surface ? `s:${r.surface}` : 'all';
  f.start_hour.value = r.start_hour; f.end_hour.value = r.end_hour;
  const days = r.weekdays.split(',');
  $('ruleDays').querySelectorAll('input').forEach((i) => (i.checked = days.includes(i.value)));
  $('ruleTitle').textContent = 'Editar regra';
  $('ruleCancel').classList.remove('hidden');
  f.scrollIntoView({ behavior: 'smooth' });
}

function resetRuleForm() {
  $('ruleForm').reset(); $('ruleForm').id.value = '';
  $('ruleDays').querySelectorAll('input').forEach((i) => (i.checked = true));
  $('ruleTitle').textContent = 'Nova regra'; $('ruleCancel').classList.add('hidden'); $('ruleErr').textContent = '';
}
$('ruleCancel').onclick = resetRuleForm;

$('ruleSave').onclick = async () => {
  const f = $('ruleForm');
  if (!f.reportValidity()) return;
  const scope = f.scope.value;
  const body = {
    label: f.label.value,
    court_id: scope.startsWith('c:') ? Number(scope.slice(2)) : null,
    surface: scope.startsWith('s:') ? scope.slice(2) : null,
    weekdays: [...$('ruleDays').querySelectorAll('input:checked')].map((i) => Number(i.value)),
    start_hour: Number(f.start_hour.value), end_hour: Number(f.end_hour.value),
    price_cents: Math.round(Number(f.price.value) * 100), priority: Number(f.priority.value || 0),
  };
  try {
    if (f.id.value) await adm(`/price-rules/${f.id.value}`, { method: 'PUT', body: JSON.stringify(body) });
    else await adm('/price-rules', { method: 'POST', body: JSON.stringify(body) });
    resetRuleForm(); loadRules();
  } catch (err) { $('ruleErr').textContent = err.message; }
};

$('pvDate').onchange = loadPreview;
async function loadPreview() {
  const d = await adm(`/summary?date=${$('pvDate').value}`);
  const { courts: cs, hours } = d.availability;
  $('pvGrid').innerHTML = `<thead><tr><th></th>${cs.map((c) => `<th>${esc(c.name)}</th>`).join('')}</tr></thead><tbody>`
    + hours.map((h, i) => `<tr><td class="hour">${hh(h)}</td>${cs.map((c) => {
      const p = c.slots[i].price_cents;
      return `<td>${p == null ? '<span class="muted">fechado</span>' : brl(p)}</td>`;
    }).join('')}</tr>`).join('') + '</tbody>';
}

// ---------- Quadras e configurações ----------
async function loadCourts() {
  courts = await adm('/courts');
  $('courts').innerHTML = '<tr><th>Nome</th><th>Piso</th><th>Ativa</th><th></th></tr>' + courts.map((c) => `<tr>
    <td><input value="${esc(c.name)}" data-name="${c.id}"></td>
    <td><select data-surface="${c.id}"><option ${c.surface === 'saibro' ? 'selected' : ''}>saibro</option><option ${c.surface === 'cimento' ? 'selected' : ''}>cimento</option></select></td>
    <td><input type="checkbox" style="width:auto" data-active="${c.id}" ${c.active ? 'checked' : ''}></td>
    <td><button class="btn small" data-savecourt="${c.id}">Salvar</button></td></tr>`).join('');
  $('courts').querySelectorAll('[data-savecourt]').forEach((b) => (b.onclick = async () => {
    const id = b.dataset.savecourt;
    await adm(`/courts/${id}`, { method: 'PUT', body: JSON.stringify({
      name: document.querySelector(`[data-name="${id}"]`).value,
      surface: document.querySelector(`[data-surface="${id}"]`).value,
      active: document.querySelector(`[data-active="${id}"]`).checked,
    }) });
    b.textContent = 'Salvo ✓'; setTimeout(() => (b.textContent = 'Salvar'), 1500);
  }));
  const s = await adm('/settings');
  for (const [k, v] of Object.entries(s)) if ($('setForm')[k]) $('setForm')[k].value = v;
}

$('setSave').onclick = async () => {
  const body = Object.fromEntries(new FormData($('setForm')));
  await adm('/settings', { method: 'PUT', body: JSON.stringify(body) });
  $('setMsg').textContent = 'Configurações salvas.';
  setTimeout(() => ($('setMsg').textContent = ''), 2000);
};

if (token) adm('/settings').then(start).catch(() => {});
