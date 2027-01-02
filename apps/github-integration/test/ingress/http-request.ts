import { once } from 'node:events'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { json } from 'node:stream/consumers'

/** Exercise the response as received by a client, including early connection closure. */
export async function httpRequest(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  {
    path = '/',
    method = 'POST',
    headers,
    body
  }: {
    path?: string
    method?: string
    headers?: Record<string, string>
    body: string | readonly [string, string] | null
  }
) {
  const firstChunk = Promise.withResolvers<void>()
  await using server = createServer((req, res) => {
    if (Array.isArray(body)) {
      req.once('data', () => firstChunk.resolve())
    }
    void handler(req, res).catch((error: unknown) =>
      res.destroy(error instanceof Error ? error : undefined)
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Missing TCP listener')
  }

  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const client = request(
      {
        host: address.address,
        port: address.port,
        path,
        method,
        agent: false,
        signal: AbortSignal.timeout(3000),
        headers: { connection: 'keep-alive', ...headers }
      },
      resolve
    )
    client.on('error', reject)
    if (body === null) {
      // Leave the POST unfinished so the server must enforce its read deadline.
      client.write('{')
    } else if (typeof body === 'string') {
      client.end(body)
    } else {
      // Separate writes can arrive as a single data event. Wait for the first read.
      client.write(body[0])
      void firstChunk.promise.then(() => client.end(body[1]))
    }
  })
  return { status: response.statusCode, headers: response.headers, body: await json(response) }
}
