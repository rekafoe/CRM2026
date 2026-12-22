import { Request, Response } from 'express';
import { getDb } from '../../config/database';
import { AuthenticatedRequest } from '../../middleware/auth';
import { LegalDiscountRepository } from './legalDiscountRepository';
import { LegalDiscountOrderService } from './legalDiscountOrderService';
import { LegalDiscountProfileStatus, ScaleType } from './types';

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
      const updated = await LegalDiscountRepository.updateGlobalSettings(db, req.body || {});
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
      const created = await LegalDiscountRepository.createGroup(db, req.body || {});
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
      const updated = await LegalDiscountRepository.updateGroup(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Группа не найдена' });
        return;
      }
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
    const deleted = await LegalDiscountRepository.deleteGroup(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Группа не найдена' });
      return;
    }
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
      const created = await LegalDiscountRepository.createScale(db, req.body || {});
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
      const updated = await LegalDiscountRepository.updateScale(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Шкала не найдена' });
        return;
      }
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
    const deleted = await LegalDiscountRepository.deleteScale(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Шкала не найдена' });
      return;
    }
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
      const updated = await LegalDiscountRepository.updateProfile(db, id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Профиль не найден' });
        return;
      }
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
    const deleted = await LegalDiscountRepository.deleteProfile(db, id);
    if (!deleted) {
      res.status(404).json({ error: 'Профиль не найден' });
      return;
    }
    res.status(204).end();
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
