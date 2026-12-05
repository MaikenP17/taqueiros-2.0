/* =============================================================
   PRUEBAS DEL TICKET DE COMANDA (sin navegador, sin red)

   Cubre la parte pura de ticket-comanda.js: limpieza del texto y
   datos del ticket. El dibujo y la impresion real se prueban en el
   navegador: ver pruebas/impresion/e2e.js

   USO:   node --test pruebas/ticket-comanda.test.js
============================================================= */
const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../ticket-comanda.js");

test("quita emojis y simbolos que una termica no imprime", () => {
  assert.equal(T.limpiarTexto("Taco 🌮 picante 🔥 ✅ ⚠️"), "Taco picante");
  assert.equal(T.limpiarTexto("a\u200Bb\u202Ec\uFEFF"), "abc");
});

test("conserva ñ, tildes, signos de apertura y comillas", () => {
  const t = "¿Cuánto demora, señor Núñez? Piña \"grande\" 'ya' — ¡súper!";
  assert.equal(T.limpiarTexto(t), t);
});

test("el texto con etiquetas HTML pasa como texto literal", () => {
  const t = "<img src=x onerror=alert(1)> & </div>";
  assert.equal(T.limpiarTexto(t), t);
});

test("colapsa espacios y quita caracteres de control en una sola linea", () => {
  assert.equal(T.limpiarTexto("  Juan \t\n  Pérez\u0007  "), "Juan Pérez");
});

test("con saltos:true conserva las lineas y colapsa las vacias de mas", () => {
  assert.equal(T.limpiarTexto("uno  \r\n\r\n\r\n\r\ndos", { saltos: true }), "uno\n\ndos");
});

test("null y undefined dan cadena vacia", () => {
  assert.equal(T.limpiarTexto(null), "");
  assert.equal(T.limpiarTexto(undefined), "");
});

const base = {
  id: 7, tipo_pedido: "domicilio", cliente_nombre: "Ana", cliente_telefono: "3001234567",
  direccion: "Calle 1", barrio: "Centro", indicaciones: "sin cebolla",
  items: [{ nombre: "Taco 🌮", cantidad: 2, precio: 9000 }],
  subtotal: 18000, costo_domicilio: 0, total: 18000, wompi_metodo_pago: "NEQUI",
  pagado_en: "2026-10-11T23:30:00Z"
};

test("la franja se adapta al tipo de pedido (con espacios duros)", () => {
  const plano = (p) => T.preparar(p).franja.replace(/\u00A0/g, " ");
  assert.equal(plano(base), "DOMICILIO · WEB · PAGADO");
  assert.equal(plano({ ...base, tipo_pedido: "llevar" }), "PARA LLEVAR · WEB · PAGADO");
  assert.equal(plano({ ...base, tipo_pedido: "local" }), "EN EL LOCAL · WEB · PAGADO");
});

test("numero con ceros, telefono con espacios, hora de Colombia", () => {
  const d = T.preparar(base);
  assert.equal(d.numero, "#007");
  assert.equal(d.telefono, "300 123 4567");
  assert.match(d.fecha, /6:30 p\. m\./);   // 23:30 UTC = 6:30 p. m. en Bogota
});

/* NUMERO DE PEDIDO: el que ve la cocina es pedidos.numero (contador del restaurante), no el id de
   la tabla (secuencia compartida por todos los restaurantes). */
test("el numero del ticket es pedidos.numero y no el id de la tabla compartida", () => {
  assert.equal(T.preparar({ ...base, id: 4521, numero: 7 }).numero, "#007");
  assert.equal(T.preparar({ ...base, id: 4521, numero: 1203 }).numero, "#1203");
  assert.equal(T.preparar({ ...base, id: 3, numero: 125 }).numero, "#125");
});

test("sin 'numero' en la fila (no deberia pasar) se usa el id, para no imprimir #undefined", () => {
  assert.equal(T.preparar({ ...base, id: 12 }).numero, "#012");
  assert.equal(T.preparar({ ...base, id: 12, numero: null }).numero, "#012");
});

test("con un solo restaurante (numero = id) el ticket sale IDENTICO al de antes: mismos datos, misma linea de continuacion", () => {
  const antes = T.preparar(base);                           // la fila de antes: solo id
  const ahora = T.preparar({ ...base, numero: base.id });   // la fila de ahora: id y numero iguales
  assert.deepEqual(ahora, antes);
  const reimp = { reimpresion: true, numeroReimpresion: 2, impresoEn: "2026-10-11T23:35:00Z" };
  assert.deepEqual(T.preparar({ ...base, numero: base.id }, reimp), T.preparar(base, reimp));
});

test("la cantidad nunca es negativa ni decimal, y el nombre se limpia", () => {
  const d = T.preparar({ ...base, items: [{ nombre: "Taco 🌮", cantidad: -3 }, { nombre: "X", cantidad: 2.9 }] });
  assert.deepEqual(d.items.map(i => i.cantidad), [0, 2]);
  assert.equal(d.items[0].nombre, "Taco");
});

test("reimpresion y prueba llevan su marca; el pedido normal, ninguna", () => {
  assert.equal(T.preparar(base).marca, "");
  assert.equal(T.preparar(base, { reimpresion: true, numeroReimpresion: 2 }).marca, "REIMPRESIÓN");
  assert.equal(T.preparar(base, { prueba: true }).marca, "TICKET DE PRUEBA");
});

test("metodo de pago conocido en espanol, desconocido tal cual, vacio generico", () => {
  assert.equal(T.preparar({ ...base, wompi_metodo_pago: "CARD" }).metodoPago, "Tarjeta");
  assert.equal(T.preparar({ ...base, wompi_metodo_pago: "RARO" }).metodoPago, "RARO");
  assert.equal(T.preparar({ ...base, wompi_metodo_pago: null }).metodoPago, "Pago en línea");
});

/* ---------- Tamano del texto y margenes de pagina ---------- */

/* Guarda el localStorage del entorno (en Node 24 no existe) y pone uno
   falso solo mientras corre 'fn'. */
function conAlmacen(almacen, fn) {
  const previo = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: almacen });
  try { return fn(); }
  finally {
    if (previo) Object.defineProperty(globalThis, "localStorage", previo);
    else delete globalThis.localStorage;
  }
}
function almacenFalso(inicial) {
  const d = Object.assign({}, inicial);
  return {
    getItem: (k) => (k in d ? d[k] : null),
    setItem: (k, v) => { d[k] = String(v); },
    datos: d
  };
}

test("las tres escalas: Pequeno .75, Normal .85, Grande 1; el defecto es Pequeno", () => {
  assert.deepEqual(T.ESCALAS, { pequeno: 0.75, normal: 0.85, grande: 1 });
  assert.equal(T.TAMANO_POR_DEFECTO, "pequeno");
});

test("sin nada guardado, el tamano es Pequeno", () => {
  conAlmacen(almacenFalso(), () => assert.equal(T.leerTamano(), "pequeno"));
});

test("guardar y leer el tamano; un valor invalido no se guarda ni se lee", () => {
  const a = almacenFalso();
  conAlmacen(a, () => {
    assert.equal(T.guardarTamano("grande"), true);
    assert.equal(a.datos[T.TAMANO_KEY], "grande");
    assert.equal(T.leerTamano(), "grande");
    assert.equal(T.guardarTamano("enorme"), false);
    assert.equal(T.guardarTamano("__proto__"), false);
    assert.equal(T.leerTamano(), "grande");
  });
  conAlmacen(almacenFalso({ [T.TAMANO_KEY]: "constructor" }), () => {
    assert.equal(T.leerTamano(), "pequeno");
  });
});

test("si el almacenamiento falla, el tamano es Pequeno y guardar devuelve false", () => {
  const roto = { getItem() { throw new Error("bloqueado"); }, setItem() { throw new Error("bloqueado"); } };
  conAlmacen(roto, () => {
    assert.equal(T.leerTamano(), "pequeno");
    assert.equal(T.guardarTamano("pequeno"), false);
  });
});

test("toda fuente del ticket sale de la escala (--escala) y 'Grande' conserva el diseno original", () => {
  const fuentes = T.ESTILOS.match(/font-size:[^;]+;/g);
  assert.ok(fuentes.length >= 15, "se esperaban todas las fuentes del ticket");
  fuentes.forEach(f => assert.match(f, /calc\([\d.]+px \* var\(--escala\)\)/, "fuente sin escalar: " + f));
  // Con --escala = 1 salen los tamanos originales (numero 46, cantidad 28, producto 18)
  assert.match(T.ESTILOS, /\.numero\{[^}]*calc\(46px \* var\(--escala\)\)/);
  assert.match(T.ESTILOS, /\.cant\{[^}]*calc\(28px \* var\(--escala\)\)/);
  assert.match(T.ESTILOS, /\.nom\{[^}]*calc\(18px \* var\(--escala\)\)/);
  assert.match(T.ESTILOS, /:root\{--escala:0\.75;\}/);
});

test("la hoja va sin margen de pagina (sin encabezado ni pie de Chrome) y a 80 mm", () => {
  assert.match(T.PLANTILLA, /@page\{size:80mm \d+mm;margin:0;\}/);
  assert.equal(T.ANCHO_PAGINA_MM, 80);
  assert.equal(T.ANCHO_UTIL_MM, 72);
});

test("el aire del ticket es del contenido: arriba 3 mm y abajo la constante", () => {
  assert.equal(T.MARGEN_SUPERIOR_MM, 3);
  assert.ok(T.MARGEN_INFERIOR_MM > 0 && T.MARGEN_INFERIOR_MM <= 12);
  const re = new RegExp("body\\{width:72mm;margin:0 auto;\\s*padding:3mm 0 " + T.MARGEN_INFERIOR_MM + "mm;");
  assert.match(T.ESTILOS, re);
});

test("con domicilio cobrado separa productos y envio", () => {
  const d = T.preparar({ ...base, costo_domicilio: 5000, subtotal: 18000, total: 23000 });
  assert.equal(d.subtotal, 18000);
  assert.equal(d.costoDomicilio, 5000);
  assert.equal(d.total, 23000);
});

/* ---------- Modo de hoja y hoja de calibracion ---------- */

test("los cuatro modos de hoja existen y el defecto es D", () => {
  assert.deepEqual(Object.keys(T.MODOS_HOJA), ["A", "B", "C", "D"]);
  assert.equal(T.MODO_HOJA_POR_DEFECTO, "D");
});

test("sin nada guardado, el modo de hoja es D", () => {
  conAlmacen(almacenFalso(), () => assert.equal(T.leerModoHoja(), "D"));
});

test("guardar y leer el modo de hoja; uno invalido no se guarda ni se lee", () => {
  const a = almacenFalso();
  conAlmacen(a, () => {
    assert.equal(T.guardarModoHoja("C"), true);
    assert.equal(a.datos[T.MODO_HOJA_KEY], "C");
    assert.equal(T.leerModoHoja(), "C");
    assert.equal(T.guardarModoHoja("Z"), false);
    assert.equal(T.guardarModoHoja("__proto__"), false);
    assert.equal(T.guardarModoHoja("a"), false);
    assert.equal(T.leerModoHoja(), "C");
  });
  conAlmacen(almacenFalso({ [T.MODO_HOJA_KEY]: "constructor" }), () => {
    assert.equal(T.leerModoHoja(), "D");
  });
  // Un valor valido ya guardado (otro equipo que eligio A) se respeta
  conAlmacen(almacenFalso({ [T.MODO_HOJA_KEY]: "A" }), () => {
    assert.equal(T.leerModoHoja(), "A");
  });
});

test("si el almacenamiento falla, el modo de hoja es D y guardar devuelve false", () => {
  const roto = { getItem() { throw new Error("bloqueado"); }, setItem() { throw new Error("bloqueado"); } };
  conAlmacen(roto, () => {
    assert.equal(T.leerModoHoja(), "D");
    assert.equal(T.guardarModoHoja("A"), false);
  });
});

test("el modo de hoja y el tamano se guardan en llaves distintas", () => {
  assert.notEqual(T.MODO_HOJA_KEY, T.TAMANO_KEY);
});

test("modo A: alto medido redondeado hacia arriba, html y body con ese alto", () => {
  const p = T.planHoja("A", 174.2);
  assert.equal(p.altoMm, 175);
  assert.equal(p.regla, "@page{size:80mm 175mm;margin:0;}");
  assert.match(p.css, /html,body\{height:175mm;overflow:hidden;\}/);
});

test("modo B: automatico, sin alto en @page ni en html/body", () => {
  const p = T.planHoja("B", 174.2);
  assert.equal(p.altoMm, null);
  assert.equal(p.regla, "@page{size:80mm auto;margin:0;}");
  assert.match(p.css, /html,body\{height:auto;\}/);
});

test("modo C: como A mas 1 mm, con html/body en height:auto y overflow:hidden", () => {
  const p = T.planHoja("C", 174.2);
  assert.equal(p.altoMm, 176);
  assert.equal(p.regla, "@page{size:80mm 176mm;margin:0;}");
  assert.match(p.css, /html,body\{height:auto;overflow:hidden;\}/);
  // Un alto ya entero tambien suma el milimetro
  assert.equal(T.planHoja("C", 150).altoMm, 151);
  assert.equal(T.planHoja("A", 150).altoMm, 150);
});

test("modo D: hoja fija de 80 x 297 mm sin importar el contenido", () => {
  const p = T.planHoja("D", 40);
  assert.equal(p.altoMm, 297);
  assert.equal(p.regla, "@page{size:80mm 297mm;margin:0;}");
  assert.match(p.css, /html,body\{height:auto;\}/);
  assert.equal(T.planHoja("D", 900).altoMm, 297);
});

test("todos los modos piden margen de pagina 0 y 80 mm de ancho", () => {
  for (const m of Object.keys(T.MODOS_HOJA)) {
    assert.match(T.planHoja(m, 120).regla, /^@page\{size:80mm (\d+mm|auto);margin:0;\}$/, "modo " + m);
  }
});

test("un modo desconocido cae en D; el alto nunca pasa del tope", () => {
  assert.equal(T.planHoja("Z", 100).modo, "D");
  assert.equal(T.planHoja(undefined, 100).modo, "D");
  assert.equal(T.planHoja("Z", 100).altoMm, 297);
  assert.equal(T.planHoja("A", 99999).altoMm, 1500);
  assert.equal(T.planHoja("C", 99999).altoMm, 1500);
});

test("la hoja de calibracion no usa nada fuera del ticket: sin fondos ni imagenes", () => {
  assert.doesNotMatch(T.ESTILOS_CALIBRACION, /background|url\(|<img/i);
});

/* ---------- Tickets largos (mas de una hoja de 297 mm) ---------- */

test("producto, notas del pedido, totales y datos del cliente no se parten entre hojas", () => {
  const m = T.ESTILOS.match(/\.item,\.datos-cliente,\.notas-pedido,\.totales\{([^}]*)\}/);
  assert.ok(m, "falta la regla de bloques sin corte");
  assert.match(m[1], /break-inside:avoid;/);
  assert.match(m[1], /page-break-inside:avoid;/);
});

test("la linea de continuacion abre hoja nueva, es chica y sale de la escala del texto", () => {
  const m = T.ESTILOS.match(/\.continuacion\{([^}]*)\}/);
  assert.ok(m, "falta .continuacion");
  assert.match(m[1], /break-before:page;/);
  assert.match(m[1], /height:9mm;/);
  assert.match(m[1], /font-size:calc\(12px \* var\(--escala\)\)/);
  assert.doesNotMatch(m[1], /background|url\(/);
  assert.equal(T.CONTINUACION_MM, 9);
});

/* Un pedido sintetico: 3 mm de margen, cabecera, y n productos de ~7,4 mm
   con 1,6 mm entre uno y otro, mas un bloque de totales. */
function unidadesDe(n, altoItem, altoTotales) {
  const u = [{ topMm: 3, bottomMm: 45 }];                       // cabecera + cliente
  let y = 45;
  for (let i = 0; i < n; i++) { u.push({ topMm: y + 1.6, bottomMm: y + 1.6 + altoItem }); y += 1.6 + altoItem; }
  u.push({ topMm: y + 2.1, bottomMm: y + 2.1 + altoTotales });
  return u;
}

test("repartirHojas: un ticket corto es una sola hoja, sin cortes", () => {
  const r = T.repartirHojas(unidadesDe(5, 7.4, 40));
  assert.deepEqual(r, { cortes: [], hojas: 1 });
});

test("repartirHojas: 30 productos pasan a dos hojas y ninguna unidad cruza el limite", () => {
  const unidades = unidadesDe(30, 7.4, 40);
  const r = T.repartirHojas(unidades);
  assert.equal(r.hojas, 2);
  assert.equal(r.cortes.length, 1);
  const corte = r.cortes[0];
  assert.ok(corte > 1 && corte < unidades.length - 1, "el corte cae entre productos: " + corte);
  const limite = 297 - T.MARGEN_INFERIOR_MM - T.HOLGURA_HOJA_MM;
  // Primera hoja: lo ultimo que cabe termina antes del limite
  assert.ok(unidades[corte - 1].bottomMm <= limite);
  // ...y la siguiente unidad no cabia
  assert.ok(unidades[corte].bottomMm > limite);
  // Segunda hoja: continuacion + unidades, tambien dentro del limite
  const desfase = unidades[corte].topMm - T.CONTINUACION_MM;
  assert.ok(unidades[unidades.length - 1].bottomMm - desfase <= limite);
});

test("repartirHojas: un pedido enorme abre varias hojas y cada una cabe", () => {
  const unidades = unidadesDe(80, 7.4, 40);
  const r = T.repartirHojas(unidades);
  assert.ok(r.hojas >= 3);
  assert.equal(r.cortes.length, r.hojas - 1);
  const limite = 297 - T.MARGEN_INFERIOR_MM - T.HOLGURA_HOJA_MM;
  // Reconstruye cada hoja: arriba de la hoja = tope de su 1a unidad - continuacion
  const inicios = [0].concat(r.cortes);
  inicios.forEach((ini, h) => {
    const fin = h + 1 < inicios.length ? inicios[h + 1] : unidades.length;
    const desfase = h === 0 ? 0 : unidades[ini].topMm - T.CONTINUACION_MM;
    assert.ok(unidades[fin - 1].bottomMm - desfase <= limite + 2.2, "la hoja " + (h + 1) + " cabe");
  });
});

test("repartirHojas: el corte nunca queda antes de la 1a unidad ni deja una hoja vacia", () => {
  const r = T.repartirHojas(unidadesDe(60, 7.4, 40));
  r.cortes.forEach((c, i) => {
    assert.ok(c > 0);
    if (i > 0) assert.ok(c > r.cortes[i - 1], "cada hoja lleva al menos una unidad");
  });
});

test("repartirHojas: una unidad mas alta que la hoja no se puede evitar, pero no rompe la cuenta", () => {
  const r = T.repartirHojas([{ topMm: 3, bottomMm: 40 }, { topMm: 42, bottomMm: 400 }, { topMm: 402, bottomMm: 420 }]);
  assert.ok(Number.isInteger(r.hojas) && r.hojas >= 2);
});

test("el modo D es el unico que parte hojas: A, B y C no llevan linea de continuacion", () => {
  // paginarHojas sin documento util: con plan de otro modo no toca nada
  const doc = { body: { querySelectorAll: () => [], getAttribute: () => "#001" } };
  for (const m of ["A", "B", "C"]) {
    assert.deepEqual(T.paginarHojas(doc, T.planHoja(m, 500)), { cortes: [], hojas: 1 });
  }
});

/* PIE DEL TICKET: ya no lleva el nombre de ningun restaurante escrito. Es el nombre del
   restaurante en mayusculas + " · PEDIDO WEB" (fijarRestaurante lo recibe de /api/restaurante). */
test("el pie es el nombre del restaurante en mayusculas + PEDIDO WEB (para el original, el mismo de siempre)", () => {
  T.fijarRestaurante("Los Taqueiros");
  const antes = "LOS TAQUEIROS " + String.fromCharCode(0xB7) + " PEDIDO WEB";   // el texto que estaba escrito en el codigo
  assert.equal(T.preparar(base).pie, antes);
  T.fijarRestaurante("Casa Alfa");
  assert.equal(T.preparar(base).pie, "CASA ALFA " + String.fromCharCode(0xB7) + " PEDIDO WEB");
  T.fijarRestaurante("");
});

test("sin nombre el pie es solo PEDIDO WEB (nunca el de otro restaurante)", () => {
  T.fijarRestaurante("");
  assert.equal(T.preparar(base).pie, "PEDIDO WEB");
  assert.equal(T.textoPie(null), "PEDIDO WEB");
  assert.equal(T.textoPie(undefined), "PEDIDO WEB");
});

test("el nombre del pie pasa por limpiarTexto: sin emojis, controles ni marcas de direccion; el HTML queda literal", () => {
  assert.equal(T.textoPie("Casa \u{1F355} Alfa"), "CASA ALFA " + String.fromCharCode(0xB7) + " PEDIDO WEB");
  assert.equal(T.textoPie("Sushi\u202E Beta\u0007\n"), "SUSHI BETA " + String.fromCharCode(0xB7) + " PEDIDO WEB");
  assert.equal(T.textoPie("<img src=x onerror=alert(1)>"), "<IMG SRC=X ONERROR=ALERT(1)> " + String.fromCharCode(0xB7) + " PEDIDO WEB");
});

test("opciones.restaurante manda sobre el fijado, solo para esa impresion", () => {
  T.fijarRestaurante("Casa Alfa");
  assert.equal(T.preparar(base, { restaurante: "Sushi Beta" }).pie, "SUSHI BETA " + String.fromCharCode(0xB7) + " PEDIDO WEB");
  assert.equal(T.preparar(base).pie, "CASA ALFA " + String.fromCharCode(0xB7) + " PEDIDO WEB");
  T.fijarRestaurante("");
});

test("las claves de las preferencias del ticket son neutras (la migracion desde las anteriores la hace panel-restaurante.js)", () => {
  assert.equal(T.TAMANO_KEY, "panel-ticket-tamano-v1");
  assert.equal(T.MODO_HOJA_KEY, "panel-ticket-hoja-v1");
});

/* ---------- Items con opciones (SQL 18): el pedido guarda precio final, precio_base y opciones ---------- */

test("un item NUEVO (con precio_base y opciones) trae los mismos datos de siempre MAS sus opciones; el antiguo queda con las 3 claves de siempre", () => {
  // CAMBIO A PROPOSITO (parte B): antes el ticket ignoraba las opciones ("se imprimiran en la parte B"); ahora las imprime.
  const antiguo = Object.assign({}, base, { items: [{ id: "taco", nombre: "Taco", cantidad: 2, precio: 10000 }] });
  const nuevo = Object.assign({}, base, { items: [{
    id: "taco", nombre: "Taco", cantidad: 2, precio: 15000, precio_base: 10000,
    opciones: [{ id: "sin-cebolla", tipo: "quitar", nombre: "Sin cebolla", precio: 0 }, { id: "extra-queso", tipo: "extra", nombre: "Queso extra", precio: 2000 }]
  }] });
  const a = T.preparar(antiguo), n = T.preparar(nuevo);
  assert.deepEqual(a.items, [{ cantidad: 2, nombre: "Taco", nota: "" }], "un item sin opciones sale exactamente como antes (3 claves, sin 'sin' ni 'extras')");
  assert.deepEqual(n.items, [{ cantidad: 2, nombre: "Taco", nota: "", sin: ["cebolla"], extras: ["Queso extra"] }]);
  assert.equal(n.numero, a.numero);
});

test("mezclar items antiguos y nuevos en el mismo pedido no cambia el orden ni la cantidad de lineas", () => {
  const p = Object.assign({}, base, { items: [
    { id: "a", nombre: "Antiguo", cantidad: 1, precio: 5000 },
    { id: "b", nombre: "Nuevo", cantidad: 3, precio: 7000, precio_base: 5000, opciones: [{ id: "x", tipo: "extra", nombre: "X", precio: 2000 }] },
    { id: "c", nombre: "Otro antiguo", cantidad: 2, precio: 1000 }
  ] });
  assert.deepEqual(T.preparar(p).items.map((i) => i.nombre + ":" + i.cantidad), ["Antiguo:1", "Nuevo:3", "Otro antiguo:2"]);
});

/* ---------- Opciones de producto en el ticket (parte B): "SIN: ..." y "+ extra", reglas S1 a S4 y S7 ---------- */

const BIDI = String.fromCharCode(0x202e), CERO = String.fromCharCode(0x200b), AISLAR = String.fromCharCode(0x2066), BLANDO = String.fromCharCode(0xad);
const itemConOpciones = (opciones) => T.preparar(Object.assign({}, base, { items: [{ id: "x", nombre: "Big Norte", cantidad: 1, precio: 5000, opciones }] })).items[0];
const q = (nombre) => ({ id: "q", tipo: "quitar", nombre, precio: 0 });
const x = (nombre) => ({ id: "x", tipo: "extra", nombre, precio: 1000 });

test("opciones: lo que se quita va junto en 'sin' (sin el 'Sin ' del nombre) y cada extra va aparte (S7)", () => {
  const it = itemConOpciones([q("Sin queso"), q("Sin salsa rosa"), x("Queso extra"), x("Tocineta extra")]);
  assert.deepEqual(it.sin, ["queso", "salsa rosa"]);
  assert.deepEqual(it.extras, ["Queso extra", "Tocineta extra"]);
});

test("opciones: un 'quitar' que no empieza por 'Sin' se imprime tal cual (nunca se pierde lo que hay que quitar)", () => {
  assert.deepEqual(itemConOpciones([q("Cebolla"), q("sin  pepinillos"), q("SIN tomate"), q("Sinsabor"), q("Sin")]).sin, ["Cebolla", "pepinillos", "tomate", "Sinsabor", "Sin"]);
});

test("opciones: sin emojis (la impresora los borra), sin invisibles ni bidi, una sola linea (S2, S3)", () => {
  const it = itemConOpciones([q("Sin \u{1F9C5} cebolla"), q("Sin" + BIDI + " sal" + CERO), q("Sin\nsalsa\r\npicante"), x("Queso \u{1F9C0} extra" + AISLAR), x("Salsa" + BLANDO + " picante")]);
  assert.deepEqual(it.sin, ["cebolla", "sal", "salsa picante"]);
  assert.deepEqual(it.extras, ["Queso extra", "Salsa picante"]);
  for (const t of [...it.sin, ...it.extras]) assert.doesNotMatch(t, /[\n\r\u{1F000}-\u{1FAFF}]/u);
});

test("opciones: un nombre hecho solo de emojis o de invisibles desaparece (no deja una linea vacia que parezca otra cosa)", () => {
  const it = itemConOpciones([q("\u{1F9C5}"), q(CERO + BIDI), x("\u{1F9C0}\u{1F9C0}"), q("Sin sal")]);
  assert.deepEqual(it.sin, ["sal"]);
  assert.deepEqual(it.extras, []);
});

test("opciones: lo raro se ignora (tipo desconocido, null, texto suelto, numeros) y son maximo 12 (S1)", () => {
  const raro = [null, "texto", 7, { tipo: "raro", nombre: "No debe salir" }, { tipo: "extra" }, { tipo: "quitar", nombre: "   " }];
  assert.equal(itemConOpciones(raro).sin, undefined, "un item con solo basura queda como uno sin opciones (3 claves)");
  const trece = Array.from({ length: 13 }, (_, i) => x("Extra " + i));
  assert.equal(itemConOpciones(trece).extras.length, 12);
  assert.equal(itemConOpciones("no es una lista").sin, undefined);
});

test("opciones: el nombre largo NO se corta a 40 (envuelve en el papel), solo a 60 caracteres completos, nunca por la mitad de un emoji (S4)", () => {
  const largo = "Ingrediente con un nombre bien largo de cuarenta y cinco letras";
  assert.equal(itemConOpciones([x(largo)]).extras[0], largo.slice(0, 60).trim());
  const emoji = "a".repeat(59) + "\u{1F9C0}\u{1F9C0}";
  const r = itemConOpciones([x(emoji)]).extras[0];
  assert.doesNotMatch(r, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  assert.equal(r, "a".repeat(59), "el emoji se borra (la termica no lo imprime), no se parte");
});

test("opciones: un item SIN opciones queda con las 3 claves de siempre, y la hoja de estilos de las opciones solo se agrega cuando hace falta", () => {
  assert.deepEqual(Object.keys(itemConOpciones(undefined)), ["cantidad", "nombre", "nota"]);
  assert.deepEqual(Object.keys(itemConOpciones([q("Sin sal")])), ["cantidad", "nombre", "nota", "sin", "extras"]);
  assert.ok(!T.ESTILOS.includes(".sin") && !T.ESTILOS.includes(".extra"), "el CSS de siempre no cambia: un ticket sin opciones sale byte a byte igual");
  assert.match(T.ESTILOS_OPCIONES, /\.item \.sin,\.item \.extra\{[^}]*font-weight:900/);
  assert.match(T.ESTILOS_OPCIONES, /\.item \.extra\{padding-left:1\.4em;text-indent:-1\.4em/);
});

test("opciones: el ticket de prueba trae un item con opciones (SIN y extras) y sus totales cuadran", () => {
  const p = T.pedidoDePrueba();
  const d = T.preparar(p, { prueba: true });
  assert.deepEqual(d.items[0].sin, ["queso", "salsa rosa"]);
  assert.deepEqual(d.items[0].extras, ["Queso extra", "Tocineta extra"]);
  assert.equal(d.items[1].sin, undefined);
  assert.equal(p.items.reduce((s, i) => s + i.precio * i.cantidad, 0), p.subtotal, "subtotal = suma de los renglones (precio final x cantidad)");
  assert.equal(p.subtotal + p.costo_domicilio, p.total);
});

/* ---------- pintar(): la hoja de estilos de las opciones solo existe cuando hace falta; el corte por caracteres ---------- */

/* Un documento minimo (sin navegador) con lo que usan pintar() y sus ayudas: createElement, getElementById, head, body. */
function documentoFalso() {
  const nodo = (etiqueta) => {
    const n = { etiqueta, className: "", id: "", textContent: "", children: [], attrs: {}, firstChild: null,
      appendChild(h) { this.children.push(h); this.firstChild = this.children[0]; return h; },
      removeChild(h) { this.children = this.children.filter((x) => x !== h); this.firstChild = this.children[0] || null; return h; },
      setAttribute(k, v) { this.attrs[k] = v; } };
    return n;
  };
  const head = nodo("head"), body = nodo("body");
  return { head, body, createElement: nodo,
    getElementById: (id) => head.children.find((h) => h.id === id) || null };
}
const hijosDe = (n, clase) => n.children.filter((h) => h.className === clase);
const dibujar = (items) => { const doc = documentoFalso(); T.pintar(doc, T.preparar(Object.assign({}, base, { items }))); return doc; };

test("pintar: sin opciones NO agrega la hoja de estilos de las opciones (el ticket sale igual que antes)", () => {
  const doc = dibujar([{ nombre: "Taco", cantidad: 2, precio: 9000 }]);
  assert.equal(doc.head.children.length, 0);
  assert.equal(doc.getElementById("estilos-opciones"), null);
});

test("pintar: con opciones agrega UNA hoja de estilos (#estilos-opciones) y los bloques 'sin' y 'extra' bajo el nombre, antes de la nota", () => {
  const doc = dibujar([{ nombre: "Taco", cantidad: 2, precio: 9000, nota: "bien tostado", opciones: [q("Sin cebolla"), q("Sin sal"), x("Queso extra"), x("Salsa extra")] }, { nombre: "Agua", cantidad: 1, precio: 3000 }]);
  const hoja = doc.getElementById("estilos-opciones");
  assert.ok(hoja && hoja.etiqueta === "style" && hoja.textContent === T.ESTILOS_OPCIONES);
  assert.equal(doc.head.children.filter((h) => h.id === "estilos-opciones").length, 1);
  const items = doc.body.children.filter((h) => h.className === "item");
  const cuerpo = items[0].children.find((h) => h.className === "cuerpo");
  assert.deepEqual(cuerpo.children.map((h) => h.className + ":" + h.textContent), ["nom:Taco", "sin:SIN: cebolla, sal", "extra:+ Queso extra", "extra:+ Salsa extra", "nota:bien tostado"]);
  const cuerpo2 = items[1].children.find((h) => h.className === "cuerpo");
  assert.deepEqual(cuerpo2.children.map((h) => h.className), ["nom"], "el producto sin opciones no trae lineas de mas");
});

test("pintar: dibujar dos veces el mismo documento no repite la hoja de estilos", () => {
  const doc = documentoFalso();
  const d = T.preparar(Object.assign({}, base, { items: [{ nombre: "Taco", cantidad: 1, precio: 1, opciones: [q("Sin sal")] }] }));
  T.pintar(doc, d); T.pintar(doc, d);
  assert.equal(doc.head.children.filter((h) => h.id === "estilos-opciones").length, 1);
});

test("opciones: un caracter fuera del plano basico que la termica SI imprime (no es emoji) tampoco se parte al cortar a 60", () => {
  const astral = String.fromCodePoint(0x1d49c);   // letra A cursiva matematica: no esta en la lista de simbolos que se borran
  const r = itemConOpciones([x("a".repeat(59) + astral + astral)]).extras[0];
  assert.equal(r, "a".repeat(59) + astral, "60 caracteres completos");
  assert.doesNotMatch(r, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
});

/* ---------- Pedidos de mostrador (docs seccion 27): pagados en el local, no por la web ---------- */
const MIDDOT = String.fromCharCode(0xB7);
const mostrador = (extra) => Object.assign({}, base, { origen: "mostrador", pago_local: "efectivo", wompi_metodo_pago: null }, extra || {});

test("mostrador: la franja dice MOSTRADOR y el pedido web conserva WEB (origen ausente = web)", () => {
  const plano = (p) => T.preparar(p).franja.replace(/\u00A0/g, " ");
  assert.equal(plano(mostrador({ tipo_pedido: "local" })), "EN EL LOCAL " + MIDDOT + " MOSTRADOR " + MIDDOT + " PAGADO");
  assert.equal(plano(mostrador({ tipo_pedido: "llevar" })), "PARA LLEVAR " + MIDDOT + " MOSTRADOR " + MIDDOT + " PAGADO");
  assert.equal(plano(Object.assign({}, base, { origen: "web" })), "DOMICILIO " + MIDDOT + " WEB " + MIDDOT + " PAGADO");
  assert.equal(plano(base), "DOMICILIO " + MIDDOT + " WEB " + MIDDOT + " PAGADO", "sin la columna origen (base antigua) sigue igual que siempre");
});

test("mostrador: la franja usa espacios duros (no parte 'MOSTRADOR · PAGADO' en dos lineas)", () => {
  const f = T.preparar(mostrador({ tipo_pedido: "llevar" })).franja;
  assert.ok(f.includes("MOSTRADOR" + String.fromCharCode(0xA0) + MIDDOT + String.fromCharCode(0xA0) + "PAGADO"));
});

test("mostrador: la forma de pago sale de pago_local, no de Wompi", () => {
  assert.equal(T.preparar(mostrador({ pago_local: "efectivo" })).metodoPago, "Efectivo");
  assert.equal(T.preparar(mostrador({ pago_local: "transferencia" })).metodoPago, "Transferencia");
  assert.equal(T.preparar(mostrador({ pago_local: "datafono" })).metodoPago, "Dat" + String.fromCharCode(0xE1) + "fono");
  assert.equal(T.preparar(mostrador({ pago_local: null })).metodoPago, "En el local");
  assert.equal(T.preparar(mostrador({ pago_local: "raro" })).metodoPago, "En el local", "un valor desconocido nunca se imprime tal cual");
  assert.equal(T.preparar(mostrador({ pago_local: "efectivo", wompi_metodo_pago: "CARD" })).metodoPago, "Efectivo", "ignora un metodo de Wompi si el pedido es de mostrador");
});

test("mostrador: el pie dice PEDIDO MOSTRADOR; el pedido web sigue diciendo PEDIDO WEB", () => {
  T.fijarRestaurante("Casa Alfa");
  assert.equal(T.preparar(mostrador()).pie, "CASA ALFA " + MIDDOT + " PEDIDO MOSTRADOR");
  assert.equal(T.preparar(base).pie, "CASA ALFA " + MIDDOT + " PEDIDO WEB");
  assert.equal(T.textoPie("Casa Alfa", "mostrador"), "CASA ALFA " + MIDDOT + " PEDIDO MOSTRADOR");
  assert.equal(T.textoPie("Casa Alfa", "web"), "CASA ALFA " + MIDDOT + " PEDIDO WEB");
  assert.equal(T.textoPie(null, "mostrador"), "PEDIDO MOSTRADOR");
  T.fijarRestaurante(null);
});
