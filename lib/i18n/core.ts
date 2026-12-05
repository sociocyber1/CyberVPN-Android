import { commonMessages } from "./messages-common";
import { homeMessages } from "./messages-home";
import { screenMessages } from "./messages-screens";

export const SUPPORTED_LANGUAGES = ["en", "ru"] as const;
export type AppLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export type MessageValues = Record<string, string | number>;
type LocalePreference = { languageTag?: string; languageCode?: string | null };

/** Follow the first supported device preference; never derive language from region. */
export function resolveLanguage(locales: readonly LocalePreference[]): AppLanguage {
  for (const locale of locales) {
    const code = (locale.languageCode || locale.languageTag || "").split(/[-_]/)[0].toLowerCase();
    if (code === "ru" || code === "en") return code;
  }
  return "en";
}

export const englishMessages: Record<string, string> = {
  ...commonMessages,
  ...homeMessages,
  ...screenMessages,
};

export function interpolateMessage(template: string, values: MessageValues = {}): string {
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (placeholder, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : placeholder,
  );
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Old JS/native validation messages contain values already interpolated. Translate
// only complete known templates; never rewrite arbitrary server names, URLs or keys.
const messagePatterns = Object.entries(englishMessages)
  .filter(([source]) => /\{[a-zA-Z][a-zA-Z0-9_]*\}/.test(source))
  .map(([source, translated]) => {
    const names: string[] = [];
    let last = 0;
    let pattern = "^";
    for (const match of source.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g)) {
      const numeric = /^(?:count|number|seconds|uid|status|index|total|age)$/.test(match[1]);
      pattern += escapeRegex(source.slice(last, match.index)) + (numeric ? "(-?\\d+(?:[.,]\\d+)?)" : "([\\s\\S]+?)");
      names.push(match[1]);
      last = match.index! + match[0].length;
    }
    pattern += escapeRegex(source.slice(last)) + "$";
    return { regex: new RegExp(pattern), names, translated };
  });

export function translateMessage(source: string, language: AppLanguage, values?: MessageValues): string {
  if (language === "ru") return interpolateMessage(source, values);
  if (!values && /^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return source;
  if (Object.prototype.hasOwnProperty.call(englishMessages, source)) {
    return interpolateMessage(englishMessages[source], values);
  }
  if (!values) {
    for (const { regex, names, translated } of messagePatterns) {
      const match = regex.exec(source);
      if (match) return interpolateMessage(translated, Object.fromEntries(names.map((name, index) => [name, match[index + 1]])));
    }
  }
  return interpolateMessage(source, values);
}
