/* =============================================================
   PRUEBAS DEL SQL 23 (supabase/23-cerrar-huecos-superadmin.sql) Y DE SU REVERSA (supabase/23-revertir.sql)

     node pruebas/multirestaurante/sql23.mjs

   Postgres 16 real (PGlite) con los SQL 10 a 13, 15, 20, 21 y 22; roles reales (anon, authenticated, service_role) y RLS.

     A. El SQL 23 corre dos veces (idempotente), sus 10 comprobaciones dan OK, no cambia ningun dato; sin el SQL 22 se detiene;
        si una comprobacion final falla se revierte TODO; la reversa corre dos veces y devuelve las politicas del SQL 20; se puede volver a poner.
     B. H2: nadie con sesion borra un pedido COBRADO (ni dueno ni superadmin; tampoco uno cobrado y despues cancelado); lo no cobrado
        lo borran el dueno (con comandas) y el superadmin como antes; cajero, cocina, dueno de otro restaurante, miembros inactivos y
        el dueno sin el modulo comandas no borran nada; el servidor queda exento.
     C. H3: nadie con sesion escribe en miembros (insert, update, delete, ni siquiera el superadmin ni el dueno); el servidor si;
        leer sigue igual (cada quien ve sus filas, el superadmin todas).
     D. Lo demas sigue igual: el superadmin sigue viendo y cambiando estados, el dueno y el cajero siguen leyendo y cancelando.
     E. La reversa devuelve el comportamiento del SQL 20 (el superadmin vuelve a borrar un cobrado y a escribir en miembros).
============================================================= */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { sql, intentar } from './sim.mjs';
import { baseConSql15 } from './sql16.mjs';

const SQL20 = () => sql('20-blindar-comandas.sql');
const SQL21 = () => sql('21-pedidos-mostrador.sql');
const SQL22 = () => sql('22-cancelar-mostrador-solo-dueno.sql');
const SQL23 = () => (process.env.SQL23_ARCHIVO ? fs.readFileSync(process.env.SQL23_ARCHIVO, 'utf8') : sql('23-cerrar-huecos-superadmin.sql'));
const REV23 = () => sql('23-revertir.sql');

const resultados = [];
const prueba = (nombre, ok, info = '') => resultados.push({ nombre, ok: !!ok, info: ok ? '' : String(info).slice(0, 700) });
const todosOK = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((x) => x.estado === 'OK');
const malas = (rows) => (rows || []).filter((x) => x.estado !== 'OK').map((x) => x.verificacion + (x.detalle ? ' [' + x.detalle + ']' : '')).join(' | ');
async function correr(db, archivo) {
  try { const r = await db.exec(archivo); return { rows: r[r.length - 1].rows, error: null }; }
  catch (e) { await db.exec('rollback').catch(() => {}); return { rows: null, error: e.message }; }
}
const politicas = async (db, tabla) => (await db.query(
  `select policyname, cmd from pg_policies where schemaname = 'public' and tablename = $1 order by policyname`, [tabla])).rows.map((x) => x.policyname + ':' + x.cmd).join(',');
const huellaDatos = async (db) => JSON.stringify((await db.query(
  `select (select count(*)::int from public.pedidos) np,
          (select coalesce(md5(string_agg(to_jsonb(t)::text, '|' order by t.id)), '') from public.pedidos t) hp,
          (select count(*)::int from public.miembros) nm,
          (select coalesce(md5(string_agg(to_jsonb(m)::text, '|' order by m.user_id, m.restaurante_id)), '') from public.miembros m) hm`)).rows[0]);

async function main() {
  const t0 = Date.now();
  const db = await baseConSql15();
  for (const [n, s] of [[20, SQL20()], [21, SQL21()], [22, SQL22()]]) {
    const r = await correr(db, s);
    if (!todosOK(r.rows)) throw new Error('el SQL ' + n + ' no se pudo aplicar para preparar la prueba: ' + (r.error || malas(r.rows)));
  }
  const politicasAntes = { pedidos: await politicas(db, 'pedidos'), miembros: await politicas(db, 'miembros') };

  // ================= A. aplicar, repetir, revertir =================
  const datosAntes = await huellaDatos(db);
  const a1 = await correr(db, SQL23());
  const a2 = await correr(db, SQL23());
  prueba('A1 el SQL 23 corre dos veces seguidas y sus 11 comprobaciones dan OK', todosOK(a1.rows) && todosOK(a2.rows) && a1.rows.length === 11 && a2.rows.length === 11, a1.error || a2.error || malas(a1.rows) || malas(a2.rows));
  prueba('A2 el SQL 23 no cambia ni un dato (pedidos ni miembros)', (await huellaDatos(db)) === datosAntes);
  prueba('A3 tras el SQL 23 miembros solo conserva la lectura y pedidos sigue con select, update y delete',
    (await politicas(db, 'miembros')) === 'mr_miembros_select:SELECT' && (await politicas(db, 'pedidos')) === 'mr_pedidos_delete:DELETE,mr_pedidos_select:SELECT,mr_pedidos_update:UPDATE', await politicas(db, 'miembros'));

  const r1 = await correr(db, REV23());
  const r2 = await correr(db, REV23());
  prueba('A4 la reversa corre dos veces y sus 6 comprobaciones dan OK', todosOK(r1.rows) && todosOK(r2.rows) && r1.rows.length === 6, r1.error || r2.error || malas(r1.rows) || malas(r2.rows));
  prueba('A5 tras la reversa las politicas quedan EXACTAMENTE como antes del 23 (mismos nombres y comandos)',
    (await politicas(db, 'pedidos')) === politicasAntes.pedidos && (await politicas(db, 'miembros')) === politicasAntes.miembros, JSON.stringify([await politicas(db, 'pedidos'), await politicas(db, 'miembros')]));
  prueba('A5b la reversa tampoco cambia datos', (await huellaDatos(db)) === datosAntes);
  const a3 = await correr(db, SQL23());
  prueba('A6 el SQL 23 se puede volver a poner despues de revertir', todosOK(a3.rows), a3.error || malas(a3.rows));

  {   // sin el SQL 22 se detiene con un mensaje claro y no cambia nada
    const sin22 = await baseConSql15();
    await correr(sin22, SQL20()); await correr(sin22, SQL21());
    const antes = await politicas(sin22, 'miembros');
    const e = await correr(sin22, SQL23());
    prueba('A7 sin el SQL 22 el SQL 23 se detiene con "MR paso 0" y no toca las politicas', /MR paso 0/.test(e.error || '') && (await politicas(sin22, 'miembros')) === antes, e.error);
  }
  {   // atomicidad: si fallan las comprobaciones finales (queda una politica de insert en pedidos), TODO se revierte
    const d2 = await baseConSql15(); await correr(d2, SQL20()); await correr(d2, SQL21()); await correr(d2, SQL22());
    await d2.exec(`create policy extra_prueba on public.pedidos for insert to authenticated with check (true)`);
    const antes = { p: await politicas(d2, 'pedidos'), m: await politicas(d2, 'miembros') };
    const e = await correr(d2, SQL23());
    prueba('A8 si una comprobacion final falla el SQL 23 se revierte entero: "SE REVIRTIO" y las politicas siguen como estaban',
      /SE REVIRTIO/.test(e.error || '') && (await politicas(d2, 'pedidos')) === antes.p && (await politicas(d2, 'miembros')) === antes.m, e.error);
  }

  // ================= datos de la prueba =================
  const ids = { sa: 'f5000000-0000-4000-8000-0000000000f1', dA: 'f5000000-0000-4000-8000-0000000000d1', cA: 'f5000000-0000-4000-8000-0000000000c1',
    kA: 'f5000000-0000-4000-8000-0000000000c2', dB: 'f5000000-0000-4000-8000-0000000000d2', cInact: 'f5000000-0000-4000-8000-0000000000c3',
    dInact: 'f5000000-0000-4000-8000-0000000000d3', dC: 'f5000000-0000-4000-8000-0000000000d4', nuevo: 'f5000000-0000-4000-8000-0000000000a1' };
  const RA = '88888888-8888-4888-8888-8888888888c1', RB = '88888888-8888-4888-8888-8888888888c2', RC = '88888888-8888-4888-8888-8888888888c3';
  for (const id of Object.values(ids)) await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict do nothing`, [id, id.slice(-4) + '@t23.test']);
  const todos = '{"pasarela":true,"seguimiento":true,"comandas":true,"impresion":true}';
  const sinComandas = '{"pasarela":true,"seguimiento":true,"comandas":false,"impresion":false}';
  await db.query(`insert into public.restaurantes (id, slug, nombre, estado, zona_horaria, modulos) values
    ($1, 's23-a', 'A', 'activo', 'America/Bogota', '${todos}'), ($2, 's23-b', 'B', 'activo', 'America/Bogota', '${todos}'),
    ($3, 's23-c', 'C', 'activo', 'America/Bogota', '${sinComandas}')`, [RA, RB, RC]);
  await db.exec(`
    insert into public.superadmins (user_id) values ('${ids.sa}');
    insert into public.miembros (user_id, restaurante_id, rol, activo) values
      ('${ids.dA}', '${RA}', 'dueno', true), ('${ids.cA}', '${RA}', 'cajero', true), ('${ids.kA}', '${RA}', 'cocina', true), ('${ids.dB}', '${RB}', 'dueno', true),
      ('${ids.cInact}', '${RA}', 'cajero', false), ('${ids.dInact}', '${RA}', 'dueno', false), ('${ids.dC}', '${RC}', 'dueno', true);`);
  const como = (quien, q, p = []) => (quien === 'srv' ? intentar(db, null, q, p, { rol: 'service_role' }) : intentar(db, ids[quien], q, p, { rol: 'authenticated' }));
  const cols = `(restaurante_id, referencia, estado, cliente_nombre, cliente_telefono, tipo_pedido, items, subtotal, costo_domicilio, total, estado_pago, pagado_en)`;
  const pedido = (rid, ref, estado, pago) => `insert into public.pedidos ${cols} values ('${rid}', '${ref}', '${estado}', 'x', '3000000000', 'llevar', '[]', 1000, 0, 1000, '${pago}', ${pago === 'aprobado' ? 'now()' : 'null'})`;
  const existe = async (ref) => (await db.query(`select count(*)::int n from public.pedidos where referencia = $1`, [ref])).rows[0].n === 1;
  const borrar = (quien, ref) => como(quien, `delete from public.pedidos where referencia = '${ref}'`);
  // "no borra": rechazo con error o 0 filas (la RLS de delete oculta la fila)
  const noBorro = (r) => (!r.ok) || (r.ok && r.n === 0);
  const crear = async (...qs) => { for (const q of qs) await db.exec(q); };

  // ================= B. H2: borrar pedidos =================
  {
    await crear(pedido(RA, 'S23-p1', 'nuevo', 'aprobado'), pedido(RA, 'S23-p2', 'cancelado', 'aprobado'), pedido(RA, 'S23-p3', 'entregado', 'aprobado'),
      pedido(RA, 'S23-p4', 'listo', 'aprobado'), pedido(RA, 'S23-p5', 'en_preparacion', 'aprobado'));
    const malos = [];
    for (const quien of ['sa', 'dA', 'cA', 'kA', 'dB', 'cInact', 'dInact']) {
      const r = await borrar(quien, 'S23-p1');
      if (!noBorro(r) || !(await existe('S23-p1'))) malos.push(quien);
    }
    prueba('B1 NADIE con sesion borra un pedido cobrado: ni el superadmin ni el dueno ni los demas roles', malos.length === 0, malos.join(', '));
    const rsa = await borrar('sa', 'S23-p2');
    prueba('B2 el superadmin tampoco borra un pedido cobrado que despues se cancelo (el pago sigue aprobado)', noBorro(rsa) && (await existe('S23-p2')), JSON.stringify(rsa));
    const rd = await borrar('dA', 'S23-p3');
    prueba('B3 el dueno tampoco borra un pedido entregado y cobrado', noBorro(rd) && (await existe('S23-p3')), JSON.stringify(rd));
    const sv = await borrar('srv', 'S23-p4');
    prueba('B4 el servidor (llave de servicio) si puede borrar un cobrado (borrar-restaurante-prueba, reembolsos)', sv.ok && sv.n === 1 && !(await existe('S23-p4')), JSON.stringify(sv));

    await crear(pedido(RA, 'S23-n1', 'pendiente_pago', 'rechazado'), pedido(RA, 'S23-n2', 'pendiente_pago', 'rechazado'), pedido(RA, 'S23-n3', 'pendiente_pago', 'error'),
      pedido(RA, 'S23-n4', 'pendiente_pago', 'anulado'), pedido(RB, 'S23-nB', 'pendiente_pago', 'rechazado'), pedido(RC, 'S23-nC', 'pendiente_pago', 'rechazado'),
      pedido(RA, 'S23-pend', 'pendiente_pago', 'pendiente'));
    const malosNo = [];
    for (const quien of ['cA', 'kA', 'dB', 'cInact', 'dInact']) {
      const r = await borrar(quien, 'S23-n1');
      if (!noBorro(r) || !(await existe('S23-n1'))) malosNo.push(quien);
    }
    prueba('B5 el cajero, la cocina, el dueno de otro restaurante y los miembros inactivos NO borran ni un pedido con pago rechazado', malosNo.length === 0, malosNo.join(', '));
    const d = await borrar('dA', 'S23-n1');
    prueba('B6 el dueno SI borra un pedido de su restaurante con pago rechazado', d.ok && d.n === 1 && !(await existe('S23-n1')), JSON.stringify(d));
    const s = await borrar('sa', 'S23-n2');
    prueba('B7 el superadmin con sesion YA NO borra pedidos (ni siquiera uno rechazado): lo hace el servidor', noBorro(s) && (await existe('S23-n2')), JSON.stringify(s));
    const pdd = await borrar('dA', 'S23-pend'); const pds = await borrar('sa', 'S23-pend');
    prueba('B7b nadie borra un pedido con el pago EN CURSO (pendiente): el webhook de Wompi no encontraria el pedido ya cobrado', noBorro(pdd) && noBorro(pds) && (await existe('S23-pend')), JSON.stringify([pdd, pds]));
    const d3 = await borrar('dA', 'S23-n3'); const d4 = await borrar('dA', 'S23-n4');
    prueba('B7c el dueno tambien borra los de pago con error y anulados', d3.ok && d3.n === 1 && d4.ok && d4.n === 1 && !(await existe('S23-n3')) && !(await existe('S23-n4')), JSON.stringify([d3, d4]));
    const dc = await borrar('dC', 'S23-nC');
    prueba('B8 el dueno de un restaurante SIN el modulo comandas no borra (como con el SQL 20)', noBorro(dc) && (await existe('S23-nC')), JSON.stringify(dc));
    const dcruz = await borrar('dA', 'S23-nB');
    prueba('B9 el dueno de A no borra un pedido sin cobrar de B', noBorro(dcruz) && (await existe('S23-nB')), JSON.stringify(dcruz));
    const sin = await como('dA', `delete from public.pedidos`);
    const quedan = (await db.query(`select referencia from public.pedidos where referencia like 'S23-%' order by referencia`)).rows.map((x) => x.referencia);
    prueba('B10 un DELETE sin WHERE del dueno solo se lleva lo suyo con pago rechazado: cobrados, pendientes y los de otro restaurante siguen',
      sin.ok && ['S23-p1', 'S23-p2', 'S23-p3', 'S23-p5', 'S23-nB', 'S23-nC', 'S23-pend'].every((r) => quedan.includes(r)) && !quedan.includes('S23-n2'), JSON.stringify([sin, quedan]));
    const ssin = await como('sa', `delete from public.pedidos`);
    const quedan2 = (await db.query(`select referencia from public.pedidos where referencia like 'S23-%' order by referencia`)).rows.map((x) => x.referencia);
    prueba('B11 un DELETE sin WHERE del superadmin no se lleva NADA (ni cobrados ni rechazados ni pendientes)',
      ssin.ok && ssin.n === 0 && ['S23-p1', 'S23-p2', 'S23-p3', 'S23-p5', 'S23-nB', 'S23-nC', 'S23-pend'].every((r) => quedan2.includes(r)), JSON.stringify([ssin, quedan2]));
  }

  // ================= C. H3: escribir en miembros =================
  {
    const m0 = await huellaDatos(db);
    const intentos = [];
    for (const quien of ['sa', 'dA', 'cA', 'dB']) {
      const ins = await como(quien, `insert into public.miembros (user_id, restaurante_id, rol, activo) values ('${ids.nuevo}', '${RA}', 'dueno', true)`);
      const upd = await como(quien, `update public.miembros set rol = 'dueno', activo = true where user_id = '${ids.cA}'`);
      const del = await como(quien, `delete from public.miembros where user_id = '${ids.kA}'`);
      for (const [nom, r] of [['insert', ins], ['update', upd], ['delete', del]]) if (!noBorro(r)) intentos.push(quien + ':' + nom);
    }
    prueba('C1 el superadmin, el dueno, el cajero y el dueno de otro restaurante NO insertan, cambian ni borran en miembros', intentos.length === 0 && (await huellaDatos(db)) === m0, intentos.join(', '));
    const insSa = await como('sa', `insert into public.miembros (user_id, restaurante_id, rol, activo) values ('${ids.nuevo}', '${RA}', 'dueno', true)`);
    prueba('C2 el superadmin que intenta hacerse dueno recibe el rechazo de la RLS (42501)', !insSa.ok && insSa.code === '42501', JSON.stringify(insSa));
    const sv = await como('srv', `insert into public.miembros (user_id, restaurante_id, rol, activo) values ('${ids.nuevo}', '${RA}', 'cajero', true)`);
    const sv2 = await como('srv', `update public.miembros set activo = false where user_id = '${ids.nuevo}'`);
    const sv3 = await como('srv', `delete from public.miembros where user_id = '${ids.nuevo}'`);
    prueba('C3 el servidor (llave de servicio) si da de alta, cambia y da de baja miembros', sv.ok && sv2.ok && sv2.n === 1 && sv3.ok && sv3.n === 1, JSON.stringify([sv, sv2, sv3]));
    const total = (await db.query(`select count(*)::int n from public.miembros`)).rows[0].n;
    const lsa = await como('sa', `select user_id from public.miembros`);
    const ld = await como('dA', `select user_id from public.miembros`);
    prueba('C3b authenticated ya no tiene permiso de escritura sobre miembros (aunque alguien agregara una politica por error)',
      !(await db.query(`select has_table_privilege('authenticated','public.miembros','insert') or has_table_privilege('authenticated','public.miembros','update') or has_table_privilege('authenticated','public.miembros','delete') as t`)).rows[0].t);
    prueba('C4 leer sigue igual: el superadmin ve todas las membresias; el dueno solo las suyas', lsa.ok && lsa.rows.length === total && ld.ok && ld.rows.length === 1 && ld.rows[0].user_id === ids.dA, JSON.stringify([lsa.rows?.length, ld.rows?.length]));
  }

  // ================= D. lo demas sigue igual =================
  {
    await crear(pedido(RA, 'S23-d1', 'nuevo', 'aprobado'));
    const sa = await como('sa', `select count(*)::int n from public.pedidos where referencia = 'S23-d1'`);
    prueba('D1 el superadmin sigue VIENDO pedidos (solo cambio borrar)', sa.ok && sa.rows[0].n === 1, JSON.stringify(sa));
    const c = await como('cA', `update public.pedidos set estado = 'en_preparacion' where referencia = 'S23-d1'`);
    const k = await como('kA', `update public.pedidos set estado = 'listo' where referencia = 'S23-d1'`);
    const d = await como('dA', `update public.pedidos set estado = 'cancelado' where referencia = 'S23-d1'`);
    prueba('D2 el cajero, la cocina y el dueno siguen cambiando el estado de un pedido cobrado', c.ok && c.n === 1 && k.ok && k.n === 1 && d.ok && d.n === 1, JSON.stringify([c, k, d]));
    const sel = await como('dA', `select count(*)::int n from public.pedidos where restaurante_id = '${RA}'`);
    prueba('D3 el dueno sigue leyendo los pedidos de su restaurante', sel.ok && sel.rows[0].n >= 1, JSON.stringify(sel));
    const rest = await como('sa', `update public.restaurantes set nombre = 'A2' where id = '${RA}'`);
    prueba('D4 el superadmin sigue pudiendo editar restaurantes con sesion (fuera del alcance del 23)', rest.ok && rest.n === 1, JSON.stringify(rest));
  }

  // ================= E. la reversa devuelve el comportamiento del SQL 20 =================
  {
    const rr = await correr(db, REV23());
    await crear(pedido(RA, 'S23-e1', 'nuevo', 'aprobado'));
    const b = await borrar('sa', 'S23-e1');
    const i = await como('sa', `insert into public.miembros (user_id, restaurante_id, rol, activo) values ('${ids.nuevo}', '${RA}', 'dueno', true)`);
    prueba('E1 tras la reversa el superadmin vuelve a borrar un cobrado y a escribir en miembros (comportamiento del SQL 20)',
      todosOK(rr.rows) && b.ok && b.n === 1 && !(await existe('S23-e1')) && i.ok, rr.error || malas(rr.rows) || JSON.stringify([b, i]));
    await como('srv', `delete from public.miembros where user_id = '${ids.nuevo}'`);
    await crear(pedido(RA, 'S23-e2', 'nuevo', 'aprobado'));
    const rp = await correr(db, SQL23());
    const b2 = await borrar('sa', 'S23-e2');
    prueba('E2 volver a poner el 23 con datos existentes funciona y vuelve a cerrar el hueco', todosOK(rp.rows) && noBorro(b2) && (await existe('S23-e2')), rp.error || malas(rp.rows) || JSON.stringify(b2));
  }

  for (const r of resultados) console.log(`  ${r.ok ? 'PASA ' : 'FALLA'}  ${r.nombre}${r.ok ? '' : '\n          -> ' + r.info}`);
  const fallas = resultados.filter((r) => !r.ok).length;
  console.log(`\n${resultados.length - fallas} PASAN, ${fallas} FALLAN. (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  process.exitCode = fallas ? 1 : 0;
  setTimeout(() => process.exit(), 1500).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
