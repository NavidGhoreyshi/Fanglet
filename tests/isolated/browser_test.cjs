'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {loadUnpacked} = require('./browser.cjs')
const stopWorker = require('./stop-worker.cjs')

const root = process.cwd()
const fixtures = path.join(root, 'tests/isolated/fixtures')
const titles = JSON.parse(fs.readFileSync(path.join(fixtures, 'library.json'), 'utf8'))

function built(name) {
  return path.join(root, 'build', name)
}

function extensionUrl(id, page = 'popup.html') {
  return `chrome-extension://${id}/${page}`
}

async function withExtension(name, fn) {
  const {context, id} = await loadUnpacked(built(name))
  const errors = []
  context.on('weberror', event => errors.push(event.error().message))
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
  try {
    await context.setOffline(true)
    await fn({context, id, errors})
    assert.deepEqual(errors, [], `${name} raised browser errors`)
  } finally {
    await context.close()
  }
}

async function newPage(context, id, page = 'popup.html') {
  const result = await context.newPage()
  result.setDefaultTimeout(5000)
  await result.goto(extensionUrl(id, page))
  return result
}

function normalized(text) {
  return text.replace(/\s+/g, ' ').trim()
}

function libraryMatches(state) {
  const query = state.query.trim().toLowerCase()
  return titles.filter(title =>
    (!state.short_only || title.length <= 8) &&
    title.toLowerCase().includes(query))
}

async function waitLibrary(page, state, {checkStatus = true} = {}) {
  const rows = libraryMatches(state)
  await page.waitForFunction(({rows, status, query, shortOnly, checkStatus}) => {
    const shown = [...document.querySelectorAll('main p[aria-live="polite"]')].map(p => p.textContent)
    const all = document.querySelector('nav button:nth-child(1)')
    const short = document.querySelector('nav button:nth-child(2)')
    return JSON.stringify(shown) === JSON.stringify(rows) &&
      (!checkStatus || document.querySelector('[role=status]').textContent === status) &&
      document.querySelector('input[type=search]').value === query &&
      document.querySelector('input[type=checkbox]').checked === shortOnly &&
      all?.getAttribute('aria-pressed') === String(!shortOnly) &&
      short?.getAttribute('aria-pressed') === String(shortOnly)
  }, {
    rows,
    status: `Showing ${rows.length} of ${titles.length}`,
    query: state.query,
    shortOnly: state.short_only,
    checkStatus,
  })
}

async function inspectFocus(page) {
  return page.evaluate(() => {
    const clean = text => text.replace(/\s+/g, ' ').trim()
    const el = document.activeElement
    if (!el || el === document.body) return {tag: 'BODY', name: ''}
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const parseColor = value => {
      const match = value.match(/rgba?\(([^)]+)\)/)
      if (!match) return null
      const parts = match[1].split(',').map(Number)
      if (parts.length > 3 && parts[3] === 0) return null
      return parts.slice(0, 3)
    }
    const luminance = rgb => {
      const channel = value => {
        value /= 255
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
    }
    let background = [255, 255, 255]
    for (let node = el.parentElement; node; node = node.parentElement) {
      const color = parseColor(getComputedStyle(node).backgroundColor)
      if (color) {
        background = color
        break
      }
    }
    const outlineColor = parseColor(cs.outlineColor)
    const contrast = outlineColor
      ? (Math.max(luminance(outlineColor), luminance(background)) + 0.05) /
        (Math.min(luminance(outlineColor), luminance(background)) + 0.05)
      : 0
    const outlineWidth = parseFloat(cs.outlineWidth) || 0
    const outlineOffset = parseFloat(cs.outlineOffset) || 0
    const ring = {
      left: r.left - outlineWidth - outlineOffset,
      top: r.top - outlineWidth - outlineOffset,
      right: r.right + outlineWidth + outlineOffset,
      bottom: r.bottom + outlineWidth + outlineOffset,
    }
    const width = document.documentElement.clientWidth
    const height = window.innerHeight
    let clipped = false
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      const clipX = style.overflowX !== 'visible'
      const clipY = style.overflowY !== 'visible'
      if (!clipX && !clipY) continue
      const nr = node.getBoundingClientRect()
      if (clipX && (ring.left < nr.left - 0.5 || ring.right > nr.right + 0.5)) clipped = true
      if (clipY && (ring.top < nr.top - 0.5 || ring.bottom > nr.bottom + 0.5)) clipped = true
    }
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      tag: el.tagName,
      name: clean(el.getAttribute('aria-label') || el.innerText || ''),
      rect: {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height},
      ring,
      viewport: {width, height},
      visible: r.width > 0 && r.height > 0 && r.left >= -0.5 && r.top >= -0.5 &&
        r.right <= width + 0.5 && r.bottom <= height + 0.5,
      outlineOk: cs.outlineStyle !== 'none' && outlineWidth >= 2 && contrast >= 3,
      outline: `${cs.outlineStyle} ${outlineWidth}px ${cs.outlineColor} (${contrast.toFixed(2)}:1)`,
      ringInViewport: ring.left >= -0.5 && ring.top >= -0.5 &&
        ring.right <= width + 0.5 && ring.bottom <= height + 0.5,
      ringNotClipped: !clipped,
      notObscured: Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el))),
    }
  })
}

async function checkFocus(page, label) {
  const state = await inspectFocus(page)
  assert.notEqual(state.tag, 'BODY', `focus lost to document body (${label})`)
  const geometry = `element ${JSON.stringify(state.rect)}, ring ${JSON.stringify(state.ring)}, viewport ${state.viewport.width}x${state.viewport.height}`
  assert.ok(state.outlineOk, `focus indicator missing or below 3:1 contrast (${label}): ${state.outline}`)
  assert.ok(state.visible, `focused control extends outside viewport (${label}): ${geometry}`)
  assert.ok(state.ringInViewport, `focus ring clipped by viewport (${label}): ${geometry}`)
  assert.ok(state.ringNotClipped, `focus ring clipped by ancestor overflow (${label}): ${geometry}`)
  assert.ok(state.notObscured, `focused control is obscured (${label}): ${geometry}`)
  return state
}

async function axNodes(context, page) {
  const cdp = await context.newCDPSession(page)
  try {
    await cdp.send('Accessibility.enable')
    const {nodes} = await cdp.send('Accessibility.getFullAXTree')
    return nodes.filter(node => !node.ignored).map(node => ({
      role: node.role?.value,
      name: normalized(node.name?.value || ''),
      pressed: node.properties?.find(item => item.name === 'pressed')?.value?.value,
      url: node.properties?.find(item => item.name === 'url')?.value?.value,
    }))
  } finally {
    await cdp.detach().catch(() => {})
  }
}

function routeBrowserFixture(context, requests, html) {
  return context.route(/^https?:/, route => {
    const url = route.request().url()
    requests.push(url)
    if (url.startsWith('https://tools.example/')) {
      return route.fulfill({contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="en"><head><title>Opened</title></head><body>ok</body></html>'})
    }
    return route.fulfill({contentType: 'text/html; charset=utf-8', body: html})
  })
}

async function testIntegerSession() {
  await withExtension('integer-session', async ({context, id}) => {
    const page = await newPage(context, id)
    await page.getByRole('heading', {name: 'Offline Counter'}).waitFor()
    await page.getByText('Count: 0', {exact: true}).waitFor()
    assert.deepEqual(await page.locator('main > *').evaluateAll(elements =>
      elements.map(element => element.tagName)), ['H1', 'P', 'BUTTON', 'BUTTON'])
    const add = page.getByRole('button', {name: 'Add one'})
    await add.focus()
    await page.keyboard.press('Space')
    await page.getByText('Count: 1', {exact: true}).waitFor()
    assert.ok(await add.evaluate(element => element === document.activeElement))
    await page.keyboard.press('Enter')
    await page.getByText('Count: 2', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Reset'}).click()
    await page.getByText('Count: 0', {exact: true}).waitFor()
    await add.click()
    await page.getByText('Count: 1', {exact: true}).waitFor()
    await page.reload()
    await page.getByText('Count: 0', {exact: true}).waitFor()
  })
}

async function testIntegerStorage() {
  await withExtension('integer-storage', async ({context, id}) => {
    const page = await newPage(context, id)
    await page.getByText('Count: 0', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Add one'}).click()
    await page.getByText('Count: 1', {exact: true}).waitFor()
    await page.waitForFunction(() => new Promise(resolve =>
      chrome.storage.local.get('state').then(({state}) => resolve(state === 1))))
    await page.reload()
    await page.getByText('Count: 1', {exact: true}).waitFor()
    await page.evaluate(() => {
      const original = chrome.storage.local.set.bind(chrome.storage.local)
      window.__restoreSet = () => { chrome.storage.local.set = original }
      chrome.storage.local.set = async () => { throw Error('simulated storage failure') }
    })
    await page.getByRole('button', {name: 'Add one'}).click()
    await page.getByRole('status').filter({hasText: 'Could not save changes'}).waitFor()
    await page.getByText('Count: 1', {exact: true}).waitFor()
    assert.equal((await page.evaluate(() => chrome.storage.local.get('state'))).state, 1)
    await page.evaluate(() => window.__restoreSet())
    await page.reload()
    await page.getByText('Count: 1', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Add one'}).click()
    await page.getByText('Count: 2', {exact: true}).waitFor()
    await page.reload()
    await page.getByText('Count: 2', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Reset'}).click()
    await page.getByText('Count: 0', {exact: true}).waitFor()
    await page.reload()
    await page.getByText('Count: 0', {exact: true}).waitFor()
  })
}

async function testSnapshotSession() {
  await withExtension('snapshot-session', async ({context, id}) => {
    const page = await newPage(context, id)
    await page.getByRole('searchbox').fill('Ant')
    await waitLibrary(page, {query: 'Ant', short_only: false})
    await page.reload()
    await waitLibrary(page, {query: '', short_only: false})
  })
}

async function testSnapshotFull() {
  await withExtension('snapshot-full', async ({context, id}) => {
    const requests = []
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.protocol === 'chrome-extension:') requests.push(url.pathname)
    })
    await page.goto(extensionUrl(id))
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})
    for (const file of ['/core.wasm', '/library.json', '/host.js']) {
      assert.equal(requests.filter(item => item === file).length, 1,
        `expected one request for ${file}, got ${JSON.stringify(requests)}`)
    }
    const search = page.getByRole('searchbox', {name: 'Filter titles'})
    assert.ok(await search.evaluate(element => element === document.activeElement))
    await search.fill(' CAFÉ ')
    await waitLibrary(page, {query: ' CAFÉ ', short_only: false})
    assert.deepEqual(await page.locator('main p[aria-live="polite"]').allTextContents(), ['Café Moon'])
    assert.ok(await search.evaluate(element => element === document.activeElement))
    await search.fill('')
    await waitLibrary(page, {query: '', short_only: false})
    await page.getByRole('checkbox', {name: 'Short titles only'}).click()
    await waitLibrary(page, {query: '', short_only: true})
    assert.equal(await page.getByRole('button', {name: 'Short titles'}).getAttribute('aria-pressed'), 'true')
    await page.getByRole('button', {name: 'All titles'}).click()
    await waitLibrary(page, {query: '', short_only: false})
    await page.getByRole('button', {name: 'Short titles'}).click()
    await waitLibrary(page, {query: '', short_only: true})
    await page.getByRole('button', {name: 'Reset'}).click()
    await waitLibrary(page, {query: '', short_only: false})
    await search.fill('missing')
    await waitLibrary(page, {query: 'missing', short_only: false})
    assert.equal(await page.getByText('No titles match', {exact: true}).isVisible(), true)
    await search.fill('café')
    await waitLibrary(page, {query: 'café', short_only: false})
    assert.equal(await page.getByText('No titles match', {exact: true}).isVisible(), false)

    const link = page.locator('article a')
    assert.equal(await link.getAttribute('href'), 'https://books.example/catalog')
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.match(await link.getAttribute('rel'), /noopener/)
    assert.match(await link.getAttribute('rel'), /noreferrer/)
    assert.equal(normalized(await link.innerText()), 'Offline catalogue Local fixture item')
    assert.equal(await page.locator('article span[role=img]').getAttribute('aria-label'), 'Local fixture')
    assert.equal(await page.locator('article button svg').getAttribute('aria-hidden'), 'true')
    assert.equal(await page.locator('footer span').nth(1).textContent(), 'Local fixture data')
    const toggle = page.getByRole('button', {name: 'Pin catalogue'})
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
    await toggle.click()
    await page.waitForFunction(() =>
      document.querySelector('article button[aria-label="Pin catalogue"]')?.getAttribute('aria-pressed') === 'true')
    await page.getByRole('button', {name: 'Reset'}).click()
    await waitLibrary(page, {query: '', short_only: false})
    await page.waitForFunction(() =>
      document.querySelector('article button[aria-label="Pin catalogue"]')?.getAttribute('aria-pressed') === 'false')

    await search.fill('bear')
    await page.getByRole('checkbox', {name: 'Short titles only'}).click()
    await waitLibrary(page, {query: 'bear', short_only: true})
    await page.getByRole('button', {name: 'Pin catalogue'}).click()
    await page.waitForFunction(() =>
      document.querySelector('article button[aria-label="Pin catalogue"]')?.getAttribute('aria-pressed') === 'true')
    const expectedState = {rows: titles, query: 'bear', short_only: true, saved: true}
    await page.waitForFunction(expected => new Promise(resolve =>
      chrome.storage.local.get('state').then(({state}) =>
        resolve(JSON.stringify(state) === JSON.stringify(expected)))), expectedState)
    assert.deepEqual((await page.evaluate(() => chrome.storage.local.get('state'))).state, expectedState)

    await page.close()
    const reopened = await newPage(context, id)
    await reopened.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(reopened, {query: 'bear', short_only: true})
    assert.equal(await reopened.getByRole('button', {name: 'Pin catalogue'}).getAttribute('aria-pressed'), 'true')

    await reopened.evaluate(() => {
      const original = chrome.storage.local.set.bind(chrome.storage.local)
      window.__restoreSet = () => { chrome.storage.local.set = original }
      chrome.storage.local.set = async () => { throw Error('simulated storage failure') }
    })
    const checkbox = reopened.getByRole('checkbox', {name: 'Short titles only'})
    await checkbox.click()
    await reopened.getByRole('status').filter({hasText: 'Could not save changes'}).waitFor()
    assert.equal(await checkbox.isChecked(), true)
    await waitLibrary(reopened, {query: 'bear', short_only: true}, {checkStatus: false})
    assert.deepEqual((await reopened.evaluate(() => chrome.storage.local.get('state'))).state, expectedState)
    await reopened.evaluate(() => window.__restoreSet())
    await checkbox.click()
    await waitLibrary(reopened, {query: 'bear', short_only: false})
    const updated = (await reopened.evaluate(() => chrome.storage.local.get('state'))).state
    assert.equal(updated.short_only, false)
    assert.equal(updated.saved, true)

    const malformed = {rows: 'bad', query: 1, short_only: 'no', saved: false}
    await reopened.evaluate(state => chrome.storage.local.set({state}), malformed)
    await reopened.reload()
    await reopened.getByText('Unable to open popup', {exact: true}).waitFor()
    assert.deepEqual((await reopened.evaluate(() => chrome.storage.local.get('state'))).state, malformed)
    await reopened.evaluate(() => chrome.storage.local.clear())
    await reopened.getByRole('button', {name: 'Reload popup'}).click()
    await reopened.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(reopened, {query: '', short_only: false})
  })
}

async function testSnapshotField() {
  await withExtension('snapshot-field', async ({context, id}) => {
    const page = await newPage(context, id)
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})
    assert.equal(await page.evaluate(() =>
      getComputedStyle(document.body).getPropertyValue('--isolated-marker').trim()), '1')
    const search = page.getByRole('searchbox', {name: 'Filter titles'})
    await search.fill('moon')
    await waitLibrary(page, {query: 'moon', short_only: false})
    await page.waitForFunction(() => new Promise(resolve =>
      chrome.storage.local.get(null).then(value => resolve(JSON.stringify(value) === '{"query":"moon"}'))))
    await page.getByRole('checkbox', {name: 'Short titles only'}).click()
    await waitLibrary(page, {query: 'moon', short_only: true})
    await page.getByRole('button', {name: 'Pin catalogue'}).click()
    await page.waitForFunction(() =>
      document.querySelector('article button[aria-label="Pin catalogue"]')?.getAttribute('aria-pressed') === 'true')
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(null)), {query: 'moon'})
    await search.fill('bear')
    await waitLibrary(page, {query: 'bear', short_only: true})
    await page.waitForFunction(() => new Promise(resolve =>
      chrome.storage.local.get(null).then(value => resolve(JSON.stringify(value) === '{"query":"bear"}'))))
    await page.reload()
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: 'bear', short_only: false})
    assert.equal(await page.getByRole('checkbox', {name: 'Short titles only'}).isChecked(), false)
    assert.equal(await page.getByRole('button', {name: 'Pin catalogue'}).getAttribute('aria-pressed'), 'false')
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(null)), {query: 'bear'})

    await page.evaluate(() => {
      const original = chrome.storage.local.set.bind(chrome.storage.local)
      window.__restoreSet = () => { chrome.storage.local.set = original }
      chrome.storage.local.set = async () => { throw Error('simulated storage failure') }
    })
    await search.fill('ant')
    await page.getByRole('status').filter({hasText: 'Could not save changes'}).waitFor()
    assert.equal(await search.inputValue(), 'bear')
    await waitLibrary(page, {query: 'bear', short_only: false}, {checkStatus: false})
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(null)), {query: 'bear'})
    await page.evaluate(() => window.__restoreSet())
    await search.fill('ant')
    await waitLibrary(page, {query: 'ant', short_only: false})
    await page.waitForFunction(() => new Promise(resolve =>
      chrome.storage.local.get(null).then(value => resolve(JSON.stringify(value) === '{"query":"ant"}'))))

    await page.evaluate(async () => {
      await chrome.storage.local.clear()
      await chrome.storage.local.set({query: 123})
    })
    await page.reload()
    await page.getByText('Unable to open popup', {exact: true}).waitFor()
    assert.deepEqual(await page.evaluate(() => chrome.storage.local.get(null)), {query: 123})
    await page.evaluate(() => chrome.storage.local.clear())
    await page.getByRole('button', {name: 'Reload popup'}).click()
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})
  })
}

async function testAccessibility() {
  await withExtension('snapshot-full', async ({context, id}) => {
    const page = await newPage(context, id)
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})

    const semantics = await page.evaluate(() => {
      const clean = text => text.replace(/\s+/g, ' ').trim()
      const link = document.querySelector('article a')
      const toggle = document.querySelector('article button')
      return {
        lang: document.documentElement.lang,
        title: document.title,
        h1: [...document.querySelectorAll('h1')].map(h => clean(h.textContent)),
        svgsHidden: [...document.querySelectorAll('svg')].every(s => s.getAttribute('aria-hidden') === 'true'),
        inputFocused: document.activeElement === document.querySelector('input[type=search]'),
        inputType: document.querySelector('input[type=search]').type,
        navButtons: [...document.querySelectorAll('nav button')].map(b => ({
          text: clean(b.textContent), pressed: b.getAttribute('aria-pressed'), id: b.id,
        })),
        articles: document.querySelectorAll('article').length,
        link: {
          href: link.href, target: link.target, rel: link.rel, text: clean(link.innerText),
        },
        badge: {
          role: document.querySelector('article span').getAttribute('role'),
          label: document.querySelector('article span').getAttribute('aria-label'),
        },
        toggle: {
          label: toggle.getAttribute('aria-label'),
          pressed: toggle.getAttribute('aria-pressed'),
          svgHidden: toggle.querySelector('svg').getAttribute('aria-hidden'),
        },
        status: clean(document.querySelector('[role=status]').textContent),
        note: clean(document.querySelector('footer span:last-child').textContent),
        emptyHidden: document.querySelector('main p:not([aria-live])').hidden,
        mainLabel: document.querySelector('main').getAttribute('aria-label'),
        liveTexts: document.querySelectorAll('main p[aria-live="polite"]').length,
        checkboxChecked: document.querySelector('input[type=checkbox]').checked,
      }
    })
    assert.equal(semantics.lang, 'en')
    assert.equal(semantics.title, 'Offline Library')
    assert.deepEqual(semantics.h1, ['Offline Library'])
    assert.equal(semantics.svgsHidden, true)
    assert.equal(semantics.inputFocused, true)
    assert.equal(semantics.inputType, 'search')
    assert.deepEqual(semantics.navButtons, [
      {text: 'All titles', pressed: 'true', id: 'all'},
      {text: 'Short titles', pressed: 'false', id: 'short'},
    ])
    assert.equal(semantics.articles, 1)
    assert.deepEqual(semantics.link, {
      href: 'https://books.example/catalog',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'Offline catalogue Local fixture item',
    })
    assert.deepEqual(semantics.badge, {role: 'img', label: 'Local fixture'})
    assert.deepEqual(semantics.toggle, {label: 'Pin catalogue', pressed: 'false', svgHidden: 'true'})
    assert.equal(semantics.status, 'Showing 4 of 4')
    assert.equal(semantics.note, 'Local fixture data')
    assert.equal(semantics.emptyHidden, true)
    assert.equal(semantics.mainLabel, 'Titles')
    assert.equal(semantics.liveTexts, 4)
    assert.equal(semantics.checkboxChecked, false)

    const ax = await axNodes(context, page)
    const roles = new Set(['button', 'link', 'searchbox', 'textbox', 'checkbox', 'combobox'])
    const interactive = ax.filter(node => roles.has(node.role))
    assert.equal(interactive.length, 7, JSON.stringify(interactive))
    assert.ok(interactive.every(node => node.name), JSON.stringify(interactive))
    assert.equal(interactive.find(node => node.role === 'searchbox')?.name, 'Filter titles')
    assert.equal(interactive.find(node => node.role === 'checkbox')?.name, 'Short titles only')
    const allAx = interactive.find(node => node.role === 'button' && node.name === 'All titles')
    const shortAx = interactive.find(node => node.role === 'button' && node.name === 'Short titles')
    const resetAx = interactive.find(node => node.role === 'button' && node.name === 'Reset')
    const pinAx = interactive.find(node => node.role === 'button' && node.name === 'Pin catalogue')
    assert.equal(String(allAx?.pressed), 'true')
    assert.equal(String(shortAx?.pressed), 'false')
    assert.ok(resetAx)
    assert.equal(String(pinAx?.pressed), 'false')
    const linkAx = interactive.find(node => node.role === 'link')
    assert.equal(linkAx?.name, 'Offline catalogue Local fixture item')
    assert.equal(linkAx?.url, 'https://books.example/catalog')
    assert.ok(ax.find(node => node.role === 'image' && node.name === 'Local fixture'))
    assert.ok(ax.find(node => node.role === 'heading' && node.name === 'Offline Library'))
    assert.ok(ax.find(node => node.role === 'status'))
    assert.ok(ax.find(node => node.name === 'Showing 4 of 4'))

    const initial = await checkFocus(page, 'initial search focus')
    assert.equal(initial.tag, 'INPUT')
    assert.equal(initial.name, 'Filter titles')
    const tabOrder = [
      {tag: 'BUTTON', name: 'All titles'},
      {tag: 'BUTTON', name: 'Short titles'},
      {tag: 'INPUT', name: 'Short titles only'},
      {tag: 'BUTTON', name: 'Reset'},
      {tag: 'A', name: 'Offline catalogue Local fixture item'},
      {tag: 'BUTTON', name: 'Pin catalogue'},
    ]
    for (const [index, expected] of tabOrder.entries()) {
      await page.keyboard.press('Tab')
      const state = await checkFocus(page, `Tab ${index + 1} ${expected.name}`)
      assert.equal(state.tag, expected.tag)
      assert.equal(state.name, expected.name)
    }
    await page.keyboard.press('Space')
    await page.waitForFunction(() =>
      document.querySelector('article button')?.getAttribute('aria-pressed') === 'true')
    let focused = await checkFocus(page, 'pin after Space')
    assert.equal(focused.name, 'Pin catalogue')
    await page.keyboard.press('Space')
    await page.waitForFunction(() =>
      document.querySelector('article button')?.getAttribute('aria-pressed') === 'false')

    const checkbox = page.getByRole('checkbox', {name: 'Short titles only'})
    await checkbox.focus()
    await page.keyboard.press('Space')
    await waitLibrary(page, {query: '', short_only: true})
    focused = await checkFocus(page, 'checkbox after Space')
    assert.equal(focused.tag, 'INPUT')
    assert.equal(focused.name, 'Short titles only')
    await page.getByRole('button', {name: 'All titles'}).focus()
    await page.keyboard.press('Enter')
    await waitLibrary(page, {query: '', short_only: false})
    focused = await checkFocus(page, 'All titles after Enter')
    assert.equal(focused.name, 'All titles')
    await page.getByRole('button', {name: 'Short titles'}).focus()
    await page.keyboard.press('Space')
    await waitLibrary(page, {query: '', short_only: true})
    focused = await checkFocus(page, 'Short titles after Space')
    assert.equal(focused.name, 'Short titles')
    await page.getByRole('button', {name: 'Reset'}).focus()
    await page.keyboard.press('Enter')
    await waitLibrary(page, {query: '', short_only: false})
    focused = await checkFocus(page, 'Reset after Enter')
    assert.equal(focused.name, 'Reset')

    const search = page.getByRole('searchbox', {name: 'Filter titles'})
    await search.focus()
    await page.keyboard.type('Ant')
    await waitLibrary(page, {query: 'Ant', short_only: false})
    assert.equal(await search.inputValue(), 'Ant')
    focused = await checkFocus(page, 'search after typing')
    assert.equal(focused.tag, 'INPUT')
    assert.equal(focused.name, 'Filter titles')
    await search.fill('The')
    await search.evaluate(element => element.setSelectionRange(2, 2))
    await page.keyboard.type('e')
    await waitLibrary(page, {query: 'Thee', short_only: false})
    assert.equal(await search.evaluate(element => element.selectionStart), 3)
    assert.ok(await search.evaluate(element => element === document.activeElement))
    assert.equal(await page.getByText('No titles match', {exact: true}).isVisible(), true)
    focused = await checkFocus(page, 'search with no matches')
    assert.equal(focused.name, 'Filter titles')
  })
}

async function testResidentPlain() {
  await withExtension('resident-plain', async ({context, id}) => {
    const requests = []
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.protocol === 'chrome-extension:') requests.push(url.pathname)
    })
    await page.goto(extensionUrl(id))
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})
    function checkPopupRequests() {
      assert.equal(requests.includes('/host.js'), false, JSON.stringify(requests))
      for (const file of ['/core.wasm', '/library.json']) {
        assert.equal(requests.filter(item => item === file).length, 1, JSON.stringify(requests))
      }
    }
    checkPopupRequests()

    const search = page.getByRole('searchbox', {name: 'Filter titles'})
    await page.evaluate(() => {
      window.__originalNodes = [...document.querySelectorAll(
        'h1, input[type=search], main p[aria-live="polite"]')]
      window.__blurs = 0
      document.querySelector('input[type=search]').addEventListener('blur', () => { window.__blurs++ })
    })
    await search.evaluate(element => {
      element.value = 'The'
      element.dispatchEvent(new Event('input', {bubbles: true}))
    })
    await waitLibrary(page, {query: 'The', short_only: false})
    const reuse = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('h1, input[type=search], main p[aria-live="polite"]')]
      const old = window.__originalNodes
      return {
        h1: old[0] === nodes[0],
        search: old[1] === nodes[1],
        ant: old[2] === nodes[2],
        bear: old[3] === nodes[3],
        thirdReused: old[4] === nodes[4] && old[4].textContent === 'The Long Library Book',
        extraRemoved: !old[5].isConnected && !nodes.includes(old[5]),
      }
    })
    assert.deepEqual(reuse, {h1: true, search: true, ant: true, bear: true,
      thirdReused: true, extraRemoved: true})
    assert.ok(await search.evaluate(element => element === document.activeElement))
    await page.keyboard.type(' x')
    await waitLibrary(page, {query: 'The x', short_only: false})
    assert.equal(await page.evaluate(() => window.__blurs), 0)
    await search.fill('')
    await waitLibrary(page, {query: '', short_only: false})
    assert.equal(await page.evaluate(() => window.__blurs), 0)

    const hostImport = await page.evaluate(async () => {
      const originalFetch = window.fetch
      const calls = []
      window.fetch = (...args) => {
        calls.push(String(args[0]))
        return originalFetch(...args)
      }
      try {
        const host = await import('./host.js')
        return {calls, names: Object.keys(host).sort()}
      } finally {
        window.fetch = originalFetch
      }
    })
    assert.deepEqual(hostImport, {
      calls: [],
      names: ['captureTab', 'createBridge', 'createModel', 'loadCore', 'parseMessage'].sort(),
    })
    await waitLibrary(page, {query: '', short_only: false})

    const isolation = await page.evaluate(async () => {
      const {createModel} = await import('./host.js')
      async function make() {
        let output
        let fail
        const model = await createModel((kind, action, text) => {
          if (fail) throw Error('View failed')
          if (kind === 1) output.push(text)
        })
        return {
          dispatch: model.dispatch,
          render(throws = false) {
            output = []
            fail = throws
            model.render()
            return output
          },
        }
      }
      const a = await make()
      const b = await make()
      const edit = value => ({Input: {action: 1, value}})
      await a.dispatch(edit('Bear'))
      let rejected = 0
      for (const event of [{}, edit(42), edit(undefined)]) {
        try {
          await a.dispatch(event)
        } catch {
          rejected++
        }
      }
      let error
      try {
        a.render(true)
      } catch (caught) {
        error = caught.message
      }
      const afterFailure = a.render()
      await b.dispatch(edit('Ant'))
      await a.dispatch(edit('Moon'))
      return {rejected, error, afterFailure, a: a.render(), b: b.render()}
    })
    assert.deepEqual(isolation, {
      rejected: 3,
      error: 'View failed',
      afterFailure: ['The Bear'],
      a: ['Café Moon'],
      b: ['The Ant'],
    })

    await search.fill('Ant')
    await waitLibrary(page, {query: 'Ant', short_only: false})
    await page.getByRole('checkbox', {name: 'Short titles only'}).click()
    await waitLibrary(page, {query: 'Ant', short_only: true})
    await page.getByRole('button', {name: 'Pin catalogue'}).click()
    await page.waitForFunction(() =>
      document.querySelector('article button[aria-label="Pin catalogue"]')?.getAttribute('aria-pressed') === 'true')
    requests.length = 0
    await page.reload()
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})
    checkPopupRequests()
    assert.equal(await page.getByRole('button', {name: 'Pin catalogue'}).getAttribute('aria-pressed'), 'false')

    await search.evaluate(element => {
      element.value = 'bad-link'
      element.dispatchEvent(new Event('input', {bubbles: true}))
      document.querySelector('article button[aria-label="Pin catalogue"]').click()
    })
    await page.getByRole('status').filter({hasText: 'Could not apply change'}).waitFor()
    assert.equal(await page.getByRole('button', {name: 'Pin catalogue'}).count(), 0)
    assert.equal(await page.getByRole('button', {name: 'Reload popup'}).count(), 1)
    requests.length = 0
    await page.getByRole('button', {name: 'Reload popup'}).click()
    await page.getByRole('heading', {name: 'Offline Library'}).waitFor()
    await waitLibrary(page, {query: '', short_only: false})
    checkPopupRequests()
  })
}

async function testSnapshotWorker() {
  await withExtension('snapshot-worker', async ({context, id}) => {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker')
    const page = await newPage(context, id)
    await page.getByRole('heading', {name: 'Offline Bridge'}).waitFor()
    await page.getByText('Choose a check.', {exact: true}).waitFor()

    await page.getByRole('button', {name: 'Read page'}).click()
    await page.getByText('Page unavailable', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Check worker'}).click()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    assert.deepEqual((await page.evaluate(() => chrome.storage.local.get('state'))).state,
      {summary: 'Worker ready'})

    await page.getByRole('button', {name: 'Clear'}).click()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    await stopWorker(page, worker)
    await page.getByRole('button', {name: 'Check worker'}).click()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    const restarted = context.serviceWorkers().find(item => item.url() === worker.url()) ||
      context.serviceWorkers()[0]
    assert.equal(await restarted.evaluate(() => self.priorInstance), undefined)

    for (const request of ['{', '{}', '{"label":1}', '{"label":"a","n":9007199254740993}',
      JSON.stringify({label: 'x'.repeat(65536)})]) {
      const answer = await page.evaluate(request =>
        chrome.runtime.sendMessage({type: 'blood.worker.v1', request}), request)
      assert.deepEqual(answer, {error: 'Worker unavailable'})
    }
    await page.getByRole('button', {name: 'Check worker'}).click()
    await page.getByText('Worker ready', {exact: true}).waitFor()

    for (const reply of ['throw', {reply: '{}'}, {reply: '{"message":42}'}]) {
      await page.evaluate(answer => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime)
        chrome.runtime.sendMessage = async () => {
          chrome.runtime.sendMessage = send
          if (answer === 'throw') throw Error('simulated disconnect')
          return answer
        }
      }, reply)
      await page.getByRole('button', {name: 'Check worker'}).click()
      await page.getByText('Worker unavailable', {exact: true}).waitFor()
      await page.getByRole('button', {name: 'Check worker'}).click()
      await page.getByText('Worker ready', {exact: true}).waitFor()
    }

    await page.evaluate(() => {
      const original = chrome.storage.local.set.bind(chrome.storage.local)
      window.__restoreSet = () => { chrome.storage.local.set = original }
      chrome.storage.local.set = async () => { throw Error('simulated storage failure') }
    })
    await page.getByRole('button', {name: 'Clear'}).click()
    await page.getByRole('status').filter({hasText: 'Could not save changes'}).waitFor()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    assert.deepEqual((await page.evaluate(() => chrome.storage.local.get('state'))).state,
      {summary: 'Worker ready'})
    await page.evaluate(() => window.__restoreSet())
    await page.reload()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Clear'}).click()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    assert.deepEqual((await page.evaluate(() => chrome.storage.local.get('state'))).state,
      {summary: 'Choose a check.'})
  })
}

async function testResidentWorker() {
  await withExtension('resident-worker', async ({context, id}) => {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker')
    const page = await newPage(context, id)
    await page.getByRole('heading', {name: 'Offline Bridge'}).waitFor()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    const requests = []
    await routeBrowserFixture(context, requests,
      '<html lang="fr"><title>Café &lt;b&gt;🌙</title><h1>One</h1><h3>Two</h3></html>')
    const target = await context.newPage()
    target.setDefaultTimeout(5000)
    await target.goto('https://example.org/intro')
    await target.bringToFront()

    const read = page.getByRole('button', {name: 'Read page'})
    const clear = page.getByRole('button', {name: 'Clear'})
    const checkWorker = page.getByRole('button', {name: 'Check worker'})
    const titleMessage = 'Page: Café <b>🌙 · fr · Headings: 2'

    // Invalid requests must not start Wasm. A failed first load must be retryable.
    await worker.evaluate(() => {
      const fetch = self.fetch.bind(self)
      self.loads = 0
      self.fetch = (...args) => {
        if (++self.loads === 1) return Promise.reject(Error('Simulated worker load failure'))
        return fetch(...args)
      }
    })
    const rejected = await page.evaluate(() => chrome.runtime.sendMessage({type:'blood.worker.v1', request:'{'}))
    assert.deepEqual(rejected, {error:'Worker unavailable'})
    assert.equal(await worker.evaluate(() => self.loads), 0)
    await checkWorker.click()
    await page.getByText('Worker unavailable', {exact: true}).waitFor()
    await checkWorker.click()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    assert.equal(await worker.evaluate(() => self.loads), 2)

    await read.click()
    await page.getByText(titleMessage, {exact: true}).waitFor()
    assert.equal(await page.locator('main b').count(), 0)
    const direct = await page.evaluate(async () => {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true})
      return chrome.tabs.sendMessage(tab.id, 'blood.snapshot.v1').catch(() => null)
    })
    assert.ok(direct == null)

    await clear.click()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    await checkWorker.click()
    await page.getByText('Worker ready', {exact: true}).waitFor()

    await stopWorker(page, worker)
    await target.bringToFront()
    await read.click()
    await page.getByText(titleMessage, {exact: true}).waitFor()
    let activeWorker = context.serviceWorkers().find(item => item.url() === worker.url()) ||
      context.serviceWorkers()[0]
    assert.equal(await activeWorker.evaluate(() => self.priorInstance), undefined)

    await stopWorker(page, activeWorker)
    await checkWorker.click()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    activeWorker = context.serviceWorkers().find(item => item.url() === worker.url()) ||
      context.serviceWorkers()[0]
    assert.equal(await activeWorker.evaluate(() => self.priorInstance), undefined)

    // Capture a valid target, then switch the active tab in the same window
    // before delivery. The original tab still has an eligible content script.
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime)
      chrome.runtime.sendMessage = async message => {
        chrome.runtime.sendMessage = send
        const popup = await chrome.tabs.getCurrent()
        await chrome.tabs.update(popup.id, {active: true})
        const original = await chrome.tabs.get(message.tabId)
        window.targetAtDelivery = {active: original.active, sameWindow: original.windowId === popup.windowId}
        return send(message)
      }
    })
    await target.bringToFront()
    await read.click()
    await page.getByText('Page unavailable', {exact: true}).waitFor()
    assert.deepEqual(await page.evaluate(() => window.targetAtDelivery), {active: false, sameWindow: true})

    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime)
      chrome.runtime.sendMessage = async message => {
        chrome.runtime.sendMessage = send
        const {tabId, windowId} = message
        const other = await chrome.windows.create({tabId})
        try {
          window.crossWindow = await send({...message, windowId: other.id})
          window.movedWindow = await send(message)
        } finally {
          await chrome.tabs.move(tabId, {windowId, index: -1})
          await chrome.tabs.update(tabId, {active: true})
        }
        return await send(message)
      }
    })
    await target.bringToFront()
    await read.click()
    await page.getByText(titleMessage, {exact: true}).waitFor()
    assert.deepEqual(await page.evaluate(() => window.crossWindow), {error: 'Page unavailable'})
    assert.deepEqual(await page.evaluate(() => window.movedWindow), {error: 'Page unavailable'})

    await page.evaluate(() => {
      const query = chrome.tabs.query.bind(chrome.tabs)
      chrome.tabs.query = options => new Promise(resolve => {
        chrome.tabs.query = query
        window.resumeLookup = () => resolve(query(options))
      })
      const send = chrome.runtime.sendMessage.bind(chrome.runtime)
      window.sent = []
      chrome.runtime.sendMessage = message => {
        window.sent.push(message.type)
        return send(message)
      }
      const delay = window.setTimeout
      window.setTimeout = (fn, ms, ...args) => delay(fn, ms === 5000 ? 100 : ms, ...args)
      window.restoreTimer = () => { window.setTimeout = delay }
    })
    await clear.click()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    await read.click()
    await page.getByText('Page unavailable', {exact: true}).waitFor()
    await page.evaluate(() => {
      window.restoreTimer()
      window.resumeLookup()
    })
    await checkWorker.click()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    assert.deepEqual(await page.evaluate(() => window.sent), ['blood.worker.v1'])

    await target.evaluate(() => { document.title = 'x'.repeat(511) + '🚀' })
    await target.bringToFront()
    await clear.click()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    await read.click()
    await page.getByText(`Page: ${'x'.repeat(511)}� · fr · Headings: 2`, {exact: true}).waitFor()

    for (const url of ['https://sub.example.org/page', 'http://example.org/page',
      'https://elsewhere.test/page']) {
      await target.goto(url)
      await target.bringToFront()
      await clear.click()
      await page.getByText('Choose a check.', {exact: true}).waitFor()
      await read.click()
      await page.getByText('Page unavailable', {exact: true}).waitFor()
    }

    await target.goto('https://example.org/final')
    await target.bringToFront()
    await clear.click()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
    await checkWorker.click()
    await page.getByText('Worker ready', {exact: true}).waitFor()
    await page.reload()
    await page.getByRole('heading', {name: 'Offline Bridge'}).waitFor()
    await page.getByText('Choose a check.', {exact: true}).waitFor()
  })
}

const SITE_HTML = `<!doctype html>
<html lang="en">
<head><title>Site fixture</title></head>
<body>
  <div id="one" data-item-path="/item/12345678901234567890">First</div>
  <div id="bad" data-item-path="/item/abc">Bad</div>
  <div id="long" data-item-path="/item/123456789012345678901">Long</div>
  <div id="other" data-item-path="https://example.org/item/42">Other</div>
  <div id="empty" data-item-path="">Empty</div>
</body>
</html>`

async function testSiteAction() {
  await withExtension('site-action', async ({context, id}) => {
    const requests = []
    await routeBrowserFixture(context, requests, SITE_HTML)
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    await page.goto('https://example.org/page')
    await page.waitForFunction(() =>
      document.querySelectorAll('[data-isolated-adapter]').length === 1)
    const link = page.locator('#one a[data-isolated-adapter]')
    const href = 'https://tools.example/open?id=12345678901234567890'
    assert.equal(await link.getAttribute('href'), href)
    assert.equal(await link.getAttribute('aria-label'), 'Open in tools')
    assert.equal(await link.getAttribute('title'), 'Open in tools')
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer')
    assert.equal(await link.textContent(), 'Open in tools')
    for (const idSelector of ['#bad', '#long', '#other', '#empty']) {
      assert.equal(await page.locator(`${idSelector} a`).count(), 0, idSelector)
    }
    assert.equal(requests.some(url => url.startsWith('https://tools.example/')), false)

    await page.evaluate(() => {
      window.parentClicked = false
      document.querySelector('#one').addEventListener('click', () => { window.parentClicked = true })
    })
    const clickOpened = context.waitForEvent('page')
    await link.click()
    const clicked = await clickOpened
    clicked.setDefaultTimeout(5000)
    await clicked.waitForURL(href)
    await clicked.waitForLoadState('domcontentloaded')
    assert.equal(await clicked.title(), 'Opened')
    assert.equal(await clicked.evaluate(() => window.opener === null), true)
    assert.equal(await page.evaluate(() => window.parentClicked), false)
    await clicked.close()
    await page.bringToFront()

    await link.focus()
    const keyOpened = context.waitForEvent('page')
    await page.keyboard.press('Enter')
    const keyTarget = await keyOpened
    keyTarget.setDefaultTimeout(5000)
    await keyTarget.waitForURL(href)
    await keyTarget.waitForLoadState('domcontentloaded')
    assert.equal(await keyTarget.evaluate(() => window.opener === null), true)
    assert.equal(await page.evaluate(() => window.parentClicked), false)
    await keyTarget.close()
    await page.bringToFront()

    const status = await context.newPage()
    status.setDefaultTimeout(5000)
    await page.bringToFront()
    await status.goto(extensionUrl(id, 'status.html'))
    await status.waitForSelector('[data-state="ready"]')
    assert.equal(await status.locator('#counts').textContent(), '1 links')
    assert.equal(await status.locator('#status').textContent(), 'Adapter ready')
    await status.close()
    await page.bringToFront()

    await page.evaluate(() => {
      const added = document.createElement('div')
      added.id = 'added'
      added.setAttribute('data-item-path', '/item/7')
      added.textContent = 'Added'
      document.body.append(added)
      document.querySelector('#bad').setAttribute('data-item-path', '/item/8')
      document.querySelector('#other').setAttribute('data-item-path', '/item/<img>')
      document.querySelector('#long').remove()
    })
    await page.waitForFunction(() =>
      document.querySelectorAll('[data-isolated-adapter]').length === 3)
    assert.equal(await page.locator('#bad a').getAttribute('href'),
      'https://tools.example/open?id=8')
    assert.equal(await page.locator('#added a').getAttribute('href'),
      'https://tools.example/open?id=7')
    assert.equal(await page.locator('#other a').count(), 0)
    assert.equal(await page.locator('#long').count(), 0)
    await page.evaluate(() =>
      document.querySelector('#one').setAttribute('data-item-path', '/item/x'))
    await page.waitForFunction(() =>
      document.querySelectorAll('[data-isolated-adapter]').length === 2)
    assert.equal(await page.locator('#one a').count(), 0)

    for (const url of ['https://sub.example.org/page', 'https://elsewhere.test/page',
      'http://example.org/page']) {
      await page.goto(url)
      assert.equal(await page.locator('[data-isolated-adapter]').count(), 0, url)
    }
    await page.bringToFront()
    const unreachable = await context.newPage()
    unreachable.setDefaultTimeout(5000)
    await page.bringToFront()
    await unreachable.goto(extensionUrl(id, 'status.html'))
    await unreachable.waitForSelector('[data-state="unreachable"]')
    assert.equal(await unreachable.locator('#status').textContent(), 'Site unavailable')
    await unreachable.close()
  })
}

async function testSitePlain() {
  await withExtension('site-plain', async ({context, id}) => {
    const requests = []
    await routeBrowserFixture(context, requests, SITE_HTML)
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    await page.goto('https://example.org/plain')
    await page.waitForFunction(() =>
      document.querySelectorAll('[data-isolated-adapter]').length === 1)
    assert.equal(await page.locator('#one a').getAttribute('href'),
      'https://tools.example/open?id=12345678901234567890')
    assert.equal(await page.locator('#bad a').count(), 0)
    const manifest = JSON.parse(fs.readFileSync(path.join(built('site-plain'), 'manifest.json'), 'utf8'))
    assert.equal(manifest.action, undefined)
    assert.equal(fs.existsSync(path.join(built('site-plain'), 'status.html')), false)
  })
}

const tests = [
  ['integer session', testIntegerSession],
  ['integer storage failure recovery', testIntegerStorage],
  ['snapshot session', testSnapshotSession],
  ['snapshot full storage and rollback', testSnapshotFull],
  ['snapshot field storage and failure recovery', testSnapshotField],
  ['accessibility and focus', testAccessibility],
  ['resident model, reuse and failure recovery', testResidentPlain],
  ['snapshot worker wake, page denial and recovery', testSnapshotWorker],
  ['resident worker wake and page permissions', testResidentWorker],
  ['generic site adapter with action page', testSiteAction],
  ['generic site adapter without action page', testSitePlain],
]

if (process.argv.includes('--developer')) {
  tests.push(['guide note preview, clear and reset', () => withExtension('note', async ({context, id}) => {
    const page = await newPage(context, id)
    const input = page.getByRole('searchbox', {name: 'Draft'})
    await input.fill('tea')
    await page.getByText('Preview: tea', {exact: true}).waitFor()
    await page.getByRole('button', {name: 'Clear'}).click()
    await page.getByText('Preview:', {exact: true}).waitFor()
    assert.equal(await input.inputValue(), '')
    await input.fill('coffee')
    await page.getByText('Preview: coffee', {exact: true}).waitFor()
    await page.reload()
    assert.equal(await input.inputValue(), '')
  })])
}

async function main() {
  for (const [label, run] of tests) {
    process.stdout.write(`browser ${label} ... `)
    await run()
    console.log('ok')
  }
  console.log(`Isolated browser suite passed ${tests.length} groups`)
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
