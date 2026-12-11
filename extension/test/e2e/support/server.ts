// Local HTTP server for the end-to-end suite. Chromium is started with
// --host-resolver-rules mapping *.test to 127.0.0.1, so one server answers for
// every fake hostname (site-a.test, ads.test, ...). Every request is logged:
// "was it blocked?" is answered by "did it reach the server?".
//
// URLs carry the server's port (http://ads.test:PORT/...), so a urlFilter such
// as "||ads.test/path" never matches. Match hosts with requestDomains (or
// "||ads.test^") and paths with a separate urlFilter.

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const HOSTS = ['site-a.test', 'sub.site-a.test', 'site-b.test', 'ads.test', 'cdn.test'] as const;

export interface Hit {
  host: string;
  path: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  at: number;
}

export interface Reply {
  status?: number;
  type?: string;
  body?: string | Buffer;
  headers?: Record<string, string>;
}

export type Responder = (url: URL, req: http.IncomingMessage) => Reply;

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** Routes every host answers, so tests need not register them. */
function builtIn(url: URL, server: TestServer): Reply | undefined {
  switch (url.pathname) {
    case '/hzt/hzasset.gif':
      return { type: 'image/gif', body: GIF };
    case '/hzt/hzasset.js': {
      // Sets window.__ran_<name> = true, to prove the script executed.
      const name = (url.searchParams.get('name') ?? 'script').replace(/\W/g, '_');
      return { type: 'text/javascript', body: `window.__ran_${name} = true;` };
    }
    case '/hzt/hzempty':
      return { type: 'text/plain', body: '' };
    case '/hzt/hzframe': {
      // A frame that loads ads.test/hzt/hzasset.gif?t=<t>.
      const t = url.searchParams.get('t') ?? 'frame';
      return { type: 'text/html', body: `<!DOCTYPE html><img src="${server.url('ads.test', `/hzt/hzasset.gif?t=${t}`)}">` };
    }
    case '/hzt/hzpage':
      return { type: 'text/html', body: '<!DOCTYPE html><title>landing</title><p>landing</p>' };
    default:
      return undefined;
  }
}

export class TestServer {
  readonly hits: Hit[] = [];
  private readonly routes = new Map<string, Responder>();
  private srv: http.Server | undefined;
  port = 0;

  static async start(): Promise<TestServer> {
    const s = new TestServer();
    await s.listen();
    return s;
  }

  private listen(): Promise<void> {
    this.srv = http.createServer((req, res) => this.handle(req, res));
    return new Promise((resolve) => {
      this.srv!.listen(0, '127.0.0.1', () => {
        this.port = (this.srv!.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    this.hits.push({ host, path: url.pathname + url.search, method: req.method ?? 'GET', headers: req.headers, at: Date.now() });

    const responder = this.routes.get(`${host}${url.pathname}`) ?? this.routes.get(`*${url.pathname}`);
    const reply = responder ? responder(url, req) : builtIn(url, this);
    if (!reply) {
      res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('not found');
      return;
    }
    res.writeHead(reply.status ?? 200, {
      'content-type': reply.type ?? 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...reply.headers,
    });
    res.end(reply.body ?? '');
  }

  origin(host: string): string {
    return `http://${host}:${this.port}`;
  }

  url(host: string, path: string): string {
    return `${this.origin(host)}${path}`;
  }

  /** Origins Chromium must treat as secure (service workers need a secure context). */
  secureOrigins(): string[] {
    return HOSTS.map((h) => this.origin(h));
  }

  /** Registers a route; host '*' matches every host. */
  route(host: string, pathname: string, responder: Responder | Reply): void {
    this.routes.set(`${host}${pathname}`, typeof responder === 'function' ? responder : () => responder);
  }

  html(host: string, pathname: string, body: string, headers?: Record<string, string>): string {
    this.route(host, pathname, { type: 'text/html; charset=utf-8', body, ...(headers ? { headers } : {}) });
    return this.url(host, pathname);
  }

  /** True if a request for exactly host + path (with query) reached the server. */
  hit(host: string, pathWithQuery: string): boolean {
    return this.hits.some((h) => h.host === host && h.path === pathWithQuery);
  }

  hitsFor(host: string, pathPrefix = '/'): Hit[] {
    return this.hits.filter((h) => h.host === host && h.path.startsWith(pathPrefix));
  }

  reset(): void {
    this.hits.length = 0;
    this.routes.clear();
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.srv) return resolve();
      this.srv.closeAllConnections();
      this.srv.close(() => resolve());
    });
  }
}
