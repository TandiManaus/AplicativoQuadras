/**
 * Gera a versão de demonstração (demo/dist): as telas reais + o servidor real rodando no navegador.
 * Uso: node demo/build.js   (depois abra demo/dist/index.html por um servidor estático)
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const out = path.join(__dirname, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// 1) Servidor: cada arquivo de src/ vira um módulo dentro do runtime.
const modules = fs.readdirSync(path.join(root, 'src')).filter((f) => f.endsWith('.js')).map((f) => {
  const src = fs.readFileSync(path.join(root, 'src', f), 'utf8');
  return `define(${JSON.stringify(f.replace(/\.js$/, ''))}, function (require, module, exports, __dirname, process, Buffer) {\n${src}\n});`;
}).join('\n\n');
const runtime = fs.readFileSync(path.join(__dirname, 'runtime.js'), 'utf8');
if (!runtime.includes('/*__MODULES__*/')) throw new Error('marcador de módulos não encontrado');
fs.writeFileSync(path.join(out, 'demo.js'), runtime.replace('/*__MODULES__*/', () => modules));

// 2) SQLite compilado para JavaScript (sem WebAssembly).
fs.copyFileSync(require.resolve('sql.js/dist/sql-asm-memory-growth.js'), path.join(out, 'sql-asm.js'));

// 3) Telas: mesmas páginas, com links relativos e o runtime carregado antes do common.js.
const rename = { 'index.html': 'reservar.html' };
const pub = path.join(root, 'public');
for (const f of fs.readdirSync(pub)) {
  let s = fs.readFileSync(path.join(pub, f), 'utf8');
  if (/\.(html|js)$/.test(f)) {
    s = s.replaceAll('href="/"', 'href="reservar.html"')
      .replace(/(["'`])\/(pedido|pagamento|minhas-reservas|admin)\.html/g, '$1$2.html')
      .replaceAll(' target="_blank"', '');
  }
  if (f.endsWith('.html')) {
    if (!s.includes('<script src="common.js"></script>')) throw new Error(`${f}: common.js não encontrado`);
    s = s.replace('<script src="common.js"></script>', '<script src="sql-asm.js"></script>\n  <script src="demo.js"></script>\n  <script src="common.js"></script>');
  }
  fs.writeFileSync(path.join(out, rename[f] || f), s);
}

// 4) Página inicial da demonstração.
// (a publicação como Artifact já acrescenta charset/viewport; aqui é só para abrir localmente)
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">\n'
  + fs.readFileSync(path.join(__dirname, 'hub.html'), 'utf8'));

// Confere se sobrou algum link absoluto que quebraria fora da raiz do site.
for (const f of fs.readdirSync(out).filter((x) => /\.(html)$/.test(x) || ['app.js', 'admin.js', 'common.js'].includes(x))) {
  const s = fs.readFileSync(path.join(out, f), 'utf8');
  const bad = s.match(/(href=|location\.href\s*=\s*)["'`]\/(?!\/|api\/)[^"'`]*/g);
  if (bad) throw new Error(`${f}: link absoluto restante: ${bad.join(', ')}`);
}
console.log('Demonstração gerada em', path.relative(root, out), fs.readdirSync(out));
