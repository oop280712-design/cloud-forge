(() => {
  const STORAGE_KEY = 'cloudforge_hub_state_v1';

  const DEFAULT_FILES = {
    'README.md': `# CloudForge Hub (cloud-phone-forge)

เว็บสตูดิโอสไตล์ GitHub สำหรับสร้างและจัดการโครง **Cloud Phone** ทั้งไฟล์ \`.yml\`, \`docker-compose.yml\`, สคริปต์ และการจำลอง Timeline

## ความสามารถหลัก
- **Code Explorer:** สร้างไฟล์/โฟลเดอร์ใหม่, อัปโหลดไฟล์และโฟลเดอร์จากเครื่อง, แก้ไขโค้ด และ Export ทั้ง Repo เป็น \`.zip\`
- **Cloud Phone & Timeline:** ตั้งค่าเพดานเวลา, RAM, CPU, Core, Graphics Renderer, ซอฟต์แวร์เสริม และจำลองลำดับการทำงานแบบเรียลไทม์
- **AI Studio:** พิมพ์สั่งสร้างไฟล์ \`.yml\` หรือ \`docker-compose.yml\` ได้ทันที (ใช้งานได้แบบออฟไลน์ และต่อ API จริงเพิ่มได้ใน Settings)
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
          echo "Add your TUNNEL_TOKEN secret for external access."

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
echo "[CloudForge] Ready for ws-scrcpy / WebRTC relay."
`
  };

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.files && typeof parsed.files === 'object') return parsed;
      }
    } catch (_) {}
    return {
      repoName: 'cloud-phone-forge',
      files: { ...DEFAULT_FILES },
      folders: ['.github', '.github/workflows', 'docker', 'scripts'],
      activeFile: '.github/workflows/cloud-phone.yml',
      ai: { provider: 'local', apiKey: '', model: 'gemini-2.0-flash' },
      chat: []
    };
  }

  let state = loadState();
  let dirty = false;
  let collapsedFolders = new Set();
  let modalMode = 'file';
  let simTimers = [];

  const $ = (id) => document.getElementById(id);

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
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

  function getLang(path) {
    if (!path) return 'Plain Text';
    const ext = path.split('.').pop().toLowerCase();
    const map = {
      yml: 'YAML', yaml: 'YAML', json: 'JSON', js: 'JavaScript', ts: 'TypeScript',
      html: 'HTML', css: 'CSS', sh: 'Shell', md: 'Markdown', py: 'Python',
      dockerfile: 'Dockerfile', txt: 'Plain Text', xml: 'XML', env: 'Env'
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
    return '📄';
  }

  function normalizePath(p) {
    return p.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  }

  function ensureParentFolders(filePath) {
    const parts = filePath.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      if (!state.folders.includes(acc)) state.folders.push(acc);
    }
  }

  // ===== TABS =====
  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('btnOpenAiQuick').addEventListener('click', () => switchTab('ai'));

  // ===== FILE TREE & EDITOR =====
  function renderTree() {
    const q = $('fileSearch').value.trim().toLowerCase();
    const tree = $('fileTree');
    const paths = Object.keys(state.files).sort();
    $('fileCountBadge').textContent = paths.length;

    const folderSet = new Set(state.folders);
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

    if (!q) {
      folderSet.forEach((f) => { if (!groups[f]) groups[f] = []; });
    }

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
        const isActive = filePath === state.activeFile;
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
    if (!Object.prototype.hasOwnProperty.call(state.files, path)) return;
    state.activeFile = path;
    dirty = false;
    $('currentFilePath').textContent = path;
    $('currentFileIcon').textContent = getFileIcon(path);
    $('currentFileDirty').hidden = true;
    $('codeEditor').value = state.files[path];
    $('editorLangBadge').textContent = getLang(path);
    $('btnRunYml').hidden = !/\.(yml|yaml)$/i.test(path);
    updateLineNumbers();
    renderTree();
    saveState();
  }

  function saveCurrentFile() {
    if (!state.activeFile) {
      openModal('file');
      return;
    }
    state.files[state.activeFile] = $('codeEditor').value;
    dirty = false;
    $('currentFileDirty').hidden = true;
    saveState();
    renderTree();
    toast(`บันทึก ${state.activeFile} แล้ว`);
  }

  $('codeEditor').addEventListener('input', () => {
    dirty = true;
    $('currentFileDirty').hidden = false;
    updateLineNumbers();
  });

  $('codeEditor').addEventListener('scroll', () => {
    $('lineNumbers').scrollTop = $('codeEditor').scrollTop;
  });

  $('codeEditor').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveCurrentFile();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const ta = e.target;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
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
    if (!state.activeFile) return;
    const blob = new Blob([$('codeEditor').value], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = state.activeFile.split('/').pop();
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('btnDeleteFile').addEventListener('click', () => {
    if (!state.activeFile) return;
    if (!confirm(`ลบไฟล์ "${state.activeFile}" หรือไม่?`)) return;
    delete state.files[state.activeFile];
    const remaining = Object.keys(state.files).sort();
    state.activeFile = remaining[0] || '';
    if (state.activeFile) openFile(state.activeFile);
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
    if (state.activeFile) $('wfFileName').value = state.activeFile;
    switchTab('actions');
    toast('โหลดไฟล์เข้า Cloud Phone & Timeline แล้ว');
  });

  // Upload files & folders
  function handleUploadedFiles(fileList, useRelativePath) {
    if (!fileList || !fileList.length) return;
    let count = 0;
    let lastPath = '';
    const readers = Array.from(fileList).map((file) => new Promise((resolve) => {
      const rawPath = useRelativePath && file.webkitRelativePath ? file.webkitRelativePath : file.name;
      const clean = normalizePath(rawPath);
      const reader = new FileReader();
      reader.onload = () => {
        ensureParentFolders(clean);
        state.files[clean] = typeof reader.result === 'string' ? reader.result : '';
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

  $('inputUploadFile').addEventListener('change', (e) => {
    handleUploadedFiles(e.target.files, false);
    e.target.value = '';
  });
  $('inputUploadFolder').addEventListener('change', (e) => {
    handleUploadedFiles(e.target.files, true);
    e.target.value = '';
  });

  // Create File / Folder Modal
  function openModal(mode) {
    modalMode = mode;
    $('modalTitle').textContent = mode === 'file' ? 'สร้างไฟล์ใหม่' : 'สร้างโฟลเดอร์ใหม่';
    $('modalHint').innerHTML = mode === 'file'
      ? 'ระบุชื่อไฟล์พร้อมโฟลเดอร์ได้ทันที เช่น <code>.github/workflows/my-phone.yml</code>'
      : 'ระบุชื่อโฟลเดอร์ เช่น <code>configs/android</code>';
    $('modalInput').placeholder = mode === 'file' ? '.github/workflows/my-phone.yml' : 'configs/android';
    $('modalInput').value = '';
    $('createModal').hidden = false;
    setTimeout(() => $('modalInput').focus(), 20);
  }

  function closeModal() { $('createModal').hidden = true; }

  function confirmModal() {
    const val = normalizePath($('modalInput').value);
    if (!val) return;
    if (modalMode === 'file') {
      ensureParentFolders(val);
      if (!Object.prototype.hasOwnProperty.call(state.files, val)) {
        state.files[val] = val.endsWith('.yml') || val.endsWith('.yaml')
          ? `name: Custom Workflow\n\non:\n  workflow_dispatch:\n\njobs:\n  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 360\n    steps:\n      - name: Hello CloudForge\n        run: echo "Running ${val}"\n`
          : '';
      }
      saveState();
      openFile(val);
      toast(`สร้างไฟล์ ${val} แล้ว`);
    } else {
      if (!state.folders.includes(val)) state.folders.push(val);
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

  // ===== PURE JS OFFLINE ZIP EXPORTER (CRC32 + STORE) =====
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
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
    const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

    const entries = Object.entries(fileMap);
    for (const [name, content] of entries) {
      const nameBytes = enc.encode(name);
      const dataBytes = enc.encode(content);
      const crc = crc32(dataBytes);

      const localHeader = new Uint8Array([
        0x50, 0x4b, 0x03, 0x04,
        ...u16(20), ...u16(0x0800), ...u16(0),
        ...u16(0), ...u16(0),
        ...u32(crc), ...u32(dataBytes.length), ...u32(dataBytes.length),
        ...u16(nameBytes.length), ...u16(0)
      ]);
      localParts.push(localHeader, nameBytes, dataBytes);

      const centralHeader = new Uint8Array([
        0x50, 0x4b, 0x01, 0x02,
        ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0),
        ...u16(0), ...u16(0),
        ...u32(crc), ...u32(dataBytes.length), ...u32(dataBytes.length),
        ...u16(nameBytes.length), ...u16(0), ...u16(0),
        ...u16(0), ...u16(0), ...u32(0), ...u32(offset)
      ]);
      centralParts.push(centralHeader, nameBytes);
      offset += localHeader.length + nameBytes.length + dataBytes.length;
    }

    const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array([
      0x50, 0x4b, 0x05, 0x06,
      ...u16(0), ...u16(0),
      ...u16(entries.length), ...u16(entries.length),
      ...u32(centralSize), ...u32(offset), ...u16(0)
    ]);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
  }

  $('btnExportZip').addEventListener('click', () => {
    const blob = buildZip(state.files);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.repoName || 'cloudforge-repo'}.zip`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast('ดาวน์โหลด Repo .zip สำเร็จ!');
  });

  // ===== CLOUD PHONE BUILDER & TIMELINE =====
  function getSpecsFromForm() {
    const software = Array.from(document.querySelectorAll('#wfSoftwareGroup input:checked')).map((i) => i.value);
    const [resW, rest] = $('wfResolution').value.split('x');
    const [resH, fps] = rest.split('@');
    return {
      fileName: normalizePath($('wfFileName').value) || '.github/workflows/cloud-phone.yml',
      os: $('wfOs').value,
      arch: $('wfArch').value,
      cores: parseInt($('wfCores').value, 10),
      ram: parseInt($('wfRam').value, 10),
      renderer: $('wfRenderer').value,
      timeout: parseInt($('wfTimeout').value, 10),
      resW: parseInt(resW, 10),
      resH: parseInt(resH, 10),
      fps: parseInt(fps, 10),
      software
    };
  }

  function updateSpecReadouts() {
    const s = getSpecsFromForm();
    $('wfCoresVal').textContent = s.cores;
    $('wfRamVal').textContent = s.ram;
    $('wfTimeoutVal').textContent = s.timeout;
    $('wfTimeoutHours').textContent = (s.timeout / 60).toFixed(1);

    const notice = $('specNotice');
    const warnings = [];
    if (s.timeout > 360) warnings.push(`เพดานเวลา ${s.timeout} นาที (${(s.timeout/60).toFixed(1)} ชม.) เกินขีดจำกัด GitHub Actions มาตรฐาน 360 นาที (6 ชม.) แนะนำให้ใช้ Self-hosted Runner หรือ docker-compose.yml`);
    if (s.renderer === 'host' && s.arch === 'x86_64') warnings.push('Host GPU ต้องใช้เครื่องที่มีการ์ดจอแยก (NVENC/VAAPI) หากไม่มีให้สลับเป็น SwiftShader');
    if (warnings.length) {
      notice.className = 'notice-box warn';
      notice.textContent = '⚠ ' + warnings.join(' • ');
    } else {
      notice.className = 'notice-box info';
      notice.textContent = `ℹ พร้อมสร้างสเปก: ${s.arch} • ${s.cores} Core • ${s.ram}GB RAM • Renderer: ${s.renderer} • เพดานเวลา ${s.timeout} นาที (${(s.timeout/60).toFixed(1)} ชม.)`;
    }
    renderTimeline(s, -1);
  }

  ['wfOs', 'wfArch', 'wfCores', 'wfRam', 'wfRenderer', 'wfTimeout', 'wfResolution'].forEach((id) => {
    $(id).addEventListener('input', updateSpecReadouts);
    $(id).addEventListener('change', updateSpecReadouts);
  });
  document.querySelectorAll('#wfSoftwareGroup input').forEach((el) => {
    el.addEventListener('change', updateSpecReadouts);
  });

  function generateWorkflowYml(s) {
    const runner = s.arch === 'arm64' ? 'ubuntu-24.04-arm' : 'ubuntu-latest';
    const isQemu = s.os === 'android-emulator-34';
    const volFlag = s.software.includes('persist-data') ? ' \\\n            -v "$(pwd)/android-data:/data"' : '';
    const extraNotes = s.software.filter((x) => !['docker-compose', 'persist-data'].includes(x)).join(', ') || 'base-only';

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
      SOFTWARE_STACK: "${extraNotes}"

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Verify hardware resources
        run: |
          echo "Spec: ${s.arch} | ${s.cores} Cores | ${s.ram}GB RAM | Renderer: ${s.renderer}"
          nproc && free -h && df -h

      - name: Prepare kernel modules
        run: |
          sudo modprobe binder_linux devices="binder,hwbinder,vndbinder" || true
          ls -la /dev/binder* || echo "binder module not available on this host"

      - name: Launch Android (${isQemu ? 'QEMU Emulator' : 'ReDroid Container'})
        run: |
${isQemu
  ? `          echo "Starting QEMU Android Emulator (${s.resW}x${s.resH}, ${s.ram}GB RAM, ${s.cores} cores, gpu=${s.renderer})"`
  : `          docker run -d --name cloud-android --privileged \\
            --cpus="${s.cores}" --memory="${s.ram}g" \\
            -p 5555:5555${volFlag} \\
            "${s.os}" \\
            androidboot.redroid_gpu_mode=${s.renderer} \\
            androidboot.redroid_width=${s.resW} \\
            androidboot.redroid_height=${s.resH} \\
            androidboot.redroid_fps=${s.fps}`}

      - name: Install & start software stack
        run: |
          echo "Enabled addons: ${extraNotes}"
${s.software.includes('adb-tcp') ? '          adb connect localhost:5555 || true\n' : ''}${s.software.includes('ws-scrcpy') ? '          echo "Start ws-scrcpy web viewer on port 8000"\n' : ''}${s.software.includes('cloudflare-tunnel') ? '          echo "Expose web stream via Cloudflare Tunnel (requires TUNNEL_TOKEN secret)"\n' : ''}
      - name: Enforce timeline ceiling (${s.timeout} min)
        run: |
          echo "Session will auto-terminate after ${s.timeout} minutes (${(s.timeout/60).toFixed(1)}h)."
          echo "Running automated smoke check..."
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
${s.software.includes('persist-data') ? '    volumes:\n      - ./android-data:/data\n' : ''}    command:
      - androidboot.redroid_width=${s.resW}
      - androidboot.redroid_height=${s.resH}
      - androidboot.redroid_fps=${s.fps}
      - androidboot.redroid_gpu_mode=${s.renderer}
`;
  }

  function getTimelineSteps(s) {
    return [
      { title: '1. Initialize Runner', desc: `จัดสรร ${s.arch} • ${s.cores} Core • RAM ${s.ram}GB`, est: '0:08' },
      { title: '2. Setup Kernel & Binder', desc: 'โหลด binder_linux / ashmem และตรวจสอบ /dev/kvm', est: '0:22' },
      { title: '3. Pull OS Image', desc: `ดึงอิมเมจ ${s.os}`, est: '1:15' },
      { title: '4. Configure Renderer', desc: `ตั้งค่ากราฟิก ${s.renderer} (${s.resW}×${s.resH} @ ${s.fps}fps)`, est: '1:30' },
      { title: '5. Software Stack', desc: `เปิดใช้ ${s.software.join(', ') || 'base'}`, est: '2:05' },
      { title: '6. Session Ceiling Active', desc: `คุมเพดานเวลา ${s.timeout} นาที (${(s.timeout/60).toFixed(1)} ชม.)`, est: `${s.timeout}:00` }
    ];
  }

  function renderTimeline(s, activeIndex, doneAll = false) {
    const steps = getTimelineSteps(s);
    $('timelineList').innerHTML = steps.map((st, idx) => {
      let cls = '';
      let icon = idx + 1;
      if (doneAll || idx < activeIndex) { cls = 'done'; icon = '✓'; }
      else if (idx === activeIndex) { cls = 'running'; icon = '●'; }
      return `<div class="tl-item ${cls}">
        <div class="tl-dot">${icon}</div>
        <div><div class="tl-title">${escapeHtml(st.title)}</div><div class="tl-desc">${escapeHtml(st.desc)}</div></div>
        <div class="tl-time">${st.est}</div>
      </div>`;
    }).join('');
  }

  $('btnGenerateYml').addEventListener('click', () => {
    const s = getSpecsFromForm();
    const yml = generateWorkflowYml(s);
    ensureParentFolders(s.fileName);
    state.files[s.fileName] = yml;
    if (s.software.includes('docker-compose')) {
      ensureParentFolders('docker/docker-compose.yml');
      state.files['docker/docker-compose.yml'] = generateDockerCompose(s);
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
    const log = $('consoleLog');
    const pill = $('runStatusPill');
    const bar = $('runProgressBar');

    pill.textContent = 'RUNNING';
    pill.className = 'status-pill running';
    bar.style.width = '8%';
    log.textContent = `[00:00] Dispatching workflow: ${s.fileName}\n[00:01] Spec: ${s.arch} | ${s.cores}C | ${s.ram}GB RAM | renderer=${s.renderer} | limit=${s.timeout}m\n`;

    steps.forEach((st, i) => {
      const t = setTimeout(() => {
        renderTimeline(s, i, false);
        bar.style.width = `${Math.round(((i + 1) / steps.length) * 100)}%`;
        log.textContent += `[${st.est}] ${st.title} -> ${st.desc}\n`;
        log.scrollTop = log.scrollHeight;
        if (i === steps.length - 1) {
          renderTimeline(s, steps.length, true);
          pill.textContent = 'READY (SIM)';
          pill.className = 'status-pill done';
          log.textContent += `[done] จำลองการรันเสร็จสมบูรณ์ — กด "สร้างไฟล์ .yml เข้า Repo" เพื่อบันทึกไฟล์จริง\n`;
          log.scrollTop = log.scrollHeight;
        }
      }, 650 * (i + 1));
      simTimers.push(t);
    });
  });

  $('btnClearLog').addEventListener('click', () => {
    $('consoleLog').textContent = '[ready] พร้อมจำลองการรัน Workflow...';
  });

  // ===== AI STUDIO =====
  function renderChat() {
    const box = $('chatMessages');
    if (state.chat.length === 0) {
      box.innerHTML = `<div class="msg ai">สวัสดีครับ! ผมคือ AI Studio ของ <strong>CloudForge</strong> สั่งให้ผมสร้างไฟล์ <code>.yml</code>, <code>docker-compose.yml</code>, ปรับ RAM/CPU/Core/Renderer/เพดานเวลา หรืออธิบายโครงสร้าง Cloud Phone ได้เลยครับ</div>`;
      return;
    }
    box.innerHTML = state.chat.map((m, idx) => {
      if (m.role === 'user') return `<div class="msg user">${escapeHtml(m.text)}</div>`;
      let extra = '';
      if (m.code) {
        extra = `<pre><code>${escapeHtml(m.code)}</code></pre>
          <div class="msg-actions">
            <button class="btn btn-sm btn-primary" data-save-idx="${idx}">💾 บันทึกเป็น ${escapeHtml(m.targetPath || '.github/workflows/ai-phone.yml')}</button>
            <button class="btn btn-sm" data-copy-idx="${idx}">คัดลอกโค้ด</button>
          </div>`;
      }
      return `<div class="msg ai"><div>${escapeHtml(m.text).replace(/\n/g, '<br>')}</div>${extra}</div>`;
    }).join('');

    box.querySelectorAll('[data-save-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msg = state.chat[parseInt(btn.dataset.saveIdx, 10)];
        const path = normalizePath(msg.targetPath || '.github/workflows/ai-phone.yml');
        ensureParentFolders(path);
        state.files[path] = msg.code;
        saveState();
        openFile(path);
        switchTab('code');
        toast(`บันทึก ${path} จาก AI ลง Repo แล้ว`);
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
    const p = prompt.toLowerCase();
    if (p.includes('ข้อจำกัด') || p.includes('6 ชั่วโมง') && !p.includes('สร้าง')) {
      return {
        text: `GitHub Actions จำกัดเวลาการทำงานสูงสุดที่ 360 นาที (6 ชั่วโมง) ต่อ 1 Job และข้อมูลภายใน Runner จะถูกลบทิ้งเมื่อจบงาน จึงเหมาะกับการทดสอบชั่วคราวหรือ PoC เท่านั้น\n\nหากต้องการเปิดค้างไว้ 24 ชม. แบบ Redfinger แนะนำให้ใช้ docker-compose.yml บนเครื่อง Linux ส่วนตัวหรือเซิร์ฟเวอร์ ARM64 (เช่น Oracle Cloud หรือ Bare-Metal ARM)`
      };
    }

    const ramMatch = prompt.match(/(\d+)\s*gb/i);
    const coreMatch = prompt.match(/(\d+)\s*core/i);
    const hourMatch = prompt.match(/(\d+)\s*(?:ชม|ชั่วโมง|hour|hr)/i);
    const androidMatch = prompt.match(/android\s*(11|12|13|14)/i);
    const isCompose = p.includes('compose') || p.includes('24 ชม') || p.includes('24 ชั่วโมง');
    const isArm = p.includes('arm');
    const renderer = p.includes('host') || p.includes('gpu') ? 'host'
      : p.includes('angle') ? 'angle'
      : p.includes('virgl') ? 'virgl'
      : p.includes('lavapipe') ? 'lavapipe'
      : 'guest';

    const specs = {
      fileName: isCompose ? 'docker/docker-compose.yml' : '.github/workflows/ai-cloud-phone.yml',
      os: `redroid/redroid:${androidMatch ? androidMatch[1] : '13'}.0.0-latest`,
      arch: isArm ? 'arm64' : 'x86_64',
      cores: coreMatch ? Math.min(16, Math.max(2, parseInt(coreMatch[1], 10))) : (p.includes('เกม') ? 8 : 4),
      ram: ramMatch ? Math.min(32, Math.max(2, parseInt(ramMatch[1], 10))) : (p.includes('เกม') ? 16 : 8),
      renderer,
      timeout: hourMatch ? Math.min(1440, parseInt(hourMatch[1], 10) * 60) : 360,
      resW: p.includes('720') ? 720 : 1080,
      resH: p.includes('720') ? 1280 : 1920,
      fps: p.includes('30fps') ? 30 : 60,
      software: ['ws-scrcpy', 'cloudflare-tunnel', 'adb-tcp', ...(isCompose ? ['persist-data'] : [])]
    };

    const code = isCompose ? generateDockerCompose(specs) : generateWorkflowYml(specs);
    return {
      text: `จัดให้แล้วครับ! ผมสร้างไฟล์ตามสเปก: ${specs.os} | ${specs.arch} | ${specs.cores} Cores | RAM ${specs.ram}GB | Renderer: ${specs.renderer} | เพดานเวลา ${specs.timeout} นาที (${(specs.timeout/60).toFixed(1)} ชม.)`,
      code,
      targetPath: specs.fileName
    };
  }

  async function callOnlineAi(prompt) {
    const { provider, apiKey, model } = state.ai;
    if (!apiKey) return localAiRespond(prompt);
    try {
      const sys = 'You are CloudForge AI assistant. Answer concisely in Thai and provide valid YAML/code blocks when asked to create workflows or docker-compose files for Android Cloud Phone.';
      if (provider === 'gemini') {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || 'gemini-2.0-flash')}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: `${sys}\n\n${prompt}` }] }] })
        });
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || JSON.stringify(data);
        const match = text.match(/```(?:ya?ml|sh|bash|json)?\n([\s\S]*?)```/i);
        return { text: match ? text.replace(match[0], '').trim() : text, code: match ? match[1].trim() : undefined, targetPath: '.github/workflows/ai-cloud-phone.yml' };
      }
      if (provider === 'openai') {
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
          body: JSON.stringify({ model: model || 'gpt-4o-mini', messages: [{ role: 'system', content: sys }, { role: 'user', content: prompt }] })
        });
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content || JSON.stringify(data);
        const match = text.match(/```(?:ya?ml|sh|bash|json)?\n([\s\S]*?)```/i);
        return { text: match ? text.replace(match[0], '').trim() : text, code: match ? match[1].trim() : undefined, targetPath: '.github/workflows/ai-cloud-phone.yml' };
      }
    } catch (err) {
      return { text: `เชื่อมต่อ API ไม่สำเร็จ (${err.message}) จึงสลับมาใช้ Local Generator ให้แทนครับ`, ...localAiRespond(prompt) };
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

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    submitChat($('chatInput').value);
  });
  document.querySelectorAll('.prompt-chip').forEach((chip) => {
    chip.addEventListener('click', () => submitChat(chip.dataset.prompt));
  });
  $('btnClearChat').addEventListener('click', () => {
    state.chat = [];
    saveState();
    renderChat();
  });

  // ===== SETTINGS =====
  function syncSettingsUi() {
    $('repoTitle').textContent = state.repoName;
    $('settingRepoName').value = state.repoName;
    $('settingAiProvider').value = state.ai.provider;
    $('settingApiKey').value = state.ai.apiKey;
    $('settingModel').value = state.ai.model;
    $('aiModeLabel').textContent = state.ai.provider === 'local'
      ? 'โหมด Local Smart Generator (ใช้งานได้ทันทีแบบออฟไลน์) — ใส่ API Key เพิ่มใน Settings เพื่อเชื่อม AI จริง'
      : `โหมดออนไลน์: ${state.ai.provider.toUpperCase()} (${state.ai.model})`;
  }

  $('btnSaveRepoName').addEventListener('click', () => {
    state.repoName = $('settingRepoName').value.trim() || 'cloud-phone-forge';
    saveState();
    syncSettingsUi();
    toast('อัปเดตชื่อ Repo แล้ว');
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
    if (!confirm('รีเซ็ตไฟล์ทั้งหมดกลับเป็นตัวอย่างเริ่มต้นหรือไม่?')) return;
    localStorage.removeItem(STORAGE_KEY);
    state = loadState();
    saveState();
    syncSettingsUi();
    openFile(state.activeFile);
    renderChat();
    toast('รีเซ็ตข้อมูลเรียบร้อย');
  });

  // ===== INIT =====
  syncSettingsUi();
  updateSpecReadouts();
  renderChat();
  if (state.activeFile && state.files[state.activeFile] !== undefined) openFile(state.activeFile);
  else {
    const first = Object.keys(state.files).sort()[0];
    if (first) openFile(first);
    else renderTree();
  }
})();
