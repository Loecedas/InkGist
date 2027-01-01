// 墨萃-InkGist 官方扩展 Content Script
(function () {
  function isValidContext() {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
    } catch {
      return false;
    }
  }

  const DEFAULT_LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

  // 仅允许在用户明确授权的 InkGist 站点 origin 上暴露浏览器书签
  async function isAllowedOrigin() {
    try {
      if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return false;
      if (DEFAULT_LOCAL_HOSTS.includes(window.location.hostname)) return true;
      if (!isValidContext() || !chrome.storage || !chrome.storage.local) return false;
      const origin = window.location.origin;
      const result = await new Promise((resolve) => {
        try {
          chrome.storage.local.get(['inkgistOrigins'], (data) => resolve(data || {}));
        } catch {
          resolve({});
        }
      });
      const list = Array.isArray(result.inkgistOrigins) ? result.inkgistOrigins : [];
      return list.includes(origin);
    } catch {
      return false;
    }
  }

  function postToPage(payload) {
    try {
      window.postMessage(payload, window.location.origin);
    } catch {}
  }

  // 监听来自 popup 或 background 的直接消息
  if (isValidContext() && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!isValidContext()) return;
      if (msg && msg.action === 'IMPORT_TO_INKGIST' && Array.isArray(msg.bookmarks)) {
        isAllowedOrigin().then((allowed) => {
          if (!allowed) return;
          postToPage({
            type: 'INKGIST_RESP_BROWSER_BOOKMARKS',
            success: true,
            bookmarks: msg.bookmarks
          });
        });
      }
    });
  }

  // 监听宿主页面的双向 postMessage 通信
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    // 仅接受当前页面自身 origin 发出的消息
    if (event.origin !== window.location.origin) return;

    if (!isValidContext()) return;

    const handle = async () => {
      if (!(await isAllowedOrigin())) return;

      // 1. 实时探活检测
      if (event.data.type === 'INKGIST_CHECK_EXTENSION' || event.data.type === 'INKGIST_EXTENSION_PING') {
        postToPage({
          type: 'INKGIST_EXTENSION_PONG',
          installed: true,
          version: '1.0.0'
        });
      }

      // 2. 实时获取书签列表
      if (event.data.type === 'INKGIST_REQ_BROWSER_BOOKMARKS') {
        try {
          chrome.runtime.sendMessage({ action: 'GET_BROWSER_BOOKMARKS' }, (response) => {
            if (chrome.runtime.lastError || !response) {
              postToPage({
                type: 'INKGIST_RESP_BROWSER_BOOKMARKS',
                success: false,
                bookmarks: []
              });
              return;
            }
            postToPage({
              type: 'INKGIST_RESP_BROWSER_BOOKMARKS',
              success: response.success,
              bookmarks: response.bookmarks || []
            });
          });
        } catch (err) {
          postToPage({
            type: 'INKGIST_RESP_BROWSER_BOOKMARKS',
            success: false,
            bookmarks: []
          });
        }
      }
    };

    handle();
  });

  // 3. 检查是否有 popup 暂存的待导入书签 (仅限已授权站点)
  if (isValidContext() && chrome.storage && chrome.storage.local) {
    isAllowedOrigin().then((allowed) => {
      if (!allowed) return;
      try {
        chrome.storage.local.get(['pendingBookmarks'], (result) => {
          if (!isValidContext()) return;
          if (result && Array.isArray(result.pendingBookmarks) && result.pendingBookmarks.length > 0) {
            postToPage({
              type: 'INKGIST_RESP_BROWSER_BOOKMARKS',
              success: true,
              bookmarks: result.pendingBookmarks
            });
            chrome.storage.local.remove(['pendingBookmarks']);
          }
        });
      } catch {}
    });
  }
})();
