-- Fotos y mensajes ocultos o reportados (ver src/moderacion.js).
-- tipo: 'foto' | 'mensaje'; id: el mismo id del Worker/R2.

CREATE TABLE moderacion (
  tipo   TEXT    NOT NULL,
  id     TEXT    NOT NULL,
  oculta INTEGER NOT NULL DEFAULT 0,
  -- 'admin' si la ocultó el admin, 'reportes' si se ocultó sola por reportes.
  por    TEXT    NOT NULL DEFAULT '',
  fecha  TEXT,
  PRIMARY KEY (tipo, id)
);

-- Un reporte por IP y foto: se ocultan solas al llegar a varias IPs distintas.
CREATE TABLE reportes (
  tipo  TEXT    NOT NULL,
  id    TEXT    NOT NULL,
  ip    TEXT    NOT NULL,
  fecha INTEGER NOT NULL,                       -- ms
  PRIMARY KEY (tipo, id, ip)
);
CREATE INDEX reportes_por_ip ON reportes (ip, fecha);
