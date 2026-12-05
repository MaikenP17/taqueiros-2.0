/* =============================================================
   REVISION POR MUTACION DE LA PANTALLA DE MOSTRADOR (panel-mostrador.js, panel.html, ticket-comanda.js; docs seccion 27)

     node pruebas/multirestaurante/mutaciones-mostrador-ui.mjs
     node pruebas/multirestaurante/mutaciones-mostrador-ui.mjs --solo=clave       (las que contengan ese texto)
     node pruebas/multirestaurante/mutaciones-mostrador-ui.mjs --paralelo=3       (mutantes a la vez; por defecto 3)

   Rompe A PROPOSITO, una por una, lo que decide PRECIOS, CLAVE, PERMISOS, ESCAPADO y MENSAJES de lo nuevo en una COPIA en una
   carpeta temporal (el repositorio no se toca) y exige que las pruebas lo detecten:
     unit  -> node --test panel-mostrador.test.js y ticket-comanda.test.js (funciones puras)
     panel -> panel.mjs, escenario 18 (el navegador: menu, cuenta, registro, tarjeta, doble clic, permisos)
   DETECTADA: la prueba termina con error. SOBREVIVE: todo pasa (falta una prueba). EQUIVALENTE: otra capa cubre lo mismo.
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
const PM = 'panel-mostrador.js', PAN = 'panel.html', TIC = 'ticket-comanda.js', HIS = 'historial.html';

const M = [];
const m = (via, nombre, archivo, buscar, reemplazar, extra) => M.push({ via, nombre, archivo, buscar, reemplazar, ...(extra || {}) });

// ---- panel-mostrador.js: funciones puras (unit) ----
m('unit', 'pm: los extras no suman a la cuenta', PM, 'if (o && o.tipo === "extra") extra +=', 'if (false) extra +=');
m('unit', 'pm: lo que se quita tambien suma', PM, 'if (o && o.tipo === "extra") extra +=', 'if (o) extra +=');
m('unit', 'pm: la clave de linea depende del orden de las opciones', PM, '(idsOpciones || []).slice().sort().join(",")', '(idsOpciones || []).slice().join(",")');
m('unit', 'pm: la clave de linea ignora las opciones', PM, '(idsOpciones || []).slice().sort().join(",")', '""');
m('unit', 'pm: el total ignora la cantidad', PM, 's + l.cantidad * l.unitario', 's + l.unitario');
m('unit', 'pm: el cuerpo se manda como pedido web', PM, 'origen: "mostrador",\n      clave: estado.clave,', 'origen: "web",\n      clave: estado.clave,');
m('unit', 'pm: el cuerpo manda el precio calculado en pantalla (no el base)', PM, 'precio: l.precioBase };', 'precio: l.unitario };');
m('unit', 'pm: el cuerpo manda los nombres de las opciones en vez de sus ids', PM, 'item.opciones = l.opciones.map(function (o) { return o.id; });', 'item.opciones = l.opciones.map(function (o) { return o.nombre; });');
m('unit', 'pm: el cuerpo no manda la clave', PM, 'origen: "mostrador",\n      clave: estado.clave,', 'origen: "mostrador",');
m('unit', 'pm: el cuerpo no manda el total que vio el cajero', PM, 'totalMostrado: PM.totalAMostrar(estado),', '');
m('unit', 'pm: el total mostrado ignora el total real avisado por el servidor', PM, 'return estado.totalReal != null ? Number(estado.totalReal) : PM.totalCarrito(estado.lineas);', 'return PM.totalCarrito(estado.lineas);');
m('unit', 'pm: el aviso de total cambiado no dice el total', PM, 'if (c.totalReal != null) return "El total cambió: ahora son " + PM.formatoCOP(c.totalReal)', 'if (c.totalReal != null) return "El total cambió: ahora son otro valor" + PM.formatoCOP(0)');
m('unit', 'pm: el cuerpo no manda la forma de pago', PM, 'pago: estado.pago,', '');
m('unit', 'pm: el cuerpo manda el tipo equivocado', PM, 'tipoPedido: estado.tipo,', 'tipoPedido: "domicilio",');
m('unit', 'pm: formatoCOP deja pasar NaN', PM, '(Number(n) || 0).toLocaleString', 'Number(n).toLocaleString');
m('unit', 'pm: el 401 no pide entrar de nuevo', PM, 'return "Tu sesión venció. Entra de nuevo al panel.";', 'return "Error.";');
m('unit', 'pm: el 403 por modulo apagado se dice como permiso', PM, 'if (c.motivo === "modulo_no_contratado") return', 'if (false) return');
m('unit', 'pm: el 409 por agotado no dice cual', PM, 'return "Se agotó: " + c.agotados.map(function (a) { return a.nombre || a.id; }).join(", ")', 'return "Se agotó un producto"');
m('unit', 'pm: las formas de pago ya no coinciden con el servidor', PM, '{ id: "datafono", etiqueta: "💳 Datáfono" }', '{ id: "tarjeta", etiqueta: "💳 Tarjeta" }');
// ---- ticket-comanda.js (unit) ----
m('unit', 'ticket: la franja de mostrador dice WEB', TIC, 'duro((origen === "mostrador" ? "MOSTRADOR" : "WEB") + " · PAGADO")', 'duro("WEB · PAGADO")');
m('unit', 'ticket: el pie de mostrador dice PEDIDO WEB', TIC, 'origen === "mostrador" ? "PEDIDO MOSTRADOR" : "PEDIDO WEB"', '"PEDIDO WEB"');
m('unit', 'ticket: el metodo de pago de mostrador sale de Wompi', TIC, 'p.origen === "mostrador" ? (PAGOS_LOCALES[p.pago_local] || "En el local") : nombreMetodoPago(p.wompi_metodo_pago)', 'nombreMetodoPago(p.wompi_metodo_pago)');
m('unit', 'ticket: un pago local raro se imprime tal cual', TIC, '(PAGOS_LOCALES[p.pago_local] || "En el local")', '(PAGOS_LOCALES[p.pago_local] || p.pago_local)');
m('unit', 'ticket: TODO pedido se marca como mostrador', TIC, 'franja: franja(tipo, p.origen),', 'franja: franja(tipo, "mostrador"),');
// ---- panel.html (navegador) ----
m('panel', 'panel: la cocina tambien ve "Pedido en mostrador"', PAN, 'soloRol:"dueno cajero",\n    titulo:"Digitar', 'soloRol:"dueno cajero cocina",\n    titulo:"Digitar');
m('panel', 'panel: todos ven "Pedido en mostrador" (sin restriccion de rol)', PAN, 'texto:"Pedido en mostrador", soloRol:"dueno cajero",', 'texto:"Pedido en mostrador",');
m('panel', 'panel: la tarjeta no distingue mostrador (dice PAGADO)', PAN, "(p.origen === \"mostrador\"\n        ? 'MOSTRADOR · '", "(false\n        ? 'MOSTRADOR · '");
m('panel', 'panel: la tarjeta de mostrador muestra la forma de pago sin escapar', PAN, 'escapar(String(PAGOS_LOCALES[p.pago_local] || "En el local").toUpperCase())', 'String(PAGOS_LOCALES[p.pago_local] || p.pago_local).toUpperCase()', { equivalente: 'pago_local solo puede valer efectivo, transferencia o datafono (CHECK de la base y lista cerrada del servidor): no hay texto libre que escapar' });
m('panel', 'panel: el enlace del telefono sale aunque no haya telefono', PAN, "(p.cliente_telefono\n      ? '<a class=\"pedido-tel\"", "(true\n      ? '<a class=\"pedido-tel\"");
m('panel', 'panel: la ventana se abre con el restaurante equivocado', PAN, 'abrir({ db, rid: RID, avisar, alRegistrar: cargarPedidos })', 'abrir({ db, rid: "00000000-0000-4000-8000-000000000001", avisar, alRegistrar: cargarPedidos })', { equivalente: 'el panel no manda rid al servidor: el restaurante lo decide el host; rid solo es una exigencia de abrir()' });
m('panel', 'panel: al registrar no se recarga el tablero', PAN, 'avisar, alRegistrar: cargarPedidos })', 'avisar })');
m('panel', 'historial: el pedido de mostrador sale como pago de Wompi', HIS, 'dato("Pago", p.origen === "mostrador"', 'dato("Pago", false');
m('panel', 'historial: la forma de pago local sale sin traducir', HIS, 'escapar(PAGOS_LOCALES[p.pago_local] || "en el local")', 'escapar(p.pago_local)');
m('panel', 'historial: el telefono vacio igual pinta un enlace', HIS, 'dato("Teléfono", p.cliente_telefono ? ', 'dato("Teléfono", true ? ');
// ---- panel-mostrador.js (navegador) ----
m('panel', 'pm: Registrar no se apaga sin forma de pago', PM, 'var listo = estado.lineas.length > 0 && !!estado.pago && !enviando;', 'var listo = estado.lineas.length > 0 && !enviando;');
m('panel', 'pm: Registrar no se apaga sin productos', PM, 'var listo = estado.lineas.length > 0 && !!estado.pago && !enviando;', 'var listo = !!estado.pago && !enviando;');
m('panel', 'pm: el doble clic no se frena en el navegador', PM, 'if (enviando || botonEnviar.disabled) return;', 'if (botonEnviar.disabled) return;', { equivalente: 'el servidor es idempotente por clave: el segundo envio devuelve el mismo pedido' });
m('panel', 'pm: el nombre de las lineas se pinta con innerHTML', PM, 'if (texto != null) e.textContent = texto;', 'if (texto != null) e.innerHTML = texto;');
m('panel', 'pm: no se manda la sesion (Authorization)', PM, '"Authorization": "Bearer " + token', '"X-Nada": "x"');
m('panel', 'pm: un 409 no recarga el menu', PM, 'forzados[c.id] = Number(c.precioNuevo); });\n          cargarMenu();', 'forzados[c.id] = Number(c.precioNuevo); });');
m('panel', 'pm: cambiar el pedido no renueva la clave', PM, 'if (ambiguo) return; estado.clave = nuevaClave(); estado.totalReal = null; }', 'if (ambiguo) return; estado.totalReal = null; }');
m('panel', 'pm: los productos agotados se pueden agregar', PM, 'b.disabled = !libre;', 'b.disabled = false;');
m('panel', 'pm: se ven las categorias apagadas', PM, 'if (c.activa === false || inactivas.has(c.id)) return;', '');
m('panel', 'pm: Escape no cierra la ventana', PM, 'if (ev.key === "Escape" && !enviando) cerrar();', '');
m('panel', 'pm: sin sesion igual intenta enviar', PM, 'if (!token) { errorEl.textContent = PM.mensajeDeError(401); return; }', '');
m('panel', 'pm: los extras no se cobran en pantalla (precio unitario sin extras)', PM, 'unitario: PM.precioUnitario(producto, opciones), cantidad: 1', 'unitario: Number(producto.precio), cantidad: 1');
m('panel', 'pm: tras una respuesta perdida el pedido no se congela (los campos siguen activos)', PM, 'e.disabled = si; });', 'e.disabled = false; });');
m('panel', 'pm: una red caida no congela el pedido', PM, 'bloquear(true);\n      } finally {', '} finally {');
m('panel', 'pm: un error 500 no congela el pedido', PM, 'if (resp.status >= 500) {', 'if (false) {');
m('panel', 'pm: el boton no dice Reintentar tras una respuesta perdida', PM, '(ambiguo ? "Reintentar (no se duplica)" : (estado.pago', '(false ? "x" : (estado.pago');
m('panel', 'pm: tras un 409 por total la pantalla sigue mostrando el total viejo', PM, 'if (datos && datos.totalReal != null) estado.totalReal = Number(datos.totalReal);', '');
m('panel', 'pm: no se manda el total que vio el cajero (siempre el real)', PM, 'totalMostrado: PM.totalAMostrar(estado),', '');
m('panel', 'pm: editar el pedido no borra el total real avisado', PM, 'estado.clave = nuevaClave(); estado.totalReal = null; }', 'estado.clave = nuevaClave(); }', { equivalente: 'solo se nota si despues del aviso el cajero edita el pedido; el servidor vuelve a comparar y avisaria otra vez' });
m('panel', 'pm: los precios nuevos del servidor no se aplican al menu (B4)', PM, '(menu.productos || []).forEach(function (p) { if (forzados[p.id] != null) p.precio = forzados[p.id]; });', '');
m('panel', 'pm: un 409 por precio no apunta el precio nuevo', PM, 'forzados[c.id] = Number(c.precioNuevo); });', '});');
m('panel', 'pm: sumar cantidad pasa de 50', PM, 'if (existente.cantidad < 50) existente.cantidad++;', 'existente.cantidad++;', { equivalente: 'el servidor rechaza cantidades de mas de 50 por linea (validarItems)' });

// ---- M1 (SQL 22): solo el dueno cancela o reabre una venta de mostrador cobrada (escenario 19 de panel.mjs) ----
const E19 = { esc: 19 };
m('panel', 'm1: todos ven el boton de cancelar en una venta de mostrador', PAN, 'const puedeCancelar = p.origen !== "mostrador" || PR.rol === "dueno";', 'const puedeCancelar = true;', E19);
m('panel', 'm1: el cajero tambien ve el boton de cancelar en una venta de mostrador', PAN, 'p.origen !== "mostrador" || PR.rol === "dueno";', 'p.origen !== "mostrador" || PR.rol === "dueno" || PR.rol === "cajero";', E19);
m('panel', 'm1: regla invertida (solo se limita lo que NO es mostrador)', PAN, 'p.origen !== "mostrador" || PR.rol === "dueno";', 'p.origen === "mostrador" || PR.rol === "dueno";', E19);
m('panel', 'm1: el cajero ve Reabrir en una venta de mostrador cancelada', PAN, 'if(ant && (puedeCancelar || p.estado !== "cancelado")) acciones.push(', 'if(ant) acciones.push(', E19);
m('panel', 'm1: la pantalla no frena al cajero que fuerza el boton', PAN, 'if(esMostrador && PR.rol !== "dueno" && (nuevoEstado === "cancelado" || pedidoMover.estado === "cancelado")){', 'if(false){', { esc: 19, equivalente: 'la base rechaza igual (42501) y el aviso es el mismo: la prueba 19d cubre el mismo resultado visible' });
m('panel', 'm1: el rechazo de la base se muestra como error generico', PAN, 'avisar(error.code === "42501" && /Solo el due/.test(error.message || "")', 'avisar(false', E19);
m('panel', 'm1: el aviso al cancelar una venta de mostrador es el de un pedido de la web', PAN, 'confirm(esMostrador\n      ?', 'confirm(false\n      ?', E19);
m('panel', 'm1: el aviso no dice como se cobro en el local', PAN, '(PAGOS_LOCALES[pedidoMover.pago_local] || "en el local").toLowerCase()', '"en el local"', E19);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taq-mut-mos-'));
function copiarRaiz(destino) { for (const f of fs.readdirSync(REPO, { withFileTypes: true })) if (f.isFile()) fs.copyFileSync(path.join(REPO, f.name), path.join(destino, f.name)); }
function copiarCarpeta(origen, destino) {
  fs.mkdirSync(destino, { recursive: true });
  for (const f of fs.readdirSync(origen, { withFileTypes: true })) {
    if (f.isDirectory()) copiarCarpeta(path.join(origen, f.name), path.join(destino, f.name));
    else fs.copyFileSync(path.join(origen, f.name), path.join(destino, f.name));
  }
}
function armar(mu) {
  const dir = fs.mkdtempSync(path.join(tmp, 'm-'));
  copiarRaiz(dir);
  if (mu.via === 'unit') {
    copiarCarpeta(path.join(REPO, 'api'), path.join(dir, 'api'));
    fs.mkdirSync(path.join(dir, 'pruebas'), { recursive: true });
    for (const t of ['panel-mostrador.test.js', 'ticket-comanda.test.js']) fs.copyFileSync(path.join(REPO, 'pruebas', t), path.join(dir, 'pruebas', t));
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
  if (mu.via === 'unit') return lanzar(['--test', 'pruebas/panel-mostrador.test.js', 'pruebas/ticket-comanda.test.js'], dir, env);
  const extra = { PANEL_RAIZ: dir, SOLO: mu.esc === 'todos' ? '^(18|19)\\.' : '^' + (mu.esc || 18) + '\\.', PUERTO_WEB: String(8400 + off), PUERTO_CDP: String(9460 + off), PUERTO_FALSO: String(54480 + off) };
  return lanzar([path.join(REPO, 'pruebas', 'multirestaurante', 'panel.mjs')], REPO, { ...env, ...extra });
}

const resumen = { detectadas: 0, equivalentes: [], sobreviven: [], errores: [] };
const lista = M.filter((mu) => !filtro || mu.nombre.includes(filtro));
if (arg('validar')) {
  let malas = 0;
  for (const mu of lista) { try { fs.rmSync(armar(mu), { recursive: true, force: true }); } catch (e) { malas++; console.log(`  ERROR  [${mu.via}] ${mu.nombre}\n         ${e.message}`); } }
  console.log(`${lista.length - malas} bien definidas, ${malas} con error.`);
  process.exit(malas ? 1 : 0);
}
console.log(`Mutaciones: ${lista.length} (unit ${lista.filter((x) => x.via === 'unit').length}, panel ${lista.filter((x) => x.via === 'panel').length}). En paralelo: ${PARALELO}.`);
for (const via of ['unit', 'panel']) {
  if (!lista.some((x) => x.via === via)) continue;
  const dir = armar({ via, archivo: PM, buscar: '"use strict";', reemplazar: '"use strict";' });
  const r = await correr({ via, esc: 'todos' }, dir, 0);
  if (r.codigo !== 0) { console.log(r.salida.split('\n').filter((l) => /FALLA|ERROR|not ok|✖/.test(l)).slice(0, 8).join('\n')); console.log(`La linea base (${via}) falla.`); process.exit(2); }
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
