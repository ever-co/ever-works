import { z } from 'zod';
import { EVER_AI_PLUGIN_ID, EVER_AI_UNAVAILABLE_MESSAGES } from '@ever-works/contracts';
import { BaseAiProvider } from '@ever-works/plugin/abstract';
import { AiOperations, type AiOperationsConfig } from '@ever-works/plugin/ai';
import {
	EverAiFailedError,
	EverAiUnavailableError,
	type AiModel,
	type AiModelCapabilities,
	type AiProviderCallScope,
	type AiProviderTransport,
	type AskJsonCompletionOptions,
	type AskJsonCompletionResponse,
	type ChatCompletionChunk,
	type ChatCompletionOptions,
	type ChatCompletionResponse,
	type ConnectionValidationResult,
	type EverAiServiceRef,
	type JsonSchema,
	type PluginContext,
	type PluginHealthCheck,
	type PluginManifest,
	type PluginSettings,
	type TokenUsage
} from '@ever-works/plugin';
import { createEverAiFetch, EVER_AI_API_KEY, EVER_AI_BASE_URL, EverAiCall } from './ever-ai-transport';
import { EVER_AI_MAX_OUTPUT_TOKENS } from './request';
import type { EverAiUsage } from './usage';

/**
 * Ever AI — an AI provider whose requests Ever Platform answers and pays for:
 * a self-hosted installation connected to Ever Platform sends them to
 * `POST /v1/ai/chat/completions`, and the organization that connected it is
 * debited in credits there (its plan's monthly credits first). There is no
 * key to enter: the host adds the installation's Ever Connect credential
 * (`PluginContext.services.everAi`, given to this plugin only).
 *
 * ## Never in the way
 *
 * Ever AI is offered only while `EVER_CONNECT_EVER_AI_ENABLED` is on and the
 * installation is connected. Whenever it cannot serve a request (not consented
 * on Ever Platform, out of credits, switched off there, unreachable, ...) the
 * plugin throws {@link EverAiUnavailableError} and the AI facade answers the
 * request with the installation's own AI provider instead; a refusal that
 * says Ever AI is not available for now is remembered by the host for a
 * while, so the next requests go to the own keys at once and the settings
 * say why.
 *
 * ## Paid by Ever Platform
 *
 * Every model reports a price of 0 here: the installation pays nothing. The
 * usage the facade records carries the credits Ever Platform debited
 * (`usage.costCents`), and run settlement exempts this plugin's usage from the
 * installation's own credits (`isOwnerPaidUsage`), so nothing is paid twice.
 */

/** The model Ever Platform answers with when a request names none it allows. */
export const EVER_AI_DEFAULT_MODEL = 'openai/gpt-6-luna';
const DEFAULT_CONTEXT_LENGTH = 128_000;

export class EverAiPlugin extends BaseAiProvider {
	readonly id = EVER_AI_PLUGIN_ID;
	readonly name = 'Ever AI';
	readonly version = '1.0.0';
	readonly providerType = 'ever-ai';
	readonly providerName = 'Ever AI';

	readonly configurationMode: 'admin-only' | 'user-required' | 'hybrid' = 'hybrid';

	readonly settingsSchema: JsonSchema = {
		type: 'object',
		properties: {
			defaultModel: {
				type: 'string',
				title: 'Model',
				description: 'A model Ever Platform offers for Ever AI',
				default: EVER_AI_DEFAULT_MODEL,
				'x-scope': 'user'
			},
			simpleModel: {
				type: 'string',
				title: 'Simple Tasks Model',
				description: 'Optional: the model for tags and short descriptions',
				'x-scope': 'user'
			},
			mediumModel: {
				type: 'string',
				title: 'Standard Tasks Model',
				description: 'Optional: the model for listings and summaries',
				'x-scope': 'user'
			},
			complexModel: {
				type: 'string',
				title: 'Complex Tasks Model',
				description: 'Optional: the model for full pages and multi-step work',
				'x-scope': 'user'
			},
			// No default: Ever Platform sends a temperature to the model only when the
			// request carries one, so the model's own default applies otherwise.
			temperature: {
				type: 'number',
				title: 'Temperature',
				minimum: 0,
				maximum: 2,
				'x-hidden': true
			},
			maxTokens: {
				type: 'number',
				title: 'Max Tokens',
				description: `Ever AI answers with at most ${EVER_AI_MAX_OUTPUT_TOKENS} tokens`,
				default: EVER_AI_MAX_OUTPUT_TOKENS,
				maximum: EVER_AI_MAX_OUTPUT_TOKENS,
				'x-hidden': true
			}
		}
	};

	async onLoad(context: PluginContext): Promise<void> {
		await super.onLoad(context);
		this.aiOps = new AiOperations({
			apiKey: EVER_AI_API_KEY,
			model: EVER_AI_DEFAULT_MODEL,
			baseURL: EVER_AI_BASE_URL,
			// No temperature: one is sent only when the caller sets it.
			maxTokens: EVER_AI_MAX_OUTPUT_TOKENS,
			providerType: 'ever-ai'
		});
		context.logger.log('Ever AI plugin loaded');
	}

	async onUnload(): Promise<void> {
		this.aiOps = null;
		await super.onUnload();
	}

	/** The host's Ever AI service, when this process has a connection to Ever Platform. */
	private get service(): EverAiServiceRef | undefined {
		return this.context?.services.everAi;
	}

	private loaded(): AiOperations {
		if (!this.aiOps) throw new Error('Ever AI plugin not loaded');
		return this.aiOps;
	}

	/** The AiOperations config for one call: the settings, the placeholder origin, the call's own transport. */
	private callConfig(settings: PluginSettings | undefined, call: EverAiCall): Partial<AiOperationsConfig> {
		const resolved = this.resolveConfig(settings);
		const model = typeof resolved.model === 'string' && resolved.model ? resolved.model : EVER_AI_DEFAULT_MODEL;
		return {
			...resolved,
			model,
			maxTokens: Math.min(resolved.maxTokens ?? EVER_AI_MAX_OUTPUT_TOKENS, EVER_AI_MAX_OUTPUT_TOKENS),
			baseURL: EVER_AI_BASE_URL,
			apiKey: EVER_AI_API_KEY,
			fetch: createEverAiFetch({ service: this.service, model, call })
		};
	}

	/** Refuses before any request when the host says Ever AI is not available now. */
	private async ensureAvailable(): Promise<void> {
		const service = this.service;
		if (!service) throw new EverAiUnavailableError('not_connected', false);
		const status = await service.status();
		if (!status.available) {
			const reason = status.reason ?? 'refused';
			service.notAnswered({ reason, ownKeys: true });
			throw new EverAiUnavailableError(reason, true);
		}
	}

	/**
	 * An error a call ended with, as the facade must see it: unavailable when
	 * Ever Platform refused (the own keys answer), failed when it debits a call
	 * it could not finish (nobody answers: it would be paid twice).
	 */
	private failure(error: unknown, call: EverAiCall): unknown {
		if (call.failed) return new EverAiFailedError(call.failed.code, call.failed.credits);
		if (call.refusal) {
			return new EverAiUnavailableError(call.refusal.reason, call.refusal.remember);
		}
		return error;
	}

	async createChatCompletion(options: ChatCompletionOptions): Promise<ChatCompletionResponse> {
		await this.ensureAvailable();
		const call = new EverAiCall();
		try {
			const response = await this.loaded().createChatCompletion(
				clampOptions(options),
				this.callConfig(options.settings, call)
			);
			return { ...response, ...usageWithCredits(response.usage, call.usage) };
		} catch (error) {
			throw this.failure(error, call);
		}
	}

	async *createStreamingChatCompletion(options: ChatCompletionOptions): AsyncIterable<ChatCompletionChunk> {
		await this.ensureAvailable();
		const call = new EverAiCall();
		let model = options.model ?? '';
		try {
			for await (const chunk of this.loaded().createStreamingChatCompletion(
				clampOptions(options),
				this.callConfig(options.settings, call)
			)) {
				model = chunk.model || model;
				yield chunk;
			}
		} catch (error) {
			throw this.failure(error, call);
		}
		const { usage } = usageWithCredits(undefined, call.usage);
		if (usage) {
			// The last chunk: no choices, the usage of the whole answer (the facade records it).
			yield { id: `chatcmpl-${Date.now()}`, model, created: Date.now(), choices: [], usage };
		}
	}

	async askJson(prompt: string, options?: AskJsonCompletionOptions): Promise<AskJsonCompletionResponse> {
		await this.ensureAvailable();
		const call = new EverAiCall();
		const config = this.callConfig(options?.settings, call);
		if (options?.model) config.model = options.model;
		try {
			const response = await this.loaded().askJson(prompt, options?.schema ?? z.object({}), config, {
				temperature: options?.temperature,
				maxTokens:
					options?.maxTokens === undefined
						? undefined
						: Math.min(options.maxTokens, EVER_AI_MAX_OUTPUT_TOKENS)
			});
			return { ...response, ...usageWithCredits(response.usage, call.usage) };
		} catch (error) {
			throw this.failure(error, call);
		}
	}

	/** The transport a client that builds its own model (the agent pipeline) must use. */
	createTransport(_scope: AiProviderCallScope, settings?: PluginSettings): AiProviderTransport {
		const resolved = this.resolveConfig(settings);
		const model = typeof resolved.model === 'string' && resolved.model ? resolved.model : EVER_AI_DEFAULT_MODEL;
		return {
			baseUrl: EVER_AI_BASE_URL,
			apiKey: EVER_AI_API_KEY,
			fetch: createEverAiFetch({ service: this.service, model, call: new EverAiCall() })
		};
	}

	/** The model this installation is set to use (Ever Platform decides which ones it serves). */
	async listModels(settings?: PluginSettings): Promise<readonly AiModel[]> {
		const configured = new Set<string>([EVER_AI_DEFAULT_MODEL]);
		for (const key of ['defaultModel', 'simpleModel', 'mediumModel', 'complexModel']) {
			const value = settings?.[key];
			if (typeof value === 'string' && value) configured.add(value);
		}
		return [...configured].map((id) => this.describeModel(id));
	}

	/** Any model id: Ever Platform answers for the ones it allows; the installation pays nothing. */
	async getModel(modelId: string): Promise<AiModel | null> {
		return modelId ? this.describeModel(modelId) : null;
	}

	async isAvailable(): Promise<boolean> {
		const service = this.service;
		if (!service) return false;
		return (await service.status()).available;
	}

	async validateConnection(): Promise<ConnectionValidationResult> {
		const service = this.service;
		if (!service) {
			return { success: false, message: EVER_AI_UNAVAILABLE_MESSAGES.not_connected };
		}
		const status = await service.status();
		if (status.available) {
			return {
				success: true,
				message: 'Ever AI is available: Ever Platform answers and pays for these requests.'
			};
		}
		return {
			success: false,
			message: `${EVER_AI_UNAVAILABLE_MESSAGES[status.reason ?? 'refused']} Your own AI keys are used instead.`
		};
	}

	private describeModel(id: string): AiModel {
		return {
			id,
			name: id,
			description: 'Answered by Ever Platform, paid in your organization credits there',
			capabilities: { ...this.getCapabilities(), maxOutputTokens: EVER_AI_MAX_OUTPUT_TOKENS },
			// Explicit zeros: the installation pays nothing (Ever Platform debits its own credits),
			// and a catalogue price for a model of the same name never applies.
			inputCostPer1k: 0,
			outputCostPer1k: 0
		};
	}

	getCapabilities(): AiModelCapabilities {
		return {
			supportsStructuredOutput: true,
			supportsStreaming: true,
			supportsToolCalling: true,
			supportsVision: false,
			maxContextLength: DEFAULT_CONTEXT_LENGTH
		};
	}

	protected getDefaultModelId(): string {
		return EVER_AI_DEFAULT_MODEL;
	}

	async healthCheck(): Promise<PluginHealthCheck> {
		const service = this.service;
		if (!service) {
			return {
				status: 'degraded',
				message: 'No connection to Ever Platform in this process',
				checkedAt: Date.now()
			};
		}
		const status = await service.status();
		return status.available
			? { status: 'healthy', message: 'Ever AI available', checkedAt: Date.now() }
			: {
					status: 'degraded',
					message: EVER_AI_UNAVAILABLE_MESSAGES[status.reason ?? 'refused'],
					checkedAt: Date.now()
				};
	}

	getManifest(): PluginManifest {
		return {
			id: this.id,
			name: this.name,
			version: this.version,
			description:
				'AI that Ever Platform answers and pays for, on a self-hosted installation connected to it — no API key',
			category: this.category,
			capabilities: [...this.capabilities],
			author: { name: 'Ever Works Team' },
			license: 'AGPL-3.0',
			builtIn: true,
			autoEnable: false,
			distribution: 'core',
			visibility: 'public',
			readme: [
				'## What is it?',
				'',
				'AI requests answered by Ever Platform and paid in the credits of the organization that connected this installation there. A self-hosted Ever Works plan includes monthly credits for it. There is no key to enter.',
				'',
				'## When is it used?',
				'',
				'Only on an installation connected to Ever Platform whose operator switched it on (`EVER_CONNECT_EVER_AI_ENABLED=true`), and only after an owner or admin of the organization that connected it enabled "Hosted chat completions" for its link on Ever Platform. Until then no prompt is sent.',
				'',
				"Only an admin of this installation can enable this provider: that consent covers every request the installation sends, whatever the organization or user here that sends it, all paid from the connecting organization's credits.",
				'',
				'Whenever Ever AI cannot answer (not enabled on Ever Platform, credits used up, Ever Platform unreachable), your own AI providers answer instead: Ever AI never stops the software. Settings → Ever Platform says why it is not in use.',
				'',
				'## Limits',
				'',
				`Text only (an image in a conversation is left out), at most ${EVER_AI_MAX_OUTPUT_TOKENS} tokens per answer, one answer per request. Settings Ever Platform does not honour (a seed, penalties, log probabilities, reasoning effort) are left out of the request.`,
				'',
				'A JSON answer format, a forced tool call, stop sequences and strict tools are passed on as asked; Ever Platform meets them in code, not yet verified live. A model that refuses such a call before answering is answered with your own keys, for that request only, so keep your own AI provider enabled.'
			].join('\n')
		};
	}
}

/** The options with the answer's length within Ever AI's cap. */
function clampOptions(options: ChatCompletionOptions): ChatCompletionOptions {
	if (options.maxTokens === undefined || options.maxTokens <= EVER_AI_MAX_OUTPUT_TOKENS) return options;
	return { ...options, maxTokens: EVER_AI_MAX_OUTPUT_TOKENS };
}

/**
 * The usage to report: the tokens the client counted (or Ever Platform's),
 * with the credits Ever Platform debited as the cost in cents.
 */
export function usageWithCredits(
	counted: TokenUsage | undefined,
	reported: EverAiUsage | null
): { usage?: TokenUsage } {
	if (!counted && !reported) return {};
	const base: TokenUsage = counted ?? {
		promptTokens: reported?.promptTokens ?? 0,
		completionTokens: reported?.completionTokens ?? 0,
		totalTokens: reported?.totalTokens ?? 0
	};
	if (reported?.credits === undefined) return { usage: base };
	return { usage: { ...base, costCents: reported.credits } };
}

export default EverAiPlugin;
