/* Antimarco (docs 27.4, B3): las tres paginas de administracion (panel, historial, menu-admin) no se pueden meter en un marco de otro sitio.
   Dos capas: (1) cabeceras de vercel.json, (2) una guardia dentro de la pagina para cuando Vercel no pone las cabeceras (direcciones con %xx, docs 24.13 R1).
     node --test pruebas/antimarco.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const RAIZ = path.resolve(__dirname, '..');
const PAGINAS = ['panel.html', 'historial.html', 'menu-admin.html'];
const vercel = JSON.parse(fs.readFileSync(path.join(RAIZ, 'vercel.json'), 'utf8'));
const cabecera = (regla, k) => (regla.headers.find((h) => h.key.toLowerCase() === k.toLowerCase()) || {}).value;

for (const p of PAGINAS) {
  test(`vercel.json: /${p} se sirve con X-Frame-Options DENY y frame-ancestors 'none'`, () => {
    const reglas = vercel.headers.filter((h) => h.source === '/' + p);
    assert.strictEqual(reglas.length, 1, 'debe haber exactamente una regla para /' + p);
    assert.strictEqual(cabecera(reglas[0], 'X-Frame-Options'), 'DENY');
    assert.match(cabecera(reglas[0], 'Content-Security-Policy'), /frame-ancestors 'none'/);
    assert.strictEqual(cabecera(reglas[0], 'X-Content-Type-Options'), 'nosniff');
  });

  test(`${p}: la guardia antimarco esta en el head, antes de cualquier script externo`, () => {
    const html = fs.readFileSync(path.join(RAIZ, p), 'utf8');
    const guardia = html.match(/<script>try\{if\(window\.top!==window\.self\)[^<]*<\/script>/);
    assert.ok(guardia, 'falta la guardia');
    assert.ok(html.indexOf(guardia[0]) < html.indexOf('<script src='), 'la guardia debe ir antes de los scripts externos');
    assert.ok(html.indexOf(guardia[0]) < html.indexOf('</head>'), 'la guardia debe ir en el head');
    assert.strictEqual(html.split(guardia[0]).length, 2, 'la guardia debe aparecer una sola vez');
  });
}

test('la guardia: en un marco oculta y detiene la pagina (tambien si leer window.top lanza error); en pantalla completa no hace nada; con una direccion no exacta va a la exacta', () => {
  const html = fs.readFileSync(path.join(RAIZ, 'panel.html'), 'utf8');
  const codigo = html.match(/<script>(try\{if\(window\.top!==window\.self\)[^<]*)<\/script>/)[1];
  const correr = (ventana) => {
    const documento = { documentElement: { style: { display: '' } } };
    const registro = { detenida: 0, ido: null };
    ventana.stop = () => { registro.detenida++; };
    ventana.location = Object.assign({ pathname: '/panel.html', search: '', hash: '' }, ventana.location || {});
    ventana.location.replace = (u) => { registro.ido = u; };
    vm.runInNewContext(codigo, { window: ventana, document: documento });
    return { display: documento.documentElement.style.display, ...registro };
  };
  const solo = () => { const w = {}; w.top = w; w.self = w; return w; };
  assert.deepStrictEqual(correr(solo()), { display: '', detenida: 0, ido: null }, 'sin marco y en su direccion no se hace nada');
  const enMarco = correr({ self: {}, top: {} });
  assert.strictEqual(enMarco.display, 'none'); assert.strictEqual(enMarco.detenida, 1);
  const bloqueada = { self: {} };
  Object.defineProperty(bloqueada, 'top', { get() { throw new Error('SecurityError'); } });
  assert.strictEqual(correr(bloqueada).display, 'none', 'si el navegador no deja leer window.top se oculta igual');
  const w2 = solo(); w2.location = { pathname: '/panel.html/', search: '?a=1', hash: '#x' };
  assert.strictEqual(correr(w2).ido, '/panel.html?a=1#x', 'con barra final o %xx se va a la direccion exacta conservando la consulta');
  const w3 = solo(); w3.location = { pathname: '/p%61nel.html', search: '', hash: '' };
  assert.strictEqual(correr(w3).ido, '/panel.html');
});

test('las otras paginas (index, pedido) NO reciben la regla antimarco: el menu publico sigue pudiendo incrustarse', () => {
  const fuentes = vercel.headers.map((h) => h.source);
  assert.ok(!fuentes.includes('/index.html') && !fuentes.includes('/pedido.html') && !fuentes.includes('/(.*)'));
});
