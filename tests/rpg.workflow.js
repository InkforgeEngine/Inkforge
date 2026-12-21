async (page) => {
  // Run against a fresh Studio session with the bundled Amberwind starter.
  const button = (name) => page.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click({ timeout: 5000 });
  const key = (code) => page.keyboard.press(code);
  await page.locator('.hud').waitFor();
  await key('F2');
  await click('RPG');
  await click('YAML');
  const input = page.getByLabel('RPG YAML');
  const original = await input.inputValue();
  const powers = Array.from(
    { length: 296 },
    (_, i) =>
      '  rune_' +
      i +
      ': { name: Rune ' +
      (i + 1) +
      ', description: Rest at camp ' +
      (i + 1) +
      ', kind: feat }\n',
  ).join('');
  await input.fill(original.replace('powers:\n', 'powers:\n' + powers));
  await click('Apply YAML');
  const table = page.getByRole('table', { name: 'Granted powers' });
  await table.waitFor({ timeout: 5000 });
  if ((await table.locator('tbody tr').count()) !== 12) throw Error('Expected one page of powers');
  await page.getByText('1–12 of 300', { exact: true }).waitFor({ timeout: 3000 });
  const search = page.getByRole('searchbox');
  await search.fill('camp 296');
  await page.getByRole('checkbox', { name: 'Rune 296' }).check();
  await search.fill('');
  await click('Next page');
  await page.getByLabel('Select this page').check();
  await click('Selected only (14)');
  await click('Possible rarities 2');
  await click('Granted powers 14');
  await click('Selected only (14)');
  await click('Next page');
  const chosen = await table.innerText();
  if (!chosen.includes('Rune 296') || !chosen.includes('Windstep'))
    throw Error('Selection lost across search or paging');
  await click('Starting loadout');
  await search.fill('Briar Shield');
  const shield = page.getByRole('checkbox', { name: 'Briar Shield' });
  await shield.uncheck();
  await shield.check();
  await click('Playtest');
  await page.locator('.hud').waitFor();
  await key('c');
  await click('Skills & feats');
  await page.getByRole('heading', { name: 'Rune 296' }).waitFor({ timeout: 5000 });
  await key('Escape');
  await key('Escape');
  await click('RPG');
  await click('YAML');
  await input.fill(original);
  await click('Apply YAML');
  return 'Verified paginated selection, starter inventory and power grants with 300 definitions';
}
