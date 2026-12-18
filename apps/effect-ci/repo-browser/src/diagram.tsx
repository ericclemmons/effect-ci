import { useEffect, useState } from "react";
import type { ArtifactsPreview } from "./components/kumo/artifacts/artifacts";

// Mermaid drawn with Pele, the renderer the docs use (effect-ci#625). `pele/lazy`
// loads each diagram type on first use, so the page doesn't carry all of them.

export function Mermaid({ source }: { source: string }) {
  const [drawn, setDrawn] = useState<{ svg: string } | { error: string }>();
  useEffect(() => {
    let current = true;
    import("pele/lazy")
      .then(({ renderAsync }) => renderAsync(source))
      .then(({ svg }) => current && setDrawn({ svg }), (error: unknown) => current && setDrawn({ error: String(error) }));
    return () => { current = false; };
  }, [source]);
  if (!drawn) return <div className="p-4 text-xs text-kumo-subtle">Drawing…</div>;
  if ("error" in drawn) return <pre className="m-0 p-4 text-xs whitespace-pre-wrap text-kumo-danger">{drawn.error}</pre>;
  // The text comes from pushed repositories, so the SVG is an image: nothing in it can run on the host's origin.
  return (
    <div className="overflow-x-auto p-4">
      <img alt="Diagram" className="max-w-none" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawn.svg)}`} />
    </div>
  );
}

/** The block's preview for Mermaid files: `.mmd` and `.mermaid` show as the diagram, next to the code. */
export const mermaidPreview: ArtifactsPreview = {
  id: "mermaid",
  match: { extensions: ["mmd", "mermaid"] },
  render: ({ text }) => <Mermaid source={text} />,
};
