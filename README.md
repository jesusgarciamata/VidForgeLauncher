# VidForgeLauncher

Dashboard web mínimo para crear jobs de VidForge a partir de registros de NocoDB.

## Flujo implementado

1. El usuario selecciona los proyectos, ajusta las horas de cada fila en `Iniciar en` y pulsa `Iniciar`.
2. La aplicación busca el primer registro con `Status = Ready`, ordenado por `Id` ascendente.
3. Construye el payload de VidForge usando:
   - `Title` como `videoTitle`.
   - `Script` como `customScript`.
   - `Thumb Reference URL` como `referenceThumbnailUrl`.
4. Envía `POST /api/v1/jobs`.
5. Si VidForge devuelve un `jobId`, actualiza NocoDB:
   - `Status = Processing`
   - `VidForgeJobId = <jobId>`
6. Consulta `GET /api/v1/jobs/:id` cada cinco minutos.
7. Si el estado es `completed`, guarda `Status = Done DD/MM` y toma el siguiente `Ready`.
8. Si el estado es `failed` o `canceled`, guarda `Status = Failed`, detiene la cola y no procesa el siguiente registro.

El estado operativo se guarda en `/app/data/state.json`, dentro del volumen Docker administrado `vidforge-launcher-data`. Si el contenedor se reinicia durante un job, la aplicación recupera el `VidForgeJobId` y continúa vigilándolo. No guarda claves en ese archivo.

## Inicio diferido

El control de cada proyecto empieza en 0. Acepta horas enteras de 0 a 168 (7 días). Con 0, el launcher omite `startAt`. Con un valor mayor, calcula la hora desde la recepción de la solicitud y envía `startAt` en UTC al crear el primer job en VidForge. El panel muestra `Programado` y la fecha confirmada por VidForge en la zona horaria del navegador.

El desfase se aplica una sola vez por proyecto y por pulsación de `Iniciar`. Los siguientes registros se envían en cuanto termine el anterior. Si hay un job en `Processing`, se reanuda su seguimiento sin cambiar su programación. Diferir el inicio no garantiza que dos proyectos terminen de renderizar en momentos distintos.

El job se crea en el momento de enviar la solicitud. NocoDB pasa a `Processing` y el webhook de Energy se dispara al recibir el `jobId`, aunque el render esté programado para después.

La ruta `POST /api/projects/start` admite un mapa opcional `delayHours` por proyecto. Los proyectos sin valor explícito usan 0.

```json
{
  "projectIds": ["energy", "energy-german"],
  "delayHours": { "energy": 0, "energy-german": 2 }
}
```

## Requisitos

`Energy` utiliza la tabla configurada en `NOCODB_TABLE_ID`. `Energy-german` utiliza `mbjeqmmbfw2wdrl` y comparte la conexión y el token de NocoDB. Cada proyecto procesa un job a la vez y tiene su propio estado y acciones de recuperación. El estado de Energy se conserva en `STATE_FILE` y el del proyecto alemán en el archivo con sufijo `.energy-german`, dentro del mismo volumen.

- Docker Engine con Docker Compose v2.
- Token de NocoDB con permiso de lectura y actualización de registros.
- Clave `vf_live_` de VidForge con permisos `jobs:read` y `jobs:write`.
- Un proxy HTTPS delante de la aplicación para producción.

## Configuración

Crea el archivo local de variables:

```bash
cp .env.example .env
```

Edita `.env` y reemplaza todos los valores de ejemplo. Para generar el secreto de sesión:

```bash
openssl rand -hex 32
```

Variables principales:

| Variable | Uso |
| --- | --- |
| `DASHBOARD_USERNAME` | Usuario del dashboard |
| `DASHBOARD_PASSWORD` | Contraseña del dashboard |
| `SESSION_SECRET` | Firma de sesiones, mínimo 32 caracteres |
| `NOCODB_BASE_URL` | URL base de NocoDB, sin `/` final |
| `NOCODB_API_TOKEN` | Token enviado en el header `xc-token` |
| `NOCODB_API_VERSION` | `v2` de forma predeterminada; admite `v3` |
| `NOCODB_BASE_ID` | `ppoykmwtf0y84pc`; obligatorio para v3 |
| `NOCODB_TABLE_ID` | `ma5ngj90aoavswq` |
| `VIDFORGE_BASE_URL` | URL base de VidForge |
| `VIDFORGE_API_KEY` | Clave Bearer `vf_live_` |
| `WEBHOOK_USERNAME` | Usuario de Basic Auth del webhook de Energy en n8n |
| `WEBHOOK_PASSWORD` | Contraseña de Basic Auth del webhook de Energy en n8n |
| `POLL_INTERVAL_MS` | `300000`, equivalente a cinco minutos |
| `COOKIE_SECURE` | Debe ser `true` cuando el navegador usa HTTPS |

El archivo de ejemplo usa la IP pública indicada:

```env
NOCODB_BASE_URL=http://5.78.183.239:8008
```

Ese endpoint transmite el token y los datos sin cifrado. Si el dominio está operativo, la configuración más segura es:

```env
NOCODB_BASE_URL=https://nocodb.n8ngsus.uk
VIDFORGE_BASE_URL=https://vidforge.n8ngsus.uk
COOKIE_SECURE=true
```

Para una prueba local por HTTP, usa temporalmente `COOKIE_SECURE=false`. No lo mantengas así en producción.

## Webhook de Energy

Configura `WEBHOOK_USERNAME` y `WEBHOOK_PASSWORD` en el entorno del servicio antes de desplegar. Ambas variables son obligatorias al arrancar. En Coolify, guarda los valores en las variables del servicio y vuelve a desplegar VidForgeLauncher.

En cada creación de Energy, el launcher guarda el nuevo `jobId` devuelto por VidForge y lanza un `GET` con Basic Auth, sin parámetros ni cuerpo, al webhook definido en `src/energy-webhook.js`. Puede llegar a n8n antes de que NocoDB muestre `Processing`. También se envía cuando VidForge acepta un job en cola o el launcher toma automáticamente otro registro. Energy-german, las consultas de estado y la reanudación del mismo ID quedan excluidos.

El aviso se intenta una vez en segundo plano, con un límite de 10 segundos. Consulta los logs del contenedor para ver el resultado del webhook. Un fallo de n8n no detiene el video ni causa reintentos. Si el contenedor se apaga durante el envío, el aviso puede perderse.

## Inicio con Docker

```bash
docker compose up -d --build
```

La interfaz queda disponible en:

```text
http://SERVIDOR:3000
```

Comandos útiles:

```bash
docker compose logs -f vidforge-launcher
docker compose ps
docker compose down
```

El volumen `vidforge-launcher-data` se crea automáticamente. No cambies este montaje por `./data:/app/data` salvo que configures en el host permisos de escritura compatibles con el UID del usuario `node` del contenedor.

El endpoint público de salud es `GET /health`.

## Pruebas

No hay dependencias de npm. Con Node.js 22 o superior:

```bash
npm test
npm run check
```

Las pruebas comprueban el payload, el filtro y actualización de NocoDB, el formato `Done DD/MM`, la continuación después de `completed` y la detención después de `failed`.

## Decisiones del payload

Ambos proyectos usan Fish Audio `s3-pro-free`. Energy usa la voz `08c8788929b04e648b64830ca5b3d38f` en inglés y Energy-german usa `a20517d0d23048319e4ced960899187e` en alemán.

Energy-german usa la carpeta `d6c904b8-d819-48e5-b8be-9be5804c5e74` y desactiva música, efectos y limpieza de voz. Si la referencia de miniatura está vacía en la tabla alemana, se envía como `null` y se hereda el ajuste de generación de VidForge.

El endpoint público recibe los campos del video en el objeto raíz. La captura `generationSettings` del ejemplo corresponde al estado registrado por VidForge. Con `customScript` se omite `videoLengthMinutes`.

## Cancelación manual en VidForge

Cuando canceles un job en VidForge, espera al siguiente control del launcher (cada cinco minutos). Cuando la fila muestre `Cancelado`, pulsa `Confirmar cancelación`. El launcher verifica de nuevo el job en VidForge y comprueba el registro de NocoDB. Conserva `Failed` y el `VidForgeJobId` original. El proyecto queda disponible y la cola sigue parada hasta que selecciones el proyecto y pulses `Iniciar`.

Esto también funciona para cancelaciones guardadas antes de actualizar el launcher. Si falla la sincronización, el proyecto sigue detenido. Comprueba el mensaje del panel antes de volver a confirmar.

Usa `Volver a generar` solo si quieres enviar de nuevo el video cancelado.

## Job eliminado manualmente en VidForge

Si el proyecto ya está detenido, pulsa `Verificar en VidForge`. Cuando VidForge responda `404 Job not found` al consultar ese ID, aparecerá `Descartar job`. También se detecta durante el monitoreo o al reintentar. El proyecto permanece detenido hasta que confirmes el descarte.

Al confirmar, el launcher vuelve a consultar el mismo ID. Si sigue ausente, libera el proyecto sin crear ni borrar videos. En NocoDB conserva el identificador y solo pasa de `Processing` a `Failed` si el registro todavía apunta al job eliminado. Respeta los demás estados y los registros eliminados o reasignados.

Para continuar, selecciona el proyecto y pulsa `Iniciar`. Si cambiaste el registro manualmente a `Ready`, podrá volver a enviarse según el orden de `Id`.

## Reintentos

Si finalizas manualmente el mismo job en VidForge, pulsa `Verificar en VidForge` en su fila. En cuanto su API devuelva `completed`, el panel guardará `Done DD/MM` en NocoDB y podrás seleccionar de nuevo el proyecto y pulsar `Iniciar`.

No existen reintentos automáticos de un job fallido. El botón `Reintentar` requiere una acción explícita:

- Para un job `failed`, llama a `POST /api/v1/jobs/:id/retry` y conserva el mismo `VidForgeJobId`.
- Para una interrupción de red o autenticación, reanuda la consulta del mismo job.
- Para un envío que no llegó a devolver `jobId` o un job cancelado, devuelve el registro a `Ready` y crea un job nuevo. Esto puede duplicar trabajo si VidForge recibió una solicitud cuya respuesta se perdió, por lo que la interfaz solicita confirmación.

## Seguridad

- Las claves solo se leen desde variables de entorno.
- `.env` está excluido de Git y de la imagen Docker.
- La cookie de sesión es `HttpOnly`, `SameSite=Strict` y `Secure` por defecto.
- El contenedor se ejecuta como usuario sin privilegios.
- La autenticación debe utilizarse detrás de HTTPS.
