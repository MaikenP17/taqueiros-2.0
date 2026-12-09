/* =============================================================
   PRUEBAS DE LAS FUNCIONES PURAS DEL PEDIDO EN MOSTRADOR (panel-mostrador.js, docs seccion 27)

   Sin navegador: solo la cuenta que se muestra, el cuerpo que se manda al servidor y los mensajes de error.
   (La ventana completa se prueba en pruebas/multirestaurante/panel.mjs, escenario 18.)

   USO:   node --test pruebas/panel-mostrador.test.js
============================================================= */
const test = require("node:test");
const assert = require("node:assert/strict");
const PM = require("../panel-mostrador.js");

const UUID = "123e4567-e89b-42d3-a456-426614174000";

test("precioUnitario: base + extras; los 'quitar' no suman ni restan", () => {
  const p = { precio: 20000 };
  assert.equal(PM.precioUnitario(p, []), 20000);
  assert.equal(PM.precioUnitario(p, undefined), 20000);
  assert.equal(PM.precioUnitario(p, [{ tipo: "quitar", precio: 0 }, { tipo: "extra", precio: 3000 }, { tipo: "extra", precio: 2000 }]), 25000);
  assert.equal(PM.precioUnitario(p, [{ tipo: "quitar", precio: 999 }]), 20000, "un quitar con precio raro no cambia la cuenta");
  assert.equal(PM.precioUnitario(p, [null, { tipo: "extra", precio: "x" }]), 20000, "basura no rompe ni suma NaN");
  assert.equal(PM.precioUnitario({ precio: "abc" }, []), 0);
});

test("claveLinea: el orden de las opciones no importa; otro producto u otras opciones dan otra clave", () => {
  assert.equal(PM.claveLinea("big", ["b", "a"]), PM.claveLinea("big", ["a", "b"]));
  assert.notEqual(PM.claveLinea("big", ["a"]), PM.claveLinea("big", ["a", "b"]));
  assert.notEqual(PM.claveLinea("big", []), PM.claveLinea("mini", []));
  const ids = ["z", "a"];
  PM.claveLinea("big", ids);
  assert.deepEqual(ids, ["z", "a"], "no reordena el arreglo de quien llama");
});

test("totalCarrito: suma cantidad x unitario; vacio es 0", () => {
  assert.equal(PM.totalCarrito([]), 0);
  assert.equal(PM.totalCarrito(undefined), 0);
  assert.equal(PM.totalCarrito([{ cantidad: 2, unitario: 12000 }, { cantidad: 1, unitario: 5500 }]), 29500);
});

test("armarCuerpo: marca origen mostrador, manda ids de opciones (nunca nombres ni precios de opciones)", () => {
  const cuerpo = PM.armarCuerpo({
    clave: UUID, pago: "transferencia", tipo: "llevar", nombre: "Ana", telefono: "3001234567", nota: "sin picante",
    lineas: [
      { productoId: "big", cantidad: 2, precioBase: 20000, unitario: 22000, opciones: [{ id: "o1", tipo: "extra", nombre: "Queso", precio: 2000 }] },
      { productoId: "papas", cantidad: 1, precioBase: 6000, unitario: 6000, opciones: [] }
    ]
  });
  assert.deepEqual(cuerpo, {
    origen: "mostrador", clave: UUID, totalMostrado: 50000, pago: "transferencia",
    cliente: { tipoPedido: "llevar", nombre: "Ana", telefono: "3001234567", indicaciones: "sin picante" },
    items: [{ id: "big", cantidad: 2, precio: 20000, opciones: ["o1"] }, { id: "papas", cantidad: 1, precio: 6000 }]
  });
  assert.ok(!("opciones" in cuerpo.items[1]), "sin opciones no se manda la llave");
  assert.ok(!JSON.stringify(cuerpo).includes("Queso"), "ningun nombre de opcion viaja");
  assert.ok(!JSON.stringify(cuerpo).includes("22000"), "el precio calculado en pantalla no viaja: solo el base");
});

test("totalAMostrar: la cuenta del carrito, o el total real que dijo el servidor mientras no cambie el pedido", () => {
  const lineas = [{ cantidad: 2, unitario: 12000 }];
  assert.equal(PM.totalAMostrar({ lineas, totalReal: null }), 24000);
  assert.equal(PM.totalAMostrar({ lineas }), 24000);
  assert.equal(PM.totalAMostrar({ lineas, totalReal: 25000 }), 25000);
  assert.equal(PM.armarCuerpo({ clave: UUID, pago: "efectivo", tipo: "local", lineas: [{ productoId: "a", cantidad: 2, precioBase: 10000, unitario: 12000, opciones: [] }], totalReal: 25000 }).totalMostrado, 25000,
    "tras el aviso de 'el total cambio' se manda el total real que el cajero ya confirmo");
});

test("armarCuerpo: campos vacios van como texto vacio (no undefined)", () => {
  const c = PM.armarCuerpo({ clave: UUID, pago: "efectivo", tipo: "local", lineas: [] });
  assert.equal(c.cliente.nombre, "");
  assert.equal(c.cliente.telefono, "");
  assert.equal(c.cliente.indicaciones, "");
});

test("formatoCOP: signo de pesos y miles; basura es $0", () => {
  assert.match(PM.formatoCOP(24000), /^\$24[.,\s\u00A0]?000$/);
  assert.equal(PM.formatoCOP(0), "$0");
  assert.equal(PM.formatoCOP(null), "$0");
  assert.equal(PM.formatoCOP("x"), "$0");
});

test("mensajeDeError: un mensaje claro para cada caso del servidor", () => {
  assert.match(PM.mensajeDeError(401, {}), /sesión venció/);
  assert.match(PM.mensajeDeError(403, { motivo: "servicio_suspendido" }), /suspendido/);
  assert.match(PM.mensajeDeError(403, { motivo: "modulo_no_contratado" }), /panel de comandas/);
  assert.match(PM.mensajeDeError(403, {}), /dueño o el cajero/);
  assert.match(PM.mensajeDeError(429, null), /Espera un minuto.*no se duplica/);
  assert.match(PM.mensajeDeError(409, { totalReal: 25000, error: "El total cambió" }), /El total cambió: ahora son \$25[.,\s ]?000/);
  assert.match(PM.mensajeDeError(409, { agotados: [{ nombre: "Big Norte" }, { id: "x" }] }), /Se agotó: Big Norte, x/);
  assert.match(PM.mensajeDeError(409, { preciosCambiados: [{ nombre: "Papas" }] }), /Cambió el precio de: Papas/);
  assert.match(PM.mensajeDeError(409, { desconocidos: ["zzz"] }), /ya no existe/);
  assert.equal(PM.mensajeDeError(409, { error: "Esa clave ya se usó" }), "Esa clave ya se usó");
  assert.equal(PM.mensajeDeError(400, { error: "Falta elegir cómo pagó el cliente" }), "Falta elegir cómo pagó el cliente");
  assert.match(PM.mensajeDeError(500, null), /Intenta de nuevo/);
  assert.match(PM.mensajeDeError(0, "texto"), /Intenta de nuevo/, "un cuerpo que no es objeto no rompe");
});

test("las formas de pago y los tipos coinciden con los del servidor", () => {
  const S = require("../api/_mostrador.js");
  assert.deepEqual(PM.PAGOS.map((p) => p.id), S.FORMAS_DE_PAGO);
  assert.deepEqual(PM.TIPOS.map((t) => t.id), S.TIPOS_MOSTRADOR);
});
