const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');

const photo = { name: 'coffee.webp', mimeType: 'image/webp', buffer: require('node:fs').readFileSync('static/assets/photos/coffee-1.webp') };
const newUser = () => 'user-' + randomUUID().slice(0, 12);
async function openMobileEditor(page) {
  if (page.viewportSize().width <= 600 && !await page.locator('#editor-sheet').isVisible()) await page.locator('#open-editor').click();
}
async function signIn(page, username = newUser(), expectedSuccess = true) {
  await page.goto('/');
  await page.getByRole('link', {name: 'Sign in', exact: true}).click();
  await page.getByRole('textbox', {name: 'Username'}).fill(username);
  await page.getByRole('button', {name: 'Continue', exact: true}).click();
  if (expectedSuccess && !username.startsWith('bad-') && username !== 'expired-token') {
    await expect(page).toHaveURL(new RegExp('/' + username + '$'));
    await openMobileEditor(page);
    await expect(page.getByRole('form', {name: 'Gift editor'})).toBeVisible();
  }
  return username;
}
async function openSavedWishlists(page) {
  if (!await page.locator('.account-options').isVisible()) await page.locator('.account-avatar').click();
  await page.getByRole('button', {name: 'Saved wishlists', exact: true}).click();
}
async function addGift(page, title = 'Coffee grinder', withPhoto = false) {
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill(title);
  await page.getByRole('textbox', {name: 'Description', exact: true}).fill('First line\nSecond line');
  await page.getByRole('textbox', {name: 'Price', exact: true}).fill('12 000 ₽');
  for (const url of ['https://ozon.ru/product/test', 'https://wildberries.ru/catalog/test', 'https://market.yandex.ru/product/test', 'https://example.com/gift']) {
    await page.getByRole('textbox', {name: 'Link', exact: true}).fill(url);
    await page.getByRole('textbox', {name: 'Link', exact: true}).press('Enter');
  }
  if (withPhoto) await page.getByLabel('Photo', {exact: true}).setInputFiles(photo);
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('.gift').filter({has: page.getByRole('heading', {name: title, exact: true})})).toBeVisible();
  await expect(page.locator('#composer [type=submit]')).toBeEnabled();
  return page.locator('.gift').filter({has: page.getByRole('heading', {name: title, exact: true})});
}
async function reserve(page, name) {
  await page.getByRole('switch').first().click();
  await page.getByRole('textbox', {name: /Reserve gift|Release gift/}).fill(name);
  await page.getByRole('button', {name: 'Confirm', exact: true}).click();
  // aria-checked changes optimistically; enabled means the request has settled.
  await expect(page.getByRole('switch').first()).toBeEnabled();
}

test('OIDC login, empty list, reload, own list link and logout', async ({page}) => {
  const user = await signIn(page);
  await expect(page.locator('#empty')).toContainText('The list is empty');
  await page.reload();
  if (page.viewportSize().width <= 600) await expect(page.locator('#open-editor')).toBeVisible();
  else await expect(page.getByRole('form', {name: 'Gift editor'})).toBeVisible();
  await page.getByRole('button', {name: user, exact: true}).click();
  await expect(page.getByRole('link', {name: 'My wishlist'})).toHaveAttribute('href', '/' + user);
  await page.getByRole('button', {name: 'Log out', exact: true}).click();
  await expect(page).toHaveURL(`http://127.0.0.1:${process.env.E2E_PORT || 19421}/`);
  await expect(page.getByRole('link', {name: 'Sign in', exact: true})).toBeVisible();
  expect(await (await page.request.get('/api/me')).json()).toEqual({user: null});
});

test('create with photo, price and all link badges; zoom; edit; cancel; remove photo; delete', async ({page}) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await signIn(page);
  let gift = await addGift(page, 'Coffee grinder', true);
  await expect(gift.locator('.gift-price')).toHaveText('12 000 ₽');
  for (const name of ['Ozon', 'Wildberries', 'Yandex Market', 'example.com']) {
    await expect(gift.getByRole('link', {name, exact: true})).toHaveAttribute('target', '_blank');
  }
  await expect(gift.locator('.product-photo')).toHaveJSProperty('naturalWidth', 640);
  await gift.getByRole('button', {name: 'Enlarge photo: Coffee grinder'}).click();
  await expect(page.locator('body')).toHaveAttribute('data-hc-zoom-active', '');
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
  await page.reload();
  await page.getByRole('button', {name: 'Edit Coffee grinder', exact: true}).click();
  await expect(page.locator('#photo-preview')).toBeVisible();
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Unsaved');
  await page.getByRole('button', {name: 'Cancel', exact: true}).click();
  await expect(page.locator('#composer [name=title]')).toHaveValue('');
  await expect(page.getByRole('heading', {name: 'Coffee grinder', exact: true})).toBeVisible();
  await page.getByRole('button', {name: 'Edit Coffee grinder', exact: true}).click();
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Updated grinder');
  await page.locator('.photo-tile').first().hover();
  await page.getByRole('button', {name: 'Remove photo 1', exact: true}).click();
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Updated grinder', exact: true})).toBeVisible();
  await expect(page.locator('.gift .product-photo')).toHaveCount(0);
  await expect(page.locator('.gift')).toHaveCount(1);
  await page.getByRole('button', {name: 'Edit Updated grinder', exact: true}).click();
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', {name: 'Delete gift', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(1);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Delete gift', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(0);
  await expect(page.locator('#empty')).toContainText('The list is empty');
  expect(errors).toEqual([]);
});

test('guest reservation remembers the name but still requires confirmation on the next gift', async ({page}) => {
  const owner = await signIn(page);
  const itemIds = [];
  for (const title of ['First', 'Second']) {
    const response = await page.request.post('/api/wishlists/' + owner + '/items', {data: {title}});
    expect(response.ok()).toBe(true);
    itemIds.push((await response.json()).id);
  }
  await page.context().clearCookies(); await page.reload();
  let releaseResponse;
  const gate = new Promise(resolve => { releaseResponse = resolve; });
  let delayedResponses = 0;
  await page.route('**/api/items/' + itemIds[0] + '/reserve', async route => {
    expect(route.request().method()).toBe('POST');
    const response = await route.fetch();
    await gate;
    delayedResponses++;
    await route.fulfill({response});
  }, {times: 1});
  const first = page.getByRole('switch').first();
  try {
    // Submit without the settlement-waiting helper while this test holds the response.
    await first.click();
    await page.getByRole('textbox', {name: 'Reserve gift', exact: true}).fill('Maya');
    await page.getByRole('button', {name: 'Confirm', exact: true}).click();
    await expect(first).toHaveAttribute('aria-checked', 'true');
    await expect(first).toBeDisabled();
  } finally { releaseResponse(); }
  // The optimistic paint precedes acknowledgement and saving the guest name.
  await expect(first).toBeEnabled();
  expect(delayedResponses).toBe(1);
  await page.reload();
  await expect(first).toHaveAttribute('aria-checked', 'true');
  const second = page.getByRole('switch').nth(1);
  await second.click();
  await expect(page.getByRole('textbox', {name:'Reserve gift'})).toHaveValue('Maya');
  await expect(second).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', {name:'Confirm'}).click();
  await expect(second).toBeEnabled();
  await expect(second).toHaveAttribute('aria-checked', 'true');
});

test('public list, reservation/release with Unicode name and wrong-name protection', async ({page, browser}) => {
  const user = await signIn(page); await addGift(page);
  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  await guest.goto('/' + user);
  await expect(guest.getByRole('form', {name: 'Gift editor'})).toBeHidden();
  await expect(guest.getByRole('button', {name: /^Edit /})).toHaveCount(0);
  await reserve(guest, '  Маша Иванова  ');
  await expect(guest.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await guest.reload();
  await expect(guest.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await reserve(guest, 'Другой');
  await expect(guest.locator('#name-error')).toHaveText('The name does not match the reservation.');
  await expect(guest.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await guest.keyboard.press('Escape');
  await expect(guest.getByRole('dialog')).toBeHidden();
  await expect(guest.getByRole('switch')).toBeFocused();
  await reserve(guest, 'МАША ИВАНОВА');
  await expect(guest.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await guestContext.close();
});

test('other signed-in user cannot mutate a wishlist through UI or API', async ({page, browser}) => {
  const owner = await signIn(page); const gift = await addGift(page);
  const id = await gift.getAttribute('data-id');
  const otherContext = await browser.newContext(); const other = await otherContext.newPage();
  await signIn(other); await other.goto('/' + owner);
  await expect(other.getByRole('form', {name: 'Gift editor'})).toBeHidden();
  expect((await other.request.patch('/api/items/' + id, {data: {title: 'Intruder'}})).status()).toBe(403);
  expect((await other.request.delete('/api/items/' + id)).status()).toBe(403);
  expect((await other.request.post('/api/wishlists/' + owner + '/items', {data: {title: 'Intruder'}})).status()).toBe(403);
  expect((await other.request.post('/api/items/' + id + '/image', {multipart: {file: photo}})).status()).toBe(403);
  await page.reload(); await expect(page.getByRole('heading', {name: 'Coffee grinder', exact: true})).toBeVisible();
  await otherContext.close();
});

test('photo upload failure can be retried without creating a duplicate', async ({page}) => {
  await signIn(page);
  let attempts = 0;
  await page.route('**/api/items/*/images/*', async route => {
    if (++attempts === 1) await route.fulfill({status: 503, json: {detail: 'Storage down'}});
    else await route.continue();
  });
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Retry photo');
  await page.getByLabel('Photo', {exact: true}).setInputFiles(photo);
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('#composer-error')).toContainText('Gift saved, but the photo');
  await expect(page.getByRole('textbox', {name: 'Title', exact: true})).toHaveValue('Retry photo');
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(1);
  await expect(page.locator('.product-photo')).toBeVisible();
  expect(attempts).toBe(2);
});

test('network failure keeps editor data; repeated submit creates one item', async ({page}) => {
  await signIn(page);
  await page.route('**/api/wishlists/*/items', route => route.abort('failed'), {times: 1});
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Network retry');
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('#composer-error')).toContainText('Connection failed');
  await expect(page.getByRole('textbox', {name: 'Title', exact: true})).toHaveValue('Network retry');
  await page.route('**/api/wishlists/*/items', async route => { await new Promise(resolve => setTimeout(resolve, 250)); await route.continue(); });
  await page.locator('#composer').evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
  await expect(page.locator('.gift')).toHaveCount(1);
  await expect(page.locator('#composer [type=submit]')).toBeEnabled();
});

test('invalid links and invalid image show recoverable errors', async ({page}) => {
  await signIn(page);
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Validation');
  await page.getByRole('textbox', {name: 'Link', exact: true}).fill('javascript:alert(1)');
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('#notice')).toContainText('http://');
  await expect(page.locator('.gift')).toHaveCount(0);
  await page.getByRole('textbox', {name: 'Link', exact: true}).fill('');
  await page.getByLabel('Photo', {exact: true}).setInputFiles({name: 'fake.png', mimeType: 'image/png', buffer: Buffer.from('not an image')});
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('#composer-error')).toContainText('Gift saved, but the photo');
  await page.locator('.photo-tile').first().hover();
  await page.getByRole('button', {name: 'Remove photo 1', exact: true}).click();
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(1);
});

test('public list survives account API failure; list request can be retried; unknown list', async ({page}) => {
  const user = await signIn(page); await addGift(page);
  await page.context().clearCookies();
  await page.route('**/api/me', route => route.abort('failed'));
  await page.goto('/' + user);
  await expect(page.getByRole('heading', {name: 'Coffee grinder', exact: true})).toBeVisible();
  await page.route('**/api/wishlists/' + user, route => route.fulfill({status: 500, body: 'Unavailable'}), {times: 1});
  await page.reload();
  await expect(page.locator('#empty')).toContainText('Could not load');
  await page.getByRole('button', {name: 'Try again', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Coffee grinder', exact: true})).toBeVisible();
  await expect(page.locator('#empty')).toBeHidden();
  await page.goto('/does-not-exist-' + randomUUID());
  await expect(page.locator('#empty')).toHaveText('This wishlist does not exist yet.');
});

test('narrow viewport, long content, accessible controls and bounded reservation popover', async ({page}) => {
  await page.setViewportSize({width: 320, height: 568});
  await signIn(page);
  const title = 'A'.repeat(120);
  await addGift(page, title, true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const link of await page.locator('.gift a').all()) await expect(link).toHaveAttribute('aria-label', /.+/);
  await page.context().clearCookies(); await page.reload();
  await page.getByRole('switch').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const box = await page.getByRole('dialog').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(box.y).toBeGreaterThanOrEqual(0); expect(box.y + box.height).toBeLessThanOrEqual(568);
  await page.keyboard.press('Escape'); await expect(page.getByRole('switch')).toBeFocused();
});

test('XSS strings render as text, and unsafe API links are rejected', async ({page}) => {
  const user = await signIn(page);
  const title = '<img src=x onerror="window.__xss=1">';
  await addGift(page, title);
  await expect(page.getByRole('heading', {name: title, exact: true})).toBeVisible();
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  expect((await page.request.post('/api/wishlists/' + user + '/items', {data: {title: 'Unsafe', links: ['javascript:alert(1)']}})).status()).toBe(422);
});

for (const username of ['bad-signature', 'bad-nonce', 'bad-audience', 'bad-issuer', 'expired-token', 'bad-subject']) {
  test('OIDC rejects ' + username, async ({page}) => {
    await signIn(page, username);
    await expect(page.locator('body')).toContainText('Sign-in failed');
    expect(await (await page.request.get('/api/me')).json()).toEqual({user: null});
  });
}

test('a lost creation response is safe to retry after the server has saved the item', async ({page}) => {
  const user = await signIn(page);
  await page.route('**/api/wishlists/*/items', async route => {
    const saved = await route.fetch(); expect(saved.status()).toBe(200);
    await route.abort('failed');
  }, {times: 1});
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Lost response');
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('#composer-error')).toContainText('Connection failed');
  const before = await (await page.request.get('/api/wishlists/' + user)).json();
  expect(before.items).toHaveLength(1);
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(1);
  expect(await page.locator('.gift').getAttribute('data-id')).toBe(String(before.items[0].id));
});

test('reservation network error is retryable, and stale reservations report a conflict', async ({page}) => {
  await signIn(page); const gift = await addGift(page);
  const id = await gift.getAttribute('data-id');
  await page.context().clearCookies(); await page.reload();
  await page.route('**/api/items/*/reserve', route => route.abort('failed'), {times: 1});
  await reserve(page, 'Guest');
  await expect(page.locator('#name-error')).toContainText('Connection failed');
  await expect(page.getByRole('textbox', {name: 'Reserve gift', exact: true})).toHaveValue('Guest');
  expect((await page.request.post('/api/items/' + id + '/reserve', {data: {name: 'Other guest'}})).status()).toBe(200);
  await page.getByRole('button', {name: 'Confirm', exact: true}).click();
  await expect(page.locator('#name-error')).toContainText('already reserved');
  await page.keyboard.press('Escape'); await page.reload();
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
});

test('keyboard photo zoom works with reduced motion and immediate Escape', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'reduce'});
  await signIn(page); await addGift(page, 'Keyboard photo', true);
  const image = page.getByRole('button', {name: 'Enlarge photo: Keyboard photo'});
  await image.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
  await expect(image).toBeFocused();
});

test('OIDC rejects wrong state and callback replay, and shows a retry link', async ({page}) => {
  await page.goto('/login');
  const url = new URL(page.url());
  await page.goto('/login/callback?code=fake&state=' + url.searchParams.get('state') + '-wrong');
  await expect(page.locator('body')).toContainText('Sign-in failed');
  await expect(page.getByRole('link', {name: 'Try signing in again'})).toBeVisible();
  expect(await (await page.request.get('/api/me')).json()).toEqual({user: null});
  let callback;
  const capture = request => { if (new URL(request.url()).pathname === '/login/callback') callback = request.url(); };
  page.on('request', capture);
  await signIn(page);
  page.off('request', capture);
  expect(callback).toBeTruthy();
  await page.request.post('/logout');
  await page.goto(callback);
  await expect(page.locator('body')).toContainText('Sign-in failed');
  expect(await (await page.request.get('/api/me')).json()).toEqual({user: null});
});

test('case-insensitive username collision cannot take over the existing account', async ({page}) => {
  const user = await signIn(page); await addGift(page);
  await page.context().clearCookies();
  await signIn(page, user.toUpperCase(), false);
  await expect(page.locator('body')).toContainText('This username already belongs to another account');
  expect(await (await page.request.get('/api/me')).json()).toEqual({user: null});
  const data = await (await page.request.get('/api/wishlists/' + user)).json();
  expect(data.owner.username).toBe(user); expect(data.items).toHaveLength(1);
});


test('signed-in reservation toggle uses username without a name dialog and protects other reservations', async ({page, browser}) => {
  const owner = await signIn(page); const gift = await addGift(page);
  const id = await gift.getAttribute('data-id');
  const otherContext = await browser.newContext(); const other = await otherContext.newPage();
  const username = await signIn(other); await other.goto('/' + owner);
  const toggle = other.getByRole('switch');
  let reserveRequests = 0;
  await other.route('**/api/items/' + id + '/reserve', async route => {
    reserveRequests++;
    // The final reserve must reach the server before the owner reloads.
    if (reserveRequests === 2) await new Promise(resolve => setTimeout(resolve, 250));
    await route.continue();
  });
  const [response] = await Promise.all([
    other.waitForResponse(response => response.url().endsWith('/api/items/' + id + '/reserve')),
    toggle.click(),
  ]);
  expect(await response.json()).toEqual({reserved: true, name: username});
  await expect(other.getByRole('dialog')).toBeHidden();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await other.reload(); await toggle.click();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(other.getByRole('dialog')).toBeHidden();
  await toggle.click();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(reserveRequests).toBe(2);
  expect((await (await other.request.get('/api/wishlists/' + owner)).json()).items[0]).not.toHaveProperty('reserved_by');
  await page.reload();
  const details = page.getByRole('button', {name: /^Reservation details:/});
  if (await page.evaluate(() => matchMedia('(hover:hover)').matches)) await details.hover(); else await details.tap();
  await expect(page.getByRole('tooltip')).toHaveText('Reserved by ' + username);
  await page.keyboard.press('Escape'); await expect(page.getByRole('tooltip')).toBeHidden();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect((await page.request.post('/api/items/' + id + '/release', {data: {name: username}})).status()).toBe(403);
  await expect(details).toBeVisible();
  await otherContext.close();
});

test('a signed-in viewer cannot toggle another reservation even while offline', async ({page, browser}) => {
  const owner = await signIn(page); const gift = await addGift(page);
  const id = await gift.getAttribute('data-id');
  const visitor = await browser.newContext();
  try {
    expect((await visitor.request.post('/api/items/'+id+'/reserve', {data:{name:'Another guest'}})).ok()).toBe(true);
    const other = await visitor.newPage(); await signIn(other); await other.goto('/'+owner);
    const toggle = other.getByRole('switch'); await expect(toggle).toHaveAttribute('aria-checked','true');
    let posts = 0; other.on('request', r => { if (r.url().endsWith('/release')) posts++; });
    await visitor.setOffline(true); await toggle.click();
    await expect(other.locator('#notice')).toHaveText('This gift was reserved by someone else.');
    await expect(toggle).toHaveAttribute('aria-checked','true'); expect(posts).toBe(0);
  } finally { await visitor.close(); }
});

test('signed-in toggle updates before account lookup and POST completion and recovers from network failure without a dialog', async ({page}) => {
  const owner = await signIn(page); await addGift(page);
  await expect(page.getByRole('switch')).toBeDisabled();
  await page.context().clearCookies(); await signIn(page); await page.goto('/' + owner);
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  await page.route('**/api/me', async route => { await gate; await route.continue(); });
  await page.reload();
  await page.route('**/api/items/*/reserve', async route => { await gate; await route.abort('failed'); }, {times: 1});
  await page.getByRole('switch').click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  unblock();
  await expect(page.locator('#notice')).toContainText('Connection failed');
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('switch')).toBeEnabled();
  await page.getByRole('switch').click();
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('switch').click();
  await expect(page.getByRole('switch')).toBeEnabled();
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('multiple photos: append selections, drag order, individual remove, save/reload and cancel', async ({page}) => {
  await signIn(page);
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Gallery gift');
  await page.getByLabel('Photo', {exact: true}).setInputFiles([photo, {...photo, name: 'second.webp'}]);
  await expect(page.locator('.photo-tile')).toHaveCount(2);
  await page.getByLabel('Photo', {exact: true}).setInputFiles({...photo, name: 'third.webp'});
  await expect(page.locator('.photo-tile')).toHaveCount(3);
  await page.mouse.move(0, 0);
  await expect(page.locator('.photo-remove').first()).toHaveCSS('opacity', await page.evaluate(() => matchMedia('(hover:none)').matches) ? '1' : '0');
  await page.locator('.photo-tile').first().hover();
  await expect(page.locator('.photo-remove').first()).toHaveCSS('opacity', '1');
  await expect(page.locator('.photo-tile button')).toHaveCount(3);
  const original = await page.locator('.photo-tile').evaluateAll(tiles => tiles.map(tile => tile.dataset.photoId));
  await page.locator('.photo-tile').first().dragTo(page.locator('.photo-tile').nth(2));
  const initial = await page.locator('.photo-tile').evaluateAll(tiles => tiles.map(tile => tile.dataset.photoId));
  expect(initial).not.toEqual(original);
  await expect(page.locator('.photo-handle,.photo-moves,#remove-photo')).toHaveCount(0);
  await expect(page.locator('.photo-tile').first()).toHaveCSS('cursor', 'grab');
  await expect(page.locator('.photo-remove svg')).toHaveCount(3);
  await page.locator('.photo-tile').first().dragTo(page.locator('.photo-tile').nth(2));
  const order = await page.locator('.photo-tile').evaluateAll(tiles => tiles.map(tile => tile.dataset.photoId));
  await page.locator('.photo-tile').nth(2).hover();
  await page.getByRole('button', {name: 'Remove photo 3', exact: true}).click();
  await expect(page.locator('.photo-tile')).toHaveCount(2);
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('.gift .product-photo')).toHaveCount(1);
  await expect(page.locator('.gift .photo-story-bars span')).toHaveCount(2);
  const user = (await (await page.request.get('/api/me')).json()).user.username;
  let item = (await (await page.request.get('/api/wishlists/' + user)).json()).items[0];
  expect(item.photos.map(photo => photo.id)).toEqual(order.slice(0, 2));
  expect(item.image).toBe(item.photos[0].url);
  await page.reload();
  await page.getByRole('button', {name: 'Edit Gallery gift', exact: true}).click();
  await expect(page.locator('.photo-tile')).toHaveCount(2);
  await page.locator('.photo-tile').nth(1).dragTo(page.locator('.photo-tile').first());
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#composer [type=submit]')).toHaveText('Add');
  item = (await (await page.request.get('/api/wishlists/' + user)).json()).items[0];
  expect(item.photos.map(photo => photo.id)).toEqual(order.slice(0, 2).reverse());
  await page.getByRole('button', {name: 'Edit Gallery gift', exact: true}).click();
  await page.locator('.photo-tile').first().hover();
  await page.getByRole('button', {name: 'Remove photo 1', exact: true}).click();
  await page.getByRole('button', {name: 'Cancel', exact: true}).click();
  await expect(page.locator('.gift .product-photo')).toHaveCount(1);
  await expect(page.locator('.gift .photo-story-bars span')).toHaveCount(2);
  await page.getByRole('button', {name: 'Edit Gallery gift', exact: true}).click();
  await page.locator('.photo-tile').first().hover();
  await page.getByRole('button', {name: 'Remove photo 1', exact: true}).click();
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('.gift .product-photo')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('.gift .product-photo')).toHaveCount(1);
});

test('partial multi-photo upload with a lost response retries without duplicates or reuploading saved photos', async ({page}) => {
  await signIn(page);
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Retry gallery');
  await page.getByLabel('Photo', {exact: true}).setInputFiles([photo, {...photo, name: 'second.webp'}]);
  let attempts = 0, firstUpload;
  await page.route('**/api/items/*/images/*', async route => {
    attempts++;
    if (attempts === 1) {
      const url = route.request().url();
      firstUpload = page.waitForResponse(response => response.url() === url && response.request().method() === 'PUT');
      await route.continue();
    } else if (attempts === 2) {
      // Commit via the isolated request context, then lose the browser response.
      // WebKit does not reliably expose intercepted multipart bodies to route.fetch().
      expect((await page.request.put(route.request().url(), {multipart: {file: photo}})).status()).toBe(200);
      // This scenario requires both writes to commit before the client aborts siblings.
      expect((await firstUpload).status()).toBe(200);
      await route.abort('failed');
    }
    else await route.continue();
  });
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('#composer-error')).toContainText('Connection failed');
  const user = (await (await page.request.get('/api/me')).json()).user.username;
  const before = (await (await page.request.get('/api/wishlists/' + user)).json()).items[0];
  expect(before.photos).toHaveLength(2);
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('.gift .product-photo')).toHaveCount(1);
  await expect(page.locator('.gift .photo-story-bars span')).toHaveCount(2);
  expect(attempts).toBe(2);
  const after = (await (await page.request.get('/api/wishlists/' + user)).json()).items;
  expect(after).toHaveLength(1);
  expect([...after[0].photos].sort((a, b) => a.id.localeCompare(b.id))).toEqual([...before.photos].sort((a, b) => a.id.localeCompare(b.id)));
});

test('marketplace photo stories fill the row, track hover zones, loop and zoom the selected photo', async ({page}) => {
  const username = await signIn(page);
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Photo stories');
  await page.getByRole('textbox', {name: 'Description', exact: true}).fill('A long description\n'.repeat(15));
  await page.getByLabel('Photo', {exact: true}).setInputFiles([photo, {...photo, name: 'second.webp'}, {...photo, name: 'third.webp'}]);
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  const drawing = page.locator('.gift .drawing');
  const image = drawing.locator('.product-photo');
  await expect(image).toBeVisible();
  await expect(drawing.locator('.product-photo')).toHaveCount(1);
  await expect(drawing.locator('.photo-story-bars span')).toHaveCount(3);
  const dimensions = await page.locator('.gift').evaluate(gift => ({
    mobile: matchMedia('(max-width:600px)').matches,
    width: gift.querySelector('.drawing').getBoundingClientRect().width,
    drawing: gift.querySelector('.drawing').getBoundingClientRect().height,
    image: gift.querySelector('.product-photo').getBoundingClientRect().height,
    content: gift.querySelector('.gift-content').getBoundingClientRect().height,
    overflow: document.documentElement.scrollWidth > innerWidth,
  }));
  if (dimensions.mobile) expect(dimensions.drawing).toBeCloseTo(dimensions.width * 9 / 16, 0);
  else expect(dimensions.drawing).toBeGreaterThanOrEqual(dimensions.content - 1);
  expect(dimensions.image).toBeCloseTo(dimensions.drawing, 0);
  expect(dimensions.overflow).toBe(false);
  const photos = (await (await page.request.get('/api/wishlists/' + username)).json()).items[0].photos;
  const box = await drawing.boundingBox();
  for (const [index, fraction] of [[0, .1], [1, .5], [2, .9], [0, .1]]) {
    await page.mouse.move(box.x + box.width * fraction, box.y + 25);
    await expect(drawing).toHaveAttribute('data-photo-index', String(index));
    await expect(image).toHaveAttribute('src', photos[index].url);
    await expect(drawing.locator('.photo-story-bars .active')).toHaveCount(1);
    await expect(drawing.locator('.photo-story-bars')).toHaveCSS('opacity', '1');
  }
  await image.focus(); await image.press('ArrowLeft');
  await expect(drawing).toHaveAttribute('data-photo-index', '2');
  await image.press('ArrowRight');
  await expect(drawing).toHaveAttribute('data-photo-index', '0');
  await drawing.dispatchEvent('pointerdown', {pointerType: 'touch', clientX: box.x + box.width - 2});
  await drawing.dispatchEvent('pointerup', {pointerType: 'touch', clientX: box.x + 2});
  await expect(drawing).toHaveAttribute('data-photo-index', '1');
  await image.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-hc-zoom-active', '');
  await expect(page.locator('.medium-zoom-image--opened')).toHaveAttribute('src', photos[1].url);
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
});

test('owner deletes directly next to the pencil; guests cannot; cancellation and network retry are safe', async ({page, browser}) => {
  const username = await signIn(page); await addGift(page, 'Delete directly');
  const titleRow = page.locator('.gift-title');
  await expect(titleRow.getByRole('button', {name: 'Edit Delete directly', exact: true})).toBeVisible();
  const remove = titleRow.getByRole('button', {name: 'Delete Delete directly', exact: true});
  await expect(remove).toBeVisible();
  const guestContext = await browser.newContext(); const guest = await guestContext.newPage();
  await guest.goto('/' + username);
  await expect(guest.locator('.gift-title button')).toHaveCount(0);
  await guestContext.close();
  page.once('dialog', dialog => dialog.dismiss()); await remove.click();
  await expect(page.locator('.gift')).toHaveCount(1);
  await page.route('**/api/items/*', route => route.request().method() === 'DELETE' ? route.abort('failed') : route.continue(), {times: 1});
  page.once('dialog', dialog => dialog.accept()); await remove.click();
  await expect(page.locator('#notice')).toContainText('Could not delete');
  await expect(page.locator('.gift')).toHaveCount(1);
  page.once('dialog', dialog => dialog.accept()); await remove.click();
  await expect(page.locator('.gift')).toHaveCount(0);
  await page.reload(); await expect(page.locator('.gift')).toHaveCount(0);
});

test('card-shaped composer aligns with saved cards, plus opens picker, drop appends miniatures and narrow layout fits', async ({page}) => {
  await signIn(page); await addGift(page, 'Layout reference', true); await openMobileEditor(page);
  await expect(page.locator('#composer .photo-field')).toHaveCSS('border-top-style', 'dashed');
  const halves = await page.locator('.photo-field').evaluate(container => {
    const box = container.getBoundingClientRect();
    const top = container.querySelector('#choose-photos').getBoundingClientRect();
    const bottom = container.querySelector('#paste-photos').getBoundingClientRect();
    return {width: box.width, height: box.height, topWidth: top.width, bottomWidth: bottom.width,
      leftInset: top.left - box.left, rightInset: box.right - bottom.right,
      topHeight: top.height, bottomHeight: bottom.height, gap: bottom.top - top.bottom};
  });
  expect(halves.topWidth).toBeCloseTo(halves.width - 2, 1);
  expect(halves.bottomWidth).toBeCloseTo(halves.width - 2, 1);
  expect(halves.leftInset).toBeCloseTo(1, 1); expect(halves.rightInset).toBeCloseTo(1, 1);
  expect(halves.topHeight).toBeCloseTo((halves.height - 2) / 2, 1);
  expect(halves.bottomHeight).toBeCloseTo(halves.topHeight, 1); expect(halves.gap).toBe(0);
  if (await page.evaluate(() => matchMedia('(hover:hover)').matches)) {
    await page.locator('#choose-photos').hover();
    await expect(page.locator('.photo-field')).toHaveCSS('background-color', 'rgb(250, 250, 250)');
    await expect(page.locator('#choose-photos')).toHaveCSS('background-color', 'rgb(238, 238, 238)');
    await expect(page.locator('#paste-photos')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.locator('#paste-photos').hover();
    await expect(page.locator('.photo-field')).toHaveCSS('background-color', 'rgb(250, 250, 250)');
    await expect(page.locator('#paste-photos')).toHaveCSS('background-color', 'rgb(238, 238, 238)');
    await expect(page.locator('#choose-photos')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }

  await expect(page.locator('#composer .photo-plus')).toHaveText('+');
  await expect(page.locator('#composer [role=switch]')).toHaveCount(0);
  await expect(page.getByRole('textbox', {name: 'Title', exact: true})).toHaveAttribute('placeholder', 'Title');
  await expect(page.getByRole('textbox', {name: 'Price', exact: true})).toHaveAttribute('placeholder', 'Price');
  await expect(page.getByRole('textbox', {name: 'Description', exact: true})).toHaveAttribute('placeholder', 'Description');
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', {name: 'Add photos from files', exact: true}).click()]);
  await picker.setFiles(photo);
  await expect(page.locator('.photo-tile')).toHaveCount(1);
  const transfer = await page.evaluateHandle(base64 => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'dropped.webp', {type: 'image/webp'}));
    return transfer;
  }, photo.buffer.toString('base64'));
  await page.locator('.photo-field').dispatchEvent('drop', {dataTransfer: transfer});
  await transfer.dispose();
  await expect(page.locator('.photo-tile')).toHaveCount(2);
  for (const width of [page.viewportSize().width, 320, 375, 480, 600, 768]) {
    await page.setViewportSize({width, height: 900});
    await expect(page.locator(width <= 600 ? '#editor-sheet > #composer' : 'main > #composer')).toHaveCount(1);
    await openMobileEditor(page);
    const layout = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      return {
        editorPhoto: rect('.composer-media').left, savedPhoto: rect('.gift .drawing').left,
        savedRight: rect('.gift').right, photoRight: rect('.gift .drawing').right,
        editorText: rect('.composer-content').left, savedText: rect('.gift-content').left,
        add: rect('.composer-actions').left, toggle: rect('.reservation-control').left,
        photosTop: rect('#photo-previews').top, dropBottom: rect('.photo-field').bottom,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    if (width > 600) expect(layout.editorPhoto).toBeCloseTo(layout.savedPhoto, 0);
    if (width <= 600) {
      expect(layout.savedText).toBeCloseTo(layout.savedPhoto, 0);
      expect(layout.photoRight).toBeCloseTo(layout.savedRight, 0);
    } else {
      expect(layout.editorText).toBeCloseTo(layout.savedText, 0);
      expect(layout.add).toBeCloseTo(layout.toggle, 0);
    }
    expect(layout.photosTop).toBeGreaterThanOrEqual(layout.dropBottom);
    expect(layout.overflow).toBe(false);
  }
});

test('photo, title and actions share the top edge in editor and saved cards, including focus and mobile', async ({page}) => {
  await signIn(page); await addGift(page, 'Top edges', true);
  await expect(page.locator('#photo-help,.photo-help')).toHaveCount(0);
  for (const width of [page.viewportSize().width, 320, 375, 480, 600, 768]) {
    await page.setViewportSize({width, height: 900});
    await expect(page.locator(width <= 600 ? '#editor-sheet > #composer' : 'main > #composer')).toHaveCount(1);
    await openMobileEditor(page);
    await page.getByRole('textbox', {name: 'Title', exact: true}).focus();
    const edges = await page.evaluate(() => {
      const top = selector => document.querySelector(selector).getBoundingClientRect().top;
      return {
        editor: ['.photo-field', '#composer [name=title]', '.composer-actions button[type=submit]'].map(top),
        saved: ['.gift .drawing', '.gift h2', '.gift .reservation-switch', '.gift .order-handle', '.gift .edit-item', '.gift .archive-item', '.gift .delete-item'].map(top),
        underline: getComputedStyle(document.querySelector('#composer [name=title]')).borderBottomColor,
        overflow: document.documentElement.scrollWidth > innerWidth,
      };
    });
    if (width <= 600) expect(edges.editor[0]).toBeLessThan(edges.editor[1]);
    else expect(Math.max(...edges.editor) - Math.min(...edges.editor)).toBeLessThan(1);
    if (width <= 600) expect(edges.saved.shift()).toBeLessThan(edges.saved[0]);
    expect(Math.max(...edges.saved) - Math.min(...edges.saved)).toBeLessThan(1);
    expect(edges.underline).toBe('rgb(119, 119, 119)');
    expect(edges.overflow).toBe(false);
  }
});

test('Enter turns links into left badges, narrows input, edits/removes and preserves links across save/reload', async ({page}) => {
  const username = await signIn(page);
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Link badges');
  const input = page.getByRole('textbox', {name: 'Link', exact: true});
  const description = await page.locator('[name=description]').boundingBox();
  const empty = await input.boundingBox(), plus = await page.locator('#add-link').boundingBox();
  expect(empty.x).toBeCloseTo(description.x, 0);
  expect(plus.x + plus.width).toBeCloseTo(description.x + description.width, 0);
  const before = empty.width;
  await input.fill('https://ozon.ru/product/one');
  const mobile = page.viewportSize().width <= 600;
  if (mobile) await page.locator('#add-link').click(); else await input.press('Enter');
  await expect(page.locator('#link-badges button')).toHaveCount(1);
  await expect(input).toHaveValue('');
  if (!mobile) expect((await input.boundingBox()).width).toBeLessThan(before);
  const afterOne = (await input.boundingBox()).width;
  await input.fill('https://example.com/two'); await input.press('Enter');
  await expect(page.locator('#link-badges button')).toHaveCount(2);
  if (!mobile) expect((await input.boundingBox()).width).toBeLessThan(afterOne);
  const inputRect = await input.boundingBox(); const badgeRect = await page.locator('#link-badges').boundingBox();
  expect((await page.locator('#link-badges button').first().boundingBox()).x).toBeCloseTo(description.x, 0);
  if (mobile) expect(badgeRect.y + badgeRect.height).toBeLessThanOrEqual(inputRect.y);
  else expect(badgeRect.x + badgeRect.width).toBeLessThanOrEqual(inputRect.x);
  await expect(page.locator('.gift')).toHaveCount(0);
  await input.fill('https://example.com/two'); await input.press('Enter');
  await expect(page.locator('#link-badges button')).toHaveCount(2);
  await input.fill('javascript:alert(1)'); await input.press('Enter');
  await expect(page.locator('#notice')).toContainText('http://');
  await expect(page.locator('#link-badges button')).toHaveCount(2);
  await input.fill('');
  await page.getByRole('button', {name: 'Edit link https://ozon.ru/product/one', exact: true}).click();
  await expect(input).toHaveValue('https://ozon.ru/product/one');
  await input.fill('https://ozon.ru/product/changed'); await input.press('Enter');
  await page.getByRole('button', {name: 'Edit link https://example.com/two', exact: true}).focus();
  await page.keyboard.press('Delete');
  await expect(page.locator('#link-badges button')).toHaveCount(1);
  await input.fill('https://example.com/three');
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(1);
  let item = (await (await page.request.get('/api/wishlists/' + username)).json()).items[0];
  expect(item.links).toEqual(['https://ozon.ru/product/changed', 'https://example.com/three']);
  await page.reload(); await page.getByRole('button', {name: 'Edit Link badges', exact: true}).click();
  await expect(page.locator('#link-badges button')).toHaveCount(2);
  await input.press('Backspace');
  await expect(input).toHaveValue('https://example.com/three');
  await input.fill('');
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#composer [type=submit]')).toHaveText('Add');
  item = (await (await page.request.get('/api/wishlists/' + username)).json()).items[0];
  expect(item.links).toEqual(['https://ozon.ru/product/changed']);
});

test('editing many photos has visible progress and elapsed time; over 20 photos and over 9 MB save successfully', async ({page}) => {
  const username = await signIn(page); await addGift(page, 'Progress gallery', true);
  await page.getByRole('button', {name: 'Edit Progress gallery', exact: true}).click();
  const files = Array.from({length: 26}, (_, index) => ({...photo, name: 'photo-' + index + '.webp'}));
  files[25] = {...photo, name: 'large.webp', buffer: Buffer.concat([photo.buffer, Buffer.alloc(9_000_001)])};
  await page.getByLabel('Photo', {exact: true}).setInputFiles(files);
  await expect(page.locator('.photo-tile')).toHaveCount(27);
  let release; const gate = new Promise(resolve => { release = resolve; });
  let activeRequests = 0;
  await page.route('**/api/items/*/images/*', async route => { activeRequests++; await gate; await route.continue(); });
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#save-progress')).toBeVisible();
  await expect(page.locator('#save-progress')).toBeInViewport();
  await expect(page.locator('#composer')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#composer [type=submit]')).toHaveText('Saving…');
  await expect(page.locator('#save-status')).toContainText('0 of 26');
  if (page.viewportSize().width <= 600) await page.getByRole('button', {name:'Upload details'}).click();
  await expect(page.locator('#save-elapsed')).toHaveText(/Elapsed 0:0[1-9]/);
  await expect.poll(() => activeRequests).toBe(26);
  await expect(page.getByRole('button', {name: 'Stop saving', exact: true})).toBeEnabled();
  release();
  await expect(page.locator('#save-progress')).toBeHidden({timeout: 20000});
  await expect(page.locator('#notice')).toBeEmpty();
  await expect(page.locator('#composer [type=submit]')).toBeEnabled();
  const items = (await (await page.request.get('/api/wishlists/' + username)).json()).items;
  expect(items).toHaveLength(1); expect(items[0].photos).toHaveLength(27);
});

test('editing upload can be stopped and resumed without losing selected files or duplicating the gift', async ({page}) => {
  const username = await signIn(page); await addGift(page, 'Stop gallery', true);
  await page.getByRole('button', {name: 'Edit Stop gallery', exact: true}).click();
  await page.getByLabel('Photo', {exact: true}).setInputFiles(Array.from({length: 4}, (_, index) => ({...photo, name: 'pending-' + index + '.webp'})));
  let release; const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/items/*/images/*', async route => { await gate; await route.continue().catch(() => {}); });
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#save-status')).toContainText('0 of 4');
  await expect(page.locator('.save-spinner')).toBeVisible();
  if (page.viewportSize().width <= 600) await page.getByRole('button', {name:'Upload details'}).click();
  await page.getByRole('button', {name: 'Stop saving', exact: true}).click();
  await expect(page.locator('#save-status')).toHaveText('Saving stopped');
  await expect(page.locator('.save-spinner')).toBeHidden();
  await expect(page.locator('#composer [type=submit]')).toHaveText('Save');
  await expect(page.locator('#composer [type=submit]')).toBeEnabled();
  await expect(page.locator('.photo-tile')).toHaveCount(5);
  await expect(page.getByRole('textbox', {name: 'Title', exact: true})).toHaveValue('Stop gallery');
  release(); await page.unroute('**/api/items/*/images/*');
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#save-progress')).toBeHidden();
  const items = (await (await page.request.get('/api/wishlists/' + username)).json()).items;
  expect(items).toHaveLength(1); expect(items[0].photos).toHaveLength(5);
});

test('split picker reads clipboard images, blocks Save while reading, and saves pasted images when editing', async ({page}) => {
  const username = await signIn(page); await addGift(page, 'Clipboard gallery', true);
  await page.getByRole('button', {name: 'Edit Clipboard gallery', exact: true}).click();
  let pickerOpened = false; page.on('filechooser', () => { pickerOpened = true; });
  await page.evaluate(base64 => {
    const blob = new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], {type: 'image/webp'});
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {read: () => new Promise(resolve => {
      window.finishClipboardRead = () => resolve([{types: ['text/plain'], getType: async () => new Blob(['text'])}, {types: ['image/webp'], getType: async () => blob}]);
    })}});
  }, photo.buffer.toString('base64'));
  await page.getByRole('button', {name: 'Paste image from clipboard', exact: true}).click();
  await expect(page.locator('#photo-input-status')).toHaveText('Reading clipboard…');
  await expect(page.locator('#paste-photos')).toHaveAttribute('aria-busy', 'true');
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#photo-input-status')).toContainText('Please wait');
  await expect(page.locator('#save-progress')).toBeHidden();
  await page.evaluate(() => window.finishClipboardRead());
  await expect(page.locator('.photo-tile')).toHaveCount(2);
  await expect(page.locator('#photo-input-status')).toHaveText('Image added from clipboard.');
  expect(pickerOpened).toBe(false);
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#composer [type=submit]')).toHaveText('Add');
  const item = (await (await page.request.get('/api/wishlists/' + username)).json()).items[0];
  expect(item.photos).toHaveLength(2);
});

test('clipboard denial, empty and unsupported APIs explain fallback; native image paste works without permission', async ({page}) => {
  await signIn(page);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {read: async () => { throw new DOMException('Denied', 'NotAllowedError'); }}}));
  const paste = page.getByRole('button', {name: 'Paste image from clipboard', exact: true});
  await paste.click();
  await expect(page.locator('#photo-input-status')).toContainText('Press Ctrl+V');
  await expect(paste).toBeEnabled();
  await page.evaluate(() => { navigator.clipboard.read = async () => [{types: ['text/plain']}]; });
  await paste.click(); await expect(page.locator('#photo-input-status')).toContainText('No image');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable: true, value: undefined}));
  await paste.click(); await expect(page.locator('#photo-input-status')).toContainText('unavailable');
  const transfer = await page.evaluateHandle(base64 => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'pasted.webp', {type: 'image/webp'}));
    return data;
  }, photo.buffer.toString('base64'));
  await paste.focus(); await paste.evaluate((element, data) => {
    // Firefox does not retain clipboardData supplied to a synthetic ClipboardEvent.
    const event = new Event('paste', {bubbles: true, cancelable: true});
    Object.defineProperty(event, 'clipboardData', {value: data}); element.dispatchEvent(event);
  }, transfer);
  await transfer.dispose();
  await expect(page.locator('.photo-tile')).toHaveCount(1);
  await expect(page.locator('#photo-input-status')).toHaveText('Image pasted.');
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Native paste');
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('.gift .product-photo')).toHaveCount(1);
});

test('clipboard completion after Cancel does not add photos to a different draft', async ({page}) => {
  await signIn(page); await addGift(page, 'Cancel clipboard');
  await page.getByRole('button', {name: 'Edit Cancel clipboard', exact: true}).click();
  await page.evaluate(base64 => {
    const blob = new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], {type: 'image/webp'});
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {read: () => new Promise(resolve => {
      window.finishClipboardRead = () => resolve([{types: ['image/webp'], getType: async () => blob}]);
    })}});
  }, photo.buffer.toString('base64'));
  await page.getByRole('button', {name: 'Paste image from clipboard', exact: true}).click();
  await page.getByRole('button', {name: 'Cancel', exact: true}).click();
  await page.evaluate(() => window.finishClipboardRead());
  await expect(page.locator('#paste-photos')).toBeEnabled();
  await expect(page.locator('.photo-tile')).toHaveCount(0);
  await expect(page.locator('#composer [name=title]')).toHaveValue('');
});

test('title-only edit with 13 photos sends one PATCH, no gallery writes or reload, and uses a floating success island', async ({page}) => {
  const username = await signIn(page);
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Thirteen photos');
  await page.getByLabel('Photo', {exact: true}).setInputFiles(Array.from({length:13}, (_, i) => ({...photo, name: 'photo-' + i + '.webp'})));
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  await expect(page.locator('.gift')).toHaveCount(1);
  await page.getByRole('button', {name: 'Edit Thirteen photos', exact: true}).click();
  const requests = []; page.on('request', request => { if (request.url().includes('/api/') && !request.url().includes('/telemetry/')) requests.push({url: new URL(request.url()).pathname, method: request.method()}); });
  let release; const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/items/*', async route => { if (route.request().method() === 'PATCH') await gate; await route.continue(); });
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Only title changed');
  await page.getByRole('button', {name: 'Save', exact: true}).click();
  await expect(page.locator('#save-progress')).toHaveCSS('position', 'fixed');
  const island = await page.locator('#save-progress').boundingBox(); const viewport = page.viewportSize();
  if (viewport.width <= 600) {
    await expect.poll(async () => Math.abs((await page.locator('#save-progress').boundingBox()).y - 10)).toBeLessThan(1);
    expect(island.x + island.width / 2).toBeCloseTo(viewport.width / 2, 0);
  } else expect(island.y + island.height / 2).toBeCloseTo(viewport.height / 2, 0);
  await expect(page.locator('#save-status')).not.toContainText('gallery');
  release();
  await expect(page.locator('#save-progress')).toHaveAttribute('data-state', 'success');
  await expect(page.locator('.save-check')).toBeVisible();
  await expect(page.locator('#save-progress')).toBeHidden();
  await expect(page.locator('.gift')).toHaveCount(1);
  await expect(page.getByRole('button', {name: 'Edit Only title changed', exact: true})).toBeVisible();
  expect(requests).toHaveLength(1); expect(requests[0].method).toBe('PATCH'); expect(requests[0].url).not.toContain('/images');
  await expect(page.locator('#notice')).toBeEmpty();
  const item = (await (await page.request.get('/api/wishlists/' + username)).json()).items[0]; expect(item.photos).toHaveLength(13);
});

test('browser telemetry propagates traceparent and exports only allowlisted content-free spans', async ({page}) => {
  await signIn(page);
  const batches = [];
  await page.route('**/api/telemetry/traces', async route => { batches.push(route.request().postDataJSON()); await route.continue(); });
  let traceparent;
  page.on('request', request => { if (request.method() === 'POST' && /\/api\/wishlists\/[^/]+\/items$/.test(new URL(request.url()).pathname)) traceparent = request.headers()['traceparent']; });
  await addGift(page, 'PRIVATE-TITLE-MUST-NOT-BE-TRACED', true);
  await expect.poll(() => batches.flatMap(batch => batch.spans).some(span => span.name === 'browser.save')).toBe(true);
  expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const data = JSON.stringify(batches);
  expect(data).not.toContain('PRIVATE-TITLE'); expect(data).not.toContain('clipboard-'); expect(data).not.toContain('test.webp');
  const spans = batches.flatMap(batch => batch.spans);
  const save = spans.find(span => span.name === 'browser.save');
  expect(spans.some(span => span.name === 'browser.fetch' && span.parent_id === save.span_id)).toBe(true);
  expect(spans.some(span => span.name === 'browser.upload' && span.trace_id === save.trace_id)).toBe(true);
});

test('zoom reveals the full portrait and landscape originals and restores the cropped gallery', async ({page}) => {
  await signIn(page);
  const files = [];
  for (const [width, height] of [[240, 960], [1200, 300]]) {
    const data = await page.evaluate(([width, height]) => {
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#eee'; ctx.fillRect(0, 0, width, height);
      for (const [color, x, y] of [['red', 0, 0], ['blue', width - 30, height - 30]]) {
        ctx.fillStyle = color; ctx.fillRect(x, y, 30, 30);
      }
      return canvas.toDataURL('image/png').split(',')[1];
    }, [width, height]);
    files.push({name: `${width}x${height}.png`, mimeType: 'image/png', buffer: Buffer.from(data, 'base64')});
  }
  await page.getByRole('textbox', {name: 'Title', exact: true}).fill('Original proportions');
  await page.getByLabel('Photo', {exact: true}).setInputFiles(files);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let requests = 0, secondStarted;
  const secondLoading = new Promise(resolve => { secondStarted = resolve; });
  await page.route('**/media/**', async route => {
    if (++requests === 2) { secondStarted(); await gate; }
    await route.continue();
  });
  await page.getByRole('button', {name: 'Add', exact: true}).click();
  const image = page.locator('.gift .product-photo');
  await expect(image).toBeVisible();
  const frameBefore = await page.locator('.gift .drawing').boundingBox();
  for (const [index, ratio] of [[0, .25], [1, 4]]) {
    if (index) {
      // Background preloading is already in flight, but a selected unfinished
      // slide must show loading, never the previous bitmap.
      await secondLoading;
      await image.focus(); await image.press('ArrowRight');
      await expect(image).toBeHidden();
      await expect(page.locator('.photo-load-status')).toHaveText('Loading photo…');
      await expect(page.locator('.medium-zoom-image--opened')).toHaveCount(0);
      await page.keyboard.press('Escape');
      release();
      await expect.poll(() => image.evaluate(img => img.naturalWidth / img.naturalHeight)).toBe(ratio);
      await expect(page.locator('.medium-zoom-image--opened')).toHaveCount(0);
      await page.unroute('**/media/**');
    }
    await expect.poll(() => image.evaluate(img => img.naturalWidth / img.naturalHeight)).toBe(ratio);
    await expect(image).toHaveCSS('object-fit', page.viewportSize().width <= 600 ? 'contain' : 'cover');
    // The preview frame and original have different proportions; zoom uses the original.
    const cropped = await image.boundingBox();
    expect(Math.abs(cropped.width / cropped.height - ratio)).toBeGreaterThan(.1);
    if (index) await image.press('Enter');
    else await image.click({position: {x: 5, y: 5}});
    const opened = page.locator('.medium-zoom-image--opened');
    await expect(opened).toBeVisible();
    await expect(opened).toHaveCSS('object-fit', 'contain');
    await expect.poll(async () => {
      const box = await opened.boundingBox();
      return Math.abs(box.width / box.height - ratio);
    }).toBeLessThan(.01);
    await expect.poll(async () => {
      const box = await opened.boundingBox(), viewport = page.viewportSize();
      return box.x >= 24 && box.y >= 24 && box.x + box.width <= viewport.width - 24 && box.y + box.height <= viewport.height - 24;
    }).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
    await expect(image).toHaveCSS('object-fit', page.viewportSize().width <= 600 ? 'contain' : 'cover');
    expect(await image.getAttribute('style')).toBe(null);
    const frameAfter = await page.locator('.gift .drawing').boundingBox();
    expect(frameAfter.width).toBeCloseTo(frameBefore.width, 0);
    expect(frameAfter.height).toBeCloseTo(frameBefore.height, 0);
  }
});

test('gallery preloads previews, hides stale slides, retries failures and zooms only the full master', async ({page}) => {
  const username = await signIn(page);
  const buffers = await page.evaluate(() => [24,240].map(width => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = width * 4;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = 'red'; ctx.fillRect(0,0,width,width*4);
    ctx.fillStyle = 'blue'; ctx.fillRect(0,width*3,width,width);
    return canvas.toDataURL('image/png').split(',')[1];
  }));
  const photos = [1,2,3].map(index => ({id: String(index), url: `/media/mock-master-${index}.png`, preview: `/media/mock-preview-${index}.png`}));
  await page.route('**/api/wishlists/' + username, route => route.fulfill({json:{owner:{username},mine:false,items:[{
    id:999,title:'Prepared previews',price:'',description:'',links:[],photos,image:photos[0].url,mine:false,reserved:false
  }]}}));
  let release, releaseMaster, holdMaster = true, allowThird = false, originals = 0;
  const masterGate = new Promise(resolve => {releaseMaster = resolve;});
  const gate = new Promise(resolve => {release = resolve;});
  await page.route('**/media/mock-*', async route => {
    const url = route.request().url(), master = url.includes('master');
    if (master) { originals++; if (holdMaster) await masterGate; }
    if (url.includes('preview-2')) await gate;
    if (url.includes('preview-3') && !allowThird) { await route.fulfill({status:503,body:'Unavailable'}); return; }
    await route.fulfill({contentType:'image/png',body:Buffer.from(buffers[master ? 1 : 0],'base64')});
  });
  await page.reload();
  const image = page.locator('.gift .product-photo'), drawing = page.locator('.gift .drawing');
  await expect(image).toBeVisible(); await expect(image).toHaveAttribute('src',photos[0].preview);
  expect(originals).toBe(0);
  await image.focus(); await image.press('ArrowRight');
  await expect(image).toBeHidden(); await expect(drawing).toHaveAttribute('aria-busy','true');
  // Keyboard remains usable during a pending slide; late slide 2 must not
  // overwrite a newer choice of slide 1.
  await page.keyboard.press('ArrowLeft');
  await expect(image).toBeVisible(); await expect(image).toHaveAttribute('src',photos[0].preview);
  release();
  await image.press('ArrowRight'); await expect(image).toHaveAttribute('src',photos[1].preview);
  await image.press('ArrowRight'); await expect(image).toBeHidden();
  await expect(page.getByRole('button',{name:'Retry photo',exact:true})).toBeVisible();
  allowThird = true; await page.getByRole('button',{name:'Retry photo',exact:true}).click();
  await expect(image).toBeVisible(); await expect(image).toHaveAttribute('src',photos[2].preview);
  expect(originals).toBe(0);
  await image.focus(); await image.press('Enter');
  await expect(drawing).toHaveAttribute('data-zoom-loading','');
  await page.keyboard.press('Escape');
  await expect(drawing).not.toHaveAttribute('data-zoom-loading');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
  holdMaster = false; releaseMaster();
  await image.press('Enter');
  const master = page.locator('.medium-zoom-image--opened[src$="mock-master-3.png"]');
  await expect(master).toBeVisible();
  expect(originals).toBeGreaterThan(0);
  await expect.poll(() => master.evaluate(img => img.naturalWidth)).toBe(240);
  await expect(master).toHaveCSS('object-fit','contain');
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
  await expect(image).toHaveAttribute('src',photos[2].preview);
  await expect(image).toHaveCSS('object-fit', page.viewportSize().width <= 600 ? 'contain' : 'cover');
});

test('starting another original zoom clears only the previous gallery loading feedback', async ({page}) => {
  const username = await signIn(page);
  const preview = '/static/assets/photos/coffee-1.webp';
  const items = [1,2].map(index => ({id:index,title:'Pending master '+index,description:'',price:'',links:[],mine:false,reserved:false,
    photos:[{id:String(index),url:'/media/pending-master-'+index+'.webp',preview}]}));
  await page.route('**/api/wishlists/' + username, route => route.fulfill({json:{owner:{username},mine:false,items}}));
  let releaseFirst, releaseSecond;
  const first = new Promise(resolve => {releaseFirst=resolve;}), second = new Promise(resolve => {releaseSecond=resolve;});
  await page.route('**/media/pending-master-*', async route => {
    await (route.request().url().includes('master-1') ? first : second);
    await route.fulfill({contentType:'image/webp',body:photo.buffer});
  });
  await page.reload();
  const drawings = page.locator('.gift .drawing');
  for (let index=0; index<2; index++) {
    await drawings.nth(index).locator('img').click();
    await expect(drawings.nth(index)).toHaveAttribute('data-zoom-loading','');
  }
  releaseFirst();
  await expect(drawings.nth(0)).not.toHaveAttribute('data-zoom-loading');
  await expect(drawings.nth(1)).toHaveAttribute('data-zoom-loading','');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
  releaseSecond();
  await expect(page.locator('.medium-zoom-image--opened[src$="pending-master-2.webp"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).not.toHaveAttribute('data-hc-zoom-active');
});

test('editor review: draft, link length, unsupported files and account navigation', async ({page}) => {
  const username = await signIn(page);
  const title = page.getByRole('textbox', {name:'Title', exact:true});
  await title.fill('Draft');
  if (page.viewportSize().width <= 600) {
    await page.locator('#close-sheet').click(); await openMobileEditor(page);
    await expect(title).toHaveValue('Draft');
  }
  await page.locator('[name=links]').fill('https://example.com/' + 'a'.repeat(2048));
  await expect(page.locator('[name=links]')).toHaveAttribute('aria-invalid','true');
  expect((await page.locator('#add-link').boundingBox()).height).toBeCloseTo((await page.locator('[name=links]').boundingBox()).height, 1);
  await page.locator('#add-link').click(); await expect(page.locator('#notice')).toContainText('2048');
  await expect(page.locator('.save-spinner')).toBeHidden();
  await expect(page.locator('#save-meter')).toBeHidden();
  await expect(page.locator('#save-progress')).toBeHidden({timeout:6000});
  await expect(page.locator('[name=links]')).toHaveAttribute('aria-invalid','true');
  await page.locator('[name=links]').fill('https://example.com');
  await expect(page.locator('[name=links]')).toHaveAttribute('aria-invalid','false');
  await expect(page.locator('#save-progress')).toBeHidden();
  await page.getByLabel('Photo', {exact:true}).setInputFiles({name:'notes.txt', mimeType:'text/plain', buffer:Buffer.from('notes')});
  await expect(page.locator('#photo-input-status')).toContainText('notes.txt');
  await expect(page.locator('.photo-tile')).toHaveCount(0);
  await page.goto('/'); await expect(page).toHaveURL(new RegExp('/'+username+'$'));
  await page.locator('.account-avatar').focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('link',{name:'My wishlist',exact:true})).toBeFocused();
});

test('mobile edit opens at the header without moving focus into the keyboard', async ({page}) => {
  test.skip(page.viewportSize().width > 600);
  await signIn(page); await addGift(page, 'Sheet focus');
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.getByRole('button',{name:'Edit Sheet focus',exact:true}).click();
  const close = page.locator('#close-sheet');
  await expect(close).toBeFocused();
  const box = await close.boundingBox(); expect(box.width).toBeGreaterThanOrEqual(48); expect(box.height).toBeGreaterThanOrEqual(48);
  await expect(page.locator('#editor-sheet')).toHaveCSS('animation-name','none');
  await expect(page.locator('#editor-sheet')).toHaveJSProperty('scrollTop',0);
  await close.click(); await expect(page.locator('#editor-sheet')).toBeHidden();
});

test('saved friend wishlists persist across sessions and can be removed', async ({page, browser}) => {
  const friend = await signIn(page);
  await page.context().clearCookies();
  const viewer = await signIn(page);
  await page.goto('/' + friend);
  const save = page.getByRole('button', {name: 'Save wishlist', exact: true});
  await expect(save).toBeVisible();
  await page.route('**/api/saved-wishlists/' + friend, route => route.fulfill({status: 503, body: '{}'}));
  await save.click();
  await expect(page.locator('#save-wishlist-status')).toContainText('Could not update');
  await expect(save).toBeEnabled();
  await page.unroute('**/api/saved-wishlists/' + friend);
  await save.click();
  await expect(page.getByRole('button', {name: 'Remove from saved'})).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/' + viewer);
  await expect(page.locator('#wishlist-actions')).toBeHidden();
  await openSavedWishlists(page);
  await page.locator('#saved-list').getByRole('link', {name: friend, exact: true}).click();
  await expect(page.getByRole('button', {name: 'Remove from saved'})).toBeVisible();
  const context = await browser.newContext();
  const other = await context.newPage();
  await signIn(other, viewer);
  await other.goto('/' + viewer);
  await openSavedWishlists(other);
  await expect(other.locator('#saved-list').getByRole('link', {name: friend, exact: true})).toBeVisible();
  await context.close();
  await page.getByRole('button', {name: 'Remove from saved'}).click();
  await expect(save).toHaveAttribute('aria-pressed', 'false');
  await openSavedWishlists(page);
  await expect(page.locator('#saved-status')).toContainText('No saved wishlists yet');
  await page.context().clearCookies();
  await page.reload();
  await expect(page.locator('#saved-wishlists')).toBeHidden();
  await expect(save).toBeHidden();
});

test('saved wishlists load failure can be retried without hiding public gifts', async ({page}) => {
  await signIn(page);
  await page.route('**/api/saved-wishlists', route => route.fulfill({status: 503, body: '{}'}));
  await page.reload();
  await openSavedWishlists(page);
  await expect(page.locator('#saved-status')).toContainText('Could not load');
  await expect(page.locator('#empty')).toContainText('The list is empty');
  await page.unroute('**/api/saved-wishlists');
  await page.locator('#retry-saved').click();
  await expect(page.locator('#saved-status')).toContainText('No saved wishlists yet');
});

test('late wishlist and saved-list JSON cannot overwrite newer loads or a 404', async ({page}) => {
  const user = await signIn(page);
  await page.goto('/' + user);
  await expect(page.locator('.account-avatar')).toBeVisible();
  // Delay JSON consumption, not just response headers: guards must run after json().
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (String(args[0]) === window.holdJsonPath) {
        window.holdJsonPath = null;
        const originalJson = response.json.bind(response);
        response.json = async () => {
          const data = await originalJson();
          await new Promise(resolve => { window.releaseJson = resolve; window.jsonHeld = true; });
          window.jsonHeld = false;
          return data;
        };
      }
      return response;
    };
  });
  await page.reload();
  await expect(page.locator('.account-avatar')).toBeVisible();
  const wishlistPath = '/api/wishlists/' + user;
  let wishlist = {owner: {username: 'old-friend', name: 'Old friend'}, mine: false, can_save: true, saved: false, items: []};
  let missing = false;
  await page.route('**' + wishlistPath, route => route.fulfill({status: missing ? 404 : 200, json: wishlist}));
  async function hold(path, trigger) {
    await page.evaluate(({path, trigger}) => {
      window.holdJsonPath = path;
      window.pendingLoad = document.querySelector(trigger).onclick();
    }, {path, trigger});
    await expect.poll(() => page.evaluate(() => window.jsonHeld)).toBe(true);
  }
  async function release() {
    await page.evaluate(async () => { window.releaseJson(); await window.pendingLoad; });
  }
  await hold(wishlistPath, '#retry');
  wishlist = {...wishlist, owner: {username: 'new-friend', name: 'New friend'}, saved: true};
  await page.evaluate(() => document.querySelector('#retry').onclick());
  await release();
  await expect(page.locator('#owner-name')).toHaveText('New friend');
  await expect(page.getByRole('button', {name: 'Remove from saved'})).toBeVisible();
  let deletedOwner;
  await page.route('**/api/saved-wishlists/new-friend', route => {
    deletedOwner = route.request().url().split('/').pop();
    return route.fulfill({json: {saved: false}});
  });
  await page.getByRole('button', {name: 'Remove from saved'}).click();
  await expect.poll(() => deletedOwner).toBe('new-friend');
  await expect(page.getByRole('button', {name: 'Save wishlist', exact: true})).toBeEnabled();

  await hold(wishlistPath, '#retry');
  missing = true;
  await page.evaluate(() => document.querySelector('#retry').onclick());
  await release();
  await expect(page.locator('#wishlist-actions')).toBeHidden();
  await expect(page.locator('#empty')).toHaveText('This wishlist does not exist yet.');

  let bookmarks = [{username: 'old-friend', name: 'Old friend'}];
  await page.route('**/api/saved-wishlists', route => route.fulfill({json: {wishlists: bookmarks}}));
  await hold('/api/saved-wishlists', '#retry-saved');
  bookmarks = [{username: 'new-friend', name: 'New friend'}];
  await page.evaluate(() => document.querySelector('#retry-saved').onclick());
  await release();
  await openSavedWishlists(page);
  await expect(page.locator('#saved-list a')).toHaveCount(1);
  await expect(page.locator('#saved-list a')).toHaveAttribute('href', '/new-friend');
});

test('a previous wishlist load cannot clear a newer save notice', async ({page}) => {
  const friend = await signIn(page);
  await page.context().clearCookies();
  await signIn(page);
  await page.goto('/' + friend);
  await expect(page.getByRole('button', {name: 'Save wishlist', exact: true})).toBeVisible();
  await page.clock.install();
  await page.getByRole('button', {name: 'Save wishlist', exact: true}).click();
  await expect(page.locator('#save-wishlist-status')).toHaveText('Wishlist saved.');
  await page.clock.runFor(2000);
  await page.evaluate(() => document.querySelector('#retry').onclick());
  await page.getByRole('button', {name: 'Remove from saved'}).click();
  await expect(page.locator('#save-wishlist-status')).toHaveText('Removed from saved.');
  await page.clock.runFor(1000);
  await expect(page.locator('#save-wishlist-status')).toHaveText('Removed from saved.');
  await page.clock.runFor(2000);
  await expect(page.locator('#save-wishlist-status')).toHaveText('');
});


test('saved wishlists follow My wishlist in profile visual and keyboard order', async ({page, browserName}) => {
  await signIn(page);
  await page.reload();
  const avatar = page.locator('.account-avatar');
  await avatar.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('link', {name: 'My wishlist', exact: true})).toBeFocused();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  const saved = page.getByRole('button', {name: 'Saved wishlists', exact: true});
  await expect(saved).toBeFocused();
  const ownBox = await page.getByRole('link', {name: 'My wishlist', exact: true}).boundingBox();
  const savedBox = await saved.boundingBox();
  expect(savedBox.y).toBeGreaterThan(ownBox.y);
  await expect(page.locator('.wishlist-header #open-saved-wishlists')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.locator('#saved-status')).toContainText('No saved wishlists yet');
});


test('mobile saved lists use a scrolling sheet and restore profile focus', async ({page}) => {
  test.skip(page.viewportSize().width > 600, 'Mobile sheet behavior');
  await signIn(page);
  let count = 2;
  await page.route('**/api/saved-wishlists', route => route.fulfill({json: {wishlists: Array.from({length: count}, (_, i) => ({username: 'friend-' + i, name: 'Friend ' + i}))}}));
  for (count of [2, 20]) {
    await page.reload();
    await openSavedWishlists(page);
    await expect(page.locator('.account-options')).toBeHidden();
    const sheet = page.getByRole('dialog', {name: 'Saved wishlists', exact: true});
    await expect(sheet).toBeVisible();
    await expect(page.locator('#saved-list a')).toHaveCount(count);
    const panel = page.locator('#saved-wishlists');
    const scrolls = await panel.evaluate(node => node.scrollHeight > node.clientHeight);
    expect(scrolls).toBe(count === 20);
    await sheet.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
    const before = await page.locator('#close-saved-sheet').boundingBox();
    await panel.evaluate(node => { node.scrollTop = node.scrollHeight; });
    const after = await page.locator('#close-saved-sheet').boundingBox();
    expect(after.y).toBe(before.y);
    await page.getByRole('button', {name: 'Close saved wishlists', exact: true}).click();
    await expect(sheet).toBeHidden();
    await expect(page.locator('.account-avatar')).toBeFocused();
  }
  await openSavedWishlists(page); await page.keyboard.press('Escape');
  await expect(page.locator('#saved-sheet')).toBeHidden();
  await expect(page.locator('.account-avatar')).toBeFocused();
  await openSavedWishlists(page); await page.mouse.click(5, 5);
  await expect(page.locator('#saved-sheet')).toBeHidden();
  await expect(page.locator('.account-avatar')).toBeFocused();
});


test('desktop saved lists use a hover and keyboard flyout with bounded scrolling', async ({page}) => {
  test.skip(page.viewportSize().width <= 600, 'Desktop flyout behavior');
  await signIn(page);
  let count = 2;
  await page.route('**/api/saved-wishlists', route => route.fulfill({json: {wishlists: Array.from({length: count}, (_, i) => ({username: 'friend-' + i, name: 'Friend ' + i}))}}));
  for (count of [2, 20]) {
    await page.reload();
    await page.locator('.account-avatar').click();
    const trigger = page.getByRole('button', {name: 'Saved wishlists', exact: true});
    await trigger.hover();
    await expect(page.locator('#saved-wishlists')).toBeVisible();
    await expect(page.locator('#saved-list a')).toHaveCount(count);
    const firstLink = await page.locator('#saved-list a').first().boundingBox();
    await page.mouse.move(firstLink.x + firstLink.width / 2, firstLink.y + firstLink.height / 2, {steps: 12});
    await expect(page.locator('#saved-wishlists')).toBeVisible();
    const metrics = await page.evaluate(() => {
      const panel = document.querySelector('#saved-wishlists'), list = document.querySelector('#saved-list');
      return {height: panel.getBoundingClientRect().height, scrolls: list.scrollHeight > list.clientHeight, shadow: getComputedStyle(panel).boxShadow, menuShadow: getComputedStyle(document.querySelector('.account-options')).boxShadow};
    });
    expect(metrics.scrolls).toBe(count === 20);
    expect(metrics.height).toBeLessThanOrEqual(count === 2 ? 110 : 366);
    expect(metrics.shadow).toBe(metrics.menuShadow);
    await page.keyboard.press('Escape');
    await expect(page.locator('.account-avatar')).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#saved-list a').first()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(trigger).toBeFocused();
    await expect(page.locator('#saved-wishlists')).toBeHidden();
  }
  await page.setViewportSize({width: 800, height: 300});
  await page.getByRole('button', {name: 'Saved wishlists', exact: true}).hover();
  const panelBox = await page.locator('#saved-wishlists').boundingBox();
  expect(panelBox.y).toBeGreaterThanOrEqual(10);
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(300);
});


test('current wishlist bookmark is an icon-only contextual action with a tooltip', async ({page}) => {
  const friend = await signIn(page);
  await page.context().clearCookies();
  const user = await signIn(page);
  await page.goto('/' + friend);
  const button = page.locator('#save-wishlist');
  await expect(button).toHaveAttribute('aria-label', 'Save wishlist');
  await expect(button).toBeVisible();
  expect((await button.textContent()).trim()).toBe('');
  await expect(page.locator('#open-editor')).toBeHidden();
  await button.focus();
  await expect(page.getByRole('tooltip', {name: 'Save wishlist', exact: true})).toBeVisible();
  if (page.viewportSize().width > 600) {
    await button.blur(); await button.hover();
    await expect(page.getByRole('tooltip', {name: 'Save wishlist', exact: true})).toBeVisible();
    const action = await button.boundingBox(), title = await page.locator('h1').boundingBox(), list = await page.locator('#items').boundingBox();
    expect(Math.abs(action.y + action.height / 2 - title.y - title.height / 2)).toBeLessThan(2);
    expect(Math.abs(action.x + action.width - list.x - list.width)).toBeLessThan(2);
  } else {
    const action = await button.boundingBox(), avatar = await page.locator('.account-avatar').boundingBox();
    expect(action.y).toBeGreaterThan(page.viewportSize().height - 80);
    expect(action.x + action.width).toBeLessThan(avatar.x);
    expect(await button.evaluate(node => getComputedStyle(node).borderRadius)).toBe('50%');
  }
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(button).toHaveAttribute('aria-label', 'Remove from saved');
  await expect(page.locator('#save-wishlist-tooltip')).toHaveText('Remove from saved');
  await page.goto('/' + user);
  await expect(page.locator('#wishlist-actions')).toBeHidden();
  if (page.viewportSize().width <= 600) await expect(page.locator('#open-editor')).toBeVisible();
});

test('confirmed bookmark deletion survives a failed refresh without removing other links', async ({page}) => {
  const first = await signIn(page);
  await page.context().clearCookies();
  const second = await signIn(page);
  await page.context().clearCookies();
  await signIn(page);
  for (const friend of [first, second]) expect((await page.request.put('/api/saved-wishlists/' + friend)).ok()).toBe(true);
  await page.goto('/' + first);
  await openSavedWishlists(page);
  await expect(page.locator('#saved-list a')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await page.route('**/api/saved-wishlists', route => route.fulfill({status: 503, json: {detail: 'Unavailable'}}));
  await page.getByRole('button', {name: 'Remove from saved', exact: true}).click();
  await expect(page.locator('#save-wishlist-status')).toHaveText('Removed from saved.');
  await openSavedWishlists(page);
  await expect(page.locator('#retry-saved')).toBeVisible();
  await expect(page.locator('#saved-list a')).toHaveCount(1);
  await expect(page.locator('#saved-list a')).toHaveAttribute('href', '/' + second);
});

test('wishlist open and reservation propagate separate traces without a list refresh', async ({page}) => {
  const owner = await signIn(page); await addGift(page, 'Trace fixture');
  await page.context().clearCookies();
  const spans = [];
  page.on('request', req => {
    if (req.url().endsWith('/api/telemetry/traces')) spans.push(...req.postDataJSON().spans);
  });
  const documentResponse = await page.goto('/' + owner);
  const [,documentTrace,documentSpan] = (await documentResponse.headerValue('traceparent')).split('-');
  await reserve(page, 'Trace guest');
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked','true');
  await expect.poll(() => spans.some(s => s.route.endsWith('/reserve') && s.name === 'browser.fetch')).toBe(true);
  const post = spans.find(s => s.route.endsWith('/reserve') && s.name === 'browser.fetch');
  const action = spans.find(s => s.span_id === post.parent_id);
  expect(action.name).toBe('browser.reservation');
  expect(spans.some(s => s.name === 'browser.wishlist.load' && s.parent_id === action.span_id)).toBe(false);
  const open = spans.find(s => s.name === 'browser.wishlist.load' && s.trace_id === documentTrace);
  const navigation = spans.find(s => s.name === 'browser.page' && s.trace_id === documentTrace);
  expect(navigation?.parent_id).toBe(documentSpan);
  expect(open.trace_id).toBe(documentTrace);
  for (const name of ['browser.wishlist.json','browser.render']) expect(spans.some(s => s.name === name && s.parent_id === open.span_id)).toBe(true);
});

test('saved sheet reuses the editor entrance on every open and respects reduced motion', async ({page}) => {
  await signIn(page);
  await page.reload();
  if (page.viewportSize().width > 600) {
    await openSavedWishlists(page);
    expect(await page.locator('#saved-wishlists').evaluate(node => getComputedStyle(node).animationName)).toBe('none');
    return;
  }
  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({reducedMotion});
    await page.locator('#open-editor').click();
    const editorMotion = await page.locator('#editor-sheet').evaluate(node => {
      const style = getComputedStyle(node);
      return {name: style.animationName, duration: style.animationDuration, easing: style.animationTimingFunction};
    });
    await page.getByRole('button', {name: 'Close gift editor', exact: true}).click();
    await page.evaluate(() => {
      window.savedEntranceCount = 0;
      document.querySelector('#saved-sheet').onanimationstart = () => { window.savedEntranceCount++; };
    });
    for (let opening = 1; opening <= 2; opening++) {
      await openSavedWishlists(page);
      const savedMotion = await page.locator('#saved-sheet').evaluate(node => {
        const style = getComputedStyle(node);
        return {name: style.animationName, duration: style.animationDuration, easing: style.animationTimingFunction};
      });
      expect(savedMotion).toEqual(editorMotion);
      if (reducedMotion === 'no-preference') {
        expect(savedMotion.name).toBe('sheet-rise');
        await expect.poll(() => page.evaluate(() => window.savedEntranceCount)).toBe(opening);
      } else {
        expect(savedMotion.name).toBe('none');
        expect(await page.evaluate(() => window.savedEntranceCount)).toBe(0);
      }
      await page.getByRole('button', {name: 'Close saved wishlists', exact: true}).click();
      await expect(page.locator('.account-avatar')).toBeFocused();
    }
  }
});

test('owner can drag gifts through a placeholder and persist the public order', async ({page}) => {
  const owner = await signIn(page);
  const endpoint = '/api/wishlists/' + owner;
  for (const title of ['First','Second','Third']) {
    expect((await page.request.post(endpoint+'/items', {data:{title}})).ok()).toBe(true);
  }
  await page.reload();
  const first = page.getByRole('button',{name:'Move First',exact:true});
  await page.locator('.gift').nth(2).scrollIntoViewIfNeeded();
  await first.scrollIntoViewIfNeeded();
  const grip = await first.boundingBox();
  const third = await page.locator('.gift').nth(2).boundingBox();
  await page.mouse.move(grip.x+grip.width/2, grip.y+grip.height/2);
  await page.mouse.down();
  await expect(page.locator('.gift-gap')).toBeVisible();
  await page.mouse.move(grip.x,third.y+third.height-2,{steps:8});
  let releaseOrder;
  const pendingOrder = new Promise(resolve => { releaseOrder = resolve; });
  await page.route('**/order', async route => { await pendingOrder; await route.continue(); }, {times: 1});
  const saved = page.waitForResponse(r => r.url().endsWith('/order'));
  await page.mouse.up();
  await expect(page.locator('#archived-view')).toBeDisabled();
  releaseOrder();
  expect((await saved).ok()).toBe(true);
  await page.locator('#archived-view').click();
  await page.locator('#active-view').click();
  await expect(page.locator('.gift h2')).toHaveText(['Second','Third','First']);
  await expect(page.locator('#items')).not.toHaveAttribute('aria-busy', 'true');
  const keyboardSave = page.waitForResponse(r => r.url().endsWith('/order'));
  await first.press('ArrowUp'); expect((await keyboardSave).ok()).toBe(true);
  await page.context().clearCookies(); await page.reload();
  await expect(page.locator('.gift h2')).toHaveText(['Second','First','Third']);
  await expect(page.locator('.order-handle')).toHaveCount(0);
  expect((await page.request.put(endpoint+'/order',{data:{previous:[],ids:[]}})).status()).toBe(401);
});

test('holding a gift at the top edge scrolls a long list and Escape cancels', async ({page}) => {
  const owner = await signIn(page);
  for (let i=0; i<20; i++) expect((await page.request.post('/api/wishlists/'+owner+'/items',
    {data:{title:'Gift '+i}})).ok()).toBe(true);
  await page.reload();
  const handle = page.getByRole('button',{name:'Move Gift 19',exact:true});
  await handle.scrollIntoViewIfNeeded();
  const initial = await page.evaluate(() => scrollY);
  const box = await handle.boundingBox();
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down(); await page.mouse.move(box.x,8,{steps:5});
  await expect(page.locator('.gift-gap')).toBeVisible();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(initial-100);
  await page.keyboard.press('Escape'); await page.mouse.up();
  await expect(page.locator('.gift-gap')).toHaveCount(0);
  await expect(page.locator('.gift h2').last()).toHaveText('Gift 19');
});

test('owner can archive, edit and restore a wish', async ({page}) => {
  const owner = await signIn(page);
  await addGift(page, 'Camera', true);
  const snapshot = async () => (await (await page.request.get(`/api/wishlists/${owner}`)).json()).items[0];
  const original = await snapshot();
  const button = name => page.getByRole('button', {name, exact: true});
  const archive = button('Archive Camera');
  await expect(page.locator('.edit-item + .archive-item + .delete-item')).toBeVisible();
  await expect(archive).toHaveText('');
  await expect(archive.locator('svg')).toBeVisible();
  await archive.click();
  await button('Archived (1)').click();
  await expect(page.locator('.gift time')).toBeVisible();
  await expect(page.locator('.gift .product-photo')).toBeVisible();
  await expect(page.getByRole('switch')).toHaveCount(0);
  await button('Edit Camera').click();
  await page.locator('#composer [name=title]').fill('Film camera');
  await button('Save').click();
  await expect(page.locator('.gift h2')).toHaveText('Film camera');
  await button('Restore Film camera').click();
  await button('Wishlist (1)').click();
  await expect(page.locator('.gift h2')).toHaveText('Film camera');
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  expect(await snapshot()).toEqual({...original, title: 'Film camera'});
});

test('restore during editing requires consent to discard changes', async ({page}) => {
  await signIn(page);
  await addGift(page, 'Lamp');
  await page.locator('.archive-item').click();
  await page.getByRole('button', {name: 'Archived (1)'}).click();
  await page.locator('.edit-item').click();
  const title = page.locator('#composer [name=title]');
  await title.fill('Draft');
  if (await page.locator('#editor-sheet').isVisible()) await page.locator('#close-sheet').click();
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('.archive-item').click();
  await expect(title).toHaveValue('Draft');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.archive-item').click();
  await page.getByRole('button', {name: 'Wishlist (1)'}).click();
  await expect(page.locator('.gift h2')).toHaveText('Lamp');
  await expect(title).toHaveValue('');
});

test('editing in either list protects an unfinished new gift', async ({page}) => {
  await signIn(page);
  await addGift(page, 'Archived');
  await page.locator('.archive-item').click();
  await expect(page.locator('#archived-view')).toHaveText('Archived (1)');
  await openMobileEditor(page);
  await addGift(page, 'Active');
  await openMobileEditor(page);
  const title = page.locator('#composer [name=title]');
  await title.fill('Unfinished');
  if (await page.locator('#editor-sheet').isVisible()) await page.locator('#close-sheet').click();
  for (const view of ['active', 'archived']) {
    await page.locator(`#${view}-view`).click();
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('.edit-item').click();
    await expect(title).toHaveValue('Unfinished');
  }
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.edit-item').click();
  await expect(title).toHaveValue('Archived');
});

test('metadata save follows a wish moved by another session', async ({page}) => {
  await signIn(page);
  const gift = await addGift(page, 'Camera');
  const path = `/api/items/${await gift.getAttribute('data-id')}/archived`;
  for (const [method, view, title] of [['PUT', 'archived', 'Film'], ['DELETE', 'active', 'Digital']]) {
    await page.locator('.edit-item').click();
    await page.locator('#composer [name=title]').fill(title);
    expect((await page.request.fetch(path, {method})).ok()).toBe(true);
    await page.locator('#composer [type=submit]').click();
    await expect(page.locator('.gift')).toHaveCount(0);
    await expect(page.locator('#wish-views [aria-pressed=true]')).toHaveText(/\(0\)$/);
    await page.locator(`#${view}-view`).click();
    await expect(page.locator('.gift h2')).toHaveText([title]);
    await expect(page.locator('#wish-views [aria-pressed=true]')).toHaveText(/\(1\)$/);
  }
});

test('Telegram pairing from a saved list and profile preferences', async ({page}) => {
  const friend = await signIn(page);
  await page.context().clearCookies();
  await signIn(page);
  await page.route('**/api/me', async route => {
    const response = await route.fetch();
    const data = await response.json(); data.user.notifications = true;
    await route.fulfill({response, json:data});
  });
  let linked = false, enabled = true, pending = false, failPoll = true;
  await page.route('**/api/telegram', async route => {
    const {action} = route.request().postDataJSON();
    if (action === 'status' && pending && failPoll) {
      failPoll = false;
      return route.fulfill({status:503});
    }
    if (action === 'connect') pending = true;
    if (action === 'disable') enabled = false;
    if (action === 'disconnect') linked = false;
    await route.fulfill({json:{linked, enabled, pending, username:'demo', version:'a'.repeat(32),
      ...(action === 'connect' ? {url:'https://t.me/DemoBot?start=wl_fixture',qr:photo.buffer.toString('base64')} : {})}});
  });
  await page.goto('/' + friend);
  await page.getByRole('button', {name:'Save wishlist', exact:true}).click();
  const tip = page.locator('#telegram-tip button').first();
  await tip.waitFor();
  await page.route('**/api/telegram', route => route.fulfill({status:503}), {times:1});
  await tip.click();
  const dialog = page.locator('#notifications');
  await expect(dialog.getByRole('button', {name:'Try again'})).toBeVisible();
  await dialog.getByLabel('Close notifications').click();
  await tip.click();
  await expect(tip).toBeHidden();
  await dialog.getByText('Connect Telegram').click();
  await expect(dialog.getByRole('link')).toHaveAttribute('href', 'https://t.me/DemoBot?start=wl_fixture');
  await dialog.getByText('Try again').waitFor();
  const retryResponse = page.waitForResponse('**/api/telegram');
  await dialog.getByText('Try again').click();
  await retryResponse;
  await expect(dialog.getByRole('link')).toBeVisible();
  linked = true; pending = false;
  await expect(dialog).toContainText('@demo');
  await dialog.getByRole('switch').click();
  await expect(dialog.getByRole('switch')).toHaveAttribute('aria-checked','false');
  await dialog.getByLabel('Close notifications').click();
  await page.locator('.account-avatar').click();
  await page.locator('.notification-settings').click();
  page.once('dialog', d => d.accept());
  await dialog.getByText('Disconnect Telegram').click();
  await expect(dialog).toContainText('Not connected');
});

test('MCP token is shown once and can be revoked from the account menu', async ({page}) => {
  await signIn(page);
  await page.reload();
  const open = async () => {
    await page.locator('.account-avatar').click();
    await page.getByRole('button', {name: 'MCP access'}).click();
  };
  await open();
  await page.getByLabel('Token name').fill('Desktop client');
  await page.getByRole('button', {name: 'Create token'}).click();
  const token = page.getByLabel('New token');
  await expect(token).toHaveValue(/^wlp_/);
  await page.locator('#mcp-close').click();
  await expect(token).toHaveValue('');
  await open();
  await expect(page.locator('#mcp-list')).toContainText('Desktop client');
  await expect(token).toBeHidden();
  await page.getByRole('button', {name: 'Revoke'}).click();
  await expect(page.locator('#mcp-status')).toHaveText('No tokens yet.');
});
