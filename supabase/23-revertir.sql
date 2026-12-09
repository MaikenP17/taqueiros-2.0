-- =============================================================
-- RIVO / TAQUEIROS 2.0 — REVERTIR EL SQL 23  (devuelve las politicas de pedidos y miembros a como estaban con el SQL 20)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- CUANDO USARLO
--   Solo si, despues de correr supabase/23-cerrar-huecos-superadmin.sql, algo que si debia funcionar deja de funcionar
--   (por ejemplo, una pantalla que escribia en miembros con la sesion del navegador).
--
-- QUE HACE
--   * mr_pedidos_delete vuelve a la version del SQL 20 (el superadmin con sesion puede borrar cualquier pedido).
--   * Vuelven mr_miembros_insert, mr_miembros_update y mr_miembros_delete (solo superadmin con sesion) y los permisos de escritura de miembros.
--
-- QUE NO HACE
--   * No toca ningun dato. SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO.
--
-- OJO: es una reversa de emergencia. Vuelve a abrir los dos huecos H2 y H3: vuelve a correr el 23 cuanto antes.
-- =============================================================

begin;

set local lock_timeout = '20s';

do $do$
declare
  v_paso constant text := '1 reversa';
  v_item text := 'mr_pedidos_delete';
begin
  drop policy if exists mr_pedidos_delete on public.pedidos;
  create policy mr_pedidos_delete on public.pedidos for delete to authenticated
    using ((select public.es_superadmin())
           or ((select public.rol_en(restaurante_id)) = 'dueno' and estado_pago <> 'aprobado'
               and restaurante_id in (select public.mis_restaurantes_con_modulo('comandas'))));

  v_item := 'permisos de miembros';
  grant insert, update, delete on table public.miembros to authenticated;

  v_item := 'mr_miembros_insert';
  drop policy if exists mr_miembros_insert on public.miembros;
  create policy mr_miembros_insert on public.miembros for insert to authenticated
    with check ((select public.es_superadmin()));

  v_item := 'mr_miembros_update';
  drop policy if exists mr_miembros_update on public.miembros;
  create policy mr_miembros_update on public.miembros for update to authenticated
    using ((select public.es_superadmin())) with check ((select public.es_superadmin()));

  v_item := 'mr_miembros_delete';
  drop policy if exists mr_miembros_delete on public.miembros;
  create policy mr_miembros_delete on public.miembros for delete to authenticated
    using ((select public.es_superadmin()));
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

drop table if exists pg_temp._mr23r_verif;
create temp table _mr23r_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('mr_pedidos_delete existe otra vez (version del SQL 20, sin la exigencia de pago para el superadmin)',
    (select count(*) = 1 and bool_and(cmd = 'DELETE' and qual like '%es_superadmin%' and qual like '%comandas%' and qual like '%aprobado%' and qual like '%dueno%'
                                      and qual not like '%rechazado%')
       from pg_policies where schemaname = 'public' and tablename = 'pedidos' and policyname = 'mr_pedidos_delete'),
    null),
  ('las politicas de escritura de miembros vuelven a ser solo del superadmin',
    (select count(*) = 3 and bool_and(coalesce(qual, with_check) like '%es_superadmin%')
       from pg_policies where schemaname = 'public' and tablename = 'miembros' and policyname in ('mr_miembros_insert', 'mr_miembros_update', 'mr_miembros_delete')),
    null),
  ('authenticated vuelve a tener permiso de insert, update y delete sobre miembros',
    has_table_privilege('authenticated', 'public.miembros', 'insert') and has_table_privilege('authenticated', 'public.miembros', 'update')
      and has_table_privilege('authenticated', 'public.miembros', 'delete'),
    null),
  ('miembros tiene otra vez select, insert, update y delete',
    (select count(*) = 4 and bool_and(policyname in ('mr_miembros_select', 'mr_miembros_insert', 'mr_miembros_update', 'mr_miembros_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'miembros'),
    (select string_agg(policyname, ', ') from pg_policies where schemaname = 'public' and tablename = 'miembros')),
  ('pedidos sigue con exactamente select, update y delete',
    (select count(*) = 3 and bool_and(policyname in ('mr_pedidos_select', 'mr_pedidos_update', 'mr_pedidos_delete'))
       from pg_policies where schemaname = 'public' and tablename = 'pedidos'),
    null),
  ('RLS sigue encendida en pedidos y en miembros',
    (select count(*) = 2 and bool_and(c.relrowsecurity) from pg_class c where c.oid in ('public.pedidos'::regclass, 'public.miembros'::regclass)),
    null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion, E'\n  - ' order by orden) into malas from _mr23r_verif where not coalesce(ok, false);
  if malas is not null then
    raise exception E'LA REVERSA 23 SE REVIRTIO (no se cambio nada). Fallaron:\n  - %', malas;
  end if;
end
$do$;

notify pgrst, 'reload schema';

commit;

select orden, verificacion, case when coalesce(ok, false) then 'OK' else 'FALLA' end as estado
from _mr23r_verif order by orden;
