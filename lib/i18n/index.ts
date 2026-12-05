import { useCallback } from "react";
import { getLocales, useLocales } from "expo-localization";
import { resolveLanguage, translateMessage as translateForLanguage, type AppLanguage, type MessageValues } from "./core";

export { resolveLanguage, SUPPORTED_LANGUAGES } from "./core";
export type { AppLanguage, MessageValues } from "./core";

/** Use outside components only for transient messages, not persisted protocol data. */
export function translateMessage(source: string, languageOrValues?: AppLanguage | MessageValues, values?: MessageValues): string {
  const language = typeof languageOrValues === "string" ? languageOrValues : resolveLanguage(getLocales());
  return translateForLanguage(source, language, typeof languageOrValues === "string" ? values : languageOrValues);
}
export const translate = translateMessage;

export function useI18n() {
  // Expo's locale listener rerenders when system/app language settings change.
  const language = resolveLanguage(useLocales());
  const t = useCallback((source: string, values?: MessageValues) => translateForLanguage(source, language, values), [language]);
  return { language, t };
}
