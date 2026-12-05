-- =============================================================
-- RIVO / TAQUEIROS 2.0 — REVERTIR EL SQL 20  (deja las politicas de pedidos EXACTAMENTE como estaban tras el SQL 10)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- CUANDO USARLO
--   Solo si, despues de correr supabase/20-blindar-comandas.sql, el panel de comandas deja de ver o escribir pedidos
--   de un restaurante que SI tiene el modulo encendido.
--
-- QUE HACE
--   Recrea las 4 politicas mr_pedidos_* tal como las dejo el SQL 10 (sin mirar el modulo) y borra mis_restaurantes_con_modulo.
--
-- QUE NO HACE
--   No toca ningun dato. SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO.
-- =============================================================

begin;

set local lock_timeout = '20s';

do $do$
declare
  v_paso constant text := '1 politicas';
  v_item text := '';
begin
  v_item := 'mr_pedidos_select'; drop policy if exists mr_pedidos_select on public.pedidos;
  create policy mr_pedidos_select on public.pedidos for select to authenticated
    using ((select public.es_superadmin()) or (select public.es_miembro(restaurante_id)));

  v_item := 'mr_pedidos_insert'; drop policy if exists mr_pedidos_insert on public.pedidos;
  create policy mr_pedidos_insert on public.pedidos for insert to authenticated
    with check ((select public.es_superadmin())
                or (select public.rol_en(restaurante_id)) in ('dueno', 'cajero'));

  v_item := 'mr_pedidos_update'; drop policy if exists mr_pedidos_update on public.pedidos;
  create policy mr_pedidos_update on public.pedidos for update to authenticated
    using ((select public.es_superadmin())
           or (select public.rol_en(restaurante_id)) in ('dueno', 'cajero', 'cocina'))
    with check (
      ((select public.es_superadmin())
       or (select public.rol_en(restaurante_id)) in ('dueno', 'cajero', 'cocina'))
      and estado in ('nuevo', 'en_preparacion', 'listo', 'entregado', 'cancelado')
    );

  v_item := 'mr_pedidos_delete'; drop policy if exists mr_pedidos_delete on public.pedidos;
  create policy mr_pedidos_delete on public.pedidos for delete to authenticated
    using ((select public.es_superadmin())
           or ((select public.rol_en(restaurante_id)) = 'dueno' and estado_pago <> 'aprobado'));

  v_item := 'public.mis_restaurantes_con_modulo';
  drop function if exists public.mis_restaurantes_con_modulo(text);
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

drop table if exists pg_temp._mr20r_verif;
create temp table _mr20r_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('mis_restaurantes_con_modulo ya no existe', to_regprocedure('public.mis_restaurantes_con_modulo(text)') is null, null),
  ('pedidos tiene exactamente las 4 politicas mr_pedidos_*',
    (select count(*) = 4 from pg_policies where schemaname = 'public' and tablename = 'pedidos'), null),
  ('ninguna politica de pedidos menciona ya al modulo',
    not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'pedidos'
                  and coalesce(qual, '') || coalesce(with_check, '') like '%mis_restaurantes_con_modulo%'), null),
  ('RLS sigue encendida en pedidos', (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass), null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion, E'\n  - ' order by orden) into malas from _mr20r_verif where not coalesce(ok, false);
  if malas is not null then
    raise exception E'LA REVERSA 20 SE REVIRTIO (no se cambio nada). Fallaron:\n  - %', malas;
  end if;
end
$do$;

notify pgrst, 'reload schema';

commit;

select orden, verificacion, case when coalesce(ok, false) then 'OK' else 'FALLA' end as estado
from _mr20r_verif order by orden;
