# Borradores recuperables y publicación directa

## Guardado al crear una propiedad

El formulario nuevo guarda una copia por usuario en el navegador y sincroniza en el servidor unos 1,5 segundos después de dejar de escribir. Al volver ofrece recuperar la copia local o la de la cuenta; no reemplaza información sin elegir una versión. Se conservan campos incompletos, características y referencias a fotografías cuya carga ya terminó. No conserva archivos seleccionados que aún no se hayan enviado, grabaciones de voz sin interpretar ni videos en transferencia.

El borrador de trabajo no crea una fila de `properties`, no consume cupo y nunca publica. **Guardar propiedad** convierte el borrador dentro de una transacción, aplica los límites existentes y conserva un recibo para que un reintento no cree un duplicado. Una respuesta perdida puede recuperarse abriendo la propiedad ya guardada.

El servidor exige sesión y dueño del borrador. Filtra campos, valida las fotografías y renueva sus URLs de vista previa al recuperarlas. La revisión del borrador evita sobrescribir una edición más reciente. Si otra pestaña modifica la copia, se pausa la sincronización y se pide revisar la versión guardada. Ante un fallo de red se informa que la copia está solo en ese navegador; no se afirma que se guardó en la cuenta.

Este primer paso corresponde a **crear** una propiedad. Las propiedades existentes mantienen el guardado manual para no modificar ni retirar una publicación por escribir en el formulario.

## Autorización del administrador

En **Panel → Usuarios → Publicación de propiedades** el administrador elige **Requiere revisión** o **Publicación directa autorizada**. Nadie recibe este permiso por la migración; es independiente de Gratis/Básico/Pro y queda registrado quién lo cambió. La aprobación del anunciante y la integridad de los datos siguen siendo obligatorias.

El permiso se comprueba en la base en cada solicitud de publicación, no se confía en un campo enviado desde la app ni en una sesión antigua. Un usuario autorizado puede publicar explícitamente desde borrador, pausa, rechazo o revisión. Para compatibilidad con clientes móviles existentes, su solicitud explícita de enviar a revisión se convierte en publicación directa. Guardar datos nunca publica automáticamente. Editar una propiedad publicada con ese permiso la pausa para volver a publicarla explícitamente; sin permiso continúa el flujo de revisión anterior.

El video marcado para publicarse con la propiedad sigue el mismo mecanismo transaccional existente. No se publican otros videos en borrador. Revocar el permiso afecta las siguientes solicitudes; no retira automáticamente publicaciones existentes.

## Activación

Ejecutar `database/BORRADORES_Y_PUBLICACION_DIRECTA.sql` en `propiedades` antes de desplegar. Crea dos tablas y puede repetirse; no modifica propiedades ni concede permisos. No necesita claves ni variables nuevas. El panel web debe desplegarse junto con el backend.

## Verificación

`scripts/mobile/verify-property-drafts.cjs` ejecuta 38 comprobaciones con usuarios y datos desechables en el MySQL local aislado: migración repetida, recuperación, fotografías, versiones, privacidad, idempotencia, cuota, concesión y revocación de permisos, anunciante suspendido y publicación conjunta del video. No modifica permisos de producción.

También se ejecutan las pruebas del backend, tipos y lint del frontend. En navegador QA se verificó escribir sin guardar, recargar y recuperar título, descripción, precio, característica y fotografía tanto desde el navegador como desde la cuenta; no se creó ninguna propiedad durante la prueba de recuperación.
