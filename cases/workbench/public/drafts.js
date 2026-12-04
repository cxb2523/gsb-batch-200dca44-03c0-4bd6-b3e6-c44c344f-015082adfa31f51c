const key = 'ftshare-board-drafts-v1';
const draftPattern = /^[a-f0-9]{24}$/;

export function listDrafts() {
  const raw = localStorage.getItem(key);
  if (!raw) return [];
  const drafts = JSON.parse(raw);
  if (!Array.isArray(drafts)) throw new Error('浏览器草稿无法读取。');
  return drafts.filter(item => draftPattern.test(item?.id ?? '') && item.config?.version === 2);
}

export function readDraft(id) {
  return draftPattern.test(id ?? '') ? listDrafts().find(item => item.id === id) : undefined;
}

export function saveDraft(config, id) {
  const drafts = listDrafts();
  const previous = draftPattern.test(id ?? '') && drafts.find(item => item.id === id);
  if (!previous && drafts.length >= 24) throw new Error('草稿已满。可先导出配置备份，再删除不需要的草稿。');
  const freshId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('');
  const draft = { id: previous ? previous.id : freshId(), config, updatedAt: new Date().toISOString() };
  localStorage.setItem(key, JSON.stringify([draft, ...drafts.filter(item => item.id !== draft.id)]));
  return draft;
}

export function deleteDraft(id) {
  localStorage.setItem(key, JSON.stringify(listDrafts().filter(item => item.id !== id)));
}

export function readView(token) {
  if (!/^[\w-]{1,11000}$/.test(token ?? '')) throw new Error('无法读取视图链接。');
  const bytes = Uint8Array.from(atob(token.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function authorUrl(pathname, viewUrl, draftId) {
  const query = new URLSearchParams(viewUrl.split('?')[1]);
  if (pathname === '/workbench') query.set('author', '1');
  if (draftPattern.test(draftId ?? '')) query.set('draft', draftId);
  return pathname + '?' + query;
}
