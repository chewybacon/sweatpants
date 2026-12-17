import { expect, it, onTestFinished } from "vitest";
import { build } from "vite";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { createTrips } from "../../../../../apps/yo-workflow-v2/src/development.ts";

const root = resolvePath(import.meta.dirname, "../../../../../apps/yo-workflow-v2/");

async function browser() {
  const result = await build({
    root,
    logLevel: "silent",
    esbuild: { jsxDev: false },
    plugins: [
      {
        name: "playground-dom",
        resolveId(id) {
          return id.endsWith("/playground-dom") ? "\0playground-dom" : null;
        },
        load(id) {
          if (id !== "\0playground-dom") {
            return null;
          }
          return `import { createRoot } from "react-dom/client";
          import {createElement} from "react";
          import {Playground} from "/src/Playground.tsx";
          export function mount(node,endpoint){
            const root=createRoot(node);
            root.render(createElement(Playground,{endpoint}));
            return ()=>root.unmount();
          }`;
        },
      },
    ],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      lib: { entry: "playground-dom", formats: ["es"], fileName: "trips" },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const files = (Array.isArray(result) ? result : [result]).flatMap((output) =>
    "output" in output ? output.output : [],
  );
  const entry = files.find((file) => file.type === "chunk" && file.isEntry);
  if (!entry || entry.type !== "chunk") {
    throw new Error("No browser entry");
  }
  expect(Object.keys(entry.modules).join("\n")).not.toMatch(
    /\/server\/|codemode-runtime|storage-sqlite|tool-build|typescript-api|contracts\.json|\.wasm|node:/,
  );
  expect(entry.code).not.toMatch(
    /Give one brief travel tip|WebAssembly|issueTicket\(|Pack light and check in early/,
  );
  const url = "data:text/javascript;base64," + Buffer.from(entry.code).toString("base64");
  const module = await import(/* @vite-ignore */ url);
  return module.mount as (node: HTMLElement, endpoint: string) => () => void;
}

it.each(["normal", "simulation"])(
  "runs the built %s flight and seat views over HTTP, including lost receipts and a cold reopen",
  async (mode) => {
    const mount = await browser();
    let stage = "mount";
    onTestFinished(() => {
      expect(stage).toBe("complete");
    });
    const directory = mkdtempSync(join(tmpdir(), "trips-dom-"));
    const db = join(directory, "history.sqlite");
    const outbox = mode === "simulation" ? { tickets: [] as string[] } : undefined;
    let app = createTrips(db, outbox);
    const lost = new Set(["execute", "respond"]);
    let cutSeat = true;
    const commands = new Map<string, string>();
    const server = createServer(async (req, res) => {
      const op = req.url!.split("/").at(-1)!;
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }
      if (op === "respond" && cutSeat && JSON.parse(body).outcome.value?.seat === "B") {
        cutSeat = false;
        commands.set(op, body);
        res.destroy();
        return;
      }
      const result = await app.fetch(
        new Request("http://localhost/" + op, {
          method: "POST",
          headers: req.headers as HeadersInit,
          body,
        }),
      );
      if (!result.ok && result.status !== 400) {
        stage = op + " " + result.status;
        res.writeHead(result.status).end(await result.text());
        return;
      }
      if (lost.delete(op)) {
        commands.set(op, body);
        res.destroy();
        return;
      }
      if (commands.has(op)) {
        expect(body).toBe(commands.get(op));
        commands.delete(op);
      }
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(await result.text());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("No loopback server");
    }
    const endpoint = "http://127.0.0.1:" + address.port;
    const node = document.createElement("main");
    const other = document.createElement("main");
    let closeOther: (() => void) | undefined;
    document.body.append(node, other);
    let dispose = mount(node, endpoint);
    onTestFinished(async () => {
      dispose();
      closeOther?.();
      other.remove();
      node.remove();
      sessionStorage.clear();
      server.close();
      server.closeAllConnections();
      await once(server, "close");
      rmSync(directory, { recursive: true, force: true });
    });
    function rendered<T>(lookup: () => T | undefined): Promise<T> {
      return new Promise((resolve) => {
        const observer = new MutationObserver(check);
        function check() {
          const value = lookup();
          if (value) {
            observer.disconnect();
            resolve(value);
          }
        }
        observer.observe(document.body, {
          childList: true,
          attributes: true,
          subtree: true,
          characterData: true,
        });
        check();
      });
    }
    async function click(label: string) {
      stage = label;
      const found = await rendered(() =>
        Array.from(node.querySelectorAll("button")).find(
          (button) =>
            !button.disabled &&
            (button.getAttribute("aria-label") === label || button.textContent === label),
        ),
      );
      found.click();
    }
    await click("Browse tools");
    await rendered(
      () =>
        (node.textContent?.includes("summarize_trip") &&
          node.querySelector("section:first-child > pre")?.textContent?.includes("parameters")) ||
        undefined,
    );
    await click("Run program");
    await click("Retry delivery");
    await rendered(() => node.querySelector('[aria-label="Choose SH 142"]') || undefined);
    closeOther = mount(other, endpoint);
    const staleCancel = await rendered(() =>
      Array.from(other.querySelectorAll("button")).find(
        (b) => !b.disabled && b.textContent === "Cancel",
      ),
    );
    await click("Choose SH 142");
    await rendered(() => node.querySelector('[role="alert"]') || undefined);
    dispose();
    dispose = mount(node, endpoint);
    await click("Retry delivery");
    await rendered(() => node.querySelector('[aria-label="2B"]') || undefined);
    staleCancel.click();
    await rendered(
      () =>
        other.querySelector('[role="alert"]')?.textContent?.includes("Refresh the run") ||
        undefined,
    );
    expect(stage).toBe("cancel 409");
    closeOther();
    closeOther = undefined;
    await click("2B");
    await click("Confirm seat 2B");
    await rendered(() => node.querySelector('[role="alert"]') || undefined);
    dispose();
    dispose = mount(node, endpoint);
    await rendered(
      () => node.querySelector("h3")?.textContent === mode + " · waiting" || undefined,
    );
    const reopened = JSON.parse(node.querySelector("section:last-child pre")!.textContent!);
    expect(reopened.waits).toMatchObject([{ key: "pickSeat" }]);
    await click("Retry delivery");
    await click("Choose CA 287");
    await rendered(() => node.querySelector('[aria-label="3B"]') || undefined);
    dispose();
    app = createTrips(db, outbox);
    dispose = mount(node, endpoint);
    await click("3B");
    await click("Confirm seat 3B");
    await rendered(
      () => node.querySelector("h3")?.textContent === mode + " · completed" || undefined,
    );
    const snapshot = JSON.parse(node.querySelector("section:last-child pre")!.textContent!);
    expect(snapshot.value.tickets).toHaveLength(2);
    expect(
      snapshot.progress.filter((entry: { action: string }) => entry.action === "issueTicket"),
    ).toHaveLength(2);
    expect(commands.size).toBe(0);
    expect(cutSeat).toBe(false);
    expect(lost.size).toBe(0);
    const editor = node.querySelector("textarea")!;
    async function submitInvalid(source: string) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(editor, source);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      await click("Run program");
      await rendered(
        () =>
          node.querySelector('[role="alert"]')?.textContent?.includes("Invalid Lua syntax") ||
          undefined,
      );
    }
    await submitInvalid("local x='ç'\nlocal =");
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe("local =");
    await submitInvalid("local x=1\n\nif true then\n");
    expect(node.querySelector('[role="alert"]')?.textContent).toContain("matching end");
    expect(node.querySelector('[role="alert"]')?.textContent).not.toContain("source line");
    if (outbox) {
      expect(outbox.tickets).toEqual(["SIM-1", "SIM-2"]);
    }
    stage = "complete";
  },
);
