/**
 * MentorPick Auto Reader - Popup Controller
 * Full autonomous automation controller.
 */

document.addEventListener("DOMContentLoaded", () => {
  const btnStart = document.getElementById("btnStart");
  const btnStop = document.getElementById("btnStop");
  const btnGenerateCoding = document.getElementById("btnGenerateCoding");

  const statePill = document.getElementById("statePill");
  const lessonInfo = document.getElementById("lessonInfo");
  const statusDesc = document.getElementById("statusDesc");
  const backendStatus = document.getElementById("backendStatus");
  const alertBox = document.getElementById("alertBox");

  let pollInterval = null;

  function showAlert(message, type = "info") {
    if (!message) return;
    alertBox.textContent = message;
    alertBox.className = `alert-box visible alert-${type}`;
  }

  function hideAlert() {
    alertBox.className = "alert-box";
    alertBox.textContent = "";
  }

  function updateStatePill(state) {
    const s = (state || "READY").toUpperCase();
    statePill.textContent = s;
    statePill.className = "state-pill";

    if (s.includes("RUNNING")) {
      statePill.classList.add("running");
    } else if (s.includes("READING") || s.includes("READ")) {
      statePill.classList.add("reading");
    } else if (s.includes("CODING") || s.includes("GENERATING")) {
      statePill.classList.add("coding");
    } else if (s.includes("COMPLETED")) {
      statePill.classList.add("completed");
    } else if (s.includes("ERROR")) {
      statePill.classList.add("error");
    } else if (s.includes("STOPPED")) {
      statePill.classList.add("stopped");
    } else {
      statePill.classList.add("ready");
    }
  }

  async function checkBackend() {
    try {
      const res = await fetch("http://127.0.0.1:3000/health");
      const data = await res.json();
      if (res.ok && data.status === "ok") {
        backendStatus.textContent = `Backend Online (${data.primaryModel || "Gemini"})`;
        backendStatus.className = "backend-badge backend-online";
        return true;
      }
    } catch {
      // Offline
    }
    backendStatus.textContent = "Backend Offline";
    backendStatus.className = "backend-badge backend-offline";
    return false;
  }

  async function sendAction(action, payload = {}) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action, ...payload }, (res) => {
        if (chrome.runtime.lastError) {
          const errMsg = chrome.runtime.lastError.message || "";
          showAlert(errMsg.includes("Receiving end") ? "Please refresh your MentorPick tab to activate." : `Error: ${errMsg}`, "warning");
          resolve(null);
          return;
        }
        resolve(res);
      });
    });
  }

  async function refreshStatus() {
    await checkBackend();

    const response = await sendAction("GET_STATUS");
    if (!response || !response.success) return;

    hideAlert();

    const {
      state,
      stateDetail,
      running,
      chapter,
      lesson,
      isCodingProblem,
      language
    } = response;

    updateStatePill(state || (running ? "RUNNING" : "READY"));

    const chapText = chapter ? chapter : "";
    const lessonText = lesson ? lesson : "";
    if (chapText && lessonText) {
      lessonInfo.textContent = `${chapText} › ${lessonText}`;
    } else if (lessonText) {
      lessonInfo.textContent = lessonText;
    } else if (chapText) {
      lessonInfo.textContent = chapText;
    } else {
      lessonInfo.textContent = "MentorPick Course";
    }

    if (stateDetail) {
      statusDesc.textContent = stateDetail;
    } else if (running) {
      statusDesc.textContent = "Automation is actively processing lessons...";
    } else {
      statusDesc.textContent = isCodingProblem
        ? `Coding problem detected (${language || "Java"}). Ready to automate.`
        : "Ready to automate.";
    }

    btnStart.disabled = Boolean(running);
    btnStop.disabled = !running;
  }

  // Event Listeners
  btnStart.addEventListener("click", async () => {
    hideAlert();
    updateStatePill("RUNNING");
    statusDesc.textContent = "Starting autonomous workflow...";

    const res = await sendAction("START_AUTOMATION");
    if (res && res.success) {
      refreshStatus();
    }
  });

  btnStop.addEventListener("click", async () => {
    hideAlert();
    statusDesc.textContent = "Stopping automation...";

    const res = await sendAction("STOP_AUTOMATION");
    if (res && res.success) {
      updateStatePill("STOPPED");
      statusDesc.textContent = "Automation stopped.";
      btnStart.disabled = false;
    }
  });

  btnGenerateCoding.addEventListener("click", async () => {
    hideAlert();
    const isOnline = await checkBackend();
    if (!isOnline) {
      showAlert("Gemini backend is not running at http://127.0.0.1:3000", "error");
      return;
    }

    updateStatePill("CODING");
    statusDesc.textContent = "Reading coding problem from page...";

    const probRes = await sendAction("GET_CODING_PROBLEM");
    if (!probRes || !probRes.problem) {
      showAlert("No coding problem found on this page.", "warning");
      statusDesc.textContent = "Problem statement not found.";
      updateStatePill("READY");
      return;
    }

    updateStatePill("GENERATING");
    statusDesc.textContent = `Generating code in ${probRes.language || "Java"}...`;

    try {
      const response = await fetch("http://127.0.0.1:3000/generate-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          problem: probRes.problem,
          language: probRes.language || "Java"
        })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Gemini code generation failed.");
      }

      statusDesc.textContent = "Inserting code into editor...";
      const insertRes = await sendAction("INSERT_GENERATED_CODE", { code: data.code });

      if (insertRes && insertRes.success) {
        updateStatePill("COMPLETED");
        statusDesc.textContent = "Code inserted successfully.";
      } else {
        showAlert("Code was generated but could not be inserted into editor.", "warning");
        statusDesc.textContent = "Insertion failed.";
      }
    } catch (err) {
      showAlert(`Error: ${err.message}`, "error");
      statusDesc.textContent = `Failed: ${err.message}`;
      updateStatePill("ERROR");
    }
  });

  refreshStatus();
  pollInterval = setInterval(refreshStatus, 2000);

  window.addEventListener("unload", () => {
    if (pollInterval) clearInterval(pollInterval);
  });
});