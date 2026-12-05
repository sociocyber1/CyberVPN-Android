import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { englishMessages, interpolateMessage, resolveLanguage, translateMessage } from "../lib/i18n/core";

describe("system-language selection", () => {
  it.each([
    [[{ languageTag: "ru-RU", languageCode: "ru" }], "ru"],
    [[{ languageTag: "ru-UA" }], "ru"],
    [[{ languageTag: "RU_ru" }], "ru"],
    [[{ languageTag: "en-US" }], "en"],
    [[{ languageTag: "en-GB" }], "en"],
    [[{ languageTag: "de-DE" }], "en"],
    [[{ languageTag: "ar-SA" }], "en"],
    [[{ languageTag: "fr-FR" }, { languageTag: "ru-RU" }], "ru"],
    [[{ languageTag: "en-US" }, { languageTag: "ru-RU" }], "en"],
    [[], "en"],
  ])("matches device preference %j to %s", (locales, expected) => {
    expect(resolveLanguage(locales as { languageTag?: string; languageCode?: string }[])).toBe(expected);
  });
});

describe("safe bilingual messages", () => {
  it("preserves Russian source text", () => {
    expect(translateMessage("Мой ключ", "ru")).toBe("Мой ключ");
    expect(translateMessage("Сервер {number}", "ru", { number: 3 })).toBe("Сервер 3");
  });
  it("translates known static text and interpolates values", () => {
    expect(translateMessage("Мой ключ", "en")).toBe("My key");
    expect(translateMessage("Сервер {number}", "en", { number: 3 })).toBe("Server 3");
    expect(translateMessage("Приложение UID {uid}", "en", { uid: 10001 })).toBe("Application UID 10001");
  });
  it("translates full legacy/native error patterns without losing their values", () => {
    expect(translateMessage("Повторный запрос доступен через 12 сек.", "en")).toBe("You can retry in 12 seconds.");
    expect(translateMessage("Не удалось получить ключ клиента (HTTP 503).", "en")).toBe("Could not get a client key (HTTP 503).");
    expect(translateMessage("Приложение UID 10001", "en")).toBe("Application UID 10001");
    expect(translateMessage("Некорректный DNS-сервер «dns.test». Введите IPv4 или IPv6 без имени домена, протокола и порта.", "en")).toContain("‘dns.test’");
  });
  it("never rewrites keys, endpoints, identifiers or arbitrary installed-app names", () => {
    const values = ["hy2://private:pass@example.test:443#Мой сервер", "hysteria2://auth@example.test:443", "api.sociocyber.site", "feed-abc123", "VK Музыка", "Unexpected native error"];
    for (const value of values) expect(translateMessage(value, "en")).toBe(value);
  });
  it("does not treat replacement data as another template", () => {
    expect(interpolateMessage("DNS: {server}", { server: "{other}$&\\" })).toBe("DNS: {other}$&\\");
    expect(interpolateMessage("{missing} {count}", { count: 0 })).toBe("{missing} 0");
  });
  it("keeps placeholder parity in all translations", () => {
    const placeholders = (text: string) => [...text.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g)].map((match) => match[1]).sort();
    for (const [source, translated] of Object.entries(englishMessages)) {
      expect(translated.trim().length, source).toBeGreaterThan(0);
      expect(placeholders(translated), source).toEqual(placeholders(source));
    }
  });
  it("declares supported languages for Android per-app settings", () => {
    const config = readFileSync(new URL("../app.config.ts", import.meta.url), "utf8");
    expect(config).toContain('supportedLocales: ["en", "ru"]');
    expect(config).toContain("allowDynamicLocaleChangesAndroid: true");
  });
  it("has matching English-default and Russian native notification resources", () => {
    const root = "../modules/cybervpn-vpn/android/src/main/res/";
    const en = readFileSync(new URL(root + "values/strings.xml", import.meta.url), "utf8");
    const ru = readFileSync(new URL(root + "values-ru/strings.xml", import.meta.url), "utf8");
    const names = (text: string) => [...text.matchAll(/<string name="([^"]+)"/g)].map((match) => match[1]).sort();
    expect(names(en)).toEqual(names(ru));
    expect(names(en)).toContain("cybervpn_notification_connected");
    expect(en).not.toMatch(/[А-Яа-яЁё]/u);
    expect(ru).toMatch(/[А-Яа-яЁё]/u);
  });
});
