'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')

const root = process.cwd()
assert.equal(root, process.env.ISOLATED_STAGE,
  'The isolated runner must execute from its disposable staging directory')

const developer = process.argv.includes('--developer')
const entries = ['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'framework', 'node_modules', 'tests']
if (developer) entries.push('DEVELOPING.md', 'fanglet.py', 'starters')
assert.deepEqual(fs.readdirSync(root).sort(), entries.sort(),
  'Unexpected source or generated files in the isolated stage')
assert.deepEqual(fs.readdirSync(path.join(root, 'tests')), ['isolated'])
if (developer) {
  assert.deepEqual(fs.readdirSync(path.join(root, 'starters')).sort(), ['note.blood', 'tally.blood'])
}
assert.equal(fs.existsSync(path.join(root, 'tests/isolated/developer_test.py')), developer)

function run(command, args, label) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.signal) throw Error(`${label} terminated by ${result.signal}`)
  if (result.status !== 0) throw Error(`${label} failed with status ${result.status}`)
}

function build(args, label) {
  console.log(`build ${label}`)
  run('python3', ['-B', 'framework/build.py', ...args], label)
}

function siteBuild(source, output, name, match) {
  console.log(`site ${output}`)
  run('python3', ['-B', '-m', 'framework.site', source, output,
    '--name', name, '--match', match], output)
}

// Build the same adapter without its optional status page.
const fixtures = path.join(root, 'tests/isolated/fixtures')
fs.mkdirSync(path.join(fixtures, 'site-plain'))
for (const file of ['app.blood', 'content.js']) {
  fs.copyFileSync(path.join(fixtures, 'site', file), path.join(fixtures, 'site-plain', file))
}

if (developer) {
  run('python3', ['-B', 'tests/isolated/developer_test.py'], 'developer workflow')
} else {
  build(['tests/isolated/fixtures/counter.blood', 'build/integer-session',
    '--name', 'Offline Counter'], 'integer-session')
  build(['tests/isolated/fixtures/counter.blood', 'build/integer-storage',
    '--name', 'Offline Counter Stored', '--permission', 'storage'], 'integer-storage')
  build(['tests/isolated/fixtures/library.blood', 'build/snapshot-session',
    '--name', 'Offline Library', '--structured',
    '--data', 'tests/isolated/fixtures/library.json'], 'snapshot-session')
  build(['tests/isolated/fixtures/library.blood', 'build/snapshot-full',
    '--name', 'Offline Library', '--structured', '--permission', 'storage',
    '--data', 'tests/isolated/fixtures/library.json'], 'snapshot-full')
  build(['tests/isolated/fixtures/library.blood', 'build/snapshot-field',
    '--name', 'Offline Field Library', '--structured', '--permission', 'storage',
    '--persist-field', 'query', '--data', 'tests/isolated/fixtures/library.json',
    '--style', 'tests/isolated/fixtures/custom.css'], 'snapshot-field')
  build(['tests/isolated/fixtures/library.blood', 'build/resident-plain',
    '--name', 'Offline Resident Library', '--structured', '--resident',
    '--data', 'tests/isolated/fixtures/library.json'], 'resident-plain')
  build(['tests/isolated/fixtures/bridge.blood', 'build/snapshot-worker',
    '--name', 'Offline Worker', '--structured', '--worker',
    '--permission', 'storage'], 'snapshot-worker')
  build(['tests/isolated/fixtures/bridge.blood', 'build/resident-worker',
    '--name', 'Offline Resident Page', '--structured', '--resident', '--worker',
    '--match', 'https://example.org/*'], 'resident-worker')
  siteBuild('tests/isolated/fixtures/site', 'build/site-action',
    'Offline Site', 'https://example.org/*')
  siteBuild('tests/isolated/fixtures/site-plain', 'build/site-plain',
    'Offline Site Plain', 'https://example.org/*')
}

console.log('contract')
run('python3', ['-B', 'tests/isolated/contract_test.py'], 'contract tests')
console.log('browser')
run(process.execPath, ['tests/isolated/browser_test.cjs', ...(developer ? ['--developer'] : [])], 'browser tests')
