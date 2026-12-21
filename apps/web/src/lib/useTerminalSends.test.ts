import { expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useTerminalSends, type TerminalSendsDeps } from "./useTerminalSends.ts";

it("lets a send that will discard the held input past it, and hands the click's time to the socket", () => {
  const sent: unknown[][] = [];
  let submit!: ReturnType<typeof useTerminalSends>["submitComposerMessage"];
  const deps = {
    paneRef: { current: "p1" }, draftHeldForRef: { current: "p1" }, secretRef: { current: null }, heldRef: { current: false },
    termRef: { current: { modes: { bracketedPasteMode: false } } }, sessionRef: { current: { epoch: 1 } },
    socketRef: { current: { submit: (...args: unknown[]) => { sent.push(args); return null; } } },
  } as unknown as TerminalSendsDeps;
  function Probe() { submit = useTerminalSends(deps).submitComposerMessage; return null; }
  renderToStaticMarkup(createElement(Probe));
  const send = (extra?: { overHeld?: boolean; tappedAt?: number }) => submit("hi", "immediate", undefined, false, undefined, undefined, false, false, undefined, undefined, undefined, extra);
  void send();
  expect(sent).toEqual([]);
  void send({ overHeld: true, tappedAt: 123 });
  expect(sent.map((args) => args[15])).toEqual([123]);
});
