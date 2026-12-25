import { once } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DownloaderError, ERROR_INFO, ErrorCode } from '../core/errors.js';
import type { Limiter } from '../core/limiter.js';
import type { Links } from '../core/links.js';
import { openRelay } from '../core/relay.js';
import { createChildLogger } from '../utils/logger.js';

const logger = createChildLogger('file-controller');

/** Long, because a joined video that is paused and cut cannot be resumed. */
const IDLE_TIMEOUT_MS = 5 * 60_000;

export function createFileHandler(links: Links, transfers: Limiter) {
  return async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const meta = { requestId: request.id };
    const file = links.get(request.params.id);
    if (!file) {
      return reply.status(404).send({
        success: false,
        error: { code: 'LINK_EXPIRED', message: 'The link has expired, ask for a new one' },
        meta,
      });
    }

    const name = encodeURIComponent(file.filename).replace(/['()*]/g, encodeCharacter);
    reply.headers({
      'Content-Disposition': `attachment; filename*=UTF-8''${name}`,
      'X-Content-Type-Options': 'nosniff',
    });
    // Enough for those who only ask whether the link works, without opening the file.
    if (request.method === 'HEAD') return reply.send();

    // Or whoever stops reading would keep its slot for ever. Node closes the connection.
    request.raw.socket.setTimeout(IDLE_TIMEOUT_MS);

    // On the request, because a reply that is still waiting for its turn never closes.
    const client = new AbortController();
    const closed = new Promise<void>((resolve) => request.raw.once('close', resolve));
    void closed.then(() => client.abort());
    try {
      await transfers.run(async () => {
        const { status, headers, body } = await openRelay(
          file,
          request.headers.range,
          client.signal
        );
        body.on('error', (error) => {
          if (!client.signal.aborted) logger.warn({ ...meta, detail: String(error) }, 'File cut');
        });
        // Until there is something to send, a failure can still be answered as such.
        await once(body, 'readable', { signal: client.signal }).catch((cause: unknown) => {
          throw new DownloaderError(ErrorCode.NETWORK_ERROR, String(cause), { cause });
        });
        void reply.status(status).headers(headers).send(body);
        await closed; // The slot is taken until the transfer ends.
      }, client.signal);
      // Not from inside: a reply is thenable, and it never settles if the client leaves.
      return reply;
    } catch (error) {
      if (client.signal.aborted) return reply;
      if (!(error instanceof DownloaderError)) throw error;
      logger.warn({ ...meta, code: error.code, detail: error.message }, 'File not served');
      const { status, message, retryable } = ERROR_INFO[error.code];
      if (status === 503) void reply.header('Retry-After', 10);
      return reply
        .removeHeader('Content-Disposition')
        .status(status)
        .send({ success: false, error: { code: error.code, message, retryable }, meta });
    }
  };
}

const encodeCharacter = (character: string) =>
  `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
