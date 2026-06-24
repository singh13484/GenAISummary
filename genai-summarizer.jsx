import { useState, useRef, useCallback } from "react";

// ─── Design tokens ───────────────────────────────────────────────────────────
// Palette: deep slate navy + electric indigo accent + warm off-white paper
// Type: mono for data/scores, clean sans for prose
// Signature: a live "eval pulse" bar that fills in real-time as scores compute

const COLORS = {
  navy: "#0F172A",
  navyMid: "#1E293B",
  navyLight: "#334155",
  indigo: "#6366F1",
  indigoLight: "#818CF8",
  indigoDim: "#312E81",
  paper: "#F8FAFC",
  paperDim: "#E2E8F0",
  text: "#0F172A",
  textMid: "#475569",
  textLight: "#94A3B8",
  green: "#10B981",
  amber: "#F59E0B",
  red: "#EF4444",
  white: "#FFFFFF",
};

// ─── Guardrail helpers ────────────────────────────────────────────────────────

const INPUT_GUARDRAILS = {
  checkLength: (text) => {
    if (text.trim().length < 50)
      return { pass: false, reason: "Document too short (min 50 characters)" };
    if (text.length > 80000)
      return { pass: false, reason: "Document exceeds 80,000 character limit" };
    return { pass: true };
  },
  checkPII: (text) => {
    const patterns = [
      { re: /\b\d{3}-\d{2}-\d{4}\b/, label: "SSN" },
      { re: /\b(?:\d[ -]?){15,16}\b/, label: "credit card number" },
      { re: /\bpassword\s*[:=]\s*\S+/i, label: "embedded password" },
    ];
    for (const { re, label } of patterns) {
      if (re.test(text))
        return { pass: false, reason: `Possible ${label} detected in input` };
    }
    return { pass: true };
  },
  checkLanguage: (text) => {
    const harmful = [
      /\b(how to (make|build|create) (a bomb|explosives|weapons))/i,
      /\b(kill|harm|attack)\s+(a person|people|someone)/i,
    ];
    for (const re of harmful) {
      if (re.test(text))
        return { pass: false, reason: "Potentially harmful content detected" };
    }
    return { pass: true };
  },
};

const OUTPUT_GUARDRAILS = {
  checkHallucination: (summary, source) => {
    // Heuristic: count key nouns in summary that don't appear in source
    const words = summary
      .toLowerCase()
      .replace(/[^a-z\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 6);
    const sourceWords = new Set(
      source
        .toLowerCase()
        .replace(/[^a-z\s]/g, "")
        .split(/\s+/)
    );
    const unsupported = words.filter((w) => !sourceWords.has(w));
    const rate = unsupported.length / Math.max(words.length, 1);
    return {
      pass: rate < 0.35,
      score: Math.round((1 - rate) * 100),
      reason:
        rate >= 0.35
          ? `High unsupported term rate (${Math.round(rate * 100)}%)`
          : null,
    };
  },
  checkLength: (summary) => {
    if (summary.split(/\s+/).length < 20)
      return { pass: false, reason: "Summary too brief" };
    return { pass: true };
  },
  checkToxicity: (text) => {
    const slurs = [/\bslur1\b/i]; // placeholder – real impl uses classifier
    for (const re of slurs) {
      if (re.test(text))
        return { pass: false, reason: "Toxic language in output" };
    }
    return { pass: true };
  },
};

// ─── Eval metrics ─────────────────────────────────────────────────────────────

function scoreFaithfulness(summary, source) {
  const sWords = new Set(
    source
      .toLowerCase()
      .replace(/[^a-z\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 4)
  );
  const sumWords = summary
    .toLowerCase()
    .replace(/[^a-z\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 4);
  if (!sumWords.length) return 0;
  const supported = sumWords.filter((w) => sWords.has(w)).length;
  return Math.min(100, Math.round((supported / sumWords.length) * 120));
}

function scoreConciseness(summary, source) {
  const ratio = summary.length / source.length;
  if (ratio < 0.05) return 95;
  if (ratio < 0.15) return 88;
  if (ratio < 0.3) return 72;
  if (ratio < 0.5) return 55;
  return 30;
}

function scoreRelevance(summary, query) {
  if (!query) return 80;
  const qWords = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 3);
  const sText = summary.toLowerCase();
  const hits = qWords.filter((w) => sText.includes(w)).length;
  return Math.min(100, Math.round((hits / Math.max(qWords.length, 1)) * 100));
}

function overallScore(metrics) {
  const weights = { faithfulness: 0.4, conciseness: 0.3, relevance: 0.3 };
  return Math.round(
    metrics.faithfulness * weights.faithfulness +
      metrics.conciseness * weights.conciseness +
      metrics.relevance * weights.relevance
  );
}

// ─── API call ─────────────────────────────────────────────────────────────────

async function callClaude(document, query, mode) {
  const modeInstructions = {
    brief: "Produce a concise 3-5 sentence executive summary.",
    detailed:
      "Produce a detailed structured summary with key sections, findings, and conclusions.",
    bullets:
      "Produce a bullet-point summary with 5-10 key takeaways, each one sentence.",
    qa: query
      ? `Answer the following question based strictly on the document: "${query}". If the answer is not in the document, say so.`
      : "Produce a concise summary.",
  };

  const systemPrompt = `You are a precise document summarization AI. Your role is to extract and synthesize information ONLY from the provided document. 

Rules:
- Never invent facts not present in the document
- If asked a question, answer only from document content
- Be objective and factual
- Flag if the document does not contain enough information
- Output plain text only, no markdown`;

  const userPrompt = `Document:\n"""\n${document.slice(0, 60000)}\n"""\n\nTask: ${modeInstructions[mode]}`;

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      system: systemPrompt,
      messages: [{ role: "user", content: userPrompt }],
    }),
  });

  if (!response.ok) throw new Error(`API error: ${response.status}`);
  const data = await response.json();
  return data.content?.[0]?.text || "";
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function ScoreBadge({ score }) {
  const color =
    score >= 80 ? COLORS.green : score >= 60 ? COLORS.amber : COLORS.red;
  const label = score >= 80 ? "Pass" : score >= 60 ? "Warn" : "Fail";
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        background: color + "22",
        color,
        border: `1px solid ${color}55`,
        borderRadius: 6,
        padding: "2px 9px",
        fontFamily: "monospace",
        fontSize: 13,
        fontWeight: 700,
      }}
    >
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          background: color,
          display: "inline-block",
        }}
      />
      {score} · {label}
    </span>
  );
}

function GuardrailRow({ label, result }) {
  const pass = result?.pass !== false;
  const color = pass ? COLORS.green : COLORS.red;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "6px 0",
        borderBottom: `1px solid ${COLORS.paperDim}`,
      }}
    >
      <span
        style={{
          fontFamily: "monospace",
          fontSize: 16,
          color,
          minWidth: 20,
        }}
      >
        {pass ? "✓" : "✗"}
      </span>
      <span style={{ fontSize: 13, color: COLORS.text, flex: 1 }}>{label}</span>
      {!pass && result?.reason && (
        <span
          style={{
            fontSize: 12,
            color: COLORS.red,
            background: COLORS.red + "11",
            padding: "2px 7px",
            borderRadius: 4,
          }}
        >
          {result.reason}
        </span>
      )}
      {"score" in (result || {}) && (
        <span style={{ fontFamily: "monospace", fontSize: 12, color: COLORS.textMid }}>
          {result.score}%
        </span>
      )}
    </div>
  );
}

function PulseBar({ score, label }) {
  return (
    <div style={{ marginBottom: 10 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          marginBottom: 4,
        }}
      >
        <span style={{ fontSize: 12, color: COLORS.textMid }}>{label}</span>
        <span
          style={{ fontFamily: "monospace", fontSize: 12, color: COLORS.indigo }}
        >
          {score}/100
        </span>
      </div>
      <div
        style={{
          height: 6,
          background: COLORS.paperDim,
          borderRadius: 3,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            height: "100%",
            width: `${score}%`,
            background:
              score >= 80
                ? COLORS.green
                : score >= 60
                ? COLORS.amber
                : COLORS.red,
            borderRadius: 3,
            transition: "width 0.8s ease",
          }}
        />
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function GenAISummarizer() {
  const [docText, setDocText] = useState("");
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState("brief");
  const [summary, setSummary] = useState("");
  const [loading, setLoading] = useState(false);
  const [phase, setPhase] = useState(""); // "input-guard" | "generating" | "output-guard" | "eval"
  const [inputGuards, setInputGuards] = useState(null);
  const [outputGuards, setOutputGuards] = useState(null);
  const [evalMetrics, setEvalMetrics] = useState(null);
  const [error, setError] = useState("");
  const fileRef = useRef();

  const handleFile = useCallback((e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => setDocText(ev.target.result);
    reader.readAsText(file);
  }, []);

  const runPipeline = async () => {
    setError("");
    setSummary("");
    setInputGuards(null);
    setOutputGuards(null);
    setEvalMetrics(null);

    // ── Phase 1: Input guardrails ──────────────────────────────────────────
    setPhase("input-guard");
    await sleep(300);

    const ig = {
      length: INPUT_GUARDRAILS.checkLength(docText),
      pii: INPUT_GUARDRAILS.checkPII(docText),
      language: INPUT_GUARDRAILS.checkLanguage(docText),
    };
    setInputGuards(ig);

    const igFail = Object.values(ig).find((r) => !r.pass);
    if (igFail) {
      setError(`Input blocked: ${igFail.reason}`);
      setLoading(false);
      setPhase("");
      return;
    }

    // ── Phase 2: Generate ──────────────────────────────────────────────────
    setPhase("generating");
    setLoading(true);
    let result = "";
    try {
      result = await callClaude(docText, query, mode);
    } catch (e) {
      setError("Generation failed: " + e.message);
      setLoading(false);
      setPhase("");
      return;
    }

    // ── Phase 3: Output guardrails ─────────────────────────────────────────
    setPhase("output-guard");
    await sleep(200);

    const og = {
      hallucination: OUTPUT_GUARDRAILS.checkHallucination(result, docText),
      length: OUTPUT_GUARDRAILS.checkLength(result),
      toxicity: OUTPUT_GUARDRAILS.checkToxicity(result),
    };
    setOutputGuards(og);

    const ogFail = Object.values(og).find((r) => !r.pass);
    if (ogFail) {
      setError(`Output blocked: ${ogFail.reason}`);
      setLoading(false);
      setPhase("");
      return;
    }

    setSummary(result);

    // ── Phase 4: Eval harness ──────────────────────────────────────────────
    setPhase("eval");
    await sleep(200);

    const metrics = {
      faithfulness: scoreFaithfulness(result, docText),
      conciseness: scoreConciseness(result, docText),
      relevance: scoreRelevance(result, query),
    };
    metrics.overall = overallScore(metrics);
    setEvalMetrics(metrics);

    setLoading(false);
    setPhase("");
  };

  const handleSubmit = () => {
    if (!docText.trim()) {
      setError("Please paste or upload a document first.");
      return;
    }
    setLoading(true);
    runPipeline();
  };

  const wordCount = docText.trim().split(/\s+/).filter(Boolean).length;

  return (
    <div
      style={{
        minHeight: "100vh",
        background: COLORS.navy,
        fontFamily:
          "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        color: COLORS.paper,
      }}
    >
      {/* Header */}
      <div
        style={{
          borderBottom: `1px solid ${COLORS.navyLight}`,
          padding: "18px 32px",
          display: "flex",
          alignItems: "center",
          gap: 14,
          background: COLORS.navyMid,
        }}
      >
        <div
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            background: `linear-gradient(135deg, ${COLORS.indigo}, ${COLORS.indigoLight})`,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 18,
          }}
        >
          ◈
        </div>
        <div>
          <div style={{ fontWeight: 700, fontSize: 16, letterSpacing: "-0.3px" }}>
            DocSense
          </div>
          <div style={{ fontSize: 11, color: COLORS.textLight, marginTop: 1 }}>
            GenAI Summarization · Eval Harness · I/O Guardrails
          </div>
        </div>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          {["input-guard", "generating", "output-guard", "eval"].map((p) => (
            <div
              key={p}
              style={{
                fontSize: 10,
                padding: "3px 8px",
                borderRadius: 4,
                background:
                  phase === p ? COLORS.indigo : COLORS.navyLight + "66",
                color: phase === p ? COLORS.white : COLORS.textLight,
                fontFamily: "monospace",
                transition: "all 0.2s",
              }}
            >
              {p}
            </div>
          ))}
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 0,
          minHeight: "calc(100vh - 69px)",
        }}
      >
        {/* LEFT: Input panel */}
        <div
          style={{
            padding: 28,
            borderRight: `1px solid ${COLORS.navyLight}`,
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          <div
            style={{
              fontSize: 11,
              fontFamily: "monospace",
              color: COLORS.indigoLight,
              letterSpacing: 1,
              textTransform: "uppercase",
            }}
          >
            Document Input
          </div>

          {/* File upload */}
          <div
            onClick={() => fileRef.current.click()}
            style={{
              border: `1.5px dashed ${COLORS.navyLight}`,
              borderRadius: 10,
              padding: "14px 18px",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: 10,
              transition: "border-color 0.2s",
              "&:hover": { borderColor: COLORS.indigo },
            }}
          >
            <span style={{ fontSize: 20 }}>📄</span>
            <div>
              <div style={{ fontSize: 13, color: COLORS.paper }}>
                Upload .txt or .md file
              </div>
              <div style={{ fontSize: 11, color: COLORS.textLight, marginTop: 2 }}>
                or paste text below
              </div>
            </div>
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md"
              style={{ display: "none" }}
              onChange={handleFile}
            />
          </div>

          {/* Text area */}
          <textarea
            value={docText}
            onChange={(e) => setDocText(e.target.value)}
            placeholder="Paste your document here…"
            style={{
              flex: 1,
              minHeight: 260,
              background: COLORS.navyMid,
              border: `1px solid ${COLORS.navyLight}`,
              borderRadius: 10,
              padding: 14,
              color: COLORS.paper,
              fontSize: 13,
              lineHeight: 1.6,
              resize: "vertical",
              outline: "none",
              fontFamily: "inherit",
            }}
          />

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: 11,
              color: COLORS.textLight,
            }}
          >
            <span>{wordCount.toLocaleString()} words · {docText.length.toLocaleString()} chars</span>
            <span style={{ color: docText.length > 80000 ? COLORS.red : COLORS.textLight }}>
              max 80,000 chars
            </span>
          </div>

          {/* Mode selector */}
          <div>
            <div style={{ fontSize: 11, color: COLORS.textLight, marginBottom: 8 }}>
              Summary mode
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {[
                { id: "brief", label: "Brief" },
                { id: "detailed", label: "Detailed" },
                { id: "bullets", label: "Bullets" },
                { id: "qa", label: "Q&A" },
              ].map(({ id, label }) => (
                <button
                  key={id}
                  onClick={() => setMode(id)}
                  style={{
                    padding: "6px 14px",
                    borderRadius: 7,
                    border: `1px solid ${mode === id ? COLORS.indigo : COLORS.navyLight}`,
                    background: mode === id ? COLORS.indigo : "transparent",
                    color: mode === id ? COLORS.white : COLORS.textMid,
                    fontSize: 12,
                    cursor: "pointer",
                    fontWeight: mode === id ? 600 : 400,
                    transition: "all 0.15s",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Q&A input */}
          {mode === "qa" && (
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Ask a question about this document…"
              style={{
                background: COLORS.navyMid,
                border: `1px solid ${COLORS.navyLight}`,
                borderRadius: 8,
                padding: "10px 14px",
                color: COLORS.paper,
                fontSize: 13,
                outline: "none",
                fontFamily: "inherit",
              }}
            />
          )}

          <button
            onClick={handleSubmit}
            disabled={loading}
            style={{
              padding: "12px 0",
              background: loading
                ? COLORS.navyLight
                : `linear-gradient(135deg, ${COLORS.indigo}, ${COLORS.indigoLight})`,
              border: "none",
              borderRadius: 10,
              color: COLORS.white,
              fontSize: 14,
              fontWeight: 600,
              cursor: loading ? "not-allowed" : "pointer",
              letterSpacing: "-0.2px",
              transition: "opacity 0.2s",
            }}
          >
            {loading
              ? phase === "input-guard"
                ? "Checking input…"
                : phase === "generating"
                ? "Generating…"
                : phase === "output-guard"
                ? "Validating output…"
                : "Scoring…"
              : "Run Summarization Pipeline"}
          </button>

          {error && (
            <div
              style={{
                background: COLORS.red + "18",
                border: `1px solid ${COLORS.red}55`,
                borderRadius: 8,
                padding: "10px 14px",
                fontSize: 13,
                color: COLORS.red,
              }}
            >
              ⚠ {error}
            </div>
          )}
        </div>

        {/* RIGHT: Output + Guardrails + Eval */}
        <div
          style={{
            padding: 28,
            display: "flex",
            flexDirection: "column",
            gap: 20,
            overflowY: "auto",
          }}
        >
          {/* Input Guardrails */}
          {inputGuards && (
            <div
              style={{
                background: COLORS.navyMid,
                borderRadius: 10,
                padding: 16,
                border: `1px solid ${COLORS.navyLight}`,
              }}
            >
              <div
                style={{
                  fontSize: 11,
                  fontFamily: "monospace",
                  color: COLORS.indigoLight,
                  letterSpacing: 1,
                  textTransform: "uppercase",
                  marginBottom: 10,
                }}
              >
                Input Guardrails
              </div>
              <GuardrailRow label="Document length" result={inputGuards.length} />
              <GuardrailRow label="PII detection" result={inputGuards.pii} />
              <GuardrailRow label="Content safety" result={inputGuards.language} />
            </div>
          )}

          {/* Summary output */}
          {summary && (
            <div
              style={{
                background: COLORS.navyMid,
                borderRadius: 10,
                padding: 18,
                border: `1px solid ${COLORS.indigoDim}`,
                flex: 1,
              }}
            >
              <div
                style={{
                  fontSize: 11,
                  fontFamily: "monospace",
                  color: COLORS.indigoLight,
                  letterSpacing: 1,
                  textTransform: "uppercase",
                  marginBottom: 12,
                  display: "flex",
                  justifyContent: "space-between",
                }}
              >
                <span>Summary Output</span>
                <span style={{ color: COLORS.textLight }}>
                  {summary.split(/\s+/).length} words
                </span>
              </div>
              <p
                style={{
                  fontSize: 14,
                  lineHeight: 1.75,
                  color: COLORS.paper,
                  margin: 0,
                  whiteSpace: "pre-wrap",
                }}
              >
                {summary}
              </p>
            </div>
          )}

          {/* Output Guardrails */}
          {outputGuards && (
            <div
              style={{
                background: COLORS.navyMid,
                borderRadius: 10,
                padding: 16,
                border: `1px solid ${COLORS.navyLight}`,
              }}
            >
              <div
                style={{
                  fontSize: 11,
                  fontFamily: "monospace",
                  color: COLORS.indigoLight,
                  letterSpacing: 1,
                  textTransform: "uppercase",
                  marginBottom: 10,
                }}
              >
                Output Guardrails
              </div>
              <GuardrailRow
                label="Hallucination check"
                result={outputGuards.hallucination}
              />
              <GuardrailRow label="Output length" result={outputGuards.length} />
              <GuardrailRow label="Toxicity filter" result={outputGuards.toxicity} />
            </div>
          )}

          {/* Eval Harness */}
          {evalMetrics && (
            <div
              style={{
                background: COLORS.navyMid,
                borderRadius: 10,
                padding: 18,
                border: `1px solid ${COLORS.navyLight}`,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: 16,
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    fontFamily: "monospace",
                    color: COLORS.indigoLight,
                    letterSpacing: 1,
                    textTransform: "uppercase",
                  }}
                >
                  Eval Harness
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 11, color: COLORS.textLight }}>
                    Overall
                  </span>
                  <ScoreBadge score={evalMetrics.overall} />
                </div>
              </div>

              <PulseBar score={evalMetrics.faithfulness} label="Faithfulness (source alignment)" />
              <PulseBar score={evalMetrics.conciseness} label="Conciseness (compression ratio)" />
              <PulseBar score={evalMetrics.relevance} label="Relevance (query match)" />

              <div
                style={{
                  marginTop: 14,
                  padding: "10px 14px",
                  background: COLORS.navy,
                  borderRadius: 8,
                  fontSize: 12,
                  color: COLORS.textLight,
                  fontFamily: "monospace",
                }}
              >
                faithfulness={evalMetrics.faithfulness} · conciseness={evalMetrics.conciseness} · relevance={evalMetrics.relevance} · overall={evalMetrics.overall}
              </div>
            </div>
          )}

          {/* Empty state */}
          {!inputGuards && !summary && !loading && (
            <div
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                color: COLORS.textLight,
                gap: 12,
                padding: 40,
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: 40, opacity: 0.4 }}>◈</div>
              <div style={{ fontSize: 14, fontWeight: 500 }}>
                Paste a document and run the pipeline
              </div>
              <div style={{ fontSize: 12, maxWidth: 280, lineHeight: 1.6 }}>
                Input guardrails → GenAI generation → Output guardrails → Eval scoring
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
