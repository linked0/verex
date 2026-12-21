// The words for prompts that @verex/wallet raises outside React (the summary
// before a Safe signature): `t` for the language the page is in, which
// LocaleProvider keeps in localStorage. Loaded with every module that signs.

import { setPageTranslator } from "@verex/wallet/messages";
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, isLocale, translator, type Locale } from "@/lib/i18n";

function pageLocale(): Locale {
  try {
    const stored = typeof window !== "undefined" ? window.localStorage.getItem(LOCALE_STORAGE_KEY) : null;
    if (isLocale(stored)) return stored;
  } catch {
    // storage blocked: English
  }
  return DEFAULT_LOCALE;
}

setPageTranslator((key, vars) => translator(pageLocale())(key, vars));
