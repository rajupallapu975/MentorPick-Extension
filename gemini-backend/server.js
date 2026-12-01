require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const PORT = 3000;

const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-3.8-flash"];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || origin.startsWith("chrome-extension://") || origin.startsWith("http://127.0.0.1") || origin.startsWith("http://localhost")) {
      callback(null, true);
    } else {
      callback(null, true);
    }
  }
}));

app.use(express.json({ limit: "2mb" }));

if (!process.env.GEMINI_API_KEY) {
  console.error("Missing GEMINI_API_KEY in .env file. Please add your key to gemini-backend/.env");
  process.exit(1);
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
});

/**
 * Strips markdown code fences (```java ... ```) AND auto-fixes Java 'public class Solution' errors.
 */
function cleanGeneratedCode(rawText, language = "Java") {
  if (!rawText || typeof rawText !== "string") return "";

  let cleaned = rawText.trim();

  // 1. Remove markdown code fences
  cleaned = cleaned.replace(/^```[a-zA-Z0-9_+#-]*\r?\n?/i, "");
  cleaned = cleaned.replace(/\r?\n?```$/i, "");
  cleaned = cleaned.trim();

  // 2. JAVA COMPILATION RULE AUTO-FIX:
  // Convert 'public class Solution' or 'public class GfG' to 'class Solution' / 'class GfG'
  // (In Java, only 'public class Main' can be public inside Main.java)
  if (language.toLowerCase().includes("java")) {
    cleaned = cleaned.replace(/\bpublic\s+class\s+(?!Main\b)([A-Za-z0-9_$]+)/g, "class $1");
  }

  return cleaned.trim();
}

/**
 * Fast generation across fallback chain
 */
async function generateWithFallback(promptContents, language) {
  const modelsToTry = [
    PRIMARY_MODEL,
    ...FALLBACK_MODELS.filter((m) => m !== PRIMARY_MODEL)
  ];

  let lastError = null;

  for (const modelName of modelsToTry) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: promptContents,
      });

      const rawCode = response.text || "";
      const cleanedCode = cleanGeneratedCode(rawCode, language);

      if (cleanedCode) {
        return { code: cleanedCode, model: modelName };
      }
    } catch (err) {
      lastError = err;
      const errMsg = err?.message || "";
      console.warn(`[Gemini API] '${modelName}' failed (${errMsg.slice(0, 100)}...). Trying next fallback...`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  throw lastError || new Error("All Gemini models in fallback chain failed to generate code.");
}

// Health check endpoint
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    message: "Gemini backend is running",
    primaryModel: PRIMARY_MODEL,
    supportedModels: FALLBACK_MODELS
  });
});

// Code generation and error correction endpoint
app.post("/generate-code", async (req, res) => {
  try {
    const { problem, language, previousCode, errorOutput, action } = req.body;

    if (
      typeof problem !== "string" ||
      !problem.trim() ||
      typeof language !== "string" ||
      !language.trim()
    ) {
      return res.status(400).json({
        error: "Please provide a problem statement and programming language.",
      });
    }

    const isCorrection = action === "correct" || Boolean(previousCode && errorOutput);

    // Smart problem requirements detection
    const isFunctionOnly = /complete the (function|given method)|don't write the full code|hidden code|just complete/i.test(problem);
    const hasProhibited = /prohibited keywords/i.test(problem);
    const isRecursive = /recursive|recursion/i.test(problem);

    const modeRules = [];
    if (language.toLowerCase().includes("java")) {
      modeRules.push("JAVA COMPILATION RULE: Do NOT use 'public class Solution' or 'public class GfG'. Only 'public class Main' is allowed to be public in Java. Use 'class Solution' or 'class GfG' without the public modifier.");
      modeRules.push("IMPORTANT: Include required import statements if using Scanner, List, ArrayList, Arrays, etc. (e.g., import java.util.*; import java.io.*;)");
    }

    if (isFunctionOnly) {
      modeRules.push("CRITICAL INSTRUCTION: This is a FUNCTION-ONLY question. Do NOT write a main() method, do NOT write class Main, do NOT write I/O reading (Scanner/BufferedReader) unless completing a helper method. Only complete or return the requested method/function.");
    } else {
      modeRules.push("Write a complete solution reading from stdin and printing to stdout.");
    }

    if (hasProhibited || isRecursive) {
      modeRules.push("STRICT CONSTRAINT: Use RECURSION ONLY. Do NOT use loops (for, while, do). Comply with all prohibited keywords.");
    }

    let promptContents;

    if (isCorrection) {
      promptContents = [
        `Target Language: ${language}`,
        ...modeRules,
        "Fix the code below to resolve compilation error / missing symbol / test failure. Return ONLY raw source code without markdown fences.",
        "",
        "--- PROBLEM STATEMENT ---",
        problem.trim(),
        "",
        "--- PREVIOUS CODE ---",
        (previousCode || "").trim(),
        "",
        "--- COMPILER / TEST FAILURE ERROR OUTPUT ---",
        (errorOutput || "").trim()
      ].join("\n");
    } else {
      promptContents = [
        `Target Language: ${language}`,
        ...modeRules,
        "Return ONLY raw source code ready to run without markdown fences.",
        "",
        "--- PROBLEM STATEMENT ---",
        problem.trim()
      ].join("\n");
    }

    const result = await generateWithFallback(promptContents, language);

    res.json({
      code: result.code,
      model: result.model,
      action: isCorrection ? "corrected" : "generated"
    });
  } catch (error) {
    const errorMsg = error?.message || "Unknown error";
    console.error("Gemini request failed completely:", errorMsg);

    if (errorMsg.includes("API_KEY_INVALID") || errorMsg.includes("401") || errorMsg.includes("403")) {
      return res.status(401).json({
        error: "Invalid or expired Gemini API key. Please check your gemini-backend/.env file.",
      });
    } else if (errorMsg.includes("RESOURCE_EXHAUSTED") || errorMsg.includes("429")) {
      return res.status(429).json({
        error: "Gemini API rate limit exceeded. Please wait a moment and try again.",
      });
    }

    res.status(500).json({
      error: `Gemini code generation failed: ${errorMsg}`,
    });
  }
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`MentorPick High-Speed Smart Backend active at http://127.0.0.1:${PORT} [Primary: ${PRIMARY_MODEL}]`);
});