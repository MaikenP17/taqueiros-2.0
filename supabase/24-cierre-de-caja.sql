
-- =============================================================
-- RIVO / TAQUEIROS 2.0 — CIERRE DE CAJA  (SQL 24)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- ANTES DE CORRERLO
--   * Los SQL 10 a 13, 20, 21 y 22 ya deben estar aplicados (el 23 tambien, pero no es indispensable para este).
--   * Haz el respaldo:  node supabase/exportar-respaldo.mjs   y copia la carpeta respaldos fuera del repo.
--     (Siempre sale 1 problema con auditoria_superadmin: es a proposito, esa tabla nadie la puede leer.)
--   * Este SQL SOLO AGREGA una funcion de lectura. No cambia ninguna tabla, politica ni dato. Se puede correr con el local abierto.
--   * Orden: primero este SQL y despues subir el codigo (historial.html). Si se sube el codigo antes, el cuadro de cierre de
--     caja mostrara "No se pudo calcular" y lo demas del historial sigue igual.
--
-- QUE HACE  (docs seccion 28)
--   Crea public.cierre_caja(fecha, p_restaurante): lo que el dueno necesita para cuadrar la caja de una jornada, separado por
--   como se cobro:  efectivo, transferencia, datafono (ventas de mostrador) y Wompi (pedidos de la web).
--     * Solo cuenta lo VENDIDO: pago aprobado y no cancelado (la misma definicion de resumen_jornada).
--     * Lista aparte las ventas CANCELADAS de la jornada: numero, forma de pago, total, si estaba cobrada, si ya se reembolso (Wompi),
--       cuando se cancelo y si la cancelo la propia persona que consulta. (Los nombres del personal no se pueden leer desde el
--       navegador, por eso solo se distingue "yo" de "otra persona del equipo".)
--     * Lista tambien las ventas COBRADAS EN OTRO DIA que se cancelaron dentro de esta jornada (si se devuelve la plata hoy, el
--       cajon de hoy queda corto aunque la venta ya estuviera en el cierre de su dia).
--     * Los pagos de Wompi hechos en el ambiente de PRUEBA (wompi_ambiente = 'test') van en su propia linea: no son plata real.
--     * Solo la pueden usar el dueno de ese restaurante (con el modulo comandas) y el superadmin; cualquier otro recibe null.
--   Es una funcion NORMAL (security invoker): lee con la identidad de quien pregunta, asi que la RLS de pedidos sigue mandando.
--   NO toca resumen_jornada (el resumen de siempre queda igual).
--
-- SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO: va dentro de una transaccion. Para deshacerlo: supabase/24-revertir.sql.
-- Al final devuelve una fila por comprobacion: OK o FALLA (esperadas: 9 filas, todas OK).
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
  v_item := 'columnas de pedidos';
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'pedidos'
         and column_name in ('numero', 'origen', 'pago_local', 'cancelado_por', 'cancelado_en', 'estado_pago', 'total', 'creado_en', 'reembolsado_en', 'wompi_ambiente')) <> 10 then
    faltan := faltan || 'columnas numero / origen / pago_local / cancelado_por / cancelado_en / reembolsado_en / wompi_ambiente ... de pedidos (SQL 10, 12, 21 y 22)';
  end if;

  v_item := 'funciones';
  if to_regprocedure('public.limites_jornada(date,uuid)') is null then faltan := faltan || 'funcion limites_jornada (SQL 10)'; end if;
  if to_regprocedure('public.rol_en(uuid)') is null then faltan := faltan || 'funcion rol_en (SQL 10)'; end if;
  if to_regprocedure('public.es_superadmin()') is null then faltan := faltan || 'funcion es_superadmin (SQL 10)'; end if;
  if to_regprocedure('public.restaurante_actual()') is null then faltan := faltan || 'funcion restaurante_actual (SQL 10)'; end if;
  if to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null then faltan := faltan || 'funcion mis_restaurantes_con_modulo (SQL 20)'; end if;
  if to_regprocedure('public.resumen_jornada(date,uuid)') is null then faltan := faltan || 'funcion resumen_jornada (SQL 10)'; end if;

  if array_length(faltan, 1) > 0 then
    raise exception 'Faltan cosas de los SQL 10 a 13 y 20 a 22. Corrigelo primero: %', array_to_string(faltan, '; ');
  end if;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

-- Huellas: este SQL no debe cambiar ningun dato ni la funcion resumen_jornada.
drop table if exists pg_temp._mr24_antes;
create temp table _mr24_antes as
select (select count(*) from public.pedidos)::bigint as filas,
       (select md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by t.id), '')) from public.pedidos t) as huella,
       (select md5(p.prosrc) from pg_proc p where p.oid = to_regprocedure('public.resumen_jornada(date,uuid)')) as resumen;


-- =============================================================
-- >>> PASO 1) LA FUNCION cierre_caja
-- =============================================================
do $do$
declare
  v_paso constant text := '1 funcion';
  v_item text := 'public.cierre_caja';
begin
  create or replace function public.cierre_caja(fecha date default null, p_restaurante uuid default null)
  returns jsonb
  language plpgsql
  stable
  set search_path = ''
  as $f$
  declare
    v_rid uuid := coalesce(p_restaurante, public.restaurante_actual());
    lim   record;
    r     jsonb;
  begin
    select * into lim from public.limites_jornada(fecha, v_rid);
    if not found then
      return null;     -- no es miembro de ese restaurante
    end if;

    -- Cuadrar la caja es cosa del dueno (y del superadmin que soporta el sistema). El cajero y la cocina no.
    if public.rol_en(v_rid) is distinct from 'dueno' and not public.es_superadmin() then
      return null;
    end if;

    -- Sin el modulo comandas (plan Basico) la RLS de pedidos esconde todo y el cierre saldria en cero, que seria mentira: mejor nada.
    if not public.es_superadmin() and v_rid not in (select public.mis_restaurantes_con_modulo('comandas')) then
      return null;
    end if;

    with
    base as (
      select p.*,
             case when p.origen = 'mostrador' then coalesce(p.pago_local, 'sin_dato') when p.wompi_ambiente = 'test' then 'wompi_prueba' else 'wompi' end as forma
      from public.pedidos p
      where p.restaurante_id = v_rid
        and p.creado_en >= lim.inicio
        and p.creado_en <  lim.fin
        and p.estado <> 'pendiente_pago'
    ),
    vendidos as (
      select * from base where estado_pago = 'aprobado' and estado <> 'cancelado'
    ),
    formas as (
      select forma, count(*) as n, coalesce(sum(total), 0) as t from vendidos group by forma
    ),
    canceladas as (
      select * from base where estado = 'cancelado'
    ),
    lista as (
      select * from canceladas order by creado_en desc limit 100
    ),
    otras as (
      select p.*,
             case when p.origen = 'mostrador' then coalesce(p.pago_local, 'sin_dato') when p.wompi_ambiente = 'test' then 'wompi_prueba' else 'wompi' end as forma
      from public.pedidos p
      where p.restaurante_id = v_rid
        and p.estado = 'cancelado'
        and p.estado_pago = 'aprobado'
        and p.cancelado_en >= lim.inicio
        and p.cancelado_en <  lim.fin
        and p.creado_en    <  lim.inicio
    ),
    lista_otras as (
      select * from otras order by cancelado_en desc limit 50
    )
    select jsonb_build_object(
      'jornada',       lim.jornada,
      'inicio',        lim.inicio,
      'fin',           lim.fin,
      'total_cobrado', coalesce((select sum(t) from formas), 0),
      'num_ventas',    coalesce((select sum(n) from formas), 0),
      'por_forma', jsonb_build_object(
        'efectivo',      jsonb_build_object('pedidos', coalesce((select n from formas where forma = 'efectivo'), 0),      'total', coalesce((select t from formas where forma = 'efectivo'), 0)),
        'transferencia', jsonb_build_object('pedidos', coalesce((select n from formas where forma = 'transferencia'), 0), 'total', coalesce((select t from formas where forma = 'transferencia'), 0)),
        'datafono',      jsonb_build_object('pedidos', coalesce((select n from formas where forma = 'datafono'), 0),      'total', coalesce((select t from formas where forma = 'datafono'), 0)),
        'wompi',         jsonb_build_object('pedidos', coalesce((select n from formas where forma = 'wompi'), 0),         'total', coalesce((select t from formas where forma = 'wompi'), 0)),
        'wompi_prueba',  jsonb_build_object('pedidos', coalesce((select n from formas where forma = 'wompi_prueba'), 0),  'total', coalesce((select t from formas where forma = 'wompi_prueba'), 0)),
        'sin_dato',      jsonb_build_object('pedidos', coalesce((select n from formas where forma = 'sin_dato'), 0),      'total', coalesce((select t from formas where forma = 'sin_dato'), 0))
      ),
      'cancelados',               (select count(*) from canceladas),
      'cancelados_cobrados_total', coalesce((select sum(total) from canceladas where estado_pago = 'aprobado'), 0),
      'cancelados_wompi_sin_reembolso', jsonb_build_object(
        'pedidos', (select count(*) from canceladas where estado_pago = 'aprobado' and forma in ('wompi', 'wompi_prueba') and reembolsado_en is null),
        'total',   coalesce((select sum(total) from canceladas where estado_pago = 'aprobado' and forma in ('wompi', 'wompi_prueba') and reembolsado_en is null), 0)),
      'otros_dias_cancelados', (select count(*) from otras),
      'otros_dias_total',      coalesce((select sum(total) from otras), 0),
      'cancelados_lista', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'numero',           l.numero,
                 'referencia',       l.referencia,
                 'forma',            l.forma,
                 'total',            l.total,
                 'cobrado',          l.estado_pago = 'aprobado',
                 'reembolsado',      l.reembolsado_en is not null,
                 'creado_en',        l.creado_en,
                 'cancelado_en',     l.cancelado_en,
                 'cancelo_alguien',  l.cancelado_por is not null,
                 'cancelo_yo',       l.cancelado_por is not null and l.cancelado_por = (select auth.uid())
               ) order by l.creado_en desc)
        from lista l), '[]'::jsonb),
      'otros_dias_lista', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'numero',           o.numero,
                 'forma',            o.forma,
                 'total',            o.total,
                 'reembolsado',      o.reembolsado_en is not null,
                 'creado_en',        o.creado_en,
                 'cancelado_en',     o.cancelado_en,
                 'cancelo_alguien',  o.cancelado_por is not null,
                 'cancelo_yo',       o.cancelado_por is not null and o.cancelado_por = (select auth.uid())
               ) order by o.cancelado_en desc)
        from lista_otras o), '[]'::jsonb)
    )
    into r;

    return r;
  end;
  $f$;

  revoke all on function public.cierre_caja(date, uuid) from public, anon;
  grant execute on function public.cierre_caja(date, uuid) to authenticated, service_role;
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;


-- =============================================================
-- >>> PASO 2) COMPROBACIONES
-- =============================================================
drop table if exists pg_temp._mr24_verif;
create temp table _mr24_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('cierre_caja(date, uuid) existe y devuelve jsonb',
    (select p.prorettype = 'jsonb'::regtype from pg_proc p where p.oid = to_regprocedure('public.cierre_caja(date,uuid)')),
    null),
  ('cierre_caja es normal (SIN security definer), estable y con search_path vacio',
    (select not p.prosecdef and p.provolatile = 's' and 'search_path=""' = any(p.proconfig)
       from pg_proc p where p.oid = to_regprocedure('public.cierre_caja(date,uuid)')),
    null),
  ('cierre_caja solo se la da a authenticated y service_role (no a anon ni a PUBLIC)',
    has_function_privilege('authenticated', 'public.cierre_caja(date,uuid)', 'execute')
      and has_function_privilege('service_role', 'public.cierre_caja(date,uuid)', 'execute')
      and not has_function_privilege('anon', 'public.cierre_caja(date,uuid)', 'execute')
      and not has_function_privilege('public', 'public.cierre_caja(date,uuid)', 'execute'),
    null),
  ('cierre_caja revisa que sea el dueno (o superadmin) y separa por forma de pago',
    (select p.prosrc like '%rol_en(v_rid)%' and p.prosrc like '%es_superadmin()%' and p.prosrc like '%pago_local%' and p.prosrc like '%wompi%'
       from pg_proc p where p.oid = to_regprocedure('public.cierre_caja(date,uuid)')),
    null),
  ('cierre_caja excluye los pedidos que nunca se pagaron (pendiente_pago) y los cancelados de lo vendido',
    (select p.prosrc like '%estado <> ''pendiente_pago''%' and p.prosrc like '%estado_pago = ''aprobado'' and estado <> ''cancelado''%'
       from pg_proc p where p.oid = to_regprocedure('public.cierre_caja(date,uuid)')),
    null),
  ('cierre_caja exige el modulo comandas, separa Wompi de prueba y lista las canceladas de otros dias',
    (select p.prosrc like '%mis_restaurantes_con_modulo(''comandas'')%' and p.prosrc like '%wompi_prueba%' and p.prosrc like '%otros_dias_lista%'
       from pg_proc p where p.oid = to_regprocedure('public.cierre_caja(date,uuid)')),
    null),
  ('resumen_jornada quedo exactamente igual',
    (select md5(p.prosrc) = (select resumen from _mr24_antes) from pg_proc p where p.oid = to_regprocedure('public.resumen_jornada(date,uuid)')),
    null),
  ('ninguna fila de pedidos cambio',
    (select a.filas = (select count(*) from public.pedidos)
        and a.huella = (select md5(coalesce(string_agg(to_jsonb(t)::text, '|' order by t.id), '')) from public.pedidos t)
       from _mr24_antes a),
    null),
  ('pedidos sigue con las mismas politicas (select, update y delete)',
    (select count(*) = 3 and bool_and(policyname in ('mr_pedidos_select', 'mr_pedidos_update', 'mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'pedidos'))
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion || coalesce(' [' || detalle || ']', ''), E'\n  - ' order by orden)
    into malas
  from _mr24_verif where not coalesce(ok, false);

  if malas is not null then
    raise exception E'LA MIGRACION 24 SE REVIRTIO (no se cambio nada). Fallaron estas comprobaciones:\n  - %', malas;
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
from _mr24_verif
order by orden;
