-- =============================================================
-- RIVO / TAQUEIROS 2.0 — SOLO EL DUENO CANCELA UNA VENTA DE MOSTRADOR  (SQL 22)  (decision M1 de Carlos, 2026-12-05)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- ANTES DE CORRERLO
--   * Los SQL 10 a 13, 20 y 21 ya deben estar aplicados.
--   * Haz el respaldo:  node supabase/exportar-respaldo.mjs   y copia la carpeta respaldos fuera del repo.
--   * Aplicalo FUERA del horario de servicio (agrega un trigger a pedidos: bloquea la tabla un instante).
--   * Orden: primero este SQL y despues subir el codigo del panel. Si se sube el panel antes, solo se ve el boton escondido:
--     la base aun deja cancelar. Si se corre el SQL antes que el panel, el cajero vera el boton y recibira un aviso al usarlo.
--
-- QUE HACE  (docs seccion 27.8)
--   Una venta de mostrador ya esta COBRADA en el local (efectivo, transferencia o datafono). Si un cajero la cancelara, la plata
--   del cierre de caja "desaparece" sin dejar rastro. Por eso:
--     1. Con sesion, SOLO el dueno del restaurante puede cancelar una venta de mostrador, y SOLO el dueno puede reabrir una ya
--        cancelada. El cajero, la cocina y el superadmin (que no sea dueno de ese restaurante) reciben 42501.
--        Los pedidos de la web (Wompi) NO cambian: se cancelan como siempre, tambien por la cocina.
--     2. Quedan dos columnas nuevas en pedidos: cancelado_por (uuid del usuario) y cancelado_en (fecha y hora). El trigger las
--        llena SOLO cuando alguien con sesion pasa un pedido a "cancelado". Nadie las escribe a mano (un intento directo se
--        rechaza con 42501). Si se reabre el pedido, el rastro de quien lo cancelo se conserva (la proxima cancelacion lo
--        sobrescribe): el rastro solo vale mientras el pedido esta en estado "cancelado".
--   Todo esto vive en una funcion y un trigger PROPIOS (regla_cancelacion_pedido / pedidos_regla_cancelacion). NO toca la
--   funcion limitar_columnas_pedido del SQL 21: por eso volver a correr el 21 (o su reversa) no deshace esta regla.
--   El trigger se llama asi A PROPOSITO: Postgres corre los triggers en orden alfabetico y este debe ir DESPUES de
--   pedidos_limitar_rol (que vigila lo que puede escribir cada rol); si fuera antes, el rastro que llena lo haria rechazar a la cocina.
--
-- QUE NO CAMBIA
--   * Ningun dato existente: las dos columnas nuevas quedan en null.
--   * Las politicas de pedidos, la lista permitida de columnas, el bloqueo de pedidos sin pagar y la exencion del servidor
--     (webhook, cron, crear-pedido, reembolso) siguen EXACTAMENTE igual.
--   * Cambiar de estado (nuevo, preparacion, listo, entregado) o cancelar un pedido de la web lo siguen pudiendo hacer los
--     mismos roles de antes.
--
-- SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO: va dentro de una transaccion. Si cualquier paso o comprobacion
-- falla, TODO se revierte. Para deshacerlo: supabase/22-revertir.sql.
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
  v_item := 'tabla pedidos';
  if to_regclass('public.pedidos') is null then faltan := faltan || 'tabla public.pedidos'; end if;

  v_item := 'columnas del SQL 21';
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'pedidos' and column_name in ('origen', 'pago_local', 'creado_por')) <> 3 then
    faltan := faltan || 'columnas origen / pago_local / creado_por (SQL 21)';
  end if;

  v_item := 'trigger pedidos_limitar_columnas';
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_limitar_columnas' and not t.tgisinternal) then
    faltan := faltan || 'trigger pedidos_limitar_columnas (SQL 21)';
  end if;

  v_item := 'trigger pedidos_limitar_rol';
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_limitar_rol' and not t.tgisinternal) then
    faltan := faltan || 'trigger pedidos_limitar_rol (SQL 10)';
  end if;

  v_item := 'funcion rol_en';
  if to_regprocedure('public.rol_en(uuid)') is null then faltan := faltan || 'funcion rol_en (SQL 10)'; end if;

  v_item := 'funcion es_servidor';
  if to_regprocedure('public.es_servidor()') is null then faltan := faltan || 'funcion es_servidor (SQL 10)'; end if;

  if array_length(faltan, 1) > 0 then
    raise exception 'Faltan cosas de los SQL 10 a 13, 20 y 21. Corrigelo primero: %', array_to_string(faltan, '; ');
  end if;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

-- Huella de los datos (sin las columnas nuevas): no deben cambiar. Solo una huella, nunca se muestra ningun valor.
drop table if exists pg_temp._mr22_antes;
create temp table _mr22_antes as
select count(*)::bigint as filas,
       md5(coalesce(string_agg((to_jsonb(t) - 'cancelado_por' - 'cancelado_en')::text, '|' order by t.id), '')) as huella
from public.pedidos t;

-- Huella de la funcion del SQL 21: este SQL no debe tocarla.
drop table if exists pg_temp._mr22_fun21;
create temp table _mr22_fun21 as
select coalesce(md5(p.prosrc), '') as huella
from (select 1) x left join pg_proc p on p.oid = to_regprocedure('public.limitar_columnas_pedido()');


-- =============================================================
-- >>> PASO 1) COLUMNAS DE RASTRO DE LA CANCELACION
-- =============================================================
do $do$
declare
  v_paso constant text := '1 columnas';
  v_item text := 'columnas';
begin
  alter table public.pedidos
    add column if not exists cancelado_por uuid,
    add column if not exists cancelado_en  timestamptz;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 2) LA FUNCION Y EL TRIGGER DE LA REGLA (propios, despues de pedidos_limitar_rol)
-- =============================================================
do $do$
declare
  v_paso constant text := '2 funcion y trigger';
  v_item text := 'public.regla_cancelacion_pedido';
begin
  -- SIN SECURITY DEFINER (igual que limitar_columnas_pedido): el rol que llama es el de la sesion.
  create or replace function public.regla_cancelacion_pedido()
  returns trigger
  language plpgsql
  set search_path = ''
  as $f$
  begin
    -- Solo la llave de servicio (webhook, cron, crear-pedido, reembolso) queda fuera de la regla.
    if public.es_servidor() then
      return new;
    end if;

    -- Nadie con sesion escribe a mano quien ni cuando se cancelo (la lista permitida del SQL 21 ya lo rechaza antes; esto
    -- sigue valiendo aunque esa lista no estuviera).
    if new.cancelado_por is distinct from old.cancelado_por or new.cancelado_en is distinct from old.cancelado_en then
      raise exception 'Quien cancelo y cuando lo escribe el sistema, no se puede cambiar a mano'
        using errcode = '42501';
    end if;

    -- Cancelar una venta de mostrador ya cobrada, o reabrir una cancelada, solo lo hace el dueno de ese restaurante.
    if (new.estado = 'cancelado') is distinct from (old.estado = 'cancelado') then
      if old.origen = 'mostrador' and public.rol_en(old.restaurante_id) is distinct from 'dueno' then
        raise exception 'Solo el dueno puede cancelar o reabrir una venta de mostrador ya cobrada'
          using errcode = '42501';
      end if;

      -- Rastro: quien y cuando la cancelo (solo al cancelar; al reabrir se conserva el anterior).
      if new.estado = 'cancelado' then
        new.cancelado_por := (select auth.uid());
        new.cancelado_en  := now();
      end if;
    end if;

    return new;
  end;
  $f$;

  revoke all on function public.regla_cancelacion_pedido() from public, anon, authenticated;

  v_item := 'trigger pedidos_regla_cancelacion';
  drop trigger if exists pedidos_regla_cancelacion on public.pedidos;
  create trigger pedidos_regla_cancelacion
    before update on public.pedidos
    for each row execute function public.regla_cancelacion_pedido();
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 3) COMPROBACIONES
-- =============================================================
drop table if exists pg_temp._mr22_verif;
create temp table _mr22_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('pedidos.cancelado_por (uuid) y pedidos.cancelado_en (timestamptz) existen y aceptan nulo',
    (select count(*) = 2 and bool_and(is_nullable = 'YES')
       from information_schema.columns where table_schema = 'public' and table_name = 'pedidos'
        and ((column_name = 'cancelado_por' and data_type = 'uuid') or (column_name = 'cancelado_en' and data_type = 'timestamp with time zone'))),
    null),
  ('regla_cancelacion_pedido existe, es normal (SIN security definer) y con search_path vacio',
    (select not p.prosecdef and 'search_path=""' = any(p.proconfig)
       from pg_proc p where p.oid = to_regprocedure('public.regla_cancelacion_pedido()')),
    null),
  ('regla_cancelacion_pedido trae la regla del dueno, el rastro y la exencion del servidor',
    (select p.prosrc like '%rol_en(old.restaurante_id)%' and p.prosrc like '%cancelado_por := %' and p.prosrc like '%es_servidor()%'
       from pg_proc p where p.oid = to_regprocedure('public.regla_cancelacion_pedido()')),
    null),
  ('el trigger pedidos_regla_cancelacion esta activo, antes de cada update y por fila',
    exists (select 1 from pg_trigger t
             where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_regla_cancelacion'
               and not t.tgisinternal and t.tgenabled <> 'D' and (t.tgtype & 2) = 2 and (t.tgtype & 16) = 16),
    null),
  ('el trigger corre DESPUES de pedidos_limitar_rol y de pedidos_limitar_columnas (orden alfabetico)',
    ('pedidos_regla_cancelacion' collate "C") > ('pedidos_limitar_rol' collate "C")
      and ('pedidos_regla_cancelacion' collate "C") > ('pedidos_limitar_columnas' collate "C"),
    null),
  ('regla_cancelacion_pedido sin execute para anon, authenticated ni PUBLIC',
    not has_function_privilege('anon', 'public.regla_cancelacion_pedido()', 'execute')
      and not has_function_privilege('authenticated', 'public.regla_cancelacion_pedido()', 'execute')
      and not has_function_privilege('public', 'public.regla_cancelacion_pedido()', 'execute'),
    null),
  ('la funcion limitar_columnas_pedido del SQL 21 quedo exactamente igual',
    (select coalesce(md5(p.prosrc), '') = (select huella from _mr22_fun21)
       from (select 1) x left join pg_proc p on p.oid = to_regprocedure('public.limitar_columnas_pedido()')),
    null),
  ('pedidos sigue con exactamente select, update y delete (sin politica de insert)',
    (select count(*) = 3 and bool_and(policyname in ('mr_pedidos_select', 'mr_pedidos_update', 'mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'pedidos')),
  ('siguen activos los triggers de pedidos de los SQL 10 y 21 (limitar_rol, limitar_columnas, proteger_pago, restaurante_inmutable)',
    (select count(*) = 4 from pg_trigger t
       where t.tgrelid = 'public.pedidos'::regclass and not t.tgisinternal and t.tgenabled <> 'D'
         and t.tgname in ('pedidos_limitar_rol', 'pedidos_limitar_columnas', 'pedidos_proteger_pago', 'pedidos_restaurante_inmutable')),
    null),
  ('RLS sigue encendida en pedidos',
    (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass),
    null),
  ('ninguna fila de pedidos cambio',
    not exists (select 1 from _mr22_antes a
                join (select count(*)::bigint as filas,
                             md5(coalesce(string_agg((to_jsonb(t) - 'cancelado_por' - 'cancelado_en')::text, '|' order by t.id), '')) as huella
                        from public.pedidos t) d on true
                where d.filas <> a.filas or d.huella <> a.huella),
    null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion || coalesce(' [' || detalle || ']', ''), E'\n  - ' order by orden)
    into malas
  from _mr22_verif where not coalesce(ok, false);

  if malas is not null then
    raise exception E'LA MIGRACION 22 SE REVIRTIO (no se cambio nada). Fallaron estas comprobaciones:\n  - %', malas;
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
from _mr22_verif
order by orden;
