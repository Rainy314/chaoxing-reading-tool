chrome.action.onClicked.addListener(async ({ id }) => {
  try {
    await chrome.tabs.sendMessage(id, { type: "open-reader-panel" });
  } catch {
    await chrome.action.setTitle({
      tabId: id,
      title: "请打开超星网页阅读器。刚安装扩展时请先刷新阅读页。",
    });
  }
});
