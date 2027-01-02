# Adaptador La Casa de Juana

Implementación `lcdj-wordpress-v1`, plataforma WordPress, restringida a `https://lacasadejuana.cl`. Usa únicamente REST público, robots y fotografías bajo `/wp-content/uploads/`. Cada solicitud usa DNS validado/pinado, HTTPS con validación de certificado, sin redirecciones, límite de tamaño y timeout. Una puerta compartida en MySQL espacia todas las solicitudes, incluidas imágenes y robots, según la pausa de la fuente. Los 403/429/503 establecen una pausa remota. No amplía las integraciones generales.

## Preparación

El administrador puede instalar las tablas fijas mediante `POST /api/admin/imports/lcdj/install`, o ejecutar `IMPORTACIONES_PROPIEDADES.sql` y `ADAPTADOR_LACASADEJUANA.sql`. El endpoint solo admite esta migración aditiva en la BD propiedades, nunca SQL del usuario.

Configurar fuente: plataforma WordPress, adaptador `lcdj-wordpress-v1`, dominio exacto, activa y revisión confirmada. La opción `schedule_enabled` es independiente del estado activo y queda **apagada** para la prueba. No se necesita activar ningún temporizador global para las pruebas manuales.

## Publicación de prueba

`POST /api/admin/imports/sources/:id/trial` recibe `{ "ids": ["sale:187366", "sale:186438"] }`, con un máximo de cinco fichas. Devuelve aceptación; el trabajo se persiste y el mismo worker serializado lo ejecuta gradualmente. Consultar `GET /api/admin/imports/sources/:id` para ver resultado, errores y enlace público. La prueba no cambia la programación automática.

Solo las fichas disponibles y completas se publican. Se crea una identidad técnica y un anunciante exclusivo para el contenido importado. El enlace al anuncio original y la corredora se muestran en la ficha. No se copian descripciones narrativas del sitio: se genera texto a partir de datos factuales. Se guarda una portada optimizada WebP en el almacenamiento duradero de imágenes de la BD, sin hotlinking, sin descargar galerías completas ni videos. La cuenta técnica no comparte credenciales con usuarios reales.

Se validan UF, operación venta/arriendo, casa/departamento, dormitorios, baños y superficies. El orden de áreas depende del tipo: departamento útil/total; casa construida/terreno. La comuna se resuelve contra el catálogo chileno por coincidencia inequívoca del slug; los casos ambiguos o no mapeados, como un barrio usado como comuna, quedan sin publicar.

Estacionamientos y bodegas se guardan cuando `detalles_principales` contiene una cantidad explícita (por ejemplo, `4 estac` o `2 estac+1 bod`). `Sin estacionamiento/bodega` se guarda como cero. Las menciones sin cantidad y los estacionamientos de visitas quedan sin especificar. Estos campos usan las columnas existentes y no requieren SQL nuevo. La importación de imágenes sigue limitada a una portada optimizada; no incorpora la galería completa del origen.

Las fichas cuyo tipo en origen es `townhouse` se clasifican como casa, conservando su título y el enlace original. Las ubicaciones que usan un barrio como comuna siguen pendientes de validación; no se sustituye automáticamente Chicureo por una comuna sin evidencia inequívoca.

## Sincronización posterior

- `available` + ficha válida: publicar nueva o actualizar la importada, conservando ID, favoritos y consultas. Reintentar no duplica anuncios.
- Otro estado comercial: despublicar solo la propiedad enlazada de esta importación. No significa necesariamente vendida.
- 404/410 de la ficha: exigir dos comprobaciones separadas por al menos cinco minutos antes de despublicar. Los fallos de robots, formato, red, 403, 429 y 503 no cuentan como bajas.
- Una propiedad archivada o rechazada por administración no vuelve a publicarse automáticamente.
- La cuenta técnica y el anunciante deben seguir activos/aprobados.

Para preparar el descubrimiento, usar `POST /api/admin/imports/sources/:id/discovery`. Registra tareas de venta y arriendo; cada ejecución procesa una página REST de veinte entradas, conserva el cursor y registra por ID las disponibles. No se considera baja la ausencia en una página: las fichas existentes se verifican individualmente. No hay captura masiva dentro de una única petición HTTP del administrador.

Activar después, cuando el usuario lo indique: `IMPORTS_WORKER_ENABLED=true` en backend y `schedule_enabled=true` en la fuente. Las revisiones correctas vuelven a programarse 48 horas después; páginas de descubrimiento pendientes avanzan de forma gradual. Nuevas fichas se distribuyen según el calendario y se publican cuando les toca. La puerta de solicitudes mantiene la pausa por corredora y la cola una captura global, también con varios servidores.

Un lease dura cinco minutos y la captura dispone de cuatro minutos. Si una fuente configura una pausa tan larga que la tarea no cabe en ese límite, se debe reducir el trabajo por tarea antes de activarla. Se conserva la publicación anterior si no se consigue validar la actualización.

## Pruebas

`backend/test/lcdj.integration.cjs`: entorno QA local verificado, respuestas ficticias; publica, actualiza, reintenta, despublica por estado y 404 confirmado, respeta archivadas y comprueba que la programación sigue apagada.

`backend/test/lcdj.live-local.cjs`: consultas públicas reales con política de red habilitada y publicación de dos muestras exclusivamente en el MySQL QA local. No usa la BD pública.
# Recorrido desde los anuncios recientes y progreso

El descubrimiento ordena por fecha de publicación descendente. Conserva una fecha de corte durante cada ciclo para reducir desplazamientos de páginas por anuncios nuevos. El cursor tiene versión: al cambiar desde el recorrido ascendente se reinicia automáticamente en la primera página sin borrar anuncios existentes ni sus enlaces. Las propiedades nuevas conservan el orden de la página al entrar en la cola.

El panel muestra por separado venta y arriendo: páginas revisadas/total, anuncios revisados, propiedades disponibles encontradas (identificadores únicos dentro del ciclo), inicio, próxima revisión, errores y estado de finalización. Los contadores se conservan si falla una petición y se reinician al comenzar el siguiente ciclo. Encontradas no significa publicadas: la validación y la importación se ejecutan después, con los límites habituales. El progreso usa el JSON persistente de las tareas existentes; no requiere una migración SQL nueva.
