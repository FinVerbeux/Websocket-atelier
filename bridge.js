const toPanel = m => { try { chrome.runtime.sendMessage(m).catch(() => {}); } catch {} };
addEventListener('message', e => { if (e.source === window && e.data?.__wsa === 'page') toPanel(e.data.msg); });
chrome.runtime.onMessage.addListener(cmd => { postMessage({ __wsa: 'cmd', cmd }, '*'); });
chrome.storage.local.get('wsaRules', ({ wsaRules }) => {
  if (wsaRules?.length) postMessage({ __wsa: 'cmd', cmd: { type: 'rules', rules: wsaRules } }, '*');
});
