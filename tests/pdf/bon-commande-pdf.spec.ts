import { test, expect, type Page } from '@playwright/test';

// Déterministe : stub de window.supabase + blocage du CDN supabase-js, comme
// tests/business/offline-boot-b1.spec.ts. html2canvas/jsPDF (cdnjs) et le bundle
// PDFKit (local) restent accessibles pour le rendu PDF.

const CLIENT = { id: 'c_bc_pdf', nom: 'Client BC PDF', tel: '', ice: '', adresse: '' };

const COMPANY = {
  nom: 'BC PDF SARL', contact: '', adresse: 'Casablanca',
  devise: 'DH', regimeTva: 'normal', tvaTaux: 20,
  ice: '', if_: '', rc: '', tp: '', cnss: '',
  tableColor: '#eef1f6', tableTextColor: '#333333', margeHaut: 3,
  fontSizeOffset: 0, pdfQuality: 2, headerImage: '', headerActive: false,
};

const YEAR = new Date().getFullYear();

function totalsFor(totalHT: number, lines: any[]) {
  const tva = Math.round(totalHT * 0.2 * 100) / 100;
  return {
    showPrices: true,
    lines,
    totalHT_brut: totalHT,
    remisePct: 0,
    remiseMontant: 0,
    isExoneree: false,
    tvaTaux: 20,
    tva,
    totalTTC: totalHT + tva,
    avance: 0,
    reste: totalHT + tva,
  };
}

function bcPayload(numero: string, lines: any[] = [{ desig: 'Prestation', prix: 100, qte: 2, calcMode: 'forfait', total: 200 }]) {
  return {
    type: 'bc',
    numero,
    date: '11/11/2026',
    client: { id: CLIENT.id, nom: CLIENT.nom, tel: '', ice: '', adresse: '', ref: '' },
    conditions: '',
    modeReglement: '',
    notes: '',
    company: COMPANY,
    totals: totalsFor(lines.reduce((s, l) => s + (l.total || 0), 0), lines),
  };
}

// De nombreuses lignes pour forcer la pagination A4 (plusieurs pages).
function manyLinesPayload() {
  const lines = [];
  for (let i = 1; i <= 80; i++) {
    lines.push({ desig: `Article ${i}`, prix: 10, qte: 1, calcMode: 'forfait', total: 10 });
  }
  return bcPayload(`BC-${YEAR}-0099`, lines);
}

async function extractText(dataUri: string): Promise<{ text: string; pages: number }> {
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');
  const base64 = dataUri.split(',')[1];
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
  const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
  const texts: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    texts.push(content.items.map((item: any) => item.str).join(' '));
  }
  return { text: texts.join('\n'), pages: pdf.numPages };
}

async function openApp(page: Page) {
  await page.route('https://cdn.jsdelivr.net/**', (route) => route.abort());

  await page.addInitScript(() => {
    const user = { id: 'bc-pdf-user', email: 'bc-pdf@example.com' };
    function resolveTable(table: string) {
      if (table === 'profiles') {
        return { data: { id: user.id, full_name: 'BC PDF', email: user.email, role: 'user', status: 'active' }, error: null };
      }
      if (table === 'subscriptions') {
        return { data: { id: 'sub-bc-pdf', user_id: user.id, status: 'active', expires_at: null }, error: null };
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

  await page.addInitScript(({ company, client }) => {
    localStorage.setItem('fb_company', JSON.stringify(company));
    localStorage.setItem('fb_clients', JSON.stringify([client]));
    localStorage.setItem('fb_lang', 'fr');
  }, { company: COMPANY, client: CLIENT });

  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#linesBody tr').first()).toBeVisible({ timeout: 15000 });
}

async function renderPdf(page: Page, payload: any, engine: 'pdfkit' | 'jspdf'): Promise<string> {
  return page.evaluate(async ({ p, eng }) => {
    const mod = await import('/js/pdf.js');
    mod.setPdfEngine(eng);
    const pdf = await mod.renderPagesToPdf(p, null);
    return pdf.output('datauristring');
  }, { p: payload, eng: engine });
}

test.describe('Bon de commande (BC) — rendu PDF', () => {
  test.setTimeout(150000);

  test('PDFKit (défaut) : titre FR « Bon de commande », numéro et montants', async ({ page }) => {
    await openApp(page);
    const payload = bcPayload(`BC-${YEAR}-0001`);
    const { text, pages } = await extractText(await renderPdf(page, payload, 'pdfkit'));

    expect(pages).toBe(1);
    expect(text).toContain('Bon de commande');
    expect(text).toContain(`BC-${YEAR}-0001`);
    expect(text).toContain('Prestation');
    expect(text).toContain('200.00');
    expect(text).toContain('240.00');
  });

  test('moteur de secours jsPDF : même titre, numéro et montants', async ({ page }) => {
    await openApp(page);
    const payload = bcPayload(`BC-${YEAR}-0002`);
    const { text, pages } = await extractText(await renderPdf(page, payload, 'jspdf'));

    expect(pages).toBe(1);
    expect(text).toContain('Bon de commande');
    expect(text).toContain(`BC-${YEAR}-0002`);
    expect(text).toContain('Prestation');
    expect(text).toContain('200.00');
    expect(text).toContain('240.00');
  });

  test('PDFKit : pagination A4 sur plusieurs pages, en-tête sur la 1re et totaux en fin', async ({ page }) => {
    await openApp(page);
    const payload = manyLinesPayload();
    const { text, pages } = await extractText(await renderPdf(page, payload, 'pdfkit'));

    expect(pages).toBeGreaterThan(1);

    // Première page : titre + numéro + premiers articles
    const pageTexts = text.split('\n');
    expect(pageTexts[0]).toContain('Bon de commande');
    expect(pageTexts[0]).toContain(`BC-${YEAR}-0099`);
    expect(pageTexts[0]).toContain('Article 1');

    // Dernière page : totaux (800 HT → 160 TVA → 960 TTC)
    expect(pageTexts[pageTexts.length - 1]).toContain('800.00');
    expect(pageTexts[pageTexts.length - 1]).toContain('960.00');
  });

  test('buildPdfHtml : titre « Bon de commande » et tableau commun aux autres types', async ({ page }) => {
    await openApp(page);
    const payload = bcPayload(`BC-${YEAR}-0003`);

    const result = await page.evaluate(async (p) => {
      const mod = await import('/js/pdf.js');
      const f = mod.buildPdfHtml(p, null);
      return {
        headerBlockHtml: f.headerBlockHtml,
        tableStartHtml: f.tableStartHtml,
      };
    }, payload);

    expect(result.headerBlockHtml).toContain('Bon de commande');
    expect(result.headerBlockHtml).toContain(`BC-${YEAR}-0003`);
    expect(result.tableStartHtml).toContain('Désignation');
    expect(result.tableStartHtml).toContain('Prix U.');
    expect(result.tableStartHtml).toContain('Qté');
    expect(result.tableStartHtml).toContain('Total');
  });

  test('libellé arabe : le titre PDF rendu est « أمر شراء » (RTL)', async ({ page }) => {
    await openApp(page);
    await page.evaluate(async () => {
      const { setLang } = await import('/js/i18n.js');
      await setLang('ar');
    });
    await page.waitForFunction(() => (window as any).i18next?.language === 'ar');

    const title = await page.evaluate(async (p) => {
      const mod = await import('/js/pdf.js');
      return mod.buildPdfHtml(p, null).headerBlockHtml;
    }, bcPayload(`BC-${YEAR}-0004`));

    expect(title).toContain('أمر شراء');
  });
});
