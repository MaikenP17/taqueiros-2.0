/* =============================================================
   PRUEBAS DEL SQL 24 (supabase/24-cierre-de-caja.sql) Y DE SU REVERSA (supabase/24-revertir.sql)

     node pruebas/multirestaurante/sql24.mjs

   Postgres 16 real (PGlite) con los SQL 10 a 13, 15, 20, 21 y 22; roles reales (anon, authenticated, service_role) y RLS.

     A. El SQL 24 corre dos veces, sus 9 comprobaciones dan OK, no cambia datos ni resumen_jornada; sin el SQL 22 se detiene;
        la reversa quita solo la funcion, corre dos veces, y se puede volver a poner.
     B. Las cuentas: efectivo, transferencia, datafono y Wompi suman por separado y dan el total; los cancelados, los pedidos sin pagar
        y los de otra jornada u otro restaurante NO entran; el total cuadra con resumen_jornada.
     C. Los cancelados: se listan con numero, forma, total, si estaban cobrados, cuando y si cancelo quien consulta.
     D. Quien puede: el dueno y el superadmin reciben datos; cajero, cocina, dueno de otro restaurante, miembro inactivo, anon y el servidor sin
        sesion reciben null (o error de permiso para anon).
============================================================= */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, intentar } from './sim.mjs';
import { baseConSql15 } from './sql16.mjs';

const SQL24 = () => sql('24-cierre-de-caja.sql');
const REV24 = () => sql('24-revertir.sql');

const resultados = [];
const prueba = (nombre, ok, info = '') => resultados.push({ nombre, ok: !!ok, info: ok ? '' : String(info).slice(0, 700) });
const todosOK = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((x) => x.estado === 'OK');
const malas = (rows) => (rows || []).filter((x) => x.estado !== 'OK').map((x) => x.verificacion + (x.detalle ? ' [' + x.detalle + ']' : '')).join(' | ');
async function correr(db, archivo) {
  try { const r = await db.exec(archivo); return { rows: r[r.length - 1].rows, error: null }; }
  catch (e) { await db.exec('rollback').catch(() => {}); return { rows: null, error: e.message }; }
}
const existe = async (db) => (await db.query(`select to_regprocedure('public.cierre_caja(date,uuid)') is not null f`)).rows[0].f;
const resumenHash = async (db) => (await db.query(`select md5(prosrc) h from pg_proc where oid = to_regprocedure('public.resumen_jornada(date,uuid)')`)).rows[0].h;
const huellaPedidos = async (db) => JSON.stringify((await db.query(`select count(*)::int n, coalesce(md5(string_agg(to_jsonb(t)::text, '|' order by t.id)), '') h from public.pedidos t`)).rows[0]);

async function main() {
  const t0 = Date.now();
  const db = await baseConSql15();
  for (const [n, s] of [[20, sql('20-blindar-comandas.sql')], [21, sql('21-pedidos-mostrador.sql')], [22, sql('22-cancelar-mostrador-solo-dueno.sql')]]) {
    const r = await correr(db, s);
    if (!(Array.isArray(r.rows) && r.rows.every((x) => x.estado === 'OK'))) throw new Error('el SQL ' + n + ' no se pudo aplicar: ' + (r.error || malas(r.rows)));
  }

  // ================= A =================
  const res0 = await resumenHash(db);
  const datos0 = await huellaPedidos(db);
  const a1 = await correr(db, SQL24());
  const a2 = await correr(db, SQL24());
  prueba('A1 el SQL 24 corre dos veces seguidas y sus 9 comprobaciones dan OK', todosOK(a1.rows) && todosOK(a2.rows) && a1.rows.length === 9 && a2.rows.length === 9, a1.error || a2.error || malas(a1.rows) || malas(a2.rows));
  prueba('A2 el SQL 24 no cambia ni un pedido ni la funcion resumen_jornada', (await huellaPedidos(db)) === datos0 && (await resumenHash(db)) === res0);
  const r1 = await correr(db, REV24());
  const r2 = await correr(db, REV24());
  prueba('A3 la reversa corre dos veces, quita la funcion y deja resumen_jornada igual', todosOK(r1.rows) && todosOK(r2.rows) && !(await existe(db)) && (await resumenHash(db)) === res0, r1.error || r2.error || malas(r1.rows));
  const a3 = await correr(db, SQL24());
  prueba('A4 el SQL 24 se puede volver a poner despues de revertir', todosOK(a3.rows) && (await existe(db)), a3.error || malas(a3.rows));
  {
    const sin22 = await baseConSql15();
    await correr(sin22, sql('20-blindar-comandas.sql')); await correr(sin22, sql('21-pedidos-mostrador.sql'));
    const e = await correr(sin22, SQL24());
    prueba('A5 sin el SQL 22 (columnas cancelado_*) se detiene con "MR paso 0" y no crea la funcion', /MR paso 0/.test(e.error || '') && !(await existe(sin22)), e.error);
  }

  // ================= datos =================
  const ids = { sa: 'f6000000-0000-4000-8000-0000000000f1', dA: 'f6000000-0000-4000-8000-0000000000d1', cA: 'f6000000-0000-4000-8000-0000000000c1',
    kA: 'f6000000-0000-4000-8000-0000000000c2', dB: 'f6000000-0000-4000-8000-0000000000d2', dInact: 'f6000000-0000-4000-8000-0000000000d3', dA2: 'f6000000-0000-4000-8000-0000000000d4' };
  const RA = '99999999-9999-4999-8999-9999999999c1', RB = '99999999-9999-4999-8999-9999999999c2';
  for (const id of Object.values(ids)) await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict do nothing`, [id, id.slice(-4) + '@t24.test']);
  const todos = '{"pasarela":true,"seguimiento":true,"comandas":true,"impresion":true}';
  await db.query(`insert into public.restaurantes (id, slug, nombre, estado, zona_horaria, modulos) values ($1, 's24-a', 'A', 'activo', 'America/Bogota', '${todos}'), ($2, 's24-b', 'B', 'activo', 'America/Bogota', '${todos}')`, [RA, RB]);
  await db.exec(`
    insert into public.superadmins (user_id) values ('${ids.sa}');
    insert into public.miembros (user_id, restaurante_id, rol, activo) values
      ('${ids.dA}', '${RA}', 'dueno', true), ('${ids.dA2}', '${RA}', 'dueno', true), ('${ids.cA}', '${RA}', 'cajero', true), ('${ids.kA}', '${RA}', 'cocina', true),
      ('${ids.dB}', '${RB}', 'dueno', true), ('${ids.dInact}', '${RA}', 'dueno', false);`);
  const cols = `(restaurante_id, referencia, estado, cliente_nombre, cliente_telefono, tipo_pedido, items, subtotal, costo_domicilio, total, estado_pago, pagado_en, origen, pago_local, creado_por, creado_en)`;
  const ped = (rid, ref, estado, total, pago, origen, forma, hace = '0 minutes') =>
    `insert into public.pedidos ${cols} values ('${rid}', '${ref}', '${estado}', 'x', '3000000000', 'llevar', '[]', ${total}, 0, ${total}, '${pago}', ${pago === 'aprobado' ? 'now()' : 'null'},
       '${origen}', ${forma ? "'" + forma + "'" : 'null'}, ${origen === 'mostrador' ? "'" + ids.cA + "'" : 'null'}, now() - interval '${hace}')`;
  // Jornada de hoy en A: efectivo 10.000 + 5.000, transferencia 20.000, datafono 30.000 + 7.000, Wompi 40.000 + 3.000
  const filasA = [
    ped(RA, 'S24-e1', 'entregado', 10000, 'aprobado', 'mostrador', 'efectivo'), ped(RA, 'S24-e2', 'nuevo', 5000, 'aprobado', 'mostrador', 'efectivo'),
    ped(RA, 'S24-t1', 'listo', 20000, 'aprobado', 'mostrador', 'transferencia'),
    ped(RA, 'S24-d1', 'entregado', 30000, 'aprobado', 'mostrador', 'datafono'), ped(RA, 'S24-d2', 'entregado', 7000, 'aprobado', 'mostrador', 'datafono'),
    ped(RA, 'S24-w1', 'entregado', 40000, 'aprobado', 'web', null), ped(RA, 'S24-w2', 'en_preparacion', 3000, 'aprobado', 'web', null),
    // no cuentan: cancelados, sin pagar, otra jornada, otro restaurante
    ped(RA, 'S24-xe', 'cancelado', 99000, 'aprobado', 'mostrador', 'efectivo'), ped(RA, 'S24-xw', 'cancelado', 88000, 'aprobado', 'web', null),
    ped(RA, 'S24-xp', 'pendiente_pago', 77000, 'pendiente', 'web', null), ped(RA, 'S24-xc', 'cancelado', 5500, 'pendiente', 'web', null),
    ped(RA, 'S24-viejo', 'entregado', 66000, 'aprobado', 'mostrador', 'efectivo', '3 days'),
    ped(RB, 'S24-otroB', 'entregado', 55000, 'aprobado', 'mostrador', 'efectivo'),
  ];
  for (const q of filasA) await db.exec(q);
  // Las dos primeras "canceladas" se insertaron ya canceladas (sin rastro). Para ensayar el rastro se reabren como servidor y las cancela
  // una persona con sesion: el dueno dA la de mostrador y la cocina kA la de la web. La de 5.500 queda cancelada por el servidor.
  await db.exec(`update public.pedidos set estado = 'nuevo' where referencia in ('S24-xe', 'S24-xw')`);
  await intentar(db, ids.dA, `update public.pedidos set estado = 'cancelado' where referencia = 'S24-xe'`, [], { rol: 'authenticated' });
  await intentar(db, ids.kA, `update public.pedidos set estado = 'cancelado' where referencia = 'S24-xw'`, [], { rol: 'authenticated' });

  const cierre = (quien, fecha = null, rid = RA) =>
    quien === 'srv' ? intentar(db, null, `select public.cierre_caja($1::date, $2::uuid) as c`, [fecha, rid], { rol: 'service_role' })
    : quien === 'anon' ? intentar(db, null, `select public.cierre_caja($1::date, $2::uuid) as c`, [fecha, rid], { rol: 'anon' })
    : intentar(db, ids[quien], `select public.cierre_caja($1::date, $2::uuid) as c`, [fecha, rid], { rol: 'authenticated' });
  const dato = (r) => (r.ok ? r.rows[0].c : undefined);

  // ================= B. cuentas =================
  {
    const r = await cierre('dA');
    const c = dato(r);
    const f = c && c.por_forma;
    prueba('B1 el dueno recibe el cierre y cada forma de pago suma por separado (efectivo 15.000, transferencia 20.000, datafono 37.000, Wompi 43.000)',
      c && f.efectivo.total === 15000 && f.efectivo.pedidos === 2 && f.transferencia.total === 20000 && f.transferencia.pedidos === 1 &&
      f.datafono.total === 37000 && f.datafono.pedidos === 2 && f.wompi.total === 43000 && f.wompi.pedidos === 2 && f.sin_dato.total === 0, JSON.stringify(r).slice(0, 600));
    prueba('B2 el total cobrado es la suma de las formas (115.000) y cuenta 7 ventas; no entran cancelados, sin pagar, otra jornada ni otro restaurante',
      c && c.total_cobrado === 115000 && c.num_ventas === 7, JSON.stringify(c).slice(0, 400));
    const res = await intentar(db, ids.dA, `select public.resumen_jornada(null, $1::uuid) as r`, [RA], { rol: 'authenticated' });
    prueba('B3 el total cuadra con resumen_jornada (misma definicion de vendido)', res.ok && c && res.rows[0].r.ventas_total === c.total_cobrado && res.rows[0].r.num_pedidos === c.num_ventas, JSON.stringify([res.rows?.[0]?.r?.ventas_total, c?.total_cobrado]));
    const fv = await intentar(db, ids.dA, `select public.jornada_de(now() - interval '3 days', (select cj.corte from public.config_jornada($1::uuid) cj))::text as d`, [RA], { rol: 'authenticated' });
    const fechaVieja = fv.ok ? fv.rows[0].d : null;
    const viejo = await cierre('dA', fechaVieja);
    prueba('B4 una jornada anterior se calcula aparte (la venta vieja de 66.000 en efectivo)', viejo.ok && dato(viejo) && dato(viejo).por_forma.efectivo.total === 66000 && dato(viejo).total_cobrado === 66000, JSON.stringify(viejo).slice(0, 400));
    const b = await cierre('dB', null, RB);
    prueba('B5 el restaurante B ve solo lo suyo (55.000 en efectivo)', b.ok && dato(b) && dato(b).total_cobrado === 55000 && dato(b).por_forma.wompi.total === 0, JSON.stringify(b).slice(0, 300));
  }

  // ================= C. cancelados =================
  {
    const c = dato(await cierre('dA'));
    const lista = (c && c.cancelados_lista) || [];
    const porRef = Object.fromEntries(lista.map((x) => [x.referencia, x]));
    prueba('C1 los cancelados de la jornada son 3 y suman 187.000 los que estaban cobrados (99.000 + 88.000; el de 5.500 nunca se cobro)', c && c.cancelados === 3 && c.cancelados_cobrados_total === 187000 && lista.length === 3, JSON.stringify(c).slice(0, 500));
    prueba('C2 cada cancelado trae su forma, total y si estaba cobrado', porRef['S24-xe'] && porRef['S24-xe'].forma === 'efectivo' && porRef['S24-xe'].total === 99000 && porRef['S24-xe'].cobrado === true &&
      porRef['S24-xw'] && porRef['S24-xw'].forma === 'wompi' && porRef['S24-xc'] && porRef['S24-xc'].cobrado === false, JSON.stringify(lista).slice(0, 500));
    prueba('C3 la venta de mostrador que cancelo el dueno dice "cancelo_yo" para el mismo dueno y "otra persona" para otro dueno',
      porRef['S24-xe'] && porRef['S24-xe'].cancelo_yo === true && porRef['S24-xe'].cancelo_alguien === true && porRef['S24-xe'].cancelado_en &&
      dato(await cierre('dA2')).cancelados_lista.find((x) => x.referencia === 'S24-xe').cancelo_yo === false, JSON.stringify(porRef['S24-xe']));
    prueba('C4 la cancelada por el servidor (sin sesion) no tiene rastro: cancelo_alguien falso', porRef['S24-xc'] && porRef['S24-xc'].cancelo_alguien === false && porRef['S24-xc'].cancelo_yo === false, JSON.stringify(porRef['S24-xc']));
    prueba('C5 la lista no trae datos del cliente (nombre, telefono, items)', lista.every((x) => !('cliente_nombre' in x) && !('cliente_telefono' in x) && !('items' in x)), JSON.stringify(Object.keys(lista[0] || {})));
  }

  // ================= D. quien puede =================
  {
    const sa = await cierre('sa');
    prueba('D1 el superadmin recibe el cierre', sa.ok && dato(sa) && dato(sa).total_cobrado === 115000, JSON.stringify(sa).slice(0, 300));
    const malos = [];
    for (const quien of ['cA', 'kA', 'dB', 'dInact']) {
      const r = await cierre(quien);
      if (!(r.ok && r.rows[0].c === null)) malos.push(quien + ':' + (r.ok ? 'dato' : r.code));
    }
    prueba('D2 el cajero, la cocina, el dueno de otro restaurante y el miembro inactivo reciben null', malos.length === 0, malos.join(', '));
    const an = await cierre('anon');
    prueba('D3 un visitante sin sesion (anon) recibe permiso denegado', !an.ok && an.code === '42501', JSON.stringify(an));
    const sv = await cierre('srv');
    prueba('D4 el servidor sin usuario recibe null (no es dueno ni superadmin)', sv.ok && sv.rows[0].c === null, JSON.stringify(sv));
    const ajeno = await cierre('dA', null, RB);
    prueba('D5 el dueno de A pidiendo el cierre de B recibe null', ajeno.ok && ajeno.rows[0].c === null, JSON.stringify(ajeno));
  }

  // ================= E. lo que pidio la revision de Opus (docs 28.5) =================
  {
    const hoy0 = dato(await cierre('dA'));
    // --- M1: una venta cobrada en otro dia y cancelada HOY aparece en el cierre de hoy (aunque siga en el de su dia) ---
    await db.exec(ped(RA, 'S24-v2', 'entregado', 4000, 'aprobado', 'mostrador', 'efectivo', '3 days'));
    await intentar(db, ids.dA, `update public.pedidos set estado = 'cancelado' where referencia = 'S24-v2'`, [], { rol: 'authenticated' });
    const hoy1 = dato(await cierre('dA'));
    const lo = (hoy1.otros_dias_lista || [])[0] || {};
    prueba('E1 una venta cobrada hace 3 dias y cancelada hoy sale en "de otros dias" del cierre de hoy (1 venta, 4.000, efectivo, la cancelaste tu) y NO cambia lo cobrado de hoy',
      hoy1.otros_dias_cancelados === 1 && hoy1.otros_dias_total === 4000 && lo.forma === 'efectivo' && lo.cancelo_yo === true && !!lo.cancelado_en && !!lo.creado_en && hoy1.total_cobrado === hoy0.total_cobrado, JSON.stringify([hoy1.otros_dias_cancelados, hoy1.otros_dias_total, lo]));
    prueba('E1b esa venta NO cuenta como cancelada "de hoy" (cancelados de hoy sigue igual) y la jornada vieja ya no la suma como vendida',
      hoy1.cancelados === hoy0.cancelados && hoy0.otros_dias_cancelados === 0, JSON.stringify([hoy0.cancelados, hoy1.cancelados]));

    // --- M2: lo cancelado en Wompi: falta reembolsar vs ya reembolsado ---
    await db.exec(ped(RA, 'S24-w9', 'nuevo', 9000, 'aprobado', 'web', null));
    await db.exec(ped(RA, 'S24-w10', 'nuevo', 6000, 'aprobado', 'web', null));
    await intentar(db, ids.kA, `update public.pedidos set estado = 'cancelado' where referencia in ('S24-w9', 'S24-w10')`, [], { rol: 'authenticated' });
    await db.exec(`update public.pedidos set reembolsado_en = now() where referencia = 'S24-w10'`);
    const m2 = dato(await cierre('dA'));
    const porRef = (c) => Object.fromEntries((c.cancelados_lista || []).map((x) => [x.referencia, x]));
    prueba('E2 cada cancelado dice si ya se reembolso (S24-w10 si, S24-w9 y S24-xw no) y "faltan por reembolsar en Wompi" suma solo los que faltan (88.000 + 9.000)',
      porRef(m2)['S24-w10'].reembolsado === true && porRef(m2)['S24-w9'].reembolsado === false && porRef(m2)['S24-xw'].reembolsado === false &&
      m2.cancelados_wompi_sin_reembolso.pedidos === 2 && m2.cancelados_wompi_sin_reembolso.total === 97000, JSON.stringify(m2.cancelados_wompi_sin_reembolso));
    prueba('E2b una venta de MOSTRADOR cancelada nunca cuenta como pendiente de reembolso en Wompi', porRef(m2)['S24-xe'].forma === 'efectivo' && m2.cancelados_wompi_sin_reembolso.pedidos === 2);

    // --- B2: Wompi de prueba va en su propia linea (y suma en el total, igual que resumen_jornada) ---
    await db.exec(ped(RA, 'S24-wt', 'nuevo', 2000, 'aprobado', 'web', null));
    await db.exec(`update public.pedidos set wompi_ambiente = 'test' where referencia = 'S24-wt'`);
    const b2 = dato(await cierre('dA'));
    const res = await intentar(db, ids.dA, `select public.resumen_jornada(null, $1::uuid) as r`, [RA], { rol: 'authenticated' });
    prueba('E3 un pago de Wompi hecho en el ambiente de PRUEBA va en "wompi_prueba" (2.000) y no en "wompi"; el total sigue cuadrando con resumen_jornada',
      b2.por_forma.wompi_prueba.total === 2000 && b2.por_forma.wompi_prueba.pedidos === 1 && b2.por_forma.wompi.total === m2.por_forma.wompi.total && b2.total_cobrado === res.rows[0].r.ventas_total,
      JSON.stringify([b2.por_forma.wompi_prueba, b2.total_cobrado, res.rows[0].r.ventas_total]));

    // --- B1: dueno de un restaurante SIN el modulo comandas: null, no un cierre en cero ---
    const RC = '99999999-9999-4999-8999-9999999999c3', dC = 'f6000000-0000-4000-8000-0000000000d5';
    await db.query(`insert into auth.users (id, email) values ($1, 'dc24@t24.test') on conflict do nothing`, [dC]);
    await db.query(`insert into public.restaurantes (id, slug, nombre, estado, zona_horaria, modulos) values ($1, 's24-c', 'C', 'activo', 'America/Bogota', '{"pasarela":true,"seguimiento":true,"comandas":false,"impresion":false}')`, [RC]);
    await db.query(`insert into public.miembros (user_id, restaurante_id, rol, activo) values ($1, $2, 'dueno', true)`, [dC, RC]);
    await db.exec(ped(RC, 'S24-c1', 'entregado', 7000, 'aprobado', 'web', null));
    const bc = await intentar(db, dC, `select public.cierre_caja(null, $1::uuid) as c`, [RC], { rol: 'authenticated' });
    const sc = await cierre('sa', null, RC);
    prueba('E4 el dueno de un restaurante sin el modulo comandas recibe null (no un cierre en cero); el superadmin si lo ve (7.000)',
      bc.ok && bc.rows[0].c === null && sc.ok && dato(sc) && dato(sc).total_cobrado === 7000, JSON.stringify([bc, dato(sc) && dato(sc).total_cobrado]));

    // --- bordes de la jornada: creado_en = inicio entra, creado_en = fin NO entra ---
    const antes = dato(await cierre('dA')).total_cobrado;
    const ins = (ref, t, cuando) => `insert into public.pedidos (restaurante_id, referencia, estado, cliente_nombre, cliente_telefono, tipo_pedido, items, subtotal, costo_domicilio, total, estado_pago, pagado_en, origen, pago_local, creado_por, creado_en)
      values ('${RA}', '${ref}', 'entregado', 'x', '3000000000', 'llevar', '[]', ${t}, 0, ${t}, 'aprobado', now(), 'mostrador', 'efectivo', '${ids.cA}', '${cuando}'::timestamptz)`;
    await db.exec(ins('S24-borde-ini', 111, hoy0.inicio));
    await db.exec(ins('S24-borde-fin', 222000, hoy0.fin));
    const despues = dato(await cierre('dA')).total_cobrado;
    prueba('E5 bordes: una venta justo en el inicio de la jornada entra (+111) y una justo en el fin NO entra', despues - antes === 111, JSON.stringify([antes, despues]));

    // --- quien cancelo: el cajero no puede cancelar una de mostrador; el servidor deja "sistema" ---
    const hoy2 = dato(await cierre('dA'));
    const xe = (hoy2.cancelados_lista || []).find((x) => x.referencia === 'S24-xc');
    prueba('E6 una cancelada por el sistema (servidor) dice "la cancelo el sistema": cancelo_alguien falso y sin hora de cancelacion', xe && xe.cancelo_alguien === false && xe.cancelado_en === null, JSON.stringify(xe));
  }

  for (const r of resultados) console.log(`  ${r.ok ? 'PASA ' : 'FALLA'}  ${r.nombre}${r.ok ? '' : '\n          -> ' + r.info}`);
  const fallas = resultados.filter((r) => !r.ok).length;
  console.log(`\n${resultados.length - fallas} PASAN, ${fallas} FALLAN. (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  process.exitCode = fallas ? 1 : 0;
  setTimeout(() => process.exit(), 1500).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
