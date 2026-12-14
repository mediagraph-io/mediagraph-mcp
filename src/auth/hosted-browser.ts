import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CliError } from '../cli/errors.js';

const browserFailed = () => new CliError('CONFIG_ERROR', 'Unable to open a web browser for Mediagraph login.',
  'Run login on a computer with a browser, or use MEDIAGRAPH_MCP_ACCESS_TOKEN.');

/** Only use the exact loopback callback registered for this client. */
export async function browserAuthorization<T extends { authorizationUrl: URL }>(
  prepare: (redirectUri: string, state: string) => Promise<T>,
): Promise<T & { redirectUri: string; code: string }> {
  const port = process.env.MEDIAGRAPH_MCP_REDIRECT_PORT ?? '52585';
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    throw new CliError('CONFIG_ERROR', 'MEDIAGRAPH_MCP_REDIRECT_PORT must be an integer from 1024 to 65535.');
  }
  const host = '127.0.0.1:' + port;
  const redirectUri = 'http://' + host + '/callback';
  const server = createServer();
  let timeout: NodeJS.Timeout | undefined;
  try {
    try {
      server.listen(Number(port), '127.0.0.1');
      await once(server, 'listening');
    } catch {
      throw new CliError('CONFIG_ERROR', 'Unable to start the Mediagraph login callback at ' + redirectUri + '.',
        'Free the port or set MEDIAGRAPH_MCP_REDIRECT_PORT to another registered port.');
    }
    const state = randomBytes(32).toString('base64url');
    const request = await prepare(redirectUri, state);

    const code = await new Promise<string>((resolve, reject) => {
      timeout = setTimeout(() => reject(new CliError('AUTH_REQUIRED', 'Mediagraph login timed out.',
        'Check the registered callback ' + redirectUri + ' and the requested permissions.')), 300_000);
      server.on('request', (req, res) => {
        res.setHeader('Connection', 'close');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith('/callback?')) {
          res.writeHead(404).end();
          return;
        }

        const params = new URLSearchParams(req.url.slice('/callback?'.length));
        const code = params.get('code');
        if (params.getAll('state').length !== 1 || params.get('state') !== state ||
            params.has('error') || params.getAll('code').length !== 1 || !code) {
          res.writeHead(400).end('Mediagraph login failed. Return to the terminal.');
          reject(new CliError('AUTH_REQUIRED', 'Mediagraph login was denied or the callback was invalid.'));
          return;
        }
        res.end('Authorization received. Return to the terminal to confirm login.');
        resolve(code);
      });

      const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
      const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler'] : [];
      try {
        const env = { ...process.env };
        delete env.MEDIAGRAPH_MCP_CLIENT_SECRET;
        const browser = spawn(command, [...args, request.authorizationUrl.href], { env, shell: false, stdio: 'ignore' });
        browser.once('error', () => reject(browserFailed()));
        browser.once('exit', status => { if (status !== 0) reject(browserFailed()); });
        browser.unref();
      } catch {
        reject(browserFailed());
      }
    });
    return { ...request, redirectUri, code };
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
}
