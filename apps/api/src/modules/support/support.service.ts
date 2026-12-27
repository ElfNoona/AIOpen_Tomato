import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import type { DelayClassification, OrderStatus, SupportAskInput } from '@tomato/shared';
import { env } from '../../config/env';
import type { AuthenticatedUser } from '../../middleware/auth';
import { logger } from '../../utils/logger';
import {
  assertSupportOrderAccess,
  createSupportTools,
  type ClassifyDelayToolOutput,
  type OrderDetailsToolOutput,
  type OrderTimelineToolOutput,
} from './support.tools';

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  order_status: OrderStatus | null;
  delay_reason: DelayClassification;
  tool_calls_made: string[];
  mode: 'gemini' | 'deterministic_fallback';
}

const MAX_TOOL_TURNS = 4;
const GEMINI_TIMEOUT_MS = 12_000;

export const SUPPORT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_order_details',
    description:
      'Fetch authoritative order status, payment status, items, total, timestamps, and live rider location/ETA for an order (or the most recent order when order_id is omitted).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: {
          type: Type.STRING,
          description: 'Optional UUID of the order to inspect.',
        },
      },
    },
  },
  {
    name: 'get_order_timeline',
    description:
      'Fetch the chronological status transition history and dispatch offer attempts/timeouts for an order.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: {
          type: Type.STRING,
          description: 'Optional UUID of the order to inspect.',
        },
      },
    },
  },
  {
    name: 'list_my_recent_orders',
    description:
      'List up to 5 recent orders belonging to the authenticated user.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'classify_delay',
    description:
      'Classify any delay on an order into NO_DELAY, PAYMENT_PENDING, KITCHEN_PREP_DELAY, WAITING_FOR_RIDER, TRAFFIC_OR_DISTANCE, or CANCELLED.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: {
          type: Type.STRING,
          description: 'Optional UUID of the order to classify.',
        },
      },
    },
  },
];

const SYSTEM_INSTRUCTION = [
  'You are Tomato Live Order Support.',
  'Always call at least one read-only tool before answering.',
  'Ground every claim strictly in tool outputs returned during this request.',
  'Never invent or guess order statuses, rider locations, ETAs, totals, or timestamps.',
  'If no order exists or the order is not found, clearly state that.',
  'Keep responses concise, accurate, and directly helpful to the customer.',
].join(' ');

export function formatDeterministicAnswer(
  details: OrderDetailsToolOutput,
  timeline: OrderTimelineToolOutput,
  delay: ClassifyDelayToolOutput,
): string {
  const etaPart =
    details.eta_minutes !== null && details.eta_minutes !== undefined
      ? ` Estimated ETA: ~${details.eta_minutes} min (${details.distance_meters ?? '?'} m away).`
      : '';
  const attemptsPart =
    timeline.dispatch_offers.length > 0
      ? ` Dispatch attempts: ${timeline.dispatch_offers.length}.`
      : '';

  return `Order ${details.order_id} from ${details.restaurant_name ?? 'the restaurant'} (₹${details.total ?? 0}) is currently ${details.status} (payment: ${details.payment_status ?? 'UNKNOWN'}). Delay classification: ${delay.delay_reason} — ${delay.explanation}${etaPart}${attemptsPart}`;
}

async function runDeterministicFallback(
  tools: ReturnType<typeof createSupportTools>,
  requestedOrderId: string | undefined,
  existingToolsMade: string[],
): Promise<SupportAskResponse> {
  const toolCallsMade = [...existingToolsMade];

  let targetOrderId = requestedOrderId;
  if (!targetOrderId) {
    const recent = await tools.list_my_recent_orders();
    toolCallsMade.push('list_my_recent_orders');
    targetOrderId = recent.orders[0]?.order_id;
  }

  if (!targetOrderId) {
    return {
      answer: 'No orders were found on your account yet.',
      order_id: null,
      order_status: null,
      delay_reason: 'NO_DELAY',
      tool_calls_made: toolCallsMade,
      mode: 'deterministic_fallback',
    };
  }

  const [details, timeline, delay] = await Promise.all([
    tools.get_order_details({ order_id: targetOrderId }),
    tools.get_order_timeline({ order_id: targetOrderId }),
    tools.classify_delay({ order_id: targetOrderId }),
  ]);
  toolCallsMade.push('get_order_details', 'get_order_timeline', 'classify_delay');

  if (!details.found || !details.status) {
    return {
      answer: `Order ${targetOrderId} was not found.`,
      order_id: targetOrderId,
      order_status: null,
      delay_reason: 'NO_DELAY',
      tool_calls_made: toolCallsMade,
      mode: 'deterministic_fallback',
    };
  }

  return {
    answer: formatDeterministicAnswer(details, timeline, delay),
    order_id: details.order_id,
    order_status: details.status,
    delay_reason: delay.delay_reason,
    tool_calls_made: toolCallsMade,
    mode: 'deterministic_fallback',
  };
}

export async function askOrderSupport(
  user: AuthenticatedUser,
  input: SupportAskInput,
): Promise<SupportAskResponse> {
  const question = (input.question ?? input.message ?? '').trim();
  await assertSupportOrderAccess(user, input.order_id);

  const tools = createSupportTools(user);

  if (!env.GEMINI_API_KEY || env.GEMINI_API_KEY.trim().length === 0) {
    return runDeterministicFallback(tools, input.order_id, []);
  }

  const toolCallsMade: string[] = [];
  let observedOrderId: string | null = input.order_id ?? null;
  let observedStatus: OrderStatus | null = null;
  let observedDelayReason: DelayClassification | null = null;

  try {
    const ai = new GoogleGenAI({
      apiKey: env.GEMINI_API_KEY,
      httpOptions: { timeout: GEMINI_TIMEOUT_MS },
    });

    const userPrompt = input.order_id
      ? `Order ID: ${input.order_id}\nCustomer question: ${question}`
      : `Customer question: ${question}`;

    const contents: Content[] = [{ role: 'user', parts: [{ text: userPrompt }] }];
    let finalText = '';

    for (let turn = 0; turn < MAX_TOOL_TURNS; turn += 1) {
      const response = await ai.models.generateContent({
        model: env.GEMINI_MODEL,
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: SUPPORT_FUNCTION_DECLARATIONS }],
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        },
      });

      const functionCalls = response.functionCalls;
      if (!functionCalls || functionCalls.length === 0) {
        finalText = response.text?.trim() ?? '';
        break;
      }

      // Preserve the full model Content object (retains Gemini 3 thought_signature)
      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) {
        contents.push(modelContent);
      }

      const responseParts: Part[] = [];
      for (const call of functionCalls) {
        const fnName = call.name ?? '';
        const fnArgs = (call.args ?? {}) as Record<string, unknown>;
        const argOrderId =
          typeof fnArgs.order_id === 'string' && fnArgs.order_id.length > 0
            ? fnArgs.order_id
            : input.order_id;

        let output: unknown;
        if (fnName === 'get_order_details') {
          const res = await tools.get_order_details({ order_id: argOrderId });
          if (res.order_id) observedOrderId = res.order_id;
          if (res.status) observedStatus = res.status;
          output = res;
        } else if (fnName === 'get_order_timeline') {
          const res = await tools.get_order_timeline({ order_id: argOrderId });
          if (res.order_id) observedOrderId = res.order_id;
          output = res;
        } else if (fnName === 'list_my_recent_orders') {
          const res = await tools.list_my_recent_orders();
          if (!observedOrderId && res.orders[0]) {
            observedOrderId = res.orders[0].order_id;
            observedStatus = res.orders[0].status;
          }
          output = res;
        } else if (fnName === 'classify_delay') {
          const res = await tools.classify_delay({ order_id: argOrderId });
          if (res.order_id) observedOrderId = res.order_id;
          if (res.order_status) observedStatus = res.order_status;
          observedDelayReason = res.delay_reason;
          output = res;
        } else {
          output = { error: `Unknown tool ${fnName}` };
        }

        toolCallsMade.push(fnName);
        responseParts.push({
          functionResponse: {
            name: fnName,
            response: { output },
          },
        });
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    // Ensure at least one real DB tool ran and always populate grounded status + delay_reason
    if (toolCallsMade.length === 0 || !finalText) {
      return runDeterministicFallback(tools, observedOrderId ?? undefined, toolCallsMade);
    }

    if (observedOrderId && (!observedStatus || !observedDelayReason)) {
      const delay = await tools.classify_delay({ order_id: observedOrderId });
      toolCallsMade.push('classify_delay');
      if (delay.order_status) observedStatus = delay.order_status;
      observedDelayReason = delay.delay_reason;
    }

    return {
      answer: finalText,
      order_id: observedOrderId,
      order_status: observedStatus,
      delay_reason: observedDelayReason ?? 'NO_DELAY',
      tool_calls_made: toolCallsMade,
      mode: 'gemini',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unknown Gemini error';
    logger.warn({ errMsg }, 'Gemini support request failed; falling back deterministically');
    return runDeterministicFallback(tools, observedOrderId ?? undefined, toolCallsMade);
  }
}

