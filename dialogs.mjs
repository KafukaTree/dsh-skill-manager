import { designText } from './design.mjs';
import { controlIcon as icon } from './control-icon.mjs';
import { skillState } from './skill-state.mjs';

const text = designText;
const tools = [
  { id: 'claude', name: 'Claude Code', path: '.claude/skills', icon: 'square-terminal' },
  { id: 'codex', name: 'Codex', path: '.agents/skills', icon: 'braces' },
  { id: 'gemini', name: 'Gemini CLI', path: '.gemini/skills', icon: 'sparkles' },
];
const repositories = [
  { name: 'Anthropic Skills', path: 'anthropics/skills' },
  { name: 'Vercel Agent Skills', path: 'vercel-labs/agent-skills' },
  { name: 'Google Gemini Skills', path: 'google-gemini/gemini-skills' },
];
const recentlyViewed = new Set();
let dialogSequence = 0;

function el(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value != null) element.textContent = String(value);
  return element;
}

function glyph(name, size = 18) {
  const svg = icon(name, size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  return svg;
}

function button(label, action, style = '') {
  const control = el('button', `smf-btn ${style}`, label);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function iconTile(name) {
  const tile = el('span', 'smf-icon-tile');
  tile.append(glyph(name));
  return tile;
}

function itemCopy(name, detail, mono = true) {
  const copy = el('span', 'smf-item-copy');
  const title = el('span', 'smf-item-name', name);
  title.title = name;
  copy.append(title);
  if (detail) {
    const secondary = el('span', `smf-item-detail${mono ? ' smf-mono' : ''}`, detail);
    secondary.title = detail;
    copy.append(secondary);
  }
  return copy;
}

function sourceCard(iconName, name, path, trailing) {
  const card = el('div', 'smf-source-card');
  card.append(iconTile(iconName), itemCopy(name, path));
  if (trailing) card.append(trailing);
  return card;
}

function fieldLabel(label, id) {
  const controlLabel = el('label', 'smf-label', label);
  controlLabel.htmlFor = id;
  return controlLabel;
}

function inputBox(control, iconName, hasChevron = false) {
  const box = el('div', 'smf-input-box');
  box.append(glyph(iconName, 17), control);
  if (hasChevron) box.append(glyph('chevron-down', 15));
  return box;
}

function basename(path) {
  return String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';
}

function directoryPath(directory) {
  return directory?.displayPath || directory?.path || '';
}

function joinDisplayPath(directory, relative) {
  const root = directoryPath(directory);
  if (!root || !relative) return root;
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return `${root.replace(/[\\/]$/, '')}${separator}${relative.replace(/[\\/]/g, separator)}`;
}

function githubUrl(input) {
  const value = input.trim();
  if (value.startsWith('github.com/')) return `https://${value}`;
  if (/^[\w.-]+\/[\w.-]+(?:\/.*)?$/.test(value)) return `https://github.com/${value}`;
  return value;
}

function repositoryPath(url) {
  return url.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\/$/, '');
}

function fileTree(name, files, label = text('sm-r5-186', '压缩包内容')) {
  const root = new Map();
  for (const path of files) {
    let directory = root;
    for (const part of String(path).split(/[\\/]/).filter(part => part && part !== '.')) {
      if (!directory.has(part)) directory.set(part, new Map());
      directory = directory.get(part);
    }
  }

  function folder(label, children, depth) {
    const group = el('details', 'smf-tree-folder');
    group.open = depth < 2;
    const title = el('summary', 'smf-tree-line');
    title.append(glyph(depth ? 'folder' : 'folder-open', depth ? 15 : 17), el('span', '', `${label}/`));
    group.append(title);
    const list = el('ul', 'smf-tree-list');
    const entries = [...children.entries()].sort(([a], [b]) => {
      if (a === 'SKILL.md') return -1;
      if (b === 'SKILL.md') return 1;
      return a.localeCompare(b);
    });
    for (const [key, descendants] of entries) {
      const item = el('li');
      if (descendants.size) item.append(folder(key, descendants, depth + 1));
      else {
        const line = el('span', 'smf-tree-line');
        line.append(glyph('file-text', 15), el('span', '', key));
        item.append(line);
      }
      list.append(item);
    }
    group.append(list);
    return group;
  }

  const tree = el('div', 'smf-tree smf-mono');
  tree.setAttribute('aria-label', label);
  if (root.size) tree.append(folder(name, root, 0));
  else tree.append(el('p', 'smf-empty', '压缩包中没有可预览的文件。'));
  return tree;
}

function familyContents(family, files) {
  const section = el('section', 'smf-family');
  if (family.description) section.append(el('p', 'smf-family-description', family.description));
  const heading = el('div', 'smf-section-heading smf-list-heading');
  heading.append(el('h3', 'smf-label', '包内技能'), el('span', 'smf-count', `${family.members.length} 个技能`));
  const members = el('ul', 'smf-choice-list smf-candidates smf-family-members');
  members.setAttribute('aria-label', '包内技能');
  members.tabIndex = 0;
  for (const member of family.members) {
    const row = el('li', 'smf-family-member');
    const copy = itemCopy(member.name, member.description, false);
    copy.append(el('code', 'smf-mono smf-member-path', member.entry));
    row.append(copy);
    if (member.invocation) row.append(el('span', 'smf-count', skillState(member).label));
    members.append(row);
  }
  section.append(heading, members);
  if (files.length) {
    const details = el('details', 'smf-family-files');
    details.append(el('summary', '', `查看全部 ${files.length} 个文件`));
    details.addEventListener('toggle', () => {
      if (details.open && details.childElementCount === 1) details.append(fileTree(family.id, files, '工具包文件'));
    });
    section.append(details);
  }
  return section;
}

function familyReceipt(result) {
  const members = result.members || result.family.members;
  const name = result.package?.label || result.family.name;
  const count = result.memberCount ?? members.length;
  let summary = `${result.replaced ? '已更新' : '已导入'}工具包「${name}」，共 ${count} 个技能`;
  if (result.enabled === false) summary += '，工具包已停用';
  else if (members.every(member => typeof member.enabled === 'boolean')) {
    summary += `，其中 ${members.filter(member => skillState(member).model).length} 个允许 Agent 自动调用`;
  }
  if (result.familyRoot) summary += `。保存到 ${result.familyRoot}`;
  return { name, members, summary };
}

export function openFlow(container, api, { kind, hasWorkspace = true }, onChanged) {
  const prefix = `skill-flow-${++dialogSequence}`;
  const opener = document.activeElement;
  const dialog = el('dialog', 'sm-flow sm-design');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', `${prefix}-title`);
  container.append(dialog);

  let active = true;
  let operation = 0;
  let writing = false;
  let libraryPromise;
  let library;
  let directoryId;
  let enabled = true;
  let localSource = null;
  let localLabel = '';
  let manualPath = false;
  let tool = tools[0];
  let scope = 'user';
  let url = `https://github.com/${repositories[0].path}`;
  let source;
  let listing;
  let selected = new Set();
  let query = '';
  let filter = 'all';
  let queue = [];
  let index = 0;
  let preview;
  const installed = [];
  const warnings = [];
  let skipped = 0;
  let pendingRegistration = '';

  function release(handle) {
    if (handle && api.cancel) void Promise.resolve().then(() => api.cancel(handle)).catch(() => {});
  }

  function releasePreview() {
    release(preview?.token);
    preview = null;
  }

  function releaseUpload(value) {
    if (value?.uploadId) release({ uploadId: value.uploadId });
  }

  function remove(restoreFocus) {
    if (!active) return;
    active = false;
    operation++;
    if (!writing) releasePreview();
    releaseUpload(localSource);
    if (dialog.open) dialog.close();
    dialog.remove();
    if (restoreFocus && opener?.isConnected && typeof opener.focus === 'function') {
      opener.focus({ preventScroll: true });
    }
  }

  function finish(interrupted = false) {
    if (!active || writing) return;
    remove(true);
    const singles = installed.filter(item => !item.members);
    const report = installed.filter(item => item.members).map(item => item.summary);
    if (singles.length === 1) report.push(`${singles[0].enabled ? '已导入并启用' : '已导入'} ${singles[0].name}`);
    else if (singles.length) report.push(`已导入 ${singles.length} 个技能`);
    if (report.length && interrupted && !pendingRegistration) report.push('其余未导入');
    if (skipped) report.push(`已跳过 ${skipped} 项`);
    if (pendingRegistration) report.push(pendingRegistration);
    if (report.length) onChanged?.([...report, ...warnings].join('。'));
  }

  const close = () => finish(true);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  let pressedOutside = false;
  function outside(event) {
    const box = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < box.left || event.clientX > box.right ||
      event.clientY < box.top || event.clientY > box.bottom);
  }
  dialog.addEventListener('pointerdown', event => { pressedOutside = outside(event); });
  dialog.addEventListener('click', event => {
    if (pressedOutside && outside(event)) close();
    pressedOutside = false;
  });

  function layout(view, title, description = '', dismissible = true) {
    dialog.dataset.view = view;
    const header = el('header', 'smf-head');
    const heading = el('h2', '', title);
    heading.id = `${prefix}-title`;
    heading.tabIndex = -1;
    header.append(heading);
    if (description) {
      const caption = el('p', 'smf-subtitle', description);
      caption.id = `${prefix}-description`;
      header.append(caption);
      dialog.setAttribute('aria-describedby', caption.id);
    } else dialog.removeAttribute('aria-describedby');
    if (dismissible) {
      const cross = button('', close, 'smf-close');
      cross.setAttribute('aria-label', '关闭');
      cross.title = '关闭';
      cross.append(glyph('x', 16));
      header.append(cross);
    }
    const body = el('div', 'smf-body');
    const footer = el('footer', 'smf-footer');
    dialog.replaceChildren(header, body, footer);
    if (dialog.open) heading.focus({ preventScroll: true });
    return { body, footer };
  }

  function show() {
    if (active && dialog.isConnected && !dialog.open) {
      dialog.showModal();
      dialog.querySelector('h2')?.focus({ preventScroll: true });
    }
  }

  function cancelButton() { return button(text('sm-r5-89', '取消'), close); }

  async function run({ title, detail, task, success, failure, back, discarded, failedAfterClose }) {
    const current = ++operation;
    writing = !back;
    const { body, footer } = layout('working', title, '', !writing);
    const loader = el('div', 'smf-loading');
    const progress = el('progress', 'smf-progress');
    progress.setAttribute('aria-label', detail);
    const status = el('p', 'smf-loading-text', detail);
    status.setAttribute('role', 'status');
    loader.append(glyph('loader', 34), status, progress);
    body.append(loader);
    if (back) footer.append(button(text('sm-r5-431', '上一步'), () => { operation++; back(); }));
    else footer.remove();

    let result;
    try { result = await task(() => active && operation === current); }
    catch (error) {
      if (active && operation === current) { writing = false; failure(error); }
      else failedAfterClose?.();
      return;
    }
    if (active && operation === current) { writing = false; success(result); }
    else discarded?.(result);
  }

  function loadLibrary() {
    if (!libraryPromise) {
      libraryPromise = Promise.resolve().then(() => api.list()).then(result => {
        library = result;
        const directories = writableDirectories();
        if (!directories.some(directory => directory.id === directoryId)) {
          directoryId = (directories.find(directory => directory.kind === 'personal') || directories[0])?.id;
        }
        return result;
      }).catch(error => { libraryPromise = undefined; throw error; });
    }
    return libraryPromise;
  }

  function writableDirectories() {
    return (library?.directories || []).filter(directory => directory.writable === true);
  }

  function destination() {
    return writableDirectories().find(directory => directory.id === directoryId);
  }

  function directorySelect(afterChange) {
    const select = el('select', 'smf-field');
    select.id = `${prefix}-directory`;
    const directories = writableDirectories();
    for (const directory of directories) {
      const option = el('option', '', `${directory.label}   ·   ${directoryPath(directory)}`);
      option.value = directory.id;
      option.selected = directory.id === directoryId;
      select.append(option);
    }
    if (!directories.length) {
      select.append(el('option', '', '暂无可写的技能目录'));
      select.disabled = true;
    }
    select.addEventListener('change', () => { directoryId = directories[select.selectedIndex]?.id; afterChange(); });
    return inputBox(select, 'folder', true);
  }

  function noDirectory() {
    return el('p', 'smf-hint', '请在技能目录中添加可写的存放位置后重试。');
  }

  function localCardTitle() {
    return basename(localSource?.path) || localSource?.name || localLabel || localSource?.fileName || '已选择的技能';
  }

  function localPage(problem = '') {
    const { body, footer } = layout('local', text('sm-r5-93', '从本地导入'),
      '选择技能或工具包，预览内容后选择保存目录。');
    const zone = el('div', 'smf-drop');
    const symbol = el('span', 'smf-drop-icon');
    symbol.append(glyph('folder-plus', 24));
    const instruction = el('p', 'smf-drop-title');
    const choices = el('div', 'smf-drop-actions');
    choices.append(button(text('sm-r5-77', '选择文件'), () => pick('file'), 'smf-small'),
      button(text('sm-r5-79', '选择文件夹'), () => pick('directory'), 'smf-small'));
    zone.append(symbol, instruction, choices);
    body.append(zone);

    let entered = 0;
    zone.addEventListener('dragenter', event => {
      event.preventDefault(); entered++; zone.classList.add('smf-dragging');
    });
    zone.addEventListener('dragover', event => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    zone.addEventListener('dragleave', event => {
      event.preventDefault(); entered = Math.max(0, entered - 1);
      if (!entered) zone.classList.remove('smf-dragging');
    });
    zone.addEventListener('drop', event => {
      event.preventDefault(); event.stopPropagation();
      entered = 0; zone.classList.remove('smf-dragging');
      const transfer = event.dataTransfer;
      if (!transfer) return;
      const label = transfer.files?.[0]?.name || '';
      run({ title: text('sm-r5-93', '从本地导入'), detail: '正在读取拖入的技能…',
        task: () => api.dropped(transfer), back: () => localPage(), discarded: releaseUpload,
        success: value => { if (value) setLocal(value, label); localPage(); },
        failure: error => localPage(error.message || '读取失败，请重新选择文件或输入本机路径。') });
    });

    const sourcePath = el('input', 'smf-field smf-mono');
    if (manualPath) {
      sourcePath.id = `${prefix}-path`;
      sourcePath.type = 'text';
      sourcePath.autocomplete = 'off';
      sourcePath.spellcheck = false;
      sourcePath.placeholder = '~/Downloads/my-skill';
      sourcePath.value = localSource?.type === 'local' ? localSource.path : '';
      const manual = el('div', 'smf-manual');
      manual.append(fieldLabel('本机文件或文件夹路径', sourcePath.id), inputBox(sourcePath, 'folder'));
      body.append(manual);
    }
    if (problem) {
      const alert = el('p', 'smf-inline-error', problem);
      alert.setAttribute('role', 'alert');
      body.append(alert);
    }
    const formats = el('dl', 'smf-formats');
    for (const [name, description] of [
      [text('sm-r5-82', 'Markdown'), text('sm-r5-83', '单个 .md 文件，YAML 文件头含 name 和 description。')],
      [text('sm-r5-84', '技能文件夹'), '选择单个技能目录，或包含多个 SKILL.md 的工具包目录。'],
      [text('sm-r5-86', '压缩包'), '选择 .zip 或 .skill。包内的技能、脚本和模板将一起导入。'],
    ]) formats.append(el('dt', '', name), el('dd', '', description));
    body.append(formats);

    const manualToggle = button(manualPath ? '收起路径输入' : '输入本机路径', () => {
      manualPath = !manualPath; localPage();
      if (manualPath) dialog.querySelector(`#${prefix}-path`)?.focus();
      else dialog.querySelector('.smf-footer .smf-link-btn')?.focus();
    }, 'smf-link-btn smf-push');
    manualToggle.setAttribute('aria-expanded', String(manualPath));
    const next = button(text('sm-r5-91', '预览导入'), () => { if (localSource) previewCurrent(); }, 'smf-primary');
    footer.append(manualToggle, cancelButton(), next);
    function selectionChanged() {
      next.disabled = !localSource;
      instruction.textContent = localSource ? localCardTitle() : text('sm-r5-76', '将技能文件或文件夹拖到这里');
      instruction.title = localSource?.path || instruction.textContent;
    }
    sourcePath.addEventListener('input', () => {
      const path = sourcePath.value.trim();
      setLocal(path || null); selectionChanged();
    });
    sourcePath.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && !next.disabled) next.click();
    });
    selectionChanged();
  }

  function setLocal(value, label = '') {
    if (localSource?.uploadId !== value?.uploadId) releaseUpload(localSource);
    localSource = typeof value === 'string' ? { type: 'local', path: value } : value;
    localLabel = label;
  }

  async function pick(type) {
    const current = ++operation;
    // The Harness directory picker may itself be a DOM overlay.
    if (dialog.open) dialog.close();
    let problem = '';
    try {
      const value = await api.pick(type);
      if (!active || current !== operation) { releaseUpload(value); return; }
      if (value) { setLocal(value); manualPath = false; }
    } catch (error) {
      if (!active || current !== operation) return;
      manualPath = true;
      problem = error.message || '无法打开选择器，请输入本机路径。';
    }
    localPage(problem); show();
    if (problem) dialog.querySelector(`#${prefix}-path`)?.focus();
  }

  function toolPath(entry = tool) { return scope === 'user' ? `~/${entry.path}` : entry.path; }

  function toolPage() {
    const personal = scope === 'user';
    const description = personal ? '选择一个工具，查看它的个人技能目录。' : text('sm-r5-389', '以下路径均相对于当前项目根目录。');
    const { body, footer } = layout('tool', text('sm-r5-346', '从其他工具导入'), description);
    if (hasWorkspace) {
      const row = el('div', 'smf-scope-row');
      const title = text('sm-r5-338', '目录范围');
      row.append(el('span', 'smf-label', title));
      const scopes = el('div', 'smf-segments');
      scopes.setAttribute('role', 'radiogroup'); scopes.setAttribute('aria-label', title);
      for (const [value, label, iconName] of [['user', text('sm-r5-333', '个人目录'), 'house'], ['project', text('sm-r5-336', '当前项目'), 'folder']]) {
        const segment = el('label', 'smf-segment');
        const radio = el('input', 'smf-visually-hidden');
        radio.type = 'radio'; radio.name = `${prefix}-scope`; radio.value = value; radio.checked = value === scope;
        radio.addEventListener('change', () => {
          scope = value; toolPage();
          dialog.querySelector(`input[name="${prefix}-scope"]:checked`)?.focus();
        });
        segment.append(radio, glyph(iconName, 15), el('span', '', label)); scopes.append(segment);
      }
      row.append(scopes); body.append(row);
    }
    const list = el('div', 'smf-choice-list');
    list.setAttribute('role', 'radiogroup'); list.setAttribute('aria-label', '工具来源');
    const scanIndicators = [];
    for (const entry of tools) {
      const choice = el('label', 'smf-choice');
      choice.append(iconTile(entry.icon), itemCopy(entry.name, toolPath(entry)));
      const scanned = el('span', 'smf-status-tag', text('sm-r5-320', '已纳入扫描'));
      scanned.hidden = true; choice.append(scanned);
      scanIndicators.push([scanned, toolPath(entry)]);
      const radio = el('input', 'smf-radio');
      radio.type = 'radio'; radio.name = `${prefix}-tool`; radio.value = entry.id; radio.checked = entry.id === tool.id;
      radio.addEventListener('change', () => { tool = entry; });
      choice.append(radio); list.append(choice);
    }
    body.append(list);
    footer.append(cancelButton(), button(text('sm-r5-344', '查看技能'), () => loadCandidates(), 'smf-primary'));
    // A host may include a tool directory in its scan without making it writable.
    void loadLibrary().then(() => {
      if (list.isConnected) for (const [badge, path] of scanIndicators) {
        badge.hidden = !library.directories.some(directory => directoryPath(directory) === path);
      }
    }).catch(() => {});
  }

  function githubPage() {
    const { body, footer } = layout('github', text('sm-r5-476', '从 GitHub 导入'),
      text('sm-r5-477', '粘贴公开仓库或技能子目录链接，也可以从下方选择仓库。'));
    const input = el('input', 'smf-field smf-mono');
    input.id = `${prefix}-url`; input.type = 'text'; input.inputMode = 'url';
    input.spellcheck = false; input.autocomplete = 'off'; input.value = url;
    input.placeholder = text('sm-r5-465', 'https://github.com/anthropics/skills');
    body.append(fieldLabel(text('sm-r5-463', '来源链接'), input.id), inputBox(input, 'link'));
    const group = el('div', 'smf-section-heading smf-repos-heading');
    const link = el('a', 'smf-external', text('sm-r5-468', '浏览 skills.sh 目录'));
    link.href = 'https://skills.sh/'; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.append(glyph('external-link', 13));
    group.append(el('span', 'smf-label', text('sm-r5-467', '常用仓库')), link); body.append(group);
    const list = el('div', 'smf-choice-list');
    const next = button(text('sm-r5-474', '查看技能'), () => loadCandidates(), 'smf-primary');
    function updateUrl() {
      url = input.value;
      const path = repositoryPath(githubUrl(url));
      for (const row of list.children) {
        const current = row.dataset.repository === path;
        row.setAttribute('aria-pressed', String(current));
        row.lastElementChild.replaceChildren(glyph(current ? 'check' : 'arrow-up-left', 17));
      }
      next.disabled = !url.trim();
    }
    for (const repo of repositories) {
      const row = button('', () => { input.value = `https://github.com/${repo.path}`; updateUrl(); }, 'smf-choice');
      row.dataset.repository = repo.path;
      row.append(iconTile('book-marked'), itemCopy(repo.name, repo.path), el('span', 'smf-trailing'));
      list.append(row);
    }
    input.addEventListener('input', updateUrl);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && !next.disabled) next.click();
    });
    body.append(list); footer.append(cancelButton(), next); updateUrl();
  }

  function sourcePage() {
    if (kind === 'tool') toolPage();
    else if (kind === 'github') githubPage();
    else localPage();
  }

  function sourceInfo() {
    if (kind === 'tool') return { name: tool.name, path: listing?.sourcePath || toolPath(), icon: tool.icon,
      tag: scope === 'user' ? text('sm-r5-333', '个人目录') : text('sm-r5-336', '当前项目') };
    const path = repositoryPath(githubUrl(url));
    const repo = repositories.find(entry => entry.path === path);
    return { name: repo?.name || path.split('/').slice(0, 2).join('/') || 'GitHub',
      path, icon: 'git-branch', tag: text('sm-r5-503', '公开仓库') };
  }

  function loadCandidates() {
    source = kind === 'tool' ? { type: 'tool', tool: tool.id, scope } : { type: 'github', url: githubUrl(url) };
    const title = kind === 'tool' ? text('sm-r5-346', '从其他工具导入') : text('sm-r5-476', '从 GitHub 导入');
    listing = null; queue = []; index = 0;
    run({ title, detail: kind === 'tool' ? '正在扫描技能目录…' : '正在读取公开仓库的技能目录…',
      task: () => Promise.all([api.candidates(source), loadLibrary()]), back: sourcePage,
      success: ([result]) => {
        listing = result; selected = new Set(); query = ''; filter = 'all';
        if (listing.items.length === 1 && !alreadyInstalled(listing.items[0])) selected.add(listing.items[0].id);
        candidatesPage();
      },
      failure: error => problemPage({ title, error, name: '读取来源失败', back: sourcePage, retry: loadCandidates }) });
  }

  function alreadyInstalled(item) {
    if (item.kind === 'family') return Boolean(item.installed || installed.some(skill => skill.members && skill.name === item.name) ||
      library?.items?.some(skill => skill.package?.label === item.name || skill.package?.name === item.name));
    return Boolean(item.installed || (library?.items || []).some(skill => skill.name === item.name) ||
      installed.some(skill => skill.name === item.name || skill.members?.some(member => member.name === item.name)));
  }

  function recentKey(item) { return JSON.stringify([source.url, item.path || item.name]); }

  function candidatesPage() {
    const github = kind === 'github';
    const title = github ? text('sm-r5-525', '从 GitHub 导入 · 选择技能') : text('sm-r5-436', '从其他工具导入 · 选择技能');
    const { body, footer } = layout(github ? 'github-skills' : 'tool-skills', title);
    const info = sourceInfo();
    body.append(sourceCard(info.icon, info.name, info.path, el('span', 'smf-status-tag', info.tag)));
    const search = el('input', 'smf-field');
    if (github) {
      const filters = el('div', 'smf-filters');
      search.type = 'search'; search.value = query;
      search.placeholder = text('sm-r5-506', '搜索技能名称或路径');
      search.setAttribute('aria-label', search.placeholder);
      const range = el('select', 'smf-field');
      range.setAttribute('aria-label', '筛选技能');
      for (const [value, label] of [['all', '全部技能'], ['recent', text('sm-r5-509', '最近浏览')], ['selected', '已选择']]) {
        const option = el('option', '', label); option.value = value; option.selected = value === filter; range.append(option);
      }
      search.addEventListener('input', () => { query = search.value; updateList(); });
      range.addEventListener('change', () => { filter = range.value; updateList(); });
      filters.append(inputBox(search, 'search'), inputBox(range, 'list-filter', true)); body.append(filters);
    }
    const head = el('div', 'smf-section-heading smf-list-heading');
    const num = el('span', 'smf-count');
    head.append(el('span', 'smf-label', github ? text('sm-r5-512', '技能目录') : text('sm-r5-423', '目录中的技能')), num);
    const list = el('div', 'smf-choice-list smf-candidates');
    list.setAttribute('role', 'group'); list.setAttribute('aria-label', '选择要导入的技能');
    body.append(head, list);
    if (listing.warnings?.length) {
      const details = el('details', 'smf-list-warnings');
      const notes = el('ul');
      for (const warning of listing.warnings) notes.append(el('li', '', warning));
      details.append(el('summary', '', `${listing.warnings.length} 项读取提示`), notes);
      body.append(details);
    }
    if (destination()) {
      const hint = el('p', 'smf-save-note');
      hint.append(glyph('folder', 15), el('span', '', text('sm-r5-426', '默认保存到')),
        el('span', 'smf-mono', directoryPath(destination())), el('span', '', text('sm-r5-428', '，可在确认时更改。')));
      body.append(hint);
    }
    const count = el('span', 'smf-count smf-push'); count.setAttribute('aria-live', 'polite');
    const next = button(text('sm-r5-433', '预览导入'), () => {
      queue = listing.items.filter(item => selected.has(item.id)); index = 0;
      if (queue.length) previewCurrent();
    }, 'smf-primary');
    footer.append(count, button(text('sm-r5-431', '上一步'), sourcePage), next);

    function updateCount() { count.textContent = `已选 ${selected.size} 项`; next.disabled = !selected.size; }
    function updateList() {
      const needle = query.trim().toLowerCase();
      const visible = listing.items.filter(item => {
        if (filter === 'recent' && !recentlyViewed.has(recentKey(item))) return false;
        if (filter === 'selected' && !selected.has(item.id)) return false;
        return !needle || `${item.name}\n${item.path || ''}\n${item.description || ''}`.toLowerCase().includes(needle);
      });
      num.textContent = github ? `当前显示 ${visible.length} 项` : `${visible.length} 项`;
      list.replaceChildren();
      for (const item of visible) {
        const row = el('label', 'smf-candidate');
        const checkbox = el('input', 'smf-checkbox');
        checkbox.type = 'checkbox'; checkbox.checked = selected.has(item.id);
        checkbox.setAttribute('aria-label', item.name);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.add(item.id); else selected.delete(item.id);
          if (filter === 'selected') { updateList(); (list.querySelector('input') || search).focus(); }
          else updateCount();
        });
        row.append(checkbox, itemCopy(item.name, github ? item.path || item.description : item.description || item.path, github));
        if (item.kind === 'family') row.append(el('span', 'smf-count', `工具包 · ${item.memberCount} 个技能`));
        if (alreadyInstalled(item)) {
          const note = el('span', 'smf-status-tag', text('sm-r5-410', '已在技能库'));
          checkbox.setAttribute('aria-label', `${item.name}，${note.textContent}`);
          row.append(note);
        }
        list.append(row);
      }
      if (!visible.length) {
        let empty = '没有匹配的技能。';
        if (!listing.items.length) empty = '这个来源中没有找到技能。';
        else if (!needle && filter === 'recent') empty = '尚未预览此仓库中的技能。';
        else if (!needle && filter === 'selected') empty = '还没有选择技能。';
        list.append(el('p', 'smf-empty', empty));
      }
      list.scrollTop = 0; updateCount();
    }
    updateList();
  }

  function selectedSource() {
    releasePreview();
    if (kind === 'local') localPage(); else candidatesPage();
  }

  function previewCurrent() {
    const options = kind === 'local' ? localSource : { ...source, id: queue[index].id };
    const name = kind === 'local' ? localCardTitle() : queue[index].name;
    releasePreview();
    run({ title: text('sm-r5-91', '预览导入'), detail: `正在检查 ${name}…`,
      task: async isCurrent => { await loadLibrary(); if (isCurrent()) return api.preview(options); }, back: selectedSource,
      discarded: value => release(value?.token),
      success: value => {
        preview = value;
        if (kind === 'github') {
          const key = recentKey(queue[index]); recentlyViewed.delete(key); recentlyViewed.add(key);
          if (recentlyViewed.size > 100) recentlyViewed.delete(recentlyViewed.values().next().value);
        }
        if (preview.format === 'archive' && !preview.family) archivePage(); else reviewPage();
      },
      failure: error => {
        const title = text('sm-r5-293', '检查技能文件');
        if (kind !== 'local' && ['CANDIDATE_EXPIRED', 'SOURCE_CHANGED'].includes(error.code)) {
          problemPage({ title, error, name: '来源已更新', back: sourcePage, retry: loadCandidates, retryLabel: '重新读取来源' });
        } else if (localSource?.uploadId && error.code === 'PREVIEW_EXPIRED') {
          setLocal(null);
          localPage(error.message || '上传已过期，请重新选择文件。');
        } else problemPage({ title, error, name: '无法预览技能', back: selectedSource, retry: previewCurrent, canSkip: true });
      } });
  }

  function previewCard(reselect = true, archiveCount = false) {
    const item = queue[index];
    let label, path, iconName;
    if (kind === 'local') {
      label = localSource?.uploadId ? localCardTitle() : preview?.sourceLabel || localCardTitle();
      path = preview?.sourcePath || localSource?.path || '';
      const isMarkdown = preview?.format === 'markdown' || /\.md$/i.test(label);
      const isArchive = preview?.format === 'archive' || /\.(skill|zip)$/i.test(label);
      iconName = isMarkdown ? 'file-text' : isArchive ? 'file-archive' : 'folder-open';
      if (!preview?.family && path === label && localSource?.uploadId) path = isMarkdown ? 'Markdown' : isArchive ? 'ZIP 格式' : '技能文件夹';
    } else {
      const info = sourceInfo();
      label = item ? `${info.name} · ${preview?.name || item.name}` : info.name;
      path = preview?.sourcePath || item?.path || info.path;
      iconName = info.icon;
    }
    if (archiveCount) path = `ZIP 格式 · ${(preview.files || []).length} 个文件`;
    if (preview?.family) label = preview.family.name;
    return sourceCard(iconName, label, path, reselect ? button(text('sm-r5-103', '重新选择'), selectedSource, 'smf-ghost smf-small') : null);
  }

  function archivePage() {
    const { body, footer } = layout('archive', text('sm-r5-192', '预览技能包'),
      text('sm-r5-193', '导入时将保留技能说明和配套文件的目录结构。'));
    body.append(previewCard(true, true), el('p', 'smf-label smf-tree-label', text('sm-r5-186', '压缩包内容')),
      fileTree(preview.name, preview.files || []));
    footer.append(cancelButton(), button(text('sm-r5-190', '核对信息'), reviewPage, 'smf-primary'));
  }

  function reviewSubtitle() {
    if (kind === 'tool') return `所选技能将从 ${tool.name} 目录复制到下方位置。`;
    if (kind === 'github') return text('sm-r5-591', '所选技能子目录将从 GitHub 复制到下方位置。');
    if (preview.format === 'markdown') return text('sm-r5-159', '请核对 Markdown 文件中的技能信息，再选择保存位置。');
    if (preview.format === 'archive') return text('sm-r5-226', '解包后，技能说明和配套文件将保存到同一目录。');
    return text('sm-r5-126', '这个文件夹中的技能说明和配套文件将一起导入。');
  }

  function targetPath() {
    const entry = preview.targetRelativePath || preview.family?.id || preview.entry || (preview.format === 'markdown' ? `${preview.name}.md` : `${preview.name}/SKILL.md`);
    return joinDisplayPath(destination(), entry);
  }

  function batchControls(footer) {
    if (queue.length <= 1) return;
    const group = el('div', 'smf-batch smf-push');
    group.append(el('span', 'smf-count', `第 ${index + 1} / ${queue.length} 项`),
      button('跳过此项', () => advance(true), 'smf-link-btn'));
    footer.append(group);
  }

  function enableSwitch() {
    const state = el('label', 'smf-enable');
    const toggle = el('input', 'smf-switch');
    toggle.type = 'checkbox'; toggle.setAttribute('role', 'switch'); toggle.checked = enabled;
    toggle.setAttribute('aria-checked', String(enabled));
    toggle.addEventListener('change', () => { enabled = toggle.checked; toggle.setAttribute('aria-checked', String(enabled)); });
    state.append(el('span', 'smf-label', text('sm-r5-117', '导入后启用')), toggle);
    return state;
  }

  function reviewPage() {
    const family = preview.family;
    const { body, footer } = layout('review', family ? '确认导入工具包' : text('sm-r5-125', '确认导入'),
      family ? '包内所有技能和共享文件将一起保存。' : reviewSubtitle());
    body.append(previewCard());
    if (family) body.append(familyContents(family, preview.files));
    else {
      const facts = el('dl', 'smf-facts');
      facts.append(el('dt', '', text('sm-r5-106', '技能名称')), el('dd', 'smf-fact-name', preview.name),
        el('dt', '', text('sm-r5-108', '描述')), el('dd', '', preview.description || '—'));
      body.append(facts);
    }
    const save = el('div', 'smf-save-row');
    const target = el('div', 'smf-target');
    const path = el('p', 'smf-mono smf-output-path'); path.setAttribute('aria-live', 'polite');
    const directory = directorySelect(() => { path.textContent = targetPath(); });
    path.textContent = targetPath();
    target.append(directory, destination() ? path : noDirectory());
    save.append(fieldLabel(text('sm-r5-111', '保存到'), `${prefix}-directory`), target);
    body.append(save);
    if (family) {
      const note = family.enabled === false ? '来源工具包已停用。' : '新导入的技能沿用包内的调用设置。';
      body.append(el('p', 'smf-hint', `${note}更新时保留已有工具包的开关和成员的禁用设置。`));
    } else body.append(enableSwitch());
    batchControls(footer);
    const next = button(family ? '导入工具包' : text('sm-r5-123', '确认导入'), () => commit(false), 'smf-primary');
    next.disabled = !destination(); footer.append(cancelButton(), next);
  }

  function commit(replace) {
    if (writing || !preview || !destination()) return;
    const family = preview.family;
    const args = { token: preview.token, directoryId };
    // Omitting a package-level override also preserves a previously disabled installation on replacement.
    if (!family) args.enabled = enabled;
    if (replace) args.conflict = 'replace';
    const title = family ? '导入工具包' : text('skv-424', '导入技能');
    const name = family?.name || preview.name;
    run({ title, detail: `正在导入 ${name}…`, task: () => api.commit(args),
      failedAfterClose: () => release(args.token), discarded: () => release(args.token),
      success: result => {
        installed.push(family ? familyReceipt(result) : { name, enabled: result?.enabled ?? enabled });
        pendingRegistration = '';
        if (result?.warning) warnings.push(result.warning);
        releasePreview();
        advance(false);
      },
      failure: error => {
        if (error.code === 'CONFLICT') { conflictPage(error); return; }
        if (error.code === 'REGISTRATION_FAILED') {
          pendingRegistration = family
            ? `工具包「${name}」已保存到 ${error.details?.path || targetPath()}，${error.details?.memberCount ?? family.members.length} 个技能尚未完成登记`
            : `${name} 的文件已保存，技能尚未登记`;
          problemPage({ title, error, name: '文件已保存，技能尚未登记',
            back: close, backLabel: '关闭', retry: () => commit(replace), retryLabel: '重试登记' });
          return;
        }
        if (['CONNECTION_FAILED', 'BUSY', 'IMPORT_BUSY', 'IMPORT_IN_PROGRESS'].includes(error.code)) {
          problemPage({ title, error, name: '尚未确认导入结果',
            back: close, backLabel: '关闭', retry: () => commit(replace), retryLabel: '重试本次导入' });
          return;
        }
        if (error.code === 'INVALID_TARGET') {
          libraryPromise = undefined;
          problemPage({ title, error, name: '存放目录已变化',
            back: selectedSource, retry: previewCurrent, retryLabel: '重选保存位置', canSkip: true });
          return;
        }
        const expired = error.code === 'PREVIEW_EXPIRED';
        problemPage({ title, error,
          name: expired ? '预览已过期' : error.code === 'TARGET_OCCUPIED' ? '目标位置已有其他文件' : '导入失败',
          back: expired ? selectedSource : reviewPage, backLabel: expired ? '重新选择' : '返回确认',
          retry: previewCurrent, retryLabel: '重新预览', canSkip: true });
      } });
  }

  function advance(skip) {
    if (skip) { skipped++; releasePreview(); }
    if (queue[index]) selected.delete(queue[index].id);
    if (index + 1 < queue.length) { index++; previewCurrent(); }
    else finish();
  }

  function alertBox(title, message) {
    const alert = el('div', 'smf-alert'); alert.setAttribute('role', 'alert');
    const copy = el('div');
    copy.append(el('strong', '', title));
    if (message) copy.append(el('p', '', message));
    alert.append(glyph('circle-alert', 18), copy);
    return alert;
  }

  function conflictPage(error) {
    const family = preview.family;
    const { body, footer } = layout('conflict', family ? '替换工具包' : text('skv-503', '导入技能'));
    const existing = error.details?.existingPath || error.existingPath;
    const target = error.details?.targetPath || error.targetPath || targetPath();
    const warning = alertBox(family ? '已存在同名工具包' : text('skv-492', '已存在同名技能'), existing ? '' : error.message);
    if (existing) warning.lastElementChild.append(el('p', 'smf-conflict-path smf-mono', existing));
    if (target !== existing) warning.lastElementChild.append(el('p', 'smf-conflict-path smf-mono', `导入到 ${target}`));
    warning.lastElementChild.append(el('p', '', family
      ? `将用包内 ${family.members.length} 个技能及其配套文件替换整个目录，原有禁用设置会保留。`
      : text('skv-494', '替换会覆盖该目录中的现有文件。')));
    body.append(previewCard(false), warning);
    batchControls(footer);
    footer.append(cancelButton(), button('改选目录', reviewPage), button(text('skv-501', '确认替换'), () => commit(true), 'smf-primary'));
  }

  function problemPage({ title, name, error, back, backLabel, retry, retryLabel, canSkip = false }) {
    const { body, footer } = layout('error', title);
    body.append(previewCard(false));
    body.append(alertBox(name, error?.message || String(error || '操作失败，请重试。')));
    if (canSkip) batchControls(footer);
    footer.append(button(backLabel || text('sm-r5-289', '重新选择'), back),
      button(retryLabel || text('sm-r5-291', '重新检查'), retry, 'smf-primary'));
  }

  sourcePage();
  show();
  return { close, cleanup: () => remove(false) };
}

function removalModal(container, view, title, onClose) {
  const dialog = el('dialog', 'sm-flow sm-design smf-removal');
  dialog.dataset.view = view;
  const heading = el('h2', '', title);
  heading.id = `skill-flow-${++dialogSequence}-title`;
  heading.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', heading.id);
  const head = el('header', 'smf-head');
  const body = el('div', 'smf-body');
  const footer = el('footer', 'smf-footer');
  head.append(heading);
  dialog.append(head, body, footer);
  let busy = false;
  let active = true;
  function close(restoreFocus = true) {
    if (!active) return;
    active = false;
    dialog.close();
    dialog.remove();
    onClose(restoreFocus);
  }
  const dismiss = () => { if (!busy) close(); };
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  const status = (message, pending = false) => {
    const node = el('div', 'smf-subtitle');
    node.setAttribute('role', 'status');
    node.append(el('span', '', message));
    if (pending) {
      const progress = el('progress', 'smf-progress');
      progress.setAttribute('aria-label', message);
      node.append(progress);
    }
    return node;
  };
  const alert = error => {
    const node = el('p', 'smf-inline-error', error?.message || '请求未完成，请重试。');
    node.setAttribute('role', 'alert');
    return node;
  };
  const closeButton = label => button(label, dismiss);
  const focusHeading = () => heading.focus({ preventScroll: true });
  function working(value) {
    busy = value;
    for (const control of dialog.querySelectorAll('button')) control.disabled = value;
    if (value) focusHeading();
  }
  container.append(dialog);
  dialog.showModal();
  focusHeading();
  return { dialog, body, footer, close, closeButton, working, status, alert, focusHeading, active: () => active };
}

export function openRemovalDialog(container, { kind, id, prepare, commit, onRemoved, onClose }) {
  const title = kind === 'package' ? '删除技能包' : '删除技能';
  const modal = removalModal(container, 'remove-skill', `${title}？`, onClose);
  modal.dialog.dataset.kind = kind;
  const { dialog, body, footer, close, closeButton, working, status, alert, focusHeading, active } = modal;

  function showProblem(error, committedAttempt) {
    body.append(alert(error));
    const uncertain = ['CONNECTION_FAILED', 'RECOVERY_REQUIRED', 'SNAPSHOT_FAILED'].includes(error?.code);
    if (committedAttempt && uncertain) {
      body.append(el('p', 'smf-subtitle', '请刷新技能列表，并在“已删除”中查看恢复记录。'));
    }
    const dismiss = closeButton('关闭');
    footer.replaceChildren(dismiss);
    if (!committedAttempt || ['REMOVAL_EXPIRED', 'TARGET_CHANGED'].includes(error?.code)) {
      footer.append(button('重新核对', load));
    }
    dismiss.focus({ preventScroll: true });
  }

  async function load() {
    const cancel = closeButton('取消');
    dialog.removeAttribute('aria-describedby');
    body.replaceChildren(status('正在核对文件位置…', true));
    footer.replaceChildren(cancel);
    cancel.focus({ preventScroll: true });
    try {
      const plan = await prepare();
      if (!active()) return;
      if (!plan?.token || plan.kind !== kind || plan.id !== id || !plan.name || !plan.path || !['file', 'directory'].includes(plan.scope) ||
          (kind === 'package' && (plan.scope !== 'directory' || !Number.isSafeInteger(plan.memberCount)))) {
        throw new Error('无法确认要删除的文件范围。');
      }
      const facts = el('dl', 'smf-removal-facts');
      facts.id = `${dialog.getAttribute('aria-labelledby')}-facts`;
      facts.append(el('dt', '', '名称'), el('dd', '', plan.name),
        el('dt', '', '原位置'), el('dd', 'smf-mono', plan.path));
      const scope = kind === 'package'
        ? `整个技能包目录及其内容，包括 ${plan.memberCount} 个技能和配套文件。`
        : plan.scope === 'directory' ? '整个技能目录，包括技能说明和目录里的配套文件。' : '此技能文件。';
      facts.append(el('dt', '', '删除范围'), el('dd', '', scope));
      body.replaceChildren(facts);
      dialog.setAttribute('aria-describedby', facts.id);
      if (plan.members?.length) {
        const members = el('details', 'smf-removal-members');
        const list = el('ul');
        for (const member of plan.members) list.append(el('li', '', member.name));
        members.append(el('summary', '', '查看包内技能'), list);
        body.append(members);
      }
      body.append(el('p', 'smf-subtitle', '删除后可在“已删除”中恢复到原位置。'));
      footer.append(button(title, async () => {
        working(true);
        const pending = status('正在删除…', true);
        body.append(pending);
        let receipt;
        try {
          receipt = await commit(plan.token);
        } catch (error) {
          if (!active()) return;
          pending.remove();
          working(false);
          showProblem(error, true);
          return;
        }
        if (!active()) return;
        close(false);
        onRemoved(receipt);
      }, 'smf-destructive'));
      if (cancel === cancel.ownerDocument.activeElement) focusHeading();
    } catch (error) {
      if (!active()) return;
      body.replaceChildren();
      showProblem(error, false);
    }
  }

  void load();
  return { cleanup: () => close(false) };
}

export function openRecoveryDialog(container, { list, restore, onRestored, onClose }) {
  const modal = removalModal(container, 'removed-skills', '已删除', onClose);
  const { body, footer, close, closeButton, working, status, alert, active } = modal;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let loading = false;
  const refresh = button('刷新', () => load(), 'smf-push');
  const done = closeButton('关闭');
  const entries = el('ul', 'smf-recovery-list');
  entries.setAttribute('aria-label', '已删除的技能和技能包');
  const feedback = el('div');
  body.append(feedback, entries);
  footer.append(refresh, done);

  async function recover(receipt, control) {
    working(true);
    feedback.replaceChildren(status(`正在恢复 ${receipt.name}…`, true));
    try {
      const restored = await restore(receipt.id);
      if (!active()) return;
      control.closest('li').remove();
      const result = `已恢复 ${restored.name}`;
      feedback.replaceChildren(status(result));
      onRestored(receipt.id);
      if (!entries.childElementCount) feedback.append(el('p', 'smf-empty', '没有可恢复的技能或技能包。'));
    } catch (error) {
      if (!active()) return;
      feedback.replaceChildren(alert(error));
      await load({ preserveFeedback: true });
    } finally {
      if (active()) {
        working(false);
        refresh.focus({ preventScroll: true });
      }
    }
  }

  async function load({ preserveFeedback = false } = {}) {
    if (loading) return;
    loading = true;
    refresh.setAttribute('aria-disabled', 'true');
    const progress = status('正在读取已删除的技能…', true);
    if (preserveFeedback) feedback.append(progress);
    else feedback.replaceChildren(progress);
    entries.replaceChildren();
    try {
      const receipts = await list();
      if (!active()) return;
      progress.remove();
      if (!receipts.length) feedback.append(el('p', 'smf-empty', '没有可恢复的技能或技能包。'));
      for (const receipt of receipts) {
        const item = el('li', 'smf-recovery-item');
        const copy = el('div');
        const removedAt = Number.isFinite(receipt.removedAt) ? date.format(receipt.removedAt) : '';
        const kind = receipt.kind === 'package' ? `技能包 · ${receipt.memberCount} 个技能` : '技能';
        copy.append(el('strong', '', receipt.name), el('div', 'smf-subtitle', [kind, removedAt].filter(Boolean).join(' · ')),
          el('code', 'smf-mono', receipt.path));
        item.append(copy);
        if (receipt.canRestore) {
          const control = button('恢复', () => recover(receipt, control), 'smf-small');
          control.setAttribute('aria-label', `恢复 ${receipt.name}`);
          item.append(control);
        } else {
          copy.append(el('p', 'smf-subtitle', receipt.restoreReason || '当前无法恢复。'));
        }
        entries.append(item);
      }
    } catch (error) {
      if (active()) {
        progress.remove();
        feedback.append(alert(error));
      }
    } finally {
      loading = false;
      if (active()) refresh.removeAttribute('aria-disabled');
    }
  }

  done.focus({ preventScroll: true });
  void load();
  return { cleanup: () => close(false) };
}
