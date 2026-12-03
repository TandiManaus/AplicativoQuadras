const state = { config: null, date: null, data: null, cart: new Map(), customer: null };
const $ = (id) => document.getElementById(id);
const key = (s) => `${s.court_id}|${s.date}|${s.hour}`;

async function init() {
  state.config = await api('/api/config');
  document.title = `Reservas — ${state.config.business_name}`;
  $('biz').textContent = state.config.business_name;
  $('holdInfo').textContent = `Os horários ficam reservados por ${state.config.hold_minutes} minutos enquanto você paga. Pagamento via Pix ou cartão. A confirmação chega no seu WhatsApp.`;
  $('datePick').min = state.config.today;
  $('datePick').max = state.config.max_date;
  $('datePick').addEventListener('change', (e) => e.target.value && selectDate(e.target.value));
  renderDays();
  selectDate(state.config.today);
  setCustomer(await currentCustomer());
}

function setCustomer(c) {
  state.customer = c;
  $('loginBox').classList.toggle('hidden', !!c);
  $('profileBox').classList.toggle('hidden', !c);
  if (c) {
    $('whoPhone').textContent = fmtPhone(c.phone);
    if (c.name && !$('form').name.value) $('form').name.value = c.name;
    if (c.email && !$('form').email.value) $('form').email.value = c.email;
  } else {
    loginWidget($('loginBox'), setCustomer);
  }
  renderCart();
}

$('logout').onclick = async (e) => { e.preventDefault(); await logoutCustomer(); setCustomer(null); };

function renderDays() {
  const el = $('days');
  el.innerHTML = '';
  for (let i = 0; i < 14; i++) {
    const d = addDays(state.config.today, i);
    if (d > state.config.max_date) break;
    const b = document.createElement('button');
    b.className = 'day' + (d === state.date ? ' active' : '');
    b.innerHTML = `<small>${i === 0 ? 'Hoje' : WEEKDAYS[weekday(d)]}</small><b>${d.slice(8)}/${d.slice(5, 7)}</b>`;
    b.onclick = () => selectDate(d);
    el.appendChild(b);
  }
}

async function selectDate(date) {
  state.date = date;
  $('datePick').value = date;
  renderDays();
  $('gridMsg').textContent = 'Carregando…';
  try {
    state.data = await api(`/api/availability?date=${date}`);
    $('gridMsg').textContent = '';
    renderGrid();
  } catch (e) { $('gridMsg').textContent = e.message; }
}

// "Quadra 1 - PN Guga" -> nome em destaque e o número menor embaixo.
function courtHead(name) {
  const [num, ...rest] = name.split(' - ');
  return rest.length ? `${esc(rest.join(' - '))}<br><small class="muted" style="font-weight:400">${esc(num)}</small>` : esc(name);
}

function renderGrid() {
  const { courts, hours, date } = state.data;
  const head = `<thead><tr><th></th>${courts.map((c) =>
    `<th>${courtHead(c.name)}<br><span class="tag ${c.surface}">${c.surface}</span></th>`).join('')}</tr></thead>`;
  const rows = hours.map((h, i) => `<tr><td class="hour">${hh(h)}</td>${courts.map((c) => {
    const s = c.slots[i];
    const k = key({ court_id: c.id, date, hour: h });
    const sel = state.cart.has(k);
    if (s.status !== 'free') {
      const label = s.status === 'busy' ? 'Ocupado' : s.status === 'past' ? '—' : 'Fechado';
      return `<td><button class="slot ${s.status}" disabled>${label}</button></td>`;
    }
    return `<td><button class="slot ${c.surface}${sel ? ' selected' : ''}" data-k="${k}">${brl(s.price_cents)}</button></td>`;
  }).join('')}</tr>`).join('');
  $('grid').innerHTML = head + `<tbody>${rows}</tbody>`;
  $('grid').querySelectorAll('button[data-k]').forEach((b) => (b.onclick = () => toggle(b.dataset.k)));
  if (!courts.some((c) => c.slots.some((s) => s.status === 'free'))) $('gridMsg').textContent = 'Nenhum horário livre nesse dia.';
}

function toggle(k) {
  if (state.cart.has(k)) state.cart.delete(k);
  else {
    if (state.cart.size >= 6) { $('err').textContent = 'Máximo de 6 horários por reserva.'; return; }
    const [courtId, date, hour] = k.split('|');
    const court = state.data.courts.find((c) => c.id === Number(courtId));
    const slot = court.slots.find((s) => s.hour === Number(hour));
    state.cart.set(k, { court_id: court.id, court_name: court.name, date, hour: Number(hour), price_cents: slot.price_cents });
  }
  $('err').textContent = '';
  renderGrid();
  renderCart();
}

function renderCart() {
  const items = [...state.cart.values()].sort((a, b) => (a.date + hh(a.hour)).localeCompare(b.date + hh(b.hour)));
  $('cartEmpty').classList.toggle('hidden', items.length > 0);
  $('cartItems').innerHTML = items.map((it) => `<li><span>${esc(it.court_name)} · ${fmtDate(it.date)} · ${hh(it.hour)}–${hh(it.hour + 1)}</span>
    <span>${brl(it.price_cents)} <button data-k="${key(it)}" title="Remover">✕</button></span></li>`).join('');
  $('cartItems').querySelectorAll('button').forEach((b) => (b.onclick = () => toggle(b.dataset.k)));
  $('total').textContent = brl(items.reduce((a, i) => a + i.price_cents, 0));
  $('payBtn').disabled = items.length === 0 || !state.customer;
  const total = items.reduce((a, i) => a + i.price_cents, 0);
  $('barText').textContent = `${items.length} horário${items.length > 1 ? 's' : ''} · ${brl(total)}`;
  updateBar();
}

// Barra de resumo no rodapé: aparece quando há seleção e o formulário não está visível.
let cartVisible = false;
new IntersectionObserver(([e]) => { cartVisible = e.isIntersecting; updateBar(); }).observe($('cart'));
function updateBar() {
  const show = state.cart.size > 0 && !cartVisible;
  $('bar').classList.toggle('hidden', !show);
  document.body.classList.toggle('has-bar', show);
}
$('barBtn').onclick = () => $('cart').scrollIntoView({ behavior: 'smooth' });

$('payBtn').onclick = async () => {
  const form = $('form');
  if (!form.reportValidity()) return;
  const fd = Object.fromEntries(new FormData(form));
  $('payBtn').disabled = true;
  $('err').textContent = '';
  try {
    const r = await apiAuth('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ ...fd, slots: [...state.cart.values()].map(({ court_id, date, hour }) => ({ court_id, date, hour })) }),
    });
    location.href = r.payment_url;
  } catch (e) {
    $('err').textContent = e.message;
    $('payBtn').disabled = false;
    if (e.status === 401) setCustomer(null);
    if (e.status === 409) { state.cart.clear(); renderCart(); selectDate(state.date); }
  }
};

init().catch((e) => { $('gridMsg').textContent = e.message; });
