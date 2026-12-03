// Respaldo en Google Drive de las fotos y los mensajes de la boda.
//
// Desde el 2026-12-03 este Apps Script hace UNA sola cosa: el botón
// "Sincronizar" del admin (admin/ → Sistema) llama a sincronizarDrive(), que
// copia a una carpeta de Drive las fotos y videos del Worker de Cloudflare
// que todavía no estén ahí. Ya no usa el Google Sheet (los datos del sitio
// están en Cloudflare D1): se puede borrar el Sheet sin problema.
//
// La clave del admin se valida contra el Worker (?tipo=verificarClave), así
// que cambiarla desde el admin no rompe nada acá.
//
// Cómo publicarlo: pegar este archivo entero en el editor del proyecto de
// Apps Script (reemplazando todo), correr autorizarRespaldo() una vez desde
// el editor y después Implementar → Gestionar implementaciones → editar la
// que ya existe → Versión: "Nueva versión" → Implementar. Editando la misma
// implementación la URL no cambia.

function doGet() {
  return jsonOut({ ok: true, servicio: "respaldo en Drive" });
}

function doPost(e) {
  try {
    const params = JSON.parse(e.postData.contents);
    if (params.tipo !== "sincronizarDrive") return jsonOut({ ok: false, error: "Acción desconocida" });
    if (!claveValida(params.clave)) return jsonOut({ ok: false, error: "No autorizado" });
    return sincronizarDrive();
  } catch (err) {
    console.error(err);
    return jsonOut({ ok: false, error: err.message });
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function claveValida(clave) {
  if (!clave) return false;
  const res = UrlFetchApp.fetch(MEDIA_URL + "/api?tipo=verificarClave&clave=" + encodeURIComponent(clave), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return false;
  return JSON.parse(res.getContentText()).ok === true;
}

// ---------- RESPALDO EN DRIVE ----------
// Copia a Drive las fotos y videos del Worker que todavía no estén. La
// carpeta se crea sola la primera vez ("Casamiento J&G - Respaldo", con
// subcarpetas Fotos y Mensajes) y su ID queda en las propiedades del script,
// clave "CarpetaRespaldo": se puede mover o renombrar en Drive sin problema.
// Si no hay ID guardado, se reusa la carpeta que ya exista con ese nombre.
//
// Cada archivo se nombra "<fecha> - <id>": el id es el mismo del Worker, así
// se sabe qué ya está copiado. Cada llamada trabaja como mucho
// RESPALDO_TIEMPO_MAX_MS y devuelve cuántos faltan: el admin vuelve a llamar
// hasta que no quede nada. Solo copia, nunca borra.

const MEDIA_URL = "https://boda-media.bodajyg.workers.dev";
const RESPALDO_NOMBRE_CARPETA = "Casamiento J&G - Respaldo";
const RESPALDO_TIEMPO_MAX_MS = 20 * 1000;   // tandas cortas: el admin muestra el avance entre una y otra
const RESPALDO_TANDA = 4;            // descargas en paralelo por tanda
const RESPALDO_REINTENTOS = 3;       // intentos por archivo antes de darlo por fallido
const RESPALDO_ZONA = "America/Argentina/Buenos_Aires";

function autorizarRespaldo() {
  DriveApp.getRootFolder();
  UrlFetchApp.fetch(MEDIA_URL + "/carrusel");
}

// El ID de la carpeta se guarda en las propiedades del script (ya no hay Sheet).
function leerConfig(nombre) {
  return PropertiesService.getScriptProperties().getProperty(nombre) || "";
}

function guardarConfig(nombre, valor) {
  PropertiesService.getScriptProperties().setProperty(nombre, valor);
}

function carpetaRespaldo() {
  const id = leerConfig("CarpetaRespaldo");
  if (id) {
    try {
      const carpeta = DriveApp.getFolderById(id);
      if (!carpeta.isTrashed()) return carpeta;
    } catch (err) {}
  }
  // La primera vez después de dejar el Sheet: se reusa la carpeta que ya
  // existía (la que tenga ese nombre y no esté en la papelera).
  const existentes = DriveApp.getFoldersByName(RESPALDO_NOMBRE_CARPETA);
  while (existentes.hasNext()) {
    const carpeta = existentes.next();
    if (!carpeta.isTrashed()) {
      guardarConfig("CarpetaRespaldo", carpeta.getId());
      return carpeta;
    }
  }
  const nueva = DriveApp.createFolder(RESPALDO_NOMBRE_CARPETA);
  guardarConfig("CarpetaRespaldo", nueva.getId());
  return nueva;
}

function subcarpeta(padre, nombre) {
  const it = padre.getFoldersByName(nombre);
  return it.hasNext() ? it.next() : padre.createFolder(nombre);
}

// Ids que ya están en la carpeta, sacados del final del nombre.
function idsEnCarpeta(carpeta) {
  const ids = new Set();
  const archivos = carpeta.getFiles();
  while (archivos.hasNext()) {
    const m = archivos.next().getName().match(/(\d{13}-[0-9a-f]{8}\.[a-z0-9]{2,5})$/);
    if (m) ids.add(m[1]);
  }
  return ids;
}

function listarWorker(ruta) {
  const res = UrlFetchApp.fetch(MEDIA_URL + ruta, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error("El Worker respondió " + res.getResponseCode() + " en " + ruta);
  const lista = JSON.parse(res.getContentText());
  if (!Array.isArray(lista)) throw new Error("Listado inválido en " + ruta);
  return lista;
}

// Baja un archivo del Worker con reintentos. Un corte momentáneo de red
// ("Dirección no disponible") es normal entre los servidores de Google y
// Cloudflare: se reintenta con una pausa corta y, si no hay caso, se
// devuelve null para que ESE archivo cuente como fallido sin cortar la
// sincronización entera. El motivo queda en ultimoErrorDescarga.
let ultimoErrorDescarga = "";

// Drive también tira errores pasajeros ("Service error: Drive"), sobre todo
// al crear muchos archivos seguidos: lo que toca Drive se reintenta igual.
function conReintentos(fn) {
  let ultimo;
  for (let intento = 1; intento <= RESPALDO_REINTENTOS; intento++) {
    try {
      return fn();
    } catch (err) {
      ultimo = err;
      ultimoErrorDescarga = err.message;
      if (intento < RESPALDO_REINTENTOS) Utilities.sleep(800 * intento);
    }
  }
  throw ultimo;
}

function descargar(item) {
  for (let intento = 1; intento <= RESPALDO_REINTENTOS; intento++) {
    try {
      const res = UrlFetchApp.fetch(item.url, { muteHttpExceptions: true });
      if (res.getResponseCode() === 200) return res;
      ultimoErrorDescarga = "HTTP " + res.getResponseCode() + " en " + item.id;
      if (res.getResponseCode() === 404) return null;   // ya no existe: reintentar no sirve
    } catch (err) {
      ultimoErrorDescarga = err.message;
    }
    if (intento < RESPALDO_REINTENTOS) Utilities.sleep(700 * intento);
  }
  return null;
}

function sincronizarDrive() {
  // Bandera en caché y no el candado del script: ese candado lo usan las
  // confirmaciones de invitados y las ediciones del admin, y no pueden
  // esperar a que termine una tanda de copia.
  const cache = CacheService.getScriptCache();
  if (cache.get("sync_en_curso")) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Ya hay una sincronización en curso" }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  cache.put("sync_en_curso", "1", 90);
  try {
    const inicio = Date.now();
    const raiz = conReintentos(carpetaRespaldo);
    const grupos = [
      { carpeta: conReintentos(() => subcarpeta(raiz, "Fotos")), lista: listarWorker("/fotos") },
      { carpeta: conReintentos(() => subcarpeta(raiz, "Mensajes")), lista: listarWorker("/mensajes") }
    ];

    // Todo lo que falta, de las dos carpetas, en una sola cola.
    let total = 0;
    const faltan = [];
    grupos.forEach(g => {
      total += g.lista.length;
      const ya = conReintentos(() => idsEnCarpeta(g.carpeta));
      g.lista.forEach(item => {
        if (!ya.has(item.id)) faltan.push({ carpeta: g.carpeta, item });
      });
    });

    let copiadas = 0;
    let fallidas = 0;
    let i = 0;
    while (i < faltan.length && Date.now() - inicio < RESPALDO_TIEMPO_MAX_MS) {
      const tanda = faltan.slice(i, i + RESPALDO_TANDA);
      i += tanda.length;
      // En paralelo para ir rápido; si fetchAll tira error (una sola
      // conexión caída lo hace fallar entero), cada archivo se vuelve a
      // pedir por separado con reintentos.
      let respuestas;
      try {
        respuestas = UrlFetchApp.fetchAll(tanda.map(t => ({ url: t.item.url, muteHttpExceptions: true })));
      } catch (err) {
        ultimoErrorDescarga = err.message;
        respuestas = tanda.map(() => null);
      }
      respuestas.forEach((resParalela, j) => {
        const t = tanda[j];
        const res = resParalela && resParalela.getResponseCode() === 200 ? resParalela : descargar(t.item);
        if (!res) { fallidas++; return; }
        const fecha = Utilities.formatDate(new Date(t.item.fecha), RESPALDO_ZONA, "yyyy-MM-dd HH.mm.ss");
        try {
          const blob = res.getBlob().setName(fecha + " - " + t.item.id);
          conReintentos(() => t.carpeta.createFile(blob));
          copiadas++;
          Utilities.sleep(100);   // sin ráfagas: Drive se queja si se crean muchos seguidos
        } catch (err) {
          fallidas++;             // este archivo no se pudo guardar; el resto sigue
        }
      });
    }

    return ContentService.createTextOutput(JSON.stringify({
      ok: true,
      total,
      copiadas,
      fallidas,
      pendientes: faltan.length - i,
      ultimoError: fallidas ? ultimoErrorDescarga : "",
      carpetaUrl: raiz.getUrl()
    })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    console.error(err);
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    cache.remove("sync_en_curso");
  }
}

