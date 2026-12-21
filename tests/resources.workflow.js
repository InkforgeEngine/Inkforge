// Run through playwright-cli against a Vite dev server after building build/beacons.zip.
async (tab) => {
  const page = await tab
    .context()
    .browser()
    .newPage({ viewport: { width: 1360, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const click = (name) => page.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
  const remote = () =>
    page.evaluate(async () => {
      const { mountRemote, resources } = await import('/src/host.ts');
      const { publish } = await import('/src/resources/publication.ts');
      const identity = { id: 'trial:pack', revision: '1' };
      const asset = { id: 'trial:script', revision: '1' };
      const source = await publish(identity, [
        {
          ...asset,
          kind: 'script',
          audience: 'client',
          dependencies: [],
          data: new Blob(['return {}']),
        },
      ]);
      let calls = 0;
      await mountRemote(
        {
          catalog: async () => source.catalog,
          download: async (d) => {
            calls++;
            return source.read(d);
          },
        },
        identity,
      );
      if (calls) throw Error('Downloaded before selection');
      if ((await (await resources.read(asset)).text()) !== 'return {}') throw Error('Wrong payload');
      return calls;
    });
  try {
    await page.goto(tab.url());
    await page.locator('.hud').waitFor();
    await page.keyboard.press('Escape');
    await click('Settings');
    await page.getByRole('tab', { name: 'Online', exact: true }).click();
    const limit = page.getByLabel('Limit in MiB');
    await limit.fill('32');
    await click('Apply limit');
    await page.waitForFunction(
      () =>
        document.querySelector('.settings-dialog .confirm')?.disabled &&
        !document.querySelector('.settings-dialog [role=alert]'),
    );
    await click('Close settings');
    if ((await remote()) !== 1) throw Error('Expected one download');
    await page.reload();
    await page.locator('.hud').waitFor();
    await page.keyboard.press('Escape');
    await click('Settings');
    await page.getByRole('tab', { name: 'Online', exact: true }).click();
    if ((await limit.inputValue()) !== '32' || (await remote()) !== 0)
      throw Error('Cache persistence failed');
    await click('Clear cache');
    await page.getByText(/0 B used · 0 files/).waitFor({ timeout: 3000 });
    await click('Close settings');
    await page.keyboard.press('Escape');
    await click('Editor F2');
    await click('Library');
    await page.locator('input[accept=".zip"]').setInputFiles('build/beacons.zip');
    await page.locator('.catalog-item', { hasText: 'workshop:prefabs/beacon' }).click({ timeout: 5000 });
    await page.getByText('Place Trail beacon').waitFor({ timeout: 5000 });
    await page.mouse.click(680, 399);
    await click('End placement');
    await click('Lua');
    await page.getByLabel('Script resource', { exact: true }).selectOption('workshop:scripts/pulse');
    await page.getByLabel('Allow in playtest').check({ timeout: 4000 });
    await click('Playtest');
    await page.keyboard.press('Backquote');
    await page.getByText(/3 scripts/).waitFor({ timeout: 5000 });
    if (errors.length) throw Error(errors.join('\n'));
    return 'Cache reuse, eviction controls and ZIP playtest passed';
  } finally {
    await page.context().close();
  }
}
