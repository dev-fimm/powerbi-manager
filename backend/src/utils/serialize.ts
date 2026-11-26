import type {
  AuditLog,
  Contract,
  ContractStatus,
  Iframe,
  IframeType,
  Role,
  User,
} from '@prisma/client';
import { effectiveScreens } from './screens';

/**
 * O Prisma usa camelCase internamente; a API publica usa snake_case
 * (conforme a especificacao). Estas funcoes fazem a traducao e, no caso
 * do usuario, garantem que password_hash NUNCA saia na resposta.
 *
 * Os tipos de retorno sao explicitos porque contrato e iframe se referenciam
 * mutuamente (o TypeScript nao consegue inferir tipos circulares).
 */

export interface ContractDTO {
  id: string;
  name: string;
  client_name: string;
  description: string | null;
  start_date: Date;
  end_date: Date;
  status: ContractStatus;
  created_at: Date;
  updated_at: Date;
  iframes_count?: number;
  users_count?: number;
  iframes?: IframeDTO[];
}

export interface IframeDTO {
  id: string;
  title: string;
  type: IframeType;
  /**
   * Com type = APLICACAO, e a URL da aplicacao externa (nome mantido por
   * compatibilidade). null quando o perfil de quem pede nao pode ver o link
   * (ver canSeeIframeUrl).
   */
  power_bi_url: string | null;
  /** So tem efeito em APLICACAO: exibe o botao "Abrir em nova aba". */
  allow_new_tab: boolean;
  description: string | null;
  contract_id: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  contract?: ContractDTO;
}

/**
 * Quem pode receber a URL real de um iframe nas rotas administrativas.
 *  - ADMIN / DESENVOLVEDOR: todas.
 *  - GESTOR: so as de Power BI (aplicacoes externas ficam ocultas).
 *  - VISUALIZADOR (ou perfil desconhecido): nenhuma. O viewer carrega o
 *    painel pelo token de embed e nunca precisa do link.
 * Sem perfil informado, o padrao e ocultar (falha fechada).
 */
export function canSeeIframeUrl(role: Role | undefined, type: IframeType): boolean {
  if (role === 'ADMIN' || role === 'DESENVOLVEDOR') return true;
  if (role === 'GESTOR') return type !== 'APLICACAO';
  return false;
}

export interface UserDTO {
  id: string;
  name: string;
  email: string;
  role: Role;
  is_active: boolean;
  /** Telas efetivas (o menu que o front deve exibir para esta conta). */
  allowed_screens: string[];
  created_at: Date;
  updated_at: Date;
  contracts?: ContractDTO[];
}

type ContractWithExtras = Contract & {
  iframes?: Iframe[];
  _count?: { iframes?: number; users?: number };
};

type IframeWithContract = Iframe & { contract?: Contract | null };

type UserWithContracts = User & {
  contracts?: { contract: Contract }[];
};

/**
 * `role` so importa quando o contrato traz `iframes` aninhados: e ele que
 * decide se a URL de cada iframe sai na resposta. Omitido, a URL e ocultada.
 * Nao use `.map(serializeContract)`: o map passaria o indice como segundo argumento.
 */
export function serializeContract(contract: ContractWithExtras, role?: Role): ContractDTO {
  return {
    id: contract.id,
    name: contract.name,
    client_name: contract.clientName,
    description: contract.description,
    start_date: contract.startDate,
    end_date: contract.endDate,
    status: contract.status,
    created_at: contract.createdAt,
    updated_at: contract.updatedAt,
    // Cada contador so aparece quando a rota realmente o selecionou. Isso
    // permite que rotas de perfis nao-ADMIN omitam users_count (quantas contas
    // acessam o contrato e informacao de gestao, nao de consumo) sem que o
    // serializer devolva um "0" enganoso no lugar.
    ...(contract._count
      ? {
          ...(contract._count.iframes !== undefined
            ? { iframes_count: contract._count.iframes }
            : {}),
          ...(contract._count.users !== undefined
            ? { users_count: contract._count.users }
            : {}),
        }
      : {}),
    ...(contract.iframes
      ? { iframes: contract.iframes.map((i) => serializeIframe(i, role)) }
      : {}),
  };
}

export interface ViewerIframeDTO {
  id: string;
  title: string;
  /** Define o selo "Aplicacao" e o botao "Abrir em nova aba" na tela Paineis. */
  type: IframeType;
  /** Mostra o botao "Abrir em nova aba" (so aplicacoes). */
  allow_new_tab: boolean;
  description: string | null;
  contract_id: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  /** Token curto para carregar o painel via /viewer/iframes/:id/embed. */
  embed_token: string;
}

/**
 * Serializacao do iframe para o VIEWER: NUNCA inclui power_bi_url (regra de
 * seguranca - o link do Power BI nao pode ser exposto). No lugar, envia um
 * token de embed que o front usa como src do iframe.
 */
export function serializeViewerIframe(iframe: Iframe, embedToken: string): ViewerIframeDTO {
  return {
    id: iframe.id,
    title: iframe.title,
    type: iframe.type,
    // So aplicacoes tem o botao; o campo e forcado a false nos demais tipos.
    allow_new_tab: iframe.type === 'APLICACAO' && iframe.allowNewTab,
    description: iframe.description,
    contract_id: iframe.contractId,
    is_active: iframe.isActive,
    created_at: iframe.createdAt,
    updated_at: iframe.updatedAt,
    embed_token: embedToken,
  };
}

/** `role` e obrigatorio de proposito: decide se a URL real sai na resposta. */
export function serializeIframe(
  iframe: IframeWithContract,
  role: Role | undefined,
): IframeDTO {
  return {
    id: iframe.id,
    title: iframe.title,
    type: iframe.type,
    power_bi_url: canSeeIframeUrl(role, iframe.type) ? iframe.powerBiUrl : null,
    allow_new_tab: iframe.type === 'APLICACAO' && iframe.allowNewTab,
    description: iframe.description,
    contract_id: iframe.contractId,
    is_active: iframe.isActive,
    created_at: iframe.createdAt,
    updated_at: iframe.updatedAt,
    ...(iframe.contract ? { contract: serializeContract(iframe.contract) } : {}),
  };
}

export interface AuditLogDTO {
  id: string;
  user_id: string | null;
  user_name: string | null;
  user_email: string | null;
  action: string;
  entity: string | null;
  entity_id: string | null;
  description: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: Date;
}

export function serializeAuditLog(log: AuditLog): AuditLogDTO {
  return {
    id: log.id,
    user_id: log.userId,
    user_name: log.userName,
    user_email: log.userEmail,
    action: log.action,
    entity: log.entity,
    entity_id: log.entityId,
    description: log.description,
    ip_address: log.ipAddress,
    user_agent: log.userAgent,
    created_at: log.createdAt,
  };
}

export function serializeUser(user: UserWithContracts): UserDTO {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    is_active: user.isActive,
    allowed_screens: effectiveScreens(user),
    created_at: user.createdAt,
    updated_at: user.updatedAt,
    // password_hash omitido de proposito.
    ...(user.contracts
      ? { contracts: user.contracts.map((c) => serializeContract(c.contract)) }
      : {}),
  };
}
