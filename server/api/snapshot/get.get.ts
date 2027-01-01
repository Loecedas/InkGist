import { defineEventHandler, getQuery, createError } from 'h3'
import { getAuthenticatedUser } from '../../utils'
import { getSnapshotFromCache } from '../../utils/snapshotCache'

export default defineEventHandler(async (event) => {
  const user = await getAuthenticatedUser(event)
  if (!user) {
    throw createError({ statusCode: 401, statusMessage: '未登录或登录态已失效' })
  }

  const query = getQuery(event)
  const id = String(query.id || '')

  if (!id) {
    throw createError({
      statusCode: 400,
      statusMessage: '缺少快照 id'
    })
  }

  const snapshot = getSnapshotFromCache(id, user.id)
  if (!snapshot) {
    return {
      success: false,
      snapshot: null,
      message: '未在缓存中找到该快照'
    }
  }

  // 不向前端暴露内部 userId 字段
  const { userId: _uid, ...publicSnapshot } = snapshot
  return {
    success: true,
    snapshot: publicSnapshot
  }
})
