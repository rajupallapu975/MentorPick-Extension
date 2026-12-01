/**
 * MentorPick Auto Reader - Background Service Worker (Manifest V3)
 * Handles message routing, MAIN-world scripting for Monaco/CodeMirror, auto-injection, and error handling.
 */

// Function executed in the webpage's MAIN world to access window.monaco / CodeMirror directly
function executeMainWorldInsertion(codeToInsert) {
  try {
    // 1. Monaco Editor (global instance)
    if (window.monaco && window.monaco.editor) {
      const editors = typeof window.monaco.editor.getEditors === "function" ? window.monaco.editor.getEditors() : [];
      if (editors.length > 0 && typeof editors[0].setValue === "function") {
        editors[0].setValue(codeToInsert);
        return { success: true, method: "monaco.editor.getEditors()[0].setValue" };
      }
      const models = typeof window.monaco.editor.getModels === "function" ? window.monaco.editor.getModels() : [];
      if (models.length > 0 && typeof models[0].setValue === "function") {
        models[0].setValue(codeToInsert);
        return { success: true, method: "monaco.editor.getModels()[0].setValue" };
      }
    }

    // 2. Monaco instance bound to DOM elements
    const monacoNodes = document.querySelectorAll(".monaco-editor");
    for (const node of monacoNodes) {
      if (node.__monacoEditor && typeof node.__monacoEditor.setValue === "function") {
        node.__monacoEditor.setValue(codeToInsert);
        return { success: true, method: "node.__monacoEditor.setValue" };
      }
    }

    // 3. CodeMirror 5
    const cmElement = document.querySelector(".CodeMirror");
    if (cmElement && cmElement.CodeMirror && typeof cmElement.CodeMirror.setValue === "function") {
      cmElement.CodeMirror.setValue(codeToInsert);
      return { success: true, method: "CodeMirror.setValue" };
    }

    // 4. Ace Editor
    if (window.ace && typeof window.ace.edit === "function") {
      const aceEl = document.querySelector(".ace_editor");
      if (aceEl) {
        const editor = window.ace.edit(aceEl);
        if (editor && typeof editor.setValue === "function") {
          editor.setValue(codeToInsert, 1);
          return { success: true, method: "ace.setValue" };
        }
      }
    }

    return { success: false, method: "none" };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Helper to query active tab
async function getActiveMentorPickTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab?.id) {
      return { tab: null, error: "No active tab found." };
    }
    if (!tab.url || !tab.url.startsWith("https://mentorpick.com/")) {
      return { tab, error: "Active tab is not on mentorpick.com." };
    }
    return { tab, error: null };
  } catch (err) {
    return { tab: null, error: err.message || "Failed to query active tab." };
  }
}

// Forward message to active tab with auto-injection fallback
async function forwardToActiveTab(message) {
  const { tab, error } = await getActiveMentorPickTab();
  if (error || !tab) {
    return { success: false, message: error || "No active tab found." };
  }

  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tab.id, message, async (response) => {
      if (chrome.runtime.lastError) {
        const lastErr = chrome.runtime.lastError.message || "";
        if (lastErr.includes("Receiving end does not exist") || lastErr.includes("Could not establish connection")) {
          // Attempt auto-injecting content.js
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              files: ["content.js"]
            });
            // Retry message after small delay
            setTimeout(() => {
              chrome.tabs.sendMessage(tab.id, message, (retryResponse) => {
                if (chrome.runtime.lastError) {
                  resolve({
                    success: false,
                    message: "Please refresh the MentorPick tab to activate the extension.",
                    needRefresh: true
                  });
                } else {
                  resolve(retryResponse || { success: true });
                }
              });
            }, 300);
            return;
          } catch (injectErr) {
            resolve({
              success: false,
              message: "Please refresh the MentorPick tab to activate the extension.",
              needRefresh: true
            });
            return;
          }
        }

        resolve({
          success: false,
          message: `Extension error: ${lastErr}`,
          error: lastErr
        });
        return;
      }
      resolve(response || { success: true });
    });
  });
}

// Message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) {
    return false;
  }

  // Health check
  if (message.action === "CHECK_BACKEND") {
    fetch("http://127.0.0.1:3000/health")
      .then((res) => res.json())
      .then((data) => sendResponse({ success: true, data }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // Execute insertion in MAIN world (bypasses CSP restrictions on page)
  if (message.action === "INSERT_CODE_MAIN_WORLD") {
    (async () => {
      const tabId = sender.tab ? sender.tab.id : (await getActiveMentorPickTab()).tab?.id;
      if (!tabId) {
        sendResponse({ success: false, message: "No tab found." });
        return;
      }

      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: executeMainWorldInsertion,
          args: [message.code || ""]
        });

        const result = results?.[0]?.result || { success: false };
        sendResponse(result);
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // Tab forwarding actions
  const forwardActions = [
    "START_AUTOMATION",
    "START_MARK_AS_READ",
    "STOP_AUTOMATION",
    "CONTINUE_AUTOMATION",
    "GET_STATUS",
    "GET_CODING_PROBLEM",
    "INSERT_GENERATED_CODE",
    "REFINE_CODE"
  ];

  if (forwardActions.includes(message.action)) {
    const forwardedMessage = { ...message };
    if (forwardedMessage.action === "START_MARK_AS_READ") {
      forwardedMessage.action = "START_AUTOMATION";
    }

    forwardToActiveTab(forwardedMessage).then((result) => {
      sendResponse(result);
    });
    return true;
  }

  return false;
});