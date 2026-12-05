-- =============================================================
-- RIVO / TAQUEIROS 2.0 — REVERTIR EL SQL 21  (deja pedidos como estaba tras el SQL 20)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- CUANDO USARLO
--   Solo si, despues de correr supabase/21-pedidos-mostrador.sql, el panel deja de cambiar estados o de imprimir.
--
-- QUE HACE
--   * Quita el trigger y la funcion de la lista permitida (R6).
--   * Vuelve a crear la politica mr_pedidos_insert tal como la dejo el SQL 20 (con el modulo "comandas").
--
-- QUE NO HACE
--   * NO borra las columnas origen / pago_local / creado_por ni sus reglas: ahi quedan las ventas de mostrador ya
--     registradas (son dinero). Son inofensivas: todo lo de la web sigue origen 'web'.
--   * No toca ningun dato. SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO.
--
-- OJO: sin el trigger, el dueno y el cajero VUELVEN a poder cambiar cualquier columna de un pedido, tambien pago_local, origen y
-- creado_por de las ventas de mostrador ya registradas. Es aceptable solo como reversa de emergencia: aplica el 21 otra vez cuanto antes.
-- =============================================================

begin;

set local lock_timeout = '20s';

do $do$
declare
  v_paso constant text := '1 reversa';
  v_item text := '';
begin
  v_item := 'trigger pedidos_limitar_columnas';
  drop trigger if exists pedidos_limitar_columnas on public.pedidos;

  v_item := 'public.limitar_columnas_pedido';
  drop function if exists public.limitar_columnas_pedido();

  v_item := 'mr_pedidos_insert';
  drop policy if exists mr_pedidos_insert on public.pedidos;
  create policy mr_pedidos_insert on public.pedidos for insert to authenticated
    with check ((select public.es_superadmin())
                or ((select public.rol_en(restaurante_id)) in ('dueno', 'cajero')
                    and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))));
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

drop table if exists pg_temp._mr21r_verif;
create temp table _mr21r_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('limitar_columnas_pedido ya no existe', to_regprocedure('public.limitar_columnas_pedido()') is null, null),
  ('el trigger pedidos_limitar_columnas ya no existe',
    not exists (select 1 from pg_trigger t where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_limitar_columnas'), null),
  ('pedidos vuelve a tener las 4 politicas mr_pedidos_*',
    (select count(*) = 4 and bool_and(policyname in ('mr_pedidos_select', 'mr_pedidos_insert', 'mr_pedidos_update', 'mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'), null),
  ('las 4 politicas llaman a mis_restaurantes_con_modulo',
    (select bool_and(coalesce(qual, '') || coalesce(with_check, '') like '%mis_restaurantes_con_modulo%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'), null),
  ('RLS sigue encendida en pedidos', (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass), null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion, E'\n  - ' order by orden) into malas from _mr21r_verif where not coalesce(ok, false);
  if malas is not null then
    raise exception E'LA REVERSA 21 SE REVIRTIO (no se cambio nada). Fallaron:\n  - %', malas;
  end if;
end
$do$;

notify pgrst, 'reload schema';

commit;

select orden, verificacion, case when coalesce(ok, false) then 'OK' else 'FALLA' end as estado
from _mr21r_verif order by orden;
