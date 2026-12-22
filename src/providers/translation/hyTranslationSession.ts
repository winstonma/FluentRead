/**
 * @file src/providers/translation/hyTranslationSession.ts
 * 文件职责：管理腾讯混元 Hy 网页翻译的匿名会话，复用持久设备标识完成匿名登录并缓存短时效 token。
 * 主要内容：导出 HY_TRANSLATION_BASE_URL、HyTranslationAuth、HyTranslationSession 与 createHyTranslationSession；登录响应校验 userId/token，token 到期前主动刷新，并发请求共享同一次登录。
 * 模块边界：只负责设备标识与匿名登录凭据的获取和缓存，不发起翻译请求、不读写用户配置；存储不可用时退化为临时身份并告警，不阻断翻译。
 */

import {hyTranslationDeviceIdStorage, type HyTranslationDeviceIdStore} from '@/src/platform/storage/hyTranslationDeviceStorage';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {abortErrorFromSignal, cancelUnreadResponseBody, createRuntimeAbortContext, runtimeFetch} from '@/src/platform/http/runtime';

/** 腾讯混元 Hy 网页翻译接口基地址，与官方 Chrome 扩展使用同一匿名端点。 */
export const HY_TRANSLATION_BASE_URL = 'https://translate.hunyuan.tencent.com';

const ANON_LOGIN_PATH = '/api/login/anon';
const X_SOURCE = 'pc_plugin';
/** token 到期前提前刷新的时间窗，避免翻译请求落在过期边界上。 */
const TOKEN_REFRESH_LEAD_MS = 60_000;
const LOGIN_TIMEOUT_MS = 15_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** 一次匿名登录得到的调用凭据；expiresAt 缺省表示服务端未给出有效期，仅依赖 401 重新授权。 */
export interface HyTranslationAuth {
    userId: string;
    token: string;
    expiresAt?: number;
}

export interface HyTranslationSession {
    /** 返回仍然有效的凭据；缺失或临期时自动登录，并发调用共享同一次登录请求。 */
    authorize(signal?: AbortSignal): Promise<HyTranslationAuth>;
    /** 丢弃当前凭据并强制重新匿名登录，用于翻译请求收到鉴权失败后的重试。 */
    reauthorize(stale: HyTranslationAuth, signal?: AbortSignal): Promise<HyTranslationAuth>;
}

type AnonLoginResponse = {userId?: unknown; token?: unknown; maxAge?: unknown};

function isUuid(value: string): boolean {
    return UUID_PATTERN.test(value);
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortErrorFromSignal(signal));
    return new Promise<T>((resolve, reject) => {
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        const onAbort = () => {
            cleanup();
            reject(abortErrorFromSignal(signal));
        };
        signal.addEventListener('abort', onAbort, {once: true});
        promise.then(
            value => {
                cleanup();
                resolve(value);
            },
            error => {
                cleanup();
                reject(error);
            },
        );
    });
}

export function createHyTranslationSession(
    options: {store?: HyTranslationDeviceIdStore; now?: () => number} = {},
): HyTranslationSession {
    const store = options.store ?? hyTranslationDeviceIdStorage;
    const now = options.now ?? (() => Date.now());
    let deviceIdPromise: Promise<string> | undefined;
    let auth: HyTranslationAuth | undefined;
    let pendingLogin: Promise<HyTranslationAuth> | undefined;

    async function loadDeviceId(): Promise<string> {
        let stored: string | undefined;
        try {
            stored = await store.load();
        } catch (error) {
            // 读取异常不能证明旧值不存在。只在当前会话复用临时标识。
            console.warn('[FluentRead] Hy 翻译设备标识读取失败，将生成临时身份', error);
            return crypto.randomUUID();
        }
        if (typeof stored === 'string' && isUuid(stored)) return stored;
        const deviceId = crypto.randomUUID();
        try {
            await store.save(deviceId);
        } catch (error) {
            console.warn('[FluentRead] Hy 翻译设备标识保存失败，本次使用临时身份', error);
        }
        return deviceId;
    }

    function ensureDeviceId(): Promise<string> {
        deviceIdPromise ??= loadDeviceId();
        return deviceIdPromise;
    }

    async function login(signal?: AbortSignal): Promise<HyTranslationAuth> {
        const deviceId = await ensureDeviceId();
        const response = await runtimeFetch(`${HY_TRANSLATION_BASE_URL}${ANON_LOGIN_PATH}`, {
            method: 'POST',
            headers: {'content-type': 'application/json', accept: 'application/json', 'x-source': X_SOURCE},
            body: JSON.stringify({deviceId}),
            signal,
        });
        if (!response.ok) {
            cancelUnreadResponseBody(response);
            throw createHttpStatusError(response, '腾讯Hy翻译匿名登录失败');
        }
        const payload = await readJsonResponse<AnonLoginResponse>(response, '腾讯Hy翻译匿名登录返回的不是有效 JSON', signal);
        const userId = typeof payload?.userId === 'string' ? payload.userId.trim() : '';
        const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
        if (!userId || !token) throw new Error('腾讯Hy翻译匿名登录返回格式异常');
        const maxAgeSeconds = typeof payload?.maxAge === 'number' && Number.isFinite(payload.maxAge) ? payload.maxAge : undefined;
        return {
            userId,
            token,
            expiresAt: maxAgeSeconds !== undefined && maxAgeSeconds > 0 ? now() + maxAgeSeconds * 1000 : undefined,
        };
    }

    function isFresh(current: HyTranslationAuth | undefined): current is HyTranslationAuth {
        if (!current) return false;
        return current.expiresAt === undefined || now() < current.expiresAt - TOKEN_REFRESH_LEAD_MS;
    }

    async function authorize(signal?: AbortSignal): Promise<HyTranslationAuth> {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        if (isFresh(auth)) return auth;
        if (!pendingLogin) {
            const timeout = createRuntimeAbortContext(LOGIN_TIMEOUT_MS);
            pendingLogin = waitWithSignal(login(timeout.signal), timeout.signal)
                .catch(error => {
                    if (timeout.didTimeout()) {
                        throw Object.assign(new Error('腾讯Hy翻译匿名登录超时'), {statusCode: 408});
                    }
                    throw error;
                })
                .then(next => {
                    auth = next;
                    return next;
                })
                .finally(() => {
                    timeout.cleanup();
                    pendingLogin = undefined;
                });
        }
        return waitWithSignal(pendingLogin, signal);
    }

    async function reauthorize(stale: HyTranslationAuth, signal?: AbortSignal): Promise<HyTranslationAuth> {
        if (auth === stale) auth = undefined;
        return authorize(signal);
    }

    return {authorize, reauthorize};
}