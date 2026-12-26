const { Plugin, EditorSuggest, Notice, PluginSettingTab, Setting } = require("obsidian");

const DEFAULT_SETTINGS = {
  dailyFolder: "デイリーノート",
  excludedFolder: "R18",
  maxCandidates: 5,
};

function normalizeTemplate(text) {
  return text.replace(/\d+/g, "{n}");
}

function extractLogText(line) {
  const match = line.match(/^\s*(?:[-*]\s*)?\d{1,2}:\d{2}\s+(.+?)\s*$/);
  if (!match) return null;
  const text = match[1].trim();
  if (text.length < 2 || text.length > 40) return null;
  if (/https?:\/\//.test(text)) return null;
  return text;
}

function buildCandidates(entries, now = Date.now()) {
  const groups = new Map();

  for (const entry of entries) {
    const template = normalizeTemplate(entry.text);
    const numbers = (entry.text.match(/\d+/g) || []).map(Number);
    let group = groups.get(template);
    if (!group) {
      group = {
        template,
        count: 0,
        latestTime: 0,
        latestText: entry.text,
        maxNumber: null,
        numberCount: numbers.length,
      };
      groups.set(template, group);
    }
    group.count += 1;
    if (entry.time >= group.latestTime) {
      group.latestTime = entry.time;
      group.latestText = entry.text;
    }
    if (numbers.length === 1) {
      group.maxNumber =
        group.maxNumber === null ? numbers[0] : Math.max(group.maxNumber, numbers[0]);
    }
  }

  const candidates = [];
  for (const group of groups.values()) {
    const ageDays = Math.max(0, (now - group.latestTime) / 86400000);
    const recency = Math.max(0, 30 - ageDays) / 30;
    const baseScore = Math.log2(group.count + 1) * 10 + recency * 8;

    const isCounterPattern =
      /\{n\}(回目|回|日目|週目|か月目|ヶ月目|カ月目|年目|セット目|本目|個目)/.test(
        group.template
      );
    if (
      group.numberCount === 1 &&
      group.count >= 2 &&
      group.maxNumber !== null &&
      isCounterPattern
    ) {
      candidates.push({
        text: group.template.replace("{n}", String(group.maxNumber + 1)),
        score: baseScore + 6,
        count: group.count,
        predictedNumber: true,
      });
    }

    candidates.push({
      text: group.latestText,
      score: baseScore,
      count: group.count,
      predictedNumber: false,
    });
  }

  const byText = new Map();
  for (const candidate of candidates) {
    const existing = byText.get(candidate.text);
    if (!existing || candidate.score > existing.score) {
      byText.set(candidate.text, candidate);
    }
  }
  return [...byText.values()].sort((a, b) => b.score - a.score);
}

function rankCandidates(candidates, partial, maxCandidates) {
  const query = partial.trim();
  if (!query) return candidates.slice(0, maxCandidates);

  return candidates
    .map((candidate) => {
      // 候補より先まで入力済みの場合は候補にしない。
      // そのまま選択されると、候補より後ろの入力が消えてしまう。
      if (query.length > candidate.text.length && query.startsWith(candidate.text)) {
        return null;
      }
      let matchScore = null;
      if (candidate.text.startsWith(query)) matchScore = 100;
      else if (candidate.text.includes(query)) matchScore = 40;
      else {
        const parts = candidate.text.split(/[:：/]/);
        const category = parts[0];
        // 区切りが無い候補では全文がカテゴリ扱いになるため対象外にする。
        if (
          parts.length > 1 &&
          (category.startsWith(query) ||
            (query.startsWith(category) &&
              !/[:：/]/.test(query.slice(category.length))))
        ) {
          matchScore = 70;
        }
      }
      return matchScore === null
        ? null
        : { ...candidate, score: candidate.score + matchScore };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxCandidates);
}

function isComposing(editor, plugin) {
  const cm = editor && editor.cm;
  if (cm && cm.composing) return true;
  // iOSではCodeMirror側のcomposingが立たないことがあるため、
  // DOMのcompositionイベントで追跡した状態も見る。
  return !!(plugin && plugin.composing);
}

class DailyLogEditorSuggest extends EditorSuggest {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  onTrigger(cursor, editor) {
    // IME変換中は候補を出さない。変換中の文字列を候補のクエリとして扱うと、
    // 確定キーが候補選択と競合し、確定しようとした部分が消えることがある。
    if (isComposing(editor, this.plugin)) return null;

    const line = editor.getLine(cursor.line);
    const beforeCursor = line.slice(0, cursor.ch);
    const match = beforeCursor.match(/^(\s*(?:[-*]\s*)?\d{1,2}:\d{2}\s+)(.*)$/);
    if (!match) return null;

    const query = match[2];
    if (!query.trim() || query.length > 40) return null;
    if (this.plugin.candidates.some((candidate) => candidate.text === query.trim())) {
      return null;
    }
    // 一致する候補が無い時はトリガー自体を立てない。
    // 空の候補コンテキストが残ると、確定キーの処理に干渉する余地が残る。
    const matched = rankCandidates(
      this.plugin.candidates,
      query,
      this.plugin.settings.maxCandidates
    ).filter((candidate) => candidate.text !== query.trim());
    if (!matched.length) return null;

    return {
      start: { line: cursor.line, ch: match[1].length },
      end: cursor,
      query,
    };
  }

  getSuggestions(context) {
    return rankCandidates(
      this.plugin.candidates,
      context.query,
      this.plugin.settings.maxCandidates
    ).filter((candidate) => candidate.text !== context.query.trim());
  }

  renderSuggestion(candidate, element) {
    element.addClass("daily-log-prediction-suggestion");
    element.setText(candidate.text);
    const container = element.closest(".suggestion-container");
    if (container) container.addClass("daily-log-prediction-container");
  }

  selectSuggestion(candidate, evt) {
    // IME確定のキーイベント（isComposing / keyCode 229）では候補を選択しない。
    if (evt && (evt.isComposing || evt.keyCode === 229)) return;
    const context = this.context;
    if (!context) return;
    // 候補より後ろまで入力済みの状態では、選択で後ろが消えるため置換しない。
    const query = context.query.trim();
    if (query.length > candidate.text.length && query.startsWith(candidate.text)) {
      return;
    }
    if (isComposing(context.editor, this.plugin)) return;
    // IME確定直後のEnterは、確定操作の続きとして扱い候補選択に使わない。
    if (
      evt &&
      evt.key === "Enter" &&
      Date.now() - (this.plugin.lastCompositionEnd || 0) < 500
    ) {
      return;
    }
    const editor = context.editor;
    editor.replaceRange(candidate.text, context.start, context.end);
    editor.setCursor({
      line: context.start.line,
      ch: context.start.ch + candidate.text.length,
    });
  }
}

class DailyLogPredictiveInputPlugin extends Plugin {
  async onload() {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
    this.candidates = [];
    this.reindexTimer = null;
    this.composing = false;
    this.lastCompositionEnd = 0;

    // IME変換状態をDOMイベントでも追跡する（iOS向けの二重化）。
    this.registerDomEvent(document, "compositionstart", () => {
      this.composing = true;
    });
    this.registerDomEvent(document, "compositionupdate", () => {
      this.composing = true;
    });
    this.registerDomEvent(document, "compositionend", () => {
      this.composing = false;
      this.lastCompositionEnd = Date.now();
    });
    this.registerDomEvent(document, "beforeinput", (evt) => {
      if (evt.inputType === "insertCompositionText") {
        this.composing = true;
      }
    });

    document
      .querySelectorAll(".daily-log-prediction-bar")
      .forEach((element) => element.remove());

    this.registerEditorSuggest(new DailyLogEditorSuggest(this.app, this));

    this.addCommand({
      id: "rebuild-daily-log-prediction-index",
      name: "予測候補を再構築",
      callback: async () => {
        await this.rebuildIndex();
        new Notice(`予測候補を${this.candidates.length}件読み込みました`);
      },
    });

    this.addSettingTab(new DailyLogPredictiveSettingTab(this.app, this));

    this.registerEvent(this.app.vault.on("modify", (file) => this.scheduleReindex(file)));
    this.registerEvent(this.app.vault.on("create", (file) => this.scheduleReindex(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => this.scheduleReindex(file)));

    this.app.workspace.onLayoutReady(async () => {
      await this.rebuildIndex();
    });
  }

  onunload() {
    if (this.reindexTimer) clearTimeout(this.reindexTimer);
  }

  isDailyFile(file) {
    if (!file || file.extension !== "md") return false;
    const folder = this.settings.dailyFolder.replace(/^\/+|\/+$/g, "");
    const excluded = this.settings.excludedFolder.replace(/^\/+|\/+$/g, "");
    if (excluded && (file.path === excluded || file.path.startsWith(`${excluded}/`))) {
      return false;
    }
    return !folder || file.path.startsWith(`${folder}/`);
  }

  scheduleReindex(file) {
    if (!this.isDailyFile(file)) return;
    if (this.reindexTimer) clearTimeout(this.reindexTimer);
    this.reindexTimer = setTimeout(() => this.rebuildIndex(), 800);
  }

  async rebuildIndex() {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.isDailyFile(file));
    const entries = [];

    for (const file of files) {
      let content;
      try {
        content = await this.app.vault.cachedRead(file);
      } catch (_) {
        continue;
      }
      const time = file.stat && file.stat.mtime ? file.stat.mtime : 0;
      for (const line of content.split(/\r?\n/)) {
        const text = extractLogText(line);
        if (text) entries.push({ text, time });
      }
    }

    this.candidates = buildCandidates(entries);
  }

  async saveSettings() {
    await this.saveData(this.settings);
    await this.rebuildIndex();
  }
}

class DailyLogPredictiveSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("デイリーノートのフォルダ")
      .setDesc("予測候補を読み込むフォルダ")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.dailyFolder)
          .onChange(async (value) => {
            this.plugin.settings.dailyFolder = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("除外フォルダ")
      .setDesc("学習対象から除外するフォルダ")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.excludedFolder)
          .onChange(async (value) => {
            this.plugin.settings.excludedFolder = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("候補の最大表示数")
      .addSlider((slider) =>
        slider
          .setLimits(1, 8, 1)
          .setValue(this.plugin.settings.maxCandidates)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxCandidates = value;
            await this.plugin.saveData(this.plugin.settings);
          })
      );
  }
}

DailyLogPredictiveInputPlugin._test = {
  extractLogText,
  buildCandidates,
  rankCandidates,
  isComposing,
};

module.exports = DailyLogPredictiveInputPlugin;
