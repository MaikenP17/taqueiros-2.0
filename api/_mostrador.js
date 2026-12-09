const { validarItems } = require("./_precios.js");
const { insertarPedido, buscarPedidoPorReferencia, consultarTabla } = require("./_supabase.js");
const { sesionDeSolicitud } = require("./_sesion.js");
const { restauranteFresco, exigirServicio, exigirModulo } = require("./_restaurante.js");

/* =============================================================
   PEDIDOS DE MOSTRADOR (digitados a mano en el panel)  (docs seccion 27)

   El cliente esta en el local (o llama) y quien atiende digita el pedido en el panel y lo cobra en el
   momento: efectivo, transferencia o datafono. NO pasa por Wompi.

   POR DONDE ENTRA: es una rama de /api/crear-pedido (cuerpo con origen:"mostrador"), no una funcion nueva
   de Vercel. Sin sesion valida responde 401 y no toca nada: el pedido publico de siempre no cambia.

   QUIEN PUEDE: SOLO un DUENO o CAJERO ACTIVO del restaurante de ESTE host (tabla miembros, leida por el
   servidor). La cocina, un miembro inactivo, alguien con sesion de otro restaurante y un administrador de la plataforma que no
   sea miembro reciben 403. El administrador de la plataforma NO puede registrar ventas en un restaurante ajeno ("entrar como"
   es de solo lectura).

   QUE DECIDE EL SERVIDOR (nada de esto viene del navegador):
     * el restaurante (el del host) y su modulo "comandas" (sin el, 403 'modulo_no_contratado');
     * el servicio al dia (como el pedido publico: suspendido = 403 'servicio_suspendido');
     * los PRECIOS, la disponibilidad y las opciones (validarItems, igual que el pedido publico);
     * el total, el estado ('nuevo'), el pago ('aprobado', con la forma de pago local) y quien lo creo.
   Solo se aceptan los tipos "local" y "llevar" (el domicilio necesita direccion y tarifa: otra etapa).

   IDEMPOTENCIA: el navegador manda un UUID ("clave") y la referencia es "MOS-<clave>". Un doble clic o un
   reintento con la misma clave NO crea otro pedido: devuelve el que ya existe (200, yaRegistrado:true). Una
   clave que ya usa un pedido de OTRO restaurante o de otra persona responde 409 sin revelar nada.
============================================================= */

/* VENTAS HECHAS SIN INTERNET (docs seccion 31). El panel guarda la venta en el equipo, imprime el ticket y la manda cuando vuelve la
   conexion con { offline: { vendidoEn, refLocal } }. Solo lo honra para el dueno o cajero activo (arriba) y lo que cambia es:
     * la hora de la venta (creado_en/pagado_en) es la que dice el equipo, acotada: nunca en el futuro y no mas de 48 h atras
       (fuera de eso se usa la hora de ahora), para que cuente en el dia correcto del cierre de caja;
     * se acepta aunque un precio haya cambiado o el producto se haya agotado desde entonces (validarItems con ventaYaHecha): el
       total sigue siendo el del servidor y, si no coincide con lo que cobro el cajero, queda escrito en la nota para que el dueno lo vea;
     * entra como 'entregado' y con el aviso "[Venta sin internet S07]": la cocina ya trabajo con el ticket impreso en el local,
       asi que no pasa por el tablero, no suena, no se vuelve a imprimir y cuenta en el cierre de caja como cualquier otra.
   La idempotencia es la de siempre (misma clave = mismo pedido). */
const OFFLINE_MAX_ANTIGUEDAD_MS = 48 * 60 * 60 * 1000;
const REF_LOCAL = /^S[0-9]{1,4}$/;

function leerOffline(cuerpo, ahora) {
  const o = cuerpo ? cuerpo.offline : undefined;
  if (o === undefined || o === null) return null;
  if (typeof o !== "object" || Array.isArray(o)) return { error: "Datos de venta sin internet inválidos" };
  const refLocal = typeof o.refLocal === "string" ? o.refLocal.trim() : "";
  if (!REF_LOCAL.test(refLocal)) return { error: "Datos de venta sin internet inválidos" };
  const t = typeof o.vendidoEn === "string" ? Date.parse(o.vendidoEn) : NaN;
  if (!Number.isFinite(t)) return { error: "Datos de venta sin internet inválidos" };
  const valida = t <= ahora && ahora - t <= OFFLINE_MAX_ANTIGUEDAD_MS;
  return { refLocal, vendidoEn: new Date(valida ? t : ahora).toISOString(), horaDelEquipoValida: valida };
}

const FORMAS_DE_PAGO = ["efectivo", "transferencia", "datafono"];
const TIPOS_MOSTRADOR = ["local", "llevar"];
const MAX_LINEAS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES_QUE_COBRAN = ["dueno", "cajero"];

/* Misma limpieza que crear-pedido.js: controles, ancho cero y controles de direccion salen del texto. */
const INVISIBLES = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
function limpiar(texto, maximo, conSaltos) {
  let t = String(texto == null ? "" : texto).replace(/\r\n?/g, "\n").replace(INVISIBLES, " ");
  t = conSaltos ? t.replace(/\t/g, " ").replace(/\n{3,}/g, "\n\n") : t.replace(/[\t\n]+/g, " ");
  return Array.from(t.trim()).slice(0, maximo).join("");
}

/* El rol activo del usuario en ESTE restaurante, o null. Lo lee el servidor; nada viene del cuerpo. */
async function rolActivo(rid, usuarioId) {
  const filas = await consultarTabla(rid, "miembros",
    `user_id=eq.${usuarioId}&activo=is.true&select=rol&limit=1`);
  return filas.length ? filas[0].rol : null;
}

function respuesta(pedido, yaRegistrado) {
  return {
    ok: true,
    yaRegistrado: !!yaRegistrado,
    referencia: pedido.referencia,
    numero: pedido.numero != null ? pedido.numero : null,
    total: pedido.total,
    pagoLocal: pedido.pago_local || null
  };
}

async function manejarMostrador(req, res, restauranteCache) {
  try {
    const usuario = await sesionDeSolicitud(req);
    if (!usuario) {
      res.status(401).json({ error: "Inicia sesión para continuar" });
      return;
    }

    // El restaurante se lee SIN cache: una suspension o un modulo apagado rigen en el acto.
    const restaurante = await restauranteFresco(restauranteCache);

    const rol = await rolActivo(restaurante.id, usuario.id);
    if (!ROLES_QUE_COBRAN.includes(rol)) {
      res.status(403).json({ error: "Solo el dueño o el cajero pueden registrar pedidos de mostrador" });
      return;
    }

    if (!exigirServicio(res, restaurante)) return;
    if (!exigirModulo(res, restaurante, "comandas", "Este restaurante no tiene activo el panel de comandas.")) return;

    const { cliente, items, pago, clave } = req.body || {};

    if (typeof clave !== "string" || !UUID.test(clave)) {
      res.status(400).json({ error: "Falta la clave del pedido" });
      return;
    }
    const referencia = "MOS-" + clave.toLowerCase();

    // Reintento o doble clic: el pedido ya existe y es de esta misma persona
    const previo = await buscarPedidoPorReferencia(restaurante.id, referencia);
    if (previo) {
      if (previo.creado_por === usuario.id) {
        res.status(200).json(respuesta(previo, true));
      } else {
        res.status(409).json({ error: "Esa clave ya se usó" });
      }
      return;
    }

    if (!FORMAS_DE_PAGO.includes(pago)) {
      res.status(400).json({ error: "Falta elegir cómo pagó el cliente" });
      return;
    }

    const datos = cliente && typeof cliente === "object" ? cliente : {};
    const tipoPedido = limpiar(datos.tipoPedido, 20);
    if (!TIPOS_MOSTRADOR.includes(tipoPedido)) {
      res.status(400).json({ error: "Tipo de pedido inválido" });
      return;
    }
    const nombre = limpiar(datos.nombre, 120) || "Mostrador";
    const telefono = limpiar(datos.telefono, 20).replace(/\D/g, "");
    if (telefono && !/^3\d{9}$/.test(telefono)) {
      res.status(400).json({ error: "Teléfono inválido" });
      return;
    }
    const indicaciones = limpiar(datos.indicaciones, 400, true);

    const ahora = Date.now();
    const offline = leerOffline(req.body, ahora);
    if (offline && offline.error) {
      res.status(400).json({ error: offline.error });
      return;
    }

    if (Array.isArray(items) && items.length > MAX_LINEAS) {
      res.status(400).json({ error: "El pedido tiene demasiados productos" });
      return;
    }
    const revision = await validarItems(restaurante.id, items, offline ? { ventaYaHecha: true } : undefined);
    if (!revision.ok) {
      res.status(revision.codigo || 409).json({
        error: revision.error || null,
        agotados: revision.agotados || [],
        preciosCambiados: revision.preciosCambiados || [],
        desconocidos: revision.desconocidos || []
      });
      return;
    }
    const subtotal = revision.subtotal;

    // El cajero cobra lo que VE en pantalla: si el total real (precios de los extras incluidos, que el menu cacheado puede traer
    // viejos) ya no es ese, no se registra nada y se le dice el total real para que lo confirme con el cliente (revision Opus, M3).
    const mostrado = req.body ? req.body.totalMostrado : undefined;
    let notaOffline = "";
    if (offline) {
      // Venta ya cobrada: no se rechaza por un total distinto; se deja dicho para que el dueno lo vea
      notaOffline = "[Venta sin internet " + offline.refLocal + "]";
      if (mostrado !== undefined && mostrado !== null && Number.isFinite(Number(mostrado)) && Number(mostrado) !== subtotal) {
        notaOffline += " [cobrado " + Math.round(Number(mostrado)) + ", hoy el menú suma " + subtotal + "]";
      }
      if (!offline.horaDelEquipoValida) notaOffline += " [hora del equipo fuera de rango: registrada al sincronizar]";
    } else if (mostrado !== undefined && mostrado !== null && Number(mostrado) !== subtotal) {
      res.status(409).json({ error: "El total cambió", totalReal: subtotal });
      return;
    }

    if (!(subtotal > 0)) {
      res.status(400).json({ error: "Total inválido" });
      return;
    }

    let guardado;
    try {
      guardado = await insertarPedido(restaurante.id, {
        referencia,
        estado: offline ? "entregado" : "nuevo",
        cliente_nombre: nombre,
        cliente_telefono: telefono,
        cliente_email: null,
        tipo_pedido: tipoPedido,
        direccion: null,
        barrio: null,
        indicaciones: Array.from(notaOffline ? (notaOffline + (indicaciones ? " " + indicaciones : "")) : (indicaciones || "")).slice(0, 600).join("") || null,
        items: revision.items,
        subtotal,
        costo_domicilio: 0,
        total: subtotal,
        estado_pago: "aprobado",
        pagado_en: offline ? offline.vendidoEn : new Date(ahora).toISOString(),
        // La hora de la venta cuenta para el dia del cierre de caja; sin internet es la del equipo (acotada arriba)
        ...(offline ? { creado_en: offline.vendidoEn } : {}),
        origen: "mostrador",
        pago_local: pago,
        creado_por: usuario.id
      });
    } catch (err) {
      // Dos peticiones a la vez con la misma clave: la segunda choca con la referencia unica
      const otro = await buscarPedidoPorReferencia(restaurante.id, referencia);
      if (otro && otro.creado_por === usuario.id) {
        res.status(200).json(respuesta(otro, true));
        return;
      }
      // La referencia es unica en TODA la base: si choca y el pedido no es de este restaurante, la clave ya la uso otro
      if (err && err.status === 409) {
        res.status(409).json({ error: "Esa clave ya se usó" });
        return;
      }
      throw err;
    }

    console.log("[Mostrador] Pedido registrado:", referencia, "total:", subtotal, "pago:", pago);
    res.status(200).json(respuesta(guardado, false));
  } catch (err) {
    console.error("[Mostrador] Error:", err && err.message);
    res.status(500).json({ error: "No se pudo registrar el pedido" });
  }
}

module.exports = { manejarMostrador, FORMAS_DE_PAGO, TIPOS_MOSTRADOR };
