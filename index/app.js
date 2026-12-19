(() => {
  const STORAGE_KEY_V2 = 'cloudforge_hub_state_v2';
  const STORAGE_KEY_V1 = 'cloudforge_hub_state_v1';

  const DEFAULT_CLOUDPHONE_FILES = {
    'README.md': `# CloudForge Hub (cloud-phone-forge)

เว็บสตูดิโอสไตล์ GitHub สำหรับสร้างและจัดการโครง **Cloud Phone** ทั้งไฟล์ \`.yml\`, \`docker-compose.yml\`, โฟลเดอร์, สคริปต์, **AI สร้างโปรเจกต์** และ **Execution Timeline**
`,
    '.github/workflows/cloud-phone.yml': `name: Cloud Phone Workflow (ReDroid)

on:
  workflow_dispatch:
    inputs:
      duration_minutes:
        description: "Time limit in minutes (GitHub Actions max: 360)"
        default: "360"

jobs:
  cloud-phone:
    runs-on: ubuntu-latest
    timeout-minutes: 360
    env:
      ANDROID_IMAGE: "redroid/redroid:13.0.0-latest"
      CPU_ARCH: "x86_64"
      CPU_CORES: "4"
      MEMORY_GB: "8"
      GPU_RENDERER: "guest"
      RESOLUTION: "1080x1920@60"

    steps:
      - name: Initialize Runner & Check Resources
        run: |
          echo "Target: \${CPU_ARCH} | \${CPU_CORES} Cores | \${MEMORY_GB}GB RAM"
          nproc && free -h

      - name: Setup Kernel Modules (binder/ashmem)
        run: |
          sudo modprobe binder_linux devices="binder,hwbinder,vndbinder" || true
          ls -la /dev/binder* || true

      - name: Start Android Container
        run: |
          docker run -d --name cloud-android --privileged \\
            --cpus="\${CPU_CORES}" --memory="\${MEMORY_GB}g" \\
            -p 5555:5555 \\
            "\${ANDROID_IMAGE}" \\
            androidboot.redroid_gpu_mode=\${GPU_RENDERER} \\
            androidboot.redroid_width=1080 \\
            androidboot.redroid_height=1920 \\
            androidboot.redroid_fps=60

      - name: Start Web Stream & Tunnel
        run: |
          echo "Launching ws-scrcpy web viewer and Cloudflare Tunnel..."

      - name: Keep Session Alive (Time Limit)
        run: |
          echo "Session active up to 360 minutes (6.0h)."
          sleep 300
`,
    'docker/docker-compose.yml': `services:
  redroid:
    image: redroid/redroid:13.0.0-latest
    container_name: cloudforge-android
    privileged: true
    restart: unless-stopped
    cpus: 4
    mem_limit: 8g
    ports:
      - "5555:5555"
    volumes:
      - ./android-data:/data
    command:
      - androidboot.redroid_width=1080
      - androidboot.redroid_height=1920
      - androidboot.redroid_fps=60
      - androidboot.redroid_gpu_mode=host
`,
    'scripts/start-stream.sh': `#!/usr/bin/env bash
set -euo pipefail
echo "[CloudForge] Connecting ADB to localhost:5555..."
adb connect localhost:5555 || true
`
  };

  function defaultState() {
    return {
      activeRepo: 'cloud-phone-forge',
      repos: {
        'cloud-phone-forge': {
          files: { ...DEFAULT_CLOUDPHONE_FILES },
          folders: ['.github', '.github/workflows', 'docker', 'scripts'],
          activeFile: '.github/workflows/cloud-phone.yml',
          updatedAt: Date.now()
        }
      },
      ai: { provider: 'local', apiKey: '', model: 'gemini-2.0-flash' },
      chat: []
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_V2);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.repos && Object.keys(parsed.repos).length > 0) return parsed;
      }
      const oldRaw = localStorage.getItem(STORAGE_KEY_V1);
      if (oldRaw) {
        const old = JSON.parse(oldRaw);
        if (old && old.files) {
          const name = old.repoName || 'cloud-phone-forge';
          return {
            activeRepo: name,
            repos: {
              [name]: {
                files: old.files,
                folders: old.folders || [],
                activeFile: old.activeFile || Object.keys(old.files)[0] || '',
                updatedAt: Date.now()
              }
            },
            ai: old.ai || { provider: 'local', apiKey: '', model: 'gemini-2.0-flash' },
            chat: old.chat || []
          };
        }
      }
    } catch (_) {}
    return defaultState();
  }

  let state = loadState();
  let dirty = false;
  let collapsedFolders = new Set();
  let modalMode = 'file';
  let simTimers = [];

  const $ = (id) => document.getElementById(id);
  const currentRepo = () => {
    if (!state.repos[state.activeRepo]) {
      const first = Object.keys(state.repos)[0];
      if (first) state.activeRepo = first;
      else {
        state = defaultState();
      }
    }
    return state.repos[state.activeRepo];
  };

  function saveState() {
    currentRepo().updatedAt = Date.now();
    localStorage.setItem(STORAGE_KEY_V2, JSON.stringify(state));
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function normalizePath(p) {
    return p.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  }

  function sanitizeRepoName(name) {
    return name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || `repo-${Date.now().toString().slice(-4)}`;
  }

  function ensureParentFolders(repo, filePath) {
    const parts = filePath.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      if (!repo.folders.includes(acc)) repo.folders.push(acc);
    }
  }

  function getLang(path) {
    if (!path) return 'Plain Text';
    const ext = path.split('.').pop().toLowerCase();
    const map = {
      yml: 'YAML', yaml: 'YAML', json: 'JSON', js: 'JavaScript', ts: 'TypeScript',
      html: 'HTML', css: 'CSS', sh: 'Shell', md: 'Markdown', py: 'Python',
      txt: 'Plain Text', xml: 'XML', env: 'Env', dockerfile: 'Dockerfile'
    };
    return map[ext] || ext.toUpperCase();
  }

  function getFileIcon(path) {
    const ext = (path.split('.').pop() || '').toLowerCase();
    if (ext === 'yml' || ext === 'yaml') return '⚙';
    if (ext === 'md') return '📘';
    if (ext === 'sh') return '💲';
    if (ext === 'json') return '🧩';
    if (ext === 'js' || ext === 'ts') return '📜';
    if (ext === 'html') return '🌐';
    if (ext === 'py') return '🐍';
    return '📄';
  }

  // ===== DRAWER (3-LINE MENU) =====
  function openDrawer() {
    renderDrawerRepos();
    $('drawerBackdrop').hidden = false;
    $('sideDrawer').classList.add('open');
    $('sideDrawer').setAttribute('aria-hidden', 'false');
  }
  function closeDrawer() {
    $('sideDrawer').classList.remove('open');
    $('sideDrawer').setAttribute('aria-hidden', 'true');
    $('drawerBackdrop').hidden = true;
  }

  $('btnOpenDrawer').addEventListener('click', openDrawer);
  $('btnCloseDrawer').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.nav);
      closeDrawer();
    });
  });

  $('btnDrawerNewFile').addEventListener('click', () => { closeDrawer(); openModal('file'); });
  $('btnDrawerNewFolder').addEventListener('click', () => { closeDrawer(); openModal('folder'); });
  $('btnDrawerNewRepo').addEventListener('click', () => { closeDrawer(); openModal('repo'); });
  $('btnDrawerExportZip').addEventListener('click', () => { closeDrawer(); exportCurrentRepoZip(); });
  $('btnQuickCreateFile').addEventListener('click', () => openModal('file'));
  $('btnOpenAiQuick').addEventListener('click', () => switchTab('ai'));
  $('btnReposGoAi').addEventListener('click', () => switchTab('ai'));
  $('btnCreateRepoMain').addEventListener('click', () => openModal('repo'));

  function renderDrawerRepos() {
    const names = Object.keys(state.repos).sort();
    $('drawerRepoList').innerHTML = names.map((name) => {
      const count = Object.keys(state.repos[name].files || {}).length;
      return `<button class="drawer-item ${name === state.activeRepo ? 'active' : ''}" data-switch-repo="${escapeHtml(name)}">
        <span>🗂</span><span style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(name)}</span>
        <span class="drawer-repo-count">${count}</span>
      </button>`;
    }).join('');
    $('drawerRepoList').querySelectorAll('[data-switch-repo]').forEach((el) => {
      el.addEventListener('click', () => {
        switchRepo(el.dataset.switchRepo);
        switchTab('code');
        closeDrawer();
      });
    });
  }

  // ===== TABS =====
  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
    if (tabName === 'repos') renderRepoGrid();
    if (tabName === 'pages') syncPagesUi();
  }
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // ===== REPOSITORIES =====
  function switchRepo(name) {
    if (!state.repos[name]) return;
    state.activeRepo = name;
    collapsedFolders.clear();
    syncSettingsUi();
    const repo = currentRepo();
    const first = repo.activeFile && repo.files[repo.activeFile] !== undefined
      ? repo.activeFile
      : Object.keys(repo.files).sort()[0] || '';
    if (first) openFile(first);
    else {
      $('currentFilePath').textContent = 'ยังไม่มีไฟล์ — กด + File เพื่อเริ่มสร้าง';
      $('codeEditor').value = '';
      $('btnRunYml').hidden = true;
      updateLineNumbers();
      renderTree();
    }
    renderRepoGrid();
    renderDrawerRepos();
    saveState();
  }

  function renderRepoGrid() {
    const names = Object.keys(state.repos).sort();
    $('repoCountBadge').textContent = names.length;
    $('repoGrid').innerHTML = names.map((name) => {
      const r = state.repos[name];
      const fileCount = Object.keys(r.files || {}).length;
      const isActive = name === state.activeRepo;
      return `<div class="repo-card ${isActive ? 'active' : ''}">
        <div class="repo-card-title">
          <span>🗂 ${escapeHtml(name)}</span>
          <span class="badge-vis ${(r.pages && r.pages.visibility === 'public') ? 'public' : 'private'}">${(r.pages && r.pages.visibility === 'public') ? 'Public' : 'Private'}</span>${isActive ? '<span class="lang-badge">Active</span>' : ''}
        </div>
        <div class="repo-card-meta">${fileCount} ไฟล์ • ${r.folders.length} โฟลเดอร์</div>
        <div class="repo-card-actions">
          <button class="btn btn-sm btn-primary" data-open-repo="${escapeHtml(name)}">เปิดดูโค้ด</button>
          <button class="btn btn-sm" data-zip-repo="${escapeHtml(name)}">⬇ .zip</button>
          ${names.length > 1 ? `<button class="btn btn-sm btn-danger" data-del-repo="${escapeHtml(name)}">ลบ</button>` : ''}
        </div>
      </div>`;
    }).join('');

    $('repoGrid').querySelectorAll('[data-open-repo]').forEach((b) => {
      b.addEventListener('click', () => {
        switchRepo(b.dataset.openRepo);
        switchTab('code');
      });
    });
    $('repoGrid').querySelectorAll('[data-zip-repo]').forEach((b) => {
      b.addEventListener('click', () => exportRepoZip(b.dataset.zipRepo));
    });
    $('repoGrid').querySelectorAll('[data-del-repo]').forEach((b) => {
      b.addEventListener('click', () => {
        const name = b.dataset.delRepo;
        if (!confirm(`ลบ Repository "${name}" และไฟล์ทั้งหมดข้างในหรือไม่?`)) return;
        delete state.repos[name];
        if (state.activeRepo === name) state.activeRepo = Object.keys(state.repos)[0];
        saveState();
        switchRepo(state.activeRepo);
        toast(`ลบ Repo ${name} แล้ว`);
      });
    });
  }

  // ===== FILE TREE & EDITOR =====
  function renderTree() {
    const repo = currentRepo();
    const q = $('fileSearch').value.trim().toLowerCase();
    const tree = $('fileTree');
    const paths = Object.keys(repo.files).sort();
    $('fileCountBadge').textContent = paths.length;
    $('repoCountBadge').textContent = Object.keys(state.repos).length;

    const folderSet = new Set(repo.folders);
    paths.forEach((p) => {
      const parts = p.split('/');
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        folderSet.add(acc);
      }
    });

    const filtered = paths.filter((p) => !q || p.toLowerCase().includes(q));
    if (filtered.length === 0 && !q) {
      tree.innerHTML = `<div class="muted" style="padding:10px;">ยังไม่มีไฟล์ กด + ไฟล์ หรืออัปโหลดได้เลย</div>`;
      return;
    }

    const groups = { '': [] };
    filtered.forEach((p) => {
      const idx = p.lastIndexOf('/');
      const dir = idx === -1 ? '' : p.slice(0, idx);
      if (!groups[dir]) groups[dir] = [];
      groups[dir].push(p);
    });
    if (!q) folderSet.forEach((f) => { if (!groups[f]) groups[f] = []; });

    const dirs = Object.keys(groups).sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    let html = '';
    dirs.forEach((dir) => {
      if (dir !== '') {
        const isCollapsed = collapsedFolders.has(dir);
        html += `<div class="tree-folder" data-folder="${escapeHtml(dir)}">${isCollapsed ? '▸' : '▾'} 📁 ${escapeHtml(dir)}</div>`;
        if (isCollapsed) return;
      }
      groups[dir].forEach((filePath) => {
        const name = dir === '' ? filePath : filePath.slice(dir.length + 1);
        const isActive = filePath === repo.activeFile;
        html += `<div class="tree-item ${dir === '' ? 'root-file' : ''} ${isActive ? 'active' : ''}" data-file="${escapeHtml(filePath)}" title="${escapeHtml(filePath)}">${getFileIcon(filePath)} <span>${escapeHtml(name)}</span></div>`;
      });
    });

    tree.innerHTML = html;
    tree.querySelectorAll('.tree-folder').forEach((el) => {
      el.addEventListener('click', () => {
        const f = el.dataset.folder;
        if (collapsedFolders.has(f)) collapsedFolders.delete(f);
        else collapsedFolders.add(f);
        renderTree();
      });
    });
    tree.querySelectorAll('.tree-item').forEach((el) => {
      el.addEventListener('click', () => openFile(el.dataset.file));
    });
  }

  function updateLineNumbers() {
    const text = $('codeEditor').value;
    const count = text.split('\n').length;
    let nums = '';
    for (let i = 1; i <= count; i++) nums += i + (i < count ? '\n' : '');
    $('lineNumbers').textContent = nums || '1';
    const bytes = new Blob([text]).size;
    $('fileMeta').textContent = `${count} บรรทัด • ${bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB'}`;
  }

  function openFile(path) {
    const repo = currentRepo();
    if (!Object.prototype.hasOwnProperty.call(repo.files, path)) return;
    repo.activeFile = path;
    dirty = false;
    $('currentFilePath').textContent = path;
    $('currentFileIcon').textContent = getFileIcon(path);
    $('currentFileDirty').hidden = true;
    $('codeEditor').value = repo.files[path];
    $('editorLangBadge').textContent = getLang(path);
    $('btnRunYml').hidden = !/\.(yml|yaml)$/i.test(path);
    updateLineNumbers();
    renderTree();
    saveState();
  }

  function saveCurrentFile() {
    const repo = currentRepo();
    if (!repo.activeFile) { openModal('file'); return; }
    repo.files[repo.activeFile] = $('codeEditor').value;
    dirty = false;
    $('currentFileDirty').hidden = true;
    saveState();
    renderTree();
    toast(`บันทึก ${repo.activeFile} แล้ว`);
  }

  $('codeEditor').addEventListener('input', () => {
    dirty = true;
    $('currentFileDirty').hidden = false;
    updateLineNumbers();
  });
  $('codeEditor').addEventListener('scroll', () => { $('lineNumbers').scrollTop = $('codeEditor').scrollTop; });
  $('codeEditor').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentFile();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const ta = e.target;
      const start = ta.selectionStart, end = ta.selectionEnd;
      ta.value = ta.value.substring(0, start) + '  ' + ta.value.substring(end);
      ta.selectionStart = ta.selectionEnd = start + 2;
      dirty = true;
      $('currentFileDirty').hidden = false;
      updateLineNumbers();
    }
  });

  $('fileSearch').addEventListener('input', renderTree);
  $('btnSaveFile').addEventListener('click', saveCurrentFile);
  $('btnDownloadFile').addEventListener('click', () => {
    const repo = currentRepo();
    if (!repo.activeFile) return;
    const blob = new Blob([$('codeEditor').value], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = repo.activeFile.split('/').pop();
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('btnDeleteFile').addEventListener('click', () => {
    const repo = currentRepo();
    if (!repo.activeFile) return;
    if (!confirm(`ลบไฟล์ "${repo.activeFile}" หรือไม่?`)) return;
    delete repo.files[repo.activeFile];
    const remaining = Object.keys(repo.files).sort();
    repo.activeFile = remaining[0] || '';
    if (repo.activeFile) openFile(repo.activeFile);
    else {
      $('currentFilePath').textContent = 'ยังไม่ได้เลือกไฟล์';
      $('codeEditor').value = '';
      $('btnRunYml').hidden = true;
      updateLineNumbers();
      renderTree();
      saveState();
    }
    toast('ลบไฟล์แล้ว');
  });
  $('btnRunYml').addEventListener('click', () => {
    const repo = currentRepo();
    if (repo.activeFile) $('wfFileName').value = repo.activeFile;
    switchTab('actions');
    toast('โหลดไฟล์เข้า Cloud Phone & Timeline แล้ว');
  });

  function handleUploadedFiles(fileList, useRelativePath) {
    if (!fileList || !fileList.length) return;
    const repo = currentRepo();
    let count = 0, lastPath = '';
    const readers = Array.from(fileList).map((file) => new Promise((resolve) => {
      const rawPath = useRelativePath && file.webkitRelativePath ? file.webkitRelativePath : file.name;
      const clean = normalizePath(rawPath);
      const reader = new FileReader();
      reader.onload = () => {
        ensureParentFolders(repo, clean);
        repo.files[clean] = typeof reader.result === 'string' ? reader.result : '';
        lastPath = clean;
        count++;
        resolve();
      };
      reader.onerror = () => resolve();
      reader.readAsText(file);
    }));
    Promise.all(readers).then(() => {
      saveState();
      if (lastPath) openFile(lastPath);
      else renderTree();
      toast(`อัปโหลดสำเร็จ ${count} ไฟล์`);
    });
  }

  $('inputUploadFile').addEventListener('change', (e) => { handleUploadedFiles(e.target.files, false); e.target.value = ''; });
  $('inputUploadFolder').addEventListener('change', (e) => { handleUploadedFiles(e.target.files, true); e.target.value = ''; });

  // ===== MODAL: FILE / FOLDER / REPO =====
  function openModal(mode) {
    modalMode = mode;
    if (mode === 'file') {
      $('modalTitle').textContent = 'สร้างไฟล์ใหม่ (Create File)';
      $('modalHint').innerHTML = 'พิมพ์ชื่อไฟล์พร้อมโฟลเดอร์ได้ตามใจชอบ เช่น <code>app.py</code> หรือ <code>.github/workflows/my.yml</code> แล้วกด Enter';
      $('modalInput').placeholder = '.github/workflows/my-phone.yml';
    } else if (mode === 'folder') {
      $('modalTitle').textContent = 'สร้างโฟลเดอร์ใหม่ (Create Folder)';
      $('modalHint').innerHTML = 'พิมพ์ชื่อโฟลเดอร์ เช่น <code>configs/android</code> แล้วกด Enter';
      $('modalInput').placeholder = 'configs/android';
    } else {
      $('modalTitle').textContent = 'สร้าง Repository ใหม่';
      $('modalHint').innerHTML = 'ตั้งชื่อ Repository เช่น <code>my-cloud-project</code> แล้วกด Enter';
      $('modalInput').placeholder = 'my-cloud-project';
    }
    $('modalInput').value = '';
    $('createModal').hidden = false;
    setTimeout(() => $('modalInput').focus(), 20);
  }
  function closeModal() { $('createModal').hidden = true; }

  function confirmModal() {
    const raw = $('modalInput').value.trim();
    if (!raw) return;
    if (modalMode === 'repo') {
      const name = sanitizeRepoName(raw);
      if (state.repos[name]) {
        toast(`มี Repository ชื่อ ${name} อยู่แล้ว`);
        return;
      }
      state.repos[name] = {
        files: {
          'README.md': `# ${name}\n\nสร้างด้วย CloudForge Hub\n`
        },
        folders: [],
        activeFile: 'README.md',
        updatedAt: Date.now()
      };
      saveState();
      switchRepo(name);
      switchTab('code');
      toast(`สร้าง Repository "${name}" แล้ว`);
    } else if (modalMode === 'file') {
      const val = normalizePath(raw);
      const repo = currentRepo();
      ensureParentFolders(repo, val);
      if (!Object.prototype.hasOwnProperty.call(repo.files, val)) {
        repo.files[val] = val.endsWith('.yml') || val.endsWith('.yaml')
          ? `name: Custom Workflow\n\non:\n  workflow_dispatch:\n\njobs:\n  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 360\n    steps:\n      - name: Run\n        run: echo "Running ${val}"\n`
          : '';
      }
      saveState();
      openFile(val);
      switchTab('code');
      toast(`สร้างไฟล์ ${val} แล้ว — พิมพ์โค้ดได้เลย`);
    } else {
      const val = normalizePath(raw);
      const repo = currentRepo();
      if (!repo.folders.includes(val)) repo.folders.push(val);
      saveState();
      renderTree();
      toast(`สร้างโฟลเดอร์ ${val} แล้ว`);
    }
    closeModal();
  }

  $('btnNewFile').addEventListener('click', () => openModal('file'));
  $('btnNewFolder').addEventListener('click', () => openModal('folder'));
  $('modalCancel').addEventListener('click', closeModal);
  $('modalConfirm').addEventListener('click', confirmModal);
  $('modalInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmModal();
    if (e.key === 'Escape') closeModal();
  });

  // ===== PURE JS OFFLINE ZIP EXPORTER =====
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function buildZip(fileMap) {
    const enc = new TextEncoder();
    const localParts = [], centralParts = [];
    let offset = 0;
    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
    const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    const entries = Object.entries(fileMap);
    for (const [name, content] of entries) {
      const nameBytes = enc.encode(name);
      const dataBytes = enc.encode(content);
      const crc = crc32(dataBytes);
      const localHeader = new Uint8Array([
        0x50, 0x4b, 0x03, 0x04, ...u16(20), ...u16(0x0800), ...u16(0),
        ...u16(0), ...u16(0), ...u32(crc), ...u32(dataBytes.length), ...u32(dataBytes.length),
        ...u16(nameBytes.length), ...u16(0)
      ]);
      localParts.push(localHeader, nameBytes, dataBytes);
      const centralHeader = new Uint8Array([
        0x50, 0x4b, 0x01, 0x02, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0),
        ...u16(0), ...u16(0), ...u32(crc), ...u32(dataBytes.length), ...u32(dataBytes.length),
        ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)
      ]);
      centralParts.push(centralHeader, nameBytes);
      offset += localHeader.length + nameBytes.length + dataBytes.length;
    }
    const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array([
      0x50, 0x4b, 0x05, 0x06, ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length),
      ...u32(centralSize), ...u32(offset), ...u16(0)
    ]);
    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
  }
  function exportRepoZip(name) {
    const repo = state.repos[name];
    if (!repo) return;
    const blob = buildZip(repo.files);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.zip`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`ดาวน์โหลด ${name}.zip สำเร็จ!`);
  }
  function exportCurrentRepoZip() { exportRepoZip(state.activeRepo); }

  // ===== CLOUD PHONE BUILDER & TIMELINE =====
  function getSpecsFromForm() {
    const software = Array.from(document.querySelectorAll('#wfSoftwareGroup input:checked')).map((i) => i.value);
    const [resW, rest] = $('wfResolution').value.split('x');
    const [resH, fps] = rest.split('@');
    return {
      fileName: normalizePath($('wfFileName').value) || '.github/workflows/cloud-phone.yml',
      os: $('wfOs').value, arch: $('wfArch').value,
      cores: parseInt($('wfCores').value, 10), ram: parseInt($('wfRam').value, 10),
      renderer: $('wfRenderer').value, timeout: parseInt($('wfTimeout').value, 10),
      resW: parseInt(resW, 10), resH: parseInt(resH, 10), fps: parseInt(fps, 10), software
    };
  }
  function generateWorkflowYml(s) {
    const runner = s.arch === 'arm64' ? 'ubuntu-24.04-arm' : 'ubuntu-latest';
    const volFlag = s.software.includes('persist-data') ? ' \\\n            -v "$(pwd)/android-data:/data"' : '';
    const addons = s.software.filter((x) => !['docker-compose', 'persist-data'].includes(x)).join(', ') || 'base-only';
    return `name: CloudForge Android (${s.arch.toUpperCase()} / ${s.ram}GB / ${s.cores}C)

on:
  workflow_dispatch:
    inputs:
      timeout_minutes:
        description: "Session time limit in minutes"
        default: "${s.timeout}"

jobs:
  cloud-phone:
    runs-on: ${runner}
    timeout-minutes: ${s.timeout}
    env:
      ANDROID_IMAGE: "${s.os}"
      CPU_ARCH: "${s.arch}"
      CPU_CORES: "${s.cores}"
      MEMORY_GB: "${s.ram}"
      GPU_RENDERER: "${s.renderer}"
      RESOLUTION: "${s.resW}x${s.resH}@${s.fps}"
      SOFTWARE_STACK: "${addons}"

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Verify hardware resources
        run: nproc && free -h && df -h

      - name: Prepare kernel modules
        run: sudo modprobe binder_linux devices="binder,hwbinder,vndbinder" || true

      - name: Launch Android Container
        run: |
          docker run -d --name cloud-android --privileged \\
            --cpus="${s.cores}" --memory="${s.ram}g" \\
            -p 5555:5555${volFlag} \\
            "${s.os}" \\
            androidboot.redroid_gpu_mode=${s.renderer} \\
            androidboot.redroid_width=${s.resW} \\
            androidboot.redroid_height=${s.resH} \\
            androidboot.redroid_fps=${s.fps}

      - name: Enforce timeline ceiling (${s.timeout} min)
        run: |
          echo "Session active up to ${s.timeout} minutes (${(s.timeout/60).toFixed(1)}h)."
          sleep 30
`;
  }
  function generateDockerCompose(s) {
    return `services:
  cloud-android:
    image: ${s.os === 'android-emulator-34' ? 'redroid/redroid:14.0.0-latest' : s.os}
    container_name: cloudforge-android
    privileged: true
    restart: unless-stopped
    cpus: ${s.cores}
    mem_limit: ${s.ram}g
    ports:
      - "5555:5555"
    volumes:
      - ./android-data:/data
    command:
      - androidboot.redroid_width=${s.resW}
      - androidboot.redroid_height=${s.resH}
      - androidboot.redroid_fps=${s.fps}
      - androidboot.redroid_gpu_mode=${s.renderer}
`;
  }
  function getTimelineSteps(s) {
    return [
      { title: '1. Initialize Runner', desc: `${s.arch} • ${s.cores} Core • RAM ${s.ram}GB`, est: '0:08' },
      { title: '2. Setup Kernel & Binder', desc: 'โหลด binder_linux / ashmem', est: '0:22' },
      { title: '3. Pull OS Image', desc: s.os, est: '1:15' },
      { title: '4. Configure Renderer', desc: `${s.renderer} (${s.resW}×${s.resH} @ ${s.fps}fps)`, est: '1:30' },
      { title: '5. Software Stack', desc: s.software.join(', ') || 'base', est: '2:05' },
      { title: '6. Session Ceiling Active', desc: `เพดานเวลา ${s.timeout} นาที (${(s.timeout/60).toFixed(1)} ชม.)`, est: `${s.timeout}:00` }
    ];
  }
  function renderTimeline(s, activeIndex, doneAll = false) {
    $('timelineList').innerHTML = getTimelineSteps(s).map((st, idx) => {
      let cls = '', icon = idx + 1;
      if (doneAll || idx < activeIndex) { cls = 'done'; icon = '✓'; }
      else if (idx === activeIndex) { cls = 'running'; icon = '●'; }
      return `<div class="tl-item ${cls}">
        <div class="tl-dot">${icon}</div>
        <div><div class="tl-title">${escapeHtml(st.title)}</div><div class="tl-desc">${escapeHtml(st.desc)}</div></div>
        <div class="tl-time">${st.est}</div>
      </div>`;
    }).join('');
  }
  function updateSpecReadouts() {
    const s = getSpecsFromForm();
    $('wfCoresVal').textContent = s.cores;
    $('wfRamVal').textContent = s.ram;
    $('wfTimeoutVal').textContent = s.timeout;
    $('wfTimeoutHours').textContent = (s.timeout / 60).toFixed(1);
    const notice = $('specNotice');
    if (s.timeout > 360) {
      notice.className = 'notice-box warn';
      notice.textContent = `⚠ เพดานเวลา ${s.timeout} นาที เกินลิมิต GitHub Actions มาตรฐาน 360 นาที (6 ชม.) แนะนำ docker-compose.yml สำหรับรัน 24 ชม.`;
    } else {
      notice.className = 'notice-box info';
      notice.textContent = `ℹ สเปก: ${s.arch} • ${s.cores} Core • ${s.ram}GB RAM • Renderer: ${s.renderer} • เพดานเวลา ${s.timeout} นาที`;
    }
    renderTimeline(s, -1);
  }
  ['wfOs', 'wfArch', 'wfCores', 'wfRam', 'wfRenderer', 'wfTimeout', 'wfResolution'].forEach((id) => {
    $(id).addEventListener('input', updateSpecReadouts);
    $(id).addEventListener('change', updateSpecReadouts);
  });
  document.querySelectorAll('#wfSoftwareGroup input').forEach((el) => el.addEventListener('change', updateSpecReadouts));
  $('btnGenerateYml').addEventListener('click', () => {
    const s = getSpecsFromForm();
    const repo = currentRepo();
    ensureParentFolders(repo, s.fileName);
    repo.files[s.fileName] = generateWorkflowYml(s);
    if (s.software.includes('docker-compose')) {
      ensureParentFolders(repo, 'docker/docker-compose.yml');
      repo.files['docker/docker-compose.yml'] = generateDockerCompose(s);
    }
    saveState();
    openFile(s.fileName);
    switchTab('code');
    toast(`สร้างไฟล์ ${s.fileName} เข้า Repo แล้ว`);
  });
  $('btnSimulateRun').addEventListener('click', () => {
    simTimers.forEach(clearTimeout);
    simTimers = [];
    const s = getSpecsFromForm();
    const steps = getTimelineSteps(s);
    const log = $('consoleLog'), pill = $('runStatusPill'), bar = $('runProgressBar');
    pill.textContent = 'RUNNING';
    pill.className = 'status-pill running';
    bar.style.width = '8%';
    log.textContent = `[00:00] Dispatching ${s.fileName}\n`;
    steps.forEach((st, i) => {
      simTimers.push(setTimeout(() => {
        renderTimeline(s, i, false);
        bar.style.width = `${Math.round(((i + 1) / steps.length) * 100)}%`;
        log.textContent += `[${st.est}] ${st.title} -> ${st.desc}\n`;
        log.scrollTop = log.scrollHeight;
        if (i === steps.length - 1) {
          renderTimeline(s, steps.length, true);
          pill.textContent = 'READY (SIM)';
          pill.className = 'status-pill done';
        }
      }, 600 * (i + 1)));
    });
  });
  $('btnClearLog').addEventListener('click', () => { $('consoleLog').textContent = '[ready] พร้อมจำลองการรัน Workflow...'; });

  // ===== AI PROJECT BUILDER =====
  function buildProjectFiles(template, rawName, desc) {
    const p = (desc || '').toLowerCase();
    let kind = template;
    if (kind === 'auto') {
      if (p.includes('python') || p.includes('bot') || p.includes('บอท')) kind = 'pythonbot';
      else if (p.includes('node') || p.includes('api') || p.includes('express')) kind = 'nodeapi';
      else if (p.includes('เว็บ') || p.includes('html') || p.includes('portfolio') || p.includes('landing')) kind = 'webapp';
      else kind = 'cloudphone';
    }
    const repoName = sanitizeRepoName(rawName || `${kind}-project`);

    if (kind === 'webapp') {
      return {
        repoName,
        files: {
          'README.md': `# ${repoName}\n\n${desc || 'เว็บไซต์ Static ที่สร้างโดย CloudForge AI'}\n`,
          'index.html': `<!DOCTYPE html>\n<html lang="th">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n  <title>${repoName}</title>\n  <link rel="stylesheet" href="styles.css">\n</head>\n<body>\n  <main class="hero">\n    <h1>${repoName}</h1>\n    <p>${desc || 'โปรเจกต์เว็บไซต์ของคุณพร้อมแก้ไขและ Deploy ขึ้น GitHub Pages!'}</p>\n    <button id="btnAction">ลองกดทดสอบ</button>\n  </main>\n  <script src="app.js"></script>\n</body>\n</html>\n`,
          'styles.css': `body { margin:0; font-family: system-ui, sans-serif; background:#0d1117; color:#e6edf3; display:grid; place-items:center; min-height:100vh; }\n.hero { text-align:center; padding:32px; border:1px solid #30363d; border-radius:12px; background:#161b22; max-width:520px; }\nbutton { margin-top:14px; padding:10px 18px; background:#238636; color:#fff; border:none; border-radius:8px; cursor:pointer; font-size:14px; }\n`,
          'app.js': `document.getElementById('btnAction').addEventListener('click', () => alert('สวัสดีจาก ${repoName}!'));\n`
        },
        activeFile: 'index.html'
      };
    }

    if (kind === 'nodeapi') {
      return {
        repoName,
        files: {
          'README.md': `# ${repoName}\n\n${desc || 'Node.js Express API'}\n\n## Run\n\`npm install && npm start\`\n`,
          'package.json': `{\n  "name": "${repoName}",\n  "version": "1.0.0",\n  "main": "src/index.js",\n  "scripts": { "start": "node src/index.js" },\n  "dependencies": { "express": "^4.19.2" }\n}\n`,
          'src/index.js': `const express = require('express');\nconst app = express();\napp.use(express.json());\n\napp.get('/', (req, res) => res.json({ ok: true, project: '${repoName}' }));\napp.get('/health', (req, res) => res.json({ status: 'healthy' }));\n\nconst port = process.env.PORT || 3000;\napp.listen(port, () => console.log('API running on port ' + port));\n`,
          'Dockerfile': `FROM node:20-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install --production\nCOPY . .\nEXPOSE 3000\nCMD ["npm", "start"]\n`
        },
        activeFile: 'src/index.js'
      };
    }

    if (kind === 'pythonbot') {
      return {
        repoName,
        files: {
          'README.md': `# ${repoName}\n\n${desc || 'Python Automation Bot'}\n\n## Run\n\`pip install -r requirements.txt && python main.py\`\n`,
          'requirements.txt': `requests>=2.31.0\npython-dotenv>=1.0.0\n`,
          'main.py': `import os\nimport time\nfrom datetime import datetime\n\ndef main():\n    print(f"[${repoName}] Bot started at {datetime.now().isoformat()}")\n    for i in range(3):\n        print(f"Heartbeat #{i + 1}")\n        time.sleep(1)\n\nif __name__ == "__main__":\n    main()\n`,
          '.github/workflows/run-bot.yml': `name: Run ${repoName}\non:\n  workflow_dispatch:\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.11'\n      - run: pip install -r requirements.txt\n      - run: python main.py\n`
        },
        activeFile: 'main.py'
      };
    }

    const ramMatch = (desc || '').match(/(\d+)\s*gb/i);
    const coreMatch = (desc || '').match(/(\d+)\s*core/i);
    const hourMatch = (desc || '').match(/(\d+)\s*(?:ชม|ชั่วโมง|hour|hr)/i);
    const androidMatch = (desc || '').match(/android\s*(11|12|13|14)/i);
    const specs = {
      fileName: '.github/workflows/cloud-phone.yml',
      os: `redroid/redroid:${androidMatch ? androidMatch[1] : '13'}.0.0-latest`,
      arch: p.includes('arm') ? 'arm64' : 'x86_64',
      cores: coreMatch ? Math.min(16, Math.max(2, parseInt(coreMatch[1], 10))) : 4,
      ram: ramMatch ? Math.min(32, Math.max(2, parseInt(ramMatch[1], 10))) : 8,
      renderer: p.includes('host') || p.includes('gpu') ? 'host' : 'guest',
      timeout: hourMatch ? Math.min(1440, parseInt(hourMatch[1], 10) * 60) : 360,
      resW: 1080, resH: 1920, fps: 60,
      software: ['ws-scrcpy', 'cloudflare-tunnel', 'adb-tcp', 'persist-data']
    };
    return {
      repoName,
      files: {
        'README.md': `# ${repoName}\n\n${desc || 'โครงโปรเจกต์ Cloud Phone สร้างโดย CloudForge AI'}\n`,
        '.github/workflows/cloud-phone.yml': generateWorkflowYml(specs),
        'docker/docker-compose.yml': generateDockerCompose(specs),
        'scripts/connect.sh': `#!/usr/bin/env bash\nadb connect localhost:5555\n`
      },
      activeFile: '.github/workflows/cloud-phone.yml'
    };
  }

  $('btnAiCreateProject').addEventListener('click', () => {
    const template = $('aiTemplateType').value;
    const rawName = $('aiProjectName').value.trim();
    const desc = $('aiProjectDesc').value.trim();
    const built = buildProjectFiles(template, rawName, desc);
    let finalName = built.repoName;
    if (state.repos[finalName]) finalName = `${finalName}-${Date.now().toString().slice(-3)}`;
    state.repos[finalName] = {
      files: built.files,
      folders: [],
      activeFile: built.activeFile,
      updatedAt: Date.now()
    };
    Object.keys(built.files).forEach((f) => ensureParentFolders(state.repos[finalName], f));
    saveState();
    switchRepo(finalName);
    switchTab('code');
    toast(`AI สร้างโปรเจกต์ "${finalName}" (${Object.keys(built.files).length} ไฟล์) เรียบร้อย!`);
  });

  // ===== AI CHAT =====
  function renderChat() {
    const box = $('chatMessages');
    if (state.chat.length === 0) {
      box.innerHTML = `<div class="msg ai">สวัสดีครับ! สั่งให้ผมสร้างไฟล์ <code>.yml</code>, โค้ด หรือสั่ง <strong>"สร้างโปรเจกต์ ..."</strong> เพื่อให้สร้าง Repository ใหม่ครบชุดได้เลยครับ</div>`;
      return;
    }
    box.innerHTML = state.chat.map((m, idx) => {
      if (m.role === 'user') return `<div class="msg user">${escapeHtml(m.text)}</div>`;
      let extra = '';
      if (m.project) {
        extra = `<div class="msg-actions">
          <button class="btn btn-sm btn-primary" data-create-proj="${idx}">🗂 สร้าง Repo "${escapeHtml(m.project.repoName)}" (${Object.keys(m.project.files).length} ไฟล์)</button>
        </div>`;
      } else if (m.code) {
        extra = `<pre><code>${escapeHtml(m.code)}</code></pre>
          <div class="msg-actions">
            <button class="btn btn-sm btn-primary" data-save-idx="${idx}">💾 บันทึกเป็น ${escapeHtml(m.targetPath)}</button>
            <button class="btn btn-sm" data-copy-idx="${idx}">คัดลอกโค้ด</button>
          </div>`;
      }
      return `<div class="msg ai"><div>${escapeHtml(m.text).replace(/\n/g, '<br>')}</div>${extra}</div>`;
    }).join('');

    box.querySelectorAll('[data-create-proj]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const proj = state.chat[parseInt(btn.dataset.createProj, 10)].project;
        let finalName = proj.repoName;
        if (state.repos[finalName]) finalName = `${finalName}-${Date.now().toString().slice(-3)}`;
        state.repos[finalName] = { files: { ...proj.files }, folders: [], activeFile: proj.activeFile, updatedAt: Date.now() };
        Object.keys(proj.files).forEach((f) => ensureParentFolders(state.repos[finalName], f));
        saveState();
        switchRepo(finalName);
        switchTab('code');
        toast(`สร้าง Repo "${finalName}" สำเร็จ!`);
      });
    });
    box.querySelectorAll('[data-save-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msg = state.chat[parseInt(btn.dataset.saveIdx, 10)];
        const repo = currentRepo();
        const path = normalizePath(msg.targetPath || '.github/workflows/ai-phone.yml');
        ensureParentFolders(repo, path);
        repo.files[path] = msg.code;
        saveState();
        openFile(path);
        switchTab('code');
        toast(`บันทึก ${path} แล้ว`);
      });
    });
    box.querySelectorAll('[data-copy-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msg = state.chat[parseInt(btn.dataset.copyIdx, 10)];
        navigator.clipboard?.writeText(msg.code || '').then(() => toast('คัดลอกโค้ดแล้ว'));
      });
    });
    box.scrollTop = box.scrollHeight;
  }

  function localAiRespond(prompt) {
    const built = buildProjectFiles('auto', '', prompt);
    const list = Object.keys(built.files).join(', ');
    return {
      text: `ผมออกแบบโปรเจกต์ "${built.repoName}" ให้แล้วครับ ประกอบด้วยไฟล์: ${list}\nกดปุ่มด้านล่างเพื่อสร้างเป็น Repository ใหม่ได้ทันที`,
      project: built
    };
  }

  async function callOnlineAi(prompt) {
    const { provider, apiKey, model } = state.ai;
    if (!apiKey) return localAiRespond(prompt);
    try {
      const sys = 'You are CloudForge AI. Respond concisely in Thai and provide code blocks when generating files.';
      if (provider === 'gemini') {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || 'gemini-2.0-flash')}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: `${sys}\n\n${prompt}` }] }] })
        });
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || JSON.stringify(data);
        const match = text.match(/```(?:ya?ml|sh|bash|json|js|py|html|css)?\n([\s\S]*?)```/i);
        return { text: match ? text.replace(match[0], '').trim() : text, code: match ? match[1].trim() : undefined, targetPath: '.github/workflows/ai-generated.yml' };
      }
      if (provider === 'openai') {
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
          body: JSON.stringify({ model: model || 'gpt-4o-mini', messages: [{ role: 'system', content: sys }, { role: 'user', content: prompt }] })
        });
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content || JSON.stringify(data);
        const match = text.match(/```(?:ya?ml|sh|bash|json|js|py|html|css)?\n([\s\S]*?)```/i);
        return { text: match ? text.replace(match[0], '').trim() : text, code: match ? match[1].trim() : undefined, targetPath: '.github/workflows/ai-generated.yml' };
      }
    } catch (err) {
      return { text: `เชื่อมต่อ API ไม่สำเร็จ (${err.message}) จึงสลับมาใช้ Local Generator ให้ครับ`, ...localAiRespond(prompt) };
    }
    return localAiRespond(prompt);
  }

  async function submitChat(text) {
    const clean = text.trim();
    if (!clean) return;
    state.chat.push({ role: 'user', text: clean });
    renderChat();
    $('chatInput').value = '';
    const reply = state.ai.provider === 'local' ? localAiRespond(clean) : await callOnlineAi(clean);
    state.chat.push({ role: 'ai', ...reply });
    saveState();
    renderChat();
  }
  $('chatForm').addEventListener('submit', (e) => { e.preventDefault(); submitChat($('chatInput').value); });
  document.querySelectorAll('.prompt-chip').forEach((chip) => chip.addEventListener('click', () => submitChat(chip.dataset.prompt)));
  $('btnClearChat').addEventListener('click', () => { state.chat = []; saveState(); renderChat(); });

  // ===== SETTINGS =====
  function syncSettingsUi() {
    $('repoTitle').textContent = state.activeRepo;
    $('settingRepoName').value = state.activeRepo;
    $('settingAiProvider').value = state.ai.provider;
    $('settingApiKey').value = state.ai.apiKey;
    $('settingModel').value = state.ai.model;
    $('aiModeLabel').textContent = state.ai.provider === 'local'
      ? 'โหมด Local Smart Generator (ออฟไลน์) — เชื่อม API จริงเพิ่มได้ใน Settings'
      : `โหมดออนไลน์: ${state.ai.provider.toUpperCase()} (${state.ai.model})`;
  }
  $('btnSaveRepoName').addEventListener('click', () => {
    const newName = sanitizeRepoName($('settingRepoName').value);
    if (newName === state.activeRepo) return;
    if (state.repos[newName]) { toast('ชื่อนี้ถูกใช้งานแล้ว'); return; }
    state.repos[newName] = state.repos[state.activeRepo];
    delete state.repos[state.activeRepo];
    state.activeRepo = newName;
    saveState();
    syncSettingsUi();
    renderRepoGrid();
    toast(`เปลี่ยนชื่อเป็น ${newName} แล้ว`);
  });
  $('btnSaveAiSettings').addEventListener('click', () => {
    state.ai = {
      provider: $('settingAiProvider').value,
      apiKey: $('settingApiKey').value.trim(),
      model: $('settingModel').value.trim() || 'gemini-2.0-flash'
    };
    saveState();
    syncSettingsUi();
    toast('บันทึกการตั้งค่า AI แล้ว');
  });
  $('btnResetDemo').addEventListener('click', () => {
    if (!confirm('รีเซ็ตทุก Repository กลับเป็นค่าเริ่มต้นหรือไม่?')) return;
    localStorage.removeItem(STORAGE_KEY_V2);
    state = defaultState();
    saveState();
    switchRepo(state.activeRepo);
    renderChat();
    toast('รีเซ็ตข้อมูลทั้งหมดแล้ว');
  });

  // ===== PAGES (PUBLIC & CUSTOM URL) =====
  function ensureRepoPages(repo) {
    if (!repo.pages) {
      repo.pages = {
        visibility: 'public',
        branch: 'main',
        tld: '.github.io',
        slug: state.activeRepo,
        published: false,
        url: `https://${sanitizeRepoName(state.activeRepo)}.github.io`
      };
    }
    return repo.pages;
  }

  function computePagesUrl() {
    const tld = $('pagesTld').value;
    let rawSlug = ($('pagesSlug').value || state.activeRepo).trim().toLowerCase();
    rawSlug = rawSlug.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (tld === 'custom') {
      const domain = rawSlug.includes('.') ? rawSlug : `${sanitizeRepoName(rawSlug)}.com`;
      return `https://${domain}`;
    }
    const cleanHost = rawSlug.includes('.') ? rawSlug.split('.')[0] : sanitizeRepoName(rawSlug);
    return `https://${cleanHost}${tld}`;
  }

  function buildLivePreviewHtml(repo) {
    const files = repo.files || {};
    const htmlKey = Object.keys(files).find((k) => k === 'index.html' || k.endsWith('/index.html'));
    if (!htmlKey) {
      const list = Object.keys(files).map((f) => `<li>${escapeHtml(f)}</li>`).join('') || '<li>ยังไม่มีไฟล์</li>';
      return `<!DOCTYPE html><html lang="th"><head><meta charset="UTF-8"><style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;padding:28px;}h1{color:#58a6ff;margin-top:0;}code{color:#7ee787;}</style></head><body><h1>${escapeHtml(state.activeRepo)}</h1><p>Repository นี้ยังไม่มีไฟล์ <code>index.html</code> — สร้างไฟล์ <code>index.html</code> หรือให้ AI สร้างโปรเจกต์เว็บไซต์ เพื่อแสดงหน้าเว็บจริงที่นี่</p><ul>${list}</ul></body></html>`;
    }
    let doc = files[htmlKey];
    const dir = htmlKey.includes('/') ? htmlKey.slice(0, htmlKey.lastIndexOf('/') + 1) : '';
    const cssContent = files[`${dir}styles.css`] || files[`${dir}style.css`] || files['styles.css'] || '';
    const jsContent = files[`${dir}app.js`] || files[`${dir}script.js`] || files['app.js'] || '';
    if (cssContent) {
      doc = doc.replace(/<link[^>]+href=["'](?:\.\/)?styles?\.css["'][^>]*>/i, `<style>${cssContent}</style>`);
      if (!doc.includes(cssContent)) doc = doc.replace('</head>', `<style>${cssContent}</style></head>`);
    }
    if (jsContent) {
      doc = doc.replace(/<script[^>]+src=["'](?:\.\/)?(?:app|script)\.js["'][^>]*><\/script>/i, `<script>${jsContent}<\/script>`);
    }
    return doc;
  }

  function refreshPagesPreview() {
    const repo = currentRepo();
    const url = computePagesUrl();
    $('pagesFullUrl').textContent = url;
    $('previewAddressUrl').textContent = url;
    const frame = $('pagesPreviewFrame');
    if (frame) frame.srcdoc = buildLivePreviewHtml(repo);
  }

  function syncPagesUi() {
    const repo = currentRepo();
    const p = ensureRepoPages(repo);
    $('pagesVisibility').value = p.visibility || 'public';
    $('pagesBranch').value = p.branch || 'main';
    $('pagesTld').value = p.tld || '.github.io';
    $('pagesSlug').value = p.slug || state.activeRepo;
    const pill = $('pagesStatusPill');
    if (p.visibility === 'public' && p.published) {
      pill.textContent = 'PUBLIC • LIVE';
      pill.className = 'status-pill done';
    } else if (p.visibility === 'public') {
      pill.textContent = 'PUBLIC';
      pill.className = 'status-pill done';
    } else {
      pill.textContent = 'PRIVATE';
      pill.className = 'status-pill';
    }
    refreshPagesPreview();
  }

  ['pagesVisibility', 'pagesBranch', 'pagesTld', 'pagesSlug'].forEach((id) => {
    $(id).addEventListener('input', refreshPagesPreview);
    $(id).addEventListener('change', refreshPagesPreview);
  });

  $('btnPublishPages').addEventListener('click', () => {
    const repo = currentRepo();
    const url = computePagesUrl();
    const host = url.replace(/^https?:\/\//, '');
    repo.pages = {
      visibility: $('pagesVisibility').value,
      branch: $('pagesBranch').value,
      tld: $('pagesTld').value,
      slug: $('pagesSlug').value.trim() || state.activeRepo,
      published: $('pagesVisibility').value === 'public',
      url
    };
    repo.files['CNAME'] = host + '\n';
    saveState();
    syncPagesUi();
    renderTree();
    renderRepoGrid();
    toast(repo.pages.visibility === 'public'
      ? `เผยแพร่ Public แล้ว: ${url} (สร้างไฟล์ CNAME ให้เรียบร้อย)`
      : 'ตั้งค่าเป็น Private แล้ว');
  });

  $('btnCopyPagesUrl').addEventListener('click', () => {
    const url = computePagesUrl();
    navigator.clipboard?.writeText(url).then(() => toast(`คัดลอก ${url} แล้ว`));
  });

  $('btnOpenLivePreview').addEventListener('click', () => {
    const blob = new Blob([buildLivePreviewHtml(currentRepo())], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
  });

  $('btnRefreshPreview').addEventListener('click', refreshPagesPreview);
  $('btnExportPagesZip').addEventListener('click', exportCurrentRepoZip);

  // ===== INIT =====
  syncSettingsUi();
  updateSpecReadouts();
  renderChat();
  switchRepo(state.activeRepo);
})();
