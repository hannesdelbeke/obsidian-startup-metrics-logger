import {
    App,
    ButtonComponent,
    Notice,
    Platform,
    Plugin,
    PluginSettingTab,
    Setting,
    SliderComponent,
    TextComponent,
    TFile,
    ToggleComponent
} from "obsidian";

interface PluginTimingData {
    id: string;
    name: string;
    version: string;
    author?: string;
    loadTimeMs: number;
    percentageOfPluginsTime?: number;
    isSlow?: boolean;
    source: "native_notice" | "interception" | "benchmark";
}

interface StartupMetricsReport {
    schema_version: string;
    timestamp: string;
    environment: {
        platform: string;
        os: string;
        obsidian_version: string;
        is_mobile: boolean;
    };
    vault: {
        name: string;
        total_plugins_installed: number;
        total_plugins_enabled: number;
    };
    timings: {
        total_app_startup_ms: number;
        time_to_layout_ready_ms: number;
        plugins_combined_load_ms: number;
        core_overhead_estimate_ms: number;
    };
    plugins: PluginTimingData[];
    ai_analysis: {
        status: "optimal" | "warning" | "critical";
        headline: string;
        slow_plugins: string[];
        recommendations: string[];
    };
}

interface StartupMetricsSettings {
    enableAutoLogOnStartup: boolean;
    autoPrioritizeLoadOrder: boolean;
    enableJsonLog: boolean;
    enableMarkdownLog: boolean;
    enableJsonlHistory: boolean;
    jsonLogPath: string;
    markdownLogPath: string;
    historyLogPath: string;
    slowPluginThresholdMs: number;
    autoDismissNotice: boolean;
    autoDismissDelaySeconds: number;
    notifyOnSlowPlugins: boolean;
}

const DEFAULT_SETTINGS: StartupMetricsSettings = {
    enableAutoLogOnStartup: true,
    autoPrioritizeLoadOrder: true,
    enableJsonLog: true,
    enableMarkdownLog: true,
    enableJsonlHistory: true,
    jsonLogPath: "startup-metrics.json",
    markdownLogPath: "startup-metrics.md",
    historyLogPath: "startup-history.jsonl",
    slowPluginThresholdMs: 50,
    autoDismissNotice: false,
    autoDismissDelaySeconds: 5,
    notifyOnSlowPlugins: true,
};

interface PluginManifestInfo {
    id: string;
    name?: string;
    version?: string;
    author?: string;
    description?: string;
}

interface PluginManagerApi {
    manifests?: Record<string, PluginManifestInfo>;
    enabledPlugins?: Set<string>;
    plugins?: Record<string, unknown>;
    loadPlugin?(id: string): Promise<unknown>;
    disablePlugin?(id: string): Promise<void>;
    enablePlugin?(id: string): Promise<void>;
}

interface AppWithPlugins extends App {
    plugins?: PluginManagerApi;
}

export default class StartupMetricsPlugin extends Plugin {
    settings: StartupMetricsSettings = DEFAULT_SETTINGS;
    private startupTimeOrigin: number = 0;
    private layoutReadyTimestamp: number = 0;
    private capturedPluginTimings: Map<string, PluginTimingData> = new Map();
    private noticeObserver: MutationObserver | null = null;
    private nativeDebugNoticeDetected: boolean = false;
    private originalLoadPlugin: ((id: string) => Promise<unknown>) | null = null;

    async onload(): Promise<void> {
        this.startupTimeOrigin = performance.timeOrigin || Date.now();
        await this.loadSettings();

        // 1. Hook into internal plugin loader to time subsequent plugin loads
        this.hookPluginLoader();

        // 2. Ensure this plugin is at index 0 of community-plugins.json for future boots
        if (this.settings.autoPrioritizeLoadOrder) {
            await this.ensureFirstInLoadOrder();
        }

        // 3. Observe DOM notices to capture native "Debug startup time" notice if present
        this.setupNoticeObserver();

        // 4. Register onLayoutReady to record startup completion and write logs
        this.app.workspace.onLayoutReady(() => {
            this.layoutReadyTimestamp = performance.now();
            
            window.setTimeout((): void => {
                void this.processStartupMetrics();
            }, 1200);
        });

        // 5. Register commands
        this.addCommand({
            id: "log-startup-metrics-now",
            name: "Log current startup metrics to file",
            callback: async (): Promise<void> => {
                await this.processStartupMetrics(true);
                new Notice("Startup metrics written to logs!");
            }
        });

        this.addCommand({
            id: "benchmark-all-plugins",
            name: "Run full plugin benchmark (measure load times)",
            callback: async (): Promise<void> => {
                await this.runFullBenchmark();
            }
        });

        this.addCommand({
            id: "open-markdown-report",
            name: "Open latest startup metrics report (Markdown)",
            callback: async (): Promise<void> => {
                await this.openLogFile(this.settings.markdownLogPath);
            }
        });

        this.addCommand({
            id: "copy-ai-diagnostic-summary",
            name: "Copy AI diagnostic summary to clipboard",
            callback: async (): Promise<void> => {
                const report = this.generateMetricsReport();
                const aiSummary = this.generateAiDiagnosticPrompt(report);
                await navigator.clipboard.writeText(aiSummary);
                new Notice("AI diagnostic prompt copied to clipboard!");
            }
        });

        // 6. Add Settings Tab
        this.addSettingTab(new StartupMetricsSettingTab(this.app, this));
    }

    onunload(): void {
        if (this.noticeObserver) {
            this.noticeObserver.disconnect();
            this.noticeObserver = null;
        }
        this.unhookPluginLoader();
    }

    async loadSettings(): Promise<void> {
        const data = (await this.loadData()) as Partial<StartupMetricsSettings> | null;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    }

    async saveSettings(): Promise<void> {
        await this.saveData(this.settings);
    }

    public async ensureFirstInLoadOrder(): Promise<void> {
        try {
            const configDir = this.app.vault.configDir;
            const cpPath = `${configDir}/community-plugins.json`;
            const adapter = this.app.vault.adapter;
            if (await adapter.exists(cpPath)) {
                const raw = await adapter.read(cpPath);
                const parsed: unknown = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    const plugins = parsed.filter((item): item is string => typeof item === "string");
                    if (plugins.length > 0 && plugins[0] !== this.manifest.id) {
                        const filtered = plugins.filter((id: string) => id !== this.manifest.id);
                        filtered.unshift(this.manifest.id);
                        await adapter.write(cpPath, JSON.stringify(filtered, null, 2));
                    }
                }
            }
        } catch (err) {
            console.error("[Startup Metrics Logger] Error maintaining first position in load order:", err);
        }
    }

    private getExtendedApp(): AppWithPlugins {
        return this.app as AppWithPlugins;
    }

    private hookPluginLoader(): void {
        const extendedApp = this.getExtendedApp();
        const pluginsObj = extendedApp.plugins;
        if (!pluginsObj || typeof pluginsObj.loadPlugin !== "function") return;

        this.originalLoadPlugin = pluginsObj.loadPlugin.bind(pluginsObj);
        const originalFn = this.originalLoadPlugin;

        pluginsObj.loadPlugin = async (id: string): Promise<unknown> => {
            const start = performance.now();
            try {
                return await originalFn(id);
            } finally {
                const duration = performance.now() - start;
                const manifest = pluginsObj.manifests?.[id];
                this.capturedPluginTimings.set(id, {
                    id,
                    name: manifest?.name ?? id,
                    version: manifest?.version ?? "unknown",
                    author: manifest?.author ?? "",
                    loadTimeMs: Math.round(duration * 100) / 100,
                    source: "interception"
                });
            }
        };
    }

    private unhookPluginLoader(): void {
        const extendedApp = this.getExtendedApp();
        const pluginsObj = extendedApp.plugins;
        if (pluginsObj && this.originalLoadPlugin && pluginsObj.loadPlugin) {
            pluginsObj.loadPlugin = this.originalLoadPlugin;
            this.originalLoadPlugin = null;
        }
    }

    private setupNoticeObserver(): void {
        const parseNoticeText = (text: string, noticeEl?: HTMLElement): void => {
            if (!text) return;
            const lower = text.toLowerCase();
            if (lower.includes("startup time") || lower.includes("community plugins") || (text.includes("ms") && text.includes("\n"))) {
                this.nativeDebugNoticeDetected = true;
                const lines = text.split("\n");
                const extendedApp = this.getExtendedApp();
                const manifests = extendedApp.plugins?.manifests ?? {};

                for (const line of lines) {
                    const match = line.match(/^\s*([^:\d][^:]*?)\s*:\s*([\d.]+)\s*ms/i);
                    if (match) {
                        const rawName = match[1].trim();
                        const timeMs = parseFloat(match[2]);
                        if (rawName.toLowerCase() === "total" || isNaN(timeMs)) continue;

                        let matchedId = rawName;
                        let matchedName = rawName;
                        let version = "unknown";
                        let author = "";

                        for (const [id, m] of Object.entries(manifests)) {
                            if (id.toLowerCase() === rawName.toLowerCase() || (m.name && m.name.toLowerCase() === rawName.toLowerCase())) {
                                matchedId = id;
                                matchedName = m.name || id;
                                version = m.version || "unknown";
                                author = m.author || "";
                                break;
                            }
                        }

                        this.capturedPluginTimings.set(matchedId, {
                            id: matchedId,
                            name: matchedName,
                            version,
                            author,
                            loadTimeMs: timeMs,
                            source: "native_notice"
                        });
                    }
                }

                if (this.settings.autoDismissNotice && noticeEl) {
                    window.setTimeout((): void => {
                        noticeEl.remove();
                    }, (this.settings.autoDismissDelaySeconds || 5) * 1000);
                }
            }
        };

        const existingNotices = document.getElementsByClassName("notice");
        for (let i = 0; i < existingNotices.length; i++) {
            const item = existingNotices.item(i);
            if (item && item.nodeType === Node.ELEMENT_NODE) {
                const el = item as HTMLElement;
                parseNoticeText(el.textContent || "", el);
            }
        }

        this.noticeObserver = new MutationObserver((mutations: MutationRecord[]): void => {
            for (const mutation of mutations) {
                mutation.addedNodes.forEach((node: Node): void => {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        const el = node as HTMLElement;
                        if (el.classList?.contains("notice")) {
                            parseNoticeText(el.textContent || "", el);
                        } else {
                            const subNotices = el.getElementsByClassName?.("notice");
                            if (subNotices) {
                                for (let j = 0; j < subNotices.length; j++) {
                                    const subEl = subNotices.item(j) as HTMLElement | null;
                                    if (subEl) {
                                        parseNoticeText(subEl.textContent || "", subEl);
                                    }
                                }
                            }
                        }
                    }
                });
            }
        });

        const target = document.body;
        if (target) {
            this.noticeObserver.observe(target, { childList: true, subtree: true });
        }
    }

    public async processStartupMetrics(force: boolean = false): Promise<void> {
        if (!this.settings.enableAutoLogOnStartup && !force) {
            return;
        }

        const report = this.generateMetricsReport();

        // 1. Write JSON
        if (this.settings.enableJsonLog) {
            await this.writeVaultFile(this.settings.jsonLogPath, JSON.stringify(report, null, 2));
        }

        // 2. Write Markdown
        if (this.settings.enableMarkdownLog) {
            const mdContent = this.generateMarkdownReport(report);
            await this.writeVaultFile(this.settings.markdownLogPath, mdContent);
        }

        // 3. Append to JSONL history
        if (this.settings.enableJsonlHistory) {
            const historyLine = JSON.stringify({
                timestamp: report.timestamp,
                total_app_startup_ms: report.timings.total_app_startup_ms,
                time_to_layout_ready_ms: report.timings.time_to_layout_ready_ms,
                plugins_combined_load_ms: report.timings.plugins_combined_load_ms,
                enabled_plugins_count: report.vault.total_plugins_enabled,
                slow_plugins_count: report.ai_analysis.slow_plugins.length,
                slowest_plugin: report.plugins[0] ? { id: report.plugins[0].id, ms: report.plugins[0].loadTimeMs } : null
            }) + "\n";
            await this.appendVaultFile(this.settings.historyLogPath, historyLine);
        }

        if (this.settings.notifyOnSlowPlugins && report.ai_analysis.slow_plugins.length > 0) {
            new Notice(`[Startup Metrics] ${report.ai_analysis.slow_plugins.length} slow plugin(s) detected. Total startup: ${report.timings.time_to_layout_ready_ms}ms`, 6000);
        }
    }

    public generateMetricsReport(): StartupMetricsReport {
        const extendedApp = this.getExtendedApp();
        const manifests = extendedApp.plugins?.manifests ?? {};
        const enabledPluginsSet: Set<string> = extendedApp.plugins?.enabledPlugins ?? new Set<string>();

        const pluginsList: PluginTimingData[] = [];
        let combinedPluginsMs = 0;

        for (const id of enabledPluginsSet) {
            const manifest = manifests[id];
            const captured = this.capturedPluginTimings.get(id);
            const loadMs = captured ? captured.loadTimeMs : 0;
            combinedPluginsMs += loadMs;

            pluginsList.push({
                id,
                name: manifest?.name ?? id,
                version: manifest?.version ?? "unknown",
                author: manifest?.author ?? "",
                loadTimeMs: loadMs,
                source: captured ? captured.source : "interception"
            });
        }

        pluginsList.sort((a, b) => b.loadTimeMs - a.loadTimeMs);

        const slowPlugins: string[] = [];
        for (const p of pluginsList) {
            p.percentageOfPluginsTime = combinedPluginsMs > 0 ? Math.round((p.loadTimeMs / combinedPluginsMs) * 1000) / 10 : 0;
            p.isSlow = p.loadTimeMs >= this.settings.slowPluginThresholdMs;
            if (p.isSlow) {
                slowPlugins.push(p.id);
            }
        }

        const layoutReadyMs = Math.round((this.layoutReadyTimestamp || performance.now()) * 10) / 10;
        const totalAppStartupMs = Math.round(performance.now() * 10) / 10;
        const coreOverheadMs = Math.max(0, Math.round((layoutReadyMs - combinedPluginsMs) * 10) / 10);

        let status: "optimal" | "warning" | "critical" = "optimal";
        if (slowPlugins.length >= 4 || combinedPluginsMs > 2000) {
            status = "critical";
        } else if (slowPlugins.length > 0 || combinedPluginsMs > 800) {
            status = "warning";
        }

        const recommendations: string[] = [];
        if (slowPlugins.length > 0) {
            const topSlow = pluginsList.slice(0, 3).filter(p => p.loadTimeMs > 0);
            recommendations.push(`Top bottleneck plugins: ${topSlow.map(p => `${p.name} (${p.loadTimeMs}ms)`).join(", ")}.`);
            recommendations.push("Consider using a Lazy Loader or Plugin Groups to defer non-essential plugins after startup.");
        }
        if (!this.nativeDebugNoticeDetected && combinedPluginsMs === 0) {
            recommendations.push("Enable 'Debug startup time' in Community Plugins settings or ensure Startup Metrics Logger is first in load order.");
        }
        if (pluginsList.length > 30) {
            recommendations.push(`You have ${pluginsList.length} enabled plugins. Disabling unused plugins will significantly speed up initialization.`);
        }
        if (recommendations.length === 0) {
            recommendations.push("Vault startup is fast and well-optimized!");
        }

        const headline = slowPlugins.length > 0
            ? `${slowPlugins.length} slow plugin(s) account for ${combinedPluginsMs}ms of startup delay.`
            : `Vault started in ${layoutReadyMs}ms with ${pluginsList.length} active plugins.`;

        const osName = Platform.isWin ? "Windows" : Platform.isMacOS ? "macOS" : Platform.isLinux ? "Linux" : Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : "Unknown";

        return {
            schema_version: "1.0.0",
            timestamp: new Date().toISOString(),
            environment: {
                platform: Platform.isDesktop ? "desktop" : "mobile",
                os: osName,
                obsidian_version: "Obsidian",
                is_mobile: Platform.isMobile
            },
            vault: {
                name: this.app.vault.getName(),
                total_plugins_installed: Object.keys(manifests).length,
                total_plugins_enabled: enabledPluginsSet.size
            },
            timings: {
                total_app_startup_ms: totalAppStartupMs,
                time_to_layout_ready_ms: layoutReadyMs,
                plugins_combined_load_ms: Math.round(combinedPluginsMs * 10) / 10,
                core_overhead_estimate_ms: coreOverheadMs
            },
            plugins: pluginsList,
            ai_analysis: {
                status,
                headline,
                slow_plugins: slowPlugins,
                recommendations
            }
        };
    }

    public generateMarkdownReport(report: StartupMetricsReport): string {
        const getBar = (pct: number): string => {
            const totalBlocks = 10;
            const filled = Math.min(totalBlocks, Math.max(0, Math.round((pct / 100) * totalBlocks)));
            return "█".repeat(filled) + "░".repeat(totalBlocks - filled);
        };

        const rows = report.plugins.map((p, idx) => {
            const slowBadge = p.isSlow ? "🔴 **SLOW**" : "🟢 OK";
            const bar = getBar(p.percentageOfPluginsTime || 0);
            return `| ${idx + 1} | **${p.name}** (\`${p.id}\`) | \`${p.version}\` | **${p.loadTimeMs} ms** | \`${bar}\` ${p.percentageOfPluginsTime}% | ${slowBadge} |`;
        }).join("\n");

        return `# ⏱️ Startup Metrics & Performance Report

> [!TIP] AI Assistant Context
> This file is generated automatically by **Startup Metrics Logger**.
> Use this structured telemetry to analyze launch latency, diagnose slow plugins, and recommend optimization steps.

- **Timestamp:** \`${report.timestamp}\`
- **Vault:** \`${report.vault.name}\`
- **Platform:** \`${report.environment.platform} (${report.environment.os})\`
- **Total Enabled Plugins:** \`${report.vault.total_plugins_enabled}\` / \`${report.vault.total_plugins_installed} installed\`

---

## 📊 Startup Overview

| Metric | Duration | Description |
| :--- | :--- | :--- |
| 🚀 **Time to Layout Ready** | **\`${report.timings.time_to_layout_ready_ms} ms\`** | Time from process start until workspace is fully responsive |
| 🔌 **Total Plugin Load Time** | **\`${report.timings.plugins_combined_load_ms} ms\`** | Cumulative time spent initializing active community plugins |
| ⚡ **Core & Indexing Overhead** | **\`${report.timings.core_overhead_estimate_ms} ms\`** | Estimated core engine & workspace restoration time |
| 🕒 **Total Startup Duration** | **\`${report.timings.total_app_startup_ms} ms\`** | Total elapsed time to full stability |

---

## 🤖 AI Diagnostic Insights

- **Status:** **\`${report.ai_analysis.status.toUpperCase()}\`**
- **Summary:** ${report.ai_analysis.headline}

### Actionable Recommendations
${report.ai_analysis.recommendations.map(r => `- ${r}`).join("\n")}

---

## 🧩 Plugin Load Time Breakdown

| # | Plugin Name | Version | Load Time | Share of Plugins | Status |
| :- | :--- | :--- | :--- | :--- | :-: |
${rows || "| - | *No enabled community plugins detected* | - | 0 ms | - | - |"}

---
*Generated by [Startup Metrics Logger](https://github.com/hannesdelbeke/obsidian-startup-metrics-logger)*
`;
    }

    public generateAiDiagnosticPrompt(report: StartupMetricsReport): string {
        return `### Vault Startup Performance Diagnostic Data
Timestamp: ${report.timestamp}
Vault: ${report.vault.name} (${report.environment.platform} - ${report.environment.os})
Time to Layout Ready: ${report.timings.time_to_layout_ready_ms}ms
Total Plugin Load Time: ${report.timings.plugins_combined_load_ms}ms
Enabled Plugins Count: ${report.vault.total_plugins_enabled}

Slow Plugins (> ${this.settings.slowPluginThresholdMs}ms):
${report.plugins.filter(p => p.isSlow).map(p => `- ${p.name} (${p.id}): ${p.loadTimeMs}ms (${p.percentageOfPluginsTime}%)`).join("\n") || "- None"}

Full Breakdown:
${JSON.stringify(report.plugins.map(p => ({ id: p.id, name: p.name, ms: p.loadTimeMs, pct: p.percentageOfPluginsTime })), null, 2)}

AI Instructions: Please analyze this startup breakdown and recommend specific performance optimizations.`;
    }

    public async runFullBenchmark(): Promise<void> {
        const extendedApp = this.getExtendedApp();
        const pluginsObj = extendedApp.plugins;
        if (!pluginsObj) {
            new Notice("Plugin manager not accessible.");
            return;
        }

        const enabledPlugins = Array.from(pluginsObj.enabledPlugins || []);
        if (enabledPlugins.length === 0) {
            new Notice("No enabled community plugins to benchmark.");
            return;
        }

        new Notice(`Starting benchmark of ${enabledPlugins.length} plugins. Please wait...`, 5000);

        for (let i = 0; i < enabledPlugins.length; i++) {
            const pluginId = enabledPlugins[i];
            const manifest = pluginsObj.manifests?.[pluginId];
            const pluginName = manifest?.name ?? pluginId;

            if (pluginId === this.manifest.id) {
                continue;
            }

            try {
                if (typeof pluginsObj.disablePlugin === "function") {
                    await pluginsObj.disablePlugin(pluginId);
                }

                await new Promise(r => window.setTimeout(r, 40));

                const t0 = performance.now();
                if (typeof pluginsObj.enablePlugin === "function") {
                    await pluginsObj.enablePlugin(pluginId);
                }
                const t1 = performance.now();
                const loadDuration = Math.round((t1 - t0) * 100) / 100;

                this.capturedPluginTimings.set(pluginId, {
                    id: pluginId,
                    name: pluginName,
                    version: manifest?.version ?? "unknown",
                    author: manifest?.author ?? "",
                    loadTimeMs: loadDuration,
                    source: "benchmark"
                });
            } catch (err) {
                console.error(`Error benchmarking plugin ${pluginId}:`, err);
            }
        }

        await this.processStartupMetrics(true);
        new Notice(`Benchmark completed! Evaluated ${enabledPlugins.length} plugins. Check startup-metrics.md for results.`, 6000);
    }

    private async writeVaultFile(relativePath: string, content: string): Promise<void> {
        try {
            const adapter = this.app.vault.adapter;
            const exists = await adapter.exists(relativePath);
            if (exists) {
                await adapter.write(relativePath, content);
            } else {
                const normalized = relativePath.replace(/\\/g, "/");
                const lastSlash = normalized.lastIndexOf("/");
                if (lastSlash !== -1) {
                    const dir = normalized.substring(0, lastSlash);
                    if (!(await adapter.exists(dir))) {
                        await this.app.vault.createFolder(dir);
                    }
                }
                await adapter.write(relativePath, content);
            }
        } catch (err) {
            console.error(`Failed to write file ${relativePath}:`, err);
        }
    }

    private async appendVaultFile(relativePath: string, content: string): Promise<void> {
        try {
            const adapter = this.app.vault.adapter;
            const exists = await adapter.exists(relativePath);
            if (exists) {
                const existing = await adapter.read(relativePath);
                await adapter.write(relativePath, existing + content);
            } else {
                await this.writeVaultFile(relativePath, content);
            }
        } catch (err) {
            console.error(`Failed to append file ${relativePath}:`, err);
        }
    }

    public async openLogFile(relativePath: string): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(relativePath);
        if (file instanceof TFile) {
            const leaf = this.app.workspace.getLeaf(false);
            await leaf.openFile(file);
        } else {
            new Notice(`File '${relativePath}' does not exist yet. Running metrics capture...`);
            await this.processStartupMetrics(true);
            const created = this.app.vault.getAbstractFileByPath(relativePath);
            if (created instanceof TFile) {
                const leaf = this.app.workspace.getLeaf(false);
                await leaf.openFile(created);
            }
        }
    }
}

class StartupMetricsSettingTab extends PluginSettingTab {
    plugin: StartupMetricsPlugin;

    constructor(app: App, plugin: StartupMetricsPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        // Quick Benchmark Box
        const benchmarkBox = containerEl.createDiv({ cls: "startup-metrics-benchmark-box" });
        new Setting(benchmarkBox)
            .setName("Interactive Profiler")
            .setDesc("Measure individual plugin load times right now without restarting by running a live isolation benchmark.")
            .setHeading();

        new Setting(benchmarkBox)
            .setName("Run Live Plugin Benchmark")
            .setDesc("Sequentially re-initializes each plugin and accurately measures its cold initialization duration.")
            .addButton((btn: ButtonComponent): void => {
                btn.setButtonText("Run Benchmark Now");
                btn.setCta();
                btn.onClick(async (): Promise<void> => {
                    btn.setDisabled(true);
                    btn.setButtonText("Benchmarking...");
                    await this.plugin.runFullBenchmark();
                    btn.setDisabled(false);
                    btn.setButtonText("Run Benchmark Now");
                });
            });

        new Setting(benchmarkBox)
            .setName("Open Markdown Report")
            .setDesc("View the latest generated visual markdown performance report.")
            .addButton((btn: ButtonComponent): void => {
                btn.setButtonText("Open Report");
                btn.onClick(async (): Promise<void> => {
                    await this.plugin.openLogFile(this.plugin.settings.markdownLogPath);
                });
            });

        // Priority & Timing Settings
        new Setting(containerEl)
            .setName("Load Priority & Auto-Capture")
            .setHeading();

        new Setting(containerEl)
            .setName("Auto-Prioritize First In Load Order")
            .setDesc("Automatically keeps Startup Metrics Logger at the very top (index 0) of community-plugins.json so it always initializes first and can time all subsequent plugins.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.autoPrioritizeLoadOrder);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.autoPrioritizeLoadOrder = val;
                    if (val) {
                        await this.plugin.ensureFirstInLoadOrder();
                    }
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Auto-log on startup")
            .setDesc("Automatically record and write startup metrics whenever the application launches.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.enableAutoLogOnStartup);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.enableAutoLogOnStartup = val;
                    await this.plugin.saveSettings();
                });
            });

        // Logging Settings
        new Setting(containerEl)
            .setName("Log Files & Output Formats")
            .setHeading();

        new Setting(containerEl)
            .setName("Generate JSON Log (For AI & Automation)")
            .setDesc("Write structured, machine-readable JSON metrics.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.enableJsonLog);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.enableJsonLog = val;
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("JSON Log File Path")
            .setDesc("Relative path in vault where startup-metrics.json will be saved.")
            .addText((text: TextComponent): void => {
                text.setPlaceholder("startup-metrics.json");
                text.setValue(this.plugin.settings.jsonLogPath);
                text.onChange(async (val: string): Promise<void> => {
                    this.plugin.settings.jsonLogPath = val.trim() || "startup-metrics.json";
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Generate Markdown Report")
            .setDesc("Write a clean, readable Markdown table with status badges and AI diagnostic tips.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.enableMarkdownLog);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.enableMarkdownLog = val;
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Markdown Report File Path")
            .setDesc("Relative path in vault where startup-metrics.md will be saved.")
            .addText((text: TextComponent): void => {
                text.setPlaceholder("startup-metrics.md");
                text.setValue(this.plugin.settings.markdownLogPath);
                text.onChange(async (val: string): Promise<void> => {
                    this.plugin.settings.markdownLogPath = val.trim() || "startup-metrics.md";
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Append to JSONL History")
            .setDesc("Maintain an append-only historical log of all startups to track performance degradation over time.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.enableJsonlHistory);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.enableJsonlHistory = val;
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("JSONL History File Path")
            .setDesc("Relative path in vault where historical JSONL logs will be appended.")
            .addText((text: TextComponent): void => {
                text.setPlaceholder("startup-history.jsonl");
                text.setValue(this.plugin.settings.historyLogPath);
                text.onChange(async (val: string): Promise<void> => {
                    this.plugin.settings.historyLogPath = val.trim() || "startup-history.jsonl";
                    await this.plugin.saveSettings();
                });
            });

        // Diagnostic Thresholds
        new Setting(containerEl)
            .setName("Diagnostic Thresholds & Notices")
            .setHeading();

        new Setting(containerEl)
            .setName("Slow Plugin Threshold (ms)")
            .setDesc("Flag plugins that take longer than this threshold as slow bottlenecks.")
            .addSlider((slider: SliderComponent): void => {
                slider.setLimits(10, 500, 10);
                slider.setValue(this.plugin.settings.slowPluginThresholdMs);
                slider.onChange(async (val: number): Promise<void> => {
                    this.plugin.settings.slowPluginThresholdMs = val;
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Notify on slow plugins")
            .setDesc("Display an in-app notice on startup if slow plugins are detected.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.notifyOnSlowPlugins);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.notifyOnSlowPlugins = val;
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Auto-dismiss Debug Startup Notice")
            .setDesc("Automatically close native startup time notice popup after a delay.")
            .addToggle((toggle: ToggleComponent): void => {
                toggle.setValue(this.plugin.settings.autoDismissNotice);
                toggle.onChange(async (val: boolean): Promise<void> => {
                    this.plugin.settings.autoDismissNotice = val;
                    await this.plugin.saveSettings();
                });
            });

        new Setting(containerEl)
            .setName("Notice Dismiss Delay (seconds)")
            .setDesc("How many seconds to wait before dismissing the notice.")
            .addSlider((slider: SliderComponent): void => {
                slider.setLimits(1, 30, 1);
                slider.setValue(this.plugin.settings.autoDismissDelaySeconds);
                slider.onChange(async (val: number): Promise<void> => {
                    this.plugin.settings.autoDismissDelaySeconds = val;
                    await this.plugin.saveSettings();
                });
            });
    }
}
