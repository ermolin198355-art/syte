import express from 'express';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';
const SITE_URL = 'https://kreditnyiurist.ai.studio';

interface LeadPayload {
  name: string;
  phone: string;
  debt?: string;
  debtRange?: string;
  hasCollateral?: 'yes' | 'no' | 'unsure';
  basicExpensesOk?: 'yes' | 'no';
  maxConsent?: boolean;
  concern?: string;
  comment?: string;
  consent: boolean;
}

const COLLATERAL_LABELS: Record<string, string> = {
  yes: 'Есть залог / ипотека',
  no: 'Без залога / ипотеки',
  unsure: 'Нужно проверить',
};

const DEBT_LABELS: Record<string, string> = {
  'under-300': 'До 300 000 ₽',
  '300-1000': 'От 300 000 до 1 000 000 ₽',
  'over-1000': 'Свыше 1 000 000 ₽',
  mortgage: 'Есть ипотека или авто в залоге',
  unspecified: 'Не указано',
};

function isAllowedGoogleScriptUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'script.google.com' &&
      parsed.pathname.startsWith('/macros/')
    );
  } catch {
    return false;
  }
}

const PODSHITO_PUBLIC_API_BASE = 'https://u.podshito.ru/api/v1/public';

function normalizeRussianPhone(digits: string): string {
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPodshitoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'u.podshito.ru' || parsed.hostname === 'podshito.ru')
    );
  } catch {
    return false;
  }
}

function normalizeApiKey(raw?: string): string {
  if (!raw) return '';
  let cleaned = raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
  cleaned = cleaned.replace(/^authorization:\s*/i, '').trim();
  cleaned = cleaned.replace(/^bearer\s+/i, '').trim();
  cleaned = cleaned.replace(/^['"]+|['"]+$/g, '').trim();
  return cleaned;
}

function normalizeEnvUrl(raw?: string): string {
  if (!raw) return '';
  let cleaned = raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!cleaned || /^(MY_|none|null|undefined|-)$/i.test(cleaned)) {
    return '';
  }
  if (/^(u\.)?podshito\.ru(\/|$)/i.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  return cleaned;
}

function isAllowedExternalHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost')
    ) {
      return false;
    }

    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4Match) {
      const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
      if (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)
      ) {
        return false;
      }
    }

    if (host.includes(':')) {
      const normalized = host.replace(/^\[|\]$/g, '');
      if (normalized === '::' || normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

async function handleLeadSubmission(req: express.Request, res: express.Response) {
  const body = (req.body ?? {}) as Partial<LeadPayload>;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const digits = phone.replace(/\D/g, '');
  const isPhone = digits.length >= 10 && digits.length <= 12;
  const maxConsent = body.maxConsent === true;
  const rawDebt =
    typeof body.debt === 'string' && body.debt.trim()
      ? body.debt.trim()
      : typeof body.debtRange === 'string'
        ? body.debtRange.trim()
        : 'unspecified';
  const debtLabel = DEBT_LABELS[rawDebt] || rawDebt.slice(0, 120);
  const collateralKey =
    body.hasCollateral === 'yes' || body.hasCollateral === 'no' || body.hasCollateral === 'unsure'
      ? body.hasCollateral
      : undefined;
  const collateralLabel = collateralKey ? COLLATERAL_LABELS[collateralKey] : undefined;
  const basicExpensesOk = body.basicExpensesOk === 'no' ? 'no' : 'yes';
  const rawComment =
    typeof body.comment === 'string' && body.comment.trim()
      ? body.comment.trim()
      : typeof body.concern === 'string' && body.concern.trim()
        ? body.concern.trim()
        : 'Первичная квалификация ситуации';
  const commentParts = [rawComment];
  if (maxConsent) {
    commentParts.push('[Подтверждение и напоминание в MAX: Да]');
  }
  if (collateralLabel) {
    commentParts.push(`[Залог/ипотека: ${collateralLabel}]`);
  }
  if (basicExpensesOk === 'no') {
    commentParts.push('[После платежей не хватает на еду и жильё]');
  }
  const commentText = commentParts.join(' ').slice(0, 1200);
  const consent = body.consent === true;

  if (name.length < 2) {
    res.status(400).json({ error: 'Укажите имя (не менее 2 символов).' });
    return;
  }
  if (!isPhone) {
    res.status(400).json({
      error: 'Проверьте номер телефона — нужно от 10 до 12 цифр.',
    });
    return;
  }
  if (!consent) {
    res.status(400).json({ error: 'Требуется согласие на обработку персональных данных.' });
    return;
  }

  const now = new Date();
  const createdAtRu = now.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
  const record = {
    id: `Q-${Math.floor(1000 + Math.random() * 9000)}`,
    name,
    phone,
    maxConsent,
    debtRange: rawDebt,
    debt: debtLabel,
    basicExpensesOk,
    concern: commentText,
    comment: commentText,
    createdAt: now.toISOString(),
    createdAtRu,
  };

  try {
    const leadsFile = path.resolve('/tmp/credit_lawyer_leads.json');
    let existing: unknown[] = [];
    if (fs.existsSync(leadsFile)) {
      existing = JSON.parse(fs.readFileSync(leadsFile, 'utf-8')) as unknown[];
    }
    fs.writeFileSync(leadsFile, JSON.stringify([record, ...existing].slice(0, 500), null, 2));
  } catch {
    // Non-fatal if /tmp write fails
  }

  let forwarded = false;
  const googleScriptUrl = normalizeEnvUrl(process.env.GOOGLE_SCRIPT_URL);

  if (googleScriptUrl) {
    if (!isAllowedGoogleScriptUrl(googleScriptUrl)) {
      console.error('Invalid GOOGLE_SCRIPT_URL configuration: expected https://script.google.com/macros/...');
      res.status(500).json({
        error: 'Серверная интеграция с Google Таблицей настроена некорректно.',
      });
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const sheetRes = await fetch(googleScriptUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          createdAt: createdAtRu,
          name,
          phone,
          debt: debtLabel,
          comment: commentText,
        }),
        signal: controller.signal,
      });

      const responseText = await sheetRes.text();
      let parsed: { status?: string; message?: string } | null = null;
      try {
        parsed = JSON.parse(responseText) as { status?: string; message?: string };
      } catch {
        parsed = null;
      }

      if (!sheetRes.ok || parsed?.status === 'error') {
        console.error('Google Apps Script webhook error:', sheetRes.status, responseText.slice(0, 300));
        res.status(502).json({
          error: 'Не удалось передать заявку в Google Таблицу. Попробуйте позже или позвоните нам.',
        });
        return;
      }

      forwarded = true;
    } catch (err) {
      console.error('Failed to forward lead to Google Apps Script:', err);
      res.status(502).json({
        error: 'Не удалось передать заявку в Google Таблицу. Попробуйте позже или позвоните нам.',
      });
      return;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  const crmWebhookUrl = normalizeEnvUrl(process.env.CRM_WEBHOOK_URL);
  const crmApiKey = normalizeApiKey(process.env.CRM_API_KEY);
  const usePodshito =
    (crmWebhookUrl ? isPodshitoUrl(crmWebhookUrl) : false) ||
    crmApiKey.startsWith('psh_');

  if (!crmApiKey && crmWebhookUrl.startsWith('psh_')) {
    console.error('CRM key was placed in CRM_WEBHOOK_URL instead of CRM_API_KEY.');
    res.status(500).json({
      error:
        'Ключ CRM (psh_...) указан в CRM_WEBHOOK_URL вместо CRM_API_KEY. Перенесите ключ в Secrets → CRM_API_KEY, а CRM_WEBHOOK_URL очистите.',
    });
    return;
  }

  if (!googleScriptUrl && !crmWebhookUrl && !crmApiKey) {
    console.error('Lead submission rejected: neither CRM_API_KEY nor GOOGLE_SCRIPT_URL is configured.');
    res.status(503).json({
      error:
        'Передача заявок не настроена: добавьте действующий CRM_API_KEY (или GOOGLE_SCRIPT_URL) в Secrets проекта.',
    });
    return;
  }

  let crmLeadId: string | undefined;

  if (usePodshito) {
    if (!crmApiKey) {
      res.status(503).json({
        error: 'Укажите CRM_API_KEY в настройках Secrets проекта для интеграции с Podshito.',
      });
      return;
    }

    const crmController = new AbortController();
    const crmTimeoutId = setTimeout(() => crmController.abort(), 10000);

    try {
      const normalizedPhone = isPhone ? normalizeRussianPhone(digits) : '';
      const firstContactAt = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
      const noteText = [
        `Заявка с сайта kreditnyiurist.ai.studio (${record.id})`,
        `Дата: ${createdAtRu}`,
        `Телефон: ${phone}`,
        `Подтверждение и напоминание в MAX: ${maxConsent ? 'Да' : 'Нет'}`,
        `Сумма долга: ${debtLabel}`,
        ...(collateralLabel ? [`Залог / ипотека: ${collateralLabel}`] : []),
        `После платежей остаётся на еду и жильё: ${basicExpensesOk === 'no' ? 'Нет' : 'Да'}`,
        `Комментарий: ${rawComment}`,
      ]
        .join('\n')
        .slice(0, 5000);

      const cpBody: Record<string, unknown> = {
        type: 'PERSON',
        name,
        stage: 'LEAD',
        firstContactAt,
        note: noteText,
      };
      if (normalizedPhone) {
        cpBody.phones = [normalizedPhone];
      }

      const cpRes = await fetch(`${PODSHITO_PUBLIC_API_BASE}/counterparties`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${crmApiKey}`,
        },
        body: JSON.stringify(cpBody),
        signal: crmController.signal,
      });

      const cpText = await cpRes.text();
      if (!cpRes.ok) {
        console.error('Podshito counterparty creation failed:', cpRes.status, cpText.slice(0, 300));
        let podshitoMsg = '';
        try {
          const parsedErr = JSON.parse(cpText) as { message?: string };
          if (typeof parsedErr.message === 'string') {
            podshitoMsg = parsedErr.message;
          }
        } catch {
          podshitoMsg = '';
        }

        res.status(502).json({
          error:
            cpRes.status === 401 || cpRes.status === 403
              ? `CRM Подшито отклонила ключ (${cpRes.status}: ${podshitoMsg || 'ключ недействителен или нет прав counterparties:write'}). Выпустите новый ключ в Подшито и сохраните его в Secrets → CRM_API_KEY.`
              : `Не удалось передать заявку в CRM Подшито (${cpRes.status}${podshitoMsg ? `: ${podshitoMsg}` : ''}). Попробуйте позже или позвоните нам.`,
        });
        return;
      }

      let createdCp: { id?: string; crmUrl?: string } | null = null;
      try {
        createdCp = JSON.parse(cpText) as { id?: string; crmUrl?: string };
        crmLeadId = createdCp.id;
      } catch {
        createdCp = null;
      }

      // Best-effort task creation on the Podshito board so the lead appears immediately in tasks
      try {
        const taskDescription = [
          `<p><strong>Новая заявка с сайта (${escapeHtml(record.id)})</strong></p>`,
          `<p><strong>Имя:</strong> ${escapeHtml(name)}<br>`,
          `<strong>Телефон:</strong> ${escapeHtml(phone)}<br>`,
          `<strong>Подтверждение и напоминание в MAX:</strong> ${maxConsent ? 'Да' : 'Нет'}<br>`,
          `<strong>Сумма долга:</strong> ${escapeHtml(debtLabel)}<br>`,
          `<strong>После платежей остаётся на еду и жильё:</strong> ${basicExpensesOk === 'no' ? 'Нет' : 'Да'}</p>`,
          `<p><strong>Комментарий:</strong> ${escapeHtml(rawComment)}</p>`,
          createdCp?.crmUrl
            ? `<p><a href="${escapeHtml(createdCp.crmUrl)}">Карточка лида в Подшито</a></p>`
            : '',
        ].join('');

        const taskRes = await fetch(`${PODSHITO_PUBLIC_API_BASE}/tasks`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${crmApiKey}`,
          },
          body: JSON.stringify({
            title: `Лид с сайта: ${name} (${phone})`.slice(0, 500),
            description: taskDescription,
            priority: 'HIGH',
          }),
          signal: crmController.signal,
        });

        if (!taskRes.ok) {
          const taskErr = await taskRes.text().catch(() => '');
          console.warn('Podshito task creation skipped:', taskRes.status, taskErr.slice(0, 200));
        }
      } catch (taskErr) {
        console.warn('Podshito task creation failed (counterparty already created):', taskErr);
      }

      forwarded = true;
    } catch (err) {
      console.error('Podshito CRM request failed:', err);
      res.status(502).json({
        error: 'Не удалось передать заявку в CRM Подшито. Попробуйте позже или позвоните нам.',
      });
      return;
    } finally {
      clearTimeout(crmTimeoutId);
    }
  } else if (crmWebhookUrl) {
    if (!isAllowedExternalHttpsUrl(crmWebhookUrl)) {
      console.error('Invalid CRM_WEBHOOK_URL configuration: expected a public HTTPS URL.');
      res.status(500).json({
        error: crmApiKey.startsWith('psh_')
          ? 'Проверьте переменную CRM_WEBHOOK_URL в Secrets: для CRM Подшито удалите её или оставьте пустой.'
          : 'Проверьте переменную CRM_WEBHOOK_URL в Secrets: ожидается корректный https:// адрес.',
      });
      return;
    }

    const crmController = new AbortController();
    const crmTimeoutId = setTimeout(() => crmController.abort(), 10000);

    try {
      const crmHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (crmApiKey) {
        crmHeaders.Authorization = `Bearer ${crmApiKey}`;
      }

      const hookRes = await fetch(crmWebhookUrl, {
        method: 'POST',
        headers: crmHeaders,
        body: JSON.stringify({
          id: record.id,
          createdAt: record.createdAt,
          createdAtRu: record.createdAtRu,
          name,
          phone,
          debt: debtLabel,
          debtRange: rawDebt,
          basicExpensesOk,
          comment: commentText,
          source: 'kreditnyiurist.ai.studio',
        }),
        signal: crmController.signal,
      });

      if (!hookRes.ok) {
        const errBody = await hookRes.text().catch(() => '');
        console.error('CRM webhook returned error:', hookRes.status, errBody.slice(0, 300));
        res.status(502).json({
          error: 'Не удалось передать заявку в CRM. Попробуйте позже или позвоните нам.',
        });
        return;
      }

      forwarded = true;
    } catch (err) {
      console.error('CRM webhook forwarding failed:', err);
      res.status(502).json({
        error: 'Не удалось передать заявку в CRM. Попробуйте позже или позвоните нам.',
      });
      return;
    } finally {
      clearTimeout(crmTimeoutId);
    }
  } else if (crmApiKey) {
    console.warn('CRM_API_KEY is set without CRM_WEBHOOK_URL and does not match Podshito prefix.');
    res.status(503).json({
      error: 'Укажите CRM_WEBHOOK_URL в Secrets проекта для вашего CRM-ключа.',
    });
    return;
  }

  res.status(201).json({
    ok: true,
    status: 'success',
    id: record.id,
    crmLeadId,
    createdAt: record.createdAt,
    sheetsConfigured: Boolean(googleScriptUrl),
    crmConfigured: Boolean(usePodshito || (crmWebhookUrl && crmApiKey)),
    forwarded,
  });
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const distDir = path.resolve(process.cwd(), 'dist');
  const publicDir = path.resolve(process.cwd(), 'public');

  app.get('/robots.txt', (_req, res) => {
    const robotsPath = fs.existsSync(path.join(distDir, 'robots.txt'))
      ? path.join(distDir, 'robots.txt')
      : path.join(publicDir, 'robots.txt');
    if (fs.existsSync(robotsPath)) {
      res.type('text/plain; charset=utf-8').sendFile(robotsPath);
      return;
    }
    const body = [
      '# Замените домен при переносе сайта на постоянный хостинг',
      'User-agent: *',
      'Allow: /',
      '',
      'User-agent: YandexBot',
      'Allow: /',
      '',
      'User-agent: Googlebot',
      'Allow: /',
      '',
      'User-agent: Google-Extended',
      'Allow: /',
      '',
      'User-agent: GPTBot',
      'Allow: /',
      '',
      'User-agent: OAI-SearchBot',
      'Allow: /',
      '',
      'User-agent: PerplexityBot',
      'Allow: /',
      '',
      'User-agent: ClaudeBot',
      'Allow: /',
      '',
      '# Карта сайта будет перегенерирована после переноса на постоянный домен:',
      '# Sitemap: https://YOUR-DOMAIN.ru/sitemap.xml',
      '',
    ].join('\n');
    res.type('text/plain; charset=utf-8').send(body);
  });

  app.get('/sitemap.xml', (_req, res) => {
    const sitemapPath = fs.existsSync(path.join(distDir, 'sitemap.xml'))
      ? path.join(distDir, 'sitemap.xml')
      : path.join(publicDir, 'sitemap.xml');
    if (fs.existsSync(sitemapPath)) {
      res.type('application/xml; charset=utf-8').sendFile(sitemapPath);
      return;
    }
    res.status(404).type('text/plain; charset=utf-8').send('sitemap.xml not generated');
  });

  app.post('/api/leads', handleLeadSubmission);
  app.post('/api/lead', handleLeadSubmission);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir, { index: 'index.html' }));
    app.get('*', (_req, res) => {
      res.status(404).sendFile(path.join(distDir, '404.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
