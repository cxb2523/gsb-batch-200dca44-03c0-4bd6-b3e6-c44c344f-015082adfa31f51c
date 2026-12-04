import { deleteDraft, listDrafts } from './drafts.js';

const status = document.querySelector('#draft-status');
const list = document.querySelector('#draft-list');
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
function render() {
  try {
    const drafts = listDrafts();
    status.hidden = drafts.length > 0;
    status.textContent = drafts.length ? '' : '还没有保存的草稿。';
    list.replaceChildren(...drafts.map(draft => {
      const item = document.createElement('li');
      const content = document.createElement('div');
      content.className = 'draft-record';
      const title = Object.assign(document.createElement('a'), {
        textContent: draft.config.title,
        href: '/workbench?author=1&draft=' + draft.id
      });
      const updated = new Date(draft.updatedAt);
      content.append(title);
      if (Number.isFinite(+updated)) {
        const metadata = document.createElement('time');
        metadata.dateTime = updated.toISOString();
        metadata.textContent = '更新于 ' + date.format(updated);
        content.append(metadata);
      }
      const discard = Object.assign(document.createElement('button'), { type: 'button', textContent: '删除' });
      discard.setAttribute('aria-label', '删除草稿 ' + draft.config.title);
      discard.onclick = () => {
        if (!confirm('删除本浏览器里的草稿「' + draft.config.title + '」？')) return;
        try {
          deleteDraft(draft.id);
          render();
        } catch {
          status.hidden = false;
          status.textContent = '无法删除此草稿。';
        }
      };
      item.append(content, discard);
      return item;
    }));
  } catch {
    status.hidden = false;
    list.replaceChildren();
    status.textContent = '此浏览器无法读取草稿。';
  }
}
render();
window.addEventListener('pageshow', render);

try {
  const response = await fetch('/api/catalog');
  if (response.ok && (await response.json()).presets?.some(preset => preset.id === 'vix')) {
    document.querySelector('#copy-vix').hidden = false;
    document.querySelector('#vix-availability').hidden = true;
  }
} catch {
  // Keep copying unavailable until this deployment confirms the VIX template.
}
