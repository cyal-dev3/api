# dev3-downloader

API que recibe el enlace de una publicación y devuelve la URL directa de su vídeo, audio o imágenes. No guarda ni reenvía archivos: el cliente los descarga de la URL que recibe.

Para Instagram, TikTok, YouTube y X prueba dos motores en orden. Si uno falla, por el motivo que sea, pasa al siguiente:

1. **[Cobalt](https://github.com/imputnet/cobalt)** (versión 11): rápido, saca fotos y carruseles. No usa cookies.
2. **[yt-dlp](https://github.com/yt-dlp/yt-dlp)**: cubre lo que Cobalt no puede, y usa `cookies/cookies.txt` si existe.

Los [demás sitios de Cobalt](https://github.com/imputnet/cobalt/tree/main/api#supported-services) (Facebook, Reddit, Vimeo, Twitch, Pinterest, SoundCloud…) también funcionan, pero solo con él: si falla o está caído, no hay respaldo. yt-dlp está limitado a esas cuatro plataformas a propósito, porque muchos de sus otros extractores permitirían llegar a la red interna desde un enlace.

## Puesta en marcha

```bash
cp .env.example .env    # rellena COBALT_API_KEY y ajusta COBALT_PUBLIC_URL
docker compose up -d --build
curl localhost:3000/health
```

`COBALT_API_KEY` es obligatoria y tiene que ser un UUID en minúsculas (`uuidgen | tr A-Z a-z`). Solo la usa la API para hablar con Cobalt; tus clientes no la necesitan.

`COBALT_PUBLIC_URL` tiene que ser una dirección de Cobalt que alcance **quien descarga los archivos**: Cobalt la usa para construir sus enlaces. El valor por defecto, `http://localhost:9000`, solo sirve si el cliente está en la misma máquina. Si pones otra dirección, pon también `COBALT_BIND=0.0.0.0`: sin eso, el puerto de Cobalt solo escucha en la propia máquina y los enlaces no abrirán.

La API también se publica solo en la propia máquina. Para abrirla a otras, pon en `.env` una `API_KEY` (`openssl rand -hex 32`) y `API_BIND=0.0.0.0`.

En desarrollo hace falta Node 22 o superior y yt-dlp en el PATH (`pip install "yt-dlp[default]"`). En `.env`, `COBALT_URL` tiene que apuntar a un Cobalt accesible desde tu máquina; sin él solo funciona yt-dlp.

```bash
npm install
npm run dev
```

## API

### `POST /v1/download`

Si hay `API_KEY`, cada petición tiene que llevar la cabecera `Authorization: Bearer <clave>`.

| Campo | Valores | Por defecto |
|---|---|---|
| `url` | enlace `http` o `https` | obligatorio |
| `quality` | `best`, `medium` (720p), `low` (480p) | `best` |
| `audioOnly` | `true`, `false` | `false` |

```json
{
  "success": true,
  "data": {
    "url": "https://…",
    "type": "video",
    "filename": "titulo.mp4"
  },
  "meta": { "engine": "cobalt", "requestId": "req_…", "durationMs": 840 }
}
```

`quality` es orientativa: hay plataformas donde Cobalt solo ofrece la calidad máxima (X, por ejemplo).

`data` puede traer además `size`, `duration`, `thumbnail` y:

- **`headers`**: cabeceras que hay que enviar al descargar `url`. Sin ellas el servidor responde 403. Pasa con los vídeos de TikTok que resuelve yt-dlp.
- **`items`**: todos los archivos de un carrusel (`url`, `type`, `thumbnail`). `url` es el principal: el primer vídeo o, si no hay, la primera foto.

`type` es `video`, `audio` o `image`. Con `audioOnly`, si la plataforma no ofrece el audio en un archivo de descarga directa (X, por ejemplo), yt-dlp devuelve un vídeo de hasta 360p, si lo hay, con `type: "video"`.

### Errores

```json
{
  "success": false,
  "error": {
    "code": "CONTENT_PRIVATE",
    "message": "The content is private or requires login",
    "retryable": false,
    "attempts": [{ "engine": "cobalt", "success": false, "code": "…", "error": "…", "durationMs": 310 }]
  },
  "meta": { "requestId": "req_…", "durationMs": 1650 }
}
```

| HTTP | `code` | Significado |
|---|---|---|
| 400 | `VALIDATION_ERROR`, `BAD_REQUEST`, `INVALID_URL` | Petición mal formada, o enlace no admitido |
| 401 | `UNAUTHORIZED` | Falta la clave de la API o no es correcta |
| 403 | `CONTENT_PRIVATE` | Privado, con restricción de edad o requiere sesión |
| 404 | `CONTENT_NOT_FOUND` | No existe o no tiene nada que descargar |
| 410 | `CONTENT_DELETED` | Eliminado |
| 429 | `RATE_LIMITED` | La plataforma está limitando a este servidor |
| 500 | `DOWNLOAD_FAILED`, `INTERNAL_ERROR` | No se pudo extraer |
| 502 | `NETWORK_ERROR` | No se pudo contactar con la plataforma |
| 503 | `ENGINE_UNAVAILABLE`, `OVERLOADED` | Ningún motor disponible, o cola llena |

Las respuestas 429 y 503 llevan `Retry-After`. El detalle técnico de cada fallo queda en los logs, nunca en la respuesta.

### `GET /health`

Estado de cada motor y plataformas que cubre (`other` es cualquier otro sitio). `status` es `degraded` cuando no funciona ninguno. El HTTP es siempre 200.

## Límites conocidos

- **YouTube con yt-dlp**: Google firma la URL para la IP del servidor, así que otra máquina suele recibir 403, y solo hay un archivo con audio y vídeo a 360p como máximo. Para YouTube, lo fiable es el enlace de Cobalt, que pasa por su propio servidor.
- **Los enlaces caducan**: los de Cobalt a los 10 minutos (`COBALT_TUNNEL_LIFESPAN`) y los directos cuando decida cada plataforma. Descarga en cuanto recibas la respuesta.
- **Memoria**: cada extracción de YouTube con yt-dlp llega a unos 310 MB. Si cambias `YTDLP_CONCURRENCY`, ajusta `mem_limit` en `docker-compose.yml`.
- **Sin `API_KEY` la API no pide autenticación**, ni limita las peticiones por cliente. Tampoco cifra: para usarla por internet pon delante un proxy con HTTPS, o la clave viajará en claro.

## Mantenimiento

Cuando una plataforma deja de funcionar, casi siempre basta con actualizar yt-dlp: pon `YTDLP_VERSION=<versión>` en `.env` y reconstruye.

```bash
docker compose up -d --build api
```

Para recoger los parches de seguridad del sistema y de FFmpeg hay que reconstruir sin caché, por ejemplo una vez al mes:

```bash
docker compose build --pull --no-cache && docker compose up -d
```

`docker/cobalt.Dockerfile` existe solo para adelantar parches que la imagen oficial de Cobalt aún no trae (FFmpeg y varias librerías). Cuando los traiga, se puede volver a ella.

`cookies/cookies.txt` va en formato Netscape. yt-dlp trabaja sobre una copia temporal, así que el original no cambia. **Usa una cuenta secundaria**: quien pueda usar la API puede abrir cualquier publicación que vea esa cuenta. Sus listas privadas (historial, ver más tarde) no se pueden pedir, porque con cookies yt-dlp no sigue listas, tampoco las públicas.

## Estructura

```
src/
  app.ts            arranque y apagado
  server.ts         Fastify: rutas y errores HTTP
  config/env.ts     variables de entorno, validadas al arrancar
  controllers/      valida la petición y da forma a la respuesta
  core/
    orchestrator.ts recorre los motores y comparte peticiones idénticas en curso
    errors.ts       códigos de error: estado HTTP, mensaje y prioridad
    url.ts          plataformas y enlaces cortos
    limiter.ts      máximo de procesos a la vez, con cola
    availability.ts recuerda si un motor está disponible
  engines/          un archivo por motor
tests/              no usan la red: Cobalt y yt-dlp son simulados
```

Para añadir un motor, implementa `DownloadEngine` (`src/types/index.ts`) y súmalo a la lista del constructor de `Orchestrator`. Solo recibe enlaces de sus `supportedPlatforms` (`other` es cualquier otro sitio). Si no puede con un enlace, tiene que lanzar `DownloaderError` con el código que corresponda.

## Scripts

```bash
npm run dev         # con recarga automática
npm run build       # compila a dist/
npm start           # arranca desde dist/
npm test
npm run typecheck
npm run lint
```
