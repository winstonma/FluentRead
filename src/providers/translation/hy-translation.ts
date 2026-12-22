/**
 * @file src/providers/translation/hy-translation.ts
 * 文件职责：适配腾讯混元 Hy 网页翻译匿名接口，用自动登录得到的凭据完成单段与批量文本翻译。
 * 主要内容：导出语言映射与默认 provider；按官方扩展的批量上限（30 条、单条 5000 码点、单批 10000 码点）合批请求，鉴权失败自动重新匿名登录并重试一次，严格校验批量结果以避免失败后放大请求量。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为 Hy 网页接口协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';
import {createHttpStatusError, createProviderCodeError, readJsonResponse} from '@/src/platform/http/errors';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {getTranslationProviderLanguages, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';
import {createHyTranslationSession, HY_TRANSLATION_BASE_URL, type HyTranslationAuth, type HyTranslationSession} from './hyTranslationSession';

const TRANSLATE_PATH = '/api/v1/translate';
const X_SOURCE = 'pc_plugin';
/** 网页自动场景与官方扩展一致；style 仅批量接口需要显式给出。 */
const SCENE = 'web_auto';
const BATCH_STYLE = 'default';
/** 批量接口上限，与官方 Chrome 扩展逐字段一致：单批 30 条、单条 5000 码点、单批合计 10000 码点。 */
const MAX_BATCH_ITEMS = 30;
const MAX_ITEM_CODE_POINTS = 5_000;
const MAX_BATCH_CODE_POINTS = 10_000;

/**
 * FluentRead 语言代码到 Hy 接口语言代码的映射。
 * 繁体中文使用 zh-TW：线上接口实际接受该代码，旧文档中的 zh-TR 已被服务端拒绝（HTTP 400）。
 * 未登记的语言由调用方明确报错，不静默透传，避免上游以不可预期的方式处理。
 */
const HY_TRANSLATION_LANGUAGES: Readonly<Record<string, string>> = Object.freeze({
    'zh-Hans': 'zh',
    'zh-Hant': 'zh-TW',
    en: 'en',
    ja: 'ja',
    ko: 'ko',
    fr: 'fr',
    ru: 'ru',
    es: 'es',
    de: 'de',
    pt: 'pt',
    it: 'it',
    ar: 'ar',
    hi: 'hi',
    bn: 'bn',
    ur: 'ur',
    fa: 'fa',
    he: 'he',
    tr: 'tr',
    vi: 'vi',
    th: 'th',
    id: 'id',
    ms: 'ms',
    nl: 'nl',
    pl: 'pl',
    uk: 'uk',
    cs: 'cs',
    ta: 'ta',
    te: 'te',
    mr: 'mr',
    gu: 'gu',
    fil: 'fil',
});

/** 已映射语言返回 Hy 代码，未登记语言返回 undefined；原型链上的键不参与匹配。 */
export function mapHyTranslationLanguage(code: string): string | undefined {
    return Object.hasOwn(HY_TRANSLATION_LANGUAGES, code) ? HY_TRANSLATION_LANGUAGES[code] : undefined;
}

function unsupportedLanguageError(kind: '源' | '目标', code: string): Error {
    return Object.assign(new Error(`腾讯Hy翻译不支持该${kind}语言：${code}`), {statusCode: 400});
}

/** 解析批量合批用的源语言：auto 原样保留，其余必须能映射。 */
function resolveSourceLanguage(code: string): string {
    if (code === 'auto') return 'auto';
    const mapped = mapHyTranslationLanguage(normalizeChineseLanguageCode(code));
    if (!mapped) throw unsupportedLanguageError('源', code);
    return mapped;
}

/** 解析目标语言：必须能映射，auto 不是合法目标。 */
function resolveTargetLanguage(code: string): string {
    const mapped = mapHyTranslationLanguage(normalizeChineseLanguageCode(code));
    if (!mapped) throw unsupportedLanguageError('目标', code);
    return mapped;
}

type SingleTranslateResponse = {translated_text?: unknown; error?: unknown};
type BatchTranslateResponse = {results?: unknown; error?: unknown};

let session: HyTranslationSession | undefined;

function getSession(): HyTranslationSession {
    session ??= createHyTranslationSession();
    return session;
}

/** 仅供测试：清空匿名会话缓存，使每个用例从全新的设备标识与登录开始。 */
export function resetHyTranslationSessionForTests(): void {
    session = undefined;
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
}

function codePointLength(text: string): number {
    let length = 0;
    for (const _character of text) length += 1;
    return length;
}

async function fetchTranslate(body: Record<string, unknown>, auth: HyTranslationAuth, signal?: AbortSignal): Promise<Response> {
    return runtimeFetch(`${HY_TRANSLATION_BASE_URL}${TRANSLATE_PATH}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'x-source': X_SOURCE,
            'x-id': auth.userId,
            'x-token': auth.token,
        },
        body: JSON.stringify(body),
        signal,
    });
}

/** 读取 JSON 响应；200 响应中仍可能携带 error 信封，按 provider 错误码回显。 */
async function readTranslateJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
    const payload = await readJsonResponse<T & {error?: unknown}>(response, '腾讯Hy翻译返回的不是有效 JSON', signal);
    if (payload && typeof payload === 'object' && payload.error != null) {
        const envelope = payload.error as {code?: unknown};
        throw createProviderCodeError('腾讯Hy翻译错误', envelope && typeof envelope === 'object' ? envelope.code : undefined);
    }
    return payload as T;
}

/** 发送一次翻译请求；收到 401/403 时重新匿名登录并重试一次，其余状态码原样抛出。 */
async function postTranslateJson(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    checkAbort(signal);
    const active = getSession();
    let auth = await active.authorize(signal);
    let response = await fetchTranslate(body, auth, signal);
    if (signal?.aborted) {
        cancelUnreadResponseBody(response);
        checkAbort(signal);
    }
    if (!response.ok && (response.status === 401 || response.status === 403)) {
        cancelUnreadResponseBody(response);
        checkAbort(signal);
        auth = await active.reauthorize(auth, signal);
        response = await fetchTranslate(body, auth, signal);
        if (signal?.aborted) {
            cancelUnreadResponseBody(response);
            checkAbort(signal);
        }
    }
    if (!response.ok) {
        cancelUnreadResponseBody(response);
        throw createHttpStatusError(response, '腾讯Hy翻译请求失败');
    }
    return readTranslateJson<unknown>(response, signal);
}

/** 单段文本翻译；空文本与同语言直接返回原文，不浪费匿名配额。 */
async function translateSingleText(
    text: string,
    sourceCode: string,
    targetCode: string,
    signal?: AbortSignal,
): Promise<string> {
    checkAbort(signal);
    if (!text.trim()) return text;
    const source = resolveSourceLanguage(sourceCode);
    const target = resolveTargetLanguage(targetCode);
    const sameLanguage = source === 'auto'
        ? shouldSkipTranslationForTarget(text, targetCode)
        : source === target;
    if (sameLanguage) return text;
    if (codePointLength(text) > MAX_ITEM_CODE_POINTS) {
        throw Object.assign(new Error(`腾讯Hy翻译文本超过单条上限 ${MAX_ITEM_CODE_POINTS} 个 Unicode 码点`), {statusCode: 413});
    }
    const payload = await postTranslateJson(
        {source_text: text, source_language: source, target_language: target, scene: SCENE, stream: false},
        signal,
    ) as SingleTranslateResponse | undefined;
    const translated = typeof payload?.translated_text === 'string' ? payload.translated_text : '';
    if (!translated.trim()) throw new Error('腾讯Hy翻译没有返回译文');
    return translated;
}

type BatchItem = {index: number; text: string};

/** 按条数与码点上限把待译条目切成批次；超过单条上限的条目明确拒绝。 */
function packBatchItems(items: readonly BatchItem[]): BatchItem[][] {
    const batches: BatchItem[][] = [];
    let current: BatchItem[] = [];
    let currentCodePoints = 0;
    const flush = () => {
        batches.push(current);
        current = [];
        currentCodePoints = 0;
    };
    for (const item of items) {
        const length = codePointLength(item.text);
        if (length > MAX_ITEM_CODE_POINTS) {
            throw Object.assign(new Error(`腾讯Hy翻译文本超过单条上限 ${MAX_ITEM_CODE_POINTS} 个 Unicode 码点`), {statusCode: 413});
        }
        if (current.length >= MAX_BATCH_ITEMS || currentCodePoints + length > MAX_BATCH_CODE_POINTS) flush();
        current.push(item);
        currentCodePoints += length;
    }
    flush();
    return batches;
}

/** 批量翻译一段文本列表；保持输入顺序，拒绝不完整结果，避免整批失败后放大请求量。 */
async function translateBatchTexts(
    texts: readonly string[],
    sourceCode: string,
    targetCode: string,
    signal?: AbortSignal,
): Promise<string[]> {
    const results: string[] = new Array(texts.length);
    // 语言校验先行，避免发出部分批次后才发现配置无效。
    const source = resolveSourceLanguage(sourceCode);
    const target = resolveTargetLanguage(targetCode);
    if (source !== 'auto' && source === target) return [...texts];
    const pending: BatchItem[] = [];
    for (let index = 0; index < texts.length; index += 1) {
        const text = texts[index]!;
        if (!text.trim() || (source === 'auto' && shouldSkipTranslationForTarget(text, targetCode))) {
            results[index] = text;
            continue;
        }
        pending.push({index, text});
    }
    if (!pending.length) return results;

    const translateOne = async (item: BatchItem): Promise<void> => {
        results[item.index] = await translateSingleText(item.text, sourceCode, targetCode, signal);
    };

    for (const batch of packBatchItems(pending)) {
        if (batch.length === 1) {
            await translateOne(batch[0]!);
            continue;
        }
        // 批量响应的 index 是条目在 source_text_list 中的位置，不是调用方数组的原始下标；
        // 这里按位置收集译文，再映射回原始下标写入结果。
        const payload = await postTranslateJson({
            source_language: source,
            target_language: target,
            scene: SCENE,
            style: BATCH_STYLE,
            stream: false,
            source_text_list: batch.map(item => item.text),
        }, signal) as BatchTranslateResponse | undefined;
        const rows = Array.isArray(payload?.results) ? payload.results : [];
        const translatedByPosition = new Map<number, string>();
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const {index, translated_text: translated} = row as {index?: unknown; translated_text?: unknown};
            if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < batch.length
                && typeof translated === 'string' && translated.trim()) {
                const previous = translatedByPosition.get(index);
                if (previous !== undefined && previous !== translated) {
                    throw Object.assign(new Error('腾讯Hy翻译批量响应编号冲突'), {
                        kind: 'response', statusCode: 502, retryable: false,
                    });
                }
                translatedByPosition.set(index, translated);
            }
        }
        if (translatedByPosition.size !== batch.length) {
            throw Object.assign(new Error('腾讯Hy翻译批量响应结果不完整'), {statusCode: 502});
        }
        for (let position = 0; position < batch.length; position += 1) {
            results[batch[position]!.index] = translatedByPosition.get(position)!;
        }
    }
    return results;
}

/** 独立服务读取冻结配置和语言覆盖；批量保持输入顺序并共用调用方取消信号。 */
export default async function hyTranslation(request: TranslationProviderRequest): Promise<string | string[]> {
    requireTranslationProviderConfig(request);
    const {sourceLanguage, targetLanguage} = getTranslationProviderLanguages(request);
    const source = sourceLanguage || 'auto';
    const target = targetLanguage || 'zh-Hans';
    if (typeof request.origin === 'string') return translateSingleText(request.origin, source, target, request.abortSignal);
    if (!Array.isArray(request.origin) || request.origin.some(text => typeof text !== 'string')) {
        throw Object.assign(new Error('腾讯Hy翻译仅支持文本输入'), {statusCode: 400});
    }
    return translateBatchTexts(request.origin, source, target, request.abortSignal);
}