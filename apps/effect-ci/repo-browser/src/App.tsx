import { ArtifactsProvider, useArtifactsLoaders } from "@cloudflare/artifacts/react";
import { Text } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
// Installed with `kumo add Artifacts` from @cloudflare/kumo 2.22.0.
import { Artifacts, formatLocation, parseLocation, type ArtifactsLocation } from "./components/kumo/artifacts/artifacts";
import { ARTIFACTS_DEFAULT_LABELS, LabelsContext } from "./components/kumo/artifacts/artifacts-labels";
import { ArtifactsSlotsContext } from "./components/kumo/artifacts/artifacts-slots";
import { FilePreviews, previews } from "./components/kumo/artifacts/artifacts-previews";
import { effectCISlots } from "./checks";
import { mermaidPreview } from "./diagram";
import { RunPage } from "./run-page";

/** The host writes its Artifacts namespace into the page (repo-browser.ts). */
const namespace = document.querySelector<HTMLMetaElement>('meta[name="effect-ci-namespace"]')?.content ?? "";

/** /runs/<id>: the host serves this page for a browser opening a run. */
const runPath = /^\/runs\/([^/]+)$/.exec(window.location.pathname)?.[1];
const run = runPath && decodeURIComponent(runPath);
// The time beside a repository is its default branch's last landing (repo-browser.ts). Without one the host doesn't
// know of a push, which is not "No pushes yet": a branch may have some.
const labels = { ...ARTIFACTS_DEFAULT_LABELS, pushed: (ago: string) => `Landed ${ago}`, noPushes: "" };
const allPreviews = [...previews, mermaidPreview];

const href = (location: ArtifactsLocation | null) => {
  const query = formatLocation(location);
  return query ? `/repos?${query}` : "/repos";
};

function Repos() {
  const [location, setLocation] = useState(() => parseLocation(window.location.search));
  useEffect(() => {
    const onPopState = () => setLocation(parseLocation(window.location.search));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  return (
    <Artifacts
      {...useArtifactsLoaders()}
      location={location}
      getHref={href}
      onLocationChange={(next, { replace }) => {
        window.history[replace ? "replaceState" : "pushState"](null, "", href(next));
        setLocation(next);
      }}
    />
  );
}

export function App() {
  return (
    <div className="flex min-h-dvh flex-col bg-kumo-canvas">
      <header className="flex items-center gap-3 border-b border-kumo-hairline px-6 py-3">
        <a href="/" className="text-kumo-default no-underline">
          <Text bold>Effect CI</Text>
        </a>
        <Text variant="secondary">{window.location.host}</Text>
        <a href="/repos" className="text-sm text-kumo-link hover:underline">Repositories</a>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-8">
        {run ? (
          <RunPage id={run} />
        ) : (
          <ArtifactsProvider baseUrl="/api/artifacts" namespace={namespace}>
            <ArtifactsSlotsContext.Provider value={effectCISlots}>
              <LabelsContext.Provider value={labels}>
                <FilePreviews.Provider value={allPreviews}>
                  <Repos />
                </FilePreviews.Provider>
              </LabelsContext.Provider>
            </ArtifactsSlotsContext.Provider>
          </ArtifactsProvider>
        )}
      </main>
    </div>
  );
}
