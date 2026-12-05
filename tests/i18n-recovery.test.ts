import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createLowSpeedMonitor, observeTraffic } from "../lib/low-speed-watch";
import { resolveLanguage, translateMessage } from "../lib/i18n/core";

describe("locale-independent automatic key recovery", () => {
  it("keeps locale functions out of the recovery callback and its dependency list", () => {
    const text = readFileSync(new URL("../app/(tabs)/index.tsx", import.meta.url), "utf8");
    const source = ts.createSourceFile("index.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let callback: ts.CallExpression | undefined;
    const find = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === "renewAndReconnectClient" && node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer;
      ts.forEachChild(node, find);
    };
    find(source);
    expect(callback).toBeDefined();
    expect(callback!.expression.getText(source)).toBe("useCallback");
    expect(callback!.arguments[1].getText(source)).toBe("[noToVpnSettings]");
    const calls: string[] = [];
    const collect = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node.expression.text);
      ts.forEachChild(node, collect);
    };
    collect(callback!.arguments[0]);
    expect(calls).toContain("interpolateMessage");
    for (const localeFunction of ["t", "translateMessage", "useI18n", "resolveLanguage"]) expect(calls).not.toContain(localeFunction);
  });

  it("retains a monitor's one-shot state while translating a notice in another locale", () => {
    const monitor = createLowSpeedMonitor();
    observeTraffic(monitor, { txBytes: 0, rxBytes: 0 }, 0);
    let fired = false;
    for (let second = 1; second <= 22; second++) {
      fired ||= observeTraffic(monitor, { txBytes: second * 80_000, rxBytes: second * 10_000 }, second * 1000).shouldRecreate;
    }
    expect(fired).toBe(true);
    const language = resolveLanguage([{ languageTag: "en-US" }]);
    expect(translateMessage("Мой ключ", language)).toBe("My key");
    for (let second = 23; second <= 50; second++) {
      expect(observeTraffic(monitor, { txBytes: second * 80_000, rxBytes: second * 10_000 }, second * 1000).shouldRecreate).toBe(false);
    }
  });
});
