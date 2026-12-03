# Bugs / pendientes conocidos — Invitación de casamiento

## Resuelto — Fotos HEIC no se subían desde Chrome (galeria/index.html) — 2026-10-19

**Síntoma:** al elegir fotos en la galería desde Chrome en la Mac no pasaba nada; la consola mostraba "Error preparando foto" con un `Event` de tipo `error` del `<img>`. Al Worker no llegaba ningún POST (verificado con `wrangler tail`).
**Causa:** las fotos eran HEIC (pasadas del iPhone). `resizeImage()` las carga en un `<img>` para achicarlas con canvas, y Chrome/Firefox/Edge no decodifican HEIC (Safari sí; el selector de fotos del iPhone ya entrega JPEG, por eso en el celular no pasaba). El error quedaba solo en la consola.
**Fix:** `archivoDibujable()` detecta HEIC (por type o extensión, porque a veces viene con type vacío) que el navegador no abre y lo convierte a JPEG con `heic2any` (jsDelivr, ~1,3 MB, se carga solo en ese caso). Probado en Chrome con un HEIC real (vía CDP). De paso: la cola de subidas tiene tiempo límite de 90 s y una foto rechazada por el Worker (400/413/415) se descarta con aviso en vez de trabar la cola.

**Segunda vuelta (2026-10-19, con `?debug=1`):** `heic2any@0.0.4` (libheif vieja) falla con `ERR_LIBHEIF format not supported` en HEIC de iPhone recientes (IMG_1914–1917, 1,3–3,5 MB). Ahora el conversor principal es `heic-to@1.6.6` (libheif reciente, ~3 MB) y `heic2any` queda de respaldo (`convertirHeic()` en `galeria/` y `admin/`). Verificado solo con HEIC de macOS y de `sips` (andan los dos conversores): Confirmado después con 2 fotos reales del iPhone (IMG_1909/1910): heic2any falla y heic-to las convierte. El log (`?debug=1`) muestra qué conversor falló.

## Resuelto — tv/index.html se quedaba en "Todavía no hay fotos ni mensajes"

Al proteger `mensaje/admin.html` con clave (ver [[decisiones-tecnicas]]), se le agregó el chequeo `claveValida()` a `getMensajes`/`getMensajeVideo` en `doGet` — pero `tv/index.html` usa esos mismos endpoints para armar el slideshow y nunca mandaba clave, así que empezó a recibir `{"error":"No autorizado"}` en vez de la lista real. Eso rompía `construirPlaylist()` (`mensajes.map is not a function` al no ser un array), la playlist quedaba vacía y la pantalla mostraba el estado de "no hay contenido" aunque sí hubiera fotos y mensajes.

**Fix:** se sacó el chequeo de clave de listar/ver (son públicos a propósito, se muestran igual en la TV) y se dejó **solo** en `borrarMensaje`, que es la única acción realmente destructiva. Se agregó una ruta `tipo: "verificarClave"` separada para que `mensaje/admin.html` siga pudiendo validar el código al entrar sin depender de que `getMensajes` rechace claves incorrectas.

**Lección:** antes de agregarle auth a un endpoint compartido, buscar **todos** los archivos que lo llaman (`grep` por `tipo=mensajes` en el repo), no solo el que motivó el cambio.

## Resuelto — Divergencia git local/remoto

`main` local y `origin/main` (`bodajyg27-blip/casamiento`) divergieron varias veces durante el 2026-07-10/11 porque alguien seguía editando una copia de la invitación directo en GitHub (raíz del repo: `index.html`, `invitacion/index.html`, `.github/workflows/static.yml`) mientras se trabajaba local en `documentos/`. Se resolvió con merges sucesivos (sin conflictos reales, porque las rutas tocadas por cada lado no se superponían) y quedó todo sincronizado. Ver la decisión de consolidar el trabajo en los archivos de la raíz en [[decisiones-tecnicas]].

## Pendiente — Foto real de la pareja

La portada ahora es una imagen (`img/TARJETA.jpg`) en vez de texto+SVG, así que este pendiente **ya no aplica** de la misma forma — si en el futuro se quiere una foto real de la pareja en vez del diseño actual de la tarjeta, habría que pedirle al usuario que genere/edite una nueva imagen equivalente (no una foto suelta a insertar en un placeholder, porque ese placeholder ya no existe).

## Resuelto — Ajuste de tipografía y colores por sección con imágenes de referencia

El usuario fue pasando imágenes de referencia y se fueron reemplazando secciones enteras (portada, calendario, lugar) e incorporando fondo con textura + tipografía real (Edwardian Script ITC) en el resto. Ver [[desarrollos]] para el detalle completo. Sigue siendo un proceso abierto/iterativo — cualquier ajuste nuevo de este tipo va en **ambos** `index.html` e `invitacion/index.html` (raíz).

## Pendiente — Redeploy de Apps Script tras cada cambio en AppsScript_RSVP.gs

**Redeploy hecho (2026-10-19, respaldo en Drive; autorizado y publicado por el usuario):** el script ahora usa `DriveApp` y `UrlFetchApp` para el botón Sincronizar del admin. Pegar el código, correr **`autorizarRespaldo()`** desde el editor y aceptar los permisos (Google avisa "app no verificada": Configuración avanzada → Ir a…), y recién después Implementar → Administrar implementaciones → editar → Nueva versión (misma URL). Si se publica sin autorizar, todos los endpoints quedan pidiendo permisos.

**Redeploy hecho (2026-10-19):** el script nuevo (solo Sheet, sin Drive) está publicado en `AKfycbxC-pfS4VL6...` y verificado en vivo (modoIndex, galeriaVisible, buscarInvitado, regalo, canciones, verificarClave; lista completa sin clave → `[]`).

Cada vez que se edita `documentos/AppsScript_RSVP.gs`, el usuario tiene que pegar el código actualizado en el editor de Apps Script y hacer un nuevo **Deploy** (Manage deployments → editar → New version) para que el cambio tome efecto en el `GAS_URL` real. Si se agrega código que usa un servicio nuevo (ej. `DriveApp` cuando antes solo se usaba `SpreadsheetApp`), además hay que **re-autorizar permisos manualmente** — Apps Script no vuelve a pedir autorización solo porque el código cambió; hay que correr la función nueva manualmente una vez desde el editor (o revocar el acceso previo en myaccount.google.com/permissions y volver a autorizar) para que el popup de permisos aparezca.

**Ya pasó 2 veces (última vez detectada 2026-09-26):** el síntoma es que `GAS_URL` (cualquier endpoint: `?tipo=carrusel`, `?tipo=regalo`, la lista de invitados) devuelve HTTP 403 con el HTML de Google "Acceso denegado" en vez del JSON esperado — se ve tanto en la invitación real como en cualquier copia/preview que apunte al mismo `GAS_URL`, así que **no es un bug de un archivo puntual**, es el deployment de Apps Script quedando desautorizado.

**Causa raíz encontrada:** el Web App está desplegado como *Ejecutar como: Yo* (`bodajyg27@gmail.com`) + *Quién tiene acceso: Cualquier usuario* (confirmado: `curl` anónimo sin ninguna sesión de Google devuelve el JSON directo) — o sea que **todas** las visitas, de cualquier invitado, reusan un único refresh token OAuth asociado a esa cuenta para tocar Drive/Sheets. El proyecto OAuth en Google Cloud Console estaba en estado **Testing**, y Google hace expirar los refresh tokens de apps no publicadas **cada 7 días** automáticamente, sin que nadie edite nada — eso es lo que se "pierde" cada vez, no un cambio de permisos de la Sheet/carpeta ni del deployment en sí.

**Fix definitivo (2026-09-26):** se pasó la app de **Testing** a **Publicada (producción)** en Google Cloud Console → Pantalla de consentimiento de OAuth → Publicar app. No hizo falta pasar la verificación formal de Google (eso solo es obligatorio para apps públicas con muchos usuarios externos autenticándose directamente; acá nadie más que el dueño pasa por OAuth). Con la app publicada, el refresh token del dueño deja de expirar solo a los 7 días, así que el 403 "Acceso denegado" no debería volver a aparecer por esta causa. Si reaparece de todas formas, ahí sí revisar el deployment/re-autorizar manualmente como antes (correr una función desde el editor de Apps Script), pero la expectativa es que ya no haga falta hacerlo cada semana.

**Volvió a pasar el 2026-10-18** (a pesar del fix de arriba): todos los endpoints de `GAS_URL` dan 403 "Acceso denegado — Necesitas acceso". Un amigo que entraba por primera vez vio la invitación en vez del Save the Date porque `index.html` caía al modo por defecto (`'invitacion'`) al fallar `?tipo=modoIndex`. Mitigación en el sitio: el modo por defecto ahora es la constante `MODO_POR_DEFECTO = 'savethedate'` en `index.html` — **cambiarla a `'invitacion'` cuando se manden las invitaciones**. **Corrección 2026-10-19:** según el usuario, la app OAuth (proyecto GCP 581350154591, vinculado al Apps Script) **nunca quedó en producción** — el "fix definitivo" de arriba no se había aplicado, por eso el 403 volvía cada ~7 días. **Solución elegida (2026-10-19):** en vez de publicarla, se creó un Apps Script **independiente nuevo** (abre el Sheet con `openById`) que usa el proyecto de Google Cloud por defecto, sin estado "Prueba" ni vencimiento de 7 días. Nueva URL (`AKfycbxC-pfS4VL6...`) en todas las páginas y en `worker/wrangler.jsonc`. El script viejo atado al Sheet y el proyecto GCP 581350154591 quedan para borrar. **2026-11-24:** el proyecto GCP `boda-507201` (581350154591) se cerró; la eliminación definitiva es el 2026-12-24 y hasta esa fecha se puede restablecer desde Administrar recursos. Lo motivó un correo de Google sobre los nuevos niveles de uso de las APIs de Workspace, que nombraba ese proyecto. **Control:** si para el 2026-10-27 (más de 7 días) sigue respondiendo, la teoría queda confirmada. Si el 403 vuelve con el script nuevo, la teoría estaba mal (re-autorizar desde el editor / revisar que la app OAuth siga publicada / acceso de la implementación).

## Resuelto — Base64 de video cortado mal por comas en el códec (mensaje/index.html)

Al subir el video grabado en `mensaje/index.html`, `Utilities.base64Decode` fallaba en Apps Script con "No se pudo descifrar la cadena". Causa: `blobToBase64()` extraía el contenido de la Data URL con `.split(',')[1]`, pero el `mimeType` real de la grabación (ej. `video/webm;codecs=vp8,opus`) ya tiene una coma adentro, así que la Data URL completa (`data:video/webm;codecs=vp8,opus;base64,XXXX`) se cortaba en el lugar equivocado. Se arregló buscando el marcador literal `;base64,` con `indexOf` en vez de la primera coma. Ver [[decisiones-tecnicas]].

## Resuelto — CORS bloqueaba la respuesta del `fetch` a Apps Script (mensaje/index.html)

El navegador bloqueaba la lectura de la respuesta del `fetch(GAS_URL, {method:'POST', ...})` con "No 'Access-Control-Allow-Origin' header is present", aunque el mismo request probado con `curl` (incluso simulando el header `Origin`) sí traía `access-control-allow-origin: *`. La petición SÍ llegaba y se ejecutaba del lado de Apps Script (confirmado escribiendo el archivo en Drive), el problema era solo que Chrome no dejaba leer el `Response` en JS. Se resolvió agregando `mode: 'no-cors'` al fetch — el request se sigue enviando y ejecutando igual, solo se pierde la posibilidad de leer el `{ok:true/false}` de vuelta (por eso el cliente asume éxito si el `fetch` no tira excepción de red). Ver [[decisiones-tecnicas]].

## Resuelto — Mensajes de video se podían perder en silencio (mensaje/index.html) — 2026-10-13

El POST del video va con `mode: 'no-cors'` (ver el bug de CORS de arriba), así que el cliente no puede leer el `{ok}` de vuelta y daba el video por subido con solo no tener error de red: si Apps Script lo rechazaba (saturado por subidas de fotos, error interno), el video se borraba igual de la cola de IndexedDB y se perdía. Ahora `uploadRecord()` confirma aparte, buscando el nombre del archivo en `?tipo=mensajes` (`yaEstaEnDrive()`), y recién ahí se borra de la cola; antes de cada reintento hace la misma consulta para no duplicar un video que sí había llegado. No requiere redeploy de Apps Script. Probado con servidor simulado (subida normal, POST perdido, confirmación caída); **no** probado contra el Apps Script real.

## Resuelto — index.html mostraba la invitación si fallaba la consulta del modo — 2026-10-13

Si `?tipo=modoIndex` fallaba o Apps Script estaba saturado (~30 ejecuciones simultáneas), `index.html` caía siempre en `invitacion`, aunque el modo activo fuera `savethedate`. Ahora reintenta una vez y guarda el último modo conocido en `localStorage` (`modoIndex`): quien ya entró ve su pantalla al instante y la consulta corre en segundo plano (si el modo cambió, recarga). Solo quien entra por primera vez y no logra consultar sigue cayendo en `invitacion`. Ver [[decisiones-tecnicas]].

## Resuelto — Galería: primera tanda duplicada, tandas salteadas y fallas sin reintento — 2026-10-13

Cuatro problemas en `galeria/index.html`, todos del lado del cliente (sin redeploy de Apps Script):

- **Primera tanda duplicada / últimas fotos sin cargar:** `loadGaleria()` pedía la página 0 y dejaba `paginaSiguiente = 0`, así que el primer scroll volvía a pedir la 0 (16 fotos repetidas) y, como el corte es por cantidad (`fotosCache.length >= totalFotos`), la última tanda nunca se pedía. Ahora queda en 1 tras la primera página.
- **Tanda salteada si fallaba el pedido:** `renderNextPage()` incrementaba `paginaSiguiente` antes de saber si el pedido había salido bien. Ahora avanza solo si llegó, y si falla se vuelve a pedir la misma a los ~8–14 s.
- **Sin reintentos contra Apps Script:** un solo fallo mostraba "No se pudieron cargar las fotos" hasta recargar a mano. Ahora `pedirJson()` reintenta con backoff y jitter, y el estado de error se reintenta solo cada ~15–25 s.
- **Galería oculta que se revelaba si fallaba `?tipo=galeriaVisible`:** el `catch` seguía de largo y mostraba la grilla. Ahora se usa el último estado conocido (`localStorage.galeriaVisible`) y, si nunca se supo, no se muestran fotos.

Además, tras agregar una tanda se vuelve a mirar si el sentinel sigue cerca de la pantalla (en pantallas altas el observer no volvía a disparar y la carga se frenaba). Probado con servidor simulado en Chrome headless; **no** probado con 150 personas reales ni contra el Apps Script real.

## Mitigado — Google bloquea la descarga directa de fotos por red ("Sorry...", 403) — 2026-10-13

**Síntoma:** las fotos de la galería no cargan y el panel de admin marca "Fotos en Drive" en rojo. `https://www.googleapis.com/drive/v3/files/ID?alt=media&key=...` responde **HTTP 403 con una página HTML "Sorry..."** (la de tráfico automatizado de Google), aunque la key está bien: el mismo pedido de **metadatos** (`?fields=...&key=`) responde 200 desde la misma red. Es un bloqueo de Google sobre las descargas anónimas desde esa IP, no un problema de la key ni del script. Visto el 2026-10-13 desde la red de casa; ya había antecedentes (commit `2e8deff`, 2026-08-30).

**Por qué importa:** en la fiesta todos los invitados salen por la misma IP (wifi del salón), que es justo lo que dispara este bloqueo.

**Mitigación (cliente, sin redeploy):** `galeria/index.html` arma por foto una lista de rutas (`rutasDeFoto()`): miniatura → directa → `https://lh3.googleusercontent.com/d/ID=wANCHO`. Si una falla pasa a la siguiente sin esperar; con 3 fallos de `googleapis.com` el resto de la sesión arranca por la alternativa (`preferirAlternativa`). El lightbox hace lo mismo a 1600 px. Verificado **en vivo** con la directa bloqueada: 13 de 16 fotos cargadas por la alternativa en ~12 s (las otras 3 estaban fuera de pantalla o en curso). `admin/` prueba las dos rutas y avisa "Solo por la ruta alternativa".

**Lo que sigue en riesgo:** `lh3.googleusercontent.com/d/` no es una API documentada (puede limitar o cambiar); los videos no tienen ruta alternativa en Google, así que `tv/` y `admin/` caen al proxy de Apps Script cuando la directa falla (`videoDirectoBloqueado` en `tv/`: más lento, baja el video entero en base64, y consume ejecuciones del script); la descarga de una foto y las fotos de `tv/`/`admin/` van por el proxy de Apps Script y no les afecta. La solución de fondo sería servir las fotos desde un almacenamiento pensado para eso en vez de Drive.

## Abierto — Archivos congelados que no reciben más cambios

Estos archivos quedaron fuera del flujo de trabajo activo y no se tocan más (ver [[decisiones-tecnicas]]):
- `documentos/invitacion_casamiento.html` — congelado desde 2026-07-10.
- `documentos/index.html` y `documentos/invitacion/index.html` — congelados desde 2026-07-11 (el trabajo se mudó a los archivos homónimos de la **raíz** del repo).

Si alguien los abre esperando ver el estado actual del proyecto, va a ver algo desactualizado. Antes de tocar cualquier `index.html` del proyecto, confirmar que sea el de la raíz.

## Resuelto — Sincronizar a Drive se cortaba con "Dirección no disponible" — 2026-10-19

**Síntoma:** "Se copiaron 12, pero después falló: Dirección no disponible: https://boda-media.bodajyg.workers.dev/f/…". La foto existía y respondía 200 desde afuera: fue un corte de red momentáneo entre Google y Cloudflare.
**Causa:** `sincronizarDrive()` bajaba de a 6 con `UrlFetchApp.fetchAll`, que tira excepción entera si UNA conexión falla (`muteHttpExceptions` solo cubre errores HTTP, no de red); la excepción abortaba toda la llamada.
**Fix:** `descargar()` reintenta cada archivo (3 intentos, pausa creciente, 404 no se reintenta); si `fetchAll` falla se vuelve a pedir cada archivo por separado; un archivo que no se pudo cuenta como fallido y la sincronización sigue. Tandas de 4 en vez de 6. La respuesta trae `ultimoError` y el admin lo muestra. Probado con un simulador en Node (fallo de `fetchAll`, archivo que falla 2 veces y anda, uno que nunca anda, un 404). Requiere publicar el `.gs` nuevo.

## Resuelto — Sincronizar a Drive cortaba con "Error de servicio: Drive" — 2026-10-19

**Síntoma:** "Se copiaron 60, pero después falló: Error de servicio: Drive". Es el error genérico y pasajero de `DriveApp` ("Service error: Drive"); pasa más al crear muchos archivos seguidos.
**Fix:** `conReintentos()` (3 intentos, pausa creciente) alrededor de todo lo que toca Drive (carpeta raíz, subcarpetas, listado de ids, `createFile`); un archivo que no se pudo guardar cuenta como fallido y la sincronización sigue; 100 ms de pausa entre archivos. El admin además reintenta solo hasta 3 veces (4 s entre intentos) si el script devuelve error, porque sincronizar se puede repetir sin riesgo. Probado con un simulador en Node. Requiere publicar el `.gs` nuevo.
**Pendiente a futuro (no hecho):** cada llamada vuelve a listar toda la carpeta de Drive para saber qué falta; con cientos de fotos eso come buena parte de los 20 s de cada tanda. Si se vuelve lento, guardar los ids ya copiados en CacheService.

## Pase se quedaba en «Cargando…» en producción (2026-12-03) — resuelto
- **Causa:** `pase/index.html` cargaba `../recursos-impresion/qrcode.min.js`, pero `recursos-impresion/` está en `.gitignore` → 404 en GitHub Pages → `qrcode` indefinido → `pintarQr()` tiraba error antes del `try` y el pase nunca salía de «Cargando…». En local andaba porque el archivo existe.
- **Fix:** copia en `pase/qrcode.min.js` (versionada) y `pintarQr()` no hace nada si la librería no cargó.
- **Lección:** nada publicado puede depender de `recursos-impresion/`.
