'use strict'

const production = 'https://cwb.ainiankj.com'

function webURL(value) {
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url
  } catch { /* Not a valid web address. */ }
}

function startURL(args, env) {
  const option = args.find(arg => arg.startsWith('--url='))
  const url = webURL(option ? option.slice(6) : env.DESKTOP_START_URL || production)
  if (url && (url.origin === production || (url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port))) return url
  throw new Error('启动地址仅支持正式站点或指定端口的本机 HTTP 服务')
}

function trustedSender(event, contents, origin) {
  const frame = event.senderFrame
  return !!contents && !contents.isDestroyed() && event.sender === contents &&
    !!frame && frame === contents.mainFrame && webURL(frame.url)?.origin === origin
}

function windowBounds(saved, displays, primary) {
  const { x, y, width, height } = saved
  const dwmPad = 12
  if ([x, y, width, height].every(Number.isInteger) && width >= 1024 && height >= 680 &&
      displays.some(({ workArea: area }) => x >= area.x - dwmPad && y >= area.y - dwmPad &&
        x + width <= area.x + area.width + dwmPad && y + height <= area.y + area.height + dwmPad)) {
    return { x, y, width, height }
  }
  return { width: Math.min(1440, primary.width), height: Math.min(900, primary.height) }
}

module.exports = { production, startURL, webURL, trustedSender, windowBounds }
