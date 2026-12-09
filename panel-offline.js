/* =============================================================
   VENTAS DE MOSTRADOR SIN INTERNET  (docs seccion 31)

   Si se cae el internet en el local, el panel NO se queda sin poder cobrar: la venta de mostrador se guarda en ESTE equipo,
   se imprime su ticket (que es lo que trabaja la cocina) y se manda sola al servidor cuando vuelve la conexion.

   QUE ES CADA PIEZA
     * La COLA: las ventas guardadas en localStorage de este equipo (una lista por restaurante). Cada venta lleva su "clave" (UUID),
       la misma que usa el mostrador en linea: el servidor NUNCA crea dos pedidos con la misma clave, asi que reintentar
       (o mandar una venta que en realidad si habia llegado) no duplica nada.
     * El numero PROVISIONAL "S07": solo existe en el ticket impreso sin internet. El numero oficial lo da el servidor al sincronizar;
       la nota del pedido guarda el "S07" para poder relacionar el papel con el sistema.
     * La SINCRONIZACION: manda las ventas de la mas vieja a la mas nueva con la sesion del usuario. Solo borra una venta de la cola
       cuando el servidor dice que la guardo. Si el servidor la rechaza por algo de ESA venta (400/403/409), queda en la cola como
       "problema" con el motivo, a la vista del dueno; NUNCA se pierde en silencio. Si no hay red o el servidor falla (5xx/429/401),
       se deja todo como estaba y se reintenta.

   Las funciones de aqui no tocan la pantalla: el panel las usa y dibuja el aviso y la lista. Este archivo tambien se carga con
   require() en las pruebas.
============================================================= */
(function (global) {
  "use strict";

  var PO = {};
  var MAX_VENTAS = 500;
  PO.INTERVALO_MS = 20000;

  PO.claveCola = function (rid) { return "panel-ventas-sin-internet-v1:" + rid; };
  PO.claveContador = function (rid) { return "panel-contador-sin-internet-v1:" + rid; };

  function leerJson(almacen, clave, porDefecto) {
    try {
      var crudo = almacen.getItem(clave);
      return crudo ? JSON.parse(crudo) : porDefecto;
    } catch (e) { return porDefecto; }
  }
  function guardarJson(almacen, clave, valor) {
    try { almacen.setItem(clave, JSON.stringify(valor)); return true; }
    catch (e) { return false; }   // lleno o bloqueado
  }

  /* Dia (YYYY-MM-DD) en hora de Colombia (UTC-5, sin horario de verano): el numero provisional arranca de nuevo cada dia. */
  PO.diaColombia = function (ahoraMs) {
    return new Date(ahoraMs - 5 * 3600e3).toISOString().slice(0, 10);
  };

  /* La cola de un restaurante sobre un almacen tipo localStorage ({ getItem, setItem }). */
  PO.crearCola = function (almacen, rid) {
    var k = PO.claveCola(rid), kc = PO.claveContador(rid);

    function todas() {
      var l = leerJson(almacen, k, []);
      return Array.isArray(l) ? l.filter(function (v) { return v && typeof v.clave === "string"; }) : [];
    }
    function escribir(lista) { return guardarJson(almacen, k, lista); }

    return {
      leer: function () { return todas(); },
      cuantas: function () { return todas().length; },
      pendientes: function () { return todas().filter(function (v) { return v.estado !== "problema"; }); },
      problemas: function () { return todas().filter(function (v) { return v.estado === "problema"; }); },

      /* Numero provisional "S07": sigue contando durante el dia y vuelve a S01 al dia siguiente. Nunca pasa de S9999 (lo que
         acepta el servidor). */
      siguienteRef: function (ahoraMs) {
        var dia = PO.diaColombia(ahoraMs);
        var c = leerJson(almacen, kc, null);
        var n = c && c.dia === dia && Number(c.n) >= 0 ? Number(c.n) + 1 : 1;
        if (n > 9999) n = 1;
        guardarJson(almacen, kc, { dia: dia, n: n });
        return "S" + (n < 10 ? "0" + n : String(n));
      },

      /* Guarda la venta. {ok:true, venta} (si la clave ya estaba, devuelve la que habia: un doble toque no la duplica) o {ok:false}
         si no se pudo escribir en este equipo: en ese caso la pantalla NO debe decir que quedo guardada. */
      agregar: function (venta) {
        var lista = todas();
        var previa = lista.filter(function (v) { return v.clave === venta.clave; })[0];
        if (previa) return { ok: true, venta: previa, repetida: true };
        if (lista.length >= MAX_VENTAS) return { ok: false, motivo: "cola_llena" };
        lista.push(venta);
        if (!escribir(lista)) return { ok: false, motivo: "sin_espacio" };
        // Se confirma releyendo: si el navegador descarto la escritura en silencio, no se promete nada
        var vuelta = todas().filter(function (v) { return v.clave === venta.clave; })[0];
        return vuelta ? { ok: true, venta: vuelta } : { ok: false, motivo: "no_se_guardo" };
      },

      quitar: function (clave) {
        escribir(todas().filter(function (v) { return v.clave !== clave; }));
      },

      marcar: function (clave, cambios) {
        var lista = todas();
        lista.forEach(function (v) { if (v.clave === clave) Object.keys(cambios).forEach(function (c) { v[c] = cambios[c]; }); });
        escribir(lista);
      },

      /* Una venta con problema vuelve a la fila para intentarla otra vez (el dueno ya arreglo lo que fuera). */
      reintentar: function (clave) {
        var lista = todas();
        lista.forEach(function (v) { if (v.clave === clave && v.estado === "problema") { v.estado = "pendiente"; v.mensaje = ""; } });
        escribir(lista);
      }
    };
  };

  /* El cuerpo que se manda al servidor: el mismo del mostrador en linea mas la marca de "hecha sin internet". */
  PO.cuerpoDeEnvio = function (venta) {
    var c = {};
    Object.keys(venta.cuerpo || {}).forEach(function (k) { c[k] = venta.cuerpo[k]; });
    c.offline = { vendidoEn: venta.vendidoEn, refLocal: venta.refLocal };
    return c;
  };

  var sincronizando = false;
  PO.estaSincronizando = function () { return sincronizando; };

  /* Manda las ventas pendientes, de la mas vieja a la mas nueva.
       ctx = {
         cola,                              // PO.crearCola(...)
         obtenerToken: async () => string,  // access_token vigente (o "")
         fetch,                             // fetch del navegador (o uno de prueba)
         url,                               // "/api/crear-pedido"
         mensajeDeError(status, cuerpo),    // texto para mostrar de un rechazo
         alResultado(venta, datos)          // opcional: una venta quedo guardada en el servidor
       }
     Devuelve { enviadas, problemas, restantes, detenida } con detenida = null | "sin_red" | "sin_sesion" | "servidor". */
  PO.sincronizar = async function (ctx) {
    var resumen = { enviadas: 0, problemas: 0, restantes: 0, detenida: null };
    if (sincronizando) { resumen.detenida = "ocupado"; resumen.restantes = ctx.cola.pendientes().length; return resumen; }
    sincronizando = true;
    try {
      // ctx.puedeEnviar(venta): solo las del usuario que tiene la sesion abierta (otra persona en el mismo equipo no las manda con SU nombre)
      var ventas = ctx.cola.pendientes().filter(function (v) { return typeof ctx.puedeEnviar !== "function" || ctx.puedeEnviar(v); }).sort(function (a, b) { return String(a.vendidoEn).localeCompare(String(b.vendidoEn)); });
      for (var i = 0; i < ventas.length; i++) {
        var v = ventas[i];
        var token = "";
        try { token = await ctx.obtenerToken(); } catch (e) { token = ""; }
        if (!token) { resumen.detenida = "sin_sesion"; break; }

        var resp;
        try {
          resp = await ctx.fetch(ctx.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
            body: JSON.stringify(PO.cuerpoDeEnvio(v))
          });
        } catch (e) { resumen.detenida = "sin_red"; break; }

        var datos = null;
        try { datos = await resp.json(); } catch (e) { datos = null; }
        // Una respuesta que NO es del servidor de la app (pagina HTML de un portal de wifi, del firewall...) no es un rechazo de la venta: se reintenta
        if ((!datos || typeof datos !== "object") && !(resp.status === 401)) { resumen.detenida = "servidor"; break; }

        if (resp.status === 200 && datos && datos.ok) {
          ctx.cola.quitar(v.clave);
          resumen.enviadas++;
          if (typeof ctx.alResultado === "function") { try { ctx.alResultado(v, datos); } catch (e) { /* la pantalla no frena el envio */ } }
          // El limite de peticiones por minuto del servidor (20) es de todo el local: con varias ventas guardadas se espacian los envios
          if (ctx.pausaMs && i < ventas.length - 1) await new Promise(function (ok) { setTimeout(ok, ctx.pausaMs); });
          continue;
        }
        if (resp.status === 401) { resumen.detenida = "sin_sesion"; break; }
        if (resp.status >= 500) {
          // Una venta que da 5xx una y otra vez no puede frenar para siempre a las de atras: a la quinta se aparta como problema
          var fallos = (v.fallos || 0) + 1;
          if (fallos >= 5) {
            ctx.cola.marcar(v.clave, { estado: "problema", fallos: fallos, codigo: resp.status, mensaje: "El servidor falló varias veces con esta venta. Toca «Reintentar» más tarde." });
            resumen.problemas++;
            continue;
          }
          ctx.cola.marcar(v.clave, { fallos: fallos });
          resumen.detenida = "servidor"; break;
        }
        if (resp.status === 429 || resp.status === 408 || resp.status === 202 || (resp.status >= 200 && resp.status < 400)) { resumen.detenida = "servidor"; break; }

        // Rechazada por algo de ESTA venta (400, 403, 409...): queda a la vista con el motivo, y se sigue con la siguiente
        ctx.cola.marcar(v.clave, { estado: "problema", codigo: resp.status, mensaje: ctx.mensajeDeError(resp.status, datos) });
        resumen.problemas++;
      }
    } finally {
      sincronizando = false;
    }
    resumen.restantes = ctx.cola.pendientes().length;
    return resumen;
  };

  /* Revisa la cola cada PO.INTERVALO_MS y cada vez que vuelve la red. 'hacer' es lo que se ejecuta (el panel llama a sincronizar y pinta).
     Devuelve una funcion para detener la vigilancia. */
  PO.vigilar = function (cola, hacer, entorno) {
    var w = entorno || global;
    var t = w.setInterval(function () {
      if (cola.pendientes().length && !(w.navigator && w.navigator.onLine === false)) hacer("intervalo");
    }, PO.INTERVALO_MS);
    var alVolver = function () { if (cola.pendientes().length) hacer("online"); };
    if (w.addEventListener) w.addEventListener("online", alVolver);
    return function () {
      w.clearInterval(t);
      if (w.removeEventListener) w.removeEventListener("online", alVolver);
    };
  };

  global.PanelOffline = PO;
  if (typeof module !== "undefined" && module.exports) module.exports = PO;
})(typeof window !== "undefined" ? window : globalThis);
