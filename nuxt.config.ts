import pkg from './package.json'

const getCommitSha = (): string => {
  if (process.env.CF_PAGES_COMMIT_SHA) return process.env.CF_PAGES_COMMIT_SHA.slice(0, 7)
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7)
  try {
    const { execSync } = require('node:child_process')
    return execSync('git rev-parse --short HEAD', { encoding: 'utf-8', timeout: 2000 }).trim()
  } catch {
    return ''
  }
}

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  ssr: false,
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  future: {
    compatibilityVersion: 3
  },
  nitro: {
    preset: process.env.NITRO_PRESET || 'cloudflare_module'
  },
  routeRules: {
    '/**': {
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data: http: https:; media-src 'self' data: blob: http: https:; connect-src 'self' http: https:; frame-src 'self' about: blob:; object-src 'none'; base-uri 'self' http: https:; form-action 'self'; frame-ancestors 'self'"
      }
    }
  },
  srcDir: 'app',
  runtimeConfig: {
    // 智谱 AI
    zhipuApiKey: process.env.ZHIPU_API_KEY || '',
    zhipuModel: process.env.ZHIPU_MODEL || 'glm-4.6v-flash',

    // DeepSeek
    deepseekApiKey: process.env.DEEPSEEK_API_KEY || '',
    deepseekModel: process.env.DEEPSEEK_MODEL || 'deepseek-chat',

    // 谷歌 Gemini
    geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',

    // 首选提供商 (auto / zhipu / deepseek / gemini)
    defaultProvider: process.env.DEFAULT_PROVIDER || 'auto',

    // 抓取模型
    jinaApiKey: process.env.JINA_API_KEY || '',

    // Karakeep (Hoarder) 同步
    karakeepInstanceUrl: process.env.KARAKEEP_INSTANCE_URL || 'https://cloud.karakeep.app',
    karakeepApiKey: process.env.KARAKEEP_API_KEY || '',

    // 通用兼容
    aiApiKey: process.env.AI_API_KEY || '',
    aiBaseUrl: process.env.AI_BASE_URL || '',
    aiModel: process.env.AI_MODEL || '',

    public: {
      appTitle: '墨萃 InkGist',
      appVersion: pkg.version || '1.1.0',
      appCommit: getCommitSha()
    }
  },
  app: {
    head: {
      title: '墨萃 InkGist - AI 网页智能速读与书签管理',
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'description', content: '墨萃 InkGist - 基于大模型的扁平化水墨风网页智能速读与书签管理工具' }
      ],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }
      ]
    },
    pageTransition: false,
    layoutTransition: false
  }
})
