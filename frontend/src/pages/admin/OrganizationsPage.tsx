import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { AdminPageLayout } from '../../components/admin/AdminPageLayout';
import { Alert, Button, Modal } from '../../components/common';
import {
  getOrganizations,
  createOrganization,
  updateOrganization,
  deleteOrganization,
  getReceiptTemplate,
  saveReceiptTemplate,
  getOrderBlankTemplate,
  saveOrderBlankTemplate,
  type Organization,
} from '../../api';
import { ReceiptTemplateEditor } from '../../components/admin/ReceiptTemplateEditor';
import './OrganizationsPage.css';

const RECEIPT_PLACEHOLDERS = [
  '{{logo}}', '{{companyName}}', '{{unp}}', '{{legalAddress}}', '{{phone}}',
  '{{receiptNumber}}', '{{orderNumber}}', '{{orderDate}}',
  '{{itemsTable}}', '{{totalStr}}', '{{summaryLine}}', '{{manager}}',
];
const ORDER_BLANK_PLACEHOLDERS = [
  '{{logo}}', '{{companyName}}', '{{companyPhone}}', '{{companyAddress}}', '{{companySchedule}}',
  '{{orderNumber}}', '{{createdDate}}', '{{readyDate}}', '{{pickupPoint}}', '{{customerName}}', '{{customerPhone}}',
  '{{cost}}', '{{prepaymentAmount}}', '{{debt}}', '{{totalAmount}}', '{{itemsTable}}', '{{executedBy}}',
];

export const OrganizationsPage: React.FC = () => {
  const navigate = useNavigate();
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingOrg, setEditingOrg] = useState<Organization | null>(null);
  const [form, setForm] = useState<Partial<Organization>>({});
  const [saving, setSaving] = useState(false);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [templateType, setTemplateType] = useState<'receipt' | 'order-blank'>('receipt');
  const [templateOrg, setTemplateOrg] = useState<Organization | null>(null);
  const [templateContent, setTemplateContent] = useState('');
  const [templateSaving, setTemplateSaving] = useState(false);

  const loadOrganizations = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await getOrganizations();
      setOrganizations(Array.isArray(res.data) ? res.data : []);
    } catch (err: any) {
      setError(err?.message || 'Не удалось загрузить организации');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOrganizations();
  }, [loadOrganizations]);

  const handleCreate = () => {
    setEditingOrg(null);
    setForm({ name: '', unp: '', is_default: 0, sort_order: 0, vat_rate: null });
  };

  const handleEdit = (org: Organization) => {
    setEditingOrg(org);
    setForm({ ...org });
  };

  const handleSave = async () => {
    if (!form.name?.trim()) {
      setError('Укажите название организации');
      return;
    }
    try {
      setSaving(true);
      setError(null);
      if (editingOrg?.id) {
        await updateOrganization(editingOrg.id, form);
      } else {
        await createOrganization(form);
      }
      await loadOrganizations();
      setEditingOrg(null);
      setForm({});
    } catch (err: any) {
      setError(err?.message || 'Не удалось сохранить');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: number) => {
    if (!window.confirm('Удалить организацию? Заказы с этой организацией останутся без привязки.')) return;
    try {
      await deleteOrganization(id);
      await loadOrganizations();
      if (editingOrg?.id === id) setEditingOrg(null);
    } catch (err: any) {
      setError(err?.message || 'Не удалось удалить');
    }
  };

  const openTemplateEditor = async (org: Organization, type: 'receipt' | 'order-blank') => {
    setTemplateOrg(org);
    setTemplateType(type);
    setTemplateModalOpen(true);
    try {
      const res = type === 'receipt' ? await getReceiptTemplate(org.id) : await getOrderBlankTemplate(org.id);
      setTemplateContent(res.data?.html_content || '');
    } catch {
      setTemplateContent('');
    }
  };

  const handleSaveTemplate = async () => {
    if (!templateOrg) return;
    try {
      setTemplateSaving(true);
      if (templateType === 'receipt') {
        await saveReceiptTemplate(templateOrg.id, templateContent);
      } else {
        await saveOrderBlankTemplate(templateOrg.id, templateContent);
      }
      setTemplateModalOpen(false);
      setTemplateOrg(null);
    } catch (err: any) {
      setError(err?.message || 'Не удалось сохранить шаблон');
    } finally {
      setTemplateSaving(false);
    }
  };

  const handleLogoChange = useCallback(async (logoUrl: string | null) => {
    if (!templateOrg) return;
    try {
      await updateOrganization(templateOrg.id, { logo_url: logoUrl ?? undefined });
      setTemplateOrg((prev) => (prev ? { ...prev, logo_url: logoUrl ?? undefined } : null));
      await loadOrganizations();
    } catch (err: any) {
      setError(err?.message || 'Не удалось обновить логотип');
    }
  }, [templateOrg, loadOrganizations]);

  return (
    <AdminPageLayout title="Организации" icon="" onBack={() => navigate('/adminpanel')}>
      <div className="organizations-page">
        {error && <Alert type="error" onClose={() => setError(null)}>{error}</Alert>}

        <div className="organizations-actions">
          <Button onClick={handleCreate}>+ Добавить организацию</Button>
        </div>

        {(editingOrg || Object.keys(form).length) ? (
          <div className="organizations-form-card">
            <h3>{editingOrg ? 'Редактировать' : 'Новая организация'}</h3>
            <div className="form-grid">
              <label>Логотип</label>
              <div className="org-logo-upload">
                {(form.logo_url || editingOrg?.logo_url) ? (
                  <div className="org-logo-preview">
                    <img src={form.logo_url || editingOrg?.logo_url} alt="Логотип" style={{ maxWidth: 120, maxHeight: 50, objectFit: 'contain' }} />
                    <button type="button" className="btn-link danger" onClick={() =>setForm({ ...form, logo_url: '' })}>Удалить</button>
                  </div>
                ) : null}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/jpg,image/gif,image/webp"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = () => setForm({ ...form, logo_url: reader.result as string });
                    reader.readAsDataURL(file);
                    e.target.value = '';
                  }}
                />
                <span className="org-logo-hint">PNG, JPG до 200 KB. В шаблоне используйте {'{{logo}}'}</span>
              </div>
              <label>Название *</label>
              <input value={form.name || ''} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="ООО «Название»" />
              <label>УНП</label>
              <input value={form.unp || ''} onChange={(e) => setForm({ ...form, unp: e.target.value })} placeholder="193679900" />
              <label>Юр. адрес</label>
              <input value={form.legal_address || ''} onChange={(e) => setForm({ ...form, legal_address: e.target.value })} />
              <label>Телефон</label>
              <input value={form.phone || ''} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              <label>Email</label>
              <input type="email" value={form.email || ''} onChange={(e) => setForm({ ...form, email: e.target.value })} />
              <label>Банковские реквизиты</label>
              <textarea value={form.bank_details || ''} onChange={(e) => setForm({ ...form, bank_details: e.target.value })} rows={3} />
              <label>Ставка НДС, % (пусто — без НДС)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.vat_rate != null && form.vat_rate > 0 ? String(form.vat_rate) : ''}
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  setForm({ ...form, vat_rate: raw === '' ? null : Number(raw) });
                }}
                placeholder="Без НДС"
              />
              <label className="checkbox-row">
                <input type="checkbox" checked={!!form.is_default} onChange={(e) => setForm({ ...form, is_default: e.target.checked ? 1 : 0 })} />
                По умолчанию
              </label>
            </div>
            <div className="form-actions">
              <Button onClick={handleSave} disabled={saving}>{saving ? 'Сохранение...' : 'Сохранить'}</Button>
              <Button variant="secondary" onClick={() => { setEditingOrg(null); setForm({}); }}>Отмена</Button>
            </div>
          </div>
        ) : null}

        <div className="organizations-list">
          {loading ? <p>Загрузка...</p> : (
            <table className="organizations-table">
              <thead>
                <tr>
                  <th>Название</th>
                  <th>УНП</th>
                  <th>НДС</th>
                  <th>По умолчанию</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {organizations.map((org) => (
                  <tr key={org.id}>
                    <td>{org.name}</td>
                    <td>{org.unp || '—'}</td>
                    <td>{org.vat_rate != null && org.vat_rate > 0 ? `${org.vat_rate}%` : 'Без НДС'}</td>
                    <td>{org.is_default ? 'Да' : ''}</td>
                    <td>
                      <button className="btn-link" onClick={() =>handleEdit(org)}>Изменить</button>
                      {' '}
                      <button className="btn-link" onClick={() =>openTemplateEditor(org, 'receipt')}>Чек</button>
                      {' '}
                      <button className="btn-link" onClick={() =>openTemplateEditor(org, 'order-blank')}>Бланк</button>
                      {' '}
                      {!org.is_default && (
                        <button className="btn-link danger" onClick={() =>handleDelete(org.id)}>Удалить</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <Modal isOpen={templateModalOpen} onClose={() => setTemplateModalOpen(false)} title={templateType === 'receipt' ? `Товарный чек: ${templateOrg?.name || ''}` : `Бланк заказа: ${templateOrg?.name || ''}`} size="xl">
          <ReceiptTemplateEditor
            htmlContent={templateContent}
            onChange={setTemplateContent}
            placeholders={templateType === 'receipt' ? RECEIPT_PLACEHOLDERS : ORDER_BLANK_PLACEHOLDERS}
            templateType={templateType}
            organizationData={templateOrg}
            onSave={handleSaveTemplate}
            saving={templateSaving}
            onClose={() => setTemplateModalOpen(false)}
            onLogoChange={handleLogoChange}
          />
        </Modal>
      </div>
    </AdminPageLayout>
  );
};

export default OrganizationsPage;
