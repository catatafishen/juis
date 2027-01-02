import {misuse, signal} from "../core/signals.ts";

/**
 * The language of the user interface, written as browsers, `Intl` and the `lang` of a page have it: `sv-FI`, or `sv`. It is
 * that of the browser until the application sets another. Texts read through a lexicon follow it.
 */
export const language = signal(globalThis.navigator?.languages?.find(isLanguage) ?? "en");

/** Some browsers name one that is none, as `en-US@posix` where the system has no language. */
function isLanguage(tag: string): boolean {
    try {
        return Intl.getCanonicalLocales(tag).length > 0;
    } catch {
        return false;
    }
}

const canonical = new Map<string, string>();

/**
 * The language with its capitals in the usual places, as `sv-FI` for `sv-fi`. Fails for one that is written in another way,
 * as `sv_FI`, which would never be found.
 */
export function checkLanguage(tag: string): string {
    let checked = canonical.get(tag);
    if (checked === undefined) {
        if (!isLanguage(tag)) {
            throw new Error(`"${tag}" is not how a language is written. It is its code, and then that of the country if it matters: `
                + `"sv" or "sv-FI"${tag.includes("_") ? `, so "${tag.replaceAll("_", "-")}"` : ""}`);
        }
        checked = Intl.getCanonicalLocales(tag)[0]!;
        canonical.set(tag, checked);
    }
    return checked;
}

interface Phrases {
    [key: string]: string | Phrases;
}

/** The keys of the phrases in a lexicon, with a dot between the levels: `"editorCard.submit"`. */
export type PhraseKey<T> = {
    [K in keyof T & string]: T[K] extends string ? K : `${K}.${PhraseKey<T[K]>}`
}[keyof T & string];

type Values = Record<string, unknown>;

type Reader = (holder: Values, key: string) => unknown;
let read: Reader = (holder, key) => holder[key];

/** Replaces how a phrase reads `${holder.key}`, for a program whose objects have their texts in several languages. */
export function readPhraseValuesWith(reader: Reader): void {
    read = reader;
}

const lookup = (path: string, values: unknown, reader: Reader = (holder, key) => holder[key]): unknown =>
    path.split(".").reduce<unknown>((value, key) => value === null || value === undefined ? undefined : reader(value as Values, key), values);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Making a formatter takes many times as long as using it, so one is kept for each language and what it is asked for. */
function keptFormats<Options, Format>(make: (locale: string, options: Options | undefined) => Format) {
    const kept = new Map<string, Format>();
    return (options: Options | undefined): Format => {
        const key = `${language.value} ${JSON.stringify(options)}`;
        let format = kept.get(key);
        if (!format) {
            format = make(checkLanguage(language.value), options);
            kept.set(key, format);
        }
        return format;
    };
}

const numberFormat = keptFormats((locale, options: Intl.NumberFormatOptions | undefined) => new Intl.NumberFormat(locale, options));
const dateFormat = keptFormats((locale, options: Intl.DateTimeFormatOptions | undefined) => new Intl.DateTimeFormat(locale, options));

const PIPES: Record<string, (value: unknown, values: Values) => string> = {
    toLowerCase: value => String(value as string).toLowerCase(),
    numberFormat: (value, values) =>
        numberFormat(values.numberFormatOptions as Intl.NumberFormatOptions | undefined).format(value as number),
    dateFormat: (value, values) => dateFormat({
        ...(values.dateFormatOptions as Intl.DateTimeFormatOptions | undefined ?? {
            year: "numeric",
            month: "long",
            day: "numeric"
        }),
        // A day without a time is read as midnight in UTC, which is the day before in a time zone west of it
        ...(typeof value === "string" && DAY.test(value) ? {timeZone: "UTC"} : {}),
    }).format(new Date(value as string | Date)),
};

/** The language of a tag such as `sv-FI`. It may have three letters, as `fil-PH`, which is not `fi-FI`. */
const withoutCountry = (tag: string): string => checkLanguage(tag).split("-", 1)[0]!;

/** The entry for a language that none is for: the English one, or else the first. */
const fallback = <T>(lexicons: Record<string, T>): T =>
    (Object.entries(lexicons).find(([tag]) => withoutCountry(tag) === "en")?.[1] ?? Object.values(lexicons)[0])!;

/**
 * The entry for the current language: of `pt-BR` the exact one, else `pt`, else that of another country with the same
 * language, else English, else the first.
 */
export function inLanguage<T>(lexicons: Record<string, T>): T {
    const wanted = checkLanguage(language.value);
    const parts = wanted.split("-");
    for (let length = parts.length; length > 0; length--) {
        const tag = parts.slice(0, length).join("-");
        const entry = lexicons[tag] ?? lexicons[Object.keys(lexicons).find(one => checkLanguage(one) === tag) ?? tag];
        if (entry !== undefined && entry !== null) {
            return entry;
        }
    }
    const sameLanguage = Object.keys(lexicons).find(tag => withoutCountry(tag) === withoutCountry(wanted));
    return sameLanguage === undefined ? fallback(lexicons) : lexicons[sameLanguage]!;
}

/**
 * The phrase in English, or else in the first language, where the current one has none. The types let a key through only
 * when every language has it, so this is a key that got past them, and it is misuse.
 */
function inFallback(key: string, lexicons: Record<string, Phrases>): unknown {
    misuse(new Error(`The phrase ${key} is missing in ${language.peek()}, so it is shown in another language. Every language `
        + "of a lexicon has the same phrases."));
    return lookup(key, fallback(lexicons));
}

/**
 * The texts of one part of the program in every language: `lexicon({en: {save: "Save"}, sv: {save: "Spara"}})`. Returns the
 * function that gives a phrase in the current language, filling in `${name}` from `values`; `${count|numberFormat}` and
 * `${day|dateFormat}` format the value on the way, as `values.numberFormatOptions` and `values.dateFormatOptions` say when
 * they are given.
 *
 * Only a phrase that every language has is a key. One that is asked for all the same is shown in another language.
 */
export function lexicon<T extends Phrases>(lexicons: Record<string, T>): (key: PhraseKey<T>, values?: Values) => string {
    Object.keys(lexicons).forEach(checkLanguage);
    return (key, values = {}) => {
        const phrase = lookup(key, inLanguage(lexicons)) ?? inFallback(key, lexicons);
        if (typeof phrase !== "string") {
            return key.slice(key.lastIndexOf(".") + 1);
        }
        return phrase.replace(/\${([^}]*)}/g, (_, expression: string) => {
            const [path, ...pipes] = expression.split("|");
            const value = lookup(path!, values, read) ?? "";
            // What is missing is left out, and is no date and not the number 0
            const shown = value === "" ? value : pipes.reduce<unknown>((piped, pipe) => PIPES[pipe]!(piped, values), value);
            return String(shown as string | number);
        });
    };
}
