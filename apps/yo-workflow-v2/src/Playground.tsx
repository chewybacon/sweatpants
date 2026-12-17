import { useLayoutEffect, useRef, useState } from "react";
import { usePlayground } from "@sweatpan.tsx/chat";
import { flightUI } from "../../yo-chat-v2/src/flights/flight-ui.tsx";
import { source as initial, input } from "./program.ts";

export function Playground({ endpoint = "/trips" }: { endpoint?: string }) {
  const run = usePlayground({ endpoint, tools: [flightUI] });
  const [source, edit] = useState(initial);
  const [runId, locate] = useState("");
  const [query, search] = useState("");
  const [library, show] = useState<unknown>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const submitted = useRef("");
  useLayoutEffect(() => {
    const span = run.diagnostics[0]?.span;
    if (!span || source !== submitted.current || !editor.current) {
      return;
    }
    const bytes = new TextEncoder().encode(source);
    const offset = (i: number) => new TextDecoder().decode(bytes.subarray(0, i)).length;
    editor.current.focus();
    editor.current.setSelectionRange(offset(span.start), offset(span.end));
  }, [run.diagnostics, source]);
  const { snapshot } = run;
  const blocked = run.busy || run.canRetry;
  async function browse() {
    try {
      const page = await run.discover({ query });
      show(await run.describe({ names: page.items.map((item) => item.name) }));
    } catch {
      show("Library unavailable.");
    }
  }
  return (
    <>
      <header>
        <h1>Travel playground</h1>
        <small>Lua · Demo flights only</small>
      </header>
      <article>
        <section>
          <label>
            Program
            <textarea
              ref={editor}
              spellCheck={false}
              rows={9}
              value={source}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          <details>
            <summary>Input routes</summary>
            <pre>{JSON.stringify(input, null, 2)}</pre>
          </details>
          <button
            disabled={blocked}
            onClick={() => {
              submitted.current = source;
              void run.execute({ source, input });
            }}
          >
            Run program
          </button>
          {run.canRetry && (
            <button disabled={run.busy} onClick={run.retry}>
              Retry delivery
            </button>
          )}
          {run.diagnostics.map((d) => (
            <p role="alert" key={d.code}>
              {d.message} {d.hint}
            </p>
          ))}
          <h2>Library</h2>
          <input
            aria-label="Search library"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <button onClick={browse}>Browse tools</button>
          <button onClick={() => run.profile().then(show, () => show("Profile unavailable."))}>
            Language &amp; limits
          </button>
          <pre>{JSON.stringify(library, null, 2)}</pre>
        </section>
        <section>
          <h2>Run inspector</h2>
          <input
            aria-label="Run ID"
            placeholder="Run ID"
            value={runId}
            onChange={(e) => locate(e.target.value)}
          />
          <button
            disabled={blocked || !(runId || snapshot)}
            onClick={() => run.reopen(runId || snapshot!.runId)}
          >
            Reopen
          </button>
          {snapshot && (
            <>
              <h3>
                {snapshot.mode} · {snapshot.state}
              </h3>
              {snapshot.actions.includes("resume") && (
                <button disabled={blocked} onClick={run.resume}>
                  Resume
                </button>
              )}
              {snapshot.actions.includes("cancel") && (
                <button disabled={blocked} onClick={() => run.cancel("Cancelled by traveler")}>
                  Cancel
                </button>
              )}
              {run.interactions}
              <pre>{JSON.stringify(snapshot, null, 2)}</pre>
            </>
          )}
        </section>
      </article>
    </>
  );
}
