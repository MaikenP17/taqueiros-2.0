/* =============================================================
   PRUEBAS DEL MODO SIN INTERNET (docs seccion 31) que no necesitan navegador ni base:
     * panel-offline.js: la cola de ventas guardadas, el numero provisional S07, el envio (orden, errores, que NUNCA se pierda una venta)
     * panel-mostrador.js: lo que se guarda de una venta, el menu guardado
     * sw.js: la copia de respaldo del panel (red primero; solo panel.html, scripts y /api/restaurante)
   Se corre con:  node pruebas/multirestaurante/sin-internet.mjs
============================================================= */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PO = require(path.join(REPO, 'panel-offline.js'));
const PM = require(path.join(REPO, 'panel-mostrador.js'));

let pasan = 0, fallan = 0, terminoBien = false;
// Si una prueba se queda esperando para siempre, Node sale en silencio con codigo 0: eso NO es pasar
process.on('exit', (c) => { if (!terminoBien) { console.log('INCOMPLETO: la prueba no llego al final'); process.exitCode = 1; } });
const fallos = [];
function comprobar(cond, nombre, detalle) {
  if (cond) { pasan++; } else { fallan++; fallos.push(nombre + (detalle ? ' | ' + detalle : '')); console.log('  FALLA: ' + nombre + (detalle ? ' | ' + detalle : '')); }
}
async function T(nombre, fn) { try { await fn(); } catch (e) { fallan++; fallos.push(nombre + ' EXCEPCION ' + e.message); console.log('  EXCEPCION en ' + nombre + ': ' + e.stack); } }

function almacenFalso({ llenoDespuesDe = Infinity, descartaEnSilencio = false } = {}) {
  const m = new Map(); let escrituras = 0;
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { escrituras++; if (escrituras > llenoDespuesDe) throw new Error('QuotaExceededError'); if (!descartaEnSilencio) m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); }, _m: m
  };
}
const venta = (clave, vendidoEn, extra = {}) => Object.assign({ clave, refLocal: 'S01', vendidoEn, estado: 'pendiente', mensaje: '', cuerpo: { origen: 'mostrador', clave, pago: 'efectivo', items: [{ id: 'taco', cantidad: 1, precio: 10000 }] }, resumen: { total: 10000 }, ticket: {} }, extra);
const respuesta = (status, cuerpo) => ({ status, json: async () => { if (cuerpo === undefined) throw new Error('sin cuerpo'); return cuerpo; } });
const msg = (status) => 'mensaje-' + status;

(async () => {
  // =========================================================================================================
  console.log('--- panel-offline.js: la cola ---');
  await T('cola', async () => {
    const al = almacenFalso(); const c = PO.crearCola(al, 'r1'), otra = PO.crearCola(al, 'r2');
    comprobar(c.cuantas() === 0 && c.pendientes().length === 0 && c.problemas().length === 0, 'cola nueva vacia');
    const r1 = c.agregar(venta('a', '2026-12-08T10:00:00Z'));
    const r2 = c.agregar(venta('a', '2026-12-08T10:00:00Z'));
    comprobar(r1.ok && !r1.repetida && r2.ok && r2.repetida && c.cuantas() === 1, 'la misma clave no se guarda dos veces (un doble toque no duplica)');
    comprobar(otra.cuantas() === 0, 'cada restaurante tiene su propia cola (no se mezclan en un equipo compartido)');
    c.agregar(venta('b', '2026-12-08T10:05:00Z'));
    c.marcar('a', { estado: 'problema', mensaje: 'x', codigo: 409 });
    comprobar(c.pendientes().length === 1 && c.problemas().length === 1 && c.problemas()[0].clave === 'a', 'una venta marcada con problema sale de las pendientes y queda a la vista');
    c.reintentar('a');
    comprobar(c.pendientes().length === 2 && c.problemas().length === 0 && c.leer().find((v) => v.clave === 'a').mensaje === '', 'reintentar la devuelve a pendientes y borra el mensaje');
    c.reintentar('b'); comprobar(c.leer().find((v) => v.clave === 'b').estado === 'pendiente', 'reintentar una que no tiene problema no hace nada raro');
    c.quitar('a'); comprobar(c.cuantas() === 1 && c.leer()[0].clave === 'b', 'quitar borra solo esa venta');
    al.setItem(PO.claveCola('r1'), '{roto'); comprobar(c.leer().length === 0, 'un almacenamiento roto se lee como cola vacia (no revienta el panel)');
    al.setItem(PO.claveCola('r1'), JSON.stringify([null, 5, { x: 1 }, venta('ok', '2026-12-08T10:00:00Z')])); comprobar(c.leer().length === 1, 'las filas que no son ventas se ignoran');
  });
  await T('cola: guardar sin espacio o sin que quede escrito NO promete nada', async () => {
    const lleno = PO.crearCola(almacenFalso({ llenoDespuesDe: 0 }), 'r1');
    const a = lleno.agregar(venta('a', '2026-12-08T10:00:00Z'));
    comprobar(a.ok === false && a.motivo === 'sin_espacio', 'sin espacio en el equipo: ok=false');
    const mudo = PO.crearCola(almacenFalso({ descartaEnSilencio: true }), 'r1');
    const b = mudo.agregar(venta('a', '2026-12-08T10:00:00Z'));
    comprobar(b.ok === false && b.motivo === 'no_se_guardo', 'si el navegador descarta la escritura en silencio se detecta releyendo: ok=false');
    const c = PO.crearCola(almacenFalso(), 'r1'); for (let i = 0; i < 500; i++) c.agregar(venta('v' + i, '2026-12-08T10:00:00Z'));
    comprobar(c.cuantas() === 500 && c.agregar(venta('mas', '2026-12-08T10:00:00Z')).motivo === 'cola_llena', 'tope de 500 ventas guardadas: la 501 se rechaza avisando');
  });
  await T('numero provisional', async () => {
    const c = PO.crearCola(almacenFalso(), 'r1');
    const t0 = Date.parse('2026-12-08T15:00:00Z');   // 10:00 en Colombia
    const refs = [c.siguienteRef(t0), c.siguienteRef(t0 + 1000), c.siguienteRef(t0 + 2000)];
    comprobar(refs.join() === 'S01,S02,S03', 'cuenta S01, S02, S03', refs.join());
    for (let i = 0; i < 6; i++) c.siguienteRef(t0);
    comprobar(c.siguienteRef(t0) === 'S10', 'llega a S10 sin ceros', '');
    comprobar(c.siguienteRef(Date.parse('2026-12-09T04:59:00Z')) === 'S11', 'a las 11:59 pm de Colombia sigue el mismo dia');
    comprobar(c.siguienteRef(Date.parse('2026-12-09T05:01:00Z')) === 'S01', 'pasada la medianoche de Colombia vuelve a S01');
    comprobar(PO.diaColombia(Date.parse('2026-12-09T04:59:59Z')) === '2026-12-08' && PO.diaColombia(Date.parse('2026-12-09T05:00:00Z')) === '2026-12-09', 'el dia cambia a las 00:00 de Colombia (UTC-5)');
    const al = almacenFalso(); const d = PO.crearCola(al, 'r1');
    al.setItem(PO.claveContador('r1'), JSON.stringify({ dia: PO.diaColombia(t0), n: 9999 }));
    comprobar(d.siguienteRef(t0) === 'S01', 'pasado S9999 vuelve a S01 (el servidor solo acepta hasta 4 cifras)');
    al.setItem(PO.claveContador('r1'), 'roto'); comprobar(d.siguienteRef(t0) === 'S01', 'un contador roto arranca de nuevo en S01');
    const re = /^S\d{2,4}$/; comprobar(re.test('S01') && re.test('S9999'), 'el formato es el que acepta el servidor');
  });

  // =========================================================================================================
  console.log('--- panel-offline.js: el envio ---');
  const armar = (ventas, respuestas, { token = 'tok', fetchLanza = false } = {}) => {
    const cola = PO.crearCola(almacenFalso(), 'r1'); ventas.forEach((v) => cola.agregar(v));
    const llamadas = [];
    const ctx = {
      cola, url: '/api/crear-pedido', mensajeDeError: (s) => msg(s),
      obtenerToken: async () => token,
      fetch: async (u, o) => { llamadas.push({ u, o, cuerpo: JSON.parse(o.body) }); if (fetchLanza) throw new TypeError('Failed to fetch'); const r = respuestas.shift(); return r; },
      alResultado: (v, d) => { (ctx.resultados = ctx.resultados || []).push([v.clave, d.referencia]); }
    };
    return { ctx, cola, llamadas };
  };
  await T('envio: orden y exito', async () => {
    const { ctx, cola, llamadas } = armar([venta('nueva', '2026-12-08T12:00:00Z', { refLocal: 'S02' }), venta('vieja', '2026-12-08T10:00:00Z', { refLocal: 'S01' })], [respuesta(200, { ok: true, referencia: 'MOS-vieja' }), respuesta(200, { ok: true, referencia: 'MOS-nueva' })]);
    const r = await PO.sincronizar(ctx);
    comprobar(r.enviadas === 2 && r.problemas === 0 && r.restantes === 0 && !r.detenida && cola.cuantas() === 0, 'las dos se envian y salen de la cola', JSON.stringify(r));
    comprobar(llamadas[0].cuerpo.clave === 'vieja' && llamadas[1].cuerpo.clave === 'nueva', 'se mandan de la mas vieja a la mas nueva');
    comprobar(llamadas[0].cuerpo.offline.vendidoEn === '2026-12-08T10:00:00Z' && llamadas[0].cuerpo.offline.refLocal === 'S01' && llamadas[0].cuerpo.origen === 'mostrador' && llamadas[0].cuerpo.items[0].id === 'taco', 'el cuerpo trae la marca offline con la hora y el numero provisional, y el pedido');
    comprobar(llamadas[0].o.headers.Authorization === 'Bearer tok' && llamadas[0].u === '/api/crear-pedido' && llamadas[0].o.method === 'POST', 'va con la sesion del usuario');
    comprobar(JSON.stringify(ctx.resultados) === JSON.stringify([['vieja', 'MOS-vieja'], ['nueva', 'MOS-nueva']]), 'avisa a la pantalla de cada venta registrada');
    comprobar(PO.estaSincronizando() === false, 'al terminar ya no esta ocupado');
  });
  await T('envio: errores', async () => {
    // red caida: no se pierde nada
    let a = armar([venta('x', '2026-12-08T10:00:00Z'), venta('y', '2026-12-08T11:00:00Z')], [], { fetchLanza: true });
    let r = await PO.sincronizar(a.ctx);
    comprobar(r.detenida === 'sin_red' && r.enviadas === 0 && a.cola.pendientes().length === 2 && a.llamadas.length === 1, 'sin red: se detiene en la primera y todas siguen pendientes', JSON.stringify(r));
    // sin sesion
    a = armar([venta('x', '2026-12-08T10:00:00Z')], [], { token: '' });
    r = await PO.sincronizar(a.ctx); comprobar(r.detenida === 'sin_sesion' && a.llamadas.length === 0 && a.cola.pendientes().length === 1, 'sin sesion no se manda nada y se queda pendiente');
    const sinTok = armar([venta('x', '2026-12-08T10:00:00Z')], []); sinTok.ctx.obtenerToken = async () => { throw new Error('sin red'); };
    r = await PO.sincronizar(sinTok.ctx); comprobar(r.detenida === 'sin_sesion' && sinTok.cola.pendientes().length === 1, 'si pedir la sesion falla, se trata como sin sesion (no se pierde)');
    // 401, 5xx, 429, 408: se detiene sin marcar problema
    for (const st of [401, 500, 502, 503, 429, 408]) {
      a = armar([venta('x', '2026-12-08T10:00:00Z'), venta('y', '2026-12-08T11:00:00Z')], [respuesta(st, { error: 'x' })]);
      r = await PO.sincronizar(a.ctx);
      comprobar(r.detenida && r.enviadas === 0 && r.problemas === 0 && a.cola.pendientes().length === 2 && a.llamadas.length === 1, `${st}: se detiene, nada se marca ni se pierde`, JSON.stringify(r));
    }
    // 400/403/409: esa venta queda como problema con el motivo y se sigue con la siguiente
    for (const st of [400, 403, 404, 409]) {
      a = armar([venta('mala', '2026-12-08T10:00:00Z'), venta('buena', '2026-12-08T11:00:00Z')], [respuesta(st, { error: 'x' }), respuesta(200, { ok: true, referencia: 'MOS-buena' })]);
      r = await PO.sincronizar(a.ctx);
      const mala = a.cola.leer().find((v) => v.clave === 'mala');
      comprobar(r.problemas === 1 && r.enviadas === 1 && mala && mala.estado === 'problema' && mala.mensaje === msg(st) && mala.codigo === st && a.cola.leer().length === 1,
        `${st}: la venta rechazada queda a la vista con su motivo, la siguiente se envia`, JSON.stringify(r));
    }
    // las que tienen problema no se reenvian solas
    a = armar([venta('mala', '2026-12-08T10:00:00Z', { estado: 'problema', mensaje: 'x' })], [respuesta(200, { ok: true })]);
    r = await PO.sincronizar(a.ctx); comprobar(a.llamadas.length === 0 && r.enviadas === 0, 'una venta con problema no se reenvia sola (espera al dueño)');
    // 200 sin ok: no se da por registrada
    a = armar([venta('x', '2026-12-08T10:00:00Z')], [respuesta(200, { algo: 1 })]);
    r = await PO.sincronizar(a.ctx); comprobar(r.enviadas === 0 && a.cola.cuantas() === 1, 'un 200 sin ok:true no se da por registrada');
    a = armar([venta('x', '2026-12-08T10:00:00Z')], [respuesta(200, undefined)]);
    r = await PO.sincronizar(a.ctx); comprobar(r.enviadas === 0 && a.cola.cuantas() === 1, 'un 200 sin cuerpo legible no se da por registrada');
    // yaRegistrado (la venta si habia llegado antes) cuenta como exito
    a = armar([venta('x', '2026-12-08T10:00:00Z')], [respuesta(200, { ok: true, yaRegistrado: true, referencia: 'MOS-x' })]);
    r = await PO.sincronizar(a.ctx); comprobar(r.enviadas === 1 && a.cola.cuantas() === 0, 'si el servidor ya la tenia (yaRegistrado) sale de la cola sin duplicar');
    // la pantalla que falla en alResultado no frena el envio
    a = armar([venta('x', '2026-12-08T10:00:00Z'), venta('y', '2026-12-08T11:00:00Z')], [respuesta(200, { ok: true }), respuesta(200, { ok: true })]);
    a.ctx.alResultado = () => { throw new Error('pantalla rota'); };
    r = await PO.sincronizar(a.ctx); comprobar(r.enviadas === 2 && a.cola.cuantas() === 0, 'si la pantalla falla al enterarse, el envio sigue');
  });
  await T('envio: revision de Opus (5xx repetido, respuestas ajenas, otro usuario, espaciado)', async () => {
    // una venta que siempre da 5xx no frena para siempre a las de atras: a la quinta se aparta como problema
    const a = armar([venta('mala', '2026-12-08T10:00:00Z'), venta('buena', '2026-12-08T11:00:00Z')], []);
    for (let i = 0; i < 4; i++) {
      a.llamadas.length = 0;
      const r = await PO.sincronizar(Object.assign(a.ctx, { fetch: async (u, o) => { a.llamadas.push(1); return respuesta(503, { error: 'x' }); } }));
      comprobar(r.detenida === 'servidor' && r.enviadas === 0 && a.cola.problemas().length === 0 && a.llamadas.length === 1, 'fallo 5xx numero ' + (i + 1) + ': se detiene y la venta sigue pendiente');
    }
    const resp = [respuesta(503, { error: 'x' }), respuesta(200, { ok: true })];
    a.ctx.fetch = async (u, o) => resp.shift();
    const r5 = await PO.sincronizar(a.ctx);
    const mala = a.cola.leer().find((v) => v.clave === 'mala');
    comprobar(r5.problemas === 1 && r5.enviadas === 1 && mala && mala.estado === 'problema' && mala.fallos === 5 && /varias veces/.test(mala.mensaje) && a.cola.leer().length === 1, 'a la quinta falla 5xx se aparta como problema y la siguiente se envia en la misma pasada', JSON.stringify(r5));
    // una respuesta que no es del servidor de la app (HTML de un portal de wifi, del firewall) no es un rechazo de la venta
    for (const [st, cuerpo] of [[403, undefined], [409, undefined], [400, 'texto'], [302, undefined], [200, undefined], [200, { algo: 1 }]]) {
      const b = armar([venta('x', '2026-12-08T10:00:00Z')], [respuesta(st, cuerpo)]);
      const r = await PO.sincronizar(b.ctx);
      comprobar(r.detenida === 'servidor' && r.problemas === 0 && r.enviadas === 0 && b.cola.pendientes().length === 1, st + ' sin JSON de la app: se reintenta, no se marca como problema', JSON.stringify(r));
    }
    // un 401 sin cuerpo sigue siendo "sin sesion"
    const c401 = armar([venta('x', '2026-12-08T10:00:00Z')], [respuesta(401, undefined)]);
    comprobar((await PO.sincronizar(c401.ctx)).detenida === 'sin_sesion', '401 sin cuerpo: sin sesion');
    // solo se mandan las del usuario con la sesion abierta
    const d = armar([venta('de-a', '2026-12-08T10:00:00Z', { usuario: 'a' }), venta('de-b', '2026-12-08T11:00:00Z', { usuario: 'b' }), venta('vieja', '2026-12-08T12:00:00Z')], [respuesta(200, { ok: true }), respuesta(200, { ok: true })]);
    d.ctx.puedeEnviar = (v) => !v.usuario || v.usuario === 'a';
    const rd = await PO.sincronizar(d.ctx);
    comprobar(rd.enviadas === 2 && d.cola.leer().length === 1 && d.cola.leer()[0].clave === 'de-b' && d.llamadas.map((l) => l.cuerpo.clave).join() === 'de-a,vieja', 'las ventas de otro usuario se quedan en la cola (y las que no tienen usuario se mandan)', JSON.stringify(d.llamadas.map((l) => l.cuerpo.clave)));
    // espaciado entre envios (limite de peticiones por minuto)
    const e = armar([venta('x', '2026-12-08T10:00:00Z'), venta('y', '2026-12-08T11:00:00Z'), venta('z', '2026-12-08T12:00:00Z')], [respuesta(200, { ok: true }), respuesta(200, { ok: true }), respuesta(200, { ok: true })]);
    e.ctx.pausaMs = 60; const t0 = Date.now(); await PO.sincronizar(e.ctx);
    comprobar(Date.now() - t0 >= 110 && e.cola.cuantas() === 0, 'con pausaMs se espacian los envios (no despues del ultimo)', String(Date.now() - t0));
  });
  await T('envio: no se pisa a si mismo', async () => {
    let suelta; const espera = new Promise((ok) => { suelta = ok; });
    const a = armar([venta('x', '2026-12-08T10:00:00Z')], []);
    a.ctx.fetch = async () => { await espera; return respuesta(200, { ok: true }); };
    const p1 = PO.sincronizar(a.ctx);
    await new Promise((ok) => setTimeout(ok, 5));
    const r2 = await PO.sincronizar(a.ctx);
    comprobar(r2.detenida === 'ocupado' && r2.enviadas === 0 && PO.estaSincronizando() === true, 'una segunda llamada mientras se envia no manda nada');
    suelta(); const r1 = await p1;
    comprobar(r1.enviadas === 1 && PO.estaSincronizando() === false, 'la primera termina bien y deja libre');
  });
  await T('vigilar', async () => {
    const oyentes = {}; let tic = null, quitado = [];
    const w = { navigator: { onLine: true }, setInterval: (f) => { tic = f; return 7; }, clearInterval: (id) => quitado.push(id), addEventListener: (n, f) => { oyentes[n] = f; }, removeEventListener: (n) => { delete oyentes[n]; } };
    const cola = PO.crearCola(almacenFalso(), 'r1'); let veces = 0;
    const parar = PO.vigilar(cola, () => veces++, w);
    tic(); comprobar(veces === 0, 'sin ventas guardadas no hace nada');
    cola.agregar(venta('x', '2026-12-08T10:00:00Z'));
    tic(); comprobar(veces === 1, 'con ventas guardadas y red, el reloj dispara el envio');
    w.navigator.onLine = false; tic(); comprobar(veces === 1, 'si el navegador dice sin red, no intenta');
    w.navigator.onLine = true; oyentes.online(); comprobar(veces === 2, 'al volver la red dispara el envio');
    cola.marcar('x', { estado: 'problema' }); tic(); oyentes.online(); comprobar(veces === 2, 'con solo ventas en problema no reintenta solo');
    parar(); comprobar(quitado[0] === 7 && !oyentes.online, 'detener quita el reloj y el oyente');
  });

  // =========================================================================================================
  console.log('--- panel-mostrador.js: lo que se guarda ---');
  const estado = {
    clave: '11111111-1111-4111-8111-111111111111', pago: 'efectivo', tipo: 'local', nombre: 'Mesa 4', telefono: '(300) 111-2233', nota: 'sin servilleta', totalReal: null,
    lineas: [{ productoId: 'taco', nombre: 'Taco Alfa', cantidad: 2, precioBase: 10000, unitario: 12000, opciones: [{ id: 'extra-queso', tipo: 'extra', nombre: 'Queso', precio: 2000 }] }]
  };
  await T('venta guardada', async () => {
    const v = PM.armarVentaOffline(estado, 'S07', Date.parse('2026-12-08T15:00:00Z'));
    comprobar(v.clave === estado.clave && v.refLocal === 'S07' && v.vendidoEn === '2026-12-08T15:00:00.000Z' && v.estado === 'pendiente', 'lleva la misma clave del pedido, el S07 y la hora');
    comprobar(JSON.stringify(v.cuerpo) === JSON.stringify(PM.armarCuerpo(estado)) && v.cuerpo.offline === undefined, 'el cuerpo es el mismo del mostrador en linea (la marca offline se agrega al enviar)');
    comprobar(v.cuerpo.items[0].precio === 10000 && v.cuerpo.items[0].opciones[0] === 'extra-queso', 'se manda el precio BASE y los ids de las opciones (el servidor calcula el resto)');
    const t = v.ticket;
    comprobar(t.numero === 'S07' && t.id === 'S07' && t.origen === 'mostrador' && t.pago_local === 'efectivo' && t.total === 24000 && t.cliente_nombre === 'Mesa 4' && t.cliente_telefono === '3001112233' && t.tipo_pedido === 'local'
      && t.items[0].cantidad === 2 && t.items[0].nombre === 'Taco Alfa' && t.items[0].opciones[0].nombre === 'Queso' && t.pagado_en === '2026-12-08T15:00:00.000Z' && t.indicaciones === 'sin servilleta', 'el ticket tiene todo lo que la cocina necesita', JSON.stringify(t).slice(0, 300));
    comprobar(v.resumen.total === 24000 && v.resumen.pago === 'efectivo' && v.resumen.lineas === 1, 'el resumen para la lista');
    const sinNombre = PM.armarVentaOffline(Object.assign({}, estado, { nombre: '', telefono: '' }), 'S08', 0);
    comprobar(sinNombre.ticket.cliente_nombre === 'Mostrador', 'sin nombre el ticket dice Mostrador');
    comprobar(JSON.stringify(JSON.parse(JSON.stringify(v))) === JSON.stringify(v), 'todo es JSON puro (se puede guardar en el equipo)');
  });
  await T('menu guardado', async () => {
    const al = almacenFalso(); const menu = { categorias: [{ id: 'c' }], productos: [{ id: 'taco', precio: 10000 }] };
    comprobar(PM.guardarMenuLocal(al, 'r1', menu, ['x'], ['cat'], 1000) === true, 'se guarda');
    const g = PM.leerMenuLocal(al, 'r1');
    comprobar(g && g.guardadoEn === 1000 && g.menu.productos[0].id === 'taco' && g.agotados[0] === 'x' && g.inactivas[0] === 'cat', 'se lee igual');
    comprobar(PM.leerMenuLocal(al, 'r2') === null, 'cada restaurante tiene el suyo');
    al.setItem(PM.claveMenu('r1'), '{roto'); comprobar(PM.leerMenuLocal(al, 'r1') === null, 'roto = no hay menu guardado');
    al.setItem(PM.claveMenu('r1'), JSON.stringify({ menu: { productos: 5 } })); comprobar(PM.leerMenuLocal(al, 'r1') === null, 'una forma que no es de menu se ignora');
    comprobar(PM.guardarMenuLocal(almacenFalso({ llenoDespuesDe: 0 }), 'r1', menu, [], [], 1) === false, 'si no hay espacio devuelve false');
    comprobar(PM.edadTexto(10e3) === 'hace un momento' && PM.edadTexto(5 * 60e3) === 'hace 5 min' && PM.edadTexto(3 * 3600e3) === 'hace 3 h' && PM.edadTexto(72 * 3600e3) === 'hace 3 días', 'la edad del menu se dice en palabras');
  });

  // =========================================================================================================
  console.log('--- sw.js: la copia de respaldo ---');
  function servicio({ red }) {
    const almacen = new Map(); const oyentes = {}; const puestas = []; let esperasCortadas = 0;
    const cache = { match: async (k) => almacen.get(typeof k === 'string' ? k : k.url), put: async (k, r) => { almacen.set(typeof k === 'string' ? k : k.url, r); puestas.push(typeof k === 'string' ? k : k.url); }, addAll: async () => {} };
    const self = { location: { origin: 'https://rest.example' }, addEventListener: (n, f) => { oyentes[n] = f; }, skipWaiting: () => {}, clients: { claim: async () => {} } };
    class Req { constructor(u, o = {}) { this.url = u; this.method = o.method || 'GET'; this.mode = o.mode || 'cors'; } }
    class Resp { constructor(cuerpo, o = {}) { this.cuerpo = cuerpo; this.status = o.status || 200; this.ok = this.status < 400; this.type = 'basic'; } clone() { return new Resp(this.cuerpo, { status: this.status }); } }
    const ctx = vm.createContext({ self, caches: { open: async () => cache, keys: async () => [], delete: async () => true, match: async () => undefined }, fetch: (r) => red(r, Resp), Request: Req, Response: Resp, URL, Promise, console,
      setTimeout: (f, ms) => { if (ms >= 4000) { esperasCortadas++; return setTimeout(f, 20); } return setTimeout(f, ms); } });
    vm.runInContext(fs.readFileSync(path.join(REPO, 'sw.js'), 'utf8'), ctx);
    const pedir = async (url, opciones = {}) => {
      const req = new Req(url, opciones); let respondio = null; const esperando = [];
      oyentes.fetch({ request: req, respondWith: (p) => { respondio = Promise.resolve(p); }, waitUntil: (p) => esperando.push(p) });
      const r = respondio ? await respondio : undefined;
      await Promise.allSettled(esperando);
      return { interceptado: respondio !== null, r };
    };
    return { pedir, almacen, puestas, Resp };
  }
  await T('sw: navegacion a panel.html', async () => {
    let enLinea = true, modo = 'ok';
    const s = servicio({ red: async (req, Resp) => { if (!enLinea) throw new TypeError('offline'); if (modo === '500') return new Resp('error', { status: 503 }); if (modo === 'lenta') return new Promise((ok) => setTimeout(() => ok(new Resp('tarde:' + req.url)), 200)); return new Resp('red:' + req.url); } });
    const a = await s.pedir('https://rest.example/panel.html?x=1', { mode: 'navigate' });
    comprobar(a.interceptado && a.r.cuerpo === 'red:https://rest.example/panel.html?x=1', 'con internet entrega lo que llega de la red');
    comprobar(s.almacen.has('https://rest.example/panel.html'), 'y deja la copia guardada SIN parametros (una sola copia para todas las formas de abrirlo)');
    enLinea = false;
    const b = await s.pedir('https://rest.example/panel.html', { mode: 'navigate' });
    comprobar(b.interceptado && /^red:/.test(b.r.cuerpo), 'sin internet entrega la copia guardada');
    const b2 = await s.pedir('https://rest.example/panel.html?otra=cosa', { mode: 'navigate' });
    comprobar(b2.interceptado && /^red:/.test(b2.r.cuerpo), 'tambien si lo abren con otros parametros');
    enLinea = true; modo = '500';
    const c = await s.pedir('https://rest.example/panel.html', { mode: 'navigate' });
    comprobar(/^red:/.test(c.r.cuerpo), 'si el servidor da error 5xx y hay copia, se entrega la copia');
    modo = 'lenta';
    const d = await s.pedir('https://rest.example/panel.html', { mode: 'navigate' });
    comprobar(/^red:/.test(d.r.cuerpo), 'si la red no contesta a tiempo y hay copia, gana la copia (no se queda en blanco)');
    // sin copia y sin red: el error de la red le llega al navegador (no se inventa una pagina)
    const s2 = servicio({ red: async () => { throw new TypeError('offline'); } });
    let fallo = false; try { await s2.pedir('https://rest.example/panel.html', { mode: 'navigate' }); } catch (e) { fallo = true; }
    comprobar(fallo, 'sin copia y sin red el fallo llega tal cual al navegador');
    // un 404/403 de la red NO se cambia por la copia
    const s3 = servicio({ red: async (req, Resp) => new Resp('no', { status: 404 }) });
    const e = await s3.pedir('https://rest.example/panel.html', { mode: 'navigate' });
    comprobar(e.r.status === 404 && s3.puestas.length === 0, 'una respuesta mala de la red (404) no se guarda como copia');
  });
  await T('sw: que si y que no se respalda', async () => {
    const s = servicio({ red: async (req, Resp) => new Resp('red:' + req.url) });
    const visto = async (url, o) => (await s.pedir(url, o)).interceptado;
    comprobar(await visto('https://rest.example/api/restaurante'), '/api/restaurante tiene copia (es publico: marca y modulos)');
    comprobar(await visto('https://rest.example/panel-offline.js?v=1') && await visto('https://rest.example/ticket-comanda.js?v=7') && await visto('https://rest.example/panel-mostrador.js?v=2'), 'los scripts del sitio tienen copia');
    comprobar(await visto('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.2/dist/umd/supabase.js'), 'la libreria de Supabase del CDN tiene copia');
    comprobar(!(await visto('https://rest.example/api/menu')) && !(await visto('https://rest.example/api/disponibilidad')) && !(await visto('https://rest.example/api/estado')) && !(await visto('https://rest.example/api/crear-pedido')) && !(await visto('https://rest.example/api/superadmin')) && !(await visto('https://rest.example/api/publico?x=1')), 'el menu, la disponibilidad, el estado y el resto de /api/ NO se guardan');
    comprobar(!(await visto('https://rest.example/api/crear-pedido.js')) && !(await visto('https://rest.example/api/superadmin.js')), 'las rutas /api/*.js (que tambien son la API) NO se guardan');
    comprobar(!(await visto('https://abc.supabase.co/rest/v1/pedidos?select=*')) && !(await visto('https://abc.supabase.co/auth/v1/token')), 'los datos de Supabase (pedidos, sesion) NO se guardan');
    comprobar(!(await visto('https://rest.example/historial.html', { mode: 'navigate' })) && !(await visto('https://rest.example/menu-admin.html', { mode: 'navigate' })) && !(await visto('https://rest.example/superadmin.html', { mode: 'navigate' })) && !(await visto('https://rest.example/', { mode: 'navigate' })), 'solo panel.html tiene copia: las demas paginas van siempre a la red');
    comprobar(!(await visto('https://rest.example/api/restaurante', { method: 'POST' })) && !(await visto('https://rest.example/panel-offline.js', { method: 'POST' })), 'lo que no es GET va directo a la red');
    comprobar(!(await visto('https://otro.example/panel-offline.js')) && !(await visto('https://cdn.jsdelivr.net/npm/otra-cosa@1/x.js')), 'scripts de otros sitios no se guardan');
    comprobar(!(await visto('https://rest.example/manifest.json')), 'el manifest sigue yendo a la red');
    comprobar(await visto('https://rest.example/Recursos/logo.png'), 'los recursos estaticos siguen con primero-cache como antes');
    comprobar(!s.puestas.some((u) => /api\/menu|supabase\.co|historial/.test(u)), 'nunca se puso en la copia nada de lo prohibido', s.puestas.join(','));
  });

  terminoBien = true;
  console.log(`\n${pasan} PASAN, ${fallan} FALLAN.`);
  if (fallan) { console.log(fallos.join('\n')); process.exitCode = 1; }
})();
