import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RunPage } from "./run-page";

// /runs/<id>: its own page, so a run opens without the repository browser's code.
const id = decodeURIComponent(/^\/runs\/([^/]+)$/.exec(window.location.pathname)?.[1] ?? "");
/** The host writes its Artifacts namespace into the page (repo-browser.ts). */
const namespace = document.querySelector<HTMLMetaElement>('meta[name="effect-ci-namespace"]')?.content ?? "";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RunPage id={id} namespace={namespace} />
  </StrictMode>,
);
