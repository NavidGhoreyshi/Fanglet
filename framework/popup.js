import { captureTab, createModel } from './host.js'

const header = document.querySelector('header')
const nav = document.querySelector('nav')
const main = document.querySelector('main')
const status = document.querySelector('[role=status]')
const note = status.nextElementSibling
let previous = new Map()
const edits = new WeakMap()
let model
let queue = Promise.resolve()
let mounted = false
let stopped = false
let frame

function send(event, control) {
  if (control) edits.set(control, event)
  queue = queue.then(async () => {
    if (stopped) return
    let failed = false
    try {
      await model.dispatch(event)
    } catch {
      failed = true
    }
    // An older write may finish while the user has already typed a newer value.
    if (control && edits.get(control) === event) edits.delete(control)
    if (event.Input) main.scrollTop = 0
    render()
    if (failed) status.textContent = 'Could not save changes'
  }).catch(() => stop('Could not apply change'))
}

function element(tag, text = '') {
  const el = document.createElement(tag)
  el.textContent = text
  return el
}

function button(action, label) {
  const el = element('button', label)
  el.dataset.action = action
  el.onclick = () => send({Click: {action}})
  return el
}

// Retain only the last view. Interactive controls use action identity, plain text
// uses its position. A changed payload replaces controls with captured requests.
function retain(key, create, payload) {
  const old = previous.get(key)
  const entry = old && old.payload === payload && !frame.nodes.has(key)
    ? old : {el: create(), payload}
  frame.nodes.set(key, entry)
  return entry.el
}

function setText(el, value) {
  if (el.textContent !== value) el.textContent = value
}

function input(action, type, label) {
  const el = retain(`${type}:${action}`, () => {
    const node = element('input')
    node.type = type
    node.dataset.action = action
    if (type === 'search') {
      node.oninput = () => send({Input: {action, value: node.value}}, node)
    } else {
      node.onchange = () => send({Check: {action, checked: node.checked}}, node)
    }
    return node
  })
  if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label)
  return el
}

function linkRow(action, row) {
  const article = element('article')
  const link = element('a', row.title)
  link.dataset.action = `link-${action}`
  const url = new URL(row.url)
  if (url.protocol !== 'https:') throw Error('Expected an HTTPS link')
  link.href = url.href
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  link.append(element('small', row.subtitle))
  const badge = element('span', row.badge)
  badge.setAttribute('role', 'img')
  badge.setAttribute('aria-label', row.badge_label)
  const toggle = button(action, '')
  toggle.setAttribute('aria-label', row.action_label)
  toggle.setAttribute('aria-pressed', row.selected)
  toggle.innerHTML = '<svg width="17" viewBox="0 0 20 24" aria-hidden="true"><path d="M3 2h14v19l-7-5-7 5Z"/></svg>'
  article.append(link, badge, toggle)
  return article
}

function emit(kind, action, payload) {
  const body = frame.body
  switch (kind) {
    case 0: {
      const parent = model.structured ? frame.headings : body
      const heading = retain(`heading:${parent.length}`, () => element('h1'))
      setText(heading, payload)
      parent.push(heading)
      break
    }
    case 1: {
      const p = retain(`text:${body.length}`, () => {
        const node = element('p')
        node.setAttribute('aria-live', 'polite')
        return node
      })
      setText(p, payload)
      body.push(p)
      break
    }
    case 2: body.push(retain(`button:${action}`, () => button(action, payload), payload)); break
    case 3: {
      const [label, value] = JSON.parse(payload)
      const el = input(action, 'search', label)
      if (el.placeholder !== label) el.placeholder = label
      if (!edits.has(el) && el.value !== value) el.value = value
      frame.inputs.push(el)
      break
    }
    case 4: case 5: {
      const el = input(action, 'checkbox', payload)
      if (!edits.has(el)) el.checked = kind === 5
      const label = retain(`label:${action}`, () => element('label'))
      if (label.firstChild !== el) label.replaceChildren(el, ' ' + payload)
      else setText(label.lastChild, ' ' + payload)
      body.push(label)
      break
    }
    case 6: frame.status = payload; break
    case 7: case 8: {
      const el = retain(`filter:${action}`, () => {
        const [id, label] = JSON.parse(payload)
        const node = button(action, label)
        node.id = id
        node.onclick = () => {
          main.scrollTop = 0
          send({Click: {action}})
        }
        return node
      }, payload)
      if (el.ariaPressed !== String(kind === 8)) el.ariaPressed = String(kind === 8)
      frame.filters.push(el)
      break
    }
    case 9: frame.label = payload; break
    case 10: body.push(retain(`row:${action}`, () => linkRow(action, JSON.parse(payload)), payload)); break
    case 11: case 12: {
      const message = retain(`empty:${body.length}`, () => element('p'))
      setText(message, payload)
      if (message.hidden !== (kind === 12)) message.hidden = kind === 12
      body.push(message)
      break
    }
    case 13: frame.note = payload; break
    case 14: case 15: {
      body.push(retain(`${kind}:${action}`, () => {
        const [label, request] = JSON.parse(payload)
        const el = button(action, label)
        el.onclick = () => {
          // Capture the tab at click time, before waiting on earlier popup writes.
          const target = kind === 15 ? captureTab() : null
          send({Worker: {action, request, target}})
        }
        return el
      }, payload))
      break
    }
    default: throw Error('Unknown control')
  }
}

function reconcile(parent, children) {
  // Remove obsolete siblings first. Moving even an unchanged input with
  // insertBefore can blur it and interrupt an active composition.
  const keep = new Set(children)
  for (let node = parent.lastElementChild; node;) {
    const prev = node.previousElementSibling
    if (!keep.has(node)) node.remove()
    node = prev
  }
  let cursor = parent.firstElementChild
  for (const child of children) {
    if (child === cursor) cursor = cursor.nextElementSibling
    else if (child.parentNode === parent && parent.moveBefore) parent.moveBefore(child, cursor)
    else parent.insertBefore(child, cursor)
  }
}

// A rejected view can leave the previous actions out of sync with State.
// Retire that view and its queued events before offering a fresh session.
function stop(message) {
  stopped = true
  previous.clear()
  frame = null
  header.replaceChildren()
  const reload = element('button', 'Reload popup')
  reload.onclick = () => location.reload()
  main.replaceChildren(reload)
  main.removeAttribute('aria-label')
  note.textContent = ''
  status.textContent = message
}

function render() {
  const focused = document.activeElement.dataset.action
  const scroll = main.scrollTop
  frame = {nodes: new Map(), headings: [], inputs: [], filters: [], body: [],
    label: null, status: '', note: ''}
  model.render()
  reconcile(header, [...frame.headings, ...frame.inputs, nav])
  reconcile(nav, frame.filters)
  reconcile(main, frame.body)
  if (main.getAttribute('aria-label') !== frame.label) {
    if (frame.label === null) main.removeAttribute('aria-label')
    else main.setAttribute('aria-label', frame.label)
  }
  if (nav.hidden !== !frame.filters.length) nav.hidden = !frame.filters.length
  setText(note, frame.note)
  setText(status, frame.status)
  previous = frame.nodes
  if (scroll) main.scrollTop = scroll
  const first = frame.inputs[0]
  if (!mounted) first?.focus()
  else if (focused !== undefined && document.activeElement.dataset.action !== focused) {
    const target = document.querySelector(`[data-action="${focused}"]`) || first
    target?.focus()
  }
  mounted = true
}

async function start() {
  document.title = chrome.runtime.getManifest().name
  model = await createModel(emit)
  render()
}
start().catch(() => stop('Unable to open popup'))
