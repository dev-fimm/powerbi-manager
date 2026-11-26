import { IframeType, Prisma, Role } from '@prisma/client';
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { authenticate } from '../middlewares/auth';
import {
  assertContractAccess,
  assertContractWriteAccess,
  getAccessibleContractIds,
  hasFullAccess,
  requireManager,
} from '../middlewares/rbac';
import { asyncHandler } from '../utils/async';
import { AuditAction, recordLog } from '../utils/audit';
import { AppError, ForbiddenError, NotFoundError } from '../utils/errors';
import {
  assertNotOwnOrigin,
  normalizeIframeUrl,
  validateIframeUrl,
} from '../utils/iframeUrl';
import { serializeIframe } from '../utils/serialize';
import {
  createIframeSchema,
  listIframesQuerySchema,
  updateIframeSchema,
  uuidParam,
} from '../validators/schemas';

export const iframeRoutes = Router();

iframeRoutes.use(authenticate);

/**
 * Aplicacoes externas aceitam URL livre; por isso so ADMIN e DESENVOLVEDOR
 * cadastram, editam ou excluem. O GESTOR segue gerenciando Power BI.
 */
function assertCanManageApps(user: Express.AuthenticatedUser): void {
  if (!hasFullAccess(user)) {
    throw new ForbiddenError(
      'Somente ADMIN e DESENVOLVEDOR podem cadastrar ou alterar aplicacoes externas.',
    );
  }
}

const typeLabel = (type: IframeType): string =>
  type === IframeType.APLICACAO ? 'Aplicacao' : 'Power BI';

/**
 * GET /api/iframes
 * Sempre filtrado pelos contratos que o usuario pode acessar.
 * VISUALIZADOR ve apenas iframes ativos (regra 2 + regra 5).
 */
iframeRoutes.get(
  '/',
  asyncHandler(async (req, res) => {
    const query = listIframesQuerySchema.parse(req.query);
    const accessibleIds = await getAccessibleContractIds(req.user!);

    // Se o usuario pediu um contrato especifico, ele precisa ter acesso a ele.
    if (query.contract_id) {
      await assertContractAccess(req.user!, query.contract_id);
    }

    const where: Prisma.IframeWhereInput = {
      ...(accessibleIds ? { contractId: { in: accessibleIds } } : {}),
      ...(query.contract_id ? { contractId: query.contract_id } : {}),
      ...(query.is_active !== undefined ? { isActive: query.is_active } : {}),
      ...(req.user!.role === Role.VISUALIZADOR ? { isActive: true } : {}),
      ...(query.search
        ? { title: { contains: query.search, mode: 'insensitive' } }
        : {}),
    };

    const iframes = await prisma.iframe.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { contract: true },
    });

    res.json(iframes.map((i) => serializeIframe(i, req.user!.role)));
  }),
);

/** GET /api/iframes/:id */
iframeRoutes.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = uuidParam.parse(req.params);

    const iframe = await prisma.iframe.findUnique({
      where: { id },
      include: { contract: true },
    });
    if (!iframe) throw new NotFoundError('Iframe nao encontrado.');

    await assertContractAccess(req.user!, iframe.contractId);

    if (req.user!.role === Role.VISUALIZADOR && !iframe.isActive) {
      throw new NotFoundError('Iframe nao encontrado.');
    }

    res.json(serializeIframe(iframe, req.user!.role));
  }),
);

/**
 * POST /api/iframes
 * A URL ja foi validada pelo zod (regra 4). Aqui garantimos que o contrato
 * existe e que o usuario tem permissao de escrita nele (regra 3).
 */
iframeRoutes.post(
  '/',
  requireManager,
  asyncHandler(async (req, res) => {
    const data = createIframeSchema.parse(req.body);

    const contract = await prisma.contract.findUnique({
      where: { id: data.contract_id },
    });
    if (!contract) throw new NotFoundError('Contrato informado nao existe.');

    await assertContractWriteAccess(req.user!, data.contract_id);

    if (data.type === IframeType.APLICACAO) {
      assertCanManageApps(req.user!);
      assertNotOwnOrigin(req, data.power_bi_url);
    }

    const iframe = await prisma.iframe.create({
      data: {
        title: data.title,
        type: data.type,
        powerBiUrl: normalizeIframeUrl(data.power_bi_url),
        // Nova aba so existe para aplicacoes; Power BI sempre grava false.
        allowNewTab: data.type === IframeType.APLICACAO && data.allow_new_tab,
        description: data.description ?? null,
        contractId: data.contract_id,
        isActive: data.is_active,
      },
      include: { contract: true },
    });

    await recordLog(req, {
      action: AuditAction.IFRAME_CREATE,
      entity: 'Iframe',
      entityId: iframe.id,
      description: `Iframe "${iframe.title}" (${typeLabel(iframe.type)}${
        iframe.allowNewTab ? ', nova aba permitida' : ''
      }) criado no contrato "${iframe.contract.name}".`,
    });

    res.status(201).json(serializeIframe(iframe, req.user!.role));
  }),
);

/** PUT /api/iframes/:id */
iframeRoutes.put(
  '/:id',
  requireManager,
  asyncHandler(async (req, res) => {
    const { id } = uuidParam.parse(req.params);
    const data = updateIframeSchema.parse(req.body);

    const current = await prisma.iframe.findUnique({ where: { id } });
    if (!current) throw new NotFoundError('Iframe nao encontrado.');

    // Precisa ter acesso ao contrato de origem...
    await assertContractWriteAccess(req.user!, current.contractId);

    // Aplicacao externa: so ADMIN/DESENVOLVEDOR mexem, seja o registro atual
    // uma aplicacao (editar, ativar/desativar) ou o resultado da edicao ser
    // uma (GESTOR convertendo um Power BI em aplicacao).
    const finalType = data.type ?? current.type;
    if (current.type === IframeType.APLICACAO || finalType === IframeType.APLICACAO) {
      assertCanManageApps(req.user!);
    }

    // Tipo e URL chegam separados no payload: confere a combinacao final
    // (ex.: trocar APLICACAO -> POWER_BI sem mandar URL nova reprova a atual).
    if (data.type !== undefined || data.power_bi_url !== undefined) {
      const finalUrl = data.power_bi_url ?? current.powerBiUrl;
      const urlError = validateIframeUrl(finalType, finalUrl);
      if (urlError) throw new AppError(urlError, 422);
      if (finalType === IframeType.APLICACAO) assertNotOwnOrigin(req, finalUrl);
    }

    // ...e tambem ao contrato de destino, caso esteja movendo o iframe.
    if (data.contract_id && data.contract_id !== current.contractId) {
      const target = await prisma.contract.findUnique({ where: { id: data.contract_id } });
      if (!target) throw new NotFoundError('Contrato de destino nao existe.');
      await assertContractWriteAccess(req.user!, data.contract_id);
    }

    const iframe = await prisma.iframe.update({
      where: { id },
      data: {
        title: data.title,
        type: data.type,
        ...(data.power_bi_url
          ? { powerBiUrl: normalizeIframeUrl(data.power_bi_url) }
          : {}),
        // Fora de APLICACAO o campo nao tem sentido: zera (ex.: aplicacao
        // convertida em Power BI nao pode carregar a permissao junto).
        allowNewTab: finalType === IframeType.APLICACAO ? data.allow_new_tab : false,
        ...(data.description !== undefined ? { description: data.description ?? null } : {}),
        contractId: data.contract_id,
        isActive: data.is_active,
      },
      include: { contract: true },
    });

    // Quem expoe o link e uma decisao de seguranca: fica registrada.
    const newTabChanged = iframe.allowNewTab !== current.allowNewTab;
    await recordLog(req, {
      action: AuditAction.IFRAME_UPDATE,
      entity: 'Iframe',
      entityId: iframe.id,
      description: `Iframe "${iframe.title}" (${typeLabel(iframe.type)}) atualizado${
        newTabChanged
          ? `; abertura em nova aba ${iframe.allowNewTab ? 'PERMITIDA' : 'BLOQUEADA'}`
          : ''
      }.`,
    });

    res.json(serializeIframe(iframe, req.user!.role));
  }),
);

/** DELETE /api/iframes/:id */
iframeRoutes.delete(
  '/:id',
  requireManager,
  asyncHandler(async (req, res) => {
    const { id } = uuidParam.parse(req.params);

    const current = await prisma.iframe.findUnique({ where: { id } });
    if (!current) throw new NotFoundError('Iframe nao encontrado.');

    await assertContractWriteAccess(req.user!, current.contractId);
    if (current.type === IframeType.APLICACAO) assertCanManageApps(req.user!);

    await prisma.iframe.delete({ where: { id } });

    await recordLog(req, {
      action: AuditAction.IFRAME_DELETE,
      entity: 'Iframe',
      entityId: id,
      description: `Iframe "${current.title}" (${typeLabel(current.type)}) excluido.`,
    });

    res.status(204).send();
  }),
);
