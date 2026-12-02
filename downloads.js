document.getElementById('cancel').onclick = () => window.close();
document.getElementById('allow').onclick = async () => {
  try {
    if (await chrome.permissions.request({ permissions: ['downloads'] })) {
      chrome.downloads.showDefaultFolder();
      window.close();
    } else document.getElementById('message').textContent = '需要下载权限才能打开文件夹。';
  } catch (error) {
    document.getElementById('message').textContent = error.message;
  }
};
