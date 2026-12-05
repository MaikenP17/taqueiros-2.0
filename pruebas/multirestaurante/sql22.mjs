/* =============================================================
   PRUEBAS DEL SQL 22 (supabase/22-cancelar-mostrador-solo-dueno.sql) Y DE SU REVERSA (supabase/22-revertir.sql)

     node pruebas/multirestaurante/sql22.mjs

   Postgres 16 real (PGlite) con los SQL 10 a 13, 15, 20 y 21; roles reales (anon, authenticated, service_role) y RLS.

     A. El SQL 22 corre dos veces (idempotente), sus 11 comprobaciones dan OK, no cambia ninguna fila ni la funcion del SQL 21; sin el SQL 21
        se detiene; la reversa quita solo su trigger, corre dos veces, conserva las columnas; el 22 se puede volver a poner.
     B. Solo el dueno cancela una venta de mostrador y solo el dueno la reabre: cajero, cocina, superadmin que no es dueno, dueno
        de OTRO restaurante y miembro inactivo reciben 42501; el servidor queda exento.
     C. Los pedidos de la web NO cambian: cocina, cajero, dueno y superadmin los cancelan como con el SQL 21 (se compara con el 21 solo).
     D. El rastro: cancelado_por y cancelado_en los llena el trigger (quien y cuando), nadie con sesion los escribe a mano,
        no se falsifican en la misma sentencia que cancela, y reabrir conserva el rastro.
     E. Lo del SQL 21 sigue igual: lista permitida de columnas, pedido sin pagar intocable, cambios de estado normales, impresion.
     F. Volver a correr el SQL 21 (o su reversa) despues del 22 NO deshace la regla; la reversa del 22 devuelve el comportamiento del 21 sin perder las columnas.
============================================================= */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { sql, intentar } from './sim.mjs';
import { baseConSql15 } from './sql16.mjs';

const SQL20 = () => sql('20-blindar-comandas.sql');
const SQL21 = () => sql('21-pedidos-mostrador.sql');
const SQL22 = () => (process.env.SQL22_ARCHIVO ? fs.readFileSync(process.env.SQL22_ARCHIVO, 'utf8') : sql('22-cancelar-mostrador-solo-dueno.sql'));
const REV22 = () => sql('22-revertir.sql');
const REV21 = () => sql('21-revertir.sql');

const resultados = [];
const prueba = (nombre, ok, info = '') => resultados.push({ nombre, ok: !!ok, info: ok ? '' : String(info).slice(0, 700) });
const todosOK = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((x) => x.estado === 'OK');
const malas = (rows) => (rows || []).filter((x) => x.estado !== 'OK').map((x) => x.verificacion + (x.detalle ? ' [' + x.detalle + ']' : '')).join(' | ');
async function correr(db, archivo) {
  try { const r = await db.exec(archivo); return { rows: r[r.length - 1].rows, error: null }; }
  catch (e) { await db.exec('rollback').catch(() => {}); return { rows: null, error: e.message }; }
}
const funcion = async (db) => (await db.query(`select md5(prosrc) h from pg_proc where oid = to_regprocedure('public.limitar_columnas_pedido()')`)).rows[0].h;
const reglaExiste = async (db) => (await db.query(`select to_regprocedure('public.regla_cancelacion_pedido()') is not null f, exists (select 1 from pg_trigger where tgrelid = 'public.pedidos'::regclass and tgname = 'pedidos_regla_cancelacion') t`)).rows[0];
const huellaDatos = async (db) => JSON.stringify((await db.query(
  `select count(*)::int n, coalesce(md5(string_agg((to_jsonb(t) - 'cancelado_por' - 'cancelado_en')::text, '|' order by t.id)), '') h from public.pedidos t`)).rows[0]);
const tieneColumnas = async (db) => (await db.query(`select count(*)::int c from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name in ('cancelado_por', 'cancelado_en')`)).rows[0].c;

async function main() {
  const t0 = Date.now();
  const db = await baseConSql15();
  for (const [n, s] of [[20, SQL20()], [21, SQL21()]]) {
    const r = await correr(db, s);
    if (!todosOK(r.rows)) throw new Error('el SQL ' + n + ' no se pudo aplicar para preparar la prueba: ' + (r.error || malas(r.rows)));
  }

  // ================= A. aplicar, repetir, revertir =================
  const fun21 = await funcion(db);
  const datosAntes = await huellaDatos(db);
  const a1 = await correr(db, SQL22());
  const a2 = await correr(db, SQL22());
  prueba('A1 el SQL 22 corre dos veces seguidas y sus 11 comprobaciones dan OK', todosOK(a1.rows) && todosOK(a2.rows) && a1.rows.length === 11 && a2.rows.length === 11, a1.error || a2.error || malas(a1.rows) || malas(a2.rows));
  prueba('A2 el SQL 22 no cambia ni una fila de pedidos (solo agrega las dos columnas nuevas)', (await huellaDatos(db)) === datosAntes && (await tieneColumnas(db)) === 2);
  prueba('A3 el SQL 22 NO toca la funcion limitar_columnas_pedido del SQL 21 (queda byte a byte igual) y crea la suya', (await funcion(db)) === fun21 && (await reglaExiste(db)).f && (await reglaExiste(db)).t);

  const r1 = await correr(db, REV22());
  const r2 = await correr(db, REV22());
  prueba('A4 la reversa corre dos veces y sus comprobaciones dan OK', todosOK(r1.rows) && todosOK(r2.rows), r1.error || r2.error || malas(r1.rows) || malas(r2.rows));
  prueba('A5 tras la reversa la funcion y el trigger de la regla ya no existen, la funcion del SQL 21 sigue igual y las columnas siguen', !(await reglaExiste(db)).f && !(await reglaExiste(db)).t && (await funcion(db)) === fun21 && (await tieneColumnas(db)) === 2);
  const a3 = await correr(db, SQL22());
  prueba('A6 el SQL 22 se puede volver a poner despues de revertir', todosOK(a3.rows) && (await reglaExiste(db)).f && (await reglaExiste(db)).t, a3.error || malas(a3.rows));

  {   // sin el SQL 21 se detiene con un mensaje claro y no cambia nada
    const sin21 = await baseConSql15();
    await correr(sin21, SQL20());
    const e = await correr(sin21, SQL22());
    prueba('A7 sin el SQL 21 el SQL 22 se detiene con "MR paso 0" y no crea nada', /MR paso 0/.test(e.error || '') && (await tieneColumnas(sin21)) === 0, e.error);
  }
  {   // atomicidad: si fallan las comprobaciones finales (queda una politica de insert), TODO se revierte
    const d2 = await baseConSql15(); await correr(d2, SQL20()); await correr(d2, SQL21());
    await d2.exec(`create policy extra_prueba on public.pedidos for insert to authenticated with check (true)`);
    const e = await correr(d2, SQL22());
    prueba('A8 si una comprobacion final falla el SQL 22 se revierte entero: "SE REVIRTIO", sin columnas, sin funcion ni trigger',
      /SE REVIRTIO/.test(e.error || '') && (await tieneColumnas(d2)) === 0 && !(await reglaExiste(d2)).f && !(await reglaExiste(d2)).t, e.error);
  }

  // ================= datos de la prueba =================
  const ids = { sa: 'f4000000-0000-4000-8000-0000000000f1', dA: 'f4000000-0000-4000-8000-0000000000d1', cA: 'f4000000-0000-4000-8000-0000000000c1', kA: 'f4000000-0000-4000-8000-0000000000c2',
    dB: 'f4000000-0000-4000-8000-0000000000d2', cInact: 'f4000000-0000-4000-8000-0000000000c3', dInact: 'f4000000-0000-4000-8000-0000000000d3', saDueno: 'f4000000-0000-4000-8000-0000000000f2' };
  const RA = '77777777-7777-4777-8777-7777777777c1', RB = '77777777-7777-4777-8777-7777777777c2';
  for (const id of Object.values(ids)) await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict do nothing`, [id, id.slice(-4) + '@t.test']);
  const todos = '{"pasarela":true,"seguimiento":true,"comandas":true,"impresion":true}';
  await db.query(`insert into public.restaurantes (id, slug, nombre, estado, zona_horaria, modulos) values
    ($1, 's22-a', 'A', 'activo', 'America/Bogota', '${todos}'), ($2, 's22-b', 'B', 'activo', 'America/Bogota', '${todos}')`, [RA, RB]);
  await db.exec(`
    insert into public.superadmins (user_id) values ('${ids.sa}'), ('${ids.saDueno}');
    insert into public.miembros (user_id, restaurante_id, rol, activo) values
      ('${ids.dA}', '${RA}', 'dueno', true), ('${ids.cA}', '${RA}', 'cajero', true), ('${ids.kA}', '${RA}', 'cocina', true), ('${ids.dB}', '${RB}', 'dueno', true),
      ('${ids.cInact}', '${RA}', 'cajero', false), ('${ids.dInact}', '${RA}', 'dueno', false), ('${ids.saDueno}', '${RA}', 'dueno', true);`);
  const como = (quien, q, p = []) => {
    if (quien === 'srv') return intentar(db, null, q, p, { rol: 'service_role' });
    return intentar(db, ids[quien], q, p, { rol: 'authenticated' });
  };
  const cols = `(restaurante_id, referencia, estado, cliente_nombre, cliente_telefono, tipo_pedido, items, subtotal, costo_domicilio, total, estado_pago, pagado_en)`;
  const web = (rid, ref, estado = 'nuevo') => `insert into public.pedidos ${cols} values ('${rid}', '${ref}', '${estado}', 'x', '3000000000', 'llevar', '[]', 1000, 0, 1000, 'aprobado', now())`;
  const mostr = (rid, ref, estado = 'nuevo') => `insert into public.pedidos ${cols.replace('pagado_en)', 'pagado_en, origen, pago_local, creado_por)')}
    values ('${rid}', '${ref}', '${estado}', 'Mostrador', '', 'local', '[]', 1000, 0, 1000, 'aprobado', now(), 'mostrador', 'efectivo', '${ids.cA}')`;
  const fila = async (ref) => (await db.query(`select * from public.pedidos where referencia = $1`, [ref])).rows[0];
  const crear = async (...qs) => { for (const q of qs) await db.exec(q); };
  const cancelar = (quien, ref) => como(quien, `update public.pedidos set estado = 'cancelado' where referencia = '${ref}'`);
  const reabrir = (quien, ref) => como(quien, `update public.pedidos set estado = 'nuevo' where referencia = '${ref}'`);
  const rechazado = (r) => !r.ok && r.code === '42501';

  // ================= B. solo el dueno cancela / reabre una venta de mostrador =================
  {
    await crear(mostr(RA, 'S22-m1'), mostr(RA, 'S22-m2'), mostr(RA, 'S22-m3'), mostr(RA, 'S22-m4'), mostr(RB, 'S22-mB'));
    const malos = [];
    for (const quien of ['cA', 'kA', 'sa', 'dB', 'cInact', 'dInact']) {
      const r = await cancelar(quien, 'S22-m1');
      if (!(rechazado(r) || (r.ok && r.n === 0))) malos.push(quien + ':' + (r.ok ? 'ok' : r.code));
    }
    prueba('B1 el cajero, la cocina, un superadmin que no es dueno, el dueno de otro restaurante y los miembros inactivos NO cancelan una venta de mostrador',
      malos.length === 0 && (await fila('S22-m1')).estado === 'nuevo', malos.join(', '));
    const kmsg = await cancelar('kA', 'S22-m1');
    prueba('B1b la cocina recibe el aviso de la regla ("Solo el dueno...") al cancelar una venta de mostrador', rechazado(kmsg) && /Solo el dueno puede cancelar/.test(kmsg.error || ''), JSON.stringify(kmsg));
    const msg = await cancelar('cA', 'S22-m1');
    prueba('B2 el rechazo del cajero es 42501 y dice en espanol que solo el dueno cancela', rechazado(msg) && /Solo el dueno puede cancelar/.test(msg.error || ''), JSON.stringify(msg));

    const d = await cancelar('dA', 'S22-m1');
    prueba('B3 el dueno SI cancela una venta de mostrador', d.ok && d.n === 1 && (await fila('S22-m1')).estado === 'cancelado', JSON.stringify(d));
    const s = await cancelar('saDueno', 'S22-m2');
    prueba('B4 un superadmin que ADEMAS es dueno de ese restaurante si puede (la regla es el rol en ese restaurante)', s.ok && s.n === 1 && (await fila('S22-m2')).estado === 'cancelado', JSON.stringify(s));
    const sv = await cancelar('srv', 'S22-m3');
    prueba('B5 el servidor (llave de servicio) queda exento', sv.ok && sv.n === 1 && (await fila('S22-m3')).estado === 'cancelado', JSON.stringify(sv));

    const reab = [];
    for (const quien of ['cA', 'kA', 'sa', 'dB']) {
      const r = await reabrir(quien, 'S22-m1');
      if (!(rechazado(r) || (r.ok && r.n === 0))) reab.push(quien + ':' + (r.ok ? 'ok' : r.code));
    }
    prueba('B6 reabrir una venta de mostrador cancelada tambien es solo del dueno (42501 para los demas)', reab.length === 0 && (await fila('S22-m1')).estado === 'cancelado', reab.join(', '));
    const rd = await reabrir('dA', 'S22-m1');
    prueba('B7 el dueno si la reabre', rd.ok && rd.n === 1 && (await fila('S22-m1')).estado === 'nuevo', JSON.stringify(rd));

    // los demas cambios de estado de un pedido de mostrador siguen abiertos a los 3 roles
    const estados = {};
    for (const [quien, a] of [['kA', 'en_preparacion'], ['cA', 'listo'], ['dA', 'entregado'], ['cA', 'listo'], ['kA', 'en_preparacion']]) estados[quien + a] = await como(quien, `update public.pedidos set estado = '${a}' where referencia = 'S22-m4'`);
    prueba('B8 cocina, cajero y dueno SI siguen cambiando el estado (preparacion, listo, entregado, y volver atras) de una venta de mostrador',
      Object.values(estados).every((r) => r.ok && r.n === 1) && (await fila('S22-m4')).estado === 'en_preparacion', JSON.stringify(estados));
    const entregCancel = await cancelar('cA', 'S22-m4');
    await como('dA', `update public.pedidos set estado = 'entregado' where referencia = 'S22-m4'`);
    const entregCancel2 = await cancelar('cA', 'S22-m4');
    prueba('B9 pasar una venta de mostrador "entregada" a cancelada (saltandose el panel) tambien es solo del dueno', rechazado(entregCancel) && rechazado(entregCancel2) && (await fila('S22-m4')).estado === 'entregado', JSON.stringify([entregCancel, entregCancel2]));
    const ajeno = await cancelar('dA', 'S22-mB');
    prueba('B10 el dueno de A no cancela la venta de mostrador del restaurante B (no la ve)', (!ajeno.ok || ajeno.n === 0) && (await fila('S22-mB')).estado === 'nuevo', JSON.stringify(ajeno));
  }

  // ================= C. los pedidos de la web no cambian =================
  {
    await crear(web(RA, 'S22-w1'), web(RA, 'S22-w2'), web(RA, 'S22-w3'), web(RA, 'S22-w4'));
    const o = {};
    for (const [quien, ref] of [['cA', 'S22-w1'], ['kA', 'S22-w2'], ['dA', 'S22-w3'], ['sa', 'S22-w4']]) o[quien] = await cancelar(quien, ref);
    prueba('C1 cajero, COCINA, dueno y superadmin cancelan un pedido de la WEB como con el SQL 21 (la regla es solo de mostrador; el rastro no hace rechazar a la cocina)',
      Object.values(o).every((r) => r.ok && r.n === 1), JSON.stringify(o));
    const reK = await reabrir('kA', 'S22-w2');
    prueba('C1b y la cocina reabre un pedido web cancelado como siempre', reK.ok && reK.n === 1, JSON.stringify(reK));
    const re = await reabrir('cA', 'S22-w1');
    prueba('C2 y el cajero reabre un pedido web cancelado como siempre', re.ok && re.n === 1 && (await fila('S22-w1')).estado === 'nuevo', JSON.stringify(re));
  }

  // ================= D. el rastro: cancelado_por y cancelado_en =================
  {
    const m1 = await fila('S22-m1'), m2 = await fila('S22-m2'), m3 = await fila('S22-m3'), w2 = await fila('S22-w2'), w1 = await fila('S22-w1');
    prueba('D1 al cancelar, el trigger guarda QUIEN (cancelado_por) y CUANDO (cancelado_en)', m2.cancelado_por === ids.saDueno && m2.cancelado_en instanceof Date && Date.now() - m2.cancelado_en.getTime() < 120000, JSON.stringify(m2.cancelado_por) + ' ' + m2.cancelado_en);
    prueba('D2 tambien en los pedidos de la web (la cocina cancelo S22-w2, el cajero S22-w1)', w2.cancelado_por === ids.kA && !!w2.cancelado_en && w1.cancelado_por === ids.cA, JSON.stringify(w2.cancelado_por));
    prueba('D3 si cancela el servidor no se inventa un usuario: cancelado_por queda vacio', m3.cancelado_por === null && m3.cancelado_en === null, JSON.stringify([m3.cancelado_por, m3.cancelado_en]));
    prueba('D4 reabrir conserva el rastro de la cancelacion anterior (S22-m1 la cancelo el dueno)', m1.estado === 'nuevo' && m1.cancelado_por === ids.dA && !!m1.cancelado_en, JSON.stringify(m1.cancelado_por));

    const reab = await reabrir('dA', 'S22-m2');
    const m2b = await fila('S22-m2');
    prueba('D4b si OTRA persona reabre la venta, el rastro sigue diciendo quien la cancelo (la cancelo saDueno, la reabre el dueno)', reab.ok && m2b.estado === 'nuevo' && m2b.cancelado_por === ids.saDueno && !!m2b.cancelado_en, JSON.stringify(m2b.cancelado_por));

    // nadie escribe el rastro a mano, ni siquiera en la misma sentencia que cancela
    await crear(mostr(RA, 'S22-r1'));
    const falsos = {};
    for (const quien of ['dA', 'cA', 'kA', 'sa']) {
      falsos[quien + '_solo'] = await como(quien, `update public.pedidos set cancelado_por = '${ids.dB}' where referencia = 'S22-r1'`);
      falsos[quien + '_fecha'] = await como(quien, `update public.pedidos set cancelado_en = now() where referencia = 'S22-r1'`);
    }
    prueba('D5 con sesion nadie (ni el dueno) escribe cancelado_por ni cancelado_en a mano (42501)', Object.values(falsos).every(rechazado) && (await fila('S22-r1')).cancelado_por === null, JSON.stringify(falsos));
    const mezcla = await como('dA', `update public.pedidos set estado = 'cancelado', cancelado_por = '${ids.kA}', cancelado_en = '2000-01-01' where referencia = 'S22-r1'`);
    prueba('D6 el dueno tampoco puede cancelar y poner de paso a otra persona o una fecha falsa (42501); el pedido no cambia', rechazado(mezcla) && (await fila('S22-r1')).estado === 'nuevo' && (await fila('S22-r1')).cancelado_por === null, JSON.stringify(mezcla));
    const limpio = await como('dA', `update public.pedidos set estado = 'cancelado' where referencia = 'S22-r1'`);
    const rr = await fila('S22-r1');
    prueba('D7 la cancelacion limpia del dueno guarda su propio id y la hora del servidor', limpio.ok && rr.cancelado_por === ids.dA && rr.cancelado_en && Date.now() - rr.cancelado_en.getTime() < 120000, JSON.stringify(rr.cancelado_por));
    const dos = await como('dA', `update public.pedidos set estado = 'cancelado' where referencia = 'S22-r1'`);
    prueba('D8 cancelar otra vez un pedido ya cancelado no cambia el rastro', dos.ok && !!rr.cancelado_en && (await fila('S22-r1')).cancelado_en?.getTime() === rr.cancelado_en.getTime());
    await como('dA', `update public.pedidos set estado = 'nuevo' where referencia = 'S22-r1'`);
    const cancelDeNuevo = await como('saDueno', `update public.pedidos set estado = 'cancelado' where referencia = 'S22-r1'`);
    const rr2 = await fila('S22-r1');
    prueba('D9 una segunda cancelacion (tras reabrir) sobrescribe el rastro con quien la hizo ahora (otra persona)', cancelDeNuevo.ok && rr2.cancelado_por === ids.saDueno && !!rr2.cancelado_en && rr2.cancelado_en.getTime() >= rr.cancelado_en.getTime(), JSON.stringify(rr2.cancelado_por));
  }

  // ================= E. lo del SQL 21 sigue igual =================
  {
    await crear(mostr(RA, 'S22-e1'),
      web(RA, 'S22-i1', 'pendiente_pago').replace("'aprobado'", "'pendiente'"),
      web(RA, 'S22-i2', 'pendiente_pago'),                                             // pago aprobado pero estado pendiente_pago
      web(RA, 'S22-i3').replace("'aprobado'", "'pendiente'"));                         // estado nuevo pero sin pagar
    const malos = [];
    for (const [col, val] of [['cliente_nombre', `'Otro'`], ['total', '1'], ['pago_local', `'datafono'`], ['origen', `'web'`], ['creado_por', `'${ids.dB}'`], ['estado_pago', `'pendiente'`]]) {
      for (const quien of ['dA', 'cA', 'kA']) {
        const r = await como(quien, `update public.pedidos set ${col} = ${val} where referencia = 'S22-e1'`);
        if (!rechazado(r)) malos.push(quien + ':' + col + ':' + (r.ok ? 'ok' : r.code));
      }
    }
    prueba('E1 la lista permitida de columnas del SQL 21 sigue rechazando los cambios de datos (42501)', malos.length === 0, malos.join(', '));
    const imp = [];
    for (const ref of ['S22-i1', 'S22-i2', 'S22-i3']) for (const quien of ['dA', 'cA', 'kA', 'sa']) {
      const r = await como(quien, `update public.pedidos set estado = 'cancelado' where referencia = '${ref}'`);
      if (!rechazado(r) || !/no esta pagado/.test(r.error || '')) imp.push(quien + ':' + ref);
    }
    prueba('E2 un pedido sin pagar sigue intocable con sesion, incluso para el dueno (42501 "no esta pagado")', imp.length === 0, imp.join(','));
    const [{ id }] = (await db.query(`select id from public.pedidos where referencia = 'S22-e1'`)).rows;
    const a = await como('kA', `select public.reclamar_impresion(${id}) r`);
    const b = await como('cA', `select public.registrar_reimpresion(${id}) r`);
    prueba('E3 la impresion y la reimpresion siguen funcionando para cocina y cajero', a.ok && a.rows[0].r === true && b.ok && b.rows[0].r === 1, JSON.stringify([a, b]));
    const sv = await como('srv', `update public.pedidos set cliente_nombre = 'Servidor', alerta_enviada = true where referencia = 'S22-e1'`);
    prueba('E4 el servidor sigue pudiendo cambiar cualquier columna', sv.ok && sv.n === 1, JSON.stringify(sv));
  }

  // ================= F. el 21 (o su reversa) despues del 22 no deshace la regla; la reversa del 22 si =================
  {
    await crear(mostr(RA, 'S22-g1'));
    const otra = await correr(db, sql('21-pedidos-mostrador.sql'));
    const trasOtra = await cancelar('cA', 'S22-g1');
    prueba('F0a volver a correr el SQL 21 despues del 22 NO deshace la regla: el cajero sigue sin poder cancelar', todosOK(otra.rows) && rechazado(trasOtra) && (await fila('S22-g1')).estado === 'nuevo', otra.error || JSON.stringify(trasOtra));
    const rev21 = await correr(db, REV21());
    const trasRev = await cancelar('cA', 'S22-g1');
    const manual = await como('cA', `update public.pedidos set cancelado_por = '${ids.cA}', cancelado_en = now() where referencia = 'S22-g1'`);
    prueba('F0b ni siquiera la reversa del SQL 21 abre el hueco: el cajero sigue sin cancelar y sigue sin escribir el rastro a mano', todosOK(rev21.rows) && rechazado(trasRev) && rechazado(manual) && (await fila('S22-g1')).cancelado_por === null, rev21.error || JSON.stringify([trasRev, manual]));
    const dd = await cancelar('dA', 'S22-g1');
    prueba('F0c y el dueno cancela (tambien tras la reversa del 21) dejando su rastro', dd.ok && dd.n === 1 && (await fila('S22-g1')).cancelado_por === ids.dA);
    await correr(db, sql('21-pedidos-mostrador.sql'));       // se vuelve a poner el 21 para seguir
  }
  {
    await crear(mostr(RA, 'S22-f1'));
    const rr = await correr(db, REV22());
    const c = await cancelar('cA', 'S22-f1');
    prueba('F1 tras la reversa el cajero vuelve a poder cancelar una venta de mostrador (como con el SQL 21), sin rastro, y las columnas siguen',
      todosOK(rr.rows) && c.ok && c.n === 1 && (await fila('S22-f1')).cancelado_por === null && (await tieneColumnas(db)) === 2, JSON.stringify([rr.error, c]));
    const rp = await correr(db, SQL22());
    const c2 = await reabrir('cA', 'S22-f1');
    prueba('F2 volver a poner el 22 con datos existentes funciona y vuelve a bloquear al cajero', todosOK(rp.rows) && rechazado(c2), rp.error || malas(rp.rows) || JSON.stringify(c2));
  }

  for (const r of resultados) console.log(`  ${r.ok ? 'PASA ' : 'FALLA'}  ${r.nombre}${r.ok ? '' : '\n          -> ' + r.info}`);
  const fallas = resultados.filter((r) => !r.ok).length;
  console.log(`\n${resultados.length - fallas} PASAN, ${fallas} FALLAN. (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  process.exitCode = fallas ? 1 : 0;
  setTimeout(() => process.exit(), 1500).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
