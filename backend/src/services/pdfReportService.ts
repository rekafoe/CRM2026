import { bynSymbolHtmlForPrint } from '../utils/byCurrencyBYN';
import { amountInWordsBel as formatAmountInWordsBel } from '../utils/amountInWordsBel';
import { applyVatToAmounts, normalizeVatRate } from '../utils/documentVat';
import { pricedSlices } from '../utils/pricedSlices';
import { documentSourceHash, issueOrReuse } from './issuedDocumentService';
import {
  buildCommodityReceiptItemRows,
  formatReceiptPaperCaptionFromItemParams,
  receiptPrintLineName,
} from './commodityReceiptLabels';
import { MaterialService } from './materialService';
import { getDb } from '../config/database';
import { hasColumn } from '../utils/tableSchemaCache';
import { buildOrderNumberFromSourceAndId } from '../utils/orderNumberGenerator';
import { computeItemLineTotal, computeOrderAmounts, discountedItemAmounts } from '../utils/orderAmounts';
import { formatOrderPickupPoint, parseWebsiteOrderDeliveryJson } from '../types/websiteOrderDelivery';
import * as fs from 'fs';
import * as path from 'path';
import { launchPuppeteerBrowser } from '../utils/puppeteerLaunch';
import { convertHtmlToPdfWithWkhtmltopdf, isWkhtmltopdfAvailable } from '../utils/htmlToPdf';
import type { Browser } from 'puppeteer';

/** Переиспользуемый экземпляр браузера — избегаем ~800ms на каждый запрос */
let _browser: Browser | null = null;
let _browserPromise: Promise<Browser> | null = null;

function resetBrowserState(): void {
  _browser = null;
  _browserPromise = null;
}

async function getBrowser(): Promise<Browser> {
  if (_browser?.connected) return _browser;
  if (_browserPromise) return _browserPromise;
  _browserPromise = launchPuppeteerBrowser()
    .then((browser) => {
      _browser = browser;
      browser.on('disconnected', () => {
        resetBrowserState();
      });
      return browser;
    })
    .catch((error) => {
      resetBrowserState();
      throw error;
    });
  return _browserPromise;
}

export interface StockReportData {
  materials: Array<{
    id: number;
    name: string;
    unit: string;
    quantity: number;
    min_quantity: number;
    category_name?: string;
    supplier_name?: string;
    status: 'ok' | 'low' | 'critical' | 'out_of_stock';
  }>;
  summary: {
    total: number;
    low_stock: number;
    critical: number;
    out_of_stock: number;
    ok: number;
  };
  generated_at: string;
  generated_by: string;
}

export class PDFReportService {
  /**
   * Генерация отчета об остатках материалов
   */
  static async generateStockReport(generatedBy: string): Promise<Buffer> {
    try {
      console.log(`Generating stock report for ${generatedBy}...`);
      
      // Получаем все материалы
      const allMaterials = await MaterialService.getAllMaterials();
      
      // Анализируем материалы
      const materials = allMaterials.map(material => {
        const minQuantity = material.min_quantity || 0;
        let status: 'ok' | 'low' | 'critical' | 'out_of_stock' = 'ok';

        if (material.quantity <= 0) {
          status = 'out_of_stock';
        } else if (material.quantity <= minQuantity) {
          status = 'critical';
        } else if (material.quantity <= minQuantity * 1.5) {
          status = 'low';
        }

        return {
          id: material.id,
          name: material.name,
          unit: material.unit,
          quantity: material.quantity,
          min_quantity: minQuantity,
          category_name: material.category_name,
          supplier_name: material.supplier_name,
          status
        };
      });

      // Подсчитываем статистику
      const summary = {
        total: materials.length,
        low_stock: materials.filter(m => m.status === 'low').length,
        critical: materials.filter(m => m.status === 'critical').length,
        out_of_stock: materials.filter(m => m.status === 'out_of_stock').length,
        ok: materials.filter(m => m.status === 'ok').length
      };

      const reportData: StockReportData = {
        materials,
        summary,
        generated_at: new Date().toLocaleString('ru-RU'),
        generated_by: generatedBy
      };

      // Генерируем HTML отчет
      const html = this.generateHTMLReport(reportData);
      
      // Конвертируем HTML в PDF
      const pdfBuffer = await this.convertHTMLToPDF(html, {});
      
      return pdfBuffer;
      
    } catch (error) {
      console.error('Error generating stock report:', error);
      throw error;
    }
  }

  /**
   * Генерация HTML отчета
   */
  private static generateHTMLReport(data: StockReportData): string {
    const { materials, summary, generated_at, generated_by } = data;
    
    // Сортируем материалы по статусу (проблемные сначала)
    const sortedMaterials = materials.sort((a, b) => {
      const statusOrder = { 'out_of_stock': 0, 'critical': 1, 'low': 2, 'ok': 3 };
      return statusOrder[a.status] - statusOrder[b.status];
    });

    const html = `
<!DOCTYPE html>
<html lang="ru">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Отчет об остатках материалов</title>
    <style>
        body {
            font-family: Arial, sans-serif;
            margin: 20px;
            color: #333;
        }
        .header {
            text-align: center;
            margin-bottom: 30px;
            border-bottom: 2px solid #007bff;
            padding-bottom: 20px;
        }
        .summary {
            display: flex;
            justify-content: space-around;
            margin-bottom: 30px;
            background: #f8f9fa;
            padding: 20px;
            border-radius: 8px;
        }
        .summary-item {
            text-align: center;
        }
        .summary-number {
            font-size: 24px;
            font-weight: bold;
            margin-bottom: 5px;
        }
        .summary-label {
            font-size: 14px;
            color: #666;
        }
        .status-ok { color: #28a745; }
        .status-low { color: #ffc107; }
        .status-critical { color: #fd7e14; }
        .status-out_of_stock { color: #dc3545; }
        table {
            width: 100%;
            border-collapse: collapse;
            margin-top: 20px;
        }
        th, td {
            border: 1px solid #ddd;
            padding: 12px;
            text-align: left;
        }
        th {
            background-color: #007bff;
            color: white;
        }
        tr:nth-child(even) {
            background-color: #f2f2f2;
        }
        .status-badge {
            padding: 4px 8px;
            border-radius: 4px;
            font-size: 12px;
            font-weight: bold;
        }
        .badge-ok { background-color: #d4edda; color: #155724; }
        .badge-low { background-color: #fff3cd; color: #856404; }
        .badge-critical { background-color: #f8d7da; color: #721c24; }
        .badge-out_of_stock { background-color: #f5c6cb; color: #721c24; }
        .footer {
            margin-top: 30px;
            text-align: center;
            color: #666;
            font-size: 12px;
        }
    </style>
</head>
<body>
    <div class="header">
        <h1> Отчет об остатках материалов</h1>
        <p>Сгенерирован: ${generated_at}</p>
        <p>Пользователь: ${generated_by}</p>
    </div>

    <div class="summary">
        <div class="summary-item">
            <div class="summary-number status-ok">${summary.ok}</div>
            <div class="summary-label">В норме</div>
        </div>
        <div class="summary-item">
            <div class="summary-number status-low">${summary.low_stock}</div>
            <div class="summary-label">Низкий остаток</div>
        </div>
        <div class="summary-item">
            <div class="summary-number status-critical">${summary.critical}</div>
            <div class="summary-label">Критический</div>
        </div>
        <div class="summary-item">
            <div class="summary-number status-out_of_stock">${summary.out_of_stock}</div>
            <div class="summary-label">Нет в наличии</div>
        </div>
        <div class="summary-item">
            <div class="summary-number">${summary.total}</div>
            <div class="summary-label">Всего материалов</div>
        </div>
    </div>

    <table>
        <thead>
            <tr>
                <th>ID</th>
                <th>Название</th>
                <th>Категория</th>
                <th>Поставщик</th>
                <th>Остаток</th>
                <th>Минимум</th>
                <th>Статус</th>
            </tr>
        </thead>
        <tbody>
            ${sortedMaterials.map(material => `
                <tr>
                    <td>${material.id}</td>
                    <td>${material.name}</td>
                    <td>${material.category_name || '-'}</td>
                    <td>${material.supplier_name || '-'}</td>
                    <td>${material.quantity} ${material.unit}</td>
                    <td>${material.min_quantity} ${material.unit}</td>
                    <td>
                        <span class="status-badge badge-${material.status}">
                            ${this.getStatusText(material.status)}
                        </span>
                    </td>
                </tr>
            `).join('')}
        </tbody>
    </table>

    <div class="footer">
        <p>Отчет сгенерирован автоматически системой CRM</p>
        <p>Время генерации: ${new Date().toLocaleString('ru-RU')}</p>
    </div>
</body>
</html>`;

    return html;
  }

  /**
   * Получение текста статуса
   */
  private static getStatusText(status: string): string {
    switch (status) {
      case 'ok': return 'В норме';
      case 'low': return 'Низкий остаток';
      case 'critical': return 'Критический';
      case 'out_of_stock': return 'Нет в наличии';
      default: return 'Неизвестно';
    }
  }

  /** Публичная обёртка для бланков, которым нужен тот же HTML→PDF, что и у отчётов. */
  static async renderHtmlPdf(html: string): Promise<Buffer> {
    return this.convertHTMLToPDF(html, {
      headerTemplate: '<div></div>',
      footerTemplate: '<div></div>',
    })
  }

  /**
   * Конвертация HTML в PDF
   */
  private static async convertHTMLToPDF(
    html: string,
    options?: { headerTemplate?: string; footerTemplate?: string }
  ): Promise<Buffer> {
    const hasCustomHeaderFooter = !!(options?.headerTemplate || options?.footerTemplate);
    const margin = {
      top: '20mm',
      right: '15mm',
      bottom: hasCustomHeaderFooter ? '30mm' : '20mm',
      left: '15mm',
    };

    try {
      const browser = await getBrowser();
      const page = await browser.newPage();
      try {
        await page.setContent(html, {
          waitUntil: 'load',
        });

        const defaultHeaderTemplate = `
        <div style="font-size: 10px; text-align: center; width: 100%; color: #666;">
          Отчет об остатках материалов - ${new Date().toLocaleDateString('ru-RU')}
        </div>
      `;
        const defaultFooterTemplate = `
        <div style="font-size: 10px; text-align: center; width: 100%; color: #666;">
          Страница <span class="pageNumber"></span> из <span class="totalPages"></span>
        </div>
      `;

        const pdfBuffer = await page.pdf({
          format: 'A4',
          printBackground: true,
          margin,
          displayHeaderFooter: hasCustomHeaderFooter || true,
          headerTemplate: options?.headerTemplate ?? defaultHeaderTemplate,
          footerTemplate: options?.footerTemplate ?? defaultFooterTemplate,
        });

        console.log('PDF generated successfully via puppeteer');
        return Buffer.from(pdfBuffer);
      } finally {
        await page.close();
      }
    } catch (error) {
      resetBrowserState();
      if (!isWkhtmltopdfAvailable()) {
        console.error('Error converting HTML to PDF:', error);
        throw error;
      }

      console.warn('Puppeteer unavailable, falling back to wkhtmltopdf', error);
      const pdfBuffer = await convertHtmlToPdfWithWkhtmltopdf(html, {
        top: margin.top,
        right: margin.right,
        bottom: margin.bottom,
        left: margin.left,
        headerTemplate: options?.headerTemplate,
        footerTemplate: options?.footerTemplate,
      });
      console.log('PDF generated successfully via wkhtmltopdf');
      return pdfBuffer;
    }
  }

  /**
   * Генерация PDF бланка заказа
   */
  static async generateOrderBlank(
    orderId: number, 
    companyPhones: string[] = ['+375 33 336 56 78'],
    executedBy?: string
  ): Promise<Buffer> {
    try {
      console.log(`Generating order blank for order ${orderId}...`);
      
      const db = await getDb();
      
      // Получаем заказ
      const order: any = await db.get(`
        SELECT 
          orders.*,
          users.name as executedByName,
          departments.name as fulfillment_department_name,
          departments.code as fulfillment_department_code
        FROM orders 
        LEFT JOIN users ON users.id = orders.userId
        LEFT JOIN departments ON departments.id = orders.fulfillment_department_id
        WHERE orders.id = ?
      `, [orderId]);

      if (!order) {
        throw new Error(`Заказ с ID ${orderId} не найден`);
      }

      // Получаем позиции заказа
      const items = await db.all(`
        SELECT 
          id,
          type,
          quantity,
          price,
          params
        FROM items
        WHERE orderId = ?
        ORDER BY id
      `, [orderId]);

      // Получаем максимальную дату готовности из позиций
      let readyDate: string | null = null;
      for (const item of items) {
        if (item.params) {
          try {
            const params = typeof item.params === 'string' ? JSON.parse(item.params) : item.params;
            if (params.readyDate) {
              const itemReadyDate = new Date(params.readyDate);
              if (!readyDate || itemReadyDate > new Date(readyDate)) {
                readyDate = params.readyDate;
              }
            }
          } catch (e) {
            // Игнорируем ошибки парсинга
          }
        }
      }

      // Форматируем даты
      let createdDate = '';
      try {
        const createdRaw = order.created_at ?? order.createdAt;
        if (createdRaw) {
          const date = new Date(createdRaw);
          if (!isNaN(date.getTime())) {
            createdDate = date.toLocaleDateString('ru-RU', { 
              day: '2-digit', 
              month: '2-digit', 
              year: 'numeric' 
            });
          }
        }
      } catch (e) {
        console.error('Error formatting created date:', e);
      }
      if (!createdDate) {
        createdDate = new Date().toLocaleDateString('ru-RU');
      }

      let readyDateFormatted = 'Не указана';
      try {
        if (readyDate) {
          const date = new Date(readyDate);
          if (!isNaN(date.getTime())) {
            readyDateFormatted = date.toLocaleString('ru-RU', {
              day: '2-digit',
              month: '2-digit',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            });
          }
        }
      } catch (e) {
        console.error('Error formatting ready date:', e);
      }

      // Та же база, что в карточке заказа: storedTotalCost, затем скидка заказа и бонусы.
      const discountPercent = Number(order.discount_percent ?? order.discountPercent) || 0;
      const blankItems = Array.isArray(items) ? items : [];
      const rawBonusSpent = Math.max(0, Number(order.bonus_spent ?? order.bonusSpent) || 0);
      const beforeBonusTotal = computeOrderAmounts({
        items: blankItems,
        discount_percent: discountPercent,
      }).totalAmount;
      const bonusSpent = Math.round(Math.min(rawBonusSpent, Math.max(0, beforeBonusTotal)) * 100) / 100;
      const calculatedTotalAmount = computeOrderAmounts({
        items: blankItems,
        discount_percent: discountPercent,
        bonus_spent: bonusSpent,
      }).totalAmount;
      const discountedLineTotals = discountedItemAmounts(blankItems, discountPercent);

      // Вычисляем предоплату и долг
      const rawPrepayment = order.prepaymentAmount ?? order.prepayment_amount ?? order.prepaymentamount ?? 0;
      const normalizedPrepayment = typeof rawPrepayment === 'string'
        ? Number(rawPrepayment.replace(',', '.'))
        : Number(rawPrepayment);
      const prepaymentAmount = Number.isFinite(normalizedPrepayment) ? normalizedPrepayment : 0;
      const debt = Math.max(0, calculatedTotalAmount - prepaymentAmount);

      const resolvedExecutedBy = order.executedByName || executedBy || undefined;
      const orderNumber = order.number || buildOrderNumberFromSourceAndId((order as { source?: string | null }).source, order.id);
      const pickupPoint = formatOrderPickupPoint({
        delivery: parseWebsiteOrderDeliveryJson(order.delivery_json),
        fulfillment_department_name: order.fulfillment_department_name,
        fulfillment_department_code: order.fulfillment_department_code,
      });
      const mappedItems = blankItems.map((item, itemIndex) => {
          let params: any = {};
          try {
            if (item.params) {
              params = typeof item.params === 'string' ? JSON.parse(item.params) : (item.params || {});
            }
          } catch (e) {
            // Игнорируем ошибки парсинга params
            params = {};
          }
          
          // Формируем строку параметров; печать/материал — как в товарном чеке (commodityReceiptLabels)
          const paramParts: string[] = [];
          const specs = params.specifications || {};
          const paperCaption = receiptPrintLineName(params);

          if (!paperCaption) {
            const sd = specs.sides;
            const sidesFromSpec =
              typeof sd === 'number' && Number.isFinite(sd) ? sd : Number(sd);
            if (sidesFromSpec === 1 || sidesFromSpec === 2) {
              paramParts.push(`${sidesFromSpec} стор.`);
            } else {
              const sidesItem = Number((item as any).sides) || 0;
              if (sidesItem > 0) paramParts.push(`${sidesItem} стор.`);
            }
          }

          const waste = Number((item as any).waste) || 0;
          if (waste > 0) {
            paramParts.push(`брак: ${waste} листов`);
          }

          const sheetCount =
            Number((item as any).sheets) ||
            Number(params.sheetsNeeded) ||
            Number(params.layout?.sheetsNeeded) ||
            null;
          if (sheetCount != null && sheetCount > 0) {
            paramParts.push(`Листов: ${sheetCount}`);
          }

          const itemsPerSheet =
            Number(params.layout?.itemsPerSheet) || Number(params.piecesPerSheet) || null;
          if (itemsPerSheet != null && itemsPerSheet > 0) {
            paramParts.push(`На листе: ${itemsPerSheet}`);
          }

          const sheetSize = params.layout?.sheetSize || null;
          if (sheetSize) {
            paramParts.push(`Формат листа: ${sheetSize}`);
          }

          const materialFormat = specs.format || params.formatInfo || sheetSize || null;
          if (materialFormat) {
            paramParts.push(`Формат печати: ${materialFormat}`);
          }

          if (!paperCaption) {
            const materialTypeRaw = specs.paperType || specs.materialType || null;
            const materialTypeFromSummary =
              params.parameterSummary && Array.isArray(params.parameterSummary)
                ? params.parameterSummary.find(
                    (p: any) =>
                      (p.label || p.key || '').toLowerCase() === 'материал' ||
                      (p.label || p.key || '').toLowerCase() === 'тип материала'
                  )?.value
                : null;
            const materialType = materialTypeFromSummary || materialTypeRaw;
            if (materialType) {
              paramParts.push(`Тип: ${materialType}`);
            }

            const materialDensity = specs.paperDensity || params.paperDensity || null;
            if (materialDensity) {
              paramParts.push(`Плотность: ${materialDensity} г/м²`);
            }

            if (params.paperName) {
              paramParts.push(`Материал: ${params.paperName}`);
            }
          } else {
            paramParts.push(paperCaption);
          }

          if (params.lamination && params.lamination !== 'none') {
            const laminationText =
              params.lamination === 'matte'
                ? 'мат'
                : params.lamination === 'glossy'
                  ? 'гл'
                  : params.lamination;
            paramParts.push(`Ламинация: ${laminationText}`);
          }

          if (params.parameterSummary && Array.isArray(params.parameterSummary)) {
            const excludedLabels = [
              'материал',
              'тип материала',
              'плотность бумаги',
              'плотность',
              'тип продукта',
              'тираж',
              'стороны печати',
              'срок изготовления',
              'формат',
              'размер',
              'ламинация',
            ];

            params.parameterSummary.forEach((p: any) => {
              const label = (p.label || p.key || '').toLowerCase();
              if (!excludedLabels.some((excluded) => label.includes(excluded))) {
                paramParts.push(`${p.label || p.key || ''}: ${p.value || ''}`);
              }
            });
          }
          
          const qty = Number(item.quantity) || 1;
          const rowTotal = discountedLineTotals[itemIndex] ?? 0;
          const discountedPrice = qty > 0 ? Math.round((rowTotal / qty) * 100) / 100 : 0;
          const displayName = (item.name || params.productName || params.name || item.type || 'Товар').toString().trim();
          return {
            type: displayName || item.type || 'Товар',
            quantity: qty,
            price: discountedPrice,
            rowTotal,
            parameters: paramParts.join(' | ') || ''
          };
        });

      const companyPhone = companyPhones[0] || '+375 33 336 56 78';
      let html: string;

      // Пробуем шаблон из организации (если есть) — иначе fallback на встроенный HTML
      try {
        const org = await this.getOrganizationForReceipt(order.organization_id);
        const templateRow = await db.get<{ html_content: string }>('SELECT html_content FROM order_blank_templates WHERE organization_id = ?', org.id);
        if (templateRow?.html_content) {
          const companyPhoneVal = org.phone || companyPhone;
          const companyAddress = org.legal_address || 'г. Минск, пр-т Дзержинского, 3Б';
          const companySchedule = org.work_schedule || 'пн-пт: 9:00 - 20:00, сб-вс: 10:00-19:00';
          const itemsTable = mappedItems.map((item, index) => `
            <tr>
              <td>${index + 1}</td>
              <td><strong>${this.escapeHtml(item.type)}</strong></td>
              <td style="font-size: 7px; color: #555;">${this.escapeHtml(item.parameters || '')}</td>
              <td style="text-align: center;">${item.quantity}</td>
              <td style="text-align: right;"><strong>${(item.rowTotal != null ? item.rowTotal : item.price * item.quantity).toFixed(2)}</strong></td>
            </tr>
          `).join('') + (bonusSpent > 0 ? `
            <tr>
              <td></td>
              <td><strong>Скидка за бонусы</strong></td>
              <td style="font-size: 7px; color: #555;">Оплата бонусными баллами</td>
              <td style="text-align: center;">1</td>
              <td style="text-align: right;"><strong>−${bonusSpent.toFixed(2)}</strong></td>
            </tr>
          ` : '');
          const logoImgOrder = org.logo_url && (org.logo_url.startsWith('data:') || org.logo_url.startsWith('http'))
            ? `<img src="${org.logo_url.replace(/"/g, '&quot;')}" alt="Logo" style="max-width:150px;max-height:60px;object-fit:contain;" />`
            : '';
          html = templateRow.html_content
            .replace(/\{\{companyName\}\}/g, this.escapeHtml(org.name))
            .replace(/\{\{companyPhone\}\}/g, this.escapeHtml(companyPhoneVal))
            .replace(/\{\{companyAddress\}\}/g, this.escapeHtml(companyAddress))
            .replace(/\{\{companySchedule\}\}/g, this.escapeHtml(companySchedule))
            .replace(/\{\{orderNumber\}\}/g, this.escapeHtml(orderNumber))
            .replace(/\{\{createdDate\}\}/g, this.escapeHtml(createdDate))
            .replace(/\{\{readyDate\}\}/g, this.escapeHtml(readyDateFormatted))
            .replace(/\{\{customerName\}\}/g, this.escapeHtml(order.customerName || ''))
            .replace(/\{\{customerPhone\}\}/g, this.escapeHtml(order.customerPhone || ''))
            .replace(/\{\{pickupPoint\}\}/g, this.escapeHtml(pickupPoint))
            .replace(/\{\{cost\}\}/g, calculatedTotalAmount.toFixed(2))
            .replace(/\{\{bonusSpent\}\}/g, bonusSpent.toFixed(2))
            .replace(/\{\{prepaymentAmount\}\}/g, prepaymentAmount.toFixed(2))
            .replace(/\{\{debt\}\}/g, debt.toFixed(2))
            .replace(/\{\{totalAmount\}\}/g, calculatedTotalAmount.toFixed(2))
            .replace(/\{\{itemsTable\}\}/g, itemsTable)
            .replace(/\{\{executedBy\}\}/g, resolvedExecutedBy ? this.escapeHtml(resolvedExecutedBy) : '')
            .replace(/\{\{logo\}\}/g, logoImgOrder);
        } else {
          // Fallback: встроенный HTML с данными существующей организации
          const companyPhoneVal = org.phone || companyPhone;
          const companyAddress = org.legal_address || 'г. Минск, пр-т Дзержинского, 3Б';
          const companySchedule = org.work_schedule || 'пн-пт: 9:00 - 20:00, сб-вс: 10:00-19:00';
          html = this.generateOrderBlankHTML({
            orderNumber,
            createdDate,
            readyDate: readyDateFormatted,
            customerName: order.customerName || '',
            customerPhone: order.customerPhone || '',
            pickupPoint,
            cost: calculatedTotalAmount,
            bonusSpent,
            prepaymentAmount,
            debt,
            items: mappedItems,
            totalAmount: calculatedTotalAmount,
            companyPhone: companyPhoneVal,
            companyName: org.name,
            companyAddress,
            companySchedule,
            executedBy: resolvedExecutedBy
          });
        }
      } catch (_) {
        // Fallback при ошибке (таблица отсутствует и т.п.): встроенный HTML с дефолтами
        html = this.generateOrderBlankHTML({
          orderNumber,
          createdDate,
          readyDate: readyDateFormatted,
          customerName: order.customerName || '',
          customerPhone: order.customerPhone || '',
          pickupPoint,
          cost: calculatedTotalAmount,
          bonusSpent,
          prepaymentAmount,
          debt,
          items: mappedItems,
          totalAmount: calculatedTotalAmount,
          companyPhone,
          executedBy: resolvedExecutedBy
        });
      }

      // Конвертируем HTML в PDF
      const pdfBuffer = await this.convertHTMLToPDF(html, {
        headerTemplate: '',
        footerTemplate: ''
      });
      
      return pdfBuffer;
    } catch (error: any) {
      console.error('Error generating order blank:', error);
      console.error('Error details:', {
        orderId,
        message: error?.message,
        stack: error?.stack
      });
      throw new Error(`Ошибка генерации PDF бланка: ${error?.message || 'Неизвестная ошибка'}`);
    }
  }

  /**
   * Генерация HTML бланка заказа
   */
  private static generateOrderBlankHTML(data: {
    orderNumber: string;
    createdDate: string;
    readyDate: string;
    customerName: string;
    customerPhone: string;
    pickupPoint?: string;
    cost: number;
    bonusSpent?: number;
    prepaymentAmount: number;
    debt: number;
    items: Array<{
      type: string;
      quantity: number;
      price: number;
      rowTotal?: number;
      parameters: string;
    }>;
    totalAmount: number;
    companyPhone: string;
    companyName?: string;
    companyAddress?: string;
    companySchedule?: string;
    executedBy?: string;
  }): string {
    const { orderNumber, createdDate, readyDate, customerName, customerPhone, pickupPoint = '', cost, bonusSpent = 0, prepaymentAmount, debt, items, totalAmount, companyPhone: companyPhoneValue, companyName: companyNameVal, companyAddress: companyAddressVal, companySchedule: companyScheduleVal, executedBy } = data;
    const companyPhone = companyPhoneValue;
    const companyAddress = companyAddressVal || 'г. Минск, пр-т Дзержинского, 3Б';
    const companySchedule = companyScheduleVal || 'пн-пт: 9:00 - 20:00, сб-вс: 10:00-19:00';
    const logoSvg = `
      <svg class="logo-svg" xmlns="http://www.w3.org/2000/svg" xml:space="preserve" viewBox="0 0 8000 3000" width="150" height="56">
        <defs>
          <style type="text/css">
            <![CDATA[
              .fil0 {fill:black}
              .fnt2 {font-weight:900;font-size:481.04px;font-family:'Arial Black'}
              .fnt0 {font-weight:900;font-size:1272.95px;font-family:'Arial Black'}
              .fnt1 {font-weight:normal;font-size:1293.98px;font-family:'Caviar Dreams'}
            ]]>
          </style>
        </defs>
        <g id="Слой_x0020_1">
          <metadata id="CorelCorpID_0Corel-Layer"/>
          <g id="_1950664136784">
            <g>
              <g transform="matrix(0.852151 0 0 1 -3093.37 73.6627)">
                <text x="4000" y="1500"  class="fil0 fnt0">PRiN</text>
                <text x="7393.68" y="1500"  class="fil0 fnt0">Т</text>
              </g>
              <text x="4105.84" y="1624.65"  class="fil0 fnt1">CORE</text>
            </g>
            <text x="1389.95" y="2339.92"  class="fil0 fnt2">ПЕЧАТНЫЙ ЦЕНТР</text>
          </g>
        </g>
      </svg>
    `;

    const html = `
<!DOCTYPE html>
<html lang="ru">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Бланк заказа ${orderNumber}</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            font-family: 'Arial', sans-serif;
            padding: 10px;
            color: #333;
            line-height: 1.3;
            font-size: 10px;
        }
        .tear-off-section {
            border-bottom: 2px dashed #666;
            padding-bottom: 15px;
            margin-bottom: 15px;
            page-break-after: avoid;
        }
        .tear-off-header {
            display: flex;
            justify-content: space-between;
            margin-bottom: 10px;
            padding-bottom: 10px;
            border-bottom: 1px solid #999;
        }
        .tear-off-logo {
            width: 150px;
            height: 50px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-weight: bold;
            font-size: 14px;
        }
        .logo-svg {
            display: block;
            width: 150px;
            height: auto;
        }
        .tear-off-contact {
            flex: 1;
            padding-left: 15px;
            font-size: 9px;
            line-height: 1.4;
        }
        .tear-off-contact strong {
            display: block;
            margin-bottom: 3px;
            font-size: 10px;
            color: #000;
        }
        .tear-off-summary-right {
            width: 180px;
            padding-left: 15px;
            border-left: 1px solid #999;
            font-size: 9px;
        }
        .tear-off-summary-item {
            margin-bottom: 6px;
            padding-bottom: 5px;
            border-bottom: 1px solid #ddd;
        }
        .tear-off-summary-item:last-child {
            border-bottom: none;
        }
        .tear-off-summary-label {
            color: #555;
            font-size: 8px;
            display: block;
            margin-bottom: 2px;
        }
        .tear-off-summary-value {
            font-weight: bold;
            color: #000;
            font-size: 10px;
            display: block;
        }
        .tear-off-dates {
            display: flex;
            justify-content: space-between;
            margin-bottom: 10px;
            padding: 8px;
            background: #f5f5f5;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 9px;
        }
        .tear-off-date-item {
            flex: 1;
            text-align: center;
        }
        .tear-off-date-label {
            color: #555;
            font-size: 8px;
            margin-bottom: 2px;
        }
        .tear-off-date-value {
            font-weight: bold;
            color: #000;
            font-size: 9px;
        }
        .tear-off-items {
            margin-top: 10px;
        }
        .tear-off-items-title {
            font-weight: bold;
            font-size: 10px;
            margin-bottom: 5px;
            color: #000;
        }
        .tear-off-items-table {
            width: 100%;
            border-collapse: collapse;
            font-size: 8px;
        }
        .tear-off-items-table th {
            background-color: #666;
            color: white;
            padding: 4px 3px;
            text-align: left;
            font-weight: bold;
            font-size: 7px;
        }
        .tear-off-items-table td {
            padding: 3px;
            border-bottom: 1px solid #ddd;
            font-size: 8px;
        }
        .tear-off-items-table tr:nth-child(even) {
            background-color: #f5f5f5;
        }
        .tear-off-notes {
            margin-top: 10px;
            padding: 6px;
            font-size: 7px;
            color: #555;
            line-height: 1.3;
        }
        .tear-off-notes p {
            margin: 2px 0;
        }
        .main-section {
            margin-top: 15px;
        }
        .company-header {
            display: flex;
            justify-content: space-between;
            margin-bottom: 10px;
            padding-bottom: 8px;
            border-bottom: 2px solid #333;
        }
        .company-info-left {
            flex: 1;
        }
        .company-details {
            font-size: 9px;
            color: #555;
            line-height: 1.4;
        }
        .order-summary-right {
            width: 180px;
            padding-left: 15px;
            border-left: 1px solid #999;
            font-size: 9px;
        }
        .order-summary-item {
            margin-bottom: 6px;
            padding-bottom: 5px;
            border-bottom: 1px solid #ddd;
        }
        .order-summary-item:last-child {
            border-bottom: none;
        }
        .order-summary-label {
            color: #555;
            font-size: 8px;
            display: block;
            margin-bottom: 2px;
        }
        .order-summary-value {
            font-weight: bold;
            color: #000;
            font-size: 10px;
            display: block;
        }
        .order-header {
            display: flex;
            justify-content: space-between;
            margin-bottom: 10px;
            padding: 8px;
            background: #f5f5f5;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 10px;
        }
        .order-header-item {
            flex: 1;
            text-align: center;
        }
        .order-header-label {
            font-size: 8px;
            color: #555;
            margin-bottom: 2px;
        }
        .order-header-value {
            font-size: 11px;
            font-weight: bold;
            color: #333;
        }
        .items-table {
            width: 100%;
            border-collapse: collapse;
            margin-bottom: 10px;
            font-size: 9px;
        }
        .items-table th {
            background-color: #666;
            color: white;
            padding: 5px 3px;
            text-align: left;
            font-weight: bold;
            font-size: 8px;
        }
        .items-table td {
            padding: 4px 3px;
            border-bottom: 1px solid #ddd;
            font-size: 9px;
        }
        .items-table tr:nth-child(even) {
            background-color: #f5f5f5;
        }
        .item-params {
            font-size: 8px;
            color: #555;
            font-style: italic;
        }
        .summary-section {
            display: flex;
            justify-content: flex-end;
            gap: 20px;
            margin-bottom: 10px;
            padding: 8px;
            background: #f5f5f5;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 10px;
        }
        .summary-item {
            text-align: right;
        }
        .summary-label {
            font-size: 9px;
            color: #555;
            margin-bottom: 2px;
        }
        .summary-value {
            font-size: 12px;
            font-weight: bold;
            color: #000;
        }
        .notes {
            margin-top: 10px;
            padding: 6px;
            font-size: 7px;
            color: #555;
            line-height: 1.3;
        }
        .notes p {
            margin: 2px 0;
        }
        .executed-by {
            margin-top: 8px;
            text-align: right;
            font-size: 8px;
            color: #555;
            padding-top: 6px;
            border-top: 1px solid #999;
        }
    </style>
</head>
<body>
    <!-- Отрывной талон сверху -->
    <div class="tear-off-section">
        <div class="tear-off-header">
            <div style="display: flex; flex: 1;">
                <div class="tear-off-logo">${logoSvg}</div>
                <div class="tear-off-contact">
                    <strong>Контактная информация:</strong>
                    ${companyNameVal ? `Организация: ${this.escapeHtml(companyNameVal)}<br>` : ''}
                    Телефон: ${companyPhone}<br>
                    Адрес: ${this.escapeHtml(companyAddress)}<br>
                    График работы: ${this.escapeHtml(companySchedule)}
                </div>
            </div>
            <div class="tear-off-summary-right">
                <div class="tear-off-summary-item">
                    <span class="tear-off-summary-label">Заказ №:</span>
                    <span class="tear-off-summary-value">${orderNumber}</span>
                </div>
                ${bonusSpent > 0 ? `
                <div class="tear-off-summary-item">
                    <span class="tear-off-summary-label">Скидка за бонусы:</span>
                    <span class="tear-off-summary-value">−${bonusSpent.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                ` : ''}
                <div class="tear-off-summary-item">
                    <span class="tear-off-summary-label">Стоимость:</span>
                    <span class="tear-off-summary-value">${cost.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                <div class="tear-off-summary-item">
                    <span class="tear-off-summary-label">Предоплата:</span>
                    <span class="tear-off-summary-value">${prepaymentAmount.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                <div class="tear-off-summary-item">
                    <span class="tear-off-summary-label">Долг:</span>
                    <span class="tear-off-summary-value">${debt.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                ${executedBy ? `
                <div class="tear-off-summary-item">
                    <span class="tear-off-summary-label">Выполнил:</span>
                    <span class="tear-off-summary-value">${this.escapeHtml(executedBy)}</span>
                </div>
                ` : ''}
            </div>
        </div>
        
        <div class="tear-off-dates">
            <div class="tear-off-date-item">
                <div class="tear-off-date-label">Заказ поступил:</div>
                <div class="tear-off-date-value">${createdDate}</div>
            </div>
            <div class="tear-off-date-item">
                <div class="tear-off-date-label">Готовность:</div>
                <div class="tear-off-date-value">${readyDate}</div>
            </div>
            ${pickupPoint ? `
            <div class="tear-off-date-item">
                <div class="tear-off-date-label">Точка выдачи:</div>
                <div class="tear-off-date-value">${this.escapeHtml(pickupPoint)}</div>
            </div>
            ` : ''}
            ${customerName ? `
            <div class="tear-off-date-item">
                <div class="tear-off-date-label">Клиент:</div>
                <div class="tear-off-date-value">${this.escapeHtml(customerName)}</div>
            </div>
            ` : ''}
            ${customerPhone ? `
            <div class="tear-off-date-item">
                <div class="tear-off-date-label">Телефон:</div>
                <div class="tear-off-date-value">${this.escapeHtml(customerPhone)}</div>
            </div>
            ` : ''}
        </div>
        
        <div class="tear-off-items">
            <div class="tear-off-items-title">Позиции заказа:</div>
            <table class="tear-off-items-table">
                <thead>
                    <tr>
                        <th style="width: 5%;">№</th>
                        <th style="width: 35%;">Наименование</th>
                        <th style="width: 40%;">Параметры</th>
                        <th style="width: 8%; text-align: center;">Кол-во</th>
                        <th style="width: 12%; text-align: right;">Сумма</th>
                    </tr>
                </thead>
                <tbody>
                    ${items.map((item, index) => `
                        <tr>
                            <td>${index + 1}</td>
                            <td><strong>${this.escapeHtml(item.type)}</strong></td>
                            <td style="font-size: 7px; color: #555;">${this.escapeHtml(item.parameters || '')}</td>
                            <td style="text-align: center;">${item.quantity}</td>
                            <td style="text-align: right;"><strong>${(item.rowTotal != null ? item.rowTotal : item.price * item.quantity).toFixed(2)}</strong></td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        </div>
        
        <div class="tear-off-notes">
            <p>• Выдача заказов производится только при наличии чека и данного отрывного талона</p>
            <p>• Исполнитель гарантирует хранение выполненных заказов в течение 1 месяца. Заказ утилизируется по истечении указанного срока.</p>
        </div>
    </div>

    <!-- Основной бланк -->
    <div class="main-section">
        <div class="company-header">
            <div class="company-info-left">
                <div class="company-name">${logoSvg}</div>
            </div>
            <div class="order-summary-right">
                <div class="order-summary-item">
                    <span class="order-summary-label">Заказ №:</span>
                    <span class="order-summary-value">${orderNumber}</span>
                </div>
                ${bonusSpent > 0 ? `
                <div class="order-summary-item">
                    <span class="order-summary-label">Скидка за бонусы:</span>
                    <span class="order-summary-value">−${bonusSpent.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                ` : ''}
                <div class="order-summary-item">
                    <span class="order-summary-label">Стоимость:</span>
                    <span class="order-summary-value">${cost.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                <div class="order-summary-item">
                    <span class="order-summary-label">Предоплата:</span>
                    <span class="order-summary-value">${prepaymentAmount.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                <div class="order-summary-item">
                    <span class="order-summary-label">Долг:</span>
                    <span class="order-summary-value">${debt.toFixed(2)} ${bynSymbolHtmlForPrint()}</span>
                </div>
                ${executedBy ? `
                <div class="order-summary-item">
                    <span class="order-summary-label">Выполнил:</span>
                    <span class="order-summary-value">${this.escapeHtml(executedBy)}</span>
                </div>
                ` : ''}
            </div>
        </div>

            <div class="order-header">
                <div class="order-header-item">
                    <div class="order-header-label">Заказ принят:</div>
                    <div class="order-header-value">${createdDate}</div>
                </div>
                <div class="order-header-item">
                    <div class="order-header-label">Готово к:</div>
                    <div class="order-header-value">${readyDate}</div>
                </div>
                ${pickupPoint ? `
                <div class="order-header-item">
                    <div class="order-header-label">Точка выдачи:</div>
                    <div class="order-header-value">${this.escapeHtml(pickupPoint)}</div>
                </div>
                ` : ''}
                <div class="order-header-item">
                    <div class="order-header-label">Заказ №:</div>
                    <div class="order-header-value">${orderNumber}</div>
                </div>
                ${bonusSpent > 0 ? `
                <div class="order-header-item">
                    <div class="order-header-label">Скидка за бонусы:</div>
                    <div class="order-header-value">−${bonusSpent.toFixed(2)}</div>
                </div>
                ` : ''}
                <div class="order-header-item">
                    <div class="order-header-label">Стоимость:</div>
                    <div class="order-header-value">${cost.toFixed(2)}</div>
                </div>
                <div class="order-header-item">
                    <div class="order-header-label">Предоплата:</div>
                    <div class="order-header-value">${prepaymentAmount.toFixed(2)}</div>
                </div>
                <div class="order-header-item">
                    <div class="order-header-label">Долг:</div>
                    <div class="order-header-value">${debt.toFixed(2)}</div>
                </div>
            </div>

            <table class="items-table">
                <thead>
                    <tr>
                        <th style="width: 3%;">№</th>
                        <th style="width: 25%;">Наименование</th>
                        <th style="width: 50%;">Параметры</th>
                        <th style="width: 5%; text-align: center;">Кол-во</th>
                        <th style="width: 8%; text-align: right;">Цена</th>
                        <th style="width: 9%; text-align: right;">Сумма</th>
                    </tr>
                </thead>
                <tbody>
                    ${items.map((item, index) => `
                        <tr>
                            <td>${index + 1}</td>
                            <td><strong>${this.escapeHtml(item.type)}</strong></td>
                            <td class="item-params">${this.escapeHtml(item.parameters || '')}</td>
                            <td style="text-align: center;">${item.quantity}</td>
                            <td style="text-align: right;">${item.price.toFixed(2)}</td>
                            <td style="text-align: right;"><strong>${(item.rowTotal != null ? item.rowTotal : item.price * item.quantity).toFixed(2)}</strong></td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>

            <div class="summary-section">
                ${bonusSpent > 0 ? `
                <div class="summary-item">
                    <div class="summary-label">Скидка за бонусы:</div>
                    <div class="summary-value">−${bonusSpent.toFixed(2)} ${bynSymbolHtmlForPrint()}</div>
                </div>
                ` : ''}
                <div class="summary-item">
                    <div class="summary-label">ИТОГО:</div>
                    <div class="summary-value">${totalAmount.toFixed(2)} ${bynSymbolHtmlForPrint()}</div>
                </div>
            </div>

            ${executedBy ? `
            <div class="executed-by">
                Выполнил: <strong>${this.escapeHtml(executedBy)}</strong>
            </div>
            ` : ''}
        </div>
    </div>
</body>
</html>`;

    return html;
  }

  /** Реквизиты организации для товарного чека: из БД (organizations) или env fallback */
  private static async getOrganizationForReceipt(organizationId?: number | null): Promise<{ id: number; name: string; unp: string; legal_address?: string; phone?: string; email?: string; bank_details?: string; work_schedule?: string; logo_url?: string; vat_rate?: number | null }> {
    try {
      const db = await getDb();
      let org: any = null;
      const vatCol = (await hasColumn('organizations', 'vat_rate').catch(() => false)) ? ', vat_rate' : '';
      const sel = `SELECT id, name, unp, legal_address, phone, email, bank_details, logo_url${vatCol} FROM organizations`;
      if (organizationId && Number.isFinite(organizationId)) {
        org = await db.get(`${sel} WHERE id = ?`, organizationId);
      }
      if (!org) {
        org = await db.get(`${sel} WHERE is_default = 1 LIMIT 1`);
      }
      if (!org) {
        org = await db.get(`${sel} ORDER BY id LIMIT 1`);
      }
      if (org) {
        let work_schedule: string | undefined;
        try {
          const ws = await db.get<{ work_schedule?: string }>('SELECT work_schedule FROM organizations WHERE id = ?', org.id);
          work_schedule = ws?.work_schedule ?? undefined;
        } catch { work_schedule = undefined; }
        return { id: org.id, name: org.name || '', unp: org.unp || '', legal_address: org.legal_address, phone: org.phone, email: org.email, bank_details: org.bank_details, work_schedule, logo_url: org.logo_url, vat_rate: normalizeVatRate(org.vat_rate) };
      }
    } catch (_) { /* таблица organizations может отсутствовать до миграции */ }
    return {
      id: 0,
      name: process.env.COMPANY_NAME || 'ООО "Светлан Эстетикс"',
      unp: process.env.COMPANY_UNP || '193679900'
    };
  }

  /** Fallback для обратной совместимости (синхронный) */
  private static getCompanyForReceipt(): { name: string; unp: string } {
    return {
      name: process.env.COMPANY_NAME || 'ООО "Светлан Эстетикс"',
      unp: process.env.COMPANY_UNP || '193679900'
    };
  }

  /** Сумма прописью для товарного чека: "(X) белорусских рублей Y копеек". */
  private static amountInWordsBel(num: number): string {
    return formatAmountInWordsBel(num);
  }

  /**
   * Фраза о расходуемой бумаге для чека: как в карточке заказа —
   * «Печать односторонняя — Мелованная полуматовая, 200 г/м²» (номинатив из каталога / сводки).
   */
  private static getOrderItemPaperPhrase(it: any): string {
    try {
      const params =
        typeof it.params === 'string' ? JSON.parse(it.params || '{}') : (it.params || {});
      return formatReceiptPaperCaptionFromItemParams(params);
    } catch (_) {
      return '';
    }
  }

  /**
   * Разворачивает позицию в отдельные строки для чека только из данных заказа:
   * 1) печать — имя шага productionPlan (технология, материал, плотность), иначе бумага;
   * 2) операции из params.services (резка, ламинация и т.д.).
   * Сумма услуги «Печать» переносится на строку печати, вторая строка «Печать» не создаётся.
   */
  private static getOrderItemProductionRows(it: any): Array<{ name: string; quantity: number; unit: string; totalCost?: number }> {
    return buildCommodityReceiptItemRows(it);
  }

  /**
   * Распределяет сумму позиции (itemSum) по строкам: у строк с totalCost — доля по пропорции, остаток — первой строке без totalCost (печать).
   */
  private static distributeItemSumToRows(
    itemSum: number,
    lines: Array<{ name: string; quantity: number; unit: string; totalCost?: number }>
  ): number[] {
    const out: number[] = [];
    const withCost = lines.map((l) => (typeof l.totalCost === 'number' && l.totalCost >= 0 ? l.totalCost : 0));
    const totalCostSum = withCost.reduce((a, b) => a + b, 0);
    if (totalCostSum <= 0) {
      out.push(itemSum);
      for (let i = 1; i < lines.length; i++) out.push(0);
      return out;
    }
    const scale = Math.min(1, itemSum / totalCostSum);
    let remainder = itemSum;
    for (let i = 0; i < lines.length; i++) {
      const cost = withCost[i];
      let rowSum = 0;
      if (cost > 0) {
        rowSum = Math.round(cost * scale * 100) / 100;
        remainder -= rowSum;
      }
      out.push(rowSum);
    }
    const firstNoCostIdx = lines.findIndex((l) => typeof l.totalCost !== 'number' || l.totalCost < 0);
    if (firstNoCostIdx >= 0 && Math.abs(remainder) > 0.001) {
      out[firstNoCostIdx] = Math.round((out[firstNoCostIdx] + remainder) * 100) / 100;
    }
    const diff = itemSum - out.reduce((a, b) => a + b, 0);
    if (Math.abs(diff) > 0.001 && out.length > 0) out[0] = Math.round((out[0] + diff) * 100) / 100;
    return out;
  }

  /**
   * Строит строки для акта/счёта из позиций заказов (та же логика, что в товарном чеке).
   * Используется бэкендом при генерации акта/счёта по orderIds — фронт ничего не считает.
   */
  static buildDocumentRowsFromItems(
    items: Array<{ orderId: number; price: number; quantity: number; params: any; name?: string; type?: string }>,
    getDiscountPercent: (orderId: number) => number,
    vatRate: number | null = null,
  ): {
    orderItems: Array<{
      number: number;
      name: string;
      unit: string;
      quantity: number;
      price: number;
      amount: number;
      vatRate: string;
      vatAmount: number;
      totalWithVat: number;
    }>;
    totalAmount: number;
    totalQuantity: number;
  } {
    const orderItems: Array<{
      number: number;
      name: string;
      unit: string;
      quantity: number;
      price: number;
      amount: number;
      vatRate: string;
      vatAmount: number;
      totalWithVat: number;
    }> = [];
    let rowNum = 0;
    let totalAmount = 0;
    let totalQuantity = 0;
    for (const it of items) {
      const discountPct = getDiscountPercent(it.orderId);
      const qty = Math.max(1, Number(it.quantity) || 1);
      const lineSubtotal = computeItemLineTotal({
        price: it.price,
        quantity: qty,
        params: it.params,
      });
      const itemAmount = Math.round(lineSubtotal * (1 - discountPct / 100) * 100) / 100;
      const lines = this.getOrderItemProductionRows(it);
      const rowAmounts = this.distributeItemSumToRows(itemAmount, lines);
      lines.forEach((line, idx) => {
        const amount = rowAmounts[idx] ?? 0;
        for (const slice of pricedSlices(amount, line.quantity)) {
          rowNum++;
          orderItems.push({
            number: rowNum,
            name: slice.adjustment ? 'Округление' : line.name,
            unit: slice.adjustment ? 'шт.' : line.unit,
            quantity: slice.quantity,
            price: slice.price,
            amount: slice.amount,
            vatRate: 'Без НДС',
            vatAmount: 0,
            totalWithVat: slice.amount,
          });
          totalAmount += slice.amount;
          totalQuantity += slice.quantity;
        }
      });
    }
    totalAmount = Math.round(totalAmount * 100) / 100;
    const withVat = applyVatToAmounts(orderItems, vatRate);
    return { orderItems: withVat, totalAmount, totalQuantity };
  }

  /**
   * Подробное наименование позиции: тираж, листы печати, резки, операции (ламинация, скругление и т.д.) + при наличии — фраза о бумаге.
   * Пример: "96 Визитки: 4 листа печати, 13 резок, Ламинация: 96 шт., Скругление углов: 96 шт. Печать на мелованной бумаге 300 г/м² двухсторонняя."
   */
  private static getOrderItemProductionDescription(it: any, productName: string): string | null {
    try {
      const params = typeof it.params === 'string' ? JSON.parse(it.params || '{}') : (it.params || {});
      const specs = params.specifications || {};
      const layout = params.layout || specs.layout || {};
      const sheetsNeeded = Number(params.sheetsNeeded ?? specs.sheetsNeeded ?? layout.sheetsNeeded) || 0;
      const cutsPerSheet = Number(layout.cutsPerSheet) || 0;
      const hasSheets = sheetsNeeded > 0;
      const hasCuts = cutsPerSheet > 0;
      const qty = Number(it.quantity) || 1;
      const parts: string[] = [];
      // 1) Печать — листы
      if (hasSheets) {
        const sheetWord = sheetsNeeded === 1 ? 'лист' : sheetsNeeded < 5 ? 'листа' : 'листов';
        parts.push(`${sheetsNeeded} ${sheetWord} печати`);
      }
      // 2) Послепечатные операции (только с осмысленным названием)
      const rawServices = params.services;
      if (Array.isArray(rawServices) && rawServices.length > 0) {
        for (const s of rawServices) {
          const name = String(s.operationName || s.service || s.name || '').trim();
          if (!name || name.toLowerCase() === 'операция') continue;
          const serviceQty = Number(s.quantity);
          if (!Number.isFinite(serviceQty) || serviceQty <= 0) continue;
          const pu = String(s.priceUnit || s.unit || '').toLowerCase();
          const unit = pu.includes('sheet') || pu.includes('лист') ? 'лист.' : 'шт.';
          parts.push(`${name} ${serviceQty} ${unit}`);
        }
      }
      // 3) Резка
      if (hasCuts) {
        const cutWord = cutsPerSheet === 1 ? 'рез' : cutsPerSheet < 5 ? 'реза' : 'резок';
        parts.push(`${cutsPerSheet} ${cutWord}`);
      }
      if (parts.length === 0) return null;
      let main = `${qty} ${productName}: ${parts.join(', ')}`;
      const paperPhrase = this.getOrderItemPaperPhrase(it);
      if (paperPhrase) main += `. ${paperPhrase}`;
      return main;
    } catch (_) {
      return null;
    }
  }

  /**
   * Краткое название позиции для товарного чека: при наличии раскладки — подробно (тираж, листы, резки), иначе название продукта + стороны + материал.
   */
  private static getCommodityReceiptItemName(it: any): string {
    let productName = (it.type || 'Товар').trim();
    let sidesStr = '';
    let materialDensityStr = '';
    try {
      const params = typeof it.params === 'string' ? JSON.parse(it.params || '{}') : (it.params || {});
      if (params.productName) productName = String(params.productName).trim();

      const productionDesc = this.getOrderItemProductionDescription(it, productName);
      if (productionDesc) return productionDesc;

      const specs = params.specifications || {};
      const ps: Array<{ label?: string; key?: string; value?: string }> = Array.isArray(params.parameterSummary) ? params.parameterSummary : [];

      const paperPhrase = this.getOrderItemPaperPhrase(it);
      if (paperPhrase) return `${productName}. ${paperPhrase}`;

      const sides = specs.sides ?? (typeof specs.sides === 'number' ? specs.sides : undefined);
      if (sides === 1) sidesStr = '1-стор.';
      else if (sides === 2) sidesStr = '2-стор.';
      if (!sidesStr && ps.length) {
        const sidesEntry = ps.find((x: any) => /сторон|печать|sides/i.test(String(x.label || x.key || '')));
        if (sidesEntry?.value) sidesStr = String(sidesEntry.value).toLowerCase().includes('двух') || String(sidesEntry.value).includes('2') ? '2-стор.' : '1-стор.';
      }

      const paperTypeEntry = ps.find((x: any) => {
        const label = String(x.label || x.key || '').toLowerCase();
        if (/тип\s*печати|print_technology|printtechnology/.test(label)) return false;
        return /тип\s*бумаги|papertype|бумага|тип\s*материала|^материал$/i.test(label);
      });
      const densityEntry = ps.find((x: any) => /плотность|density|г\/м/i.test(String(x.label || x.key || '')));
      let paperTypeVal = paperTypeEntry?.value ? String(paperTypeEntry.value).trim() : '';
      let densityVal = densityEntry?.value ? String(densityEntry.value).trim() : '';
      if (!paperTypeVal && !densityVal) {
        const pt = (specs.materialType ? String(specs.materialType) : '') || (specs.paperType ? String(specs.paperType) : '');
        const den = specs.paperDensity ? String(specs.paperDensity) : '';
        if (pt) materialDensityStr = pt.toLowerCase();
        if (den) materialDensityStr += (materialDensityStr ? ' ' : '') + den.replace(/\s*г\/м².*/i, '').trim() + ' г';
      } else {
        if (densityVal) {
          densityVal = densityVal.replace(/\s*г\/м².*/i, '').trim();
          if (densityVal && !/\d/.test(densityVal)) densityVal = '';
          else if (densityVal && !/г\s*$/i.test(densityVal)) densityVal = densityVal + ' г';
        }
        materialDensityStr = [paperTypeVal ? paperTypeVal.toLowerCase() : '', densityVal].filter(Boolean).join(' ');
      }
    } catch (_) { /* ignore */ }

    const extra = [sidesStr, materialDensityStr].filter(Boolean);
    if (extra.length) return `${productName}. ${extra.join(', ')}`;
    return productName;
  }

  /**
   * Генерация PDF товарного чека по заказу (заполненный).
   * Использует шаблон из receipt_templates для организации заказа (или организации по умолчанию).
   */
  static async generateCommodityReceipt(
    orderId: number,
    executedBy?: string
  ): Promise<{ buffer: Buffer; filename: string }> {
    try {
      console.log(`Generating commodity receipt for order ${orderId}...`);
      const db = await getDb();

      const order: any = await db.get(`
        SELECT orders.*, users.name as executedByName
        FROM orders
        LEFT JOIN users ON users.id = orders.userId
        WHERE orders.id = ?
      `, [orderId]);
      if (!order) throw new Error(`Заказ с ID ${orderId} не найден`);

      const items = await db.all(`
        SELECT id, type, quantity, price, params
        FROM items
        WHERE orderId = ?
        ORDER BY id
      `, [orderId]) as any[];

      const createdRaw = order.created_at ?? order.createdAt;
      let orderDate = '';
      if (createdRaw) {
        const d = new Date(createdRaw);
        if (!isNaN(d.getTime())) {
          const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
          orderDate = `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} г.`;
        }
      }
      if (!orderDate) {
        const d = new Date();
        const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
        orderDate = `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} г.`;
      }

      const orderNumber = String(order.number || orderId);
      const discountPercent = Number(order.discount_percent ?? order.discountPercent) || 0;
      const receiptLineTotals = discountedItemAmounts(items || [], discountPercent);
      const rows: Array<{ num: number; name: string; quantity: number; unit: string; price: number; sum: number }> = [];
      let rowNum = 0;
      for (let itemIndex = 0; itemIndex < (items || []).length; itemIndex++) {
        const it = items[itemIndex];
        const itemSum = receiptLineTotals[itemIndex] ?? 0;
        const lines = this.getOrderItemProductionRows(it);
        const rowSums = this.distributeItemSumToRows(itemSum, lines);
        lines.forEach((line, idx) => {
          const sum = rowSums[idx] ?? 0;
          for (const slice of pricedSlices(sum, line.quantity)) {
            rowNum++;
            rows.push({
              num: rowNum,
              name: slice.adjustment ? 'Округление' : line.name,
              quantity: slice.quantity,
              unit: slice.adjustment ? 'шт.' : line.unit,
              price: slice.price,
              sum: slice.amount,
            });
          }
        });
      }
      const rawTotal = Math.round(rows.reduce((s: number, r: any) => s + r.sum, 0) * 100) / 100;
      const bonusSpent = Math.max(0, Number(order.bonus_spent ?? order.bonusSpent) || 0);
      const appliedBonus = Math.round(Math.min(bonusSpent, Math.max(0, rawTotal)) * 100) / 100;
      const totalAmount = Math.round(Math.max(0, rawTotal - appliedBonus) * 100) / 100;
      const amountInWords = this.amountInWordsBel(totalAmount);
      const manager = order.executedByName || executedBy || '';

      const org = await this.getOrganizationForReceipt(order.organization_id);
      const vatRate = normalizeVatRate(org.vat_rate);
      const fmt = (n: number) => n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const fmtPrice = (n: number) => {
        const exactKopecks = Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
        return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: exactKopecks ? 2 : 4 });
      };
      const itemsTable = rows.map((r) => `
        <tr>
          <td>${r.num}</td>
          <td>${this.escapeHtml(r.name)}</td>
          <td>${r.quantity} ${r.unit || 'шт.'}</td>
          <td>${fmtPrice(r.price)}</td>
          <td>${fmt(r.sum)}</td>
        </tr>
      `).join('') + (appliedBonus > 0 ? `
        <tr>
          <td></td>
          <td>Скидка за бонусы</td>
          <td>1 шт.</td>
          <td>−${fmt(appliedBonus)}</td>
          <td>−${fmt(appliedBonus)}</td>
        </tr>
      ` : '');
      const bonusNote = appliedBonus > 0 ? ` Скидка за бонусы: −${fmt(appliedBonus)} бел. руб.` : '';
      const vatNote = vatRate
        ? ` В том числе НДС ${vatRate}%: ${fmt(Math.round(totalAmount * vatRate / (100 + vatRate) * 100) / 100)}.`
        : '';
      const summaryLine = `Всего наименований ${rows.length}, на сумму ${fmt(totalAmount)} бел. руб. ${amountInWords}${bonusNote}${vatNote}`;
      const managerLine = manager ? `Менеджер: ${this.escapeHtml(manager)}` : 'Менеджер: ________________';
      const templateRow = await db.get<{ html_content: string }>('SELECT html_content FROM receipt_templates WHERE organization_id = ?', org.id);
      const sourceHash = documentSourceHash({
        kind: 'receipt',
        orderId,
        orderNumber,
        orderDate,
        discountPercent,
        bonusSpent: appliedBonus,
        rows,
        totalAmount,
        sellerName: org.name,
        sellerUnp: org.unp,
        vatRate,
        manager,
      });
      const issued = await issueOrReuse({
        kind: 'receipt',
        orderIds: [Number(orderId)],
        customerId: Number(order.customer_id ?? order.customerId) || null,
        organizationId: org.id || null,
        sourceHash,
        totalAmount,
        mimeType: 'application/pdf',
        filenameFor: (number) => `Товарный-чек-${number}.pdf`,
        render: async ({ number }) => {
          let html: string;
          if (templateRow?.html_content) {
            const logoImg = org.logo_url && (org.logo_url.startsWith('data:') || org.logo_url.startsWith('http'))
              ? `<img src="${org.logo_url.replace(/"/g, '&quot;')}" alt="Logo" style="max-width:150px;max-height:60px;object-fit:contain;" />`
              : '';
            html = templateRow.html_content
              .replace(/\{\{companyName\}\}/g, this.escapeHtml(org.name))
              .replace(/\{\{(?:unp|sellerUnp|UNP|taxId)\}\}/g, this.escapeHtml(org.unp))
              .replace(/\{\{legalAddress\}\}/g, this.escapeHtml(org.legal_address || ''))
              .replace(/\{\{phone\}\}/g, this.escapeHtml(org.phone || ''))
              .replace(/\{\{receiptNumber\}\}/g, this.escapeHtml(number))
              .replace(/\{\{orderNumber\}\}/g, this.escapeHtml(orderNumber))
              .replace(/\{\{orderDate\}\}/g, this.escapeHtml(orderDate))
              .replace(/\{\{itemsTable\}\}/g, itemsTable)
              .replace(/\{\{totalStr\}\}/g, fmt(totalAmount))
              .replace(/\{\{summaryLine\}\}/g, summaryLine)
              .replace(/\{\{manager\}\}/g, managerLine)
              .replace(/\{\{logo\}\}/g, logoImg);
          } else {
            html = this.generateCommodityReceiptHTML({
              receiptNumber: number,
              orderNumber,
              orderDate,
              companyName: org.name,
              unp: org.unp,
              rows,
              bonusSpent: appliedBonus,
              totalAmount,
              amountInWords,
              manager,
              isBlank: false,
            });
          }
          return this.convertHTMLToPDF(html, { headerTemplate: '', footerTemplate: '' });
        },
      });
      return { buffer: issued.buffer, filename: issued.filename };
    } catch (error: any) {
      console.error('Error generating commodity receipt:', error);
      throw new Error(`Ошибка генерации товарного чека: ${error?.message || 'Неизвестная ошибка'}`);
    }
  }

  /**
   * Генерация PDF бланка товарного чека (пустая форма).
   * organizationId — опционально, иначе организация по умолчанию.
   */
  static async generateCommodityReceiptBlank(organizationId?: number | null): Promise<Buffer> {
    try {
      console.log(`Generating commodity receipt blank...`);
      const org = await this.getOrganizationForReceipt(organizationId);
      const db = await getDb();
      const templateRow = await db.get<{ html_content: string }>('SELECT html_content FROM receipt_templates WHERE organization_id = ?', org.id);
      let html: string;
      if (templateRow?.html_content) {
        const emptyRows = `
        <tr><td>1</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>2</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>3</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>4</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>5</td><td></td><td></td><td></td><td></td></tr>
      `;
        const summaryLine = 'Всего наименований ______, на сумму ________________ бел. руб. _________________________________________';
        const logoImgBlank = org.logo_url && (org.logo_url.startsWith('data:') || org.logo_url.startsWith('http'))
          ? `<img src="${org.logo_url.replace(/"/g, '&quot;')}" alt="Logo" style="max-width:150px;max-height:60px;object-fit:contain;" />`
          : '';
        html = templateRow.html_content
          .replace(/\{\{companyName\}\}/g, this.escapeHtml(org.name))
          .replace(/\{\{(?:unp|sellerUnp|UNP|taxId)\}\}/g, this.escapeHtml(org.unp))
          .replace(/\{\{legalAddress\}\}/g, this.escapeHtml(org.legal_address || ''))
          .replace(/\{\{phone\}\}/g, this.escapeHtml(org.phone || ''))
          .replace(/\{\{receiptNumber\}\}/g, '______')
          .replace(/\{\{orderNumber\}\}/g, '______')
          .replace(/\{\{orderDate\}\}/g, '________________')
          .replace(/\{\{itemsTable\}\}/g, emptyRows)
          .replace(/\{\{totalStr\}\}/g, '')
          .replace(/\{\{summaryLine\}\}/g, summaryLine)
          .replace(/\{\{manager\}\}/g, 'Менеджер: ________________')
          .replace(/\{\{logo\}\}/g, logoImgBlank);
      } else {
        html = this.generateCommodityReceiptHTML({
          receiptNumber: '______',
          orderNumber: '______',
          orderDate: '________________',
          companyName: org.name,
          unp: org.unp,
          rows: [],
          totalAmount: 0,
          amountInWords: '',
          manager: '',
          isBlank: true
        });
      }
      const pdfBuffer = await this.convertHTMLToPDF(html, { headerTemplate: '', footerTemplate: '' });
      return pdfBuffer;
    } catch (error: any) {
      console.error('Error generating commodity receipt blank:', error);
      throw new Error(`Ошибка генерации бланка товарного чека: ${error?.message || 'Неизвестная ошибка'}`);
    }
  }

  private static generateCommodityReceiptHTML(data: {
    receiptNumber: string;
    orderNumber: string;
    orderDate: string;
    companyName: string;
    unp: string;
    rows: Array<{ num: number; name: string; quantity: number; unit?: string; price: number; sum: number }>;
    bonusSpent?: number;
    totalAmount: number;
    amountInWords: string;
    manager: string;
    isBlank: boolean;
  }): string {
    const fmt = (n: number) => n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fmtPrice = (n: number) => {
      const exactKopecks = Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
      return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: exactKopecks ? 2 : 4 });
    };
    const { receiptNumber, orderNumber, orderDate, companyName, unp, rows, bonusSpent = 0, totalAmount, amountInWords, manager, isBlank } = data;
    const effectiveBonus = !isBlank && bonusSpent > 0 ? bonusSpent : 0;

    const tableRows = isBlank
      ? `
        <tr><td>1</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>2</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>3</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>4</td><td></td><td></td><td></td><td></td></tr>
        <tr><td>5</td><td></td><td></td><td></td><td></td></tr>
      `
      : rows.map((r) => `
        <tr>
          <td>${r.num}</td>
          <td>${this.escapeHtml(r.name)}</td>
          <td>${r.quantity} ${this.escapeHtml(r.unit || 'шт.')}</td>
          <td>${fmtPrice(r.price)}</td>
          <td>${fmt(r.sum)}</td>
        </tr>
      `).join('') + (effectiveBonus > 0 ? `
        <tr>
          <td></td>
          <td>Скидка за бонусы</td>
          <td>1 шт.</td>
          <td>−${fmt(effectiveBonus)}</td>
          <td>−${fmt(effectiveBonus)}</td>
        </tr>
      ` : '');

    const totalStr = isBlank ? '' : fmt(totalAmount);
    const itemsCount = rows.length;
    const bonusNote = effectiveBonus > 0 ? ` Скидка за бонусы: −${fmt(effectiveBonus)} бел. руб.` : '';
    const summaryLine = isBlank
      ? 'Всего наименований ______, на сумму ________________ бел. руб. _________________________________________'
      : `Всего наименований ${itemsCount}, на сумму ${fmt(totalAmount)} бел. руб. ${amountInWords}${bonusNote}`;

    const html = `
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Товарный чек ${isBlank ? '(бланк)' : receiptNumber}</title>
  <style>
    body { font-family: Arial, sans-serif; font-size: 11px; color: #333; margin: 16px; line-height: 1.35; }
    .header { margin-bottom: 10px; }
    .title { font-size: 13px; font-weight: bold; margin-bottom: 6px; }
    .org { margin-bottom: 2px; }
    .unp { margin-bottom: 8px; color: #555; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0; }
    th, td { border: 1px solid #333; padding: 4px 6px; text-align: left; }
    th { background: #eee; font-weight: bold; }
    td:nth-child(1) { width: 28px; text-align: center; }
    td:nth-child(3) { width: 80px; text-align: right; }
    td:nth-child(4), td:nth-child(5) { text-align: right; width: 70px; }
    .total { font-weight: bold; margin: 6px 0; }
    .summary { margin: 8px 0; }
    .manager { margin-top: 12px; }
    .sign { margin-top: 24px; font-size: 10px; color: #666; }
  </style>
</head>
<body>
  <div class="header">
    <div class="title">Товарный чек № ${receiptNumber} к заказу № ${orderNumber} от ${orderDate}</div>
    <div class="org">Организация ${this.escapeHtml(companyName)}</div>
    <div class="unp">УНП ${unp}</div>
  </div>
  <table>
    <thead>
      <tr>
        <th>№</th>
        <th>Товар</th>
        <th>Количество</th>
        <th>Цена</th>
        <th>Сумма</th>
      </tr>
    </thead>
    <tbody>${tableRows}</tbody>
  </table>
  ${effectiveBonus > 0 ? `<div class="total">Скидка за бонусы: −${fmt(effectiveBonus)}</div>` : ''}
  <div class="total">Итого: ${totalStr}</div>
  <div class="summary">${summaryLine}</div>
  <div class="manager">${manager ? `Менеджер: ${this.escapeHtml(manager)}` : 'Менеджер: ________________'}</div>
  <div class="sign">(подпись)</div>
</body>
</html>`;
    return html;
  }

  /**
   * Экранирование HTML
   */
  private static escapeHtml(text: string): string {
    const map: { [key: string]: string } = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, (m) => map[m]);
  }


  /**
   * Генерация товарного чека
   */
  static async generateReceipt(
    orderId: number,
    receiptNumber?: number
  ): Promise<Buffer> {
    try {
      console.log(`Generating receipt for order ${orderId}...`);
      
      const db = await getDb();
      
      // Получаем заказ
      const order: any = await db.get(`
        SELECT 
          orders.*,
          users.name as managerName
        FROM orders 
        LEFT JOIN users ON users.id = orders.userId
        WHERE orders.id = ?
      `, [orderId]);

      if (!order) {
        throw new Error(`Заказ с ID ${orderId} не найден`);
      }

      // Получаем позиции заказа
      const items = await db.all(`
        SELECT 
          id,
          type,
          quantity,
          price,
          params
        FROM items
        WHERE orderId = ?
        ORDER BY id
      `, [orderId]);

      const discountPercent = Number(order.discount_percent ?? order.discountPercent) || 0;
      const legacyReceiptItems = Array.isArray(items) ? items : [];
      const legacyLineTotals = discountedItemAmounts(legacyReceiptItems, discountPercent);

      // Разворачиваем каждую позицию в отдельные строки; сумма позиции распределяется по строкам (печать, операции с totalCost, резка)
      const receiptItems: Array<{ number: number; name: string; quantity: number; unit?: string; price: number; amount: number }> = [];
      let itemNumber = 0;
      for (let itemIndex = 0; itemIndex < legacyReceiptItems.length; itemIndex++) {
        const item = legacyReceiptItems[itemIndex];
        const itemAmount = legacyLineTotals[itemIndex] ?? 0;
        const lines = this.getOrderItemProductionRows(item);
        const rowSums = this.distributeItemSumToRows(itemAmount, lines);
        lines.forEach((line, idx) => {
          const amount = rowSums[idx] ?? 0;
          for (const slice of pricedSlices(amount, line.quantity)) {
            itemNumber++;
            receiptItems.push({
              number: itemNumber,
              name: slice.adjustment ? 'Округление' : line.name,
              quantity: slice.quantity,
              unit: slice.adjustment ? 'шт.' : line.unit,
              price: slice.price,
              amount: slice.amount,
            });
          }
        });
      }

      const rawTotal = Math.round(receiptItems.reduce((sum, it) => sum + it.amount, 0) * 100) / 100;
      const bonusSpent = Math.max(0, Number(order.bonus_spent ?? order.bonusSpent) || 0);
      const appliedBonus = Math.round(Math.min(bonusSpent, Math.max(0, rawTotal)) * 100) / 100;
      if (appliedBonus > 0) {
        itemNumber++;
        receiptItems.push({
          number: itemNumber,
          name: 'Скидка за бонусы',
          quantity: 1,
          unit: 'шт.',
          price: -appliedBonus,
          amount: -appliedBonus,
        });
      }
      const totalAmount = Math.round(Math.max(0, rawTotal - appliedBonus) * 100) / 100;

      // Форматируем дату
      let createdDate = '';
      try {
        const createdRaw = order.created_at ?? order.createdAt;
        if (createdRaw) {
          const date = new Date(createdRaw);
          if (!isNaN(date.getTime())) {
            const day = date.getDate();
            const month = date.toLocaleDateString('ru-RU', { month: 'long' });
            const year = date.getFullYear();
            createdDate = `${day} ${month.charAt(0).toUpperCase() + month.slice(1)} ${year} г.`;
          }
        }
      } catch (e) {
        console.error('Error formatting created date:', e);
      }
      if (!createdDate) {
        const date = new Date();
        const day = date.getDate();
        const month = date.toLocaleDateString('ru-RU', { month: 'long' });
        const year = date.getFullYear();
        createdDate = `${day} ${month.charAt(0).toUpperCase() + month.slice(1)} ${year} г.`;
      }

      // Генерируем номер чека (если не передан, используем ID заказа)
      const receiptNum = receiptNumber || orderId;

      // Генерируем HTML товарного чека
      const managerName = order.managerName || 'Менеджер';
      const html = this.generateReceiptHTML({
        receiptNumber: receiptNum,
        orderNumber: order.number || buildOrderNumberFromSourceAndId((order as { source?: string | null }).source, order.id),
        orderDate: createdDate,
        items: receiptItems,
        totalAmount: totalAmount,
        managerName: managerName
      });

      // Конвертируем HTML в PDF
      const pdfBuffer = await this.convertHTMLToPDF(html, {
        headerTemplate: '',
        footerTemplate: ''
      });
      
      return pdfBuffer;
    } catch (error: any) {
      console.error('Error generating receipt:', error);
      console.error('Error details:', {
        orderId,
        message: error?.message,
        stack: error?.stack
      });
      throw new Error(`Ошибка генерации товарного чека: ${error?.message || 'Неизвестная ошибка'}`);
    }
  }

  /**
   * Генерация HTML товарного чека
   */
  private static generateReceiptHTML(data: {
    receiptNumber: number;
    orderNumber: string;
    orderDate: string;
    items: Array<{
      number: number;
      name: string;
      quantity: number;
      unit?: string;
      price: number;
      amount: number;
    }>;
    totalAmount: number;
    managerName: string;
  }): string {
    const { receiptNumber, orderNumber, orderDate, items, totalAmount, managerName } = data;
    const totalInWords = this.amountInWordsBel(totalAmount);
    const itemsCount = items.length;
    
    const html = `<!DOCTYPE html>
<html lang="ru">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Товарный чек №${receiptNumber}</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            font-family: 'Times New Roman', serif;
            font-size: 12pt;
            line-height: 1.4;
            padding: 20px;
            color: #000;
        }
        .receipt {
            max-width: 600px;
            margin: 0 auto;
        }
        .header {
            text-align: center;
            margin-bottom: 15px;
        }
        .header h1 {
            font-size: 14pt;
            font-weight: bold;
            margin-bottom: 10px;
        }
        .company-info {
            text-align: left;
            margin-bottom: 15px;
        }
        .company-info div {
            margin-bottom: 3px;
        }
        table {
            width: 100%;
            border-collapse: collapse;
            margin-bottom: 15px;
        }
        table th, table td {
            border: 1px solid #000;
            padding: 5px;
            text-align: left;
        }
        table th {
            background-color: #f0f0f0;
            font-weight: bold;
            text-align: center;
        }
        table td {
            font-size: 11pt;
        }
        .number-col {
            width: 5%;
            text-align: center;
        }
        .name-col {
            width: 45%;
        }
        .quantity-col {
            width: 15%;
            text-align: center;
        }
        .price-col {
            width: 15%;
            text-align: right;
        }
        .amount-col {
            width: 20%;
            text-align: right;
        }
        .total {
            text-align: right;
            font-weight: bold;
            margin-bottom: 15px;
        }
        .summary {
            margin-bottom: 15px;
            line-height: 1.6;
        }
        .manager {
            margin-top: 20px;
            display: flex;
            justify-content: space-between;
            align-items: flex-end;
        }
        .manager-name {
            font-weight: bold;
        }
        .signature {
            margin-top: 30px;
            text-align: right;
        }
    </style>
</head>
<body>
    <div class="receipt">
        <div class="header">
            <h1>Товарный чек № ${receiptNumber} к заказу № ${orderNumber} от ${orderDate}</h1>
        </div>
        
        <div class="company-info">
            <div>Организация ООО "Светлан Эстетикс"</div>
            <div>УНП 193679900</div>
        </div>
        
        <table>
            <thead>
                <tr>
                    <th class="number-col">№</th>
                    <th class="name-col">Товар</th>
                    <th class="quantity-col">Количество</th>
                    <th class="price-col">Цена</th>
                    <th class="amount-col">Сумма</th>
                </tr>
            </thead>
            <tbody>
                ${items.map(item => `
                    <tr>
                        <td class="number-col">${item.number}</td>
                        <td class="name-col">${this.escapeHtml(item.name)}</td>
                        <td class="quantity-col">${item.quantity} ${item.unit || 'шт.'}</td>
                        <td class="price-col">${item.price.toFixed(2)}</td>
                        <td class="amount-col">${item.amount.toFixed(2)}</td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
        
        <div class="total">
            Итого: ${totalAmount.toFixed(2)}
        </div>
        
        <div class="summary">
            Всего наименований ${itemsCount}, на сумму ${totalAmount.toFixed(2)} бел. руб. (${totalInWords})
        </div>
        
        <div class="manager">
            <div>
                <div class="manager-name">Менеджер: ${this.escapeHtml(managerName)}</div>
            </div>
            <div class="signature">
                (подпись)
            </div>
        </div>
    </div>
</body>
</html>`;

    return html;
  }

  /**
   * Сохранение отчета в файл
   */
  static async saveReportToFile(reportBuffer: Buffer, filename: string): Promise<string> {
    try {
      const uploadsDir = path.join(__dirname, '../uploads');
      if (!fs.existsSync(uploadsDir)) {
        fs.mkdirSync(uploadsDir, { recursive: true });
      }

      const filePath = path.join(uploadsDir, filename);
      fs.writeFileSync(filePath, reportBuffer);
      
      console.log(`Report saved to: ${filePath}`);
      return filePath;
    } catch (error) {
      console.error('Error saving report to file:', error);
      throw error;
    }
  }
}
