import { useState, useEffect, useRef, useCallback, useMemo } from "react";

// ── Constants ──
const MODE = { PRACTICE: "practice", TEST: "test", GATE: "gate" };
const SCREEN = { SETUP: "setup", LOADING: "loading", EXAM: "exam", CONFIRM: "confirm", RESULTS: "results", HISTORY: "history" };
const Q_STATUS = { NOT_VISITED: 0, NOT_ANSWERED: 1, ANSWERED: 2, MARKED: 3, MARKED_ANSWERED: 4 };

// Persistence keys
const STORE_ACTIVE = "examforge:active:v1";
const STORE_HISTORY = "examforge:history:v1";
const HISTORY_LIMIT = 50;
const MAX_QUESTIONS = 40;
const SOURCE_LIMIT = 12000;

// Safe wrappers around localStorage (may be blocked or full)
const store = {
  async get(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  },
  async set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
  },
  async del(key) {
    try { localStorage.removeItem(key); return true; } catch { return false; }
  },
};

// GATE question types
const QTYPE = { MCQ: "MCQ", MSQ: "MSQ", NAT: "NAT" };

// GATE marking scheme: negative marking only on MCQ (−1/3 of marks for 1-mark, −2/3 for 2-mark).
// MSQ and NAT carry no negative marking.
const gateNegative = (q) => {
  if (q.type !== QTYPE.MCQ) return 0;
  return q.marks === 2 ? -2 / 3 : -1 / 3;
};
const PDFJS_SRC = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
const PDFJS_WORKER = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
const TESSERACT_SRC = "https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.1.1/tesseract.min.js";
const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i;

// ── Theme ──
const T = {
  bg: "#0b0e14", surface: "#141821", card: "#1a1f2e", border: "#252b3b",
  accent: "#4f6ef7", accentDim: "#3a4f9e",
  green: "#22c55e", greenDim: "#14532d",
  red: "#ef4444", redDim: "#450a0a",
  amber: "#f59e0b", amberDim: "#451a03",
  purple: "#a78bfa",
  text: "#e2e8f0", textDim: "#64748b", textMuted: "#475569",
  white: "#ffffff",
};

// ── Utilities ──
const fmt = (s) => {
  if (s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
};

const pct = (n, d) => (d === 0 ? 0 : Math.round((n / d) * 100));

// Normalize a raw model question into a consistent internal shape.
// Defaults to MCQ/1-mark if fields are missing so non-GATE flows are unaffected.
const LETTERS = ["A", "B", "C", "D"];
const hasAllOptions = (o) => !!o && LETTERS.every(k => o[k] !== undefined && o[k] !== "");

const normalizeQuestion = (raw, isGate) => {
  const q = { ...raw };
  q.difficulty = String(q.difficulty || "medium").toLowerCase();
  if (!["easy", "medium", "hard"].includes(q.difficulty)) q.difficulty = "medium";

  let type = isGate ? String(q.type || "MCQ").toUpperCase() : QTYPE.MCQ;
  if (!Object.values(QTYPE).includes(type)) type = QTYPE.MCQ;
  q.type = type;
  q.marks = isGate && Number(q.marks) === 2 ? 2 : 1;
  if (!q.question) q.__invalid = true;

  if (type === QTYPE.NAT) {
    q.options = undefined;
    const parsedAns = Number(q.answer ?? q.correct);
    q.answer = parsedAns;
    q.tolerance = typeof q.tolerance === "number" ? Math.abs(q.tolerance) : 0.01;
    q.unit = q.unit || "";
    if ((raw.answer ?? raw.correct ?? "") === "" || !Number.isFinite(parsedAns)) q.__invalid = true;
  } else if (type === QTYPE.MSQ) {
    let c = q.correct;
    if (typeof c === "string") c = c.split(/[,\s]+/).filter(Boolean);
    q.correct = Array.isArray(c) ? [...new Set(c.map(x => String(x).trim().toUpperCase()))].filter(x => LETTERS.includes(x)).sort() : [];
    if (q.correct.length === 0 || !hasAllOptions(q.options)) q.__invalid = true;
  } else {
    q.correct = String(q.correct || "").trim().toUpperCase();
    if (!LETTERS.includes(q.correct) || !hasAllOptions(q.options)) q.__invalid = true;
  }
  return q;
};

// Cover the whole source when it is too long to send in full
const sampleText = (text, limit = SOURCE_LIMIT, parts = 6) => {
  if (text.length <= limit) return text;
  const size = Math.floor(limit / parts);
  const step = (text.length - size) / (parts - 1);
  return Array.from({ length: parts }, (_, i) => text.substr(Math.round(i * step), size)).join("\n...\n");
};

// Is the user's response to a question correct? sel shape depends on type.
const isResponseCorrect = (q, sel) => {
  if (sel === undefined || sel === null || sel === "") return false;
  if (q.type === QTYPE.NAT) {
    const v = parseFloat(sel);
    if (Number.isNaN(v)) return false;
    return Math.abs(v - q.answer) <= (q.tolerance ?? 0.01) + 1e-9;
  }
  if (q.type === QTYPE.MSQ) {
    const arr = Array.isArray(sel) ? [...sel].sort() : [];
    return arr.length === q.correct.length && arr.every((x, i) => x === q.correct[i]);
  }
  return sel === q.correct;
};

// Did the user attempt this question? (vs. left blank)
const hasResponse = (q, sel) => {
  if (sel === undefined || sel === null) return false;
  if (q.type === QTYPE.MSQ) return Array.isArray(sel) && sel.length > 0;
  if (q.type === QTYPE.NAT) return String(sel).trim() !== "";
  return sel !== "";
};

// Human-readable correct answer for review.
const correctAnswerText = (q) => {
  if (q.type === QTYPE.NAT) return `${q.answer}${q.unit ? " " + q.unit : ""}${q.tolerance ? ` (±${q.tolerance})` : ""}`;
  if (q.type === QTYPE.MSQ) return q.correct.join(", ");
  return `${q.correct}. ${q.options?.[q.correct] ?? ""}`;
};

// Stable-ish fingerprint of a question for de-duplication across regenerations
const fingerprint = (q) =>
  (q.question || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

// Load an external script once, return a promise
const scriptCache = {};
const loadScript = (src) => {
  scriptCache[src] ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();
      delete scriptCache[src];
      reject(new Error("Failed to load the file reader. Check your connection."));
    };
    document.head.appendChild(s);
  });
  return scriptCache[src];
};

// ── Subcomponents ──

function StatusLegend({ items }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 8 }}>
      {items.map((it, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: T.textDim }}>
          <span style={{
            width: 14, height: 14, borderRadius: 3, display: "inline-block",
            background: it.bg, border: `1.5px solid ${it.border || it.bg}`,
          }} />
          {it.label}
        </div>
      ))}
    </div>
  );
}

function QuestionPalette({ questions, statuses, current, onJump }) {
  const getStyle = (idx) => {
    const s = statuses[idx];
    const isCurrent = idx === current;
    let bg = T.surface, brd = T.border, col = T.textDim;
    if (s === Q_STATUS.ANSWERED) { bg = T.greenDim; brd = T.green; col = T.green; }
    else if (s === Q_STATUS.MARKED) { bg = T.amberDim; brd = T.amber; col = T.amber; }
    else if (s === Q_STATUS.MARKED_ANSWERED) { bg = "#2d1a4e"; brd = T.purple; col = T.purple; }
    else if (s === Q_STATUS.NOT_ANSWERED) { bg = T.redDim; brd = T.red; col = T.red; }
    return {
      width: 36, height: 36, borderRadius: 6,
      border: `2px solid ${isCurrent ? T.white : brd}`,
      background: bg, color: isCurrent ? T.white : col,
      display: "flex", alignItems: "center", justifyContent: "center",
      fontSize: 13, fontWeight: 700, cursor: "pointer",
      boxShadow: isCurrent ? `0 0 0 2px ${T.accent}` : "none",
      transition: "all 0.15s",
    };
  };
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 600, color: T.textDim, marginBottom: 10, textTransform: "uppercase", letterSpacing: 1 }}>
        Questions
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 6 }}>
        {questions.map((_, i) => (
          <button key={i} onClick={() => onJump(i)} style={getStyle(i)}>{i + 1}</button>
        ))}
      </div>
      <StatusLegend items={[
        { bg: T.greenDim, border: T.green, label: "Answered" },
        { bg: T.redDim, border: T.red, label: "Not Answered" },
        { bg: T.amberDim, border: T.amber, label: "Marked" },
        { bg: "#2d1a4e", border: T.purple, label: "Marked + Answered" },
        { bg: T.surface, border: T.border, label: "Not Visited" },
      ]} />
    </div>
  );
}

function TimerDisplay({ seconds, label, warn, lowThreshold = 10 }) {
  const isLow = warn && seconds <= lowThreshold && seconds > 0;
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: 6,
      padding: "6px 14px", borderRadius: 8,
      background: isLow ? T.redDim : T.surface,
      border: `1px solid ${isLow ? T.red : T.border}`,
      animation: isLow ? "pulse 1s infinite" : "none",
    }}>
      <span style={{ fontSize: 11, color: T.textDim, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</span>
      <span style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: "tabular-nums", color: isLow ? T.red : T.text }}>{fmt(seconds)}</span>
    </div>
  );
}

function ScoreRing({ score, total, size = 120 }) {
  const p = pct(score, total);
  const r = (size - 12) / 2;
  const c = 2 * Math.PI * r;
  const offset = c - (p / 100) * c;
  const color = p >= 70 ? T.green : p >= 40 ? T.amber : T.red;
  return (
    <div style={{ position: "relative", width: size, height: size }}>
      <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={T.border} strokeWidth={6} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={6}
          strokeLinecap="round" strokeDasharray={c} strokeDashoffset={offset}
          style={{ transition: "stroke-dashoffset 1s ease" }} />
      </svg>
      <div style={{
        position: "absolute", inset: 0, display: "flex", flexDirection: "column",
        alignItems: "center", justifyContent: "center",
      }}>
        <span style={{ fontSize: 28, fontWeight: 800, color }}>{p}%</span>
        <span style={{ fontSize: 12, color: T.textDim }}>{score}/{total}</span>
      </div>
    </div>
  );
}

function StatCard({ label, value, sub, color }) {
  return (
    <div style={{
      background: T.card, borderRadius: 10, padding: "16px 14px",
      border: `1px solid ${T.border}`, flex: 1, minWidth: 100,
    }}>
      <div style={{ fontSize: 22, fontWeight: 800, color: color || T.text, fontVariantNumeric: "tabular-nums" }}>{value}</div>
      <div style={{ fontSize: 12, color: T.textDim, marginTop: 4 }}>{label}</div>
      {sub && <div style={{ fontSize: 11, color: T.textMuted, marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

// ── Main App ──
export default function App() {
  // Setup state
  const [screen, setScreen] = useState(SCREEN.SETUP);
  const [pdfName, setPdfName] = useState("");
  const [pdfPages, setPdfPages] = useState(0);
  const [extractedText, setExtractedText] = useState("");
  const [pageTexts, setPageTexts] = useState([]);   // per-page cleaned text
  const [pageMode, setPageMode] = useState("all");   // "all" | "range"
  const [pageFrom, setPageFrom] = useState(1);
  const [pageTo, setPageTo] = useState(1);
  const [extracting, setExtracting] = useState(false);
  const [numQ, setNumQ] = useState(10);
  const [mode, setMode] = useState(MODE.TEST);
  const [testMinutes, setTestMinutes] = useState(15);
  // GATE: total paper duration in minutes (real GATE = 180; allow shorter custom papers)
  const [gateMinutes, setGateMinutes] = useState(60);
  // Difficulty for Test/Practice modes: "easy" | "medium" | "hard" | "mixed"
  const [difficulty, setDifficulty] = useState("mixed");
  // Practice can optionally run a single overall countdown for the whole session
  const [practiceTimed, setPracticeTimed] = useState(false);
  const [practiceMinutes, setPracticeMinutes] = useState(15);

  const isGate = mode === MODE.GATE;
  // Whole-session countdown: Test always, GATE always, or timed Practice.
  const usesCountdown = mode === MODE.TEST || mode === MODE.GATE || (mode === MODE.PRACTICE && practiceTimed);
  const isTimed = mode === MODE.TEST || mode === MODE.GATE;
  const [error, setError] = useState("");
  const [loadingMsg, setLoadingMsg] = useState("");
  const fileInputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(null); // 0..100 while OCR runs, else null
  const [sourceKind, setSourceKind] = useState("pdf");   // "pdf" | "image"

  // Uniqueness tracking — fingerprints of every question seen this session
  const [seenFingerprints, setSeenFingerprints] = useState([]);
  const [examName, setExamName] = useState(""); // source of the exam on screen

  // Exam state
  const [questions, setQuestions] = useState([]);
  const [current, setCurrent] = useState(0);
  const [selections, setSelections] = useState({});
  const [statuses, setStatuses] = useState([]);
  const [submittedPractice, setSubmittedPractice] = useState({});

  // Timers
  const [countdownLeft, setCountdownLeft] = useState(0);
  const [totalElapsed, setTotalElapsed] = useState(0);
  const [totalTimeLimit, setTotalTimeLimit] = useState(0);
  const totalTimerRef = useRef(null);
  const [qTimes, setQTimes] = useState({});
  const qStartRef = useRef(Date.now());

  // Results
  const [results, setResults] = useState(null);

  // Persistence
  const [history, setHistory] = useState([]);
  const [resumeData, setResumeData] = useState(null); // pending in-progress session offered on load
  const [pendingDelete, setPendingDelete] = useState(null); // history delete awaiting confirmation
  const [storageReady, setStorageReady] = useState(false);
  const restoringRef = useRef(false); // suppress auto-save while we hydrate state

  // Sidebar toggle for mobile
  const [showPalette, setShowPalette] = useState(false);

  // ── Timer management ──
  const clearTimers = useCallback(() => {
    if (totalTimerRef.current) { clearInterval(totalTimerRef.current); totalTimerRef.current = null; }
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  // Returns the updated times so callers can use them before the next render
  const recordQTime = useCallback((qIdx) => {
    if (submittedPractice[qIdx]) return qTimes; // clock stopped when checked
    const elapsed = Math.round((Date.now() - qStartRef.current) / 1000);
    const next = { ...qTimes, [qIdx]: (qTimes[qIdx] || 0) + elapsed };
    qStartRef.current = Date.now();
    setQTimes(next);
    return next;
  }, [qTimes, submittedPractice]);

  const startTotalTimer = useCallback(() => {
    clearTimers();
    setTotalElapsed(0);
    totalTimerRef.current = setInterval(() => setTotalElapsed(t => t + 1), 1000);
  }, []);

  // Resume the elapsed-only timer from a saved elapsed value
  const startTotalTimerFrom = useCallback((elapsed) => {
    clearTimers();
    setTotalElapsed(elapsed);
    totalTimerRef.current = setInterval(() => setTotalElapsed(t => t + 1), 1000);
  }, []);

  // Single whole-session countdown (Test, GATE paper, or timed Practice).
  // Also tracks elapsed for the time-per-question chart.
  const startCountdown = useCallback((totalSeconds) => {
    clearTimers();
    setCountdownLeft(totalSeconds);
    setTotalElapsed(0);
    totalTimerRef.current = setInterval(() => {
      setTotalElapsed(t => t + 1);
      setCountdownLeft(t => {
        if (t <= 1) { return 0; }
        return t - 1;
      });
    }, 1000);
  }, []);

  // Resume the countdown from a saved remaining/elapsed pair
  const startCountdownFrom = useCallback((remaining, elapsed) => {
    clearTimers();
    setCountdownLeft(remaining);
    setTotalElapsed(elapsed);
    totalTimerRef.current = setInterval(() => {
      setTotalElapsed(t => t + 1);
      setCountdownLeft(t => {
        if (t <= 1) { return 0; }
        return t - 1;
      });
    }, 1000);
  }, []);

  // Start the correct timer for the current mode from a fresh start.
  const startModeTimer = useCallback((m = mode) => {
    if (m === MODE.TEST) startCountdown(testMinutes * 60);
    else if (m === MODE.GATE) startCountdown(gateMinutes * 60);
    else if (m === MODE.PRACTICE && practiceTimed) startCountdown(practiceMinutes * 60);
    else startTotalTimer();
  }, [mode, testMinutes, gateMinutes, practiceMinutes, practiceTimed, startCountdown, startTotalTimer]);

  // Whole-session countdown expiry → auto-submit (Test, GATE paper, or timed Practice)
  useEffect(() => {
    if ((mode === MODE.TEST || mode === MODE.GATE || (mode === MODE.PRACTICE && practiceTimed)) &&
        (screen === SCREEN.EXAM || screen === SCREEN.CONFIRM) && countdownLeft === 0 && totalTimerRef.current && questions.length > 0) {
      finishExam();
    }
  }, [countdownLeft, screen]);

  // ── Persistence: load history + any in-progress session on mount ──
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [hist, active] = await Promise.all([
        store.get(STORE_HISTORY),
        store.get(STORE_ACTIVE),
      ]);
      if (cancelled) return;
      if (Array.isArray(hist)) setHistory(hist);
      if (active && active.questions && active.questions.length) setResumeData(active);
      setStorageReady(true);
    })();
    return () => { cancelled = true; };
  }, []);

  // ── Auto-save the in-progress session whenever meaningful state changes ──
  useEffect(() => {
    if (!storageReady || restoringRef.current) return;
    if (screen !== SCREEN.EXAM || questions.length === 0) return;
    const snapshot = {
      savedAt: Date.now(),
      screen: SCREEN.EXAM,
      mode, difficulty,
      testMinutes, gateMinutes, practiceTimed, practiceMinutes,
      pdfName, pdfPages, extractedText,
      pageTexts, pageMode, pageFrom, pageTo, sourceKind, examName,
      seenFingerprints,
      questions, current, selections, statuses, submittedPractice,
      qTimes, totalElapsed, countdownLeft, usesCountdown,
    };
    store.set(STORE_ACTIVE, snapshot);
  }, [storageReady, screen, questions, current, selections, statuses, submittedPractice,
      qTimes, totalElapsed, countdownLeft]);

  // Clear the saved in-progress session (called on finish / reset / discard)
  const clearActive = useCallback(() => { store.del(STORE_ACTIVE); }, []);

  // ── Source extraction: PDF via pdf.js, images via Tesseract OCR ──
  const isImageFile = (file) =>
    (file.type && file.type.startsWith("image/")) || IMAGE_EXT.test(file.name || "");

  const resetSourceState = useCallback((file, kind) => {
    setError("");
    setExtracting(true);
    setSourceKind(kind);
    setPdfName(file.name);
    setExtractedText("");
    setPageTexts([]);
    setPdfPages(0);
    setPageMode("all");
    setOcrProgress(kind === "image" ? 0 : null);
    setSeenFingerprints([]); // new source ⇒ reset uniqueness history
  }, []);

  const extractPdf = useCallback(async (file) => {
    resetSourceState(file, "pdf");
    try {
      await loadScript(PDFJS_SRC);
      const pdfjsLib = window.pdfjsLib;
      if (!pdfjsLib) throw new Error("PDF engine unavailable. Reload and try again.");
      pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;

      const buf = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise;
      const pages = [];
      for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        const pageText = content.items.map(it => it.str).join(" ")
          .replace(/[ \t]+/g, " ").trim();
        pages.push(pageText);
      }
      const cleaned = pages.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
      if (cleaned.length < 50) {
        throw new Error("Couldn't read enough text. This PDF may be scanned/image-only — try uploading it as an image instead so it can be OCR'd.");
      }
      setPageTexts(pages);
      setExtractedText(cleaned);
      setPdfPages(pdf.numPages);
      setPageFrom(1);
      setPageTo(pdf.numPages);
    } catch (e) {
      setError(e.message || "Failed to read PDF.");
      setPdfName("");
    } finally {
      setExtracting(false);
    }
  }, [resetSourceState]);

  const extractImage = useCallback(async (file) => {
    resetSourceState(file, "image");
    try {
      await loadScript(TESSERACT_SRC);
      const Tesseract = window.Tesseract;
      if (!Tesseract) throw new Error("OCR engine unavailable. Reload and try again.");

      const url = URL.createObjectURL(file);
      let text = "";
      try {
        const { data } = await Tesseract.recognize(url, "eng", {
          logger: (m) => {
            if (m.status === "recognizing text" && typeof m.progress === "number") {
              setOcrProgress(Math.round(m.progress * 100));
            }
          },
        });
        text = (data?.text || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
      } finally {
        URL.revokeObjectURL(url);
      }

      if (text.length < 50) {
        throw new Error("Couldn't read enough text from this image. Use a sharper, higher-contrast photo of printed or clearly handwritten text.");
      }
      // A single image is one "page"
      setPageTexts([text]);
      setExtractedText(text);
      setPdfPages(1);
      setPageFrom(1);
      setPageTo(1);
    } catch (e) {
      setError(e.message || "Failed to read image.");
      setPdfName("");
    } finally {
      setExtracting(false);
      setOcrProgress(null);
    }
  }, [resetSourceState]);

  const extractFile = useCallback((file) => {
    if (!file || extracting) return;
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
    if (isPdf) return extractPdf(file);
    if (isImageFile(file)) return extractImage(file);
    setError("Unsupported file. Upload a PDF or an image (PNG, JPG, WEBP, etc.).");
  }, [extracting, extractPdf, extractImage]);

  const onFilePick = (e) => {
    const f = e.target.files?.[0];
    if (f) extractFile(f);
    e.target.value = ""; // let the same file be picked again
  };

  const onDrop = (e) => {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) extractFile(f);
  };

  // ── Generate questions ──
  // Effective source text based on page selection ("all" or an inclusive range)
  const sourceText = useMemo(() => {
    if (pageMode === "all" || !pageTexts.length) return extractedText;
    const lo = Math.max(1, Math.min(pageFrom || 1, pageTexts.length));
    const hi = Math.min(pageTexts.length, Math.max(pageTo || lo, lo));
    return pageTexts.slice(lo - 1, hi).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  }, [pageMode, pageTexts, pageFrom, pageTo, extractedText]);

  const generate = async (excludeList = seenFingerprints) => {
    if (!extractedText || extractedText.trim().length < 50) {
      setError("Upload a readable PDF first.");
      return;
    }
    if (pageMode === "range") {
      const lo = pageFrom, hi = pageTo;
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 1 || hi < lo || hi > pdfPages) {
        setError(`Enter a valid page range between 1 and ${pdfPages}.`);
        return;
      }
      if (!sourceText || sourceText.trim().length < 50) {
        setError("The selected pages don't contain enough text. Widen the range.");
        return;
      }
    }
    if (!Number.isInteger(numQ) || numQ < 1 || numQ > MAX_QUESTIONS) {
      setError(`Enter a number of questions from 1 to ${MAX_QUESTIONS}.`);
      return;
    }
    if (mode === MODE.TEST && (!Number.isInteger(testMinutes) || testMinutes < 1)) {
      setError("Enter a valid total time (1 minute or more).");
      return;
    }
    if (mode === MODE.PRACTICE && practiceTimed && (!Number.isInteger(practiceMinutes) || practiceMinutes < 1)) {
      setError("Enter a valid total time (1 minute or more).");
      return;
    }
    setError("");
    setLoadingMsg(excludeList.length
      ? "Generating a fresh, non-repeating set..."
      : isGate ? "Crafting GATE-level MCQ / MSQ / NAT questions..." : "Analyzing material and crafting exam-quality MCQs...");
    setScreen(SCREEN.LOADING);

    // Seed forces variation across runs even with identical source + count
    const seed = Math.random().toString(36).slice(2, 10);

    // Tell the model what NOT to repeat (truncate to keep prompt lean)
    const avoidBlock = excludeList.length
      ? `\n\nDO NOT repeat, paraphrase, or closely mirror any of these already-used question stems (generate entirely different questions probing different concepts/sections):\n${excludeList.slice(-120).map((f, i) => `${i + 1}. ${f}`).join("\n")}`
      : "";

    const diffDirective = {
      easy: "- ALL questions must be EASY: test foundational understanding and direct application. Tag every question \"easy\".",
      medium: "- ALL questions must be MEDIUM difficulty: require solid reasoning and multi-concept application. Tag every question \"medium\".",
      hard: "- ALL questions must be HARD: demand deep analysis, synthesis, and multi-step reasoning with subtle distractors. Tag every question \"hard\".",
      mixed: "- Vary difficulty: 30% easy, 40% medium, 30% hard. Tag each question accordingly.",
    }[difficulty] || "- Vary difficulty: 30% easy, 40% medium, 30% hard. Tag each question accordingly.";

    const standardPrompt = `You are an expert exam question writer used by top competitive exam platforms. Given the following academic text (extracted from a PDF), generate exactly ${numQ} high-quality multiple choice questions.

REQUIREMENTS:
- Questions must test deep conceptual understanding, application, and analysis — NOT surface recall
- Each question has exactly 4 options A, B, C, D with exactly one correct answer
- Include a clear, educational explanation for the correct answer
${diffDirective}
- Tag each question with difficulty: "easy", "medium", or "hard"
- Draw from DIFFERENT parts of the source so the set has broad coverage
- Uniqueness seed (use to vary phrasing, angle, and concept selection): ${seed}
- Respond ONLY with a valid JSON array — no markdown, no backticks, no preamble${avoidBlock}

FORMAT:
[{"question":"...","options":{"A":"...","B":"...","C":"...","D":"..."},"correct":"A","explanation":"...","difficulty":"medium"}]

TEXT:
${sampleText(sourceText)}`;

    const gatePrompt = `You are a senior GATE (Graduate Aptitude Test in Engineering) paper-setter. Using the academic text below, generate exactly ${numQ} authentic GATE-standard questions that demand rigorous multi-step reasoning, derivation, numerical computation, and application — at the difficulty of the actual GATE exam, NOT textbook recall.

QUESTION TYPES (mix all three, roughly 50% MCQ, 25% MSQ, 25% NAT):
- "MCQ": 4 options A–D, exactly ONE correct. Field "correct" is a single letter.
- "MSQ": 4 options A–D, ONE OR MORE correct (Multiple Select). Field "correct" is an array of letters, e.g. ["A","C"].
- "NAT": Numerical Answer Type, NO options. The solver types a number. Provide "answer" (a number), "tolerance" (acceptable +/- range as a number), and optional "unit" (string). NAT questions MUST be genuinely computational with a definite numeric answer derivable from the text.

MARKS: Tag each question "marks": 1 or 2. Make ~40% of questions 2-mark. 2-mark questions must be harder, multi-step problems.

OTHER REQUIREMENTS:
- GATE-level rigor: emphasize problem-solving, analysis, computation, and conceptual traps. Avoid trivial recall.
- Every question needs a clear worked "explanation".
- Tag difficulty "medium" or "hard" (GATE has very few easy questions; use at most 10% "easy").
- Draw from DIFFERENT parts of the source for broad coverage.
- Uniqueness seed (vary phrasing/angle/concepts): ${seed}
- Respond ONLY with a valid JSON array — no markdown, no backticks, no preamble.${avoidBlock}

FORMAT (mixed example):
[
 {"type":"MCQ","marks":1,"question":"...","options":{"A":"...","B":"...","C":"...","D":"..."},"correct":"B","explanation":"...","difficulty":"medium"},
 {"type":"MSQ","marks":2,"question":"...","options":{"A":"...","B":"...","C":"...","D":"..."},"correct":["A","C"],"explanation":"...","difficulty":"hard"},
 {"type":"NAT","marks":2,"question":"...","answer":42.5,"tolerance":0.1,"unit":"m/s","explanation":"...","difficulty":"hard"}
]

TEXT:
${sampleText(sourceText)}`;

    try {
      const res = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          max_tokens: Math.min(Math.max(numQ * 450, 4000), 20000),
          messages: [{ role: "user", content: isGate ? gatePrompt : standardPrompt }]
        })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.error) throw new Error(data?.error?.message || `Request failed (${res.status})`);
      if (data.stop_reason === "max_tokens") throw new Error("The response was cut off. Ask for fewer questions.");
      const raw = data.content.map(i => i.text || "").join("");
      let parsed;
      try {
        parsed = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1));
      } catch {
        throw new Error("The model returned unreadable output. Try again.");
      }
      if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("No questions generated");

      // Client-side dedup against history (belt-and-suspenders)
      const excludeSet = new Set(excludeList);
      const fresh = [];
      const localSeen = new Set();
      for (const q of parsed) {
        const fp = fingerprint(q);
        if (!fp || excludeSet.has(fp) || localSeen.has(fp)) continue;
        localSeen.add(fp);
        fresh.push(q);
      }
      const deduped = fresh.length ? fresh : parsed;

      // Normalize into consistent internal shape (assigns type/marks)
      const normalized = deduped.map(q => normalizeQuestion(q, isGate));
      // Drop ungradeable questions (bad NAT answers, malformed MCQ/MSQ)
      const valid = normalized.filter(q => !q.__invalid);
      const finalQs = valid.slice(0, numQ);
      if (!finalQs.length) throw new Error("No usable questions generated. Try again.");

      const newFps = finalQs.map(fingerprint).filter(Boolean);
      setSeenFingerprints(prev => [...prev, ...newFps]);
      setExamName(pdfName);
      setResumeData(null);

      // Initialize exam state
      setQuestions(finalQs);
      setCurrent(0);
      setSelections({});
      setSubmittedPractice({});
      setQTimes({});
      const initStatuses = finalQs.map((_, i) => i === 0 ? Q_STATUS.NOT_ANSWERED : Q_STATUS.NOT_VISITED);
      setStatuses(initStatuses);
      setResults(null);
      setShowPalette(false);

      setScreen(SCREEN.EXAM);
      startModeTimer(mode);
      qStartRef.current = Date.now();
    } catch (e) {
      setError(e.message || "Failed to generate. Try again.");
      setScreen(SCREEN.SETUP);
    }
  };

  // ── Exam actions ──
  // Mark a status as answered/answered+marked given whether a response now exists
  const markAnsweredStatus = (n, idx, answered) => {
    const s = n[idx];
    if (answered) {
      n[idx] = (s === Q_STATUS.MARKED || s === Q_STATUS.MARKED_ANSWERED) ? Q_STATUS.MARKED_ANSWERED : Q_STATUS.ANSWERED;
    } else {
      n[idx] = (s === Q_STATUS.MARKED_ANSWERED || s === Q_STATUS.MARKED) ? Q_STATUS.MARKED : Q_STATUS.NOT_ANSWERED;
    }
    return n;
  };

  // Unified answer setter. For MSQ, `key` toggles a letter. For MCQ, sets letter. For NAT, `key` is the typed value.
  const setAnswer = (key) => {
    const q = questions[current];
    // In practice mode, lock after the answer has been checked
    if (mode === MODE.PRACTICE && submittedPractice[current]) return;

    // Compute the next response and whether one exists, both from the same prev state,
    // so rapid MSQ toggles can't desync selection and palette status.
    const computeNext = (prevSel) => {
      if (q.type === QTYPE.MSQ) {
        const cur = Array.isArray(prevSel) ? prevSel : [];
        const resp = cur.includes(key) ? cur.filter(x => x !== key) : [...cur, key].sort();
        return { resp: resp.length ? resp : undefined, answered: resp.length > 0 };
      }
      if (q.type === QTYPE.NAT) {
        const trimmed = String(key).trim();
        return { resp: trimmed === "" ? undefined : key, answered: trimmed !== "" };
      }
      return { resp: key, answered: true };
    };

    const { resp, answered } = computeNext(selections[current]);
    setSelections(prev => {
      const next = { ...prev };
      if (resp === undefined) delete next[current]; else next[current] = resp;
      return next;
    });
    setStatuses(prev => markAnsweredStatus([...prev], current, answered));
  };

  const clearResponse = () => {
    if (mode === MODE.PRACTICE && submittedPractice[current]) return;
    setSelections(prev => { const n = { ...prev }; delete n[current]; return n; });
    setStatuses(prev => {
      const n = [...prev];
      n[current] = n[current] === Q_STATUS.MARKED_ANSWERED ? Q_STATUS.MARKED : Q_STATUS.NOT_ANSWERED;
      return n;
    });
  };

  const toggleMark = () => {
    setStatuses(prev => {
      const n = [...prev];
      const s = n[current];
      if (s === Q_STATUS.MARKED) n[current] = selections[current] ? Q_STATUS.ANSWERED : Q_STATUS.NOT_ANSWERED;
      else if (s === Q_STATUS.MARKED_ANSWERED) n[current] = Q_STATUS.ANSWERED;
      else if (s === Q_STATUS.ANSWERED) n[current] = Q_STATUS.MARKED_ANSWERED;
      else n[current] = Q_STATUS.MARKED;
      return n;
    });
  };

  const submitPracticeAnswer = () => {
    if (!hasResponse(questions[current], selections[current])) return;
    setSubmittedPractice(prev => ({ ...prev, [current]: true }));
    recordQTime(current);
  };

  const jumpTo = (idx) => {
    if (idx === current) return;
    recordQTime(current);
    setCurrent(idx);
    setStatuses(prev => {
      const n = [...prev];
      if (n[idx] === Q_STATUS.NOT_VISITED) n[idx] = Q_STATUS.NOT_ANSWERED;
      return n;
    });
    qStartRef.current = Date.now();
    setShowPalette(false);
  };

  const goNext = () => { if (current + 1 < questions.length) jumpTo(current + 1); };
  const goPrev = () => { if (current > 0) jumpTo(current - 1); };

  const finishExam = useCallback(() => {
    const times = recordQTime(current);
    clearTimers();

    let correct = 0, incorrect = 0, unanswered = 0;
    let marksObtained = 0, maxMarks = 0;
    const details = questions.map((q, i) => {
      const sel = selections[i];
      const time = times[i] || 0;
      const attempted = hasResponse(q, sel);
      const right = attempted && isResponseCorrect(q, sel);
      maxMarks += q.marks || 1;

      let status, gained = 0;
      if (!attempted) { unanswered++; status = "unanswered"; }
      else if (right) { correct++; status = "correct"; gained = q.marks || 1; }
      else { incorrect++; status = "incorrect"; gained = isGate ? gateNegative(q) : 0; }

      if (isGate) marksObtained += gained;

      return {
        idx: i, sel: attempted ? sel : null,
        isCorrect: right, time, status,
        type: q.type, marks: q.marks || 1, gained: Math.round(gained * 100) / 100,
      };
    });

    const totalTime = details.reduce((s, d) => s + d.time, 0);
    const answeredTimes = details.filter(d => d.status !== "unanswered").map(d => d.time);
    const avgTime = answeredTimes.length ? Math.round(answeredTimes.reduce((s, t) => s + t, 0) / answeredTimes.length) : 0;
    const fastest = answeredTimes.length ? Math.min(...answeredTimes) : 0;
    const slowest = answeredTimes.length ? Math.max(...answeredTimes) : 0;

    const byDiff = { easy: { total: 0, correct: 0 }, medium: { total: 0, correct: 0 }, hard: { total: 0, correct: 0 } };
    questions.forEach((q, i) => {
      const d = q.difficulty || "medium";
      if (byDiff[d]) { byDiff[d].total++; if (details[i].isCorrect) byDiff[d].correct++; }
    });

    // GATE: accuracy breakdown by question type
    const byType = { MCQ: { total: 0, correct: 0 }, MSQ: { total: 0, correct: 0 }, NAT: { total: 0, correct: 0 } };
    questions.forEach((q, i) => {
      if (byType[q.type]) { byType[q.type].total++; if (details[i].isCorrect) byType[q.type].correct++; }
    });

    const resultObj = {
      correct, incorrect, unanswered, details, totalTime, avgTime, fastest, slowest, byDiff, byType,
      marksObtained: Math.round(marksObtained * 100) / 100, maxMarks,
    };
    setResults(resultObj);

    // Persist this attempt to history (most-recent first), and clear the in-progress save.
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      finishedAt: Date.now(),
      mode, difficulty: isGate ? null : difficulty,
      pdfName: examName,
      total: questions.length,
      correct, incorrect, unanswered,
      accuracy: pct(correct, questions.length),
      marksObtained: isGate ? Math.round(marksObtained * 100) / 100 : null,
      maxMarks: isGate ? maxMarks : null,
      totalTime,
      questions,           // full questions so we can review & retake later
      selections,          // raw responses keyed by index
      details,             // per-question outcome
    };
    setHistory(prev => {
      const next = [record, ...prev].slice(0, HISTORY_LIMIT);
      store.set(STORE_HISTORY, next);
      return next;
    });
    clearActive();

    setScreen(SCREEN.RESULTS);
  }, [questions, selections, qTimes, current, recordQTime, clearTimers, isGate, mode, difficulty, examName, clearActive]);

  const confirmSubmit = () => {
    const unanswered = questions.length - Object.keys(selections).length;
    if (unanswered > 0) setScreen(SCREEN.CONFIRM);
    else finishExam();
  };

  const reset = () => {
    clearTimers();
    clearActive();
    setScreen(SCREEN.SETUP);
    setQuestions([]);
    setSelections({});
    setStatuses([]);
    setResults(null);
    setQTimes({});
    setSubmittedPractice({});
  };

  // ── Resume an in-progress session offered on load ──
  const resumeSession = () => {
    const d = resumeData;
    if (!d) return;
    restoringRef.current = true;
    clearTimers();

    setMode(d.mode);
    setDifficulty(d.difficulty ?? "mixed");
    setTestMinutes(d.testMinutes ?? 15);
    setGateMinutes(d.gateMinutes ?? 60);
    setPracticeTimed(!!d.practiceTimed);
    setPracticeMinutes(d.practiceMinutes ?? 15);
    setPdfName(d.pdfName ?? "");
    setPdfPages(d.pdfPages ?? 0);
    setExtractedText(d.extractedText ?? "");
    setSeenFingerprints(d.seenFingerprints ?? []);
    setPageTexts(d.pageTexts ?? []);
    setPageMode(d.pageMode ?? "all");
    setPageFrom(d.pageFrom ?? 1);
    setPageTo(d.pageTo ?? 1);
    setSourceKind(d.sourceKind ?? "pdf");
    setExamName(d.examName ?? d.pdfName ?? "");
    setQuestions(d.questions);
    setCurrent(d.current ?? 0);
    setSelections(d.selections ?? {});
    setStatuses(d.statuses ?? d.questions.map((_, i) => i === 0 ? Q_STATUS.NOT_ANSWERED : Q_STATUS.NOT_VISITED));
    setSubmittedPractice(d.submittedPractice ?? {});
    setQTimes(d.qTimes ?? {});
    setTotalElapsed(d.totalElapsed ?? 0);
    setResults(null);
    setResumeData(null);
    setScreen(SCREEN.EXAM);

    // Restart the right timer from where it left off.
    // Test/GATE/timed-Practice are countdowns; untimed Practice is elapsed-only.
    const dMode = d.mode;
    const countdownMode = dMode === MODE.TEST || dMode === MODE.GATE || (dMode === MODE.PRACTICE && d.practiceTimed);
    if (countdownMode) {
      startCountdownFrom(Math.max(d.countdownLeft ?? 0, 1), d.totalElapsed ?? 0);
    } else {
      startTotalTimerFrom(d.totalElapsed ?? 0);
    }
    qStartRef.current = Date.now();
    // allow auto-save again on next tick
    setTimeout(() => { restoringRef.current = false; }, 0);
  };

  const discardResume = () => {
    clearActive();
    setResumeData(null);
  };

  // ── History navigation ──
  const openHistory = () => { clearTimers(); setScreen(SCREEN.HISTORY); };

  const reviewHistoryItem = (rec) => {
    // Rebuild a results view from a stored record
    const details = rec.details;
    const totalTime = rec.totalTime || 0;
    const answeredTimes = details.filter(d => d.status !== "unanswered").map(d => d.time);
    const avgTime = answeredTimes.length ? Math.round(answeredTimes.reduce((s, t) => s + t, 0) / answeredTimes.length) : 0;
    const fastest = answeredTimes.length ? Math.min(...answeredTimes) : 0;
    const slowest = answeredTimes.length ? Math.max(...answeredTimes) : 0;
    const byDiff = { easy: { total: 0, correct: 0 }, medium: { total: 0, correct: 0 }, hard: { total: 0, correct: 0 } };
    const byType = { MCQ: { total: 0, correct: 0 }, MSQ: { total: 0, correct: 0 }, NAT: { total: 0, correct: 0 } };
    rec.questions.forEach((q, i) => {
      const lvl = q.difficulty || "medium";
      if (byDiff[lvl]) { byDiff[lvl].total++; if (details[i].isCorrect) byDiff[lvl].correct++; }
      if (byType[q.type]) { byType[q.type].total++; if (details[i].isCorrect) byType[q.type].correct++; }
    });
    setMode(rec.mode);
    setExamName(rec.pdfName || "");
    setQuestions(rec.questions);
    setSelections(rec.selections || {});
    setResults({
      correct: rec.correct, incorrect: rec.incorrect, unanswered: rec.unanswered,
      details, totalTime, avgTime, fastest, slowest, byDiff, byType,
      marksObtained: rec.marksObtained, maxMarks: rec.maxMarks,
    });
    setScreen(SCREEN.RESULTS);
  };

  const deleteHistoryItem = (id) => {
    setHistory(prev => {
      const next = prev.filter(r => r.id !== id);
      store.set(STORE_HISTORY, next);
      return next;
    });
  };

  const clearHistory = () => {
    setHistory([]);
    store.set(STORE_HISTORY, []);
  };

  // Confirmation gate for destructive history actions.
  // pendingDelete = { type: "one", id, label } | { type: "all" }
  const confirmDelete = () => {
    if (!pendingDelete) return;
    if (pendingDelete.type === "all") clearHistory();
    else deleteHistoryItem(pendingDelete.id);
    setPendingDelete(null);
  };

  // ── Start a fresh exam from a given subset of questions (targeted retake) ──
  const startExamWith = (qs, useMode = mode, name = examName) => {
    if (!qs || !qs.length) return;
    setExamName(name || "");
    setResumeData(null);
    restoringRef.current = true;
    clearTimers();
    const fresh = qs.map(q => ({ ...q })); // shallow clone, drop prior answers
    setMode(useMode);
    setQuestions(fresh);
    setCurrent(0);
    setSelections({});
    setSubmittedPractice({});
    setQTimes({});
    setStatuses(fresh.map((_, i) => i === 0 ? Q_STATUS.NOT_ANSWERED : Q_STATUS.NOT_VISITED));
    setResults(null);
    setTotalElapsed(0);
    setShowPalette(false);
    setScreen(SCREEN.EXAM);
    startModeTimer(useMode);
    qStartRef.current = Date.now();
    setTimeout(() => { restoringRef.current = false; }, 0);
  };

  // Build subsets from a results/history record
  const retakeWrong = (rec) => {
    const wrong = rec.questions.filter((_, i) => rec.details[i].status === "incorrect");
    startExamWith(wrong, rec.mode, rec.pdfName);
  };
  const retakeWrongAndSkipped = (rec) => {
    const subset = rec.questions.filter((_, i) => rec.details[i].status !== "correct");
    startExamWith(subset, rec.mode, rec.pdfName);
  };

  // Full reset including the source PDF
  const newMaterial = () => {
    reset();
    setPdfName("");
    setPdfPages(0);
    setExtractedText("");
    setPageTexts([]);
    setPageMode("all");
    setSourceKind("pdf");
    setSeenFingerprints([]);
  };

  const retake = () => {
    setCurrent(0);
    setSelections({});
    setSubmittedPractice({});
    setQTimes({});
    const initStatuses = questions.map((_, i) => i === 0 ? Q_STATUS.NOT_ANSWERED : Q_STATUS.NOT_VISITED);
    setStatuses(initStatuses);
    setResults(null);
    setTotalElapsed(0);
    setScreen(SCREEN.EXAM);
    startModeTimer(mode);
    qStartRef.current = Date.now();
  };

  // Generate a brand-new, non-repeating set from the same PDF
  const freshSet = () => {
    clearTimers();
    setTotalElapsed(0);
    generate(seenFingerprints);
  };

  // ── Counts for palette header ──
  const counts = useMemo(() => {
    let answered = 0, marked = 0, notAnswered = 0, notVisited = 0;
    statuses.forEach(s => {
      if (s === Q_STATUS.ANSWERED || s === Q_STATUS.MARKED_ANSWERED) answered++;
      if (s === Q_STATUS.MARKED || s === Q_STATUS.MARKED_ANSWERED) marked++;
      if (s === Q_STATUS.NOT_ANSWERED) notAnswered++;
      if (s === Q_STATUS.NOT_VISITED) notVisited++;
    });
    return { answered, marked, notAnswered, notVisited };
  }, [statuses]);

  // ── Shared styles ──
  const btnBase = {
    padding: "10px 20px", borderRadius: 8, border: "none", cursor: "pointer",
    fontWeight: 600, fontSize: 14, transition: "all 0.15s", fontFamily: "inherit",
  };
  const btnPrimary = { ...btnBase, background: T.accent, color: T.white };
  const btnSecondary = { ...btnBase, background: T.card, color: T.text, border: `1px solid ${T.border}` };
  const btnDanger = { ...btnBase, background: T.red, color: T.white };
  const btnGhost = { ...btnBase, background: "transparent", color: T.textDim, border: `1px solid ${T.border}` };

  // ═══════════════════════════════════════
  // SETUP SCREEN
  // ═══════════════════════════════════════
  if (screen === SCREEN.SETUP) {
    const ready = extractedText.length >= 50 && !extracting;
    return (
      <div style={{ minHeight: "100vh", background: T.bg, color: T.text, fontFamily: "'Inter', -apple-system, system-ui, sans-serif" }}>
        <div style={{ maxWidth: 680, margin: "0 auto", padding: "48px 20px" }}>
          {/* Header */}
          <div style={{ marginBottom: 24, display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
                <div style={{ width: 8, height: 32, background: T.accent, borderRadius: 4 }} />
                <h1 style={{ fontSize: 28, fontWeight: 800, margin: 0, letterSpacing: -0.5 }}>ExamForge PDF</h1>
              </div>
              <p style={{ color: T.textDim, fontSize: 14, margin: 0, paddingLeft: 18 }}>
                Drop a PDF or image. Get exam-grade questions. Every set is unique.
              </p>
            </div>
            {history.length > 0 && (
              <button onClick={openHistory} style={{ ...btnSecondary, whiteSpace: "nowrap" }}>
                History ({history.length})
              </button>
            )}
          </div>

          {/* Resume in-progress session */}
          {resumeData && (
            <div style={{
              background: T.card, border: `1px solid ${T.amber}`, borderRadius: 12,
              padding: "16px 18px", marginBottom: 24,
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                <span style={{ fontSize: 18 }}>⏸</span>
                <span style={{ fontSize: 15, fontWeight: 700, color: T.amber }}>Session in progress</span>
              </div>
              <p style={{ fontSize: 13, color: T.textDim, margin: "0 0 14px", lineHeight: 1.6 }}>
                You have an unfinished {resumeData.mode === MODE.GATE ? "GATE paper" : resumeData.mode === MODE.TEST ? "test" : "practice session"} —
                {" "}{Object.keys(resumeData.selections || {}).length}/{resumeData.questions.length} answered
                {resumeData.pdfName ? ` · ${resumeData.pdfName}` : ""}. Pick up where you left off?
              </p>
              <div style={{ display: "flex", gap: 10 }}>
                <button onClick={resumeSession} style={{ ...btnPrimary, flex: 1 }}>Resume Session</button>
                <button onClick={discardResume} style={btnGhost}>Discard</button>
              </div>
            </div>
          )}

          {/* Source upload (PDF or image) */}
          <div style={{ marginBottom: 24 }}>
            <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
              Source Material
            </label>
            <input ref={fileInputRef} type="file" accept="application/pdf,.pdf,image/*" onChange={onFilePick} style={{ display: "none" }} />
            <div
              onClick={() => !extracting && fileInputRef.current?.click()}
              onDragOver={e => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
              style={{
                width: "100%", minHeight: 160, background: T.surface,
                border: `2px dashed ${dragOver ? T.accent : T.border}`,
                borderRadius: 12, display: "flex", flexDirection: "column",
                alignItems: "center", justifyContent: "center", gap: 10,
                cursor: extracting ? "default" : "pointer", padding: 24,
                textAlign: "center", transition: "all 0.15s", boxSizing: "border-box",
              }}
            >
              {extracting ? (
                <>
                  <div style={{ width: 32, height: 32, border: `3px solid ${T.border}`, borderTop: `3px solid ${T.accent}`, borderRadius: "50%", animation: "spin 0.7s linear infinite" }} />
                  <div style={{ fontSize: 14, color: T.text, fontWeight: 600, wordBreak: "break-all" }}>Reading {pdfName}…</div>
                  {sourceKind === "image" ? (
                    <>
                      <div style={{ fontSize: 12, color: T.textMuted }}>
                        Running OCR{ocrProgress != null ? ` · ${ocrProgress}%` : ""}
                      </div>
                      <div style={{ width: 180, height: 5, background: T.border, borderRadius: 3, overflow: "hidden" }}>
                        <div style={{ height: "100%", width: `${ocrProgress ?? 0}%`, background: T.accent, transition: "width 0.3s" }} />
                      </div>
                    </>
                  ) : (
                    <div style={{ fontSize: 12, color: T.textMuted }}>Extracting text from every page</div>
                  )}
                </>
              ) : pdfName && extractedText ? (
                <>
                  <div style={{ width: 44, height: 44, borderRadius: 10, background: T.greenDim, border: `2px solid ${T.green}`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20 }}>✓</div>
                  <div style={{ fontSize: 14, color: T.text, fontWeight: 700, wordBreak: "break-all" }}>{pdfName}</div>
                  <div style={{ fontSize: 12, color: T.textDim }}>
                    {sourceKind === "image"
                      ? `Image · ${extractedText.length.toLocaleString()} characters read (OCR)`
                      : `${pdfPages} page${pdfPages !== 1 ? "s" : ""} · ${extractedText.length.toLocaleString()} characters extracted`}
                  </div>
                  <div style={{ fontSize: 11, color: T.accent, fontWeight: 600, marginTop: 2 }}>Click to replace</div>
                </>
              ) : (
                <>
                  <div style={{ width: 44, height: 44, borderRadius: 10, background: T.card, border: `1px solid ${T.border}`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, color: T.accent }}>⬆</div>
                  <div style={{ fontSize: 14, color: T.text, fontWeight: 600 }}>Drop a PDF or image here, or click to browse</div>
                  <div style={{ fontSize: 12, color: T.textMuted }}>PDF, PNG, JPG, WEBP · images are read with OCR</div>
                </>
              )}
            </div>
          </div>

          {/* Page selection (multi-page PDFs only) */}
          {sourceKind === "pdf" && pdfPages > 1 && extractedText && (
            <div style={{ marginBottom: 24 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Pages to Use
              </label>
              <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
                {[
                  { val: "all", label: "All Pages", desc: `1–${pdfPages}` },
                  { val: "range", label: "Specific Pages", desc: "Pick a range" },
                ].map(o => (
                  <button key={o.val} onClick={() => setPageMode(o.val)} style={{
                    ...btnBase, flex: 1, padding: "12px 10px", textAlign: "center",
                    background: pageMode === o.val ? T.accentDim : T.surface,
                    border: `2px solid ${pageMode === o.val ? T.accent : T.border}`,
                    color: pageMode === o.val ? T.white : T.textDim,
                  }}>
                    <div style={{ fontSize: 14, fontWeight: 700 }}>{o.label}</div>
                    <div style={{ fontSize: 10, opacity: 0.7, marginTop: 2 }}>{o.desc}</div>
                  </button>
                ))}
              </div>

              {pageMode === "range" && (
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 13, color: T.textDim }}>From</span>
                    <input
                      type="number" min="1" max={pdfPages} value={pageFrom}
                      onChange={e => { const v = parseInt(e.target.value, 10); setPageFrom(isNaN(v) ? "" : v); }}
                      style={{
                        width: 80, padding: "10px 12px", borderRadius: 8, fontSize: 15, fontWeight: 600,
                        background: T.surface, border: `1.5px solid ${T.border}`, color: T.text,
                        outline: "none", fontFamily: "inherit", boxSizing: "border-box", fontVariantNumeric: "tabular-nums",
                      }}
                      onFocus={e => e.target.style.borderColor = T.accent}
                      onBlur={e => e.target.style.borderColor = T.border}
                    />
                    <span style={{ fontSize: 13, color: T.textDim }}>to</span>
                    <input
                      type="number" min="1" max={pdfPages} value={pageTo}
                      onChange={e => { const v = parseInt(e.target.value, 10); setPageTo(isNaN(v) ? "" : v); }}
                      style={{
                        width: 80, padding: "10px 12px", borderRadius: 8, fontSize: 15, fontWeight: 600,
                        background: T.surface, border: `1.5px solid ${T.border}`, color: T.text,
                        outline: "none", fontFamily: "inherit", boxSizing: "border-box", fontVariantNumeric: "tabular-nums",
                      }}
                      onFocus={e => e.target.style.borderColor = T.accent}
                      onBlur={e => e.target.style.borderColor = T.border}
                    />
                    <span style={{ fontSize: 12, color: T.textMuted }}>of {pdfPages}</span>
                  </div>
                  <div style={{ fontSize: 11, color: T.textMuted, marginTop: 6 }}>
                    {Number.isInteger(pageFrom) && Number.isInteger(pageTo) && pageFrom >= 1 && pageTo >= pageFrom && pageTo <= pdfPages
                      ? `${pageTo - pageFrom + 1} page${pageTo - pageFrom ? "s" : ""} selected · ${sourceText.length.toLocaleString()} characters`
                      : `Enter a valid range between 1 and ${pdfPages}`}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Mode selector (full width, 3 modes) */}
          <div style={{ marginBottom: 16 }}>
            <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
              Mode
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              {[
                { val: MODE.TEST, label: "Test", desc: "Timed · overall countdown" },
                { val: MODE.PRACTICE, label: "Practice", desc: "Timed or untimed · instant feedback" },
                { val: MODE.GATE, label: "GATE", desc: "MCQ · MSQ · NAT · neg. marking" },
              ].map(m => (
                <button key={m.val} onClick={() => setMode(m.val)} style={{
                  ...btnBase, flex: 1, padding: "12px 8px", textAlign: "center",
                  background: mode === m.val ? (m.val === MODE.GATE ? "#2d1a4e" : T.accentDim) : T.surface,
                  border: `2px solid ${mode === m.val ? (m.val === MODE.GATE ? T.purple : T.accent) : T.border}`,
                  color: mode === m.val ? T.white : T.textDim,
                }}>
                  <div style={{ fontSize: 14, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
                    {m.label}
                    {m.val === MODE.GATE && <span style={{ fontSize: 9, fontWeight: 800, padding: "1px 5px", borderRadius: 3, background: mode === m.val ? T.purple : T.border, color: mode === m.val ? T.white : T.textDim }}>PRO</span>}
                  </div>
                  <div style={{ fontSize: 10, opacity: 0.7, marginTop: 2 }}>{m.desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Config grid */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 16, marginBottom: 24 }}>
            {/* Question count */}
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Number of Questions
              </label>
              <input
                type="number" min="1" max={MAX_QUESTIONS} value={numQ}
                onChange={e => { const v = parseInt(e.target.value, 10); setNumQ(isNaN(v) ? "" : v); }}
                placeholder="e.g. 10"
                style={{
                  width: "100%", padding: "12px 14px", borderRadius: 8, fontSize: 15, fontWeight: 600,
                  background: T.surface, border: `1.5px solid ${T.border}`, color: T.text,
                  outline: "none", fontFamily: "inherit", boxSizing: "border-box",
                  fontVariantNumeric: "tabular-nums",
                }}
                onFocus={e => e.target.style.borderColor = T.accent}
                onBlur={e => e.target.style.borderColor = T.border}
              />
              <div style={{ fontSize: 11, color: T.textMuted, marginTop: 4 }}>
                {isGate
                  ? "GATE mode mixes MCQ, MSQ and NAT across 1- and 2-mark questions"
                  : `Up to ${MAX_QUESTIONS} questions per set`}
              </div>
            </div>
          </div>

          {/* Difficulty (Test / Practice) */}
          {!isGate && (
            <div style={{ marginBottom: 24 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Difficulty
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {[
                  { val: "easy", label: "Easy", col: T.green },
                  { val: "medium", label: "Medium", col: T.amber },
                  { val: "hard", label: "Hard", col: T.red },
                  { val: "mixed", label: "Mixed", col: T.accent },
                ].map(d => (
                  <button key={d.val} onClick={() => setDifficulty(d.val)} style={{
                    ...btnBase, flex: 1, minWidth: 80, padding: "10px 14px", fontSize: 13,
                    background: difficulty === d.val ? d.col : T.surface,
                    border: `1.5px solid ${difficulty === d.val ? d.col : T.border}`,
                    color: difficulty === d.val ? T.white : T.textDim,
                  }}>{d.label}</button>
                ))}
              </div>
              <div style={{ fontSize: 11, color: T.textMuted, marginTop: 6 }}>
                {difficulty === "mixed"
                  ? "Balanced spread: ~30% easy, 40% medium, 30% hard"
                  : `Every question generated at ${difficulty} level`}
              </div>
            </div>
          )}

          {/* GATE info banner */}
          {isGate && (
            <div style={{
              background: "#2d1a4e", border: `1px solid ${T.purple}`, borderRadius: 10,
              padding: "12px 14px", marginBottom: 16, fontSize: 12, color: T.text, lineHeight: 1.6,
            }}>
              <div style={{ fontWeight: 700, color: T.purple, marginBottom: 4 }}>GATE exam rules</div>
              Mixed MCQ (single answer, negative marking), MSQ (multi-select, no negative marking), and NAT (type a number, no negative marking). Wrong MCQs cost −⅓ (1-mark) or −⅔ (2-mark). Score is reported in GATE marks.
            </div>
          )}

          {/* Practice: timed vs untimed */}
          {mode === MODE.PRACTICE && (
            <div style={{ marginBottom: 24 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Timing
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                {[
                  { val: false, label: "Untimed", desc: "Take all the time you need" },
                  { val: true, label: "Timed", desc: "One overall countdown" },
                ].map(o => (
                  <button key={String(o.val)} onClick={() => setPracticeTimed(o.val)} style={{
                    ...btnBase, flex: 1, padding: "12px 10px", textAlign: "center",
                    background: practiceTimed === o.val ? T.accentDim : T.surface,
                    border: `2px solid ${practiceTimed === o.val ? T.accent : T.border}`,
                    color: practiceTimed === o.val ? T.white : T.textDim,
                  }}>
                    <div style={{ fontSize: 14, fontWeight: 700 }}>{o.label}</div>
                    <div style={{ fontSize: 10, opacity: 0.7, marginTop: 2 }}>{o.desc}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Total time (Test) */}
          {mode === MODE.TEST && (
            <div style={{ marginBottom: 24 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Total Time (minutes)
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <input
                  type="number" min="1" value={testMinutes}
                  onChange={e => { const v = parseInt(e.target.value, 10); setTestMinutes(isNaN(v) ? "" : v); }}
                  placeholder="e.g. 15"
                  style={{
                    width: 140, padding: "12px 14px", borderRadius: 8, fontSize: 15, fontWeight: 600,
                    background: T.surface, border: `1.5px solid ${T.border}`, color: T.text,
                    outline: "none", fontFamily: "inherit", boxSizing: "border-box",
                    fontVariantNumeric: "tabular-nums",
                  }}
                  onFocus={e => e.target.style.borderColor = T.accent}
                  onBlur={e => e.target.style.borderColor = T.border}
                />
                <span style={{ fontSize: 13, color: T.textDim }}>
                  {Number.isInteger(testMinutes) && testMinutes > 0 ? `= ${fmt(testMinutes * 60)}` : "minutes"}
                </span>
              </div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 6 }}>
                One countdown for the whole test. Navigate freely; auto-submits at zero.
              </div>
            </div>
          )}

          {/* Overall duration (timed Practice) */}
          {mode === MODE.PRACTICE && practiceTimed && (
            <div style={{ marginBottom: 24 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Total Time (minutes)
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <input
                  type="number" min="1" value={practiceMinutes}
                  onChange={e => { const v = parseInt(e.target.value, 10); setPracticeMinutes(isNaN(v) ? "" : v); }}
                  placeholder="e.g. 15"
                  style={{
                    width: 140, padding: "12px 14px", borderRadius: 8, fontSize: 15, fontWeight: 600,
                    background: T.surface, border: `1.5px solid ${T.border}`, color: T.text,
                    outline: "none", fontFamily: "inherit", boxSizing: "border-box",
                    fontVariantNumeric: "tabular-nums",
                  }}
                  onFocus={e => e.target.style.borderColor = T.accent}
                  onBlur={e => e.target.style.borderColor = T.border}
                />
                <span style={{ fontSize: 13, color: T.textDim }}>
                  {Number.isInteger(practiceMinutes) && practiceMinutes > 0 ? `= ${fmt(practiceMinutes * 60)}` : "minutes"}
                </span>
              </div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 6 }}>
                One countdown for the whole session. Navigate freely; auto-submits at zero.
              </div>
            </div>
          )}

          {/* GATE paper duration */}
          {isGate && (
            <div style={{ marginBottom: 24 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: T.textDim, textTransform: "uppercase", letterSpacing: 1, display: "block", marginBottom: 8 }}>
                Paper Duration
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {[
                  { val: 30, label: "30 min" }, { val: 60, label: "1 hr" },
                  { val: 90, label: "1.5 hr" }, { val: 120, label: "2 hr" }, { val: 180, label: "3 hr (full GATE)" },
                ].map(t => (
                  <button key={t.val} onClick={() => setGateMinutes(t.val)} style={{
                    ...btnBase, padding: "10px 16px", fontSize: 13,
                    background: gateMinutes === t.val ? T.purple : T.surface,
                    border: `1.5px solid ${gateMinutes === t.val ? T.purple : T.border}`,
                    color: gateMinutes === t.val ? T.white : T.textDim,
                  }}>{t.label}</button>
                ))}
              </div>
              <div style={{ fontSize: 12, color: T.textMuted, marginTop: 6 }}>
                One countdown for the whole paper. Navigate freely; auto-submits at zero.
              </div>
            </div>
          )}

          {error && (
            <div style={{ background: T.redDim, border: `1px solid ${T.red}`, borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: 13, color: T.red }}>
              {error}
            </div>
          )}

          <button
            onClick={() => generate()}
            disabled={!ready}
            style={{
              ...btnPrimary, width: "100%", padding: "16px", fontSize: 16, borderRadius: 10,
              fontWeight: 700, letterSpacing: 0.3,
              opacity: ready ? 1 : 0.4, cursor: ready ? "pointer" : "default",
            }}
          >
            Generate {numQ || "—"} Question{numQ === 1 ? "" : "s"} →
          </button>
        </div>

        <style>{`
          ::selection { background: ${T.accent}40; }
          input::-webkit-outer-spin-button, input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
          @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.6; } }
          @keyframes spin { to { transform: rotate(360deg); } }
        `}</style>
      </div>
    );
  }

  // ═══════════════════════════════════════
  // LOADING SCREEN
  // ═══════════════════════════════════════
  if (screen === SCREEN.LOADING) {
    return (
      <div style={{
        minHeight: "100vh", background: T.bg, color: T.text, display: "flex",
        flexDirection: "column", alignItems: "center", justifyContent: "center",
        fontFamily: "'Inter', -apple-system, system-ui, sans-serif", padding: 20, textAlign: "center",
      }}>
        <div style={{
          width: 56, height: 56, border: `3px solid ${T.border}`, borderTop: `3px solid ${T.accent}`,
          borderRadius: "50%", animation: "spin 0.7s linear infinite",
        }} />
        <p style={{ marginTop: 24, color: T.text, fontWeight: 600, fontSize: 16 }}>Generating {numQ} questions</p>
        <p style={{ marginTop: 4, color: T.textDim, fontSize: 13 }}>{loadingMsg}</p>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // ═══════════════════════════════════════
  // CONFIRM SUBMISSION MODAL
  // ═══════════════════════════════════════
  if (screen === SCREEN.CONFIRM) {
    const unanswered = questions.length - Object.keys(selections).length;
    return (
      <div style={{
        minHeight: "100vh", background: T.bg, color: T.text, display: "flex",
        alignItems: "center", justifyContent: "center",
        fontFamily: "'Inter', -apple-system, system-ui, sans-serif", padding: 20,
      }}>
        <div style={{
          background: T.card, borderRadius: 16, padding: 32, maxWidth: 420, width: "100%",
          border: `1px solid ${T.border}`, textAlign: "center",
        }}>
          <div style={{ width: 56, height: 56, borderRadius: "50%", background: T.amberDim, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 20px", fontSize: 24, border: `2px solid ${T.amber}` }}>
            ⚠
          </div>
          <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 8 }}>Submit Test?</h2>
          <p style={{ color: T.textDim, fontSize: 14, lineHeight: 1.6, marginBottom: 24 }}>
            You have <span style={{ color: T.amber, fontWeight: 700 }}>{unanswered} unanswered</span> question{unanswered !== 1 ? "s" : ""}. Once submitted, you cannot change your answers.
          </p>
          <div style={{ display: "flex", gap: 12 }}>
            <button onClick={() => setScreen(SCREEN.EXAM)} style={{ ...btnGhost, flex: 1 }}>Go Back</button>
            <button onClick={finishExam} style={{ ...btnDanger, flex: 1 }}>Submit Now</button>
          </div>
        </div>
      </div>
    );
  }

  // ═══════════════════════════════════════
  // EXAM SCREEN
  // ═══════════════════════════════════════
  if (screen === SCREEN.EXAM) {
    const q = questions[current];
    const isSubmittedPractice = mode === MODE.PRACTICE && submittedPractice[current];
    const sel = selections[current];
    const isMSQ = q.type === QTYPE.MSQ;
    const isNAT = q.type === QTYPE.NAT;
    // Is a given option letter currently selected? (MSQ = membership, else equality)
    const isPicked = (key) => isMSQ ? (Array.isArray(sel) && sel.includes(key)) : sel === key;
    // For practice review, is this option part of the correct answer?
    const isCorrectOpt = (key) => isMSQ ? q.correct.includes(key) : key === q.correct;

    const optionStyle = (key) => {
      let bg2 = T.surface, brd = T.border, col = T.text;
      if (isSubmittedPractice) {
        if (isCorrectOpt(key)) { bg2 = T.greenDim; brd = T.green; col = T.green; }
        else if (isPicked(key)) { bg2 = T.redDim; brd = T.red; col = T.red; }
      } else if (isPicked(key)) {
        bg2 = T.accentDim; brd = T.accent; col = T.white;
      }
      return {
        width: "100%", padding: "14px 16px", borderRadius: 10, border: `2px solid ${brd}`,
        background: bg2, color: col, cursor: isSubmittedPractice ? "default" : "pointer",
        textAlign: "left", fontSize: 14, transition: "all 0.12s", display: "flex", gap: 12,
        alignItems: "flex-start", fontFamily: "inherit", lineHeight: 1.5,
      };
    };

    return (
      <div style={{
        minHeight: "100vh", background: T.bg, color: T.text,
        fontFamily: "'Inter', -apple-system, system-ui, sans-serif",
        display: "flex", flexDirection: "column",
      }}>
        {/* Top bar */}
        <div style={{
          background: T.surface, borderBottom: `1px solid ${T.border}`,
          padding: "10px 20px", display: "flex", justifyContent: "space-between",
          alignItems: "center", flexWrap: "wrap", gap: 8, position: "sticky", top: 0, zIndex: 10,
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ width: 6, height: 20, background: T.accent, borderRadius: 3 }} />
            <span style={{ fontWeight: 700, fontSize: 15 }}>ExamForge PDF</span>
            <span style={{
              fontSize: 10, fontWeight: 700, padding: "3px 8px", borderRadius: 4,
              background: mode === MODE.GATE ? "#2d1a4e" : mode === MODE.TEST ? T.redDim : T.greenDim,
              color: mode === MODE.GATE ? T.purple : mode === MODE.TEST ? T.red : T.green,
              textTransform: "uppercase", letterSpacing: 1,
            }}>{mode}</span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {usesCountdown ? (
              <TimerDisplay seconds={countdownLeft} label="Time Left" warn lowThreshold={60} />
            ) : (
              <TimerDisplay seconds={totalElapsed} label="Elapsed" />
            )}
            <button onClick={() => setShowPalette(!showPalette)} style={{
              ...btnBase, padding: "6px 10px", fontSize: 12,
              background: T.card, color: T.textDim, border: `1px solid ${T.border}`,
            }}>
              {counts.answered}/{questions.length} ☰
            </button>
          </div>
        </div>

        <div style={{ display: "flex", flex: 1, position: "relative" }}>
          {/* Main content */}
          <div style={{ flex: 1, padding: "24px 20px", maxWidth: 760, margin: "0 auto", width: "100%" }}>
            {/* Question header */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 18, fontWeight: 800, color: T.accent }}>Q{current + 1}</span>
                <span style={{ fontSize: 13, color: T.textMuted }}>of {questions.length}</span>
                {q.difficulty && (
                  <span style={{
                    fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 4,
                    textTransform: "uppercase", letterSpacing: 0.5,
                    background: q.difficulty === "hard" ? T.redDim : q.difficulty === "easy" ? T.greenDim : T.amberDim,
                    color: q.difficulty === "hard" ? T.red : q.difficulty === "easy" ? T.green : T.amber,
                  }}>{q.difficulty}</span>
                )}
                {isGate && (
                  <>
                    <span style={{
                      fontSize: 10, fontWeight: 800, padding: "2px 8px", borderRadius: 4,
                      letterSpacing: 0.5, background: "#2d1a4e", color: T.purple, border: `1px solid ${T.purple}`,
                    }}>{q.type}</span>
                    <span style={{
                      fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 4,
                      background: T.surface, color: T.textDim, border: `1px solid ${T.border}`,
                    }}>{q.marks} mark{q.marks > 1 ? "s" : ""}</span>
                  </>
                )}
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button onClick={toggleMark} style={{
                  ...btnBase, padding: "6px 12px", fontSize: 12,
                  background: (statuses[current] === Q_STATUS.MARKED || statuses[current] === Q_STATUS.MARKED_ANSWERED) ? T.amberDim : T.card,
                  color: (statuses[current] === Q_STATUS.MARKED || statuses[current] === Q_STATUS.MARKED_ANSWERED) ? T.amber : T.textDim,
                  border: `1px solid ${(statuses[current] === Q_STATUS.MARKED || statuses[current] === Q_STATUS.MARKED_ANSWERED) ? T.amber : T.border}`,
                }}>
                  {(statuses[current] === Q_STATUS.MARKED || statuses[current] === Q_STATUS.MARKED_ANSWERED) ? "★ Marked" : "☆ Mark"}
                </button>
                <button onClick={clearResponse} style={{
                  ...btnBase, padding: "6px 12px", fontSize: 12,
                  background: T.card, color: T.textDim, border: `1px solid ${T.border}`,
                  opacity: (isSubmittedPractice || !selections[current]) ? 0.4 : 1,
                  cursor: (isSubmittedPractice || !selections[current]) ? "default" : "pointer",
                }}>
                  Clear
                </button>
              </div>
            </div>

            {/* Progress bar */}
            <div style={{ height: 3, background: T.border, borderRadius: 2, marginBottom: 20 }}>
              <div style={{
                height: "100%", borderRadius: 2, transition: "width 0.3s",
                background: `linear-gradient(90deg, ${T.accent}, ${T.purple})`,
                width: `${((current + 1) / questions.length) * 100}%`,
              }} />
            </div>

            {/* Question text */}
            <div style={{
              background: T.card, borderRadius: 12, padding: "20px 22px", marginBottom: 20,
              border: `1px solid ${T.border}`, lineHeight: 1.7, fontSize: 15,
            }}>
              {q.question}
            </div>

            {/* MSQ instruction */}
            {isMSQ && !isSubmittedPractice && (
              <div style={{ fontSize: 12, color: T.purple, marginBottom: 10, fontWeight: 600 }}>
                Multiple Select — one or more options may be correct. No negative marking.
              </div>
            )}

            {/* Answer area — branches by question type */}
            {isNAT ? (
              <div style={{ marginBottom: 20 }}>
                <div style={{ fontSize: 12, color: T.purple, marginBottom: 10, fontWeight: 600 }}>
                  Numerical Answer — type your value{q.unit ? ` (in ${q.unit})` : ""}. No options, no negative marking.
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <input
                    type="number" inputMode="decimal" step="any"
                    value={sel ?? ""}
                    disabled={isSubmittedPractice}
                    onChange={e => setAnswer(e.target.value)}
                    placeholder="Enter a number"
                    style={{
                      flex: 1, padding: "14px 16px", borderRadius: 10, fontSize: 16, fontWeight: 600,
                      background: isSubmittedPractice
                        ? (isResponseCorrect(q, sel) ? T.greenDim : T.redDim)
                        : T.surface,
                      border: `2px solid ${isSubmittedPractice ? (isResponseCorrect(q, sel) ? T.green : T.red) : (sel ? T.accent : T.border)}`,
                      color: T.text, outline: "none", fontFamily: "inherit",
                      boxSizing: "border-box", fontVariantNumeric: "tabular-nums",
                    }}
                  />
                  {q.unit && <span style={{ fontSize: 14, color: T.textDim, fontWeight: 600 }}>{q.unit}</span>}
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 20 }}>
                {["A", "B", "C", "D"].map(k => (
                  <button key={k} onClick={() => setAnswer(k)} disabled={isSubmittedPractice} style={optionStyle(k)}>
                    <span style={{
                      fontWeight: 800, minWidth: 24, height: 24,
                      borderRadius: isMSQ ? 5 : 6,
                      display: "flex", alignItems: "center", justifyContent: "center",
                      fontSize: 12, flexShrink: 0,
                      background: isPicked(k) ? (isSubmittedPractice ? (isCorrectOpt(k) ? T.green : T.red) : T.accent) : T.border + "60",
                      color: isPicked(k) ? T.white : T.textDim,
                    }}>{isMSQ && isPicked(k) ? "✓" : k}</span>
                    <span style={{ flex: 1 }}>{q.options[k]}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Practice mode: explanation */}
            {isSubmittedPractice && (() => {
              const right = isResponseCorrect(q, sel);
              return (
                <div style={{
                  background: right ? T.greenDim : T.redDim,
                  border: `1px solid ${right ? T.green : T.red}`,
                  borderRadius: 10, padding: "16px 18px", marginBottom: 20,
                }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: right ? T.green : T.red, marginBottom: 6 }}>
                    {right ? "✓ Correct" : `✗ Incorrect — Answer: ${correctAnswerText(q)}`}
                  </div>
                  <div style={{ fontSize: 13, color: T.textDim, lineHeight: 1.6 }}>{q.explanation}</div>
                </div>
              );
            })()}

            {/* Navigation buttons */}
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button onClick={goPrev} disabled={current === 0} style={{
                ...btnGhost, opacity: current === 0 ? 0.3 : 1, cursor: current === 0 ? "default" : "pointer",
              }}>← Prev</button>

              {mode === MODE.PRACTICE && !isSubmittedPractice && (
                <button onClick={submitPracticeAnswer} disabled={!hasResponse(q, sel)} style={{
                  ...btnPrimary, flex: 1,
                  opacity: !hasResponse(q, sel) ? 0.4 : 1,
                  cursor: !hasResponse(q, sel) ? "default" : "pointer",
                }}>Check Answer</button>
              )}

              {mode === MODE.PRACTICE && isSubmittedPractice && (
                <button onClick={current + 1 >= questions.length ? finishExam : goNext} style={{ ...btnPrimary, flex: 1 }}>
                  {current + 1 >= questions.length ? "Finish →" : "Next →"}
                </button>
              )}

              {isTimed && (
                <>
                  <button onClick={goNext} disabled={current + 1 >= questions.length} style={{
                    ...btnPrimary, flex: 1,
                    opacity: current + 1 >= questions.length ? 0.3 : 1,
                    cursor: current + 1 >= questions.length ? "default" : "pointer",
                  }}>Save & Next →</button>
                  <button onClick={confirmSubmit} style={btnDanger}>{isGate ? "Submit Paper" : "Submit Test"}</button>
                </>
              )}

              {mode === MODE.PRACTICE && !isSubmittedPractice && (
                <button onClick={goNext} disabled={current + 1 >= questions.length} style={{
                  ...btnGhost,
                  opacity: current + 1 >= questions.length ? 0.3 : 1,
                  cursor: current + 1 >= questions.length ? "default" : "pointer",
                }}>Skip →</button>
              )}
            </div>
          </div>

          {/* Sidebar palette */}
          <div style={{
            width: 240, background: T.surface, borderLeft: `1px solid ${T.border}`,
            padding: 16, overflowY: "auto",
            position: showPalette ? "fixed" : "static",
            right: showPalette ? 0 : "auto", top: showPalette ? 50 : "auto",
            bottom: showPalette ? 0 : "auto", zIndex: showPalette ? 20 : 1,
            display: showPalette || window.innerWidth > 860 ? "block" : "none",
            boxShadow: showPalette ? "-4px 0 20px rgba(0,0,0,0.5)" : "none",
          }}>
            {showPalette && (
              <button onClick={() => setShowPalette(false)} style={{
                ...btnBase, padding: "4px 10px", fontSize: 12, marginBottom: 12,
                background: T.card, color: T.textDim, border: `1px solid ${T.border}`,
              }}>✕ Close</button>
            )}
            {/* Stats row */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, marginBottom: 14 }}>
              <div style={{ background: T.greenDim, borderRadius: 6, padding: "6px 8px", textAlign: "center" }}>
                <div style={{ fontSize: 16, fontWeight: 800, color: T.green }}>{counts.answered}</div>
                <div style={{ fontSize: 9, color: T.textDim, textTransform: "uppercase" }}>Answered</div>
              </div>
              <div style={{ background: T.redDim, borderRadius: 6, padding: "6px 8px", textAlign: "center" }}>
                <div style={{ fontSize: 16, fontWeight: 800, color: T.red }}>{counts.notAnswered + counts.notVisited}</div>
                <div style={{ fontSize: 9, color: T.textDim, textTransform: "uppercase" }}>Remaining</div>
              </div>
            </div>
            <QuestionPalette
              questions={questions}
              statuses={statuses}
              current={current}
              onJump={jumpTo}
            />
            {isTimed && (
              <button onClick={confirmSubmit} style={{ ...btnDanger, width: "100%", marginTop: 16, padding: "10px", fontSize: 13 }}>
                {isGate ? "Submit Paper" : "Submit Test"}
              </button>
            )}
            {mode === MODE.PRACTICE && (
              <button onClick={finishExam} style={{ ...btnPrimary, width: "100%", marginTop: 16, padding: "10px", fontSize: 13 }}>
                End & View Results
              </button>
            )}
          </div>
        </div>

        <style>{`
          @keyframes pulse { 0%,100% { opacity:1; } 50% { opacity:0.5; } }
          @media (max-width: 860px) {
            .sidebar-desktop { display: none !important; }
          }
        `}</style>
      </div>
    );
  }

  // ═══════════════════════════════════════
  // RESULTS SCREEN
  // ═══════════════════════════════════════
  if (screen === SCREEN.RESULTS && results) {
    const { correct, incorrect, unanswered, details, totalTime, avgTime, fastest, slowest, byDiff, byType, marksObtained, maxMarks } = results;
    const total = questions.length;
    const accuracy = pct(correct, total);
    const sessionLabel = mode === MODE.GATE ? "GATE paper" : mode === MODE.TEST ? "Timed test" : (practiceTimed ? "Timed practice" : "Practice session");

    return (
      <div style={{
        minHeight: "100vh", background: T.bg, color: T.text,
        fontFamily: "'Inter', -apple-system, system-ui, sans-serif", padding: "32px 20px",
      }}>
        <div style={{ maxWidth: 720, margin: "0 auto" }}>
          {/* Header */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 32, flexWrap: "wrap", gap: 12 }}>
            <div>
              <h1 style={{ fontSize: 26, fontWeight: 800, margin: 0, marginBottom: 4 }}>Test Analysis</h1>
              <p style={{ color: T.textDim, fontSize: 13, margin: 0 }}>
                {sessionLabel} · {total} questions · {fmt(totalTime)}
                {examName && <> · {examName}</>}
              </p>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button onClick={retake} style={btnSecondary}>Retake</button>
              {extractedText && examName === pdfName && (
                <button onClick={freshSet} style={btnSecondary}>New Questions</button>
              )}
              <button onClick={newMaterial} style={btnPrimary}>New PDF</button>
            </div>
          </div>

          {/* Score + Stats */}
          <div style={{
            display: "grid", gridTemplateColumns: "auto 1fr", gap: 24, marginBottom: 28,
            background: T.card, borderRadius: 14, padding: "28px 24px", border: `1px solid ${T.border}`,
          }}>
            <ScoreRing score={correct} total={total} size={130} />
            <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: 12 }}>
              <div style={{ fontSize: 14, color: T.textDim }}>
                {accuracy >= 80 ? "Excellent performance" : accuracy >= 60 ? "Good effort — review the gaps" : accuracy >= 40 ? "Needs improvement — revisit the material" : "Significant gaps — deep review required"}
              </div>
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                <div><span style={{ color: T.green, fontWeight: 700 }}>{correct}</span><span style={{ color: T.textMuted, fontSize: 12 }}> correct</span></div>
                <div><span style={{ color: T.red, fontWeight: 700 }}>{incorrect}</span><span style={{ color: T.textMuted, fontSize: 12 }}> incorrect</span></div>
                <div><span style={{ color: T.textDim, fontWeight: 700 }}>{unanswered}</span><span style={{ color: T.textMuted, fontSize: 12 }}> skipped</span></div>
              </div>
            </div>
          </div>

          {/* GATE score (marks with negative marking) */}
          {isGate && (
            <div style={{
              display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginBottom: 28,
              background: "#2d1a4e", borderRadius: 14, padding: "20px", border: `1px solid ${T.purple}`,
            }}>
              <div>
                <div style={{ fontSize: 28, fontWeight: 800, color: T.purple, fontVariantNumeric: "tabular-nums" }}>
                  {marksObtained} <span style={{ fontSize: 16, color: T.textDim, fontWeight: 600 }}>/ {maxMarks}</span>
                </div>
                <div style={{ fontSize: 12, color: T.text, marginTop: 4 }}>GATE Marks (after negative marking)</div>
              </div>
              <div>
                <div style={{ fontSize: 28, fontWeight: 800, color: T.text, fontVariantNumeric: "tabular-nums" }}>
                  {pct(Math.max(marksObtained, 0), maxMarks)}%
                </div>
                <div style={{ fontSize: 12, color: T.textDim, marginTop: 4 }}>Marks percentage</div>
              </div>
              <div style={{ alignSelf: "center", fontSize: 12, color: T.textDim, lineHeight: 1.6 }}>
                Wrong MCQs deducted at −⅓ (1-mark) / −⅔ (2-mark). MSQ &amp; NAT carry no penalty.
              </div>
            </div>
          )}

          {/* Type breakdown (GATE) */}
          {isGate && byType && (
            <div style={{
              background: T.card, borderRadius: 12, padding: "20px", marginBottom: 28, border: `1px solid ${T.border}`,
            }}>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 14 }}>Accuracy by Question Type</div>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                {Object.entries(byType).map(([type, data]) => {
                  if (data.total === 0) return null;
                  const acc = pct(data.correct, data.total);
                  return (
                    <div key={type} style={{ flex: 1, minWidth: 100 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                        <span style={{ color: T.purple, fontWeight: 700 }}>{type}</span>
                        <span style={{ color: T.textDim }}>{data.correct}/{data.total}</span>
                      </div>
                      <div style={{ height: 6, background: T.border, borderRadius: 3 }}>
                        <div style={{ height: "100%", borderRadius: 3, background: T.purple, width: `${acc}%`, transition: "width 0.5s" }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 10, marginBottom: 28 }}>
            <StatCard label="Total Time" value={fmt(totalTime)} color={T.text} />
            <StatCard label="Avg / Question" value={`${avgTime}s`} color={T.accent} />
            <StatCard label="Fastest" value={`${fastest}s`} color={T.green} />
            <StatCard label="Slowest" value={`${slowest}s`} color={T.red} />
          </div>

          {/* Difficulty breakdown */}
          <div style={{
            background: T.card, borderRadius: 12, padding: "20px", marginBottom: 28,
            border: `1px solid ${T.border}`,
          }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 14 }}>Accuracy by Difficulty</div>
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
              {Object.entries(byDiff).map(([level, data]) => {
                if (data.total === 0) return null;
                const acc = pct(data.correct, data.total);
                const color = level === "easy" ? T.green : level === "hard" ? T.red : T.amber;
                return (
                  <div key={level} style={{ flex: 1, minWidth: 100 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                      <span style={{ color, fontWeight: 600, textTransform: "capitalize" }}>{level}</span>
                      <span style={{ color: T.textDim }}>{data.correct}/{data.total}</span>
                    </div>
                    <div style={{ height: 6, background: T.border, borderRadius: 3 }}>
                      <div style={{ height: "100%", borderRadius: 3, background: color, width: `${acc}%`, transition: "width 0.5s" }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Time distribution bar chart */}
          <div style={{
            background: T.card, borderRadius: 12, padding: "20px", marginBottom: 28,
            border: `1px solid ${T.border}`,
          }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 14 }}>Time per Question</div>
            <div style={{ display: "flex", alignItems: "flex-end", gap: 3, height: 80 }}>
              {details.map((d, i) => {
                const maxT = Math.max(...details.map(x => x.time), 1);
                const h = Math.max((d.time / maxT) * 70, 4);
                return (
                  <div key={i} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
                    <span style={{ fontSize: 9, color: T.textMuted }}>{d.time}s</span>
                    <div style={{
                      width: "100%", height: h, borderRadius: 3,
                      background: d.isCorrect ? T.green : d.status === "unanswered" ? T.textMuted : T.red,
                      transition: "height 0.5s",
                    }} />
                    <span style={{ fontSize: 9, color: T.textMuted }}>{i + 1}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Detailed Review */}
          <div style={{ marginBottom: 32 }}>
            <h3 style={{ fontSize: 16, fontWeight: 700, marginBottom: 14 }}>Question Review</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {questions.map((q, i) => {
                const d = details[i];
                const color = d.isCorrect ? T.green : d.status === "unanswered" ? T.textDim : T.red;
                return (
                  <details key={i} style={{
                    background: T.card, borderRadius: 10, border: `1px solid ${T.border}`,
                    overflow: "hidden",
                  }}>
                    <summary style={{
                      padding: "14px 16px", cursor: "pointer", display: "flex",
                      justifyContent: "space-between", alignItems: "center",
                      listStyle: "none", fontSize: 14,
                    }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
                        <span style={{
                          width: 28, height: 28, borderRadius: 6, display: "flex",
                          alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 800,
                          background: d.isCorrect ? T.greenDim : d.status === "unanswered" ? T.surface : T.redDim,
                          color, flexShrink: 0,
                          border: `1.5px solid ${color}`,
                        }}>
                          {d.isCorrect ? "✓" : d.status === "unanswered" ? "–" : "✗"}
                        </span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: T.textDim }}>
                          Q{i + 1}: {q.question}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, marginLeft: 8 }}>
                        {isGate && (
                          <span style={{
                            fontSize: 9, fontWeight: 800, padding: "1px 6px", borderRadius: 3,
                            background: "#2d1a4e", color: T.purple,
                          }}>{q.type} · {q.marks}m</span>
                        )}
                        {isGate && (
                          <span style={{
                            fontSize: 11, fontWeight: 700,
                            color: d.gained > 0 ? T.green : d.gained < 0 ? T.red : T.textMuted,
                          }}>{d.gained > 0 ? "+" : ""}{d.gained}</span>
                        )}
                        <span style={{ fontSize: 11, color: T.textMuted }}>{d.time}s</span>
                        <span style={{ fontSize: 12, color: T.textMuted }}>▾</span>
                      </div>
                    </summary>
                    <div style={{ padding: "0 16px 16px" }}>
                      <p style={{ fontSize: 14, lineHeight: 1.6, color: T.text, marginBottom: 12 }}>{q.question}</p>

                      {q.type === QTYPE.NAT ? (
                        <div style={{ fontSize: 13, lineHeight: 1.8 }}>
                          <div style={{ color: T.green }}>
                            <strong>Correct answer:</strong> {correctAnswerText(q)}
                          </div>
                          <div style={{ color: d.isCorrect ? T.green : T.red }}>
                            <strong>Your answer:</strong> {d.sel !== null ? `${d.sel}${q.unit ? " " + q.unit : ""}` : "—"}
                          </div>
                        </div>
                      ) : (
                        ["A", "B", "C", "D"].map(k => {
                          const correctHere = q.type === QTYPE.MSQ ? q.correct.includes(k) : k === q.correct;
                          const pickedHere = q.type === QTYPE.MSQ
                            ? (Array.isArray(d.sel) && d.sel.includes(k))
                            : k === d.sel;
                          let optCol = T.textDim, prefix = "  ";
                          if (correctHere) { optCol = T.green; prefix = "✓"; }
                          else if (pickedHere) { optCol = T.red; prefix = "✗"; }
                          return (
                            <div key={k} style={{ fontSize: 13, padding: "4px 0", color: optCol, display: "flex", gap: 6 }}>
                              <span style={{ fontWeight: 700, width: 18 }}>{prefix}</span>
                              <span><strong>{k}.</strong> {q.options[k]}</span>
                            </div>
                          );
                        })
                      )}

                      {(d.sel === null || (Array.isArray(d.sel) && d.sel.length === 0)) &&
                        <p style={{ fontSize: 12, color: T.textMuted, marginTop: 8, fontStyle: "italic" }}>Not attempted</p>}
                      <div style={{
                        marginTop: 12, padding: "10px 14px", borderRadius: 8,
                        background: T.surface, border: `1px solid ${T.border}`,
                        fontSize: 13, color: T.textDim, lineHeight: 1.6,
                      }}>
                        <span style={{ fontWeight: 700, color: T.accent }}>Explanation: </span>
                        {q.explanation}
                      </div>
                    </div>
                  </details>
                );
              })}
            </div>
          </div>

          {/* Targeted retake */}
          {(() => {
            const wrongCount = details.filter(d => d.status === "incorrect").length;
            const skippedCount = details.filter(d => d.status === "unanswered").length;
            const rec = { mode, pdfName: examName, questions, details, selections,
              correct, incorrect, unanswered, total, totalTime,
              accuracy, marksObtained, maxMarks };
            if (wrongCount + skippedCount === 0) return null;
            return (
              <div style={{
                background: T.card, borderRadius: 12, padding: "18px 20px", marginBottom: 28,
                border: `1px solid ${T.border}`,
              }}>
                <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Targeted Retake</div>
                <div style={{ fontSize: 12, color: T.textDim, marginBottom: 14 }}>
                  Drill only the questions you missed — same questions, fresh attempt.
                </div>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <button
                    onClick={() => retakeWrong(rec)}
                    disabled={wrongCount === 0}
                    style={{ ...btnDanger, flex: 1, minWidth: 180, opacity: wrongCount === 0 ? 0.4 : 1, cursor: wrongCount === 0 ? "default" : "pointer" }}
                  >
                    Retake Wrong ({wrongCount})
                  </button>
                  <button
                    onClick={() => retakeWrongAndSkipped(rec)}
                    disabled={wrongCount + skippedCount === 0}
                    style={{ ...btnSecondary, flex: 1, minWidth: 180 }}
                  >
                    Retake Wrong + Skipped ({wrongCount + skippedCount})
                  </button>
                </div>
              </div>
            );
          })()}

          {/* Bottom actions */}
          <div style={{ display: "flex", gap: 10, marginBottom: 40, flexWrap: "wrap" }}>
            <button onClick={retake} style={{ ...btnSecondary, flex: 1, padding: 14, minWidth: 160 }}>Retake Same Questions</button>
            <button onClick={openHistory} style={{ ...btnSecondary, flex: 1, padding: 14, minWidth: 160 }}>View History</button>
            <button onClick={newMaterial} style={{ ...btnPrimary, flex: 1, padding: 14, minWidth: 160 }}>New PDF</button>
          </div>
        </div>

        <style>{`
          details > summary::-webkit-details-marker { display: none; }
          details > summary { list-style: none; }
        `}</style>
      </div>
    );
  }

  // ═══════════════════════════════════════
  // HISTORY SCREEN
  // ═══════════════════════════════════════
  if (screen === SCREEN.HISTORY) {
    const fmtDate = (ts) => {
      try {
        const d = new Date(ts);
        return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      } catch { return ""; }
    };
    const modeLabel = (m) => m === MODE.GATE ? "GATE" : m === MODE.TEST ? "Test" : "Practice";
    const modeColor = (m) => m === MODE.GATE ? T.purple : m === MODE.TEST ? T.red : T.green;

    return (
      <div style={{
        minHeight: "100vh", background: T.bg, color: T.text,
        fontFamily: "'Inter', -apple-system, system-ui, sans-serif", padding: "32px 20px",
      }}>
        <div style={{ maxWidth: 720, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 28, flexWrap: "wrap", gap: 12 }}>
            <div>
              <h1 style={{ fontSize: 26, fontWeight: 800, margin: 0, marginBottom: 4 }}>History</h1>
              <p style={{ color: T.textDim, fontSize: 13, margin: 0 }}>
                {history.length} saved attempt{history.length !== 1 ? "s" : ""}
              </p>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              {history.length > 0 && <button onClick={() => setPendingDelete({ type: "all" })} style={btnGhost}>Clear All</button>}
              <button onClick={() => setScreen(SCREEN.SETUP)} style={btnPrimary}>Back</button>
            </div>
          </div>

          {history.length === 0 ? (
            <div style={{
              background: T.card, borderRadius: 12, padding: "48px 24px", border: `1px solid ${T.border}`,
              textAlign: "center", color: T.textDim,
            }}>
              <div style={{ fontSize: 32, marginBottom: 12 }}>🗒</div>
              <div style={{ fontSize: 15, fontWeight: 600, color: T.text, marginBottom: 4 }}>No attempts yet</div>
              <div style={{ fontSize: 13 }}>Finish a test, practice set, or GATE paper and it'll show up here.</div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {history.map(rec => {
                const wrongCount = rec.details.filter(d => d.status === "incorrect").length;
                const skippedCount = rec.details.filter(d => d.status === "unanswered").length;
                return (
                  <div key={rec.id} style={{
                    background: T.card, borderRadius: 12, padding: "16px 18px", border: `1px solid ${T.border}`,
                  }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                          <span style={{
                            fontSize: 10, fontWeight: 800, padding: "2px 8px", borderRadius: 4,
                            background: modeColor(rec.mode) + "22", color: modeColor(rec.mode),
                            textTransform: "uppercase", letterSpacing: 0.5,
                          }}>{modeLabel(rec.mode)}</span>
                          <span style={{ fontSize: 12, color: T.textMuted }}>{fmtDate(rec.finishedAt)}</span>
                          {rec.pdfName && (
                            <span style={{ fontSize: 12, color: T.textDim, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 220 }}>
                              {rec.pdfName}
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13 }}>
                          <span><span style={{ color: T.text, fontWeight: 700 }}>{rec.accuracy}%</span><span style={{ color: T.textMuted }}> acc</span></span>
                          {rec.mode === MODE.GATE && rec.marksObtained != null && (
                            <span><span style={{ color: T.purple, fontWeight: 700 }}>{rec.marksObtained}</span><span style={{ color: T.textMuted }}>/{rec.maxMarks} marks</span></span>
                          )}
                          <span><span style={{ color: T.green, fontWeight: 700 }}>{rec.correct}</span><span style={{ color: T.textMuted }}> ✓</span></span>
                          <span><span style={{ color: T.red, fontWeight: 700 }}>{rec.incorrect}</span><span style={{ color: T.textMuted }}> ✗</span></span>
                          <span><span style={{ color: T.textDim, fontWeight: 700 }}>{rec.unanswered}</span><span style={{ color: T.textMuted }}> skipped</span></span>
                          <span style={{ color: T.textMuted }}>{fmt(rec.totalTime)}</span>
                        </div>
                      </div>
                      <button onClick={() => setPendingDelete({ type: "one", id: rec.id, label: `${modeLabel(rec.mode)} · ${fmtDate(rec.finishedAt)}${rec.pdfName ? ` · ${rec.pdfName}` : ""}` })} style={{
                        ...btnBase, padding: "4px 10px", fontSize: 16, lineHeight: 1,
                        background: "transparent", color: T.textMuted, border: `1px solid ${T.border}`,
                      }} title="Delete">×</button>
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 14 }}>
                      <button onClick={() => reviewHistoryItem(rec)} style={{ ...btnSecondary, padding: "8px 14px", fontSize: 13 }}>Review</button>
                      <button onClick={() => retakeWrong(rec)} disabled={wrongCount === 0} style={{
                        ...btnBase, padding: "8px 14px", fontSize: 13,
                        background: wrongCount === 0 ? T.surface : T.redDim, color: wrongCount === 0 ? T.textMuted : T.red,
                        border: `1px solid ${wrongCount === 0 ? T.border : T.red}`,
                        cursor: wrongCount === 0 ? "default" : "pointer",
                      }}>Retake Wrong ({wrongCount})</button>
                      <button onClick={() => retakeWrongAndSkipped(rec)} disabled={wrongCount + skippedCount === 0} style={{
                        ...btnBase, padding: "8px 14px", fontSize: 13,
                        background: T.surface, color: (wrongCount + skippedCount) === 0 ? T.textMuted : T.text,
                        border: `1px solid ${T.border}`,
                        cursor: (wrongCount + skippedCount) === 0 ? "default" : "pointer",
                      }}>Wrong + Skipped ({wrongCount + skippedCount})</button>
                      <button onClick={() => startExamWith(rec.questions, rec.mode, rec.pdfName)} style={{ ...btnSecondary, padding: "8px 14px", fontSize: 13 }}>
                        Retake All
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Delete confirmation */}
        {pendingDelete && (
          <div style={{
            position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 50,
            display: "flex", alignItems: "center", justifyContent: "center", padding: 20,
          }}
            onClick={() => setPendingDelete(null)}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{
                background: T.card, borderRadius: 16, padding: 28, maxWidth: 420, width: "100%",
                border: `1px solid ${T.border}`, textAlign: "center",
              }}
            >
              <div style={{ width: 52, height: 52, borderRadius: "50%", background: T.redDim, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 18px", fontSize: 22, border: `2px solid ${T.red}` }}>
                🗑
              </div>
              <h2 style={{ fontSize: 19, fontWeight: 700, marginBottom: 8 }}>
                {pendingDelete.type === "all" ? "Clear all history?" : "Remove this attempt?"}
              </h2>
              <p style={{ color: T.textDim, fontSize: 14, lineHeight: 1.6, marginBottom: 22 }}>
                {pendingDelete.type === "all"
                  ? <>This permanently deletes all <span style={{ color: T.text, fontWeight: 700 }}>{history.length}</span> saved attempt{history.length !== 1 ? "s" : ""}, including their questions and answers. This can't be undone.</>
                  : <>This permanently deletes <span style={{ color: T.text, fontWeight: 700 }}>{pendingDelete.label}</span>, including its questions and answers. This can't be undone.</>}
              </p>
              <div style={{ display: "flex", gap: 12 }}>
                <button onClick={() => setPendingDelete(null)} style={{ ...btnGhost, flex: 1 }}>Cancel</button>
                <button onClick={confirmDelete} style={{ ...btnDanger, flex: 1 }}>
                  {pendingDelete.type === "all" ? "Delete All" : "Delete"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return null;
}
