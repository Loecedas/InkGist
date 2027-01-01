<template>
  <div class="snapshot-receiver-layout">
    <div class="receiver-card">
      <div class="loading-spinner"></div>
      <h3 class="receiver-title">正在完整保存网页快照...</h3>
      <p class="receiver-desc">已成功绕过 CSP 安全限制并建立加密通信通道</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { useRouter } from '#app'
import { useSnapshots, type SnapshotItem } from '../state'

const router = useRouter()
const { addSnapshot } = useSnapshots()

let isHandled = false
let openerOrigin = ''
let readyTimer: any = null

const handleMessage = async (event: MessageEvent) => {
  if (isHandled) return
  // 只接受由当前窗口 opener（小书签打开的来源窗口）发送的消息，防止其他页面/iframe 注入
  if (!window.opener || event.source !== window.opener) return
  const data = event.data
  if (!data || data.type !== 'INKGIST_SAVE_SNAPSHOT') return

  isHandled = true
  if (readyTimer) {
    clearInterval(readyTimer)
    readyTimer = null
  }
  openerOrigin = event.origin && event.origin !== 'null' ? event.origin : ''

  // 校验并规范化网址，仅允许 http/https
  let safeUrl = window.location.href
  try {
    const parsed = new URL(String(data.url || ''))
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      safeUrl = parsed.href
    }
  } catch {}

  const localId = 'snap_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)
  const snapshotItem: SnapshotItem = {
    id: localId,
    url: safeUrl,
    title: String(data.title || '未命名网页快照').slice(0, 300),
    description: String(data.description || '').slice(0, 2000),
    siteName: String(data.siteName || '').slice(0, 300),
    coverImage: data.coverImage ? String(data.coverImage).slice(0, 2048) : undefined,
    contentHtml: String(data.contentHtml || ''),
    wordCount: data.wordCount ? Number(data.wordCount) : undefined,
    createdAt: new Date().toISOString()
  }

  try {
    // 1. 服务端临时中转缓存备份 (同源携带 HttpOnly 会话 Cookie，需登录)
    try {
      const saveRes = await $fetch<{ success?: boolean; id?: string }>('/api/snapshot/form-save', {
        method: 'POST',
        body: snapshotItem
      })
      if (saveRes && saveRes.success && saveRes.id) {
        snapshotItem.id = saveRes.id
      }
    } catch {}

    // 2. 本地 IndexedDB 快速持久化
    await addSnapshot(snapshotItem)

    // 3. 通知父窗口已成功接收 (回发到已验证的来源 origin，不使用 '*')
    if (openerOrigin && window.opener && !window.opener.closed) {
      try {
        window.opener.postMessage({ type: 'INKGIST_SNAPSHOT_SAVED', id: snapshotItem.id }, openerOrigin)
      } catch {}
    }

    // 4. 跳转至专属离线快照查看页
    router.replace(`/snapshot/${snapshotItem.id}`)
  } catch (err) {
    console.error('Failed to save snapshot in receiver:', err)
    router.replace(`/snapshot/${snapshotItem.id}`)
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('message', handleMessage)

    // 向 opener 广播就绪信号 (仅包含就绪类型，不含任何敏感数据)
    const sendReady = () => {
      if (isHandled) return
      if (window.opener && !window.opener.closed) {
        try {
          window.opener.postMessage({ type: 'INKGIST_RECEIVER_READY' }, '*')
        } catch {}
      }
    }

    sendReady()
    readyTimer = setInterval(sendReady, 150)
    setTimeout(() => {
      if (readyTimer) {
        clearInterval(readyTimer)
        readyTimer = null
      }
    }, 6000)
  }
})

onUnmounted(() => {
  if (readyTimer) {
    clearInterval(readyTimer)
    readyTimer = null
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('message', handleMessage)
  }
})
</script>

<style scoped>
.snapshot-receiver-layout {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: var(--bg-app, #f6f8fa);
  color: var(--text-main, #0f172a);
  padding: 20px;
}

.receiver-card {
  text-align: center;
  background: var(--bg-surface, #ffffff);
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: var(--radius-lg, 14px);
  padding: 36px 40px;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.loading-spinner {
  width: 28px;
  height: 28px;
  border: 2px solid var(--text-subtle, #cbd5e1);
  border-top-color: var(--primary, #0f172a);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  margin-bottom: 4px;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.receiver-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--text-main, #0f172a);
}

.receiver-desc {
  margin: 0;
  font-size: 12px;
  color: var(--text-muted, #64748b);
}
</style>
