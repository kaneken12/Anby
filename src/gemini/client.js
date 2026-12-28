import { createLogger } from '../utils/logger.js';

const log = createLogger('gemini-client');

/**
 * Client Gemini construit au-dessus de DEUX rotateurs distincts :
 *  - chatRotator (5 clés dédiées uniquement aux conversations)
 *  - learnerRotator (5 clés dédiées uniquement à l'apprentissage & compression mémoire)
 */
export class GeminiClient {
  constructor(
    rotatorOrPools,
    { model = 'gemini-3.5-flash', learnerModel = 'gemini-3.5-flash' } = {}
  ) {
    if (rotatorOrPools?.chatRotator || rotatorOrPools?.learnerRotator) {
      this.chatRotator = rotatorOrPools.chatRotator;
      this.learnerRotator = rotatorOrPools.learnerRotator || rotatorOrPools.chatRotator;
    } else {
      // Compatibilité si un seul rotator est passé dans un test
      this.chatRotator = rotatorOrPools;
      this.learnerRotator = rotatorOrPools;
    }
    this.model = model;
    this.learnerModel = learnerModel;
  }

  /**
   * Génère une réponse conversationnelle avec support complet des outils (pool CHAT uniquement).
   */
  async generateWithTools({
    systemInstruction,
    contents,
    tools = [],
    toolHandler = null,
    maxToolRounds = 6,
    temperature = 0.85,
    maxOutputTokens = 1400,
    model = this.model,
  }) {
    const conversation = contents.map((c) => ({ ...c, parts: [...c.parts] }));
    const sideEffects = [];

    for (let round = 0; round <= maxToolRounds; round++) {
      const response = await this.chatRotator.execute(
        (ai) =>
          ai.models.generateContent({
            model,
            contents: conversation,
            config: {
              systemInstruction,
              temperature,
              maxOutputTokens,
              ...(tools.length > 0 ? { tools } : {}),
            },
          }),
        { label: `chat-r${round}` }
      );

      const functionCalls = response.functionCalls || [];
      if (functionCalls.length === 0 || !toolHandler || round === maxToolRounds) {
        const text = (response.text || '').trim();
        return { text, sideEffects };
      }

      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) {
        conversation.push(modelContent);
      } else {
        conversation.push({
          role: 'model',
          parts: functionCalls.map((fc) => ({ functionCall: fc })),
        });
      }

      const responseParts = [];
      for (const call of functionCalls) {
        log.debug(`Appel outil: ${call.name}(${JSON.stringify(call.args || {})})`);
        let toolResult;
        try {
          toolResult = await toolHandler(call.name, call.args || {}, sideEffects);
        } catch (err) {
          log.warn(`Erreur outil ${call.name}: ${err.message}`);
          toolResult = { ok: false, error: err.message };
        }
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: { result: toolResult },
          },
        });
      }

      conversation.push({
        role: 'user',
        parts: responseParts,
      });
    }

    return { text: '', sideEffects };
  }

  /**
   * Appel JSON pour l'apprentissage et la compression mémoire en arrière-plan (pool APPRENTISSAGE uniquement).
   */
  async generateJson({ systemInstruction, prompt, temperature = 0.2 }) {
    const response = await this.learnerRotator.execute(
      (ai) =>
        ai.models.generateContent({
          model: this.learnerModel,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            systemInstruction,
            temperature,
            responseMimeType: 'application/json',
          },
        }),
      { label: 'learner-json' }
    );

    const raw = (response.text || '').trim();
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      return JSON.parse(cleaned);
    }
  }
}
