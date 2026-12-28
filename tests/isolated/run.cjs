#!/usr/bin/env node
'use strict'

// Stage only the allowlisted framework, fixtures, suite and pinned local
// Playwright package into a disposable directory outside the checkout. Run
// the offline build and browser suite there, then remove the directory.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawnSync} = require('node:child_process')

const REPO = path.resolve(__dirname, '..', '..')

const ALLOWLIST = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'framework/__init__.py',
  'framework/build.py',
  'framework/package.template',
  'framework/runtime.blood',
  'framework/integer.blood',
  'framework/structured.blood',
  'framework/snapshot.blood',
  'framework/resident.blood',
  'framework/messaging.blood',
  'framework/snapshot_delivery.blood',
  'framework/resident_delivery.blood',
  'framework/popup.html',
  'framework/popup.js',
  'framework/host.js',
  'framework/worker.js',
  'framework/content.js',
  'framework/style.css',
  'framework/site.py',
  'framework/site.js',
  'framework/site.blood',
  'tests/isolated/browser.cjs',
  'tests/isolated/stop-worker.cjs',
  'tests/isolated/run.cjs',
  'tests/isolated/inside.cjs',
  'tests/isolated/contract_test.py',
  'tests/isolated/browser_test.cjs',
  'tests/isolated/README.md',
  'tests/isolated/fixtures/counter.blood',
  'tests/isolated/fixtures/library.blood',
  'tests/isolated/fixtures/library.json',
  'tests/isolated/fixtures/bridge.blood',
  'tests/isolated/fixtures/custom.css',
  'tests/isolated/fixtures/site/app.blood',
  'tests/isolated/fixtures/site/content.js',
  'tests/isolated/fixtures/site/status.html',
  'tests/isolated/fixtures/site/status.js',
]

const developer = process.argv.includes('--developer')
if (developer) ALLOWLIST.push(
  'fanglet.py', 'starters/tally.blood', 'starters/note.blood',
  'DEVELOPING.md', 'tests/isolated/developer_test.py',
)

const DEPENDENCIES = [
  'node_modules/playwright-core',
]

function outsideCheckout(directory) {
  const resolved = fs.realpathSync(directory)
  return resolved !== REPO && !resolved.startsWith(REPO + path.sep)
}

function stagingBase() {
  const candidates = [process.env.TMPDIR, os.tmpdir(), '/tmp']
    .filter(Boolean)
    .map(value => path.resolve(value))
  const base = candidates.find(value => fs.existsSync(value) && fs.statSync(value).isDirectory() && outsideCheckout(value))
  if (!base) throw Error('No disposable temporary directory outside the checkout is available')
  return fs.realpathSync(base)
}

function resolveTool(envName, required = false) {
  const supplied = process.env[envName]
  if (!supplied) {
    if (required) throw Error(`Set ${envName} to the Chromium executable path`)
    return undefined
  }
  const candidate = path.resolve(supplied)
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw Error(`${envName} must point to an executable file: ${candidate}`)
  }
  fs.accessSync(candidate, fs.constants.X_OK)
  // Preserve the symlink basename. For example, LLD uses argv[0] to select its driver.
  return candidate
}

function stage(base, chromium, wasmLd) {
  const root = fs.mkdtempSync(path.join(base, 'blood-isolated-'))
  try {
    for (const entry of ALLOWLIST) {
      const source = path.join(REPO, entry)
      const target = path.join(root, entry)
      fs.mkdirSync(path.dirname(target), {recursive: true})
      if (fs.realpathSync(source) !== source) throw Error(`Unexpected symlink in ${entry}`)
      fs.copyFileSync(source, target)
    }
    for (const entry of DEPENDENCIES) {
      const source = path.join(REPO, entry)
      const target = path.join(root, entry)
      fs.mkdirSync(path.dirname(target), {recursive: true})
      fs.cpSync(source, target, {recursive: true, filter(file) {
        if (fs.lstatSync(file).isSymbolicLink()) throw Error(`Unexpected symlink in ${file}`)
        return true
      }})
    }
    const packageLock = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8'))
    const dependencyVersion = packageLock.packages?.['node_modules/playwright-core']?.version
    const installedVersion = JSON.parse(fs.readFileSync(
      path.join(root, 'node_modules/playwright-core/package.json'), 'utf8')).version
    if (!dependencyVersion || dependencyVersion !== installedVersion) {
      throw Error(`Local Playwright version ${installedVersion} does not match package-lock pin ${dependencyVersion}`)
    }
    console.log(`Staged ${ALLOWLIST.length} allowlisted files and local playwright-core ${installedVersion}`)
    console.log(`Browser: ${chromium}`)
    console.log(`Linker: ${wasmLd || 'wasm-ld on PATH'}`)
    return root
  } catch (error) {
    fs.rmSync(root, {recursive: true, force: true})
    throw error
  }
}

function main() {
  const chromium = resolveTool('CHROMIUM', true)
  const wasmLd = resolveTool('BLOOD_WASM_LD')
  const root = stage(stagingBase(), chromium, wasmLd)
  const cleanup = () => fs.rmSync(root, {recursive: true, force: true})
  const stop = signal => {
    cleanup()
    process.kill(process.pid, signal)
  }
  process.once('SIGINT', () => stop('SIGINT'))
  process.once('SIGTERM', () => stop('SIGTERM'))
  let passed = false
  try {
    const env = {
      ...process.env,
      CHROMIUM: chromium,
      BLOOD_TOOLCHAIN_AUTO: '0',
      BLOOD_OFFLINE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      ISOLATED_STAGE: root,
      PYTHONNOUSERSITE: '1',
    }
    if (wasmLd) env.BLOOD_WASM_LD = wasmLd
    else delete env.BLOOD_WASM_LD
    for (const name of ['NODE_PATH', 'NODE_OPTIONS', 'PYTHONPATH']) delete env[name]
    const result = spawnSync(process.execPath,
      [path.join(root, 'tests/isolated/inside.cjs'), ...(developer ? ['--developer'] : [])], {
        cwd: root,
        env,
        stdio: 'inherit',
      })
    if (result.error) throw result.error
    if (result.signal) throw Error(`Staged suite terminated by ${result.signal}`)
    if (result.status !== 0) process.exitCode = result.status ?? 1
    else passed = true
  } finally {
    cleanup()
    if (passed) console.log(`Isolated suite passed; removed ${root}`)
  }
}

try {
  main()
} catch (error) {
  console.error(error.stack || error)
  process.exitCode = 1
}
