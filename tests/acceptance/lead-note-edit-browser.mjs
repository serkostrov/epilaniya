import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import net from 'node:net';
import {setTimeout as wait} from 'node:timers/promises';

async function pickPort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const {port} = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

export async function verifyLeadNoteEditInBrowser({
  db, frontendRoot, domain, dsn, corteza, fixture, author, operatorToken, old, note, foreignText,
}) {
  const {chromium} = await import(new URL('node_modules/playwright/index.mjs', frontendRoot));
  const {EncryptJWT} = await import(new URL('node_modules/jose/dist/webapi/index.js', frontendRoot));
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32);
  const build = process.env.EPILANIYA_LEAD_NOTE_BROWSER_BUILD;
  const processEnv = {...process.env, NEXT_BUILD_DIR: build ?? '.next-lead-note-edit-e2e', FRONTEND_ORIGIN: origin,
    DOMAIN_BASE_URL: domain, CORTEZA_BASE_URL: corteza, FRONTEND_SESSION_DATABASE_URL: dsn,
    FRONTEND_SESSION_SECRET: secret.toString('hex'), NEXT_TELEMETRY_DISABLED: '1'};
  const args = build ? ['start'] : ['dev'];
  const frontend = spawn(process.execPath, ['node_modules/next/dist/bin/next', ...args,
    '--hostname', '127.0.0.1', '--port', String(port)], {cwd: frontendRoot, env: processEnv});
  let log = '';
  frontend.stdout.on('data', chunk => { log = (log + chunk).slice(-4000); });
  frontend.stderr.on('data', chunk => { log = (log + chunk).slice(-4000); });
  let browser;
  const sessions = [];
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (frontend.exitCode !== null) throw new Error(`Frontend stopped during startup\n${log}`);
      const ready = await fetch(origin + '/login', {signal: AbortSignal.timeout(12000)}).catch(() => null);
      if (ready?.ok) break;
      if (attempt === 39) throw new Error(`Frontend did not start\n${log}`);
      await wait(300);
    }
    browser = await chromium.launch({headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
    async function context(token) {
      const sid = randomBytes(32).toString('base64url');
      const digest = createHash('sha256').update(sid).digest('hex');
      const payload = await new EncryptJWT({token}).setProtectedHeader({alg: 'dir', enc: 'A256GCM'})
        .setIssuedAt().setIssuer('epilaniya-frontend').setAudience('epilaniya-session-registry-v2')
        .setExpirationTime('5m').encrypt(secret);
      await db.pool.query("INSERT INTO epilaniya_frontend_sessions (id_hash,payload,expires_at) VALUES ($1,$2,now()+interval '5 minutes')", [digest, payload]);
      sessions.push(digest);
      const ctx = await browser.newContext({baseURL: origin, viewport: {width: 1440, height: 940}, locale: 'ru-RU'});
      await ctx.addCookies([{name: 'epilaniya-session-v2', value: sid, url: origin, httpOnly: true, sameSite: 'Lax'}]);
      await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      return ctx;
    }
    const own = await context(author.token);
    const page = await own.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const leadPath = `/leads?leadId=${fixture.leadId}`;
    const actionPath = '/api/domain/v1/actions/WF-03';
    const timelinePath = `/api/domain/v1/leads/${fixture.leadId}/timeline?networkId=${fixture.networkId}`;
    const pinned = page.getByRole('region', {name: 'Закреплённые примечания'});
    const history = page.locator('[data-slot="message-scroller-viewport"]');
    const modal = page.getByRole('dialog', {name: 'Редактировать примечание'});
    const editor = modal.getByRole('textbox', {name: 'Текст примечания'});
    const button = name => modal.getByRole('button', {name, exact: true});
    const noteMenu = (surface, text) => surface.getByText(text, {exact: true})
      .locator('..').getByRole('button', {name: 'Действия с примечанием'});
    async function open(surface, text) {
      await noteMenu(surface, text).click();
      await page.getByRole('menuitem', {name: 'Редактировать', exact: true}).click();
      await editor.waitFor();
      assert.equal(await editor.inputValue(), text);
      assert.equal(await editor.evaluate(element => document.activeElement === element), true);
    }
    await page.goto(leadPath, {waitUntil: 'domcontentloaded'});
    await pinned.getByText(old, {exact: true}).waitFor();
    await open(pinned, old);
    await editor.fill('Черновик, который нужно отменить');
    await button('Отмена').click();
    await modal.waitFor({state: 'hidden'});
    await pinned.getByText(old, {exact: true}).waitFor();

    await noteMenu(history, foreignText).click();
    await page.getByRole('menuitem', {name: 'Закрепить', exact: true}).waitFor();
    assert.equal(await page.getByRole('menuitem', {name: 'Редактировать', exact: true}).count(), 0);
    await page.keyboard.press('Escape');
    await open(pinned, old);
    await editor.fill('Изменение с потерей ответа');
    const wire = [];
    const intercept = async route => {
      const outgoing = route.request().postDataJSON();
      const response = await route.fetch();
      wire.push({outgoing, result: await response.json(), status: response.status()});
      if (wire.length === 1) await route.abort('failed');
      else await route.fulfill({response});
    };
    await page.route(`**${actionPath}`, intercept);
    await button('Сохранить').click();
    await button('Повторить запрос').waitFor();
    await page.reload({waitUntil: 'domcontentloaded'});
    await noteMenu(pinned, 'Изменение с потерей ответа').click();
    await page.getByRole('menuitem', {name: 'Редактировать', exact: true}).click();
    await button('Повторить запрос').click();
    await modal.waitFor({state: 'hidden'});
    assert.deepEqual(wire.map(({status}) => status), [200, 200]);
    assert.deepEqual(wire[0].outgoing, wire[1].outgoing);
    assert.equal(wire[0].result.operationId, wire[1].result.operationId);
    await page.unroute(`**${actionPath}`, intercept);
    const reloaded = await (await own.request.get(timelinePath)).json();
    const current = reloaded.pinnedNotes.find(event => event.id === note.id);
    assert.equal(current.data.pinRevision, note.data.pinRevision);
    assert.equal(current.occurredAt, note.occurredAt);

    const beforeConflict = 'Изменение с потерей ответа';
    await open(pinned, beforeConflict);
    await editor.fill('Конфликтующий текст');
    const external = await fetch(domain + '/v1/actions/WF-03', {method: 'POST',
      headers: {authorization: `Bearer ${author.token}`, 'content-type': 'application/json'},
      body: JSON.stringify({operationKey: randomUUID(), request: {
        networkId: fixture.networkId, leadId: fixture.leadId, mode: 'edit_note',
        noteId: current.data.recordID, expectedNoteRevision: current.data.noteRevision, text: 'Сохранено из другой вкладки',
      }})});
    assert.equal(external.status, 200, await external.text());
    await button('Сохранить').click();
    await modal.getByText('Примечание уже изменилось.', {exact: false}).waitFor();
    assert.equal(await editor.inputValue(), 'Конфликтующий текст');
    await button('Загрузить актуальную версию').click();
    await modal.getByRole('textbox', {name: 'Текст примечания'}).and(page.locator('[aria-invalid="false"]')).waitFor();
    assert.equal(await editor.inputValue(), 'Сохранено из другой вкладки');
    await button('Отмена').click();
    await modal.waitFor({state: 'hidden'});

    await noteMenu(pinned, 'Сохранено из другой вкладки').click();
    await page.getByRole('menuitem', {name: 'Открепить', exact: true}).click();
    await history.getByText('Сохранено из другой вкладки', {exact: true}).waitFor();
    await page.reload({waitUntil: 'domcontentloaded'});
    await history.getByText('Сохранено из другой вкладки', {exact: true}).waitFor();
    const observer = await context(operatorToken);
    const response = await observer.request.get(timelinePath);
    const final = (await response.json()).events.find(event => event.id === note.id);
    assert.equal(final.data.body, 'Сохранено из другой вкладки');
    assert.equal(final.data.canEdit, false);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    if (frontend.exitCode === null) {
      const exited = once(frontend, 'exit');
      frontend.kill('SIGTERM');
      await exited;
    }
    await db.pool.query('DELETE FROM epilaniya_frontend_sessions WHERE id_hash=ANY($1::text[])', [sessions]);
  }
}
