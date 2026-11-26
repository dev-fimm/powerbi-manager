import http from 'node:http';
import type { Duplex } from 'node:stream';
import httpProxy from 'http-proxy';
import jwt from 'jsonwebtoken';
import { IframeType } from '@prisma/client';
import { env, isProduction } from '../config/env';
import { prisma } from '../lib/prisma';
import { verifyEmbedToken } from './embed';

/**
 * ============================================================
 * PROXY DAS APLICACOES EXTERNAS
 * ============================================================
 * Aplicacao com "Permitir abrir em nova aba" desmarcada nao pode ter o
 * endereco real exposto. So o sandbox nao basta: o Chrome abre Ctrl+clique
 * numa aba mesmo sem allow-popups. Entao o iframe nunca fala com o endereco
 * real: o Gestor busca a aplicacao no servidor e a serve em
 * <id-do-iframe>.<APP_PROXY_BASE>.
 *
 * Seguranca:
 *  - Origem propria (subdominio por aplicacao): o iframe tem allow-same-origin,
 *    entao nao pode dividir origem com o front (leria o JWT) nem com outra
 *    aplicacao (leria cookies/storage dela).
 *  - Autenticacao: o token de embed (1h) e trocado, em /__gestor/enter, por um
 *    cookie HttpOnly proprio do proxy. O cookie nao segue para a aplicacao.
 *  - Navegacao de topo e recusada (Sec-Fetch-Dest: document): abrir o link
 *    numa aba (Ctrl+clique, botao direito) mostra erro em vez da aplicacao.
 *    O cookie tambem e Partitioned, entao nem chegaria numa aba nova.
 */

const ENTER_PATH = '/__gestor/enter';
const COOKIE = 'gestor_px';
const COOKIE_TTL_SECONDS = 8 * 60 * 60;
const CACHE_MS = 15_000;

interface Target {
  id: string;
  url: URL;
}

let base: URL | null = null;
if (env.appProxyBase) {
  try {
    base = new URL(env.appProxyBase);
  } catch {
    throw new Error(`APP_PROXY_BASE invalida: "${env.appProxyBase}".`);
  }
}

export const appProxyEnabled = base !== null;

/** Origem publica da aplicacao `id` no proxy (ex.: http://<id>.apps.localhost:3334). */
export function appProxyOrigin(iframeId: string): string {
  if (!base) throw new Error('Proxy de aplicacoes desligado.');
  return `${base.protocol}//${iframeId}.${base.host}`;
}

/** Endereco que o iframe deve abrir para entrar na aplicacao via proxy. */
export function appProxyEnterUrl(iframeId: string, embedToken: string): string {
  return `${appProxyOrigin(iframeId)}${ENTER_PATH}?t=${encodeURIComponent(embedToken)}`;
}

// ---------------------------------------------------------------- helpers

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

function iframeIdFromHost(hostHeader: string | undefined): string | null {
  if (!base || !hostHeader) return null;
  const m = hostHeader.toLowerCase().match(new RegExp(`^(${UUID})\\.(.+)$`));
  return m && m[2] === base.host.toLowerCase() ? m[1] : null;
}

const cache = new Map<string, { at: number; value: Target | null }>();

/** Aplicacao ativa que deve passar pelo proxy (checkbox de nova aba desmarcada). */
async function loadTarget(id: string): Promise<Target | null> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const row = await prisma.iframe.findUnique({
    where: { id },
    select: { type: true, isActive: true, allowNewTab: true, powerBiUrl: true },
  });
  const value =
    row && row.isActive && row.type === IframeType.APLICACAO && !row.allowNewTab
      ? { id, url: new URL(row.powerBiUrl) }
      : null;
  cache.set(id, { at: Date.now(), value });
  return value;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function hasSession(req: http.IncomingMessage, id: string): boolean {
  const token = readCookie(req.headers.cookie, COOKIE);
  if (!token) return false;
  try {
    const p = jwt.verify(token, env.jwtSecret) as { iid?: string; purpose?: string };
    return p.purpose === 'proxy' && p.iid === id;
  } catch {
    return false;
  }
}

/** Remove o cookie do proxy dos cookies enviados a aplicacao. */
function stripOwnCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const rest = header
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(`${COOKIE}=`));
  return rest.length ? rest.join('; ') : undefined;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Troca o endereco real da aplicacao pelo do proxy em HTML/JS/JSON/CSS. */
function rewriteText(body: string, target: URL, proxyOrigin: URL): string {
  const host = escapeRe(target.host);
  const withScheme = new RegExp(`(https?|wss?):(\\\\?/\\\\?/)${host}`, 'gi');
  const protoRelative = new RegExp(`//${host}`, 'gi');
  const secure = proxyOrigin.protocol === 'https:';
  return body
    .replace(withScheme, (_m, scheme: string, slashes: string) => {
      const ws = scheme.toLowerCase().startsWith('ws');
      const s = ws ? (secure ? 'wss' : 'ws') : secure ? 'https' : 'http';
      return `${s}:${slashes}${proxyOrigin.host}`;
    })
    .replace(protoRelative, `//${proxyOrigin.host}`);
}

function isTextual(contentType: string | undefined): boolean {
  return !!contentType && /(html|javascript|ecmascript|json|css|xml|text\/plain|manifest)/i.test(contentType);
}

function frameAncestors(): string {
  if (env.corsOrigin === '*') return "frame-ancestors *";
  const list = env.corsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
  return `frame-ancestors ${list.join(' ')}`;
}

/** Mantem a CSP da aplicacao, trocando so a diretiva frame-ancestors. */
function rewriteCsp(value: string): string {
  const kept = value
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d && !/^frame-ancestors\b/i.test(d));
  return [...kept, frameAncestors()].join('; ');
}

function rewriteSetCookie(cookies: string[]): string[] {
  return cookies.map((c) => {
    const attrs = c
      .split(';')
      .map((a) => a.trim())
      .filter((a) => a && !/^(domain|samesite|secure|partitioned)\b/i.test(a));
    // Dentro de um iframe de outro site o cookie so e enviado com SameSite=None;
    // Partitioned mantem isso funcionando com o bloqueio de cookies de terceiros.
    return [...attrs, 'SameSite=None', 'Secure', 'Partitioned'].join('; ');
  });
}

const HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade',
]);

// ---------------------------------------------------------------- servidor

const proxy = httpProxy.createProxyServer({
  changeOrigin: true,
  selfHandleResponse: true,
  secure: true,
  ws: true,
});

interface Ctx {
  target: Target;
  origin: URL;
}
const ctxOf = new WeakMap<http.IncomingMessage, Ctx>();

proxy.on('proxyReq', (proxyReq, req) => {
  const ctx = ctxOf.get(req);
  if (!ctx) return;
  const cookie = stripOwnCookie(req.headers.cookie);
  if (cookie) proxyReq.setHeader('cookie', cookie);
  else proxyReq.removeHeader('cookie');
  // Corpo em claro para poder reescrever os enderecos.
  proxyReq.setHeader('accept-encoding', 'identity');
  // A tela de aviso do ngrok (plano gratuito) barraria o proxy.
  proxyReq.setHeader('ngrok-skip-browser-warning', '1');
  const origin = req.headers.origin;
  if (origin === ctx.origin.origin) proxyReq.setHeader('origin', ctx.target.url.origin);
  const referer = req.headers.referer;
  if (referer?.startsWith(ctx.origin.origin)) {
    proxyReq.setHeader('referer', ctx.target.url.origin + referer.slice(ctx.origin.origin.length));
  }
});

proxy.on('proxyReqWs', (proxyReq, req) => {
  const ctx = ctxOf.get(req);
  if (!ctx) return;
  const cookie = stripOwnCookie(req.headers.cookie);
  if (cookie) proxyReq.setHeader('cookie', cookie);
  else proxyReq.removeHeader('cookie');
  proxyReq.setHeader('origin', ctx.target.url.origin);
});

proxy.on('proxyRes', (proxyRes, req, res) => {
  const ctx = ctxOf.get(req);
  if (!ctx) {
    res.statusCode = 502;
    res.end();
    return;
  }
  const { target, origin } = ctx;
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(proxyRes.headers)) {
    if (v === undefined || HOP.has(k)) continue;
    headers[k] = v;
  }

  delete headers['x-frame-options'];
  delete headers['strict-transport-security'];
  for (const k of ['content-security-policy', 'content-security-policy-report-only']) {
    if (typeof headers[k] === 'string') headers[k] = rewriteCsp(headers[k] as string);
  }
  headers['content-security-policy'] ??= frameAncestors();
  if (headers['set-cookie']) headers['set-cookie'] = rewriteSetCookie(headers['set-cookie'] as string[]);

  // Redirect para o proprio endereco real volta para o proxy.
  if (typeof headers.location === 'string') {
    try {
      const loc = new URL(headers.location, target.url);
      if (loc.origin === target.url.origin) {
        headers.location = origin.origin + loc.pathname + loc.search + loc.hash;
      }
    } catch {
      /* Location invalido: repassa como veio */
    }
  }

  const type = proxyRes.headers['content-type'];
  const encoded = proxyRes.headers['content-encoding'];
  const rewritable = isTextual(type) && (!encoded || encoded === 'identity');

  if (!rewritable) {
    res.writeHead(proxyRes.statusCode ?? 502, headers);
    proxyRes.pipe(res);
    return;
  }

  const chunks: Buffer[] = [];
  proxyRes.on('data', (c: Buffer) => chunks.push(c));
  proxyRes.on('end', () => {
    const out = Buffer.from(rewriteText(Buffer.concat(chunks).toString('utf8'), target.url, origin));
    delete headers['content-length'];
    delete headers.etag;
    headers['content-length'] = out.length;
    res.writeHead(proxyRes.statusCode ?? 502, headers);
    res.end(out);
  });
});

proxy.on('error', (_err, _req, res) => {
  if (res instanceof http.ServerResponse && !res.headersSent) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Aplicacao indisponivel.');
  } else if (res && 'destroy' in res) {
    (res as Duplex).destroy();
  }
});

function deny(res: http.ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(message);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const id = iframeIdFromHost(req.headers.host);
  if (!id || !base) return deny(res, 404, 'Nao encontrado.');

  const target = await loadTarget(id);
  if (!target) return deny(res, 404, 'Aplicacao indisponivel.');

  // Abertura numa aba (Ctrl+clique, botao direito, colar o endereco): recusada.
  // Dentro do card o navegador envia iframe/script/image/empty.
  if ((req.headers['sec-fetch-dest'] ?? 'document') === 'document') {
    return deny(res, 403, 'Esta aplicacao so pode ser aberta dentro do Gestor de Paineis.');
  }

  const origin = new URL(appProxyOrigin(id));
  const url = new URL(req.url ?? '/', origin);

  if (url.pathname === ENTER_PATH) {
    try {
      const payload = verifyEmbedToken(url.searchParams.get('t') ?? '');
      if (payload.iid !== id) throw new Error('iid');
    } catch {
      return deny(res, 401, 'Token de visualizacao invalido ou expirado.');
    }
    const session = jwt.sign({ iid: id, purpose: 'proxy' }, env.jwtSecret, {
      expiresIn: COOKIE_TTL_SECONDS,
    });
    res.writeHead(302, {
      'set-cookie': `${COOKIE}=${session}; Path=/; Max-Age=${COOKIE_TTL_SECONDS}; HttpOnly; Secure; SameSite=None; Partitioned`,
      location: target.url.pathname + target.url.search,
      'cache-control': 'no-store',
    });
    return res.end();
  }

  if (!hasSession(req, id)) return deny(res, 401, 'Sessao expirada. Recarregue a tela de Paineis.');

  ctxOf.set(req, { target, origin });
  proxy.web(req, res, { target: target.url.origin });
}

export function startAppProxy(): http.Server | null {
  if (!base) return null;
  if (isProduction && /(^|\.)localhost$/i.test(base.hostname)) {
    // eslint-disable-next-line no-console
    console.warn(
      `[proxy] ATENCAO: APP_PROXY_BASE (${env.appProxyBase}) usa "localhost": o navegador de cada ` +
        'usuario abriria a propria maquina dele, nao este servidor. Use o dominio real ' +
        '(com DNS e certificado wildcard) ou deixe a variavel vazia.',
    );
  }
  const port = env.appProxyPort ??(Number(base.port) || (base.protocol === 'https:' ? 443 : 80));
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => deny(res, 500, 'Erro interno.'));
  });

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const id = iframeIdFromHost(req.headers.host);
      const target = id ? await loadTarget(id) : null;
      if (!id || !target || !hasSession(req, id)) {
        socket.destroy();
        return;
      }
      ctxOf.set(req, { target, origin: new URL(appProxyOrigin(id)) });
      proxy.ws(req, socket, head, { target: target.url.origin });
    })().catch(() => socket.destroy());
  });

  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`[proxy] aplicacoes externas em ${base!.protocol}//<id>.${base!.host} (porta ${port})`);
  });
  return server;
}
