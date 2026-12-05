---
"@polyipseity/obsidian-plugin-library": minor
---

`createI18n` keeps empty translations empty under i18next 27 by setting `returnEmptyString: true`, and `LibraryLocales.RETURN_EMPTY_STRING` declares it for `CustomTypeOptions`. i18next 27 no longer falls back to `dev` when `fallbackLng` is not set. The library now depends on i18next 27, i18next-resources-to-backend 1.3, Capacitor 9 and Svelte 5.59.2 or later; its compiled components need a Svelte runtime at least that new. (by [@janah01](https://github.com/janah01))
