import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'fs'
import { randomBytes, pbkdf2Sync, randomUUID, createHmac, timingSafeEqual } from 'crypto'
import * as dns from 'dns/promises'
import type { H3Event } from 'h3'
import { getCookie } from 'h3'
import { encryptField, decryptField, createBlindIndex, getMasterSecret } from './db-crypto.ts'
import { getSqliteDb } from './sqlite-db.ts'

// =============================================================================
// 0. API 限流与防刷引擎 (Sliding Window In-Memory Rate Limiter)
// =============================================================================
interface RateLimitRecord {
  timestamps: number[]
}

const rateLimitStore = new Map<string, RateLimitRecord>()

// 每 10 分钟自动清理过期的内存限流记录 (unref 避免阻止测试/CLI 进程退出)
if (typeof setInterval !== 'undefined') {
  const cleanupTimer = setInterval(() => {
    const now = Date.now()
    for (const [key, record] of rateLimitStore.entries()) {
      record.timestamps = record.timestamps.filter(t => now - t < 10 * 60 * 1000)
      if (record.timestamps.length === 0) {
        rateLimitStore.delete(key)
      }
    }
  }, 10 * 60 * 1000)
  if (typeof (cleanupTimer as any).unref === 'function') (cleanupTimer as any).unref()
}

export function checkRateLimit(
  identifier: string,
  limit: number,
  windowMs: number
): { allowed: boolean; remaining: number; resetMs: number } {
  const now = Date.now()
  let record = rateLimitStore.get(identifier)
  if (!record) {
    record = { timestamps: [] }
    rateLimitStore.set(identifier, record)
  }

  // 过滤出当前时间窗口内的请求
  record.timestamps = record.timestamps.filter(t => now - t < windowMs)

  if (record.timestamps.length >= limit) {
    const oldest = record.timestamps[0]
    const resetMs = oldest ? windowMs - (now - oldest) : windowMs
    return { allowed: false, remaining: 0, resetMs: Math.max(0, resetMs) }
  }

  record.timestamps.push(now)
  return { allowed: true, remaining: limit - record.timestamps.length, resetMs: windowMs }
}

export function getClientIp(event: H3Event): string {
  try {
    // Cloudflare 边缘会覆盖该请求头，无法由客户端伪造
    const cfIp = event.node?.req?.headers?.['cf-connecting-ip'] || (event.headers?.get ? event.headers.get('cf-connecting-ip') : null)
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim()

    const trustProxy = typeof process !== 'undefined' && !!process.env && /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY || ''))
    if (trustProxy) {
      // 仅在明确声明处于可信反向代理后才信任转发头，并取最右侧（代理追加）的地址
      const forwarded = event.node?.req?.headers?.['x-forwarded-for'] || (event.headers?.get ? event.headers.get('x-forwarded-for') : null)
      if (typeof forwarded === 'string' && forwarded.trim()) {
        const parts = forwarded.split(',').map(s => s.trim()).filter(Boolean)
        if (parts.length > 0) return parts[parts.length - 1]
      }
      const realIp = event.node?.req?.headers?.['x-real-ip'] || (event.headers?.get ? event.headers.get('x-real-ip') : null)
      if (typeof realIp === 'string' && realIp.trim()) return realIp.trim()
    }

    // 默认使用 TCP 连接真实来源地址，避免客户端伪造 X-Forwarded-For 绕过限流
    return event.node?.req?.socket?.remoteAddress || '127.0.0.1'
  } catch {
    return '127.0.0.1'
  }
}

// 统一 API 成功响应包装
export function createApiResponse<T>(data?: T, message = 'success') {
  return {
    success: true,
    code: 200,
    message,
    data: data !== undefined ? data : null
  }
}

// 用户名严格清洗与合法性校验 (防注入、防零宽字符与非法特殊符号)
export function validateUsername(raw: string): { valid: boolean; clean: string; error?: string } {
  if (!raw || typeof raw !== 'string') {
    return { valid: false, clean: '', error: '用户名不能为空' }
  }

  // 移除零宽字符、控制字符与首尾空格
  const clean = raw.replace(/[\u200B-\u200D\uFEFF\u0000-\u001F]/g, '').trim()

  if (clean.length < 2) {
    return { valid: false, clean, error: '用户名长度至少为 2 位' }
  }
  if (clean.length > 20) {
    return { valid: false, clean, error: '用户名长度不能超过 20 位' }
  }

  // 白名单正则：中文字符、英文字母、数字、下划线、短横线与点号
  const validPattern = /^[\u4e00-\u9fa5a-zA-Z0-9_\-\.]+$/
  if (!validPattern.test(clean)) {
    return { valid: false, clean, error: '用户名仅支持中文、字母、数字及下划线/短横线' }
  }

  const reservedNames = ['admin', 'administrator', 'root', 'system', 'null', 'undefined', 'anonymous']
  if (reservedNames.includes(clean.toLowerCase())) {
    return { valid: false, clean, error: '该名称为系统保留用户名，请更换其他名称' }
  }

  return { valid: true, clean }
}

// =============================================================================
// 1. 数据库分表独立持久化 (带写锁队列 + 操作系统级原子重命名写入)
// =============================================================================
let DATA_DIR = ''
try {
  if (typeof process !== 'undefined') {
    if (process.env.DATA_DIR && typeof process.env.DATA_DIR === 'string' && process.env.DATA_DIR.trim()) {
      DATA_DIR = process.env.DATA_DIR.trim()
    } else if (typeof process.cwd === 'function') {
      DATA_DIR = join(process.cwd(), 'server', 'data')
    }
    if (DATA_DIR && typeof existsSync === 'function' && !existsSync(DATA_DIR)) {
      mkdirSync(DATA_DIR, { recursive: true })
    }
  }
} catch {}

const USERS_FILE = DATA_DIR ? join(DATA_DIR, 'users.json') : 'users.json'
const BOOKMARKS_FILE = DATA_DIR ? join(DATA_DIR, 'bookmarks.json') : 'bookmarks.json'
const FOLDERS_FILE = DATA_DIR ? join(DATA_DIR, 'folders.json') : 'folders.json'
const SESSIONS_FILE = DATA_DIR ? join(DATA_DIR, 'sessions.json') : 'sessions.json'

const initFile = (filePath: string, defaultData: any) => {
  try {
    if (typeof existsSync === 'function' && !existsSync(filePath)) {
      writeFileSync(filePath, JSON.stringify(defaultData, null, 2), 'utf-8')
    }
  } catch {}
}

if (DATA_DIR) {
  initFile(USERS_FILE, [])
  initFile(BOOKMARKS_FILE, [])
  initFile(FOLDERS_FILE, [])
  initFile(SESSIONS_FILE, [])
}

// 内存与磁盘双重一致性存储引擎
const memoryStore = new Map<string, any>()

const readJson = <T>(filePath: string): T => {
  if (memoryStore.has(filePath)) {
    return JSON.parse(JSON.stringify(memoryStore.get(filePath))) as T
  }
  try {
    if (!existsSync(filePath)) return [] as unknown as T
    const content = readFileSync(filePath, 'utf-8')
    const parsed = JSON.parse(content) as T
    memoryStore.set(filePath, parsed)
    return parsed
  } catch (err) {
    console.error(`读取数据文件失败 [${filePath}]:`, err)
    return [] as unknown as T
  }
}

const writeJson = <T>(filePath: string, data: T): void => {
  memoryStore.set(filePath, JSON.parse(JSON.stringify(data)))
  try {
    const tmpFile = `${filePath}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8')
    renameSync(tmpFile, filePath)
  } catch (err) {
    try {
      writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8')
    } catch (fallbackErr) {
      console.error(`写入文件失败 [${filePath}]:`, fallbackErr)
    }
  }
}

export interface UserRow {
  id: string
  username: string
  password_hash: string
  salt: string
  created_at: string
}

export interface BookmarkRow {
  id: string
  user_id: string
  title: string
  url: string
  icon?: string
  description?: string
  summary?: string
  tags?: string[]
  folder?: string
  color?: string
  is_pinned?: boolean
  is_favorite?: boolean
  created_at: string
}

export interface FolderRow {
  id: string
  user_id: string
  name: string
  created_at: string
}

export interface SessionRow {
  token: string
  user_id: string
  expires_at: number
}

// OWASP 推荐 PBKDF2-HMAC-SHA512 迭代次数 (210,000 次) 与历史版本兼容迭代次数
export const OWASP_PBKDF2_ITERATIONS = 210000
export const LEGACY_PBKDF2_ITERATIONS = 1000
const PREVIOUS_PBKDF2_ITERATIONS = 100000

export const hashPassword = (password: string, salt?: string, iterations = OWASP_PBKDF2_ITERATIONS) => {
  const finalSalt = salt || randomBytes(16).toString('hex')
  const hash = pbkdf2Sync(password, finalSalt, iterations, 64, 'sha512').toString('hex')
  return { hash, salt: finalSalt, iterations }
}

// 恒定时间比较十六进制哈希，避免时序侧信道
const safeCompareHash = (a: string, b: string): boolean => {
  try {
    if (typeof a !== 'string' || typeof b !== 'string') return false
    const bufA = Buffer.from(a, 'hex')
    const bufB = Buffer.from(b, 'hex')
    if (bufA.length === 0 || bufA.length !== bufB.length) return false
    return timingSafeEqual(bufA, bufB)
  } catch {
    return false
  }
}

export const verifyPassword = (password: string, hash: string, salt: string): { valid: boolean; needsRehash?: boolean } => {
  if (typeof password !== 'string' || !password || !hash || !salt) return { valid: false }

  // 按当前标准 -> 历史 100,000 次 -> 更旧 1,000 次依次校验，匹配成功则标记 needsRehash 触发平滑升级
  const candidates: Array<{ iterations: number; needsRehash: boolean }> = [
    { iterations: OWASP_PBKDF2_ITERATIONS, needsRehash: false },
    { iterations: PREVIOUS_PBKDF2_ITERATIONS, needsRehash: true },
    { iterations: LEGACY_PBKDF2_ITERATIONS, needsRehash: true }
  ]
  for (const c of candidates) {
    const computed = pbkdf2Sync(password, salt, c.iterations, 64, 'sha512').toString('hex')
    if (safeCompareHash(computed, hash)) {
      return { valid: true, needsRehash: c.needsRehash }
    }
  }
  return { valid: false }
}

// 用于用户不存在时执行等量哈希计算，消除账号枚举的时序差异
export const dummyPasswordVerify = (password: string): void => {
  try {
    pbkdf2Sync(String(password || ''), 'dummy_salt_for_timing_guard', OWASP_PBKDF2_ITERATIONS, 64, 'sha512')
  } catch {}
}

// =============================================================================
// Cloudflare D1 驱动与本地持久化双引擎适配层 (D1 / Local JSON Dual-Engine)
// =============================================================================
export function safeJsonParse<T>(value: any, fallback: T): T {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'object') return value as T
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export function getD1Database(event?: H3Event): any {
  if (event?.context?.cloudflare?.env?.DB) return event.context.cloudflare.env.DB
  if (event?.context?.env?.DB) return event.context.env.DB
  if ((event?.context as any)?.cloudflare?.context?.env?.DB) return (event?.context as any).cloudflare.context.env.DB
  if ((event?.context as any)?.DB) return (event?.context as any).DB
  // @ts-ignore
  if (typeof globalThis !== 'undefined' && globalThis.__env__?.DB) return globalThis.__env__.DB
  // @ts-ignore
  if (typeof globalThis !== 'undefined' && globalThis.DB) return globalThis.DB
  // @ts-ignore
  if (typeof DB !== 'undefined') return DB
  return null
}

let d1InitPromise: Promise<void> | null = null
export async function ensureD1Tables(d1: any): Promise<void> {
  if (!d1) return
  if (!d1InitPromise) {
    d1InitPromise = (async () => {
      try {
        await d1.batch([
          d1.prepare(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at TEXT NOT NULL)`),
          d1.prepare(`CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL)`),
          d1.prepare(`CREATE TABLE IF NOT EXISTS bookmarks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, url_hash TEXT, icon TEXT DEFAULT 'bookmark', description TEXT DEFAULT '', summary TEXT DEFAULT '', tags TEXT DEFAULT '[]', folder TEXT, color TEXT DEFAULT '#0f172a', is_pinned INTEGER DEFAULT 0, is_favorite INTEGER DEFAULT 0, created_at TEXT NOT NULL)`),
          d1.prepare(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`),
          d1.prepare(`CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)`),
          d1.prepare(`CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(user_id)`),
          d1.prepare(`CREATE INDEX IF NOT EXISTS idx_bookmarks_url ON bookmarks(user_id, url)`),
          d1.prepare(`CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id)`),
          d1.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token)`),
          d1.prepare(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`)
        ])
        // 兼容旧 D1 库：补齐 url_hash 列与索引
        try {
          await d1.prepare('ALTER TABLE bookmarks ADD COLUMN url_hash TEXT').run()
        } catch {}
        try {
          await d1.prepare('CREATE INDEX IF NOT EXISTS idx_bookmarks_url_hash ON bookmarks(user_id, url_hash)').run()
        } catch {}
      } catch (err) {
        d1InitPromise = null
      }
    })()
  }
  return d1InitPromise
}

export const getAppSecret = (): string => {
  if (typeof process !== 'undefined' && process.env) {
    for (const key of ['APP_SECRET', 'JWT_SECRET', 'AUTH_SECRET'] as const) {
      const val = process.env[key]
      if (typeof val === 'string' && val.trim().length >= 16) return val.trim()
    }
  }
  // 不再使用任何硬编码默认密钥：回退到持久化的随机主密钥 (与数据库加密密钥同源)
  return getMasterSecret()
}

export const signToken = (payload: string): string => {
  return createHmac('sha256', getAppSecret()).update(payload).digest('hex')
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 天会话有效期

export const createSession = async (userId: string, event?: H3Event): Promise<string> => {
  const nonce = randomBytes(16).toString('hex')
  const expiresAt = Date.now() + SESSION_TTL_MS
  const payload = `${nonce}.${userId}.${expiresAt}`
  const signature = signToken(payload)
  const token = `${payload}.${signature}`

  const d1 = getD1Database(event)
  if (d1) {
    await ensureD1Tables(d1)
    await d1.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').bind(token, userId, expiresAt).run()
  } else {
    const db = getSqliteDb()
    db.prepare('INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expiresAt)
  }
  return token
}

export const destroySession = async (token: string, event?: H3Event): Promise<void> => {
  if (!token) return
  const d1 = getD1Database(event)
  if (d1) {
    await ensureD1Tables(d1)
    await d1.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run()
  } else {
    const db = getSqliteDb()
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
  }
}

export const getUserBySession = async (token: string, event?: H3Event): Promise<{ id: string; username: string; created_at: string } | null> => {
  if (!token || typeof token !== 'string' || token.length > 512) return null
  const now = Date.now()
  const d1 = getD1Database(event)

  // 仅信任数据库中有效且未过期的会话记录，确保登出/改密后旧 Token 立即失效
  if (d1) {
    await ensureD1Tables(d1)
    const session = await d1.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first()
    if (!session) return null
    if (Number(session.expires_at) < now) {
      await destroySession(token, event)
      return null
    }
    const user = await d1.prepare('SELECT id, username, created_at FROM users WHERE id = ?').bind(session.user_id).first()
    if (!user) return null
    return { id: String(user.id), username: String(user.username), created_at: String(user.created_at) }
  }

  const db = getSqliteDb()
  const session = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token) as SessionRow | undefined
  if (!session) return null
  if (Number(session.expires_at) < now) {
    await destroySession(token, event)
    return null
  }
  const user = db.prepare('SELECT id, username, created_at FROM users WHERE id = ?').get(session.user_id) as UserRow | undefined
  if (!user) return null
  return { id: user.id, username: user.username, created_at: user.created_at }
}

export function isRequestSecure(event: H3Event): boolean {
  try {
    if (event.node?.req?.socket && ('encrypted' in event.node.req.socket) && (event.node.req.socket as any).encrypted) {
      return true
    }
    const proto = event.node?.req?.headers?.['x-forwarded-proto'] || (event.headers?.get ? event.headers.get('x-forwarded-proto') : null)
    if (typeof proto === 'string' && proto.toLowerCase().includes('https')) {
      return true
    }
    const ssl = event.node?.req?.headers?.['x-forwarded-ssl'] || (event.headers?.get ? event.headers.get('x-forwarded-ssl') : null)
    if (typeof ssl === 'string' && (ssl.toLowerCase() === 'on' || ssl === '1')) {
      return true
    }
    const scheme = event.node?.req?.headers?.['x-forwarded-scheme'] || (event.headers?.get ? event.headers.get('x-forwarded-scheme') : null)
    if (typeof scheme === 'string' && scheme.toLowerCase() === 'https') {
      return true
    }
    const cfProto = (event.context?.cloudflare?.request?.headers?.get?.('x-forwarded-proto')) || (event.context?.cloudflare?.request?.url?.startsWith('https:'))
    if (cfProto) return true

    return false
  } catch {
    return false
  }
}

export function getAuthCookieOptions(event: H3Event, httpOnly = true) {
  const secure = isRequestSecure(event)
  return {
    httpOnly,
    sameSite: 'lax' as const,
    path: '/',
    secure,
    maxAge: Math.floor(SESSION_TTL_MS / 1000)
  }
}

export const getAuthenticatedUser = async (event: H3Event): Promise<{ id: string; username: string; created_at: string } | null> => {
  // 1. HttpOnly session cookie
  let token = getCookie(event, 'auth_session_token')
  // 2. Client token cookie
  if (!token) {
    token = getCookie(event, 'auth_client_token')
  }
  // 3. Raw Cookie header fallback (for cloudflare / proxy edge cases)
  if (!token) {
    const rawCookie = event.node?.req?.headers?.cookie || (event.headers?.get ? event.headers.get('cookie') : null)
    if (typeof rawCookie === 'string') {
      const m1 = rawCookie.match(/(?:^|;\s*)auth_session_token=([^;]+)/)
      if (m1) {
        token = decodeURIComponent(m1[1])
      } else {
        const m2 = rawCookie.match(/(?:^|;\s*)auth_client_token=([^;]+)/)
        if (m2) token = decodeURIComponent(m2[1])
      }
    }
  }
  // 4. Authorization header (Bearer <token>)
  if (!token) {
    const authHeader = event.node?.req?.headers?.authorization || (event.headers?.get ? event.headers.get('authorization') : null)
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim()
    }
  }
  // 5. x-auth-token header
  if (!token) {
    const xAuth = event.node?.req?.headers?.['x-auth-token'] || (event.headers?.get ? event.headers.get('x-auth-token') : null)
    if (typeof xAuth === 'string') {
      token = xAuth.trim()
    }
  }

  if (!token) return null
  return await getUserBySession(token, event)
}

export const dbUsers = {
  findByName: async (username: string, event?: H3Event): Promise<UserRow | null> => {
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const res = await d1.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').bind(username.trim()).first()
      return (res as UserRow) || null
    }
    const db = getSqliteDb()
    const res = db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(username.trim()) as UserRow | undefined
    return res || null
  },
  findById: async (userId: string, event?: H3Event): Promise<UserRow | null> => {
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const res = await d1.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first()
      return (res as UserRow) || null
    }
    const db = getSqliteDb()
    const res = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined
    return res || null
  },
  insert: async (user: UserRow, event?: H3Event): Promise<void> => {
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      await d1.prepare('INSERT INTO users (id, username, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)').bind(user.id, user.username, user.password_hash, user.salt, user.created_at).run()
      return
    }
    const db = getSqliteDb()
    db.prepare('INSERT INTO users (id, username, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)').run(user.id, user.username, user.password_hash, user.salt, user.created_at)
  },
  updatePassword: async (userId: string, hash: string, salt: string, event?: H3Event): Promise<void> => {
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      await d1.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').bind(hash, salt, userId).run()
      return
    }
    const db = getSqliteDb()
    db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, userId)
  },
  clearPassword: async (userId: string, event?: H3Event): Promise<{ temporaryPassword: string }> => {
    const tempPassword = randomBytes(6).toString('hex')
    const { hash, salt } = hashPassword(tempPassword)
    await dbUsers.updatePassword(userId, hash, salt, event)
    const d1 = getD1Database(event)
    if (d1) {
      await d1.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run()
    } else {
      const db = getSqliteDb()
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
    }
    return { temporaryPassword: tempPassword }
  }
}

const mapRowToBookmark = (r: any): BookmarkRow => ({
  id: r.id,
  user_id: r.user_id,
  title: decryptField(r.title),
  url: decryptField(r.url),
  icon: decryptField(r.icon) || 'bookmark',
  description: decryptField(r.description) || '',
  summary: decryptField(r.summary) || '',
  tags: safeJsonParse<string[]>(decryptField(r.tags), []),
  folder: r.folder ? decryptField(r.folder) : undefined,
  color: r.color || '#0f172a',
  is_pinned: Boolean(r.is_pinned),
  is_favorite: Boolean(r.is_favorite),
  created_at: r.created_at
})

export const dbBookmarks = {
  findByUser: async (userId: string, event?: H3Event): Promise<BookmarkRow[]> => {
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const { results } = await d1.prepare('SELECT * FROM bookmarks WHERE user_id = ? ORDER BY is_pinned DESC, rowid DESC').bind(userId).all()
      return (results || []).map(mapRowToBookmark)
    }
    const db = getSqliteDb()
    const rows = db.prepare('SELECT * FROM bookmarks WHERE user_id = ? ORDER BY is_pinned DESC, rowid DESC').all(userId) as any[]
    return rows.map(mapRowToBookmark)
  },
  findByUserAndUrl: async (userId: string, url: string, event?: H3Event): Promise<BookmarkRow | null> => {
    const cleanUrl = (url || '').trim()
    const urlHash = createBlindIndex(cleanUrl)
    const norm = (u: string) => (u || '').trim().replace(/\/+$/, '').toLowerCase()
    const targetNorm = norm(cleanUrl)

    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      let res = await d1.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND url_hash = ?').bind(userId, urlHash).first()
      if (!res) {
        const { results } = await d1.prepare('SELECT * FROM bookmarks WHERE user_id = ?').bind(userId).all()
        res = (results || []).find((r: any) => {
          const decUrl = decryptField(r.url)
          return decUrl === cleanUrl || norm(decUrl) === targetNorm
        })
      }
      return res ? mapRowToBookmark(res) : null
    }

    const db = getSqliteDb()
    let res = db.prepare('SELECT * FROM bookmarks WHERE user_id = ? AND url_hash = ?').get(userId, urlHash) as any
    if (!res) {
      const rows = db.prepare('SELECT * FROM bookmarks WHERE user_id = ?').all(userId) as any[]
      res = rows.find(r => {
        const decUrl = decryptField(r.url)
        return decUrl === cleanUrl || norm(decUrl) === targetNorm
      })
    }
    return res ? mapRowToBookmark(res) : null
  },
  upsert: async (bm: BookmarkRow, event?: H3Event): Promise<void> => {
    const encTitle = encryptField(bm.title)
    const encUrl = encryptField(bm.url)
    const urlHash = createBlindIndex(bm.url)
    const encIcon = encryptField(bm.icon || 'bookmark')
    const encDesc = encryptField(bm.description || '')
    const encSummary = encryptField(bm.summary || '')
    const encTags = encryptField(JSON.stringify(bm.tags || []))
    const encFolder = bm.folder ? encryptField(bm.folder) : null
    const createdAt = bm.created_at || new Date().toISOString()

    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      // 归属校验：禁止使用他人书签 ID 覆盖对方数据
      let finalId = bm.id
      const ownById = await d1.prepare('SELECT id FROM bookmarks WHERE id = ? AND user_id = ?').bind(bm.id, bm.user_id).first()
      if (!ownById) {
        const otherById = await d1.prepare('SELECT id FROM bookmarks WHERE id = ?').bind(bm.id).first()
        const ownByUrl = await d1.prepare('SELECT id FROM bookmarks WHERE user_id = ? AND url_hash = ?').bind(bm.user_id, urlHash).first()
        if (otherById) {
          finalId = ownByUrl?.id || ('bm_' + randomUUID())
        } else if (ownByUrl?.id) {
          finalId = ownByUrl.id
        }
      }
      await d1.prepare(`INSERT INTO bookmarks (id, user_id, title, url, url_hash, icon, description, summary, tags, folder, color, is_pinned, is_favorite, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          url = excluded.url,
          url_hash = excluded.url_hash,
          icon = excluded.icon,
          description = excluded.description,
          summary = excluded.summary,
          tags = excluded.tags,
          folder = excluded.folder,
          color = excluded.color,
          is_pinned = excluded.is_pinned,
          is_favorite = excluded.is_favorite
        WHERE bookmarks.user_id = excluded.user_id`
      ).bind(
        finalId,
        bm.user_id,
        encTitle,
        encUrl,
        urlHash,
        encIcon,
        encDesc,
        encSummary,
        encTags,
        encFolder,
        bm.color || '#0f172a',
        bm.is_pinned ? 1 : 0,
        bm.is_favorite ? 1 : 0,
        createdAt
      ).run()
      return
    }

    const db = getSqliteDb()
    let finalId = bm.id
    const ownById = db.prepare('SELECT id FROM bookmarks WHERE id = ? AND user_id = ?').get(bm.id, bm.user_id) as any
    if (!ownById) {
      const otherById = db.prepare('SELECT id FROM bookmarks WHERE id = ?').get(bm.id) as any
      const ownByUrl = db.prepare('SELECT id FROM bookmarks WHERE user_id = ? AND url_hash = ?').get(bm.user_id, urlHash) as any
      if (otherById) {
        finalId = ownByUrl?.id || ('bm_' + randomUUID())
      } else if (ownByUrl?.id) {
        finalId = ownByUrl.id
      }
    }
    db.prepare(`
      INSERT INTO bookmarks (id, user_id, title, url, url_hash, icon, description, summary, tags, folder, color, is_pinned, is_favorite, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        url = excluded.url,
        url_hash = excluded.url_hash,
        icon = excluded.icon,
        description = excluded.description,
        summary = excluded.summary,
        tags = excluded.tags,
        folder = excluded.folder,
        color = excluded.color,
        is_pinned = excluded.is_pinned,
        is_favorite = excluded.is_favorite
    `).run(
      finalId,
      bm.user_id,
      encTitle,
      encUrl,
      urlHash,
      encIcon,
      encDesc,
      encSummary,
      encTags,
      encFolder,
      bm.color || '#0f172a',
      bm.is_pinned ? 1 : 0,
      bm.is_favorite ? 1 : 0,
      createdAt
    )
  },
  batchUpsert: async (bms: BookmarkRow[], userId: string, event?: H3Event): Promise<number> => {
    if (!bms || bms.length === 0) return 0
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const stmts: any[] = []
      for (const bm of bms) {
        const urlHash = createBlindIndex(bm.url)
        let finalId = bm.id
        const ownById = await d1.prepare('SELECT id FROM bookmarks WHERE id = ? AND user_id = ?').bind(bm.id, userId).first()
        if (!ownById) {
          const otherById = await d1.prepare('SELECT id FROM bookmarks WHERE id = ?').bind(bm.id).first()
          const ownByUrl = await d1.prepare('SELECT id FROM bookmarks WHERE user_id = ? AND url_hash = ?').bind(userId, urlHash).first()
          if (otherById) finalId = ownByUrl?.id || ('bm_' + randomUUID())
          else if (ownByUrl?.id) finalId = ownByUrl.id
        }
        stmts.push(d1.prepare(`INSERT INTO bookmarks (id, user_id, title, url, url_hash, icon, description, summary, tags, folder, color, is_pinned, is_favorite, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            url = excluded.url,
            url_hash = excluded.url_hash,
            icon = excluded.icon,
            description = excluded.description,
            summary = excluded.summary,
            tags = excluded.tags,
            folder = excluded.folder,
            color = excluded.color,
            is_pinned = excluded.is_pinned,
            is_favorite = excluded.is_favorite
          WHERE bookmarks.user_id = excluded.user_id`
        ).bind(
          finalId,
          userId,
          encryptField(bm.title),
          encryptField(bm.url),
          urlHash,
          encryptField(bm.icon || 'bookmark'),
          encryptField(bm.description || ''),
          encryptField(bm.summary || ''),
          encryptField(JSON.stringify(bm.tags || [])),
          bm.folder ? encryptField(bm.folder) : null,
          bm.color || '#0f172a',
          bm.is_pinned ? 1 : 0,
          bm.is_favorite ? 1 : 0,
          bm.created_at || new Date().toISOString()
        ))
      }
      for (let i = 0; i < stmts.length; i += 50) {
        await d1.batch(stmts.slice(i, i + 50))
      }
      return bms.length
    }

    const db = getSqliteDb()
    const upsertStmt = db.prepare(`
      INSERT INTO bookmarks (id, user_id, title, url, url_hash, icon, description, summary, tags, folder, color, is_pinned, is_favorite, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        url = excluded.url,
        url_hash = excluded.url_hash,
        icon = excluded.icon,
        description = excluded.description,
        summary = excluded.summary,
        tags = excluded.tags,
        folder = excluded.folder,
        color = excluded.color,
        is_pinned = excluded.is_pinned,
        is_favorite = excluded.is_favorite
    `)
    const findExistingStmt = db.prepare('SELECT id FROM bookmarks WHERE user_id = ? AND url_hash = ?')
    const findByIdStmt = db.prepare('SELECT id, user_id FROM bookmarks WHERE id = ?')

    db.exec('BEGIN TRANSACTION')
    try {
      for (const bm of bms) {
        const urlHash = createBlindIndex(bm.url)
        let finalId = bm.id
        const byId = findByIdStmt.get(bm.id) as any
        const ownByUrl = findExistingStmt.get(userId, urlHash) as any
        if (byId && byId.user_id !== userId) {
          // ID 属于其他用户，绝不覆盖
          finalId = ownByUrl?.id || ('bm_' + randomUUID())
        } else if (!byId && ownByUrl?.id) {
          finalId = ownByUrl.id
        }
        upsertStmt.run(
          finalId,
          userId,
          encryptField(bm.title),
          encryptField(bm.url),
          urlHash,
          encryptField(bm.icon || 'bookmark'),
          encryptField(bm.description || ''),
          encryptField(bm.summary || ''),
          encryptField(JSON.stringify(bm.tags || [])),
          bm.folder ? encryptField(bm.folder) : null,
          bm.color || '#0f172a',
          bm.is_pinned ? 1 : 0,
          bm.is_favorite ? 1 : 0,
          bm.created_at || new Date().toISOString()
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return bms.length
  },
  delete: async (id: string, userId: string, event?: H3Event): Promise<boolean> => {
    if (!id || !userId) return false
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      try {
        const res = await d1.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?').bind(String(id), String(userId)).run()
        return Boolean(res?.meta?.changes && res.meta.changes > 0)
      } catch (err) {
        console.error('D1 delete bookmark error:', err)
        return false
      }
    }
    const db = getSqliteDb()
    const res = db.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?').run(String(id), String(userId))
    return res.changes > 0
  },
  deleteByUrl: async (url: string, userId: string, event?: H3Event): Promise<boolean> => {
    if (!url || !userId) return false
    const cleanUrl = (url || '').trim()
    const urlHash = createBlindIndex(cleanUrl)

    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      try {
        const res = await d1.prepare('DELETE FROM bookmarks WHERE user_id = ? AND url_hash = ?').bind(String(userId), urlHash).run()
        if (Boolean(res?.meta?.changes && res.meta.changes > 0)) return true
        // 兜底查出比对 URL 删除
        const { results } = await d1.prepare('SELECT id, url FROM bookmarks WHERE user_id = ?').bind(String(userId)).all()
        const norm = (u: string) => (u || '').trim().replace(/\/+$/, '').toLowerCase()
        const targetNorm = norm(cleanUrl)
        for (const r of (results || [])) {
          const decUrl = decryptField(r.url)
          if (decUrl === cleanUrl || norm(decUrl) === targetNorm) {
            await d1.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?').bind(r.id, String(userId)).run()
            return true
          }
        }
        return false
      } catch (err) {
        console.error('D1 deleteByUrl error:', err)
        return false
      }
    }

    const db = getSqliteDb()
    const res = db.prepare('DELETE FROM bookmarks WHERE user_id = ? AND url_hash = ?').run(String(userId), urlHash)
    if (res.changes > 0) return true

    // 兼容历史未建立盲索引的数据：全解密比对删除
    const rows = db.prepare('SELECT id, url FROM bookmarks WHERE user_id = ?').all(String(userId)) as any[]
    const norm = (u: string) => (u || '').trim().replace(/\/+$/, '').toLowerCase()
    const targetNorm = norm(cleanUrl)
    let deleted = false
    for (const r of rows) {
      const decUrl = decryptField(r.url)
      if (decUrl === cleanUrl || norm(decUrl) === targetNorm) {
        db.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?').run(r.id, String(userId))
        deleted = true
      }
    }
    return deleted
  }
}

export const dbFolders = {
  findByUser: async (userId: string, event?: H3Event): Promise<FolderRow[]> => {
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const { results } = await d1.prepare('SELECT * FROM folders WHERE user_id = ?').bind(userId).all()
      return (results || []).map((r: any) => ({
        id: r.id,
        user_id: r.user_id,
        name: decryptField(r.name),
        created_at: r.created_at
      }))
    }
    const db = getSqliteDb()
    const rows = db.prepare('SELECT * FROM folders WHERE user_id = ?').all(userId) as any[]
    return rows.map((r: any) => ({
      id: r.id,
      user_id: r.user_id,
      name: decryptField(r.name),
      created_at: r.created_at
    }))
  },
  insert: async (folder: FolderRow, event?: H3Event): Promise<void> => {
    const existing = await dbFolders.findByUser(folder.user_id, event)
    if (existing.some(f => f.name === folder.name)) return

    const encName = encryptField(folder.name)
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      await d1.prepare('INSERT OR IGNORE INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').bind(folder.id, folder.user_id, encName, folder.created_at).run()
      return
    }
    const db = getSqliteDb()
    db.prepare('INSERT OR IGNORE INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').run(folder.id, folder.user_id, encName, folder.created_at)
  },
  batchInsert: async (newFolders: FolderRow[], userId: string, event?: H3Event): Promise<number> => {
    if (!newFolders || newFolders.length === 0) return 0
    const existing = await dbFolders.findByUser(userId, event)
    const existingNames = new Set(existing.map(f => f.name))
    const toInsert = newFolders.filter(f => !existingNames.has(f.name))
    if (toInsert.length === 0) return 0

    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const stmts = toInsert.map(f => d1.prepare('INSERT OR IGNORE INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').bind(f.id, userId, encryptField(f.name), f.created_at))
      for (let i = 0; i < stmts.length; i += 50) {
        await d1.batch(stmts.slice(i, i + 50))
      }
      return toInsert.length
    }

    const db = getSqliteDb()
    const stmt = db.prepare('INSERT OR IGNORE INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)')
    db.exec('BEGIN TRANSACTION')
    try {
      for (const f of toInsert) {
        stmt.run(f.id, userId, encryptField(f.name), f.created_at)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return toInsert.length
  },
  delete: async (name: string, userId: string, event?: H3Event): Promise<void> => {
    const folders = await dbFolders.findByUser(userId, event)
    const targetFolderIds = folders
      .filter(f => f.name === name || f.name.startsWith(name + '/'))
      .map(f => f.id)

    const bookmarks = await dbBookmarks.findByUser(userId, event)
    const toUpdateBookmarks = bookmarks.filter(b => b.folder && (b.folder === name || b.folder.startsWith(name + '/')))

    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const stmts: any[] = []
      for (const fid of targetFolderIds) {
        stmts.push(d1.prepare('DELETE FROM folders WHERE id = ? AND user_id = ?').bind(fid, userId))
      }
      for (const b of toUpdateBookmarks) {
        stmts.push(d1.prepare('UPDATE bookmarks SET folder = NULL WHERE id = ? AND user_id = ?').bind(b.id, userId))
      }
      if (stmts.length > 0) {
        for (let i = 0; i < stmts.length; i += 50) {
          await d1.batch(stmts.slice(i, i + 50))
        }
      }
      return
    }

    const db = getSqliteDb()
    db.exec('BEGIN TRANSACTION')
    try {
      for (const fid of targetFolderIds) {
        db.prepare('DELETE FROM folders WHERE id = ? AND user_id = ?').run(fid, userId)
      }
      for (const b of toUpdateBookmarks) {
        db.prepare('UPDATE bookmarks SET folder = NULL WHERE id = ? AND user_id = ?').run(b.id, userId)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  },
  rename: async (oldName: string, newName: string, userId: string, event?: H3Event): Promise<void> => {
    const folders = await dbFolders.findByUser(userId, event)
    const bookmarks = await dbBookmarks.findByUser(userId, event)
    const now = new Date().toISOString()

    // 1. 文件夹名称层级级联更新
    const folderUpdates: { id: string; name: string }[] = []
    const updatedNames: string[] = []
    for (const f of folders) {
      if (f.name === oldName) {
        folderUpdates.push({ id: f.id, name: newName })
        updatedNames.push(newName)
      } else if (f.name.startsWith(oldName + '/')) {
        const nextName = newName + f.name.slice(oldName.length)
        folderUpdates.push({ id: f.id, name: nextName })
        updatedNames.push(nextName)
      } else {
        updatedNames.push(f.name)
      }
    }

    // 补齐新层级的祖先目录
    const ancestorInserts: FolderRow[] = []
    if (newName.includes('/')) {
      const parts = newName.split('/')
      let cur = ''
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i]
        if (!updatedNames.includes(cur) && !ancestorInserts.some(a => a.name === cur)) {
          ancestorInserts.push({ id: 'f_' + randomUUID(), user_id: userId, name: cur, created_at: now })
        }
      }
    }

    // 2. 书签所属分类级联更新
    const bookmarkUpdates: { id: string; folder: string }[] = []
    for (const b of bookmarks) {
      if (b.folder) {
        if (b.folder === oldName) {
          bookmarkUpdates.push({ id: b.id, folder: newName })
        } else if (b.folder.startsWith(oldName + '/')) {
          bookmarkUpdates.push({ id: b.id, folder: newName + b.folder.slice(oldName.length) })
        }
      }
    }

    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const stmts: any[] = []
      for (const fu of folderUpdates) {
        stmts.push(d1.prepare('UPDATE folders SET name = ? WHERE id = ? AND user_id = ?').bind(encryptField(fu.name), fu.id, userId))
      }
      for (const anc of ancestorInserts) {
        stmts.push(d1.prepare('INSERT OR IGNORE INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').bind(anc.id, userId, encryptField(anc.name), anc.created_at))
      }
      for (const bu of bookmarkUpdates) {
        stmts.push(d1.prepare('UPDATE bookmarks SET folder = ? WHERE id = ? AND user_id = ?').bind(encryptField(bu.folder), bu.id, userId))
      }
      if (stmts.length > 0) {
        for (let i = 0; i < stmts.length; i += 50) {
          await d1.batch(stmts.slice(i, i + 50))
        }
      }
      return
    }

    const db = getSqliteDb()
    db.exec('BEGIN TRANSACTION')
    try {
      for (const fu of folderUpdates) {
        db.prepare('UPDATE folders SET name = ? WHERE id = ? AND user_id = ?').run(encryptField(fu.name), fu.id, userId)
      }
      for (const anc of ancestorInserts) {
        db.prepare('INSERT OR IGNORE INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').run(anc.id, userId, encryptField(anc.name), anc.created_at)
      }
      for (const bu of bookmarkUpdates) {
        db.prepare('UPDATE bookmarks SET folder = ? WHERE id = ? AND user_id = ?').run(encryptField(bu.folder), bu.id, userId)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  },
  reorder: async (folderNames: string[], userId: string, event?: H3Event): Promise<void> => {
    if (!Array.isArray(folderNames)) return
    const sanitizedNames = folderNames
      .filter(n => typeof n === 'string')
      .map(n => n.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 500)

    const completeNames: string[] = []
    const seen = new Set<string>()
    for (const name of sanitizedNames) {
      if (name.includes('/')) {
        const parts = name.split('/')
        let cur = ''
        for (let i = 0; i < parts.length - 1; i++) {
          cur = cur ? `${cur}/${parts[i]}` : parts[i]
          if (!seen.has(cur)) {
            seen.add(cur)
            completeNames.push(cur)
          }
        }
      }
      if (!seen.has(name)) {
        seen.add(name)
        completeNames.push(name)
      }
    }

    const existingRows = await dbFolders.findByUser(userId, event)
    const map = new Map<string, FolderRow>()
    for (const row of existingRows) {
      map.set(row.name, row)
    }

    const now = new Date().toISOString()
    const d1 = getD1Database(event)
    if (d1) {
      await ensureD1Tables(d1)
      const stmts: any[] = [d1.prepare('DELETE FROM folders WHERE user_id = ?').bind(userId)]
      for (const name of completeNames) {
        const row = map.get(name)
        const id = row?.id || ('f_' + randomUUID())
        const createdAt = row?.created_at || now
        stmts.push(d1.prepare('INSERT INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').bind(id, userId, encryptField(name), createdAt))
      }
      // D1 batch 在单个事务中执行，保证重排原子性
      await d1.batch(stmts)
      return
    }

    const db = getSqliteDb()
    db.exec('BEGIN TRANSACTION')
    try {
      db.prepare('DELETE FROM folders WHERE user_id = ?').run(userId)
      const insertStmt = db.prepare('INSERT INTO folders (id, user_id, name, created_at) VALUES (?, ?, ?, ?)')
      for (const name of completeNames) {
        const row = map.get(name)
        const id = row?.id || ('f_' + randomUUID())
        const createdAt = row?.created_at || now
        insertStmt.run(id, userId, encryptField(name), createdAt)
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
}

// =============================================================================
// 2. SSRF 安全检测与 DNS 重绑定深度防御引擎
// =============================================================================
export function isPrivateOrRestrictedIp(ipRaw: string): boolean {
  if (!ipRaw) return true
  let ip = String(ipRaw).trim()
  // 去除 IPv6 方括号与 zone id
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1)
  ip = ip.split('%')[0].trim()
  const lower = ip.toLowerCase()

  // IPv4 映射的 IPv6 地址 (::ffff:127.0.0.1 或 ::ffff:7f00:1)
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7)
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return isPrivateOrRestrictedIp(tail)
    if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(tail)) {
      const [hi, lo] = tail.split(':').map(h => parseInt(h, 16))
      const a = (hi >> 8) & 255, b = hi & 255, c = (lo >> 8) & 255, d = lo & 255
      return isPrivateOrRestrictedIp(`${a}.${b}.${c}.${d}`)
    }
  }

  // IPv4 严格范围校验
  const parts = lower.split('.')
  if (parts.length === 4 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) {
    const [a, b, c] = parts.map(Number)
    if (a === 0) return true                              // 0.0.0.0/8
    if (a === 10) return true                             // 10.0.0.0/8
    if (a === 127) return true                            // 127.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true     // 100.64.0.0/10 CGNAT
    if (a === 169 && b === 254) return true               // 169.254.0.0/16 链路本地/云元数据
    if (a === 172 && b >= 16 && b <= 31) return true      // 172.16.0.0/12
    if (a === 192 && b === 168) return true               // 192.168.0.0/16
    if (a === 192 && b === 0 && c === 0) return true      // 192.0.0.0/24
    if (a === 192 && b === 0 && c === 2) return true      // 文档网段
    if (a === 198 && (b === 18 || b === 19)) return true  // 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true
    if (a === 203 && b === 0 && c === 113) return true
    if (a >= 224) return true                             // 组播/保留
    return false
  }

  // IPv6 严格范围校验
  if (lower === '::' || lower === '::1' || lower === '0:0:0:0:0:0:0:0' || lower === '0:0:0:0:0:0:0:1') return true
  if (/^f[cd][0-9a-f]{0,2}:/.test(lower)) return true     // fc00::/7 唯一本地地址
  if (/^fe[89ab][0-9a-f]?:/.test(lower)) return true      // fe80::/10 链路本地
  if (/^ff[0-9a-f]{0,2}:/.test(lower)) return true        // 组播
  if (lower.startsWith('64:ff9b:')) return true           // NAT64 可能映射内网

  return false
}

export async function validateAndNormalizeTargetUrl(rawUrl: string): Promise<{ valid: boolean; cleanUrl: string; hostname: string; error?: string }> {
  let cleanUrl = (rawUrl || '').trim()
  if (!cleanUrl) {
    return { valid: false, cleanUrl: '', hostname: '', error: '请输入有效的网址' }
  }

  if (!/^https?:\/\//i.test(cleanUrl)) {
    cleanUrl = 'https://' + cleanUrl
  }

  let parsed: URL
  try {
    parsed = new URL(cleanUrl)
  } catch {
    return { valid: false, cleanUrl, hostname: '', error: '网址格式不合法' }
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { valid: false, cleanUrl, hostname: '', error: '安全拦截：仅支持 HTTP 与 HTTPS 协议' }
  }

  // URL.hostname 对 IPv6 返回带方括号形式，这里统一去除以便正确校验
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')

  // 1. 静态格式与特殊字符过滤
  if (
    !hostname ||
    /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|::)$/i.test(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal'
  ) {
    return { valid: false, cleanUrl, hostname, error: '安全拦截：禁止访问本地回环与本地内网地址' }
  }

  if (isPrivateOrRestrictedIp(hostname)) {
    return { valid: false, cleanUrl, hostname, error: '安全拦截：禁止访问私有内网或受限 IP 地址' }
  }

  // 2. DNS 解析深度校验 (防范 DNS Rebinding 攻击)
  try {
    if (dns && typeof dns.lookup === 'function') {
      const addresses = await dns.lookup(hostname, { all: true })
      if (addresses && addresses.length > 0) {
        for (const addr of addresses) {
          if (isPrivateOrRestrictedIp(addr.address)) {
            return {
              valid: false,
              cleanUrl,
              hostname,
              error: `安全拦截：域名被解析为内网或受限 IP (${addr.address})`
            }
          }
        }
      }
    }
  } catch (dnsErr: any) {
    // 若在边缘隔离环境无原生 DNS 解析能力，保持降级容错 (实际请求时仍会再次校验)
  }

  return { valid: true, cleanUrl, hostname }
}

// 抓取前实时 DNS 校验，拦截解析到内网的主机名
async function assertPublicHostname(hostname: string): Promise<void> {
  if (isPrivateOrRestrictedIp(hostname)) {
    throw new Error('安全拦截：禁止访问私有内网或受限 IP 地址')
  }
  try {
    if (dns && typeof dns.lookup === 'function') {
      const addresses = await dns.lookup(hostname, { all: true })
      if (addresses && addresses.length > 0) {
        for (const addr of addresses) {
          if (isPrivateOrRestrictedIp(addr.address)) {
            throw new Error(`安全拦截：域名解析到内网或受限 IP (${addr.address})`)
          }
        }
      }
    }
  } catch (err: any) {
    if (err?.message?.startsWith('安全拦截')) throw err
    throw new Error('无法解析目标域名')
  }
}

/**
 * 安全抓取：手动跟随重定向，每一跳都重新做协议/主机/DNS 校验，杜绝重定向 SSRF
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: { maxRedirects?: number } = {}
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 5
  let currentUrl = rawUrl

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateAndNormalizeTargetUrl(currentUrl)
    if (!check.valid) {
      throw new Error(check.error || '安全拦截：目标地址不被允许')
    }
    await assertPublicHostname(check.hostname)

    const res = await fetch(check.cleanUrl, { ...init, redirect: 'manual' })

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) return res
      if (hop === maxRedirects) throw new Error('重定向次数过多')
      try {
        currentUrl = new URL(location, check.cleanUrl).href
      } catch {
        throw new Error('目标网站返回了非法的重定向地址')
      }
      continue
    }
    return res
  }

  throw new Error('重定向次数过多')
}

// =============================================================================
// 3. 网页正文抓取与清洗引擎 (原生 DOM 提取 + Jina 备用降级)
// =============================================================================
export interface ScrapedPageResult {
  title: string
  content: string
  description?: string
  siteName?: string
  fetchMethod: 'defuddle' | 'jina' | 'failed'
  antiCrawlDetected: boolean
}

export async function scrapeWebPage(targetUrl: string, jinaApiKey?: string): Promise<ScrapedPageResult> {
  const urlCheck = await validateAndNormalizeTargetUrl(targetUrl)
  if (!urlCheck.valid) {
    throw new Error(urlCheck.error || '无效或受限的网址')
  }

  const normalizedUrl = urlCheck.cleanUrl
  let nativeRes: { title: string; content: string; description: string; keywords?: string; siteName: string } | null = null

  // 1. 原生高速离线清洗抓取
  try {
    const res = await fetchWithNativeExtractor(normalizedUrl)
    if (res) {
      nativeRes = res
      // 如果原生抓取拿到了足够充实的正文（>80 字符），直接采用本地高速结果
      if (res.content.trim().length > 80) {
        return {
          title: res.title || normalizedUrl,
          content: res.content,
          description: res.description,
          siteName: res.siteName,
          fetchMethod: 'defuddle',
          antiCrawlDetected: false
        }
      }
    }
  } catch (err: any) {
    // Native extractor fallback
  }

  // 2. 若原生正文较短（如单页应用 SPA、音视频站、或动态渲染页面），尝试使用 Jina Reader 渲染
  try {
    const jinaRes = await fetchWithJina(normalizedUrl, jinaApiKey)
    if (jinaRes && jinaRes.content.trim().length > 30) {
      const antiPatterns = [/just a moment/i, /cloudflare/i, /captcha/i, /access denied/i, /403 forbidden/i, /please enable cookies/i]
      const isAnti = antiPatterns.some(p => p.test(jinaRes.content.slice(0, 500)))
      if (!isAnti) {
        return {
          title: jinaRes.title || nativeRes?.title || normalizedUrl,
          content: jinaRes.content,
          description: nativeRes?.description,
          siteName: nativeRes?.siteName,
          fetchMethod: 'jina',
          antiCrawlDetected: false
        }
      }
    }
  } catch (err: any) {
    // Jina fallback handled
  }

  // 3. 🌟 核心保底兜底：若 Jina 超时/被拦截/限频，坚决不丢弃原生提取到的 title、description 与关键词元数据
  if (nativeRes && (nativeRes.title || nativeRes.description || nativeRes.keywords || nativeRes.content.trim())) {
    const metaParts: string[] = []
    if (nativeRes.title && nativeRes.title !== normalizedUrl) metaParts.push(`【网页标题】：${nativeRes.title}`)
    if (nativeRes.description) metaParts.push(`【网页摘要描述】：${nativeRes.description}`)
    if (nativeRes.keywords) metaParts.push(`【网站关键词/标签】：${nativeRes.keywords}`)
    if (nativeRes.content.trim()) metaParts.push(`【页面提取文本】：\n${nativeRes.content.trim()}`)

    const fallbackContent = metaParts.join('\n\n')
    return {
      title: nativeRes.title || normalizedUrl,
      content: fallbackContent || nativeRes.content || nativeRes.title,
      description: nativeRes.description,
      siteName: nativeRes.siteName,
      fetchMethod: 'defuddle',
      antiCrawlDetected: false
    }
  }

  return { title: normalizedUrl, content: '', fetchMethod: 'failed', antiCrawlDetected: true }
}

async function fetchWithNativeExtractor(url: string) {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 8000) // 8秒熔断
  try {
    const response = await safeFetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Sec-Ch-Ua': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Upgrade-Insecure-Requests': '1'
      }
    })
    clearTimeout(timeoutId)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const html = await response.text()
    if (!html || html.length < 30) throw new Error('Empty HTML')

    // 1. 提取网页标题 (优先 og:title / twitter:title，其次 <title>)
    const ogTitleMatch = html.match(/<meta\s+[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
                         html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i) ||
                         html.match(/<meta\s+[^>]*name=["']twitter:title["'][^>]*content=["']([^"']+)["']/i) ||
                         html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']twitter:title["']/i)
    const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    const title = (ogTitleMatch?.[1] || titleTagMatch?.[1] || '').replace(/&[a-z0-9#]+;/gi, ' ').trim()

    // 2. 提取网页描述与关键词 (og:description, description, keywords)
    const ogDescMatch = html.match(/<meta\s+[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i) ||
                        html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*property=["']og:description["']/i) ||
                        html.match(/<meta\s+[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
                        html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']description["']/i) ||
                        html.match(/<meta\s+[^>]*name=["']twitter:description["'][^>]*content=["']([^"']+)["']/i)
    const description = (ogDescMatch?.[1] || '').replace(/&[a-z0-9#]+;/gi, ' ').trim()

    const kwMatch = html.match(/<meta\s+[^>]*name=["']keywords["'][^>]*content=["']([^"']+)["']/i) ||
                    html.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*name=["']keywords["']/i)
    const keywords = (kwMatch?.[1] || '').replace(/&[a-z0-9#]+;/gi, ' ').trim()

    const siteNameMatch = html.match(/<meta\s+[^>]*property=["']og:site_name["'][^>]*content=["']([^"']+)["']/i) ||
                          html.match(/<meta\s+[^>]*name=["']application-name["'][^>]*content=["']([^"']+)["']/i)
    const siteName = (siteNameMatch?.[1] || '').trim()

    // 3. 提取主体区域 (优先 <article> 或 <main>)
    let targetHtml = html
    const articleMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)
    const mainMatch = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)
    if (articleMatch && articleMatch[1].length > 150) {
      targetHtml = articleMatch[1]
    } else if (mainMatch && mainMatch[1].length > 150) {
      targetHtml = mainMatch[1]
    } else {
      const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
      if (bodyMatch) targetHtml = bodyMatch[1]
    }

    // 4. 清理所有脚本、样式与无用容器标签
    const cleanText = targetHtml
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
      .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ')
      .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, ' ')
      .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, ' ')
      .replace(/<nav\b[^<]*(?:(?!<\/nav>)<[^<]*)*<\/nav>/gi, ' ')
      .replace(/<header\b[^<]*(?:(?!<\/header>)<[^<]*)*<\/header>/gi, ' ')
      .replace(/<footer\b[^<]*(?:(?!<\/footer>)<[^<]*)*<\/footer>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n\n')
      .trim()

    return {
      title,
      content: cleanText.slice(0, 15000),
      description,
      keywords,
      siteName
    }
  } finally {
    clearTimeout(timeoutId)
  }
}

async function fetchWithJina(url: string, apiKey?: string) {
  const jinaUrl = `https://r.jina.ai/${url}`
  const headers: Record<string, string> = {
    'Accept': 'application/json, text/plain, text/markdown, */*',
    'X-Return-Format': 'markdown',
    'X-Timeout': '20'
  }
  if (apiKey?.trim()) headers['Authorization'] = `Bearer ${apiKey.trim()}`
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 25000) // 提升至 25 秒宽容超时，允许 Jina Headless 浏览器充分渲染
  try {
    const res = await fetch(jinaUrl, { headers, signal: controller.signal })
    clearTimeout(timeoutId)
    if (!res.ok) throw new Error(`Jina HTTP ${res.status}`)

    const rawText = await res.text()
    if (!rawText || rawText.trim().length === 0) throw new Error('Jina returned empty body')

    // 优先尝试 JSON 格式解析
    if (rawText.trim().startsWith('{')) {
      try {
        const data = JSON.parse(rawText)
        const content = data?.data?.content || data?.content || data?.data?.text || data?.text || ''
        const title = data?.data?.title || data?.title || ''
        if (content && typeof content === 'string') {
          return { title: typeof title === 'string' ? title : '', content }
        }
      } catch {
        // Fall through to plain text parsing
      }
    }

    // 纯文本 Markdown 兼容解析
    let title = ''
    const titleMatch = rawText.match(/^Title:\s*(.+)$/im) || rawText.match(/^#\s+(.+)$/m)
    if (titleMatch && titleMatch[1]) {
      title = titleMatch[1].trim()
    }

    return { title, content: rawText }
  } finally {
    clearTimeout(timeoutId)
  }
}

// =============================================================================
// 4. 多模型统一调度引擎 (智谱 AI / DeepSeek / Gemini)
// =============================================================================
export interface LlmRequestOptions {
  userPromptText: string
  systemPrompt: string
  scrapedContent?: string
}

export interface LlmResponseResult {
  text: string
  providerName: string
  modelName: string
}

export async function callLlmService(
  options: LlmRequestOptions,
  config: {
    zhipuApiKey?: string
    zhipuModel?: string
    deepseekApiKey?: string
    deepseekModel?: string
    geminiApiKey?: string
    geminiModel?: string
    defaultProvider?: string
    aiApiKey?: string
    aiBaseUrl?: string
    aiModel?: string
  }
): Promise<LlmResponseResult | null> {
  const { userPromptText, systemPrompt } = options

  // 构建可用模型优先级队列 (支持单点异常自动无缝降级到其他已配置模型)
  const providersQueue: ('zhipu' | 'deepseek' | 'gemini' | 'custom')[] = []

  if (config.defaultProvider && config.defaultProvider !== 'auto') {
    const p = config.defaultProvider.toLowerCase().trim() as any
    if (['zhipu', 'deepseek', 'gemini', 'custom'].includes(p)) {
      providersQueue.push(p)
    }
  }

  // 补全其余已配置 API Key 的备选大模型
  if (config.zhipuApiKey?.trim() && !providersQueue.includes('zhipu')) providersQueue.push('zhipu')
  if (config.deepseekApiKey?.trim() && !providersQueue.includes('deepseek')) providersQueue.push('deepseek')
  if (config.geminiApiKey?.trim() && !providersQueue.includes('gemini')) providersQueue.push('gemini')
  if (config.aiApiKey?.trim() && !providersQueue.includes('custom')) providersQueue.push('custom')

  for (const provider of providersQueue) {
    // 1. 智谱 AI
    if (provider === 'zhipu' && config.zhipuApiKey?.trim()) {
      const apiKey = config.zhipuApiKey.trim()
      const preferredModel = config.zhipuModel || 'glm-4.6v-flash'
      const candidateModels = [preferredModel, 'glm-4-flash', 'glm-4v-flash'].filter((v, i, a) => a.indexOf(v) === i)
      for (const model of candidateModels) {
        try {
          const response = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
            method: 'POST',
            signal: AbortSignal.timeout(28000),
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({
              model,
              messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPromptText }],
              temperature: 0.3,
              max_tokens: 2500
            })
          })
          const data = await response.json()
          const text = data?.choices?.[0]?.message?.content
          if (text?.trim()) return { text: text.trim(), providerName: '智谱 AI', modelName: model }
        } catch (err) {
          console.warn(`智谱模型 [${model}] 调用异常，尝试备用模型:`, err)
        }
      }
    }

    // 2. DeepSeek
    if (provider === 'deepseek' && config.deepseekApiKey?.trim()) {
      const apiKey = config.deepseekApiKey.trim()
      const model = config.deepseekModel || 'deepseek-chat'
      try {
        const response = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(28000),
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPromptText }],
            temperature: 0.3,
            max_tokens: 2500
          })
        })
        const data = await response.json()
        const text = data?.choices?.[0]?.message?.content
        if (text?.trim()) return { text: text.trim(), providerName: 'DeepSeek', modelName: model }
      } catch (err) {
        console.warn(`DeepSeek 调用异常，尝试降级到备用大模型:`, err)
      }
    }

    // 3. Google Gemini
    if (provider === 'gemini' && config.geminiApiKey?.trim()) {
      const apiKey = config.geminiApiKey.trim()
      const model = config.geminiModel || 'gemini-2.0-flash'
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`
        const response = await fetch(url, {
          method: 'POST',
          signal: AbortSignal.timeout(28000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents: [{ parts: [{ text: userPromptText }] }],
            generationConfig: { temperature: 0.3, maxOutputTokens: 2500 }
          })
        })
        const data = await response.json()
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text
        if (text?.trim()) return { text: text.trim(), providerName: 'Google Gemini', modelName: model }
      } catch (err) {
        console.warn(`Gemini 调用异常，尝试降级到备用大模型:`, err)
      }
    }

    // 4. 自定义兼容模型
    if (provider === 'custom' && config.aiApiKey?.trim()) {
      const baseUrl = (config.aiBaseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '')
      const apiKey = config.aiApiKey.trim()
      const model = config.aiModel?.trim() || 'gpt-4o-mini'
      const targetUrl = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`
      try {
        const response = await fetch(targetUrl, {
          method: 'POST',
          signal: AbortSignal.timeout(28000),
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPromptText }
            ],
            temperature: 0.3,
            max_tokens: 2500
          })
        })
        if (response.ok) {
          const data = await response.json()
          const text = data?.choices?.[0]?.message?.content
          if (text?.trim()) return { text: text.trim(), providerName: '自定义大模型', modelName: model }
        }
      } catch (err) {
        console.warn(`自定义模型 [${model}] 调用异常:`, err)
      }
    }
  }

  return null
}
