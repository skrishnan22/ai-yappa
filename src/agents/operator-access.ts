import type { DeliveredMessage, FlueInstrumentation } from '@flue/runtime';
import { isOperator } from '../config.ts';
import { INTEGRATION_CATALOG, operatorServers } from '../integrations/mcp-catalog.ts';

/**
 * Some MCP servers read data from every conversation, such as traces that
 * hold DMs and private channels. Only a run an operator asked for may use
 * them (ADR 0027).
 *
 * Flue fixes a run's MCP tools when the run starts, but another person's
 * message can join a run already in progress. So the sender is tracked on
 * every render, and the interceptor checks it again on every call.
 */

// Whether an operator sent the latest message, per Coworker instance.
const operatorTurns = new Map<string, boolean>();

// Signals the Coworker appends to its own run. They have no sender, so the
// message before them still decides.
const APPENDED_SIGNALS: ReadonlySet<string> = new Set(['reminder', 'skill_invoked']);

/** Records who sent the message in front of the model. Call it on every render. */
export function trackOperatorTurn(instanceId: string, delivery: DeliveredMessage): boolean {
	if (delivery.kind === 'signal' && APPENDED_SIGNALS.has(delivery.type)) {
		return operatorTurns.get(instanceId) ?? false;
	}

	// Slack ingress sends signals and sets `userId` from the verified event. A
	// plain message comes only from `flue run`, by the person holding the secrets.
	const operator = delivery.kind !== 'signal' || isOperator(delivery.attributes?.userId);
	operatorTurns.set(instanceId, operator);

	return operator;
}

export function createOperatorGate(): FlueInstrumentation {
	const prefixes = operatorServers(INTEGRATION_CATALOG).map((name) => `mcp__${name}__`);

	return {
		key: Symbol.for('ai-yappa.operator-gate'),
		observe() {},
		async interceptor(operation, context, next) {
			if (
				operation.type === 'tool' &&
				prefixes.some((prefix) => operation.toolName.startsWith(prefix)) &&
				!(context.instanceId && operatorTurns.get(context.instanceId))
			) {
				throw new Error(
					'This tool reads data from every conversation, so it works only when a deployment operator sent the latest message. Tell the user; do not try again.',
				);
			}

			const result = await next();

			return result;
		},
		dispose() {
			operatorTurns.clear();
		},
	};
}
