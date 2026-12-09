/* =============================================================
   REVISION POR MUTACION DEL MODO SIN INTERNET (panel-offline.js, panel-mostrador.js, sw.js, panel.html; docs seccion 31)

     node pruebas/multirestaurante/mutaciones-sin-internet.mjs
     node pruebas/multirestaurante/mutaciones-sin-internet.mjs --solo=cola       (las que contengan ese texto)
     node pruebas/multirestaurante/mutaciones-sin-internet.mjs --paralelo=3

   Rompe A PROPOSITO, una por una, lo que protege las ventas guardadas (que no se dupliquen ni se pierdan), el numero provisional, el envio, el menu
   guardado, la copia de respaldo del service worker y el arranque sin internet, en una COPIA en una carpeta temporal (el repositorio no se toca),
   y exige que las pruebas lo detecten:
     unit  -> pruebas/multirestaurante/sin-internet.mjs (sin navegador)
     panel -> panel.mjs, escenario 21 (Chrome: caida, venta, ticket, regreso, apertura sin internet, rechazo, otro usuario)
   Las del servidor (api/_mostrador.js, api/_precios.js) estan en mutaciones-servidor.mjs con el texto "sin internet".
   Sale con codigo 1 si una mutacion NO equivalente sobrevive.
============================================================= */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO } from './sim.mjs';

const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=');
const filtro = arg('solo');
const PARALELO = Number(arg('paralelo')) || 3;
const PO = 'panel-offline.js', PM = 'panel-mostrador.js', SW = 'sw.js', PAN = 'panel.html', TIC = 'ticket-comanda.js';

const M = [];
const m = (via, nombre, archivo, buscar, reemplazar, extra) => M.push({ via, nombre, archivo, buscar, reemplazar, ...(extra || {}) });

// ---- panel-offline.js: la cola y el envio (unit) ----
m('unit', 'cola: la misma clave se guarda dos veces', PO, 'if (previa) return { ok: true, venta: previa, repetida: true };', '');
m('unit', 'cola: no se comprueba que quedo escrita', PO, 'return vuelta ? { ok: true, venta: vuelta } : { ok: false, motivo: "no_se_guardo" };', 'return { ok: true, venta: venta };');
m('unit', 'cola: sin tope de ventas guardadas', PO, 'if (lista.length >= MAX_VENTAS) return { ok: false, motivo: "cola_llena" };', '');
m('unit', 'cola: un fallo al escribir se promete como guardado', PO, 'if (!escribir(lista)) return { ok: false, motivo: "sin_espacio" };', 'escribir(lista);');
m('unit', 'cola: la cola de un restaurante se mezcla con la de otro', PO, 'PO.claveCola = function (rid) { return "panel-ventas-sin-internet-v1:" + rid; };', 'PO.claveCola = function (rid) { return "panel-ventas-sin-internet-v1"; };');
m('unit', 'cola: el contador del numero provisional no vuelve a S01 cada dia', PO, 'var n = c && c.dia === dia && Number(c.n) >= 0 ? Number(c.n) + 1 : 1;', 'var n = c && Number(c.n) >= 0 ? Number(c.n) + 1 : 1;');
m('unit', 'cola: el dia cambia a medianoche UTC en vez de la de Colombia', PO, 'return new Date(ahoraMs - 5 * 3600e3).toISOString().slice(0, 10);', 'return new Date(ahoraMs).toISOString().slice(0, 10);');
m('unit', 'cola: el numero provisional pasa de 4 cifras', PO, 'if (n > 9999) n = 1;', '');
m('unit', 'cola: el numero provisional no lleva cero a la izquierda', PO, 'return "S" + (n < 10 ? "0" + n : String(n));', 'return "S" + n;');
m('unit', 'cola: las ventas con problema cuentan como pendientes (se reenvian solas)', PO, 'pendientes: function () { return todas().filter(function (v) { return v.estado !== "problema"; }); },', 'pendientes: function () { return todas(); },');
m('unit', 'cola: reintentar no borra el mensaje', PO, 'v.estado = "pendiente"; v.mensaje = "";', 'v.estado = "pendiente";');
m('unit', 'cola: quitar borra todas las ventas', PO, 'escribir(todas().filter(function (v) { return v.clave !== clave; }));', 'escribir([]);');
m('unit', 'cola: un almacenamiento roto revienta', PO, 'return crudo ? JSON.parse(crudo) : porDefecto;\n    } catch (e) { return porDefecto; }', 'return crudo ? JSON.parse(crudo) : porDefecto;\n    } catch (e) { throw e; }');
m('unit', 'envio: no se manda la marca de venta sin internet', PO, '    c.offline = { vendidoEn: venta.vendidoEn, refLocal: venta.refLocal };\n', '');
m('unit', 'envio: no van de la mas vieja a la mas nueva', PO, '.sort(function (a, b) { return String(a.vendidoEn).localeCompare(String(b.vendidoEn)); });', ';');
m('unit', 'envio: sin sesion se envia igual', PO, 'if (!token) { resumen.detenida = "sin_sesion"; break; }', '');
m('unit', 'envio: sin red marca la venta como problema y sigue', PO, 'catch (e) { resumen.detenida = "sin_red"; break; }', 'catch (e) { ctx.cola.marcar(v.clave, { estado: "problema", mensaje: "x" }); continue; }');
m('unit', 'envio: un 200 sin ok:true se da por registrado', PO, 'if (resp.status === 200 && datos && datos.ok) {', 'if (resp.status === 200) {');
m('unit', 'envio: un 401 marca la venta como problema', PO, 'if (resp.status === 401) { resumen.detenida = "sin_sesion"; break; }', '');
m('unit', 'envio: un 429 o 408 marca la venta como problema', PO, 'if (resp.status === 429 || resp.status === 408 || resp.status === 202 || (resp.status >= 200 && resp.status < 400)) {', 'if (false) {');
m('unit', 'envio: un 2xx/3xx sin ok marca la venta como problema', PO, '|| resp.status === 202 || (resp.status >= 200 && resp.status < 400)) {', '|| resp.status === 202) {');
m('unit', 'envio: un 5xx marca la venta como problema', PO, 'if (resp.status >= 500) {', 'if (false) {');
m('unit', 'envio: un 5xx repetido frena para siempre a las demas', PO, 'if (fallos >= 5) {', 'if (false) {');
m('unit', 'envio: a la quinta falla 5xx no se sigue con la siguiente', PO, 'resumen.problemas++;\n            continue;', 'resumen.problemas++;\n            break;');
m('unit', 'envio: una respuesta que no es JSON de la app se toma como rechazo', PO, 'if ((!datos || typeof datos !== "object") && !(resp.status === 401)) { resumen.detenida = "servidor"; break; }', '');
m('unit', 'envio: las ventas de otro usuario se mandan con la sesion de quien esta', PO, 'return typeof ctx.puedeEnviar !== "function" || ctx.puedeEnviar(v);', 'return true;');
m('unit', 'envio: no se espacian los envios', PO, 'if (ctx.pausaMs && i < ventas.length - 1)', 'if (false)');
m('unit', 'envio: un rechazo (409) frena todas las demas', PO, 'resumen.problemas++;\n      }', 'resumen.problemas++; break;\n      }');
m('unit', 'envio: un rechazo no deja el motivo', PO, 'ctx.cola.marcar(v.clave, { estado: "problema", codigo: resp.status, mensaje: ctx.mensajeDeError(resp.status, datos) });', 'ctx.cola.marcar(v.clave, { estado: "problema" });');
m('unit', 'envio: una venta se borra aunque el servidor la rechace', PO, 'ctx.cola.marcar(v.clave, { estado: "problema", codigo: resp.status, mensaje: ctx.mensajeDeError(resp.status, datos) });', 'ctx.cola.quitar(v.clave);');
m('unit', 'envio: dos envios a la vez', PO, 'if (sincronizando) { resumen.detenida = "ocupado"; resumen.restantes = ctx.cola.pendientes().length; return resumen; }', '');
m('unit', 'envio: nunca se libera el candado', PO, '    } finally {\n      sincronizando = false;\n    }', '    } finally {\n    }');
m('unit', 'envio: una pantalla que falla frena el envio', PO, 'try { ctx.alResultado(v, datos); } catch (e) { /* la pantalla no frena el envio */ }', 'ctx.alResultado(v, datos);');
m('unit', 'envio: no va con la sesion del usuario', PO, '"Authorization": "Bearer " + token', '"X-Nada": token');
m('unit', 'vigilar: intenta enviar aunque el navegador diga que no hay red', PO, ' && !(w.navigator && w.navigator.onLine === false)', '');
m('unit', 'vigilar: no reacciona al volver la red', PO, 'if (w.addEventListener) w.addEventListener("online", alVolver);', '');
m('unit', 'vigilar: detener no quita el reloj', PO, '      w.clearInterval(t);\n', '');

// ---- panel-mostrador.js: lo que se guarda (unit) ----
m('unit', 'pm: la venta guardada usa otra clave que el pedido', PM, '      clave: estado.clave, refLocal: refLocal,', '      clave: PM.nuevaClaveFalsa || String(Date.now()), refLocal: refLocal,');
m('unit', 'pm: la venta guardada manda precios calculados en lugar del cuerpo normal', PM, '      cuerpo: PM.armarCuerpo(estado),\n      resumen', '      cuerpo: Object.assign(PM.armarCuerpo(estado), { totalMostrado: 0, origen: "web" }),\n      resumen');
m('unit', 'pm: el ticket no lleva el numero provisional', PM, 'id: refLocal, numero: refLocal, origen: "mostrador"', 'id: refLocal, numero: null, origen: "mostrador"');
m('unit', 'pm: el ticket pierde la forma de pago', PM, 'pago_local: estado.pago, estado: "nuevo"', 'pago_local: null, estado: "nuevo"');
m('unit', 'pm: el ticket pierde las opciones (extras y sin)', PM, 'opciones: l.opciones.map(function (o) { return { id: o.id, tipo: o.tipo, nombre: o.nombre, precio: o.precio }; }) };', 'opciones: [] };');
m('unit', 'pm: el ticket usa la hora de ahora en lugar de la de la venta', PM, 'pagado_en: iso, creado_en: iso,', 'pagado_en: new Date().toISOString(), creado_en: iso,');
m('unit', 'pm: el resumen guarda otro total', PM, 'resumen: { total: PM.totalAMostrar(estado),', 'resumen: { total: 0,');
m('unit', 'pm: el menu guardado de un restaurante lo lee otro', PM, 'PM.claveMenu = function (rid) { return "panel-mostrador-menu-v1:" + rid; };', 'PM.claveMenu = function (rid) { return "panel-mostrador-menu-v1"; };');
m('unit', 'pm: se acepta cualquier cosa como menu guardado', PM, 'if (c && c.menu && Array.isArray(c.menu.productos) && Array.isArray(c.menu.categorias)) return c;', 'if (c) return c;');
m('unit', 'pm: un fallo al guardar el menu se da por bueno', PM, '      return true;\n    } catch (e) { return false; }\n  };\n  PM.leerMenuLocal', '      return true;\n    } catch (e) { return true; }\n  };\n  PM.leerMenuLocal');
m('unit', 'pm: la edad del menu no se dice en dias', PM, 'return "hace " + Math.round(h / 24) + " días";', 'return "hace " + h + " h";');

// ---- sw.js: la copia de respaldo (unit) ----
m('unit', 'sw: un error 5xx del servidor se entrega en vez de la copia', SW, 'red.then((resp) => (resp && resp.status >= 500 ? copia : resp), () => copia),', 'red.then((resp) => resp, () => copia),');
m('unit', 'sw: la red que no contesta deja el panel en blanco', SW, '      red.then((resp) => (resp && resp.status >= 500 ? copia : resp), () => copia),\n      respaldo\n    ]);', '      red.then((resp) => (resp && resp.status >= 500 ? copia : resp), () => copia)\n    ]);');
m('unit', 'sw: si la red falla no se entrega la copia', SW, 'red.then((resp) => (resp && resp.status >= 500 ? copia : resp), () => copia),', 'red.then((resp) => (resp && resp.status >= 500 ? copia : resp)),');
m('unit', 'sw: se guarda como copia una respuesta mala (404)', SW, 'if (resp && resp.ok && resp.type !== "opaqueredirect") cache.put', 'if (resp && resp.type !== "opaqueredirect") cache.put');
m('unit', 'sw: todas las paginas html tienen copia', SW, 'url.pathname === "/panel.html") {\n      evento.respondWith', 'url.pathname.endsWith(".html")) {\n      evento.respondWith');
m('unit', 'sw: la copia de panel.html se guarda con los parametros', SW, 'redPrimero(evento, req, new Request(url.origin + "/panel.html"))', 'redPrimero(evento, req, req)');
m('unit', 'sw: todo /api/ tiene copia', SW, 'return url.pathname === "/api/restaurante" || (url.pathname.endsWith(".js") && !url.pathname.startsWith("/api/"));', 'return url.pathname.startsWith("/api/") || url.pathname.endsWith(".js");');
m('unit', 'sw: las rutas /api/*.js tienen copia', SW, '(url.pathname.endsWith(".js") && !url.pathname.startsWith("/api/"))', '(url.pathname.endsWith(".js"))');
m('unit', 'sw: cualquier script del CDN tiene copia', SW, 'url.pathname.indexOf("/@supabase/supabase-js@") >= 0', 'true');
m('unit', 'sw: scripts de otros sitios tienen copia', SW, 'return url.hostname === "cdn.jsdelivr.net" &&', 'return true ||');
m('unit', 'sw: los datos de Supabase se guardan', SW, '  if (url.origin === self.location.origin) {\n    return url.pathname === "/api/restaurante"', '  if (url.hostname.endsWith("supabase.co")) return true;\n  if (url.origin === self.location.origin) {\n    return url.pathname === "/api/restaurante"');
m('unit', 'sw: se guarda lo que no es GET', SW, '  // 1) Todo lo que no sea GET: directo a la red\n  if (req.method !== "GET") return;', '');

// ---- ticket-comanda.js (unit en panel: escenario 21f) ----
m('panel', 'ticket: la marca de venta sin internet no sale', TIC, 'else if (op.sinInternet) marca = "VENTA SIN INTERNET";', '');

// ---- panel.html (navegador, escenario 21) ----
const E21 = { esc: 21 };
m('panel', 'panel: no se deja el menu guardado en segundo plano', PAN, '  window.PanelMostrador.precalentar({ rid: RID });\n  if(!temporizadorMenuGuardado){', '  if(!temporizadorMenuGuardado){', E21);
m('panel', 'panel: no se guarda el registro de acceso', PAN, '  guardarAccesoSinConexion(acceso);\n', '', E21);
m('panel', 'panel: el registro de acceso sirve para otro usuario', PAN, '  if(usuarioDeLaSesionGuardada() !== g.userId) return false;\n', '', E21);
m('panel', 'panel: abrir sin internet no habilita el mostrador (sin opciones de sin internet)', PAN, 'offline: window.PanelOffline && colaOffline() ? SIN_INTERNET_CTX : undefined', 'offline: undefined', E21);
m('panel', 'panel: la vuelta del internet no entra al panel de verdad', PAN, '        entrarAlPanel();\n      }\n    }catch(e){ /* sigue sin internet */ }', '      }\n    }catch(e){ /* sigue sin internet */ }', E21);
m('panel', 'panel: el aviso de sin internet no se enciende', PAN, '  if(!sinRed && !pend.length && !prob.length && !sinInternetModoCompleto){', '  if(true){', E21);
m('panel', 'panel: el aviso no se pone rojo con una venta rechazada', PAN, 'caja.classList.toggle("grave", prob.length > 0);', 'caja.classList.toggle("grave", false);', E21);
m('panel', 'panel: no se imprime con la marca de sin internet', PAN, 'await TicketComanda.imprimir(p, { sinInternet: true });', 'await TicketComanda.imprimir(p, {});', E21);
m('panel', 'panel: la venta guardada no se manda al volver el internet', PAN, '  pararVigilanciaSinInternet = PanelOffline.vigilar(cola, () => sincronizarVentasSinInternet("vigilancia"));', '  pararVigilanciaSinInternet = function(){};', E21);
m('panel', 'panel: la cola se manda sin sesion de usuario (sin token)', PAN, 'obtenerToken: tokenDeSesion,', 'obtenerToken: async () => "",', E21);
m('panel', 'panel: el descarte de una venta rechazada no pide confirmacion', PAN, 'if(window.confirm("Esta venta (" + v.refLocal + ", " + pesosCorto(r.total) + ") NO quedó registrada', 'if(true || window.confirm("Esta venta (" + v.refLocal + ", " + pesosCorto(r.total) + ") NO quedó registrada', E21);
m('panel', 'panel: cualquier rol envia las ventas guardadas', PAN, '  if(PR.rol !== "dueno" && PR.rol !== "cajero"){ pintarSinInternet(); return; }\n', '', { esc: 21, equivalente: 'con otro rol (cocina) la ventana de mostrador ni se ofrece y el servidor rechazaria con 403 marcando problema; no hay un escenario con ventas guardadas y un usuario de cocina en el mismo equipo (se cubre en la revision)' });
m('panel', 'panel: cualquier usuario manda las ventas guardadas por otro', PAN, 'puedeEnviar: (v) => !v.usuario || v.usuario === usuarioDeLaSesionGuardada(),', '', { equivalente: 'la prueba del escenario 21 usa un solo usuario; la regla esta probada a fondo en sin-internet.mjs (puedeEnviar) y el panel solo la pasa' });
m('panel', 'panel: la cocina tambien abre sin internet', PAN, 'g.rol === "cocina" || ', '', { equivalente: 'la cocina sin internet no tiene nada que hacer en modo sin conexion: solo evita un tablero vacio; sin esto, el panel de cocina abriria vacio en vez de seguir verificando' });
m('panel', 'panel: cerrar sesion sin internet no borra el registro', PAN, '  olvidarAccesoSinConexion();   // sin red signOut()', '  // sin red signOut()', { equivalente: 'sin escenario de cerrar sesion sin red; el registro tambien se borra en SIGNED_OUT (probado por la revision, no por Chrome)' });
m('panel', 'panel: abrir sin internet al primer fallo (sin reintentar)', PAN, 'if((navigator.onLine === false || fallosAcceso >= 2) && entrarSinConexion()) return;', 'if(entrarSinConexion()) return;', { esc: '4c', equivalente: 'solo cambia el momento (al primer fallo en vez del segundo); 4c lo detecta cuando ya hay registro guardado' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taq-mut-sininternet-'));
function copiarRaiz(destino) { for (const f of fs.readdirSync(REPO, { withFileTypes: true })) if (f.isFile()) fs.copyFileSync(path.join(REPO, f.name), path.join(destino, f.name)); }
function armar(mu) {
  const dir = fs.mkdtempSync(path.join(tmp, 'm-'));
  copiarRaiz(dir);
  if (mu.via === 'unit') {
    fs.mkdirSync(path.join(dir, 'pruebas', 'multirestaurante'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'pruebas', 'multirestaurante', 'sin-internet.mjs'), path.join(dir, 'pruebas', 'multirestaurante', 'sin-internet.mjs'));
  }
  const ruta = path.join(dir, mu.archivo);
  const crlf = /\r\n/.test(fs.readFileSync(ruta, 'utf8'));
  const t = fs.readFileSync(ruta, 'utf8').replace(/\r\n/g, '\n');
  const n = t.split(mu.buscar).length - 1;
  if (n !== 1) throw new Error(`mutacion mal definida: "${mu.buscar.slice(0, 80)}" aparece ${n} veces en ${mu.archivo}`);
  const nuevo = t.split(mu.buscar).join(mu.reemplazar);
  fs.writeFileSync(ruta, crlf ? nuevo.replace(/\n/g, '\r\n') : nuevo);
  return dir;
}
function lanzar(args, cwd, env) {
  return new Promise((ok) => {
    const h = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let salida = '';
    h.stdout.on('data', (d) => { salida += d; }); h.stderr.on('data', (d) => { salida += d; });
    const t = setTimeout(() => { try { h.kill(); } catch (e) { /* ya cerro */ } }, 900000);
    h.on('exit', (codigo) => { clearTimeout(t); ok({ codigo, salida }); });
  });
}
function correr(mu, dir, i) {
  const off = i % PARALELO, env = { ...process.env };
  if (mu.via === 'unit') return lanzar([path.join('pruebas', 'multirestaurante', 'sin-internet.mjs')], dir, env);
  const extra = { PANEL_RAIZ: dir, SOLO: '^' + (mu.esc || 21) + '\\.', PUERTO_WEB: String(8500 + off), PUERTO_CDP: String(9560 + off), PUERTO_FALSO: String(54580 + off) };
  return lanzar([path.join(REPO, 'pruebas', 'multirestaurante', 'panel.mjs')], REPO, { ...env, ...extra });
}

const resumen = { detectadas: 0, equivalentes: [], sobreviven: [], errores: [] };
const lista = M.filter((mu) => !filtro || mu.nombre.includes(filtro));
if (arg('validar')) {
  let malas = 0;
  for (const mu of lista) { try { fs.rmSync(armar(mu), { recursive: true, force: true }); } catch (e) { malas++; console.log(`  ERROR  [${mu.via}] ${mu.nombre}\n         ${e.message}`); } }
  console.log(`${lista.length - malas} bien definidas, ${malas} con error.`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(malas ? 1 : 0);
}
console.log(`Mutaciones: ${lista.length} (unit ${lista.filter((x) => x.via === 'unit').length}, panel ${lista.filter((x) => x.via === 'panel').length}). En paralelo: ${PARALELO}.`);
for (const via of ['unit']) {
  if (!lista.some((x) => x.via === via)) continue;
  const dir = armar({ via, archivo: PO, buscar: '"use strict";', reemplazar: '"use strict";' });
  const r = await correr({ via }, dir, 0);
  if (r.codigo !== 0) { console.log(r.salida.split('\n').filter((l) => /FALLA|ERROR/.test(l)).slice(0, 8).join('\n')); console.log(`La linea base (${via}) falla.`); process.exit(2); }
  console.log(`  linea base ${via} OK`);
}
console.log('');
let siguiente = 0;
async function trabajador(w) {
  while (true) {
    const i = siguiente++;
    if (i >= lista.length) return;
    const mu = lista[i];
    let dir;
    try { dir = armar(mu); } catch (e) { resumen.errores.push(`${mu.nombre}: ${e.message}`); console.log(`  ERROR       [${mu.via}] ${mu.nombre}\n              ${e.message}`); continue; }
    const r = await correr(mu, dir, w);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* en uso */ }
    const detectada = r.codigo !== 0;
    if (mu.equivalente) {
      if (detectada) { resumen.detectadas++; console.log(`  DETECTADA   [${mu.via}] ${mu.nombre}  (declarada equivalente, pero SI se detecta)`); }
      else { resumen.equivalentes.push(`[${mu.via}] ${mu.nombre} -> ${mu.equivalente}`); console.log(`  EQUIVALENTE [${mu.via}] ${mu.nombre}`); }
    } else if (detectada) { resumen.detectadas++; console.log(`  DETECTADA   [${mu.via}] ${mu.nombre}`); }
    else { resumen.sobreviven.push(`[${mu.via}] ${mu.nombre}`); console.log(`  SOBREVIVE   [${mu.via}] ${mu.nombre}`); }
  }
}
await Promise.all(Array.from({ length: PARALELO }, (_, w) => trabajador(w)));
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* en uso */ }
console.log('\n=============================================================');
console.log(`TOTAL: ${lista.length}   DETECTADAS: ${resumen.detectadas}   EQUIVALENTES: ${resumen.equivalentes.length}   SOBREVIVEN: ${resumen.sobreviven.length}   ERRORES: ${resumen.errores.length}`);
if (resumen.sobreviven.length) { console.log('\nSOBREVIVEN (falta una prueba):'); resumen.sobreviven.forEach((s) => console.log('  - ' + s)); }
if (resumen.equivalentes.length) { console.log('\nEQUIVALENTES:'); resumen.equivalentes.forEach((s) => console.log('  - ' + s)); }
if (resumen.errores.length) { console.log('\nERRORES DE DEFINICION:'); resumen.errores.forEach((s) => console.log('  - ' + s)); }
process.exitCode = resumen.sobreviven.length || resumen.errores.length ? 1 : 0;
