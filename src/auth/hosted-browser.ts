import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CliError } from '../cli/errors.js';

const browserFailed = () => new CliError('CONFIG_ERROR', 'Unable to open a web browser for Mediagraph login.',
  'Run login on a computer with a browser, or use MEDIAGRAPH_MCP_ACCESS_TOKEN.');

/** Bind the exact redirect before registration and release it on every exit. */
export async function browserAuthorization<T extends { authorizationUrl: URL }>(
  prepare: (redirectUri: string, state: string) => Promise<T>,
  preferredPort?: number,
): Promise<T & { redirectUri: string; code: string }> {
  const server = createServer();
  let timeout: NodeJS.Timeout | undefined;
  try {
    try {
      server.listen(preferredPort ?? 0, '127.0.0.1');
      await once(server, 'listening');
    } catch (error) {
      if (!preferredPort || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const address = server.address();
    if (!address || typeof address === 'string') throw new CliError('CONFIG_ERROR', 'Unable to start the login callback.');
    const host = '127.0.0.1:' + address.port;
    const redirectUri = 'http://' + host + '/callback';
    const state = randomBytes(32).toString('base64url');
    const request = await prepare(redirectUri, state);

    const code = await new Promise<string>((resolve, reject) => {
      timeout = setTimeout(() => reject(new CliError('AUTH_REQUIRED', 'Mediagraph login timed out.')), 300_000);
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
        const browser = spawn(command, [...args, request.authorizationUrl.href], { shell: false, stdio: 'ignore' });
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
