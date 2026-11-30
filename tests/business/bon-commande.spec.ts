import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';

// Déterministe : stub de window.supabase injecté AVANT le boot (script CDN
// supabase-js bloqué par route), comme tests/business/offline-boot-b1.spec.ts.
// Aucun profil Supabase réel requis.

const CLIENT = { id: 'c_bc_qa', nom: 'Client BC QA', tel: '', ice: '', adresse: '' };

const COMPANY = {
  nom: 'BC QA SARL', contact: '', adresse: 'Casablanca',
  devise: 'DH', regimeTva: 'normal', tvaTaux: 20,
  ice: '', if_: '', rc: '', tp: '', cnss: '',
  tableColor: '#eef1f6', tableTextColor: '#333333', margeHaut: 3,
  fontSizeOffset: 0, pdfQuality: 2, headerImage: '', headerActive: false,
};

const YEAR = new Date().getFullYear();

function bcNumero(seq: number) {
  return `BC-${YEAR}-${String(seq).padStart(4, '0')}`;
}

function bcPayload(numero: string, lines: any[] = [{ desig: 'Prestation', prix: 100, qte: 2, calcMode: 'forfait', total: 200 }]) {
  const totalHT_brut = lines.reduce((s, l) => s + (l.total || 0), 0);
  const tva = Math.round(totalHT_brut * 0.2 * 100) / 100;
  return {
    type: 'bc',
    numero,
    date: '11/11/2026',
    client: { id: CLIENT.id, nom: CLIENT.nom, tel: '', ice: '', adresse: '', ref: '' },
    conditions: '',
    modeReglement: '',
    notes: '',
    company: COMPANY,
    totals: {
      showPrices: true,
      lines,
      totalHT_brut,
      remisePct: 0,
      remiseMontant: 0,
      isExoneree: false,
      tvaTaux: 20,
      tva,
      totalTTC: totalHT_brut + tva,
      avance: 0,
      reste: totalHT_brut + tva,
    },
  };
}

function toHistoryDoc(payload: any, id: string, createdAt: string) {
  return {
    id,
    type: payload.type,
    numero: payload.numero,
    date: payload.date,
    client: CLIENT.nom,
    totalTTC: payload.totals.totalTTC,
    createdAt,
    filename: payload.numero + '.pdf',
    payload,
  };
}

async function extractPdfFileText(filePath: string): Promise<string> {
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(filePath));
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const texts: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    texts.push(content.items.map((item: any) => item.str).join(' '));
  }
  return texts.join('\n');
}

async function installAuthStub(page: Page) {
  await page.addInitScript(() => {
    const user = { id: 'bc-qa-user', email: 'bc-qa@example.com' };
    function resolveTable(table: string) {
      if (table === 'profiles') {
        return { data: { id: user.id, full_name: 'BC QA', email: user.email, role: 'user', status: 'active' }, error: null };
      }
      if (table === 'subscriptions') {
        return { data: { id: 'sub-bc', user_id: user.id, status: 'active', expires_at: null }, error: null };
      }
      return { data: null, error: { status: 404, message: 'not found' } };
    }
    (window as any).supabase = {
      createClient: () => ({
        auth: {
          getSession: async () => ({ data: { session: { user } }, error: null }),
          signOut: async () => ({ error: null }),
        },
        from: () => {
          const chain: any = {
            select: () => chain,
            eq: () => chain,
            single: () => resolveTable('profiles'),
            maybeSingle: () => resolveTable('subscriptions'),
          };
          return chain;
        },
      }),
    };
  });
}

function blockSupabaseCdn(page: Page) {
  return page.route('https://cdn.jsdelivr.net/**', (route) => route.abort());
}

async function openApp(page: Page, history: any[] | null = null) {
  await blockSupabaseCdn(page);
  await installAuthStub(page);

  await page.addInitScript(({ company, client }) => {
    localStorage.setItem('fb_company', JSON.stringify(company));
    localStorage.setItem('fb_clients', JSON.stringify([client]));
    localStorage.setItem('fb_lang', 'fr');
  }, { company: COMPANY, client: CLIENT });

  if (history) {
    await page.addInitScript((docs) => {
      localStorage.setItem('fb_history', JSON.stringify(docs));
    }, history);
  }

  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#linesBody tr').first()).toBeVisible({ timeout: 15000 });
}

test.describe('Bon de commande (BC) — parcours complet', () => {
  test.setTimeout(120000);

  test('création depuis /app : titre, numéro et montants, puis rechargement et réimpression', async ({ page }) => {
    await openApp(page);

    await page.locator('#clientSelect').selectOption(CLIENT.id);
    await page.locator('#docType').selectOption('bc');

    // Numéro auto : séquence BC dédiée (0001 par défaut)
    await expect(page.locator('#docNumero')).toHaveValue(bcNumero(1));

    const row = page.locator('#linesBody tr').first();
    await row.locator('.line-desig').fill('Prestation commandée');
    await row.locator('.line-prix').fill('100');
    await row.locator('.line-qte').fill('2');

    await expect(await page.locator('#sumHT').textContent()).toContain('200,00 DH');
    await expect(await page.locator('#sumTTC').textContent()).toContain('240,00 DH');

    // Téléchargement du PDF (moteur par défaut : PDFKit)
    const downloadPromise = page.waitForEvent('download', { timeout: 60000 });
    await page.locator('[data-action="generate-pdf"]').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(bcNumero(1) + '.pdf');
    const filePath = await download.path();
    expect(filePath).toBeTruthy();

    const text = await extractPdfFileText(filePath as string);
    expect(text).toContain('Bon de commande');
    expect(text).toContain(bcNumero(1));
    expect(text).toContain('Prestation commandée');
    expect(text).toContain('200.00');
    expect(text).toContain('240.00');

    // Rechargement : le document persiste dans l'historique
    await page.reload();
    await expect(page.locator('#linesBody tr').first()).toBeVisible({ timeout: 15000 });

    await page.locator('#navHistorique').click();
    const historyRow = page.locator('#histTableWrap table tbody tr').filter({ hasText: bcNumero(1) });
    await expect(historyRow).toBeVisible({ timeout: 10000 });
    await expect(historyRow.locator('.badge')).toHaveText('Bon de commande');
    await expect(historyRow).toContainText('Client BC QA');
    await expect(historyRow).toContainText('240,00 DH');

    // Réimpression : type et numéro conservés
    const reprintPromise = page.waitForEvent('download', { timeout: 60000 });
    await historyRow.locator('button[data-action="reprint"]').click();
    const reprint = await reprintPromise;
    expect(reprint.suggestedFilename()).toBe(bcNumero(1) + '.pdf');

    const reprintText = await extractPdfFileText(await reprint.path());
    expect(reprintText).toContain('Bon de commande');
    expect(reprintText).toContain(bcNumero(1));
    expect(reprintText).toContain('Prestation commandée');
  });

  test('duplication : conserve le type BC et attribue un nouveau numéro de la même séquence', async ({ page }) => {
    const original = bcPayload(bcNumero(1));
    const doc = toHistoryDoc(original, 'bc_dup_1', '2026-11-11T00:00:00.000Z');
    await openApp(page, [doc]);

    await page.locator('#navHistorique').click();
    const row = page.locator('#histTableWrap table tbody tr').filter({ hasText: bcNumero(1) });
    await expect(row).toBeVisible({ timeout: 10000 });

    await row.locator('button[data-action="duplicate"]').click();
    await page.waitForFunction(
      () => JSON.parse(localStorage.getItem('fb_history') || '[]').length === 2,
      null,
      { timeout: 60000 }
    );

    const after = await page.evaluate(() => JSON.parse(localStorage.getItem('fb_history') || '[]'));
    const duplicate = after.find((d: any) => d.id !== 'bc_dup_1');
    expect(duplicate).toBeTruthy();
    expect(duplicate.type).toBe('bc');
    expect(duplicate.numero).toBe(bcNumero(2));
    expect(duplicate.client).toBe('Client BC QA');
    expect(duplicate.payload.totals.totalTTC).toBe(240);
  });

  test('modification : conserve le type BC et le numéro du document', async ({ page }) => {
    const original = bcPayload(bcNumero(7));
    const doc = toHistoryDoc(original, 'bc_edit_1', '2026-11-11T00:00:00.000Z');
    await openApp(page, [doc]);

    await page.locator('#navHistorique').click();
    const row = page.locator('#histTableWrap table tbody tr').filter({ hasText: bcNumero(7) });
    await expect(row).toBeVisible({ timeout: 10000 });
    await row.locator('button[data-action="edit"]').click();

    await expect(page.locator('#editingBanner')).toBeVisible();
    await expect(page.locator('#docType')).toHaveValue('bc');
    await expect(page.locator('#docNumero')).toHaveValue(bcNumero(7));

    // Modification d'une ligne sans changer type ni numéro
    const lineRow = page.locator('#linesBody tr').first();
    await lineRow.locator('.line-prix').fill('150');
    await expect(await page.locator('#sumHT').textContent()).toContain('300,00 DH');

    const downloadPromise = page.waitForEvent('download', { timeout: 60000 });
    await page.locator('[data-action="generate-pdf"]').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(bcNumero(7) + '.pdf');

    const after = await page.evaluate(() => JSON.parse(localStorage.getItem('fb_history') || '[]'));
    expect(after).toHaveLength(1);
    expect(after[0].type).toBe('bc');
    expect(after[0].numero).toBe(bcNumero(7));
    expect(after[0].payload.totals.totalHT_brut).toBe(300);
    expect(after[0].payload.totals.totalTTC).toBe(360);
  });

  test('libellé arabe : أمر شراء dans le sélecteur et direction RTL', async ({ page }) => {
    await openApp(page);

    await page.evaluate(async () => {
      const { setLang } = await import('/js/i18n.js');
      await setLang('ar');
      document.documentElement.lang = 'ar';
      document.documentElement.dir = 'rtl';
    });
    await page.waitForFunction(() => document.documentElement.dir === 'rtl');

    const bcOption = page.locator('#docType option[value="bc"]');
    await expect(bcOption).toHaveText('أمر شراء');

    await page.locator('#docType').selectOption('bc');
    await expect(page.locator('#docNumero')).toHaveValue(bcNumero(1));
  });

  test('régression : les quatre types existants conservent leur préfixe et le sélecteur compte cinq types', async ({ page }) => {
    await openApp(page);

    const options = page.locator('#docType option');
    await expect(options).toHaveCount(5);

    const expectations: Array<[string, string]> = [
      ['facture', 'FAC-'],
      ['devis', 'DEV-'],
      ['bl', 'BL-'],
      ['avoir', 'AV-'],
      ['bc', 'BC-'],
    ];
    for (const [type, prefix] of expectations) {
      await page.locator('#docType').selectOption(type);
      await page.waitForFunction((p) => {
        const el = document.getElementById('docNumero') as HTMLInputElement;
        return el && el.value.startsWith(p);
      }, prefix, { timeout: 5000 });
      const val = await page.locator('#docNumero').inputValue();
      expect(val, `préfixe du type ${type}`).toMatch(new RegExp(`^${prefix}`));
    }
  });

  test('recherche et résumé : le bon de commande est trouvé par libellé et compté dans le résumé', async ({ page }) => {
    const original = bcPayload(bcNumero(3));
    const doc = toHistoryDoc(original, 'bc_search_1', '2026-11-11T00:00:00.000Z');
    await openApp(page, [doc]);

    await page.locator('#navHistorique').click();
    await expect(page.locator('.hist-summary')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.hist-summary')).toContainText('Bon de commande');

    // Recherche par libellé de type
    await page.locator('#histSearch').fill('commande');
    await page.waitForTimeout(400);
    const row = page.locator('#histTableWrap table tbody tr').filter({ hasText: bcNumero(3) });
    await expect(row).toBeVisible({ timeout: 10000 });

    // Recherche par numéro
    await page.locator('#histSearch').fill(bcNumero(3));
    await page.waitForTimeout(400);
    await expect(row).toBeVisible({ timeout: 10000 });
  });
});
