// Generated from the plugin sources and the approved Pen design. See LICENSE-lucide.txt.
(() => {
  // import-limits.mjs
  var limits = Object.freeze({
    entries: 1024,
    file: 16 * 1024 ** 2,
    bundle: 64 * 1024 ** 2,
    archive: 32 * 1024 ** 2,
    header: 256 * 1024,
    depth: 32,
    rootEntries: 4096
  });

  // client-bridge.mjs
  var channel = "/dsh-skill-manager";
  var mib = 1024 * 1024;
  function failure(code, message, details = {}) {
    return Object.assign(new Error(message), { code, details });
  }
  function unwrap(result) {
    if (result?.ok === true) return result.value;
    const error = result?.error;
    throw failure(error?.code || "INVALID_RESPONSE", error?.message || "技能管理器收到了无效的响应。", error?.details);
  }
  function chooseFile(container, signal) {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const input = container.ownerDocument.createElement("input");
      input.type = "file";
      input.accept = ".md,.skill,.zip";
      input.hidden = true;
      const cleanup = () => {
        input.remove();
        signal.removeEventListener("abort", cancel);
      };
      const finish = (file) => {
        cleanup();
        resolve(file);
      };
      const cancel = () => finish(null);
      input.onchange = () => finish(input.files?.[0] ?? null);
      input.oncancel = cancel;
      signal.addEventListener("abort", cancel, { once: true });
      container.append(input);
      try {
        input.click();
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }
  function fileCollection() {
    const files = [];
    let bytes = 0;
    return {
      files,
      add(file, path) {
        const archive = !path.includes("/") && /\.(?:zip|skill)$/i.test(file.name);
        const limit = archive ? limits.archive : limits.file;
        if (file.size > limit) throw failure("UPLOAD_LIMIT", `“${file.name}”超过 ${limit / mib} MiB 的上传上限。`);
        bytes += file.size;
        if (files.length >= limits.entries || bytes > limits.bundle) {
          throw failure("UPLOAD_LIMIT", `一次最多上传 ${limits.entries} 个文件，总大小上限为 ${limits.bundle / mib} MiB。`);
        }
        files.push({ file, path });
      }
    };
  }
  async function collectEntry(entry, parent, collection, signal) {
    signal.throwIfAborted();
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      collection.add(file, path);
      return;
    }
    const reader = entry.createReader();
    while (true) {
      signal.throwIfAborted();
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const child of batch) await collectEntry(child, path, collection, signal);
    }
  }
  async function collectHandle(handle, parent, collection, signal) {
    signal.throwIfAborted();
    const path = parent ? `${parent}/${handle.name}` : handle.name;
    if (handle.kind === "file") {
      collection.add(await handle.getFile(), path);
      return;
    }
    for await (const child of handle.values()) await collectHandle(child, path, collection, signal);
  }
  async function collectDrop(transfer, signal) {
    const fallback = Array.from(transfer.files || []);
    const roots = Array.from(transfer.items || []).filter((item) => item.kind === "file").map((item) => {
      const entry = item.webkitGetAsEntry?.();
      const handle = !entry && item.getAsFileSystemHandle?.().catch(() => null);
      return { entry, handle, file: item.getAsFile?.() };
    });
    const collection = fileCollection();
    if (!roots.length) {
      for (const file of fallback) collection.add(file, file.webkitRelativePath || file.name);
    } else {
      for (const [index, root] of roots.entries()) {
        if (root.entry) {
          await collectEntry(root.entry, "", collection, signal);
          continue;
        }
        const handle = await root.handle;
        if (handle) {
          await collectHandle(handle, "", collection, signal);
          continue;
        }
        const file = root.file || fallback[index];
        if (!file) throw failure("UNREADABLE_SOURCE", "无法读取拖入的项目，请用文件或文件夹选择器打开。");
        collection.add(file, file.webkitRelativePath || file.name);
      }
    }
    if (!collection.files.length) throw failure("EMPTY_SOURCE", "请拖入技能文档、压缩包或包含 SKILL.md 的文件夹。");
    return collection.files;
  }
  async function fileBase64(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (typeof bytes.toBase64 === "function") return bytes.toBase64();
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 32768) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
    }
    return btoa(chunks.join(""));
  }
  function sourceFields(source) {
    const { type, id } = source;
    const candidate = id ? { id } : {};
    if (type === "upload" || type === "local" && source.uploadId) return { type: "local", uploadId: source.uploadId };
    if (type === "local") return { type, path: source.path };
    if (type === "github") return { type, url: source.url, ...candidate };
    if (type === "tool") return { type, tool: source.tool, scope: source.scope, ...candidate };
    throw failure("INVALID_SOURCE", "请选择有效的技能来源。");
  }
  function createManagerApi(ctx, selection, container, signal) {
    const context = {};
    if (selection.workspaceId) context.workspaceId = selection.workspaceId;
    if (selection.presetId) context.presetId = selection.presetId;
    const creatorDraft = selection.workspaceId ? "/skill-creator 帮我创建一个技能，需求是：" : "/skill-creator 帮我在 DSH 个人技能目录创建一个可跨工作区使用的全局技能，需求是：";
    const uploads = /* @__PURE__ */ new Set();
    const previews = /* @__PURE__ */ new Set();
    const committing = /* @__PURE__ */ new Set();
    let creating = null;
    let attempt = null;
    const call = async (operation, params = {}, cancellable = true, requestSignal = signal) => {
      if (cancellable) requestSignal.throwIfAborted();
      let result;
      try {
        result = await ctx.connection.rpc.call(channel, operation, { ...params, ...context }, cancellable ? requestSignal : void 0);
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw failure("CONNECTION_FAILED", "无法连接到技能管理器，请检查 DSH 连接后重试。");
      }
      return unwrap(result);
    };
    const cancel = async (value) => {
      const token = typeof value === "string" ? value : value?.token;
      if (token && !committing.has(token) && previews.delete(token)) {
        await call("cancel", { token }, false);
      } else if (value?.uploadId && uploads.delete(value.uploadId)) {
        await call("cancel", { uploadId: value.uploadId }, false);
      }
    };
    const release = (resource) => {
      void cancel(resource).catch(() => {
      });
    };
    signal.addEventListener("abort", () => {
      for (const uploadId of uploads) release({ uploadId });
      for (const token of previews) release({ token });
    }, { once: true });
    async function upload(selected) {
      const files = [];
      for (const { path, file } of selected) {
        signal.throwIfAborted();
        files.push({ path, base64: await fileBase64(file) });
      }
      signal.throwIfAborted();
      const { uploadId } = await call("upload", { files }, false);
      uploads.add(uploadId);
      if (signal.aborted) {
        release({ uploadId });
        signal.throwIfAborted();
      }
      return { type: "upload", uploadId, name: selected[0].path.split("/")[0] };
    }
    async function preview(source) {
      signal.throwIfAborted();
      const result = await call("preview", sourceFields(source), false);
      previews.add(result.token);
      if (signal.aborted) {
        release({ token: result.token });
        signal.throwIfAborted();
      }
      return result;
    }
    async function commit({ token, directoryId, enabled, conflict }) {
      signal.throwIfAborted();
      if (committing.has(token)) throw failure("IMPORT_IN_PROGRESS", "正在导入这个技能。");
      committing.add(token);
      try {
        const result = await call("commit", { token, directoryId, ...enabled === void 0 ? {} : { enabled }, ...conflict ? { conflict } : {} }, false);
        previews.delete(token);
        return result;
      } finally {
        committing.delete(token);
        if (signal.aborted) release({ token });
      }
    }
    async function openCreatorDraft() {
      signal.throwIfAborted();
      const navigation = AbortSignal.any([signal, ctx.layout.beginNavigation()]);
      try {
        const input = ctx.conversation.input;
        if (!attempt) {
          const { workspaceId, cwd, agentPreset } = await call("prepareCreator", {}, true, navigation);
          navigation.throwIfAborted();
          if (context.workspaceId && workspaceId !== context.workspaceId || !workspaceId && !cwd || !agentPreset) {
            throw failure("UNKNOWN_TARGET", "无法确定技能创建会话的工作目录或模式。");
          }
          const sessionId = await ctx.sessions.create({ ...workspaceId ? { workspaceId } : { cwd }, agentPreset });
          attempt = { sessionId, initialized: false };
        }
        navigation.throwIfAborted();
        const current = attempt;
        const reference = ctx.sessions.retain(current.sessionId, { source: "controllerOperation" });
        try {
          if (!current.initialized) {
            const result = input.requestDraftInitialization(reference.binding, { prompt: creatorDraft, whenDraftExists: "keep" });
            if (result !== "applied") throw failure("DRAFT_UNAVAILABLE", "未能预填技能创建草稿，请重试。");
            current.initialized = true;
          }
          navigation.throwIfAborted();
          ctx.uiWorkspace.openSession(current.sessionId);
        } finally {
          reference.release();
        }
        attempt = null;
      } catch (error) {
        if (navigation.aborted) navigation.throwIfAborted();
        throw error;
      }
    }
    return {
      list: () => call("list"),
      workspacesWithSkills: () => call("workspacesWithSkills"),
      refresh: () => call("refresh"),
      detail: (id) => call("detail", { id }),
      packageEntries: (id, path = "", offset = 0) => call("packageEntries", { id, path, offset }),
      packageFile: (id, path) => call("packageFile", { id, path }),
      skillEntries: (id, path = "", offset = 0) => call("skillEntries", { id, path, offset }),
      skillFile: (id, path) => call("skillFile", { id, path }),
      setPackageEnabled: (id, enabled) => call("setPackageEnabled", { id, enabled }),
      setEnabled: (id, enabled) => call("setEnabled", { id, enabled }),
      prepareRemoval: async (kind, id) => {
        const plan = await call("prepareRemoval", { kind, id });
        signal.throwIfAborted();
        return plan;
      },
      commitRemoval: (token) => {
        signal.throwIfAborted();
        return call("commitRemoval", { token }, false);
      },
      listRemovals: () => call("listRemovals"),
      restoreRemoval: (id) => {
        signal.throwIfAborted();
        return call("restoreRemoval", { id }, false);
      },
      addDirectory: (path, label) => call("addDirectory", { path, ...label ? { label } : {} }),
      removeDirectory: (id) => call("removeDirectory", { id }),
      openOptions: (id) => call("openOptions", { id }),
      openItem: (id, kind, applicationId) => call("openItem", { id, kind, ...applicationId === void 0 ? {} : { applicationId } }),
      candidates: (source) => call("candidates", sourceFields(source)),
      preview,
      commit,
      cancel,
      async pick(kind) {
        signal.throwIfAborted();
        if (kind === "directory") {
          const path = await ctx.uiWorkspace.pickDirectory();
          return signal.aborted ? null : path;
        }
        if (kind !== "file") throw failure("INVALID_SOURCE", "请选择文件或文件夹。");
        const file = await chooseFile(container, signal);
        if (!file) return null;
        const collection = fileCollection();
        collection.add(file, file.name);
        return upload(collection.files);
      },
      async dropped(transfer) {
        return upload(await collectDrop(transfer, signal));
      },
      openCreatorDraft() {
        creating ??= openCreatorDraft().catch((error) => {
          creating = null;
          throw error;
        });
        return creating;
      }
    };
  }

  // document-link.mjs
  function packageDocumentLink(documentPath, destination) {
    if (!destination || /^(?:[a-z][a-z\d+.-]*:|\/\/)|[\\\u0000-\u001f\u007f]/iu.test(destination)) return;
    const parts = destination.startsWith("/") ? [] : documentPath.split("/").slice(0, -1);
    for (const part of destination.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) return;
        parts.pop();
      } else parts.push(part);
    }
    return parts.length ? parts.join("/") : void 0;
  }

  // icon.svg
  var icon_default = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36" color="%23000" style="color-scheme: light dark; color: light-dark(%23000, %23fff)">%0A  <title>Moon and star grimoire</title>%0A  <g transform="matrix(1 .22 -.27 .94 9.15 2.1)" stroke-linejoin="round" stroke-linecap="round">%0A    <g fill="none" stroke="currentColor">%0A      <path d="M22 1.9c.9.61 1.51 1.46 1.51 3.03v20.18c0 1.43-.8 2.19-2.19 2.19H3.27C1.27 27.3 0 26.49 0 24.55" stroke-width="1.56"/>%0A      <path d="M2.5.5h17.85c1.1 0 1.65.54 1.65 1.6v19.67c0 1.02-.46 1.53-1.49 1.53H2.78c-1.83 0-2.78.88-2.78 1.82V3.3C0 1.72.91.5 2.5.5Z" stroke-width="1.56"/>%0A      <path d="M4.72.55V23.1" stroke-width="1.19"/>%0A      <path d="M.38 5.15h3.92M.2 18.35h4.1" stroke-width="1.02"/>%0A      <path d="m17.82.68 4 4.06m-4.17 18.41 4.23-4.24" stroke-width=".96"/>%0A      <path d="M9.93 6.32c-3.27 2.97-3.47 7.97-.33 10.72 3.13 2.76 8.43 1.82 10.11-2.73-2.63 2-5.72 1.94-7.95-.07-2.14-1.92-2.74-4.85-1.83-7.92Z" stroke-width="1.13"/>%0A    </g>%0A    <g fill="currentColor">%0A      <path d="M15.49 4.77c.7 3.2 1.36 4.02 3.93 4.78-2.66.68-3.33 1.49-3.95 4.53-.59-3.05-1.3-3.82-3.88-4.54 2.57-.71 3.29-1.57 3.9-4.77Z"/>%0A      <path d="M4.29 24.91c3.38-.26 8.8-.2 13.39-.14 1.81.02 2.67-.08 3.37-.49-.26.84-1.38 1.23-3.06 1.23H6.28c-.81 0-1.63-.23-1.99-.6Z"/>%0A    </g>%0A  </g>%0A</svg>%0A';

  // design.mjs
  var designMenus = {
    "add": [
      {
        "action": "local",
        "nodeId": "sm-r5-19",
        "labelId": "sm-r5-17",
        "label": "从本地导入",
        "icon": "upload",
        "descriptionId": "sm-r5-18",
        "description": "Markdown、技能文件夹或压缩包"
      },
      {
        "action": "tool",
        "nodeId": "sm-r5-23",
        "labelId": "sm-r5-21",
        "label": "从其他工具导入",
        "icon": "monitor",
        "descriptionId": "sm-r5-22",
        "description": "Claude Code、Codex 和 Gemini CLI"
      },
      {
        "action": "github",
        "nodeId": "sm-r5-27",
        "labelId": "sm-r5-25",
        "label": "从 GitHub 导入",
        "icon": "git-branch",
        "descriptionId": "sm-r5-26",
        "description": "粘贴仓库链接，或选择公开技能库"
      },
      {
        "action": "agent",
        "nodeId": "sm-r5-32",
        "labelId": "sm-r5-30",
        "label": "让 Agent 创建技能",
        "icon": "bot",
        "descriptionId": "sm-r5-31",
        "description": "在新会话中描述需求，编写技能",
        "separatorBefore": true
      }
    ],
    "sort": [
      {
        "action": "updated",
        "nodeId": "skv-277",
        "labelId": "skv-275",
        "label": "最近更新",
        "icon": "check"
      },
      {
        "action": "az",
        "nodeId": "skv-279",
        "labelId": "skv-278",
        "label": "名称 A–Z",
        "icon": null
      },
      {
        "action": "za",
        "nodeId": "skv-281",
        "labelId": "skv-280",
        "label": "名称 Z–A",
        "icon": null
      }
    ],
    "row": [
      {
        "action": "detail",
        "nodeId": "skv-290",
        "labelId": "skv-289",
        "label": "查看技能详情",
        "icon": "file-text"
      },
      {
        "action": "file",
        "nodeId": "skv-293",
        "labelId": "skv-292",
        "label": "打开说明文件",
        "icon": "arrow-up-right"
      },
      {
        "action": "folder",
        "nodeId": "skv-296",
        "labelId": "skv-295",
        "label": "打开技能目录",
        "icon": "folder-open"
      }
    ]
  };
  var markup = {
    "header": '<header data-pen-id="official-head" class="sm-pen-header"><div data-part="heading"><h1 data-pen-id="sm41" data-part="title">技能管理器</h1><p data-pen-id="sm42" data-part="description">管理本地技能，设置助手可以调用的能力。</p></div><div data-pen-id="sm45" data-part="actions"><button data-pen-id="sm-r5-10" data-part="directories" type="button"><span data-pen-id="sm-r5-8" data-pen-icon="folder-cog" data-size="16" aria-hidden="true"></span><span data-pen-id="sm-r5-9" data-part="directories-label">技能目录</span></button><button data-pen-id="sm-r5-13" data-part="refresh" type="button"><span data-pen-id="sm-r5-11" data-pen-icon="refresh-cw" data-size="16" aria-hidden="true"></span><span data-pen-id="sm-r5-12" data-part="refresh-label">刷新</span></button><div data-pen-id="sm-r5-7" data-part="split"><button data-pen-id="sm-r5-3" data-part="add" type="button"><span data-pen-id="sm-r5-1" data-pen-icon="plus" data-size="16" aria-hidden="true"></span><span data-pen-id="sm-r5-2" data-part="add-label">添加技能</span></button><button data-pen-id="sm-r5-6" data-part="add-menu" type="button" aria-label="展开添加方式" aria-haspopup="menu" aria-expanded="false"><span data-pen-id="sm-r5-4" data-part="divider" aria-hidden="true"></span><span data-pen-id="sm-r5-5" data-pen-icon="chevron-down" data-size="15" aria-hidden="true"></span></button></div></div></header>',
    "row": '<div data-pen-id="sm70" class="sm-pen-row"><button data-part="open" type="button"><span data-pen-id="sm70-tile" data-part="tile"><span data-pen-id="sm70-glyph" data-part="glyph" data-pen-icon="pen-tool" data-size="25" aria-hidden="true"></span></span><span data-part="copy"><span data-pen-id="sm70-title" data-part="title">pen-local-design</span><span data-pen-id="sm70-description" data-part="description">创建和编辑本地画板，检查图层结构并导出预览图。</span></span></button><button data-pen-id="sm70-more" data-part="more" type="button" aria-label="更多操作 · pen-local-design" aria-haspopup="menu"><span data-pen-id="sm70-more-glyph" data-pen-icon="ellipsis" data-size="18" aria-hidden="true"></span></button><button data-pen-id="sm70-switch" data-part="switch" type="button" role="switch" aria-label="已启用 · pen-local-design" aria-checked="true"><span data-pen-id="sm70-thumb" data-part="thumb" aria-hidden="true"></span></button></div>',
    "emptySearch": '<div data-pen-id="skv-224" aria-hidden="true" class="sm-pen-illustration" style="box-sizing:border-box;height:91px;position:relative;width:124px"><div data-pen-id="skv-216" style="background-color:var(--dsw-alias-border-l1, #E3E7EB);border-radius:8px;box-sizing:border-box;height:63px;left:30px;position:absolute;top:12px;width:55px;z-index:0"></div><div data-pen-id="skv-217" style="background-color:var(--dsw-alias-bg-layer-2, #F0F2F4);border-radius:7px;box-sizing:border-box;height:63px;left:38px;position:absolute;top:6px;width:54px;z-index:1"></div><div data-pen-id="skv-218" style="background-color:var(--dsw-alias-border-l2, #CAD0D5);border-radius:1.5px;box-sizing:border-box;height:3px;left:49px;position:absolute;top:21px;width:24px;z-index:2"></div><div data-pen-id="skv-219" style="background-color:var(--dsw-alias-border-l2, #CAD0D5);border-radius:1.5px;box-sizing:border-box;height:3px;left:49px;position:absolute;top:30px;width:20px;z-index:3"></div><div data-pen-id="skv-220" style="background-color:var(--dsw-alias-border-l2, #CAD0D5);border-radius:1.5px;box-sizing:border-box;height:3px;left:49px;position:absolute;top:39px;width:14px;z-index:4"></div><div data-pen-id="skv-222" style="background-color:var(--dsw-alias-bg-layer-2, #F6F7F8);border-radius:16px;border:1px solid var(--dsw-alias-border-l1, #D8DDE1);box-sizing:border-box;height:33px;left:74px;position:absolute;top:40px;width:33px;z-index:5"><div data-pen-id="skv-221" data-pen-icon="search" data-size="18" style="box-sizing:border-box;height:18px;left:7.5px;overflow:visible;position:absolute;top:7.5px;width:18px;z-index:0;color:var(--dsw-alias-label-secondary, #9099A2);display:inline-flex"></div></div><div data-pen-id="skv-223" style="background-color:var(--dsw-alias-border-l1, #E8EBED);border-radius:2px;box-sizing:border-box;height:2px;left:39px;position:absolute;top:84px;width:47px;z-index:6"></div></div>',
    "emptyLibrary": '<div data-pen-id="skv-247" aria-hidden="true" class="sm-pen-illustration" style="box-sizing:border-box;height:91px;position:relative;width:124px"><div data-pen-id="skv-239" style="background-color:var(--dsw-alias-border-l1, #E3E7EB);border-radius:8px;box-sizing:border-box;height:63px;left:30px;position:absolute;top:12px;width:55px;z-index:0"></div><div data-pen-id="skv-240" style="background-color:var(--dsw-alias-bg-layer-2, #F0F2F4);border-radius:7px;box-sizing:border-box;height:63px;left:38px;position:absolute;top:6px;width:54px;z-index:1"></div><div data-pen-id="skv-241" style="background-color:var(--dsw-alias-border-l2, #CAD0D5);border-radius:1.5px;box-sizing:border-box;height:3px;left:49px;position:absolute;top:21px;width:24px;z-index:2"></div><div data-pen-id="skv-242" style="background-color:var(--dsw-alias-border-l2, #CAD0D5);border-radius:1.5px;box-sizing:border-box;height:3px;left:49px;position:absolute;top:30px;width:20px;z-index:3"></div><div data-pen-id="skv-243" style="background-color:var(--dsw-alias-border-l2, #CAD0D5);border-radius:1.5px;box-sizing:border-box;height:3px;left:49px;position:absolute;top:39px;width:14px;z-index:4"></div><div data-pen-id="skv-245" style="background-color:var(--dsw-alias-bg-layer-2, #F6F7F8);border-radius:16px;border:1px solid var(--dsw-alias-border-l1, #D8DDE1);box-sizing:border-box;height:33px;left:74px;position:absolute;top:40px;width:33px;z-index:5"><div data-pen-id="skv-244" data-pen-icon="folder-open" data-size="18" style="box-sizing:border-box;height:18px;left:7.5px;overflow:visible;position:absolute;top:7.5px;width:18px;z-index:0;color:var(--dsw-alias-label-secondary, #9099A2);display:inline-flex"></div></div><div data-pen-id="skv-246" style="background-color:var(--dsw-alias-border-l1, #E8EBED);border-radius:2px;box-sizing:border-box;height:2px;left:39px;position:absolute;top:84px;width:47px;z-index:6"></div></div>'
  };
  var appearances = {
    "pen-local-design": {
      "icon": "pen-tool",
      "color": "#3875D6"
    },
    "agent-reach": {
      "icon": "globe",
      "color": "#238578"
    },
    "office": {
      "icon": "files",
      "color": "#4971B4"
    },
    "archify": {
      "icon": "workflow",
      "color": "#7761AD"
    },
    "html2pptx": {
      "icon": "presentation",
      "color": "#BD713E"
    },
    "trip-planner": {
      "icon": "map",
      "color": "#5E8061"
    }
  };
  var textGroups = [
    ["技能管理器", "sm41"],
    ["管理本地技能，设置助手可以调用的能力。", "sm42"],
    ["技能目录", "sm-r5-9", "sm-r5-512", "sm-r5-605"],
    ["刷新", "sm-r5-12"],
    ["添加技能", "sm-r5-2"],
    ["pen-local-design", "sm70-title"],
    ["创建和编辑本地画板，检查图层结构并导出预览图。", "sm70-description"],
    ["从本地导入", "sm-r5-17", "sm-r5-93"],
    ["Markdown、技能文件夹或压缩包", "sm-r5-18"],
    ["从其他工具导入", "sm-r5-21", "sm-r5-346"],
    ["Claude Code、Codex 和 Gemini CLI", "sm-r5-22"],
    ["从 GitHub 导入", "sm-r5-25", "sm-r5-476"],
    ["粘贴仓库链接，或选择公开技能库", "sm-r5-26"],
    ["让 Agent 创建技能", "sm-r5-30"],
    ["在新会话中描述需求，编写技能", "sm-r5-31"],
    ["最近更新", "skv-275"],
    ["名称 A–Z", "skv-278"],
    ["名称 Z–A", "skv-280"],
    ["查看技能详情", "skv-289"],
    ["打开说明文件", "skv-292"],
    ["打开技能目录", "skv-295"],
    ["刷新中", "sm-r5-60"],
    ["正在扫描技能目录…", "sm-r5-63"],
    ["搜索结果", "skv-199"],
    ["试试其他关键词，或清除搜索查看全部技能。", "skv-226"],
    ["还没有本地技能", "skv-248"],
    ["导入已有技能，或让 Agent 帮你创建第一个技能。", "skv-249"],
    ["返回技能列表", "skv-301"],
    ["文件位置", "skv-316"],
    ["使用说明", "skv-324"],
    ["撤销", "skv-358"],
    ["将技能文件或文件夹拖到这里", "sm-r5-76"],
    ["选择文件", "sm-r5-77"],
    ["选择文件夹", "sm-r5-79", "sm-r5-664"],
    ["Markdown", "sm-r5-82"],
    ["单个 .md 文件，YAML 文件头含 name 和 description。", "sm-r5-83"],
    ["技能文件夹", "sm-r5-84"],
    ["压缩包", "sm-r5-86"],
    ["取消", "sm-r5-89", "sm-r5-670"],
    ["预览导入", "sm-r5-91", "sm-r5-433"],
    ["确认导入", "sm-r5-125", "sm-r5-123"],
    ["这个文件夹中的技能说明和配套文件将一起导入。", "sm-r5-126"],
    ["重新选择", "sm-r5-103", "sm-r5-289"],
    ["技能名称", "sm-r5-106"],
    ["描述", "sm-r5-108"],
    ["保存到", "sm-r5-111"],
    ["导入后启用", "sm-r5-117"],
    ["导入技能", "skv-424", "skv-503"],
    ["已存在同名技能", "skv-492"],
    ["替换会覆盖该目录中的现有文件。", "skv-494"],
    ["确认替换", "skv-501"],
    ["请核对 Markdown 文件中的技能信息，再选择保存位置。", "sm-r5-159"],
    ["预览技能包", "sm-r5-192"],
    ["导入时将保留技能说明和配套文件的目录结构。", "sm-r5-193"],
    ["压缩包内容", "sm-r5-186"],
    ["核对信息", "sm-r5-190"],
    ["解包后，技能说明和配套文件将保存到同一目录。", "sm-r5-226"],
    ["检查技能文件", "sm-r5-293"],
    ["重新检查", "sm-r5-291"],
    ["选择一个工具目录，查看其中的技能。", "sm-r5-347"],
    ["目录范围", "sm-r5-338"],
    ["个人目录", "sm-r5-333"],
    ["当前项目", "sm-r5-336"],
    ["已纳入扫描", "sm-r5-320"],
    ["查看技能", "sm-r5-344", "sm-r5-474"],
    ["以下路径均相对于当前项目根目录。", "sm-r5-389"],
    ["从其他工具导入 · 选择技能", "sm-r5-436"],
    ["目录中的技能", "sm-r5-423"],
    ["已在技能库", "sm-r5-410"],
    ["默认保存到", "sm-r5-426"],
    ["，可在确认时更改。", "sm-r5-428"],
    ["上一步", "sm-r5-431"],
    ["粘贴公开仓库或技能子目录链接，也可以从下方选择仓库。", "sm-r5-477"],
    ["来源链接", "sm-r5-463"],
    ["https://github.com/anthropics/skills", "sm-r5-465"],
    ["常用仓库", "sm-r5-467"],
    ["浏览 skills.sh 目录", "sm-r5-468"],
    ["从 GitHub 导入 · 选择技能", "sm-r5-525"],
    ["公开仓库", "sm-r5-503"],
    ["搜索技能名称或路径", "sm-r5-506"],
    ["最近浏览", "sm-r5-509"],
    ["所选技能子目录将从 GitHub 复制到下方位置。", "sm-r5-591"],
    ["添加自定义目录后，DSH 会扫描其中的技能。", "sm-r5-606"],
    ["添加目录", "sm-r5-608", "sm-r5-674", "sm-r5-672"],
    ["导入存放目录", "sm-r5-611"],
    ["目录名称", "sm-r5-599"],
    ["路径", "sm-r5-600"],
    ["来源", "sm-r5-601"],
    ["操作", "sm-r5-602"],
    ["自动发现的目录", "sm-r5-639"],
    ["项目路径相对于当前项目的根目录。", "sm-r5-640"],
    ["只读", "sm-r5-642"],
    ["选择文件夹，或直接输入目录路径。", "sm-r5-675"],
    ["目录路径", "sm-r5-660"],
    ["名称（可选）", "sm-r5-666"],
    ["移除目录？", "sm-r5-694"],
    ["DSH 将停止扫描此目录。已有技能文件会保留在原处。", "sm-r5-688"],
    ["移除目录", "sm-r5-692"]
  ];
  var glyphs = {
    "folder-cog": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M2.258 1.375q-.547 .113-.957 .508-.406 .39-.567 .918-.046 .16-.046 .398-.016 .305-.032 1.297l.016 6.817q0 .785 .031 1.023 .016 .16 .067 .289l.031 .063q.176 .511 .613 .863 .441 .351 .969 .433 .16 .016 2.402 .016l2.238-.016 .114-.046q.094-.051 .191-.129 .098-.082 .137-.161 .039-.082 .055-.207 .031-.226-.075-.418-.101-.191-.308-.304l-.129-.047-4.512-.016-.113-.047q-.094-.05-.192-.144-.093-.098-.144-.192l-.031-.097v-9.008l.047-.113q.144-.321 .496-.368 .129-.031 1.441-.031 1.313 0 1.426 .016 .222 .047 .332 .16 .113 .113 .328 .504 .219 .391 .312 .519 .227 .305 .563 .512 .336 .207 .703 .274 .129 .015 2.887 .015 2.762 0 2.89 .031 .352 .047 .497 .368l.046 .113 .016 1.266q.016 1.261 .039 1.336 .024 .07 .094 .16 .074 .086 .14 .133 .208 .144 .446 .128 .242-.015 .418-.191 .144-.145 .176-.352 .031-.113 .031-1.23 0-1.121-.031-1.297-.047-.465-.289-.848-.239-.386-.626-.625-.238-.16-.574-.257l-.16-.047-5.808-.016-.145-.062q-.125-.067-.184-.129-.054-.067-.281-.473-.223-.406-.351-.566-.176-.243-.457-.426-.278-.184-.614-.281-.113-.032-.351-.032l-1.426-.015h-1.391q-.273 .015-.398 .031zM10.77 8.91q-.067 .02-.161 .082-.195 .113-.257 .328-.063 .215 0 .442l.046 .109-.14 .113q-.145 .114-.258 .274l-.129 .14-.109-.046q-.114-.032-.242-.032-.207 0-.375 .129-.168 .125-.235 .321-.078 .238 .016 .472 .097 .231 .32 .344l.098 .047v.734l-.129 .082q-.223 .11-.305 .352-.078 .238 .008 .472 .09 .231 .328 .344 .113 .047 .258 .055 .144 .008 .258-.024l.109-.046 .113 .14q.114 .145 .274 .258l.14 .129-.046 .109q-.114 .336 .086 .61 .203 .273 .539 .273 .191 0 .359-.094 .168-.097 .246-.273l.051-.098h.734l.047 .098q.113 .238 .352 .328 .242 .086 .488 0 .25-.09 .363-.328 .047-.113 .055-.258 .008-.144-.024-.258l-.046-.109 .14-.129q.16-.113 .274-.258l.113-.14 .109 .046q.336 .114 .61-.085 .273-.204 .273-.54 0-.191-.097-.359-.094-.168-.27-.23l-.098-.051v-.75l.098-.047q.223-.113 .316-.344 .098-.234 .02-.472-.066-.196-.234-.321-.168-.129-.375-.129-.129 0-.243 .032l-.109 .046-.129-.14q-.113-.16-.258-.274l-.14-.113 .046-.109q.063-.227-.003-.442-.063-.215-.254-.328-.11-.062-.184-.086-.07-.027-.184-.027-.113 0-.16 .016-.047 .015-.144 .05-.207 .11-.305 .321l-.047 .078h-.734l-.051-.078q-.094-.211-.301-.321-.097-.05-.144-.058-.047-.008-.16-.008-.145 0-.207 .031zM12.289 10.703q.109 .016 .277 .098 .168 .078 .282 .176 .16 .128 .289 .336 .129 .207 .16 .398 .031 .113 .031 .289 0 .305-.113 .543-.192 .402-.543 .609-.352 .207-.762 .184-.406-.023-.742-.297-.16-.129-.297-.336-.137-.207-.168-.414-.031-.113-.031-.289 0-.305 .113-.543 .207-.449 .641-.656 .383-.176 .863-.098z"
        }
      ]
    },
    "refresh-cw": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M7.504 1.359q-1.281 .098-2.434 .657-1.086 .527-1.902 1.394-.816 .863-1.297 1.965-.254 .625-.398 1.297-.145 .672-.129 1.265 0 .223 .039 .321 .043 .094 .152 .207 .113 .109 .207 .152 .098 .039 .258 .039 .16 0 .254-.039 .098-.043 .219-.152 .121-.113 .16-.274 .039-.16 .039-.449 .016-.351 .109-.82 .098-.473 .258-.86 .481-1.246 1.504-2.117 1.023-.875 2.336-1.16 .352-.082 .832-.105 .48-.024 .863 .023 2.02 .207 3.555 1.695l.254 .258h-.848q-.847 0-.976 .031-.286 .032-.438 .266-.152 .231-.113 .496 .039 .262 .281 .422l.016 .016q.093 .066 .176 .082 .128 .015 .496 .031l3.199-.016 .113-.047q.207-.097 .32-.32l.047-.082v-3.726l-.047-.098q-.113-.191-.32-.305-.066-.031-.113-.047-.047-.015-.176-.015-.129 0-.176 .015-.047 .016-.113 .047-.207 .114-.32 .305l-.047 .098v1.918l-.321-.301q-.414-.418-.824-.711-.406-.297-.902-.555-1.266-.672-2.723-.801-.176-.015-.543-.015-.367 0-.527 .015zM13.824 7.359q-.129 .047-.25 .145-.117 .098-.168 .207-.047 .066-.047 .176l-.062 .625q-.051 .754-.352 1.472-.547 1.36-1.691 2.243-1.141 .878-2.566 1.07-.848 .094-1.719-.067-.871-.16-1.641-.558-.832-.449-1.586-1.184l-.125-.144h.863q.575 0 .766-.016 .258-.015 .352-.047 .097-.035 .195-.144 .254-.258 .191-.594-.062-.336-.398-.496l-.098-.031h-3.664l-.097 .047q-.223 .097-.336 .32l-.047 .082v3.726l.047 .098q.05 .078 .144 .176 .098 .094 .184 .144 .09 .047 .281 .047 .191 0 .277-.047 .09-.05 .184-.144 .098-.098 .148-.176l.047-.098v-1.918l.289 .286q.285 .273 .496 .449 1.567 1.312 3.664 1.601 .239 .032 .727 .039 .488 .008 .742-.007 1.586-.145 2.946-.977 1.312-.832 2.144-2.144 .832-1.344 .977-2.946 .031-.254 .015-.511 0-.223-.043-.317-.039-.098-.132-.211-.192-.176-.45-.191-.16 0-.207 .015z"
        }
      ]
    },
    "plus": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M7.887 2.687q-.11 .016-.199 .059-.086 .039-.176 .145-.086 .101-.129 .191-.039 .086-.039 .375v3.887h-4.192l-.097 .047q-.254 .129-.344 .386-.086 .254 .008 .496 .066 .11 .16 .207 .098 .094 .191 .137 .098 .039 .387 .039h3.887v3.887q0 .289 .039 .387 .043 .093 .137 .191 .097 .094 .214 .152 .122 .055 .266 .055 .145 0 .262-.055 .121-.058 .215-.152 .097-.098 .136-.191 .043-.098 .043-.387v-3.887h3.887q.289 0 .383-.039 .097-.043 .191-.137 .098-.097 .153-.214 .058-.121 .058-.266 0-.145-.047-.273-.113-.223-.336-.336l-.097-.047h-4.192v-3.871q0-.305-.031-.368-.082-.226-.289-.343-.207-.121-.449-.075z"
        }
      ]
    },
    "chevron-down": {
      "viewBox": "0 0 15 15",
      "paths": [
        {
          "d": "M3.585 5.024q-.271 .092-.406 .33-.044 .092-.044 .271 0 .179 .051 .278 .055 .096 1.996 2.04 1.944 1.941 2.04 1.996 .099 .051 .278 .051 .179 0 .275-.051 .099-.055 2.039-1.996 1.945-1.944 1.996-2.04 .055-.099 .055-.278 0-.179-.044-.271-.106-.179-.3-.286-.062-.029-.106-.044-.044-.014-.165-.014-.121 0-.165 .014-.044 .015-.121 .044-.106 .063-1.783 1.744l-1.681 1.677-3.029-3.014q-.333-.315-.45-.407-.092-.058-.212-.058h-.03q-.15 0-.194 .014z"
        }
      ]
    },
    "pen-tool": {
      "viewBox": "0 0 25 25",
      "paths": [
        {
          "d": "M2.899 1.074q-.598 .049-1.062 .427-.464 .373-.659 .922-.177 .476-.128 .928 .049 .201 1.788 6.866 1.74 6.659 1.813 6.861 .177 .421 .561 .763 .391 .335 .861 .457 .226 .08 3.027 .629l2.802 .549v.324q0 .702 .397 1.227 .103 .146 1.074 1.098 .775 .775 1.037 .989 .263 .214 .562 .311 .177 .049 .287 .061 .116 .013 .366 .013 .25 0 .36-.013 .116-.012 .287-.061 .25-.073 .488-.238 .238-.164 3.278-3.198 3.039-3.04 3.174-3.253 .14-.214 .213-.464 .049-.171 .061-.281 .013-.116 .013-.366 0-.25-.013-.36-.012-.116-.061-.287-.097-.33-.335-.616-.238-.287-1.062-1.111l-1.001-1.001-.299-.122q-.275-.128-.464-.177-.189-.049-.464-.049h-.324l-.549-2.802q-.58-2.826-.629-3.027-.122-.47-.463-.855-.336-.39-.757-.567-.226-.073-6.879-1.813-6.647-1.739-6.799-1.764l-.226-.024q-.049 0-.275 .024zM11.377 5.298q4.895 1.275 4.907 1.288 .019 .012 .666 3.314l.677 3.302-4.425 4.425-3.302-.678q-3.302-.646-3.314-.659-.012-.018-1.477-5.566-1.459-5.548-1.447-5.56 .012-.013 2.49 2.459l2.472 2.503-.073 .25q-.128 .299-.165 .488-.036 .183-.036 .611 .024 .378 .036 .5 .012 .122 .061 .324 .202 .653 .623 1.165 .427 .513 1.007 .788 .5 .25 1.062 .311 .561 .061 1.135-.098 .574-.164 1.026-.488 .702-.525 1.025-1.288 .324-.763 .22-1.599-.098-.842-.592-1.514-.702-.927-1.88-1.178-.421-.073-.91-.036-.488 .036-.891 .213l-.146 .049-4.975-4.974zM11.7 10.449q.202 .025 .397 .202 .202 .177 .287 .366 .092 .183 .104 .421 .012 .238-.061 .415-.202 .397-.58 .562-.372 .158-.745 .012-.274-.104-.476-.354-.201-.25-.201-.623 0-.299 .146-.537 .153-.238 .403-.36 .128-.079 .287-.116 .165-.037 .262-.012zM18.549 18.549l-2.924 2.899-1.648-1.648 5.823-5.823 1.648 1.648z"
        }
      ]
    },
    "ellipsis": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M3.564 7.523q-.343 .018-.646 .233-.435 .29-.589 .769-.149 .475 .009 .954 .162 .475 .598 .782 .338 .233 .808 .233 .325 0 .567-.097 .242-.101 .483-.342 .247-.246 .343-.488 .101-.242 .101-.567 0-.325-.101-.567-.096-.242-.329-.479-.198-.198-.378-.286-.396-.197-.866-.145zM8.837 7.523q-.268 .018-.483 .128-.308 .145-.514 .404-.207 .259-.299 .567-.035 .145-.035 .378 0 .233 .035 .378 .11 .395 .396 .685 .29 .286 .685 .396 .145 .035 .378 .035 .233 0 .378-.035 .395-.11 .681-.396 .29-.29 .4-.685 .035-.145 .035-.378 0-.233-.035-.378-.092-.308-.299-.567-.206-.259-.514-.404-.338-.18-.809-.128zM14.076 7.523q-.506 .036-.901 .431-.215 .237-.317 .479-.096 .242-.096 .567 0 .325 .096 .576 .102 .25 .343 .487 .246 .233 .488 .334 .242 .097 .567 .097 .47 0 .809-.233 .435-.307 .593-.782 .162-.479 .009-.954-.15-.479-.594-.773-.439-.299-.997-.229z"
        }
      ]
    },
    "upload": {
      "viewBox": "0 0 19 19",
      "paths": [
        {
          "d": "M9.236 1.614q-.098 .037-.186 .107-.083 .065-2.115 2.097-1.387 1.368-1.721 1.73-.329 .362-.39 .454-.148 .325-.018 .631 .134 .302 .436 .436 .306 .13 .631-.018 .092-.042 .338-.279 .251-.236 1.16-1.127l1.35-1.35v7.807l.055 .116q.061 .093 .172 .209 .116 .111 .218 .172 .107 .055 .334 .055 .227 0 .329-.055 .107-.061 .218-.172 .116-.116 .177-.209l.055-.116v-7.807l1.35 1.35q.909 .891 1.155 1.127 .251 .237 .343 .279 .325 .148 .627 .018 .306-.134 .436-.436 .134-.306-.014-.631-.06-.092-.404-.454-.338-.362-1.744-1.768-2.073-2.068-2.18-2.115-.102-.051-.311-.069-.209-.019-.301 .018zM2.166 11.114q-.343 .116-.515 .418l-.055 .116 .018 3.534q0 .32 .037 .418 .191 .663 .636 1.113 .45 .445 1.113 .636 .116 .037 .97 .037l5.13 .018 5.13-.018q.854 0 .97-.037 .663-.191 1.109-.636 .45-.45 .64-1.113 .037-.098 .037-.418l.018-3.534-.055-.116q-.135-.228-.381-.362-.079-.037-.134-.056-.056-.018-.209-.018-.153 0-.209 .018-.055 .019-.134 .056-.246 .134-.381 .362l-.055 .116-.019 3.572-.055 .134q-.191 .376-.59 .455-.134 .037-5.682 .037-5.548 0-5.682-.037-.399-.079-.589-.455l-.056-.134-.019-3.572-.055-.116q-.135-.246-.381-.362-.116-.056-.306-.065-.19-.009-.246 .009z"
        }
      ]
    },
    "monitor": {
      "viewBox": "0 0 19 19",
      "paths": [
        {
          "d": "M2.681 1.633q-.649 .134-1.136 .603-.483 .464-.673 1.09-.037 .19-.056 .436-.018 .325-.037 1.252l.019 6.29q0 .743 .037 .988 .019 .172 .079 .344l.018 .055q.191 .515 .58 .886 .39 .367 .9 .538l.019 .019q.19 .06 .361 .079 .209 .018 .854 .037h5.075v1.596h-2.603l-.116 .055q-.301 .153-.408 .46-.102 .301 .01 .589 .078 .13 .19 .246 .116 .111 .227 .162 .116 .046 .552 .046h2.927 2.927q.436 0 .547-.046 .116-.051 .228-.162 .116-.116 .181-.256 .069-.143 .069-.315 0-.172-.055-.325-.135-.264-.399-.399l-.116-.055h-2.603v-1.596h5.075q.645-.019 .854-.037 .171-.019 .361-.079l.019-.019q.51-.171 .9-.538 .39-.371 .58-.886l.018-.055q.061-.172 .079-.344 .037-.245 .037-.969l.019-6.309q-.019-.927-.037-1.252-.019-.246-.056-.436-.19-.645-.687-1.099-.491-.46-1.141-.594-.148-.037-1.099-.037h-5.72-5.663q-.988 .018-1.137 .037zM15.962 3.191q.417 .056 .589 .436l.056 .135v8.322l-.056 .134q-.153 .283-.441 .399l-.13 .037h-12.96l-.13-.037q-.288-.116-.441-.399l-.055-.134v-8.322l.055-.135q.079-.171 .228-.292 .153-.125 .315-.153 .162-.028 6.489-.028 6.328 0 6.481 .037z"
        }
      ]
    },
    "git-branch": {
      "viewBox": "0 0 19 19",
      "paths": [
        {
          "d": "M4.541 1.614q-.343 .116-.515 .418l-.055 .116v9.022l-.228 .079q-.686 .227-1.201 .733-.51 .501-.756 1.164-.116 .306-.153 .515-.037 .209-.037 .589 0 .38 .037 .589 .037 .209 .153 .515 .227 .645 .719 1.141 .496 .492 1.141 .719 .306 .116 .515 .153 .209 .037 .589 .037 .38 0 .589-.037 .209-.037 .515-.153 .663-.246 1.174-.779 .515-.534 .723-1.215l.079-.209 .13-.019q1.178-.116 2.282-.589 1.958-.835 3.238-2.574 1.285-1.74 1.512-3.869l.019-.13 .209-.079q.681-.209 1.215-.719 .533-.515 .779-1.178 .116-.306 .153-.515 .037-.209 .037-.589 0-.38-.037-.589-.037-.209-.153-.515-.246-.645-.761-1.155-.51-.515-1.178-.724-.283-.097-.482-.134-.2-.037-.543-.037-.343 0-.543 .037-.199 .037-.482 .134-.668 .209-1.183 .724-.51 .51-.756 1.155-.116 .306-.153 .515-.037 .209-.037 .589 0 .38 .037 .589 .037 .209 .153 .515 .246 .663 .77 1.178 .524 .51 1.187 .719l.172 .056v.116q-.018 .153-.079 .436-.246 1.234-.951 2.282-.7 1.044-1.735 1.749-1.034 .7-2.273 .946-.282 .061-.436 .079h-.134l-.056-.172q-.227-.686-.76-1.215-.529-.533-1.234-.779l-.228-.079v-9.022l-.055-.116q-.135-.246-.381-.362-.116-.056-.306-.065-.19-.009-.246 .009zM14.649 3.21q.38 .097 .71 .431 .334 .33 .431 .71 .037 .172 .037 .399 0 .227-.037 .38-.097 .399-.413 .724-.311 .32-.728 .436-.153 .037-.399 .037-.246 0-.399-.037-.417-.116-.733-.436-.311-.325-.408-.724-.037-.153-.037-.38 0-.227 .037-.399 .079-.306 .306-.589 .227-.283 .552-.436 .473-.246 1.081-.116zM5.149 12.71q.38 .097 .71 .431 .334 .33 .431 .71 .037 .172 .037 .399 0 .227-.037 .38-.097 .399-.413 .724-.311 .32-.728 .436-.153 .037-.399 .037-.246 0-.399-.037-.417-.116-.733-.436-.311-.325-.408-.724-.037-.153-.037-.38 0-.227 .037-.399 .079-.306 .306-.589 .227-.283 .552-.436 .473-.246 1.081-.116z"
        }
      ]
    },
    "bot": {
      "viewBox": "0 0 19 19",
      "paths": [
        {
          "d": "M6.137 2.394q-.19 .055-.362 .227-.227 .209-.236 .505-.01 .293 .171 .525 .181 .227 .483 .301 .134 .019 1.331 .019h1.197v1.558h-1.939q-1.499 0-1.967 .019-.464 .018-.673 .074-.589 .172-1.016 .571-.426 .399-.616 .969-.098 .269-.116 .543-.019 .274-.019 1.303v1.271h-.473q-.362 .019-.45 .028-.084 .009-.181 .065-.32 .135-.436 .459-.111 .32 .037 .627 .06 .092 .162 .19 .107 .092 .209 .144 .107 .046 .19 .055 .088 .009 .45 .028h.492v2.431q.019 .227 .037 .399 .135 .607 .515 1.067 .38 .454 .951 .681 .209 .079 .417 .135 .172 .018 .873 .037h4.332 4.333q.7-.019 .872-.056 .723-.134 1.224-.635 .506-.506 .659-1.229 .019-.172 .037-.399v-2.431h.492q.362-.019 .445-.028 .088-.009 .19-.055 .107-.052 .209-.144 .107-.098 .153-.19 .051-.098 .07-.246 .055-.269-.07-.497-.121-.227-.385-.361-.097-.038-.185-.047-.084-.009-.446-.028h-.473v-1.271q0-1.029-.018-1.303-.019-.274-.116-.543-.191-.57-.617-.969-.427-.399-1.016-.571-.209-.056-.678-.074-.463-.019-1.962-.019h-1.939v-1.252q0-.914 0-1.104 0-.19-.037-.283-.116-.288-.399-.441l-.134-.055-1.749-.019q-1.73 0-1.823 .019zM14.593 7.199q.283 .153 .399 .441 .037 .093 .037 .529v6.308l-.074 .116q-.134 .246-.362 .381l-.116 .055h-9.954l-.116-.055q-.228-.135-.362-.381l-.074-.116v-6.29q0-.454 .037-.547 .079-.172 .227-.316 .153-.143 .325-.18 .116-.019 4.996-.019l4.903 .019zM6.935 9.519q-.172 .037-.325 .18-.148 .144-.227 .316-.037 .093-.037 .246 0 .153 0 .853v.988l.055 .116q.061 .093 .172 .209 .116 .111 .218 .172 .107 .055 .334 .055 .227 0 .329-.055 .107-.061 .218-.172 .116-.116 .177-.209l.055-.116v-.988q0-.7 0-.853 0-.153-.037-.246-.116-.269-.371-.408-.255-.144-.561-.088zM11.685 9.519q-.172 .037-.325 .18-.148 .144-.227 .316-.037 .093-.037 .246 0 .153 0 .853v.988l.055 .116q.061 .093 .172 .209 .116 .111 .218 .172 .107 .055 .334 .055 .227 0 .329-.055 .107-.061 .218-.172 .116-.116 .177-.209l.055-.116v-.988q0-.7 0-.853 0-.153-.037-.246-.116-.269-.371-.408-.255-.144-.561-.088z"
        }
      ]
    },
    "check": {
      "viewBox": "0 0 15 15",
      "paths": [
        {
          "d": "M12.301 3.164q-.077 .015-.139 .062-.059 .044-3.296 3.285l-3.241 3.223-1.381-1.381q-1.38-1.377-1.479-1.421-.095-.047-.238-.047-.143 0-.249 .04-.103 .037-.202 .121-.095 .08-.142 .183-.03 .077-.037 .121-.007 .044-.007 .15v.044q-.015 .121 .044 .212 .077 .118 .391 .432 .209 .228 1.037 1.052l1.604 1.589q.3 .286 .417 .362 .077 .059 .198 .044l.103 .015q.077 0 .15-.029 .091-.077 .344-.308 .256-.234 .857-.817l2.446-2.446q2.234-2.248 2.893-2.908 .66-.662 .692-.736 .044-.091 .044-.256 0-.106-.007-.15-.007-.044-.037-.121-.047-.088-.146-.176-.095-.091-.194-.128-.095-.04-.224-.04-.128 0-.201 .029z"
        }
      ]
    },
    "file-text": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M3.809 .687q-.672 .047-1.168 .512-.496 .465-.61 1.137-.031 .191-.031 5.664 0 5.473 .031 5.664 .114 .609 .535 1.059 .426 .445 1.036 .574 .125 .016 .765 .031h3.633 3.633q.64-.015 .765-.031 .61-.129 1.032-.574 .426-.45 .539-1.059 .031-.191 .031-4.344 0-4.152-.031-4.343-.098-.594-.465-1.055-.129-.16-1.426-1.457-1.023-1.008-1.265-1.223-.239-.219-.477-.332-.352-.176-.77-.223-.16-.031-2.847-.031-2.688 0-2.91 .031zM8.672 3.457v1.453l.047 .16q.097 .258 .281 .465 .184 .207 .406 .32 .16 .082 .258 .098 .145 .031 .465 .047h2.527v6.992q0 .496-.043 .594-.039 .094-.136 .199-.094 .102-.188 .153l-.113 .046h-8.352l-.113-.046q-.094-.051-.191-.153-.094-.105-.137-.199-.039-.098-.039-.801v-4.785-4.785q0-.703 .031-.781 .066-.145 .191-.266 .129-.121 .274-.152 .098-.016 2.449-.016h2.367zM11.199 3.473l1.184 1.183h-2.383v-1.183q0-1.184 0-1.2zM5.121 5.375q-.211 .066-.332 .242-.117 .176-.117 .383 0 .273 .207 .48 .098 .094 .176 .129 .082 .032 .289 .047 .144 0 .656 0 .512 0 .656 0 .207-.015 .285-.047 .082-.035 .18-.129 .207-.207 .207-.48 0-.273-.191-.465-.082-.078-.192-.144l-.097-.047h-.832q-.832 0-.895 .031zM5.168 8.016q-.16 .047-.305 .191-.191 .176-.199 .426-.008 .246 .145 .441 .152 .192 .406 .239 .113 .031 2.785 .031 2.672 0 2.785-.031 .27-.047 .422-.27 .152-.227 .106-.5-.016-.109-.059-.188-.039-.082-.129-.16-.086-.082-.18-.132l-.113-.047-2.785-.016q-2.801 0-2.879 .016zM5.23 10.672q-.335 .062-.488 .367-.148 .305-.008 .609 .051 .079 .137 .161 .09 .078 .184 .129l.113 .046h5.664l.113-.046q.094-.051 .18-.129 .09-.082 .129-.161 .043-.082 .059-.207 .046-.226-.059-.418-.102-.191-.324-.304l-.114-.047h-2.753q-2.735 0-2.833 0z"
        }
      ]
    },
    "arrow-up-right": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M4.512 4.016q-.16 .046-.297 .175-.137 .129-.184 .289-.062 .223 .032 .45 .097 .222 .289 .336 .097 .031 .222 .046 .196 .016 .754 .032h4.383l-2.801 2.801q-1.887 1.886-2.351 2.367-.461 .48-.496 .543-.125 .273-.016 .531 .113 .254 .367 .367 .258 .11 .531-.015 .063-.036 .543-.497 .481-.464 2.368-2.351l2.8-2.801v2.527q0 2.543 .032 2.641 .031 .207 .175 .336 .227 .223 .528 .199 .304-.023 .48-.281l.031-.031q.051-.063 .067-.207 .015-.176 .031-.785v-6.145l-.047-.109q-.031-.129-.144-.243-.114-.113-.243-.144l-.109-.047h-3.441q-3.422 0-3.504 .016z"
        }
      ]
    },
    "folder-open": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M2.258 1.375q-.547 .113-.957 .508-.406 .39-.567 .918-.046 .16-.046 .398-.016 .305-.032 1.297l.016 6.817q0 .785 .031 1.023 .016 .16 .067 .289l.031 .063q.176 .511 .613 .863 .441 .351 .969 .433 .16 .016 5.203 .016l5.039-.016 .176-.046q.336-.083 .625-.274 .222-.16 .43-.414 .207-.258 .304-.496 .031-.098 .559-2.106 .527-2.007 .578-2.265 .062-.305 .016-.649-.047-.343-.192-.636-.144-.297-.41-.543-.262-.25-.566-.379l-.145-.063v-.547q-.016-.398-.023-.5-.008-.105-.039-.234-.161-.559-.547-.93-.192-.191-.399-.3-.207-.114-.496-.211-.113-.032-.418-.032l-3.695-.031q-.399 0-.527-.031-.094-.016-.161-.067l-.031-.031q-.078-.047-.129-.109-.047-.067-.222-.32-.481-.708-.672-.899-.289-.269-.657-.398h-.015q-.176-.082-.289-.098-.16-.031-.512-.031h-1.184-1.343q-.274 .015-.383 .031zM5.535 2.719q.129 .066 .207 .148 .082 .078 .258 .348 .496 .754 .672 .914 .449 .398 1.008 .496 .144 .031 2.215 .031 2.074 0 2.199 .024 .129 .023 .207 .066 .082 .039 .168 .129 .09 .086 .129 .168 .043 .078 .05 .152 .008 .071 .008 .371v.434l-6.785 .016-.16 .031q-.398 .113-.727 .363-.328 .246-.504 .567-.097 .175-.593 1.128-.496 .95-.52 1.032-.023 .078-.023 .207 0 .129 .039 .234 .043 .102 .137 .207 .097 .102 .191 .153 .082 .031 .129 .039 .047 .007 .16 .007 .176 0 .285-.046 .113-.051 .184-.137 .074-.09 .203-.344 .113-.191 .433-.809 .321-.617 .43-.808 .145-.254 .215-.332 .074-.082 .203-.133l.11-.031h7.472l.098 .047q.094 .066 .191 .171 .098 .102 .137 .215 .039 .11 .031 .246-.008 .137-.527 2.168-.52 2.032-.586 2.129-.109 .223-.336 .305-.078 .031-.719 .031h-9.281l-.109-.031q-.243-.098-.371-.336l-.047-.113v-9.008l.047-.113q.066-.145 .191-.246 .129-.106 .289-.122 .113-.015 1.488-.015h1.395z"
        }
      ]
    },
    "search": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M7.721 1.512q-.053 .017-.303 .035-.738 .092-1.494 .373-.756 .277-1.406 .708-.506 .343-.963 .787-.457 .439-.8 .905-.83 1.186-1.116 2.61-.075 .361-.101 .593-.026 .233-.026 .739 0 .558 .035 .874 .035 .312 .162 .765 .251 .971 .774 1.846 .523 .87 1.244 1.52 .523 .466 1.05 .774 .532 .307 1.182 .558 1.367 .505 2.852 .378 1.485-.128 2.764-.849 .163-.087 .431-.268 .268-.18 .378-.272l.07-.07 1.424 1.423q1.441 1.42 1.547 1.486 .11 .061 .307 .061 .198 0 .304-.044 .11-.048 .233-.171 .127-.127 .171-.233 .048-.11 .048-.308 0-.197-.066-.303-.061-.11-1.481-1.551l-1.423-1.424 .07-.088q.075-.07 .255-.325 1.059-1.582 1.147-3.48 .092-1.899-.822-3.556-.686-1.243-1.828-2.113-1.143-.875-2.514-1.2-.378-.088-.694-.123-.312-.04-.778-.057-.558 0-.633 0zM8.675 3.023q.488 .018 1.019 .181 .532 .162 1.016 .413 .953 .505 1.656 1.388 .703 .879 .971 1.925 .093 .361 .119 .642 .026 .277 .026 .655 0 .9-.25 1.674-.505 1.494-1.723 2.456-1.213 .963-2.777 1.125-.255 .018-.633 .009-.378-.009-.628-.044-.686-.11-1.336-.395-.646-.29-1.204-.721-.18-.163-.453-.439-.268-.282-.426-.479-.739-.989-.954-2.18-.11-.558-.083-1.169 .026-.611 .153-1.151 .378-1.477 1.53-2.518 1.151-1.046 2.645-1.319 .233-.035 .541-.053 .307-.017 .448-.017z"
        }
      ]
    },
    "globe": {
      "viewBox": "0 0 25 25",
      "paths": [
        {
          "d": "M12.073 1.05q-3.296 .177-5.945 1.953-1.801 1.196-3.04 2.96-1.239 1.764-1.739 3.864-.299 1.275-.299 2.673 0 1.099 .171 2.087 .177 .989 .58 2.015 .848 2.221 2.569 3.961 1.727 1.739 3.955 2.612 1.05 .403 2.039 .592 .989 .183 2.136 .183 1.349 0 2.557-.274 1.215-.275 2.417-.849 2.253-1.105 3.864-3.039 1.611-1.935 2.234-4.346 .629-2.417 .214-4.865-.409-2.453-1.813-4.504-1.447-2.124-3.662-3.436-2.21-1.313-4.761-1.538-.873-.074-1.477-.049zM10.022 3.528q-1.947 2.899-2.496 6.299-.074 .299-.129 .787-.048 .488-.048 .61v.049q0 .128-.061 .153-.061 .024-.391 .049h-3.723l.024-.177q.153-1.148 .611-2.295 .463-1.154 1.165-2.076 1.801-2.429 4.725-3.375l.354-.104q.024 0-.031 .08zM15.826 3.748q1.85 .677 3.296 2.13 1.453 1.446 2.155 3.296 .397 1.074 .525 2.124l.024 .177h-3.729q-.323-.025-.385-.049-.061-.025-.061-.153v-.049q0-.122-.054-.61-.049-.488-.123-.812-.549-3.375-2.471-6.274l-.08-.08 .275 .08q.25 .073 .628 .22zM12.75 3.998q1.148 1.477 1.874 3.314 .726 1.837 .903 3.613l.049 .55h-6.177l.074-.525q.152-1.624 .75-3.272 .605-1.654 1.575-3.052 .202-.299 .44-.622 .238-.33 .262-.318 .024 .013 .25 .312zM7.324 13.574q.025 .049 .025 .189 0 .135 .048 .623 .055 .488 .129 .787 .549 3.4 2.472 6.299l.079 .08-.275-.08q-2.978-.897-4.828-3.399-.702-.922-1.165-2.07-.458-1.153-.611-2.301l-.024-.177 3.802 .025q.324 0 .348 .024zM15.576 13.623q-.024 .104-.049 .427-.128 1.349-.592 2.777-.457 1.423-1.159 2.649-.275 .476-.751 1.154-.476 .671-.525 .671-.049 0-.525-.671-.476-.678-.751-1.154-.701-1.226-1.165-2.649-.458-1.428-.586-2.777l-.074-.525h6.177zM21.802 13.702q-.299 2.375-1.764 4.364-1.465 1.984-3.662 2.985-.427 .177-.94 .354-.513 .171-.488 .122l.128-.177q.75-1.147 1.361-2.6 .61-1.453 .915-2.899 .122-.501 .208-1.16 .091-.665 .091-.915v-.049q0-.128 .061-.153 .062-.024 .385-.049h3.729z"
        }
      ]
    },
    "files": {
      "viewBox": "0 0 25 25",
      "paths": [
        {
          "d": "M11.151 1.074q-.549 .049-1.074 .299-.58 .299-1.007 .8-.421 .5-.623 1.153l-.097 .275 .024 11.701q0 .921 .049 1.049 .152 .525 .348 .873 .201 .348 .555 .678 .55 .525 1.349 .75l.299 .074h9.302l.299-.074q.897-.25 1.495-.885 .605-.641 .782-1.568 .048-.147 .048-.873v-3.351q0-3.973-.024-4.175-.128-.775-.574-1.452-.103-.196-2.203-2.308-2.1-2.117-2.35-2.288-.751-.574-1.776-.678-.25-.049-2.387-.049-2.136 0-2.435 .049zM14.6 5.426l.024 2.051q0 .299 .049 .445 .153 .476 .513 .843 .366 .36 .842 .512l.244 .074 4.578 .024v3.101q0 3.1-.037 3.302-.037 .195-.104 .335-.061 .135-.226 .275-.158 .134-.299 .201-.134 .061-.708 .061h-3.851-3.851q-.574 0-.714-.061-.135-.067-.299-.201-.159-.14-.226-.275-.061-.14-.098-.335-.037-.202-.037-5.89 0-5.689 .049-5.89 .049-.299 .263-.537 .213-.238 .488-.312 .122-.024 1.752-.024h1.648zM18.524 5.426l1.874 1.849h-3.748v-1.849q0-1.849 .025-1.874zM4.797 6.274q-.872 .129-1.562 .69-.684 .562-.958 1.361l-.025 .073q-.104 .226-.128 .501-.024 .354-.024 1.477v11.023l.097 .275q.202 .653 .623 1.165 .427 .513 1.007 .788 .525 .25 1.074 .299 .299 .049 4.675 .024h3.675q.751-.024 .897-.049 .629-.128 1.129-.476 .501-.348 .849-.824 .146-.25 .195-.396 .055-.153 .055-.379-.025-.427-.287-.689-.263-.263-.69-.287-.573-.025-.921 .476-.226 .323-.501 .451l-.177 .074h-8.85l-.177-.074q-.501-.25-.574-.799-.049-.202-.024-6v-4.578q0-.976 .049-1.275 .024-.202 .103-.299l.049-.049q.122-.202 .336-.299 .214-.104 .586-.153 .226-.024 .36-.085 .14-.067 .269-.214 .396-.403 .299-.928-.098-.525-.623-.75-.128-.074-.354-.086-.226-.012-.452 .012z"
        }
      ]
    },
    "workflow": {
      "viewBox": "0 0 25 25",
      "paths": [
        {
          "d": "M4.651 2.148q-.775 .129-1.404 .641-.622 .513-.922 1.209l-.024 .104q-.104 .25-.128 .396-.049 .202-.049 .702v4.352q0 .421 .049 .549 .152 .525 .348 .873 .201 .348 .555 .678 .55 .525 1.349 .75 .201 .049 .36 .061 .165 .013 .69 .037h.775v3.198q.024 .299 .073 .525 .153 .8 .653 1.404 .501 .598 1.252 .897 .396 .153 .756 .189 .367 .037 1.813 .037h1.703v.775q.024 .525 .037 .69 .012 .159 .061 .36 .25 .897 .897 1.501 .653 .599 1.556 .776 .147 .048 .623 .048h2.148l2.228-.024q.372 0 .525-.049 1.727-.525 2.252-2.252 .049-.153 .049-.525l.024-2.228v-2.148q0-.476-.048-.623-.177-.927-.794-1.574-.61-.654-1.532-.904-.201-.049-.549-.049l-2.1-.024q-1.928 0-2.405 .024-.469 .025-.823 .129-.824 .299-1.374 .927-.549 .623-.702 1.447-.073 .299-.073 .97v.653h-3.424l-.153-.073q-.299-.177-.476-.5l-.097-.153v-3.424h.653q.671 0 .97-.073 .952-.177 1.612-.836 .665-.666 .866-1.642 .025-.226 .049-.598l-.024-4.651-.074-.275q-.25-.873-.854-1.453-.299-.299-.623-.47-.323-.177-.775-.329-.177-.049-.549-.049l-2.204-.024q-2.545 0-2.746 .048zM9.528 4.199q.195 .025 .317 .092 .128 .061 .262 .201 .141 .134 .22 .281l.073 .153v4.748l-.097 .153q-.177 .323-.476 .5l-.153 .073h-4.401q-.323 0-.463-.061-.135-.067-.299-.201-.159-.14-.239-.299-.073-.165-.097-.586-.025-.427 0-2.13v-2.149l.073-.177q.128-.25 .336-.409 .213-.164 .464-.213 .177-.025 2.24-.025 2.063 0 2.24 .049zM20.123 14.648q.226 .08 .415 .269 .19 .183 .263 .409 .024 .122 .024 2.399v2.301l-.073 .177q-.25 .525-.8 .622-.177 .025-2.349 0h-2.204l-.201-.073q-.348-.177-.525-.525l-.073-.153v-4.748l.097-.153q.226-.421 .653-.549 .074-.024 2.35-.024h1.898q.428 0 .525 .048z"
        }
      ]
    },
    "presentation": {
      "viewBox": "0 0 25 25",
      "paths": [
        {
          "d": "M1.752 2.148q-.428 .153-.617 .58-.183 .421-.012 .824 .128 .25 .378 .427 .251 .171 .477 .171h.122v10.999l.097 .275q.281 .927 1.001 1.538 .727 .61 1.679 .714 .274 .049 2.673 .049h2.423l-2.075 2.075q-.897 .928-1.147 1.178-.348 .348-.416 .5-.061 .147-.061 .348v.073q0 .251 .074 .428 .177 .348 .561 .5 .391 .147 .763 .025 .128-.049 .488-.397 .367-.354 2.015-2.002l2.325-2.301 2.326 2.301q1.647 1.648 2.008 2.002 .366 .348 .494 .397 .372 .122 .757-.025 .39-.152 .567-.5 .074-.177 .074-.428v-.073q0-.201-.067-.348-.062-.152-.409-.5-.251-.25-1.148-1.178l-2.075-2.075h2.423q2.399 0 2.673-.049 .55-.049 1.05-.299 .58-.275 1.001-.788 .427-.512 .629-1.165l.097-.275v-10.999h.123q.225 0 .476-.171 .25-.177 .378-.427 .073-.201 .073-.427 0-.226-.073-.427-.177-.348-.525-.525l-.152-.073h-10.676q-10.675 0-10.772 .048zM20.825 9.473q0 3.778-.012 4.577-.012 .8-.037 .873-.177 .452-.628 .629l-.171 .073h-14.954l-.171-.073q-.274-.104-.476-.354l-.049-.049q-.079-.098-.103-.299-.049-.25-.049-1.148l-.025-9.552h16.7z"
        }
      ]
    },
    "map": {
      "viewBox": "0 0 25 25",
      "paths": [
        {
          "d": "M9.076 2.35q-.299 .024-.501 .097-.274 .08-.872 .379l-2.002 .976q-2.625 1.325-2.802 1.447-.476 .354-.702 .977l-.097 .225v12.574q0 1.202 .048 1.574 .025 .251 .129 .428l.048 .097q.373 .775 1.227 1.05 .22 .073 .556 .092 .341 .012 .567-.049 .226-.067 2.326-1.117l2.124-1.05h.5l2.423 1.202q2.43 1.221 2.704 1.301 .873 .25 1.746 0 .275-.08 2.85-1.38 1.703-.848 2.191-1.099 .489-.25 .635-.372 .549-.451 .702-1.178 .024-.122 .024-7.031 0-6.915-.024-7.068-.073-.427-.323-.787-.251-.36-.629-.586-.275-.177-.61-.263-.336-.091-.617-.067-.323 .055-.659 .208-.336 .146-1.941 .921-2.124 1.05-2.301 1.087-.171 .036-.348 0-.171-.037-2.6-1.239-1.874-.922-2.313-1.111-.434-.189-.757-.238-.427-.025-.702 0zM8.35 11.45v6.653l-4.175 2.1q-.025-.031-.025-6.653v-6.647l4.175-2.075q.025 0 .025 6.622zM14.423 6.799l.177 .074v6.652q0 6.647-.025 6.647l-4.175-2.069v-13.306l1.923 .977q1.904 .952 2.1 1.025zM20.825 18.073q0 .03-2.063 1.068-2.063 1.031-2.087 1.031-.025 0-.025-6.647v-6.652l.177-.074q.171-.073 2.076-1.025l1.922-.946v6.598q.025 6.622 0 6.647z"
        }
      ]
    },
    "x": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M3.824 3.359q-.289 .098-.433 .352-.047 .098-.047 .289 0 .191 .047 .289 .05 .094 1.855 1.902l1.809 1.809-1.809 1.809q-1.805 1.808-1.855 1.906-.047 .094-.047 .269 0 .176 .039 .274 .043 .094 .152 .207 .113 .109 .207 .152 .098 .039 .274 .039 .175 0 .269-.047 .098-.05 1.906-1.855l1.809-1.809 1.809 1.809q1.808 1.805 1.902 1.855 .098 .047 .273 .047 .176 0 .27-.039 .098-.043 .207-.152 .113-.113 .152-.207 .043-.098 .043-.274 0-.175-.05-.269-.047-.098-1.852-1.906l-1.809-1.809 1.809-1.809q1.805-1.808 1.852-1.902 .05-.098 .05-.289 0-.191-.047-.289-.113-.191-.32-.305-.066-.031-.113-.047-.047-.015-.176-.015-.129 0-.176 .015-.047 .016-.129 .047-.113 .067-1.902 1.86l-1.793 1.789-3.23-3.215q-.356-.336-.481-.434-.098-.062-.226-.062h-.032q-.16 0-.207 .015z"
        }
      ]
    },
    "folder": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M2.399 1.461q-.581 .12-1.017 .539-.432 .416-.602 .976-.05 .17-.05 .423-.016 .324-.033 1.378l.017 7.566q.016 .747 .033 .847 .17 .664 .627 1.1 .46 .431 1.108 .552 .203 .033 6.018 .033 5.815 0 6.018-.033 .648-.121 1.112-.552 .469-.436 .623-1.1 .017-.1 .033-.693v-3.146q.017-3.69 0-3.893-.087-.615-.423-1.071-.444-.577-1.175-.784l-.17-.05-6.122-.017-.116-.05q-.137-.07-.207-.137-.067-.066-.407-.577-.27-.394-.424-.581-.153-.186-.307-.303-.137-.103-.323-.211-.187-.112-.32-.146-.257-.087-.523-.095-.261-.008-1.552-.008h-1.411q-.291 .016-.407 .033zM5.898 2.889q.137 .07 .211 .157 .079 .083 .411 .577 .332 .49 .536 .693 .406 .411 .967 .581l.17 .05h3.063q3.059 .017 3.125 .042 .071 .025 .17 .095 .104 .067 .154 .121 .05 .049 .104 .166l.049 .12v7.446l-.049 .12q-.137 .253-.395 .357l-.116 .033h-11.596l-.116-.033q-.258-.104-.395-.357l-.049-.12v-9.571l.049-.12q.071-.154 .204-.262 .137-.112 .307-.129 .12-.016 1.581-.016h1.482z"
        }
      ]
    },
    "loader": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M7.887 .687q-.11 .016-.199 .059-.086 .039-.176 .145-.086 .101-.129 .191-.039 .086-.039 .293v2.816l.047 .098q.05 .078 .144 .176 .098 .094 .184 .144 .09 .047 .281 .047 .191 0 .277-.047 .09-.05 .184-.144 .098-.098 .148-.176l.047-.098v-2.671q0-.305-.023-.391-.024-.09-.09-.184l-.016-.015q-.113-.145-.281-.207-.168-.067-.359-.036zM3.105 2.625q-.226 .047-.371 .246-.14 .199-.125 .441 0 .145 .047 .223 .063 .113 .305 .352 .16 .175 .781 .8l.02 .016q1.054 1.039 1.148 1.098 .098 .054 .274 .054 .175 0 .269-.039 .098-.039 .211-.152 .113-.113 .152-.207 .039-.098 .039-.273 0-.176-.058-.27-.055-.098-1.094-1.152-.672-.672-.871-.864-.199-.195-.289-.234-.086-.039-.215-.055-.129-.015-.223 .016zM12.574 2.625q-.14 .031-.32 .191-.176 .161-.957 .946-1.059 1.054-1.106 1.152-.046 .094-.046 .27 0 .175 .039 .273 .039 .094 .152 .207 .113 .113 .207 .152 .098 .039 .273 .039 .176 0 .27-.054 .098-.059 1.152-1.098 .692-.687 .875-.879 .184-.191 .215-.273 .129-.27 .031-.516-.093-.25-.367-.379-.082-.031-.211-.039-.125-.008-.207 .008zM1.121 7.375q-.082 .016-.16 .082-.191 .129-.266 .359-.07 .231 .024 .457 .066 .11 .16 .207 .098 .094 .191 .137 .098 .039 .305 .039h2.816l.098-.047q.078-.05 .172-.144 .098-.098 .144-.184 .051-.09 .051-.281 0-.191-.047-.289-.113-.191-.32-.305l-.098-.062h-1.503q-1.504 0-1.567 .031zM11.824 7.359q-.129 .032-.25 .137-.117 .106-.176 .211-.054 .102-.054 .293 0 .191 .047 .281 .05 .086 .144 .184 .098 .094 .176 .144l.098 .047h2.816q.207 0 .301-.039 .098-.043 .191-.137 .098-.097 .153-.214 .058-.121 .058-.266 0-.145-.047-.273-.113-.223-.336-.336l-.097-.047h-1.489q-1.488 0-1.535 .015zM5.023 10.16q-.128 .031-.32 .207-.191 .176-.941 .93-.692 .687-.875 .879-.184 .191-.215 .273-.129 .27-.016 .528 .114 .253 .367 .367 .258 .113 .528-.016 .082-.031 .273-.215 .192-.183 .879-.875 1.039-1.054 1.094-1.148 .058-.098 .058-.274 0-.175-.039-.269-.039-.098-.136-.211-.192-.176-.45-.191-.16 0-.207 .015zM10.625 10.16q-.289 .098-.434 .352-.046 .097-.046 .289 0 .191 .054 .289 .059 .094 1.098 1.148 .687 .692 .879 .875 .191 .184 .273 .215 .27 .129 .524 .016 .258-.114 .371-.367 .113-.258-.016-.528-.031-.082-.215-.273-.183-.192-.875-.879l-.062-.067q-.594-.589-.77-.75-.238-.222-.336-.289-.078-.031-.222-.046h-.016q-.16 0-.207 .015zM7.824 11.359q-.289 .098-.433 .352l-.047 .098v2.816q0 .207 .039 .305 .043 .093 .137 .191 .097 .094 .214 .152 .122 .055 .266 .055 .145 0 .262-.055 .121-.058 .215-.152 .097-.098 .136-.191 .043-.098 .043-.305v-2.816l-.047-.098q-.113-.207-.32-.305-.098-.047-.258-.054-.16-.008-.207 .007z"
        }
      ]
    },
    "circle-check": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M8.127 .73q-1.412 .05-2.707 .615-1.29 .56-2.311 1.539-1.017 .976-1.631 2.25-.594 1.224-.731 2.619-.033 .236-.033 .747 0 .51 .033 .747 .137 1.395 .731 2.619 .801 1.702 2.303 2.839 1.507 1.137 3.341 1.461 .648 .12 1.378 .12 .917 0 1.739-.187 .826-.186 1.644-.577 1.531-.751 2.627-2.066 1.096-1.316 1.523-2.968 .357-1.357 .22-2.735-.137-1.378-.73-2.636-.714-1.461-1.968-2.531-1.249-1.071-2.81-1.548-1.224-.374-2.618-.308zM9.301 2.175q1.307 .17 2.42 .826 1.112 .655 1.896 1.71 1.005 1.34 1.225 3.092 .016 .203 .016 .697 0 .494-.016 .697-.17 1.411-.876 2.586-.705 1.17-1.863 1.971-.577 .407-1.275 .681-.697 .27-1.444 .374-.307 .049-.884 .049-.577 0-.884-.049-1.307-.187-2.378-.835-1.071-.647-1.855-1.685-1.005-1.34-1.225-3.092-.016-.203-.016-.697 0-.494 .016-.697 .17-1.362 .814-2.491 .647-1.128 1.739-1.929 .66-.494 1.465-.814 .809-.324 1.61-.394l.307-.033q.117-.017 .577 0 .461 .016 .631 .033zM10.455 6.392q-.083 .033-.154 .062-.066 .025-1.29 1.245l-1.208 1.208-.494-.49q-.324-.324-.44-.411-.154-.137-.241-.17-.083-.033-.236-.033-.154 0-.204 .016-.05 .017-.12 .05-.22 .12-.34 .324-.05 .104-.05 .307v.017q0 .17 .041 .257 .046 .083 .216 .27 .116 .137 .594 .614l.049 .05q.511 .51 .673 .664 .162 .149 .245 .187 .17 .083 .357 .066 .186-.017 .34-.12 .087-.067 1.565-1.544 1.054-1.055 1.274-1.291 .224-.241 .257-.328 .116-.336-.07-.635-.187-.299-.544-.315-.154-.017-.22 0z"
        }
      ]
    },
    "arrow-left": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M7.887 2.687q-.11 .016-.192 .059-.078 .039-2.488 2.441-2.406 2.399-2.453 2.477-.129 .207-.082 .465 .031 .109 .078 .199 .051 .086 2.465 2.488l1.922 1.918q.429 .418 .59 .532 .097 .062 .226 .062h.047q.273 0 .481-.207 .128-.129 .167-.32 .04-.192-.023-.367-.031-.098-.297-.368-.265-.273-1.558-1.57-1.809-1.808-1.809-1.824 0-.016 3.918-.016h3.441q.512 0 .606-.039 .097-.043 .191-.137 .098-.097 .153-.214 .058-.121 .058-.266 0-.145-.047-.273-.113-.223-.336-.336l-.097-.047h-3.938q-3.949 0-3.949-.016 0-.016 1.809-1.824 1.293-1.297 1.558-1.567 .266-.273 .297-.371 .078-.238-.004-.461-.078-.226-.277-.343-.199-.121-.457-.075z"
        }
      ]
    },
    "folder-plus": {
      "viewBox": "0 0 24 24",
      "paths": [
        {
          "d": "M3.387 2.062q-.821 .17-1.436 .762-.609 .586-.849 1.377-.071 .24-.071 .598-.023 .457-.047 1.945l.024 10.682q.023 1.054 .047 1.195 .24 .938 .884 1.553 .651 .609 1.565 .779 .287 .047 8.496 .047 8.209 0 8.496-.047 .914-.17 1.571-.779 .662-.615 .878-1.553 .024-.141 .047-.978v-4.442q.024-5.209 0-5.496-.123-.867-.597-1.512-.627-.814-1.659-1.107l-.24-.07-8.642-.024-.164-.07q-.194-.1-.293-.194-.094-.093-.575-.814-.381-.557-.597-.82-.217-.264-.434-.428-.193-.147-.457-.299-.264-.158-.451-.205-.363-.123-.738-.135-.37-.011-2.192-.011h-1.992q-.41 .023-.574 .046zM8.326 4.078q.194 .1 .299 .223 .111 .117 .58 .814 .469 .692 .756 .979 .574 .58 1.365 .82l.24 .07h4.325q4.318 .024 4.412 .059 .099 .035 .24 .135 .147 .093 .217 .17 .07 .07 .146 .234l.071 .17v10.512l-.071 .17q-.193 .357-.556 .504l-.164 .046h-16.372l-.164-.046q-.363-.147-.556-.504l-.071-.17v-13.512l.071-.17q.099-.217 .287-.369 .193-.158 .433-.182 .17-.023 2.233-.023h2.092zM11.76 9.023q-.217 .047-.41 .229-.188 .182-.287 .398-.024 .118-.036 .299-.011 .182-.011 .949v1.102l-2.28 .023-.17 .071q-.457 .217-.539 .72-.082 .504 .252 .868 .147 .14 .311 .24l.193 .07 2.233 .024v1.078q0 .697 0 .914 .023 .287 .07 .41 .053 .117 .193 .264 .311 .31 .721 .31 .41 0 .721-.31 .14-.147 .187-.264 .053-.123 .076-.41 0-.217 0-.914v-1.078l2.233-.024 .193-.07q.358-.193 .498-.551 .147-.363 .012-.721-.129-.363-.486-.556l-.17-.071-2.28-.023v-1.102q0-.767-.011-.949-.012-.181-.035-.299-.147-.339-.487-.515-.334-.182-.691-.112z"
        }
      ]
    },
    "file-archive": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M4.285 .773q-.756 .053-1.314 .576-.558 .523-.686 1.279-.035 .215-.035 4.654 0 4.434 .035 4.561 .075 .255 .299 .4 .224 .141 .483 .123 .264-.017 .462-.215 .162-.163 .198-.396 .035-.127 .035-4.517v-3.837q0-.575 .044-.681 .048-.11 .153-.224 .11-.119 .216-.176l.127-.052 5.436-.018 .018 3.274 .053 .18q.109 .29 .316 .523 .207 .233 .457 .36 .18 .093 .29 .11 .163 .035 .523 .053h2.843v7.866q0 .558-.048 .668-.044 .106-.154 .224-.105 .115-.211 .172l-.127 .052-3.634 .036-.11 .035q-.233 .11-.352 .307-.114 .198-.097 .431 0 .198 .115 .369 .118 .172 .259 .246 .145 .071 .461 .088 .317 .018 1.701 0h1.494q.325-.017 .431-.035 .685-.163 1.151-.655 .47-.496 .598-1.182 .035-.215 .035-4.887 0-4.671-.035-4.886-.11-.668-.505-1.169-.163-.181-1.622-1.639-1.455-1.459-1.6-1.547-.558-.396-1.226-.471-.18-.035-3.212-.035-3.032 0-3.265 .035zM12.599 3.907l1.332 1.331h-2.681v-1.331q0-1.332 0-1.349zM5.761 3.797q-.307 .11-.452 .435-.036 .07-.044 .163-.009 .087-.027 .395 0 .466 .044 .646 .044 .18 .198 .343 .154 .162 .404 .206 .255 .044 .453-.061 .105-.057 .193-.154 .093-.101 .145-.198 .057-.101 .057-.189 0-.092 0-.505v-.576l-.052-.127q-.057-.106-.176-.211-.114-.11-.233-.154-.114-.048-.268-.048-.154 0-.242 .035zM5.884 7.523q-.158 .018-.312 .128-.154 .105-.246 .25-.053 .128-.07 .29-.018 .163-.009 .506 .009 .338 .018 .422 .008 .079 .044 .189 .074 .123 .18 .233 .272 .25 .65 .188 .378-.061 .541-.404 .052-.11 .052-.189 0-.083 .018-.479 0-.395-.009-.483-.009-.092-.044-.18-.11-.255-.325-.387-.215-.136-.488-.084zM5.814 11.268q-.18 .052-.334 .206-.154 .154-.198 .325-.044 .172-.044 .62v.47l-.162 .07q-.378 .163-.686 .479-.303 .313-.466 .69-.11 .273-.136 .418-.026 .141-.009 .466 0 .272 .009 .36 .009 .088 .044 .233 .145 .47 .448 .839 .308 .37 .725 .567 .361 .18 .765 .224 .404 .044 .817-.07 .414-.119 .739-.351 .505-.378 .738-.928 .233-.549 .158-1.151-.07-.607-.426-1.09-.18-.233-.418-.413-.232-.18-.483-.29l-.145-.053v-.505q0-.413-.018-.55-.017-.136-.109-.259-.123-.18-.361-.268-.233-.092-.448-.039zM6.355 14.348q.215 .123 .325 .339 .052 .127 .061 .298 .009 .172-.044 .299-.145 .286-.417 .405-.268 .114-.536 .008-.198-.074-.343-.255-.145-.18-.145-.448 0-.215 .105-.387 .11-.171 .282-.259 .171-.092 .378-.092 .206 0 .334 .092z"
        }
      ]
    },
    "circle-alert": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M8.605 .773q-1.495 .053-2.866 .651-1.366 .593-2.447 1.63-1.077 1.033-1.728 2.382-.628 1.296-.773 2.773-.035 .25-.035 .791 0 .541 .035 .791 .145 1.477 .773 2.773 .849 1.802 2.439 3.006 1.596 1.204 3.538 1.547 .686 .127 1.459 .127 .971 0 1.841-.198 .875-.197 1.741-.61 1.621-.796 2.781-2.189 1.161-1.393 1.613-3.142 .378-1.437 .233-2.896-.145-1.459-.773-2.791-.756-1.546-2.083-2.68-1.323-1.134-2.976-1.639-1.296-.396-2.772-.326zM9.848 2.303q1.384 .18 2.562 .874 1.178 .695 2.009 1.811 1.063 1.419 1.296 3.274 .017 .215 .017 .738 0 .523-.017 .738-.18 1.494-.927 2.738-.747 1.239-1.973 2.088-.611 .43-1.35 .72-.738 .286-1.529 .396-.325 .052-.936 .052-.611 0-.936-.052-1.384-.198-2.518-.884-1.134-.685-1.964-1.784-1.064-1.419-1.297-3.274-.017-.215-.017-.738 0-.523 .017-.738 .18-1.442 .861-2.637 .686-1.195 1.842-2.043 .699-.523 1.551-.862 .857-.343 1.705-.417l.325-.035q.123-.018 .611 0 .488 .017 .668 .035zM8.873 5.273q-.123 .018-.225 .066-.096 .044-.197 .163-.097 .114-.145 .215-.044 .097-.044 .33v3.168l.052 .11q.058 .088 .163 .198 .11 .105 .207 .163 .101 .052 .316 .052 .215 0 .312-.052 .101-.058 .207-.163 .109-.11 .167-.198l.052-.11v-3.006q0-.342-.026-.439-.026-.101-.101-.207l-.018-.017q-.127-.163-.316-.233-.189-.075-.404-.04zM8.802 11.285q-.268 .075-.413 .29-.145 .216-.127 .479 .017 .259 .198 .457 .109 .106 .197 .163 .273 .123 .541 .044 .268-.084 .43-.317 .163-.233 .11-.523-.017-.14-.066-.228-.044-.092-.153-.18-.106-.093-.207-.145-.097-.057-.25-.066-.15-.009-.26 .026z"
        }
      ]
    },
    "house": {
      "viewBox": "0 0 15 15",
      "paths": [
        {
          "d": "M7.306 .645q-.513 .029-.916 .344-.135 .106-2.369 2.025l-1.725 1.487q-.48 .417-.63 .6-.121 .117-.212 .301v.014q-.088 .165-.136 .33l-.058 .165 .014 5.848q0 .465 .03 .557 .15 .523 .501 .879 .356 .351 .879 .501 .092 .03 .766 .03l4.05 .014 4.05-.014q.674 0 .766-.03 .523-.15 .875-.501 .355-.356 .505-.879 .03-.092 .03-.557l.014-5.848-.058-.165q-.048-.165-.136-.33v-.014q-.091-.184-.198-.301-.15-.183-.629-.586l-4.051-3.479q-.567-.465-1.362-.391zM7.771 1.948q.088 .048 2.271 1.908 2.182 1.861 2.303 1.992l.029 .033q.077 .074 .092 .18 .015 .135 .029 .63v5.324l-.044 .107q-.15 .296-.465 .358-.106 .03-1.051 .03h-.945v-4.109q0-.421-.029-.571-.015-.107-.077-.224l-.029-.047q-.106-.238-.322-.403-.217-.165-.473-.242-.106-.029-.329-.029h-1.231-1.23q-.224 0-.33 .029-.256 .077-.472 .242-.217 .165-.323 .403l-.029 .047q-.062 .117-.077 .224-.029 .15-.029 .571v4.109h-.945q-.945 0-1.051-.03-.315-.062-.465-.358l-.044-.107v-5.354q.015-.479 .044-.63 .014-.106 .091-.164l.059-.063q.092-.087 2.234-1.926 2.146-1.838 2.237-1.897 .121-.091 .293-.099 .173-.007 .308 .066zM8.76 10.305v2.205h-2.52v-4.395h2.52z"
        }
      ]
    },
    "square-terminal": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M3.349 1.547q-.651 .11-1.13 .562-.474 .449-.655 1.112-.035 .11-.035 .919l-.017 4.86 .017 4.86q0 .809 .035 .919 .181 .628 .603 1.055 .426 .421 1.054 .602 .11 .035 .919 .035l4.86 .017 4.86-.017q.809 0 .919-.035 .628-.181 1.05-.602 .426-.427 .607-1.055 .035-.11 .035-.919l.017-4.86-.017-4.86q0-.809-.035-.919-.163-.628-.589-1.05-.422-.426-1.033-.607l-.18-.052h-5.564q-5.576 0-5.721 .035zM14.546 3.059q.268 .127 .395 .395l.053 .128v10.836l-.053 .128q-.18 .356-.558 .431-.127 .035-5.383 .035-5.256 0-5.383-.035-.378-.075-.558-.431l-.053-.128v-10.836l.053-.128q.092-.18 .241-.294 .154-.119 .334-.154 .11 0 5.436 0h5.349zM5.076 4.518q-.251 .07-.422 .298-.172 .225-.154 .475 .018 .198 .114 .352 .101 .153 .532 .584l.523 .523-.501 .523q-.343 .325-.453 .453-.105 .123-.145 .211-.14 .307-.017 .597 .127 .286 .413 .413 .29 .123 .598-.017 .087-.04 .259-.198 .171-.163 .712-.703l.052-.053q.506-.505 .629-.65 .18-.198 .224-.286 .048-.092 .048-.272v-.036q0-.18-.048-.268-.044-.092-.224-.29-.123-.145-.629-.65l-.052-.053q-.523-.54-.703-.699-.181-.162-.273-.197-.088-.04-.233-.057-.14-.018-.25 0zM8.064 9.018q-.18 .052-.343 .215-.215 .198-.224 .479-.009 .277 .163 .505 .171 .224 .474 .277 .128 .018 1.692 0h1.587l.145-.053q.268-.145 .373-.413 .11-.272 .009-.54-.097-.273-.365-.418l-.127-.052-1.657-.018q-1.639 0-1.727 .018z"
        }
      ]
    },
    "circle-dot": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M8.127 .73q-1.412 .05-2.707 .615-1.29 .56-2.311 1.539-1.017 .976-1.631 2.25-.594 1.224-.731 2.619-.033 .236-.033 .747 0 .51 .033 .747 .137 1.395 .731 2.619 .801 1.702 2.303 2.839 1.507 1.137 3.341 1.461 .648 .12 1.378 .12 .917 0 1.739-.187 .826-.186 1.644-.577 1.531-.751 2.627-2.066 1.096-1.316 1.523-2.968 .357-1.357 .22-2.735-.137-1.378-.73-2.636-.714-1.461-1.968-2.531-1.249-1.071-2.81-1.548-1.224-.374-2.618-.308zM9.301 2.175q1.307 .17 2.42 .826 1.112 .655 1.896 1.71 1.005 1.34 1.225 3.092 .016 .203 .016 .697 0 .494-.016 .697-.17 1.411-.876 2.586-.705 1.17-1.863 1.971-.577 .407-1.275 .681-.697 .27-1.444 .374-.307 .049-.884 .049-.577 0-.884-.049-1.307-.187-2.378-.835-1.071-.647-1.855-1.685-1.005-1.34-1.225-3.092-.016-.203-.016-.697 0-.494 .016-.697 .17-1.362 .814-2.491 .647-1.128 1.739-1.929 .66-.494 1.465-.814 .809-.324 1.61-.394l.307-.033q.117-.017 .577 0 .461 .016 .631 .033zM8.346 7.105q-.253 .017-.456 .121-.291 .137-.486 .382-.195 .245-.282 .535-.033 .137-.033 .357 0 .22 .033 .357 .104 .373 .374 .647 .274 .27 .647 .374 .137 .033 .357 .033 .22 0 .357-.033 .374-.104 .643-.374 .274-.274 .378-.647 .033-.137 .033-.357 0-.22-.033-.357-.087-.29-.282-.535-.195-.245-.486-.382-.319-.17-.764-.121z"
        }
      ]
    },
    "braces": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M4.79 1.547q-.65 .145-1.121 .606-.465 .457-.628 1.143-.018 .105-.035 .466l-.018 3.942-.052 .109q-.128 .251-.378 .361-.11 .053-.326 .088-.325 .035-.505 .215-.123 .127-.171 .237-.044 .106-.044 .286 0 .18 .044 .29 .048 .106 .162 .224 .119 .114 .224 .163 .11 .044 .334 .079 .224 .035 .312 .083 .093 .044 .189 .145 .101 .097 .159 .203l.052 .109 .018 3.942q.017 .361 .035 .466 .145 .598 .541 1.046 .395 .448 .953 .628 .216 .075 .404 .093 .189 .017 .642 .017 .396 0 .492-.008 .101-.009 .189-.027 .273-.11 .418-.378 .052-.127 .052-.325 0-.198-.052-.325-.128-.251-.378-.361-.075-.035-.176-.043-.097-.009-.475-.009-.558-.018-.668-.062-.105-.048-.241-.162-.132-.119-.172-.242l-.052-.11-.036-4.302-.052-.216q-.128-.413-.361-.738l-.127-.18 .127-.18q.233-.325 .361-.738l.052-.216 .036-4.302 .052-.128q.163-.36 .558-.413 .145-.035 .576-.035 .29 0 .387-.009 .101-.008 .171-.026 .273-.11 .418-.378 .052-.127 .052-.325 0-.127-.008-.18-.009-.053-.044-.145-.057-.106-.176-.211-.114-.11-.242-.167-.088-.018-.198-.027-.105-.008-.5-.008-.576 0-.774 .035zM11.738 1.547q-.128 .057-.246 .167-.115 .105-.163 .206-.044 .097-.053 .15-.008 .053-.008 .18 0 .198 .052 .325 .145 .268 .418 .378 .07 .018 .167 .026 .101 .009 .391 .009 .356 0 .536 .027 .18 .026 .273 .083 .215 .123 .325 .338l.052 .128 .036 4.302 .052 .216q.128 .413 .361 .755l.127 .163-.11 .163q-.14 .18-.224 .36-.079 .18-.171 .448-.035 .128-.035 .431l-.036 4.034-.052 .128q-.057 .105-.15 .206-.088 .097-.175 .154-.181 .088-.791 .088-.308 0-.4 .009-.088 .008-.176 .026-.128 .057-.246 .167-.115 .105-.172 .211-.035 .092-.044 .145-.008 .053-.008 .18 0 .198 .052 .325 .145 .268 .418 .378 .088 .035 .193 .035 .11 0 .576 0 .47 0 .584-.017 .119-.018 .264-.053 .611-.18 1.033-.628 .426-.453 .571-1.086 .018-.105 .035-.466l.018-3.942 .053-.109q.057-.106 .153-.203 .101-.101 .189-.145 .093-.048 .317-.083 .224-.035 .329-.079 .11-.049 .224-.163 .119-.118 .163-.224 .048-.11 .048-.29 0-.18-.048-.286-.044-.11-.167-.237-.18-.18-.505-.215-.216-.035-.326-.088-.25-.11-.377-.361l-.053-.109-.018-3.942q-.017-.361-.035-.466-.145-.576-.505-.998-.361-.426-.884-.641-.233-.093-.448-.119-.215-.026-.703-.026-.396 0-.505 .008-.106 .009-.176 .027z"
        }
      ]
    },
    "circle": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M8.127 .73q-1.412 .05-2.707 .615-1.29 .56-2.311 1.539-1.017 .976-1.631 2.25-.594 1.224-.731 2.619-.033 .236-.033 .747 0 .51 .033 .747 .137 1.395 .731 2.619 .801 1.702 2.303 2.839 1.507 1.137 3.341 1.461 .648 .12 1.378 .12 .917 0 1.739-.187 .826-.186 1.644-.577 1.531-.751 2.627-2.066 1.096-1.316 1.523-2.968 .357-1.357 .22-2.735-.137-1.378-.73-2.636-.714-1.461-1.968-2.531-1.249-1.071-2.81-1.548-1.224-.374-2.618-.308zM9.301 2.175q1.307 .17 2.42 .826 1.112 .655 1.896 1.71 1.005 1.34 1.225 3.092 .016 .203 .016 .697 0 .494-.016 .697-.17 1.411-.876 2.586-.705 1.17-1.863 1.971-.577 .407-1.275 .681-.697 .27-1.444 .374-.307 .049-.884 .049-.577 0-.884-.049-1.307-.187-2.378-.835-1.071-.647-1.855-1.685-1.005-1.34-1.225-3.092-.016-.203-.016-.697 0-.494 .016-.697 .17-1.362 .814-2.491 .647-1.128 1.739-1.929 .66-.494 1.465-.814 .809-.324 1.61-.394l.307-.033q.117-.017 .577 0 .461 .016 .631 .033z"
        }
      ]
    },
    "sparkles": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M8.802 .756q-.36 .053-.703 .29-.378 .268-.523 .738-.035 .106-.439 2.259-.405 2.149-.462 2.268-.052 .114-.14 .206-.093 .106-.198 .145-.145 .053-.611 .158l-1.657 .308q-2.162 .413-2.285 .448-.307 .092-.571 .347-.259 .251-.378 .567-.114 .312-.079 .646 .035 .33 .215 .637 .128 .216 .352 .396 .224 .18 .461 .255 .123 .035 2.268 .448l1.652 .325q.488 .088 .651 .141 .105 .057 .197 .145 .071 .11 .128 .215 .052 .163 .14 .651l.308 1.599q.413 2.162 .448 2.268 .198 .598 .756 .866 .343 .18 .668 .18 .325 0 .668-.18 .558-.268 .756-.866 .035-.106 .439-2.246 .405-2.144 .44-2.215 .035-.145 .162-.268 .128-.127 .273-.184 .088-.035 2.228-.44 2.144-.404 2.25-.439 .598-.198 .866-.756 .342-.668 0-1.336-.128-.268-.361-.466-.233-.198-.505-.29-.123-.035-2.285-.448l-1.582-.308q-.488-.088-.651-.14-.123-.04-.197-.11-.141-.145-.198-.308-.035-.088-.44-2.228-.404-2.144-.439-2.25-.18-.598-.778-.883-.18-.092-.404-.128-.224-.035-.44-.017zM14.884 .773q-.158 .018-.312 .128-.153 .105-.246 .25-.053 .11-.07 .264-.018 .149-.018 .457v.378h-.47q-.338 .018-.422 .026-.079 .009-.171 .044-.343 .163-.404 .541-.062 .378 .189 .65 .109 .106 .232 .18 .11 .036 .189 .044 .084 .009 .409 .027h.448v.448q.018 .325 .027 .409 .008 .079 .044 .189 .074 .123 .18 .233 .272 .25 .65 .188 .378-.061 .541-.404 .035-.11 .044-.18 .008-.075 .026-.413v-.47h.378q.413 0 .584-.044 .172-.044 .326-.198 .153-.154 .197-.404 .044-.255-.061-.453-.057-.105-.158-.193-.097-.093-.198-.137-.097-.048-.18-.057-.079-.008-.422-.026h-.466v-.448q0-.308-.009-.396-.009-.092-.044-.162-.11-.273-.325-.396-.215-.127-.488-.075zM9.396 4.32q.307 1.621 .377 1.999 .075 .378 .145 .541 .163 .395 .493 .729 .334 .33 .729 .493 .163 .07 .532 .145 .369 .07 1.991 .377 2.017 .378 2.026 .396 .008 .018-2.061 .404-2.07 .387-2.215 .422-.506 .128-.928 .523-.421 .396-.602 .901-.057 .127-.127 .558l-.413 2.105q-.325 1.767-.343 1.767-.018 0-.395-2-.308-1.639-.383-2.008-.07-.369-.14-.532-.128-.303-.387-.598-.259-.298-.532-.461-.18-.127-.343-.18-.215-.053-.738-.163l-1.652-.325q-2.127-.395-2.11-.413 .018-.018 2.07-.396l1.947-.377q.325-.075 .501-.145 .378-.145 .729-.484 .352-.343 .515-.738 .07-.163 .14-.532 .075-.369 .383-2.008 .377-2 .395-2 .018 0 .396 2zM2.54 12.797q-.4 .092-.743 .308-.338 .215-.593 .54-.448 .611-.448 1.358 0 .747 .439 1.34 .444 .594 1.182 .809 .827 .237 1.618-.141 .417-.197 .72-.567 .308-.369 .453-.839 .035-.145 .044-.233 .009-.088 .026-.36 0-.325-.026-.466-.026-.145-.136-.418-.198-.465-.602-.817-.405-.352-.91-.497-.198-.035-.514-.043-.312-.009-.51 .026zM3.313 14.326q.321 .145 .409 .497 .092 .351-.123 .619-.162 .198-.378 .273-.215 .07-.43 0-.326-.092-.488-.431-.053-.127-.044-.299 .009-.171 .061-.298 .128-.286 .413-.383 .29-.101 .58 .022z"
        }
      ]
    },
    "library": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M2.669 2.142q-.17 .049-.316 .186-.145 .137-.195 .307-.033 .121-.033 5.865 0 5.744 .033 5.865 .071 .257 .282 .394 .212 .133 .457 .108 .249-.025 .436-.212 .153-.154 .187-.357 .033-.137 .033-5.798 0-5.661-.033-5.798-.034-.203-.187-.357-.121-.137-.307-.187-.187-.05-.357-.016zM8.313 3.569q-.307 .104-.46 .374l-.05 .104v10.251l.033 .116q.104 .258 .357 .395 .12 .049 .307 .049 .187 0 .307-.049 .253-.137 .357-.395l.033-.116v-10.251l-.049-.104q-.121-.22-.341-.324-.104-.05-.274-.058-.17-.008-.22 .008zM11.086 3.586q-.121 .054-.233 .158-.108 .099-.153 .195-.042 .091-.05 .141-.008 .05-.008 .178 0 .129 .203 .868 .203 .738 1.224 4.275 1.428 4.997 1.461 5.084 .121 .22 .349 .324 .232 .099 .469 .033 .237-.071 .365-.228 .129-.162 .162-.403 0-.1-.195-.797-.195-.697-1.233-4.337-1.427-4.997-1.473-5.097-.042-.104-.137-.203-.091-.104-.203-.162-.108-.062-.27-.062-.162 0-.278 .033zM5.557 4.98q-.22 .017-.381 .179-.162 .162-.196 .382-.033 .137-.033 4.395 0 4.258 .033 4.362 .034 .22 .187 .357 .241 .237 .561 .212 .323-.025 .51-.299l.033-.033q.054-.067 .071-.237 .016-.203 .033-.971v-7.786l-.05-.116q-.104-.258-.307-.374-.203-.12-.461-.071z"
        }
      ]
    },
    "link": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M11.372 .818q-.643 .083-1.208 .357-.406 .203-.763 .473-.204 .153-.934 .884-.731 .73-.768 .817-.116 .22-.075 .444 .042 .22 .204 .382 .162 .158 .398 .195 .241 .034 .444-.087 .067-.033 .78-.739 .714-.705 .885-.826 .664-.456 1.427-.527 .834-.066 1.548 .308 .714 .373 1.142 1.104 .34 .581 .373 1.278 .033 .693-.257 1.324-.116 .22-.203 .357-.121 .17-.407 .477-.22 .22-.955 .95-1.22 1.241-1.374 1.345-.427 .341-.971 .486-.543 .141-1.054 .075-1.137-.137-1.868-1.021-.153-.171-.249-.237-.091-.071-.211-.104-.27-.083-.527 .054-.254 .133-.341 .407-.05 .203-.008 .373 .041 .171 .195 .374 .784 .988 1.971 1.378 1.192 .39 2.399 .083 .884-.237 1.631-.814 .154-.12 1.37-1.336 1.216-1.216 1.332-1.37 .714-.884 .901-2.037 .054-.22 .054-.635 0-.42-.054-.64-.237-1.427-1.22-2.382-.494-.494-1.108-.797-.61-.307-1.308-.39-.257-.037-.614-.037-.357 0-.577 .054zM6.495 5.711q-1.124 .153-2.042 .851-.153 .137-1.344 1.32-1.187 1.178-1.374 1.382-.614 .751-.851 1.668-.066 .303-.095 .519-.025 .212-.025 .552 0 .34 .016 .544 .021 .203 .104 .51 .22 .884 .822 1.615 .606 .73 1.423 1.137 .884 .427 1.851 .427 1.021 0 1.906-.444 .406-.203 .684-.423 .283-.22 .947-.901 .527-.527 .655-.655 .129-.129 .162-.212 .083-.274-.012-.527-.091-.258-.345-.374-.12-.07-.29-.07h-.017q-.17 0-.257 .037-.083 .033-.253 .187-.121 .116-.544 .543l-.033 .034q-.731 .714-.884 .834-.428 .303-.938 .448-.507 .145-1 .096-.714-.071-1.287-.428-.569-.357-.917-.95-.349-.598-.382-1.299-.033-.706 .257-1.337 .116-.22 .204-.357 .12-.17 .406-.477 .22-.22 .934-.951 1.224-1.224 1.378-1.344 .647-.49 1.498-.577 .681-.05 1.324 .224 .648 .27 1.104 .83 .137 .154 .229 .224 .095 .067 .215 .1 .187 .05 .374 0 .187-.05 .332-.195 .145-.146 .178-.357 .034-.216-.049-.403-.038-.099-.2-.294-.157-.196-.327-.366-.494-.477-1.125-.772-.627-.299-1.324-.386-.17-.016-.544-.016-.373 0-.544 .033z"
        }
      ]
    },
    "external-link": {
      "viewBox": "0 0 13 13",
      "paths": [
        {
          "d": "M7.982 1.104q-.105 .026-.203 .112-.095 .085-.143 .171-.044 .082-.044 .238 0 .155 .038 .228 .041 .07 .117 .15 .08 .076 .143 .117l.08 .038h2.091l-2.549 2.561q-1.726 1.73-2.142 2.159-.416 .428-.444 .479-.102 .222-.013 .432 .092 .206 .298 .298 .21 .089 .432-.013 .051-.028 .479-.444 .429-.416 2.159-2.142l2.561-2.549v2.092l.038 .079q.041 .063 .117 .143 .08 .076 .15 .117 .073 .038 .228 .038 .156 0 .225-.038 .073-.041 .15-.117 .079-.08 .12-.143l.038-.079v-3.574l-.038-.08q-.041-.063-.114-.133-.07-.073-.133-.114l-.08-.038h-1.768q-1.755 0-1.793 .012zM2.418 2.742q-.469 .08-.815 .406-.343 .324-.473 .803-.026 .08-.026 .546l-.012 2.822 .012 2.809q0 .466 .026 .546 .13 .453 .435 .761 .308 .305 .761 .435 .08 .026 .546 .026l2.809 .012 2.822-.012q.466 0 .546-.026 .911-.247 1.196-1.171 .026-.079 .026-.324l.012-3.434-.025-.089q-.079-.196-.273-.301-.067-.026-.105-.032-.038-.006-.13-.006-.143 0-.222 .035-.076 .031-.156 .111-.076 .076-.117 .152l-.038 .092-.013 3.51-.038 .092q-.13 .257-.403 .311-.092 .026-3.075 .026-2.984 0-3.076-.026-.273-.054-.403-.311l-.038-.092v-6.201l.038-.092q.092-.194 .286-.286l.092-.038 3.51-.013 .092-.038q.076-.041 .152-.117 .08-.08 .118-.162 .041-.086 .035-.222-.007-.137-.048-.219-.038-.086-.124-.162-.082-.08-.162-.111-.076-.035-.323-.035h-1.546q-1.768 0-1.873 .025z"
        }
      ]
    },
    "book-marked": {
      "viewBox": "0 0 18 18",
      "paths": [
        {
          "d": "M4.645 .773q-.901 .075-1.551 .677-.646 .602-.809 1.521-.017 .127-.035 1.133v9.431q.018 1.081 .035 1.406 .018 .233 .075 .414l.017 .07q.198 .633 .69 1.103 .497 .466 1.165 .646 .198 .035 .466 .053 .36 .017 1.441 .035l8.385-.018 .18-.053q.378-.127 .655-.439 .281-.316 .356-.677 .035-.18 .035-7.075 0-6.895-.035-7.075-.075-.378-.343-.664-.395-.435-.971-.505-.18-.018-4.86-.009-4.681 .009-4.896 .026zM6.75 4.97l.018 2.716 .052 .127q.057 .106 .145 .207 .093 .097 .198 .154 .145 .07 .334 .07 .189 0 .334-.07 .106-.057 1.006-.954l.901-.901 .919 .901q.901 .897 .989 .954 .29 .14 .593 .035 .307-.11 .452-.413l.053-.128 .018-5.418h1.476v9.738l-9.685 .018-.216 .053q-.215 .057-.395 .109l-.18 .071q0 0 0-4.571v-4.57l.052-.127q.11-.251 .343-.449 .233-.202 .47-.254 .106-.018 1.117-.018h1.006zM11.25 3.959v1.71l-.523-.523q-.343-.321-.466-.431-.145-.127-.246-.162-.097-.035-.259-.035-.163 0-.264 .035-.096 .035-.259 .162-.123 .11-.448 .453l-.523 .519v-3.437h2.988zM14.238 14.616v1.134l-9.611-.018-.145-.052q-.47-.18-.668-.651-.052-.127-.052-.395 0-.233 .035-.361 .035-.127 .145-.285 .11-.163 .308-.299 .197-.136 .377-.171 .106-.018 4.861-.018h4.75z"
        }
      ]
    },
    "arrow-up-left": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M4.69 4.3q-.116 .054-.237 .166-.12 .108-.153 .245l-.05 .116v6.528q.017 .648 .033 .835 .017 .153 .071 .22l.033 .033q.187 .274 .506 .299 .324 .025 .565-.212 .153-.154 .187-.357 .033-.137 .033-2.806v-2.685l2.976 2.976q2.004 2.005 2.515 2.499 .51 .489 .577 .527 .29 .132 .56 .016 .274-.12 .39-.39 .12-.274-.012-.564-.038-.067-.532-.577-.489-.511-2.494-2.515l-2.976-2.976h4.657q.593-.017 .801-.033 .133-.017 .224-.059 .096-.045 .179-.137 .087-.095 .141-.195 .116-.274 .012-.543-.1-.274-.39-.411l-.1-.033-7.396-.017z"
        }
      ]
    },
    "list-filter": {
      "viewBox": "0 0 17 17",
      "paths": [
        {
          "d": "M1.307 2.839q-.286 .05-.464 .299-.179 .245-.113 .535 .017 .116 .059 .203 .045 .083 .137 .171 .095 .083 .195 .137l.12 .049h14.518l.12-.049q.1-.054 .191-.137 .096-.088 .137-.171 .046-.087 .063-.22 .049-.24-.063-.444-.108-.203-.344-.323l-.12-.05h-7.177q-7.155 0-7.259 0zM4.063 7.819q-.137 .034-.265 .146-.125 .112-.187 .224-.058 .108-.058 .311 0 .203 .05 .299 .054 .091 .153 .195 .104 .1 .187 .153l.104 .05h8.906l.104-.05q.083-.053 .183-.153 .104-.104 .153-.195 .054-.096 .054-.299 0-.203-.049-.307-.121-.204-.341-.324l-.104-.066h-4.42q-4.42 0-4.47 .016zM6.205 12.767q-.154 .033-.291 .161-.132 .129-.203 .283-.083 .253 .017 .519 .103 .261 .356 .381l.137 .05h4.558l.137-.05q.253-.137 .352-.39 .104-.257 .009-.51-.092-.258-.345-.395l-.12-.049-2.262-.017q-2.241 0-2.345 .017z"
        }
      ]
    },
    "lock-keyhole": {
      "viewBox": "0 0 14 14",
      "paths": [
        {
          "d": "M6.774 .602q-.728 .027-1.387 .379-.657 .349-1.125 .923-.468 .574-.649 1.288-.072 .294-.086 .462-.013 .167-.027 .8v.796h-.42q-.434 .014-.575 .055-.502 .126-.854 .492-.349 .362-.448 .882-.027 .095-.027 .529v4.775l.054 .154q.158 .52 .561 .862 .407 .341 .94 .399 .14 .028 4.269 .028 4.129 0 4.269-.028 .308-.027 .588-.167 .325-.154 .561-.441 .239-.287 .352-.653l.054-.154v-4.775q0-.434-.027-.529-.099-.52-.451-.882-.349-.366-.851-.492-.14-.041-.575-.055h-.42v-.796q-.014-.633-.027-.8-.014-.168-.086-.462-.181-.714-.666-1.302-.482-.588-1.152-.936-.827-.407-1.795-.352zM7.475 1.805q.756 .153 1.275 .741 .362 .407 .502 .927 .045 .194 .059 .379 .013 .181 .013 .711v.687h-4.648v-.755q0-.616 .02-.769 .021-.158 .093-.38 .222-.642 .748-1.07 .527-.427 1.196-.512 .141-.014 .363 0 .225 .013 .379 .041zM11.269 6.453q.127 .045 .233 .151 .105 .102 .146 .229 .014 .068 .014 2.505v2.099q-.014 .379-.027 .42-.099 .253-.352 .352l-.096 .041h-8.374l-.096-.041q-.112-.044-.164-.085-.048-.041-.113-.13-.061-.093-.082-.161-.02-.072-.02-2.495 0-2.423 .014-2.505 .041-.127 .14-.223 .099-.099 .225-.157 .055-.014 .698-.027h3.571 3.514q.714 0 .769 .027zM6.72 8.203q-.281 .058-.533 .308-.195 .198-.274 .386-.075 .188-.075 .441 0 .366 .181 .629 .239 .352 .608 .478 .373 .123 .742 0 .373-.126 .612-.478 .181-.263 .181-.629 0-.253-.078-.441-.076-.188-.27-.386-.253-.25-.547-.308-.113-.027-.274-.027-.16 0-.273 .027z"
        }
      ]
    },
    "layers": {
      "viewBox": "0 0 16 16",
      "paths": [
        {
          "d": "M7.824 .687q-.304 .016-.578 .129-.156 .063-2.941 1.336-2.785 1.274-2.922 1.336-.137 .063-.297 .223-.156 .16-.238 .289-.274 .496-.114 1.051 .161 .551 .657 .789 .175 .097 3 1.379 2.824 1.277 2.937 1.324 .305 .113 .649 .121 .343 .008 .664-.105 .093-.032 2.886-1.293 2.793-1.266 3.047-1.395 .305-.144 .465-.367 .305-.383 .305-.84 0-.457-.305-.84-.16-.207-.43-.336l-2.914-1.343-2.941-1.329q-.258-.113-.516-.129l-.191-.015q-.063 0-.223 .015zM8.191 2.031q.067 .031 2.84 1.289 2.778 1.254 2.922 1.336 .031 .016-.418 .227-.445 .207-2.414 1.101-2.898 1.313-3.012 1.336-.109 .024-.23-.008-.117-.031-2.992-1.335-2.871-1.305-2.856-1.321 .016-.015 2.848-1.304 2.832-1.29 2.93-1.321 .191-.062 .382 0zM1.121 7.375q-.191 .066-.305 .211-.144 .191-.144 .43 0 .367 .191 .679 .192 .313 .512 .489 .211 .097 3.051 1.386 2.84 1.285 2.949 1.317 .625 .211 1.25 .015 .078-.031 2.879-1.293 2.801-1.265 3.07-1.41 .356-.16 .555-.48 .199-.321 .199-.703 0-.161-.047-.289-.113-.223-.336-.336-.097-.047-.25-.047-.152 0-.261 .031-.161 .066-.282 .219-.121 .148-.152 .308v.114l-2.863 1.297q-2.848 1.281-2.93 1.312-.207 .078-.43 0-.097-.031-2.929-1.328l-2.832-1.281-.032-.129q-.046-.254-.234-.399-.184-.144-.422-.144-.129 0-.207 .031zM1.23 10.688q-.14 .015-.277 .113-.137 .094-.219 .222-.093 .207-.046 .481 .031 .238 .117 .418 .09 .176 .265 .351 .176 .176 .356 .254 .429 .227 3.172 1.457 2.746 1.231 2.843 1.262 .637 .195 1.278-.047 .176-.062 3.039-1.375 2.867-1.312 2.945-1.359 .242-.145 .41-.399 .168-.257 .207-.546 .039-.29-.066-.489-.102-.199-.309-.297-.113-.046-.257-.054-.145-.008-.239 .023-.176 .067-.297 .219-.121 .148-.152 .324l-.016 .098-2.847 1.297q-2.848 1.297-2.946 1.328-.191 .062-.414-.016-.113-.051-2.945-1.328l-2.832-1.297v-.047q0-.066-.051-.183-.047-.121-.094-.168-.238-.305-.625-.242z"
        }
      ]
    }
  };
  var textById = /* @__PURE__ */ new Map();
  for (const [text3, ...nodeIds] of textGroups) {
    for (const id of nodeIds) textById.set(id, text3);
  }
  function designText(id, fallback = "") {
    return textById.get(id) ?? fallback;
  }
  var aliases = {
    add: "plus",
    refresh: "refresh-cw",
    directories: "folder-cog",
    more: "ellipsis",
    back: "arrow-left",
    close: "x",
    local: "upload",
    tool: "monitor",
    github: "git-branch",
    agent: "bot",
    file: "file-text",
    archive: "file-archive",
    external: "external-link",
    lock: "lock-keyhole",
    success: "circle-check",
    warning: "circle-alert"
  };
  function icon(name2, size = 18) {
    const key = Object.hasOwn(aliases, name2) ? aliases[name2] : name2;
    const glyph2 = Object.hasOwn(glyphs, key) ? key : "file-text";
    const shape = glyphs[glyph2];
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("data-icon-name", glyph2);
    svg.setAttribute("viewBox", shape.viewBox);
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    for (const attrs of shape.paths) {
      const path = document.createElementNS(ns, "path");
      for (const [attribute, value] of Object.entries(attrs)) path.setAttribute(attribute, value);
      svg.append(path);
    }
    return svg;
  }
  function skillAppearance(name2) {
    return Object.hasOwn(appearances, name2) ? appearances[name2] : { icon: "file-text", color: "var(--sm-muted)" };
  }
  var templates = /* @__PURE__ */ new Map();
  function designFragment(name2) {
    if (!Object.hasOwn(markup, name2)) throw new RangeError(`Unknown design fragment: ${name2}`);
    let template = templates.get(name2);
    if (!template) {
      template = document.createElement("template");
      template.innerHTML = markup[name2];
      for (const slot of template.content.querySelectorAll("[data-pen-icon]")) {
        slot.append(icon(slot.dataset.penIcon, Number(slot.dataset.size)));
      }
      templates.set(name2, template);
    }
    return template.content.firstElementChild.cloneNode(true);
  }

  // control-icon.mjs
  var symbols = {
    "arrow-left": "chevron-left-outline-medium",
    "check": "check-outline-regular",
    "chevron-down": "chevron-down-outline-regular",
    "chevron-right": "chevron-right-outline-regular",
    "ellipsis": "ellipsis-outline-regular",
    "folder": "folder-close-regular",
    "folder-open": "folder-open-outline-regular",
    "git-branch": "branch-outline-regular",
    "plus": "plus-outline-regular",
    "refresh-cw": "refresh-outline-regular",
    "search": "search-outline-regular",
    "x": "close-outline-medium"
  };
  function controlIcon(name2, size = 16) {
    const id = `dsw-icon-${symbols[name2]}`;
    if (name2 === "chevron-right" && !document.getElementById(id)) {
      const fallback = icon("chevron-down", size);
      fallback.style.transform = "rotate(-90deg)";
      return fallback;
    }
    if (!symbols[name2] || !document.getElementById(id)) return icon(name2, size);
    const namespace = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(namespace, "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("data-icon", id);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const use = document.createElementNS(namespace, "use");
    use.setAttribute("href", `#${id}`);
    svg.append(use);
    return svg;
  }

  // skill-state.mjs
  var INVOCATION_FILTERS = [
    { value: "all", label: "全部", hint: "显示当前范围内的所有技能。" },
    { value: "canAuto", label: "自动", hint: "Agent 可以按需调用这些技能。" },
    { value: "canManual", label: "手动", hint: "你可以在对话中用斜杠命令调用这些技能。" }
  ];
  var channels = { both: "自动＋手动", model: "仅自动", manual: "仅手动", none: "不可调用" };
  var SKILL_STATE_FILTERS = [
    ...INVOCATION_FILTERS,
    ...Object.entries(channels).map(([value, label]) => ({ value, label, group: "channels" })),
    { value: "package", label: "包内引用", group: "reference" },
    { value: "excluded", label: "模式限制", group: "reason" },
    { value: "noTool", label: "模式未提供入口", group: "reason" },
    { value: "shadowed", label: "同名技能优先", group: "reason" },
    { value: "unavailable", label: "定义未生效", group: "reason" }
  ];
  var presetNames = /* @__PURE__ */ new Map([["standard", "标准模式"], ["cordis", "创造模式"], ["minimal", "极简模式"], ["ptc", "PTC 模式"]]);
  function modeName(mode) {
    return mode?.name || presetNames.get(mode?.id) || mode?.id || "";
  }
  function packageModes(pkg, mode) {
    if (mode?.source !== "all" || !pkg?.modeStates?.length) return "";
    const names = pkg.modeStates.filter((state) => state.available).map(modeName);
    return names.length ? `已注册模式：${names.join("、")}。` : "";
  }
  function groupMembers(entry) {
    return Array.isArray(entry) ? entry : entry?.members;
  }
  function skillState(entry, mode) {
    const members = groupMembers(entry);
    if (members) {
      const states = members.map((member) => skillState(member, mode));
      const referenced = states.some((state) => state.referenced);
      if (entry.pkg?.enabled === false) return {
        key: "off",
        label: "技能包已停用",
        detail: "启用技能包后可恢复各成员的调用设置。",
        model: false,
        user: false,
        referenced
      };
      const first = states[0];
      if (!first) return { key: "unavailable", label: "没有可见成员", detail: "当前模式未列出此技能包的成员。", model: false, user: false, referenced };
      const same = states.every((state) => state.key === first.key && state.label === first.label);
      const modelCount = states.filter((state) => state.model).length;
      const userCount = states.filter((state) => state.user).length;
      return {
        key: same ? first.key : "mixed",
        label: same ? first.label : "成员调用方式不同",
        detail: `${members.length} 个成员中，Agent 可调用 ${modelCount} 个，可手动调用 ${userCount} 个。${packageModes(entry.pkg, mode)}`,
        model: modelCount > 0,
        user: userCount > 0,
        referenced
      };
    }
    if (entry.modeStates?.length) {
      const selected = mode?.id && entry.modeStates.find((state) => state.id === mode.id);
      if (selected?.available) return definitionState({ ...selected, name: entry.name }, mode);
      if (selected) return definitionState({ name: entry.name, effective: false }, mode);
      if (mode?.source === "all" || !mode && entry.modeStates.length > 1) return acrossModes(entry);
    }
    return definitionState(entry, mode);
  }
  function definitionState(entry, mode) {
    const references = entry.referencedBy ?? [];
    function state(key2, label, reason, model2 = false, user2 = false) {
      const detail = references.length ? `${reason} 包内 ${references.join("、")} 的技能文档引用了此文件。` : reason;
      return { key: key2, label, detail, labels: references.length ? [label, "包内引用"] : [label], model: model2, user: user2, referenced: !!references.length };
    }
    const currentMode = modeName(mode) || "此模式";
    if (entry.excluded) return state("excluded", "模式限制", `${currentMode}的技能规则限制了 ${entry.name}。在此模式中，Agent 和手动命令都无法调用它。`);
    if (entry.invocationAvailable === false) return state("noTool", "模式未提供入口", `${currentMode}未提供技能调用工具，Agent 自动调用和对话中的手动命令均不可用。`);
    if (entry.packageEnabled === false || entry.package?.enabled === false) return state("off", "技能包已停用", "所属技能包已停用，Agent 和手动命令均无法调用此技能。启用技能包可恢复原有设置。");
    if (entry.manualCommand && (entry.shadowedBy || entry.effective === false)) {
      return state("manual", channels.manual, `Agent 按名称加载时会使用另一项同名技能。你可以在对话中输入 ${entry.manualCommand} 调用这个包的成员。`, false, true);
    }
    if (entry.shadowedBy) return state("shadowed", "同名技能优先", "按名称调用时会使用另一个来源的同名技能。");
    if (entry.effective === false) return state("unavailable", "定义未生效", "此来源的技能定义未在当前技能目录中生效。");
    const model = (entry.invocation?.modelInvocable ?? entry.enabled) === true;
    const command = entry.manualCommand || entry.invocation?.userInvocable === true && `/${entry.name}`;
    const user = Boolean(command);
    const key = model ? user ? "both" : "model" : user ? "manual" : "off";
    const agentDetail = model ? "任务需要时，Agent 可以自行加载这个技能。" : "Agent 不会自行加载这个技能。";
    const userDetail = user ? `你${model ? "也" : ""}可以在对话中输入 ${command} 手动调用。` : "此技能未提供手动调用命令。";
    return state(key, channels[key] || channels.none, agentDetail + userDetail, model, user);
  }
  function acrossModes(entry) {
    const groups = /* @__PURE__ */ new Map();
    const absent = [];
    const unknown = [];
    const references = /* @__PURE__ */ new Set();
    for (const variant of entry.modeStates) {
      const name2 = modeName(variant);
      if (variant.available == null) unknown.push(name2);
      if (variant.available === false) absent.push(name2);
      if (!variant.available) continue;
      for (const from of variant.referencedBy ?? []) references.add(from);
      const state = definitionState({ ...variant, name: entry.name, referencedBy: [] });
      const group = groups.get(state.detail) ?? { state, names: [] };
      group.names.push(name2);
      groups.set(state.detail, group);
    }
    const values = [...groups.values()];
    const model = values.some(({ state }) => state.model);
    const user = values.some(({ state }) => state.user);
    const bothTogether = values.some(({ state }) => state.model && state.user);
    const first = values[0]?.state;
    const key = model && user ? bothTogether ? "both" : "mixed" : model ? "model" : user ? "manual" : first?.key || "unavailable";
    const sameLabel = first && values.every(({ state }) => state.label === first.label);
    const label = sameLabel ? first.label : key === "mixed" ? "调用方式随模式变化" : channels[key] || channels.none;
    const detail = values.map(({ names, state }) => `在${names.join("、")}中，${state.detail}`).join(" ");
    const notes = [detail];
    if (absent.length) notes.push(`${absent.join("、")}未注册此技能。`);
    if (unknown.length) notes.push(`${unknown.join("、")}的目录尚未读全。`);
    if (references.size) notes.push(`包内 ${[...references].join("、")} 的技能文档引用了此文件。`);
    return {
      key,
      label,
      detail: notes.filter(Boolean).join(" "),
      model,
      user,
      labels: references.size ? [label, "包内引用"] : [label],
      referenced: references.size > 0
    };
  }
  function matchesSkillState(entry, filter = "all") {
    if (filter === "all") return true;
    const members = groupMembers(entry);
    if (members && entry.pkg?.enabled !== false) return members.some((member) => matchesSkillState(member, filter));
    const state = skillState(entry);
    if (filter === "canAuto") return state.model;
    if (filter === "canManual") return state.user;
    if (filter === "none") return !state.model && !state.user;
    if (filter === "package") return state.referenced;
    if (entry.modeStates?.length && ["both", "model", "manual", "excluded", "noTool", "shadowed", "unavailable"].includes(filter)) {
      return entry.modeStates.some((variant) => variant.available && (filter === "shadowed" && variant.shadowedBy || definitionState({ ...variant, name: entry.name }).key === filter));
    }
    return state.key === filter;
  }

  // mode-view.mjs
  function workspaceProjection({ items }) {
    const labels = /* @__PURE__ */ new Set(["全局技能"]);
    const duplicates = /* @__PURE__ */ new Set();
    for (const { title, path } of items) {
      const label = title || path;
      if (labels.has(label)) duplicates.add(label);
      labels.add(label);
    }
    const workspaces = items.map(({ workspaceId, title, path }) => ({
      id: workspaceId,
      name: duplicates.has(title) && title !== path ? `${title} · ${path}` : title || path
    }));
    return JSON.stringify(workspaces.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)));
  }
  function modeChoices(modes, selected) {
    const choices = /* @__PURE__ */ new Map([["", "全部模式"]]);
    for (const mode of modes) choices.set(mode.id, modeName(mode));
    if (selected && !choices.has(selected)) choices.set(selected, modeName({ id: selected }));
    return choices;
  }
  function workspaceChoices(workspaces) {
    return new Map([["", "全局技能"], ...workspaces.map(({ id, name: name2 }) => [id, name2])]);
  }
  function scopeMenuEntries(choices, selected, workspacesWithSkills) {
    return Array.from(choices, ([id, label], index) => {
      const entry = { action: id, label, checked: id === selected };
      if (workspacesWithSkills && id) {
        if (index === 1) entry.separatorBefore = true;
        entry.projectSkills = workspacesWithSkills.has(id);
      }
      return entry;
    });
  }
  function createScopeFilters(doc, { workspaceId, presetId, workspaces, onChange, menuTrigger, openMenu }) {
    const node = doc.createElement("div");
    node.className = "sm-ui-scope-filters";
    let changing = false;
    let workspacesWithSkills = /* @__PURE__ */ new Set();
    function field(text3, key, selected, initialChoices, choose, isWorkspace = false) {
      const label = doc.createElement("label");
      const trigger = doc.createElement("button");
      const value = doc.createElement("span");
      trigger.type = "button";
      trigger.className = "sm-ui-button sm-ui-scope-control";
      trigger.dataset.smFocus = key;
      trigger.append(value, controlIcon("chevron-down", 13));
      label.append(text3, trigger);
      node.append(label);
      let choices, updateOpenMenu;
      const entries = () => scopeMenuEntries(choices, selected, isWorkspace ? workspacesWithSkills : void 0);
      menuTrigger(trigger, text3, (first) => {
        updateOpenMenu = openMenu(trigger, "scope", entries(), (id) => choose(id, key), first);
      });
      function setChoices(next) {
        choices = next;
        value.textContent = choices.get(selected) || selected;
        trigger.title = `${text3} · ${value.textContent}`;
        trigger.setAttribute("aria-label", trigger.title);
        trigger.disabled = changing || choices.size < 2;
      }
      setChoices(initialChoices);
      return { trigger, setChoices, updateMenu: () => updateOpenMenu?.(entries()) };
    }
    const workspace = field(
      "工作区",
      "management-workspace",
      workspaceId,
      workspaceChoices(workspaces),
      (id, focus) => selectScope({ workspaceId: id, presetId, focus }),
      true
    );
    const mode = field(
      "模式",
      "management-mode",
      presetId,
      modeChoices([], presetId),
      (id, focus) => selectScope({ workspaceId, presetId: id, focus })
    );
    function selectScope(next) {
      if (changing || next.workspaceId === workspaceId && next.presetId === presetId) return;
      changing = true;
      node.setAttribute("aria-busy", "true");
      workspace.trigger.disabled = mode.trigger.disabled = true;
      onChange(next);
    }
    let previousModes;
    return {
      node,
      showAllModes() {
        selectScope({ workspaceId, presetId: "", focus: "management-mode" });
      },
      setWorkspacesWithSkills(ids) {
        workspacesWithSkills = new Set(ids);
        workspace.updateMenu();
      },
      setModes(modes) {
        if (modes === previousModes) return;
        previousModes = modes;
        mode.setChoices(modeChoices(modes, presetId));
      }
    };
  }

  // design.css
  var design_default = '/* Generated by scripts/export-design.py from Pen revision 2477404f4f5eb685874687e67f84ded723a6a45ba84077321b0aa13a1a595261. */\n\n.sm-design {\n  --sm-bg: var(--dsw-alias-bg-layer-1, #FFFFFF);\n  --sm-ink: var(--dsw-alias-label-primary, #0A0A0A);\n  --sm-muted: var(--dsw-alias-label-secondary, #5D5D5D);\n  --sm-line: var(--dsw-alias-border-l1, #E4E4E7);\n  --sm-soft: var(--dsw-alias-bg-layer-2, #F4F4F5);\n  --sm-overlay: var(--dsw-alias-bg-overlay, #FFFFFF);\n  --sm-control-line: var(--dsw-alias-border-l2, #D4D4D8);\n  --sm-focus: var(--dsw-alias-label-secondary, #71717A);\n  --sm-primary: var(--dsw-alias-label-primary, #151515);\n  --sm-on-primary: var(--dsw-alias-bg-layer-1, #FFFFFF);\n  --sm-switch-off: var(--dsw-alias-border-l2, #CACDD0);\n  --sm-switch-on: var(--dsw-alias-label-primary, #33373B);\n  --sm-space-4: 4px;\n  --sm-space-8: 8px;\n  --sm-space-12: 12px;\n  --sm-space-16: 16px;\n  --sm-control-h: 36px;\n  --sm-radius: 10px;\n  --sm-font: "PingFang SC", system-ui, sans-serif;\n  --sm-font-mono: "Menlo", ui-monospace, monospace;\n  --sm-content-width: 1072px;\n  --sm-header-h: 64px;\n  --sm-row-h: 67px;\n  --sm-row-gap: 9px;\n  --sm-search-h: 40px;\n  --sm-search-radius: 9px;\n  --sm-menu-add-w: 324px;\n  --sm-menu-sort-w: 192px;\n  --sm-menu-row-w: 196px;\n  --sm-menu-shadow: 0px 2px 5px #0000000A, 0px 5px 17px #00000012;\n}\n\n.sm-flow[data-view="local"] {\n  --smf-width: 556px;\n  --smf-min-height: 461px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="tool"] {\n  --smf-width: 584px;\n  --smf-min-height: 417px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="github"] {\n  --smf-width: 584px;\n  --smf-min-height: 480px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="tool-skills"] {\n  --smf-width: 584px;\n  --smf-min-height: 530px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="github-skills"] {\n  --smf-width: 584px;\n  --smf-min-height: 524px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="agent"] {\n  --smf-width: 550px;\n  --smf-min-height: 404px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="archive"] {\n  --smf-width: 552px;\n  --smf-min-height: 453px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="review"] {\n  --smf-width: 552px;\n  --smf-min-height: 466px;\n  --sm-dialog-radius: 14px;\n  --sm-dialog-shadow: 0px 2px 5px #0000000A, 0px 10px 36px #00000012;\n}\n\n.sm-flow[data-view="working"] {\n  --smf-width: 496px;\n  --smf-min-height: 241px;\n  --sm-dialog-radius: 16px;\n  --sm-dialog-shadow: 0px 2px 5px #11182412, 0px 11px 36px #11182417;\n}\n\n.sm-flow[data-view="error"] {\n  --smf-width: 496px;\n  --smf-min-height: 320px;\n  --sm-dialog-radius: 16px;\n  --sm-dialog-shadow: 0px 2px 5px #11182412, 0px 11px 36px #11182417;\n}\n\n.sm-flow[data-view="conflict"] {\n  --smf-width: 496px;\n  --smf-min-height: 320px;\n  --sm-dialog-radius: 16px;\n  --sm-dialog-shadow: 0px 2px 5px #11182412, 0px 11px 36px #11182417;\n}\n\n.sm-pen-header [data-part="title"] {\n  font-family: "PingFang SC", system-ui, sans-serif;\n  font-size: 24px;\n  font-weight: 600;\n  text-align: left;\n  color: var(--sm-ink);\n}\n\n.sm-pen-header [data-part="description"] {\n  font-family: "PingFang SC", system-ui, sans-serif;\n  font-size: 14px;\n  font-weight: 400;\n  text-align: left;\n  color: var(--sm-muted);\n}\n\n.sm-pen-header [data-part="directories"] {\n  border-radius: 8px;\n}\n\n.sm-pen-header [data-part="directories-label"] {\n  font-family: "PingFang SC", system-ui, sans-serif;\n  font-size: 14px;\n  font-weight: 500;\n  text-align: center;\n  color: var(--dsw-alias-label-primary, #464646);\n}\n\n.sm-pen-header [data-part="refresh"] {\n  border-radius: 8px;\n  border: 1px solid var(--sm-line);\n  background-color: var(--sm-bg);\n}\n\n.sm-pen-header [data-part="refresh-label"] {\n  font-family: "PingFang SC", system-ui, sans-serif;\n  font-size: 14px;\n  font-weight: 500;\n  text-align: center;\n  color: var(--sm-ink);\n}\n\n.sm-pen-header [data-part="split"] {\n  border-radius: 9px;\n  background-color: var(--sm-primary);\n}\n\n.sm-pen-header [data-part="add-label"] {\n  font-family: "PingFang SC", system-ui, sans-serif;\n  font-size: 14px;\n  font-weight: 500;\n  text-align: center;\n  color: var(--sm-on-primary);\n}\n\n.sm-pen-header [data-part="divider"] {\n  background-color: color-mix(in srgb, var(--sm-on-primary) 32%, var(--sm-primary));\n}\n\n.sm-pen-row [data-part="tile"] {\n  border-radius: 12px;\n  border: 1px solid var(--sm-line);\n  background-color: var(--sm-bg);\n}\n\n.sm-pen-row [data-part="title"] {\n  font-family: Georgia, system-ui, sans-serif;\n  font-size: 17px;\n  font-weight: 600;\n  text-align: left;\n  color: var(--sm-ink);\n}\n\n.sm-pen-row [data-part="description"] {\n  font-family: "PingFang SC", system-ui, sans-serif;\n  font-size: 14px;\n  font-weight: 400;\n  text-align: left;\n  color: var(--sm-muted);\n}\n\n.sm-pen-row [data-part="switch"] {\n  border-radius: 10px;\n  background-color: var(--sm-switch-off);\n}\n\n.sm-pen-row [data-part="thumb"] {\n  border-radius: 50%;\n  background-color: var(--sm-on-primary);\n}\n\n.sm-pen-header, .sm-pen-row, .sm-pen-header *, .sm-pen-row * { box-sizing: border-box; }\n.sm-pen-header, .sm-pen-row { color: var(--sm-ink); font-family: var(--sm-font); }\n.sm-pen-header button, .sm-pen-row button {\n  appearance: none;\n  margin: 0;\n  padding: 0;\n  border: 0;\n  background: transparent;\n  color: inherit;\n  font: inherit;\n  line-height: normal;\n  cursor: pointer;\n}\n.sm-pen-header button:focus-visible, .sm-pen-row button:focus-visible {\n  outline: 2px solid var(--sm-focus);\n  outline-offset: 2px;\n}\n.sm-pen-header button:disabled, .sm-pen-row button:disabled { opacity: .55; cursor: default; }\n.sm-pen-header [data-pen-icon], .sm-pen-row [data-pen-icon] { display: inline-flex; flex: none; }\n.sm-pen-header {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: flex-start;\n  justify-content: space-between;\n  column-gap: var(--sm-space-16);\n  row-gap: var(--sm-space-12);\n  min-height: var(--sm-header-h);\n}\n.sm-pen-header [data-part="heading"] { flex: 1 1 18rem; min-width: 0; }\n.sm-pen-header [data-part="title"], .sm-pen-header [data-part="description"] { margin: 0; line-height: 1.4; }\n.sm-pen-header [data-part="description"] { margin-top: 3.4px; }\n.sm-pen-header [data-part="actions"] {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 12px;\n  max-width: 100%;\n  margin-top: 1px;\n}\n.sm-pen-header button {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  gap: 4px;\n  height: var(--sm-control-h);\n  white-space: nowrap;\n}\n.sm-pen-header [data-part="directories"] { min-width: 103px; }\n.sm-pen-header [data-part="refresh"] { min-width: 86px; }\n.sm-pen-header [data-part="split"] { display: inline-flex; color: var(--sm-on-primary); }\n.sm-pen-header [data-part="add"] { min-width: 96px; border-radius: inherit; }\n.sm-pen-header [data-part="add-menu"] { position: relative; width: 35px; border-radius: inherit; }\n.sm-pen-header [data-part="divider"] {\n  position: absolute;\n  inset-inline-start: 0;\n  width: 1px;\n  height: 24px;\n}\n.sm-pen-header :is([data-part="directories"], [data-part="refresh"]):hover:enabled,\n.sm-pen-row [data-part="more"]:hover:enabled { background: var(--sm-soft); }\n.sm-pen-header :is([data-part="add"], [data-part="add-menu"]):hover:enabled,\n.sm-pen-header [data-part="add-menu"][aria-expanded="true"] { background: color-mix(in srgb, var(--sm-on-primary) 13%, var(--sm-primary)); }\n.sm-pen-row {\n  display: grid;\n  grid-template-columns: minmax(0, 1fr) auto auto;\n  align-items: center;\n  gap: clamp(var(--sm-space-8), 2.5%, 24px);\n  min-height: var(--sm-row-h);\n}\n.sm-pen-row [data-part="open"] {\n  display: flex;\n  align-items: center;\n  gap: 15px;\n  min-width: 0;\n  min-height: var(--sm-row-h);\n  text-align: start;\n  border-radius: var(--sm-radius);\n}\n.sm-pen-row [data-part="open"]:hover:enabled [data-part="title"] { text-decoration: underline; text-underline-offset: .16em; }\n.sm-pen-row [data-part="tile"] {\n  display: grid;\n  flex: none;\n  place-items: center;\n  width: 50px;\n  height: 50px;\n}\n.sm-pen-row [data-part="copy"] { display: grid; gap: 2.2px; min-width: 0; }\n.sm-pen-row :is([data-part="title"], [data-part="description"]) {\n  display: block;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  line-height: 1.4;\n}\n.sm-pen-row [data-part="more"] {\n  display: grid;\n  place-items: center;\n  width: 32px;\n  height: 32px;\n  border-radius: 6px;\n  color: var(--sm-muted);\n}\n.sm-pen-row [data-part="switch"] {\n  position: relative;\n  width: 34px;\n  height: 20px;\n}\n.sm-pen-row [data-part="switch"][aria-checked="true"] { background: var(--sm-switch-on); }\n.sm-pen-row [data-part="thumb"] {\n  display: block;\n  position: absolute;\n  inset-inline-start: 2px;\n  top: 2px;\n  width: 16px;\n  height: 16px;\n}\n.sm-pen-row [aria-checked="true"] [data-part="thumb"] { inset-inline-start: 16px; }\n';

  // ui.css
  var ui_default = `.sm-manager {
  --sm-ui-overlay: var(--dsw-alias-bg-overlay, var(--sm-bg));
  --sm-ui-success: var(--dsw-alias-state-success-primary, var(--sm-ink));
  --sm-ui-error: var(--dsw-alias-state-error-primary, var(--sm-ink));
  --sm-ui-focus: var(--dsw-alias-brand-primary, var(--sm-ink));
  --sm-ui-shadow: var(--sm-menu-shadow);
  --sm-ui-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  container: sm-ui / inline-size;
  position: relative;
  isolation: isolate;
  display: flex;
  flex: 1 1 auto;
  inline-size: 100%;
  block-size: 100%;
  min-inline-size: 0;
  min-block-size: 0;
  overflow: hidden;
  text-align: start;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.5;
  color: var(--sm-ink);
  background: var(--sm-bg);
}

.sm-manager *, .sm-manager *::before, .sm-manager *::after { box-sizing: border-box; }
.sm-manager [hidden] { display: none !important; }
.sm-manager :where([class^="sm-ui-"]) :where(button, input) { font-family: inherit; }
.sm-manager :where(button, input, summary):focus-visible { outline: 2px solid var(--sm-ui-focus); outline-offset: 2px; }
.sm-manager :where(button):disabled { cursor: default; }
.sm-manager :where(svg) { flex: none; }

.sm-ui-scroll {
  flex: 1 1 auto;
  min-inline-size: 0;
  min-block-size: 0;
  overflow: auto;
  overscroll-behavior: contain;
}

.sm-ui-page {
  inline-size: 100%;
  max-inline-size: calc(var(--sm-content-width) + 112px);
  min-block-size: 100%;
  margin-inline: auto;
  padding: 75px 56px 64px;
}

.sm-ui-page:not([data-view="list"]) { padding-block-start: 63px; }
.sm-ui-library, .sm-ui-subpage { min-inline-size: 0; }
.sm-ui-library > :first-child { min-block-size: var(--sm-header-h); }
.sm-ui-subpage :where(h1, h2, h3, p, dl, dt, dd, pre):not(:where(.sm-document-scroll *)),
.sm-ui-empty :where(h3, p), .sm-ui-dialog :where(h2, p) { margin: 0; }
.sm-ui-subpage h2:not(:where(.sm-document-scroll *)) { font-size: 17px; line-height: 25px; font-weight: 600; color: var(--sm-ink); }
.sm-ui-heading { overflow-wrap: anywhere; font-size: 24px; line-height: 32px; font-weight: 600; color: var(--sm-ink); }
.sm-ui-heading:focus { outline: none; }
.sm-ui-subtitle { color: var(--sm-muted); font-size: 14px; line-height: 21px; overflow-wrap: anywhere; }
.sm-ui-button, .sm-ui-tab, .sm-ui-sort, .sm-ui-back, .sm-ui-icon-button, .sm-ui-text-action,
.sm-ui-dir-remove, .sm-ui-dialog-close, .sm-ui-toast-close, .sm-ui-menu-item, .sm-ui-detail-switch {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  padding: 0;
  font: inherit;
  color: inherit;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.sm-ui-button {
  gap: 7px;
  flex: none;
  min-block-size: var(--sm-control-h, 36px);
  padding: 0 15px;
  color: var(--sm-ink);
  background: var(--sm-bg);
  border: 1px solid var(--sm-line);
  border-radius: var(--sm-radius, 8px);
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
}
.sm-ui-button:not(:disabled):hover, .sm-ui-button:not(:disabled):active { background: var(--sm-soft); }
.sm-ui-primary { background: var(--sm-ink); border-color: var(--sm-ink); color: var(--sm-bg); }
.sm-ui-primary:not(:disabled):hover, .sm-ui-primary:not(:disabled):active {
  background: color-mix(in srgb, var(--sm-ink) 84%, var(--sm-bg));
}
.sm-ui-button:disabled { opacity: .47; }
.sm-ui-text-action { flex: none; min-block-size: 28px; padding-inline: 6px; border-radius: 5px; font-weight: 600; color: var(--sm-ink); }
.sm-ui-text-action:hover, .sm-ui-icon-button:hover, .sm-ui-back:hover, .sm-ui-dir-remove:hover,
.sm-ui-dialog-close:hover, .sm-ui-toast-close:hover { background: var(--sm-soft); }

/* Library geometry follows the main-content frame, inside the host's central panel. */
.sm-ui-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-block-start: 17px; }
.sm-ui-tab { padding-inline: 15px; block-size: 31px; border-radius: 6px; color: var(--sm-muted); font-size: 14px; }
.sm-ui-tab:first-child { min-inline-size: 59px; }
.sm-ui-tab[aria-selected="true"], .sm-ui-tab:hover { background: var(--sm-soft); color: var(--sm-ink); }
.sm-ui-tab[aria-selected="true"] { font-weight: 500; }
.sm-ui-search {
  display: flex;
  align-items: center;
  gap: 8px;
  inline-size: 100%;
  block-size: var(--sm-search-h);
  margin-block-start: 13px;
  padding-inline: 12px 7px;
  border: 1px solid var(--sm-line);
  border-radius: var(--sm-search-radius);
  background: var(--sm-bg);
  color: var(--sm-muted);
  cursor: text;
}
.sm-ui-search:focus-within { border-color: var(--sm-ui-focus); }
.sm-ui-search .sm-ui-search-input {
  appearance: none;
  min-inline-size: 0;
  flex: 1;
  block-size: 100%;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--sm-ink);
  outline: none;
  box-shadow: none;
  font: inherit;
}
.sm-ui-search-input::placeholder { color: var(--sm-muted); opacity: 1; }
.sm-ui-search-input::-webkit-search-cancel-button, .sm-ui-search-input::-webkit-search-decoration { -webkit-appearance: none; }
.sm-ui-icon-button, .sm-ui-toast-close { flex: none; inline-size: 27px; block-size: 27px; border-radius: 5px; color: var(--sm-muted); }
.sm-ui-summary { display: flex; align-items: center; gap: 10px; min-block-size: 28px; margin-block-start: 30px; }
.sm-ui-list-title { flex: none; margin: 0; color: var(--sm-muted); font-size: 15px; line-height: 22px; font-weight: 600; }
.sm-ui-count { color: var(--sm-muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.sm-ui-scan-status { color: var(--sm-muted); font-size: 13px; }
.sm-ui-sort { min-block-size: 28px; margin-inline-start: auto; padding-inline: 6px 2px; gap: 9px; white-space: nowrap; border-radius: 6px; font-size: 13px; color: var(--sm-muted); }
.sm-ui-sort:hover, .sm-ui-sort[aria-expanded="true"] { color: var(--sm-ink); background: var(--sm-soft); }
.sm-ui-rows { display: grid; gap: var(--sm-row-gap); margin-block-start: 13px; }
.sm-ui-rows:empty { display: none; }
.sm-ui-library-groups { display: grid; gap: 32px; margin-block-start: 16px; }
.sm-ui-project-filter-hint { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-block-start: 16px; color: var(--sm-muted); font-size: 13px; overflow-wrap: anywhere; }
.sm-ui-library-groups:not(:has(> :not([hidden]))) { display: none; }
.sm-ui-group-head { display: flex; align-items: center; gap: 8px; }
.sm-ui-group-title { margin: 0; color: var(--sm-ink); font: 500 14px/22px var(--sm-font); }
.sm-manager :is(.sm-ui-group-more, .sm-ui-group-back) {
  display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 4px;
  height: 28px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-sm, 8px);
  background: transparent; color: color-mix(in srgb, var(--sm-muted) 60%, var(--sm-tertiary));
  font: 400 14px/22px var(--sm-font); cursor: pointer;
}
.sm-manager .sm-ui-group-more { margin-inline: auto -8px; }
.sm-manager :is(.sm-ui-group-more, .sm-ui-group-back):active { background: var(--sm-active); }
.sm-manager :is(.sm-ui-group-more, .sm-ui-group-back):focus-visible { color: var(--sm-muted); outline: 2px solid var(--dsw-alias-state-business-primary); }
@media (hover: hover) {
  .sm-manager :is(.sm-ui-group-more, .sm-ui-group-back):hover { background: var(--sm-hover); color: var(--sm-muted); }
}
.sm-manager .sm-ui-more-head { display: flex; align-items: center; gap: 8px; }
.sm-manager .sm-ui-group-back { width: 28px; padding: 0; color: var(--sm-muted); }
.sm-manager .sm-ui-group-back svg { width: 20px; height: 20px; }
.sm-manager .sm-ui-more-page .sm-ui-rows { margin-block-start: 24px; }
.sm-ui-fixed-state { white-space: nowrap; }
.sm-manager .sm-ui-package-card { grid-template-columns: minmax(0, 1fr); }
.sm-manager .sm-ui-package-card [data-part="title"] { display: flex; align-items: baseline; gap: 8px; }
.sm-ui-package-card [data-part="title"] > :first-child { overflow: hidden; text-overflow: ellipsis; }
.sm-ui-package-kind { flex: none; color: var(--sm-muted); font: 400 12px/18px var(--sm-font); }
.sm-ui-package-trail { display: inline-flex; flex: none; align-items: center; gap: 6px; margin-inline-start: auto; color: var(--sm-muted); pointer-events: none; }
.sm-ui-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.sm-ui-row-source { margin-inline-start: 8px; font: 400 12px/1.4 var(--sm-font); color: var(--sm-muted); }
.sm-ui-library [role="switch"][aria-busy="true"], .sm-ui-detail-switch[aria-busy="true"] { cursor: progress; }
.sm-ui-library [data-part="switch"][aria-busy="true"] [data-part="thumb"]::after,
.sm-ui-detail-switch[aria-busy="true"] > span::after {
  content: "";
  position: absolute;
  inset: 3px;
  border: 1.5px solid var(--sm-ink);
  border-inline-end-color: transparent;
  border-radius: 50%;
  animation: sm-ui-rotate .9s linear infinite;
}
.sm-ui-library [data-part="refresh"][aria-busy="true"] svg { animation: sm-ui-rotate .9s linear infinite; }
@keyframes sm-ui-rotate { to { transform: rotate(360deg); } }
.sm-ui-list-status:not([hidden]) { margin-block-start: 12px; }
.sm-ui-warning { display: flex; gap: 16px; align-items: center; justify-content: space-between; margin-block: 8px; padding: 9px 12px; background: var(--sm-soft); border-radius: var(--sm-radius, 8px); font-size: 13px; overflow-wrap: anywhere; }
.sm-ui-warnings { display: block; color: var(--sm-muted); }
.sm-ui-warnings summary { width: fit-content; color: var(--sm-ink); cursor: pointer; }
.sm-ui-warnings p { margin: 5px 0 0; }
.sm-ui-empty { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 45px 10px 30px; }
.sm-ui-empty h3 { max-inline-size: 100%; margin-block-start: 17px; font-size: 18px; font-weight: 600; line-height: 29px; overflow-wrap: anywhere; }
.sm-ui-empty p { margin-block-start: 7px; color: var(--sm-muted); line-height: 23px; }
.sm-ui-empty .sm-ui-button { min-inline-size: 104px; margin-block-start: 18px; }

.sm-ui-menu {
  position: absolute;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 2px;
  inline-size: var(--sm-menu-row-w);
  max-inline-size: calc(100% - 12px);
  padding: 5px;
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--sm-ui-overlay);
  color: var(--sm-ink);
  border: 1px solid var(--sm-line);
  border-radius: 10px;
  box-shadow: var(--sm-ui-shadow);
}
.sm-ui-menu-add { inline-size: var(--sm-menu-add-w); padding-block: 6px 7px; border-radius: 12px; }
.sm-ui-menu-sort { inline-size: var(--sm-menu-sort-w); }
.sm-ui-menu-item { flex: none; min-block-size: 32px; padding: 5px 10px; justify-content: start; gap: 10px; border-radius: 6px; text-align: start; }
.sm-ui-menu-item:focus { outline: none; }
.sm-ui-menu-item:focus-visible, .sm-ui-menu-item:not(:disabled):hover { background: var(--sm-soft); }
.sm-ui-menu-item:disabled { opacity: .5; }
.sm-ui-menu-item > svg { color: var(--sm-muted); }
.sm-ui-menu-sort .sm-ui-menu-item { justify-content: space-between; }
.sm-ui-menu-copy { display: flex; flex-direction: column; min-inline-size: 0; }
.sm-ui-menu-label { font-size: 14px; line-height: 20px; }
.sm-ui-menu-description { margin-block-start: 3px; font-size: 13px; line-height: 19px; color: var(--sm-muted); overflow-wrap: anywhere; }
.sm-ui-menu-add .sm-ui-menu-item { min-block-size: 57px; padding-inline: 12px 8px; gap: 13px; }
.sm-ui-menu-add .sm-ui-menu-label { font-size: 15px; font-weight: 500; line-height: 21px; }
.sm-ui-menu-divider { flex: none; margin: 2px 6px; border-block-start: 1px solid var(--sm-line); }
.sm-ui-toasts { position: absolute; z-index: 5; inset-inline-end: max(56px, calc((100% - var(--sm-content-width)) / 2)); inset-block-end: 12px; display: grid; justify-items: end; gap: 8px; max-inline-size: calc(100% - 32px); pointer-events: none; }
.sm-ui-toast { display: flex; align-items: center; gap: 10px; min-block-size: 44px; max-inline-size: 100%; padding: 6px 12px 6px 15px; border: 1px solid var(--sm-line); border-radius: 9px; background: var(--sm-ui-overlay); color: var(--sm-ink); box-shadow: var(--sm-ui-shadow); pointer-events: auto; }
.sm-ui-notice-glyph { display: flex; align-items: center; color: var(--sm-ui-success); }
.sm-ui-toast-error .sm-ui-notice-glyph { color: var(--sm-ui-error); }
.sm-ui-notice-text { overflow-wrap: anywhere; }
.sm-ui-toast:has(.sm-ui-text-action) { min-inline-size: min(342px, 100%); }
.sm-ui-toast .sm-ui-text-action { margin-inline-start: auto; }

.sm-ui-back { gap: 9px; min-block-size: 29px; padding-inline: 2px 7px; border-radius: 5px; color: var(--sm-muted); }
.sm-ui-detail-head { display: flex; gap: 19px; align-items: center; margin-block-start: 28px; padding-block-end: 32px; border-block-end: 1px solid var(--sm-line); }
.sm-ui-detail-tile { flex: none; display: grid; place-items: center; inline-size: 58px; block-size: 58px; border: 1px solid var(--sm-line); border-radius: 13px; background: var(--sm-bg); }
.sm-ui-detail-copy { flex: 1; min-inline-size: 0; }
.sm-ui-detail-copy .sm-ui-heading { font-family: Georgia, "Times New Roman", "PingFang SC", serif; font-size: 25px; line-height: 32px; }
.sm-ui-detail-copy .sm-ui-subtitle { margin-block-start: 5px; }
.sm-ui-detail-head > .sm-ui-button { min-inline-size: 128px; }
.sm-ui-detail-head + .sm-ui-subtitle { margin-block-start: 24px; }
.sm-ui-detail-status { display: flex; align-items: center; gap: 28px; padding-block: 25px 30px; border-block-end: 1px solid var(--sm-line); }
.sm-ui-status-copy { flex: 1; min-inline-size: 0; }
.sm-ui-status-copy h2 { font-size: 16px; line-height: 24px; font-weight: 500; }
.sm-ui-status-copy p { margin-block-start: 5px; }
.sm-ui-state-label { color: var(--sm-muted); white-space: nowrap; }
.sm-ui-detail-switch { flex: none; position: relative; inline-size: 34px; block-size: 20px; border-radius: 999px; background: var(--sm-switch-off); }
.sm-ui-detail-switch::before { content: ""; position: absolute; inset: -6px -3px; }
.sm-ui-detail-switch > span { position: absolute; inset-inline-start: 2px; inline-size: 16px; block-size: 16px; border-radius: 50%; background: var(--sm-on-primary); transition: inset-inline-start .13s; }
.sm-ui-detail-switch[aria-checked="true"] { background: var(--sm-switch-on); }
.sm-ui-detail-switch[aria-checked="true"] > span { inset-inline-start: 16px; }
.sm-ui-detail-switch[aria-disabled="true"] { opacity: .65; }
.sm-ui-detail-section { padding-block: 27px 25px; border-block-end: 1px solid var(--sm-line); }
.sm-ui-instructions { border-block-end: 0; }
.sm-ui-location { margin-block-start: 18px !important; }
.sm-ui-location-row { display: grid; grid-template-columns: 100px minmax(0, 1fr); gap: 16px; align-items: center; min-block-size: 48px; }
.sm-ui-location-row dt { color: var(--sm-muted); }
.sm-ui-location-row dd { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; min-inline-size: 0; overflow-wrap: anywhere; font-family: var(--sm-ui-mono); }
.sm-ui-origin dd { font-family: inherit; }
.sm-ui-location .sm-ui-button { min-inline-size: 89px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
.sm-ui-instructions > :is(.sm-document-scroll, .sm-ui-subtitle) { margin-block-start: 20px; }
.sm-document-scroll {
  min-inline-size: 0;
  /* Keep the native document's sticky toolbars below the manager's overlays. */
  isolation: isolate;
}
.sm-document-scroll [data-detail-document] > [role="region"] { overscroll-behavior-y: contain; }

.sm-ui-dir-head { display: flex; align-items: start; justify-content: space-between; gap: 18px; margin-block-start: 24px; padding-block-end: 20px; border-block-end: 1px solid var(--sm-line); }
.sm-ui-dir-head .sm-ui-subtitle { margin-block-start: 6px; }
.sm-ui-dir-head .sm-ui-primary { min-inline-size: 114px; }
.sm-ui-destinations { margin-block-start: 26px; }
.sm-ui-dir-table { inline-size: 100%; margin-block-start: 20px; table-layout: fixed; border-collapse: collapse; }
.sm-ui-dir-table th, .sm-ui-dir-table td { padding: 0 12px 0 0; text-align: start; vertical-align: middle; border-block-end: 1px solid var(--sm-line); }
.sm-ui-dir-table th { block-size: 32px; font-size: 13px; font-weight: 400; color: var(--sm-muted); }
.sm-ui-dir-table th:nth-child(1) { inline-size: 31%; }
.sm-ui-dir-table th:nth-child(2) { inline-size: 42.6%; }
.sm-ui-dir-table th:last-child { inline-size: 64px; }
.sm-ui-dir-table th:last-child, .sm-ui-dir-table td:last-child { text-align: center; padding-inline-end: 0; }
.sm-ui-dir-table td { block-size: 68px; padding-block: 8px; overflow-wrap: anywhere; }
.sm-ui-dir-name { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; min-inline-size: 0; }
.sm-ui-dir-name strong, .sm-ui-remove-target strong { font-size: 15px; font-weight: 500; color: var(--sm-ink); }
.sm-ui-dir-tile { flex: none; display: grid; place-items: center; inline-size: 34px; block-size: 34px; margin-inline-end: 7px; color: var(--sm-muted); border-radius: 8px; background: var(--sm-soft); }
.sm-ui-badge { flex: none; padding: 3px 9px; font-size: 12px; line-height: 18px; background: var(--sm-soft); border-radius: 5px; }
.sm-ui-dir-path { font-family: var(--sm-ui-mono); font-size: 14px; }
.sm-ui-dir-remove { min-inline-size: 60px; min-block-size: 36px; padding-inline: 8px; border-radius: 6px; font-weight: 500; }
.sm-ui-readonly-note { margin-inline-start: 6px; color: var(--sm-muted); font-size: 12px; white-space: nowrap; }
.sm-ui-auto-dirs { margin-block-start: 40px; }
.sm-ui-auto-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.sm-ui-readonly { display: inline-flex; align-items: center; gap: 8px; color: var(--sm-muted); font-size: 13px; }
.sm-ui-auto-dirs > .sm-ui-subtitle { margin-block-start: 6px; }
.sm-ui-discovered-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px 0; margin-block-start: 14px !important; padding: 15px 0; border-radius: var(--sm-radius, 8px); background: var(--sm-soft); }
.sm-ui-discovered { position: relative; min-inline-size: 0; padding-inline: 20px; }
.sm-ui-discovered:not(:nth-child(3n + 1))::before { content: ""; position: absolute; inset-inline-start: 0; inset-block: 3px; border-inline-start: 1px solid var(--sm-line); }
.sm-ui-discovered dt { color: var(--sm-muted); font-size: 13px; line-height: 19px; overflow-wrap: anywhere; }
.sm-ui-discovered dd { margin-block-start: 6px; font-family: var(--sm-ui-mono); line-height: 22px; overflow-wrap: anywhere; }
.sm-ui-no-dirs { margin-block-start: 14px !important; padding: 14px 20px; color: var(--sm-muted); background: var(--sm-soft); border-radius: var(--sm-radius, 8px); }
.sm-ui-destinations > .sm-ui-subtitle { margin-block-start: 14px; }

/* Native dialogs stay in the host document and share its theme and keyboard focus scope. */
.sm-ui-dialog {
  position: fixed;
  inset: 0;
  inline-size: 520px;
  max-inline-size: calc(100vw - 24px);
  max-block-size: calc(100dvh - 24px);
  margin: auto;
  padding: 0;
  overflow: auto;
  overscroll-behavior: contain;
  color: var(--sm-ink);
  background: var(--sm-ui-overlay);
  border: 1px solid var(--sm-line);
  border-radius: 14px;
  box-shadow: var(--sm-ui-shadow);
  font: inherit;
}
.sm-ui-dialog::backdrop { background: color-mix(in srgb, CanvasText 23%, transparent); }
.sm-ui-remove-dialog { inline-size: 496px; }
.sm-ui-dialog-head { position: relative; padding: 19px 54px 0 24px; }
.sm-ui-dialog-head h2 { font-size: 20px; font-weight: 600; line-height: 29px; }
.sm-ui-dialog-head .sm-ui-subtitle { margin-block-start: 6px; }
.sm-ui-dialog-close { position: absolute; top: 13px; right: 16px; inline-size: 36px; block-size: 36px; color: var(--sm-muted); border-radius: 7px; }
.sm-ui-dialog-content { padding: 20px 23px 26px; }
.sm-ui-field-label { display: block; margin-block-end: 5px; color: var(--sm-ink); font-size: 14px; line-height: 21px; }
.sm-ui-path-line + .sm-ui-field-label { margin-block-start: 19px; }
.sm-ui-input { appearance: none; inline-size: 100%; min-inline-size: 0; block-size: 40px; margin: 0; padding: 8px 12px; border: 1px solid var(--sm-line); border-radius: var(--sm-radius, 8px); color: var(--sm-ink); background: var(--sm-bg); font: inherit; }
.sm-ui-path-line { display: flex; gap: 10px; }
.sm-ui-path-input { font-family: var(--sm-ui-mono); }
.sm-ui-browse { min-inline-size: 126px; min-block-size: 40px; }
.sm-ui-dialog-footer { display: flex; justify-content: end; align-items: center; gap: 10px; padding: 13px 23px 14px; border-block-start: 1px solid var(--sm-line); }
.sm-ui-dialog-footer .sm-ui-button { min-inline-size: 66px; }
.sm-ui-dialog-footer .sm-ui-primary { min-inline-size: 92px; }
.sm-ui-remove-dialog .sm-ui-dialog-content { padding-block: 23px 22px; }
.sm-ui-remove-target { display: flex; align-items: center; gap: 14px; min-block-size: 62px; padding: 8px 14px; border-radius: 8px; background: var(--sm-soft); }
.sm-ui-remove-target > div { display: grid; gap: 4px; min-inline-size: 0; overflow-wrap: anywhere; }
.sm-ui-remove-target span { font-family: var(--sm-ui-mono); font-size: 13px; color: var(--sm-muted); }
.sm-ui-remove-copy { margin-block-start: 17px !important; line-height: 23px; }
.sm-ui-form-error { margin-block-start: 12px !important; color: var(--sm-ui-error); overflow-wrap: anywhere; }

@container sm-ui (max-width: 900px) {
  .sm-ui-page { padding: 56px 36px 48px; }
  .sm-ui-page:not([data-view="list"]) { padding-block-start: 44px; }
  .sm-ui-toasts { inset-inline-end: 28px; }
  .sm-ui-dir-table th:nth-child(1) { inline-size: 34%; }
  .sm-ui-dir-table th:nth-child(2) { inline-size: 40%; }
}

@container sm-ui (max-width: 680px) {
  .sm-ui-page { padding: 32px 22px 44px; }
  .sm-ui-page:not([data-view="list"]) { padding-block-start: 23px; }
  .sm-ui-tabs { margin-block-start: 20px; }
  .sm-ui-toasts { inset-inline-end: 14px; inset-block-end: 10px; }
  .sm-ui-summary { margin-block-start: 22px; }
  .sm-ui-detail-head { gap: 12px; flex-wrap: wrap; padding-block-end: 20px; }
  .sm-ui-detail-copy { flex: 1 1 calc(100% - 72px); }
  .sm-ui-detail-head > .sm-ui-button { margin-inline-start: 70px; }
  .sm-ui-detail-status { padding-block: 20px; gap: 14px; }
  .sm-ui-location-row { grid-template-columns: 72px minmax(0, 1fr); gap: 10px; }
  .sm-ui-dir-table, .sm-ui-dir-table tbody { display: block; }
  .sm-ui-dir-table thead { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .sm-ui-dir-table tbody > tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3px 6px; align-items: center; min-block-size: 80px; padding-block: 10px; border-block-end: 1px solid var(--sm-line); }
  .sm-ui-dir-table tbody > tr:first-child { border-block-start: 1px solid var(--sm-line); }
  .sm-ui-dir-table td { display: block; block-size: auto; padding: 0; border: 0; }
  .sm-ui-dir-table td:first-child { grid-area: 1 / 1; }
  .sm-ui-dir-table td:nth-child(2) { grid-area: 2 / 1; padding-inline-start: 43px; font-size: 13px; }
  .sm-ui-dir-table td:nth-child(3) { grid-area: 3 / 1; padding-inline-start: 43px; font-size: 12px; color: var(--sm-muted); }
  .sm-ui-dir-table td:last-child { grid-area: 1 / 2 / span 3; }
  .sm-ui-dir-tile { inline-size: 30px; block-size: 30px; margin-inline-end: 6px; }
  .sm-ui-auto-dirs { margin-block-start: 28px; }
  .sm-ui-discovered-grid { grid-template-columns: minmax(0, 1fr); gap: 0; padding: 2px 16px; }
  .sm-ui-discovered { padding: 10px 0; }
  .sm-ui-discovered:not(:first-child) { border-block-start: 1px solid var(--sm-line); }
  .sm-ui-discovered::before { display: none; }
  .sm-ui-discovered dd { margin-block-start: 2px; }
}

@container sm-ui (max-width: 420px) {
  .sm-ui-page { padding-inline: 14px; }
  .sm-ui-dir-head { flex-wrap: wrap; gap: 12px; }
  .sm-ui-dir-head .sm-ui-primary { min-inline-size: 100px; }
  .sm-ui-detail-copy .sm-ui-heading { font-size: 22px; }
  .sm-ui-dir-remove { min-inline-size: 38px; }
  .sm-ui-scan-status { flex: 1; min-inline-size: 0; }
  .sm-ui-sort { gap: 3px; }
  .sm-ui-toasts { inset-inline: 8px; max-inline-size: calc(100% - 16px); }
  .sm-ui-menu-add .sm-ui-menu-item { gap: 10px; }
}

@media (max-width: 420px) {
  .sm-ui-dialog-head { padding-inline-start: 17px; }
  .sm-ui-dialog-content, .sm-ui-dialog-footer { padding-inline: 17px; }
  .sm-ui-path-line { flex-wrap: wrap; }
  .sm-ui-browse { min-inline-size: 0; }
}

@media (prefers-reduced-motion: reduce) {
  .sm-ui-library [data-part="refresh"][aria-busy="true"] svg { animation: none; }
  .sm-ui-library [data-part="switch"][aria-busy="true"] [data-part="thumb"]::after,
  .sm-ui-detail-switch[aria-busy="true"] > span::after { animation: none; }
  .sm-ui-detail-switch > span { transition: none; }
}
`;

  // dialogs.css
  var dialogs_default = '.sm-flow {\n  --smf-width: 552px;\n  --smf-min-height: 0px;\n  --smf-tile: color-mix(in srgb, var(--sm-ink) 6%, var(--sm-bg));\n  --smf-subtle: color-mix(in srgb, var(--sm-ink) 2%, var(--sm-bg));\n  --smf-hover: color-mix(in srgb, var(--sm-ink) 5%, var(--sm-bg));\n  --smf-focus: var(--dsw-alias-brand-primary, var(--sm-ink));\n  --smf-control-radius: calc(var(--sm-radius, 10px) - 2px);\n  --smf-pad: 23px;\n  position: fixed;\n  inset: 0;\n  width: min(var(--smf-width), calc(100% - 32px));\n  max-width: none;\n  min-width: 0;\n  min-height: min(var(--smf-min-height), calc(100dvh - 32px));\n  max-height: calc(100dvh - 32px);\n  overflow: hidden;\n  margin: auto;\n  padding: 0;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--sm-dialog-radius, 14px);\n  background: var(--sm-bg);\n  color: var(--sm-ink);\n  box-shadow: var(--sm-dialog-shadow);\n  font-family: var(--sm-font, inherit);\n  font-size: 14px;\n  line-height: 1.5;\n  font-weight: 400;\n  text-align: start;\n}\n\n.sm-flow[open] { display: flex; flex-direction: column; }\n.sm-flow:not([open]) { display: none; }\n.sm-flow::backdrop { background: color-mix(in srgb, black 19%, transparent); }\n.sm-flow, .sm-flow *, .sm-flow *::before, .sm-flow *::after { box-sizing: border-box; }\n.sm-flow :is(input, select, textarea, button) { font-family: inherit; color: inherit; }\n.sm-flow :is(button, a, summary, input, select, textarea):focus-visible {\n  outline: 2px solid var(--smf-focus);\n  outline-offset: 2px;\n}\n.sm-flow svg { display: block; flex: none; }\n.sm-flow [hidden] { display: none !important; }\n\n.sm-flow .smf-head { position: relative; flex: none; padding: 18px var(--smf-pad) 0; }\n.sm-flow .smf-head h2 {\n  margin: 0;\n  padding: 0 36px 0 0;\n  font-family: inherit;\n  font-size: 20px;\n  line-height: 30px;\n  font-weight: 600;\n  letter-spacing: normal;\n  text-align: start;\n  outline: none;\n}\n.sm-flow .smf-subtitle { margin: 4px 0 0; font-size: 14px; line-height: 22px; color: var(--sm-muted); }\n.sm-flow .smf-body {\n  flex: 1 1 auto;\n  min-height: 0;\n  padding: 12px var(--smf-pad) 23px;\n  overflow: auto;\n  overscroll-behavior: contain;\n  scrollbar-width: thin;\n}\n.sm-flow .smf-footer {\n  display: flex;\n  flex: none;\n  flex-wrap: wrap;\n  align-items: center;\n  justify-content: flex-end;\n  gap: 8px;\n  min-height: 64px;\n  margin: 0;\n  padding: 12px var(--smf-pad);\n  border-top: 1px solid var(--sm-line);\n}\n.sm-flow .smf-push { margin-right: auto; }\n.sm-flow .smf-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }\n.sm-flow .smf-visually-hidden {\n  position: absolute;\n  width: 1px;\n  height: 1px;\n  padding: 0;\n  border: 0;\n  clip-path: inset(50%);\n  overflow: hidden;\n  white-space: nowrap;\n}\n.sm-flow .smf-btn {\n  display: inline-flex;\n  flex: none;\n  align-items: center;\n  justify-content: center;\n  gap: 6px;\n  min-height: var(--sm-control-h, 36px);\n  min-width: 65px;\n  padding: 0 17px;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--smf-control-radius);\n  background: var(--sm-bg);\n  color: var(--sm-ink);\n  font-size: 14px;\n  font-weight: 500;\n  line-height: 20px;\n  text-align: center;\n  white-space: nowrap;\n  cursor: pointer;\n}\n.sm-flow .smf-btn:hover { background: var(--smf-hover); }\n.sm-flow .smf-primary { border-color: var(--sm-ink); background: var(--sm-ink); color: var(--sm-bg); }\n.sm-flow .smf-primary:hover { background: color-mix(in srgb, var(--sm-ink) 88%, var(--sm-bg)); }\n.sm-flow .smf-btn:disabled { border-color: transparent; background: var(--smf-tile); color: var(--sm-muted); cursor: default; }\n.sm-flow .smf-small { min-height: 32px; padding: 0 15px; }\n.sm-flow :is(.smf-ghost, .smf-close, .smf-link-btn) { border-color: transparent; background: transparent; }\n.sm-flow .smf-close {\n  position: absolute;\n  top: 13px;\n  right: 15px;\n  width: 36px;\n  min-width: 0;\n  min-height: 36px;\n  padding: 0;\n  color: var(--sm-muted);\n}\n.sm-flow .smf-link-btn { min-width: 0; min-height: 30px; padding: 0 3px; color: var(--sm-muted); font-size: 13px; font-weight: 400; }\n.sm-flow .smf-link-btn:hover { background: transparent; color: var(--sm-ink); text-decoration: underline; }\n.sm-flow .smf-ghost { padding-inline: 8px; }\n.smf-removal .smf-removal-facts {\n  display: grid;\n  grid-template-columns: max-content minmax(0, 1fr);\n  gap: 8px 16px;\n  margin: 8px 0 14px;\n}\n.smf-removal :is(.smf-removal-facts dt, .smf-recovery-item code) { color: var(--sm-muted); }\n.smf-removal :is(.smf-removal-facts dd, .smf-recovery-item code, .smf-recovery-item strong) {\n  margin: 0;\n  overflow-wrap: anywhere;\n}\n.smf-removal :is(.smf-removal-facts .smf-mono, .smf-recovery-item code) { user-select: text; }\n.smf-removal .smf-btn[aria-disabled="true"] { opacity: 0.4; cursor: progress; }\n.smf-removal .smf-removal-members { margin-block-end: 14px; }\n.smf-removal .smf-removal-members summary { cursor: pointer; }\n.smf-removal .smf-progress { display: block; inline-size: min(124px, 100%); margin-block-start: 5px; }\n.smf-removal .smf-recovery-list { margin: 0; padding: 0; list-style: none; }\n.smf-removal .smf-recovery-item {\n  display: grid;\n  grid-template-columns: minmax(0, 1fr) auto;\n  align-items: center;\n  gap: 10px;\n  padding-block: 10px;\n}\n.smf-removal .smf-recovery-item + .smf-recovery-item { border-block-start: 1px solid var(--sm-line); }\n.smf-removal .smf-recovery-item code { display: block; font-size: 12px; }\n\n.sm-flow .smf-drop {\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n  justify-content: center;\n  min-height: 151px;\n  padding: 13px 12px 16px;\n  border: 1px dashed color-mix(in srgb, var(--sm-muted) 43%, var(--sm-bg));\n  border-radius: 10px;\n  background: var(--smf-subtle);\n  text-align: center;\n}\n.sm-flow .smf-dragging { border-color: var(--sm-ink); background: var(--smf-tile); }\n.sm-flow .smf-drop-icon, .sm-flow .smf-icon-tile {\n  display: inline-flex;\n  flex: none;\n  align-items: center;\n  justify-content: center;\n  width: 34px;\n  height: 34px;\n  border-radius: 8px;\n  background: var(--smf-tile);\n  color: var(--sm-muted);\n}\n.sm-flow .smf-drop-icon { width: 44px; height: 41px; border-radius: 9px; }\n.sm-flow .smf-drop-title {\n  max-width: 100%;\n  margin: 7px 0 13px;\n  overflow: hidden;\n  font-size: 15px;\n  line-height: 26px;\n  font-weight: 600;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n.sm-flow .smf-drop-actions { display: flex; align-items: center; justify-content: center; gap: 8px; }\n.sm-flow .smf-formats { display: grid; grid-template-columns: 81px minmax(0, 1fr); gap: 16px 15px; margin: 19px 0 9px; }\n.sm-flow .smf-formats :is(dt, dd) { margin: 0; font-size: 13px; line-height: 23px; }\n.sm-flow .smf-formats dt { font-weight: 500; }\n.sm-flow .smf-formats dd { color: var(--sm-muted); }\n.sm-flow .smf-manual { margin-top: 14px; }\n.sm-flow .smf-inline-error { margin: 12px 0 0; color: var(--dsw-alias-state-error-primary, var(--sm-ink)); overflow-wrap: anywhere; }\n\n.sm-flow .smf-label { display: block; margin: 0; color: var(--sm-ink); font-size: 14px; line-height: 22px; font-weight: 600; }\n.sm-flow .smf-input-box {\n  display: flex;\n  position: relative;\n  align-items: center;\n  min-width: 0;\n  height: 40px;\n  margin: 0;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--smf-control-radius);\n  background: var(--sm-bg);\n  color: var(--sm-muted);\n}\n.sm-flow .smf-input-box:focus-within, .sm-flow .smf-brief:focus {\n  outline: 2px solid var(--smf-focus);\n  outline-offset: 1px;\n}\n.sm-flow .smf-label + .smf-input-box, .sm-flow .smf-label + .smf-brief { margin-top: 5px; }\n.sm-flow .smf-input-box > svg { position: absolute; left: 12px; pointer-events: none; }\n.sm-flow .smf-input-box > svg:last-child { left: auto; right: 11px; }\n.sm-flow .smf-field {\n  display: block;\n  flex: 1;\n  width: 100%;\n  height: 100%;\n  min-width: 0;\n  padding: 0 11px 0 37px;\n  border: 0;\n  border-radius: inherit;\n  background: transparent;\n  color: var(--sm-ink);\n  font-size: 14px;\n  line-height: normal;\n}\n.sm-flow .smf-field.smf-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; }\n.sm-flow .smf-field:focus-visible { outline: none; }\n.sm-flow select.smf-field { appearance: none; padding-right: 32px; text-overflow: ellipsis; cursor: pointer; }\n.sm-flow select.smf-field:disabled { cursor: default; color: var(--sm-muted); }\n.sm-flow select.smf-field option { background: var(--sm-bg); color: var(--sm-ink); }\n.sm-flow :is(.smf-field, .smf-brief)::placeholder { color: var(--sm-muted); opacity: 1; }\n.sm-flow .smf-section-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 0 0 8px; }\n.sm-flow .smf-repos-heading { margin-top: 22px; }\n.sm-flow .smf-external {\n  display: inline-flex;\n  align-items: center;\n  gap: 8px;\n  color: var(--sm-muted);\n  font-size: 13px;\n  line-height: 22px;\n  text-decoration: none;\n}\n.sm-flow .smf-external:hover { text-decoration: underline; color: var(--sm-ink); }\n.sm-flow .smf-choice-list { min-width: 0; padding: 4px; border: 1px solid var(--sm-line); border-radius: var(--smf-control-radius); }\n.sm-flow .smf-choice, .sm-flow .smf-candidate {\n  display: flex;\n  position: relative;\n  align-items: center;\n  justify-content: flex-start;\n  gap: 12px;\n  width: 100%;\n  min-width: 0;\n  min-height: 58px;\n  margin: 0;\n  padding: 5px 10px;\n  border: 0;\n  border-radius: 6px;\n  background: transparent;\n  color: var(--sm-ink);\n  text-align: start;\n  cursor: pointer;\n}\n.sm-flow .smf-choice + .smf-choice, .sm-flow .smf-candidate + .smf-candidate { margin-top: 1px; }\n.sm-flow .smf-choice + .smf-choice::before, .sm-flow .smf-candidate + .smf-candidate::before {\n  position: absolute;\n  right: 10px;\n  top: -1px;\n  left: 10px;\n  height: 1px;\n  background: var(--sm-line);\n  content: "";\n}\n.sm-flow :is(.smf-choice, .smf-candidate):hover, .sm-flow .smf-choice:is([aria-pressed="true"], :has(input:checked)) { background: var(--smf-hover); }\n.sm-flow .smf-item-copy { display: grid; flex: 1; min-width: 0; gap: 2px; }\n.sm-flow .smf-item-name, .sm-flow .smf-item-detail { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.sm-flow .smf-item-name { color: var(--sm-ink); font-size: 15px; font-weight: 500; line-height: 22px; }\n.sm-flow .smf-item-detail { color: var(--sm-muted); font-size: 13px; font-weight: 400; line-height: 19px; }\n.sm-flow .smf-item-detail.smf-mono { font-size: 12px; }\n.sm-flow .smf-trailing { display: inline-flex; color: var(--sm-muted); }\n.sm-flow .smf-choice[aria-pressed="true"] .smf-trailing { color: var(--sm-ink); }\n.sm-flow .smf-scope-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 20px; margin-bottom: 19px; }\n.sm-flow .smf-segments { display: inline-flex; align-items: center; gap: 2px; padding: 3px; border-radius: 8px; background: var(--smf-tile); }\n.sm-flow .smf-segment {\n  display: inline-flex;\n  position: relative;\n  align-items: center;\n  justify-content: center;\n  gap: 6px;\n  min-width: 100px;\n  min-height: 30px;\n  padding: 2px 9px;\n  border-radius: 6px;\n  color: var(--sm-muted);\n  font-size: 13px;\n  cursor: pointer;\n}\n.sm-flow .smf-segment:has(input:checked) { background: var(--sm-bg); color: var(--sm-ink); font-weight: 500; }\n.sm-flow .smf-segment:has(input:focus-visible) { outline: 2px solid var(--smf-focus); }\n.sm-flow .smf-radio, .sm-flow .smf-checkbox { flex: none; width: 17px; height: 17px; margin: 0 2px; accent-color: var(--sm-ink); cursor: pointer; }\n.sm-flow .smf-status-tag, .sm-flow .smf-count { flex: none; color: var(--sm-muted); font-size: 12px; line-height: 20px; font-weight: 400; }\n\n.sm-flow .smf-source-card {\n  display: flex;\n  align-items: center;\n  gap: 11px;\n  min-width: 0;\n  min-height: 60px;\n  padding: 6px 10px 6px 12px;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--sm-radius, 8px);\n  background: var(--smf-subtle);\n}\n.sm-flow:is([data-view="review"], [data-view="archive"]) .smf-body { padding-top: 7px; }\n.sm-flow:is([data-view="tool-skills"], [data-view="github-skills"], [data-view="error"], [data-view="conflict"]) .smf-body { padding-top: 23px; }\n.sm-flow .smf-list-heading { margin-top: 16px; }\n.sm-flow .smf-filters { display: grid; grid-template-columns: minmax(0, 1fr) 128px; gap: 10px; margin: 18px 0 10px; }\n.sm-flow .smf-filters .smf-input-box { height: 38px; }\n.sm-flow .smf-filters + .smf-list-heading { margin-top: 0; }\n.sm-flow .smf-candidates { max-height: min(270px, 38dvh); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }\n.sm-flow .smf-family-description { margin: 12px 0 0; overflow-wrap: anywhere; }\n.sm-flow .smf-family-members { margin: 0; padding: 4px 12px; list-style: none; }\n.sm-flow .smf-family-members:focus-visible { outline: 2px solid var(--smf-focus); outline-offset: 2px; }\n.sm-flow .smf-family-member { display: flex; align-items: baseline; gap: 12px; padding: 8px 0; }\n.sm-flow .smf-family-member + .smf-family-member { border-block-start: 0.5px solid var(--dsw-alias-border-l1, var(--sm-line)); }\n.sm-flow .smf-family-member .smf-item-name,\n.sm-flow .smf-family-member .smf-item-detail,\n.sm-flow .smf-member-path { overflow-wrap: anywhere; white-space: normal; }\n.sm-flow .smf-member-path { color: var(--sm-tertiary, var(--sm-muted)); }\n.sm-flow .smf-family-files { margin-block-start: 10px; }\n.sm-flow .smf-family-files > summary { width: fit-content; color: var(--sm-muted); cursor: pointer; }\n.sm-flow .smf-family-files > .smf-tree { margin-block-start: 6px; }\n.sm-flow .smf-candidate { gap: 12px; min-height: 54px; }\n.sm-flow .smf-candidate:has(input:checked) { background: var(--smf-subtle); }\n.sm-flow .smf-list-warnings { margin: 10px 0 0; color: var(--sm-muted); font-size: 13px; }\n.sm-flow .smf-list-warnings summary { cursor: pointer; }\n.sm-flow .smf-list-warnings ul { margin: 6px 0 0; padding-left: 20px; overflow-wrap: anywhere; }\n.sm-flow .smf-save-note { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 5px; margin: 12px 0 0; font-size: 13px; color: var(--sm-muted); }\n.sm-flow .smf-save-note > svg { align-self: center; margin-right: 2px; }\n.sm-flow .smf-save-note .smf-mono { font-size: 12px; overflow-wrap: anywhere; }\n.sm-flow .smf-empty { margin: 0; padding: 24px 12px; text-align: center; color: var(--sm-muted); }\n\n.sm-flow .smf-tree-label { margin: 15px 0 8px; }\n.sm-flow .smf-tree {\n  min-height: 132px;\n  max-height: min(285px, 38dvh);\n  padding: 7px 13px;\n  overflow: auto;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--sm-radius, 8px);\n  font-size: 13px;\n  scrollbar-width: thin;\n}\n.sm-flow .smf-tree-folder { margin: 0; padding: 0; }\n.sm-flow .smf-tree-line { display: flex; align-items: center; gap: 10px; min-height: 33px; width: fit-content; }\n.sm-flow summary.smf-tree-line { cursor: pointer; list-style: none; }\n.sm-flow .smf-tree-line::-webkit-details-marker { display: none; }\n.sm-flow .smf-tree-line svg { color: var(--sm-muted); }\n.sm-flow .smf-tree-list { margin: 0 0 0 8px; padding: 0; list-style: none; }\n.sm-flow .smf-tree-list > li { position: relative; margin: 0; padding: 0 0 0 17px; }\n.sm-flow .smf-tree-list > li::before, .sm-flow .smf-tree-list > li::after { position: absolute; left: 0; background: var(--sm-line); content: ""; }\n.sm-flow .smf-tree-list > li::before { top: 0; bottom: 0; width: 1px; }\n.sm-flow .smf-tree-list > li:last-child::before { bottom: auto; height: 17px; }\n.sm-flow .smf-tree-list > li::after { top: 16px; width: 12px; height: 1px; }\n.sm-flow .smf-facts, .sm-flow .smf-save-row { display: grid; grid-template-columns: 104px minmax(0, 1fr); align-items: start; column-gap: 12px; }\n.sm-flow .smf-facts { row-gap: 14px; margin: 18px 0 0; padding: 0 0 17px; border-bottom: 1px solid var(--sm-line); }\n.sm-flow .smf-facts :is(dt, dd) { margin: 0; line-height: 24px; overflow-wrap: anywhere; }\n.sm-flow .smf-facts dt { font-weight: 500; }\n.sm-flow .smf-facts dd { font-size: 14px; }\n.sm-flow .smf-facts .smf-fact-name { font-size: 16px; font-weight: 500; }\n.sm-flow .smf-save-row { margin-top: 22px; }\n.sm-flow .smf-save-row > .smf-label { padding-top: 6px; font-weight: 500; }\n.sm-flow .smf-target { min-width: 0; }\n.sm-flow .smf-target .smf-input-box { height: 36px; }\n.sm-flow .smf-output-path, .sm-flow .smf-hint { margin: 7px 0 0; color: var(--sm-muted); font-size: 12px; line-height: 20px; overflow-wrap: anywhere; }\n.sm-flow .smf-enable { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 23px; cursor: pointer; }\n.sm-flow .smf-enable .smf-label { font-weight: 500; }\n.sm-flow .smf-switch {\n  position: relative;\n  flex: none;\n  width: 34px;\n  height: 20px;\n  margin: 0;\n  padding: 0;\n  appearance: none;\n  border: 0;\n  border-radius: 12px;\n  background: color-mix(in srgb, var(--sm-muted) 48%, var(--sm-bg));\n  cursor: pointer;\n}\n.sm-flow .smf-switch::after { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--sm-bg); content: ""; }\n.sm-flow .smf-switch:checked { background: var(--sm-ink); }\n.sm-flow .smf-switch:checked::after { left: 16px; }\n.sm-flow .smf-batch { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }\n\n.sm-flow .smf-alert {\n  display: flex;\n  align-items: flex-start;\n  gap: 10px;\n  min-width: 0;\n  margin-top: 16px;\n  padding: 11px 13px;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--sm-radius, 8px);\n  background: var(--smf-subtle);\n  overflow-wrap: anywhere;\n}\n.sm-flow .smf-alert > svg { margin-top: 2px; color: var(--sm-muted); }\n.sm-flow .smf-alert strong { font-size: 14px; font-weight: 600; }\n.sm-flow .smf-alert p { margin: 4px 0 0; color: var(--sm-muted); font-size: 13px; line-height: 20px; white-space: pre-line; }\n.sm-flow .smf-alert .smf-conflict-path { font-size: 12px; color: var(--sm-ink); }\n.sm-flow .smf-brief {\n  display: block;\n  width: 100%;\n  min-height: 103px;\n  max-height: 34dvh;\n  padding: 11px 12px;\n  resize: vertical;\n  border: 1px solid var(--sm-line);\n  border-radius: var(--sm-radius, 8px);\n  background: var(--sm-bg);\n  color: var(--sm-ink);\n  font-size: 14px;\n  line-height: 22px;\n}\n.sm-flow .smf-agent-directory { margin-top: 18px; }\n.sm-flow .smf-loading { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 143px; gap: 13px; text-align: center; }\n.sm-flow .smf-loading > svg { color: var(--sm-muted); animation: smf-spinner 1.2s linear infinite; }\n.sm-flow .smf-loading-text { margin: 0; font-size: 15px; font-weight: 500; overflow-wrap: anywhere; }\n.sm-flow .smf-progress { width: 124px; height: 4px; accent-color: var(--sm-ink); }\n@keyframes smf-spinner { to { transform: rotate(360deg); } }\n@media (prefers-reduced-motion: reduce) { .sm-flow .smf-loading > svg { animation: none; } }\n\n@media (max-width: 500px) {\n  .sm-flow { --smf-pad: 16px; width: calc(100% - 20px); max-height: calc(100dvh - 20px); }\n  .sm-flow .smf-head { padding-top: 15px; }\n  .sm-flow .smf-head h2 { font-size: 18px; }\n  .sm-flow .smf-footer { gap: 6px; padding-block: 10px; }\n  .sm-flow .smf-formats { grid-template-columns: 69px minmax(0, 1fr); gap: 10px; }\n  .sm-flow .smf-facts, .sm-flow .smf-save-row { grid-template-columns: 69px minmax(0, 1fr); gap: 10px; }\n  .sm-flow .smf-filters { grid-template-columns: minmax(0, 1fr) 114px; gap: 6px; }\n  .sm-flow .smf-status-tag { max-width: 7em; white-space: normal; }\n  .sm-flow .smf-btn { padding-inline: 12px; }\n  .sm-flow .smf-close { padding: 0; }\n  .sm-flow .smf-link-btn { padding-inline: 2px; }\n  .sm-flow .smf-batch { width: 100%; }\n}\n\n@media (forced-colors: active) {\n  .sm-flow .smf-switch { border: 1px solid ButtonText; background: Canvas; }\n  .sm-flow .smf-switch::after { background: ButtonText; }\n  .sm-flow .smf-switch:checked { background: Highlight; }\n  .sm-flow .smf-switch:checked::after { background: HighlightText; }\n  .sm-flow .smf-segment:has(input:checked), .sm-flow .smf-choice[aria-pressed="true"] { outline: 1px solid Highlight; }\n}\n';

  // typography.css
  var typography_default = `/* The native inventory fixes its control metrics and inherits the shell family.
   The skill document follows the reading preferences for Markdown content. */
.sm-design.sm-manager,
.sm-design.sm-flow {
  --sm-font: var(--dsw-font-family, system-ui, sans-serif);
  --sm-font-mono: var(--ds-font-family-code, ui-monospace, monospace);
  --sm-ui-mono: var(--sm-font-mono);
  font: 400 14px/22px var(--sm-font);
}

/* Page, section and card headings each have their own size or line height in PluginManagerPage. */
.sm-design.sm-manager .sm-pen-header [data-part="title"],
.sm-design.sm-manager .sm-ui-heading {
  font: 500 20px/28px var(--sm-font);
}

.sm-manager .sm-ui-list-title {
  font: 500 14px/22px var(--sm-font);
}

.sm-manager .sm-pen-row [data-part="title"],
.sm-manager .sm-ui-subpage h2:not(:where(.sm-document-scroll *)),
.sm-manager .sm-ui-dir-name strong {
  font: 500 14px/20px var(--sm-font);
}

.sm-manager .sm-pen-row [data-part="description"] {
  font: 400 13px/18px var(--sm-font);
}

.sm-manager .sm-pen-header [data-part="description"],
.sm-manager .sm-pen-header button,
.sm-manager .sm-pen-header :is([data-part="directories-label"], [data-part="refresh-label"], [data-part="add-label"]),
.sm-manager .sm-ui-subtitle,
.sm-manager .sm-ui-dir-head .sm-ui-button,
.sm-manager .sm-ui-warning,
.sm-manager .sm-ui-menu :is(.sm-ui-menu-item, .sm-ui-menu-label),
.sm-manager .sm-ui-empty :is(h3, p),
.sm-manager .sm-ui-no-dirs {
  font: 400 13px/20px var(--sm-font);
}

.sm-manager .sm-ui-menu-description,
.sm-manager :is(.sm-ui-count, .sm-ui-scan-status, .sm-ui-row-source, .sm-ui-state-label, .sm-ui-readonly, .sm-ui-readonly-note),
.sm-manager .sm-ui-warnings p,
.sm-manager .sm-ui-form-error {
  font: 400 12px/18px var(--sm-font);
}

.sm-manager .sm-ui-count { font-variant-numeric: tabular-nums; }

.sm-manager .sm-ui-tab { font: 400 14px/20px var(--sm-font); }
.sm-manager .sm-ui-tab[aria-selected="true"] { font-weight: 500; }

.sm-manager .sm-ui-button,
.sm-manager .sm-ui-search .sm-ui-search-input,
.sm-manager .sm-ui-detail-copy .sm-ui-subtitle,
.sm-manager .sm-ui-dialog-head .sm-ui-subtitle,
.sm-manager .sm-ui-remove-copy,
.sm-manager .sm-ui-toast,
.sm-manager .sm-ui-toast .sm-ui-text-action {
  font: 400 14px/22px var(--sm-font);
}

.sm-manager .sm-ui-sort,
.sm-manager .sm-ui-text-action,
.sm-manager .sm-ui-dir-remove,
.sm-manager .sm-ui-detail-head .sm-ui-button,
.sm-manager .sm-ui-location .sm-ui-button {
  font: 400 12px/18px var(--sm-font);
}

.sm-manager .sm-ui-back { font: 400 12.5px/normal var(--sm-font); }

/* Detail facts and directory paths share the plugin page's fact and code styles. */
.sm-manager .sm-ui-location-row :is(dt, dd),
.sm-manager .sm-ui-dir-table :is(th, td),
.sm-manager .sm-ui-discovered dt {
  font: 400 13px/20px var(--sm-font);
}

.sm-manager .sm-ui-location-row:has(~ .sm-ui-origin) dd,
.sm-manager .sm-ui-dir-table td.sm-ui-dir-path,
.sm-manager .sm-ui-discovered dd {
  font: 400 12px/20px var(--sm-font-mono);
}

.sm-manager .sm-ui-badge { font: 500 11px/17px var(--sm-font); }

/* Directory dialogs and all four add-skill flows share the host Modal and Button roles. */
.sm-manager .sm-ui-dialog-head h2,
.sm-design.sm-flow .smf-head h2 {
  font: 500 16px/24px var(--sm-font);
}

.sm-design.sm-flow :is(.smf-subtitle, .smf-btn) {
  font: 400 14px/22px var(--sm-font);
}

.sm-manager .sm-ui-field-label,
.sm-manager .sm-ui-input,
.sm-design.sm-flow :is(.smf-label, .smf-field, .smf-brief) {
  font: 400 13px/normal var(--sm-font);
}

.sm-design.sm-flow .smf-empty,
.sm-design.sm-flow .smf-facts :is(dt, dd, .smf-fact-name) {
  font: 400 13px/20px var(--sm-font);
}

.sm-manager .sm-ui-path-input,
.sm-design.sm-flow .smf-field.smf-mono {
  font-family: var(--sm-font-mono);
  font-size: 13px;
  line-height: normal;
}

.sm-design.sm-flow :is(.smf-section-heading, .smf-scope-row) .smf-label,
.sm-design.sm-flow .smf-tree-label,
.sm-design.sm-flow .smf-drop-title {
  font: 500 14px/20px var(--sm-font);
}

.sm-design.sm-flow .smf-item-name,
.sm-design.sm-flow .smf-formats dt,
.sm-design.sm-flow .smf-segment {
  font: 500 13px/20px var(--sm-font);
}

.sm-design.sm-flow .smf-item-detail,
.sm-design.sm-flow .smf-formats dd {
  font: 400 12px/20px var(--sm-font);
}

.sm-design.sm-flow .smf-mono,
.sm-design.sm-flow .smf-item-detail.smf-mono,
.sm-design.sm-flow .smf-save-note .smf-mono,
.sm-design.sm-flow .smf-alert .smf-conflict-path,
.sm-manager .sm-ui-remove-target span {
  font: 400 12px/18px var(--sm-font-mono);
}

.sm-design.sm-flow .smf-source-card .smf-item-name,
.sm-manager .sm-ui-remove-target strong {
  font: 600 15px/22px var(--sm-font);
}

.sm-design.sm-flow .smf-small,
.sm-design.sm-flow :is(.smf-hint, .smf-inline-error, .smf-count, .smf-save-note, .smf-list-warnings) {
  font: 400 12px/18px var(--sm-font);
}

.sm-design.sm-flow .smf-status-tag { font: 500 10px/1 var(--sm-font); }
.sm-design.sm-flow :is(.smf-link-btn, .smf-external) { font: 400 12.5px/normal var(--sm-font); }
.sm-design.sm-flow .smf-alert strong { font: 600 13px/20px var(--sm-font); }
.sm-design.sm-flow .smf-alert p { font: 400 12.5px/18px var(--sm-font); }

/* The running or failed operation is the wizard's status heading inside the modal. */
.sm-design.sm-flow[data-view="working"] .smf-loading-text,
.sm-design.sm-flow[data-view="error"] .smf-alert strong {
  font: 600 18px/26px var(--sm-font);
}

.sm-design.sm-flow[data-view="error"] .smf-alert p { font: 400 13px/20px var(--sm-font); }
.sm-design.sm-flow:is([data-view="working"], [data-view="error"]) .smf-footer .smf-btn {
  font: 400 12px/18px var(--sm-font);
}

@media (pointer: coarse) {
  .sm-manager .sm-ui-search .sm-ui-search-input,
  .sm-manager .sm-ui-input,
  .sm-design.sm-flow :is(.smf-field, .smf-field.smf-mono, .smf-brief) { font-size: 16px; }
}
`;

  // toolbar.css
  var toolbar_default = `/* The Plugins page centers a 960px column inside a viewport-based gutter. Its
   compact header breakpoint is measured inside that gutter, not at window width. */
.sm-ui-page[data-view="list"] {
  --sm-page-gutter: clamp(24px, 4vw, 48px);
  container: sm-library / inline-size;
  max-inline-size: calc(960px + 2 * var(--sm-page-gutter));
  padding: 0 var(--sm-page-gutter) 48px;
}

.sm-manager:has(.sm-ui-page[data-view="list"]) { background: var(--dsw-alias-bg-base, var(--sm-bg)); }

@media (max-width: 767px) {
  .sm-ui-page[data-view="list"] { --sm-page-gutter: 20px; }
}

.sm-ui-library > .sm-pen-header {
  min-block-size: 0;
  padding-block-start: 28px;
  gap: 16px;
}

[data-platform="darwin"] .sm-ui-library > .sm-pen-header {
  padding-block-start: calc(28px + var(--dsh-frame-top-clearance, 0px));
}

.sm-pen-header [data-part="heading"] { flex: 0 1 auto; max-inline-size: 100%; }
.sm-pen-header [data-part="description"] { margin-block-start: 4px; }

.sm-pen-header [data-part="actions"] {
  flex: 0 1 auto;
  justify-content: flex-end;
  gap: 8px 16px;
  min-inline-size: 0;
  margin: 0;
}

.sm-pen-header [data-part="actions"] button {
  height: 32px;
  min-width: 0;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md, 12px);
  color: var(--dsw-alias-label-primary, var(--sm-ink));
}

.sm-pen-header [data-part="actions"] [data-pen-icon] {
  width: 16px;
  height: 16px;
  align-items: center;
  justify-content: center;
}

.sm-pen-header [data-part="actions"] svg { width: 13px; height: 13px; }
.sm-pen-header [data-part="actions"] [data-part$="-label"] { color: inherit; }

.sm-pen-header [data-part="actions"] [data-part="refresh"] {
  width: 72px;
  border: 0.5px solid transparent;
  background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3, var(--sm-line)));
}

.sm-pen-header [data-part="actions"] [data-part="refresh"]:where([aria-busy="true"]) { width: auto; }

.sm-pen-header [data-part="split"] { flex: none; align-items: stretch; background: transparent; }

.sm-pen-header [data-part="split"] button {
  background: var(--dsw-alias-button-primary-fill, var(--sm-primary));
  color: var(--dsw-alias-label-primary-foreground, var(--sm-on-primary));
}

.sm-pen-header [data-part="split"] [data-part="add"] {
  width: 97px;
  border-start-end-radius: 0;
  border-end-end-radius: 0;
}

.sm-pen-header [data-part="split"] [data-part="add-menu"] {
  width: 32px;
  padding: 0;
  border-inline-start: 0.5px solid color-mix(in srgb, currentColor 30%, transparent);
  border-start-start-radius: 0;
  border-end-start-radius: 0;
}

.sm-pen-header [data-part="add-menu"] svg { width: 12px; height: 12px; }
.sm-pen-header [data-part="add-menu"] [data-part="divider"] { display: none; }

/* A refresh in progress keeps keyboard focus through aria-disabled. */
.sm-pen-header [data-part="actions"] button:is(:disabled, [aria-disabled="true"]) { opacity: .4; cursor: not-allowed; }
.sm-pen-header [data-part="actions"] button:focus-visible,
.sm-ui-tabs .sm-ui-tab:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
}

.sm-pen-header [data-part="actions"] [data-part="directories"]:active:enabled {
  background: var(--dsw-alias-interactive-bg-active, var(--sm-soft));
}

@media (hover: hover) {
  .sm-pen-header [data-part="actions"] :is([data-part="refresh"], [data-part="directories"]):hover:enabled {
    background: var(--dsw-alias-interactive-bg-hover, var(--sm-soft));
  }
  .sm-pen-header [data-part="split"] button:hover:enabled {
    background: var(--dsw-alias-button-primary-hover, var(--sm-primary));
  }
}

@media (hover: none) {
  .sm-pen-header [data-part="actions"] :is([data-part="refresh"], [data-part="directories"]):hover:enabled:not(:active) { background: transparent; }
  .sm-pen-header [data-part="split"] button:hover:enabled { background: var(--dsw-alias-button-primary-fill, var(--sm-primary)); }
}

.sm-pen-header [data-part="split"] [data-part="add-menu"][aria-expanded="true"] {
  background: var(--dsw-alias-button-primary-hover, var(--sm-primary));
}

.sm-pen-header [data-part="actions"] [data-part="refresh"][aria-disabled="true"]:hover { background: transparent; }

/* SegmentedTabs, size sm. The Plugins view has two 120px segments; the skill
   filters use three, keeping the same inner width and the 2px track inset. */
.sm-ui-tab-row { display: flex; flex: 1 1 100%; min-inline-size: 0; }

.sm-ui-tab-row .sm-ui-tabs {
  position: relative;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0;
  width: 364px;
  max-width: 100%;
  margin: 0;
  padding: 2px;
  border-radius: calc(var(--dsw-radius-md, 12px) + 2px);
  background: var(--dsw-alias-bg-module-platform, var(--sm-soft));
}

.sm-ui-tabs::before {
  content: '';
  position: absolute;
  inset: 2px auto 2px 2px;
  width: calc((100% - 4px) / 3);
  border: .5px solid var(--dsw-alias-border-l3, var(--sm-line));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-3, var(--sm-bg));
  pointer-events: none;
  transition: transform 180ms ease;
}

.sm-ui-tabs:has(> :nth-child(2)[aria-selected="true"])::before { transform: translateX(100%); }
.sm-ui-tabs:has(> :nth-child(3)[aria-selected="true"])::before { transform: translateX(200%); }

.sm-ui-tabs .sm-ui-tab {
  position: relative;
  min-inline-size: 0;
  block-size: 30px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md, 12px);
  corner-shape: round;
  color: var(--dsw-alias-label-secondary, var(--sm-muted));
  background: transparent;
  white-space: nowrap;
  transition: color 180ms ease;
}

.sm-manager .sm-ui-tabs .sm-ui-tab { font-size: 14px; }

.sm-ui-tabs .sm-ui-tab[aria-selected="true"] {
  background: transparent;
  color: var(--dsw-alias-label-primary, var(--sm-ink));
}

@media (hover: hover) {
  .sm-ui-tabs .sm-ui-tab:hover:enabled { color: var(--dsw-alias-label-primary, var(--sm-ink)); }
}

.sm-ui-tabs .sm-ui-tab:focus-visible { outline-offset: -2px; }

.sm-ui-scope-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-block-start: 16px;
}

.sm-ui-scope-filters label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
  white-space: nowrap;
  color: var(--sm-muted);
  font-size: 13px;
}

.sm-manager .sm-ui-scope-filters .sm-ui-scope-control {
  flex: 0 1 auto;
  min-inline-size: 0;
  max-inline-size: min(26ch, 100%);
  min-block-size: 32px;
  padding-inline: 10px;
  gap: 6px;
  justify-content: space-between;
}

.sm-ui-scope-control svg { flex: none; }
.sm-manager .sm-ui-scope-control[aria-expanded="true"] { background: var(--sm-hover); }
.sm-ui-scope-control > span, .sm-ui-menu-scope .sm-ui-menu-label {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sm-ui-menu-scope .sm-ui-menu-item > svg,
.sm-ui-menu-scope .sm-ui-menu-project-mark { flex: none; }

.sm-ui-menu-scope .sm-ui-menu-project-mark {
  color: var(--dsw-alias-label-secondary, var(--sm-muted));
  font-size: 12px;
  white-space: nowrap;
}

@container sm-library (width < 600px) {
  .sm-ui-library > .sm-pen-header { align-items: center; }
  .sm-pen-header [data-part="heading"] { flex-basis: 100%; }
  .sm-ui-tab-row { order: 1; flex: 0 1 auto; max-inline-size: 100%; }
  .sm-pen-header [data-part="actions"] { order: 2; flex-shrink: 0; }
  .sm-pen-header [data-part="actions"] button:not([data-part="add-menu"]) { width: 32px; min-width: 32px; padding-inline: 0; }
  .sm-pen-header [data-part="actions"] [data-part$="-label"] { display: none; }
  /* Let the three labels share the space left by the four icon buttons and
     their gaps; wrap the actions only once both groups reach intrinsic size. */
  .sm-ui-library .sm-ui-tab-row .sm-ui-tabs { width: clamp(280px, calc(100cqi - 176px), 364px); }
  .sm-ui-library .sm-ui-tabs .sm-ui-tab { padding-inline: 3px; font-size: 13px; }
}

@media (prefers-reduced-motion: reduce) {
  .sm-ui-tabs::before, .sm-ui-tabs .sm-ui-tab { transition: none; }
}
`;

  // surfaces.css
  var surfaces_default = `/* Control surfaces from the installed PluginManagerPage and UI primitives. */
.sm-design {
  --sm-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--sm-ink) 6%, transparent));
  --sm-active: var(--dsw-alias-interactive-bg-active, color-mix(in srgb, var(--sm-ink) 10%, transparent));
  --sm-tertiary: var(--dsw-alias-label-tertiary, var(--sm-muted));
}

.sm-manager .sm-ui-menu {
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  inline-size: max-content;
  min-inline-size: min(144px, calc(100% - 24px));
  max-inline-size: min(360px, calc(100% - 24px));
  gap: 0;
  padding: 4px;
  border: 0;
  border-radius: var(--dsw-radius-lg, 16px);
  outline: none;
  /* These menus have no nested overlays. Filtering the scrolling box keeps the
     material under every row when a short panel scrolls. */
  background: var(--dsw-menu-surface-fill, var(--sm-bg));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-prominent, var(--sm-menu-shadow));
}

.sm-manager .sm-ui-menu-add {
  inline-size: 320px;
  max-inline-size: min(calc(100vw - 48px), calc(100% - 24px));
}

.sm-manager .sm-ui-menu-item {
  inline-size: 100%;
  min-block-size: 34px;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
}

.sm-manager .sm-ui-menu-add .sm-ui-menu-item {
  block-size: 72px;
  gap: 10px;
  padding: 6px 12px;
}

.sm-manager .sm-ui-menu-copy { flex: 1; gap: 2px; }
.sm-manager .sm-ui-menu-description {
  display: -webkit-box;
  max-block-size: 36px;
  margin: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.sm-manager .sm-ui-menu-item > svg {
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-menu-icon, var(--sm-ink));
}
.sm-manager .sm-ui-menu-sort .sm-ui-menu-item > svg { color: var(--sm-ink); }
.sm-manager .sm-ui-menu-divider {
  height: 0.5px;
  margin: 3px 8px;
  border: 0;
  background: var(--dsw-alias-border-l2, var(--sm-line));
}
.sm-manager .sm-ui-menu-item:not(:disabled):hover { background: transparent; }
.sm-manager .sm-ui-menu-item:focus-visible:not(:disabled) { background: var(--sm-hover); outline: none; }
.sm-manager .sm-ui-menu-item:disabled { opacity: 0.4; cursor: not-allowed; }
.sm-manager .sm-ui-menu-item[data-action="remove"] { color: var(--sm-ui-error); }
.sm-manager .sm-ui-removal-action { margin-block-start: 12px; }
.sm-manager .sm-pkg-remove { margin-inline-start: auto; }
.sm-manager .sm-ui-recovery { color: var(--sm-muted); font-size: 13px; font-weight: 400; white-space: nowrap; }
.sm-manager .sm-ui-summary:has(.sm-ui-sort[hidden]) .sm-ui-recovery { margin-inline-start: auto; }
.sm-manager .sm-ui-summary { flex-wrap: wrap; }

/* Inventory cards share their full hit area with the opening button. The two
   trailing actions have their own stacking level and keyboard targets. */
.sm-manager .sm-ui-rows { container: sm-rows / inline-size; gap: 2px; margin-block-start: 8px; }
.sm-manager .sm-pen-row {
  position: relative;
  min-block-size: 64px;
  margin-inline: -8px;
  padding: 8px;
  gap: 8px;
  border-radius: var(--dsw-radius-xl, 20px);
}
.sm-manager .sm-pen-row:active { background: var(--sm-active); }
.sm-manager .sm-ui-skill-row {
  grid-template-columns: minmax(0, 1fr) 28px 84px 36px;
  grid-template-areas: "skill more state toggle";
}
.sm-ui-skill-row [data-part="open"] { grid-area: skill; }
.sm-ui-skill-row [data-part="more"] { grid-area: more; }
.sm-ui-skill-row [data-part="switch"] { grid-area: toggle; }
.sm-manager .sm-ui-skill-row .sm-ui-fixed-state {
  grid-area: state;
  min-inline-size: 0;
  text-align: end;
  white-space: pre-line;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.sm-manager .sm-ui-invocation-hint {
  position: absolute;
  z-index: 5;
  inset: auto;
  width: max-content;
  overflow: auto;
  margin: 0;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-tooltip-bg, #303136);
  color: var(--dsw-alias-tooltip-label, #fff);
  font: 400 13px/20px var(--sm-font);
  text-align: start;
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.sm-manager .sm-ui-invocation-hint[popover] { position: fixed; }
@container sm-rows (width < 510px) {
  .sm-manager .sm-ui-skill-row {
    grid-template-columns: minmax(0, 1fr) 28px 36px;
    grid-template-areas: "skill more toggle" "state more toggle";
    row-gap: 2px;
  }
  .sm-manager .sm-ui-skill-row .sm-ui-fixed-state { padding-inline-start: 62px; text-align: start; }
}
.sm-manager .sm-pen-row [data-part="open"] { min-height: 48px; gap: 14px; }
.sm-manager .sm-pen-row [data-part="open"]::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: var(--dsw-radius-xl, 20px);
}
.sm-manager .sm-pen-row [data-part="open"]:hover:enabled [data-part="title"] { text-decoration: none; }
.sm-manager .sm-pen-row [data-part="open"]:focus-visible { outline: none; }
.sm-manager .sm-pen-row [data-part="open"]:focus-visible::after {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.sm-manager .sm-pen-row [data-part="copy"] { gap: 4px; }
.sm-manager .sm-pen-row [data-part="description"] { color: var(--sm-tertiary); }
.sm-manager .sm-pen-row [data-part="tile"],
.sm-manager .sm-ui-detail-tile {
  width: 48px;
  height: 48px;
  border: 0.5px solid var(--dsw-alias-border-l3, var(--sm-control-line));
  border-radius: var(--dsw-radius-lg, 16px);
  background: transparent;
}
.sm-manager .sm-pen-row [data-part="glyph"] svg,
.sm-manager .sm-ui-detail-tile svg { width: 36px; height: 36px; }
.sm-manager .sm-pen-row :is([data-part="more"], [data-part="switch"], .sm-ui-fixed-state) { position: relative; z-index: 1; }
.sm-manager .sm-pen-row [data-part="more"] {
  width: 28px;
  height: 28px;
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--dsw-alias-label-caption, var(--sm-muted));
}
.sm-manager .sm-pen-row [data-part="more"] svg { width: 16px; height: 16px; }
.sm-manager .sm-pen-row [data-part="more"]:focus-visible,
.sm-manager .sm-ui-dir-remove:focus-visible { outline-offset: 1px; }
.sm-manager .sm-pen-row [data-part="more"]:hover:enabled { background: transparent; }
.sm-manager .sm-pen-row [data-part="more"]:active:enabled { background: var(--sm-active); }
.sm-manager .sm-ui-list-title { color: var(--sm-ink); }
.sm-manager .sm-ui-sort {
  gap: 4px;
  padding: 0 8px;
  margin-inline-end: -8px;
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--sm-muted);
}
.sm-manager .sm-ui-sort:hover { background: transparent; }
.sm-manager .sm-ui-sort[aria-expanded="true"] { background: var(--sm-hover); }

.sm-manager .sm-ui-search {
  block-size: 32px;
  gap: 6px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l4, var(--sm-control-line));
  border-radius: var(--dsw-radius-md, 12px);
  color: var(--sm-tertiary);
  background: var(--dsw-alias-bg-layer-1, var(--sm-bg));
}
.sm-manager .sm-ui-search:focus-within { border-color: var(--dsw-alias-state-business-primary); }
.sm-manager .sm-ui-search > svg { width: 16px; height: 16px; }
.sm-manager .sm-ui-search-input::placeholder { color: var(--sm-tertiary); }
.sm-manager .sm-ui-search .sm-ui-icon-button {
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--sm-muted);
  background: transparent;
}
.sm-manager .sm-ui-search .sm-ui-icon-button:focus-visible { outline-offset: -2px; }

/* Switch.module.css uses a 16px travel and different thumb colors on each track. */
.sm-manager .sm-pen-row [data-part="switch"],
.sm-manager .sm-ui-detail-switch,
.sm-flow .smf-switch {
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l3, var(--sm-switch-off));
}
.sm-manager .sm-pen-row [data-part="switch"][aria-checked="true"],
.sm-manager .sm-ui-detail-switch[aria-checked="true"],
.sm-flow .smf-switch:checked { background: var(--dsw-alias-brand-primary, var(--sm-switch-on)); }
.sm-manager .sm-pen-row [data-part="switch"] [data-part="thumb"],
.sm-manager .sm-ui-detail-switch > span,
.sm-flow .smf-switch::after {
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-switch-thumb, var(--sm-on-primary));
  transition: transform 120ms ease;
}
.sm-manager .sm-pen-row [aria-checked="true"] [data-part="thumb"],
.sm-manager .sm-ui-detail-switch[aria-checked="true"] > span,
.sm-flow .smf-switch:checked::after {
  left: 2px;
  transform: translateX(16px);
  background: var(--dsw-alias-label-primary-foreground, var(--sm-on-primary));
}
.sm-manager .sm-pen-row [data-part="switch"]:disabled,
.sm-manager .sm-ui-detail-switch:disabled,
.sm-flow .smf-switch:disabled { opacity: 0.5; cursor: default; }
.sm-manager [role="switch"][aria-busy="true"] { opacity: 1; cursor: progress; }

/* The border of an outline Button is painted as an inset hairline. Variant
   values are shared by normal and disabled controls, including primary fills. */
.sm-manager .sm-ui-button,
.sm-flow .smf-btn:not(.smf-choice) {
  --sm-button-fill: transparent;
  --sm-button-ink: var(--sm-ink);
  --sm-button-hover: var(--sm-hover);
  --sm-button-stroke: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3, var(--sm-control-line)));
  min-width: 0;
  min-height: 36px;
  gap: 4px;
  padding: 0 14px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-md, 12px);
  color: var(--sm-button-ink);
  background: var(--sm-button-fill);
  box-shadow: var(--sm-button-stroke);
}
.sm-manager .sm-ui-button.sm-ui-primary,
.sm-flow .smf-btn.smf-primary {
  --sm-button-fill: var(--dsw-alias-button-primary-fill, var(--sm-primary));
  --sm-button-ink: var(--dsw-alias-label-primary-foreground, var(--sm-on-primary));
  --sm-button-hover: var(--dsw-alias-button-primary-hover, var(--sm-primary));
  --sm-button-stroke: none;
  border: 0;
}
.sm-manager .sm-ui-button.sm-ui-destructive,
.sm-flow .smf-btn.smf-destructive:not(.smf-choice) {
  --sm-button-ink: var(--dsw-alias-state-error-primary, var(--sm-ink));
  --sm-button-hover: var(--dsw-alias-interactive-bg-hover-danger, var(--sm-hover));
}
.sm-manager .sm-ui-button:not(:disabled):is(:hover, :active),
.sm-flow .smf-btn:not(.smf-choice):hover { background: var(--sm-button-fill); }
.sm-manager .sm-ui-button:disabled,
.sm-flow .smf-btn:not(.smf-choice):disabled {
  opacity: 0.4;
  color: var(--sm-button-ink);
  background: var(--sm-button-fill);
  cursor: not-allowed;
}
.sm-manager :is(.sm-ui-detail-head, .sm-ui-location) .sm-ui-button,
.sm-flow .smf-btn.smf-small { min-height: 28px; padding: 0 10px; border-radius: var(--dsw-radius-sm, 8px); }
.sm-ui-open-split {
  display: inline-flex;
  flex: none;
  align-items: stretch;
  border-radius: var(--dsw-radius-md, 12px);
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3, var(--sm-control-line)));
}
.sm-manager .sm-ui-detail-head .sm-ui-open-split .sm-ui-button {
  min-height: 32px;
  padding-inline: 10px;
  gap: 6px;
  border: 0;
  border-radius: var(--dsw-radius-md, 12px) 0 0 var(--dsw-radius-md, 12px);
  box-shadow: none;
}
.sm-manager .sm-ui-detail-head .sm-ui-open-split .sm-ui-button:last-child {
  width: 32px;
  padding: 0;
  border-inline-start: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l3, var(--sm-control-line));
  border-radius: 0 var(--dsw-radius-md, 12px) var(--dsw-radius-md, 12px) 0;
}
.sm-ui-open-split .sm-ui-button[aria-expanded="true"] { background: var(--sm-hover); }
.sm-ui-open-split [aria-busy="true"] { cursor: progress; }
.sm-ui-open-split [aria-busy="true"] > svg { display: none; }
.sm-ui-open-split [aria-busy="true"]::after {
  content: "";
  width: 12px;
  height: 12px;
  box-sizing: border-box;
  border: 1.5px solid currentColor;
  border-inline-end-color: transparent;
  border-radius: 50%;
  animation: sm-ui-rotate .8s linear infinite;
}
@media (prefers-reduced-motion: reduce) {
  .sm-ui-open-split [aria-busy="true"]::after { animation: none; }
}
.sm-ui-detail-tabs + [role="tabpanel"] .sm-ui-detail-status { padding-block-start: 0; }
.sm-ui-detail-status > .sm-ui-state-label { flex: none; max-inline-size: 30%; white-space: normal; text-align: end; }
.sm-flow:is([data-view="working"], [data-view="error"]) .smf-footer .smf-btn { min-height: 32px; padding: 0 10px; }
.sm-flow .smf-btn:is(.smf-close, .smf-link-btn, .smf-ghost) { --sm-button-stroke: none; border: 0; }
.sm-flow .smf-btn.smf-ghost:active:not(:disabled) { background: var(--sm-active); }
.sm-flow .smf-btn.smf-link-btn { min-height: 28px; padding: 0; --sm-button-ink: var(--sm-muted); --sm-button-hover: transparent; }
.sm-manager .sm-ui-back { min-height: 0; padding: 0; gap: 6px; color: var(--sm-tertiary); background: transparent; }
.sm-manager .sm-ui-dir-remove {
  min-inline-size: 0;
  min-block-size: 28px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--dsw-alias-state-error-primary, var(--sm-ink));
  background: transparent;
}
.sm-manager .sm-ui-dir-remove:active { background: var(--dsw-alias-interactive-bg-hover-danger, var(--sm-hover)); }
.sm-manager .sm-ui-badge,
.sm-flow .smf-status-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  color: var(--sm-muted);
  background: var(--dsw-alias-bg-module-platform, var(--sm-soft));
}
.sm-flow .smf-status-tag { min-height: 18px; padding: 0 7px; }
.sm-manager .sm-ui-toast {
  padding: 12px 16px;
  border: 0;
  border-radius: var(--dsw-radius-lg, 16px);
  color: var(--dsw-alias-toast-label, white);
  background: var(--dsw-alias-toast-bg, #303136);
  box-shadow: var(--dsw-shadow-lv3, var(--sm-menu-shadow));
}
.sm-manager .sm-ui-toast .sm-ui-text-action { min-height: 0; padding: 0; color: var(--dsw-alias-toast-action, inherit); background: transparent; }
.sm-manager .sm-ui-toast-close { color: inherit; border-radius: var(--dsw-radius-sm, 8px); background: transparent; }

/* HTML dialog supplies top-layer focus and dismissal. Its paint follows Modal. */
.sm-manager .sm-ui-dialog,
.sm-design.sm-flow {
  --smf-pad: 24px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  border: 0;
  border-radius: var(--dsw-radius-panel, 28px);
  background: var(--dsw-alias-bg-layer-2, var(--sm-bg));
  box-shadow: var(--dsw-elevation-prominent, var(--sm-menu-shadow));
}
.sm-manager .sm-ui-dialog::backdrop,
.sm-design.sm-flow::backdrop {
  inset-block-start: var(--dsh-frame-chrome-top, 0px);
  background: var(--dsw-alias-bg-mask-1, rgb(0 0 0 / 24%));
  backdrop-filter: var(--dsw-mask-blur, none);
}
.sm-manager .sm-ui-dialog-head,
.sm-flow .smf-head { padding: 22px var(--smf-pad) 0; }
.sm-manager .sm-ui-dialog-head h2,
.sm-flow .smf-head h2 { min-height: 28px; padding-inline-end: 36px; }
.sm-manager .sm-ui-dialog-head .sm-ui-subtitle,
.sm-flow .smf-subtitle { margin-block-start: 12px; color: var(--sm-ink); }
.sm-manager .sm-ui-dialog-close,
.sm-flow .smf-btn.smf-close {
  top: 22px;
  right: var(--smf-pad);
  width: 28px;
  height: 28px;
  min-height: 0;
  min-width: 0;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--sm-muted);
  background: transparent;
}
.sm-manager .sm-ui-dialog-close svg,
.sm-flow .smf-close svg { width: 14px; height: 14px; }
.sm-manager .sm-ui-dialog-content,
.sm-flow .smf-body { padding-inline: var(--smf-pad); }
.sm-manager .sm-ui-dialog-footer,
.sm-flow .smf-footer { min-height: 0; padding: 0 var(--smf-pad) 24px; border: 0; gap: 8px; }
.sm-manager .sm-ui-input,
.sm-flow :is(.smf-input-box, .smf-brief) {
  border: 0.5px solid var(--dsw-alias-border-l4, var(--sm-control-line));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-3, var(--sm-bg));
}
.sm-manager .sm-ui-input { padding-inline: 14px; }
.sm-flow .smf-input-box { color: var(--sm-tertiary); }
.sm-flow :is(.smf-field, .smf-brief)::placeholder { color: var(--sm-tertiary); }
.sm-manager .sm-ui-input:focus,
.sm-flow .smf-input-box:focus-within,
.sm-flow .smf-brief:focus {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-state-business-primary);
}
.sm-flow .smf-filters .smf-input-box { height: 32px; background: var(--sm-bg); }
.sm-flow .smf-filters .smf-input-box > svg:first-child { left: 8px; width: 16px; height: 16px; }
.sm-flow .smf-filters .smf-field { padding-inline-start: 30px; }
.sm-flow .smf-filters .smf-input-box:focus-within { box-shadow: none; }

/* The system select remains responsible for type-ahead, options, dismissal and
   viewport placement. Chromium's customizable picker accepts the Menu paint. */
@supports (appearance: base-select) and selector(::picker(select)) {
  .sm-flow select.smf-field,
  .sm-flow select.smf-field::picker(select) { appearance: base-select; }
  .sm-flow select.smf-field {
    --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
    display: flex;
    align-items: center;
    overflow: hidden;
    white-space: nowrap;
  }
  body[data-ds-dark-theme] .sm-flow select.smf-field { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
  .sm-flow select.smf-field::picker-icon { display: none; }
  .sm-flow select.smf-field::picker(select) {
    box-sizing: border-box;
    inline-size: max-content;
    min-inline-size: min(anchor-size(width), calc(100vw - 24px));
    max-inline-size: min(440px, calc(100vw - 24px));
    max-block-size: min(360px, 50dvh);
    margin-block: 4px;
    padding: 4px;
    border: 0;
    border-radius: var(--dsw-radius-lg, 16px);
    corner-shape: var(--dsw-corner-shape, round);
    color: var(--sm-ink);
    background: var(--dsw-menu-surface-fill, var(--sm-bg));
    backdrop-filter: var(--dsw-menu-backdrop-filter);
    box-shadow: var(--dsw-elevation-prominent, var(--sm-menu-shadow));
  }
  .sm-flow select.smf-field option {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
    padding: 6px 8px;
    border-radius: var(--dsw-radius-md, 12px);
    outline: none;
    color: var(--sm-ink);
    background: transparent;
    font: 400 13px/20px var(--sm-font);
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .sm-flow select.smf-field option::checkmark { order: 1; margin-inline: auto 0; }
  .sm-flow select.smf-field option:focus-visible { background: var(--sm-hover); }
  @media (hover: hover) { .sm-flow select.smf-field option:hover { background: var(--sm-hover); } }
}

/* Same small two-choice SegmentedTabs used by the inventory, inside a dialog. */
.sm-flow .smf-segments {
  display: inline-grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  position: relative;
  gap: normal;
  padding: 2px;
  border-radius: calc(var(--dsw-radius-md, 12px) + 2px);
  background: var(--dsw-alias-bg-module-platform, var(--sm-soft));
}
.sm-flow .smf-segments::before {
  content: "";
  position: absolute;
  inset: 2px auto 2px 2px;
  width: calc((100% - 4px) / 2);
  border: 0.5px solid var(--dsw-alias-border-l3, var(--sm-control-line));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-3, var(--sm-bg));
  transition: transform 180ms ease;
  pointer-events: none;
}
.sm-flow .smf-segments:has(.smf-segment:nth-child(2) input:checked)::before { transform: translateX(100%); }
.sm-design.sm-flow .smf-segment {
  min-width: 0;
  min-height: 30px;
  padding: 0 12px;
  border-radius: var(--dsw-radius-md, 12px);
  color: var(--sm-muted);
  font: 400 14px/20px var(--sm-font);
  transition: color 180ms ease;
}
.sm-flow .smf-segment:has(input:checked) { background: transparent; color: var(--sm-ink); font-weight: 500; }
.sm-flow .smf-segment:has(input:focus-visible) {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.sm-flow .smf-choice-list,
.sm-flow .smf-tree,
.sm-flow .smf-source-card {
  border: 0.5px solid var(--dsw-alias-border-l4, var(--sm-control-line));
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-1, var(--sm-bg));
}
.sm-flow :is(.smf-choice, .smf-candidate) { border-radius: var(--dsw-radius-md, 12px); box-shadow: none; }
.sm-flow :is(.smf-choice, .smf-candidate):is(:hover, [aria-pressed="true"], :has(input:checked)) { background: transparent; }
.sm-flow :is(.smf-choice, .smf-candidate) + :is(.smf-choice, .smf-candidate)::before { content: none; }
.sm-flow :is(.smf-radio, .smf-checkbox) { width: 16px; height: 16px; accent-color: var(--dsw-alias-brand-primary, var(--sm-ink)); }
.sm-flow .smf-checkbox {
  position: relative;
  appearance: none;
  margin: 0;
  border: 0.5px solid var(--dsw-alias-border-l4, var(--sm-control-line));
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--sm-bg);
}
.sm-flow .smf-checkbox:checked {
  border-color: var(--dsw-alias-button-primary-fill, var(--sm-primary));
  background: var(--dsw-alias-button-primary-fill, var(--sm-primary));
}
.sm-flow .smf-checkbox:checked::after {
  content: "";
  position: absolute;
  width: 9px;
  height: 5px;
  left: 50%;
  top: 50%;
  border: solid var(--dsw-alias-label-primary-foreground, var(--sm-on-primary));
  border-width: 0 0 1.5px 1.5px;
  transform: translate(-50%, -65%) rotate(-45deg);
}
.sm-flow .smf-icon-tile,
.sm-manager .sm-ui-dir-tile {
  border: 0.5px solid var(--dsw-alias-border-l3, var(--sm-control-line));
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent;
}
.sm-flow .smf-drop { border-color: var(--dsw-alias-border-l4, var(--sm-control-line)); border-radius: var(--dsw-radius-lg, 16px); background: var(--sm-bg); }
.sm-flow .smf-drop.smf-dragging { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-state-business-tertiary); }
.sm-flow .smf-drop-icon { border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, var(--sm-soft)); }

.sm-manager :is(.sm-ui-button, .sm-ui-back, .sm-ui-sort, .sm-ui-icon-button, .sm-ui-dir-remove, .sm-ui-text-action, .sm-ui-dialog-close, .sm-ui-toast-close, .sm-ui-detail-switch, [data-part="more"], [data-part="switch"]):focus-visible,
.sm-flow :is(button, a, summary, .smf-switch, .smf-checkbox, .smf-radio):focus-visible {
  outline-color: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-width: var(--dsw-focus-ring-width, 2px);
}

@media (hover: hover) {
  .sm-manager .sm-ui-menu-item:not(:disabled):hover,
  .sm-manager .sm-pen-row:hover,
  .sm-manager .sm-ui-search .sm-ui-icon-button:hover,
  .sm-manager .sm-ui-dialog-close:hover,
  .sm-manager .sm-ui-sort:hover,
  .sm-flow :is(.smf-choice, .smf-candidate):hover:not(:disabled) { background: var(--sm-hover); }
  .sm-manager .sm-pen-row [data-part="more"]:hover:enabled { background: var(--sm-hover); color: var(--sm-muted); }
  .sm-manager .sm-ui-button:not(:disabled):hover,
  .sm-flow .smf-btn:not(.smf-choice):hover:not(:disabled) { background: var(--sm-button-hover); }
  .sm-manager .sm-ui-dir-remove:hover { background: var(--dsw-alias-interactive-bg-hover-danger, var(--sm-hover)); }
  .sm-manager .sm-ui-back:hover,
  .sm-flow .smf-segment:hover { color: var(--sm-ink); }
  .sm-manager .sm-ui-toast :is(.sm-ui-text-action, .sm-ui-toast-close):hover { opacity: 0.8; }
}
@media (hover: none) {
  .sm-manager :is(.sm-ui-back, .sm-ui-dir-remove, .sm-ui-dialog-close, .sm-ui-text-action):hover:not(:active) { background: transparent; }
}

@media (prefers-reduced-motion: reduce) {
  .sm-manager .sm-pen-row [data-part="switch"] [data-part="thumb"],
  .sm-manager .sm-ui-detail-switch > span,
  .sm-flow .smf-switch::after,
  .sm-flow .smf-segments::before,
  .sm-flow .smf-segment { transition: none; }
}

@media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
  .sm-manager .sm-ui-menu,
  .sm-flow select.smf-field::picker(select) { background: var(--dsw-alias-bg-layer-2, var(--sm-bg)); backdrop-filter: none; }
}
@media (prefers-contrast: more) {
  .sm-manager .sm-ui-menu,
  .sm-manager .sm-ui-dialog,
  .sm-design.sm-flow,
  .sm-flow select.smf-field::picker(select) { outline: 1px solid var(--sm-tertiary); }
}
@media (forced-colors: active) {
  .sm-manager .sm-ui-menu,
  .sm-manager .sm-ui-dialog,
  .sm-design.sm-flow,
  .sm-flow select.smf-field::picker(select) { background: Canvas; outline: 1px solid CanvasText; backdrop-filter: none; }
  .sm-manager .sm-ui-menu-item:focus-visible:not(:disabled),
  .sm-flow select.smf-field option:focus-visible { outline: 2px solid Highlight; outline-offset: -2px; }
  .sm-flow .smf-checkbox { appearance: auto; }
  .sm-flow .smf-checkbox:checked::after { content: none; }
  .sm-manager .sm-pen-row [data-part="switch"],
  .sm-manager .sm-ui-detail-switch,
  .sm-flow .smf-switch {
    forced-color-adjust: none;
    --dsw-alias-border-l3: Canvas;
    --dsw-alias-switch-thumb: ButtonText;
    --dsw-alias-brand-primary: Highlight;
    --dsw-alias-label-primary-foreground: HighlightText;
    box-shadow: inset 0 0 0 1px ButtonText;
  }
}
`;

  // header-scroll.css
  var header_scroll_default = `.sm-ui-scroll:has(.sm-ui-page[data-view="list"] .sm-ui-header-bar) {
  overflow-x: hidden;
  scroll-padding-block-start: var(--sm-header-scroll-padding, 0px);
}

/* Let the header span the complete panel and keep the list in its own centered column. */
.sm-ui-library > .sm-ui-header-bar {
  --sm-header-inset: 28px;
  --sm-header-compact-inset: 16px;
  container: sm-library / inline-size;
  position: sticky;
  top: 0;
  z-index: 2;
  inline-size: var(--sm-header-viewport, 100%);
  min-block-size: 0;
  margin-inline: calc((100% - var(--sm-header-available, 100%)) / 2);
  padding-inline: var(--sm-page-gutter);
  pointer-events: none;
  overflow-anchor: none;
}
.sm-ui-library > .sm-ui-header-bar:has(> [data-sm-header-live]) { block-size: 0; }

[data-platform="darwin"] .sm-ui-header-bar {
  --sm-header-inset: calc(28px + var(--dsh-frame-top-clearance, 0px));
}

[data-platform="darwin"] [data-sidebar-collapsed] .sm-ui-header-bar {
  --sm-header-compact-inset: calc(8px + var(--dsh-frame-top-clearance, 0px));
}

.sm-ui-header-bar > .sm-pen-header {
  inline-size: 100%;
  max-inline-size: 960px;
  min-block-size: 0;
  margin-inline: auto;
  padding-block-start: var(--sm-header-inset);
  gap: 16px;
  pointer-events: auto;
}

@container sm-library (width < 600px) {
  .sm-ui-header-bar > .sm-pen-header { align-items: center; }
}

.sm-ui-header-bar > [data-sm-header-probe] {
  position: absolute;
  inset: 0 auto auto 0;
  visibility: hidden;
  pointer-events: none;
}

.sm-ui-header-bar > [data-sm-header-probe][data-compact] {
  align-items: center;
  padding-block: var(--sm-header-compact-inset) 16px;
}

[data-sm-header-probe][data-compact] [data-part="heading"] { display: none; }
[data-sm-header-probe][data-compact] .sm-ui-tab-row {
  order: -1;
  flex: 1 1 0;
  min-inline-size: min(202px, 100%);
  max-inline-size: 364px;
}
[data-sm-header-probe][data-compact] .sm-ui-tabs { inline-size: 100%; }

.sm-ui-header-bar::before {
  content: '';
  position: absolute;
  inset: 0 0 auto;
  block-size: var(--sm-header-paint, 100%);
  background: var(--dsw-alias-bg-base, var(--sm-bg));
  pointer-events: none;
}
.sm-ui-header-bar[data-compact]::before { border-block-end: 0.5px solid var(--dsw-alias-border-l3, var(--sm-line)); }

/* Only the painted height is a native window-drag region or pointer target. */
.sm-ui-header-bar > [data-sm-header-live] {
  position: relative;
  block-size: var(--sm-header-paint);
  padding: 0;
  clip-path: inset(0);
}
.sm-pen-header[data-sm-header-live] .sm-ui-tab-row { display: contents; }
.sm-pen-header[data-sm-header-live] :is([data-part="heading"], [data-part="actions"], .sm-ui-tabs) {
  position: absolute;
  inset: 0 auto auto 0;
  inline-size: var(--sm-header-width);
  margin: 0;
  translate: var(--sm-header-position);
}
`;

  // package.css
  var package_default = `.sm-ui-page[data-view="package"] {
  --sm-package-gutter: clamp(24px, 4vw, 48px);
  max-inline-size: calc(960px + 2 * var(--sm-package-gutter));
  padding: 0 var(--sm-package-gutter) 48px;
}
@media (max-width: 767px) {
  .sm-ui-page[data-view="package"] { --sm-package-gutter: 20px; }
}

:is(.sm-package, .sm-file-view) { min-inline-size: 0; color: var(--sm-ink); }
:is(.sm-package, .sm-file-view)[hidden], :is(.sm-package, .sm-file-view) [hidden] { display: none !important; }
:is(.sm-package, .sm-file-view) :is(h1, p, pre, ul, ol):not(:where(.sm-document-scroll *)) { margin: 0; }
.sm-pkg-top { display: flex; padding-block-start: 28px; }
[data-platform="darwin"] .sm-pkg-top { padding-block-start: calc(28px + var(--dsh-frame-top-clearance, 0px)); }
.sm-package .sm-pkg-tile { margin-block: 32px 20px; color: var(--sm-muted); }
.sm-pkg-identity, .sm-pkg-description { display: block; overflow-wrap: anywhere; }
.sm-package .sm-pkg-identity { margin-block-start: 4px; color: var(--sm-tertiary); font: 400 12px/18px var(--sm-font-mono); }
.sm-package .sm-pkg-description { margin-block-start: 8px; color: var(--sm-muted); font: 400 14px/22px var(--sm-font); }
.sm-package .sm-pkg-gate { gap: 12px; padding-block: 18px 12px; border-color: var(--dsw-alias-border-l2, var(--sm-line)); }
.sm-pkg-gate h2 { margin: 0; font: 500 14px/20px var(--sm-font); }
.sm-package .sm-pkg-gate-error { color: var(--sm-ui-error); font: 400 12px/18px var(--sm-font); overflow-wrap: anywhere; }
.sm-pkg-gate-error:empty { display: none; }

.sm-pkg-tabs { margin-block: 28px 24px; }
.sm-pkg-tabs .sm-ui-tabs { inline-size: 244px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.sm-pkg-tabs .sm-ui-tabs::before { width: calc((100% - 4px) / 2); }
.sm-pkg-tabs .sm-ui-tab { gap: 5px; }
.sm-pkg-total { font-size: 12px; font-variant-numeric: tabular-nums; }
.sm-pkg-panel { min-inline-size: 0; }
.sm-pkg-filters { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-block-end: 12px; }
.sm-pkg-filters .sm-ui-search { flex: 1 1 150px; min-inline-size: 0; margin: 0; }
.sm-pkg-filters .sm-pkg-filter {
  min-block-size: 32px;
  max-inline-size: 100%;
  gap: 6px;
}
:is(.sm-package, .sm-file-view) :is(.sm-pkg-note, .sm-pkg-file-meta) {
  margin-block: 8px 12px;
  color: var(--sm-muted);
  font: 400 13px/20px var(--sm-font);
  overflow-wrap: anywhere;
}
:is(.sm-package, .sm-file-view) .sm-pkg-list { list-style: none; padding: 0; }
.sm-pkg-list > li + li { border-block-start: 0.5px solid var(--dsw-alias-border-l2, var(--sm-line)); }
.sm-pkg-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-inline-size: 0;
  min-block-size: 40px;
  inline-size: 100%;
  padding: 8px 2px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--sm-ink);
  text-align: start;
  font: 400 13px/20px var(--sm-font);
}
:is(.sm-package, .sm-file-view) button.sm-pkg-row, .sm-pkg-crumb { cursor: pointer; }
.sm-pkg-member { gap: 16px; padding-block: 12px; }
.sm-pkg-member-icon {
  flex: none;
  display: grid;
  place-items: center;
  inline-size: 40px;
  block-size: 40px;
  border: 0.5px solid var(--dsw-alias-border-l3, var(--sm-control-line));
  border-radius: var(--dsw-radius-md, 12px);
}
.sm-pkg-copy { display: grid; gap: 2px; }
.sm-pkg-copy, .sm-pkg-entry-name { flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.sm-pkg-name { color: var(--sm-ink); font: 500 13.5px/20px var(--sm-font); }
.sm-pkg-list :is([data-state="off"], [data-state="excluded"], [data-state="shadowed"]) .sm-pkg-name { color: var(--sm-muted); }
.sm-pkg-desc {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  color: var(--sm-tertiary);
  font: 400 13px/18px var(--sm-font);
}
.sm-pkg-state, .sm-pkg-entry-meta { color: var(--sm-muted); font: 400 12px/18px var(--sm-font); }
.sm-pkg-state { flex: none; max-inline-size: 32%; overflow-wrap: anywhere; text-align: end; }
.sm-pkg-entry-meta { max-inline-size: 38%; text-align: end; overflow-wrap: anywhere; }
.sm-pkg-arrow { color: var(--sm-tertiary); transform: rotate(180deg); }
.sm-pkg-link { color: var(--sm-muted); }

.sm-pkg-root { display: grid; gap: 4px; min-inline-size: 0; margin-block-end: 10px; }
.sm-pkg-root-label { color: var(--sm-muted); font: 400 12px/18px var(--sm-font); }
.sm-pkg-root-value {
  user-select: text;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--sm-ink);
  font: 400 12px/18px var(--sm-font-mono);
}
.sm-pkg-path, .sm-pkg-crumbs, .sm-pkg-crumbs li { min-inline-size: 0; display: flex; gap: 6px; align-items: center; }
.sm-pkg-path { margin-block-end: 10px; }
.sm-file-view .sm-pkg-path > button { flex: none; }
.sm-file-view .sm-pkg-crumbs { flex-wrap: wrap; list-style: none; padding: 0; font: 400 13px/20px var(--sm-font); }
.sm-pkg-crumbs li { max-inline-size: 100%; }
.sm-pkg-crumbs li + li::before { content: '/'; color: var(--sm-tertiary); }
.sm-pkg-crumbs [aria-current], .sm-pkg-crumb { min-inline-size: 0; overflow-wrap: anywhere; }
.sm-pkg-crumb { padding: 2px; border: 0; border-radius: 4px; background: transparent; color: var(--sm-muted); font: inherit; text-align: start; }
.sm-file-view .sm-pkg-more { min-block-size: 28px; margin-block-start: 12px; padding-inline: 10px; font: 400 12px/18px var(--sm-font); }
.sm-pkg-more[aria-disabled="true"] { opacity: .4; cursor: progress; }
.sm-file-view .sm-pkg-file-text {
  min-inline-size: 0;
  padding: 14px 16px;
  border: .5px solid var(--dsw-alias-border-l3, var(--sm-line));
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1, var(--sm-bg));
  color: var(--sm-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
  font: 400 12.5px/20px var(--sm-font-mono);
}
:is(.sm-package, .sm-file-view) :is(.sm-pkg-row, .sm-pkg-filter, .sm-pkg-file-text, .sm-pkg-crumb, .sm-pkg-crumbs [aria-current]):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
@media (hover: hover) {
  .sm-pkg-crumb:hover { color: var(--sm-ink); }
  button.sm-pkg-row:hover :is(.sm-pkg-name, .sm-pkg-entry-name) { text-decoration: underline; text-underline-offset: 3px; }
}
@container sm-ui (width < 480px) {
  .sm-pkg-member { gap: 8px; }
  .sm-pkg-row:not(.sm-pkg-member) { gap: 6px; }
}
`;

  // styles.mjs
  var stylesheet = [design_default, ui_default, dialogs_default, typography_default, toolbar_default, surfaces_default, header_scroll_default, package_default].join("\n");

  // dialogs.mjs
  var text = designText;
  var tools = [
    { id: "claude", name: "Claude Code", path: ".claude/skills", icon: "square-terminal" },
    { id: "codex", name: "Codex", path: ".agents/skills", icon: "braces" },
    { id: "gemini", name: "Gemini CLI", path: ".gemini/skills", icon: "sparkles" }
  ];
  var repositories = [
    { name: "Anthropic Skills", path: "anthropics/skills" },
    { name: "Vercel Agent Skills", path: "vercel-labs/agent-skills" },
    { name: "Google Gemini Skills", path: "google-gemini/gemini-skills" }
  ];
  var recentlyViewed = /* @__PURE__ */ new Set();
  var dialogSequence = 0;
  function el(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value != null) element.textContent = String(value);
    return element;
  }
  function glyph(name2, size = 18) {
    const svg = controlIcon(name2, size);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    return svg;
  }
  function button(label, action, style = "") {
    const control = el("button", `smf-btn ${style}`, label);
    control.type = "button";
    control.addEventListener("click", action);
    return control;
  }
  function iconTile(name2) {
    const tile = el("span", "smf-icon-tile");
    tile.append(glyph(name2));
    return tile;
  }
  function itemCopy(name2, detail, mono = true) {
    const copy = el("span", "smf-item-copy");
    const title = el("span", "smf-item-name", name2);
    title.title = name2;
    copy.append(title);
    if (detail) {
      const secondary = el("span", `smf-item-detail${mono ? " smf-mono" : ""}`, detail);
      secondary.title = detail;
      copy.append(secondary);
    }
    return copy;
  }
  function sourceCard(iconName, name2, path, trailing) {
    const card = el("div", "smf-source-card");
    card.append(iconTile(iconName), itemCopy(name2, path));
    if (trailing) card.append(trailing);
    return card;
  }
  function fieldLabel(label, id) {
    const controlLabel = el("label", "smf-label", label);
    controlLabel.htmlFor = id;
    return controlLabel;
  }
  function inputBox(control, iconName, hasChevron = false) {
    const box = el("div", "smf-input-box");
    box.append(glyph(iconName, 17), control);
    if (hasChevron) box.append(glyph("chevron-down", 15));
    return box;
  }
  function basename(path) {
    return String(path || "").split(/[\\/]/).filter(Boolean).pop() || "";
  }
  function directoryPath(directory) {
    return directory?.displayPath || directory?.path || "";
  }
  function joinDisplayPath(directory, relative) {
    const root = directoryPath(directory);
    if (!root || !relative) return root;
    const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
    return `${root.replace(/[\\/]$/, "")}${separator}${relative.replace(/[\\/]/g, separator)}`;
  }
  function githubUrl(input) {
    const value = input.trim();
    if (value.startsWith("github.com/")) return `https://${value}`;
    if (/^[\w.-]+\/[\w.-]+(?:\/.*)?$/.test(value)) return `https://github.com/${value}`;
    return value;
  }
  function repositoryPath(url) {
    return url.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "").replace(/\/$/, "");
  }
  function fileTree(name2, files, label = text("sm-r5-186", "压缩包内容")) {
    const root = /* @__PURE__ */ new Map();
    for (const path of files) {
      let directory = root;
      for (const part of String(path).split(/[\\/]/).filter((part2) => part2 && part2 !== ".")) {
        if (!directory.has(part)) directory.set(part, /* @__PURE__ */ new Map());
        directory = directory.get(part);
      }
    }
    function folder(label2, children, depth) {
      const group = el("details", "smf-tree-folder");
      group.open = depth < 2;
      const title = el("summary", "smf-tree-line");
      title.append(glyph(depth ? "folder" : "folder-open", depth ? 15 : 17), el("span", "", `${label2}/`));
      group.append(title);
      const list = el("ul", "smf-tree-list");
      const entries = [...children.entries()].sort(([a], [b]) => {
        if (a === "SKILL.md") return -1;
        if (b === "SKILL.md") return 1;
        return a.localeCompare(b);
      });
      for (const [key, descendants] of entries) {
        const item = el("li");
        if (descendants.size) item.append(folder(key, descendants, depth + 1));
        else {
          const line = el("span", "smf-tree-line");
          line.append(glyph("file-text", 15), el("span", "", key));
          item.append(line);
        }
        list.append(item);
      }
      group.append(list);
      return group;
    }
    const tree = el("div", "smf-tree smf-mono");
    tree.setAttribute("aria-label", label);
    if (root.size) tree.append(folder(name2, root, 0));
    else tree.append(el("p", "smf-empty", "压缩包中没有可预览的文件。"));
    return tree;
  }
  function familyContents(family, files) {
    const section = el("section", "smf-family");
    if (family.description) section.append(el("p", "smf-family-description", family.description));
    const heading = el("div", "smf-section-heading smf-list-heading");
    heading.append(el("h3", "smf-label", "包内技能"), el("span", "smf-count", `${family.members.length} 个技能`));
    const members = el("ul", "smf-choice-list smf-candidates smf-family-members");
    members.setAttribute("aria-label", "包内技能");
    members.tabIndex = 0;
    for (const member of family.members) {
      const row = el("li", "smf-family-member");
      const copy = itemCopy(member.name, member.description, false);
      copy.append(el("code", "smf-mono smf-member-path", member.entry));
      row.append(copy);
      if (member.invocation) row.append(el("span", "smf-count", skillState(member).label));
      members.append(row);
    }
    section.append(heading, members);
    if (files.length) {
      const details = el("details", "smf-family-files");
      details.append(el("summary", "", `查看全部 ${files.length} 个文件`));
      details.addEventListener("toggle", () => {
        if (details.open && details.childElementCount === 1) details.append(fileTree(family.id, files, "工具包文件"));
      });
      section.append(details);
    }
    return section;
  }
  function familyReceipt(result) {
    const members = result.members || result.family.members;
    const name2 = result.package?.label || result.family.name;
    const count = result.memberCount ?? members.length;
    let summary = `${result.replaced ? "已更新" : "已导入"}工具包「${name2}」，共 ${count} 个技能`;
    if (result.enabled === false) summary += "，工具包已停用";
    else if (members.every((member) => typeof member.enabled === "boolean")) {
      summary += `，其中 ${members.filter((member) => skillState(member).model).length} 个允许 Agent 自动调用`;
    }
    if (result.familyRoot) summary += `。保存到 ${result.familyRoot}`;
    return { name: name2, members, summary };
  }
  function openFlow(container, api, { kind, hasWorkspace = true }, onChanged) {
    const prefix = `skill-flow-${++dialogSequence}`;
    const opener = document.activeElement;
    const dialog = el("dialog", "sm-flow sm-design");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-labelledby", `${prefix}-title`);
    container.append(dialog);
    let active = true;
    let operation = 0;
    let writing = false;
    let libraryPromise;
    let library;
    let directoryId;
    let enabled = true;
    let localSource = null;
    let localLabel = "";
    let manualPath = false;
    let tool = tools[0];
    let scope = "user";
    let url = `https://github.com/${repositories[0].path}`;
    let source;
    let listing;
    let selected = /* @__PURE__ */ new Set();
    let query = "";
    let filter = "all";
    let queue = [];
    let index = 0;
    let preview;
    const installed = [];
    const warnings = [];
    let skipped = 0;
    let pendingRegistration = "";
    function release(handle) {
      if (handle && api.cancel) void Promise.resolve().then(() => api.cancel(handle)).catch(() => {
      });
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
      if (restoreFocus && opener?.isConnected && typeof opener.focus === "function") {
        opener.focus({ preventScroll: true });
      }
    }
    function finish(interrupted = false) {
      if (!active || writing) return;
      remove(true);
      const singles = installed.filter((item) => !item.members);
      const report = installed.filter((item) => item.members).map((item) => item.summary);
      if (singles.length === 1) report.push(`${singles[0].enabled ? "已导入并启用" : "已导入"} ${singles[0].name}`);
      else if (singles.length) report.push(`已导入 ${singles.length} 个技能`);
      if (report.length && interrupted && !pendingRegistration) report.push("其余未导入");
      if (skipped) report.push(`已跳过 ${skipped} 项`);
      if (pendingRegistration) report.push(pendingRegistration);
      if (report.length) onChanged?.([...report, ...warnings].join("。"));
    }
    const close = () => finish(true);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    let pressedOutside = false;
    function outside(event) {
      const box = dialog.getBoundingClientRect();
      return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
    }
    dialog.addEventListener("pointerdown", (event) => {
      pressedOutside = outside(event);
    });
    dialog.addEventListener("click", (event) => {
      if (pressedOutside && outside(event)) close();
      pressedOutside = false;
    });
    function layout(view, title, description = "", dismissible = true) {
      dialog.dataset.view = view;
      const header = el("header", "smf-head");
      const heading = el("h2", "", title);
      heading.id = `${prefix}-title`;
      heading.tabIndex = -1;
      header.append(heading);
      if (description) {
        const caption = el("p", "smf-subtitle", description);
        caption.id = `${prefix}-description`;
        header.append(caption);
        dialog.setAttribute("aria-describedby", caption.id);
      } else dialog.removeAttribute("aria-describedby");
      if (dismissible) {
        const cross = button("", close, "smf-close");
        cross.setAttribute("aria-label", "关闭");
        cross.title = "关闭";
        cross.append(glyph("x", 16));
        header.append(cross);
      }
      const body = el("div", "smf-body");
      const footer = el("footer", "smf-footer");
      dialog.replaceChildren(header, body, footer);
      if (dialog.open) heading.focus({ preventScroll: true });
      return { body, footer };
    }
    function show() {
      if (active && dialog.isConnected && !dialog.open) {
        dialog.showModal();
        dialog.querySelector("h2")?.focus({ preventScroll: true });
      }
    }
    function cancelButton() {
      return button(text("sm-r5-89", "取消"), close);
    }
    async function run({ title, detail, task, success, failure: failure2, back, discarded, failedAfterClose }) {
      const current = ++operation;
      writing = !back;
      const { body, footer } = layout("working", title, "", !writing);
      const loader = el("div", "smf-loading");
      const progress = el("progress", "smf-progress");
      progress.setAttribute("aria-label", detail);
      const status = el("p", "smf-loading-text", detail);
      status.setAttribute("role", "status");
      loader.append(glyph("loader", 34), status, progress);
      body.append(loader);
      if (back) footer.append(button(text("sm-r5-431", "上一步"), () => {
        operation++;
        back();
      }));
      else footer.remove();
      let result;
      try {
        result = await task(() => active && operation === current);
      } catch (error) {
        if (active && operation === current) {
          writing = false;
          failure2(error);
        } else failedAfterClose?.();
        return;
      }
      if (active && operation === current) {
        writing = false;
        success(result);
      } else discarded?.(result);
    }
    function loadLibrary() {
      if (!libraryPromise) {
        libraryPromise = Promise.resolve().then(() => api.list()).then((result) => {
          library = result;
          const directories = writableDirectories();
          if (!directories.some((directory) => directory.id === directoryId)) {
            directoryId = (directories.find((directory) => directory.kind === "personal") || directories[0])?.id;
          }
          return result;
        }).catch((error) => {
          libraryPromise = void 0;
          throw error;
        });
      }
      return libraryPromise;
    }
    function writableDirectories() {
      return (library?.directories || []).filter((directory) => directory.writable === true);
    }
    function destination() {
      return writableDirectories().find((directory) => directory.id === directoryId);
    }
    function directorySelect(afterChange) {
      const select = el("select", "smf-field");
      select.id = `${prefix}-directory`;
      const directories = writableDirectories();
      for (const directory of directories) {
        const option = el("option", "", `${directory.label}   ·   ${directoryPath(directory)}`);
        option.value = directory.id;
        option.selected = directory.id === directoryId;
        select.append(option);
      }
      if (!directories.length) {
        select.append(el("option", "", "暂无可写的技能目录"));
        select.disabled = true;
      }
      select.addEventListener("change", () => {
        directoryId = directories[select.selectedIndex]?.id;
        afterChange();
      });
      return inputBox(select, "folder", true);
    }
    function noDirectory() {
      return el("p", "smf-hint", "请在技能目录中添加可写的存放位置后重试。");
    }
    function localCardTitle() {
      return basename(localSource?.path) || localSource?.name || localLabel || localSource?.fileName || "已选择的技能";
    }
    function localPage(problem = "") {
      const { body, footer } = layout(
        "local",
        text("sm-r5-93", "从本地导入"),
        "选择技能或工具包，预览内容后选择保存目录。"
      );
      const zone = el("div", "smf-drop");
      const symbol = el("span", "smf-drop-icon");
      symbol.append(glyph("folder-plus", 24));
      const instruction = el("p", "smf-drop-title");
      const choices = el("div", "smf-drop-actions");
      choices.append(
        button(text("sm-r5-77", "选择文件"), () => pick("file"), "smf-small"),
        button(text("sm-r5-79", "选择文件夹"), () => pick("directory"), "smf-small")
      );
      zone.append(symbol, instruction, choices);
      body.append(zone);
      let entered = 0;
      zone.addEventListener("dragenter", (event) => {
        event.preventDefault();
        entered++;
        zone.classList.add("smf-dragging");
      });
      zone.addEventListener("dragover", (event) => {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      });
      zone.addEventListener("dragleave", (event) => {
        event.preventDefault();
        entered = Math.max(0, entered - 1);
        if (!entered) zone.classList.remove("smf-dragging");
      });
      zone.addEventListener("drop", (event) => {
        event.preventDefault();
        event.stopPropagation();
        entered = 0;
        zone.classList.remove("smf-dragging");
        const transfer = event.dataTransfer;
        if (!transfer) return;
        const label = transfer.files?.[0]?.name || "";
        run({
          title: text("sm-r5-93", "从本地导入"),
          detail: "正在读取拖入的技能…",
          task: () => api.dropped(transfer),
          back: () => localPage(),
          discarded: releaseUpload,
          success: (value) => {
            if (value) setLocal(value, label);
            localPage();
          },
          failure: (error) => localPage(error.message || "读取失败，请重新选择文件或输入本机路径。")
        });
      });
      const sourcePath = el("input", "smf-field smf-mono");
      if (manualPath) {
        sourcePath.id = `${prefix}-path`;
        sourcePath.type = "text";
        sourcePath.autocomplete = "off";
        sourcePath.spellcheck = false;
        sourcePath.placeholder = "~/Downloads/my-skill";
        sourcePath.value = localSource?.type === "local" ? localSource.path : "";
        const manual = el("div", "smf-manual");
        manual.append(fieldLabel("本机文件或文件夹路径", sourcePath.id), inputBox(sourcePath, "folder"));
        body.append(manual);
      }
      if (problem) {
        const alert = el("p", "smf-inline-error", problem);
        alert.setAttribute("role", "alert");
        body.append(alert);
      }
      const formats = el("dl", "smf-formats");
      for (const [name2, description] of [
        [text("sm-r5-82", "Markdown"), text("sm-r5-83", "单个 .md 文件，YAML 文件头含 name 和 description。")],
        [text("sm-r5-84", "技能文件夹"), "选择单个技能目录，或包含多个 SKILL.md 的工具包目录。"],
        [text("sm-r5-86", "压缩包"), "选择 .zip 或 .skill。包内的技能、脚本和模板将一起导入。"]
      ]) formats.append(el("dt", "", name2), el("dd", "", description));
      body.append(formats);
      const manualToggle = button(manualPath ? "收起路径输入" : "输入本机路径", () => {
        manualPath = !manualPath;
        localPage();
        if (manualPath) dialog.querySelector(`#${prefix}-path`)?.focus();
        else dialog.querySelector(".smf-footer .smf-link-btn")?.focus();
      }, "smf-link-btn smf-push");
      manualToggle.setAttribute("aria-expanded", String(manualPath));
      const next = button(text("sm-r5-91", "预览导入"), () => {
        if (localSource) previewCurrent();
      }, "smf-primary");
      footer.append(manualToggle, cancelButton(), next);
      function selectionChanged() {
        next.disabled = !localSource;
        instruction.textContent = localSource ? localCardTitle() : text("sm-r5-76", "将技能文件或文件夹拖到这里");
        instruction.title = localSource?.path || instruction.textContent;
      }
      sourcePath.addEventListener("input", () => {
        const path = sourcePath.value.trim();
        setLocal(path || null);
        selectionChanged();
      });
      sourcePath.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing && !next.disabled) next.click();
      });
      selectionChanged();
    }
    function setLocal(value, label = "") {
      if (localSource?.uploadId !== value?.uploadId) releaseUpload(localSource);
      localSource = typeof value === "string" ? { type: "local", path: value } : value;
      localLabel = label;
    }
    async function pick(type) {
      const current = ++operation;
      if (dialog.open) dialog.close();
      let problem = "";
      try {
        const value = await api.pick(type);
        if (!active || current !== operation) {
          releaseUpload(value);
          return;
        }
        if (value) {
          setLocal(value);
          manualPath = false;
        }
      } catch (error) {
        if (!active || current !== operation) return;
        manualPath = true;
        problem = error.message || "无法打开选择器，请输入本机路径。";
      }
      localPage(problem);
      show();
      if (problem) dialog.querySelector(`#${prefix}-path`)?.focus();
    }
    function toolPath(entry = tool) {
      return scope === "user" ? `~/${entry.path}` : entry.path;
    }
    function toolPage() {
      const personal = scope === "user";
      const description = personal ? "选择一个工具，查看它的个人技能目录。" : text("sm-r5-389", "以下路径均相对于当前项目根目录。");
      const { body, footer } = layout("tool", text("sm-r5-346", "从其他工具导入"), description);
      if (hasWorkspace) {
        const row = el("div", "smf-scope-row");
        const title = text("sm-r5-338", "目录范围");
        row.append(el("span", "smf-label", title));
        const scopes = el("div", "smf-segments");
        scopes.setAttribute("role", "radiogroup");
        scopes.setAttribute("aria-label", title);
        for (const [value, label, iconName] of [["user", text("sm-r5-333", "个人目录"), "house"], ["project", text("sm-r5-336", "当前项目"), "folder"]]) {
          const segment = el("label", "smf-segment");
          const radio = el("input", "smf-visually-hidden");
          radio.type = "radio";
          radio.name = `${prefix}-scope`;
          radio.value = value;
          radio.checked = value === scope;
          radio.addEventListener("change", () => {
            scope = value;
            toolPage();
            dialog.querySelector(`input[name="${prefix}-scope"]:checked`)?.focus();
          });
          segment.append(radio, glyph(iconName, 15), el("span", "", label));
          scopes.append(segment);
        }
        row.append(scopes);
        body.append(row);
      }
      const list = el("div", "smf-choice-list");
      list.setAttribute("role", "radiogroup");
      list.setAttribute("aria-label", "工具来源");
      const scanIndicators = [];
      for (const entry of tools) {
        const choice = el("label", "smf-choice");
        choice.append(iconTile(entry.icon), itemCopy(entry.name, toolPath(entry)));
        const scanned = el("span", "smf-status-tag", text("sm-r5-320", "已纳入扫描"));
        scanned.hidden = true;
        choice.append(scanned);
        scanIndicators.push([scanned, toolPath(entry)]);
        const radio = el("input", "smf-radio");
        radio.type = "radio";
        radio.name = `${prefix}-tool`;
        radio.value = entry.id;
        radio.checked = entry.id === tool.id;
        radio.addEventListener("change", () => {
          tool = entry;
        });
        choice.append(radio);
        list.append(choice);
      }
      body.append(list);
      footer.append(cancelButton(), button(text("sm-r5-344", "查看技能"), () => loadCandidates(), "smf-primary"));
      void loadLibrary().then(() => {
        if (list.isConnected) for (const [badge, path] of scanIndicators) {
          badge.hidden = !library.directories.some((directory) => directoryPath(directory) === path);
        }
      }).catch(() => {
      });
    }
    function githubPage() {
      const { body, footer } = layout(
        "github",
        text("sm-r5-476", "从 GitHub 导入"),
        text("sm-r5-477", "粘贴公开仓库或技能子目录链接，也可以从下方选择仓库。")
      );
      const input = el("input", "smf-field smf-mono");
      input.id = `${prefix}-url`;
      input.type = "text";
      input.inputMode = "url";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.value = url;
      input.placeholder = text("sm-r5-465", "https://github.com/anthropics/skills");
      body.append(fieldLabel(text("sm-r5-463", "来源链接"), input.id), inputBox(input, "link"));
      const group = el("div", "smf-section-heading smf-repos-heading");
      const link = el("a", "smf-external", text("sm-r5-468", "浏览 skills.sh 目录"));
      link.href = "https://skills.sh/";
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.append(glyph("external-link", 13));
      group.append(el("span", "smf-label", text("sm-r5-467", "常用仓库")), link);
      body.append(group);
      const list = el("div", "smf-choice-list");
      const next = button(text("sm-r5-474", "查看技能"), () => loadCandidates(), "smf-primary");
      function updateUrl() {
        url = input.value;
        const path = repositoryPath(githubUrl(url));
        for (const row of list.children) {
          const current = row.dataset.repository === path;
          row.setAttribute("aria-pressed", String(current));
          row.lastElementChild.replaceChildren(glyph(current ? "check" : "arrow-up-left", 17));
        }
        next.disabled = !url.trim();
      }
      for (const repo of repositories) {
        const row = button("", () => {
          input.value = `https://github.com/${repo.path}`;
          updateUrl();
        }, "smf-choice");
        row.dataset.repository = repo.path;
        row.append(iconTile("book-marked"), itemCopy(repo.name, repo.path), el("span", "smf-trailing"));
        list.append(row);
      }
      input.addEventListener("input", updateUrl);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing && !next.disabled) next.click();
      });
      body.append(list);
      footer.append(cancelButton(), next);
      updateUrl();
    }
    function sourcePage() {
      if (kind === "tool") toolPage();
      else if (kind === "github") githubPage();
      else localPage();
    }
    function sourceInfo() {
      if (kind === "tool") return {
        name: tool.name,
        path: listing?.sourcePath || toolPath(),
        icon: tool.icon,
        tag: scope === "user" ? text("sm-r5-333", "个人目录") : text("sm-r5-336", "当前项目")
      };
      const path = repositoryPath(githubUrl(url));
      const repo = repositories.find((entry) => entry.path === path);
      return {
        name: repo?.name || path.split("/").slice(0, 2).join("/") || "GitHub",
        path,
        icon: "git-branch",
        tag: text("sm-r5-503", "公开仓库")
      };
    }
    function loadCandidates() {
      source = kind === "tool" ? { type: "tool", tool: tool.id, scope } : { type: "github", url: githubUrl(url) };
      const title = kind === "tool" ? text("sm-r5-346", "从其他工具导入") : text("sm-r5-476", "从 GitHub 导入");
      listing = null;
      queue = [];
      index = 0;
      run({
        title,
        detail: kind === "tool" ? "正在扫描技能目录…" : "正在读取公开仓库的技能目录…",
        task: () => Promise.all([api.candidates(source), loadLibrary()]),
        back: sourcePage,
        success: ([result]) => {
          listing = result;
          selected = /* @__PURE__ */ new Set();
          query = "";
          filter = "all";
          if (listing.items.length === 1 && !alreadyInstalled(listing.items[0])) selected.add(listing.items[0].id);
          candidatesPage();
        },
        failure: (error) => problemPage({ title, error, name: "读取来源失败", back: sourcePage, retry: loadCandidates })
      });
    }
    function alreadyInstalled(item) {
      if (item.kind === "family") return Boolean(item.installed || installed.some((skill) => skill.members && skill.name === item.name) || library?.items?.some((skill) => skill.package?.label === item.name || skill.package?.name === item.name));
      return Boolean(item.installed || (library?.items || []).some((skill) => skill.name === item.name) || installed.some((skill) => skill.name === item.name || skill.members?.some((member) => member.name === item.name)));
    }
    function recentKey(item) {
      return JSON.stringify([source.url, item.path || item.name]);
    }
    function candidatesPage() {
      const github = kind === "github";
      const title = github ? text("sm-r5-525", "从 GitHub 导入 · 选择技能") : text("sm-r5-436", "从其他工具导入 · 选择技能");
      const { body, footer } = layout(github ? "github-skills" : "tool-skills", title);
      const info = sourceInfo();
      body.append(sourceCard(info.icon, info.name, info.path, el("span", "smf-status-tag", info.tag)));
      const search = el("input", "smf-field");
      if (github) {
        const filters = el("div", "smf-filters");
        search.type = "search";
        search.value = query;
        search.placeholder = text("sm-r5-506", "搜索技能名称或路径");
        search.setAttribute("aria-label", search.placeholder);
        const range = el("select", "smf-field");
        range.setAttribute("aria-label", "筛选技能");
        for (const [value, label] of [["all", "全部技能"], ["recent", text("sm-r5-509", "最近浏览")], ["selected", "已选择"]]) {
          const option = el("option", "", label);
          option.value = value;
          option.selected = value === filter;
          range.append(option);
        }
        search.addEventListener("input", () => {
          query = search.value;
          updateList();
        });
        range.addEventListener("change", () => {
          filter = range.value;
          updateList();
        });
        filters.append(inputBox(search, "search"), inputBox(range, "list-filter", true));
        body.append(filters);
      }
      const head = el("div", "smf-section-heading smf-list-heading");
      const num = el("span", "smf-count");
      head.append(el("span", "smf-label", github ? text("sm-r5-512", "技能目录") : text("sm-r5-423", "目录中的技能")), num);
      const list = el("div", "smf-choice-list smf-candidates");
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", "选择要导入的技能");
      body.append(head, list);
      if (listing.warnings?.length) {
        const details = el("details", "smf-list-warnings");
        const notes = el("ul");
        for (const warning of listing.warnings) notes.append(el("li", "", warning));
        details.append(el("summary", "", `${listing.warnings.length} 项读取提示`), notes);
        body.append(details);
      }
      if (destination()) {
        const hint = el("p", "smf-save-note");
        hint.append(
          glyph("folder", 15),
          el("span", "", text("sm-r5-426", "默认保存到")),
          el("span", "smf-mono", directoryPath(destination())),
          el("span", "", text("sm-r5-428", "，可在确认时更改。"))
        );
        body.append(hint);
      }
      const count = el("span", "smf-count smf-push");
      count.setAttribute("aria-live", "polite");
      const next = button(text("sm-r5-433", "预览导入"), () => {
        queue = listing.items.filter((item) => selected.has(item.id));
        index = 0;
        if (queue.length) previewCurrent();
      }, "smf-primary");
      footer.append(count, button(text("sm-r5-431", "上一步"), sourcePage), next);
      function updateCount() {
        count.textContent = `已选 ${selected.size} 项`;
        next.disabled = !selected.size;
      }
      function updateList() {
        const needle = query.trim().toLowerCase();
        const visible = listing.items.filter((item) => {
          if (filter === "recent" && !recentlyViewed.has(recentKey(item))) return false;
          if (filter === "selected" && !selected.has(item.id)) return false;
          return !needle || `${item.name}
${item.path || ""}
${item.description || ""}`.toLowerCase().includes(needle);
        });
        num.textContent = github ? `当前显示 ${visible.length} 项` : `${visible.length} 项`;
        list.replaceChildren();
        for (const item of visible) {
          const row = el("label", "smf-candidate");
          const checkbox = el("input", "smf-checkbox");
          checkbox.type = "checkbox";
          checkbox.checked = selected.has(item.id);
          checkbox.setAttribute("aria-label", item.name);
          checkbox.addEventListener("change", () => {
            if (checkbox.checked) selected.add(item.id);
            else selected.delete(item.id);
            if (filter === "selected") {
              updateList();
              (list.querySelector("input") || search).focus();
            } else updateCount();
          });
          row.append(checkbox, itemCopy(item.name, github ? item.path || item.description : item.description || item.path, github));
          if (item.kind === "family") row.append(el("span", "smf-count", `工具包 · ${item.memberCount} 个技能`));
          if (alreadyInstalled(item)) {
            const note = el("span", "smf-status-tag", text("sm-r5-410", "已在技能库"));
            checkbox.setAttribute("aria-label", `${item.name}，${note.textContent}`);
            row.append(note);
          }
          list.append(row);
        }
        if (!visible.length) {
          let empty = "没有匹配的技能。";
          if (!listing.items.length) empty = "这个来源中没有找到技能。";
          else if (!needle && filter === "recent") empty = "尚未预览此仓库中的技能。";
          else if (!needle && filter === "selected") empty = "还没有选择技能。";
          list.append(el("p", "smf-empty", empty));
        }
        list.scrollTop = 0;
        updateCount();
      }
      updateList();
    }
    function selectedSource() {
      releasePreview();
      if (kind === "local") localPage();
      else candidatesPage();
    }
    function previewCurrent() {
      const options = kind === "local" ? localSource : { ...source, id: queue[index].id };
      const name2 = kind === "local" ? localCardTitle() : queue[index].name;
      releasePreview();
      run({
        title: text("sm-r5-91", "预览导入"),
        detail: `正在检查 ${name2}…`,
        task: async (isCurrent) => {
          await loadLibrary();
          if (isCurrent()) return api.preview(options);
        },
        back: selectedSource,
        discarded: (value) => release(value?.token),
        success: (value) => {
          preview = value;
          if (kind === "github") {
            const key = recentKey(queue[index]);
            recentlyViewed.delete(key);
            recentlyViewed.add(key);
            if (recentlyViewed.size > 100) recentlyViewed.delete(recentlyViewed.values().next().value);
          }
          if (preview.format === "archive" && !preview.family) archivePage();
          else reviewPage();
        },
        failure: (error) => {
          const title = text("sm-r5-293", "检查技能文件");
          if (kind !== "local" && ["CANDIDATE_EXPIRED", "SOURCE_CHANGED"].includes(error.code)) {
            problemPage({ title, error, name: "来源已更新", back: sourcePage, retry: loadCandidates, retryLabel: "重新读取来源" });
          } else if (localSource?.uploadId && error.code === "PREVIEW_EXPIRED") {
            setLocal(null);
            localPage(error.message || "上传已过期，请重新选择文件。");
          } else problemPage({ title, error, name: "无法预览技能", back: selectedSource, retry: previewCurrent, canSkip: true });
        }
      });
    }
    function previewCard(reselect = true, archiveCount = false) {
      const item = queue[index];
      let label, path, iconName;
      if (kind === "local") {
        label = localSource?.uploadId ? localCardTitle() : preview?.sourceLabel || localCardTitle();
        path = preview?.sourcePath || localSource?.path || "";
        const isMarkdown = preview?.format === "markdown" || /\.md$/i.test(label);
        const isArchive = preview?.format === "archive" || /\.(skill|zip)$/i.test(label);
        iconName = isMarkdown ? "file-text" : isArchive ? "file-archive" : "folder-open";
        if (!preview?.family && path === label && localSource?.uploadId) path = isMarkdown ? "Markdown" : isArchive ? "ZIP 格式" : "技能文件夹";
      } else {
        const info = sourceInfo();
        label = item ? `${info.name} · ${preview?.name || item.name}` : info.name;
        path = preview?.sourcePath || item?.path || info.path;
        iconName = info.icon;
      }
      if (archiveCount) path = `ZIP 格式 · ${(preview.files || []).length} 个文件`;
      if (preview?.family) label = preview.family.name;
      return sourceCard(iconName, label, path, reselect ? button(text("sm-r5-103", "重新选择"), selectedSource, "smf-ghost smf-small") : null);
    }
    function archivePage() {
      const { body, footer } = layout(
        "archive",
        text("sm-r5-192", "预览技能包"),
        text("sm-r5-193", "导入时将保留技能说明和配套文件的目录结构。")
      );
      body.append(
        previewCard(true, true),
        el("p", "smf-label smf-tree-label", text("sm-r5-186", "压缩包内容")),
        fileTree(preview.name, preview.files || [])
      );
      footer.append(cancelButton(), button(text("sm-r5-190", "核对信息"), reviewPage, "smf-primary"));
    }
    function reviewSubtitle() {
      if (kind === "tool") return `所选技能将从 ${tool.name} 目录复制到下方位置。`;
      if (kind === "github") return text("sm-r5-591", "所选技能子目录将从 GitHub 复制到下方位置。");
      if (preview.format === "markdown") return text("sm-r5-159", "请核对 Markdown 文件中的技能信息，再选择保存位置。");
      if (preview.format === "archive") return text("sm-r5-226", "解包后，技能说明和配套文件将保存到同一目录。");
      return text("sm-r5-126", "这个文件夹中的技能说明和配套文件将一起导入。");
    }
    function targetPath() {
      const entry = preview.targetRelativePath || preview.family?.id || preview.entry || (preview.format === "markdown" ? `${preview.name}.md` : `${preview.name}/SKILL.md`);
      return joinDisplayPath(destination(), entry);
    }
    function batchControls(footer) {
      if (queue.length <= 1) return;
      const group = el("div", "smf-batch smf-push");
      group.append(
        el("span", "smf-count", `第 ${index + 1} / ${queue.length} 项`),
        button("跳过此项", () => advance(true), "smf-link-btn")
      );
      footer.append(group);
    }
    function enableSwitch() {
      const state = el("label", "smf-enable");
      const toggle = el("input", "smf-switch");
      toggle.type = "checkbox";
      toggle.setAttribute("role", "switch");
      toggle.checked = enabled;
      toggle.setAttribute("aria-checked", String(enabled));
      toggle.addEventListener("change", () => {
        enabled = toggle.checked;
        toggle.setAttribute("aria-checked", String(enabled));
      });
      state.append(el("span", "smf-label", text("sm-r5-117", "导入后启用")), toggle);
      return state;
    }
    function reviewPage() {
      const family = preview.family;
      const { body, footer } = layout(
        "review",
        family ? "确认导入工具包" : text("sm-r5-125", "确认导入"),
        family ? "包内所有技能和共享文件将一起保存。" : reviewSubtitle()
      );
      body.append(previewCard());
      if (family) body.append(familyContents(family, preview.files));
      else {
        const facts = el("dl", "smf-facts");
        facts.append(
          el("dt", "", text("sm-r5-106", "技能名称")),
          el("dd", "smf-fact-name", preview.name),
          el("dt", "", text("sm-r5-108", "描述")),
          el("dd", "", preview.description || "—")
        );
        body.append(facts);
      }
      const save = el("div", "smf-save-row");
      const target = el("div", "smf-target");
      const path = el("p", "smf-mono smf-output-path");
      path.setAttribute("aria-live", "polite");
      const directory = directorySelect(() => {
        path.textContent = targetPath();
      });
      path.textContent = targetPath();
      target.append(directory, destination() ? path : noDirectory());
      save.append(fieldLabel(text("sm-r5-111", "保存到"), `${prefix}-directory`), target);
      body.append(save);
      if (family) {
        const note = family.enabled === false ? "来源工具包已停用。" : "新导入的技能沿用包内的调用设置。";
        body.append(el("p", "smf-hint", `${note}更新时保留已有工具包的开关和成员的禁用设置。`));
      } else body.append(enableSwitch());
      batchControls(footer);
      const next = button(family ? "导入工具包" : text("sm-r5-123", "确认导入"), () => commit(false), "smf-primary");
      next.disabled = !destination();
      footer.append(cancelButton(), next);
    }
    function commit(replace) {
      if (writing || !preview || !destination()) return;
      const family = preview.family;
      const args = { token: preview.token, directoryId };
      if (!family) args.enabled = enabled;
      if (replace) args.conflict = "replace";
      const title = family ? "导入工具包" : text("skv-424", "导入技能");
      const name2 = family?.name || preview.name;
      run({
        title,
        detail: `正在导入 ${name2}…`,
        task: () => api.commit(args),
        failedAfterClose: () => release(args.token),
        discarded: () => release(args.token),
        success: (result) => {
          installed.push(family ? familyReceipt(result) : { name: name2, enabled: result?.enabled ?? enabled });
          pendingRegistration = "";
          if (result?.warning) warnings.push(result.warning);
          releasePreview();
          advance(false);
        },
        failure: (error) => {
          if (error.code === "CONFLICT") {
            conflictPage(error);
            return;
          }
          if (error.code === "REGISTRATION_FAILED") {
            pendingRegistration = family ? `工具包「${name2}」已保存到 ${error.details?.path || targetPath()}，${error.details?.memberCount ?? family.members.length} 个技能尚未完成登记` : `${name2} 的文件已保存，技能尚未登记`;
            problemPage({
              title,
              error,
              name: "文件已保存，技能尚未登记",
              back: close,
              backLabel: "关闭",
              retry: () => commit(replace),
              retryLabel: "重试登记"
            });
            return;
          }
          if (["CONNECTION_FAILED", "BUSY", "IMPORT_BUSY", "IMPORT_IN_PROGRESS"].includes(error.code)) {
            problemPage({
              title,
              error,
              name: "尚未确认导入结果",
              back: close,
              backLabel: "关闭",
              retry: () => commit(replace),
              retryLabel: "重试本次导入"
            });
            return;
          }
          if (error.code === "INVALID_TARGET") {
            libraryPromise = void 0;
            problemPage({
              title,
              error,
              name: "存放目录已变化",
              back: selectedSource,
              retry: previewCurrent,
              retryLabel: "重选保存位置",
              canSkip: true
            });
            return;
          }
          const expired = error.code === "PREVIEW_EXPIRED";
          problemPage({
            title,
            error,
            name: expired ? "预览已过期" : error.code === "TARGET_OCCUPIED" ? "目标位置已有其他文件" : "导入失败",
            back: expired ? selectedSource : reviewPage,
            backLabel: expired ? "重新选择" : "返回确认",
            retry: previewCurrent,
            retryLabel: "重新预览",
            canSkip: true
          });
        }
      });
    }
    function advance(skip) {
      if (skip) {
        skipped++;
        releasePreview();
      }
      if (queue[index]) selected.delete(queue[index].id);
      if (index + 1 < queue.length) {
        index++;
        previewCurrent();
      } else finish();
    }
    function alertBox(title, message) {
      const alert = el("div", "smf-alert");
      alert.setAttribute("role", "alert");
      const copy = el("div");
      copy.append(el("strong", "", title));
      if (message) copy.append(el("p", "", message));
      alert.append(glyph("circle-alert", 18), copy);
      return alert;
    }
    function conflictPage(error) {
      const family = preview.family;
      const { body, footer } = layout("conflict", family ? "替换工具包" : text("skv-503", "导入技能"));
      const existing = error.details?.existingPath || error.existingPath;
      const target = error.details?.targetPath || error.targetPath || targetPath();
      const warning = alertBox(family ? "已存在同名工具包" : text("skv-492", "已存在同名技能"), existing ? "" : error.message);
      if (existing) warning.lastElementChild.append(el("p", "smf-conflict-path smf-mono", existing));
      if (target !== existing) warning.lastElementChild.append(el("p", "smf-conflict-path smf-mono", `导入到 ${target}`));
      warning.lastElementChild.append(el("p", "", family ? `将用包内 ${family.members.length} 个技能及其配套文件替换整个目录，原有禁用设置会保留。` : text("skv-494", "替换会覆盖该目录中的现有文件。")));
      body.append(previewCard(false), warning);
      batchControls(footer);
      footer.append(cancelButton(), button("改选目录", reviewPage), button(text("skv-501", "确认替换"), () => commit(true), "smf-primary"));
    }
    function problemPage({ title, name: name2, error, back, backLabel, retry, retryLabel, canSkip = false }) {
      const { body, footer } = layout("error", title);
      body.append(previewCard(false));
      body.append(alertBox(name2, error?.message || String(error || "操作失败，请重试。")));
      if (canSkip) batchControls(footer);
      footer.append(
        button(backLabel || text("sm-r5-289", "重新选择"), back),
        button(retryLabel || text("sm-r5-291", "重新检查"), retry, "smf-primary")
      );
    }
    sourcePage();
    show();
    return { close, cleanup: () => remove(false) };
  }
  function removalModal(container, view, title, onClose) {
    const dialog = el("dialog", "sm-flow sm-design smf-removal");
    dialog.dataset.view = view;
    const heading = el("h2", "", title);
    heading.id = `skill-flow-${++dialogSequence}-title`;
    heading.tabIndex = -1;
    dialog.setAttribute("aria-labelledby", heading.id);
    const head = el("header", "smf-head");
    const body = el("div", "smf-body");
    const footer = el("footer", "smf-footer");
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
    const dismiss = () => {
      if (!busy) close();
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      dismiss();
    });
    const status = (message, pending = false) => {
      const node = el("div", "smf-subtitle");
      node.setAttribute("role", "status");
      node.append(el("span", "", message));
      if (pending) {
        const progress = el("progress", "smf-progress");
        progress.setAttribute("aria-label", message);
        node.append(progress);
      }
      return node;
    };
    const alert = (error) => {
      const node = el("p", "smf-inline-error", error?.message || "请求未完成，请重试。");
      node.setAttribute("role", "alert");
      return node;
    };
    const closeButton = (label) => button(label, dismiss);
    const focusHeading = () => heading.focus({ preventScroll: true });
    function working(value) {
      busy = value;
      for (const control of dialog.querySelectorAll("button")) control.disabled = value;
      if (value) focusHeading();
    }
    container.append(dialog);
    dialog.showModal();
    focusHeading();
    return { dialog, body, footer, close, closeButton, working, status, alert, focusHeading, active: () => active };
  }
  function openRemovalDialog(container, { kind, id, prepare, commit, onRemoved, onClose }) {
    const title = kind === "package" ? "删除技能包" : "删除技能";
    const modal = removalModal(container, "remove-skill", `${title}？`, onClose);
    modal.dialog.dataset.kind = kind;
    const { dialog, body, footer, close, closeButton, working, status, alert, focusHeading, active } = modal;
    function showProblem(error, committedAttempt) {
      body.append(alert(error));
      const uncertain = ["CONNECTION_FAILED", "RECOVERY_REQUIRED", "SNAPSHOT_FAILED"].includes(error?.code);
      if (committedAttempt && uncertain) {
        body.append(el("p", "smf-subtitle", "请刷新技能列表，并在“已删除”中查看恢复记录。"));
      }
      const dismiss = closeButton("关闭");
      footer.replaceChildren(dismiss);
      if (!committedAttempt || ["REMOVAL_EXPIRED", "TARGET_CHANGED"].includes(error?.code)) {
        footer.append(button("重新核对", load));
      }
      dismiss.focus({ preventScroll: true });
    }
    async function load() {
      const cancel = closeButton("取消");
      dialog.removeAttribute("aria-describedby");
      body.replaceChildren(status("正在核对文件位置…", true));
      footer.replaceChildren(cancel);
      cancel.focus({ preventScroll: true });
      try {
        const plan = await prepare();
        if (!active()) return;
        if (!plan?.token || plan.kind !== kind || plan.id !== id || !plan.name || !plan.path || !["file", "directory"].includes(plan.scope) || kind === "package" && (plan.scope !== "directory" || !Number.isSafeInteger(plan.memberCount))) {
          throw new Error("无法确认要删除的文件范围。");
        }
        const facts = el("dl", "smf-removal-facts");
        facts.id = `${dialog.getAttribute("aria-labelledby")}-facts`;
        facts.append(
          el("dt", "", "名称"),
          el("dd", "", plan.name),
          el("dt", "", "原位置"),
          el("dd", "smf-mono", plan.path)
        );
        const scope = kind === "package" ? `整个技能包目录及其内容，包括 ${plan.memberCount} 个技能和配套文件。` : plan.scope === "directory" ? "整个技能目录，包括技能说明和目录里的配套文件。" : "此技能文件。";
        facts.append(el("dt", "", "删除范围"), el("dd", "", scope));
        body.replaceChildren(facts);
        dialog.setAttribute("aria-describedby", facts.id);
        if (plan.members?.length) {
          const members = el("details", "smf-removal-members");
          const list = el("ul");
          for (const member of plan.members) list.append(el("li", "", member.name));
          members.append(el("summary", "", "查看包内技能"), list);
          body.append(members);
        }
        body.append(el("p", "smf-subtitle", "删除后可在“已删除”中恢复到原位置。"));
        footer.append(button(title, async () => {
          working(true);
          const pending = status("正在删除…", true);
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
        }, "smf-destructive"));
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
  function openRecoveryDialog(container, { list, restore, onRestored, onClose }) {
    const modal = removalModal(container, "removed-skills", "已删除", onClose);
    const { body, footer, close, closeButton, working, status, alert, active } = modal;
    const date = new Intl.DateTimeFormat(void 0, { dateStyle: "medium", timeStyle: "short" });
    let loading = false;
    const refresh = button("刷新", () => load(), "smf-push");
    const done = closeButton("关闭");
    const entries = el("ul", "smf-recovery-list");
    entries.setAttribute("aria-label", "已删除的技能和技能包");
    const feedback = el("div");
    body.append(feedback, entries);
    footer.append(refresh, done);
    async function recover(receipt, control) {
      working(true);
      feedback.replaceChildren(status(`正在恢复 ${receipt.name}…`, true));
      try {
        const restored = await restore(receipt.id);
        if (!active()) return;
        control.closest("li").remove();
        const result = `已恢复 ${restored.name}`;
        feedback.replaceChildren(status(result));
        onRestored(receipt.id);
        if (!entries.childElementCount) feedback.append(el("p", "smf-empty", "没有可恢复的技能或技能包。"));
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
      refresh.setAttribute("aria-disabled", "true");
      const progress = status("正在读取已删除的技能…", true);
      if (preserveFeedback) feedback.append(progress);
      else feedback.replaceChildren(progress);
      entries.replaceChildren();
      try {
        const receipts = await list();
        if (!active()) return;
        progress.remove();
        if (!receipts.length) feedback.append(el("p", "smf-empty", "没有可恢复的技能或技能包。"));
        for (const receipt of receipts) {
          const item = el("li", "smf-recovery-item");
          const copy = el("div");
          const removedAt = Number.isFinite(receipt.removedAt) ? date.format(receipt.removedAt) : "";
          const kind = receipt.kind === "package" ? `技能包 · ${receipt.memberCount} 个技能` : "技能";
          copy.append(
            el("strong", "", receipt.name),
            el("div", "smf-subtitle", [kind, removedAt].filter(Boolean).join(" · ")),
            el("code", "smf-mono", receipt.path)
          );
          item.append(copy);
          if (receipt.canRestore) {
            const control = button("恢复", () => recover(receipt, control), "smf-small");
            control.setAttribute("aria-label", `恢复 ${receipt.name}`);
            item.append(control);
          } else {
            copy.append(el("p", "smf-subtitle", receipt.restoreReason || "当前无法恢复。"));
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
        if (active()) refresh.removeAttribute("aria-disabled");
      }
    }
    done.focus({ preventScroll: true });
    void load();
    return { cleanup: () => close(false) };
  }

  // inventory.mjs
  var byName = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  var normalized = (value) => String(value || "").normalize("NFKC").toLocaleLowerCase();
  function isProjectEntry(entry) {
    if (entry.kind === "package") return entry.hasProjectSkills === true;
    return entry.source === "project-dsh" || entry.source === "project-agents";
  }
  function builtinPreview(cards, searching) {
    if (searching || cards.length <= 6) return cards;
    return cards.slice(0, 6);
  }
  function timestamp(value) {
    const time = typeof value === "number" ? value : Date.parse(value);
    return Number.isFinite(time) ? time : -Infinity;
  }
  function isEnabled(item) {
    return item.enabled === true && item.effective !== false;
  }
  function sortInventory(items, sort = "updated") {
    return items.sort((a, b) => {
      if (sort === "updated") {
        const enabledFirst = Number(isEnabled(b)) - Number(isEnabled(a));
        if (enabledFirst) return enabledFirst;
        const newestFirst = timestamp(b.updatedAt) - timestamp(a.updatedAt);
        if (newestFirst) return newestFirst;
      }
      const comparison = byName.compare(a.name, b.name);
      return sort === "za" ? -comparison : comparison;
    });
  }
  function indexInventory(items) {
    const packages = /* @__PURE__ */ new Map();
    for (const item of items) {
      const pkg = item.package;
      if (!pkg?.id) continue;
      if (!packages.has(pkg.id)) packages.set(pkg.id, { pkg, members: [] });
      packages.get(pkg.id).members.push(item);
    }
    return packages;
  }
  function inventoryResults(items, packages, { query = "", filter = "all", sort = "updated" } = {}) {
    const keyword = normalized(query.trim());
    const cards = [];
    const packageCards = /* @__PURE__ */ new Map();
    let skillCount = 0;
    for (const item of items) {
      if (!matchesSkillState(item, filter)) continue;
      const bundle = packages.get(item.package?.id);
      const pkg = bundle?.pkg;
      const matchesPackage = !!pkg && keyword !== "" && normalized(`${pkg.label}
${pkg.name}
${pkg.description || ""}`).includes(keyword);
      if (keyword && !matchesPackage && !normalized(`${item.name}
${item.description || ""}`).includes(keyword)) continue;
      skillCount++;
      if (!bundle) {
        cards.push(item);
        continue;
      }
      let card = packageCards.get(pkg.id);
      if (!card) {
        card = {
          kind: "package",
          id: pkg.id,
          name: pkg.label || pkg.name,
          category: pkg.category || item.category,
          source: item.source,
          pkg,
          members: bundle.members,
          total: bundle.members.length,
          matched: 0,
          hasProjectSkills: false,
          enabled: pkg.enabled ?? bundle.members.some(isEnabled),
          initialQuery: matchesPackage ? "" : query.trim(),
          initialFilter: filter,
          updatedAt: -Infinity
        };
        packageCards.set(pkg.id, card);
        cards.push(card);
      }
      card.matched++;
      if (isProjectEntry(item)) card.hasProjectSkills = true;
      card.updatedAt = Math.max(card.updatedAt, timestamp(item.updatedAt));
    }
    return { cards: sortInventory(cards, sort), skillCount, packageCount: packageCards.size };
  }

  // file-view.mjs
  function sizeLabel(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let amount = bytes;
    let unit = 0;
    while (amount >= 1024 && unit < units.length - 1) {
      amount /= 1024;
      unit++;
    }
    return `${Number(amount.toFixed(unit && amount < 10 ? 1 : 0))} ${units[unit]}`;
  }
  function fileType(name2) {
    const ext = /\.([\p{L}\d]+)$/u.exec(name2)?.[1].toLowerCase();
    if (ext === "md" || ext === "markdown") return "Markdown";
    if (ext === "yml") return "YAML";
    return ext ? ext.toUpperCase() : "文件";
  }
  function createFileView(container, api, { renderMarkdown } = {}) {
    const doc = container.ownerDocument;
    const scroller = container.closest(".sm-ui-scroll") || container;
    function el2(tag, className, text3) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text3 != null) node.textContent = text3;
      return node;
    }
    function button2(className, text3, action) {
      const node = el2("button", className, text3);
      node.type = "button";
      node.addEventListener("click", action);
      return node;
    }
    function iconButton(label, icon2, action) {
      const node = button2("sm-ui-icon-button", "", action);
      node.setAttribute("aria-label", label);
      node.title = label;
      node.append(controlIcon(icon2, 14));
      return node;
    }
    function rightArrow() {
      const arrow = controlIcon("arrow-left", 12);
      arrow.classList.add("sm-pkg-arrow");
      return arrow;
    }
    const filesPanel = el2("div", "sm-file-view");
    filesPanel.hidden = true;
    const rootLocation = el2("div", "sm-pkg-root");
    const rootPath = el2("code", "sm-pkg-root-value");
    rootLocation.append(el2("span", "sm-pkg-root-label", "根路径"), rootPath);
    const navigation = el2("nav", "sm-pkg-path");
    navigation.setAttribute("aria-label", "文件路径");
    const up = iconButton("返回上一级目录", "arrow-left", goUp);
    up.setAttribute("aria-keyshortcuts", "Escape Alt+ArrowUp");
    up.title = "返回上一级目录（Esc）";
    const crumbs = el2("ol", "sm-pkg-crumbs");
    navigation.append(up, crumbs);
    const fileList = el2("ul", "sm-pkg-list");
    fileList.setAttribute("aria-label", "目录内容");
    const preview = el2("section", "sm-pkg-preview");
    preview.setAttribute("aria-label", "文件预览");
    const fileNote = el2("p", "sm-pkg-note");
    fileNote.setAttribute("role", "status");
    const retryBox = el2("div", "sm-ui-warning");
    const reason = el2("span");
    reason.setAttribute("role", "alert");
    const retry = button2("sm-ui-text-action", "重试", () => readLocation());
    retryBox.append(reason, retry);
    const more = button2("sm-ui-button sm-pkg-more", "加载更多", () => readLocation());
    filesPanel.append(rootLocation, navigation, fileList, preview, fileNote, retryBox, more);
    container.append(filesPanel);
    let resource = null;
    let path = "";
    let file = null;
    let markdown = null;
    let pending = false;
    let request = 0;
    let disposed = false;
    const folders = /* @__PURE__ */ new Map();
    const positions = /* @__PURE__ */ new Map();
    const documentPositions = /* @__PURE__ */ new Map();
    const entryButtons = /* @__PURE__ */ new Map();
    const currentCrumb = () => crumbs.lastElementChild?.lastElementChild;
    function screenKey() {
      return file ? `file:${file.path}` : `directory:${path}`;
    }
    function saveScroll() {
      const waiting = file && (!file.data || markdown && !markdown.region);
      if (waiting && positions.has(screenKey())) return;
      positions.set(screenKey(), scroller.scrollTop);
    }
    function restoreScroll() {
      scroller.scrollTop = positions.get(screenKey()) || 0;
    }
    function unmountMarkdown() {
      if (!markdown) return;
      const { filePath, region, dispose: dispose2 } = markdown;
      markdown = null;
      if (region) documentPositions.set(filePath, region.scrollTop);
      dispose2?.();
    }
    function invalidate() {
      request++;
      pending = false;
      unmountMarkdown();
    }
    function directory() {
      if (!folders.has(path)) folders.set(path, { entries: [], loaded: false, next: 0, error: "" });
      return folders.get(path);
    }
    function openLocation(nextPath, nextFile = null) {
      if (!resource.browse) return;
      if (nextPath === path && nextFile?.path === file?.path) return;
      const previous = file?.path || path;
      const prefix = nextPath ? `${nextPath}/` : "";
      const child = !nextFile && previous.startsWith(prefix) && previous !== nextPath ? prefix + previous.slice(prefix.length).split("/")[0] : void 0;
      saveScroll();
      invalidate();
      path = nextPath;
      file = nextFile ? { ...nextFile, data: null, error: "" } : null;
      showLocation(child);
      restoreScroll();
      const target = entryButtons.get(child) || currentCrumb();
      target?.focus({ preventScroll: true });
    }
    function goUp() {
      if (file) openLocation(path);
      else if (path) openLocation(path.split("/").slice(0, -1).join("/"));
    }
    filesPanel.addEventListener("keydown", (event) => {
      if (!resource?.browse || !file && !path || event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape" || event.altKey && event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        goUp();
      }
    });
    function renderCrumbs() {
      const chain = [];
      if (resource.browse) {
        chain.push({ name: "根目录", path: "" });
        for (const name2 of path.split("/").filter(Boolean)) {
          chain.push({ name: name2, path: [chain.at(-1).path, name2].filter(Boolean).join("/") });
        }
      }
      if (file) chain.push(file);
      crumbs.replaceChildren(...chain.map((part, index) => {
        const li = el2("li");
        const current = index === chain.length - 1;
        const segment = current ? el2("span", "", part.name) : button2("sm-pkg-crumb", part.name, () => openLocation(part.path));
        if (current) {
          segment.setAttribute("aria-current", "page");
          segment.tabIndex = -1;
        }
        segment.title = part.path || resource.root || "根目录";
        li.append(segment);
        return li;
      }));
      up.hidden = !resource.browse || !path && !file;
    }
    function entryRow(entry) {
      const row = el2("li");
      const link = entry.kind === "link";
      const isDirectory = entry.kind === "directory";
      const node = link ? el2("div", "sm-pkg-row sm-pkg-link") : button2("sm-pkg-row", "", () => {
        if (isDirectory) openLocation(entry.path);
        else openLocation(path, entry);
      });
      if (!link) entryButtons.set(entry.path, node);
      const kind = link ? "符号链接" : isDirectory ? "目录" : fileType(entry.name);
      const meta = [kind, entry.kind === "file" ? sizeLabel(entry.size) : ""].filter(Boolean).join(" · ");
      node.append(controlIcon(link ? "link" : isDirectory ? "folder" : "file", 16), el2("span", "sm-pkg-entry-name", entry.name), el2("span", "sm-pkg-entry-meta", meta));
      if (!link) node.append(rightArrow());
      row.append(node);
      return row;
    }
    function mountMarkdown(content, label, previousTop) {
      const target = el2("div", "sm-document-scroll");
      preview.append(target);
      const view = { filePath: file.path, region: null, dispose: null };
      markdown = view;
      const loadingTop = scroller.scrollTop;
      view.dispose = renderMarkdown(target, content, {
        label,
        filePath: view.filePath,
        packageId: resource.id,
        onReady(region) {
          if (markdown !== view || view.region === region) return;
          view.region = region;
          region.scrollTop = documentPositions.get(view.filePath) || 0;
          if (previousTop && scroller.scrollTop === loadingTop) scroller.scrollTop = previousTop;
        },
        onOpenFile: resource.browse ? (relativePath) => {
          if (markdown !== view) return;
          const parts = relativePath.split("/");
          const name2 = parts.pop();
          openLocation(parts.join("/"), { name: name2, path: relativePath });
        } : void 0
      });
    }
    function renderPreview(previousTop) {
      unmountMarkdown();
      preview.replaceChildren();
      if (!file?.data) return;
      preview.hidden = false;
      const { kind, content, size, truncated } = file.data;
      const type = fileType(file.name);
      const labels = [type];
      if (kind === "binary") labels.push("二进制文件");
      labels.push(sizeLabel(size));
      if (truncated) labels.push("仅显示开头部分");
      preview.append(el2("p", "sm-pkg-file-meta", labels.filter(Boolean).join(" · ")));
      if (kind === "text" && content) {
        const label = `${file.name} 正文`;
        if (type === "Markdown" && renderMarkdown) {
          try {
            mountMarkdown(content, label, previousTop);
          } catch (error) {
            unmountMarkdown();
            file.data = null;
            file.error = error?.message || String(error || "预览失败，请重试。");
          }
          return;
        }
        const body = el2("pre", "sm-pkg-file-text", content);
        body.tabIndex = 0;
        body.setAttribute("aria-label", label);
        preview.append(body);
      } else if (kind === "text") preview.append(el2("p", "sm-pkg-note", "文件为空。"));
    }
    function renderReadState() {
      const state = file || directory();
      fileList.hidden = !!file || !resource.browse;
      preview.hidden = !file?.data;
      fileList.setAttribute("aria-busy", String(!file && pending));
      preview.setAttribute("aria-busy", String(!!file && pending));
      more.hidden = !!file || !state.loaded || state.next === null || !!state.error;
      more.setAttribute("aria-disabled", String(pending));
      retryBox.hidden = !state.error;
      retry.setAttribute("aria-disabled", String(pending));
      if (reason.textContent !== state.error) reason.textContent = state.error;
      fileNote.textContent = pending ? file ? "正在读取文件…" : "正在读取目录…" : !file && state.loaded && !state.entries.length ? "目录为空。" : "";
      fileNote.hidden = !fileNote.textContent;
    }
    function showLocation(focusPath) {
      if (rootPath.textContent !== (resource.root || "")) rootPath.textContent = resource.root || "";
      rootLocation.hidden = !resource.root;
      renderCrumbs();
      entryButtons.clear();
      fileList.replaceChildren(...file ? [] : directory().entries.map(entryRow));
      renderPreview(positions.get(screenKey()));
      renderReadState();
      const state = file || directory();
      if ((file || resource.browse) && !state.error && !(file ? file.data : state.loaded)) void readLocation(focusPath);
    }
    async function readLocation(focusPath) {
      if (pending || disposed || filesPanel.hidden) return;
      const state = file || directory();
      if (!file && state.next === null) return;
      const version = ++request;
      let firstAddedButton;
      pending = true;
      renderReadState();
      const previousTop = file && positions.get(screenKey());
      if (previousTop) scroller.scrollTop = previousTop;
      const loadingTop = scroller.scrollTop;
      let resumeReading = false;
      try {
        if (file) {
          const result = await api.file(file.path);
          if (version !== request) return;
          resumeReading = previousTop > 0 && scroller.scrollTop === loadingTop;
          state.error = "";
          state.data = result;
          renderPreview(resumeReading ? previousTop : void 0);
        } else {
          const result = await api.entries(path, state.next);
          if (version !== request) return;
          if (result.root && result.root !== resource.root) {
            resource.root = result.root;
            rootPath.textContent = result.root;
            rootLocation.hidden = false;
          }
          const existing = new Set(state.entries.map((entry) => entry.path));
          const added = [];
          for (const entry of result.entries) if (!existing.has(entry.path)) {
            existing.add(entry.path);
            state.entries.push(entry);
            added.push(entryRow(entry));
          }
          state.loaded = true;
          state.next = result.nextOffset;
          fileList.append(...added);
          firstAddedButton = added.find((row) => row.firstElementChild?.tagName === "BUTTON")?.firstElementChild;
          state.error = "";
        }
      } catch (error) {
        if (version !== request) return;
        state.error = error?.message || String(error || "读取失败，请重试。");
      } finally {
        if (version === request) {
          pending = false;
          const active = doc.activeElement;
          renderReadState();
          if (resumeReading && !markdown) scroller.scrollTop = previousTop;
          if (active === more || active === retry) {
            const target = state.error ? retry : firstAddedButton || (more.hidden ? currentCrumb() : more);
            target?.focus({ preventScroll: true });
          } else if (focusPath && active === currentCrumb()) {
            entryButtons.get(focusPath)?.focus({ preventScroll: true });
          }
        }
      }
    }
    function hide() {
      if (filesPanel.hidden) return;
      saveScroll();
      invalidate();
      filesPanel.hidden = true;
    }
    function show({ id, root, file: entry, browse = !!api.entries, reset = false, focus = false }) {
      if (disposed) return;
      const fresh = !resource || resource.id !== id || resource.browse !== browse || resource.suppliedRoot !== root || reset;
      const entering = filesPanel.hidden;
      if (fresh) {
        invalidate();
        resource = { id, root, suppliedRoot: root, browse };
        folders.clear();
        positions.clear();
        documentPositions.clear();
        path = "";
        file = null;
      }
      filesPanel.hidden = false;
      const opening = entry && entry !== file?.path;
      if (opening) {
        if (!fresh && !entering) {
          saveScroll();
          invalidate();
        }
        const parts = entry.split("/");
        file = { name: parts.pop(), path: entry, data: null, error: "" };
        path = parts.join("/");
      }
      if (fresh || entering || opening) {
        showLocation();
        restoreScroll();
      }
      if (focus) currentCrumb()?.focus({ preventScroll: true });
    }
    function dispose() {
      hide();
      disposed = true;
      folders.clear();
      positions.clear();
      documentPositions.clear();
      entryButtons.clear();
      filesPanel.remove();
    }
    return { show, hide, dispose };
  }

  // invocation-hint.mjs
  var hintCount = 0;
  function appendInvocationHint(container, anchor, { open, control } = {}) {
    const hint = container.ownerDocument.createElement("span");
    hint.id = `sm-invocation-hint-${++hintCount}`;
    hint.className = "sm-ui-invocation-hint";
    hint.setAttribute("role", "tooltip");
    hint.hidden = true;
    if (hint.showPopover) hint.popover = "manual";
    for (const trigger of [anchor, open, control]) {
      if (!trigger) continue;
      trigger.dataset.smInvocation = trigger === open ? "focus" : "hover";
      trigger.setAttribute("aria-describedby", hint.id);
    }
    container.append(hint);
    return hint;
  }
  function attachInvocationHints(root, signal) {
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    const resize = win.ResizeObserver && new win.ResizeObserver(position);
    let hovered, focused, dismissed, active, timer;
    function hide() {
      win.clearTimeout(timer);
      if (!active) return;
      resize?.disconnect();
      if (active.hint.popover && active.hint.matches(":popover-open")) active.hint.hidePopover();
      active.hint.hidden = true;
      active = null;
    }
    function dismiss() {
      dismissed = hovered || focused;
      hide();
    }
    function position() {
      if (!active) return;
      const { anchor, hint } = active;
      const bounds = root.getBoundingClientRect();
      const rect = anchor.getBoundingClientRect();
      const left = Math.max(bounds.left, 0) + 8;
      const right = Math.min(bounds.right, win.innerWidth) - 8;
      const top = Math.max(bounds.top, 0) + 8;
      const bottom = Math.min(bounds.bottom, win.innerHeight) - 8;
      if (!rect.width || rect.bottom <= top || rect.top >= bottom || rect.right <= left || rect.left >= right) {
        dismiss();
        return;
      }
      const gap = 6;
      const above = rect.top - top - gap;
      const below = bottom - rect.bottom - gap;
      hint.style.maxWidth = `${Math.min(360, right - left)}px`;
      hint.style.maxHeight = `${Math.max(0, above, below)}px`;
      const x = Math.max(left, Math.min((rect.left + rect.right - hint.offsetWidth) / 2, right - hint.offsetWidth));
      const y = above >= hint.offsetHeight || above >= below ? rect.top - gap - hint.offsetHeight : rect.bottom + gap;
      const origin = hint.popover ? null : hint.offsetParent?.getBoundingClientRect();
      hint.style.left = `${x - (origin?.left ?? 0)}px`;
      hint.style.top = `${y - (origin?.top ?? 0)}px`;
    }
    function update() {
      win.clearTimeout(timer);
      const trigger = hovered || focused;
      if (trigger !== dismissed) dismissed = null;
      if (!trigger) {
        if (active) timer = win.setTimeout(hide, 140);
        return;
      }
      if (trigger === dismissed) return;
      const hint = doc.getElementById(trigger.getAttribute("aria-describedby"));
      if (!hint) {
        hide();
        return;
      }
      const anchor = trigger.dataset.smInvocation === "focus" ? hint.parentElement.querySelector('[data-sm-invocation="hover"]') : trigger;
      if (active?.hint === hint && (!hint.popover || hint.matches(":popover-open"))) {
        active = { trigger, hint, anchor };
        position();
        return;
      }
      hide();
      function show() {
        if (!anchor?.getClientRects().length) return;
        active = { trigger, hint, anchor };
        hint.hidden = false;
        hint.showPopover?.();
        resize?.observe(root);
        resize?.observe(hint);
        resize?.observe(anchor);
        position();
      }
      if (trigger === focused) show();
      else timer = win.setTimeout(show, 350);
    }
    function trackPointer(event) {
      if (event.pointerType === "touch") return;
      const point = event.type === "pointerout" ? event.relatedTarget : event.target;
      const next = point?.closest && root.contains(point) ? active?.hint.contains(point) ? active.trigger : point.closest('[data-sm-invocation="hover"]') : null;
      if (hovered !== next) {
        hovered = next;
        update();
      }
    }
    root.addEventListener("pointerover", trackPointer, { signal });
    root.addEventListener("pointerout", trackPointer, { signal });
    root.addEventListener("focusin", (event) => {
      focused = event.target.matches("[data-sm-invocation]:focus-visible") ? event.target : null;
      if (focused) hovered = null;
      update();
    }, { signal });
    root.addEventListener("focusout", (event) => {
      if (event.target === focused) {
        focused = null;
        update();
      }
    }, { signal });
    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !(hovered || focused)) return;
      if (active) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    }, { capture: true, signal });
    root.addEventListener("scroll", position, { capture: true, passive: true, signal });
    win.addEventListener("resize", position, { signal });
    win.addEventListener("blur", dismiss, { signal });
    signal.addEventListener("abort", hide, { once: true });
    return dismiss;
  }

  // package-view.mjs
  var instance = 0;
  function normalize(value) {
    return String(value || "").normalize("NFKC").trim().toLocaleLowerCase();
  }
  function matchesMember(member, word) {
    return normalize(member.name).includes(word) || normalize(member.description).includes(word);
  }
  function createPackageView(container, api, { back, openSkill, setEnabled, removePackage, renderMarkdown, menuTrigger, openMenu }) {
    const doc = container.ownerDocument;
    const scroller = container.closest(".sm-ui-scroll") || container;
    const prefix = `sm-package-${++instance}`;
    function el2(tag, className, text3) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text3 != null) node.textContent = text3;
      return node;
    }
    function button2(className, text3, action) {
      const node = el2("button", className, text3);
      node.type = "button";
      if (action) node.addEventListener("click", action);
      return node;
    }
    function iconButton(label, icon2, action) {
      const node = button2("sm-ui-icon-button", "", action);
      node.setAttribute("aria-label", label);
      node.title = label;
      node.append(controlIcon(icon2, 14));
      return node;
    }
    const root = el2("article", "sm-package");
    root.hidden = true;
    const top = el2("header", "sm-pkg-top");
    top.setAttribute("data-window-drag", "");
    const backText = el2("span", "", "返回技能列表");
    const goBack = button2("sm-ui-back", "", back);
    goBack.append(controlIcon("arrow-left", 13), backText);
    const remove = button2("sm-ui-button sm-ui-destructive sm-pkg-remove", "删除技能包…", () => removePackage?.(pkg));
    remove.setAttribute("aria-haspopup", "dialog");
    top.append(goBack, remove);
    const tile = el2("span", "sm-ui-detail-tile sm-pkg-tile");
    tile.append(controlIcon("layers", 32));
    const title = el2("h1", "sm-ui-heading");
    title.id = `${prefix}-heading`;
    title.tabIndex = -1;
    root.setAttribute("aria-labelledby", title.id);
    const identity = el2("code", "sm-pkg-identity");
    const description = el2("p", "sm-pkg-description");
    const modes = el2("p", "sm-pkg-description");
    const removalReason = el2("p", "sm-pkg-description");
    const gate = el2("section", "sm-ui-detail-status sm-pkg-gate");
    const gateCopy = el2("div", "sm-ui-status-copy");
    const gateHeading = el2("h2", "", "启用技能包");
    gateHeading.id = `${prefix}-gate`;
    const gateHint = el2("p", "sm-ui-subtitle", "启用后按各技能原有设置调用。");
    gateHint.id = `${prefix}-gate-hint`;
    const gateError = el2("p", "sm-pkg-gate-error");
    gateError.setAttribute("role", "alert");
    const gateState = el2("span", "sm-ui-state-label");
    gateState.setAttribute("aria-hidden", "true");
    const gateSwitch = button2("sm-ui-detail-switch", "", toggleGate);
    gateSwitch.setAttribute("role", "switch");
    gateSwitch.setAttribute("aria-labelledby", gateHeading.id);
    gateSwitch.setAttribute("aria-describedby", gateHint.id);
    gateSwitch.append(el2("span"));
    gateCopy.append(gateHeading, gateHint, gateError);
    gate.append(gateCopy, gateState, gateSwitch);
    const tabsRow = el2("div", "sm-ui-tab-row sm-pkg-tabs");
    const tabs = el2("div", "sm-ui-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "技能包内容");
    tabsRow.append(tabs);
    function tabButton(key, text3) {
      const node = button2("sm-ui-tab", text3, () => chooseTab(key));
      node.id = `${prefix}-${key}`;
      node.setAttribute("role", "tab");
      node.setAttribute("aria-controls", `${node.id}-panel`);
      tabs.append(node);
      return node;
    }
    function tabPanel(tab) {
      const node = el2("section", "sm-pkg-panel");
      node.id = tab.getAttribute("aria-controls");
      node.setAttribute("role", "tabpanel");
      node.setAttribute("aria-labelledby", tab.id);
      return node;
    }
    const memberTab = tabButton("members", "包内技能");
    const total = el2("span", "sm-pkg-total");
    memberTab.append(total);
    const filesTab = tabButton("files", "文件");
    const memberPanel = tabPanel(memberTab);
    const filesPanel = tabPanel(filesTab);
    const filters = el2("div", "sm-pkg-filters");
    const searchBox = el2("div", "sm-ui-search");
    const search = el2("input", "sm-ui-search-input");
    search.type = "search";
    search.autocomplete = "off";
    search.placeholder = "搜索包内技能";
    search.setAttribute("aria-label", "搜索包内技能名称或描述");
    const clear = iconButton("清除包内搜索", "x", clearSearch);
    searchBox.append(controlIcon("search", 16), search, clear);
    const filter = button2("sm-ui-button sm-pkg-filter", "");
    const filterLabel = el2("span");
    filter.append(filterLabel, controlIcon("chevron-down", 13));
    filter.dataset.smFocus = "package-filter";
    menuTrigger(filter, "包内技能调用状态", showFilterMenu);
    filters.append(searchBox, filter);
    const memberNote = el2("p", "sm-pkg-note");
    memberNote.setAttribute("role", "status");
    const memberList = el2("ul", "sm-pkg-list");
    memberList.id = `${prefix}-member-list`;
    memberList.setAttribute("aria-label", "包内技能");
    search.setAttribute("aria-controls", memberList.id);
    memberPanel.append(filters, memberNote, memberList);
    root.append(top, tile, title, identity, description, modes, removalReason, gate, tabsRow, memberPanel, filesPanel);
    container.append(root);
    let pkg = null;
    let members = [];
    let mode = null;
    let activeTab = "members";
    let selectedFilter = "all";
    let memberScroll = 0;
    let resetFiles = false;
    let disposed = false;
    let lastMember = null;
    const pendingGates = /* @__PURE__ */ new Set();
    const memberRows = /* @__PURE__ */ new Map();
    const files = createFileView(filesPanel, {
      entries: (path, offset) => api.packageEntries(pkg.id, path, offset),
      file: (path) => api.packageFile(pkg.id, path)
    }, { renderMarkdown });
    function renderGate() {
      gate.hidden = !pkg.canToggle || typeof setEnabled !== "function";
      if (gate.hidden) return;
      const busy = pendingGates.has(pkg.id);
      gateState.textContent = pkg.enabled ? "已启用" : "已停用";
      gateSwitch.dataset.smFocus = `package-gate-${pkg.id}`;
      gateSwitch.setAttribute("aria-checked", String(!!pkg.enabled));
      gateSwitch.setAttribute("aria-disabled", String(busy));
      gateSwitch.setAttribute("aria-busy", String(busy));
    }
    async function toggleGate() {
      if (disposed || root.hidden || gate.hidden || pendingGates.has(pkg.id)) return;
      const id = pkg.id;
      pendingGates.add(id);
      gateError.textContent = "";
      renderGate();
      try {
        await setEnabled(id, !pkg.enabled);
      } catch (error) {
        if (!disposed && !root.hidden && pkg.id === id && !gate.hidden) {
          gateError.textContent = error?.message || String(error || "修改失败，请重试。");
        }
      } finally {
        pendingGates.delete(id);
        if (!disposed && !root.hidden && pkg.id === id) renderGate();
      }
    }
    function clearSearch() {
      search.value = "";
      renderMembers();
      search.focus();
    }
    function showFilterMenu(first) {
      const word = normalize(search.value);
      const matching = members.filter((member) => matchesMember(member, word));
      const entries = [];
      let previousGroup;
      for (const { value, label, group } of SKILL_STATE_FILTERS) {
        const count = matching.filter((member) => matchesSkillState(member, value)).length;
        if (!count && value !== "all") continue;
        entries.push({ action: value, label: `${label}（${count}）`, checked: value === selectedFilter, separatorBefore: group !== previousGroup });
        previousGroup = group;
      }
      openMenu(filter, "filter", entries, (value) => {
        selectedFilter = value;
        renderMembers();
      }, first);
    }
    search.addEventListener("input", renderMembers);
    search.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && search.value && !event.isComposing) {
        event.preventDefault();
        clearSearch();
      }
    });
    function createMemberRow(id) {
      const row = el2("li");
      const open = button2("sm-pkg-row sm-pkg-member", "", () => {
        lastMember = id;
        memberScroll = scroller.scrollTop;
        openSkill(id);
      });
      open.dataset.smPackageMember = id;
      const glyph2 = el2("span", "sm-pkg-member-icon");
      const copy = el2("span", "sm-pkg-copy");
      const name2 = el2("span", "sm-pkg-name");
      const desc = el2("span", "sm-pkg-desc");
      const state = el2("span", "sm-pkg-state");
      copy.append(name2, desc);
      open.append(glyph2, copy, state, rightArrow());
      row.append(open);
      const hint = appendInvocationHint(row, state, { open });
      return { row, open, glyph: glyph2, name: name2, desc, state, hint };
    }
    function rightArrow() {
      const arrow = controlIcon("arrow-left", 12);
      arrow.classList.add("sm-pkg-arrow");
      return arrow;
    }
    function renderMembers() {
      const word = normalize(search.value);
      const visible = members.filter((member) => matchesSkillState(member, selectedFilter) && matchesMember(member, word));
      const mixedSources = members.some(isProjectEntry) && members.some((member) => !isProjectEntry(member));
      filterLabel.textContent = SKILL_STATE_FILTERS.find(({ value }) => value === selectedFilter).label;
      filter.setAttribute("aria-label", `包内技能调用状态 · ${filterLabel.textContent}`);
      clear.hidden = !search.value;
      const active = doc.activeElement;
      const seen = /* @__PURE__ */ new Set();
      let next = memberList.firstElementChild;
      for (const member of visible) {
        let parts = memberRows.get(member.id);
        if (!parts) {
          parts = createMemberRow(member.id);
          memberRows.set(member.id, parts);
        }
        seen.add(member.id);
        if (parts.name.textContent !== member.name) {
          const look = skillAppearance(member.name);
          parts.glyph.style.color = look.color;
          parts.glyph.replaceChildren(controlIcon(look.icon, 23));
          parts.name.textContent = member.name;
        }
        const desc = member.description || "";
        if (parts.desc.textContent !== desc) parts.desc.textContent = desc;
        parts.desc.hidden = !desc;
        const state = skillState(member, mode);
        const labels = mixedSources && isProjectEntry(member) ? ["项目技能", ...state.labels].join(" · ") : state.labels.join(" · ");
        if (parts.state.textContent !== labels) parts.state.textContent = labels;
        if (parts.hint.textContent !== state.detail) parts.hint.textContent = state.detail;
        parts.row.dataset.state = state.key;
        if (parts.row !== next) memberList.insertBefore(parts.row, next);
        next = parts.row.nextElementSibling;
      }
      for (const [id, parts] of memberRows) {
        if (!seen.has(id)) {
          parts.row.remove();
          memberRows.delete(id);
        }
      }
      if (active?.isConnected && memberList.contains(active) && doc.activeElement !== active) active.focus({ preventScroll: true });
      const message = visible.length ? word || selectedFilter !== "all" ? `找到 ${visible.length} 个技能` : "" : members.length ? "没有符合条件的包内技能。" : "此包中没有可见技能。";
      if (memberNote.textContent !== message) memberNote.textContent = message;
      memberNote.hidden = !message;
    }
    function paintTabs() {
      for (const [key, tab, panel] of [["members", memberTab, memberPanel], ["files", filesTab, filesPanel]]) {
        const selected = activeTab === key;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        panel.hidden = !selected;
      }
    }
    function chooseTab(key) {
      if (key === activeTab) return;
      if (activeTab === "members") memberScroll = scroller.scrollTop;
      else files.hide();
      activeTab = key;
      paintTabs();
      if (key === "files") showFiles();
      else scroller.scrollTop = memberScroll;
    }
    function showFiles() {
      files.show({ id: pkg.id, root: pkg.root, reset: resetFiles });
      resetFiles = false;
    }
    tabs.addEventListener("keydown", (event) => {
      let key;
      if (event.key === "Home") key = "members";
      else if (event.key === "End") key = "files";
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") key = activeTab === "members" ? "files" : "members";
      else return;
      event.preventDefault();
      event.stopPropagation();
      chooseTab(key);
      const selected = key === "members" ? memberTab : filesTab;
      selected.focus({ preventScroll: true });
    });
    function hide() {
      if (root.hidden) return;
      if (activeTab === "members") memberScroll = scroller.scrollTop;
      files.hide();
      root.hidden = true;
    }
    function show(nextPackage, nextMembers, initialQuery = "", options = {}) {
      if (disposed) return;
      const fresh = nextPackage.id !== pkg?.id || options.reset === true;
      const entering = fresh || root.hidden || root.parentNode !== container;
      if (fresh) files.hide();
      pkg = nextPackage;
      members = sortInventory([...nextMembers ?? []], options.sort);
      mode = options.mode;
      if (fresh) {
        gateError.textContent = "";
        activeTab = "members";
        lastMember = null;
        memberScroll = 0;
        resetFiles = true;
        const word = normalize(initialQuery);
        const packageMatch = [pkg.name, pkg.label].some((name2) => normalize(name2).includes(word));
        search.value = word && !packageMatch && members.some((member) => matchesMember(member, word)) ? initialQuery : "";
        selectedFilter = SKILL_STATE_FILTERS.some(({ value }) => value === options.filter) ? options.filter : "all";
      }
      if (root.parentNode !== container) container.replaceChildren(root);
      root.hidden = false;
      if (options.backLabel || fresh) backText.textContent = options.backLabel || "返回技能列表";
      const label = pkg.label || pkg.name || "技能包";
      if (title.textContent !== label) title.textContent = label;
      identity.textContent = pkg.name !== label ? pkg.name || "" : "";
      identity.hidden = !identity.textContent;
      description.textContent = pkg.description || "";
      description.hidden = !description.textContent;
      modes.textContent = packageModes(pkg, mode);
      modes.hidden = !modes.textContent;
      remove.dataset.smFocus = `remove-package-${pkg.id}`;
      remove.hidden = !pkg.canRemove || !api.prepareRemoval || !removePackage;
      removalReason.hidden = pkg.canRemove !== false;
      removalReason.textContent = [pkg.removeReason, options.removalOrigin].filter(Boolean).join(" ");
      total.textContent = String(members.length);
      memberTab.setAttribute("aria-label", `包内技能（${members.length}）`);
      renderGate();
      renderMembers();
      if (entering) {
        paintTabs();
        if (activeTab === "members") scroller.scrollTop = memberScroll;
        if (options.focus !== false) (activeTab === "members" && memberRows.get(lastMember)?.open || title).focus({ preventScroll: true });
      }
      if (activeTab === "files") showFiles();
    }
    function dispose() {
      hide();
      disposed = true;
      files.dispose();
      memberRows.clear();
      root.remove();
    }
    return { show, hide, dispose };
  }

  // header-scroll.mjs
  var partSelectors = ['[data-part="heading"]', '[data-part="actions"]', ".sm-ui-tabs"];
  function snapshot(header, elements) {
    const frame = header.getBoundingClientRect();
    return {
      height: frame.height,
      parts: elements.map((element) => {
        const box = element.getBoundingClientRect();
        return { x: box.left - frame.left, y: box.top - frame.top, width: box.width, height: box.height };
      })
    };
  }
  function attachHeaderScroll(scroller, header, signal) {
    if (signal.aborted) return;
    const doc = header.ownerDocument;
    const win = doc.defaultView;
    const list = header.parentElement;
    const elements = partSelectors.map((selector) => header.querySelector(selector));
    if (!list || elements.some((element) => !element)) return;
    const bar = doc.createElement("div");
    bar.className = "sm-ui-header-bar";
    const spacer = doc.createElement("div");
    spacer.setAttribute("aria-hidden", "true");
    header.before(bar, spacer);
    bar.append(header);
    let resting, compact, travel;
    let pending = 0;
    let lastOffset = -1;
    function paint() {
      if (!resting || list.hidden) return;
      const offset = Math.min(travel, Math.max(0, scroller.scrollTop));
      if (offset === lastOffset) return;
      lastOffset = offset;
      bar.toggleAttribute("data-compact", offset >= travel);
      bar.style.setProperty("--sm-header-paint", `${Math.max(compact.height, resting.height - offset)}px`);
      elements.forEach((element, index) => {
        const from = resting.parts[index];
        const to = compact.parts[index];
        const progress = Math.min(1, offset / Math.max(1, Math.abs(to.y - from.y)));
        const x = from.x + (to.x - from.x) * progress;
        const y = from.y + (to.y - from.y) * progress;
        const width = from.width + (to.width - from.width) * progress;
        element.style.setProperty("--sm-header-position", `${x}px ${y}px`);
        element.style.setProperty("--sm-header-width", `${width}px`);
      });
    }
    function measure() {
      pending = 0;
      if (signal.aborted || list.hidden || !scroller.clientWidth) return;
      bar.style.setProperty("--sm-header-viewport", `${scroller.offsetWidth}px`);
      bar.style.setProperty("--sm-header-available", `${scroller.clientWidth}px`);
      const probe = header.cloneNode(true);
      probe.removeAttribute("data-sm-header-live");
      probe.removeAttribute("data-window-drag");
      probe.setAttribute("data-sm-header-probe", "");
      probe.setAttribute("aria-hidden", "true");
      probe.inert = true;
      for (const node of probe.querySelectorAll("[id]")) node.removeAttribute("id");
      probe.style.inlineSize = `${header.getBoundingClientRect().width}px`;
      bar.append(probe);
      try {
        const copies = partSelectors.map((selector) => probe.querySelector(selector));
        resting = snapshot(probe, copies);
        probe.setAttribute("data-compact", "");
        compact = snapshot(probe, copies);
      } finally {
        probe.remove();
      }
      const heading = resting.parts[0];
      compact.parts[0] = { ...heading, y: -heading.height };
      travel = Math.max(
        1,
        resting.height - compact.height,
        ...resting.parts.map((from, index) => Math.abs(compact.parts[index].y - from.y))
      );
      spacer.style.height = `${resting.height}px`;
      scroller.style.setProperty("--sm-header-scroll-padding", `${compact.height + 8}px`);
      header.setAttribute("data-sm-header-live", "");
      lastOffset = -1;
      paint();
    }
    function scheduleMeasure() {
      if (!pending && !signal.aborted) pending = win.requestAnimationFrame(measure);
    }
    const resize = new win.ResizeObserver(scheduleMeasure);
    resize.observe(scroller);
    const changes = new win.MutationObserver(scheduleMeasure);
    changes.observe(header, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "aria-busy"] });
    changes.observe(list, { attributes: true, attributeFilter: ["hidden"] });
    changes.observe(list.parentElement, { attributes: true, attributeFilter: ["data-view"] });
    for (let ancestor = scroller.parentElement; ancestor; ancestor = ancestor.parentElement) {
      changes.observe(ancestor, { attributes: true, attributeFilter: ["style", "class", "data-platform", "data-sidebar-collapsed"] });
    }
    scroller.addEventListener("scroll", paint, { passive: true, signal });
    win.addEventListener("resize", scheduleMeasure, { signal });
    doc.fonts?.addEventListener("loadingdone", scheduleMeasure, { signal });
    signal.addEventListener("abort", () => {
      resize.disconnect();
      changes.disconnect();
      win.cancelAnimationFrame(pending);
      scroller.style.removeProperty("--sm-header-scroll-padding");
      header.removeAttribute("data-sm-header-live");
      for (const element of elements) {
        element.style.removeProperty("--sm-header-position");
        element.style.removeProperty("--sm-header-width");
      }
      bar.replaceWith(header);
      spacer.remove();
    }, { once: true });
    measure();
  }

  // ui.mjs
  var text2 = designText;
  var sortOptions = designMenus.sort.map((entry) => entry.action === "updated" ? { ...entry, label: "默认排序" } : entry);
  var sourceNames = new Map(Object.entries({
    "project-dsh": "项目 DSH 目录",
    "project-agents": "项目共享目录",
    "user-dsh": "DSH 个人目录",
    "user-agents": "个人共享目录",
    custom: "自定义目录",
    personal: "DSH 个人目录",
    project: "项目目录",
    shared: "共享目录",
    bundled: "随包提供",
    preset: "Agent 预设",
    runtime: "运行时提供"
  }));
  var categoryNames = /* @__PURE__ */ new Map([
    ["builtin", "内置技能"],
    ["experimental", "实验性技能"],
    ["user", "用户技能"],
    ["provided", "插件与预设技能"]
  ]);
  var emptyModes = [];
  var mountCount = 0;
  function sourceName(source) {
    return sourceNames.get(source) || source || "未标注来源";
  }
  function canToggle(item) {
    return item.canToggle ?? item.managed !== false;
  }
  function categoryOf(item) {
    if (categoryNames.has(item.category)) return item.category;
    if (["project-dsh", "project-agents", "user-dsh", "user-agents"].includes(item.source)) return "user";
    if (item.source === "custom" && item.directoryId) return "user";
    return "provided";
  }
  function errorText(error) {
    if (typeof error === "string") return error;
    return error?.message || "请求未完成，请重试。";
  }
  function hasSnapshot(value) {
    return Array.isArray(value?.items) && Array.isArray(value.directories);
  }
  function containingPath(item) {
    return item.directoryPath || item.path?.replace(/[/\\][^/\\]+$/, "") || "";
  }
  function mountManager(container, api, renderMarkdown, management) {
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const prefix = `dsh-skill-manager-${++mountCount}`;
    const scope = new AbortController();
    const rows = /* @__PURE__ */ new Map();
    const packageRows = /* @__PURE__ */ new Map();
    const pendingToggles = /* @__PURE__ */ new Set();
    const notices = /* @__PURE__ */ new Map();
    let snapshot2 = { items: [], directories: [] };
    let itemsById = /* @__PURE__ */ new Map();
    let packagesById = /* @__PURE__ */ new Map();
    let directoriesById = /* @__PURE__ */ new Map();
    let projectSkills = [];
    const duplicateNames = /* @__PURE__ */ new Set();
    let hasLoaded = false;
    let scanning = false;
    let reading = false;
    let readError = "";
    let route = "list";
    let query = management?.preferences.query ?? "";
    let filter = INVOCATION_FILTERS.find((option) => option.value === management?.preferences.filter)?.value ?? "all";
    let sort = management?.preferences.sort ?? "updated";
    let activeMenu = null;
    let directoryDialog = null;
    let removalDialog = null;
    let flow = null;
    let openingCreator = false;
    let detailId = null;
    let detail = null;
    let detailError = "";
    let detailVersion = 0;
    let detailTab = "overview";
    let fileSelection = null;
    let resourceReset = false;
    let overviewScroll = 0;
    let instructionScroll = 0;
    let openChoices = null;
    let pendingOpen = null;
    let skillDocument = null;
    let listScroll = 0;
    let openPackageId = null;
    let packageQuery = "";
    let packageFilter = "all";
    let packageReset = false;
    let packageFocus = false;
    let moreScroll = 0;
    let moreFocus = null;
    let inMore = false;
    let returnKey = "";
    let disposed = false;
    let queue = Promise.resolve();
    let workspaceSkillsVersion = 0;
    function el2(tag, className, content) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (content != null) node.textContent = content;
      return node;
    }
    function button2(label, className, action, glyph2, glyphSize = 16) {
      const node = el2("button", className);
      node.type = "button";
      if (glyph2) node.append(controlIcon(glyph2, glyphSize));
      if (label) node.append(el2("span", "", label));
      if (action) node.addEventListener("click", action);
      return node;
    }
    function labelButton(node, label) {
      node.setAttribute("aria-label", label);
      node.title = label;
      return node;
    }
    function remember(node, key) {
      node.dataset.smFocus = key;
      return node;
    }
    function focusKey(key, fallback) {
      const target = Array.from(page.querySelectorAll("[data-sm-focus]")).find((node) => node.dataset.smFocus === key && !node.disabled && node.getClientRects().length);
      const next = target || fallback;
      next?.focus({ preventScroll: true });
    }
    function navigationFocus() {
      if (route === "list") return tabButtons.get(filter);
      if (route === "builtin") return moreBack;
      return route === "package" ? packagePane.querySelector("button") : subPane.querySelector('[data-sm-focus="back"]');
    }
    const root = el2("div", "sm-design sm-manager");
    const scroller = el2("div", "sm-ui-scroll");
    const page = el2("div", "sm-ui-page");
    const listPane = el2("section", "sm-ui-library");
    const subPane = el2("section", "sm-ui-subpage");
    const detailSummary = el2("div");
    const detailTabs = el2("div", "sm-ui-tab-row sm-pkg-tabs sm-ui-detail-tabs");
    const overviewPane = el2("section");
    const overviewFacts = el2("div");
    const detailFilesPane = el2("section");
    overviewPane.append(overviewFacts);
    subPane.append(detailSummary, detailTabs, overviewPane, detailFilesPane);
    const packagePane = el2("section", "sm-ui-subpage sm-ui-package-page");
    const toastStack = el2("div", "sm-ui-toasts");
    subPane.hidden = true;
    packagePane.hidden = true;
    page.append(listPane, subPane, packagePane);
    scroller.append(page);
    root.append(scroller, toastStack);
    container.append(root);
    const dismissInvocationHint = attachInvocationHints(root, scope.signal);
    const packageView = createPackageView(packagePane, api, {
      renderMarkdown,
      menuTrigger,
      openMenu,
      back: () => navigate(inMore ? "builtin" : "list"),
      openSkill: (id) => showDetail(id),
      removePackage: (pkg) => startRemoval("package", pkg.id, `remove-package-${pkg.id}`),
      setEnabled: (id, enabled) => ordered(async () => {
        const pkg = packagesById.get(id)?.pkg;
        if (!pkg?.canToggle) throw new Error("此技能包的启用状态由其来源管理。");
        if (pkg.enabled === enabled) return;
        await reconcile(await api.setPackageEnabled(id, enabled));
        if (!disposed) notify(`已${enabled ? "启用" : "停用"}技能包 ${pkg.label || pkg.name}`, { key: `package-${id}` });
      })
    });
    const detailFiles = createFileView(detailFilesPane, {
      entries: (path, offset) => api.skillEntries(detailId, path, offset),
      file: (path) => api.skillFile(detailId, path)
    }, { renderMarkdown });
    function dismissNotice(key) {
      const notice = notices.get(key);
      if (!notice) return;
      const hadFocus = notice.node.contains(doc.activeElement);
      win.clearTimeout(notice.timer);
      notice.node.remove();
      notices.delete(key);
      if (hadFocus && !disposed) {
        let destination = notice.returnFocus;
        if (notice.itemId) destination = route === "detail" && detailId === notice.itemId ? "detail-switch" : `switch-${notice.itemId}`;
        focusKey(destination, navigationFocus());
      }
    }
    function notify(message, { key = /* @__PURE__ */ Symbol(), error = false, undo, itemId, focusUndo = false } = {}) {
      if (disposed || !message) return;
      dismissNotice(key);
      if (notices.size >= 3) dismissNotice(notices.keys().next().value);
      const node = el2("div", `sm-ui-toast${error ? " sm-ui-toast-error" : ""}`);
      node.setAttribute("role", error ? "alert" : "status");
      const glyph2 = el2("span", "sm-ui-notice-glyph");
      glyph2.append(controlIcon(error ? "circle-alert" : "circle-check", 17));
      node.append(glyph2, el2("span", "sm-ui-notice-text", message));
      let undoButton;
      if (undo) {
        undoButton = button2(text2("skv-358", "撤销"), "sm-ui-text-action", () => {
          dismissNotice(key);
          undo();
        });
        if (focusUndo) undoButton.dataset.action = "undo-removal";
        node.append(undoButton);
      } else if (error) {
        node.append(labelButton(button2("", "sm-ui-toast-close", () => dismissNotice(key), "x"), "关闭提示"));
      }
      const notice = { node, timer: 0, itemId, returnFocus: doc.activeElement?.dataset.smFocus };
      const pause = () => win.clearTimeout(notice.timer);
      const resume = () => {
        pause();
        if (!node.matches(":hover, :focus-within")) {
          notice.timer = win.setTimeout(() => dismissNotice(key), undo || error ? 9e3 : 5e3);
        }
      };
      node.addEventListener("pointerenter", pause);
      node.addEventListener("pointerleave", resume);
      node.addEventListener("focusin", pause);
      node.addEventListener("focusout", () => queueMicrotask(() => {
        if (node.isConnected) resume();
      }));
      notices.set(key, notice);
      toastStack.append(node);
      if (focusUndo) undoButton?.focus({ preventScroll: true });
      resume();
    }
    function closeMenu(restoreFocus = false) {
      if (pendingOpen) {
        pendingOpen.abort();
        pendingOpen = null;
        openWith.removeAttribute("aria-busy");
        openWith.title = openWith.getAttribute("aria-label");
      }
      if (!activeMenu) return;
      const { node, anchor, events, observer } = activeMenu;
      activeMenu = null;
      events.abort();
      observer?.disconnect();
      node.remove();
      anchor.setAttribute("aria-expanded", "false");
      anchor.removeAttribute("aria-controls");
      if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
    }
    function positionMenu() {
      if (!activeMenu) return;
      const { node, anchor } = activeMenu;
      const bounds = root.getBoundingClientRect();
      const rect = anchor.getBoundingClientRect();
      if (!anchor.isConnected || !rect.width || rect.bottom <= bounds.top || rect.top >= bounds.bottom) {
        const keyboardInside = node.contains(doc.activeElement);
        closeMenu();
        if (keyboardInside) focusKey(anchor.dataset.smFocus, tabButtons.get(filter));
        return;
      }
      const margin = 12;
      const gap = 4;
      const below = bounds.bottom - rect.bottom - gap - margin;
      const above = rect.top - bounds.top - gap - margin;
      const scopeMenu = node.classList.contains("sm-ui-menu-scope");
      const availableHeight = scopeMenu ? Math.max(above, below) : bounds.height - margin * 2;
      node.style.maxHeight = `${Math.max(0, availableHeight)}px`;
      const height = node.offsetHeight;
      let top = rect.bottom - bounds.top + gap;
      if (below < height) top = above >= height ? rect.top - bounds.top - gap - height : margin;
      const preferredLeft = (scopeMenu ? rect.left : rect.right - node.offsetWidth) - bounds.left;
      const left = Math.max(margin, Math.min(preferredLeft, bounds.width - node.offsetWidth - margin));
      node.style.left = `${left}px`;
      node.style.top = `${top}px`;
    }
    function openMenu(anchor, kind, entries, select, first = "first") {
      dismissInvocationHint();
      if (activeMenu?.anchor === anchor) {
        closeMenu(true);
        return;
      }
      closeMenu();
      const node = el2("div", `sm-ui-menu sm-ui-menu-${kind}`);
      const events = new AbortController();
      const enabled = [];
      const projectMarks = /* @__PURE__ */ new Map();
      node.id = `${prefix}-menu`;
      node.dataset.menuMaterial = "translucent";
      node.setAttribute("role", "menu");
      node.setAttribute("aria-label", anchor.getAttribute("aria-label") || anchor.textContent);
      function menuItem(entry) {
        if (entry.separatorBefore) {
          const separator = el2("div", "sm-ui-menu-divider");
          separator.setAttribute("role", "separator");
          node.append(separator);
        }
        const choice = button2("", "sm-ui-menu-item", () => {
          closeMenu(true);
          select(entry.action);
        });
        choice.dataset.action = entry.action;
        choice.tabIndex = -1;
        if (kind === "scope") choice.title = entry.label;
        const checked = kind === "sort" ? sort === entry.action : entry.checked;
        choice.setAttribute("role", typeof checked === "boolean" ? "menuitemradio" : "menuitem");
        if (entry.icon && kind !== "sort") choice.append(controlIcon(entry.icon, 14));
        const lines = el2("span", "sm-ui-menu-copy");
        lines.append(el2("span", "sm-ui-menu-label", entry.label));
        if (entry.description) lines.append(el2("span", "sm-ui-menu-description", entry.description));
        choice.append(lines);
        if (typeof entry.projectSkills === "boolean") {
          const mark = el2("span", "sm-ui-menu-project-mark", "项目技能");
          mark.hidden = !entry.projectSkills;
          projectMarks.set(entry.action, mark);
          choice.append(mark);
        }
        if (typeof checked === "boolean") {
          choice.setAttribute("aria-checked", String(checked));
          if (checked) choice.append(controlIcon("check", 14));
        }
        if (entry.disabled) {
          choice.disabled = true;
          choice.title = entry.reason || "当前不可用";
        } else enabled.push(choice);
        node.append(choice);
      }
      entries.forEach(menuItem);
      root.append(node);
      anchor.setAttribute("aria-expanded", "true");
      anchor.setAttribute("aria-controls", node.id);
      const observer = win.ResizeObserver ? new win.ResizeObserver(positionMenu) : null;
      activeMenu = { node, anchor, events, observer };
      observer?.observe(root);
      observer?.observe(anchor);
      positionMenu();
      if (!activeMenu) return;
      const selected = node.querySelector('[aria-checked="true"]:enabled');
      const initial = first === "last" ? enabled.at(-1) : selected || enabled[0];
      if (initial) {
        initial.setAttribute("data-dsh-automatic-focus", "");
        const clearAutomaticFocus = () => initial.removeAttribute("data-dsh-automatic-focus");
        initial.addEventListener("blur", clearAutomaticFocus, { once: true, signal: events.signal });
        initial.addEventListener("keydown", clearAutomaticFocus, { once: true, signal: events.signal });
        initial.focus({ preventScroll: true });
        if (first === "last" || selected) initial.scrollIntoView({ block: "nearest", container: "nearest" });
      }
      const outside = (event) => {
        if (!node.contains(event.target) && !anchor.contains(event.target)) closeMenu();
      };
      doc.addEventListener("pointerdown", outside, { capture: true, signal: events.signal });
      doc.addEventListener("focusin", outside, { signal: events.signal });
      scroller.addEventListener("scroll", positionMenu, { passive: true, signal: events.signal });
      win.addEventListener("resize", positionMenu, { signal: events.signal });
      let searchPrefix = "";
      let lastTyped = 0;
      node.addEventListener("keydown", (event) => {
        const index = enabled.indexOf(doc.activeElement);
        let next;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
          return;
        }
        if (event.key === "Tab") {
          closeMenu(true);
          return;
        }
        if (event.key === "ArrowDown") next = (index + 1) % enabled.length;
        if (event.key === "ArrowUp") next = (index - 1 + enabled.length) % enabled.length;
        if (event.key === "Home") next = 0;
        if (event.key === "End") next = enabled.length - 1;
        if (kind === "scope" && event.key.length === 1 && event.key !== " " && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const letter = event.key.toLocaleLowerCase();
          searchPrefix = event.timeStamp - lastTyped < 650 && searchPrefix !== letter ? searchPrefix + letter : letter;
          lastTyped = event.timeStamp;
          const start = Math.max(0, searchPrefix.length === 1 ? index + 1 : index);
          const match = [...enabled.slice(start), ...enabled.slice(0, start)].find((item) => item.title.toLocaleLowerCase().startsWith(searchPrefix));
          if (match) next = enabled.indexOf(match);
        }
        if (next !== void 0) {
          event.preventDefault();
          enabled[next]?.focus();
        }
      });
      if (!projectMarks.size) return;
      void refreshWorkspaceSkills();
      return (updated) => {
        if (activeMenu?.node !== node) return;
        for (const { action, projectSkills: projectSkills2 } of updated) {
          const mark = projectMarks.get(action);
          if (mark) mark.hidden = !projectSkills2;
        }
        positionMenu();
      };
    }
    function menuTrigger(node, label, open) {
      labelButton(node, label);
      node.setAttribute("aria-haspopup", "menu");
      node.setAttribute("aria-expanded", "false");
      node.addEventListener("click", () => open("first"));
      node.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        open(event.key === "ArrowUp" ? "last" : "first");
      });
    }
    function ordered(task) {
      const result = queue.then(() => {
        if (!disposed) return task();
      });
      queue = result.catch(() => {
      });
      return result;
    }
    function adopt(value) {
      if (disposed) return;
      if (!hasSnapshot(value)) throw new Error("技能管理器未收到有效的技能列表。");
      snapshot2 = value;
      projectSkills = value.items.filter(isProjectEntry);
      if (management && Array.isArray(value.modes)) management.preferences.modes = value.modes;
      itemsById = new Map(value.items.map((item) => [item.id, item]));
      packagesById = indexInventory(value.items);
      directoriesById = new Map(value.directories.map((dir) => [dir.id, dir]));
      duplicateNames.clear();
      const seen = /* @__PURE__ */ new Set();
      for (const item of value.items) {
        if (seen.has(item.name)) duplicateNames.add(item.name);
        seen.add(item.name);
      }
      hasLoaded = true;
      readError = "";
      for (const id of rows.keys()) if (!itemsById.has(id)) rows.delete(id);
      for (const id of packageRows.keys()) if (!packagesById.has(id)) packageRows.delete(id);
      renderCurrent();
    }
    async function reconcile(value) {
      if (disposed) return;
      adopt(hasSnapshot(value) ? value : await api.list());
    }
    async function refreshWorkspaceSkills() {
      if (disposed || !management?.workspaces.length || !api.workspacesWithSkills) return;
      const version = ++workspaceSkillsVersion;
      try {
        const ids = await api.workspacesWithSkills();
        if (!disposed && version === workspaceSkillsVersion && Array.isArray(ids)) {
          const wasMarked = management.preferences.workspacesWithSkills?.includes(management.workspaceId) ?? false;
          management.preferences.workspacesWithSkills = ids;
          scopeFilters.setWorkspacesWithSkills(ids);
          if (management.presetId && route === "list" && wasMarked !== ids.includes(management.workspaceId)) renderList();
        }
      } catch {
      }
    }
    async function removalWrite(write) {
      try {
        return await ordered(async () => {
          const result = await write();
          void refreshWorkspaceSkills();
          try {
            await reconcile(result.snapshot);
          } catch (error) {
            reportReadError(result.warning || error);
          }
          return result.receipt;
        });
      } catch (error) {
        if (!disposed && ["CONNECTION_FAILED", "RECOVERY_REQUIRED", "SNAPSHOT_FAILED", "TARGET_CHANGED", "REMOVAL_NOT_ALLOWED"].includes(error?.code)) {
          void load();
          void refreshWorkspaceSkills();
        }
        throw error;
      }
    }
    function startRemoval(kind, id, trigger) {
      if (disposed || removalDialog || !api.prepareRemoval) return;
      const item = kind === "package" ? packagesById.get(id)?.pkg : itemsById.get(id);
      if (!item?.canRemove) return;
      closeMenu(true);
      removalDialog = openRemovalDialog(root, {
        kind,
        id,
        prepare: () => ordered(() => api.prepareRemoval(kind, id)),
        commit: (token) => removalWrite(() => api.commitRemoval(token)),
        onRemoved: (receipt) => {
          if (kind === "skill" && route === "detail" && detailId === id) navigate("list");
          else if (kind === "package" && route === "package" && openPackageId === id) navigate(inMore ? "builtin" : "list");
          if (route === "list") focusKey(trigger, search);
          notify(`已删除 ${receipt.name}`, {
            key: `removal-${receipt.id}`,
            focusUndo: true,
            undo: receipt.canRestore ? () => void undoRemoval(receipt) : void 0
          });
          if (readError && route !== "list") notify(readError, { key: "refresh", error: true });
        },
        onClose: (restoreFocus) => {
          removalDialog = null;
          if (restoreFocus && !disposed) focusKey(trigger, navigationFocus());
        }
      });
    }
    async function undoRemoval(receipt) {
      try {
        const restored = await removalWrite(() => api.restoreRemoval(receipt.id));
        if (!disposed) notify(`已恢复 ${restored.name}`, { key: "recovery" });
      } catch (error) {
        notify(`${errorText(error)} 可在“已删除”中查看恢复状态。`, { key: "recovery", error: true });
      }
    }
    function showRecovery() {
      if (disposed || removalDialog || !api.listRemovals) return;
      closeMenu(true);
      removalDialog = openRecoveryDialog(root, {
        list: () => ordered(() => api.listRemovals()),
        restore: (id) => removalWrite(() => api.restoreRemoval(id)),
        onRestored: (id) => dismissNotice(`removal-${id}`),
        onClose: (restoreFocus) => {
          removalDialog = null;
          if (restoreFocus && !disposed) focusKey("removed-skills", navigationFocus());
        }
      });
    }
    function reportReadError(error) {
      if (disposed) return;
      readError = errorText(error);
      renderCurrent();
    }
    async function load(scan = false) {
      if (scan && scanning || !scan && reading) return;
      if (scan) scanning = true;
      else reading = true;
      renderCurrent();
      try {
        await ordered(async () => {
          await reconcile(scan ? await api.refresh() : await api.list());
          if (scan) {
            const message = snapshot2.complete === false ? `已读取 ${snapshot2.items.length} 个技能，部分目录仍需重试` : `刷新完成，找到 ${snapshot2.items.length} 个技能`;
            notify(message, { key: "refresh" });
          }
        });
      } catch (error) {
        reportReadError(error);
      } finally {
        if (scan) {
          scanning = false;
          void refreshWorkspaceSkills();
        } else reading = false;
        if (!disposed) renderCurrent();
      }
    }
    async function imported(message) {
      if (disposed) return;
      void refreshWorkspaceSkills();
      try {
        await ordered(async () => adopt(await api.list()));
      } catch (error) {
        reportReadError(error);
      }
      notify(message, { key: "import" });
    }
    async function openCreatorDraft() {
      if (openingCreator || disposed) return;
      openingCreator = true;
      dismissNotice("create-draft");
      try {
        await api.openCreatorDraft();
      } catch (error) {
        if (error?.name !== "AbortError") notify(`未能打开技能创建会话。${errorText(error)}`, { key: "create-draft", error: true });
      } finally {
        openingCreator = false;
      }
    }
    function startFlow(kind) {
      closeMenu(true);
      flow?.cleanup();
      if (kind === "agent") {
        void openCreatorDraft();
        return;
      }
      try {
        flow = openFlow(root, api, { kind, hasWorkspace: !management || Boolean(management.workspaceId) }, imported);
      } catch (error) {
        notify(errorText(error), { error: true });
      }
    }
    async function toggle(id, enabled, undoing = false) {
      const original = itemsById.get(id);
      if (!original || !canToggle(original) || pendingToggles.has(id)) return;
      const key = `toggle-${id}`;
      if (original.enabled === enabled) {
        dismissNotice(key);
        return;
      }
      pendingToggles.add(id);
      renderCurrent();
      try {
        await ordered(async () => {
          const current = itemsById.get(id);
          if (!current || !canToggle(current)) throw new Error("技能已变更，请刷新后重试。");
          if (current.enabled === enabled) {
            dismissNotice(key);
            return;
          }
          const result = await api.setEnabled(id, enabled);
          await reconcile(result);
          const updated = itemsById.get(id);
          if (!updated || updated.enabled !== enabled) throw new Error("技能状态已变更，请刷新后核对。");
          notify(`${undoing ? "已撤销操作，" : ""}${updated.name} 的 Agent 自动调用设置已${enabled ? "开启" : "关闭"}`, {
            key,
            itemId: id,
            undo: undoing ? void 0 : () => toggle(id, !enabled, true)
          });
        });
      } catch (error) {
        notify(errorText(error), { key, error: true, itemId: id });
      } finally {
        pendingToggles.delete(id);
        if (!disposed) renderCurrent();
      }
    }
    const header = designFragment("header");
    header.setAttribute("data-window-drag", "");
    const part = (parent, name2) => parent.querySelector(`[data-part="${name2}"]`);
    const scopeCaption = part(header, "description");
    scopeCaption.textContent = "管理技能来源和 Agent 自动调用设置。各模式的调用方式见技能详情。";
    const directoryButton = remember(part(header, "directories"), "directories");
    const refreshButton = remember(part(header, "refresh"), "refresh");
    const addButton = remember(part(header, "add"), "add");
    const addMenuButton = remember(part(header, "add-menu"), "add-menu");
    const refreshLabel = part(header, "refresh-label");
    const idleRefreshLabel = refreshLabel.textContent;
    const addLabel = part(header, "add-label").textContent;
    labelButton(directoryButton, part(header, "directories-label").textContent);
    labelButton(refreshButton, idleRefreshLabel);
    labelButton(addButton, addLabel);
    const split = part(header, "split");
    split.setAttribute("role", "group");
    split.setAttribute("aria-label", addLabel);
    for (const slot of header.querySelectorAll("[data-pen-icon]")) {
      slot.replaceChildren(controlIcon(slot.dataset.penIcon, Number(slot.dataset.size)));
    }
    directoryButton.addEventListener("click", () => navigate("directories", "directories"));
    refreshButton.addEventListener("click", () => load(true));
    addButton.addEventListener("click", () => startFlow("local"));
    menuTrigger(addMenuButton, "选择添加技能的方式", (first) => openMenu(addMenuButton, "add", designMenus.add, startFlow, first));
    const tabs = el2("div", "sm-ui-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "技能调用方式");
    const tabRow = el2("div", "sm-ui-tab-row");
    tabRow.append(tabs);
    header.append(tabRow);
    function setFilter(next, focus = false) {
      filter = next;
      renderList();
      if (focus) tabButtons.get(next).focus();
    }
    const tabButtons = new Map(INVOCATION_FILTERS.map(({ value, label, hint }, i) => {
      const tab = button2(label, "sm-ui-tab", () => setFilter(value));
      tab.id = `${prefix}-tab-${value}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", `${prefix}-results`);
      appendInvocationHint(root, tab).textContent = hint;
      tab.addEventListener("keydown", (event) => {
        const count2 = INVOCATION_FILTERS.length;
        const next = { ArrowLeft: (i - 1 + count2) % count2, ArrowRight: (i + 1) % count2, Home: 0, End: count2 - 1 }[event.key];
        if (next !== void 0) {
          event.preventDefault();
          event.stopPropagation();
          setFilter(INVOCATION_FILTERS[next].value, true);
        }
      });
      tabs.append(tab);
      return [value, tab];
    }));
    const searchBox = el2("div", "sm-ui-search");
    const search = remember(el2("input", "sm-ui-search-input"), "search");
    search.type = "search";
    search.placeholder = "搜索技能包、技能名称或描述";
    search.setAttribute("aria-label", search.placeholder);
    search.setAttribute("aria-controls", `${prefix}-results`);
    search.autocomplete = "off";
    search.spellcheck = false;
    search.value = query;
    search.addEventListener("input", () => {
      query = search.value;
      renderList();
    });
    const clearSearch = () => {
      search.value = "";
      query = "";
      renderList();
      search.focus();
    };
    const clearButton = labelButton(button2("", "sm-ui-icon-button", clearSearch, "x"), "清除搜索");
    searchBox.append(controlIcon("search", 17), search, clearButton);
    searchBox.addEventListener("click", (event) => {
      if (!clearButton.contains(event.target)) search.focus();
    });
    const results = el2("div", "sm-ui-results");
    results.id = `${prefix}-results`;
    results.setAttribute("role", "tabpanel");
    const summary = el2("div", "sm-ui-summary");
    const listTitle = el2("h2", "sm-ui-list-title");
    const count = el2("span", "sm-ui-count");
    const progress = el2("span", "sm-ui-scan-status");
    progress.setAttribute("role", "status");
    const sortButton = remember(button2("", "sm-ui-sort"), "sort");
    menuTrigger(sortButton, "排序方式", (first) => openMenu(sortButton, "sort", sortOptions, (value) => {
      sort = value;
      renderList();
    }, first));
    const sortLabel = el2("span");
    sortButton.append(sortLabel, controlIcon("chevron-down", 13));
    const recoveryButton = remember(button2("已删除", "sm-ui-text-action sm-ui-recovery", showRecovery), "removed-skills");
    recoveryButton.setAttribute("aria-haspopup", "dialog");
    recoveryButton.hidden = typeof api.listRemovals !== "function";
    summary.append(listTitle, count, progress, sortButton, recoveryButton);
    const listStatus = el2("div", "sm-ui-list-status");
    const list = el2("div", "sm-ui-library-groups");
    const groups = /* @__PURE__ */ new Map();
    const groupNames = management?.workspaceId ? new Map([["project", "项目技能"], ...categoryNames]) : categoryNames;
    function listGroup(entry) {
      return management?.workspaceId && isProjectEntry(entry) ? "project" : categoryOf(entry);
    }
    for (const [category, name2] of groupNames) {
      const section = el2("section", "sm-ui-skill-group");
      const head = el2("div", "sm-ui-group-head");
      const title = el2("h3", "sm-ui-group-title", name2);
      const quantity = el2("span", "sm-ui-count");
      const entries = el2("div", "sm-ui-rows");
      title.id = `${prefix}-group-${category}`;
      section.setAttribute("aria-labelledby", title.id);
      section.dataset.category = category;
      section.hidden = true;
      entries.setAttribute("role", "list");
      entries.setAttribute("aria-labelledby", title.id);
      head.append(title, quantity);
      let more;
      if (category === "builtin") {
        more = remember(button2("更多", "sm-ui-group-more", () => navigate("builtin", "more-builtin")), "more-builtin");
        more.setAttribute("aria-label", "查看更多内置技能");
        more.append(controlIcon("chevron-right", 14));
        more.hidden = true;
        head.append(more);
      }
      section.append(head, entries);
      list.append(section);
      groups.set(category, { section, quantity, entries, more });
    }
    const empty = el2("div", "sm-ui-empty");
    const projectHint = el2("div", "sm-ui-project-filter-hint");
    projectHint.hidden = true;
    const projectHintText = el2("span");
    const revealProject = button2("", "sm-ui-text-action", () => {
      if (!projectSkills.length) return scopeFilters.showAllModes();
      query = "";
      search.value = "";
      setFilter("all", true);
    });
    projectHint.append(projectHintText, revealProject);
    results.append(summary, listStatus, projectHint, list, empty);
    const scopeFilters = management && createScopeFilters(doc, {
      ...management,
      menuTrigger,
      openMenu,
      onChange(next) {
        void ordered(() => management.onChange(next));
      }
    });
    listPane.append(header);
    if (scopeFilters) {
      scopeFilters.setWorkspacesWithSkills(management.preferences.workspacesWithSkills ?? []);
      listPane.append(scopeFilters.node);
    }
    listPane.append(searchBox, results);
    const morePane = el2("section", "sm-ui-subpage sm-ui-more-page");
    const moreHeader = el2("header", "sm-ui-more-head");
    moreHeader.setAttribute("data-window-drag", "");
    const moreBack = remember(button2("", "sm-ui-group-back", () => navigate("list"), "arrow-left"), "more-back");
    labelButton(moreBack, "返回技能列表");
    moreHeader.append(moreBack);
    const moreHeading = addHeading(moreHeader, "内置技能");
    moreHeading.id = `${prefix}-builtin-heading`;
    const moreRows = el2("div", "sm-ui-rows");
    moreRows.setAttribute("role", "list");
    moreRows.setAttribute("aria-labelledby", moreHeading.id);
    const moreEmpty = el2("p", "sm-ui-subtitle", "此视图没有内置技能。");
    morePane.append(moreHeader, moreRows, moreEmpty);
    morePane.hidden = true;
    page.append(morePane);
    function applySwitch(control, item, name2 = item.name) {
      const busy = pendingToggles.has(item.id);
      control.setAttribute("role", "switch");
      control.setAttribute("aria-checked", String(!!item.enabled));
      control.setAttribute("aria-label", `设置 ${name2} 的 Agent 自动调用`);
      control.disabled = !canToggle(item);
      control.setAttribute("aria-disabled", String(control.disabled || busy));
      control.setAttribute("aria-busy", String(busy));
    }
    function originLabel(item) {
      if (item.package?.label) return item.package.label;
      if (item.category === "builtin" && item.source === "custom") return "DSH 预设";
      return directoriesById.get(item.directoryId)?.label || item.source === "bundled" && item.provider || sourceName(item.source || item.provider);
    }
    function removalOrigin(item) {
      if (categoryOf(item) === "builtin") return "由 DSH 随应用提供，调用设置由 Agent 预设或提供方管理。";
      if (item.source === "preset") return "请在 Agent 预设中管理此来源。";
      if (item.source === "bundled") return "请在提供方的插件设置中管理。";
      if (categoryOf(item) === "provided" || categoryOf(item) === "experimental") return "请在提供方的插件设置或 Agent 预设中管理。";
      return "请在来源目录中管理文件。";
    }
    function skillRow(item) {
      let view = rows.get(item.id);
      if (!view) {
        const row = designFragment("row");
        const open = remember(part(row, "open"), `open-${item.id}`);
        const more = remember(part(row, "more"), `more-${item.id}`);
        const control = remember(part(row, "switch"), `switch-${item.id}`);
        const fixed = el2("label", "sm-ui-state-label sm-ui-fixed-state");
        open.id = `${prefix}-open-${item.id}`;
        fixed.htmlFor = open.id;
        row.classList.add("sm-ui-skill-row");
        row.insertBefore(fixed, control);
        const hint = appendInvocationHint(row, fixed, { open, control });
        const moreIcon = more.querySelector("[data-pen-icon]");
        moreIcon.replaceChildren(controlIcon(moreIcon.dataset.penIcon, 16));
        row.setAttribute("role", "listitem");
        open.addEventListener("click", () => showDetail(item.id, open.dataset.smFocus));
        control.addEventListener("click", () => {
          const current = itemsById.get(item.id);
          if (current) void toggle(item.id, !current.enabled);
        });
        menuTrigger(more, `更多操作 · ${item.name}`, (first) => {
          const current = itemsById.get(item.id);
          if (!current) return;
          const entries = [designMenus.row.find((entry) => entry.action === "detail")];
          if (current.path && api.skillFile) entries.push({ action: "entry", label: "在 DSH 中查看文件", icon: "file-text" });
          if (current.canRemove && api.prepareRemoval) entries.push({ action: "remove", label: "删除技能…", separatorBefore: true });
          openMenu(more, "row", entries, (action) => {
            if (action === "remove") startRemoval("skill", current.id, more.dataset.smFocus);
            else showDetail(item.id, more.dataset.smFocus, action);
          }, first);
        });
        view = { row, open, more, control, fixed, hint, title: part(row, "title"), description: part(row, "description"), glyph: part(row, "glyph"), tile: part(row, "tile") };
        rows.set(item.id, view);
      }
      const origin = duplicateNames.has(item.name) ? originLabel(item) : "";
      const qualifier = origin && (item.effective ? `${origin} · 优先` : origin);
      const accessibleName = qualifier ? `${item.name} · ${qualifier}${item.path ? ` · ${item.path}` : ""}` : item.name;
      if (view.name !== item.name) {
        const appearance = skillAppearance(item.name);
        view.name = item.name;
        view.tile.style.color = appearance.color;
        view.glyph.replaceChildren(icon(appearance.icon, 25));
      }
      if (view.accessibleName !== accessibleName) {
        view.accessibleName = accessibleName;
        view.title.textContent = item.name;
        if (qualifier) view.title.append(el2("span", "sm-ui-row-source", qualifier));
        view.open.setAttribute("aria-label", `查看 ${accessibleName} 的详情`);
        labelButton(view.more, `更多操作 · ${accessibleName}`);
      }
      const description = item.description || "";
      if (view.description.textContent !== description) view.description.textContent = description;
      const toggleable = canToggle(item) && item.effective !== false;
      const state = skillState(item, snapshot2.mode);
      view.control.hidden = !toggleable;
      view.fixed.textContent = state.labels.join("\n");
      view.open.title = qualifier ? [accessibleName, description].filter(Boolean).join("\n") : description || item.name;
      if (view.hint.textContent !== state.detail) view.hint.textContent = state.detail;
      if (toggleable) applySwitch(view.control, item, accessibleName);
      return view.row;
    }
    function packageRow(card) {
      let view = packageRows.get(card.id);
      if (!view) {
        const row = designFragment("row");
        row.classList.add("sm-ui-package-card");
        row.setAttribute("role", "listitem");
        part(row, "switch").remove();
        part(row, "more").remove();
        const open = remember(part(row, "open"), `package-${card.id}`);
        const title = part(row, "title");
        const titleText = el2("span");
        title.replaceChildren(titleText, el2("span", "sm-ui-package-kind", "技能包"));
        part(row, "glyph").replaceChildren(controlIcon("layers", 28));
        const number = el2("span", "sm-ui-state-label");
        const trail = el2("span", "sm-ui-package-trail");
        trail.append(number, controlIcon("chevron-right", 14));
        trail.setAttribute("aria-hidden", "true");
        open.append(trail);
        view = { row, open, titleText, number, description: part(row, "description"), card };
        open.addEventListener("click", () => {
          openPackageId = view.card.id;
          packageQuery = view.card.initialQuery;
          packageFilter = view.card.initialFilter;
          packageReset = true;
          navigate("package", open.dataset.smFocus);
        });
        packageRows.set(card.id, view);
      }
      view.card = card;
      view.titleText.textContent = card.name;
      view.description.textContent = card.pkg.description || card.pkg.name;
      const total = `${card.total} 个技能`;
      view.number.textContent = card.matched < card.total ? `${card.matched} / ${total}` : total;
      const countLabel = card.matched < card.total ? `匹配 ${card.matched} 个，共 ${total}` : total;
      const state = skillState(card, snapshot2.mode);
      view.open.setAttribute("aria-label", `打开技能包 ${card.name}，${countLabel}，${state.label}`);
      view.open.title = `${card.name} · ${state.label}。${state.detail}`;
      return view.row;
    }
    function updateProjectHint(hasMatches) {
      projectHint.hidden = true;
      if (!management?.workspaceId || !hasLoaded || readError || hasMatches) return;
      if (projectSkills.length) {
        const keyword = query.trim();
        if (!keyword && filter === "all") return;
        let message = "当前筛选未匹配到项目技能。";
        if (!keyword && projectSkills.length === 1) {
          const [skill] = projectSkills;
          message = `项目技能 ${skill.name} · ${skillState(skill, snapshot2.mode).label}`;
        }
        projectHintText.textContent = message;
        revealProject.textContent = "查看项目技能";
      } else {
        if (!management.presetId || snapshot2.complete === false || !management.preferences.workspacesWithSkills?.includes(management.workspaceId)) return;
        projectHintText.textContent = "当前模式未列出项目技能。";
        revealProject.textContent = "查看全部模式";
      }
      projectHint.hidden = false;
    }
    function updateRows(items) {
      const focused = list.contains(doc.activeElement) ? doc.activeElement : null;
      const buckets = Map.groupBy(items, listGroup);
      updateProjectHint(buckets.has("project"));
      for (const [category, { section, quantity, entries, more }] of groups) {
        const groupItems = buckets.get(category) || [];
        const shown = more ? builtinPreview(groupItems, !!query.trim()) : groupItems;
        section.hidden = !groupItems.length;
        quantity.textContent = String(groupItems.length);
        quantity.setAttribute("aria-label", `${groupItems.length} 项`);
        if (more) more.hidden = shown.length === groupItems.length;
        updateEntries(entries, shown);
      }
      if (focused && route === "list" && !focused.getClientRects().length) tabButtons.get(filter).focus({ preventScroll: true });
      else if (focused?.isConnected && doc.activeElement === doc.body) focused.focus({ preventScroll: true });
      if (activeMenu) positionMenu();
    }
    function updateEntries(entries, items) {
      let next = entries.firstElementChild;
      for (const item of items) {
        const row = item.kind === "package" ? packageRow(item) : skillRow(item);
        if (row !== next) entries.insertBefore(row, next);
        next = row.nextElementSibling;
      }
      while (next) {
        const following = next.nextElementSibling;
        next.remove();
        next = following;
      }
    }
    function renderMore() {
      const { cards } = inventoryResults(snapshot2.items, packagesById, { filter, sort });
      const builtin = cards.filter((card) => listGroup(card) === "builtin");
      moreHeading.textContent = filter === "all" ? "内置技能" : `可${tabButtons.get(filter).textContent}调用的内置技能`;
      updateEntries(moreRows, builtin);
      moreEmpty.hidden = builtin.length > 0;
      morePane.setAttribute("aria-busy", String(reading || scanning));
      if (activeMenu) positionMenu();
    }
    function renderEmpty(keyword) {
      let heading, hint, action;
      if (keyword) {
        heading = `没有找到与“${query.trim()}”匹配的技能`;
        hint = filter === "all" ? text2("skv-226", "试试其他关键词，或清除搜索查看全部技能。") : "试试其他关键词，或清除搜索查看当前筛选下的技能。";
        action = button2("清除搜索", "sm-ui-button", clearSearch);
      } else if (filter !== "all" && snapshot2.items.length) {
        heading = `没有可${tabButtons.get(filter).textContent}调用的技能`;
        hint = "切换筛选条件查看其他技能。";
        action = button2("查看全部", "sm-ui-button", () => setFilter("all", true));
      } else {
        heading = text2("skv-248", "还没有本地技能");
        hint = text2("skv-249", "导入已有技能，或让 Agent 帮你创建第一个技能。");
        action = button2(text2("sm-r5-2", "添加技能"), "sm-ui-button sm-ui-primary");
        menuTrigger(action, "添加技能", (first) => openMenu(action, "add", designMenus.add, startFlow, first));
      }
      remember(action, "empty-action");
      const art = designFragment(keyword ? "emptySearch" : "emptyLibrary");
      empty.replaceChildren(art, el2("h3", "", heading), el2("p", "", hint), action);
    }
    function renderStatus(host) {
      const expanded = !!host.querySelector("details[open]");
      host.replaceChildren();
      if (readError) {
        const line = el2("div", "sm-ui-warning");
        line.setAttribute("role", "alert");
        const retry = remember(button2("重试", "sm-ui-text-action", () => load(true)), "retry-list");
        line.append(el2("span", "", `读取技能列表失败。${readError}`), retry);
        host.append(line);
      } else if (snapshot2.complete === false || snapshot2.warnings?.length) {
        const warning = el2("details", "sm-ui-warning sm-ui-warnings");
        warning.open = expanded;
        warning.append(remember(el2("summary", "", "部分目录或技能未能完整读取"), "warnings"));
        const messages = snapshot2.warnings?.length ? snapshot2.warnings : ["可刷新技能列表后重试。"];
        for (const message of messages) warning.append(el2("p", "", message));
        host.append(warning);
      }
      host.hidden = !host.childElementCount;
    }
    function renderList() {
      const keyword = query.trim();
      if (management) {
        Object.assign(management.preferences, { query, filter, sort });
        scopeFilters.setModes(management.preferences.modes ?? emptyModes);
      }
      listPane.setAttribute("aria-busy", String(!hasLoaded && reading));
      for (const [value, tab] of tabButtons) {
        tab.setAttribute("aria-selected", String(filter === value));
        tab.tabIndex = value === filter ? 0 : -1;
      }
      const { cards: items, skillCount, packageCount } = inventoryResults(snapshot2.items, packagesById, { query, filter, sort });
      const sortName = sortOptions.find((entry) => entry.action === sort)?.label ?? sortOptions[0].label;
      sortLabel.textContent = sortName;
      labelButton(sortButton, `排序方式 · ${sortName}`);
      sortButton.hidden = items.length === 0;
      results.setAttribute("aria-labelledby", tabButtons.get(filter).id);
      list.setAttribute("aria-busy", String(scanning || reading));
      listTitle.textContent = keyword ? text2("skv-199", "搜索结果") : "技能列表";
      listTitle.classList.toggle("sm-ui-sr-only", !keyword);
      count.textContent = hasLoaded ? packageCount ? `${items.length} 项 · ${skillCount} 个技能` : `共 ${skillCount} 个技能` : "—";
      count.setAttribute("aria-label", hasLoaded ? count.textContent : "尚未读取技能数量");
      clearButton.hidden = !query;
      const scanLabel = scanning || !hasLoaded && reading ? text2("sm-r5-63", "正在扫描技能目录…") : "";
      if (progress.textContent !== scanLabel) progress.textContent = scanLabel;
      if (refreshButton.dataset.scanning === "true" !== scanning) {
        refreshButton.dataset.scanning = String(scanning);
        refreshLabel.textContent = scanning ? text2("sm-r5-60", "刷新中") : idleRefreshLabel;
        labelButton(refreshButton, refreshLabel.textContent);
      }
      refreshButton.setAttribute("aria-disabled", String(scanning));
      refreshButton.setAttribute("aria-busy", String(scanning));
      renderStatus(listStatus);
      updateRows(items);
      empty.hidden = items.length > 0 || !keyword && !projectHint.hidden || !hasLoaded || !!readError || snapshot2.complete === false && !snapshot2.items.length;
      if (empty.hidden) empty.removeAttribute("data-state");
      else {
        const emptyState = JSON.stringify([query, filter, snapshot2.items.length]);
        if (empty.dataset.state !== emptyState) {
          empty.dataset.state = emptyState;
          renderEmpty(keyword);
        }
      }
    }
    function navigate(next, key) {
      dismissInvocationHint();
      closeMenu();
      const from = route;
      if (route === "list" && next !== "list") {
        listScroll = scroller.scrollTop;
        returnKey = key;
      }
      if (from === "builtin" && next !== "list") {
        moreScroll = scroller.scrollTop;
        moreFocus = key;
      }
      if (from === "package" && next !== "package") packageView.hide();
      if (from === "detail" && next !== "detail") {
        detailFiles.hide();
        clearSkillDocument();
      }
      if (next === "builtin") inMore = true;
      else if (next === "list" || from === "list") inMore = false;
      if (next === "list" || next === "builtin" || from === "list" && next !== "package") openPackageId = null;
      packageFocus = next === "package";
      route = next;
      page.dataset.view = next;
      listPane.hidden = next !== "list";
      subPane.hidden = next !== "detail" && next !== "directories";
      packagePane.hidden = next !== "package";
      morePane.hidden = next !== "builtin";
      renderCurrent();
      if (next === "package") return;
      if (next === "list") {
        scroller.scrollTop = listScroll;
        focusKey(returnKey, search);
      } else if (next === "builtin") {
        scroller.scrollTop = from === "list" ? 0 : moreScroll;
        if (from === "list") moreHeading.focus({ preventScroll: true });
        else focusKey(moreFocus, moreHeading);
      } else {
        scroller.scrollTop = 0;
        subPane.querySelector("h1")?.focus({ preventScroll: true });
      }
    }
    function backButton() {
      const parent = route === "detail" && packagesById.get(openPackageId);
      if (parent) return remember(button2(`返回 ${parent.pkg.label || parent.pkg.name}`, "sm-ui-back", () => navigate("package"), "arrow-left"), "back");
      if (inMore) return remember(button2("返回内置技能", "sm-ui-back", () => navigate("builtin"), "arrow-left"), "back");
      return remember(button2(text2("skv-301", "返回技能列表"), "sm-ui-back", () => navigate("list"), "arrow-left"), "back");
    }
    function addHeading(parent, title) {
      const heading = remember(el2("h1", "sm-ui-heading", title), "page-heading");
      heading.tabIndex = -1;
      parent.append(heading);
      return heading;
    }
    async function showDetail(id, key, intent = "detail") {
      const version = ++detailVersion;
      detailFiles.hide();
      clearSkillDocument();
      detailId = id;
      detail = null;
      detailError = "";
      detailTab = intent === "entry" ? "files" : "overview";
      fileSelection = intent === "entry" ? { entry: true, focus: true } : null;
      resourceReset = true;
      openChoices = null;
      overviewScroll = 0;
      instructionScroll = 0;
      navigate("detail", key);
      try {
        const value = await api.detail(id);
        if (disposed || route !== "detail" || detailVersion !== version) return;
        if (!value) throw new Error("未找到此技能。");
        detail = value;
        if (value.files) openChoices = prepareOpenChoices(value);
      } catch (error) {
        if (disposed || route !== "detail" || detailVersion !== version) return;
        detailError = errorText(error);
      }
      renderCurrent();
    }
    function locationRow(label, value) {
      const row = el2("div", "sm-ui-location-row");
      row.append(el2("dt", "", label), el2("dd", "", value));
      return row;
    }
    const contentTabs = el2("div", "sm-ui-tabs");
    contentTabs.setAttribute("role", "tablist");
    contentTabs.setAttribute("aria-label", "技能内容");
    detailTabs.append(contentTabs);
    const detailTabButtons = /* @__PURE__ */ new Map();
    for (const [key, label, panel] of [["overview", "概览", overviewPane], ["files", "文件", detailFilesPane]]) {
      const tab = remember(button2(label, "sm-ui-tab", () => chooseDetailTab(key)), `detail-tab-${key}`);
      tab.id = `${prefix}-detail-${key}`;
      tab.setAttribute("role", "tab");
      panel.id = `${tab.id}-panel`;
      tab.setAttribute("aria-controls", panel.id);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      contentTabs.append(tab);
      detailTabButtons.set(key, tab);
    }
    contentTabs.addEventListener("keydown", (event) => {
      let key;
      if (event.key === "Home") key = "overview";
      else if (event.key === "End") key = "files";
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") key = detailTab === "overview" ? "files" : "overview";
      else return;
      event.preventDefault();
      event.stopPropagation();
      chooseDetailTab(key);
      detailTabButtons.get(key).focus({ preventScroll: true });
    });
    function chooseDetailTab(key, selection = null) {
      if (!detail || route !== "detail" || key === "files" && !detail.files) return;
      if (key === detailTab && !selection) return;
      if (key !== detailTab) {
        if (detailTab === "overview") {
          overviewScroll = scroller.scrollTop;
          clearSkillDocument();
        } else detailFiles.hide();
      }
      fileSelection = selection;
      detailTab = key;
      paintDetailContent();
      if (key === "overview") scroller.scrollTop = overviewScroll;
    }
    function paintDetailContent() {
      const files = detail.files;
      const hasFiles = !!files && typeof api.skillFile === "function";
      if (!hasFiles) detailTab = "overview";
      detailTabs.hidden = !hasFiles;
      for (const [key, tab] of detailTabButtons) {
        const selected = key === detailTab;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
      }
      overviewPane.hidden = detailTab !== "overview";
      detailFilesPane.hidden = detailTab !== "files";
      if (detailTab === "overview") {
        showInstructions(detail);
        return;
      }
      const selection = fileSelection;
      fileSelection = null;
      detailFiles.show({
        id: detailId,
        root: files.root,
        browse: files.canBrowse,
        file: selection?.path || (selection?.entry || !files.canBrowse ? files.entryPath : void 0),
        reset: resourceReset || selection?.root,
        focus: selection?.focus
      });
      resourceReset = false;
      if (selection?.focus) scrollToFocusedFile();
    }
    function scrollToFocusedFile() {
      const crumb = detailFilesPane.querySelector('[aria-current="page"]');
      if (crumb && doc.activeElement === crumb) crumb.scrollIntoView({ block: "nearest" });
    }
    const openControl = el2("div", "sm-ui-open-split");
    openControl.setAttribute("role", "group");
    openControl.setAttribute("aria-label", "打开技能文件");
    const viewEntry = remember(button2("在 DSH 中查看", "sm-ui-button", () => chooseDetailTab("files", { entry: true, focus: true }), "file-text", 14), "open-file");
    const openWith = remember(button2("", "sm-ui-button", void 0, "chevron-down", 12), "open-with");
    menuTrigger(openWith, "选择打开方式", showOpenMenu);
    openControl.append(viewEntry, openWith);
    function prepareOpenChoices(item) {
      const entries = [{ action: "preview", label: "DSH 内置预览", icon: "file-text" }];
      if (item.files.canBrowse) entries.push({ action: "browse", label: "浏览技能目录", icon: "folder-open" });
      const choices = { entries, loading: null, failed: false };
      if (item.files.archived || !api.openOptions || !api.openItem) return choices;
      choices.loading = Promise.resolve().then(() => api.openOptions(item.id)).then((result) => {
        result.applications.forEach((app, index) => entries.push({
          action: `app:${app.id}`,
          icon: "arrow-up-right",
          label: `${app.name}${app.isDefault ? "（系统默认）" : ""}`,
          separatorBefore: index === 0
        }));
        if (result.canReveal) entries.push({ action: "reveal", label: "显示文件位置", icon: "folder-open", separatorBefore: true });
      }).catch((error) => {
        choices.failed = true;
        entries.push({ action: "unavailable", label: "无法读取本机应用", description: errorText(error), disabled: true, separatorBefore: true });
      }).finally(() => {
        choices.loading = null;
      });
      return choices;
    }
    async function showOpenMenu(first) {
      if (!detail?.files || route !== "detail") return;
      if (pendingOpen || activeMenu?.anchor === openWith) {
        closeMenu(true);
        return;
      }
      const item = detail;
      const choices = openChoices ??= prepareOpenChoices(item);
      if (choices.loading) {
        closeMenu();
        const events = new AbortController();
        pendingOpen = events;
        openWith.setAttribute("aria-busy", "true");
        openWith.title = "正在读取本机打开方式…";
        const outside = (event) => {
          if (!openWith.contains(event.target)) closeMenu();
        };
        doc.addEventListener("pointerdown", outside, { capture: true, signal: events.signal });
        doc.addEventListener("focusin", outside, { signal: events.signal });
        doc.addEventListener("keydown", (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeMenu(true);
          } else if (event.key === "Tab") closeMenu();
        }, { capture: true, signal: events.signal });
        await choices.loading;
        if (events.signal.aborted) return;
        closeMenu();
        if (disposed || detail !== item || route !== "detail" || !openWith.isConnected) return;
      }
      if (choices.failed) openChoices = null;
      openMenu(openWith, "open", choices.entries, (action) => {
        if (action === "preview") chooseDetailTab("files", { entry: true, focus: true });
        else if (action === "browse") chooseDetailTab("files", { root: true, focus: true });
        else launchFileAction(item, action);
      }, first);
    }
    async function launchFileAction(item, action) {
      const reveal = action === "reveal";
      if (!reveal && !action.startsWith("app:")) return;
      try {
        await api.openItem(item.id, reveal ? "directory" : "file", reveal ? void 0 : action.slice(4));
      } catch (error) {
        if (route === "detail" && detail === item) {
          openChoices = null;
          notify(errorText(error), { key: `open-${item.id}`, error: true });
        }
      }
    }
    function clearSkillDocument() {
      if (!skillDocument) return;
      if (skillDocument.region) instructionScroll = skillDocument.region.scrollTop;
      skillDocument.dispose?.();
      skillDocument.section.remove();
      skillDocument = null;
    }
    function showInstructions(item) {
      if (skillDocument?.source === detail) return;
      clearSkillDocument();
      const section = el2("section", "sm-ui-detail-section sm-ui-instructions");
      const title = text2("skv-324", "使用说明");
      section.append(el2("h2", "", title));
      overviewPane.append(section);
      const view = skillDocument = { source: detail, section };
      if (typeof detail.content === "string" && detail.content.trim()) {
        const target = el2("div", "sm-document-scroll");
        section.append(target);
        const files = detail.files;
        const topBeforeMount = scroller.scrollTop;
        view.dispose = renderMarkdown(target, detail.content, {
          label: `${item.name} ${title}`,
          filePath: files?.entryPath,
          onOpenFile: files?.canBrowse ? (path) => {
            if (skillDocument === view) chooseDetailTab("files", { path, focus: true });
          } : void 0,
          onReady: (region) => {
            if (skillDocument !== view) return;
            view.region = region;
            region.scrollTop = instructionScroll;
            if (overviewScroll && scroller.scrollTop === topBeforeMount) scroller.scrollTop = overviewScroll;
          }
        });
      } else section.append(el2("p", "sm-ui-subtitle", "该来源未提供说明正文。"));
    }
    function renderDetail() {
      if (detailSummary.parentNode !== subPane) subPane.replaceChildren(detailSummary, detailTabs, overviewPane, detailFilesPane);
      const current = itemsById.get(detailId);
      if (!detail || detailError || !current && hasLoaded) {
        detailFiles.hide();
        clearSkillDocument();
        detailTabs.hidden = overviewPane.hidden = detailFilesPane.hidden = true;
      }
      if (!current && hasLoaded) {
        detailSummary.replaceChildren(backButton());
        addHeading(detailSummary, "技能详情");
        detailSummary.append(el2("p", "sm-ui-subtitle", "技能列表中已找不到这项技能。"));
        return;
      }
      const item = { ...detail, ...current };
      const title = item.name || "技能详情";
      const top = el2("div", "sm-ui-detail-head");
      const tile = el2("span", "sm-ui-detail-tile");
      const appearance = skillAppearance(title);
      tile.style.color = appearance.color;
      tile.append(icon(appearance.icon, 30));
      const copy = el2("div", "sm-ui-detail-copy");
      addHeading(copy, title);
      if (item.description) copy.append(el2("p", "sm-ui-subtitle", item.description));
      top.append(tile, copy);
      if (detail?.files && api.skillFile) top.append(openControl);
      detailSummary.replaceChildren(backButton(), top);
      if (detailError) {
        const error = el2("div", "sm-ui-warning");
        error.setAttribute("role", "alert");
        error.append(el2("span", "", detailError), button2("重试", "sm-ui-text-action", () => showDetail(detailId, returnKey)));
        detailSummary.append(error);
        return;
      }
      if (!detail) {
        const loading = el2("p", "sm-ui-subtitle", "正在读取技能说明…");
        loading.setAttribute("role", "status");
        detailSummary.append(loading);
        return;
      }
      const status = el2("section", "sm-ui-detail-status");
      const label = el2("div", "sm-ui-status-copy");
      const toggleable = canToggle(item);
      const state = skillState(item, snapshot2.mode);
      const invocationDetail = el2("p", "sm-ui-subtitle", state.detail);
      invocationDetail.id = `${prefix}-detail-invocation`;
      label.append(el2("h2", "", "调用方式"), invocationDetail);
      if (!toggleable && item.toggleReason && (state.model || state.user)) label.append(el2("p", "sm-ui-subtitle", item.toggleReason));
      const switchLabel = "Agent 自动调用设置";
      status.append(label, el2("span", "sm-ui-state-label", toggleable ? switchLabel : state.label));
      if (toggleable) {
        const control = remember(button2("", "sm-ui-detail-switch", () => toggle(item.id, !item.enabled)), "detail-switch");
        control.append(el2("span"));
        applySwitch(control, item);
        control.setAttribute("aria-describedby", invocationDetail.id);
        control.title = state.detail;
        status.append(control);
      }
      const location = el2("section", "sm-ui-detail-section");
      location.append(el2("h2", "", text2("skv-316", "文件位置")));
      const fields = el2("dl", "sm-ui-location");
      const source = originLabel(item);
      if (detail.files || item.path) {
        fields.append(
          locationRow(detail.files?.canBrowse ? "技能根目录" : "所在目录", detail.files?.root || containingPath(item)),
          locationRow("说明文件", detail.files?.entryPath || item.path.split(/[/\\]/).pop())
        );
        if (detail.files?.archived) fields.append(locationRow("存储方式", "DSH 应用归档，可在“文件”中浏览。"));
      } else if (!item.resourceBase) fields.append(locationRow("说明形式", "由提供方直接提供正文"));
      const category = groupNames.get(listGroup(item));
      const origin = locationRow("来源", category === source ? source : `${category} · ${source}`);
      origin.classList.add("sm-ui-origin");
      fields.append(origin);
      if (item.shadowedBy) {
        const winner = itemsById.get(item.shadowedBy);
        fields.append(locationRow("同名技能", winner ? `优先使用${originLabel(winner)}中的 ${winner.name}` : "另一个来源的同名技能优先使用"));
      }
      location.append(fields);
      const canRemove = item.canRemove && api.prepareRemoval;
      const removal = canRemove ? remember(button2("删除技能…", "sm-ui-button sm-ui-destructive", () => startRemoval("skill", item.id, "remove-skill")), "remove-skill") : el2("p", "sm-ui-subtitle", item.package ? "请从所属技能包管理此技能。" : [categoryOf(item) === "user" ? item.removeReason : "", removalOrigin(item)].filter(Boolean).join(" "));
      removal.classList.add("sm-ui-removal-action");
      if (canRemove) removal.setAttribute("aria-haspopup", "dialog");
      location.append(removal);
      overviewFacts.replaceChildren(status, location);
      paintDetailContent();
    }
    function renderDirectories() {
      const head = el2("div", "sm-ui-dir-head");
      const copy = el2("div");
      addHeading(copy, text2("sm-r5-605", "技能目录"));
      copy.append(el2("p", "sm-ui-subtitle", text2("sm-r5-606", "添加自定义目录后，DSH 会扫描其中的技能。")));
      const add = remember(button2(text2("sm-r5-608", "添加目录"), "sm-ui-button sm-ui-primary", () => openDirectoryDialog(), "plus"), "add-directory");
      head.append(copy, add);
      const status = el2("div");
      renderStatus(status);
      const configured = snapshot2.directories.filter((dir) => dir.kind === "personal" || dir.kind === "custom");
      const discovered = snapshot2.directories.filter((dir) => dir.kind !== "personal" && dir.kind !== "custom");
      const destinations = el2("section", "sm-ui-destinations");
      destinations.append(el2("h2", "", text2("sm-r5-611", "导入存放目录")));
      const table = el2("table", "sm-ui-dir-table");
      table.setAttribute("aria-label", text2("sm-r5-611", "导入存放目录"));
      const tableHead = table.createTHead().insertRow();
      for (const [id, label] of [["sm-r5-599", "目录名称"], ["sm-r5-600", "路径"], ["sm-r5-601", "来源"], ["sm-r5-602", "操作"]]) {
        const th = el2("th", "", text2(id, label));
        th.scope = "col";
        tableHead.append(th);
      }
      const body = table.createTBody();
      for (const dir of configured) {
        const row = body.insertRow();
        const name2 = row.insertCell();
        const nameGroup = el2("div", "sm-ui-dir-name");
        const tile = el2("span", "sm-ui-dir-tile");
        tile.append(controlIcon("folder", 18));
        nameGroup.append(tile, el2("strong", "", dir.label));
        if (dir.kind === "personal" && dir.writable) nameGroup.append(el2("span", "sm-ui-badge", "默认导入"));
        name2.append(nameGroup);
        const path = row.insertCell();
        path.className = "sm-ui-dir-path";
        path.textContent = dir.displayPath || dir.path;
        path.title = dir.path;
        const source = row.insertCell();
        source.className = "sm-ui-dir-source";
        source.textContent = dir.kind === "personal" ? "DSH" : "自定义";
        if (!dir.writable) source.append(el2("span", "sm-ui-readonly-note", "只读"));
        const actions = row.insertCell();
        if (dir.kind === "custom" && dir.removable !== false) {
          const remove = remember(button2("移除", "sm-ui-dir-remove", () => openDirectoryDialog(dir)), `remove-${dir.id}`);
          remove.setAttribute("aria-label", `移除目录 ${dir.label}`);
          actions.append(remove);
        }
      }
      destinations.append(table);
      if (!configured.length && !readError && snapshot2.complete !== false) {
        destinations.append(el2("p", "sm-ui-subtitle", hasLoaded ? "当前没有已配置的存放目录。" : "正在读取目录…"));
      }
      const auto = el2("section", "sm-ui-auto-dirs");
      const autoHead = el2("div", "sm-ui-auto-head");
      autoHead.append(el2("h2", "", text2("sm-r5-639", "自动发现的目录")));
      if (discovered.length && discovered.every((dir) => !dir.writable)) {
        const badge = el2("span", "sm-ui-readonly");
        badge.append(controlIcon("lock-keyhole", 14), el2("span", "", text2("sm-r5-642", "只读")));
        autoHead.append(badge);
      }
      auto.append(autoHead, el2("p", "sm-ui-subtitle", text2("sm-r5-640", "项目路径相对于当前项目的根目录。")));
      const tiles = el2("dl", "sm-ui-discovered-grid");
      for (const dir of discovered) {
        const tile = el2("div", "sm-ui-discovered");
        tile.append(el2("dt", "", dir.label || sourceName(dir.kind)), el2("dd", "", dir.displayPath || dir.path));
        tile.title = dir.path;
        tiles.append(tile);
      }
      if (discovered.length) auto.append(tiles);
      else if (!readError && snapshot2.complete !== false) {
        auto.append(el2("p", "sm-ui-no-dirs", hasLoaded ? "当前没有自动发现的目录。" : "正在读取目录…"));
      }
      subPane.replaceChildren(backButton(), head, status, destinations, auto);
    }
    function openDirectoryDialog(dir = null) {
      if (directoryDialog || disposed) return;
      const triggerKey = dir ? `remove-${dir.id}` : "add-directory";
      const dialog = el2("dialog", `sm-ui-dialog${dir ? " sm-ui-remove-dialog" : ""}`);
      const titleId = `${prefix}-dialog-title`;
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-labelledby", titleId);
      const form = el2("form", "sm-ui-dialog-form");
      const head = el2("header", "sm-ui-dialog-head");
      const title = el2("h2", "", dir ? text2("sm-r5-694", "移除目录？") : text2("sm-r5-674", "添加目录"));
      title.id = titleId;
      let saving = false;
      let picking = false;
      const live = () => !disposed && directoryDialog?.node === dialog;
      function close(restore = true) {
        if (dialog.open) dialog.close();
        dialog.remove();
        if (directoryDialog?.node === dialog) directoryDialog = null;
        if (restore && !disposed) focusKey(triggerKey, subPane.querySelector('[data-sm-focus="add-directory"]'));
      }
      const dismiss = () => {
        if (!saving) close();
      };
      const x = labelButton(button2("", "sm-ui-dialog-close", dismiss, "x"), "关闭");
      head.append(title, x);
      const content = el2("div", "sm-ui-dialog-content");
      const path = el2("input", "sm-ui-input sm-ui-path-input");
      const name2 = el2("input", "sm-ui-input");
      const error = el2("p", "sm-ui-form-error");
      error.setAttribute("role", "alert");
      error.hidden = true;
      const showError = (message) => {
        error.hidden = !message;
        error.textContent = message;
      };
      const browse = button2(text2("sm-r5-664", "选择文件夹"), "sm-ui-button sm-ui-browse", async () => {
        if (saving || picking) return;
        picking = true;
        updateControls();
        try {
          const selected = await api.pick("directory");
          if (!live()) return;
          const value = typeof selected === "string" ? selected : selected?.path;
          if (value) {
            path.value = value;
            showError("");
            path.focus();
          }
        } catch (reason) {
          if (live()) showError(errorText(reason));
        } finally {
          picking = false;
          if (live()) updateControls();
        }
      }, "folder-open");
      const labelFor = (field, suffix, caption) => {
        field.id = `${prefix}-dir-${suffix}`;
        const label = el2("label", "sm-ui-field-label", caption);
        label.htmlFor = field.id;
        return label;
      };
      if (dir) {
        const card = el2("div", "sm-ui-remove-target");
        const lines = el2("div");
        lines.append(el2("strong", "", dir.label), el2("span", "", dir.displayPath || dir.path));
        card.append(controlIcon("folder", 20), lines);
        content.append(card, el2("p", "sm-ui-remove-copy", text2("sm-r5-688", "DSH 将停止扫描此目录。已有技能文件会保留在原处。")));
      } else {
        head.append(el2("p", "sm-ui-subtitle", text2("sm-r5-675", "选择文件夹，或直接输入目录路径。")));
        path.type = name2.type = "text";
        path.required = true;
        path.autocomplete = name2.autocomplete = "off";
        path.spellcheck = false;
        const pathLine = el2("div", "sm-ui-path-line");
        pathLine.append(path, browse);
        content.append(labelFor(path, "path", text2("sm-r5-660", "目录路径")), pathLine, labelFor(name2, "name", text2("sm-r5-666", "名称（可选）")), name2);
        path.addEventListener("input", () => {
          showError("");
          updateControls();
        });
      }
      content.append(error);
      const footer = el2("footer", "sm-ui-dialog-footer");
      const cancel = button2(text2("sm-r5-670", "取消"), "sm-ui-button", dismiss);
      const submitLabel = dir ? text2("sm-r5-692", "移除目录") : text2("sm-r5-672", "添加目录");
      const submit = button2(submitLabel, "sm-ui-button sm-ui-primary");
      submit.type = "submit";
      function updateControls() {
        x.disabled = cancel.disabled = path.disabled = name2.disabled = saving;
        browse.disabled = saving || picking || !api.pick;
        submit.disabled = saving || picking || !dir && !path.value.trim();
        submit.textContent = saving ? dir ? "正在移除…" : "正在添加…" : submitLabel;
        form.setAttribute("aria-busy", String(saving || picking));
      }
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (submit.disabled || !live()) return;
        saving = true;
        updateControls();
        showError("");
        const enteredPath = path.value.trim();
        const enteredName = name2.value.trim();
        try {
          await ordered(async () => {
            const result = dir ? await api.removeDirectory(dir.id) : await api.addDirectory(enteredPath, enteredName || void 0);
            try {
              await reconcile(result);
            } catch (reason) {
              reportReadError(reason);
            }
            if (!live()) return;
            close();
            const label = dir?.label || enteredName || result?.directories?.find((entry) => entry.path === enteredPath)?.label || enteredPath;
            notify(dir ? `已移除${label}` : `已添加${label}，可在导入时选择`, { key: "directories" });
          });
        } catch (reason) {
          if (!live()) return;
          saving = false;
          updateControls();
          showError(errorText(reason));
          const retryFocus = dir ? cancel : path;
          retryFocus.focus();
        }
      });
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        dismiss();
      });
      dialog.addEventListener("click", (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss();
      });
      footer.append(cancel, submit);
      form.append(head, content, footer);
      dialog.append(form);
      root.append(dialog);
      directoryDialog = { node: dialog, close };
      updateControls();
      dialog.showModal();
      const initialFocus = dir ? cancel : path;
      initialFocus.focus();
    }
    function renderCurrent() {
      if (disposed) return;
      const previous = page.contains(doc.activeElement) ? doc.activeElement : null;
      const key = previous?.dataset.smFocus;
      if (route === "list") renderList();
      else if (route === "builtin") renderMore();
      else if (route === "detail") renderDetail();
      else if (route === "package") {
        const bundle = packagesById.get(openPackageId);
        if (bundle) {
          packageView.show(bundle.pkg, bundle.members, packageQuery, {
            reset: packageReset,
            filter: packageFilter,
            sort,
            mode: snapshot2.mode,
            focus: packageFocus,
            backLabel: inMore ? "返回内置技能" : "返回技能列表",
            removalOrigin: removalOrigin(bundle.members[0])
          });
          packageReset = false;
          packageFocus = false;
        } else {
          packageView.hide();
          packagePane.replaceChildren(backButton(), el2("p", "sm-ui-subtitle", "此技能包已移除。"));
        }
      } else renderDirectories();
      if (key && !previous.isConnected && doc.activeElement === doc.body) {
        focusKey(key, navigationFocus());
      }
    }
    root.addEventListener("keydown", (event) => {
      if (route !== "list" || event.isComposing || activeMenu || root.querySelector("dialog[open]")) return;
      const target = event.target;
      if (event.key === "Escape" && target === search && query) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" || event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !target.closest('input, textarea, select, [contenteditable="true"]')) {
        event.preventDefault();
        search.focus();
        search.select();
      }
    }, { signal: scope.signal });
    page.dataset.view = "list";
    attachHeaderScroll(scroller, header, scope.signal);
    void load();
    queueMicrotask(() => void refreshWorkspaceSkills());
    if (management?.focus) focusKey(management.focus, search);
    return function dispose() {
      if (disposed) return;
      disposed = true;
      scope.abort();
      closeMenu();
      clearSkillDocument();
      detailFiles.dispose();
      flow?.cleanup();
      removalDialog?.cleanup();
      packageView.dispose();
      directoryDialog?.close(false);
      for (const key of notices.keys()) dismissNotice(key);
      rows.clear();
      packageRows.clear();
      root.remove();
    };
  }

  // package.json
  var name = "@kafukatree/dsh-skill-manager";

  // locale/zh.json
  var zh_default = {
    meta: {
      title: "技能管理器",
      description: "在侧栏浏览所有模式的技能，查看各模式的 Agent 和手动调用方式。管理技能目录，导入、删除或恢复自己的技能和工具包，也可在新会话中让 Agent 编写技能。",
      detail: "docs/DETAIL.zh.md"
    },
    document: {
      loading: "正在读取文档",
      retry: "重试",
      copy: "复制",
      copied: "已复制",
      codeBlock: "代码块",
      wrap: "自动换行",
      unwrap: "取消自动换行",
      footnotes: "脚注"
    }
  };

  // locale/en.json
  var en_default = {
    meta: {
      title: "Skill manager",
      description: "Browse skills across modes and see how each mode supports automatic and manual invocation. Manage skill directories, import, delete and restore your own skills and packages, or create a skill in a new conversation.",
      detail: "docs/DETAIL.md"
    },
    document: {
      loading: "Loading document",
      retry: "Retry",
      copy: "Copy",
      copied: "Copied",
      codeBlock: "Code block",
      wrap: "Wrap lines",
      unwrap: "Turn off line wrapping",
      footnotes: "Footnotes"
    }
  };

  // client-entry.mjs
  var panelId = "dsh-skill-manager";
  function renderableMarkdown(source) {
    const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?=\r?\n|$)/u.exec(source);
    if (!header || !/^(?:name|description)[ \t]*:/mu.test(header[1])) return source;
    let fence = "```";
    for (const [run] of header[0].matchAll(/`+/gu)) {
      if (run.length >= fence.length) fence = "`".repeat(run.length + 1);
    }
    return `${fence}yaml
${header[0]}
${fence}
${source.slice(header[0].length)}`;
  }
  window.__ModuleLoader__.load({
    id: name,
    factory(require2) {
      const React = require2("react");
      const { createPortal } = require2("react-dom");
      const { DetailDocument, MarkdownDelegateProvider, useDetailDocumentLabels } = require2("@deepseek-ai/dsh-client-ui-primitives/client");
      function ManagerDocument({ view, t }) {
        const { target, markdown, options } = view;
        const labels = useDetailDocumentLabels({
          title: options.label,
          loading: t("document.loading"),
          retry: t("document.retry"),
          copy: t("document.copy"),
          copied: t("document.copied"),
          codeBlock: t("document.codeBlock"),
          wrap: t("document.wrap"),
          unwrap: t("document.unwrap"),
          footnotes: t("document.footnotes")
        });
        const openFile = React.useMemo(() => options.onOpenFile && ((destination) => {
          const path = packageDocumentLink(options.filePath, destination);
          if (path) options.onOpenFile(path);
        }), [options]);
        React.useLayoutEffect(() => {
          const region = target.querySelector('[data-detail-document] > [role="region"]');
          if (region) options.onReady?.(region);
        }, [target, options]);
        return React.createElement(
          MarkdownDelegateProvider,
          { openFile },
          React.createElement(DetailDocument, { state: { status: "found", markdown }, labels })
        );
      }
      function SidebarIcon({ size }) {
        return React.createElement("span", {
          "aria-hidden": true,
          style: {
            display: "block",
            width: size,
            height: size,
            transform: "scale(1.3)",
            backgroundColor: "currentColor",
            mask: `url(${JSON.stringify(icon_default)}) center / contain no-repeat`
          }
        });
      }
      return {
        inject: ["slots", "locale", "connection", "layout", "uiWorkspace", "sessions", "conversation"],
        apply(ctx) {
          const preferences = {};
          ctx.effect(() => ctx.locale.register(panelId, {
            zh: { title: zh_default.meta.title, document: zh_default.document },
            en: { title: en_default.meta.title, document: en_default.document }
          }), "skill-manager: panel labels");
          const t = ctx.locale.bind(panelId);
          ctx.effect(() => {
            const style = document.createElement("style");
            style.dataset.dshPlugin = panelId;
            style.textContent = stylesheet;
            document.head.append(style);
            return () => style.remove();
          }, "skill-manager: stylesheet");
          function ManagerPanel({ useWorkspaces }) {
            const container = React.useRef(null);
            const [view, setView] = React.useState(null);
            const [selection, setSelection] = React.useState(() => ({ workspaceId: "", presetId: preferences.presetId ?? "" }));
            const pendingFocus = React.useRef(null);
            const workspaceKey = useWorkspaces(workspaceProjection);
            const workspaces = React.useMemo(() => JSON.parse(workspaceKey), [workspaceKey]);
            const workspaceId = workspaces.some((workspace) => workspace.id === selection.workspaceId) ? selection.workspaceId : "";
            const { presetId } = selection;
            const renderMarkdown = React.useCallback((target, markdown, options) => {
              const next = { target, markdown: renderableMarkdown(markdown), options };
              setView(next);
              return () => setView((active) => active === next ? null : active);
            }, []);
            React.useEffect(() => {
              const lifetime = new AbortController();
              const api = createManagerApi(ctx, { workspaceId, presetId }, container.current, lifetime.signal);
              const focus = pendingFocus.current;
              pendingFocus.current = null;
              let dispose;
              try {
                dispose = mountManager(container.current, api, renderMarkdown, {
                  workspaceId,
                  presetId,
                  workspaces,
                  preferences,
                  focus,
                  onChange({ workspaceId: workspaceId2, presetId: presetId2, focus: focus2 }) {
                    preferences.presetId = presetId2;
                    pendingFocus.current = focus2;
                    setSelection({ workspaceId: workspaceId2, presetId: presetId2 });
                  }
                });
              } catch (error) {
                lifetime.abort();
                throw error;
              }
              return () => {
                try {
                  dispose();
                } finally {
                  lifetime.abort();
                }
              };
            }, [workspaceId, presetId, workspaces, renderMarkdown]);
            return React.createElement(
              React.Fragment,
              null,
              React.createElement("div", {
                ref: container,
                "data-dsh-skill-manager": "",
                style: { display: "flex", flexDirection: "column", flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }
              }),
              view && createPortal(React.createElement(ManagerDocument, { view, t }), view.target)
            );
          }
          ctx.slots.inject("main", () => ctx.slots.register({
            name: "main",
            key: panelId,
            locale: panelId
          }, ManagerPanel));
          ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
            name: "sidebar.panellist",
            id: panelId,
            order: 40,
            label: () => t("title"),
            locale: panelId
          }, SidebarIcon));
        }
      };
    }
  });
})();
