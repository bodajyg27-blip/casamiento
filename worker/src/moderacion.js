// Ocultar y reportar fotos y mensajes (tablas moderacion y reportes de D1).
//
// - Una foto o mensaje oculto no aparece en los listados públicos (/fotos,
//   /mensajes): ni en la galería ni en la TV. El archivo sigue en R2 y el
//   admin lo puede volver a mostrar.
// - Cualquier invitado puede reportar una foto desde la galería. Con
//   REPORTES_PARA_OCULTAR reportes de IPs distintas se oculta sola, así no
//   hace falta que alguien esté mirando el admin en plena fiesta.
// - Volver a mostrar una foto borra sus reportes (si no, el próximo la
//   volvería a ocultar).

export const REPORTES_PARA_OCULTAR = 3;
const REPORTES_POR_IP_DIA = 30;
const TIPOS = ['foto', 'mensaje'];

export function tipoValido(tipo) {
  return TIPOS.includes(tipo);
}

// { ocultas: Set("foto:<id>"), reportes: Map("foto:<id>" → n) }
export async function estadoModeracion(env) {
  const [ocultas, reportes] = await env.DB.batch([
    env.DB.prepare('SELECT tipo, id, por FROM moderacion WHERE oculta = 1'),
    env.DB.prepare('SELECT tipo, id, COUNT(*) AS n FROM reportes GROUP BY tipo, id')
  ]);
  return {
    ocultas: new Map(ocultas.results.map(o => [o.tipo + ':' + o.id, o.por])),
    reportes: new Map(reportes.results.map(r => [r.tipo + ':' + r.id, r.n]))
  };
}

export async function reportar(env, tipo, id, ip) {
  ip = ip || 'desconocida';
  const ahora = Date.now();
  const recientes = await env.DB.prepare('SELECT COUNT(*) AS n FROM reportes WHERE ip = ? AND fecha > ?')
    .bind(ip, ahora - 24 * 3600 * 1000).first();
  if (recientes.n >= REPORTES_POR_IP_DIA) return { ok: false, error: 'Demasiados reportes por hoy' };

  await env.DB.prepare('INSERT OR IGNORE INTO reportes (tipo, id, ip, fecha) VALUES (?, ?, ?, ?)').bind(tipo, id, ip, ahora).run();
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM reportes WHERE tipo = ? AND id = ?').bind(tipo, id).first();
  let oculta = false;
  if (total.n >= REPORTES_PARA_OCULTAR) {
    // Si el admin ya la había decidido (oculta o mostrada a propósito con
    // reportes borrados), esto solo pasa con reportes nuevos.
    await env.DB.prepare(
      `INSERT INTO moderacion (tipo, id, oculta, por, fecha) VALUES (?, ?, 1, 'reportes', ?)
       ON CONFLICT(tipo, id) DO UPDATE SET oculta = 1, por = CASE WHEN oculta = 1 THEN por ELSE 'reportes' END, fecha = excluded.fecha`
    ).bind(tipo, id, new Date().toISOString()).run();
    oculta = true;
  }
  return { ok: true, oculta };
}

// ids: hasta 200 de un mismo tipo.
export async function ocultar(env, tipo, ids, oculta) {
  const ahora = new Date().toISOString();
  const sentencias = [];
  ids.forEach(id => {
    if (oculta) {
      sentencias.push(env.DB.prepare(
        `INSERT INTO moderacion (tipo, id, oculta, por, fecha) VALUES (?, ?, 1, 'admin', ?)
         ON CONFLICT(tipo, id) DO UPDATE SET oculta = 1, por = 'admin', fecha = excluded.fecha`
      ).bind(tipo, id, ahora));
    } else {
      sentencias.push(env.DB.prepare('DELETE FROM moderacion WHERE tipo = ? AND id = ?').bind(tipo, id));
      sentencias.push(env.DB.prepare('DELETE FROM reportes WHERE tipo = ? AND id = ?').bind(tipo, id));
    }
  });
  if (sentencias.length) await env.DB.batch(sentencias);
}

// Al borrar el archivo, que no quede su rastro.
export async function olvidarModeracion(env, tipo, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM moderacion WHERE tipo = ? AND id = ?').bind(tipo, id),
    env.DB.prepare('DELETE FROM reportes WHERE tipo = ? AND id = ?').bind(tipo, id)
  ]);
}
