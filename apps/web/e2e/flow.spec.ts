import { expect, test, type Page } from '@playwright/test';

const PASSWORD = process.env.SEED_PASSWORD ?? 'aiops-lab-2026';

async function login(page: Page, email: string) {
  await page.goto('/#/login');
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Senha').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Painel' })).toBeVisible();
}

test('login inválido mostra erro', async ({ page }) => {
  await page.goto('/#/login');
  await page.getByLabel('E-mail').fill('owner@aiops.local');
  await page.getByLabel('Senha').fill('senha-incorreta-123');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByText('Credenciais inválidas')).toBeVisible();
});

test('OWNER abre incidente e vê a página de detalhe com ações', async ({ page }) => {
  await login(page, 'owner@aiops.local');
  await page.getByRole('link', { name: 'Incidentes' }).click();
  await page.getByRole('button', { name: 'Novo incidente' }).click();
  await page.getByLabel('Serviço').selectOption({ label: 'demo-api (lab)' });
  const title = `E2E ${Date.now()}`;
  await page.getByLabel('Título').fill(title);
  await page.getByLabel('Descrição (sintomas observados)').fill('Incidente criado pelo teste E2E.');
  await page.getByRole('button', { name: 'Abrir incidente' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(title) })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Iniciar investigação' })).toBeEnabled();
  await expect(page.getByText('incident.created')).toBeVisible();
  // fecha para não deixar incidentes abertos no laboratório
  await page.getByRole('button', { name: 'Fechar' }).click();
  await expect(page.getByText('CLOSED').first()).toBeVisible();
});

test('VIEWER não vê ações de escrita nem auditoria', async ({ page }) => {
  await login(page, 'viewer@aiops.local');
  await page.getByRole('link', { name: 'Incidentes' }).click();
  await expect(page.getByRole('heading', { name: 'Incidentes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Novo incidente' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Auditoria' }).click();
  await expect(page.getByText('visível apenas para OWNER/ADMIN')).toBeVisible();
});

test('integrações nunca exibem segredos', async ({ page }) => {
  await login(page, 'owner@aiops.local');
  await page.getByRole('link', { name: 'Integrações' }).click();
  await expect(page.getByRole('cell', { name: 'POSTGRES', exact: true })).toBeVisible();
  const html = await page.content();
  expect(html).not.toMatch(/postgres(ql)?:\/\/[^"<\s]*:[^"<\s]*@/);
  await expect(page.getByText('connectionString ●●●●')).toBeVisible();
});

test('investigação concluída exibe modo controlado e evidências citadas', async ({ page }) => {
  await login(page, 'owner@aiops.local');
  await page.getByRole('link', { name: 'Incidentes' }).click();
  await page.getByLabel('Filtrar status').selectOption('RESOLVED');
  const first = page.locator('tbody tr a').first();
  test.skip((await first.count()) === 0, 'sem incidentes resolvidos no banco (rode um fluxo completo antes)');
  await first.click();
  await page.locator('table a').first().click();
  await expect(page.getByText('modo controlado (sem LLM)').first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Diagnóstico' })).toBeVisible();
  await expect(page.getByText('MOST_LIKELY').first()).toBeVisible();
});
