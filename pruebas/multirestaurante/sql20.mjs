/* =============================================================
   PRUEBAS DEL SQL 20 (supabase/20-blindar-comandas.sql) Y DE SU REVERSA (supabase/20-revertir.sql)

     node pruebas/multirestaurante/sql20.mjs

   Postgres 16 real (PGlite) con los SQL 10 a 13 y 15; roles reales (anon, authenticated, service_role) y RLS.

     A. El SQL 20 corre dos veces (idempotente), sus 11 comprobaciones dan OK, no cambia ninguna fila; la reversa deja las 4 politicas de
        pedidos IDENTICAS a las del SQL 10 (misma condicion, byte a byte), tambien corre dos veces, y el 20 se puede volver a poner.
     B. Permisos de mis_restaurantes_con_modulo: anon no ejecuta; authenticated si; y un miembro solo recibe SUS restaurantes (no puede averiguar los modulos de otro).
     C. Con roles reales: con "comandas" encendida (o sin la clave escrita, o escrita como texto) todo sigue igual; con "comandas" en false
        el dueno, el cajero y la cocina de ese restaurante no ven, no insertan, no actualizan ni borran pedidos; el cambio rige en el acto
        (apagar y volver a encender); el superadmin y el servidor siguen pudiendo; el otro restaurante no se entera.
============================================================= */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, intentar } from './sim.mjs';
import { baseConSql15 } from './sql16.mjs';

const SQL20 = () => (process.env.SQL20_ARCHIVO ? fs.readFileSync(process.env.SQL20_ARCHIVO, 'utf8') : sql('20-blindar-comandas.sql'));
const REV20 = () => sql('20-revertir.sql');

const resultados = [];
const prueba = (nombre, ok, info = '') => resultados.push({ nombre, ok: !!ok, info: ok ? '' : String(info).slice(0, 700) });
const todosOK = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((x) => x.estado === 'OK');
const malas = (rows) => (rows || []).filter((x) => x.estado !== 'OK').map((x) => x.verificacion + (x.detalle ? ' [' + x.detalle + ']' : '')).join(' | ');
async function correr(db, archivo) {
  try { const r = await db.exec(archivo); return { rows: r[r.length - 1].rows, error: null }; }
  catch (e) { await db.exec('rollback').catch(() => {}); return { rows: null, error: e.message }; }
}
const politicas = async (db) => JSON.stringify((await db.query(
  `select policyname, cmd, roles::text, qual, with_check from pg_policies where schemaname = 'public' and tablename = 'pedidos' order by policyname`)).rows);
const huellaDatos = async (db) => JSON.stringify([
  (await db.query(`select count(*)::int n, coalesce(md5(string_agg(t::text, '|' order by t.id)), '') h from public.pedidos t`)).rows[0],
  (await db.query(`select count(*)::int n, coalesce(md5(string_agg(t::text, '|' order by t.id)), '') h from public.restaurantes t`)).rows[0]]);

async function main() {
  const t0 = Date.now();
  const db = await baseConSql15();

  // ================= A. aplicar, repetir, revertir =================
  const original = await politicas(db);
  const datosAntes = await huellaDatos(db);
  const a1 = await correr(db, SQL20());
  const a2 = await correr(db, SQL20());
  prueba('A1 el SQL 20 corre dos veces seguidas y sus 11 comprobaciones dan OK', todosOK(a1.rows) && todosOK(a2.rows) && a1.rows.length === 11 && a2.rows.length === 11, a1.error || a2.error || malas(a1.rows) || malas(a2.rows));
  prueba('A2 el SQL 20 no cambia ni una fila de pedidos ni de restaurantes', (await huellaDatos(db)) === datosAntes);
  const conModulo = await politicas(db);
  prueba('A3 las politicas de pedidos cambiaron (ahora mencionan mis_restaurantes_con_modulo)', conModulo !== original && JSON.parse(conModulo).every((p) => /mis_restaurantes_con_modulo/.test((p.qual || '') + (p.with_check || ''))), conModulo.slice(0, 300));

  const r1 = await correr(db, REV20());
  const r2 = await correr(db, REV20());
  prueba('A4 la reversa corre dos veces y sus comprobaciones dan OK', todosOK(r1.rows) && todosOK(r2.rows), r1.error || r2.error || malas(r1.rows) || malas(r2.rows));
  prueba('A5 tras la reversa las 4 politicas de pedidos son IDENTICAS a las del SQL 10 (misma condicion, mismo rol, mismo comando)', (await politicas(db)) === original, 'distintas');
  prueba('A6 tras la reversa mis_restaurantes_con_modulo ya no existe y los datos siguen igual', (await db.query(`select to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null t`)).rows[0].t && (await huellaDatos(db)) === datosAntes);
  const a3 = await correr(db, SQL20());
  prueba('A7 el SQL 20 se puede volver a poner despues de revertir', todosOK(a3.rows) && (await politicas(db)) === conModulo, a3.error || malas(a3.rows));

  // sin las politicas del SQL 10: el 20 se detiene con un mensaje claro
  {
    const vacia = await baseConSql15();
    await vacia.exec(`drop policy mr_pedidos_update on public.pedidos`);
    const e = await correr(vacia, SQL20());
    prueba('A8 si falta una politica del SQL 10 el SQL 20 se detiene con "MR paso 0" y no cambia nada', /MR paso 0/.test(e.error || '') && /mr_pedidos_update/.test(e.error || '')
      && !(await vacia.query(`select to_regprocedure('public.mis_restaurantes_con_modulo(text)') is not null t`)).rows[0].t);
  }

  // ================= datos de la prueba =================
  const ids = { sa: 'f2000000-0000-4000-8000-0000000000f1', dA: 'f2000000-0000-4000-8000-0000000000d1', cA: 'f2000000-0000-4000-8000-0000000000c1', kA: 'f2000000-0000-4000-8000-0000000000c2',
    dB: 'f2000000-0000-4000-8000-0000000000d2', cB: 'f2000000-0000-4000-8000-0000000000c3', kB: 'f2000000-0000-4000-8000-0000000000c4', dC: 'f2000000-0000-4000-8000-0000000000d3',
    dD: 'f2000000-0000-4000-8000-0000000000d4', sin: 'f2000000-0000-4000-8000-0000000000e1' };
  const RA = '66666666-6666-4666-8666-6666666666a1', RB = '66666666-6666-4666-8666-6666666666b1', RC = '66666666-6666-4666-8666-6666666666c1', RD = '66666666-6666-4666-8666-6666666666d1';
  for (const id of Object.values(ids)) await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict do nothing`, [id, id.slice(-4) + '@t.test']);
  const todos = '{"pasarela":true,"seguimiento":true,"comandas":true,"impresion":true}';
  await db.query(`insert into public.restaurantes (id, slug, nombre, estado, zona_horaria, modulos) values
    ($1, 's20-a', 'A con comandas', 'activo', 'America/Bogota', '${todos}'),
    ($2, 's20-b', 'B sin comandas', 'activo', 'America/Bogota', '{"pasarela":false,"seguimiento":false,"comandas":false,"impresion":false}'),
    ($3, 's20-c', 'C sin clave escrita', 'activo', 'America/Bogota', '{}'),
    ($4, 's20-d', 'D con texto', 'activo', 'America/Bogota', '{"comandas":"false"}')`, [RA, RB, RC, RD]);
  await db.exec(`
    insert into public.superadmins (user_id) values ('${ids.sa}');
    insert into public.miembros (user_id, restaurante_id, rol) values
      ('${ids.dA}', '${RA}', 'dueno'), ('${ids.cA}', '${RA}', 'cajero'), ('${ids.kA}', '${RA}', 'cocina'),
      ('${ids.dB}', '${RB}', 'dueno'), ('${ids.cB}', '${RB}', 'cajero'), ('${ids.kB}', '${RB}', 'cocina'),
      ('${ids.dC}', '${RC}', 'dueno'), ('${ids.dD}', '${RD}', 'dueno');`);
  const ped = (rid, ref, estado = 'nuevo', pago = 'aprobado') => `insert into public.pedidos (restaurante_id, referencia, estado, cliente_nombre, cliente_telefono, tipo_pedido, items, subtotal, costo_domicilio, total, estado_pago, pagado_en, alerta_enviada)
    values ('${rid}', '${ref}', '${estado}', 'x', '3000000000', 'llevar', '[]', 1000, 0, 1000, '${pago}', ${pago === 'aprobado' ? 'now()' : 'null'}, true)`;
  for (const [rid, k] of [[RA, 'a'], [RB, 'b'], [RC, 'c'], [RD, 'd']]) {
    await db.exec(ped(rid, `S20-${k}-1`) + ';' + ped(rid, `S20-${k}-2`, 'pendiente_pago', 'pendiente'));
  }
  const como = (quien, q, p = []) => {
    if (quien === 'anon') return intentar(db, null, q, p, { rol: 'anon' });
    if (quien === 'srv') return intentar(db, null, q, p, { rol: 'service_role' });
    return intentar(db, ids[quien], q, p, { rol: 'authenticated' });
  };
  const ver = async (quien, rid) => { const r = await como(quien, `select referencia from public.pedidos where restaurante_id = $1 order by referencia`, [rid]); return r.ok ? r.rows.length : 'ERROR ' + r.error; };
  const nuevo = (rid, ref) => ped(rid, ref).replace(/\s+/g, ' ');

  // ================= B. permisos y forma de mis_restaurantes_con_modulo =================
  {
    const lista = async (quien, mod = 'comandas') => { const r = await como(quien, `select public.mis_restaurantes_con_modulo($1) id`, [mod]); return r.ok ? r.rows.map((x) => x.id).sort() : 'ERROR ' + r.code; };
    const anon = await como('anon', `select public.mis_restaurantes_con_modulo('comandas') r`);
    prueba('B1 anon NO puede ejecutar mis_restaurantes_con_modulo', !anon.ok && anon.code === '42501', JSON.stringify(anon));
    prueba('B2 el dueno de A recibe SOLO a A (comandas encendida)', JSON.stringify(await lista('dA')) === JSON.stringify([RA]), JSON.stringify(await lista('dA')));
    prueba('B3 el dueno de B (comandas apagada) recibe lista vacia: no se entera de nada mas', JSON.stringify(await lista('dB')) === '[]' && JSON.stringify(await lista('cB')) === '[]', JSON.stringify(await lista('dB')));
    prueba('B4 un usuario sin membresia recibe lista vacia', JSON.stringify(await lista('sin')) === '[]');
    prueba('B5 modulos sin la clave escrita ({}) o con texto cuentan como encendidos', JSON.stringify(await lista('dC')) === JSON.stringify([RC]) && JSON.stringify(await lista('dD')) === JSON.stringify([RD]));
    prueba('B6 un modulo que no esta escrito en A (uno inventado) cuenta como encendido, y la pasarela de B (apagada) no aparece', JSON.stringify(await lista('dA', 'modulo_que_no_existe')) === JSON.stringify([RA]) && JSON.stringify(await lista('dB', 'pasarela')) === '[]');
    prueba('B7 el superadmin (que no es miembro) recibe lista vacia: su acceso viene de ser superadmin en las politicas, no de esta funcion', JSON.stringify(await lista('sa')) === '[]');
    const svc = await como('srv', `select public.mis_restaurantes_con_modulo('comandas') r`);
    prueba('B8 el servidor puede ejecutar la funcion (aunque no pase por las politicas)', svc.ok, JSON.stringify(svc));
    // un miembro inactivo no cuenta
    await db.query(`update public.miembros set activo = false where user_id = $1`, [ids.kA]);
    prueba('B9 un miembro INACTIVO recibe lista vacia y no ve pedidos', JSON.stringify(await lista('kA')) === '[]' && (await ver('kA', RA)) === 0);
    await db.query(`update public.miembros set activo = true where user_id = $1`, [ids.kA]);
    // dos restaurantes: uno con comandas y otro sin
    await db.query(`insert into public.miembros (user_id, restaurante_id, rol) values ($1, $2, 'dueno')`, [ids.dA, RB]);
    prueba('B10 un dueno de A y de B recibe solo A (B no tiene comandas): ve los pedidos de A, no los de B, y no inserta en B',
      JSON.stringify(await lista('dA')) === JSON.stringify([RA]) && (await ver('dA', RA)) >= 1 && (await ver('dA', RB)) === 0 && !(await como('dA', nuevo(RB, 'S20-b-77'))).ok);
    await db.query(`delete from public.miembros where user_id = $1 and restaurante_id = $2`, [ids.dA, RB]);
  }

  // ================= C. politicas con roles reales =================
  // C1: con comandas encendida todo sigue igual que antes
  prueba('C1 con "comandas" encendida: dueno, cajero y cocina de A ven sus 2 pedidos', (await ver('dA', RA)) === 2 && (await ver('cA', RA)) === 2 && (await ver('kA', RA)) === 2);
  prueba('C2 el aislamiento entre restaurantes sigue: el dueno de A no ve nada de B', (await ver('dA', RB)) === 0 && (await ver('dB', RA)) === 0);
  {
    const i = await como('cA', nuevo(RA, 'S20-a-3'));
    const u = await como('kA', `update public.pedidos set estado = 'en_preparacion' where referencia = 'S20-a-1'`);
    const d = await como('dA', `delete from public.pedidos where referencia = 'S20-a-2'`);
    const dAprobado = await como('dA', `delete from public.pedidos where referencia = 'S20-a-1'`);
    prueba('C3 con "comandas" encendida: el cajero inserta, la cocina actualiza, el dueno borra lo no cobrado y NO lo cobrado (como antes)',
      i.ok && u.ok && u.n === 1 && d.ok && d.n === 1 && dAprobado.ok && dAprobado.n === 0, JSON.stringify([i, u, d, dAprobado]));
  }
  prueba('C4 sin la clave "comandas" escrita (modulos = {}) el dueno sigue viendo sus pedidos', (await ver('dC', RC)) === 2);
  prueba('C5 un valor raro ("false" como texto, no el booleano) cuenta como encendido: igual que en el servidor', (await ver('dD', RD)) === 2);

  // C6: con comandas apagada, nadie del restaurante toca los pedidos
  prueba('C6 con "comandas" apagada: dueno, cajero y cocina de B no ven NINGUN pedido (aunque existen 2)', (await ver('dB', RB)) === 0 && (await ver('cB', RB)) === 0 && (await ver('kB', RB)) === 0);
  {
    const real = (await db.query(`select count(*)::int n from public.pedidos where restaurante_id = $1`, [RB])).rows[0].n;
    prueba('C6b (control) los 2 pedidos de B existen de verdad', real === 2, String(real));
    const i1 = await como('dB', nuevo(RB, 'S20-b-3'));
    const i2 = await como('cB', nuevo(RB, 'S20-b-4'));
    prueba('C7 con "comandas" apagada: ni el dueno ni el cajero pueden INSERTAR pedidos (la politica lo rechaza)', !i1.ok && !i2.ok && i1.code === '42501' && i2.code === '42501', JSON.stringify([i1, i2]));
    const u1 = await como('dB', `update public.pedidos set estado = 'cancelado' where referencia = 'S20-b-1'`);
    const u2 = await como('kB', `update public.pedidos set estado = 'listo' where referencia = 'S20-b-1'`);
    const u3 = await como('cB', `update public.pedidos set estado = 'listo' where referencia = 'S20-b-2'`);
    const quedo = (await db.query(`select estado from public.pedidos where referencia = 'S20-b-1'`)).rows[0].estado;
    prueba('C8 con "comandas" apagada: ni el dueno, ni la cocina, ni el cajero pueden ACTUALIZAR (0 filas) y el pedido queda igual', u1.ok && u1.n === 0 && u2.ok && u2.n === 0 && u3.ok && u3.n === 0 && quedo === 'nuevo', JSON.stringify([u1, u2, u3, quedo]));
    const d1 = await como('dB', `delete from public.pedidos where referencia = 'S20-b-2'`);
    prueba('C9 con "comandas" apagada: el dueno no puede BORRAR ni siquiera lo no cobrado (0 filas)', d1.ok && d1.n === 0 && (await db.query(`select count(*)::int n from public.pedidos where restaurante_id = $1`, [RB])).rows[0].n === 2, JSON.stringify(d1));
  }
  // C10: el superadmin y el servidor siguen pudiendo
  {
    const v = await como('sa', `select count(*)::int n from public.pedidos where restaurante_id = $1`, [RB]);
    const u = await como('sa', `update public.pedidos set estado = 'en_preparacion' where referencia = 'S20-b-1'`);
    const s = await como('srv', `select count(*)::int n from public.pedidos where restaurante_id = $1`, [RB]);
    prueba('C10 el superadmin ve y actualiza los pedidos de B (exento) y el servidor tambien los ve', v.ok && v.rows[0].n === 2 && u.ok && u.n === 1 && s.ok && s.rows[0].n === 2, JSON.stringify([v, u, s]));
    await db.exec(`update public.pedidos set estado = 'nuevo' where referencia = 'S20-b-1'`);
  }
  // C11: el cambio rige en el acto, en las dos direcciones
  {
    await db.query(`update public.restaurantes set modulos = '{"comandas":false}' where id = $1`, [RA]);
    const apagada = [await ver('dA', RA), await ver('cA', RA)];
    const ins = await como('cA', nuevo(RA, 'S20-a-9'));
    await db.query(`update public.restaurantes set modulos = '${todos}' where id = $1`, [RA]);
    const encendida = [await ver('dA', RA), await ver('cA', RA)];
    const ins2 = await como('cA', nuevo(RA, 'S20-a-9'));
    prueba('C11 apagar "comandas" a A corta el acceso en el acto (0 pedidos, no inserta) y encenderla lo devuelve (ve y inserta)',
      apagada.every((n) => n === 0) && !ins.ok && encendida.every((n) => n >= 1) && ins2.ok, JSON.stringify({ apagada, ins, encendida, ins2 }));
    prueba('C12 apagar a A no afecto a C ni a D', (await ver('dC', RC)) === 2 && (await ver('dD', RD)) === 2);
  }
  // C12b (H4/H5 de la revision): sin WHERE, rol y limite de estados
  {
    const sinWhereB = await como('dB', `delete from public.pedidos`);
    const sinWhereB2 = await como('dB', `update public.pedidos set estado = 'listo'`);
    const sinWhereB3 = await como('cB', `update public.pedidos set estado = 'listo'`);
    const nB = (await db.query(`select count(*)::int n, count(*) filter (where estado = 'nuevo')::int nuevos from public.pedidos where restaurante_id = $1`, [RB])).rows[0];
    prueba('C12b con "comandas" apagada, UPDATE y DELETE SIN WHERE (que no leen columnas y se saltarian la politica de SELECT) tampoco tocan nada: 0 filas y B conserva sus 2 pedidos sin cambios',
      sinWhereB.ok && sinWhereB.n === 0 && sinWhereB2.ok && sinWhereB2.n === 0 && sinWhereB3.ok && sinWhereB3.n === 0 && nB.n === 2 && nB.nuevos === 1, JSON.stringify([sinWhereB, sinWhereB2, sinWhereB3, nB]));
    const kIns = await como('kA', nuevo(RA, 'S20-a-20'));
    prueba('C12c con "comandas" encendida: la COCINA no puede insertar pedidos (como antes del SQL 20)', !kIns.ok && kIns.code === '42501', JSON.stringify(kIns));
    const cDel = await como('cA', `delete from public.pedidos where referencia = 'S20-a-9'`);
    const cDelTodo = await como('cA', `delete from public.pedidos`);
    prueba('C12d con "comandas" encendida: el CAJERO no puede borrar (ni con ni sin WHERE): 0 filas', cDel.ok && cDel.n === 0 && cDelTodo.ok && cDelTodo.n === 0, JSON.stringify([cDel, cDelTodo]));
    const pend = await como('dA', `update public.pedidos set estado = 'pendiente_pago' where referencia = 'S20-a-1'`);
    prueba('C12e con "comandas" encendida: un UPDATE a un estado fuera de la lista de la politica ("pendiente_pago", valido en la tabla) se rechaza', !pend.ok && pend.code === '42501', JSON.stringify(pend));
    const kOk = await como('kA', `update public.pedidos set estado = 'listo' where referencia = 'S20-a-1'`);
    prueba('C12f con "comandas" encendida: la cocina actualiza con y sin WHERE solo dentro de su restaurante', kOk.ok && kOk.n === 1 && (await como('kA', `update public.pedidos set estado = 'listo'`)).n >= 1
      && (await db.query(`select count(*)::int n from public.pedidos where restaurante_id <> $1 and estado = 'listo'`, [RA])).rows[0].n === 0);
  }
  // C12g: atomicidad: si fallan las comprobaciones finales, TODO se revierte (se fuerza con una politica extra en pedidos)
  {
    const d2 = await baseConSql15();
    await d2.exec(`create policy extra_prueba on public.pedidos for select to authenticated using (true)`);
    const e = await correr(d2, SQL20());
    const quedo = (await d2.query(`select to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null sinFuncion,
      (select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'pedidos' and coalesce(qual, '') like '%mis_restaurantes_con_modulo%') conModulo`)).rows[0];
    prueba('C12g si una comprobacion final falla (politica extra en pedidos) el SQL 20 se revierte entero: mensaje "SE REVIRTIO", sin funcion y sin politicas cambiadas',
      /SE REVIRTIO/.test(e.error || '') && quedo.sinfuncion === true && quedo.conmodulo === 0, JSON.stringify([e.error && e.error.slice(0, 120), quedo]));
  }

  // C13: anon sigue sin nada
  {
    const r = await como('anon', `select count(*)::int n from public.pedidos`);
    prueba('C13 anon sigue sin acceso a pedidos', !r.ok || r.rows[0].n === 0, JSON.stringify(r));
  }
  // C14: el estado de la RLS y que la politica de update conserva su limite de estados
  {
    const mal = await como('dA', `update public.pedidos set estado = 'inventado' where referencia = 'S20-a-1'`);
    prueba('C14 con "comandas" encendida la politica de update conserva su limite (un estado inventado se rechaza)', !mal.ok, JSON.stringify(mal));
  }

  for (const r of resultados) console.log(`  ${r.ok ? 'PASA ' : 'FALLA'}  ${r.nombre}${r.ok ? '' : '\n          -> ' + r.info}`);
  const fallas = resultados.filter((r) => !r.ok).length;
  console.log(`\n${resultados.length - fallas} PASAN, ${fallas} FALLAN. (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  process.exitCode = fallas ? 1 : 0;
  setTimeout(() => process.exit(), 1500).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
