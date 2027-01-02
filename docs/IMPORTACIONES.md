# Importaciones por plataforma y corredora

## Instalación

Ejecutar completo `database/IMPORTACIONES_PROPIEDADES.sql` únicamente en la BD `propiedades`. Es repetible, no modifica el catálogo existente y crea cuatro tablas: fuentes, fichas, coordinación de workers e historial. Registra La Casa de Juana como pendiente, sin asumir que utiliza Shopify y sin capturar su sitio.

El panel **Administración → Importaciones** permite registrar fuentes, clasificarlas como Por analizar, Shopify, WordPress o A medida, documentar el análisis, pausar fuentes, registrar fichas externas y consultar programación e historial paginados. Solo el administrador puede acceder a sus endpoints.

Por defecto el procesador está apagado. El administrador puede encenderlo y apagarlo en **Importaciones → Procesador de cola**. La preferencia se guarda en `estate_import_processor`, persiste al desplegar y se comparte entre las instancias (se lee cada 15 segundos). El control usa revisión para impedir sobrescribir una edición concurrente. La preparación de tablas desde el panel incluye este esquema; también está disponible `database/PROCESADOR_IMPORTACIONES.sql`, que no activa capturas al ejecutarse.

Cuando no hay una preferencia guardada en el panel (`enabled IS NULL`), se hereda esta variable del Web Service NestJS:

```dotenv
IMPORTS_WORKER_ENABLED=true
```

Guardar como Run time y desplegar después del SQL. No es necesario activar `SCHEDULED_JOBS_ENABLED` ni `INTEGRATIONS_ENABLED`. Mantener las demás integraciones aisladas. Si el worker está apagado, el panel sigue permitiendo preparar fuentes y fichas. El estado y su última señal se muestran en el panel.

El panel actualiza su estado cada 30 segundos y separa propiedades importadas (con anuncio enlazado), publicadas, fichas aún sin importar y tareas de descubrimiento. Las tareas `discover:sale` y `discover:rent` recorren las páginas del catálogo; nunca cuentan como propiedades. Las fichas sin importar pueden incluir anuncios no disponibles o pendientes de completar/validar, no solo capturas que aún no comenzaron.

## Distribución y límites

- Cada ficha se identifica por `(source_id, external_id)`, con URL de su dominio exacto. Registrarla de nuevo no duplica ni adelanta su revisión.
- La primera revisión se distribuye mediante una fase reproducible entre ahora y 48 horas. Una captura correcta programa la siguiente 48 horas después de terminar. No hay barrido diario de todas las propiedades.
- Un tick cada 15 segundos toma una única ficha vencida. Un slot global en MySQL, con transacciones y token de lease, coordina todas las instancias. La concurrencia global es uno.
- Hay 10 segundos mínimos entre terminar una captura e iniciar otra; cada corredora tiene además una pausa configurable entre 10 y 3600 segundos, por defecto 30. La frecuencia efectiva también depende del tick y de la duración de las capturas.
- Un lease dura cinco minutos. Las capturas tienen límite de cuatro minutos; al caducar un lease por caída del proceso, otra instancia puede recuperar el trabajo. El token impide aceptar respuestas de un worker sustituido. La pausa o edición de una fuente descarta el resultado en curso.
- Los errores esperan desde 5 minutos hasta 6 horas con jitter. Una ficha conserva sus datos anteriores y el último éxito. No se interpreta un error como propiedad vendida ni se retiran publicaciones.
- Si el backend está apagado o el volumen supera la capacidad, las tareas quedan vencidas y se procesan gradualmente al volver; no se acelera mediante ráfagas. El panel muestra fichas vencidas y capacidad teórica por fuente. El cumplimiento de las 48 horas requiere dimensionar la capacidad global, tiempos de respuesta y límites permitidos por cada sitio.
- Las horas se almacenan en UTC y se muestran en Chile. No utiliza temporizadores individuales por propiedad ni un cron de Vercel.

## Adaptadores

La interfaz `ImportAdapter` separa `platform` del `key` de implementación. La selección habitual será el adaptador de plataforma; `adapter_override` permite elegir una implementación revisada para una corredora concreta sin alterar las demás de esa plataforma. No se admite código JavaScript, selectores ejecutables ni credenciales arbitrarias desde el formulario.

Shopify y WordPress son categorías; cada implementación debe revisarse por fuente. Ya existe el adaptador específico `lcdj-wordpress-v1`, descrito en `OPERACION_LACASADEJUANA.md`. Una fuente solo puede activarse cuando su adaptador está registrado en código y el administrador confirma la revisión de acceso de esa fuente. Las fuentes pendientes o pausadas no consumen trabajo. En LCDJ la prueba manual es independiente de la actualización automática, que requiere `schedule_enabled=true` en la fuente y el worker global encendido.

Para cada corredora se analizarán sus condiciones, robots, feeds/API, catálogo, fichas y cambios de precio/estado. Un adaptador deberá respetar AbortSignal, robots y Retry-After; validar dominio, DNS y redirecciones; limitar tiempo, tamaño y solicitudes; evitar destinos privados y recursos heredados. Una ficha puede requerir varias solicitudes: el adaptador deberá mantener los límites también dentro de su captura. La política de red actual sigue cerrada a dominios de corredoras hasta implementar esa integración de forma explícita.

Los resultados generales se guardan como JSON de hasta 256 KB. El adaptador LCDJ normaliza, valida, guarda una portada y publica únicamente sus fichas disponibles; también actualiza o despublica las publicaciones que tiene enlazadas. No modifica anuncios de otros vendedores. No hay botón que simule una importación completada sin adaptador.

## Validación

`npm --prefix backend run build` y `node backend/test/imports.integration.cjs` (desde la raíz) ejecutan pruebas en la instancia descartable local 127.0.0.1:3317, cuyo datadir se verifica. Prueba SQL repetido, permisos, registro sin duplicados, dos workers, recuperación de lease, ciclo de 48 horas, pausas, backoff y resultados descartados al pausar. No hacen solicitudes externas ni usan la BD pública.
