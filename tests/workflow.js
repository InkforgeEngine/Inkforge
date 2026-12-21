async (page) => {
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const click = async (name) => await btn(name).click({ timeout: 3000 });
  const change = async (key, v) => {
    const input = page.getByLabel(key, { exact: true });
    await input.fill(v, { timeout: 2000 });
    await input.blur();
  };
  const body = () => page.locator('body').innerText();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.getByRole('heading',{name:'Amberwind Vale',level:1}).waitFor();
  const trial = 'Sunward'+Date.now();
  await page.evaluate((name) => {
    window.prompt = (msg) => (msg.includes('zone') ? name : 'Arm tower');
  }, trial);
  await page.keyboard.press('Escape');
  await click('Editor F2');
  await click('West signal');
  const original = await page.getByLabel('Y', { exact: true }).inputValue();
  await click('Playtest');
  await page.keyboard.press('e');
  await page.keyboard.press('Backquote');
  await page.getByText(/East true/).waitFor({ timeout: 4000 });
  await page.keyboard.press('Backquote');
  await page.keyboard.press('Escape');
  if (original !== (await page.getByLabel('Y', { exact: true }).inputValue()))
    throw Error('Authored transform changed');
  await click('Zone');
  await change('width', '128');
  await change('depth', '128');
  await change('Seed', '44');
  await click('New zone');
  await page.waitForTimeout(400);
  await click('Raise');
  await page.mouse.move(634, 400);
  await page.mouse.down();
  await page.mouse.move(745, 400, { steps: 12 });
  await page.mouse.up();
  await click('Undo (Ctrl Z)');
  await click('Redo (Ctrl Y)');
  await click('Paint');
  await click('Granite');
  await page.mouse.move(630, 416);
  await page.mouse.down();
  await page.mouse.move(710, 416, { steps: 7 });
  await page.mouse.up();
  await click('Library');
  await page.getByRole('button', { name: /waypost.*yam/ }).click();
  await page.waitForTimeout(500);
  await page.mouse.move(680, 397);
  await page.mouse.click(680, 397);
  await click('End placement');
  await change('Name', 'Tower');
  await page.getByLabel('Attach script').selectOption('Signal.lua');
  await change('lift', '2.5');
  await click('Create prefab');
  await click('Arm tower');
  await page.mouse.click(745, 424);
  await page.mouse.click(600, 410);
  await click('End placement');
  await change('lift', '4');
  await click('Save');
  await page.getByText('Saved '+trial, { exact: true }).waitFor({ timeout: 5000 });
  await click('Zone');
  await page
    .getByRole('button', { name: new RegExp(trial+'.*Open') })
    .last()
    .click({ timeout: 2000 });
  await page.waitForTimeout(500);
  await click('Scene');
  await btn('Tower').last().click({ timeout: 3000 });
  const lift = await page.getByLabel('lift', { exact: true }).inputValue();
  await click('Playtest');
  await page.waitForTimeout(400);
  await page.keyboard.press('e');
  await page.keyboard.down('w');
  await page.waitForTimeout(500);
  await page.keyboard.up('w');
  await page.keyboard.press('Backquote');
  await page.waitForTimeout(900);
  const info = await body();
  await page.keyboard.press('Backquote');
  await page.keyboard.press('Escape');
  const final = await page.getByLabel('lift', { exact: true }).inputValue();
  await click('Exit');
  if (lift !== '4' || final !== '4' || !info.includes('3 scripts') || errors.length)
    throw Error('Workflow failed ' + JSON.stringify({ errors, lift, final, info }));
  return 'Authoring workflow passed';
}
