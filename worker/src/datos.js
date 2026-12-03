// Datos del sitio en Cloudflare D1 (reemplazan al Google Sheet + Apps Script):
// invitados/RSVP, canciones, regalo, textos, modo del sitio, visibilidad de
// la galería y la clave del admin. Esquema en migrations/.
//
// GET /api y POST /api responden igual que respondía Apps Script (mismos
// "tipo", mismos parámetros y mismas respuestas), así las páginas solo
// cambian la URL. Ver documentos/AppsScript_RSVP.gs para el original.
//
// La clave del admin se guarda como HMAC-SHA256 con el secreto CLAVE_SECRETO
// del Worker (npx wrangler secret put CLAVE_SECRETO): sin ese secreto, ver
// la base no alcanza para sacar la clave. Con 5 intentos fallidos seguidos
// desde una IP, esa IP queda bloqueada INTENTOS_BLOQUEO_MS. Se cambia desde
// el admin (adminCambiarClave).
//
// Los datos se importaron del Sheet una sola vez (2026-12-03); desde ahí el
// Sheet y Apps Script ya no se usan.

const BUSQUEDA_MIN_LETRAS = 3;
const BUSQUEDA_MAX_RESULTADOS = 8;
const TIPOS_INVITADO = ['Familiar', 'Invitado'];
const PAGO_VALORES = ['SI', 'NO', 'AUN NO CONFIRMADO'];
const PAGO_POR_DEFECTO = 'AUN NO CONFIRMADO';
const MODOS_INDEX_VALIDOS = ['savethedate', 'invitacion', 'galeria'];
const CAMPOS_REGALO = ['Monto', 'Titular', 'Banco', 'CBU', 'Alias'];
const CLAVE_TEXTO = /^[a-z0-9_]+\.[a-z0-9_.]+$/;
const TEXTOS_MAX_LARGO = 500;
const TEXTOS_MAX_CAMBIOS = 300;
const INTENTOS_MAX = 5;
const INTENTOS_BLOQUEO_MS = 10 * 60 * 1000;
const IMPORTAR_MAX = 1000;
// Álbumes de la galería. Cada uno se muestra u oculta por separado en la
// galería (config "AlbumVisible.<album>"); la TV muestra todos.
export const ALBUMES = ['savethedate', 'preboda', 'boda'];
export const ALBUM_SIN_FILA = 'savethedate';   // las fotos de antes de los álbumes
export const ALBUM_INVITADOS = 'boda';         // lo que suben los invitados

// ---------- Utilidades ----------

// Minúsculas y sin acentos, para que "jose" encuentre a "José".
export function normalizarTexto(texto) {
  return String(texto == null ? '' : texto).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

function pagoAlConfirmar(actual) {
  const valor = String(actual || '').trim();
  return valor === '' || valor === PAGO_POR_DEFECTO ? 'NO' : valor;
}

// Sin caracteres de control (salvo el salto de línea) y con largo máximo.
function limpiarTexto(valor) {
  return String(valor == null ? '' : valor)
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .replace(/\r/g, '')
    .trim()
    .slice(0, TEXTOS_MAX_LARGO);
}

async function leerConfig(env, clave) {
  const fila = await env.DB.prepare('SELECT valor FROM config WHERE clave = ?').bind(clave).first();
  return fila ? fila.valor : null;
}

function guardarConfig(env, clave, valor) {
  return env.DB.prepare('INSERT INTO config (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor')
    .bind(clave, String(valor));
}

// ---------- Clave del admin ----------

async function hashClave(env, clave) {
  if (!env.CLAVE_SECRETO) throw new Error('Falta el secreto CLAVE_SECRETO del Worker');
  const llave = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.CLAVE_SECRETO),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const firma = await crypto.subtle.sign('HMAC', llave, new TextEncoder().encode(String(clave).trim()));
  return [...new Uint8Array(firma)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function igualesSinFiltrar(a, b) {
  if (a.length !== b.length) return false;
  let dif = 0;
  for (let i = 0; i < a.length; i++) dif |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return dif === 0;
}

// Devuelve { ok, bloqueado }. Cuenta los fallos por IP.
export async function verificarClave(env, clave, ip) {
  clave = String(clave || '').trim();
  ip = ip || 'desconocida';
  const ahora = Date.now();
  const intento = await env.DB.prepare('SELECT fallos, hasta FROM intentos WHERE ip = ?').bind(ip).first();
  if (intento && intento.hasta > ahora) return { ok: false, bloqueado: true };
  if (!clave) return { ok: false, bloqueado: false };

  const guardada = await leerConfig(env, 'ClaveHash');
  const ok = !!guardada && igualesSinFiltrar(await hashClave(env, clave), guardada);

  if (ok) {
    if (intento) await env.DB.prepare('DELETE FROM intentos WHERE ip = ?').bind(ip).run();
    return { ok: true, bloqueado: false };
  }
  const fallos = (intento ? intento.fallos : 0) + 1;
  const bloquear = fallos >= INTENTOS_MAX;
  await env.DB.prepare('INSERT INTO intentos (ip, fallos, hasta) VALUES (?, ?, ?) ON CONFLICT(ip) DO UPDATE SET fallos = excluded.fallos, hasta = excluded.hasta')
    .bind(ip, bloquear ? 0 : fallos, bloquear ? ahora + INTENTOS_BLOQUEO_MS : 0).run();
  return { ok: false, bloqueado: bloquear };
}

export async function claveValida(env, clave, ip) {
  return (await verificarClave(env, clave, ip)).ok;
}

function noAutorizado(r, v) {
  return r({ ok: false, error: v && v.bloqueado ? 'Demasiados intentos: esperá 10 minutos' : 'No autorizado' });
}

// ---------- Invitados ----------

async function listaPublica(env) {
  const { results } = await env.DB.prepare('SELECT nombre, confirmado, tipo FROM invitados ORDER BY id').all();
  return results.map(g => ({ nombre: g.nombre, confirmado: g.confirmado === 1, tipo: g.tipo }));
}

async function buscarInvitado(env, q) {
  const consulta = normalizarTexto(q);
  if (consulta.length < BUSQUEDA_MIN_LETRAS) return [];
  const { results } = await env.DB.prepare(
    'SELECT nombre, confirmado, tipo FROM invitados WHERE instr(nombre_norm, ?) > 0 ORDER BY id LIMIT ?'
  ).bind(consulta, BUSQUEDA_MAX_RESULTADOS).all();
  return results.map(g => ({ nombre: g.nombre, confirmado: g.confirmado === 1, tipo: g.tipo }));
}

async function confirmarInvitado(env, params) {
  const nombre = normalizarTexto(params.nombre);
  if (!nombre) return { success: false };
  const restricciones = Array.isArray(params.restricciones) ? params.restricciones.map(String).join(', ').slice(0, 300) : '';
  const detalle = String(params.detalle || '').slice(0, 500);
  // Un solo UPDATE: no hace falta candado. "Pagado" pasa de AUN NO
  // CONFIRMADO (o vacío) a NO; un SI o NO que ya estuviera no se toca.
  const r = await env.DB.prepare(
    `UPDATE invitados SET confirmado = 1, fecha_confirmacion = ?, restricciones = ?, detalle = ?,
       pago = CASE WHEN pago = '' OR pago = ? THEN 'NO' ELSE pago END
     WHERE nombre_norm = ?`
  ).bind(new Date().toISOString(), restricciones, detalle, PAGO_POR_DEFECTO, nombre).run();
  return { success: r.meta.changes > 0 };
}

async function adminListarInvitados(env) {
  const { results } = await env.DB.prepare('SELECT * FROM invitados ORDER BY id').all();
  const invitados = results.map(g => ({
    fila: g.id,
    nombre: g.nombre,
    confirmado: g.confirmado === 1,
    fecha: g.confirmado === 1 ? (g.fecha_confirmacion || '') : '',
    restricciones: String(g.restricciones || '').split(/,\s*/).map(x => x.trim()).filter(Boolean),
    detalle: g.detalle,
    pago: g.pago,
    capitan: g.capitan === 1,
    tipo: g.tipo
  }));
  return { ok: true, invitados, capitanDisponible: true };
}

// La indicada si todavía tiene ese nombre y, si no, por nombre.
async function idDeInvitado(env, fila, nombreOriginal) {
  const norm = normalizarTexto(nombreOriginal);
  const id = parseInt(fila, 10) || 0;
  if (id) {
    const g = await env.DB.prepare('SELECT id FROM invitados WHERE id = ? AND nombre_norm = ?').bind(id, norm).first();
    if (g) return g.id;
  }
  const g = await env.DB.prepare('SELECT id FROM invitados WHERE nombre_norm = ?').bind(norm).first();
  return g ? g.id : 0;
}

async function adminGuardarInvitado(env, params) {
  const nombre = String(params.nombre || '').trim().slice(0, 100);
  if (!nombre) return { ok: false, error: 'Falta el nombre' };
  const norm = normalizarTexto(nombre);
  // "tipo" ya lleva el nombre de la acción: el del invitado viaja como "tipoInvitado".
  const tipo = TIPOS_INVITADO.includes(params.tipoInvitado) ? params.tipoInvitado : 'Invitado';
  // El admin puede CONFIRMAR pero no desconfirmar.
  const confirmar = params.confirmado === true;
  const restricciones = Array.isArray(params.restricciones) ? params.restricciones.map(String).join(', ').slice(0, 300) : '';
  const detalle = String(params.detalle || '').trim().slice(0, 300);
  let pago = null;
  if (params.pago !== undefined && params.pago !== null) {
    pago = String(params.pago).trim();
    if (!PAGO_VALORES.includes(pago)) return { ok: false, error: 'Valor de pago inválido' };
  }
  const capitan = typeof params.capitan === 'boolean' ? params.capitan : null;

  const esNuevo = !params.nombreOriginal;
  const id = esNuevo ? 0 : await idDeInvitado(env, params.fila, params.nombreOriginal);
  if (!esNuevo && !id) return { ok: false, error: 'No se encontró ese invitado: la lista cambió, recargá' };

  const otro = await env.DB.prepare('SELECT id FROM invitados WHERE nombre_norm = ? AND id <> ?').bind(norm, id).first();
  if (otro) return { ok: false, error: 'Ya hay un invitado con ese nombre' };

  const ahora = new Date().toISOString();
  if (esNuevo) {
    await env.DB.prepare(
      `INSERT INTO invitados (nombre, nombre_norm, confirmado, fecha_confirmacion, restricciones, detalle, pago, capitan, tipo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(nombre, norm, confirmar ? 1 : 0, confirmar ? ahora : null, restricciones, detalle,
      pago === null ? (confirmar ? 'NO' : PAGO_POR_DEFECTO) : pago, capitan ? 1 : 0, tipo).run();
    return { ok: true };
  }

  const actual = await env.DB.prepare('SELECT confirmado, pago FROM invitados WHERE id = ?').bind(id).first();
  const sentencias = [
    env.DB.prepare('UPDATE invitados SET nombre = ?, nombre_norm = ?, restricciones = ?, detalle = ?, tipo = ? WHERE id = ?')
      .bind(nombre, norm, restricciones, detalle, tipo, id)
  ];
  if (confirmar && actual.confirmado !== 1) {
    sentencias.push(env.DB.prepare('UPDATE invitados SET confirmado = 1, fecha_confirmacion = ?, pago = ? WHERE id = ?')
      .bind(ahora, pagoAlConfirmar(actual.pago), id));
  }
  if (pago !== null) sentencias.push(env.DB.prepare('UPDATE invitados SET pago = ? WHERE id = ?').bind(pago, id));
  if (capitan !== null) sentencias.push(env.DB.prepare('UPDATE invitados SET capitan = ? WHERE id = ?').bind(capitan ? 1 : 0, id));
  await env.DB.batch(sentencias);
  return { ok: true };
}

async function adminBorrarInvitado(env, params) {
  if (!params.nombreOriginal) return { ok: false, error: 'Falta el nombre' };
  const id = await idDeInvitado(env, params.fila, params.nombreOriginal);
  if (!id) return { ok: false, error: 'No se encontró ese invitado: la lista cambió, recargá' };
  await env.DB.prepare('DELETE FROM invitados WHERE id = ?').bind(id).run();
  return { ok: true };
}

// ---------- Canciones ----------

// Solo para el admin (con clave): la lista no es pública.
async function adminListarCanciones(env) {
  const { results } = await env.DB.prepare('SELECT id, cancion, fecha FROM canciones ORDER BY id').all();
  return { ok: true, canciones: results };
}

async function adminBorrarCanciones(env, params) {
  const ids = (Array.isArray(params.ids) ? params.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
  if (!ids.length) return { ok: false, error: 'No hay canciones para borrar' };
  await env.DB.batch(ids.map(id => env.DB.prepare('DELETE FROM canciones WHERE id = ?').bind(id)));
  return { ok: true, borradas: ids.length };
}

async function addCancion(env, params) {
  const cancion = String(params.cancion || '').trim().slice(0, 50);
  if (!cancion) return { success: false };
  await env.DB.prepare('INSERT INTO canciones (cancion, fecha) VALUES (?, ?)').bind(cancion, new Date().toISOString()).run();
  return { success: true };
}

// ---------- Regalo ----------

async function getRegalo(env) {
  const { results } = await env.DB.prepare('SELECT campo, valor FROM regalo').all();
  const regalo = {};
  results.forEach(f => {
    // El Sheet devolvía el monto como número.
    regalo[f.campo] = f.campo === 'Monto' && /^\d+$/.test(f.valor) ? Number(f.valor) : f.valor;
  });
  return regalo;
}

function camposRegalo(params) {
  const monto = String(params.Monto === undefined || params.Monto === null ? '' : params.Monto).replace(/\D/g, '');
  const cbu = String(params.CBU || '').replace(/\D/g, '');
  return {
    cbu,
    campos: {
      Monto: monto,
      Titular: String(params.Titular || '').trim().slice(0, 100),
      Banco: String(params.Banco || '').trim().slice(0, 100),
      CBU: cbu,
      Alias: String(params.Alias || '').trim().toUpperCase().slice(0, 50)
    }
  };
}

async function adminGuardarRegalo(env, params) {
  const { cbu, campos } = camposRegalo(params);
  if (cbu && cbu.length !== 22) return { ok: false, error: 'El CBU/CVU tiene que tener 22 dígitos' };
  await env.DB.batch(CAMPOS_REGALO.map(campo =>
    env.DB.prepare('INSERT INTO regalo (campo, valor) VALUES (?, ?) ON CONFLICT(campo) DO UPDATE SET valor = excluded.valor')
      .bind(campo, campos[campo])));
  return { ok: true };
}

// ---------- Textos ----------

async function getTextos(env) {
  const { results } = await env.DB.prepare('SELECT clave, invitado, familiar FROM textos').all();
  const textos = {};
  results.forEach(t => {
    if (t.invitado || t.familiar) textos[t.clave] = { i: t.invitado, f: t.familiar };
  });
  return { ok: true, textos };
}

// cambios: [{ clave, i, f }]. "" = volver al original; los dos vacíos borran la fila.
async function adminGuardarTextos(env, params) {
  const cambios = Array.isArray(params.cambios) ? params.cambios : null;
  if (!cambios) return { ok: false, error: 'Faltan los cambios' };
  if (cambios.length > TEXTOS_MAX_CAMBIOS) return { ok: false, error: 'Demasiados cambios juntos' };
  for (const c of cambios) {
    if (!c || !CLAVE_TEXTO.test(String(c.clave || ''))) return { ok: false, error: 'Clave de texto inválida' };
  }
  if (!cambios.length) return { ok: true };
  await env.DB.batch(cambios.map(c => {
    const inv = limpiarTexto(c.i);
    const fam = limpiarTexto(c.f);
    if (!inv && !fam) return env.DB.prepare('DELETE FROM textos WHERE clave = ?').bind(String(c.clave));
    return env.DB.prepare('INSERT INTO textos (clave, invitado, familiar) VALUES (?, ?, ?) ON CONFLICT(clave) DO UPDATE SET invitado = excluded.invitado, familiar = excluded.familiar')
      .bind(String(c.clave), inv, fam);
  }));
  return { ok: true };
}

// ---------- Modo del sitio y galería ----------

async function getModoIndex(env) {
  const v = String(await leerConfig(env, 'ModoIndex') || '').trim().toLowerCase();
  return MODOS_INDEX_VALIDOS.includes(v) ? v : 'invitacion';
}

// Álbumes que se ven en la galería. Sin fila propia, un álbum sigue lo que
// diga "GaleriaVisible" (el interruptor de antes, que valía para todo).
async function albumesVisibles(env) {
  const { results } = await env.DB.prepare("SELECT clave, valor FROM config WHERE clave LIKE 'AlbumVisible.%' OR clave = 'GaleriaVisible'").all();
  const m = new Map(results.map(r => [r.clave, String(r.valor).trim().toLowerCase()]));
  const general = m.has('GaleriaVisible') ? m.get('GaleriaVisible') !== 'false' : true;
  return ALBUMES.filter(a => (m.has('AlbumVisible.' + a) ? m.get('AlbumVisible.' + a) !== 'false' : general));
}

// ---------- Importar invitados desde un CSV (admin) ----------
// Solo agrega: los nombres que ya están se saltean (no se pisa nada).

async function adminImportarInvitados(env, params) {
  const lista = Array.isArray(params.invitados) ? params.invitados : null;
  if (!lista || !lista.length) return { ok: false, error: 'No llegó ningún invitado' };
  if (lista.length > IMPORTAR_MAX) return { ok: false, error: 'Son demasiados juntos (máximo ' + IMPORTAR_MAX + ')' };
  const { results } = await env.DB.prepare('SELECT nombre_norm FROM invitados').all();
  const existentes = new Set(results.map(r => r.nombre_norm));
  const repetidos = [];
  const sentencias = [];
  lista.forEach(g => {
    const nombre = String((g && g.nombre) || '').trim().slice(0, 100);
    const norm = normalizarTexto(nombre);
    if (!norm) return;
    if (existentes.has(norm)) { repetidos.push(nombre); return; }
    existentes.add(norm);
    const tipo = TIPOS_INVITADO.includes(g.tipo) ? g.tipo : 'Invitado';
    sentencias.push(env.DB.prepare('INSERT INTO invitados (nombre, nombre_norm, tipo, capitan) VALUES (?, ?, ?, ?)')
      .bind(nombre, norm, tipo, g.capitan === true ? 1 : 0));
  });
  if (sentencias.length) await env.DB.batch(sentencias);
  return { ok: true, agregados: sentencias.length, repetidos };
}

async function adminCambiarClave(env, params) {
  const nueva = String(params.nueva || '').trim();
  if (!/^\d{4}$/.test(nueva)) return { ok: false, error: 'La clave tiene que tener 4 números' };
  await guardarConfig(env, 'ClaveHash', await hashClave(env, nueva)).run();
  return { ok: true };
}

export async function getGaleriaSubida(env) {
  const v = await leerConfig(env, 'GaleriaSubida');
  return String(v == null ? 'true' : v).trim().toLowerCase() !== 'false';
}

// ---------- Router de /api ----------

export async function manejarApi(request, env, url, responder) {
  const ip = request.headers.get('CF-Connecting-IP');
  const r = data => responder(request, data);

  if (request.method === 'GET') {
    const p = url.searchParams;
    const tipo = p.get('tipo') || 'invitados';
    if (tipo === 'regalo') return r(await getRegalo(env));
    if (tipo === 'verificarClave') {
      const v = await verificarClave(env, p.get('clave'), ip);
      return r(v.bloqueado ? { ok: false, bloqueado: true, error: 'Demasiados intentos: esperá 10 minutos' } : { ok: v.ok });
    }
    if (tipo === 'modoIndex') return r({ modo: await getModoIndex(env) });
    if (tipo === 'galeriaVisible') {
      const albumes = await albumesVisibles(env);
      return r({ visible: albumes.length > 0, albumes, subida: await getGaleriaSubida(env) });
    }
    if (tipo === 'buscarInvitado') return r(await buscarInvitado(env, p.get('q')));
    if (tipo === 'textos') return r(await getTextos(env));
    // La lista completa solo con la clave de admin.
    if (!(await claveValida(env, p.get('clave'), ip))) return r([]);
    return r(await listaPublica(env));
  }

  if (request.method !== 'POST') return r({ ok: false, error: 'Método no permitido' });

  let params;
  try {
    params = JSON.parse(await request.text());
  } catch (err) {
    return r({ ok: false, error: 'Formato inválido' });
  }
  if (!params || typeof params !== 'object') return r({ ok: false, error: 'Formato inválido' });

  if (params.tipo === 'cancion') return r(await addCancion(env, params));

  const ADMIN = {
    setModoIndex: async () => {
      const modo = MODOS_INDEX_VALIDOS.includes(params.modo) ? params.modo : 'invitacion';
      await guardarConfig(env, 'ModoIndex', modo).run();
      return { ok: true };
    },
    // El de antes: muestra u oculta todos los álbumes juntos.
    setGaleriaVisible: async () => {
      const visible = params.visible !== false && params.visible !== 'false';
      await env.DB.batch([guardarConfig(env, 'GaleriaVisible', String(visible))]
        .concat(ALBUMES.map(a => guardarConfig(env, 'AlbumVisible.' + a, String(visible)))));
      return { ok: true };
    },
    setAlbumVisible: async () => {
      if (!ALBUMES.includes(params.album)) return { ok: false, error: 'Álbum inválido' };
      const visible = params.visible !== false && params.visible !== 'false';
      await guardarConfig(env, 'AlbumVisible.' + params.album, String(visible)).run();
      return { ok: true };
    },
    // Subir fotos y mensajes: false = modo álbum (después de la fiesta).
    setGaleriaSubida: async () => {
      const subida = params.subida !== false && params.subida !== 'false';
      await guardarConfig(env, 'GaleriaSubida', String(subida)).run();
      return { ok: true };
    },
    adminCambiarClave: () => adminCambiarClave(env, params),
    adminImportarInvitados: () => adminImportarInvitados(env, params),
    adminListarInvitados: () => adminListarInvitados(env),
    adminGuardarInvitado: () => adminGuardarInvitado(env, params),
    adminBorrarInvitado: () => adminBorrarInvitado(env, params),
    adminGuardarRegalo: () => adminGuardarRegalo(env, params),
    adminGuardarTextos: () => adminGuardarTextos(env, params),
    adminListarCanciones: () => adminListarCanciones(env),
    adminBorrarCanciones: () => adminBorrarCanciones(env, params),
  };
  if (Object.prototype.hasOwnProperty.call(ADMIN, params.tipo)) {
    const v = await verificarClave(env, params.clave, ip);
    if (!v.ok) return noAutorizado(r, v);
    try {
      return r(await ADMIN[params.tipo]());
    } catch (err) {
      if (/UNIQUE/i.test(String(err && err.message))) return r({ ok: false, error: 'Ya hay un invitado con ese nombre' });
      throw err;
    }
  }

  return r(await confirmarInvitado(env, params));
}
