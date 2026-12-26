import React from "react";
import { createRoot } from "react-dom/client";
import Home from "./app/page";
import { EXAM_ORDER, loadExams } from "./app/question-bank";
import "./app/globals.css";

// A refresh returns to the exam last on screen, so have its questions ready before the first paint.
const examId = EXAM_ORDER.find((id) => id === window.history.state?.examId) ?? "cts";
void loadExams(examId).catch(() => {}).then(() => createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Home />
  </React.StrictMode>,
));

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("./service-worker.js", { updateViaCache: "none" });
  });
}
