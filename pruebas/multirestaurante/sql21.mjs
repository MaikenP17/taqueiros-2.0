/* =============================================================
   PRUEBAS DEL SQL 21 (supabase/21-pedidos-mostrador.sql) Y DE SU REVERSA (supabase/21-revertir.sql)

     node pruebas/multirestaurante/sql21.mjs

   Postgres 16 real (PGlite) con los SQL 10 a 13, 15 y 20; roles reales (anon, authenticated, service_role) y RLS.

     A. El SQL 21 corre dos veces (idempotente), sus 14 comprobaciones dan OK, no cambia ninguna fila; sin el SQL 20 se detiene;
        la reversa deja las politicas de pedidos IDENTICAS a las del SQL 20, tambien corre dos veces, conserva las columnas
        (las ventas de mostrador son dinero) y el 21 se puede volver a poner.
     B. Las columnas y sus reglas: origen web por defecto, mostrador siempre con forma de pago, web nunca; valores raros rechazados.
     C. R5: nadie con sesion (dueno, cajero, cocina, superadmin, anon) inserta pedidos; el servidor si.
     D. R6: con sesion solo se cambian estado, estado_cambiado_en y las marcas de impresion; cualquier otra columna se rechaza con 42501;
        las funciones de impresion siguen funcionando; el servidor y el superadmin quedan exentos; un pedido de otro restaurante no se toca.
     E. La reversa devuelve el comportamiento anterior (R5 y R6 desaparecen) sin perder las columnas.
============================================================= */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, intentar } from './sim.mjs';
import { baseConSql15 } from './sql16.mjs';
import fs from 'node:fs';

const SQL20 = () => sql('20-blindar-comandas.sql');
const SQL21 = () => (process.env.SQL21_ARCHIVO ? fs.readFileSync(process.env.SQL21_ARCHIVO, 'utf8') : sql('21-pedidos-mostrador.sql'));
const REV21 = () => sql('21-revertir.sql');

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
const huellaDatos = async (db) => JSON.stringify((await db.query(
  `select count(*)::int n, coalesce(md5(string_agg((to_jsonb(t) - 'origen' - 'pago_local' - 'creado_por')::text, '|' order by t.id)), '') h from public.pedidos t`)).rows[0]);

async function main() {
  const t0 = Date.now();
  const db = await baseConSql15();
  const ok20 = await correr(db, SQL20());
  if (!todosOK(ok20.rows)) throw new Error('el SQL 20 no se pudo aplicar para preparar la prueba: ' + (ok20.error || malas(ok20.rows)));

  // ================= A. aplicar, repetir, revertir =================
  const conSql20 = await politicas(db);
  const datosAntes = await huellaDatos(db);
  const a1 = await correr(db, SQL21());
  const a2 = await correr(db, SQL21());
  prueba('A1 el SQL 21 corre dos veces seguidas y sus 14 comprobaciones dan OK', todosOK(a1.rows) && todosOK(a2.rows) && a1.rows.length === 14 && a2.rows.length === 14, a1.error || a2.error || malas(a1.rows) || malas(a2.rows));
  prueba('A2 el SQL 21 no cambia ni una fila de pedidos', (await huellaDatos(db)) === datosAntes);
  const con21 = await politicas(db);
  prueba('A3 pedidos queda con exactamente 3 politicas (select, update, delete) y sin la de insert', JSON.parse(con21).map((p) => p.cmd).sort().join(',') === 'DELETE,SELECT,UPDATE', con21.slice(0, 300));
  prueba('A4 las politicas de select, update y delete son IDENTICAS a las que dejo el SQL 20',
    JSON.stringify(JSON.parse(con21)) === JSON.stringify(JSON.parse(conSql20).filter((p) => p.cmd !== 'INSERT')));

  const r1 = await correr(db, REV21());
  const r2 = await correr(db, REV21());
  prueba('A5 la reversa corre dos veces y sus comprobaciones dan OK', todosOK(r1.rows) && todosOK(r2.rows), r1.error || r2.error || malas(r1.rows) || malas(r2.rows));
  prueba('A6 tras la reversa las 4 politicas de pedidos son IDENTICAS a las del SQL 20 (misma condicion, mismo rol, mismo comando)', (await politicas(db)) === conSql20, 'distintas');
  prueba('A7 tras la reversa el trigger y la funcion de la lista permitida ya no existen, pero las columnas siguen',
    (await db.query(`select to_regprocedure('public.limitar_columnas_pedido()') is null f,
      (select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name in ('origen', 'pago_local', 'creado_por')) c`)).rows[0].f === true
    && (await db.query(`select count(*)::int c from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name in ('origen', 'pago_local', 'creado_por')`)).rows[0].c === 3);
  const a3 = await correr(db, SQL21());
  prueba('A8 el SQL 21 se puede volver a poner despues de revertir', todosOK(a3.rows) && (await politicas(db)) === con21, a3.error || malas(a3.rows));

  {   // sin el SQL 20 se detiene con un mensaje claro y no cambia nada
    const sin20 = await baseConSql15();
    const e = await correr(sin20, SQL21());
    prueba('A9 sin el SQL 20 el SQL 21 se detiene con "MR paso 0" y no crea nada',
      /MR paso 0/.test(e.error || '') && (await sin20.query(`select count(*)::int c from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name = 'origen'`)).rows[0].c === 0);
  }
  {   // atomicidad: si fallan las comprobaciones finales (politica de insert extra), TODO se revierte
    const d2 = await baseConSql15(); await correr(d2, SQL20());
    await d2.exec(`create policy extra_prueba on public.pedidos for insert to authenticated with check (true)`);
    const e = await correr(d2, SQL21());
    const quedo = (await d2.query(`select (select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name = 'origen') col,
      to_regprocedure('public.limitar_columnas_pedido()') is null sinfuncion,
      (select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = 'mr_pedidos_insert') ins`)).rows[0];
    prueba('A10 si una comprobacion final falla (queda una politica de insert) el SQL 21 se revierte entero: "SE REVIRTIO", sin columnas, sin funcion y la politica original sigue',
      /SE REVIRTIO/.test(e.error || '') && quedo.col === 0 && quedo.sinfuncion === true && quedo.ins === 1, JSON.stringify([e.error && e.error.slice(0, 100), quedo]));
  }

  // ================= datos de la prueba =================
  const ids = { sa: 'f3000000-0000-4000-8000-0000000000f1', dA: 'f3000000-0000-4000-8000-0000000000d1', cA: 'f3000000-0000-4000-8000-0000000000c1', kA: 'f3000000-0000-4000-8000-0000000000c2',
    dB: 'f3000000-0000-4000-8000-0000000000d2', sin: 'f3000000-0000-4000-8000-0000000000e1' };
  const RA = '77777777-7777-4777-8777-7777777777a1', RB = '77777777-7777-4777-8777-7777777777b1';
  for (const id of Object.values(ids)) await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict do nothing`, [id, id.slice(-4) + '@t.test']);
  const todos = '{"pasarela":true,"seguimiento":true,"comandas":true,"impresion":true}';
  await db.query(`insert into public.restaurantes (id, slug, nombre, estado, zona_horaria, modulos) values
    ($1, 's21-a', 'A', 'activo', 'America/Bogota', '${todos}'), ($2, 's21-b', 'B', 'activo', 'America/Bogota', '${todos}')`, [RA, RB]);
  await db.exec(`
    insert into public.superadmins (user_id) values ('${ids.sa}');
    insert into public.miembros (user_id, restaurante_id, rol) values
      ('${ids.dA}', '${RA}', 'dueno'), ('${ids.cA}', '${RA}', 'cajero'), ('${ids.kA}', '${RA}', 'cocina'), ('${ids.dB}', '${RB}', 'dueno');`);
  const como = (quien, q, p = []) => {
    if (quien === 'anon') return intentar(db, null, q, p, { rol: 'anon' });
    if (quien === 'srv') return intentar(db, null, q, p, { rol: 'service_role' });
    return intentar(db, ids[quien], q, p, { rol: 'authenticated' });
  };
  const cols = `(restaurante_id, referencia, estado, cliente_nombre, cliente_telefono, tipo_pedido, items, subtotal, costo_domicilio, total, estado_pago, pagado_en)`;
  const web = (rid, ref) => `insert into public.pedidos ${cols} values ('${rid}', '${ref}', 'nuevo', 'x', '3000000000', 'llevar', '[]', 1000, 0, 1000, 'aprobado', now())`;
  const mostr = (rid, ref, pago = 'efectivo') => `insert into public.pedidos ${cols.replace('pagado_en)', 'pagado_en, origen, pago_local, creado_por)')}
    values ('${rid}', '${ref}', 'nuevo', 'Mostrador', '', 'local', '[]', 1000, 0, 1000, 'aprobado', now(), 'mostrador', '${pago}', '${ids.cA}')`;
  const impago = (rid, ref) => web(rid, ref).replace("'nuevo'", "'pendiente_pago'").replace("'aprobado'", "'pendiente'");
  await db.exec(web(RA, 'S21-a-web') + ';' + mostr(RA, 'S21-a-mos') + ';' + web(RB, 'S21-b-web') + ';' + impago(RA, 'S21-a-impago')
    + ';' + web(RA, 'S21-a-impago2').replace("'aprobado'", "'pendiente'")                 // "nuevo" pero sin pagar
    + ';' + web(RA, 'S21-a-impago3').replace("'nuevo'", "'pendiente_pago'"));            // estado_pago aprobado pero estado pendiente_pago
  
  const fila = async (ref) => (await db.query(`select * from public.pedidos where referencia = $1`, [ref])).rows[0];

  // ================= B. columnas y reglas =================
  {
    const w = await fila('S21-a-web'), m = await fila('S21-a-mos');
    prueba('B1 un pedido sin origen escrito (como los de la web) queda origen "web", sin forma de pago local ni creador', w.origen === 'web' && w.pago_local === null && w.creado_por === null, JSON.stringify(w));
    prueba('B2 un pedido de mostrador guarda su forma de pago y quien lo creo', m.origen === 'mostrador' && m.pago_local === 'efectivo' && m.creado_por === ids.cA, JSON.stringify(m));
    const bad = async (q) => { const r = await como('srv', q); return !r.ok && r.code === '23514'; };
    prueba('B3 un pedido de mostrador SIN forma de pago se rechaza (23514)', await bad(mostr(RA, 'S21-x1').replace(`'efectivo'`, 'null')));
    prueba('B4 un pedido web CON forma de pago local se rechaza (23514)', await bad(web(RA, 'S21-x2').replace('now())', `now())`).replace('pagado_en)', 'pagado_en, pago_local)').replace('now())', `now(), 'efectivo')`)));
    prueba('B5 una forma de pago inventada se rechaza (23514)', await bad(mostr(RA, 'S21-x3', 'bitcoin')));
    prueba('B6 un origen inventado se rechaza (23514)', await bad(mostr(RA, 'S21-x4').replace(`'mostrador'`, `'robot'`)));
    prueba('B5b "wompi" tampoco es una forma de pago local (23514): lo cobrado por Wompi nunca se hace pasar por pago en el local', await bad(mostr(RA, 'S21-x5', 'wompi')));
    prueba('B6b un origen inventado SIN forma de pago tambien se rechaza (23514): la regla del origen vale por si sola', await bad(web(RA, 'S21-x6').replace("'nuevo'", "'nuevo'").replace('pagado_en)', 'pagado_en, origen)').replace('now())', "now(), 'robot')")));
    for (const pago of ['transferencia', 'datafono']) {
      const r = await como('srv', mostr(RA, 'S21-ok-' + pago, pago));
      prueba('B7 la forma de pago "' + pago + '" se acepta', r.ok, JSON.stringify(r));
    }
  }

  // ================= C. R5: nadie con sesion inserta =================
  {
    const salidas = {};
    for (const q of ['dA', 'cA', 'kA', 'sa', 'anon']) salidas[q] = await como(q, web(RA, 'S21-ins-' + q));
    prueba('C1 ni el dueno, ni el cajero, ni la cocina, ni el superadmin, ni anon pueden insertar pedidos (42501)',
      Object.values(salidas).every((r) => !r.ok && r.code === '42501'), JSON.stringify(salidas));
    prueba('C2 ningun pedido se creo por esa via', (await db.query(`select count(*)::int n from public.pedidos where referencia like 'S21-ins-%'`)).rows[0].n === 0);
    const s = await como('srv', web(RA, 'S21-ins-srv'));
    prueba('C3 el servidor (llave de servicio) si inserta pedidos', s.ok, JSON.stringify(s));
    const insMostrador = await como('dA', mostr(RA, 'S21-ins-mos'));
    prueba('C4 el dueno tampoco puede fabricar un pedido de mostrador "pagado" por su cuenta (42501)', !insMostrador.ok && insMostrador.code === '42501', JSON.stringify(insMostrador));
  }

  // ================= D. R6: lista permitida =================
  {
    const prohibidas = [
      ['cliente_nombre', `'Otro'`], ['cliente_telefono', `'3111111111'`], ['indicaciones', `'x'`], ['direccion', `'x'`], ['barrio', `'x'`],
      ['wompi_ambiente', `'prod'`], ['pagado_en', 'null'], ['alerta_enviada', 'true'], ['notificacion_ok', 'true'], ['tipo_pedido', `'domicilio'`],
      ['origen', `'web'`], ['pago_local', `'datafono'`], ['creado_por', `'${ids.dB}'`], ['wompi_metodo_pago', `'NEQUI'`], ['distancia_km', '9'], ['lat', '1'], ['lng', '1'],
      ['fuera_de_cobertura', 'true'], ['ubicacion_sospechosa', `'x'`], ['barrio_detectado', `'x'`], ['token_seguimiento', `'x'`],
      ['total', '1'], ['subtotal', '1'], ['costo_domicilio', '1'], ['estado_pago', `'pendiente'`], ['items', `'[{"id":"x"}]'`], ['referencia', `'otra'`]
    ];
    for (const quien of ['dA', 'cA', 'kA']) {
      const malos = [];
      for (const [col, val] of prohibidas) {
        const r = await como(quien, `update public.pedidos set ${col} = ${val} where referencia = 'S21-a-mos'`);
        if (r.ok && r.n > 0) malos.push(col + ':ok'); else if (!r.ok && !['42501', '42703'].includes(r.code)) malos.push(col + ':' + r.code);
      }
      prueba('D1 (' + quien + ') ninguna de las ' + prohibidas.length + ' columnas fuera de la lista se puede cambiar con sesion', malos.length === 0, malos.join(', '));
    }
    const intacta = await fila('S21-a-mos');
    prueba('D2 el pedido de mostrador quedo igual tras todos los intentos', intacta.origen === 'mostrador' && intacta.pago_local === 'efectivo' && intacta.creado_por === ids.cA && intacta.cliente_nombre === 'Mostrador' && intacta.wompi_ambiente === null);
    const msg = await como('dA', `update public.pedidos set cliente_nombre = 'Otro' where referencia = 'S21-a-mos'`);
    prueba('D3 el rechazo dice en espanol que solo se cambia el estado y la impresion', /estado y los datos de impresion/.test(msg.error || ''), JSON.stringify(msg));

    const estados = {};
    for (const [quien, a] of [['kA', 'en_preparacion'], ['cA', 'listo'], ['dA', 'entregado']]) estados[quien] = await como(quien, `update public.pedidos set estado = '${a}' where referencia = 'S21-a-web'`);
    prueba('D4 la cocina, el cajero y el dueno SI cambian el estado del pedido', Object.values(estados).every((r) => r.ok && r.n === 1) && (await fila('S21-a-web')).estado === 'entregado', JSON.stringify(estados));
    const sinCambio = await como('dA', `update public.pedidos set cliente_nombre = cliente_nombre, estado = 'nuevo' where referencia = 'S21-a-web'`);
    prueba('D5 una actualizacion que reescribe una columna con el mismo valor (sin cambiarla) pasa, mientras cambie solo lo permitido', sinCambio.ok && sinCambio.n === 1, JSON.stringify(sinCambio));

    // funciones de impresion (corren con los permisos de quien llama y escriben impreso_en / reimpresiones / reimpreso_en)
    const [{ id: idMos }] = (await db.query(`select id from public.pedidos where referencia = 'S21-a-mos'`)).rows;
    const imp = await como('kA', `select public.reclamar_impresion(${idMos}) r`);
    const rei = await como('cA', `select public.registrar_reimpresion(${idMos}) r`);
    const despues = await fila('S21-a-mos');
    prueba('D6 reclamar_impresion y registrar_reimpresion siguen funcionando con sesion (escriben solo las marcas de impresion)',
      imp.ok && imp.rows[0].r === true && rei.ok && rei.rows[0].r === 1 && despues.impreso_en && despues.reimpresiones === 1, JSON.stringify([imp, rei]));

    // exentos
    const sv = await como('srv', `update public.pedidos set cliente_nombre = 'Servidor', alerta_enviada = true where referencia = 'S21-a-mos'`);
    const su = await como('sa', `update public.pedidos set indicaciones = 'superadmin', pago_local = 'datafono', creado_por = null where referencia = 'S21-a-mos'`);
    const suEstado = await como('sa', `update public.pedidos set estado = 'en_preparacion' where referencia = 'S21-a-mos'`);
    const despuesSu = await fila('S21-a-mos');
    prueba('D7 el servidor puede cambiar cualquier columna; el superadmin con sesion NO reescribe una venta (42501) pero si cambia su estado',
      sv.ok && sv.n === 1 && !su.ok && su.code === '42501' && suEstado.ok && suEstado.n === 1 && despuesSu.pago_local === 'efectivo' && despuesSu.creado_por === ids.cA && despuesSu.indicaciones !== 'superadmin', JSON.stringify([sv, su, suEstado]));

    // un pedido NO PAGADO no se mueve con sesion (revision Opus A1): pasarlo a "nuevo" lo haria salir como PAGADO sin que nadie pagara
    const ataques = [];
    for (const ref of ['S21-a-impago', 'S21-a-impago2', 'S21-a-impago3']) {
      for (const quien of ['kA', 'cA', 'dA', 'sa']) {
        for (const sentencia of [`estado = 'en_preparacion'`, `estado = 'cancelado'`, `estado_pago = 'aprobado'`, `impreso_en = now()`]) {
          const r = await como(quien, `update public.pedidos set ${sentencia} where referencia = '${ref}'`);
          if (r.ok || r.code !== '42501') ataques.push(ref + ':' + quien + ':' + sentencia + ':' + (r.ok ? 'ok' : r.code));
        }
      }
    }
    const [{ id: idImpago }] = (await db.query(`select id from public.pedidos where referencia = 'S21-a-impago'`)).rows;
    const reimp = await como('cA', `select public.registrar_reimpresion(${idImpago}) r`);
    const sinPagar = await fila('S21-a-impago');
    prueba('D11 con sesion (cocina, cajero, dueno, superadmin) un pedido sin pagar no cambia de estado ni se marca pagado ni se imprime (42501)',
      ataques.length === 0 && (await fila('S21-a-impago2')).estado === 'nuevo' && (await fila('S21-a-impago3')).estado === 'pendiente_pago' && sinPagar.estado === 'pendiente_pago' && sinPagar.estado_pago === 'pendiente' && sinPagar.impreso_en === null && (!reimp.ok || reimp.rows[0].r == null || reimp.rows[0].r === 0) && sinPagar.reimpresiones === 0,
      ataques.join(', ') + ' ' + JSON.stringify([sinPagar.estado, sinPagar.estado_pago, reimp]));
    const srvPaga = await como('srv', `update public.pedidos set estado = 'nuevo', estado_pago = 'aprobado' where referencia = 'S21-a-impago'`);
    prueba('D12 el servidor (el webhook de Wompi) SI pasa un pedido a pagado y "nuevo"', srvPaga.ok && srvPaga.n === 1 && (await fila('S21-a-impago')).estado === 'nuevo', JSON.stringify(srvPaga));

    // otro restaurante / sin membresia / anon: nada
    const ajeno = await como('dB', `update public.pedidos set estado = 'cancelado' where referencia = 'S21-a-mos'`);
    const sin = await como('sin', `update public.pedidos set estado = 'cancelado' where referencia = 'S21-a-mos'`);
    const an = await como('anon', `update public.pedidos set estado = 'cancelado' where referencia = 'S21-a-mos'`);
    prueba('D8 el dueno de B, alguien sin membresia y anon no cambian ni el estado de un pedido de A',
      ajeno.ok && ajeno.n === 0 && sin.ok && sin.n === 0 && (!an.ok || an.n === 0) && (await fila('S21-a-mos')).estado !== 'cancelado', JSON.stringify([ajeno, sin, an]));
    const mover = await como('dA', `update public.pedidos set restaurante_id = '${RB}' where referencia = 'S21-a-mos'`);
    prueba('D9 un pedido no se puede mover a otro restaurante con sesion', !mover.ok && (await fila('S21-a-mos')).restaurante_id === RA, JSON.stringify(mover));
    const mal = await como('dA', `update public.pedidos set estado = 'inventado' where referencia = 'S21-a-mos'`);
    prueba('D10 un estado inventado sigue rechazado (la politica de update y su limite no cambiaron)', !mal.ok, JSON.stringify(mal));
  }

  // ================= E. la reversa devuelve el comportamiento anterior =================
  {
    const rr = await correr(db, REV21());
    const r = await como('dA', `update public.pedidos set cliente_nombre = 'Otro' where referencia = 'S21-a-web'`);
    const i = await como('cA', web(RA, 'S21-rev-ins'));
    prueba('E1 tras la reversa el dueno puede cambiar el nombre del cliente y el cajero insertar (como antes del 21) y las columnas siguen', todosOK(rr.rows) && r.ok && r.n === 1 && i.ok
      && (await fila('S21-a-mos')).pago_local === 'efectivo', JSON.stringify([rr.error, r, i]));
    const rp = await correr(db, SQL21());
    prueba('E2 volver a poner el 21 con pedidos de mostrador existentes funciona y los respeta', todosOK(rp.rows) && (await fila('S21-a-mos')).origen === 'mostrador', rp.error || malas(rp.rows));
  }

  for (const r of resultados) console.log(`  ${r.ok ? 'PASA ' : 'FALLA'}  ${r.nombre}${r.ok ? '' : '\n          -> ' + r.info}`);
  const fallas = resultados.filter((r) => !r.ok).length;
  console.log(`\n${resultados.length - fallas} PASAN, ${fallas} FALLAN. (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  process.exitCode = fallas ? 1 : 0;
  setTimeout(() => process.exit(), 1500).unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
