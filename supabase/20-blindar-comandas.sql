-- =============================================================
-- RIVO / TAQUEIROS 2.0 — BLINDAR LOS PEDIDOS SEGUN EL MODULO "comandas"  (SQL 20)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- ANTES DE CORRERLO
--   * Los SQL 10 a 13 ya deben estar aplicados (usa es_superadmin, rol_en y las politicas mr_pedidos_*).
--   * Haz el respaldo:  node supabase/exportar-respaldo.mjs   y copia la carpeta respaldos fuera del repo.
--   * Aplicalo FUERA del horario de servicio: cambiar las politicas bloquea un instante la tabla pedidos (hasta 20 s
--     si una consulta larga la tiene ocupada) y los pedidos que entran esperarian.
--
-- QUE HACE  (docs seccion 25.2 y 26)
--   Hasta ahora el modulo "comandas" solo escondia la pantalla del panel. Un usuario con sesion (por ejemplo el
--   dueno de un restaurante Basico) podia seguir leyendo y escribiendo los pedidos de SU restaurante llamando a la
--   base directamente. Este SQL cierra eso:
--     1. Crea  public.mis_restaurantes_con_modulo(modulo)  ->  conjunto de ids: los restaurantes donde quien pregunta es
--        miembro ACTIVO y que tienen ese modulo activo. Un modulo esta activo salvo que este EXPLICITAMENTE en false
--        (la misma regla del servidor y del sitio). Es una funcion normal (sin SECURITY DEFINER, search_path vacio, sin
--        EXECUTE para anon ni PUBLIC): solo ve lo que la RLS ya le deja ver a quien pregunta, asi que no puede filtrar
--        modulos de restaurantes ajenos. Se usa como  restaurante_id in (select ...):  Postgres lo calcula UNA vez por
--        consulta (no por fila), asi el historial no se vuelve lento con muchos pedidos (medido: ~12 ms con 20.000
--        pedidos; la version "por fila" tardaba ~4.600 ms).
--     2. Recrea las 4 politicas de public.pedidos (select, insert, update, delete) con EXACTAMENTE las mismas reglas de
--        antes, mas esta condicion para quien NO es superadmin:
--            restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))
--   El superadmin queda exento (puede mirar y arreglar cualquier restaurante).
--
-- QUE NO CAMBIA
--   * Ningun dato. Los restaurantes con "comandas" encendido (The Northe Burgers, planes Completo y Solo comandas)
--     se comportan IGUAL: la regla es "activo salvo false".
--   * El servidor (llave de servicio) no pasa por estas politicas: crear-pedido, webhook, reembolso y cron siguen igual.
--   * Las funciones del panel (reclamar_impresion, registrar_reimpresion...) corren con los permisos de quien llama,
--     asi que SI pasan por estas politicas: un restaurante sin "comandas" recibe 42501 en ellas. La unica funcion
--     especial del panel, config_jornada, solo devuelve la hora de corte, no pedidos.
--   * Siguen publicas a proposito seguimiento(token) y buscar_mis_pedidos(telefono, total): piden un token o
--     telefono+total y tienen limite de intentos. Un restaurante Basico no genera pedidos, asi que no hay nada que ver.
--   * Realtime: INSERT y UPDATE respetan estas politicas. Los eventos DELETE de Supabase no se filtran por RLS (solo
--     traen el id); eso ya era asi antes de este SQL.
--
-- AVISO
--   * NUNCA vuelvas a correr el SQL 10 despues de este: borra todas las politicas y las recrea SIN el modulo. Si alguna
--     vez hay que repetirlo, corre el 20 otra vez despues.
--
-- SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO: va dentro de una transaccion. Si cualquier paso o comprobacion
-- falla, TODO se revierte. Para deshacerlo: supabase/20-revertir.sql (deja las politicas EXACTAMENTE como estaban).
--
-- SI ALGO FALLA
--   * Los bloques "do $do$" repiten el error asi:  MR paso <paso>: <mensaje> [elemento: <objeto>]
--   * Si fallan las comprobaciones finales, el error dice "LA MIGRACION 20 SE REVIRTIO" y las lista.
--
-- Al final devuelve una fila por comprobacion: OK o FALLA (esperadas: 11 filas, todas OK).
-- =============================================================

begin;

set local lock_timeout = '20s';


-- =============================================================
-- >>> PASO 0) PRECONDICIONES
-- =============================================================
do $do$
declare
  v_paso constant text := '0 precondiciones';
  v_item text := '';
  faltan text[] := '{}';
  f text;
  p text;
begin
  foreach f in array array['public.es_superadmin()', 'public.rol_en(uuid)'] loop
    v_item := f;
    if to_regprocedure(f) is null then faltan := faltan || ('funcion ' || f); end if;
  end loop;
  if to_regclass('public.pedidos') is null then faltan := faltan || 'tabla public.pedidos'; end if;
  if to_regclass('public.restaurantes') is null then faltan := faltan || 'tabla public.restaurantes'; end if;
  if to_regclass('public.miembros') is null then faltan := faltan || 'tabla public.miembros'; end if;

  foreach p in array array['mr_pedidos_select', 'mr_pedidos_insert', 'mr_pedidos_update', 'mr_pedidos_delete'] loop
    v_item := p;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = p) then
      faltan := faltan || ('politica ' || p);
    end if;
  end loop;

  if array_length(faltan, 1) > 0 then
    raise exception 'Faltan cosas de los SQL 10 a 13. Corrigelo primero: %', array_to_string(faltan, '; ');
  end if;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

-- Huella de los datos: no deben cambiar (solo una huella, nunca se muestra ningun valor).
drop table if exists pg_temp._mr20_antes;
create temp table _mr20_antes as
select 'pedidos'::text as tabla, count(*)::bigint as filas, md5(coalesce(string_agg(t::text, '|' order by t.id), '')) as huella from public.pedidos t
union all select 'restaurantes', count(*), md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.restaurantes t;


-- =============================================================
-- >>> PASO 1) LA FUNCION mis_restaurantes_con_modulo
-- =============================================================
do $do$
declare
  v_paso constant text := '1 funcion';
  v_item text := 'public.mis_restaurantes_con_modulo';
begin
  create or replace function public.mis_restaurantes_con_modulo(p_modulo text)
  returns setof uuid
  language sql
  stable
  set search_path = ''
  as $f$
    select r.id
    from public.miembros m
    join public.restaurantes r on r.id = m.restaurante_id
    where m.user_id = (select auth.uid())
      and m.activo
      and r.modulos -> p_modulo is distinct from 'false'::jsonb;
  $f$;

  revoke all on function public.mis_restaurantes_con_modulo(text) from public, anon;
  grant execute on function public.mis_restaurantes_con_modulo(text) to authenticated, service_role;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 2) LAS 4 POLITICAS DE pedidos (mismas reglas + el modulo)
-- =============================================================
do $do$
declare
  v_paso constant text := '2 politicas';
  v_item text := '';
begin
  v_item := 'mr_pedidos_select'; drop policy if exists mr_pedidos_select on public.pedidos;
  create policy mr_pedidos_select on public.pedidos for select to authenticated
    using ((select public.es_superadmin())
           or restaurante_id in (select public.mis_restaurantes_con_modulo('comandas')));

  v_item := 'mr_pedidos_insert'; drop policy if exists mr_pedidos_insert on public.pedidos;
  create policy mr_pedidos_insert on public.pedidos for insert to authenticated
    with check ((select public.es_superadmin())
                or ((select public.rol_en(restaurante_id)) in ('dueno', 'cajero')
                    and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))));

  v_item := 'mr_pedidos_update'; drop policy if exists mr_pedidos_update on public.pedidos;
  create policy mr_pedidos_update on public.pedidos for update to authenticated
    using ((select public.es_superadmin())
           or ((select public.rol_en(restaurante_id)) in ('dueno', 'cajero', 'cocina')
               and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))))
    with check (
      ((select public.es_superadmin())
       or ((select public.rol_en(restaurante_id)) in ('dueno', 'cajero', 'cocina')
           and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))))
      and estado in ('nuevo', 'en_preparacion', 'listo', 'entregado', 'cancelado')
    );

  v_item := 'mr_pedidos_delete'; drop policy if exists mr_pedidos_delete on public.pedidos;
  create policy mr_pedidos_delete on public.pedidos for delete to authenticated
    using ((select public.es_superadmin())
           or ((select public.rol_en(restaurante_id)) = 'dueno' and estado_pago <> 'aprobado'
               and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))));
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 3) COMPROBACIONES
-- =============================================================
drop table if exists pg_temp._mr20_verif;
create temp table _mr20_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('la funcion mis_restaurantes_con_modulo existe, es normal (SIN security definer), stable y con search_path vacio',
    (select not p.prosecdef and p.provolatile = 's' and 'search_path=""' = any(p.proconfig) and p.proretset
       from pg_proc p where p.oid = to_regprocedure('public.mis_restaurantes_con_modulo(text)')),
    null),
  ('mis_restaurantes_con_modulo: SIN execute para anon ni PUBLIC',
    not has_function_privilege('anon', 'public.mis_restaurantes_con_modulo(text)', 'execute')
      and not has_function_privilege('public', 'public.mis_restaurantes_con_modulo(text)', 'execute'),
    null),
  ('mis_restaurantes_con_modulo: con execute para authenticated y service_role',
    has_function_privilege('authenticated', 'public.mis_restaurantes_con_modulo(text)', 'execute')
      and has_function_privilege('service_role', 'public.mis_restaurantes_con_modulo(text)', 'execute'),
    null),
  ('pedidos tiene EXACTAMENTE las 4 politicas mr_pedidos_* (select, insert, update, delete)',
    (select count(*) = 4 and bool_and(policyname in ('mr_pedidos_select','mr_pedidos_insert','mr_pedidos_update','mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'pedidos')),
  ('las 4 politicas son solo para authenticated',
    (select bool_and(roles = '{authenticated}') from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    null),
  ('CADA una de las 4 politicas llama a mis_restaurantes_con_modulo',
    (select bool_and(coalesce(qual, '') || coalesce(with_check, '') like '%mis_restaurantes_con_modulo%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'pedidos'
       and coalesce(qual, '') || coalesce(with_check, '') not like '%mis_restaurantes_con_modulo%')),
  ('las 4 politicas siguen exentando al superadmin',
    (select bool_and(coalesce(qual, '') || coalesce(with_check, '') like '%es_superadmin%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    null),
  ('insert, update y delete siguen exigiendo rol (dueno/cajero, dueno/cajero/cocina, dueno)',
    (select bool_and(coalesce(qual, '') || coalesce(with_check, '') like '%rol_en%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos' and cmd in ('INSERT', 'UPDATE', 'DELETE')),
    null),
  ('RLS sigue encendida en pedidos',
    (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass),
    null),
  ('ninguna fila de pedidos ni de restaurantes cambio',
    not exists (select 1 from _mr20_antes a
                join (select 'pedidos'::text as tabla, count(*)::bigint as filas, md5(coalesce(string_agg(t::text, '|' order by t.id), '')) as huella from public.pedidos t
                      union all select 'restaurantes', count(*), md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.restaurantes t) d on d.tabla = a.tabla
                where d.filas <> a.filas or d.huella <> a.huella),
    null),
  ('informativo: restaurantes con comandas apagada explicitamente (quedaran sin acceso a sus pedidos)',
    true,
    (select count(*)::text from public.restaurantes r where r.modulos -> 'comandas' is not distinct from 'false'::jsonb))
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion || coalesce(' [' || detalle || ']', ''), E'\n  - ' order by orden)
    into malas
  from _mr20_verif where not coalesce(ok, false);

  if malas is not null then
    raise exception E'LA MIGRACION 20 SE REVIRTIO (no se cambio nada). Fallaron estas comprobaciones:\n  - %', malas;
  end if;
end
$do$;

notify pgrst, 'reload schema';

commit;

-- Resultado: una fila por comprobacion. Todas deben decir OK.
select orden,
       verificacion,
       case when coalesce(ok, false) then 'OK' else 'FALLA' end as estado,
       detalle
from _mr20_verif
order by orden;
