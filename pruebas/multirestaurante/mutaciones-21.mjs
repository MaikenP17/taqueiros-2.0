/* =============================================================
   REVISION POR MUTACION DEL SQL 21 (pedidos de mostrador, docs seccion 27)

     node pruebas/multirestaurante/mutaciones-21.mjs                  todas
     node pruebas/multirestaurante/mutaciones-21.mjs --solo="R6"      solo las que casen

   Rompe A PROPOSITO, una por una, cada regla de supabase/21-pedidos-mostrador.sql en una copia temporal y corre
   sql21.mjs (con SQL21_ARCHIVO apuntando a la copia) y exige que ALGUNA prueba falle. Una que sobrevive es una regla sin prueba.
   Sale con codigo 1 si alguna no equivalente sobrevive.
============================================================= */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const solo = (process.argv.find((a) => a.startsWith('--solo=')) || '').slice(7);
const SQL = fs.readFileSync(path.join(RAIZ, 'supabase', '21-pedidos-mostrador.sql'), 'utf8').replace(/\r\n/g, '\n');

const M = [];
const m = (nombre, viejo, nuevo, extra = {}) => M.push({ nombre, viejo, nuevo, ...extra });

m('CONTROL (sin cambios)', 'set local lock_timeout', 'set local lock_timeout', { control: true });
// columnas y reglas
m('origen: sin valor por defecto web', "add column if not exists origen     text not null default 'web',", 'add column if not exists origen     text not null,');
m('origen: acepta cualquier texto', "check (origen in ('web', 'mostrador'));", 'check (origen is not null);');
m('pago_local: acepta cualquier texto', "check (pago_local is null or pago_local in ('efectivo', 'transferencia', 'datafono'));", 'check (true);');
m('pago_local: se permite wompi como forma de pago local', "in ('efectivo', 'transferencia', 'datafono'));", "in ('efectivo', 'transferencia', 'datafono', 'wompi'));");
m('mostrador: ya no exige forma de pago (ni la prohibe a lo web)', 'check ((origen = \'mostrador\') = (pago_local is not null));', 'check (true);');
m('mostrador: lo web puede traer forma de pago', 'check ((origen = \'mostrador\') = (pago_local is not null));', 'check (origen = \'mostrador\' or pago_local is null or true);');
// R5
m('R5: se deja la politica de insert del navegador', '  drop policy if exists mr_pedidos_insert on public.pedidos;\nexception', '  null;\nexception');
// R6
m('R6: el trigger no se crea', '  create trigger pedidos_limitar_columnas\n    before update on public.pedidos\n    for each row execute function public.limitar_columnas_pedido();', '  null;');
m('R6: el trigger solo mira los INSERT (no los UPDATE)', 'before update on public.pedidos', 'before insert on public.pedidos');
m('R6: el servidor ya no esta exento', 'if public.es_servidor() then\n      return new;', 'if false then\n      return new;');
m('R6: el superadmin con sesion queda exento (M2)', 'if public.es_servidor() then\n      return new;', 'if public.es_servidor() or (select public.es_superadmin()) then\n      return new;');
m('R6: todos estan exentos', 'if public.es_servidor() then\n      return new;', 'if true then\n      return new;');
m('R6: se puede tocar un pedido sin pagar (A1: estado_pago)', "if old.estado_pago is distinct from 'aprobado' or old.estado = 'pendiente_pago' then", "if old.estado = 'pendiente_pago' then");
m('R6: se puede tocar un pedido pendiente_pago ya aprobado a medias (A1: estado)', "if old.estado_pago is distinct from 'aprobado' or old.estado = 'pendiente_pago' then", "if old.estado_pago is distinct from 'aprobado' then");
m('R6: el guardia de pedidos sin pagar no existe', "if old.estado_pago is distinct from 'aprobado' or old.estado = 'pendiente_pago' then", 'if false then');
m('R6: el guardia de impagos da otro error (no 42501)', "raise exception 'Este pedido no esta pagado: no se puede modificar'\n        using errcode = '42501';", "raise exception 'Este pedido no esta pagado: no se puede modificar'\n        using errcode = 'P0001';");
m('R6: se permite cambiar el cliente', "array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en']", "array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en', 'cliente_nombre']");
m('R6: se permite cambiar el total', "array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en']", "array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en', 'total']");
m('R6: se permite cambiar la forma de pago local', "array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en']", "array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en', 'pago_local']");
m('R6: el estado ya no se puede cambiar (rompe el panel)', "array['estado', 'estado_cambiado_en',", "array['estado_cambiado_en',");
m('R6: la impresion ya no se puede marcar (rompe el panel)', "'impreso_en', 'reimpresiones', 'reimpreso_en']", "'reimpresiones', 'reimpreso_en']");
m('R6: la comparacion ignora todo', 'if (to_jsonb(new) - permitidas) is distinct from (to_jsonb(old) - permitidas) then', 'if false then');
m('R6: un error distinto al permiso (cualquiera pasa por 42501)', "using errcode = '42501';", "using errcode = 'P0001';");
m('R6: la funcion la puede ejecutar cualquiera', 'revoke all on function public.limitar_columnas_pedido() from public, anon, authenticated;', '-- sin revoke');
m('R6: la funcion pasa a SECURITY DEFINER', "  set search_path = ''\n  as $f$\n  declare\n    permitidas", "  security definer\n  set search_path = ''\n  as $f$\n  declare\n    permitidas");
// comprobaciones del propio SQL
m('el SQL no se detiene si falta el SQL 20', "if to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null then faltan := faltan || 'funcion mis_restaurantes_con_modulo (SQL 20)'; end if;", 'null;');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr21-'));
let sobreviven = [], detectadas = 0, equivalentes = [], errores = [];
for (const mu of M) {
  if (solo && !mu.nombre.includes(solo) && !mu.control) continue;
  const n = SQL.split(mu.viejo).length - 1;
  if (n < 1) { errores.push(`${mu.nombre}: no encuentra el texto`); console.log(`  ERROR  ${mu.nombre}`); continue; }
  let t = SQL.split(mu.viejo).join(mu.nuevo);
  const archivo = path.join(tmp, 'm.sql');
  fs.writeFileSync(archivo, t);
  const r = spawnSync(process.execPath, [path.join(RAIZ, 'pruebas', 'multirestaurante', 'sql21.mjs')], { env: { ...process.env, SQL21_ARCHIVO: archivo }, encoding: 'utf8', timeout: 240000 });
  const fallo = r.status !== 0;
  if (mu.control) { console.log(`CONTROL: ${fallo ? 'FALLA (la copia no corre limpia)' : 'pasa'}`); if (fallo) { console.log((r.stdout || '').slice(-1500)); process.exit(2); } continue; }
  if (fallo) { detectadas++; const f = (r.stdout.split('\n').find((l) => /FALLA/.test(l)) || '').trim(); console.log(`  DETECTADA  ${mu.nombre}\n      ${f.slice(0, 140)}`); }
  else if (mu.equivalente) { equivalentes.push(mu.nombre); console.log(`  EQUIVALENTE  ${mu.nombre}`); }
  else { sobreviven.push(mu.nombre); console.log(`  SOBREVIVE  ${mu.nombre}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nDETECTADAS: ${detectadas}   EQUIVALENTES: ${equivalentes.length}   SOBREVIVEN: ${sobreviven.length}   ERRORES: ${errores.length}`);
sobreviven.forEach((s) => console.log('  - SOBREVIVE: ' + s)); errores.forEach((s) => console.log('  - ERROR: ' + s));
process.exitCode = sobreviven.length || errores.length ? 1 : 0;
