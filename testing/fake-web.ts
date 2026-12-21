/**
 * A local web server for what a plugin reaches over the network. Tests route
 * paths to responses and read back what the app requested; anything unrouted
 * gets a 404 and is recorded too. Point the plugin at `url(…)` through its
 * settings, or send its fixed origins here with `routeOrigins`.
 */
import type { LaunchedApp } from "@ahpx/understudy";

export interface WebRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
}

type Handler = (request: WebRequest) => Response | Promise<Response>;

export class FakeWeb {
  readonly requests: WebRequest[] = [];
  private readonly routes = new Map<string, Handler>();

  private constructor(private readonly server: ReturnType<typeof Bun.serve>) {}

  static start(): FakeWeb {
    let web: FakeWeb | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => (web ? web.handle(request) : new Response("Starting", { status: 503 })),
    });
    web = new FakeWeb(server);
    return web;
  }

  /** The absolute URL of `path` on this server. */
  url(path: string): string {
    return `http://127.0.0.1:${this.server.port}${path}`;
  }

  /** Answers `METHOD path` (or any method, for a bare path) with `handler`. */
  route(route: string, handler: Handler | Response): void {
    this.routes.set(route, typeof handler === "function" ? handler : () => handler.clone());
  }

  /**
   * Sends the plugin's requests to these public origins (`https://api.example.com`)
   * to this server instead, path and query kept, for a plugin whose service has
   * no setting a test could point elsewhere. The plugin's network permission is
   * still checked against the public URL first. Only an isolated test instance
   * honours this, and only until its page reloads.
   */
  async routeOrigins(app: LaunchedApp, origins: string[]): Promise<void> {
    const local = new URL(this.url("/")).origin;
    await app.evaluate(
      (routes) => {
        (window as unknown as { __readawareOriginRoutes: Record<string, string> }).__readawareOriginRoutes = routes;
      },
      Object.fromEntries(origins.map((origin) => [origin, local])),
    );
  }

  /** The requests made to `path`. */
  requested(path: string): WebRequest[] {
    return this.requests.filter((request) => request.path === path);
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const recorded: WebRequest = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
      body: request.method === "GET" || request.method === "HEAD" ? "" : await request.text(),
    };
    this.requests.push(recorded);
    const handler = this.routes.get(`${request.method} ${url.pathname}`) ?? this.routes.get(url.pathname);
    return handler ? handler(recorded) : new Response("Not found", { status: 404 });
  }
}
