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

  $('planCourt').innerHTML = courts.filter((c) => c.active).map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('planWeekday').innerHTML = WEEKDAYS.map((d, i) => `<option value="${i}" ${i === 1 ? 'selected' : ''}>${d}</option>`).join('');
  hourOptions($('planHour'), 0, 23, 19);
  $('planForm').start_date.value = today;
  $('planForm').end_date.value = addDays(today, 90);

  loadAgenda();
  loadRules();
  loadCourts();
  loadPlans();
  loadWhatsApp();
  loadBranding();
}

// ---------- Abas ----------
$('tabs').onclick = (e) => {
  const t = e.target.dataset.tab;
  if (!t) return;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('[data-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== t));
  if (t === 'whatsapp') loadWhatsApp();
  if (t === 'mensalistas') loadPlans();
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
      <td>${b.order_id ? `${esc(b.customer_name)}<br><small class="muted">${esc(fmtPhone(b.customer_phone))} · ${esc(b.customer_email)}</small>`
        : b.plan_id ? `${esc(b.plan_customer)} <small class="muted">(mensalista)</small><br><small class="muted">${esc(fmtPhone(b.plan_phone))}</small>`
        : `<i>${esc(b.note)}</i>`}</td>
      <td>${b.order_id ? brl(b.price_cents) : '—'}</td>
      <td><span class="status ${b.plan_id ? 'paid' : b.status}">${b.plan_id ? 'Mensalista' : STATUS_PT[b.status]}</span></td>
      <td>${b.order_id ? `<button class="btn danger small" data-cancel="${b.order_id}" data-paid="${b.order_status === 'paid' ? 1 : 0}" data-who="${esc(b.customer_name)}">Cancelar pedido</button>`
        : `<button class="btn secondary small" data-unblock="${b.slot_id}">${b.plan_id ? 'Liberar este dia' : 'Desbloquear'}</button>`}</td></tr>`).join('');
}

document.addEventListener('click', async (e) => {
  const { cancel, unblock, clear, paid, who } = e.target.dataset;
  try {
    if (cancel) {
      let refund = null;
      if (paid === '1') {
        if (confirm(`Cancelar o pedido de ${who} e DEVOLVER o dinheiro automaticamente?\n\n(OK = cancelar e estornar)`)) refund = true;
        else if (confirm('Cancelar SEM devolver o dinheiro?\n\n(OK = cancelar sem estorno, Cancelar = não fazer nada)')) refund = false;
      } else if (confirm(`Cancelar o pedido de ${who}? Ele ainda não foi pago.`)) refund = false;
      if (refund !== null) {
        const r = await adm(`/orders/${cancel}/cancel`, { method: 'POST', body: JSON.stringify({ refund }) });
        if (r.refund_status === 'failed') alert(`Pedido cancelado, mas o estorno automático falhou:\n${r.admin_note}`);
        loadAgenda();
      }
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

// ---------- Mensalistas ----------
const thisMonth = () => today.slice(0, 7);
const nextMonth = () => { const [y, m] = today.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const monthPt = (p) => { const [y, m] = p.split('-'); return `${m}/${y}`; };

async function loadPlans() {
  const plans = await adm('/plans');
  $('plans').innerHTML = !plans.length ? '<tr><td class="muted">Nenhum mensalista cadastrado.</td></tr>'
    : '<tr><th>Mensalista</th><th>Horário fixo</th><th>Período</th><th>Mensal</th><th>Cobranças</th><th></th></tr>' + plans.map((p) => `<tr>
      <td>${esc(p.customer_name)}<br><small class="muted">${esc(fmtPhone(p.customer_phone))}</small></td>
      <td>${esc(p.description)}${p.note ? `<br><small class="muted">${esc(p.note)}</small>` : ''}</td>
      <td>${fmtDate(p.start_date)}<br>a ${fmtDate(p.end_date)}</td>
      <td>${brl(p.monthly_price_cents)}</td>
      <td><div class="chips">${p.charges.map((c) => `<span class="status ${c.status}" title="${STATUS_PT[c.status]}">${monthPt(c.period)} ${c.status === 'paid' ? '✓' : '…'}</span>`).join('') || '<span class="muted">—</span>'}</div></td>
      <td><div class="row" style="flex-wrap:nowrap">
        <select data-period="${p.id}" style="width:auto"><option value="${thisMonth()}">${monthPt(thisMonth())}</option><option value="${nextMonth()}">${monthPt(nextMonth())}</option></select>
        <button class="btn small" data-charge="${p.id}">Cobrar</button>
        ${p.charges.filter((c) => c.status === 'pending').map((c) => `<button class="btn secondary small" data-markpaid="${c.id}" title="Recebeu em dinheiro/Pix direto">Recebido ${monthPt(c.period)}</button>`).join('')}
        <button class="btn danger small" data-endplan="${p.id}" data-who="${esc(p.customer_name)}">Encerrar</button>
      </div></td></tr>`).join('');
}

document.addEventListener('click', async (e) => {
  const { charge, endplan, markpaid, who } = e.target.dataset;
  try {
    if (charge) {
      const period = document.querySelector(`[data-period="${charge}"]`).value;
      e.target.disabled = true;
      const r = await adm(`/plans/${charge}/charge`, { method: 'POST', body: JSON.stringify({ period }) });
      alert(r.whatsapp_status === 'failed'
        ? `Link gerado, mas o WhatsApp falhou. Envie manualmente:\n${r.payment_url}`
        : `Cobrança enviada pelo WhatsApp.\nLink: ${r.payment_url}`);
      e.target.disabled = false;
      loadPlans(); loadWhatsApp();
    }
    if (markpaid && confirm('Confirmar que esta mensalidade foi paga fora do sistema (dinheiro/Pix direto)?')) {
      await adm(`/orders/${markpaid}/mark-paid`, { method: 'POST' }); loadPlans();
    }
    if (endplan && confirm(`Encerrar o plano de ${who}? Os horários futuros serão liberados para reserva.`)) {
      const r = await adm(`/plans/${endplan}`, { method: 'DELETE' });
      alert(`${r.released} horário(s) liberado(s).`); loadPlans(); loadAgenda();
    }
  } catch (err) { alert(err.message); e.target.disabled = false; }
});

$('planSave').onclick = async () => {
  const f = $('planForm');
  if (!f.reportValidity()) return;
  const body = Object.fromEntries(new FormData(f));
  body.monthly_price_cents = Math.round(Number(body.price) * 100);
  $('planErr').textContent = ''; $('planResult').innerHTML = '';
  try {
    const r = await adm('/plans', { method: 'POST', body: JSON.stringify(body) });
    $('planResult').innerHTML = `✅ Mensalista cadastrado: ${r.created} horário(s) reservado(s).`
      + (r.conflicts.length ? `<br><b style="color:var(--danger)">Já ocupados (não reservados):</b> ${r.conflicts.map(esc).join(', ')}` : '');
    f.name.value = ''; f.phone.value = ''; f.note.value = '';
    loadPlans(); loadAgenda();
  } catch (err) { $('planErr').textContent = err.message; }
};

// ---------- WhatsApp ----------
const PROVIDER_PT = {
  log: '⚠️ <b>Modo de teste</b>: as mensagens <u>não</u> são enviadas, só ficam registradas abaixo. Configure a Z-API ou a API oficial do WhatsApp (veja o README).',
  zapi: '✅ Enviando pela <b>Z-API</b>.',
  meta: '✅ Enviando pela <b>API oficial do WhatsApp (Meta)</b>.',
};
const KIND_PT = { confirmacao: 'Confirmação', lembrete: 'Lembrete', cancelamento: 'Cancelamento', mensalidade: 'Cobrança', mensalidade_paga: 'Mensalidade paga', teste: 'Teste' };
const NSTATUS = { sent: ['paid', 'Enviada'], failed: ['failed', 'Falhou'], pending: ['pending', 'Enviando'] };

async function loadWhatsApp() {
  const d = await adm('/notifications');
  $('waProvider').innerHTML = PROVIDER_PT[d.provider] || d.provider;
  NSTATUS.sent[1] = d.provider === 'log' ? 'Simulada' : 'Enviada';
  $('waList').innerHTML = !d.items.length ? '<tr><td class="muted">Nenhuma mensagem ainda.</td></tr>'
    : '<tr><th>Quando</th><th>Para</th><th>Tipo</th><th>Situação</th><th>Mensagem</th></tr>' + d.items.map((n) => `<tr>
      <td>${new Date(n.created_at.replace(' ', 'T') + 'Z').toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</td>
      <td>${esc(fmtPhone(n.phone))}</td><td>${KIND_PT[n.kind] || esc(n.kind)}</td>
      <td><span class="status ${NSTATUS[n.status][0]}">${NSTATUS[n.status][1]}</span>
        ${n.status === 'failed' ? `<br><small class="muted">${esc(n.error)}</small><br><button class="btn secondary small" data-retry="${n.id}">Tentar de novo</button>` : ''}</td>
      <td><details class="msg"><summary>ver</summary><pre>${esc(n.body)}</pre></details></td></tr>`).join('');
  $('waList').querySelectorAll('[data-retry]').forEach((b) => (b.onclick = async () => {
    b.disabled = true; await adm(`/notifications/${b.dataset.retry}/retry`, { method: 'POST' }); loadWhatsApp();
  }));
}

$('waTestForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await adm('/notifications/test', { method: 'POST', body: JSON.stringify({ phone: $('waTestPhone').value }) });
    $('waTestMsg').textContent = r.status !== 'sent' ? `Falhou: ${r.error}`
      : $('waProvider').textContent.includes('Modo de teste') ? 'Modo de teste: a mensagem foi só registrada abaixo, não foi enviada.' : 'Mensagem enviada! Confira seu WhatsApp.';
    loadWhatsApp();
  } catch (err) { $('waTestMsg').textContent = err.message; }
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
  for (const [k, v] of Object.entries(s)) if ($('setForm')[k]) $('setForm')[k].value = v ?? '';
}

$('setSave').onclick = async () => {
  const body = Object.fromEntries(new FormData($('setForm')));
  try { await adm('/settings', { method: 'PUT', body: JSON.stringify(body) }); }
  catch (err) { $('setMsg').textContent = err.message; return; }
  $('setMsg').textContent = 'Configurações salvas.';
  setTimeout(() => ($('setMsg').textContent = ''), 2000);
};

if (token) adm('/settings').then(start).catch(() => {});


// ---------- Logo e anunciantes ----------
const BRAND_SLOTS = [
  { slot: 'logo', title: 'Logo do clube', size: 'logo-size', px: 300, label: '2×2 cm' },
  { slot: 'anunciante1', title: 'Anunciante 1', size: 'ad-size', px: 450, label: '3×3 cm' },
  { slot: 'anunciante2', title: 'Anunciante 2', size: 'ad-size', px: 450, label: '3×3 cm' },
  { slot: 'anunciante3', title: 'Anunciante 3', size: 'ad-size', px: 450, label: '3×3 cm' },
];
const brandDraft = {};

/** Reduz a imagem no navegador (quadro quadrado, sem cortar) para não pesar o app. */
function shrinkImage(file, max) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return reject(new Error('Use uma imagem PNG, JPG ou WEBP.'));
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      const png = file.type !== 'image/jpeg';
      if (!png) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL(png ? 'image/png' : 'image/jpeg', 0.88));
    };
    img.onerror = () => reject(new Error('Não foi possível ler a imagem.'));
    img.src = URL.createObjectURL(file);
  });
}

async function loadBranding() {
  const b = await api('/api/branding');
  const current = { logo: b.logo };
  for (const s of b.sponsors) current[s.slot] = s;
  $('brandSlots').innerHTML = BRAND_SLOTS.map((d) => {
    const cur = current[d.slot];
    brandDraft[d.slot] = cur ? { image: cur.image, name: cur.name || '', url: cur.url || '' } : { image: '', name: '', url: '' };
    return `<div class="brand-slot" data-slot="${d.slot}">
      <h3>${d.title} <small class="muted" style="font-weight:400">(${d.label})</small></h3>
      <div class="brand-prev ${d.size}">${cur ? `<img src="${esc(cur.image)}" alt="">` : `vazio<br>${d.label}`}</div>
      <input type="file" accept="image/png,image/jpeg,image/webp" data-file="${d.slot}">
      ${d.slot === 'logo' ? '' : `<input placeholder="Nome do anunciante" data-name="${d.slot}" value="${esc(cur?.name || '')}">
      <input placeholder="Link (opcional), ex.: loja.com.br" data-url="${d.slot}" value="${esc(cur?.url || '')}">`}
      <div class="row"><button class="btn small" data-brandsave="${d.slot}">Salvar</button>
        ${cur ? `<button class="btn secondary small" data-branddel="${d.slot}">Remover</button>` : ''}</div>
      <p class="error" data-brandmsg="${d.slot}"></p>
    </div>`;
  }).join('');
}

document.addEventListener('change', async (e) => {
  const slot = e.target.dataset.file;
  if (!slot) return;
  const def = BRAND_SLOTS.find((d) => d.slot === slot);
  const msg = document.querySelector(`[data-brandmsg="${slot}"]`);
  msg.textContent = '';
  try {
    brandDraft[slot].image = await shrinkImage(e.target.files[0], def.px);
    document.querySelector(`[data-slot="${slot}"] .brand-prev`).innerHTML = `<img src="${brandDraft[slot].image}" alt="">`;
    msg.style.color = 'var(--muted)'; msg.textContent = 'Pré-visualização. Clique em Salvar para publicar.';
  } catch (err) { msg.style.color = ''; msg.textContent = err.message; }
});

document.addEventListener('click', async (e) => {
  const save = e.target.dataset.brandsave, del = e.target.dataset.branddel;
  if (!save && !del) return;
  const slot = save || del;
  const msg = document.querySelector(`[data-brandmsg="${slot}"]`);
  try {
    if (del) {
      if (!confirm('Remover esta imagem?')) return;
      await adm(`/branding/${slot}`, { method: 'DELETE' });
    } else {
      const d = brandDraft[slot];
      if (!d.image) { msg.style.color = ''; msg.textContent = 'Escolha uma imagem primeiro.'; return; }
      d.name = document.querySelector(`[data-name="${slot}"]`)?.value || '';
      d.url = document.querySelector(`[data-url="${slot}"]`)?.value || '';
      await adm(`/branding/${slot}`, { method: 'PUT', body: JSON.stringify(d) });
    }
    await loadBranding();
    const m2 = document.querySelector(`[data-brandmsg="${slot}"]`);
    m2.style.color = 'var(--ok)'; m2.textContent = del ? 'Removido.' : 'Salvo! Já aparece para os clientes.';
    document.querySelector('header.top .logo')?.remove();
    renderBranding();
  } catch (err) { msg.style.color = ''; msg.textContent = err.message; }
});
