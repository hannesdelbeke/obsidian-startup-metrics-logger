# ⏱️ Startup Metrics & Plugin Load Time Logger for Obsidian

A lightweight, dedicated Obsidian PKM plugin that measures Obsidian's launch performance, tracks the exact initialization time of every community plugin, and outputs **structured logs (JSON, Markdown, and JSONL)** specifically formatted for **AI consumption, automated performance monitoring, and vault optimization**.

---

## 🚀 Why This Plugin?

Obsidian already has a built-in *"Debug startup time"* option (`Settings > Community plugins > Debug startup time`), but:
- It only renders a temporary, transient UI popup notice on startup.
- It does **not** persist data to disk.
- It provides no historical logs or trend tracking.
- An AI assistant or external script cannot inspect or analyze it without a structured file in your vault.

**Startup Metrics Logger** solves this by:
1. **Capturing Obsidian's startup measurements** automatically.
2. **Hooking dynamic plugin loads & offering a live 1-click Benchmark Profiler**.
3. **Writing structured logs**:
   - `startup-metrics.json`: Rich machine-readable JSON designed for AI agents.
   - `startup-metrics.md`: Visual markdown summary with visual bars, tables, and AI diagnostic hints.
   - `startup-history.jsonl`: Append-only history to track vault performance trends over time.

---

## 📦 Installation

### Option 1: Direct Copy into Vault (Recommended)
1. Copy the `obsidian-startup-metrics-logger` folder into your vault's plugin directory:
   `<Your-Vault>/.obsidian/plugins/startup-metrics-logger/`
2. Ensure the following 3 files are inside:
   - `manifest.json`
   - `main.js`
   - `styles.css`
3. In Obsidian, go to **Settings > Community plugins**, enable Community plugins (turn off Restricted Mode), and toggle **Startup Metrics & Plugin Load Time Logger** to **ON**.
4. *(Recommended)* In **Settings > Community plugins**, enable **"Debug startup time"** to allow the plugin to capture exact cold-start numbers on every restart.

---

## 🤖 Log Outputs for AI Ingestion

### 1. `startup-metrics.json` (Machine-Readable)
```json
{
  "schema_version": "1.0.0",
  "timestamp": "2026-08-29T07:45:00.123Z",
  "environment": {
    "platform": "desktop",
    "os": "Windows",
    "obsidian_version": "Obsidian",
    "is_mobile": false
  },
  "vault": {
    "name": "Personal Knowledge Base",
    "total_plugins_installed": 18,
    "total_plugins_enabled": 14
  },
  "timings": {
    "total_app_startup_ms": 1450.2,
    "time_to_layout_ready_ms": 1320.0,
    "plugins_combined_load_ms": 710.5,
    "core_overhead_estimate_ms": 609.5
  },
  "plugins": [
    {
      "id": "dataview",
      "name": "Dataview",
      "version": "0.5.67",
      "author": "BlacksmithGu",
      "loadTimeMs": 285.0,
      "percentageOfPluginsTime": 40.1,
      "isSlow": true,
      "source": "native_notice"
    },
    {
      "id": "obsidian-git",
      "name": "Git",
      "version": "2.26.0",
      "author": "Vinzent",
      "loadTimeMs": 195.0,
      "percentageOfPluginsTime": 27.4,
      "isSlow": true,
      "source": "native_notice"
    }
  ],
  "ai_analysis": {
    "status": "warning",
    "headline": "2 slow plugin(s) account for 480ms of startup delay.",
    "slow_plugins": ["dataview", "obsidian-git"],
    "recommendations": [
      "Top bottleneck plugins: Dataview (285ms), Git (195ms).",
      "Consider using a Lazy Loader / Plugin Groups plugin to defer non-essential plugins after startup."
    ]
  }
}
```

### 2. `startup-metrics.md` (Human & AI Markdown Report)
Includes:
- Summary cards (Time to Layout Ready, Plugin Load Time, Core Overhead).
- Actionable AI recommendations.
- Formatted breakdown table with percentage visual bars (`████░░░░░░ 40.1%`) and slow indicators.

---

## ⚡ Command Palette Actions

| Command | Action |
| :--- | :--- |
| `Startup Metrics: Log current startup metrics to file` | Manually writes/updates the JSON and Markdown logs. |
| `Startup Metrics: Run full plugin benchmark (measure load times)` | Runs an automated isolation benchmark of all active plugins. |
| `Startup Metrics: Open latest startup metrics report (Markdown)` | Opens the markdown report in a new tab. |
| `Startup Metrics: Copy AI diagnostic summary to clipboard` | Copies a pre-formatted prompt with all startup telemetry ready to paste to an AI. |

---

## 🛠️ Settings Configuration

- **Auto-log on startup:** Toggles automatic generation of logs on every boot.
- **Log file paths:** Customize file paths for `startup-metrics.json`, `startup-metrics.md`, and `startup-history.jsonl`.
- **Slow Plugin Threshold (ms):** Customize threshold (default 50ms) to flag bottleneck plugins.
- **Auto-dismiss Debug Notice:** Automatically closes Obsidian's native startup popup after a configurable number of seconds.
- **Interactive Profiler:** Button to launch the isolation benchmark directly from the settings panel.

---

## 📄 License
MIT
