/**
 * MentorPick Auto Reader - Content Script (High-Speed Smart Edition)
 * Handles Full-Code & Function-Only questions, Prohibited Keywords, Output 👎 Failure Detection, AI Error Fixing, and Monaco Sync.
 */

(function () {
  if (window.__MENTORPICK_AUTO_INITIALIZED__) {
    console.log("[MentorPick Auto] Content script already active.");
    return;
  }
  window.__MENTORPICK_AUTO_INITIALIZED__ = true;

  const MP = {
    running: false,
    busy: false,
    stopped: false,
    maxCodeRetries: 3,
    state: "READY",
    stateDetail: "",
    processed: new Set(),
    maxActionsPerChapter: 250,
    chapterTransitions: 0,
    maxChapterTransitions: 50,
    lastUrl: location.href,
    currentProblemData: null,
  };

  function log(...args) {
    console.log("[MentorPick Auto]", ...args);
  }

  function isExtensionValid() {
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function setState(state, detail = "") {
    MP.state = state;
    MP.stateDetail = detail;
    log(`State: ${state} ${detail ? `(${detail})` : ""}`);

    if (isExtensionValid()) {
      try {
        chrome.storage.local.set({
          mp_state: state,
          mp_stateDetail: detail,
          mp_running: MP.running,
          mp_chapter: getChapterName() || getChapterId() || "",
          mp_lesson: getCurrentLessonName() || ""
        }).catch(() => {});
      } catch {
        // Ignore extension context invalidation
      }
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const start = Date.now();
      const interval = setInterval(() => {
        if (!MP.running) {
          clearInterval(interval);
          resolve();
        } else if (Date.now() - start >= ms) {
          clearInterval(interval);
          resolve();
        }
      }, 25);
    });
  }

  // --- URL and Course / Chapter Parsing ---
  function getCourseId() {
    const match = location.pathname.match(/\/coursev2\/([^/]+)/);
    return match ? match[1] : null;
  }

  function getChapterId() {
    const match = location.pathname.match(/\/chapter\/([^/]+)/);
    return match ? match[1] : null;
  }

  function getChapterName() {
    const headings = document.querySelectorAll(
      "h2, h3, h4, .mantine-Breadcrumbs-breadcrumb, [class*='chapter-title'], .mantine-Accordion-control"
    );
    for (const el of headings) {
      const text = el.innerText?.trim();
      if (text && text.length > 2 && !/dashboard|courses|home|back|previous|next/i.test(text)) {
        return text;
      }
    }
    return getChapterId() ? `Chapter ${getChapterId()}` : "";
  }

  function getCurrentLessonName() {
    const active = getActiveLessonButton();
    if (active) {
      const name = getLessonName(active);
      if (name) return name;
    }
    const heading = document.querySelector(
      "h1, h2, .mantine-Title-root, [class*='lesson-title'], [class*='problem-title']"
    );
    return heading?.innerText?.trim() || "";
  }

  // --- Sidebar Lesson Navigation ---
  function getSidebarLessonButtons() {
    const candidates = [
      ...document.querySelectorAll(
        "button.mantine-NavLink-root, a.mantine-NavLink-root, .mantine-Accordion-panel a, .mantine-Accordion-panel button, [class*='NavLink-root']"
      )
    ];

    return candidates.filter((button) => {
      const text = (button.innerText || "").trim();
      return Boolean(
        text &&
        !/back to|dashboard|overview|announcements|courses|previous chapter|next chapter/i.test(text)
      );
    });
  }

  function getLessonName(button) {
    if (!button) return "";
    const label = button.querySelector(".mantine-NavLink-label, [class*='label']");
    return (label ? label.innerText : button.innerText)?.trim() || "";
  }

  function isLessonCompleted(button) {
    if (!button) return false;

    const checkSvg = button.querySelector(
      "svg.icon-tabler-check, svg.icon-tabler-circle-check, [data-completed='true']"
    );
    if (checkSvg) return true;

    const svgs = button.querySelectorAll("svg");
    for (const svg of svgs) {
      if (
        svg.innerHTML.includes("M5 12l5 5l10 -10") ||
        svg.classList.contains("icon-tabler-check") ||
        svg.classList.contains("icon-tabler-circle-check")
      ) {
        return true;
      }
    }

    const rightSec = button.querySelector(".mantine-NavLink-rightSection");
    if (rightSec) {
      const secText = rightSec.innerText?.trim() || "";
      if (secText === "✓" || secText === "✔" || rightSec.querySelector("svg")) {
        return true;
      }
    }

    return false;
  }

  function getActiveLessonButton() {
    const buttons = getSidebarLessonButtons();
    return (
      buttons.find((btn) =>
        btn.getAttribute("data-active") === "true" ||
        btn.classList.contains("mantine-NavLink-active") ||
        btn.getAttribute("aria-current") === "page"
      ) || null
    );
  }

  function getCurrentLessonKey() {
    const chapterId = getChapterId() || "chapter";
    const lessonName = getCurrentLessonName() || location.pathname;
    return `${chapterId}::${lessonName}`;
  }

  function getNextUnreadLesson() {
    const chapterId = getChapterId();
    const buttons = getSidebarLessonButtons();
    const activeBtn = getActiveLessonButton();
    const activeIndex = activeBtn ? buttons.indexOf(activeBtn) : -1;

    if (activeIndex >= 0) {
      for (let i = activeIndex + 1; i < buttons.length; i++) {
        const btn = buttons[i];
        const name = getLessonName(btn);
        const key = `${chapterId}::${name}`;
        if (name && !isLessonCompleted(btn) && !MP.processed.has(key)) {
          return btn;
        }
      }
    }

    for (const button of buttons) {
      const name = getLessonName(button);
      const key = `${chapterId}::${name}`;
      if (name && !isLessonCompleted(button) && !MP.processed.has(key)) {
        return button;
      }
    }
    return null;
  }

  // --- Reading Lesson Actions ---
  function getMarkAsReadButton() {
    const buttons = [...document.querySelectorAll("button, a[role='button']")];
    return (
      buttons.find((btn) => {
        const text = btn.innerText?.trim() || "";
        const isVisible = btn.offsetParent !== null || btn.getBoundingClientRect().width > 0;
        return (
          /mark as (read|completed|complete)/i.test(text) &&
          !btn.disabled &&
          isVisible
        );
      }) || null
    );
  }

  async function markCurrentLesson() {
    const button = getMarkAsReadButton();
    if (!button) return false;

    const key = getCurrentLessonKey();
    log(`Marking reading lesson as read: ${key}`);
    setState("READING_DETECTED", getCurrentLessonName());

    button.click();
    await sleep(350);

    MP.processed.add(key);
    setState("MARKED_READ", getCurrentLessonName());
    await sleep(250);

    return true;
  }

  // --- Initial Editor Template Extraction ---
  function getInitialEditorCode() {
    const monacoInput = document.querySelector(".monaco-editor");
    if (monacoInput) {
      const lines = [...monacoInput.querySelectorAll(".view-line")].map((l) => l.innerText).join("\n");
      if (lines.trim().length > 5) return lines.trim();
    }
    const cmContent = document.querySelector(".cm-content");
    if (cmContent && cmContent.innerText.trim().length > 5) {
      return cmContent.innerText.trim();
    }
    const ta = document.querySelector("textarea");
    if (ta && ta.value.trim().length > 5) {
      return ta.value.trim();
    }
    return "";
  }

  // --- Coding Problem Detection ---
  function extractCodingProblem() {
    const candidates = [];

    const selectors = [
      '[data-testid="problem-statement"]',
      '[data-testid="problem-description"]',
      '.mantine-TypographyStylesProvider-root',
      '.problem-statement',
      '.problem-description',
      '.question-description',
      '.problem-content',
      '#problem-statement',
      '#problem-description',
      '.mantine-Tabs-panel[data-active="true"]',
      '[role="tabpanel"]'
    ];

    for (const sel of selectors) {
      const elements = document.querySelectorAll(sel);
      for (const el of elements) {
        if (
          el.closest("nav") ||
          el.closest(".monaco-editor") ||
          el.closest(".CodeMirror") ||
          el.closest(".cm-editor") ||
          el.closest(".mantine-Modal-content")
        ) {
          continue;
        }
        const text = el.innerText?.trim();
        if (text && text.length > 30) {
          candidates.push({ element: el, text });
        }
      }
    }

    let problemText = "";
    const structured = candidates.filter((item) =>
      /input|output|example|constraint|sample|test case|task|problem|prohibited|recursive|function/i.test(item.text)
    );

    if (structured.length > 0) {
      structured.sort((a, b) => b.text.length - a.text.length);
      problemText = structured[0].text;
    } else if (candidates.length > 0) {
      problemText = candidates[0].text;
    } else {
      const main = document.querySelector("main, #main-content, .main-content");
      if (main) {
        problemText = main.innerText?.trim() || "";
      }
    }

    if (!problemText) return null;

    const starterCode = getInitialEditorCode();
    if (starterCode) {
      problemText += `\n\n--- STARTER TEMPLATE CODE IN EDITOR ---\n${starterCode}`;
    }

    return problemText.slice(0, 15000);
  }

  function detectProgrammingLanguage() {
    const selectors = [
      ".mantine-Select-input",
      '[role="combobox"]',
      'button[aria-haspopup="listbox"]',
      "select",
      "[data-testid='language-select']"
    ];

    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const val = (el.value || el.innerText || el.getAttribute("aria-label") || "").trim();
        if (/java(?!script)/i.test(val)) return "Java";
        if (/python/i.test(val)) return "Python";
        if (/c\+\+/i.test(val)) return "C++";
        if (/\bc\b/i.test(val)) return "C";
        if (/javascript|js/i.test(val)) return "JavaScript";
        if (/typescript|ts/i.test(val)) return "TypeScript";
      }
    }

    const buttons = document.querySelectorAll("button, span, div.mantine-Badge-root");
    for (const btn of buttons) {
      const text = btn.innerText?.trim() || "";
      if (/^(Java|Python 3|Python|C\+\+|C|JavaScript|TypeScript)$/i.test(text)) {
        if (/java(?!script)/i.test(text)) return "Java";
        if (/python/i.test(text)) return "Python";
        if (/c\+\+/i.test(text)) return "C++";
        if (/^c$/i.test(text)) return "C";
        if (/javascript/i.test(text)) return "JavaScript";
      }
    }

    return "Java";
  }

  function looksLikeCodingProblem() {
    const hasProblem = Boolean(extractCodingProblem());
    const hasEditor = Boolean(
      document.querySelector(".monaco-editor, .CodeMirror, .cm-editor, textarea, [data-mode-id]")
    );
    const hasButtons = Boolean(findRunButton() || findSubmitButton());

    return (hasProblem && hasEditor) || (hasEditor && hasButtons);
  }

  // --- Buttons ---
  function findRunButton() {
    const buttons = [...document.querySelectorAll("button")];

    const exactRun = buttons.find((btn) => {
      const text = btn.innerText?.trim();
      return text === "Run" && !btn.disabled && btn.offsetParent !== null;
    });
    if (exactRun) return exactRun;

    return buttons.find((btn) => {
      const text = btn.innerText?.trim() || "";
      return (
        /\b(run|run code|run tests|compile & run)\b/i.test(text) &&
        !/\bsubmit\b/i.test(text) &&
        !btn.disabled &&
        btn.offsetParent !== null
      );
    }) || null;
  }

  function findSubmitButton() {
    const buttons = [...document.querySelectorAll("button")];

    const exactSubmit = buttons.find((btn) => {
      const text = btn.innerText?.trim();
      return text === "Submit" && !btn.disabled && btn.offsetParent !== null;
    });
    if (exactSubmit) return exactSubmit;

    return buttons.find((btn) => {
      const text = btn.innerText?.trim() || "";
      return (
        /\b(submit|submit code|submit solution)\b/i.test(text) &&
        !btn.disabled &&
        btn.offsetParent !== null
      );
    }) || null;
  }

  // --- Ultra-Sensitive Compilation & Runtime Error Extractor ---
  function extractErrorOutput() {
    const selectors = [
      ".mantine-Tabs-panel[data-active='true']",
      "[role='tabpanel']",
      "pre[class*='output']",
      ".terminal-output",
      ".console-output",
      "[data-testid='test-results']",
      ".mantine-Alert-root",
      "[class*='error']",
      "[class*='Output']",
      "[style*='color: red']",
      "[style*='background-color: rgb(255']",
      "pre",
      "code"
    ];

    const errorKeywords = /compilation error|error:|symbol:|location:|cannot find symbol|syntax error|runtime error|exception|wrong answer|failed|expected/i;
    const candidates = [];

    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (
          el.closest(".monaco-editor") ||
          el.closest(".cm-editor") ||
          el.closest("nav") ||
          el.closest(".mantine-Modal-content")
        ) {
          continue;
        }
        const text = el.innerText?.trim() || "";
        if (text.length > 5 && errorKeywords.test(text)) {
          candidates.push(text);
        }
      }
    }

    if (candidates.length > 0) {
      return candidates.join("\n---\n").slice(0, 8000);
    }
    return "";
  }

  // --- Strict Failure Check (Catches Output 👎, Thumbs Down, Missing Imports) ---
  function isOutputFailure() {
    const bodyText = document.body.innerText || "";

    // 1. Thumbs-down icon or "Output 👎"
    const hasThumbsDown = Boolean(
      document.querySelector("svg.icon-tabler-thumb-down, [data-icon='thumb-down']") ||
      bodyText.includes("Output 👎") ||
      bodyText.includes("👎")
    );
    if (hasThumbsDown) return true;

    // 2. Error output keywords
    const outputText = extractErrorOutput();
    if (/\b(\d+ errors?|symbol:|location:|cannot find symbol|compilation error|runtime error|exception|wrong answer|failed)\b/i.test(outputText || bodyText)) {
      return true;
    }

    // 3. Red test dot on tabs
    const testTabs = document.querySelectorAll("[role='tab'], .mantine-Tabs-tab");
    for (const tab of testTabs) {
      if (tab.innerText.includes("👎") || tab.querySelector("svg[class*='thumb-down']")) {
        return true;
      }
    }

    return false;
  }

  function isExecutionFinished() {
    const runBtn = findRunButton();
    const hasLoader = Boolean(document.querySelector(".mantine-Loader-root, [data-loading='true']"));
    const bodyText = document.body.innerText || "";
    const isRunning = /running tests|compiling\.\.\./i.test(bodyText) && hasLoader;

    return Boolean(runBtn && !isRunning && !hasLoader);
  }

  async function waitForTestCompletion(maxWaitSeconds = 15) {
    log("Waiting for test execution to complete...");
    const startTime = Date.now();

    await sleep(400);

    while (Date.now() - startTime < maxWaitSeconds * 1000) {
      if (!MP.running) return false;

      const output = extractErrorOutput();
      const bodyText = document.body.innerText || "";

      if (isExecutionFinished()) {
        await sleep(250);

        const failed = isOutputFailure();
        const errText = output || (failed ? bodyText.slice(0, 4000) : "");

        if (failed) {
          log("Output FAILURE detected (Thumbs-down 👎 / Errors):", errText.slice(0, 300));
          return {
            success: false,
            output: errText
          };
        }

        const hasPassSignal = /passed|all test cases passed|100%|sample testcases passed|success|accepted|👍/i.test(bodyText);
        const hasThumbsUp = Boolean(
          document.querySelector("svg.icon-tabler-thumb-up, [data-icon='thumb-up']") ||
          bodyText.includes("Output 👍")
        );

        return {
          success: hasPassSignal || hasThumbsUp,
          output: errText
        };
      }

      await sleep(150);
    }

    const failedAtEnd = isOutputFailure();
    return { success: !failedAtEnd, output: extractErrorOutput() };
  }

  // --- Submission Modal Helpers ---
  function closeSubmissionModal() {
    const closeButtons = [
      ...document.querySelectorAll(
        ".mantine-Modal-close, button[aria-label*='Close'], button[aria-label*='close'], .mantine-Modal-header button"
      )
    ];

    const closeBtn = closeButtons.find((btn) => btn.offsetParent !== null && !btn.disabled);
    if (closeBtn) {
      log("Closing submission modal...");
      closeBtn.click();
    } else {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    }
  }

  async function waitForSubmissionVerdict(maxWaitSeconds = 30) {
    log("Waiting for Submission verdict (modal)...");
    setState("RUNNING", "Waiting for verdict: pending...");
    const startTime = Date.now();

    await sleep(500);

    while (Date.now() - startTime < maxWaitSeconds * 1000) {
      if (!MP.running) return { verdict: "ABORTED", accepted: false };

      const modal = document.querySelector(".mantine-Modal-content, [role='dialog'], .mantine-Modal-root");
      const searchTarget = modal || document.body;
      const text = searchTarget.innerText || "";

      if (/\bACCEPTED\b/i.test(text)) {
        log("Submission Verdict Received: ACCEPTED (100%)");
        setState("RUNNING", "Verdict: ACCEPTED!");
        await sleep(250);
        closeSubmissionModal();
        await sleep(250);
        return { verdict: "ACCEPTED", accepted: true };
      }

      if (
        /\b(WRONG ANSWER|COMPILATION ERROR|RUNTIME ERROR|TIME LIMIT EXCEEDED|FAILED)\b/i.test(text) &&
        !/pending/i.test(text)
      ) {
        const match = text.match(/\b(WRONG ANSWER|COMPILATION ERROR|RUNTIME ERROR|TIME LIMIT EXCEEDED|FAILED)\b/i);
        const verdictName = match ? match[0] : "FAILED";
        log(`Submission Verdict: ${verdictName}`);
        setState("RUNNING", `Verdict: ${verdictName}. Retrying...`);
        closeSubmissionModal();
        await sleep(250);
        return { verdict: verdictName, accepted: false };
      }

      await sleep(150);
    }

    log("Submission verdict timed out.");
    closeSubmissionModal();
    return { verdict: "TIMEOUT", accepted: false };
  }

  /**
   * Multi-Tier Fast Code Insertion into Editor with Monaco Model Sync
   */
  async function insertCodeIntoEditor(code) {
    if (!code || typeof code !== "string") {
      log("Cannot insert empty code.");
      return false;
    }

    log(`Attempting fast code insertion (${code.length} chars)...`);

    // Tier 1: Main-World Script Execution via Background Worker
    if (isExtensionValid()) {
      try {
        const bgResult = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { action: "INSERT_CODE_MAIN_WORLD", code },
            (res) => {
              if (chrome.runtime.lastError) {
                resolve({ success: false });
                return;
              }
              resolve(res || { success: false });
            }
          );
        });

        if (bgResult && bgResult.success) {
          log(`Code inserted via Main-World API (${bgResult.method || "editor"}).`);
          await sleep(400);
          return true;
        }
      } catch (err) {
        log("Tier 1 Main-World execution error:", err.message);
      }
    }

    // Tier 2: Monaco inputarea execCommand
    const monacoInput = document.querySelector(".monaco-editor textarea.inputarea");
    if (monacoInput) {
      try {
        monacoInput.focus();
        document.execCommand("selectAll", false, null);
        const replaced = document.execCommand("insertText", false, code);
        if (replaced) {
          log("Code inserted via Monaco inputarea execCommand.");
          await sleep(400);
          return true;
        }
      } catch (e) {
        log("Tier 2 Monaco input simulation error:", e.message);
      }
    }

    // Tier 3: CodeMirror 6 contenteditable
    const cmContent = document.querySelector(".cm-content[contenteditable='true']");
    if (cmContent) {
      try {
        cmContent.focus();
        document.execCommand("selectAll", false, null);
        const replaced = document.execCommand("insertText", false, code);
        if (replaced) {
          log("Code inserted via CodeMirror 6 contenteditable.");
          await sleep(400);
          return true;
        }
      } catch (e) {
        log("Tier 2 CM6 simulation error:", e.message);
      }
    }

    // Tier 4: Textarea native value setter
    const textareas = [...document.querySelectorAll("textarea")].filter((ta) => {
      const rect = ta.getBoundingClientRect();
      return rect.width > 80 && rect.height > 40 && !ta.disabled && !ta.readOnly;
    });

    if (textareas.length > 0) {
      const ta = textareas[0];
      try {
        ta.focus();
        const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
        if (valueSetter) {
          valueSetter.call(ta, code);
        } else {
          ta.value = code;
        }
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.dispatchEvent(new Event("change", { bubbles: true }));
        log("Code inserted via Textarea value setter.");
        await sleep(400);
        return true;
      } catch (e) {
        log("Tier 4 Textarea insertion error:", e.message);
      }
    }

    log("Could not find a supported code editor instance in the DOM.");
    return false;
  }

  // --- Backend Gemini API Communication ---
  async function requestGeminiCode(problem, language, previousCode = "", errorOutput = "") {
    const isCorrection = Boolean(previousCode && errorOutput);
    const endpoint = "http://127.0.0.1:3000/generate-code";

    const payload = {
      problem,
      language,
      previousCode,
      errorOutput,
      action: isCorrection ? "correct" : "generate"
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Backend returned HTTP ${res.status}`);
    }

    if (!data.code || !data.code.trim()) {
      throw new Error("Gemini returned an empty code solution.");
    }

    return data.code;
  }

  // --- Autonomous Coding Flow: Code -> Run -> Check Output 👎 -> AI Fix -> Submit -> ACCEPTED -> Next ---
  async function handleCodingProblemAutonomous() {
    const problem = extractCodingProblem();
    if (!problem) {
      log("Coding problem statement could not be extracted.");
      return false;
    }

    const language = detectProgrammingLanguage();
    const lessonKey = getCurrentLessonKey();

    setState("CODING_DETECTED", `${getCurrentLessonName()} [${language}]`);
    MP.currentProblemData = { problem, language, lessonKey };

    setState("GENERATING_CODE", `Gemini generating ${language} solution...`);

    let currentCode = "";
    try {
      currentCode = await requestGeminiCode(problem, language);
    } catch (err) {
      setState("ERROR", `Gemini generation failed: ${err.message}`);
      return false;
    }

    const inserted = await insertCodeIntoEditor(currentCode);
    if (!inserted) {
      setState("ERROR", "Editor insertion failed. Check editor visibility.");
      return false;
    }

    await sleep(500);

    // --- Autonomous Testing & Submission Loop ---
    let attempt = 0;
    let submissionAccepted = false;

    while (attempt <= MP.maxCodeRetries && MP.running && !submissionAccepted) {
      attempt++;

      // 1. Click Run Button
      const runBtn = findRunButton();
      if (runBtn) {
        setState("RUNNING", `Running tests (Attempt ${attempt})...`);
        log("Clicking Run button...");
        runBtn.click();

        const testResult = await waitForTestCompletion(15);
        if (!MP.running) return false;

        // Strictly verify test result
        if (!testResult?.success || isOutputFailure()) {
          const errorOut = testResult?.output || extractErrorOutput() || (document.body.innerText || "").slice(0, 3000);
          log(`Output 👎 or compilation error detected on attempt ${attempt}:`, errorOut.slice(0, 300));

          if (attempt <= MP.maxCodeRetries && errorOut) {
            setState("GENERATING_CODE", `AI fixing error output (Attempt ${attempt}/${MP.maxCodeRetries})...`);
            try {
              const fixedCode = await requestGeminiCode(problem, language, currentCode, errorOut);
              currentCode = fixedCode;
              await insertCodeIntoEditor(fixedCode);
              await sleep(600);
              continue; // Re-test with fixed code
            } catch (fixErr) {
              log("AI fix error:", fixErr.message);
            }
          }
        }
      }

      // 2. Click Submit Button ONLY if tests passed cleanly (No Output 👎)
      if (isOutputFailure()) {
        log("Cannot submit: Output 👎 or compilation error is still present on page.");
        if (attempt < MP.maxCodeRetries) {
          setState("GENERATING_CODE", `AI fixing errors before submit...`);
          try {
            const errOut = extractErrorOutput() || (document.body.innerText || "").slice(0, 3000);
            const fixedCode = await requestGeminiCode(problem, language, currentCode, errOut);
            currentCode = fixedCode;
            await insertCodeIntoEditor(fixedCode);
            await sleep(600);
            continue;
          } catch (e) {}
        }
        break;
      }

      const submitBtn = findSubmitButton();
      if (submitBtn && MP.running) {
        setState("RUNNING", "Submitting solution...");
        log("Clicking Submit button...");
        submitBtn.click();

        // 3. Verdict Check: "ACCEPTED"
        const verdictResult = await waitForSubmissionVerdict(30);
        if (!MP.running) return false;

        if (verdictResult.accepted) {
          submissionAccepted = true;
          log(`Problem ${getCurrentLessonName()} ACCEPTED!`);
          break;
        } else {
          log(`Verdict was ${verdictResult.verdict} on attempt ${attempt}`);
          if (attempt <= MP.maxCodeRetries) {
            setState("GENERATING_CODE", `AI fixing code for ${verdictResult.verdict}...`);
            try {
              const fixedCode = await requestGeminiCode(
                problem,
                language,
                currentCode,
                `Submission Verdict: ${verdictResult.verdict}`
              );
              currentCode = fixedCode;
              await insertCodeIntoEditor(fixedCode);
              await sleep(600);
              continue;
            } catch (fixErr) {
              log("AI fix error on verdict:", fixErr.message);
              break;
            }
          }
        }
      } else {
        break;
      }
    }

    if (submissionAccepted) {
      MP.processed.add(lessonKey);
      setState("MARKED_READ", `${getCurrentLessonName()} ACCEPTED!`);
      await sleep(250);
      return true;
    }

    setState("ERROR", `Could not complete ${getCurrentLessonName()} within retries.`);
    return false;
  }

  // --- Chapter Navigation Helpers ---
  function findNextChapterLink() {
    const allLinksAndButtons = [...document.querySelectorAll("a, button, div")];
    const nextChapterLink = allLinksAndButtons.find((el) => {
      const text = el.innerText?.trim() || "";
      return /^next chapter:/i.test(text) || /next chapter\b/i.test(text);
    });
    if (nextChapterLink) return nextChapterLink;

    const nextArrowBtn = allLinksAndButtons.find((el) => {
      const text = el.innerText?.trim();
      return text === "»" || text === ">>" || el.getAttribute("aria-label")?.includes("next chapter");
    });
    if (nextArrowBtn) return nextArrowBtn;

    const courseId = getCourseId();
    const currentChapterId = getChapterId();

    if (courseId) {
      const prefix = `/coursev2/${courseId}/chapter/`;
      const links = [...document.querySelectorAll("a[href]")].filter((a) => {
        try {
          const url = new URL(a.href, location.origin);
          return url.pathname.startsWith(prefix);
        } catch {
          return false;
        }
      });

      if (links.length > 0) {
        const uniqueLinks = [];
        const seenPaths = new Set();
        for (const link of links) {
          const url = new URL(link.href, location.origin);
          if (!seenPaths.has(url.pathname)) {
            seenPaths.add(url.pathname);
            uniqueLinks.push(link);
          }
        }

        const currentIndex = uniqueLinks.findIndex((a) =>
          a.href.includes(`/chapter/${currentChapterId}`)
        );

        if (currentIndex >= 0 && currentIndex + 1 < uniqueLinks.length) {
          return uniqueLinks[currentIndex + 1];
        }
      }
    }

    return null;
  }

  async function moveToNextLesson() {
    const nextBtn = getNextUnreadLesson();
    if (!nextBtn) return false;

    const name = getLessonName(nextBtn);
    log(`Navigating to next lesson in sidebar: ${name}`);
    setState("RUNNING", `Opening: ${name}`);

    nextBtn.click();
    await sleep(800);
    return true;
  }

  async function moveToNextChapter() {
    if (MP.chapterTransitions >= MP.maxChapterTransitions) {
      log("Reached chapter transition safety limit.");
      setState("CHAPTER_COMPLETED", "Safety limit reached.");
      await stopAutomation();
      return false;
    }

    const nextChap = findNextChapterLink();
    if (nextChap) {
      MP.chapterTransitions++;
      const chapName = nextChap.innerText?.trim() || "Next Chapter";
      log(`Opening next chapter: ${chapName}`);
      setState("RUNNING", `Opening next chapter: ${chapName}`);

      nextChap.click();
      await sleep(1500);
      return true;
    }

    log("No further chapters found. Course complete.");
    setState("COURSE_COMPLETED", "All accessible chapters in this course have been completed.");
    await stopAutomation();
    return false;
  }

  // --- Main Full-Automation Loop ---
  async function processChapterLessons() {
    let actionCount = 0;

    while (MP.running && actionCount < MP.maxActionsPerChapter) {
      if (!isExtensionValid()) {
        MP.running = false;
        return;
      }

      actionCount++;

      // Priority 1: Reading lesson
      const markBtn = getMarkAsReadButton();
      if (markBtn) {
        await markCurrentLesson();
        if (!MP.running) return;

        const moved = await moveToNextLesson();
        if (moved) continue;

        log("Chapter reading lessons done. Moving to next chapter...");
        setState("CHAPTER_COMPLETED", "Advancing to next chapter...");
        const nextChapMoved = await moveToNextChapter();
        if (nextChapMoved && MP.running) continue;
        return;
      }

      // Priority 2: Coding problem (Generate -> Run -> Check Output 👎 -> AI Fix -> Submit -> ACCEPTED -> Next)
      if (looksLikeCodingProblem()) {
        const handled = await handleCodingProblemAutonomous();
        if (!MP.running) return;

        if (handled) {
          const moved = await moveToNextLesson();
          if (moved) continue;

          log("All chapter coding problems completed. Moving to next chapter...");
          setState("CHAPTER_COMPLETED", "Advancing to next chapter...");
          const nextChapMoved = await moveToNextChapter();
          if (nextChapMoved && MP.running) continue;
          return;
        }
      }

      // Priority 3: Next unread lesson in sidebar
      const moved = await moveToNextLesson();
      if (moved) {
        continue;
      }

      log("All lessons completed in current chapter. Advancing to next chapter...");
      setState("CHAPTER_COMPLETED", "Advancing to next chapter...");
      const nextChapMoved = await moveToNextChapter();
      if (nextChapMoved && MP.running) {
        continue;
      }
      return;
    }

    if (actionCount >= MP.maxActionsPerChapter) {
      log("Action limit reached for chapter.");
      await stopAutomation();
    }
  }

  async function startAutomation() {
    if (!isExtensionValid()) return;

    MP.running = true;
    MP.stopped = false;

    log("Automation started.");
    setState("RUNNING", "Starting automated flow...");

    try {
      if (MP.busy) return;
      MP.busy = true;

      await processChapterLessons();
    } catch (err) {
      console.error("[MentorPick Auto Error]", err);
      setState("ERROR", err.message || "An error occurred during automation.");
    } finally {
      MP.busy = false;
    }
  }

  async function stopAutomation() {
    MP.running = false;
    MP.stopped = true;
    MP.busy = false;

    setState("STOPPED", "Automation stopped.");
    log("Automation stopped.");
  }

  // --- Message Listener ---
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.action) return false;

    switch (message.action) {
      case "START_AUTOMATION": {
        startAutomation();
        sendResponse({ success: true, message: "Automation started." });
        return true;
      }

      case "STOP_AUTOMATION": {
        stopAutomation();
        sendResponse({ success: true, message: "Automation stopped." });
        return true;
      }

      case "GET_STATUS": {
        const problem = extractCodingProblem();
        const language = detectProgrammingLanguage();
        const errorOutput = extractErrorOutput();

        sendResponse({
          success: true,
          state: MP.state,
          stateDetail: MP.stateDetail,
          running: MP.running,
          chapter: getChapterName() || getChapterId() || "",
          lesson: getCurrentLessonName() || "",
          isCodingProblem: looksLikeCodingProblem(),
          hasMarkAsRead: Boolean(getMarkAsReadButton()),
          language: language,
          problemSummary: problem ? problem.slice(0, 300) : "",
          errorOutput: errorOutput
        });
        return true;
      }

      case "GET_CODING_PROBLEM": {
        const problem = extractCodingProblem();
        const language = detectProgrammingLanguage();
        const errorOutput = extractErrorOutput();

        sendResponse({
          success: Boolean(problem),
          problem: problem || "",
          language: language,
          errorOutput: errorOutput,
          message: problem ? "Problem detected." : "Problem statement not found."
        });
        return true;
      }

      case "INSERT_GENERATED_CODE": {
        insertCodeIntoEditor(message.code || "").then((success) => {
          if (success) {
            setState("CODE_INSERTED", "Code inserted into editor.");
          }
          sendResponse({
            success: success,
            message: success ? "Code inserted successfully." : "Could not insert code into editor."
          });
        });
        return true;
      }

      default:
        return false;
    }
  });

  // SPA navigation observer
  let spaTimer = null;
  const observer = new MutationObserver(() => {
    if (!isExtensionValid()) return;

    if (location.href !== MP.lastUrl) {
      MP.lastUrl = location.href;
      log("URL changed to:", location.href);

      if (spaTimer) clearTimeout(spaTimer);
      spaTimer = setTimeout(() => {
        if (MP.running && !MP.busy) {
          startAutomation();
        }
      }, 500);
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  log("MentorPick High-Speed Smart Content Script initialized.");
})();