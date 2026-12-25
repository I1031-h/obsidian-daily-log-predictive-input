const { Plugin, MarkdownView, Notice, PluginSettingTab, Setting } = require("obsidian");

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
      let matchScore = null;
      if (candidate.text.startsWith(query)) matchScore = 100;
      else if (candidate.text.includes(query)) matchScore = 40;
      else {
        const category = candidate.text.split(/[:：/]/)[0];
        if (category.startsWith(query) || query.startsWith(category)) {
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

class DailyLogPredictiveInputPlugin extends Plugin {
  async onload() {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
    this.candidates = [];
    this.currentMatch = null;
    this.reindexTimer = null;

    document
      .querySelectorAll(".daily-log-prediction-bar")
      .forEach((element) => element.remove());

    this.bar = document.createElement("div");
    this.bar.className = "daily-log-prediction-bar";
    this.bar.style.display = "none";
    document.body.appendChild(this.bar);

    this.addCommand({
      id: "rebuild-daily-log-prediction-index",
      name: "予測候補を再構築",
      callback: async () => {
        await this.rebuildIndex();
        new Notice(`予測候補を${this.candidates.length}件読み込みました`);
      },
    });

    this.addSettingTab(new DailyLogPredictiveSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("editor-change", () => this.updateSuggestions())
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.updateSuggestions())
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => this.updateSuggestions())
    );
    this.registerEvent(this.app.vault.on("modify", (file) => this.scheduleReindex(file)));
    this.registerEvent(this.app.vault.on("create", (file) => this.scheduleReindex(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => this.scheduleReindex(file)));

    this.handleSelectionChange = () => this.updateSuggestions();
    document.addEventListener("selectionchange", this.handleSelectionChange);
    this.handleDocumentPointerEnd = () => {
      if (this.predictionPointerActive) {
        this.predictionPointerActive = false;
        setTimeout(() => this.updateSuggestions(), 0);
      }
    };
    document.addEventListener("pointerup", this.handleDocumentPointerEnd);
    document.addEventListener("pointercancel", this.handleDocumentPointerEnd);
    this.handleEditorPointerDown = (event) => {
      if (
        event.target.closest &&
        event.target.closest(".cm-editor, .markdown-source-view") &&
        !(this.bar && this.bar.contains(event.target))
      ) {
        if (
          this.suppressedSuggestion &&
          this.suppressedSuggestion.reason === "keyboard"
        ) {
          this.suppressedSuggestion = null;
        }
        setTimeout(() => this.updateSuggestions(), 50);
      }
    };
    document.addEventListener("pointerdown", this.handleEditorPointerDown, true);
    this.handleFocusIn = (event) => {
      if (
        event.target.closest &&
        event.target.closest(".cm-editor, .markdown-source-view, [contenteditable='true']")
      ) {
        if (
          this.suppressedSuggestion &&
          this.suppressedSuggestion.reason === "keyboard"
        ) {
          this.suppressedSuggestion = null;
        }
        setTimeout(() => this.updateSuggestions(), 0);
      }
    };
    document.addEventListener("focusin", this.handleFocusIn);
    if (this.bar) {
      const markBarInteraction = () => {
        this.predictionPointerActive = true;
        this.barInteractionUntil = Date.now() + 1000;
      };
      this.bar.addEventListener("pointerdown", markBarInteraction);
      this.bar.addEventListener("pointermove", markBarInteraction);
      this.bar.addEventListener("scroll", () => {
        this.barInteractionUntil = Date.now() + 1000;
      }, { passive: true });
    }
    this.handleFocusOut = (event) => {
      if (
        this.predictionPointerActive ||
        Date.now() < (this.barInteractionUntil || 0) ||
        (event.relatedTarget && this.bar && this.bar.contains(event.relatedTarget))
      ) {
        return;
      }
      this.suppressCurrentSuggestions();
      this.hideSuggestions();
    };
    document.addEventListener("focusout", this.handleFocusOut);
    this.minViewportHeight = window.visualViewport
      ? window.visualViewport.height
      : window.innerHeight;
    this.handleViewportResize = () => {
      const height = window.visualViewport
        ? window.visualViewport.height
        : window.innerHeight;
      if (height < this.minViewportHeight) {
        this.minViewportHeight = height;
      }
      if (
        this.keyboardClosed &&
        height <= this.minViewportHeight + 20
      ) {
        this.keyboardClosed = false;
        if (
          this.suppressedSuggestion &&
          this.suppressedSuggestion.reason === "keyboard"
        ) {
          this.suppressedSuggestion = null;
        }
        setTimeout(() => this.updateSuggestions(), 0);
      }
      const keyboardClosing = height - this.minViewportHeight > 60;
      if (keyboardClosing) {
        this.keyboardClosed = true;
        this.minViewportHeight = height;
        this.suppressCurrentSuggestions();
        this.hideSuggestions();
      }
    };
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", this.handleViewportResize);
    }
    window.addEventListener("resize", this.handleViewportResize);
    this.handleKeyboardHide = () => {
      this.keyboardClosed = true;
      this.suppressCurrentSuggestions();
      this.hideSuggestions();
    };
    this.handleKeyboardShow = () => {
      this.keyboardClosed = false;
      if (
        this.suppressedSuggestion &&
        this.suppressedSuggestion.reason === "keyboard"
      ) {
        this.suppressedSuggestion = null;
      }
      setTimeout(() => this.updateSuggestions(), 0);
    };
    window.addEventListener("keyboardWillHide", this.handleKeyboardHide);
    window.addEventListener("keyboardDidHide", this.handleKeyboardHide);
    window.addEventListener("keyboardWillShow", this.handleKeyboardShow);
    window.addEventListener("keyboardDidShow", this.handleKeyboardShow);
    const capacitorKeyboard =
      window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Keyboard;
    if (capacitorKeyboard && capacitorKeyboard.addListener) {
      this.capacitorKeyboardHandles = [
        capacitorKeyboard.addListener("keyboardWillHide", this.handleKeyboardHide),
        capacitorKeyboard.addListener("keyboardDidHide", this.handleKeyboardHide),
        capacitorKeyboard.addListener("keyboardWillShow", this.handleKeyboardShow),
        capacitorKeyboard.addListener("keyboardDidShow", this.handleKeyboardShow),
      ];
    }

    this.app.workspace.onLayoutReady(async () => {
      await this.rebuildIndex();
      this.updateSuggestions();
    });
  }

  onunload() {
    if (this.reindexTimer) clearTimeout(this.reindexTimer);
    document.removeEventListener("selectionchange", this.handleSelectionChange);
    document.removeEventListener("pointerup", this.handleDocumentPointerEnd);
    document.removeEventListener("pointercancel", this.handleDocumentPointerEnd);
    document.removeEventListener("pointerdown", this.handleEditorPointerDown, true);
    document.removeEventListener("focusin", this.handleFocusIn);
    document.removeEventListener("focusout", this.handleFocusOut);
    if (window.visualViewport && this.handleViewportResize) {
      window.visualViewport.removeEventListener("resize", this.handleViewportResize);
    }
    if (this.handleViewportResize) {
      window.removeEventListener("resize", this.handleViewportResize);
    }
    if (this.handleKeyboardHide) {
      window.removeEventListener("keyboardWillHide", this.handleKeyboardHide);
      window.removeEventListener("keyboardDidHide", this.handleKeyboardHide);
    }
    if (this.handleKeyboardShow) {
      window.removeEventListener("keyboardWillShow", this.handleKeyboardShow);
      window.removeEventListener("keyboardDidShow", this.handleKeyboardShow);
    }
    if (this.capacitorKeyboardHandles) {
      for (const handle of this.capacitorKeyboardHandles) {
        if (handle && handle.remove) handle.remove();
      }
    }
    if (this.bar) this.bar.remove();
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
    this.updateSuggestions();
  }

  updateSuggestions() {
    if (
      !this.bar ||
      this.predictionPointerActive ||
      (Date.now() < (this.barInteractionUntil || 0) &&
        this.bar.style.display === "flex")
    ) {
      return;
    }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.editor) return this.hideSuggestions();
    if (view.getMode && view.getMode() !== "source") {
      return this.hideSuggestions();
    }

    const editor = view.editor;
    const activeElement = document.activeElement;
    const editorFocused =
      (editor.hasFocus && editor.hasFocus()) ||
      (activeElement &&
        activeElement.closest &&
        activeElement.closest(
          ".cm-editor, .markdown-source-view, [contenteditable='true']"
        ));
    if (!editorFocused) return this.hideSuggestions();
    const cursor = editor.getCursor();
    const line = editor.getLine(cursor.line);
    const beforeCursor = line.slice(0, cursor.ch);
    const match = beforeCursor.match(/^(\s*(?:[-*]\s*)?\d{1,2}:\d{2}\s+)(.*)$/);
    if (!match) return this.hideSuggestions();

    const partial = match[2];
    if (!partial.trim()) return this.hideSuggestions();
    if (this.suppressedSuggestion) {
      const suppressed = this.suppressedSuggestion;
      const sameContext =
        suppressed.path === (view.file ? view.file.path : "") &&
        suppressed.line === cursor.line &&
        suppressed.text === line;
      if (sameContext) return this.hideSuggestions();
      this.suppressedSuggestion = null;
    }
    if (partial.length > 40) return this.hideSuggestions();

    const ranked = rankCandidates(
      this.candidates,
      partial,
      this.settings.maxCandidates
    ).filter((candidate) => candidate.text !== partial.trim());

    if (ranked.length === 0) return this.hideSuggestions();

    this.currentMatch = {
      line: cursor.line,
      startCh: match[1].length,
      endCh: cursor.ch,
    };

    const signature = `${partial}\u0000${ranked.map((c) => c.text).join("\u0000")}`;
    if (signature === this.renderedSignature && this.bar.style.display === "flex") {
      return;
    }
    this.renderedSignature = signature;
    this.bar.replaceChildren();
    for (const candidate of ranked) {
      const button = document.createElement("button");
      button.className = "daily-log-prediction-chip";
      button.type = "button";
      button.textContent = candidate.text;
      button.setAttribute("aria-label", `${candidate.text}を入力`);
      let pointerStart = null;
      let pointerMoved = false;
      let pointerDistance = 0;
      button.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
        pointerStart = { x: event.clientX, y: event.clientY, time: Date.now() };
        pointerMoved = false;
        pointerDistance = 0;
        this.predictionPointerActive = true;
        if (button.setPointerCapture) {
          try {
            button.setPointerCapture(event.pointerId);
          } catch (_) {}
        }
      });
      button.addEventListener("pointermove", (event) => {
        if (!pointerStart) return;
        pointerDistance = Math.max(
          pointerDistance,
          Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y)
        );
        if (pointerDistance > 20) pointerMoved = true;
      });
      button.addEventListener("pointerup", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const shouldApply =
          pointerStart && !pointerMoved;
        pointerStart = null;
        this.predictionPointerActive = false;
        if (shouldApply) this.applyCandidate(candidate.text);
      });
      button.addEventListener("pointercancel", () => {
        pointerStart = null;
        pointerMoved = true;
        this.predictionPointerActive = false;
        this.barInteractionUntil = Date.now() + 1000;
      });
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!pointerMoved) {
          this.applyCandidate(candidate.text);
        }
      });
      this.bar.appendChild(button);
    }
    this.bar.style.display = "flex";
  }

  suppressCurrentSuggestions() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.editor) return;
    const cursor = view.editor.getCursor();
    const next = {
      path: view.file ? view.file.path : "",
      line: cursor.line,
      ch: cursor.ch,
      text: view.editor.getLine(cursor.line),
      reason: "keyboard",
    };
    const current = this.suppressedSuggestion;
    if (
      current &&
      current.reason === "applied" &&
      current.path === next.path &&
      current.line === next.line &&
      current.text === next.text
    ) {
      return;
    }
    this.suppressedSuggestion = next;
  }

  hideSuggestions() {
    this.renderedSignature = null;
    if (!this.bar) return;
    if (Date.now() < (this.absorbingUntil || 0)) {
      this.bar.style.display = "flex";
      this.bar.style.opacity = "0";
      return;
    }
    this.bar.style.opacity = "";
    this.bar.style.display = "none";
  }

  applyCandidate(text) {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || !view.editor || !this.currentMatch) return;

    const editor = view.editor;
    const { line, startCh, endCh } = this.currentMatch;
    const currentLine = editor.getLine(line);
    if (
      currentLine.slice(startCh, endCh) === text ||
      currentLine.slice(startCh, startCh + text.length) === text
    ) {
      this.suppressCurrentSuggestions();
      this.hideSuggestions();
      return;
    }
    const expectedLine =
      currentLine.slice(0, startCh) + text + currentLine.slice(endCh);
    this.suppressedSuggestion = {
      path: view.file ? view.file.path : "",
      line,
      text: expectedLine,
      reason: "applied",
    };
    this.absorbingUntil = Date.now() + 350;
    this.hideSuggestions();
    setTimeout(() => this.hideSuggestions(), 360);
    editor.replaceRange(
      text,
      { line, ch: startCh },
      { line, ch: endCh }
    );
    editor.focus();
    editor.setCursor({ line, ch: startCh + text.length });
    this.hideSuggestions();
    requestAnimationFrame(() => {
      if (editor.getLine(line) === expectedLine) {
        editor.setCursor({ line, ch: startCh + text.length });
      }
    });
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
            this.plugin.updateSuggestions();
          })
      );
  }
}

DailyLogPredictiveInputPlugin._test = {
  extractLogText,
  buildCandidates,
  rankCandidates,
};

module.exports = DailyLogPredictiveInputPlugin;
