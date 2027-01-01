import { defineEventHandler, readBody, sendRedirect, createError } from 'h3'
import { getAuthenticatedUser } from '../../utils'
import { putSnapshotToCache, MAX_SNAPSHOT_HTML_SIZE } from '../../utils/snapshotCache'
import { randomUUID } from 'crypto'

const MAX_URL_LEN = 2048
const MAX_TITLE_LEN = 300
const MAX_TEXT_LEN = 2000

/**
 * 客户端小书签免 CSP 拦截的表单 POST 归档接口
 * 由同源 /snapshot/receiver 页面携带 HttpOnly 会话 Cookie 调用，需登录鉴权。
 */
export default defineEventHandler(async (event) => {
  try {
    const user = await getAuthenticatedUser(event)
    if (!user) {
      throw createError({ statusCode: 401, statusMessage: '未登录或登录态已失效' })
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

    const finalHtml = contentHtml ? String(contentHtml) : '<p>无图文内容</p>'
    if (finalHtml.length > MAX_SNAPSHOT_HTML_SIZE) {
      throw createError({ statusCode: 413, statusMessage: '快照内容体积超过安全上限' })
    }

    let finalUrl = url ? String(url).trim().slice(0, MAX_URL_LEN) : 'https://unknown'
    try {
      const parsed = new URL(finalUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        finalUrl = 'https://unknown'
      } else {
        finalUrl = parsed.href
      }
    } catch {
      finalUrl = 'https://unknown'
    }

    const snapshotId = 'snap_' + randomUUID()
    const finalTitle = title ? String(title).trim().slice(0, MAX_TITLE_LEN) : '未命名快照'

    const snapshotItem = {
      id: snapshotId,
      userId: user.id,
      url: finalUrl,
      title: finalTitle,
      description: description ? String(description).trim().slice(0, MAX_TEXT_LEN) : '',
      siteName: siteName ? String(siteName).trim().slice(0, MAX_TITLE_LEN) : '',
      coverImage: coverImage ? String(coverImage).trim().slice(0, MAX_URL_LEN) : '',
      contentHtml: finalHtml,
      wordCount: wordCount ? Math.max(0, Math.floor(Number(wordCount) || 0)) : undefined,
      createdAt: new Date().toISOString()
    }

    if (!putSnapshotToCache(snapshotItem)) {
      throw createError({ statusCode: 413, statusMessage: '快照内容体积超过缓存上限' })
    }

    const isJson = event.node.req.headers['content-type']?.includes('application/json') || event.node.req.headers['accept']?.includes('application/json')
    if (isJson) {
      return { success: true, id: snapshotId }
    }

    // 表单提交直接 302 重定向到专属离线快照页面
    return sendRedirect(event, `/snapshot/${snapshotId}`, 302)
  } catch (err: any) {
    if (err?.statusCode) throw err
    throw createError({
      statusCode: 500,
      statusMessage: err?.message || '表单保存快照失败'
    })
  }
})
