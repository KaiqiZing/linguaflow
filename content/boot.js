/**
 * 消息入口：popup / 右键菜单 / 快捷键 → 内容脚本
 */
(() => {
  const LT = globalThis.LT;
  if (!LT) return;
  if (LT.__bootLoaded) return;
  LT.__bootLoaded = true;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;

    if (type === 'LT_PING') {
      sendResponse({ ok: true, top: LT.isTopFrame, href: location.href });
      return false;
    }

    if (type === 'LT_VIDEO_TOGGLE') {
      if (typeof LT.videoToggle === 'function') {
        LT.videoToggle();
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: '当前页面没有可翻译的视频' });
      }
      return false;
    }

    if (type === 'LT_VIDEO_RETRANSLATE') {
      if (typeof LT.videoRetranslate === 'function') {
        sendResponse(LT.videoRetranslate(message.force !== false));
      } else {
        sendResponse({ ok: false, error: '当前页面不支持字幕预翻译' });
      }
      return false;
    }

    if (type === 'LT_STATUS') {
      sendResponse({
        ok: true,
        top: LT.isTopFrame,
        video: LT.videoStatus?.() || null,
        engine: LT.settings?.engine || 'google'
      });
      return false;
    }

    if (type === 'LT_RELOAD_SETTINGS') {
      LT.refreshSettings();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  LT.log('内容脚本已就绪', LT.isTopFrame ? '(主框架)' : '(子框架)');
})();
