-- Datos que antes vivían en el Google Sheet (ver src/datos.js).
-- Una migración que ya se aplicó en Cloudflare no se edita: los cambios van
-- en un archivo nuevo (0002_..., 0003_...).

-- Pestaña "Invitados". El id reemplaza al número de fila del Sheet.
CREATE TABLE invitados (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre             TEXT    NOT NULL,
  -- Minúsculas y sin acentos: para buscar ("jose" encuentra a "José") y
  -- para que no haya dos invitados con el mismo nombre (la confirmación
  -- busca por nombre).
  nombre_norm        TEXT    NOT NULL UNIQUE,
  confirmado         INTEGER NOT NULL DEFAULT 0,
  fecha_confirmacion TEXT,                       -- ISO 8601
  restricciones      TEXT    NOT NULL DEFAULT '', -- separadas por ", "
  detalle            TEXT    NOT NULL DEFAULT '',
  pago               TEXT    NOT NULL DEFAULT 'AUN NO CONFIRMADO', -- SI | NO | AUN NO CONFIRMADO
  capitan            INTEGER NOT NULL DEFAULT 0,
  tipo               TEXT    NOT NULL DEFAULT 'Invitado'           -- Familiar | Invitado
);

-- Pestaña "Canciones".
CREATE TABLE canciones (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  cancion TEXT NOT NULL,
  fecha   TEXT                                  -- ISO 8601 (vacía en las importadas)
);

-- Pestaña "Regalo": Monto, Titular, Banco, CBU, Alias.
CREATE TABLE regalo (
  campo TEXT PRIMARY KEY,
  valor TEXT NOT NULL DEFAULT ''
);

-- Pestaña "Textos": solo los textos modificados desde el admin.
CREATE TABLE textos (
  clave    TEXT PRIMARY KEY,
  invitado TEXT NOT NULL DEFAULT '',
  familiar TEXT NOT NULL DEFAULT ''
);

-- Pestaña "Config": ModoIndex, GaleriaVisible y la clave del admin, que se
-- guarda como hash (ClaveHash), nunca tal cual.
CREATE TABLE config (
  clave TEXT PRIMARY KEY,
  valor TEXT NOT NULL
);

-- Intentos fallidos de la clave del admin, por IP: con 5 seguidos se
-- bloquea esa IP unos minutos.
CREATE TABLE intentos (
  ip    TEXT PRIMARY KEY,
  fallos INTEGER NOT NULL DEFAULT 0,
  hasta  INTEGER NOT NULL DEFAULT 0              -- ms; 0 = sin bloqueo
);
