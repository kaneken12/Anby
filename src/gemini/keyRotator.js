import { GoogleGenAI } from '@google/genai';
import { createLogger, maskSecret } from '../utils/logger.js';

const log = createLogger('key-rotator');

/**
 * Classifie une erreur retournée par l'API Gemini afin d'appliquer
 * la bonne stratégie de cooldown/rotation.
 */
export function classifyGeminiError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status ?? null;
  const rawMessage = String(err?.message || err || '');
  const lower = rawMessage.toLowerCase();

  let retryAfterMs = null;
  const retrySecMatch = rawMessage.match(/retry(?:\s+in|\s+after)?\s*:?\s*(\d+(?:\.\d+)?)\s*s/i);
  if (retrySecMatch) {
    retryAfterMs = Math.ceil(Number.parseFloat(retrySecMatch[1]) * 1000) + 1000;
  }

  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota') ||
    lower.includes('too many requests')
  ) {
    return { type: 'rate_limit', retryAfterMs };
  }

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated')
  ) {
    return { type: 'auth_invalid', retryAfterMs: null };
  }

  if (
    status === 400 ||
    lower.includes('invalid_argument') ||
    lower.includes('safety') ||
    lower.includes('blocked')
  ) {
    return { type: 'bad_request', retryAfterMs: null };
  }

  return { type: 'transient', retryAfterMs };
}

/**
 * Gestionnaire de rotation circulaire (round-robin) avec bascule automatique
 * et mise en cooldown pour un pool de clés API Gemini.
 */
export class GeminiKeyRotator {
  constructor(apiKeys, options = {}) {
    const cleanKeys = [...new Set((apiKeys || []).map((k) => String(k || '').trim()).filter(Boolean))];
    if (cleanKeys.length === 0) {
      throw new Error(`Aucune clé API Gemini valide n’a été fournie (${options.poolName || 'pool'}).`);
    }

    this.poolName = options.poolName || 'gemini';
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? 65_000;
    this.errorCooldownMs = options.errorCooldownMs ?? 15_000;
    this.invalidCooldownMs = options.invalidCooldownMs ?? 3_600_000;
    this.clientFactory = options.clientFactory ?? ((apiKey) => new GoogleGenAI({ apiKey }));
    this.nowFn = options.nowFn ?? (() => Date.now());

    this.slots = cleanKeys.map((apiKey, idx) => ({
      index: idx + 1,
      apiKey,
      masked: maskSecret(apiKey),
      client: null,
      cooldownUntil: 0,
      requests: 0,
      successes: 0,
      errors: 0,
      rateLimits: 0,
      consecutiveErrors: 0,
      lastStatus: 'ready',
      lastError: null,
      lastUsedAt: 0,
    }));

    this.cursor = 0;
  }

  get size() {
    return this.slots.length;
  }

  _getClient(slot) {
    if (!slot.client) {
      slot.client = this.clientFactory(slot.apiKey);
    }
    return slot.client;
  }

  _pickCandidates(now) {
    const ordered = [];
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[(this.cursor + i) % this.slots.length];
      if (slot.cooldownUntil <= now) {
        ordered.push(slot);
      }
    }
    return ordered;
  }

  async execute(fn, { label = 'gemini-call' } = {}) {
    const now = this.nowFn();
    const candidates = this._pickCandidates(now);

    if (candidates.length === 0) {
      const soonest = Math.min(...this.slots.map((s) => s.cooldownUntil));
      const waitSec = Math.max(1, Math.ceil((soonest - now) / 1000));
      const err = new Error(
        `Toutes les clés API Gemini [${this.poolName}] (${this.slots.length}) sont en cooldown. Prochaine disponibilité dans ~${waitSec}s.`
      );
      err.code = 'ALL_KEYS_EXHAUSTED';
      err.pool = this.poolName;
      err.retryAfterSec = waitSec;
      throw err;
    }

    let lastErr = null;

    for (const slot of candidates) {
      this.cursor = slot.index % this.slots.length;
      slot.requests += 1;
      slot.lastUsedAt = this.nowFn();

      try {
        const result = await fn(this._getClient(slot), slot);
        slot.successes += 1;
        slot.consecutiveErrors = 0;
        slot.lastStatus = 'ok';
        slot.lastError = null;
        return result;
      } catch (err) {
        lastErr = err;
        slot.errors += 1;
        slot.consecutiveErrors += 1;
        const { type, retryAfterMs } = classifyGeminiError(err);
        slot.lastError = String(err?.message || err).slice(0, 140);

        if (type === 'bad_request') {
          slot.lastStatus = 'ok';
          throw err;
        }

        const attemptTime = this.nowFn();

        if (type === 'rate_limit') {
          slot.rateLimits += 1;
          const delay = retryAfterMs ?? this.rateLimitCooldownMs;
          slot.cooldownUntil = attemptTime + delay;
          slot.lastStatus = 'rate_limited';
          log.warn(
            `[${this.poolName}:${label}] Clé #${slot.index} (${slot.masked}) saturée (429/quota) -> cooldown ${Math.round(delay / 1000)}s. Rotation...`
          );
          continue;
        }

        if (type === 'auth_invalid') {
          slot.cooldownUntil = attemptTime + this.invalidCooldownMs;
          slot.lastStatus = 'invalid';
          log.error(
            `[${this.poolName}:${label}] Clé #${slot.index} (${slot.masked}) invalide (401/403) -> quarantaine ${Math.round(this.invalidCooldownMs / 60000)}min. Rotation...`
          );
          continue;
        }

        const backoff = Math.min(
          this.errorCooldownMs * Math.pow(2, Math.min(slot.consecutiveErrors - 1, 3)),
          120_000
        );
        slot.cooldownUntil = attemptTime + backoff;
        slot.lastStatus = 'error';
        log.warn(
          `[${this.poolName}:${label}] Clé #${slot.index} (${slot.masked}) erreur temporaire (${slot.lastError}) -> cooldown ${Math.round(backoff / 1000)}s. Rotation...`
        );
      }
    }

    const finalErr = new Error(
      `Échec [${this.poolName}] après rotation sur ${candidates.length} clé(s) Gemini. Dernière erreur: ${lastErr?.message || lastErr}`
    );
    finalErr.cause = lastErr;
    finalErr.code = 'ROTATION_EXHAUSTED';
    finalErr.pool = this.poolName;
    throw finalErr;
  }

  getStatus() {
    const now = this.nowFn();
    return this.slots.map((slot) => {
      const remainingSec = slot.cooldownUntil > now ? Math.ceil((slot.cooldownUntil - now) / 1000) : 0;
      return {
        index: slot.index,
        masked: slot.masked,
        status: remainingSec > 0 ? slot.lastStatus : 'ready',
        cooldownRemainingSec: remainingSec,
        requests: slot.requests,
        successes: slot.successes,
        errors: slot.errors,
        rateLimits: slot.rateLimits,
        lastError: slot.lastError,
      };
    });
  }
}

/**
 * Répartit proprement 10 clés API Gemini en 2 pools strictement isolés :
 *  - 5 clés dédiées uniquement aux conversations (chatKeys)
 *  - 5 clés dédiées uniquement à l'apprentissage (learnKeys)
 */
export function buildDualGeminiPools({ chatKeys = [], learnKeys = [], allKeys = [] } = {}) {
  const clean = (arr) => [...new Set((arr || []).map((k) => String(k || '').trim()).filter(Boolean))];
  const explicitChat = clean(chatKeys);
  const explicitLearn = clean(learnKeys);
  const fallbackAll = clean(allKeys);

  let finalChat = explicitChat.slice(0, 5);
  let finalLearn = explicitLearn.filter((k) => !finalChat.includes(k)).slice(0, 5);

  // Complète depuis le pool global (GEMINI_API_KEY_1..10 ou GEMINI_API_KEYS) sans chevauchement
  const used = new Set([...finalChat, ...finalLearn]);
  for (const k of fallbackAll) {
    if (used.has(k)) continue;
    if (finalChat.length < 5) {
      finalChat.push(k);
      used.add(k);
    } else if (finalLearn.length < 5) {
      finalLearn.push(k);
      used.add(k);
    }
  }

  // Filet de sécurité si moins de 6 clés au total sont fournies en dev : réutilise pour ne pas bloquer l'apprentissage
  if (finalLearn.length === 0 && finalChat.length > 0) {
    finalLearn = [...finalChat];
  }
  if (finalChat.length === 0 && finalLearn.length > 0) {
    finalChat = [...finalLearn];
  }

  return {
    chatKeys: finalChat,
    learnKeys: finalLearn,
    strictlySeparated:
      finalChat.length > 0 &&
      finalLearn.length > 0 &&
      finalChat.every((k) => !finalLearn.includes(k)),
  };
}
