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
// rol 'puerta': vale la clave de la puerta (ClavePuertaHash) o la del admin.
export async function verificarClave(env, clave, ip, rol) {
  clave = String(clave || '').trim();
  ip = ip || 'desconocida';
  const ahora = Date.now();
  const intento = await env.DB.prepare('SELECT fallos, hasta FROM intentos WHERE ip = ?').bind(ip).first();
  if (intento && intento.hasta > ahora) return { ok: false, bloqueado: true };
  if (!clave) return { ok: false, bloqueado: false };

  const hash = await hashClave(env, clave);
  const claves = rol === 'puerta' ? ['ClaveHash', 'ClavePuertaHash'] : ['ClaveHash'];
  let ok = false;
  for (const k of claves) {
    const guardada = await leerConfig(env, k);
    if (guardada && igualesSinFiltrar(hash, guardada)) ok = true;
  }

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

// ---------- Menús ----------
// Las opciones que elige cada invitado al confirmar (como en Convite). Se
// editan desde el admin (Invitados → Menús) y quedan en config.Menus.
// soloMenores: solo se ofrece a los menores (p. ej. «Infantil»).
const MENUS_POR_DEFECTO = [
  { nombre: 'Menú estándar', soloMenores: false },
  { nombre: 'Sin TACC', soloMenores: false },
  { nombre: 'Vegetariano', soloMenores: false },
  { nombre: 'Vegano', soloMenores: false },
  { nombre: 'Infantil', soloMenores: true }
];
const MENUS_MAX = 15;

async function getMenus(env) {
  try {
    const m = JSON.parse(await leerConfig(env, 'Menus'));
    if (Array.isArray(m) && m.length) return m;
  } catch (err) {}
  return MENUS_POR_DEFECTO;
}

// params.menus: [{ nombre, soloMenores }]; params.renombres: [{ de, a }],
// para pasar a los que ya eligieron una opción al nombre nuevo.
async function adminGuardarMenus(env, params) {
  if (!Array.isArray(params.menus)) return { ok: false, error: 'Faltan las opciones' };
  const menus = params.menus.map(m => ({
    nombre: String((m && m.nombre) || '').replace(/[,\s]+/g, ' ').trim().slice(0, 40),
    soloMenores: !!(m && m.soloMenores)
  })).filter(m => m.nombre);
  if (!menus.length) return { ok: false, error: 'Tiene que haber al menos una opción' };
  if (menus.length > MENUS_MAX) return { ok: false, error: 'Como máximo ' + MENUS_MAX + ' opciones' };
  const vistos = new Set();
  for (const m of menus) {
    const k = normalizarTexto(m.nombre);
    if (vistos.has(k)) return { ok: false, error: 'La opción «' + m.nombre + '» está repetida' };
    vistos.add(k);
  }
  if (!menus.some(m => !m.soloMenores)) return { ok: false, error: 'Tiene que haber al menos una opción para mayores' };
  const nombres = new Set(menus.map(m => m.nombre));
  const renombres = (Array.isArray(params.renombres) ? params.renombres : [])
    .map(r => ({ de: String((r && r.de) || '').trim(), a: String((r && r.a) || '').replace(/[,\s]+/g, ' ').trim().slice(0, 40) }))
    .filter(r => r.de && r.a && r.de !== r.a && nombres.has(r.a)).slice(0, MENUS_MAX);
  const res = await env.DB.batch([guardarConfig(env, 'Menus', JSON.stringify(menus))].concat(
    renombres.map(r => env.DB.prepare('UPDATE invitados SET restricciones = ? WHERE restricciones = ?').bind(r.a, r.de))));
  const cambiados = res.slice(1).reduce((t, x) => t + x.meta.changes, 0);
  return { ok: true, menus, cambiados };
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
    `SELECT i.nombre, i.confirmado, i.tipo, i.menor,
       (SELECT COUNT(*) FROM invitados m WHERE i.grupo_id IS NOT NULL AND m.grupo_id = i.grupo_id AND m.menor = 0) AS mayores
     FROM invitados i WHERE instr(i.nombre_norm, ?) > 0 ORDER BY i.id LIMIT ?`
  ).bind(consulta, BUSQUEDA_MAX_RESULTADOS).all();
  // porFamilia: es menor y en su grupo hay mayores que confirman por él.
  return results.map(g => ({ nombre: g.nombre, confirmado: g.confirmado === 1, tipo: g.tipo, menor: g.menor === 1, porFamilia: g.menor === 1 && g.mayores > 0 }));
}

// Los menores de un grupo con mayores no se confirman solos: los confirma
// un mayor de su grupo. Un mayor confirma también a cualquier otro
// integrante de su grupo (params.familia: [{ nombre, menu, detalle }]).
// El menú se guarda en «restricciones» y la aclaración en «detalle».
const menuDe = v => Array.isArray(v) ? v.map(String).join(', ').slice(0, 300) : String(v || '').slice(0, 300);
async function confirmarInvitado(env, params) {
  const nombre = normalizarTexto(params.nombre);
  if (!nombre) return { success: false };
  const quien = await env.DB.prepare('SELECT id, nombre, grupo_id, menor, confirmado FROM invitados WHERE nombre_norm = ?').bind(nombre).first();
  if (!quien) return { success: false };
  if (quien.menor === 1 && quien.grupo_id != null) {
    const mayores = await env.DB.prepare('SELECT COUNT(*) AS n FROM invitados WHERE grupo_id = ? AND menor = 0').bind(quien.grupo_id).first();
    if (mayores.n > 0) return { success: false, porFamilia: true };
  }
  const restricciones = menuDe(params.menu != null ? params.menu : params.restricciones);
  const detalle = String(params.detalle || '').slice(0, 500);
  // Un solo UPDATE: no hace falta candado. "Pagado" pasa de AUN NO
  // CONFIRMADO (o vacío) a NO; un SI o NO que ya estuviera no se toca.
  const r = await env.DB.prepare(
    `UPDATE invitados SET confirmado = 1, fecha_confirmacion = ?, restricciones = ?, detalle = ?,
       pago = CASE WHEN pago = '' OR pago = ? THEN 'NO' ELSE pago END
     WHERE nombre_norm = ?`
  ).bind(new Date().toISOString(), restricciones, detalle, PAGO_POR_DEFECTO, nombre).run();
  // params.menores (solo nombres) es lo que mandaba la versión anterior de la página.
  const pedidos = (Array.isArray(params.familia) ? params.familia
    : Array.isArray(params.menores) ? params.menores.map(n => ({ nombre: n })) : [])
    .filter(f => f && typeof f === 'object')
    .map(f => ({ norm: normalizarTexto(f.nombre), menu: menuDe(f.menu), detalle: String(f.detalle || '').slice(0, 500) }))
    .filter(f => f.norm && f.norm !== nombre).slice(0, 30);
  let familia = 0;
  if (r.meta.changes > 0 && quien.menor === 0 && quien.grupo_id != null && pedidos.length) {
    // Solo integrantes de SU grupo que todavía no confirmaron (confirmar no se deshace).
    const ahora = new Date().toISOString();
    const res = await env.DB.batch(pedidos.map(f => env.DB.prepare(
      `UPDATE invitados SET confirmado = 1, fecha_confirmacion = ?, restricciones = ?, detalle = ?,
         pago = CASE WHEN pago = '' OR pago = ? THEN 'NO' ELSE pago END
       WHERE nombre_norm = ? AND grupo_id = ? AND confirmado = 0`
    ).bind(ahora, f.menu, f.detalle, PAGO_POR_DEFECTO, f.norm, quien.grupo_id)));
    familia = res.reduce((t, x) => t + x.meta.changes, 0);
  }
  // El pase del grupo, para mostrarlo apenas confirma. Solo si esta vez se
  // confirmó a alguien nuevo: volver a «confirmar» un nombre ya confirmado
  // no entrega el pase (si no, cualquiera que sepa un nombre lo obtendría).
  // Quien va solo (sin grupo) recibe su pase individual, como «Crear pase»
  // del admin.
  let pase = null;
  if (r.meta.changes > 0 && (quien.confirmado !== 1 || familia > 0)) {
    if (quien.grupo_id != null) {
      const g = await env.DB.prepare('SELECT codigo FROM grupos WHERE id = ?').bind(quien.grupo_id).first();
      if (g) pase = g.codigo;
    } else {
      pase = await crearPaseIndividual(env, quien);
    }
  }
  return { success: r.meta.changes > 0, familia, menores: familia, pase };
}

// El resto del grupo de un mayor (para confirmar por ellos). Un menor no
// confirma por nadie.
async function familiaDe(env, nombre) {
  const norm = normalizarTexto(nombre);
  const quien = await env.DB.prepare('SELECT grupo_id, menor FROM invitados WHERE nombre_norm = ?').bind(norm).first();
  if (!quien || quien.menor === 1 || quien.grupo_id == null) return { familia: [], menores: [] };
  const { results } = await env.DB.prepare(
    'SELECT nombre, menor, confirmado, restricciones FROM invitados WHERE grupo_id = ? AND nombre_norm != ? ORDER BY menor, nombre'
  ).bind(quien.grupo_id, norm).all();
  // A los que ya confirmaron se les muestra el menú elegido (solo a su familia).
  const familia = results.map(m => ({ nombre: m.nombre, menor: m.menor === 1, confirmado: m.confirmado === 1,
    menu: m.confirmado === 1 ? (m.restricciones || '') : '' }));
  return { familia, menores: familia.filter(m => m.menor) };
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
    tipo: g.tipo,
    grupo: g.grupo_id,
    menor: g.menor === 1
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

// Deshacer una confirmación (se equivocó, avisó que no viene, la confirmaron
// por error). Vuelve a «pendiente»: puede confirmar de nuevo desde la
// invitación. Si «Pagado» estaba en NO vuelve a AUN NO CONFIRMADO; si ya
// pagó, se respeta. El menú queda guardado por si vuelve a confirmar.
async function adminDesconfirmarInvitado(env, params) {
  const id = await idDeInvitado(env, params.fila, params.nombre);
  if (!id) return { ok: false, error: 'No se encontró ese invitado: la lista cambió, recargá' };
  await env.DB.batch([
    env.DB.prepare(`UPDATE invitados SET confirmado = 0, fecha_confirmacion = NULL,
      pago = CASE WHEN pago = 'NO' THEN ? ELSE pago END WHERE id = ?`).bind(PAGO_POR_DEFECTO, id),
    env.DB.prepare('DELETE FROM ingresos WHERE invitado_id = ?').bind(id)
  ]);
  return { ok: true };
}

async function adminGuardarInvitado(env, params) {
  const nombre = String(params.nombre || '').trim().slice(0, 100);
  if (!nombre) return { ok: false, error: 'Falta el nombre' };
  const norm = normalizarTexto(nombre);
  // "tipo" ya lleva el nombre de la acción: el del invitado viaja como "tipoInvitado".
  const tipo = TIPOS_INVITADO.includes(params.tipoInvitado) ? params.tipoInvitado : 'Invitado';
  // Confirmar viaja acá; desconfirmar es aparte (adminDesconfirmarInvitado).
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
  await env.DB.batch([
    env.DB.prepare('DELETE FROM invitados WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM ingresos WHERE invitado_id = ?').bind(id)
  ]);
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

// ---------- Grupos familiares y pases de ingreso ----------
// Un pase por grupo: /pase/?c=<codigo>. Muestra solo a los confirmados.

const GRUPO_MAX_MIEMBROS = 30;

function nuevoCodigo() {
  const letras = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(12));
  return [...b].map(x => letras[x % letras.length]).join('');
}

async function getPase(env, codigo) {
  codigo = String(codigo || '').trim();
  if (!/^[A-Za-z0-9]{8,20}$/.test(codigo)) return { ok: false, error: 'Pase inválido' };
  const grupo = await env.DB.prepare('SELECT id, nombre FROM grupos WHERE codigo = ?').bind(codigo).first();
  if (!grupo) return { ok: false, error: 'Pase inválido' };
  const { results } = await env.DB.prepare('SELECT nombre, menor FROM invitados WHERE grupo_id = ? AND confirmado = 1 ORDER BY menor, nombre')
    .bind(grupo.id).all();
  return { ok: true, grupo: grupo.nombre, personas: results.map(p => ({ nombre: p.nombre, menor: p.menor === 1 })) };
}

// Grupo de 1 para alguien sin grupo. Si mientras tanto lo sumaron a otro
// grupo, se descarta el nuevo y se usa el que tiene.
async function crearPaseIndividual(env, quien) {
  const codigo = nuevoCodigo();
  const g = await env.DB.prepare('INSERT INTO grupos (nombre, codigo) VALUES (?, ?)').bind(String(quien.nombre).slice(0, 60), codigo).run();
  const id = g.meta.last_row_id;
  const u = await env.DB.prepare('UPDATE invitados SET grupo_id = ? WHERE id = ? AND grupo_id IS NULL').bind(id, quien.id).run();
  if (u.meta.changes) return codigo;
  await env.DB.prepare('DELETE FROM grupos WHERE id = ?').bind(id).run();
  const otro = await env.DB.prepare('SELECT gr.codigo FROM invitados i JOIN grupos gr ON gr.id = i.grupo_id WHERE i.id = ?').bind(quien.id).first();
  return otro ? otro.codigo : null;
}

async function adminListarGrupos(env) {
  const { results } = await env.DB.prepare('SELECT id, nombre, codigo, enviado FROM grupos ORDER BY nombre').all();
  return { ok: true, grupos: results };
}

// Control de a quién ya se le mandó el pase: { id, enviado: true|false }.
async function adminMarcarPaseEnviado(env, params) {
  const id = Number(params.id);
  if (!Number.isInteger(id)) return { ok: false, error: 'Falta el grupo' };
  const enviado = params.enviado === true ? new Date().toISOString() : null;
  const r = await env.DB.prepare('UPDATE grupos SET enviado = ? WHERE id = ?').bind(enviado, id).run();
  return r.meta.changes ? { ok: true, enviado } : { ok: false, error: 'Ese grupo ya no existe: recargá' };
}

// { id (vacío = nuevo), nombre, miembros: [{ fila, menor }] }. Los que
// estaban en el grupo y ya no vienen quedan sin grupo.
async function adminGuardarGrupo(env, params) {
  const nombre = String(params.nombre || '').trim().slice(0, 60);
  if (!nombre) return { ok: false, error: 'Falta el nombre del grupo' };
  const miembros = Array.isArray(params.miembros) ? params.miembros : [];
  if (miembros.length > GRUPO_MAX_MIEMBROS) return { ok: false, error: 'Son demasiadas personas para un grupo' };
  const ids = miembros.map(m => Number(m && m.fila)).filter(Number.isInteger);
  if (!ids.length) return { ok: false, error: 'El grupo no tiene a nadie' };

  let id = Number(params.id) || null;
  let codigo;
  if (id) {
    const g = await env.DB.prepare('SELECT codigo FROM grupos WHERE id = ?').bind(id).first();
    if (!g) return { ok: false, error: 'Ese grupo ya no existe: recargá' };
    codigo = g.codigo;
    await env.DB.prepare('UPDATE grupos SET nombre = ? WHERE id = ?').bind(nombre, id).run();
  } else {
    codigo = nuevoCodigo();
    const r = await env.DB.prepare('INSERT INTO grupos (nombre, codigo) VALUES (?, ?)').bind(nombre, codigo).run();
    id = r.meta.last_row_id;
  }
  const sentencias = [env.DB.prepare('UPDATE invitados SET grupo_id = NULL WHERE grupo_id = ?').bind(id)];
  miembros.forEach(m => {
    const fila = Number(m && m.fila);
    if (Number.isInteger(fila)) sentencias.push(env.DB.prepare('UPDATE invitados SET grupo_id = ?, menor = ? WHERE id = ?').bind(id, m.menor === true ? 1 : 0, fila));
  });
  await env.DB.batch(sentencias);
  // Si alguien venía de otro grupo, ese grupo pudo quedar vacío: se borra.
  await env.DB.prepare('DELETE FROM grupos WHERE id NOT IN (SELECT DISTINCT grupo_id FROM invitados WHERE grupo_id IS NOT NULL)').run();
  return { ok: true, id, codigo };
}

async function adminBorrarGrupo(env, params) {
  const id = Number(params.id);
  if (!Number.isInteger(id)) return { ok: false, error: 'Falta el grupo' };
  await env.DB.batch([
    env.DB.prepare('UPDATE invitados SET grupo_id = NULL WHERE grupo_id = ?').bind(id),
    env.DB.prepare('DELETE FROM grupos WHERE id = ?').bind(id)
  ]);
  return { ok: true };
}

// Si un pase se reenvió a quien no debía: el link viejo deja de andar.
async function adminNuevoCodigoGrupo(env, params) {
  const id = Number(params.id);
  const codigo = nuevoCodigo();
  const r = await env.DB.prepare('UPDATE grupos SET codigo = ?, enviado = NULL WHERE id = ?').bind(codigo, id).run();
  return r.meta.changes ? { ok: true, codigo } : { ok: false, error: 'Ese grupo ya no existe: recargá' };
}

async function adminCambiarClavePuerta(env, params) {
  const nueva = String(params.nueva || '').trim();
  if (!/^\d{4}$/.test(nueva)) return { ok: false, error: 'La clave tiene que tener 4 números' };
  const hash = await hashClave(env, nueva);
  const admin = await leerConfig(env, 'ClaveHash');
  if (admin && igualesSinFiltrar(hash, admin)) return { ok: false, error: 'Tiene que ser distinta de la clave del panel' };
  await guardarConfig(env, 'ClavePuertaHash', hash).run();
  return { ok: true };
}

async function adminEstadoPuerta(env) {
  return { ok: true, tieneClave: !!(await leerConfig(env, 'ClavePuertaHash')) };
}

async function puertaPase(env, params) {
  const codigo = String(params.c || '').trim();
  const grupo = await env.DB.prepare('SELECT id, nombre FROM grupos WHERE codigo = ?').bind(codigo).first();
  if (!grupo) return { ok: false, error: 'Pase inválido' };
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.nombre, i.menor, g.fecha AS ingreso FROM invitados i LEFT JOIN ingresos g ON g.invitado_id = i.id
     WHERE i.grupo_id = ? AND i.confirmado = 1 ORDER BY i.menor, i.nombre`
  ).bind(grupo.id).all();
  return { ok: true, grupo: grupo.nombre, personas: results.map(p => ({ id: p.id, nombre: p.nombre, menor: p.menor === 1, ingreso: p.ingreso || null })) };
}

// { ids, ingreso: true | false }. Solo confirmados.
async function puertaIngreso(env, params) {
  const ids = (Array.isArray(params.ids) ? params.ids : []).map(Number).filter(Number.isInteger).slice(0, GRUPO_MAX_MIEMBROS);
  if (!ids.length) return { ok: false, error: 'No hay a quién marcar' };
  const ahora = new Date().toISOString();
  await env.DB.batch(ids.map(id => params.ingreso === false
    ? env.DB.prepare('DELETE FROM ingresos WHERE invitado_id = ?').bind(id)
    : env.DB.prepare('INSERT OR IGNORE INTO ingresos (invitado_id, fecha) SELECT id, ? FROM invitados WHERE id = ? AND confirmado = 1').bind(ahora, id)));
  return { ok: true, fecha: ahora };
}

// Todos los confirmados, para buscar por nombre en la puerta.
async function puertaResumen(env) {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.nombre, i.menor, gr.nombre AS grupo, gr.codigo, g.fecha AS ingreso
     FROM invitados i LEFT JOIN ingresos g ON g.invitado_id = i.id LEFT JOIN grupos gr ON gr.id = i.grupo_id
     WHERE i.confirmado = 1 ORDER BY i.nombre`
  ).all();
  return {
    ok: true,
    personas: results.map(p => ({ id: p.id, nombre: p.nombre, menor: p.menor === 1, grupo: p.grupo || null, codigo: p.codigo || null, ingreso: p.ingreso || null }))
  };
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
    if (tipo === 'menus') return r({ ok: true, menus: await getMenus(env) });
    if (tipo === 'familiaDe' || tipo === 'menoresDe') return r(await familiaDe(env, p.get('nombre')));
    if (tipo === 'pase') return r(await getPase(env, p.get('c')));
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
    adminDesconfirmarInvitado: () => adminDesconfirmarInvitado(env, params),
    adminGuardarRegalo: () => adminGuardarRegalo(env, params),
    adminGuardarTextos: () => adminGuardarTextos(env, params),
    adminListarCanciones: () => adminListarCanciones(env),
    adminGuardarMenus: () => adminGuardarMenus(env, params),
    adminListarGrupos: () => adminListarGrupos(env),
    adminGuardarGrupo: () => adminGuardarGrupo(env, params),
    adminBorrarGrupo: () => adminBorrarGrupo(env, params),
    adminNuevoCodigoGrupo: () => adminNuevoCodigoGrupo(env, params),
    adminMarcarPaseEnviado: () => adminMarcarPaseEnviado(env, params),
    adminCambiarClavePuerta: () => adminCambiarClavePuerta(env, params),
    adminEstadoPuerta: () => adminEstadoPuerta(env),
    adminBorrarCanciones: () => adminBorrarCanciones(env, params),
  };
  // Rol «puerta» (el día de la boda): ver pases y marcar quién entró.
  const PUERTA = {
    puertaVerificar: async () => ({ ok: true }),
    puertaPase: () => puertaPase(env, params),
    puertaIngreso: () => puertaIngreso(env, params),
    puertaResumen: () => puertaResumen(env),
  };
  if (Object.prototype.hasOwnProperty.call(PUERTA, params.tipo)) {
    const v = await verificarClave(env, params.clave, ip, 'puerta');
    if (!v.ok) return noAutorizado(r, v);
    return r(await PUERTA[params.tipo]());
  }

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
