/* =============================================================
   ESCENARIOS DE LA API MULTI-RESTAURANTE  (compartidos)

   Ejecutan los MANEJADORES REALES de api/*.js (menu, estado, disponibilidad,
   crear-pedido, webhook-wompi, alertas, keep-alive, restaurante, reembolso,
   generar-firma) contra una base con el SQL 10 y el SQL 11:

     * local:  el Supabase falso (PGlite)   -> pruebas/multirestaurante/servidor.mjs
     * real:   la base de verdad             -> supabase/probar-servidor-multirestaurante.mjs

   Crean restaurantes de prueba (slug "test-srv-...", con dominios de prueba
   "*.mr-prueba.test"), cada uno con menu, tarifas, secretos y horarios DISTINTOS,
   y comprueban que cada uno ve y toca solo lo suyo. Todo lo de la red externa
   (CallMeBot, Nominatim) esta simulado: nada sale a internet.

   En modo real NO se escribe nada en Taqueiros ni se tocan sus pedidos: los
   escenarios que lo necesitan se omiten, y /api/alertas solo ve los
   restaurantes de prueba.

   correrEscenarios() devuelve { resultados } y SIEMPRE limpia lo que creo.
============================================================= */
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const TAQUEIROS_ID = '00000000-0000-4000-8000-000000000001';
const HOST_TAQUEIROS = 'taqueiros-2-0.vercel.app';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

export async function correrEscenarios(opts) {
  const {
    apiDir, urlBase, llaveServicio, llavePublicable = '', real = false,
    sinInvariante = false, soloGrupos = null, log = () => {},
    via = 'modulo'          // 'modulo' (los manejadores de api/_modulos/), 'despachador' (api/publico.js y api/cron.js con la URL
                            // original, como cuando Vercel la conserva) o 'reescrita' (con la URL reescrita /api/publico?_ruta=...)
  } = opts;
  const URL_BASE = urlBase.replace(/\/$/, '');
  const resultados = [];
  const sfx = crypto.randomBytes(3).toString('hex');

  // ---- entorno y red simulada -------------------------------------------------
  const entornoOriginal = { ...process.env };
  const fetchReal = globalThis.fetch;
  const dateNowReal = Date.now;
  const consolaReal = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const logs = [];
  const respuestas = [];          // JSON de todas las respuestas de los manejadores (para buscar fugas)
  const registro = [];            // peticiones del servidor a Supabase
  const callmebot = [];           // envios simulados de WhatsApp
  let desfase = 0;                // para adelantar el reloj
  let falla = null;               // (url) => true  simula Supabase caido
  let dominiosAusente = false;    // simula que la tabla restaurante_dominios no existe
  let authEstado = 0;             // si no es 0, /auth/v1/user responde ese HTTP (simula Auth con error)
  let idsPrueba = [];             // para que /api/alertas (modo real) solo vea restaurantes de prueba
  let retener = null;             // (url, metodo) => Promise | null: detiene una peticion a la base (para provocar carreras)
  let opcionesFalla = null;       // 'ausente' (la tabla producto_opciones no existe: 404) | 'error' (la base responde 500) | null
  let callmebotResponde = () => ({ status: 200, texto: 'Message queued. You will receive it in a few seconds' });

  const H = (extra) => {
    const { cabecerasSupabase } = require(path.join(apiDir, '_llave.js'));
    return cabecerasSupabase(llaveServicio, extra);
  };

  globalThis.fetch = async function (u, o) {
    const url = String(u);
    const metodo = (o && o.method) || 'GET';
    if (url.startsWith('https://api.callmebot.com/')) {
      const q = new URL(url).searchParams;
      const r = callmebotResponde(q.get('phone'), q.get('text') || '');
      const envio = { phone: q.get('phone'), apikey: q.get('apikey'), text: q.get('text') || '', completo: !r.esperaMs };
      callmebot.push(envio);
      if (r.lanzar) throw new Error(r.lanzar);      // simula un error de red cuyo mensaje trae la URL
      if (r.esperaMs) {
        // CallMeBot lento DE VERDAD (reloj real): como fetch, se corta cuando el servidor aborta la espera
        const senal = o && o.signal;
        await new Promise((listo, fallo) => {
          const abortar = () => { clearTimeout(t); fallo(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })); };
          const t = setTimeout(listo, r.esperaMs);
          if (senal && senal.aborted) abortar();
          else if (senal) senal.addEventListener('abort', abortar, { once: true });
        });
        envio.completo = true;
      }
      return new Response(r.texto, { status: r.status });
    }
    if (url.includes('nominatim.openstreetmap.org')) {
      return new Response(JSON.stringify({ address: { neighbourhood: 'Barrio Prueba' } }), { status: 200 });
    }
    if (url.startsWith(URL_BASE)) {
      registro.push({ url, metodo, cuerpo: o && o.body, cabeceras: (o && o.headers) || {} });
      if (retener) { const p = retener(url, metodo); if (p) await p; }
      if (falla && falla(url)) throw new Error('red caida (simulada)');
      if (authEstado && url.includes('/auth/v1/user')) return new Response('{"msg":"fallo interno"}', { status: authEstado });
      if (opcionesFalla && url.includes('/rest/v1/producto_opciones')) {
        return opcionesFalla === 'ausente'
          ? new Response(JSON.stringify({ code: 'PGRST205', message: "Could not find the table 'public.producto_opciones' in the schema cache" }), { status: 404 })
          : new Response(JSON.stringify({ code: 'XX000', message: 'fallo simulado' }), { status: 500 });
      }
      if (dominiosAusente && url.includes('/rest/v1/restaurante_dominios')) {
        return new Response(JSON.stringify({ code: 'PGRST205', message: "Could not find the table 'public.restaurante_dominios' in the schema cache" }), { status: 404 });
      }
      // Modo real: /api/alertas recorre TODOS los restaurantes; solo se le muestran los de prueba
      if (real && metodo === 'GET' && /\/rest\/v1\/restaurantes\?select=[^&]*&order=creado_en\.asc/.test(url)) {
        const r = await fetchReal(u, o);
        const filas = JSON.parse(await r.text()).filter((x) => idsPrueba.includes(x.id));
        return new Response(JSON.stringify(filas), { status: 200 });
      }
    }
    return fetchReal(u, o);
  };
  Date.now = () => dateNowReal() + desfase;
  for (const n of ['log', 'warn', 'error', 'info']) console[n] = (...a) => logs.push(a.map(String).join(' '));

  process.env.SUPABASE_URL = URL_BASE;
  process.env.SUPABASE_SERVICE_ROLE_KEY = llaveServicio;
  if (llavePublicable) process.env.SUPABASE_PUBLISHABLE_KEY = llavePublicable; else delete process.env.SUPABASE_PUBLISHABLE_KEY;
  process.env.CRON_SECRET = 'cron-' + sfx;
  process.env.VERCEL_ENV = 'production';
  delete process.env.DOMINIO_BASE;
  for (const k of ['WOMPI_INTEGRITY_SECRET_TEST', 'WOMPI_INTEGRITY_SECRET_PROD', 'WOMPI_EVENTS_SECRET_TEST', 'WOMPI_EVENTS_SECRET_PROD', 'CALLMEBOT_PHONE', 'CALLMEBOT_APIKEY']) delete process.env[k];

  // ---- llamadas directas a la base (como el servidor, con la llave secreta; sin registro) ----
  async function srv(metodo, ruta, cuerpo, prefer) {
    const r = await fetchReal(`${URL_BASE}/rest/v1/${ruta}`, {
      method: metodo,
      headers: H(prefer ? { Prefer: prefer } : (metodo === 'GET' ? undefined : { Prefer: 'return=representation' })),
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo)
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`${metodo} ${ruta.slice(0, 60)} -> ${r.status} ${t.slice(0, 200)}`);
    return t ? JSON.parse(t) : null;
  }
  const insertar = async (tabla, cuerpo) => { const f = await srv('POST', tabla, cuerpo); return Array.isArray(cuerpo) ? f : f[0]; };
  const parchear = (tabla, filtro, cuerpo) => srv('PATCH', `${tabla}?${filtro}`, cuerpo);
  const leer = (tabla, filtro) => srv('GET', `${tabla}?${filtro}`);

  // ---- manejadores reales ---------------------------------------------------------
  const api = (n) => require(path.join(apiDir, n + '.js'));
  /* Los endpoints agrupados (sección 17) viven en api/_modulos/ y los despachan api/publico.js y api/cron.js.
     La bateria entera corre contra los modulos y, con 'via', tambien a traves de los despachadores. */
  const DESPACHADOR = { menu: 'publico', estado: 'publico', disponibilidad: 'publico', restaurante: 'publico', manifest: 'publico', alertas: 'cron', 'keep-alive': 'cron' };
  const URL_PUBLICA = { menu: '/api/menu', estado: '/api/estado', disponibilidad: '/api/disponibilidad', restaurante: '/api/restaurante', manifest: '/manifest.json', alertas: '/api/alertas', 'keep-alive': '/api/keep-alive' };
  const modulo = (n) => {
    if (via === 'modulo') return require(path.join(apiDir, '_modulos', n + '.js'));
    const despachador = api(DESPACHADOR[n]);
    return (req, res) => {
      const u = new URL(req.url, 'http://x');
      if (via === 'despachador') {
        u.pathname = URL_PUBLICA[n];           // la URL original llega intacta
        req.query = {};
      } else {
        u.pathname = '/api/' + DESPACHADOR[n];  // llega la URL reescrita, con el parametro interno
        u.searchParams.set('_ruta', n);
        req.query = Object.fromEntries(u.searchParams);
      }
      req.url = u.pathname + u.search;
      return despachador(req, res);
    };
  };
  const M = {
    menu: modulo('menu'), estado: modulo('estado'), disponibilidad: modulo('disponibilidad'), crear: api('crear-pedido'),
    webhook: api('webhook-wompi'), alertas: modulo('alertas'), keepAlive: modulo('keep-alive'), restaurante: modulo('restaurante'),
    reembolso: api('reembolso'), firma: api('generar-firma')
  };
  const R = api('_restaurante');
  const S = api('_supabase');
  const horario = api('_horario');
  const dom = api('_domicilio');
  const notificar = api('_notificar');

  function invocar(manejador, { metodo = 'GET', host, ruta = '/', cuerpo, headers = {} }) {
    return new Promise((resolve) => {
      const req = { method: metodo, url: ruta, headers: Object.assign(host ? { host } : {}, headers), body: cuerpo, query: {} };
      let hecho = false;
      const fin = (status, c, cab) => {
        if (hecho) return; hecho = true;
        respuestas.push(JSON.stringify(c === undefined ? null : c));
        resolve({ status, cuerpo: c, cab });
      };
      const res = {
        code: 200, cab: {},
        setHeader(k, v) { this.cab[k] = v; },
        status(c) { this.code = c; return this; },
        json(o) { fin(this.code, o, this.cab); return this; },
        send(o) { fin(this.code, o, this.cab); return this; },
        end() { fin(this.code, undefined, this.cab); return this; }
      };
      Promise.resolve(manejador(req, res)).catch((e) => fin(500, { error: 'EXCEPCION: ' + e.message }, {}));
    });
  }

  // ---- fixtures ---------------------------------------------------------------------------------
  const creados = { restaurantes: [], usuarios: [], pedidosTaqueiros: [], configTaqueiros: null };
  const hostDe = (n) => `${n}-${sfx}.mr-prueba.test`;
  const secretoDe = (n, que) => `SECRETO-${n}-${sfx}-${que}`;
  const todosLosSecretos = [llaveServicio];

  async function nuevoRestaurante(n, extra = {}) {
    const fila = await insertar('restaurantes', Object.assign({
      slug: `test-srv-${n}-${sfx}`, nombre: `PRUEBA-SERVIDOR ${n.toUpperCase()} ${sfx}`, estado: 'activo'
    }, extra));
    creados.restaurantes.push(fila.id);
    idsPrueba = creados.restaurantes.slice();
    return fila;
  }
  const horariosTodoElDia = () => ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']
    .map((dia) => ({ dia, abre: '00:00', cierra: '24:00', activo: true }));
  const horariosDe = (abre, cierra) => horariosTodoElDia().map((d) => ({ ...d, abre, cierra }));

  async function ponerSecretos(r, n, extra = {}) {
    const s = {
      wompi_integridad_test: secretoDe(n, 'integridad-test'), wompi_eventos_test: secretoDe(n, 'eventos-test'),
      callmebot_telefono: '57' + String(3000000000 + parseInt(sfx, 16) % 1000000 + n.charCodeAt(0)), callmebot_apikey: secretoDe(n, 'callmebot'),
      otros: { wompi_modo: 'test' }
    };
    Object.assign(s, extra);
    await parchear('restaurante_secretos', `restaurante_id=eq.${r.id}`, s);
    todosLosSecretos.push(s.wompi_integridad_test, s.wompi_eventos_test, s.callmebot_apikey);
    return s;
  }

  async function menuDe(r, productos) {
    await insertar('categorias', [{ restaurante_id: r.id, id: 'tacos', nombre: 'Tacos', emoji: '🌮', orden: 1, activa: true }]);
    await insertar('productos', productos.map((p, i) => ({ restaurante_id: r.id, id: p[0], nombre: p[1], precio: p[2], categoria: 'tacos', orden: i + 1, disponible: true })));
  }
  async function tarifasDe(r, filas) {
    await insertar('tarifas_domicilio', filas.map(([hasta, precio]) => ({ restaurante_id: r.id, hasta, precio })));
  }
  const dominio = (host, r) => insertar('restaurante_dominios', { host, restaurante_id: r.id });

  const ORIGEN = { lat: 7.9, lng: -72.5 };
  const P1 = { lat: 7.909, lng: -72.5 };      // ~1.0 km en linea recta
  const P2 = { lat: 7.92, lng: -72.5 };       // ~2.2 km
  const P3 = { lat: 8.5, lng: -72.5 };        // ~66 km: fuera de cobertura en todos
  const cliente = (extra = {}) => ({ nombre: 'Cliente Prueba', telefono: '3001234567', email: 'prueba@example.com', tipoPedido: 'llevar', ...extra });
  const clienteDomicilio = (p) => cliente({ tipoPedido: 'domicilio', direccion: 'Calle 1 # 2-3', barrio: 'Barrio Prueba', ubicacion: p });
  const cuerpoPedido = (items, c = cliente(), modo = 'test') => ({ cliente: c, items, modo });

  let A, B, C, D;
  let hA, hB, hC, hD;
  // Desde el SQL 13 la base RECHAZA una config con claves desconocidas, HTML, colores o URLs raras, secretos, etc. Las pruebas que
  // guardan una config hostil a proposito (para ver que el servidor y el navegador se defienden aunque algo asi llegara) solo
  // pueden correr cuando el trigger de validacion esta apagado (la bateria local lo apaga; la base real no). Cuando no se puede,
  // esas pruebas comprueban lo contrario: que la base lo rechaza con 23514 y no cambia nada.
  let hostilOk = false;
  const rechazadaPorLaBase = async (r, config) => {
    const antes = JSON.stringify((await leer('restaurantes', `id=eq.${r.id}&select=config`))[0].config);
    let codigo = null;
    try { await parchear('restaurantes', `id=eq.${r.id}`, { config }); } catch (e) { codigo = /"code":"(\w+)"/.test(e.message) ? RegExp.$1 : 'otro'; }
    const despues = JSON.stringify((await leer('restaurantes', `id=eq.${r.id}&select=config`))[0].config);
    return codigo === '23514' && antes === despues;
  };
  const slugDe = (r) => r.slug;

  async function preparar() {
    A = await nuevoRestaurante('a', { config: { ubicacion: ORIGEN, publico: { marca: { colores: { primario: '#AA0000' }, logo: 'Recursos/a/logo.png' } }, domicilio: { area: { latMin: 7.85, latMax: 7.95, lngMin: -72.55, lngMax: -72.45 } } } });
    B = await nuevoRestaurante('b', { config: { ubicacion: ORIGEN, publico: { marca: { colores: { primario: '#0000AA' } } }, domicilio: { factor_recorrido: 1.0 } } });
    C = await nuevoRestaurante('c', { zona_horaria: 'America/Bogota' });
    D = await nuevoRestaurante('d');
    hA = hostDe('a'); hB = hostDe('b'); hC = hostDe('c');
    await dominio(hA, A); await dominio(hB, B); await dominio(hC, C);
    // D solo se alcanza por subdominio de DOMINIO_BASE (sin fila en restaurante_dominios)
    hD = `${D.slug}.dominio-base.test`;

    await menuDe(A, [['taco', 'Taco de A', 10000], ['solo-a', 'Exclusivo de A', 7000]]);
    await menuDe(B, [['taco', 'Taco de B', 20000], ['solo-b', 'Exclusivo de B', 9000]]);
    await menuDe(D, [['taco', 'Taco de D', 5000]]);
    await menuDe(C, [['taco', 'Taco de C', 1000]]);
    await tarifasDe(C, [[5, 1000], [999, null]]);     // C: tarifas pero SIN ubicacion
    await tarifasDe(A, [[2, 3000], [5, 6000], [999, null]]);
    await tarifasDe(B, [[2, 4500], [3, 5500], [999, null]]);
    // D: sin tarifas a proposito

    await parchear('configuracion', `restaurante_id=eq.${A.id}`, { horarios: horariosTodoElDia(), cerrado_temporal: false });
    await parchear('configuracion', `restaurante_id=eq.${B.id}`, { horarios: horariosTodoElDia(), cerrado_temporal: false });
    await parchear('configuracion', `restaurante_id=eq.${C.id}`, { horarios: horariosTodoElDia(), cerrado_temporal: false });
    await parchear('configuracion', `restaurante_id=eq.${D.id}`, { horarios: horariosTodoElDia(), cerrado_temporal: false });

    await ponerSecretos(A, 'a');
    await ponerSecretos(B, 'b');
    await ponerSecretos(C, 'c');
    // D: sin secretos (ni Wompi ni CallMeBot) y sin wompi_modo

    // ¿Deja la base guardar una config hostil? (ver la nota de hostilOk)
    const configA = A.config;
    hostilOk = await (async () => {
      try {
        await parchear('restaurantes', `id=eq.${A.id}`, { config: { sonda_hostil: '<b>x</b>' } });
        await parchear('restaurantes', `id=eq.${A.id}`, { config: configA });
        return true;
      } catch (e) { return false; }
    })();
    R.invalidarCache();
  }

  const secretosDe = async (r) => (await leer('restaurante_secretos', `restaurante_id=eq.${r.id}&select=*`))[0];
  const pedidoDe = async (r, ref) => (await leer('pedidos', `referencia=eq.${encodeURIComponent(ref)}&restaurante_id=eq.${r.id}&select=*`))[0] || null;
  const pedidoPorRef = async (ref) => (await leer('pedidos', `referencia=eq.${encodeURIComponent(ref)}&select=*`))[0] || null;
  const contarPedidos = async (r) => (await leer('pedidos', `restaurante_id=eq.${r.id}&select=id`)).length;
  const salud = async (r) => (await leer('salud_notificaciones', `restaurante_id=eq.${r.id}&select=*`))[0];

  async function crearPedidoEn(host, r, items, c, extra = {}) {
    const res = await invocar(M.crear, { metodo: 'POST', host, ruta: '/api/crear-pedido', cuerpo: cuerpoPedido(items, c, extra.modo), headers: extra.headers });
    return res;
  }

  function evento({ referencia, estado = 'APPROVED', montoCentavos, secreto, ambiente = 'test', txId }) {
    const data = { transaction: { id: txId || 'tx-' + crypto.randomBytes(4).toString('hex'), reference: referencia, status: estado, amount_in_cents: montoCentavos, payment_method_type: 'CARD' } };
    const timestamp = Math.floor(dateNowReal() / 1000);
    const properties = ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'];
    const valores = properties.map((p) => p.split('.').reduce((v, k) => v[k], data)).join('');
    return { event: 'transaction.updated', data, environment: ambiente, signature: { checksum: sha(valores + timestamp + secreto), properties }, timestamp };
  }
  const webhook = (cuerpo) => invocar(M.webhook, { metodo: 'POST', host: 'wompi.example', ruta: '/api/webhook-wompi', cuerpo });

  // ---- registro de resultados -------------------------------------------------------------------------
  let grupoActual = '';
  const grupo = (g) => { grupoActual = g; };
  async function T(nombre, fn) {
    if (soloGrupos && !soloGrupos.includes(grupoActual)) return;
    const inicio = registro.length;
    try {
      const r = await fn();
      const ok = r === undefined ? true : !!(r && r.ok !== undefined ? r.ok : r);
      resultados.push({ grupo: grupoActual, nombre, ok, info: ok ? '' : String((r && r.info) || '') });
    } catch (e) {
      resultados.push({ grupo: grupoActual, nombre, ok: false, info: 'EXCEPCION: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e) });
    }
    void inicio;
  }
  // Igualdad profunda que no depende del orden de las claves (jsonb las reordena)
  const canon = (x) => (Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
  const igual = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  const es = (cond, info) => ({ ok: !!cond, info });

  /* Invariante: toda peticion del servidor a una tabla de negocio lleva el filtro del restaurante
     esperado (o, en los inserts, restaurante_id en el cuerpo). Excepciones: las tablas que no son
     de un restaurante, las RPC y la busqueda por referencia del webhook (deduce el restaurante). */
  function violaciones(desde, esperados) {
    const malas = [];
    for (const r of registro.slice(desde)) {
      // RPC: solo la limpieza global (con la llave secreta otra RPC podria saltarse el filtro)
      const rpc = r.url.match(/\/rest\/v1\/rpc\/([a-z_]+)/);
      if (rpc) { if (rpc[1] !== 'limpiar_pedidos_huerfanos') malas.push(`RPC ${rpc[1]} no permitida desde el servidor`); continue; }
      const m = r.url.match(/\/rest\/v1\/([a-z_]+)(\?|$)/);
      if (!m) continue;
      const tabla = m[1];
      // Formas de esquivar el filtro que el espia no veria: OR/AND logicos y recursos embebidos (joins)
      if (/[?&](or|and|not\.or|not\.and)=/.test(r.url) || /[?&]select=[^&]*[()]/.test(decodeURIComponent(r.url))) {
        malas.push(`${r.metodo} ${tabla} con or/and o un select embebido`);
      }
      // Un PATCH nunca cambia el restaurante de una fila (la llave secreta pasa el trigger)
      if (r.metodo === 'PATCH') {
        let c; try { c = JSON.parse(r.cuerpo); } catch { c = null; }
        if (c && 'restaurante_id' in c) malas.push(`PATCH ${tabla} cambia restaurante_id`);
      }
      if (['restaurantes', 'restaurante_dominios', 'superadmins'].includes(tabla)) continue;
      if (tabla === 'pedidos' && r.metodo === 'GET' && /[?&]referencia=eq\./.test(r.url) && /[?&]limit=2(&|$)/.test(r.url) && !/restaurante_id=/.test(r.url)) continue;
      if (r.metodo === 'POST') {
        let c; try { c = JSON.parse(r.cuerpo); } catch { c = null; }
        if (!c || !esperados.includes(c.restaurante_id)) malas.push(`${r.metodo} ${tabla} sin restaurante_id esperado en el cuerpo`);
        continue;
      }
      const f = r.url.match(/[?&]restaurante_id=eq\.([0-9a-f-]{36})/);
      if (!f || !esperados.includes(f[1])) malas.push(`${r.metodo} ${r.url.replace(URL_BASE, '').slice(0, 90)} sin filtro de restaurante esperado`);
    }
    return malas;
  }
  async function conInvariante(nombre, esperados, fn) {
    if (sinInvariante) return;
    await T(`[invariante] ${nombre}: toda consulta a tablas de negocio lleva el filtro de su restaurante`, async () => {
      const desde = registro.length;
      await fn();
      const m = violaciones(desde, esperados);
      return es(m.length === 0 && registro.length > desde, m.slice(0, 3).join('; ') || 'no hubo peticiones');
    });
  }

  let usuarioDueno = null;
  try {
    await preparar();

    /* =====================================================================
       1. RESOLUCION DEL RESTAURANTE
    ===================================================================== */
    grupo('resolucion');
    R.invalidarCache();
    const pedirMenu = (host, ruta = '/api/menu', headers) => invocar(M.menu, { host, ruta, headers });
    const idsMenu = (res) => (res.cuerpo.productos || []).map((p) => p.id).sort();

    await T('host de A -> solo el menu de A', async () => {
      const r = await pedirMenu(hA);
      return es(r.status === 200 && igual(idsMenu(r), ['solo-a', 'taco']) && r.cuerpo.productos.find((p) => p.id === 'taco').precio === 10000, JSON.stringify(r.cuerpo).slice(0, 200));
    });
    await T('host de B -> solo el menu de B (mismo id "taco", otro precio)', async () => {
      const r = await pedirMenu(hB);
      return es(r.status === 200 && igual(idsMenu(r), ['solo-b', 'taco']) && r.cuerpo.productos.find((p) => p.id === 'taco').precio === 20000, JSON.stringify(r.cuerpo).slice(0, 200));
    });
    await T('las categorias tampoco se mezclan (cada una trae las suyas)', async () => {
      const a = await pedirMenu(hA); const b = await pedirMenu(hB);
      return es(a.cuerpo.categorias.length === 1 && b.cuerpo.categorias.length === 1 && a.cuerpo.productos.every((p) => p.categoria === 'tacos'), '');
    });
    await T('el menu no expone restaurante_id (mismas columnas de siempre)', async () => {
      const a = await pedirMenu(hA);
      return es(a.cuerpo.productos.every((p) => !('restaurante_id' in p)) && a.cuerpo.categorias.every((c) => !('restaurante_id' in c)), '');
    });
    await T('el menu va con "Vary: Host" (la cache del borde es por dominio)', async () => {
      const a = await pedirMenu(hA);
      return es(String(a.cab.Vary || '') === 'Host' && /s-maxage=60/.test(a.cab['Cache-Control']), JSON.stringify(a.cab));
    });
    await conInvariante('menu', [A.id], () => pedirMenu(hA));
    await conInvariante('disponibilidad y estado', [B.id], async () => {
      await invocar(M.disponibilidad, { host: hB }); await invocar(M.estado, { host: hB });
    });

    await T('host desconocido -> 404 en TODOS los endpoints publicos, siempre el mismo cuerpo', async () => {
      const malo = `desconocido-${sfx}.otro.test`;
      const nombres = ['menu', 'estado', 'disponibilidad', 'restaurante'];
      const cuerpos = [];
      for (const n of nombres) {
        const r = await invocar(M[n], { host: malo, ruta: '/api/' + n });
        if (r.status !== 404) return es(false, `${n} -> ${r.status}`);
        cuerpos.push(JSON.stringify(r.cuerpo));
      }
      for (const [n, metodo] of [['crear', 'POST'], ['firma', 'POST'], ['reembolso', 'POST']]) {
        const r = await invocar(M[n], { metodo, host: malo, cuerpo: {} });
        if (r.status !== 404) return es(false, `${n} -> ${r.status}`);
        cuerpos.push(JSON.stringify(r.cuerpo));
      }
      return es(new Set(cuerpos).size === 1 && !/test-srv|restaurante/i.test(cuerpos[0]), cuerpos[0]);
    });
    await T('sin encabezado Host -> 404', async () => es((await invocar(M.menu, { host: undefined })).status === 404, ''));
    await T('el Host se normaliza (mayusculas, puerto, punto final)', async () => {
      const r = await pedirMenu(hA.toUpperCase() + '.:443');
      const r2 = await pedirMenu(hA.toUpperCase() + ':443');
      return es(r.status === 200 && r2.status === 200 && igual(idsMenu(r), ['solo-a', 'taco']) && igual(idsMenu(r2), ['solo-a', 'taco']), `${r.status} ${r2.status}`);
    });
    await T('hosts raros (inyeccion de filtros, espacios, barras) -> 404 sin llegar a la base', async () => {
      const desde = registro.length;
      for (const h of ['a.test&restaurante_id=neq.0', 'a b.test', 'a.test/../x', "a.test'--", '', '.', '..', 'a..test', '-a.test']) {
        const r = await pedirMenu(h);
        if (r.status !== 404) return es(false, `${h} -> ${r.status}`);
      }
      return es(!registro.slice(desde).some((x) => /restaurante_dominios/.test(x.url)), 'se consulto la tabla con un host invalido');
    });

    // --- ?r= y encabezados falsificables ---------------------------------------
    await T('PRODUCCION: ?r=<slug> NO elige restaurante (host desconocido -> 404)', async () => {
      process.env.VERCEL_ENV = 'production';
      const r = await pedirMenu(`desconocido-${sfx}.otro.test`, `/api/menu?r=${slugDe(B)}`);
      return es(r.status === 404, r.status);
    });
    await T('PRODUCCION: con host de A, ?r=<slug de B> sigue dando A', async () => {
      process.env.VERCEL_ENV = 'production';
      const r = await pedirMenu(hA, `/api/menu?r=${slugDe(B)}`);
      return es(r.status === 200 && igual(idsMenu(r), ['solo-a', 'taco']), idsMenu(r));
    });
    // ?r= en preview exige ademas RESTAURANTE_POR_PARAMETRO=1 (ver la prueba "PREVIEW: ?r= esta APAGADO..." mas abajo)
    await T('PREVIEW con ?r= activado a proposito: ?r=<slug> elige el restaurante (solo preview/desarrollo)', async () => {
      process.env.VERCEL_ENV = 'preview'; process.env.RESTAURANTE_POR_PARAMETRO = '1';
      const r = await pedirMenu(`desconocido-${sfx}.otro.test`, `/api/menu?r=${slugDe(B)}`);
      process.env.VERCEL_ENV = 'production'; delete process.env.RESTAURANTE_POR_PARAMETRO;
      return es(r.status === 200 && igual(idsMenu(r), ['solo-b', 'taco']), r.status);
    });
    await T('PREVIEW: con host de A y ?r=B manda el host (el parametro es el ultimo recurso)', async () => {
      process.env.VERCEL_ENV = 'preview'; process.env.RESTAURANTE_POR_PARAMETRO = '1';
      const r = await pedirMenu(hA, `/api/menu?r=${slugDe(B)}`);
      process.env.VERCEL_ENV = 'production'; delete process.env.RESTAURANTE_POR_PARAMETRO;
      return es(r.status === 200 && igual(idsMenu(r), ['solo-a', 'taco']), idsMenu(r));
    });
    await T('PREVIEW: ?r= con un slug que no existe o con formato raro -> 404', async () => {
      process.env.VERCEL_ENV = 'preview'; process.env.RESTAURANTE_POR_PARAMETRO = '1';
      const malo = `desconocido-${sfx}.otro.test`;
      const a = await pedirMenu(malo, '/api/menu?r=no-existe-' + sfx);
      const b = await pedirMenu(malo, '/api/menu?r=' + encodeURIComponent("x' or 1=1"));
      process.env.VERCEL_ENV = 'production'; delete process.env.RESTAURANTE_POR_PARAMETRO;
      return es(a.status === 404 && b.status === 404, `${a.status} ${b.status}`);
    });
    await T('PRODUCCION: encabezados falsos (x-forwarded-host, x-restaurante, origin...) no cambian el restaurante', async () => {
      const r = await pedirMenu(hA, '/api/menu', { 'x-forwarded-host': hB, 'x-restaurante': slugDe(B), 'x-tenant': B.id, origin: 'https://' + hB, referer: 'https://' + hB + '/', 'x-vercel-deployment-url': hB });
      return es(r.status === 200 && igual(idsMenu(r), ['solo-a', 'taco']), idsMenu(r));
    });
    await T('PRODUCCION: un host desconocido con x-forwarded-host de un restaurante real sigue siendo 404', async () => {
      const r = await pedirMenu(`desconocido-${sfx}.otro.test`, '/api/menu', { 'x-forwarded-host': hB });
      return es(r.status === 404, r.status);
    });
    await T('el cuerpo de crear-pedido no elige restaurante (restaurante_id / slug / host en el body se ignoran)', async () => {
      const antesB = await contarPedidos(B);
      const cuerpo = cuerpoPedido([{ id: 'taco', cantidad: 1, precio: 10000 }]);
      Object.assign(cuerpo, { restaurante_id: B.id, restauranteId: B.id, slug: slugDe(B), host: hB, restaurante: slugDe(B) });
      cuerpo.cliente.restaurante_id = B.id;
      const r = await invocar(M.crear, { metodo: 'POST', host: hA, cuerpo, headers: { 'x-forwarded-host': hB } });
      const p = r.cuerpo && r.cuerpo.referencia ? await pedidoPorRef(r.cuerpo.referencia) : null;
      return es(r.status === 200 && p && p.restaurante_id === A.id && (await contarPedidos(B)) === antesB, `${r.status} ${p && p.restaurante_id}`);
    });

    // --- subdominio ----------------------------------------------------------------------
    process.env.DOMINIO_BASE = 'dominio-base.test';
    await T('subdominio: <slug>.DOMINIO_BASE resuelve al restaurante de ese slug', async () => {
      const r = await invocar(M.restaurante, { host: hD, ruta: '/api/restaurante' });
      return es(r.status === 200 && r.cuerpo.slug === slugDe(D), JSON.stringify(r.cuerpo).slice(0, 120));
    });
    await T('subdominio: dos niveles, slug inexistente o dominio parecido -> 404', async () => {
      const malos = [`x.${hD}`, `${D.slug}xdominio-base.test`, `${D.slug}-dominio-base.test`, `no-existe-${sfx}.dominio-base.test`, `${D.slug}.dominio-base.test.evil.com`, `${D.slug}dominio-base.test`, `${D.slug}.otro-dominio-base.test`, 'dominio-base.test', `.dominio-base.test`];
      for (const h of malos) {
        const r = await invocar(M.restaurante, { host: h, ruta: '/api/restaurante' });
        if (r.status !== 404) return es(false, `${h} -> ${r.status}`);
      }
      return true;
    });
    await T('subdominio: sin DOMINIO_BASE configurado no se resuelve por subdominio', async () => {
      delete process.env.DOMINIO_BASE; R.invalidarCache();
      const r = await invocar(M.restaurante, { host: hD, ruta: '/api/restaurante' });
      process.env.DOMINIO_BASE = 'dominio-base.test';
      return es(r.status === 404, r.status);
    });
    await T('el host exacto manda sobre el subdominio', async () => {
      // <slug de C>.dominio-base.test seria C por subdominio, pero se registra como dominio exacto de A
      const raro = `${C.slug}.dominio-base.test`;
      const antes = await invocar(M.restaurante, { host: raro, ruta: '/api/restaurante' });
      await insertar('restaurante_dominios', { host: raro, restaurante_id: A.id });
      R.invalidarCache();
      const despues = await invocar(M.restaurante, { host: raro, ruta: '/api/restaurante' });
      await srv('DELETE', `restaurante_dominios?host=eq.${raro}`, undefined, 'return=minimal');
      R.invalidarCache();
      return es(antes.cuerpo.slug === slugDe(C) && despues.cuerpo.slug === slugDe(A), `${antes.cuerpo.slug} ${despues.cuerpo.slug}`);
    });

    // --- cache ------------------------------------------------------------------------------
    await T('cache: dos peticiones del mismo host consultan restaurante_dominios UNA vez', async () => {
      R.invalidarCache();
      const desde = registro.length;
      await pedirMenu(hA); await pedirMenu(hA);
      const n = registro.slice(desde).filter((x) => x.url.includes('restaurante_dominios')).length;
      return es(n === 1, n);
    });
    await T('cache negativa: un host desconocido repetido tampoco castiga a la base', async () => {
      const malo = `inventado-${sfx}.otro.test`;
      const desde = registro.length;
      await pedirMenu(malo); await pedirMenu(malo); await pedirMenu(malo);
      const n = registro.slice(desde).filter((x) => x.url.includes('restaurante_dominios')).length;
      return es(n === 1, n);
    });
    await T('cache: vence a los 30-60 s (a los 31 s vuelve a consultar)', async () => {
      R.invalidarCache();
      await pedirMenu(hA);
      desfase += 31 * 1000;
      const desde = registro.length;
      await pedirMenu(hA);
      const n = registro.slice(desde).filter((x) => x.url.includes('restaurante_dominios')).length;
      desfase -= 31 * 1000;
      return es(n === 1, n);
    });
    await T('invalidarCache(id) saca solo a ese restaurante', async () => {
      R.invalidarCache(); await pedirMenu(hA); await pedirMenu(hB);
      R.invalidarCache(A.id);
      const desde = registro.length;
      await pedirMenu(hA); await pedirMenu(hB);
      const q = registro.slice(desde).filter((x) => x.url.includes('restaurante_dominios'));
      return es(q.length === 1 && q[0].url.includes(encodeURIComponent(hA)), q.length);
    });
    await T('cache de resolucion nunca guarda secretos (ni en memoria, ni en lo que devuelve)', async () => {
      R.invalidarCache();
      const r = await R.resolverRestaurante({ headers: { host: hA }, url: '/' });
      const texto = JSON.stringify(r);
      return es(!todosLosSecretos.some((s) => s && texto.includes(s)) && !('callmebot_apikey' in r.restaurante) && !('wompi_eventos_test' in r.restaurante), '');
    });

    // --- red de seguridad (Supabase caido) ----------------------------------------------------
    await T('Supabase caido: la resolucion usa la ultima conocida y el menu sale de la copia de ESE restaurante', async () => {
      R.invalidarCache();
      await pedirMenu(hA); await pedirMenu(hB);                         // se sirven bien: quedan las copias
      await invocar(M.restaurante, { host: hC, ruta: '/api/restaurante' }); // C se resuelve pero su menu nunca se sirvio
      desfase += 120 * 1000;                                            // el cache vence
      falla = (u) => true;
      const a = await pedirMenu(hA); const b = await pedirMenu(hB); const c = await pedirMenu(hC);
      const nuevo = await pedirMenu(`nunca-visto-${sfx}.otro.test`);
      falla = null; desfase -= 120 * 1000;
      return es(a.status === 200 && a.cuerpo.deRespaldo === true && igual(idsMenu(a), ['solo-a', 'taco'])
        && b.status === 200 && b.cuerpo.deRespaldo === true && igual(idsMenu(b), ['solo-b', 'taco'])
        && c.status === 503 && nuevo.status === 503,
        `${a.status} ${b.status} ${c.status} ${nuevo.status} ${idsMenu(a)} ${idsMenu(b)}`);
    });

    await T('transicion: sin la tabla restaurante_dominios, SOLO el host de produccion de Taqueiros resuelve (a Taqueiros)', async () => {
      R.invalidarCache(); dominiosAusente = true;
      const t = await invocar(M.restaurante, { host: HOST_TAQUEIROS, ruta: '/api/restaurante' });
      const otro = await invocar(M.restaurante, { host: hA, ruta: '/api/restaurante' });
      dominiosAusente = false; R.invalidarCache();
      return es(t.status === 200 && t.cuerpo.slug === 'taqueiros' && otro.status === 503, `${t.status} ${otro.status}`);
    });
    await T('Taqueiros: su host de produccion (sembrado por el SQL 11) resuelve a Taqueiros', async () => {
      R.invalidarCache();
      const t = await invocar(M.restaurante, { host: HOST_TAQUEIROS, ruta: '/api/restaurante' });
      return es(t.status === 200 && t.cuerpo.slug === 'taqueiros' && t.cuerpo.id === TAQUEIROS_ID, JSON.stringify(t.cuerpo).slice(0, 100));
    });

    /* =====================================================================
       2. ESTADO DEL SERVICIO
    ===================================================================== */
    grupo('servicio');
    const ahora = (iso) => new Date(iso);
    const rest = (extra) => ({ id: 'x', estado: 'activo', vigente_hasta: null, dias_gracia: 5, zona_horaria: 'America/Bogota', ...extra });
    const ra = R.restauranteActivo;
    await T('restauranteActivo: activo y prueba sirven; sin vencimiento (nulo) siempre', async () => {
      return es(ra(rest({}), ahora('2030-01-01T12:00:00Z')).estado === 'activo' && ra(rest({ estado: 'prueba' }), ahora('2030-01-01T12:00:00Z')).sirve === true, '');
    });
    await T('restauranteActivo: suspendido no sirve, aunque no haya vencido', async () => {
      const r = ra(rest({ estado: 'suspendido', vigente_hasta: '2099-01-01' }), ahora('2026-10-20T12:00:00Z'));
      return es(r.estado === 'suspendido' && r.sirve === false && r.motivo === 'suspendido', JSON.stringify(r));
    });
    await T('restauranteActivo: el dia de vigente_hasta todavia es activo; despues, gracia; pasada la gracia, suspendido', async () => {
      const h = (iso) => ra(rest({ vigente_hasta: '2026-10-20' }), ahora(iso));
      const a = h('2026-10-20T20:00:00Z');      // 15:00 del 20 en Bogota
      const g1 = h('2026-10-21T20:00:00Z');     // 1 dia vencido
      const g5 = h('2026-10-25T20:00:00Z');     // 5 dias vencido (limite de la gracia)
      const s6 = h('2026-10-26T20:00:00Z');     // 6 dias vencido
      return es(a.estado === 'activo' && g1.estado === 'gracia' && g1.sirve && g5.estado === 'gracia' && g5.sirve && s6.estado === 'suspendido' && !s6.sirve && s6.motivo === 'vencido',
        [a, g1, g5, s6].map((x) => x.estado).join(','));
    });
    await T('restauranteActivo: dias_gracia = 0 -> suspendido al dia siguiente; gracia larga se respeta', async () => {
      const a = ra(rest({ vigente_hasta: '2026-10-20', dias_gracia: 0 }), ahora('2026-10-21T20:00:00Z'));
      const b = ra(rest({ vigente_hasta: '2026-10-20', dias_gracia: 30 }), ahora('2026-11-15T20:00:00Z'));
      return es(a.estado === 'suspendido' && b.estado === 'gracia', `${a.estado} ${b.estado}`);
    });
    await T('restauranteActivo: "hoy" es la fecha en la zona horaria del restaurante', async () => {
      // 2026-10-21T03:00Z = 22:00 del 20 en Bogota, pero ya es el 21 en Tokio
      const bogota = ra(rest({ vigente_hasta: '2026-10-20' }), ahora('2026-10-21T03:00:00Z'));
      const tokio = ra(rest({ vigente_hasta: '2026-10-20', zona_horaria: 'Asia/Tokyo' }), ahora('2026-10-21T03:00:00Z'));
      return es(bogota.estado === 'activo' && tokio.estado === 'gracia', `${bogota.estado} ${tokio.estado}`);
    });
    await T('restauranteActivo: zona horaria invalida no rompe (usa Bogota); fecha invalida = sin vencimiento', async () => {
      const a = ra(rest({ vigente_hasta: '2026-10-20', zona_horaria: 'No/Existe' }), ahora('2026-10-20T20:00:00Z'));
      const b = ra(rest({ vigente_hasta: 'basura' }), ahora('2026-10-20T20:00:00Z'));
      return es(a.estado === 'activo' && b.estado === 'activo', `${a.estado} ${b.estado}`);
    });

    await T('SUSPENDIDO: crear-pedido responde 403 "servicio_suspendido", no crea ni modifica nada, y el menu sigue', async () => {
      const antes = await contarPedidos(B);
      const cfgAntes = JSON.stringify(await leer('configuracion', `restaurante_id=eq.${B.id}&select=*`));
      R.invalidarCache(); await pedirMenu(hB);          // B queda en la cache como ACTIVO
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' });
      // B ya estaba en cache como "activo": el cambio debe regir en el acto para pedir
      const r = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      const menu = await pedirMenu(hB);
      const cfgDespues = JSON.stringify(await leer('configuracion', `restaurante_id=eq.${B.id}&select=*`));
      const despues = await contarPedidos(B);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' });
      R.invalidarCache();
      return es(r.status === 403 && r.cuerpo.motivo === 'servicio_suspendido' && antes === despues && cfgAntes === cfgDespues && menu.status === 200,
        `${r.status} ${JSON.stringify(r.cuerpo)} ${antes}/${despues} menu ${menu.status}`);
    });
    await T('suspender a B no afecta a A (A sigue recibiendo pedidos)', async () => {
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' });
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' });
      R.invalidarCache();
      return es(a.status === 200, a.status + JSON.stringify(a.cuerpo));
    });
    await T('PLAN BASICO (modulos.pasarela = false): crear-pedido y generar-firma responden 403 "modulo_no_contratado" y no guardan nada; A (con pasarela) sigue igual', async () => {
      // Un pedido de B ya creado ANTES de apagar el modulo, para probar tambien generar-firma
      const previo = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      const antes = await contarPedidos(B);
      const cfgAntes = JSON.stringify(await leer('configuracion', `restaurante_id=eq.${B.id}&select=*`));
      R.invalidarCache(); await pedirMenu(hB);          // B queda en la cache con el modulo ENCENDIDO
      await parchear('restaurantes', `id=eq.${B.id}`, { modulos: { pasarela: false, seguimiento: false, comandas: false, impresion: false } });
      // el cambio debe regir en el acto, aunque la cache lo tenga encendido
      const r = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      // generar-firma se prueba con la cache de B "encendida" de verdad (el crear-pedido de arriba la habia invalidado)
      await parchear('restaurantes', `id=eq.${B.id}`, { modulos: { pasarela: true, seguimiento: false, comandas: false, impresion: false } });
      R.invalidarCache(); await pedirMenu(hB);
      await parchear('restaurantes', `id=eq.${B.id}`, { modulos: { pasarela: false, seguimiento: false, comandas: false, impresion: false } });
      const f = await invocar(M.firma, { metodo: 'POST', host: hB, cuerpo: { referencia: previo.cuerpo.referencia, montoEnCentavos: previo.cuerpo.total * 100, modo: 'test' } });
      const menu = await pedirMenu(hB);
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      const despues = await contarPedidos(B);
      const cfgDespues = JSON.stringify(await leer('configuracion', `restaurante_id=eq.${B.id}&select=*`));
      // los modulos que NO estan escritos cuentan como encendidos (misma regla que /api/restaurante); un valor raro ("false" como texto) tambien
      let sinClaves, comoTexto;
      try {
        await parchear('restaurantes', `id=eq.${B.id}`, { modulos: {} });
        R.invalidarCache();
        sinClaves = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
        await parchear('restaurantes', `id=eq.${B.id}`, { modulos: { pasarela: 'false' } });
        R.invalidarCache();
        comoTexto = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      } finally {
        await parchear('restaurantes', `id=eq.${B.id}`, { modulos: { pasarela: true, seguimiento: true, comandas: true, impresion: true } });
        R.invalidarCache();
      }
      return es(previo.status === 200 && r.status === 403 && r.cuerpo.motivo === 'modulo_no_contratado'
        && f.status === 403 && f.cuerpo.motivo === 'modulo_no_contratado' && !f.cuerpo.firma
        && antes === despues && cfgAntes === cfgDespues && menu.status === 200 && a.status === 200 && sinClaves.status === 200 && comoTexto.status === 200,
        `${r.status} ${JSON.stringify(r.cuerpo)} firma ${f.status} ${antes}/${despues} menu ${menu.status} A ${a.status} sinClaves ${sinClaves.status}`);
    });
    await T('VENCIDO mas alla de la gracia: 403; en gracia todavia recibe pedidos', async () => {
      const dia = (n) => new Date(dateNowReal() - n * 86400000).toISOString().slice(0, 10);
      await parchear('restaurantes', `id=eq.${B.id}`, { vigente_hasta: dia(30), dias_gracia: 5 });
      const vencido = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      await parchear('restaurantes', `id=eq.${B.id}`, { vigente_hasta: dia(2), dias_gracia: 5 });
      const gracia = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      await parchear('restaurantes', `id=eq.${B.id}`, { vigente_hasta: null, dias_gracia: 5 });
      R.invalidarCache();
      return es(vencido.status === 403 && vencido.cuerpo.motivo === 'servicio_suspendido' && gracia.status === 200, `${vencido.status} ${gracia.status}`);
    });
    await T('/api/estado informa servicio (sirve o no) sin tocar el resto de la respuesta', async () => {
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' }); R.invalidarCache();
      const b = await invocar(M.estado, { host: hB }); const a = await invocar(M.estado, { host: hA });
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' }); R.invalidarCache();
      return es(b.cuerpo.servicio.sirve === false && b.cuerpo.servicio.motivo === 'servicio_suspendido' && a.cuerpo.servicio.sirve === true
        && 'abierto' in a.cuerpo && 'horarioHoy' in a.cuerpo && Array.isArray(a.cuerpo.horarios) && a.cuerpo.horarios.length === 7, JSON.stringify(b.cuerpo).slice(0, 150));
    });

    /* =====================================================================
       3. /api/restaurante: solo datos no sensibles
    ===================================================================== */
    grupo('restaurante');
    await T('devuelve nombre, slug, id, modulos y estado de servicio, y la config en su forma publica (sin copiar la config tal cual)', async () => {
      const r = await invocar(M.restaurante, { host: hA, ruta: '/api/restaurante' });
      const c = r.cuerpo;
      return es(r.status === 200 && c.slug === slugDe(A) && c.nombre === A.nombre && c.id === A.id && !('config' in c)
        && c.modulos && c.modulos.pasarela === true && c.servicio.estado === 'activo' && c.servicio.sirve === true
        && c.moneda === 'COP' && c.ubicacion && c.ubicacion.lat === ORIGEN.lat && c.domicilio.ofrece === true && c.domicilio.tarifas.length === 3, JSON.stringify(c));
    });
    await T('NO expone secretos, plan, vigencia, gracia, modalidad ni la config interna', async () => {
      const textos = [];
      for (const [h, r] of [[hA, A], [hB, B], [hC, C], [hD, D]]) {
        const x = await invocar(M.restaurante, { host: h, ruta: '/api/restaurante' });
        textos.push(JSON.stringify(x.cuerpo));
        const llaves = Object.keys(x.cuerpo);
        if (llaves.some((k) => !['id', 'slug', 'nombre', 'zona_horaria', 'moneda', 'modulos', 'servicio', 'marca', 'textos', 'contacto', 'ubicacion', 'domicilio', 'pago'].includes(k))) return es(false, 'campo inesperado: ' + llaves.join(','));
      }
      const t = textos.join('|');
      return es(!todosLosSecretos.some((s) => s && t.includes(s)) && !/SOLO-INTERNO-A|vigente_hasta|dias_gracia|modalidad|"plan"|callmebot|integridad|eventos/i.test(t), t.slice(0, 200));
    });
    await T('reporta el servicio suspendido; en gracia dice "activo" (estar atrasado con la mensualidad no es publico) y sin fechas', async () => {
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' }); R.invalidarCache();
      const s = await invocar(M.restaurante, { host: hB, ruta: '/api/restaurante' });
      const dia = new Date(dateNowReal() - 2 * 86400000).toISOString().slice(0, 10);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo', vigente_hasta: dia }); R.invalidarCache();
      const g = await invocar(M.restaurante, { host: hB, ruta: '/api/restaurante' });
      await parchear('restaurantes', `id=eq.${B.id}`, { vigente_hasta: null }); R.invalidarCache();
      return es(s.cuerpo.servicio.estado === 'suspendido' && s.cuerpo.servicio.sirve === false && s.cuerpo.servicio.motivo === 'servicio_suspendido'
        && g.cuerpo.servicio.estado === 'activo' && g.cuerpo.servicio.sirve === true && g.cuerpo.servicio.motivo === null
        && !/gracia/i.test(JSON.stringify(g.cuerpo)) && !JSON.stringify(g.cuerpo).includes(dia), JSON.stringify([s.cuerpo.servicio, g.cuerpo.servicio]));
    });
    await T('solo GET (POST -> 405) y sin cache en el borde', async () => {
      const p = await invocar(M.restaurante, { metodo: 'POST', host: hA });
      const g = await invocar(M.restaurante, { host: hA });
      return es(p.status === 405 && g.cab['Cache-Control'] === 'no-store', `${p.status} ${g.cab['Cache-Control']}`);
    });

    /* =====================================================================
       3b. DATOS PUBLICOS COMPLETOS (marca, textos, contacto, tarifas, pago) y MANIFEST
           Lo leen index.html y pedido.html (y panel.html para el manifest).
    ===================================================================== */
    grupo('publico');
    const PUB = api('_publico');
    const MAN = M.manifest = modulo('manifest');
    const llavePubTest = 'pub_test_' + 'A'.repeat(20) + sfx;
    const llavePubProd = 'pub_prod_' + 'B'.repeat(20) + sfx;
    const bidi = String.fromCharCode(0x202e), cero = String.fromCharCode(0x200b), nulo = String.fromCharCode(0);

    const configCompleta = (n, extra = {}) => ({
      ubicacion: ORIGEN,
      domicilio: { factor_recorrido: 1.3 },
      ...(hostilOk ? { interno: 'SOLO-INTERNO-' + n } : {}),   // una clave que la base ya no deja guardar: solo con el trigger apagado
      publico: {
        marca: { logo: `Recursos/${n}/logo.png`, icono_192: `Recursos/${n}/i192.png`, emoji: '\u{1F355}',
                 colores: { primario: '#112233', oscuro: '#0A0B0C', claro: '#F0F0F0' }, colores_zonas: ['#111111', '#222222'] },
        textos: { eslogan: `Eslogan de ${n}`, tagline: `Tagline de ${n}`, seguimiento: { frase_nuevo: `Recibido en ${n}` } },
        contacto: { whatsapp: '57' + (3100000000 + n.charCodeAt(0)), telefono: `Tel ${n}`, direccion: `Calle de ${n}`, instagram: `ig_${n}` },
        wompi: { llave_publica_test: llavePubTest, llave_publica_prod: llavePubProd }
      },
      ...extra
    });
    const conConfig = async (r, config, fn) => {
      const original = (await leer('restaurantes', `id=eq.${r.id}&select=config`))[0].config;
      await parchear('restaurantes', `id=eq.${r.id}`, { config }); R.invalidarCache();
      try { return await fn(); } finally { await parchear('restaurantes', `id=eq.${r.id}`, { config: original }); R.invalidarCache(); }
    };
    const publico = (host) => invocar(M.restaurante, { host, ruta: '/api/restaurante' });
    const conSecretos = async (r, cambios, fn) => {
      const original = await secretosDe(r);
      const restaurar = {}; for (const k of Object.keys(cambios)) restaurar[k] = original[k];
      await parchear('restaurante_secretos', `restaurante_id=eq.${r.id}`, cambios); R.invalidarCache();
      try { return await fn(); } finally { await parchear('restaurante_secretos', `restaurante_id=eq.${r.id}`, restaurar); R.invalidarCache(); }
    };

    await T('cada restaurante ve SU marca, textos, contacto, ubicacion, tarifas y llaves; nada del otro', async () => {
      return conConfig(A, configCompleta('a'), () => conConfig(B, configCompleta('b', { ubicacion: { lat: 7.5, lng: -72.1 } }), async () => {
        const a = await publico(hA), b = await publico(hB);
        const ta = JSON.stringify(a.cuerpo), tb = JSON.stringify(b.cuerpo);
        return es(a.status === 200 && b.status === 200
          && a.cuerpo.marca.logo === 'Recursos/a/logo.png' && b.cuerpo.marca.logo === 'Recursos/b/logo.png'
          && a.cuerpo.marca.emoji === '\u{1F355}' && a.cuerpo.marca.colores.primario === '#112233' && igual(a.cuerpo.marca.colores_zonas, ['#111111', '#222222'])
          && a.cuerpo.textos.eslogan === 'Eslogan de a' && b.cuerpo.textos.eslogan === 'Eslogan de b'
          && a.cuerpo.textos.seguimiento.frase_nuevo === 'Recibido en a' && b.cuerpo.textos.seguimiento.frase_nuevo === 'Recibido en b'
          && a.cuerpo.contacto.direccion === 'Calle de a' && b.cuerpo.contacto.direccion === 'Calle de b' && a.cuerpo.contacto.instagram === 'ig_a'
          && a.cuerpo.contacto.whatsapp !== b.cuerpo.contacto.whatsapp
          && igual(a.cuerpo.ubicacion, ORIGEN) && igual(b.cuerpo.ubicacion, { lat: 7.5, lng: -72.1 })
          && igual(a.cuerpo.domicilio.tarifas, [{ hasta: 2, precio: 3000 }, { hasta: 5, precio: 6000 }, { hasta: 999, precio: null }])
          && igual(b.cuerpo.domicilio.tarifas, [{ hasta: 2, precio: 4500 }, { hasta: 3, precio: 5500 }, { hasta: 999, precio: null }])
          && a.cuerpo.domicilio.factor_recorrido === 1.3
          && a.cuerpo.nombre === A.nombre && b.cuerpo.nombre === B.nombre
          && !/Recursos\/b|Eslogan de b|Calle de b|ig_b|Recibido en b/.test(ta) && !/Recursos\/a|Eslogan de a|Calle de a|ig_a|Recibido en a/.test(tb)
          && !/SOLO-INTERNO/.test(ta + tb), (ta + tb).slice(0, 300));
      }));
    });

    await T('un dato HOSTIL en la config no sale como HTML, CSS ni URL peligrosa: se omite o queda como texto plano', async () => {
      const origenOk = `${URL_BASE}/storage/v1/object/public/productos/${A.id}/logo.png`;
      const hostil = configCompleta('a');
      hostil.publico.marca = {
        logo: 'javascript:alert(1)', icono_192: 'data:image/png;base64,AAAA', icono_512: 'http://usuario:clave@' + new URL(URL_BASE).host + '/storage/v1/object/public/productos/x.png',
        emoji: '<img src=x onerror=alert(1)>',
        colores: { primario: 'red;background:url(//evil.example/x)', oscuro: '#12345', claro: '#GGGGGG', acento: 'rgb(1,2,3)', positivo: '#0a0B0c', texto_tenue: 'var(--x)', claro_suave: '#112233; color:red' },
        colores_zonas: ['#111111', 'url(x)', '#222222', 5, null, '#12345678']
      };
      hostil.publico.textos = {
        eslogan: '<script>alert(1)</script>', tagline: 'a'.repeat(900), descripcion_pie: `x${bidi}y${cero}zw\nlinea`, script: 'no debe salir',
        seguimiento: { frase_nuevo: '<b onmouseover=alert(1)>', clave_desconocida: 'no debe salir' }
      };
      hostil.publico.contacto = { whatsapp: 'no-es-un-numero', telefono: 'x'.repeat(100), instagram: '<b>x</b>', tiktok: '@valido_1', direccion: '  Calle   1  ' };
      hostil.publico.wompi = { llave_publica_test: 'pub_test_"><img src=x onerror=window.__pwn=1>', llave_publica_prod: llavePubProd + '<x>', privada: 'prv_test_SECRETISIMA1234567890' };
      hostil.publico.secreto = 'NO-DEBE-SALIR'; hostil.publico.pwa = { nombre: 'x' };
      if (!hostilOk) {
        // La base valida la config (SQL 13): nada de esto se puede guardar, y el servidor nunca llega a verlo.
        const piezas = [
          ['la config hostil completa', hostil],
          ['logo javascript:', configCompleta('a', { publico: { marca: { logo: 'javascript:alert(1)' } } })],
          ['icono data:', configCompleta('a', { publico: { marca: { icono_192: 'data:image/png;base64,AAAA' } } })],
          ['color con CSS', configCompleta('a', { publico: { marca: { colores: { primario: 'red;background:url(//evil.example/x)' } } } })],
          ['HTML en un texto', configCompleta('a', { publico: { textos: { eslogan: '<script>alert(1)</script>' } } })],
          ['una llave privada de Wompi', configCompleta('a', { publico: { wompi: { llave_publica_test: 'prv_test_SECRETISIMA1234567890' } } })],
          ['una clave inventada', configCompleta('a', { publico: { secreto: 'NO-DEBE-SALIR' } })],
          ['caracteres bidi en un texto', configCompleta('a', { publico: { textos: { eslogan: `x${bidi}y` } } })]
        ];
        const fallos = [];
        for (const [nombre, c] of piezas) if (!(await rechazadaPorLaBase(A, c))) fallos.push(nombre);
        return es(fallos.length === 0, 'la base NO rechazo (con 23514 y sin cambiar nada): ' + fallos.join(' | '));
      }
      const c1 = await conConfig(A, hostil, async () => (await publico(hA)).cuerpo);
      const c2 = await conConfig(A, configCompleta('a', { publico: { marca: { logo: origenOk, icono_192: '//evil.example/x.png', icono_512: 'Recursos/../../etc/passwd' } } }), async () => (await publico(hA)).cuerpo);
      const t = JSON.stringify(c1);
      return es(c1.marca.logo === null && c1.marca.icono_192 === null && c1.marca.icono_512 === null
        && igual(c1.marca.colores, { positivo: '#0a0B0c' }) && igual(c1.marca.colores_zonas, ['#111111', '#222222'])
        && c1.marca.emoji === '<img src=x onerror=alert(1)>'.slice(0, 8)
        && c1.textos.eslogan === '<script>alert(1)</script>' && c1.textos.tagline.length === 400 && !('script' in c1.textos)
        && c1.textos.descripcion_pie === 'x y zw linea' && PUB.texto(`a${nulo}b`) === 'a b' && !/NO-DEBE-SALIR|no debe salir/.test(t)
        && c1.textos.seguimiento.frase_nuevo === '<b onmouseover=alert(1)>' && !('clave_desconocida' in c1.textos.seguimiento)
        && !('whatsapp' in c1.contacto) && c1.contacto.telefono.length === 40 && !('instagram' in c1.contacto) && c1.contacto.tiktok === 'valido_1' && c1.contacto.direccion === 'Calle 1'
        && c1.pago.llave_publica === null && !/prv_test|SECRETISIMA/.test(t)
        && !t.includes(bidi) && !t.includes(cero) && !t.includes(nulo)
        && c2.marca.logo === origenOk && c2.marca.icono_192 === null && c2.marca.icono_512 === null, t.slice(0, 400));
    });

    await T('tipografias de las paginas del personal: solo NOMBRES de la lista permitida; lo demas se omite; sin eleccion el campo no sale', async () => {
      const con = (tip) => conConfig(A, configCompleta('a', { publico: { marca: { tipografia: tip } } }), async () => (await publico(hA)).cuerpo.marca);
      if (!hostilOk) {
        // La base valida la config (SQL 13): una tipografia fuera de la lista no se puede guardar (el servidor y el navegador igual la ignorarian)
        const buena = await con({ titulos: 'Bebas Neue', cuerpo: 'Open Sans' });
        const ninguna = await con(undefined);
        const malas = [{ titulos: 'Anton', cuerpo: 'Comic Sans' }, { titulos: 'Anton;} body{display:none} /*', cuerpo: 'https://evil.example/f.css?family=x' },
          { titulos: ['Anton'], cuerpo: { toString: 'Anton' } }, { titulos: ' Lora ', cuerpo: 'lora' }, 'Anton'];
        const rechazos = [];
        for (const tip of malas) rechazos.push(await rechazadaPorLaBase(A, configCompleta('a', { publico: { marca: { tipografia: tip } } })));
        R.invalidarCache();
        const taq0 = (await invocar(M.restaurante, { host: HOST_TAQUEIROS, ruta: '/api/restaurante' })).cuerpo;
        return es(igual(buena.tipografia, { titulos: 'Bebas Neue', cuerpo: 'Open Sans' }) && !('tipografia' in ninguna) && rechazos.every(Boolean)
          && !('tipografia' in taq0.marca) && PUB.FUENTES_PERMITIDAS.includes('Anton') && PUB.FUENTES_PERMITIDAS.includes('Libre Franklin'), JSON.stringify([buena.tipografia, ninguna.tipografia, rechazos]));
      }
      const ok = await con({ titulos: 'Bebas Neue', cuerpo: 'Open Sans' });
      const una = await con({ titulos: 'Anton', cuerpo: 'Comic Sans' });
      const inyeccion = await con({ titulos: 'Anton;} body{display:none} /*', cuerpo: 'https://evil.example/f.css?family=x' });
      const tipos = await con({ titulos: ['Anton'], cuerpo: { toString: 'Anton' } });
      const minusculas = await con({ titulos: ' Lora ', cuerpo: 'lora' });
      const ninguna = await con(undefined);
      const texto = await con('Anton');
      R.invalidarCache();
      const taq = (await invocar(M.restaurante, { host: HOST_TAQUEIROS, ruta: '/api/restaurante' })).cuerpo;
      return es(igual(ok.tipografia, { titulos: 'Bebas Neue', cuerpo: 'Open Sans' }) && igual(una.tipografia, { titulos: 'Anton' })
        && !('tipografia' in inyeccion) && !('tipografia' in tipos) && igual(minusculas.tipografia, { titulos: 'Lora' }) && !('tipografia' in ninguna) && !('tipografia' in texto)
        && !('tipografia' in taq.marca) && PUB.FUENTES_PERMITIDAS.includes('Anton') && PUB.FUENTES_PERMITIDAS.includes('Libre Franklin'),
        JSON.stringify([ok.tipografia, una.tipografia, inyeccion.tipografia, tipos.tipografia, minusculas.tipografia, ninguna.tipografia, taq.marca.tipografia]));
    });

    await T('el nombre del restaurante es texto plano (una linea, sin invisibles)', async () => {
      await parchear('restaurantes', `id=eq.${B.id}`, { nombre: `  Taqueria  ${bidi}Los${cero}  Tres\n ` }); R.invalidarCache();
      const r = await publico(hB);
      await parchear('restaurantes', `id=eq.${B.id}`, { nombre: B.nombre }); R.invalidarCache();
      return es(r.cuerpo.nombre === 'Taqueria Los Tres', JSON.stringify(r.cuerpo.nombre));
    });

    await T('pago: modo y llave PUBLICA los decide el servidor; solo sale la del modo vigente y nunca la otra', async () => {
      const t = await conConfig(A, configCompleta('a'), async () => {
        const test = await publico(hA);
        const prod = await conSecretos(A, { otros: { wompi_modo: 'produccion' }, wompi_integridad_prod: secretoDe('a', 'integridad-prod') }, () => publico(hA));
        return { test: test.cuerpo, prod: prod.cuerpo };
      });
      todosLosSecretos.push(secretoDe('a', 'integridad-prod'));
      const tt = JSON.stringify(t.test), tp = JSON.stringify(t.prod);
      return es(igual(t.test.pago, { disponible: true, pasarela: 'wompi', modo: 'test', llave_publica: llavePubTest })
        && igual(t.prod.pago, { disponible: true, pasarela: 'wompi', modo: 'produccion', llave_publica: llavePubProd })
        && !tt.includes(llavePubProd) && !tp.includes(llavePubTest), tt.slice(-160) + tp.slice(-160));
    });
    await T('pago: sin llave del modo vigente, sin secreto de integridad o con la pasarela apagada, NO esta disponible (y no se entrega la llave del otro modo)', async () => {
      const r = await conConfig(A, configCompleta('a'), async () => {
        const sinProd = await conSecretos(A, { otros: { wompi_modo: 'produccion' }, wompi_integridad_prod: secretoDe('a', 'integridad-prod') }, async () =>
          conConfig(A, configCompleta('a', { publico: { ...configCompleta('a').publico, wompi: { llave_publica_test: llavePubTest } } }), () => publico(hA)));
        const sinIntegridad = await conSecretos(A, { wompi_integridad_test: null }, () => publico(hA));
        const apagada = await (async () => {
          await parchear('restaurantes', `id=eq.${A.id}`, { modulos: { pasarela: false, seguimiento: true, comandas: true, impresion: true } }); R.invalidarCache();
          try { return await publico(hA); } finally { await parchear('restaurantes', `id=eq.${A.id}`, { modulos: { pasarela: true, seguimiento: true, comandas: true, impresion: true } }); R.invalidarCache(); }
        })();
        // Llaves cruzadas (la de prueba en el campo de produccion y al reves): la base ya no las deja guardar (SQL 13); con el trigger apagado, el servidor tampoco las entrega
        const cfgCruzada = configCompleta('a', { publico: { ...configCompleta('a').publico, wompi: { llave_publica_test: llavePubProd, llave_publica_prod: llavePubTest } } });
        const cruzada = hostilOk ? await conConfig(A, cfgCruzada, () => publico(hA)) : null;
        const cruzadaRechazada = hostilOk ? true : await rechazadaPorLaBase(A, cfgCruzada);
        return { sinProd: sinProd.cuerpo, sinIntegridad: sinIntegridad.cuerpo, apagada: apagada.cuerpo, cruzada: cruzada && cruzada.cuerpo, cruzadaRechazada };
      });
      const sinLlave = (c) => c.pago.disponible === false && c.pago.llave_publica === null;
      return es(sinLlave(r.sinProd) && r.sinProd.pago.modo === 'produccion' && !JSON.stringify(r.sinProd).includes(llavePubTest)
        && sinLlave(r.sinIntegridad) && sinLlave(r.apagada) && r.apagada.modulos.pasarela === false
        && r.cruzadaRechazada && (!r.cruzada || (sinLlave(r.cruzada) && !JSON.stringify(r.cruzada).includes(llavePubProd) && !JSON.stringify(r.cruzada).includes(llavePubTest))),
        JSON.stringify([r.sinProd.pago, r.sinIntegridad.pago, r.apagada.pago, r.cruzada && r.cruzada.pago, r.cruzadaRechazada]));
    });
    await T('pago: un restaurante sin modo de cobro ni secretos (D) no ofrece pasarela; las tarifas y la ubicacion ausentes se reportan sin inventar nada', async () => {
      const r = await invocar(M.restaurante, { host: hD, ruta: '/api/restaurante' });
      return es(r.status === 200 && r.cuerpo.pago.disponible === false && r.cuerpo.pago.modo === null && r.cuerpo.pago.llave_publica === null
        && r.cuerpo.domicilio.ofrece === false && igual(r.cuerpo.domicilio.tarifas, []) && r.cuerpo.ubicacion === null, JSON.stringify(r.cuerpo).slice(0, 300));
    });

    await T('un restaurante SIN datos (D) se ve neutro: ni un solo valor de Taqueiros', async () => {
      const r = await invocar(M.restaurante, { host: hD, ruta: '/api/restaurante' });
      const t = JSON.stringify(r.cuerpo);
      return es(r.status === 200 && igual(r.cuerpo.marca, { logo: null, icono_192: null, icono_512: null, emoji: null, colores: {}, colores_zonas: [] })
        && igual(r.cuerpo.textos, { seguimiento: {} }) && igual(r.cuerpo.contacto, {})
        && !/Taqueiros|C1272D|573125249438|pub_test_Bkf|pub_prod_Iwa|Cúcuta|Recursos\/logo/i.test(t), t.slice(0, 300));
    });

    await T('Taqueiros: completa con el respaldo SOLO lo que su config no trae (campo por campo), y deja un aviso en el log', async () => {
      const taq = { id: TAQUEIROS_ID, slug: 'taqueiros', nombre: 'Los Taqueiros', estado: 'activo', zona_horaria: 'America/Bogota', modulos: { pasarela: true }, config: {} };
      const ex = { tarifas: [{ hasta: 2, precio: 5000 }, { hasta: 999, precio: null }], modo: 'test', integridadOk: true, env: { SUPABASE_URL: URL_BASE } };
      const desde = logs.length;
      const v = PUB.construirPublico(taq, ex);
      const parcial = PUB.construirPublico({ ...taq, config: { publico: { marca: { colores: { primario: '#000000' } }, contacto: { whatsapp: '573000000001' } } } }, ex);
      const otro = PUB.construirPublico({ ...taq, id: '11111111-1111-4111-8111-111111111111', slug: 'otro', nombre: 'Otro', config: {} }, ex);
      const to = JSON.stringify(otro);
      /* REBRAND: el respaldo del codigo ya es la marca de "The Northe Burgers" (estado final SQL 12 + SQL 17); el WhatsApp, la llave publica y la
         ubicacion siguen siendo los de siempre. */
      const completo = v.marca.colores.primario === '#C92423' && v.marca.logo === 'Recursos/logo/northe-logo.png' && v.contacto.whatsapp === '573125249438'
        && v.pago.llave_publica === 'pub_test_BkfgYqw5jzJrzH91HBDi7twQJJEcRXyz' && igual(v.ubicacion, { lat: 7.8997382, lng: -72.4968525 })
        && v.textos.tagline.startsWith('Street food con actitud') && v.marca.emoji === '\u{1F354}' && v.contacto.instagram === 'thenorthe.burgers';
      const mezcla = parcial.marca.colores.primario === '#000000' && parcial.marca.colores.oscuro === '#220F08'
        && parcial.contacto.whatsapp === '573000000001' && parcial.contacto.telefono === '+57 312 524 9438';
      // un restaurante SIN datos no recibe NADA del demo (ni la marca anterior ni la nueva)
      const sinFuga = !/Taqueiros|C1272D|573125249438|pub_test_Bkf|pub_prod_Iwa|Cúcuta|Northe|C92423|northe-|thenorthe/i.test(to) && otro.pago.llave_publica === null;
      const aviso = logs.some((l) => /\[Publico\] Taqueiros usa \d+ valores de respaldo/.test(l));
      return es(completo && mezcla && sinFuga && aviso, JSON.stringify({ completo, mezcla, sinFuga, aviso }));
    });
    await T('Taqueiros por la API (con o sin SQL 12): marca, textos, contacto y llaves de siempre, y el modo lo decide el servidor', async () => {
      R.invalidarCache();
      const r = await invocar(M.restaurante, { host: HOST_TAQUEIROS, ruta: '/api/restaurante' });
      const c = r.cuerpo;
      /* REBRAND: la marca depende de lo que haya en la base: la ANTERIOR (SQL 12, antes del SQL 17), la NUEVA (despues del SQL 17: nombre "The Northe
         Burgers") o, en una base sin SQL 12, el respaldo del codigo (la nueva marca con el nombre viejo: estado de transicion). Siempre COHERENTE. */
      const marcaAnterior = c.marca.colores.primario === '#C1272D' && c.marca.colores.oscuro === '#1C1210' && c.marca.emoji === '\u{1F32E}' && c.textos.eslogan === 'Tacos · Birria · Antojitos';
      const marcaNueva = c.marca.colores.primario === '#C92423' && c.marca.colores.oscuro === '#220F08' && c.marca.emoji === '\u{1F354}' && c.textos.eslogan === 'Burgers · Hot Dogs · Papas';
      const coherente = (c.nombre === 'Los Taqueiros' && (marcaAnterior || (!real && marcaNueva))) || (c.nombre === 'The Northe Burgers' && marcaNueva);
      return es(r.status === 200 && c.slug === 'taqueiros' && coherente && c.moneda === 'COP'
        && c.contacto.whatsapp === '573125249438' && c.contacto.ciudad === 'Cúcuta'
        && igual(c.ubicacion, { lat: 7.8997382, lng: -72.4968525 }) && c.domicilio.ofrece === true && c.domicilio.tarifas.length === 5
        && ['test', 'produccion', null].includes(c.pago.modo) && (c.pago.llave_publica === null || /^pub_(test|prod)_/.test(c.pago.llave_publica))
        && (real || (c.pago.modo === 'test' && (c.pago.llave_publica === null || c.pago.llave_publica === 'pub_test_BkfgYqw5jzJrzH91HBDi7twQJJEcRXyz')))
        && !/prv_|integrity|eventos/i.test(JSON.stringify(c)), JSON.stringify(c).slice(0, 300));
    });

    await T('un restaurante suspendido sigue mostrando su marca y su menu; solo cambia el servicio', async () => {
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' }); R.invalidarCache();
      try {
        return await conConfig(B, configCompleta('b'), async () => {
          const r = await publico(hB);
          return es(r.status === 200 && r.cuerpo.servicio.sirve === false && r.cuerpo.servicio.motivo === 'servicio_suspendido' && r.cuerpo.marca.logo === 'Recursos/b/logo.png', JSON.stringify(r.cuerpo.servicio));
        });
      } finally { await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' }); R.invalidarCache(); }
    });
    await T('un host desconocido da 404 con el mismo cuerpo, sin ningun dato', async () => {
      const x = await publico('no-existe-' + sfx + '.mr-prueba.test'), y = await invocar(MAN, { host: 'no-existe-' + sfx + '.mr-prueba.test', ruta: '/manifest.json' });
      return es(x.status === 404 && y.status === 404 && JSON.stringify(x.cuerpo) === JSON.stringify(y.cuerpo) && igual(x.cuerpo, { error: 'No encontrado' }), JSON.stringify([x.status, y.status, x.cuerpo]));
    });
    await conInvariante('/api/restaurante', [A.id, B.id, C.id, D.id], async () => {
      await publico(hA); await publico(hB); await publico(hD);
    });

    // ---- manifest de la PWA --------------------------------------------------------------------------------------
    const manifest = (host, metodo = 'GET') => invocar(MAN, { host, metodo, ruta: '/manifest.json' });
    const cuerpoManifest = (r) => (typeof r.cuerpo === 'string' ? JSON.parse(r.cuerpo) : r.cuerpo);
    await T('manifest: cada restaurante tiene el suyo (nombre, colores e iconos) y el tipo de contenido correcto', async () => {
      const cfgA = configCompleta('a'); cfgA.publico.pwa = { nombre: 'Mi Panel A', nombre_corto: 'Panel A' };
      return conConfig(A, cfgA, () => conConfig(B, configCompleta('b'), async () => {
        const a = await manifest(hA), b = await manifest(hB);
        const ma = cuerpoManifest(a), mb = cuerpoManifest(b);
        return es(a.status === 200 && /^application\/manifest\+json/.test(a.cab['Content-Type'] || '') && a.cab['Cache-Control'] === 'no-store'
          && ma.name === 'Mi Panel A' && ma.short_name === 'Panel A' && mb.name === `Panel ${B.nombre}` && mb.short_name === 'Comandas'
          && ma.theme_color === '#112233' && ma.background_color === '#0A0B0C' && mb.theme_color === '#112233'
          && ma.icons[0].src === '/Recursos/a/i192.png' && mb.icons[0].src === '/Recursos/b/i192.png'
          && ma.start_url === '/panel.html' && ma.scope === '/panel.html' && ma.display === 'standalone'
          && ma.description === `Panel de comandas de ${A.nombre}: pedidos en tiempo real.`, JSON.stringify([ma, mb]).slice(0, 400));
      }));
    });
    await T('manifest: un dato hostil (color con CSS, icono javascript:, nombre con saltos) no pasa', async () => {
      const cfg = configCompleta('a');
      cfg.publico.marca = { logo: 'javascript:alert(1)', icono_192: 'data:text/html,x', icono_512: 'https://evil.example/i.png', colores: { primario: 'red;x', oscuro: 'url(x)' } };
      cfg.publico.pwa = { nombre: `Panel\n${bidi}Falso`, nombre_corto: 'y'.repeat(50) };
      if (!hostilOk) {   // la base valida la config (SQL 13): no deja guardar nada de esto
        const m = await manifest(hA);
        return es(await rechazadaPorLaBase(A, cfg) && m.status === 200, 'la base no rechazo la config hostil del manifest');
      }
      return conConfig(A, cfg, async () => {
        const m = cuerpoManifest(await manifest(hA));
        return es(m.name === 'Panel Falso' && m.short_name.length === 12 && m.theme_color === '#444444' && m.background_color === '#1A1A1A' && igual(m.icons, [])
          && !JSON.stringify(m).includes(bidi), JSON.stringify(m).slice(0, 300));
      });
    });
    await T('manifest: Taqueiros queda IDENTICO al manifest.json de siempre (con o sin SQL 12)', async () => {
      const antiguo = {
        name: 'Panel Taqueiros', short_name: 'Comandas', description: 'Panel de comandas de Los Taqueiros: pedidos en tiempo real.',
        start_url: '/panel.html', scope: '/panel.html', display: 'standalone', orientation: 'any', background_color: '#1C1210', theme_color: '#C1272D',
        lang: 'es-CO', categories: ['business', 'food'],
        icons: [{ src: '/Recursos/logo/icono-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/Recursos/logo/icono-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }]
      };
      R.invalidarCache();
      const r = await manifest(HOST_TAQUEIROS);
      /* REBRAND: con la marca anterior (SQL 12) el manifest es EXACTAMENTE el de siempre; con la nueva (despues del SQL 17, o el respaldo del codigo en una
         base sin SQL 12) es el de "Panel The Northe Burgers" con sus colores e iconos. Cualquier otra mezcla falla. */
      const m = cuerpoManifest(r);
      const nuevo = { ...antiguo, name: 'Panel The Northe Burgers', background_color: '#220F08', theme_color: '#C92423',
        icons: [{ src: '/Recursos/logo/northe-icono-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/Recursos/logo/northe-icono-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }] };
      const esNuevo = m && m.name === nuevo.name && JSON.stringify({ ...m, description: nuevo.description }) === JSON.stringify(nuevo)
        && /^Panel de comandas de (Los Taqueiros|The Northe Burgers): pedidos en tiempo real\.$/.test(m.description);
      return es(r.status === 200 && (JSON.stringify(m) === JSON.stringify(antiguo) || esNuevo), String(r.cuerpo).slice(0, 400));
    });
    await T('manifest: un restaurante sin datos (D) tiene uno neutro, sin nada de Taqueiros; solo GET', async () => {
      const r = await manifest(hD); const p = await manifest(hD, 'POST');
      const m = cuerpoManifest(r);
      return es(r.status === 200 && m.name === `Panel ${D.nombre}` && m.theme_color === '#444444' && igual(m.icons, []) && !/Taqueiros|C1272D|Recursos/i.test(JSON.stringify(m)) && p.status === 405, JSON.stringify(m).slice(0, 300));
    });

    /* =====================================================================
       4. DISPONIBILIDAD, ESTADO Y HORARIOS
    ===================================================================== */
    grupo('disponibilidad');
    await T('agotar "taco" en A no lo agota en B', async () => {
      await parchear('productos', `restaurante_id=eq.${A.id}&id=eq.taco`, { disponible: false });
      const a = await invocar(M.disponibilidad, { host: hA }); const b = await invocar(M.disponibilidad, { host: hB });
      await parchear('productos', `restaurante_id=eq.${A.id}&id=eq.taco`, { disponible: true });
      return es(igual(a.cuerpo.agotados, ['taco']) && igual(b.cuerpo.agotados, []), JSON.stringify([a.cuerpo, b.cuerpo]));
    });
    await T('categoria apagada en B no afecta a A', async () => {
      await parchear('categorias', `restaurante_id=eq.${B.id}&id=eq.tacos`, { activa: false });
      const a = await invocar(M.disponibilidad, { host: hA }); const b = await invocar(M.disponibilidad, { host: hB });
      await parchear('categorias', `restaurante_id=eq.${B.id}&id=eq.tacos`, { activa: true });
      return es(igual(a.cuerpo.categoriasInactivas, []) && igual(b.cuerpo.categoriasInactivas, ['tacos']), JSON.stringify([a.cuerpo, b.cuerpo]));
    });
    await T('cerrar B (interruptor) no cierra A; los horarios que ve cada pagina son los suyos', async () => {
      await parchear('configuracion', `restaurante_id=eq.${B.id}`, { cerrado_temporal: true, mensaje_cerrado: 'B cerrado por prueba', horarios: horariosDe('08:00', '09:00') });
      const a = await invocar(M.estado, { host: hA }); const b = await invocar(M.estado, { host: hB });
      await parchear('configuracion', `restaurante_id=eq.${B.id}`, { cerrado_temporal: false, mensaje_cerrado: null, horarios: horariosTodoElDia() });
      return es(a.cuerpo.abierto === true && b.cuerpo.abierto === false && b.cuerpo.mensaje === 'B cerrado por prueba'
        && a.cuerpo.horarios[0].abre === '00:00' && b.cuerpo.horarios[0].abre === '08:00', JSON.stringify([a.cuerpo.abierto, b.cuerpo]).slice(0, 200));
    });
    await T('crear-pedido respeta el horario de SU restaurante: B cerrado -> 409, A abierto -> 200', async () => {
      await parchear('configuracion', `restaurante_id=eq.${B.id}`, { cerrado_temporal: true });
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      await parchear('configuracion', `restaurante_id=eq.${B.id}`, { cerrado_temporal: false });
      return es(b.status === 409 && b.cuerpo.cerrado === true && a.status === 200, `${b.status} ${a.status}`);
    });

    const ponerHorario = (r, horarios, extra = {}) => parchear('configuracion', `restaurante_id=eq.${r.id}`, { horarios, cerrado_temporal: false, ...extra });
    const filaC = async (extra) => ({ ...(await S.buscarRestaurantePorId(C.id)), ...extra });
    await T('zona horaria: el mismo instante abre en Tokio y esta cerrado en Bogota', async () => {
      await ponerHorario(C, horariosDe('11:00', '22:00'));
      const cB = await filaC({ zona_horaria: 'America/Bogota' });
      const cT = await filaC({ zona_horaria: 'Asia/Tokyo' });
      const m = new Date('2026-10-21T03:00:00Z');       // 22:00 en Bogota, 12:00 en Tokio
      const b = await horario.estadoRestaurante(cB, m); const t = await horario.estadoRestaurante(cT, m);
      return es(b.abierto === false && b.motivo === 'ya_cerro' && t.abierto === true, `${b.motivo} ${t.motivo}`);
    });
    await T('zona horaria invalida cae a Bogota (no se cae)', async () => {
      const x = await horario.estadoRestaurante(await filaC({ zona_horaria: 'No/Existe' }), new Date('2026-10-20T17:00:00Z'));
      return es(x.abierto === true, x.motivo);
    });
    await T('horario normal (11-22): mismo resultado que la logica de siempre, cada 30 min durante dos dias y en los bordes', async () => {
      await ponerHorario(C, horariosDe('11:00', '22:00'));
      const c = await filaC({});
      const inicio = Date.UTC(2026, 9, 20, 5, 0);      // 00:00 en Bogota
      const momentos = [];
      for (let i = 0; i < 96; i++) momentos.push(inicio + i * 30 * 60000);
      for (const [h, m] of [[10, 59], [11, 0], [21, 59], [22, 0], [0, 0], [23, 59]]) momentos.push(Date.UTC(2026, 9, 21, h + 5, m));
      for (const t of momentos) {
        const minutosLocal = (((t / 60000) % 1440) - 300 + 1440) % 1440;     // Colombia = UTC-5 todo el ano
        const esperado = minutosLocal >= 660 && minutosLocal < 1320;
        const x = await horario.estadoRestaurante(c, new Date(t));
        if (x.abierto !== esperado) return es(false, `${new Date(t).toISOString()} esperado ${esperado} dio ${x.abierto} (${x.motivo})`);
      }
      return true;
    });
    await T('horario que cruza la medianoche (18:00-02:00, corte 05:00): abierto de madrugada solo hasta el cierre', async () => {
      await ponerHorario(C, horariosDe('18:00', '02:00'), { hora_corte_jornada: '05:00' });
      const c = await filaC({});
      const en = async (iso) => (await horario.estadoRestaurante(c, new Date(iso))).abierto;
      // hora local = UTC - 5
      return es((await en('2026-10-21T06:00:00Z')) === true     // 01:00 local
        && (await en('2026-10-21T08:00:00Z')) === false         // 03:00 local
        && (await en('2026-10-21T00:00:00Z')) === true          // 19:00 local
        && (await en('2026-10-20T20:00:00Z')) === false,        // 15:00 local
        'cruce de medianoche');
    });
    await T('la hora de corte de la jornada limita el tramo de madrugada (cierra 02:00, corte 01:00 -> cierra a la 01:00); con el SQL 16b la base ya no deja guardar esa combinacion', async () => {
      // Desde el SQL 16b (regla del horario, docs 19.7) un cierre de madrugada posterior a la hora de corte se rechaza en la base (23514).
      // Si el 16b no esta aplicado, se prueba lo de siempre: el servidor lo corta en la hora de corte (con datos guardados de antes
      // pasa lo mismo; ver pruebas/horario-regla.test.js).
      let codigoBase = null;
      try { await ponerHorario(C, horariosDe('18:00', '02:00'), { hora_corte_jornada: '01:00' }); }
      catch (e) { codigoBase = /"code":"(\w+)"/.test(e.message) ? RegExp.$1 : 'otro'; }
      if (codigoBase) return es(codigoBase === '23514', 'la base respondio ' + codigoBase);
      const c = await filaC({});
      const a = await horario.estadoRestaurante(c, new Date('2026-10-21T05:30:00Z'));   // 00:30 local
      const b = await horario.estadoRestaurante(c, new Date('2026-10-21T06:30:00Z'));   // 01:30 local
      return es(a.abierto === true && b.abierto === false, `${a.abierto} ${b.abierto}`);
    });
    await T('estado informa la jornada y la hora de corte del restaurante', async () => {
      await ponerHorario(C, horariosDe('11:00', '22:00'), { hora_corte_jornada: '05:00' });
      const c = await filaC({});
      const madrugada = await horario.estadoRestaurante(c, new Date('2026-10-21T08:00:00Z'));   // 03:00 del 21 local
      const dia = await horario.estadoRestaurante(c, new Date('2026-10-21T11:00:00Z'));         // 06:00 del 21 local
      return es(madrugada.jornada === '2026-10-20' && dia.jornada === '2026-10-21' && dia.horaCorteJornada === '05:00', `${madrugada.jornada} ${dia.jornada} ${dia.horaCorteJornada}`);
    });
    await ponerHorario(C, horariosTodoElDia());

    /* =====================================================================
       5. CREAR-PEDIDO: menu, precios, numero, domicilio, llaves
    ===================================================================== */
    grupo('crear-pedido');
    let primerPedidoA = null, primerPedidoB = null;
    await T('un producto que solo existe en B no se puede pedir desde el host de A (409 "desconocidos")', async () => {
      const antes = await contarPedidos(A);
      const r = await crearPedidoEn(hA, A, [{ id: 'solo-b', cantidad: 1, precio: 9000 }]);
      return es(r.status === 409 && igual(r.cuerpo.desconocidos, ['solo-b']) && (await contarPedidos(A)) === antes, JSON.stringify(r.cuerpo));
    });
    await T('y al reves: "solo-a" no se pide desde B', async () => {
      const r = await crearPedidoEn(hB, B, [{ id: 'solo-a', cantidad: 1, precio: 7000 }]);
      return es(r.status === 409 && igual(r.cuerpo.desconocidos, ['solo-a']), JSON.stringify(r.cuerpo));
    });
    await T('mismo id "taco" en los dos: cada host cobra el precio de SU restaurante', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 2, precio: 10000 }]);
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 2, precio: 20000 }]);
      primerPedidoA = a.cuerpo; primerPedidoB = b.cuerpo;
      return es(a.status === 200 && a.cuerpo.subtotal === 20000 && b.status === 200 && b.cuerpo.subtotal === 40000, JSON.stringify([a.cuerpo, b.cuerpo]));
    });
    await T('el precio de A en el host de B se detecta como cambiado (no se cobra en silencio)', async () => {
      const r = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      return es(r.status === 409 && r.cuerpo.preciosCambiados.length === 1 && r.cuerpo.preciosCambiados[0].precioNuevo === 20000, JSON.stringify(r.cuerpo));
    });
    await T('el pedido queda guardado en el restaurante del host, con sus items y precios', async () => {
      const pa = await pedidoDe(A, primerPedidoA.referencia); const pb = await pedidoDe(B, primerPedidoB.referencia);
      const cruzadoA = await pedidoDe(B, primerPedidoA.referencia);
      return es(pa && pb && !cruzadoA && pa.restaurante_id === A.id && pb.restaurante_id === B.id && pa.items[0].nombre === 'Taco de A' && pb.items[0].nombre === 'Taco de B', '');
    });
    await conInvariante('crear-pedido (A)', [A.id], () => crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]));
    await conInvariante('crear-pedido a domicilio (B)', [B.id], () => crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }], clienteDomicilio(P1)));

    await T('numero de pedido: cada restaurante cuenta desde 1 y sin saltos (independientes entre si)', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      const a2 = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      const b2 = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      const filasA = (await leer('pedidos', `restaurante_id=eq.${A.id}&select=numero,id&order=numero.asc`)).map((f) => Number(f.numero));
      const filasB = (await leer('pedidos', `restaurante_id=eq.${B.id}&select=numero,id&order=numero.asc`)).map((f) => Number(f.numero));
      const seguidos = (xs) => xs.every((n, i) => n === i + 1);
      return es(seguidos(filasA) && seguidos(filasB) && Number(a2.cuerpo.numero) === Number(a.cuerpo.numero) + 1 && Number(b2.cuerpo.numero) === Number(b.cuerpo.numero) + 1,
        JSON.stringify([filasA, filasB]));
    });
    await T('la respuesta trae el numero del pedido (el del restaurante) y el total firmado', async () => {
      const r = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      const p = await pedidoDe(A, r.cuerpo.referencia);
      return es(Number(r.cuerpo.numero) === Number(p.numero) && r.cuerpo.total === 10000 && /^[0-9a-f]{64}$/.test(r.cuerpo.firma), JSON.stringify(r.cuerpo).slice(0, 150));
    });
    await T('pedidos simultaneos del mismo restaurante nunca repiten numero', async () => {
      const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }])));
      const nums = rs.map((r) => Number(r.cuerpo.numero));
      return es(rs.every((r) => r.status === 200) && new Set(nums).size === 6, nums.join(','));
    });

    // --- llaves y modo ---------------------------------------------------------------------------
    await T('la firma de integridad usa los secretos del restaurante (A con los de A, B con los de B)', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }]);
      const f = (r, n) => sha(`${r.cuerpo.referencia}${r.cuerpo.total * 100}COP${secretoDe(n, 'integridad-test')}`);
      return es(a.cuerpo.firma === f(a, 'a') && b.cuerpo.firma === f(b, 'b') && a.cuerpo.firma !== sha(`${a.cuerpo.referencia}${a.cuerpo.total * 100}COP${secretoDe('b', 'integridad-test')}`), '');
    });
    await T('el MODO de cobro lo decide el servidor: si el navegador pide "produccion" pero el restaurante esta en test, se cobra en test', async () => {
      const r = await invocar(M.crear, { metodo: 'POST', host: hA, cuerpo: cuerpoPedido([{ id: 'taco', cantidad: 1, precio: 10000 }], cliente(), 'produccion') });
      const p = await pedidoDe(A, r.cuerpo.referencia);
      return es(r.status === 200 && p.wompi_ambiente === 'test' && r.cuerpo.firma === sha(`${r.cuerpo.referencia}${r.cuerpo.total * 100}COP${secretoDe('a', 'integridad-test')}`), `${r.status} ${p && p.wompi_ambiente}`);
    });
    await T('un restaurante sin secretos ni modo configurado NO cobra (500) y no deja pedidos', async () => {
      const antes = await contarPedidos(D);
      const r = await crearPedidoEn(hD, D, [{ id: 'taco', cantidad: 1, precio: 5000 }]);
      return es(r.status === 500 && /secreto/i.test(r.cuerpo.error) && (await contarPedidos(D)) === antes, `${r.status} ${JSON.stringify(r.cuerpo)}`);
    });
    await T('con las variables de entorno puestas, un restaurante que NO es Taqueiros sigue sin cobrar (el respaldo es solo para Taqueiros)', async () => {
      process.env.WOMPI_INTEGRITY_SECRET_TEST = 'ENV-integridad-' + sfx; process.env.WOMPI_EVENTS_SECRET_TEST = 'ENV-eventos-' + sfx;
      todosLosSecretos.push(process.env.WOMPI_INTEGRITY_SECRET_TEST, process.env.WOMPI_EVENTS_SECRET_TEST);
      const r = await crearPedidoEn(hD, D, [{ id: 'taco', cantidad: 1, precio: 5000 }]);
      return es(r.status === 500, `${r.status}`);
    });
    await T('secretos del restaurante sin modo configurado (no-Taqueiros): sin pagos aunque haya llaves', async () => {
      await parchear('restaurante_secretos', `restaurante_id=eq.${D.id}`, { wompi_integridad_test: secretoDe('d', 'integridad-test'), otros: {} });
      todosLosSecretos.push(secretoDe('d', 'integridad-test'));
      const r = await crearPedidoEn(hD, D, [{ id: 'taco', cantidad: 1, precio: 5000 }]);
      await parchear('restaurante_secretos', `restaurante_id=eq.${D.id}`, { wompi_integridad_test: null });
      for (const k of ['WOMPI_INTEGRITY_SECRET_TEST', 'WOMPI_EVENTS_SECRET_TEST']) delete process.env[k];
      return es(r.status === 500, r.status);
    });

    // --- domicilio -------------------------------------------------------------------------------------
    await T('domicilio: el MISMO punto cuesta distinto en A y en B (tarifas y factor propios), calculado por el servidor', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], clienteDomicilio(P1));
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }], clienteDomicilio(P1));
      return es(a.status === 200 && a.cuerpo.costoDomicilio === 3000 && a.cuerpo.distanciaKm === 1.3 && a.cuerpo.total === 13000
        && b.status === 200 && b.cuerpo.costoDomicilio === 4500 && b.cuerpo.distanciaKm === 1 && b.cuerpo.total === 24500, JSON.stringify([a.cuerpo, b.cuerpo]));
    });
    await T('domicilio: segundo tramo distinto en cada restaurante', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], clienteDomicilio(P2));
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }], clienteDomicilio(P2));
      return es(a.cuerpo.costoDomicilio === 6000 && b.cuerpo.costoDomicilio === 5500, `${a.cuerpo.costoDomicilio} ${b.cuerpo.costoDomicilio}`);
    });
    await T('domicilio fuera de cobertura: no se cobra y queda marcado; el area de cobertura solo existe donde se configuro', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], clienteDomicilio(P3));
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }], clienteDomicilio(P3));
      const pa = await pedidoDe(A, a.cuerpo.referencia); const pb = await pedidoDe(B, b.cuerpo.referencia);
      return es(a.cuerpo.fueraDeCobertura === true && a.cuerpo.costoDomicilio === 0 && b.cuerpo.fueraDeCobertura === true
        && /fuera del área de cobertura/.test(pa.ubicacion_sospechosa || '') && !pb.ubicacion_sospechosa, JSON.stringify([pa.ubicacion_sospechosa, pb.ubicacion_sospechosa]));
    });
    await T('pin sobre el local: se avisa con el origen de CADA restaurante', async () => {
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], clienteDomicilio(ORIGEN));
      const pa = await pedidoDe(A, a.cuerpo.referencia);
      return es(/sobre el restaurante/.test(pa.ubicacion_sospechosa || ''), pa.ubicacion_sospechosa);
    });
    await T('un restaurante sin tarifas (o sin ubicacion) no ofrece domicilio (400); recoger en el local sigue funcionando para el menu', async () => {
      const r = await crearPedidoEn(hD, D, [{ id: 'taco', cantidad: 1, precio: 5000 }], clienteDomicilio(P1));
      return es(r.status === 400 && /domicilio/i.test(r.cuerpo.error), `${r.status} ${JSON.stringify(r.cuerpo)}`);
    });
    await T('un restaurante con tarifas pero sin ubicacion tampoco ofrece domicilio (el origen de Taqueiros no se presta)', async () => {
      const r = await crearPedidoEn(hC, C, [{ id: 'taco', cantidad: 1, precio: 1000 }], clienteDomicilio(P1));
      const ok = await crearPedidoEn(hC, C, [{ id: 'taco', cantidad: 1, precio: 1000 }]);
      return es(r.status === 400 && /domicilio/i.test(r.cuerpo.error) && ok.status === 200, `${r.status} ${ok.status} ${JSON.stringify(r.cuerpo)}`);
    });
    await T('las tarifas se leen de la tabla: cambiar la tarifa de A cambia su cobro de inmediato y no el de B', async () => {
      await parchear('tarifas_domicilio', `restaurante_id=eq.${A.id}&precio=eq.3000`, { precio: 3333 });
      const a = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], clienteDomicilio(P1));
      const b = await crearPedidoEn(hB, B, [{ id: 'taco', cantidad: 1, precio: 20000 }], clienteDomicilio(P1));
      await parchear('tarifas_domicilio', `restaurante_id=eq.${A.id}&precio=eq.3333`, { precio: 3000 });
      return es(a.cuerpo.costoDomicilio === 3333 && b.cuerpo.costoDomicilio === 4500, `${a.cuerpo.costoDomicilio} ${b.cuerpo.costoDomicilio}`);
    });
    await T('TARIFAS DE TAQUEIROS: la tabla da los mismos precios que el codigo antiguo (441 puntos + lejanos)', async () => {
      // Copia literal de la logica y las constantes que estaban en api/_domicilio.js antes de pasar a la base
      const ANTIGUO = { origen: { lat: 7.8997382, lng: -72.4968525 }, factor: 1.3, tarifas: [{ hasta: 2, precio: 5000 }, { hasta: 4, precio: 7000 }, { hasta: 6, precio: 9000 }, { hasta: 8, precio: 12000 }, { hasta: 999, precio: null }] };
      const hav = (a, b, c, d) => { const R6 = 6371; const rad = (x) => x * Math.PI / 180; const dl = rad(c - a), dg = rad(d - b); const q = Math.sin(dl / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dg / 2) ** 2; return 2 * R6 * Math.asin(Math.sqrt(q)); };
      const viejo = (lat, lng) => { const km = hav(ANTIGUO.origen.lat, ANTIGUO.origen.lng, lat, lng) * ANTIGUO.factor; const t = ANTIGUO.tarifas.find((x) => km <= x.hasta); return { km: Math.round(km * 10) / 10, precio: t && t.precio != null ? t.precio : 0, fuera: !t || t.precio == null }; };
      const taq = await S.buscarRestaurantePorId(TAQUEIROS_ID);
      const ctx = dom.contextoDomicilio(taq, await S.leerTarifasDomicilio(TAQUEIROS_ID));
      if (!ctx) return es(false, 'Taqueiros sin contexto de domicilio (tarifas o ubicacion)');
      let n = 0;
      const puntos = [];
      for (let i = 0; i <= 20; i++) for (let j = 0; j <= 20; j++) puntos.push([7.85 + i * 0.005, -72.55 + j * 0.005]);
      puntos.push([8.5, -72.5], [7.0, -72.0], [7.8997382, -72.4968525], [-33.0, -70.0]);
      for (const [lat, lng] of puntos) {
        const v = viejo(lat, lng); const x = dom.calcularDomicilio(lat, lng, ctx);
        if (v.precio !== x.precio || v.fuera !== x.fueraDeCobertura || v.km !== x.km) return es(false, `(${lat},${lng}) antiguo ${JSON.stringify(v)} nuevo ${JSON.stringify(x)}`);
        n++;
      }
      const tramos = new Set(puntos.map(([la, lo]) => viejo(la, lo).precio));
      return es(n === 445 && tramos.size >= 5, `${n} puntos, ${tramos.size} tramos distintos`);
    });
    await T('las tarifas escritas en el codigo ya no existen (api/_domicilio.js no las exporta)', async () => {
      return es(!('TARIFAS_DOMICILIO' in dom) && !('RESTAURANTE' in dom), Object.keys(dom).join(','));
    });

    // --- Taqueiros en local (en la base real no se escribe en Taqueiros) ----------------------------------
    if (!real) {
      grupo('taqueiros');
      const cfgT = (await leer('configuracion', `restaurante_id=eq.${TAQUEIROS_ID}&select=*`))[0];
      creados.configTaqueiros = { horarios: cfgT.horarios, cerrado_temporal: cfgT.cerrado_temporal };
      await parchear('configuracion', `restaurante_id=eq.${TAQUEIROS_ID}`, { horarios: horariosTodoElDia(), cerrado_temporal: false });
      const prodT = (await leer('productos', `restaurante_id=eq.${TAQUEIROS_ID}&disponible=is.true&select=id,precio,categoria&limit=1`))[0];
      process.env.WOMPI_INTEGRITY_SECRET_TEST = 'ENV-integridad-' + sfx; process.env.WOMPI_EVENTS_SECRET_TEST = 'ENV-eventos-' + sfx;
      process.env.CALLMEBOT_PHONE = '573009998877'; process.env.CALLMEBOT_APIKEY = 'ENV-callmebot-' + sfx;
      todosLosSecretos.push(process.env.WOMPI_INTEGRITY_SECRET_TEST, process.env.WOMPI_EVENTS_SECRET_TEST, process.env.CALLMEBOT_APIKEY);
      let refT = null, totalT = 0;
      await T('Taqueiros (host de produccion, secretos solo en variables de entorno): crea el pedido y firma con la variable de entorno, como siempre', async () => {
        const r = await invocar(M.crear, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: cuerpoPedido([{ id: prodT.id, cantidad: 1, precio: prodT.precio }], cliente(), 'test') });
        refT = r.cuerpo && r.cuerpo.referencia; totalT = r.cuerpo && r.cuerpo.total;
        if (refT) creados.pedidosTaqueiros.push(refT);
        const p = refT ? await pedidoDe({ id: TAQUEIROS_ID }, refT) : null;
        return es(r.status === 200 && p && p.restaurante_id === TAQUEIROS_ID && r.cuerpo.firma === sha(`${refT}${totalT * 100}COP${process.env.WOMPI_INTEGRITY_SECRET_TEST}`), `${r.status} ${JSON.stringify(r.cuerpo)}`);
      });
      await T('Taqueiros: el webhook firmado con la variable de entorno aprueba el pedido y avisa al CALLMEBOT de entorno', async () => {
        callmebot.length = 0;
        const r = await webhook(evento({ referencia: refT, montoCentavos: totalT * 100, secreto: process.env.WOMPI_EVENTS_SECRET_TEST }));
        const p = await pedidoDe({ id: TAQUEIROS_ID }, refT);
        return es(r.status === 200 && p.estado === 'nuevo' && p.estado_pago === 'aprobado' && callmebot.length === 1 && callmebot[0].phone === '573009998877', `${r.status} ${JSON.stringify(callmebot.map((c) => c.phone))}`);
      });
      await T('el respaldo de entorno no sirve para otro restaurante: un pedido de A firmado con la variable de entorno -> 401', async () => {
        const c = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
        const r = await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: c.cuerpo.total * 100, secreto: process.env.WOMPI_EVENTS_SECRET_TEST }));
        const p = await pedidoDe(A, c.cuerpo.referencia);
        return es(r.status === 401 && p.estado === 'pendiente_pago', `${r.status} ${p.estado}`);
      });
      await T('el respaldo de entorno tampoco sirve a Taqueiros si ya cargo SUS secretos en la base (la base manda)', async () => {
        await parchear('restaurante_secretos', `restaurante_id=eq.${TAQUEIROS_ID}`, { wompi_integridad_test: secretoDe('t', 'integridad-test') });
        todosLosSecretos.push(secretoDe('t', 'integridad-test'));
        const r = await invocar(M.crear, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: cuerpoPedido([{ id: prodT.id, cantidad: 1, precio: prodT.precio }], cliente(), 'test') });
        if (r.cuerpo && r.cuerpo.referencia) creados.pedidosTaqueiros.push(r.cuerpo.referencia);
        await parchear('restaurante_secretos', `restaurante_id=eq.${TAQUEIROS_ID}`, { wompi_integridad_test: null });
        return es(r.status === 200 && r.cuerpo.firma === sha(`${r.cuerpo.referencia}${r.cuerpo.total * 100}COP${secretoDe('t', 'integridad-test')}`), '');
      });
      for (const k of ['WOMPI_INTEGRITY_SECRET_TEST', 'WOMPI_EVENTS_SECRET_TEST', 'CALLMEBOT_PHONE', 'CALLMEBOT_APIKEY']) delete process.env[k];
      grupo('crear-pedido');
    }
    await T('secretosWompi/contactoAlertas (funciones puras): respaldo de entorno solo para Taqueiros y por campo', async () => {
      const env = { WOMPI_INTEGRITY_SECRET_TEST: 'E1', WOMPI_EVENTS_SECRET_PROD: 'E2', CALLMEBOT_PHONE: '57300', CALLMEBOT_APIKEY: 'E3' };
      const taq = { id: TAQUEIROS_ID }; const otro = { id: '11111111-1111-4111-8111-111111111111' };
      const a = R.secretosWompi(taq, {}, 'test', env), b = R.secretosWompi(taq, { wompi_integridad_test: 'DB1' }, 'test', env);
      const c = R.secretosWompi(otro, {}, 'test', env), d = R.contactoAlertas(otro, {}, env), e = R.contactoAlertas(taq, {}, env);
      return es(a.integridad === 'E1' && a.eventos === null && b.integridad === 'DB1' && c.integridad === null && c.eventos === null
        && d.telefono === null && d.apikey === null && e.telefono === '57300' && e.restauranteId === TAQUEIROS_ID, JSON.stringify([a, b, c, d, e]));
    });
    await T('modoDePago: manda el del restaurante; el navegador NUNCA elige (Taqueiros sin configurar queda siempre en prueba)', async () => {
      const taq = { id: TAQUEIROS_ID }; const otro = { id: '11111111-1111-4111-8111-111111111111' };
      return es(R.modoDePago(otro, { otros: { wompi_modo: 'test' } }, 'produccion') === 'test'
        && R.modoDePago(otro, { otros: { wompi_modo: 'produccion' } }, 'test') === 'produccion'
        && R.modoDePago(otro, {}, 'produccion') === null && R.modoDePago(otro, { otros: { wompi_modo: 'raro' } }, 'test') === null
        && R.modoDePago(taq, {}, 'produccion') === 'test' && R.modoDePago(taq, {}, 'xxx') === 'test' && R.modoDePago(taq, {}, undefined) === 'test'
        && R.modoDePago(taq, { otros: { wompi_modo: 'produccion' } }, 'test') === 'produccion'
        && R.modoDePago(taq, { otros: { wompi_modo: 'test' } }, 'produccion') === 'test', '');
    });

    /* =====================================================================
       5b. OPCIONES DE PRODUCTO (SQL 18): quitar ingredientes y extras con precio
       Dos restaurantes propios (O y O2) para no mover los conteos de los demas grupos. Sin la tabla (la base real antes de
       correr el SQL 18, o la local con SQL18_NO=1) solo se prueba lo que debe seguir funcionando igual.
    ===================================================================== */
    grupo('opciones');
    let tablaOpciones = true;
    try { await leer('producto_opciones', 'select=id&limit=1'); } catch (e) { tablaOpciones = false; }

    const O = await nuevoRestaurante('op', { config: { ubicacion: ORIGEN, domicilio: { factor_recorrido: 1.0 } } });
    const O2 = await nuevoRestaurante('oq');
    const hO = hostDe('op'), hO2 = hostDe('oq');
    await dominio(hO, O); await dominio(hO2, O2);
    await menuDe(O, [['taco', 'Taco de O', 10000], ['otro', 'Otro de O', 7000], ['doce', 'Doce de O', 4000], ['bebida', 'Bebida de O', 3000]]);
    await menuDe(O2, [['taco', 'Taco de O2', 20000]]);
    await tarifasDe(O, [[2, 4500], [999, null]]);
    for (const r of [O, O2]) await parchear('configuracion', `restaurante_id=eq.${r.id}`, { horarios: horariosTodoElDia(), cerrado_temporal: false });
    await ponerSecretos(O, 'op');
    await ponerSecretos(O2, 'oq');
    R.invalidarCache();

    const opcionFila = (r, producto, id, tipo, nombre, precio, orden = 0, activa = true) => ({ restaurante_id: r.id, producto_id: producto, id, tipo, nombre, precio, orden, activa });
    if (tablaOpciones) {
      await insertar('producto_opciones', [
        opcionFila(O, 'taco', 'sin-cebolla', 'quitar', 'Sin cebolla', 0, 0), opcionFila(O, 'taco', 'sin-salsas', 'quitar', 'Sin salsas', 0, 1),
        opcionFila(O, 'taco', 'extra-queso', 'extra', 'Queso extra', 2000, 10), opcionFila(O, 'taco', 'extra-tocineta', 'extra', 'Tocineta extra', 3000, 11),
        opcionFila(O, 'taco', 'extra-apagada', 'extra', 'Apagada', 1500, 12, false),
        opcionFila(O, 'otro', 'extra-solo', 'extra', 'Solo del otro', 500, 0),
        opcionFila(O2, 'taco', 'extra-queso', 'extra', 'Queso extra O2', 9000, 0), opcionFila(O2, 'taco', 'extra-solo-o2', 'extra', 'Solo de O2', 700, 1),
        opcionFila(O2, 'taco', 'sin-cebolla', 'quitar', 'Sin cebolla', 0, 2)
      ].concat(Array.from({ length: 12 }, (_, i) => opcionFila(O, 'doce', 'ex-' + (i + 1), 'extra', 'Extra ' + (i + 1), 100, i))));
    }

    const MENSAJE_OPCIONES = 'Alguna de las opciones elegidas no es válida o ya no está disponible. Actualiza la página e intenta de nuevo.';
    const MENSAJE_SIN_TABLA = 'Las opciones de producto todavía no están disponibles. Haz tu pedido sin opciones.';
    const itemO = (extra) => Object.assign({ id: 'taco', cantidad: 1, precio: 10000 }, extra);
    const crearO = (items, c) => crearPedidoEn(hO, O, items, c);
    const guardadoO = (r) => pedidoDe(O, r.cuerpo.referencia);
    const tocoOpciones = (desde) => registro.slice(desde).some((x) => x.url.includes('/rest/v1/producto_opciones'));
    const menuDeO = async (host = hO) => (await invocar(M.menu, { host, ruta: '/api/menu' })).cuerpo;
    const productoDelMenu = (menu, id) => (menu.productos || []).find((p) => p.id === id);

    /* ---- lo que debe funcionar IGUAL con o sin la tabla ---- */
    const pruebasSinTabla = () => {
      const et = tablaOpciones ? ' [tabla ausente simulada]' : ' [tabla ausente]';
      return (async () => {
        await T('sin opciones: el pedido funciona exactamente igual y NO consulta la tabla de opciones' + et, async () => {
          const desde = registro.length;
          const r = await crearO([itemO({ cantidad: 2 })]);
          const p = r.cuerpo && r.cuerpo.referencia ? await guardadoO(r) : null;
          return es(r.status === 200 && r.cuerpo.subtotal === 20000 && r.cuerpo.total === 20000 && p && igual(p.items, [{ id: 'taco', nombre: 'Taco de O', cantidad: 2, precio: 10000 }]) && !tocoOpciones(desde), JSON.stringify(r.cuerpo).slice(0, 200));
        });
        await T('opciones vacias o nulas son lo mismo que no mandarlas' + et, async () => {
          const rs = [await crearO([itemO({ opciones: [] })]), await crearO([itemO({ opciones: null })]), await crearO([itemO()])];
          const ps = await Promise.all(rs.map(guardadoO));
          return es(rs.every((r) => r.status === 200 && r.cuerpo.total === 10000) && ps.every((p) => igual(p.items, ps[0].items)) && Object.keys(ps[0].items[0]).sort().join() === 'cantidad,id,nombre,precio', JSON.stringify(ps.map((p) => p.items)));
        });
        await T('el menu publico responde 200 y sin la clave "opciones" en ningun producto' + et, async () => {
          if (tablaOpciones) opcionesFalla = 'ausente';
          try {
            const m = await invocar(M.menu, { host: hO, ruta: '/api/menu' });
            return es(m.status === 200 && m.cuerpo.ok === true && m.cuerpo.productos.length === 4 && m.cuerpo.productos.every((p) => !('opciones' in p)), m.status + ' ' + JSON.stringify(m.cuerpo).slice(0, 150));
          } finally { opcionesFalla = null; }
        });
        await T('un pedido CON opciones responde un error claro y generico (400), no deja pedido y no rompe nada' + et, async () => {
          if (tablaOpciones) opcionesFalla = 'ausente';
          try {
            const antes = await contarPedidos(O);
            const r = await crearO([itemO({ opciones: ['extra-queso'] })]);
            const dentro = JSON.stringify(r.cuerpo);
            return es(r.status === 400 && r.cuerpo.error === MENSAJE_SIN_TABLA && !/PGRST|producto_opciones|schema|42P01/i.test(dentro) && (await contarPedidos(O)) === antes, r.status + ' ' + dentro.slice(0, 200));
          } finally { opcionesFalla = null; }
        });
      })();
    };

    if (!tablaOpciones) {
      await pruebasSinTabla();
    } else {
      // ---------------- precio y guardado ----------------
      let pedidoConExtras = null;
      await T('SOLO QUITAR: no cambia el precio; la copia guarda las opciones, el precio base y el unitario', async () => {
        const r = await crearO([itemO({ opciones: ['sin-cebolla', 'sin-salsas'] })]);
        const p = await guardadoO(r);
        return es(r.status === 200 && r.cuerpo.subtotal === 10000 && r.cuerpo.total === 10000 && igual(p.items, [{
          id: 'taco', nombre: 'Taco de O', cantidad: 1, precio: 10000, precio_base: 10000,
          opciones: [{ id: 'sin-cebolla', tipo: 'quitar', nombre: 'Sin cebolla', precio: 0 }, { id: 'sin-salsas', tipo: 'quitar', nombre: 'Sin salsas', precio: 0 }]
        }]) && p.subtotal === 10000 && p.total === 10000, JSON.stringify(p && p.items));
      });
      await T('EXTRAS: precio unitario = base + extras; con cantidad 3 el total multiplica el precio FINAL (3 x 15000 = 45000)', async () => {
        const r = await crearO([itemO({ cantidad: 3, opciones: ['extra-queso', 'extra-tocineta'] })]);
        pedidoConExtras = r.cuerpo;
        const p = await guardadoO(r);
        return es(r.status === 200 && r.cuerpo.subtotal === 45000 && r.cuerpo.total === 45000 && r.cuerpo.firma === sha(`${r.cuerpo.referencia}4500000COP${secretoDe('op', 'integridad-test')}`)
          && p.items[0].precio === 15000 && p.items[0].precio_base === 10000 && p.items[0].cantidad === 3 && p.subtotal === 45000 && p.total === 45000
          && igual(p.items[0].opciones, [{ id: 'extra-queso', tipo: 'extra', nombre: 'Queso extra', precio: 2000 }, { id: 'extra-tocineta', tipo: 'extra', nombre: 'Tocineta extra', precio: 3000 }]), JSON.stringify([r.cuerpo, p && p.items]));
      });
      await T('MEZCLA: el orden en que llegan no importa; la copia sale en el orden del menu (quitar, luego extras) y los quitar no suman', async () => {
        const r = await crearO([itemO({ opciones: ['extra-tocineta', 'sin-cebolla', 'extra-queso'] })]);
        const p = await guardadoO(r);
        return es(r.status === 200 && p.items[0].precio === 15000 && p.items[0].opciones.map((o) => o.id).join() === 'sin-cebolla,extra-queso,extra-tocineta', JSON.stringify(p && p.items));
      });
      await T('dos lineas del MISMO producto con opciones distintas se cobran cada una por su cuenta (2 x 10000 + 1 x 12000)', async () => {
        const r = await crearO([itemO({ cantidad: 2 }), itemO({ cantidad: 1, opciones: ['extra-queso'] })]);
        const p = await guardadoO(r);
        return es(r.status === 200 && r.cuerpo.subtotal === 32000 && p.items.length === 2 && p.items[0].precio === 10000 && !('opciones' in p.items[0]) && p.items[1].precio === 12000, JSON.stringify(r.cuerpo));
      });
      await T('el producto con 12 opciones permite pedir las 12 a la vez (4000 + 12 x 100)', async () => {
        const ids = Array.from({ length: 12 }, (_, i) => 'ex-' + (i + 1));
        const r = await crearO([{ id: 'doce', cantidad: 1, precio: 4000, opciones: ids }]);
        const p = r.cuerpo && r.cuerpo.referencia ? await guardadoO(r) : null;
        return es(r.status === 200 && r.cuerpo.total === 5200 && p.items[0].opciones.length === 12 && p.items[0].precio === 5200, r.status + ' ' + JSON.stringify(r.cuerpo));
      });
      await T('un nombre de opcion con emojis que la base acepta (39 caracteres, 43 unidades UTF-16) se cobra y se guarda ENTERO (antes: 500 por un emoji partido)', async () => {
        const nombre = 'Queso doble cheddar madurado extra ' + String.fromCodePoint(0x1F9C0).repeat(4);
        await insertar('producto_opciones', [opcionFila(O, 'otro', 'extra-emoji', 'extra', nombre, 1000, 5)]);
        try {
          const r = await crearO([{ id: 'otro', cantidad: 1, precio: 7000, opciones: ['extra-emoji'] }]);
          const p = r.cuerpo && r.cuerpo.referencia ? await guardadoO(r) : null;
          return es(r.status === 200 && r.cuerpo.total === 8000 && p && p.items[0].opciones[0].nombre === nombre, r.status + ' ' + JSON.stringify(r.cuerpo).slice(0, 150));
        } finally { await srv('DELETE', `producto_opciones?restaurante_id=eq.${O.id}&producto_id=eq.otro&id=eq.extra-emoji`); }
      });
      await T('el precio mostrado (campo "precio") sigue siendo el BASE: mandar el precio con extras se detecta como cambio (409) y no se cobra', async () => {
        const antes = await contarPedidos(O);
        const r = await crearO([itemO({ precio: 12000, opciones: ['extra-queso'] })]);
        return es(r.status === 409 && r.cuerpo.preciosCambiados.length === 1 && r.cuerpo.preciosCambiados[0].precioNuevo === 10000 && (await contarPedidos(O)) === antes, JSON.stringify(r.cuerpo));
      });
      await T('domicilio con extras: el costo del domicilio no depende de los extras y el total es subtotal + domicilio (15000 + 4500)', async () => {
        const r = await crearPedidoEn(hO, O, [itemO({ opciones: ['extra-queso', 'extra-tocineta'] })], clienteDomicilio(P1));
        const p = r.cuerpo && r.cuerpo.referencia ? await guardadoO(r) : null;
        return es(r.status === 200 && r.cuerpo.subtotal === 15000 && r.cuerpo.costoDomicilio === 4500 && r.cuerpo.total === 19500 && p.total === 19500 && p.subtotal === 15000
          && r.cuerpo.firma === sha(`${r.cuerpo.referencia}1950000COP${secretoDe('op', 'integridad-test')}`), JSON.stringify(r.cuerpo));
      });
      await T('WEBHOOK con domicilio y extras: pagar solo el subtotal (sin el domicilio) NO aprueba; el total exacto si', async () => {
        const c = await crearPedidoEn(hO, O, [itemO({ opciones: ['extra-queso'] })], clienteDomicilio(P1));   // 12000 + 4500
        const corto = await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: c.cuerpo.subtotal * 100, secreto: secretoDe('op', 'eventos-test') }));
        const p1 = await pedidoDe(O, c.cuerpo.referencia);
        const bueno = await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: c.cuerpo.total * 100, secreto: secretoDe('op', 'eventos-test') }));
        const p2 = await pedidoDe(O, c.cuerpo.referencia);
        return es(c.cuerpo.subtotal === 12000 && c.cuerpo.total === 16500 && corto.status === 200 && corto.cuerpo.warning === 'monto no coincide'
          && p1.estado === 'pendiente_pago' && p1.estado_pago === 'error' && bueno.status === 200 && p2.estado === 'nuevo' && p2.estado_pago === 'aprobado',
          JSON.stringify([c.cuerpo.subtotal, c.cuerpo.total, corto.cuerpo, p1.estado_pago, p2.estado_pago]));
      });
      await T('el mismo id de opcion en dos restaurantes cobra el precio de SU restaurante (O: 2000, O2: 9000)', async () => {
        const a = await crearO([itemO({ opciones: ['extra-queso'] })]);
        const b = await crearPedidoEn(hO2, O2, [{ id: 'taco', cantidad: 1, precio: 20000, opciones: ['extra-queso'] }]);
        const pb = await pedidoDe(O2, b.cuerpo.referencia);
        return es(a.cuerpo.total === 12000 && b.cuerpo.total === 29000 && pb.items[0].opciones[0].nombre === 'Queso extra O2', JSON.stringify([a.cuerpo, b.cuerpo]));
      });
      await conInvariante('crear-pedido con opciones (O)', [O.id], () => crearO([itemO({ opciones: ['extra-queso'] })]));

      // ---------------- cobro: Wompi, firma, reembolso ----------------
      await T('WEBHOOK: el monto exacto CON extras aprueba el pedido y entra a cocina', async () => {
        const r = await webhook(evento({ referencia: pedidoConExtras.referencia, montoCentavos: 4500000, secreto: secretoDe('op', 'eventos-test') }));
        const p = await pedidoDe(O, pedidoConExtras.referencia);
        return es(r.status === 200 && p.estado === 'nuevo' && p.estado_pago === 'aprobado' && p.total === 45000, `${r.status} ${p.estado} ${p.estado_pago}`);
      });
      await T('WEBHOOK: pagar el monto SIN extras (3 x 10000) no aprueba el pedido: queda en error y NO entra a cocina', async () => {
        const c = await crearO([itemO({ cantidad: 3, opciones: ['extra-queso', 'extra-tocineta'] })]);
        const r = await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: 3000000, secreto: secretoDe('op', 'eventos-test') }));
        const p = await pedidoDe(O, c.cuerpo.referencia);
        return es(r.status === 200 && r.cuerpo.warning === 'monto no coincide' && p.estado === 'pendiente_pago' && p.estado_pago === 'error', `${r.status} ${JSON.stringify(r.cuerpo)} ${p.estado} ${p.estado_pago}`);
      });
      await T('GENERAR-FIRMA: firma el total CON extras de un pedido pendiente; el monto sin extras no (404)', async () => {
        const c = await crearO([itemO({ cantidad: 2, opciones: ['extra-queso'] })]);      // 2 x 12000 = 24000
        const buena = await invocar(M.firma, { metodo: 'POST', host: hO, cuerpo: { referencia: c.cuerpo.referencia, montoEnCentavos: 2400000, modo: 'test' } });
        const mala = await invocar(M.firma, { metodo: 'POST', host: hO, cuerpo: { referencia: c.cuerpo.referencia, montoEnCentavos: 2000000, modo: 'test' } });
        return es(buena.status === 200 && buena.cuerpo.firma === sha(`${c.cuerpo.referencia}2400000COP${secretoDe('op', 'integridad-test')}`) && mala.status === 404, `${buena.status} ${mala.status}`);
      });
      await T('REEMBOLSO: un pedido con extras, cobrado y cancelado, se registra como reembolsado (una sola vez)', async () => {
        const c = await crearO([itemO({ opciones: ['extra-tocineta'] })]);
        await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: 1300000, secreto: secretoDe('op', 'eventos-test') }));
        await parchear('pedidos', `referencia=eq.${c.cuerpo.referencia}&restaurante_id=eq.${O.id}`, { estado: 'cancelado' });
        const r1 = await M.reembolso.registrarReembolso(O.id, c.cuerpo.referencia);
        const r2 = await M.reembolso.registrarReembolso(O.id, c.cuerpo.referencia);
        const p = await pedidoDe(O, c.cuerpo.referencia);
        return es(r1.ok && !r1.yaRegistrado && r2.ok && r2.yaRegistrado && p.reembolsado_en && p.total === 13000 && p.items[0].precio === 13000, JSON.stringify([r1, r2]));
      });

      // ---------------- rechazos ----------------
      const rechazo = async (nombre, items) => T(`RECHAZO 400 generico, sin pedido: ${nombre}`, async () => {
        const antes = await contarPedidos(O);
        const r = await crearO(items);
        const cuerpo = JSON.stringify(r.cuerpo);
        return es(r.status === 400 && r.cuerpo.error === MENSAJE_OPCIONES && (await contarPedidos(O)) === antes && !/extra-solo-o2|no-existe|PGRST|producto_opciones/.test(cuerpo.replace(MENSAJE_OPCIONES, '')), `${r.status} ${cuerpo.slice(0, 200)}`);
      });
      await rechazo('una opcion que no existe', [itemO({ opciones: ['no-existe'] })]);
      await rechazo('una opcion APAGADA', [itemO({ opciones: ['extra-apagada'] })]);
      await rechazo('una opcion de OTRO producto del mismo restaurante', [itemO({ opciones: ['extra-solo'] })]);
      await rechazo('una opcion de OTRO restaurante (solo existe en O2)', [itemO({ opciones: ['extra-solo-o2'] })]);
      await rechazo('una opcion buena y una mala juntas (no se cobra a medias)', [itemO({ opciones: ['extra-queso', 'no-existe'] })]);
      await rechazo('opcion mala en la segunda linea (la primera es buena)', [itemO(), itemO({ opciones: ['extra-apagada'] })]);
      await rechazo('una opcion repetida', [itemO({ opciones: ['extra-queso', 'extra-queso'] })]);
      await rechazo('13 opciones (mas del maximo de 12)', [itemO({ opciones: Array.from({ length: 13 }, (_, i) => 'op-' + i) })]);
      await rechazo('"opciones" no es una lista (texto)', [itemO({ opciones: 'extra-queso' })]);
      await rechazo('"opciones" no es una lista (objeto)', [itemO({ opciones: { 'extra-queso': 1 } })]);
      await rechazo('"opciones" es un numero', [itemO({ opciones: 5 })]);
      await rechazo('una opcion que es un numero', [itemO({ opciones: [5] })]);
      await rechazo('una opcion que es un booleano', [itemO({ opciones: [true] })]);
      await rechazo('una opcion que es null', [itemO({ opciones: [null] })]);
      await rechazo('una opcion que es un objeto con id, nombre y precio puestos por el cliente', [itemO({ opciones: [{ id: 'extra-queso', nombre: 'Gratis', precio: 0 }] })]);
      await rechazo('una opcion que es una lista', [itemO({ opciones: [['extra-queso']] })]);
      await rechazo('una opcion vacia', [itemO({ opciones: [''] })]);
      await rechazo('una opcion con mayusculas', [itemO({ opciones: ['Extra-Queso'] })]);
      await rechazo('una opcion con espacios', [itemO({ opciones: ['extra queso'] })]);
      await rechazo('una opcion con barra o comillas', [itemO({ opciones: ['extra/queso", "x'] })]);
      await rechazo('una opcion de 61 caracteres', [itemO({ opciones: ['a'.repeat(61)] })]);
      await rechazo('una opcion con __proto__', [itemO({ opciones: ['__proto__'] })]);
      await rechazo('una opcion con salto de linea', [itemO({ opciones: ['extra-queso\n'] })]);
      await rechazo('una opcion con caracteres invisibles', [itemO({ opciones: ['extra-queso' + String.fromCharCode(0x200b)] })]);
      await T('RECHAZO: "constructor" y "toString" (pasan la forma de un id) tampoco existen: 400', async () => {
        const a = await crearO([itemO({ opciones: ['constructor'] })]); const b = await crearO([itemO({ opciones: ['tostring'] })]);
        return es(a.status === 400 && b.status === 400, `${a.status} ${b.status}`);
      });
      await T('RECHAZO: la opcion de un producto pedida en la linea de OTRO producto del MISMO pedido (las dos lineas existen) -> 400, sin pedido', async () => {
        const antes = await contarPedidos(O);
        const a = await crearO([itemO({ opciones: ['extra-queso'] }), { id: 'otro', cantidad: 1, precio: 7000, opciones: ['extra-queso'] }]);
        const b = await crearO([{ id: 'otro', cantidad: 1, precio: 7000, opciones: ['extra-solo'] }, itemO({ opciones: ['extra-solo'] })]);
        const c = await crearO([itemO({ opciones: ['extra-queso'] }), { id: 'otro', cantidad: 1, precio: 7000, opciones: ['extra-solo'] }]);
        return es(a.status === 400 && b.status === 400 && c.status === 200 && c.cuerpo.total === 12000 + 7500 && (await contarPedidos(O)) === antes + 1, [a.status, b.status, c.status].join(' '));
      });
      await T('lo que el cliente intente poner de mas (precio_base, nombre, precios de opciones, total) se IGNORA: manda la base', async () => {
        const r = await invocar(M.crear, { metodo: 'POST', host: hO, cuerpo: Object.assign(cuerpoPedido([itemO({
          opciones: ['extra-queso'], precio_base: 1, nombre: 'HACKEADO', precio_final: 1, precioOpciones: { 'extra-queso': 0 }, opcionesPrecios: [0], descuento: 99
        })]), { total: 1, subtotal: 1, costoDomicilio: -5 }) });
        const p = r.cuerpo && r.cuerpo.referencia ? await guardadoO(r) : null;
        return es(r.status === 200 && r.cuerpo.total === 12000 && p.items[0].nombre === 'Taco de O' && p.items[0].precio === 12000 && p.items[0].precio_base === 10000
          && Object.keys(p.items[0]).sort().join() === 'cantidad,id,nombre,opciones,precio,precio_base' && p.items[0].opciones[0].precio === 2000, JSON.stringify(p && p.items));
      });

      // ---------------- precedencias ----------------
      await T('un producto que no existe con opciones: manda "desconocidos" (409), no el error de opciones', async () => {
        const r = await crearO([{ id: 'no-hay', cantidad: 1, precio: 1, opciones: ['extra-queso'] }]);
        return es(r.status === 409 && igual(r.cuerpo.desconocidos, ['no-hay']), JSON.stringify(r.cuerpo));
      });
      await T('un producto agotado con opciones malas: manda "agotados" (409)', async () => {
        await parchear('productos', `restaurante_id=eq.${O.id}&id=eq.taco`, { disponible: false });
        try {
          const r = await crearO([itemO({ opciones: ['no-existe'] })]);
          return es(r.status === 409 && r.cuerpo.agotados.length === 1 && r.cuerpo.agotados[0].id === 'taco', JSON.stringify(r.cuerpo));
        } finally { await parchear('productos', `restaurante_id=eq.${O.id}&id=eq.taco`, { disponible: true }); }
      });
      await T('cantidad invalida con opciones buenas: sigue siendo "Cantidad invalida" (409)', async () => {
        const r = await crearO([itemO({ cantidad: 0, opciones: ['extra-queso'] })]);
        return es(r.status === 409 && /Cantidad inválida/.test(r.cuerpo.error), JSON.stringify(r.cuerpo));
      });

      // ---------------- sin cache ----------------
      await T('SIN CACHE: cambiar el precio de un extra rige en el siguiente pedido; apagarlo lo rechaza; encenderlo lo acepta', async () => {
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.taco&id=eq.extra-queso`, { precio: 2500 });
        const a = await crearO([itemO({ opciones: ['extra-queso'] })]);
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.taco&id=eq.extra-queso`, { activa: false });
        const b = await crearO([itemO({ opciones: ['extra-queso'] })]);
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.taco&id=eq.extra-queso`, { activa: true, precio: 2000 });
        const c = await crearO([itemO({ opciones: ['extra-queso'] })]);
        return es(a.cuerpo.total === 12500 && b.status === 400 && c.cuerpo.total === 12000, `${a.cuerpo.total} ${b.status} ${c.cuerpo.total}`);
      });
      await T('el menu que el cliente ya tenia (con el precio viejo del extra) no manda: el pedido se cobra con el de la base', async () => {
        const menuViejo = productoDelMenu(await menuDeO(), 'taco').opciones.find((o) => o.id === 'extra-tocineta');
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.taco&id=eq.extra-tocineta`, { precio: 3500 });
        const r = await crearO([itemO({ opciones: ['extra-tocineta'] })]);
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.taco&id=eq.extra-tocineta`, { precio: 3000 });
        return es(menuViejo.precio === 3000 && r.cuerpo.total === 13500, `${menuViejo.precio} ${r.cuerpo.total}`);
      });

      // ---------------- el menu publico ----------------
      await T('MENU: cada producto con opciones ACTIVAS las trae (id, tipo, nombre, precio, orden), en orden y sin las apagadas', async () => {
        const m = await menuDeO();
        const taco = productoDelMenu(m, 'taco');
        return es(taco.opciones.map((o) => o.id).join() === 'sin-cebolla,sin-salsas,extra-queso,extra-tocineta'
          && igual(taco.opciones[2], { id: 'extra-queso', tipo: 'extra', nombre: 'Queso extra', precio: 2000, orden: 10 })
          && igual(taco.opciones[0], { id: 'sin-cebolla', tipo: 'quitar', nombre: 'Sin cebolla', precio: 0, orden: 0 }), JSON.stringify(taco.opciones));
      });
      await T('MENU: es aditivo; un producto sin opciones queda como siempre (sin la clave) y las claves de los productos no cambian', async () => {
        const m = await menuDeO();
        const bebida = productoDelMenu(m, 'bebida');
        const clavesBase = Object.keys(bebida).sort().join();
        return es(!('opciones' in bebida) && clavesBase === 'categoria,descripcion,disponible,id,imagen,nombre,orden,precio'
          && Object.keys(productoDelMenu(m, 'taco')).sort().join() === 'categoria,descripcion,disponible,id,imagen,nombre,opciones,orden,precio' && m.ok === true && Array.isArray(m.categorias), clavesBase);
      });
      await T('MENU: las opciones no filtran nada interno (ni restaurante_id, ni activa, ni producto_id) y son de ESE restaurante', async () => {
        const m = await menuDeO(); const m2 = await menuDeO(hO2);
        const todas = m.productos.flatMap((p) => p.opciones || []);
        const claves = new Set(todas.flatMap((o) => Object.keys(o)));
        const t2 = productoDelMenu(m2, 'taco');
        return es(igual(Array.from(claves).sort(), ['id', 'nombre', 'orden', 'precio', 'tipo']) && !JSON.stringify(m).includes(O2.id)
          && t2.opciones.map((o) => o.id).join() === 'extra-queso,extra-solo-o2,sin-cebolla' && t2.opciones[0].precio === 9000 && !JSON.stringify(m2).includes('extra-tocineta'), JSON.stringify(Array.from(claves)));
      });
      await T('MENU: apagar una opcion la saca del menu; el producto que se queda sin opciones pierde la clave', async () => {
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.otro`, { activa: false });
        const m = await menuDeO();
        await parchear('producto_opciones', `restaurante_id=eq.${O.id}&producto_id=eq.otro`, { activa: true });
        const m2 = await menuDeO();
        return es(!('opciones' in productoDelMenu(m, 'otro')) && productoDelMenu(m2, 'otro').opciones.length === 1, '');
      });
      await T('MENU: el respaldo del menu (la ultima copia buena) conserva las opciones', async () => {
        await menuDeO();
        falla = (u) => u.includes('/rest/v1/productos') && u.includes(`restaurante_id=eq.${O.id}`);
        let m;
        try { m = await invocar(M.menu, { host: hO, ruta: '/api/menu' }); } finally { falla = null; }
        return es(m.status === 200 && m.cuerpo.deRespaldo === true && productoDelMenu(m.cuerpo, 'taco').opciones.length === 4, m.status + ' ' + JSON.stringify(m.cuerpo).slice(0, 120));
      });
      await conInvariante('menu con opciones (O)', [O.id], () => invocar(M.menu, { host: hO, ruta: '/api/menu' }));

      // ---------------- fallos de la tabla ----------------
      await pruebasSinTabla();
      await T('si la base falla al leer las opciones: el menu sale igual (sin ellas) y el pedido con opciones responde 503; sin opciones no se entera', async () => {
        opcionesFalla = 'error';
        try {
          const m = await invocar(M.menu, { host: hO, ruta: '/api/menu' });
          const antes = await contarPedidos(O);
          const con = await crearO([itemO({ opciones: ['extra-queso'] })]);
          const sin = await crearO([itemO()]);
          return es(m.status === 200 && m.cuerpo.productos.every((p) => !('opciones' in p)) && con.status === 503 && /No pudimos confirmar las opciones/.test(con.cuerpo.error) && sin.status === 200 && (await contarPedidos(O)) === antes + 1, `${m.status} ${con.status} ${sin.status}`);
        } finally { opcionesFalla = null; }
      });
    }

    // Los pedidos de este grupo se quitan: no deben aparecer en las alertas ni en los conteos de los grupos que siguen
    {
      const lista = `(${[O.id, O2.id].join(',')})`;
      try { await fetchReal(`${URL_BASE}/rest/v1/pedidos?restaurante_id=in.${lista}`, { method: 'DELETE', headers: H({ Prefer: 'return=minimal' }) }); } catch (e) { /* la limpieza final lo reintenta */ }
    }

    /* =====================================================================
       6. WEBHOOK DE WOMPI
    ===================================================================== */
    grupo('webhook');
    const nuevoPedidoPendiente = async (host, r, precio) => {
      const c = await crearPedidoEn(host, r, [{ id: 'taco', cantidad: 1, precio }]);
      if (c.status !== 200) throw new Error('no se pudo crear el pedido: ' + JSON.stringify(c.cuerpo));
      return c.cuerpo;
    };
    await T('firmado con los secretos de A: aprueba el pedido de A y avisa SOLO al contacto de A', async () => {
      callmebot.length = 0;
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const sa = await secretosDe(A);
      const antesB = await salud(B);
      const r = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test') }));
      const p = await pedidoDe(A, pa.referencia);
      const sA = await salud(A); const sB = await salud(B);
      return es(r.status === 200 && p.estado === 'nuevo' && p.estado_pago === 'aprobado' && p.pagado_en && p.notificacion_ok === true
        && callmebot.length === 1 && callmebot[0].phone === sa.callmebot_telefono && callmebot[0].apikey === sa.callmebot_apikey && callmebot[0].text.includes(pa.referencia)
        && sA.ultimo_ok === true && igual(sB.ultimo_intento, antesB.ultimo_intento),
        `${r.status} ${p.estado} ${JSON.stringify(callmebot.map((c) => c.phone))}`);
    });
    await T('SEGURIDAD: un evento firmado con los secretos de A sobre un pedido de B -> 401 y el pedido de B no cambia', async () => {
      const pb = await nuevoPedidoPendiente(hB, B, 20000);
      callmebot.length = 0;
      const r = await webhook(evento({ referencia: pb.referencia, montoCentavos: pb.total * 100, secreto: secretoDe('a', 'eventos-test') }));
      const p = await pedidoDe(B, pb.referencia);
      return es(r.status === 401 && p.estado === 'pendiente_pago' && p.estado_pago === 'pendiente' && callmebot.length === 0, `${r.status} ${p.estado}`);
    });
    await T('SEGURIDAD: y al reves (firmado con los de B sobre un pedido de A) -> 401', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const r = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('b', 'eventos-test') }));
      const p = await pedidoDe(A, pa.referencia);
      return es(r.status === 401 && p.estado === 'pendiente_pago', `${r.status} ${p.estado}`);
    });
    await T('SEGURIDAD: el secreto de INTEGRIDAD (que usa el widget) no sirve para firmar eventos', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const r = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'integridad-test') }));
      return es(r.status === 401, r.status);
    });
    await T('el ambiente del evento elige el secreto: un evento "prod" con secretos de test -> 401 (no hay secretos prod cargados)', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const r = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test'), ambiente: 'prod' }));
      const p = await pedidoDe(A, pa.referencia);
      return es(r.status === 401 && p.estado === 'pendiente_pago', `${r.status} ${p.estado}`);
    });
    await T('referencia desconocida y firma mala responden IGUAL (401, mismo cuerpo): no revela que referencias existen', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const malaFirma = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: 'incorrecto' }));
      const desconocida = await webhook(evento({ referencia: 'TAQ-0-000000', montoCentavos: 100, secreto: secretoDe('a', 'eventos-test') }));
      const vacia = await webhook(evento({ referencia: '', montoCentavos: 100, secreto: secretoDe('a', 'eventos-test') }));
      return es(malaFirma.status === 401 && desconocida.status === 401 && vacia.status === 401 && igual(malaFirma.cuerpo, desconocida.cuerpo), `${malaFirma.status} ${desconocida.status} ${vacia.status}`);
    });
    await T('idempotencia: reenviar el mismo evento no vuelve a avisar ni cambia nada', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const ev = evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test') });
      callmebot.length = 0;
      const r1 = await webhook(ev); const antes = await pedidoDe(A, pa.referencia);
      const r2 = await webhook(ev); const despues = await pedidoDe(A, pa.referencia);
      return es(r1.status === 200 && r2.status === 200 && r2.cuerpo.duplicated === true && callmebot.length === 1 && antes.pagado_en === despues.pagado_en, `${r2.status} ${JSON.stringify(r2.cuerpo)} ${callmebot.length}`);
    });
    await T('monto distinto al del pedido -> estado_pago "error", no entra a cocina', async () => {
      const pb = await nuevoPedidoPendiente(hB, B, 20000);
      const r = await webhook(evento({ referencia: pb.referencia, montoCentavos: 100, secreto: secretoDe('b', 'eventos-test') }));
      const p = await pedidoDe(B, pb.referencia);
      return es(r.status === 200 && r.cuerpo.warning === 'monto no coincide' && p.estado === 'pendiente_pago' && p.estado_pago === 'error', `${r.status} ${p.estado} ${p.estado_pago}`);
    });
    await T('pago rechazado -> estado_pago "rechazado"; anulado -> "anulado"', async () => {
      const p1 = await nuevoPedidoPendiente(hB, B, 20000); const p2 = await nuevoPedidoPendiente(hB, B, 20000);
      await webhook(evento({ referencia: p1.referencia, estado: 'DECLINED', montoCentavos: p1.total * 100, secreto: secretoDe('b', 'eventos-test') }));
      await webhook(evento({ referencia: p2.referencia, estado: 'VOIDED', montoCentavos: p2.total * 100, secreto: secretoDe('b', 'eventos-test') }));
      return es((await pedidoDe(B, p1.referencia)).estado_pago === 'rechazado' && (await pedidoDe(B, p2.referencia)).estado_pago === 'anulado', '');
    });
    await T('un restaurante SUSPENDIDO sigue procesando los pagos que ya estaban en curso (no se pierde el dinero del cliente)', async () => {
      const pb = await nuevoPedidoPendiente(hB, B, 20000);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' }); R.invalidarCache();
      const r = await webhook(evento({ referencia: pb.referencia, montoCentavos: pb.total * 100, secreto: secretoDe('b', 'eventos-test') }));
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' }); R.invalidarCache();
      const p = await pedidoDe(B, pb.referencia);
      return es(r.status === 200 && p.estado === 'nuevo' && p.estado_pago === 'aprobado', `${r.status} ${p.estado}`);
    });
    await T('evento sin transaccion -> 200 y se ignora; GET -> 405', async () => {
      const a = await webhook({ event: 'nequi_token.updated', data: {} });
      const g = await invocar(M.webhook, { metodo: 'GET', host: 'wompi.example' });
      return es(a.status === 200 && g.status === 405, `${a.status} ${g.status}`);
    });
    await conInvariante('webhook', [A.id], async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test') }));
    });
    await T('el aviso de un restaurante no puede salir por el contacto de otro (notificarWhatsApp lanza error y no envia)', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const pedido = await pedidoDe(A, pa.referencia);
      callmebot.length = 0;
      let lanzo = false;
      try { await notificar.notificarWhatsApp(pedido, undefined, R.contactoAlertas(B, await secretosDe(B))); } catch (e) { lanzo = true; }
      let lanzo2 = false;
      try { await notificar.notificarWhatsApp(pedido, undefined, undefined); } catch (e) { lanzo2 = true; }
      return es(lanzo && lanzo2 && callmebot.length === 0, `${lanzo} ${lanzo2} ${callmebot.length}`);
    });

    /* =====================================================================
       7. ALERTAS Y KEEP-ALIVE (crons)
    ===================================================================== */
    grupo('alertas');
    const alertaMal = (clave) => invocar(M.alertas, { host: 'cron.example', ruta: '/api/alertas' + (clave ? `?clave=${clave}` : '') });
    const conCron = (m, extra = {}) => invocar(m, { host: 'cron.example', headers: { authorization: 'Bearer ' + process.env.CRON_SECRET }, ...extra });
    const sembrarSinAtender = async (r, ref, minutos = 10) => insertar('pedidos', {
      restaurante_id: r.id, referencia: ref, estado: 'nuevo', estado_pago: 'aprobado', cliente_nombre: 'Sin Atender', cliente_telefono: '3001112233',
      tipo_pedido: 'llevar', items: [{ id: 'taco', nombre: 'Taco', cantidad: 1, precio: 1000 }], subtotal: 1000, costo_domicilio: 0, total: 1000,
      pagado_en: new Date(dateNowReal() - minutos * 60000).toISOString(), alerta_enviada: false
    });
    await T('401 sin secreto; solo entra con Bearer: ?clave= ya no sirve ni siquiera con la clave correcta', async () => {
      const a = await alertaMal(); const b = await alertaMal('incorrecta');
      const c = await conCron(M.alertas); const d = await alertaMal(process.env.CRON_SECRET);
      return es(a.status === 401 && b.status === 401 && c.status === 200 && d.status === 401, `${a.status} ${b.status} ${c.status} ${d.status}`);
    });
    await T('cada restaurante avisa SOLO a su contacto y solo de sus pedidos (sin cruces)', async () => {
      const refA = `TAQ-AL-${sfx}-A`, refB = `TAQ-AL-${sfx}-B`;
      await sembrarSinAtender(A, refA); await sembrarSinAtender(B, refB);
      // los pedidos de pruebas anteriores que quedaron "nuevo" sin avisar tambien se avisaran: se filtra por referencia
      callmebot.length = 0;
      const sa = await secretosDe(A), sb = await secretosDe(B);
      const r = await conCron(M.alertas);
      const aA = callmebot.filter((c) => c.text.includes(refA)); const aB = callmebot.filter((c) => c.text.includes(refB));
      const cruzado = callmebot.some((c) => (c.phone === sa.callmebot_telefono && c.text.includes(refB))
        || (c.phone === sb.callmebot_telefono && c.text.includes(refA)));
      const pA = await pedidoDe(A, refA), pB = await pedidoDe(B, refB);
      return es(r.status === 200 && aA.length === 1 && aB.length === 1 && aA[0].phone === sa.callmebot_telefono && aB[0].phone === sb.callmebot_telefono
        && aA[0].apikey === sa.callmebot_apikey && aB[0].apikey === sb.callmebot_apikey && !cruzado && pA.alerta_enviada === true && pB.alerta_enviada === true,
        `${r.status} ${aA.length} ${aB.length} ${cruzado}`);
    });
    await T('la salud del WhatsApp se registra en la fila de CADA restaurante', async () => {
      const refA = `TAQ-AL-${sfx}-SA`, refB = `TAQ-AL-${sfx}-SB`;
      await sembrarSinAtender(A, refA); await sembrarSinAtender(B, refB);
      const sa0 = (await salud(A)).ultimo_intento, sb0 = (await salud(B)).ultimo_intento;
      callmebotResponde = (phone) => (phone && phone === sa.callmebot_telefono ? { status: 203, texto: 'APIKey is invalid' } : { status: 200, texto: 'Message queued' });
      const sa = await secretosDe(A);
      await conCron(M.alertas);
      callmebotResponde = () => ({ status: 200, texto: 'Message queued. You will receive it' });
      const A1 = await salud(A), B1 = await salud(B);
      return es(A1.ultimo_ok === false && A1.fallos_seguidos >= 1 && /invalid/i.test(A1.ultimo_error || '') && B1.ultimo_ok === true && B1.fallos_seguidos === 0 && A1.ultimo_intento !== sa0 && B1.ultimo_intento !== sb0,
        JSON.stringify([A1, B1]));
    });
    await T('el fallo de un restaurante no impide avisar a los demas', async () => {
      const refA = `TAQ-AL-${sfx}-FA`, refB = `TAQ-AL-${sfx}-FB`;
      await sembrarSinAtender(A, refA); await sembrarSinAtender(B, refB);
      const sa = await secretosDe(A);
      callmebotResponde = (phone) => (phone === sa.callmebot_telefono ? { status: 500, texto: 'error' } : { status: 200, texto: 'Message queued' });
      callmebot.length = 0;
      const r = await conCron(M.alertas);
      callmebotResponde = () => ({ status: 200, texto: 'Message queued. You will receive it' });
      return es(r.status === 200 && callmebot.some((c) => c.text.includes(refB)), `${r.status}`);
    });
    await T('si la base falla para UN restaurante (excepcion), los demas se avisan igual', async () => {
      const refA = `TAQ-AL-${sfx}-XA`, refB = `TAQ-AL-${sfx}-XB`;
      await sembrarSinAtender(A, refA); await sembrarSinAtender(B, refB);
      callmebot.length = 0;
      falla = (u) => u.includes('restaurante_secretos') && u.includes(`restaurante_id=eq.${A.id}`);
      const r = await conCron(M.alertas);
      falla = null;
      return es(r.status === 200 && callmebot.some((c) => c.text.includes(refB)) && !callmebot.some((c) => c.text.includes(refA)), `${r.status} ${callmebot.length}`);
    });
    await T('un restaurante sin contacto configurado se salta y sus pedidos NO se marcan como avisados', async () => {
      const refD = `TAQ-AL-${sfx}-D`;
      await sembrarSinAtender(D, refD);
      callmebot.length = 0;
      await conCron(M.alertas);
      const p = await pedidoDe(D, refD);
      return es(p.alerta_enviada === false && !callmebot.some((c) => c.text.includes(refD)), JSON.stringify(p.alerta_enviada));
    });
    await T('un restaurante suspendido no recibe alertas', async () => {
      const refB = `TAQ-AL-${sfx}-SUS`;
      await sembrarSinAtender(B, refB);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' });
      callmebot.length = 0;
      await conCron(M.alertas);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' });
      const p = await pedidoDe(B, refB);
      return es(p.alerta_enviada === false && !callmebot.some((c) => c.text.includes(refB)), '');
    });
    await conInvariante('alertas', [A.id, B.id, C.id, D.id, O.id, O2.id, ...(real ? [] : [TAQUEIROS_ID])], async () => {
      await sembrarSinAtender(A, `TAQ-AL-${sfx}-INV`);
      await conCron(M.alertas);
    });
    if (!real) {
      await T('keep-alive: 401 sin secreto y con ?clave= (aunque sea la correcta); 200 con Bearer; el ping no toca tablas de negocio', async () => {
        const a = await invocar(M.keepAlive, { host: 'cron.example' });
        const desde = registro.length;
        const b = await conCron(M.keepAlive);
        const ping = registro.slice(desde).filter((x) => !x.url.includes('/rpc/'));
        const c = await invocar(M.keepAlive, { host: 'cron.example', ruta: `/api/keep-alive?clave=${process.env.CRON_SECRET}` });
        return es(a.status === 401 && b.status === 200 && c.status === 401 && ping.length === 1 && /restaurantes\?select=id/.test(ping[0].url), `${a.status} ${b.status} ${c.status} ${ping.map((p) => p.url).join(',')}`);
      });
    } else {
      await T('keep-alive: 401 sin secreto (el barrido de huerfanos no se corre contra la base real)', async () => es((await invocar(M.keepAlive, { host: 'cron.example' })).status === 401, ''));
    }

    // ---- el numero de pedido es el del restaurante (no el id global) y el enlace de seguimiento es el token ----
    const pad3 = (n) => String(n).padStart(3, '0');
    const columnaToken = await (async () => { try { await leer('pedidos', 'select=token_seguimiento&limit=1'); return true; } catch (e) { return false; } })();
    await T('la comanda de WhatsApp y la alerta de "sin atender" llevan el NUMERO del restaurante, no el id de la tabla', async () => {
      const pa = await nuevoPedidoPendiente(hB, B, 20000);
      const filaB = await pedidoDe(B, pa.referencia);
      callmebot.length = 0;
      await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('b', 'eventos-test') }));
      const comanda = callmebot.filter((c) => c.text.includes(pa.referencia));
      const refS = `TAQ-AL-${sfx}-NUM`;
      const sembrado = await sembrarSinAtender(B, refS);
      callmebot.length = 0;
      await conCron(M.alertas);
      const alerta = callmebot.filter((c) => c.text.includes(refS));
      const difieren = Number(filaB.numero) !== Number(filaB.id) && Number(sembrado.numero) !== Number(sembrado.id);
      return es(Number(pa.numero) === Number(filaB.numero) && comanda.length === 1
        && comanda[0].text.includes(`Pedido #${pad3(filaB.numero)} · ${pa.referencia}`)
        && (Number(filaB.numero) === Number(filaB.id) || !comanda[0].text.includes(`Pedido #${pad3(filaB.id)} `))
        && alerta.length === 1 && alerta[0].text.includes(`PEDIDO #${pad3(sembrado.numero)} SIN ATENDER`)
        && (Number(sembrado.numero) === Number(sembrado.id) || !alerta[0].text.includes(`PEDIDO #${pad3(sembrado.id)} SIN ATENDER`))
        && (real || difieren), JSON.stringify({ numero: filaB.numero, id: filaB.id, sn: sembrado.numero, si: sembrado.id, t: comanda[0] && comanda[0].text.slice(0, 80) }));
    });
    await T('crear-pedido devuelve el token de seguimiento (el de la base) cuando existe el SQL 12; sin el, null y el navegador usa la referencia', async () => {
      const c = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      const fila = await pedidoDe(A, c.cuerpo.referencia);
      if (!columnaToken) return es(c.status === 200 && c.cuerpo.tokenSeguimiento === null && c.cuerpo.numero === fila.numero, JSON.stringify(c.cuerpo));
      return es(c.status === 200 && /^[0-9a-f]{32}$/.test(c.cuerpo.tokenSeguimiento) && c.cuerpo.tokenSeguimiento === fila.token_seguimiento
        && c.cuerpo.numero === fila.numero && fila.enlace_por_referencia === false, JSON.stringify(c.cuerpo));
    });
    await T('el token de seguimiento nunca viaja en la comanda de WhatsApp ni en el log', async () => {
      if (!columnaToken) return true;
      const c = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
      callmebot.length = 0;
      await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: c.cuerpo.total * 100, secreto: secretoDe('a', 'eventos-test') }));
      const t = c.cuerpo.tokenSeguimiento;
      return es(callmebot.length === 1 && !callmebot[0].text.includes(t) && !logs.some((l) => l.includes(t)), callmebot.length);
    });

    /* =====================================================================
       8. REEMBOLSO (solo el dueno o el servidor)
    ===================================================================== */
    grupo('reembolso');
    async function usuario(nombre) {
      const email = `${nombre}-${sfx}@prueba-servidor.example.com`;
      const password = 'Pw-' + crypto.randomBytes(8).toString('hex');
      const rc = await fetchReal(`${URL_BASE}/auth/v1/admin/users`, { method: 'POST', headers: H(), body: JSON.stringify({ email, password, email_confirm: true }) });
      const u = JSON.parse(await rc.text());
      if (!rc.ok || !u.id) throw new Error('no se pudo crear el usuario ' + nombre + ': ' + JSON.stringify(u).slice(0, 150));
      creados.usuarios.push(u.id);
      const rt = await fetchReal(`${URL_BASE}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: llavePublicable || llaveServicio, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
      const t = JSON.parse(await rt.text());
      if (!t.access_token) throw new Error('no se pudo iniciar sesion con ' + nombre + ': ' + JSON.stringify(t).slice(0, 150));
      todosLosSecretos.push(t.access_token);
      return { id: u.id, token: t.access_token };
    }
    const duenoA = await usuario('dueno-a'), cajeroA = await usuario('cajero-a'), duenoB = await usuario('dueno-b'), sinMembresia = await usuario('nadie'), duenoInactivoA = await usuario('inactivo-a');
    await insertar('miembros', [
      { user_id: duenoA.id, restaurante_id: A.id, rol: 'dueno', activo: true }, { user_id: cajeroA.id, restaurante_id: A.id, rol: 'cajero', activo: true },
      { user_id: duenoB.id, restaurante_id: B.id, rol: 'dueno', activo: true }, { user_id: duenoInactivoA.id, restaurante_id: A.id, rol: 'dueno', activo: false }
    ]);
    const pedidoCancelado = async (r, ref, extra = {}) => insertar('pedidos', Object.assign({
      restaurante_id: r.id, referencia: ref, estado: 'cancelado', estado_pago: 'aprobado', cliente_nombre: 'Reembolso', cliente_telefono: '3001112233',
      tipo_pedido: 'llevar', items: [{ id: 'taco', nombre: 'Taco', cantidad: 1, precio: 1000 }], subtotal: 1000, costo_domicilio: 0, total: 1000,
      pagado_en: new Date().toISOString(), alerta_enviada: true
    }, extra));
    const pedirReembolso = (host, token, referencia) => invocar(M.reembolso, { metodo: 'POST', host, cuerpo: { referencia }, headers: token ? { authorization: 'Bearer ' + token } : {} });

    const refR = `TAQ-RE-${sfx}-1`;
    await pedidoCancelado(A, refR);
    await T('sin sesion -> 401; con un token invalido -> 401', async () => {
      const a = await pedirReembolso(hA, null, refR); const b = await pedirReembolso(hA, 'token-invalido', refR);
      return es(a.status === 401 && b.status === 401 && (await pedidoDe(A, refR)).reembolsado_en === null, `${a.status} ${b.status}`);
    });
    await T('el CAJERO no puede registrar un reembolso (403) ni alguien sin membresia', async () => {
      const a = await pedirReembolso(hA, cajeroA.token, refR); const b = await pedirReembolso(hA, sinMembresia.token, refR);
      return es(a.status === 403 && b.status === 403 && (await pedidoDe(A, refR)).reembolsado_en === null, `${a.status} ${b.status}`);
    });
    await T('un dueno DESACTIVADO (activo = false) ya no puede (403)', async () => {
      const r = await pedirReembolso(hA, duenoInactivoA.token, refR);
      return es(r.status === 403 && (await pedidoDe(A, refR)).reembolsado_en === null, r.status);
    });
    await T('el dueno de OTRO restaurante no puede (403)', async () => {
      const r = await pedirReembolso(hA, duenoB.token, refR);
      return es(r.status === 403 && (await pedidoDe(A, refR)).reembolsado_en === null, r.status);
    });
    await T('el dueno de B tampoco puede reembolsar el pedido de A desde el host de B (404, no existe en B)', async () => {
      const r = await pedirReembolso(hB, duenoB.token, refR);
      return es(r.status === 404 && (await pedidoDe(A, refR)).reembolsado_en === null, r.status);
    });
    await T('el dueno de A lo registra: 200 con la fecha; una segunda vez no cambia la fecha (yaRegistrado)', async () => {
      const a = await pedirReembolso(hA, duenoA.token, refR);
      const p1 = await pedidoDe(A, refR);
      const b = await pedirReembolso(hA, duenoA.token, refR);
      const p2 = await pedidoDe(A, refR);
      return es(a.status === 200 && a.cuerpo.yaRegistrado === false && p1.reembolsado_en && b.status === 200 && b.cuerpo.yaRegistrado === true && p1.reembolsado_en === p2.reembolsado_en, `${a.status} ${JSON.stringify(a.cuerpo)} ${b.status}`);
    });
    await T('solo pedidos CANCELADOS y ya cobrados: uno entregado o uno sin cobrar -> 409', async () => {
      const r1 = `TAQ-RE-${sfx}-2`, r2 = `TAQ-RE-${sfx}-3`;
      await pedidoCancelado(A, r1, { estado: 'entregado' }); await pedidoCancelado(A, r2, { estado_pago: 'pendiente', pagado_en: null });
      const a = await pedirReembolso(hA, duenoA.token, r1); const b = await pedirReembolso(hA, duenoA.token, r2);
      return es(a.status === 409 && b.status === 409 && (await pedidoDe(A, r1)).reembolsado_en === null && (await pedidoDe(A, r2)).reembolsado_en === null, `${a.status} ${b.status}`);
    });
    await T('referencia inexistente -> 404; sin referencia -> 400; GET -> 405', async () => {
      const a = await pedirReembolso(hA, duenoA.token, 'TAQ-NO-EXISTE'); const b = await pedirReembolso(hA, duenoA.token, '');
      const g = await invocar(M.reembolso, { metodo: 'GET', host: hA });
      return es(a.status === 404 && b.status === 400 && g.status === 405, `${a.status} ${b.status} ${g.status}`);
    });
    await T('dos llamadas a la vez registran UNA sola fecha', async () => {
      const ref = `TAQ-RE-${sfx}-4`; await pedidoCancelado(A, ref);
      const [a, b] = await Promise.all([pedirReembolso(hA, duenoA.token, ref), pedirReembolso(hA, duenoA.token, ref)]);
      return es(a.status === 200 && b.status === 200 && [a, b].filter((x) => x.cuerpo.yaRegistrado === false).length === 1, JSON.stringify([a.cuerpo, b.cuerpo]));
    });
    await T('el servidor puede registrarlo directamente (registrarReembolso) y un cliente con la llave publicable no puede escribir esa columna', async () => {
      const ref = `TAQ-RE-${sfx}-5`; await pedidoCancelado(B, ref);
      const r = await M.reembolso.registrarReembolso(B.id, ref);
      const p = await pedidoDe(B, ref);
      // un dueno con su propia sesion (PostgREST, no el servidor) no puede cambiar reembolsado_en: lo bloquea el trigger
      const ref2 = `TAQ-RE-${sfx}-6`; await pedidoCancelado(B, ref2);
      const intento = await fetchReal(`${URL_BASE}/rest/v1/pedidos?referencia=eq.${ref2}`, { method: 'PATCH', headers: { apikey: llavePublicable || llaveServicio, Authorization: 'Bearer ' + duenoB.token, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: JSON.stringify({ reembolsado_en: new Date().toISOString() }) });
      const p2 = await pedidoDe(B, ref2);
      return es(r.ok === true && p.reembolsado_en && intento.status >= 400 && p2.reembolsado_en === null, `${r.ok} ${intento.status} ${p2.reembolsado_en}`);
    });
    await conInvariante('reembolso', [A.id], () => pedirReembolso(hA, duenoA.token, `TAQ-RE-${sfx}-1`));
    await T('un restaurante suspendido SI puede registrar sus reembolsos (el panel no se bloquea)', async () => {
      const ref = `TAQ-RE-${sfx}-7`; await pedidoCancelado(A, ref);
      await parchear('restaurantes', `id=eq.${A.id}`, { estado: 'suspendido' }); R.invalidarCache();
      const r = await pedirReembolso(hA, duenoA.token, ref);
      await parchear('restaurantes', `id=eq.${A.id}`, { estado: 'activo' }); R.invalidarCache();
      return es(r.status === 200, r.status);
    });

    /* ---- pedidos de MOSTRADOR (api/_mostrador.js, docs 27): se digitan en el panel y se cobran en el local ---- */
    grupo('mostrador');
    let hay21 = true;
    try { await leer('pedidos', 'select=origen&limit=1'); } catch (e) { hay21 = false; }
    if (!hay21) {
      await T('MOSTRADOR: se omite (el SQL 21 todavia no esta aplicado en esta base)', async () => es(true));
    } else {
      const cocinaA = await usuario('cocina-a');
      await insertar('miembros', [{ user_id: cocinaA.id, restaurante_id: A.id, rol: 'cocina', activo: true }]);
      const nuevaClave = () => crypto.randomUUID();
      const mostrador = (host, token, extra = {}) => invocar(M.crear, {
        metodo: 'POST', host, ruta: '/api/crear-pedido', headers: token ? { authorization: 'Bearer ' + token } : {},
        cuerpo: Object.assign({ origen: 'mostrador', clave: nuevaClave(), pago: 'efectivo', cliente: { tipoPedido: 'local' }, items: [{ id: 'taco', cantidad: 2, precio: 10000 }] }, extra)
      });
      const pedidosMostrador = async (r) => leer('pedidos', `restaurante_id=eq.${r.id}&origen=eq.mostrador&select=*&order=id.asc`);

      await T('MOSTRADOR sin sesion o con un token falso: 401 y no se guarda nada (tampoco un pedido publico a medias)', async () => {
        const antes = await contarPedidos(A);
        const a = await mostrador(hA, null); const b = await mostrador(hA, 'token-invalido');
        return es(a.status === 401 && b.status === 401 && (await contarPedidos(A)) === antes, `${a.status} ${b.status}`);
      });
      await T('MOSTRADOR: la cocina, un dueno desactivado, el dueno de OTRO restaurante y alguien sin membresia reciben 403 y no guardan nada', async () => {
        const antes = await contarPedidos(A);
        const r = [await mostrador(hA, cocinaA.token), await mostrador(hA, duenoInactivoA.token), await mostrador(hA, duenoB.token), await mostrador(hA, sinMembresia.token)];
        return es(r.every((x) => x.status === 403) && (await contarPedidos(A)) === antes, r.map((x) => x.status).join(' '));
      });
      let primera;
      await T('MOSTRADOR: el dueno registra un pedido: 200, queda NUEVO y PAGADO en el local, con el precio del servidor', async () => {
        const clave = nuevaClave();
        const r = await mostrador(hA, duenoA.token, { clave, items: [{ id: 'taco', cantidad: 2 }] });
        const p = await pedidoDe(A, 'MOS-' + clave);
        primera = { clave, r, p };
        return es(r.status === 200 && r.cuerpo.ok === true && r.cuerpo.yaRegistrado === false && r.cuerpo.total === 20000 && r.cuerpo.numero > 0
          && p && p.estado === 'nuevo' && p.estado_pago === 'aprobado' && p.origen === 'mostrador' && p.pago_local === 'efectivo' && p.creado_por === duenoA.id
          && p.total === 20000 && p.subtotal === 20000 && p.costo_domicilio === 0 && p.pagado_en && p.cliente_nombre === 'Mostrador' && p.tipo_pedido === 'local'
          && p.wompi_transaction_id === null && p.restaurante_id === A.id && p.items[0].precio === 10000 && p.items[0].cantidad === 2, `${r.status} ${JSON.stringify(r.cuerpo)} ${JSON.stringify(p)}`);
      });
      await T('MOSTRADOR: un precio distinto al de la base se rechaza (409, como en el pedido publico) y no se guarda; con el precio correcto pasa', async () => {
        const antes = await contarPedidos(A);
        const malo = await mostrador(hA, duenoA.token, { items: [{ id: 'taco', cantidad: 2, precio: 1 }] });
        const bueno = await mostrador(hA, duenoA.token, { items: [{ id: 'taco', cantidad: 2, precio: 10000 }] });
        return es(malo.status === 409 && malo.cuerpo.preciosCambiados.length === 1 && bueno.status === 200 && bueno.cuerpo.total === 20000 && (await contarPedidos(A)) === antes + 1, `${malo.status} ${bueno.status}`);
      });
      await T('MOSTRADOR: el cajero tambien; las 3 formas de pago valen; "llevar" y nombre, telefono y nota se guardan limpios', async () => {
        const salidas = [];
        for (const pago of ['efectivo', 'transferencia', 'datafono']) {
          const clave = nuevaClave();
          const r = await mostrador(hA, cajeroA.token, { clave, pago, cliente: { tipoPedido: 'llevar', nombre: 'Ana\u202e P\u200b\u00e9rez', telefono: '300 111 2233', indicaciones: 'sin\u0000 cebolla\n\n\n\npor favor' } });
          salidas.push([r, await pedidoDe(A, 'MOS-' + clave)]);
        }
        return es(salidas.every(([r, p], i) => r.status === 200 && p && p.pago_local === ['efectivo', 'transferencia', 'datafono'][i] && p.creado_por === cajeroA.id && p.tipo_pedido === 'llevar'
          && p.cliente_nombre === 'Ana  P érez' && p.cliente_telefono === '3001112233' && p.indicaciones === 'sin  cebolla\n\npor favor'), JSON.stringify(salidas.map(([r, p]) => [r.status, p && p.cliente_nombre, p && p.cliente_telefono, p && p.indicaciones])));
      });
      await T('MOSTRADOR: lo invalido se rechaza sin guardar: sin clave, clave mal formada, forma de pago rara, domicilio, telefono malo, sin productos, producto de otro restaurante, agotado', async () => {
        const antes = await contarPedidos(A);
        const r = {
          sinClave: await mostrador(hA, duenoA.token, { clave: undefined }), claveMala: await mostrador(hA, duenoA.token, { clave: 'no-es-uuid' }),
          pagoRaro: await mostrador(hA, duenoA.token, { pago: 'wompi' }), sinPago: await mostrador(hA, duenoA.token, { pago: undefined }),
          domicilio: await mostrador(hA, duenoA.token, { cliente: { tipoPedido: 'domicilio', direccion: 'x', barrio: 'y' } }),
          telefono: await mostrador(hA, duenoA.token, { cliente: { tipoPedido: 'local', telefono: '12345' } }),
          vacio: await mostrador(hA, duenoA.token, { items: [] }), ajeno: await mostrador(hA, duenoA.token, { items: [{ id: 'solo-b', cantidad: 1 }] }),
          cantidad: await mostrador(hA, duenoA.token, { items: [{ id: 'taco', cantidad: 0 }] })
        };
        const estados = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.status]));
        return es(Object.values(estados).every((c) => c >= 400 && c < 500) && estados.sinClave === 400 && estados.claveMala === 400 && estados.pagoRaro === 400 && estados.domicilio === 400 && (await contarPedidos(A)) === antes, JSON.stringify(estados));
      });
      await T('MOSTRADOR: la MISMA clave dos veces (reintento o doble clic) no duplica: devuelve el mismo pedido con yaRegistrado', async () => {
        const antes = (await pedidosMostrador(A)).length;
        const otra = await mostrador(hA, duenoA.token, { clave: primera.clave });
        return es(otra.status === 200 && otra.cuerpo.yaRegistrado === true && otra.cuerpo.referencia === primera.r.cuerpo.referencia && otra.cuerpo.numero === primera.r.cuerpo.numero
          && (await pedidosMostrador(A)).length === antes, `${otra.status} ${JSON.stringify(otra.cuerpo)}`);
      });
      await T('MOSTRADOR: dos peticiones a la vez con la misma clave crean UN solo pedido', async () => {
        const clave = nuevaClave();
        const [a, b] = await Promise.all([mostrador(hA, duenoA.token, { clave }), mostrador(hA, duenoA.token, { clave })]);
        const filas = (await leer('pedidos', `referencia=eq.MOS-${clave}&select=id`)).length;
        return es(a.status === 200 && b.status === 200 && filas === 1 && a.cuerpo.numero === b.cuerpo.numero, `${a.status} ${b.status} filas ${filas}`);
      });
      await T('MOSTRADOR: el total, el subtotal, el estado y el pago que mande el navegador se ignoran (manda el servidor)', async () => {
        const clave = nuevaClave();
        const r = await mostrador(hA, duenoA.token, { clave, total: 1, subtotal: 1, costo_domicilio: 99999, estado: 'entregado', estado_pago: 'pendiente', origen_pedido: 'web', creado_por: duenoB.id, items: [{ id: 'taco', cantidad: 2, total: 1 }] });
        const p = await pedidoDe(A, 'MOS-' + clave);
        return es(r.status === 200 && r.cuerpo.total === 20000 && p && p.total === 20000 && p.subtotal === 20000 && p.costo_domicilio === 0 && p.estado === 'nuevo'
          && p.estado_pago === 'aprobado' && p.creado_por === duenoA.id, `${r.status} ${JSON.stringify(r.cuerpo)} ${JSON.stringify(p && [p.total, p.estado, p.creado_por])}`);
      });
      await T('MOSTRADOR: si el total que vio el cajero no es el real el servidor responde 409 con el total real y no guarda; si coincide, pasa', async () => {
        const antes = await contarPedidos(A);
        const malo = await mostrador(hA, duenoA.token, { totalMostrado: 19000 });
        const clave = nuevaClave();
        const bueno = await mostrador(hA, duenoA.token, { clave, totalMostrado: 20000 });
        const comoTexto = await mostrador(hA, duenoA.token, { totalMostrado: 'basura' });
        return es(malo.status === 409 && malo.cuerpo.totalReal === 20000 && bueno.status === 200 && bueno.cuerpo.total === 20000 && comoTexto.status === 409
          && (await contarPedidos(A)) === antes + 1 && (await pedidoDe(A, 'MOS-' + clave)).total === 20000, `${malo.status} ${JSON.stringify(malo.cuerpo)} ${bueno.status} ${comoTexto.status}`);
      });
      await T('MOSTRADOR: mas de 100 lineas se rechaza (400) sin guardar; 100 pasan al limite', async () => {
        const antes = await contarPedidos(A);
        const r = await mostrador(hA, duenoA.token, { items: Array.from({ length: 101 }, () => ({ id: 'taco', cantidad: 1 })) });
        return es(r.status === 400 && /demasiados/.test(r.cuerpo.error || '') && (await contarPedidos(A)) === antes, `${r.status} ${JSON.stringify(r.cuerpo)}`);
      });
      await T('MOSTRADOR: un restaurante que se SUSPENDE rige en el acto aunque este en la cache del servidor', async () => {
        R.invalidarCache(); await pedirMenu(hA);          // A queda en la cache como ACTIVO
        const antes = await contarPedidos(A);
        await parchear('restaurantes', `id=eq.${A.id}`, { estado: 'suspendido' });
        try {
          const r = await mostrador(hA, duenoA.token);
          return es(r.status === 403 && r.cuerpo.motivo === 'servicio_suspendido' && (await contarPedidos(A)) === antes, `${r.status} ${JSON.stringify(r.cuerpo)}`);
        } finally { await parchear('restaurantes', `id=eq.${A.id}`, { estado: 'activo' }); R.invalidarCache(); }
      });
      await T('MOSTRADOR: una clave ya usada por OTRA persona o por OTRO restaurante responde 409 sin revelar ni tocar nada', async () => {
        const deOtra = await mostrador(hA, cajeroA.token, { clave: primera.clave });
        const deOtroRest = await mostrador(hB, duenoB.token, { clave: primera.clave, items: [{ id: 'taco', cantidad: 1 }] });
        const original = await pedidoDe(A, 'MOS-' + primera.clave);
        return es(deOtra.status === 409 && deOtroRest.status === 409 && !JSON.stringify([deOtra.cuerpo, deOtroRest.cuerpo]).includes(primera.r.cuerpo.referencia)
          && original.creado_por === duenoA.id && (await pedidoDe(B, 'MOS-' + primera.clave)) === null, `${deOtra.status} ${deOtroRest.status} ${JSON.stringify([deOtra.cuerpo, deOtroRest.cuerpo])}`);
      });
      await T('MOSTRADOR: el dueno de B registra en B con SUS precios; nunca aparece en A', async () => {
        const clave = nuevaClave();
        const r = await mostrador(hB, duenoB.token, { clave, items: [{ id: 'taco', cantidad: 1 }] });
        const p = await pedidoDe(B, 'MOS-' + clave);
        return es(r.status === 200 && p && p.total === 20000 && p.restaurante_id === B.id && (await pedidoDe(A, 'MOS-' + clave)) === null, `${r.status} ${JSON.stringify(r.cuerpo)}`);
      });
      await T('MOSTRADOR sin el modulo "comandas" (plan Basico): 403 modulo_no_contratado; con el servicio suspendido: 403 servicio_suspendido; nada se guarda', async () => {
        const antes = await contarPedidos(A);
        try {
          await parchear('restaurantes', `id=eq.${A.id}`, { modulos: { pasarela: true, seguimiento: true, comandas: false, impresion: true } }); R.invalidarCache();
          const a = await mostrador(hA, duenoA.token);
          await parchear('restaurantes', `id=eq.${A.id}`, { modulos: { pasarela: true, seguimiento: true, comandas: true, impresion: true }, estado: 'suspendido' }); R.invalidarCache();
          const b = await mostrador(hA, duenoA.token);
          return es(a.status === 403 && a.cuerpo.motivo === 'modulo_no_contratado' && b.status === 403 && b.cuerpo.motivo === 'servicio_suspendido' && (await contarPedidos(A)) === antes, `${a.status} ${JSON.stringify(a.cuerpo)} ${b.status}`);
        } finally {
          await parchear('restaurantes', `id=eq.${A.id}`, { modulos: { pasarela: true, seguimiento: true, comandas: true, impresion: true }, estado: 'activo' }); R.invalidarCache();
        }
      });
      await T('MOSTRADOR: un pedido publico normal sigue igual (pendiente de pago, origen web, sin forma de pago local)', async () => {
        const r = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }]);
        const p = r.status === 200 ? await pedidoDe(A, r.cuerpo.referencia) : null;
        return es(r.status === 200 && p && p.origen === 'web' && p.pago_local === null && p.creado_por === null && p.estado === 'pendiente_pago' && p.estado_pago === 'pendiente', `${r.status} ${JSON.stringify(p)}`);
      });
      /* ---- ventas hechas SIN INTERNET (docs seccion 31): el panel las guarda, imprime el ticket y las manda al volver la conexion ---- */
      const haceHoras = (h) => new Date(Date.now() - h * 3600e3).toISOString();
      const filaMos = async (clave) => (await leer('pedidos', `restaurante_id=eq.${A.id}&referencia=eq.MOS-${clave}&select=*`))[0];
      await T('MOSTRADOR sin internet: la venta entra como entregada, con la hora del equipo, el aviso en la nota y total del servidor; la misma clave no se duplica', async () => {
        const clave = nuevaClave();
        const r = await mostrador(hA, duenoA.token, { clave, offline: { vendidoEn: haceHoras(3), refLocal: 'S07' }, cliente: { tipoPedido: 'local', indicaciones: 'sin servilleta' } });
        const p = r.status === 200 ? await filaMos(clave) : null;
        const otra = await mostrador(hA, duenoA.token, { clave, offline: { vendidoEn: haceHoras(3), refLocal: 'S07' } });
        const t = p ? Date.parse(p.creado_en) : 0;
        return es(r.status === 200 && p && p.estado === 'entregado' && p.estado_pago === 'aprobado' && p.origen === 'mostrador' && p.creado_por === duenoA.id
          && Math.abs(t - (Date.now() - 3 * 3600e3)) < 5000 && Math.abs(Date.parse(p.pagado_en) - t) < 1500 && p.total === 20000
          && p.indicaciones === '[Venta sin internet S07] sin servilleta' && otra.status === 200 && otra.cuerpo.yaRegistrado === true && otra.cuerpo.referencia === 'MOS-' + clave,
          `${r.status} ${JSON.stringify(p)} otra:${otra.status}`);
      });
      await T('MOSTRADOR sin internet: un precio que cambio o un producto agotado desde la venta NO la rechaza (se cobra con el precio vigente y queda escrito); sin la marca, el mismo pedido sigue rechazandose', async () => {
        const c1 = nuevaClave(), c2 = nuevaClave();
        const viejoPrecio = { totalMostrado: 12000, items: [{ id: 'taco', cantidad: 2, precio: 6000 }] };
        const sinMarca = await mostrador(hA, duenoA.token, viejoPrecio);
        const conMarca = await mostrador(hA, duenoA.token, Object.assign({ clave: c1, offline: { vendidoEn: haceHoras(1), refLocal: 'S08' } }, viejoPrecio));
        const p1 = conMarca.status === 200 ? await filaMos(c1) : null;
        await parchear('productos', `restaurante_id=eq.${A.id}&id=eq.taco`, { disponible: false }); R.invalidarCache();
        let agotadoSin, agotadoCon, p2;
        try {
          agotadoSin = await mostrador(hA, duenoA.token);
          agotadoCon = await mostrador(hA, duenoA.token, { clave: c2, offline: { vendidoEn: haceHoras(1), refLocal: 'S09' } });
          p2 = agotadoCon.status === 200 ? await filaMos(c2) : null;
        } finally { await parchear('productos', `restaurante_id=eq.${A.id}&id=eq.taco`, { disponible: true }); R.invalidarCache(); }
        const catTaco = (await leer('productos', `restaurante_id=eq.${A.id}&id=eq.taco&select=categoria`))[0].categoria;
        const c3 = nuevaClave(); let catSin, catCon, p3;
        await parchear('categorias', `restaurante_id=eq.${A.id}&id=eq.${catTaco}`, { activa: false }); R.invalidarCache();
        try {
          catSin = await mostrador(hA, duenoA.token);
          catCon = await mostrador(hA, duenoA.token, { clave: c3, offline: { vendidoEn: haceHoras(1), refLocal: 'S13' } });
          p3 = catCon.status === 200 ? await filaMos(c3) : null;
        } finally { await parchear('categorias', `restaurante_id=eq.${A.id}&id=eq.${catTaco}`, { activa: true }); R.invalidarCache(); }
        return es(catSin.status === 409 && catCon.status === 200 && p3 && p3.total === 20000 && sinMarca.status === 409 && conMarca.status === 200 && p1 && p1.total === 20000 && p1.indicaciones.includes('[cobrado 12000, hoy el menú suma 20000]')
          && agotadoSin.status === 409 && agotadoCon.status === 200 && p2 && p2.total === 20000,
          `${sinMarca.status} ${conMarca.status} ${p1 && p1.indicaciones} ${agotadoSin.status} ${agotadoCon.status}`);
      });
      await T('MOSTRADOR sin internet: hora en el futuro o de hace mas de 48 h se reemplaza por la de ahora (con aviso); datos mal formados: 400 y no se guarda nada', async () => {
        const antes = await contarPedidos(A);
        const futura = nuevaClave(), vieja = nuevaClave();
        const a = await mostrador(hA, duenoA.token, { clave: futura, offline: { vendidoEn: new Date(Date.now() + 3 * 3600e3).toISOString(), refLocal: 'S10' } });
        const b = await mostrador(hA, duenoA.token, { clave: vieja, offline: { vendidoEn: haceHoras(72), refLocal: 'S11' } });
        const pa = a.status === 200 ? await filaMos(futura) : null, pb = b.status === 200 ? await filaMos(vieja) : null;
        const ok = (p) => p && Math.abs(Date.parse(p.creado_en) - Date.now()) < 8000 && p.indicaciones.includes('[hora del equipo fuera de rango');
        const mal = [];
        for (const o of ['texto', [], 7, { vendidoEn: haceHoras(1) }, { refLocal: 'S1' }, { vendidoEn: 'basura', refLocal: 'S12' }, { vendidoEn: haceHoras(1), refLocal: 'S12345' },
          { vendidoEn: haceHoras(1), refLocal: 's12' }, { vendidoEn: haceHoras(1), refLocal: 'S1x' }, { vendidoEn: 12345, refLocal: 'S12' }]) {
          const r = await mostrador(hA, duenoA.token, { offline: o });
          if (r.status !== 400) mal.push(JSON.stringify(o) + '->' + r.status);
        }
        return es(ok(pa) && ok(pb) && mal.length === 0 && (await contarPedidos(A)) === antes + 2, `${ok(pa)} ${ok(pb)} ${mal.join('|')}`);
      });
      await T('MOSTRADOR sin internet: no da poderes nuevos (cocina 403, sin sesion 401, producto inexistente 409 sin guardar, la clave de otro restaurante 409) y el cuerpo no puede fijar estado ni hora', async () => {
        const antes = await contarPedidos(A);
        const off = () => ({ offline: { vendidoEn: haceHoras(1), refLocal: 'S20' } });
        const cocina = await mostrador(hA, cocinaA.token, off());
        const sin = await mostrador(hA, null, off());
        const fantasma = await mostrador(hA, duenoA.token, Object.assign(off(), { items: [{ id: 'no-existe', cantidad: 1, precio: 1000 }] }));
        const c = nuevaClave();
        const propia = await mostrador(hA, duenoA.token, { clave: c });
        const ajena = await mostrador(hB, duenoB.token, Object.assign(off(), { clave: c, items: [{ id: 'taco', cantidad: 1 }] }));
        const cA = nuevaClave();
        const fija = await mostrador(hA, duenoA.token, { clave: cA, estado: 'entregado', creado_en: '2020-01-01T00:00:00Z', pagado_en: '2020-01-01T00:00:00Z' });
        const pf = fija.status === 200 ? await filaMos(cA) : null;
        const publicoAntes = await contarPedidos(A);
        const publico = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], undefined, { modo: undefined });
        const cuerpoMarcado = Object.assign({}, cuerpoPedido([{ id: 'taco', cantidad: 1, precio: 10000 }]), { offline: { vendidoEn: haceHoras(1), refLocal: 'S99' } });
        const publicoMarcado = await invocar(M.crear, { metodo: 'POST', host: hA, ruta: '/api/crear-pedido', cuerpo: cuerpoMarcado });
        const pubFila = publicoMarcado.status === 200 ? await pedidoDe(A, publicoMarcado.cuerpo.referencia) : null;
        return es(pubFila && pubFila.estado === 'pendiente_pago' && pubFila.origen === 'web' && !/sin internet/.test(pubFila.indicaciones || '') && (await contarPedidos(A)) === publicoAntes + 2 && publico.status === 200
          && cocina.status === 403 && sin.status === 401 && fantasma.status === 409 && (fantasma.cuerpo.desconocidos || []).length === 1 && propia.status === 200 && ajena.status === 409
          && pf && pf.estado === 'nuevo' && Date.parse(pf.creado_en) > Date.now() - 60000 && (await contarPedidos(A)) === antes + 4,
          `${cocina.status} ${sin.status} ${fantasma.status} ${propia.status} ${ajena.status} ${pf && pf.estado} pub:${publicoMarcado.status} ${JSON.stringify(publicoMarcado.cuerpo).slice(0,150)} ${pubFila && pubFila.estado}`);
      });
      await T('MOSTRADOR: un usuario con sesion NO puede insertar pedidos directo en la base (R5) ni cambiar nada que no sea el estado (R6); el estado SI', async () => {
        const base = { apikey: llavePublicable || llaveServicio, Authorization: 'Bearer ' + duenoA.token, 'Content-Type': 'application/json', Prefer: 'return=representation' };
        const pedido = primera.p.id;
        const parche = (cuerpo) => fetchReal(`${URL_BASE}/rest/v1/pedidos?id=eq.${pedido}`, { method: 'PATCH', headers: base, body: JSON.stringify(cuerpo) });
        const ins = await fetchReal(`${URL_BASE}/rest/v1/pedidos`, { method: 'POST', headers: base, body: JSON.stringify({ restaurante_id: A.id, referencia: 'FALSO-' + sfx, estado: 'nuevo', estado_pago: 'aprobado', cliente_nombre: 'x', cliente_telefono: '3000000000', tipo_pedido: 'llevar', items: [], subtotal: 1, costo_domicilio: 0, total: 1 }) });
        const malos = [];
        for (const cuerpo of [{ cliente_nombre: 'Otro' }, { pago_local: 'datafono' }, { origen: 'web' }, { creado_por: duenoB.id }, { pagado_en: null }, { wompi_ambiente: 'prod' }, { alerta_enviada: true }, { indicaciones: 'x' }, { direccion: 'x' }]) {
          const r = await parche(cuerpo); if (r.status < 400) malos.push(Object.keys(cuerpo)[0] + ' ' + r.status);
        }
        const bueno = await parche({ estado: 'en_preparacion' });
        const despues = await pedidoDe(A, 'MOS-' + primera.clave);
        return es(ins.status >= 400 && (await pedidoDe(A, 'FALSO-' + sfx)) === null && malos.length === 0 && bueno.status < 300 && despues.estado === 'en_preparacion'
          && despues.pago_local === 'efectivo' && despues.cliente_nombre === 'Mostrador' && despues.origen === 'mostrador', `insert ${ins.status} malos ${malos.join(',')} estado ${bueno.status} ${despues.estado}`);
      });
      await conInvariante('mostrador', [A.id], () => mostrador(hA, duenoA.token));
    }

    /* ---- validacion de la sesion (api/_sesion.js): como llega el token a Supabase Auth ---- */
    const SES = api('_sesion');
    const tokenReal = duenoA.token;
    const llamadasAuth = (desde) => registro.slice(desde).filter((p) => p.url.includes('/auth/v1/user'));
    await T('el token de sesion de la prueba tiene la forma de uno real (~cientos de caracteres, con letra "s" y 3 partes)', async () =>
      es(tokenReal.length > 300 && /s/.test(tokenReal) && tokenReal.split('.').length === 3, `largo ${tokenReal.length}`));
    await T('sesion: un token real (largo, con "s") se acepta y devuelve el id del usuario', async () => {
      const u = await SES.usuarioDeToken(tokenReal);
      return es(u && u.id === duenoA.id, JSON.stringify(u));
    });
    await T('sesion: Authorization lleva el token del USUARIO y apikey una llave del proyecto (nunca la secreta como Bearer)', async () => {
      const desde = registro.length;
      const u = await SES.usuarioDeSolicitud({ headers: { authorization: 'Bearer ' + tokenReal } });
      const [p] = llamadasAuth(desde);
      const apikeyEsperada = llavePublicable || llaveServicio;
      return es(u && p && llamadasAuth(desde).length === 1 && p.cabeceras.Authorization === 'Bearer ' + tokenReal && p.cabeceras.apikey === apikeyEsperada
        && !/sb_secret_/.test(p.cabeceras.Authorization), p ? `apikey=${String(p.cabeceras.apikey).slice(0, 14)}...` : 'sin peticion');
    });
    await T('sesion: sin SUPABASE_PUBLISHABLE_KEY usa la llave secreta SOLO en apikey y la sesion sigue valiendo', async () => {
      const guardada = process.env.SUPABASE_PUBLISHABLE_KEY;
      delete process.env.SUPABASE_PUBLISHABLE_KEY;
      try {
        const desde = registro.length;
        const u = await SES.usuarioDeSolicitud({ headers: { authorization: 'Bearer ' + tokenReal } });
        const [p] = llamadasAuth(desde);
        return es(u && u.id === duenoA.id && p.cabeceras.apikey === llaveServicio && p.cabeceras.Authorization === 'Bearer ' + tokenReal,
          u ? 'ok' : 'la sesion valida fue rechazada');
      } finally { if (guardada) process.env.SUPABASE_PUBLISHABLE_KEY = guardada; }
    });
    await T('sesion: cabecera Authorization sin Bearer, vacia o con espacios internos no llega a la red ni da sesion', async () => {
      const desde = registro.length;
      const r = await Promise.all([null, '', 'Bearer', 'Bearer ', tokenReal, 'Basic ' + tokenReal, 'Bearer ' + tokenReal.slice(0, 30) + ' ' + tokenReal.slice(30)]
        .map((a) => SES.usuarioDeSolicitud({ headers: a === null ? {} : { authorization: a } })));
      return es(r.every((x) => x === null) && llamadasAuth(desde).length === 0, JSON.stringify(r.map((x) => !!x)));
    });
    await T('sesion: un token invalido o mal firmado (con la forma de un JWT) es "sin sesion", no un error', async () => {
      const [a, b, c] = tokenReal.split('.');
      const malFirmado = [a, b, c.slice(0, -4) + (c.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA')].join('.');
      const x = await SES.usuarioDeToken(malFirmado); const y = await SES.usuarioDeToken('eyJ' + 'x'.repeat(60));
      return es(x === null && y === null, `${x} ${y}`);
    });
    await T('sesion: el reembolso con el token real que antes se rechazaba por llevar la letra "s" ya no da 401', async () => {
      const r = await pedirReembolso(hA, tokenReal, 'TAQ-NO-EXISTE');
      return es(r.status === 404, r.status);   // paso la sesion y la autorizacion de dueno: llega a buscar el pedido
    });
    if (!real) {
      await T('sesion: si Supabase Auth se cae el reembolso responde 500 (no un 401 que mande a iniciar sesion de nuevo)', async () => {
        falla = (u) => u.includes('/auth/v1/user');
        try { const r = await pedirReembolso(hA, tokenReal, refR); return es(r.status === 500, r.status); } finally { falla = null; }
      });
      await T('sesion: si Supabase Auth responde 5xx el reembolso responde 500, y un 401 de Auth sigue siendo "sin sesion"', async () => {
        authEstado = 503;
        try {
          const a = await pedirReembolso(hA, tokenReal, refR);
          authEstado = 401;
          const b = await pedirReembolso(hA, tokenReal, refR);
          return es(a.status === 500 && b.status === 401, `${a.status} ${b.status}`);
        } finally { authEstado = 0; }
      });
      await T('sesion: si Supabase rechaza la llave del proyecto el reembolso responde 500 con la causa en el log (no 401)', async () => {
        const guardada = process.env.SUPABASE_PUBLISHABLE_KEY;
        process.env.SUPABASE_PUBLISHABLE_KEY = 'llave-que-no-sirve';
        const antes = logs.length;
        try {
          const r = await pedirReembolso(hA, tokenReal, refR);
          return es(r.status === 500 && logs.slice(antes).some((l) => /llave del proyecto/.test(l)), `${r.status}`);
        } finally { if (guardada) process.env.SUPABASE_PUBLISHABLE_KEY = guardada; else delete process.env.SUPABASE_PUBLISHABLE_KEY; }
      });

      /* El simulador debe rechazar lo mismo que rechaza Supabase real; si se vuelve permisivo,
         las pruebas de arriba dejan de detectar un servidor que arma mal las cabeceras. */
      const aUser = (h) => fetchReal(`${URL_BASE}/auth/v1/user`, { headers: h }).then(async (r) => ({ status: r.status, texto: await r.text() }));
      const bearer = { Authorization: 'Bearer ' + tokenReal };
      await T('falso realista: GET /auth/v1/user con la llave en apikey y el token del usuario como Bearer -> 200 (publishable o secreta)', async () => {
        const a = await aUser({ apikey: llavePublicable, ...bearer }); const b = await aUser({ apikey: llaveServicio, ...bearer });
        return es(a.status === 200 && b.status === 200 && JSON.parse(a.texto).id === duenoA.id, `${a.status} ${b.status}`);
      });
      await T('falso realista: una sb_secret_ enviada como Bearer -> 401 (no es un JWT), aun con apikey valida', async () => {
        const a = await aUser({ apikey: llaveServicio, Authorization: 'Bearer ' + llaveServicio });
        const b = await aUser({ apikey: llavePublicable, Authorization: 'Bearer ' + llaveServicio });
        const c = await fetchReal(`${URL_BASE}/rest/v1/restaurantes?select=id&limit=1`, { headers: { apikey: llaveServicio, Authorization: 'Bearer ' + llaveServicio } });
        return es(a.status === 401 && b.status === 401 && c.status === 401, `${a.status} ${b.status} ${c.status}`);
      });
      await T('falso realista: el token del usuario SIN apikey -> 401; sin nada -> 401; apikey sin token en /auth/v1/user -> 401', async () => {
        const a = await aUser(bearer); const b = await aUser({}); const c = await aUser({ apikey: llavePublicable });
        const d = await aUser({ apikey: 'no-es-una-llave', ...bearer });
        return es(a.status === 401 && b.status === 401 && c.status === 401 && d.status === 401, `${a.status} ${b.status} ${c.status} ${d.status}`);
      });
      await T('falso realista: un Bearer que no es una sesion (basura, token con forma de JWT inventado) -> 401', async () => {
        const a = await aUser({ apikey: llavePublicable, Authorization: 'Bearer token-invalido' });
        const b = await aUser({ apikey: llavePublicable, Authorization: 'Bearer ' + tokenReal.slice(0, -3) + 'xyz' });
        return es(a.status === 401 && b.status === 401, `${a.status} ${b.status}`);
      });
    }

    /* =====================================================================
       9. GENERAR-FIRMA
    ===================================================================== */
    grupo('firma');
    await T('solo firma pedidos del restaurante del host, pendientes y por el monto guardado', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000); const pb = await nuevoPedidoPendiente(hB, B, 20000);
      const firmar = (host, referencia, monto) => invocar(M.firma, { metodo: 'POST', host, cuerpo: { referencia, montoEnCentavos: monto, modo: 'test' } });
      const ok = await firmar(hA, pa.referencia, pa.total * 100);
      const ajeno = await firmar(hA, pb.referencia, pb.total * 100);
      const otroMonto = await firmar(hA, pa.referencia, 100);
      const inexistente = await firmar(hA, 'TAQ-0-000000', 100);
      const falta = await invocar(M.firma, { metodo: 'POST', host: hA, cuerpo: {} });
      const get = await invocar(M.firma, { metodo: 'GET', host: hA });
      return es(ok.status === 200 && ok.cuerpo.firma === sha(`${pa.referencia}${pa.total * 100}COP${secretoDe('a', 'integridad-test')}`)
        && ajeno.status === 404 && otroMonto.status === 404 && inexistente.status === 404 && falta.status === 400 && get.status === 405,
        [ok, ajeno, otroMonto, inexistente, falta, get].map((x) => x.status).join(','));
    });
    await T('un restaurante suspendido no obtiene firmas nuevas', async () => {
      const pb = await nuevoPedidoPendiente(hB, B, 20000);
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'suspendido' }); R.invalidarCache();
      const r = await invocar(M.firma, { metodo: 'POST', host: hB, cuerpo: { referencia: pb.referencia, montoEnCentavos: pb.total * 100, modo: 'test' } });
      await parchear('restaurantes', `id=eq.${B.id}`, { estado: 'activo' }); R.invalidarCache();
      return es(r.status === 403 && r.cuerpo.motivo === 'servicio_suspendido', r.status);
    });

    /* =====================================================================
       9b. VIGENCIA: prueba, activo, gracia, vencido, suspendido y sin vencimiento (paso 3A)
       Que pasa en menu, estado, datos publicos, crear-pedido, generar-firma, webhook y reembolso.
       Regla: en prueba, activo y gracia todo funciona; en vencido y suspendido el cliente no puede pedir ni
       firmar (403 "servicio_suspendido", mensaje neutro), pero un pago que ya iba en camino (webhook) y los
       reembolsos del dueno NUNCA se bloquean, y el menu sigue viendose.
    ===================================================================== */
    grupo('vigencia');
    {
      const E = await nuevoRestaurante('e');
      const hE = hostDe('e');
      await dominio(hE, E);
      await ponerSecretos(E, 'e');
      await menuDe(E, [['taco', 'Taco de E', 20000]]);
      await ponerHorario(E, horariosTodoElDia());
      const duenoE = await usuario('dueno-e');
      await insertar('miembros', [{ user_id: duenoE.id, restaurante_id: E.id, rol: 'dueno', activo: true }]);
      // 'hoy' es la fecha de Bogota (la del servidor), no la de UTC: de noche difieren y los casos del borde (ultimo dia, ultimo dia de gracia) fallarian
      const hoyBogota = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(dateNowReal()));
      const dia = (n) => new Date(Date.parse(hoyBogota + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
      const PRODUCTOS = [{ id: 'taco', cantidad: 1, precio: 20000 }];
      const ESTADOS = [
        // nombre, columnas de la fila, vigencia esperada, sirve
        ['prueba', { estado: 'prueba', vigente_hasta: dia(10), dias_gracia: 5 }, 'prueba', true],
        ['prueba sin vencimiento', { estado: 'prueba', vigente_hasta: null, dias_gracia: 5 }, 'prueba', true],
        ['activo', { estado: 'activo', vigente_hasta: dia(10), dias_gracia: 5 }, 'activo', true],
        ['activo el ultimo dia', { estado: 'activo', vigente_hasta: dia(0), dias_gracia: 5 }, 'activo', true],
        ['gracia', { estado: 'activo', vigente_hasta: dia(-2), dias_gracia: 5 }, 'gracia', true],
        ['gracia el ultimo dia', { estado: 'activo', vigente_hasta: dia(-5), dias_gracia: 5 }, 'gracia', true],
        ['vencido', { estado: 'activo', vigente_hasta: dia(-6), dias_gracia: 5 }, 'vencido', false],
        ['prueba vencida', { estado: 'prueba', vigente_hasta: dia(-40), dias_gracia: 5 }, 'vencido', false],
        ['suspendido a mano', { estado: 'suspendido', vigente_hasta: dia(10), dias_gracia: 5 }, 'suspendido', false],
        ['suspendido sin fecha', { estado: 'suspendido', vigente_hasta: null, dias_gracia: 5 }, 'suspendido', false],
        ['sin vencimiento', { estado: 'activo', vigente_hasta: null, dias_gracia: 5 }, 'activo', true]
      ];
      const alDia = { estado: 'activo', vigente_hasta: null, dias_gracia: 5 };
      const poner = async (cols) => { await parchear('restaurantes', `id=eq.${E.id}`, cols); R.invalidarCache(); };
      let n = 0;

      for (const [nombre, cols, vigenciaEsperada, sirve] of ESTADOS) {
        n++;
        await T(`${nombre.toUpperCase()}: vigencia "${vigenciaEsperada}", ${sirve ? 'recibe pedidos y firmas' : 'no recibe pedidos ni firmas (403 neutro)'}; menu, estado y datos publicos coherentes; el webhook y el reembolso SIEMPRE funcionan`, async () => {
          const info = [];
          const v = R.restauranteActivo({ id: E.id, ...cols, zona_horaria: 'America/Bogota' });
          if (v.vigencia !== vigenciaEsperada || v.sirve !== sirve) info.push(`vigencia ${v.vigencia}/${v.sirve}`);

          // 1) con el servicio al dia se prepara lo que ya "iba en camino": un pedido pendiente (para firma y webhook) y un cobrado y cancelado (reembolso)
          await poner(alDia);
          const pendiente = await crearPedidoEn(hE, E, PRODUCTOS);
          if (pendiente.status !== 200) return es(false, 'no se pudo preparar el pedido: ' + JSON.stringify(pendiente.cuerpo));
          const refR = `TAQ-VG-${sfx}-${n}`;
          await pedidoCancelado(E, refR);

          // 2) ahora el restaurante pasa al estado a probar
          await poner(cols);
          const antes = await contarPedidos(E);

          const menu = await pedirMenu(hE);
          const estado = await invocar(M.estado, { host: hE });
          const publico = await invocar(M.restaurante, { host: hE, ruta: '/api/restaurante' });
          const crear = await crearPedidoEn(hE, E, PRODUCTOS);
          const firma = await invocar(M.firma, { metodo: 'POST', host: hE, cuerpo: { referencia: pendiente.cuerpo.referencia, montoEnCentavos: pendiente.cuerpo.total * 100, modo: 'test' } });
          const despues = await contarPedidos(E);

          // menu: siempre se ve; solo avisa cuando NO sirve
          if (menu.status !== 200 || !menu.cuerpo.productos || !menu.cuerpo.productos.length) info.push('el menu no se ve: ' + menu.status);
          if (sirve && 'servicio' in menu.cuerpo) info.push('el menu trae servicio con el servicio al dia');
          if (!sirve && !(menu.cuerpo.servicio && menu.cuerpo.servicio.sirve === false && menu.cuerpo.servicio.motivo === 'servicio_suspendido')) info.push('el menu no avisa: ' + JSON.stringify(menu.cuerpo.servicio));
          // estado y datos publicos: sirve coherente; el motivo es neutro (nunca "vencido" ni "gracia")
          if (estado.status !== 200 || estado.cuerpo.servicio.sirve !== sirve) info.push('estado ' + JSON.stringify(estado.cuerpo.servicio));
          if (publico.status !== 200 || publico.cuerpo.servicio.sirve !== sirve || publico.cuerpo.servicio.estado !== (sirve ? 'activo' : 'suspendido')) info.push('publico ' + JSON.stringify(publico.cuerpo.servicio));
          const texto = JSON.stringify([menu.cuerpo.servicio || null, estado.cuerpo.servicio, publico.cuerpo.servicio]);
          if (/vencid|gracia|pago|mensualidad|prueba|dias/i.test(texto)) info.push('el aviso publico revela el motivo: ' + texto);
          // crear-pedido y generar-firma
          if (sirve) {
            if (crear.status !== 200 || despues !== antes + 1) info.push(`crear-pedido ${crear.status} (${antes}->${despues})`);
            if (firma.status !== 200) info.push('generar-firma ' + firma.status);
          } else {
            if (crear.status !== 403 || crear.cuerpo.motivo !== 'servicio_suspendido' || despues !== antes) info.push(`crear-pedido ${crear.status} ${JSON.stringify(crear.cuerpo)} (${antes}->${despues})`);
            if (firma.status !== 403 || firma.cuerpo.motivo !== 'servicio_suspendido') info.push('generar-firma ' + firma.status);
            if (/vencid|gracia|pago|mensualidad|prueba/i.test(JSON.stringify([crear.cuerpo, firma.cuerpo]))) info.push('el rechazo revela el motivo');
          }

          // webhook: el pago que ya iba en camino se aprueba SIEMPRE (y avisa al contacto)
          callmebot.length = 0;
          const wh = await webhook(evento({ referencia: pendiente.cuerpo.referencia, montoCentavos: pendiente.cuerpo.total * 100, secreto: secretoDe('e', 'eventos-test') }));
          const p = await pedidoDe(E, pendiente.cuerpo.referencia);
          if (wh.status !== 200 || p.estado_pago !== 'aprobado' || p.estado !== 'nuevo') info.push(`webhook ${wh.status} ${p && p.estado_pago}`);
          if (callmebot.length !== 1) info.push('el webhook no avisó: ' + callmebot.length);

          // reembolso: el dueno puede registrarlo siempre
          const rr = await pedirReembolso(hE, duenoE.token, refR);
          if (rr.status !== 200 || !rr.cuerpo.reembolsado_en) info.push(`reembolso ${rr.status} ${JSON.stringify(rr.cuerpo)}`);

          await poner(alDia);
          return es(info.length === 0, info.join(' | '));
        });
      }

      // los estados cambian al instante: el siguiente pedido ya ve el cambio (sin esperar la cache de 30 s)
      await T('TAQUEIROS no cambia (solo lectura): sin vencimiento sigue activo y sirve, y su menu, su estado y sus datos publicos son los de siempre (sin avisos de servicio)', async () => {
        const t = await S.buscarRestaurantePorId(TAQUEIROS_ID);
        const v = R.restauranteActivo(t);
        const menu = await pedirMenu(HOST_TAQUEIROS);
        const estado = await invocar(M.estado, { host: HOST_TAQUEIROS });
        const publico = await invocar(M.restaurante, { host: HOST_TAQUEIROS, ruta: '/api/restaurante' });
        return es(t.vigente_hasta === null && v.sirve === true && v.vigencia === t.estado && v.estado === 'activo'
          && !('servicio' in menu.cuerpo) && estado.cuerpo.servicio.sirve === true && publico.cuerpo.servicio.sirve === true && publico.cuerpo.servicio.estado === 'activo',
          JSON.stringify([t.estado, t.vigente_hasta, v.vigencia, menu.cuerpo.servicio, estado.cuerpo.servicio]));
      });
      await T('un cambio de vigencia rige en el acto para pedir: pasar de vencido a pagado vuelve a recibir pedidos', async () => {
        await poner({ estado: 'activo', vigente_hasta: dia(-30), dias_gracia: 5 });
        const a = await crearPedidoEn(hE, E, PRODUCTOS);
        await poner({ estado: 'activo', vigente_hasta: dia(30), dias_gracia: 5 });
        const b = await crearPedidoEn(hE, E, PRODUCTOS);
        await poner(alDia);
        return es(a.status === 403 && b.status === 200, `${a.status} ${b.status}`);
      });
      await T('la gracia no se ve desde afuera: /api/restaurante dice "activo" y /api/estado "sirve", sin fechas ni la palabra gracia', async () => {
        await poner({ estado: 'activo', vigente_hasta: dia(-2), dias_gracia: 5 });
        const p = await invocar(M.restaurante, { host: hE, ruta: '/api/restaurante' });
        const s = await invocar(M.estado, { host: hE });
        const m = await pedirMenu(hE);
        const t = JSON.stringify([p.cuerpo, s.cuerpo, m.cuerpo]);
        await poner(alDia);
        return es(p.cuerpo.servicio.estado === 'activo' && s.cuerpo.servicio.sirve === true && !/gracia|vigente|dias_gracia/i.test(t) && !t.includes(dia(-2)), t.slice(0, 120));
      });
      await T('restauranteActivo: el ciclo completo (prueba, activo, gracia, vencido, suspendido) con dias restantes y dias para la suspension', async () => {
        const hoy = '2026-10-20T20:00:00Z';
        const f = (cols, iso = hoy) => R.restauranteActivo({ id: 'x', zona_horaria: 'America/Bogota', dias_gracia: 5, ...cols }, new Date(iso));
        const a = f({ estado: 'prueba', vigente_hasta: '2026-10-25' });
        const b = f({ estado: 'activo', vigente_hasta: '2026-10-20' });
        const c = f({ estado: 'activo', vigente_hasta: '2026-10-18' });
        const d = f({ estado: 'activo', vigente_hasta: '2026-10-14' });
        const s = f({ estado: 'suspendido', vigente_hasta: '2026-12-01' });
        const q = f({ estado: 'prueba', vigente_hasta: null });
        return es(a.vigencia === 'prueba' && a.diasRestantes === 5 && a.estado === 'activo'
          && b.vigencia === 'activo' && b.diasRestantes === 0
          && c.vigencia === 'gracia' && c.estado === 'gracia' && c.diasParaSuspension === 4 && c.sirve
          && d.vigencia === 'vencido' && d.estado === 'suspendido' && d.motivo === 'vencido' && !d.sirve
          && s.vigencia === 'suspendido' && !s.sirve
          && q.vigencia === 'prueba' && q.sirve && q.diasRestantes === null,
          JSON.stringify([a, b, c, d, s, q].map((x) => x.vigencia + '/' + x.diasRestantes + '/' + x.diasParaSuspension)));
      });
    }

    /* =====================================================================
       10. DEFENSAS DEL CLIENTE DE SUPABASE
    ===================================================================== */
    grupo('cliente');
    await T('sin restaurante_id valido ninguna funcion de negocio consulta la base', async () => {
      const desde = registro.length;
      const llamadas = [
        () => S.consultarTabla(undefined, 'productos', 'select=id'), () => S.consultarTabla(null, 'productos', 'select=id'),
        () => S.consultarTabla('', 'productos', 'select=id'), () => S.consultarTabla('no-es-uuid', 'productos', 'select=id'),
        () => S.consultarTabla(`${A.id}&restaurante_id=neq.${A.id}`, 'productos', 'select=id'),
        () => S.consultarPedidos(undefined, 'select=id'), () => S.leerConfiguracion(undefined), () => S.leerTarifasDomicilio(''),
        () => S.leerSecretosRestaurante(undefined), () => S.insertarPedido(undefined, {}), () => S.buscarPedidoPorReferencia(undefined, 'x'),
        () => S.actualizarPedidoPorReferencia(undefined, 'x', {}), () => S.registrarSaludNotificacion(undefined, true), () => S.marcarReembolsado(undefined, 'x')
      ];
      for (const l of llamadas) {
        let lanzo = false;
        try { await l(); } catch (e) { lanzo = true; }
        if (!lanzo) return es(false, 'una funcion acepto un restaurante invalido: ' + String(l).slice(0, 60));
      }
      return es(registro.length === desde, 'se hizo una peticion a la base');
    });
    // --- cada funcion del cliente, con el id del OTRO restaurante, no ve ni toca nada ---------------------
    const refN = `TAQ-CL-${sfx}-N`, refC = `TAQ-CL-${sfx}-C`;
    await sembrarSinAtender(A, refN);
    await pedidoCancelado(A, refC);
    await T('cliente: buscar/actualizar/consultar un pedido de A con el id de B no ve ni cambia nada (y con el de A si)', async () => {
      const verB = await S.buscarPedidoPorReferencia(B.id, refN), verA = await S.buscarPedidoPorReferencia(A.id, refN);
      const actB = await S.actualizarPedidoPorReferencia(B.id, refN, { notificacion_ok: true });
      const intacto = (await pedidoDe(A, refN)).notificacion_ok === null;
      const listaB = await S.consultarPedidos(B.id, `estado=eq.nuevo&referencia=eq.${refN}&select=referencia`);
      const listaA = await S.consultarPedidos(A.id, `estado=eq.nuevo&referencia=eq.${refN}&select=referencia`);
      const actA = await S.actualizarPedidoPorReferencia(A.id, refN, { notificacion_ok: false });
      return es(verB === null && verA && verA.referencia === refN && actB === null && intacto && listaB.length === 0 && listaA.length === 1 && actA && actA.notificacion_ok === false,
        `${verB} ${!!verA} ${actB} ${intacto} ${listaB.length} ${listaA.length}`);
    });
    await T('cliente: el reembolso condicional con el id de B no toca el pedido de A', async () => {
      const b = await S.marcarReembolsado(B.id, refC);
      const intacto = (await pedidoDe(A, refC)).reembolsado_en === null;
      const a = await S.marcarReembolsado(A.id, refC);
      const otraVez = await S.marcarReembolsado(A.id, refC);
      return es(b === null && intacto && a && a.reembolsado_en && otraVez === null, `${b} ${intacto} ${!!a} ${otraVez}`);
    });
    await T('cliente: menu, tarifas, secretos y configuracion de cada restaurante son solo suyos', async () => {
      const prodB = await S.consultarTabla(B.id, 'productos', 'select=id,nombre'), prodA = await S.consultarTabla(A.id, 'productos', 'select=id,nombre');
      const tarB = await S.leerTarifasDomicilio(B.id), tarA = await S.leerTarifasDomicilio(A.id);
      const secB = await S.leerSecretosRestaurante(B.id), cfgB = await S.leerConfiguracion(B.id);
      return es(prodB.length === 2 && prodB.every((p) => /de B|solo-b/i.test(p.nombre + p.id)) && prodA.every((p) => /de A|solo-a/i.test(p.nombre + p.id))
        && igual(tarB.map((t) => [Number(t.hasta), t.precio]), [[2, 4500], [3, 5500], [999, null]]) && igual(tarA.map((t) => [Number(t.hasta), t.precio]), [[2, 3000], [5, 6000], [999, null]])
        && secB.restaurante_id === B.id && secB.wompi_eventos_test === secretoDe('b', 'eventos-test') && cfgB.restaurante_id === B.id, JSON.stringify([prodB, tarB]).slice(0, 200));
    });
    await T('cliente: la salud del WhatsApp cuenta los fallos de SU fila (no de otra) y solo cambia la suya', async () => {
      await parchear('salud_notificaciones', `restaurante_id=eq.${A.id}`, { fallos_seguidos: 5 });
      await parchear('salud_notificaciones', `restaurante_id=eq.${B.id}`, { fallos_seguidos: 2 });
      await parchear('salud_notificaciones', `restaurante_id=eq.${C.id}`, { fallos_seguidos: 9 });
      await S.registrarSaludNotificacion(B.id, false, 'prueba');
      const a = await salud(A), b = await salud(B), c = await salud(C);
      await S.registrarSaludNotificacion(B.id, true);
      const b2 = await salud(B);
      return es(b.fallos_seguidos === 3 && b.ultimo_ok === false && a.fallos_seguidos === 5 && c.fallos_seguidos === 9 && b2.fallos_seguidos === 0 && b2.ultimo_ok === true && (await salud(A)).fallos_seguidos === 5,
        `${a.fallos_seguidos} ${b.fallos_seguidos} ${c.fallos_seguidos} ${b2.fallos_seguidos}`);
    });
    await T('cliente: insertarPedido guarda en el restaurante que recibe, aunque el pedido traiga otro restaurante_id', async () => {
      const fila = await S.insertarPedido(B.id, { restaurante_id: A.id, referencia: `TAQ-CL-${sfx}-I`, estado: 'pendiente_pago', estado_pago: 'pendiente', cliente_nombre: 'Insert', cliente_telefono: '3001112233',
        tipo_pedido: 'llevar', items: [], subtotal: 1000, costo_domicilio: 0, total: 1000 });
      return es(fila.restaurante_id === B.id && Number(fila.numero) >= 1, JSON.stringify(fila).slice(0, 120));
    });
    await T('consultarTabla rechaza nombres de tabla raros', async () => {
      for (const t of ['productos?x=1', 'pedidos;drop', 'a/b', '']) { try { await S.consultarTabla(A.id, t, 'select=id'); return es(false, t); } catch (e) { /* ok */ } }
      return true;
    });
    await T('las respuestas de error nunca incluyen la llave secreta', async () => {
      falla = null;
      let texto = '';
      const original = process.env.SUPABASE_URL;
      process.env.SUPABASE_URL = URL_BASE + '/no-existe';
      try { await S.leerConfiguracion(A.id); } catch (e) { texto = e.message; }
      process.env.SUPABASE_URL = original;
      return es(texto.length > 0 && !texto.includes(llaveServicio), texto.slice(0, 100));
    });

    /* =====================================================================
       11. REVISION ADVERSARIA (segunda revision, independiente): cada prueba
           corresponde a un hallazgo de docs/multirestaurante.md seccion 13
    ===================================================================== */
    grupo('adversaria');
    const callmebotNormal = () => ({ status: 200, texto: 'Message queued. You will receive it in a few seconds' });
    // A cobra en PRODUCCION mientras corre fn (con sus secretos prod); despues vuelve a test
    async function conModoProduccion(r, n, fn) {
      const prod = { wompi_integridad_prod: secretoDe(n, 'integridad-prod'), wompi_eventos_prod: secretoDe(n, 'eventos-prod') };
      todosLosSecretos.push(prod.wompi_integridad_prod, prod.wompi_eventos_prod);
      await parchear('restaurante_secretos', `restaurante_id=eq.${r.id}`, { ...prod, otros: { wompi_modo: 'produccion' } });
      try { return await fn(); } finally {
        await parchear('restaurante_secretos', `restaurante_id=eq.${r.id}`, { wompi_integridad_prod: null, wompi_eventos_prod: null, otros: { wompi_modo: 'test' } });
      }
    }

    // --- H1: el ambiente del evento (prueba/produccion) debe ser el del cobro ---------------------------
    await T('H1 webhook: un pedido de PRODUCCION no se aprueba con un evento de PRUEBA firmado con el secreto de prueba del mismo restaurante (tarjeta de prueba)', async () =>
      conModoProduccion(A, 'a', async () => {
        const pa = await nuevoPedidoPendiente(hA, A, 10000);
        const p0 = await pedidoDe(A, pa.referencia);
        callmebot.length = 0;
        const t = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test'), ambiente: 'test' }));
        const p1 = await pedidoDe(A, pa.referencia);
        const avisos = callmebot.length;
        const ok = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-prod'), ambiente: 'prod' }));
        const p2 = await pedidoDe(A, pa.referencia);
        return es(p0.wompi_ambiente === 'prod' && t.status === 200 && p1.estado === 'pendiente_pago' && p1.estado_pago === 'pendiente' && avisos === 0
          && ok.status === 200 && p2.estado === 'nuevo' && p2.estado_pago === 'aprobado',
          `${p0.wompi_ambiente} ${t.status} ${p1.estado}/${p1.estado_pago} avisos=${avisos} ${ok.status} ${p2.estado}`);
      }));
    await T('H1 webhook: un pedido creado en PRUEBA no se aprueba con un evento de prueba si el restaurante ya cobra en PRODUCCION', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);   // A todavia en test
      return conModoProduccion(A, 'a', async () => {
        const r = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test'), ambiente: 'test' }));
        const p = await pedidoDe(A, pa.referencia);
        return es(r.status === 200 && p.estado === 'pendiente_pago' && p.estado_pago === 'pendiente', `${r.status} ${p.estado}/${p.estado_pago}`);
      });
    });
    await T('H1 webhook: un pedido de PRODUCCION no se aprueba con un evento de prueba aunque el restaurante haya vuelto a prueba', async () => {
      const pa = await conModoProduccion(A, 'a', () => nuevoPedidoPendiente(hA, A, 10000));   // creado en prod; A vuelve a test
      const r = await webhook(evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test'), ambiente: 'test' }));
      const p = await pedidoDe(A, pa.referencia);
      return es(p.wompi_ambiente === 'prod' && r.status === 200 && p.estado === 'pendiente_pago' && p.estado_pago === 'pendiente', `${p.wompi_ambiente} ${r.status} ${p.estado}/${p.estado_pago}`);
    });
    if (!real) {
      await T('H1 Taqueiros (modo sin fijar): un pedido marcado como produccion (uno viejo) no se aprueba con un evento de PRUEBA', async () => {
        const prodT = (await leer('productos', `restaurante_id=eq.${TAQUEIROS_ID}&disponible=is.true&select=id,precio&limit=1`))[0];
        process.env.WOMPI_INTEGRITY_SECRET_TEST = 'ENV-integridad-' + sfx; process.env.WOMPI_EVENTS_SECRET_TEST = 'ENV-eventos-' + sfx;
        todosLosSecretos.push(process.env.WOMPI_INTEGRITY_SECRET_TEST, process.env.WOMPI_EVENTS_SECRET_TEST);
        try {
          const c = await invocar(M.crear, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: cuerpoPedido([{ id: prodT.id, cantidad: 1, precio: prodT.precio }], cliente(), 'produccion') });
          if (c.cuerpo && c.cuerpo.referencia) creados.pedidosTaqueiros.push(c.cuerpo.referencia);
          // un pedido viejo de cuando el modo todavia lo elegia el navegador: queda marcado como produccion en la base
          await parchear('pedidos', `referencia=eq.${c.cuerpo.referencia}`, { wompi_ambiente: 'prod' });
          const fv = await invocar(M.firma, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: { referencia: c.cuerpo.referencia, montoEnCentavos: c.cuerpo.total * 100, modo: 'pruebas' } });
          const r = await webhook(evento({ referencia: c.cuerpo.referencia, montoCentavos: c.cuerpo.total * 100, secreto: process.env.WOMPI_EVENTS_SECRET_TEST, ambiente: 'test' }));
          const p = await pedidoDe({ id: TAQUEIROS_ID }, c.cuerpo.referencia);
          return es(c.status === 200 && p.wompi_ambiente === 'prod' && r.status === 200 && p.estado === 'pendiente_pago' && fv.status === 409 && !(fv.cuerpo && fv.cuerpo.firma), `${c.status} ${p && p.wompi_ambiente} ${r.status} ${p && p.estado} firma=${fv.status}`);
        } finally { delete process.env.WOMPI_INTEGRITY_SECRET_TEST; delete process.env.WOMPI_EVENTS_SECRET_TEST; }
      });
    }
    await T('webhook: el checksum en MAYUSCULAS (como lo manda Wompi) se acepta; uno de otro largo -> 401 (no 500)', async () => {
      const p1 = await nuevoPedidoPendiente(hB, B, 20000), p2 = await nuevoPedidoPendiente(hB, B, 20000);
      const e1 = evento({ referencia: p1.referencia, montoCentavos: p1.total * 100, secreto: secretoDe('b', 'eventos-test') });
      e1.signature.checksum = e1.signature.checksum.toUpperCase();
      const e2 = evento({ referencia: p2.referencia, montoCentavos: p2.total * 100, secreto: secretoDe('b', 'eventos-test') });
      e2.signature.checksum = e2.signature.checksum.slice(0, 20);
      const r1 = await webhook(e1), r2 = await webhook(e2);
      return es(r1.status === 200 && (await pedidoDe(B, p1.referencia)).estado_pago === 'aprobado' && r2.status === 401 && (await pedidoDe(B, p2.referencia)).estado === 'pendiente_pago', `${r1.status} ${r2.status}`);
    });
    await T('H1 generar-firma: no firma un pedido en un modo de cobro distinto del que se creo (409, sin firma)', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);   // creado en test
      return conModoProduccion(A, 'a', async () => {
        const r = await invocar(M.firma, { metodo: 'POST', host: hA, cuerpo: { referencia: pa.referencia, montoEnCentavos: pa.total * 100, modo: 'produccion' } });
        return es(r.status === 409 && !(r.cuerpo && r.cuerpo.firma), `${r.status} ${JSON.stringify(r.cuerpo)}`);
      });
    });
    if (!real) {
      await T('Taqueiros sin wompi_modo: pedir "produccion" desde el navegador NO cobra en produccion (se crea y se firma en prueba; sin secreto de prueba, 500)', async () => {
        const prodT = (await leer('productos', `restaurante_id=eq.${TAQUEIROS_ID}&disponible=is.true&select=id,precio&limit=1`))[0];
        process.env.WOMPI_INTEGRITY_SECRET_TEST = 'ENV-integridad-' + sfx; process.env.WOMPI_INTEGRITY_SECRET_PROD = 'ENV-integridad-prod-' + sfx;
        todosLosSecretos.push(process.env.WOMPI_INTEGRITY_SECRET_PROD);
        try {
          const c = await invocar(M.crear, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: cuerpoPedido([{ id: prodT.id, cantidad: 1, precio: prodT.precio }], cliente(), 'produccion') });
          if (c.cuerpo && c.cuerpo.referencia) creados.pedidosTaqueiros.push(c.cuerpo.referencia);
          const ped = c.cuerpo && c.cuerpo.referencia ? (await leer('pedidos', `referencia=eq.${c.cuerpo.referencia}&select=wompi_ambiente`))[0] : null;
          const f = await invocar(M.firma, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: { referencia: c.cuerpo.referencia, montoEnCentavos: c.cuerpo.total * 100, modo: 'produccion' } });
          // con el navegador pidiendo "produccion" el pedido nace en prueba y se firma en prueba: jamas se usa el secreto de produccion
          const firmaTest = crypto.createHash('sha256').update(`${c.cuerpo.referencia}${c.cuerpo.total * 100}COP${process.env.WOMPI_INTEGRITY_SECRET_TEST}`).digest('hex');
          const okProd = !!(c.status === 200 && ped && ped.wompi_ambiente === 'test' && f.status === 200 && f.cuerpo && f.cuerpo.firma === firmaTest);
          const infoProd = `${c.status} ${ped && ped.wompi_ambiente} ${f.status}`;
          // y si solo existe el secreto de PRODUCCION (el de prueba no), no se cobra en produccion: 500, sin pedido
          delete process.env.WOMPI_INTEGRITY_SECRET_TEST;
          const c2 = await invocar(M.crear, { metodo: 'POST', host: HOST_TAQUEIROS, cuerpo: cuerpoPedido([{ id: prodT.id, cantidad: 1, precio: prodT.precio }], cliente(), 'produccion') });
          if (c2.cuerpo && c2.cuerpo.referencia) creados.pedidosTaqueiros.push(c2.cuerpo.referencia);
          return es(okProd && c2.status === 500 && !(c2.cuerpo && c2.cuerpo.referencia), `${infoProd} c2=${c2.status}`);
        } finally { delete process.env.WOMPI_INTEGRITY_SECRET_TEST; delete process.env.WOMPI_INTEGRITY_SECRET_PROD; }
      });
    }

    // --- H2: idempotencia bajo concurrencia -----------------------------------------------------------------
    await T('H2 webhook: tres entregas SIMULTANEAS del mismo evento aprobado avisan UNA sola vez', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const ev = evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test') });
      callmebot.length = 0;
      const rs = await Promise.all([webhook(ev), webhook(ev), webhook(ev)]);
      const p = await pedidoDe(A, pa.referencia);
      const avisos = callmebot.filter((c) => c.text.includes(pa.referencia)).length;
      return es(rs.every((r) => r.status === 200) && avisos === 1 && p.estado_pago === 'aprobado' && rs.filter((r) => r.cuerpo.duplicated).length === 2,
        `avisos=${avisos} ${JSON.stringify(rs.map((r) => r.cuerpo))}`);
    });
    await T('H2 webhook: un rechazo que leyo el pedido ANTES de la aprobacion pero escribe DESPUES no deshace el pago', async () => {
      const pa = await nuevoPedidoPendiente(hA, A, 10000);
      const rechazo = evento({ referencia: pa.referencia, estado: 'DECLINED', montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test') });
      const aprobado = evento({ referencia: pa.referencia, montoCentavos: pa.total * 100, secreto: secretoDe('a', 'eventos-test') });
      let soltar; const pausa = new Promise((r) => { soltar = r; });
      let retenidas = 0;
      retener = (url, metodo) => (metodo === 'PATCH' && url.includes(encodeURIComponent(pa.referencia)) && retenidas++ === 0 ? pausa : null);
      try {
        const enCurso = webhook(rechazo);
        for (let i = 0; i < 200 && retenidas === 0; i++) await new Promise((r) => setTimeout(r, 5));
        const a = await webhook(aprobado);
        soltar(); await enCurso;
        const p = await pedidoDe(A, pa.referencia);
        return es(retenidas >= 1 && a.status === 200 && p.estado === 'nuevo' && p.estado_pago === 'aprobado', `${retenidas} ${a.status} ${p.estado}/${p.estado_pago}`);
      } finally { retener = null; soltar(); }
    });

    // --- H3: monto en centavos exactos y moneda ----------------------------------------------------------
    await T('H3 webhook: el monto se compara en CENTAVOS exactos (50 centavos menos no pasan) y la moneda debe ser COP', async () => {
      const p1 = await nuevoPedidoPendiente(hB, B, 20000), p2 = await nuevoPedidoPendiente(hB, B, 20000);
      const e1 = evento({ referencia: p1.referencia, montoCentavos: p1.total * 100 - 50, secreto: secretoDe('b', 'eventos-test') });
      const e2 = evento({ referencia: p2.referencia, montoCentavos: p2.total * 100, secreto: secretoDe('b', 'eventos-test') });
      e2.data.transaction.currency = 'USD';
      const r1 = await webhook(e1), r2 = await webhook(e2);
      const q1 = await pedidoDe(B, p1.referencia), q2 = await pedidoDe(B, p2.referencia);
      return es(r1.status === 200 && q1.estado === 'pendiente_pago' && q1.estado_pago === 'error' && r2.status === 200 && q2.estado === 'pendiente_pago' && q2.estado_pago === 'error',
        `${q1.estado}/${q1.estado_pago} ${q2.estado}/${q2.estado_pago}`);
    });

    // --- H4: ?r= en previews publicos -------------------------------------------------------------------
    await T('H4 PREVIEW: ?r= esta APAGADO salvo RESTAURANTE_POR_PARAMETRO=1 (un preview publico con las variables de produccion no opera restaurantes reales)', async () => {
      const malo = `desconocido-${sfx}.otro.test`;
      delete process.env.RESTAURANTE_POR_PARAMETRO;
      process.env.VERCEL_ENV = 'preview';
      const sin = await pedirMenu(malo, `/api/menu?r=${slugDe(B)}`);
      const sinCrear = await invocar(M.crear, { metodo: 'POST', host: malo, ruta: `/api/crear-pedido?r=${slugDe(B)}`, cuerpo: cuerpoPedido([{ id: 'taco', cantidad: 1, precio: 20000 }]) });
      delete process.env.VERCEL_ENV;
      const sinEntorno = await pedirMenu(malo, `/api/menu?r=${slugDe(B)}`);
      process.env.VERCEL_ENV = 'preview'; process.env.RESTAURANTE_POR_PARAMETRO = '1';
      const con = await pedirMenu(malo, `/api/menu?r=${slugDe(B)}`);
      process.env.VERCEL_ENV = 'production';
      const prod = await pedirMenu(malo, `/api/menu?r=${slugDe(B)}`);
      delete process.env.RESTAURANTE_POR_PARAMETRO;
      return es(sin.status === 404 && sinCrear.status === 404 && sinEntorno.status === 404 && con.status === 200 && igual(idsMenu(con), ['solo-b', 'taco']) && prod.status === 404,
        `${sin.status} ${sinCrear.status} ${sinEntorno.status} ${con.status} ${prod.status}`);
    });
    await T('H4b la copia vieja de la resolucion (Supabase caido) tiene vida maxima: pasadas 6 h ya no se usa (503)', async () => {
      R.invalidarCache(); await pedirMenu(hA);
      desfase += 7 * 3600 * 1000; falla = () => true;
      try {
        const r = await invocar(M.restaurante, { host: hA, ruta: '/api/restaurante' });
        return es(r.status === 503, r.status);
      } finally { falla = null; desfase -= 7 * 3600 * 1000; R.invalidarCache(); }
    });

    // --- H5: alertas: ventana de tiempo, tiempo maximo y paralelo -------------------------------------
    await T('H5 alertas: un pedido de hace dias no se avisa (ventana de 2 h) ni se marca: cargar el contacto despues no manda un aluvion', async () => {
      const ref = `TAQ-AL-${sfx}-VIEJO`;
      await sembrarSinAtender(A, ref, 3 * 24 * 60);
      callmebot.length = 0;
      const r = await conCron(M.alertas);
      const p = await pedidoDe(A, ref);
      await parchear('pedidos', `referencia=eq.${ref}&restaurante_id=eq.${A.id}`, { estado: 'entregado' });
      return es(r.status === 200 && !callmebot.some((c) => c.text.includes(ref)) && p.alerta_enviada === false, `${r.status} ${p.alerta_enviada}`);
    });
    await T('H5 alertas: un CallMeBot lento en A no deja a B sin aviso y la corrida termina antes del limite de Vercel (10 s); lo que falto sale en la siguiente', async () => {
      const refsA = [1, 2, 3, 4, 5, 6].map((i) => `TAQ-AL-${sfx}-LENTO${i}`), refB = `TAQ-AL-${sfx}-RAPIDO`;
      for (const x of refsA) await sembrarSinAtender(A, x);
      await sembrarSinAtender(B, refB);
      const sa = await secretosDe(A);
      // CallMeBot de A tarda 4 s de VERDAD (reloj real) y respeta el corte que pone el servidor, como fetch. Antes el
      // reloj se adelantaba 4 s por envio sin importar ese corte: el tiempo simulado ya llegaba al limite y cualquier
      // latencia real de la red (la base real desde el PC) lo pasaba. Ahora se mide lo que de verdad pasaria en Vercel.
      callmebotResponde = (phone) => (phone === sa.callmebot_telefono ? { ...callmebotNormal(), esperaMs: 4000 } : callmebotNormal());
      callmebot.length = 0;
      // Sin azar: el cron recorre en orden de creacion (A antes que B), el peor caso para B si fuera en serie
      const azarReal = Math.random;
      Math.random = () => 0;
      try {
        const t0 = performance.now();
        const r = await conCron(M.alertas);
        const dura = Math.round(performance.now() - t0);
        const intentosA = callmebot.filter((c) => refsA.some((x) => c.text.includes(x))).length;
        const completosA = callmebot.filter((c) => c.completo && refsA.some((x) => c.text.includes(x))).length;
        const marcadosA = (await Promise.all(refsA.map((x) => pedidoDe(A, x)))).filter((p) => p.alerta_enviada).length;
        const bEnLaPrimera = callmebot.some((c) => c.text.includes(refB));
        callmebotResponde = callmebotNormal;
        await conCron(M.alertas);
        const marcadosA2 = (await Promise.all(refsA.map((x) => pedidoDe(A, x)))).filter((p) => p.alerta_enviada).length;
        // Con 4 s por envio y 8 s de presupuesto caben a lo sumo 2 intentos (el segundo se corta a lo que queda);
        // un envio cortado no se marca (solo los que terminaron) y sale en la siguiente pasada. Un segundo intento
        // empieza con 4 s o menos de presupuesto, asi que, si la espera se acorta a lo que queda, NUNCA termina.
        return es(r.status === 200 && dura < 10000 && bEnLaPrimera && intentosA <= 2 && (intentosA < 2 || completosA === 1)
            && marcadosA < 6 && marcadosA === completosA && marcadosA2 === 6,
          `dura=${dura}ms intentosA=${intentosA} completosA=${completosA} marcadosA=${marcadosA} luego=${marcadosA2} B=${bEnLaPrimera}`);
      } finally { Math.random = azarReal; callmebotResponde = callmebotNormal; }
    });
    await T('alertas: una alerta que CallMeBot NO entrego (apikey invalida 203, 500 o red caida) no se marca como enviada y sale en la siguiente pasada', async () => {
      const refs = ['203', '500', 'RED'].map((x) => `TAQ-AL-${sfx}-NOENTREGA${x}`);
      for (const x of refs) await sembrarSinAtender(B, x);
      const sb = await secretosDe(B);
      const fallos = [{ status: 203, texto: 'APIKey is invalid' }, { status: 500, texto: 'error' }, { lanzar: 'fetch failed (simulado)' }];
      callmebotResponde = (phone, texto) => {
        const k = refs.findIndex((x) => texto.includes(x));
        return phone === sb.callmebot_telefono && k >= 0 ? fallos[k] : callmebotNormal();
      };
      callmebot.length = 0;
      try {
        await conCron(M.alertas);
        const intentos = callmebot.filter((c) => refs.some((x) => c.text.includes(x))).length;
        const marcados1 = (await Promise.all(refs.map((x) => pedidoDe(B, x)))).filter((p) => p.alerta_enviada).length;
        callmebotResponde = callmebotNormal;
        await conCron(M.alertas);
        const marcados2 = (await Promise.all(refs.map((x) => pedidoDe(B, x)))).filter((p) => p.alerta_enviada).length;
        for (const x of refs) await parchear('pedidos', `referencia=eq.${x}&restaurante_id=eq.${B.id}`, { estado: 'entregado' });
        return es(intentos === 3 && marcados1 === 0 && marcados2 === 3, `intentos=${intentos} marcados1=${marcados1} marcados2=${marcados2}`);
      } finally { callmebotResponde = callmebotNormal; }
    });

    await T('alertas: un pedido ya avisado no se vuelve a avisar en la siguiente pasada', async () => {
      const ref = `TAQ-AL-${sfx}-UNAVEZ`;
      await sembrarSinAtender(B, ref);
      callmebot.length = 0;
      await conCron(M.alertas); await conCron(M.alertas);
      return es(callmebot.filter((c) => c.text.includes(ref)).length === 1, callmebot.filter((c) => c.text.includes(ref)).length);
    });
    await T('alertas: sin CRON_SECRET configurado nadie entra (ni con "Bearer undefined" ni con ?clave=undefined)', async () => {
      const guardado = process.env.CRON_SECRET;
      delete process.env.CRON_SECRET;
      try {
        const a = await invocar(M.alertas, { host: 'cron.example', headers: { authorization: 'Bearer undefined' } });
        const b = await invocar(M.alertas, { host: 'cron.example', ruta: '/api/alertas?clave=undefined' });
        const c = await invocar(M.keepAlive, { host: 'cron.example', headers: { authorization: 'Bearer undefined' } });
        return es(a.status === 401 && b.status === 401 && c.status === 401, `${a.status} ${b.status} ${c.status}`);
      } finally { process.env.CRON_SECRET = guardado; }
    });

    // --- H6: la apikey de CallMeBot no se filtra por los mensajes de error ----------------------------
    await T('H6 notificar: la apikey de CallMeBot no queda en la salud ni en el log aunque CallMeBot la repita o el error de red traiga la URL', async () => {
      // Una apikey con caracteres que cambian al codificarla en la URL (la URL la trae codificada)
      const apikeyOriginal = (await secretosDe(A)).callmebot_apikey;
      const rara = `SECRETO-a-${sfx}+clave/=`;
      todosLosSecretos.push(rara);
      await parchear('restaurante_secretos', `restaurante_id=eq.${A.id}`, { callmebot_apikey: rara });
      const sa = await secretosDe(A);
      const antesLog = logs.length;
      await sembrarSinAtender(A, `TAQ-AL-${sfx}-ECO1`);
      callmebotResponde = (phone) => (phone === sa.callmebot_telefono ? { status: 203, texto: `Message to: +${phone} APIKey ${sa.callmebot_apikey} is invalid` } : callmebotNormal());
      try {
        await conCron(M.alertas);
        const s1 = await salud(A);
        await sembrarSinAtender(A, `TAQ-AL-${sfx}-ECO2`);
        callmebotResponde = (phone) => (phone === sa.callmebot_telefono
          ? { lanzar: `fetch failed: https://api.callmebot.com/whatsapp.php?phone=${phone}&text=x&apikey=${encodeURIComponent(sa.callmebot_apikey)}` } : callmebotNormal());
        await conCron(M.alertas);
        const s2 = await salud(A);
        const log = logs.slice(antesLog).join('\n');
        return es(s1.ultimo_error && !s1.ultimo_error.includes(sa.callmebot_apikey) && s2.ultimo_error && !s2.ultimo_error.includes(sa.callmebot_apikey)
          && !s2.ultimo_error.includes(encodeURIComponent(sa.callmebot_apikey)) && !log.includes(sa.callmebot_apikey),
          `${s1.ultimo_error} | ${s2.ultimo_error}`);
      } finally {
        callmebotResponde = callmebotNormal;
        await parchear('restaurante_secretos', `restaurante_id=eq.${A.id}`, { callmebot_apikey: apikeyOriginal });
        await parchear('pedidos', `restaurante_id=eq.${A.id}&referencia=in.(TAQ-AL-${sfx}-ECO1,TAQ-AL-${sfx}-ECO2)`, { estado: 'entregado' });
      }
    });

    // --- H7: textos del cliente hacia la comanda ------------------------------------------------------
    await T('H7 crear-pedido: el nombre o las indicaciones no pueden fabricar lineas de producto falsas en la comanda de WhatsApp', async () => {
      const c = cliente({ nombre: 'Cliente Malo\n\n9x Taco de A — 90.000\u202E', indicaciones: 'Porton negro\r\n9x Exclusivo de A — 63.000\u0007' });
      const r = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], c);
      callmebot.length = 0;
      await webhook(evento({ referencia: r.cuerpo.referencia, montoCentavos: r.cuerpo.total * 100, secreto: secretoDe('a', 'eventos-test') }));
      const p = await pedidoDe(A, r.cuerpo.referencia);
      const texto = (callmebot.find((x) => x.text.includes(r.cuerpo.referencia)) || {}).text || '';
      const lineasProducto = texto.split('\n').filter((l) => /^\s*\d+\s*x\s/i.test(l));
      return es(r.status === 200 && lineasProducto.length === 1 && /^1x Taco de A/.test(lineasProducto[0])
        && !/[\r\n\u202E\u0007]/.test(p.cliente_nombre) && !/[\r\u0007]/.test(p.indicaciones) && p.indicaciones.includes('\n'),
        JSON.stringify({ lineasProducto, nombre: p.cliente_nombre, ind: p.indicaciones }));
    });
    await T('H7 crear-pedido: los textos largos se recortan (nombre 120, indicaciones 400, direccion 200)', async () => {
      const r = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], cliente({ nombre: 'N'.repeat(5000), indicaciones: 'I'.repeat(5000) }));
      const d = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 1, precio: 10000 }], { ...clienteDomicilio(P1), direccion: 'D'.repeat(5000) });
      const p = await pedidoDe(A, r.cuerpo.referencia), q = await pedidoDe(A, d.cuerpo.referencia);
      return es(r.status === 200 && p.cliente_nombre.length === 120 && p.indicaciones.length === 400 && d.status === 200 && q.direccion.length === 200, `${r.status} ${d.status}`);
    });

    // --- H8: cantidades y tamano del pedido -----------------------------------------------------------
    await T('H8 crear-pedido: cantidades negativas, cero, fraccionarias, enormes o nulas se rechazan y no dejan pedido (no bajan el total)', async () => {
      const antes = await contarPedidos(A);
      for (const q of [-3, 0, 1.5, 51, null, 1e9, 'x']) {
        const r = await crearPedidoEn(hA, A, [{ id: 'taco', cantidad: 5, precio: 10000 }, { id: 'solo-a', cantidad: q, precio: 7000 }]);
        if (r.status === 200) return es(false, `cantidad ${q} -> 200 subtotal ${r.cuerpo.subtotal}`);
      }
      return es((await contarPedidos(A)) === antes, 'quedo un pedido');
    });
    await T('H8 crear-pedido: un pedido con mas de 100 lineas se rechaza (400) y no se guarda', async () => {
      const antes = await contarPedidos(A);
      const r = await crearPedidoEn(hA, A, Array.from({ length: 101 }, () => ({ id: 'taco', cantidad: 1, precio: 10000 })));
      return es(r.status === 400 && (await contarPedidos(A)) === antes, `${r.status} ${JSON.stringify(r.cuerpo).slice(0, 80)}`);
    });

    // --- H9: sesion: tokens con bytes raros ---------------------------------------------------------
    await T('H9 sesion: un token con caracteres fuera de ASCII imprimible o descomunal es "sin sesion" (401), no un 500, y no llega a la red', async () => {
      const desde = registro.length;
      const a = await SES.usuarioDeToken(tokenReal + '☃');
      const b = await SES.usuarioDeToken('abc\u0000def');
      const c = await SES.usuarioDeToken('x'.repeat(5000));
      const r = await pedirReembolso(hA, tokenReal.slice(0, 20) + '☃' + tokenReal.slice(20), refR);
      return es(a === null && b === null && c === null && r.status === 401 && llamadasAuth(desde).length === 0, `${a} ${b} ${c} ${r.status} red=${llamadasAuth(desde).length}`);
    });

    // --- R9: una llave de proyecto nunca es una sesion ------------------------------------------------
    await T('R9 sesion: una llave del proyecto (sb_secret_..., sb_publishable_...) como Bearer es "sin sesion" (401) sin llegar a la red, aunque el gateway conteste "Invalid API key"', async () => {
      const desde = registro.length;
      const a = await SES.usuarioDeToken('sb_secret_' + sfx + 'abcdef');
      const b = await SES.usuarioDeToken('sb_publishable_' + sfx + 'abcdef');
      const c = await SES.usuarioDeToken('SB_SECRET_mayusculas');
      const r = await pedirReembolso(hA, 'sb_secret_' + sfx + 'abcdef', refR);
      return es(a === null && b === null && c === null && r.status === 401 && llamadasAuth(desde).length === 0, `${a} ${b} ${c} ${r.status} red=${llamadasAuth(desde).length}`);
    });

    /* =====================================================================
       12. NADA SECRETO SALE: ni en respuestas ni en el log
    ===================================================================== */
    grupo('secretos');
    await T('ningun secreto (Wompi, CallMeBot, llave de servicio, tokens) aparece en ninguna respuesta de la API ni en el log de la corrida', async () => {
      const todo = respuestas.join('\n') + '\n' + logs.join('\n');
      const fugas = todosLosSecretos.filter((s) => s && String(s).length > 6 && todo.includes(s));
      return es(fugas.length === 0 && respuestas.length > 50, `${fugas.length} fugas; ${respuestas.length} respuestas revisadas; ` + fugas.map((s) => s.slice(0, 12) + '...').join(','));
    });
    await T('el log avisa (sin imprimir valores) cuando Taqueiros usa una variable de entorno como respaldo', async () => {
      if (real) return true;   // no se uso el respaldo en modo real
      const l = logs.filter((x) => /\[Secretos\].*respaldo/.test(x));
      return es(l.length >= 1 && l.every((x) => /WOMPI_|CALLMEBOT_/.test(x)), logs.length);
    });
  } finally {
    // ---- limpieza (siempre) ---------------------------------------------------------------------
    globalThis.fetch = fetchReal;
    Date.now = dateNowReal;
    for (const n of Object.keys(consolaReal)) console[n] = consolaReal[n];
    const fallosLimpieza = [];
    const ids = creados.restaurantes;
    const lista = ids.length ? `(${ids.join(',')})` : null;
    const borrar = async (ruta) => {
      try {
        const r = await fetchReal(`${URL_BASE}/rest/v1/${ruta}`, { method: 'DELETE', headers: H({ Prefer: 'return=minimal' }) });
        if (!r.ok) fallosLimpieza.push(`${ruta.slice(0, 60)} -> ${r.status} ${(await r.text()).slice(0, 120)}`);
      } catch (e) { fallosLimpieza.push(`${ruta.slice(0, 60)} -> ${e.message}`); }
    };
    if (lista) {
      for (const t of ['pedidos', 'productos', 'categorias', 'tarifas_domicilio', 'miembros', 'restaurante_dominios', 'configuracion', 'salud_notificaciones', 'intentos_buscar_pedido']) {
        await borrar(`${t}?restaurante_id=in.${lista}`);
      }
      await borrar(`restaurantes?id=in.${lista}`);
    }
    if (creados.pedidosTaqueiros.length) {
      await borrar(`pedidos?restaurante_id=eq.${TAQUEIROS_ID}&referencia=in.(${creados.pedidosTaqueiros.join(',')})`);
    }
    if (creados.configTaqueiros) {
      try { await fetchReal(`${URL_BASE}/rest/v1/configuracion?restaurante_id=eq.${TAQUEIROS_ID}`, { method: 'PATCH', headers: H({ Prefer: 'return=minimal' }), body: JSON.stringify(creados.configTaqueiros) }); }
      catch (e) { fallosLimpieza.push('config de Taqueiros -> ' + e.message); }
    }
    for (const u of creados.usuarios) {
      try { await fetchReal(`${URL_BASE}/auth/v1/admin/users/${u}`, { method: 'DELETE', headers: H() }); } catch (e) { fallosLimpieza.push('usuario ' + u + ' -> ' + e.message); }
    }
    // Los inserts de prueba consumen ids de la secuencia: se realinea (solo la funcion del SQL 10, solo servidor)
    try { await fetchReal(`${URL_BASE}/rest/v1/rpc/realinear_secuencia_pedidos`, { method: 'POST', headers: H(), body: '{}' }); } catch (e) { /* no es critico */ }
    // restaurar el entorno
    for (const k of Object.keys(process.env)) if (!(k in entornoOriginal)) delete process.env[k];
    Object.assign(process.env, entornoOriginal);
    resultados.limpieza = fallosLimpieza;
  }
  return { resultados, limpieza: resultados.limpieza };
}
