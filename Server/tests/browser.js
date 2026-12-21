async (page) => {
  const errors = [],
    sockets = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('websocket', (s) => {
    if (s.url().endsWith('/play')) sockets.push(s.url());
  });
  const click = (name) => page.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
  const zone = (name) => page.getByRole('heading', { name, exact: true }).waitFor({ timeout: 10000 });
  await click('Multiplayer');
  await page.getByLabel('Account', { exact: true }).fill('visitor' + Date.now());
  await page.getByLabel('Password', { exact: true }).fill('local-test-' + Date.now());
  await click('Create account');
  await page.getByRole('status').waitFor({ state: 'hidden', timeout: 10000 });
  await page.keyboard.press('e');
  await page.keyboard.down('w');
  await page.waitForTimeout(400);
  await page.keyboard.up('w');
  await click('Online');
  await click('mill');
  await zone('Old Mill');
  await click('Online');
  await click('harbor');
  await zone('Harbor');
  await click('Online');
  await click('Disconnect');
  await zone('Amberwind Vale');
  await page.getByRole('button', { name: 'Multiplayer' }).waitFor();
  if (errors.length || sockets.length !== 2 || sockets[0] === sockets[1])
    throw Error(JSON.stringify({ errors, sockets }));
  return 'Connected, travelled through three zones on two sockets and returned to local runtime';
}
