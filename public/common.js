const brl = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const hh = (h) => `${String(h).padStart(2, '0')}:00`;
const fmtDate = (d) => { const [y, m, dd] = d.split('-'); return `${dd}/${m}/${y}`; };
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const weekday = (d) => { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd)).getUTCDay(); };
const addDays = (d, n) => { const [y, m, dd] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10); };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS_PT = { pending: 'Aguardando pagamento', paid: 'Pago', cancelled: 'Cancelado', expired: 'Expirado', blocked: 'Bloqueado' };

async function api(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Erro de comunicação.'), { status: res.status });
  return data;
}

// ---------- Sessão do cliente (login por código no WhatsApp) ----------
const auth = {
  get() { try { return localStorage.getItem('clienteToken') || ''; } catch { return ''; } },
  set(t) { try { if (t) localStorage.setItem('clienteToken', t); else localStorage.removeItem('clienteToken'); } catch { /* navegação privada */ } },
};
const apiAuth = (url, opts = {}) => api(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${auth.get()}` } })
  .catch((e) => { if (e.status === 401) auth.set(''); throw e; });

const fmtPhone = (p) => {
  const d = String(p || '').replace(/^55/, '');
  return d.length === 11 ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
};

/** Retorna o cliente logado ou null. */
async function currentCustomer() {
  if (!auth.get()) return null;
  try { return await apiAuth('/api/me'); } catch { return null; }
}

async function logoutCustomer() {
  try { await apiAuth('/api/auth/logout', { method: 'POST' }); } catch { /* já expirada */ }
  auth.set('');
}

/** Formulário de entrada: celular -> código recebido no WhatsApp. */
function loginWidget(el, onLogged) {
  let phone = '', timer = null;
  const showPhone = () => {
    clearInterval(timer);
    el.innerHTML = `
      <p style="margin:0 0 8px">Para reservar, confirme seu WhatsApp. Enviaremos um código e, depois, a confirmação da reserva.</p>
      <form class="row" id="lwPhoneForm">
        <input id="lwPhone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(92) 99123-4567" required style="max-width:220px" value="${esc(phone)}">
        <button class="btn">Receber código no WhatsApp</button>
      </form><p class="error" id="lwErr"></p>`;
    el.querySelector('#lwPhoneForm').onsubmit = async (e) => {
      e.preventDefault();
      const btn = e.submitter; btn.disabled = true;
      phone = el.querySelector('#lwPhone').value;
      try {
        const r = await api('/api/auth/request-code', { method: 'POST', body: JSON.stringify({ phone }) });
        showCode(r);
      } catch (err) { el.querySelector('#lwErr').textContent = err.message; btn.disabled = false; }
    };
  };
  const showCode = (r) => {
    el.innerHTML = `
      <p style="margin:0 0 8px">Enviamos um código de 6 dígitos para o WhatsApp <b>${esc(fmtPhone(r.phone))}</b>.</p>
      ${r.dev_code ? `<p class="muted" style="font-size:.85rem">Modo de teste (WhatsApp não configurado): o código é <b>${r.dev_code}</b></p>` : ''}
      <form class="row" id="lwCodeForm">
        <input id="lwCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="\\d{6}" placeholder="000000" required style="max-width:140px;letter-spacing:.3em;text-align:center">
        <button class="btn">Entrar</button>
      </form>
      <p class="muted" style="font-size:.85rem"><a href="#" id="lwBack">Trocar número</a> · <span id="lwResend"></span></p>
      <p class="error" id="lwErr"></p>`;
    el.querySelector('#lwCode').focus();
    el.querySelector('#lwBack').onclick = (e) => { e.preventDefault(); showPhone(); };
    let left = 60;
    const resend = el.querySelector('#lwResend');
    const paint = () => {
      if (left > 0) { resend.textContent = `reenviar em ${left}s`; return; }
      clearInterval(timer);
      resend.innerHTML = '<a href="#">Reenviar código</a>';
      resend.querySelector('a').onclick = async (e) => {
        e.preventDefault();
        try { showCode(await api('/api/auth/request-code', { method: 'POST', body: JSON.stringify({ phone }) })); }
        catch (err) { el.querySelector('#lwErr').textContent = err.message; }
      };
    };
    clearInterval(timer); paint(); timer = setInterval(() => { left--; paint(); }, 1000);
    el.querySelector('#lwCodeForm').onsubmit = async (e) => {
      e.preventDefault();
      const btn = e.submitter; btn.disabled = true;
      try {
        const v = await api('/api/auth/verify', { method: 'POST', body: JSON.stringify({ phone, code: el.querySelector('#lwCode').value }) });
        clearInterval(timer);
        auth.set(v.token);
        onLogged(v.customer);
      } catch (err) { el.querySelector('#lwErr').textContent = err.message; btn.disabled = false; }
    };
  };
  showPhone();
}

// ---------- Logo do clube (2×2 cm) e anunciantes (3×3 cm) ----------
// Logo: entra no cabeçalho de toda página. Anunciantes: em todo elemento com [data-sponsors].
// Na demonstração (window.DEMO_MODE) os espaços vazios aparecem marcados, para mostrar onde ficam.
async function renderBranding() {
  let b;
  try { b = await api('/api/branding'); } catch { return; }
  const demo = !!window.DEMO_MODE;
  const header = document.querySelector('header.top');
  if (header && !header.querySelector('.logo') && (b.logo || demo)) {
    const box = document.createElement('div');
    box.className = 'logo' + (b.logo ? '' : ' empty');
    box.innerHTML = b.logo ? `<img src="${esc(b.logo.image)}" alt="${esc(b.logo.name || 'Logo do clube')}">` : '<span>Seu logo<br>2×2 cm</span>';
    header.prepend(box);
  }
  document.querySelectorAll('[data-sponsors]').forEach((el) => {
    const items = b.sponsors.map((s) => {
      const img = `<img src="${esc(s.image)}" alt="${esc(s.name || 'Anunciante')}">`;
      return s.url ? `<a class="ad" href="${esc(s.url)}" target="_blank" rel="noopener sponsored" title="${esc(s.name)}">${img}</a>` : `<span class="ad" title="${esc(s.name)}">${img}</span>`;
    });
    if (demo) while (items.length < 3) items.push('<span class="ad empty">Anunciante<br>3×3 cm</span>');
    el.hidden = !items.length;
    el.innerHTML = items.length ? `<p class="ads-title">Apoio</p><div class="ads">${items.join('')}</div>` : '';
  });
}
document.addEventListener('DOMContentLoaded', renderBranding);
