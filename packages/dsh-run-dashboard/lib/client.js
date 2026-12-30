(() => {
  var __defProp = Object.defineProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };

  // src/client-editor.js
  var client_editor_exports = {};
  __export(client_editor_exports, {
    BANNER_ACTION_LABELS: () => BANNER_ACTION_LABELS,
    FIELD_PLACEHOLDER: () => FIELD_PLACEHOLDER,
    OVERLAY_ATTR: () => OVERLAY_ATTR,
    PACKAGE_NAME: () => PACKAGE_NAME,
    STYLE_ID: () => STYLE_ID,
    TARGET_PLACEHOLDER: () => TARGET_PLACEHOLDER,
    TEMPLATE_OVERRIDE_TEXT: () => TEMPLATE_OVERRIDE_TEXT,
    applyOverwriteConflict: () => applyOverwriteConflict,
    applySaveFailure: () => applySaveFailure,
    bannerOf: () => bannerOf,
    cancelEditing: () => cancelEditing,
    editDraft: () => editDraft,
    editorLayoutOf: () => editorLayoutOf,
    ensureEditorStyle: () => ensureEditorStyle,
    fieldSectionsOf: () => fieldSectionsOf,
    mountOverlay: () => mountOverlay,
    openConfigEditor: () => openConfigEditor,
    orderDrafts: () => orderDrafts,
    placeholderOf: () => placeholderOf,
    reloadEditor: () => reloadEditor,
    removeEditorStyle: () => removeEditorStyle,
    reorderDraft: () => reorderDraft,
    reselectDraft: () => reselectDraft,
    reviewConflictForOverwrite: () => reviewConflictForOverwrite,
    submitDuplicate: () => submitDuplicate,
    submitOverwrite: () => submitOverwrite,
    submitRebuild: () => submitRebuild,
    submitSave: () => submitSave,
    switchDraft: () => switchDraft,
    targetSuggestionsOf: () => targetSuggestionsOf,
    toolbarOf: () => toolbarOf,
    unmountOverlay: () => unmountOverlay
  });

  // src/editor-util.js
  var normalizeName = (name) => typeof name === "string" ? name.trim().toLowerCase() : "";
  var textsEqual = (a, b) => normalizeName(a) === normalizeName(b);
  var isEditorBase = (base) => Array.isArray(base?.ledger?.configs) && Array.isArray(base?.tasks) && (base.managedTaskLabels === void 0 || Array.isArray(base.managedTaskLabels) && base.managedTaskLabels.every((label) => typeof label === "string"));
  var CONFLICT_LIMIT = 2;
  var emptyConflictState = () => ({ rounds: 0 });
  function registerConflict(state) {
    return { rounds: (state?.rounds ?? 0) + 1 };
  }
  var resetConflicts = () => emptyConflictState();
  var reloadOnly = (state) => (state?.rounds ?? 0) >= CONFLICT_LIMIT;
  var SELECTED_CONFLICT_HINT = "当前配置也被修改过。重新加载会丢弃未保存的草稿。";

  // src/editor-page.js
  var PHASE = Object.freeze({
    READY: "ready",
    SETTINGS_CORRUPTED: "settings-corrupted",
    STORAGE_READONLY: "storage-path-readonly",
    RUN_STORE_CORRUPTED: "run-store-corrupted",
    CONFIG_CORRUPTED: "config-corrupted",
    WORKSPACE_UNREADABLE: "workspace-unreadable",
    NO_WORKSPACE: "no-workspace"
  });
  var ENTRY_HOVER = Object.freeze({
    "config-corrupted": "配置读不出来，打开会再次读取并再次失败",
    "run-store-corrupted": "运行记录文件损坏，修复后重新加载再新建",
    "workspace-unreadable": "工作区不可访问"
  });
  function groupSections({ configs, groups }) {
    const byName = new Map(groups.map((group) => [normalizeName(group.name), { ...group, members: [] }]));
    const loose = [];
    for (const config of configs) {
      const bucket = byName.get(normalizeName(config.group));
      if (bucket === void 0) loose.push(config);
      else bucket.members.push(config);
    }
    const sections = [];
    for (const section of byName.values()) {
      section.members.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const key = section.members.length > 0 ? Math.min(...section.members.map((item) => item.order ?? 0)) : section.lastOrder ?? Number.MAX_SAFE_INTEGER;
      sections.push({ kind: "group", name: section.name, key, members: section.members });
    }
    loose.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const config of loose) sections.push({ kind: "config", key: config.order ?? 0, config });
    sections.sort((a, b) => a.key - b.key);
    return { sections, ungrouped: loose };
  }
  function rowOf(config) {
    return {
      configId: config.configId,
      label: config.label,
      hidden: config.hidden === true,
      dimmed: config.hidden === true,
      title: config.hidden === true ? `${config.label}（已隐藏）` : config.label
    };
  }
  var SECTION_OF_FIELD = Object.freeze({
    label: "task",
    command: "task",
    args: "task",
    "options.cwd": "task",
    "options.env": "task",
    targetId: "target",
    group: "list",
    order: "list",
    hidden: "list",
    hooks: "lifecycle",
    readiness: "readiness"
  });
  var FIELDS_OF_SECTION = Object.freeze({
    task: ["label", "command", "args", "options.cwd", "options.env"],
    target: ["targetId"],
    list: ["group", "order", "hidden"],
    lifecycle: ["hooks"],
    readiness: ["readiness"]
  });
  var HOOKS_HELP = "启动前按顺序执行，任一步骤失败则不启动。准备命令不能是交互式的（标准输入接空）。未分配伪终端，输出可能被缓冲。";
  var ENV_EDITOR_LABEL = "环境变量";
  var ENV_EDITOR_HELP = "只覆盖本配置的变量，其他变量继承自运行环境。";
  var envToLines = (env) => env === null || env === void 0 ? [] : Object.keys(env).sort().map((key) => ({ key, value: String(env[key]) }));
  function environmentOf(lines2 = []) {
    const first = /* @__PURE__ */ new Map();
    const errors = /* @__PURE__ */ new Map();
    const entries = [];
    let bulkHint;
    for (const [index, row] of lines2.entries()) {
      const key = row.key.trim();
      const value = row.value ?? "";
      if (/[\r\n]/.test(value)) bulkHint ??= "值中包含换行，请逐项编辑";
      if (/[=\r\n]/.test(row.key)) {
        bulkHint = "变量名不能包含等号或换行，请先修改。";
        errors.set(index, `第 ${index + 1} 行：${bulkHint}`);
      } else if (key === "") {
        if (value !== "") errors.set(index, `第 ${index + 1} 行：请填写变量名或清空值。`);
      } else if (first.has(key)) {
        errors.set(index, `第 ${index + 1} 行：变量名与第 ${first.get(key)} 行重复，请修改或删除。`);
      } else {
        first.set(key, index + 1);
        entries.push([key, value]);
      }
    }
    return { env: errors.size ? null : Object.fromEntries(entries), errors, bulkHint };
  }
  var NEW_DRAFT_KEY = "__new__";
  var isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  var sdkValueOf = (value) => {
    if (typeof value === "string" || typeof value === "boolean") return value;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return [...value];
    return void 0;
  };
  var sdkValuesOf = (values) => {
    if (isPlainObject(values) === false) return {};
    const out = {};
    for (const [key, value] of Object.entries(values)) {
      const kept = sdkValueOf(value);
      if (kept !== void 0) out[key] = kept;
    }
    return out;
  };
  var sdkProfileIdOf = (value) => typeof value === "string" && value !== "" ? value : null;
  var sdkIdOf = (value) => typeof value === "string" && value !== "" ? value : null;
  function newDraft(order = null) {
    const draft = draftOf({});
    return { ...draft, order };
  }
  var sdkFieldsOf = (draft) => {
    const fields2 = {};
    const sdkId = sdkIdOf(draft.sdkId);
    if (sdkId !== null) fields2.sdkId = sdkId;
    if (draft.sdkProfileId) {
      fields2.sdkProfileId = draft.sdkProfileId;
      fields2.sdkValues = sdkValuesOf(draft.sdkValues);
    }
    return fields2;
  };
  function payloadOfDraft(draft) {
    const { env } = environmentOf(draft.envLines);
    if (env === null) return null;
    const sdkFields = sdkFieldsOf(draft);
    const payload = {
      configId: draft.configId ?? void 0,
      label: draft.label ?? "",
      command: draft.command ?? "",
      args: Array.isArray(draft.args) ? [...draft.args] : [],
      options: {
        cwd: draft.cwd === "" || draft.cwd === void 0 || draft.cwd === null ? null : draft.cwd,
        env
      },
      group: draft.group === "" || draft.group === void 0 ? null : draft.group,
      hidden: draft.hidden === true,
      ...draft.readiness === void 0 ? {} : { readiness: draft.readiness && { ...draft.readiness } },
      ...sdkFields
    };
    if (sdkFields.sdkId === void 0) {
      payload.targetId = draft.targetId === "" || draft.targetId === void 0 ? null : draft.targetId;
    }
    if (Array.isArray(draft.hooks)) payload.hooks = structuredClone(draft.hooks);
    return payload;
  }
  function draftOf(config) {
    const sdkProfileId = sdkProfileIdOf(config?.sdkProfileId);
    const sdkId = sdkIdOf(config?.sdkId);
    return {
      configId: config?.configId ?? null,
      label: config?.label ?? "",
      command: config?.command ?? "",
      args: Array.isArray(config?.args) ? [...config.args] : [],
      cwd: config?.options?.cwd ?? "",
      envLines: envToLines(config?.options?.env),
      targetId: config?.targetId ?? "",
      group: config?.group ?? "",
      order: config?.order ?? null,
      hidden: config?.hidden === true,
      ...Array.isArray(config?.hooks) ? { hooks: structuredClone(config.hooks) } : {},
      ...config?.readiness == null ? {} : { readiness: { ...config.readiness } },
      ...sdkId === null ? {} : { sdkId },
      ...sdkProfileId === null ? {} : { sdkProfileId, sdkValues: sdkValuesOf(config?.sdkValues) }
    };
  }
  var linesToArgs = (lines2) => (lines2 ?? []).map((line) => typeof line === "string" ? line : "").filter((line) => line !== "");
  function applyEdit(draft, patch) {
    const next = { ...draft, ...patch };
    if (patch.hooks !== void 0) {
      next.hooks = structuredClone(patch.hooks);
    }
    if (patch.sdkId === null) next.sdkId = null;
    else if (patch.sdkId === "" || next.sdkId === "") delete next.sdkId;
    if (next.sdkProfileId === "" || next.sdkProfileId === null) {
      delete next.sdkProfileId;
      delete next.sdkValues;
    } else if (patch.sdkValues !== void 0) {
      next.sdkValues = sdkValuesOf(patch.sdkValues);
    }
    if (patch.envText !== void 0) {
      next.envLines = patch.envText === "" ? [] : patch.envText.split(/\r?\n/).map((line) => {
        const at = line.indexOf("=");
        return at < 0 ? { key: line } : { key: line.slice(0, at), value: line.slice(at + 1) };
      });
      delete next.envText;
    }
    if (patch.argsText !== void 0) {
      next.args = linesToArgs(patch.argsText.split("\n").map((line) => line.trim()));
      delete next.argsText;
    }
    return next;
  }
  var SAVE_ACTION = Object.freeze({
    CREATE: "新建",
    UPDATE: "修改已有",
    SAVE_AS: "另存为新配置",
    DUPLICATE: "复制"
  });
  function selectionAfterSave({ action, configId, plan }) {
    if (action === SAVE_ACTION.CREATE || action === SAVE_ACTION.SAVE_AS) {
      return { configId, logMode: "no-runs", text: "配置尚无记录" };
    }
    if (action === SAVE_ACTION.DUPLICATE) {
      return plan ?? null;
    }
    return plan ?? null;
  }
  var emptyEditorState = () => ({
    open: false,
    phase: null,
    workspace: null,
    base: null,
    revision: null,
    configs: [],
    groups: [],
    targets: [],
    sdks: [],
    sdkProfiles: [],
    drafts: /* @__PURE__ */ new Map(),
    selectedId: null,
    mode: null,
    dirty: false,
    conflict: emptyConflictState(),
    banner: null,
    saveError: null,
    readOnly: false,
    tasksFileMissing: false,
    notes: []
  });
  function openedState(payload, options = {}) {
    const drafts = /* @__PURE__ */ new Map();
    const configs = [...payload.configs ?? []].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const config of configs) drafts.set(config.configId, draftOf(config));
    const creating = options.mode === "create";
    const editing = options.mode === "edit";
    if (creating) drafts.set(NEW_DRAFT_KEY, newDraft(null));
    return {
      ...emptyEditorState(),
      open: true,
      phase: "open",
      workspace: payload.workspace ?? null,
      base: payload.base ?? null,
      revision: payload.revision ?? null,
      configs,
      groups: payload.groups ?? [],
      targets: payload.targets ?? [],
      sdks: payload.sdks ?? [],
      // SDK 定义目录:打开响应顶层给什么就原样暴露给视图,缺省为空目录
      sdkProfiles: Array.isArray(payload.sdkProfiles) ? [...payload.sdkProfiles] : [],
      drafts,
      selectedId: creating ? NEW_DRAFT_KEY : null,
      mode: creating ? "create" : editing ? "edit" : "browse",
      dirty: false,
      readOnly: payload.writable === false,
      tasksFileMissing: payload.tasksFileMissing === true,
      notes: payload.notes ?? []
    };
  }
  var cancelledState = () => emptyEditorState();
  var cancelEditor = cancelledState;
  function closedEditorPlan({ workspace, reachable = true, hostWorkspace = null, loadedWorkspace = null }) {
    const switched = hostWorkspace !== null && loadedWorkspace !== null && hostWorkspace !== loadedWorkspace;
    const notice = switched ? "宿主当前会话已切换，重新加载工作区后生效" : null;
    if (workspace === null) return { steps: [], read: false, workspace: null, notice, unreachable: false };
    if (reachable === false) return { steps: [], read: false, workspace, notice, unreachable: true };
    return { steps: [2, 3], read: true, workspace, notice, unreachable: false };
  }
  var NO_SELECTION_TEXT = "未选中";
  function confirmOverwriteText({ diff, canOverwrite: canOverwrite2 }) {
    const parts = [canOverwrite2 ? "覆盖将写入当前草稿和待保存的排序，可能替换这些字段上的外部改动，包括 Agent 的保存。其他用户任务会保留。" : "未写入草稿。请先保留草稿内容，再重新加载。"];
    const files = diff?.files ?? [];
    if (files.length > 0) parts.push(`涉及的文件：${files.join("、")}`);
    return parts.join("\n");
  }
  function saveFailureOf(result) {
    if (result?.inconsistent || result?.keptExternal || result?.restoreFailed) {
      const reason = result.keptExternal ? "已保留外部修改" : "未能恢复原任务文件";
      return { kind: "inconsistent", locked: true, text: `${reason}，任务和配置可能不一致。请先复制草稿内容，再核对两份文件并重新加载。` };
    }
    if (result?.code === "config/invalid") {
      return { kind: "field", parameter: result.parameter ?? null, reason: result.reason ?? null, locked: false };
    }
    if (result?.code === "config/conflict" || result?.code === "config/externally-modified" || result?.code === "config/not-found" && result.parameter === "orders") {
      return { kind: "conflict", locked: false, ...result.diff ? { diff: result.diff } : {} };
    }
    if (result?.code === "config/not-found") {
      return { kind: "not-found", locked: false, actions: ["save-as"], text: "保存失败：配置已被删除" };
    }
    if (result?.code === "config/corrupted") {
      const cause = result.reason === "taskLabel-mismatch" ? "补充文件里的 taskLabel 与任务文件对不上" : result.reason === "syntax-error" ? `文件语法错误${result.detail ? `：${result.detail}` : ""}` : "配置或任务文件损坏";
      return { kind: "corrupted", reason: result.reason ?? null, locked: false, text: `保存失败：${cause}，请核对文件并重新加载工作区后重试` };
    }
    return { kind: "internal", locked: false, text: "保存失败" };
  }
  var ERROR_TEXT = Object.freeze({
    "label-taken": "这个名字已被 tasks.json 里的任务占用",
    empty: "不能为空",
    "not-string": "必须是字符串",
    "not-integer": "必须是整数",
    "not-boolean": "只能是布尔值",
    "not-string-array": "必须是字符串数组",
    "not-string-map": "每个键与值都必须是字符串",
    "invalid-env-lines": "请检查环境变量名，不能留空或重复。",
    invalid: "内容不合法",
    "shape": "configId 只能是小写字母、数字与连字符",
    "duplicate-config-id": "这个 configId 已被占用，请换一个",
    "retired-id": "这个 configId 已退役，不能再次使用",
    "orphan-record-exists": "还有未清理的运行记录在用这个 configId",
    "target-not-found": "全局设置里没有这个目标",
    "sdk-unavailable": "SDK 实例不可用，请重新选择运行环境或 SDK",
    "sdk-instance-profile-conflict": "SDK 实例与配置类型不符，请重新选择",
    "sdk-profile-not-found": "配置类型不可用，请重新选择",
    "invalid-orders": "配置顺序无效，请重新加载后再试",
    "confirm-required": "需要确认之后才执行"
  });
  function fieldErrorOf(saveError) {
    if (saveError === null || saveError === void 0) return null;
    if (saveError.kind === "field") {
      const reason = saveError.reason;
      const text3 = Object.hasOwn(ERROR_TEXT, reason) ? ERROR_TEXT[reason] : typeof reason === "string" && reason ? reason : "字段不合法";
      return { parameter: saveError.parameter, text: text3, locked: false };
    }
    return null;
  }
  var saveAsVisible = (state) => state.saveError?.actions?.includes("save-as") === true;
  var REBUILD_CONFIRM_TEXT = "任务文件 tasks.json 不存在。重建会按补充文件里的配置重新生成这个文件：只有 DSH 自己写的任务会被重建，你在 tasks.json 里手写的用户任务无法恢复，被删掉的用户任务也不会回来。确认重建吗？";
  function rebuildPromptOf(state) {
    if (state.tasksFileMissing !== true) return null;
    return { kind: "tasks-file-missing", text: REBUILD_CONFIRM_TEXT, actions: ["rebuild", "cancel"] };
  }
  function afterDuplicate(state, { config, base, revision }) {
    return {
      ...state,
      configs: [...state.configs, config],
      drafts: new Map(state.drafts).set(config.configId, draftOf(config)),
      base,
      revision,
      saveError: null
    };
  }
  var FORBIDDEN_ACTIONS = Object.freeze(["run", "restart", "open-log", "delete"]);

  // src/client-docker-servers.js
  var selectionOptions = (candidates, current) => {
    const list2 = [];
    for (const value of [...candidates, current]) {
      const text3 = typeof value === "string" ? value.trim() : "";
      if (text3 !== "" && list2.includes(text3) === false) list2.push(text3);
    }
    return list2;
  };
  var DOCKER_TARGET_TYPE = "docker";
  var WINDOWS_ENGINES = Object.freeze([
    { serverId: "wslc", type: "wslc", label: "WSLC" },
    { serverId: "local", type: "docker-local", label: "Docker Desktop" },
    { serverId: "docker-wsl", type: "docker-wsl", label: "WSL Docker" }
  ]);
  var SSH_AUTH_PASSWORD = "password";
  var SSH_AUTH_KEY = "key";
  var SSH_AUTH_AGENT = "agent";
  var SSH_AUTH_MODES = Object.freeze([SSH_AUTH_KEY, SSH_AUTH_PASSWORD, SSH_AUTH_AGENT]);
  var SSH_AUTH_LABELS = Object.freeze({
    [SSH_AUTH_PASSWORD]: "密码",
    [SSH_AUTH_KEY]: "密钥",
    [SSH_AUTH_AGENT]: "ssh-agent"
  });
  var SSH_PORT_DEFAULT = 22;
  var SSH_PORT_MIN = 1;
  var SSH_PORT_MAX = 65535;
  var FINGERPRINT_IDENTITY_KEYS = Object.freeze(["sshHost", "port", "username"]);
  var TEST_INVALIDATING_KEYS = Object.freeze(["auth", "sshHost", "port", "username", "password", "identityFile", "certificateFile"]);
  var SSH_AUTH_HINTS = Object.freeze({
    [SSH_AUTH_PASSWORD]: "密码由 DSH 宿主凭据服务保管；首次连接先核对主机指纹；保存后留空可复用。",
    [SSH_AUTH_KEY]: "私钥和证书须位于 DSH 所在主机。加密私钥请先用 ssh-agent 解锁。",
    [SSH_AUTH_AGENT]: "凭据来自 DSH 所在主机的 ssh-agent，主机由系统 OpenSSH 按已知主机校验。"
  });
  function sshAuthOf(server) {
    const auth = server?.auth;
    return SSH_AUTH_MODES.includes(auth) ? auth : SSH_AUTH_KEY;
  }
  function usesHostConfig(draft) {
    return sshAuthOf(draft) === SSH_AUTH_KEY && ["username", "port", "identityFile", "certificateFile"].every((field) => String(draft?.[field] ?? "").trim() === "");
  }
  function sshPortPayloadOf(text3) {
    const raw = String(text3 ?? "").trim();
    if (raw === "") return SSH_PORT_DEFAULT;
    const port = Number(raw);
    if (Number.isInteger(port) === false || port < SSH_PORT_MIN || port > SSH_PORT_MAX) return null;
    return port;
  }
  function dockerServersOf(reply) {
    if (reply?.ok !== true || Array.isArray(reply.servers) === false) return [];
    return reply.servers.filter((item) => item !== null && typeof item === "object" && typeof item.serverId === "string" && item.serverId.trim() !== "");
  }
  function dockerServerOptions(servers, current) {
    const candidates = (Array.isArray(servers) ? servers : []).filter((item) => item !== null && typeof item === "object" && typeof item.serverId === "string").map((item) => item.serverId);
    return selectionOptions(candidates, current);
  }
  function serverDetails(server) {
    const name = String(server.name ?? "").trim() || server.serverId;
    const host = server.transport === "ssh" ? String(server.sshHost ?? "").trim() : "";
    const address = server.username ? `${String(server.username).trim()}@${host}:${Number(server.port) || SSH_PORT_DEFAULT}` : host;
    return { name, detail: host ? `SSH ${address}` : "" };
  }
  function dockerServerLabelOf(server) {
    if (server === null || typeof server !== "object") return "";
    const { name, detail } = serverDetails(server);
    return detail ? `${name} · ${detail}` : name;
  }
  function dockerServerDraftOf(server) {
    const row = server !== null && typeof server === "object" ? server : {};
    return {
      name: typeof row.name === "string" ? row.name : "",
      auth: sshAuthOf(row),
      sshHost: typeof row.sshHost === "string" ? row.sshHost : "",
      port: typeof row.port === "number" ? String(row.port) : "",
      username: typeof row.username === "string" ? row.username : "",
      password: "",
      passwordConfigured: row.passwordConfigured === true,
      identityFile: typeof row.identityFile === "string" ? row.identityFile : "",
      certificateFile: typeof row.certificateFile === "string" ? row.certificateFile : "",
      hostFingerprint: typeof row.hostFingerprint === "string" ? row.hostFingerprint : ""
    };
  }
  function dockerServerPayloadOf(draft) {
    const name = String(draft?.name ?? "").trim();
    const sshHost = String(draft?.sshHost ?? "").trim();
    const auth = sshAuthOf(draft);
    if (usesHostConfig(draft)) return { name, transport: "ssh", sshHost };
    const server = { name, transport: "ssh", sshHost, auth, username: String(draft?.username ?? "").trim(), port: sshPortPayloadOf(draft?.port) ?? SSH_PORT_DEFAULT };
    if (auth === SSH_AUTH_PASSWORD) {
      const password = draft?.password;
      if (typeof password === "string" && password !== "") server.password = password;
      const fingerprint = String(draft?.hostFingerprint ?? "").trim();
      if (fingerprint !== "") server.hostFingerprint = fingerprint;
      return server;
    }
    if (auth !== SSH_AUTH_KEY) return server;
    const identityFile = String(draft?.identityFile ?? "").trim();
    if (identityFile !== "") server.identityFile = identityFile;
    const certificateFile = String(draft?.certificateFile ?? "").trim();
    if (certificateFile !== "") server.certificateFile = certificateFile;
    return server;
  }
  function dockerServerValidationOf(draft, { requireTrustedFingerprint = true } = {}) {
    const name = String(draft?.name ?? "").trim();
    if (name === "") return { ok: false, field: "name", text: "请先填写服务器名称" };
    const auth = sshAuthOf(draft);
    const sshHost = String(draft?.sshHost ?? "").trim();
    if (sshHost === "") return { ok: false, field: "sshHost", text: "请先填写主机名或 IP" };
    if (usesHostConfig(draft)) return { ok: true };
    if (sshPortPayloadOf(draft?.port) === null) return { ok: false, field: "port", text: `端口必须是 ${SSH_PORT_MIN} 到 ${SSH_PORT_MAX} 的整数` };
    if (String(draft?.username ?? "").trim() === "") return { ok: false, field: "username", text: "请先填写用户名" };
    if (auth === SSH_AUTH_PASSWORD) {
      const password = draft?.password;
      if ((typeof password !== "string" || password === "") && draft?.passwordConfigured !== true) return { ok: false, field: "password", text: "请先填写密码" };
      if (requireTrustedFingerprint === true && String(draft?.hostFingerprint ?? "").trim() === "") return { ok: false, field: "hostFingerprint", text: "请先测试连接并信任主机指纹" };
      return { ok: true };
    }
    if (auth === SSH_AUTH_KEY && String(draft.certificateFile ?? "").trim() && !String(draft.identityFile ?? "").trim()) return { ok: false, field: "identityFile", text: "使用证书时请填写配套的私钥路径" };
    return { ok: true };
  }
  var SSH_FAILURE_TEXT = Object.freeze({
    "host-key-changed": "主机指纹与已信任的不一致，连接已被拒绝。若确认服务器重装过，请删除该服务器后重新添加并核对新指纹",
    "ssh-auth-failed": "SSH 认证失败，请检查用户名、密码或密钥",
    "ssh-unreachable": "无法连到主机，请检查地址、端口与网络",
    "docker-missing": "远程主机上没有可用的 Docker，请先安装并启动 Docker",
    "credentials-unavailable": "宿主凭据服务不可用或没有已保存的密码，请重新填写密码后再测试",
    "invalid-password": "密码不合法",
    "host-key-unknown": "系统 OpenSSH 尚未信任该主机，请先在 DSH 所在主机手动 ssh 登录一次并确认指纹",
    "identity-file-unreadable": "私钥文件不可读，请确认它是 DSH 所在主机上的有效路径且当前用户有读取权限",
    "certificate-file-unreadable": "证书文件不可读，请确认它是 DSH 所在主机上的有效路径且当前用户有读取权限",
    "ssh-agent-unavailable": "ssh-agent 不可用，请先在 DSH 所在主机启动 ssh-agent 并用 ssh-add 加入密钥",
    "ssh-execution-unavailable": "SSH 已连接，请检查远端项目目录和权限。直连运行需要 Linux、Python 3.8 以上和可写的 /tmp",
    "invalid-ssh-host": "主机地址不合法",
    "invalid-port": "端口不合法",
    "invalid-username": "用户名不合法",
    "invalid-identity-file": "私钥路径不合法",
    "invalid-certificate-file": "证书路径不合法",
    "server-not-found": "所选 Docker 服务器不存在，请重新选择",
    "server-in-use": "Docker 服务器仍被目标引用或有任务正在使用，请先解除引用并停止相关任务"
  });
  function dockerServerFailureText(reply) {
    const field = reply?.field;
    if (field === "name") return "服务器名称不合法";
    if (field === "sshHost") return "主机名或 IP 不合法";
    if (field === "username") return "用户名不合法";
    if (field === "identityFile") return "请填写有效的私钥路径";
    if (field === "certificateFile") return "请填写有效的证书路径";
    const reason = typeof reply?.reason === "string" ? reply.reason.trim() : "";
    return SSH_FAILURE_TEXT[reason] ?? "Docker 服务器操作失败，请重试";
  }
  function dockerTargetPayloadOf(draft) {
    const payload = { type: DOCKER_TARGET_TYPE };
    for (const key of ["name", "serverId", "image", "ports", "volumes"]) {
      const value = draft?.[key];
      if (Array.isArray(value)) {
        if (value.length > 0) payload[key] = value;
        continue;
      }
      if (typeof value !== "string") continue;
      const text3 = value.trim();
      if (text3 !== "") payload[key] = text3;
    }
    return payload;
  }
  function environmentRow(h, { name, detail, icon, editorId, expanded, current = expanded, ...button }) {
    return h(
      "button",
      {
        ...button,
        type: "button",
        className: "rd-server-row",
        "aria-current": current ? "true" : void 0,
        "aria-expanded": expanded,
        "aria-controls": editorId
      },
      icon,
      h("span", { className: "rd-server-name" }, name),
      detail && h("span", { className: "rd-settings-tag" }, detail)
    );
  }
  function confirmEnvironmentRemoval(h, { prefix, kind, name, cancel, confirm }) {
    const dismiss = (event) => {
      const editor = event.currentTarget.closest(".rd-settings-editor");
      cancel();
      globalThis.queueMicrotask(() => editor?.querySelector(`[data-settings="${prefix}-remove"]`)?.focus());
    };
    return h(
      "div",
      {
        key: "confirm",
        className: "rd-server-actions rd-server-confirm",
        role: "alertdialog",
        "aria-label": `删除${kind} ${name}`,
        onKeyDown: (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            dismiss(event);
          }
        }
      },
      h("span", null, `确认删除${kind}「${name}」？`),
      h("button", { type: "button", className: "rd-button", autoFocus: true, "data-settings": `${prefix}-cancel-remove`, onClick: dismiss }, "取消"),
      h("button", { type: "button", className: "rd-button", "data-settings": `${prefix}-confirm-remove`, onClick: confirm }, "确认删除")
    );
  }
  function createDockerServers({ h, hooks, request, toolIcon }) {
    const { useState, useCallback, useRef } = hooks;
    const field = (key, label, value, onChange, options = {}) => h("label", { key, className: "rd-field", title: options.title ?? "" }, [
      h("span", { key: "label", className: "rd-field-label" }, label),
      h("input", {
        key: "input",
        className: "rd-input",
        value,
        type: options.inputType,
        inputMode: options.inputMode,
        placeholder: options.placeholder ?? "",
        disabled: options.disabled ?? false,
        "data-settings": options.dataSettings,
        onChange: (event) => onChange(event.target.value)
      })
    ]);
    const ownServersOf = (reply) => Array.isArray(reply?.servers) ? dockerServersOf(reply) : null;
    return function DockerServersManager({ servers: initialServers = [], selectedId = "", direct = false, onClose, onChanged, onSaved }) {
      const initial = Array.isArray(initialServers) ? initialServers : [];
      const visible = (items) => direct ? items.filter((item) => item.transport === "ssh") : items;
      const choices = visible(initial);
      const [servers, setServers] = useState(initial);
      const [selected, setSelected] = useState(
        choices.some((item) => item.serverId === selectedId) ? selectedId : choices[0]?.serverId ?? ""
      );
      const [draft, setDraft] = useState(() => dockerServerDraftOf(initial.find((item) => item.serverId === selected)));
      const [editorOpen, setEditorOpen] = useState(false);
      const [focusTick, setFocusTick] = useState(0);
      const editorRef = useRef(null);
      const openerRef = useRef(null);
      const [testState, setTestState] = useState(null);
      const [confirmRemove, setConfirmRemove] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      hooks.useEffect(() => {
        setServers(initial);
      }, [initialServers]);
      hooks.useEffect(() => {
        if (editorOpen) {
          const editor = editorRef.current;
          if (editor === null) return;
          const first = editor.querySelector("input:not([disabled]), select:not([disabled]), textarea:not([disabled])");
          const title = editor.querySelector(".rd-settings-editor__title");
          (first ?? title ?? editor).focus();
          return;
        }
        const opener = openerRef.current;
        openerRef.current = null;
        if (opener?.isConnected) opener.focus();
      }, [editorOpen, focusTick]);
      const [asEnvironment, setAsEnvironment] = useState(() => direct === true && initial.find((item) => item.serverId === selected)?.asEnvironment === true);
      const builtin = direct === false && selected === "local";
      const locked = builtin || selected !== "";
      const reset = (serverId) => {
        const found = servers.find((item) => item.serverId === serverId);
        setConfirmRemove(false);
        setSelected(serverId);
        setDraft(dockerServerDraftOf(found));
        setAsEnvironment(direct === true && found?.asEnvironment === true);
        setTestState(null);
        setError(null);
      };
      const pick = (serverId, opener = globalThis.document?.activeElement ?? null) => {
        openerRef.current = opener;
        reset(serverId);
        setFocusTick((previous) => previous + 1);
        setEditorOpen(true);
        if (!direct) onChanged?.(servers, serverId);
      };
      const openNew = (opener = globalThis.document?.activeElement ?? null) => {
        openerRef.current = opener;
        reset("");
        setFocusTick((previous) => previous + 1);
        setEditorOpen(true);
      };
      const closeEditor = () => {
        setConfirmRemove(false);
        setTestState(null);
        setError(null);
        if (direct) reset(selected !== "" ? selected : visible(servers)[0]?.serverId ?? "");
        setEditorOpen(false);
      };
      const submit = useCallback(async (run) => {
        setBusy(true);
        try {
          await run();
        } catch {
          setError("操作失败，请检查网络或 DSH 服务后重试");
        } finally {
          setBusy(false);
        }
      }, []);
      const edit = useCallback((patch) => {
        setConfirmRemove(false);
        setDraft((previous) => {
          const identityChanged = FINGERPRINT_IDENTITY_KEYS.some((key) => patch[key] !== void 0 && patch[key] !== previous[key]);
          const next = { ...previous, ...patch };
          if (identityChanged) next.hostFingerprint = "";
          return next;
        });
        if (TEST_INVALIDATING_KEYS.some((key) => patch[key] !== void 0)) setTestState(null);
        setError(null);
      }, []);
      const switchAuth = useCallback((value) => {
        edit({ auth: value, password: "", identityFile: "", certificateFile: "", hostFingerprint: "" });
      }, [edit]);
      const testConnection = useCallback(() => submit(async () => {
        const valid = dockerServerValidationOf(draft, { requireTrustedFingerprint: false });
        if (valid.ok !== true) {
          setError(valid.text);
          return;
        }
        const reply = await request("/docker-servers/test", {
          method: "POST",
          body: JSON.stringify(direct === true ? { server: dockerServerPayloadOf(draft), direct: true } : { server: dockerServerPayloadOf(draft) })
        });
        if (reply?.ok === true) {
          setTestState({ stage: "ok", version: direct === true ? "" : String(reply.version ?? "") });
          return;
        }
        if (reply?.reason === "host-key-changed") setDraft((previous) => ({ ...previous, hostFingerprint: "" }));
        setTestState(reply?.reason === "host-key-untrusted" ? { stage: "untrusted", fingerprint: String(reply.hostFingerprint ?? "") } : { stage: "failed", text: dockerServerFailureText(reply) });
      }), [request, draft, direct, submit]);
      const trustFingerprint = useCallback(() => {
        const fingerprint = testState?.stage === "untrusted" ? testState.fingerprint : "";
        if (fingerprint === "") return;
        setDraft((previous) => ({ ...previous, hostFingerprint: fingerprint }));
        setTestState({ stage: "trusted", fingerprint });
      }, [testState]);
      const save = useCallback(() => submit(async () => {
        const valid = dockerServerValidationOf(draft);
        if (valid.ok !== true) {
          setError(valid.text);
          return;
        }
        const server = dockerServerPayloadOf(draft);
        const saved = await request("/docker-servers", { method: "POST", body: JSON.stringify(direct === true ? { server, asEnvironment } : { server }) });
        if (saved?.ok !== true) {
          setError(dockerServerFailureText(saved));
          return;
        }
        const list2 = ownServersOf(saved);
        if (list2 === null) {
          setError("服务器列表未返回，请重新打开管理器加载");
          return;
        }
        setServers(list2);
        const savedId = typeof saved.serverId === "string" && saved.serverId !== "" ? saved.serverId : selected || list2[0]?.serverId || "";
        const found = list2.find((item) => item.serverId === savedId);
        setSelected(savedId);
        if (found === void 0) {
          setDraft(dockerServerDraftOf({
            ...server,
            password: "",
            passwordConfigured: draft.passwordConfigured === true || server.password !== void 0,
            hostFingerprint: ""
          }));
          setTestState(null);
        } else {
          setDraft(dockerServerDraftOf(found));
          setError(null);
        }
        onChanged?.(list2, savedId);
        onSaved?.(savedId);
      }), [request, draft, selected, submit, onChanged, onSaved, asEnvironment, direct]);
      const remove = useCallback(() => submit(async () => {
        if (selected === "") return;
        const reply = await request(`/docker-servers?serverId=${encodeURIComponent(selected)}`, { method: "DELETE" });
        if (reply?.ok !== true) {
          setError(dockerServerFailureText(reply));
          return;
        }
        const list2 = ownServersOf(reply);
        if (list2 === null) {
          setError("服务器列表未返回，请重新打开管理器加载");
          return;
        }
        setServers(list2);
        setSelected("");
        setAsEnvironment(false);
        setDraft(dockerServerDraftOf(null));
        setTestState(null);
        setError(null);
        openerRef.current = null;
        setEditorOpen(false);
        onChanged?.(list2, "");
      }), [request, selected, submit, onChanged]);
      const listed = visible(servers);
      const rows = listed.length === 0 ? h("div", { key: "empty", className: "rd-empty", "data-settings": "docker-servers-empty" }, direct ? "还没有 SSH 连接" : "还没有 Docker 服务器") : h(
        "ul",
        { key: "rows", className: "rd-settings-list rd-server-list", "data-settings": "docker-servers-list" },
        listed.map((item) => h(
          "li",
          { key: item.serverId, "data-docker-server-id": item.serverId },
          environmentRow(h, {
            ...serverDetails(item),
            icon: toolIcon?.("console"),
            disabled: busy,
            "data-settings": `docker-server-${item.serverId}`,
            expanded: editorOpen && selected === item.serverId,
            editorId: "rd-docker-server-editor",
            onClick: (event) => pick(item.serverId, event.currentTarget)
          })
        ))
      );
      const systemHost = locked && !builtin && usesHostConfig(draft);
      const savedName = listed.find((item) => item.serverId === selected)?.name;
      const authSelect = builtin ? null : h("label", { key: "auth", className: "rd-field" }, [
        h("span", { key: "label", className: "rd-field-label" }, "认证方式"),
        h("select", {
          key: "select",
          className: "rd-input",
          value: draft.auth,
          disabled: locked || busy,
          "data-settings": "docker-server-auth",
          onChange: (event) => switchAuth(event.target.value)
        }, SSH_AUTH_MODES.map((mode) => h("option", { key: mode, value: mode }, SSH_AUTH_LABELS[mode])))
      ]);
      const connectFields = builtin ? [] : [
        field("sshHost", "主机名或 IP", draft.sshHost, (value) => edit({ sshHost: value }), {
          placeholder: "如 build.example.com",
          disabled: locked || busy,
          dataSettings: "docker-server-ssh-host"
        })
      ];
      if (!builtin && !systemHost) {
        connectFields.push(
          field("port", "端口", draft.port, (value) => edit({ port: value }), { placeholder: usesHostConfig(draft) ? "使用 SSH 配置" : `默认 ${SSH_PORT_DEFAULT}`, inputMode: "numeric", disabled: locked || busy, dataSettings: "docker-server-port" }),
          field("username", "用户名", draft.username, (value) => edit({ username: value }), { placeholder: usesHostConfig(draft) ? "留空使用 SSH 配置" : "登录用户名", disabled: locked || busy, dataSettings: "docker-server-username" })
        );
      }
      if (draft.auth === SSH_AUTH_PASSWORD) {
        connectFields.push(field("password", "密码", draft.password, (value) => edit({ password: value }), {
          inputType: "password",
          placeholder: draft.passwordConfigured ? "留空复用已保存的密码" : "",
          disabled: busy,
          dataSettings: "docker-server-password"
        }));
      }
      if (!builtin && !systemHost && draft.auth === SSH_AUTH_KEY) {
        connectFields.push(
          field("identityFile", "私钥路径（可选）", draft.identityFile, (value) => edit({ identityFile: value }), { placeholder: "留空使用默认密钥", disabled: busy, dataSettings: "docker-server-identity-file" }),
          field("certificateFile", "证书路径（可选）", draft.certificateFile, (value) => edit({ certificateFile: value }), { placeholder: "如 ~/.ssh/id_ed25519-cert.pub", disabled: busy, dataSettings: "docker-server-certificate-file" })
        );
      }
      const testStatus = testState === null ? null : testState.stage === "ok" ? h("div", { key: "test-ok", className: "rd-settings-hint", "data-settings": "docker-server-test-ok" }, direct === true ? "SSH 已连接" : `连接成功 · Docker ${testState.version}`) : testState.stage === "untrusted" ? h("div", { key: "test-untrusted", className: "rd-warn", role: "alert", "data-settings": "docker-server-untrusted" }, [
        h("div", { key: "text" }, "首次连接，请核对主机指纹与服务器端一致后再信任："),
        h("div", { key: "fingerprint", className: "rd-settings-tag", "data-settings": "docker-server-fingerprint" }, testState.fingerprint),
        h("button", { key: "trust", type: "button", className: "rd-button", disabled: busy, "data-settings": "docker-server-trust", onClick: trustFingerprint }, "信任指纹")
      ]) : testState.stage === "trusted" ? h("div", { key: "test-trusted", className: "rd-settings-hint", "data-settings": "docker-server-trusted" }, `已信任指纹 ${testState.fingerprint}，请再次「测试连接」确认后保存`) : h("div", { key: "test-failed", className: "rd-warn", role: "alert", "data-settings": "docker-server-test-error" }, testState.text);
      const editorTitle = builtin ? "本机连接" : selected !== "" ? "编辑连接" : "新建连接";
      return h("div", { className: "rd-settings-management", "data-settings": "docker-servers" }, [
        h("section", { key: "list", className: "rd-settings-column rd-settings-card" }, [
          h("div", { key: "head", className: "rd-settings-section-head" }, [
            h("div", { key: "heading", className: "rd-settings-heading" }, [
              h("h3", { key: "title", tabIndex: -1, className: "rd-settings-title" }, direct === true ? "SSH 连接" : "Docker 服务器"),
              h("span", { key: "count", className: "rd-settings-count" }, `${listed.length} 项`)
            ]),
            h("div", { key: "actions", className: "rd-settings-toolbar" }, [
              direct === false ? h("button", {
                key: "close-manager",
                type: "button",
                className: "rd-button",
                disabled: busy,
                "data-settings": "docker-manager-close",
                onClick: () => onClose?.()
              }, "关闭") : null,
              h("button", {
                key: "new",
                type: "button",
                className: editorOpen ? "rd-button" : "rd-button rd-button-primary",
                disabled: busy,
                "data-settings": "docker-server-new",
                "aria-expanded": editorOpen && selected === "",
                "aria-controls": "rd-docker-server-editor",
                onClick: (event) => openNew(event.currentTarget)
              }, toolIcon?.("add") ?? "+", direct === true ? "新增连接" : "新增服务器")
            ])
          ]),
          rows
        ]),
        h("section", {
          key: "form",
          id: "rd-docker-server-editor",
          ref: editorRef,
          tabIndex: -1,
          className: "rd-settings-column rd-settings-editor",
          "data-settings": "docker-server-editor",
          "aria-label": editorTitle,
          hidden: editorOpen === false
        }, [
          h("div", { key: "head", className: "rd-settings-editor__head" }, [
            h("h3", { key: "title", tabIndex: -1, className: "rd-settings-editor__title" }, editorTitle),
            h("button", {
              key: "close",
              type: "button",
              className: "rd-icon-button",
              title: "关闭连接编辑",
              "aria-label": "关闭连接编辑",
              disabled: busy,
              "data-settings": "docker-server-editor-close",
              "aria-controls": "rd-docker-server-editor",
              onClick: closeEditor
            }, toolIcon?.("close") ?? "关闭")
          ]),
          h("div", { key: "fields", className: "rd-server-fields", "data-auth": draft.auth }, [
            field("name", "名称", draft.name, (value) => edit({ name: value }), { placeholder: "如 研发引擎", disabled: builtin || busy, dataSettings: "docker-server-name" }),
            authSelect,
            ...connectFields
          ]),
          h("div", { key: "note", className: "rd-settings-hint" }, builtin ? "本机连接由系统提供，不能编辑或删除。" : systemHost ? "使用系统 SSH 配置和默认密钥。" : SSH_AUTH_HINTS[draft.auth]),
          // 连接即运行环境:勾选后可在任务/配置里直接选它,不勾只能作为 Docker 环境的承载连接
          direct === true ? h("label", { key: "as-environment", className: "rd-switch rd-server-switch", title: "开启后可在任务中直接选择该连接，关闭时只能用于 Docker 环境" }, [
            h("input", {
              key: "check",
              type: "checkbox",
              role: "switch",
              checked: asEnvironment,
              disabled: busy,
              "data-settings": "docker-server-as-environment",
              onChange: (event) => {
                setConfirmRemove(false);
                setAsEnvironment(event.target.checked);
              }
            }),
            h("span", { key: "track", className: "rd-switch__track" }, h("span", { className: "rd-switch__thumb" })),
            h("span", { key: "text", className: "rd-switch__label" }, "作为运行目标")
          ]) : null,
          testStatus,
          error === null ? null : h("div", { key: "error", className: "rd-warn", role: "alert", "data-settings": "docker-server-error" }, error),
          confirmRemove ? confirmEnvironmentRemoval(h, {
            prefix: "docker-server",
            kind: "连接",
            name: savedName,
            cancel: () => setConfirmRemove(false),
            confirm: () => {
              setConfirmRemove(false);
              void remove();
            }
          }) : h("div", { key: "actions", className: "rd-server-actions" }, [
            h("button", { key: "remove", type: "button", className: "rd-button rd-delete", hidden: !savedName || builtin, disabled: busy || builtin || !savedName, "data-settings": "docker-server-remove", onClick: () => setConfirmRemove(true) }, toolIcon?.("trash"), "删除"),
            h("button", { key: "test", type: "button", className: "rd-button", disabled: busy || builtin, "data-settings": "docker-server-test", onClick: () => void testConnection() }, "测试连接"),
            h("button", { key: "cancel", type: "button", className: "rd-button", disabled: busy, "data-settings": "docker-server-close", onClick: closeEditor }, "取消"),
            h("button", { key: "save", type: "button", className: "rd-button rd-button-primary", disabled: busy || builtin, "data-settings": "docker-server-save", onClick: () => void save() }, "保存")
          ])
        ])
      ]);
    };
  }

  // src/lib/order.mjs
  var ORDER_STEP = 1e3;
  var SAFE_MIN = Number.MIN_SAFE_INTEGER;
  var SAFE_MAX = Number.MAX_SAFE_INTEGER;
  var isSafeInt = (value) => Number.isInteger(value) && value >= SAFE_MIN && value <= SAFE_MAX;
  function buildUnits({ configs, groups }) {
    const byGroup = new Map(groups.map((group) => [normalizeName(group.name), []]));
    const ungrouped = [];
    for (const config of configs) {
      const members = byGroup.get(normalizeName(config.group));
      if (members) members.push(config);
      else ungrouped.push(config);
    }
    const units = [];
    for (const config of ungrouped) {
      units.push({ kind: "config", key: config.order, config, group: null });
    }
    for (const group of groups) {
      const name = group.name;
      const members = byGroup.get(normalizeName(name));
      const key = members.length > 0 ? Math.min(...members.map((m) => m.order)) : group.lastOrder;
      units.push({ kind: "group", key, name, members, group });
    }
    return sortUnits(units);
  }
  function sortUnits(units) {
    return [...units].sort((a, b) => {
      const aEmpty = a.kind === "group" && a.members.length === 0 && a.group.lastOrder === null;
      const bEmpty = b.kind === "group" && b.members.length === 0 && b.group.lastOrder === null;
      if (aEmpty !== bEmpty) return aEmpty ? -1 : 1;
      if (aEmpty && bEmpty) {
        const ca = a.group.createdSeq ?? 0;
        const cb = b.group.createdSeq ?? 0;
        if (ca !== cb) return ca - cb;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      }
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === "config" ? -1 : 1;
      if (a.kind === "config") return a.config.configId < b.config.configId ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }
  function unitsAreSpaced(units) {
    let prev = null;
    for (const unit of units) {
      if (prev !== null) {
        if (!isSafeInt(unit.key)) return false;
        if (unit.key - prev <= 1) return false;
      } else if (!isSafeInt(unit.key)) return false;
      prev = unit.key;
    }
    return true;
  }
  function renumberAll(units) {
    const configOrder = /* @__PURE__ */ new Map();
    const groupOrder = /* @__PURE__ */ new Map();
    let index = 0;
    for (const unit of units) {
      if (unit.kind === "config") configOrder.set(unit.config.configId, index++ * ORDER_STEP);
      else if (unit.members.length === 0) groupOrder.set(unit.name, index++ * ORDER_STEP);
      else {
        const members = [...unit.members].sort((a, b) => a.order - b.order || a.configId.localeCompare(b.configId, "zh-Hans-CN"));
        for (const member of members) configOrder.set(member.configId, index++ * ORDER_STEP);
      }
    }
    return { configOrder, groupOrder };
  }
  function spreadInRange(lo, hi, count) {
    const span = hi - lo;
    if (count <= 0) return [];
    if (!isSafeInt(lo) || !isSafeInt(hi) || span <= count) return null;
    if (span < count * 2) return null;
    const step = Math.floor(span / (count + 1));
    if (step < 1) return null;
    const out = [];
    for (let i = 1; i <= count; i += 1) out.push(lo + step * i);
    return out;
  }
  function midpointKey(a, b) {
    if (!isSafeInt(a) || !isSafeInt(b)) return null;
    if (b - a <= 1) return null;
    return Math.floor((a + b) / 2);
  }
  function spreadInsideGroup({ units, groupName, memberCount }) {
    const index = units.findIndex((u) => u.kind === "group" && textsEqual(u.name, groupName));
    if (index < 0) return { ok: false, reason: "group-not-found" };
    const unit = units[index];
    const prev = index > 0 ? units[index - 1].key : null;
    const next = index + 1 < units.length ? units[index + 1].key : null;
    const center = unit.members.length === 0 ? unit.group.lastOrder ?? 0 : unit.key;
    const lo = prev !== null ? prev : center - ORDER_STEP * (memberCount + 1);
    const hi = next !== null ? next : center + ORDER_STEP * (memberCount + 1);
    const orders = spreadInRange(lo, hi, memberCount);
    if (orders === null) return { ok: false, reason: "range-too-tight" };
    return { ok: true, orders, index };
  }
  function shiftGroup({ unit, newKey }) {
    const oldKey = unit.key;
    const delta = newKey - oldKey;
    return unit.members.map((member) => ({ configId: member.configId, order: member.order + delta }));
  }
  function keyAtSeriesEnd({ units, atStart }) {
    if (units.length === 0) return 0;
    const edge = atStart ? units[0].key : units[units.length - 1].key;
    const next = atStart ? edge - ORDER_STEP : edge + ORDER_STEP;
    return isSafeInt(next) ? next : null;
  }
  function applyOrderBatch({ configs, groups }, { orders, groupOrders = [] }) {
    const wanted = new Map(orders.map((item) => [item.configId, item]));
    const moved = /* @__PURE__ */ new Set();
    const nextConfigs = configs.map((item) => {
      const patch = wanted.get(item.configId);
      if (!patch) return item;
      const next = { ...item, order: patch.order };
      if (patch.group !== void 0 && !textsEqual(patch.group, item.group)) {
        moved.add(normalizeName(item.group));
        moved.add(normalizeName(patch.group));
        if (patch.group === null) delete next.group;
        else next.group = patch.group;
      }
      return next;
    });
    const positions = new Map(groupOrders.map((item) => [normalizeName(item.name), item.lastOrder]));
    const nextGroups = groups.map((group) => {
      const name = normalizeName(group.name);
      if (positions.has(name)) return { ...group, lastOrder: positions.get(name) };
      if (!moved.has(name)) return group;
      const belongs = (item) => normalizeName(item.group) === name;
      const current = nextConfigs.filter(belongs);
      const members = current.length ? current : configs.filter(belongs);
      return { ...group, lastOrder: Math.min(...members.map((item) => item.order)) };
    });
    return { configs: nextConfigs, groups: nextGroups };
  }

  // src/model/readiness.js
  var DEFAULT_READINESS_TIMEOUT_MS = 30 * 1e3;
  var MAX_READINESS_TIMEOUT_MS = 5 * 60 * 1e3;
  var MAX_READINESS_TEXT_UNITS = 1024;
  var MAX_READINESS_URL_UNITS = 2048;
  var fields = { log: "text", tcp: "port", http: "url" };
  var validPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
  var invalid = (field, reason) => ({ ok: false, field, reason });
  function loopbackUrl(url) {
    if (typeof url !== "string" || url.length > MAX_READINESS_URL_UNITS || /[\s\x00-\x1f\x7f\\?#]/u.test(url)) return false;
    const address = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]+))?(?:\/|$)/i.exec(url);
    return address !== null && (!address[1] || validPort(Number(address[1]))) && URL.canParse(url);
  }
  function validateReadiness(input) {
    if (input == null) return { ok: true, value: null };
    if (typeof input !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
      return invalid("readiness", "就绪条件必须是对象或 null");
    }
    const { kind } = input;
    if (typeof kind !== "string" || !Object.hasOwn(fields, kind)) return invalid("readiness.kind", "就绪条件只支持 log、tcp 或 http");
    const field = fields[kind];
    const extra = Object.keys(input).find((key) => !["kind", field, "timeoutMs"].includes(key));
    if (extra !== void 0) return invalid(`readiness.${extra}`, `就绪条件 ${kind} 不支持字段 ${extra}`);
    const value = { kind, [field]: input[field] };
    if (kind === "log" && (typeof value.text !== "string" || !value.text.trim() || value.text.length > MAX_READINESS_TEXT_UNITS)) {
      return invalid("readiness.text", `日志关键字须为非空文本，最多 ${MAX_READINESS_TEXT_UNITS} 个 UTF-16 单元`);
    }
    if (kind === "tcp" && !validPort(value.port)) return invalid("readiness.port", "TCP 端口必须为 1 到 65535 的整数");
    if (kind === "http" && !loopbackUrl(value.url)) {
      return invalid("readiness.url", `仅支持 localhost、127.0.0.1 或 [::1] 的 http:// 地址，不带凭据、查询或片段，最多 ${MAX_READINESS_URL_UNITS} 个 UTF-16 单元`);
    }
    if (Object.hasOwn(input, "timeoutMs")) {
      const { timeoutMs } = input;
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_READINESS_TIMEOUT_MS) {
        return invalid("readiness.timeoutMs", `就绪超时必须为不超过 ${MAX_READINESS_TIMEOUT_MS} 的正整数（毫秒）`);
      }
      value.timeoutMs = timeoutMs;
    }
    return { ok: true, value };
  }

  // src/client-editor.js
  var PACKAGE_NAME = "@mzzsfy/dsh-run-dashboard";
  var STYLE_ID = "rd-editor-style";
  var OVERLAY_ATTR = "data-dsh-run-dashboard-editor";
  var CSS = `
/* 颜色槽位跟随宿主主题。 */
.rd-editor-overlay, .rd-editor-overlay * {
  --rd-bg-panel: var(--dsw-alias-bg-layer-1);
  --rd-bg-subtle: var(--dsw-alias-bg-layer-2);
  --rd-bg-hover: var(--dsw-alias-interactive-bg-hover);
  --rd-bg-selected: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  --rd-line: var(--dsw-alias-border-l2);
  --rd-line-soft: var(--dsw-alias-border-l1);
  --rd-text: var(--dsw-alias-label-primary);
  --rd-text-2: var(--dsw-alias-label-secondary);
  --rd-text-3: var(--dsw-alias-label-tertiary);
  --rd-accent: var(--dsw-alias-brand-primary);
  --rd-err: var(--dsw-alias-state-error-primary);
  --rd-warn: var(--dsw-alias-state-warn-primary);
  --rd-shadow-overlay: var(--dsw-shadow-lv3);
}
.rd-editor-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent);
}
.rd-editor, .rd-editor *, .rd-editor *::before, .rd-editor *::after { box-sizing: border-box; }
.rd-editor {
  position: relative;
  display: flex;
  width: min(920px, calc(100vw - 32px));
  height: min(680px, calc(100vh - 32px));
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  box-shadow: var(--rd-shadow-overlay);
  overflow: hidden;
  font-size: 13px;
  line-height: 20px;
}
.rd-editor__left {
  width: clamp(218px, 27%, 252px);
  flex: 0 0 auto;
  border-right: 1px solid var(--rd-line);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  background: var(--dsw-alias-bg-module-platform);
  overflow-x: hidden;
  gap: 2px;
}
.rd-editor__right {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}
.rd-editor__head {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 52px;
  padding: 0 8px 0 16px;
  position: sticky;
  top: 0;
  z-index: 3;
  background: inherit;
  margin-bottom: 6px;
  border-bottom: 1px solid var(--rd-line);
  flex: 0 0 auto;
}
.rd-editor__title { font-weight: 600; font-size: 14px; flex: 1 1 auto; }
.rd-editor__group { padding: 6px 10px 2px; font-size: 11px; font-weight: 500; color: var(--rd-text-3); }
.rd-editor__config-search {
  position: sticky;
  top: 52px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0 8px 4px;
  padding: 2px 0 4px;
  background: var(--dsw-alias-bg-module-platform);
}
.rd-editor__config-search-input { flex: 1 1 auto; }
.rd-editor__config-search-input::-webkit-search-cancel-button { display: none; }
.rd-editor__config-search-clear {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--rd-text-3);
  cursor: pointer;
}
.rd-editor__config-search-clear:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-editor__config-search-clear:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: 0; }
.rd-editor__config-search-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 12px;
  color: var(--rd-text-3);
  font-size: 12px;
  text-align: center;
}
.rd-editor__row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  flex-shrink: 0;
  padding: 0 8px;
  margin-inline: 8px;
  cursor: pointer;
  border: none;
  background: transparent;
  text-align: left;
  min-width: 0;
  color: inherit;
  font: inherit;
  border-radius: var(--dsw-radius-sm);
}
.rd-editor__row:not(.rd-editor__row--selected):hover { background: var(--rd-bg-hover); }
.rd-editor__row--selected { background: var(--rd-bg-selected); font-weight: 600; box-shadow: inset 2px 0 var(--rd-accent); }
.rd-editor__row:not([draggable=true]) .rd-editor__drag-handle { visibility: hidden; }
.rd-editor__row .rd-editor__row-label { height: 100%; }
.rd-editor__row--hidden .rd-editor__row-label { color: var(--rd-text-2); font-style: italic; }
.rd-editor__hidden { display: flex; color: var(--rd-text-2); }
.rd-editor__drag-handle { display: grid; align-items: center; flex: 0 0 12px; height: 16px; color: var(--rd-text-3); cursor: grab; }
.rd-editor__drag-handle::before {
  content: '';
  height: 2px;
  border-radius: 999px;
  background: currentColor;
  box-shadow: 0 -4px currentColor, 0 4px currentColor;
}
.rd-editor__row:hover .rd-editor__drag-handle { color: var(--rd-text-2); }
.rd-editor__drag-handle:active { cursor: grabbing; }
.rd-editor__row-label { border: 0; background: none; padding: 0; font: inherit; color: inherit; text-align: left; min-width: 0; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.rd-editor__detail-head { display: flex; align-items: center; gap: 4px; padding: 0 16px 0 20px; height: 52px; position: sticky; top: 0; z-index: 2; background: var(--rd-bg-panel); border-bottom: 1px solid var(--rd-line); }
.rd-editor__detail-title { font-weight: 600; font-size: 16px; flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-editor :is(.rd-editor__head,.rd-editor__detail-head) .rd-icon-button { display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); cursor: pointer; background: transparent; color: var(--rd-text-2); font: inherit; line-height: 1; flex: none; }
.rd-editor .rd-icon-button:enabled:is(:hover,[aria-expanded=true]) { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-editor .rd-icon-button:disabled { opacity: .4; cursor: not-allowed; }
.rd-editor .rd-icon-button[data-editor-action=delete]:enabled:hover { color: var(--rd-err); background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-editor__more svg { stroke-width: 2.5; }
.rd-editor :is(button,summary):focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-editor__more-menu { position: absolute; right: 52px; top: 44px; z-index: 2; min-width: 132px; padding: 4px; display: flex; flex-direction: column; background: var(--rd-bg-panel); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); box-shadow: var(--rd-shadow-overlay); }
.rd-editor__head .rd-editor__more-menu { right: 8px; width: min(156px, calc(100% - 16px)); max-height: calc(100dvh - 96px); overflow-y: auto; }
.rd-editor__more-menu button { display: flex; align-items: center; gap: 8px; min-height: 32px; text-align: left; padding: 6px 8px; font: inherit; border: 0; background: transparent; color: var(--rd-text); cursor: pointer; border-radius: var(--dsw-radius-sm); }
.rd-editor__more-menu button:enabled:is(:hover,:focus-visible) { background: var(--rd-bg-hover); }
.rd-editor__more-menu button:disabled { opacity: .45; cursor: not-allowed; }
.rd-editor__more-menu [data-action=delete] { color: var(--rd-err); margin-top: 4px; border-top: 1px solid var(--rd-line); }
.rd-editor__shade { position: absolute; inset: 0; z-index: 4; display: grid; place-items: center; background: color-mix(in srgb, var(--rd-text) 20%, transparent); padding: 16px; }
.rd-editor__delete { display: grid; gap: 12px; width: min(360px, 100%); max-height: 100%; overflow: auto; min-width: 0; padding: 20px; background: var(--rd-bg-panel); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); box-shadow: var(--rd-shadow-overlay); overflow-wrap: anywhere; }
.rd-editor__delete strong { font-size: 16px; }
.rd-editor__delete.rd-editor__leave { width: min(420px, 100%); }
.rd-editor__leave .rd-editor__discard { color: var(--rd-err); border-color: transparent; }
.rd-editor__leave .rd-editor__discard:hover:enabled { background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-editor__delete .rd-editor-close-confirm:enabled, .rd-editor__delete .rd-editor-close-confirm:hover:enabled { background: var(--rd-err); color: var(--dsw-alias-bg-base); border-color: transparent; }
.rd-editor__delete #rd-delete-note { color: var(--rd-text-2); }
.rd-editor__delete .rd-button { min-height: 32px; padding-inline: 14px; }
.rd-editor__delete [data-role=editor-delete-confirm] { color: var(--rd-err); border-color: currentColor; }
.rd-editor__delete [data-role=editor-delete-confirm]:hover:enabled { background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-editor__section { padding: 16px 20px; border-bottom: 1px solid var(--rd-line); }
.rd-editor__section-title { font-weight: 600; font-size: 14px; margin-bottom: 8px; color: var(--rd-text); }
.rd-editor__field { display: flex; flex-direction: column; gap: 4px; margin: 0; }
.rd-editor__field-label { font-size: 13px; color: var(--rd-text); }
.rd-editor__field-help { font-size: 12px; color: var(--rd-text-2); line-height: 18px; }
.rd-editor__section:not([data-section=task]) > .rd-editor__field { margin-top: 12px; }
.rd-editor__section[data-section=task] { display: grid; gap: 12px; grid-template-columns: minmax(0,1fr); }
.rd-editor__section[data-section=task] > .rd-editor__field-help { margin-top: -8px; }
.rd-editor__input, .rd-editor__textarea, .rd-editor__select {
  font: inherit;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
}
.rd-editor__textarea { resize: vertical; font-family: var(--ds-font-family-code); }
.rd-editor__input:focus-visible, .rd-editor__textarea:focus-visible, .rd-editor__select:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  border-color: var(--rd-accent);
}
.rd-editor__field--invalid:not(.rd-editor__env) .rd-editor__input,
.rd-editor__env [aria-invalid=true],
.rd-editor__field--invalid .rd-editor__textarea,
.rd-editor__field--invalid .rd-editor__select { border-color: var(--rd-err); }
.rd-editor__field-error { color: var(--rd-text); font-size: 12px; line-height: 18px; border-inline-start: 2px solid var(--rd-err); padding-inline-start: 8px; }
.rd-editor__env-head, .rd-editor__env-add { display: flex; align-items: center; gap: 4px; }
.rd-editor__env-head { justify-content: space-between; }
.rd-editor__env-mode, .rd-editor__env-add { padding: 0 4px; background: transparent; color: var(--rd-accent); border: 0; font: inherit; min-height: 26px; border-radius: var(--dsw-radius-sm); cursor: pointer; }
.rd-editor__env :is(button:hover:enabled,button:focus-visible) { background: var(--rd-bg-hover); }
.rd-editor__env button:disabled { opacity: .5; cursor: not-allowed; }
.rd-editor__env-row { display: grid; grid-template-columns: minmax(0,2fr) auto minmax(0,3fr) 30px; align-items: center; gap: 6px; margin-bottom: 4px; color: var(--rd-text-2); }
.rd-editor__env-row .rd-icon-button { display: grid; place-items: center; width: 30px; height: 30px; padding: 0; background: transparent; color: inherit; border: 0; border-radius: var(--dsw-radius-sm); cursor: pointer; }
.rd-editor__env-row .rd-icon-button:enabled:hover { color: var(--rd-err); }
.rd-editor__env-row input { font-family: var(--ds-font-family-code); }
.rd-editor__env-row .rd-editor__field-error { grid-column: 1 / -1; }
.rd-editor__env .rd-editor__field-error { white-space: pre-line; }
.rd-editor__scan-empty > [role=status] { flex-basis: 100%; }
.rd-editor__scan-empty .rd-button { min-height: 32px; padding-inline: 14px; }
.rd-editor__banner {
  padding: 8px 12px;
  background: color-mix(in srgb, var(--rd-warn) 12%, transparent);
  color: var(--rd-text);
  border-bottom: 1px solid color-mix(in srgb, var(--rd-warn) 45%, transparent);
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.rd-editor__banner--error {
  background: color-mix(in srgb, var(--rd-err) 8%, transparent);
  color: var(--rd-text);
  border-bottom-color: color-mix(in srgb, var(--rd-err) 45%, transparent);
}
/* 横幅文案可换行:覆盖后果是逐条明示的多句,不能被按钮挤成一行 */
.rd-editor__banner-text { white-space: pre-line; flex: 1 1 100%; }
.rd-editor__banner-action { flex: 0 0 auto; }
.rd-editor__foot {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding: 10px 12px;
  border-top: 1px solid var(--rd-line-soft);
}
.rd-button[disabled] { opacity: 0.45; cursor: not-allowed; }
.rd-editor__right, .rd-editor__field, .rd-editor__section { min-width: 0; min-height: 0; }
.rd-editor__right { overflow-wrap: anywhere; scroll-padding-block: 64px 72px; overscroll-behavior: contain; }
.rd-editor__right > * { flex-shrink: 0; }
.rd-editor__switch { display: none; }
.rd-editor__title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rd-editor summary { cursor: pointer; }
.rd-editor details:not([open]) summary { margin-bottom: 0; }
.rd-editor__field:has(input[type=checkbox]) { flex-direction: row; align-items: center; }
.rd-editor :is(input:not([type=checkbox]), textarea, select) { width: 100%; min-width: 0; max-width: 100%; min-height: 32px; padding: 4px 8px; font-size: 13px; }
.rd-editor__foot { position: sticky; bottom: 0; margin-top: auto; background: var(--rd-bg-panel); z-index: 1; }
.rd-editor__foot[hidden] { visibility: hidden; }
.rd-editor__foot .rd-button { min-height: 32px; min-width: 76px; padding-inline: 16px; }
.rd-editor-duplicate { order: -1; margin-inline-end: auto; }
@media (max-width: 700px) {
  .rd-editor { flex-direction: column; width: 100%; height: 100%; max-height: 100dvh; border: 0; border-radius: 0; }
  .rd-editor__left { width: 100%; border: 0; overflow: visible; }
  .rd-editor__head { height: 48px; padding-inline: 12px; }
  .rd-editor__config-search { display: none; }
  .rd-editor__config-search-empty { display: none; }
  .rd-editor__row, .rd-editor__switch + .rd-editor__title { display: none; }
  .rd-editor__section[data-section=task] { grid-template-columns: minmax(0,1fr); }
  .rd-editor__head { margin-bottom: 0; }
  .rd-editor__switch { display: block; flex: 1; background: transparent; color: var(--rd-text); border: 0; }
  .rd-editor__section { padding: 12px 16px; }
  .rd-editor__field-label { font-size: 13px; }
  .rd-editor :is(input:not([type=checkbox]), textarea, select) { font-size: 16px; min-height: 40px; }
  .rd-editor .rd-button { min-height: 38px; }
  .rd-editor__foot { padding-bottom: max(10px,env(safe-area-inset-bottom)); }
}
`;
  function ensureEditorStyle(doc) {
    if (doc === null || doc === void 0) return;
    const existing = doc.getElementById(STYLE_ID);
    if (existing !== null) {
      existing.setAttribute("data-plugin", PACKAGE_NAME);
      return;
    }
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.setAttribute("data-plugin", PACKAGE_NAME);
    style.textContent = CSS;
    doc.head.appendChild(style);
  }
  var removeEditorStyle = (doc) => {
    doc?.getElementById?.(STYLE_ID)?.remove?.();
  };
  function mountOverlay(doc) {
    const host = doc.createElement("div");
    host.setAttribute(OVERLAY_ATTR, "");
    host.className = "rd-editor-overlay";
    doc.body.appendChild(host);
    return host;
  }
  function unmountOverlay(host) {
    if (host !== null && host !== void 0 && typeof host.remove === "function") host.remove();
  }
  async function openConfigEditor({ entry, configId, request }) {
    const payload = await request("/editor");
    if (payload?.ok !== true) {
      return { ok: false, code: payload?.code ?? "internal", reason: payload?.reason ?? null, message: payload?.message };
    }
    const state = openedState(payload, { mode: entry === "manage" ? "edit" : "create" });
    const withSettings = { ...state, hostPlatform: payload.hostPlatform, settingsCorrupted: payload.settingsCorrupted === true };
    if (entry === "manage") {
      withSettings.selectedId = state.drafts.has(configId) ? configId : state.drafts.keys().next().value ?? null;
    }
    return { ok: true, state: withSettings };
  }
  function cancelEditing(state) {
    return { state: cancelEditor(state), written: false };
  }
  function reloadEditor(state) {
    return { ...state, conflict: resetConflicts() };
  }
  async function submitSave({ state, request, action, overwrite = false }) {
    const draft = state.drafts.get(state.selectedId) ?? null;
    if (draft === null) return { ok: false, failure: { kind: "field", parameter: "label", reason: "empty", locked: false } };
    const mode = action === SAVE_ACTION.SAVE_AS ? "save-as" : action === SAVE_ACTION.CREATE ? "create" : "update";
    const configuration = payloadOfDraft(draft);
    if (configuration === null) return { ok: false, failure: saveFailureOf({ code: "config/invalid", parameter: "options.env", reason: "invalid-env-lines" }) };
    const readiness = validateReadiness(configuration.readiness);
    if (!readiness.ok) return { ok: false, failure: saveFailureOf({ code: "config/invalid", parameter: readiness.field, reason: readiness.reason }) };
    if (mode === "save-as") delete configuration.configId;
    const stored = state.configs?.find((item) => item.configId === draft.configId);
    const orders = mode === "save-as" ? void 0 : state.orders?.map((item) => item.configId === draft.configId && draft.order != null ? { ...item, order: draft.order } : item);
    if (draft.order != null && (mode === "save-as" || draft.order !== stored?.order && !orders?.some((item) => item.configId === draft.configId))) configuration.order = draft.order;
    if (mode === "update") {
      if (stored?.sdkProfileId && !draft.sdkProfileId) configuration.sdkProfileId = null;
      if (draft.sdkId === null || stored?.sdkId && configuration.sdkId === void 0) configuration.sdkId = null;
    }
    const result = await request("/editor/save", {
      method: "POST",
      body: JSON.stringify({
        mode,
        configuration,
        orders,
        base: state.base,
        missingConfigId: mode === "save-as" ? draft.configId : void 0,
        overwrite
      })
    });
    if (result?.ok !== true) return { ok: false, result, failure: saveFailureOf(result) };
    return {
      ok: true,
      result,
      revision: result.revision,
      selection: selectionAfterSave({ action, configId: result.configId, plan: null }),
      // 保存成功后模态框关闭(另存为也关闭:原对象已删,新对象已建)
      close: true
    };
  }
  async function submitOverwrite({ state, request }) {
    const review = state.banner?.review;
    if (!canOverwrite(state)) {
      return { ok: false, failure: { kind: "internal", text: "覆盖确认已失效，请重新加载。" } };
    }
    const existing = new Set(review.base.ledger.configs.map((item) => item.configId));
    const orders = state.orders?.filter((item) => existing.has(item.configId));
    return submitSave({ state: { ...state, orders, base: review.base }, request, action: review.action, overwrite: true });
  }
  async function submitDuplicate({ state, request, configId }) {
    let result;
    try {
      result = await request("/editor/duplicate", { method: "POST", body: JSON.stringify({ configId, base: state.base }) });
    } catch {
      result = null;
    }
    if (result?.ok === true && result.config?.configId && isEditorBase(result.base)) return { ok: true, result };
    const inconsistent = result?.inconsistent || result?.restoreFailed || result?.keptExternal;
    if (result?.ok === false && !inconsistent) {
      const text3 = ["config/conflict", "config/externally-modified"].includes(result.code) ? "配置已在其他地方修改，未复制。请先保留草稿内容，再重新打开编辑器。" : "复制失败，请重新打开编辑器后再试。";
      return { ok: false, result, failure: { kind: "duplicate", text: text3 } };
    }
    const reason = inconsistent ? "复制未完成，任务和配置可能不一致" : result?.ok === true ? "配置已复制，但无法确认最新内容" : "无法确认复制结果";
    return { ok: false, readOnly: true, failure: { kind: "duplicate", text: `${reason}。请先复制草稿内容，再重新打开编辑器核对。` } };
  }
  async function submitRebuild({ request }) {
    return request("/tasks/rebuild", { method: "POST", body: JSON.stringify({ confirm: true }) });
  }
  var FIELD_PLACEHOLDER = Object.freeze({
    label: "如 dev-server",
    command: "输入或粘贴命令",
    args: "用空格分隔，含空格的参数用双引号括起",
    "options.cwd": "留空用工作区根",
    "options.env": "一行一个 KEY=VALUE",
    group: "留空为未分组",
    order: "留空排在列表末尾"
  });
  var TARGET_PLACEHOLDER = Object.freeze({
    PICK: "本机 · 系统环境",
    EMPTY: "本机 · 系统环境",
    SETTINGS_CORRUPTED: "全局设置不可用，目标列表为空",
    RESELECT: "本机 · 系统环境"
  });
  var UNAVAILABLE_TARGET_REASONS = /* @__PURE__ */ new Set(["placeholder", "target-deleted"]);
  var selectedConfigOf = (state) => {
    if (state === null || state === void 0 || state.selectedId === null || state.selectedId === void 0) return null;
    return (state.configs ?? []).find((config) => config.configId === state.selectedId) ?? null;
  };
  function targetSuggestionsOf(state) {
    const targets = state?.settingsCorrupted === true ? [] : state?.targets ?? [];
    const windowsHost = state?.hostPlatform === "win32";
    return targets.filter((target) => typeof target?.targetId === "string" && target.targetId !== "").filter((target) => windowsHost || !["wslc", "docker-wsl"].includes(target.type)).map((target) => {
      const engine = windowsHost ? WINDOWS_ENGINES.find((item) => item.type === target.type) : null;
      const kind = engine?.label ?? { local: "本机", "wsl-bare": "WSL", ssh: "SSH 主机", "docker-local": "Docker", "docker-remote": "远程 Docker" }[target.type] ?? "其他环境";
      const sdk = state.sdks?.find((item) => item.sdkId === target.sdkId);
      const generated = `${target.type}-${target.targetId.slice(0, 6)}`;
      const name = target.name !== target.targetId && target.name !== generated ? target.name : "";
      const parts = [name, kind, target.distro, target.endpoint ?? target.sshHost, target.image, target.sshHost && target.cwd, sdk?.name].filter(Boolean);
      return {
        value: target.targetId,
        label: [...new Set(parts)].join(" · ")
      };
    });
  }
  function placeholderOf(field, state = null) {
    if (field === "order" && state?.mode === "edit") return "留空保留当前顺序";
    if (field !== "targetId") return FIELD_PLACEHOLDER[field] ?? null;
    if (state?.settingsCorrupted === true) return TARGET_PLACEHOLDER.SETTINGS_CORRUPTED;
    const selected = selectedConfigOf(state);
    if (selected !== null && selected.runnable === false && UNAVAILABLE_TARGET_REASONS.has(selected.reason)) return TARGET_PLACEHOLDER.RESELECT;
    if (targetSuggestionsOf(state).length === 0) return TARGET_PLACEHOLDER.EMPTY;
    return TARGET_PLACEHOLDER.PICK;
  }
  var sectionsWithTargetWiring = (sections, state) => sections.map((section) => section.kind !== "target" ? section : {
    ...section,
    fields: section.fields.map((field) => field.key !== "targetId" ? field : {
      ...field,
      placeholder: placeholderOf("targetId", state),
      suggestions: targetSuggestionsOf(state)
    })
  });
  function editorLayoutOf(state) {
    const sections = groupSections({ configs: state.configs, groups: state.groups });
    const rows = sections.sections.map(
      (section) => section.kind === "group" ? { kind: "group", label: section.name, rows: section.members.map(rowOf) } : { kind: "row", row: rowOf(section.config) }
    );
    const selected = state.selectedId === null ? null : state.configs.find((item) => item.configId === state.selectedId) ?? null;
    return {
      overlay: true,
      modal: true,
      // 打开期间全页遮罩:面板上的重新加载、运行事件都不可达
      blocksOutside: true,
      title: selected === null ? "新建配置" : "编辑配置",
      left: { sections: rows },
      right: {
        empty: selected === null,
        emptyText: NO_SELECTION_TEXT,
        sections: selected === null ? [] : sectionsWithTargetWiring(fieldSectionsOf(selected), state),
        envEditor: { label: ENV_EDITOR_LABEL, help: ENV_EDITOR_HELP }
      },
      banner: state.banner ?? null,
      fieldError: fieldErrorOf(state.saveError),
      saveAs: saveAsVisible(state),
      rebuild: rebuildPromptOf(state),
      actions: { run: false, restart: false, openLog: false, deleteInList: true }
    };
  }
  function fieldSectionsOf(config) {
    const env = config.options?.env ?? {};
    return [
      {
        kind: "task",
        title: "任务",
        fields: [
          { key: "label", label: "显示名称", kind: "text", placeholder: placeholderOf("label") },
          { key: "command", label: "命令", kind: "text", placeholder: placeholderOf("command") },
          { key: "args", label: "参数", kind: "lines", value: linesToArgs(config.args), placeholder: placeholderOf("args") },
          { key: "cwd", label: "工作目录", kind: "text", value: config.options?.cwd ?? "", placeholder: placeholderOf("options.cwd") }
        ],
        // 命令在 VS Code 里被改过:提示保存会按这里的值写回
        notice: config.templateOverride ? { field: "command", text: TEMPLATE_OVERRIDE_TEXT } : config.reviewNotice?.reason === "command-changed" ? { field: "command", text: "命令在 VS Code 里被改过，保存会按这里的值写回" } : null
      },
      {
        kind: "env",
        title: ENV_EDITOR_LABEL,
        help: ENV_EDITOR_HELP,
        items: Object.keys(env).sort().map((key) => ({ key, value: env[key] }))
      },
      {
        kind: "target",
        title: "运行目标",
        fields: [{ key: "targetId", label: "目标", kind: "select", value: config.targetId ?? "" }],
        // 不可运行的原因写在这里:目标已删除、SDK 不可用、占位目标、全局设置损坏
        notice: config.runnable === false ? { reason: config.reason, failureStage: config.failureStage ?? null } : null
      },
      {
        kind: "list",
        title: "列表",
        fields: [
          { key: "group", label: "分组", kind: "text", value: config.group ?? "", placeholder: placeholderOf("group") },
          { key: "hidden", label: "隐藏", kind: "toggle", value: config.hidden === true }
        ]
      },
      {
        kind: "lifecycle",
        title: "启动前步骤",
        help: HOOKS_HELP,
        fields: [{ key: "hooks", label: "启动前步骤", kind: "hooks", value: config.hooks ?? [] }]
      }
    ];
  }
  function toolbarOf(state) {
    return {
      save: { label: "保存", disabled: state.readOnly === true },
      cancel: { label: "取消", disabled: false },
      duplicate: { label: "复制", disabled: state.readOnly === true || state.selectedId === null },
      saveAs: saveAsVisible(state) ? { label: "另存为新配置", disabled: state.readOnly === true } : null,
      rebuild: rebuildPromptOf(state) === null ? null : { label: "重建任务文件", disabled: state.readOnly === true },
      run: null,
      openLog: null
    };
  }
  function originalDraft(state) {
    const draft = draftOf(state.configs.find((item) => item.configId === state.selectedId));
    draft.order = state.orders?.find((item) => item.configId === state.selectedId)?.order ?? draft.order;
    return draft;
  }
  var draftText = (draft) => JSON.stringify({
    ...draft,
    targetId: draft.targetId || "",
    sdkId: draft.sdkId ?? null,
    envLines: draft.envLines.filter((row) => row.key || row.value)
  });
  function updatedDrafts(state) {
    const selected = state.drafts.get(state.selectedId);
    const draftDirty = !!selected && draftText(selected) !== draftText(originalDraft(state));
    return { ...state, importSuccess: 0, draftDirty, dirty: draftDirty || Boolean(state.orders?.length) };
  }
  function editDraft(state, configId, patch) {
    const draft = state.selectedId === configId ? state.drafts.get(configId) : void 0;
    if (draft === void 0) return state;
    const edited = applyEdit(draft, patch);
    const next = updatedDrafts({ ...state, drafts: new Map(state.drafts).set(configId, edited) });
    if (state.saveError?.reason === "invalid-env-lines" && !environmentOf(edited.envLines).errors.size) next.saveError = null;
    return next;
  }
  function orderDrafts(state, ids) {
    const drafts = /* @__PURE__ */ new Map();
    const orders = [];
    for (const id of ids) {
      const draft = state.drafts.get(id);
      if (draft.configId == null) drafts.set(id, draft);
      else {
        const order = (orders.length + 1) * ORDER_STEP;
        orders.push({ configId: id, order });
        drafts.set(id, { ...draft, order });
      }
    }
    return updatedDrafts({ ...state, drafts, orders });
  }
  function switchDraft(state, selectedId) {
    const drafts = new Map(state.drafts);
    if (state.selectedId === NEW_DRAFT_KEY) drafts.delete(NEW_DRAFT_KEY);
    else if (state.selectedId != null) drafts.set(state.selectedId, originalDraft(state));
    const creating = selectedId === NEW_DRAFT_KEY;
    if (creating) drafts.set(selectedId, newDraft());
    if (!drafts.has(selectedId)) return state;
    return {
      ...state,
      drafts,
      selectedId,
      mode: creating ? "create" : "edit",
      draftDirty: false,
      dirty: Boolean(state.orders?.length),
      importSuccess: 0,
      saveError: state.readOnly ? state.saveError : null,
      conflict: resetConflicts(),
      banner: null
    };
  }
  function reorderDraft(configs, configId, toIndex) {
    const list2 = [...configs];
    const from = list2.findIndex((item) => item.configId === configId);
    if (from < 0 || toIndex < 0 || toIndex >= list2.length) return list2;
    const [moved] = list2.splice(from, 1);
    list2.splice(toIndex, 0, moved);
    return list2.map((item, index) => ({ ...item, order: index }));
  }
  var TEMPLATE_OVERRIDE_TEXT = "模板生成的命令或参数与 VS Code 任务不同。看板按模板运行，保存时会把模板结果写回任务。";
  function canOverwrite(state) {
    const review = state.banner?.review;
    return isEditorBase(review?.base) && review.selectedId === state.selectedId && !reloadOnly(state.conflict);
  }
  function bannerOf(state) {
    const saveError = state?.saveError;
    if (saveError === null || saveError === void 0) return null;
    if (saveError.kind === "inconsistent") return { kind: "inconsistent", text: saveError.text, actions: ["reload"] };
    if (saveError.kind === "conflict") {
      const allowed = canOverwrite(state);
      const diff = state.banner?.diff ?? saveError.diff;
      const parts = ["配置文件已被外部修改", confirmOverwriteText({ diff, canOverwrite: allowed })];
      if (state.banner?.highlightSelected) parts.push(SELECTED_CONFLICT_HINT);
      return { kind: "conflict", text: parts.join("\n"), actions: allowed ? ["reload", "overwrite"] : ["reload"] };
    }
    if (saveError.kind === "not-found") {
      return { kind: "not-found", text: saveError.text ?? "保存失败：配置已被删除", actions: ["save-as"] };
    }
    if (saveError.kind === "corrupted") return { kind: "corrupted", text: saveError.text ?? "保存失败", actions: [] };
    if (saveError.kind === "duplicate") return { kind: "duplicate", text: saveError.text, actions: [] };
    if (saveError.kind === "internal") {
      return { kind: "internal", text: saveError.text ?? "保存失败", actions: [] };
    }
    return null;
  }
  var BANNER_ACTION_LABELS = Object.freeze({
    reload: "重新加载",
    overwrite: "覆盖",
    "save-as": "另存为新配置",
    reselect: "换一条草稿"
  });
  function reselectDraft(state) {
    const first = [...state.drafts.keys()].find((id) => id !== state.selectedId);
    if (first === void 0) return state;
    return { ...state, selectedId: first, saveError: null };
  }
  function applySaveFailure(state, failure) {
    const gone = failure?.kind === "field" && failure.parameter === "label";
    return { ...state, ...failure?.locked && { readOnly: true }, saveError: failure ?? null, conflict: gone ? resetConflicts() : state.conflict, banner: null };
  }
  function applyOverwriteConflict(state, failure) {
    const previous = state.banner?.diff;
    const merged = previous !== void 0 && failure?.diff === void 0 ? { ...failure, diff: previous } : failure;
    return { ...applySaveFailure(state, merged), conflict: registerConflict(state.conflict) };
  }
  async function reviewConflictForOverwrite({ state, request, action, nextId = null }) {
    const result = await request("/editor/recheck", { method: "POST", body: JSON.stringify({ base: state.base }) });
    if (result?.ok !== true) return { ok: false, code: result?.code ?? "internal", reason: result?.reason ?? null };
    if (!isEditorBase(result)) return { ok: false, code: "internal", reason: "未取得完整的配置和任务快照，未覆盖。请重新加载后再试。" };
    const base = { ledger: result.ledger, tasks: result.tasks };
    if (Array.isArray(result.managedTaskLabels)) base.managedTaskLabels = result.managedTaskLabels;
    return {
      ok: true,
      state: {
        ...state,
        conflict: registerConflict(state.conflict),
        banner: {
          kind: "conflict",
          review: { action, base, selectedId: state.selectedId, nextId },
          diff: result.diff,
          highlightSelected: Array.isArray(result.diff?.configs) && result.diff.configs.includes(state.selectedId)
        }
      }
    };
  }

  // src/model/argument-line.js
  function parseArguments(text3) {
    const args = [];
    let word = "";
    let started = false;
    let quote = -1;
    for (let i = 0; i < text3.length; i++) {
      const char = text3[i];
      if (quote < 0 && /\s/.test(char)) {
        if (started) args.push(word);
        started = false;
        word = "";
        continue;
      }
      started = true;
      if (char === '"') {
        quote = quote < 0 ? word.length : -1;
      } else if (char === "\\") {
        const start = i;
        while (text3[i + 1] === "\\") i++;
        const count = i - start + 1;
        if (text3[i + 1] !== '"') word += "\\".repeat(count);
        else {
          word += "\\".repeat(Math.floor(count / 2));
          if (count % 2) word += text3[++i];
        }
      } else word += char;
    }
    if (quote >= 0) word = word.slice(0, quote) + '"' + word.slice(quote);
    if (started) args.push(word);
    return args;
  }
  function formatArguments(args) {
    return args.map((arg) => {
      if (arg && !/[\s"]/.test(arg)) return arg;
      const escaped = arg.replace(/\\*(?="|$)/g, (slashes) => slashes + slashes).replaceAll('"', '\\"');
      return `"${escaped}"`;
    }).join(" ");
  }

  // src/client-sdk-fields.js
  var ENUM_PROMPT = "请选择";
  var ADD_OPTION_LABEL = "添加运行选项";
  var STALE_ENUM_LABEL = "当前选项不可用，请重选";
  var textOf = (value) => typeof value === "string" ? value : "";
  function createSdkFields({ h, hooks, ArgumentsInput } = {}) {
    const useState = hooks?.useState;
    function SwitchControl({ fieldId, label, value, disabled, onToggle }) {
      return h("label", { className: "rd-editor__field rd-switch" }, [
        h("input", {
          key: "control",
          type: "checkbox",
          checked: value === true,
          disabled,
          "data-field": fieldId,
          "aria-label": label,
          onChange: (event) => onToggle(event.currentTarget.checked === true)
        }),
        h("span", { key: "track", className: "rd-switch__track" }, h("span", { key: "thumb", className: "rd-switch__thumb" })),
        h("span", { key: "label", className: "rd-switch__label" }, label)
      ]);
    }
    function EnumControl({ field, value, disabled, onPick }) {
      const known = field.options.some((option) => option.value === value);
      const children = [h("option", { key: "__empty", value: "" }, ENUM_PROMPT)];
      for (const option of field.options) {
        children.push(h("option", { key: option.value, value: option.value }, option.name ?? option.value));
      }
      if (value !== "" && known === false) {
        children.push(h("option", { key: "__stale", value, disabled: true }, STALE_ENUM_LABEL));
      }
      return h("select", {
        className: "rd-editor__select",
        value,
        disabled,
        "data-field": field.id,
        "aria-label": field.name,
        onChange: (event) => onPick(event.currentTarget.value)
      }, children);
    }
    function FieldControl({ field, value, disabled, textProps, onChange }) {
      if (field.type === "switch") {
        return h(SwitchControl, {
          fieldId: field.id,
          label: field.name,
          value: value === true,
          disabled,
          onToggle: onChange
        });
      }
      if (field.type === "enum") {
        return h(EnumControl, {
          field,
          value: textOf(value),
          disabled,
          onPick: onChange
        });
      }
      if (field.type === "args") {
        return h(ArgsInput, {
          key: "control",
          className: "rd-editor__input",
          value,
          ...textProps,
          spellCheck: false,
          placeholder: field.placeholder ?? void 0,
          "data-field": field.id,
          "aria-label": field.name,
          onChange
        });
      }
      return h("input", {
        key: "control",
        className: "rd-editor__input",
        type: "text",
        value: textOf(value),
        ...textProps,
        spellCheck: false,
        placeholder: field.placeholder ?? void 0,
        "data-field": field.id,
        "aria-label": field.name,
        onChange: (event) => onChange(event.currentTarget.value)
      });
    }
    function FieldRow({ field, value, disabled, textProps, onChange }) {
      if (field.type === "switch") {
        return h(FieldControl, { field, value, disabled, onChange });
      }
      return h("label", { className: "rd-editor__field" }, [
        h("span", { key: "label", className: "rd-editor__field-label" }, field.name),
        h(FieldControl, { key: "control", field, value, disabled, textProps, onChange })
      ]);
    }
    function ArgsInput({ value, onChange, ...props }) {
      const Control = ArgumentsInput ?? "input";
      return h(Control, {
        ...props,
        value: formatArguments(Array.isArray(value) ? value : []),
        onChange: (event) => onChange(parseArguments(event.currentTarget.value))
      });
    }
    return function SdkFields({ profile, values, onChange, disabled, textProps = { disabled } }) {
      const fields2 = Array.isArray(profile?.fields) ? profile.fields : [];
      const current = values && typeof values === "object" && !Array.isArray(values) ? values : {};
      const [visible, setVisible] = useState({});
      const children = [];
      const hiddenOptional = [];
      for (let index = 0; index < fields2.length; index += 1) {
        const field = fields2[index];
        const optional = field.optional === true;
        const hasValue = current[field.id] !== void 0 && current[field.id] !== null;
        const open = visible[field.id] === true;
        if (optional && field.type !== "switch" && hasValue === false && open === false) {
          hiddenOptional.push(field);
          continue;
        }
        children.push(h(FieldRow, {
          key: field.id,
          field,
          value: current[field.id],
          disabled,
          textProps,
          onChange: (value) => onChange({ ...current, [field.id]: value })
        }));
      }
      if (hiddenOptional.length > 0) {
        children.push(h("select", {
          key: "add-optional",
          className: "rd-editor__select",
          value: "",
          disabled,
          "aria-label": ADD_OPTION_LABEL,
          "data-role": "sdk-add-optional",
          onChange: (event) => {
            const id = event.currentTarget.value;
            if (id === "") return;
            setVisible((previous) => ({ ...previous, [id]: true }));
          }
        }, [h("option", { key: "__add", value: "" }, ADD_OPTION_LABEL), ...hiddenOptional.map((field) => h("option", { key: field.id, value: field.id }, field.name))]));
      }
      return h("div", { className: "rd-editor__sdk-fields", "data-role": "sdk-fields" }, children);
    };
  }

  // src/client-project-plan.js
  var MODES = { auto: "自动", direct: "项目文件直接运行" };
  var GO_MODES = { auto: MODES.auto, local: "在本机构建" };
  var STRATEGIES = { local: "在本机构建后交付", direct: MODES.direct, shared: "共享项目目录" };
  var POLICIES = { auto: "自动", always: "每次启动", manual: "手动", off: "禁用" };
  var POLICY_HELP = {
    auto: "监听文件、命令、环境变化或依赖缺失时重新初始化。",
    always: "每次启动前执行初始化命令。",
    manual: "仅在请求重新初始化后的下一次启动执行。",
    off: "启动时不执行初始化命令。"
  };
  var PROGRESS = { read: "读取中…", preview: "预览中…", confirm: "确认中…", reinit: "正在安排初始化…", disable: "正在关闭…" };
  var lines = (text3) => text3.split(/\r?\n/).filter((line) => line.trim());
  var initFields = (init) => ({ ...init, watch: init.watch.join("\n") });
  function formatMappingBytes(bytes) {
    if (bytes < 1024) return `${bytes} 字节`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  }
  function formOf(plan, modes, remote) {
    return {
      // 自动识别的根不是用户授权遍历的显式根。
      mode: Object.hasOwn(modes, plan?.mode) ? plan.mode : "auto",
      root: plan?.inputRoot ?? "",
      extras: remote && plan ? plan.extras.join("\n") : "",
      exclude: remote && plan ? plan.exclude.join("\n") : "",
      initOverride: !plan?.stale && plan?.initOverride === true,
      init: plan && !plan.stale ? initFields(plan.init) : null
    };
  }
  function validResponse(action, plan, remote) {
    if (plan === null) return action === "read" || action === "disable";
    const text3 = (value) => typeof value === "string" && value.trim() !== "";
    if (!text3(plan?.revision) || !text3(plan.destination) || typeof plan.root !== "string") return false;
    if (!Object.hasOwn(STRATEGIES, plan.strategy) || !Object.hasOwn(POLICIES, plan.init?.policy)) return false;
    if (!Array.isArray(plan.paths) || !plan.paths.every(text3) || !Number.isFinite(plan.bytes) || typeof plan.init.command !== "string") return false;
    if (plan.stale) return action === "read";
    if (!remote) return plan.strategy === "shared";
    return plan.strategy === "local" ? text3(plan.artifact) : plan.strategy === "direct" && plan.paths.length > 0;
  }
  function inputOf({ mode, root, extras, exclude, init, initOverride }) {
    const input = { mode, root, extras: lines(extras), exclude: lines(exclude) };
    if (initOverride) input.init = { ...init, watch: lines(init.watch) };
    return input;
  }
  function resultNode(h, plan, pending) {
    const shared = plan.strategy === "shared";
    const local = plan.strategy === "local";
    return h(
      "div",
      { className: "rd-editor__field", "data-role": "project-plan-result" },
      h("strong", null, `${pending ? "预览" : "当前方案"}：${STRATEGIES[plan.strategy]}`),
      h("span", null, `项目根：${plan.root || "."}`),
      h("span", null, `目标：${plan.destination}`),
      h("span", null, `初始化：${POLICIES[plan.init.policy]}`),
      plan.init.policy !== "off" ? h("code", { className: "rd-editor__scan-command" }, plan.init.command) : null,
      shared ? h("span", { className: "rd-editor__field-help" }, "目标可见共享目录内的全部内容，不按文件清单隔离。") : h(
        "div",
        { className: "rd-editor__field" },
        local ? h("span", null, `产物：${plan.artifact}（尚未生成，启动时在本机生成）`) : null,
        h(
          "span",
          { className: "rd-editor__field-help" },
          `${pending ? "确认后，" : ""}启动时仅上传${local ? "产物和下列资源" : "以下文件"}到独立副本。新增文件需重新确认。`
        ),
        h("span", null, `${local ? "外置资源：" : ""}${plan.paths.length} 个文件，共 ${formatMappingBytes(plan.bytes)}`),
        plan.paths.length ? h(
          "ul",
          { className: "rd-editor__scan-command", style: { maxHeight: "12em", overflow: "auto", margin: 0 } },
          plan.paths.map((path) => h("li", { key: path }, path))
        ) : null
      )
    );
  }
  function createProjectPlan(h, hooks) {
    return function ProjectPlan({ config, target, blocked, onChange }) {
      const { configId, sdkProfileId, command, args } = config;
      const remote = target?.type === "ssh" || target?.type === "docker-remote";
      const go = sdkProfileId ? sdkProfileId === "go" : command === "go" && args[0] === "run" && args[1] === ".";
      const modes = remote && go ? GO_MODES : MODES;
      const [open, setOpen] = hooks.useState(false);
      const [plan, setPlan] = hooks.useState(null);
      const [form, setForm] = hooks.useState(null);
      const [preview, setPreview] = hooks.useState(null);
      const [busy, setBusy] = hooks.useState(null);
      const [error, setError] = hooks.useState(null);
      const [editing, setEditing] = hooks.useState(false);
      const pending = hooks.useRef(null);
      async function request(action2, input) {
        if (blocked || pending.current) return;
        if (input?.init?.watch.some((path) => path.startsWith("/") || path.includes("\\") || path.includes(":") || path.split("/").includes(".."))) {
          setError({ text: "监听文件必须相对项目根，不能使用绝对路径或上级目录。" });
          return;
        }
        const body = { action: action2, configId, targetId: target?.targetId ?? null, ...input };
        pending.current = body;
        setError(null);
        setBusy(action2);
        setPreview(null);
        if (action2 === "read") {
          setForm(null);
          setPlan(null);
        }
        try {
          const result2 = await onChange(body);
          if (pending.current !== body) return;
          if (result2?.ok === false) {
            setError({ text: result2.detail || result2.message || "操作失败，请重试。", corrupt: result2.reason === "project-corrupt" });
            return;
          }
          if (result2?.ok !== true || !validResponse(action2, result2.plan, remote)) throw new Error("方案响应不完整");
          const next = formOf(result2.plan, modes, remote);
          if (action2 === "preview") {
            setForm({ ...form, init: next.init, initOverride: next.initOverride });
            setPreview({ plan: result2.plan, input });
            setEditing(true);
          } else {
            setPlan(result2.plan);
            setForm(next);
            setEditing(false);
          }
        } catch {
          if (pending.current !== body) return;
          if (action2 === "preview") setError({ text: "无法获取完整方案，请重新预览。" });
          else {
            setPlan(null);
            setForm(null);
            setError({ text: action2 === "read" ? "无法读取方案，请重试。" : "操作结果未知，请重新读取方案后核对。" });
          }
        } finally {
          if (pending.current === body) {
            pending.current = null;
            setBusy(null);
          }
        }
      }
      function edit(patch) {
        setForm({ ...form, ...patch });
        setPreview(null);
        setEditing(true);
        setError(null);
      }
      function field(name, label, options, multiline = false) {
        const isInit = Object.hasOwn(form.init ?? {}, name);
        const props = {
          className: `rd-editor__${options ? "select" : multiline ? "textarea" : "input"}`,
          "data-role": `project-plan-${name}`,
          value: isInit ? form.init[name] : form[name],
          disabled: !!busy,
          onChange: (event) => {
            const value = event.currentTarget.value;
            if (isInit) edit({ init: { ...form.init, [name]: value }, initOverride: true });
            else edit({ [name]: value, init: form.initOverride ? form.init : null });
          }
        };
        return h(
          "label",
          { className: "rd-editor__field" },
          h("span", { className: "rd-editor__field-label" }, label),
          options ? h("select", props, Object.entries(options).map(([value, text3]) => h("option", { key: value, value }, text3))) : h(multiline ? "textarea" : "input", { ...props, spellCheck: false })
        );
      }
      const action = (name, label, run) => h("button", {
        type: "button",
        className: "rd-button",
        "data-role": `project-plan-${name}`,
        disabled: !!busy,
        onClick: run ?? (() => void request(name))
      }, label);
      const status = plan?.stale ? "需重新确认" : editing ? "修改尚未生效" : plan ? "已启用" : "";
      const current = plan && !plan.stale && !editing;
      const result = preview?.plan ?? (current ? plan : null);
      return h(
        "details",
        {
          className: "rd-editor__section",
          "data-section": "project-plan",
          open,
          onToggle: (event) => {
            setOpen(event.currentTarget.open);
            if (event.currentTarget.open) void request("read");
            else if (["read", "preview"].includes(pending.current?.action)) {
              pending.current = null;
              setBusy(null);
            }
          }
        },
        h(
          "summary",
          { className: "rd-editor__section-title", "data-role": "project-plan-toggle" },
          `运行文件与初始化${status ? ` · ${status}` : ""}`
        ),
        open && blocked ? h("span", { className: "rd-editor__field-help" }, blocked) : null,
        open && form ? h(
          "div",
          { className: "rd-editor__field" },
          h("span", { className: "rd-editor__field-help" }, remote ? "仅用于当前配置，优先于环境级手动上传。" : "仅用于当前配置，共享项目目录，不上传文件。"),
          plan?.stale ? h("span", { role: "alert" }, "配置或文件范围已变化，需重新预览确认。") : null,
          current && plan.force ? h("span", { role: "status" }, "下次启动将重新初始化。") : null,
          field("mode", "运行方式", modes),
          field("root", "项目根（相对工作区，留空自动识别）"),
          remote ? field("extras", "补充文件（相对工作区，每行一个）", null, true) : null,
          remote ? field("exclude", "项目内排除规则（每行一条）", null, true) : null,
          plan?.stale && plan.initOverride && !form.init ? h(
            "div",
            { className: "rd-editor__field" },
            h("span", { className: "rd-editor__field-help" }, `原自定义设置（${POLICIES[plan.init.policy]}）未沿用，默认重新获取建议。`),
            h("code", { className: "rd-editor__scan-command" }, plan.init.command),
            h("div", { className: "rd-field-row" }, action(
              "reuse-init",
              "沿用原初始化设置",
              () => edit({ init: initFields(plan.init), initOverride: true })
            ))
          ) : null,
          form.init ? h(
            "div",
            { className: "rd-editor__field" },
            h(
              "div",
              { className: "rd-editor__env-head" },
              h("span", { className: "rd-editor__field-help" }, form.initOverride ? "自定义初始化" : "模板建议"),
              form.initOverride ? action("reset-init", "恢复初始化建议", () => edit({ init: null, initOverride: false })) : null
            ),
            field("policy", "初始化策略", POLICIES),
            h("span", { className: "rd-editor__field-help" }, POLICY_HELP[form.init.policy]),
            field("command", "初始化命令（在项目根执行）", null, true),
            field("watch", "监听文件（相对项目根，每行一个）", null, true)
          ) : h("span", { className: "rd-editor__field-help" }, "预览后可调整初始化建议。预览不会上传文件或执行命令。"),
          plan && !editing && target?.projectMapping?.paths?.length ? h(
            "span",
            { className: "rd-editor__field-help" },
            "关闭后，当前配置将改用环境级手动上传清单。"
          ) : null,
          h(
            "div",
            { className: "rd-field-row" },
            action("preview", "预览方案", () => void request("preview", inputOf(form))),
            current && !plan.force && plan.init.policy !== "off" ? action("reinit", "下次启动重新初始化") : null,
            plan && !editing ? action("disable", "关闭本配置方案") : null,
            plan && editing ? action("cancel", "取消修改", () => {
              setForm(formOf(plan, modes, remote));
              setEditing(false);
              setPreview(null);
              setError(null);
            }) : null
          ),
          result ? resultNode(h, result, !!preview) : null,
          preview ? h("div", { className: "rd-field-row" }, action(
            "confirm",
            "确认启用",
            () => void request("confirm", { ...preview.input, revision: preview.plan.revision })
          )) : null
        ) : null,
        open && busy ? h("span", { role: "status", className: "rd-editor__field-help" }, PROGRESS[busy]) : null,
        open && error ? h(
          "div",
          { role: "alert", className: "rd-field-row", "data-role": "project-plan-error" },
          error.text,
          !form ? action("retry", "重新读取", () => void request("read")) : null,
          !form && error.corrupt ? action("disable", "关闭损坏的配置方案") : null
        ) : null
      );
    };
  }

  // src/model/builtin-sdk-profiles.js
  var deepFreeze = (value) => {
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) deepFreeze(item);
      Object.freeze(value);
    }
    return value;
  };
  var syncDirectories = ["node_modules", "__pycache__", "venv"];
  var syncKeySuffixes = [".pem", ".key", ".p12", ".pfx", ".ppk"];
  var syncKeys = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ecdsa_sk", "id_ed25519_sk"];
  var excludedSyncSource = (part) => part.startsWith(".") && part !== "." || syncDirectories.includes(part) || syncKeys.includes(part) || syncKeySuffixes.some((suffix) => part.endsWith(suffix));
  var TOOLCHAINS = [
    {
      schemaVersion: 1,
      id: "rsync",
      name: "同步文件到远程服务器（rsync）",
      version: { executable: "rsync", args: ["--version"] },
      run: { executable: "rsync", sync: "rsync", args: [
        "-rtci",
        "--protect-args",
        "--exclude=.*",
        ...syncDirectories.map((name) => `--exclude=${name}/`),
        ...syncKeySuffixes.map((suffix) => `--exclude=*${suffix}`),
        ...syncKeys.map((name) => `--exclude=${name}`),
        { spread: "exclude" },
        "--",
        { field: "source" },
        { field: "destination" }
      ] },
      fields: [
        { id: "source", name: "本机源文件或目录", type: "path", requiredFor: ["run"], placeholder: "./api/（末尾加 / 只同步目录内容）" },
        { id: "destination", name: "远端目录（系统 SSH）", type: "text", requiredFor: ["run"], placeholder: "user@build-box:/srv/api/" },
        { id: "exclude", name: "额外排除规则", type: "args", optional: true, placeholder: '*.log dist/ "local data/"' }
      ]
    },
    {
      schemaVersion: 1,
      id: "java",
      name: "Java",
      version: { executable: "java", args: ["-version"] },
      build: { executable: "javac", args: [{ spread: "buildArgs" }, "-d", { field: "outDir" }, { field: "source" }] },
      run: { executable: "java", args: ["-cp", { field: "classpath" }, { spread: "jvmArgs" }, { field: "mainClass" }, { spread: "programArgs" }] },
      fields: [
        { id: "source", name: "Java 源文件", type: "path", requiredFor: ["build"] },
        { id: "outDir", name: "输出目录", type: "path", requiredFor: ["build"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "classpath", name: "类路径", type: "text", requiredFor: ["run"], placeholder: "多路径用平台分隔符" },
        { id: "mainClass", name: "主类", type: "text", requiredFor: ["run"] },
        { id: "jvmArgs", name: "JVM 参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "java-jar",
      name: "Java (JAR)",
      version: { executable: "java", args: ["-version"] },
      run: { executable: "java", args: [{ spread: "jvmArgs" }, "-jar", { field: "jar" }, { spread: "programArgs" }] },
      fields: [
        { id: "jar", name: "JAR 文件", type: "path", requiredFor: ["run"] },
        { id: "jvmArgs", name: "JVM 参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "kotlin",
      name: "Kotlin",
      version: { executable: "kotlin", args: ["-version"] },
      build: { executable: "kotlinc", args: [{ spread: "buildArgs" }, { field: "includeRuntime" }, "-d", { field: "output" }, { field: "source" }] },
      run: { executable: "kotlin", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "产物 JAR", type: "path", requiredFor: ["build"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "includeRuntime", name: "打包运行时", type: "switch", optional: true, args: ["-include-runtime"] },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "scala",
      name: "Scala",
      version: { executable: "scala", args: ["-version"] },
      run: { executable: "scala", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "groovy",
      name: "Groovy",
      version: { executable: "groovy", args: ["-version"] },
      run: { executable: "groovy", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "node",
      name: "Node.js",
      project: {
        markers: ["package.json"],
        exclude: ["node_modules", "coverage", "dist", "build"],
        init: { command: "npm install", watch: ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"] }
      },
      version: { executable: "node", args: ["--version"] },
      run: { executable: "node", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "typescript",
      name: "TypeScript (tsc + node)",
      version: { executable: "tsc", args: ["--version"] },
      build: { executable: "tsc", args: [{ spread: "buildArgs" }, "--outDir", { field: "outDir" }, { field: "source" }] },
      run: { executable: "node", args: [{ spread: "interpreterArgs" }, { field: "outEntry" }, { spread: "programArgs" }] },
      fields: [
        { id: "source", name: "入口 TS 文件", type: "path", requiredFor: ["build"] },
        { id: "outDir", name: "输出目录", type: "path", requiredFor: ["build"] },
        { id: "outEntry", name: "编译产物入口", type: "path", requiredFor: ["run"], placeholder: "如 dist/main.js" },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "deno",
      name: "Deno",
      version: { executable: "deno", args: ["--version"] },
      build: { executable: "deno", args: ["compile", { spread: "buildArgs" }, "-o", { field: "output" }, { field: "entry" }] },
      run: { executable: "deno", args: ["run", { spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["build", "run"] },
        { id: "output", name: "产物路径", type: "path", requiredFor: ["build"] },
        { id: "interpreterArgs", name: "权限参数", type: "args", optional: true },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "bun",
      name: "Bun",
      version: { executable: "bun", args: ["--version"] },
      build: { executable: "bun", args: ["build", { field: "entry" }, "--outdir", { field: "outDir" }, { spread: "buildArgs" }] },
      run: { executable: "bun", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["build", "run"] },
        { id: "outDir", name: "输出目录", type: "path", requiredFor: ["build"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "python",
      name: "Python",
      project: {
        markers: ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"],
        exclude: ["__pycache__", "venv", "virtualenv", "site-packages", "*.egg-info", "*.pyc", "*.pyo", "dist", "build"],
        init: {
          command: "python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt",
          watch: ["requirements.txt", "pyproject.toml", "setup.py", "setup.cfg"]
        }
      },
      version: { executable: "python", args: ["--version"] },
      run: { executable: "python", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "go",
      name: "Go",
      project: { markers: ["go.mod"], exclude: ["vendor"], artifact: "output" },
      version: { executable: "go", args: ["version"] },
      build: { executable: "go", args: ["build", { spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "rust",
      name: "Rust (rustc)",
      version: { executable: "rustc", args: ["--version"] },
      build: { executable: "rustc", args: [{ spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "c",
      name: "C (gcc)",
      version: { executable: "gcc", args: ["--version"] },
      build: { executable: "gcc", args: [{ field: "std" }, { field: "warn" }, { spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        {
          id: "std",
          name: "C 标准",
          type: "enum",
          optional: true,
          options: [
            { value: "c89", name: "C89", args: ["-std=c89"] },
            { value: "c99", name: "C99", args: ["-std=c99"] },
            { value: "c11", name: "C11", args: ["-std=c11"] },
            { value: "c17", name: "C17", args: ["-std=c17"] }
          ]
        },
        { id: "warn", name: "常用警告", type: "switch", optional: true, args: ["-Wall", "-Wextra"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "cpp",
      name: "C++ (g++)",
      version: { executable: "g++", args: ["--version"] },
      build: { executable: "g++", args: [{ field: "std" }, { field: "warn" }, { spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        {
          id: "std",
          name: "C++ 标准",
          type: "enum",
          optional: true,
          options: [
            { value: "c++11", name: "C++11", args: ["-std=c++11"] },
            { value: "c++14", name: "C++14", args: ["-std=c++14"] },
            { value: "c++17", name: "C++17", args: ["-std=c++17"] },
            { value: "c++20", name: "C++20", args: ["-std=c++20"] }
          ]
        },
        { id: "warn", name: "常用警告", type: "switch", optional: true, args: ["-Wall", "-Wextra"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "dotnet",
      name: ".NET",
      version: { executable: "dotnet", args: ["--version"] },
      run: { executable: "dotnet", args: ["run", "--project", { field: "project" }, { spread: "programArgs" }] },
      fields: [
        { id: "project", name: "项目文件", type: "path", requiredFor: ["run"] },
        { id: "programArgs", name: "运行参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "csharp",
      name: "C# (.NET)",
      version: { executable: "dotnet", args: ["--version"] },
      build: { executable: "dotnet", args: ["build", { field: "project" }, { spread: "buildArgs" }] },
      run: { executable: "dotnet", args: ["run", "--project", { field: "project" }, "--", { spread: "programArgs" }] },
      fields: [
        { id: "project", name: "项目文件或目录", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "fsharp",
      name: "F# (dotnet fsi)",
      version: { executable: "dotnet", args: ["--version"] },
      run: { executable: "dotnet", args: ["fsi", { spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "ruby",
      name: "Ruby",
      version: { executable: "ruby", args: ["--version"] },
      run: { executable: "ruby", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "php",
      name: "PHP",
      version: { executable: "php", args: ["--version"] },
      run: { executable: "php", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "perl",
      name: "Perl",
      version: { executable: "perl", args: ["--version"] },
      run: { executable: "perl", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "lua",
      name: "Lua",
      version: { executable: "lua", args: ["-v"] },
      run: { executable: "lua", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "r",
      name: "R (Rscript)",
      version: { executable: "Rscript", args: ["--version"] },
      run: { executable: "Rscript", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "swift",
      name: "Swift (swiftc)",
      version: { executable: "swift", args: ["--version"] },
      build: { executable: "swiftc", args: [{ spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "dart",
      name: "Dart",
      version: { executable: "dart", args: ["--version"] },
      build: { executable: "dart", args: ["compile", "exe", { spread: "buildArgs" }, { field: "entry" }, "-o", { field: "output" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "julia",
      name: "Julia",
      version: { executable: "julia", args: ["--version"] },
      run: { executable: "julia", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "bash",
      name: "Bash",
      version: { executable: "bash", args: ["--version"] },
      run: { executable: "bash", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "脚本文件", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "powershell",
      name: "PowerShell (pwsh)",
      version: { executable: "pwsh", args: ["--version"] },
      run: { executable: "pwsh", args: [{ spread: "interpreterArgs" }, "-NoProfile", "-File", { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "脚本文件", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "elixir",
      name: "Elixir",
      version: { executable: "elixir", args: ["--version"] },
      run: { executable: "elixir", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "haskell",
      name: "Haskell (GHC)",
      version: { executable: "ghc", args: ["--version"] },
      build: { executable: "ghc", args: [{ spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "erlang",
      name: "Erlang (escript)",
      version: { executable: "erl", args: ["-noshell", "-eval", 'io:format("~s~n", [erlang:system_info(otp_release)]), halt().'] },
      run: { executable: "escript", args: [{ spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "zig",
      name: "Zig",
      version: { executable: "zig", args: ["version"] },
      build: { executable: "zig", args: ["build-exe", { spread: "buildArgs" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "产物路径", type: "path", requiredFor: ["run"], placeholder: "编译产物实际路径,默认取源文件名" },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "nim",
      name: "Nim",
      version: { executable: "nim", args: ["--version"] },
      build: { executable: "nim", args: ["c", { spread: "buildArgs" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "产物路径", type: "path", requiredFor: ["run"], placeholder: "编译产物实际路径,可用 -o: 控制" },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "clojure",
      name: "Clojure",
      version: { executable: "clojure", args: ["--version"] },
      run: { executable: "clojure", args: ["-M", { spread: "interpreterArgs" }, { field: "entry" }, { spread: "programArgs" }] },
      fields: [
        { id: "entry", name: "入口脚本", type: "path", requiredFor: ["run"] },
        { id: "interpreterArgs", name: "解释器参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "fortran",
      name: "Fortran (gfortran)",
      version: { executable: "gfortran", args: ["--version"] },
      build: { executable: "gfortran", args: [{ spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    },
    {
      schemaVersion: 1,
      id: "ocaml",
      name: "OCaml",
      version: { executable: "ocaml", args: ["--version"] },
      build: { executable: "ocamlopt", args: [{ spread: "buildArgs" }, "-o", { field: "output" }, { field: "source" }] },
      run: { executable: { field: "output" }, args: [{ spread: "programArgs" }] },
      fields: [
        { id: "source", name: "源文件", type: "path", requiredFor: ["build"] },
        { id: "output", name: "可执行文件", type: "path", requiredFor: ["build", "run"] },
        { id: "buildArgs", name: "编译参数", type: "args", optional: true },
        { id: "programArgs", name: "程序参数", type: "args", optional: true }
      ]
    }
  ];
  var BUILTIN_SDK_PROFILES = deepFreeze(TOOLCHAINS.map((toolchain) => ({ ...toolchain, builtin: true })));

  // src/model/sdk-profile.js
  var builtins = new Map(BUILTIN_SDK_PROFILES.map((profile) => [profile.id, profile]));
  var projectTools = new Map(Object.entries({
    node: ["npm", "pnpm", "yarn", "bun"],
    deno: ["deno"],
    python: ["python"],
    go: ["go"],
    rust: ["cargo"],
    java: ["mvn", "gradle"],
    dotnet: ["dotnet"],
    php: ["composer", "php"],
    ruby: ["bundle"],
    elixir: ["mix"],
    scala: ["sbt"],
    dart: ["dart", "flutter"],
    swift: ["swift"]
  }));
  function profileForValues(profile, values) {
    if (!profile?.builtin || !values || !Object.hasOwn(values, "projectTool")) return profile;
    const tools = projectTools.get(profile.id);
    if (!tools) return profile;
    const options = tools.map((value) => ({ value }));
    const executable = tools.find((tool) => tool === values.projectTool) ?? tools[0];
    return {
      ...profile,
      build: void 0,
      project: profile.project && { ...profile.project, artifact: void 0 },
      run: { executable, args: [{ field: "projectTool" }, { spread: "projectArgs" }] },
      fields: [
        { id: "projectTool", name: "项目工具", type: "enum", options, requiredFor: ["run"] },
        { id: "projectArgs", name: "运行参数", type: "args", requiredFor: ["run"] }
      ]
    };
  }
  var SCHEMA_VERSION = 1;
  var STAGES = Object.freeze(["run", "build", "version"]);
  var FIELD_TYPES = Object.freeze(["text", "path", "args", "enum", "switch"]);
  var SINGLE_VALUE_TYPES = Object.freeze(["text", "path"]);
  var MISSING_COMMAND_REASON = Object.freeze({
    run: "该模板没有运行命令",
    build: "该模板没有编译命令",
    version: "该模板没有版本探测命令"
  });
  var isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  var isAbsent = (value) => value === void 0 || value === null || value === "";
  var fail = (field, reason) => ({ ok: false, field, reason });
  var fieldsById = (profile) => new Map((Array.isArray(profile.fields) ? profile.fields : []).map((field) => [field.id, field]));
  var valueAt = (values, id) => isObject(values) && Object.hasOwn(values, id) ? values[id] : void 0;
  function checkConstantArgs(items, field) {
    if (Array.isArray(items) === false) return fail(field.id, "声明片段必须是参数数组");
    for (const item of items) {
      if (typeof item !== "string") return fail(field.id, "声明片段只能是常量参数");
    }
    return null;
  }
  function checkArgItems(items, byId, path) {
    if (Array.isArray(items) === false) return fail(path, "参数必须是数组");
    for (const item of items) {
      if (typeof item === "string") continue;
      if (isObject(item) && Object.keys(item).length === 1) {
        if (Object.hasOwn(item, "field")) {
          const target = byId.get(item.field);
          if (target === void 0) return fail(path, `引用了未定义的字段 ${item.field}`);
          if (target.type === "args") return fail(path, `单值引用不能指向参数数组字段 ${item.field}`);
          continue;
        }
        if (Object.hasOwn(item, "spread")) {
          const target = byId.get(item.spread);
          if (target === void 0) return fail(path, `引用了未定义的字段 ${item.spread}`);
          if (target.type !== "args") return fail(path, `展开引用必须指向参数数组字段 ${item.spread}`);
          continue;
        }
      }
      return fail(path, "参数项必须是字符串、单值引用或展开引用");
    }
    return null;
  }
  function checkExecutable(executable, byId, path) {
    if (typeof executable === "string") {
      return executable === "" ? fail(path, "可执行文件不能为空字符串") : null;
    }
    if (isObject(executable) && Object.keys(executable).length === 1 && Object.hasOwn(executable, "field")) {
      const target = byId.get(executable.field);
      if (target === void 0) return fail(path, `引用了未定义的字段 ${executable.field}`);
      if (SINGLE_VALUE_TYPES.includes(target.type) === false) return fail(path, `可执行文件只能引用文本或路径字段 ${executable.field}`);
      return null;
    }
    return fail(path, "可执行文件必须是命令名或字段引用");
  }
  function checkCommand(profile, stage, byId) {
    const command = profile[stage];
    if (command === void 0 || command === null) {
      return stage === "run" ? fail(stage, MISSING_COMMAND_REASON.run) : null;
    }
    if (isObject(command) === false) return fail(stage, "命令必须是对象");
    const executableError = checkExecutable(command.executable, byId, `${stage}.executable`);
    if (executableError) return executableError;
    return checkArgItems(command.args ?? [], byId, `${stage}.args`);
  }
  var MAX_PROJECT_RULES = 32;
  var MAX_PROJECT_TEXT = 4096;
  var validPath = (value) => typeof value === "string" && value.length <= MAX_PROJECT_TEXT && !/[\x00-\x1f\x7f<>:"|\\]/.test(value) && value.split("/").every((part) => part && part.trim() === part && part !== "." && part !== "..");
  var validList = (items, accept) => Array.isArray(items) && items.length <= MAX_PROJECT_RULES && items.every(accept);
  var validFile = (value) => validPath(value) && !/[*?]/.test(value) && !value.split("/").some((part) => part.startsWith("."));
  var validProjectPatterns = (items) => validList(items, validPath);
  function checkProject(project, byId) {
    if (project === void 0) return null;
    if (!isObject(project)) return fail("project", "项目声明必须是对象");
    if (!validList(project.markers, (item) => validFile(item) && !item.includes("/"))) return fail("project.markers", "项目标记必须是文件名数组");
    for (const name of ["exclude", "include"]) {
      if (name === "include" && project.include === void 0) continue;
      if (!validProjectPatterns(project[name])) return fail(`project.${name}`, "请使用相对项目根的路径或通配符数组");
    }
    const { artifact, init } = project;
    if (artifact !== void 0 && byId.get(artifact)?.type !== "path") return fail("project.artifact", "产物必须引用路径字段");
    if (init === void 0) return null;
    if (!isObject(init)) return fail("project.init", "初始化建议必须是对象");
    if (typeof init.command !== "string" || !init.command.trim() || init.command.includes("\0") || init.command.length > MAX_PROJECT_TEXT) {
      return fail("project.init.command", "请填写有效的初始化命令");
    }
    if (!validList(init.watch, validFile)) return fail("project.init.watch", "监听文件必须是相对项目根的路径数组");
    return null;
  }
  function checkFields(profile) {
    if (profile.fields === void 0 || profile.fields === null) return null;
    if (Array.isArray(profile.fields) === false) return fail("fields", "字段列表必须是数组");
    const byId = /* @__PURE__ */ new Map();
    for (let index = 0; index < profile.fields.length; index += 1) {
      const field = profile.fields[index];
      if (isObject(field) === false) return fail(`fields[${index}]`, "字段必须是对象");
      if (typeof field.id !== "string" || field.id === "") return fail(`fields[${index}]`, "字段缺少标识");
      if (byId.has(field.id)) return fail(field.id, "字段标识重复");
      if (FIELD_TYPES.includes(field.type) === false) {
        return fail(field.id, field.type === void 0 ? "字段缺少类型" : `未知字段类型 ${field.type}`);
      }
      if (field.requiredFor !== void 0 && field.requiredFor !== null) {
        if (Array.isArray(field.requiredFor) === false) return fail(field.id, "适用阶段必须是数组");
        for (const stage of field.requiredFor) {
          if (STAGES.includes(stage) === false) return fail(field.id, `未知适用阶段 ${stage}`);
        }
      }
      if (field.type === "enum") {
        if (Array.isArray(field.options) === false || field.options.length === 0) return fail(field.id, "枚举字段必须提供选项");
        const seen = /* @__PURE__ */ new Set();
        for (const option of field.options) {
          if (isObject(option) === false || typeof option.value !== "string" || option.value === "") return fail(field.id, "枚举选项缺少值");
          if (seen.has(option.value)) return fail(field.id, `枚举选项值重复 ${option.value}`);
          seen.add(option.value);
          const fragmentError = checkConstantArgs(option.args ?? [], field);
          if (fragmentError) return fragmentError;
        }
      }
      if (field.type === "switch") {
        const fragmentError = checkConstantArgs(field.args ?? [], field);
        if (fragmentError) return fragmentError;
      }
      byId.set(field.id, field);
    }
    return null;
  }
  function validateSdkProfile(profile) {
    if (isObject(profile) === false) return fail("profile", "SDK 定义必须是对象");
    if (profile.schemaVersion !== SCHEMA_VERSION) return fail("schemaVersion", `不支持的 schemaVersion ${String(profile.schemaVersion)}`);
    if (typeof profile.id !== "string" || profile.id === "") return fail("id", "标识必须是非空字符串");
    if (typeof profile.name !== "string" || profile.name === "") return fail("name", "名称必须是非空字符串");
    const fieldsError = checkFields(profile);
    if (fieldsError) return fieldsError;
    const byId = fieldsById(profile);
    const projectError = checkProject(profile.project, byId);
    if (projectError) return projectError;
    for (const stage of STAGES) {
      const commandError = checkCommand(profile, stage, byId);
      if (commandError) return commandError;
    }
    return { ok: true };
  }
  function resolveArgItem({ field, spread, value, args }) {
    if (spread) {
      if (Array.isArray(value) === false) return fail(field.id, "字段值必须是参数数组");
      for (const element of value) {
        if (typeof element !== "string") return fail(field.id, "参数数组元素必须是字符串");
        args.push(element);
      }
      return null;
    }
    if (field.type === "text" || field.type === "path") {
      if (typeof value !== "string") return fail(field.id, "字段值必须是字符串");
      args.push(value);
      return null;
    }
    if (field.type === "enum") {
      if (typeof value !== "string") return fail(field.id, "枚举值必须是字符串");
      const option = field.options.find((candidate) => candidate.value === value);
      if (option === void 0) return fail(field.id, `枚举值无效 ${value}`);
      args.push(...option.args ?? []);
      return null;
    }
    if (field.type === "switch") {
      if (typeof value !== "boolean") return fail(field.id, "开关值必须是布尔值");
      if (value) args.push(...field.args ?? []);
      return null;
    }
    return fail(field.id, "参数数组字段只能展开引用");
  }
  var isSyncProfile = (profile) => profile?.run?.sync === "rsync";
  var syncTargetError = (profile, target) => isSyncProfile(profile) && target && target.type !== "local" ? "同步配置的「运行于」请选择本机，服务器填在远端目录中。" : null;
  function syncArgument(id, value, args) {
    if (id === "exclude") {
      if (!Array.isArray(value) || value.some((pattern) => typeof pattern !== "string" || !pattern.trim() || /[\x00-\x1f\x7f]|^[+-] |^!$|\$\{/.test(pattern))) {
        return fail(id, "请填写排除模式，如 *.log，不支持变量、清空或反选规则");
      }
      for (const pattern of value) args.push(`--exclude=${pattern}`);
      return null;
    }
    if (typeof value !== "string") return fail(id, "路径必须是字符串");
    if (id === "source") {
      if (!value.trim() || /[\x00-\x1f\x7f:\\]|^\/|\$\{/.test(value) || value.split("/").includes("..")) {
        return fail(id, "请使用相对运行目录的本机路径，如 ./api/，用 / 分隔");
      }
      if (value.split("/").some(excludedSyncSource)) return fail(id, "源路径包含默认排除的隐藏项、依赖目录或密钥名");
    } else {
      const match = /^(?:[\w.][\w.-]*@)?(?:\w[\w.-]*|\[[\da-f:]+\]):(\/[^\x00-\x1f\x7f\\]+)$/i.exec(value);
      const parts = match?.[1].split("/") ?? [];
      if (/^[a-z]:/i.test(value) || value.includes("${") || !parts.some((part) => part.trim() && part !== ".") || parts.includes("..")) {
        return fail(id, "请填写 SSH 主机和远端非根目录，如 user@build-box:/srv/api/");
      }
      if (!value.endsWith("/")) value += "/";
    }
    args.push(value);
    return null;
  }
  function resolveSdkCommand(profile, stage, values) {
    if (STAGES.includes(stage) === false) return fail("stage", `未知阶段 ${String(stage)}`);
    profile = profileForValues(profile, values);
    const validation = validateSdkProfile(profile);
    if (validation.ok === false) return validation;
    const command = profile[stage];
    if (isObject(command) === false) return fail(stage, MISSING_COMMAND_REASON[stage]);
    let commandName;
    if (typeof command.executable === "string") {
      commandName = command.executable;
    } else {
      const id = command.executable.field;
      const value = valueAt(values, id);
      if (isAbsent(value)) return fail(id, "缺少可执行文件值");
      if (typeof value !== "string") return fail(id, "字段值必须是字符串");
      commandName = value;
    }
    const byId = fieldsById(profile);
    const args = [];
    for (const item of command.args ?? []) {
      if (typeof item === "string") {
        args.push(item);
        continue;
      }
      const spread = Object.hasOwn(item, "spread");
      const id = spread ? item.spread : item.field;
      const field = byId.get(id);
      const value = valueAt(values, id);
      if (isAbsent(value)) {
        if ((field.requiredFor ?? []).includes(stage)) return fail(id, "缺少必填字段值");
        continue;
      }
      const itemError = isSyncProfile(profile) && stage === "run" && ["source", "destination", "exclude"].includes(id) ? syncArgument(id, value, args) : resolveArgItem({ field, spread, value, args });
      if (itemError) return itemError;
    }
    return { ok: true, command: commandName, args };
  }

  // src/model/drag-motion.js
  var DRAG_THRESHOLD_PX = 4;
  function dragTravelOf({ last, current, distance = 0 }) {
    return distance + Math.hypot((current?.x ?? 0) - (last?.x ?? 0), (current?.y ?? 0) - (last?.y ?? 0));
  }
  function dragEnteredOf({ distance = 0, dragging = false, threshold = DRAG_THRESHOLD_PX }) {
    return dragging === true || distance > threshold;
  }

  // src/client-draft-sort.js
  var SCROLL_EDGE = 40;
  var SCROLL_STEP = 8;
  function scrollParent(node, view) {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(view.getComputedStyle(el).overflowY)) return el;
    }
    return node.ownerDocument.scrollingElement;
  }
  function beginDrag(event, session, commit) {
    const grip = event.currentTarget;
    const source = grip.parentElement;
    const list2 = source.parentElement;
    const doc = grip.ownerDocument;
    const view = doc.defaultView;
    const { pointerId } = event;
    const rows = [...list2.querySelectorAll(":scope > .rd-sort-item")];
    const from = rows.indexOf(source);
    const scroll = scrollParent(list2, view);
    const style = scroll && view.getComputedStyle(scroll);
    const insetTop = parseFloat(style?.scrollPaddingTop) || 0;
    const insetBottom = parseFloat(style?.scrollPaddingBottom) || 0;
    const controller = new view.AbortController();
    const { signal } = controller;
    let marker = null;
    let frame = null;
    let dragging = false;
    let last = { x: event.clientX, y: event.clientY };
    let distance = 0;
    function locate(x, y) {
      const row = doc.elementFromPoint(x, y)?.closest(".rd-sort-item");
      const index = rows.indexOf(row);
      if (index < 0) return null;
      const rect = row.getBoundingClientRect();
      const after = y >= (rect.top + rect.bottom) / 2;
      const insert = index + (after ? 1 : 0);
      const to = insert > from ? insert - 1 : insert;
      return to === from ? null : { row, to, line: after ? "rd-row--drop-after" : "rd-row--drop-before" };
    }
    function markTarget() {
      const target = locate(last.x, last.y);
      if (marker?.row === target?.row && marker?.line === target?.line) return;
      marker?.row.classList.remove(marker.line);
      marker = target;
      marker?.row.classList.add(marker.line);
    }
    function preview() {
      if (frame !== null) view.cancelAnimationFrame(frame);
      frame = null;
      markTarget();
      if (!scroll) return;
      const { x, y } = last;
      const rect = scroll.getBoundingClientRect();
      const top = Math.max(0, rect.top);
      const bottom = Math.min(view.innerHeight, rect.bottom);
      if (x < rect.left || x > rect.right || y < top || y > bottom) return;
      const step = y < top + insetTop + SCROLL_EDGE ? -SCROLL_STEP : y > bottom - insetBottom - SCROLL_EDGE ? SCROLL_STEP : 0;
      if (step) frame = view.requestAnimationFrame(() => {
        frame = null;
        scroll.scrollTop += step;
        markTarget();
      });
    }
    function cancel() {
      session.cancel = null;
      controller.abort();
      if (frame !== null) view.cancelAnimationFrame(frame);
      marker?.row.classList.remove(marker.line);
      source.classList.remove("rd-row--dragging");
      if (grip.hasPointerCapture?.(pointerId)) grip.releasePointerCapture(pointerId);
    }
    function end(e) {
      if (e.pointerId !== pointerId) return;
      const target = e.type === "pointerup" && dragging && grip.isConnected ? locate(e.clientX, e.clientY) : null;
      cancel();
      if (target) commit(grip, from, target.to);
    }
    grip.setPointerCapture?.(pointerId);
    grip.addEventListener("lostpointercapture", end, { signal });
    view.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      const current = { x: e.clientX, y: e.clientY };
      distance = dragTravelOf({ last, current, distance });
      last = current;
      dragging = dragEnteredOf({ distance, dragging });
      if (!dragging) return;
      source.classList.add("rd-row--dragging");
      preview();
    }, { signal });
    doc.addEventListener("scroll", (e) => {
      if (dragging && e.target.contains(list2)) preview();
    }, { capture: true, signal });
    view.addEventListener("pointerup", end, { signal });
    view.addEventListener("pointercancel", end, { signal });
    view.addEventListener("blur", cancel, { signal });
    view.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }, { capture: true, signal });
    session.cancel = cancel;
  }
  function useDraftSort({ h, hooks, draft, items, disabled, onSort }) {
    const [session] = hooks.useState(() => ({ cancel: null, focus: null }));
    hooks.useEffect(() => {
      if (session.focus) {
        const { list: list2, to, keyboard } = session.focus;
        session.focus = null;
        const grip = list2.querySelectorAll(".rd-sort-grip")[to];
        grip?.focus({ preventScroll: true });
        if (keyboard) grip?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
      return () => session.cancel?.();
    }, [draft, disabled, session]);
    function commit(grip, from, to, keyboard = false) {
      if (grip === grip.ownerDocument.activeElement) {
        session.focus = { list: grip.parentElement.parentElement, to, keyboard };
      }
      const next = items.slice();
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      onSort(next, from, to);
    }
    return (index, label) => disabled || items.length < 2 ? null : h("button", {
      key: "grip",
      type: "button",
      className: "rd-sort-grip",
      "aria-label": `拖动排序：${label}，第 ${index + 1} 项，共 ${items.length} 项`,
      "aria-keyshortcuts": "ArrowUp ArrowDown",
      title: "拖动排序，或聚焦后按上下方向键移动",
      onPointerDown: (event) => {
        if (event.button !== 0 || event.isPrimary === false) return;
        session.cancel?.();
        beginDrag(event, session, commit);
      },
      onKeyDown: (event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        event.stopPropagation();
        const to = index + (event.key === "ArrowUp" ? -1 : 1);
        if (to < 0 || to >= items.length) return;
        session.cancel?.();
        commit(event.currentTarget, index, to, true);
      }
    });
  }

  // src/client-run-hooks.js
  var HOOK_OPTIONS = Object.freeze([
    { id: "build", label: "构建" },
    { id: "reference", label: "引用另一运行配置" },
    { id: "script", label: "执行脚本" }
  ]);
  var KIND_LABEL = Object.freeze({
    build: "构建",
    reference: "引用另一运行配置",
    script: "执行脚本"
  });
  var STYLE = `
.rd-hooks{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.rd-hooks__toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.rd-hooks__title{font-weight:500}
.rd-hooks__add-wrap{position:relative;display:inline-flex}
.rd-hooks__kind-menu{position:absolute;z-index:1;top:100%;left:0;display:flex;flex-direction:column;min-width:160px;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-shadow-lv3)}
.rd-hooks__kind-option{text-align:left;padding:6px 10px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;cursor:pointer}
.rd-hooks__kind-option:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.rd-hooks__kind-option:disabled{opacity:0.5;cursor:not-allowed}
.rd-hooks__list{display:flex;flex-direction:column}
.rd-hooks__list>.rd-sort-item{display:flex;align-items:center;min-width:0}
.rd-hooks__list>.rd-sort-item:not(:last-child){padding-bottom:2px}
.rd-hooks__row{display:flex;flex:1;min-width:0;align-items:center;gap:8px;min-height:32px;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;cursor:pointer;text-align:left}
.rd-hooks__row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rd-hooks__row--selected{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}
.rd-hooks__order{min-width:16px;color:var(--dsw-alias-label-tertiary)}
.rd-hooks__row-kind{color:var(--dsw-alias-label-secondary);white-space:nowrap}
.rd-hooks__row-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rd-hooks__empty{padding:24px 0;text-align:center;color:var(--dsw-alias-label-secondary)}
.rd-hooks__editor{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
.rd-hooks__field{display:flex;flex-direction:column;gap:4px}
.rd-hooks__field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.rd-hooks__input,.rd-hooks__select,.rd-hooks__textarea{width:100%;box-sizing:border-box;padding:4px 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:inherit;font:inherit}
.rd-hooks__select:focus-visible,.rd-hooks__input:focus-visible,.rd-hooks__textarea:focus-visible,.rd-hooks__row:focus-visible,.rd-hooks__kind-option:focus-visible,.rd-hooks button:focus-visible,.rd-hooks__form-option input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.rd-hooks__field-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.rd-hooks button:disabled{opacity:0.5;cursor:not-allowed}
.rd-hooks__form{margin:0;display:flex;flex-direction:row;gap:12px;padding:0 0 4px}
.rd-hooks__form-option{display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.rd-hooks__form-option input{margin:0}
`;
  var scriptFormOf = (item) => typeof item.file === "string" ? "file" : "text";
  var stringListOf = (value) => Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  var scriptTextOf = (item) => ({ kind: "script", command: typeof item.command === "string" ? item.command : "" });
  var scriptFileOf = (item) => ({
    kind: "script",
    file: typeof item.file === "string" ? item.file : "",
    interpreter: typeof item.interpreter === "string" ? item.interpreter : "",
    interpreterArgs: stringListOf(item.interpreterArgs),
    args: stringListOf(item.args)
  });
  function isHook(value) {
    if (value === null || typeof value !== "object") return false;
    if (value.kind === "build") return true;
    if (value.kind === "reference") return typeof value.configId === "string";
    if (value.kind === "script") return typeof value.command === "string" || typeof value.file === "string";
    return false;
  }
  function hooksOfDraft(draft) {
    return Array.isArray(draft?.hooks) ? draft.hooks.filter(isHook) : [];
  }
  function hasBuild(list2) {
    return list2.some((item) => item.kind === "build");
  }
  function configName(configs, configId) {
    const found = (configs ?? []).find((item) => item.configId === configId);
    return found?.label?.trim() || found?.name?.trim() || "";
  }
  function createRunHooks({ h, hooks, toolIcon }) {
    const styleNode = () => h("style", {
      key: "style",
      "data-plugin": "@mzzsfy/dsh-run-dashboard",
      dangerouslySetInnerHTML: { __html: STYLE }
    });
    const icon = (name, fallback) => toolIcon?.(name) ?? fallback;
    function ArgumentsField({ field: fieldName, label: fieldLabel, value, textProps, serialize }) {
      const [editing, setEditing] = hooks.useState(null);
      const formatted = formatArguments(value);
      const text3 = editing !== null && editing.formatted === formatted ? editing.text : formatted;
      return h(
        "label",
        { className: "rd-hooks__field" },
        h("span", { className: "rd-hooks__field-label" }, fieldLabel),
        h("input", {
          type: "text",
          className: "rd-hooks__input",
          "data-hook-field": fieldName,
          value: text3,
          ...textProps,
          spellCheck: false,
          placeholder: "空格分隔，双引号分组",
          onChange: (event) => {
            const next = event.currentTarget.value;
            setEditing({ text: next, formatted: formatArguments(parseArguments(next)) });
            serialize(parseArguments(next));
          },
          onBlur: () => setEditing(null)
        })
      );
    }
    return function RunHooks({ draft, configs, profile, onEdit, disabled, textProps = { disabled } }) {
      const list2 = hooksOfDraft(draft);
      const [selected, setSelected] = hooks.useState(null);
      const [editing, setEditing] = hooks.useState(null);
      const [kindMenu, setKindMenu] = hooks.useState(false);
      const selectedIndex = selected !== null && selected < list2.length ? selected : null;
      const editIndex = editing !== null && editing < list2.length ? editing : null;
      const emit = (next) => onEdit?.({ hooks: next });
      const selfId = draft?.configId;
      const buildDisabledReason = hasBuild(list2) ? "已包含构建步骤" : void 0;
      const add = (kind) => {
        setKindMenu(false);
        let item2;
        if (kind === "build") {
          if (buildDisabledReason !== void 0) return;
          item2 = profile?.build ? { kind: "build" } : { kind: "build", command: "" };
        } else if (kind === "reference") {
          item2 = { kind: "reference", configId: "" };
        } else {
          item2 = { kind: "script", command: "" };
        }
        setSelected(list2.length);
        setEditing(list2.length);
        emit([...list2, item2]);
      };
      const replace = (index, item2) => {
        const next = list2.map((entry, i) => i === index ? item2 : entry);
        emit(next);
      };
      const remove = (index) => {
        setSelected(null);
        setEditing((prev) => prev === null ? null : prev === index ? null : prev > index ? prev - 1 : prev);
        emit(list2.filter((_, i) => i !== index));
      };
      const reorder = (next, from, to) => {
        const follow = (index) => {
          if (index === null) return null;
          if (index === from) return to;
          if (from < index && index <= to) return index - 1;
          if (to <= index && index < from) return index + 1;
          return index;
        };
        setSelected(follow);
        setEditing(follow);
        emit(next);
      };
      const grip = useDraftSort({ h, hooks, draft, items: list2, disabled, onSort: reorder });
      const optionDisabled = {
        build: buildDisabledReason !== void 0,
        reference: false,
        script: false
      };
      const kindItems = HOOK_OPTIONS.map((option) => h("button", {
        key: option.id,
        type: "button",
        role: "menuitem",
        className: "rd-hooks__kind-option",
        "data-hook-kind": option.id,
        disabled: disabled || optionDisabled[option.id],
        title: option.id === "build" ? buildDisabledReason : void 0,
        onClick: () => add(option.id)
      }, option.label));
      const addMenu = kindMenu ? h("div", {
        key: "kind-menu",
        className: "rd-hooks__kind-menu",
        role: "menu",
        "aria-label": "启动前任务类型",
        onMouseDown: (event) => event.preventDefault(),
        onBlur: (event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setKindMenu(false);
        }
      }, kindItems) : null;
      const referenceOptions = (currentItem) => {
        const entries = (configs ?? []).filter((item2) => item2.configId !== selfId);
        const options = [h("option", { key: "__empty", value: "" }, "请选择配置"), ...entries.map((item2) => h("option", { key: item2.configId, value: item2.configId }, item2.label?.trim() || item2.name?.trim() || item2.configId))];
        if (currentItem.configId !== "" && !entries.some((item2) => item2.configId === currentItem.configId)) {
          const missingName = configName(configs, currentItem.configId);
          options.push(h("option", { key: "__missing", value: currentItem.configId, disabled: true }, `${missingName || "配置已缺失"}（${currentItem.configId}）`));
        }
        return options;
      };
      const fileOf = (item2) => typeof item2.file === "string" ? item2.file : "";
      const scriptLabel = (item2) => {
        if (scriptFormOf(item2) === "file") {
          const file = fileOf(item2).trim();
          return file === "" ? "执行脚本" : file;
        }
        const command = typeof item2.command === "string" ? item2.command : "";
        return command.trim() === "" ? "执行脚本" : command;
      };
      const rowLabel = (item2) => {
        if (item2.kind === "build") return Object.hasOwn(item2, "command") ? item2.command || "请填写构建命令" : "SDK 模板";
        if (item2.kind === "script") return scriptLabel(item2);
        if (item2.configId === "") return "引用另一运行配置";
        const missingName = configName(configs, item2.configId);
        return missingName || `配置已缺失（${item2.configId}）`;
      };
      const rows = list2.length === 0 ? [h("div", { key: "empty", className: "rd-hooks__empty" }, "启动前没有要运行的任务")] : list2.map((item2, index) => h(
        "div",
        { key: `row-${index}`, role: "listitem", className: "rd-sort-item" },
        grip(index, rowLabel(item2)),
        h(
          "button",
          {
            type: "button",
            className: index === selectedIndex ? "rd-hooks__row rd-hooks__row--selected" : "rd-hooks__row",
            "data-hook-row": index,
            "data-hook-kind": item2.kind,
            "aria-pressed": index === selectedIndex ? "true" : "false",
            onClick: () => {
              setSelected(index);
              if (textProps.readOnly) setEditing(index);
            }
          },
          h("span", { key: "order", className: "rd-hooks__order" }, String(index + 1)),
          h("span", { key: "kind", className: "rd-hooks__row-kind" }, KIND_LABEL[item2.kind]),
          h("span", { key: "label", className: "rd-hooks__row-label" }, rowLabel(item2))
        )
      ));
      let editor = null;
      const item = editIndex === null ? null : list2[editIndex];
      if (item?.kind === "build") {
        const custom = Object.hasOwn(item, "command");
        const update = (field, value) => {
          const next = { ...item };
          if (value === "" && field !== "command") delete next[field];
          else next[field] = value;
          replace(editIndex, next);
        };
        const input = (field, label, placeholder, type = "text") => h(
          "label",
          { key: field, className: "rd-hooks__field" },
          h("span", { className: "rd-hooks__field-label" }, label),
          h("input", {
            ...textProps,
            className: "rd-hooks__input",
            type,
            placeholder,
            "data-hook-field": field,
            value: item[field] ?? "",
            ...type === "number" && { min: 1, step: 1 },
            onChange: (event) => {
              const value = event.currentTarget.value;
              update(field, value && type === "number" ? Number(value) : value);
            }
          })
        );
        editor = h(
          "div",
          { key: "edi:b", className: "rd-hooks__editor", "data-hook-editor": "build" },
          profile?.build || !custom ? h(
            "div",
            { key: "mode", className: "rd-hooks__form", role: "radiogroup", "aria-label": "构建方式" },
            [["template", "SDK 模板"], ["custom", "自定义命令"]].map(([value, text3]) => h(
              "label",
              { key: value, className: "rd-hooks__form-option" },
              h("input", {
                type: "radio",
                name: "rd-hooks-build-form",
                value,
                "data-hook-field": "buildForm",
                checked: custom === (value === "custom"),
                disabled: disabled || value === "template" && !profile?.build,
                onChange: () => replace(editIndex, value === "custom" ? { kind: "build", command: "" } : { kind: "build" })
              }),
              text3
            ))
          ) : null,
          custom ? input("command", "构建命令", "如 npm") : h("span", { className: "rd-hooks__note" }, profile?.build ? "使用当前 SDK 的编译命令" : "当前模板不支持构建，请改用自定义命令或删除此步骤。"),
          custom && h(ArgumentsField, { field: "args", label: "构建参数", value: item.args ?? [], textProps, serialize: (args) => update("args", args.length ? args : "") }),
          custom && input("cwd", "构建目录", "留空跟随运行目录"),
          custom && input("timeoutMs", "构建超时（毫秒）", "正整数毫秒，留空用默认值", "number")
        );
      } else if (item?.kind === "reference") {
        editor = h(
          "div",
          { key: "edi:r", className: "rd-hooks__editor", "data-hook-editor": "reference" },
          h(
            "label",
            { key: "label", className: "rd-hooks__field" },
            h("span", { className: "rd-hooks__field-label" }, "配置"),
            h("select", {
              className: "rd-hooks__select",
              "data-hook-field": "configId",
              value: item.configId,
              disabled,
              onChange: (event) => replace(editIndex, { kind: "reference", configId: event.currentTarget.value })
            }, referenceOptions(item))
          )
        );
      } else if (item?.kind === "script") {
        const form = scriptFormOf(item);
        const file = typeof item.file === "string" ? item.file : "";
        const interpreter = typeof item.interpreter === "string" ? item.interpreter : "";
        const interpreterArgs = stringListOf(item.interpreterArgs);
        const args = stringListOf(item.args);
        const textOf4 = (value) => typeof value === "string" ? value : "";
        const formOption = (value, label) => h(
          "label",
          { key: `form-${value}`, className: "rd-hooks__form-option" },
          h("input", {
            type: "radio",
            name: "rd-hooks-script-form",
            value,
            checked: form === value,
            "data-hook-field": "scriptForm",
            disabled,
            onChange: () => {
              if (form === value) return;
              replace(editIndex, value === "file" ? scriptFileOf(item) : scriptTextOf(item));
            }
          }),
          label
        );
        const fileFields = {
          kind: "script",
          file,
          interpreter,
          interpreterArgs,
          args
        };
        const filePatch = (fields2) => replace(editIndex, { ...fileFields, ...fields2 });
        editor = h(
          "div",
          { key: "edi:s", className: "rd-hooks__editor", "data-hook-editor": "script" },
          h("div", { key: "form", className: "rd-hooks__form", role: "radiogroup", "aria-label": "脚本形式" }, [
            formOption("text", "脚本文本"),
            formOption("file", "脚本文件")
          ]),
          form === "file" ? [
            h(
              "label",
              { key: "file", className: "rd-hooks__field" },
              h("span", { className: "rd-hooks__field-label" }, "脚本文件"),
              h("input", {
                type: "text",
                className: "rd-hooks__input",
                "data-hook-field": "file",
                value: file,
                ...textProps,
                spellCheck: false,
                placeholder: "脚本文件路径",
                onChange: (event) => filePatch({ file: event.currentTarget.value })
              })
            ),
            h(
              "label",
              { key: "interpreter", className: "rd-hooks__field" },
              h("span", { className: "rd-hooks__field-label" }, "解释器"),
              h("input", {
                type: "text",
                className: "rd-hooks__input",
                "data-hook-field": "interpreter",
                value: interpreter,
                ...textProps,
                spellCheck: false,
                placeholder: "必填:解释器路径",
                onChange: (event) => filePatch({ interpreter: event.currentTarget.value })
              }),
              interpreter.trim() === "" ? h("span", { className: "rd-hooks__field-error", "data-hook-error": "interpreter" }, "解释器路径必填") : null
            ),
            h(ArgumentsField, { key: "interpreterArgs", field: "interpreterArgs", label: "解释器参数", value: interpreterArgs, textProps, serialize: (next) => filePatch({ interpreterArgs: next }) }),
            h(ArgumentsField, { key: "args", field: "args", label: "脚本参数", value: args, textProps, serialize: (next) => filePatch({ args: next }) })
          ] : h(
            "label",
            { key: "label", className: "rd-hooks__field" },
            h("span", { className: "rd-hooks__field-label" }, "脚本文本"),
            h("textarea", {
              className: "rd-hooks__textarea",
              rows: 3,
              "data-hook-field": "command",
              value: textOf4(item.command),
              ...textProps,
              spellCheck: false,
              placeholder: "在当前运行目标中执行的脚本",
              onChange: (event) => replace(editIndex, { ...scriptTextOf(item), command: event.currentTarget.value })
            })
          )
        );
      }
      const toolbar = h("div", { key: "toolbar", className: "rd-hooks__toolbar" }, [
        h("span", { key: "title", className: "rd-hooks__title" }, "启动前"),
        h(
          "span",
          { key: "add-wrap", className: "rd-hooks__add-wrap" },
          h("button", {
            key: "add",
            type: "button",
            className: "rd-button rd-hooks__add",
            "data-hook-action": "add",
            "aria-haspopup": "menu",
            "aria-expanded": kindMenu,
            "aria-label": "添加启动前任务",
            disabled: disabled || HOOK_OPTIONS.every((option) => optionDisabled[option.id]),
            onClick: () => setKindMenu(!kindMenu)
          }, "添加"),
          addMenu
        ),
        h("button", {
          key: "edit",
          type: "button",
          className: "rd-button rd-hooks__edit",
          "data-hook-action": "edit",
          disabled: disabled || selectedIndex === null,
          onClick: () => {
            if (selectedIndex !== null) setEditing(selectedIndex);
          }
        }, "编辑"),
        h("button", {
          key: "remove",
          type: "button",
          className: "rd-button rd-hooks__remove",
          "data-hook-action": "remove",
          disabled: disabled || selectedIndex === null,
          onClick: () => {
            if (selectedIndex !== null) remove(selectedIndex);
          }
        }, "删除")
      ]);
      const parts = [toolbar, h("div", { key: "list", className: "rd-hooks__list", role: "list" }, rows)];
      if (editor !== null) parts.push(editor);
      return h("div", { key: "run-hooks", className: "rd-hooks", "data-run-hooks": "" }, [styleNode(), ...parts]);
    };
  }

  // src/lib/state.mjs
  var NON_TERMINAL_STATES = Object.freeze([
    "queued",
    "building",
    "starting",
    "running",
    "stopping",
    "restarting",
    "stop-unconfirmed-live",
    "stop-unconfirmed-cleanup"
  ]);
  var TERMINAL_STATES = Object.freeze([
    "exited",
    "stopped",
    "failed-spawn",
    "failed-beforeRun",
    "failed-build",
    "failed-exit"
  ]);
  var UNKNOWN_EXIT_CODE = -1;
  var exitCodeOf = (value) => Number.isInteger(value) ? value : UNKNOWN_EXIT_CODE;
  var ALL_STATES = Object.freeze([...NON_TERMINAL_STATES, ...TERMINAL_STATES]);
  var STATE_SET = new Set(ALL_STATES);
  var isKnownState = (state) => STATE_SET.has(state);
  var TERMINAL_SET = new Set(TERMINAL_STATES);
  var isTerminal = (state) => TERMINAL_SET.has(state);
  var NORMAL_STOP_STATES = Object.freeze(["exited", "stopped"]);
  var NORMAL_STOP_SET = new Set(NORMAL_STOP_STATES);
  var isNormalStop = (state) => NORMAL_STOP_SET.has(state);
  var isConfirmedTerminal = (state) => TERMINAL_SET.has(state);
  var UNCONFIRMED_STATES = Object.freeze(["stop-unconfirmed-live", "stop-unconfirmed-cleanup"]);
  var UNCONFIRMED_SET = new Set(UNCONFIRMED_STATES);
  var isUnconfirmed = (state) => UNCONFIRMED_SET.has(state);
  var PREPARING_STATES = Object.freeze(["queued", "building", "starting", "restarting"]);
  var PREPARING_SET = new Set(PREPARING_STATES);
  var BADGES = Object.freeze({
    PREPARING: "准备中",
    RUNNING: "运行中",
    STOPPED: "已停止"
  });
  var BADGE_OF = Object.freeze({
    queued: BADGES.PREPARING,
    building: BADGES.PREPARING,
    starting: BADGES.PREPARING,
    restarting: BADGES.PREPARING,
    running: BADGES.RUNNING,
    stopping: BADGES.RUNNING,
    "stop-unconfirmed-live": BADGES.RUNNING,
    "stop-unconfirmed-cleanup": BADGES.STOPPED,
    exited: BADGES.STOPPED,
    stopped: BADGES.STOPPED,
    "failed-spawn": BADGES.STOPPED,
    "failed-beforeRun": BADGES.STOPPED,
    "failed-build": BADGES.STOPPED,
    "failed-exit": BADGES.STOPPED
  });
  function badgeOf(state) {
    const badge = BADGE_OF[state];
    if (badge === void 0) throw new Error(`未知内部状态: ${state}`);
    return badge;
  }
  var AUX_OF = Object.freeze({
    stopping: "停止处理中",
    "stop-unconfirmed-live": "停止未确认",
    "stop-unconfirmed-cleanup": "停止清理未确认"
  });
  function auxiliaryMarkOf(state) {
    return AUX_OF[state] ?? null;
  }
  var FAILED_STATES = Object.freeze(["failed-spawn", "failed-beforeRun", "failed-build", "failed-exit"]);
  var FAILED_SET = new Set(FAILED_STATES);
  var hasFailureMark = (state) => FAILED_SET.has(state);
  var FAILURE_CAUSE = Object.freeze({
    SPAWN: "failed-spawn",
    BEFORE_RUN: "failed-beforeRun",
    BUILD: "failed-build",
    EXIT: "failed-exit",
    INTERRUPTED: "interrupted",
    USER_STOP: "user-stop"
  });
  var STOP_PATH_STATES = Object.freeze(["stopping"]);
  var STOP_PATH_SET = new Set(STOP_PATH_STATES);
  var INTERRUPTED_FROM_VALUES = Object.freeze(["running", "stopping"]);
  var INTERRUPTED_FROM_SET = new Set(INTERRUPTED_FROM_VALUES);
  var PROBE_RESULTS = Object.freeze({
    RUNNING: "running",
    EXITED_CARRIER_CLEAN: "exited-carrier-clean",
    EXITED_CARRIER_DIRTY: "exited-carrier-dirty",
    FAILED: "probe-failed"
  });
  function countsAsRunning(state) {
    return state === "running";
  }
  var displayRunState = (record) => countsAsRunning(record.state) && record.environmentPending ? "starting" : record.state;
  function countsAsPendingConfirmation(state) {
    return UNCONFIRMED_SET.has(state);
  }

  // src/model/list-search.js
  var IDLE_STATE = "idle";
  var IDLE_SEARCH_WORDS = "空闲 未运行 尚无记录";
  var FAILED_SEARCH_WORDS = "失败 运行失败";
  var textOf2 = (value) => typeof value === "string" || typeof value === "number" ? String(value) : "";
  var appendValue = (parts, value) => {
    if (Array.isArray(value)) {
      for (const item of value) appendValue(parts, item);
    } else if (typeof value === "string" || typeof value === "number") {
      const text3 = textOf2(value).trim();
      if (text3 !== "") parts.push(text3);
    }
  };
  var normalizedText = (parts) => parts.join("\n").toLowerCase().replaceAll("\\", "/");
  function stateSearchTextOf(state) {
    const value = typeof state === "string" && state !== "" ? state : IDLE_STATE;
    if (value === IDLE_STATE) return `${IDLE_STATE} ${IDLE_SEARCH_WORDS}`;
    if (isKnownState(value) === false) return value;
    const parts = [value, badgeOf(value), auxiliaryMarkOf(value)];
    if (value === "queued") parts.push("排队");
    if (FAILED_STATES.includes(value)) parts.push(FAILED_SEARCH_WORDS);
    if (value === "stopped") parts.push("已停止 停止");
    if (NON_TERMINAL_STATES.includes(value)) parts.push("活动");
    return parts.filter((part) => part !== null).join(" ");
  }
  function configSearchTextOf(config) {
    const parts = [];
    if (config === null || typeof config !== "object") return "";
    appendValue(parts, [
      config.label,
      config.name,
      config.configId,
      config.command,
      config.args,
      config.options?.cwd,
      config.cwd,
      config.group,
      config.sdkProfileId,
      config.targetId
    ]);
    if (Array.isArray(config.hooks)) {
      for (const hook of config.hooks) {
        if (hook === null || typeof hook !== "object") continue;
        appendValue(parts, [
          hook.kind,
          hook.configId,
          hook.command,
          hook.cwd,
          hook.file,
          hook.interpreter,
          hook.interpreterArgs,
          hook.args
        ]);
      }
    }
    return normalizedText(parts);
  }
  function recordSearchTextOf(record) {
    if (record === null || typeof record !== "object") return "";
    const parts = [];
    const exit = isTerminal(record.state) === true ? `退出码 ${exitCodeOf(record.exitCode)}` : Number.isInteger(record.exitCode) ? `退出码 ${record.exitCode}` : null;
    appendValue(parts, [
      record.runId,
      record.configId,
      record.configLabel,
      record.group,
      record.workspace,
      record.failureStage,
      record.failureDetail,
      exit
    ]);
    parts.push(stateSearchTextOf(record.state));
    return normalizedText(parts);
  }
  function listSearchTokens(query) {
    if (typeof query !== "string") return [];
    return query.toLowerCase().replaceAll("\\", "/").trim().split(/\s+/).filter((token) => token !== "");
  }
  function createListSearch(query) {
    const tokens = listSearchTokens(query);
    const active = tokens.length > 0;
    const matches = (searchText) => {
      if (active === false) return true;
      const haystack = typeof searchText === "string" ? searchText.toLowerCase().replaceAll("\\", "/") : "";
      return tokens.every((token) => haystack.includes(token));
    };
    return { active, matches };
  }

  // src/model/scan-view.js
  var SCAN_KIND_LABELS = Object.freeze({
    node: "Node.js",
    deno: "Deno",
    python: "Python",
    go: "Go",
    rust: "Rust",
    java: "Java / Kotlin（Spring Boot）",
    dotnet: ".NET",
    php: "PHP",
    ruby: "Ruby",
    elixir: "Elixir",
    scala: "Scala",
    dart: "Dart / Flutter",
    swift: "Swift"
  });
  var KIND_ORDER = Object.freeze(Object.keys(SCAN_KIND_LABELS));
  var WORKSPACE_FOLDER_TOKEN = "${workspaceFolder}";
  var SCAN_GROUP_DIMENSION_LANGUAGE = "language";
  var SCAN_GROUP_DIMENSION_FOLDER = "folder";
  var SCAN_GROUP_DIMENSIONS = Object.freeze([
    SCAN_GROUP_DIMENSION_LANGUAGE,
    SCAN_GROUP_DIMENSION_FOLDER
  ]);
  var SCAN_GROUP_DIMENSION_LABELS = Object.freeze({
    [SCAN_GROUP_DIMENSION_LANGUAGE]: "语言类型",
    [SCAN_GROUP_DIMENSION_FOLDER]: "文件夹"
  });
  var DEFAULT_SCAN_GROUP_OPTIONS = Object.freeze({
    [SCAN_GROUP_DIMENSION_LANGUAGE]: true,
    [SCAN_GROUP_DIMENSION_FOLDER]: true
  });
  var IMPORT_FAILURE_TEXTS = Object.freeze({
    "scan-selection-changed": "识别结果已变化，请重新识别",
    "label-taken": "配置名冲突，请重新识别",
    "keys-required": "没有可添加的运行方式，请重新选择",
    "config/conflict": "配置已被其他修改，请重新打开编辑器后再试",
    "config/externally-modified": "配置已被其他修改，请重新打开编辑器后再试",
    "config/stale-revision": "配置已被其他修改，请重新打开编辑器后再试",
    "config/not-found": "配置已不存在，请重新打开编辑器后再试"
  });
  var SCAN_FAILURE_REASON_TEXTS = Object.freeze({
    "no-workspace": "工作区不可用，请重新打开工作区后再试",
    "tasks-file-missing": "任务文件缺失，请修复后重试"
  });
  var SCAN_FAILURE_TEXTS = Object.freeze({
    "workspace/unavailable": "工作区不可用，请确认工作区目录存在且可读",
    "store/corrupted": "运行记录文件损坏，请修复后重新加载",
    "config/corrupted": "配置文件损坏，请修复后重试",
    "config/invalid": "配置数据无效，请重试",
    internal: "识别过程出错，请重试",
    network: "网络请求失败，请检查连接后重试"
  });
  function suggestionsOf(result) {
    if (!Array.isArray(result?.suggestions)) return [];
    return result.suggestions.filter((item) => item !== null && typeof item === "object");
  }
  function kindLabelOf(kind) {
    return Object.hasOwn(SCAN_KIND_LABELS, kind) ? SCAN_KIND_LABELS[kind] : kind;
  }
  function keyOf(suggestion) {
    return typeof suggestion?.key === "string" && suggestion.key !== "" ? suggestion.key : null;
  }
  function defaultSelectedKeys(result) {
    const keys = [];
    const seen = /* @__PURE__ */ new Set();
    for (const suggestion of suggestionsOf(result)) {
      const key = keyOf(suggestion);
      if (key === null || suggestion.existing === true || suggestion.selected === false) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys;
  }
  function scanCommandPreview(suggestion) {
    const command = typeof suggestion?.command === "string" ? suggestion.command : "";
    const args = Array.isArray(suggestion?.args) ? suggestion.args.map(String) : [];
    const commandText = command === "" ? "" : formatArguments([command]);
    const argsText = formatArguments(args);
    return [commandText, argsText].filter((text3) => text3 !== "").join(" ");
  }
  function searchableTextOf(suggestion, workspace) {
    const kind = typeof suggestion?.kind === "string" && suggestion.kind !== "" ? suggestion.kind : "unknown";
    const label = suggestion?.label ?? suggestion?.key ?? "";
    const command = typeof suggestion?.command === "string" ? suggestion.command : "";
    const args = Array.isArray(suggestion?.args) ? suggestion.args : [];
    const source = suggestion?.source ?? "";
    const location = scanLocationLabel(workspace, suggestion?.options?.cwd);
    const cwd = typeof suggestion?.options?.cwd === "string" ? suggestion.options.cwd : "";
    return [label, command, ...args, source, location, cwd, kindLabelOf(kind), kind, scanCommandPreview(suggestion)].filter((value) => value !== null && value !== void 0 && value !== "").map((value) => String(value)).join(" ").toLowerCase();
  }
  function normalizedFilter(query) {
    return typeof query === "string" ? query.trim().toLowerCase() : "";
  }
  function filteredSuggestionsOf(result, query) {
    const suggestions = suggestionsOf(result);
    const needle = normalizedFilter(query);
    if (needle === "") return suggestions;
    return suggestions.filter((suggestion) => searchableTextOf(suggestion, result?.workspace).includes(needle));
  }
  function languageGroupOf(suggestion) {
    const raw = typeof suggestion?.kind === "string" ? suggestion.kind.trim() : "";
    const kind = raw === "" || raw === "unknown" ? "unknown" : raw;
    return {
      key: `language:${kind}`,
      kind,
      label: kind === "unknown" ? "其他" : kindLabelOf(kind)
    };
  }
  function groupSuggestionsByLanguage(suggestions) {
    const byKind = /* @__PURE__ */ new Map();
    for (const suggestion of suggestions) {
      const group = languageGroupOf(suggestion);
      const entry = byKind.get(group.kind);
      if (entry === void 0) byKind.set(group.kind, { ...group, suggestions: [suggestion] });
      else entry.suggestions.push(suggestion);
    }
    const groups = [];
    for (const kind of KIND_ORDER) {
      const group = byKind.get(kind);
      if (group !== void 0) groups.push(group);
    }
    for (const [kind, group] of byKind) {
      if (KIND_ORDER.includes(kind) || kind === "unknown") continue;
      groups.push(group);
    }
    const unknown = byKind.get("unknown");
    if (unknown !== void 0) groups.push(unknown);
    const usedLabels = /* @__PURE__ */ new Set();
    return groups.map((group) => {
      let label = group.label;
      if (usedLabels.has(label)) {
        const suffix = group.kind === "unknown" ? "未识别" : group.kind;
        label = `${group.label}（${suffix}）`;
        let index = 2;
        while (usedLabels.has(label)) {
          label = `${group.label}（${suffix} ${index}）`;
          index += 1;
        }
      }
      usedLabels.add(label);
      return label === group.label ? group : { ...group, label };
    });
  }
  function scanPathOf(value) {
    const text3 = value.trim();
    const windows = text3.includes("\\") || /^[A-Za-z]:/.test(text3);
    const normalized = text3.replaceAll("\\", "/");
    const drive = /^[A-Za-z]:/.exec(normalized);
    const prefix = drive === null ? "" : drive[0];
    const rest = prefix === "" ? normalized : normalized.slice(prefix.length);
    const absolute = rest.startsWith("/");
    const segments = [];
    let escaped = false;
    for (const segment of rest.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.length > 0 && segments[segments.length - 1] !== "..") segments.pop();
        else if (!absolute && prefix === "") {
          segments.push(segment);
          escaped = true;
        }
        continue;
      }
      segments.push(segment);
    }
    const joined = segments.join("/");
    let path;
    if (prefix !== "") path = `${prefix}/${joined}`;
    else if (absolute) path = joined === "" ? "/" : `/${joined}`;
    else path = joined === "" ? "." : joined;
    return { path, prefix, absolute: absolute || prefix !== "", escaped, windows };
  }
  function locationDescriptor(workspace, cwd) {
    if (cwd === null) return { kind: "root" };
    if (typeof cwd !== "string") return { kind: "unknown" };
    const raw = cwd.trim();
    if (raw === "" || raw === WORKSPACE_FOLDER_TOKEN) return { kind: "root" };
    const root = typeof workspace === "string" && workspace.trim() !== "" ? scanPathOf(workspace) : null;
    if (raw.startsWith(`${WORKSPACE_FOLDER_TOKEN}/`) || raw.startsWith(`${WORKSPACE_FOLDER_TOKEN}\\`)) {
      const relative = scanPathOf(raw.slice(WORKSPACE_FOLDER_TOKEN.length + 1).replace(/^[\\/]+/, ""));
      if (relative.absolute || relative.prefix !== "" || relative.escaped) return { kind: "unknown" };
      const windows = root?.windows === true || relative.windows;
      return relative.path === "." ? { kind: "root" } : { kind: "relative", path: relative.path, windows };
    }
    const resolved = scanPathOf(raw);
    if (root !== null) {
      const windows = root.windows || resolved.windows;
      const rootKey = windows ? root.path.toLowerCase() : root.path;
      const resolvedKey = windows ? resolved.path.toLowerCase() : resolved.path;
      if (rootKey === resolvedKey) return { kind: "root" };
      const rootPrefix = root.path.endsWith("/") ? root.path : `${root.path}/`;
      const rootPrefixKey = windows ? rootPrefix.toLowerCase() : rootPrefix;
      if (resolvedKey.startsWith(rootPrefixKey)) {
        const relativePath = resolved.path.slice(rootPrefix.length);
        return relativePath === "" ? { kind: "root" } : { kind: "relative", path: relativePath, windows };
      }
    }
    if (resolved.absolute) return { kind: "external", path: resolved.path, windows: root?.windows === true || resolved.windows };
    if (resolved.escaped) return { kind: "unknown" };
    return resolved.path === "." ? { kind: "root" } : { kind: "relative", path: resolved.path, windows: root?.windows === true || resolved.windows };
  }
  function compareDirectoryPath(left, right) {
    const leftParts = left.split(/[\\/]+/);
    const rightParts = right.split(/[\\/]+/);
    const length = Math.min(leftParts.length, rightParts.length);
    for (let index = 0; index < length; index += 1) {
      if (leftParts[index] === rightParts[index]) continue;
      return leftParts[index] < rightParts[index] ? -1 : 1;
    }
    return leftParts.length - rightParts.length;
  }
  function selectableKeysOfSuggestions(suggestions) {
    const keys = [];
    const seen = /* @__PURE__ */ new Set();
    for (const suggestion of suggestions) {
      const key = keyOf(suggestion);
      if (key === null || suggestion.existing === true || suggestion.reason === "label-taken" || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys;
  }
  function mergeSelectableKeys(keyGroups) {
    const keys = [];
    const seen = /* @__PURE__ */ new Set();
    for (const group of keyGroups) {
      for (const key of group) {
        if (seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
      }
    }
    return keys;
  }
  function nodeKeyOf(prefix, identity) {
    return prefix === "" ? identity : `${prefix}/${identity}`;
  }
  function folderNodeOf({ keyPrefix, identity, folderKind, label, fullLabel, path, suggestions, children }) {
    return {
      key: nodeKeyOf(keyPrefix, identity),
      type: "folder",
      folderKind,
      label,
      fullLabel,
      path,
      suggestions,
      children,
      count: suggestions.length + children.reduce((total, child) => total + child.count, 0),
      selectableKeys: mergeSelectableKeys([
        selectableKeysOfSuggestions(suggestions),
        ...children.map((child) => child.selectableKeys)
      ])
    };
  }
  function buildRelativeFolderNode(entry, keyPrefix) {
    const children = [...entry.children.values()].sort((left, right) => compareDirectoryPath(left.canonicalPath, right.canonicalPath)).map((child) => buildRelativeFolderNode(child, keyPrefix));
    const displayPath = entry.displaySegments.join("/");
    return folderNodeOf({
      keyPrefix,
      identity: `folder:relative:${entry.canonicalPath}`,
      folderKind: "relative",
      label: entry.displaySegment,
      fullLabel: `子目录 ${displayPath}`,
      path: displayPath,
      suggestions: entry.direct,
      children
    });
  }
  function buildFolderForest(suggestions, workspace, keyPrefix) {
    const internalRoot = { displaySegments: [], direct: [], children: /* @__PURE__ */ new Map(), canonicalPath: "" };
    const externalByKey = /* @__PURE__ */ new Map();
    const otherSuggestions = [];
    let hasInternal = false;
    for (const suggestion of suggestions) {
      const descriptor = locationDescriptor(workspace, suggestion?.options?.cwd);
      if (descriptor.kind === "root") {
        hasInternal = true;
        internalRoot.direct.push(suggestion);
        continue;
      }
      if (descriptor.kind === "relative") {
        hasInternal = true;
        let cursor = internalRoot;
        let canonicalPath = "";
        for (const segment of descriptor.path.split("/")) {
          const canonicalSegment = descriptor.windows === true ? segment.toLowerCase() : segment;
          canonicalPath = canonicalPath === "" ? canonicalSegment : `${canonicalPath}/${canonicalSegment}`;
          let next = cursor.children.get(canonicalSegment);
          if (next === void 0) {
            next = {
              displaySegment: segment,
              displaySegments: [...cursor.displaySegments, segment],
              direct: [],
              children: /* @__PURE__ */ new Map(),
              canonicalPath
            };
            cursor.children.set(canonicalSegment, next);
          }
          cursor = next;
        }
        cursor.direct.push(suggestion);
        continue;
      }
      if (descriptor.kind === "external") {
        const canonical = descriptor.windows === true ? descriptor.path.toLowerCase() : descriptor.path;
        let entry = externalByKey.get(canonical);
        if (entry === void 0) {
          entry = { path: descriptor.path, canonical, direct: [] };
          externalByKey.set(canonical, entry);
        }
        entry.direct.push(suggestion);
        continue;
      }
      otherSuggestions.push(suggestion);
    }
    const nodes = [];
    if (hasInternal) {
      const children = [...internalRoot.children.values()].sort((left, right) => compareDirectoryPath(left.canonicalPath, right.canonicalPath)).map((child) => buildRelativeFolderNode(child, keyPrefix));
      nodes.push(folderNodeOf({
        keyPrefix,
        identity: "folder:root",
        folderKind: "root",
        label: "项目根目录",
        fullLabel: "项目根目录",
        path: "",
        suggestions: internalRoot.direct,
        children
      }));
    }
    const externalNodes = [...externalByKey.values()].sort((left, right) => compareDirectoryPath(left.canonical, right.canonical)).map((entry) => folderNodeOf({
      keyPrefix,
      identity: `folder:external:${entry.canonical}`,
      folderKind: "external",
      label: `外部目录 ${entry.path}`,
      fullLabel: `外部目录 ${entry.path}`,
      path: entry.path,
      suggestions: entry.direct,
      children: []
    }));
    nodes.push(...externalNodes);
    if (otherSuggestions.length > 0) {
      nodes.push(folderNodeOf({
        keyPrefix,
        identity: "folder:other",
        folderKind: "other",
        label: "其他",
        fullLabel: "其他",
        path: "",
        suggestions: otherSuggestions,
        children: []
      }));
    }
    return nodes;
  }
  function scanGroupTree(result, options = {}) {
    const suggestions = filteredSuggestionsOf(result, options?.query ?? "");
    const useLanguage = options?.language !== false;
    const useFolder = options?.folder !== false;
    if (!useLanguage && !useFolder) return { suggestions, nodes: [] };
    if (!useLanguage) {
      return { suggestions, nodes: buildFolderForest(suggestions, result?.workspace, "") };
    }
    const nodes = groupSuggestionsByLanguage(suggestions).map((group) => {
      if (!useFolder) {
        return {
          key: group.key,
          type: "language",
          kind: group.kind,
          label: group.label,
          fullLabel: group.label,
          suggestions: group.suggestions,
          children: [],
          count: group.suggestions.length,
          selectableKeys: selectableKeysOfSuggestions(group.suggestions)
        };
      }
      const children = buildFolderForest(group.suggestions, result?.workspace, group.key);
      return {
        key: group.key,
        type: "language",
        kind: group.kind,
        label: group.label,
        fullLabel: group.label,
        suggestions: [],
        children,
        count: children.reduce((total, child) => total + child.count, 0),
        selectableKeys: mergeSelectableKeys(children.map((child) => child.selectableKeys))
      };
    });
    return { suggestions, nodes };
  }
  function scanGroupSelection(node, selected) {
    const keys = Array.isArray(node?.selectableKeys) ? node.selectableKeys : [];
    const chosen = selected instanceof Set ? selected : new Set(Array.isArray(selected) ? selected : []);
    let selectedCount = 0;
    for (const key of keys) {
      if (chosen.has(key)) selectedCount += 1;
    }
    return {
      selectableCount: keys.length,
      selectedCount,
      allSelected: keys.length > 0 && selectedCount === keys.length,
      someSelected: selectedCount > 0
    };
  }
  function diagnosticCount(value) {
    if (Array.isArray(value)) return value.length;
    return typeof value === "number" && value > 0 ? Math.floor(value) : 0;
  }
  function scanSelectableKeys(result) {
    return selectableKeysOfSuggestions(suggestionsOf(result));
  }
  function scanVisibleSelectableKeys(result, query) {
    return scanSelectableKeys({ suggestions: filteredSuggestionsOf(result, query) });
  }
  function selectedKeysAfterRescan(previousResult, previousSelected, nextResult) {
    const previousKeys = new Set(scanSelectableKeys(previousResult));
    const previousChosen = previousSelected instanceof Set ? previousSelected : new Set(Array.isArray(previousSelected) ? previousSelected : []);
    const defaults = new Set(defaultSelectedKeys(nextResult));
    return scanSelectableKeys(nextResult).filter((key) => previousKeys.has(key) ? previousChosen.has(key) : defaults.has(key));
  }
  function scanAllSelectedKeys(keys, selected) {
    if (keys.length === 0) return false;
    const chosen = selected instanceof Set ? selected : new Set(Array.isArray(selected) ? selected : []);
    return keys.every((key) => chosen.has(key));
  }
  function scanStatusText(result, selectedCount, { filterActive = false, visibleCount = null, hiddenSelectedCount = 0 } = {}) {
    const suggestions = suggestionsOf(result);
    const addable = scanSelectableKeys(result).length;
    const existing = suggestions.filter((item) => item.existing === true).length;
    const occupied = suggestions.filter((item) => item.reason === "label-taken").length;
    const selected = Number.isFinite(selectedCount) && selectedCount > 0 ? Math.floor(selectedCount) : 0;
    let text3;
    if (suggestions.length === 0) {
      text3 = "没有识别到可运行的脚本或启动入口";
    } else if (addable === 0) {
      text3 = existing === suggestions.length ? "这些运行方式都已在运行看板中" : "没有可添加的运行方式";
    } else {
      text3 = `找到 ${addable} 个可添加的运行方式 · 已选 ${selected} 个`;
      if (hiddenSelectedCount > 0) text3 += ` · 另有 ${Math.floor(hiddenSelectedCount)} 个已选项未显示`;
      if (existing > 0) text3 += ` · ${existing} 个已在看板中`;
    }
    if (occupied > 0) text3 += ` · ${occupied} 个名称已被占用，请调整重名任务后重新识别`;
    if (result?.truncated === true) text3 += " · 结果被截断，已省略部分工程";
    const diagnostics = result?.diagnostics ?? null;
    if (diagnosticCount(diagnostics?.unreadableDirs) + diagnosticCount(diagnostics?.unreadableManifests) > 0) {
      text3 += " · 部分目录或清单无法读取";
    }
    if (diagnosticCount(diagnostics?.oversizedManifests) > 0) text3 += " · 部分清单超出大小上限";
    const incompleteEntryProbes = diagnosticCount(diagnostics?.incompleteEntryProbes);
    if (incompleteEntryProbes > 0) text3 += " · 部分工程的入口探测未完成";
    if (filterActive && Number.isFinite(visibleCount) && visibleCount >= 0) text3 += ` · 当前显示 ${Math.floor(visibleCount)} 个`;
    return text3;
  }
  function scanLocationLabel(workspace, cwd) {
    const descriptor = locationDescriptor(workspace, cwd);
    if (descriptor.kind === "unknown") return "未分类";
    if (descriptor.kind === "root") return "项目根目录";
    if (descriptor.kind === "relative") return `子目录 ${descriptor.path}`;
    return descriptor.path;
  }
  function progressCount(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  }
  function progressDirLabel(dir) {
    if (typeof dir !== "string") return "项目根目录";
    const normalized = dir.trim().replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (normalized === "" || normalized === ".") return "项目根目录";
    if (/^([A-Za-z]:[\\/]|[\\/])/.test(normalized)) return "项目根目录";
    return `子目录 ${normalized}`;
  }
  function scanProgressText(progress) {
    const location = progressDirLabel(progress?.dir);
    const scannedDirs = progressCount(progress?.scannedDirs);
    const discovered = progressCount(progress?.discovered);
    const elapsedSeconds = Math.floor(progressCount(progress?.elapsedMs) / 1e3);
    return `正在查看：${location} · 已查看 ${scannedDirs} 个目录 · 已发现 ${discovered} 个运行方式 · 已用时 ${elapsedSeconds} 秒`;
  }
  function failureValues(result, reasonFirst = false) {
    const values = [];
    const source = reasonFirst ? [result?.reason, result?.code] : [result?.code, result?.reason];
    for (const item of source) {
      if (typeof item !== "string") continue;
      const text3 = item.trim();
      if (text3 !== "" && !values.includes(text3)) values.push(text3);
    }
    return values;
  }
  function mappedFailureText(result, tables) {
    const values = failureValues(result, true);
    for (const table of tables) {
      for (const value of values) {
        if (Object.hasOwn(table, value)) return table[value];
      }
    }
    return null;
  }
  function scanFailureText(result) {
    const reason = scanFailureReason(result);
    return reason === null ? "识别失败，请重试" : `识别失败：${reason}`;
  }
  function scanFailureReason(result) {
    const mapped = mappedFailureText(result, [SCAN_FAILURE_REASON_TEXTS, SCAN_FAILURE_TEXTS, IMPORT_FAILURE_TEXTS]);
    if (mapped !== null) return mapped;
    const values = failureValues(result, true);
    return values.length === 0 ? null : values.join(" / ");
  }
  function scanRetryFailureText(result) {
    return `重新识别失败，仍显示上次结果：${scanFailureReason(result) ?? "请重试"}`;
  }
  function scanImportFailureText(result) {
    const mapped = mappedFailureText(result, [IMPORT_FAILURE_TEXTS, SCAN_FAILURE_REASON_TEXTS, SCAN_FAILURE_TEXTS]);
    const values = failureValues(result);
    const added = typeof result?.added === "number" && result.added > 0 ? Math.floor(result.added) : 0;
    const cause = mapped ?? (values.length === 0 ? null : values.join(" / "));
    const text3 = added > 0 ? `添加失败：已添加 ${added} 条，剩余配置未写入：${cause ?? "请重试"}` : cause === null ? "添加失败，请重试" : `添加失败：${cause}`;
    const notes = [];
    if (result?.restoreFailed === true || result?.inconsistent === true) {
      notes.push("文件可能未完全恢复，请重新打开编辑器核对/重新加载");
    }
    if (result?.keptExternal === true) notes.push("检测到外部修改，已保留外部内容");
    return notes.length === 0 ? text3 : `${text3}。${notes.join("；")}`;
  }

  // src/client-editor-view.js
  var SCAN_TREE_VISIBLE_DEPTH = 8;
  function scanGroupGlyphNode(h, folder) {
    const paths = folder ? [["folder", "M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6c.4 0 .78.16 1.06.44L8.2 4.5h4.3A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"]] : [
      ["left", "M5.25 5 2.5 8l2.75 3"],
      ["right", "M10.75 5l2.75 3-2.75 3"],
      ["slash", "M9 3.5 7 12.5"]
    ];
    return h("svg", {
      width: 16,
      height: 16,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true
    }, paths.map(([key, d]) => h("path", { key, d })));
  }
  var RELOAD_CONFIRM_TEXT = "确认重新加载？将丢弃未保存的修改";
  var CLOSE_CONFIRM_TEXT = "放弃未保存的改动？";
  var ENV_MANAGE_HINT = "如有改动，请先保存当前配置并关闭编辑器。要管理环境和 SDK，请在设置页打开「运行看板」，选择「执行目标」或「SDK」。";
  function closeConfirmNode(h, { onConfirm, onCancel }) {
    return h(
      "div",
      { key: "close-confirm", className: "rd-editor__shade" },
      h(
        "div",
        {
          className: "rd-editor__delete",
          role: "alertdialog",
          "aria-modal": true,
          "aria-labelledby": "rd-editor-close-title",
          "data-banner-confirm": "close"
        },
        h("strong", { id: "rd-editor-close-title" }, CLOSE_CONFIRM_TEXT),
        h(
          "div",
          { className: "rd-confirm__actions" },
          h("button", {
            type: "button",
            className: "rd-button rd-editor-close-cancel",
            "data-action": "cancel-close",
            onClick: onCancel
          }, "继续编辑"),
          h("button", {
            type: "button",
            className: "rd-button rd-editor-close-confirm",
            "data-action": "confirm-close",
            onClick: onConfirm
          }, "放弃并关闭")
        )
      )
    );
  }
  function reloadConfirmNode(h, { onConfirm, onCancel }) {
    return h("div", {
      key: "reload-confirm",
      className: "rd-editor__banner rd-editor__banner--confirm",
      "data-banner-confirm": "reload",
      role: "alert"
    }, [
      h("span", { key: "text", className: "rd-editor__banner-text" }, RELOAD_CONFIRM_TEXT),
      h("button", {
        key: "confirm",
        type: "button",
        className: "rd-button rd-editor__banner-action rd-editor-reload-confirm",
        "data-action": "confirm-reload",
        onClick: onConfirm
      }, "确认重新加载"),
      h("button", {
        key: "cancel",
        type: "button",
        className: "rd-button rd-editor__banner-action rd-editor-reload-cancel",
        "data-action": "cancel-reload",
        onClick: onCancel
      }, "取消")
    ]);
  }
  function scanDisabledReason({ dirty, readOnly, busy, scanBusy }) {
    if (readOnly === true) return "当前不可写";
    if (dirty === true) return "先保存或取消当前修改再自动识别";
    if (busy === true) return "正在保存或处理当前修改，请稍候";
    if (scanBusy === true) return "正在处理识别结果，请稍候";
    return null;
  }
  function importSuccessNode(h, { count, busy, onDone }) {
    return h("div", {
      key: "import-success",
      className: "rd-editor__banner rd-editor__banner--success",
      "data-banner": "import-success",
      role: "status",
      tabIndex: -1
    }, [
      h(
        "span",
        { key: "text", className: "rd-editor__banner-text" },
        `已添加 ${count} 个运行配置，并已自动保存。关闭此窗口后，在运行看板中选中配置，点击运行按钮即可启动。`
      ),
      h("button", {
        key: "done",
        type: "button",
        className: "rd-button rd-editor__banner-action rd-editor-import-done",
        "data-action": "import-done",
        disabled: busy === true,
        onClick: onDone
      }, "完成")
    ]);
  }
  function scanPanelNode(h, {
    scan,
    groupOptions,
    collapsedKeys,
    onManual,
    onRescan,
    onClose,
    onToggle,
    onToggleAll,
    onFilter,
    onImport,
    onToggleGroup,
    onGroupOption,
    onSelectGroup
  }) {
    const result = scan.result ?? null;
    const selected = new Set(scan.selected ?? []);
    const rawFilter = typeof scan.filter === "string" ? scan.filter : "";
    const filterActive = rawFilter.trim() !== "";
    const options = {
      [SCAN_GROUP_DIMENSION_LANGUAGE]: groupOptions?.[SCAN_GROUP_DIMENSION_LANGUAGE] !== false,
      [SCAN_GROUP_DIMENSION_FOLDER]: groupOptions?.[SCAN_GROUP_DIMENSION_FOLDER] !== false
    };
    const tree = scanGroupTree(result, { query: rawFilter, ...options });
    const groups = tree.nodes;
    const visibleSuggestions = tree.suggestions;
    const collapsed = new Set(Array.isArray(collapsedKeys) ? collapsedKeys : []);
    const hasCollapsedItems = (() => {
      const walk = (nodes) => nodes.some((node) => collapsed.has(node.key) && node.count > 0 || walk(node.children));
      return walk(groups);
    })();
    const visibleCount = visibleSuggestions.length;
    const selectable = new Set(scanSelectableKeys(result));
    const visibleSelectable = new Set(scanVisibleSelectableKeys(result, rawFilter));
    const selectedCount = [...selected].filter((key) => selectable.has(key)).length;
    const visibleSelectedCount = [...selected].filter((key) => visibleSelectable.has(key)).length;
    const hiddenSelectedCount = Math.max(0, selectedCount - visibleSelectedCount);
    const allSelected = scanAllSelectedKeys([...visibleSelectable], selected);
    const busy = scan.busy === true;
    const loading = scan.loading === true;
    const renderSuggestion = (suggestion, index) => {
      const key = typeof suggestion.key === "string" ? suggestion.key : "";
      const existing = suggestion.existing === true;
      const occupied = suggestion.reason === "label-taken";
      const label = suggestion.label ?? suggestion.key ?? "";
      const cwd = suggestion.options?.cwd;
      const source = suggestion.source;
      const location = scanLocationLabel(result?.workspace, cwd);
      const main = h("span", { key: "main", className: "rd-editor__scan-main" }, [
        h("span", { key: "head", className: "rd-editor__scan-head" }, [
          h("span", { key: "label", className: "rd-editor__scan-label", title: existing ? suggestion.existingLabel ?? void 0 : void 0 }, label),
          existing || occupied ? h("span", { key: "badge", className: "rd-editor__scan-badge" }, occupied ? "副本名称已用尽" : "已在看板中") : null
        ]),
        h("span", { key: "command-row", className: "rd-editor__scan-command-row" }, [
          h("span", { key: "prefix", className: "rd-editor__scan-command-prefix" }, "运行命令"),
          h("code", { key: "command", className: "rd-editor__scan-command", "data-role": "scan-command" }, scanCommandPreview(suggestion))
        ]),
        h("span", { key: "meta", className: "rd-editor__scan-meta" }, [
          h("span", { key: "location" }, `位置：${location}`),
          source ? h("span", { key: "source" }, `来源：${source}`) : null
        ])
      ]);
      if (existing || occupied) {
        return h("div", {
          key: `item-${key || index}`,
          className: "rd-editor__scan-item rd-editor__scan-item--existing",
          "data-role": "scan-item",
          "data-scan-key": key
        }, [
          h("span", {
            key: "check-space",
            className: "rd-editor__scan-item-check rd-editor__scan-item-check--space",
            "aria-hidden": "true"
          }),
          main
        ]);
      }
      return h("label", {
        key: `item-${key || index}`,
        className: "rd-editor__scan-item",
        "data-role": "scan-item",
        "data-scan-key": key
      }, [
        h("span", { key: "check", className: "rd-editor__scan-item-check" }, [
          h("input", {
            key: "control",
            type: "checkbox",
            className: "rd-editor__scan-item-checkbox",
            checked: selected.has(key),
            disabled: busy || key === "",
            "data-scan-checkbox": key,
            onChange: (event) => {
              if (busy || key === "") return;
              onToggle?.(key, event.currentTarget.checked);
            }
          }),
          h("span", { key: "box", className: "rd-editor__scan-item-box", "aria-hidden": "true" })
        ]),
        main
      ]);
    };
    let nextGroupId = 0;
    const renderGroup = (node, depth = 0, parentType = null) => {
      const groupCollapsed = collapsed.has(node.key);
      const groupBodyId = `rd-scan-group-body-${nextGroupId}`;
      nextGroupId += 1;
      const selection = scanGroupSelection(node, selected);
      const metaParts = [];
      if (node.count > selection.selectableCount) {
        metaParts.push(selection.selectableCount > 0 ? `可添加 ${selection.selectableCount}` : "无可添加");
      }
      const partialSelection = selection.selectedCount > 0 && !selection.allSelected;
      if (partialSelection) metaParts.push(`已选 ${selection.selectedCount}/${selection.selectableCount}`);
      const metaText = metaParts.join(" · ");
      const toggleAriaParts = [
        `${node.fullLabel}，共 ${node.count} 项`,
        selection.selectableCount > 0 ? `可添加 ${selection.selectableCount}` : "无可添加"
      ];
      if (selection.selectedCount > 0) toggleAriaParts.push(`已选 ${selection.selectedCount}/${selection.selectableCount}`);
      const checkboxAriaParts = [`选择 ${node.fullLabel}，可添加 ${selection.selectableCount} 项`];
      if (selection.selectedCount > 0) checkboxAriaParts.push(`已选 ${selection.selectedCount} 项`);
      const groupProps = {
        key: `group-${node.key}`,
        className: "rd-editor__scan-group",
        "data-role": "scan-group",
        "data-group-key": node.key,
        "data-group-type": node.type,
        "data-group-depth": depth
      };
      if (node.type === SCAN_GROUP_DIMENSION_LANGUAGE) groupProps["data-kind"] = node.kind;
      else groupProps["data-folder-kind"] = node.folderKind;
      const checkboxIndeterminate = selection.someSelected && !selection.allSelected;
      const folderRoot = node.type === SCAN_GROUP_DIMENSION_FOLDER && (parentType === null || parentType === SCAN_GROUP_DIMENSION_LANGUAGE);
      const glyph = node.type === SCAN_GROUP_DIMENSION_LANGUAGE || folderRoot ? h(
        "span",
        { key: "glyph", className: "rd-editor__scan-group-glyph", "aria-hidden": "true" },
        scanGroupGlyphNode(h, node.type === SCAN_GROUP_DIMENSION_FOLDER)
      ) : h("span", { key: "glyph", className: "rd-editor__scan-group-glyph rd-editor__scan-group-glyph--space", "aria-hidden": "true" });
      const bodyChildren = [];
      if (!groupCollapsed) {
        for (const [index, suggestion] of node.suggestions.entries()) bodyChildren.push(renderSuggestion(suggestion, index));
        if (node.children.length > 0) {
          bodyChildren.push(h("div", {
            key: "children",
            className: `rd-editor__scan-group-children${depth >= SCAN_TREE_VISIBLE_DEPTH ? " rd-editor__scan-group-children--capped" : ""}`
          }, node.children.map((child) => renderGroup(child, depth + 1, node.type))));
        }
      }
      return h("div", groupProps, [
        h("div", { key: "head", className: "rd-editor__scan-group-head" }, [
          selection.selectableCount > 0 ? h("label", {
            key: "select",
            className: "rd-editor__scan-group-select",
            "data-role": "scan-group-select",
            "data-group-key": node.key
          }, [
            h("input", {
              key: "control",
              type: "checkbox",
              className: "rd-editor__scan-group-checkbox",
              checked: selection.allSelected,
              disabled: loading || busy,
              "aria-label": checkboxAriaParts.join("，"),
              "data-role": "scan-group-checkbox",
              "data-group-key": node.key,
              ref: (element) => {
                if (element !== null) element.indeterminate = checkboxIndeterminate;
              },
              onChange: () => {
                if (loading || busy) return;
                onSelectGroup?.(node.selectableKeys, !selection.allSelected);
              }
            }),
            h("span", { key: "box", className: "rd-editor__scan-group-box", "aria-hidden": "true" })
          ]) : h("span", {
            key: "select-space",
            className: "rd-editor__scan-group-select rd-editor__scan-group-select--space",
            "aria-hidden": "true"
          }),
          h("button", {
            key: "toggle",
            type: "button",
            className: "rd-editor__scan-group-toggle",
            "data-role": "scan-group-toggle",
            "data-group-key": node.key,
            "aria-expanded": groupCollapsed ? "false" : "true",
            "aria-controls": groupBodyId,
            "aria-label": toggleAriaParts.join("，"),
            title: node.fullLabel,
            onClick: () => onToggleGroup?.(node.key)
          }, [
            h("span", { key: "arrow", className: "rd-editor__scan-group-arrow", "aria-hidden": "true" }),
            glyph,
            h("span", { key: "label", className: "rd-editor__scan-group-label" }, [
              h("span", { key: "name", className: "rd-editor__scan-group-name" }, node.label),
              metaText === "" ? null : h("span", {
                key: "meta",
                className: "rd-editor__scan-group-meta",
                "data-role": "scan-group-meta"
              }, metaText)
            ]),
            h("span", {
              key: "count",
              className: "rd-editor__scan-group-count",
              "data-role": "scan-group-count",
              "data-count": node.count
            }, `${node.count} 项`)
          ])
        ]),
        h("div", {
          key: "items",
          id: groupBodyId,
          className: "rd-editor__scan-group-items",
          hidden: groupCollapsed ? true : void 0
        }, bodyChildren.length > 0 ? bodyChildren : null)
      ]);
    };
    const suggestionNodes = groups.length > 0 ? groups.map((node) => renderGroup(node)) : visibleSuggestions.map((suggestion, index) => renderSuggestion(suggestion, index));
    const hasResultItems = (result?.suggestions?.length ?? 0) > 0;
    const empty = loading !== true && result !== null && visibleSuggestions.length === 0;
    const noCandidates = empty && !hasResultItems;
    const rescan = h("button", {
      key: "rescan",
      type: "button",
      className: "rd-button",
      "data-role": "scan-rescan",
      disabled: busy || loading,
      onClick: () => onRescan?.()
    }, "重新识别");
    const error = scan.error ? h("div", { key: "error", className: "rd-editor__scan-error", role: "alert", "data-role": "scan-error" }, scan.error) : null;
    const notice = scan.notice ? h("div", { key: "notice", className: "rd-editor__scan-notice", role: "status", "data-role": "scan-notice" }, scan.notice) : null;
    return h("div", {
      key: "scan",
      tabIndex: -1,
      className: "rd-editor__scan",
      role: "dialog",
      "aria-modal": true,
      "aria-label": "自动识别项目",
      "data-role": "editor-scan"
    }, [
      h(
        "div",
        { key: "head", className: "rd-editor__detail-head" },
        h("span", { key: "title", className: "rd-editor__detail-title" }, "自动识别项目"),
        noCandidates ? h("button", {
          type: "button",
          className: "rd-icon-button",
          "data-role": "scan-close",
          "aria-label": "关闭自动识别",
          disabled: busy,
          onClick: onClose
        }, "×") : null
      ),
      h("div", { key: "body", className: "rd-editor__scan-body" }, noCandidates ? [
        error,
        notice,
        h("div", { key: "empty", className: "rd-editor__scan-empty", "data-role": "scan-empty" }, [
          h("span", { key: "status", role: "status", "data-role": "scan-status" }, scanStatusText(result, 0)),
          h("button", {
            key: "manual",
            type: "button",
            className: "rd-button rd-button-primary",
            "data-role": "scan-manual",
            disabled: busy,
            onClick: onManual
          }, "手动新建"),
          rescan
        ])
      ] : [
        h(
          "span",
          { key: "subtitle", className: "rd-editor__scan-subtitle", "data-role": "scan-subtitle" },
          "自动识别当前项目里可运行的脚本和启动入口。选中后添加，就能在运行看板里启动；只读取项目文件，不会修改源码。"
        ),
        h(
          "span",
          { key: "status", className: "rd-editor__scan-status", "data-role": "scan-status", role: "status" },
          loading ? "正在识别项目里可运行的内容…" : scan.error && result === null ? "识别未完成，请查看下方原因" : scanStatusText(result, selectedCount, { filterActive, visibleCount, hiddenSelectedCount })
        ),
        loading && scan.progress ? h(
          "span",
          { key: "progress", className: "rd-editor__scan-progress", "data-role": "scan-progress" },
          scanProgressText(scan.progress)
        ) : null,
        h("div", { key: "search", className: "rd-editor__scan-search" }, [
          h("input", {
            key: "filter",
            type: "search",
            className: "rd-input rd-editor__scan-filter",
            value: rawFilter,
            disabled: loading || busy,
            placeholder: "搜索脚本名称、命令或目录",
            "aria-label": "搜索脚本名称、命令或目录",
            "data-role": "scan-filter",
            onChange: (event) => onFilter?.(event.currentTarget.value)
          }),
          rescan
        ]),
        h("div", { key: "toolbar", className: "rd-editor__scan-toolbar" }, [
          h("button", {
            key: "toggle-all",
            type: "button",
            className: "rd-button",
            "data-role": "scan-toggle-all",
            title: filterActive ? "全选仅作用于当前显示项" : "全选作用于全部可新增项",
            disabled: loading || busy || visibleSelectable.size === 0,
            onClick: () => onToggleAll?.(!allSelected)
          }, allSelected ? "取消全选" : "全选"),
          h("div", {
            key: "group-options",
            className: "rd-editor__scan-group-options",
            role: "group",
            "aria-label": "分组方式",
            "data-role": "scan-group-options"
          }, SCAN_GROUP_DIMENSIONS.map((dimension) => h("label", {
            key: dimension,
            className: "rd-switch rd-editor__scan-group-option",
            "data-role": "scan-group-option",
            "data-dimension": dimension
          }, [
            h("input", {
              key: "control",
              type: "checkbox",
              checked: options[dimension],
              "aria-label": SCAN_GROUP_DIMENSION_LABELS[dimension],
              "data-role": "scan-group-switch",
              "data-dimension": dimension,
              onChange: (event) => onGroupOption?.(dimension, event.currentTarget.checked)
            }),
            h("span", { key: "track", className: "rd-switch__track" }, h("span", { className: "rd-switch__thumb" })),
            h("span", {
              key: "label",
              className: "rd-editor__scan-group-option-label",
              "data-role": "scan-group-option-label"
            }, SCAN_GROUP_DIMENSION_LABELS[dimension])
          ])))
        ]),
        filterActive || hasCollapsedItems ? h("div", { key: "hints", className: "rd-editor__scan-hints", "data-role": "scan-hints" }, [
          filterActive ? h("span", {
            key: "scope",
            className: "rd-editor__scan-filter-scope",
            "data-role": "scan-filter-scope"
          }, "全选只作用于当前显示项") : null,
          hasCollapsedItems ? h("span", {
            key: "collapsed-scope",
            className: "rd-editor__scan-collapse-scope",
            "data-role": "scan-collapse-scope"
          }, "全选包含已折叠项") : null
        ]) : null,
        error,
        notice,
        ...suggestionNodes,
        empty ? h(
          "div",
          { key: "empty", className: "rd-editor__scan-empty", "data-role": "scan-empty" },
          "没有符合条件的运行方式。清空搜索查看全部。"
        ) : null
      ]),
      noCandidates ? null : h("div", { key: "foot", className: "rd-editor__scan-foot" }, [
        h(
          "span",
          { key: "hint", className: "rd-editor__scan-foot-hint", "data-role": "scan-foot-hint" },
          "添加后可在运行看板中直接启动；缺少运行环境时可在配置里调整"
        ),
        h("div", { key: "actions", className: "rd-editor__scan-foot-actions" }, [
          h("button", {
            key: "close",
            type: "button",
            className: "rd-button",
            "data-role": "scan-close",
            disabled: busy,
            onClick: () => onClose?.()
          }, "暂不添加"),
          h("button", {
            key: "import",
            type: "button",
            className: "rd-button rd-button-primary",
            "data-role": "scan-import",
            disabled: busy || loading || selectedCount === 0,
            onClick: () => onImport?.()
          }, selectedCount > 0 ? `添加 ${selectedCount} 个运行配置` : "添加运行配置")
        ])
      ])
    ]);
  }
  var SECTION_TITLES = Object.freeze([
    ["task", "任务"],
    ["list", "列表"],
    ["lifecycle", "启动前"],
    ["readiness", "就绪检测（可选）"]
  ]);
  var FIELD_LABELS = Object.freeze({
    label: "名称",
    command: "命令",
    args: "参数",
    "options.cwd": "工作目录",
    "options.env": ENV_EDITOR_LABEL,
    targetId: "运行环境",
    group: "分组",
    order: "顺序",
    hidden: "隐藏"
  });
  function textValueOf(draft, key) {
    if (key === "args") return formatArguments(draft.args ?? []);
    if (key === "options.env") return (draft.envLines ?? []).map(({ key: key2, value }) => value === void 0 ? key2 : `${key2}=${value}`).join("\n");
    if (key === "options.cwd") return draft.cwd ?? "";
    if (key === "order") return draft.order === null || draft.order === void 0 ? "" : String(draft.order);
    return String(draft[key] ?? "");
  }
  function patchOf(field, input) {
    if (field === "args") return { args: parseArguments(input) };
    if (field === "options.env") return { envText: input };
    if (field === "hidden") return { hidden: input === true };
    if (field === "order") {
      const value = String(input).trim();
      return { order: value === "" ? null : Number(value) };
    }
    if (field === "options.cwd") return { cwd: String(input) };
    return { [field]: String(input) };
  }
  function sdkInstanceEnvironmentOf(instance, state) {
    const targetId = instance?.targetId ?? "";
    if (targetId === "") return "本机";
    return targetSuggestionsOf(state).find((item) => item.value === targetId)?.label ?? "环境已删除";
  }
  function sdkEnvironmentLabel(instance, state) {
    const type = state.sdkProfiles?.find((item) => item.id === instance.type)?.name;
    const suffix = [type, sdkInstanceEnvironmentOf(instance, state), instance?.binDir].filter(Boolean).join(" · ");
    return `${instance?.name ?? instance?.sdkId ?? ""}${suffix ? `（${suffix}）` : ""}`;
  }
  function createEnvironmentField(h, hooks) {
    return function EnvironmentField({ draft, disabled, textProps, onEdit, fieldError }) {
      const [bulk, setBulk] = hooks.useState(false);
      const rows = draft.envLines ?? [];
      const blank = { key: "" };
      const visible = rows.length ? rows : [blank];
      const { errors, bulkHint } = environmentOf(rows);
      const serverError = fieldError?.parameter === "options.env" && !errors.size ? fieldError.text : null;
      const summary = bulk && errors.size ? [...errors.values()].join("\n") : serverError;
      const invalid2 = errors.size > 0 || serverError !== null;
      const envInvalid = { "aria-invalid": true, "aria-describedby": "rd-env-error" };
      const update = (index, patch) => onEdit({ envLines: visible.map((row, i) => {
        if (i !== index) return row;
        const next = { ...row, ...patch };
        if (!next.key && !next.value) return blank;
        return { key: next.key, value: next.value ?? "" };
      }) });
      const add = (event) => {
        const root = event.currentTarget.closest(".rd-editor__env");
        const last = visible.at(-1);
        const append = Boolean(last.key || last.value);
        if (append) onEdit({ envLines: [...visible, blank] });
        const index = append ? visible.length : visible.length - 1;
        globalThis.queueMicrotask(() => root?.querySelector(`[data-env-key="${index}"]`)?.focus());
      };
      return h(
        "div",
        { className: `rd-editor__field rd-editor__env${invalid2 ? " rd-editor__field--invalid" : ""}`, role: "group", "aria-label": ENV_EDITOR_LABEL },
        h(
          "div",
          { className: "rd-editor__env-head" },
          h("span", { className: "rd-editor__field-label" }, ENV_EDITOR_LABEL),
          h("button", {
            type: "button",
            "data-env-action": "mode",
            className: "rd-editor__env-mode",
            disabled: Boolean(bulkHint),
            title: bulkHint,
            onClick: () => setBulk(!bulk)
          }, bulk ? "逐项编辑" : "批量编辑")
        ),
        bulk ? h("textarea", {
          className: "rd-editor__textarea",
          rows: 3,
          "data-field": "options.env",
          ...invalid2 && envInvalid,
          "data-error-line": errors.keys().next().value,
          "aria-label": "批量编辑环境变量",
          value: textValueOf(draft, "options.env"),
          ...textProps,
          spellCheck: false,
          placeholder: placeholderOf("options.env"),
          onChange: (event) => onEdit(patchOf("options.env", event.currentTarget.value))
        }) : h(
          "div",
          { className: "rd-editor__env-rows" },
          ...visible.map((row, index) => h(
            "div",
            { key: index, className: "rd-editor__env-row" },
            h("input", {
              className: "rd-editor__input",
              "data-env-key": index,
              "aria-label": `变量名 ${index + 1}`,
              placeholder: "变量名",
              ...errors.has(index) && { "aria-invalid": true, "aria-describedby": `rd-env-error-${index}` },
              ...serverError && index === 0 && envInvalid,
              value: row.key,
              ...textProps,
              spellCheck: false,
              autoComplete: "off",
              onChange: (event) => update(index, { key: event.currentTarget.value })
            }),
            h("span", { "aria-hidden": true }, "="),
            h("input", {
              className: "rd-editor__input",
              "data-env-value": index,
              "aria-label": `变量值 ${index + 1}`,
              placeholder: "值",
              value: row.value ?? "",
              ...textProps,
              spellCheck: false,
              autoComplete: "off",
              onChange: (event) => update(index, { value: event.currentTarget.value })
            }),
            h("button", {
              className: "rd-icon-button",
              type: "button",
              "data-env-action": "remove",
              disabled: disabled || !rows.length,
              title: "移除变量",
              "aria-label": `移除变量 ${index + 1}`,
              onClick: () => onEdit({ envLines: rows.filter((_, i) => i !== index) })
            }, hooks.toolIcon?.("remove") ?? "−"),
            errors.has(index) ? h("span", { id: `rd-env-error-${index}`, className: "rd-editor__field-error", role: "alert" }, errors.get(index)) : null
          )),
          h("button", { className: "rd-editor__env-add", type: "button", disabled, "data-env-action": "add", onClick: add }, hooks.toolIcon?.("add") ?? "+", "添加变量")
        ),
        summary ? h("span", { id: envInvalid["aria-describedby"], className: "rd-editor__field-error", role: "alert" }, summary) : null,
        h("span", { className: "rd-editor__field-help" }, bulk ? "每行一个 KEY=VALUE，只按第一个等号拆分。" : ENV_EDITOR_HELP)
      );
    };
  }
  function createArgumentsInput(h, hooks) {
    return function ArgumentsInput({ value, onChange, ...props }) {
      const [editing, setEditing] = hooks.useState(null);
      return h("input", {
        ...props,
        spellCheck: false,
        value: editing?.formatted === value ? editing.text : value,
        onChange: (event) => {
          const text3 = event.currentTarget.value;
          setEditing({ text: text3, formatted: formatArguments(parseArguments(text3)) });
          onChange(event);
        },
        onBlur: () => setEditing(null)
      });
    };
  }
  var MAX_MAPPING_FILES = 128;
  function parseMappingPaths(text3) {
    const paths = [];
    for (const raw of String(text3).split(/\r?\n/)) {
      const path = raw;
      if (!path.trim()) continue;
      if (path !== path.trim() || path.startsWith("/") || path.includes("\\") || path.includes(":") || path.split("/").includes("..")) {
        return { ok: false, detail: "只能填写相对文件路径，不能使用绝对路径或上级目录。" };
      }
      paths.push(path);
      if (paths.length > MAX_MAPPING_FILES) return { ok: false, detail: `最多填写 ${MAX_MAPPING_FILES} 个文件。` };
    }
    if (paths.length === 0) return { ok: false, detail: "请至少填写一个相对文件路径，每行一个。" };
    return { ok: true, paths };
  }
  function createProjectMappingPanel(h, hooks) {
    return function ProjectMappingPanel({ target, cwd = "", stepCwds, onChange, onRefreshCatalog }) {
      const useState = hooks.useState;
      const { targetId, type, projectMapping } = target;
      const paths = projectMapping?.paths ?? [];
      const enabled = paths.length > 0;
      const place = type === "ssh" ? "主机" : "容器";
      const baseText = `没有配置方案时，默认使用${place}内已有文件${cwd ? `：${cwd}` : ""}。本地修改不会自动上传。`;
      const [open, setOpen] = useState(false);
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState("");
      const [preview, setPreview] = useState(null);
      const [busy, setBusy] = useState(null);
      const [error, setError] = useState(null);
      if (typeof onChange !== "function") {
        return h("span", { className: "rd-editor__field-help", "data-role": "remote-source" }, baseText);
      }
      async function request(action, fields2) {
        setBusy(action);
        setError(null);
        try {
          const result = await onChange({ targetId, cwd, action, ...action !== "disable" && stepCwds.length && { stepCwds }, ...fields2 });
          if (!result || result.ok !== true) {
            setError(result?.detail?.trim() || "操作没有成功，请重试。");
            return;
          }
          if (action === "preview") {
            setPreview({ paths: [...result.paths], bytes: result.bytes, destination: result.destination, revision: result.revision });
            return;
          }
          setPreview(null);
          setEditing(false);
          setDraft("");
          try {
            await onRefreshCatalog?.();
          } catch {
            setError("清单已保存，但环境列表未能更新，请重新打开编辑器。");
          }
        } catch {
          setError("操作没有成功，请重试。");
        } finally {
          setBusy(null);
        }
      }
      function startEdit() {
        setOpen(true);
        setEditing(true);
        setDraft(paths.join("\n"));
        setPreview(null);
        setError(null);
      }
      const running = busy !== null;
      return h("details", {
        className: "rd-editor__section",
        "data-role": "remote-source",
        "data-section": "project-mapping",
        role: "group",
        "aria-label": "环境级手动上传",
        open,
        onToggle: (event) => setOpen(event.currentTarget.open)
      }, [
        h(
          "summary",
          { key: "summary", className: "rd-editor__section-title", "data-role": "project-mapping-toggle", "aria-expanded": open },
          "环境级手动上传 · ",
          enabled ? `已启用 ${paths.length} 个文件` : projectMapping?.invalid ? "请重新确认" : `使用${place}已有文件`
        ),
        h(
          "span",
          { key: "base", className: "rd-editor__field-help" },
          enabled ? "已启用上传：使用独立副本。" : projectMapping?.invalid ? "上传已暂停，请重新确认文件或关闭上传。" : baseText
        ),
        open ? h("div", { key: "body", className: "rd-editor__field" }, [
          h(
            "span",
            { key: "effect", className: "rd-editor__field-help" },
            "配置方案优先。手动清单仅用于本工作区内使用该环境且没有单独方案的配置。每次启动仅上传一次到新副本，不覆盖已有项目。清单修改立即生效，不随草稿撤销。"
          ),
          h("label", { key: "label", className: "rd-editor__field-label", htmlFor: "rd-project-mapping-paths" }, "项目文件（相对路径，每行一个）"),
          h("textarea", {
            key: "paths",
            id: "rd-project-mapping-paths",
            className: "rd-editor__textarea",
            "data-role": "project-mapping-paths",
            rows: 4,
            value: editing ? draft : paths.join("\n"),
            disabled: running || !editing,
            spellCheck: false,
            onChange: (event) => {
              setDraft(event.currentTarget.value);
              setPreview(null);
              setError(null);
            }
          }),
          h(
            "span",
            { key: "limits", className: "rd-editor__field-help" },
            `最多 ${MAX_MAPPING_FILES} 个文件，总大小不超过 8 MiB。`
          ),
          editing ? h("div", { key: "edit-actions", className: "rd-editor__env-head" }, [
            h("button", { key: "preview-action", type: "button", className: "rd-button", "data-role": "project-mapping-preview-action", disabled: running, onClick: () => {
              const parsed = parseMappingPaths(draft);
              setPreview(null);
              setError(parsed.ok ? null : parsed.detail);
              if (parsed.ok) void request("preview", { paths: parsed.paths });
            } }, "预览"),
            h("button", { key: "cancel", type: "button", className: "rd-editor__env-mode", "data-role": "project-mapping-cancel", disabled: running, onClick: () => {
              setEditing(false);
              setDraft("");
              setPreview(null);
              setError(null);
            } }, "取消")
          ]) : h("div", { key: "actions", className: "rd-editor__env-head" }, [
            enabled ? h("button", { key: "edit", type: "button", className: "rd-button", "data-role": "project-mapping-edit", disabled: running, onClick: startEdit }, "修改") : h("button", { key: "enable", type: "button", className: "rd-button", "data-role": "project-mapping-enable", disabled: running, onClick: startEdit }, "启用上传"),
            enabled || projectMapping?.invalid ? h("button", { key: "disable", type: "button", className: "rd-editor__env-mode", "data-role": "project-mapping-disable", disabled: running, onClick: () => void request("disable") }, "关闭上传") : null
          ]),
          preview ? h("div", { key: "preview", className: "rd-editor__field", "data-role": "project-mapping-preview" }, [
            h(
              "span",
              { key: "summary", className: "rd-editor__field-help" },
              `${preview.paths.length} 个文件，共 ${formatMappingBytes(preview.bytes)}，至${preview.destination}。`
            ),
            h("button", { key: "confirm", type: "button", className: "rd-button", "data-role": "project-mapping-confirm", disabled: running, onClick: () => {
              void request("confirm", { paths: preview.paths, revision: preview.revision });
            } }, "确认启用")
          ]) : null,
          busy ? h("span", { key: "busy", className: "rd-editor__field-help", "data-role": "project-mapping-busy" }, "正在处理…") : null,
          error ? h("span", { key: "error", className: "rd-editor__field-error", role: "alert", "data-role": "project-mapping-error" }, error) : null
        ]) : null
      ]);
    };
  }
  var invalidProps = { "aria-invalid": true, "aria-describedby": "rd-editor-field-error" };
  var errorMessage = (h, text3) => h("span", { key: "field-error", id: invalidProps["aria-describedby"], className: "rd-editor__field-error", role: "alert" }, text3);
  var readinessFields = {
    log: { key: "text", label: "日志关键字", hint: "宿主在运行日志中查找这段文字。" },
    tcp: { key: "port", label: "TCP 端口", hint: "宿主连接 127.0.0.1 上的端口，不直接探测容器或远程机器。" },
    http: { key: "url", label: "HTTP 地址", hint: "宿主只请求本机 http:// 地址，不支持凭据、查询参数或片段。" }
  };
  function readinessControls(h, { value, disabled, textProps, onEdit, fieldError }) {
    const kind = value?.kind ?? "";
    const spec = readinessFields[kind];
    const changeKind = (event) => {
      const next = event.currentTarget.value;
      const readiness = next ? { kind: next, [readinessFields[next].key]: "" } : null;
      if (readiness && value?.timeoutMs != null) readiness.timeoutMs = value.timeoutMs;
      onEdit({ readiness });
    };
    const input = (key, label, attributes = {}) => {
      const path = `readiness.${key}`;
      const invalid2 = fieldError?.parameter === path;
      const common = { "data-field": path, value: value?.[key] ?? "", ...invalid2 && invalidProps };
      const onChange = (event) => {
        const raw = event.currentTarget.value;
        const next = { ...value, [key]: attributes.type === "number" && raw !== "" ? Number(raw) : raw };
        if (key === "timeoutMs" && raw === "") delete next.timeoutMs;
        onEdit({ readiness: next });
      };
      return h(
        "label",
        { key, className: `rd-editor__field${invalid2 ? " rd-editor__field--invalid" : ""}` },
        h("span", { className: "rd-editor__field-label" }, label),
        key === "kind" ? h(
          "select",
          { ...common, className: "rd-editor__select", disabled, onChange: changeKind },
          h("option", { value: "" }, "不检测"),
          ...Object.entries(readinessFields).map(([id, item]) => h("option", { key: id, value: id }, item.label))
        ) : h("input", { ...common, ...textProps, className: "rd-editor__input", ...attributes, onChange }),
        invalid2 ? errorMessage(h, fieldError.text) : null
      );
    };
    const controls = [input("kind", "检测方式")];
    if (spec) controls.push(
      h("span", { key: "hint", className: "rd-editor__field-help" }, spec.hint),
      input(spec.key, spec.label, kind === "tcp" ? { type: "number", min: 1, max: 65535 } : {}),
      input("timeoutMs", "超时（毫秒）", { type: "number", min: 1, max: MAX_READINESS_TIMEOUT_MS, placeholder: `默认 ${DEFAULT_READINESS_TIMEOUT_MS}` })
    );
    return controls;
  }
  function createFieldNode(h, ArgumentsInput) {
    return function Field({ draft, field, disabled, textProps, onEdit, fieldError, placeholder = null, suggestions = [] }) {
      const onChange = (event) => onEdit(patchOf(field, event.currentTarget.value));
      const label = FIELD_LABELS[field];
      if (field === "hidden") {
        return h("label", { className: "rd-editor__field rd-switch" }, [
          h("input", {
            key: "control",
            type: "checkbox",
            checked: draft.hidden === true,
            disabled,
            "data-field": field,
            onChange: (event) => onEdit(patchOf(field, event.currentTarget.checked))
          }),
          h("span", { key: "track", className: "rd-switch__track" }, h("span", { className: "rd-switch__thumb" })),
          h("span", { key: "field-label", className: "rd-editor__field-label" }, label)
        ]);
      }
      const value = textValueOf(draft, field);
      if (field === "sdkId") {
        return null;
      }
      const numeric = field === "order";
      const control = field === "targetId" ? targetControlOf(h, { field, value, disabled, onChange, placeholder, suggestions }) : h(field === "args" ? ArgumentsInput : "input", {
        key: "control",
        className: "rd-editor__input",
        type: numeric ? "number" : "text",
        value,
        ...textProps,
        placeholder: placeholder ?? void 0,
        "data-field": field,
        onChange
      });
      const children = [
        h("span", { key: "field-label", className: "rd-editor__field-label" }, label),
        control
      ];
      const invalid2 = fieldError !== null && fieldError.parameter === field;
      if (invalid2) children.push(h("span", { key: "error", className: "rd-editor__field-error" }, fieldError.text));
      return h("label", {
        className: invalid2 ? "rd-editor__field rd-editor__field--invalid" : "rd-editor__field"
      }, children);
    };
  }
  function bannerNodeOf(h, { banner, busy, disabled, selectedId, onSave, onReload, onOverwrite, onReselect, onSwapReload }) {
    const severity = banner.kind === "conflict" ? "warn" : "error";
    const children = [
      h("span", { key: "text", className: "rd-editor__banner-text", "data-banner": "text" }, banner.text)
    ];
    const reload = typeof onReload === "function" ? onSwapReload ?? onReload : onReload;
    for (const action of banner.actions) {
      children.push(actionButtonOf(h, { action, busy, disabled, selectedId, onSave, onReload: reload, onOverwrite, onReselect }));
    }
    return h("div", {
      key: "banner",
      className: `rd-editor__banner rd-editor__banner--${severity}`,
      "data-banner": banner.kind,
      role: "alert"
    }, children);
  }
  function actionButtonOf(h, { action, busy, disabled, selectedId, onSave, onReload, onOverwrite, onReselect }) {
    const label = BANNER_ACTION_LABELS[action] ?? action;
    const handler = {
      reload: () => onReload?.(),
      overwrite: () => onOverwrite?.(),
      // 另存为新配置走保存的第三种动作:与底栏那个入口调的是同一个 onSave
      "save-as": () => onSave(SAVE_ACTION.SAVE_AS),
      reselect: () => onReselect?.()
    }[action] ?? (() => {
    });
    const wired = {
      reload: typeof onReload === "function",
      overwrite: typeof onOverwrite === "function",
      "save-as": typeof onSave === "function",
      reselect: typeof onReselect === "function"
    }[action] ?? false;
    const blocked = action === "save-as" && selectedId === null;
    const waiting = busy === true || disabled === true;
    return h("button", {
      key: `action-${action}`,
      type: "button",
      className: `rd-button rd-editor__banner-action rd-editor__banner-action--${action}`,
      "data-action": action,
      disabled: wired === false || blocked || waiting,
      title: wired === false ? "这个动作还没有接通" : void 0,
      // 包一层:未注入时按 wired 分派,不让点击抛错
      onClick: () => {
        if (wired === true) handler();
      }
    }, label);
  }
  function createEditorView(h, hooks = {}) {
    const ArgumentsInput = createArgumentsInput(h, hooks);
    const Field = createFieldNode(h, ArgumentsInput);
    const SdkFields = createSdkFields({ h, hooks, ArgumentsInput });
    const EnvironmentField = createEnvironmentField(h, hooks);
    const ProjectMappingPanel = createProjectMappingPanel(h, hooks);
    const ProjectPlan = createProjectPlan(h, hooks);
    const RunHooks = createRunHooks({ h, hooks, toolIcon: hooks.toolIcon });
    return function EditorView({ state, busy, onEdit, onSelect, onReorder, onSave, onCancel, onDuplicate, onCreate, onDelete, onClose, onReload, onOverwrite, onReselect, onProjectMapping, onRefreshCatalog, scan, onScanOpen, onScanRescan, onScanClose, onScanToggle, onScanToggleAll, onScanGroupToggle, onScanFilter, onScanImport }) {
      const useState = hooks.useState;
      if (typeof useState !== "function") throw new Error("EditorView 需要注入 useState");
      const useEffect = hooks.useEffect;
      const activeScan = scan ?? null;
      const scanOpen = activeScan !== null;
      const scanBusy = activeScan?.busy === true;
      const importSuccessCount = Number.isInteger(state.importSuccess) && state.importSuccess > 0 ? state.importSuccess : 0;
      const banner = bannerOf(state);
      const selectedId = state.selectedId;
      const [reloadConfirm, setReloadConfirm] = useState(false);
      const [closeConfirm, setCloseConfirm] = useState(null);
      const [menuOpen, setMenuOpen] = useState(null);
      const [changeType, setChangeType] = useState(null);
      const [envHint, setEnvHint] = useState(null);
      const [deletion, setDeletion] = useState(null);
      const [leave, setLeave] = useState(null);
      const [configFilter, setConfigFilter] = useState("");
      const [scanGroupOptions, setScanGroupOptions] = useState({ ...DEFAULT_SCAN_GROUP_OPTIONS });
      const [scanCollapsed, setScanCollapsed] = useState([]);
      const [scanFilterCollapsed, setScanFilterCollapsed] = useState([]);
      const activeScanFilter = typeof activeScan?.filter === "string" ? activeScan.filter : "";
      useEffect?.(() => {
        setScanFilterCollapsed((prev) => Array.isArray(prev) && prev.length > 0 ? [] : prev);
      }, [activeScanFilter]);
      useEffect?.(() => {
        if (scanOpen) return;
        setScanCollapsed((prev) => Array.isArray(prev) && prev.length > 0 ? [] : prev);
        setScanFilterCollapsed((prev) => Array.isArray(prev) && prev.length > 0 ? [] : prev);
      }, [scanOpen]);
      const dialog = hooks.useRef?.(null);
      useEffect?.(() => {
        const root = dialog?.current;
        if (state.saveError?.kind === "field") {
          const invalid2 = root?.querySelector('[aria-invalid="true"]') ?? root?.querySelector(".rd-editor__field--invalid input");
          invalid2?.focus();
          if (invalid2?.dataset.errorLine !== void 0) {
            const index = Number(invalid2.dataset.errorLine);
            const lines2 = invalid2.value.split("\n");
            const start = lines2.slice(0, index).reduce((offset, line) => offset + line.length + 1, 0);
            invalid2.setSelectionRange(start, start + lines2[index].length);
          }
          const message = invalid2?.ownerDocument.getElementById(invalid2.getAttribute("aria-describedby"));
          (message ?? root?.querySelector('.rd-editor__field-error[role="alert"]'))?.scrollIntoView?.({ block: "nearest" });
          return;
        }
        if (!state.saveError) return;
        const pane = root?.querySelector(".rd-editor__right");
        if (pane) pane.scrollTop = 0;
      }, [state.saveError]);
      useEffect?.(() => {
        setChangeType(null);
        setEnvHint(null);
      }, [selectedId]);
      const focusMore = () => dialog?.current?.querySelector(menuOpen === "detail" ? '[data-role="editor-more"]' : '[data-role="editor-list-more"]')?.focus();
      const focusSelected = () => {
        const root = dialog?.current;
        const row = root?.querySelector(".rd-editor__row--selected .rd-editor__row-label");
        const target2 = row?.getClientRects().length ? row : root?.querySelector(".rd-editor__switch") ?? root?.querySelector('[data-role="editor-list-more"]');
        target2?.focus();
      };
      const restoreListFocus = hooks.useRef?.(false);
      const leaveTrigger = hooks.useRef?.(null);
      const requestClose = (event, exit = onClose) => {
        if (busy || closeConfirm) return;
        if (!state.dirty) return exit?.();
        setMenuOpen(null);
        setReloadConfirm(false);
        if (leaveTrigger) leaveTrigger.current = event?.currentTarget ?? dialog?.current?.ownerDocument.activeElement;
        setCloseConfirm({ exit });
      };
      const dismissDelete = () => {
        if (restoreListFocus) restoreListFocus.current = true;
        setDeletion(null);
      };
      useEffect?.(() => {
        const root = dialog?.current;
        if (!root) return void 0;
        const origin = root.ownerDocument.activeElement;
        const initial = root.querySelector('[data-field="command"]:enabled, .rd-editor__field :enabled');
        (initial ?? root).focus({ preventScroll: true });
        return () => {
          if (origin?.isConnected) origin.focus?.({ preventScroll: true });
        };
      }, []);
      useEffect?.(() => {
        const root = dialog?.current;
        if (closeConfirm) {
          root?.querySelector(".rd-editor-close-cancel")?.focus();
          return;
        }
        if (leave) {
          root?.querySelector('[data-role="editor-leave-cancel"]')?.focus();
          return;
        }
        if (leaveTrigger?.current && !busy) {
          const trigger = leaveTrigger.current;
          leaveTrigger.current = null;
          if (!root?.querySelector('[aria-invalid="true"]:focus, .rd-editor__field--invalid :focus')) {
            if (trigger.isConnected) trigger.focus();
            else focusSelected();
          }
        }
        if (!deletion && restoreListFocus?.current) {
          restoreListFocus.current = false;
          focusSelected();
        }
        if (menuOpen) root?.querySelector(".rd-editor__more-menu button:enabled")?.focus({ preventScroll: true });
        if (deletion) root?.querySelector('[data-role="editor-delete-cancel"]')?.focus();
        if (reloadConfirm) root?.querySelector(".rd-editor-reload-cancel")?.focus();
      }, [menuOpen, closeConfirm, reloadConfirm, deletion, leave, busy]);
      useEffect?.(() => {
        if (selectedId === NEW_DRAFT_KEY) dialog?.current?.querySelector('[data-field="command"]')?.focus();
      }, [selectedId]);
      const scanManual = hooks.useRef?.(false);
      useEffect?.(() => {
        if (!scanOpen) return void 0;
        const panel = dialog?.current?.querySelector(".rd-editor__scan");
        if (panel && !panel.contains(panel.ownerDocument.activeElement)) panel.focus({ preventScroll: true });
        return () => {
          const manual = scanManual?.current;
          if (scanManual) scanManual.current = false;
          dialog?.current?.querySelector(manual ? '[data-field="command"]' : '[data-editor-action="scan"]')?.focus({ preventScroll: !manual });
        };
      }, [scanOpen]);
      useEffect?.(() => {
        if (importSuccessCount <= 0 || banner !== null || state.dirty === true) return void 0;
        const node = dialog?.current?.querySelector('[data-banner="import-success"]');
        if (node && !node.contains(node.ownerDocument.activeElement)) node.focus({ preventScroll: true });
        return void 0;
      }, [importSuccessCount, banner]);
      useEffect?.(() => {
        const doc = globalThis.document;
        if (!doc?.addEventListener) return void 0;
        const onKey = (event) => {
          if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
          const root = scanOpen ? dialog?.current?.querySelector(".rd-editor__scan") : deletion || leave || closeConfirm ? dialog?.current?.querySelector('[role="alertdialog"]') : dialog?.current;
          if (event.key === "Tab" && root) {
            const tabbable = [...root.querySelectorAll("button:enabled, input:enabled, select:enabled, textarea:enabled, summary")].filter((node) => node.getClientRects().length && !node.closest("[hidden]"));
            const first = tabbable[0] ?? root;
            const last = tabbable.at(-1) ?? root;
            if (!root.contains(doc.activeElement) || doc.activeElement === (event.shiftKey ? first : last) || doc.activeElement === root) {
              event.preventDefault();
              (event.shiftKey ? last : first).focus();
            }
            return;
          }
          if (event.key !== "Escape") return;
          if (leave || closeConfirm) {
            event.preventDefault();
            event.stopPropagation();
            setLeave(null);
            setCloseConfirm(null);
            return;
          }
          if (event.target?.getAttribute?.("data-role") === "editor-config-filter") {
            event.preventDefault();
            event.stopPropagation();
            if (configFilter !== "") setConfigFilter("");
            else event.target.blur?.();
            return;
          }
          if (scanOpen) {
            event.preventDefault();
            event.stopPropagation();
            const active = doc.activeElement;
            if (active?.matches?.('[data-role="scan-filter"]') && typeof active.value === "string" && active.value !== "") {
              onScanFilter?.("");
              return;
            }
            if (!scanBusy) onScanClose?.();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (deletion) {
            if (!busy) dismissDelete();
            return;
          }
          if (changeType && changeType.id === selectedId) {
            setChangeType(null);
            return;
          }
          if (menuOpen) {
            setMenuOpen(null);
            focusMore();
            return;
          }
          if (reloadConfirm) {
            setReloadConfirm(false);
            root?.querySelector(".rd-editor-close")?.focus();
            return;
          }
          requestClose();
        };
        doc.addEventListener("keydown", onKey, true);
        return () => doc.removeEventListener("keydown", onKey, true);
      }, [state.dirty, onClose, menuOpen, closeConfirm, reloadConfirm, busy, deletion, leave, changeType, selectedId, configFilter, scanOpen, scanBusy, onScanClose, onScanFilter]);
      const draft = selectedId === null ? void 0 : state.drafts.get(selectedId);
      const disabled = busy === true || state.readOnly === true;
      const recovering = state.readOnly && ["duplicate", "inconsistent"].includes(state.saveError?.kind);
      const textProps = recovering ? { readOnly: true } : { disabled };
      const readOnlyHint = state.saveError?.kind === "inconsistent" ? "请核对任务与配置并重新加载" : recovering ? "请重新打开编辑器核对复制结果" : ".vscode 目录不可写";
      const rows = [...state.drafts.entries()].map(([id, value]) => {
        const row = rowOf(value);
        return { id, row: { ...row, label: row.label?.trim() || value.command?.trim() || (value.configId == null ? "新建配置" : "未命名配置") } };
      });
      const configSearch = createListSearch(configFilter);
      const visibleRows = configSearch.active ? rows.filter(({ id, row }) => configSearch.matches(`${row.label}
${configSearchTextOf(state.drafts.get(id))}`)) : rows;
      const applyEditTo = (patch) => {
        setChangeType(null);
        onEdit(selectedId, patch);
      };
      const profiles = state.sdkProfiles ?? [];
      const sdks = (state.sdks ?? []).filter((item) => typeof item?.sdkId === "string" && item.sdkId !== "");
      const profile = profileForValues(profiles.find((item) => item.id === draft?.sdkProfileId), draft?.sdkValues);
      const sdkInstance = sdks.find((item) => item.sdkId === draft?.sdkId);
      const updateTemplate = (definition, sdkValues) => {
        const result = resolveSdkCommand(definition, "run", sdkValues);
        applyEditTo({ sdkProfileId: definition.id, sdkValues, command: result.ok ? result.command : "", args: result.ok ? result.args : [] });
      };
      const requestChange = (name, patch) => {
        if (Object.keys(draft?.sdkValues ?? {}).length || draft?.command?.trim() || draft?.args?.length) {
          setChangeType({ id: selectedId, name, patch });
        } else applyEditTo(patch);
      };
      const changeProfile = (id) => {
        const next = profiles.find((item) => item.id === id);
        const clean = { sdkId: sdkInstance ? null : draft.sdkId ?? null, targetId: sdkInstance ? sdkInstance.targetId ?? null : draft.targetId, sdkProfileId: next?.id ?? null, sdkValues: {} };
        const run = next && resolveSdkCommand(next, "run", {});
        requestChange(next?.name ?? "通用命令", { ...clean, command: run?.ok ? run.command : "", args: run?.ok ? run.args : [] });
      };
      const selectSdkInstance = (sdkId) => {
        if (sdkId.startsWith("__system:") || !sdkId) {
          applyEditTo({ sdkId: null, targetId: sdkId.slice("__system:".length) || null });
          return;
        }
        const instance = sdks.find((item) => item.sdkId === sdkId);
        if (instance === void 0) return;
        applyEditTo({ sdkId, targetId: instance.targetId ?? null });
      };
      const target = state.targets?.find((item) => item.targetId === (sdkInstance ? sdkInstance.targetId : draft?.targetId));
      const fieldError = fieldErrorOf(state.saveError);
      const sectionNodes = SECTION_TITLES.map(([section, title]) => {
        const folded = section !== "task";
        const children = folded ? [h("summary", { key: `section-title-${section}`, className: "rd-editor__section-title" }, title)] : [];
        const fields2 = section === "task" ? ["label", "sdkId", "command", "args", "options.cwd", "options.env"] : FIELDS_OF_SECTION[section];
        for (const field of fields2) {
          if (field === "readiness") {
            children.push(...readinessControls(h, { value: draft?.readiness, disabled, textProps, fieldError, onEdit: applyEditTo }));
            continue;
          }
          if (field === "sdkId") {
            const runtimeError = ["targetId", "sdkId"].includes(fieldError?.parameter);
            const profileError = fieldError?.parameter === "sdkProfileId";
            const systemTargets = targetSuggestionsOf(state);
            const sdkKnown = sdkInstance && (!sdkInstance.targetId || systemTargets.some((item) => item.value === sdkInstance.targetId));
            if (profiles.length || draft?.sdkProfileId || profileError) {
              children.push(h(
                "label",
                { key: "profile", className: "rd-editor__field" },
                h("span", { className: "rd-editor__field-label" }, "配置类型"),
                h(
                  "select",
                  {
                    className: "rd-editor__select",
                    "data-field": "sdkProfileId",
                    disabled,
                    value: draft?.sdkProfileId ?? "",
                    ...profileError && invalidProps,
                    onChange: (event) => changeProfile(event.currentTarget.value)
                  },
                  h("option", { value: "" }, "通用命令"),
                  draft?.sdkProfileId && !profile ? h("option", { disabled: true, value: draft.sdkProfileId }, `类型不可用：${draft.sdkProfileId}`) : null,
                  ...profiles.map((item) => h("option", { key: item.id, value: item.id }, item.name))
                ),
                profileError ? errorMessage(h, fieldError.text) : null
              ));
            }
            if (changeType && changeType.id === selectedId) children.push(h(
              "div",
              { key: "confirm-type", className: "rd-field-row", role: "alert" },
              h("span", null, `切换为「${changeType.name}」会清空原命令、参数和类型字段。`),
              h("button", { type: "button", className: "rd-button", "data-role": "type-cancel", onClick: () => setChangeType(null) }, "保留原配置"),
              h("button", { type: "button", className: "rd-button", "data-role": "type-confirm", disabled, onClick: () => {
                applyEditTo(changeType.patch);
                setChangeType(null);
              } }, "切换类型")
            ));
            children.push(h(
              "div",
              { key: "instance", className: "rd-editor__field" },
              h(
                "div",
                { className: "rd-editor__env-head" },
                h("label", { className: "rd-editor__field-label", htmlFor: "rd-editor-runtime" }, "运行于"),
                h("button", {
                  type: "button",
                  className: "rd-editor__env-mode",
                  "data-role": "manage-environments",
                  onClick: () => setEnvHint({ selectedId })
                }, "如何管理环境和 SDK")
              ),
              // 两级:一级是运行环境(本机/各目标机器),二级是该环境下的 SDK;也可只选环境用它默认的工具链
              h(
                "select",
                {
                  id: "rd-editor-runtime",
                  className: "rd-editor__select",
                  "data-field": "sdkId",
                  disabled: disabled || state.settingsCorrupted,
                  ...runtimeError && invalidProps,
                  value: draft?.sdkId ? draft.sdkId : draft?.targetId ? `__system:${draft.targetId}` : "",
                  onChange: (event) => selectSdkInstance(event.currentTarget.value)
                },
                state.settingsCorrupted ? null : h("optgroup", { key: "env-local", label: "本机" }, [
                  h("option", { key: "local-default", value: "" }, "本机默认环境"),
                  ...sdks.filter((item) => !item.targetId).map((item) => h("option", { key: item.sdkId, value: item.sdkId }, sdkEnvironmentLabel(item, state)))
                ]),
                ...systemTargets.map((item) => h("optgroup", { key: `env:${item.value}`, label: item.label }, [
                  h("option", { key: `__system:${item.value}`, value: `__system:${item.value}` }, `${item.label} · 默认工具链`),
                  ...sdks.filter((sdk) => sdk.targetId === item.value).map((sdk) => h("option", { key: sdk.sdkId, value: sdk.sdkId }, sdkEnvironmentLabel(sdk, state)))
                ])),
                draft?.sdkId && !sdkKnown ? h("option", { key: "__stale", disabled: true, value: draft.sdkId }, `实例不可用：${draft.sdkId}（保留待修复）`) : null,
                draft?.targetId && !draft?.sdkId && !systemTargets.some((item) => item.value === draft.targetId) ? h("option", { key: "__stale-target", value: `__system:${draft.targetId}`, disabled: true }, "目标已不可用，请重选") : null
              ),
              runtimeError ? errorMessage(h, fieldError.text) : null,
              envHint !== null && envHint.selectedId === selectedId ? h("span", { key: "env-hint", className: "rd-editor__field-help", "data-role": "manage-environments-hint", role: "status" }, ENV_MANAGE_HINT) : null
            ));
            if (draft && typeof onProjectMapping === "function") {
              const unavailable = state.settingsCorrupted || (draft.sdkId ? !sdkKnown : draft.targetId && !target);
              const blocked = !draft.configId || state.dirty || state.draftDirty ? "请先保存当前运行配置。" : unavailable ? "请重新选择可用的运行环境和 SDK。" : disabled ? "当前配置不可编辑。" : null;
              children.push(h(ProjectPlan, {
                key: JSON.stringify([state.workspace?.id, selectedId, target?.targetId, state.revision, blocked]),
                config: draft,
                target,
                blocked,
                onChange: onProjectMapping
              }));
            }
            if (target?.type === "ssh" || target?.type === "docker-remote") {
              const stepCwds = (draft?.hooks ?? []).map((step) => step.cwd).filter(Boolean);
              children.push(h(ProjectMappingPanel, { key: `project:${selectedId}:${target.targetId}`, target, cwd: draft?.cwd ?? "", stepCwds, onChange: onProjectMapping, onRefreshCatalog }));
            }
            if (draft?.sdkId && !sdkKnown) {
              children.push(h(
                "span",
                { key: "sdk-instance-error", className: "rd-editor__field-error" },
                `实例不可用：${draft.sdkId}，请重新选择或解除绑定`
              ));
            } else if (draft?.sdkId && sdkInstance && sdkInstance.type && draft.sdkProfileId && sdkInstance.type !== draft.sdkProfileId) {
              children.push(h(
                "span",
                { key: "sdk-instance-warning", className: "rd-editor__field-help" },
                `实例类型 ${sdkInstance.type} 与模板 ${draft.sdkProfileId} 不一致`
              ));
            }
            if (profile) {
              const resolved = resolveSdkCommand(profile, "run", draft.sdkValues);
              if (isSyncProfile(profile)) {
                const error = syncTargetError(profile, target);
                children.push(h(
                  "span",
                  { key: "sync-help", className: error ? "rd-editor__field-error" : "rd-editor__field-help" },
                  error ?? "在本机使用系统 SSH 同步，不读取看板密码。保存后可在远程配置的「启动前」引用。请核对源目录和排除项，不自动应用 Git 忽略规则。"
                ));
              }
              children.push(h(SdkFields, {
                key: `sdk:${selectedId}:${profile.id}`,
                profile,
                values: draft.sdkValues,
                disabled,
                textProps,
                onChange: (values) => updateTemplate(profile, values)
              }));
              if (!resolved.ok) children.push(h(
                "span",
                { key: "sdk-error", className: "rd-editor__field-error" },
                `${profile.fields?.find((item) => item.id === resolved.field)?.name ?? resolved.field}：${resolved.reason}`
              ));
            }
          }
          if (draft?.sdkProfileId && (field === "command" || field === "args")) continue;
          if (field === "sdkId") continue;
          if (field === "options.env") {
            children.push(h(EnvironmentField, { key: `env:${selectedId}`, draft: draft ?? {}, disabled, textProps, fieldError, onEdit: applyEditTo }));
            continue;
          }
          if (field === "hooks") {
            children.push(h("span", { key: "hooks-help", className: "rd-editor__field-help" }, HOOKS_HELP));
            if (fieldError?.parameter === "hooks") children.push(h("span", { key: "hooks-error", className: "rd-editor__field-error", role: "alert" }, fieldError.text));
            children.push(h(RunHooks, {
              key: `hooks:${selectedId}`,
              draft: draft ?? {},
              configs: [...state.drafts.values()].map((item) => ({
                configId: item.configId,
                label: item.label,
                name: item.label,
                targetId: item.targetId
              })),
              profile,
              disabled,
              textProps,
              onEdit: applyEditTo
            }));
            continue;
          }
          children.push(h(Field, {
            key: `field-${section}:${field}`,
            draft: draft ?? {},
            field,
            disabled,
            textProps,
            fieldError,
            placeholder: field === "options.cwd" && target && target.type !== "local" ? `${target.name ?? target.type} 内的目录，如 /app` : placeholderOf(field, state),
            suggestions: [],
            onEdit: applyEditTo
          }));
        }
        const invalid2 = fieldError != null && fields2.some((key) => fieldError.parameter === key || fieldError.parameter?.startsWith(`${key}.`));
        return h(folded ? "details" : "div", { key: `section-${section}`, className: "rd-editor__section", "data-section": section, ...folded && invalid2 && { open: true } }, children);
      });
      const icon = (name) => hooks.toolIcon?.(name);
      const persisted = draft?.configId != null;
      const selectedLabel = rows.find((item) => item.id === selectedId)?.row.label ?? "";
      const saveAction = state.mode === "create" ? SAVE_ACTION.CREATE : SAVE_ACTION.UPDATE;
      const switchTo = (id) => {
        if (id === NEW_DRAFT_KEY) onCreate?.();
        else onSelect(id);
      };
      const requestSwitch = (id, trigger) => {
        if (busy || leave) return false;
        if (id === selectedId && id !== NEW_DRAFT_KEY) return true;
        setReloadConfirm(false);
        if (state.draftDirty) {
          setMenuOpen(null);
          if (leaveTrigger) leaveTrigger.current = trigger ?? dialog?.current?.querySelector('[data-editor-action="new"]');
          setLeave({ id, label: id === NEW_DRAFT_KEY ? "新建配置" : rows.find((item) => item.id === id)?.row.label });
          return false;
        }
        switchTo(id);
        return true;
      };
      const create = () => requestSwitch(NEW_DRAFT_KEY);
      const remove = () => setDeletion({ id: selectedId, name: state.configs?.find((item) => item.configId === selectedId)?.label || selectedLabel, persisted });
      const copy = () => onDuplicate(selectedId);
      const scanReason = scanDisabledReason({ dirty: state.dirty === true, readOnly: state.readOnly === true, busy: busy === true, scanBusy });
      const listActions = [
        { id: "new", label: "新建配置", glyph: "add", run: create },
        { id: "delete", label: persisted ? "删除配置" : "丢弃草稿", glyph: "remove", blocked: !draft, run: remove },
        { id: "copy", label: "复制配置", glyph: "copy", blocked: !persisted, run: copy },
        { id: "scan", label: "自动识别项目", glyph: "search", blocked: scanReason !== null, hint: scanReason ?? "自动识别项目", run: () => onScanOpen?.() }
      ];
      const menu = (side, actions) => menuOpen !== side ? null : h("div", {
        key: "menu",
        className: "rd-editor__more-menu",
        role: "menu",
        "aria-label": side === "list" ? "运行配置选项" : "配置操作",
        onKeyDown: (event) => {
          if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          const options = [...event.currentTarget.querySelectorAll("button:enabled")];
          const step = event.key === "ArrowDown" ? 1 : -1;
          const index = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : (options.indexOf(event.target) + options.length + step) % options.length;
          options[index]?.focus();
        },
        onBlur: (event) => {
          if (!event.currentTarget.contains(event.relatedTarget) && !event.relatedTarget?.closest?.(".rd-editor__more")) setMenuOpen(null);
        }
      }, actions.map((action) => h("button", {
        key: action.id,
        type: "button",
        role: "menuitem",
        "data-action": action.id,
        disabled: disabled || action.blocked,
        title: action.hint,
        onClick: () => {
          setMenuOpen(null);
          focusMore();
          action.run();
        }
      }, action.glyph ? icon(action.glyph) : null, action.label)));
      const more = (side, label) => h("button", {
        key: "more",
        type: "button",
        className: "rd-icon-button rd-editor__more",
        "data-role": side === "list" ? "editor-list-more" : "editor-more",
        "aria-label": label,
        "aria-haspopup": "menu",
        "aria-expanded": menuOpen === side,
        title: label,
        disabled,
        onClick: () => setMenuOpen(menuOpen === side ? null : side)
      }, icon("more") ?? "⋯");
      const leftChildren = [
        h("div", { key: "head", className: "rd-editor__head" }, [
          rows.length > 1 ? h("select", {
            key: "switch",
            className: "rd-editor__switch",
            value: selectedId ?? "",
            "aria-label": "切换配置",
            disabled: busy,
            onChange: (event) => {
              setConfigFilter("");
              requestSwitch(event.currentTarget.value, event.currentTarget);
            }
          }, rows.map(({ id, row }) => h("option", { key: id, value: id }, row.label || "未命名配置"))) : null,
          h("span", { key: "title", className: "rd-editor__title", title: state.workspace?.path ?? "" }, "运行配置"),
          ...listActions.map((action) => h("button", {
            key: action.id,
            className: "rd-icon-button",
            type: "button",
            "data-editor-action": action.id,
            title: action.hint ?? (state.readOnly ? readOnlyHint : action.label),
            "aria-label": action.label,
            disabled: disabled || action.blocked,
            onClick: action.run
          }, icon(action.glyph))),
          more("list", "更多选项"),
          menu("list", [listActions[0], listActions[2], {
            id: "visibility",
            label: draft?.hidden ? "取消隐藏" : "在看板中隐藏",
            glyph: draft?.hidden ? "visible" : "hidden",
            blocked: !draft,
            hint: "保存配置后生效",
            run: () => applyEditTo({ hidden: !draft.hidden })
          }, { ...listActions[1], glyph: "trash" }, listActions[3]])
        ])
      ];
      if (rows.length > 1) {
        leftChildren.push(h("div", {
          key: "config-search",
          className: "rd-editor__config-search",
          "data-role": "editor-config-search",
          role: "search"
        }, [
          h("input", {
            key: "input",
            type: "search",
            className: "rd-editor__input rd-editor__config-search-input",
            value: configFilter,
            placeholder: "搜索配置名称、命令或目录",
            "aria-label": "搜索运行配置",
            "data-role": "editor-config-filter",
            autoComplete: "off",
            spellCheck: false,
            onChange: (event) => setConfigFilter(event.currentTarget.value)
          }),
          configFilter === "" ? null : h("button", {
            key: "clear",
            type: "button",
            className: "rd-editor__config-search-clear",
            "data-role": "editor-config-filter-clear",
            title: "清除搜索",
            "aria-label": "清除搜索",
            onClick: () => setConfigFilter("")
          }, icon("close"))
        ]));
      }
      if (state.configs.length === 0) {
        leftChildren.push(h("div", { key: "scan-entry", className: "rd-editor__scan-entry" }, [
          h("button", {
            key: "button",
            type: "button",
            className: "rd-button rd-editor__scan-entry-button",
            "data-role": "editor-scan-entry",
            disabled: disabled || scanReason !== null,
            title: scanReason ?? "自动识别项目",
            onClick: () => onScanOpen?.()
          }, icon("search"), "自动识别项目"),
          scanReason !== null ? h("span", {
            key: "reason",
            className: "rd-editor__scan-entry-reason",
            "data-role": "editor-scan-entry-reason"
          }, scanReason) : null
        ]));
      }
      if (configSearch.active && visibleRows.length === 0) {
        leftChildren.push(h("div", {
          key: "config-search-empty",
          className: "rd-editor__config-search-empty",
          "data-role": "editor-config-search-empty"
        }, [
          h("div", { key: "text" }, "没有匹配的运行配置"),
          h("button", {
            key: "clear",
            type: "button",
            className: "rd-button",
            "data-role": "editor-config-filter-reset",
            onClick: () => setConfigFilter("")
          }, "清除搜索")
        ]));
      }
      for (const { id, row } of visibleRows) {
        leftChildren.push(h(
          "div",
          {
            key: `row-${id}`,
            role: "listitem",
            draggable: configSearch.active === false && !disabled && state.drafts.get(id).configId != null,
            onContextMenu: (event) => {
              event.preventDefault();
              if (disabled) return;
              if (selectedId !== id && !requestSwitch(id, event.currentTarget.querySelector("button"))) return;
              setMenuOpen("list");
            },
            onDragStart: (event) => {
              if (configSearch.active) {
                event.preventDefault();
                return;
              }
              event.dataTransfer.setData("application/x-rd-editor-row", id);
            },
            onDragOver: (event) => {
              if (!configSearch.active && !disabled && state.drafts.get(id).configId != null) event.preventDefault();
            },
            onDrop: (event) => {
              event.preventDefault();
              if (disabled || configSearch.active) return;
              const source = event.dataTransfer.getData("application/x-rd-editor-row");
              const rect = event.currentTarget.getBoundingClientRect();
              onReorder?.(source, id, event.clientY >= rect.top + rect.height / 2);
            },
            className: ["rd-editor__row", id === selectedId && "rd-editor__row--selected", row.hidden && "rd-editor__row--hidden"].filter(Boolean).join(" ")
          },
          h("span", { key: "handle", className: "rd-editor__drag-handle", "aria-hidden": "true", title: "拖动排序" }),
          h("button", {
            key: "label",
            type: "button",
            className: "rd-editor__row-label",
            "aria-pressed": id === selectedId ? "true" : "false",
            title: row.hidden ? `${row.label}（已隐藏）` : row.label,
            disabled: busy,
            onClick: (event) => {
              if (selectedId !== id) requestSwitch(id, event.currentTarget);
            }
          }, row.label),
          row.hidden ? h("span", { className: "rd-editor__hidden", title: "已隐藏" }, icon("hidden")) : null
        ));
      }
      const rightChildren = [];
      if (state.cleanupNotice) rightChildren.push(h("div", {
        key: "cleanup",
        className: "rd-editor__banner",
        role: "alert"
      }, state.cleanupNotice));
      if (banner !== null) {
        rightChildren.push(bannerNodeOf(h, {
          banner,
          busy,
          disabled: disabled && banner.kind !== "inconsistent",
          selectedId,
          onSave,
          onReload,
          onOverwrite,
          onReselect,
          onSwapReload: () => setReloadConfirm(true)
        }));
      }
      if (importSuccessCount > 0 && banner === null && state.dirty !== true) {
        rightChildren.push(importSuccessNode(h, {
          count: importSuccessCount,
          busy,
          onDone: requestClose
        }));
      }
      if (reloadConfirm === true) {
        rightChildren.push(reloadConfirmNode(h, {
          onConfirm: () => {
            setReloadConfirm(false);
            onReload?.();
          },
          onCancel: () => setReloadConfirm(false)
        }));
      }
      if (draft === void 0) {
        rightChildren.push(h("div", { key: "empty", className: "rd-empty" }, NO_SELECTION_TEXT));
      } else {
        rightChildren.unshift(h("div", { key: "detail-head", className: "rd-editor__detail-head" }, [
          h("span", { key: "title", className: "rd-editor__detail-title" }, draft.label?.trim() || (state.mode === "create" ? "新建配置" : "编辑配置")),
          more("detail", "更多操作"),
          h("button", {
            key: "close",
            type: "button",
            className: "rd-icon-button rd-editor-close",
            "aria-label": "关闭编辑器",
            disabled: busy === true,
            onClick: requestClose
          }, icon("close") ?? "×"),
          menu("detail", [
            { id: "save", label: "保存", glyph: "save", run: () => onSave(saveAction) },
            ...persisted ? [listActions[2]] : []
          ])
        ]));
        if (draft.sdkProfileId && state.configs.find((item) => item.configId === selectedId)?.templateOverride) {
          rightChildren.push(h("div", { key: "template-override", className: "rd-editor__banner", role: "status" }, TEMPLATE_OVERRIDE_TEXT));
        }
        if (fieldError) {
          const parameter = fieldError.parameter;
          const visible = ["sdkId", "targetId", "sdkProfileId", "hooks", "label", "options.cwd", "options.env", "group", "order"];
          if (!draft.sdkProfileId) visible.push("command", "args");
          const spec = readinessFields[draft.readiness?.kind];
          visible.push("readiness.kind");
          if (spec) visible.push(`readiness.${spec.key}`, "readiness.timeoutMs");
          if (!visible.includes(parameter)) {
            const label = profile?.fields?.find((item) => `sdkValues.${item.id}` === parameter)?.name ?? parameter;
            rightChildren.push(errorMessage(h, label ? `${label}：${fieldError.text}` : fieldError.text));
          }
        }
        rightChildren.push(...sectionNodes);
      }
      rightChildren.push(h("div", { key: "foot", className: "rd-editor__foot", hidden: Boolean(closeConfirm) }, [
        h("button", {
          key: "save",
          type: "button",
          className: "rd-button rd-button-primary rd-editor-save",
          disabled: disabled || draft === void 0,
          onClick: () => onSave(saveAction)
        }, busy === true ? "保存中" : "保存"),
        h("button", {
          key: "cancel",
          type: "button",
          className: "rd-button rd-editor-cancel",
          disabled: busy === true,
          onClick: (event) => requestClose(event, onCancel)
        }, "取消"),
        state.mode === "create" ? null : h("button", {
          key: "duplicate",
          type: "button",
          className: "rd-button rd-editor-duplicate",
          disabled: disabled || selectedId === null,
          onClick: () => onDuplicate(selectedId)
        }, "复制")
      ]));
      const scanFilterActive = activeScanFilter.trim() !== "";
      const activeScanGroupOptions = {
        [SCAN_GROUP_DIMENSION_LANGUAGE]: scanGroupOptions?.[SCAN_GROUP_DIMENSION_LANGUAGE] !== false,
        [SCAN_GROUP_DIMENSION_FOLDER]: scanGroupOptions?.[SCAN_GROUP_DIMENSION_FOLDER] !== false
      };
      const activeCollapsedKeys = scanFilterActive ? Array.isArray(scanFilterCollapsed) ? scanFilterCollapsed : [] : Array.isArray(scanCollapsed) ? scanCollapsed : [];
      const changeScanGroupOption = (dimension, enabled) => {
        if (!SCAN_GROUP_DIMENSIONS.includes(dimension)) return;
        const value = enabled === true;
        setScanGroupOptions((prev) => {
          const current = prev ?? {};
          if (current[dimension] === value) return prev;
          return { ...current, [dimension]: value };
        });
      };
      const toggleScanGroup = (key) => {
        if (typeof key !== "string" || key === "" || activeScan === null) return;
        if (scanFilterActive) {
          setScanFilterCollapsed((prev) => {
            const current = Array.isArray(prev) ? prev : [];
            return current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
          });
          return;
        }
        setScanCollapsed((prev) => {
          const current = Array.isArray(prev) ? prev : [];
          return current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
        });
      };
      const scanNode = activeScan ? scanPanelNode(h, {
        scan: activeScan,
        groupOptions: activeScanGroupOptions,
        collapsedKeys: activeCollapsedKeys,
        onManual: () => {
          if (scanManual) scanManual.current = true;
          onScanClose?.();
          create();
        },
        onRescan: onScanRescan,
        onClose: onScanClose,
        onToggle: onScanToggle,
        onToggleAll: onScanToggleAll,
        onFilter: onScanFilter,
        onImport: onScanImport,
        onToggleGroup: toggleScanGroup,
        onGroupOption: changeScanGroupOption,
        onSelectGroup: onScanGroupToggle
      }) : null;
      const inert = deletion || leave || closeConfirm || scanNode ? true : void 0;
      return h("div", { key: "dialog", ref: dialog, tabIndex: -1, className: "rd-editor", role: "dialog", "aria-modal": true, "aria-label": "配置编辑器" }, [
        h("div", { key: "left", inert, className: "rd-editor__left" }, leftChildren),
        h("div", { key: "right", inert, className: "rd-editor__right" }, rightChildren),
        closeConfirm ? closeConfirmNode(h, { onConfirm: closeConfirm.exit, onCancel: () => setCloseConfirm(null) }) : null,
        leave ? h(
          "div",
          { key: "leave", className: "rd-editor__shade" },
          h(
            "div",
            { className: "rd-editor__delete rd-editor__leave", role: "alertdialog", "aria-modal": true, "aria-labelledby": "rd-leave-title", "aria-describedby": "rd-leave-note" },
            h("strong", { id: "rd-leave-title" }, `「${selectedLabel}」有未保存的改动`),
            h("div", { id: "rd-leave-note" }, `切换到「${leave.label}」前，是否保存当前配置？`),
            h(
              "div",
              { className: "rd-confirm__actions" },
              h("button", {
                type: "button",
                className: "rd-button rd-button-primary",
                disabled,
                onClick: () => {
                  setLeave(null);
                  onSave(saveAction, leave.id);
                }
              }, "保存并切换"),
              h("button", {
                type: "button",
                className: "rd-button rd-editor__discard",
                disabled: busy,
                onClick: () => {
                  setLeave(null);
                  switchTo(leave.id);
                }
              }, "放弃并切换"),
              h("button", {
                type: "button",
                className: "rd-button",
                "data-role": "editor-leave-cancel",
                onClick: () => setLeave(null)
              }, "取消")
            )
          )
        ) : null,
        deletion ? h(
          "div",
          { key: "delete", className: "rd-editor__shade" },
          h(
            "div",
            { className: "rd-editor__delete", role: "alertdialog", "aria-modal": true, "aria-labelledby": "rd-delete-title", "aria-describedby": "rd-delete-note" },
            h("strong", { id: "rd-delete-title" }, `${deletion.persisted ? "删除配置" : "丢弃草稿"}「${deletion.name}」？`),
            h("div", { id: "rd-delete-note" }, deletion.persisted ? "确认后立即删除配置、关联任务和已结束的运行记录；仍活动的任务会保留，不会停止正在运行的实例。此操作无法撤销。" : "尚未保存的内容将丢失，不会删除已有配置。"),
            deletion.error ? h("div", { role: "alert", className: "rd-editor__field-error" }, deletion.error) : null,
            h(
              "div",
              { className: "rd-confirm__actions" },
              h("button", {
                type: "button",
                className: "rd-button",
                "data-role": "editor-delete-confirm",
                disabled: busy,
                onClick: async () => {
                  const error = await onDelete(deletion.id);
                  if (error) setDeletion({ ...deletion, error });
                  else dismissDelete();
                }
              }, deletion.persisted ? "删除配置" : "丢弃草稿"),
              h("button", { type: "button", className: "rd-button", "data-role": "editor-delete-cancel", disabled: busy, onClick: dismissDelete }, "取消")
            )
          )
        ) : null,
        scanNode
      ]);
    };
  }

  // src/client-log-noise.js
  var NODE_DEP0190_WARNING = /^\(node:\d+\) \[DEP0190\] DeprecationWarning: /;
  var NODE_TRACE_HINT = /^\(Use `node --trace-deprecation \.\.\.` to show where the warning was created\)$/;
  function isLogNoiseText(text3) {
    const line = String(text3 ?? "").replace(/\r$/u, "");
    return NODE_DEP0190_WARNING.test(line) === true || NODE_TRACE_HINT.test(line) === true;
  }
  function visibleLogLinesOf(lines2) {
    return (lines2 ?? []).filter((line) => line.text !== "" && !isLogNoiseText(line.text));
  }

  // src/search-match.mjs
  var ANSI_PATTERN = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u001b[()*+][0-9A-Za-z]|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
  var MIN_POSITIVE = 1;
  function stripAnsiWithMap(raw) {
    const kept = [];
    const toRaw = [];
    const atRaw = new Int32Array(raw.length + MIN_POSITIVE);
    let plainFrom = 0;
    const fillGap = (from, to, point) => {
      for (let index = from; index < to; index += 1) atRaw[index] = point;
    };
    const take = (from, to) => {
      for (let index = from; index < to; index += 1) {
        atRaw[index] = kept.length;
        kept.push(raw[index]);
        toRaw.push(index);
      }
    };
    ANSI_PATTERN.lastIndex = 0;
    for (let match = ANSI_PATTERN.exec(raw); match !== null; match = ANSI_PATTERN.exec(raw)) {
      take(plainFrom, match.index);
      fillGap(match.index, match.index + match[0].length, kept.length);
      plainFrom = match.index + match[0].length;
    }
    take(plainFrom, raw.length);
    atRaw[raw.length] = kept.length;
    toRaw.push(raw.length);
    const text3 = kept.join("");
    const toRawAt = [];
    let unit = 0;
    while (unit <= text3.length) {
      toRawAt.push(toRaw[unit] ?? raw.length);
      unit += codePointWidthAt(text3, unit) || MIN_POSITIVE;
    }
    return { text: text3, toRaw: Int32Array.from(toRaw), atRaw, toRawAt: Int32Array.from(toRawAt) };
  }
  var utf8WidthOf = (codePoint) => {
    if (codePoint < 128) return 1;
    if (codePoint < 2048) return 2;
    if (codePoint < 65536) return 3;
    return 4;
  };
  function compilePattern({ pattern, caseSensitive, wholeWord, regex }) {
    if (typeof pattern !== "string" || pattern.trim() === "") return { ok: false, reason: "bad-pattern" };
    const source = regex === true ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let expression;
    try {
      expression = new RegExp(source, `u${caseSensitive === true ? "" : "i"}`);
    } catch {
      return { ok: false, reason: "bad-pattern" };
    }
    return { ok: true, source, flags: expression.flags, wholeWord: wholeWord === true };
  }
  var isWordChar = (code) => code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
  var codePointWidthAt = (text3, index) => {
    if (index >= text3.length) return 0;
    const code = text3.charCodeAt(index);
    const paired = code >= 55296 && code <= 56319 && index + MIN_POSITIVE < text3.length;
    const low = paired ? text3.charCodeAt(index + MIN_POSITIVE) : 0;
    return paired && low >= 56320 && low <= 57343 ? 2 : MIN_POSITIVE;
  };
  function findHits(chars, { source, flags, wholeWord }, bytes = void 0, limit = Infinity) {
    const text3 = typeof chars === "string" ? chars : chars.join("");
    const expression = new RegExp(source, `${flags}g`);
    let unit = 0;
    let point = 0;
    let offset = 0;
    function advance(to) {
      while (unit < to) {
        const code = text3.codePointAt(unit);
        if (bytes === void 0) offset += utf8WidthOf(code);
        unit += code >= 65536 ? 2 : 1;
        point += 1;
      }
      return point;
    }
    const hits = [];
    for (; ; ) {
      const match = expression.exec(text3);
      if (match === null) break;
      if (match[0].length === 0) {
        const width = codePointWidthAt(text3, match.index);
        if (width === 0) break;
        expression.lastIndex = match.index + width;
        continue;
      }
      if (wholeWord && (isWordChar(text3.charCodeAt(match.index - 1)) || isWordChar(text3.charCodeAt(expression.lastIndex)))) continue;
      const start = advance(match.index);
      const byte = bytes === void 0 ? offset : bytes[start];
      hits.push({ start, end: advance(expression.lastIndex), byte });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  // src/client-search-view.js
  var ANSI_SEQUENCE = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u001b[()*+][0-9A-Za-z]|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/y;
  var MIN_POSITIVE2 = 1;
  function codePointWidthAt2(text3, index) {
    if (index >= text3.length) return 0;
    const code = text3.charCodeAt(index);
    const paired = code >= 55296 && code <= 56319 && index + MIN_POSITIVE2 < text3.length;
    const low = paired ? text3.charCodeAt(index + MIN_POSITIVE2) : 0;
    return paired && low >= 56320 && low <= 57343 ? 2 : MIN_POSITIVE2;
  }
  function endOfRawHit(raw, unit) {
    const width = codePointWidthAt2(raw, unit) || MIN_POSITIVE2;
    ANSI_SEQUENCE.lastIndex = unit + width;
    const next = ANSI_SEQUENCE.exec(raw);
    return unit + width + (next?.[0].length ?? 0);
  }
  function rawTailMap(raw, text3, toRaw) {
    const table = [];
    let unit = 0;
    while (unit <= text3.length) {
      table.push(toRaw[unit] ?? raw.length);
      unit += codePointWidthAt2(text3, unit) || MIN_POSITIVE2;
    }
    return table;
  }
  var SEARCH_ROUTES = Object.freeze({
    start: (runId) => `/runs/${encodeURIComponent(runId)}/search`,
    page: () => "/search/page",
    context: () => "/search/context",
    release: () => "/search/release"
  });
  var DEFAULT_OPTIONS = Object.freeze({ caseSensitive: false, wholeWord: false, regex: false });
  var SEARCH_TRUNCATED_AT = 1e3;
  var SEARCH_PAGE_SIZE = 100;
  var hitCounterText = ({ total, index }) => {
    if (total === 0) return "已加载区间内无匹配";
    if (index === 0) return `已加载区间内匹配 ${total} 处`;
    return `第 ${index} / ${total} 处（已加载区间内）`;
  };
  var DEEP_MESSAGE = Object.freeze({
    cleared: "日志已清空，结果已失效",
    deleted: "记录已删除",
    changed: "选中对象已变更，请重新搜索",
    replaced: "日志已被外部修改，结果已失效",
    notCleared: "这条记录还没有输出",
    corrupted: "运行记录文件损坏，无法搜索",
    badPattern: "搜索词无效：不能为空，正则模式下必须是合法正则表达式",
    // r24 L648:建快照时内存不够。不是「参数不对」也不是「环境坏了」,出路在设置页与搜索词本身
    snapshotLimit: "日志保留窗口超出了内存上限，无法建立搜索快照。可以在宿主设置里调大「日志内存上限」，或换更精确的搜索词后重试",
    rejected: "搜索被拒绝",
    empty: "保留窗口内无匹配",
    truncated: "结果已截断，请换更精确的搜索词",
    searching: "搜索中…"
  });
  var BAD_PATTERN_REASONS = /* @__PURE__ */ new Set(["bad-pattern"]);
  var SNAPSHOT_LIMIT_REASONS = /* @__PURE__ */ new Set(["snapshot-limit"]);
  var stepLimit = (value, min, max) => value < min ? min : value > max ? max : value;
  var beforeCoord = (a, b) => a.line < b.line || a.line === b.line && a.offset < b.offset;
  var optionsOf = (query) => ({
    caseSensitive: query?.caseSensitive === true,
    wholeWord: query?.wholeWord === true,
    regex: query?.regex === true
  });
  var INITIAL_QUERY = Object.freeze({ pattern: "", ...DEFAULT_OPTIONS });
  var NO_HIT = Object.freeze({ index: 0, total: 0, hit: null });
  function computeHits({ lines: lines2 = [], pattern = "", options = DEFAULT_OPTIONS, clearedView = false, anchor = null }) {
    const compiled = clearedView === true || pattern.trim() === "" ? null : compilePattern({ pattern, ...optionsOf(options) });
    if (compiled === null || compiled.ok === false) return { hits: [], byLine: /* @__PURE__ */ new Map(), rawByLine: /* @__PURE__ */ new Map(), total: 0, index: 0, hit: null };
    const hits = [];
    const byLine = /* @__PURE__ */ new Map();
    const rawByLine = /* @__PURE__ */ new Map();
    for (const row of lines2 ?? []) {
      const raw = String(row?.text ?? "");
      const { text: text3, toRaw } = stripAnsiWithMap(raw);
      if (text3 === "") continue;
      const local = findHits(text3, compiled);
      if (local.length === 0) continue;
      const toRawAt = rawTailMap(raw, text3, toRaw);
      const at = (point) => toRawAt[point] ?? raw.length;
      const spans = [];
      for (const item of local) {
        const start = at(item.start);
        const span = { start, end: endOfRawHit(raw, at(item.end) - MIN_POSITIVE2), byte: item.byte };
        spans.push(span);
        hits.push({ line: row.line, offset: span.start, end: span.end, byte: item.byte });
      }
      byLine.set(row.line, spans);
      rawByLine.set(row.line, raw);
    }
    const index = anchor === null ? 0 : nearestTo(hits, anchor);
    return { hits, byLine, rawByLine, total: hits.length, index, hit: index === 0 ? null : hits[index - 1] };
  }
  function nearestTo(hits, coord) {
    let after = 0;
    let before = 0;
    for (let at = 0; at < hits.length; at += 1) {
      const hit = hits[at];
      if (hit.line === coord.line && hit.offset === coord.offset) return at + 1;
      if (beforeCoord(coord, hit)) {
        if (after === 0) after = at + 1;
      } else {
        before = at + 1;
      }
    }
    return after !== 0 ? after : before;
  }
  function createSearchState(initial = {}) {
    let pattern = typeof initial.pattern === "string" ? initial.pattern : "";
    let options = { ...DEFAULT_OPTIONS, ...optionsOf(initial.options ?? {}) };
    let seq = 0;
    let view = { lines: [], clearedView: false };
    let suspended = false;
    let anchor = null;
    const settle = () => {
      const computed = computeHits({ lines: view.lines, pattern, options, clearedView: suspended || view.clearedView, anchor });
      anchor = computed.hit === null ? null : { line: computed.hit.line, offset: computed.hit.offset };
      state.hits = computed.hits;
      state.byLine = computed.byLine;
      state.rawByLine = computed.rawByLine;
      state.hit = { index: computed.index, total: computed.total, hit: computed.hit === null ? null : { ...computed.hit, index: computed.index, total: computed.total } };
      state.version += 1;
      return state.hit;
    };
    const state = {
      // 第 6 项
      get pattern() {
        return pattern;
      },
      get options() {
        return options;
      },
      get seq() {
        return seq;
      },
      // 第 7 项
      hit: NO_HIT,
      // 搜索条开着没有
      open: false,
      // 命中清单与按行的区间(原文坐标),以及每行原文:渲染按原文校正区间末尾
      hits: [],
      byLine: /* @__PURE__ */ new Map(),
      rawByLine: /* @__PURE__ */ new Map(),
      // 任何一次重算或状态改动都会加一:调用方据此重渲
      version: 0,
      setPattern(next) {
        pattern = String(next ?? "");
        seq += 1;
        return settle();
      },
      setOption(key, value) {
        if (Object.hasOwn(DEFAULT_OPTIONS, key) === false) return state.hit;
        options = { ...options, [key]: value === true };
        seq += 1;
        return settle();
      },
      openBar() {
        state.open = true;
        if (suspended) {
          suspended = false;
          settle();
        } else state.version += 1;
      },
      // 关条只清第 7 项:关键词与选项留着,再唤起时搜索条上还是同一份
      closeBar() {
        state.open = false;
        suspended = true;
        return state.resetHits();
      },
      resetHits() {
        anchor = null;
        return settle();
      },
      // 换记录 / 收起再展开 / 记录被清理或删除:两项都回初值
      reset() {
        pattern = "";
        options = { ...DEFAULT_OPTIONS };
        anchor = null;
        seq += 1;
        return settle();
      },
      // 代次切换 / 重新加载工作区:第 6 项保留,第 7 项清零
      keepForReload() {
        anchor = null;
        return settle();
      },
      /**
       * 重算。内容或输入变了就调一次。参数:
       *   lines        已加载区间:每行 { line, text, byteStart, ended };text 已去行尾 \r、未剥 ANSI
       *   clearedView  「已清空」形态为真:已清空期间写进区间的内容不参与匹配
       *
       * 第 7 项按内容坐标取值:原命中仍在就保持不动,不在了先取之后最近的一处,再没有才取之前最近的一处。
       * 重算本身不滚动视口。
       */
      recount({ lines: lines2 = [], clearedView = false } = {}) {
        if (lines2 === view.lines && clearedView === true === view.clearedView) return state.hit;
        view = { lines: lines2, clearedView: clearedView === true };
        return suspended ? state.hit : settle();
      },
      // 深搜列是剥离 ANSI 后的码点序号；浅搜高亮是原文 UTF-16 下标。
      locate({ lines: lines2, item, query }) {
        const text3 = lines2.find((row) => row.line === item.line)?.text;
        if (!text3) return false;
        const offset = stripAnsiWithMap(text3).toRawAt[item.column - 1];
        const next = computeHits({ lines: lines2, pattern: query.pattern, options: query.options, anchor: { line: item.line, offset } });
        if (!next.hit || next.hit.line !== item.line || next.hit.offset !== offset) return false;
        suspended = false;
        view = { lines: lines2, clearedView: false };
        pattern = query.pattern;
        options = optionsOf(query.options);
        anchor = { line: item.line, offset };
        seq += 1;
        settle();
        return true;
      },
      // 把第 7 项设到某一处(1 起);0 表示「有命中但没有当前命中」
      setIndex(next) {
        const total = state.hits.length;
        if (total === 0) return state.resetHits();
        const index = stepLimit(Math.trunc(Number(next) || 0), 0, total);
        const hit = index === 0 ? null : state.hits[index - 1];
        anchor = hit === null ? null : { line: hit.line, offset: hit.offset };
        state.hit = index === 0 ? { index: 0, total, hit: null } : { index, total, hit: { ...hit, index, total } };
        state.version += 1;
        return state.hit;
      },
      // 上一处 / 下一处。当前没有命中时:下一处从第一处起,上一处从最后一处起
      step(direction) {
        const { hits } = state;
        if (hits.length === 0) return state.hit;
        const forward = direction !== "prev";
        const at = anchor === null ? null : nearestTo(hits, anchor) - 1;
        const next = at === null ? forward ? 0 : hits.length - 1 : stepLimit(at + (forward ? 1 : -1), 0, hits.length - 1);
        return state.setIndex(next + 1);
      },
      // 第 6 项的快照:收起再展开时由调用方交回 createSearchState(initial)
      input() {
        return { pattern, options: { ...options } };
      }
    };
    settle();
    return state;
  }
  var hitsOfLine = (state, line) => {
    const hit = state?.hit?.hit ?? null;
    return (state?.byLine?.get(line) ?? []).map((span) => ({
      start: span.start,
      end: span.end,
      current: hit !== null && hit.line === line && span.start === hit.offset && span.end === hit.end
    }));
  };
  function createDeepSearchClient(fetchJson) {
    const post = (path, body) => fetchJson(path, { method: "POST", body: JSON.stringify(body) });
    return {
      start: ({ runId, pattern, options }) => post(SEARCH_ROUTES.start(runId), {
        pattern: String(pattern ?? ""),
        caseSensitive: options?.caseSensitive === true,
        wholeWord: options?.wholeWord === true,
        regex: options?.regex === true
      }),
      page: ({ snapshotId, page }) => post(SEARCH_ROUTES.page(), { snapshotId, page }),
      context: ({ snapshotId, matchIndex }) => post(SEARCH_ROUTES.context(), { snapshotId, matchIndex }),
      // 释放不是「使用」;快照不存在也当成功,所以失败不影响关闭
      release: ({ snapshotId }) => Promise.resolve().then(() => post(SEARCH_ROUTES.release(), { snapshotId })).catch(() => ({ ok: true }))
    };
  }
  function createSearchBar({ h, hooks }) {
    const { useState, useRef, useEffect } = hooks;
    function SearchBar({ state, onChange, onDeep, onClose, deepDisabled = false, style = "bar" }) {
      const inputRef = useRef(null);
      const [composing, setComposing] = useState(null);
      const composingRef = useRef(null);
      composingRef.current = composing;
      const shown = composing === null ? state.pattern : composing;
      useEffect(() => {
        inputRef.current?.focus?.();
      }, []);
      const commit = (next) => {
        if (next === state.pattern) return;
        onChange?.({ pattern: next });
      };
      const isImeEvent = (event) => event?.nativeEvent?.isComposing === true || event?.keyCode === 229;
      const onKeyDown = (event) => {
        if (composingRef.current !== null || isImeEvent(event)) return;
        if (event?.key !== "Escape") return;
        event.preventDefault?.();
        event.stopPropagation?.();
        onClose?.();
      };
      const inputTitle = "输入即匹配，Esc 关闭搜索";
      const toggleOf = (key, label, title) => h("button", {
        key,
        type: "button",
        className: state.options[key] === true ? "rd-button rd-find__toggle rd-find__toggle--on" : "rd-button rd-find__toggle",
        "aria-pressed": state.options[key] === true,
        title,
        "data-find": key,
        onClick: () => onChange?.({ [key]: state.options[key] !== true })
      }, label);
      const stepOf = (direction, label, title) => h("button", {
        key: direction,
        type: "button",
        className: `rd-button rd-find__${direction}`,
        title,
        "aria-label": title,
        "data-find": direction,
        disabled: state.hit.total === 0,
        onClick: () => onChange?.({ step: direction })
      }, label);
      return h("div", { className: `rd-find rd-find--${style}`, role: "search" }, [
        h("input", {
          key: "input",
          ref: inputRef,
          className: "rd-find__input",
          type: "text",
          value: shown,
          title: inputTitle,
          "aria-label": "搜索日志",
          placeholder: state.options?.regex ? "正则表达式" : "搜索日志",
          autoComplete: "off",
          spellCheck: false,
          "data-find": "input",
          onChange: (event) => {
            const next = event.currentTarget.value;
            if (composingRef.current !== null) {
              setComposing(next);
              return;
            }
            commit(next);
          },
          onCompositionStart: () => {
            composingRef.current = state.pattern;
            setComposing(state.pattern);
          },
          onCompositionEnd: (event) => {
            const next = event.currentTarget.value;
            setComposing(null);
            commit(next);
          },
          onBlur: () => {
            if (composingRef.current === null) return;
            const next = composingRef.current;
            setComposing(null);
            commit(next);
          },
          onKeyDown
        }),
        toggleOf("caseSensitive", "Aa", "区分大小写"),
        toggleOf("wholeWord", "Ab", "整词"),
        toggleOf("regex", ".*", "正则"),
        h("span", { key: "count", className: "rd-muted rd-find__count", "data-find": "count" }, shown.trim() ? hitCounterText(state.hit) : ""),
        stepOf("prev", "↑", "上一处"),
        stepOf("next", "↓", "下一处"),
        // 深搜入口在搜索条上:没有内容可搜的三种形态下搜索条不出现,所以进不去。
        // 打开那一刻的 pattern 与选项随之冻结,之后改搜索条不影响已经打开的那一次
        h("button", {
          key: "deep",
          type: "button",
          className: "rd-button rd-find__deep",
          "data-find": "deep",
          disabled: deepDisabled === true,
          onClick: () => {
            const snapshot = { pattern: shown, options: { ...state.options } };
            onDeep?.({ pattern: shown, deep: snapshot });
          }
        }, "深度搜索"),
        h("button", {
          key: "close",
          type: "button",
          className: "rd-button rd-find__close",
          title: "关闭搜索（Esc）",
          "aria-label": "关闭搜索",
          "data-find": "close",
          onClick: () => onClose?.()
        }, "×")
      ]);
    }
    return SearchBar;
  }
  var DEEP_VIEW = Object.freeze({
    searching: "searching",
    failed: "failed",
    stale: "stale",
    results: "results"
  });
  function deepFailureOf(result) {
    const code = result?.code;
    const reason = result?.reason;
    const tail = typeof reason === "string" && reason !== "" ? reason : null;
    if (code === "store/corrupted") {
      const path = typeof result.path === "string" ? result.path : null;
      return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.corrupted, rescan: true, tail: [tail, path].filter(Boolean).join(" · ") || null };
    }
    if (code === "log/deleted" || code === "run/not-found") return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.deleted, rescan: true, tail };
    if (code === "log/search-rejected") {
      if (reason === "not-cleared") return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.notCleared, rescan: true, tail: null };
      if (BAD_PATTERN_REASONS.has(reason) === true) return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.badPattern, rescan: true, tail: null };
      if (SNAPSHOT_LIMIT_REASONS.has(reason) === true) return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.snapshotLimit, rescan: true, tail: null };
      return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.rejected, rescan: true, tail };
    }
    if (code === "log/invalid-cursor") return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.changed, rescan: true, tail: null };
    return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.rejected, rescan: true, tail: tail ?? code ?? null };
  }
  var optionsTextOf = (options) => {
    const on = [];
    if (options?.caseSensitive === true) on.push("区分大小写");
    if (options?.wholeWord === true) on.push("整词");
    if (options?.regex === true) on.push("正则");
    return `选项：${on.length === 0 ? "无" : on.join("、")}`;
  };
  function createDeepSearchModal({ h, hooks }) {
    const { useState, useEffect, useRef } = hooks;
    function DeepSearchModal({ runId, pattern = "", options = DEFAULT_OPTIONS, fetchJson, onClose, onLocate }) {
      const clientRef = useRef(null);
      if (clientRef.current === null) clientRef.current = createDeepSearchClient(fetchJson);
      const snapshotRef = useRef(null);
      const aliveRef = useRef(true);
      const ticketRef = useRef(0);
      const frozenRef = useRef({ pattern, options });
      const [query, setQuery] = useState(pattern);
      const [flags, setFlags] = useState(optionsOf(options));
      const [view, setView] = useState({ view: DEEP_VIEW.searching });
      const [page, setPage] = useState(1);
      const rootRef = useRef(null);
      const closeButtonRef = useRef(null);
      const release = () => {
        const id = snapshotRef.current;
        snapshotRef.current = null;
        if (typeof id === "string") void clientRef.current.release({ snapshotId: id });
      };
      const releaseRef = useRef(release);
      releaseRef.current = release;
      const start = ({ runId: target, pattern: keyword, options: chosen }) => {
        ticketRef.current += 1;
        const ticket = ticketRef.current;
        release();
        frozenRef.current = { pattern: keyword, options: chosen };
        setPage(1);
        if (target != null && !keyword.trim()) {
          setView({ view: "idle" });
          return;
        }
        if (target === null) {
          setView(staleOf(DEEP_MESSAGE.changed, false));
          return;
        }
        setView({ view: DEEP_VIEW.searching });
        void clientRef.current.start({ runId: target, pattern: keyword, options: chosen }).then((result) => {
          if (!aliveRef.current || ticketRef.current !== ticket) {
            if (result?.snapshotId) void clientRef.current.release({ snapshotId: result.snapshotId });
            return;
          }
          if (result?.ok !== true) {
            setView(deepFailureOf(result));
            return;
          }
          snapshotRef.current = typeof result.snapshotId === "string" ? result.snapshotId : null;
          setView({ view: DEEP_VIEW.results, result, context: void 0 });
        }).catch((caught) => {
          if (aliveRef.current === false || ticketRef.current !== ticket) return;
          setView(deepFailureOf({ code: "internal", reason: String(caught?.message ?? caught) }));
        });
      };
      useEffect(() => {
        start({ runId, pattern: frozenRef.current.pattern, options: frozenRef.current.options });
      }, [runId]);
      useEffect(() => () => {
        aliveRef.current = false;
        releaseRef.current();
      }, []);
      useEffect(() => {
        closeButtonRef.current?.focus?.();
      }, []);
      const restoreFocus = () => {
        const doc = globalThis.document;
        const input = doc?.querySelector?.('[data-find="input"]');
        if (input !== null && input !== void 0 && typeof input.focus === "function") {
          input.focus();
          return;
        }
        const log = doc?.querySelector?.(".rd-log");
        if (log !== null && log !== void 0) {
          log.focus?.();
          return;
        }
        const panel = doc?.querySelector?.(".rd-panel");
        if (panel !== null && panel !== void 0) {
          panel.focus?.();
        }
      };
      const close = () => {
        releaseRef.current();
        onClose?.();
        restoreFocus();
      };
      const closeRef = useRef(close);
      closeRef.current = close;
      useEffect(() => {
        const doc = globalThis.document;
        if (doc?.addEventListener === void 0) return void 0;
        const focusablesOf = () => {
          const root = rootRef.current;
          if (root === null || root === void 0) return [];
          return [...root.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')].filter((node) => node.getAttribute?.("aria-hidden") !== "true");
        };
        const onKey = (event) => {
          if (event?.key === "Escape") {
            if (event.defaultPrevented === true) return;
            event.preventDefault?.();
            event.stopPropagation?.();
            closeRef.current();
            return;
          }
          if (event?.key !== "Tab") return;
          const list2 = focusablesOf();
          if (list2.length === 0) {
            event.preventDefault?.();
            rootRef.current?.focus?.();
            return;
          }
          const first = list2[0];
          const last = list2[list2.length - 1];
          const active = doc.activeElement;
          if (event.shiftKey === true && (active === first || !rootRef.current?.contains?.(active))) {
            event.preventDefault?.();
            last.focus?.();
            return;
          }
          if (event.shiftKey !== true && (active === last || !rootRef.current?.contains?.(active))) {
            event.preventDefault?.();
            first.focus?.();
          }
        };
        doc.addEventListener("keydown", onKey, true);
        return () => doc.removeEventListener("keydown", onKey, true);
      }, []);
      const goPage = (nextPage) => {
        const id = snapshotRef.current;
        if (typeof id !== "string") return;
        const ticket = ++ticketRef.current;
        void clientRef.current.page({ snapshotId: id, page: nextPage }).then((result) => {
          if (aliveRef.current === false || ticketRef.current !== ticket) return;
          if (result?.ok !== true) {
            setView(result?.code === "log/invalid-cursor" ? staleOf(DEEP_MESSAGE.cleared, true) : deepFailureOf(result));
            return;
          }
          setPage(nextPage);
          setView((previous) => ({ ...previous, view: DEEP_VIEW.results, result: { ...previous.result, page: result.page }, context: void 0 }));
        }).catch((error) => {
          if (aliveRef.current && ticketRef.current === ticket) setView(deepFailureOf({ code: "internal", reason: error.message }));
        });
      };
      useEffect(() => {
        if (!view.context) return;
        const root = rootRef.current;
        root?.querySelector('[data-deep="context-hit"]')?.scrollIntoView?.({ block: "center" });
        root?.querySelector(`[data-index="${view.context.matchIndex}"]`)?.scrollIntoView?.({ block: "nearest" });
      }, [view.context]);
      const rescan = () => start({ runId, pattern: query, options: flags });
      const dirty = query !== frozenRef.current.pattern || Object.keys(flags).some((key) => flags[key] !== !!frozenRef.current.options[key]);
      const controls = h(
        "div",
        { key: "controls", className: "rd-deep__controls" },
        h("input", {
          type: "search",
          value: query,
          placeholder: "搜索当前运行保留的日志",
          "aria-label": "高级搜索关键词",
          "data-deep": "query",
          onKeyDown: (event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
            event.preventDefault();
            if (runId && query.trim()) rescan();
          },
          onChange: (e) => setQuery(e.target.value)
        }),
        h("button", { type: "button", className: "rd-button", disabled: !runId || !query.trim(), "data-deep": "rescan", onClick: rescan }, dirty || view.view === "idle" ? "搜索" : "重新搜索"),
        h("div", { className: "rd-deep__flags" }, ...[["caseSensitive", "区分大小写"], ["wholeWord", "全词"], ["regex", "正则"]].map(([key, label]) => h("button", { key, type: "button", className: "rd-button", "data-deep": key, "aria-pressed": flags[key], onClick: () => setFlags((old) => ({ ...old, [key]: !old[key] })) }, label))),
        dirty && view.result ? h("small", { role: "status" }, `条件已修改，当前结果仍为「${frozenRef.current.pattern}」`) : null
      );
      return h("div", { ref: rootRef, className: "rd-deep-root", tabIndex: -1, onKeyDown: void 0 }, renderDeep(h, {
        controls,
        locate: onLocate && ((item) => {
          const context = view.context;
          const cuts = new Map(context.truncated?.map((cut) => [cut.lineIndex, cut]));
          const lines2 = context.lines.map((text3, index) => ({ line: item.line - context.matchLine + index, text: text3, truncated: cuts.get(index) }));
          if (!onLocate({ item, lines: lines2, query: frozenRef.current, runSeq: context.runSeq })) {
            setView(staleOf("命中位置已失效或被截短，请重新搜索或查看原始日志", true));
            return;
          }
          close();
        }),
        back: () => {
          ticketRef.current++;
          setView((previous) => ({ ...previous, context: void 0, contextFor: void 0 }));
        },
        view,
        page,
        frozen: frozenRef.current,
        runId,
        rescan,
        close,
        goPage,
        closeButtonRef,
        // 模态框打开期间点击遮罩/空白处不改变焦点归属(焦点留在模态框内)
        onMouseDown: (event) => event.preventDefault?.(),
        // 点结果:在模态框内打开命中行前后各至多 20 行的上下文,上下文取自快照
        onItem: (item) => {
          const id = snapshotRef.current;
          if (typeof id !== "string") return;
          const ticket = ++ticketRef.current;
          const targetPage = Math.ceil(item.index / SEARCH_PAGE_SIZE);
          void Promise.all([
            clientRef.current.context({ snapshotId: id, matchIndex: item.index }),
            targetPage === page ? null : clientRef.current.page({ snapshotId: id, page: targetPage })
          ]).then(([result, list2]) => {
            if (aliveRef.current === false || ticketRef.current !== ticket) return;
            if (list2 && !list2.ok) return setView(deepFailureOf(list2));
            if (result?.ok !== true) {
              setView(deepFailureOf(result));
              return;
            }
            setPage(targetPage);
            setView((previous) => ({ ...previous, result: list2 ? { ...previous.result, page: list2.page } : previous.result, context: result, contextFor: item.index }));
          }).catch((error) => {
            if (aliveRef.current && ticketRef.current === ticket) setView(deepFailureOf({ code: "internal", reason: error.message }));
          });
        }
      }));
    }
    return DeepSearchModal;
  }
  var staleOf = (text3, rescan, tail = null) => ({ view: DEEP_VIEW.stale, text: text3, rescan, tail });
  var headOf = (h, view, frozen, close, extra = [], closeRef = null) => {
    const children = [h("div", { key: "title", className: "rd-deep__title" }, "深度搜索")];
    children.push(...extra);
    if (view.view === DEEP_VIEW.results) {
      children.push(h("span", { key: "options", className: "rd-muted", "data-deep": "options" }, optionsTextOf(frozen.options)));
    }
    children.push(h("button", { key: "close", ref: closeRef, type: "button", className: "rd-button rd-deep__close", title: "关闭深度搜索", "aria-label": "关闭深度搜索", "data-deep": "close", onClick: close }, "×"));
    return h("div", { key: "head", className: "rd-deep__head" }, children);
  };
  var itemOf = (h, item, onItem) => h("button", {
    key: `item-${item.index}`,
    type: "button",
    className: "rd-deep__item",
    "data-deep": "item",
    "data-index": String(item.index),
    onClick: () => onItem?.(item)
  }, [
    h("span", { key: "position", className: "rd-muted" }, `行 ${item.line} · 列 ${item.column}`),
    h("span", { key: "summary", className: "rd-deep__summary" }, item.summary),
    item.inTruncatedTail === true ? h("span", { key: "tail", className: "rd-warn", "data-deep": "tail" }, "需打开原始文件") : null
  ]);
  function contextOf(h, context) {
    const rows = context.lines ?? [];
    const truncated = new Map((context.truncated ?? []).map((entry) => [entry.lineIndex, entry]));
    return [
      h("div", { key: "ctx-title", className: "rd-deep__detail", "data-deep": "context-title" }, `第 ${context.matchIndex} 处命中的上下文`),
      h("div", { key: "ctx", className: "rd-deep__context" }, rows.map((text3, index) => {
        const cut = truncated.get(index);
        return h("div", {
          key: `ctx-${index}`,
          className: index === context.matchLine ? "rd-log-line rd-deep__context-line rd-deep__context-line--hit" : "rd-log-line rd-deep__context-line",
          "data-deep": index === context.matchLine ? "context-hit" : "context-line"
        }, [
          h("span", { key: "text", className: "rd-log-text" }, text3),
          cut === void 0 ? null : h("span", { key: "cut", className: "rd-warn", "data-deep": "truncated" }, `已截短：字节偏移 ${cut.byteOffset}，保留 ${cut.shownBytes} / ${cut.totalBytes} 字节`)
        ]);
      }))
    ];
  }
  function renderDeep(h, { view, page, frozen, controls, locate, back, close, goPage, onItem, closeButtonRef = null }) {
    const shell = ([head, ...body]) => h("div", { className: "rd-deep", role: "dialog", "aria-modal": "true", "aria-label": "深度搜索", "data-deep": "modal" }, head, controls, ...body);
    if (view.view === "idle") return shell([headOf(h, view, frozen, close, [], closeButtonRef), h("div", { className: "rd-empty" }, "输入关键词后按回车或点击搜索")]);
    if (view.view === DEEP_VIEW.searching) {
      return shell([headOf(h, view, frozen, close, [], closeButtonRef), h("div", { key: "wait", className: "rd-muted", "data-deep": "searching" }, DEEP_MESSAGE.searching)]);
    }
    if (view.view === DEEP_VIEW.failed) {
      return shell([
        headOf(h, view, frozen, close, [], closeButtonRef),
        h("div", { key: "fail", className: "rd-log-error", "data-deep": "error" }, view.text),
        view.tail === null ? null : h("div", { key: "tail", className: "rd-muted rd-deep__detail", "data-deep": "reason" }, view.tail)
      ]);
    }
    if (view.view === DEEP_VIEW.stale) {
      return shell([
        headOf(h, view, frozen, close, [], closeButtonRef),
        h("div", { key: "stale", className: "rd-log-error", "data-deep": "stale" }, view.text),
        view.tail === null ? null : h("div", { key: "tail", className: "rd-muted rd-deep__detail", "data-deep": "reason" }, view.tail)
      ]);
    }
    const result = view.result;
    const truncated = result.totalMatches === null;
    const count = truncated ? `超过 ${result.truncatedAt ?? SEARCH_TRUNCATED_AT} 条` : `${result.totalMatches} 条`;
    const items = result.page?.items ?? [];
    const lastPage = Math.max(1, Math.ceil((result.totalMatches ?? result.truncatedAt ?? SEARCH_TRUNCATED_AT) / SEARCH_PAGE_SIZE));
    const window2 = typeof result.windowStart === "number" ? `保留窗口从第 ${result.windowStart} 行起` : null;
    const list2 = items.length === 0 ? [
      h("div", { key: "empty", className: "rd-empty", "data-deep": "empty" }, DEEP_MESSAGE.empty),
      window2 === null ? null : h("div", { key: "window", className: "rd-muted rd-deep__detail", "data-deep": "window" }, window2)
    ] : [h("div", { key: `list-${page}`, className: "rd-deep__list" }, items.map((item) => itemOf(h, item, onItem)))];
    const index = view.context?.matchIndex;
    const active = items.find((item) => item.index === index);
    const limit = result.totalMatches ?? result.truncatedAt ?? SEARCH_TRUNCATED_AT;
    const context = view.context === void 0 ? [] : [
      h(
        "div",
        { key: "steps", className: "rd-deep__pager" },
        h("button", { type: "button", className: "rd-button", "data-deep": "prev-hit", disabled: index <= 1, onClick: () => onItem({ index: index - 1 }) }, "上一处"),
        h("button", { type: "button", className: "rd-button", "data-deep": "next-hit", disabled: index >= limit, onClick: () => onItem({ index: index + 1 }) }, "下一处"),
        locate && active ? h("button", {
          type: "button",
          className: "rd-button",
          "data-deep": "locate",
          disabled: active.inTruncatedTail,
          title: active.inTruncatedTail ? "命中位于截短部分，请查看原始日志" : "在日志区定位这处命中",
          onClick: () => locate(active)
        }, "定位原文") : null,
        h("button", { type: "button", className: "rd-button", "data-deep": "back", onClick: back }, "返回列表")
      ),
      ...contextOf(h, view.context)
    ];
    return shell([
      headOf(h, view, frozen, close, [
        h("span", { key: "count", className: "rd-muted", "data-deep": "count" }, `命中 ${count}`),
        items.length && window2 ? h("span", { key: "window", className: "rd-muted", "data-deep": "window" }, window2) : null
      ], closeButtonRef),
      ...list2,
      ...context,
      h("div", { key: "pager", className: "rd-deep__pager" }, [
        h("span", { key: "index", className: "rd-muted", "data-deep": "page" }, `第 ${page} / ${lastPage} 页`),
        h("button", { key: "prev", type: "button", className: "rd-button", "data-deep": "prev", disabled: page <= 1, onClick: () => goPage(page - 1) }, "上一页"),
        h("button", { key: "next", type: "button", className: "rd-button", "data-deep": "next", disabled: result.page?.hasNext !== true, onClick: () => goPage(page + 1) }, "下一页"),
        truncated ? h("span", { key: "truncated", className: "rd-warn", "data-deep": "truncated" }, DEEP_MESSAGE.truncated) : null
      ])
    ]);
  }

  // src/client-sdk-profiles.js
  var SCHEMA_VERSION2 = 1;
  var FIELD_TYPES2 = Object.freeze([
    { value: "text", label: "文本" },
    { value: "path", label: "路径" },
    { value: "args", label: "参数数组" },
    { value: "enum", label: "枚举" },
    { value: "switch", label: "开关" }
  ]);
  var STAGES2 = Object.freeze([
    { value: "run", label: "运行" },
    { value: "build", label: "构建" },
    { value: "version", label: "版本检测" }
  ]);
  var OPTIONAL_TYPES = Object.freeze(["text", "path", "args", "enum"]);
  var DEFAULT_FIELD = Object.freeze({ id: "", name: "", type: "text", requiredFor: [], optional: false });
  var COMMAND_STAGES = Object.freeze(["version", "run", "build"]);
  var COMMAND_LABELS = Object.freeze({ version: "版本检测", run: "运行", build: "编译" });
  var OPTIONAL_COMMANDS = Object.freeze(["version", "build"]);
  var SUCCESS_TEXT = "已保存";
  var isObject2 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  var clone = (value) => value === void 0 ? void 0 : JSON.parse(JSON.stringify(value));
  var same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  var textOf3 = (value) => typeof value === "string" ? value : "";
  var fieldKey = () => `__field_${Math.random().toString(36).slice(2)}`;
  function argsTextOf(args) {
    if (Array.isArray(args) === false) return "";
    return formatArguments(args.map((item) => {
      if (typeof item === "string") return item;
      if (isObject2(item) && typeof item.field === "string") return `{${item.field}}`;
      if (isObject2(item) && typeof item.spread === "string") return `{...${item.spread}}`;
      return "";
    }));
  }
  function parseArgsText(text3) {
    return parseArguments(String(text3 ?? "")).map((item) => {
      const spread = /^\{\.\.\.([A-Za-z0-9_-]+)\}$/.exec(item);
      if (spread !== null) return { spread: spread[1] };
      const field = /^\{([A-Za-z0-9_.-]+)\}$/.exec(item);
      if (field !== null) return { field: field[1] };
      return item;
    });
  }
  var fragmentArgsOf = (text3) => parseArgsText(text3).filter((item) => typeof item === "string");
  var optionTextOf = (option) => {
    const label = textOf3(option?.name) || textOf3(option?.value);
    const args = Array.isArray(option?.args) ? option.args : [];
    return args.length === 0 ? `${textOf3(option?.value)}|${label}` : `${textOf3(option?.value)}|${label}|${formatArguments(args)}`;
  };
  var optionFromText = (text3, previous) => {
    const parts = String(text3 ?? "").split("|");
    const value = (parts.shift() ?? "").trim();
    const name = (parts.shift() ?? "").trim();
    const argsText = parts.join("|");
    const next = { ...clone(previous ?? {}) ?? {}, value };
    if (name === "") delete next.name;
    else next.name = name;
    if (argsText.trim() === "") delete next.args;
    else next.args = fragmentArgsOf(argsText);
    return next;
  };
  var parseOptions = (field) => {
    if (typeof field?.optionsText === "string") {
      return field.optionsText.split("\n").map((line) => line.trim()).filter((line) => line !== "").map((line, index) => optionFromText(line, field.options?.[index]));
    }
    return Array.isArray(field?.options) ? field.options.map((option) => ({ ...option })) : [];
  };
  var commandOfDraft = (draft) => {
    if (!isObject2(draft)) return { executable: "", args: "" };
    const executable = typeof draft.executable === "string" ? draft.executable : isObject2(draft.executable) && typeof draft.executable.field === "string" ? `{${draft.executable.field}}` : "";
    return { executable, args: argsTextOf(draft.args) };
  };
  var executableOfText = (text3) => {
    const raw = String(text3 ?? "").trim();
    const field = /^\{([A-Za-z0-9_.-]+)\}$/.exec(raw);
    return field === null ? raw : { field: field[1] };
  };
  var fieldDraftOf = (field) => {
    const source = isObject2(field) ? field : {};
    const type = FIELD_TYPES2.some((item) => item.value === source.type) ? source.type : "text";
    const draft = {
      id: textOf3(source.id),
      name: textOf3(source.name),
      type,
      requiredFor: Array.isArray(source.requiredFor) ? [...source.requiredFor] : [],
      optional: source.optional === true,
      key: fieldKey(),
      source: clone(source) ?? {}
    };
    if (type === "enum") {
      draft.options = Array.isArray(source.options) ? source.options.map((option) => ({ ...clone(option) })) : [];
      draft.optionsText = draft.options.map(optionTextOf).join("\n");
    }
    if (type === "switch") draft.args = typeof source.args === "string" ? source.args : argsTextOf(source.args);
    if (source.placeholder !== void 0) draft.placeholder = source.placeholder;
    return draft;
  };
  function draftFromProfile(profile) {
    const source = isObject2(profile) ? profile : {};
    return {
      base: clone(source) ?? {},
      name: textOf3(source.name),
      id: textOf3(source.id),
      version: commandOfDraft(source.version),
      run: commandOfDraft(source.run),
      build: commandOfDraft(source.build),
      fields: Array.isArray(source.fields) ? source.fields.map(fieldDraftOf) : [],
      source: clone(source) ?? {}
    };
  }
  var emptyDraft = () => draftFromProfile({ schemaVersion: SCHEMA_VERSION2, name: "", run: { executable: "", args: [] }, fields: [] });
  var fieldOfDraft = (field) => {
    const source = clone(field?.source) ?? {};
    const next = {
      ...source,
      id: field?.id ?? "",
      name: field?.name ?? "",
      type: field?.type ?? "text",
      requiredFor: Array.isArray(field?.requiredFor) ? [...field.requiredFor] : []
    };
    if (next.requiredFor.length === 0 && source.requiredFor === void 0) delete next.requiredFor;
    if (field?.optional === true) next.optional = true;
    else delete next.optional;
    if (next.type === "enum") next.options = parseOptions(field);
    if (next.type === "switch" && typeof field?.args === "string") next.args = fragmentArgsOf(field.args);
    if (field?.placeholder !== void 0) next.placeholder = field.placeholder;
    return next;
  };
  function profileOfDraft(draft) {
    const base = clone(draft?.base) ?? {};
    const source = clone(draft?.source) ?? {};
    const next = { ...source, ...base, schemaVersion: base.schemaVersion ?? SCHEMA_VERSION2 };
    delete next.builtin;
    next.name = String(draft?.name ?? "").trim();
    next.id = String(draft?.id ?? "").trim();
    for (const stage of COMMAND_STAGES) {
      const command = draft?.[stage] ?? { executable: "", args: "" };
      const empty = textOf3(command.executable).trim() === "" && textOf3(command.args).trim() === "";
      if (OPTIONAL_COMMANDS.includes(stage) && empty) {
        delete next[stage];
        continue;
      }
      next[stage] = {
        ...isObject2(base[stage]) ? clone(base[stage]) : {},
        executable: executableOfText(command.executable),
        args: parseArgsText(command.args ?? "")
      };
    }
    next.fields = (draft?.fields ?? []).map(fieldOfDraft);
    return next;
  }
  function failureText(reply) {
    const reason = textOf3(reply?.reason);
    if (reason === "store/corrupted" || reason === "settings-corrupted" || textOf3(reply?.code) === "store/corrupted") {
      return "全局设置文件损坏,请修复设置文件后重试";
    }
    return reason === "" ? "保存失败,请重试" : reason;
  }
  function createSdkProfiles({ h, hooks, request, toolIcon }) {
    const { useState, useEffect, useCallback, useRef } = hooks;
    return function SdkProfilesSection({ onProfiles, initialProfiles = null } = {}) {
      const [profiles, setProfiles] = useState(() => Array.isArray(initialProfiles) ? initialProfiles : []);
      const [loaded, setLoaded] = useState(() => Array.isArray(initialProfiles));
      useEffect(() => {
        if (loaded) onProfiles?.(profiles);
      }, [profiles, loaded, onProfiles]);
      const [loadError, setLoadError] = useState(null);
      const [busy, setBusy] = useState(false);
      const [selectedId, setSelectedId] = useState(null);
      const [draft, setDraft] = useState(null);
      const [editorOpen, setEditorOpen] = useState(false);
      const [focusTick, setFocusTick] = useState(0);
      const editorRef = useRef(null);
      const openerRef = useRef(null);
      const [error, setError] = useState(null);
      const [status, setStatus] = useState(null);
      const [pendingDelete, setPendingDelete] = useState(null);
      const [fieldErrorKey, setFieldErrorKey] = useState(null);
      const [enumEditKey, setEnumEditKey] = useState(null);
      const load = useCallback(async (catalogOnly = false) => {
        try {
          const reply = await request("/sdk-profiles");
          if (reply?.ok !== true) {
            setLoadError(failureText(reply));
            return;
          }
          if (Array.isArray(reply.sdkProfiles) === false) {
            setLoadError("读取 SDK 类型失败");
            return;
          }
          setProfiles(reply.sdkProfiles);
          setLoadError(null);
          if (catalogOnly) return;
          setDraft((previous) => {
            if (previous === null || previous.id.trim() === "") return previous;
            const found = reply.sdkProfiles.find((item) => item.id === previous.id.trim());
            if (found === void 0) return previous;
            const saved = draftFromProfile(found);
            return same(profileOfDraft(previous), profileOfDraft(saved)) ? saved : previous;
          });
          setSelectedId((previous) => previous !== null && reply.sdkProfiles.some((item) => item.id === previous) ? previous : null);
          setLoaded(true);
        } catch (caught) {
          setLoadError(String(caught?.message ?? caught));
        }
      }, [request]);
      useEffect(() => {
        if (!loaded) void load();
      }, [load, loaded]);
      const editDraft2 = (patch) => {
        setDraft((previous) => previous === null ? previous : { ...previous, ...patch });
        setError(null);
        setStatus(null);
        setFieldErrorKey(null);
      };
      const resetTransient = () => {
        setError(null);
        setStatus(null);
        setFieldErrorKey(null);
      };
      const select = (profile, opener = globalThis.document?.activeElement ?? null) => {
        openerRef.current = opener;
        setSelectedId(profile.id);
        setDraft(draftFromProfile(profile));
        setFocusTick((previous) => previous + 1);
        setEditorOpen(true);
        resetTransient();
      };
      const addProfile = (opener = globalThis.document?.activeElement ?? null) => {
        openerRef.current = opener;
        setSelectedId(null);
        setDraft(emptyDraft());
        setFocusTick((previous) => previous + 1);
        setEditorOpen(true);
        resetTransient();
      };
      const copyProfile = () => {
        if (draft === null) return;
        const copy = draftFromProfile(profileOfDraft(draft));
        copy.id = `${nextCopyId(draft.id, profiles)}`;
        copy.name = `${draft.name || draft.id} 副本`;
        setSelectedId(null);
        setDraft(copy);
        setFocusTick((previous) => previous + 1);
        setEditorOpen(true);
        resetTransient();
      };
      const closeEditor = () => {
        setSelectedId(null);
        setDraft(null);
        setEditorOpen(false);
        resetTransient();
      };
      const save = async () => {
        if (draft === null || busy) return;
        const profile = profileOfDraft(draft);
        const base = selectedId === null ? null : draft.base;
        const validation = base === null && profiles.some((item) => item.id === profile.id) ? { ok: false, field: "id", reason: "类型标识已存在，请更换 ID 或编辑已有类型" } : validateSdkProfile(profile);
        if (validation.ok === false) {
          setError(validation.reason);
          setFieldErrorKey(validation.field);
          setStatus(null);
          return;
        }
        setBusy(true);
        try {
          const reply = await request("/sdk-profiles", { method: "POST", body: JSON.stringify({ profile, base }) });
          if (reply?.ok !== true) {
            setError(failureText(reply));
            setFieldErrorKey(reply?.field ?? null);
            setStatus(null);
            if (reply?.field === "id") await load(true);
            return;
          }
          const list2 = Array.isArray(reply.sdkProfiles) ? reply.sdkProfiles : profiles;
          if (Array.isArray(reply.sdkProfiles)) setProfiles(reply.sdkProfiles);
          const saved = list2.find((item) => item.id === profile.id);
          if (saved !== void 0) {
            setSelectedId(saved.id);
            setDraft(draftFromProfile(saved));
          }
          setError(null);
          setStatus(SUCCESS_TEXT);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
          setStatus(null);
        } finally {
          setBusy(false);
        }
      };
      const remove = async () => {
        if (pendingDelete === null || busy) return;
        setBusy(true);
        try {
          const reply = await request(`/sdk-profiles?profileId=${encodeURIComponent(pendingDelete.id)}`, { method: "DELETE" });
          if (reply?.ok !== true) {
            setError(failureText(reply));
            return;
          }
          const list2 = Array.isArray(reply.sdkProfiles) ? reply.sdkProfiles : profiles.filter((item) => item.id !== pendingDelete.id);
          if (Array.isArray(reply.sdkProfiles)) setProfiles(reply.sdkProfiles);
          setPendingDelete(null);
          if (selectedId === pendingDelete.id) {
            openerRef.current = null;
            setSelectedId(null);
            setDraft(null);
            setEditorOpen(false);
          }
          setError(null);
          setStatus(SUCCESS_TEXT);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setBusy(false);
        }
      };
      const textField = (value, onChange, label, key, dataSettings, placeholder = "", readOnly = false) => h("label", { key, className: "rd-field" }, [
        h("span", { key: "label", className: "rd-field-label" }, label),
        h("input", { key: "input", className: "rd-input", value, placeholder, readOnly, "data-settings": dataSettings, onChange: (event) => onChange(event.target.value) })
      ]);
      const selectField = (value, onChange, label, key, options, dataSettings) => h("label", { key, className: "rd-field" }, [
        h("span", { key: "label", className: "rd-field-label" }, label),
        h(
          "select",
          { key: "select", className: "rd-input", value, "data-settings": dataSettings, onChange: (event) => onChange(event.target.value) },
          options.map((option) => h("option", { key: option.value, value: option.value }, option.label))
        )
      ]);
      const switchField = (checked, onChange, label, key, dataSettings) => h("label", { key, className: "rd-field rd-switch" }, [
        h("input", { key: "control", type: "checkbox", checked: checked === true, "data-settings": dataSettings, onChange: (event) => onChange(event.target.checked === true) }),
        h("span", { key: "track", className: "rd-switch__track" }, h("span", { key: "thumb", className: "rd-switch__thumb" })),
        h("span", { key: "label", className: "rd-switch__label" }, label)
      ]);
      const commandRow = (stage) => h("div", { key: `cmd-${stage}`, className: "rd-field-row", "data-settings": `sdk-command-${stage}` }, [
        textField(draft[stage].executable, (value) => editDraft2({ [stage]: { ...draft[stage], executable: value } }), `${COMMAND_LABELS[stage]}命令`, `${stage}-executable`, `sdk-${stage}-executable`, "命令名或 {字段}"),
        textField(draft[stage].args, (value) => editDraft2({ [stage]: { ...draft[stage], args: value } }), "参数", `${stage}-args`, `sdk-${stage}-args`, "参数以空格分隔")
      ]);
      const updateField = (index, patch) => {
        const fields2 = draft.fields.map((field, at) => at === index ? { ...field, ...patch } : field);
        editDraft2({ fields: fields2 });
      };
      const builtin = profiles.some((item) => item.id === selectedId && item.builtin);
      const grip = useDraftSort({
        h,
        hooks,
        draft,
        items: draft?.fields ?? [],
        disabled: builtin || busy,
        onSort: (fields2) => editDraft2({ fields: fields2 })
      });
      const fieldRow = (field, index) => {
        const required = field.requiredFor ?? [];
        const detail = [];
        if (OPTIONAL_TYPES.includes(field.type)) {
          detail.push(h(
            "div",
            { key: "stages", className: "rd-field-row", "data-settings": `sdk-field-${index}-stages` },
            STAGES2.map((stage) => switchField(required.includes(stage.value), (checked) => updateField(index, {
              requiredFor: checked ? [...required, stage.value] : required.filter((item) => item !== stage.value)
            }), stage.label, `${field.key}-req-${stage.value}`, `sdk-field-${index}-required-${stage.value}`))
          ));
        }
        if (field.type === "enum" && enumEditKey !== field.key) {
          detail.push(h("button", { key: "edit", type: "button", className: "rd-button", "data-settings": `sdk-field-${index}-options-edit`, onClick: () => setEnumEditKey(field.key) }, `编辑选项（${parseOptions(field).length}）`));
        }
        if (field.type === "enum" && enumEditKey === field.key) {
          detail.push(h("label", { key: "options-edit", className: "rd-field", "data-settings": `sdk-field-${index}-options-editor` }, [
            h("span", { key: "label", className: "rd-field-label" }, "选项（每行「值|名称|参数」）"),
            h("textarea", { key: "input", className: "rd-input", rows: 4, value: field.optionsText ?? "", onChange: (event) => {
              const text3 = event.target.value;
              const previous = parseOptions(field);
              const options = text3.split("\n").map((line, at) => optionFromText(line, previous[at] ?? {}));
              updateField(index, { optionsText: text3, options });
            } }),
            h("button", { key: "done", type: "button", className: "rd-button", "data-settings": `sdk-field-${index}-options-done`, onClick: () => setEnumEditKey(null) }, "完成")
          ]));
        }
        if (field.type === "switch") {
          detail.push(textField(field.args ?? "", (value) => updateField(index, { args: value }), "开关参数片段", `${field.key}-args`, `sdk-field-${index}-args`, "开启时输出的参数"));
        }
        return h("div", { key: field.key, className: "rd-sdk-field rd-sort-item", "data-sdk-field-key": field.key }, [
          grip(index, field.name || field.id || "未命名字段"),
          h("div", { key: "row", className: "rd-field-row" }, [
            textField(field.id, (value) => updateField(index, { id: value }), "字段名", `${field.key}-id`, `sdk-field-${index}-id`, "稳定 ID"),
            textField(field.name, (value) => updateField(index, { name: value }), "显示名称", `${field.key}-name`, `sdk-field-${index}-name`),
            selectField(field.type, (value) => updateField(index, { type: value, optionsText: "", options: [], args: "" }), "控件", `${field.key}-type`, FIELD_TYPES2, `sdk-field-${index}-type`),
            switchField(field.optional === true, (value) => updateField(index, { optional: value }), "可选", `${field.key}-optional`, `sdk-field-${index}-optional`)
          ]),
          ...detail,
          h("button", { key: "remove-field", type: "button", className: "rd-button", "data-settings": `sdk-field-${index}-remove`, onClick: () => editDraft2({ fields: draft.fields.filter((_, at) => at !== index) }) }, "删除字段")
        ]);
      };
      const listRows = profiles.length === 0 ? h("div", { key: "empty", className: "rd-empty", "data-settings": "sdk-profiles-empty" }, loaded ? "还没有 SDK 类型定义" : "加载中…") : h("ul", { key: "rows", className: "rd-settings-list", "data-settings": "sdk-profiles-list" }, profiles.map((profile) => h("li", { key: profile.id, className: "rd-settings-item", "data-profile-id": profile.id, "aria-current": profile.id === selectedId ? "true" : void 0 }, [
        h("button", {
          key: "pick",
          type: "button",
          className: "rd-settings-name rd-sdk-profile-pick",
          "aria-current": profile.id === selectedId ? "true" : void 0,
          "aria-expanded": editorOpen && selectedId === profile.id ? "true" : "false",
          "aria-controls": "rd-sdk-profile-editor",
          "data-settings": `sdk-profile-${profile.id}`,
          onClick: (event) => select(profile, event.currentTarget)
        }, `${profile.name || profile.id} · ${profile.builtin ? "内置" : profile.id}`),
        profile.builtin ? null : h("button", { key: "delete", type: "button", className: "rd-button rd-icon-button rd-delete", title: `删除 SDK 类型 ${profile.name || profile.id}`, "aria-label": `删除 SDK 类型 ${profile.name || profile.id}`, disabled: busy, "data-settings": `sdk-profile-delete-${profile.id}`, onClick: () => setPendingDelete(profile) }, toolIcon?.("trash") ?? "删除")
      ])));
      const confirm = pendingDelete === null ? null : h("div", { key: "confirm", className: "rd-confirm", role: "alertdialog", "aria-label": "删除 SDK 类型", "data-settings": "sdk-profile-delete-confirm" }, [
        h("div", { key: "text", className: "rd-confirm__text" }, `确认删除 SDK 类型「${pendingDelete.name || pendingDelete.id}」？已保存的运行配置会保留，之后仍可修复。`),
        h("div", { key: "actions", className: "rd-confirm__actions" }, [
          h("button", { key: "delete", type: "button", className: "rd-button rd-button-primary", disabled: busy, "data-settings": "sdk-profile-delete-confirm-button", onClick: () => void remove() }, "确认删除"),
          h("button", { key: "cancel", type: "button", className: "rd-button", disabled: busy, onClick: () => setPendingDelete(null) }, "取消")
        ])
      ]);
      const editorActions = draft === null ? null : h("div", { key: "actions", className: "rd-field-row rd-settings-editor__actions" }, [
        h("button", { key: "copy", type: "button", className: "rd-button", disabled: busy || loaded === false, "data-settings": "sdk-profile-copy", onClick: copyProfile }, "复制"),
        h("button", { key: "delete", type: "button", className: "rd-button rd-delete", disabled: busy || builtin || selectedId === null || loaded === false, "data-settings": "sdk-profile-delete", onClick: () => {
          const profile = profiles.find((item) => item.id === selectedId);
          if (profile !== void 0) setPendingDelete(profile);
        } }, "删除类型"),
        h("button", { key: "cancel", type: "button", className: "rd-button", disabled: busy, "data-settings": "sdk-profile-cancel", onClick: closeEditor }, "取消"),
        builtin ? null : h("button", { key: "save", type: "button", className: "rd-button rd-button-primary", disabled: busy, "data-settings": "sdk-profile-save", onClick: () => void save() }, toolIcon?.("save") ?? "保存", "保存类型")
      ]);
      const form = draft === null ? h("div", { key: "form-empty", className: "rd-empty" }, "选择类型查看命令，或复制后自定义") : h("div", { key: "form-wrap", className: "rd-sdk-profile-form" }, [
        h("fieldset", { key: "form", className: "rd-new-target", disabled: builtin, "data-settings": "sdk-profile-form" }, [
          builtin ? h("div", { key: "readonly", className: "rd-settings-hint" }, "内置模板只读，点击「复制」可自定义。") : null,
          h("div", { key: "head", className: "rd-field-row" }, [
            textField(draft.name, (value) => editDraft2({ name: value }), "名称", "name", "sdk-profile-name", "如 Go"),
            textField(draft.id, (value) => editDraft2({ id: value }), "稳定 ID", "id", "sdk-profile-id", "如 go", selectedId !== null)
          ]),
          commandRow("version"),
          commandRow("run"),
          commandRow("build"),
          h("div", { key: "fields", className: "rd-sdk-fields", "data-settings": "sdk-profile-fields" }, [
            ...draft.fields.map((field, index) => fieldRow(field, index)),
            h("button", { key: "add-field", type: "button", className: "rd-button", "data-settings": "sdk-field-add", onClick: () => editDraft2({ fields: [...draft.fields, { ...clone(DEFAULT_FIELD), key: fieldKey(), source: {}, requiredFor: [] }] }) }, "添加字段")
          ]),
          error === null ? null : h("div", { key: "error", className: "rd-warn", role: "alert", "data-settings": "sdk-profile-error", title: fieldErrorKey ?? "" }, error),
          status === null ? null : h("div", { key: "status", className: "rd-settings-hint", role: "status", "data-settings": "sdk-profile-status" }, status)
        ]),
        editorActions
      ]);
      const editorVisible = editorOpen && draft !== null;
      const editorTitle = builtin ? "查看内置类型" : selectedId === null ? "新建类型" : "编辑类型";
      useEffect(() => {
        if (!editorVisible) {
          const opener = openerRef.current;
          openerRef.current = null;
          if (opener?.isConnected) opener.focus();
          return;
        }
        const editor = editorRef.current;
        if (editor === null) return;
        const disabled = editor.querySelector("fieldset[disabled]") !== null;
        const first = disabled ? null : editor.querySelector("input:not([disabled]), select:not([disabled]), textarea:not([disabled])");
        const title = editor.querySelector(".rd-settings-editor__title");
        (first ?? title ?? editor).focus();
      }, [editorVisible, focusTick]);
      return h("div", { className: "rd-sdk-profiles", "data-settings": "sdk-profiles" }, [
        h("div", { key: "intro", className: "rd-settings-hint" }, "类型定义决定新建运行配置时可选的语言与表单字段；修改会立即用于之后的新建与编辑。"),
        loadError === null ? null : h("div", { key: "load-error", className: "rd-warn", role: "alert", "data-settings": "sdk-profile-load-error" }, loadError),
        h("div", { key: "management", className: "rd-settings-management" }, [
          h("section", { key: "list", className: "rd-settings-column rd-settings-card", "data-settings": "sdk-profiles-section" }, [
            h("div", { key: "head", className: "rd-settings-section-head" }, [
              h("div", { key: "heading", className: "rd-settings-heading" }, [
                h("h3", { key: "title", className: "rd-settings-title" }, "已有类型"),
                h("span", { key: "count", className: "rd-settings-count" }, `${profiles.length} 项`)
              ]),
              h("button", { key: "add", type: "button", className: editorVisible ? "rd-button" : "rd-button rd-button-primary", disabled: busy || loaded === false, "data-settings": "sdk-profile-add", "aria-expanded": editorVisible ? "true" : "false", "aria-controls": "rd-sdk-profile-editor", onClick: (event) => addProfile(event.currentTarget) }, toolIcon?.("add") ?? "+", "新增类型")
            ]),
            listRows,
            confirm
          ]),
          h("section", { key: "form", id: "rd-sdk-profile-editor", ref: editorRef, tabIndex: -1, className: "rd-settings-column rd-settings-editor", "data-settings": "sdk-profile-editor", hidden: editorVisible === false, "aria-label": editorTitle }, [
            h("div", { key: "head", className: "rd-settings-editor__head" }, [
              h("h3", { key: "title", tabIndex: -1, className: "rd-settings-editor__title" }, editorTitle),
              h("button", { key: "cancel", type: "button", className: "rd-icon-button", title: "关闭类型编辑", "aria-label": "关闭类型编辑", disabled: busy, "data-settings": "sdk-profile-editor-close", onClick: closeEditor }, toolIcon?.("close") ?? "关闭")
            ]),
            form
          ])
        ])
      ]);
    };
  }
  var nextCopyId = (id, profiles) => {
    const base = `${id}-copy`;
    if (profiles.some((item) => item.id === base) === false) return base;
    let index = 2;
    while (profiles.some((item) => item.id === `${base}-${index}`)) index += 1;
    return `${base}-${index}`;
  };

  // src/model/container-image.js
  var digestLength = /* @__PURE__ */ new Map([["sha256", 64], ["sha384", 96], ["sha512", 128]]);
  function validImage(image) {
    if (typeof image !== "string" || !image || /^-|[\s\p{Cc}]/u.test(image)) return false;
    const [reference, digest, extra] = image.split("@");
    if (extra !== void 0) return false;
    if (digest !== void 0) {
      const [algorithm, value, rest] = digest.split(":");
      if (rest !== void 0 || !value || value.length !== digestLength.get(algorithm) || !/^[a-f0-9]+$/.test(value)) return false;
    }
    const parts = reference.split("/");
    if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === "localhost")) {
      const host = parts.shift();
      if (!/^(?:\[[a-fA-F0-9:]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*)(?::\d+)?$/.test(host)) return false;
    }
    const [name, tag, repeated] = parts.pop().split(":");
    if (repeated !== void 0 || tag !== void 0 && !/^[\w][\w.-]{0,127}$/.test(tag)) return false;
    parts.push(name);
    if (reference.length - (tag === void 0 ? 0 : tag.length + 1) > 255) return false;
    return parts.every((part) => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part));
  }
  var validImageInput = (image) => typeof image === "string" && !new RegExp("\\p{Cc}", "u").test(image) && validImage(image.trim());

  // src/client-settings-view.js
  var LOG_MEMORY_KEY = "logMemoryLimitMiB";
  var LOG_MEMORY_TITLE = "日志内存上限";
  var SETTINGS_CORRUPTED_TEXT = "全局设置文件损坏";
  var OTHER_SETTINGS_TITLE = "其他设置";
  function logMemoryParse(text3, bounds) {
    const raw = String(text3 ?? "").trim();
    if (raw === "") return { ok: false, reason: "empty", text: "请输入日志内存上限" };
    if (/^-?\d+$/.test(raw) === false) return { ok: false, reason: "not-integer", text: "必须是整数(MiB)" };
    const value = Number(raw);
    const min = bounds?.min;
    const max = bounds?.max;
    if (Number.isInteger(min) && value < min) return { ok: false, reason: "out-of-range", text: `不能小于 ${min} MiB` };
    if (Number.isInteger(max) && value > max) return { ok: false, reason: "out-of-range", text: `不能大于 ${max} MiB` };
    return { ok: true, value };
  }
  function logMemoryFailureText(reply) {
    const code = reply?.code;
    if (code === "settings/invalid" || code === "settings/invalid-argument") {
      const min = reply?.min;
      const max = reply?.max;
      if (reply?.reason === "out-of-range" && Number.isInteger(min) && Number.isInteger(max)) {
        return `日志内存上限必须在 ${min} 到 ${max} MiB 之间`;
      }
      return "日志内存上限不合法";
    }
    if (code === "store/corrupted") return SETTINGS_CORRUPTED_TEXT;
    return "保存失败";
  }
  var TARGET_TYPES = Object.freeze(["wsl-bare", DOCKER_TARGET_TYPE]);
  var LEGACY_TARGET_TYPES = Object.freeze(["docker-local", "docker-remote"]);
  var TARGET_FIELDS = Object.freeze({
    local: [],
    "wsl-bare": ["distro"],
    wslc: ["image"],
    docker: ["serverId", "image"],
    "docker-local": ["image"],
    "docker-wsl": ["distro", "image"],
    "docker-remote": ["sshHost", "image"]
  });
  var TARGET_FIELD_LABELS = Object.freeze({
    distro: "WSL 发行版",
    serverId: "容器引擎",
    image: "镜像",
    cwd: "工作目录",
    sshHost: "SSH 主机"
  });
  var TARGET_REQUIRED = Object.freeze({
    local: [],
    "wsl-bare": ["distro"],
    wslc: ["image"],
    docker: ["serverId", "image"],
    "docker-local": ["image"],
    "docker-wsl": ["distro", "image"],
    "docker-remote": ["sshHost", "image"]
  });
  var CONTAINER_TYPES = Object.freeze(["wslc", DOCKER_TARGET_TYPE, "docker-local", "docker-wsl", "docker-remote"]);
  var isContainerType = (type) => CONTAINER_TYPES.includes(type);
  var TARGET_TYPE_LABELS = Object.freeze({
    local: "本机",
    ssh: "SSH 主机",
    "wsl-bare": "WSL 直连",
    wslc: "运行容器 · WSLC",
    docker: "运行容器",
    "docker-local": "运行容器 · 本机 Docker",
    "docker-wsl": "运行容器 · WSL Docker",
    "docker-remote": "运行容器 · SSH"
  });
  var FIELD_PLACEHOLDERS = Object.freeze({
    distro: "选择 WSL 发行版",
    serverId: "选择容器引擎",
    image: "如 node:22-alpine",
    sshHost: "如 user@host"
  });
  var LOCAL_ENV_LABEL = "本机";
  var GENERIC_SDK_TYPE = "generic";
  var GENERIC_SDK_TYPE_LABEL = "通用 SDK";
  var MISSING_ENV_LABEL = "环境已删除";
  var TARGET_DETAIL_FIELDS = Object.freeze({
    "wsl-bare": ["distro"],
    ssh: ["sshHost"],
    wslc: ["image"],
    docker: ["serverId", "image"],
    "docker-local": ["image"],
    "docker-wsl": ["distro", "image"],
    "docker-remote": ["sshHost", "image"]
  });
  var ENVIRONMENT_GROUPS = Object.freeze([
    // 远程服务器组直接展示 SSH 连接管理,不按目标类型过滤
    { id: "remote", title: "远程服务器", types: [] },
    { id: "container", title: "容器", types: CONTAINER_TYPES },
    { id: "wsl", title: "WSL 发行版", types: ["wsl-bare"] }
  ]);
  var TARGET_DOCKER_SERVER_LABEL = Object.freeze({ wslc: "WSLC" });
  var trimmedText = (value) => typeof value === "string" ? value.trim() : "";
  var windowsFilter = (data, windows) => (data?.targets ?? []).filter((item) => windows || !["wslc", "wsl-bare", "docker-wsl"].includes(item.type));
  function sdkTypeLabelOf(id, profiles = []) {
    const type = trimmedText(id);
    if (type === "" || type === GENERIC_SDK_TYPE) return GENERIC_SDK_TYPE_LABEL;
    const found = (Array.isArray(profiles) ? profiles : []).find((item) => typeof item?.id === "string" && item.id === type);
    return trimmedText(found?.name) || type;
  }
  function targetFactsOf(target, dockerServers, windowsHost) {
    const servers = Array.isArray(dockerServers) ? dockerServers : [];
    const type = trimmedText(target?.type);
    const server = target?.serverId ? servers.find((item) => typeof item?.serverId === "string" && item.serverId === target.serverId) : void 0;
    const serverLabel = server !== void 0 ? dockerServerLabelOf(server) : TARGET_DOCKER_SERVER_LABEL[trimmedText(target?.serverId)] ?? "";
    const details = (TARGET_DETAIL_FIELDS[type] ?? []).map((field) => {
      if (field === "serverId") return serverLabel;
      if (field === "sshHost" && server?.username) return `${server.username}@${server.sshHost}:${server.port}`;
      return trimmedText(target?.[field]);
    }).filter((text3) => text3 !== "");
    const kind = windowsHost && type === "docker-local" ? "运行容器 · Docker Desktop" : TARGET_TYPE_LABELS[type] ?? "";
    return { kind, details };
  }
  function targetDetails(target, dockerServers, windowsHost) {
    const { kind, details } = targetFactsOf(target, dockerServers, windowsHost);
    const summary = [kind, ...details].filter(Boolean).join(" · ");
    const raw = trimmedText(target?.name);
    const name = raw === `${target?.type}-${target?.targetId?.slice(0, 6)}` || raw === target?.targetId ? "" : raw;
    return name ? { name, detail: summary } : { name: summary, detail: "" };
  }
  function targetLabelOf(target, dockerServers, windowsHost) {
    const { name, detail } = targetDetails(target, dockerServers, windowsHost);
    return detail ? `${name} · ${detail}` : name;
  }
  function sdkEnvironmentLabelOf(targetId, targets = [], dockerServers = [], windowsHost = false) {
    const id = trimmedText(typeof targetId === "number" ? String(targetId) : targetId);
    if (id === "") return { label: LOCAL_ENV_LABEL, state: "local" };
    const target = (Array.isArray(targets) ? targets : []).find((item) => item?.targetId === id);
    if (target === void 0) return { label: `${MISSING_ENV_LABEL}（原 ID：${id}）`, state: "missing", id };
    return { label: targetLabelOf(target, dockerServers, windowsHost), state: "target", id };
  }
  function sdkEnvironmentOptions({ targets = [], dockerServers = [], targetId = "", windowsHost = false } = {}) {
    const list2 = Array.isArray(targets) ? targets : [];
    const current = trimmedText(targetId);
    const known = list2.some((item) => item?.targetId === current);
    const options = [{ value: "", label: LOCAL_ENV_LABEL }];
    for (const target of list2) {
      if (typeof target?.targetId !== "string" || target.targetId === "") continue;
      const label = sdkEnvironmentLabelOf(target.targetId, list2, dockerServers, windowsHost);
      options.push({ value: target.targetId, label: label.label });
    }
    if (current !== "" && known === false) {
      const missing = sdkEnvironmentLabelOf(current, list2);
      options.push({ value: current, label: missing.label });
    }
    return options;
  }
  function sdkRowLabelOf({ envLabel = "", typeLabel = "", bin = "" } = {}) {
    return [envLabel, typeLabel, bin].filter((part) => part !== "").join(" · ");
  }
  var EMPTY_DRAFT = Object.freeze({ type: DOCKER_TARGET_TYPE, name: "", serverId: "", image: "", distro: "", sshHost: "" });
  function remoteServerIdOf(base, servers) {
    return servers.find((server) => server.transport === "ssh" && (base.serverId ? server.serverId === base.serverId : !server.auth && server.sshHost === base.sshHost))?.serverId ?? "";
  }
  function editTargetDraft(base, servers) {
    const draft = { ...EMPTY_DRAFT, base, name: base.name ?? "", distro: base.distro ?? "", image: base.image ?? "" };
    if (base.type === "wsl-bare") return { ...draft, type: base.type };
    if (base.type === "docker-remote") return { ...draft, serverId: remoteServerIdOf(base, servers) };
    const engine = WINDOWS_ENGINES.find((item) => item.type === base.type);
    return { ...draft, serverId: engine?.serverId ?? base.serverId ?? "" };
  }
  var requiredMissingText = (label) => `请先填写${label},或切换到不需要它的目标类型`;
  var targetTypeOf = (draft) => draft.type === DOCKER_TARGET_TYPE && ["wslc", "docker-wsl"].includes(draft.serverId) ? draft.serverId : draft.type;
  function targetPayloadOf(draft) {
    const type = targetTypeOf(draft);
    if (type === DOCKER_TARGET_TYPE) return dockerTargetPayloadOf(draft);
    const target = { type };
    if (typeof draft.name === "string" && draft.name.trim() !== "") target.name = draft.name.trim();
    for (const key of TARGET_FIELDS[type] ?? []) {
      const value = draft[key];
      if (typeof value !== "string") continue;
      const text3 = value.trim();
      if (text3 !== "") target[key] = text3;
    }
    return target;
  }
  function targetValidationOf(draft) {
    for (const key of TARGET_REQUIRED[targetTypeOf(draft)] ?? []) {
      const value = draft[key];
      if (typeof value !== "string" || value.trim() === "") {
        return { ok: false, field: key, text: requiredMissingText(TARGET_FIELD_LABELS[key] ?? key) };
      }
      if (key === "image" && !validImageInput(value)) {
        return { ok: false, field: key, text: "镜像名称不能以短横线开头，也不能包含空白或控制字符" };
      }
    }
    return { ok: true };
  }
  function targetDuplicateOf(targets, draft) {
    const targetId = draft.targetId;
    if (typeof targetId !== "string" || targetId.trim() === "") return null;
    return targets.find((item) => item.targetId === targetId) ?? null;
  }
  function selectionOptions2(candidates, current) {
    const list2 = [];
    for (const value of [...candidates, current]) {
      const text3 = typeof value === "string" ? value.trim() : "";
      if (text3 !== "" && list2.includes(text3) === false) list2.push(text3);
    }
    return list2;
  }
  function sdkDraftOf(item) {
    return {
      id: item.id ?? "",
      type: item.type ?? "generic",
      label: item.label ?? item.id ?? "",
      bin: item.bin ?? "",
      targetId: typeof item.targetId === "string" && item.targetId.trim() !== "" ? item.targetId.trim() : ""
    };
  }
  function sdkBaseOf(item) {
    return {
      sdkId: item.id,
      type: item.type,
      name: item.label,
      binDir: item.bin,
      targetId: item.targetId ?? null,
      env: item.env ?? {},
      isDefault: item.isDefault === true,
      source: item.source ?? "manual"
    };
  }
  function sdkTypeOptions(sdks, current, profiles = []) {
    return selectionOptions2([...profiles.map((item) => item.id), ...sdks.map((item) => item.type).filter((type) => typeof type === "string"), GENERIC_SDK_TYPE], current);
  }
  var ACTION_FAILURE_TEXT = Object.freeze({
    "reason/sdk-conflict": "此 SDK 已变更或已删除，未保存。请核对列表后重新编辑",
    "reason/sdk-not-found": "此 SDK 已不存在，请重新加载列表",
    "reason/sdk-id-invalid": "SDK 标识不合法，请重新加载列表后重试",
    "reason/sdk-bin-missing": "请先填写 SDK 的 bin 目录",
    "reason/sdk-bin-invalid": "SDK 的 bin 目录不合法，请填写有效路径后重试",
    "reason/target-not-found": "所选运行环境不存在，请重新加载列表后重试",
    "reason/target-conflict": "目标已删除或已变更，请重新加载后再编辑",
    "reason/target-duplicate": "已存在相同的目标，请修改运行环境参数",
    "reason/target-options-incompatible": "原目标有卷挂载或端口映射，请保留原引擎和连接，或新建目标",
    "reason/platform-unsupported": "当前主机不支持所选运行环境，请重新选择后重试",
    "reason/target-required": "运行目标参数不完整，请补齐后重试",
    "reason/workspace-busy": "工作区正在写入，请稍后重试",
    "reason/callback-failed": "设置操作未完成，请稍后重试",
    "reason/settings-unreadable": "全局设置无法读取，请检查设置文件后重试",
    "reason/settings-corrupted": "全局设置文件损坏，请修复设置文件后重试",
    "code/settings/invalid": "参数不合法",
    "code/settings/invalid-argument": "参数不合法",
    "code/config/invalid": "参数不合法",
    "code/store/corrupted": "全局设置文件损坏,请修复设置文件后重试",
    "code/config/not-found": "这条目标已经不存在,点「重新加载」刷新列表",
    "reason/server-not-found": "所选 Docker 服务器不存在，请重新选择",
    "reason/server-in-use": "Docker 服务器仍被目标引用，暂不能删除"
  });
  var actionFailureText = (reply) => ACTION_FAILURE_TEXT[`reason/${reply?.reason}`] ?? ACTION_FAILURE_TEXT[`code/${reply?.code}`] ?? "保存失败,请重试";
  function storedSettingsError(reply, h) {
    if (reply?.code !== "store/corrupted" || reply.store !== "settings") return null;
    return h("div", { key: "settings-error", className: "rd-warn", role: "alert", "data-settings": "corrupted-path" }, [
      h("div", { key: "reason" }, SETTINGS_CORRUPTED_TEXT),
      h("div", { key: "path" }, reply.path ?? "")
    ]);
  }
  function storedSettingsActions(path, { h, openInHost, copyText, busy, retry, copyStatus, setCopyStatus }) {
    const hasPath = typeof path === "string" && path !== "";
    return h("div", { className: "rd-read-failure__actions" }, [
      h("button", { key: "retry", type: "button", className: "rd-button", disabled: busy, "data-settings": "settings-reload", onClick: retry }, "重新加载"),
      hasPath && typeof openInHost === "function" && h("button", {
        key: "settings-open-dir",
        type: "button",
        className: "rd-button",
        "data-settings": "settings-open-dir",
        onClick: () => {
          const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
          if (cut > 0) openInHost?.(path.slice(0, cut));
        }
      }, "打开所在目录"),
      hasPath && h("button", {
        key: "settings-copy-path",
        type: "button",
        className: "rd-button",
        "data-settings": "settings-copy-path",
        onClick: async () => {
          const ok = await copyText(path);
          setCopyStatus({ path, ok });
        }
      }, "复制路径"),
      hasPath && copyStatus?.path === path && h(
        "span",
        { key: "copy-result", role: copyStatus.ok ? "status" : "alert" },
        copyStatus.ok ? "已复制设置文件路径" : "复制失败，请允许访问剪贴板后重试"
      )
    ]);
  }
  function createSettingsSection({ h, hooks, request, toolIcon, types = TARGET_TYPES, openInHost, copyText }) {
    const { useState, useEffect, useCallback, useRef } = hooks;
    const supportedTypes = [.../* @__PURE__ */ new Set([...types, ...TARGET_TYPES])].filter((type) => !isContainerType(type) || type === DOCKER_TARGET_TYPE);
    const ProfilesSection = createSdkProfiles({ h, hooks, request, toolIcon });
    const DockerServers = createDockerServers({ h, hooks, request, toolIcon });
    function EngineTest({ engine, distro }) {
      const [result, setResult] = useState(null);
      const pending = useRef(null);
      useEffect(() => () => pending.current?.abort(), []);
      const test = async () => {
        const query = new URLSearchParams({ localOnly: "true", engine: engine.type });
        if (engine.type === "docker-wsl") query.set("distro", distro);
        const controller = new AbortController();
        pending.current = controller;
        setResult({ pending: true });
        try {
          const reply = await request(`/environments?${query}`, { signal: controller.signal });
          if (controller.signal.aborted) return;
          const check = reply?.ok === true ? reply.engine : null;
          setResult(check?.available ? { ok: true, text: ["连接成功", check.version].filter(Boolean).join(" · ") } : { text: check?.reason || "连接失败，请重试" });
        } catch {
          if (!controller.signal.aborted) setResult({ text: "连接测试失败，请重试" });
        }
      };
      return h(
        "div",
        { className: "rd-field-row" },
        h("button", {
          type: "button",
          className: "rd-button",
          "data-settings": "target-engine-test",
          disabled: result?.pending || engine.type === "docker-wsl" && !distro,
          onClick: test
        }, result?.pending ? "测试中…" : "测试连接"),
        result && !result.pending ? h("span", { className: "rd-settings-hint", role: result.ok ? "status" : "alert" }, result.text) : null
      );
    }
    return function SettingsSection() {
      const [activeTab, setActiveTab] = useState("sdks");
      const [environmentTab, setEnvironmentTab] = useState("remote");
      const [targets, setTargets] = useState([]);
      const [sdks, setSdks] = useState([]);
      const [sdkTest, setSdkTest] = useState(null);
      const [sdkDetect, setSdkDetect] = useState(null);
      const [sdkProfiles, setSdkProfiles] = useState(null);
      const [environments, setEnvironments] = useState(null);
      const [windowsHost, setWindowsHost] = useState(false);
      const targetTypeOptions = supportedTypes.filter((type) => windowsHost || type !== "wsl-bare");
      const [logMemory, setLogMemory] = useState(null);
      const [logMemoryText, setLogMemoryText] = useState("");
      const [logMemoryStatus, setLogMemoryStatus] = useState(null);
      const [corrupted, setCorrupted] = useState(null);
      const [corruptedPath, setCorruptedPath] = useState(null);
      const [copyStatus, setCopyStatus] = useState(null);
      const [error, setError] = useState(null);
      const [loadFailed, setLoadFailed] = useState(false);
      const [busy, setBusy] = useState(false);
      const [targetDraft, setTargetDraft] = useState(EMPTY_DRAFT);
      const localEngine = windowsHost && targetDraft.type === DOCKER_TARGET_TYPE ? WINDOWS_ENGINES.find((item) => item.serverId === targetDraft.serverId) : null;
      const wslDocker = localEngine?.type === "docker-wsl";
      const needsDistro = windowsHost && (targetDraft.type === "wsl-bare" || wslDocker);
      const [targetEditorOpen, setTargetEditorOpen] = useState(false);
      const [pendingTargetDelete, setPendingTargetDelete] = useState(null);
      const [targetFocusTick, setTargetFocusTick] = useState(0);
      const [highlightedTargetId, setHighlightedTargetId] = useState(null);
      const [sdkDraft, setSdkDraft] = useState({ base: null, id: "", type: "generic", label: "", bin: "", targetId: "" });
      const [sdkEditorOpen, setSdkEditorOpen] = useState(false);
      const [sdkFocusTick, setSdkFocusTick] = useState(0);
      const sdkEditorRef = useRef(null);
      const sdkOpenerRef = useRef(null);
      const targetEditorRef = useRef(null);
      const targetOpenerRef = useRef(null);
      const targetRead = useRef(0);
      const settingsRead = useRef(0);
      const manualBins = useRef(/* @__PURE__ */ new Map());
      const [targetFormError, setTargetFormError] = useState(null);
      const [sdkFormError, setSdkFormError] = useState(null);
      const [dockerServers, setDockerServers] = useState([]);
      const serverRead = useRef(0);
      const [dockerServersLoaded, setDockerServersLoaded] = useState(false);
      const [dockerServersBusy, setDockerServersBusy] = useState(false);
      const [dockerServersError, setDockerServersError] = useState(null);
      const [dockerManagerOpen, setDockerManagerOpen] = useState(false);
      const dockerManagerRef = useRef(null);
      const dockerManagerOpenerRef = useRef(null);
      const [pendingSdkDelete, setPendingSdkDelete] = useState(null);
      useEffect(() => {
        setTargetFormError(null);
        setHighlightedTargetId(null);
        setPendingTargetDelete(null);
      }, [targetDraft]);
      useEffect(() => {
        setSdkFormError(null);
      }, [sdkDraft]);
      useEffect(() => {
        if (sdkEditorOpen) {
          const editor = sdkEditorRef.current;
          if (editor === null) return;
          const first = editor.querySelector("input:not([disabled]), select:not([disabled]), textarea:not([disabled])");
          const title = editor.querySelector(".rd-settings-editor__title");
          (first ?? title ?? editor).focus();
          return;
        }
        const opener = sdkOpenerRef.current;
        sdkOpenerRef.current = null;
        if (opener?.isConnected) opener.focus();
      }, [sdkEditorOpen, sdkFocusTick]);
      useEffect(() => {
        if (targetEditorOpen) {
          const editor = targetEditorRef.current;
          if (editor === null) return;
          const first = editor.querySelector("input:not([disabled]), select:not([disabled]), textarea:not([disabled])");
          const title = editor.querySelector(".rd-settings-editor__title");
          (first ?? title ?? editor).focus();
          return;
        }
        const opener = targetOpenerRef.current;
        targetOpenerRef.current = null;
        if (opener?.isConnected) opener.focus();
      }, [targetEditorOpen, targetFocusTick]);
      useEffect(() => {
        if (dockerManagerOpen) {
          dockerManagerRef.current?.querySelector(".rd-settings-title")?.focus();
          return;
        }
        const opener = dockerManagerOpenerRef.current;
        dockerManagerOpenerRef.current = null;
        if (opener?.isConnected) opener.focus();
      }, [dockerManagerOpen]);
      useEffect(() => {
        const type = sdkDraft.type;
        if (sdkDraft.targetId || !type || type === GENERIC_SDK_TYPE) {
          setSdkDetect(null);
          return;
        }
        let alive = true;
        setSdkDetect({ type, pending: true, items: [] });
        request("/sdks/detect", { method: "POST", body: JSON.stringify({ type }) }).then((reply) => {
          if (!alive) return;
          const items = reply?.ok && Array.isArray(reply.items) ? reply.items : [];
          setSdkDetect({ type, pending: false, items });
          if (!items.length || manualBins.current.has(type)) return;
          setSdkDraft((previous) => !previous.targetId && previous.type === type && !previous.bin ? { ...previous, bin: items[0].binDir } : previous);
        }).catch(() => {
          if (alive) setSdkDetect({ type, pending: false, items: [] });
        });
        return () => {
          alive = false;
        };
      }, [sdkDraft.type, sdkDraft.targetId, sdkFocusTick, request]);
      const takeServers = useCallback((reply) => {
        const list2 = dockerServersOf(reply);
        setDockerServers(list2);
        setTargetDraft((previous) => {
          if (previous.type !== DOCKER_TARGET_TYPE || previous.serverId) return previous;
          if (previous.base?.type === "docker-remote") return { ...previous, serverId: remoteServerIdOf(previous.base, list2) };
          return !previous.base && list2.some((item) => item.serverId === "local") ? { ...previous, serverId: "local" } : previous;
        });
        setDockerServersLoaded(true);
        setDockerServersError(null);
      }, []);
      const loadDockerServers = useCallback(async () => {
        const ticket = ++serverRead.current;
        setDockerServersBusy(true);
        try {
          const reply = await request("/docker-servers");
          if (ticket !== serverRead.current) return;
          if (reply?.ok !== true) {
            setDockerServersError(dockerServerFailureText(reply));
            setDockerServersLoaded(true);
            return;
          }
          takeServers(reply);
        } catch (caught) {
          if (ticket !== serverRead.current) return;
          setDockerServersError(String(caught?.message ?? caught));
          setDockerServersLoaded(true);
        } finally {
          if (ticket === serverRead.current) setDockerServersBusy(false);
        }
      }, [request, takeServers]);
      useEffect(() => {
        if (!dockerServersLoaded && !dockerServersBusy) void loadDockerServers();
      }, [dockerServersLoaded, dockerServersBusy, loadDockerServers]);
      const takeSettings = (settingsData) => {
        setLoadFailed(settingsData?.ok !== true);
        if (settingsData?.ok === true) {
          const next = settingsData.settings ?? {};
          setLogMemory({ [LOG_MEMORY_KEY]: next[LOG_MEMORY_KEY], min: next.min ?? null, max: next.max ?? null, default: next.default ?? null });
          setLogMemoryText(String(next[LOG_MEMORY_KEY] ?? ""));
          setCorrupted(null);
          setCorruptedPath(null);
          return true;
        }
        if (settingsData?.code === "store/corrupted") {
          ++serverRead.current;
          ++targetRead.current;
          setDockerServersBusy(false);
          setDockerServersLoaded(true);
          setDockerServers([]);
          setTargets([]);
          setSdks([]);
          setSdkProfiles(null);
          setError(null);
          setCorrupted(storedSettingsError(settingsData, h));
          setCorruptedPath(settingsData.path ?? null);
          return false;
        }
        setError(`读取全局设置失败: ${settingsData?.code ?? "internal"}`);
        return false;
      };
      const takeTargets = (data) => {
        const windows = data.hostPlatform === "win32";
        setWindowsHost(windows);
        setTargets(windowsFilter(data, windows));
      };
      const readTargets = useCallback(async () => {
        const ticket = ++targetRead.current;
        const data = await request("/targets");
        if (ticket === targetRead.current && Array.isArray(data?.targets)) takeTargets(data);
      }, [request]);
      const reload = useCallback(async (message = null) => {
        const ticket = ++settingsRead.current;
        try {
          const [, sdkData, settingsData] = await Promise.all([
            readTargets(),
            request("/sdks"),
            request("/settings")
          ]);
          if (ticket !== settingsRead.current) return;
          const validSettings = takeSettings(settingsData);
          if (settingsData?.code === "store/corrupted") return;
          if (!sdkData?.ok || !Array.isArray(sdkData.items)) throw new Error("读取 SDK 列表失败，请重新加载");
          setSdks(sdkData.items);
          setSdkTest(null);
          if (validSettings) setError(message);
        } catch (caught) {
          if (ticket !== settingsRead.current) return;
          setLoadFailed(true);
          setError(String(caught?.message ?? caught));
        }
      }, [readTargets]);
      useEffect(() => {
        void reload();
      }, [reload]);
      useEffect(() => {
        if (!needsDistro) {
          setEnvironments(null);
          return;
        }
        if (environments) return;
        let current = true;
        request("/environments?localOnly=true&section=wsl").then(
          (data) => {
            if (current) setEnvironments(data);
          },
          () => {
            if (current) setEnvironments({ ok: false });
          }
        );
        return () => {
          current = false;
        };
      }, [needsDistro, environments]);
      const reloadSettings = useCallback(async () => {
        try {
          const data = await request("/settings?recover=1");
          if (data?.ok === true && ![data.targets, data.items, data.servers, data.sdkProfiles].every(Array.isArray)) {
            setError("全局设置返回不完整，请重新加载");
            return;
          }
          if (!takeSettings(data)) return;
          ++targetRead.current;
          takeTargets(data);
          setSdks(data.items);
          takeServers(data);
          setSdkTest(null);
          setSdkProfiles(data.sdkProfiles);
          setError(null);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      }, [request, takeServers]);
      const submit = useCallback(async (run) => {
        setBusy(true);
        try {
          await run();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setBusy(false);
        }
      }, []);
      const removeTarget = () => submit(async () => {
        const base = targetDraft.base;
        if (!base || pendingTargetDelete !== base || corrupted !== null) return;
        const opener = targetOpenerRef.current;
        setPendingTargetDelete(null);
        const reply = await request(`/targets?targetId=${encodeURIComponent(base.targetId)}`, { method: "DELETE", body: JSON.stringify({ base }) });
        if (reply?.ok) setTargets((rows) => rows.filter((item) => item.targetId !== base.targetId));
        if (opener === targetOpenerRef.current && (reply?.ok || reply?.reason === "target-conflict")) closeTargetEditor();
        await reload();
        if (!reply?.ok) setError(reply?.reason === "target-conflict" ? "目标已变更，未删除。请核对刷新后的列表。" : "删除运行环境失败，请重试");
      });
      const saveTarget = async () => {
        const valid = targetValidationOf(targetDraft);
        if (corrupted !== null) return;
        if (valid.ok !== true) {
          setTargetFormError(valid.text);
          return;
        }
        const duplicate = targetDuplicateOf(targets, targetDraft);
        if (duplicate !== null) {
          setHighlightedTargetId(duplicate.targetId);
          setTargetFormError("已存在相同的目标");
          return;
        }
        const usesServer = targetDraft.type === DOCKER_TARGET_TYPE && !localEngine;
        if (usesServer && dockerServersLoaded === false) {
          if (dockerServersBusy === false) void loadDockerServers();
          setTargetFormError("正在读取连接列表，请稍后重试");
          return;
        }
        if (usesServer && !dockerServers.some((item) => item.serverId === targetDraft.serverId)) {
          setTargetFormError(requiredMissingText(TARGET_FIELD_LABELS.serverId));
          return;
        }
        const candidate = targetPayloadOf(targetDraft);
        const opener = targetOpenerRef.current;
        return submit(async () => {
          const saved = await request("/targets", { method: "POST", body: JSON.stringify({ target: candidate, base: targetDraft.base }) });
          if (saved?.ok !== true) {
            if (opener === targetOpenerRef.current) setTargetFormError(actionFailureText(saved));
            return;
          }
          const savedId = saved.targetIds?.[0];
          const existing = !targetDraft.base && targets.find((item) => item.targetId === savedId);
          if (existing) {
            if (opener !== targetOpenerRef.current) return;
            setHighlightedTargetId(existing.targetId);
            setTargetFormError(`已存在相同的目标：${existing.name || existing.targetId}`);
            return;
          }
          const updated = saved.targets?.find((item) => item.targetId === savedId);
          if (updated) {
            setTargets((rows) => rows.some((item) => item.targetId === savedId) ? rows.map((item) => item.targetId === savedId ? updated : item) : [...rows, updated]);
            if (opener === targetOpenerRef.current) {
              const draft = editTargetDraft(updated, dockerServers);
              setTargetDraft((previous) => previous.serverId === targetDraft.serverId ? draft : { ...draft, serverId: previous.serverId });
            }
          }
          await reload();
        });
      };
      useEffect(() => {
        if (highlightedTargetId === null) return;
        const row = globalThis.document?.querySelector?.('.rd-settings [data-target-id][aria-current="true"]');
        if (row === null || row === void 0) return;
        row.scrollIntoView?.({ block: "nearest" });
      }, [highlightedTargetId, targets]);
      const testSdk = (item) => submit(async () => {
        setSdkTest({ item, text: "正在检测版本…" });
        try {
          const reply = await request("/sdks/test", { method: "POST", body: JSON.stringify({ sdkId: item.id }) });
          const text3 = reply?.ok ? reply.version : {
            "sdk-unavailable": "未检测到版本，请检查工具、bin 目录和模板",
            "target-deleted": "运行环境已删除，请重新选择",
            "probe-timeout": "检测超时，请检查运行环境",
            "credentials-unavailable": "SSH 凭据不可用，请重新保存密码",
            "ssh-auth-failed": "SSH 认证失败，请检查登录设置",
            "host-key-changed": "主机指纹已改变，请核实服务器身份"
          }[reply?.reason] ?? "无法检测版本，请检查运行环境和连接";
          setSdkTest({ item, text: text3, failed: !reply?.ok });
        } catch {
          setSdkTest({ item, text: "版本检测请求失败，请重试", failed: true });
        }
      });
      const saveSdk = useCallback(() => submit(async () => {
        if (corrupted !== null) return;
        if (sdkDraft.bin.trim() === "") {
          setSdkFormError("请先填写 bin 目录");
          return;
        }
        const targetId = sdkDraft.targetId.trim();
        if (targetId !== "" && targets.some((item) => item.targetId === targetId) === false) {
          setSdkFormError("所选运行环境不存在，请重新选择");
          return;
        }
        const id = sdkDraft.id.trim() || `sdk-${globalThis.crypto?.randomUUID?.() ?? globalThis.crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
        const label = sdkDraft.label.trim() || sdkDraft.id.trim() || sdkTypeLabelOf(sdkDraft.type, sdkProfiles);
        const { base } = sdkDraft;
        const sdk = {
          ...base,
          sdkId: id,
          type: sdkDraft.type.trim() === "" ? "generic" : sdkDraft.type.trim(),
          name: label,
          binDir: sdkDraft.bin.trim(),
          targetId: targetId === "" ? null : targetId
        };
        const saved = await request("/sdks", { method: "POST", body: JSON.stringify({ sdk, base }) });
        if (saved?.ok !== true) {
          setSdkFormError(actionFailureText(saved));
          if (saved?.reason === "sdk-conflict") await reload();
          return;
        }
        setSdkFormError(null);
        setSdkDraft({ ...sdkDraft, base: null, id: "", label: "", bin: "" });
        manualBins.current.clear();
        await reload();
      }), [submit, request, sdkDraft, sdkProfiles, targets, reload, corrupted]);
      const removeSdk = useCallback((item) => submit(async () => {
        if (corrupted !== null) return;
        const first = await request(`/sdks?sdkId=${encodeURIComponent(item.id)}`, { method: "DELETE" });
        if (first?.ok === false && first.reason === "sdk-in-use") {
          setPendingSdkDelete({ item, references: first.references ?? [] });
          return;
        }
        setError(actionFailureText(first));
      }), [submit, request, corrupted]);
      const forceRemoveSdk = useCallback(() => {
        if (pendingSdkDelete === null || corrupted !== null || !sdks.includes(pendingSdkDelete.item)) return;
        const sdkId = pendingSdkDelete.item.id;
        return submit(async () => {
          const result = await request(`/sdks?sdkId=${encodeURIComponent(sdkId)}&force=true`, { method: "DELETE" });
          if (result?.ok !== true) {
            setPendingSdkDelete({ ...pendingSdkDelete, error: actionFailureText(result) });
            return;
          }
          setSdks((rows) => rows.filter((row) => row.id !== sdkId));
          setPendingSdkDelete(null);
          setSdkFormError(null);
          if (sdkDraft.id === sdkId) {
            sdkOpenerRef.current = null;
            setSdkEditorOpen(false);
          }
          await reload();
        });
      }, [pendingSdkDelete, submit, request, reload, sdkDraft.id, sdks, corrupted]);
      const saveLogMemory = useCallback(() => submit(async () => {
        if (corrupted !== null) return;
        const parsed = logMemoryParse(logMemoryText, logMemory);
        if (parsed.ok !== true) {
          setLogMemoryStatus({ ok: false, text: parsed.text });
          return;
        }
        const saved = await request("/settings", { method: "POST", body: JSON.stringify({ [LOG_MEMORY_KEY]: parsed.value }) });
        if (saved?.ok !== true) {
          setLogMemoryStatus({ ok: false, text: logMemoryFailureText(saved) });
          return;
        }
        const next = saved.settings ?? {};
        setLogMemory({ [LOG_MEMORY_KEY]: next[LOG_MEMORY_KEY], min: next.min ?? null, max: next.max ?? null, default: next.default ?? null });
        setLogMemoryText(String(next[LOG_MEMORY_KEY] ?? ""));
        setLogMemoryStatus({ ok: true, text: `已保存，之后每一次日志读取按 ${next[LOG_MEMORY_KEY]} MiB 计算保留窗口` });
      }), [submit, request, corrupted, logMemory, logMemoryText]);
      const makeDefaultSdk = useCallback((item) => submit(async () => {
        if (corrupted !== null) return;
        const base = sdkBaseOf(item);
        const sdk = { ...base, isDefault: true };
        const saved = await request("/sdks", { method: "POST", body: JSON.stringify({ sdk, base }) });
        await reload(saved?.ok ? null : actionFailureText(saved));
      }), [submit, request, reload, corrupted]);
      useEffect(() => {
        const distros = environments?.wsl?.distros ?? [];
        if (targetDraft.base || targetDraft.type !== "wsl-bare" || distros.length === 0 || targetDraft.distro.trim() !== "") return;
        const first = distros.find((item) => typeof item === "string" && item.trim() !== "");
        if (first !== void 0) setTargetDraft((previous) => previous.distro.trim() === "" ? { ...previous, distro: first } : previous);
      }, [environments, targetDraft.type, targetDraft.distro, targetDraft.base]);
      const textField = (value, onChange, label, key, options = {}) => h("label", { key, className: "rd-field", title: options.title ?? "" }, [
        h("span", { key: "label", className: "rd-field-label" }, label),
        h("input", {
          key: "input",
          className: "rd-input",
          value,
          placeholder: options.placeholder ?? "",
          disabled: options.disabled ?? false,
          list: options.list ?? void 0,
          "data-role": options.role ?? void 0,
          "data-settings": options.dataSettings ?? void 0,
          onChange: (event) => onChange(event.target.value)
        })
      ]);
      const selectField = ({ value, onChange, label, key, options, placeholder, dataSettings, title = "", optionName, optionEntries, required, disabled }) => h("label", { key, className: "rd-field", title }, [
        h("span", { key: "label", className: "rd-field-label" }, label),
        h("select", {
          key: "select",
          className: "rd-input",
          value,
          required,
          disabled,
          "data-settings": dataSettings ?? void 0,
          onChange: (event) => onChange(event.target.value)
        }, [
          optionEntries || key === "sdk-type" ? null : h("option", { key: "__empty", value: "" }, placeholder ?? "请选择"),
          ...(optionEntries ?? options.map((option) => ({ value: option, label: (typeof optionName === "function" ? trimmedText(optionName(option)) : "") || option }))).map((option) => h("option", { key: option.value, value: option.value }, option.label))
        ])
      ]);
      const logMemoryRange = logMemory === null || logMemory.min === null || logMemory.max === null ? null : `取值 ${logMemory.min} 到 ${logMemory.max} MiB${logMemory.default === null ? "" : `，默认 ${logMemory.default} MiB`}`;
      const logMemoryBlock = h("div", { key: "log-memory", className: "rd-settings-block rd-settings-card", "data-settings": "log-memory" }, [
        h(
          "div",
          { key: "description", className: "rd-settings-column" },
          h("div", { className: "rd-settings-title" }, LOG_MEMORY_TITLE),
          h("div", { className: "rd-settings-hint" }, `每个实例在内存里保留多少日志供向上翻页与深度搜索；保存后对之后每一次日志读取生效，不改动落盘的日志文件。${logMemoryRange ?? ""}`)
        ),
        h(
          "div",
          { key: "controls", className: "rd-settings-column" },
          corrupted === null ? null : h("div", { key: "corrupted", className: "rd-warn", "aria-disabled": "true", "data-settings": "corrupted", title: SETTINGS_CORRUPTED_TEXT }, SETTINGS_CORRUPTED_TEXT),
          h("div", { key: "row", className: "rd-field-row" }, [
            h("label", { key: "field", className: "rd-field", title: corrupted === null ? "" : SETTINGS_CORRUPTED_TEXT }, [
              h("span", { key: "label", className: "rd-field-label" }, "容量(MiB)"),
              h("input", {
                key: "input",
                className: "rd-input",
                type: "number",
                min: logMemory?.min ?? void 0,
                max: logMemory?.max ?? void 0,
                value: logMemoryText,
                disabled: busy === true || corrupted !== null || logMemory === null,
                inputMode: "numeric",
                "data-settings": "log-memory-input",
                onChange: (event) => {
                  setLogMemoryText(event.target.value);
                  setLogMemoryStatus(null);
                }
              })
            ]),
            h("button", {
              key: "save",
              type: "button",
              className: "rd-button rd-button-primary",
              disabled: busy === true || corrupted !== null || logMemory === null,
              title: corrupted === null ? "" : SETTINGS_CORRUPTED_TEXT,
              "data-settings": "log-memory-save",
              onClick: () => void saveLogMemory()
            }, toolIcon("save"), "保存容量")
          ]),
          logMemoryStatus === null ? null : h("div", {
            key: "status",
            className: logMemoryStatus.ok === true ? "rd-settings-hint" : "rd-warn",
            "data-settings": logMemoryStatus.ok === true ? "log-memory-saved" : "log-memory-error"
          }, logMemoryStatus.text)
        )
      ]);
      const targetRow = (item) => {
        const expanded = targetEditorOpen && targetDraft.base?.targetId === item.targetId;
        return h("li", { key: item.targetId }, environmentRow(h, {
          ...targetDetails(item, dockerServers, windowsHost),
          icon: toolIcon(item.type === "wsl-bare" ? "console" : "sdks"),
          "data-target-id": item.targetId,
          disabled: busy || corrupted !== null,
          expanded,
          current: expanded || highlightedTargetId === item.targetId,
          editorId: "rd-target-editor",
          onClick: (event) => openTargetEditor(event.currentTarget, item)
        }));
      };
      const visibleGroups = ENVIRONMENT_GROUPS.filter((group) => windowsHost || group.id !== "wsl");
      const activeGroup = visibleGroups.find((group) => group.id === environmentTab) ?? visibleGroups[0];
      const remoteMode = activeGroup.id === "remote";
      const groupTypeOptions = (group) => targetTypeOptions.filter((type) => group.types.includes(type));
      const freshTargetDraft = (group = activeGroup) => {
        const types2 = groupTypeOptions(group);
        const type = types2.includes(targetDraft.type) ? targetDraft.type : types2[0] ?? DOCKER_TARGET_TYPE;
        const serverId = type === DOCKER_TARGET_TYPE && dockerServers.some((item) => item.serverId === "local") ? "local" : "";
        return { ...EMPTY_DRAFT, type, serverId };
      };
      const openTargetEditor = (opener, base) => {
        targetOpenerRef.current = opener;
        setTargetDraft(base ? editTargetDraft(base, dockerServers) : freshTargetDraft());
        setTargetFormError(null);
        setHighlightedTargetId(null);
        setTargetFocusTick((previous) => previous + 1);
        setTargetEditorOpen(true);
      };
      const closeTargetEditor = () => {
        setTargetEditorOpen(false);
        setTargetFormError(null);
        setHighlightedTargetId(null);
        setTargetDraft(freshTargetDraft());
      };
      const switchGroup = (group) => {
        if (group.id === activeGroup.id) return;
        setEnvironmentTab(group.id);
        const typesOfGroup = groupTypeOptions(group);
        if (targetDraft.base) {
          setTargetDraft(freshTargetDraft(group));
        } else if (typesOfGroup.length > 0 && typesOfGroup.includes(targetDraft.type) === false) {
          const nextType = typesOfGroup[0];
          const serverId = nextType === "ssh" ? ["local", "wslc"].includes(targetDraft.serverId) ? "" : targetDraft.serverId : targetDraft.serverId === "" && nextType === DOCKER_TARGET_TYPE && dockerServers.some((item) => item.serverId === "local") ? "local" : targetDraft.serverId;
          setTargetDraft({ ...targetDraft, type: nextType, serverId, distro: "" });
        }
        setHighlightedTargetId(null);
        setTargetFormError(null);
        targetOpenerRef.current = null;
        dockerManagerOpenerRef.current = null;
        setTargetEditorOpen(false);
        setDockerManagerOpen(false);
      };
      const activeRows = targets.filter((item) => activeGroup.types.includes(item.type));
      const serverManager = (managerDirect) => h(DockerServers, {
        key: "servers",
        direct: managerDirect,
        servers: dockerServers,
        selectedId: targetDraft.serverId,
        onClose: () => {
          if (managerDirect === false) setDockerManagerOpen(false);
        },
        onChanged: (servers, serverId) => {
          setDockerServers(servers);
          setDockerServersLoaded(true);
          if (managerDirect === false) setTargetDraft((previous) => ({ ...previous, serverId: serverId ?? previous.serverId }));
          void readTargets().catch(() => {
          });
        }
      });
      const groupTabs = h(
        "div",
        { key: "group-tabs", className: "rd-settings-subtabs", role: "tablist", "aria-label": "运行环境分组" },
        visibleGroups.map((group, index) => h("button", {
          key: group.id,
          type: "button",
          role: "tab",
          className: "rd-settings-subtab",
          id: `rd-target-tab-${group.id}`,
          "aria-controls": "rd-target-group",
          "aria-selected": group.id === activeGroup.id,
          tabIndex: group.id === activeGroup.id ? 0 : -1,
          "data-settings": `target-tab-${group.id}`,
          onClick: () => switchGroup(group),
          onKeyDown: (event) => navigate(event, index, visibleGroups, switchGroup)
        }, group.title))
      );
      const targetRows = activeRows.length === 0 ? h("div", { key: "targets-empty", className: "rd-empty" }, `还没有${activeGroup.title}`) : h("ul", { key: "targets", className: "rd-settings-list rd-server-list" }, activeRows.map(targetRow));
      const targetFields = wslDocker ? ["serverId", ...TARGET_FIELDS["docker-wsl"]] : TARGET_FIELDS[targetDraft.type] ?? [];
      const newTargetForm = h("div", { key: "new-target", className: "rd-new-target" }, [
        h("div", { key: "row-1", className: "rd-field-row" }, [
          textField(targetDraft.name, (value) => {
            setTargetDraft({ ...targetDraft, name: value });
            setHighlightedTargetId(null);
          }, "名称", "name", { placeholder: "可选", dataSettings: "target-name", disabled: busy })
        ]),
        h(
          "div",
          { key: "row-2", className: "rd-field-row" },
          targetFields.map((key) => {
            const label = TARGET_FIELD_LABELS[key] ?? key;
            const placeholder = FIELD_PLACEHOLDERS[key] ?? "";
            const setValue = (value) => {
              setTargetDraft({ ...targetDraft, [key]: value });
              setHighlightedTargetId(null);
            };
            if (key === "distro") {
              const candidates = environments?.wsl?.distros ?? [];
              const options = selectionOptions2(candidates, targetDraft.distro);
              if (!wslDocker && candidates.length === 0) return textField(targetDraft.distro, setValue, label, key, { placeholder: "没有可用发行版", dataSettings: "target-distro", disabled: busy });
              return selectField({
                value: targetDraft.distro,
                onChange: setValue,
                label: wslDocker ? `${label}（必选）` : label,
                required: wslDocker,
                disabled: busy,
                key,
                options,
                placeholder: options.length ? placeholder : environments === null ? "读取中…" : "没有可用发行版",
                dataSettings: "target-distro"
              });
            }
            if (key === "serverId") {
              const options = dockerServerOptions(dockerServers, targetDraft.serverId).filter((id) => !WINDOWS_ENGINES.some((engine) => engine.serverId === id && (windowsHost || id !== "local")));
              const labels = new Map(dockerServers.map((item) => [item.serverId, dockerServerLabelOf(item)]));
              return h("div", { key, className: "rd-field-row", "data-settings": "docker-server-row" }, [
                h("label", { key: "field", className: "rd-field" }, [
                  h("span", { key: "label", className: "rd-field-label" }, label),
                  h("select", {
                    key: "select",
                    className: "rd-input",
                    value: targetDraft.serverId,
                    disabled: busy || !windowsHost && dockerServersBusy,
                    "data-settings": "target-serverId",
                    onChange: (event) => setTargetDraft({ ...targetDraft, serverId: event.target.value, distro: "" })
                  }, [
                    h("option", { key: "__empty", value: "" }, targetDraft.base?.type === "docker-remote" && !targetDraft.serverId && dockerServersLoaded && !dockerServersBusy && !dockerServersError ? "原连接不可用，请重选容器引擎" : placeholder),
                    ...windowsHost ? WINDOWS_ENGINES.map(({ serverId, label: label2 }) => h("option", { key: serverId, value: serverId }, label2)) : [],
                    ...options.map((item) => h("option", { key: item, value: item }, labels.get(item) ?? item))
                  ])
                ]),
                h("button", {
                  key: "manage",
                  type: "button",
                  className: "rd-button",
                  disabled: busy || dockerServersBusy || !dockerServersLoaded || dockerServersError !== null,
                  "data-settings": "docker-servers-manage",
                  hidden: !!localEngine && localEngine.serverId !== "local",
                  onClick: (event) => {
                    dockerManagerOpenerRef.current = event.currentTarget;
                    setDockerManagerOpen(true);
                  }
                }, "管理服务器")
              ]);
            }
            return textField(
              targetDraft[key],
              setValue,
              label,
              key,
              { placeholder, dataSettings: `target-${key}`, disabled: busy }
            );
          })
        ),
        wslDocker && environments && !environments.wsl?.distros?.length ? h(
          "div",
          { key: "distros-empty", className: "rd-field-row" },
          h("span", { className: "rd-settings-hint", role: "alert" }, environments.wsl?.reason || "请检查 WSL 是否已安装发行版"),
          h("button", { type: "button", className: "rd-button", onClick: () => setEnvironments(null) }, "重新读取发行版")
        ) : null,
        localEngine ? h(EngineTest, {
          key: `${localEngine.type}:${targetDraft.distro}:${targetFocusTick}:${targetEditorOpen}`,
          engine: localEngine,
          distro: targetDraft.distro
        }) : null,
        (() => {
          const duplicate = targetDuplicateOf(targets, targetDraft);
          if (duplicate === null) return null;
          return h(
            "div",
            { key: "duplicate", className: "rd-warn", role: "alert", "data-settings": "target-duplicate" },
            `已存在相同的目标：${duplicate.name ?? duplicate.targetId}`
          );
        })(),
        targetFormError === null ? null : h("div", { key: "target-error", className: "rd-warn", role: "alert", "data-settings": "target-form-error" }, targetFormError),
        pendingTargetDelete && pendingTargetDelete === targetDraft.base ? confirmEnvironmentRemoval(h, {
          prefix: "target",
          kind: "运行环境",
          name: targetLabelOf(pendingTargetDelete, dockerServers, windowsHost),
          cancel: () => setPendingTargetDelete(null),
          confirm: () => void removeTarget()
        }) : h("div", { key: "actions", className: "rd-server-actions" }, [
          targetDraft.base && h("button", {
            key: "remove",
            type: "button",
            className: "rd-button rd-delete",
            disabled: busy || corrupted !== null,
            "data-settings": "target-remove",
            onClick: () => setPendingTargetDelete(targetDraft.base)
          }, toolIcon("trash"), "删除"),
          h("button", {
            key: "cancel",
            type: "button",
            className: "rd-button",
            disabled: busy,
            "data-settings": "target-cancel",
            onClick: () => closeTargetEditor()
          }, "取消"),
          h("button", {
            key: "create",
            type: "button",
            className: "rd-button rd-button-primary",
            disabled: busy || corrupted !== null,
            onClick: () => {
              setHighlightedTargetId(null);
              void saveTarget();
            }
          }, toolIcon(targetDraft.base ? "save" : "add"), targetDraft.base ? "保存目标" : "新建目标")
        ])
      ]);
      const openNewSdk = (opener = globalThis.document?.activeElement ?? null) => {
        sdkOpenerRef.current = opener;
        manualBins.current.clear();
        setSdkDraft((previous) => ({ ...previous, base: null, id: "", label: "", bin: "" }));
        setSdkFormError(null);
        setSdkFocusTick((previous) => previous + 1);
        setSdkEditorOpen(true);
      };
      const openEditSdk = (item, opener = globalThis.document?.activeElement ?? null) => {
        sdkOpenerRef.current = opener;
        manualBins.current.clear();
        setSdkDraft({ ...sdkDraftOf(item), base: sdkBaseOf(item) });
        setSdkFormError(null);
        setSdkFocusTick((previous) => previous + 1);
        setSdkEditorOpen(true);
      };
      const closeSdkEditor = () => {
        setSdkEditorOpen(false);
        setSdkFormError(null);
        setPendingSdkDelete(null);
        setHighlightedTargetId(null);
      };
      const sdkDisabled = busy || loadFailed || corrupted !== null;
      const sdkRows = sdks.length === 0 ? h("div", { key: "sdks", className: "rd-empty" }, "还没有 SDK 条目") : h(
        "ul",
        { key: "sdks", className: "rd-settings-list" },
        sdks.map((item) => h("li", {
          key: item.id,
          className: "rd-settings-item",
          "aria-current": sdkEditorOpen && sdkDraft.id === item.id ? "true" : void 0
        }, [
          h("span", { key: "label", className: "rd-sdk-instance-name", title: item.id }, item.label || item.id),
          h("span", { key: "name", className: "rd-settings-name", title: item.bin }, sdkRowLabelOf({
            envLabel: sdkEnvironmentLabelOf(item.targetId, targets, dockerServers, windowsHost).label,
            typeLabel: sdkTypeLabelOf(item.type, sdkProfiles ?? []),
            bin: item.bin
          })),
          item.isDefault ? h("span", { key: "default", className: "rd-settings-tag" }, "默认") : null,
          sdkTest?.item === item ? h("span", { key: "state", className: sdkTest.failed ? "rd-warn" : "rd-settings-hint", role: "status", "data-settings": "sdk-version" }, sdkTest.text) : !item.available ? h("span", { key: "state", className: "rd-warn" }, "请检查安装目录或运行环境") : null,
          h("div", { key: "actions", className: "rd-row__actions" }, [
            sdkProfiles?.some((profile) => profile.id === item.type && profile.version) ? h("button", {
              key: "version",
              type: "button",
              className: "rd-button",
              disabled: sdkDisabled,
              "aria-label": `检测 ${item.label} 版本`,
              onClick: () => void testSdk(item)
            }, "检测版本") : null,
            h("button", {
              key: "edit",
              type: "button",
              className: "rd-button",
              disabled: sdkDisabled,
              "aria-label": `编辑 SDK ${item.label}`,
              "aria-expanded": sdkEditorOpen && sdkDraft.id === item.id ? "true" : "false",
              "aria-controls": "rd-sdk-editor",
              onClick: (event) => openEditSdk(item, event.currentTarget)
            }, "编辑"),
            item.isDefault ? null : h("button", {
              key: "default-action",
              type: "button",
              className: "rd-button rd-icon-button",
              title: `将 ${item.label} 设为默认`,
              "aria-label": `将 ${item.label} 设为默认`,
              disabled: sdkDisabled,
              onClick: () => void makeDefaultSdk(item)
            }, toolIcon("star")),
            h("button", {
              key: "remove",
              type: "button",
              className: "rd-button rd-icon-button rd-delete",
              title: `删除 SDK ${item.label}`,
              "aria-label": `删除 SDK ${item.label}`,
              disabled: sdkDisabled,
              onClick: () => void removeSdk(item)
            }, toolIcon("trash"))
          ])
        ]))
      );
      const newSdkForm = h("div", { key: "new-sdk", className: "rd-new-target" }, [
        h("div", { key: "row-1", className: "rd-field-row" }, [
          textField(sdkDraft.label, (value) => setSdkDraft({ ...sdkDraft, label: value }), "显示名称", "sdk-label", { placeholder: "如 JDK 21，留空使用类型名称", dataSettings: "sdk-label" }),
          selectField({
            value: sdkDraft.type,
            onChange: (type) => {
              if (sdkDraft.type !== type) setSdkDraft({ ...sdkDraft, type, bin: manualBins.current.get(type) ?? "" });
            },
            label: "类型",
            key: "sdk-type",
            options: sdkTypeOptions(sdks, sdkDraft.type, sdkProfiles ?? []),
            optionName: (id) => sdkTypeLabelOf(id, sdkProfiles ?? []),
            placeholder: GENERIC_SDK_TYPE_LABEL,
            dataSettings: "sdk-type"
          })
        ]),
        h("div", { key: "row-2", className: "rd-field-row" }, [
          selectField({
            value: sdkDraft.targetId,
            onChange: (targetId) => {
              if (sdkDraft.targetId === targetId) return;
              manualBins.current.clear();
              setSdkDetect(null);
              setSdkDraft({ ...sdkDraft, targetId, bin: "" });
            },
            label: "所属运行环境",
            key: "sdk-targetId",
            optionEntries: sdkEnvironmentOptions({ targets, dockerServers, targetId: sdkDraft.targetId, windowsHost }),
            placeholder: LOCAL_ENV_LABEL,
            dataSettings: "sdk-targetId"
          }),
          textField(sdkDraft.bin, (value) => {
            manualBins.current.set(sdkDraft.type, value);
            setSdkDraft({ ...sdkDraft, bin: value });
          }, "bin 目录", "sdk-bin", { placeholder: windowsHost && !sdkDraft.targetId ? "如 C:/Program Files/Java/jdk-21/bin" : "如 /usr/local/bin", dataSettings: "sdk-bin", list: "rd-sdk-bin-candidates" }),
          h(
            "datalist",
            { key: "candidates", id: "rd-sdk-bin-candidates" },
            (sdkDetect?.type === sdkDraft.type ? sdkDetect.items : []).map((item) => h("option", { key: item.binDir, value: item.binDir }))
          ),
          sdkDetect?.type === sdkDraft.type && sdkDetect.pending ? h("span", { key: "detect", className: "rd-settings-hint", role: "status", "data-settings": "sdk-detect" }, "正在探测本机 SDK…") : sdkDetect?.type === sdkDraft.type && sdkDetect.items.length > 0 ? h("span", { key: "detect", className: "rd-settings-hint", role: "status", "data-settings": "sdk-detect" }, `已探测到本机 ${sdkDetect.items.length} 个安装，可下拉选择或手动输入`) : sdkDetect?.type === sdkDraft.type && sdkDraft.type !== GENERIC_SDK_TYPE ? h("span", { key: "detect", className: "rd-settings-hint", role: "status", "data-settings": "sdk-detect" }, "没有探测到本机安装，可手动输入 bin 目录") : null
        ]),
        sdkFormError === null ? null : h("div", { key: "sdk-error", className: "rd-warn", role: "alert", "data-settings": "sdk-form-error" }, sdkFormError),
        h("div", { key: "row-3", className: "rd-field-row rd-settings-editor__actions" }, [
          h("button", {
            key: "cancel",
            type: "button",
            className: "rd-button",
            disabled: busy,
            "data-settings": "sdk-cancel",
            onClick: closeSdkEditor
          }, "取消"),
          h("button", {
            key: "save",
            type: "button",
            className: "rd-button rd-button-primary",
            disabled: sdkDisabled,
            onClick: () => void saveSdk()
          }, toolIcon("save"), "保存 SDK")
        ])
      ]);
      const sdkDeletePrompt = pendingSdkDelete === null || !sdks.includes(pendingSdkDelete.item) ? null : h(
        "div",
        {
          key: "sdk-confirm",
          className: "rd-confirm",
          role: "alertdialog",
          "aria-label": "删除 SDK",
          "data-settings": "sdk-delete-confirm",
          onKeyDown: (event) => {
            if (event.key !== "Escape" || busy || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setPendingSdkDelete(null);
          }
        },
        h("div", { className: "rd-confirm__text" }, `确认删除 SDK「${pendingSdkDelete.item.label}」？`),
        h("div", { className: "rd-confirm__note" }, "其他工作区（包括未打开的工作区）也可能引用此 SDK。删除后，相关配置将无法运行，不会自动改绑。"),
        pendingSdkDelete.references.length === 0 ? null : h(
          "ul",
          { className: "rd-confirm__note", "aria-label": "已知引用" },
          pendingSdkDelete.references.map((item) => h("li", { key: item.targetId }, item.name))
        ),
        pendingSdkDelete.error ? h("div", { className: "rd-warn", role: "alert" }, pendingSdkDelete.error) : null,
        h("div", { className: "rd-confirm__actions" }, [
          h("button", {
            key: "delete",
            type: "button",
            className: "rd-button rd-button--danger",
            disabled: sdkDisabled,
            "data-settings": "sdk-delete-force",
            onClick: () => void forceRemoveSdk()
          }, "确认删除"),
          h("button", {
            key: "cancel",
            autoFocus: true,
            type: "button",
            className: "rd-button",
            disabled: busy,
            onClick: () => setPendingSdkDelete(null)
          }, "取消")
        ])
      );
      const management = ({
        listTitle,
        listSettings,
        rows,
        count,
        actionLabel,
        actionSettings,
        onAction,
        editorTitle,
        editorSettings,
        editorId,
        editor,
        editorRef,
        editorOpen,
        onCloseEditor,
        editing = false
      }) => h(
        "div",
        { className: "rd-settings-management" },
        h("section", { key: "list", className: "rd-settings-column rd-settings-card", "data-settings": listSettings }, [
          h("div", { key: "head", className: "rd-settings-section-head" }, [
            h("div", { key: "heading", className: "rd-settings-heading" }, [
              h("h3", { key: "title", className: "rd-settings-title" }, listTitle),
              h("span", { key: "count", className: "rd-settings-count" }, `${count} 项`)
            ]),
            h("button", {
              key: "new",
              type: "button",
              className: editorOpen ? "rd-button" : "rd-button rd-button-primary",
              disabled: busy || corrupted !== null,
              "data-settings": actionSettings,
              "aria-expanded": editorOpen && !editing ? "true" : "false",
              "aria-controls": editorId,
              onClick: (event) => onAction(event.currentTarget)
            }, toolIcon("add"), actionLabel)
          ]),
          rows
        ]),
        h("section", {
          key: "editor",
          id: editorId,
          ref: editorRef,
          tabIndex: -1,
          className: "rd-settings-column rd-settings-editor",
          "data-settings": editorSettings,
          "aria-label": editorTitle,
          hidden: editorOpen === false
        }, [
          h("div", { key: "head", className: "rd-settings-editor__head" }, [
            h("h3", { key: "title", tabIndex: -1, className: "rd-settings-editor__title" }, editorTitle),
            h("button", {
              key: "close",
              type: "button",
              className: "rd-icon-button",
              title: "关闭编辑",
              "aria-label": "关闭编辑",
              disabled: busy,
              "data-settings": `${editorSettings}-close`,
              "aria-controls": editorId,
              onClick: onCloseEditor
            }, toolIcon("close"))
          ]),
          editor
        ])
      );
      const dockerManager = dockerManagerOpen === true ? h("div", { key: "docker-manager", ref: dockerManagerRef, className: "rd-settings-inline-manager", "data-settings": "docker-manager" }, [
        serverManager(false)
      ]) : null;
      const serversStatus = !dockerServersLoaded || dockerServersBusy ? h("div", { className: "rd-settings-hint", role: "status" }, "加载中…") : dockerServersError === null ? null : h(
        "div",
        { className: "rd-read-failure__actions", role: "alert", "data-settings": "docker-servers-error" },
        h("span", null, dockerServersError),
        h("button", { type: "button", className: "rd-button", onClick: loadDockerServers }, "重试")
      );
      const targetsContent = corrupted ?? h(
        "div",
        { className: "rd-settings-management" },
        groupTabs,
        h(
          "div",
          {
            className: "rd-settings-column",
            "data-settings": `target-group-${activeGroup.id}`,
            id: "rd-target-group",
            role: "tabpanel",
            "aria-labelledby": `rd-target-tab-${activeGroup.id}`
          },
          activeGroup.id === "wsl" ? null : serversStatus,
          remoteMode ? serversStatus === null && h("div", { "data-settings": "ssh-connections-page" }, serverManager(true)) : management({
            listTitle: "运行环境",
            listSettings: "target-list",
            rows: targetRows,
            count: activeRows.length,
            actionLabel: "新建运行环境",
            actionSettings: "target-new",
            onAction: openTargetEditor,
            editing: !!targetDraft.base,
            editorTitle: `${targetDraft.base ? "编辑" : "新建"}${activeGroup.title}`,
            editorSettings: "target-editor",
            editorId: "rd-target-editor",
            editor: newTargetForm,
            editorRef: targetEditorRef,
            editorOpen: targetEditorOpen,
            onCloseEditor: closeTargetEditor
          })
        ),
        dockerManager
      );
      const tabs = [
        { id: "sdks", label: "SDK", content: h(
          "div",
          { className: "rd-settings-column" },
          corrupted === null ? management({
            listTitle: "已配置的 SDK",
            listSettings: "sdk-list",
            rows: [sdkRows, sdkDeletePrompt],
            count: sdks.length,
            actionLabel: "新建 SDK",
            actionSettings: "sdk-new",
            onAction: openNewSdk,
            editorTitle: sdkDraft.base ? "编辑 SDK" : "新建 SDK",
            editing: !!sdkDraft.base,
            editorSettings: "sdk-editor",
            editorId: "rd-sdk-editor",
            editor: newSdkForm,
            editorRef: sdkEditorRef,
            editorOpen: sdkEditorOpen,
            onCloseEditor: closeSdkEditor
          }) : [corrupted, sdkRows].filter(Boolean)
        ) },
        { id: "targets", label: "执行目标", content: targetsContent },
        // 类型定义同时供 SDK 类型候选使用，因此挂载即读取；管理入口统一放在其他设置。
        { id: "other", label: OTHER_SETTINGS_TITLE, content: [
          logMemoryBlock,
          h(
            "details",
            { key: "sdk-templates", className: "rd-settings-disclosure", "data-settings": "sdk-templates" },
            h("summary", null, "管理命令模板"),
            corrupted === null ? h(ProfilesSection, { onProfiles: setSdkProfiles, initialProfiles: sdkProfiles }) : null
          )
        ] }
      ];
      const switchTab = (id) => {
        if (id !== activeTab) setPendingSdkDelete(null);
        if (id !== activeTab && targetDraft.base) {
          targetOpenerRef.current = null;
          closeTargetEditor();
        }
        setActiveTab(id);
      };
      const navigate = (event, index, items, activate) => {
        const count = items.length;
        const next = { ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count, Home: 0, End: count - 1 }[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        activate(items[next]);
        event.currentTarget.parentElement.children[next].focus();
      };
      return h(
        "div",
        { className: "rd-settings" },
        h("h2", null, "运行看板"),
        h(
          "div",
          { className: "rd-settings-tabs", role: "tablist", "aria-label": "运行看板设置" },
          tabs.map(({ id, label }, index) => h("button", {
            key: id,
            type: "button",
            role: "tab",
            id: `rd-tab-${id}`,
            className: "rd-settings-tab",
            "aria-controls": `rd-panel-${id}`,
            "aria-selected": id === activeTab,
            tabIndex: id === activeTab ? 0 : -1,
            onClick: () => switchTab(id),
            onKeyDown: (event) => navigate(event, index, tabs, (tab) => switchTab(tab.id))
          }, toolIcon(id), label))
        ),
        error === null ? null : h("div", { className: "rd-warn", role: "alert" }, `错误: ${error}`),
        loadFailed ? storedSettingsActions(corruptedPath, {
          h,
          openInHost,
          copyText,
          copyStatus,
          setCopyStatus,
          busy,
          retry: () => void submit(corrupted ? reloadSettings : reload)
        }) : null,
        tabs.map(({ id, content }) => h("div", {
          key: id,
          id: `rd-panel-${id}`,
          role: "tabpanel",
          "aria-labelledby": `rd-tab-${id}`,
          className: "rd-settings-panel",
          hidden: activeTab !== id,
          tabIndex: 0
        }, content))
      );
    };
  }

  // src/client-list/format.js
  var IDLE_PREFIX = "idle:";
  var isIdleRunId = (runId) => typeof runId === "string" && runId.startsWith(IDLE_PREFIX);
  var deletedConfigSuffix = "（配置已删除）";
  function orphanLabelOf(record) {
    const configId = typeof record?.configId === "string" ? record.configId : "";
    const frozen = typeof record?.configLabel === "string" && record.configLabel.trim() !== "" ? record.configLabel : null;
    return `${frozen ?? configId}${deletedConfigSuffix}`;
  }
  function idleRowOf(config) {
    return {
      runId: `${IDLE_PREFIX}${config.configId}`,
      configId: config.configId,
      state: "idle",
      runSeq: 0,
      cleared: false,
      queued: false,
      queuePosition: null,
      logWriteFailed: false,
      droppedBytes: 0
    };
  }
  var listText = Object.freeze({
    showHidden: "显示全部隐藏配置",
    ephemeral: "临时",
    clearDeletedUnavailable: "已删除配置的记录尚未确认结束，暂无可清理记录",
    expand: "展开",
    collapse: "收起",
    menu: Object.freeze({
      run: "运行",
      restart: "重启",
      stop: "停止",
      forceStop: "强制停止",
      forceStopRetry: "强制停止（重试）",
      cancelQueue: "取消排队",
      interruptPrepare: "中断准备",
      cancelRestart: "取消重启",
      clear: "彻底清空日志",
      clearOnce: "清理日志",
      clearDeleted: "清理已删除配置",
      abandon: "放弃确认",
      retryCleanup: "重试清理",
      editConfig: "编辑配置",
      hide: "隐藏",
      removeEmptyGroup: "移除空分组",
      manageGroup: "移到分组",
      moveOutGroup: "移出分组",
      moveToNewGroup: "新建分组…",
      searchLog: "搜索日志",
      clearDisplay: "清空显示",
      restoreDisplay: "恢复显示",
      copyConfigId: "复制 configId",
      copyRunId: "复制 runId",
      copyPid: "复制 PID"
    }),
    newGroupPrompt: (label) => `为「${label}」新建分组`,
    newGroupName: "分组名",
    removeGroupConfirm: (name) => `移除空分组「${name}」？`,
    removeGroupUnavailable: "这个分组里还有配置，不能移除",
    clearConfirm: (label) => `彻底清空「${label}」的日志？`,
    clearOnceConfirm: (label) => `清理「${label}」的日志？`,
    clearOnceWarning: "临时任务和原始日志文件将同时删除，不可恢复。",
    // 第 3 节:清理同时删日志文件,二次确认要写明不可恢复;没通过过清空点的那一档多一句
    clearConfirmLogFile: "运行记录和原始日志文件将被删除，不可恢复。",
    clearConfirmPrevious: "该文件是上一轮运行留下的内容",
    clearDeletedConfirm: (count) => `清理当前工作区中 ${count} 条已删除配置的运行记录？`,
    clearDeletedTitle: (count) => `清理当前工作区中 ${count} 条已删除配置的记录和日志`,
    clearDeletedRemaining: (count) => `另有 ${count} 条已删除配置的记录尚未确认结束，不会被清理。`,
    clearDeletedBusy: "正在处理",
    clearDeletedSwitched: "工作区已切换，请重新选择要清理的已删除配置",
    clearDeletedStateChanged: "已删除配置的状态已变化，未执行清理，请重新选择要清理的记录",
    batchAbandon: "批量放弃",
    batchAbandonConfirm: (count) => `批量放弃停止未确认的任务（可选 ${count} 个）？`,
    batchAbandonNote: "只放弃勾选的任务；未勾选的任务不受影响。",
    batchAbandonWarning: "看板会将所选任务记为异常退出，不会终止原进程。请先核实进程状态，避免重复启动。",
    batchAbandonSwitched: "工作区已切换，请重新选择要批量放弃的任务",
    // 第 2 节:写盘失败时该次操作回滚,列表区显示「本次操作已撤销」和原因
    undo: (reason) => `本次操作已撤销：${reason}`
  });
  var UNDO_REASON_TEXT = Object.freeze({
    network: "网络连接失败，请重新加载工作区确认结果",
    "config/externally-modified": "配置文件已被外部修改，请重新加载工作区",
    "config/corrupted": "配置文件损坏",
    "config/conflict": "配置文件已被外部修改，请重新加载工作区",
    "workspace/unavailable": "工作区目录不可访问"
  });
  function undoTextOf(result) {
    const code = typeof result?.code === "string" ? result.code : null;
    if (code === "config/invalid" && result?.parameter === "taskLabel" || result?.reason === "taskLabel-mismatch") {
      return "补充文件里的 taskLabel 与任务文件对不上，请重新加载工作区后重试";
    }
    const known = code === null ? null : UNDO_REASON_TEXT[code] ?? null;
    if (known !== null) return known;
    const reason = typeof result?.reason === "string" && result.reason !== "" ? result.reason : null;
    return reason ?? "配置文件写入失败";
  }
  function cleanupFailureReason(result) {
    let reason = null;
    if (result?.code === "network") reason = "网络连接失败，请重新加载工作区确认结果";
    else if (result?.code === "http") reason = `服务端返回 HTTP ${result.status}`;
    else if (result?.code === "store/corrupted") reason = "运行记录文件损坏";
    else if (result?.code === "config/corrupted") reason = "配置读取损坏";
    else if (result?.code === "state/read-failed") reason = "工作区状态读取失败，请重新加载后再试";
    else if (result?.reason === "log-remove-failed") reason = "原始日志文件删除失败";
    else if (result?.reason === "write-failed") reason = "运行记录文件写入失败";
    else if (result?.reason === "not-clearable") reason = "记录状态已变化，不能清理";
    else if (typeof result?.reason === "string" && result.reason !== "") reason = result.reason;
    else if (typeof result?.code === "string" && result.code !== "") reason = result.code;
    return reason ?? "未知原因";
  }
  function clearDeletedFailureText({ cleared = 0, failed = 0, result = null }) {
    const reason = cleanupFailureReason(result);
    return cleared > 0 ? `已清理 ${cleared} 条已删除配置的记录，${failed} 条清理失败（${reason}）。` : `清理已删除配置失败：${failed} 条未清理（${reason}）。`;
  }
  function abandonFailureReason(result) {
    if (result?.code === "network") return "网络连接失败，请重新加载工作区确认结果";
    if (result?.code === "http") return `服务端返回 HTTP ${result.status}`;
    if (result?.code === "store/corrupted") return "运行记录文件损坏";
    if (result?.code === "run/not-found") return "任务记录已不存在";
    if (result?.reason === "not-unconfirmed-live") return "任务状态已变化，不能再放弃";
    if (result?.reason === "abandon-in-progress") return "该任务已有放弃操作正在进行";
    if (result?.reason === "log-unreadable") return "原始日志文件不可用";
    if (typeof result?.reason === "string" && result.reason !== "") return result.reason;
    if (typeof result?.code === "string" && result.code !== "") return result.code;
    return "未知原因";
  }
  function batchAbandonResultText({ abandoned = 0, failed = 0, result = null }) {
    const reason = abandonFailureReason(result);
    if (failed === 0) return `已放弃 ${abandoned} 个任务的停止确认。`;
    if (abandoned > 0) return `已放弃 ${abandoned} 个任务，${failed} 个失败（${reason}）。`;
    return `批量放弃失败：${failed} 个任务未处理（${reason}）。`;
  }
  var BADGE_WORD = Object.freeze({ 准备中: "准备中", 运行中: "运行中", 已停止: "已停止" });
  var BADGE_CLASS_OF = Object.freeze({
    准备中: "rd-badge--preparing",
    运行中: "rd-badge--running",
    已停止: "rd-badge--stopped"
  });
  var NORMAL_STOP_BADGE_CLASS = "rd-badge--normal-stop";
  function badgeClassOfRun(state) {
    let badge = null;
    try {
      badge = badgeOf(state);
    } catch {
      return "";
    }
    const base = BADGE_CLASS_OF[badge] ?? "";
    return base !== "" && isNormalStop(state) === true ? `${base} ${NORMAL_STOP_BADGE_CLASS}` : base;
  }
  function badgeTextOfRun(state) {
    if (state === "stop-unconfirmed-live") return auxiliaryMarkOf(state);
    let badge = null;
    try {
      badge = badgeOf(state);
    } catch {
      return null;
    }
    const word = BADGE_WORD[badge] ?? null;
    if (word === null) return null;
    const aux = auxiliaryMarkOf(state);
    return aux === null ? word : `${word}（${aux}）`;
  }
  var FAILURE_TEXT = Object.freeze({
    "failed-build": "准备命令失败",
    "failed-beforeRun": "运行前检查或准备命令失败",
    "failed-spawn": "主命令没能被拉起",
    "failed-exit": "异常退出"
  });
  var failureTitleOf = (state) => state !== void 0 && state !== null && hasFailureMark(state) ? FAILURE_TEXT[state] ?? "运行失败" : null;
  function pathSegments(path) {
    if (typeof path !== "string" || path.trim() === "") return [];
    return path.replace(/\\/g, "/").split("/").filter((segment) => segment !== "" && /^[A-Za-z]:$/.test(segment) === false);
  }
  function otherWorkspaceSuffixes(workspaces) {
    const groups = /* @__PURE__ */ new Map();
    for (const workspace of workspaces ?? []) {
      const name = workspace?.name ?? "";
      if (groups.has(name) === false) groups.set(name, []);
      groups.get(name).push(workspace);
    }
    const out = /* @__PURE__ */ new Map();
    for (const items of groups.values()) {
      if (items.length < 2) continue;
      const remainders = items.map((item) => pathSegments(item.path).slice(0, -1));
      const depth = Math.max(0, ...remainders.map((segments) => segments.length));
      for (let take = 1; take <= depth; take += 1) {
        const suffixes = remainders.map((segments) => segments.slice(Math.max(0, segments.length - take)).join("/"));
        if (new Set(suffixes).size === remainders.length) {
          items.forEach((item, index) => out.set(item.path, suffixes[index] || item.path));
          break;
        }
      }
      if (!out.has(items[0].path)) {
        for (const item of items) out.set(item.path, item.path);
      }
    }
    return out;
  }
  function otherWorkspaceNameOf(workspace) {
    const title = typeof workspace?.title === "string" && workspace.title.trim() !== "" ? workspace.title.trim() : null;
    if (title !== null) return title;
    const segments = pathSegments(workspace?.path);
    return segments.length === 0 ? String(workspace?.path ?? "") : segments[segments.length - 1];
  }

  // src/client-list/visibility.js
  var ANOMALY = Object.freeze({
    NONE: "none",
    STORE_CORRUPTED: "store-corrupted",
    CONFIG_CORRUPTED: "config-corrupted",
    TARGET_UNREACHABLE: "target-unreachable",
    NOT_WRITABLE: "not-writable"
  });
  var NOT_WRITABLE_STATES = Object.freeze([
    ANOMALY.CONFIG_CORRUPTED,
    ANOMALY.TARGET_UNREACHABLE,
    ANOMALY.NOT_WRITABLE
  ]);
  var blocksConfigRows = (anomaly) => anomaly === ANOMALY.CONFIG_CORRUPTED;
  var isNotWritable = (anomaly) => NOT_WRITABLE_STATES.includes(anomaly);
  function configRowVisibility({ record, config, showHidden = false, retained = null }) {
    const hidden = config === null || config === void 0 ? retained?.hidden === true : config.hidden === true;
    if (record === null || record === void 0) {
      if (hidden === false) return { show: true, reason: "no-record", hidden };
      return showHidden ? { show: true, reason: "no-record-shown-hidden", hidden } : { show: false, reason: "hidden", hidden };
    }
    if (isConfirmedTerminal(record.state) === false) return { show: true, reason: "active", hidden };
    if (hidden === false) return { show: true, reason: "terminal", hidden };
    return showHidden ? { show: true, reason: "terminal-shown-hidden", hidden } : { show: false, reason: "hidden-terminal", hidden };
  }
  function blocksRow({ record, anomaly }) {
    if (blocksConfigRows(anomaly) === false) return false;
    if (record === null || record === void 0) return true;
    return isConfirmedTerminal(record.state) === true;
  }

  // src/model/readout.js
  var isObject3 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  var text = (value) => typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  var list = (value) => Array.isArray(value) ? value : [];
  function storeCorruptedOf(body) {
    if (isObject3(body) === false) return null;
    if (body.ok !== false) return null;
    if (body.code !== "store/corrupted") return null;
    const store = text(body.store) ?? "runs";
    if (store !== "runs") return null;
    return text(body.path) ?? "";
  }
  function readRunsResponse(body, hint = {}) {
    const storePath = storeCorruptedOf(body);
    if (storePath !== null) {
      return { ok: false, corrupted: true, storePath, reason: "store/corrupted", runs: null };
    }
    if (isObject3(body) === false) return { ok: false, corrupted: false, reason: "shape", storePath: null, runs: null };
    if (body.ok !== true) return { ok: false, corrupted: false, reason: text(body.reason) ?? text(body.code) ?? "unknown", storePath: null, runs: null };
    const rows = body.runs ?? body.records;
    if (Array.isArray(rows) === false) return { ok: false, corrupted: false, reason: "shape", storePath: null, runs: null };
    const remote = new Set(Array.isArray(body.remoteLogRunIds) ? body.remoteLogRunIds : []);
    const runs = rows.filter((row) => isObject3(row) && text(row.runId) !== null);
    const dropped = Number.isSafeInteger(body.droppedCount) && body.droppedCount > 0 ? body.droppedCount : 0;
    const preparing = preparingOf(body.preparing);
    return {
      ok: true,
      corrupted: false,
      storePath: null,
      workspaceId: text(hint.workspaceId),
      runs: runs.map((row) => {
        const record = remote.has(row.runId) ? { ...row, remoteLog: true } : row;
        return preparing?.runId === row.runId ? { ...record, preparing } : record;
      }),
      droppedCount: dropped + (rows.length - runs.length),
      preparing
    };
  }
  function preparingOf(raw) {
    if (isObject3(raw) === false) return null;
    const runId = text(raw.runId);
    const configId = text(raw.configId);
    const phase = text(raw.phase);
    if (runId === null || configId === null || phase === null) return null;
    const elapsedMs = Number.isFinite(raw.elapsedMs) && raw.elapsedMs >= 0 ? raw.elapsedMs : 0;
    return {
      runId,
      configId,
      workspace: text(raw.workspace),
      label: text(raw.label) ?? configId,
      phase,
      elapsedMs
    };
  }
  function workspaceIdentityOf(raw) {
    if (isObject3(raw) === false) return null;
    const id = text(raw.workspaceId) ?? text(raw.id);
    if (id === null) return null;
    const path = text(raw.path) ?? text(raw.root) ?? text(raw.title);
    if (path === null) return null;
    return { id, path, title: text(raw.title) ?? path };
  }
  function readScanResponse(body, hint = {}) {
    const storePath = storeCorruptedOf(body);
    const empty = { workspace: null, identityMissing: true, configs: [], groups: [], runs: [], notes: [], unownedTasks: [] };
    if (storePath !== null) return { ok: false, corrupted: true, storePath, reason: "store/corrupted", ...empty };
    if (isObject3(body) === false) return { ok: false, corrupted: false, reason: "shape", ...empty };
    if (body.ok !== true) {
      const code = text(body.code);
      const corrupted = code === "config/corrupted";
      return {
        ok: false,
        corrupted,
        reason: text(body.reason) ?? code ?? "unknown",
        detail: text(body.detail) ?? null,
        settingsCorrupted: body.settingsCorrupted === true,
        // 复制入口只用后端带出的路径，不根据已加载的旧工作区猜测。
        paths: corrupted ? {
          workspace: text(body.workspace) ?? null,
          tasks: text(body.tasksPath) ?? null,
          supplement: text(body.supplementPath) ?? null
        } : null,
        ...empty
      };
    }
    const identity = identityFromScan(body, hint);
    return {
      ok: true,
      corrupted: false,
      reason: null,
      workspace: identity,
      identityMissing: identity === null,
      configs: list(body.configs).filter((config) => isObject3(config) && text(config.configId) !== null),
      groups: list(body.groups).filter((group) => isObject3(group) && text(group.name) !== null),
      runs: list(body.runs).filter((row) => isObject3(row) && text(row.runId) !== null),
      // 对账提示与未归属任务:详情区第 5 项用(面板 /scan 带出,Agent scan 不带)
      notes: list(body.notes).filter((note) => isObject3(note)),
      unownedTasks: list(body.unownedTasks).filter((item) => typeof item === "string"),
      revision: body.revision ?? null,
      // `.vscode` 可读不可写:置灰态(不是损坏);缺省按可写
      writable: body.writable !== false,
      settingsCorrupted: body.settingsCorrupted === true
    };
  }
  function identityFromScan(body, hint) {
    const raw = body.workspace;
    if (isObject3(raw) === true) return workspaceIdentityOf(raw);
    const path = text(raw);
    const id = text(hint.workspaceId);
    if (path === null || id === null) return null;
    return { id, path, title: text(hint.title) ?? path };
  }
  function recordWorkspaceOf(record) {
    if (isObject3(record) === false) return null;
    return text(record.workspace);
  }
  var recordsInWorkspace = (runs, workspacePath) => workspacePath === null ? [] : (runs ?? []).filter((record) => recordWorkspaceOf(record) === workspacePath);
  function applyRunFrame(runs, frame) {
    if (isObject3(frame) === false) return runs;
    const runId = text(frame.runId);
    if (runId === null) return runs;
    const runSeq = Number.isInteger(frame.runSeq) && frame.runSeq > 0 ? frame.runSeq : null;
    if (runSeq === null) return runs;
    if (frame.kind === "state") {
      const record = { ...frame, runId, runSeq };
      delete record.kind;
      if ("preparing" in record) {
        const holder = preparingOf(record.preparing);
        record.preparing = holder?.runId === runId ? holder : null;
      }
      const index = runs.findIndex((row) => row.runId === runId);
      if (Number.isInteger(runs[index]?.runSeq) && runs[index].runSeq > runSeq) return runs;
      const next = record.preparing ? runs.map((row) => row.preparing && row.runId !== runId ? { ...row, preparing: null } : row) : [...runs];
      if (index === -1) {
        const remaining = record.workspace && record.configId ? next.filter((row) => row.workspace !== record.workspace || row.configId !== record.configId) : next;
        return [...remaining, { ...record, logOriginUnknown: true }];
      }
      const prior = runs[index];
      const changed = prior.runSeq !== runSeq || record.state !== void 0 && prior.state !== record.state;
      const details = changed ? { failureStage: null, failureDetail: null, exitCode: null } : null;
      if (changed && prior.preparing && !record.preparing) record.preparing = null;
      next[index] = prior.runSeq === runSeq ? { ...prior, ...details, ...record } : { ...prior, ...details, ...record, remoteLog: false, logPath: null, logOriginUnknown: true };
      return next;
    }
    if (frame.kind === "end") {
      const index = runs.findIndex((row) => row.runId === runId);
      if (index === -1) {
        if (frame.reason !== "cleared") return runs;
        const owner = runs.find((row) => row.archiveRunId === runId || row.previous?.runId === runId && row.previous.runSeq === runSeq);
        if (!owner) return runs;
        return runs.map((row) => row === owner ? { ...row, previous: null, archiveRunId: null } : row);
      }
      if (Number.isInteger(runs[index].runSeq) && runs[index].runSeq !== runSeq) return runs;
      const reason = text(frame.reason) ?? "";
      const recordGone = reason === "cleared" || reason === "cancelled" || reason === "interrupted";
      if (recordGone === false) return runs;
      return runs.filter((row) => row.runId !== runId);
    }
    return runs;
  }

  // src/model/once.js
  var isOnceRunId = (id) => typeof id === "string" && id.startsWith("ai-once:");
  function onceRecord(config, workspace) {
    const record = config?.onceRun;
    return config?.ephemeral === true && isOnceRunId(config.configId) && record && record.workspace === workspace && record.runId === config.configId && record.configId === config.configId ? record : null;
  }
  function findOnce(state, id) {
    return onceRecord(state.configs.find((config) => config.configId === id), state.loaded?.path);
  }
  function applyOnceFrame(state, frame) {
    const record = findOnce(state, frame.runId);
    if (!record || record.runSeq !== frame.runSeq || frame.workspace && frame.workspace !== record.workspace) return state;
    if (frame.kind === "state" && frame.state === "running" && record.state !== "running") return state;
    const [next] = applyRunFrame([record], frame);
    if (next === record) return state;
    if (next) return {
      ...state,
      configs: state.configs.map((item) => item.onceRun === record ? { ...item, onceRun: next } : item)
    };
    const configs = state.configs.filter((item) => item.onceRun !== record);
    const groups = configs.some((item) => item.ephemeral) ? state.groups : state.groups.filter((group) => !group.ephemeral);
    return { ...state, configs, groups };
  }
  function replaceOnce(state, snapshot) {
    const configs = state.configs.filter((item) => !item.ephemeral);
    const groups = state.groups.filter((group) => !group.ephemeral);
    const tasks = snapshot.configs.filter((item) => onceRecord(item, state.loaded.path));
    const names = new Set(groups.map((group) => normalizeName(group.name)));
    const taskGroups = new Set(tasks.map((item) => normalizeName(item.group)));
    const extra = snapshot.groups.filter((group) => group.ephemeral && !names.has(normalizeName(group.name)) && taskGroups.has(normalizeName(group.name)));
    return { ...state, configs: configs.concat(tasks), groups: groups.concat(extra) };
  }
  function createOnceReads() {
    const pending = /* @__PURE__ */ new Set();
    let sequence = 0;
    let applied = 0;
    return {
      begin(workspaceId) {
        const read = { workspaceId, seq: ++sequence, frames: /* @__PURE__ */ new Map() };
        pending.add(read);
        return read;
      },
      cancel(read) {
        pending.delete(read);
      },
      note(frame) {
        for (const read of pending) read.frames.set(frame.runId, frame);
      },
      merge(read, current, next, snapshot) {
        pending.delete(read);
        if (!next.loaded || next.loaded.id !== read.workspaceId) return next;
        if (read.seq < applied && current.loaded?.id === next.loaded.id && current.loaded.path === next.loaded.path) {
          return current === next ? current : replaceOnce(next, current);
        }
        if (snapshot?.workspace !== next.loaded.path || !Array.isArray(snapshot.configs) || !Array.isArray(snapshot.groups)) return next;
        applied = read.seq;
        let result = replaceOnce(next, snapshot);
        for (const frame of read.frames.values()) result = applyOnceFrame(result, frame);
        return result;
      }
    };
  }

  // src/client-list/state.js
  function createListState() {
    return {
      // 「显示全部隐藏配置」:只管当前已加载工作区,切到另一工作区时关闭
      showHidden: false,
      // 进程内一次性任务分组的本地折叠;不写入账本
      ephemeralCollapsed: /* @__PURE__ */ new Set(),
      // 已加载工作区的用户分组折叠:只兜住「列表里出现的其他工作区」的分组,
      // 当前工作区的分组折叠走账本持久化(writeGroupCollapsed),这里只是视图态
      wsCollapsed: /* @__PURE__ */ new Map()
    };
  }
  var NOTICE_KEEP = 5;
  function packNotices(list2, { expanded = /* @__PURE__ */ new Map() } = {}) {
    return (list2 ?? []).map((item) => {
      const isOpen = expanded.get(item.key) === true;
      const shown = isOpen ? item.texts : item.texts.slice(-NOTICE_KEEP);
      return {
        key: item.key,
        items: shown,
        hiddenCount: item.texts.length - shown.length,
        expanded: isOpen
      };
    });
  }
  var selectionOf = (page) => ({ workspacePath: page.selectedWorkspacePath, runId: page.selectedRunId, configId: page.selectedConfigId });
  function nextSelection({ workspacePath, runId, configId, runs = [], configIds = /* @__PURE__ */ new Set() }) {
    const records = runs ?? [];
    if (runId !== null && runId !== void 0) {
      const still = records.find((record2) => record2.runId === runId);
      if (still !== void 0) return { workspacePath, runId, configId: recordConfigOf(still) };
    }
    if (configId === null || configId === void 0) return null;
    const record = records.find((item) => item.configId === configId) ?? null;
    if (record !== null) return { workspacePath, runId: record.runId, configId: recordConfigOf(record) };
    return configIds.has(configId) ? { workspacePath, runId: null, configId } : null;
  }
  var recordConfigOf = (record) => typeof record?.configId === "string" ? record.configId : null;
  function rejectOf({ configId, label, result }) {
    const code = typeof result?.code === "string" ? result.code : "internal";
    const reason = typeof result?.reason === "string" && result.reason !== "" ? result.reason : null;
    if (code === "config/not-found") return { configId, label, code, reason, text: "配置已不存在，现有实例不受影响。请重新加载或新建配置。" };
    if (reason === "invalid-remote-directory") return { configId, label, code, reason, text: "请填写远端绝对目录或项目内相对目录，不能使用本机盘符" };
    if (reason === "project-unavailable") return { configId, label, code, reason, text: result.detail || "项目交付失败，请检查本地文件清单和远程环境。" };
    if (code === "target/unavailable" && reason === "placeholder" && typeof result.detail === "string") {
      return { configId, label, code, reason, text: dockerServerFailureText({ reason: result.detail }) };
    }
    return { configId, label, code, reason, text: reason === null ? code : `${code}：${reason}` };
  }
  function listPlanOf({ loaded, configs = [], runs = [], anomaly = ANOMALY.NONE, list: list2, selected = null }) {
    const workspacePath = loaded?.path ?? null;
    const configIds = new Set((configs ?? []).map((config) => config.configId));
    const recordOfConfig = /* @__PURE__ */ new Map();
    const orphanRecords = [];
    const groups = /* @__PURE__ */ new Map();
    const otherCounts = { running: 0, pending: 0 };
    const selectedRunId = selected?.runId ?? null;
    const selectedConfigId = selected?.configId ?? null;
    const selectedHit = (runId) => selectedRunId !== null && selectedRunId === runId;
    const seenRunIds = /* @__PURE__ */ new Set();
    let missingCount = 0;
    for (const record of runs ?? []) {
      const runId = typeof record?.runId === "string" && record.runId !== "" ? record.runId : null;
      const configId = typeof record?.configId === "string" && record.configId !== "" ? record.configId : null;
      if (runId === null || configId === null || seenRunIds.has(runId)) {
        missingCount += 1;
        continue;
      }
      seenRunIds.add(runId);
      const owner = typeof record.workspace === "string" && record.workspace !== "" ? record.workspace : null;
      if (owner === null) {
        missingCount += 1;
        continue;
      }
      if (workspacePath !== null && owner === workspacePath) {
        if (configIds.has(configId) === false) {
          orphanRecords.push(record);
          continue;
        }
        if (recordOfConfig.has(configId)) {
          missingCount += 1;
          continue;
        }
        recordOfConfig.set(configId, record);
        continue;
      }
      const running = countsAsRunning(record.state);
      const pending = countsAsPendingConfirmation(record.state);
      const temp = !running && !pending;
      if (temp && (selected?.workspacePath !== owner || !selectedHit(runId))) continue;
      if (running) otherCounts.running += 1;
      if (pending) otherCounts.pending += 1;
      if (!groups.has(owner)) groups.set(owner, { path: owner, records: [] });
      groups.get(owner).records.push({ record, temp });
    }
    const configRows = (configs ?? []).map((config) => {
      const record = config.ephemeral === true ? onceRecord(config, workspacePath) : recordOfConfig.get(config.configId) ?? null;
      const plan = configRowVisibility({ record, config, showHidden: list2?.showHidden === true });
      const blocked = blocksRow({ record, anomaly });
      const visible = plan.show === true && blocked === false;
      const here = workspacePath !== null && selected?.workspacePath === workspacePath;
      const selectedThis = here === true && (record !== null ? selectedHit(record.runId) : selectedRunId === null && selectedConfigId !== null && selectedConfigId === config.configId);
      const temp = visible === false && selectedThis === true;
      return {
        kind: "config",
        config,
        record,
        label: config.label ?? config.name ?? String(config.configId),
        recordId: record?.runId ?? idleRowOf(config).runId,
        visible: visible === true || temp === true,
        temp,
        inGroup: typeof config.group === "string" && config.group.trim() !== "" ? config.group.trim() : null,
        collapsedAt: null
      };
    });
    const orphans = orphanRecords.map((record) => ({ record, visible: true, temp: false }));
    return { configRows, orphans, others: [...groups.values()], otherCounts, missingCount };
  }
  function orphanCleanupOf(orphans = []) {
    const clearableRunIds = [];
    let blocked = 0;
    for (const orphan of orphans) {
      const record = orphan?.record;
      if (isConfirmedTerminal(record?.state) === true && typeof record?.runId === "string") clearableRunIds.push(record.runId);
      else blocked += 1;
    }
    return { clearableRunIds, blocked, total: clearableRunIds.length + blocked };
  }

  // src/client-list/menu.js
  var REASON_TITLE = Object.freeze({
    [ANOMALY.STORE_CORRUPTED]: "运行记录文件损坏",
    [ANOMALY.CONFIG_CORRUPTED]: "配置文件损坏",
    [ANOMALY.NOT_WRITABLE]: ".vscode 目录不可写",
    [ANOMALY.TARGET_UNREACHABLE]: "工作区目录不可访问"
  });
  function anomalyOf({ storeCorrupted = false, loadFailure = null, targetUnreachable = false, notWritable = false } = {}) {
    if (storeCorrupted === true) return ANOMALY.STORE_CORRUPTED;
    const fileFailure = loadFailure !== null && loadFailure !== void 0 && (targetUnreachable !== true || String(loadFailure).startsWith("workspace/") === false);
    if (fileFailure === true) return ANOMALY.CONFIG_CORRUPTED;
    if (targetUnreachable === true) return ANOMALY.TARGET_UNREACHABLE;
    if (notWritable === true) return ANOMALY.NOT_WRITABLE;
    return ANOMALY.NONE;
  }
  var STORE_CORRUPTED_NEW_CONFIG_TITLE = "运行记录文件损坏，修复后重新加载再新建";
  function grayReasonsOf({ anomaly = ANOMALY.NONE, belongsOther = false } = {}) {
    const reason = REASON_TITLE[anomaly] ?? null;
    const hardFailure = anomaly !== ANOMALY.NONE && anomaly !== ANOMALY.NOT_WRITABLE;
    const otherTitle = belongsOther ? "该记录属于其他工作区" : null;
    const newConfigTitle = hardFailure === false ? null : anomaly === ANOMALY.STORE_CORRUPTED ? STORE_CORRUPTED_NEW_CONFIG_TITLE : reason;
    return {
      record: null,
      run: hardFailure ? reason : otherTitle,
      restart: hardFailure ? reason : otherTitle,
      plan: isNotWritable(anomaly) ? reason : null,
      editConfig: hardFailure ? reason : null,
      newConfig: newConfigTitle
    };
  }
  var TERMINAL = /* @__PURE__ */ new Set(["exited", "stopped", "failed-spawn", "failed-beforeRun", "failed-build", "failed-exit"]);
  function logMenuOf({ searchable = false, clearLabel = listText.menu.clearDisplay, clearDisabled = true } = {}) {
    return [
      { id: "searchLog", text: listText.menu.searchLog, enabled: searchable === true },
      { id: "clearDisplay", text: clearLabel, enabled: clearDisabled === false }
    ];
  }
  var STOPPABLE = /* @__PURE__ */ new Set(["queued", "building", "starting", "running", "stopping", "restarting", "stop-unconfirmed-live"]);
  function buttonTableOf({ state, gray, stopForce = false, cancelRestart = false }) {
    const owned = state !== "idle";
    const runEnabled = owned === false || TERMINAL.has(state) === true || state === "stop-unconfirmed-cleanup";
    const restartEnabled = state === "running";
    const stopEnabled = owned === true && STOPPABLE.has(state) === true;
    const stopText = cancelRestart === true ? listText.menu.cancelRestart : state === "queued" ? listText.menu.cancelQueue : state === "building" || state === "starting" ? listText.menu.interruptPrepare : state === "restarting" ? stopForce === true ? listText.menu.forceStopRetry : listText.menu.cancelRestart : state === "stopping" ? stopForce === true ? listText.menu.forceStopRetry : listText.menu.forceStop : state === "stop-unconfirmed-live" ? stopForce === true ? listText.menu.forceStopRetry : listText.menu.forceStop : listText.menu.stop;
    const runGray = gray?.run ?? null;
    const stateRunTitle = "已有活动态记录，不能再运行";
    return [
      {
        id: "run",
        text: listText.menu.run,
        enabled: runEnabled === true && runGray === null,
        title: runGray !== null ? runGray : runEnabled === false ? stateRunTitle : listText.menu.run
      },
      {
        id: "restart",
        text: listText.menu.restart,
        enabled: restartEnabled === true && runGray === null,
        title: runGray !== null ? runGray : owned === false ? "没有记录可重启" : restartEnabled === false ? "只有运行中可重启" : listText.menu.restart
      },
      {
        id: "stop",
        text: stopText,
        // 停止是记录级操作:只看按钮表,「属于其他工作区」只置灰运行与重启
        enabled: stopEnabled === true,
        title: stopEnabled ? stopText : "当前状态没有可停止的实例"
      }
    ];
  }
  function rowMenuOf({ kind, state, hidden = false, anomaly = ANOMALY.NONE, belongsOther = false, temp = false, cancelRestart = false, ephemeral = false, clearing = false }) {
    const gray = grayReasonsOf({ anomaly, belongsOther });
    const owned = state !== "idle";
    const terminal = TERMINAL.has(state) === true;
    const items = [];
    const push = (id, text3, enabled, title = null, level = "record", confirm = null, group = "start") => items.push({ id, text: text3, enabled, title: enabled === true ? null : title, level, confirm, group });
    if (ephemeral) {
      if (terminal) push("clear", listText.menu.clearOnce, !clearing, listText.clearDeletedBusy, "record", "clear", "run");
      push("copyConfigId", listText.menu.copyConfigId, true, null, "record", null, "ids");
      return items;
    }
    for (const entry of buttonTableOf({ state, gray, cancelRestart })) {
      push(entry.id, entry.text, entry.enabled, entry.title, "record", null, "run");
    }
    if (terminal === true) push("clear", listText.menu.clear, true, null, "record", "clear", "run");
    if (state === "stop-unconfirmed-live") push("abandon", listText.menu.abandon, true, null, "record", null, "run");
    if (state === "stop-unconfirmed-cleanup") push("retryCleanup", listText.menu.retryCleanup, true, null, "record", null, "run");
    const configLevel = temp === false && kind !== "orphan" && kind !== "other";
    if (configLevel === true) {
      const plan = gray.plan;
      push("editConfig", listText.menu.editConfig, gray.editConfig === null, gray.editConfig, "config", null, "config");
      push("manageGroup", listText.menu.manageGroup, plan === null, plan, "config", null, "config");
      if (hidden === false) push("hide", listText.menu.hide, plan === null, plan, "config", null, "config");
    }
    if (kind !== "orphan") push("copyConfigId", listText.menu.copyConfigId, true, null, "record", null, "ids");
    if (owned === true) push("copyRunId", listText.menu.copyRunId, true, null, "record", null, "ids");
    if (owned === true) {
      const hasPid = ["running", "stopping", "stop-unconfirmed-live"].includes(state);
      push("copyPid", listText.menu.copyPid, hasPid, "当前状态没有可复制的 PID", "record", null, "ids");
    }
    return items;
  }
  function groupHeaderMenuOf({ members = 0, writableGray = null }) {
    const empty = members === 0;
    const title = empty === false ? "分组里还有配置" : writableGray;
    return [
      {
        id: "removeEmptyGroup",
        text: listText.menu.removeEmptyGroup,
        enabled: empty === true && title === null,
        title,
        level: "config",
        confirm: "removeEmptyGroup",
        group: "group"
      }
    ];
  }
  var RECORD_LEVEL_IDS = Object.freeze(["run", "restart", "stop", "clear", "abandon", "retryCleanup"]);
  var isRecordLevel = (id) => RECORD_LEVEL_IDS.includes(id);

  // src/client-list/view.js
  var stop = (event) => {
    event?.stopPropagation?.();
  };
  function createListView({ React }) {
    const h = React.createElement;
    const { useEffect, useRef } = React;
    function MenuToggle({ checked, onChange, label, role, disabled = false, title }) {
      return h(
        "label",
        { className: "rd-switch rd-listbar__switch", title },
        h("input", {
          type: "checkbox",
          "data-role": role,
          "aria-label": label,
          disabled,
          checked: checked === true,
          onChange: (event) => onChange(event.target.checked === true)
        }),
        h("span", { className: "rd-switch__track" }, h("span", { className: "rd-switch__thumb" })),
        h("span", { className: "rd-switch__label" }, label)
      );
    }
    const idOfRow = (row) => row.record?.runId ?? row.config?.configId ?? null;
    function Row({ row, onSelect, onAction, onMenu, onRowPointerDown, suppressClick }) {
      const [hovered, setHovered] = React.useState(false);
      const record = row.record;
      const state = record?.state ?? (row.unknown ? "unknown" : "idle");
      const classes = ["rd-row"];
      if (row.selected === true) classes.push("rd-row--selected");
      if (row.temp === true) classes.push("rd-row--temp");
      if (row.hidden === true) classes.push("rd-row--hidden");
      if (row.grouped === true) classes.push("rd-row--grouped");
      const title = row.title ?? row.label;
      const label = h("span", { className: "rd-row__label", title: row.labelTitle ?? title }, row.label);
      return h(
        "div",
        {
          className: classes.join(" "),
          // 键只用可序列化的标识:未运行的配置行用 configId,记录行用 runId
          "data-run-id": idOfRow(row),
          "data-config-id": row.config?.configId ?? null,
          "data-state": state,
          "data-kind": row.kind,
          role: "option",
          "aria-selected": row.selected === true,
          tabIndex: 0,
          title,
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => setHovered(false),
          onPointerDown: onRowPointerDown === null || onRowPointerDown === void 0 ? void 0 : (event) => onRowPointerDown(row, event),
          onClick: (event) => {
            if (suppressClick?.(event) === true) {
              event?.stopPropagation?.();
              return;
            }
            onSelect(row);
          },
          onDoubleClick: stop,
          // 键盘激活:行声明了 tabIndex 与 option 角色,Enter/Space 触发选中(VS Code/IDEA 通行做法)
          onKeyDown: (event) => {
            if (event.target !== event.currentTarget) return;
            if (event?.key !== "Enter" && event?.key !== " ") return;
            event.preventDefault();
            if (suppressClick?.(event) === true) return;
            onSelect(row);
          },
          onContextMenu: (event) => {
            event.preventDefault();
            onMenu(event);
          }
        },
        row.unknown ? h("span", { className: "rd-badge", title: "运行状态未知" }, "未知") : record ? h("span", { className: "rd-badge " + row.badgeClass, title: row.badgeText, "aria-label": row.badgeText }, h("span", { className: "rd-dot" }), h("span", { className: "rd-badge__text" }, row.badgeText)) : h("span", { className: "rd-badge rd-badge--idle", "aria-hidden": "true" }, h("span", { className: "rd-dot" })),
        row.kind === "other" ? h(
          "span",
          { className: "rd-row__origin" },
          label,
          h("span", { className: "rd-row__workspace", title: record.workspace }, row.workspaceName)
        ) : label,
        row.kind === "orphan" && !row.inGroup && record?.group ? h("span", { className: "rd-row__aux", title: `原分组：${record.group}` }, record.group) : null,
        row.aux === null || row.aux === void 0 ? null : h("span", { className: "rd-row__aux" }, row.aux),
        row.failureTitle === null || row.failureTitle === void 0 ? null : h("span", { className: "rd-row__failed", title: row.failureTitle }, "!"),
        row.queued === true ? h("span", { className: "rd-muted" }, `排队 ${record?.queuePosition ?? ""}`) : null,
        row.logWriteFailed === true ? h("span", { className: "rd-warn", title: `已丢弃 ${record?.droppedBytes ?? 0} 字节` }, "日志写失败") : null,
        h("span", { className: "rd-row__spacer", "aria-hidden": "true" }),
        row.selected || hovered ? h(RowActions, { row, onAction }) : null,
        h("button", {
          type: "button",
          className: "rd-icon rd-row__more",
          "data-role": "row-more",
          "aria-label": "更多操作",
          "aria-haspopup": "menu",
          title: "更多操作",
          onPointerDown: stop,
          onClick: (event) => {
            stop(event);
            onMenu(event);
          }
        }, "⋯")
      );
    }
    function LogMenu({ row, onLogFile, onLogCopy }) {
      return h(
        "div",
        { className: "rd-menu-log", onClick: stop },
        h(
          "button",
          {
            type: "button",
            className: "rd-menu__item",
            role: "menuitem",
            "data-role": "open-log-file",
            "data-open-state": row.logOpen?.armed === true ? "armed" : "idle",
            disabled: row.logOpen?.pending === true,
            title: row.logOpen?.title ?? "打开原始日志文件",
            "aria-label": row.logOpen?.aria ?? "打开原始日志文件",
            onClick: (event) => {
              event.stopPropagation();
              onLogFile(row);
            }
          },
          row.logOpen?.label ?? (row.logOpen?.copyOnly ? "复制远程日志路径" : row.logOpen?.armed ? "再次点击打开日志" : row.logOpen?.pending ? "正在打开" : "打开原始日志文件")
        ),
        row.config?.ephemeral && row.record?.logPath && !row.logOpen?.failureTitle ? h("button", {
          type: "button",
          className: "rd-menu__item",
          role: "menuitem",
          "data-role": "copy-log-path",
          onClick: () => onLogCopy(row)
        }, "复制原始日志文件路径") : null,
        row.logOpen?.failureTitle === null || row.logOpen?.failureTitle === void 0 ? null : h(
          "div",
          {
            className: "rd-row__logfail",
            role: "status",
            title: row.logOpen.failureTitle
          },
          h("span", { className: "rd-row__logfail-text", "data-role": "open-log-failure" }, row.logOpen.failureText),
          h(
            "button",
            {
              type: "button",
              className: "rd-button",
              "data-role": "copy-log-path",
              title: row.logOpen.pathCopyTitle,
              onClick: (event) => {
                event.stopPropagation();
                onLogCopy?.(row);
              }
            },
            "复制路径"
          )
        )
      );
    }
    const RUN_ACTION_GLYPH = Object.freeze({
      run: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2L12 7L3 12Z" fill="currentColor"/></svg>',
      restart: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M11.5 7A4.5 4.5 0 1 1 9.6 3.4"/><path d="M9.5 1.2L9.9 3.9L7.2 4.3" stroke-linecap="round"/></svg>',
      stop: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1" fill="currentColor"/></svg>'
    });
    function RowActions({ row, onAction }) {
      const buttons = row.buttons ?? [];
      const primary = buttons.some((b) => b.id === "restart" && b.enabled) || row.record?.state === "running" ? "restart" : "run";
      return h(
        "span",
        { className: "rd-detail__actions", onClick: stop, onPointerDown: stop },
        ...buttons.filter((b) => b.id === primary || b.id === "stop").map((button) => {
          const glyph = RUN_ACTION_GLYPH[button.id] ?? null;
          const tip = button.title ?? button.text;
          const props = {
            type: "button",
            className: "rd-button rd-icon-button",
            "data-action": button.id,
            "data-run-icon": button.id,
            disabled: button.enabled !== true,
            title: tip,
            "aria-label": button.text,
            onClick: (event) => {
              event.stopPropagation();
              onAction(row, button);
            }
          };
          if (glyph !== null) props.dangerouslySetInnerHTML = { __html: glyph };
          return h(
            "span",
            { key: button.id, className: "rd-button__wrap" },
            glyph === null ? h("button", props, button.text) : h("button", props)
          );
        })
      );
    }
    function OtherTasks({ groups, counts, workspaces, rowNodeOf }) {
      const [expanded, setExpanded] = React.useState(false);
      const header = h(
        "button",
        {
          type: "button",
          className: "rd-group rd-group--other",
          "data-role": "other-header",
          "aria-expanded": expanded,
          title: `${expanded ? "收起" : "展开"}其他工作区，${counts.running} 个运行中`,
          onClick: () => setExpanded((open) => !open)
        },
        h("span", { className: "rd-group__caret", "aria-hidden": "true" }, expanded ? "▾" : "▸"),
        h("span", { className: "rd-group__title" }, `其他工作区(${counts.running})`),
        counts.pending > 0 ? h("span", { className: "rd-warn" }, `${counts.pending} 个待确认`) : null
      );
      if (!expanded) return header;
      const byPath = new Map(workspaces.map((item) => [item.path, item]));
      const named = groups.map((group) => ({
        ...group,
        name: otherWorkspaceNameOf(byPath.get(group.path) ?? group)
      })).sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN") || a.path.localeCompare(b.path));
      const suffixes = otherWorkspaceSuffixes(named);
      const rows = named.flatMap(({ path, name, records }) => {
        const suffix = suffixes.get(path);
        const workspaceName = suffix ? `${name}（${suffix}）` : name;
        return records.map(({ record, temp }) => rowNodeOf({
          kind: "other",
          record,
          temp,
          workspaceName,
          grouped: true,
          label: record.configLabel ?? record.configId
        }));
      });
      return h(
        React.Fragment,
        null,
        header,
        h("div", { className: "rd-list rd-list--other", role: "listbox", "aria-label": "其他工作区" }, rows)
      );
    }
    function menuAnchor(event) {
      const button = event.currentTarget;
      const rect = event.type === "click" && event.detail === 0 ? button.getBoundingClientRect() : null;
      return {
        x: rect?.left ?? event.clientX,
        y: rect?.bottom ?? event.clientY,
        trigger: button.closest(".rd-more")?.querySelector("summary") ?? button
      };
    }
    const focusItemsOf = (root) => [...root?.querySelectorAll?.(".rd-menu__item:not(:disabled)") ?? []];
    function groupChoices(menu, inline) {
      const current = menu.target.inGroup;
      const items = inline ? [{ id: "back", text: listText.menu.manageGroup, group: "back", enabled: true }] : [];
      for (const { name, title } of menu.groups ?? []) {
        items.push({ id: "moveToGroup", name, text: title || name, group: "groups", enabled: name !== current });
      }
      if (current) items.push({ id: "moveOutGroup", text: listText.menu.moveOutGroup, group: "actions", enabled: true });
      items.push({ id: "moveToNewGroup", text: listText.menu.moveToNewGroup, group: "actions", enabled: true });
      return items;
    }
    const menuInset = 4;
    function flyoutSide(root) {
      const rect = root.getBoundingClientRect();
      const width = rect.width || root.offsetWidth || 196;
      const viewport = root.ownerDocument.defaultView.innerWidth;
      if (2 * (width + menuInset) > viewport) return "inline";
      if (rect.right + width + menuInset <= viewport) return "right";
      if (rect.left >= width + menuInset) return "left";
      return "inline";
    }
    function Menu({ menu, onPick, onClose, logRow, onLogFile, onLogCopy, editBusy = false }) {
      const rootRef = useRef(null);
      const subRef = useRef(null);
      const mainHeight = useRef(0);
      const [groupMenu, setGroupMenu] = React.useState(null);
      const inGroups = menu !== null && menu === groupMenu?.menu;
      const inline = inGroups && groupMenu.side === "inline";
      const restoreGroup = useRef(false);
      const showChoices = (hover = false) => {
        if (inGroups) {
          if (!hover) focusItemsOf(subRef.current)[0]?.focus();
          return;
        }
        const side = flyoutSide(rootRef.current);
        if (hover && side === "inline") return;
        restoreGroup.current = false;
        setGroupMenu({ menu, side, hover });
      };
      const back = () => {
        restoreGroup.current = true;
        setGroupMenu(null);
      };
      useEffect(() => {
        if (menu === null) return void 0;
        const doc = globalThis.document;
        const onDocDown = (event) => {
          if (rootRef.current?.contains(event.target) || subRef.current?.contains(event.target)) return;
          onClose();
        };
        const onKeyDown2 = (event) => {
          if (event?.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.stopPropagation?.();
          if (inGroups) back();
          else {
            menu.trigger?.focus({ preventScroll: true });
            onClose();
          }
        };
        doc?.addEventListener?.("mousedown", onDocDown, true);
        doc?.addEventListener?.("keydown", onKeyDown2, true);
        return () => {
          doc?.removeEventListener?.("mousedown", onDocDown, true);
          doc?.removeEventListener?.("keydown", onKeyDown2, true);
        };
      }, [menu, onClose, inGroups]);
      React.useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root) {
          setGroupMenu(null);
          return;
        }
        const position = () => {
          const view = root.ownerDocument.defaultView;
          const clamp = (n, max) => Math.max(menuInset, Math.min(n, max - menuInset));
          root.style.left = `${clamp(menu.x, view.innerWidth - root.offsetWidth)}px`;
          if (!inline) mainHeight.current = root.offsetHeight;
          const height = Math.max(mainHeight.current, root.offsetHeight);
          root.style.top = `${clamp(menu.y, view.innerHeight - height)}px`;
          if (!inGroups) return;
          const side = flyoutSide(root);
          if (side !== groupMenu.side) {
            setGroupMenu((value) => value?.menu === menu ? { ...value, side } : value);
            return;
          }
          const sub = subRef.current;
          if (!sub) return;
          const parent = root.getBoundingClientRect();
          const trigger = root.querySelector('[data-menu-item="manageGroup"]').getBoundingClientRect();
          sub.style.left = `${side === "right" ? parent.right - 1 : parent.left - sub.offsetWidth + 1}px`;
          sub.style.top = `${clamp(trigger.top - menuInset, view.innerHeight - sub.offsetHeight)}px`;
        };
        position();
        window.addEventListener("resize", position);
        root.addEventListener("scroll", position);
        return () => {
          window.removeEventListener("resize", position);
          root.removeEventListener("scroll", position);
        };
      });
      useEffect(() => {
        const root = rootRef.current;
        if (!root || !menu) return;
        if (restoreGroup.current) {
          root.querySelector('[data-menu-item="manageGroup"]')?.focus();
          restoreGroup.current = false;
        } else if (!inGroups || !groupMenu.hover) {
          const list2 = inGroups && !inline ? subRef.current : root;
          if (list2) list2.scrollTop = 0;
          focusItemsOf(list2)[0]?.focus();
        }
      }, [menu, groupMenu, inGroups, inline]);
      if (menu === null) return null;
      const pick = (item) => {
        if (item.id === "manageGroup") return showChoices();
        if (item.id === "back") return back();
        menu.trigger?.focus({ preventScroll: true });
        onPick(item);
      };
      const drawItems = (items, main) => {
        const children = [];
        for (const original of items) {
          const item = original.id === "manageGroup" && !menu.groups?.length && !menu.target?.inGroup ? { ...original, id: "moveToNewGroup", text: listText.menu.moveToNewGroup } : original;
          if (children.length > 0 && item.group !== void 0 && children.at(-1).props["data-group"] !== item.group) {
            children.push(h("div", { key: `sep-${item.id}`, className: "rd-menu__sep", role: "separator" }));
          }
          children.push(h("button", {
            key: item.name ? `${item.id}:${item.name}` : item.id,
            type: "button",
            role: item.name ? "menuitemradio" : "menuitem",
            "aria-checked": item.name ? !item.enabled : void 0,
            "aria-label": item.id === "back" ? "返回主菜单" : void 0,
            "aria-haspopup": item.id === "manageGroup" ? "menu" : item.id === "moveToNewGroup" || item.id === "editConfig" ? "dialog" : void 0,
            "aria-expanded": item.id === "manageGroup" ? inGroups : void 0,
            "data-group-side": item.id === "manageGroup" && inGroups ? groupMenu.side : void 0,
            className: "rd-menu__item",
            "data-menu-item": item.id,
            "data-group": item.group,
            disabled: item.enabled !== true || item.id === "editConfig" && editBusy,
            title: item.name ?? item.title ?? void 0,
            onMouseEnter: main ? () => {
              if (item.id === "manageGroup" && item.enabled) showChoices(true);
              else if (inGroups) setGroupMenu(null);
            } : void 0,
            onClick: () => pick(item)
          }, item.name ? h("span", { className: "rd-menu__name" }, item.text) : item.text));
        }
        return children;
      };
      const onKeyDown = (event) => {
        const key = event.key;
        if (key === "ArrowRight" && event.target.dataset.menuItem === "manageGroup") {
          event.preventDefault();
          return showChoices();
        }
        if (key === "ArrowLeft" && inGroups) {
          event.preventDefault();
          return back();
        }
        const items = focusItemsOf(event.currentTarget);
        const at = items.indexOf(event.target);
        if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
          event.preventDefault();
          if (items.length === 0) return;
          const next = key === "Home" ? 0 : key === "End" ? items.length - 1 : (Math.max(at, 0) + (key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next].focus();
          return;
        }
        if ((key === "Enter" || key === " ") && at >= 0) {
          event.preventDefault();
          event.stopPropagation();
          event.target.click();
        }
      };
      const common = { className: "rd-menu", role: "menu", onClick: stop, onContextMenu: (event) => event.preventDefault(), onKeyDown };
      return h(
        React.Fragment,
        null,
        h(
          "div",
          { ...common, ref: rootRef, "aria-label": inline ? listText.menu.manageGroup : "操作", "data-role": "row-menu" },
          ...drawItems(inline ? groupChoices(menu, true) : menu.items, !inline),
          !inline && logRow?.hasRecord ? h(LogMenu, { row: logRow, onLogFile, onLogCopy }) : null
        ),
        inGroups && !inline ? h(
          "div",
          { ...common, ref: subRef, "data-role": "group-menu", "data-side": groupMenu.side, "aria-label": listText.menu.manageGroup },
          ...drawItems(groupChoices(menu, false), false)
        ) : null
      );
    }
    function Confirm({ prompt, onCancel, onConfirm, onInput, onChoice, onChoiceAll }) {
      const dialogRef = useRef(null);
      const focusRef = useRef(null);
      React.useLayoutEffect(() => {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const panel = dialog.closest(".rd-float-panel");
        const trigger = dialog.ownerDocument.activeElement;
        const guard = (event) => {
          if (dialog.contains(event.target)) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.type === "focusin") focusRef.current.focus();
        };
        const events = ["click", "contextmenu", "focusin"];
        for (const type of events) panel?.addEventListener(type, guard, true);
        focusRef.current.autofocus = true;
        dialog.showModal?.();
        focusRef.current.focus();
        return () => {
          for (const type of events) panel?.removeEventListener(type, guard, true);
          if (dialog.open) dialog.close();
          if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
          else panel?.focus({ preventScroll: true });
        };
      }, [prompt !== null]);
      if (prompt === null) return null;
      const choices = prompt.choices;
      const selected = prompt.selected instanceof Set ? prompt.selected : /* @__PURE__ */ new Set();
      const chosenCount = choices === void 0 ? 0 : choices.filter((choice) => selected.has(choice.id)).length;
      const allChosen = choices !== void 0 && choices.length > 0 && chosenCount === choices.length;
      const okDisabled = choices !== void 0 && choices.length > 0 && chosenCount === 0;
      const cancel = (event) => {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      };
      const onKeyDown = (event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") return cancel(event);
        if (event.key !== "Tab") return;
        const controls = event.currentTarget.querySelectorAll("input:enabled, button:enabled");
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.target !== (event.shiftKey ? first : last) && event.target !== event.currentTarget) return;
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      };
      return h(
        "dialog",
        {
          ref: dialogRef,
          className: "rd-confirm",
          role: "alertdialog",
          "data-role": "confirm",
          "aria-modal": true,
          "aria-labelledby": "rd-confirm-title",
          "aria-describedby": prompt.notes?.map((_, index) => `rd-confirm-note-${index}`).join(" ") || void 0,
          onKeyDown,
          onCancel: cancel
        },
        h("div", { className: "rd-confirm__text", id: "rd-confirm-title" }, prompt.text),
        prompt.input === void 0 ? null : h("input", {
          ref: focusRef,
          type: "text",
          className: "rd-input",
          "data-role": "confirm-input",
          "aria-label": prompt.input.placeholder,
          placeholder: prompt.input.placeholder ?? void 0,
          value: prompt.input.value,
          onChange: (event) => onInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key !== "Enter" || event.nativeEvent?.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            onConfirm();
          }
        }),
        choices === void 0 ? null : h(
          "div",
          { className: "rd-confirm__choices", role: "group", "aria-label": "选择要放弃的任务" },
          h(
            "label",
            { className: "rd-confirm__choice rd-confirm__choice--all" },
            h("input", {
              type: "checkbox",
              "data-role": "confirm-select-all",
              checked: allChosen,
              disabled: choices.length === 0,
              onChange: (event) => onChoiceAll?.(event.target.checked)
            }),
            h("span", { className: "rd-confirm__choice-text" }, `全选（已选 ${chosenCount}/${choices.length}）`)
          ),
          choices.map((choice) => h(
            "label",
            { key: choice.id, className: "rd-confirm__choice" },
            h("input", {
              type: "checkbox",
              "data-role": "confirm-choice",
              "data-choice-id": choice.id,
              checked: selected.has(choice.id),
              onChange: (event) => onChoice?.(choice.id, event.target.checked)
            }),
            h(
              "span",
              { className: "rd-confirm__choice-text" },
              h("span", { className: "rd-confirm__choice-label" }, choice.label),
              choice.detail === void 0 || choice.detail === null ? null : h("span", { className: "rd-confirm__choice-detail" }, choice.detail)
            )
          ))
        ),
        ...(prompt.notes ?? []).map((note, index) => h("div", { key: `note-${index}`, id: `rd-confirm-note-${index}`, className: "rd-confirm__note" }, note)),
        h(
          "div",
          { className: "rd-confirm__actions" },
          h("button", { type: "button", className: prompt.input ? "rd-button" : "rd-button rd-button--danger", "data-role": "confirm-ok", disabled: okDisabled, onClick: onConfirm }, prompt.okText),
          h("button", { type: "button", ref: prompt.input === void 0 ? focusRef : null, className: "rd-button", "data-role": "confirm-cancel", onClick: onCancel }, "取消")
        )
      );
    }
    return { MenuToggle, Row, OtherTasks, Menu, Confirm, menuAnchor };
  }

  // src/client-list/detail.js
  var VSCODE_RUN_DIFF_TEXT = "在 VS Code 里直接运行这条任务只执行 command、args、options，在宿主本地运行，不经过执行目标，也不执行看板的启动前步骤；VS Code 会替换 ${workspaceFolder} 这类任务变量，看板不替换、命令原样交给目标内的外壳。";
  var RUNNABLE_REASON_TEXT = Object.freeze({
    "settings-corrupted": "全局设置文件损坏",
    "command-missing": "启动命令为空",
    "target-deleted": "目标已删除",
    "sdk-unavailable": "SDK 不可用",
    "target-unreachable": "目标不可访问",
    "task-field-conflict": "任务里被加了 DSH 用的字段(dependsOn)",
    "run-active": "这条配置有一条活动态记录"
  });
  var RECONCILE_NOTE_TEXT = Object.freeze({
    renamed: (note) => `任务 ${note.from ?? ""} 已改名为 ${note.to ?? ""}`,
    rebuilt: (note) => `任务 ${note.label ?? ""} 缺失，保存该配置可重建`,
    "type-fixed": (note) => `任务 ${note.label ?? ""} 的类型被改，DSH 需要它为 process，已改回`,
    "command-changed": (note) => note.templateOverride ? "VS Code 中的命令或参数已变化，看板仍按模板生成命令和参数" : note.cleared === true ? "命令已在 VS Code 中被清空" : "命令已在 VS Code 中被修改",
    "template-override": () => "当前模板生成的命令或参数与 VS Code 任务不同，看板按模板运行"
  });
  var PREPARE_STEP_TEXT = Object.freeze({
    building: "正在执行准备步骤",
    starting: "正在准备运行环境或启动主命令"
  });
  var HOLDER_PHASE_TEXT = Object.freeze({
    build: "build",
    beforeRun: "启动前步骤",
    starting: "主命令拉起"
  });
  var phaseTextOf = (phase) => HOLDER_PHASE_TEXT[phase] ?? phase;
  var PREPARE_FAILURE_TEXT = Object.freeze({
    [FAILURE_CAUSE.BUILD]: "前置构建",
    [FAILURE_CAUSE.BEFORE_RUN]: "启动前步骤"
  });
  function exitCodeTextOf(record) {
    const code = exitCodeOf(record.exitCode);
    if (code !== UNKNOWN_EXIT_CODE) return `退出码 ${code}`;
    const unknown = `退出码未知（${code}）`;
    return PREPARE_FAILURE_TEXT[record.state] ? `主命令未启动，运行${unknown}` : unknown;
  }
  function elapsedTextOf(ms) {
    const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1e3) : 0;
    if (total < 60) return `已用 ${total} 秒`;
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    if (minutes < 60) return `已用 ${minutes} 分 ${seconds} 秒`;
    const hours = Math.floor(minutes / 60);
    return `已用 ${hours} 小时 ${minutes % 60} 分`;
  }
  var WORKSPACE_PREFIX = "工作区：";
  function detailLinesOf({
    record = null,
    config = null,
    label = null,
    workspace = null,
    notes = [],
    rejected = null,
    logOpen = null,
    clearedView = false,
    readFailed = false,
    configDeleted = false,
    preparing = null,
    settingsPath = null
  } = {}) {
    const lines2 = [];
    const push = (key, text3) => {
      if (typeof text3 !== "string" || text3 === "") return;
      lines2.push({ key, text: text3 });
    };
    const state = record?.state ?? null;
    const configId = config?.configId ?? record?.configId ?? null;
    const name = label ?? config?.label ?? record?.configLabel ?? configId ?? "";
    const workspacePath = workspace ?? record?.workspace ?? null;
    push("name", workspacePath === null ? name : `${name} · ${WORKSPACE_PREFIX}${workspacePath}`);
    if (configDeleted === true) push("deleted-config", `配置已删除（${configId}）`);
    if (record !== null) push("badge", badgeTextOfRun(state));
    if (record !== null && hasFailureMark(state) === true) {
      const stage = record.failureStage ?? null;
      const detail = record.failureDetail ?? null;
      const step = PREPARE_FAILURE_TEXT[state];
      const reason = step && typeof detail === "string" && detail.startsWith("退出码 ") ? `${step}${detail}` : detail;
      const parts = [stage === null ? null : `失败阶段：${stage}`, reason].filter((part) => part !== null);
      push("failure", parts.join("；"));
    }
    if (record !== null && isTerminal(state) === true) {
      push("exit-code", exitCodeTextOf(record));
    }
    if (record !== null && typeof record.history === "string" && record.history !== "") {
      push("history", record.history);
    }
    for (const note of notes ?? []) {
      if (note?.configId !== configId && (note?.configIds ?? []).includes(configId) === false) continue;
      const text3 = RECONCILE_NOTE_TEXT[note?.type ?? ""]?.(note) ?? null;
      push(`note-${note?.type ?? "unknown"}`, text3);
    }
    push("vscode-diff", VSCODE_RUN_DIFF_TEXT);
    if (config !== null && config.runnable === false && typeof config.reason === "string") {
      const text3 = RUNNABLE_REASON_TEXT[config.reason] ?? config.reason;
      push("runnable-reason", config.reason === "settings-corrupted" && typeof settingsPath === "string" && settingsPath !== "" ? `${text3}；${settingsPath}` : text3);
    }
    if (record !== null) {
      if (record.queued === true && Number.isInteger(record.queuePosition)) {
        push("queue", `排队中，排第 ${record.queuePosition} 位`);
      }
      const step = PREPARE_STEP_TEXT[state ?? ""];
      const holder = preparing !== null && preparing !== void 0 ? preparing : null;
      if (holder !== null && holder.runId !== record.runId && (state === "queued" || step !== void 0)) {
        push("slot-holder", `名额被「${holder.label}」的 ${phaseTextOf(holder.phase)} 占着（${elapsedTextOf(holder.elapsedMs)}）`);
      }
      if (step !== void 0) {
        const own = holder !== null && holder.runId === record.runId ? `（${elapsedTextOf(holder.elapsedMs)}）` : "";
        push("prepare", `${step}${own}`);
      }
    }
    if (record !== null && record.logWriteFailed === true) {
      const reason = record.logWriteFailedReason ?? null;
      push("log-write-failed", reason === null ? "日志写入失败" : `日志写入失败：${reason}`);
    }
    if (rejected !== null && rejected !== void 0 && rejected.configId === configId && typeof rejected.text === "string") {
      push("rejected", rejected.text);
    }
    if (record !== null && typeof record.logPath === "string" && record.logPath !== "") {
      const parts = [`日志文件：${record.logPath}`];
      if (logOpen?.pending === true) parts.push("正在打开");
      else if (logOpen?.armed === true) parts.push("再点一次打开");
      if (typeof logOpen?.failure?.reason === "string" && logOpen.failure.reason !== "") {
        parts.push(`上一次打开失败：${logOpen.failure.reason}`);
      }
      push("log-path", parts.join("；"));
    }
    return { lines: lines2 };
  }

  // src/client-list/end-notice.js
  var END_NOTICE_KEEP = 3;
  var END_NOTICE_MORE_TEXT = (count) => `还有 ${count} 条已结束`;
  var END_NOTICE_LESS_TEXT = "收起";
  var END_NOTICE_BLOCKED_ANOMALIES = Object.freeze([
    ANOMALY.STORE_CORRUPTED,
    ANOMALY.CONFIG_CORRUPTED
  ]);
  var RESULT_LABEL = Object.freeze({
    exited: "已正常结束",
    failed: "已失败",
    stopped: "已停止"
  });
  var endResultOf = (state) => {
    if (state === "exited") return "exited";
    if (state === "stopped") return "stopped";
    return "failed";
  };
  var endNoticeTextOf = (label, state) => `「${label}」${RESULT_LABEL[endResultOf(state)]}`;
  function endNoticeOf({ before, after, config, showHidden = false, anomaly = ANOMALY.NONE, loadedPath = null }) {
    if (after === null || after === void 0) return null;
    if (END_NOTICE_BLOCKED_ANOMALIES.includes(anomaly)) return null;
    if (typeof loadedPath !== "string" || after.workspace !== loadedPath) return null;
    if (isConfirmedTerminal(after.state) !== true) return null;
    if (before === null) return null;
    if (before.workspace !== loadedPath) return null;
    if (isConfirmedTerminal(before.state) === true) return null;
    const wasVisible = configRowVisibility({ record: before, config, showHidden }).show;
    const nowVisible = configRowVisibility({ record: after, config, showHidden }).show;
    if (wasVisible !== true || nowVisible !== false) return null;
    const label = config?.label ?? after.configLabel ?? after.configId ?? after.runId;
    return {
      runId: after.runId,
      configId: after.configId,
      label,
      result: endResultOf(after.state),
      text: endNoticeTextOf(label, after.state)
    };
  }
  function recordEndNotice(notices, notice) {
    if (notice === null || notice === void 0) return notices;
    const rest = (notices ?? []).filter((item) => item.runId !== notice.runId);
    return [notice, ...rest];
  }
  var dropEndNotice = (notices, runId) => (notices ?? []).filter((item) => item.runId !== runId);
  function pruneEndNotices(notices, { runs, loadedPath }) {
    const byId = new Map((runs ?? []).map((run) => [run.runId, run]));
    return (notices ?? []).filter((item) => {
      const record = byId.get(item.runId);
      if (record === void 0) return false;
      if (record.workspace !== loadedPath) return false;
      return isConfirmedTerminal(record.state) === true;
    });
  }
  function packEndNotices(notices, { expanded = false } = {}) {
    const list2 = notices ?? [];
    const shown = expanded ? list2 : list2.slice(0, END_NOTICE_KEEP);
    const hiddenCount = list2.length - shown.length;
    return { shown, hiddenCount, expanded, moreText: END_NOTICE_MORE_TEXT(hiddenCount), lessText: END_NOTICE_LESS_TEXT };
  }

  // src/client-list/notices.js
  var NOTICE_AREA_ORDER = Object.freeze(["anomaly", "count", "reconcile", "feedback"]);
  function uniqueItems(items) {
    const seen = /* @__PURE__ */ new Set();
    const out = [];
    for (const item of items) {
      if (item === null || item === void 0) continue;
      const text3 = typeof item === "string" ? item : item.text;
      if (typeof text3 !== "string" || text3 === "" || seen.has(text3)) continue;
      seen.add(text3);
      out.push(typeof item === "string" ? { text: text3, role: null } : { text: text3, role: item.role ?? null });
    }
    return out;
  }
  function noticeAreasOf({ state, switchNotice = null, missingCount = 0, feedback = [], readFailure = null }) {
    if (state.storeCorrupted === true) {
      return [];
    }
    const anomaly = [];
    if (readFailure !== null && readFailure !== void 0) {
      anomaly.push(readFailure.reasonText === null || readFailure.reasonText === void 0 ? readFailure.title : `${readFailure.title}：${readFailure.reasonText}`);
    }
    if (state.settingsCorrupted === true && state.storeCorrupted !== true) {
      anomaly.push("全局设置文件损坏");
    }
    if (state.notWritable === true && (readFailure === null || readFailure === void 0) && state.targetUnreachable !== true) {
      anomaly.push(`.vscode 目录不可写，修复后重新加载工作区`);
    }
    const count = [];
    if (missingCount > 0) count.push({ text: `有 ${missingCount} 条记录的关键字段缺失或重复，未显示`, role: "missing-count" });
    const unownedCount = (state.unownedTasks ?? []).length;
    if (unownedCount > 0) count.push({ text: `tasks.json 中有 ${unownedCount} 个不属于任何运行配置的任务`, role: "unowned-tasks" });
    const reconcile = [];
    for (const note of state.notes ?? []) {
      const text3 = RECONCILE_NOTE_TEXT[note?.type ?? ""]?.(note) ?? null;
      if (text3 !== null) reconcile.push(text3);
    }
    const feedbackList = [];
    if (typeof state.notice === "string" && state.notice !== "") feedbackList.push(state.notice);
    if (switchNotice !== null && switchNotice !== void 0) feedbackList.push(switchNotice);
    for (const item of feedback ?? []) {
      const text3 = typeof item === "string" ? item : item?.text ?? null;
      if (text3 !== null) feedbackList.push(text3);
    }
    const areas = [
      { key: "anomaly", items: uniqueItems(anomaly) },
      { key: "count", items: uniqueItems(count) },
      { key: "reconcile", items: uniqueItems(reconcile) },
      { key: "feedback", items: uniqueItems(feedbackList) }
    ];
    return areas.filter((area) => area.items.length > 0);
  }

  // src/client-list/read-failure.js
  var READ_FAILURE_TITLE = "读取工作区失败";
  var TARGET_UNREACHABLE_TITLE = "工作区目录不可访问";
  var TARGET_UNREACHABLE_HINT = "目录恢复可访问后，执行重新加载工作区即可恢复";
  var REASON_TEXT = Object.freeze({
    "syntax-error": "文件语法错误",
    "shape-invalid": "结构不合法",
    "order-invalid": "配置顺序字段不合法",
    "label-collision": "任务文件里有同名任务",
    "version-too-new": "文件版本过新",
    "txn-regressed": "事务序号倒退",
    "duplicate-entry": "数组里有重复元素",
    "tasks-file-missing": "任务文件缺失",
    "storage-path-invalid": ".vscode 位置不能当目录来读"
  });
  var FILE_ACTIONS = Object.freeze([
    Object.freeze({ id: "retry", label: "重新解析并重试" }),
    Object.freeze({ id: "copy-files", label: "复制文件路径" }),
    Object.freeze({ id: "list-detail", label: "列出出错的位置和原因" })
  ]);
  var TASKS_MISSING_ACTIONS = Object.freeze([
    Object.freeze({ id: "retry", label: "重新解析并重试" }),
    Object.freeze({ id: "rebuild-tasks", label: "重建任务文件" }),
    Object.freeze({ id: "copy-dir", label: "复制工作区路径" })
  ]);
  function readFailureOf({ anomaly = ANOMALY.NONE, loadFailure = null, detail = null, paths = null } = {}) {
    if (anomaly === ANOMALY.TARGET_UNREACHABLE) {
      return {
        kind: "target-unreachable",
        title: TARGET_UNREACHABLE_TITLE,
        reasonText: null,
        hint: TARGET_UNREACHABLE_HINT,
        actions: [],
        detail: null
      };
    }
    if (anomaly !== ANOMALY.CONFIG_CORRUPTED) return null;
    const reason = typeof loadFailure === "string" ? loadFailure : null;
    const reasonText = reason === null ? null : REASON_TEXT[reason] ?? null;
    const text3 = typeof detail === "string" && detail !== "" ? detail : null;
    const actions = reason === "tasks-file-missing" ? TASKS_MISSING_ACTIONS : FILE_ACTIONS;
    return {
      kind: "config-corrupted",
      title: READ_FAILURE_TITLE,
      reasonText,
      hint: null,
      actions: actions.filter(({ id }) => {
        if (id === "copy-files") return paths?.tasks || paths?.supplement;
        if (id === "copy-dir") return paths?.workspace;
        return true;
      }),
      detail: text3
    };
  }

  // src/client-list/drop.js
  function draggableOf({ kind, record = null, temp = false, orphan = false, other = false } = {}) {
    if (temp === true) return { draggable: false, reason: "temp" };
    if (orphan === true || kind === "orphan") return { draggable: false, reason: "orphan" };
    if (other === true || kind === "other") return { draggable: false, reason: "other" };
    if (kind === "config") return { draggable: true, reason: null };
    if (kind === "record") {
      if (record === null || record === void 0) return { draggable: false, reason: "no-record" };
      return { draggable: true, reason: null };
    }
    return { draggable: false, reason: "unknown-kind" };
  }
  function isForbiddenZone({ zone = null, inOtherWorkspace = false, belowLastUnit = false } = {}) {
    if (zone === "other-workspace" || inOtherWorkspace === true) return true;
    if (zone === "blank-below-last" || belowLastUnit === true) return true;
    return false;
  }
  var isSafeInt2 = (value) => Number.isInteger(value) && value >= SAFE_MIN && value <= SAFE_MAX;
  var finite = (value, fallback) => Number.isSafeInteger(value) ? value : fallback;
  function dropPlanOf({ configs = [], groups = [], dragId, target } = {}) {
    if (target?.zone === "forbidden" || isForbiddenZone(target ?? {}) === true) {
      return { ok: false, reason: "forbidden" };
    }
    if (dragId === null || dragId === void 0 || dragId.kind !== "config" && dragId.kind !== "group") {
      return { ok: false, reason: "bad-drag" };
    }
    const beforeUnits = buildUnits({ configs, groups });
    const ctx = { configs, groups, beforeUnits };
    if (dragId.kind === "group") return planWholeGroup({ ...ctx, dragId, target });
    return planSingleConfig({ ...ctx, dragId, target });
  }
  function planSingleConfig({ configs, groups, beforeUnits, dragId, target }) {
    const dragged = configs.find((item) => item.configId === dragId.configId);
    if (dragged === void 0) return { ok: false, reason: "not-found" };
    const fromGroup = groups.find((group) => textsEqual(group.name, dragged.group))?.name ?? null;
    const remaining = configs.filter((item) => item !== dragged);
    const emptied = lastOrderPatches({ beforeUnits, nextConfigs: remaining, groups });
    const remainingUnits = buildUnits({ configs: remaining, groups: patchGroupRecords(groups, emptied) });
    if (target?.zone === "group") {
      const group = groups.find((item) => textsEqual(item.name, target.group));
      if (group === void 0) return { ok: false, reason: "group-not-found" };
      const units = fromGroup === group.name ? beforeUnits : remainingUnits;
      const unit = units.find((item) => item.kind === "group" && item.name === group.name);
      const members = orderedMembers(unit);
      const position = finite(target.position, members.length);
      if (fromGroup === group.name) {
        const original = members.findIndex((item) => item.configId === dragged.configId);
        if (original >= 0 && position === original) return { ok: false, reason: "no-change" };
      }
      const single = fromGroup === group.name ? null : insertionOrder(units, unit, members, position);
      const placed = single === null ? placeInsideGroup({ units, groupName: group.name, dragged, position }) : { orderIds: [dragged.configId], orders: [single] };
      const orders = placed.orders ? placed.orderIds.map((configId, index) => ({ configId, order: placed.orders[index] })) : [];
      const moved = fromGroup === group.name ? [] : [{ configId: dragged.configId, group: group.name }];
      let nextConfigs = applyOrders(configs, orders);
      nextConfigs = applyGroups(nextConfigs, moved);
      const groupPatches = lastOrderPatches({ beforeUnits, nextConfigs, groups, except: group.name });
      return finishPlan({
        orders,
        configs: moved,
        groups: groupPatches,
        intended: placed.intended,
        beforeUnits,
        nextConfigs,
        groupRecords: groups
      });
    }
    if (target?.zone === "series") {
      const position = fromGroup === null ? seriesPositionOf({ units: beforeUnits, dragId, target }) : anchorIndexOf({ remaining: remainingUnits, anchor: target });
      if (position === null) return { ok: false, reason: "bad-target" };
      if (position === "no-change") return { ok: false, reason: "no-change" };
      const key = keyAtPosition({ position, units: remainingUnits });
      if (key === null) return { ok: false, reason: "range-too-tight" };
      const orders = [{ configId: dragged.configId, order: key }];
      const moved = fromGroup === null ? [] : [{ configId: dragged.configId, group: null }];
      let nextConfigs = applyOrders(configs, orders);
      nextConfigs = applyGroups(nextConfigs, moved);
      const groupPatches = lastOrderPatches({ beforeUnits, nextConfigs, groups });
      return finishPlan({
        orders,
        configs: moved,
        groups: groupPatches,
        beforeUnits,
        nextConfigs,
        groupRecords: groups
      });
    }
    return { ok: false, reason: "bad-target" };
  }
  function planWholeGroup({ configs, groups, beforeUnits, dragId, target }) {
    const group = groups.find((item) => textsEqual(item.name, dragId.name));
    if (group === void 0) return { ok: false, reason: "not-found" };
    const unit = beforeUnits.find((item) => item.kind === "group" && item.name === group.name);
    if (unit === void 0) return { ok: false, reason: "not-found" };
    if (target?.zone === "group") return { ok: false, reason: "forbidden" };
    if (target?.zone !== "series") return { ok: false, reason: "bad-target" };
    const position = seriesPositionOf({ units: beforeUnits, dragId, target });
    if (position === null) return { ok: false, reason: "bad-target" };
    if (position === "no-change") return { ok: false, reason: "no-change" };
    const unitsForKey = beforeUnits.filter((item) => unitKey(item) !== dropKeyOfId(dragId));
    const newKey = keyAtPosition({ units: unitsForKey, position });
    if (newKey === null) return { ok: false, reason: "range-too-tight" };
    const shifted = shiftGroup({ unit, newKey });
    const orders = unit.members.length > 0 ? shifted : [];
    const groupsPatch = unit.members.length === 0 ? [{ name: group.name, lastOrder: newKey }] : [];
    const nextConfigs = applyOrders(configs, orders);
    return finishPlan({
      orders,
      configs: [],
      groups: groupsPatch,
      beforeUnits,
      nextConfigs,
      groupRecords: groups
    });
  }
  var orderedMembers = (unit) => [...unit.members].sort((a, b) => a.order - b.order || a.configId.localeCompare(b.configId, "zh-Hans-CN"));
  function insertionOrder(units, unit, members, position) {
    const index = units.indexOf(unit);
    const previous = units[index - 1]?.key;
    const next = units[index + 1]?.key;
    if (!members.length) return unit.key ?? (next == null ? 0 : next - ORDER_STEP);
    const at = Math.max(0, Math.min(position, members.length));
    const lo = members[at - 1]?.order ?? previous;
    const hi = members[at]?.order ?? (next > lo ? next : null);
    const key = lo == null ? hi - ORDER_STEP : hi == null ? lo + ORDER_STEP : midpointKey(lo, hi);
    if (!isSafeInt2(key) || lo != null && key - lo < 2 || hi != null && hi - key < 2) return null;
    return key;
  }
  function placeInsideGroup({ units, groupName, dragged, position }) {
    const unit = units.find((item) => item.kind === "group" && item.name === groupName);
    if (unit === void 0) return null;
    const memberIds = orderedMembers(unit).map((item) => item.configId);
    const withoutDragged = memberIds.filter((id) => id !== dragged.configId);
    const at = Math.max(0, Math.min(withoutDragged.length, finite(position, withoutDragged.length)));
    const orderIds = [...withoutDragged.slice(0, at), dragged.configId, ...withoutDragged.slice(at)];
    const count = orderIds.length;
    const index = units.indexOf(unit);
    const prev = index > 0 ? units[index - 1].key : null;
    const next = index + 1 < units.length ? units[index + 1].key : null;
    const center = unit.members.length === 0 ? isSafeInt2(unit.group.lastOrder) ? unit.group.lastOrder : prev !== null && next !== null ? midpointKey(prev, next) ?? prev + ORDER_STEP : prev ?? next ?? 0 : unit.key;
    const lo = prev !== null ? prev : center - ORDER_STEP * (count + 1);
    const hi = next !== null ? next : center + ORDER_STEP * (count + 1);
    const spread = spreadInsideGroup({ units, groupName, memberCount: count });
    if (spread.ok === true && spacedAfter({ lo, orders: spread.orders, hi }) === true) {
      return { orderIds, orders: spread.orders };
    }
    const members = orderIds.map((configId, order) => ({ configId, order }));
    return { intended: units.map((item) => item === unit ? { ...unit, members } : item) };
  }
  var spacedAfter = ({ lo, orders, hi }) => {
    let prev = lo;
    for (const key of orders) {
      if (key - prev <= 1) return false;
      prev = key;
    }
    return hi - prev > 1 || hi === null;
  };
  function seriesPositionOf({ units, dragId, target }) {
    const groupUnit = dragId.kind === "config" ? units.find((unit) => unit.kind === "group" && unit.members.some((m) => m.configId === dragId.configId)) : void 0;
    const selfRaw = units.findIndex((unit) => unitKey(unit) === dropKeyOfId(dragId));
    if (selfRaw >= 0) {
      const remaining = units.filter((_, index) => index !== selfRaw);
      const at = anchorIndexOf({ remaining, anchor: target });
      if (at === null) return null;
      if (target.boundary === "end") return "end";
      if (target.boundary === "start") return "start";
      return at === selfRaw ? "no-change" : at;
    }
    if (groupUnit !== void 0) {
      const groupRaw = units.indexOf(groupUnit);
      const at = anchorIndexOf({ remaining: units, anchor: target });
      if (at === null) return null;
      const afterRemove = at > groupRaw ? at - 1 : at;
      return afterRemove === groupRaw ? "no-change" : afterRemove;
    }
    return null;
  }
  function anchorIndexOf({ remaining, anchor }) {
    if (anchor === void 0 || anchor === null) return null;
    if (anchor.boundary === "start") return 0;
    if (anchor.boundary === "end") return remaining.length;
    const hasAfter = anchor.after !== void 0 && anchor.after !== null;
    const hasBefore = anchor.before !== void 0 && anchor.before !== null;
    if (hasAfter === false && hasBefore === false) return null;
    const key = dropKeyOfId(hasAfter ? anchor.after : anchor.before);
    if (key === null) return null;
    const found = remaining.findIndex((unit) => unitKey(unit) === key);
    if (found < 0) return null;
    return hasAfter ? found + 1 : found;
  }
  var dropKeyOfId = (id) => {
    if (id === null || id === void 0) return null;
    const kind = id.kind ?? (typeof id.configId === "string" ? "config" : typeof id.name === "string" ? "group" : null);
    if (kind === "config" && typeof id.configId === "string") return `config:${id.configId}`;
    if (kind === "group" && typeof id.name === "string") return `group:${normalizeName(id.name)}`;
    return null;
  };
  var unitKey = (unit) => {
    if (unit === null || unit === void 0) return null;
    if (unit.kind === "config") return `config:${unit.config?.configId}`;
    if (unit.kind === "group") return `group:${normalizeName(unit.name)}`;
    return null;
  };
  function keyAtPosition(args) {
    const units = args.units;
    const position = args.position;
    if (position === "start" || position <= 0) return keyAtSeriesEnd({ units, atStart: true });
    if (position === "end" || position >= units.length) return keyAtSeriesEnd({ units, atStart: false });
    const mid = midpointKey(units[position - 1].key, units[position].key);
    if (mid !== null) return mid;
    return null;
  }
  function lastOrderPatches({ beforeUnits, nextConfigs, groups, except = null }) {
    const patches = [];
    for (const group of groups) {
      if (group.name === except) continue;
      const before = beforeUnits.find((item) => item.kind === "group" && item.name === group.name);
      if (before === void 0 || before.members.length === 0) continue;
      if (!nextConfigs.some((item) => textsEqual(item.group, group.name))) patches.push({ name: group.name, lastOrder: before.key });
    }
    return patches;
  }
  function applyOrders(configs, orders) {
    const byId = new Map(orders.map((item) => [item.configId, item.order]));
    return configs.map((item) => byId.has(item.configId) ? { ...item, order: byId.get(item.configId) } : item);
  }
  function applyGroups(configs, moved) {
    const byId = new Map(moved.map((item) => [item.configId, item.group]));
    return configs.map((item) => {
      if (byId.has(item.configId) === false) return item;
      const group = byId.get(item.configId);
      if (group === null) {
        const next = { ...item };
        delete next.group;
        return next;
      }
      return { ...item, group };
    });
  }
  var patchGroupRecords = (groups, patches) => {
    const byName = new Map(patches.map((item) => [item.name, item.lastOrder]));
    return groups.map((item) => byName.has(item.name) ? { ...item, lastOrder: byName.get(item.name) } : item);
  };
  function finishPlan({ orders, configs, groups, beforeUnits, nextConfigs, groupRecords, intended }) {
    let finalOrders = orders;
    let finalGroups = groups;
    let afterConfigs = nextConfigs;
    let afterGroups = patchGroupRecords(groupRecords, groups);
    let after = intended ?? buildUnits({ configs: afterConfigs, groups: afterGroups });
    let renumbered = false;
    if (intended || unitsAreSpaced(after.filter((unit) => unit.key !== null)) === false) {
      const all = renumberAll(after);
      const allOrders = [...all.configOrder.entries()].map(([configId, order]) => ({ configId, order }));
      const allGroups = afterGroups.filter((item) => all.groupOrder.has(item.name)).map((item) => ({ name: item.name, lastOrder: all.groupOrder.get(item.name) }));
      finalOrders = allOrders;
      finalGroups = allGroups;
      afterConfigs = applyOrders(afterConfigs, allOrders);
      afterGroups = patchGroupRecords(afterGroups, allGroups);
      after = buildUnits({ configs: afterConfigs, groups: afterGroups });
      renumbered = true;
    }
    return {
      ok: true,
      orders: finalOrders,
      configs,
      groups: finalGroups,
      before: beforeUnits,
      after,
      renumbered
    };
  }

  // src/model/list.js
  var text2 = (value) => typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  var integer = (value) => Number.isInteger(value) ? value : null;
  function compareKey(a, b) {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  }
  function compareText(a, b) {
    return String(a).localeCompare(String(b), "zh-Hans-CN");
  }
  function reduceSequence({ configs, groups }) {
    const members = new Map(groups.map((group) => [text2(group.name)?.toLowerCase(), []]));
    const units = [];
    for (const config of configs) {
      const name = text2(config.group);
      const bucket = name && members.get(name.toLowerCase());
      if (bucket) {
        bucket.push(config);
        continue;
      }
      units.push({
        kind: "config",
        key: integer(config.order),
        configId: config.configId,
        config,
        group: null
      });
    }
    for (const group of groups) {
      const name = text2(group.name);
      if (name === null) continue;
      const own = members.get(name.toLowerCase());
      const orders = own.map((config) => integer(config.order)).filter((order) => order !== null);
      const memberKey = orders.length === 0 ? null : Math.min(...orders);
      units.push({
        kind: "group",
        // 有成员时取成员最小 order;没有成员才用 lastOrder;从未有过成员是 null
        key: memberKey ?? integer(group.lastOrder),
        group: name,
        title: text2(group.title) ?? name,
        meta: group,
        // 组内顺序:按 order,键相同按 configId 字典序
        members: [...own].sort((a, b) => compareKey(integer(a.order), integer(b.order)) || compareText(a.configId, b.configId))
      });
    }
    return units.sort((a, b) => {
      const aNever = a.kind === "group" && a.key === null;
      const bNever = b.kind === "group" && b.key === null;
      if (aNever !== bNever) return aNever ? -1 : 1;
      if (aNever && bNever) {
        const bySeq = compareKey(integer(a.meta.createdSeq), integer(b.meta.createdSeq));
        if (bySeq !== 0) return bySeq;
        return compareText(a.group, b.group);
      }
      const byKey = compareKey(a.key, b.key);
      if (byKey !== 0) return byKey;
      if (a.kind !== b.kind) return a.kind === "config" ? -1 : 1;
      return a.kind === "config" ? compareText(a.configId, b.configId) : compareText(a.group, b.group);
    });
  }

  // src/client-list/drag.js
  function hitOf(list2, source, dragId, units, event) {
    const { clientX: x, clientY: y } = event;
    const hit = list2.ownerDocument.elementFromPoint?.(x, y) ?? event.target;
    if (hit?.nodeType === 1 && !list2.contains(hit)) return null;
    for (const node of list2.querySelectorAll(".rd-row[data-config-id], .rd-group[data-group-name]")) {
      if (node === source || node.classList.contains("rd-row--temp")) continue;
      const rect = node.getBoundingClientRect();
      if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) continue;
      const side = y < (rect.top + rect.bottom) / 2 ? "before" : "after";
      const { groupName, configId } = node.dataset;
      const line = { node, style: `rd-row--drop-${side}` };
      if (groupName !== void 0 && dragId.kind === "group") {
        return { ...line, target: { zone: "series", [side]: { kind: "group", name: groupName } } };
      }
      const group = units.find((unit) => unit.kind === "group" && (groupName !== void 0 ? unit.group === groupName : unit.members.some((item) => item.configId === configId)));
      if (!group) {
        if (!units.some((unit) => unit.kind === "config" && unit.configId === configId)) return null;
        return { ...line, target: { zone: "series", [side]: { kind: "config", configId } } };
      }
      if (dragId.kind === "group") return null;
      const members = group.members.filter((item) => item.configId !== dragId.configId);
      const position = groupName !== void 0 ? side === "before" ? 0 : members.length : members.findIndex((item) => item.configId === configId) + (side === "after" ? 1 : 0);
      const head = [...list2.querySelectorAll(".rd-group[data-group-name]")].find((item) => item.dataset.groupName === group.group);
      return { ...line, head, target: { zone: "group", group: group.group, position } };
    }
    return null;
  }
  function beginListDrag(event, dragId, state, finish) {
    const source = event.currentTarget;
    const list2 = source.closest(".rd-list");
    const view = source.ownerDocument.defaultView;
    const pointerId = event.pointerId;
    const units = reduceSequence(state);
    const forbidden = dragId.kind === "group" ? "rd-group--drop-forbidden" : "rd-row--drop-forbidden";
    let last = { x: event.clientX, y: event.clientY };
    let distance = 0;
    let dragging = false;
    let marker = null;
    const clear = () => {
      marker?.node.classList.remove(marker.style);
      marker?.head?.classList.remove("rd-group--drop-inside");
      marker = null;
      source.classList.remove(forbidden);
    };
    const locate = (e) => {
      const hit = hitOf(list2, source, dragId, units, e);
      if (!hit) return null;
      const plan = dropPlanOf({ configs: state.configs, groups: state.groups, dragId, target: hit.target });
      if (plan.reason === "no-change") return { plan: null };
      return plan.ok ? { ...hit, plan } : null;
    };
    const move = (e) => {
      if (e.pointerId !== pointerId) return;
      const current = { x: e.clientX, y: e.clientY };
      distance = dragTravelOf({ last, current, distance });
      last = current;
      dragging = dragEnteredOf({ distance, dragging });
      if (!dragging) return;
      source.classList.add("rd-row--dragging");
      clear();
      marker = locate(e);
      if (!marker) return source.classList.add(forbidden);
      if (!marker.plan) {
        marker = null;
        return;
      }
      marker.node.classList.add(marker.style);
      if (marker.plan.configs.length || marker.head === marker.node) marker.head?.classList.add("rd-group--drop-inside");
    };
    const end = (e) => {
      if (e && e.type !== "blur" && e.pointerId !== pointerId) return;
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", end);
      view.removeEventListener("pointercancel", end);
      view.removeEventListener("blur", end);
      clear();
      source.classList.remove("rd-row--dragging");
      const released = e?.type === "pointerup";
      const plan = released && dragging && source.isConnected ? locate(e)?.plan : null;
      if (!plan) return finish(released && (dragging || dragId.kind === "config" && distance > 0), null);
      const moved = plan.configs[0];
      const orders = plan.orders.map((item) => item.configId === moved?.configId ? { ...item, group: moved.group } : item);
      finish(true, { orders, ...plan.groups.length ? { groupOrders: plan.groups } : {} });
    };
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", end);
    view.addEventListener("pointercancel", end);
    view.addEventListener("blur", end);
    return { cancel: () => end() };
  }

  // src/client-run-status.js
  var readinessLabels = /* @__PURE__ */ new Map([
    ["waiting", "等待就绪"],
    ["timeout", "就绪超时"],
    ["cancelled", "就绪检查已取消"]
  ]);
  function readinessOf(record) {
    if (record?.state !== "running" || record.environmentPending || !Number.isInteger(record.runSeq) || record.runSeq <= 0) return null;
    return record.readiness?.runSeq === record.runSeq ? record.readiness.status : null;
  }
  var readinessLabel = (record) => readinessLabels.get(readinessOf(record)) ?? null;
  function isIssue(record) {
    return record && (isUnconfirmed(record.state) || hasFailureMark(record.state) || record.logWriteFailed === true || readinessOf(record) === "timeout");
  }
  function issueRowsOf(plan, runs, loadedPath, orphanName = orphanLabelOf) {
    const rows = plan.configRows.filter((row) => isIssue(row.record));
    for (const { record } of plan.orphans) {
      if (isIssue(record)) rows.push({ kind: "orphan", record, label: orphanName(record) });
    }
    const seen = new Set(rows.map((row) => row.record.runId));
    for (const record of runs) {
      if (!record.workspace || !record.configId || record.workspace === loadedPath || seen.has(record.runId) || !isIssue(record)) continue;
      rows.push({ kind: "other", record, label: record.configLabel ?? record.configId, workspaceName: record.workspace });
      seen.add(record.runId);
    }
    return rows;
  }

  // src/shared/run-counts.js
  var RUN_COUNTS_INTERVAL_MS = 15 * 1e3;
  var RUN_COUNTS_TYPE = "run-counts";
  var countedRun = (run) => countsAsRunning(displayRunState(run)) || countsAsPendingConfirmation(run.state);
  function countSnapshot({ ok, runs }) {
    if (!ok) return { type: RUN_COUNTS_TYPE, ok: false };
    return { type: RUN_COUNTS_TYPE, ok: true, runs: runs.filter(countedRun).map(({ runId, runSeq, state }) => ({ runId, runSeq, state })) };
  }

  // src/client-run-counts.js
  function isRunCounts(data) {
    if (data?.type !== RUN_COUNTS_TYPE) return false;
    if (data?.ok === false) return true;
    if (data?.ok !== true || !Array.isArray(data.runs)) return false;
    const ids = /* @__PURE__ */ new Set();
    for (const run of data.runs) {
      if (typeof run?.runId !== "string" || !run.runId.trim() || isOnceRunId(run.runId) || ids.has(run.runId) || !Number.isSafeInteger(run.runSeq) || run.runSeq < 1 || !countedRun(run)) return false;
      ids.add(run.runId);
    }
    return true;
  }
  function countsMatch(state, snapshot) {
    if (state.runsFailed || state.storeCorrupted || !state.runsLoaded) return false;
    const active = new Map(state.runs.filter(countedRun).map((run) => [run.runId, run]));
    return active.size === snapshot.runs.length && snapshot.runs.every((run) => {
      const row = active.get(run.runId);
      return row?.runSeq === run.runSeq && row.state === run.state;
    });
  }
  var ballBadgeOf = (data) => data?.ok === true && Array.isArray(data.runs) ? data.runs.filter((run) => countsAsRunning(run.state)).length : 0;
  async function readPanelSnapshot(fetchJson, path, workspaceId, request = new AbortController()) {
    const { signal } = request;
    const deadline = setTimeout(() => request.abort(), 2 * RUN_COUNTS_INTERVAL_MS);
    const stopped = new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, code: "network" }), { once: true }));
    try {
      return await Promise.race([fetchJson(path, { signal }, workspaceId), stopped]);
    } catch (error) {
      return { ok: false, code: "network", reason: String(error?.message ?? error) };
    } finally {
      clearTimeout(deadline);
    }
  }

  // src/model/session.js
  var READ_PHASE = Object.freeze({
    IDLE: "idle",
    READING: "reading"
  });
  var READ_STEPS = Object.freeze(["workspace", "load", "correct"]);
  function createSessionState() {
    return {
      // 页面会话标识:只用于区分「同一页面会话内重新展开」与刷新
      pageSession: null,
      // 宿主当前会话给出的工作区(每次展开、每次重新加载都重取)
      target: null,
      // 最近一次读取成功的那个工作区;读取失败时保持不动
      loaded: null,
      // 已加载工作区的配置与分组;读取失败时保持上一次成功的结果
      configs: [],
      groups: [],
      // 对账提示与未归属任务(面板 /scan 带出):详情区第 5 项要显示那几句
      notes: [],
      unownedTasks: [],
      // 名额此刻被哪个配置的哪一步占着(详情区第 7 项);没人准备时为 null
      preparing: null,
      // 已加载工作区的账本修订号:分组折叠写回时带它做乐观并发
      revision: null,
      // 已加载工作区此刻的异常态:'ok' | 'config-corrupted' | 'target-unreachable' | 'not-writable'
      loadState: "ok",
      loadFailure: null,
      // 读取失败的原因详情(出错位置与原因,由读取失败提示上的「列出出错的位置和原因」用)
      loadDetail: null,
      // 读取失败时恢复入口要打开的文件路径 { workspace, tasks, supplement } | null
      loadPaths: null,
      // 读取失败、已加载工作区仍是旧的那个:列表原样保留
      staleError: null,
      // 全局运行记录
      runs: [],
      runsLoaded: false,
      runsFailed: false,
      storeCorrupted: false,
      storePath: null,
      settingsCorrupted: false,
      settingsPath: null,
      // 目标不可访问标记:由读取失败与「宿主切换只提示」共同维护
      targetUnreachable: false,
      // `.vscode` 可读不可写(置灰态,不是损坏):由成功读取的 writable 维护,修好后重新加载即清除
      notWritable: false,
      // 面板提示区:目前只有「宿主当前会话没有工作区」这一句(r24 L33),重新读取时按结果重算
      notice: null,
      busy: false
    };
  }
  var sameWorkspace = (a, b) => a !== null && b !== null && a.id === b.id && a.path === b.path;
  var NO_WORKSPACE_NOTICE = "宿主当前会话没有工作区";
  function planTargetRead({ target, loaded }) {
    if (target === null) {
      return { action: loaded === null ? "skip" : "keep", reason: "no-workspace" };
    }
    return { action: "read", target };
  }
  function applyRunsResult(state, runs) {
    if (!runs) return state;
    if (runs.corrupted) return { ...state, storeCorrupted: true, storePath: runs.storePath ?? null, runsFailed: false };
    if (!runs.ok) return { ...state, runsFailed: true };
    return {
      ...state,
      storeCorrupted: false,
      storePath: null,
      runs: runs.runs,
      preparing: runs.preparing ?? null,
      runsLoaded: true,
      runsFailed: false,
      droppedCount: runs.droppedCount ?? 0
    };
  }
  function applyReadResult(state, { target, scan, runs }) {
    const next = runs == null ? { ...state } : applyRunsResult(state, runs);
    if (scan?.settingsCorrupted !== void 0) next.settingsCorrupted = scan.settingsCorrupted === true;
    if (scan?.settingsCorrupted !== void 0) {
      next.settingsPath = scan.settingsCorrupted === true && typeof scan.settingsPath === "string" && scan.settingsPath !== "" ? scan.settingsPath : null;
    }
    if (scan === void 0 || scan === null) {
      if (next.loaded === null) next.targetUnreachable = false;
      next.notice = planTargetRead({ target: target ?? null, loaded: next.loaded }).reason === "no-workspace" ? NO_WORKSPACE_NOTICE : null;
      next.staleError = null;
      return next;
    }
    if (scan.ok === true && scan.workspace !== null) {
      next.target = scan.workspace;
      next.loaded = scan.workspace;
      next.configs = scan.configs;
      next.groups = scan.groups;
      next.revision = scan.revision ?? null;
      next.notes = scan.notes ?? [];
      next.unownedTasks = scan.unownedTasks ?? [];
      next.loadState = scan.corrupted === true ? "config-corrupted" : "ok";
      next.loadFailure = scan.corrupted === true ? scan.configFailure ?? "config/corrupted" : null;
      next.notWritable = scan.writable === false;
      next.loadDetail = null;
      next.loadPaths = null;
      next.staleError = null;
      next.targetUnreachable = false;
      next.notice = null;
      return next;
    }
    next.target = target ?? null;
    next.staleError = scan.reason ?? "config/corrupted";
    if (scan.corrupted === true) {
      next.loadState = "config-corrupted";
      next.loadFailure = scan.reason ?? "config/corrupted";
      next.loadDetail = scan.detail ?? null;
      next.loadPaths = scan.paths ?? null;
      next.targetUnreachable = false;
    } else if (scan.ok === false && scan.workspace === null) {
      next.targetUnreachable = true;
      next.loadFailure = "workspace/unavailable";
      next.loadDetail = null;
      next.loadPaths = null;
    }
    if (next.loaded === null) {
      next.configs = [];
      next.groups = [];
    }
    return next;
  }
  function loadedRows(state) {
    if (state.loaded === null) return { configs: [], runs: [] };
    return {
      configs: state.configs.filter((config) => (config.workspace ?? state.loaded.path) === state.loaded.path),
      runs: recordsInWorkspace(state.runs, state.loaded.path)
    };
  }
  function hostSwitchNotice({ state, hostWorkspace }) {
    if (hostWorkspace === null) return null;
    if (state.loaded === null) return null;
    if (sameWorkspace(hostWorkspace, state.loaded)) return null;
    return "宿主当前会话已切换，重新加载工作区后生效";
  }

  // src/shared/run-events.js
  var AI_RUN_NOTIFY_TYPE = "ai-task-run";

  // src/client.js
  window.__ModuleLoader__.load({
    id: "@mzzsfy/dsh-run-dashboard",
    factory(require2) {
      const React = require2("react");
      const ReactDOMClient = require2("react-dom/client");
      const commonTools = require2("@mzzsfy/dsh-common-tools/client");
      const { useState, useEffect, useRef, useCallback, useMemo, useReducer } = React;
      const h = (type, props, ...children) => React.createElement(type, props ?? null, ...children);
      const writeClipboard = async (text3) => {
        try {
          if (!text3 || !window.navigator?.clipboard?.writeText) return false;
          await window.navigator.clipboard.writeText(text3);
          return true;
        } catch {
          return false;
        }
      };
      function CorruptedStore({ path }) {
        const [feedback, setFeedback] = useState(null);
        return h(
          "div",
          { className: "rd-empty rd-empty--error", "data-role": "store-corrupted" },
          "运行记录文件损坏",
          path && h("div", { className: "rd-read-failure__detail", "data-role": "store-path" }, path),
          path && h("button", {
            type: "button",
            className: "rd-button",
            "data-role": "store-copy-path",
            onClick: async () => setFeedback(await writeClipboard(path) ? "已复制运行记录文件路径" : "复制失败，请手动复制上方路径")
          }, "复制路径"),
          feedback && h("div", { role: "status" }, feedback)
        );
      }
      const toolPaths = {
        console: "M2 2.5h12v11H2zM4.5 6 7 8l-2.5 2M8.5 10h3",
        more: "M3 8h.5M7.75 8h.5M12.5 8h.5",
        targets: "M2 2h12v9H2zM8 11v3M5 14h6M6 5l3 1.5L6 8z",
        sdks: "M8 1.5 14 5v6l-6 3.5L2 11V5zM2 5l6 3.5L14 5M8 8.5v6M5 3.25l6 3.5",
        other: "M1.5 3.5h13M1.5 8h13M1.5 12.5h13M4.5 2v3M11 6.5v3M6.5 11v3",
        environment: "M1 8h3l2-5 4 10 2-5h3",
        trash: "M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4m2-4v4",
        star: "M8 1.5l2 4.2 4.6.6-3.3 3.3.8 4.6L8 12l-4.1 2.2.8-4.6-3.3-3.3L6 5.7z",
        add: "M8 2v12M2 8h12",
        configs: "M1.5 4.5h3m3 0h7M1.5 11.5h7m3 0h3M4.5 3h3v3h-3zM8.5 10h3v3h-3z",
        remove: "M2 8h12",
        copy: "M5 5h9v9H5zM2 11V2h9",
        hidden: "M2 2l12 12M6 4a7 7 0 0 1 9 4l-2 2M3 5 1 8a8 8 0 0 0 10 4M6 7a2 2 0 0 0 3 3",
        visible: "M1 8Q8 -2 15 8 8 18 1 8ZM10 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
        save: "M2 2h9l3 3v9H2zM5 2v4h5V2M5 14V9h6v5",
        search: "M11 6.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10 10l4 4",
        reload: "M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33M14 2v3.33h-3.33",
        close: "M3 3l10 10M13 3 3 13"
      };
      const toolIcon = (name, className) => h("svg", {
        className,
        width: 16,
        height: 16,
        viewBox: "0 0 16 16",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true
      }, h("path", { d: toolPaths[name] }));
      const PACKAGE_NAME2 = "@mzzsfy/dsh-run-dashboard";
      const API_PREFIX = "/api/dsh-run-dashboard";
      const PANEL_ID = "run-dashboard";
      const PANEL_LABEL = "运行看板";
      const STYLE_ID2 = "rd-style";
      const ROOT_ATTR = "data-dsh-run-dashboard-root";
      const LOG_WRAP_STORAGE_KEY = "dsh-run-dashboard:log-wrap";
      const LOG_WRAP_DEFAULT = true;
      const PANEL_RECT_STORAGE_KEY = "dsh-run-dashboard:panel-rect";
      function browserStorageOf(win) {
        try {
          const host = win === void 0 ? typeof window === "undefined" ? null : window : win;
          return host?.localStorage ?? null;
        } catch {
          return null;
        }
      }
      function readLogWrap(storage) {
        if (!storage || typeof storage.getItem !== "function") return LOG_WRAP_DEFAULT;
        try {
          const raw = storage.getItem(LOG_WRAP_STORAGE_KEY);
          if (typeof raw !== "string") return LOG_WRAP_DEFAULT;
          const saved = JSON.parse(raw);
          return typeof saved === "boolean" ? saved : LOG_WRAP_DEFAULT;
        } catch {
          return LOG_WRAP_DEFAULT;
        }
      }
      function writeLogWrap(storage, enabled) {
        if (!storage || typeof storage.setItem !== "function") return false;
        try {
          storage.setItem(LOG_WRAP_STORAGE_KEY, JSON.stringify(enabled === true));
          return true;
        } catch {
          return false;
        }
      }
      function readPanelRect(storage) {
        if (!storage || typeof storage.getItem !== "function") return null;
        try {
          const raw = storage.getItem(PANEL_RECT_STORAGE_KEY);
          if (typeof raw !== "string") return null;
          const saved = JSON.parse(raw);
          if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return null;
          const { left, top, width, height } = saved;
          if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
          return { left, top, width, height };
        } catch {
          return null;
        }
      }
      function writePanelRect(storage, rect) {
        if (!storage || typeof storage.setItem !== "function" || rect === null) return false;
        try {
          const { left, top, width, height } = rect;
          storage.setItem(PANEL_RECT_STORAGE_KEY, JSON.stringify({ left, top, width, height }));
          return true;
        } catch {
          return false;
        }
      }
      const BALL_SIZE = 44;
      const BALL_SIDE = { LEFT: "left", RIGHT: "right" };
      const VIEWPORT_MARGIN = 16;
      const BALL_SNAP_THRESHOLD = 10;
      const PANEL_WIDTH = 760;
      const LIST_MIN_WIDTH = 220;
      const LOG_MIN_WIDTH = 340;
      const WIDE_SPLIT = 35;
      const PANEL_HEIGHT = 520;
      const PANEL_MIN_WIDTH = 320;
      const PANEL_BAR_HEIGHT = 40;
      const PANEL_BAR_PADDING = 8;
      const PANEL_BAR_PADDING_COMPACT = 4;
      const PANEL_RESIZE_EDGE = 4;
      const PANEL_RESIZE_CORNER = 14;
      const PANEL_RESIZE_CORNER_TOP = PANEL_BAR_PADDING;
      const PANEL_BORDER = 1;
      const DEFAULT_SPLIT = 50;
      const SPLIT_MIN = 20;
      const SPLIT_MAX = 80;
      const SPLITTER_HEIGHT = 8;
      const LIST_MIN_HEIGHT = 116;
      const LOG_MIN_HEIGHT = 116;
      const BODY_MIN_HEIGHT = LIST_MIN_HEIGHT + LOG_MIN_HEIGHT + SPLITTER_HEIGHT;
      const PANEL_MIN_HEIGHT = BODY_MIN_HEIGHT + PANEL_BAR_HEIGHT + 2 * PANEL_BORDER;
      const DRAG_THRESHOLD = 3;
      const DRAG_CLICK_MS = 250;
      const BALL_SHAKE_MS = 600;
      const BALL_SHAKE_FRAMES = [0, -4, 4, -4, 4, -2, 2, 0].map((x) => ({
        transform: x === 0 ? "none" : `translateX(${x}px) rotate(${x}deg)`
      }));
      const PANEL_RESIZE_HANDLES = {
        se: { horizontal: "end", vertical: "end" },
        sw: { horizontal: "start", vertical: "end" },
        ne: { horizontal: "end", vertical: "start" },
        nw: { horizontal: "start", vertical: "start" },
        n: { horizontal: null, vertical: "start" },
        s: { horizontal: null, vertical: "end" },
        e: { horizontal: "end", vertical: null },
        w: { horizontal: "start", vertical: null }
      };
      const MARK_VIEW = 16;
      const MARK_INNER = `<g fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round">
      <rect x="1.5" y="2.75" width="13" height="10.5" rx="2.5"/>
      <path d="M4.35 5.85L8.05 8L4.35 10.15Z" fill="currentColor" stroke-width="0.5"/>
      <path d="M10 6.75H12.1 M10 9.25H11.35"/>
    </g>`;
      const NAV_ICON = {
        [PANEL_LABEL]: `<svg xmlns="http://www.w3.org/2000/svg" width="${MARK_VIEW}" height="${MARK_VIEW}" viewBox="0 0 ${MARK_VIEW} ${MARK_VIEW}" aria-hidden="true">${MARK_INNER}</svg>`
      };
      if (window.__navicIcons !== void 0) window.__navicIcons.register(NAV_ICON);
      else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON);
      else window.__navicIconQueue = [NAV_ICON];
      const BALL_MARK_SIZE = 26;
      const BADGE_FONT_SIZE = 11;
      const BADGE_HEIGHT = 18;
      const BADGE_WIDTH = 18;
      const BADGE_WIDE_WIDTH = 23;
      const BADGE_TEXT_MIX = "18%";
      const BADGE_INSET = 3;
      const BALL_BORDER = 1;
      const LOG_TAIL_LINES = 100;
      const LOG_MAX_LINES = 5e3;
      const LOG_STEPS = [200, 400, 800, 1600, 3200];
      const LOG_LOAD_TRIGGER_PX = 40;
      const LOG_RECOVER_PAGE_LINES = 200;
      const LOG_RECOVER_MAX_PAGES = 64;
      const LOG_RECOVER_MAX_FAILURES = 3;
      const FRAME_RETRY_MIN_MS = 1e3;
      const FRAME_RETRY_MAX_MS = 30 * FRAME_RETRY_MIN_MS;
      const ONCE_REFRESH_MIN_MS = 1e3;
      const LINE_SCAN_CHUNK = 64 * 1024;
      const STATE_LABEL = {
        queued: "排队中",
        building: "编译中",
        starting: "启动中",
        running: "运行中",
        stopping: "停止处理中",
        restarting: "重启中",
        "stop-unconfirmed-live": "停止未确认",
        "stop-unconfirmed-cleanup": "停止清理未确认",
        exited: "已退出",
        stopped: "已停止",
        "failed-spawn": "启动失败",
        "failed-beforeRun": "前置失败",
        "failed-build": "编译失败",
        "failed-exit": "异常退出"
      };
      const RD_TOKENS = (root) => `
${root} {
  --rd-bg-panel: var(--dsw-alias-bg-layer-1);
  --rd-bg-subtle: var(--dsw-alias-bg-layer-2);
  --rd-bg-muted: var(--dsw-alias-bg-module-platform);
  --rd-bg-hover: var(--dsw-alias-interactive-bg-hover);
  --rd-bg-selected: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  --rd-line: var(--dsw-alias-border-l2);
  --rd-line-soft: var(--dsw-alias-border-l1);
  --rd-text: var(--dsw-alias-label-primary);
  --rd-text-2: var(--dsw-alias-label-secondary);
  --rd-text-3: var(--dsw-alias-label-tertiary);
  --rd-accent: var(--dsw-alias-brand-primary);
  --rd-ok: var(--dsw-alias-state-success-primary);
  --rd-warn: var(--dsw-alias-state-warn-primary);
  --rd-err: var(--dsw-alias-state-error-primary);
  --rd-shadow-overlay: var(--dsw-shadow-lv3);
}
`;
      const SCAN_KIND_TONES = [
        ["node", 142, 70, 38, 64],
        ["deno", 168, 70, 38, 64],
        ["python", 214, 72, 42, 68],
        ["go", 195, 72, 38, 64],
        ["rust", 18, 72, 36, 58],
        ["java", 356, 72, 42, 66],
        ["dotnet", 264, 72, 42, 66],
        ["php", 288, 71, 42, 66],
        ["ruby", 334, 72, 42, 66],
        ["elixir", 310, 70, 42, 66],
        ["scala", 238, 70, 42, 66],
        ["dart", 72, 70, 34, 54],
        ["swift", 40, 72, 36, 58]
      ];
      const scanKindTokens = (dark) => SCAN_KIND_TONES.map(([kind, hue, saturation, light, darkLight]) => `  --rd-scan-kind-${kind}: hsl(${hue} ${saturation}% ${dark ? darkLight : light}%);`).join("\n");
      const SCAN_KIND_TONE_RULES = SCAN_KIND_TONES.map(([kind]) => `.rd-editor__scan-group[data-group-type="language"][data-kind="${kind}"] { --rd-scan-tone: var(--rd-scan-kind-${kind}); }`).join("\n");
      const CSS2 = `
${RD_TOKENS(".rd-float-panel")}
${RD_TOKENS(".rd-ball, .rd-settings, .rd-settings-block, .rd-menu")}
${RD_TOKENS(".rd-editor-overlay")}
${RD_TOKENS(".rd-search-modal, .rd-deep")}
/* 扫描结果的分类识别色与选中蓝：语言色只标识语言，选中蓝不改写主操作按钮色。 */
.rd-editor-overlay {
${scanKindTokens(false)}
  --rd-scan-tone: var(--dsw-alias-label-tertiary);
  --rd-scan-active: var(--dsw-alias-state-business-primary);
}
[data-ds-dark-theme] .rd-editor-overlay {
${scanKindTokens(true)}
}
${SCAN_KIND_TONE_RULES}
/* ---------- 悬浮球:44px 固定,hairline 描边 + 双层柔和阴影 ---------- */
.rd-ball {
  position: fixed;
  z-index: 900;
  width: ${BALL_SIZE}px;
  height: ${BALL_SIZE}px;
  /* 四周有边距时用内框位置,贴边半藏的球按外框算,视觉位置才一致 */
  box-sizing: border-box;
  border-radius: 50%;
  border: 1px solid var(--rd-line);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  box-shadow: var(--dsw-shadow-lv3);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  padding: 0;
  touch-action: none;
}
.rd-ball:hover {
  border-color: var(--rd-text-3);
}
.rd-ball:active { cursor: grabbing; }
.rd-ball:focus-visible {
  outline: 2px solid var(--rd-accent);
  outline-offset: 2px;
}
/* 标志 22px 居中,取次要文本色:球面安静,只有 hover 时转主文本色 */
.rd-mark {
  display: block;
  width: 22px;
  height: 22px;
  color: var(--rd-text-2);
  transition: color 120ms;
}
.rd-ball:hover .rd-mark { color: var(--rd-text); }
/* 角标盒按最宽内容定死在 CSS 里,位置交给 JS 按同一个宽度算,渲染时不做宽度回流 */
.rd-ball-badge {
  position: absolute;
  box-sizing: border-box;
  width: ${BADGE_WIDTH}px;
  height: ${BADGE_HEIGHT}px;
  padding: 0;
  border-radius: ${BADGE_HEIGHT / 2}px;
  background: var(--rd-ok);
  /* 徽章文字压深到可读,底色 Ring 用面板底色,把数字从日志等花底上隔开 */
  color: color-mix(in srgb, var(--rd-ok) 18%, black);
  box-shadow: 0 0 0 2px var(--rd-bg-panel);
  font-size: ${BADGE_FONT_SIZE}px;
  font-weight: 600;
  line-height: ${BADGE_HEIGHT}px;
  text-align: center;
  white-space: nowrap;
  pointer-events: none;
  font-variant-numeric: tabular-nums;
}
/* 角标挂到球面内侧,四角按球的实盒与视口边缘选定;具体位置由 badgePlacementOf 算好写进行内样式 */
.rd-ball-badge--top-left,
.rd-ball-badge--top-right,
.rd-ball-badge--bottom-left,
.rd-ball-badge--bottom-right { top: 0; left: 0; }
.rd-ball-badge--wide { width: ${BADGE_WIDE_WIDTH}px; }
/* ---------- 面板外壳:工具窗形态,flat 底 + hairline + 一层大而轻的阴影 ---------- */
.rd-float-panel *, .rd-settings, .rd-settings * { box-sizing: border-box; }
.rd-float-panel {
  container: rd-panel / inline-size;
  position: fixed;
  z-index: 900;
  display: flex;
  flex-direction: column;
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  box-shadow: var(--rd-shadow-overlay);
  overflow: hidden;
  font-size: 12px;
  line-height: 1.45;
  /* 内联宽高就是外框尺寸:content-box 会让边框把它撑大,贴边时越出视口 */
  box-sizing: border-box;
}
/* 顶行只有两端控件与空白专用拖拽条。 */
.rd-float-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: ${PANEL_BAR_HEIGHT}px;
  padding: 0 ${PANEL_BAR_PADDING}px;
  border-bottom: 1px solid var(--rd-line);
  background: var(--rd-bg-panel);
  flex: 0 0 auto;
  user-select: none;
  flex-shrink: 0;
}
.rd-float-resize {
  position: absolute;
  z-index: 2;
  touch-action: none;
}
.rd-float-resize--edge:hover { background: var(--rd-line-soft); }
.rd-float-resize[data-resize="n"] {
  top: 0;
  left: 0;
  right: 0;
  height: ${PANEL_RESIZE_EDGE}px;
  cursor: ns-resize;
}
.rd-float-resize[data-resize="s"] {
  bottom: 0;
  left: 0;
  right: 0;
  height: ${PANEL_RESIZE_EDGE}px;
  cursor: ns-resize;
}
.rd-float-resize[data-resize="e"] {
  top: 0;
  right: 0;
  bottom: 0;
  width: ${PANEL_RESIZE_EDGE}px;
  cursor: ew-resize;
}
.rd-float-resize[data-resize="w"] {
  top: 0;
  left: 0;
  bottom: 0;
  width: ${PANEL_RESIZE_EDGE}px;
  cursor: ew-resize;
}
.rd-float-resize[data-resize="nw"],
.rd-float-resize[data-resize="ne"] {
  width: ${PANEL_RESIZE_CORNER_TOP}px;
  height: ${PANEL_RESIZE_CORNER_TOP}px;
}
.rd-float-resize[data-resize="sw"],
.rd-float-resize[data-resize="se"] {
  width: ${PANEL_RESIZE_CORNER}px;
  height: ${PANEL_RESIZE_CORNER}px;
}
.rd-float-resize--corner {
  z-index: 3;
}
.rd-float-resize[data-resize="nw"] { top: 0; left: 0; cursor: nwse-resize; }
.rd-float-resize[data-resize="ne"] { top: 0; right: 0; cursor: nesw-resize; }
.rd-float-resize[data-resize="sw"] { bottom: 0; left: 0; cursor: nesw-resize; }
.rd-float-resize[data-resize="se"] { bottom: 0; right: 0; cursor: nwse-resize; }
.rd-float-title { align-self: stretch; cursor: move; touch-action: none; display: flex; align-items: center; padding-inline: 6px; }
.rd-more { position: relative; }
.rd-more > summary { list-style: none; cursor: pointer; }
.rd-more > summary::-webkit-details-marker { display: none; }
.rd-more > summary svg { stroke-width: 2.5; }
.rd-more[open] > summary, .rd-more:has([data-role="previous-run"]:checked) > summary { color: var(--rd-accent); background: var(--rd-bg-hover); }
.rd-more > .rd-listbar { position: absolute; inset: calc(100% + 3px) 0 auto auto; z-index: 50; width: max-content; padding: 10px 12px; background: var(--rd-bg-panel); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); flex-direction: column; align-items: stretch; gap: 4px; overflow-y: auto; overscroll-behavior: contain; }
/* 命中整行输入框，避免按下标签时焦点先落到面板而收起菜单。 */
.rd-more .rd-listbar__switch { position: relative; min-height: 26px; }
.rd-more .rd-listbar__switch > input { inset: 0; z-index: 1; width: 100%; height: 100%; margin: 0; cursor: pointer; }
.rd-more .rd-listbar__switch:has(input[type="checkbox"]:disabled) { opacity: 0.5; }
.rd-more .rd-listbar__switch > input[type="checkbox"]:disabled { cursor: not-allowed; }
.rd-more .rd-history { justify-content: space-between; padding: 4px; }
.rd-more .rd-history__summary { font-size: 12px; line-height: 18px; color: var(--rd-text-2); }
.rd-more .rd-history__summary time { display: block; }
.rd-more__log-actions { display: flex; flex-direction: column; gap: 2px; padding-top: 4px; border-top: 1px solid var(--rd-line-soft); }
.rd-float-close {
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 0;
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.rd-float-close:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-float-reload {
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  line-height: 1;
  padding: 0;
}
.rd-float-reload:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-float-reload .rd-refresh-glyph {
  transform-box: view-box;
  transform-origin: center;
}
.rd-float-reload[data-refresh-hint="true"] .rd-refresh-glyph {
  animation: rd-refresh-attention 2.4s linear infinite;
}
@keyframes rd-refresh-attention {
  from { transform: rotate(0turn); }
  to { transform: rotate(1turn); }
}
@media (prefers-reduced-motion: reduce) {
  .rd-float-reload[data-refresh-hint="true"] .rd-refresh-glyph { animation: none; color: var(--rd-accent); }
}
/* 标题栏按 IDEA 工具窗口标题取形态:标题占满左侧并省略,动作区贴右 */
.rd-float-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-float-actions { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
.rd-float-bar :is(.rd-float-reload,.rd-float-close) { width: 28px; height: 28px; flex: none; }
.rd-float-bar .rd-toolbar-new { width: auto; padding-inline: 8px; gap: 4px; color: var(--rd-text); background: var(--dsw-alias-bg-module-platform); border: 1px solid var(--rd-line); font: inherit; font-weight: 500; }
.rd-float-bar .rd-toolbar-new:hover:enabled { background: var(--rd-bg-hover); border-color: var(--dsw-alias-border-l3); }
.rd-float-bar .rd-toolbar-new:disabled { opacity: .5; cursor: not-allowed; }
.rd-float-bar .rd-toolbar-new svg { width: 14px; height: 14px; }
@container rd-panel (max-width: 480px) {
  .rd-float-bar { padding-inline: ${PANEL_BAR_PADDING_COMPACT}px; }
  .rd-float-resize[data-resize="nw"],
  .rd-float-resize[data-resize="ne"] { width: ${PANEL_BAR_PADDING_COMPACT}px; }
  .rd-float-bar .rd-toolbar-new { width: 28px; padding: 0; background: transparent; border: none; }
  .rd-toolbar-new span { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
}
.rd-float-title .rd-workspace__title { flex: 0 1 auto; font-size: 13px; }
.rd-workspace__picker {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 1 auto;
  min-width: 0;
  min-height: 28px;
  padding-inline: 4px;
  border-radius: var(--dsw-radius-sm);
}
.rd-workspace__picker:hover { background: var(--rd-bg-hover); }
.rd-workspace__picker:has(.rd-workspace__picker__select:focus-visible) { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-workspace__picker__arrow {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 12px;
  height: 16px;
  color: var(--rd-text-3);
}
.rd-workspace__picker__arrow::before {
  content: '';
  width: 5px;
  height: 5px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
}
.rd-workspace__picker__select {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  opacity: 0;
  cursor: pointer;
  font: inherit;
}
.rd-workspace__picker__select:disabled { cursor: not-allowed; }
.rd-workspace__picker:has(.rd-workspace__picker__select:disabled):hover { background: transparent; }
.rd-float-title:has(.rd-log-source) .rd-workspace__title { max-width: 34%; }
.rd-log-source {
  display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%;
  margin-inline-start: 8px; padding: 3px 7px; border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-subtle); border: 1px solid var(--rd-line); color: var(--rd-text);
  font: inherit; cursor: pointer;
}
.rd-log-source:hover { background: var(--rd-bg-hover); }
.rd-log-source__name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rd-log-source__mode { flex: none; color: var(--rd-text-2); }
@container rd-panel (max-width: 480px) {
  .rd-float-title:has(.rd-log-source) { flex-direction: column; align-items: stretch; justify-content: center; }
  .rd-float-title:has(.rd-log-source) .rd-workspace__title { max-width: none; font-size: 11px; line-height: 14px; color: var(--rd-text-2); }
  .rd-log-source { padding: 0; line-height: 19px; margin: 0; background: transparent; border: none; }
}
.rd-float-actions .rd-float-close { margin-inline-start: 6px; }
.rd-float-bar :is(button,summary):focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
/* body 是唯一内容容器:块级默认会让 rd-panel 的 flex:1 失效塌陷,必须自己是列 flex */
.rd-float-body { flex: 1 1 auto; overflow: auto; min-height: 0; background: var(--rd-bg-panel); display: flex; flex-direction: column; }
.rd-float-body > .rd-panel { flex: 1 1 auto; min-height: 0; }
/* ---------- 通用控件:按钮 24px 高 / hairline / 4px 圆角;输入 24px ---------- */
.rd-button {
  border: 1px solid var(--rd-line);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  border-radius: var(--dsw-radius-sm);
  padding: 3px 10px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  line-height: 16px;
  height: 24px;
}
.rd-button:hover:not(:disabled) { background: var(--rd-bg-hover); }
.rd-button:disabled { opacity: 0.45; cursor: default; }
.rd-button--danger { color: var(--rd-err); border-color: color-mix(in srgb, var(--rd-err) 35%, transparent); }
.rd-button--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--rd-err) 8%, transparent); }
/* 主按钮:面板里唯一的填充 accent(保存容量 / 保存目标 / 保存 SDK / 空态新建) */
.rd-button-primary:not(:disabled) {
  background: var(--rd-accent);
  border-color: transparent;
  color: var(--dsw-alias-bg-base);
}
.rd-button-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--rd-accent) 88%, black); }
.rd-button-primary { align-self: flex-start; }
/* IDEA 运行工具条的方形图标按钮:24px 方块、14px 图形居中、hover 色带 */
.rd-icon-button {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  line-height: 1;
}
.rd-icon-button svg { display: block; }
/* 详情运行三钮的语义色:运行绿、停止红、重启中性(IDEA 运行条同款) */
.rd-icon--run { color: var(--rd-ok); }
.rd-icon--stop { color: var(--rd-err); }
.rd-input {
  font: inherit;
  font-size: 12px;
  padding: 3px 8px;
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-panel);
  color: var(--rd-text);
  height: 24px;
  min-width: 0;
  box-sizing: border-box;
}
.rd-input:focus-visible { outline: none; border-color: var(--rd-accent); }
.rd-input::placeholder { color: var(--rd-text-3); opacity: 1; }
.rd-accessible-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.rd-field-label { font-size: 11px; color: var(--rd-text-2); }
/* ---------- 面板主体:上下两区,分隔条 hairline,分区靠背景差与 hairline ---------- */
.rd-panel {
  display: flex;
  flex-direction: column;
  gap: 0;
  padding: 0;
  font-size: 12px;
  color: var(--rd-text);
  /* 深搜模态框按它定位:盖住整个面板而不是整页 */
  position: relative;
  min-height: 0;
  flex: 1 1 auto;
}
/* 列表区:自身滚动;flex-basis 0 让 flexGrow 按分隔条比例精确分配(与 splitDragOf 同一口径) */
.rd-list-pane {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-height: 0;
  overflow: auto;
  padding: 8px 8px 4px;
  flex-basis: 0;
  flex-shrink: 1;
}
/* 列表筛选与操作共用更多菜单。 */
.rd-listbar { display: flex; align-items: center; gap: 8px; padding: 2px 4px 6px; }
/* 配置列表搜索:吸在列表区顶部,滚动长列表时仍可马上改词 */
.rd-list-search {
  position: sticky;
  top: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 2px 4px 6px;
  margin-bottom: 2px;
  background: var(--rd-bg-panel);
  border-bottom: 1px solid var(--rd-line-soft);
}
.rd-list-search__row { position: relative; display: flex; align-items: center; }
.rd-list-search__icon {
  position: absolute;
  left: 8px;
  display: inline-flex;
  color: var(--rd-text-3);
  pointer-events: none;
}
.rd-list-search__icon svg { display: block; width: 14px; height: 14px; }
.rd-list-search__input { width: 100%; height: 28px; padding: 0 32px; }
.rd-list-search__input::-webkit-search-cancel-button { display: none; }
.rd-list-search__clear {
  position: absolute;
  right: 2px;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--rd-text-3);
  cursor: pointer;
}
.rd-list-search__clear:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-list-search__clear:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: 0; }
.rd-list-search__clear svg { display: block; width: 14px; height: 14px; }
.rd-list-search__summary { color: var(--rd-text-3); font-size: 11px; line-height: 16px; padding-inline: 4px; }
.rd-list-search-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 8px;
  color: var(--rd-text-3);
  font-size: 12px;
}
/* 工作区行:32px、12.5px/600 标题、底部 hairline 与列表主体隔开 */
.rd-workspace {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 4px 8px;
  border-bottom: 1px solid var(--rd-line-soft);
  margin-bottom: 4px;
}
.rd-workspace__title { flex: 1 1 auto; font-weight: 600; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-workspace__actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
/* 开关:26×14 轨道,选中转 accent */
.rd-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--rd-text-2);
  cursor: pointer;
  user-select: none;
}
.rd-switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.rd-switch__track {
  position: relative;
  width: 26px;
  height: 14px;
  border-radius: 999px;
  background: var(--rd-text-3);
  opacity: 0.55;
  transition: background 120ms;
  flex: 0 0 auto;
}
.rd-switch__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
  transition: transform 120ms;
}
.rd-switch input:checked + .rd-switch__track { background: var(--rd-accent); opacity: 1; }
.rd-switch input:checked + .rd-switch__track .rd-switch__thumb { transform: translateX(12px); }
.rd-switch input:focus-visible + .rd-switch__track { outline: 2px solid var(--rd-accent); outline-offset: 1px; }
/* ---------- 列表行:IDEA 树行形态——无边框,28px,hover 色带,选中 accent 浅底+左指示条 ---------- */
.rd-list { display: flex; flex-direction: column; gap: 2px; }
.rd-list-pane .rd-list { padding-block: 6px; min-width: 0; flex-shrink: 0; }
.rd-list .rd-row__spacer { display: none; }
.rd-row {
  --rd-ok: color-mix(in srgb, var(--dsw-alias-state-success-primary) 60%, var(--rd-text));
  --rd-err: color-mix(in srgb, var(--dsw-alias-state-error-primary) 80%, var(--rd-text));
  --rd-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 60%, var(--rd-text));
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  position: relative;
  cursor: pointer;
  min-width: 0;
}
/* 分组展开后的子行:缩进并用浅底表明从属关系 */
.rd-row--grouped { background: var(--rd-bg-subtle); }
.rd-row__label {
  font-weight: 400;
  color: var(--rd-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}
.rd-row__spacer { flex: 1 1 auto; min-width: 4px; }
/* 选中态:accent 14% 填充 + 左侧 2px accent 指示条 */
.rd-row--selected { background: var(--rd-bg-selected); }
.rd-row--selected::before {
  content: '';
  position: absolute;
  left: 0;
  top: 3px;
  bottom: 3px;
  width: 2px;
  border-radius: 1px;
  background: var(--rd-accent);
}
/* 悬停与键盘焦点:悬停窄色带不盖选中,焦点画 1px accent 内描边 */
.rd-row:hover:not(.rd-row--selected) { background: var(--rd-bg-hover); }
.rd-row:focus-visible { outline: 1px solid var(--rd-accent); outline-offset: -1px; }
.rd-row--temp { box-shadow: inset 0 0 0 1px var(--rd-accent); }
.rd-row--hidden .rd-row__label { opacity: 0.6; }
.rd-row__failed { color: var(--rd-err); font-weight: 700; flex: 0 0 auto; }
/* 辅助标记(停止处理中/停止未确认等那一句):11px 3 级色,不参与挤压 */
.rd-row__aux { font-size: 11px; color: var(--rd-text-3); white-space: nowrap; flex: 0 0 auto; }
/* 状态徽章:8px 状态点 + 11px 次级文字,不铺底色(IDEA Services 的行内状态) */
.rd-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  flex-shrink: 0;
  color: var(--rd-text-2);
  white-space: nowrap;
}
/* 运行状态使用通行交通色：绿=活动，灰=正常停止，红=异常或未确认，不跟随主题的通用状态槽位。 */
.rd-dot { display: block; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--rd-err); }
.rd-badge--preparing .rd-dot, .rd-row[data-state="stopping"] .rd-dot { background: var(--rd-ok); border-radius: 0; }
.rd-badge--running .rd-dot { background: var(--rd-ok); }
.rd-row[data-state="stop-unconfirmed-live"] .rd-dot { background: var(--rd-warn); border-radius: 0; }
.rd-badge--normal-stop .rd-dot { background: var(--rd-text-3); }
.rd-badge--idle .rd-dot { width: 10px; height: 10px; background: transparent; border: 1.5px solid var(--rd-text-3); }
.rd-muted { color: var(--rd-text-2); font-size: 12px; }
.rd-warn { color: var(--rd-warn); font-size: 12px; }
.rd-row__logfile {
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  cursor: pointer;
  font-size: 13px;
  padding: 0;
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.rd-row__logfile:hover:not(:disabled) { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-row__logslot { display: flex; align-items: center; gap: 4px; position: relative; flex: 0 0 auto; }
.rd-row__logfail {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--rd-err);
  white-space: nowrap;
  max-width: 160px;
}
.rd-row__logfail-text { overflow: hidden; text-overflow: ellipsis; }
.rd-row__logfail .rd-button { height: 20px; padding: 1px 6px; font-size: 11px; line-height: 16px; }
.rd-button__wrap { display: inline-flex; }
/* ---------- 分组头:24px,caret 靠文字字符,标题 12px/500 次级色 ---------- */
.rd-group {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  user-select: none;
  font-size: 12px;
  font-weight: 500;
  color: var(--rd-text-2);
}
.rd-group:hover { background: var(--rd-bg-hover); }
.rd-group__title { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-group[aria-busy="true"] { opacity: 0.6; cursor: progress; }
.rd-group--other { flex: none; border: 0; background: transparent; text-align: start; font-family: inherit; }
.rd-group--other:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-row__origin { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.rd-row__origin .rd-row__label { flex: none; line-height: 18px; }
.rd-row__workspace { font-size: 11px; line-height: 16px; color: var(--rd-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rd-group__caret { width: 12px; flex: 0 0 auto; font-size: 11px; color: var(--rd-text-3); text-align: center; }
.rd-group__count { font-size: 11px; color: var(--rd-text-3); font-variant-numeric: tabular-nums; }
.rd-row .rd-row__more { order: 4; margin-left: auto; flex: 0 0 28px; height: 28px; padding: 0; background: transparent; border: none; border-radius: var(--dsw-radius-sm); color: var(--rd-text-2); font: 600 16px/1 system-ui; cursor: pointer; }
.rd-row .rd-row__more:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-row .rd-badge { order: 0; flex: 0 0 18px; justify-content: center; }
.rd-row .rd-badge__text { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.rd-row .rd-detail__actions { order: 3; min-width: 32px; overflow-x: auto; flex-wrap: nowrap; scrollbar-width: thin; margin-inline-start: auto; }
.rd-row .rd-detail__actions > .rd-button__wrap { flex-shrink: 0; }
.rd-list .rd-row { gap: 4px; padding-inline: 6px 2px; height: 34px; font-size: 13px; }
.rd-list--other .rd-row { height: 40px; }
.rd-list-pane .rd-row--grouped { padding-left: 24px; }
.rd-row--selected .rd-row__label { font-weight: 600; }
.rd-row .rd-detail__actions .rd-icon-button:enabled { color: var(--rd-ok); }
.rd-row .rd-detail__actions [data-action=stop]:enabled { color: var(--rd-err); }
.rd-row :is(.rd-row__more,.rd-icon-button):focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
@media (pointer: coarse), (max-width: 570px) {
  .rd-list .rd-row { height: 38px; }
  .rd-row .rd-row__more, .rd-row .rd-detail__actions .rd-button { min-width: 32px; height: 34px; }
}
.rd-menu-log .rd-menu__item { width: 100%; }
.rd-row--selected { gap: 3px; }
.rd-row .rd-detail__actions .rd-button { border: 0; background: transparent; }
.rd-detail__actions { display: inline-flex; align-items: center; gap: 4px; flex: 0 1 auto; }
/* ---------- 提示区:无胶囊边框,按语义分层 ---------- */
.rd-notice {
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-subtle);
  color: var(--rd-text-2);
  font-size: 12px;
  line-height: 1.45;
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.rd-list-pane > .rd-notice { margin: 0 0 2px; }
/* 异常态提示:err 语义——浅 err 底 + 左 3px err 竖线 */
.rd-notice--error,
.rd-notice[data-notice-kind="error"] {
  background: color-mix(in srgb, var(--rd-err) 8%, transparent);
  color: var(--rd-text);
  box-shadow: inset 3px 0 0 0 var(--rd-err);
  border-radius: 0 4px 4px 0;
}
/* 结束提示:subtle 底 + 查看详情链接钮 */
.rd-notice--end { color: var(--rd-text-2); }
.rd-notice__action {
  border: none;
  background: transparent;
  color: var(--rd-accent);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
  flex: 0 0 auto;
}
.rd-notice__action:hover { text-decoration: underline; }
/* 「还有 N 条」收纳条:链接样式,不占一整块 */
.rd-notice--more,
.rd-notice--end-more {
  border: none;
  font-family: inherit;
  min-height: 24px;
  background: transparent;
  color: var(--rd-accent);
  cursor: pointer;
  padding: 3px 8px;
  user-select: none;
}
.rd-notice--more:hover,
.rd-notice--end-more:hover { text-decoration: underline; }
.rd-read-failure { flex-direction: column; align-items: stretch; gap: 6px; }
.rd-read-failure__hint { font-size: 12px; }
.rd-read-failure__actions { display: flex; flex-wrap: wrap; gap: 6px; }
.rd-read-failure__detail { font-size: 12px; white-space: pre-wrap; word-break: break-word; color: var(--rd-text-2); }
/* ---------- 空态:不是大片空白加居中文案,是工具窗的浅指引 ---------- */
.rd-empty {
  padding: 20px 12px;
  text-align: center;
  color: var(--rd-text-3);
  font-size: 12px;
}
.rd-empty--error { color: var(--rd-err); }
.rd-empty--guide { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 24px 16px; }
.rd-empty__desc { max-width: 520px; color: var(--rd-text-2); font-size: 14px; line-height: 22px; }
.rd-list-pane--empty > .rd-list { margin-block: auto; }
.rd-empty__actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; margin-top: 4px; }
.rd-empty__actions .rd-button-primary { align-self: auto; }
.rd-empty-new, .rd-empty-scan { margin: 0; }
/* 从项目添加运行配置:盖住整个编辑器,结果区自己滚动 */
.rd-editor__scan { position: absolute; inset: 0; z-index: 5; display: flex; flex-direction: column; background: var(--rd-bg-panel); color: var(--rd-text); outline: none; }
.rd-editor__scan > .rd-editor__detail-head { flex: none; }
.rd-editor__scan-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; }
.rd-editor__scan-subtitle, .rd-editor__scan-status, .rd-editor__scan-notice { color: var(--rd-text-2); font-size: 12px; line-height: 18px; }
.rd-editor__scan-progress { color: var(--rd-text-2); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.rd-editor__scan-search { display: flex; align-items: center; gap: 8px; }
.rd-editor__scan-filter { flex: 1 1 auto; width: auto; height: 32px; }
.rd-editor__scan-filter:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
  border-color: var(--dsw-alias-state-business-primary);
}
.rd-editor__scan .rd-button { min-height: 32px; flex: 0 0 auto; white-space: nowrap; }
.rd-editor__scan-search .rd-button, .rd-editor__scan-toolbar .rd-button { min-height: 32px; padding-inline: 12px; }
.rd-editor__scan-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--rd-scan-active) 6%, transparent);
}
.rd-editor__scan-hints { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.rd-editor__scan-filter-scope, .rd-editor__scan-collapse-scope { color: var(--rd-text-2); font-size: 12px; }
.rd-editor__scan-group-options { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-width: 0; margin-left: auto; }
.rd-editor__scan-group-option { font-size: 12px; color: var(--rd-text-2); }
.rd-editor__scan-group-option .rd-switch__track { width: 34px; height: 19px; }
.rd-editor__scan-group-option .rd-switch__thumb { top: 3px; left: 3px; width: 13px; height: 13px; }
.rd-editor__scan-group-option input:checked + .rd-switch__track .rd-switch__thumb { transform: translateX(15px); }
.rd-editor__scan-group-option input:checked + .rd-switch__track { background: var(--rd-scan-active); opacity: 1; }
.rd-editor__scan-group-option input:focus-visible + .rd-switch__track { outline: 2px solid var(--rd-scan-active); outline-offset: 1px; }
.rd-editor__scan-group-option input:disabled + .rd-switch__track { opacity: 0.5; }
.rd-editor__scan-group-option-label { color: var(--rd-text); }
.rd-editor .rd-editor__scan :is(button, summary):focus-visible { outline-color: var(--rd-scan-active); }
.rd-editor__scan-error {
  color: var(--rd-text);
  font-size: 12px;
  white-space: pre-line;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--rd-err) 45%, transparent);
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--rd-err) 8%, transparent);
}
.rd-editor__scan-empty { display: flex; flex-flow: row wrap; align-items: center; justify-content: center; gap: 8px; padding: 24px 0; text-align: center; color: var(--rd-text-2); font-size: 14px; line-height: 22px; }
.rd-editor__scan-group { display: flex; flex-direction: column; gap: 0; min-width: 0; }
.rd-editor__scan-group-head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.rd-editor__scan-group-select {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  margin-top: 2px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.rd-editor__scan-group-select--space { cursor: default; }
.rd-editor__scan-group-checkbox {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.rd-editor__scan-group-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 2px; /* 方形选框的图形圆角 */
  background: transparent;
  color: var(--dsw-alias-bg-base);
  pointer-events: none;
  transition: background 120ms, border-color 120ms;
}
.rd-editor__scan-group-box::after { content: ''; position: absolute; opacity: 0; }
.rd-editor__scan-group-checkbox:checked + .rd-editor__scan-group-box,
.rd-editor__scan-group-checkbox:indeterminate + .rd-editor__scan-group-box {
  background: var(--rd-scan-active);
  border-color: var(--rd-scan-active);
}
.rd-editor__scan-group-checkbox:checked + .rd-editor__scan-group-box::after {
  width: 4px;
  height: 8px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
  opacity: 1;
}
.rd-editor__scan-group-checkbox:indeterminate + .rd-editor__scan-group-box::after {
  width: 8px;
  height: 2px;
  background: currentColor;
  opacity: 1;
}
.rd-editor__scan-group-checkbox:focus-visible + .rd-editor__scan-group-box {
  outline: 2px solid var(--rd-scan-active);
  outline-offset: 2px;
}
.rd-editor__scan-group-checkbox:disabled { cursor: not-allowed; }
.rd-editor__scan-group-checkbox:disabled + .rd-editor__scan-group-box { opacity: 0.5; }
.rd-editor__scan-group-toggle {
  display: flex;
  align-items: flex-start;
  flex: 1 1 auto;
  gap: 8px;
  min-width: 0;
  min-height: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--rd-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.rd-editor__scan-group-toggle:hover { background: var(--rd-bg-hover); }
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head {
  background: color-mix(in srgb, var(--rd-scan-tone) 7%, transparent);
  border-radius: var(--dsw-radius-sm);
}
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head:hover {
  background: color-mix(in srgb, var(--rd-scan-tone) 11%, transparent);
}
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle:hover { background: transparent; }
.rd-editor__scan-group-arrow { flex: none; display: inline-grid; place-items: center; width: 14px; height: 24px; color: var(--rd-text-2); }
.rd-editor__scan-group-arrow::before {
  content: '';
  width: 6px;
  height: 6px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
  transition: transform 120ms ease;
}
.rd-editor__scan-group-toggle[aria-expanded="false"] .rd-editor__scan-group-arrow::before { transform: rotate(-45deg); }
.rd-editor__scan-group-glyph {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--dsw-radius-sm);
  color: var(--rd-text-3);
}
.rd-editor__scan-group-glyph svg { display: block; width: 16px; height: 16px; }
.rd-editor__scan-group-glyph--space { visibility: hidden; }
.rd-editor__scan-group[data-group-type="language"] > .rd-editor__scan-group-head > .rd-editor__scan-group-toggle > .rd-editor__scan-group-glyph {
  background: color-mix(in srgb, var(--rd-scan-tone) 12%, transparent);
  color: color-mix(in srgb, var(--rd-scan-tone) 88%, var(--rd-text));
}
.rd-editor__scan-group-label { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; padding-top: 2px; }
.rd-editor__scan-group-name { min-width: 0; font-size: 13px; font-weight: 600; line-height: 20px; overflow-wrap: anywhere; }
.rd-editor__scan-body > .rd-editor__scan-group > .rd-editor__scan-group-head .rd-editor__scan-group-name { font-size: 14px; }
.rd-editor__scan-group-meta { color: var(--rd-text-2); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.rd-editor__scan-group-count {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  min-height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--rd-text-2);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
}
.rd-editor__scan-group-items { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; }
.rd-editor__scan-group-items[hidden] { display: none; }
.rd-editor__scan-group-children {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding-left: 8px;
}
.rd-editor__scan-group-children::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  border-left: 1px solid var(--rd-line);
  pointer-events: none;
}
.rd-editor__scan-group-children--capped { padding-left: 0; }
.rd-editor__scan-group-children--capped::before { display: none; }
.rd-editor__scan-item { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; border: 0; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--rd-bg-muted) 70%, var(--rd-bg-panel)); color: var(--rd-text); font-size: 12px; }
label.rd-editor__scan-item { cursor: pointer; }
label.rd-editor__scan-item:hover { background: var(--rd-bg-hover); }
label.rd-editor__scan-item:has(.rd-editor__scan-item-checkbox:disabled) { cursor: not-allowed; }
.rd-editor__scan-item-check {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 20px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.rd-editor__scan-item-check--space { cursor: default; }
.rd-editor__scan-item-checkbox {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.rd-editor__scan-item-box {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 2px; /* 方形选框的图形圆角 */
  background: transparent;
  color: var(--dsw-alias-bg-base);
  pointer-events: none;
  transition: background 120ms, border-color 120ms;
}
.rd-editor__scan-item-box::after { content: ''; position: absolute; opacity: 0; }
.rd-editor__scan-item-checkbox:checked + .rd-editor__scan-item-box { background: var(--rd-scan-active); border-color: var(--rd-scan-active); }
.rd-editor__scan-item-checkbox:checked + .rd-editor__scan-item-box::after {
  width: 4px;
  height: 8px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: translateY(-1px) rotate(45deg);
  opacity: 1;
}
.rd-editor__scan-item-checkbox:focus-visible + .rd-editor__scan-item-box { outline: 2px solid var(--rd-scan-active); outline-offset: 2px; }
.rd-editor__scan-item-checkbox:disabled { cursor: not-allowed; }
.rd-editor__scan-item-checkbox:disabled + .rd-editor__scan-item-box { opacity: 0.5; }
.rd-editor__scan-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.rd-editor__scan-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.rd-editor__scan-label { font-weight: 500; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-editor__scan-badge { flex: none; padding: 0 6px; border: 1px solid var(--rd-line); border-radius: 999px; color: var(--rd-text-2); font-size: 11px; line-height: 16px; }
.rd-editor__scan-command-row { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.rd-editor__scan-command-prefix { flex: none; color: var(--rd-text-3); font-size: 11px; }
.rd-editor__scan-command { font-family: var(--ds-font-family-code); font-size: 12px; color: var(--rd-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.rd-editor__scan-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; color: var(--rd-text-2); font-size: 12px; overflow-wrap: anywhere; }
.rd-editor__scan-foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--rd-line-soft); background: var(--rd-bg-panel); }
.rd-editor__scan-foot-hint { flex: 1 1 240px; min-width: 0; color: var(--rd-text-2); font-size: 12px; line-height: 18px; }
.rd-editor__scan-foot-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; margin-left: auto; }
.rd-editor__scan-foot .rd-button { min-height: 32px; min-width: 76px; padding-inline: 16px; }
.rd-editor .rd-editor__banner--success {
  background: color-mix(in srgb, var(--rd-ok) 12%, transparent);
  border-bottom-color: color-mix(in srgb, var(--rd-ok) 45%, transparent);
}
.rd-editor .rd-editor__banner--success:focus-visible { outline: 2px solid var(--rd-ok); outline-offset: -2px; }
.rd-editor__scan-entry { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 8px 12px 4px; }
.rd-editor__scan-entry-button { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; }
.rd-editor__scan-entry-reason { color: var(--rd-text-3); font-size: 12px; line-height: 18px; }
@media (prefers-reduced-motion: reduce) {
  .rd-editor__scan-group-arrow::before,
  .rd-editor__scan-group-box,
  .rd-editor__scan-item-box { transition: none; }
}
@media (max-width: 700px) {
  .rd-editor__scan-body { padding: 12px 16px; }
  .rd-editor__scan-foot { padding-bottom: max(10px, env(safe-area-inset-bottom)); }
  .rd-editor__scan-foot-actions { width: 100%; margin-left: 0; }
}
/* 右键菜单:radius 6px、4px 内边距、项 24px */
.rd-menu {
  box-sizing: border-box;
  width: min(196px, calc(100vw - 8px));
  max-height: calc(100dvh - 8px);
  max-width: calc(100vw - 8px);
  overflow: auto;
  position: fixed;
  z-index: 950;
  display: flex;
  flex-direction: column;
  overscroll-behavior: contain;
  padding: 4px;
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  background: var(--rd-bg-panel);
  box-shadow: var(--rd-shadow-overlay);
}
.rd-menu__item {
  border: none;
  background: transparent;
  color: var(--rd-text);
  text-align: left;
  font: inherit;
  font-size: 13px;
  min-height: 28px;
  flex: none;
  gap: 8px;
  padding: 4px 10px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
  display: flex;
  align-items: center;
}
.rd-menu__item:is(:hover, [aria-expanded="true"]):not(:disabled) { background: var(--rd-bg-hover); }
.rd-menu[data-role="group-menu"] { z-index: 951; }
.rd-menu__item:disabled { opacity: 0.45; cursor: default; }
.rd-menu__item[data-menu-item="back"] { font-weight: 600; }
.rd-menu__item[data-menu-item="manageGroup"]::after, .rd-menu__item[data-menu-item="back"]::before {
  content: ''; width: 6px; height: 6px; border: solid var(--rd-text-2); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); margin-inline-start: auto;
}
.rd-menu__item[data-menu-item="back"]::before { transform: rotate(-135deg); margin-inline-start: 2px; }
.rd-menu__item[aria-checked="true"] { opacity: 1; color: var(--rd-accent); background: var(--rd-bg-selected); }
.rd-menu__item[aria-checked="true"]::after { content: ''; width: 5px; height: 10px; margin-inline-start: auto; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); flex: none; }
.rd-menu__name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.rd-menu__item[data-menu-item="clear"]:is(:hover,:focus-visible):enabled,
.rd-menu__item[data-menu-item="clearDeleted"]:is(:hover,:focus-visible):enabled,
.rd-menu__item[data-menu-item="batchAbandon"]:is(:hover,:focus-visible):enabled { color: var(--rd-err); background: var(--dsw-alias-interactive-bg-hover-danger); }
/* 菜单的键盘焦点项:与悬停同一底色,由方向键移动 */
.rd-menu__item:focus-visible { background: var(--rd-bg-hover); outline: none; }
/* 分组之间的分隔线:项按操作组排开 */
.rd-menu__sep { height: 1px; margin: 4px 2px; background: var(--rd-line-soft); flex: 0 0 auto; }
/* 二次确认:小模态形态,标题半粗、note 次级色、按钮右对齐 */
html:has(dialog.rd-confirm[open]) { overflow: hidden; }
.rd-confirm::backdrop { background: color-mix(in srgb, var(--dsw-alias-label-primary) 32%, transparent); }
.rd-confirm :is(button, input):focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.rd-confirm[open] {
  position: fixed;
  inset: 0;
  margin: auto;
  color: var(--rd-text);
  font: inherit;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, calc(100vw - 24px));
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 24px);
  overflow: auto;
  overflow-wrap: anywhere;
  padding: 16px;
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  background: var(--rd-bg-panel);
  box-shadow: var(--rd-shadow-overlay);
}
.rd-confirm__text { font-size: 14px; font-weight: 600; }
.rd-confirm__note { font-size: 13px; color: var(--rd-text-2); }
.rd-confirm:has(.rd-confirm__choices) { width: min(440px, calc(100vw - 24px)); }
.rd-confirm__choices {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(40dvh, 280px);
  padding: 4px;
  overflow: auto;
  border: 1px solid var(--rd-line-soft);
  border-radius: var(--dsw-radius-sm);
  background: var(--rd-bg-panel);
}
.rd-confirm__choice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 5px 6px;
  border-radius: var(--dsw-radius-sm);
  cursor: pointer;
}
.rd-confirm__choice:hover { background: var(--rd-bg-hover); }
.rd-confirm__choice--all { border-bottom: 1px solid var(--rd-line-soft); border-radius: var(--dsw-radius-sm) var(--dsw-radius-sm) 0 0; font-weight: 600; }
.rd-confirm__choice input { flex: none; margin: 2px 0 0; accent-color: var(--rd-err); }
.rd-confirm__choice-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 13px; }
.rd-confirm__choice-label { overflow-wrap: anywhere; }
.rd-confirm__choice-detail { color: var(--rd-text-2); font-size: 12px; overflow-wrap: anywhere; }
.rd-confirm__actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 8px; }
.rd-confirm .rd-button { min-height: 32px; padding-inline: 14px; }
.rd-confirm .rd-button--danger, .rd-confirm .rd-button--danger:hover:not(:disabled) { background: var(--rd-err); color: var(--dsw-alias-bg-base); }
.rd-confirm .rd-input { width: 100%; min-height: 32px; }
/* 拖放指示:插入线 2px accent;禁落区降透明 */
.rd-row--drop-before { box-shadow: 0 -2px 0 0 var(--rd-accent); }
.rd-row--drop-after { box-shadow: 0 2px 0 0 var(--rd-accent); }
.rd-row--drop-forbidden, .rd-group--drop-forbidden { opacity: 0.55; }
.rd-list-pane:has(.rd-row--drop-forbidden, .rd-group--drop-forbidden),
.rd-list-pane:has(.rd-row--drop-forbidden, .rd-group--drop-forbidden) * { cursor: not-allowed; }
.rd-row--dragging { opacity: 0.6; }
.rd-sort-grip {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px; padding: 0;
  border: 0; border-radius: var(--dsw-radius-sm); color: var(--rd-text-2); background: transparent;
  touch-action: none; user-select: none; cursor: grab;
}
.rd-sort-grip::before {
  content: ''; width: 12px; height: 2px; border-radius: 999px;
  background: currentColor; box-shadow: 0 -4px currentColor, 0 4px currentColor;
}
.rd-sort-grip:hover { color: var(--rd-text); background: var(--rd-bg-hover); }
.rd-sort-grip:active { cursor: grabbing; }
.rd-sort-grip:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
@media (pointer: coarse) { .rd-sort-grip { width: 44px; height: 44px; } }
.rd-group--drop-inside { outline: 2px dashed var(--rd-accent); outline-offset: -2px; border-radius: var(--dsw-radius-sm); }
/* 分隔条:1px hairline 居中在 8px 命中区里,hover/拖时转 accent 提示可拖 */
.rd-splitter {
  flex: 0 0 auto;
  height: 8px;
  cursor: row-resize;
  touch-action: none;
  background: linear-gradient(var(--rd-line), var(--rd-line)) center / 100% 1px no-repeat;
}
.rd-splitter { display: grid; place-items: center; }
.rd-splitter::after { content: ''; width: 32px; height: 3px; border-radius: 2px; background: var(--rd-text-3); }
.rd-splitter:is(:hover, :focus-visible, :active)::after { background: var(--rd-accent); }
.rd-splitter:is(:hover, :focus-visible, :active) { background: linear-gradient(var(--rd-accent), var(--rd-accent)) center / 100% 1px no-repeat; }
.rd-panel[data-layout="columns"] { flex-direction: row; }
.rd-panel[data-layout="columns"] > :is(.rd-list-pane, .rd-log-pane) { min-width: 0; padding: 0; }
.rd-panel[data-layout="columns"] > .rd-list-pane { background: var(--dsw-alias-bg-module-platform); }
.rd-float-body > .rd-panel[data-layout="rows"] { min-height: ${BODY_MIN_HEIGHT}px; }
.rd-panel[data-layout="rows"] > .rd-list-pane { padding: 0 6px; }
.rd-panel[data-layout="rows"] > .rd-log-pane { padding: 0; }
.rd-panel[data-layout="columns"] .rd-workspace { padding: 0 6px 0 12px; min-height: 28px; border-color: var(--rd-line); }
.rd-panel[data-layout="columns"] .rd-listbar { padding-inline: 12px; }
.rd-panel[data-layout="columns"] .rd-list { padding-inline: 8px; }
.rd-panel[data-layout="columns"] .rd-group--other { margin-inline: 8px; }
.rd-splitter[aria-orientation="vertical"] { width: 8px; height: auto; cursor: col-resize; background-size: 1px 100%; }
.rd-splitter[aria-orientation="vertical"]::after { width: 3px; height: 32px; }
.rd-splitter:focus-visible::after { outline: 2px solid var(--rd-accent); outline-offset: 2px; }
.rd-panel .rd-log-pane > .rd-empty { margin: auto; }
.rd-log-pane .rd-log-guide { text-align: center; overflow-wrap: anywhere; }
.rd-log-guide > svg { display: block; margin: 0 auto 12px; width: 32px; height: 32px; color: var(--rd-text-3); stroke-width: 1; }
.rd-logview .rd-logbox > .rd-log-guide { margin: auto; text-align: center; padding: 8px; }
.rd-log-pane .rd-logbox { border: none; border-radius: 0; overflow: auto; }
.rd-log-pane { container: rd-console / size; }
@container rd-console (max-height: 156px) {
  .rd-log-guide > svg { display: none; }
  .rd-logview .rd-logbox > .rd-log-guide { padding-block: 2px; }
}
.rd-log-pane .rd-log-guide strong { display: block; font-size: 13px; font-weight: 600; color: var(--rd-text); margin-bottom: 4px; }
.rd-log-pane .rd-log-guide span { color: var(--rd-text-2); line-height: 1.5; }
/* ---------- 设置页:分区卡片 = subtle 底 + hairline + 8px 圆角 ---------- */
.rd-settings { container-type: inline-size; display: flex; flex-direction: column; gap: 16px; font-size: 14px; line-height: 22px; padding: 12px; min-width: 0; width: 100%; max-width: 560px; color: var(--rd-text); }
.rd-settings [hidden] { display: none !important; }
.rd-settings > h2 { margin: 0; font: inherit; font-size: 18px; font-weight: 600; }
/* L1 设置类:pill 容器 + 选中 wash 底,与宿主设置页同一语言 */
.rd-settings-tabs { display: flex; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); overflow-x: auto; }
.rd-settings-tab { flex: 1 0 auto; flex-basis: 0; min-width: max-content; border: 0; background: transparent; cursor: pointer; padding: 0 8px; height: 32px; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 13px; line-height: 20px; color: var(--rd-text-2); white-space: nowrap; }
.rd-settings-tab:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-settings-tab, .rd-settings .rd-button:not([hidden]) { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.rd-settings .rd-button-primary { align-self: auto; }
.rd-settings .rd-field-label { font-size: 13px; color: var(--rd-text-2); }
/* 纵向表单里 rd-field 不吃 120px 高度 basis(那是横向 field-row 的宽度 basis) */
.rd-settings .rd-field { flex: 0 1 auto; }
.rd-settings .rd-field-row > .rd-field { flex: 1 1 152px; }
.rd-settings .rd-field-row > .rd-field-row { flex: 1 1 100%; min-width: 0; }
.rd-settings .rd-input, .rd-settings .rd-button:not(.rd-icon-button) { min-height: 36px; font-size: 14px; padding-inline: 12px; }
.rd-settings .rd-button:focus-visible, .rd-settings summary:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: 2px; }
.rd-settings :is(button, input, select):disabled { opacity: 0.5; cursor: not-allowed; }
.rd-settings .rd-warn { overflow-wrap: anywhere; }
.rd-settings .rd-input { border-color: var(--dsw-alias-border-l3); }
.rd-settings .rd-input:focus-visible { outline: 2px solid var(--rd-bg-selected); border-color: var(--rd-accent); }
.rd-settings .rd-new-target { gap: 12px; }
.rd-settings .rd-empty { padding: 8px 0; font-size: 13px; text-align: start; color: var(--rd-text-2); }
.rd-settings svg { flex: none; }
.rd-settings .rd-icon-button { width: 28px; height: 28px; padding: 0; background: transparent; border: none; color: var(--rd-text-2); }
.rd-settings .rd-icon-button:hover:not(:disabled) { color: var(--rd-accent); background: var(--rd-bg-hover); }
.rd-settings .rd-delete:hover:not(:disabled) { color: var(--rd-err); }
.rd-settings .rd-icon-button:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
@container (max-width: 420px) {
  .rd-settings .rd-settings-tab { flex-direction: column; height: 48px; padding: 0 4px; gap: 2px; font-size: 12px; }
}
.rd-settings-tab[aria-selected="true"] { background: var(--rd-bg-selected); color: var(--rd-text); font-weight: 600; }
.rd-settings-tab:focus-visible, .rd-settings-panel:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
/* 二级分组 tab:与顶层页签同一 pill 语言,密度低一档 */
.rd-settings-subtabs { display: flex; justify-self: start; gap: 2px; padding: 2px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-module-platform); max-width: 100%; overflow-x: auto; }
.rd-settings-subtab { border: 0; background: transparent; cursor: pointer; padding: 0 12px; height: 28px; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 13px; color: var(--rd-text-2); white-space: nowrap; }
.rd-settings-subtab:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-settings-subtab[aria-selected="true"] { background: var(--rd-bg-selected); color: var(--rd-text); font-weight: 600; }
.rd-settings-subtab:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-settings-panel:not([hidden]) { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.rd-settings-panel[hidden] { display: none; }
.rd-settings-block, .rd-settings-management > section {
  border: 1px solid var(--rd-line);
  border-radius: var(--dsw-radius-md);
  background: var(--rd-bg-panel);
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rd-settings-management, .rd-settings-block { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.rd-settings-section-head, .rd-settings-editor__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.rd-settings-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.rd-settings-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.rd-settings-count { display: inline-flex; align-items: center; min-height: 20px; padding: 0 8px; border: 1px solid var(--rd-line-soft); border-radius: var(--dsw-radius-sm); background: var(--rd-bg-subtle); color: var(--rd-text-2); font-size: 12px; line-height: 18px; white-space: nowrap; }
.rd-settings-editor__title { margin: 0; font-size: 14px; font-weight: 600; line-height: 22px; color: var(--rd-text); }
.rd-settings-management > .rd-settings-editor { gap: 12px; background: var(--rd-bg-subtle); border-color: var(--rd-line-soft); }
.rd-settings-card { gap: 10px; }
.rd-settings-card > .rd-settings-section-head { padding-bottom: 4px; }
.rd-settings-editor__actions { padding-top: 12px; border-top: 1px solid var(--rd-line-soft); justify-content: flex-end; }
.rd-sdk-profile-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.rd-settings-column { display: flex; flex-direction: column; min-width: 0; gap: 10px; }
.rd-settings-column .rd-input { width: 100%; min-width: 0; box-sizing: border-box; }
.rd-settings-disclosure { border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); background: var(--rd-bg-panel); padding: 12px 16px; }
.rd-settings-disclosure > summary { cursor: pointer; font-weight: 600; color: var(--rd-text); }
.rd-settings-disclosure[open] > summary { margin-bottom: 8px; }
.rd-sdk-profiles { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding-top: 12px; }
.rd-sdk-profiles .rd-settings-list { max-height: min(36vh, 320px); overflow-y: auto; }
.rd-sdk-profiles .rd-settings-item { padding-block: 0; }
.rd-sdk-profile-pick { padding: 8px 12px; background: transparent; border: 0; font: inherit; text-align: start; cursor: pointer; }
.rd-sdk-profile-pick:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-settings summary { cursor: pointer; font-weight: 500; }
.rd-settings summary + .rd-field { margin-top: 8px; }
.rd-sdk-profiles fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.rd-sdk-field { position: relative; display: flex; flex-direction: column; gap: 8px; padding-block: 12px; border-top: 1px solid var(--rd-line); }
.rd-sdk-field > .rd-button { align-self: flex-start; }
.rd-sdk-field:has(> .rd-sort-grip) { padding-inline-start: 36px; }
.rd-sdk-field > .rd-sort-grip { position: absolute; inset-inline-start: 0; top: 12px; }
@media (pointer: coarse) { .rd-sdk-field:has(> .rd-sort-grip) { padding-inline-start: 52px; } }
.rd-settings-hint { overflow-wrap: anywhere; }
.rd-settings .rd-field-row { align-items: end; }
@media (pointer: coarse), (max-width: 570px) {
  .rd-settings .rd-input, .rd-settings .rd-button, .rd-menu .rd-menu__item { min-height: 36px; font-size: 14px; }
  .rd-menu { max-height: min(72dvh, 520px); }
}
.rd-settings-column .rd-field-row:empty { display: none; }
.rd-settings-title { font-weight: 600; font-size: 14px; margin: 0; color: var(--rd-text); }
.rd-settings-hint { color: var(--rd-text-2); font-size: 13px; line-height: 1.5; }
.rd-settings-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0; border-top: 1px solid var(--rd-line-soft); }
.rd-settings-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 36px;
  border-bottom: 1px solid var(--rd-line-soft);
  padding: 6px 2px;
}
.rd-settings-name { flex: 1 1 110px; min-width: 0; overflow-wrap: anywhere; color: var(--rd-text); }
.rd-sdk-instance-name { flex: 0 1 9em; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.rd-settings-item:hover { background: var(--rd-bg-hover); }
.rd-settings-item[aria-current="true"] { background: var(--rd-bg-selected); box-shadow: inset 2px 0 var(--rd-accent); }
.rd-settings-tag { color: var(--rd-text-2); font-size: 12px; overflow-wrap: anywhere; }
.rd-settings-item .rd-row__actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-inline-start: auto; }
.rd-server-head, .rd-server-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; justify-content: space-between; }
.rd-settings .rd-server-head .rd-button { font-size: 13px; min-height: 28px; padding-inline: 8px; }
.rd-server-list { padding-top: 8px; gap: 4px; }
.rd-server-row { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 40px; padding: 8px 12px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; cursor: pointer; color: var(--rd-text); font: inherit; text-align: start; }
.rd-server-row svg { color: var(--rd-text-2); }
.rd-server-name { min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.rd-server-row .rd-settings-tag { margin-inline-start: auto; min-width: 0; font-size: 13px; }
.rd-server-row:hover:not(:disabled) { background: var(--rd-bg-hover); }
.rd-server-row[aria-current="true"] { background: var(--rd-bg-selected); box-shadow: inset 2px 0 var(--rd-accent); }
.rd-server-row:focus-visible { outline: 2px solid var(--rd-accent); outline-offset: -2px; }
.rd-server-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.rd-server-fields:not([data-auth="password"]) .rd-field:has([data-settings="docker-server-username"]),
.rd-server-fields .rd-field:only-child, .rd-server-fields .rd-field:has([data-settings="docker-server-ssh-host"]):last-child { grid-column: 1 / -1; }
.rd-server-switch { font-size: 14px; color: var(--rd-text); gap: 8px; min-height: 32px; align-self: flex-start; }
.rd-server-switch .rd-switch__track { width: 34px; height: 19px; }
.rd-server-switch .rd-switch__thumb { width: 13px; height: 13px; top: 3px; left: 3px; }
.rd-server-switch input:checked + .rd-switch__track .rd-switch__thumb { transform: translateX(15px); }
.rd-server-actions { justify-content: flex-end; padding-top: 12px; border-top: 1px solid var(--rd-line-soft); }
.rd-server-actions .rd-delete { margin-inline-end: auto; background: transparent; border-color: transparent; color: var(--rd-err); }
.rd-server-actions .rd-delete:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
.rd-server-confirm span { flex: 1 1 160px; overflow-wrap: anywhere; }
.rd-server-confirm .rd-button:last-child, .rd-server-confirm .rd-button:last-child:hover:enabled { background: var(--rd-err); border-color: transparent; color: var(--dsw-alias-bg-base); }
@container (max-width: 420px) {
  .rd-server-fields { grid-template-columns: minmax(0, 1fr); }
  .rd-settings-subtab { padding-inline: 8px; }
  .rd-settings .rd-server-actions .rd-button { padding-inline: 8px; font-size: 13px; }
  .rd-server-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .rd-server-actions .rd-delete { margin-inline-end: 0; }
  .rd-server-actions .rd-delete[hidden] + button, .rd-server-confirm span { grid-column: 1 / -1; }
  .rd-server-row { flex-wrap: wrap; gap: 4px 8px; }
  .rd-server-row .rd-settings-tag { flex-basis: 100%; padding-inline-start: 24px; }
}
.rd-environments .rd-settings-item { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
.rd-environments .rd-settings-tag { text-align: end; }
.rd-new-target { display: flex; flex-direction: column; gap: 8px; }
.rd-field-row { display: flex; flex-wrap: wrap; gap: 8px; }
.rd-field { display: flex; flex-direction: column; gap: 2px; flex: 1 1 120px; min-width: 0; }
/* 勾选行:横排,checkbox 取 accent,不再跟随 rd-field 的纵向字段布局 */
label.rd-field:has(> input[type="checkbox"]) { flex-direction: row; align-items: center; gap: 8px; flex: 1 1 auto; }
label.rd-field:has(> input[type="checkbox"]) input[type="checkbox"] { width: 14px; height: 14px; margin: 0; accent-color: var(--rd-accent); }
/* 工具行与行内标题:工作区行右侧的按钮组、列表头的大标题(结构保留,样式并入 rd-workspace) */
.rd-toolbar { display: flex; align-items: center; gap: 8px; }
.rd-title { font-size: 12px; font-weight: 600; margin-right: auto; }
/* ---------- 浅搜索条:IDEA 控制台内嵌查找条(A 组已做暗色适配,保持) ---------- */
.rd-find {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  background: var(--dsw-alias-bg-layer-2);
  flex-wrap: wrap;
  flex: 0 0 auto;
}
.rd-find__input {
  flex: 1 1 160px;
  min-width: 120px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  padding: 2px 8px;
  height: 22px;
  font-size: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-sizing: border-box;
}
.rd-find__input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
/* 日志框内嵌查找条(暗色适配):与日志底色同一稿,输入框/按钮用 IDE 暗色 */
.rd-logbox .rd-find {
  position: relative;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  border-radius: 0;
  padding: 4px 36px 4px 6px;
  gap: 2px;
}
.rd-logbox .rd-find__input {
  flex: 1 1 84px;
  min-width: 84px;
  height: 24px;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  caret-color: currentColor;
  outline: none;
}
.rd-logbox .rd-find__input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.rd-logbox .rd-find .rd-button {
  height: 24px;
  min-width: 24px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.rd-logbox .rd-find .rd-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.rd-logbox .rd-find .rd-button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
.rd-logbox .rd-find .rd-button:disabled { opacity: 0.5; cursor: not-allowed; }
.rd-logbox .rd-find .rd-find__toggle--on {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-brand-primary);
  font-weight: 600;
}
.rd-logbox .rd-find .rd-find__toggle--on:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent); }
.rd-logbox .rd-find__count { color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums; padding: 0 4px; }
.rd-logbox .rd-find .rd-find__close { position: absolute; top: 4px; right: 6px; font-size: 16px; width: 24px; padding: 0; }
.rd-logbox .rd-find + .rd-log { border-top: none; }
.rd-find__toggle--on { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--dsw-alias-label-primary); font-weight: 600; }
.rd-find__count { flex: 0 0 auto; white-space: nowrap; }
.rd-find .rd-button { height: 22px; padding: 2px 8px; }
.rd-find__close { border: none; background: transparent; width: 24px; padding: 0; color: var(--dsw-alias-label-secondary); }
.rd-find__close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
/* 命中高亮:行内自己成段,不改日志文本本身;当前命中按 IDEA 的当前处颜色加深 */
.rd-find-hit { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 22%, transparent); color: inherit; border-radius: 2px; }
.rd-log .rd-find-hit { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 22%, transparent); color: inherit; }
.rd-log .rd-find-hit--current { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); outline: 1px solid var(--dsw-alias-state-warn-primary); }
/* ---------- 深搜模态框:盖住面板,头部 hairline、列表行 hover 色带 ---------- */
.rd-deep {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--rd-bg-panel);
  z-index: 20;
  border-radius: inherit;
}
.rd-deep__head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--rd-line-soft);
  flex: 0 0 auto;
}
.rd-deep__title { flex: 0 0 auto; font-weight: 600; font-size: 12px; }
.rd-deep__close {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--rd-text-2);
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--dsw-radius-sm);
  font-size: 16px;
  line-height: 1;
}
.rd-deep__close:hover { background: var(--rd-bg-hover); color: var(--rd-text); }
.rd-deep__list { flex: 1 1 auto; overflow-y: auto; padding: 4px 0; min-height: 0; }
.rd-deep__item {
  display: flex;
  gap: 8px;
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--rd-text);
  padding: 2px 12px;
  font-size: 12px;
  cursor: pointer;
  border-radius: 0;
}
.rd-deep__item:hover { background: var(--rd-bg-hover); }
.rd-deep__summary { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-deep__detail { border-top: 1px solid var(--rd-line-soft); max-height: 50%; overflow-y: auto; padding: 6px 12px; font-size: 12px; color: var(--rd-text-2); }
.rd-deep { overflow: auto; }
.rd-deep__controls { display: grid; grid-template-columns: minmax(0,1fr) auto; padding: 6px 10px; gap: 6px; }
.rd-deep__controls input { min-width: 0; background: var(--rd-bg-panel); color: var(--rd-text); border: 1px solid var(--rd-line); border-radius: var(--dsw-radius-md); padding: 5px 8px; font: inherit; }
.rd-deep__flags, .rd-deep__controls small { grid-column: 1 / -1; display: flex; gap: 5px; flex-wrap: wrap; overflow-wrap: anywhere; }
.rd-deep__flags [aria-pressed=true] { background: var(--rd-bg-selected); color: var(--rd-accent); border-color: currentColor; }
.rd-deep__list { min-height: 64px; }
.rd-deep__context { padding: 4px 0; overflow: auto; flex: 0 0 40%; }
.rd-deep__context-line { display: flex; gap: 8px; padding: 1px 12px; font-size: 12px; color: var(--rd-text); }
.rd-deep__context-line--hit { background: var(--rd-bg-selected); }
.rd-deep__pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid var(--rd-line-soft);
  flex: 0 0 auto;
}
.rd-deep .rd-log-error { margin: 12px; }
.rd-deep .rd-empty { padding: 16px; }
/* 日志控制台沿用宿主主题与等宽字体,按 L3 密度显示。 */
.rd-log {
  flex: 0 1 auto;
  min-height: 0;
  overflow: auto;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border: none;
  border-radius: var(--dsw-radius-sm);
  padding: 6px 0 10px;
  font-family: var(--ds-font-family-code);
  font-variant-ligatures: none;
  font-size: 12px;
  line-height: 18px;
  tab-size: 4;
  cursor: default;
}
.rd-log:has(.rd-log-line) { flex-grow: 1; }
.rd-log *,
.rd-log *::before,
.rd-log *::after { box-sizing: border-box; }
.rd-log::selection,
.rd-log *::selection { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.rd-log::-webkit-scrollbar { width: 8px; height: 8px; }
.rd-log::-webkit-scrollbar-track { background: transparent; }
.rd-log::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-sm); }
.rd-log::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-label-tertiary); }
.rd-log::-webkit-scrollbar-corner { background: transparent; }
/* 贴底时日志区取得焦点:IDEA 控制台的焦点态是顶部一条强调线 */
.rd-log:focus { outline: none; }
.rd-log:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
/* 每行是「行号列 + 正文」两段,长行折成多行时行号只标在第一折 */
.rd-log-line { display: flex; align-items: flex-start; padding: 0 12px 0 0; }
.rd-log-tail { color: var(--rd-text-2); padding-inline-end: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.rd-log-tail :is([data-item="failure"], [data-item="log-write-failed"], [data-item="rejected"]) { color: color-mix(in srgb, var(--rd-err) 75%, var(--rd-text)); }
.rd-log-line:hover { background: var(--dsw-alias-interactive-bg-hover); }
.rd-log-text {
  flex: 1 1 auto;
  min-width: 0;
  padding-right: 4px;
  /* 默认自动换行:长行折成多行,行号只标在第一折 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-all;
}
/* 关闭自动换行:正文按原样横向延伸,由日志区横向滚动 */
.rd-log--nowrap .rd-log-line { width: max-content; min-width: 100%; }
.rd-log--nowrap .rd-log-text { white-space: pre; overflow-wrap: normal; word-break: normal; }
/* 异常/错误输出按 IDEA 控制台的错误色 */
.rd-log-text--error { color: var(--dsw-alias-state-error-primary); }
/* 日志视图:「查找条 + 控制台」同处一个框内,对齐 IDEA 控制台内嵌查找条 */
.rd-logview { position: relative; display: flex; flex-direction: column; gap: 0; min-height: 0; flex: 1 1 auto; }
.rd-logbox { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); overflow: hidden; }
.rd-log-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  padding: 0 8px 8px;
  flex-basis: 0;
  flex-shrink: 1;
}
/* 瞬时提示:悬浮不占位、不拦截点击,5 秒自消 */
.rd-toast {
  position: absolute;
  top: 62px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 3;
  pointer-events: none;
  padding: 4px 12px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsw-shadow-lv3);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}
/* 已到开头:日志流顶部的小字标记,不可点 */
.rd-log-start { color: var(--dsw-alias-label-tertiary); font-size: 11px; font-style: italic; padding: 2px 12px 4px 52px; user-select: none; }
/* 缺口分隔条:在行流里的分隔条,上方是已显示的旧行,下方是重拉读到的行 */
.rd-log-gap {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 12px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  white-space: nowrap;
  user-select: none;
}
.rd-log-gap::before,
.rd-log-gap::after {
  content: '';
  flex: 1 1 auto;
  border-top: 1px dashed var(--dsw-alias-border-l3);
}
/* 新输出提示固定于日志视图右下角。 */
.rd-log-new {
  position: absolute;
  right: 14px;
  bottom: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 12px;
  border: none;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--dsw-shadow-lv3);
}
.rd-log-new:hover { background: var(--dsw-alias-button-primary-hover); }
.rd-log-new:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
.rd-log-error {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.5;
  padding: 6px 10px;
  border-left: 2px solid var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
}
.rd-log .rd-log-error,
.rd-logbox .rd-log-error { margin: 6px 8px 0; }
.rd-log-error > button { margin-inline-start: auto; }
/* 行号列始终显示,窄到放不下时自身横向滚动;行内容靠折行 */
.rd-log-no {
  flex: 0 0 auto;
  min-width: 4em;
  max-width: 6em;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  white-space: nowrap;
  padding: 0 10px 0 12px;
  text-align: right;
  color: var(--dsw-alias-label-tertiary);
  user-select: none;
  border-right: 1px solid var(--dsw-alias-border-l2);
  margin-right: 10px;
  font-variant-numeric: tabular-nums;
}
.rd-log-no::-webkit-scrollbar { display: none; }
/* 空态:在暗色控制台框内左对齐小字;未选中/无记录等框外空态仍沿用面板空态色 */
.rd-logbox .rd-empty { padding: 20px 16px; text-align: left; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.rd-logbox .rd-empty .rd-muted { color: var(--dsw-alias-label-tertiary); font-size: 12px; margin-top: 2px; }
.rd-log-pane > .rd-empty { padding: 20px 12px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
/* 深搜列表里的行号:在浅底模态框里,分隔线与文字用 rd token */
.rd-deep .rd-log-no {
  min-width: 3em;
  color: var(--dsw-alias-label-tertiary);
  border-right: none;
  margin-right: 0;
  overflow-x: visible;
  font-variant-numeric: tabular-nums;
}
/* 查找条内嵌时日志控制台的上角收平,两段拼成同一个框 */
.rd-logbox .rd-find + .rd-log { border-top-left-radius: 0; border-top-right-radius: 0; }
`;
      const ensureStyle = (doc) => {
        const existing = doc.getElementById(STYLE_ID2);
        if (existing !== null) {
          existing.setAttribute("data-plugin", PACKAGE_NAME2);
          return;
        }
        const style = doc.createElement("style");
        style.id = STYLE_ID2;
        style.setAttribute("data-plugin", PACKAGE_NAME2);
        style.textContent = CSS2;
        doc.head.appendChild(style);
      };
      const PANEL_HEADER = "x-dsh-panel-id";
      function panelIdOf(randomId) {
        const hex = String(randomId()).replace(/[^0-9a-z]/gi, "");
        return `${PANEL_ID}-${hex.slice(0, 16)}`;
      }
      const PANEL_ID_VALUE = panelIdOf(
        () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36)}`
      );
      const WORKSPACE_HEADER = "x-dsh-workspace-id";
      const seqQuery = (runSeq) => Number.isInteger(runSeq) && runSeq > 0 ? `&runSeq=${runSeq}` : "";
      const requestHeaders = (init, workspaceId = null) => {
        const headers = { "content-type": "application/json", ...init?.headers ?? {} };
        if (currentSessionId !== null) headers[SESSION_HEADER] = currentSessionId;
        if (typeof workspaceId === "string" && workspaceId !== "") headers[WORKSPACE_HEADER] = workspaceId;
        headers[PANEL_HEADER] = PANEL_ID_VALUE;
        return headers;
      };
      const fetchJson = async (path, init, workspaceId = null) => {
        const response = await fetch(`${API_PREFIX}${path}`, { ...init, headers: requestHeaders(init, workspaceId) });
        if (!response.ok) {
          const error = new Error(`HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        return response.json();
      };
      const fetchScanJson = async (path, init, workspaceId = null, onProgress = null) => {
        const headers = requestHeaders(init, workspaceId);
        headers.accept = "application/x-ndjson";
        const response = await fetch(`${API_PREFIX}${path}`, { ...init, headers });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentType = typeof response.headers?.get === "function" ? response.headers.get("content-type") ?? "" : "";
        if (!contentType.toLowerCase().includes("application/x-ndjson")) return response.json();
        if (response.body === null || typeof response.body?.getReader !== "function") {
          throw new Error("流式识别响应不可读取");
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finalResult;
        let hasResult = false;
        let done = false;
        const consumeLine = (line) => {
          const text3 = line.trim();
          if (text3 === "") return;
          const frame = JSON.parse(text3);
          if (frame?.kind === "progress") {
            onProgress?.(frame.progress ?? null);
            return;
          }
          if (frame?.kind === "result") {
            finalResult = frame.result;
            hasResult = true;
          }
        };
        try {
          while (!hasResult) {
            const step = await reader.read();
            done = step.done;
            if (done) break;
            buffer += decoder.decode(step.value, { stream: true });
            let newline = buffer.indexOf("\n");
            while (newline >= 0) {
              const line = buffer.slice(0, newline);
              buffer = buffer.slice(newline + 1);
              consumeLine(line);
              if (hasResult) break;
              newline = buffer.indexOf("\n");
            }
          }
          if (!hasResult) {
            buffer += decoder.decode();
            if (buffer.trim() !== "") consumeLine(buffer);
          }
          if (!hasResult) throw new Error("流式识别响应缺少结果帧");
          if (!done) await reader.cancel().catch(() => {
          });
          return finalResult;
        } catch (error) {
          await reader.cancel().catch(() => {
          });
          throw error;
        } finally {
          reader.releaseLock();
        }
      };
      function frameStreamUrl({ runId = null, runSeq = null, atByte = null, workspaceId = null }) {
        const params = new URLSearchParams({ clientId: PANEL_ID_VALUE });
        if (typeof runId === "string" && runId !== "") params.set("runId", runId);
        if (workspaceId !== null) params.set("workspaceId", workspaceId);
        if (typeof runSeq === "number") params.set("seq", String(runSeq));
        if (typeof atByte === "number") params.set("at", String(atByte));
        return `${API_PREFIX}/events?${params.toString()}`;
      }
      const GLOBAL_FRAME_KINDS = ["state", "end"];
      function acceptsOnGlobal(frame) {
        return frame !== null && typeof frame === "object" && GLOBAL_FRAME_KINDS.includes(frame.kind);
      }
      function endNoticeStep({ frame, before, next, configOf, showHidden, anomaly, loadedPath, notices, shown }) {
        const runId = frame?.runId;
        if (typeof runId !== "string" || runId === "") return null;
        const prior = before.find((row) => row.runId === runId) ?? null;
        const after = next.find((row) => row.runId === runId) ?? null;
        if (after === null) {
          if (prior === null && (notices ?? []).some((item) => item.runId === runId) === false && shown.has(runId) === false) return null;
          const nextShown2 = new Set(shown);
          nextShown2.delete(runId);
          return { notices: dropEndNotice(notices, runId), shown: nextShown2 };
        }
        if (CONFIRMED_TERMINAL.has(after.state) === false) {
          if (prior !== null && CONFIRMED_TERMINAL.has(prior.state) === true) {
            const nextShown2 = new Set(shown);
            nextShown2.delete(runId);
            return { notices: dropEndNotice(notices, runId), shown: nextShown2 };
          }
          return null;
        }
        if (shown.has(runId) === true) return null;
        const notice = endNoticeOf({
          before: prior,
          after,
          config: configOf(after.configId) ?? null,
          showHidden,
          anomaly,
          loadedPath
        });
        if (notice === null) return null;
        const nextShown = new Set(shown);
        nextShown.add(runId);
        return { notices: recordEndNotice(notices, notice), shown: nextShown };
      }
      function openFrameStream(urlOf, handlers, selected = false) {
        const Factory = globalThis.EventSource;
        if (typeof Factory !== "function") return () => {
        };
        let active, timer, disposed = false;
        let delay = FRAME_RETRY_MIN_MS;
        const reconnect = () => {
          active?.close();
          active = null;
          timer = setTimeout(() => connect(true), delay);
          delay = Math.min(FRAME_RETRY_MAX_MS, delay * 2);
        };
        const connect = (reconnecting) => {
          if (disposed) return;
          const url = urlOf();
          if (!url) return;
          let source;
          try {
            source = new Factory(url);
          } catch {
            handlers.error();
            if (!disposed) reconnect();
            return;
          }
          active = source;
          source.addEventListener("message", (event) => {
            if (active !== source) return;
            let frame;
            try {
              frame = JSON.parse(String(event.data));
            } catch {
              return;
            }
            if (!selected || frame?.kind === "output") delay = FRAME_RETRY_MIN_MS;
            handlers.frame(frame);
          });
          source.addEventListener("error", () => {
            if (active !== source) return;
            handlers.error();
            if (!disposed && (selected || source.readyState === 2)) reconnect();
          });
          source.addEventListener("open", () => {
            if (active === source) handlers.open(reconnecting);
          });
        };
        connect(false);
        return () => {
          disposed = true;
          clearTimeout(timer);
          active?.close();
          active = null;
        };
      }
      const utf8BytesOf = (text3) => new TextEncoder().encode(String(text3 ?? "")).length;
      function rowsOfPage(page) {
        const source = page?.lines ?? [];
        const cuts = Array.isArray(page?.truncated) ? page.truncated : [];
        return source.map((line, index) => {
          const byteEnd = source[index + 1]?.byteStart ?? page.nextByte;
          const truncated = cuts.find((cut) => cut?.byteOffset === line.byteStart);
          return {
            line: line.line,
            // 切口的 CR 仍是行内正文，不能当作 CRLF 去掉。
            text: truncated ? line.text : stripTrailingCr(line.text),
            ...truncated && { truncated },
            byteStart: line.byteStart,
            byteEnd,
            ended: line.ended ?? (index + 1 < source.length || String(line.text).endsWith("\n") || byteEnd > line.byteStart + utf8BytesOf(line.text)),
            stream: line.stream === "stderr" ? "stderr" : line.stream === "stdout" ? "stdout" : null
          };
        });
      }
      function joinByLine(previous, next) {
        const byLine = /* @__PURE__ */ new Map();
        const add = (row) => {
          const prefix = byLine.get(row.line);
          const contiguous = prefix?.ended === false && typeof prefix.byteEnd === "number" && prefix.byteEnd === row.byteStart;
          byLine.set(row.line, contiguous ? { ...row, byteStart: prefix.byteStart, text: prefix.text + row.text } : row);
        };
        previous?.forEach(add);
        next?.forEach(add);
        return [...byLine.values()].sort((left, right) => left.line - right.line);
      }
      const betweenLines = (rows, lower, upper) => (rows ?? []).filter((row) => row.line > lower && (upper === null || row.line < upper));
      const RECOVER = { idle: "空闲", retry: "重拉中", catchup: "补读中" };
      const RECOVER_GONE = ["log/deleted", "run/not-found"];
      const recoveryState = (progress = RECOVER.idle) => ({
        progress,
        anchor: null,
        // 补读终点:重拉结果第一行的行号;重拉结果为空时是「读到末尾」
        untilLine: null,
        // 暂存区:恢复期间到达的输出帧,由「当前输出帧」判断入口不需要它
        staged: [],
        failures: 0
      });
      function anchorOf(lines2, runSeq) {
        const last = (lines2 ?? [])[(lines2 ?? []).length - 1];
        if (last === void 0) return null;
        return {
          runSeq,
          line: last.line,
          lineStart: last.byteStart,
          endByte: tailPositionOf(lines2)
        };
      }
      function recoveryOnDisconnect(state, lines2, runSeq) {
        return { ...state, progress: RECOVER.retry, anchor: anchorOf(lines2, runSeq) };
      }
      function retryOutcomeOf({ page, anchor, confirmedBytes = anchor?.endByte }) {
        if (page?.ok === false) {
          if (RECOVER_GONE.includes(page.code)) return { step: "gone", code: page.code };
          return { step: "failed", code: page.code ?? "log/unreadable" };
        }
        const pageSeq = page?.runSeq;
        if (anchor === null) return { step: "same-generation", truncated: false };
        if (anchor.runSeq !== pageSeq) return { step: "switched", runSeq: pageSeq };
        const rows = page?.lines ?? [];
        if (typeof page?.totalBytes === "number" && page.totalBytes < confirmedBytes) {
          return { step: "truncated", runSeq: pageSeq };
        }
        const anchorRow = rows.find((row) => row.line === anchor.line) ?? null;
        if (anchorRow !== null && anchorRow.byteStart !== anchor.lineStart) return { step: "truncated", runSeq: pageSeq };
        const firstRow = rows[0] ?? null;
        if (firstRow === null) return { step: "same-generation", truncated: false };
        if (firstRow.line > anchor.line + 1 || firstRow.byteStart > anchor.endByte) return { step: "catchup", untilLine: firstRow.line };
        return { step: "same-generation", truncated: false };
      }
      function catchupReachesPage(rows, untilLine) {
        if (untilLine === null) return true;
        return (rows ?? []).some((row) => row.line >= untilLine);
      }
      function catchupHoleOf(page, anchorByte) {
        const windowStart = page?.windowStart;
        if (typeof windowStart?.byte === "number" && windowStart.byte > anchorByte) return true;
        if (windowStart === void 0 && page?.lossy === true) return true;
        return false;
      }
      function pickCatchupRows({ rows, anchor, untilLine, pageFirstByte }) {
        const kept = [];
        let continuation = null;
        for (let index = 0; index < (rows ?? []).length; index += 1) {
          const row = rows[index];
          if (index === 0 && row.line === anchor.line && row.byteStart === pageFirstByte) {
            continuation = row;
            continue;
          }
          if (row.line > anchor.line && (untilLine === null || row.line < untilLine)) kept.push(row);
        }
        return { rows: kept, continuation };
      }
      function catchupEndOf({ reached, hole, pages }) {
        if (hole) return { done: true, reason: "hole" };
        if (reached) return { done: true, reason: "joined" };
        if (pages >= LOG_RECOVER_MAX_PAGES) return { done: true, reason: "cap" };
        return { done: false, reason: null };
      }
      function recoverTriggerOf({ cursor, startByte, opening, progress, flow, failures }) {
        if (startByte <= cursor) return "none";
        if (opening) return "none";
        if (progress !== RECOVER.idle || flow) return "none";
        if (failures >= LOG_RECOVER_MAX_FAILURES) return "none";
        return "start";
      }
      const recoveryCounts = (outcome) => outcome?.step === "failed" || outcome?.step === "catchup-failed";
      function recoveryAfterFailure(state, triggeredBy = "frame") {
        const failures = state?.failures ?? 0;
        return { ...recoveryState(), failures: triggeredBy === "connection" ? failures : failures + 1 };
      }
      function stageFrame(state, frame, { runId, runSeq }) {
        if (frame?.runId !== runId) return state;
        if (typeof runSeq === "number" && frame.runSeq !== runSeq) return state;
        if (frame?.kind !== "output") return state;
        return { ...state, staged: [...state.staged, frame] };
      }
      function releaseStaged(state, { runId, runSeq, cursor }) {
        const kept = [];
        let position = cursor;
        for (const frame of state?.staged ?? []) {
          if (frame.runId !== runId) continue;
          if (typeof runSeq === "number" && frame.runSeq !== runSeq) continue;
          if (typeof frame.startByte === "number" && frame.startByte > position) continue;
          kept.push(frame);
          if (typeof frame.endByte === "number" && frame.endByte > position) position = frame.endByte;
        }
        return { frames: kept, cursor: position };
      }
      const GAP_LEFT = "上面的内容已不在保留窗口里";
      const GAP_RIGHT = "其后还有一段未显示";
      function gapBar(address, kind, tailLine = null) {
        if (kind === "up") return { key: "up", kind, where: "head", afterLine: null, beforeLine: null, text: GAP_LEFT };
        if (kind === "catchup") return { key: "catchup", kind, where: "between", afterLine: address.afterLine, beforeLine: address.beforeLine, text: GAP_LEFT };
        if (kind === "cap") return { key: "cap", kind, where: "tail", afterLine: tailLine, beforeLine: null, text: GAP_RIGHT };
        const key = `hole:${address.startByte}:${address.endByte}`;
        return { key, kind: "hole", where: "between", afterLine: address.afterLine, beforeLine: address.beforeLine, text: GAP_LEFT };
      }
      function upsertGap(bars, bar) {
        return [...(bars ?? []).filter((item) => item.key !== bar.key), bar];
      }
      function mergeGapBars(previous, next) {
        if (isRelative(previous, next)) return { ...next, key: previous.key };
        return next;
      }
      const isRelative = (left, right) => left.afterLine === right.afterLine && left.beforeLine === right.beforeLine;
      function headGapOf(bars) {
        return (bars ?? []).find((bar) => bar.where === "head") ?? null;
      }
      function tailGapOf(bars) {
        return (bars ?? []).find((bar) => bar.where === "tail") ?? null;
      }
      function holeBarsOf(holes, lines2) {
        const rows = lines2 ?? [];
        const bars = [];
        for (const hole of holes ?? []) {
          let afterLine = null;
          let beforeLine = null;
          for (const row of rows) {
            const end = row.byteEnd ?? row.byteStart + utf8BytesOf(row.text) + (row.ended === false ? 0 : 1);
            if (row.byteStart < hole.startByte && hole.startByte <= end) afterLine = row.line;
            if (beforeLine === null && row.byteStart >= hole.endByte) beforeLine = row.line;
          }
          if (afterLine === null) continue;
          const bar = gapBar({ ...hole, afterLine, beforeLine }, "hole");
          if (hole.droppedBytesNow > 0) bar.text = `${hole.droppedBytesNow} 字节的输出因写入失败被丢弃`;
          bars.push(bar);
        }
        return bars;
      }
      function gapBarsOf({ lines: lines2, upGap, catchupGap, capGap, holes }) {
        let bars = [];
        const tailLine = (lines2 ?? []).length === 0 ? null : lines2[lines2.length - 1].line;
        if (upGap === true) bars = upsertGap(bars, gapBar({}, "up"));
        if (catchupGap != null) bars = upsertGap(bars, gapBar(catchupGap, "catchup"));
        if (capGap === true) bars = upsertGap(bars, gapBar({}, "cap", tailLine));
        for (const bar of holeBarsOf(holes, lines2)) {
          const previous = bars.find((item) => isRelative(item, bar));
          if (previous === void 0) {
            bars = upsertGap(bars, bar);
            continue;
          }
          bars = [...bars.filter((item) => item.key !== previous.key), mergeGapBars(previous, bar)];
        }
        return bars;
      }
      function gapBarsBeforeLine(bars, row, index) {
        const drawn = [];
        if (index === 0) drawn.push(...(bars ?? []).filter((bar) => bar.where === "head"));
        return [...drawn, ...(bars ?? []).filter((bar) => bar.where === "between" && bar.beforeLine === row.line)];
      }
      function gapBarsAtTail(bars) {
        return (bars ?? []).filter((bar) => bar.where === "tail" || bar.where === "between" && bar.beforeLine === null);
      }
      const SESSION_HEADER = "x-dsh-session-id";
      let currentSessionId = null;
      function mainSessionIdOf(sessionsState) {
        const byId = sessionsState?.byId ?? {};
        for (const row of Object.values(byId)) {
          if (row?.retainedBy !== void 0 && (row.retainedBy.mainView ?? 0) > 0) return row.id;
        }
        return null;
      }
      function frameSourceOf(frame) {
        if (frame === null || typeof frame !== "object") return null;
        if (typeof frame.runId !== "string" || frame.runId === "") return null;
        if (Number.isInteger(frame.runSeq) === false || frame.runSeq < 1) return null;
        if (frame.kind === "state") return "state";
        if (frame.kind === "output") return "output";
        if (frame.kind === "end") return "end";
        return null;
      }
      function seqOrderOf(frameSeq, currentSeq) {
        if (typeof frameSeq !== "number") return "ignore";
        if (currentSeq === null || currentSeq === void 0) return "ignore";
        if (frameSeq > currentSeq) return "switch";
        if (frameSeq < currentSeq) return "stale";
        return "same";
      }
      function registerHole(holes, frame) {
        if (frame?.droppedBytesNow === 0) return [...holes ?? []];
        if (typeof frame?.holeEndByte !== "number") return [...holes ?? []];
        const kept = (holes ?? []).filter((hole) => hole.endByte !== frame.holeEndByte);
        kept.push({ startByte: frame.holeStartByte, endByte: frame.holeEndByte, droppedBytesNow: frame.droppedBytesNow });
        return kept.slice(-10);
      }
      function matchHole(holes, startByte) {
        const index = (holes ?? []).findIndex((hole) => hole.endByte === startByte);
        if (index < 0) return { hit: false, holes: [...holes ?? []] };
        return { hit: true, holes: holes.filter((_, at) => at !== index) };
      }
      function codeUnitSafeCut(text3, cutBytes) {
        const value = String(text3 ?? "");
        if (!(cutBytes > 0)) return value;
        const bytes = new TextEncoder().encode(value);
        if (cutBytes >= bytes.length) return "";
        while (cutBytes > 0 && (bytes[cutBytes] & 192) === 128) cutBytes--;
        return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(cutBytes));
      }
      function tailPositionOf(lines2) {
        const rows = lines2 ?? [];
        const last = rows[rows.length - 1];
        if (last === void 0) return 0;
        if (typeof last.byteEnd === "number") return last.byteEnd;
        const end = last.byteStart + utf8BytesOf(last.text);
        return last.ended === false ? end : end + 1;
      }
      function cutInvalidFrame(frame, cut) {
        const literals = new Set(frame.literalReplacements);
        const ends = [];
        let offset = 0, index = 0, start = 0;
        for (const char of frame.text) {
          const cp = char.codePointAt(0);
          offset += char === "�" && !literals.has(index) ? 1 : cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
          index += char.length;
          if (offset <= cut) start = index;
          else if (char === "\n") ends.push(frame.startByte + offset);
        }
        ends.push(frame.endByte);
        return { text: frame.text.slice(start), ends };
      }
      function appendLogText(lines2, text3, startByte = null, ends = null) {
        const merged = [...lines2 ?? []];
        const parts = String(text3 ?? "").split("\n");
        const previousEnd = tailPositionOf(merged);
        let position = startByte ?? previousEnd;
        let line = merged.at(-1)?.line ?? 0;
        for (let index = 0; index < parts.length; index += 1) {
          const part = parts[index];
          const ended = index < parts.length - 1;
          if (!ended && !part) break;
          const tail = index === 0 && position === previousEnd && merged.at(-1)?.ended === false ? merged.pop() : { line: ++line, text: "", byteStart: position };
          position = ends?.[index] ?? position + utf8BytesOf(part) + Number(ended);
          const value = tail.text + part;
          merged.push({ ...tail, text: ended ? stripTrailingCr(value) : value, byteEnd: position, ended });
        }
        return merged.length > LOG_MAX_LINES ? merged.slice(-LOG_MAX_LINES) : merged;
      }
      const stripTrailingCr = (text3) => {
        if (typeof text3 !== "string") return "";
        const withoutNewline = text3.replace(/\n$/, "");
        return withoutNewline.replace(/\r+$/, "");
      };
      function mergeLogLines(previous, fresh, limit = LOG_MAX_LINES) {
        const seen = new Set(previous.map((line) => line.byteStart));
        const merged = [...previous];
        for (const line of fresh) {
          if (seen.has(line.byteStart)) continue;
          seen.add(line.byteStart);
          merged.push(line);
        }
        return merged.length > limit ? merged.slice(-limit) : merged;
      }
      function nextStep(step) {
        const index = LOG_STEPS.indexOf(step);
        if (index < 0) return LOG_STEPS[0];
        return LOG_STEPS[Math.min(index + 1, LOG_STEPS.length - 1)];
      }
      const LOG_DISPLAY = {
        unselected: "未选中",
        noRecord: "配置尚无记录",
        noOutput: "尚无输出",
        cleared: "已清空",
        content: "日志内容"
      };
      const LOG_ACTION_DISPLAYS = /* @__PURE__ */ new Set([LOG_DISPLAY.content, LOG_DISPLAY.cleared]);
      const CONFIRMED_TERMINAL = /* @__PURE__ */ new Set(["exited", "stopped", "failed-spawn", "failed-beforeRun", "failed-build", "failed-exit"]);
      const FOLLOW_ON_RESTORE_STATES = /* @__PURE__ */ new Set(["cleared"]);
      const displaysContent = (state) => state?.clearedView !== true && state?.mode !== LOG_DISPLAY.cleared;
      const TRANSIENT_MS = 5 * 1e3;
      const PX_PER_LINE = 18;
      const transientText = {
        cleared: () => "日志已清空",
        replaced: () => "日志文件已被外部替换",
        ended: () => "日志流已结束",
        residue: (id) => `目标内可能有残留进程，标识 ${id}`
      };
      function displayModeOf(state) {
        const loaded = state?.loaded ?? null;
        if (state?.corrupted === true) return { mode: LOG_DISPLAY.content, missing: "corrupted" };
        if (state?.selection == null) return { mode: LOG_DISPLAY.unselected, missing: "selection" };
        if (state?.selectionKind === "config") return { mode: LOG_DISPLAY.noRecord, missing: "record" };
        if (state?.clearedView === true) return { mode: LOG_DISPLAY.cleared, missing: null };
        if (state?.cleared !== true) return { mode: LOG_DISPLAY.noOutput, missing: "cleared" };
        if (state?.loading === true) return { mode: LOG_DISPLAY.content, missing: "loading" };
        if (state?.readFailure != null) return { mode: LOG_DISPLAY.content, missing: "readFailure" };
        if ((loaded?.lines ?? []).length === 0) {
          return { mode: LOG_DISPLAY.content, missing: CONFIRMED_TERMINAL.has(state?.state) ? "zeroLines" : "noOutput" };
        }
        return { mode: LOG_DISPLAY.content, missing: null };
      }
      function logActionsVisibleOf(displayMode) {
        return LOG_ACTION_DISPLAYS.has(displayMode);
      }
      function clearDisplayOf(displayMode, clearedView) {
        if (displayMode === LOG_DISPLAY.cleared) return { label: listText.menu.restoreDisplay, disabled: false };
        if (displayMode === LOG_DISPLAY.content && clearedView !== true) return { label: listText.menu.clearDisplay, disabled: false };
        return { label: listText.menu.clearDisplay, disabled: true };
      }
      function nextClearedView(clearedView, action) {
        const current = clearedView === true ? "cleared" : "shown";
        const next = {
          "shown:clear": "cleared",
          "cleared:clear": "cleared",
          "shown:restore": "shown",
          "cleared:restore": "shown",
          "shown:reset": "shown",
          "cleared:reset": "shown",
          "shown:keep": "shown",
          "cleared:keep": "cleared"
        }[`${current}:${action}`];
        return {
          clearedView: next === "cleared",
          followable: FOLLOW_ON_RESTORE_STATES.has(next),
          recomputeHits: action === "restore" || action === "reset",
          restores: action === "restore"
        };
      }
      const enterCleared = (state) => ({ ...state, clearedView: true, follow: false, currentHit: 0 });
      const leaveCleared = (state, action) => ({
        ...state,
        clearedView: false,
        follow: nextClearedView(true, action).followable ? state.follow : false,
        currentHit: 0,
        viewBottom: true
      });
      function pushTransient(previous, id, text3) {
        return { id, text: text3 };
      }
      const OPEN_LOG_ARM_MS = 3 * 1e3;
      const OPEN_LOG_ICON = "▤";
      function openLogNow() {
        try {
          return performance.now();
        } catch {
          return Date.now();
        }
      }
      const openLogResetCountdown = (pageSession2) => {
        const state = pageSession2.logOpen;
        if (state?.pending === true) return state;
        return openLogReset(state);
      };
      const openLogInitial = () => ({ armedAt: null, failure: null, pending: false });
      function keepLogOpen(pageSession2, key) {
        if (pageSession2.logOpenKey === key) return;
        pageSession2.logOpenKey = key;
        pageSession2.logOpen = openLogInitial();
      }
      const openLogReset = (state) => state?.armedAt === null || state?.armedAt === void 0 ? state : { ...state, armedAt: null };
      const openLogClearFailure = (state) => state?.failure === null || state?.failure === void 0 ? state : { ...state, failure: null };
      const openLogClick = (state, now) => {
        const armedAt = state?.armedAt ?? null;
        if (armedAt !== null && now - armedAt < OPEN_LOG_ARM_MS) {
          return { action: "open", state: { armedAt: null, failure: state?.failure ?? null, pending: true } };
        }
        return { action: "arm", state: { armedAt: now, failure: state?.failure ?? null, pending: false } };
      };
      const openLogExpired = (state, now) => state?.armedAt !== null && state?.armedAt !== void 0 && now - state.armedAt >= OPEN_LOG_ARM_MS;
      const openLogArmedOf = (state, now = null) => typeof state?.armedAt === "number" && state?.pending !== true && (now === null || now - state.armedAt < OPEN_LOG_ARM_MS);
      const openLogSettle = (state, outcome) => {
        if (outcome?.ok === true) return { armedAt: null, failure: null, pending: false };
        return { armedAt: state?.armedAt ?? null, failure: { reason: String(outcome?.reason ?? "unknown") }, pending: false };
      };
      function logOpenButtonShape({ path, armed }) {
        const title = typeof path === "string" && path !== "" ? `打开原始日志文件:${path}` : "打开原始日志文件";
        if (armed === true) return { text: "再次点击打开日志", title, aria: "再次点击打开日志" };
        return { text: OPEN_LOG_ICON, title, aria: "打开原始日志文件" };
      }
      function pendingTransientOf(queue, now, shownAt) {
        if ((queue ?? []).length === 0) return null;
        if (now - (shownAt ?? now) >= TRANSIENT_MS) return null;
        return queue[queue.length - 1];
      }
      function captureLogAnchor(box) {
        if (!box) return null;
        if (box.scrollHeight - box.scrollTop - box.clientHeight <= PX_PER_LINE) return { bottom: true };
        const viewport = box.getBoundingClientRect();
        for (const row of box.querySelectorAll("[data-log-line]")) {
          const rect = row.getBoundingClientRect();
          if (rect.bottom <= viewport.top) continue;
          if (rect.top >= viewport.bottom) break;
          return { line: row.dataset.logLine, offset: rect.top - viewport.top };
        }
        return null;
      }
      function restoreLogAnchor(box, anchor) {
        if (!box || !anchor) return;
        if (anchor.bottom) {
          box.scrollTop = box.scrollHeight;
          return;
        }
        const row = box.querySelector(`[data-log-line="${anchor.line}"]`);
        if (row) box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset;
      }
      function followOutput(previous, viewport) {
        const follow = previous?.follow === true;
        const shown = previous?.clearedView !== true;
        const stuck = viewport?.atBottom !== false;
        const paint = follow || shown && !follow && stuck;
        const notice = shown && !follow && !stuck;
        return { follow, paint, pinBottom: shown && paint, notice };
      }
      function followOnScroll(previous, viewport, userTriggered) {
        if (previous?.clearedView === true) return previous?.follow === true;
        if (!userTriggered) return previous?.follow === true;
        if (Number(viewport?.height ?? 0) <= 0) return previous?.follow === true;
        return viewport?.atBottom === true && viewport?.hasSelection !== true;
      }
      function followOnResize(previous) {
        if (previous?.clearedView === true) return false;
        return previous?.follow === true && Number(previous?.height ?? 0) > 0;
      }
      const startNoticeOf = (state) => state?.atStart === true;
      function loadingOf(requests) {
        return (requests ?? []).some((request) => request?.kind === "read" && request?.inFlight === true);
      }
      function atStartOf(page) {
        return page?.atStart === true;
      }
      function logReadError(page) {
        if (page.code !== "log/unreadable") return page.code;
        const reason = page.reason === "file-missing" ? "找不到日志文件" : page.reason === "permission-denied" ? "没有读取日志文件的权限" : "无法读取日志文件";
        return `${reason}（${page.code}）`;
      }
      const SearchBar = createSearchBar({ h, hooks: { useState, useRef, useEffect } });
      const DeepSearchModal = createDeepSearchModal({ h, hooks: { useState, useEffect, useRef } });
      const EditorView = createEditorView(h, { useState, useEffect, useRef, toolIcon });
      const LogView = ({
        runId,
        workspaceId,
        generation = null,
        record,
        searchState,
        tail,
        corrupted,
        noRecord = false,
        onDeepOpen = null,
        deepOpenRef = null,
        wrap = true,
        onGeneration,
        actionsRef = null,
        onActionsChange = null,
        onOpenMenu = null
      }) => {
        const [lines2, setLines] = useState([]);
        const [error, setError] = useState(null);
        const archived = record?.archived === true;
        const [follow, setFollow] = useState(!archived);
        const terminalSeq = useRef(null);
        const stopped = () => typeof terminalSeq.current === "number" && terminalSeq.current === seqRef.current;
        const [atStart, setAtStart] = useState(false);
        const [runSeq, setRunSeq] = useState(record?.runSeq ?? null);
        const openedClearedRef = useRef(false);
        const openedStateRef = useRef(null);
        const [streamReady, setStreamReady] = useState(false);
        const waitingForLog = record?.cleared === false && !streamReady && !openedClearedRef.current;
        const [loaded, setLoaded] = useState(false);
        const cursor = useRef(0);
        const confirmedBytes = useRef(0);
        const logRevision = useRef(0);
        const seqRef = useRef(runSeq);
        const runSeqRef = seqRef;
        const stepRef = useRef(LOG_STEPS[0]);
        const upInFlight = useRef(false);
        const atStartRef = useRef(false);
        const linesRef = useRef([]);
        const [holes, setHoles] = useState([]);
        const pendingHoles = useRef([]);
        const resetHoles = useCallback(() => {
          pendingHoles.current = [];
          setHoles([]);
        }, []);
        const recoveryRef = useRef(null);
        recoveryRef.current ??= recoveryState();
        const [headGap, setHeadGap] = useState(false);
        const [catchupGap, setCatchupGap] = useState(null);
        const [capGap, setCapGap] = useState(false);
        const flowRef = useRef(null);
        const pendingFrames = useRef([]);
        const openingRef = useRef(null);
        const goneRef = useRef(false);
        const aliveRef = useRef(true);
        const searchRef = useRef(searchState);
        const [searchSeq, setSearchSeq] = useState(0);
        const [location, setLocation] = useState(null);
        const revealHit = useRef(false);
        const [searchFocusReq, setSearchFocusReq] = useState(0);
        const logboxRef = useRef(null);
        useEffect(() => {
          if (searchFocusReq === 0 || searchRef.current?.open !== true) return;
          const input = logboxRef.current?.querySelector?.(".rd-find__input");
          if (input === null || input === void 0) return;
          input.focus?.();
          input.select?.();
        }, [searchFocusReq]);
        const showTransientRef = useRef(null);
        const scheduleRecoveryRef = useRef(() => {
        });
        const onGenerationRef = useRef(onGeneration);
        onGenerationRef.current = onGeneration;
        const clearGaps = useCallback(() => {
          setHeadGap(false);
          setCatchupGap(null);
          setCapGap(false);
        }, []);
        const stageOrDeliver = useCallback(
          (frame) => {
            recoveryRef.current = stageFrame(recoveryRef.current, frame, { runId, runSeq: seqRef.current });
          },
          [runId]
        );
        useEffect(() => {
          const cancel = () => {
            flowRef.current = null;
          };
          pageSession.cancelSelectedRecovery = cancel;
          return () => {
            if (pageSession.cancelSelectedRecovery === cancel) pageSession.cancelSelectedRecovery = null;
          };
        }, []);
        const takeOutput = useCallback((frame) => {
          const before = cursor.current;
          if (typeof frame.endByte === "number" && frame.endByte <= before) return;
          const cut = Math.max(0, before - frame.startByte);
          const invalid2 = frame.text?.includes("�") && Number.isInteger(frame.endByte) && frame.endByte - frame.startByte !== utf8BytesOf(frame.text) ? cutInvalidFrame(frame, cut) : null;
          const text3 = invalid2?.text ?? codeUnitSafeCut(frame.text, cut);
          if (text3 === "") return;
          const fromCursor = frame.startByte <= before;
          cursor.current = typeof frame.endByte === "number" ? frame.endByte : before + utf8BytesOf(text3);
          setLines((previous) => appendLogText(previous, text3, fromCursor ? before : frame.startByte, invalid2?.ends));
        }, []);
        const cancelOpening = useCallback(() => {
          if (!openingRef.current) return;
          openingRef.current.abort();
          openingRef.current = null;
          setInFlight((count) => count - 1);
        }, []);
        const reload = useCallback(async () => {
          if (noRecord === true) return;
          if (!archived && pageSession.replayPending === true) return;
          cancelOpening();
          const opening = new AbortController();
          openingRef.current = opening;
          setInFlight((count) => count + 1);
          let result;
          try {
            result = await fetchJson(`/runs/${encodeURIComponent(runId)}/log?limitLines=${LOG_TAIL_LINES}`, { signal: opening.signal }, workspaceId);
          } catch (error2) {
            if (opening.signal.aborted) return;
            result = { ok: false, code: String(error2?.message ?? error2) };
          } finally {
            if (openingRef.current === opening) {
              openingRef.current = null;
              setInFlight((count) => count - 1);
            }
          }
          if (opening.signal.aborted || !aliveRef.current || seqOrderOf(result.runSeq, seqRef.current) === "stale") return;
          const pending = pendingFrames.current;
          pendingFrames.current = [];
          const flushPending = () => {
            for (const frame of pending) if (frame.runSeq === seqRef.current) takeOutput(frame);
          };
          if (result.ok === false) {
            if (RECOVER_GONE.includes(result.code)) {
              goneRef.current = true;
              linesRef.current = [];
              setLines([]);
              clearGaps();
              resetHoles();
            } else flushPending();
            setError(logReadError(result));
            return;
          }
          setError(null);
          openedClearedRef.current = result.cleared === true;
          openedStateRef.current = result.state ?? null;
          setLoaded(true);
          const end = result.nextByte ?? 0;
          const confirmed = result.totalBytes ?? end;
          if (result.runSeq === seqRef.current && end < cursor.current && confirmed >= confirmedBytes.current) {
            confirmedBytes.current = confirmed;
            flushPending();
            return;
          }
          if (Number.isInteger(result.runSeq)) {
            setRunSeq(result.runSeq);
            seqRef.current = result.runSeq;
          }
          stepRef.current = LOG_STEPS[0];
          atStartRef.current = false;
          setAtStart(false);
          resetHoles();
          clearGaps();
          recoveryRef.current = recoveryState();
          const rows = rowsOfPage(result);
          linesRef.current = rows;
          setLines(rows);
          cursor.current = end;
          confirmedBytes.current = confirmed;
          logRevision.current += 1;
          firstFrameRef.current = true;
          flushPending();
        }, [runId, workspaceId, noRecord, clearGaps, takeOutput, cancelOpening, archived]);
        const loadEarlier = useCallback(async () => {
          if (upInFlight.current || atStartRef.current) return;
          const first = linesRef.current[0];
          if (first === void 0) return;
          upInFlight.current = true;
          const revision = logRevision.current;
          setInFlight((count) => count + 1);
          try {
            const want = stepRef.current;
            const result = await fetchJson(
              `/runs/${encodeURIComponent(runId)}/log?beforeLine=${first.line}&limitLines=${want}${seqQuery(runSeqRef.current)}`,
              null,
              workspaceId
            );
            if (!aliveRef.current || revision !== logRevision.current || seqOrderOf(result.runSeq, seqRef.current) === "stale") return;
            if (result.ok === false) {
              setError(result.code);
              return;
            }
            const fresh = rowsOfPage(result);
            if (atStartOf(result)) {
              atStartRef.current = true;
              setAtStart(true);
            }
            if (fresh.length > 0 && result.lossy !== true) stepRef.current = nextStep(want);
            const gap = result.lossy === true && (result.atEnd === true || fresh.length === 0);
            if (fresh.length || gap) prependAnchor.current = captureLogAnchor(boxRef.current);
            setHeadGap(gap);
            if (fresh.length > 0) {
              setLines((previous) => {
                const head = fresh.filter((line) => (previous[0]?.line ?? Infinity) > line.line);
                return head.length === 0 ? previous : [...head, ...previous];
              });
            }
          } catch (caught) {
            if (revision === logRevision.current) setError(String(caught?.message ?? caught));
          } finally {
            upInFlight.current = false;
            setInFlight((count) => Math.max(0, count - 1));
          }
        }, [runId, workspaceId]);
        useEffect(() => {
          linesRef.current = lines2;
        }, [lines2]);
        const catchupPage = useCallback(
          async (fromByte) => {
            return fetchJson(
              `/runs/${encodeURIComponent(runId)}/log?afterByte=${fromByte}&limitLines=${LOG_RECOVER_PAGE_LINES}${seqQuery(runSeqRef.current)}`,
              null,
              workspaceId
            );
          },
          [runId, workspaceId]
        );
        const runRecovery = useCallback(
          async (token, triggeredBy, fromConnection) => {
            const current = () => aliveRef.current && flowRef.current === token;
            if (!current()) return;
            const flushStaged = () => {
              const released = releaseStaged(recoveryRef.current, { runId, runSeq: seqRef.current, cursor: cursor.current });
              for (const frame of released.frames) takeOutput(frame);
            };
            const failed = (code) => {
              if (!current()) return;
              if (recoveryRef.current.progress === RECOVER.retry) flushStaged();
              setError(code ?? "log/unreadable");
              recoveryRef.current = recoveryAfterFailure(recoveryRef.current, triggeredBy);
            };
            try {
              recoveryRef.current = recoveryOnDisconnect(recoveryRef.current, linesRef.current, seqRef.current);
              const anchor = recoveryRef.current.anchor ?? (loaded ? { runSeq: seqRef.current, line: 0, lineStart: 0, endByte: 0 } : null);
              const partial = linesRef.current.at(-1)?.ended === false;
              let page;
              try {
                page = await fetchJson(`/runs/${encodeURIComponent(runId)}/log?limitLines=${LOG_TAIL_LINES}`, null, workspaceId);
              } catch (caught) {
                failed(String(caught?.message ?? caught));
                return;
              }
              if (!current() || seqOrderOf(page.runSeq, seqRef.current) === "stale") return;
              const outcome = retryOutcomeOf({ page, anchor, confirmedBytes: confirmedBytes.current });
              if (outcome.step === "gone") {
                goneRef.current = true;
                recoveryRef.current = recoveryState();
                return;
              }
              if (outcome.step === "failed") {
                failed(outcome.code);
                return;
              }
              if (outcome.step === "switched") {
                recoveryRef.current = recoveryState();
                seqRef.current = outcome.runSeq;
                setRunSeq(outcome.runSeq);
                linesRef.current = [];
                setLines([]);
                cursor.current = 0;
                confirmedBytes.current = 0;
                pendingFrames.current = [];
                terminalSeq.current = null;
                setClearedView(false);
                clearedRef.current = false;
                showTransientRef.current?.("cleared", transientText.cleared());
                await reload();
                return;
              }
              let rows = rowsOfPage(page);
              const end = typeof page.nextByte === "number" ? page.nextByte : cursor.current;
              if (outcome.step === "catchup") {
                recoveryRef.current = { ...recoveryRef.current, progress: RECOVER.catchup, untilLine: outcome.untilLine };
                const inserted = [];
                let from = partial ? anchor.lineStart : anchor.endByte;
                let pages = 0;
                let hole = false;
                let joined = false;
                for (; ; ) {
                  let caught;
                  try {
                    caught = await catchupPage(from);
                  } catch (caughtError) {
                    failed(String(caughtError?.message ?? caughtError));
                    return;
                  }
                  if (!current()) return;
                  if (caught.ok === false) {
                    if (RECOVER_GONE.includes(caught.code)) {
                      goneRef.current = true;
                      recoveryRef.current = recoveryState();
                      return;
                    }
                    failed(caught.code);
                    return;
                  }
                  pages += 1;
                  const pageRows = rowsOfPage(caught);
                  hole = catchupHoleOf(caught, anchor.endByte);
                  joined = catchupReachesPage(pageRows, outcome.untilLine);
                  const picked = pickCatchupRows({
                    rows: pageRows,
                    anchor,
                    untilLine: outcome.untilLine,
                    pageFirstByte: caught.firstLineByte
                  });
                  if (picked.continuation !== null) inserted.push(picked.continuation);
                  inserted.push(...picked.rows);
                  const stop2 = catchupEndOf({ reached: joined, hole, pages });
                  if (stop2.done) {
                    if (stop2.reason === "hole") setCatchupGap({ afterLine: anchor.line, beforeLine: outcome.untilLine });
                    if (stop2.reason === "cap") setCapGap(true);
                    break;
                  }
                  const advanced = typeof caught.nextByte === "number" ? caught.nextByte : from;
                  if (advanced <= from) break;
                  from = advanced;
                }
                rows = joinByLine(inserted, rows);
              }
              if (outcome.step === "truncated") {
                logRevision.current += 1;
                stepRef.current = LOG_STEPS[0];
                atStartRef.current = false;
                setAtStart(false);
                clearGaps();
                resetHoles();
                linesRef.current = [];
                cursor.current = 0;
              }
              confirmedBytes.current = page.totalBytes ?? end;
              const shown = end < cursor.current ? linesRef.current : joinByLine(linesRef.current, rows);
              linesRef.current = shown;
              setLines(shown);
              cursor.current = Math.max(cursor.current, end);
              openedClearedRef.current = page.cleared === true || openedClearedRef.current;
              setLoaded(true);
              flushStaged();
              recoveryRef.current = { ...recoveryState(), failures: fromConnection ? 0 : recoveryRef.current.failures };
              setError(null);
            } finally {
              if (flowRef.current === token) flowRef.current = null;
            }
          },
          [runId, workspaceId, catchupPage, reload, takeOutput, loaded, clearGaps, resetHoles]
        );
        const [viewBottom, setViewBottom] = useState(true);
        const [clearedView, setClearedView] = useState(false);
        const [toastQueue, setToastQueue] = useState([]);
        const toastQueueRef = useRef([]);
        const [toast, setToast] = useState(null);
        const [newOutput, setNewOutput] = useState(false);
        const [inFlight, setInFlight] = useState(0);
        const followRef = useRef(!archived);
        const firstFrameRef = useRef(false);
        const clearedRef = useRef(false);
        const boxRef = useRef(null);
        const atBottomRef = useRef(true);
        const prependAnchor = useRef(null);
        const prepended = useRef(false);
        React.useLayoutEffect(() => {
          prepended.current = prependAnchor.current !== null;
          restoreLogAnchor(boxRef.current, prependAnchor.current);
          prependAnchor.current = null;
        }, [lines2, headGap]);
        const openedCleared = openedClearedRef.current === true;
        const openedState2 = openedStateRef.current;
        const displayState = {
          corrupted,
          selection: runId,
          // 选中配置而没有记录:日志区按「配置尚无记录」取值
          selectionKind: noRecord === true ? "config" : "record",
          clearedView,
          cleared: record?.cleared === true || streamReady || openedCleared || record?.cleared == null && error !== null,
          state: record?.state ?? openedState2,
          loading: inFlight > 0,
          readFailure: error,
          loaded
        };
        const display = displayModeOf(displayState);
        const displayMode = display.mode;
        const logActionsVisible = logActionsVisibleOf(displayMode);
        const clearDisplay = clearDisplayOf(displayMode, clearedView);
        const showsContent = displaysContent({ clearedView, mode: displayMode });
        const displayed = location?.lines ?? lines2;
        const visibleLines = useMemo(() => location?.lines ?? visibleLogLinesOf(lines2), [location, lines2]);
        const visibleLineSet = useMemo(() => new Set(visibleLines), [visibleLines]);
        const showTransient = useCallback((id, text3) => {
          toastQueueRef.current = [pushTransient(toastQueueRef.current[toastQueueRef.current.length - 1], id, text3)];
          setToastQueue(toastQueueRef.current);
          setToast({ text: text3, shownAt: Date.now() });
        }, []);
        const stopFollow = useCallback(() => {
          followRef.current = false;
          setFollow(false);
        }, []);
        const locate = useCallback((target) => {
          if (target.runSeq !== seqRef.current || !searchRef.current.locate(target)) return false;
          revealHit.current = true;
          stopFollow();
          setClearedView(false);
          clearedRef.current = false;
          setLocation(target);
          setSearchSeq((value) => value + 1);
          return true;
        }, [stopFollow]);
        React.useLayoutEffect(() => {
          if (!revealHit.current) return;
          revealHit.current = false;
          boxRef.current?.querySelector(".rd-find-hit--current")?.scrollIntoView?.({ block: "center", inline: "nearest" });
        }, [searchSeq]);
        const onJumpBottom = useCallback(() => {
          if (!stopped() && clearedRef.current) {
            showTransient("ended", transientText.ended());
            return;
          }
          const box = boxRef.current;
          if (box !== null) box.scrollTop = box.scrollHeight;
          atBottomRef.current = true;
          setNewOutput(false);
          setViewBottom(true);
          if (archived || stopped()) return;
          if (clearedRef.current) return;
          if (String(globalThis.getSelection?.() ?? "") !== "") return;
          followRef.current = true;
          setFollow(true);
        }, [showTransient, archived]);
        showTransientRef.current = showTransient;
        const findOriginRef = useRef(null);
        const openFindHere = useCallback(() => {
          if (logActionsVisible === false || deepOpenRef?.current === true) return false;
          if (!searchRef.current.open) {
            const box = logboxRef.current;
            const origin = box?.ownerDocument.activeElement;
            findOriginRef.current = box?.closest(".rd-logview")?.contains(origin) ? origin : box;
          }
          searchRef.current.openBar();
          setSearchSeq((value) => value + 1);
          setSearchFocusReq((value) => value + 1);
          return true;
        }, [logActionsVisible, deepOpenRef]);
        useEffect(() => {
          if (toast === null) return void 0;
          const wait = Math.max(0, TRANSIENT_MS - (Date.now() - toast.shownAt));
          const timer = setTimeout(() => setToast(null), wait);
          return () => clearTimeout(timer);
        }, [toast]);
        const readViewport = (box) => ({
          height: box?.clientHeight ?? 0,
          atBottom: (box?.scrollHeight ?? 0) - (box?.scrollTop ?? 0) - (box?.clientHeight ?? 0) <= PX_PER_LINE,
          hasSelection: String(globalThis.getSelection?.() ?? "") !== ""
        });
        const onScroll = useCallback(
          (event) => {
            const box = event.currentTarget;
            if (location) return;
            const viewport = readViewport(box);
            atBottomRef.current = viewport.atBottom;
            const terminal = archived || stopped();
            setViewBottom(viewport.atBottom && !terminal);
            const next = followOnScroll(
              { clearedView: clearedRef.current, follow: followRef.current },
              terminal ? { ...viewport, atBottom: false } : viewport,
              event.isTrusted === true
            );
            if (next !== followRef.current) {
              followRef.current = next;
              setFollow(next);
            }
            if (next) setNewOutput(false);
            if (clearedRef.current) return;
            if (atStartRef.current) return;
            if (box.scrollTop > LOG_LOAD_TRIGGER_PX) return;
            void loadEarlier();
          },
          [loadEarlier, location, archived]
        );
        useEffect(() => {
          const box = boxRef.current;
          if (box === null || typeof globalThis.ResizeObserver !== "function") return void 0;
          const observer = new globalThis.ResizeObserver(() => {
            if (followOnResize({
              clearedView: clearedRef.current,
              follow: followRef.current && !stopped(),
              height: box.clientHeight
            })) {
              box.scrollTop = box.scrollHeight;
            }
            const viewport = readViewport(box);
            atBottomRef.current = viewport.atBottom;
            setViewBottom(viewport.atBottom && !stopped());
          });
          observer.observe(box);
          return () => observer.disconnect();
        }, [displayMode === LOG_DISPLAY.cleared]);
        useEffect(() => {
          if (stopped() && follow) {
            followRef.current = false;
            setFollow(false);
            return;
          }
          followRef.current = follow;
        }, [follow, runSeq]);
        useEffect(() => {
          clearedRef.current = clearedView;
        }, [clearedView]);
        const visibleTail = !location && !clearedView && !corrupted && (noRecord || record?.runSeq === runSeq) ? tail : [];
        const tailText = visibleTail.map((item) => item.text).join("\n");
        useEffect(() => {
          if (archived || prepended.current || location) return;
          const box = boxRef.current;
          const viewport = box === null ? { atBottom: true, height: 0 } : readViewport(box);
          const terminal = stopped();
          const view = terminal ? { ...viewport, atBottom: false } : viewport;
          const plan = followOutput({ follow: followRef.current, clearedView: clearedRef.current }, view);
          if (plan.pinBottom && box !== null) box.scrollTop = box.scrollHeight;
          setNewOutput(plan.notice);
        }, [lines2, tailText, location, archived]);
        useEffect(() => {
          if (firstFrameRef.current !== true || loaded !== true) return;
          firstFrameRef.current = false;
          if (location) return;
          const box = boxRef.current;
          if (box === null) return;
          box.scrollTop = box.scrollHeight;
          atBottomRef.current = true;
          setViewBottom(true);
        }, [lines2, loaded, location]);
        const wrapRef = useRef(wrap);
        useEffect(() => {
          if (wrapRef.current === wrap) return;
          wrapRef.current = wrap;
          const box = boxRef.current;
          if (box === null || atBottomRef.current !== true || location) return;
          box.scrollTop = box.scrollHeight;
          setViewBottom(!stopped());
        }, [wrap]);
        const onToggleClear = useCallback(() => {
          setLocation(null);
          const wasCleared = clearedRef.current;
          const change = nextClearedView(wasCleared, wasCleared ? "restore" : "clear");
          if (!wasCleared && (flowRef.current !== null || recoveryRef.current.progress !== RECOVER.idle)) {
            flowRef.current = null;
            recoveryRef.current = recoveryState();
          }
          setClearedView(change.clearedView);
          clearedRef.current = change.clearedView;
          if (change.restores === false || !stopped()) {
            followRef.current = false;
            setFollow(false);
          }
          setNewOutput(false);
          searchRef.current.resetHits();
          setSearchSeq((value) => value + 1);
          if (change.restores === false) return;
          const box = boxRef.current;
          if (box !== null) box.scrollTop = box.scrollHeight;
          atBottomRef.current = true;
          setViewBottom(true);
        }, []);
        useEffect(() => {
          if (actionsRef === null) return void 0;
          const actions = {
            runId,
            generation,
            searchable: logActionsVisible,
            clearLabel: clearDisplay.label,
            clearDisabled: clearDisplay.disabled,
            search: openFindHere,
            clear: onToggleClear,
            locate
          };
          actionsRef.current = actions;
          onActionsChange?.({
            runId,
            generation,
            searchable: actions.searchable,
            clearLabel: actions.clearLabel,
            clearDisabled: actions.clearDisabled
          });
          return () => {
            if (actionsRef.current === actions) actionsRef.current = null;
          };
        }, [actionsRef, onActionsChange, runId, generation, logActionsVisible, clearDisplay.label, clearDisplay.disabled, openFindHere, onToggleClear, locate]);
        const handleFrame = useCallback(
          (frame) => {
            if (frame?.runId !== runId) return;
            if (goneRef.current) return;
            const kind = frameSourceOf(frame);
            if (kind === null) return;
            if (seqRef.current === null) return;
            const order = seqOrderOf(frame.runSeq, seqRef.current);
            if (order === "stale") return;
            if (order !== "same") {
              onGenerationRef.current(frame.runSeq, kind, frame);
              return;
            }
            if (kind === "output" && stopped()) return;
            if (waitingForLog && (frame.cleared === true || kind === "output")) setStreamReady(true);
            if (kind === "end") {
              if (["cleared", "cancelled", "interrupted"].includes(frame.reason) && !frame.instanceId) {
                onGenerationRef.current(frame.runSeq, kind, frame);
                return;
              }
              terminalSeq.current = frame.runSeq;
              if (frame.reason === "abandoned") stopFollow();
              if (typeof frame.instanceId === "string" && frame.instanceId !== "") {
                showTransient("residue", transientText.residue(frame.instanceId));
                return;
              }
              showTransient("ended", transientText.ended());
              return;
            }
            if (frame.holeStartByte !== void 0) {
              if (frame.droppedBytesNow > 0) {
                pendingHoles.current = registerHole(pendingHoles.current, frame);
                setHoles((holes2) => registerHole(holes2, frame));
              }
              return;
            }
            if (kind !== "output") return;
            if (waitingForLog || openingRef.current !== null) {
              pendingFrames.current.push(frame);
              return;
            }
            if (recoveryRef.current.progress !== RECOVER.idle) {
              stageOrDeliver(frame);
              return;
            }
            const known = matchHole(pendingHoles.current, frame.startByte);
            if (known.hit) {
              pendingHoles.current = known.holes;
              takeOutput(frame);
              return;
            }
            const trigger = recoverTriggerOf({
              cursor: cursor.current,
              startByte: frame.startByte,
              opening: openingRef.current !== null,
              progress: recoveryRef.current.progress,
              flow: flowRef.current !== null,
              failures: recoveryRef.current.failures
            });
            if (trigger === "none" && frame.startByte <= cursor.current) {
              takeOutput(frame);
              return;
            }
            if (trigger === "start") {
              if (recoveryRef.current.progress === RECOVER.idle) {
                recoveryRef.current = recoveryOnDisconnect(recoveryRef.current, linesRef.current, seqRef.current);
              }
              scheduleRecoveryRef.current("frame");
              stageOrDeliver(frame);
              return;
            }
            takeOutput(frame);
          },
          [runId, stageOrDeliver, takeOutput, showTransient, stopFollow, waitingForLog]
        );
        const handleFrameRef = useRef(handleFrame);
        handleFrameRef.current = handleFrame;
        scheduleRecoveryRef.current = (triggeredBy, fromConnection = false) => {
          if (waitingForLog || goneRef.current || flowRef.current !== null) return;
          if (fromConnection && openingRef.current) {
            cancelOpening();
            for (const frame of pendingFrames.current) stageOrDeliver(frame);
            pendingFrames.current = [];
          }
          const token = /* @__PURE__ */ Symbol();
          flowRef.current = token;
          void Promise.resolve().then(() => runRecovery(token, triggeredBy, fromConnection));
        };
        const seqForStream = typeof runSeq === "number" ? runSeq : null;
        const gate = pageSession.replayGate;
        useEffect(() => {
          if (archived || pageSession.replayPending || noRecord) return void 0;
          const drop = openFrameStream(() => {
            if (pageSession.replayPending || gate !== pageSession.replayGate || goneRef.current) return null;
            return frameStreamUrl({ runId, runSeq: seqForStream, atByte: cursor.current, workspaceId });
          }, {
            frame: (frame) => handleFrameRef.current(frame),
            open: (reconnecting) => {
              if (reconnecting) scheduleRecoveryRef.current("connection", true);
            },
            error: () => {
              flowRef.current = null;
            }
          }, true);
          pageSession.dropSelected = drop;
          return () => {
            drop();
            if (pageSession.dropSelected === drop) pageSession.dropSelected = null;
          };
        }, [runId, noRecord, archived, seqForStream, gate, workspaceId]);
        useEffect(() => {
          aliveRef.current = true;
          goneRef.current = false;
          cursor.current = 0;
          confirmedBytes.current = 0;
          linesRef.current = [];
          terminalSeq.current = null;
          pendingFrames.current = [];
          followRef.current = !archived;
          setFollow(!archived);
          setLines([]);
          setLoaded(false);
          setError(null);
          clearGaps();
          resetHoles();
          recoveryRef.current = recoveryState();
          return () => {
            aliveRef.current = false;
            openingRef.current?.abort();
          };
        }, [runId, noRecord, reload, clearGaps, archived]);
        const lastGate = useRef(null);
        useEffect(() => {
          if (noRecord || waitingForLog || !archived && pageSession.replayPending) return;
          if (lastGate.current === null) void reload();
          else if (!archived && lastGate.current !== gate) scheduleRecoveryRef.current("connection", true);
          lastGate.current = gate;
        }, [gate, noRecord, archived, waitingForLog, reload]);
        useEffect(() => {
          if (goneRef.current !== true) return;
          linesRef.current = [];
          setLines([]);
        }, [error]);
        const searchModeRef = useRef(null);
        useEffect(() => {
          if (searchModeRef.current === displayMode) return;
          searchModeRef.current = displayMode;
          searchRef.current.recount({ lines: visibleLogLinesOf(linesRef.current), clearedView });
          setSearchSeq((value) => value + 1);
        }, [displayMode, clearedView]);
        useEffect(() => {
          searchRef.current.recount({ lines: visibleLines, clearedView });
          setSearchSeq((value) => value + 1);
        }, [visibleLines, clearedView]);
        const onSearchChange = useCallback((patch) => {
          const search = searchRef.current;
          if (typeof patch?.pattern === "string") search.setPattern(patch.pattern);
          for (const key of ["caseSensitive", "wholeWord", "regex"]) {
            if (typeof patch?.[key] === "boolean") search.setOption(key, patch[key]);
          }
          search.recount({ lines: visibleLines, clearedView: clearedRef.current });
          if (patch?.step !== void 0 && search.step(patch.step).hit) {
            stopFollow();
            revealHit.current = true;
          }
          setSearchSeq((value) => value + 1);
        }, [visibleLines, stopFollow]);
        let body = null;
        if (displayMode === LOG_DISPLAY.unselected) body = h("div", { className: "rd-empty" }, LOG_DISPLAY.unselected);
        else if (displayMode === LOG_DISPLAY.noRecord) body = h(
          "div",
          { className: "rd-empty rd-log-guide" },
          toolIcon("console"),
          h("strong", null, LOG_DISPLAY.noRecord),
          h("span", null, "运行后，输出会显示在这里")
        );
        else if (displayMode === LOG_DISPLAY.noOutput) body = h("div", { className: "rd-empty" }, LOG_DISPLAY.noOutput);
        else if (displayMode === LOG_DISPLAY.cleared) {
          body = h(
            "div",
            { className: "rd-empty" },
            h("div", null, "已清空显示"),
            error === null ? null : h("div", { className: "rd-muted" }, "上次读取失败")
          );
        } else if (display.missing === "zeroLines" && visibleLines.length === 0) body = h("div", { className: "rd-empty" }, "0 行");
        else if (display.missing === "noOutput" && visibleLines.length === 0) body = h("div", { className: "rd-empty" }, LOG_DISPLAY.noOutput);
        const bars = useMemo(() => location ? [] : gapBarsOf({ lines: lines2, upGap: headGap, catchupGap, capGap, holes }), [location, lines2, headGap, catchupGap, capGap, holes]);
        const barRow = (bar) => h("div", { key: bar.key, className: "rd-log-gap" }, bar.text);
        const textRowOf = (line) => {
          const spans = hitsOfLine(searchRef.current, line.line);
          if (showsContent === false || spans.length === 0) return line.text;
          const parts = [];
          let at = 0;
          for (const span of spans) {
            if (span.start > at) parts.push(line.text.slice(at, span.start));
            parts.push(h("mark", { key: `hit-${span.start}`, className: span.current === true ? "rd-find-hit rd-find-hit--current" : "rd-find-hit" }, line.text.slice(span.start, span.end)));
            at = span.end;
          }
          if (at < line.text.length) parts.push(line.text.slice(at));
          return parts;
        };
        const rowsWithGaps = [];
        if (showsContent) {
          displayed.forEach((line, index) => {
            for (const bar of gapBarsBeforeLine(bars, line, index)) rowsWithGaps.push(barRow(bar));
            if (visibleLineSet.has(line) === false) return;
            const errorRow = line.stream === "stderr";
            rowsWithGaps.push(
              h(
                "div",
                { key: `${line.line}:${line.byteStart}`, className: "rd-log-line", "data-log-line": line.line },
                h("span", { className: errorRow ? "rd-log-text rd-log-text--error" : "rd-log-text" }, textRowOf(line)),
                line.truncated === void 0 ? null : h("span", {
                  className: "rd-warn",
                  "data-role": "log-truncated"
                }, `已截短：字节偏移 ${line.truncated.byteOffset}，保留 ${line.truncated.shownBytes} / ${line.truncated.totalBytes} 字节`)
              )
            );
          });
        }
        if (showsContent) for (const bar of gapBarsAtTail(bars)) rowsWithGaps.push(barRow(bar));
        const content = h(
          "div",
          {
            className: wrap === false ? "rd-log rd-log--nowrap" : "rd-log",
            ref: boxRef,
            onScroll
          },
          !location && showsContent && displayMode === LOG_DISPLAY.content && atStart ? h("div", { className: "rd-log-start" }, "已到日志开头") : null,
          ...rowsWithGaps,
          visibleTail.length ? h(
            "div",
            { className: "rd-log-tail", "data-for": record?.runId ?? runId.slice(IDLE_PREFIX.length), role: "status" },
            visibleTail.map(({ key, text: text3 }, index) => h("div", { key: `${key}-${index}`, "data-item": key }, text3))
          ) : null,
          showsContent && displayState.loading ? h("div", { className: "rd-muted" }, "加载中…") : null,
          !location && showsContent && newOutput && viewBottom === false && !searchRef.current.hit.hit ? h("button", { type: "button", className: "rd-log-new", onClick: onJumpBottom }, "有新输出") : null
        );
        return h(
          "div",
          { className: "rd-panel rd-logview", onContextMenu: onOpenMenu ?? void 0 },
          // 查找条与日志区同处一个框内:查找条贴日志区顶部内嵌(IDEA 控制台查找条),
          // 深搜模态框按 rd-panel 定位,盖住整个面板;日志区是它之下的兄弟
          h(
            "div",
            { className: "rd-logbox", ref: logboxRef, tabIndex: -1 },
            searchRef.current.open ? h(SearchBar, {
              state: searchRef.current,
              onChange: onSearchChange,
              // 深搜入口是另一条路径:只落定关键词,不挪动第 7 项。
              // 模态框由外层面板渲染(遮罩要盖住整个面板),这里只上报冻结参数
              onDeep: (patch) => {
                if (typeof patch?.pattern === "string" && patch.pattern !== searchRef.current.pattern) {
                  searchRef.current.setPattern(patch.pattern);
                  searchRef.current.recount({ lines: visibleLines, clearedView: clearedRef.current });
                }
                onDeepOpen?.(patch?.deep ?? { pattern: searchRef.current.pattern, options: searchRef.current.options });
                setSearchSeq((value) => value + 1);
              },
              onClose: () => {
                searchRef.current.closeBar();
                setSearchSeq((value) => value + 1);
                const origin = findOriginRef.current;
                findOriginRef.current = null;
                const target = origin?.isConnected && !origin.disabled ? origin : logboxRef.current;
                target?.focus({ preventScroll: true });
              },
              deepDisabled: displayState.cleared !== true
            }) : null,
            showsContent && (location || !archived && !follow && searchRef.current.hit.hit && !stopped()) ? h(
              "div",
              { className: "rd-listbar" },
              h("span", { className: "rd-muted", role: "status" }, location ? `搜索快照 · 第 ${location.item.line} 行` : "已暂停跟随"),
              h("button", { className: "rd-button", type: "button", "data-role": "resume-log", onClick: () => {
                setLocation(null);
                searchRef.current.resetHits();
                setSearchSeq((value) => value + 1);
                firstFrameRef.current = true;
                onJumpBottom();
              } }, archived || stopped() || CONFIRMED_TERMINAL.has(record?.state) ? "返回日志末尾" : "恢复实时跟随")
            ) : null,
            content,
            visibleTail.length ? null : body
          ),
          // 顶部叠放:瞬时提示 > 损坏错误 > 读取失败 > 已到开头 > 加载标记
          toast === null ? null : h("div", { className: "rd-toast" }, toast.text),
          corrupted ? h("div", { className: "rd-log-error" }, "运行记录文件损坏") : null,
          !corrupted && error !== null && displayMode === LOG_DISPLAY.content ? h(
            "div",
            { className: "rd-log-error", role: "alert" },
            h("span", null, `读取失败：${error}`),
            RECOVER_GONE.includes(error) ? null : h("button", {
              type: "button",
              className: "rd-button",
              disabled: inFlight > 0 || !archived && pageSession.replayPending,
              onClick: () => {
                if (!openingRef.current && !upInFlight.current && !flowRef.current && !goneRef.current) void reload();
              }
            }, "重试读取")
          ) : null
        );
      };
      function emptyPageSession() {
        return {
          listScrollTop: 0,
          state: createSessionState(),
          // 宿主当前会话给出的工作区身份(每次读取重取)
          hostWorkspace: null,
          // 宿主服务:会话(当前会话是谁)与工作区(当前会话归属哪个工作区)
          sessions: null,
          workspaces: null,
          // 宿主工作区导航服务;旧宿主不提供时保留静态工作区名称
          uiWorkspace: null,
          uiWorkspaceActivation: null,
          // 分隔条比例(百分比),页面会话内保留,刷新回默认
          split: DEFAULT_SPLIT,
          columnSplit: WIDE_SPLIT,
          // 最近一次读取的序号:晚到的响应按它丢弃
          readToken: 0,
          tasksRebuild: null,
          // 当前选中与正在看的日志。选择存的是「工作区路径 + runId」二元组(r24 L498):
          // runId 为 null 表示选中的是一条配置(还没有记录)
          selectedRunId: null,
          selectedWorkspacePath: null,
          selectedConfigId: null,
          selectedDisplay: null,
          displayRows: /* @__PURE__ */ new Map(),
          displayReads: /* @__PURE__ */ new Map(),
          openLogRunId: null,
          archiveId: null,
          // 行操作被拒的原因:只给当前选中对象那一条,保留到下一次重新读取(r24 L522)
          rejected: null,
          // 列表区顶部的操作反馈(含「本次操作已撤销」):{ kind, configId, text },被拒原因型按配置去重
          notices: [],
          // 深搜模态框:开合与冻结参数在面板层持有,遮罩盖住整个面板(需求 L709)
          deepOpen: false,
          deepGeneration: null,
          deepFrozen: null,
          // 四类提示各自的收纳条展开状态(按类 key);属于页面会话,重新读取保留
          noticeExpanded: /* @__PURE__ */ new Map(),
          // 结束提示(需求第 2 节):新→旧;endShown 是这个页面会话里已经提示过的 runId;
          // endExpanded 是「还有 N 条已结束」收纳条的展开状态。面板每次展开都另起一份
          endNotices: [],
          endShown: /* @__PURE__ */ new Set(),
          endExpanded: false,
          // 右键菜单、删除/清理的二次确认:同一时刻最多一个
          menu: null,
          confirm: null,
          clearingOnce: /* @__PURE__ */ new Set(),
          onceReads: createOnceReads(),
          // 首次读取成功前不把连上当作重连
          runsReady: false,
          // 重放进行中:到达的状态帧只记残留,重放完成后再按序并入
          replayPending: false,
          replayResidue: [],
          // 重放闸门:每次重放结束换一个新对象并唤醒等待者,选中流据此只重建一次
          replayGate: {},
          // 重放序号:晚到的旧重放结果按它丢弃
          replayToken: 0,
          // 当前工作区的用户分组折叠另走账本持久化
          list: createListState(),
          // 当前工作区的配置列表搜索词;切换已加载工作区时清空
          listQuery: "",
          listSearchWorkspace: null,
          // 日志正文自动换行:本机浏览器保留的显示偏好
          logWrap: readLogWrap(browserStorageOf()),
          // 已加载工作区分组折叠写入串行队列:按工作区路径
          groupWriteQueue: /* @__PURE__ */ new Map(),
          // 正在提交的组:键是「工作区路径:组名」,提交期间禁用该组
          groupWriteBusy: /* @__PURE__ */ new Set(),
          // 配置编辑器:状态、遮罩根与忙碌标记。绑定工作区在打开那一刻定死
          editorState: null,
          editorHost: null,
          editorRoot: null,
          editorBusy: false,
          editorOpening: null,
          editorScan: null,
          // 原始日志入口状态:倒计时起点 + 失败原因,只属于当前选中的记录(键是 runId)
          logOpen: openLogInitial(),
          logOpenKey: null,
          // 读取失败提示上的「列出出错的位置和原因」是否展开
          readFailureDetailOpen: false,
          // 列表行拖动排序的手势态:null = 没有手势在拖;非 null = 按下后的累计位移与是否已跨过阈值
          rowDrag: null,
          // 刚跨过阈值的拖动手势在松手后短窗内消费 click,防止浏览器补发的 click 变成选中/展开
          rowClickGuard: false
        };
      }
      let pageGeneration = 0;
      const pageSession = emptyPageSession();
      function disposeEditor() {
        pageSession.editorOpening?.abort();
        pageSession.editorRoot?.unmount();
        pageSession.editorRoot = null;
        unmountOverlay(pageSession.editorHost);
        pageSession.editorHost = null;
      }
      function workspaceOfSession(workspacesState, sessionId) {
        if (sessionId === null) return null;
        const items = workspacesState?.items ?? [];
        const owner = items.find((item) => (item.sessionIds ?? []).includes(sessionId)) ?? null;
        if (owner === null) return null;
        return { id: owner.workspaceId, path: owner.path, title: owner.title };
      }
      function readTargetWorkspace() {
        const sessionId = currentSessionId;
        const workspace = workspaceOfSession(pageSession.workspaces?.list?.getSnapshot?.(), sessionId);
        if (workspace === null) return { target: null, hint: { workspaceId: null } };
        return { target: { ...workspace, workspaceId: workspace.id }, hint: { workspaceId: workspace.id, title: workspace.title } };
      }
      const { MenuToggle, OtherTasks, Row, Menu, Confirm, menuAnchor } = createListView({ React });
      const Panel = ({ barProps, dragTitle, closePanel, width, height, onCounts, badgeRuns }) => {
        const [version, bump] = useReducer((value) => value + 1, 0);
        const [logActions, setLogActions] = useState(null);
        const logActionsRef = useRef(null);
        const [busy, setBusy] = useState(false);
        const [workspaceSwitching, setWorkspaceSwitching] = useState(false);
        const pendingStops = useMemo(() => /* @__PURE__ */ new Map(), []);
        const forceStopOf = (record) => record?.state === "stopping" || record?.state === "stop-unconfirmed-live";
        const stopPending = (record) => {
          const pending = pendingStops.get(record?.runId);
          return !!pending && (pending.force || !forceStopOf(record));
        };
        const state = pageSession.state;
        const activeRun = pageSession.openLogRunId === null ? null : isOnceRunId(pageSession.openLogRunId) ? findOnce(state, pageSession.openLogRunId) : state.runs.find((run) => run.runId === pageSession.openLogRunId) ?? null;
        const workspaceOf = (record) => pageSession.workspaces?.list?.getSnapshot?.()?.items?.find((item) => item.path === record.workspace)?.workspaceId;
        const history = activeRun?.previous;
        const previous = history?.archived && history.runId && history.runId !== activeRun.runId && history.configId === activeRun.configId && (!activeRun.archiveRunId || activeRun.archiveRunId === history.runId) && history.workspace === activeRun.workspace ? history : null;
        const archived = previous !== null && previous.runId === pageSession.archiveId;
        if (!archived) pageSession.archiveId = null;
        const openLogRun = archived ? previous : activeRun;
        const logId = openLogRun?.runId ?? pageSession.openLogRunId;
        const logWorkspaceId = archived ? workspaceOf(previous) : isOnceRunId(logId) ? state.loaded.id : null;
        const openLogGeneration = logId === null ? null : `${logId}:${openLogRun?.runSeq ?? "idle"}`;
        const invokeLogAction = useCallback((id) => {
          const actions = logActionsRef.current;
          if (actions === null) return;
          if (id === "searchLog") actions.search?.();
          else if (id === "clearDisplay") actions.clear?.();
        }, []);
        const openLogMenu = useCallback((event) => {
          if (event.defaultPrevented === true) return;
          if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
          const selection = event.currentTarget?.ownerDocument?.defaultView?.getSelection?.();
          if (selection !== null && selection !== void 0 && selection.isCollapsed === false && event.currentTarget.contains(selection.anchorNode) === true) return;
          const actions = logActionsRef.current;
          if (actions === null || actions.generation !== openLogGeneration) return;
          const items = logMenuOf(actions);
          if (items.some((item) => item.enabled === true) === false) return;
          event.preventDefault();
          event.stopPropagation();
          pageSession.menu = {
            x: event.clientX ?? 0,
            y: event.clientY ?? 0,
            target: { kind: "log", runId: actions.runId, generation: actions.generation },
            items
          };
          bump();
        }, [bump, openLogGeneration]);
        const pendingArchive = previous ? null : activeRun?.archiveRunId;
        const ownerId = activeRun?.runId;
        useEffect(() => {
          if (!pendingArchive) return void 0;
          const controller = new AbortController();
          void fetchJson("/runs", { signal: controller.signal }, state.loaded?.id).then((body) => {
            if (controller.signal.aborted || !body?.ok) return;
            const previous2 = body.runs?.find((item) => item.runId === ownerId)?.previous;
            if (previous2?.runId !== pendingArchive) return;
            const current = pageSession.state;
            const owner = current.runs.find((item) => item.runId === ownerId && item.archiveRunId === pendingArchive);
            if (!owner) return;
            pageSession.state = { ...current, runs: current.runs.map((item) => item === owner ? { ...owner, previous: previous2 } : item) };
            bump();
          }).catch(() => {
          });
          return () => controller.abort();
        }, [ownerId, pendingArchive, state.loaded?.id, bump]);
        useEffect(() => () => pageSession.rowDrag?.cancel(), []);
        const pendingRunReads = useMemo(() => /* @__PURE__ */ new Map(), []);
        const runReads = useRef({ issued: 0, applied: 0, replay: 0 });
        const scanReads = useRef({ issued: 0, applied: 0 });
        const replayRequest = useRef(null);
        const queuedCounts = useRef(false);
        const beforeTerminal = useMemo(() => /* @__PURE__ */ new Map(), []);
        function reconcileBufferedFrames(snapshot) {
          const active = new Map(snapshot.runs.map((run) => [run.runId, run]));
          const reconcile = (frames) => {
            let keep = 0;
            for (const frame of frames) {
              const row = active.get(frame.runId);
              if (row ? row.runSeq === frame.runSeq && row.state === frame.state : !countedRun(frame)) frames[keep++] = frame;
            }
            frames.length = keep;
          };
          reconcile(pageSession.replayResidue);
          for (const [frames, snapshot2] of pendingRunReads) if (snapshot2) reconcile(frames);
        }
        function checkedRuns(body, hint, frames, sequence2) {
          if (sequence2 < runReads.current.applied) return null;
          runReads.current.applied = sequence2;
          const read = readRunsResponse(body, hint);
          if (!read.ok) return read;
          if (queuedCounts.current) {
            const latest = badgeRuns.current;
            const runs = frames.reduce(applyRunFrame, read.runs);
            if (!latest || !countsMatch({ runsLoaded: true, runs }, countSnapshot({ ok: true, runs: latest }))) {
              return { ok: false, corrupted: latest === null, superseded: true };
            }
          }
          if (pageSession.replayPending && sequence2 > runReads.current.replay) pageSession.replayResidue.length = 0;
          return read;
        }
        function finishRunRead(frames) {
          pendingRunReads.delete(frames);
          if (!queuedCounts.current) return;
          queueMicrotask(() => {
            if (!onceRefresh.active || !queuedCounts.current) return;
            const runs = badgeRuns.current;
            onCounts.current?.(countSnapshot({ ok: runs !== null, runs }));
          });
        }
        const badgeRead = useRef(null);
        function confirmBadge(source, result) {
          if (!onceRefresh.active || source !== badgeRead.current) return;
          badgeRead.current = null;
          if (result?.ok) badgeRuns.current = pageSession.state.runs;
          else if (result?.corrupted) badgeRuns.current = null;
        }
        const panelRead = (path, workspaceId, request) => readPanelSnapshot(fetchJson, path, workspaceId, request);
        function beginRunRead({ snapshot = true } = {}) {
          const frames = [];
          if (snapshot) badgeRead.current = frames;
          pendingRunReads.set(frames, snapshot);
          return frames;
        }
        function noteRunFrame(frame) {
          if (badgeRuns.current) badgeRuns.current = applyRunFrame(badgeRuns.current, frame);
          for (const frames of pendingRunReads.keys()) frames.push(frame);
        }
        const { onceReads, displayReads, displayRows } = pageSession;
        const onceRefresh = useMemo(() => ({ pending: null, timer: null, earliest: 0, missing: /* @__PURE__ */ new Set(), reconcile: false }), []);
        function cancelOnceRefresh() {
          onceRefresh.pending?.abort();
          onceRefresh.pending = null;
          clearTimeout(onceRefresh.timer);
          onceRefresh.timer = null;
          onceRefresh.earliest = 0;
          onceRefresh.reconcile = false;
          onceRefresh.missing.clear();
        }
        useEffect(() => {
          onceRefresh.active = true;
          return () => {
            onceRefresh.active = false;
            for (const id of displayReads.keys()) displayReads.set(id, null);
            cancelOnceRefresh();
          };
        }, []);
        function mergeOnce(read, next, body, scan) {
          const snapshot = body?.ok && body.once?.workspace === next.loaded?.path ? body.once : scan?.ok ? scan : null;
          pageSession.state = onceReads.merge(read, pageSession.state, next, snapshot);
          const loaded = pageSession.state.loaded;
          if (read.workspaceId !== loaded?.id) return;
          for (const frame of read.frames.values()) {
            if (frame.kind === "state" && frame.workspace === loaded.path && !findOnce(pageSession.state, frame.runId)) {
              onceRefresh.missing.add(frame.runId);
            }
          }
          refreshMissingOnce();
        }
        async function refreshMissingOnce() {
          const refresh = onceRefresh;
          const { loaded } = pageSession.state;
          if (!refresh.active || !loaded || refresh.pending || refresh.timer !== null) return;
          for (const id of refresh.missing) if (findOnce(pageSession.state, id)) refresh.missing.delete(id);
          if (!refresh.reconcile && !refresh.missing.size) return;
          const wait = refresh.earliest - Date.now();
          if (wait > 0) {
            refresh.timer = setTimeout(() => {
              refresh.timer = null;
              void refreshMissingOnce();
            }, wait);
            return;
          }
          refresh.missing.clear();
          refresh.reconcile = false;
          const request = new AbortController();
          refresh.pending = request;
          refresh.earliest = Date.now() + ONCE_REFRESH_MIN_MS;
          const read = onceReads.begin(loaded.id);
          try {
            const body = await fetchJson("/scan?once=1", { signal: request.signal }, loaded.id).catch(() => null);
            if (request.signal.aborted || !sameLoaded(loaded) || !body?.ok) return;
            mergeOnce(read, pageSession.state, null, body);
            if (isOnceRunId(pageSession.selectedRunId)) correctSelection();
            bump();
          } finally {
            onceReads.cancel(read);
            if (refresh.pending === request) {
              refresh.pending = null;
              void refreshMissingOnce();
            }
          }
        }
        function receiveOnce(frame) {
          if (frame.runSeq !== 1 || frame.kind !== "state" && frame.kind !== "end") return;
          onceReads.note(frame);
          const { loaded } = pageSession.state;
          if (frame.kind === "end") onceRefresh.missing.delete(frame.runId);
          if (frame.kind === "state" && (!loaded || frame.workspace !== loaded.path)) return;
          if (frame.kind === "state" && !findOnce(pageSession.state, frame.runId)) {
            onceRefresh.missing.add(frame.runId);
            void refreshMissingOnce();
            return;
          }
          const next = applyOnceFrame(pageSession.state, frame);
          if (next === pageSession.state) return;
          pageSession.state = next;
          if (frame.kind === "end") {
            const focused = listPaneRef.current?.ownerDocument.activeElement;
            if (focused?.closest(".rd-row, .rd-menu") && focused.closest(".rd-float-panel")) returnFocus.current = true;
            pageSession.notices = pageSession.notices.filter((item) => item.configId !== frame.runId);
            if (pageSession.selectedRunId === frame.runId) correctSelection();
          }
          bump();
        }
        const reportGeneration = useCallback((runSeq, kind, frame) => {
          const id = pageSession.openLogRunId;
          if (id === null || frame.runId !== id || !Number.isInteger(runSeq)) return;
          if (isOnceRunId(id)) return receiveOnce(frame);
          const before = pageSession.state.runs;
          const current = before.find((run) => run.runId === id);
          if (!current || current.runSeq > runSeq) return;
          const switched = current.runSeq !== runSeq;
          const update = switched && kind !== "state" ? { kind: "state", runId: id, runSeq } : frame;
          const next = applyRunFrame(before, update);
          if (next === before) return;
          noteRunFrame(update);
          pageSession.state = { ...pageSession.state, runs: next };
          if (switched) {
            pageSession.dropSelected?.();
            if (pageSession.runsReady === true) pageSession.requestReplay?.();
          } else correctSelection();
          bump();
        }, []);
        const reload = useCallback(async (boundWorkspace = null, { clearFeedback = true, probe = false, rejectToken = pageSession.rejectToken } = {}) => {
          if (!onceRefresh.active) return;
          beforeTerminal.clear();
          pageSession.rowDrag?.cancel();
          pageSession.menu = null;
          if (pageSession.editorScan !== null && pageSession.editorScan !== void 0) {
            pageSession.editorScan = null;
            renderEditorOverlayRef.current();
          }
          const generation = pageGeneration;
          const token = ++pageSession.readToken;
          const priorRuns = pageSession.state.runsLoaded ? pageSession.state.runs : badgeRuns.current ?? [];
          const readFrames = beginRunRead();
          let onceRead;
          const current = () => onceRefresh.active && generation === pageGeneration && token === pageSession.readToken;
          setBusy(true);
          try {
            const probeTarget = readTargetWorkspace();
            const probed = boundWorkspace === null ? probeTarget : { target: boundWorkspace, hint: { workspaceId: boundWorkspace.workspaceId ?? boundWorkspace.id, title: boundWorkspace.title } };
            if (generation !== pageGeneration) return;
            const hinted = boundWorkspace ?? probed.target ?? (probeTarget.target === null ? pageSession.hostWorkspace : null);
            const target = hinted === null ? null : { id: hinted.workspaceId ?? hinted.id, path: hinted.path, title: hinted.title };
            if (boundWorkspace === null) pageSession.hostWorkspace = target === null ? null : { ...target, workspaceId: target.id, staleRefresh: pageSession.hostWorkspace?.staleRefresh === true };
            const plan2 = planTargetRead({ target, loaded: pageSession.state.loaded });
            if (plan2.action !== "read") {
              const sequence3 = ++runReads.current.issued;
              if (!pageSession.runsReady && !pageSession.state.loaded) onceRefresh.loading = onceRead = {};
              const body = pageSession.state.loaded === null ? await panelRead("/runs") : null;
              if (current()) {
                if (channelUnavailable(body)) return;
                const globalRuns = body === null && pageSession.state.loaded ? null : checkedRuns(body, probed.hint, readFrames, sequence3);
                pageSession.state = applyReadResult(pageSession.state, { target: probed.target, scan: null, runs: globalRuns });
                if (globalRuns?.ok) {
                  pageSession.state = { ...pageSession.state, runs: readFrames.reduce(applyRunFrame, pageSession.state.runs) };
                  pageSession.runsReady = true;
                  correctSelection();
                  if (onceRead?.reconcile) pageSession.requestReplay();
                }
                confirmBadge(readFrames, globalRuns);
                bump();
              }
              return;
            }
            const readId = probed.hint.workspaceId ?? target?.id ?? null;
            onceRead = onceReads.begin(readId);
            onceRefresh.loading = onceRead;
            const scanSequence = ++scanReads.current.issued;
            const scanBody = await panelRead(probe === true ? "/scan?probe=1" : "/scan", readId);
            if (current() === false || channelUnavailable(scanBody)) return;
            readFrames.length = 0;
            const sequence2 = ++runReads.current.issued;
            const [runsBody, settingsBody] = await Promise.all([
              panelRead("/runs", readId),
              panelRead("/settings")
            ]);
            if (current() === false || channelUnavailable(runsBody) || channelUnavailable(settingsBody)) return;
            const settingsCorrupted = settingsBody?.code === "store/corrupted" && settingsBody.store === "settings";
            const settingsPath = settingsCorrupted && typeof settingsBody.path === "string" && settingsBody.path !== "" ? settingsBody.path : null;
            const readSettings = settingsBody?.ok === true || settingsCorrupted;
            const runs = checkedRuns(runsBody, { workspaceId: readId, title: target?.title ?? null }, readFrames, sequence2);
            const keepScan = scanSequence < scanReads.current.applied && sameLoaded(target);
            if (!keepScan) scanReads.current.applied = scanSequence;
            const scan = keepScan ? null : readScanResponse(scanBody, { workspaceId: readId, title: target?.title ?? null });
            const beforeMerge = pageSession.state.runs;
            const next = keepScan ? applyRunsResult(pageSession.state, runs) : applyReadResult(pageSession.state, {
              target,
              scan: { ...scan, ...readSettings ? { settingsCorrupted, settingsPath } : {} },
              runs
            });
            if (pageSession.state.loaded?.id !== next.loaded?.id || pageSession.state.loaded?.path !== next.loaded?.path) cancelOnceRefresh();
            const reconcileRuns = onceRead.reconcile && !pageSession.runsReady;
            if (onceRead.reconcile && !reconcileRuns && next.loaded?.id === readId) onceRefresh.reconcile = true;
            mergeOnce(onceRead, next, runsBody, scanBody);
            if (runs) pageSession.state = { ...pageSession.state, runs: readFrames.reduce(applyRunFrame, pageSession.state.runs) };
            settleDisplay(scan, priorRuns, beforeMerge);
            confirmBadge(readFrames, runs);
            if (isOnceRunId(pageSession.selectedRunId) || pageSession.state.loadState === "ok" && !pageSession.state.targetUnreachable) correctSelection();
            pageSession.endNotices = pruneEndNotices(pageSession.endNotices, {
              runs: pageSession.state.runs,
              loadedPath: pageSession.state.loaded?.path ?? null
            });
            if (clearFeedback === true) pageSession.notices = boundWorkspace ? pageSession.notices.filter((item) => item.kind === "clearDeleted") : [];
            else pageSession.notices = pageSession.notices.filter((item) => item.kind === "reject" && item.rejectId !== rejectToken);
            if (clearFeedback === true || pageSession.rejectToken === rejectToken) pageSession.rejected = null;
            pageSession.runsReady = true;
            pageSession.logOpen = openLogClearFailure(openLogReset(pageSession.logOpen));
            if (reconcileRuns) pageSession.requestReplay();
            bump();
          } finally {
            if (onceRefresh.loading === onceRead) onceRefresh.loading = null;
            onceReads.cancel(onceRead);
            finishRunRead(readFrames);
            if (current()) setBusy(false);
          }
        }, []);
        function settleDisplay(scan, priorRuns, beforeMerge) {
          const { loaded, runs, configs } = pageSession.state;
          if (!loaded) return;
          const full = scan?.ok && scan.workspace;
          const known = new Set((full ? priorRuns : beforeMerge).map((run) => run.runId));
          const listed = new Set(configs.map((config) => config.configId));
          const ids = /* @__PURE__ */ new Set();
          for (const run of runs) {
            if (run.workspace === loaded.path && !known.has(run.runId) && !run.configLabel && !listed.has(run.configId)) ids.add(run.runId);
          }
          if (full) {
            for (const id of displayRows.keys()) if (!ids.has(id)) displayRows.delete(id);
            for (const id of displayReads.keys()) if (!ids.has(id)) displayReads.delete(id);
          }
          readMissingDisplay(runs, ids);
        }
        function readMissingDisplay(records, ids) {
          const { loaded, configs } = pageSession.state;
          if (!loaded) return;
          for (const { runId, configLabel } of records) {
            if (configLabel) {
              displayRows.delete(runId);
              displayReads.delete(runId);
            }
          }
          if (!ids.size) return;
          const known = new Set(configs.map((config) => config.configId));
          for (const { workspace, runId, configId, configLabel } of records) {
            if (!ids.has(runId) || workspace !== loaded.path || !configId || configLabel || known.has(configId) || isOnceRunId(runId) || displayRows.has(runId) || displayReads.get(runId)) continue;
            const request = /* @__PURE__ */ Symbol();
            displayReads.set(runId, request);
            void fetchJson(`/runs/${encodeURIComponent(runId)}/display`, {}, loaded.id).catch(() => null).then((result) => {
              if (displayReads.get(runId) !== request) return;
              displayReads.delete(runId);
              if (!onceRefresh.active || !sameLoaded(loaded) || !pageSession.state.runs.some((run) => run.runId === runId && run.configId === configId && run.workspace === workspace)) return;
              if (result?.ok && (result.config === null || result.config?.configId === configId)) displayRows.set(runId, result.config);
              else displayReads.set(runId, null);
              bump();
            });
          }
        }
        useEffect(() => {
          let disconnected = false;
          let retryAfter = 0;
          let backoff = RUN_COUNTS_INTERVAL_MS;
          const noteEndNotice = (frame, before, next) => {
            const state2 = pageSession.state;
            const prior = beforeTerminal.get(frame.runId);
            if (prior && frame.runSeq >= prior.runSeq) beforeTerminal.delete(frame.runId);
            const anomaly2 = anomalyOf({
              storeCorrupted: state2.storeCorrupted,
              loadFailure: state2.loadFailure,
              targetUnreachable: state2.targetUnreachable,
              notWritable: state2.notWritable
            });
            const step = endNoticeStep({
              frame,
              before: prior?.runSeq === frame.runSeq && CONFIRMED_TERMINAL.has(frame.state) ? [prior] : before,
              next,
              configOf: (configId) => state2.configs.find((config) => config.configId === configId) ?? next.map((run) => pageSession.displayRows?.get(run.runId)).find((config) => config?.configId === configId) ?? null,
              showHidden: pageSession.list.showHidden === true,
              anomaly: anomaly2,
              loadedPath: pageSession.state.loaded?.path ?? null,
              notices: pageSession.endNotices,
              shown: pageSession.endShown
            });
            if (step === null) return;
            pageSession.endNotices = step.notices;
            pageSession.endShown = step.shown;
          };
          onCounts.current = async (snapshot) => {
            badgeRead.current = null;
            badgeRuns.current = snapshot.ok ? snapshot.runs : null;
            queuedCounts.current = !!replayRequest.current || [...pendingRunReads.values()].some(Boolean);
            if (snapshot.ok && queuedCounts.current) reconcileBufferedFrames(snapshot);
            if (queuedCounts.current || pageSession.state.staleError === "subprocess-unavailable") return;
            const state2 = pageSession.state;
            if (!snapshot.ok) {
              if (!state2.storeCorrupted) {
                pageSession.state = applyRunsResult(state2, { corrupted: true });
                bump();
              }
              return;
            }
            if (countsMatch(state2, snapshot)) {
              retryAfter = 0;
              backoff = RUN_COUNTS_INTERVAL_MS;
              return;
            }
            if (Date.now() < retryAfter) return;
            const read = await replayRuns(++pageSession.replayToken, true);
            if (read?.ok === false) {
              backoff = Math.min(backoff * 2, 8 * RUN_COUNTS_INTERVAL_MS);
              retryAfter = Date.now() + backoff;
            }
          };
          const close = openFrameStream(() => frameStreamUrl({}), {
            frame: (frame) => {
              if (!acceptsOnGlobal(frame)) return;
              if (isOnceRunId(frame.runId)) return receiveOnce(frame);
              noteRunFrame(frame);
              if (pageSession.replayPending === true) {
                pageSession.replayResidue.push(frame);
                return;
              }
              const before = pageSession.state.runs;
              const next = applyRunFrame(before, frame);
              pageSession.state = { ...pageSession.state, runs: next };
              if (frame.kind === "state" && (displayReads.has(frame.runId) || !before.some((run) => run.runId === frame.runId))) {
                readMissingDisplay(next, /* @__PURE__ */ new Set([frame.runId]));
              }
              noteEndNotice(frame, before, next);
              if (next !== before) correctSelection();
              bump();
            },
            error: () => {
              disconnected = true;
              beforeTerminal.clear();
              replayRequest.current?.abort();
              pageSession.replayPending = pageSession.runsReady === true;
              pageSession.replayToken += 1;
              pageSession.cancelSelectedRecovery?.();
              pageSession.dropSelected?.();
              if (pageSession.replayPending === true) bump();
            },
            open: () => {
              const reconnecting = disconnected && pageSession.runsReady === true;
              const loading = onceRefresh.loading;
              if (disconnected && loading && (!reconnecting || loading.workspaceId !== pageSession.state.loaded?.id)) {
                loading.reconcile = true;
              }
              disconnected = false;
              retryAfter = 0;
              backoff = RUN_COUNTS_INTERVAL_MS;
              if (reconnecting === false) return;
              void replayRuns(++pageSession.replayToken);
            }
          });
          return () => {
            close();
            onCounts.current = null;
            badgeRead.current = null;
            replayRequest.current?.abort();
            pageSession.replayToken += 1;
            pageSession.replayPending = false;
            pageSession.replayResidue = [];
          };
        }, []);
        const replayRef = useRef(null);
        pageSession.requestReplay = () => {
          void replayRef.current?.(++pageSession.replayToken);
        };
        const replayRuns = useCallback(async (token, calibrating = false) => {
          const loaded = pageSession.state.loaded;
          const readToken = pageSession.readToken;
          const generation = pageGeneration;
          const current = () => generation === pageGeneration && token === pageSession.replayToken;
          if (current() === false) return;
          const readFrames = calibrating ? beginRunRead() : null;
          if (!calibrating) {
            const frames = pageSession.replayResidue;
            if (frames.length) {
              const runs = pageSession.state.runs;
              const seq = new Map(runs.map((run) => [run.runId, run.runSeq]));
              const cleared = /* @__PURE__ */ new Set();
              for (const frame of frames) {
                if (frame.kind === "state" && frame.runSeq > seq.get(frame.runId)) seq.set(frame.runId, frame.runSeq);
                if (frame.reason === "cleared" && frame.runSeq === seq.get(frame.runId)) cleared.add(frame.runId);
              }
              if (cleared.size) pageSession.state = { ...pageSession.state, runs: runs.filter((run) => !cleared.has(run.runId)) };
              pageSession.replayResidue = frames.filter((frame) => frame.kind === "end" && frame.reason === "cleared");
            }
            pageSession.replayPending = true;
          }
          const onceRead = loaded && onceReads.begin(loaded.id);
          replayRequest.current?.abort();
          const request = replayRequest.current = new AbortController();
          badgeRead.current = request;
          const sequence2 = ++runReads.current.issued;
          if (!calibrating) runReads.current.replay = sequence2;
          const body = await panelRead("/runs", loaded?.id, request);
          if (replayRequest.current === request) replayRequest.current = null;
          if (calibrating && current() && !body?.ok && badgeRuns.current) queuedCounts.current = false;
          finishRunRead(readFrames);
          if (!current() || calibrating && (readToken !== pageSession.readToken || !sameLoaded(loaded))) return onceReads.cancel(onceRead);
          if (!calibrating) {
            pageSession.replayPending = false;
            pageSession.replayGate = {};
          }
          const residue = readFrames ?? pageSession.replayResidue.splice(0);
          const read = checkedRuns(body, { workspaceId: loaded?.id, title: loaded?.title }, residue, sequence2);
          const older = new Map(pageSession.state.runs.map((run) => [run.runId, run]));
          if (!read) onceReads.cancel(onceRead);
          else if (onceRead) mergeOnce(onceRead, pageSession.state, body);
          if (read?.ok === true) {
            pageSession.runsReady = true;
            const pendingEnds = new Map(beforeTerminal);
            beforeTerminal.clear();
            pageSession.state = applyRunsResult(pageSession.state, { ...read, runs: read.runs.map((record) => {
              const live = older.get(record.runId);
              const prior = pendingEnds.get(record.runId) ?? live;
              if (calibrating && !pageSession.replayPending && prior && prior.runSeq === record.runSeq && !CONFIRMED_TERMINAL.has(prior.state) && CONFIRMED_TERMINAL.has(record.state)) {
                beforeTerminal.set(record.runId, prior);
              }
              return Number.isInteger(live?.runSeq) && live.runSeq > (record.runSeq ?? 0) ? live : record;
            }) });
            pageSession.endNotices = pruneEndNotices(pageSession.endNotices, {
              runs: pageSession.state.runs,
              loadedPath: pageSession.state.loaded?.path ?? null
            });
          } else pageSession.state = applyRunsResult(pageSession.state, read);
          for (const frame of residue) {
            pageSession.state = { ...pageSession.state, runs: applyRunFrame(pageSession.state.runs, frame) };
          }
          const missing = new Set(pageSession.state.runs.filter((run) => !older.has(run.runId) || displayReads.has(run.runId)).map((run) => run.runId));
          readMissingDisplay(pageSession.state.runs, missing);
          confirmBadge(request, read);
          if (read?.ok || residue.length) correctSelection();
          bump();
          if (read && !read.superseded) return read;
        }, []);
        replayRef.current = replayRuns;
        useEffect(() => {
          void reloadRef.current(null, { probe: true });
          const sessionList = pageSession.sessions?.list;
          const workspaceList = pageSession.workspaces?.list;
          if (typeof sessionList?.subscribe !== "function") return void 0;
          const follow = () => {
            const watched = readTargetWorkspace().target;
            pageSession.hostWorkspace = watched === null ? null : { ...watched, workspaceId: watched.id, staleRefresh: pageSession.hostWorkspace?.staleRefresh === true };
            pageSession.state = { ...pageSession.state, targetWorkspace: watched };
            bump();
          };
          const offSession = sessionList.subscribe(follow);
          const offWorkspace = workspaceList?.subscribe?.(follow);
          return () => {
            offSession?.();
            offWorkspace?.();
          };
        }, []);
        function channelUnavailable(body) {
          if (body?.ok !== false || body.reason !== "subprocess-unavailable") return false;
          pageSession.state = { ...pageSession.state, notice: body.message, staleError: body.reason };
          bump();
          return true;
        }
        const reloadRef = useRef(reload);
        reloadRef.current = reload;
        const moreRef = useRef(null);
        useEffect(() => {
          const dismiss = (event) => {
            const more = moreRef.current;
            if (!more?.open) return;
            if (event.type === "keydown") {
              if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.stopPropagation();
              more.querySelector("summary").focus();
            } else if (more.contains(event.target)) return;
            more.open = false;
          };
          const events = ["pointerdown", "focusin", "keydown"];
          for (const name of events) document.addEventListener(name, dismiss, true);
          return () => {
            for (const name of events) document.removeEventListener(name, dismiss, true);
          };
        }, []);
        useEffect(() => {
          pageSession.endNotices = [];
          pageSession.endShown = /* @__PURE__ */ new Set();
          pageSession.endExpanded = false;
        }, []);
        const hostSwitched = hostSwitchNotice({ state, hostWorkspace: pageSession.hostWorkspace }) !== null;
        const refreshHint = hostSwitched || pageSession.hostWorkspace?.staleRefresh === true;
        const collapsedOf = (unit) => {
          if (unit.meta?.ephemeral === true) return pageSession.list.ephemeralCollapsed.has(unit.group);
          const workspace = unit.meta?.workspace ?? null;
          if (workspace !== null && workspace !== state.loaded?.path) {
            return pageSession.list.wsCollapsed.get(workspace)?.has(unit.group) === true;
          }
          return unit.meta?.collapsed === true;
        };
        const toggleGroup = async (unit) => {
          const workspace = unit.meta?.workspace ?? state.loaded?.path ?? null;
          const next = collapsedOf(unit) === false;
          if (unit.meta?.ephemeral === true) {
            const ephemeralCollapsed = new Set(pageSession.list.ephemeralCollapsed);
            if (next) ephemeralCollapsed.add(unit.group);
            else ephemeralCollapsed.delete(unit.group);
            pageSession.list = { ...pageSession.list, ephemeralCollapsed };
            bump();
            return;
          }
          if (workspace !== state.loaded?.path) {
            const set = new Set(pageSession.list.wsCollapsed.get(workspace) ?? []);
            if (next) set.add(unit.group);
            else set.delete(unit.group);
            const wsCollapsed = new Map(pageSession.list.wsCollapsed);
            wsCollapsed.set(workspace, set);
            pageSession.list = { ...pageSession.list, wsCollapsed };
            bump();
            return;
          }
          if (grayReasonsOf({ anomaly }).plan !== null) return;
          const generation = pageGeneration;
          const queues = pageSession.groupWriteQueue;
          const queue = queues.get(workspace) ?? Promise.resolve();
          const task = queue.then(() => {
            if (generation === pageGeneration && sameLoaded(state.loaded)) return writeGroupCollapsed(workspace, unit.group, next);
          });
          queues.set(workspace, task.catch(() => {
          }));
          await task;
        };
        const writeGroupCollapsed = async (workspace, name, collapsed) => {
          const loadedId = state.loaded?.id ?? null;
          const before = pageSession.state.groups.find((group) => group.name === name)?.collapsed === true;
          const applyLocal = (value) => {
            pageSession.state = {
              ...pageSession.state,
              groups: pageSession.state.groups.map((group) => group.name === name ? { ...group, collapsed: value } : group)
            };
            bump();
          };
          const pending = pageSession.groupWriteBusy;
          pending.add(`${workspace}:${name}`);
          applyLocal(collapsed);
          const optimistic = pageSession.state.groups.find((group) => group.name === name);
          let body;
          try {
            body = await fetchJson("/groups", {
              method: "PATCH",
              body: JSON.stringify({ name, collapsed, expectedRevision: pageSession.state.revision ?? void 0 })
            }, loadedId);
          } catch (error) {
            body = { ok: false, code: "network", reason: String(error?.message ?? error) };
          } finally {
            pending.delete(`${workspace}:${name}`);
          }
          if (pending !== pageSession.groupWriteBusy || !sameLoaded(state.loaded)) return;
          if (!optimistic || !pageSession.state.groups.includes(optimistic)) return bump();
          if (body?.ok === true) {
            pageSession.state = {
              ...pageSession.state,
              groups: pageSession.state.groups.map((group) => group.name === name ? { ...group, collapsed: body.group?.collapsed === true } : group),
              revision: typeof body.revision === "number" ? body.revision : pageSession.state.revision,
              staleError: null
            };
            bump();
            return;
          }
          pageSession.state = {
            ...pageSession.state,
            groups: pageSession.state.groups.map((group) => group.name === name ? { ...group, collapsed: before } : group),
            staleError: body?.reason ?? body?.code ?? "config/invalid"
          };
          pushNotice(listText.undo(undoTextOf(body)));
          bump();
        };
        const openEditorScanRef = useRef(null);
        const skippedCountOf = (value) => Array.isArray(value) ? value.length : typeof value === "number" && value > 0 ? Math.floor(value) : 0;
        const runEditorScan = async ({ keepPrevious = false } = {}) => {
          const current = pageSession.editorState;
          if (current === null || current.dirty === true || current.readOnly === true || pageSession.editorBusy === true) return;
          if (pageSession.editorScan?.loading === true || pageSession.editorScan?.busy === true) return;
          const bound = current.boundWorkspace;
          if (!bound) return;
          const generation = pageGeneration;
          const previous2 = pageSession.editorScan;
          const filter = keepPrevious === true && typeof previous2?.filter === "string" ? previous2.filter : "";
          const scan = { loading: true, result: null, selected: /* @__PURE__ */ new Set(), busy: false, error: null, notice: null, filter, progress: null };
          pageSession.editorScan = scan;
          renderEditorOverlayRef.current();
          let result;
          try {
            result = await fetchScanJson("/configs/scan", { method: "POST" }, bound.id, (progress) => {
              if (generation !== pageGeneration || pageSession.editorScan !== scan) return;
              const latest2 = pageSession.editorState;
              if (latest2 === null || latest2.boundWorkspace?.id !== bound.id) return;
              scan.progress = progress;
              renderEditorOverlayRef.current();
            });
          } catch (error) {
            result = { ok: false, code: "network", reason: String(error?.message ?? error) };
          }
          if (generation !== pageGeneration || pageSession.editorScan !== scan) return;
          const latest = pageSession.editorState;
          if (latest === null || latest.boundWorkspace?.id !== bound.id) {
            pageSession.editorScan = null;
            renderEditorOverlayRef.current();
            return;
          }
          const selectedKeys = keepPrevious === true ? selectedKeysAfterRescan(previous2?.result ?? null, previous2?.selected ?? null, result) : defaultSelectedKeys(result);
          const retryFailed = keepPrevious === true && previous2?.result !== null && previous2?.result !== void 0;
          pageSession.editorScan = result?.ok === true ? { ...scan, loading: false, progress: null, result, selected: new Set(selectedKeys), error: null, notice: null } : {
            ...scan,
            loading: false,
            progress: null,
            result: retryFailed ? previous2.result : null,
            selected: new Set(retryFailed ? previous2.selected ?? [] : []),
            error: retryFailed ? scanRetryFailureText(result) : scanFailureText(result),
            notice: null
          };
          renderEditorOverlayRef.current();
        };
        const openEditorScan = () => runEditorScan();
        const rescanEditorScan = () => runEditorScan({ keepPrevious: true });
        openEditorScanRef.current = openEditorScan;
        const closeEditorScan = () => {
          const scan = pageSession.editorScan;
          if (scan === null || scan === void 0 || scan.busy === true) return;
          pageSession.editorScan = null;
          renderEditorOverlayRef.current();
        };
        const toggleEditorScan = (key, checked) => {
          const scan = pageSession.editorScan;
          if (scan === null || scan === void 0 || scan.loading === true || scan.busy === true) return;
          if (typeof key !== "string" || key === "") return;
          if (!(scan.result?.suggestions ?? []).some((item) => item?.key === key && item.existing !== true)) return;
          const selected = new Set(scan.selected ?? []);
          if (checked === true) selected.add(key);
          else selected.delete(key);
          pageSession.editorScan = { ...scan, selected, notice: null };
          renderEditorOverlayRef.current();
        };
        const toggleAllEditorScan = (checked) => {
          const scan = pageSession.editorScan;
          if (scan === null || scan === void 0 || scan.loading === true || scan.busy === true) return;
          const keys = scanVisibleSelectableKeys(scan.result, scan.filter);
          if (keys.length === 0) return;
          const selected = new Set(scan.selected ?? []);
          for (const key of keys) {
            if (checked === true) selected.add(key);
            else selected.delete(key);
          }
          pageSession.editorScan = { ...scan, selected, notice: null };
          renderEditorOverlayRef.current();
        };
        const toggleGroupEditorScan = (keys, checked) => {
          const scan = pageSession.editorScan;
          if (scan === null || scan === void 0 || scan.loading === true || scan.busy === true) return;
          if (!Array.isArray(keys)) return;
          const selectable = new Set(scanSelectableKeys(scan.result));
          const selected = new Set(scan.selected ?? []);
          const targets = /* @__PURE__ */ new Set();
          for (const key of keys) {
            if (typeof key !== "string" || key === "" || targets.has(key) || !selectable.has(key)) continue;
            targets.add(key);
          }
          if (targets.size === 0) return;
          for (const key of targets) {
            if (checked === true) selected.add(key);
            else selected.delete(key);
          }
          pageSession.editorScan = { ...scan, selected, notice: null };
          renderEditorOverlayRef.current();
        };
        const filterEditorScan = (value) => {
          const scan = pageSession.editorScan;
          if (scan === null || scan === void 0 || scan.loading === true || scan.busy === true) return;
          const filter = typeof value === "string" ? value : "";
          if (scan.filter === filter) return;
          pageSession.editorScan = { ...scan, filter };
          renderEditorOverlayRef.current();
        };
        const importEditorScan = async () => {
          const scan = pageSession.editorScan;
          const current = pageSession.editorState;
          if (scan === null || scan === void 0 || scan.loading === true || scan.busy === true) return;
          if (current === null || current.readOnly === true || pageSession.editorBusy === true) return;
          const bound = current.boundWorkspace;
          if (!bound) return;
          const selectable = new Set((scan.result?.suggestions ?? []).filter((item) => item !== null && typeof item === "object" && typeof item.key === "string" && item.existing !== true).map((item) => item.key));
          const keys = [...scan.selected ?? []].filter((key) => selectable.has(key));
          if (keys.length === 0) return;
          const generation = pageGeneration;
          const busyScan = { ...scan, busy: true, error: null, notice: null };
          pageSession.editorScan = busyScan;
          renderEditorOverlayRef.current();
          let result;
          try {
            result = await fetchJson("/configs/import", { method: "POST", body: JSON.stringify({ keys }) }, bound.id);
          } catch (error) {
            result = { ok: false, code: "network", reason: String(error?.message ?? error) };
          }
          if (generation !== pageGeneration || pageSession.editorScan !== busyScan) return;
          const latest = pageSession.editorState;
          if (latest === null || latest.boundWorkspace?.id !== bound.id) {
            pageSession.editorScan = null;
            renderEditorOverlayRef.current();
            return;
          }
          const added = typeof result?.added === "number" && result.added > 0 ? Math.floor(result.added) : 0;
          let replaced = null;
          if (added > 0) {
            const configIds = Array.isArray(result?.configIds) ? result.configIds : [];
            const configId = typeof configIds[0] === "string" ? configIds[0] : void 0;
            let opened = null;
            try {
              opened = await openConfigEditor({
                entry: "manage",
                configId,
                request: (path, init) => fetchJson(path, init, bound.id)
              });
            } catch {
              opened = null;
            }
            if (generation !== pageGeneration || pageSession.editorScan !== busyScan) return;
            const after = pageSession.editorState;
            if (after === null || after.boundWorkspace?.id !== bound.id) {
              pageSession.editorScan = null;
              renderEditorOverlayRef.current();
              return;
            }
            if (opened?.ok === true) replaced = { ...opened.state, boundWorkspace: bound };
          }
          if (result?.ok === true) {
            if (added > 0) {
              if (replaced !== null) {
                pageSession.editorState = { ...replaced, importSuccess: added };
                pageSession.editorScan = null;
              } else {
                pageSession.editorScan = { ...busyScan, busy: false, error: `已添加 ${added} 个运行配置，但重新打开编辑器失败，请重新打开编辑器` };
              }
              renderEditorOverlayRef.current();
              return;
            }
            const skipped = skippedCountOf(result?.skipped);
            pageSession.editorScan = { ...busyScan, busy: false, notice: skipped > 0 ? `没有新增配置，已跳过 ${skipped} 条` : "没有新增配置" };
            renderEditorOverlayRef.current();
            return;
          }
          if (replaced !== null) pageSession.editorState = replaced;
          pageSession.editorScan = { ...busyScan, busy: false, error: scanImportFailureText(result) };
          renderEditorOverlayRef.current();
        };
        const renderEditorOverlayRef = useRef(() => {
        });
        const switchEditorDraft = (id) => {
          const now = pageSession.editorState;
          if (!now || pageSession.editorBusy || now.readOnly && id === NEW_DRAFT_KEY) return;
          pageSession.editorState = switchDraft(now, id);
          renderEditorOverlayRef.current();
        };
        renderEditorOverlayRef.current = () => {
          const host = pageSession.editorHost;
          const current = pageSession.editorState;
          if (host === null || host === void 0) return;
          if (current === null) {
            disposeEditor();
            returnFocus.current = true;
            bump();
            return;
          }
          if (pageSession.editorRoot === null) {
            try {
              pageSession.editorRoot = ReactDOMClient.createRoot(host);
            } catch {
              return;
            }
          }
          pageSession.editorRoot.render(h(EditorView, {
            state: current,
            busy: pageSession.editorBusy === true,
            scan: pageSession.editorScan,
            onScanOpen: () => void openEditorScan(),
            onScanRescan: () => void rescanEditorScan(),
            onScanClose: closeEditorScan,
            onScanToggle: toggleEditorScan,
            onScanToggleAll: toggleAllEditorScan,
            onScanGroupToggle: toggleGroupEditorScan,
            onScanFilter: filterEditorScan,
            onScanImport: () => void importEditorScan(),
            onProjectMapping: (body) => fetchJson("/editor/project", { method: "POST", body: JSON.stringify(body) }, current.boundWorkspace.id),
            onRefreshCatalog: async () => {
              const generation = pageGeneration;
              const payload = await fetchJson("/editor", void 0, current.boundWorkspace.id);
              const latest = pageSession.editorState;
              if (generation !== pageGeneration || !latest || latest.boundWorkspace !== current.boundWorkspace) return;
              if (!payload?.ok || payload.settingsCorrupted) throw new Error("无法读取运行环境");
              pageSession.editorState = { ...latest, targets: payload.targets ?? [], sdks: payload.sdks ?? [], sdkProfiles: payload.sdkProfiles ?? [], settingsCorrupted: false };
              renderEditorOverlayRef.current();
            },
            onCreate: () => switchEditorDraft(NEW_DRAFT_KEY),
            onDelete: deleteEditorConfig,
            onEdit: (configId, patch) => {
              const now = pageSession.editorState;
              if (!now || pageSession.editorBusy || now.readOnly) return;
              pageSession.editorState = editDraft(now, configId, patch);
              renderEditorOverlayRef.current();
            },
            onSelect: switchEditorDraft,
            onSave: (action, nextId) => void submitEditorSave(action, nextId),
            onReorder: (source, target, after) => {
              const now = pageSession.editorState;
              if (source === target || now?.drafts.get(source)?.configId == null || now.drafts.get(target)?.configId == null) return;
              const ids = [...now.drafts.keys()].filter((id) => id !== source);
              ids.splice(ids.indexOf(target) + Number(after), 0, source);
              pageSession.editorState = orderDrafts(now, ids);
              pageSession.editorRenderQueued = false;
              renderEditorOverlayRef.current();
            },
            onCancel: () => {
              const now = pageSession.editorState;
              if (now === null) return;
              const cancelled = cancelEditing(now).state;
              if ((cancelled.drafts?.size ?? 0) === 0) {
                void closeEditorRef.current();
                return;
              }
              pageSession.editorState = { ...cancelled, boundWorkspace: now.boundWorkspace };
              scheduleOverlayRender();
            },
            onDuplicate: (configId) => void duplicateConfig(configId),
            onOverwrite: () => void submitEditorSave(null, current.banner?.review?.nextId, true),
            onReload: () => {
              const now = pageSession.editorState;
              if (now === null) return;
              const bound = now.boundWorkspace ?? null;
              pageSession.editorState = null;
              pageSession.editorScan = null;
              renderEditorOverlayRef.current();
              if (bound !== null) void reloadRef.current(bound);
            },
            onReselect: () => {
              const now = pageSession.editorState;
              if (now === null) return;
              pageSession.editorState = reselectDraft({ ...now, saveError: { kind: "field", parameter: "configId" } });
              scheduleOverlayRender();
            },
            onClose: () => void closeEditorRef.current()
          }));
        };
        const overlayQueuedRef = useRef(false);
        const scheduleOverlayRender = () => {
          if (overlayQueuedRef.current) return;
          overlayQueuedRef.current = true;
          void Promise.resolve().then(() => {
            overlayQueuedRef.current = false;
            renderEditorOverlayRef.current();
          });
        };
        const closeEditorRef = useRef(() => {
        });
        const closeEditorAfterWrite = async (bound, generation, selection) => {
          if (generation !== pageGeneration) return;
          const plan2 = closedEditorPlan({
            workspace: bound,
            reachable: true,
            hostWorkspace: pageSession.hostWorkspace,
            loadedWorkspace: pageSession.state.loaded
          });
          if (plan2.read !== true) return;
          await reloadRef.current(plan2.workspace);
          if (generation !== pageGeneration || !sameLoaded(bound)) return;
          if (selection?.configId && pageSession.state.configs.some((config) => config.configId === selection.configId)) {
            pageSession.selectedWorkspacePath = bound.path;
            pageSession.selectedConfigId = selection.configId;
            pageSession.selectedRunId = null;
            correctSelection();
          }
          bump();
        };
        const submitEditorSave = async (action, nextId = null, overwrite = false) => {
          let current = pageSession.editorState;
          const bound = current?.boundWorkspace ?? null;
          if (current === null || bound === null || current.readOnly || pageSession.editorBusy) return;
          const generation = pageGeneration;
          const request = (path, init) => fetchJson(path, init, bound.id);
          pageSession.editorBusy = true;
          renderEditorOverlayRef.current();
          try {
            const result = overwrite ? await submitOverwrite({ state: current, request }) : await submitSave({ state: current, action, request });
            if (generation !== pageGeneration) return;
            if (result.ok !== true) {
              const failure = result.failure ?? result.result ?? null;
              if (failure?.kind === "conflict" && overwrite) {
                pageSession.editorState = applyOverwriteConflict(current, failure);
                return;
              }
              const failed = applySaveFailure(current, failure);
              if (failure?.kind === "conflict") {
                const reviewed = await reviewConflictForOverwrite({ state: failed, request, action, nextId });
                if (generation !== pageGeneration) return;
                if (!reviewed.ok) {
                  pageSession.editorState = applySaveFailure(failed, {
                    kind: "internal",
                    text: reviewed.reason ?? "保存失败，请重新加载后再试。"
                  });
                  return;
                }
                pageSession.editorState = reviewed.state;
                return;
              }
              pageSession.editorState = failed;
              return;
            }
            if (nextId !== null) {
              const opened = await openConfigEditor({
                entry: nextId === NEW_DRAFT_KEY ? "toolbar" : "manage",
                configId: nextId,
                request
              }).catch(() => null);
              if (generation !== pageGeneration) return;
              if (!opened?.ok || !isEditorBase(opened.state.base) || opened.state.selectedId !== nextId) {
                pageSession.editorState = applySaveFailure({ ...current, readOnly: true, dirty: false, draftDirty: false }, {
                  kind: "internal",
                  text: "当前配置已保存，但无法切换。请关闭并重新打开编辑器。"
                });
                return;
              }
              pageSession.editorState = { ...opened.state, boundWorkspace: bound, cleanupNotice: current.cleanupNotice };
              return;
            }
            pageSession.editorState = null;
            pageSession.editorScan = null;
            await closeEditorAfterWrite(bound, generation, result.selection);
          } catch {
            if (generation !== pageGeneration || !pageSession.editorState) return;
            pageSession.editorState = applySaveFailure(current, { kind: "internal", text: "保存失败，请检查连接后重试。" });
          } finally {
            if (generation === pageGeneration) {
              pageSession.editorBusy = false;
              renderEditorOverlayRef.current();
            }
          }
        };
        const deleteEditorConfig = async (id) => {
          const current = pageSession.editorState;
          const host = pageSession.editorHost;
          const bound = current?.boundWorkspace;
          const draft = current?.drafts.get(id);
          if (!bound || !draft || current.selectedId !== id || current.readOnly || pageSession.editorBusy) return "当前配置不能删除";
          const generation = pageGeneration;
          pageSession.editorBusy = true;
          renderEditorOverlayRef.current();
          try {
            let result = null;
            if (draft.configId != null) {
              const params = new URLSearchParams({ configId: draft.configId, editor: "true" });
              if (Number.isInteger(current.revision)) params.set("expectedRevision", String(current.revision));
              result = await fetchJson(`/configs?${params}`, { method: "DELETE", body: JSON.stringify({ base: current.base }) }, bound.id);
              if (generation !== pageGeneration) return null;
              if (result?.ok !== true) {
                const failure = saveFailureOf(result);
                if (failure.kind === "inconsistent") {
                  const latest2 = pageSession.editorState;
                  if (pageSession.editorHost === host && latest2?.boundWorkspace === bound && latest2.selectedId === id) {
                    pageSession.editorState = applySaveFailure({ ...latest2, readOnly: true }, failure);
                  }
                  return null;
                }
                if (["config/conflict", "config/externally-modified"].includes(result?.code)) return "配置已在其他地方修改，未删除。请重新打开编辑器后再试。";
                return `删除失败：${result?.detail || result?.reason || result?.code || "请重试"}`;
              }
            }
            const latest = pageSession.editorState;
            if (pageSession.editorHost !== host || latest?.boundWorkspace !== bound || latest.selectedId !== id) return null;
            const drafts = new Map(latest.drafts);
            const index = [...drafts.keys()].indexOf(id);
            drafts.delete(id);
            if (drafts.size === 0) drafts.set(NEW_DRAFT_KEY, newDraft());
            const selectedId = [...drafts.keys()][Math.min(index, drafts.size - 1)];
            const orders = latest.orders?.filter((item) => item.configId !== id);
            let cleanupNotice = latest.cleanupNotice;
            if (result?.cleanupFailures?.length) {
              const failures = result.cleanupFailures.map((item) => {
                if (item.runId) {
                  const live = pageSession.state.runs.find((run) => run.runId === item.runId && run.workspace === bound.path && run.configId === draft.configId);
                  const batch = !pageSession.onlyIssues && !pageSession.state.runsFailed && isConfirmedTerminal(live?.state);
                  const hint = batch ? "也可在看板「更多」中选择「清理已删除配置」。" : "";
                  return `${item.runId}（${cleanupFailureReason(item)}）。请用 runner_run 的 run.clear 指定该运行编号并确认清理。${hint}`;
                }
                const query = new URLSearchParams({ configId: item.configId ?? draft.configId, confirm: "true" });
                return `上次运行（归档不可读）。修复归档存储后，在原工作区调用 runner_run，action="run.clear"，query="${query}"，不传 id。`;
              });
              cleanupNotice = `配置已删除，以下运行记录未清理：${failures.join(" ")}`;
              pushNotice(cleanupNotice, { kind: "clearDeleted" });
            }
            pageSession.editorState = {
              ...latest,
              drafts,
              selectedId,
              orders,
              draftDirty: false,
              dirty: Boolean(orders?.length),
              cleanupNotice,
              mode: drafts.get(selectedId).configId == null ? "create" : "edit",
              configs: latest.configs.filter((item) => item.configId !== id),
              saveError: null,
              banner: null,
              revision: result?.revision ?? latest.revision,
              base: result?.base ?? latest.base
            };
            return null;
          } catch (error) {
            return `删除失败：${error?.message || "请重试"}`;
          } finally {
            if (generation === pageGeneration) {
              pageSession.editorBusy = false;
              renderEditorOverlayRef.current();
            }
          }
        };
        const duplicateConfig = async (configId) => {
          const current = pageSession.editorState;
          const bound = current?.boundWorkspace ?? null;
          if (!bound || current.readOnly || pageSession.editorBusy) return;
          const generation = pageGeneration;
          pageSession.editorBusy = true;
          renderEditorOverlayRef.current();
          try {
            const result = await submitDuplicate({
              state: current,
              configId,
              request: (path, init) => fetchJson(path, init, bound.id)
            });
            if (generation !== pageGeneration) return;
            if (result.ok !== true) {
              pageSession.editorState = applySaveFailure(result.readOnly ? { ...current, readOnly: true } : current, result.failure);
              return;
            }
            pageSession.editorState = afterDuplicate(current, result.result);
          } finally {
            if (generation === pageGeneration) {
              pageSession.editorBusy = false;
              renderEditorOverlayRef.current();
            }
          }
        };
        const openEditor = useCallback(async (entry, configId) => {
          const loaded = pageSession.state.loaded;
          if (loaded === null || pageSession.editorBusy || pageSession.editorState) return;
          const generation = pageGeneration;
          const opening = new AbortController();
          pageSession.editorOpening = opening;
          pageSession.editorScan = null;
          pageSession.editorBusy = true;
          bump();
          try {
            const opened = await openConfigEditor({
              entry: entry === "row" ? "manage" : entry,
              configId,
              request: (path) => fetchJson(path, { signal: opening.signal }, loaded.id).catch(() => ({ ok: false, code: "editor/open-failed" }))
            });
            if (generation !== pageGeneration || opening.signal.aborted || !sameLoaded(loaded)) return;
            if (opened.ok !== true) {
              if (channelUnavailable(opened)) return;
              pushNotice("无法读取运行配置，请重新加载工作区后重试。");
              pageSession.state = { ...pageSession.state, staleError: opened.reason ?? opened.code ?? "editor/open-failed" };
              return;
            }
            if (entry === "row" && opened.state.selectedId !== configId) {
              pushNotice("配置已不存在，请重新加载工作区。");
              return;
            }
            const doc = globalThis.document;
            if (doc !== void 0) ensureEditorStyle(doc);
            const host = pageSession.editorHost ?? mountOverlay(doc);
            pageSession.editorHost = host;
            pageSession.editorState = { ...opened.state, boundWorkspace: loaded };
          } finally {
            if (generation === pageGeneration && pageSession.editorOpening === opening) {
              pageSession.editorOpening = null;
              pageSession.editorBusy = false;
              renderEditorOverlayRef.current();
              bump();
            }
          }
        }, []);
        const closeEditor = useCallback(async () => {
          const opened = pageSession.editorState;
          pageSession.editorState = null;
          pageSession.editorScan = null;
          renderEditorOverlayRef.current();
          if (opened === null) return;
          const plan2 = closedEditorPlan({
            workspace: opened.boundWorkspace ?? null,
            reachable: true,
            hostWorkspace: pageSession.hostWorkspace,
            loadedWorkspace: pageSession.state.loaded
          });
          if (plan2.read !== true) return;
          await reloadRef.current(plan2.workspace);
          bump();
        }, []);
        closeEditorRef.current = closeEditor;
        const pushNotice = (text3, meta = {}) => {
          const item = { kind: meta.kind ?? "event", configId: meta.configId ?? null, text: text3, ...meta.rejectId ? { rejectId: meta.rejectId } : {} };
          const current = pageSession.notices ?? [];
          const kept = current.filter((old) => {
            if (item.kind === "reject") return !(old.kind === "reject" && old.configId === item.configId);
            return old.kind === "reject" || old.text !== item.text;
          });
          pageSession.notices = [...kept, item];
        };
        const reject = ({ configId, label }, result) => {
          const current = pageSession.state.loaded;
          pageSession.rejected = { ...rejectOf({ configId, label, result }), workspacePath: current?.path ?? null };
          pageSession.rejectToken = (pageSession.rejectToken ?? 0) + 1;
          const name = label ?? configId ?? null;
          pushNotice(
            name === null ? `运行被拒：${pageSession.rejected.text}` : `${name} 的运行被拒：${pageSession.rejected.text}`,
            { kind: "reject", configId: configId ?? null, rejectId: pageSession.rejectToken }
          );
        };
        const sameLoaded = (before) => before === null ? pageSession.state.loaded === null : pageSession.state.loaded?.id === before.id && pageSession.state.loaded?.path === before.path;
        const archiveOf = (record) => record.archiveRunId ?? record.previous?.runId ?? null;
        const deleteRun = (runId, workspaceId, expectedArchiveRunId) => fetchJson(`/runs/${encodeURIComponent(runId)}`, {
          method: "DELETE",
          body: JSON.stringify({ confirm: true, expectedArchiveRunId })
        }, workspaceId);
        const clearOnce = async ({ runId, workspace }) => {
          const record = findOnce(pageSession.state, runId);
          const pending = pageSession.clearingOnce;
          if (!sameLoaded(workspace) || !CONFIRMED_TERMINAL.has(record?.state) || pending.has(runId)) return bump();
          pending.add(runId);
          bump();
          const result = await deleteRun(runId, workspace.id).catch((error) => error.status ? { code: "http", status: error.status } : { code: "network" });
          pending.delete(runId);
          if (pending !== pageSession.clearingOnce || !sameLoaded(workspace)) return;
          if (result?.ok === true) {
            receiveOnce({ kind: "end", reason: "cleared", runId, runSeq: record.runSeq });
          } else if (findOnce(pageSession.state, runId)) {
            pageSession.notices = pageSession.notices.filter((item) => item.configId !== runId);
            pushNotice(`清理日志失败：${cleanupFailureReason(result)}，请重试。`, { configId: runId });
            bump();
          }
        };
        const fetchBoth = async (before) => Promise.all([
          panelRead("/runs", before?.id),
          before && panelRead("/scan", before.id)
        ]);
        const rowRead = useRef(0);
        const settleRows = async (before, { reread = false, rejectToken = pageSession.rejectToken } = {}) => {
          if (!onceRefresh.active) return;
          const generation = pageGeneration;
          const readToken = pageSession.readToken;
          const token = ++rowRead.current;
          const scanSequence = ++scanReads.current.issued;
          const onceRead = before && onceReads.begin(before.id);
          const priorRuns = pageSession.state.runs;
          const readFrames = beginRunRead();
          const sequence2 = ++runReads.current.issued;
          const [runsBody, scanBody] = await fetchBoth(before);
          finishRunRead(readFrames);
          if (!onceRefresh.active || generation !== pageGeneration || !sameLoaded(before) || readToken !== pageSession.readToken || token !== rowRead.current) {
            return onceReads.cancel(onceRead);
          }
          const hint = { workspaceId: before?.id, title: before?.title };
          const runs = checkedRuns(runsBody, hint, readFrames, sequence2);
          const scan = before && readScanResponse(scanBody, hint);
          const current = pageSession.state;
          const applyScan = scan && scanSequence >= scanReads.current.applied && sameLoaded(current.target) && (!scan.workspace || sameLoaded(scan.workspace));
          if (applyScan) scanReads.current.applied = scanSequence;
          const next = applyScan ? applyReadResult(current, { target: current.target, scan, runs }) : applyRunsResult(current, runs);
          if (runs?.ok === true) {
            const byId = new Map(current.runs.map((run) => [run.runId, run]));
            const snapshot = runs.runs.map((record) => {
              const live = byId.get(record.runId);
              return Number.isInteger(live?.runSeq) && live.runSeq > (record.runSeq ?? 0) ? live : record;
            });
            next.runs = readFrames.reduce(applyRunFrame, snapshot);
          }
          if (onceRead) mergeOnce(onceRead, next, runsBody, scanBody);
          else pageSession.state = next;
          settleDisplay(applyScan ? scan : null, priorRuns, current.runs);
          confirmBadge(readFrames, runs);
          if (reread === true) {
            pageSession.notices = pageSession.notices.filter((item) => item.kind === "reject" && item.rejectId !== rejectToken);
            if (pageSession.rejectToken === rejectToken) pageSession.rejected = null;
          }
          pageSession.endNotices = pruneEndNotices(pageSession.endNotices, {
            runs: pageSession.state.runs,
            loadedPath: pageSession.state.loaded?.path ?? null
          });
          correctSelection();
          bump();
        };
        const runAction = async (action, args = {}) => {
          const before = pageSession.state.loaded;
          const revision = pageSession.state.revision;
          const readToken = pageSession.readToken;
          const rejectToken = pageSession.rejectToken;
          const cancellingRestart = action === "restart" && args.cancelRestart === true;
          if (before === null && !cancellingRestart && !["stop", "abandon", "clear"].includes(action)) return { ok: false, code: "workspace/unavailable" };
          const generation = pageGeneration;
          if (action === "stop") {
            pendingStops.set(args.runId, args);
            bump();
          } else setBusy(true);
          try {
            let result = null;
            let startFrames;
            if (action === "start") {
              startFrames = beginRunRead({ snapshot: false });
              try {
                result = await fetchJson("/runs", { method: "POST", body: JSON.stringify({ configId: args.configId }) }, before.id);
              } finally {
                pendingRunReads.delete(startFrames);
              }
            } else if (action === "restart") {
              result = await fetchJson(`/runs/${encodeURIComponent(args.runId)}/restart`, { method: "POST", body: JSON.stringify({ cancelRestart: cancellingRestart }) }, before?.id);
            } else if (action === "stop") {
              result = await fetchJson(`/runs/${encodeURIComponent(args.runId)}/stop`, { method: "POST", body: JSON.stringify({ force: args.force === true }) }, before?.id);
            } else if (action === "abandon") {
              result = await fetchJson(`/runs/${encodeURIComponent(args.runId)}/abandon`, { method: "POST", body: JSON.stringify({ confirm: true }) }, before?.id);
            } else if (action === "clear") {
              result = await deleteRun(args.runId, args.workspaceId ?? before?.id, args.expectedArchiveRunId);
            } else if (action === "setMeta") {
              result = await fetchJson("/configs/meta", {
                method: "PATCH",
                body: JSON.stringify({ configId: args.configId, patch: args.patch, expectedRevision: pageSession.state.revision ?? void 0 })
              }, before.id);
            } else if (action === "setGroup") {
              result = await fetchJson("/configs/group", {
                method: "PATCH",
                body: JSON.stringify({ configId: args.configId, group: args.group ?? null, expectedRevision: args.expectedRevision ?? pageSession.state.revision ?? void 0 })
              }, before.id);
            } else if (action === "setOrder") {
              result = await fetchJson("/configs/order", {
                method: "POST",
                body: JSON.stringify(args)
              }, before.id);
            } else if (action === "createGroup") {
              result = await fetchJson("/groups", {
                method: "POST",
                body: JSON.stringify({ name: args.name, expectedRevision: pageSession.state.revision ?? void 0 })
              }, before.id);
            } else if (action === "removeGroup") {
              result = await fetchJson(`/groups?name=${encodeURIComponent(args.name)}${pageSession.state.revision === null ? "" : `&expectedRevision=${pageSession.state.revision}`}`, { method: "DELETE" }, before.id);
            }
            if (generation !== pageGeneration || !sameLoaded(before) || action === "stop" && pendingStops.get(args.runId) !== args) return result;
            const reassign = action === "setMeta" || action === "setOrder" || action === "removeGroup";
            if (reassign && result?.ok === true && readToken === pageSession.readToken && pageSession.state.revision === revision) {
              const current = pageSession.state;
              const patch = action === "setOrder" ? applyOrderBatch(current, args) : action === "removeGroup" ? { groups: current.groups.filter((group) => group.name !== args.name) } : { configs: current.configs.map((item) => item.configId === args.configId ? { ...item, ...args.patch } : item) };
              pageSession.state = { ...current, ...patch, revision: result.revision ?? revision };
              correctSelection();
              bump();
            }
            if (result?.ok !== true) {
              if (channelUnavailable(result)) return result;
              if (WRITE_ACTIONS.has(action) === false) {
                reject({ configId: args.configId, label: args.label }, result ?? { code: "internal" });
              }
              bump();
              return result;
            }
            if (startFrames && typeof result.runId === "string") {
              const configId = args.configId;
              const runs = pageSession.state.runs;
              const live = runs.find((run) => run.workspace === before.path && run.configId === configId);
              if (!live || live.runId === args.runId && live.runId !== result.runId) {
                const accepted = {
                  runId: result.runId,
                  configId,
                  workspace: before.path,
                  state: result.state,
                  runSeq: result.runSeq,
                  cleared: result.cleared,
                  logOriginUnknown: true
                };
                const records = startFrames.filter((frame) => frame.runId === result.runId).reduce(applyRunFrame, [accepted]);
                pageSession.state = { ...pageSession.state, runs: [...runs.filter((run) => run !== live), ...records] };
              }
              pageSession.selectedWorkspacePath = before.path;
              pageSession.selectedRunId = result.runId;
              pageSession.selectedConfigId = configId;
              pageSession.rejected = null;
              correctSelection();
              bump();
            }
            const rowAction = action === "start" || action === "restart" || action === "stop" || action === "abandon" || action === "clear";
            const reread = action === "createGroup" || action === "setGroup";
            if (rowAction) await settleRows(before, { reread: true, rejectToken });
            if (reread || !rowAction && reassign === false) {
              if (reread) await reloadRef.current(before);
              else await reloadRef.current(null, { clearFeedback: result?.ok === true, rejectToken });
            }
            return result;
          } catch (error) {
            if (generation === pageGeneration && sameLoaded(before) && !WRITE_ACTIONS.has(action) && (action !== "stop" || pendingStops.get(args.runId) === args)) {
              reject({ configId: args.configId, label: args.label }, { code: "network", reason: String(error?.message ?? error) });
              bump();
            }
            return { ok: false, code: "network" };
          } finally {
            if (action === "stop") {
              if (pendingStops.get(args.runId) === args) pendingStops.delete(args.runId);
              if (generation === pageGeneration) bump();
            } else if (generation === pageGeneration) setBusy(false);
          }
        };
        const WRITE_ACTIONS = /* @__PURE__ */ new Set(["setMeta", "setGroup", "setOrder", "createGroup", "removeGroup"]);
        const commitConfig = async (action, args) => {
          const generation = pageGeneration;
          const before = pageSession.state.loaded;
          const readToken = pageSession.readToken;
          const result = await runAction(action, args);
          if (result?.ok !== true && WRITE_ACTIONS.has(action) && generation === pageGeneration && before !== null && sameLoaded(before) && readToken === pageSession.readToken) {
            pushNotice(listText.undo(undoTextOf(result)));
            bump();
          }
          return result;
        };
        const readClearableOrphans = async (before, generation) => {
          const [runsBody, scanBody] = await fetchBoth(before);
          if (generation !== pageGeneration || !sameLoaded(before)) return { kind: "stale-workspace" };
          const runs = readRunsResponse(runsBody, { workspaceId: before.id, title: before.title });
          if (runs.ok !== true) {
            return { kind: "unreadable", result: { code: runs.corrupted === true ? "store/corrupted" : "state/read-failed" } };
          }
          const scan = readScanResponse(scanBody, { workspaceId: before.id, title: before.title });
          if (scan.ok !== true || scan.workspace === null || scan.workspace.id !== before.id || scan.workspace.path !== before.path) {
            return { kind: "unreadable", result: { code: scan.corrupted === true ? "config/corrupted" : "state/read-failed" } };
          }
          const orphans = listPlanOf({
            loaded: before,
            configs: scan.configs,
            runs: runs.runs,
            anomaly: ANOMALY.NONE,
            list: pageSession.list,
            selected: null
          }).orphans;
          return { kind: "ok", archives: clearableArchives(orphans) };
        };
        function clearableArchives(orphans) {
          const archives = /* @__PURE__ */ new Map();
          for (const { record } of orphans) {
            if (CONFIRMED_TERMINAL.has(record.state)) archives.set(record.runId, archiveOf(record));
          }
          return archives;
        }
        const clearDeletedConfigs = async (confirm) => {
          const generation = pageGeneration;
          const before = pageSession.state.loaded;
          if (before === null || !sameLoaded(confirm.workspace)) {
            pushNotice(listText.clearDeletedSwitched);
            bump();
            return;
          }
          const runIds = [...confirm.archives.keys()];
          if (runIds.length === 0) return;
          returnFocus.current = true;
          setBusy(true);
          try {
            let cleared = 0;
            let failed = 0;
            let failure = null;
            const replaceNotice = (text3) => {
              pageSession.notices = (pageSession.notices ?? []).filter((item) => item.kind !== "clearDeleted");
              if (text3 !== null) pushNotice(text3, { kind: "clearDeleted" });
            };
            const preflight = await readClearableOrphans(before, generation);
            if (preflight.kind === "stale-workspace") return;
            if (preflight.kind === "unreadable") {
              await settleRows(before);
              if (generation !== pageGeneration || !sameLoaded(before)) return;
              replaceNotice(clearDeletedFailureText({ cleared: 0, failed: runIds.length, result: preflight.result }));
              bump();
              return;
            }
            if (runIds.some((runId) => preflight.archives.get(runId) !== confirm.archives.get(runId))) {
              await settleRows(before);
              if (generation !== pageGeneration || !sameLoaded(before)) return;
              replaceNotice(listText.clearDeletedStateChanged);
              bump();
              return;
            }
            for (let index = 0; index < runIds.length; index += 1) {
              const runId = runIds[index];
              if (index > 0) {
                const check = await readClearableOrphans(before, generation);
                if (check.kind === "stale-workspace") return;
                if (check.kind === "unreadable" || check.archives.get(runId) !== confirm.archives.get(runId)) {
                  failed = runIds.length - cleared;
                  failure = failure ?? (check.kind === "unreadable" ? check.result : { reason: "not-clearable" });
                  break;
                }
              }
              try {
                const result = await deleteRun(runId, before.id, confirm.archives.get(runId));
                if (generation !== pageGeneration) return;
                if (result?.ok === true || result?.code === "run/not-found") {
                  cleared += 1;
                  continue;
                }
                failed += 1;
                failure = failure ?? result;
              } catch (error) {
                failed += 1;
                failure = failure ?? (Number.isInteger(error?.status) ? { code: "http", status: error.status, reason: `HTTP ${error.status}` } : { code: "network", reason: String(error?.message ?? error) });
              }
            }
            if (generation !== pageGeneration || !sameLoaded(before)) return;
            await settleRows(before);
            if (generation !== pageGeneration || !sameLoaded(before)) return;
            replaceNotice(failed > 0 ? clearDeletedFailureText({ cleared, failed, result: failure }) : null);
            bump();
          } finally {
            if (generation === pageGeneration) setBusy(false);
          }
        };
        const batchAbandonTasks = async (confirm) => {
          const generation = pageGeneration;
          const before = pageSession.state.loaded;
          if (before === null || !sameLoaded(confirm.workspace)) {
            pushNotice(listText.batchAbandonSwitched);
            bump();
            return;
          }
          const selectedIds = confirm.selected instanceof Set ? confirm.selected : /* @__PURE__ */ new Set();
          const choices = (confirm.choices ?? []).filter((choice) => selectedIds.has(choice.id));
          if (choices.length === 0) return;
          returnFocus.current = true;
          setBusy(true);
          try {
            let abandoned = 0;
            let failed = 0;
            let failure = null;
            const replaceNotice = (text3) => {
              pageSession.notices = (pageSession.notices ?? []).filter((item) => item.kind !== "batchAbandon");
              if (text3 !== null) pushNotice(text3, { kind: "batchAbandon" });
            };
            for (const choice of choices) {
              if (generation !== pageGeneration || !sameLoaded(before)) return;
              const current = pageSession.state.runs.find((run) => run.runId === choice.runId);
              if (current?.workspace !== choice.workspace || current?.configId !== choice.configId || current?.runSeq !== choice.runSeq || current?.state !== "stop-unconfirmed-live") {
                failed += 1;
                failure = failure ?? { code: "run/abandon-rejected", reason: "not-unconfirmed-live" };
                continue;
              }
              try {
                const result = await fetchJson(`/runs/${encodeURIComponent(choice.runId)}/abandon`, {
                  method: "POST",
                  body: JSON.stringify({ confirm: true })
                }, before.id);
                if (generation !== pageGeneration) return;
                if (result?.ok === true) {
                  abandoned += 1;
                  continue;
                }
                failed += 1;
                failure = failure ?? result;
              } catch (error) {
                failed += 1;
                failure = failure ?? (Number.isInteger(error?.status) ? { code: "http", status: error.status, reason: `HTTP ${error.status}` } : { code: "network", reason: String(error?.message ?? error) });
              }
            }
            if (generation !== pageGeneration || !sameLoaded(before)) return;
            await settleRows(before);
            if (generation !== pageGeneration || !sameLoaded(before)) return;
            replaceNotice(batchAbandonResultText({ abandoned, failed, result: failure }));
            bump();
          } finally {
            if (generation === pageGeneration) setBusy(false);
          }
        };
        const cancelRestartForPanel = async (record, label) => {
          return await commitConfig("restart", { runId: record.runId, configId: record.configId, label, cancelRestart: true });
        };
        function correctSelection() {
          const { workspacePath, runId, configId } = selectionOf(pageSession);
          const { runs, configs, loaded, storeCorrupted: storeCorrupted2, loadState } = pageSession.state;
          if (isOnceRunId(runId)) {
            if (!findOnce(pageSession.state, runId)) {
              pageSession.deepOpen = false;
              pageSession.deepFrozen = null;
              clearSelection();
            }
            return;
          }
          if (storeCorrupted2 || runId === null && configId === null) return;
          if (workspacePath === loaded?.path && loadState === "ok") {
            rememberDisplay(workspacePath, configs.find((item) => item.configId === configId));
          }
          const display = selectedDisplay();
          const next = nextSelection({
            workspacePath,
            runId,
            configId,
            runs: runs.filter((run) => run.workspace === workspacePath),
            configIds: new Set(display ? [configId] : [])
          });
          if (next === null) return clearSelection();
          pageSession.selectedRunId = next.runId;
          pageSession.selectedConfigId = next.configId;
          pageSession.openLogRunId = next.runId === null ? `${IDLE_PREFIX}${next.configId}` : next.runId;
        }
        function clearSelection() {
          pageSession.selectedWorkspacePath = null;
          pageSession.selectedRunId = null;
          pageSession.selectedConfigId = null;
          pageSession.selectedDisplay = null;
          pageSession.openLogRunId = null;
        }
        function rememberDisplay(workspace, config) {
          pageSession.selectedDisplay = config ? { workspace, configId: config.configId, label: config.label ?? config.name ?? config.configId } : null;
        }
        function selectedDisplay() {
          const entry = pageSession.selectedDisplay;
          return entry?.workspace === pageSession.selectedWorkspacePath && entry?.configId === pageSession.selectedConfigId ? entry : null;
        }
        const selectRow = (row) => {
          const loaded = pageSession.state.loaded;
          if (loaded === null && row.kind !== "other") return;
          if (row.kind === "other" && row.record !== null) {
            selectRecord(row.record);
            return;
          }
          const configId = row.config?.configId ?? row.record?.configId ?? null;
          if (displayReads.has(row.record?.runId)) readMissingDisplay([row.record], /* @__PURE__ */ new Set([row.record.runId]));
          const same2 = pageSession.selectedWorkspacePath === loaded.path && (row.record !== null ? pageSession.selectedRunId !== null && pageSession.selectedRunId === row.record.runId : pageSession.selectedRunId === null && pageSession.selectedConfigId === configId);
          if (same2) return;
          pageSession.selectedWorkspacePath = loaded.path;
          pageSession.selectedConfigId = configId;
          rememberDisplay(loaded.path, row.config);
          if (row.record !== null) {
            pageSession.selectedRunId = row.record.runId;
            pageSession.openLogRunId = row.record.runId;
          } else {
            pageSession.selectedRunId = null;
            pageSession.openLogRunId = `${IDLE_PREFIX}${configId}`;
          }
          pageSession.rejected = null;
          bump();
        };
        const lastSelection = useRef(openLogGeneration);
        const selectedChanged = lastSelection.current !== openLogGeneration;
        lastSelection.current = openLogGeneration;
        if (pageSession.logOpenKey !== null && (selectedChanged || !state.runs.some((run) => run.runId === pageSession.logOpenKey && run.runSeq === pageSession.logOpenSeq) && !findOnce(state, pageSession.logOpenKey) && pageSession.logOpenKey !== previous?.runId)) {
          keepLogOpen(pageSession, null);
        }
        let logOpenDue = null;
        if (typeof pageSession.logOpen?.armedAt === "number" && pageSession.logOpen?.pending !== true) {
          const armedAt = pageSession.logOpen.armedAt;
          if (openLogNow() - armedAt >= OPEN_LOG_ARM_MS) {
            pageSession.logOpen = openLogReset(pageSession.logOpen);
          } else {
            logOpenDue = armedAt + OPEN_LOG_ARM_MS;
          }
        }
        const logOpenRecordId = logOpenDue === null ? null : pageSession.logOpenKey;
        useEffect(() => {
          if (logOpenRecordId === null || logOpenDue === null) return void 0;
          const wait = Math.max(0, logOpenDue - openLogNow());
          const timer = setTimeout(() => {
            if (pageSession.logOpenKey !== logOpenRecordId) return;
            const state2 = pageSession.logOpen;
            if (typeof state2?.armedAt !== "number" || state2.armedAt !== logOpenDue - OPEN_LOG_ARM_MS) return;
            pageSession.logOpen = openLogReset(state2);
            bump();
          }, wait);
          return () => clearTimeout(timer);
        }, [logOpenRecordId, logOpenDue]);
        const resolveMenuLog = async (menu2) => {
          const { runId, runSeq } = menu2.target.record;
          const generation = pageGeneration;
          const reply = readRunsResponse(await fetchJson("/runs").catch(() => null));
          if (generation !== pageGeneration || pageSession.menu !== menu2) return;
          const latest = pageSession.state.runs.find((run) => run.runId === runId && run.runSeq === runSeq);
          const origin = reply.runs?.find((run) => run.runId === runId && run.runSeq === runSeq);
          if (!latest || !origin?.logPath) {
            menu2.target = { ...menu2.target, record: { ...menu2.target.record, logOriginFailed: true } };
          } else {
            const record = { ...latest, logOriginUnknown: false, remoteLog: origin.remoteLog === true, logPath: origin.logPath };
            pageSession.state = { ...pageSession.state, runs: pageSession.state.runs.map((item) => item === latest ? record : item) };
            menu2.target = { ...menu2.target, record };
          }
          bump();
        };
        function currentTarget(target, workspace) {
          if (target.kind === "log") return target.generation === openLogGeneration;
          if (!sameLoaded(workspace)) return false;
          if (target.kind === "group") return true;
          const { record, config } = target;
          const live = pageSession.state.runs;
          if (target.kind === "config" && !pageSession.state.configs.some((item) => item.configId === config.configId) && pageSession.displayRows?.get(record?.runId)?.configId !== config.configId) return false;
          if (!record) return !live.some((run2) => run2.workspace === workspace?.path && run2.configId === config?.configId);
          if (isOnceRunId(record.runId)) return !!findOnce(pageSession.state, record.runId);
          if (record.archived) return archived && previous.runId === record.runId && previous.runSeq === record.runSeq;
          const run = live.find((item) => item.runId === record.runId);
          return !!run && run.runSeq === record.runSeq && run.state === record.state && run.restartTransaction === record.restartTransaction;
        }
        const menu = pageSession.menu;
        const currentMenu = (menu2) => currentTarget(menu2.target, menu2.workspace) && (menu2.anomaly === void 0 || menu2.anomaly === anomalyOf(pageSession.state));
        if (menu && !currentMenu(menu)) {
          pageSession.menu = null;
          keepLogOpen(pageSession, null);
        } else if (isOnceRunId(menu?.target.record?.runId)) {
          const menuRun = findOnce(state, menu.target.record.runId);
          menu.target.record = menuRun;
          menu.items = rowMenuOf({ ephemeral: true, state: menuRun.state, clearing: pageSession.clearingOnce.has(menuRun.runId) }).map(guardAction);
        }
        function currentConfirm(confirm) {
          const current = pageSession.state;
          if (confirm.kind === "rebuildTasks") return current.target === confirm.boundWorkspace && current.loadFailure === "tasks-file-missing";
          if (!sameLoaded(confirm.workspace)) return false;
          if (current.runsFailed && ["clear", "clearOnce", "clearDeleted", "batchAbandon", "abandon"].includes(confirm.kind)) return false;
          if (confirm.kind === "batchAbandon") return current.storeCorrupted !== true;
          if (confirm.kind === "abandon") return currentTarget(confirm.row, confirm.workspace);
          if (confirm.kind === "clearOnce") return !!findOnce(current, confirm.runId);
          if (confirm.kind === "clear" && confirm.archived) return archived && previous.runId === confirm.runId && logWorkspaceId === confirm.workspaceId;
          if (confirm.kind === "clear") return current.runs.some((run) => run.runId === confirm.runId && CONFIRMED_TERMINAL.has(run.state) && archiveOf(run) === confirm.expectedArchiveRunId);
          return true;
        }
        if (pageSession.confirm && !currentConfirm(pageSession.confirm)) pageSession.confirm = null;
        if (pageSession.deepOpen && pageSession.deepGeneration !== openLogGeneration) {
          pageSession.deepOpen = false;
          pageSession.deepFrozen = null;
        }
        const onLogFile = (row) => {
          const record = row.record ?? null;
          const runId = record?.runId ?? null;
          if (record?.logOriginUnknown || runId === null || typeof record?.logPath !== "string" || record.logPath === "") return;
          if (record.remoteLog) return copyText(record.logPath, "已复制远程日志路径");
          keepLogOpen(pageSession, runId);
          pageSession.logOpenSeq = record.runSeq;
          const now = openLogNow();
          const state2 = pageSession.logOpen;
          if (state2?.armedAt !== null && state2?.armedAt !== void 0 && openLogExpired(state2, now)) {
            pageSession.logOpen = openLogReset(state2);
          }
          const step = openLogClick(pageSession.logOpen, now);
          pageSession.logOpen = step.action === "arm" ? openLogClearFailure(step.state) : step.state;
          if (step.action !== "open") {
            bump();
            return;
          }
          const workspaceId = workspaceOf(record);
          const settle = (outcome) => {
            if (pageSession.logOpenKey === runId) pageSession.logOpen = openLogSettle(pageSession.logOpen, outcome);
            if (outcome.ok === false) pushNotice(outcome.reason);
            bump();
          };
          if (!workspaceId) return settle({ ok: false, reason: "所属工作区未注册，无法打开日志，请复制完整路径" });
          const path = `${API_PREFIX}/runs/${encodeURIComponent(runId)}/raw?${new URLSearchParams({ workspaceId })}`;
          const opener = typeof window.open === "function" ? window.open : null;
          if (opener === null) {
            settle({ ok: false, reason: "宿主没有打开文件的能力,只能复制完整路径" });
            return;
          }
          try {
            const opened = opener.call(window, path, "_blank");
            if (opened == null) return settle({ ok: false, reason: "新窗口被拦截，请允许弹窗或复制完整路径" });
          } catch {
            settle({ ok: false, reason: "宿主没有打开文件的能力,只能复制完整路径" });
            return;
          }
          settle({ ok: true });
        };
        const selectRecord = (record) => {
          if (pageSession.selectedRunId === record.runId && pageSession.selectedWorkspacePath === record.workspace) return;
          pageSession.selectedWorkspacePath = record.workspace;
          pageSession.selectedConfigId = typeof record.configId === "string" ? record.configId : null;
          pageSession.selectedRunId = record.runId;
          pageSession.openLogRunId = record.runId;
          pageSession.rejected = null;
          if (record.workspace !== pageSession.state.loaded?.path && record.configId) {
            rememberDisplay(record.workspace, { configId: record.configId, label: record.configLabel });
            const pending = selectedDisplay();
            const generation = pageGeneration;
            void fetchJson(`/runs/${encodeURIComponent(record.runId)}/display`, {}, pageSession.state.loaded?.id).then((result) => {
              if (generation !== pageGeneration || selectedDisplay() !== pending || pageSession.state.loaded?.path === record.workspace) return;
              if (pageSession.selectedRunId !== null && pageSession.selectedRunId !== record.runId) return;
              if (!result?.ok || result.config !== null && result.config?.configId !== record.configId) return;
              rememberDisplay(record.workspace, result.config);
              correctSelection();
              bump();
            }).catch(() => {
            });
          } else {
            rememberDisplay(record.workspace, pageSession.state.configs.find((item) => item.configId === record.configId));
          }
          bump();
        };
        const viewEndNotice = (runId) => {
          const record = pageSession.state.runs.find((run) => run.runId === runId) ?? null;
          pageSession.endNotices = dropEndNotice(pageSession.endNotices, runId);
          if (record !== null) selectRecord(record);
          bump();
        };
        const copyText = async (text3, done) => {
          const generation = pageGeneration;
          const copied = await writeClipboard(text3);
          if (generation !== pageGeneration) return;
          commonTools.toast.show(copied ? done : "复制失败，请允许访问剪贴板后重试", { kind: copied ? "ok" : "error" });
        };
        const copyPid = async (record) => {
          if (record === null || record === void 0) return;
          const generation = pageGeneration;
          let result = null;
          try {
            result = await fetchJson(`/runs/${encodeURIComponent(record.runId)}/pid`, {}, workspaceOf(record));
          } catch {
            result = null;
          }
          if (generation !== pageGeneration) return;
          if (!Number.isInteger(result?.pid)) {
            commonTools.toast.show("没有可复制的 PID（仅本机运行中的任务提供）", { kind: "warn" });
            return;
          }
          return copyText(String(result.pid), "已复制 PID");
        };
        const rows = loadedRows(state);
        const knownConfigs = new Set(rows.configs.map((config) => config.configId));
        const extra = rows.runs.map((run) => pageSession.displayRows?.get(run.runId)).filter((config) => config && !knownConfigs.has(config.configId));
        const displayConfigs = rows.configs.concat(extra);
        if (hostSwitched && pageSession.list.showHidden === true) {
          pageSession.list = { ...pageSession.list, showHidden: false };
        }
        const listSearchWorkspace = state.loaded === null ? null : `${state.loaded.id ?? ""}
${state.loaded.path ?? ""}`;
        if (pageSession.listSearchWorkspace !== listSearchWorkspace) {
          pageSession.listSearchWorkspace = listSearchWorkspace;
          pageSession.listQuery = "";
          pageSession.onlyIssues = false;
          pageSession.list = {
            ...pageSession.list,
            showHidden: false,
            ephemeralCollapsed: /* @__PURE__ */ new Set()
          };
        }
        const listQuery = typeof pageSession.listQuery === "string" ? pageSession.listQuery : "";
        const setListQuery = (value) => {
          const next = typeof value === "string" ? value : "";
          if (pageSession.listQuery === next) return;
          pageSession.listQuery = next;
          bump();
        };
        const clearListSearch = () => setListQuery("");
        const anomaly = anomalyOf({
          storeCorrupted: state.storeCorrupted,
          loadFailure: state.loadFailure,
          targetUnreachable: state.targetUnreachable,
          notWritable: state.notWritable
        });
        const readFailure = readFailureOf({ anomaly, loadFailure: state.loadFailure, detail: state.loadDetail, paths: state.loadPaths });
        const plan = listPlanOf({
          loaded: state.loaded,
          configs: displayConfigs,
          runs: state.runs,
          anomaly,
          list: pageSession.list,
          selected: selectionOf(pageSession)
        });
        const orphanName = (record) => displayReads.has(record.runId) ? `${record.configLabel ?? record.configId}（配置状态未知）` : orphanLabelOf(record);
        const issueRows = issueRowsOf(plan, state.runs, state.loaded?.path, orphanName);
        const onlyIssues = pageSession.onlyIssues === true && !state.storeCorrupted;
        const showListSearch = !onlyIssues && state.loaded !== null && state.storeCorrupted === false && (displayConfigs.length > 0 || plan.orphans.length > 0);
        const listSearch = createListSearch(showListSearch ? listQuery : "");
        const noticeAreas = noticeAreasOf({
          state,
          switchNotice: null,
          missingCount: plan.missingCount + (state.droppedCount ?? 0),
          feedback: pageSession.notices ?? [],
          readFailure
        });
        const noticeExpanded = pageSession.noticeExpanded ?? /* @__PURE__ */ new Map();
        const packedNotices = packNotices(noticeAreas.map((area) => ({ key: area.key, texts: area.items })), { expanded: noticeExpanded });
        const toggleNoticeArea = (key) => {
          const next = new Map(pageSession.noticeExpanded ?? /* @__PURE__ */ new Map());
          if (next.get(key) === true) next.delete(key);
          else next.set(key, true);
          pageSession.noticeExpanded = next;
          bump();
        };
        const readFailureDetailOpen = pageSession.readFailureDetailOpen === true;
        const onReadFailureAction = (id) => {
          if (id === "retry") {
            void reload();
            return;
          }
          if (id === "rebuild-tasks") {
            const boundWorkspace = state.target;
            if (!boundWorkspace || state.loadFailure !== "tasks-file-missing" || busy || pageSession.tasksRebuild) return;
            pageSession.confirm = {
              kind: "rebuildTasks",
              boundWorkspace,
              text: REBUILD_CONFIRM_TEXT,
              notes: [`工作区：${boundWorkspace.path}`],
              okText: "重建任务文件"
            };
            bump();
            return;
          }
          if (id === "list-detail") {
            pageSession.readFailureDetailOpen = pageSession.readFailureDetailOpen !== true;
            bump();
            return;
          }
          const paths = pageSession.state.loadPaths;
          if (id === "copy-files") void copyText([paths.tasks, paths.supplement].filter(Boolean).join("\n"), "已复制文件路径");
          if (id === "copy-dir") void copyText(paths.workspace, "已复制工作区路径");
        };
        const endPacked = packEndNotices(pageSession.endNotices, { expanded: pageSession.endExpanded === true });
        const endToggle = pageSession.endNotices.length > 0 && (endPacked.expanded === true || endPacked.hiddenCount > 0);
        const logWorkspace = openLogRun?.workspace ?? pageSession.selectedWorkspacePath;
        const foreignLog = logWorkspace !== null && logWorkspace !== state.loaded?.path;
        const idleLogConfig = isIdleRunId(pageSession.openLogRunId) ? foreignLog ? selectedDisplay() : displayConfigs.find((config) => config.configId === pageSession.selectedConfigId) ?? selectedDisplay() : null;
        const openLogConfig = openLogRun === null || foreignLog ? null : displayConfigs.find((config) => config.configId === openLogRun.configId) ?? null;
        const openLogLabel = openLogRun === null ? idleLogConfig?.label ?? null : openLogConfig?.label ?? (openLogRun.configLabel ?? openLogRun.configId ?? null);
        const columns = width >= LIST_MIN_WIDTH + LOG_MIN_WIDTH + SPLITTER_HEIGHT + 2;
        const splitKey = columns ? "columnSplit" : "split";
        const usableWidth = width - SPLITTER_HEIGHT - 2;
        const adjustSplit = (start, delta, height2) => columns ? Math.max(LIST_MIN_WIDTH, Math.min(usableWidth - LOG_MIN_WIDTH, usableWidth * start / 100 + delta)) * 100 / usableWidth : splitDragOf(start, delta, height2);
        const bodyHeight = Math.max(BODY_MIN_HEIGHT, height - PANEL_BAR_HEIGHT - 2 * PANEL_BORDER);
        const split = adjustSplit(pageSession[splitKey], 0, bodyHeight);
        const selectionHit = (record) => record !== null && pageSession.selectedRunId !== null && pageSession.selectedRunId === record.runId;
        const selectedRowOf = (row) => {
          if (row.kind === "other") return pageSession.selectedRunId !== null && pageSession.selectedRunId === row.record?.runId;
          if (pageSession.selectedWorkspacePath !== state.loaded?.path) return false;
          if (row.record !== null && row.record !== void 0) return pageSession.selectedRunId !== null && pageSession.selectedRunId === row.record.runId;
          return pageSession.selectedRunId === null && pageSession.selectedConfigId !== null && pageSession.selectedConfigId === row.config?.configId;
        };
        function guardAction(item) {
          return state.runsFailed && isRecordLevel(item.id) ? { ...item, enabled: false, title: "运行状态未知，请先重试读取" } : item;
        }
        const rowModelOf = (row) => {
          const state3 = row.record?.state ?? "idle";
          const ephemeral = row.config?.ephemeral === true;
          const gray = grayReasonsOf({ anomaly, belongsOther: row.kind === "other" });
          const buttons = ephemeral || row.record?.archived || archived && row.record === activeRun ? [] : buttonTableOf({
            state: state3,
            gray,
            cancelRestart: row.record?.state === "stopping" && row.record?.restartTransaction === "stopping"
          }).map((button) => guardAction({ ...button, enabled: button.enabled && !busy && !stopPending(row.record) }));
          const hasRecord = row.record !== null && row.record !== void 0;
          const logPath = String(row.record?.logPath ?? "");
          const isSelectedRun = pageSession.logOpenKey !== null && pageSession.logOpenKey === row.record?.runId;
          const logOpen = (() => {
            if (row.record?.logOriginUnknown) {
              const label = row.record.logOriginFailed ? "路径不可用，请重新打开菜单" : "正在读取日志路径…";
              return { pending: true, label, title: label, aria: label };
            }
            if (row.record?.remoteLog) return { copyOnly: true, title: `复制远程日志路径：${logPath}`, aria: "复制远程日志路径" };
            const shape = logOpenButtonShape({ path: logPath, armed: isSelectedRun && openLogArmedOf(pageSession.logOpen, openLogNow()) });
            const failure = isSelectedRun ? pageSession.logOpen?.failure ?? null : null;
            return {
              ...shape,
              armed: isSelectedRun && openLogArmedOf(pageSession.logOpen, openLogNow()),
              pending: isSelectedRun && pageSession.logOpen?.pending === true,
              failureTitle: failure === null ? null : failure.reason,
              failureText: failure === null ? null : `打不开原始日志文件：${failure.reason}`,
              pathCopyTitle: failure === null ? null : "复制完整路径"
            };
          })();
          return {
            ...row,
            selected: row.selected === true || selectedRowOf(row),
            record: row.record ?? null,
            labelTitle: row.config ? row.config.configId : row.record?.configId ?? "",
            hidden: row.hidden === true,
            badgeText: badgeTextOfRun(state3),
            unknown: state.runsFailed && !hasRecord,
            badgeClass: badgeClassOfRun(state3),
            // 辅助标记并进徽章文字之后,行上不再单列一格
            badge: true,
            aux: ephemeral ? listText.ephemeral : state.runsFailed && hasRecord ? "快照已过期" : readinessLabel(row.record),
            failureTitle: failureTitleOf(state3),
            queued: row.record?.queued === true,
            logWriteFailed: row.record?.logWriteFailed === true,
            hasRecord: hasRecord && isIdleRunId(row.record.runId) === false,
            logOpen,
            refuseText: pageSession.rejected !== null && pageSession.rejected.workspacePath === state.loaded?.path && pageSession.rejected.configId === (row.config?.configId ?? row.record?.configId) && row.selected === true ? pageSession.rejected.text : null,
            buttons
          };
        };
        const logSearch = useMemo(() => createSearchState(), [logId]);
        const logTail = pageSession.openLogRunId === null ? [] : detailLinesOf({
          record: openLogRun,
          config: archived ? null : idleLogConfig ?? openLogConfig,
          label: openLogLabel,
          notes: archived || foreignLog ? [] : state.notes,
          rejected: archived || foreignLog ? null : pageSession.rejected,
          configDeleted: openLogRun !== null && !foreignLog && openLogConfig === null && !displayReads.has(activeRun?.runId),
          preparing: state.runs.find((run) => run.preparing)?.preparing ?? null,
          settingsPath: foreignLog ? null : state.settingsPath
        }).lines.filter((line) => !["name", "badge", "vscode-diff", "log-path"].includes(line.key));
        const openArchiveMenu = (event) => {
          if (!archived || !logWorkspaceId || busy) return;
          event.preventDefault();
          const anchor = menuAnchor(event);
          if (moreRef.current) moreRef.current.open = false;
          pageSession.menu = {
            ...anchor,
            items: [
              { id: "copyRunId", text: listText.menu.copyRunId, enabled: true },
              guardAction({ id: "clear", text: "清理上次运行", enabled: true })
            ],
            workspace: state.loaded,
            target: { kind: "archive", record: previous, label: openLogLabel }
          };
          bump();
        };
        const switchHistory = (value) => {
          pageSession.archiveId = value ? previous.runId : null;
          pageSession.menu = null;
          keepLogOpen(pageSession, null);
          bump();
        };
        const rowNodeOf = (row) => h(Row, {
          key: row.key ?? `row-${row.record?.runId ?? row.config?.configId}`,
          row: rowModelOf(row),
          onRowPointerDown: onlyIssues || listSearch.active || row.config?.ephemeral === true ? null : onRowPointerDown,
          suppressClick,
          onSelect: () => selectRow(row),
          onAction: onRowAction,
          onMenu: (event) => {
            if (archived && row.record === activeRun) return openArchiveMenu(event);
            if (busy || stopPending(row.record) || !currentTarget(row, state.loaded)) return;
            const reset = openLogResetCountdown(pageSession);
            if (reset !== pageSession.logOpen) pageSession.logOpen = reset;
            pageSession.menu = {
              ...menuAnchor(event),
              items: rowMenuOf({
                kind: row.kind === "config" && row.record ? "record" : row.kind,
                state: row.record?.state ?? "idle",
                hidden: row.config?.hidden === true,
                anomaly,
                belongsOther: row.kind === "other",
                temp: row.temp === true,
                cancelRestart: row.record?.state === "stopping" && row.record?.restartTransaction === "stopping",
                ephemeral: row.config?.ephemeral === true
              }).map(guardAction),
              groups: sequence.filter((unit) => unit.kind === "group" && unit.meta?.ephemeral !== true).map((unit) => unit.meta),
              anomaly,
              workspace: state.loaded,
              target: row
            };
            if (row.record?.logOriginUnknown) void resolveMenuLog(pageSession.menu);
            bump();
          }
        });
        const onRowAction = (row, button) => {
          if (pageSession.state.runsFailed || button?.enabled !== true || busy || stopPending(row.record) || !currentTarget(row, state.loaded)) return;
          const record = row.record ?? null;
          const configId = row.config?.configId ?? record?.configId ?? null;
          const label = row.label;
          if (button.id === "run") {
            void commitConfig("start", { configId, runId: record?.runId, label });
            return;
          }
          if (button.id === "restart") {
            if (record !== null) selectRecord(record);
            void commitConfig("restart", { runId: record?.runId, configId, label });
            return;
          }
          if (button.id === "stop" || button.id === "retryCleanup") {
            if (record !== null) selectRecord(record);
            const restartStopping = record?.state === "stopping" && record?.restartTransaction === "stopping";
            if (restartStopping) return void cancelRestartForPanel(record, label);
            void commitConfig("stop", {
              runId: record?.runId,
              force: forceStopOf(record),
              configId,
              label
            });
          }
        };
        const onMenuPick = (item) => {
          const menu2 = pageSession.menu;
          pageSession.menu = null;
          if (menu2 === null || item.enabled !== true || !currentMenu(menu2) || pageSession.state.runsFailed && isRecordLevel(item.id)) {
            bump();
            return;
          }
          const target = menu2.target;
          if (target?.kind === "log") {
            if (target.generation === logActionsRef.current?.generation) invokeLogAction(item.id);
            bump();
            return;
          }
          if (target === null || target.kind === "group") {
            if (target?.kind === "group" && item.id === "removeEmptyGroup") {
              const name = target.groupName;
              const members = (pageSession.state.configs ?? []).filter((config) => (config.group ?? null) === name).length;
              if (members > 0) {
                pushNotice(listText.removeGroupUnavailable);
                bump();
                return;
              }
              pageSession.confirm = {
                kind: "removeGroup",
                workspace: menu2.workspace,
                name,
                text: listText.removeGroupConfirm(name),
                notes: [],
                okText: listText.menu.removeEmptyGroup
              };
              bump();
              return;
            }
            bump();
            return;
          }
          const row = target;
          const record = row.record ?? null;
          const configId = row.config?.configId ?? record?.configId ?? null;
          const label = row.label;
          if (["run", "restart", "stop", "retryCleanup"].includes(item.id)) return onRowAction(row, item);
          if (isRecordLevel(item.id) && record !== null && !record.archived) selectRecord(record);
          if (item.id === "abandon") {
            pageSession.confirm = {
              kind: "abandon",
              workspace: menu2.workspace,
              row,
              text: `放弃确认「${label ?? configId}」的停止状态？`,
              notes: [
                `工作区：${record.workspace}，运行编号：${record.runId}`,
                "看板会将这次运行记为异常退出，不会终止原进程。请先核实进程状态，避免重复启动。"
              ],
              okText: "确认放弃"
            };
            return bump();
          }
          if (item.id === "clear") {
            pageSession.confirm = record?.archived ? {
              kind: "clear",
              archived: true,
              workspace: menu2.workspace,
              workspaceId: logWorkspaceId,
              runId: record.runId,
              text: `清理「${label ?? configId}」的上次运行？`,
              notes: [`工作区：${record.workspace}，运行编号：${record.runId}`, "删除上次运行记录及其日志文件，不影响当前运行。"],
              okText: "清理上次运行"
            } : row.config?.ephemeral ? {
              kind: "clearOnce",
              runId: record.runId,
              workspace: pageSession.state.loaded,
              text: listText.clearOnceConfirm(label ?? configId),
              notes: [listText.clearOnceWarning],
              okText: listText.menu.clearOnce
            } : {
              kind: "clear",
              workspace: menu2.workspace,
              runId: record?.runId,
              expectedArchiveRunId: archiveOf(record),
              text: listText.clearConfirm(label ?? configId),
              notes: [
                listText.clearConfirmLogFile,
                archiveOf(record) ? "上次运行记录及其日志文件也将一并清理。" : null,
                record?.cleared === true ? null : listText.clearConfirmPrevious
              ].filter((note) => note !== null),
              okText: listText.menu.clear
            };
            bump();
            return;
          }
          if (item.id === "editConfig") {
            if (!menu2.workspace || !sameLoaded(menu2.workspace)) {
              pushNotice("工作区已切换，请重新选择要编辑的配置。");
              bump();
              return;
            }
            return void openEditor("row", configId);
          }
          if (item.id === "hide") return void commitConfig("setMeta", { configId, label, patch: { hidden: true } });
          if (item.id === "moveOutGroup") return void commitConfig("setGroup", { configId, label, group: null });
          if (item.id === "moveToGroup") return void commitConfig("setGroup", { configId, label, group: item.name });
          if (item.id === "moveToNewGroup") {
            pageSession.confirm = {
              kind: "moveToNewGroup",
              configId,
              workspace: pageSession.state.loaded,
              text: listText.newGroupPrompt(label ?? configId),
              input: { placeholder: listText.newGroupName, value: "" },
              okText: "新建并移入"
            };
            bump();
            return;
          }
          if (item.id === "copyConfigId") return copyText(String(configId ?? ""), "已复制 configId");
          if (item.id === "copyRunId") return copyText(String(record?.runId ?? ""), "已复制 runId");
          if (item.id === "copyPid") return copyPid(record);
          bump();
        };
        const onConfirmInput = (value) => {
          if (pageSession.confirm === null) return;
          pageSession.confirm = { ...pageSession.confirm, value };
          bump();
        };
        const onConfirmChoice = (id, checked) => {
          const confirm = pageSession.confirm;
          if (confirm?.kind !== "batchAbandon") return;
          const selected = new Set(confirm.selected ?? []);
          if (checked) selected.add(id);
          else selected.delete(id);
          pageSession.confirm = { ...confirm, selected };
          bump();
        };
        const onConfirmChoiceAll = (checked) => {
          const confirm = pageSession.confirm;
          if (confirm?.kind !== "batchAbandon") return;
          const selected = checked ? new Set((confirm.choices ?? []).map((choice) => choice.id)) : /* @__PURE__ */ new Set();
          pageSession.confirm = { ...confirm, selected };
          bump();
        };
        const onConfirmOk = () => {
          const confirm = pageSession.confirm;
          if (confirm === null) return;
          if (confirm.kind === "rebuildTasks" && (busy || pageSession.tasksRebuild !== null)) return;
          if (confirm.kind === "batchAbandon" && (confirm.selected?.size ?? 0) === 0) return;
          pageSession.confirm = null;
          if (!currentConfirm(confirm)) return bump();
          if (confirm.kind === "batchAbandon") return void batchAbandonTasks(confirm);
          if (confirm.kind === "abandon") {
            const { record, label } = confirm.row;
            return void commitConfig("abandon", { runId: record.runId, configId: record.configId, label });
          }
          if (confirm.kind === "clear") {
            returnFocus.current = true;
            return void commitConfig("clear", confirm);
          }
          if (confirm.kind === "clearOnce") return void clearOnce(confirm);
          if (confirm.kind === "clearDeleted") return void clearDeletedConfigs(confirm);
          if (confirm.kind === "moveToNewGroup") {
            const name = String(confirm.value ?? "").trim();
            if (name === "") {
              pageSession.confirm = { ...confirm, notes: [listText.newGroupName + "不能为空"] };
              bump();
              return;
            }
            if (!confirm.workspace || !sameLoaded(confirm.workspace)) {
              pushNotice("工作区已切换，请重新选择要移动的配置");
              bump();
              return;
            }
            const generation = pageGeneration;
            return void (async () => {
              const created = await commitConfig("createGroup", { name });
              if (!created?.ok || generation !== pageGeneration || !sameLoaded(confirm.workspace)) return;
              if (!Number.isSafeInteger(created.revision)) {
                pushNotice("分组已创建，但未取得版本，配置未移动。请重新加载工作区。");
                bump();
                return;
              }
              const moved = await commitConfig("setGroup", { configId: confirm.configId, group: name, expectedRevision: created.revision });
              if (!moved?.ok && generation === pageGeneration && sameLoaded(confirm.workspace)) {
                pushNotice(`已创建分组「${name}」，配置未移入。`);
                bump();
              }
            })();
          }
          if (confirm.kind === "removeGroup") return void commitConfig("removeGroup", { name: confirm.name });
          if (confirm.kind === "rebuildTasks") {
            pageSession.tasksRebuild = confirm;
            const boundWorkspace = confirm.boundWorkspace;
            const generation = pageGeneration;
            const readToken = pageSession.readToken;
            const current = () => generation === pageGeneration && readToken === pageSession.readToken && currentConfirm(confirm);
            void (async () => {
              setBusy(true);
              try {
                const result = await submitRebuild({ request: (path, init) => fetchJson(path, init, boundWorkspace.id) });
                if (!current()) return;
                if (result?.ok === true) await reload(boundWorkspace);
                else {
                  pushNotice(result?.inconsistent || result?.restoreFailed || result?.keptExternal ? `重建未完成，任务和配置可能不一致。${result.keptExternal ? "已保留外部修改。" : ""}请核对两份文件并重新加载工作区。` : result?.ok === false ? result.detail ?? `重建任务文件失败：${result.reason ?? result.code ?? "未知原因"}` : "重建请求已发送，但未取得明确结果。请重新读取确认是否恢复。", { kind: "event" });
                  bump();
                }
              } catch (error) {
                if (current()) {
                  pushNotice(`重建任务文件失败：${error?.message ?? error}`, { kind: "event" });
                  bump();
                }
              } finally {
                if (pageSession.tasksRebuild === confirm) pageSession.tasksRebuild = null;
                if (generation === pageGeneration && readToken === pageSession.readToken) setBusy(false);
              }
            })();
            return;
          }
          bump();
        };
        const openGroupMenu = (event, { groupName = null, members = 0 } = {}) => {
          event?.preventDefault?.();
          if (busy || !sameLoaded(state.loaded)) return;
          const anomaly2 = anomalyOf({
            storeCorrupted: pageSession.state.storeCorrupted,
            loadFailure: pageSession.state.loadFailure,
            targetUnreachable: pageSession.state.targetUnreachable,
            notWritable: pageSession.state.notWritable
          });
          const gray = grayReasonsOf({ anomaly: anomaly2, belongsOther: false });
          pageSession.menu = {
            ...menuAnchor(event),
            items: groupHeaderMenuOf({ members, writableGray: gray.newConfig }),
            workspace: state.loaded,
            target: { kind: "group", groupName }
          };
          bump();
        };
        const startDrag = (event, dragId) => {
          if (listSearch.active || pageSession.rowDrag || event.button !== 0 || event.isPrimary === false) return;
          pageSession.rowClickGuard = false;
          if (!dragId || busy || anomaly !== ANOMALY.NONE || pageSession.editorState || pageSession.editorBusy) return;
          const dragState = {
            ...state,
            configs: state.configs.filter((item) => item.ephemeral !== true),
            groups: state.groups.filter((group) => group.ephemeral !== true)
          };
          pageSession.rowDrag = beginListDrag(event, dragId, dragState, (dragged, batch) => {
            pageSession.rowDrag = null;
            pageSession.rowClickGuard = dragged;
            const current = pageSession.state;
            if (!batch || current.loaded !== state.loaded || current.revision !== state.revision || anomalyOf(current) !== ANOMALY.NONE || pageSession.editorState || pageSession.editorBusy) return;
            void commitConfig("setOrder", { ...batch, expectedRevision: state.revision });
          });
        };
        const onRowPointerDown = (row, event) => {
          const configId = row.config?.configId;
          const allowed = draggableOf({ ...row, kind: row.kind === "config" && row.record ? "record" : row.kind });
          startDrag(event, allowed.draggable && state.configs.some((item) => item.configId === configId) ? { kind: "config", configId } : null);
        };
        const onGroupPointerDown = (event, unit, writing) => {
          if (unit.meta?.ephemeral === true) return;
          startDrag(event, writing ? null : { kind: "group", name: unit.group });
        };
        const suppressClick = (event) => {
          const suppress = pageSession.rowClickGuard && event.type === "click";
          pageSession.rowClickGuard = false;
          return suppress;
        };
        const resetSplit = (event) => {
          event.preventDefault();
          event.stopPropagation();
          pageSession[splitKey] = adjustSplit(columns ? WIDE_SPLIT : DEFAULT_SPLIT, 0, event.currentTarget.parentElement.getBoundingClientRect().height);
          bump();
        };
        const onSplitKey = (event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const step = 8;
          const delta = { [columns ? "ArrowLeft" : "ArrowUp"]: -step, [columns ? "ArrowRight" : "ArrowDown"]: step, Home: -Infinity, End: Infinity }[event.key];
          if (typeof delta !== "number") return;
          event.preventDefault();
          event.stopPropagation();
          pageSession[splitKey] = adjustSplit(split, delta, event.currentTarget.parentElement.getBoundingClientRect().height);
          bump();
        };
        const onSplitDown = (event) => {
          if (event.button > 0 || event.isPrimary === false) return;
          const axis = columns ? "clientX" : "clientY";
          const start = event[axis];
          const startSplit = split;
          const measured = event.currentTarget.parentElement?.getBoundingClientRect?.().height ?? 0;
          const captured = event.currentTarget;
          const view = captured.ownerDocument?.defaultView;
          const pointerId = event.pointerId;
          try {
            captured.setPointerCapture?.(pointerId);
          } catch {
          }
          const move = (moveEvent) => {
            if (moveEvent.pointerId !== event.pointerId) return;
            pageSession[splitKey] = adjustSplit(startSplit, moveEvent[axis] - start, measured);
            bump();
          };
          const up = (end) => {
            if (end.type !== "blur" && end.pointerId !== event.pointerId) return;
            view.removeEventListener("pointermove", move);
            view.removeEventListener("pointerup", up);
            view.removeEventListener("pointercancel", up);
            view.removeEventListener("blur", up);
            try {
              captured.releasePointerCapture?.(pointerId);
            } catch {
            }
            if (end.type !== "pointerup") {
              pageSession[splitKey] = startSplit;
              bump();
            }
          };
          view.addEventListener("pointercancel", up);
          view.addEventListener("blur", up);
          view.addEventListener("pointermove", move);
          view.addEventListener("pointerup", up);
        };
        const sequence = reduceSequence({ configs: displayConfigs, groups: state.groups });
        const rowByConfig = new Map(plan.configRows.map((row) => [row.config.configId, row]));
        const groupNames = new Set(state.groups.map((group) => group.name));
        const listSearchTextOf = (row) => row.kind === "orphan" ? [row.label, row.inGroup ?? "", recordSearchTextOf(row.record)].join("\n") : [row.label ?? "", configSearchTextOf(row.config), state.runsFailed && !row.record ? "状态未知" : recordSearchTextOf(row.record ?? { state: "idle" })].join("\n");
        const visibleConfigRows = plan.configRows.filter((row) => row.visible === true);
        const matchedConfigRows = listSearch.active ? new Set(visibleConfigRows.filter((row) => listSearch.matches(listSearchTextOf(row)))) : new Set(visibleConfigRows);
        const orphanRows = plan.orphans.map((orphan) => ({
          kind: "orphan",
          key: `orphan-${orphan.record.runId}`,
          record: orphan.record,
          config: null,
          label: orphanName(orphan.record),
          hidden: false,
          temp: false,
          inGroup: groupNames.has(orphan.record.group) ? orphan.record.group : null,
          selected: selectionHit(orphan.record)
        })).filter((row) => listSearch.active === false || listSearch.matches(listSearchTextOf(row)));
        const searchTotalCount = visibleConfigRows.length + plan.orphans.length;
        const searchMatchCount = matchedConfigRows.size + orphanRows.length;
        const orphansByGroup = /* @__PURE__ */ new Map();
        for (const row of orphanRows) {
          if (!orphansByGroup.has(row.inGroup)) orphansByGroup.set(row.inGroup, []);
          orphansByGroup.get(row.inGroup).push(row);
        }
        const orphansOfGroup = (name) => orphansByGroup.get(name) ?? [];
        const flatOrphans = orphansOfGroup(null).map((row) => ({
          kind: "orphan",
          key: row.record.order ?? Number.POSITIVE_INFINITY,
          row
        }));
        const displaySequence = flatOrphans.length === 0 ? sequence : [...sequence, ...flatOrphans].sort((a, b) => (a.key ?? Number.NEGATIVE_INFINITY) - (b.key ?? Number.NEGATIVE_INFINITY));
        const sequenceNodes = onlyIssues ? issueRows.map(rowNodeOf) : displaySequence.flatMap((unit) => {
          if (unit.kind === "orphan") return [rowNodeOf(unit.row)];
          if (unit.kind === "group") {
            const collapsed = collapsedOf(unit);
            const writing = pageSession.groupWriteBusy.has(`${state.loaded?.path}:${unit.group}`);
            const members = unit.members.map((config) => rowByConfig.get(config.configId)).filter((row2) => row2 !== void 0 && matchedConfigRows.has(row2));
            const orphans = orphansOfGroup(unit.group);
            if (listSearch.active && members.length === 0 && orphans.length === 0) return [];
            const tempInside = members.some((row2) => row2.temp === true);
            const effectiveCollapsed = listSearch.active ? false : collapsed && tempInside === false;
            const toggle = () => {
              if (writing || listSearch.active) return;
              void toggleGroup(unit);
            };
            const head = h(
              "div",
              {
                key: `group-${unit.group}`,
                className: "rd-group",
                "data-group-name": unit.group,
                role: "button",
                tabIndex: 0,
                "aria-expanded": effectiveCollapsed === false,
                "aria-busy": writing === true,
                title: listSearch.active ? "搜索时自动展开" : writing ? "正在保存折叠状态" : effectiveCollapsed ? "展开分组" : "收起分组",
                onClick: (event) => {
                  if (pageSession.rowClickGuard === true) {
                    pageSession.rowClickGuard = false;
                    event?.stopPropagation?.();
                    return;
                  }
                  toggle();
                },
                onPointerDown: listSearch.active ? void 0 : (event) => onGroupPointerDown(event, unit, writing),
                onContextMenu: unit.meta?.ephemeral === true ? void 0 : (event) => openGroupMenu(event, { groupName: unit.group, members: unit.members.length }),
                onKeyDown: (event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  toggle();
                }
              },
              h("span", { className: "rd-group__caret", "aria-hidden": "true" }, effectiveCollapsed ? "▸" : "▾"),
              h("span", { className: "rd-group__title" }, unit.title),
              h("span", { className: "rd-group__count" }, String(listSearch.active ? members.length + orphans.length : unit.members.length))
            );
            if (effectiveCollapsed) return [head];
            const rows2 = [...members, ...orphans].sort((a, b) => (a.config?.order ?? a.record?.order ?? Infinity) - (b.config?.order ?? b.record?.order ?? Infinity));
            return [head, ...rows2.map((row2) => rowNodeOf({ ...row2, grouped: true }))];
          }
          const row = rowByConfig.get(unit.config.configId);
          return row === void 0 || matchedConfigRows.has(row) === false ? [] : [rowNodeOf(row)];
        });
        const storeCorrupted = state.storeCorrupted === true;
        const emptyState = displayConfigs.length === 0 && state.loaded !== null && anomaly !== ANOMALY.CONFIG_CORRUPTED;
        const { newConfig: newBlocked, editConfig: editBlocked } = grayReasonsOf({ anomaly });
        const batchCandidates = [];
        if (state.loaded !== null && state.storeCorrupted !== true && state.runsFailed !== true) {
          const seen = /* @__PURE__ */ new Set();
          const addCandidate = (record, label) => {
            if (record?.state !== "stop-unconfirmed-live" || record.archived === true) return;
            const runId = record.runId;
            if (typeof runId !== "string" || runId === "" || isOnceRunId(runId) || seen.has(runId)) return;
            if (typeof record.workspace !== "string" || record.workspace === "") return;
            seen.add(runId);
            batchCandidates.push({
              id: runId,
              runId,
              configId: record.configId,
              workspace: record.workspace,
              runSeq: record.runSeq,
              label,
              detail: `${record.workspace} · ${runId}`
            });
          };
          for (const row of plan.configRows) {
            if (row.config?.ephemeral !== true) addCandidate(row.record, row.label);
          }
          for (const row of plan.orphans) addCandidate(row.record, orphanName(row.record));
          for (const group of plan.others) {
            for (const item of group.records) addCandidate(item.record, item.record.configLabel ?? item.record.configId);
          }
        }
        const showBatchAbandon = batchCandidates.length > 0;
        const showHiddenToggle = hostSwitched === false && state.loaded !== null && displayConfigs.length > 0 && state.storeCorrupted === false;
        const listSearchEmpty = showListSearch && listSearch.active && searchMatchCount === 0;
        const emptyProject = emptyState && anomaly === ANOMALY.NONE && !onlyIssues && !listSearchEmpty && state.runsLoaded && !state.runsFailed && plan.orphans.length === 0 && plan.others.length === 0 && pageSession.openLogRunId === null;
        const listSearchBar = showListSearch ? h("div", { className: "rd-list-search", "data-role": "list-search", role: "search" }, [
          h("div", { key: "row", className: "rd-list-search__row" }, [
            h("span", { key: "icon", className: "rd-list-search__icon", "aria-hidden": "true" }, toolIcon("search")),
            h("input", {
              key: "input",
              type: "search",
              className: "rd-input rd-list-search__input",
              value: listQuery,
              placeholder: "搜索配置名称、命令、分组或状态",
              "aria-label": "搜索当前工作区的运行配置",
              "data-role": "list-search-input",
              autoComplete: "off",
              spellCheck: false,
              onChange: (event) => setListQuery(event.currentTarget.value),
              onKeyDown: (event) => {
                if (event.key !== "Escape" || event.isComposing === true || event.nativeEvent?.isComposing === true || event.keyCode === 229) return;
                event.preventDefault();
                event.stopPropagation();
                if (listQuery !== "") setListQuery("");
                else event.currentTarget.blur();
              }
            }),
            listQuery === "" ? null : h("button", {
              key: "clear",
              type: "button",
              className: "rd-list-search__clear",
              "data-role": "list-search-clear",
              title: "清除搜索",
              "aria-label": "清除搜索",
              onClick: clearListSearch
            }, toolIcon("close"))
          ]),
          listSearch.active ? h("div", {
            key: "count",
            className: "rd-list-search__summary",
            "data-role": "list-search-count",
            role: "status"
          }, `匹配 ${searchMatchCount} / ${searchTotalCount} 项`) : null
        ]) : null;
        const currentLogActions = logActions !== null && logActions.generation === openLogGeneration ? logActions : null;
        const logMenuItems = currentLogActions === null ? [] : logMenuOf(currentLogActions);
        const logMenuVisible = logMenuItems.some((item) => item.enabled === true);
        const confirmedOrphans = plan.orphans.filter(({ record }) => !displayReads.has(record.runId));
        const orphanCleanup = anomaly === ANOMALY.NONE || anomaly === ANOMALY.NOT_WRITABLE ? orphanCleanupOf(confirmedOrphans) : { clearableRunIds: [], blocked: 0, total: 0 };
        const showOrphanCleanup = orphanCleanup.total > 0 && !onlyIssues && !state.runsFailed;
        const orphanCleanupEnabled = orphanCleanup.clearableRunIds.length > 0 && busy === false;
        const orphanCleanupTitle = busy === true ? listText.clearDeletedBusy : orphanCleanup.clearableRunIds.length === 0 ? listText.clearDeletedUnavailable : listText.clearDeletedTitle(orphanCleanup.clearableRunIds.length);
        const showIssuesToggle = !storeCorrupted && (issueRows.length > 0 || onlyIssues);
        const showLogWrap = pageSession.openLogRunId !== null;
        const moreVisible = showHiddenToggle || showIssuesToggle || previous !== null || logMenuVisible || showOrphanCleanup || showBatchAbandon || showLogWrap;
        const historyUnavailable = previous && !archived && !workspaceOf(previous);
        const resetLogOpenCountdown = () => {
          const next = openLogResetCountdown(pageSession);
          if (next === pageSession.logOpen) return;
          pageSession.logOpen = next;
          bump();
        };
        const selectedKeyOf = () => `${pageSession.selectedWorkspacePath ?? ""}|${pageSession.selectedRunId ?? ""}|${pageSession.selectedConfigId ?? ""}`;
        const selectionKeyRef = useRef(selectedKeyOf());
        const listPaneRef = useRef(null);
        const returnFocus = useRef(false);
        React.useLayoutEffect(() => {
          if (!returnFocus.current || busy) return;
          returnFocus.current = false;
          const pane = listPaneRef.current;
          const doc = pane?.ownerDocument;
          if (!doc || doc.activeElement !== doc.body) return;
          const selected = pane.querySelector(".rd-row--selected");
          const fallback = pane.closest(".rd-float-panel")?.querySelector('[data-role="reload"]');
          (selected ?? fallback)?.focus({ preventScroll: true });
        });
        React.useLayoutEffect(() => {
          const pane = listPaneRef.current;
          if (!pane) return;
          pane.scrollTop = pageSession.listScrollTop;
          const generation = pageGeneration;
          return () => {
            if (generation === pageGeneration) pageSession.listScrollTop = pane.scrollTop;
          };
        }, []);
        const deepOpenRef = useRef(pageSession.deepOpen === true);
        deepOpenRef.current = pageSession.deepOpen === true;
        useEffect(() => {
          const key = selectedKeyOf();
          if (selectionKeyRef.current === key) return;
          selectionKeyRef.current = key;
          if (pageSession.selectedRunId === null && pageSession.selectedConfigId === null) return;
          const pane = listPaneRef.current;
          const selected = pane?.querySelector(".rd-row--selected");
          if (!selected) return;
          const paneRect = pane.getBoundingClientRect();
          const rect = selected.getBoundingClientRect();
          if (paneRect.height <= 0 || rect.height <= 0) return;
          const visibleTop = Math.max(0, rect.top - paneRect.top);
          const visibleBottom = Math.max(0, paneRect.bottom - rect.bottom);
          if (visibleTop >= 0 && visibleBottom >= 0 && rect.top >= paneRect.top && rect.bottom <= paneRect.bottom) return;
          const delta = rect.height >= paneRect.height ? rect.top - paneRect.top : rect.bottom > paneRect.bottom ? rect.bottom - paneRect.bottom : rect.top - paneRect.top;
          if (delta !== 0) pane.scrollTop += delta;
        }, [version]);
        const filteredOut = logId !== null && (onlyIssues ? !issueRows.some(selectedRowOf) : listSearch.active && !foreignLog && !matchedConfigRows.has(rowByConfig.get(pageSession.selectedConfigId)) && !orphanRows.some(selectedRowOf));
        const sourceMode = archived ? "上次运行" : onlyIssues ? "不在异常列表" : "已被筛选隐藏";
        const sourceAction = archived ? "返回当前运行" : onlyIssues ? "关闭只看异常" : "清除筛选";
        const sourceName = openLogLabel || logId;
        const sourceTitle = `${sourceName} · ${sourceMode}，${sourceAction}`;
        const workspaceItems = pageSession.workspaces?.list?.getSnapshot?.()?.items ?? [];
        const workspacePickerVisible = typeof pageSession.uiWorkspace?.openWorkspace === "function" && workspaceItems.length > 0;
        const currentWorkspaceId = state.loaded?.id ?? "";
        const currentWorkspaceMissing = currentWorkspaceId !== "" && workspaceItems.some((item) => item.workspaceId === currentWorkspaceId) === false;
        const workspaceEntries = workspacePickerVisible ? currentWorkspaceMissing ? [{ workspaceId: currentWorkspaceId, title: state.loaded?.title, path: state.loaded?.path, disabled: true }, ...workspaceItems] : workspaceItems : [];
        const workspaceTitleCounts = /* @__PURE__ */ new Map();
        for (const item of workspaceEntries) {
          const title = item.title ?? item.path ?? item.workspaceId;
          workspaceTitleCounts.set(title, (workspaceTitleCounts.get(title) ?? 0) + 1);
        }
        const workspaceOptionLabel = (item) => {
          const title = item.title ?? item.path ?? item.workspaceId;
          return (workspaceTitleCounts.get(title) ?? 0) > 1 ? `${title} · ${item.path ?? item.workspaceId}` : title;
        };
        const workspaceSwitchBlocked = () => pageSession.editorState !== null && pageSession.editorState !== void 0 || pageSession.editorBusy === true || pageSession.deepOpen === true || pageSession.confirm !== null && pageSession.confirm !== void 0;
        const workspaceSwitchDisabled = workspaceSwitchBlocked() || workspaceSwitching;
        async function chooseWorkspace(nextWorkspaceId) {
          if (workspaceSwitchDisabled || nextWorkspaceId === currentWorkspaceId) return;
          if (workspaceItems.some((item) => item.workspaceId === nextWorkspaceId) === false) return;
          const uiWorkspace = pageSession.uiWorkspace;
          if (typeof uiWorkspace?.openWorkspace !== "function") return;
          setWorkspaceSwitching(true);
          try {
            if (pageSession.hostWorkspace?.id !== nextWorkspaceId) {
              try {
                await uiWorkspace.openWorkspace(nextWorkspaceId);
              } catch {
                return;
              }
            }
            if (workspaceSwitchBlocked()) return;
            await reload(null, { probe: true });
          } finally {
            setWorkspaceSwitching(false);
          }
        }
        const workspaceTitle = h("span", {
          className: "rd-workspace__title",
          title: state.loaded?.path ?? "",
          "aria-hidden": workspacePickerVisible ? "true" : void 0
        }, state.loaded?.title ?? "没有工作区");
        const workspaceTitleContent = workspacePickerVisible ? h(
          "span",
          { className: "rd-workspace__picker" },
          workspaceTitle,
          h("span", { className: "rd-workspace__picker__arrow", "aria-hidden": "true" }),
          h(
            "select",
            {
              className: "rd-workspace__picker__select",
              "data-role": "workspace-picker",
              title: "切换工作区",
              "aria-label": "切换工作区",
              value: currentWorkspaceId,
              disabled: workspaceSwitchDisabled,
              onChange: (event) => void chooseWorkspace(event.target.value)
            },
            currentWorkspaceId === "" ? h("option", { value: "", disabled: true }, "选择工作区") : null,
            ...workspaceEntries.map((item) => h("option", {
              key: item.workspaceId,
              value: item.workspaceId,
              disabled: item.disabled === true
            }, workspaceOptionLabel(item)))
          )
        ) : workspaceTitle;
        const header = h(
          "div",
          { ...barProps, onPointerDown: (event) => {
            if (event.target.closest("button, details, input, select, a")) return;
            dragTitle(event);
          } },
          h("button", {
            type: "button",
            className: "rd-float-reload",
            "data-role": "reload",
            title: "重新加载工作区",
            "aria-label": "重新加载工作区",
            "data-refresh-hint": String(refreshHint),
            "aria-busy": false,
            onClick: () => {
              if (pageSession.editorState || pageSession.editorBusy || pageSession.deepOpen || pageSession.confirm) return;
              void reload(null, { probe: true });
            }
          }, toolIcon("reload", "rd-refresh-glyph"), h("span", { className: "rd-accessible-label" }, "重新加载工作区")),
          h(
            "span",
            { className: "rd-float-title" },
            workspaceTitleContent,
            archived || filteredOut ? h(
              "button",
              {
                type: "button",
                className: "rd-log-source",
                "data-role": "log-source",
                title: sourceTitle,
                "aria-label": sourceTitle,
                onClick: () => {
                  returnFocus.current = true;
                  if (archived) switchHistory(false);
                  else if (onlyIssues) {
                    pageSession.onlyIssues = false;
                    bump();
                  } else clearListSearch();
                }
              },
              h("span", { className: "rd-log-source__name" }, sourceName),
              h("span", { className: "rd-log-source__mode" }, `· ${sourceMode} ×`)
            ) : null
          ),
          h(
            "div",
            { className: "rd-float-actions" },
            emptyState || state.loaded === null ? null : h("button", {
              type: "button",
              className: "rd-float-reload rd-toolbar-new",
              "data-role": "open-configs",
              disabled: busy || pageSession.editorBusy || editBlocked !== null,
              title: editBlocked ?? "运行配置",
              "aria-label": "运行配置",
              "aria-haspopup": "dialog",
              onClick: () => void openEditor("manage", pageSession.selectedWorkspacePath === state.loaded.path ? pageSession.selectedConfigId : null)
            }, toolIcon("configs"), h("span", null, "运行配置")),
            moreVisible ? h(
              "details",
              { className: "rd-more", ref: moreRef },
              h("summary", { className: "rd-float-reload", title: archived ? "更多 · 正在查看上次运行" : "更多", "aria-label": archived ? "更多 · 正在查看上次运行" : "更多" }, toolIcon("more")),
              h(
                "div",
                { className: "rd-listbar", style: { maxHeight: height - PANEL_BAR_HEIGHT - 2 * PANEL_BORDER } },
                showHiddenToggle ? h(MenuToggle, {
                  label: listText.showHidden,
                  role: "show-hidden",
                  checked: pageSession.list.showHidden === true,
                  onChange: (value) => {
                    pageSession.list = { ...pageSession.list, showHidden: value };
                    bump();
                  }
                }) : null,
                showIssuesToggle ? h(MenuToggle, {
                  label: `只看异常（${issueRows.length}）`,
                  role: "only-issues",
                  checked: onlyIssues,
                  onChange: (value) => {
                    pageSession.onlyIssues = value;
                    pageSession.menu = null;
                    bump();
                  }
                }) : null,
                previous ? h(MenuToggle, {
                  label: "上次运行",
                  role: "previous-run",
                  checked: archived,
                  onChange: switchHistory,
                  disabled: historyUnavailable,
                  title: historyUnavailable ? "所属工作区未注册，无法查看上次运行" : void 0
                }) : null,
                archived ? h(
                  "button",
                  {
                    type: "button",
                    className: "rd-menu__item rd-history",
                    "data-role": "history-more",
                    "aria-haspopup": "menu",
                    title: "原始日志与清理",
                    disabled: busy || !logWorkspaceId,
                    onClick: openArchiveMenu
                  },
                  h("span", { className: "rd-accessible-label" }, "上次运行更多操作："),
                  h(
                    "span",
                    { className: "rd-history__summary", "data-role": "history" },
                    badgeTextOfRun(previous.state),
                    ` · ${exitCodeTextOf(previous)}`,
                    previous.startedAt ? h("time", null, new Date(previous.startedAt).toLocaleString()) : null
                  ),
                  toolIcon("more")
                ) : null,
                showOrphanCleanup ? h("button", {
                  type: "button",
                  className: "rd-menu__item",
                  "data-role": "clear-deleted",
                  "data-menu-item": "clearDeleted",
                  disabled: orphanCleanupEnabled === false,
                  title: orphanCleanupTitle,
                  onClick: () => {
                    if (moreRef.current !== null) moreRef.current.open = false;
                    if (orphanCleanupEnabled === false) return;
                    moreRef.current?.querySelector("summary")?.focus({ preventScroll: true });
                    const archives = clearableArchives(confirmedOrphans);
                    pageSession.confirm = {
                      kind: "clearDeleted",
                      workspace: state.loaded,
                      archives,
                      text: listText.clearDeletedConfirm(archives.size),
                      notes: [
                        listText.clearConfirmLogFile,
                        [...archives.values()].some(Boolean) ? "这些配置的上次运行记录及其日志文件也将一并清理。" : null,
                        orphanCleanup.blocked > 0 ? listText.clearDeletedRemaining(orphanCleanup.blocked) : null
                      ].filter((note) => note !== null),
                      okText: listText.menu.clearDeleted
                    };
                    bump();
                  }
                }, listText.menu.clearDeleted) : null,
                showBatchAbandon ? h("button", {
                  type: "button",
                  className: "rd-menu__item",
                  "data-role": "batch-abandon",
                  "data-menu-item": "batchAbandon",
                  disabled: busy,
                  title: busy ? "正在处理" : `选择并放弃停止未确认的任务（${batchCandidates.length} 个可选）`,
                  onClick: () => {
                    if (moreRef.current !== null) moreRef.current.open = false;
                    if (busy) return;
                    moreRef.current?.querySelector("summary")?.focus({ preventScroll: true });
                    pageSession.confirm = {
                      kind: "batchAbandon",
                      workspace: state.loaded,
                      text: listText.batchAbandonConfirm(batchCandidates.length),
                      notes: [listText.batchAbandonNote, listText.batchAbandonWarning],
                      okText: "放弃所选",
                      choices: batchCandidates,
                      selected: /* @__PURE__ */ new Set()
                    };
                    bump();
                  }
                }, listText.batchAbandon) : null,
                showLogWrap ? h(MenuToggle, {
                  label: "自动换行",
                  role: "log-wrap",
                  checked: pageSession.logWrap !== false,
                  onChange: (value) => {
                    pageSession.logWrap = value;
                    writeLogWrap(browserStorageOf(), value);
                    bump();
                  }
                }) : null,
                logMenuVisible ? h(
                  "div",
                  { className: "rd-more__log-actions" },
                  ...logMenuItems.map((item) => h("button", {
                    key: item.id,
                    type: "button",
                    className: "rd-menu__item",
                    "data-menu-item": item.id,
                    disabled: item.enabled !== true,
                    onClick: () => {
                      if (moreRef.current !== null) moreRef.current.open = false;
                      invokeLogAction(item.id);
                    }
                  }, item.text))
                ) : null
              )
            ) : null,
            h("button", { type: "button", className: "rd-float-close", title: "收起", "aria-label": "收起运行看板", onClick: closePanel }, toolIcon("close"))
          )
        );
        return h(
          React.Fragment,
          null,
          header,
          h("div", { className: "rd-float-body" }, h(
            "div",
            {
              className: "rd-panel",
              "data-layout": columns ? "columns" : "rows",
              onMouseLeave: resetLogOpenCountdown,
              onBlur: resetLogOpenCountdown
            },
            h(
              "div",
              { ref: listPaneRef, className: emptyProject ? "rd-list-pane rd-list-pane--empty" : "rd-list-pane", style: { flexGrow: `${split}` } },
              state.runsFailed ? h(
                "div",
                { className: "rd-notice", role: "alert" },
                state.runsLoaded ? "读取运行记录失败，上次快照已过期。" : "读取运行记录失败，运行状态未知。",
                h("button", {
                  type: "button",
                  className: "rd-notice__action",
                  "data-role": "retry-runs",
                  disabled: busy || pageSession.replayPending,
                  onClick: () => {
                    pageSession.menu = null;
                    void reload(state.loaded);
                  }
                }, "重试")
              ) : null,
              readFailure === null ? null : h(
                "div",
                { className: "rd-notice rd-read-failure", "data-role": "read-failure", "data-kind": readFailure.kind },
                readFailure.hint === null ? null : h("div", { className: "rd-read-failure__hint", "data-role": "read-failure-hint" }, readFailure.hint),
                readFailure.actions.length === 0 ? null : h("div", { className: "rd-read-failure__actions" }, readFailure.actions.map((action) => h("button", {
                  key: action.id,
                  type: "button",
                  className: "rd-button rd-read-failure__action",
                  "data-role": "read-failure-action",
                  "data-action": action.id,
                  disabled: action.id === "rebuild-tasks" && (busy || !state.target || !!pageSession.tasksRebuild),
                  onClick: (event) => {
                    event.preventDefault();
                    if (action.id === "rebuild-tasks") event.currentTarget.focus({ preventScroll: true });
                    onReadFailureAction(action.id);
                  }
                }, action.label))),
                readFailureDetailOpen ? h("div", { className: "rd-read-failure__detail", "data-role": "read-failure-detail" }, readFailure.detail ?? "") : null
              ),
              ...packedNotices.flatMap((area) => {
                const nodes = area.items.map((item, index) => h("div", {
                  key: `notice-${area.key}-${index}`,
                  className: "rd-notice",
                  "data-notice-kind": area.key,
                  "data-role": item.role ?? "notice"
                }, item.text));
                if (area.expanded === true || area.hiddenCount > 0) {
                  nodes.push(h("button", {
                    key: `notice-${area.key}-more`,
                    className: "rd-notice rd-notice--more",
                    "data-role": "notice-more",
                    "data-notice-kind": area.key,
                    type: "button",
                    "aria-expanded": area.expanded === true,
                    onClick: () => toggleNoticeArea(area.key)
                  }, area.expanded === true ? "收起" : `还有 ${area.hiddenCount} 条`));
                }
                return nodes;
              }),
              ...endPacked.shown.map((item) => h(
                "div",
                { key: `end-${item.runId}`, className: "rd-notice rd-notice--end", "data-role": "end-notice", "data-run-id": item.runId },
                item.text,
                h("button", {
                  type: "button",
                  className: "rd-notice__action",
                  "data-role": "end-notice-view",
                  "data-run-id": item.runId,
                  onClick: () => viewEndNotice(item.runId)
                }, "查看详情")
              )),
              endToggle ? h("button", {
                className: "rd-notice rd-notice--end-more",
                "data-role": "end-notice-more",
                type: "button",
                "aria-expanded": endPacked.expanded === true,
                onClick: () => {
                  pageSession.endExpanded = pageSession.endExpanded !== true;
                  bump();
                }
              }, endPacked.expanded ? endPacked.lessText : endPacked.moreText) : null,
              listSearchBar,
              h(
                "div",
                { className: "rd-list", role: "listbox" },
                storeCorrupted ? h(CorruptedStore, { key: state.storePath, path: state.storePath }) : null,
                onlyIssues && issueRows.length === 0 ? h("div", { className: "rd-empty" }, state.runsFailed ? "运行状态未知" : "没有异常任务") : null,
                !onlyIssues && state.loaded === null && state.staleError !== "subprocess-unavailable" ? h("div", { className: "rd-empty", "data-role": "no-workspace" }, "打开一个工作区后点重新加载") : null,
                listSearchEmpty ? h("div", { className: "rd-empty rd-list-search-empty", "data-role": "list-search-empty" }, [
                  h("div", { key: "text" }, "没有匹配的运行配置"),
                  h("button", {
                    key: "clear",
                    type: "button",
                    className: "rd-button",
                    "data-role": "list-search-reset",
                    onClick: clearListSearch
                  }, "清除搜索")
                ]) : null,
                storeCorrupted || listSearchEmpty ? null : sequenceNodes,
                !onlyIssues && emptyState && listSearchEmpty !== true ? h("div", { className: "rd-empty rd-empty--guide", "data-role": "empty-guide" }, [
                  storeCorrupted ? null : h("div", { key: "desc", className: "rd-empty__desc" }, "还没有运行配置。"),
                  h("div", { key: "actions", className: "rd-empty__actions" }, [
                    h("button", {
                      key: "empty-scan",
                      type: "button",
                      className: "rd-button rd-button-primary rd-empty-scan",
                      "data-role": "empty-scan",
                      disabled: newBlocked !== null,
                      title: newBlocked ?? "自动识别当前项目并批量添加运行配置",
                      onClick: () => {
                        void (async () => {
                          await openEditor("empty-state");
                          if (pageSession.editorState !== null) await openEditorScanRef.current?.();
                        })();
                      }
                    }, toolIcon("search"), "自动识别项目"),
                    h("button", {
                      key: "empty-new",
                      type: "button",
                      className: "rd-button rd-empty-new",
                      "data-role": "empty-new",
                      disabled: newBlocked !== null,
                      title: newBlocked ?? void 0,
                      onClick: () => void openEditor("empty-state")
                    }, toolIcon("add"), "手动新建")
                  ])
                ]) : null
              ),
              !onlyIssues && !storeCorrupted && plan.others.length > 0 ? h(OtherTasks, {
                key: listSearchWorkspace,
                groups: plan.others,
                counts: plan.otherCounts,
                workspaces: pageSession.workspaces?.list?.getSnapshot?.()?.items ?? [],
                rowNodeOf
              }) : null
            ),
            emptyProject ? null : h("div", {
              className: "rd-splitter",
              role: "separator",
              tabIndex: 0,
              title: `${columns ? "拖动调整列表和日志宽度" : "拖动调整列表和日志高度"}，双击恢复默认比例`,
              onDoubleClick: resetSplit,
              "aria-valuetext": `列表 ${Math.round(split)}%，日志 ${100 - Math.round(split)}%`,
              "aria-label": columns ? "调整列表和日志宽度" : "调整列表和日志高度",
              onKeyDown: onSplitKey,
              "aria-orientation": columns ? "vertical" : "horizontal",
              "aria-valuenow": Math.round(split),
              onPointerDown: onSplitDown
            }),
            emptyProject ? null : h(
              "div",
              { className: "rd-log-pane", style: { flexGrow: `${100 - split}` } },
              pageSession.openLogRunId === null ? h(
                "div",
                { className: "rd-empty rd-log-guide" },
                toolIcon("console"),
                h("strong", null, "未选中运行记录"),
                h("span", null, "选择一条运行记录，在这里查看日志")
              ) : state.runsFailed && idleLogConfig ? h("div", { className: "rd-empty" }, "运行状态未知，请重试读取运行记录") : archived && !logWorkspaceId ? h("div", { className: "rd-empty" }, "所属工作区未注册，无法读取上次运行") : h(LogView, {
                key: openLogGeneration,
                runId: logId,
                workspaceId: logWorkspaceId,
                generation: openLogGeneration,
                searchState: logSearch,
                record: openLogRun,
                tail: logTail,
                corrupted: storeCorrupted,
                onGeneration: reportGeneration,
                noRecord: idleLogConfig !== null,
                actionsRef: logActionsRef,
                onActionsChange: setLogActions,
                onOpenMenu: openLogMenu,
                wrap: pageSession.logWrap !== false,
                // 深搜模态框在面板这一层渲染:遮罩盖住整个面板,不只是日志区(需求 L709)
                onDeepOpen: (frozen) => {
                  pageSession.deepGeneration = openLogGeneration;
                  pageSession.deepFrozen = frozen;
                  pageSession.deepOpen = true;
                  deepOpenRef.current = true;
                  bump();
                },
                deepOpenRef
              })
            ),
            h(Menu, {
              menu: pageSession.menu,
              editBusy: busy || pageSession.editorBusy,
              logRow: pageSession.menu?.target?.record ? rowModelOf(pageSession.menu.target) : null,
              onLogFile: () => onLogFile(pageSession.menu.target),
              onLogCopy: () => copyText(String(pageSession.menu.target.record?.logPath ?? ""), "已复制原始日志文件路径"),
              onPick: onMenuPick,
              onClose: () => {
                if (pageSession.menu === null) return;
                pageSession.menu = null;
                bump();
              }
            }),
            h(Confirm, {
              prompt: pageSession.confirm === null ? null : {
                text: pageSession.confirm.text,
                notes: pageSession.confirm.notes,
                okText: pageSession.confirm.okText,
                choices: pageSession.confirm.choices,
                selected: pageSession.confirm.selected,
                input: pageSession.confirm.input === void 0 ? void 0 : { placeholder: pageSession.confirm.input.placeholder, value: pageSession.confirm.value ?? pageSession.confirm.input.value }
              },
              onInput: onConfirmInput,
              onChoice: onConfirmChoice,
              onChoiceAll: onConfirmChoiceAll,
              onCancel: () => {
                pageSession.confirm = null;
                bump();
              },
              onConfirm: onConfirmOk
            })
            // 深搜模态框:面板层的绝对定位浮层,遮罩盖住整个面板(需求 L709);
          )),
          // 深搜覆盖整个浮动面板，包括顶部工具栏
          pageSession.deepOpen === true && pageSession.openLogRunId !== null ? h(DeepSearchModal, {
            runId: logId,
            pattern: pageSession.deepFrozen?.pattern ?? "",
            options: pageSession.deepFrozen?.options ?? {},
            fetchJson: (path, init) => fetchJson(path, init, logWorkspaceId),
            onLocate: (location) => logActionsRef.current?.generation === openLogGeneration && logActionsRef.current.locate(location),
            onClose: () => {
              deepOpenRef.current = false;
              pageSession.deepOpen = false;
              pageSession.deepFrozen = null;
              bump();
            }
          }) : null
        );
      };
      const BallMark = () => h("svg", {
        className: "rd-mark",
        width: BALL_MARK_SIZE,
        height: BALL_MARK_SIZE,
        viewBox: `0 0 ${MARK_VIEW} ${MARK_VIEW}`,
        "aria-hidden": "true",
        dangerouslySetInnerHTML: { __html: MARK_INNER }
      });
      function defaultBallPosition() {
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        return snapBall({
          x: viewport.width,
          y: viewport.height - BALL_SIZE - VIEWPORT_MARGIN
        }, viewport, BALL_SIDE.RIGHT);
      }
      function clampBall(pos, viewport = null) {
        const width = viewport === null ? window.innerWidth : viewport.width;
        const height = viewport === null ? window.innerHeight : viewport.height;
        const half = BALL_SIZE / 2;
        const minX = width < half ? 0 : -half;
        const maxX = width < half ? 0 : width - half;
        return {
          x: Math.min(Math.max(minX, pos.x), maxX),
          y: Math.min(Math.max(0, pos.y), Math.max(0, height - BALL_SIZE))
        };
      }
      function snapSideOf(pos, viewport = null) {
        const width = viewport === null ? window.innerWidth : viewport.width;
        return pos.x + BALL_SIZE / 2 < width / 2 ? BALL_SIDE.LEFT : BALL_SIDE.RIGHT;
      }
      function snapBall(pos, viewport = null, side = null) {
        const width = Math.max(0, viewport === null ? window.innerWidth : viewport.width);
        const height = Math.max(0, viewport === null ? window.innerHeight : viewport.height);
        const half = BALL_SIZE / 2;
        const target = side ?? snapSideOf(pos, { width, height });
        const x = width < half ? 0 : target === BALL_SIDE.LEFT ? -half : width - half;
        const y = Math.min(Math.max(0, pos.y), Math.max(0, height - BALL_SIZE));
        return { x, y };
      }
      function settleBall(pos, viewport = null) {
        const width = Math.max(0, viewport === null ? window.innerWidth : viewport.width);
        const height = Math.max(0, viewport === null ? window.innerHeight : viewport.height);
        const clamped = clampBall(pos, { width, height });
        const leftGap = clamped.x;
        const rightGap = width - (clamped.x + BALL_SIZE);
        const nearLeft = leftGap <= BALL_SNAP_THRESHOLD;
        const nearRight = rightGap <= BALL_SNAP_THRESHOLD;
        if (nearLeft === false && nearRight === false) return { ball: clamped, side: null };
        const side = nearLeft === true && nearRight === true ? snapSideOf(clamped, { width, height }) : nearLeft === true ? BALL_SIDE.LEFT : BALL_SIDE.RIGHT;
        return { ball: snapBall(clamped, { width, height }, side), side };
      }
      function refitBall(pos, viewport = null) {
        const width = viewport === null ? window.innerWidth : viewport.width;
        const height = viewport === null ? window.innerHeight : viewport.height;
        const x = Math.min(Math.max(pos.x, 0), Math.max(0, width - BALL_SIZE));
        const y = Math.min(Math.max(pos.y, 0), Math.max(0, height - BALL_SIZE));
        return { x, y };
      }
      function badgeSideOf(ball, width = BADGE_WIDTH) {
        const viewWidth = window.innerWidth;
        const viewHeight = window.innerHeight;
        const box = { left: ball.x, top: ball.y, right: ball.x + BALL_SIZE, bottom: ball.y + BALL_SIZE };
        const fitsLeft = box.right >= width;
        const fitsRight = box.left <= viewWidth - width;
        const fitsTop = box.bottom >= BADGE_HEIGHT;
        const fitsBottom = box.top <= viewHeight - BADGE_HEIGHT;
        const vertical = fitsTop === true && fitsBottom === true ? box.top < BADGE_INSET ? "bottom" : "top" : fitsTop === true ? "top" : "bottom";
        const horizontal = fitsRight === true && fitsLeft === true ? box.right > viewWidth - BADGE_INSET ? "left" : "right" : fitsLeft === true ? "left" : "right";
        return `${vertical}-${horizontal}`;
      }
      function badgePlacementOf(ball, text3) {
        const wide = text3.length > 2;
        const width = wide === true ? BADGE_WIDE_WIDTH : BADGE_WIDTH;
        const corner = badgeSideOf(ball, width);
        const right = corner.endsWith("right");
        const bottom = corner.startsWith("bottom");
        const left = right === true ? ball.x + BALL_SIZE - BADGE_INSET - width : ball.x + BADGE_INSET;
        const top = bottom === true ? ball.y + BALL_SIZE - BADGE_INSET - BADGE_HEIGHT : ball.y + BADGE_INSET;
        const keep = (value, limit) => Math.min(Math.max(0, value), Math.max(0, limit));
        return { corner, wide, left: keep(left, window.innerWidth - width), top: keep(top, window.innerHeight - BADGE_HEIGHT) };
      }
      function defaultPanelRect(ball) {
        const fitsAbove = ball.y >= PANEL_HEIGHT && ball.x + BALL_SIZE >= PANEL_WIDTH;
        if (fitsAbove) {
          return { left: ball.x + BALL_SIZE - PANEL_WIDTH, top: ball.y - PANEL_HEIGHT, width: PANEL_WIDTH, height: PANEL_HEIGHT };
        }
        const fitsLeft = ball.x >= PANEL_WIDTH && window.innerHeight >= PANEL_HEIGHT;
        if (fitsLeft) {
          return { left: ball.x - PANEL_WIDTH, top: window.innerHeight - PANEL_HEIGHT, width: PANEL_WIDTH, height: PANEL_HEIGHT };
        }
        const width = Math.min(PANEL_WIDTH, Math.max(0, window.innerWidth));
        const height = Math.min(PANEL_HEIGHT, Math.max(0, window.innerHeight));
        return {
          left: Math.max(0, window.innerWidth - width),
          top: Math.max(0, window.innerHeight - height),
          width,
          height
        };
      }
      const splitDragOf = (startSplit, deltaPx, paneHeight) => {
        if (!(paneHeight > 0)) return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, startSplit + deltaPx / PANEL_MIN_HEIGHT * 100));
        const usable = paneHeight - SPLITTER_HEIGHT;
        if (usable < LIST_MIN_HEIGHT + LOG_MIN_HEIGHT) return LIST_MIN_HEIGHT / (LIST_MIN_HEIGHT + LOG_MIN_HEIGHT) * 100;
        const listHeight = Math.min(usable - LOG_MIN_HEIGHT, Math.max(LIST_MIN_HEIGHT, startSplit / 100 * usable + deltaPx));
        return listHeight / usable * 100;
      };
      const badgeTextOf = (count) => count > 99 ? "99+" : String(count);
      const BALL_PHASE = { INITIAL: "initial", PLACED: "placed" };
      function ballOnResize(phase, current, side = BALL_SIDE.RIGHT) {
        if (phase === BALL_PHASE.INITIAL) return defaultBallPosition();
        return side === null ? refitBall(current) : snapBall(current, null, side);
      }
      function ballOnGesture(phase) {
        return phase === BALL_PHASE.INITIAL ? BALL_PHASE.PLACED : phase;
      }
      const BALL_STORAGE_KEY = "dsh-run-dashboard:ball-position";
      function ballStorageOf(win) {
        return browserStorageOf(win);
      }
      function readBallPlacement(storage) {
        if (!storage || typeof storage.getItem !== "function") return null;
        try {
          const raw = storage.getItem(BALL_STORAGE_KEY);
          if (typeof raw !== "string") return null;
          const saved = JSON.parse(raw);
          if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return null;
          if (saved.side !== null && saved.side !== BALL_SIDE.LEFT && saved.side !== BALL_SIDE.RIGHT) return null;
          if (!Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return null;
          return { x: saved.x, y: saved.y, side: saved.side };
        } catch {
          return null;
        }
      }
      function restoreBallPlacement(storage, viewport) {
        const saved = readBallPlacement(storage);
        if (saved === null) return null;
        if (saved.side === null) return { ball: refitBall(saved, viewport), side: null };
        return { ball: snapBall(saved, viewport, saved.side), side: saved.side };
      }
      function writeBallPlacement(storage, ball, side) {
        if (!storage || typeof storage.setItem !== "function") return false;
        try {
          storage.setItem(BALL_STORAGE_KEY, JSON.stringify({ x: ball.x, y: ball.y, side }));
          return true;
        } catch {
          return false;
        }
      }
      function badgeElementOf(ball, text3) {
        const place = badgePlacementOf(ball, text3);
        const className = ["rd-ball-badge", `rd-ball-badge--${place.corner}`, place.wide === true ? "rd-ball-badge--wide" : ""].filter((name) => name !== "").join(" ");
        const offset = { left: place.left - ball.x - BALL_BORDER, top: place.top - ball.y - BALL_BORDER };
        return h("span", { className, "aria-hidden": "true", style: { left: `${offset.left}px`, top: `${offset.top}px` } }, text3);
      }
      function RunDashboardRoot({ bus } = {}) {
        const ballBootRef = useRef(null);
        if (ballBootRef.current === null) {
          const viewport = { width: window.innerWidth, height: window.innerHeight };
          const restored = restoreBallPlacement(ballStorageOf(), viewport);
          ballBootRef.current = restored === null ? { ball: defaultBallPosition(), side: BALL_SIDE.RIGHT, placed: false } : { ball: restored.ball, side: restored.side, placed: true };
        }
        const ballBoot = ballBootRef.current;
        const panelBootRef = useRef(null);
        if (panelBootRef.current === null) {
          panelBootRef.current = { rect: readPanelRect(browserStorageOf()) };
        }
        const [expanded, setExpanded] = useState(false);
        const [ball, setBall] = useState(ballBoot.ball);
        const [panelRect, setPanelRect] = useState(null);
        const ballRef = useRef(ballBoot.ball);
        const panelRef = useRef(panelRect);
        const panelCommittedRef = useRef(panelBootRef.current.rect);
        const ballCommittedRef = useRef(ballBoot.ball);
        const ballPhaseRef = useRef(ballBoot.placed ? BALL_PHASE.PLACED : BALL_PHASE.INITIAL);
        const ballSideRef = useRef(ballBoot.side);
        const suppressClickRef = useRef(0);
        const onCounts = useRef(null);
        const shake = useRef(null);
        const [runningCount, setRunningCount] = useState();
        const badgeRuns = useRef(null);
        const ballButton = useRef(null);
        const panelElement = useRef(null);
        const wasExpanded = useRef(false);
        React.useLayoutEffect(() => {
          if (expanded) panelElement.current?.querySelector('[data-role="reload"]')?.focus({ preventScroll: true });
          else if (wasExpanded.current) ballButton.current?.focus({ preventScroll: true });
          wasExpanded.current = expanded;
        }, [expanded]);
        const dragRef = useRef(null);
        const panelDragRef = useRef(null);
        ballRef.current = ball;
        panelRef.current = panelRect;
        useEffect(() => bus?.subscribe((payload) => {
          if (isRunCounts(payload)) return onCounts.current?.(payload);
          if (payload?.type !== AI_RUN_NOTIFY_TYPE || !ballButton.current) return;
          shake.current?.cancel();
          if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
          shake.current = ballButton.current.animate?.(BALL_SHAKE_FRAMES, { duration: BALL_SHAKE_MS });
        }), [bus]);
        useEffect(() => {
          if (expanded === true) return void 0;
          const request = new AbortController();
          const show = (runs) => {
            badgeRuns.current = runs;
            setRunningCount(ballBadgeOf({ ok: runs !== null, runs }));
          };
          show(badgeRuns.current);
          onCounts.current = (snapshot) => {
            request.abort();
            show(snapshot.ok ? snapshot.runs : null);
          };
          void fetchJson("/runs", { signal: request.signal }).catch(() => null).then((data) => {
            if (request.signal.aborted) return;
            if (data?.ok === true && Array.isArray(data.runs)) show(data.runs);
            else if (data?.code === "store/corrupted" || !badgeRuns.current) show(null);
          });
          return () => {
            request.abort();
            onCounts.current = null;
            shake.current?.cancel();
            shake.current = null;
          };
        }, [expanded]);
        useEffect(() => {
          if (ballPhaseRef.current !== BALL_PHASE.PLACED) return;
          writeBallPlacement(ballStorageOf(), ballCommittedRef.current, ballSideRef.current);
        }, []);
        const cancelGesture = useCallback((pointerId = null) => {
          if (dragRef.current && (pointerId === null || dragRef.current.pointerId === pointerId)) {
            dragRef.current = null;
            ballRef.current = ballCommittedRef.current;
            setBall(ballRef.current);
          }
          if (panelDragRef.current && (pointerId === null || panelDragRef.current.pointerId === pointerId)) {
            panelDragRef.current = null;
            const remembered = panelCommittedRef.current;
            panelRef.current = remembered === null ? null : fitPanelRect(remembered);
            setPanelRect(panelRef.current);
          }
        }, []);
        useEffect(() => {
          const onBlur = () => cancelGesture();
          const onResize = () => {
            cancelGesture();
            if (ballPhaseRef.current === BALL_PHASE.INITIAL) ballSideRef.current = BALL_SIDE.RIGHT;
            const previous = ballCommittedRef.current;
            const next = ballOnResize(ballPhaseRef.current, previous, ballSideRef.current);
            ballCommittedRef.current = next;
            ballRef.current = next;
            setBall(next);
            if (ballPhaseRef.current === BALL_PHASE.PLACED && (next.x !== previous.x || next.y !== previous.y)) {
              writeBallPlacement(ballStorageOf(), next, ballSideRef.current);
            }
            if (!expanded || !panelCommittedRef.current) return;
            panelRef.current = fitPanelRect(panelCommittedRef.current);
            setPanelRect(panelRef.current);
          };
          window.addEventListener("resize", onResize);
          window.addEventListener("blur", onBlur);
          return () => {
            window.removeEventListener("resize", onResize);
            window.removeEventListener("blur", onBlur);
          };
        }, [expanded, cancelGesture]);
        const closePanel = () => {
          if (pageSession.deepOpen === true || pageSession.editorState !== null) return;
          if (pageSession.editorOpening) {
            pageSession.editorOpening.abort();
            pageSession.editorOpening = null;
            pageSession.editorBusy = false;
          }
          cancelGesture();
          setExpanded(false);
        };
        useEffect(() => {
          if (expanded !== true) return void 0;
          const doc = globalThis.document;
          const onDocKey = (event) => {
            if (event?.key !== "Escape") return;
            if (event.defaultPrevented === true || doc.querySelector(".rd-more[open]")) return;
            if (event.isComposing === true || event.keyCode === 229) return;
            if (event.target?.getAttribute?.("data-role") === "list-search-input") return;
            if (doc.querySelector('[data-role="row-menu"], .rd-editor-overlay, .rd-deep-root')) return;
            if (event.target?.closest?.('dialog[open], [role="dialog"], [role="alertdialog"]:not([data-role="confirm"])')) return;
            const dismiss = doc.querySelector('.rd-float-panel [data-role="confirm-cancel"]') ?? doc.querySelector('.rd-find [data-find="close"]');
            event.preventDefault();
            event.stopPropagation();
            if (dismiss) return dismiss.click();
            closePanel();
          };
          doc?.addEventListener?.("keydown", onDocKey, true);
          return () => doc?.removeEventListener?.("keydown", onDocKey, true);
        }, [expanded]);
        const openPanel = useCallback(() => {
          const anchor = refitBall(ballRef.current);
          const remembered = panelCommittedRef.current;
          const restored = fitPanelRect(remembered ?? defaultPanelRect(anchor));
          if (remembered === null) panelCommittedRef.current = restored;
          setPanelRect(restored);
          setExpanded(true);
        }, []);
        const onPointerDown = useCallback(
          (event) => {
            if (event.button !== 0 || event.isPrimary === false || dragRef.current) return;
            suppressClickRef.current = 0;
            dragRef.current = {
              pointerId: event.pointerId,
              startX: event.clientX,
              startY: event.clientY,
              originX: ball.x,
              originY: ball.y,
              moved: false,
              viewport: { width: window.innerWidth, height: window.innerHeight }
            };
            try {
              event.currentTarget.setPointerCapture?.(event.pointerId);
            } catch {
            }
          },
          [ball]
        );
        const onPointerMove = useCallback((event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const dx = event.clientX - drag.startX;
          const dy = event.clientY - drag.startY;
          if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) drag.moved = true;
          if (drag.moved === false) return;
          const next = clampBall({ x: drag.originX + dx, y: drag.originY + dy }, drag.viewport);
          setBall(next);
          ballRef.current = next;
        }, []);
        const onPointerUp = useCallback((event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          dragRef.current = null;
          if (!drag.moved) return;
          ballPhaseRef.current = ballOnGesture(ballPhaseRef.current);
          const viewport = { width: window.innerWidth, height: window.innerHeight };
          const settled = settleBall(ballRef.current, viewport);
          ballSideRef.current = settled.side;
          ballRef.current = settled.ball;
          ballCommittedRef.current = settled.ball;
          setBall(settled.ball);
          writeBallPlacement(ballStorageOf(), settled.ball, settled.side);
          suppressClickRef.current = Date.now();
        }, []);
        const onBallClick = useCallback(() => {
          const suppressedAt = suppressClickRef.current;
          if (suppressedAt !== 0 && Date.now() - suppressedAt <= DRAG_CLICK_MS) {
            suppressClickRef.current = 0;
            return;
          }
          suppressClickRef.current = 0;
          openPanel();
        }, [openPanel]);
        const onPanelBarDown = useCallback((event) => {
          if (event.button !== 0 || event.isPrimary === false || panelDragRef.current) return;
          const hit = event.target;
          if (typeof hit?.closest === "function" && hit.closest(".rd-float-close, .rd-float-reload") !== null) return;
          const rect = panelRef.current;
          if (rect === null) return;
          panelDragRef.current = { pointerId: event.pointerId, mode: "move", startX: event.clientX, startY: event.clientY, origin: rect, moved: false };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          event.preventDefault();
        }, []);
        const onResizeDown = useCallback((event) => {
          if (event.button !== 0 || event.isPrimary === false || panelDragRef.current) return;
          event.stopPropagation();
          const rect = panelRef.current;
          if (rect === null) return;
          const direction = event.currentTarget?.getAttribute?.("data-resize");
          if (Object.hasOwn(PANEL_RESIZE_HANDLES, direction) !== true) return;
          panelDragRef.current = { pointerId: event.pointerId, mode: "resize", direction, startX: event.clientX, startY: event.clientY, origin: rect, moved: false };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          event.preventDefault();
        }, []);
        const onPanelPointerMove = useCallback((event) => {
          const drag = panelDragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const dx = event.clientX - drag.startX;
          const dy = event.clientY - drag.startY;
          const next = drag.mode === "move" ? clampPosition({ ...drag.origin, left: drag.origin.left + dx, top: drag.origin.top + dy }) : resizePanelRect(drag.origin, drag.direction, dx, dy, { width: window.innerWidth, height: window.innerHeight });
          drag.moved = drag.moved || next.left !== drag.origin.left || next.top !== drag.origin.top || next.width !== drag.origin.width || next.height !== drag.origin.height;
          panelRef.current = next;
          setPanelRect(next);
        }, []);
        const onPanelPointerUp = useCallback((event) => {
          const drag = panelDragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          panelDragRef.current = null;
          if (drag.moved !== true) return;
          const committed = panelRef.current;
          if (committed === null) return;
          const remembered = mergePanelGesture(panelCommittedRef.current, drag.origin, committed);
          panelCommittedRef.current = remembered;
          writePanelRect(browserStorageOf(), remembered);
        }, []);
        const onPanelPointerCancel = useCallback((event) => {
          cancelGesture(event.pointerId);
        }, [cancelGesture]);
        const onPointerCancel = useCallback((event) => {
          cancelGesture(event.pointerId);
        }, [cancelGesture]);
        if (expanded) {
          const rect = panelRect ?? defaultPanelRect(refitBall(ball));
          return h(
            "div",
            { className: "rd-float-panel", ref: panelElement, tabIndex: -1, style: { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` } },
            h(Panel, {
              width: rect.width,
              height: rect.height,
              closePanel,
              dragTitle: onPanelBarDown,
              onCounts,
              badgeRuns,
              barProps: { className: "rd-float-bar", onPointerMove: onPanelPointerMove, onPointerUp: onPanelPointerUp, onPointerCancel: onPanelPointerCancel, onLostPointerCapture: onPanelPointerCancel }
            }),
            ...Object.entries(PANEL_RESIZE_HANDLES).map(([direction, axes]) => h("div", {
              key: direction,
              className: `rd-float-resize ${axes.horizontal !== null && axes.vertical !== null ? "rd-float-resize--corner" : "rd-float-resize--edge"}`,
              "data-resize": direction,
              title: "调整大小",
              onPointerDown: onResizeDown,
              onPointerMove: onPanelPointerMove,
              onPointerUp: onPanelPointerUp,
              onPointerCancel: onPanelPointerCancel,
              onLostPointerCapture: onPanelPointerCancel
            }))
          );
        }
        return h(
          "button",
          {
            type: "button",
            ref: ballButton,
            className: "rd-ball",
            title: PANEL_LABEL,
            "aria-label": PANEL_LABEL,
            style: { left: `${ball.x}px`, top: `${ball.y}px` },
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel,
            onLostPointerCapture: onPointerCancel,
            onClick: onBallClick
          },
          h(BallMark, {}),
          runningCount > 0 ? badgeElementOf(ball, badgeTextOf(runningCount)) : null
        );
      }
      function clampSize(rect) {
        const maxWidth = Math.max(0, window.innerWidth);
        const maxHeight = Math.max(0, window.innerHeight);
        const width = Math.min(Math.max(PANEL_MIN_WIDTH, rect.width), maxWidth);
        const height = Math.min(Math.max(PANEL_MIN_HEIGHT, rect.height), maxHeight);
        return { ...rect, width, height };
      }
      function clampPosition(rect) {
        const left = Math.min(Math.max(0, rect.left), Math.max(0, window.innerWidth - rect.width));
        const top = Math.min(Math.max(0, rect.top), Math.max(0, window.innerHeight - rect.height));
        return { ...rect, left, top };
      }
      function fitPanelRect(rect) {
        return clampPosition(clampSize(rect));
      }
      function resizePanelAxis(position, size, delta, edge, limit, minimum) {
        if (edge === "end") {
          const available = Math.max(0, limit - position);
          return {
            position,
            size: Math.min(Math.max(size + delta, Math.min(minimum, available)), available)
          };
        }
        if (edge === "start") {
          const end = Math.min(position + size, limit);
          const next = Math.min(Math.max(size - delta, Math.min(minimum, end)), end);
          return { position: end - next, size: next };
        }
        return { position, size };
      }
      function resizePanelRect(origin, direction, dx, dy, viewport) {
        const axes = PANEL_RESIZE_HANDLES[direction];
        if (axes === void 0) return origin;
        const horizontal = resizePanelAxis(origin.left, origin.width, dx, axes.horizontal, viewport.width, PANEL_MIN_WIDTH);
        const vertical = resizePanelAxis(origin.top, origin.height, dy, axes.vertical, viewport.height, PANEL_MIN_HEIGHT);
        return { left: horizontal.position, top: vertical.position, width: horizontal.size, height: vertical.size };
      }
      function mergePanelGesture(remembered, origin, next) {
        const base = remembered ?? origin;
        return {
          left: next.left !== origin.left ? next.left : base.left,
          top: next.top !== origin.top ? next.top : base.top,
          width: next.width !== origin.width ? next.width : base.width,
          height: next.height !== origin.height ? next.height : base.height
        };
      }
      const SettingsSection = createSettingsSection({
        h,
        toolIcon,
        hooks: { useState, useEffect, useCallback, useRef },
        request: (path, init) => fetchJson(path, init),
        copyText: writeClipboard
      });
      const mountRoot = (bus) => {
        const body = globalThis.document?.body;
        if (!body) return () => {
        };
        for (const stale of body.querySelectorAll(`[${ROOT_ATTR}]`)) stale.remove();
        const host = body.ownerDocument.createElement("div");
        host.setAttribute(ROOT_ATTR, "");
        body.appendChild(host);
        let root = null;
        try {
          root = ReactDOMClient.createRoot(host);
        } catch {
          host.remove();
          return () => {
          };
        }
        root.render(h(RunDashboardRoot, { bus }));
        return () => {
          try {
            root.unmount();
          } catch {
          }
          host.remove();
        };
      };
      return {
        // workspaces 参与注入:它是同批挂载的 client 服务,不写进 inject 会拿到空 scope
        inject: ["slots", "sessions", "workspaces"],
        apply(ctx) {
          ensureStyle(globalThis.document);
          const bus = commonTools.setupCommonTools?.(ctx);
          pageGeneration += 1;
          disposeEditor();
          Object.assign(pageSession, emptyPageSession());
          const sessions = ctx.get("sessions") ?? null;
          const workspaces = ctx.get("workspaces") ?? null;
          pageSession.sessions = sessions;
          pageSession.workspaces = workspaces;
          const activation = /* @__PURE__ */ Symbol("run-dashboard uiWorkspace");
          if (typeof ctx.inject === "function") {
            ctx.inject(["uiWorkspace"], (navigationCtx) => {
              const uiWorkspace = navigationCtx.get("uiWorkspace") ?? null;
              pageSession.uiWorkspace = uiWorkspace;
              pageSession.uiWorkspaceActivation = activation;
              navigationCtx.effect(() => () => {
                if (pageSession.uiWorkspaceActivation !== activation) return;
                pageSession.uiWorkspace = null;
                pageSession.uiWorkspaceActivation = null;
              }, "run-dashboard ui workspace");
            });
          }
          const sessionList = sessions?.list;
          const stopSessionWatch = typeof sessionList?.subscribe === "function" ? sessionList.subscribe(() => {
            currentSessionId = mainSessionIdOf(sessionList.getSnapshot());
          }) : () => {
          };
          currentSessionId = mainSessionIdOf(sessionList?.getSnapshot?.());
          let disposeRoot = null;
          ctx.effect(() => {
            disposeRoot = mountRoot(bus);
            return () => {
              pageGeneration += 1;
              disposeEditor();
              disposeRoot?.();
              disposeRoot = null;
              globalThis.document?.getElementById(STYLE_ID2)?.remove();
            };
          }, "run-dashboard floating ball");
          ctx.effect(
            () => () => {
              stopSessionWatch();
            },
            "run-dashboard session watch"
          );
          ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register(
            { name: "settings.section", id: PANEL_ID, order: 60, label: () => PANEL_LABEL },
            () => h(SettingsSection)
          )), "run-dashboard settings section");
          ctx.effect(() => {
            ensureEditorStyle(globalThis.document);
            return () => removeEditorStyle(globalThis.document);
          }, "run-dashboard editor style");
        },
        // 配置编辑器半区:同一次自注册交出,面板打开编辑器时直接用这一份,不再有第二个 exports 子路径
        editor: client_editor_exports,
        // 纯函数给测试用:不碰 DOM,不需要挂载组件
        __testing: {
          // 真实悬浮根与面板:DOM 测试挂生产入口(点球展开),不再复刻布局
          RunDashboardRoot,
          Panel,
          pageSession,
          createSessionState,
          mainSessionIdOf,
          badgeTextOf,
          ballBadgeOf,
          // 行徽章:按状态取文字与配色,失败态仍是「已停止」
          badgeTextOfRun,
          badgeClassOfRun,
          failureTitleOf,
          clampSize,
          clampPosition,
          fitPanelRect,
          resizePanelRect,
          mergePanelGesture,
          defaultPanelRect,
          defaultBallPosition,
          LOG_WRAP_STORAGE_KEY,
          readLogWrap,
          writeLogWrap,
          PANEL_RECT_STORAGE_KEY,
          readPanelRect,
          writePanelRect,
          BALL_STORAGE_KEY,
          ballStorageOf,
          readBallPlacement,
          restoreBallPlacement,
          writeBallPlacement,
          clampBall,
          snapSideOf,
          snapBall,
          settleBall,
          refitBall,
          badgeSideOf,
          badgePlacementOf,
          splitDragOf,
          SPLITTER_HEIGHT,
          LIST_MIN_HEIGHT,
          LOG_MIN_HEIGHT,
          BALL_PHASE,
          ballOnResize,
          ballOnGesture,
          DRAG_CLICK_MS,
          BALL_SIZE,
          BALL_SNAP_THRESHOLD,
          VIEWPORT_MARGIN,
          BADGE_WIDTH,
          BADGE_WIDE_WIDTH,
          BADGE_HEIGHT,
          BADGE_INSET,
          BALL_BORDER,
          BADGE_TEXT_MIX,
          PANEL_MIN_WIDTH,
          PANEL_MIN_HEIGHT,
          BODY_MIN_HEIGHT,
          TARGET_TYPES,
          TARGET_FIELDS,
          TARGET_FIELD_LABELS,
          targetPayloadOf,
          SettingsSection,
          stripTrailingCr,
          mergeLogLines,
          nextStep,
          LOG_STEPS,
          // 日志区:显示判定、已清空态、瞬时提示、跟随规则
          LOG_DISPLAY,
          CONFIRMED_TERMINAL,
          TRANSIENT_MS,
          transientText,
          displayModeOf,
          logActionsVisibleOf,
          clearDisplayOf,
          nextClearedView,
          enterCleared,
          leaveCleared,
          pushTransient,
          pendingTransientOf,
          followOutput,
          captureLogAnchor,
          restoreLogAnchor,
          followOnScroll,
          followOnResize,
          startNoticeOf,
          loadingOf,
          displaysContent,
          atStartOf,
          visibleLogLinesOf,
          appendLogText,
          applyRunFrame,
          frameSourceOf,
          acceptsOnGlobal,
          GLOBAL_FRAME_KINDS,
          seqOrderOf,
          registerHole,
          matchHole,
          codeUnitSafeCut,
          // 面板标识与帧订阅
          PANEL_HEADER,
          PANEL_ID_VALUE,
          panelIdOf,
          frameStreamUrl,
          // 帧文本并入区间
          utf8BytesOf,
          rowsOfPage,
          joinByLine,
          betweenLines,
          // 断线恢复
          RECOVER,
          LOG_RECOVER_PAGE_LINES,
          LOG_RECOVER_MAX_PAGES,
          LOG_RECOVER_MAX_FAILURES,
          recoveryState,
          anchorOf,
          recoveryOnDisconnect,
          retryOutcomeOf,
          catchupReachesPage,
          catchupHoleOf,
          pickCatchupRows,
          catchupEndOf,
          recoverTriggerOf,
          recoveryCounts,
          recoveryAfterFailure,
          stageFrame,
          releaseStaged,
          // 缺口分隔条
          GAP_LEFT,
          GAP_RIGHT,
          gapBarsOf,
          holeBarsOf,
          mergeGapBars,
          gapBarsBeforeLine,
          gapBarsAtTail,
          headGapOf,
          tailGapOf
        }
      };
    }
  });
})();
