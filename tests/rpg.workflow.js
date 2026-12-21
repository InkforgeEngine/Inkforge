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

  // Table-first catalog view: double-click Duskblade row to open its two-zone sheet + live preview.
  const itemsTable = page.getByRole('table', { name: 'Items' });
  await itemsTable.waitFor({ timeout: 5000 });
  await itemsTable.getByText('Duskblade', { exact: true }).dblclick();

  // Verify live Item Tooltip preview renders Duskblade and its granted power Windstep.
  const preview = page.locator('.rpg-preview-pane');
  await preview.waitFor({ timeout: 5000 });
  const previewText = await preview.innerText();
  if (!previewText.includes('Duskblade') || !previewText.includes('Windstep')) {
    throw Error('Live tooltip preview missing expected Duskblade/Windstep content');
  }

  // Open searchable ResourcePicker for Granted powers (299 unassigned out of 300).
  await page.getByRole('button', { name: 'Add granted power' }).click({ timeout: 5000 });
  const picker = page.getByRole('dialog', { name: 'Add granted power' });
  await picker.waitFor({ timeout: 5000 });
  await picker.getByText('1–40 of 299', { exact: true }).waitFor({ timeout: 3000 });
  const pickerSearch = picker.getByRole('searchbox');
  await pickerSearch.fill('camp 296');
  await picker.getByRole('option', { name: /Rune 296/ }).click({ timeout: 5000 });

  // Verify Rune 296 appears both in the assigned chips and in the live tooltip preview.
  await page.locator('.rpg-assigned-chips').getByText('Rune 296', { exact: true }).waitFor({ timeout: 3000 });
  await preview.getByRole('button', { name: 'Rune 296' }).waitFor({ timeout: 3000 });

  // Jump to Rune 296? Test cross-reference click on Effects tab "Used by".
  await page.getByRole('tab', { name: /Effects/ }).click();
  await page.getByRole('table', { name: 'Effects' }).getByText('Keen', { exact: true }).dblclick();
  await page.locator('.rpg-used-by').getByRole('button', { name: /Duskblade/ }).click({ timeout: 5000 });
  await page.getByRole('heading', { name: 'Duskblade' }).waitFor({ timeout: 3000 });

  // Verify NPC archetype internal sub-tabs render cleanly.
  await page.getByRole('tab', { name: /NPC archetypes/ }).click();
  await page.getByRole('table', { name: 'NPC archetypes' }).getByText('Vale Guard', { exact: true }).dblclick();
  await page.getByRole('tab', { name: /AI & Personality/ }).click();
  await page.getByRole('slider', { name: 'courage bias' }).waitFor({ timeout: 3000 });
  await page.getByRole('tab', { name: /Loadout/ }).click();
  await page.getByRole('table', { name: 'NPC loadout' }).waitFor({ timeout: 3000 });

  // Unified single-table Starting loadout.
  await page.getByRole('tab', { name: /Starting loadout/ }).click();
  const loadout = page.getByRole('table', { name: 'Starting inventory' });
  await loadout.waitFor({ timeout: 5000 });
  await page.getByRole('searchbox').fill('Briar Shield');
  await page.getByRole('checkbox', { name: 'Equip Briar Shield' }).check();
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
  return 'Verified two-zone RPG sheet, live previews, assigned chips + ResourcePicker (300 powers), cross-references, NPC sub-tabs, and single-table loadout';
}
