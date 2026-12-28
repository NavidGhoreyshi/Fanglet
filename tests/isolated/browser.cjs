'use strict'

const {chromium} = require('playwright-core')
const path = require('node:path')

async function loadUnpacked(directory) {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', executablePath: process.env.CHROMIUM,
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging'],
  })
  try {
    const session = await context.browser().newBrowserCDPSession()
    const {id} = await session.send('Extensions.loadUnpacked', {path: path.resolve(directory)})
    return {context, id}
  } catch (error) {
    await context.close()
    throw error
  }
}

module.exports = {loadUnpacked}
