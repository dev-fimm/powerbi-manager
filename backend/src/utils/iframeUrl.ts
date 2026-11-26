import { IframeType } from '@prisma/client';
import type { Request } from 'express';
import { env } from '../config/env';
import { AppError } from './errors';
import { POWER_BI_URL_ERROR, isValidPowerBiUrl } from './powerbi';

/**
 * ============================================================
 * VALIDACAO DE URL POR TIPO DE IFRAME
 * ============================================================
 * POWER_BI  -> URL publica do Power BI (utils/powerbi.ts), regra 4.
 * APLICACAO -> qualquer URL http(s) de um sistema externo. Como o dominio e
 *              livre, o unico freio contra link ruim e quem pode cadastrar
 *              (ADMIN/DESENVOLVEDOR, ver iframes.routes.ts) mais as checagens
 *              abaixo.
 */

export const APP_URL_ERROR =
  'URL invalida. Informe um endereco http ou https completo, sem usuario e senha na URL.';

export const OWN_ORIGIN_ERROR =
  'A URL aponta para este proprio sistema. Uma aplicacao embutida da mesma origem leria a sessao do usuario, entao ela nao e permitida.';

export function isValidAppUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;

  const value = rawUrl.trim();
  if (!value) return false;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  // http e aceito para sistemas de intranet sem certificado. Atencao: com o
  // sistema servido em https, o navegador bloqueia http dentro do iframe
  // (conteudo misto); nesse caso so a nova aba funciona.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (!url.hostname) return false;
  // https://usuario:senha@host/ guardaria credencial em texto puro no banco.
  if (url.username || url.password) return false;
  return true;
}

/** Devolve a mensagem de erro para a combinacao tipo + URL, ou null se valida. */
export function validateIframeUrl(type: IframeType, rawUrl: unknown): string | null {
  if (type === IframeType.POWER_BI) {
    return isValidPowerBiUrl(rawUrl) ? null : POWER_BI_URL_ERROR;
  }
  return isValidAppUrl(rawUrl) ? null : APP_URL_ERROR;
}

/** Hosts (host:porta) que identificam este proprio sistema na requisicao atual. */
function ownHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    hosts.add(raw.trim().toLowerCase());
  };

  add(req.get('host'));
  add(req.get('x-forwarded-host')?.split(',')[0]);

  const fromOrigin = (origin: string | undefined) => {
    if (!origin || origin === '*') return;
    try {
      add(new URL(origin).host);
    } catch {
      /* origem malformada: ignora */
    }
  };
  fromOrigin(req.get('origin'));
  for (const origin of env.corsOrigin.split(',')) fromOrigin(origin.trim());

  return hosts;
}

/**
 * Recusa URLs que apontem para este proprio sistema (front ou API).
 *
 * O iframe e carregado com allow-scripts + allow-same-origin. Se a aplicacao
 * "externa" fosse da mesma origem, o documento embutido alcancaria o DOM e o
 * localStorage da pagina que o contem - inclusive o JWT de sessao.
 */
export function assertNotOwnOrigin(req: Request, rawUrl: string): void {
  let host: string;
  try {
    host = new URL(rawUrl.trim()).host.toLowerCase();
  } catch {
    return; // ja reprovado por validateIframeUrl
  }
  if (ownHosts(req).has(host)) {
    throw new AppError(OWN_ORIGIN_ERROR, 422);
  }
}

export function normalizeIframeUrl(rawUrl: string): string {
  return rawUrl.trim();
}
