-- Álbum de cada foto de la galería (ver ALBUMES en src/datos.js).
-- Una foto sin fila es de "savethedate": son las que ya estaban antes de
-- que existieran los álbumes (2026-12-03). Las nuevas siempre tienen fila.
CREATE TABLE fotos_album (
  id    TEXT PRIMARY KEY,
  album TEXT NOT NULL
);
