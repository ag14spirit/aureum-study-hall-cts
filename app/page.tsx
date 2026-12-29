"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { allQuestions, BaseQuestion, Domain, domainMeta, EXAM_ORDER, ExamConfig, examConfigs, ExamId, examLoaded, finalCramQuestions, loadExams, questions, researchSources } from "./question-bank";
import { Icon } from "./icon";
import { NarrationPlayer } from "./narration-player";
import { rationaleNarrationClips, requestNarrationClip } from "./narration";
import {
  AnswerValue,
  applyProgressBackup,
  AttemptSummary,
  buildProgressBackup,
  CsvRestoreResult,
  HISTORY_CAP,
  mergeAttemptHistory,
  Mode,
  parseAndValidateBackup,
  parseSessionCsv,
  PROGRESS_IMPORTED_EVENT,
  ProgressBackupV1,
  readSavedReport,
  readSavedSession,
  reportStorageKey,
  SavedReport,
  SavedSession,
  SessionDuty,
  SessionSize,
} from "./progress-backup";

type Screen = "start" | "exam" | "results";

const STORAGE_KEY = "aureum-study-hall-cts-session-v1";
const HISTORY_KEY = "aureum-study-hall-cts-history-v1";
const TOTAL_QUESTIONS = questions.length;
const OFFICIAL_EXAM_QUESTIONS = 115;
const OFFICIAL_EXAM_SECONDS = 150 * 60;
const SESSION_SIZES: SessionSize[] = [20, 60, 75, 115, 300];
const DUTY_WEIGHTS: Record<"A" | "B" | "C" | "D", number> = { A: 0.35, B: 0.30, C: 0.15, D: 0.20 };
const SHORTCUTS_KEY = "aureum-study-hall-shortcuts-v1";
const TIME_WARNINGS = [60, 5 * 60, 15 * 60];
const letters = "ABCDE";
/** Shown at 58px at most, so the small file is enough on nearly every screen. */
const SEAL = { src: "./favicon-512.png", srcSet: "./favicon-192.png 192w, ./favicon-512.png 512w", sizes: "58px" };
const standardQuestionIds = questions.map((question) => question.id);
const finalCramQuestionIds = finalCramQuestions.map((question) => question.id);
const questionById = new Map(allQuestions.map((question) => [question.id, question]));

function seedToNumber(seed: string) {
  let value = 2166136261;
  for (const character of seed) {
    value ^= character.charCodeAt(0);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function seededRandom(seed: string) {
  let value = seedToNumber(seed);
  return () => {
    value += 0x6D2B79F5;
    let result = value;
    result = Math.imul(result ^ result >>> 15, result | 1);
    result ^= result + Math.imul(result ^ result >>> 7, result | 61);
    return ((result ^ result >>> 14) >>> 0) / 4294967296;
  };
}

function newSessionSeed() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0").toUpperCase();
}

function safeSetStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function readHistory(key: string): AttemptSummary[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved.slice(0, HISTORY_CAP) : [];
  } catch {
    return [];
  }
}

function safeRemoveStorage(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

function shuffledIds(source: number[], random = Math.random) {
  const ids = [...source];
  for (let index = ids.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(random() * (index + 1));
    [ids[index], ids[randomIndex]] = [ids[randomIndex], ids[index]];
  }
  return ids;
}

function examSeconds(questionCount: number) {
  return Math.round((OFFICIAL_EXAM_SECONDS / OFFICIAL_EXAM_QUESTIONS) * questionCount);
}

function diversifiedQuestionIds(candidates: BaseQuestion[], count: number, shouldShuffle: boolean, random: () => number) {
  const topicGroups = new Map<string, number[]>();
  for (const question of candidates) {
    const key = `${question.topic} ${correctLabel(question)}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    topicGroups.set(key, [...(topicGroups.get(key) ?? []), question.id]);
  }
  let groups = [...topicGroups.values()].map((ids) => shouldShuffle ? shuffledIds(ids, random) : ids);
  if (shouldShuffle) groups = shuffledIds(groups.map((_, index) => index), random).map((index) => groups[index]);
  const selected: number[] = [];
  for (let round = 0; selected.length < count && groups.some((group) => round < group.length); round += 1) {
    for (const group of groups) {
      if (round < group.length) selected.push(group[round]);
      if (selected.length === count) break;
    }
  }
  return selected;
}

function buildQuestionOrder(requested: SessionSize, duty: SessionDuty, shouldShuffle: boolean, mode: Mode, seed: string, examConfig: ExamConfig = examConfigs.cts) {
  const random = seededRandom(seed);
  const examStandardIds = examConfig.questions.map((question) => question.id);
  const examFinalCramIds = examConfig.finalCramQuestions.map((question) => question.id);
  if (requested === 75) return shouldShuffle ? shuffledIds(examFinalCramIds, random) : [...examFinalCramIds];

  const sourceQuestions = mode === "exam"
    ? examConfig.questions.filter((question) => question.type === "single")
    : examConfig.questions;

  if (duty !== "all") {
    const candidates = sourceQuestions.filter((question) => question.domain === duty);
    const count = Math.min(requested, candidates.length);
    const selected = diversifiedQuestionIds(candidates, count, shouldShuffle, random);
    return shouldShuffle ? shuffledIds(selected, random) : selected;
  }

  if (requested >= examConfig.questions.length) return shouldShuffle ? shuffledIds(examStandardIds, random) : [...examStandardIds];

  const domains = examConfig.domains;
  const allocations = domains.map((domain) => {
    const weight = examConfig.domainMeta[domain]?.weightNum ?? (DUTY_WEIGHTS[domain as "A" | "B" | "C" | "D"] ?? 0.25);
    return {
      domain,
      count: Math.floor(requested * weight),
      remainder: (requested * weight) % 1,
    };
  });
  let unassigned = requested - allocations.reduce((sum, item) => sum + item.count, 0);
  for (const item of [...allocations].sort((a, b) => b.remainder - a.remainder)) {
    if (unassigned <= 0) break;
    item.count += 1;
    unassigned -= 1;
  }

  const selected = allocations.flatMap(({ domain, count }) => {
    const candidates = sourceQuestions.filter((question) => question.domain === domain);
    return diversifiedQuestionIds(candidates, count, shouldShuffle, random);
  });
  return shouldShuffle ? shuffledIds(selected, random) : selected.sort((a, b) => a - b);
}

function visiblePrompt(question: BaseQuestion) {
  return question.prompt
    .replace(/\s*Select the correct labeled region in the diagram\.\s*$/i, "")
    .replace(/\s*Draw the connection from the prompt node to the best destination\.\s*$/i, "")
    .trim();
}

function questionStyle(question: BaseQuestion) {
  if (question.type === "single") return "Single best answer";
  if (question.type === "multi") return "Multiple-answer study activity";
  if (question.type === "hotspot") return "Labeled-choice study activity";
  if (question.type === "connect") return "Matching study activity";
  if (question.type === "order") return "Sequencing study activity";
  return "Calculation study activity";
}

function sameArray(a: unknown[], b: unknown[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function isCorrect(question: BaseQuestion, response: AnswerValue) {
  if (response === null || response === undefined) return false;
  if (question.type === "numeric") {
    const value = Number(response);
    return Number.isFinite(value) && Math.abs(value - (question.numericAnswer ?? 0)) <= (question.tolerance ?? 0);
  }
  if (question.type === "order") return Array.isArray(response) && sameArray(response, question.steps ?? []);
  if (question.type === "multi") {
    return Array.isArray(response) && sameArray([...response].sort(), [...((question.answer as number[]) ?? [])].sort());
  }
  return response === question.answer;
}

function answered(question: BaseQuestion, response: AnswerValue) {
  if (question.type === "order") return Array.isArray(response) && response.length > 0;
  if (question.type === "multi") return Array.isArray(response) && response.length > 0;
  return response !== null && response !== undefined && response !== "";
}

function shuffledSteps(question: BaseQuestion) {
  const steps = [...(question.steps ?? [])];
  if (steps.length < 2) return steps;
  const shift = (question.id % (steps.length - 1)) + 1;
  return [...steps.slice(shift), ...steps.slice(0, shift)].reverse();
}

function formatTime(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function responseLabel(question: BaseQuestion, response: AnswerValue) {
  if (response === null || response === undefined || response === "") return "No response";
  if (question.type === "order" && Array.isArray(response)) return response.join(" → ");
  if (question.type === "multi" && Array.isArray(response)) return response.map((n) => question.choices?.[Number(n)]).join("; ");
  if (question.type === "numeric") return `${response} ${question.unit ?? ""}`.trim();
  if ((question.type === "single" || question.type === "connect") && typeof response !== "object") {
    return question.choices?.[Number(response)] ?? String(response);
  }
  if (question.type === "hotspot") return question.hotspots?.find((spot) => spot.id === response)?.label ?? String(response);
  return String(response);
}

function correctLabel(question: BaseQuestion) {
  if (question.type === "numeric") return `${question.numericAnswer} ${question.unit ?? ""}`.trim();
  if (question.type === "order") return question.steps?.join(" → ") ?? "";
  if (question.type === "multi") return ((question.answer as number[]) ?? []).map((n) => question.choices?.[n]).join("; ");
  if (question.type === "hotspot") return question.hotspots?.find((spot) => spot.id === question.answer)?.label ?? "";
  return question.choices?.[Number(question.answer)] ?? "";
}

function isCorrectOption(question: BaseQuestion, index: number) {
  if (question.type === "multi") return ((question.answer as number[]) ?? []).includes(index);
  if (question.type === "hotspot") return question.hotspots?.[index]?.id === question.answer;
  return Number(question.answer) === index;
}

function plainWords(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** The study note without the explanation it often opens with, or null when nothing is left to add. */
function studyTakeaway(question: BaseQuestion) {
  const note = question.studyNote?.trim();
  if (!note) return null;
  const explanation = question.explanation.trim().replace(/[.;]+$/, "");
  const extra = note.startsWith(explanation) ? note.slice(explanation.length).replace(/^[.;\s]+/, "") : note;
  return extra && plainWords(extra) !== plainWords(explanation) ? extra : null;
}

/** One option's reasoning for the results review, which already shows the best answer and the explanation above it. */
function reviewRationale(question: BaseQuestion, index: number) {
  const rationale = question.rationales?.[index] ?? "";
  if (isCorrectOption(question, index)) {
    const reason = rationale.replace(/^Correct:\s*/i, "");
    return plainWords(reason).startsWith(plainWords(question.explanation)) ? "Best answer, for the reason above." : `Best answer. ${reason}`;
  }
  return rationale.replace(/^Not this one:\s*/i, "").replace(/\s*(?:Decisive rule|Best answer):[\s\S]*$/, "");
}

type Verdict = "correct" | "incorrect" | null;

/** How to mark an option once a study answer is checked: every right option, plus any wrong one that was picked. */
function optionVerdict(question: BaseQuestion, index: number, selected: boolean, checked: boolean): Verdict {
  if (!checked) return null;
  return isCorrectOption(question, index) ? "correct" : selected ? "incorrect" : null;
}

function verdictLabel(verdict: Verdict, selected: boolean) {
  if (!verdict) return "";
  return verdict === "correct" ? (selected ? "Your answer: correct" : "Correct answer") : "Your answer: incorrect";
}

function choiceRationale(question: BaseQuestion, index: number) {
  const correct = isCorrectOption(question, index);
  const auditedRationale = question.rationales?.[index];
  if (auditedRationale) {
    const normalized = auditedRationale.replace(/^(Correct|Incorrect|Not this one)\s*[:—-]\s*/i, "");
    return `${correct ? "Correct" : "Incorrect"}. ${normalized}`;
  }
  if (correct) return `Correct. ${question.explanation}`;
  const label = question.type === "hotspot" ? question.hotspots?.[index]?.label : question.choices?.[index];
  return `Incorrect. “${label ?? "This option"}” does not fit the condition in the prompt; the guide-supported response is “${correctLabel(question)}.”`;
}

/** One line describing a saved session, shared by the resume card and the replace dialog. */
function describeSession(session: SavedSession) {
  const answeredCount = Object.values(session.answers).filter((value) => value !== null && value !== "").length;
  return [
    session.mode === "exam" ? "Timed" : "Study",
    `question ${session.currentIndex + 1} of ${session.questionIds.length}`,
    `${answeredCount} answered`,
    ...(session.mode === "exam" ? [session.timeLeft > 0 ? `${formatTime(session.timeLeft)} left` : "time is up"] : []),
  ].join(", ");
}

/** Moves focus in place: a hash link would add a browser history entry and trip the Back handling. */
function SkipLink({ children }: { children: string }) {
  return <a className="skip-link" href="#main-content" onClick={(event) => {
    event.preventDefault();
    const target = document.getElementById("main-content");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView();
  }}>{children}</a>;
}

type HistoryEntry = { aureum: Screen; examId: ExamId; restorable: boolean };

function readHistoryEntry(): HistoryEntry | null {
  const state = window.history.state as Partial<HistoryEntry> | null;
  if (!state?.aureum || !state.examId || !EXAM_ORDER.includes(state.examId)) return null;
  return state as HistoryEntry;
}

function useModalDialog(onClose: () => void) {
  const panelRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const panel = panelRef.current;
    const getFocusable = () => panel
      ? Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
      : [];

    const initialTarget = getFocusable()[0] ?? panel;
    initialTarget?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const focusable = getFocusable();
      if (!focusable.length) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  const onBackdropMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCloseRef.current();
  }, []);

  return { panelRef, onBackdropMouseDown };
}

const LONG_PRESS_MS = 520;

function useLongPressHint(enabled: boolean, onReveal?: () => void) {
  const [hintActive, setHintActive] = useState(false);
  const [pressing, setPressing] = useState(false);
  const timerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const originRef = useRef({ x: 0, y: 0 });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  useEffect(() => () => clearTimer(), [clearTimer]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const coarsePointer = event.pointerType === "touch" || event.pointerType === "pen" || window.matchMedia("(pointer: coarse)").matches;
    if (!enabled || !coarsePointer) return;

    clearTimer();
    suppressClickRef.current = false;
    originRef.current = { x: event.clientX, y: event.clientY };
    setPressing(true);
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
    timerRef.current = window.setTimeout(() => {
      suppressClickRef.current = true;
      setHintActive(true);
      onReveal?.();
      if ("vibrate" in navigator) navigator.vibrate(12);
    }, LONG_PRESS_MS);
  }, [clearTimer, enabled, onReveal]);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!pressing) return;
    const distance = Math.hypot(event.clientX - originRef.current.x, event.clientY - originRef.current.y);
    if (distance <= 14) return;
    clearTimer();
    setPressing(false);
    setHintActive(false);
  }, [clearTimer, pressing]);

  const finishPress = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    clearTimer();
    setPressing(false);
    setHintActive(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {}
  }, [clearTimer]);

  const onClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>, select: () => void) => {
    if (suppressClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
      suppressClickRef.current = false;
      return;
    }
    select();
  }, []);

  const onContextMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (hintActive || (enabled && window.matchMedia("(pointer: coarse)").matches)) event.preventDefault();
  }, [enabled, hintActive]);

  return { hintActive, pressing, onPointerDown, onPointerMove, finishPress, onClick, onContextMenu };
}

function ChoiceOption({ label, option, hint, selected, verdict, forcedHint = false, onSelect, onHint }: { label: string; option: string; hint: string | null; selected: boolean; verdict: Verdict; forcedHint?: boolean; onSelect: () => void; onHint?: () => void }) {
  const press = useLongPressHint(hint !== null, onHint);
  const hintVisible = hint !== null && (press.hintActive || forcedHint);
  return (
    <button
      className={`${selected ? "selected" : ""} ${verdict ?? ""} ${press.pressing ? "press-arming" : ""} ${hintVisible ? "hint-open" : ""}`}
      aria-pressed={selected}
      aria-expanded={hint === null ? undefined : hintVisible}
      aria-label={`Option ${label}: ${option}${verdict ? `. ${verdictLabel(verdict, selected)}` : ""}${hintVisible ? `. Answer help: ${hint}` : ""}`}
      data-hint-active={hintVisible ? "true" : "false"}
      onPointerDown={press.onPointerDown}
      onPointerMove={press.onPointerMove}
      onPointerUp={press.finishPress}
      onPointerCancel={press.finishPress}
      onLostPointerCapture={press.finishPress}
      onContextMenu={press.onContextMenu}
      onClick={(event) => press.onClick(event, onSelect)}
    >
      <span>{label}</span>{" "}
      <p className="option-copy">{option}</p>
      <i aria-hidden="true" />
      {verdict && <strong className="verdict">{verdictLabel(verdict, selected)}</strong>}
      {hintVisible && <em className="option-hint">{hint}</em>}
      {hint !== null && <em className="hint-bubble">{hint}</em>}
      <small className="hold-meter" aria-hidden="true" />
    </button>
  );
}

function HotspotOption({ label, option, hint, selected, verdict, forcedHint = false, onSelect, onHint }: { label: string; option: string; hint: string | null; selected: boolean; verdict: Verdict; forcedHint?: boolean; onSelect: () => void; onHint?: () => void }) {
  const press = useLongPressHint(hint !== null, onHint);
  const hintVisible = hint !== null && (press.hintActive || forcedHint);
  return (
    <button
      className={`hotspot ${selected ? "selected" : ""} ${verdict ?? ""} ${press.pressing ? "press-arming" : ""} ${hintVisible ? "hint-open" : ""}`}
      aria-pressed={selected}
      aria-expanded={hint === null ? undefined : hintVisible}
      aria-label={`Choice ${label}: ${option}${verdict ? `. ${verdictLabel(verdict, selected)}` : ""}${hintVisible ? `. Answer help: ${hint}` : ""}`}
      data-hint-active={hintVisible ? "true" : "false"}
      onPointerDown={press.onPointerDown}
      onPointerMove={press.onPointerMove}
      onPointerUp={press.finishPress}
      onPointerCancel={press.finishPress}
      onLostPointerCapture={press.finishPress}
      onContextMenu={press.onContextMenu}
      onClick={(event) => press.onClick(event, onSelect)}
    >
      <b>{label}</b>{" "}
      <span className="option-copy">{option}</span>
      {verdict && <strong className="verdict">{verdictLabel(verdict, selected)}</strong>}
      {hintVisible && <em className="option-hint">{hint}</em>}
      {hint !== null && <em className="hint-bubble">{hint}</em>}
      <small className="hold-meter" aria-hidden="true" />
    </button>
  );
}

function ConnectionOption({ label, option, hint, selected, verdict, forcedHint = false, onSelect, onHint }: { label: string; option: string; hint: string | null; selected: boolean; verdict: Verdict; forcedHint?: boolean; onSelect: () => void; onHint?: () => void }) {
  const press = useLongPressHint(hint !== null, onHint);
  const hintVisible = hint !== null && (press.hintActive || forcedHint);
  return (
    <button
      className={`${selected ? "selected" : ""} ${verdict ?? ""} ${press.pressing ? "press-arming" : ""} ${hintVisible ? "hint-open" : ""}`}
      aria-pressed={selected}
      aria-expanded={hint === null ? undefined : hintVisible}
      aria-label={`Destination ${label}: ${option}${verdict ? `. ${verdictLabel(verdict, selected)}` : ""}${hintVisible ? `. Answer help: ${hint}` : ""}`}
      data-hint-active={hintVisible ? "true" : "false"}
      onPointerDown={press.onPointerDown}
      onPointerMove={press.onPointerMove}
      onPointerUp={press.finishPress}
      onPointerCancel={press.finishPress}
      onLostPointerCapture={press.finishPress}
      onContextMenu={press.onContextMenu}
      onClick={(event) => press.onClick(event, onSelect)}
    >
      <i aria-hidden="true" />
      <span>{label}</span>{" "}
      <p className="option-copy">{option}</p>
      {verdict && <strong className="verdict">{verdictLabel(verdict, selected)}</strong>}
      {hintVisible && <em className="option-hint">{hint}</em>}
      {hint !== null && <em className="hint-bubble">{hint}</em>}
      <small className="hold-meter" aria-hidden="true" />
    </button>
  );
}

export default function Home() {
  const [selectedExam, setSelectedExam] = useState<ExamId>("cts");
  const activeExam = examConfigs[selectedExam];
  const activeStorageKey = selectedExam === "cts" ? STORAGE_KEY : activeExam.storageKey;
  const activeHistoryKey = selectedExam === "cts" ? HISTORY_KEY : activeExam.historyKey;
  const activeQuestionById = useMemo(() => new Map(activeExam.allQuestions.map((item) => [item.id, item])), [activeExam]);
  const [screen, setScreen] = useState<Screen>("start");
  const [mode, setMode] = useState<Mode>("exam");
  const [currentIndex, setCurrentIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<number, AnswerValue>>({});
  const [flagged, setFlagged] = useState<number[]>([]);
  const [checked, setChecked] = useState<number[]>([]);
  const [timeLeft, setTimeLeft] = useState(examSeconds(OFFICIAL_EXAM_QUESTIONS));
  const [firstAnswers, setFirstAnswers] = useState<Record<number, AnswerValue>>({});
  const [timeUp, setTimeUp] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [timeNotice, setTimeNotice] = useState("");
  const [savedSession, setSavedSession] = useState<SavedSession | null>(null);
  const [savedReport, setSavedReport] = useState<SavedReport | null>(null);
  const [pendingStart, setPendingStart] = useState<{ mode: Mode; forcedOrder?: number[]; saved: SavedSession } | null>(null);
  const [startNotice, setStartNotice] = useState("");
  const [storageFailed, setStorageFailed] = useState(false);
  const [shortcutsOn, setShortcutsOn] = useState(true);
  const [showNavigator, setShowNavigator] = useState(false);
  const [showSubmit, setShowSubmit] = useState(false);
  const [showSources, setShowSources] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<"all" | "missed" | Domain>("missed");
  const [controlHeld, setControlHeld] = useState(false);
  const [hintLens, setHintLens] = useState(false);
  const [shuffleOn, setShuffleOn] = useState(true);
  const [questionIds, setQuestionIds] = useState<number[]>(standardQuestionIds);
  const [railOpen, setRailOpen] = useState(false);
  const [jumpValue, setJumpValue] = useState("");
  const [sessionSize, setSessionSize] = useState<SessionSize>(115);
  const [sessionDuty, setSessionDuty] = useState<SessionDuty>("all");
  const [sessionSeed, setSessionSeed] = useState("");
  const [attemptStartedAt, setAttemptStartedAt] = useState("");
  const [history, setHistory] = useState<AttemptSummary[]>([]);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [progressNotice, setProgressNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [pendingBackup, setPendingBackup] = useState<{ backup: ProgressBackupV1; conflicts: ExamId[] } | null>(null);
  const [importedCsvSession, setImportedCsvSession] = useState<CsvRestoreResult | null>(null);

  const orderedQuestions = useMemo(() => questionIds.map((id) => activeQuestionById.get(id)).filter((item): item is BaseQuestion => Boolean(item)), [questionIds, activeQuestionById]);
  const question = orderedQuestions[currentIndex] ?? activeExam.questions[0] ?? questions[0];
  const response = answers[question.id] ?? null;

  useEffect(() => {
    document.title = `Aureum Study Hall — ${activeExam.code} Practice`;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", activeExam.themeColorHex);
  }, [activeExam]);

  const syncLocalRecord = useCallback((examId: ExamId = selectedExam) => {
    const config = examConfigs[examId];
    setSavedSession(null);
    setSavedReport(null);
    setHistory(readHistory(config.historyKey));
    try {
      setSavedSession(readSavedSession(localStorage, config));
      setSavedReport(readSavedReport(localStorage, config));
    } catch {}
  }, [selectedExam]);

  useEffect(() => {
    if (screen !== "start") return;
    syncLocalRecord();
  }, [screen, syncLocalRecord]);

  // Starting or navigating while a bank is still loading cancels the switch that asked for it.
  const examRequest = useRef(0);

  async function chooseExam(nextExam: ExamId) {
    const request = ++examRequest.current;
    if (!examLoaded(nextExam)) {
      const { code } = examConfigs[nextExam];
      setStartNotice(`Loading ${code} questions…`);
      try {
        await loadExams(nextExam);
      } catch {
        if (request === examRequest.current) setStartNotice(`The ${code} questions could not be loaded. Check your connection and try again.`);
        return;
      }
      if (request !== examRequest.current) return;
    }
    selectExam(nextExam);
  }

  function selectExam(nextExam: ExamId) {
    setSelectedExam(nextExam);
    const nextConfig = examConfigs[nextExam];
    setQuestionIds(nextConfig.questions.map((item) => item.id));
    if (sessionDuty !== "all" && !nextConfig.domains.includes(sessionDuty)) {
      setSessionDuty("all");
    }
    setReviewFilter("missed");
    setStartNotice("");
  }

  useEffect(() => {
    const down = (event: KeyboardEvent) => { if (event.key === "Control") setControlHeld(true); };
    const up = (event: KeyboardEvent) => { if (event.key === "Control") setControlHeld(false); };
    const clear = () => {
      setControlHeld(false);
      setHintLens(false);
    };
    const clearWhenHidden = () => {
      if (document.hidden) clear();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clearWhenHidden);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clearWhenHidden);
    };
  }, []);

  useEffect(() => {
    if (screen !== "exam") return;
    setStorageFailed(!safeSetStorage(activeStorageKey, JSON.stringify({ examId: selectedExam, mode, currentIndex, answers, firstAnswers, flagged, checked, timeLeft, shuffleOn, questionIds, sessionSize, sessionDuty, sessionSeed, attemptStartedAt })));
  }, [screen, activeStorageKey, selectedExam, mode, currentIndex, answers, firstAnswers, flagged, checked, timeLeft, shuffleOn, questionIds, sessionSize, sessionDuty, sessionSeed, attemptStartedAt]);

  const timeLeftRef = useRef(timeLeft);
  timeLeftRef.current = timeLeft;

  // Count toward a fixed deadline: browsers throttle or suspend intervals in hidden tabs.
  useEffect(() => {
    if (screen !== "exam" || mode !== "exam" || timeUp) return;
    let previous = timeLeftRef.current;
    const deadline = Date.now() + previous * 1000;
    const tick = () => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setTimeLeft(left);
      if (left === 0) {
        closeDialogs();
        setTimeNotice("");
        setTimeUp(true);
      } else if (TIME_WARNINGS.some((mark) => previous > mark && left <= mark)) {
        const minutes = Math.ceil(left / 60);
        setTimeNotice(`${minutes} minute${minutes === 1 ? "" : "s"} left`);
      }
      previous = left;
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [screen, mode, timeUp, attemptStartedAt]);

  useEffect(() => {
    if (!timeNotice) return;
    const timer = window.setTimeout(() => setTimeNotice(""), 10000);
    return () => window.clearTimeout(timer);
  }, [timeNotice]);

  // A new screen or question replaces what was being read, so focus follows it to the heading.
  const viewKey = screen === "exam" ? `exam:${question.id}` : screen;
  const viewKeyRef = useRef(viewKey);
  useEffect(() => {
    if (viewKeyRef.current === viewKey) return;
    viewKeyRef.current = viewKey;
    document.querySelector<HTMLElement>("[data-view-heading]")?.focus({ preventScroll: true });
  }, [viewKey]);

  useEffect(() => {
    try { setShortcutsOn(localStorage.getItem(SHORTCUTS_KEY) !== "off"); } catch {}
  }, []);

  const setResponse = useCallback((value: AnswerValue) => {
    setAnswers((all) => ({ ...all, [question.id]: value }));
    setChecked((all) => all.filter((id) => id !== question.id));
  }, [question.id]);

  const isChecked = checked.includes(question.id);
  const isLastQuestion = currentIndex >= orderedQuestions.length - 1;
  const canCheck = mode === "study" && !isChecked && answered(question, response);
  const nextButtonRef = useRef<HTMLButtonElement | null>(null);
  const feedbackRef = useRef<HTMLDivElement | null>(null);

  function checkAnswer() {
    if (!canCheck) return;
    // The Check button leaves the page once used, so hand keyboard focus to Next.
    if (document.activeElement?.classList.contains("check-btn")) nextButtonRef.current?.focus();
    setFirstAnswers((all) => question.id in all ? all : { ...all, [question.id]: response });
    setChecked((all) => all.includes(question.id) ? all : [...all, question.id]);
  }

  function goNext() {
    if (isLastQuestion) setShowSubmit(true);
    else goToQuestion(currentIndex + 1);
  }

  useEffect(() => {
    if (isChecked) feedbackRef.current?.scrollIntoView({ block: "nearest" });
  }, [isChecked, question.id]);

  useEffect(() => {
    const handleKeyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setShowNavigator(false);
        setShowSubmit(false);
        setShowSources(false);
        setHintLens(false);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (screen !== "exam" || !shortcutsOn || showNavigator || showSubmit || showSources || timeUp) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const inField = Boolean(target?.closest("input, select, textarea"));
      if (event.key === "Enter") {
        if (event.repeat) return;
        if (target?.id.startsWith("numeric-answer-")) checkAnswer();
        else if (!target?.closest("button, a, summary, input, select, textarea")) {
          if (canCheck) checkAnswer();
          else goNext();
        }
        return;
      }
      if (inField) return;
      if (event.key === "ArrowRight" && !isLastQuestion) return goToQuestion(currentIndex + 1);
      if (event.key === "ArrowLeft" && currentIndex > 0) return goToQuestion(currentIndex - 1);
      if (event.key.toLowerCase() === "f" && !event.repeat) return toggleFlag();
      if (!/^[1-5]$/.test(event.key)) return;
      const index = Number(event.key) - 1;
      if (question.type === "single" && question.choices?.[index]) setResponse(index);
      if (question.type === "connect" && question.choices?.[index]) setResponse(String(index));
      if (question.type === "hotspot" && question.hotspots?.[index]) setResponse(question.hotspots[index].id);
      if (question.type === "multi" && question.choices?.[index]) {
        const selected = (response as number[]) ?? [];
        setResponse(selected.includes(index) ? selected.filter((item) => item !== index) : [...selected, index]);
      }
    };
    window.addEventListener("keydown", handleKeyboard);
    return () => window.removeEventListener("keydown", handleKeyboard);
  });

  // Study mode shows the answer after a check, so only the first checked answer is scored.
  const scoredAnswers = useMemo(() => mode === "study" ? { ...answers, ...firstAnswers } : answers, [mode, answers, firstAnswers]);
  const sessionAnsweredCount = useMemo(() => orderedQuestions.filter((q) => answered(q, scoredAnswers[q.id])).length, [orderedQuestions, scoredAnswers]);
  const score = useMemo(() => orderedQuestions.filter((q) => isCorrect(q, scoredAnswers[q.id])).length, [orderedQuestions, scoredAnswers]);

  useEffect(() => {
    if (screen !== "results" || !attemptStartedAt || orderedQuestions.length === 0) return;
    const summary: AttemptSummary = {
      id: attemptStartedAt,
      completedAt: new Date().toISOString(),
      mode,
      questions: orderedQuestions.length,
      answered: sessionAnsweredCount,
      correct: score,
      percent: Math.round((score / orderedQuestions.length) * 100),
      duty: sessionDuty,
      examId: selectedExam,
    };
    // Saved here, not in a state updater, so closing the page right away cannot lose the attempt.
    const saved = readHistory(activeHistoryKey);
    if (!saved.some((attempt) => attempt.id === summary.id)) {
      const next = [summary, ...saved].slice(0, HISTORY_CAP);
      safeSetStorage(activeHistoryKey, JSON.stringify(next));
      setHistory(next);
    }
    const report: SavedReport = {
      examId: selectedExam,
      completedAt: summary.completedAt,
      mode,
      questionIds: orderedQuestions.map((item) => item.id),
      answers: scoredAnswers,
      flagged,
      timedOut,
    };
    const reportSaved = safeSetStorage(reportStorageKey(activeExam), JSON.stringify(report));
    setStorageFailed(!reportSaved);
    // Without a stored report, the session is the only copy of this work.
    if (reportSaved) safeRemoveStorage(activeStorageKey);
  }, [screen, attemptStartedAt, mode, orderedQuestions, sessionAnsweredCount, score, scoredAnswers, flagged, timedOut, sessionDuty, selectedExam, activeExam, activeHistoryKey, activeStorageKey]);

  function closeDialogs() {
    setShowNavigator(false);
    setShowSubmit(false);
    setShowSources(false);
    setPendingStart(null);
  }

  /** The start screen is always the entry beneath a session or report, so Back returns to it. */
  function showScreen(next: "exam" | "results", examId: ExamId, restorable = true) {
    examRequest.current += 1;
    const entry: HistoryEntry = { aureum: next, examId, restorable };
    const current = readHistoryEntry();
    if (current && current.aureum !== "start") window.history.replaceState(entry, "");
    else window.history.pushState(entry, "");
    setScreen(next);
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function goToStart() {
    closeDialogs();
    setScreen("start");
    window.scrollTo({ top: 0, behavior: "auto" });
    const current = readHistoryEntry();
    if (current && current.aureum !== "start") window.history.back();
  }

  function start(selectedMode: Mode, forcedOrder?: number[]) {
    const nextSeed = forcedOrder?.length && sessionSeed ? sessionSeed : newSessionSeed();
    const nextOrder = forcedOrder?.length
      ? [...forcedOrder]
      : buildQuestionOrder(sessionSize, sessionDuty, shuffleOn, selectedMode, nextSeed, activeExam);
    setPendingStart(null);
    setStartNotice("");
    setMode(selectedMode);
    setCurrentIndex(0);
    setQuestionIds(nextOrder);
    setAnswers({});
    setFirstAnswers({});
    setFlagged([]);
    setChecked([]);
    setControlHeld(false);
    setHintLens(false);
    setTimeLeft(examSeconds(nextOrder.length));
    setTimeUp(false);
    setTimedOut(false);
    setTimeNotice("");
    setSessionSeed(nextSeed);
    setAttemptStartedAt(new Date().toISOString());
    showScreen("exam", selectedExam);
  }

  /** Starts right away unless that would erase a saved session with work in it. */
  function requestStart(selectedMode: Mode, forcedOrder?: number[]) {
    examRequest.current += 1;
    setStartNotice("");
    let saved: SavedSession | null = null;
    try { saved = readSavedSession(localStorage, activeExam); } catch {}
    // A finished attempt can still be in storage if its report could not be saved.
    const finished = screen === "results" && saved?.attemptStartedAt === attemptStartedAt;
    if (saved && !finished && (Object.keys(saved.answers).length || saved.flagged.length)) setPendingStart({ mode: selectedMode, forcedOrder, saved });
    else start(selectedMode, forcedOrder);
  }

  function resume(examId: ExamId = selectedExam) {
    let saved: SavedSession | null = null;
    try { saved = readSavedSession(localStorage, examConfigs[examId]); } catch {}
    setPendingStart(null);
    if (!saved) {
      setStartNotice("That saved session could not be opened. Your past attempts are still here.");
      syncLocalRecord(examId);
      return false;
    }
    setStartNotice("");
    setSelectedExam(examId);
    setMode(saved.mode);
    setCurrentIndex(saved.currentIndex);
    setAnswers(saved.answers);
    setFirstAnswers(saved.firstAnswers ?? {});
    setFlagged(saved.flagged);
    setChecked(saved.checked);
    setTimeLeft(saved.timeLeft);
    setTimeUp(false);
    setTimedOut(false);
    setTimeNotice("");
    setQuestionIds(saved.questionIds);
    setShuffleOn(saved.shuffleOn);
    setSessionSize(saved.sessionSize);
    setSessionDuty(saved.sessionDuty);
    setSessionSeed(saved.sessionSeed || newSessionSeed());
    setAttemptStartedAt(saved.attemptStartedAt);
    showScreen("exam", examId);
    return true;
  }

  function openReport(report: { examId: ExamId; mode: Mode; questionIds: number[]; answers: Record<number, AnswerValue>; flagged?: number[]; timedOut?: boolean }, restorable: boolean) {
    setSelectedExam(report.examId);
    setMode(report.mode);
    setQuestionIds(report.questionIds);
    setCurrentIndex(0);
    setAnswers(report.answers);
    setFirstAnswers({});
    setFlagged(report.flagged ?? []);
    setChecked([]);
    setTimeUp(false);
    setTimedOut(Boolean(report.timedOut));
    setAttemptStartedAt("");
    setReviewFilter("missed");
    showScreen("results", report.examId, restorable);
  }

  function openSavedReport(examId: ExamId = selectedExam) {
    let report: SavedReport | null = null;
    try { report = readSavedReport(localStorage, examConfigs[examId]); } catch {}
    if (!report) return false;
    openReport(report, true);
    return true;
  }

  // Browser Back and Forward move between the start screen, the session, and its report.
  const restoreEntryRef = useRef<() => void>(() => {});
  restoreEntryRef.current = () => {
    const entry = readHistoryEntry();
    const request = ++examRequest.current;
    if (entry && !examLoaded(entry.examId)) {
      void loadExams(entry.examId).catch(() => window.history.replaceState(null, "")).then(() => {
        if (request === examRequest.current) restoreEntryRef.current();
      });
      return;
    }
    closeDialogs();
    setTimeUp(false);
    if (entry?.aureum === "exam" && resume(entry.examId)) return;
    if (entry?.aureum === "results" && entry.restorable && openSavedReport(entry.examId)) return;
    window.history.replaceState({ aureum: "start", examId: selectedExam, restorable: true } satisfies HistoryEntry, "");
    setScreen("start");
  };
  useEffect(() => {
    const saved = readHistoryEntry();
    const entry = saved && examLoaded(saved.examId) ? saved : null;
    // After a refresh, reopen a finished report. A session waits on the start screen with its clock paused.
    if (!(entry?.aureum === "results" && entry.restorable && openSavedReport(entry.examId))) {
      if (entry) setSelectedExam(entry.examId);
      window.history.replaceState({ aureum: "start", examId: entry?.examId ?? "cts", restorable: true } satisfies HistoryEntry, "");
    }
    const handlePopState = () => restoreEntryRef.current();
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  function toggleFlag() {
    setFlagged((all) => all.includes(question.id) ? all.filter((id) => id !== question.id) : [...all, question.id]);
  }

  function goToQuestion(index: number) {
    setControlHeld(false);
    setHintLens(false);
    setCurrentIndex(Math.max(0, Math.min(orderedQuestions.length - 1, index)));
    setJumpValue("");
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function submitJump(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const position = Number(jumpValue);
    if (Number.isInteger(position) && position >= 1 && position <= orderedQuestions.length) goToQuestion(position - 1);
  }

  function moveStep(index: number, direction: -1 | 1) {
    const order = [...((response as string[]) ?? shuffledSteps(question))];
    const target = index + direction;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    setResponse(order);
  }

  function submit(ranOutOfTime = false) {
    closeDialogs();
    setTimeUp(false);
    setTimedOut(ranOutOfTime);
    setReviewFilter("missed");
    showScreen("results", selectedExam);
  }

  function practiceMissed() {
    const missedIds = orderedQuestions.filter((item) => !isCorrect(item, scoredAnswers[item.id])).map((item) => item.id);
    if (!missedIds.length) return;
    setSessionDuty("all");
    requestStart("study", missedIds);
  }

  function downloadResults() {
    const escapeCell = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;
    const rows = orderedQuestions.map((item, index) => [
      index + 1,
      item.id,
      item.domain,
      item.task,
      item.topic,
      answered(item, scoredAnswers[item.id]) ? responseLabel(item, scoredAnswers[item.id]) : "Unanswered",
      correctLabel(item),
      isCorrect(item, scoredAnswers[item.id]) ? "Correct" : "Review",
      item.source,
    ].map(escapeCell).join(","));
    const csv = ["Position,Question ID,Exam area,Task,Topic,Your response,Best answer,Result,Source", ...rows].join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `aureum-${selectedExam}-study-report-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function printResults() {
    document.querySelectorAll<HTMLDetailsElement>("details.review-item").forEach((item) => { item.open = true; });
    window.setTimeout(() => window.print(), 50);
  }

  /** Backups cover every exam, and checking one needs that exam's questions. */
  async function loadAllExams() {
    try {
      await loadExams(...EXAM_ORDER);
      return true;
    } catch {
      setProgressNotice({ tone: "error", text: "The question banks could not be loaded. Check your connection and try again." });
      return false;
    }
  }

  async function exportProgress() {
    if (!await loadAllExams()) return;
    try {
      const backup = buildProgressBackup(localStorage);
      const totalAttempts = EXAM_ORDER.reduce((sum, id) => sum + backup.exams[id].history.length, 0);
      const activeCount = EXAM_ORDER.filter((id) => Boolean(backup.exams[id].activeSession)).length;
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(backup, null, 2)}\n`], { type: "application/json;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `aureum-study-hall-progress-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setPendingBackup(null);
      setImportedCsvSession(null);
      setProgressNotice({
        tone: "ok",
        text: `Exported portable backup (${totalAttempts} saved attempt${totalAttempts === 1 ? "" : "s"}, ${activeCount} active session${activeCount === 1 ? "" : "s"}).`,
      });
    } catch {
      setProgressNotice({ tone: "error", text: "Unable to read local browser storage for export." });
    }
  }

  async function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setPendingBackup(null);
    setImportedCsvSession(null);
    if (!await loadAllExams()) return;

    try {
      const text = await file.text();
      const trimmed = text.trim();
      const isCsv = file.name.toLowerCase().endsWith(".csv") || (!trimmed.startsWith("{") && trimmed.toLowerCase().includes("question id"));

      if (isCsv) {
        const parsedCsv = parseSessionCsv(text, file.name);
        if (!parsedCsv.ok) {
          setProgressNotice({ tone: "error", text: parsedCsv.error });
          return;
        }
        const { result } = parsedCsv;
        const targetConfig = examConfigs[result.examId];
        const existingRaw = JSON.parse(localStorage.getItem(targetConfig.historyKey) ?? "[]");
        const existingList: AttemptSummary[] = Array.isArray(existingRaw) ? existingRaw : [];
        const { merged, added } = mergeAttemptHistory(existingList, [result.summary]);
        safeSetStorage(targetConfig.historyKey, JSON.stringify(merged));
        if (result.examId !== selectedExam) selectExam(result.examId);
        syncLocalRecord(result.examId);
        setImportedCsvSession(result);
        setProgressNotice({
          tone: "ok",
          text: `${added ? "Imported" : "Loaded"} ${targetConfig.code} CSV report (${result.summary.correct}/${result.summary.questions}, ${result.summary.percent}%).`,
        });
        return;
      }

      const parsedBackup = parseAndValidateBackup(text);
      if (!parsedBackup.ok) {
        setProgressNotice({ tone: "error", text: parsedBackup.error });
        return;
      }
      const mergeResult = applyProgressBackup(parsedBackup.backup, localStorage, { overwriteActiveSessions: false });
      syncLocalRecord();
      if (mergeResult.narrationUpdated) {
        window.dispatchEvent(new Event(PROGRESS_IMPORTED_EVENT));
      }
      if (mergeResult.conflictingSessions.length > 0) {
        setPendingBackup({ backup: parsedBackup.backup, conflicts: mergeResult.conflictingSessions });
      }
      const parts = [
        `${mergeResult.attemptsAdded} new attempt${mergeResult.attemptsAdded === 1 ? "" : "s"}`,
        `${mergeResult.sessionsRestored} active session${mergeResult.sessionsRestored === 1 ? "" : "s"}`,
      ];
      if (mergeResult.narrationUpdated) parts.push("narration settings");
      const conflictHint = mergeResult.conflictingSessions.length
        ? ` Existing saved session kept for ${mergeResult.conflictingSessions.map((id) => examConfigs[id].code).join(", ")}.`
        : "";
      setProgressNotice({
        tone: "ok",
        text: `Imported ${parts.join(", ")}.${conflictHint}`,
      });
    } catch {
      setProgressNotice({ tone: "error", text: "Could not read the selected file." });
    }
  }

  function overwriteConflictingSessions() {
    if (!pendingBackup) return;
    const mergeResult = applyProgressBackup(pendingBackup.backup, localStorage, { overwriteActiveSessions: true });
    const overwritten = pendingBackup.conflicts.map((id) => examConfigs[id].code).join(", ");
    setPendingBackup(null);
    syncLocalRecord();
    setProgressNotice({
      tone: "ok",
      text: `Restored ${mergeResult.sessionsRestored} active session${mergeResult.sessionsRestored === 1 ? "" : "s"} (replaced saved session for ${overwritten}).`,
    });
  }

  function openImportedCsvReport() {
    if (!importedCsvSession) return;
    openReport({ ...importedCsvSession, mode: "study" }, false);
  }

  const activeTotalQuestions = selectedExam === "cts" ? TOTAL_QUESTIONS : activeExam.questions.length;
  const activeCramCount = selectedExam === "cts" ? finalCramQuestions.length : activeExam.finalCramQuestions.length;
  // Built with the real selection logic, because study mode can draw on more question types than timed mode.
  const [timedCount, studyCount] = useMemo(
    () => (["exam", "study"] as const).map((kind) => buildQuestionOrder(sessionSize, sessionDuty, false, kind, "preview", activeExam).length),
    [sessionSize, sessionDuty, activeExam],
  );
  const latestAttempt = history[0];
  const bestPercent = (kind: Mode) => history.reduce<number | null>((best, attempt) => attempt.mode === kind && attempt.percent > (best ?? -1) ? attempt.percent : best, null);
  const bestTimed = bestPercent("exam");
  const bestStudy = bestPercent("study");
  const sessionTotal = orderedQuestions.length;
  const formatCounts = useMemo(() => {
    const bank = activeExam.questions;
    return {
      single: bank.filter((item) => item.type === "single").length,
      hotspot: bank.filter((item) => item.type === "hotspot").length,
      connect: bank.filter((item) => item.type === "connect").length,
      order: bank.filter((item) => item.type === "order").length,
      numeric: bank.filter((item) => item.type === "numeric").length,
      multi: bank.filter((item) => item.type === "multi").length,
    };
  }, [activeExam]);

  if (screen === "start") {
    return (
      <main className={`landing ${activeExam.themeClass}`}>
        <SkipLink>Skip to session builder</SkipLink>
        <section className="hero-shell">
          <div className="hero-top-bar">
            <div className="hero-kicker"><img className="seal" {...SEAL} alt="" /> Aureum Study Hall</div>
            <div className="exam-switcher" role="group" aria-label="Select certification exam">
              {EXAM_ORDER.map((examId) => {
                const item = examConfigs[examId];
                const isSelected = selectedExam === examId;
                return (
                  <button
                    key={examId}
                    type="button"
                    className={isSelected ? "active" : ""}
                    aria-pressed={isSelected}
                    onClick={() => void chooseExam(examId)}
                  >
                    <b><i className={`swatch-${examId}`} aria-hidden="true" />{item.code}®</b>
                    <small>{item.specialty}</small>
                  </button>
                );
              })}
            </div>
            <NarrationPlayer context="landing" examId={selectedExam} />
          </div>
          <div className="hero-grid" id="main-content" tabIndex={-1}>
            <div>
              <p className="eyebrow">{activeExam.code}® practice • {activeTotalQuestions}-question mastery bank</p>
              <h1 data-view-heading tabIndex={-1}>{activeExam.heroHeadline[0]}<br />{activeExam.heroHeadline[1]}</h1>
              <p className="lede">{activeExam.heroLede}</p>
              {savedSession && (
                <div className="resume-card">
                  <div><b>Paused session</b><span>{describeSession(savedSession)}{savedSession.mode === "exam" && savedSession.timeLeft > 0 ? ". The clock is paused." : ""}</span></div>
                  <button type="button" className="secondary-btn compact" onClick={() => resume()}>Resume saved session</button>
                </div>
              )}
              {startNotice && <p className="start-notice" role="alert">{startNotice}</p>}
              <div className="session-builder" aria-label="Build a practice session">
                <div className="builder-heading"><b>Choose your session</b><small>Start small, use the curated final review, simulate the official pace, or work the complete bank.</small></div>
                <div className="size-options" role="group" aria-label="Session question count">
                  {SESSION_SIZES.map((size) => <button type="button" key={size} className={sessionSize === size ? "active" : ""} aria-pressed={sessionSize === size} onClick={() => setSessionSize(size)}><b>{size}</b><small>{size === 20 ? "Quick drill" : size === 60 ? "Deep practice" : size === 75 ? "Final cram" : size === 115 ? "Exam simulation" : "Full bank study"}</small></button>)}
                </div>
                <label className="duty-select"><span>Coverage</span><select disabled={sessionSize === 75} value={sessionSize === 75 ? "all" : sessionDuty} onChange={(event) => setSessionDuty(event.target.value as SessionDuty)}><option value="all">{sessionSize === 75 ? "Curated high-yield final review" : activeExam.coverageAllLabel}</option>{activeExam.domains.map((domain) => <option value={domain} key={domain}>Exam area {domain} — {activeExam.domainMeta[domain]?.name ?? domainMeta[domain as "A" | "B" | "C" | "D"]?.name}</option>)}</select></label>
                <div className="session-preview" aria-live="polite"><b>{sessionSize === 300 ? studyCount : timedCount} questions</b>{sessionSize !== 300 && studyCount !== timedCount && <span>{studyCount} in study mode</span>}<span>{sessionSize === 300 ? "Untimed study" : `${formatTime(examSeconds(timedCount))} if timed`}</span><span>{sessionSize === 75 ? "Single-best-answer questions" : sessionDuty === "all" ? "Balanced across all exam areas" : `Exam area ${sessionDuty} only`}</span></div>
              </div>
              <div className="hero-actions">
                <button type="button" className="primary-btn" onClick={() => requestStart(sessionSize === 300 ? "study" : "exam")}>{sessionSize === 300 ? "Begin full-bank study" : "Begin timed session"} <Icon name="arrow" /></button>
                <button type="button" className="secondary-btn" onClick={() => requestStart("study")}>Open study mode</button>
              </div>
              <button type="button" className={`shuffle-toggle ${shuffleOn ? "active" : ""}`} role="switch" aria-checked={shuffleOn} onClick={() => setShuffleOn((value) => !value)}>
                <span><Icon name="shuffle" /></span>
                <span><b>Shuffle this session</b><small>{shuffleOn ? "On: questions come in a random order." : "Off: questions follow the standard order."}</small></span>
                <i aria-hidden="true"><em /></i>
              </button>
            </div>
            <aside className="exam-card" aria-label={`${activeExam.code} question bank summary`}>
              <div className="card-flourish" aria-hidden="true">{activeExam.cardFlourish}</div>
              <p className="eyebrow">{activeExam.cardEyebrow}</p>
              <div className="big-stat">{activeTotalQuestions}</div>
              <p className="stat-label">source-grounded mastery questions</p>
              <p className="cram-stat"><b>+{activeCramCount}</b> newly edited Final Cram questions</p>
              <div className="format-grid">
                <span><b>{formatCounts.single}</b> best answer</span><span><b>{formatCounts.hotspot}</b> labeled choice</span><span><b>{formatCounts.connect}</b> matching</span><span><b>{formatCounts.order}</b> sequences</span><span><b>{formatCounts.numeric}</b> numeric</span><span><b>{formatCounts.multi}</b> multi-select</span>
              </div>
              <div className="rule" />
              <p className="fine-print">{activeExam.cardFinePrint}</p>
            </aside>
          </div>
          <div className={`duty-strip ${activeExam.domains.length > 4 ? "six-cols" : ""}`}>
            {activeExam.domains.map((domain) => <div key={domain}><span>{domain}</span><b>{activeExam.domainMeta[domain]?.weight}</b><small>{activeExam.domainMeta[domain]?.name}</small></div>)}
          </div>
        </section>
        <section className="local-progress" aria-label="Local study progress">
          <div>
            <p className="eyebrow">Private by design</p>
            <h2>Your local {activeExam.code} study record</h2>
            <p>No account, analytics, or cloud sync. Attempt history and resume data stay in this browser—export a portable backup to move progress to another device.</p>
            <div className="progress-actions">
              {savedReport && <button type="button" className="secondary-btn compact" onClick={() => openSavedReport()}>View last report</button>}
              <button type="button" className="secondary-btn compact" onClick={() => void exportProgress()}>Export progress (.json)</button>
              <button type="button" className="secondary-btn compact" onClick={() => importInputRef.current?.click()}>Import progress (.json / .csv)</button>
              <input
                ref={importInputRef}
                className="sr-only"
                type="file"
                accept=".json,.csv,application/json,text/csv"
                aria-label="Import progress backup JSON or session CSV file"
                onChange={handleImportFile}
              />
            </div>
            {progressNotice && (
              <div className={`progress-feedback ${progressNotice.tone}`} role="status" aria-live="polite">
                <span>{progressNotice.text}</span>
                {pendingBackup && (
                  <div className="progress-feedback-actions">
                    <button type="button" className="secondary-btn compact" onClick={overwriteConflictingSessions}>Overwrite saved session</button>
                    <button type="button" className="text-btn" onClick={() => setPendingBackup(null)}>Keep existing</button>
                  </div>
                )}
                {importedCsvSession && (
                  <div className="progress-feedback-actions">
                    <button type="button" className="secondary-btn compact" onClick={openImportedCsvReport}>Open report &amp; practice missed</button>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="progress-stats">
            <span><small>Completed</small><strong>{history.length}</strong><em>saved attempts</em></span>
            <span><small>Best timed score</small><strong>{bestTimed === null ? "—" : `${bestTimed}%`}</strong><em>{bestStudy !== null ? `Best in study mode: ${bestStudy}%` : bestTimed === null ? "Complete a timed session" : "on this device"}</em></span>
            <span><small>Latest</small><strong>{latestAttempt ? `${latestAttempt.percent}%` : "—"}</strong><em>{latestAttempt ? `${latestAttempt.correct}/${latestAttempt.questions} correct` : "No result yet"}</em></span>
          </div>
        </section>
        <section className="integrity-note">
          <div>
            <p className="eyebrow">Built for honest preparation</p>
            <h2>Official concepts. Original practice.</h2>
          </div>
          <p>{activeExam.integrityNote || "AVIXA states that the live CTS exam uses four response alternatives and one best answer. Timed practice now follows that response format."}</p>
          <button type="button" className="source-link" onClick={() => setShowSources(true)}>Review research sources <Icon name="external" /></button>
        </section>
        {pendingStart && <ReplaceSessionModal saved={pendingStart.saved} onCancel={() => setPendingStart(null)} onResume={() => resume()} onReplace={() => start(pendingStart.mode, pendingStart.forcedOrder)} />}
        {showSources && <SourcesModal exam={activeExam} onClose={() => setShowSources(false)} />}
      </main>
    );
  }

  if (screen === "results") {
    const percent = Math.round((score / sessionTotal) * 100);
    const attemptedAccuracy = sessionAnsweredCount ? Math.round((score / sessionAnsweredCount) * 100) : 0;
    // An overall score says little when most questions are still open, so lead with accuracy instead.
    const partial = sessionAnsweredCount < sessionTotal / 2;
    const headline = partial ? attemptedAccuracy : percent;
    const incorrectAnswered = Math.max(0, sessionAnsweredCount - score);
    const rating = partial ? "Partial session" : percent >= 90 ? "Excellent" : percent >= 80 ? "Strong" : percent >= 70 ? "Developing" : percent >= 60 ? "Foundational" : "Needs focused review";
    const taskResults = Array.from(new Set(orderedQuestions.map((q) => q.task))).map((task) => {
      const set = orderedQuestions.filter((q) => q.task === task);
      const correct = set.filter((q) => isCorrect(q, scoredAnswers[q.id])).length;
      const attempted = set.filter((q) => answered(q, scoredAnswers[q.id])).length;
      return { task, correct, attempted, total: set.length, percent: Math.round((correct / set.length) * 100) };
    });
    const weakest = activeExam.domains.map((domain) => {
      const attempted = orderedQuestions.filter((q) => q.domain === domain && answered(q, scoredAnswers[q.id]));
      return { domain, attempted: attempted.length, correct: attempted.filter((q) => isCorrect(q, scoredAnswers[q.id])).length };
    }).filter((area) => area.correct < area.attempted)
      .sort((a, b) => a.correct / a.attempted - b.correct / b.attempted || b.attempted - a.attempted)[0];
    const openCount = sessionTotal - sessionAnsweredCount;
    const filtered = orderedQuestions.filter((q) => reviewFilter === "all" ? true : reviewFilter === "missed" ? !isCorrect(q, scoredAnswers[q.id]) : q.domain === reviewFilter);
    return (
      <main className={`results-page ${activeExam.themeClass}`}>
        <SkipLink>Skip to results summary</SkipLink>
        <header className="results-hero">
          <div className="results-bar">
            <button type="button" className="brand-button" onClick={goToStart}><img className="seal small" {...SEAL} alt="" /> <span>Aureum Study Hall</span> <em className="header-exam-badge">{activeExam.code}</em></button>
            <button type="button" className="secondary-btn compact" onClick={() => setShowSources(true)}>Sources</button>
            <NarrationPlayer context="results" examId={selectedExam} />
          </div>
          <p className="eyebrow">{activeExam.code} session results</p>
          <h1 data-view-heading tabIndex={-1}>{partial ? (sessionAnsweredCount === 0 ? "No questions answered yet." : `You answered ${sessionAnsweredCount} of ${sessionTotal}.`) : percent >= 80 ? "Strong command." : percent >= 70 ? "Building consistency." : "Your next study map is ready."}</h1>
          <p className="lede">Review the evidence behind every response, then retake with a clean slate when you are ready.</p>
          <div className="score-ring" role="img" style={{ "--score": `${headline * 3.6}deg` } as React.CSSProperties} aria-label={partial ? `Answered accuracy ${attemptedAccuracy} percent, ${score} of ${sessionAnsweredCount} answered correctly` : `Overall score ${percent} percent, ${score} of ${sessionTotal} correct`}><div><strong>{headline}%</strong><span>{partial ? `${score} of ${sessionAnsweredCount} answered` : `${score} / ${sessionTotal}`}</span></div></div>
        </header>
        <section className="results-body" id="main-content" tabIndex={-1}>
          {storageFailed && <p className="storage-warning" role="alert">This browser is not saving data, so this report will be lost when you leave. Download the CSV report to keep it.</p>}
          <section className="next-step" aria-labelledby="next-step-title">
            <div>
              <h2 id="next-step-title">{score === sessionTotal ? "Nothing left to review" : "What to do next"}</h2>
              {timedOut && <p>Time ran out. {openCount === 0 ? "Every question had an answer." : `${openCount} open question${openCount === 1 ? "" : "s"} counted as incorrect.`}</p>}
              {weakest ? <p>Weakest area: <b>{activeExam.domainMeta[weakest.domain]?.name}</b>, {weakest.correct} of {weakest.attempted} answered correctly.</p>
                : sessionAnsweredCount === 0 ? <p>No questions were answered, so there is no weakest area yet.</p>
                : <p>Every question you answered was correct.</p>}
            </div>
            <div className="next-step-actions">
              {score < sessionTotal && <button type="button" className="primary-btn" onClick={practiceMissed}>Practice {sessionTotal - score} review items</button>}
              <button type="button" className="secondary-btn" onClick={() => requestStart(mode, questionIds)}>Retake this session</button>
            </div>
          </section>
          <div className="report-overview" aria-label="Attempt report summary">
            <div><small>Session rating</small><strong>{rating}</strong><span>{percent}% across this {sessionTotal}-question session</span></div>
            <div><small>Answered accuracy</small><strong>{attemptedAccuracy}%</strong><span>{score} correct from {sessionAnsweredCount} answered</span></div>
            <div><small>Answer status</small><strong>{sessionAnsweredCount}/{sessionTotal}</strong><span>{incorrectAnswered} incorrect · {sessionTotal - sessionAnsweredCount} unanswered · {flagged.length} flagged</span></div>
            <div><small>Attempt mode</small><strong>{mode === "exam" ? "Timed" : "Study"}</strong><span>The same complete review is provided in either mode</span></div>
          </div>
          <div className="report-section-title"><p className="eyebrow">Performance report</p><h2>Results by exam area</h2><p>Overall scoring treats unanswered questions as incorrect. Answered accuracy isolates the questions you attempted.</p></div>
          <div className="domain-results">
            {activeExam.domains.map((domain) => {
              const set = orderedQuestions.filter((q) => q.domain === domain);
              if (!set.length) return null;
              const correct = set.filter((q) => isCorrect(q, scoredAnswers[q.id])).length;
              const pct = Math.round(correct / set.length * 100);
              return <div className="domain-row" key={domain}><span className="domain-badge">{domain}</span><div><b>{activeExam.domainMeta[domain]?.name}</b><small>{correct} of {set.length} correct</small></div><div className="bar" aria-hidden="true"><i style={{ width: `${pct}%` }} /></div><strong>{pct}%</strong></div>;
            })}
          </div>
          <div className="report-section-title"><p className="eyebrow">Diagnostic detail</p><h2>Results by task</h2><p>Use this view to find the exact workflow areas that deserve another pass.</p></div>
          <div className="task-results">
            {taskResults.map((item) => <div className="task-row" key={item.task}><div><b>{item.task}</b><small>{item.correct} correct · {item.attempted} answered · {item.total} total</small></div><div className="bar" aria-hidden="true"><i style={{ width: `${item.percent}%` }} /></div><strong>{item.percent}%</strong></div>)}
          </div>
          <div className="review-head">
            <div><p className="eyebrow">Detailed evidence review</p><h2>Question-by-question</h2><p>Open any row for your response, the best answer, teaching explanation, study takeaway, and choice-by-choice reasoning.</p></div>
            <div className="filter-chips" role="group" aria-label="Filter question review">
              {(["missed", "all", ...activeExam.domains] as const).map((filter) => <button type="button" key={filter} className={reviewFilter === filter ? "active" : ""} aria-pressed={reviewFilter === filter} onClick={() => setReviewFilter(filter)}>{filter === "missed" ? "Missed" : filter === "all" ? "All" : `Area ${filter}`}</button>)}
            </div>
          </div>
          <div className="review-list">
            {filtered.length === 0 ? (
              <div className="review-empty" role="status">
                <p>{reviewFilter === "missed" ? "Every question in this session was answered accurately — no missed items to review." : "No questions in this session match the selected filter."}</p>
                {reviewFilter !== "all" && <button type="button" className="secondary-btn compact" onClick={() => setReviewFilter("all")}>Show all {sessionTotal} questions</button>}
              </div>
            ) : filtered.map((q) => {
              const correct = isCorrect(q, scoredAnswers[q.id]);
              return <details className={`review-item ${correct ? "right" : "wrong"}`} key={q.id}><summary><span role="img" aria-label={correct ? "Correct" : "Needs review"}><Icon name={correct ? "check" : "close"} /></span><b>{q.collection === "final-cram" ? `FC${q.legacyId}` : String(q.id).padStart(3, "0")}</b><p>{visiblePrompt(q)}</p><small>{q.topic}</small></summary><div className="review-content">{q.figure && <img className="question-figure" src={q.figure.src} alt={q.figure.alt} width={640} height={260} loading="lazy" />}<div><small>Your response</small><p>{responseLabel(q, scoredAnswers[q.id])}</p></div><div><small>Best answer</small><p>{correctLabel(q)}</p></div><div className="explanation"><small>Why</small><p>{q.explanation}</p><cite>{q.source}</cite></div>{studyTakeaway(q) && <div className="study-takeaway"><small>Study takeaway</small><p>{studyTakeaway(q)}</p></div>}{q.rationales?.length ? <div className="choice-review"><small>Choice-by-choice reasoning</small><ol>{q.rationales.map((_, index) => <li key={index}><b>{letters[index]}. {q.choices?.[index]}</b><p>{reviewRationale(q, index)}</p></li>)}</ol></div> : q.interactionRationale && q.interactionRationale !== q.explanation ? <div className="choice-review"><small>Interaction reasoning</small><p>{q.interactionRationale}</p></div> : null}</div></details>;
            })}
          </div>
          <div className="results-actions">
            <button type="button" className="secondary-btn" onClick={downloadResults}>Download CSV report</button>
            <button type="button" className="secondary-btn" onClick={printResults}>Print / save PDF</button>
            <button type="button" className="text-btn results-home" onClick={goToStart}>Build another session</button>
          </div>
        </section>
        {pendingStart && <ReplaceSessionModal saved={pendingStart.saved} onCancel={() => setPendingStart(null)} onResume={() => resume()} onReplace={() => start(pendingStart.mode, pendingStart.forcedOrder)} />}
        {showSources && <SourcesModal exam={activeExam} onClose={() => setShowSources(false)} />}
      </main>
    );
  }

  const correctNow = isCorrect(question, response);
  const hasOptions = question.type !== "numeric" && question.type !== "order";
  const progress = ((currentIndex + 1) / orderedQuestions.length) * 100;

  return (
    <main className={`exam-page ${activeExam.themeClass}`}>
      <SkipLink>Skip to current question</SkipLink>
      <header className="exam-header">
        <button type="button" className="brand-button" aria-label={`Aureum Study Hall ${activeExam.code}, return to the start screen. Progress is saved.`} onClick={goToStart}><img className="seal small" {...SEAL} alt="" /><span>Aureum Study Hall</span>{" "}<em className="header-exam-badge">{activeExam.code}</em></button>
        <div className="header-progress" role="img" aria-label={`Question ${currentIndex + 1} of ${sessionTotal}`}><span aria-hidden="true" style={{ width: `${progress}%` }} /><b>{currentIndex + 1}</b><small>of {sessionTotal}</small></div>
        <div className="header-tools">
          {mode === "exam" && <div className={`timer ${timeLeft < 900 ? "urgent" : ""}`} role="timer" aria-label={`Time remaining ${formatTime(timeLeft)}`}><span>Time</span><b>{formatTime(timeLeft)}</b></div>}
          <button type="button" className="sources-btn" onClick={() => setShowSources(true)}>Sources</button>
          <button type="button" className="navigator-btn" aria-label={`Navigator, ${sessionAnsweredCount}/${sessionTotal} answered`} onClick={() => setShowNavigator(true)}><span>Navigator</span> <b>{sessionAnsweredCount}/{sessionTotal}</b></button>
          <NarrationPlayer context="exam" question={question} reviewAvailable={mode === "study" && isChecked} answerHelp={mode === "study"} examId={selectedExam} />
        </div>
      </header>

      <p className={`time-notice ${timeNotice ? "visible" : ""}`} role="status">{timeNotice}</p>

      <div className={`exam-layout ${railOpen ? "" : "rail-closed"}`}>
        <aside className="question-meta" aria-label="Question rail">
          <div className="rail-head"><b>Question rail</b><button type="button" onClick={() => setRailOpen(false)} aria-label="Close question rail"><Icon name="close" /></button></div>
          {mode === "study" && <div className="rail-blueprint">
          <span className="domain-badge large" aria-hidden="true">{question.domain}</span>
          <p className="eyebrow">Exam area {question.domain}</p>
          <h2>{activeExam.domainMeta[question.domain]?.name}</h2>
          <div className="meta-rule" />
          <small>Blueprint task</small><p>{question.task}</p>
          <small>Topic</small><p>{question.topic}</p>
          <small>Question style</small><p>{questionStyle(question)}</p>
          </div>}
          <div className="rail-navigator">
            <small>Jump to position</small>
            <form onSubmit={submitJump}><input aria-label="Question position" type="number" min="1" max={sessionTotal} value={jumpValue} onChange={(event) => setJumpValue(event.target.value)} placeholder={`1–${sessionTotal}`} /><button type="submit">Go</button></form>
            <div className="rail-list-head"><b>Current order</b><span>{shuffleOn ? "Shuffled" : "Standard"}</span></div>
            <p className="rail-click-hint">Click any question to move around</p>
            <div className="rail-question-list" aria-label="Current question order">
              {orderedQuestions.map((item, index) => <button type="button" key={item.id} aria-current={currentIndex === index ? "step" : undefined} className={`${currentIndex === index ? "current" : ""} ${answered(item, answers[item.id]) ? "done" : ""} ${flagged.includes(item.id) ? "flag" : ""}`} onClick={() => goToQuestion(index)}><b>{index + 1}</b><span>{flagged.includes(item.id) ? "Flagged" : answered(item, answers[item.id]) ? "Answered" : "Open"}</span></button>)}
            </div>
            <button type="button" className="rail-end" onClick={() => setShowSubmit(true)}><small>Finished for now?</small><b>End session &amp; see full report</b></button>
          </div>
        </aside>

        <section className="question-stage" id="main-content" tabIndex={-1}>
          {!railOpen && <button type="button" className="rail-reopen" onClick={() => setRailOpen(true)}>Open question rail</button>}
          <div className="question-number">
            <span>{String(currentIndex + 1).padStart(3, "0")}</span>
            {mode === "exam" && <b className={`mobile-timer ${timeLeft < 900 ? "urgent" : ""}`} role="timer" aria-label={`Time remaining ${formatTime(timeLeft)}`}>{formatTime(timeLeft)}</b>}
            <button type="button" className={flagged.includes(question.id) ? "flagged" : ""} aria-pressed={flagged.includes(question.id)} onClick={toggleFlag}><Icon name="flag" filled={flagged.includes(question.id)} />{flagged.includes(question.id) ? "Flagged" : "Flag for review"}</button>
          </div>
          {storageFailed && <p className="storage-warning" role="alert">This browser is not saving your progress. Keep this tab open until you finish.</p>}
          <h1 data-view-heading tabIndex={-1}><span className="sr-only">Question {currentIndex + 1} of {sessionTotal}. </span>{visiblePrompt(question)}</h1>
          {question.figure && <img className="question-figure" src={question.figure.src} alt={question.figure.alt} width={640} height={260} />}
          {mode === "study" && <div className={`hint-key ${controlHeld || hintLens ? "active" : ""}`}>
            <div className="hint-instruction">
              <kbd>Ctrl</kbd>
              <span className="desktop-hint-copy">{hasOptions ? (hintLens ? "Answer help is on. Choose an option to see why." : controlHeld ? "Point at an option to see why" : "Hold Control and point at an option to see why") : (hintLens || controlHeld ? "The reasoning is shown below the activity" : "Hold Control to see the reasoning")}</span>
              <span className="touch-hint-copy">{hasOptions ? (hintLens ? "Answer help is on. Tap an option to see why without answering." : <><b>Press and hold</b> any option to see why</>) : (hintLens ? "The reasoning is shown below the activity" : "Use Answer help to see the reasoning")}</span>
            </div>
            <button type="button" className={`hint-lens-btn ${hintLens ? "active" : ""}`} aria-pressed={hintLens} onClick={() => setHintLens((value) => !value)}><span aria-hidden="true">{hintLens ? <Icon name="close" /> : "?"}</span>{hintLens ? "Close answer help" : "Answer help"}</button>
          </div>}
          {question.type !== "single" && <div className="practice-format-note"><b>Study activity</b><span>This interaction teaches the concept in a hands-on format. The {activeExam.code} exam itself uses four choices and one best answer.</span></div>}
          <QuestionInput question={question} response={response} checked={mode === "study" && isChecked} setResponse={setResponse} moveStep={moveStep} answerHelp={mode === "study"} controlHeld={mode === "study" && controlHeld} hintLens={mode === "study" && hintLens} examId={selectedExam} />
          {mode === "study" && isChecked && (
            <div ref={feedbackRef} className={`feedback ${correctNow ? "correct" : "incorrect"}`} role="status" aria-live="polite">
              <b>{correctNow ? "Correct." : "Not quite."}</b>
              {!correctNow && <p><strong>Best answer:</strong> {correctLabel(question)}</p>}
              <p>{question.studyNote ?? question.explanation}</p><cite>{question.source}</cite>
              {question.id in firstAnswers && correctNow !== isCorrect(question, firstAnswers[question.id]) && <p>Your first checked answer is the one that counts toward your score.</p>}
            </div>
          )}
          <details className="shortcut-help">
            <summary>Keyboard shortcuts</summary>
            <dl>
              <div><dt><kbd>1</kbd> to <kbd>5</kbd></dt><dd>Choose an option</dd></div>
              <div><dt><kbd>Enter</kbd></dt><dd>{mode === "study" ? "Check, then go to the next question" : "Next question"}</dd></div>
              <div><dt><kbd>←</kbd> <kbd>→</kbd></dt><dd>Previous or next question</dd></div>
              <div><dt><kbd>F</kbd></dt><dd>Flag for review</dd></div>
            </dl>
            <label><input type="checkbox" checked={shortcutsOn} onChange={(event) => { setShortcutsOn(event.target.checked); safeSetStorage(SHORTCUTS_KEY, event.target.checked ? "on" : "off"); }} /> Use these shortcuts</label>
          </details>
          <footer className="action-bar">
            <button type="button" className="secondary-btn compact" disabled={currentIndex === 0} onClick={() => goToQuestion(currentIndex - 1)}>Previous</button>
            {mode === "study" && !isChecked && <button type="button" className={`${canCheck ? "primary-btn" : "secondary-btn"} compact check-btn`} disabled={!canCheck} onClick={checkAnswer}>Check answer</button>}
            <button type="button" ref={nextButtonRef} className={`${canCheck ? "secondary-btn" : "primary-btn"} compact next-btn`} onClick={goNext}>{isLastQuestion ? "Finish" : "Next question"}</button>
          </footer>
        </section>
      </div>

      {showNavigator && <Navigator orderedQuestions={orderedQuestions} current={currentIndex} answers={answers} flagged={flagged} onChoose={(index) => { goToQuestion(index); setShowNavigator(false); }} onClose={() => setShowNavigator(false)} onSubmit={() => { setShowNavigator(false); setShowSubmit(true); }} />}
      {showSubmit && <SubmitModal total={sessionTotal} answeredCount={sessionAnsweredCount} flagged={flagged.length} onCancel={() => setShowSubmit(false)} onSubmit={() => submit()} />}
      {timeUp && <TimeUpModal total={sessionTotal} answeredCount={sessionAnsweredCount} onResults={() => submit(true)} />}
      {showSources && <SourcesModal exam={activeExam} onClose={() => setShowSources(false)} />}
    </main>
  );
}

/** Joins the two dots wherever they sit, since options grow with their text, verdict or reason. */
function ConnectionLine({ target }: { target: number }) {
  const ref = useRef<SVGSVGElement | null>(null);
  const [line, setLine] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  useLayoutEffect(() => {
    const board = ref.current!.parentElement!;
    const list = board.querySelector(".target-list")!;
    const measure = () => {
      const origin = ref.current!.getBoundingClientRect();
      const from = board.querySelector(".source-node i")!.getBoundingClientRect();
      const to = list.children[target].querySelector("i")!.getBoundingClientRect();
      setLine({ x1: from.x + from.width / 2 - origin.x, y1: from.y + from.height / 2 - origin.y, x2: to.x + to.width / 2 - origin.x, y2: to.y + to.height / 2 - origin.y });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(board);
    observer.observe(list);
    return () => observer.disconnect();
  }, [target]);
  return <svg ref={ref} aria-hidden="true">{line && <line {...line} />}</svg>;
}

function QuestionInput({ question, response, checked, setResponse, moveStep, answerHelp, controlHeld, hintLens, examId = "cts" }: { question: BaseQuestion; response: AnswerValue; checked: boolean; setResponse: (value: AnswerValue) => void; moveStep: (index: number, direction: -1 | 1) => void; answerHelp: boolean; controlHeld: boolean; hintLens: boolean; examId?: ExamId }) {
  const [pinnedHint, setPinnedHint] = useState<number | null>(null);
  const spokenRationales = useMemo(() => rationaleNarrationClips(question, examId), [question, examId]);

  useEffect(() => setPinnedHint(null), [question.id, hintLens]);

  const chooseOrHint = (index: number, select: () => void) => {
    if (!hintLens) {
      select();
      return;
    }
    setPinnedHint((current) => current === index ? null : index);
    if (spokenRationales[index]) requestNarrationClip(spokenRationales[index]);
  };

  const narrateHint = (index: number) => {
    if (spokenRationales[index]) requestNarrationClip(spokenRationales[index]);
  };

  if (question.type === "single") return (
    <div className={`choice-list ${controlHeld ? "hints-on" : ""}`} role="group" aria-label="Answer choices">
      {question.choices?.map((choice, index) => (
        <ChoiceOption key={index} label={letters[index]} option={choice} hint={answerHelp ? choiceRationale(question, index) : null} selected={response === index} verdict={optionVerdict(question, index, response === index, checked)} forcedHint={hintLens && pinnedHint === index} onHint={() => narrateHint(index)} onSelect={() => chooseOrHint(index, () => setResponse(index))} />
      ))}
    </div>
  );
  if (question.type === "multi") {
    const selected = (response as number[]) ?? [];
    return (
      <div className={`choice-list multi-list ${controlHeld ? "hints-on" : ""}`} role="group" aria-label="Multiple-answer choices">
        {question.choices?.map((choice, index) => (
          <ChoiceOption key={index} label={letters[index]} option={choice} hint={answerHelp ? choiceRationale(question, index) : null} selected={selected.includes(index)} verdict={optionVerdict(question, index, selected.includes(index), checked)} forcedHint={hintLens && pinnedHint === index} onHint={() => narrateHint(index)} onSelect={() => chooseOrHint(index, () => setResponse(selected.includes(index) ? selected.filter((n) => n !== index) : [...selected, index]))} />
        ))}
      </div>
    );
  }
  if (question.type === "numeric") {
    const inputId = `numeric-answer-${question.id}`;
    const unitId = `numeric-unit-${question.id}`;
    const noteId = `numeric-note-${question.id}`;
    return <div className={`numeric-entry ${controlHeld || hintLens ? "hints-on" : ""}`}><label htmlFor={inputId}>Enter your answer{question.unit ? ` (${question.unit})` : ""}</label><div><input id={inputId} aria-describedby={`${unitId} ${noteId}`} inputMode="decimal" type="number" step="any" value={typeof response === "string" ? response : ""} onChange={(event) => setResponse(event.target.value)} /><span id={unitId}>{question.unit}</span></div><small id={noteId}>Use numbers only. A reasonable rounding tolerance is accepted where appropriate.</small>{answerHelp && <em className="interaction-rationale">{question.interactionRationale}</em>}</div>;
  }
  if (question.type === "order") {
    const order = (response as string[]) ?? shuffledSteps(question);
    return <div className={`order-task ${controlHeld || hintLens ? "hints-on" : ""}`} role="group" aria-label="Arrange steps in sequence"><p className="interaction-hint">Use the arrow controls to arrange the steps from first to last.</p>{!Array.isArray(response) && <button type="button" className="secondary-btn compact keep-order" onClick={() => setResponse(order)}>Use this order</button>}{order.map((step, index) => <div className="order-row" key={step}><span>{index + 1}</span><p>{step}</p><div><button type="button" aria-label={`Move step ${index + 1} up: ${step}`} disabled={index === 0} onClick={() => moveStep(index, -1)}><Icon name="up" /></button><button type="button" aria-label={`Move step ${index + 1} down: ${step}`} disabled={index === order.length - 1} onClick={() => moveStep(index, 1)}><Icon name="down" /></button></div></div>)}{answerHelp && <em className="interaction-rationale">{question.interactionRationale}</em>}</div>;
  }
  if (question.type === "hotspot") return (
    <div className={`hotspot-wrap ${controlHeld ? "hints-on" : ""}`}>
      <p className="interaction-hint">Choose one clearly labeled answer area. A check mark and “Selected” label will confirm your choice.</p>
      <div className="labeled-choice-board" role="group" aria-label="Labeled answer choices">
        {question.hotspots?.map((spot, index) => (
          <HotspotOption key={spot.id} label={letters[index]} option={spot.label} hint={answerHelp ? choiceRationale(question, index) : null} selected={response === spot.id} verdict={optionVerdict(question, index, response === spot.id, checked)} forcedHint={hintLens && pinnedHint === index} onHint={() => narrateHint(index)} onSelect={() => chooseOrHint(index, () => setResponse(spot.id))} />
        ))}
      </div>
    </div>
  );
  if (question.type === "connect") {
    const selected = typeof response === "string" ? Number(response) : -1;
    return (
      <div className={`connect-task ${controlHeld ? "hints-on" : ""}`}>
        <p className="interaction-hint">Choose the destination that best matches the prompt. The line is only a study aid.</p>
        <div className="connection-board" role="group" aria-label="Matching destinations">
          {selected >= 0 && <ConnectionLine key={selected} target={selected} />}
          <div className="source-node" aria-hidden="true"><small>Prompt</small><b>Best match</b><i /></div>
          <div className="target-list">
            {question.choices?.map((choice, index) => (
              <ConnectionOption key={index} label={letters[index]} option={choice} hint={answerHelp ? choiceRationale(question, index) : null} selected={selected === index} verdict={optionVerdict(question, index, selected === index, checked)} forcedHint={hintLens && pinnedHint === index} onHint={() => narrateHint(index)} onSelect={() => chooseOrHint(index, () => setResponse(String(index)))} />
            ))}
          </div>
        </div>
      </div>
    );
  }
  return null;
}

function Navigator({ orderedQuestions, current, answers, flagged, onChoose, onClose, onSubmit }: { orderedQuestions: BaseQuestion[]; current: number; answers: Record<number, AnswerValue>; flagged: number[]; onChoose: (index: number) => void; onClose: () => void; onSubmit: () => void }) {
  const { panelRef, onBackdropMouseDown } = useModalDialog(onClose);
  return <div className="modal-backdrop" onMouseDown={onBackdropMouseDown}><section ref={panelRef} tabIndex={-1} className="navigator-panel" role="dialog" aria-modal="true" aria-labelledby="navigator-modal-title"><div className="modal-head"><div><p className="eyebrow">Session navigator</p><h2 id="navigator-modal-title">{orderedQuestions.length} questions</h2></div><button type="button" onClick={onClose} aria-label="Close navigator"><Icon name="close" /></button></div><div className="legend"><span><i className="done" aria-hidden="true" />Answered</span><span><i className="flag" aria-hidden="true" />Flagged</span><span><i aria-hidden="true" />Open</span><span><i className="current" aria-hidden="true" />Current</span></div><div className="question-grid">{orderedQuestions.map((q, index) => <button type="button" key={q.id} aria-current={current === index ? "step" : undefined} className={`${answered(q, answers[q.id]) ? "done" : ""} ${flagged.includes(q.id) ? "flag" : ""} ${current === index ? "current" : ""}`} onClick={() => onChoose(index)} aria-label={`Question ${index + 1}${answered(q, answers[q.id]) ? ", answered" : ", open"}${flagged.includes(q.id) ? ", flagged" : ""}`}>{index + 1}</button>)}</div><div className="navigator-footer"><button type="button" className="secondary-btn compact" onClick={onClose}>Return to question</button><button type="button" className="primary-btn compact" onClick={onSubmit}>End session</button></div></section></div>;
}

function SubmitModal({ total, answeredCount, flagged, onCancel, onSubmit }: { total: number; answeredCount: number; flagged: number; onCancel: () => void; onSubmit: () => void }) {
  const { panelRef, onBackdropMouseDown } = useModalDialog(onCancel);
  return <div className="modal-backdrop" onMouseDown={onBackdropMouseDown}><section ref={panelRef} tabIndex={-1} className="submit-modal" role="dialog" aria-modal="true" aria-labelledby="submit-modal-title"><img className="seal" {...SEAL} alt="" /><p className="eyebrow">Ready to score?</p><h2 id="submit-modal-title">End this <span className="nowrap">{total}-question</span> session</h2><p>You answered <b>{answeredCount}</b>, left <b>{total - answeredCount}</b> open, and flagged <b>{flagged}</b> for review.{total > answeredCount && " Open questions count as incorrect."} You will still receive a complete study report.</p><div><button type="button" className="secondary-btn" onClick={onCancel}>Keep working</button><button type="button" className="primary-btn" onClick={onSubmit}>End and score</button></div></section></div>;
}

function TimeUpModal({ total, answeredCount, onResults }: { total: number; answeredCount: number; onResults: () => void }) {
  const { panelRef } = useModalDialog(onResults);
  const open = total - answeredCount;
  return <div className="modal-backdrop"><section ref={panelRef} tabIndex={-1} className="submit-modal" role="dialog" aria-modal="true" aria-labelledby="time-up-title" aria-describedby="time-up-copy"><h2 id="time-up-title">Time is up</h2><p id="time-up-copy">Your answers are saved. You answered <b>{answeredCount}</b> of <b>{total}</b> questions.{open > 0 && ` The ${open} left open count${open === 1 ? "s" : ""} as incorrect.`}</p><div><button type="button" className="primary-btn" onClick={onResults}>See results</button></div></section></div>;
}

function ReplaceSessionModal({ saved, onCancel, onResume, onReplace }: { saved: SavedSession; onCancel: () => void; onResume: () => void; onReplace: () => void }) {
  const { panelRef, onBackdropMouseDown } = useModalDialog(onCancel);
  return <div className="modal-backdrop" onMouseDown={onBackdropMouseDown}><section ref={panelRef} tabIndex={-1} className="submit-modal" role="dialog" aria-modal="true" aria-labelledby="replace-modal-title" aria-describedby="replace-modal-copy"><h2 id="replace-modal-title">Replace your saved session?</h2><p id="replace-modal-copy">You have a paused session: {describeSession(saved)}. Starting a new one erases it.</p><div><button type="button" className="primary-btn" onClick={onResume}>Resume saved session</button><button type="button" className="secondary-btn" onClick={onReplace}>Replace and start new</button><button type="button" className="text-btn" onClick={onCancel}>Cancel</button></div></section></div>;
}

function SourcesModal({ exam = examConfigs.cts, onClose }: { exam?: ExamConfig; onClose: () => void }) {
  const { panelRef, onBackdropMouseDown } = useModalDialog(onClose);
  // Several documents can live on one page, so list each page once with everything it covers.
  const sources = new Map<string, string[]>();
  for (const { url, label } of exam.researchSources ?? researchSources) sources.set(url, [...(sources.get(url) ?? []), label]);
  return <div className="modal-backdrop" onMouseDown={onBackdropMouseDown}><section ref={panelRef} tabIndex={-1} className="sources-modal" role="dialog" aria-modal="true" aria-labelledby="sources-modal-title"><div className="modal-head"><div><p className="eyebrow">Research ledger · {exam.code}</p><h2 id="sources-modal-title">Primary confirmation sources</h2></div><button type="button" onClick={onClose} aria-label="Close sources"><Icon name="close" /></button></div><p className="source-intro">{exam.sourceIntro}</p><div className="source-list">{[...sources].map(([url, labels], index) => <a href={url} target="_blank" rel="noopener noreferrer" key={url}><span>{String(index + 1).padStart(2, "0")}</span><div>{labels.map((label) => <p key={label}>{label}</p>)}</div><b><Icon name="external" /></b></a>)}</div><p className="fine-print">Independent study material. Not affiliated with, sponsored by, or endorsed by AVIXA. CTS®, CTS-I®, CTS-D®, and AVIXA® are marks of AVIXA, Inc. No live exam questions are included.</p></section></div>;
}
