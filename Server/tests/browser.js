async (page) => {
  const errors = [],
    sockets = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('websocket', (s) => {
    if (s.url().endsWith('/play')) sockets.push(s.url());
  });
  const click = (name) => page.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
  const zone = (name) => page.getByRole('heading', { name, exact: true }).waitFor({ timeout: 10000 });
  await page.locator('.hud').waitFor();
  await page.keyboard.press('Escape');
  await click('Multiplayer');
  await page.getByLabel('Account', { exact: true }).fill('visitor' + Date.now());
  await page.getByLabel('Password', { exact: true }).fill('local-test-' + Date.now());
  await click('Create account');
  await page.getByRole('status').waitFor({ state: 'hidden', timeout: 10000 });
  await page.keyboard.press('e');
  await page.keyboard.down('w');
  await page.waitForTimeout(400);
  await page.keyboard.up('w');
  await page.keyboard.press('Escape');
  await click('Online');
  await page.locator('.destination').filter({hasText:/^mill$/i}).click();
  await zone('Old Mill');
  await page.keyboard.press('Escape');
  await click('Online');
  await page.locator('.destination').filter({hasText:/^harbor$/i}).click();
  await zone('Harbor');
  await page.keyboard.press('Escape');
  await click('Online');
  await click('Disconnect');
  await zone('Amberwind Vale');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Multiplayer' }).waitFor();
  await page.keyboard.press('Escape');
  if (errors.length || sockets.length !== 2 || sockets[0] === sockets[1])
    throw Error(JSON.stringify({ errors, sockets }));
  return 'Connected, travelled through three zones on two sockets and returned to local runtime';
}
