-- Grupos familiares, menores y pases de ingreso con QR (ver src/pases.js).
--
-- - Un grupo familiar tiene un solo pase: /pase/?c=<codigo>. El código es
--   aleatorio (no el id) para que nadie pueda ir probando números.
-- - Los mayores del grupo confirman por los menores desde la invitación.
-- - ingresos: quién ya entró a la fiesta (lo marca el rol «puerta»).

CREATE TABLE grupos (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT    NOT NULL,
  codigo TEXT    NOT NULL UNIQUE
);

ALTER TABLE invitados ADD COLUMN grupo_id INTEGER;
ALTER TABLE invitados ADD COLUMN menor    INTEGER NOT NULL DEFAULT 0;
CREATE INDEX invitados_por_grupo ON invitados (grupo_id);

CREATE TABLE ingresos (
  invitado_id INTEGER PRIMARY KEY,
  fecha       TEXT    NOT NULL                 -- ISO 8601
);
