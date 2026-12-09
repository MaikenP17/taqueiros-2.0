/* =============================================================
   PEDIDO EN MOSTRADOR  (ventana del panel de comandas; docs seccion 27)

   El dueno o el cajero digitan el pedido de un cliente que esta en el local (o que llamo) y lo cobran ahi mismo:
   efectivo, transferencia o datafono. El pedido entra al panel como cualquier otro (columna "Nuevo", comanda para
   la cocina) pero marcado MOSTRADOR.

   COMO FUNCIONA
     * El menu sale de /api/menu y /api/disponibilidad (los mismos del sitio): productos con sus opciones (quitar /
       extras), sin lo agotado ni las categorias apagadas.
     * Se manda a /api/crear-pedido con origen "mostrador" y la sesion del usuario (Authorization: Bearer). El
       SERVIDOR decide quien puede, los precios, el total y el estado: aqui solo se muestra una cuenta para ayudar.
       El total que se muestra es el que dice el servidor despues de registrar.
     * Cada intento lleva una "clave" (UUID) que cambia cuando cambia el pedido: un doble clic o un reintento tras
       perder la respuesta NO duplican el pedido (el servidor devuelve el que ya existe).
     * Todo dato que viene de la red entra con textContent; nunca con innerHTML.

   Las funciones puras (totales, linea del carrito, cuerpo a enviar) van separadas para probarlas sin navegador:
   este archivo tambien se carga con require() en las pruebas.
============================================================= */
(function (global) {
  "use strict";

  var PM = {};
  var PAGOS = [
    { id: "efectivo", etiqueta: "💵 Efectivo" },
    { id: "transferencia", etiqueta: "📲 Transferencia" },
    { id: "datafono", etiqueta: "💳 Datáfono" }
  ];
  var TIPOS = [
    { id: "local", etiqueta: "🍽️ Para comer aquí" },
    { id: "llevar", etiqueta: "🥡 Para llevar" }
  ];
  PM.PAGOS = PAGOS;
  PM.TIPOS = TIPOS;

  /* ---------------- funciones puras ---------------- */

  /* Precio de UNA unidad con sus opciones: base + los extras (los "quitar" no suman). Solo para mostrar. */
  PM.precioUnitario = function (producto, opcionesElegidas) {
    var extra = 0;
    (opcionesElegidas || []).forEach(function (o) { if (o && o.tipo === "extra") extra += Number(o.precio) || 0; });
    return (Number(producto.precio) || 0) + extra;
  };

  /* Identifica una linea: el producto y el conjunto de opciones (el orden no importa). */
  PM.claveLinea = function (productoId, idsOpciones) {
    return String(productoId) + "|" + (idsOpciones || []).slice().sort().join(",");
  };

  PM.totalCarrito = function (lineas) {
    return (lineas || []).reduce(function (s, l) { return s + l.cantidad * l.unitario; }, 0);
  };

  /* El total que el cajero ve en pantalla (y que se manda como totalMostrado): el de la cuenta, o el REAL que dijo el servidor
     cuando el menu estaba desactualizado y el cajero ya fue avisado (hasta que cambie el pedido). */
  PM.totalAMostrar = function (estado) {
    return estado.totalReal != null ? Number(estado.totalReal) : PM.totalCarrito(estado.lineas);
  };

  /* El cuerpo exacto que se manda al servidor. El precio que va es el BASE que se vio en pantalla: si cambio, el
     servidor responde 409 y se vuelve a cargar el menu. Nunca van nombres ni precios de opciones, solo sus ids. */
  PM.armarCuerpo = function (estado) {
    return {
      origen: "mostrador",
      clave: estado.clave,
      totalMostrado: PM.totalAMostrar(estado),
      pago: estado.pago,
      cliente: {
        tipoPedido: estado.tipo,
        nombre: estado.nombre || "",
        telefono: estado.telefono || "",
        indicaciones: estado.nota || ""
      },
      items: estado.lineas.map(function (l) {
        var item = { id: l.productoId, cantidad: l.cantidad, precio: l.precioBase };
        if (l.opciones.length) item.opciones = l.opciones.map(function (o) { return o.id; });
        return item;
      })
    };
  };

  /* ---------------- sin internet (docs seccion 31) ---------------- */

  /* El menu del ultimo momento con internet, guardado en ESTE equipo para poder vender si se cae la conexion. Solo sirve para MOSTRAR
     productos y precios: el servidor decide los precios reales al registrar (o al sincronizar la venta). */
  PM.claveMenu = function (rid) { return "panel-mostrador-menu-v1:" + rid; };
  PM.guardarMenuLocal = function (almacen, rid, menu, agotados, inactivas, ahoraMs) {
    try {
      almacen.setItem(PM.claveMenu(rid), JSON.stringify({ guardadoEn: ahoraMs, menu: menu, agotados: agotados || [], inactivas: inactivas || [] }));
      return true;
    } catch (e) { return false; }
  };
  PM.leerMenuLocal = function (almacen, rid) {
    try {
      var c = JSON.parse(almacen.getItem(PM.claveMenu(rid)) || "null");
      if (c && c.menu && Array.isArray(c.menu.productos) && Array.isArray(c.menu.categorias)) return c;
    } catch (e) { /* ausente o roto */ }
    return null;
  };
  /* Baja el menu y lo deja guardado en este equipo (sin pintar nada). El panel lo llama estando en linea, para que si luego se cae el
     internet y hay que reabrir el panel, el menu ya este aqui. Devuelve true si quedo guardado. */
  PM.precalentar = async function (ctx) {
    try {
      var almacen = global.localStorage;
      if (!almacen || !ctx || !ctx.rid) return false;
      var ctl = typeof AbortController === "function" ? new AbortController() : null;
      var corte = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : null;
      try {
        var opc = { cache: "no-store", signal: ctl ? ctl.signal : undefined };
        var m = await fetch("/api/menu", opc);
        if (!m.ok) return false;
        var menu = await m.json();
        var agotados = [], inactivas = [];
        try {
          var d = await fetch("/api/disponibilidad", opc);
          if (d.ok) { var dd = await d.json(); agotados = Array.isArray(dd.agotados) ? dd.agotados : []; inactivas = Array.isArray(dd.categoriasInactivas) ? dd.categoriasInactivas : []; }
        } catch (e) { /* sin disponibilidad: el menu igual sirve */ }
        if (!menu || !Array.isArray(menu.productos) || !Array.isArray(menu.categorias)) return false;
        return PM.guardarMenuLocal(almacen, ctx.rid, menu, agotados, inactivas, Date.now());
      } finally { if (corte) clearTimeout(corte); }
    } catch (e) { return false; }
  };
  PM.edadTexto = function (ms) {
    var m = Math.max(0, Math.round(ms / 60000));
    if (m < 1) return "hace un momento";
    if (m < 60) return "hace " + m + " min";
    var h = Math.round(m / 60);
    if (h < 48) return "hace " + h + " h";
    return "hace " + Math.round(h / 24) + " días";
  };

  /* El ticket de una venta hecha sin internet: la misma forma de un pedido, con el numero provisional "S07" en lugar del oficial. */
  PM.pedidoParaTicket = function (estado, refLocal, vendidoMs) {
    var total = PM.totalAMostrar(estado);
    var iso = new Date(vendidoMs).toISOString();
    return {
      id: refLocal, numero: refLocal, origen: "mostrador", pago_local: estado.pago, estado: "nuevo", estado_pago: "aprobado",
      cliente_nombre: estado.nombre || "Mostrador", cliente_telefono: String(estado.telefono || "").replace(/\D/g, ""),
      tipo_pedido: estado.tipo, indicaciones: estado.nota || "", costo_domicilio: 0, subtotal: total, total: total,
      pagado_en: iso, creado_en: iso,
      items: estado.lineas.map(function (l) {
        return { id: l.productoId, nombre: l.nombre, cantidad: l.cantidad, precio: l.unitario,
          opciones: l.opciones.map(function (o) { return { id: o.id, tipo: o.tipo, nombre: o.nombre, precio: o.precio }; }) };
      })
    };
  };

  /* Lo que se guarda en la cola (panel-offline.js): el cuerpo del mostrador en linea (con la MISMA clave: nada se duplica), la hora
     de la venta, el numero provisional y lo necesario para dibujar la lista y reimprimir el ticket. */
  PM.armarVentaOffline = function (estado, refLocal, vendidoMs) {
    return {
      clave: estado.clave, refLocal: refLocal, vendidoEn: new Date(vendidoMs).toISOString(), estado: "pendiente", mensaje: "",
      cuerpo: PM.armarCuerpo(estado),
      resumen: { total: PM.totalAMostrar(estado), pago: estado.pago, tipo: estado.tipo, nombre: estado.nombre || "", lineas: estado.lineas.length },
      ticket: PM.pedidoParaTicket(estado, refLocal, vendidoMs)
    };
  };

  PM.formatoCOP = function (n) {
    return "$" + (Number(n) || 0).toLocaleString("es-CO");
  };

  /* Mensaje claro para cada respuesta del servidor que no es 200. */
  PM.mensajeDeError = function (status, cuerpo) {
    var c = cuerpo && typeof cuerpo === "object" ? cuerpo : {};
    if (status === 401) return "Tu sesión venció. Entra de nuevo al panel.";
    if (status === 403) {
      if (c.motivo === "servicio_suspendido") return "El servicio de este restaurante está suspendido.";
      if (c.motivo === "modulo_no_contratado") return "Este restaurante no tiene activo el panel de comandas.";
      return "Solo el dueño o el cajero pueden registrar pedidos de mostrador.";
    }
    if (status === 409) {
      if (c.totalReal != null) return "El total cambió: ahora son " + PM.formatoCOP(c.totalReal) + " (se actualizó un precio). Confírmalo con el cliente y toca Registrar otra vez.";
      if (c.agotados && c.agotados.length) return "Se agotó: " + c.agotados.map(function (a) { return a.nombre || a.id; }).join(", ") + ". Quítalo del pedido.";
      if (c.preciosCambiados && c.preciosCambiados.length) return "Cambió el precio de: " + c.preciosCambiados.map(function (a) { return a.nombre || a.id; }).join(", ") + ". Ya lo actualicé; revisa el total.";
      if (c.desconocidos && c.desconocidos.length) return "Un producto ya no existe en el menú. Quítalo del pedido.";
      return c.error || "No se pudo registrar el pedido.";
    }
    if (status === 400) return c.error || "Revisa los datos del pedido.";
    // 429: lo corta el firewall de Vercel antes de llegar al servidor (20 por minuto por conexion); no se registro nada, reintentar es seguro
    if (status === 429) return "Demasiados intentos seguidos desde esta conexión. Espera un minuto y toca Registrar otra vez (no se duplica).";
    return "No se pudo registrar el pedido. Intenta de nuevo.";
  };

  /* ---------------- pantalla ---------------- */

  var CSS = [
    ".pm-fondo{position:fixed;inset:0;z-index:900;background:rgba(10,6,5,.7);backdrop-filter:blur(5px);display:flex;align-items:center;justify-content:center;padding:.8rem}",
    ".pm-ventana{background:var(--carbon-2,#1F2229);color:var(--texto-claro,#F2F2F2);border:1px solid var(--borde,rgba(255,255,255,.1));border-radius:18px;width:min(980px,100%);max-height:94vh;display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(0,0,0,.55);overflow:hidden}",
    ".pm-cab{display:flex;align-items:center;gap:.6rem;padding:.9rem 1.1rem;border-bottom:1px solid var(--borde,rgba(255,255,255,.1))}",
    ".pm-cab h2{font-size:1.05rem;flex:1}",
    ".pm-x{background:rgba(255,255,255,.08);color:inherit;border-radius:999px;width:2.2rem;height:2.2rem;font-size:1rem}",
    ".pm-cuerpo{display:grid;grid-template-columns:1.2fr 1fr;gap:0;overflow:hidden;min-height:0;flex:1}",
    "@media(max-width:760px){.pm-cuerpo{grid-template-columns:1fr;overflow-y:auto}}",
    ".pm-menu,.pm-cuenta{padding:.9rem 1.1rem;overflow-y:auto;min-height:0}",
    ".pm-cuenta{border-left:1px solid var(--borde,rgba(255,255,255,.1));background:rgba(0,0,0,.14)}",
    "@media(max-width:760px){.pm-cuenta{border-left:0;border-top:1px solid var(--borde,rgba(255,255,255,.1))}}",
    ".pm-cat{font-size:.72rem;letter-spacing:.06em;text-transform:uppercase;color:var(--texto-secundario,#A0A4AE);margin:.9rem 0 .35rem;font-weight:800}",
    ".pm-prods{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:.45rem}",
    ".pm-prod{text-align:left;background:var(--carbon,#16181D);color:inherit;border:1px solid var(--borde,rgba(255,255,255,.1));border-radius:12px;padding:.6rem .7rem;display:flex;flex-direction:column;gap:.15rem;min-height:3.6rem}",
    ".pm-prod:hover:not(:disabled){border-color:var(--mostaza,#D4A72C)}",
    ".pm-prod:disabled{opacity:.4;cursor:not-allowed}",
    ".pm-prod b{font-size:.84rem;line-height:1.2}.pm-prod span{font-size:.78rem;color:var(--texto-secundario,#A0A4AE)}",
    ".pm-sinred{background:rgba(212,167,44,.16);border:1px solid var(--mostaza,#D4A72C);border-radius:10px;padding:.55rem .7rem;font-size:.78rem;line-height:1.35;margin-bottom:.5rem}",
    ".pm-vacio{color:var(--texto-secundario,#A0A4AE);font-size:.85rem;padding:.6rem 0}",
    ".pm-lineas{display:flex;flex-direction:column;gap:.4rem;margin-bottom:.6rem}",
    ".pm-linea{display:grid;grid-template-columns:1fr auto;gap:.2rem .5rem;background:var(--carbon,#16181D);border:1px solid var(--borde,rgba(255,255,255,.1));border-radius:10px;padding:.5rem .6rem;font-size:.84rem}",
    ".pm-linea small{grid-column:1/-1;color:var(--mostaza,#D4A72C);font-size:.74rem}",
    ".pm-cant{display:flex;align-items:center;gap:.35rem}",
    ".pm-cant button{background:rgba(255,255,255,.1);color:inherit;border-radius:8px;width:1.8rem;height:1.8rem;font-weight:800}",
    ".pm-total{display:flex;justify-content:space-between;font-weight:900;font-size:1.15rem;margin:.5rem 0 .8rem}",
    ".pm-campo{display:block;font-size:.74rem;font-weight:700;color:var(--texto-secundario,#A0A4AE);margin:.55rem 0 .2rem}",
    ".pm-campo+input,.pm-campo+textarea{width:100%;padding:.55rem .65rem;border-radius:10px;background:var(--carbon,#16181D);color:inherit;border:1px solid var(--borde,rgba(255,255,255,.1));font-family:inherit;font-size:.85rem}",
    ".pm-opts{display:flex;flex-wrap:wrap;gap:.4rem}",
    ".pm-opt{flex:1;min-width:6.5rem;padding:.6rem .5rem;border-radius:10px;background:rgba(255,255,255,.07);color:inherit;border:2px solid transparent;font-weight:700;font-size:.8rem}",
    ".pm-opt[aria-pressed=true]{border-color:var(--verde-brillo,#6FB07A);background:rgba(var(--verde-rgb,79,138,91),.25)}",
    ".pm-enviar{width:100%;margin-top:.9rem;padding:.9rem;border-radius:999px;background:var(--verde,#4F8A5B);color:var(--crema-suave,#fff);font-weight:900;font-size:.95rem}",
    ".pm-enviar:disabled{opacity:.45;cursor:not-allowed}",
    ".pm-bloqueado .pm-menu,.pm-bloqueado .pm-lineas,.pm-bloqueado .pm-opts,.pm-bloqueado .pm-campo,.pm-bloqueado .pm-campo+input,.pm-bloqueado .pm-campo+textarea{opacity:.5}",
    ".pm-error{margin-top:.6rem;color:#ffb4a8;font-size:.82rem;line-height:1.4}",
    ".pm-ops{position:absolute;inset:0;z-index:2;background:rgba(10,6,5,.6);display:flex;align-items:center;justify-content:center;padding:1rem}",
    ".pm-ops-caja{background:var(--carbon-2,#1F2229);border:1px solid var(--borde,rgba(255,255,255,.1));border-radius:16px;padding:1rem;width:min(420px,100%);max-height:80vh;overflow-y:auto}",
    ".pm-ops-caja h3{font-size:.95rem;margin-bottom:.5rem}",
    ".pm-ops-caja label{display:flex;align-items:center;gap:.5rem;padding:.35rem 0;font-size:.86rem}",
    ".pm-ops-acc{display:flex;gap:.5rem;margin-top:.8rem}.pm-ops-acc button{flex:1;padding:.7rem;border-radius:999px;font-weight:800;color:inherit;background:rgba(255,255,255,.1)}",
    ".pm-ops-acc button.pm-ok{background:var(--verde,#4F8A5B);color:var(--crema-suave,#fff)}"
  ].join("\n");

  function el(tag, clase, texto) {
    var e = document.createElement(tag);
    if (clase) e.className = clase;
    if (texto != null) e.textContent = texto;
    return e;
  }
  function nuevaClave() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") return global.crypto.randomUUID();
    var h = "0123456789abcdef", s = "";
    for (var i = 0; i < 36; i++) s += (i === 8 || i === 13 || i === 18 || i === 23) ? "-" : h[Math.floor(Math.random() * 16)];
    return s;
  }

  var abierta = null;   // { cerrar() } mientras la ventana esta abierta

  PM.abrir = function (ctx) {
    if (abierta) return;
    if (!ctx || !ctx.db || !ctx.rid) return;
    if (!document.getElementById("pm-estilos")) {
      var st = el("style"); st.id = "pm-estilos"; st.textContent = CSS; document.head.appendChild(st);
    }

    var estado = { clave: nuevaClave(), pago: "", tipo: "local", nombre: "", telefono: "", nota: "", lineas: [], totalReal: null };
    var menu = null, agotados = new Set(), inactivas = new Set(), enviando = false;
    var desdeGuardado = null;   // hora (ms) del menu guardado que se esta usando porque no hay internet; null = menu en vivo
    var ambiguo = false;     // se mando y NO se sabe si el servidor lo guardo (red caida o error 5xx): el pedido queda congelado hasta saberlo
    var forzados = {};       // precios nuevos que dijo el servidor (el menu de /api/menu puede tardar hasta 1 minuto en actualizarse)

    var fondo = el("div", "pm-fondo");
    var ventana = el("div", "pm-ventana");
    ventana.setAttribute("role", "dialog"); ventana.setAttribute("aria-modal", "true"); ventana.setAttribute("aria-label", "Pedido en mostrador");
    ventana.style.position = "relative";
    var cab = el("div", "pm-cab");
    cab.appendChild(el("h2", "", "➕ Pedido en mostrador"));
    var x = el("button", "pm-x", "✕"); x.type = "button"; x.setAttribute("aria-label", "Cerrar");
    cab.appendChild(x);
    var cuerpo = el("div", "pm-cuerpo");
    var panelMenu = el("div", "pm-menu"); var panelCuenta = el("div", "pm-cuenta");
    cuerpo.appendChild(panelMenu); cuerpo.appendChild(panelCuenta);
    ventana.appendChild(cab); ventana.appendChild(cuerpo); fondo.appendChild(ventana);
    document.body.appendChild(fondo);

    function cerrar() {
      if (!abierta) return;
      document.removeEventListener("keydown", alTeclear);
      fondo.remove();
      abierta = null;
    }
    function alTeclear(ev) { if (ev.key === "Escape" && !enviando) cerrar(); }
    document.addEventListener("keydown", alTeclear);
    x.addEventListener("click", function () { if (!enviando) cerrar(); });
    abierta = { cerrar: cerrar };

    /* Cualquier cambio del pedido pide una clave nueva (ver arriba), SALVO mientras no se sepa si el ultimo envio quedo guardado:
       ahi el pedido esta congelado (bloquear) y se reintenta EXACTAMENTE el mismo con la misma clave (el servidor no lo duplica).
       Si se pudiera editar y mandar con otra clave, una respuesta perdida dejaria el pedido guardado dos veces (revision Opus, M4). */
    function cambio() { if (ambiguo) return; estado.clave = nuevaClave(); estado.totalReal = null; }
    function bloquear(si) {
      var antes = ambiguo;
      ambiguo = si;
      ventana.classList.toggle("pm-bloqueado", si);
      Array.prototype.forEach.call(ventana.querySelectorAll(".pm-prod, .pm-opt, .pm-cant button, input, textarea"), function (e) { e.disabled = si; });
      if (!si && antes) { pintarMenu(); pintarCuenta(); }
    }

    /* ---------- menu ---------- */
    function pintarMenu() {
      panelMenu.textContent = "";
      if (!menu) { panelMenu.appendChild(el("p", "pm-vacio", "Cargando el menú…")); return; }
      if (desdeGuardado != null) {
        panelMenu.appendChild(el("p", "pm-sinred", "📴 Sin internet: este es el menú guardado " + PM.edadTexto(Date.now() - desdeGuardado) +
          ". Puedes vender igual: la venta se guarda y se envía sola cuando vuelva la conexión (el sistema aplica entonces los precios vigentes)."));
      }
      var hay = false;
      (menu.categorias || []).forEach(function (c) {
        if (c.activa === false || inactivas.has(c.id)) return;
        var prods = (menu.productos || []).filter(function (p) { return p.categoria === c.id; });
        if (!prods.length) return;
        hay = true;
        panelMenu.appendChild(el("div", "pm-cat", (c.emoji ? c.emoji + " " : "") + c.nombre));
        var rejilla = el("div", "pm-prods");
        prods.forEach(function (p) {
          var b = el("button", "pm-prod"); b.type = "button";
          var libre = p.disponible !== false && !agotados.has(p.id);
          b.disabled = !libre;
          b.appendChild(el("b", "", p.nombre));
          b.appendChild(el("span", "", libre ? PM.formatoCOP(p.precio) : "Agotado"));
          b.addEventListener("click", function () { elegir(p); });
          rejilla.appendChild(b);
        });
        panelMenu.appendChild(rejilla);
      });
      if (!hay) panelMenu.appendChild(el("p", "pm-vacio", "No hay productos para mostrar."));
    }

    function agregar(producto, opciones) {
      var ids = opciones.map(function (o) { return o.id; });
      var clave = PM.claveLinea(producto.id, ids);
      var existente = estado.lineas.filter(function (l) { return l.clave === clave; })[0];
      if (existente) { if (existente.cantidad < 50) existente.cantidad++; }
      else estado.lineas.push({ clave: clave, productoId: producto.id, nombre: producto.nombre, precioBase: Number(producto.precio),
        unitario: PM.precioUnitario(producto, opciones), cantidad: 1, opciones: opciones });
      cambio(); pintarCuenta();
    }

    function elegir(producto) {
      var ops = Array.isArray(producto.opciones) ? producto.opciones : [];
      if (!ops.length) { agregar(producto, []); return; }
      var capa = el("div", "pm-ops"); var caja = el("div", "pm-ops-caja");
      caja.appendChild(el("h3", "", producto.nombre + " · " + PM.formatoCOP(producto.precio)));
      var marcas = [];
      ops.forEach(function (o) {
        var l = el("label"); var cb = document.createElement("input"); cb.type = "checkbox";
        l.appendChild(cb);
        l.appendChild(document.createTextNode((o.tipo === "extra" ? "Extra: " : "Sin ") + o.nombre + (o.tipo === "extra" && o.precio ? "  +" + PM.formatoCOP(o.precio) : "")));
        caja.appendChild(l); marcas.push([cb, o]);
      });
      var acc = el("div", "pm-ops-acc");
      var no = el("button", "", "Cancelar"); no.type = "button";
      var si = el("button", "pm-ok", "Agregar"); si.type = "button";
      acc.appendChild(no); acc.appendChild(si); caja.appendChild(acc); capa.appendChild(caja); ventana.appendChild(capa);
      no.addEventListener("click", function () { capa.remove(); });
      si.addEventListener("click", function () {
        agregar(producto, marcas.filter(function (m) { return m[0].checked; }).map(function (m) { return m[1]; }));
        capa.remove();
      });
    }

    /* ---------- cuenta ---------- */
    var errorEl = el("div", "pm-error"); errorEl.setAttribute("role", "alert");
    var botonEnviar = el("button", "pm-enviar"); botonEnviar.type = "button";
    var totalEl = el("span"); var listaEl = el("div", "pm-lineas");

    function pintarLineas() {
      listaEl.textContent = "";
      if (!estado.lineas.length) { listaEl.appendChild(el("p", "pm-vacio", "Toca un producto para agregarlo.")); return; }
      estado.lineas.forEach(function (l, i) {
        var fila = el("div", "pm-linea");
        fila.appendChild(el("span", "", l.nombre));
        var cant = el("div", "pm-cant");
        var menos = el("button", "", "−"); menos.type = "button"; menos.setAttribute("aria-label", "Quitar uno de " + l.nombre);
        var mas = el("button", "", "+"); mas.type = "button"; mas.setAttribute("aria-label", "Agregar uno de " + l.nombre);
        cant.appendChild(menos); cant.appendChild(el("b", "", String(l.cantidad))); cant.appendChild(mas);
        fila.appendChild(cant);
        if (l.opciones.length) fila.appendChild(el("small", "", l.opciones.map(function (o) { return (o.tipo === "extra" ? "+ " : "sin ") + o.nombre; }).join(" · ")));
        menos.addEventListener("click", function () { if (--l.cantidad < 1) estado.lineas.splice(i, 1); cambio(); pintarCuenta(); });
        mas.addEventListener("click", function () { if (l.cantidad < 50) l.cantidad++; cambio(); pintarCuenta(); });
        listaEl.appendChild(fila);
      });
    }

    function actualizarBoton() {
      var total = PM.totalAMostrar(estado);
      totalEl.textContent = PM.formatoCOP(total);
      var listo = estado.lineas.length > 0 && !!estado.pago && !enviando;
      botonEnviar.disabled = !listo;
      botonEnviar.textContent = enviando ? "Registrando…" : (ambiguo ? "Reintentar (no se duplica)" : (estado.pago ? "Registrar y cobrar " + PM.formatoCOP(total) : "Elige cómo pagó el cliente"));
    }
    function pintarCuenta() { pintarLineas(); actualizarBoton(); }

    function grupoOpciones(lista, clave) {
      var caja = el("div", "pm-opts"); var botones = [];
      lista.forEach(function (o) {
        var b = el("button", "pm-opt", o.etiqueta); b.type = "button";
        b.setAttribute("aria-pressed", String(estado[clave] === o.id));
        b.addEventListener("click", function () {
          if (enviando) return;
          estado[clave] = o.id; cambio();
          botones.forEach(function (bb, i) { bb.setAttribute("aria-pressed", String(lista[i].id === o.id)); });
          actualizarBoton();
        });
        botones.push(b); caja.appendChild(b);
      });
      return caja;
    }
    function campo(etiqueta, clave, tipo, maximo, ayuda) {
      var l = el("label", "pm-campo", etiqueta);
      var inp = tipo === "area" ? document.createElement("textarea") : document.createElement("input");
      if (tipo === "area") inp.rows = 2; else inp.type = tipo === "tel" ? "tel" : "text";
      inp.maxLength = maximo; if (ayuda) inp.placeholder = ayuda;
      inp.addEventListener("input", function () { estado[clave] = inp.value; cambio(); });
      var frag = document.createDocumentFragment(); frag.appendChild(l); frag.appendChild(inp);
      l.addEventListener("click", function () { inp.focus(); });
      return frag;
    }

    panelCuenta.appendChild(el("div", "pm-cat", "Pedido"));
    panelCuenta.appendChild(listaEl);
    var filaTotal = el("div", "pm-total"); filaTotal.appendChild(el("span", "", "Total")); filaTotal.appendChild(totalEl);
    panelCuenta.appendChild(filaTotal);
    panelCuenta.appendChild(el("div", "pm-campo", "¿Aquí o para llevar?"));
    panelCuenta.appendChild(grupoOpciones(TIPOS, "tipo"));
    panelCuenta.appendChild(campo("Nombre del cliente (opcional)", "nombre", "texto", 120, "Mostrador"));
    panelCuenta.appendChild(campo("Celular (opcional)", "telefono", "tel", 20, "3001234567"));
    panelCuenta.appendChild(campo("Nota para la cocina (opcional)", "nota", "area", 400, "Ej: sin servilleta"));
    panelCuenta.appendChild(el("div", "pm-campo", "¿Cómo pagó?"));
    panelCuenta.appendChild(grupoOpciones(PAGOS.map(function (p) { return { id: p.id, etiqueta: p.etiqueta }; }), "pago"));
    panelCuenta.appendChild(botonEnviar);
    panelCuenta.appendChild(errorEl);

    /* ---------- datos ---------- */
    async function leerJson(url) {
      // Con corte: una conexion que "existe" pero no responde no debe dejar el menu cargando para siempre
      var ctl = typeof AbortController === "function" ? new AbortController() : null;
      var corte = ctl ? setTimeout(function () { ctl.abort(); }, 6000) : null;
      try {
        var r = await fetch(url, { cache: "no-store", signal: ctl ? ctl.signal : undefined });
        if (!r.ok) throw new Error("HTTP " + r.status);
        return await r.json();
      } finally { if (corte) clearTimeout(corte); }
    }
    function almacenLocal() { try { return global.localStorage || null; } catch (e) { return null; } }
    /* Tras recargar el menu: las lineas toman el precio actual; las de un producto que ya no existe se quitan. */
    function sincronizarLineas() {
      estado.lineas = estado.lineas.filter(function (l) {
        var p = (menu.productos || []).filter(function (x) { return x.id === l.productoId; })[0];
        if (!p) return false;
        var vigentes = Array.isArray(p.opciones) ? p.opciones : [];
        var ops = l.opciones.map(function (o) { return vigentes.filter(function (v) { return v.id === o.id; })[0]; });
        if (ops.some(function (o) { return !o; })) return false;
        l.nombre = p.nombre; l.precioBase = Number(p.precio); l.opciones = ops; l.unitario = PM.precioUnitario(p, ops);
        return true;
      });
      pintarCuenta();
    }
    async function cargarMenu() {
      try {
        var r = await Promise.all([leerJson("/api/menu"), leerJson("/api/disponibilidad").catch(function () { return null; })]);
        menu = r[0];
        desdeGuardado = null;
        (menu.productos || []).forEach(function (p) { if (forzados[p.id] != null) p.precio = forzados[p.id]; });
        agotados = new Set(r[1] && Array.isArray(r[1].agotados) ? r[1].agotados : []);
        inactivas = new Set(r[1] && Array.isArray(r[1].categoriasInactivas) ? r[1].categoriasInactivas : []);
        if (almacenLocal()) PM.guardarMenuLocal(almacenLocal(), ctx.rid, menu, Array.from(agotados), Array.from(inactivas), Date.now());
        pintarMenu();
        sincronizarLineas();
      } catch (e) {
        // Sin internet (o el servidor no responde): se usa el menu guardado la ultima vez, si el panel puede registrar ventas sin conexion
        var guardado = ctx.offline && almacenLocal() ? PM.leerMenuLocal(almacenLocal(), ctx.rid) : null;
        if (guardado) {
          menu = guardado.menu;
          desdeGuardado = guardado.guardadoEn;
          agotados = new Set(guardado.agotados);
          inactivas = new Set(guardado.inactivas);
          pintarMenu();
          sincronizarLineas();
          return;
        }
        panelMenu.textContent = "";
        var m = el("p", "pm-vacio", "No se pudo cargar el menú. ");
        var b = el("button", "pm-ops-acc"); b.type = "button"; b.textContent = "Reintentar";
        b.style.cssText = "padding:.5rem 1rem;border-radius:999px;background:rgba(255,255,255,.12);color:inherit;font-weight:800";
        b.addEventListener("click", function () { pintarMenu(); cargarMenu(); });
        m.appendChild(b); panelMenu.appendChild(m);
      }
    }

    /* SIN INTERNET: la venta se guarda en este equipo con la MISMA clave (si el servidor si la habia recibido, al sincronizar la reconoce y
       no la duplica), se imprime el ticket (con el numero provisional "S07") y la ventana se cierra como si se hubiera registrado. Solo
       se promete si de verdad quedo guardada en el equipo. */
    function guardarSinInternet() {
      var ahora = Date.now();
      var ref = ctx.offline.siguienteRef(ahora);
      var venta = PM.armarVentaOffline(estado, ref, ahora);
      var r = ctx.offline.encolar(venta);
      if (!r || !r.ok) {
        errorEl.textContent = "No hay internet y tampoco se pudo guardar la venta en este equipo (sin espacio). Cobra al cliente y anótala a mano: NO está registrada.";
        return false;
      }
      var v = r.venta;
      try { ctx.offline.imprimir(v.ticket || PM.pedidoParaTicket(estado, v.refLocal, Date.parse(v.vendidoEn))); } catch (e) { /* se puede reimprimir desde la lista */ }
      if (typeof ctx.avisar === "function") {
        ctx.avisar("📴 Sin internet: venta " + v.refLocal + " guardada · " + PM.formatoCOP(v.resumen ? v.resumen.total : PM.totalAMostrar(estado)) + ". Se envía sola al volver la conexión.");
      }
      bloquear(false);
      cerrar();
      if (typeof ctx.offline.alEncolar === "function") ctx.offline.alEncolar(v);
      return true;
    }

    async function enviar() {
      if (enviando || botonEnviar.disabled) return;
      enviando = true; errorEl.textContent = ""; actualizarBoton();
      try {
        // El navegador ya sabe que no hay red: ni se intenta
        if (ctx.offline && typeof navigator !== "undefined" && navigator.onLine === false) { guardarSinInternet(); return; }
        var token = "";
        try {
          var sesion = await ctx.db.auth.getSession();
          token = sesion && sesion.data && sesion.data.session ? sesion.data.session.access_token : "";
        } catch (e) { token = ""; }
        if (!token) {
          // Sin sesion legible: con la venta sin internet disponible se guarda (si la sesion de verdad se perdio, al sincronizar se pedira entrar)
          if (ctx.offline) { guardarSinInternet(); return; }
          errorEl.textContent = PM.mensajeDeError(401); return;
        }
        // Con la venta sin internet disponible, un servidor que no contesta en 15 s no deja la caja esperando: la venta se guarda y se manda
        // sola luego (si el pedido si habia llegado, la misma clave evita que se duplique)
        var ctlEnvio = ctx.offline && typeof AbortController === "function" ? new AbortController() : null;
        var corteEnvio = ctlEnvio ? setTimeout(function () { ctlEnvio.abort(); }, 15000) : null;
        var resp;
        try {
          resp = await fetch("/api/crear-pedido", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
            body: JSON.stringify(PM.armarCuerpo(estado)),
            signal: ctlEnvio ? ctlEnvio.signal : undefined
          });
        } finally { if (corteEnvio) clearTimeout(corteEnvio); }
        var datos = null;
        try { datos = await resp.json(); } catch (e) { datos = null; }
        if (resp.status >= 500 && ctx.offline) { guardarSinInternet(); return; }
        if (resp.status >= 500) {
          errorEl.textContent = "El servidor no respondió bien y no sé si el pedido quedó registrado. Toca «Reintentar» (no se duplica). Si cierras esta ventana, mira primero el tablero.";
          bloquear(true);
          return;
        }
        bloquear(false);
        if (resp.status === 200 && datos && datos.ok) {
          if (typeof ctx.avisar === "function") {
            ctx.avisar("✅ Pedido " + (datos.numero != null ? "#" + String(datos.numero).padStart(3, "0") + " " : "") + "registrado · " + PM.formatoCOP(datos.total));
          }
          cerrar();
          if (typeof ctx.alRegistrar === "function") ctx.alRegistrar();
          return;
        }
        errorEl.textContent = PM.mensajeDeError(resp.status, datos);
        if (resp.status === 409) {
          cambio();
          if (datos && datos.totalReal != null) estado.totalReal = Number(datos.totalReal);
          ((datos && datos.preciosCambiados) || []).forEach(function (c) { if (c && c.id != null && Number(c.precioNuevo) >= 0) forzados[c.id] = Number(c.precioNuevo); });
          cargarMenu();
        }
      } catch (e) {
        if (ctx.offline) { guardarSinInternet(); return; }
        errorEl.textContent = "No llegó la respuesta (¿sin internet?) y no sé si el pedido quedó registrado. Toca «Reintentar» (no se duplica). Si cierras esta ventana, mira primero el tablero.";
        bloquear(true);
      } finally {
        enviando = false;
        if (abierta) actualizarBoton();
      }
    }
    botonEnviar.addEventListener("click", enviar);

    pintarMenu(); pintarCuenta(); cargarMenu();
  };

  global.PanelMostrador = PM;
  if (typeof module !== "undefined" && module.exports) module.exports = PM;
})(typeof window !== "undefined" ? window : globalThis);
