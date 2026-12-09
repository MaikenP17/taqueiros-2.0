
-- =============================================================
-- RIVO / TAQUEIROS 2.0 — CERRAR DOS HUECOS DEL SUPERADMIN SIN VERIFICACION EN DOS PASOS  (SQL 23)  (hallazgos H2 y H3, docs 27.8)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- ANTES DE CORRERLO
--   * Los SQL 10 a 13, 20, 21 y 22 ya deben estar aplicados.
--   * Haz el respaldo:  node supabase/exportar-respaldo.mjs   y copia la carpeta respaldos fuera del repo.
--     (Siempre sale 1 problema con auditoria_superadmin: es a proposito, esa tabla nadie la puede leer.)
--   * Orden: este SQL va DESPUES del 22. NO vuelvas a correr el SQL 10 ni el SQL 20 despues de este: devolverian el hueco.
--   * No hay que subir codigo: ninguna pantalla ni funcion del servidor usa lo que se cierra aqui.
--
-- QUE HACE
--   La verificacion en dos pasos (aal2) del superadmin solo la exige el servidor (api/superadmin.js); las politicas de la base
--   (es_superadmin()) no la miran. Por eso, con sesion de navegador un superadmin que NO haya hecho la verificacion todavia podia:
--     H2  borrar una venta ya cobrada (la politica mr_pedidos_delete le dejaba borrar cualquier pedido, sin rastro).
--         AHORA: con sesion NADIE borra un pedido cuyo pago esta aprobado ni uno cuyo pago esta en curso (pendiente: un borrado
--         ahi haria que el webhook de Wompi no encontrara el pedido ya cobrado). El superadmin sale de esta politica (el borrado
--         lo hace el servidor). El dueno (con el modulo comandas contratado) solo borra pedidos con pago rechazado, con error o anulado.
--     H3  hacerse miembro o dueno de un restaurante escribiendo directo en la tabla miembros (mr_miembros_insert / update / delete).
--         AHORA: con sesion NADIE escribe en miembros desde el navegador. Las altas, cambios y bajas de personal las hace el
--         servidor (llave secreta; la pantalla de superadmin y el panel ya trabajan asi), que si exige la verificacion en dos pasos.
--         Leer sigue igual (cada quien ve sus filas; el superadmin ve todas).
--
-- QUE NO CAMBIA
--   * Ningun dato. Ninguna otra politica. El servidor (llave de servicio) sigue pudiendo todo: reembolsos, borrar-restaurante-prueba,
--     alta y baja de usuarios desde la pantalla de superadmin.
--   * Ninguna pantalla borra pedidos: lo que cambia aqui solo afecta a quien escriba directo a la base con su sesion.
--   * Queda ABIERTO a proposito (mejora futura): las demas escrituras del superadmin con sesion (restaurantes, menu, tarifas...)
--     tampoco exigen aal2. Se cierra de una vez haciendo que es_superadmin() exija el claim aal2 del token.
--
-- SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO: va dentro de una transaccion. Si cualquier paso o comprobacion
-- falla, TODO se revierte. Para deshacerlo: supabase/23-revertir.sql.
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
begin
  v_item := 'tablas';
  if to_regclass('public.pedidos') is null then faltan := faltan || 'tabla public.pedidos'; end if;
  if to_regclass('public.miembros') is null then faltan := faltan || 'tabla public.miembros'; end if;

  v_item := 'funciones';
  if to_regprocedure('public.es_superadmin()') is null then faltan := faltan || 'funcion es_superadmin (SQL 10)'; end if;
  if to_regprocedure('public.rol_en(uuid)') is null then faltan := faltan || 'funcion rol_en (SQL 10)'; end if;
  if to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null then faltan := faltan || 'funcion mis_restaurantes_con_modulo (SQL 20)'; end if;

  v_item := 'politicas';
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = 'mr_pedidos_delete') then
    faltan := faltan || 'politica mr_pedidos_delete (SQL 10 / 20)';
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'miembros' and policyname = 'mr_miembros_select') then
    faltan := faltan || 'politica mr_miembros_select (SQL 10)';
  end if;

  v_item := 'regla del SQL 22';
  if to_regprocedure('public.regla_cancelacion_pedido()') is null then faltan := faltan || 'funcion regla_cancelacion_pedido (SQL 22)'; end if;

  if array_length(faltan, 1) > 0 then
    raise exception 'Faltan cosas de los SQL 10 a 13 y 20 a 22. Corrigelo primero: %', array_to_string(faltan, '; ');
  end if;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

-- Huella de los datos: no deben cambiar. Solo una huella, nunca se muestra ningun valor.
drop table if exists pg_temp._mr23_antes;
create temp table _mr23_antes as
select (select count(*) from public.pedidos)::bigint as pedidos_filas,
       (select md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by t.id), '')) from public.pedidos t) as pedidos_huella,
       (select count(*) from public.miembros)::bigint as miembros_filas,
       (select md5(coalesce(string_agg(to_jsonb(m)::text, '|' order by m.user_id, m.restaurante_id), '')) from public.miembros m) as miembros_huella;


-- =============================================================
-- >>> PASO 1) H2: NADIE CON SESION BORRA UN PEDIDO COBRADO
-- =============================================================
do $do$
declare
  v_paso constant text := '1 borrar pedidos';
  v_item text := 'mr_pedidos_delete';
begin
  drop policy if exists mr_pedidos_delete on public.pedidos;
  create policy mr_pedidos_delete on public.pedidos for delete to authenticated
    using (
      estado_pago in ('rechazado', 'error', 'anulado')
      and (select public.rol_en(restaurante_id)) = 'dueno'
      and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))
    );
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 2) H3: NADIE CON SESION ESCRIBE EN MIEMBROS (lo hace el servidor)
-- =============================================================
do $do$
declare
  v_paso constant text := '2 miembros';
  v_item text := 'mr_miembros_insert';
begin
  drop policy if exists mr_miembros_insert on public.miembros;
  v_item := 'mr_miembros_update';
  drop policy if exists mr_miembros_update on public.miembros;
  v_item := 'mr_miembros_delete';
  drop policy if exists mr_miembros_delete on public.miembros;

  -- Defensa en profundidad: ademas de quitar las politicas, se quitan los permisos de escritura de la tabla (igual que con superadmins en
  -- el SQL 10). Asi una politica puesta por error desde el panel de Supabase tampoco reabre H3.
  v_item := 'permisos de miembros';
  revoke insert, update, delete on table public.miembros from authenticated;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 3) COMPROBACIONES
-- =============================================================
drop table if exists pg_temp._mr23_verif;
create temp table _mr23_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('mr_pedidos_delete existe, es de DELETE y solo para authenticated',
    (select count(*) = 1 and bool_and(cmd = 'DELETE' and roles = '{authenticated}')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = 'mr_pedidos_delete'),
    null),
  ('mr_pedidos_delete: solo el dueno con comandas y solo pago rechazado, con error o anulado (sin superadmin, sin aprobado ni pendiente)',
    (select count(*) = 1 and bool_and(qual like '%estado_pago%' and qual like '%rechazado%' and qual like '%error%' and qual like '%anulado%'
                                      and qual like '%dueno%' and qual like '%comandas%'
                                      and qual not like '%es_superadmin%' and qual not like '%aprobado%' and qual not like '%pendiente%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = 'mr_pedidos_delete'),
    (select qual from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = 'mr_pedidos_delete')),
  ('pedidos sigue con exactamente select, update y delete (sin politica de insert)',
    (select count(*) = 3 and bool_and(policyname in ('mr_pedidos_select', 'mr_pedidos_update', 'mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'pedidos')),
  ('miembros ya no tiene politicas de insert, update ni delete (nadie con sesion escribe)',
    not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'miembros'
                 and (policyname in ('mr_miembros_insert', 'mr_miembros_update', 'mr_miembros_delete') or cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL'))),
    (select string_agg(policyname || ':' || cmd, ', ') from pg_policies where schemaname = 'public' and tablename = 'miembros')),
  ('miembros conserva su politica de lectura mr_miembros_select (y solo esa)',
    (select count(*) = 1 and bool_and(policyname = 'mr_miembros_select' and cmd = 'SELECT')
       from pg_policies where schemaname = 'public' and tablename = 'miembros'),
    (select string_agg(policyname || ':' || cmd, ', ') from pg_policies where schemaname = 'public' and tablename = 'miembros')),
  ('authenticated ya no tiene permiso de insert, update ni delete sobre miembros (y conserva select)',
    not has_table_privilege('authenticated', 'public.miembros', 'insert') and not has_table_privilege('authenticated', 'public.miembros', 'update')
      and not has_table_privilege('authenticated', 'public.miembros', 'delete') and has_table_privilege('authenticated', 'public.miembros', 'select'),
    null),
  ('RLS sigue encendida en pedidos y en miembros',
    (select count(*) = 2 and bool_and(c.relrowsecurity) from pg_class c where c.oid in ('public.pedidos'::regclass, 'public.miembros'::regclass)),
    null),
  ('la regla de cancelacion del SQL 22 sigue activa (trigger pedidos_regla_cancelacion)',
    exists (select 1 from pg_trigger t where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_regla_cancelacion'
             and not t.tgisinternal and t.tgenabled <> 'D'),
    null),
  ('ninguna fila de pedidos cambio',
    (select a.pedidos_filas = (select count(*) from public.pedidos)
        and a.pedidos_huella = (select md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by t.id), '')) from public.pedidos t)
       from _mr23_antes a),
    null),
  ('ninguna fila de miembros cambio',
    (select a.miembros_filas = (select count(*) from public.miembros)
        and a.miembros_huella = (select md5(coalesce(string_agg(to_jsonb(m)::text, '|' order by m.user_id, m.restaurante_id), '')) from public.miembros m)
       from _mr23_antes a),
    null),
  ('las politicas de lectura de pedidos y de miembros no cambiaron de nombre ni de comando',
    (select count(*) = 2 from pg_policies
       where schemaname = 'public' and cmd = 'SELECT' and policyname in ('mr_pedidos_select', 'mr_miembros_select')),
    null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion || coalesce(' [' || detalle || ']', ''), E'\n  - ' order by orden)
    into malas
  from _mr23_verif where not coalesce(ok, false);

  if malas is not null then
    raise exception E'LA MIGRACION 23 SE REVIRTIO (no se cambio nada). Fallaron estas comprobaciones:\n  - %', malas;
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
from _mr23_verif
order by orden;
