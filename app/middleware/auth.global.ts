import { defineNuxtRouteMiddleware, navigateTo, useCookie } from '#app'
import { useAuth } from '../pages/state'

export default defineNuxtRouteMiddleware(async (to) => {
  const sessionToken = useCookie('auth_session_token')

  // 1. 服务端 SSR 阶段拦截 (直接在服务端重定向，从根源消除首页闪烁)
  if (import.meta.server) {
    const hasCookie = !!sessionToken.value
    if (!hasCookie && to.path !== '/login') {
      const redirectUrl = to.fullPath !== '/' ? `?redirect=${encodeURIComponent(to.fullPath)}` : ''
      return navigateTo(`/login${redirectUrl}`)
    }
    if (hasCookie && to.path === '/login') {
      return navigateTo('/')
    }
    return
  }

  // 2. 客户端阶段：以服务端 /api/auth/user 校验结果为准 (HttpOnly Cookie 鉴权)
  if (import.meta.client) {
    const { currentUser, isAuthChecked, fetchCurrentUser } = useAuth()
    if (!isAuthChecked.value) {
      await fetchCurrentUser()
    }
    const hasAuth = !!currentUser.value

    if (hasAuth && to.path === '/login') {
      return navigateTo('/')
    }
    if (!hasAuth && to.path !== '/login') {
      const redirectUrl = to.fullPath !== '/' ? `?redirect=${encodeURIComponent(to.fullPath)}` : ''
      return navigateTo(`/login${redirectUrl}`)
    }
  }
})
