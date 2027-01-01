// 共享轻量快照中转缓存 (支持小书签跨域无缝中转与实时下发，带严格容量上限、用户归属与 TTL 自动释放)
export interface CachedSnapshot {
  id: string
  userId: string
  url: string
  title: string
  description: string
  siteName: string
  coverImage?: string
  contentHtml: string
  wordCount?: number
  createdAt: string
  expireAt?: number
}

const snapshotMemoryCache = new Map<string, CachedSnapshot>()
const MAX_CACHE = 20 // 严格限制最大 20 条中转缓存 (防范小内存服务器 OOM)
const MAX_HTML_SIZE = 5 * 1024 * 1024 // 单条快照 HTML 最大 5MB
const MAX_TOTAL_SIZE = 32 * 1024 * 1024 // 缓存总容量上限 32MB
const TTL_MS = 10 * 60 * 1000 // 10 分钟自动过期释放

// 定期垃圾回收 (unref 避免阻止测试/CLI 进程退出)
if (typeof setInterval !== 'undefined') {
  const gcTimer = setInterval(() => {
    const now = Date.now()
    for (const [key, item] of snapshotMemoryCache.entries()) {
      if (item.expireAt && item.expireAt < now) {
        snapshotMemoryCache.delete(key)
      }
    }
  }, 2 * 60 * 1000)
  if (typeof gcTimer === 'object' && gcTimer && 'unref' in gcTimer) {
    try { (gcTimer as any).unref() } catch {}
  }
}

const getTotalSize = (): number => {
  let total = 0
  for (const item of snapshotMemoryCache.values()) {
    total += item.contentHtml.length
  }
  return total
}

const evictOldest = (count = 1) => {
  for (let i = 0; i < count; i++) {
    const firstKey = snapshotMemoryCache.keys().next().value
    if (!firstKey) break
    snapshotMemoryCache.delete(firstKey)
  }
}

export const putSnapshotToCache = (snapshot: CachedSnapshot): boolean => {
  if (!snapshot || !snapshot.id || !snapshot.userId) return false
  if (typeof snapshot.contentHtml !== 'string' || snapshot.contentHtml.length > MAX_HTML_SIZE) {
    return false
  }

  const now = Date.now()
  const item: CachedSnapshot = {
    ...snapshot,
    expireAt: now + TTL_MS
  }

  // 清理已过期记录
  for (const [key, existing] of snapshotMemoryCache.entries()) {
    if (existing.expireAt && existing.expireAt < now) {
      snapshotMemoryCache.delete(key)
    }
  }

  // 超出条数或总容量上限时主动淘汰最早的记录
  if (snapshotMemoryCache.size >= MAX_CACHE) {
    evictOldest(1)
  }
  while (snapshotMemoryCache.size > 0 && getTotalSize() + item.contentHtml.length > MAX_TOTAL_SIZE) {
    evictOldest(1)
  }

  snapshotMemoryCache.set(item.id, item)
  return true
}

export const getSnapshotFromCache = (id: string, userId: string): CachedSnapshot | null => {
  if (!id || !userId) return null
  const item = snapshotMemoryCache.get(id)
  if (!item) return null
  if (item.expireAt && item.expireAt < Date.now()) {
    snapshotMemoryCache.delete(id)
    return null
  }
  // 严格校验归属，防止跨用户读取快照
  if (item.userId !== userId) return null
  return item
}

export const removeSnapshotFromCache = (id: string, userId: string): void => {
  const item = snapshotMemoryCache.get(id)
  if (item && item.userId === userId) {
    snapshotMemoryCache.delete(id)
  }
}

export const MAX_SNAPSHOT_HTML_SIZE = MAX_HTML_SIZE
