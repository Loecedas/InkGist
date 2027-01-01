import { defineEventHandler, readBody, createError, setCookie, deleteCookie, getCookie, getRouterParam } from 'h3'
import {
  dbUsers,
  hashPassword,
  verifyPassword,
  dummyPasswordVerify,
  createSession,
  destroySession,
  getAuthenticatedUser,
  checkRateLimit,
  getClientIp,
  validateUsername,
  getAuthCookieOptions
} from '../../utils'

export default defineEventHandler(async (event) => {
  const action = getRouterParam(event, 'action')
  const method = event.node.req.method
  const clientIp = getClientIp(event)

  // 1. 获取当前登录状态 GET /api/auth/user (不向 JS 暴露会话令牌)
  if (action === 'user' && method === 'GET') {
    const user = await getAuthenticatedUser(event)
    return {
      success: true,
      user: user || null
    }
  }

  // 2. 用户登录 POST /api/auth/login
  if (action === 'login' && method === 'POST') {
    // 防暴力碰撞限流：每个 IP 5 分钟内最多尝试 10 次
    const rateCheck = checkRateLimit(`login_${clientIp}`, 10, 5 * 60 * 1000)
    if (!rateCheck.allowed) {
      throw createError({
        statusCode: 429,
        statusMessage: `登录尝试次数过多，请在 ${Math.ceil(rateCheck.resetMs / 1000)} 秒后再试`
      })
    }

    const { username, password } = (await readBody(event)) || {}
    if (!username || !password) {
      throw createError({ statusCode: 400, statusMessage: '请输入用户名和密码' })
    }

    const userCheck = validateUsername(String(username))
    if (!userCheck.valid) {
      throw createError({ statusCode: 400, statusMessage: userCheck.error || '用户名格式不正确' })
    }

    const cleanUsername = userCheck.clean

    // 额外按账号维度限流，防止分布式 IP 爆破单一账号
    const accountRateCheck = checkRateLimit(`login_account_${cleanUsername.toLowerCase()}`, 10, 15 * 60 * 1000)
    if (!accountRateCheck.allowed) {
      throw createError({
        statusCode: 429,
        statusMessage: `该账号登录尝试过于频繁，请在 ${Math.ceil(accountRateCheck.resetMs / 1000)} 秒后再试`
      })
    }

    const user = await dbUsers.findByName(cleanUsername, event)
    if (!user) {
      // 执行等价哈希计算，避免通过响应时间枚举用户名是否存在
      dummyPasswordVerify(String(password))
      throw createError({ statusCode: 401, statusMessage: '用户名或密码错误，请检查后重试' })
    }

    const { valid, needsRehash } = verifyPassword(String(password), user.password_hash, user.salt)
    if (!valid) {
      throw createError({ statusCode: 401, statusMessage: '用户名或密码错误，请检查后重试' })
    }

    // 若旧用户使用旧版迭代次数，在登录成功时自动平滑升级为 OWASP 标准哈希
    if (needsRehash) {
      const { hash: newHash, salt: newSalt } = hashPassword(String(password))
      await dbUsers.updatePassword(user.id, newHash, newSalt, event)
    }

    const token = await createSession(user.id, event)

    // 仅下发 HttpOnly 会话 Cookie，不再下发 JS 可读 Cookie 或在响应体中返回 token
    setCookie(event, 'auth_session_token', token, getAuthCookieOptions(event, true))
    // 清理历史遗留的非 HttpOnly 客户端 Cookie
    deleteCookie(event, 'auth_client_token', { path: '/' })

    return {
      success: true,
      message: '登录成功',
      user: { id: user.id, username: user.username, createdAt: user.created_at }
    }
  }

  // 3. 用户注册 POST /api/auth/register (注册通道已关闭)
  if (action === 'register' && method === 'POST') {
    throw createError({
      statusCode: 403,
      statusMessage: '注册通道已关闭，仅支持已有账号登录'
    })
  }

  // 4. 退出登录 POST /api/auth/logout
  if (action === 'logout' && method === 'POST') {
    const token = getCookie(event, 'auth_session_token') ||
      getCookie(event, 'auth_client_token') ||
      event.node?.req?.headers?.cookie?.match(/auth_session_token=([^;]+)/)?.[1]
    if (token) await destroySession(token, event)
    deleteCookie(event, 'auth_session_token', { path: '/', httpOnly: true, sameSite: 'lax', secure: getAuthCookieOptions(event, true).secure })
    deleteCookie(event, 'auth_client_token', { path: '/' })
    return { success: true, message: '已安全退出登录' }
  }

  throw createError({ statusCode: 404, statusMessage: 'Not Found' })
})
