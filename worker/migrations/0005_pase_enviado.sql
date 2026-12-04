-- Cuándo se mandó el pase de cada grupo (para llevar el control desde el
-- panel). NULL = todavía no se envió. Lo marca «Enviar pase» o a mano.
ALTER TABLE grupos ADD COLUMN enviado TEXT;
