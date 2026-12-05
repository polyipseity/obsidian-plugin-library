import {
  type FlatNamespace,
  type InitOptions,
  type ParseKeys,
  type ResourceKey,
  type TypeOptions,
  createInstance,
  type i18n,
} from "i18next";
import resourcesToBackend from "i18next-resources-to-backend";
// eslint-disable-next-line eslint-comments/no-restricted-disable -- See below.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- This is the library itself, not an Obsidian plugin; `moment` is a direct dependency.
import { locale } from "moment";
import type { AsyncOrSync } from "ts-essentials";
import { ResourceComponent } from "./obsidian.js";
import type { PluginContext } from "./plugin.js";
import { EventEmitterLite, bracket } from "./utils.js";

export type I18nFormatters = Readonly<
  Record<
    string,
    (lng?: string, options?: unknown) => (value: unknown) => string
  >
>;
export type I18nNamespaces = Readonly<
  Record<string, () => AsyncOrSync<Exclude<ResourceKey, string>>>
>;
export type I18nResources = Readonly<Record<string, I18nNamespaces>>;
export type TranslationKey = ParseKeys<
  readonly [
    TypeOptions["defaultNS"],
    ...(readonly Exclude<FlatNamespace, TypeOptions["defaultNS"]>[]),
  ]
>;

export async function createI18n(
  resources: I18nResources,
  formatters: I18nFormatters = {},
  options?: Readonly<Omit<InitOptions, "ns">>,
): Promise<i18n> {
  const missingTranslationKey = "errors.missing-translation";
  let missingInterpolationHandlerReentrant = false;
  const ret = createInstance({
    // eslint-disable-next-line eslint-comments/no-restricted-disable -- See below.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Obsidian's global i18next, which the README suggests aliasing, is older and leaves it off; i18next 27 canonicalizes codes by default.
    cleanCode: true,
    missingInterpolationHandler(text, value: RegExpExecArray) {
      if (missingInterpolationHandlerReentrant) {
        self.console.warn(value, text);
      } else {
        missingInterpolationHandlerReentrant = true;
        try {
          self.console.warn(
            ret.t("errors.missing-interpolation", {
              interpolation: { escapeValue: false },
              name: value[1],
              text,
              value: value[0],
            }),
          );
        } finally {
          missingInterpolationHandlerReentrant = false;
        }
      }
      return value[0];
    },
    nonExplicitSupportedLngs: true,
    ns: [
      ...new Set(Object.values(resources).flatMap((res) => Object.keys(res))),
    ],
    parseMissingKeyHandler(key, defaultValue) {
      if (key === missingTranslationKey) {
        self.console.warn(key, defaultValue);
      } else {
        self.console.warn(
          ret.t(missingTranslationKey, {
            interpolation: { escapeValue: false },
            key,
            value: defaultValue ?? key,
          }),
        );
      }
      return defaultValue ?? key;
    },
    returnNull: false,
    returnEmptyString: true,
    ...options,
  }).use(
    resourcesToBackend(async (language: string, namespace: string) => {
      const { valid: langValid, value: langValue } = bracket(
        resources,
        language,
      );
      if (langValid) {
        const { valid, value } = bracket(langValue, namespace);
        if (valid) {
          return value();
        }
      }
      return null;
    }),
  );
  await ret.init();
  const { services } = ret,
    { formatter } = services;
  if (formatter) {
    for (const [key, value] of Object.entries(formatters)) {
      formatter.addCached(key, value);
    }
  } else {
    self.console.warn(ret.t("errors.no-formatter"));
  }
  return ret;
}

export class LanguageManager extends ResourceComponent<i18n> {
  public readonly onChangeLanguage = new EventEmitterLite<readonly [string]>();
  readonly #loader;

  public constructor(
    protected readonly context: PluginContext,
    loader: () => AsyncOrSync<i18n>,
    protected readonly autoChangeLanguage = true,
  ) {
    super();
    this.#loader = loader;
  }

  public get language(): string {
    return LanguageManager.interpretLanguage(
      this.context.settings.value.language,
    );
  }

  protected static interpretLanguage(language: string): string {
    return language || locale() || language;
  }

  public async changeLanguage(language: string): Promise<void> {
    const lng = LanguageManager.interpretLanguage(language);
    await this.value.changeLanguage(lng);
    await this.onChangeLanguage.emit(lng);
  }

  public override onload(): void {
    super.onload();
    (async (): Promise<void> => {
      const {
          context: { settings },
        } = this,
        [i18n, { language }] = await Promise.all([
          this.onLoaded,
          settings.onLoaded,
        ]);
      if (this.autoChangeLanguage) {
        this.register(
          settings.onMutate(
            (settings0) => settings0.language,
            async (cur) => this.changeLanguage(cur),
          ),
        );
      }
      await i18n.changeLanguage(LanguageManager.interpretLanguage(language));
    })().catch((error: unknown) => {
      self.console.error(error);
    });
  }

  protected override async load0(): Promise<i18n> {
    return this.#loader();
  }
}
