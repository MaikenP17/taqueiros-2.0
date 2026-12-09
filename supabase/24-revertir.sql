-- =============================================================
-- RIVO / TAQUEIROS 2.0 — REVERTIR EL SQL 24  (quita la funcion cierre_caja)
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New query
--             (boton "Run without RLS")
--
-- CUANDO USARLO
--   Solo si, despues de correr supabase/24-cierre-de-caja.sql, quieres quitar el cierre de caja. El resto del historial y
--   el resumen de siempre (resumen_jornada) no dependen de esta funcion.
--
-- QUE HACE
--   * Borra la funcion public.cierre_caja(date, uuid). Nada mas. No toca ninguna tabla ni dato.
--   * SEGURO DE RE-EJECUTAR (idempotente) y ATOMICO.
--
-- OJO: con la funcion quitada, el cuadro de cierre de caja de historial.html muestra "No se pudo calcular".
-- =============================================================

begin;

set local lock_timeout = '20s';

do $do$
declare
  v_paso constant text := '1 reversa';
  v_item text := 'public.cierre_caja';
begin
  drop function if exists public.cierre_caja(date, uuid);
exception when others then
  raise exception 'MR paso %: % [elemento: %]', v_paso, sqlerrm, v_item using errcode = sqlstate;
end
$do$;

drop table if exists pg_temp._mr24r_verif;
create temp table _mr24r_verif as
select row_number() over () as orden, v.verificacion, v.ok, v.detalle
from (values
  ('cierre_caja ya no existe', to_regprocedure('public.cierre_caja(date,uuid)') is null, null),
  ('resumen_jornada sigue existiendo', to_regprocedure('public.resumen_jornada(date,uuid)') is not null, null),
  ('RLS sigue encendida en pedidos', (select c.relrowsecurity from pg_class c where c.oid = 'public.pedidos'::regclass), null)
) as v(verificacion, ok, detalle);

do $do$
declare
  malas text;
begin
  select string_agg(verificacion, E'\n  - ' order by orden) into malas from _mr24r_verif where not coalesce(ok, false);
  if malas is not null then
    raise exception E'LA REVERSA 24 SE REVIRTIO (no se cambio nada). Fallaron:\n  - %', malas;
  end if;
end
$do$;

notify pgrst, 'reload schema';

commit;

select orden, verificacion, case when coalesce(ok, false) then 'OK' else 'FALLA' end as estado
from _mr24r_verif order by orden;
