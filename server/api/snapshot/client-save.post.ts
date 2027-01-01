import { defineEventHandler, readBody, createError, setResponseHeaders, getHeader } from 'h3'
import { getClientIp, checkRateLimit, getAuthenticatedUser } from '../../utils'
import { putSnapshotToCache, MAX_SNAPSHOT_HTML_SIZE } from '../../utils/snapshotCache'
import { randomUUID } from 'crypto'

const MAX_URL_LEN = 2048
const MAX_TITLE_LEN = 300
const MAX_TEXT_LEN = 2000

/**
 * 客户端小书签 (Bookmarklet) / 浏览器插件一键保存快照专属 API
 * 仅允许同源登录用户调用，不再开放通配 CORS，防止任意网站滥用或写入。
 */
export default defineEventHandler(async (event) => {
  // 同源 CORS 收紧：仅当请求 Origin 与当前站点同源时才回显该 Origin
  const requestOrigin = getHeader(event, 'origin') || ''
  const host = getHeader(event, 'host') || ''
  const proto = getHeader(event, 'x-forwarded-proto') || 'http'
  const selfOrigin = host ? `${proto.split(',')[0].trim()}://${host}` : ''
  if (requestOrigin && selfOrigin && requestOrigin === selfOrigin) {
    setResponseHeaders(event, {
      'Access-Control-Allow-Origin': selfOrigin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin'
    })
  }

  // 处理 OPTIONS 预检请求
  if (event.node.req.method === 'OPTIONS') {
    return { ok: true }
  }

  try {
    const user = await getAuthenticatedUser(event)
    if (!user) {
      throw createError({ statusCode: 401, statusMessage: '未登录或登录态已失效' })
    }

    const clientIp = getClientIp(event)
    const rateCheck = checkRateLimit(`snap_client_${user.id}_${clientIp}`, 60, 60 * 1000)
    if (!rateCheck.allowed) {
      throw createError({
        statusCode: 429,
        statusMessage: `快照上传过于频繁，请在 ${Math.ceil(rateCheck.resetMs / 1000)} 秒后再试`
      })
    }

    const body = await readBody(event).catch(() => ({}))
    const {
      url,
      title,
      description,
      siteName,
      coverImage,
      contentHtml,
      wordCount
    } = body || {}

    if (!url || !title || !contentHtml) {
      throw createError({
        statusCode: 400,
        statusMessage: '缺少必要的快照参数 (url, title, contentHtml)'
      })
    }

    const contentHtmlStr = String(contentHtml)
    if (contentHtmlStr.length > MAX_SNAPSHOT_HTML_SIZE) {
      throw createError({ statusCode: 413, statusMessage: '快照内容体积超过安全上限' })
    }

    // 仅允许 http/https 网址
    let cleanUrl = String(url).trim().slice(0, MAX_URL_LEN)
    try {
      const parsed = new URL(cleanUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('bad protocol')
      }
      cleanUrl = parsed.href
    } catch {
      throw createError({ statusCode: 400, statusMessage: '快照网址不合法' })
    }

    const snapshotId = 'snap_' + randomUUID()

    const snapshotItem = {
      id: snapshotId,
      userId: user.id,
      url: cleanUrl,
      title: String(title).trim().slice(0, MAX_TITLE_LEN),
      description: String(description || '').trim().slice(0, MAX_TEXT_LEN),
      siteName: String(siteName || '').trim().slice(0, MAX_TITLE_LEN),
      coverImage: coverImage ? String(coverImage).trim().slice(0, MAX_URL_LEN) : '',
      contentHtml: contentHtmlStr,
      wordCount: typeof wordCount === 'number' && Number.isFinite(wordCount) ? Math.max(0, Math.floor(wordCount)) : undefined,
      createdAt: new Date().toISOString()
    }

    if (!putSnapshotToCache(snapshotItem)) {
      throw createError({ statusCode: 413, statusMessage: '快照内容体积超过缓存上限' })
    }

    return {
      success: true,
      id: snapshotId,
      snapshot: snapshotItem,
      message: '快照已成功接收'
    }
  } catch (err: any) {
    if (err?.statusCode) throw err
    throw createError({
      statusCode: 500,
      statusMessage: err?.message || '保存客户端快照失败'
    })
  }
})
