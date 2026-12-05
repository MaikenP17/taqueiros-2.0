-- =============================================================
-- RIVO / TAQUEIROS 2.0 — REVERTIR EL SQL 22  (quita la regla "solo el dueno cancela una venta de mostrador")
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- CUANDO USARLO
--   Solo si, despues de correr supabase/22-cancelar-mostrador-solo-dueno.sql, el panel deja de cambiar estados.
--
-- QUE HACE
--   * Quita el trigger pedidos_regla_cancelacion y su funcion regla_cancelacion_pedido.
--   * NO toca nada del SQL 21 (limitar_columnas_pedido y su trigger siguen igual).
--
-- QUE NO HACE
--   * NO borra las columnas cancelado_por / cancelado_en: ahi queda el rastro de las cancelaciones ya hechas. Son inofensivas.
--   * No toca ningun dato. SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO.
--
-- OJO: sin la regla, el cajero VUELVE a poder cancelar una venta de mostrador ya cobrada y nadie llena el rastro.
-- Es una reversa de emergencia: vuelve a correr el 22 cuanto antes.
-- =============================================================

begin;

set local lock_timeout = '20s';

do $do$
declare
  v_paso constant text := '1 reversa';
  v_item text := 'trigger pedidos_regla_cancelacion';
begin
  drop trigger if exists pedidos_regla_cancelacion on public.pedidos;

  v_item := 'public.regla_cancelacion_pedido';
  drop function if exists public.regla_cancelacion_pedido();
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

drop table if exists pg_temp._mr22r_verif;
create temp table _mr22r_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('regla_cancelacion_pedido ya no existe', to_regprocedure('public.regla_cancelacion_pedido()') is null, null),
  ('el trigger pedidos_regla_cancelacion ya no existe',
    not exists (select 1 from pg_trigger t where t.tgrelid = 'public.pedidos'::regclass and t.tgname = 'pedidos_regla_cancelacion'), null),
  ('siguen activos los triggers de pedidos de los SQL 10 y 21 (limitar_rol, limitar_columnas, proteger_pago, restaurante_inmutable)',
    (select count(*) = 4 from pg_trigger t
       where t.tgrelid = 'public.pedidos'::regclass and not t.tgisinternal and t.tgenabled <> 'D'
         and t.tgname in ('pedidos_limitar_rol', 'pedidos_limitar_columnas', 'pedidos_proteger_pago', 'pedidos_restaurante_inmutable')), null),
  ('RLS sigue encendida en pedidos', (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass), null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion, E'\n  - ' order by orden) into malas from _mr22r_verif where not coalesce(ok, false);
  if malas is not null then
    raise exception E'LA REVERSA 22 SE REVIRTIO (no se cambio nada). Fallaron:\n  - %', malas;
  end if;
end
$do$;

notify pgrst, 'reload schema';

commit;

select orden, verificacion, case when coalesce(ok, false) then 'OK' else 'FALLA' end as estado
from _mr22r_verif order by orden;
