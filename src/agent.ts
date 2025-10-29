import { z } from "zod";
import {
  createAgentApp,
  createAxLLMClient,
  AgentKitConfig,
  getAgentKitConfig,
} from "@lucid-dreams/agent-kit";
import { AxFlow, flow } from "@ax-llm/ax";

/**
 * This example shows how to combine `createAxLLMClient` with a small AxFlow
 * pipeline. The flow creates a short summary for a topic and then follows up
 * with a handful of ideas the caller could explore next.
 *
 * Required environment variables:
 *   - OPENAI_API_KEY   (passed through to @ax-llm/ax)
 *   - PRIVATE_KEY      (used for x402 payments)
 */

const configOverrides: AgentKitConfig = {
  payments: {
    facilitatorUrl:
      (process.env.FACILITATOR_URL as any) ??
      "https://facilitator.daydreams.systems",
    payTo:
      (process.env.PAY_TO as `0x${string}`) ??
      "0xb308ed39d67D0d4BAe5BC2FAEF60c66BBb6AE429",
    network: (process.env.NETWORK as any) ?? "base",
    defaultPrice: process.env.DEFAULT_PRICE ?? "1000",
  },
};

const axFlowCtor = AxFlow as unknown as { _ctorWarned?: boolean };
if (axFlowCtor) {
  axFlowCtor._ctorWarned = true;
}

const DREAMS_BASE_PAIR_URL =
  "https://api.dexscreener.com/latest/dex/pairs/base/0x2Ad6252a9B295733fd90d9a233e768985EE4b98E";

type DexscreenerPair = {
  priceUsd?: string;
  priceNative?: string;
  pairAddress?: string;
  liquidity?: { usd?: number };
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { symbol?: string };
  updatedAt?: number;
};

type DreamsPriceSnapshot = {
  priceUsd: number;
  priceNative: number | null;
  pairAddress: string;
  baseTokenAddress?: string;
  baseSymbol?: string;
  quoteSymbol?: string;
  liquidityUsd?: number;
  source: string;
  fetchedAt: string;
};

async function fetchDreamsPrice(
  signal: AbortSignal
): Promise<DreamsPriceSnapshot> {
  const response = await fetch(DREAMS_BASE_PAIR_URL, {
    signal,
    headers: {
      accept: "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(
      `Failed to retrieve DREAMS price (status ${response.status}).`
    );
  }

  const data = (await response.json()) as { pairs?: DexscreenerPair[] };
  const pair = data?.pairs?.[0];

  if (!pair) {
    throw new Error("DREAMS price feed returned no pairs.");
  }

  const priceUsd = Number.parseFloat(pair.priceUsd ?? "");
  if (!Number.isFinite(priceUsd)) {
    throw new Error("Received invalid DREAMS USD price.");
  }

  const priceNative = Number.parseFloat(pair.priceNative ?? "");

  return {
    priceUsd,
    priceNative: Number.isFinite(priceNative) ? priceNative : null,
    pairAddress: pair.pairAddress ?? "unknown",
    baseTokenAddress: pair.baseToken?.address,
    baseSymbol: pair.baseToken?.symbol,
    quoteSymbol: pair.quoteToken?.symbol,
    liquidityUsd: pair.liquidity?.usd,
    source: "dexscreener",
    fetchedAt: new Date().toISOString(),
  };
}

const axClient = createAxLLMClient({
  logger: {
    warn(message, error) {
      if (error) {
        console.warn(`[examples] ${message}`, error);
      } else {
        console.warn(`[examples] ${message}`);
      }
    },
  },
});

if (!axClient.isConfigured()) {
  console.warn(
    "[examples] Ax LLM provider not configured — the flow will fall back to scripted output."
  );
}

const brainstormingFlow = flow<{ topic: string }>()
  .node(
    "summarizer",
    'topic:string -> summary:string "Two concise sentences describing the topic."'
  )
  .node(
    "ideaGenerator",
    'summary:string -> ideas:string[] "Three short follow-up ideas."'
  )
  .execute("summarizer", (state) => ({
    topic: state.topic,
  }))
  .execute("ideaGenerator", (state) => ({
    summary: state.summarizerResult.summary as string,
  }))
  .returns((state) => ({
    summary: state.summarizerResult.summary as string,
    ideas: Array.isArray(state.ideaGeneratorResult.ideas)
      ? (state.ideaGeneratorResult.ideas as string[])
      : [],
  }));

const { app, addEntrypoint } = createAgentApp(
  {
    name: "ax-flow-agent",
    version: "0.0.1",
    description:
      "Demonstrates driving an AxFlow pipeline through createAxLLMClient.",
  },
  {
    config: configOverrides,
  }
);

addEntrypoint({
  key: "brainstorm",
  description:
    "Summarise a topic and suggest three follow-up ideas using AxFlow.",
  input: z.object({
    topic: z
      .string()
      .min(1, { message: "Provide a topic to analyse." })
      .describe("High level topic to explore."),
  }),
  output: z.object({
    summary: z.string(),
    ideas: z.array(z.string()),
  }),
  async handler(ctx) {
    const topic = String(ctx.input.topic ?? "").trim();
    if (!topic) {
      throw new Error("Topic cannot be empty.");
    }

    const llm = axClient.ax;
    if (!llm) {
      const fallbackSummary = `AxFlow is not configured. Pretend summary for "${topic}".`;
      return {
        output: {
          summary: fallbackSummary,
          ideas: [
            "Set OPENAI_API_KEY to enable the Ax integration.",
            "Provide a PRIVATE_KEY so x402 can sign requests.",
            "Re-run the request once credentials are configured.",
          ],
        },
        model: "axllm-fallback",
      };
    }

    const result = await brainstormingFlow.forward(llm, { topic });
    const usageEntry = brainstormingFlow.getUsage().at(-1);
    brainstormingFlow.resetUsage();

    return {
      output: {
        summary: result.summary ?? "",
        ideas: Array.isArray(result.ideas) ? result.ideas : [],
      },
      model: usageEntry?.model,
    };
  },
});

addEntrypoint({
  key: "dreamsPrice",
  description:
    "Return the latest DREAMS token price and this agent's per-call payment terms.",
  output: z.object({
    symbol: z.string(),
    priceUsd: z.number(),
    priceNative: z.number().nullable(),
    pairAddress: z.string(),
    baseTokenAddress: z.string().nullable(),
    quoteSymbol: z.string().nullable(),
    liquidityUsd: z.number().nullable(),
    paymentNetwork: z.string(),
    facilitatorUrl: z.string(),
    payTo: z.string(),
    perCallDreams: z.string(),
    source: z.string(),
    fetchedAt: z.string(),
  }),
  async handler(ctx) {
    const snapshot = await fetchDreamsPrice(ctx.signal);
    const { payments } = getAgentKitConfig();
    const perCallDreams =
      payments.defaultPrice ??
      configOverrides.payments?.defaultPrice ??
      "0";

    return {
      output: {
        symbol: snapshot.baseSymbol
          ? snapshot.baseSymbol.toUpperCase()
          : "DREAMS",
        priceUsd: snapshot.priceUsd,
        priceNative: snapshot.priceNative,
        pairAddress: snapshot.pairAddress,
        baseTokenAddress: snapshot.baseTokenAddress ?? null,
        quoteSymbol: snapshot.quoteSymbol ?? null,
        liquidityUsd: snapshot.liquidityUsd ?? null,
        paymentNetwork: String(payments.network),
        facilitatorUrl: String(payments.facilitatorUrl),
        payTo: payments.payTo,
        perCallDreams,
        source: snapshot.source,
        fetchedAt: snapshot.fetchedAt,
      },
    };
  },
});

export { app };
