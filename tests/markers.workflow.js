async (page) => {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click({ timeout: 4000 });
  const markers = page.locator('.world-markers');
  const start = markers.getByText('start', { exact: true });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.locator('.hud').waitFor();
  await page.keyboard.press('Escape');
  await click('Editor F2');
  await start.waitFor();

  // Single-click marker selects entity in Hierarchy (auto-expanding Spawns folder) and opens Inspector.
  await start.click();
  const chosenNodes = page.locator('.tree .node.chosen');
  if ((await chosenNodes.count()) !== 1) throw Error('Expected exactly one selected hierarchy row');
  const spawnKeyInput = page.getByLabel('Spawn key', { exact: true });
  if ((await spawnKeyInput.inputValue()) !== 'start') throw Error('Expected Inspector Spawn key = start');

  // Double-click West signal focuses viewport away from start.
  await click('West signal');
  await start.waitFor({ state: 'visible', timeout: 2000 });
  await button('West signal').dblclick();
  await start.waitFor({ state: 'hidden', timeout: 2000 });

  // Create a Spawn and Transfer directly from the Hierarchy header.
  await page.getByRole('button', { name: 'Create spawn', exact: true }).click();
  const gateInput = page.getByLabel('Spawn key', { exact: true });
  await gateInput.fill('Gate');
  await gateInput.blur();

  await page.getByRole('button', { name: 'Create transfer', exact: true }).click();
  const bridgeInput = page.getByLabel('Transfer key', { exact: true });
  await bridgeInput.fill('Bridge');
  await bridgeInput.blur();

  const gate = markers.getByText('Gate', { exact: true });
  const bridge = markers.getByText('Bridge', { exact: true });
  await gate.waitFor({ timeout: 2000 });
  await bridge.waitFor({ timeout: 2000 });
  const a = await gate.boundingBox();
  const b = await bridge.boundingBox();
  if (!a || !b || b.y + b.height > a.y) throw Error('Bad marker stacking');

  // Undo removes Bridge rename, redo restores it.
  await click('Undo (Ctrl Z)');
  await bridge.waitFor({ state: 'detached', timeout: 2000 });
  await click('Redo (Ctrl Y)');
  await bridge.waitFor({ timeout: 2000 });

  // Playtest hides editor markers, Escape restores them.
  await click('Playtest');
  await markers.waitFor({ state: 'detached', timeout: 2000 });
  await page.keyboard.press('Escape');
  await bridge.waitFor({ timeout: 2000 });

  if (errors.length) throw Error(errors.join(', '));
  return 'Unified spawns, transfers, hierarchy auto-expand, stacking, undo/redo, and playtest passed';
}
