const token = location.hash.slice(1);
// target 형식: "<namespace.method> <JSON 인수 배열>"
const target = new URLSearchParams(location.search).get('target') ?? '';
const gap = target.indexOf(' ');
const action = gap < 0 ? target : target.slice(0, gap);
const args = gap < 0 ? [] : JSON.parse(target.slice(gap + 1));

const heading = document.getElementById('heading');
const summary = document.getElementById('summary');
const list = document.getElementById('targets');
const cancel = document.getElementById('cancel');
const approve = document.getElementById('approve');
let answered = false;

function answer(approved) {
  if (answered) return;
  answered = true;
  cancel.disabled = true;
  approve.disabled = true;
  chrome.runtime.sendMessage({ type: 'management-confirm', token, approved });
}

cancel.addEventListener('click', () => answer(false));
approve.addEventListener('click', () => answer(true));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') answer(false);
});
cancel.focus();

function addItem({ title, url, meta, missing = false }) {
  const item = document.createElement('li');
  item.className = missing ? 'target missing' : 'target';
  for (const [name, value] of [['title', title], ['url', url], ['meta', meta]]) {
    if (!value) continue;
    const line = document.createElement('div');
    line.className = name;
    line.textContent = value;
    line.title = value;
    item.append(line);
  }
  list.append(item);
}

function show(title, text, approveLabel) {
  heading.textContent = title;
  document.title = title;
  summary.textContent = text;
  summary.hidden = !text;
  approve.textContent = approveLabel;
}

// 최상위 루트를 뺀 상위 폴더 이름을 "북마크바 › 개발" 형태로 만든다.
async function bookmarkPath(node) {
  const names = [];
  let parentId = node.parentId;
  while (parentId && parentId !== '0') {
    const [parent] = await chrome.bookmarks.get(parentId);
    names.unshift(parent.title);
    parentId = parent.parentId;
  }
  return names.join(' › ');
}

function countTree(node) {
  let bookmarks = 0;
  let folders = 0;
  for (const child of node.children ?? []) {
    if (child.url) {
      bookmarks++;
      continue;
    }
    const inner = countTree(child);
    folders += 1 + inner.folders;
    bookmarks += inner.bookmarks;
  }
  return { bookmarks, folders };
}

async function showBookmark(tree) {
  const id = String(args[0]);
  let node;
  try {
    [node] = tree ? await chrome.bookmarks.getSubTree(id) : await chrome.bookmarks.get(id);
  } catch {
    show('The item to delete could not be found', '', 'Delete');
    addItem({ title: `No item with ID ${id} was found.`, missing: true });
    return;
  }
  const isFolder = !node.url;
  const path = await bookmarkPath(node);
  const meta = [path && `Location: ${path}`, `ID ${node.id}`].filter(Boolean).join(' · ');
  if (tree && isFolder) {
    const { bookmarks, folders } = countTree(node);
    const parts = [
      bookmarks && `${bookmarks} bookmark${bookmarks === 1 ? '' : 's'}`,
      folders && `${folders} folder${folders === 1 ? '' : 's'}`,
    ].filter(Boolean);
    if (parts.length) show('Delete this entire folder?', `This will also delete ${parts.join(' and ')}.`, 'Delete all');
    else show('Delete this folder?', 'This folder is empty.', 'Delete');
  } else {
    show(isFolder ? 'Delete this folder?' : 'Delete this bookmark?', '', 'Delete');
  }
  addItem({ title: node.title || '(Untitled)', url: node.url, meta });
}

async function showTabs() {
  const ids = [args[0]].flat();
  const results = await Promise.allSettled(ids.map((id) => chrome.tabs.get(id)));
  const many = ids.length > 1;
  show(many ? `Close ${ids.length} tab${ids.length === 1 ? '' : 's'}?` : 'Close this tab?', '', many ? `Close ${ids.length}` : 'Close');
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      addItem({ title: `Tab ID ${ids[index]} could not be found.`, missing: true });
      return;
    }
    const tab = result.value;
    const flags = [tab.active && 'Active tab', tab.pinned && 'Pinned', tab.audible && 'Playing audio'].filter(Boolean);
    addItem({ title: tab.title || '(Untitled)', url: tab.url || tab.pendingUrl, meta: [...flags, `Tab ID ${tab.id}`].join(' · ') });
  });
}

async function render() {
  if (action === 'bookmarks.remove') await showBookmark(false);
  else if (action === 'bookmarks.removeTree') await showBookmark(true);
  else if (action === 'tabs.remove') await showTabs();
  else {
    show('Continue with this action?', '', 'Continue');
    addItem({ title: target });
  }
  list.removeAttribute('aria-busy');
  if (!answered) approve.disabled = false;
}

render();
