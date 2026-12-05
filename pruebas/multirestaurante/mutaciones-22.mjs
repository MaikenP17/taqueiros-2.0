/* =============================================================
   REVISION POR MUTACION DEL SQL 22 (solo el dueno cancela una venta de mostrador, docs seccion 27.8)

     node pruebas/multirestaurante/mutaciones-22.mjs                  todas
     node pruebas/multirestaurante/mutaciones-22.mjs --solo="rastro"  solo las que casen

   Rompe A PROPOSITO, una por una, cada regla de supabase/22-cancelar-mostrador-solo-dueno.sql en una copia temporal y corre
   sql22.mjs (con SQL22_ARCHIVO apuntando a la copia) y exige que ALGUNA prueba falle. Una que sobrevive es una regla sin prueba.
   Sale con codigo 1 si alguna no equivalente sobrevive.
============================================================= */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const solo = (process.argv.find((a) => a.startsWith('--solo=')) || '').slice(7);
const SQL = fs.readFileSync(path.join(RAIZ, 'supabase', '22-cancelar-mostrador-solo-dueno.sql'), 'utf8').replace(/\r\n/g, '\n');

const M = [];
const m = (nombre, viejo, nuevo, extra = {}) => M.push({ nombre, viejo, nuevo, ...extra });

m('CONTROL (sin cambios)', 'set local lock_timeout', 'set local lock_timeout', { control: true });
// la regla del dueno
m('regla: nadie queda bloqueado (la regla se apaga)', "if old.origen = 'mostrador' and public.rol_en(old.restaurante_id) is distinct from 'dueno' then", 'if false then');
m('regla: se bloquea solo a quien no tiene rol (el cajero pasa)', "public.rol_en(old.restaurante_id) is distinct from 'dueno'", 'public.rol_en(old.restaurante_id) is null');
m('regla: tambien se bloquea al dueno', "public.rol_en(old.restaurante_id) is distinct from 'dueno'", 'true');
m('regla: tambien se bloquea a los pedidos de la web', "if old.origen = 'mostrador' and public.rol_en", 'if public.rol_en');
m('regla: el origen se lee del valor nuevo', "if old.origen = 'mostrador' and public.rol_en", "if new.origen = 'mostrador' and public.rol_en",
  { equivalente: 'origen no se puede cambiar con sesion (lista permitida del 21), asi que old y new valen lo mismo' });
m('regla: el rol se toma de new.restaurante_id', 'public.rol_en(old.restaurante_id)', 'public.rol_en(new.restaurante_id)',
  { equivalente: 'restaurante_id no se puede cambiar con sesion (trigger de restaurante inmutable y lista permitida)' });
m('regla: solo se vigila cancelar (reabrir queda libre)', "if (new.estado = 'cancelado') is distinct from (old.estado = 'cancelado') then", "if new.estado = 'cancelado' then");
m('regla: solo se vigila reabrir (cancelar queda libre)', "if (new.estado = 'cancelado') is distinct from (old.estado = 'cancelado') then", "if old.estado = 'cancelado' then");
m('regla: la exencion del servidor desaparece', "if public.es_servidor() then\n      return new;\n    end if;", 'null;');
// el rastro
m('rastro: cancelado_por queda vacio', 'new.cancelado_por := (select auth.uid());', 'new.cancelado_por := null;');
m('rastro: cancelado_por guarda un id fijo', 'new.cancelado_por := (select auth.uid());', "new.cancelado_por := '00000000-0000-4000-8000-000000000001';");
m('rastro: cancelado_en no se guarda', 'new.cancelado_en  := now();', 'null;');
m('rastro: cancelado_en guarda una fecha fija', 'new.cancelado_en  := now();', "new.cancelado_en  := timestamptz '2000-01-01';");
m('rastro: tambien se escribe al reabrir', "      if new.estado = 'cancelado' then\n        new.cancelado_por", '      if true then\n        new.cancelado_por');
m('rastro: solo se guarda en ventas de mostrador', "      if new.estado = 'cancelado' then\n        new.cancelado_por", "      if new.estado = 'cancelado' and old.origen = 'mostrador' then\n        new.cancelado_por");
m('rastro: se guarda aunque el servidor no cancelo', "    if public.es_servidor() then\n      return new;\n    end if;", "    if public.es_servidor() then\n      new.cancelado_por := (select auth.uid());\n      return new;\n    end if;",
  { equivalente: 'con la llave de servicio auth.uid() es null: no hay usuario que guardar, queda igual' });
m('rastro: se puede escribir a mano (la funcion propia ya no lo vigila)', "if new.cancelado_por is distinct from old.cancelado_por or new.cancelado_en is distinct from old.cancelado_en then", 'if false then');
// el orden y el no tocar lo del 21
m('trigger: corre antes de pedidos_limitar_rol (hace rechazar a la cocina)', 'pedidos_regla_cancelacion', 'pedidos_aaa_regla_cancelacion',
  { varias: true });
m('trigger: se crea despues del update (no antes)', 'before update on public.pedidos\n    for each row execute function public.regla_cancelacion_pedido();', 'after update on public.pedidos\n    for each row execute function public.regla_cancelacion_pedido();');
m('trigger: por sentencia en vez de por fila', 'before update on public.pedidos\n    for each row execute function public.regla_cancelacion_pedido();', 'before update on public.pedidos\n    for each statement execute function public.regla_cancelacion_pedido();');
// seguridad de la funcion
m('funcion: execute abierto a authenticated', 'revoke all on function public.regla_cancelacion_pedido() from public, anon, authenticated;', 'revoke all on function public.regla_cancelacion_pedido() from public, anon;',
  { equivalente: 'en el simulador authenticated no recibe permisos por defecto (en Supabase real si); la comprobacion 6 del propio SQL lo vigila al aplicarlo en la base real' });
m('funcion: sin search_path vacio', "  set search_path = ''\n  as $f$", '  as $f$');
m('funcion: con security definer', "  set search_path = ''\n  as $f$", "  security definer\n  set search_path = ''\n  as $f$");
m('columnas: cancelado_por no acepta nulo', 'add column if not exists cancelado_por uuid,', 'add column if not exists cancelado_por uuid not null default gen_random_uuid(),');
m('comprobaciones: ya no vigila que la funcion del 21 quede igual', "(select coalesce(md5(p.prosrc), '') = (select huella from _mr22_fun21)", "(select true or coalesce(md5(p.prosrc), '') = (select huella from _mr22_fun21)",
  { equivalente: 'es una comprobacion de seguridad del propio SQL al aplicarlo; la prueba A3 verifica lo mismo desde afuera' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mr22-'));
let sobreviven = [], detectadas = 0, equivalentes = [], errores = [];
for (const mu of M) {
  if (solo && !mu.nombre.includes(solo) && !mu.control) continue;
  const n = SQL.split(mu.viejo).length - 1;
  if (n < 1) { errores.push(`${mu.nombre}: no encuentra el texto`); console.log(`  ERROR  ${mu.nombre}`); continue; }
  if (n > 1 && !mu.varias) { errores.push(`${mu.nombre}: el texto aparece ${n} veces`); console.log(`  ERROR  ${mu.nombre} (aparece ${n} veces)`); continue; }
  const t = SQL.split(mu.viejo).join(mu.nuevo);
  const archivo = path.join(tmp, 'm.sql');
  fs.writeFileSync(archivo, t);
  const r = spawnSync(process.execPath, [path.join(RAIZ, 'pruebas', 'multirestaurante', 'sql22.mjs')], { env: { ...process.env, SQL22_ARCHIVO: archivo }, encoding: 'utf8', timeout: 240000 });
  const fallo = r.status !== 0;
  if (mu.control) { console.log(`CONTROL: ${fallo ? 'FALLA (la copia no corre limpia)' : 'pasa'}`); if (fallo) { console.log((r.stdout || '').slice(-1500)); process.exit(2); } continue; }
  if (fallo) { detectadas++; const f = (r.stdout.split('\n').find((l) => /FALLA/.test(l)) || (r.stderr || '').split('\n')[0] || '').trim(); console.log(`  DETECTADA  ${mu.nombre}\n      ${f.slice(0, 140)}`); }
  else if (mu.equivalente) { equivalentes.push(mu.nombre); console.log(`  EQUIVALENTE  ${mu.nombre}`); }
  else { sobreviven.push(mu.nombre); console.log(`  SOBREVIVE  ${mu.nombre}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nDETECTADAS: ${detectadas}   EQUIVALENTES: ${equivalentes.length}   SOBREVIVEN: ${sobreviven.length}   ERRORES: ${errores.length}`);
sobreviven.forEach((s) => console.log('  - SOBREVIVE: ' + s)); errores.forEach((s) => console.log('  - ERROR: ' + s));
process.exitCode = sobreviven.length || errores.length ? 1 : 0;
