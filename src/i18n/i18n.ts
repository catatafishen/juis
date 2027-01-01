import {misuse, signal} from "../core/signals.ts";

/** The language of the user interface, as `sv_FI`. Texts read through a lexicon follow it. */
export const language = signal((globalThis.navigator?.languages?.[0] ?? "en_US").replace("-", "_"));

/** The language in the form `Intl` wants it: `sv-FI`. */
export const locale = (): string => language.value.replace("_", "-");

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
        const key = `${locale()} ${JSON.stringify(options)}`;
        let format = kept.get(key);
        if (!format) {
            format = make(locale(), options);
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

/** The language of a code such as `sv_FI`. It may have three letters, as `fil_PH`, which is not `fi_FI`. */
const withoutCountry = (code: string): string | undefined => code.split(/[_-]/, 1)[0];

/** The entry for the current language: the exact one, else one of the same language, else English. */
export function inLanguage<T>(lexicons: Record<string, T>): T {
    const wanted = language.value;
    const exact = lexicons[wanted];
    if (exact !== undefined && exact !== null) {
        return exact;
    }
    const sameLanguage = Object.keys(lexicons).find(code => withoutCountry(code) === withoutCountry(wanted));
    return (lexicons[sameLanguage ?? "en_US"] ?? Object.values(lexicons)[0])!;
}

/**
 * The English phrase where the current language has none. The types let a key through only when every language has
 * it, so this is a key that got past them, and it is misuse.
 */
function inEnglish(key: string, lexicons: Record<string, Phrases>): unknown {
    misuse(new Error(`The phrase ${key} is missing in ${language.peek()}, so it is shown in English. Every language `
        + "of a lexicon has the same phrases."));
    return lookup(key, lexicons.en_US);
}

/**
 * The texts of one part of the program in every language. Returns the function that gives a phrase in the current
 * language, filling in `${name}` from `values`; `${count|numberFormat}` and `${day|dateFormat}` format the value on the way, as
 * `values.numberFormatOptions` and `values.dateFormatOptions` say when they are given.
 *
 * Only a phrase that every language has is a key. One that is asked for all the same is shown in English.
 */
export function lexicon<T extends Phrases>(lexicons: Record<string, T>): (key: PhraseKey<T>, values?: Values) => string {
    return (key, values = {}) => {
        const phrase = lookup(key, inLanguage(lexicons)) ?? inEnglish(key, lexicons);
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
