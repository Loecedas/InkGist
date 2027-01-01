let allBookmarks = [];

// 记录用户主动打开扩展弹窗的当前站点为受信任的 InkGist origin，供 content script 校验
try {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const url = tabs && tabs[0] && tabs[0].url;
    if (!url) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      chrome.storage.local.get(['inkgistOrigins'], (data) => {
        const list = Array.isArray(data && data.inkgistOrigins) ? data.inkgistOrigins : [];
        if (!list.includes(parsed.origin)) {
          list.push(parsed.origin);
          chrome.storage.local.set({ inkgistOrigins: list.slice(-20) });
        }
      });
    } catch {}
  });
} catch {}

// 1. 获取所有书签
chrome.runtime.sendMessage({ action: 'GET_BROWSER_BOOKMARKS' }, (response) => {
  if (response && response.success) {
    allBookmarks = response.bookmarks || [];
    document.getElementById('count').textContent = `${allBookmarks.length} 个`;
  } else {
    document.getElementById('count').textContent = '读取失败';
  }
});

// 2. 点击直接打开墨萃并自动填入所有书签开始总结
document.getElementById('importBtn').addEventListener('click', () => {
  if (!allBookmarks.length) {
    alert('未在浏览器中找到有效书签');
    return;
  }

  // 存入 storage
  chrome.storage.local.set({ pendingBookmarks: allBookmarks }, () => {
    // 查找已打开的墨萃标签页
    chrome.tabs.query({ url: ['http://localhost:*/*', 'https://*/*'] }, (tabs) => {
      const inkgistTab = tabs.find(t => t.url && (t.url.includes('localhost') || t.url.includes('127.0.0.1') || t.url.includes('inkgist')));
      if (inkgistTab && inkgistTab.id) {
        chrome.tabs.update(inkgistTab.id, { active: true });
        chrome.tabs.sendMessage(inkgistTab.id, { action: 'IMPORT_TO_INKGIST', bookmarks: allBookmarks });
        window.close();
      } else {
        // 打开墨萃本地地址
        chrome.tabs.create({ url: 'http://localhost:3000/?import_extension=1' }, () => {
          window.close();
        });
      }
    });
  });
});
