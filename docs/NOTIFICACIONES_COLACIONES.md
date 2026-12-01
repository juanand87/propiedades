# Cola push: corrección de colaciones

El error repetido `ER_CANT_AGGREGATE_2COLLATIONS` se reprodujo con SQL real: `users.id` utiliza `utf8mb4_general_ci` y las tablas sociales, de bloqueos y de búsquedas guardadas utilizan `utf8mb4_unicode_ci`.

En la consulta de entrega de comentarios, las subconsultas de bloqueo comparaban directamente `recipient.id` con los identificadores de `estate_user_blocks`. La validación de alertas de búsquedas tenía la misma incompatibilidad al unir `recipient.id` con `estate_saved_searches.user_id`. El error SQL ocurría antes del envío FCM y dejaba la fila pendiente, por lo que el trabajador volvía a fallar en el siguiente ciclo.

Se normaliza solo el identificador de la tabla histórica `users` con `CONVERT(recipient.id USING utf8mb4) COLLATE utf8mb4_unicode_ci`, siguiendo el criterio ya utilizado en los otros enlaces de usuarios. No se alteran tablas, tokens, colas, mensajes, bloqueos ni permisos. Las filas pendientes se vuelven a evaluar cuando se despliega el backend corregido. El resultado de `/api/messages/capabilities` incluye `push_queue_version: 2` para identificar este despliegue.

La prueba `backend/test/push-collation.integration.cjs` se ejecuta exclusivamente en el MySQL aislado de QA, verifica el puerto y directorio, y revierte todos sus datos ficticios. Comprueba que las consultas anteriores reproducen el error, que las corregidas procesan comentario, respuesta y alerta de búsqueda con ambas colaciones de conexión, y que se siguen respetando bloqueos y dispositivos vinculados a otra cuenta. FCM se simula; no envía notificaciones reales.
