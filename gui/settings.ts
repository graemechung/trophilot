import type { WindowController } from "./controller.ts";
import type { BackupEntry, GlobalSettings } from "./model.ts";
import { refreshInterval } from "./store.ts";
import { sameRevision } from "./drafts.ts";
import { modeGate, modeSelector } from "./rules.ts";
import { activity } from "./activity.ts";
import { reason, tr } from "./copy.ts";
import { banner, button } from "./kit.ts";
import { note } from "./theme.ts";

function timestamp(ms: number) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "—";
}

export function globalRecovery(c: WindowController) {
  const method = c.state.uncertainMethod;
  const message = method === "launchPreset"
    ? tr(c, "Creation unconfirmed. Metadata alone cannot verify a launch. Manually check existing sessions. Writes remain blocked; do not launch again.",
      "创建未确认。仅凭元数据无法验证会话创建，请手动核对现有会话。写入仍被阻止，请勿重复创建。")
    : method === "backupRestore"
      ? tr(c, "Restore unconfirmed. Backup metadata alone cannot prove both files were restored. For a dual backup, manually verify the Trophilot and Slim files. Do not retry.",
        "恢复未确认。仅凭备份元数据无法证明两个文件都已恢复。对于双文件备份，请手动核对 Trophilot 和 Slim 文件，切勿重试。")
      : tr(c, "Write unconfirmed. Reconcile checks saved state without retrying. Writes stay blocked until verified.",
        "写入未确认。核对只读取已保存状态，不会重试。验证前写入仍被阻止。");
  return c.ui.col({ gap: 5 }, [
    c.ui.text(message, { role: "alert", wrap: true }),
    button(c, "tp-global-reconcile", tr(c, "Reconcile", "核对状态"), () => c.reconcileGlobal()),
  ]);
}

function owned(c: WindowController, global: boolean) {
  return global ? c.state.scope?.server === "local" && !c.state.scope.sessionID
    : !!c.state.scope?.sessionID && c.state.snapshot?.tree.complete === true;
}

function backups(c: WindowController, global: boolean) {
  const { ui } = c;
  const { capabilities, backups, revisions } = c.state;
  const gate = capabilities?.backups;
  const dirty = c.hasDirtyDraftsForWorkspace();
  const canRestore = () => owned(c, global) && !c.hasDirtyDraftsForWorkspace() &&
    c.allowed("backupRestore") && backups === c.state.backups;
  async function restore(entry: BackupEntry) {
    if (!canRestore()) return;
    const commit = c.guard(() => {
      if (!canRestore()) return;
      if (global) void c.globalBackupRestore(entry.id, revisions);
      else void c.write("backupRestore", { backupID: entry.id }, revisions);
    });
    if ((await c.ctx.services.Dialog.ConfirmAsync({
      title: tr(c, "Restore server configuration?", "恢复服务器配置？"),
      body: `${entry.target} · ${timestamp(entry.createdAt)} · ${entry.revision}\n${tr(c,
        "Backup metadata only (target, timestamp, revision). No inline file diff is available. This replaces the current configuration.",
        "仅提供备份元数据（目标、时间、版本），无法显示文件差异。这将替换当前配置。")}`,
      destructive: true,
    }).catch(() => false)) === true) commit();
  }
  return ui.settingsList({ title: tr(c, "Backups · Server/workspace", "备份 · 服务器/工作区") }, [
    ui.settingsRow({ id: "backups", title: tr(c, "Snapshots", "快照"),
      description: !gate?.available ? reason(c, gate?.reason ?? "BACKUP_UNAVAILABLE")
        : dirty ? tr(c, "Save or discard all drafts before restoring.", "请先保存或放弃所有草稿。") : undefined },
      button(c, "tp-backup-load", tr(c, "List backups", "列出备份"), () => {
        if (!c.state.capabilities?.backups.available) return;
        if (global) void c.globalBackupSnapshot();
        else void c.read("backupSnapshot", {});
      }, !gate?.available)),
    ...(backups?.entries ?? []).map((entry, i) => ui.settingsRow({
      id: `backup-${i}`, key: entry.id, title: `${entry.target} · ${timestamp(entry.createdAt)}`, description: entry.revision,
    }, button(c, i ? `tp-backup-restore-${i}` : "tp-backup-restore", tr(c, "Restore", "恢复"),
      () => restore(entry), !canRestore()))),
  ]);
}

function preferences(c: WindowController) {
  const { ui } = c;
  const { uiPrefs, generation } = c.state;
  const t = (en: string, zh: string) => tr(c, en, zh);
  // These are application preferences, not scoped RPCs. They work without a routed server.
  function select<T extends string>(key: string, value: T, values: readonly T[], labels: string[], change: (v: T) => void) {
    return ui.select({ key, value, options: values.map((value, i) => ({ value, label: labels[i] })),
      onChange: (e) => {
        const v = values.find((v) => v === e.value);
        if (v && c.state.generation === generation) change(v);
      } });
  }
  const interval = refreshInterval(uiPrefs.refreshIntervalMs);
  return ui.settingsList({ title: t("Interface · Application", "界面 · 应用") }, [
    ui.settingsRow({ id: "indicator", title: t("Indicator placement", "指示器位置") },
      select("tp-placement", uiPrefs.placement, ["header", "composer", "titlebar", "hidden"] as const,
        [t("Header", "页眉"), t("Composer", "输入框"), t("Titlebar", "标题栏"), t("Hidden", "隐藏")],
        (placement) => c.patch({ uiPrefs: { ...c.state.uiPrefs, placement } }))),
    ui.settingsRow({ id: "language", title: t("Language", "语言") },
      select("tp-language", uiPrefs.language, ["auto", "en", "zh-Hans"] as const, [t("System", "跟随系统"), "English", "简体中文"],
        (language) => c.patch({ uiPrefs: { ...c.state.uiPrefs, language } }))),
    ui.settingsRow({ id: "refresh", title: t("Refresh interval", "刷新间隔"), description: `${interval / 1000} s` },
      ui.slider({ key: "tp-refresh-interval", min: 5, max: 300, step: 5, value: interval / 1000,
        onChange: ({ numberValue }) => {
          if (c.state.generation === generation && numberValue !== undefined && Number.isFinite(numberValue))
            c.patch({ uiPrefs: { ...c.state.uiPrefs, refreshIntervalMs: refreshInterval(numberValue * 1000) } });
        } })),
  ]);
}

function serverSettings(c: WindowController, value: GlobalSettings, global: boolean) {
  const { ui } = c;
  const { drafts, bases, revisions, capabilities, summary, conflictState } = c.state;
  const t = (en: string, zh: string) => tr(c, en, zh);
  const gate = capabilities?.globalSettingsWrite;
  const conflict = conflictState === "settings" || (!!bases.settings && !!revisions && !sameRevision(bases.settings, revisions));
  const unsupported = () => !modeGate(c, value.orchestratorMode)?.available;
  const disabled = !owned(c, global) || !c.allowed("settingsSave") || conflict || summary?.health.syncState === "recovery-required";
  const current = () => owned(c, global) && c.state.drafts.settings === drafts.settings && c.allowed("settingsSave") &&
    c.state.summary?.health.syncState !== "recovery-required";
  function edit(patch: Partial<GlobalSettings>) {
    if (!disabled && current()) c.draft({ kind: "settings", value: { ...value, ...patch } });
  }
  function toggle(key: string, name: "autoDefault" | "handoffCompression") {
    return ui.switch({ key, disabled, checked: value[name], onChange: c.guard(({ checked }: UiEvent) => {
      if (typeof checked === "boolean") edit({ [name]: checked });
    }) });
  }
  const min = 5, max = 300;
  const timeout = value.handoffTimeoutMs / 1000;
  const invalid = timeout < min || timeout > max;
  return ui.col({ gap: 6 }, [
    ui.settingsList({ title: t("Defaults · Server/global", "默认值 · 服务器/全局") }, [
      ui.settingsRow({ id: "auto", title: t("Global Auto", "全局自动"),
        description: t("Default only. Does not toggle this tree’s Auto.", "仅设置默认值，不更改当前会话树的自动开关。") }, toggle("tp-global-auto", "autoDefault")),
      ui.settingsRow({ id: "mode", title: t("Default orchestrator mode", "默认协调器模式") },
        modeSelector(c, "tp-default-mode", value.orchestratorMode, (mode) => mode && edit({ orchestratorMode: mode }), undefined, disabled)),
    ]),
    ui.settingsList({ title: t("Handoff · Server/global", "交接 · 服务器/全局") }, [
      ui.settingsRow({ id: "timeout", title: `${t("Step-boundary timeout", "步骤边界超时")} · ${timeout} s`,
        description: t(`${min}–${max} s. Timeout never interrupts an active tool.`, `${min}–${max} 秒。超时不会中断正在运行的工具。`) },
        ui.slider({ key: "tp-handoff-timeout", min, max, step: 1, disabled, value: Math.min(max, Math.max(min, timeout)),
          onChange: c.guard(({ numberValue }: UiEvent) => {
            if (numberValue !== undefined && Number.isInteger(numberValue) && numberValue >= min && numberValue <= max)
              edit({ handoffTimeoutMs: numberValue * 1000 });
          }) })),
      ui.settingsRow({ id: "compression", title: t("Handoff compression", "交接压缩") }, toggle("tp-handoff-compression", "handoffCompression")),
    ]),
    !gate?.available && ui.text(reason(c, gate?.reason ?? "HOST_UNSUPPORTED"), note),
    unsupported() && ui.text(t("The selected mode is unavailable. Choose another default mode before saving.",
      "所选模式不可用。保存前请选择其他默认模式。"), { role: "alert", wrap: true }),
    conflict && ui.text(t("Settings changed elsewhere. Draft kept.", "设置已在其他位置更改，已保留草稿。"), { role: "alert" }),
    button(c, "tp-settings-save", t("Save server settings", "保存服务器设置"), () => {
      if (!current() || !drafts.settings || unsupported()) return;
      if (global) void c.globalSettingsSave(value, revisions);
      else void c.write("settingsSave", { value }, revisions);
    }, disabled || !drafts.settings || invalid || unsupported()),
    drafts.settings && button(c, "tp-settings-discard", t("Discard draft", "放弃草稿"), () => {
      if (c.state.drafts.settings === drafts.settings) c.discard("settings");
    }, !!c.state.pendingWrite),
  ]);
}

export function settings(c: WindowController, global: boolean): UiNode {
  if (global) c = c.global();
  const { ui } = c;
  const { scope, generation, summary, capabilities, revisions, drafts, editor } = c.state;
  const t = (en: string, zh: string) => tr(c, en, zh);
  const available = c.current(generation) && (global ? owned(c, true) : !!scope?.sessionID);
  const value = drafts.settings?.value ?? editor?.settings;
  const health = summary?.health;
  const sync = health?.syncState ?? "unknown";
  return ui.col({ gap: 10, ...(global && { scrollY: true, h: "full" as const }) }, [
    global && available && (c.state.uncertain ? globalRecovery(c) : banner(c)),
    global && available && button(c, "tp-global-refresh", t("Refresh server settings", "刷新服务器设置"),
      () => Promise.all([c.globalCapabilities(), c.globalEditorRead()]), !!c.state.pendingWrite),
    !available && ui.text(t("Open a verified local workspace for server settings.", "请打开已验证的本地工作区以使用服务器设置。"), note),
    available && (value ? serverSettings(c, value, global) : ui.text(reason(c, "CONFIG_UNAVAILABLE"), note)),
    preferences(c),
    available && ui.settingsList({ title: t("Routing health & configuration · Server/workspace", "路由健康与配置 · 服务器/工作区") }, [
      ui.settingsRow({ id: "sync", title: t("Configuration sync", "配置同步"),
        description: `Slim · ${revisions?.slim ?? "—"}\nTrophilot · ${revisions?.trophilot ?? "—"}` },
        ui.text(sync, { key: "tp-config-sync", wrap: true, color: sync === "synced" ? "status-success" : "status-warning" })),
      ui.settingsRow({ id: "quota", title: t("Quota freshness", "额度时效"), description: health?.quota ?? "unknown" }),
      ui.settingsRow({ id: "health", title: t("Configuration · Rules", "配置 · 规则"), description: `${health?.configuration ?? "unknown"} · ${health?.rules ?? "unknown"}` }),
      ...Object.entries(capabilities ?? {}).map(([name, gate]) => ui.settingsRow({ id: name, title: name,
        description: gate.available ? t("Available", "可用") : reason(c, gate.reason) })),
    ]),
    available && backups(c, global),
    !global && available && activity(c),
    ui.settingsList({ title: t("About", "关于") }, [
      ui.settingsRow({ id: "version", title: "Trophilot · 0.0.0", description: "Rune · 1.22" }),
    ]),
  ]);
}
