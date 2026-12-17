import type { client } from "./config";

type InteractionResponse = Awaited<ReturnType<typeof client.interactions.create>>;

// pull the step type out of the gemini sdk so history stays type safe
export type Step = Extract<InteractionResponse, { steps: unknown }>["steps"][number];
export type FunctionResultStep = Extract<Step, { type: "function_result" }>;

export type ToolDefinition = {
    type: "function";
    name: string;
    description: string;
    parameters: object;
};

export type ToolResult = {
    success: boolean;
    output: string;
};
