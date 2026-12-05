-- =============================================================
-- RIVO / TAQUEIROS 2.0 — PEDIDOS DE MOSTRADOR + CERRAR R5 y R6  (SQL 21)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- ANTES DE CORRERLO
--   * Los SQL 10 a 13 y el 20 ya deben estar aplicados.
--   * Haz el respaldo:  node supabase/exportar-respaldo.mjs   y copia la carpeta respaldos fuera del repo.
--   * Aplicalo FUERA del horario de servicio (cambia politicas y triggers de pedidos: bloquea la tabla un instante).
--   * Aplicalo ANTES de subir a GitHub el codigo del mostrador (api/_mostrador.js): el servidor escribe las columnas nuevas.
--
-- QUE HACE  (docs seccion 27)
--   1. Tres columnas nuevas en public.pedidos, para los pedidos que se digitan a mano en el mostrador:
--        origen      'web' (todo lo de siempre) o 'mostrador'            (por defecto 'web')
--        pago_local  'efectivo' | 'transferencia' | 'datafono' o null    (solo si origen = 'mostrador')
--        creado_por  el usuario que lo registro (uuid) o null
--      Con reglas: un pedido de mostrador SIEMPRE trae su forma de pago, y uno web NUNCA la trae.
--   2. R5 (revision 2B): se RETIRA la politica mr_pedidos_insert. Antes, el dueno y el cajero podian insertar pedidos
--      directo en la base con el total y el pago que quisieran (ventas "pagadas" falsas). Ahora nadie con sesion
--      inserta pedidos: los crea SOLO el servidor (crear-pedido para los de la web y el mostrador). El superadmin
--      tampoco inserta desde el navegador.
--   3. R6 (revision 2B): un trigger de LISTA PERMITIDA. Un usuario con sesion (dueno, cajero o cocina) solo puede
--      cambiar en un pedido estas columnas: estado, estado_cambiado_en, actualizado_en, impreso_en, reimpresiones, reimpreso_en (lo unico
--      que escribe el panel y las funciones de impresion). Cualquier otra (datos del cliente, wompi_ambiente, pagado_en,
--      origen, pago_local, creado_por, alerta_enviada...) se rechaza con 42501. El servidor (llave de servicio) y las
--      funciones de base de datos del proyecto no se ven afectados. El superadmin NO queda exento (revision Opus, M2): en
--      la base no se puede exigir la verificacion en dos pasos, asi que desde el navegador tampoco reescribe ventas; lo que
--      necesite cambiar pasa por el servidor. (Su "entrar como" es de solo lectura y las acciones sa_* no escriben pedidos.)
--      Ademas (revision Opus, A1) NO se puede tocar un pedido que no este pagado (estado_pago <> 'aprobado' o estado
--      'pendiente_pago'): antes la cocina o el cajero podian pasar a "nuevo" un pedido que nunca se pago y salia como PAGADO.
--
-- QUE NO CAMBIA
--   * Ningun dato existente: todos los pedidos de hoy quedan origen = 'web'.
--   * La lectura y el cambio de estado del panel, la impresion, el webhook y el cron siguen igual.
--   * Las politicas de select, update y delete de pedidos (las de SQL 20 con el modulo "comandas").
--
-- AVISOS
--   * NO vuelvas a correr el SQL 20 ni el 20-revertir despues de este sin antes correr 21-revertir: recrearian
--     la politica mr_pedidos_insert. (El SQL 20 se detiene solo: su precondicion pide las 4 politicas.)
--   * NUNCA vuelvas a correr el SQL 10 despues del 20 ni del 21.
--
-- SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO: va dentro de una transaccion. Si cualquier paso o comprobacion
-- falla, TODO se revierte. Para deshacerlo: supabase/21-revertir.sql.
--
-- Al final devuelve una fila por comprobacion: OK o FALLA (esperadas: 14 filas, todas OK).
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
  p text;
begin
  v_item := 'tabla pedidos';
  if to_regclass('public.pedidos') is null then faltan := faltan || 'tabla public.pedidos'; end if;
  v_item := 'funcion mis_restaurantes_con_modulo';
  if to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null then faltan := faltan || 'funcion mis_restaurantes_con_modulo (SQL 20)'; end if;

  foreach p in array array['mr_pedidos_select', 'mr_pedidos_update', 'mr_pedidos_delete'] loop
    v_item := p;
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = p) then
      faltan := faltan || ('politica ' || p);
    end if;
  end loop;

  if array_length(faltan, 1) > 0 then
    raise exception 'Faltan cosas de los SQL 10 a 13 y 20. Corrigelo primero: %', array_to_string(faltan, '; ');
  end if;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

-- Huella de los datos (sin las columnas nuevas): no deben cambiar. Solo una huella, nunca se muestra ningun valor.
drop table if exists pg_temp._mr21_antes;
create temp table _mr21_antes as
select count(*)::bigint as filas,
       md5(coalesce(string_agg((to_jsonb(t) - 'origen' - 'pago_local' - 'creado_por')::text, '|' order by t.id), '')) as huella
from public.pedidos t;


-- =============================================================
-- >>> PASO 1) COLUMNAS Y REGLAS DEL PEDIDO DE MOSTRADOR
-- =============================================================
do $do$
declare
  v_paso constant text := '1 columnas';
  v_item text := '';
begin
  v_item := 'columnas';
  alter table public.pedidos
    add column if not exists origen     text not null default 'web',
    add column if not exists pago_local text,
    add column if not exists creado_por uuid;

  v_item := 'pedidos_origen_chk';
  alter table public.pedidos drop constraint if exists pedidos_origen_chk;
  alter table public.pedidos add constraint pedidos_origen_chk check (origen in ('web', 'mostrador'));

  v_item := 'pedidos_pago_local_chk';
  alter table public.pedidos drop constraint if exists pedidos_pago_local_chk;
  alter table public.pedidos add constraint pedidos_pago_local_chk
    check (pago_local is null or pago_local in ('efectivo', 'transferencia', 'datafono'));

  v_item := 'pedidos_mostrador_chk';
  alter table public.pedidos drop constraint if exists pedidos_mostrador_chk;
  alter table public.pedidos add constraint pedidos_mostrador_chk
    check ((origen = 'mostrador') = (pago_local is not null));
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 2) R5: NADIE CON SESION INSERTA PEDIDOS (los crea el servidor)
-- =============================================================
do $do$
declare
  v_paso constant text := '2 R5 insert';
  v_item text := 'mr_pedidos_insert';
begin
  drop policy if exists mr_pedidos_insert on public.pedidos;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 3) R6: LISTA PERMITIDA DE COLUMNAS QUE UN USUARIO CON SESION PUEDE CAMBIAR
-- =============================================================
do $do$
declare
  v_paso constant text := '3 R6 lista permitida';
  v_item text := 'public.limitar_columnas_pedido';
begin
  -- SIN SECURITY DEFINER (igual que proteger_campos_de_pago): el rol que llama es el de la sesion.
  create or replace function public.limitar_columnas_pedido()
  returns trigger
  language plpgsql
  set search_path = ''
  as $f$
  declare
    permitidas constant text[] := array['estado', 'estado_cambiado_en', 'actualizado_en', 'impreso_en', 'reimpresiones', 'reimpreso_en'];
  begin
    -- Solo el servidor (llave de servicio: webhook, cron, crear-pedido) puede cambiar cualquier columna. El superadmin con sesion
    -- NO: la base no puede exigirle la verificacion en dos pasos (aal2), asi que no se le deja reescribir ventas desde el navegador.
    if public.es_servidor() then
      return new;
    end if;

    -- Un pedido que no esta pagado no se mueve con sesion: sin esto, pasarlo a "nuevo" lo haria aparecer como PAGADO en el
    -- tablero y en el ticket (y la cocina lo prepararia) sin que nadie haya pagado. Lo pagado lo cambia el webhook (servidor).
    if old.estado_pago is distinct from 'aprobado' or old.estado = 'pendiente_pago' then
      raise exception 'Este pedido no esta pagado: no se puede modificar'
        using errcode = '42501';
    end if;

    if (to_jsonb(new) - permitidas) is distinct from (to_jsonb(old) - permitidas) then
      raise exception 'Solo se puede cambiar el estado y los datos de impresion de un pedido'
        using errcode = '42501';
    end if;

    return new;
  end;
  $f$;

  revoke all on function public.limitar_columnas_pedido() from public, anon, authenticated;

  v_item := 'trigger pedidos_limitar_columnas';
  drop trigger if exists pedidos_limitar_columnas on public.pedidos;
  create trigger pedidos_limitar_columnas
    before update on public.pedidos
    for each row execute function public.limitar_columnas_pedido();
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 4) COMPROBACIONES
-- =============================================================
drop table if exists pg_temp._mr21_verif;
create temp table _mr21_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('pedidos.origen existe: text, no nulo, por defecto web',
    (select data_type = 'text' and is_nullable = 'NO' and column_default like '%web%'
       from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name = 'origen'),
    null),
  ('pedidos.pago_local (text) y pedidos.creado_por (uuid) existen y aceptan nulo',
    (select count(*) = 2 and bool_and(is_nullable = 'YES')
       from information_schema.columns where table_schema = 'public' and table_name = 'pedidos'
        and ((column_name = 'pago_local' and data_type = 'text') or (column_name = 'creado_por' and data_type = 'uuid'))),
    null),
  ('las 3 reglas del pedido de mostrador existen (origen, pago_local, mostrador = con pago)',
    (select count(*) = 3 from pg_constraint
       where conrelid = 'public.pedidos'::regclass and conname in ('pedidos_origen_chk', 'pedidos_pago_local_chk', 'pedidos_mostrador_chk')),
    null),
  ('ningun pedido contradice la regla: los de mostrador traen forma de pago y los demas (web) no',
    not exists (select 1 from public.pedidos where (origen = 'mostrador') <> (pago_local is not null)),
    (select count(*)::text || ' pedidos de la web' from public.pedidos where origen = 'web')),
  ('R5: ya no existe mr_pedidos_insert; pedidos conserva exactamente select, update y delete',
    (select count(*) = 3 and bool_and(policyname in ('mr_pedidos_select', 'mr_pedidos_update', 'mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'pedidos')),
  ('R5: nadie con sesion (anon ni authenticated) tiene la politica de insert',
    not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'pedidos' and cmd in ('INSERT', 'ALL')),
    null),
  ('las politicas de select, update y delete siguen llamando a mis_restaurantes_con_modulo (SQL 20)',
    (select bool_and(coalesce(qual, '') || coalesce(with_check, '') like '%mis_restaurantes_con_modulo%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    null),
  ('R6: limitar_columnas_pedido existe, es normal (SIN security definer) y con search_path vacio',
    (select not p.prosecdef and 'search_path=""' = any(p.proconfig)
       from pg_proc p where p.oid = to_regprocedure('public.limitar_columnas_pedido()')),
    null),
  ('R6: el trigger pedidos_limitar_columnas esta activo antes de cada update',
    exists (select 1 from pg_trigger t
             where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_limitar_columnas'
               and not t.tgisinternal and t.tgenabled <> 'D' and (t.tgtype & 2) = 2 and (t.tgtype & 16) = 16),
    null),
  ('R6: limitar_columnas_pedido sin execute para anon, authenticated ni PUBLIC',
    not has_function_privilege('anon', 'public.limitar_columnas_pedido()', 'execute')
      and not has_function_privilege('authenticated', 'public.limitar_columnas_pedido()', 'execute')
      and not has_function_privilege('public', 'public.limitar_columnas_pedido()', 'execute'),
    null),
  ('siguen los triggers de proteccion de pagos y de restaurante inmutable',
    (select count(*) = 2 from pg_trigger t
       where t.tgrelid = 'public.pedidos'::regclass and not t.tgisinternal and t.tgenabled <> 'D'
         and t.tgname in ('pedidos_proteger_pago', 'pedidos_restaurante_inmutable')),
    null),
  ('RLS sigue encendida en pedidos',
    (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass),
    null),
  ('ninguna fila de pedidos cambio',
    not exists (select 1 from _mr21_antes a
                join (select count(*)::bigint as filas,
                             md5(coalesce(string_agg((to_jsonb(t) - 'origen' - 'pago_local' - 'creado_por')::text, '|' order by t.id), '')) as huella
                        from public.pedidos t) d on true
                where d.filas <> a.filas or d.huella <> a.huella),
    null),
  ('informativo: pedidos de mostrador registrados hasta ahora',
    true,
    (select count(*)::text from public.pedidos where origen = 'mostrador'))
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion || coalesce(' [' || detalle || ']', ''), E'\n  - ' order by orden)
    into malas
  from _mr21_verif where not coalesce(ok, false);

  if malas is not null then
    raise exception E'LA MIGRACION 21 SE REVIRTIO (no se cambio nada). Fallaron estas comprobaciones:\n  - %', malas;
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
from _mr21_verif
order by orden;
