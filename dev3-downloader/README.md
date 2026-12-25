# dev3-downloader

API que recibe el enlace de una publicación y devuelve otro para descargar su vídeo, audio o imágenes. Cuando el archivo se puede abrir desde cualquier sitio, ese enlace es el de la propia plataforma. Cuando no (YouTube, TikTok, conversiones), es de esta API, que lo va leyendo y enviando sin guardar nada en disco.

Para Instagram, TikTok, YouTube y X prueba dos motores en orden. Si uno falla, por el motivo que sea, pasa al siguiente:

1. **[Cobalt](https://github.com/imputnet/cobalt)** (versión 11): rápido, saca fotos y carruseles. No usa cookies.
2. **[yt-dlp](https://github.com/yt-dlp/yt-dlp)**: cubre lo que Cobalt no puede, y usa `cookies/cookies.txt` si existe.

Los [demás sitios de Cobalt](https://github.com/imputnet/cobalt/tree/main/api#supported-services) (Facebook, Reddit, Vimeo, Twitch, Pinterest, SoundCloud…) también funcionan, pero solo con él: si falla o está caído, no hay respaldo. yt-dlp está limitado a esas cuatro plataformas a propósito, porque muchos de sus otros extractores permitirían llegar a la red interna desde un enlace. Además, todo su tráfico pasa por un proxy interno que solo abre conexiones HTTPS a direcciones públicas.

## Puesta en marcha

```bash
docker compose up -d --build
curl localhost:3000/health
```

Funciona sin configurar nada. Las opciones van en un `.env` (parte de `.env.example`).

Solo se publica en la propia máquina. Para abrirla a otras, pon en `.env` una `API_KEY` (`openssl rand -hex 32`) y `API_BIND=0.0.0.0`. Si delante hay un proxy con HTTPS, pon también `PUBLIC_URL` con la dirección que ven los clientes, porque los enlaces se construyen con ella. Cobalt no se publica: solo habla con él la API.

En desarrollo hace falta Node 22 o superior, y `ffmpeg` y yt-dlp en el PATH (`pip install -r docker/requirements.txt`). En `.env`, `COBALT_URL` tiene que apuntar a un Cobalt accesible desde tu máquina; sin él solo funciona yt-dlp.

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

`data` puede traer además `size`, `duration`, `thumbnail` e `items`: todos los archivos de un carrusel (`url`, `type`, `thumbnail`). `data.url` es el principal: el primer vídeo o, si no hay, la primera foto.

`type` es `video`, `audio` o `image`. Con `audioOnly`, si la plataforma no ofrece el audio en un archivo de descarga directa (X, por ejemplo), yt-dlp devuelve un vídeo de hasta 360p, si lo hay, con `type: "video"`.

### `GET /v1/file/…`

Los enlaces de esta API. No piden clave: su identificador no se puede adivinar, así que quien tiene el enlace puede abrirlo, también en un navegador. Duran 10 minutos (`LINK_LIFESPAN`) y se pierden si la API se reinicia. Admiten `Range`, salvo los vídeos que se unen al vuelo y lo que Cobalt convierte (MP3, por ejemplo), que tampoco anuncian su tamaño.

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
| 404 | `CONTENT_NOT_FOUND`, `LINK_EXPIRED` | No existe o no tiene nada que descargar, o el enlace caducó |
| 410 | `CONTENT_DELETED` | Eliminado |
| 429 | `RATE_LIMITED` | La plataforma está limitando a este servidor |
| 500 | `DOWNLOAD_FAILED`, `INTERNAL_ERROR` | No se pudo extraer |
| 502 | `NETWORK_ERROR` | No se pudo contactar con la plataforma |
| 503 | `ENGINE_UNAVAILABLE`, `OVERLOADED` | Ningún motor disponible, o demasiadas extracciones o envíos a la vez |

Las respuestas 429 y 503 llevan `Retry-After`. El detalle técnico de cada fallo queda en los logs, nunca en la respuesta.

### `GET /health`

Estado de cada motor y plataformas que cubre (`other` es cualquier otro sitio). `status` es `degraded` cuando no funciona ninguno. El HTTP es siempre 200.

## Límites conocidos

- **YouTube con yt-dlp** llega a 1080p, uniendo vídeo y audio al vuelo. Si YouTube toma al servidor por un bot, falla con `RATE_LIMITED`; las cookies de una cuenta suelen resolverlo.
- **Tráfico**: lo que sirve esta API pasa por tu servidor. Como mucho `MAX_TRANSFERS` archivos a la vez (20); el siguiente recibe 503.
- **Los enlaces directos caducan** cuando decide cada plataforma. Descarga en cuanto recibas la respuesta.
- **Memoria**: cada extracción de YouTube con yt-dlp llega a unos 310 MB. Si cambias `YTDLP_CONCURRENCY`, ajusta `mem_limit` en `docker-compose.yml`.
- **Sin `API_KEY` la API no pide autenticación**, ni limita las peticiones por cliente. Tampoco cifra: para usarla por internet pon delante un proxy con HTTPS, o la clave viajará en claro.

## Mantenimiento

Cuando una plataforma deja de funcionar, casi siempre basta con actualizar yt-dlp. Dependabot propone cada versión nueva; a mano, cámbiala en `docker/requirements.txt` y ejecuta `docker compose up -d --build api`.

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
  controllers/      valida las peticiones, da forma a las respuestas y envía los archivos
  core/
    orchestrator.ts recorre los motores y comparte peticiones idénticas en curso
    errors.ts       códigos de error: estado HTTP, mensaje y prioridad
    url.ts          plataformas y enlaces cortos
    limiter.ts      máximo de procesos a la vez, con cola
    availability.ts recuerda si un motor está disponible
    links.ts        enlaces temporales a los archivos que sirve la API
    relay.ts        lee esos archivos por trozos y une vídeo y audio
    egress.ts       proxy que impide a yt-dlp llegar a la red interna
  engines/          un archivo por motor
tests/              no usan la red: Cobalt y yt-dlp son simulados. Necesitan ffmpeg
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
