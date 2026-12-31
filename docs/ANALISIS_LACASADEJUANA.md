# Análisis de La Casa de Juana

Inspección de lectura realizada en esta sesión. No se activó la fuente, no se importaron propiedades y no se contactaron endpoints privados o de escritura. Las cifras son una observación del momento, no el inventario comercial disponible.

## Plataforma confirmada

WordPress, tema propio `LCDJ2024`, campos ACF y sitemaps Yoast. Evidencias: assets `/wp-content/themes/LCDJ2024/`, índice `/wp-json/`, namespaces `wp/v2`, tipos REST `propiedades-venta` y `propiedades-arriendo`, y campos `acf` en respuestas públicas HTTP 200. No es Shopify. El adaptador recomendado es plataforma `wordpress`, implementación específica `lcdj-wordpress-v1`.

Robots: https://lacasadejuana.cl/robots.txt permite `/`, excluye `/wp-admin/` y `/wp-includes/`, y anuncia https://lacasadejuana.cl/sitemap_index.xml. Eso describe acceso de robots, no una licencia de republicación de fotos/descripciones. El enlace de términos del footer lleva a condiciones de solicitud de visitas, no a un acuerdo de sindicación. La reutilización del contenido deberá acordarse con la corredora.

## Datos públicos comprobados

| Recurso | Observación |
|---|---|
| `/wp-json/wp/v2/propiedades-venta?per_page=1&orderby=modified&order=desc` | HTTP 200, `X-WP-Total: 853` |
| `/wp-json/wp/v2/propiedades-arriendo?per_page=1&orderby=modified&order=desc` | HTTP 200, `X-WP-Total: 391` |
| `/propiedades-venta-sitemap.xml` | HTTP 200, 684 URLs, incluye fichas antiguas no disponibles |
| `/propiedades-arriendo-sitemap.xml` | HTTP 200, 373 URLs |
| `/wp-json/wp/v2/propiedades-venta/187366` | Ficha de ejemplo, negocio 7009, disponible, precio 12900 UF |
| `/wp-json/wp/v2/localidad/37` | Taxonomía pública: Providencia |
| `/wp-json/wp/v2/media/187979` | HTTP 200, URL de fotografía WebP |

Los 1244 registros REST incluyen entradas publicadas de WordPress; **no son 1244 propiedades disponibles**. La diferencia con los sitemaps impide usar estos últimos como inventario autoritativo.

## Mapeo del adaptador

- Identidad primaria: `source_id + WordPress id`. Conservar además `type`, `id_del_negocio` y `eg-codigo-interno`; no depender del slug, que puede cambiar.
- Operación: tipo REST venta/arriendo. Una misma propiedad podría tener dos anuncios: conservar vínculo de negocio sin mezclar sus condiciones comerciales automáticamente.
- Título: `title.rendered`, convertido a texto. Descripción: `acf.prop_descripcion`; en las muestras, `content.rendered` está vacío.
- Precio: `acf._project_meta_price`, convertido a decimal sin inferir CLP por formato visual. JSON-LD de la ficha de ejemplo declara `CLF`, equivalente a UF en el modelo de la app; gastos comunes se declaran en CLP.
- Estado: `acf._project_meta_status`, separado de `status=publish`. Se observaron `available` y `prerented`. No asumir que los demás valores significan vendido o retirado: conservar estado original y revisar reglas con más muestras antes de habilitar publicación.
- Comuna: IDs de `localidad`/`ppr_localidad`, resolver una vez por taxonomía y mapear al catálogo CUT propio. No usar el ID de WordPress como código comunal.
- Barrio: `_project_meta_town`. Tipo, dormitorios, baños y servicios: taxonomías y `detalles_principales`. Las abreviaturas de baño/dormitorio de servicio deben tratarse aparte.
- Superficies: ACF `metros_cuadrados`, texto principal y JSON-LD. La muestra usa diferente orden entre el texto y ACF; no dividir por `/` y asignar automáticamente útil/total/terreno. Definir reglas por tipo de inmueble y dejar dudas en revisión.
- Fotografías: resolver únicamente IDs válidos de adjuntos y verificar MIME/dominio, o extraer la galería de la ficha si fuera necesario. La muestra de `galeria_de_media` contiene 122 números con 62 valores únicos, incluidos indicadores `1`; no son 122 fotografías ni 122 URLs. Usar adjuntos verificados y eliminar duplicados. La ficha HTML además repite imágenes entre vistas de galería.
- Video: conservar enlace externo cuando corresponda; no descargar ni reubicar videos automáticamente.

## Estrategia recomendada

1. Descubrimiento REST paginado, inicialmente 50 registros por página, solicitando solo campos necesarios. En el tamaño observado serían unas 18 páginas de venta y 8 de arriendo; paginación y totales se deben recalcular, sin asumir estabilidad durante el barrido. Registrar checkpoint, IDs vistos y marca temporal de inicio.
2. Descargar detalles completos solo para fichas nuevas o modificadas. Usar `_fields` sin `_embed`; se confirmó que acepta campos ACF anidados. Algunos enlaces ACF aún se añaden en `_links`, así que hay que medir respuesta y pedir su exclusión cuando proceda, nunca seguirlos de forma automática.
3. Consultar cada ficha registrada dentro de su ventana de 48 horas con ID, `modified_gmt`, precio y estado como núcleo. Si cambió la marca o un hash normalizado de esos campos, capturar el resto y presentar cambios para revisión.
4. Descubrir novedades con `modified_after` y una pequeña superposición temporal; se anuncia en el índice REST, pero su comportamiento incremental deberá validarse al implementar el conector. Completar además una reconciliación paginada de IDs cada 48 horas para detectar retiradas o despublicaciones que no aparezcan en el incremental.
5. Ante 404 o ausencia en un barrido, marcar como sospechosa y confirmar con otra consulta/barrido completo antes de retirar. Un error de red, 403 o 429 no implica baja. Respetar Retry-After y suspender la fuente si corresponde.
6. Mantener checksum de datos normalizados, fecha de comprobación y fecha de cambio de origen. No guardar el HTML entero como señal de cambios; incluye elementos dinámicos ajenos al anuncio.

No contar con HTTP 304 como mecanismo principal: los endpoints REST muestreados no devolvieron ETag ni Last-Modified y declararon no-cache/no-store. La ficha HTML sí devolvió Last-Modified, pero no se validó el comportamiento de solicitudes condicionales.

## Carga y programación

Para los 1244 registros observados, repartir una revisión mínima por ficha en 48 horas equivale aproximadamente a una solicitud cada 139 segundos para esta fuente, sin contar descubrimiento, detalles ni fotografías. Con solo venta (853), aproximadamente cada 203 segundos. Son cálculos de planificación, no límites publicados por la corredora.

Usar la cola existente, una captura global simultánea, pausa inicial de fuente de 30 segundos como mínimo y distribución uniforme objetivo de las fichas. Las solicitudes secundarias del adaptador y el descubrimiento también deben pasar por el mismo presupuesto por dominio: la cola actual solo limita entre tareas y todavía no implementa estas subsolicitudes ni tareas de descubrimiento. No permitir que un listado o una galería descargue cientos de recursos dentro de una sola tarea.

Resolver taxonomías con caché; obtener galerías y fotos únicamente al importar o cuando cambien, con límite por ficha. Una primera importación puede requerir más de 48 horas por volumen de imágenes y deberá ejecutarse gradualmente. Con más corredoras, revisar capacidad global; no prometer 48 horas si las tareas y los límites la superan.

## Decisión

Implementar **WordPress REST + ACF**, mediante adaptación `lcdj-wordpress-v1`. HTML/JSON-LD serán respaldo y validación de campos ambiguos, y sitemap será apoyo al descubrimiento. No se necesita navegador automatizado para los datos muestreados ni scraping de Shopify.

Antes de activar: muestras adicionales de casas, departamentos, precios CLP/UF y estados; normalización CUT; validación de superficies y galería; presupuesto de todas las solicitudes; acceso de red específico y pruebas de redirección/DNS; revisión del acuerdo de reutilización; primera importación en zona de revisión. Los endpoints de formularios, usuarios, CRM y escritura quedan fuera del conector.

Fuentes: https://lacasadejuana.cl/ ; https://lacasadejuana.cl/wp-json/ ; https://lacasadejuana.cl/robots.txt ; https://lacasadejuana.cl/sitemap_index.xml ; https://agenda.lacasadejuana.cl/terminos
