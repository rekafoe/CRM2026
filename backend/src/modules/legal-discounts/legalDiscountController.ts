import { Request, Response } from 'express';
import { getDb } from '../../config/database';
import { AuthenticatedRequest } from '../../middleware/auth';
import { LegalDiscountRepository } from './legalDiscountRepository';
import { LegalDiscountOrderService } from './legalDiscountOrderService';
import { DiscountApprovalStatus, LegalDiscountProfileStatus, PromoRuleType, ScaleType } from './types';

function requireAdmin(req: Request, res: Response): boolean {
  const user = (req as AuthenticatedRequest).user;
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: 'Доступно только администраторам' });
    return false;
  }
  return true;
}

function requireAdminOrManager(req: Request, res: Response): boolean {
  const user = (req as AuthenticatedRequest).user;
  if (!user || (user.role !== 'admin' && user.role !== 'manager')) {
    res.status(403).json({ error: 'Недостаточно прав для изменения условий скидок юрлиц' });
    return false;
  }
  return true;
}

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export class LegalDiscountController {
  // ===== Settings =====
  static async getSettings(_req: Request, res: Response) {
    const db = await getDb();
    const settings = await LegalDiscountRepository.getGlobalSettings(db);
    res.json(settings);
  }

  static async updateSettings(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const prev = await LegalDiscountRepository.getGlobalSettings(db);
      const updated = await LegalDiscountRepository.updateGlobalSettings(db, req.body || {});
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'settings',
        entityId: null,
        action: 'update',
        oldValue: prev,
        newValue: updated,
        userId: authUser?.id ?? null,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  // ===== Groups =====
  static async listGroups(_req: Request, res: Response) {
    const db = await getDb();
    const groups = await LegalDiscountRepository.listGroups(db);
    res.json(groups);
  }

  static async createGroup(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const created = await LegalDiscountRepository.createGroup(db, req.body || {});
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'group',
        entityId: created.id,
        action: 'create',
        newValue: created,
        userId: authUser?.id ?? null,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async updateGroup(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID группы' });
      return;
    }
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const prev = await LegalDiscountRepository.getGroupById(db, id);
      const updated = await LegalDiscountRepository.updateGroup(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Группа не найдена' });
        return;
      }
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'group',
        entityId: id,
        action: 'update',
        oldValue: prev,
        newValue: updated,
        userId: authUser?.id ?? null,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async deleteGroup(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID группы' });
      return;
    }
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const prev = await LegalDiscountRepository.getGroupById(db, id);
    const deleted = await LegalDiscountRepository.deleteGroup(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Группа не найдена' });
      return;
    }
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'group',
      entityId: id,
      action: 'delete',
      oldValue: prev,
      userId: authUser?.id ?? null,
    });
    res.status(204).end();
  }

  // ===== Scales =====
  static async listScales(req: Request, res: Response) {
    const db = await getDb();
    const scaleType = typeof req.query.scaleType === 'string'
      ? (req.query.scaleType as ScaleType)
      : undefined;
    const activeOnly = req.query.activeOnly === 'true' || req.query.activeOnly === '1';
    const scales = await LegalDiscountRepository.listScales(db, { scaleType, activeOnly });
    res.json(scales);
  }

  static async createScale(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const created = await LegalDiscountRepository.createScale(db, req.body || {});
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'scale',
        entityId: created.id,
        action: 'create',
        newValue: created,
        userId: authUser?.id ?? null,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async updateScale(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID шкалы' });
      return;
    }
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const prev = await LegalDiscountRepository.getScaleById(db, id);
      const updated = await LegalDiscountRepository.updateScale(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Шкала не найдена' });
        return;
      }
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'scale',
        entityId: id,
        action: 'update',
        oldValue: prev,
        newValue: updated,
        userId: authUser?.id ?? null,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async deleteScale(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID шкалы' });
      return;
    }
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const prev = await LegalDiscountRepository.getScaleById(db, id);
    const deleted = await LegalDiscountRepository.deleteScale(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Шкала не найдена' });
      return;
    }
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'scale',
      entityId: id,
      action: 'delete',
      oldValue: prev,
      userId: authUser?.id ?? null,
    });
    res.status(204).end();
  }

  // ===== Profiles =====
  static async listProfiles(req: Request, res: Response) {
    const db = await getDb();
    const customerId = req.query.customerId ? parseId(String(req.query.customerId)) ?? undefined : undefined;
    const legalGroupId = req.query.legalGroupId ? parseId(String(req.query.legalGroupId)) ?? undefined : undefined;
    const status = typeof req.query.status === 'string' && req.query.status.trim()
      ? (req.query.status.trim() as LegalDiscountProfileStatus)
      : undefined;
    const profiles = await LegalDiscountRepository.listProfiles(db, {
      customerId,
      legalGroupId,
      status,
    });
    res.json(profiles);
  }

  static async createProfile(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const created = await LegalDiscountRepository.createProfile(db, {
        ...(req.body || {}),
        createdBy: authUser?.id ?? null,
      });
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'profile',
        entityId: created.id,
        action: 'create',
        newValue: created,
        userId: authUser?.id ?? null,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async updateProfile(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID профиля' });
      return;
    }
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const prev = await LegalDiscountRepository.getProfileById(db, id);
      const updated = await LegalDiscountRepository.updateProfile(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Профиль не найден' });
        return;
      }
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'profile',
        entityId: id,
        action: 'update',
        oldValue: prev,
        newValue: updated,
        userId: authUser?.id ?? null,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async deleteProfile(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID профиля' });
      return;
    }
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const prev = await LegalDiscountRepository.getProfileById(db, id);
    const deleted = await LegalDiscountRepository.deleteProfile(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Профиль не найден' });
      return;
    }
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'profile',
      entityId: id,
      action: 'delete',
      oldValue: prev,
      userId: authUser?.id ?? null,
    });
    res.status(204).end();
  }

  // ===== Contract Price Rules (Phase 2) =====
  static async listContractRules(req: Request, res: Response) {
    const profileId = parseId(req.params.profileId);
    if (!profileId) {
      res.status(400).json({ error: 'Некорректный ID профиля' });
      return;
    }
    const db = await getDb();
    const rules = await LegalDiscountRepository.listContractRules(db, profileId);
    res.json(rules);
  }

  static async createContractRule(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const profileId = parseId(req.params.profileId);
    if (!profileId) {
      res.status(400).json({ error: 'Некорректный ID профиля' });
      return;
    }
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const created = await LegalDiscountRepository.createContractRule(db, {
        ...(req.body || {}),
        profileId,
      });
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'contract_rule',
        entityId: created.id,
        action: 'create',
        newValue: created,
        userId: authUser?.id ?? null,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async updateContractRule(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID правила' });
      return;
    }
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const prev = await LegalDiscountRepository.getContractRuleById(db, id);
      const updated = await LegalDiscountRepository.updateContractRule(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Правило не найдено' });
        return;
      }
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'contract_rule',
        entityId: id,
        action: 'update',
        oldValue: prev,
        newValue: updated,
        userId: authUser?.id ?? null,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async deleteContractRule(req: Request, res: Response) {
    if (!requireAdminOrManager(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID правила' });
      return;
    }
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const prev = await LegalDiscountRepository.getContractRuleById(db, id);
    const deleted = await LegalDiscountRepository.deleteContractRule(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Правило не найдено' });
      return;
    }
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'contract_rule',
      entityId: id,
      action: 'delete',
      oldValue: prev,
      userId: authUser?.id ?? null,
    });
    res.status(204).end();
  }

  // ===== Promo Rules (Phase 2) =====
  static async listPromoRules(req: Request, res: Response) {
    const db = await getDb();
    const activeOnly = req.query.activeOnly === 'true' || req.query.activeOnly === '1';
    const ruleType =
      typeof req.query.ruleType === 'string' && req.query.ruleType.trim()
        ? (req.query.ruleType.trim() as PromoRuleType)
        : undefined;
    const rules = await LegalDiscountRepository.listPromoRules(db, { activeOnly, ruleType });
    res.json(rules);
  }

  static async createPromoRule(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const created = await LegalDiscountRepository.createPromoRule(db, req.body || {});
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'promo_rule',
        entityId: created.id,
        action: 'create',
        newValue: created,
        userId: authUser?.id ?? null,
      });
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async updatePromoRule(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID акции' });
      return;
    }
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const prev = await LegalDiscountRepository.getPromoRuleById(db, id);
      const updated = await LegalDiscountRepository.updatePromoRule(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Акция не найдена' });
        return;
      }
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'promo_rule',
        entityId: id,
        action: 'update',
        oldValue: prev,
        newValue: updated,
        userId: authUser?.id ?? null,
      });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async deletePromoRule(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID акции' });
      return;
    }
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const prev = await LegalDiscountRepository.getPromoRuleById(db, id);
    const deleted = await LegalDiscountRepository.deletePromoRule(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Акция не найдена' });
      return;
    }
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'promo_rule',
      entityId: id,
      action: 'delete',
      oldValue: prev,
      userId: authUser?.id ?? null,
    });
    res.status(204).end();
  }

  // ===== Audit Log (Phase 2) =====
  static async listAuditLog(req: Request, res: Response) {
    const db = await getDb();
    const entityType =
      typeof req.query.entityType === 'string' && req.query.entityType.trim()
        ? req.query.entityType.trim()
        : undefined;
    const entityId = req.query.entityId ? parseId(String(req.query.entityId)) ?? undefined : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const entries = await LegalDiscountRepository.listAuditLog(db, { entityType, entityId, limit });
    res.json(entries);
  }

  // ===== Role Limits (Phase 3) =====
  static async listRoleLimits(_req: Request, res: Response) {
    const db = await getDb();
    const list = await LegalDiscountRepository.listRoleLimits(db);
    res.json(list);
  }

  static async getMyRoleLimit(req: Request, res: Response) {
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const limit = await LegalDiscountRepository.resolveEffectiveRoleLimit(db, {
      id: authUser?.id,
      role: authUser?.role,
    });
    res.json(limit);
  }

  static async upsertRoleLimit(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    try {
      const db = await getDb();
      const authUser = (req as AuthenticatedRequest).user;
      const saved = await LegalDiscountRepository.upsertRoleLimit(db, req.body || {});
      await LegalDiscountRepository.logAudit(db, {
        entityType: 'role_limit',
        entityId: saved.id,
        action: 'upsert',
        newValue: saved,
        userId: authUser?.id ?? null,
      });
      res.json(saved);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  }

  static async deleteRoleLimit(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID лимита' });
      return;
    }
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const deleted = await LegalDiscountRepository.deleteRoleLimit(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Лимит не найден' });
      return;
    }
    await LegalDiscountRepository.logAudit(db, {
      entityType: 'role_limit',
      entityId: id,
      action: 'delete',
      userId: authUser?.id ?? null,
    });
    res.status(204).end();
  }

  // ===== Approval Requests (Phase 3) =====
  static async listApprovals(req: Request, res: Response) {
    const db = await getDb();
    const authUser = (req as AuthenticatedRequest).user;
    const status =
      typeof req.query.status === 'string' && req.query.status.trim()
        ? (req.query.status.trim() as DiscountApprovalStatus)
        : undefined;
    const orderId = req.query.orderId ? parseId(String(req.query.orderId)) ?? undefined : undefined;
    const mine = req.query.mine === '1' || req.query.mine === 'true';
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const rows = await LegalDiscountRepository.listApprovalRequests(db, {
      status,
      orderId,
      requestedByUserId: mine && authUser?.id ? authUser.id : undefined,
      limit,
    });
    res.json(rows);
  }

  static async createApprovalRequest(req: Request, res: Response) {
    const orderId = parseId(req.params.orderId);
    if (!orderId) {
      res.status(400).json({ error: 'Некорректный ID заказа' });
      return;
    }
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser?.id) {
      res.status(401).json({ error: 'Требуется авторизация' });
      return;
    }
    try {
      const body = req.body || {};
      const created = await LegalDiscountOrderService.requestDiscountApproval(orderId, {
        requestedDiscountPercent: Number(body.requestedDiscountPercent),
        reason: String(body.reason ?? ''),
        actor: { id: authUser.id, role: authUser.role },
      });
      res.status(201).json(created);
    } catch (err: any) {
      res.status(Number(err?.status) || 400).json({ error: err?.message || 'Ошибка создания заявки' });
    }
  }

  static async decideApproval(req: Request, res: Response) {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID заявки' });
      return;
    }
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser?.id) {
      res.status(401).json({ error: 'Требуется авторизация' });
      return;
    }
    const decision = req.body?.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      res.status(400).json({ error: 'decision должен быть approved или rejected' });
      return;
    }
    try {
      const updated = await LegalDiscountOrderService.decideDiscountApproval(id, {
        decision,
        comment: typeof req.body?.comment === 'string' ? req.body.comment : undefined,
        actor: { id: authUser.id, role: authUser.role },
      });
      res.json(updated);
    } catch (err: any) {
      res.status(Number(err?.status) || 400).json({ error: err?.message || 'Ошибка обработки заявки' });
    }
  }

  static async cancelApproval(req: Request, res: Response) {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный ID заявки' });
      return;
    }
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser?.id) {
      res.status(401).json({ error: 'Требуется авторизация' });
      return;
    }
    try {
      const updated = await LegalDiscountOrderService.cancelDiscountApproval(id, {
        actor: { id: authUser.id, role: authUser.role },
      });
      res.json(updated);
    } catch (err: any) {
      res.status(Number(err?.status) || 400).json({ error: err?.message || 'Ошибка отмены заявки' });
    }
  }

  // ===== Order Preview =====
  static async previewOrderDiscount(req: Request, res: Response) {
    const orderId = parseId(req.params.orderId);
    if (!orderId) {
      res.status(400).json({ error: 'Некорректный ID заказа' });
      return;
    }
    const breakdown = await LegalDiscountOrderService.previewOrderLegalDiscount(orderId);
    if (!breakdown) {
      res.status(404).json({ error: 'Расчёт скидки юрлица недоступен для этого заказа' });
      return;
    }
    res.json(breakdown);
  }
}
