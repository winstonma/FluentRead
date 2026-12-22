/**
 * @file tests/hyTranslation.test.ts
 * 文件职责：验证腾讯混元 Hy 网页翻译匿名接口的会话、语言映射、单段与批量协议和错误契约。
 * 主要内容：覆盖匿名登录与设备标识持久化、token 刷新与并发去重、401 重新授权重试、批量合批上限与响应校验、取消与限流冒泡，以及服务目录登记与凭据豁免。
 * 模块边界：使用共享 HTTP 端口注入响应并模拟 WXT 存储，不连接真实服务，不读取用户配置。
 */
import {withProviderSnapshot} from './helpers/providerSnapshot';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {getItem, setItem} = vi.hoisted(() => ({getItem: vi.fn(), setItem: vi.fn()}));
vi.mock('@wxt-dev/storage', () => ({storage: {getItem, setItem}}));
vi.mock('@/src/services/config/store', () => ({config: {from: 'auto', to: 'zh-Hans'}}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {id: 'test', getURL: (path: string) => path}}}));

import hyTranslation, {mapHyTranslationLanguage, resetHyTranslationSessionForTests} from '@/src/providers/translation/hy-translation';
import {createHyTranslationSession, HY_TRANSLATION_BASE_URL} from '@/src/providers/translation/hyTranslationSession';
import {hyTranslationDeviceIdStorage, HY_TRANSLATION_DEVICE_ID_STORAGE_KEY} from '@/src/platform/storage/hyTranslationDeviceStorage';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {options, services, servicesType} from '@/src/core/config/catalog';
import {DEFAULT_NATIVE_BATCH_TRANSLATION_ENABLED, isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {supportsNativeTranslationBatch} from '@/src/services/translation/capabilities';
import {getMissingCredentialMessage} from '@/src/core/config/validation';
import {translationProviderRegistry} from '@/src/providers/translation/registry';
import type {TranslationConfigSource} from '@/src/services/translation/types';

const LOGIN_URL = `${HY_TRANSLATION_BASE_URL}/api/login/anon`;
const TRANSLATE_URL = `${HY_TRANSLATION_BASE_URL}/api/v1/translate`;
const DEVICE_ID = 'b6c4e30c-9f2a-4d8e-a1b2-c3d4e5f60718';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const request = (origin: string | string[] = 'Hello', extra: Record<string, unknown> = {}) =>
    ({origin, sourceLanguage: 'en', targetLanguage: 'zh-Hans', ...extra});
const frozen = <T extends object>(message: T, source: Partial<TranslationConfigSource> = {}) =>
    withProviderSnapshot(message, {from: 'auto', to: 'zh-Hans', ...source});

const loginReply = (overrides: Record<string, unknown> = {}) =>
    Response.json({userId: 'user-1', token: 'token-1', maxAge: 0, isAnon: true, ...overrides});
const translateReply = (text: unknown = '你好') =>
    Response.json({id: 'r1', translated_text: text, detected_language: {code: 'en'}, is_sensitive: false});
const batchReply = (pairs: Array<[number, string]>) => Response.json({
    id: 'r1',
    results: pairs.map(([index, translated_text]) => ({index, source_length: 5, translated_length: 2, translated_text})),
    failed: [],
});

/** 按端点分流的 fetch：登录返回凭据，翻译返回固定响应；每个用例可覆盖任一端点。 */
function routeFetch(options: {login?: () => Response | Promise<Response>; translate?: (body: Record<string, unknown>, call: number) => Response | Promise<Response>} = {}) {
    let translateCalls = 0;
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url) === LOGIN_URL) return options.login ? options.login() : loginReply();
        expect(String(url)).toBe(TRANSLATE_URL);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        translateCalls += 1;
        return options.translate ? options.translate(body, translateCalls) : translateReply();
    });
    setRuntimeFetch(fetch);
    return {fetch, translateCalls: () => translateCalls};
}

function fakeStore(initial?: string) {
    const state = {value: initial as string | undefined, loads: 0, saves: [] as string[], failLoad: false, failSave: false};
    return {
        state,
        store: {
            load: async () => {
                state.loads += 1;
                if (state.failLoad) throw new Error('storage down');
                return state.value;
            },
            save: async (deviceId: string) => {
                state.saves.push(deviceId);
                if (state.failSave) throw new Error('storage full');
                state.value = deviceId;
            },
        },
    };
}

beforeEach(() => {
    resetHyTranslationSessionForTests();
    getItem.mockReset();
    setItem.mockReset();
    getItem.mockResolvedValue(undefined);
    setItem.mockResolvedValue(undefined);
});
afterEach(() => {
    setRuntimeFetch();
    vi.restoreAllMocks();
});

describe('腾讯Hy翻译匿名会话', () => {
    it('复用持久设备标识登录，凭据在有效期内只登录一次', async () => {
        const {state, store} = fakeStore(DEVICE_ID);
        const session = createHyTranslationSession({store});
        const {fetch} = routeFetch();

        const first = await session.authorize();
        expect(first).toMatchObject({userId: 'user-1', token: 'token-1'});
        expect(first.expiresAt).toBeUndefined();
        const second = await session.authorize();
        expect(second).toBe(first);
        expect(fetch).toHaveBeenCalledOnce();
        const [url, init] = fetch.mock.calls[0]!;
        expect(String(url)).toBe(LOGIN_URL);
        expect(JSON.parse(String(init?.body))).toEqual({deviceId: DEVICE_ID});
        expect(new Headers(init?.headers).get('x-source')).toBe('pc_plugin');
        expect(state.saves).toEqual([]);
    });

    it('没有或损坏的设备标识会生成新 UUID 并持久化', async () => {
        const missing = fakeStore();
        routeFetch();
        await createHyTranslationSession({store: missing.store}).authorize();
        expect(missing.state.saves).toHaveLength(1);
        expect(missing.state.saves[0]).toMatch(UUID_PATTERN);

        const corrupted = fakeStore('not-a-uuid');
        await createHyTranslationSession({store: corrupted.store}).authorize();
        expect(corrupted.state.saves).toHaveLength(1);
        expect(corrupted.state.saves[0]).toMatch(UUID_PATTERN);
    });

    it('读取异常时只在当前会话使用临时标识，不覆盖已有值', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {state, store} = fakeStore(DEVICE_ID);
        state.failLoad = true;
        const {fetch} = routeFetch();
        const session = createHyTranslationSession({store});
        const first = await session.authorize();
        await session.reauthorize(first);
        const ids = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).deviceId);
        expect(ids[0]).toMatch(UUID_PATTERN);
        expect(ids[0]).not.toBe(DEVICE_ID);
        expect(ids[1]).toBe(ids[0]);
        expect(state.saves).toEqual([]);
        expect(state.value).toBe(DEVICE_ID);
        state.failLoad = false;
        await createHyTranslationSession({store}).authorize();
        expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body)).deviceId).toBe(DEVICE_ID);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain('设备标识读取失败');
    });

    it('读取确认缺失但保存失败时仍能登录并告警', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const {state, store} = fakeStore();
        state.failSave = true;
        routeFetch();
        await expect(createHyTranslationSession({store}).authorize()).resolves.toMatchObject({token: 'token-1'});
        expect(state.saves).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain('设备标识保存失败');
    });

    it('服务端给出有效期时到期前主动重新登录', async () => {
        let now = 1_000_000;
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store, now: () => now});
        const {fetch} = routeFetch({login: () => loginReply({maxAge: 120})});

        const first = await session.authorize();
        expect(first.expiresAt).toBe(now + 120_000);
        // 刷新提前量为 60 秒：提前量窗口内复用缓存，进入窗口后重新登录。
        now += 30_000;
        await expect(session.authorize()).resolves.toBe(first);
        expect(fetch).toHaveBeenCalledOnce();
        now += 30_000;
        await session.authorize();
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('非法 maxAge 视为无有效期，仅依赖鉴权失败重试', async () => {
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        routeFetch({login: () => loginReply({maxAge: 'unbounded'})});
        await expect(session.authorize()).resolves.toMatchObject({expiresAt: undefined});

        resetHyTranslationSessionForTests();
        const negative = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        routeFetch({login: () => loginReply({maxAge: -5})});
        await expect(negative.authorize()).resolves.toMatchObject({expiresAt: undefined});
    });

    it('并发授权共享同一次登录请求', async () => {
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        let releaseLogin: (() => void) | undefined;
        routeFetch({login: () => new Promise<Response>((resolve) => {
            releaseLogin = () => resolve(loginReply());
        })});

        const first = session.authorize();
        const second = session.authorize();
        await new Promise(resolve => setTimeout(resolve, 0));
        releaseLogin?.();
        expect(await first).toMatchObject({token: 'token-1'});
        expect(await second).toMatchObject({token: 'token-1'});
    });

    it('登录失败不缓存结果，下次授权重新发起', async () => {
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        let fail = true;
        routeFetch({login: () => fail ? new Response(null, {status: 503}) : loginReply()});

        await expect(session.authorize()).rejects.toMatchObject({statusCode: 503, message: '腾讯Hy翻译匿名登录失败: 503'});
        fail = false;
        await expect(session.authorize()).resolves.toMatchObject({token: 'token-1'});
    });

    it('登录响应缺少凭据或不是 JSON 时明确报错', async () => {
        routeFetch({login: () => Response.json({userId: 'user-1'})});
        await expect(createHyTranslationSession({store: fakeStore(DEVICE_ID).store}).authorize())
            .rejects.toThrow('腾讯Hy翻译匿名登录返回格式异常');

        resetHyTranslationSessionForTests();
        routeFetch({login: () => Response.json({token: 'token-1'})});
        await expect(createHyTranslationSession({store: fakeStore(DEVICE_ID).store}).authorize())
            .rejects.toThrow('腾讯Hy翻译匿名登录返回格式异常');

        resetHyTranslationSessionForTests();
        routeFetch({login: () => new Response('private broken JSON')});
        await expect(createHyTranslationSession({store: fakeStore(DEVICE_ID).store}).authorize())
            .rejects.toThrow('腾讯Hy翻译匿名登录返回的不是有效 JSON');
    });

    it('未注入时钟时使用系统时间计算到期时刻', async () => {
        vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        routeFetch({login: () => loginReply({maxAge: 90})});
        await expect(session.authorize()).resolves.toMatchObject({expiresAt: 5_090_000});
    });

    it('reauthorize 仅丢弃仍为当前值的旧凭据', async () => {
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        let token = 'token-1';
        routeFetch({login: () => loginReply({token})});
        const stale = await session.authorize();
        token = 'token-2';
        await expect(session.reauthorize(stale)).resolves.toMatchObject({token: 'token-2'});
    });

    it('一个等待者取消时不取消共享登录或其他等待者', async () => {
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        let releaseLogin: (() => void) | undefined;
        const {fetch} = routeFetch({login: () => new Promise<Response>(resolve => {
            releaseLogin = () => resolve(loginReply());
        })});
        const firstController = new AbortController();
        const secondController = new AbortController();
        const reason = new Error('first caller cancelled');
        const first = session.authorize(firstController.signal);
        const second = session.authorize(secondController.signal);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        const loginSignal = fetch.mock.calls[0]![1]?.signal;
        expect(loginSignal).toBeDefined();
        expect(loginSignal).not.toBe(firstController.signal);
        firstController.abort(reason);
        await expect(first).rejects.toBe(reason);
        expect(loginSignal?.aborted).toBe(false);
        releaseLogin?.();
        await expect(second).resolves.toMatchObject({token: 'token-1'});
    });

    it('授权开始前取消或等待期间已取消时不交付登录结果', async () => {
        const alreadyAborted = new AbortController();
        const earlyReason = new Error('cancelled before authorize');
        alreadyAborted.abort(earlyReason);
        const earlyFetch = routeFetch();
        const earlySession = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        await expect(earlySession.authorize(alreadyAborted.signal)).rejects.toBe(earlyReason);
        expect(earlyFetch.fetch).not.toHaveBeenCalled();

        const duringLoad = new AbortController();
        const loadReason = new Error('cancelled during storage load');
        const session = createHyTranslationSession({store: {
            load: async () => {
                duringLoad.abort(loadReason);
                return DEVICE_ID;
            },
            save: async () => undefined,
        }});
        const {fetch} = routeFetch();
        await expect(session.authorize(duringLoad.signal)).rejects.toBe(loadReason);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    });

    it('登录请求有独立的超时 signal', async () => {
        const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
        const {fetch} = routeFetch();
        await session.authorize();
        const loginSignal = fetch.mock.calls[0]![1]?.signal;
        expect(loginSignal).toBeDefined();
        expect(loginSignal?.aborted).toBe(false);
    });

    it('共享匿名登录超时后向所有等待者明确失败', async () => {
        vi.useFakeTimers();
        try {
            const session = createHyTranslationSession({store: fakeStore(DEVICE_ID).store});
            const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {once: true});
            }));
            setRuntimeFetch(fetch);
            const authorization = session.authorize();
            const rejectedAuthorization = expect(authorization).rejects.toMatchObject({
                statusCode: 408,
                message: '腾讯Hy翻译匿名登录超时',
            });
            for (let turn = 0; turn < 10 && !fetch.mock.calls.length; turn += 1) await Promise.resolve();
            expect(fetch).toHaveBeenCalledOnce();
            const loginSignal = fetch.mock.calls[0]![1]?.signal;
            await vi.advanceTimersByTimeAsync(15_000);
            await rejectedAuthorization;
            expect(loginSignal?.aborted).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('设备标识存储端口归一缺失键并委托写入', async () => {
        getItem.mockResolvedValue(null);
        await expect(hyTranslationDeviceIdStorage.load()).resolves.toBeUndefined();
        expect(getItem).toHaveBeenCalledWith(HY_TRANSLATION_DEVICE_ID_STORAGE_KEY);
        getItem.mockResolvedValue(DEVICE_ID);
        await expect(hyTranslationDeviceIdStorage.load()).resolves.toBe(DEVICE_ID);
        await hyTranslationDeviceIdStorage.save(DEVICE_ID);
        expect(setItem).toHaveBeenCalledWith(HY_TRANSLATION_DEVICE_ID_STORAGE_KEY, DEVICE_ID);
    });
});

describe('腾讯Hy翻译服务目录', () => {
    it('归属机器翻译、无需密钥并可保存为默认服务', () => {
        expect(options.services.find(item => item.value === services.hyTranslation)?.label).toBe('腾讯Hy翻译');
        expect(servicesType.isMachine(services.hyTranslation)).toBe(true);
        expect(servicesType.isAI(services.hyTranslation)).toBe(false);
        expect(servicesType.isUseToken(services.hyTranslation)).toBe(false);
        expect(servicesType.isUseModel(services.hyTranslation)).toBe(false);
        expect(normalizeConfig({...new Config(), service: services.hyTranslation}).service).toBe(services.hyTranslation);
        expect(getMissingCredentialMessage(services.hyTranslation, new Config())).toBeNull();
        expect(translationProviderRegistry[services.hyTranslation]).toBeTypeOf('function');
    });

    it('登记为原生批量协议服务，全文翻译自动合批且默认开启、可显式关闭', () => {
        expect(supportsNativeTranslationBatch(services.hyTranslation)).toBe(true);
        expect(DEFAULT_NATIVE_BATCH_TRANSLATION_ENABLED.hyTranslation).toBe(true);
        expect(new Config().nativeBatchTranslationEnabled.hyTranslation).toBe(true);
        expect(isNativeTranslationBatchEnabled(services.hyTranslation, {[services.hyTranslation]: false})).toBe(false);
    });

    it('语言映射只接受登记代码，繁体目标使用线上实际接受的 zh-TW', () => {
        expect(mapHyTranslationLanguage('zh-Hans')).toBe('zh');
        expect(mapHyTranslationLanguage('zh-Hant')).toBe('zh-TW');
        expect(mapHyTranslationLanguage('en')).toBe('en');
        expect(mapHyTranslationLanguage('fil')).toBe('fil');
        expect(mapHyTranslationLanguage('sk')).toBeUndefined();
        expect(mapHyTranslationLanguage('constructor')).toBeUndefined();
    });
});

describe('腾讯Hy翻译单段请求', () => {
    it('先匿名登录再携带凭据请求，固定场景与流式参数', async () => {
        const {fetch} = routeFetch();
        const result = await hyTranslation(frozen(request('Hello')));
        expect(result).toBe('你好');
        expect(fetch).toHaveBeenCalledTimes(2);
        const [url, init] = fetch.mock.calls[1]!;
        expect(String(url)).toBe(TRANSLATE_URL);
        const headers = new Headers(init?.headers);
        expect(headers.get('x-source')).toBe('pc_plugin');
        expect(headers.get('x-id')).toBe('user-1');
        expect(headers.get('x-token')).toBe('token-1');
        expect(headers.get('content-type')).toContain('application/json');
        expect(JSON.parse(String(init?.body))).toEqual({
            source_text: 'Hello', source_language: 'en', target_language: 'zh', scene: 'web_auto', stream: false,
        });
    });

    it('繁体目标映射为 zh-TW，配置语言别名归一后同样生效', async () => {
        const {fetch} = routeFetch();
        await hyTranslation(frozen(request('Hello', {targetLanguage: 'zh-Hant'})));
        expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body)).target_language).toBe('zh-TW');

        resetHyTranslationSessionForTests();
        const alias = routeFetch();
        await hyTranslation(frozen(request('Hello', {sourceLanguage: 'zh-CN', targetLanguage: 'zh-TW'}), {from: '', to: ''}));
        expect(JSON.parse(String(alias.fetch.mock.calls[1]![1]?.body))).toMatchObject({source_language: 'zh', target_language: 'zh-TW'});
    });

    it('空配置语言回退 auto 源与简中目标', async () => {
        const {fetch} = routeFetch();
        await hyTranslation(frozen({origin: 'Hello'}, {from: '', to: ''}));
        expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toMatchObject({source_language: 'auto', target_language: 'zh'});
    });

    it('不支持的源语言、目标语言与 auto 目标报 400 且不发起请求', async () => {
        const {fetch} = routeFetch();
        await expect(hyTranslation(frozen(request('Hello', {targetLanguage: 'sk'})))).rejects.toMatchObject({statusCode: 400});
        await expect(hyTranslation(frozen(request('Hello', {sourceLanguage: 'sk'})))).rejects.toMatchObject({statusCode: 400});
        await expect(hyTranslation(frozen(request('Hello', {targetLanguage: 'auto'})))).rejects.toThrow('不支持该目标语言');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('同语言、纯空白与 auto 源的同语种文本不联网', async () => {
        const {fetch} = routeFetch();
        expect(await hyTranslation(frozen(request('Hello', {targetLanguage: 'en'})))).toBe('Hello');
        expect(await hyTranslation(frozen(request(' \r\n\t')))).toBe(' \r\n\t');
        expect(await hyTranslation(frozen(request('你好世界，这是一个测试。', {sourceLanguage: 'auto'})))).toBe('你好世界，这是一个测试。');
        expect(fetch).not.toHaveBeenCalled();
    });

    it('HTTP 错误保留状态码并取消未读正文，不回显响应内容', async () => {
        const cancel = vi.fn(() => new Promise<void>(() => undefined));
        routeFetch({translate: () => new Response(new ReadableStream<Uint8Array>({cancel}), {status: 503})});
        await expect(hyTranslation(frozen(request()))).rejects.toMatchObject({statusCode: 503, message: '腾讯Hy翻译请求失败: 503'});
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('200 响应携带错误信封时只回显安全错误码', async () => {
        routeFetch({translate: () => Response.json({error: {code: '999', message: 'private detail'}})});
        await expect(hyTranslation(frozen(request()))).rejects.toThrow('腾讯Hy翻译错误（错误码 999）');

        resetHyTranslationSessionForTests();
        routeFetch({translate: () => Response.json({error: 'not-an-object'})});
        await expect(hyTranslation(frozen(request()))).rejects.toThrow('腾讯Hy翻译错误');
    });

    it('成功响应中 error 为 null 时仍接受译文', async () => {
        routeFetch({translate: () => Response.json({error: null, translated_text: '你好'})});
        await expect(hyTranslation(frozen(request()))).resolves.toBe('你好');
    });

    it('无效 JSON 与空译文分别报错', async () => {
        routeFetch({translate: () => new Response('private broken JSON')});
        await expect(hyTranslation(frozen(request()))).rejects.toThrow('腾讯Hy翻译返回的不是有效 JSON');

        resetHyTranslationSessionForTests();
        routeFetch({translate: () => translateReply('   ')});
        await expect(hyTranslation(frozen(request()))).rejects.toThrow('腾讯Hy翻译没有返回译文');

        resetHyTranslationSessionForTests();
        routeFetch({translate: () => Response.json({id: 'r1'})});
        await expect(hyTranslation(frozen(request()))).rejects.toThrow('腾讯Hy翻译没有返回译文');
    });

    it('401 时重新匿名登录并用新凭据重试一次', async () => {
        let logins = 0;
        const cancel = vi.fn(() => new Promise<void>(() => undefined));
        const {fetch} = routeFetch({
            login: () => {logins += 1; return loginReply({token: `token-${logins}`});},
            translate: (_body, call) => call === 1
                ? new Response(new ReadableStream<Uint8Array>({cancel}), {status: 401})
                : translateReply(),
        });
        await expect(hyTranslation(frozen(request()))).resolves.toBe('你好');
        // 登录、401、重新登录、重试成功共四次请求。
        expect(fetch).toHaveBeenCalledTimes(4);
        expect(cancel).toHaveBeenCalledOnce();
        const retryHeaders = new Headers(fetch.mock.calls[3]![1]?.headers);
        expect(retryHeaders.get('x-token')).toBe('token-2');
    });

    it('重试 fetch 返回时若调用方已取消则丢弃响应并保留取消原因', async () => {
        const controller = new AbortController();
        const reason = new Error('cancelled during retry');
        const cancel = vi.fn(() => Promise.resolve());
        const {fetch} = routeFetch({translate: (_body, call) => {
            if (call === 1) return new Response(null, {status: 401});
            controller.abort(reason);
            return new Response(new ReadableStream<Uint8Array>({cancel}), {status: 200});
        }});
        await expect(hyTranslation(frozen(request('Hello', {abortSignal: controller.signal})))).rejects.toBe(reason);
        expect(cancel).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('重新授权后仍 401 时抛出鉴权错误', async () => {
        const {fetch} = routeFetch({translate: () => new Response(null, {status: 401})});
        await expect(hyTranslation(frozen(request()))).rejects.toMatchObject({statusCode: 401});
        // 登录、401、重新登录、重试仍 401 共四次请求。
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('迟到的旧 token 401 不会丢弃已刷新的凭据', async () => {
        let logins = 0;
        const pendingResponses: Array<(response: Response) => void> = [];
        const {fetch} = routeFetch({
            login: () => {
                logins += 1;
                return loginReply({token: `token-${logins}`});
            },
            translate: (_body, call) => call <= 2
                ? new Promise<Response>(resolve => pendingResponses.push(resolve))
                : translateReply(),
        });
        const first = hyTranslation(frozen(request('First')));
        const second = hyTranslation(frozen(request('Second')));
        await vi.waitFor(() => expect(pendingResponses).toHaveLength(2));

        pendingResponses[0]!(new Response(null, {status: 401}));
        await expect(first).resolves.toBe('你好');
        pendingResponses[1]!(new Response(null, {status: 401}));
        await expect(second).resolves.toBe('你好');

        expect(logins).toBe(2);
        expect(fetch).toHaveBeenCalledTimes(6);
        expect(new Headers(fetch.mock.calls[4]![1]?.headers).get('x-token')).toBe('token-2');
        expect(new Headers(fetch.mock.calls[5]![1]?.headers).get('x-token')).toBe('token-2');
    });

    it('开始前取消直接拒绝，不发起任何请求', async () => {
        const {fetch} = routeFetch();
        const controller = new AbortController();
        const reason = new Error('cancelled');
        controller.abort(reason);
        await expect(hyTranslation(frozen(request('Hello', {abortSignal: controller.signal})))).rejects.toBe(reason);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('缺少配置快照时明确失败', async () => {
        routeFetch();
        await expect(hyTranslation({origin: 'Hello'} as never)).rejects.toMatchObject({code: 'TRANSLATION_PROVIDER_CONFIG_REQUIRED'});
    });

    it('非文本输入报 400', async () => {
        const {fetch} = routeFetch();
        await expect(hyTranslation(frozen({...request(), origin: 42 as any}))).rejects.toMatchObject({statusCode: 400});
        await expect(hyTranslation(frozen({...request(), origin: [42] as any}))).rejects.toMatchObject({statusCode: 400});
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe('腾讯Hy翻译批量请求', () => {
    it('合批为一次请求并按 index 恢复输入顺序', async () => {
        const {fetch, translateCalls} = routeFetch({
            translate: () => batchReply([[2, '世界'], [0, '你好'], [1, '中间']]),
        });
        const result = await hyTranslation(frozen(request(['Hello', 'middle', 'World'])));
        expect(result).toEqual(['你好', '中间', '世界']);
        expect(translateCalls()).toBe(1);
        const batchBody = JSON.parse(String(fetch.mock.calls[1]![1]?.body));
        expect(batchBody).toMatchObject({
            source_language: 'en', target_language: 'zh', scene: 'web_auto', style: 'default', stream: false,
            source_text_list: ['Hello', 'middle', 'World'],
        });
    });

    it('超过条数与批次码点上限时拆分批次', async () => {
        const bodies: Array<Record<string, unknown>> = [];
        routeFetch({translate: body => {
            bodies.push(body);
            if (body.source_text_list) return batchReply((body.source_text_list as string[]).map((_, index) => [index, '译'] as [number, string]));
            return translateReply('译');
        }});
        const many = Array.from({length: 35}, (_, index) => `item-${index}`);
        await hyTranslation(frozen(request(many)));
        expect(bodies).toHaveLength(2);
        expect(bodies[0]!.source_text_list).toHaveLength(30);
        expect(bodies[1]!.source_text_list).toHaveLength(5);

        resetHyTranslationSessionForTests();
        const splitBodies: Array<Record<string, unknown>> = [];
        routeFetch({translate: body => {
            splitBodies.push(body);
            if (body.source_text_list) return batchReply((body.source_text_list as string[]).map((_, index) => [index, '译'] as [number, string]));
            return translateReply('译');
        }});
        const long = 'x'.repeat(5_001);
        await expect(hyTranslation(frozen(request(['short-one', long, 'short-two'])))).rejects.toMatchObject({statusCode: 413});
        expect(splitBodies).toHaveLength(0);

        resetHyTranslationSessionForTests();
        const heavyBodies: Array<Record<string, unknown>> = [];
        routeFetch({translate: body => {
            heavyBodies.push(body);
            if (body.source_text_list) return batchReply((body.source_text_list as string[]).map((_, index) => [index, '译'] as [number, string]));
            return translateReply('译');
        }});
        await hyTranslation(frozen(request(['a'.repeat(4_000), 'b'.repeat(4_000), 'c'.repeat(4_000)])));
        // 前两批合计 8000 码点合为一批，第三批因超出 10000 码点单独成批并走单段接口。
        expect(heavyBodies).toHaveLength(2);
        expect(heavyBodies[0]!.source_text_list).toHaveLength(2);
        expect(heavyBodies[1]).toMatchObject({source_text: 'c'.repeat(4_000)});

        resetHyTranslationSessionForTests();
        const {fetch: oversizedFetch} = routeFetch();
        await expect(hyTranslation(frozen(request(['z'.repeat(5_001)])))).rejects.toMatchObject({statusCode: 413});
        expect(oversizedFetch).not.toHaveBeenCalled();
    });

    it('单段输入超过 5000 个 Unicode 码点时明确拒绝', async () => {
        const {fetch} = routeFetch();
        await expect(hyTranslation(frozen(request('😀'.repeat(5_001))))).rejects.toMatchObject({statusCode: 413});
        expect(fetch).not.toHaveBeenCalled();
    });

    it('完整索引中混入冲突译文时拒绝整批，不覆盖也不逐条补发', async () => {
        const {translateCalls} = routeFetch({translate: () => batchReply([[0, '甲'], [1, '乙'], [0, '冲突']])});
        await expect(hyTranslation(frozen(request(['Hello', 'World'])))).rejects.toMatchObject({
            kind: 'response', statusCode: 502, retryable: false, message: '腾讯Hy翻译批量响应编号冲突',
        });
        expect(translateCalls()).toBe(1);
    });

    it('允许乱序和内容相同的重复结果，按原文顺序回填', async () => {
        routeFetch({translate: () => batchReply([[1, '乙'], [0, '甲'], [1, '乙']])});
        await expect(hyTranslation(frozen(request(['Hello', 'World'])))).resolves.toEqual(['甲', '乙']);
    });

    it('批量响应有缺条目或无效行时明确失败且不逐条放大请求', async () => {
        const {fetch} = routeFetch({translate: (body, call) => {
            if (call === 1) return Response.json({id: 'r1', results: [
                {index: 0, translated_text: '你好'},
                null,
                {index: 'x', translated_text: '错误索引'},
                {index: 2, translated_text: '  '},
            ], failed: []});
            return translateReply(`单段${String(body.source_text ?? '').length}`);
        }});
        await expect(hyTranslation(frozen(request(['Hello', 'middle', 'World'])))).rejects.toMatchObject({statusCode: 502});
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('整批请求失败时不逐条放大请求', async () => {
        const {fetch} = routeFetch({translate: (_body, call) => {
            if (call === 1) return new Response(null, {status: 500});
            return translateReply(`单段${call}`);
        }});
        await expect(hyTranslation(frozen(request(['Hello', 'World'])))).rejects.toMatchObject({statusCode: 500});
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('批量响应缺少 results 数组时明确失败且不补发单段请求', async () => {
        const {fetch} = routeFetch({translate: (_body, call) => call === 1 ? Response.json({id: 'r1'}) : translateReply(`单段${call}`)});
        await expect(hyTranslation(frozen(request(['Hello', 'World'])))).rejects.toMatchObject({statusCode: 502});
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('限流与重新授权后仍鉴权失败时不退化为逐条翻译', async () => {
        const limited = routeFetch({translate: () => new Response(null, {status: 429})});
        await expect(hyTranslation(frozen(request(['Hello', 'World'])))).rejects.toMatchObject({statusCode: 429});
        expect(limited.fetch).toHaveBeenCalledTimes(2);

        resetHyTranslationSessionForTests();
        const unauthorized = routeFetch({translate: () => new Response(null, {status: 401})});
        await expect(hyTranslation(frozen(request(['Hello', 'World'])))).rejects.toMatchObject({statusCode: 401});
        // 登录、批量 401、重新登录、重试仍 401；鉴权失败不退化为逐条翻译。
        expect(unauthorized.fetch).toHaveBeenCalledTimes(4);
    });

    it('批量中途取消时停止余下请求并保留取消原因', async () => {
        const controller = new AbortController();
        const reason = new Error('cancelled mid-batch');
        routeFetch({translate: () => {
            controller.abort(reason);
            return new Response(null, {status: 500});
        }});
        await expect(hyTranslation(frozen(request(['Hello', 'World'], {abortSignal: controller.signal})))).rejects.toBe(reason);
    });

    it('同语言批量与全部可跳过文本直接返回，不发起请求', async () => {
        const sameLanguage = routeFetch();
        expect(await hyTranslation(frozen(request(['Hello', 'World'], {targetLanguage: 'en'})))).toEqual(['Hello', 'World']);
        expect(sameLanguage.fetch).not.toHaveBeenCalled();

        resetHyTranslationSessionForTests();
        const skippable = routeFetch();
        const texts = ['你好世界，这是第一段。', '这是第二段中文。'];
        expect(await hyTranslation(frozen(request(texts, {sourceLanguage: 'auto'})))).toEqual(texts);
        expect(skippable.fetch).not.toHaveBeenCalled();
    });

    it('显式源语言时不因目标语言检测而跳过批量文本', async () => {
        const {fetch} = routeFetch({translate: body => batchReply(
            (body.source_text_list as string[]).map((_, index) => [index, 'translated'] as [number, string]),
        )});
        await expect(hyTranslation(frozen(request(['漢字', 'Hello'], {sourceLanguage: 'ja'}))))
            .resolves.toEqual(['translated', 'translated']);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body)).source_text_list).toEqual(['漢字', 'Hello']);
    });

    it('批量中的空白条目原样保留，其余正常合批', async () => {
        const {fetch} = routeFetch({translate: body => batchReply(
            (body.source_text_list as string[]).map((_, index) => [index, '译'] as [number, string]),
        )});
        const result = await hyTranslation(frozen(request(['Hello', '  ', 'World'])));
        expect(result).toEqual(['译', '  ', '译']);
        const batchBody = JSON.parse(String(fetch.mock.calls[1]![1]?.body));
        expect(batchBody.source_text_list).toEqual(['Hello', 'World']);
    });
});